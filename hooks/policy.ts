// Pure routing maths: no engine calls, no imports. See PRD sections 6.3 and 7.

export const FIVE_HOUR_MS = 5 * 3_600_000
export const SEVEN_DAY_MS = 7 * 24 * 3_600_000

export type WindowReading = { used: number; resetsAt: number | null; lengthMs: number } // used 0..100, resetsAt epoch ms
export type ProviderReading = { fiveHour: WindowReading | null; sevenDay: WindowReading | null; readAt: number; limitReached: boolean }
export type Cost = { fiveHour: number; sevenDay: number }
export const ZERO_COST: Cost = { fiveHour: 0, sevenDay: 0 }
export type Mode = 'auto' | 'claude' | 'codex' | 'antigravity' | 'off'
export type PolicyConfig = { margin: number; ceilingFiveHour: number; ceilingSevenDay: number; maxConcurrentCodex: number }
export type ReasonCode =
  | 'mode-off' | 'mode-claude' | 'mode-codex' | 'codex-unavailable' | 'codex-limit' | 'codex-concurrency'
  | 'codex-ceiling' | 'claude-ceiling' | 'no-codex-reading' | 'codex-ahead' | 'claude-ahead' | 'codex-cooldown' | 'model-excluded'
  | 'codex-blocked' | 'codex-blocked-repeat' | 'agent-excluded'
  | 'mode-antigravity' | 'antigravity-unavailable' | 'antigravity-limit' | 'antigravity-concurrency' | 'antigravity-ceiling'
  | 'antigravity-cooldown' | 'no-antigravity-reading' | 'antigravity-ahead' | 'antigravity-blocked' | 'antigravity-blocked-repeat'

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x))

/** A missing window is unused; a window whose reset time has passed has reset. */
export function effectiveWindow(w: WindowReading | null, lengthMs: number, now: number): WindowReading {
  if (w === null) return { used: 0, resetsAt: null, lengthMs }
  if (w.resetsAt !== null && w.resetsAt <= now) return { used: 0, resetsAt: null, lengthMs: w.lengthMs }
  return w
}

export function runway(w: WindowReading | null, lengthMs: number, now: number, add?: number): number {
  const e = effectiveWindow(w, lengthMs, now)
  const u = e.used + (add ?? 0)
  const share = e.resetsAt === null ? 1 : clamp((e.resetsAt - now) / e.lengthMs, 0.02, 1)
  return Math.min(999, Math.max(0, 100 - u) / share)
}

export function score(r: ProviderReading | null, now: number, add?: Cost): number {
  return Math.min(
    runway(r?.fiveHour ?? null, FIVE_HOUR_MS, now, add?.fiveHour),
    runway(r?.sevenDay ?? null, SEVEN_DAY_MS, now, add?.sevenDay),
  )
}

/** Antigravity as decide sees it. Absent when the global switch is off or the call is not one Antigravity may take. */
export type AntigravityInput = {
  reading: ProviderReading | null; cost: Cost; reserved: Cost; inflight: number; maxConcurrent: number
  available: boolean // agy installed and its quota readable
  cooling: boolean // a recent run failed: skipped until the cooldown ends
}

export type DecideInput = {
  now: number; mode: Mode; config: PolicyConfig
  claude: ProviderReading | null; codex: ProviderReading | null
  claudeCost: Cost; codexCost: Cost
  claudeReserved: Cost
  reserved: Cost // sum of Codex reservations of tasks in flight
  inflight: number // Codex tasks in flight across sessions
  codexAvailable: boolean // installed and logged in
  codexCooling?: boolean // set only when Antigravity is on; with it off, the caller handles the Codex cooldown itself
  antigravity?: AntigravityInput
}
export type Route = 'claude' | 'codex' | 'antigravity'
export type Decision = {
  route: Route; reason: ReasonCode; claudeAfter: number; codexAfter: number; refresh: boolean
  antigravityAfter?: number // present when Antigravity was offered
  refreshAntigravity?: boolean
}

const over = (r: WindowReading | null, lengthMs: number, now: number, add: number) => effectiveWindow(r, lengthMs, now).used + add

/** Why Codex cannot take the task, or null when it can. First failing check wins. */
function codexBlock(i: DecideInput): ReasonCode | null {
  if (!i.codexAvailable) return 'codex-unavailable'
  if (i.codex?.limitReached) return 'codex-limit'
  if (i.inflight >= i.config.maxConcurrentCodex) return 'codex-concurrency'
  if (i.codex) {
    const five = over(i.codex.fiveHour, FIVE_HOUR_MS, i.now, i.reserved.fiveHour + i.codexCost.fiveHour)
    const seven = over(i.codex.sevenDay, SEVEN_DAY_MS, i.now, i.reserved.sevenDay + i.codexCost.sevenDay)
    if (five >= i.config.ceilingFiveHour || seven >= i.config.ceilingSevenDay) return 'codex-ceiling'
  }
  if (i.codexCooling) return 'codex-cooldown'
  return null
}

/** The same checks for Antigravity, with its own concurrency cap. */
function antigravityBlock(i: DecideInput): ReasonCode | null {
  const a = i.antigravity
  if (!a || !a.available) return 'antigravity-unavailable'
  if (a.reading?.limitReached) return 'antigravity-limit'
  if (a.inflight >= a.maxConcurrent) return 'antigravity-concurrency'
  if (a.reading) {
    const five = over(a.reading.fiveHour, FIVE_HOUR_MS, i.now, a.reserved.fiveHour + a.cost.fiveHour)
    const seven = over(a.reading.sevenDay, SEVEN_DAY_MS, i.now, a.reserved.sevenDay + a.cost.sevenDay)
    if (five >= i.config.ceilingFiveHour || seven >= i.config.ceilingSevenDay) return 'antigravity-ceiling'
  }
  if (a.cooling) return 'antigravity-cooldown'
  return null
}

function claudeAtCeiling(i: DecideInput): boolean {
  const c = i.claude
  if (!c) return false
  return c.limitReached
    || effectiveWindow(c.fiveHour, FIVE_HOUR_MS, i.now).used >= i.config.ceilingFiveHour
    || effectiveWindow(c.sevenDay, SEVEN_DAY_MS, i.now).used >= i.config.ceilingSevenDay
}

type Outside = { route: 'codex' | 'antigravity'; after: number; reading: ProviderReading | null }

/**
 * Claude against the outside backends that can take the task (Codex, then Antigravity). With Antigravity absent or
 * blocked this is the two-way decision: Codex's block reason, its missing reading, its margin.
 */
export function decide(i: DecideInput): Decision {
  const add = (c: Cost, r: Cost): Cost => ({ fiveHour: c.fiveHour + r.fiveHour, sevenDay: c.sevenDay + r.sevenDay })
  const claudeAfter = score(i.claude, i.now, add(i.claudeCost, i.claudeReserved))
  const codexAfter = score(i.codex, i.now, add(i.reserved, i.codexCost))
  const a = i.antigravity
  const antigravityAfter = a ? score(a.reading, i.now, add(a.reserved, a.cost)) : undefined
  const out = (route: Route, reason: ReasonCode, refresh = false, refreshAntigravity = false): Decision => ({
    route, reason, claudeAfter, codexAfter, refresh,
    ...(antigravityAfter !== undefined ? { antigravityAfter, refreshAntigravity } : {}),
  })

  if (i.mode === 'off') return out('claude', 'mode-off')
  if (i.mode === 'claude') return out('claude', 'mode-claude')
  const block = codexBlock(i)
  if (i.mode === 'codex') return block === null ? out('codex', 'mode-codex') : out('claude', block)
  const agyBlock = antigravityBlock(i)
  if (i.mode === 'antigravity') return agyBlock === null ? out('antigravity', 'mode-antigravity') : out('claude', agyBlock)

  const open: Outside[] = []
  if (block === null) open.push({ route: 'codex', after: codexAfter, reading: i.codex })
  if (agyBlock === null) open.push({ route: 'antigravity', after: antigravityAfter!, reading: a!.reading })
  if (open.length === 0) return out('claude', block!)
  // Strictly greater replaces, so a tie stays with Codex, listed first.
  const best = (list: Outside[]) => list.reduce((b, o) => (o.after > b.after ? o : b))
  if (claudeAtCeiling(i)) return out(best(open).route, 'claude-ceiling')
  const refresh = block === null && i.codex === null
  const refreshAgy = agyBlock === null && a!.reading === null
  const ready = open.filter(o => o.reading !== null)
  if (ready.length === 0) return out('claude', refresh ? 'no-codex-reading' : 'no-antigravity-reading', refresh, refreshAgy)
  const b = best(ready)
  return b.after > claudeAfter + i.config.margin
    ? out(b.route, b.route === 'codex' ? 'codex-ahead' : 'antigravity-ahead', refresh, refreshAgy)
    : out('claude', 'claude-ahead', refresh, refreshAgy)
}

const SAME_WINDOW_MS = 60_000

function sample(prev: number, b: WindowReading | null, a: WindowReading | null, alpha: number): number {
  if (!b || !a || b.resetsAt === null || a.resetsAt === null) return prev
  if (Math.abs(a.resetsAt - b.resetsAt) > SAME_WINDOW_MS) return prev
  const delta = a.used - b.used
  return delta >= 0 ? prev + alpha * (delta - prev) : prev
}

export function updateEstimate(prev: Cost, before: ProviderReading | null, after: ProviderReading | null, overlapped: boolean, alpha = 0.3): Cost {
  if (overlapped || !before || !after) return prev
  return {
    fiveHour: sample(prev.fiveHour, before.fiveHour, after.fiveHour, alpha),
    sevenDay: sample(prev.sevenDay, before.sevenDay, after.sevenDay, alpha),
  }
}

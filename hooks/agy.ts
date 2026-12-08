// Google's Antigravity CLI (`agy`) as an outside backend: quota reading, model choice, argv and its stream-json events.
// Pure functions; the engine calls live in readings.ts and dispatch.ts.
import type { ProviderReading, WindowReading } from './policy'
import { PREAMBLE, type ParserState } from './codex'

const MIN_MS = 60_000
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

// ---------- quota (`agy -p /quota --output-format json`) ----------

const WINDOW_MINUTES: Record<string, number> = { '5h': 300, weekly: 10080 }
// An untouched window reports no use and a reset about one window ahead (open-bazaar/contrib-antigravity, Apache-2.0,
// src/bazaar_contrib_antigravity/quota.py); it has no reset of its own yet. The epoch means the same.
const UNTOUCHED_TOLERANCE_MS = 60_000

/** The Gemini group of `/quota`: used = 100 × (1 − remaining_fraction), windows by `window`. Null when nothing parses. */
export function parseAgyQuota(stdout: string, now: number): ProviderReading | null {
  let doc: unknown
  try { doc = JSON.parse(stdout.trim()) } catch { return null }
  if (!isObj(doc) || doc.status !== 'SUCCESS' || !isObj(doc.command) || !isObj(doc.command.data)) return null
  const groups = Array.isArray(doc.command.data.groups) ? doc.command.data.groups : []
  const out: ProviderReading = { fiveHour: null, sevenDay: null, readAt: now, limitReached: false }
  for (const g of groups) {
    if (!isObj(g) || !Array.isArray(g.buckets)) continue
    for (const b of g.buckets) {
      if (!isObj(b) || typeof b.id !== 'string' || !b.id.startsWith('gemini-')) continue
      const mins = typeof b.window === 'string' && Object.hasOwn(WINDOW_MINUTES, b.window) ? WINDOW_MINUTES[b.window] : undefined
      const f = b.remaining_fraction
      if (mins === undefined || typeof f !== 'number' || !Number.isFinite(f)) continue
      const used = Math.min(100, Math.max(0, 100 * (1 - f)))
      const t = typeof b.reset_time === 'string' ? Date.parse(b.reset_time) : NaN
      const untouched = used === 0 && Math.abs(t - now - mins * MIN_MS) <= UNTOUCHED_TOLERANCE_MS
      const w: WindowReading = { used, resetsAt: Number.isNaN(t) || t <= 0 || untouched ? null : t, lengthMs: mins * MIN_MS }
      if (mins === 300) out.fiveHour = w
      else out.sevenDay = w
      if (f <= 0) out.limitReached = true
    }
  }
  return out.fiveHour || out.sevenDay ? out : null
}

// ---------- model ----------

const LEVELS = ['low', 'medium', 'high', 'xhigh'] as const
const SUFFIX = /-(low|medium|high|xhigh)$/

/**
 * The agy model id: the map's floor for the Claude model (else `fallback`), with its effort suffix raised to the
 * requested effort when that is higher (`max` counts as `xhigh`). An id without an effort suffix is used as given.
 */
export function agyModelFor(model: string | undefined, map: Record<string, string>, fallback: string, requested?: string): string {
  const floor = (model !== undefined && Object.prototype.hasOwnProperty.call(map, model) ? map[model] : undefined) ?? fallback
  const m = SUFFIX.exec(floor)
  if (!m) return floor
  const want = LEVELS.indexOf((requested === 'max' ? 'xhigh' : requested) as typeof LEVELS[number])
  const level = Math.max(LEVELS.indexOf(m[1] as typeof LEVELS[number]), want)
  return floor.replace(SUFFIX, `-${LEVELS[level]}`)
}

/** The effort part of an agy model id, for the report and the tool row. */
export const agyEffortOf = (id: string): string => SUFFIX.exec(id)?.[1] ?? 'default'

// ---------- run ----------

export const AGY_AGENT = 'balancer-writer'
// The tool list is what keeps web search, URL reading, browser, subagents, swarms, scheduling, messaging and MCP out:
// agy's deny rules do not reach web search, subagents or scheduling. Names are the ones agy offers the model.
export const AGY_AGENT_TEXT = [
  '---',
  `name: ${AGY_AGENT}`,
  'description: Balancer delegated task with file and sandboxed shell tools only.',
  'mainAgent: true',
  'subagent: false',
  'tools: [read_file, write_file, edit_file, run_command]',
  '---',
  'Do the delegated task in the prompt.',
  '',
].join('\n')

// Commands are allowed; what they may write is set by the outer sandbox below, not by agy. agy's own `--sandbox` is
// not used: the model can leave it with `BypassSandbox`, which `command(*)` approves, and it cannot start inside
// another sandbox (probed with agy 1.5.16, 2026-12-08). The deny rules keep URL tools and MCP out.
export const AGY_SETTINGS = {
  permissions: { allow: ['command(*)'], deny: ['read_url(*)', 'execute_url(*)', 'mcp(*)'] },
}

// macOS has no per-argument limit and ARG_MAX is 1 MiB; a larger prompt is not routed to agy.
// shortcut: the prompt is one argv element; feed it through `--input-format stream-json` on stdin if a brief that large shows up.
export const AGY_PROMPT_MAX_BYTES = 900 * 1024

// agy lists `--add-dir` folders ahead of the folder it starts in, and a shell command whose working folder the model
// leaves out runs in the first of them. agy has no flag to change that, so the prompt names the session folder.
// This is an instruction to the model, not a limit agy enforces.
export function agyPrompt(prompt: string, cwd: string, agent?: { type: string; body: string }): string {
  const folder = `The session folder is ${cwd}. Run every shell command with its working folder set to the session folder ` +
    'unless the brief names another, and resolve relative file paths against it.'
  const instructions = agent?.body ? `Instructions for the ${agent.type} agent you are acting as:\n${agent.body}\n\n` : ''
  return PREAMBLE + '\n\n' + folder + '\n\n' + instructions + prompt
}

// ---------- outer sandbox (macOS sandbox-exec) ----------

export const sbplString = (p: string): string => {
  if (/[\x00-\x1f]/.test(p)) throw new Error('path with a control character')
  return `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * The Seatbelt profile agy runs under: everything is allowed except writing files, which is allowed only in the run's
 * folders, agy's own state folders and the temp folders. agy's settings, executables, updater, agent profiles and MCP
 * config stay read-only, so a command cannot change what later agy runs may do. Reading and network stay open: agy
 * needs its API, and a profile cannot tell agy from the commands it starts. The last matching rule wins.
 */
export function agyProfile(o: { writable: readonly string[]; home: string }): string {
  const g = `${o.home}/.gemini`
  const sub = (p: string) => `  (subpath ${sbplString(p)})`
  return [
    '(version 1)', '(allow default)', '(deny file-write*)',
    '(allow file-write*',
    ...[...new Set(o.writable)].map(sub),
    sub(`${g}/antigravity-cli`), sub(`${g}/antigravity`), sub('/private/tmp'), sub('/private/var/folders'),
    '  (literal "/dev/null")', '  (literal "/dev/ptmx")', '  (regex #"^/dev/tty")', '  (subpath "/dev/fd"))',
    '(deny file-write*',
    `  (literal ${sbplString(`${g}/antigravity-cli/settings.json`)})`,
    ...['antigravity-cli/bin', 'antigravity-cli/builtin', 'antigravity-cli/updater', 'antigravity/bin', 'antigravity/lib', 'antigravity/builtin']
      .map(d => sub(`${g}/${d}`)),
    ')',
    // agy writes this shim before each command it runs
    `(allow file-write* (literal ${sbplString(`${g}/antigravity-cli/bin/agentapi`)}))`,
    '',
  ].join('\n')
}

export function buildAgyArgv(o: {
  model: string; prompt: string; cwd: string; addDirs: readonly string[]; logFile: string; agent?: { type: string; body: string }
  writable: readonly string[]; home: string // for the outer sandbox: resolved run folders and the home folder
}): string[] {
  return [
    '/usr/bin/sandbox-exec', '-p', agyProfile({ writable: o.writable, home: o.home }),
    'agy', '-p', agyPrompt(o.prompt, o.cwd, o.agent), '--output-format', 'stream-json', '--disable-slash-commands',
    '--agent', AGY_AGENT, '--mode', 'accept-edits', '--settings', JSON.stringify(AGY_SETTINGS),
    '--model', o.model, ...o.addDirs.flatMap(d => ['--add-dir', d]), '--log-file', o.logFile,
  ]
}

const LIMIT_RE = /quota|rate limit|usage limit|exhausted|credits/i

/**
 * `--output-format stream-json` events: `init` carries the conversation id, `step_update` agent_response deltas build
 * the last message (partial notes when the run stops), and `result` says how it ended. A run without a SUCCESS result
 * that finished normally is failed. A denied permission with no answer becomes a `BLOCKED:` message, so it is handled
 * like Codex's own blocked report.
 */
export function createAgyParser() {
  const state: ParserState = { limitHit: false, failed: true }
  const steps = new Map<number, string>()
  let last = -1
  let buf = ''
  const line = (raw: string) => {
    const t = raw.trim()
    if (!t.startsWith('{')) return
    let e: any
    try { e = JSON.parse(t) } catch { return }
    if (!isObj(e)) return
    if (e.event === 'init' && typeof e.conversation_id === 'string') state.threadId = e.conversation_id
    else if (e.event === 'step_update' && isObj(e.step_update)) {
      const s = e.step_update
      if (s.step_type !== 'agent_response' || typeof s.text_delta !== 'string' || typeof s.step_index !== 'number') return
      steps.set(s.step_index, (steps.get(s.step_index) ?? '') + s.text_delta)
      last = s.step_index
      state.finalMessage = steps.get(last)
    } else if (e.event === 'result' && isObj(e.result)) {
      const r = e.result
      if (typeof r.conversation_id === 'string') state.threadId = r.conversation_id
      const response = typeof r.response === 'string' ? r.response : ''
      const denied = Array.isArray(r.denied_actions) ? r.denied_actions.find(isObj) : undefined
      if (response.trim() !== '') state.finalMessage = response
      else if (denied && r.status === 'SUCCESS') state.finalMessage = `BLOCKED: agy denied the ${String(denied.action ?? 'unknown')} permission`
      state.failed = r.status !== 'SUCCESS' || r.finished_reason != null
      if (typeof r.error === 'string' && r.error !== '') {
        state.failureMessage = r.error
        if (LIMIT_RE.test(r.error)) state.limitHit = true
      }
    }
  }
  return {
    state,
    feed(text: string) {
      buf += text
      const parts = buf.split('\n')
      buf = parts.pop() ?? ''
      for (const p of parts) line(p)
    },
    flush() { const b = buf; buf = ''; line(b) },
  }
}

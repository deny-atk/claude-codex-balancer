// Agent routing and execution (PRD 8, decisions D1). All state is per load (one closure), so tests do not share it.
import type { EngineInterface, Next, PluginOptions, PromptSubmitInput, SessionMeasureInput, ToolCallInput, TurnCompleteInput } from 'claude-code'
import { agentDefPaths, CAPABILITY_RE, codexEffort, configDirFor, defModel, parseAgentDef, unavailableTools } from './agentdef'
import type { AgentDef } from './agentdef'
import {
  appendCapped, ceilingHit, ceilingText, CODEX_USAGE, dataDirFor, endedLaunches, formatBalance, formatStatus, gapOf, lastDecisions, NUDGE_ENTER_GAP, NUDGE_TEXT,
  nextTight, parseBalanceArgs, pushRecent, USAGE_LINE,
} from './balance'
import type { DecisionEntry, RowRun } from './balance'
import { AGY_AGENT, AGY_AGENT_TEXT, AGY_PROMPT_MAX_BYTES, agyEffortOf, agyModelFor, agyPrompt, buildAgyArgv, createAgyParser } from './agy'
import {
  asyncLaunchedRecord, BACKEND_NAME, buildCodexArgv, buildFailureText, buildReport, changedSince, completedRecord,
  codexModelFor, effortFor, gitSnapshot, modelExcluded, grantsFor, blockedReason, namedWorktrees, briefPaths, BRIEF_MAX_BYTES, utf8Bytes, parseGitRoots, parseWorktrees, projectKey, safeDirSyntax, newAgentId, parseEffortMap, partialBlock, runCodex, sandboxFor, taskStopRecord,
} from './codex'
import type { Backend, CodexRun, Sandbox } from './codex'
import { decide, score, updateEstimate } from './policy'
import type { AntigravityInput, Cost, Decision, Mode, PolicyConfig, ProviderReading, ReasonCode, Route } from './policy'
import type { Inflight } from './readings'
import {
  addInflight, claudeFromUsage, codexAvailable, createReadingCache, currentCodexReading, expireLimit,
  listInflight, loadEstimate, loadReading, mergeUsage, readAgyQuota, readCodexRollout, removeInflight, saveEstimate,
  saveReading, sumReserved,
} from './readings'

type AgentCall = Extract<ToolCallInput, { tool: 'Agent' }>
type TaskStopCall = Extract<ToolCallInput, { tool: 'TaskStop' }>

const MIN_MS = 60_000
const COOLDOWN_MS = 15 * MIN_MS
const REPEAT_WINDOW_MS = 30 * MIN_MS // a blocked call's repeat goes to Claude within this time
const RECHECK_UNAVAILABLE_MS = 10 * MIN_MS
const CLAUDE_INFLIGHT = 'claude-inflight'
const AGY_ESTIMATE = 'estimate-antigravity'
// Well beyond the task timeout, so active runs keep their files.
const RUN_FILE_MAX_AGE_MS = 7 * 24 * 60 * MIN_MS

export type Opts = ReturnType<typeof readOptions>
type Provider = 'claude' | 'codex' | 'antigravity'

const num = (o: PluginOptions, k: string, d: number) => (typeof o[k] === 'number' ? (o[k] as number) : d)
const str = (o: PluginOptions, k: string, d: string) => (typeof o[k] === 'string' ? (o[k] as string) : d)

export function readOptions(o: PluginOptions) {
  const mode = str(o, 'mode', 'auto')
  return {
    mode: (['auto', 'claude', 'codex', 'antigravity', 'off'].includes(mode) ? mode : 'auto') as Mode,
    config: {
      margin: num(o, 'margin', 5),
      ceilingFiveHour: num(o, 'ceilingFiveHour', 95),
      ceilingSevenDay: num(o, 'ceilingSevenDay', 97),
      maxConcurrentCodex: num(o, 'maxConcurrentCodex', 2),
    } as PolicyConfig,
    eligible: new Set(str(o, 'eligibleAgentTypes', 'general-purpose,claude,Explore').split(',').map(s => s.trim()).filter(Boolean)),
    excluded: new Set(str(o, 'excludedAgentTypes', 'plan-reviewer').split(',').map(s => s.trim()).filter(Boolean)),
    excludedModels: new Set(str(o, 'excludedModels', 'fable').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)),
    effortMap: parseEffortMap(str(o, 'effortMap', 'haiku=low,sonnet=medium,opus=high,default=high')),
    modelMap: parseEffortMap(str(o, 'modelMap', 'opus=gpt-6.1-sol,sonnet=gpt-6.1-terra')),
    codexModel: str(o, 'codexModel', ''),
    taskTimeoutMs: num(o, 'taskTimeoutMinutes', 30) * MIN_MS,
    staleAfterMs: num(o, 'staleAfterMinutes', 15) * MIN_MS,
    claudeCost: { fiveHour: num(o, 'claudeTaskCostFiveHour', 1), sevenDay: num(o, 'claudeTaskCostSevenDay', 0.2) } as Cost,
    maxResultChars: num(o, 'maxResultChars', 30000),
    nudge: o.nudge !== false,
    // Off unless the person turns it on: with it off, no agy process runs and routing is the Claude/Codex one.
    antigravity: o.antigravity === true,
    maxConcurrentAntigravity: num(o, 'maxConcurrentAntigravity', 2),
    agyModelMap: parseEffortMap(str(o, 'antigravityModelMap', 'fable=gemini-4-neon-xhigh,opus=gemini-4-neon-high,sonnet=gemini-4-neon-medium,haiku=gemini-4-hydrogen-high')),
    agyModel: str(o, 'antigravityModel', 'gemini-4-neon-high'),
  }
}

// One at a time, in call order. Used for the decide-and-reserve step (PRD 7.4) and for log writes.
const serial = () => {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const r = tail.then(fn)
    tail = r.catch(() => {})
    return r
  }
}

const emptyReading = (now: number): ProviderReading => ({ fiveHour: null, sevenDay: null, readAt: now, limitReached: false })

function deltaOf(b: ProviderReading | null, a: ProviderReading | null): Cost | undefined {
  if (!b || !a) return undefined
  const one = (x: ProviderReading['fiveHour'], y: ProviderReading['fiveHour']) =>
    x && y && x.resetsAt !== null && y.resetsAt !== null && Math.abs(x.resetsAt - y.resetsAt) <= MIN_MS ? y.used - x.used : 0
  return { fiveHour: one(b.fiveHour, a.fiveHour), sevenDay: one(b.sevenDay, a.sevenDay) }
}

type Task = {
  agentId: string; sessionId: string; type: string; description: string; prompt: string
  rowId?: string // the Agent call's tool_use_id: the row that shows the run's line
  cwd: string; sandbox: Sandbox; model?: string; effort: string; outFile: string
  callModel?: string // the Agent call's own `model` argument, for a Claude redo; `model` is the Codex one
  noRedo?: 'effort' | 'mode' // set by the call but not carried by $.agent.spawn, so a blocked run is not redone
  agent?: { type: string; body: string } // a custom type's instructions, carried to Codex
  base: string // `<data>/runs/<agentId>`: the patch and partial notes go beside the other run files
  backend: Backend
  estimate: Cost; before: ProviderReading | null // the backend's reading when the task was decided
  entry: DecisionEntry
  gitCwd?: string // set by runTask: the repository's top folder, where git paths are relative
  worktrees?: string[] // set by runTask: sibling worktrees the brief named, writable and in the change check
}

type Settled =
  | { kind: 'ok'; report: string; durationMs: number }
  | { kind: 'aborted' }
  | { kind: 'fail'; reason: string; changed: string[] | null; sandbox: Sandbox; saved: Saved; backend: Backend }

// What a stopped run left behind besides edited files (item: work is saved when Codex hits a limit).
type Saved = { patchPath?: string; untracked?: string[]; partial?: { text: string; path?: string }; resumeThreadId?: string }
type RunRecord = Pick<Task, 'agentId' | 'sessionId' | 'description' | 'rowId' | 'sandbox' | 'outFile' | 'base' | 'type' | 'entry'> & {
  background: boolean; gitCwd: string; before: string[] | null; startedAt: number
  worktrees?: string[] // absent in records written before 0.2.12
  backend?: 'antigravity' // absent: Codex
}

// A blocked Codex run that Balancer did not redo. The session's repeat of the call (same type, and the same description
// or brief) goes to Claude once, so the task is not sent back to the sandbox that blocked it.
type BlockedCall = { sessionId: string; type: string; description: string; prompt: string; until: number; backend: Backend }
const sameDescription = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase()

const failureText = (s: { reason: string; changed: string[] | null; sandbox: Sandbox; saved: Saved; backend: Backend }) =>
  buildFailureText({ reason: s.reason, changedFiles: s.changed, sandbox: s.sandbox, ...s.saved, backend: s.backend })

const MISSING: Record<Backend, string> = { codex: 'codex missing', antigravity: 'agy missing' }

const reasonOf = (r: CodexRun, backend: Backend): string =>
  r.outcome === 'blocked' ? 'blocked'
  : r.outcome === 'spawn-error' ? MISSING[backend]
  : r.limitHit ? 'limit reached'
  : r.outcome === 'timeout' ? 'timeout'
  : r.exitCode !== null && r.exitCode !== 0 ? `exit ${r.exitCode}`
  : 'no report'

export type State = ReturnType<typeof createState>

export function createState(options: PluginOptions) {
  return {
    opts: readOptions(options),
    cache: createReadingCache(),
    exclusive: serial(),
    logQueue: serial(),
    measureQueue: serial(), // apart from `exclusive`: a measurement never waits on a routing decision
    completedEarly: new Set<string>(), // agent ids whose turn.complete came before their reservation was mapped (at most 100)
    recent: [] as DecisionEntry[],
    runs: new Map<string, { ac: AbortController; sessionId: string; description: string; done: Promise<void> }>(),
    reconciled: false, // leftover run records are checked once per module instance
    reconciling: new Set<string>(), // agent ids this instance already reported lost
    blockedCalls: [] as BlockedCall[], // module memory: a reload forgets them
    claudeReservations: new Map<string, string>(),
    claudeAgents: new Map<string, string>(),
    sessionMode: undefined as Mode | undefined,
    cooldownUntil: 0,
    broken: false, // spawn failed: Codex is unusable for the rest of the session
    toasted: false,
    lastRoute: undefined as Route | undefined,
    atCeiling: { claude: false, codex: false, antigravity: false } as Record<Provider, boolean>,
    tight: false, // PRD 9 state claude-tight
    armed: false, // one reminder waits for the next prompt
    lastContextTokens: undefined as number | undefined,
    avail: undefined as { ok: boolean; at: number } | undefined,
    refreshing: false,
    dir: undefined as string | undefined,
    // Antigravity, used only while opts.antigravity is on
    agyCooldownUntil: 0,
    agyBroken: false, // agy failed to start: unusable for the rest of the session
    agyToasted: false,
    agyAvail: undefined as { ok: boolean; at: number } | undefined,
    agyRefreshing: false,
  }
}

const modeNow = (st: State): Mode => st.sessionMode ?? st.opts.mode

async function dataDir($: EngineInterface, st: State): Promise<string> {
  if (st.dir === undefined) st.dir = dataDirFor(await $.env.get('CLAUDE_CONFIG_DIR'), await $.env.get('HOME'))
  return st.dir
}

export async function pruneRuns($: EngineInterface, st: State): Promise<void> {
  try {
    const dir = `${await dataDir($, st)}/runs`
    const now = await $.clock.now()
    const paths = (await $.fs.list(dir))
      .filter(e => e.kind === 'file' && !e.isLink && /^(codex|agy)-[0-9a-f-]+\.(txt|last\.txt|full\.txt|partial\.txt|patch|agy\.log)$/.test(e.name) && now - e.mtimeMs > RUN_FILE_MAX_AGE_MS)
      .map(e => `${dir}/${e.name}`)
    if (paths.length) await $.process.run(['rm', '-f', '--', ...paths])
  } catch { /* Missing directories and cleanup failures do not prevent startup. */ }
}

type Lost = { agentId: string; text?: string } // text: what the calling session must be told (its own runs only)

// Releases the reservation, logs outcome lost and builds the caller's message. The record stays: the caller deletes it
// once the message is delivered (a duplicate on a crash beats a dropped message). `signal` false skips the stop: the
// process check found no orphaned Codex process, or could not tell.
async function lostRun($: EngineInterface, st: State, record: RunRecord, current: boolean, signal = true): Promise<Lost> {
  st.reconciling.add(record.agentId)
  await quietly(() => removeInflight($, record.agentId))
  await quietly(() => writeLog($, st, { ...record.entry, outcome: 'lost' }))
  // A reload kills the Codex child, but a killed Claude Code process leaves it running (seen live): stop it before the
  // change check. The pattern matches only a codex exec whose -o file is this run's, not a prompt naming its id.
  if (signal) await quietly(async () => {
    const pattern = runPattern(record)
    const r = await $.process.run(['pkill', '-f', pattern])
    if (r.exitCode !== 0) return
    await $.clock.sleep(1000)
    await $.process.run(['pkill', '-KILL', '-f', pattern]) // one that ignored SIGTERM
  })
  if (!current) return { agentId: record.agentId }
  const backend = record.backend ?? 'codex'
  let changed: string[] | null = []
  let notes = ''
  if (record.sandbox === 'workspace-write') {
    changed = null
    await quietly(async () => { changed = changedSince(record.before, await snapshotAll($, record.gitCwd, record.worktrees ?? [])) })
  }
  await quietly(async () => { notes = await $.fs.read(record.outFile) })
  await quietly(() => setRun($, record.rowId, null))
  let detail = ' Nothing was changed; delegate it again.'
  if (changed === null) detail = ' The change check is unknown; do not re-run blindly.'
  else if (changed.length) {
    const saved = await saveWork($, { ...record, cwd: record.gitCwd }, {} as CodexRun, changed)
    detail = ` ${failureText({ reason: 'lost', changed, sandbox: record.sandbox, saved, backend })}`
  }
  const text = `[balancer] ${BACKEND_NAME[backend]} run "${record.description}" (${record.agentId}) ended without a result: Balancer was reloaded or restarted while it ran.` +
    detail + (notes.trim() ? `\n\n${partialBlock('lost', notes, backend)}` : '')
  return { agentId: record.agentId, text }
}

async function dropRecord($: EngineInterface, agentId: string): Promise<void> {
  await quietly(() => $.store.delete(`run/${agentId}`))
}

const codexPattern = (agentId: string) => `codex exec .* -o .*/${agentId}\\.last\\.txt( |$)`
// agy's prompt is an argument, so the match is on the run's own --log-file, which comes after it.
const agyPattern = (agentId: string) => `agy .*--log-file .*/${agentId}\\.agy\\.log( |$)`
const runPattern = (r: Pick<RunRecord, 'agentId' | 'backend'>) => (r.backend === 'antigravity' ? agyPattern : codexPattern)(r.agentId)

// A Codex process is the child of the Claude process that started it; one whose Claude process died is adopted by
// pid 1. A run still running under another live Claude process belongs to another open copy of this session (a resume
// keeps the session id), so it is not lost. A matched process whose parent is another matched one (an npm install's
// native binary under its Node launcher) is judged by that parent. A running process whose parent cannot be read is
// left alone too. Only 'orphaned' leads to a stop signal: with no process found (one may be about to start in another
// copy) or a pgrep that cannot answer, the run is still reported lost but nothing is signalled.
async function codexOwner($: EngineInterface, pattern: string): Promise<'elsewhere' | 'orphaned' | 'none' | 'unknown'> {
  let pids: string[]
  try {
    const r = await $.process.run(['pgrep', '-f', pattern])
    if (r.exitCode === 1) return 'none'
    if (r.exitCode !== 0) return 'unknown'
    pids = r.stdout.split(/\s+/).filter(Boolean)
  } catch { return 'unknown' }
  let orphaned = false
  for (const pid of pids) {
    try {
      const p = await $.process.run(['ps', '-o', 'ppid=', '-p', pid])
      const ppid = p.stdout.trim()
      if (p.exitCode !== 0) return 'elsewhere'
      if (ppid === '1') orphaned = true
      else if (!pids.includes(ppid)) return 'elsewhere'
    } catch { return 'elsewhere' }
  }
  return orphaned ? 'orphaned' : 'none'
}

// True when the log already gives this run an outcome: it ended, and its record only outlived its delivery.
async function launchEnded($: EngineInterface, st: State, record: RunRecord, ended?: ReturnType<typeof endedLaunches>): Promise<boolean> {
  if (!ended) {
    try {
      await st.logQueue(async () => {})
      const text = await $.fs.read(`${await dataDir($, st)}/decisions.jsonl`)
      if (typeof text !== 'string') return false
      ended = endedLaunches(text)
    } catch { return false }
  }
  return ended.ids.has(record.agentId) || (!!record.entry && ended.legacy.has(`${record.entry.session} ${record.entry.t}`))
}

/** Runs a fresh module instance's check of leftover run records, once: this session's records died with an earlier
 * instance (a plugin reload or a restarted process); another session's are cleared only once older than any run can be. */
async function findLost($: EngineInterface, st: State): Promise<Lost[]> {
  if (st.reconciled) return []
  st.reconciled = true
  const out: Lost[] = []
  await quietly(async () => {
    const session = await $.session.id()
    const now = await $.clock.now()
    const keys = (await $.store.keys()).filter(k => k.startsWith('run/'))
    if (!keys.length) return
    // A launch the log already gives an outcome ended: its record outlived a delivery (an earlier version dropped it
    // only once the message entered), so it is dropped quietly.
    let ended = endedLaunches('')
    await quietly(async () => {
      await st.logQueue(async () => {})
      const text = await $.fs.read(`${await dataDir($, st)}/decisions.jsonl`)
      if (typeof text === 'string') ended = endedLaunches(text)
    })
    for (const key of keys) {
      await quietly(async () => {
        const record = await $.store.get(key) as RunRecord | undefined
        if (!record?.agentId || st.runs.has(record.agentId) || st.reconciling.has(record.agentId)) return
        if (await launchEnded($, st, record, ended)) return dropRecord($, record.agentId)
        const current = record.sessionId === session
        if (!current && now - record.startedAt <= st.opts.taskTimeoutMs + 5 * MIN_MS) return
        const owner = await codexOwner($, runPattern(record))
        if (owner === 'elsewhere') return
        // Read both again: another instance may have finished the run since the log was read.
        if (!(await $.store.get(key))) return
        if (await launchEnded($, st, record)) return dropRecord($, record.agentId)
        out.push(await lostRun($, st, record, current, owner === 'orphaned'))
      })
    }
  })
  return out
}

/** At session start: each message is submitted as a turn of its own. Not awaited, since submit resolves only once the
 * prompt has entered; the record goes after that, so a module that dies first sends it again from the next one. */
export async function reconcileRuns($: EngineInterface, st: State): Promise<void> {
  for (const l of await findLost($, st)) {
    if (l.text === undefined) await dropRecord($, l.agentId)
    else void $.prompt.submit({ text: l.text }).then(() => dropRecord($, l.agentId), () => {})
  }
}

// ---------- readings ----------

// Preserve a previously stored limit until its reset, including readings saved by older versions.
function mergeClaude(stored: ProviderReading | null, live: ProviderReading | null, now: number): ProviderReading | null {
  const s = stored ? expireLimit(stored, now) : null
  const picked = mergeUsage(s, live)
  return picked && s?.limitReached && !picked.limitReached ? { ...picked, limitReached: true } : picked
}

async function claudeReading($: EngineInterface, st: State, now: number): Promise<ProviderReading | null> {
  const live = claudeFromUsage((await $.session.usage()).rateLimits, now)
  return mergeClaude(await loadReading($, 'claude'), live, now)
}

async function codexReading($: EngineInterface, st: State, now: number): Promise<ProviderReading | null> {
  let r = st.cache.get('codex', now)
  if (r === undefined) {
    r = await currentCodexReading($, now, st.opts.staleAfterMs)
    st.cache.put('codex', r, now)
  }
  return r ? expireLimit(r, now) : null
}

async function codexUsable($: EngineInterface, st: State, now: number): Promise<boolean> {
  if (st.broken) return false
  if (st.avail && (st.avail.ok || now - st.avail.at < RECHECK_UNAVAILABLE_MS)) return st.avail.ok
  st.avail = { ok: await codexAvailable($), at: now }
  // Missing or logged out: say so once (the slot the spawn-error toast shares), then every call runs on Claude.
  if (!st.avail.ok) await toastOnce($, st)
  return st.avail.ok
}

async function toastOnce($: EngineInterface, st: State): Promise<void> {
  if (st.toasted) return
  st.toasted = true
  await quietly(() => $.ui.toast('Balancer: Codex is not available, subagents run on Claude.'))
}

async function refreshCodex($: EngineInterface, st: State): Promise<void> {
  if (st.refreshing) return
  st.refreshing = true
  try {
    const now = await $.clock.now()
    st.cache.put('codex', await currentCodexReading($, now, 0), now)
  } catch {
    // a failed refresh changes nothing
  } finally {
    st.refreshing = false
  }
}

// One `agy -p /quota` call both reads Antigravity's quota and shows that agy is installed and signed in. A failed call
// makes it unavailable, said once, and it is asked again only after RECHECK_UNAVAILABLE_MS. A fresh stored reading is
// reused once agy was seen working in this module; `force` reads again regardless (after a run, or on a refresh).
async function agyState($: EngineInterface, st: State, now: number, force = false): Promise<{ available: boolean; reading: ProviderReading | null }> {
  if (st.agyBroken) return { available: false, reading: null }
  if (st.agyAvail && !st.agyAvail.ok && now - st.agyAvail.at < RECHECK_UNAVAILABLE_MS) return { available: false, reading: null }
  const stored = await loadReading($, 'antigravity')
  if (!force && st.agyAvail?.ok) {
    const cached = st.cache.get('antigravity', now)
    if (cached !== undefined) return { available: true, reading: cached ? expireLimit(cached, now) : null }
    if (stored && now - stored.readAt < st.opts.staleAfterMs) return { available: true, reading: expireLimit(stored, now) }
  }
  const q = await readAgyQuota($, now)
  st.agyAvail = { ok: q.ok, at: now }
  if (!q.ok) {
    await agyToastOnce($, st)
    return { available: false, reading: null }
  }
  // The quota service answers from replicas a point or two apart: merged like Claude's, a flip never lowers the figure.
  // Read, merge and write as one step, as for Claude: two reads in flight must not save over each other.
  const merged = await st.measureQueue(async () => {
    const m = mergeClaude(await loadReading($, 'antigravity'), q.reading, now)
    if (m) await quietly(() => saveReading($, 'antigravity', m))
    return m
  })
  st.cache.put('antigravity', merged, now)
  return { available: true, reading: merged }
}

async function agyToastOnce($: EngineInterface, st: State): Promise<void> {
  if (st.agyToasted) return
  st.agyToasted = true
  await quietly(() => $.ui.toast('Balancer: Antigravity is not available, subagents run elsewhere.'))
}

async function refreshAgy($: EngineInterface, st: State): Promise<void> {
  if (st.agyRefreshing) return
  st.agyRefreshing = true
  try { await agyState($, st, await $.clock.now(), true) } catch { /* a failed refresh changes nothing */ } finally { st.agyRefreshing = false }
}

// agy reads its agent profiles from ~/.gemini/agents; the profile limits the run to file and sandboxed shell tools.
// Throws when the profile cannot be written: agy would then run without it, or with an old one.
async function ensureAgentFile($: EngineInterface): Promise<void> {
  const home = await $.env.get('HOME')
  if (!home) throw new Error('no HOME for the agy agent profile')
  const path = `${home}/.gemini/agents/${AGY_AGENT}.md`
  let text: unknown
  try { text = await $.fs.read(path) } catch { /* missing */ }
  if (text !== AGY_AGENT_TEXT) await $.fs.write(path, AGY_AGENT_TEXT)
}

const CONTROL_CHAR = /[\x00-\x1f]/

// Seatbelt matches resolved paths, so each folder goes in as given and as resolved. Nothing here throws: an
// unresolvable folder goes in as given, and one with a control character is left out (writes there then fail).
async function sandboxPaths($: EngineInterface, dirs: readonly string[]): Promise<{ writable: string[]; home: string }> {
  const real = async (p: string) => (await $.fs.stat(p, { resolve: true }).catch(() => undefined))?.realPath ?? p
  const writable: string[] = []
  for (const d of dirs) writable.push(d, await real(d))
  for (let i = writable.length - 1; i >= 0; i--) if (CONTROL_CHAR.test(writable[i]!)) writable.splice(i, 1)
  const home = (await $.env.get('HOME')) ?? ''
  const realHome = home ? await real(home) : home
  return { writable, home: CONTROL_CHAR.test(realHome) ? '' : realHome }
}

/** Whether Antigravity may take this call at all: switched on, a writing task, a prompt agy's argv can carry, and no
 * project profile of the same name that would replace Balancer's (agy prefers a workspace's `.agents/agents`). */
async function agyOffered($: EngineInterface, st: State, sandbox: Sandbox, prompt: string, agent: Task['agent'], cwd: string): Promise<boolean> {
  if (!st.opts.antigravity || sandbox === 'read-only' || CONTROL_CHAR.test(cwd)) return false
  if (utf8Bytes(agyPrompt(prompt, cwd, agent)) > AGY_PROMPT_MAX_BYTES) return false
  for (const dir of new Set([cwd, await $.session.root()])) {
    try { if (typeof (await $.fs.read(`${dir}/.agents/agents/${AGY_AGENT}.md`)) === 'string') return false } catch { /* none */ }
  }
  return true
}

// ---------- status, ceilings, nudge (PRD 10, 9) ----------

// The reading the mod already holds: no process is run. A stale one still reads right (its passed resets count as zero).
async function codexKnown($: EngineInterface, st: State, now: number, p: 'codex' | 'antigravity' = 'codex'): Promise<ProviderReading | null> {
  const r = st.cache.get(p, now) ?? (await loadReading($, p))
  return r ? expireLimit(r, now) : null
}

// UI is best effort: a failing status line or toast never changes routing.
async function quietly(fn: () => unknown): Promise<void> {
  try { await fn() } catch { /* nothing to do */ }
}

/** Status line, ceiling toasts and the nudge state, from the readings as they stand. `claudeIn` is the one a measure just took. */
async function observe($: EngineInterface, st: State, claudeIn?: ProviderReading | null): Promise<void> {
  try {
    const now = await $.clock.now()
    const claude = claudeIn !== undefined ? claudeIn : await claudeReading($, st, now)
    const codex = await codexKnown($, st, now)
    const agy = st.opts.antigravity ? await codexKnown($, st, now, 'antigravity') : undefined
    await quietly(() => $.ui.status(formatStatus({ now, claude, codex, last: st.lastRoute, ...(agy !== undefined ? { antigravity: agy } : {}) })))
    const named = [['claude', 'Claude', claude], ['codex', 'Codex', codex], ...(agy !== undefined ? [['antigravity', 'Antigravity', agy] as const] : [])] as const
    for (const [p, name, r] of named) {
      const hit = ceilingHit(r, now, st.opts.config)
      if (hit && !st.atCeiling[p]) await quietly(() => $.ui.toast(ceilingText(name, hit)))
      st.atCeiling[p] = hit !== null
    }
    if (st.opts.nudge) {
      const m = modeNow(st)
      const gap = claude && codex ? gapOf(claude, codex, now) : 0
      // Usable in the full sense, as routing sees it: not limited, below both ceilings, not cooling down (auto only, as in
      // routing). The cheap checks come first: asking whether Codex is installed runs a process.
      const open = codex !== null && m !== 'off' && m !== 'claude' && !codex.limitReached &&
        ceilingHit(codex, now, st.opts.config) === null && !(m === 'auto' && now < st.cooldownUntil)
      const wanted = open && (st.tight || gap > NUDGE_ENTER_GAP)
      const tight = nextTight(st.tight, gap, wanted && (await codexUsable($, st, now)))
      if (tight && !st.tight) st.armed = true
      if (!tight) st.armed = false
      st.tight = tight
    }
  } catch {
    // an unreadable reading changes nothing
  }
}

// One value per run, for the row (types/index.d.ts). Written after the row's tool.call began, so a redraw follows.
async function setRun($: EngineInterface, id: string | undefined, v: RowRun | null): Promise<void> {
  if (id === undefined) return
  await quietly(() => $.state.set({ plugin: 'balancer', key: 'runs', id }, v))
}

// A task reserved while others run, and each of those others, are marked: their usage deltas mix, so none of them may
// teach the estimate, even one that starts and ends inside another.
async function reserve($: EngineInterface, rec: Inflight, others: readonly Inflight[]): Promise<void> {
  if (others.length > 0) {
    for (const o of others) await addInflight($, { ...o, overlapped: true })
    rec = { ...rec, overlapped: true }
  }
  await addInflight($, rec)
}

// ---------- decision log ----------

function writeLog($: EngineInterface, st: State, entry: DecisionEntry): Promise<void> {
  return st.logQueue(async () => {
    try {
      const path = `${await dataDir($, st)}/decisions.jsonl`
      let text = ''
      try {
        const r = await $.fs.read(path)
        text = typeof r === 'string' ? r : ''
      } catch {
        // no log yet
      }
      // shortcut: $.fs has no append, so the whole file (at most 2000 short lines) is rewritten; replace if $.fs gains append.
      await $.fs.write(path, appendCapped(text, JSON.stringify(entry)))
    } catch {
      // best effort: the log never changes routing
    }
  })
}

/** Last decisions across sessions, from the log; this session's list when the log cannot be read. */
async function recentDecisions($: EngineInterface, st: State): Promise<readonly DecisionEntry[]> {
  try {
    await st.logQueue(async () => {}) // let pending log writes land first
    const r = await $.fs.read(`${await dataDir($, st)}/decisions.jsonl`)
    if (typeof r === 'string') return lastDecisions(r)
  } catch { /* fall back */ }
  return st.recent
}

// ---------- eligibility (PRD 8.1) ----------

async function optedOut($: EngineInterface): Promise<boolean> {
  try {
    const root = await $.session.root()
    const text = await $.fs.read(`${root}/.claude/balancer.json`)
    return typeof text === 'string' && (JSON.parse(text) as { codex?: unknown } | null)?.codex === false
  } catch {
    return false // missing or unparseable: not opted out
  }
}

/** The custom type's definition: the first file that exists decides, and it must parse. Null when there is none. */
async function agentDefFor($: EngineInterface, type: string, cwd: string): Promise<AgentDef | null> {
  const configDir = configDirFor(await $.env.get('CLAUDE_CONFIG_DIR'), await $.env.get('HOME'))
  for (const path of agentDefPaths(type, [await $.session.root(), cwd], configDir)) {
    let text: unknown
    try { text = await $.fs.read(path) } catch { continue }
    return typeof text === 'string' ? parseAgentDef(text) : null
  }
  return null
}

/** Null: stays on Claude. Otherwise the custom type's definition, or `{}` for a listed type. */
async function eligible($: EngineInterface, st: State, e: AgentCall): Promise<{ def?: AgentDef } | null> {
  const type = e.subagent_type
  if (type === 'fork' || e.isolation != null || e.name != null || CAPABILITY_RE.test(e.prompt)) return null
  if (await optedOut($)) return null
  let cwd: string
  try {
    cwd = await $.session.cwd()
    await $.fs.stat(cwd)
  } catch {
    return null
  }
  if (type?.includes(':')) return null // a plugin agent: its definition lives elsewhere and cannot be checked
  const listed = type === undefined || st.opts.eligible.has(type)
  if (listed && type === undefined) return {}
  const def = await agentDefFor($, type!, cwd)
  if (listed) return def && unavailableTools(def) ? null : {}
  return def && !unavailableTools(def) ? { def } : null
}

// ---------- Agent hook ----------

type Picked = { d: Decision; entry: DecisionEntry; agentId: string; before: ProviderReading | null; estimate: Cost }

/** Reads every side, decides the route and takes the reservation. Run under `st.exclusive` only. */
async function decideAndReserve($: EngineInterface, st: State, c: {
  mode: Mode; type: string; model: string | undefined; sessionId: string; description: string; prompt: string; offerAgy: boolean
}): Promise<Picked> {
  const { mode, type, model, sessionId } = c
  const now = await $.clock.now()
  const wantCodex = mode === 'auto' || mode === 'codex'
  const excluded = mode === 'claude' ? undefined
    : st.opts.excluded.has(type) ? 'agent-excluded' as const
    : modelExcluded(model, st.opts.excludedModels) ? 'model-excluded' as const : undefined
  const repeat = !excluded && mode !== 'claude' ? takeRepeat(st, sessionId, type, c.description, c.prompt, now) : undefined
  const claude = await claudeReading($, st, now)
  const codex = wantCodex ? await codexReading($, st, now) : null
  const usable = wantCodex && (await codexUsable($, st, now))
  // Codex and Antigravity reservations share the store prefix; Antigravity's carry `backend`.
  const all = mode !== 'claude' ? await listInflight($, now, st.opts.taskTimeoutMs) : []
  const list = all.filter(r => r.backend !== 'antigravity')
  const agyList = all.filter(r => r.backend === 'antigravity')
  const estimate = await loadEstimate($, type)
  const reserved = sumReserved(list)
  const claudeReserved = sumReserved(await listInflight($, now, st.opts.taskTimeoutMs, CLAUDE_INFLIGHT))
  let antigravity: AntigravityInput | undefined
  if (c.offerAgy && !excluded && !repeat) {
    const a = await agyState($, st, now)
    antigravity = {
      reading: a.reading, cost: await loadEstimate($, type, AGY_ESTIMATE), reserved: sumReserved(agyList), inflight: agyList.length,
      maxConcurrent: st.opts.maxConcurrentAntigravity, available: a.available, cooling: mode === 'auto' && now < st.agyCooldownUntil,
    }
  }
  const codexCooling = mode === 'auto' && now < st.cooldownUntil
  const input = {
    now, mode, config: st.opts.config, claude, codex, claudeCost: st.opts.claudeCost, codexCost: estimate,
    reserved, claudeReserved, inflight: list.length, codexAvailable: usable,
  }
  let d: Decision
  // With Antigravity in play, the Codex cooldown is one more reason decide skips Codex; without it, it decides alone.
  if (excluded || repeat || (codexCooling && !antigravity)) {
    d = {
      route: 'claude', reason: excluded ?? repeat ?? 'codex-cooldown', refresh: false,
      claudeAfter: score(claude, now, { fiveHour: st.opts.claudeCost.fiveHour + claudeReserved.fiveHour, sevenDay: st.opts.claudeCost.sevenDay + claudeReserved.sevenDay }),
      codexAfter: score(codex, now, { fiveHour: reserved.fiveHour + estimate.fiveHour, sevenDay: reserved.sevenDay + estimate.sevenDay }),
    }
  } else d = decide(antigravity ? { ...input, codexCooling, antigravity } : input)
  const onAgy = d.route === 'antigravity'
  const cost = onAgy ? antigravity!.cost : estimate
  const entry: DecisionEntry = {
    t: now, session: sessionId, agentType: type, route: d.route, reason: d.reason,
    claudeAfter: Math.round(d.claudeAfter * 10) / 10, codexAfter: Math.round(d.codexAfter * 10) / 10,
    ...(d.antigravityAfter !== undefined ? { antigravityAfter: Math.round(d.antigravityAfter * 10) / 10 } : {}),
    estimate: cost, mode,
  }
  const agentId = newAgentId(onAgy ? 'antigravity' : 'codex')
  if (d.route === 'codex') await reserve($, { id: agentId, sessionId, startedAt: now, cost: estimate, agentType: type }, list)
  else if (onAgy) await reserve($, { id: agentId, sessionId, startedAt: now, cost, agentType: type, backend: 'antigravity' }, agyList)
  else {
    await reserveClaude($, st, agentId, sessionId, type, now)
  }
  return { d, entry, agentId, before: onAgy ? antigravity!.reading : codex, estimate: cost }
}

export async function onAgent($: EngineInterface, st: State, e: AgentCall, next: Next<'tool.call', AgentCall>) {
  const mode = modeNow(st)
  if (mode === 'off') return next(e)
  const ok = await eligible($, st, e)
  if (!ok) return next(e)
  const def = ok.def // read once: eligibility and the task share it
  const model = e.model ?? defModel(def) // the call's own model wins over its agent file's, as for the model map

  const type = e.subagent_type ?? 'general-purpose'
  const sessionId = await $.session.id()
  const cwd = await $.session.cwd() // before the reservation: nothing after it may throw before the run owns it
  const dd = await dataDir($, st)
  // The hook cannot read the session's mode: only the Agent call's own argument. A seated security plugin
  // (cc-plugin-sec-default) sends classic events and prompt.attachment past user plugins, so neither is hooked.
  const planMode = (e as { mode?: string }).mode === 'plan'

  const sandbox = sandboxFor(e.subagent_type, planMode, def?.tools)
  const agent = def ? { type, body: def.body } : undefined
  const requestedEffort = (e as { effort?: string }).effort ?? (def ? codexEffort(def) : undefined)
  const offerAgy = (mode === 'auto' || mode === 'antigravity') && (await agyOffered($, st, sandbox, e.prompt, agent, cwd))

  // Decide and reserve in one step: a second call starting now must see this call's reservation.
  const picked = await st.exclusive(() => decideAndReserve($, st, { mode, type, model, sessionId, description: e.description, prompt: e.prompt, offerAgy }))

  pushRecent(st.recent, picked.entry)
  st.lastRoute = picked.d.route
  if (picked.d.refresh) void refreshCodex($, st)
  if (picked.d.refreshAntigravity) void refreshAgy($, st)
  if (picked.d.route === 'claude') {
    return nextOnClaude($, st, picked.agentId, e, next, async () => {
      await writeLog($, st, picked.entry)
      await observe($, st)
    })
  }

  const agentId = picked.agentId
  const backend: Backend = picked.d.route
  const agyModel = backend === 'antigravity' ? agyModelFor(model, st.opts.agyModelMap, st.opts.agyModel, requestedEffort) : undefined
  const task: Task = {
    agentId, sessionId, type, description: e.description, prompt: e.prompt, rowId: e.tool_use_id,
    cwd, sandbox, backend,
    effort: agyModel !== undefined ? agyEffortOf(agyModel) : (def && codexEffort(def)) ?? effortFor(model, st.opts.effortMap),
    outFile: `${dd}/runs/${agentId}.last.txt`, base: `${dd}/runs/${agentId}`,
    model: agyModel ?? codexModelFor(model, st.opts.modelMap, st.opts.codexModel),
    ...(e.model !== undefined ? { callModel: e.model } : {}),
    ...((e as { effort?: string }).effort !== undefined ? { noRedo: 'effort' as const } : (e as { mode?: string }).mode !== undefined ? { noRedo: 'mode' as const } : {}),
    ...(agent ? { agent } : {}),
    estimate: picked.estimate, before: picked.before, entry: picked.entry,
  }

  if (backend === 'antigravity') task.entry.antigravityModel = task.model
  else task.entry.codexModel = task.model ?? 'default'
  task.entry.agentId = agentId
  await setRun($, task.rowId, { model: task.model ?? 'default', effort: task.effort, running: true, ...rowBackend(task) })
  await observe($, st)

  // The 2.1.321 input type omits run_in_background; the model may still send it.
  if ((e as { run_in_background?: boolean }).run_in_background === false) {
    const ac = new AbortController()
    const abort = () => ac.abort()
    if (next.signal.aborted) abort()
    else next.signal.addEventListener('abort', abort, { once: true })
    const done = runTask($, st, task, ac.signal, `${dd}/runs/${agentId}.txt`, false)
    st.runs.set(agentId, { ac, sessionId, description: e.description, done: done.then(() => {}, () => {}) })
    let s: Settled
    try {
    s = await done
    await quietly(() => $.store.delete(`run/${agentId}`)) // the run has ended; a reload during a Claude fallback is not a lost run
    if (s.kind === 'ok') return { result: completedRecord({ agentId, text: s.report, prompt: e.prompt, durationMs: s.durationMs, agentType: type }) }
    if (s.kind === 'aborted') return { deny: `Balancer: the ${BACKEND_NAME[backend]} run was interrupted` }
    if (s.sandbox === 'read-only' || (s.changed !== null && s.changed.length === 0)) {
      await fellBack($, st, task, s.reason)
      if (s.reason === 'blocked') await logRedo($, st, task)
      const reservation = newAgentId()
      try { await reserveClaude($, st, reservation, sessionId, type, await $.clock.now()) } catch { return await next(e) }
      return await nextOnClaude($, st, reservation, e, next)
    }
    if (s.reason === 'blocked') await quietly(() => armRepeat($, st, task))
    return { result: completedRecord({ agentId, text: failureText(s), prompt: e.prompt, durationMs: 0, agentType: type }) }
    } finally {
      await quietly(() => $.store.delete(`run/${agentId}`))
      st.runs.delete(agentId)
      next.signal.removeEventListener('abort', abort)
    }
  }

  const outputFile = `${dd}/runs/${agentId}.txt`
  const ac = new AbortController()
  const done = (async () => {
    try {
      const s = await runTask($, st, task, ac.signal, `${dd}/runs/${agentId}.full.txt`, true)
      // Codex has ended, so the run is no longer one a later module instance may report lost. The message below can
      // wait long for an idle session; a module that dies first loses it (an ok report stays in the output file).
      await quietly(() => $.store.delete(`run/${agentId}`))
      st.runs.delete(agentId)
      await deliverBackground($, st, task, s, outputFile)
    } catch {
      // A detached run has nobody to throw to. A record left by a runTask that threw makes the next instance report it lost.
    } finally {
      st.runs.delete(agentId)
    }
  })()
  st.runs.set(agentId, { ac, sessionId, description: e.description, done })
  return { result: asyncLaunchedRecord({ agentId, description: e.description, prompt: e.prompt, outputFile }) }
}

// ---------- one Codex run, both modes ----------

// Where Codex may write and where git is asked, for a workspace-write run (DW29, DW30). `gitCwd` is the repository's top
// folder when there is one, since git status paths are relative to it. Grants come only from the user's data folder.
async function writableRoots($: EngineInterface, st: State, cwd: string, prompt: string): Promise<{ gitCwd: string; addDirs: string[]; worktrees: string[] }> {
  const home = await $.env.get('HOME')
  const usable = async (d: string) => {
    if (!safeDirSyntax(d, home)) return false
    try { return (await $.fs.stat(d)).kind === 'dir' } catch { return false }
  }
  let roots: { toplevel: string; commonDir: string } | null = null
  try {
    const r = await $.process.run(['git', 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'], { cwd })
    if (r.exitCode === 0) roots = parseGitRoots(r.stdout)
  } catch { /* not a repository */ }
  const root = await $.session.root()
  const dirs: string[] = []
  const worktrees: string[] = []
  if (roots) {
    const top = roots.toplevel.replace(/\/+/g, '/')
    if (top !== cwd.replace(/\/+/g, '/') && (await usable(top))) dirs.push(top)
    // A brief that names a sibling linked worktree of this repository (the shell in one checkout, the work in another)
    // makes that worktree writable. Only roots git lists for this repository qualify, never a path taken from the brief.
    // A brief file the prompt names counts too, so a brief kept in the main checkout can name the worktree.
    try {
      const listed = await $.process.run(['git', 'worktree', 'list', '--porcelain'], { cwd: roots.toplevel })
      if (listed.exitCode === 0) {
        const all = parseWorktrees(listed.stdout)
        const fromFiles = (await briefTexts($, prompt, cwd, [top, ...all])).flatMap(t => namedWorktrees(t, all))
        for (const d of new Set([...namedWorktrees(prompt, all), ...fromFiles])) {
          if (d !== top && (await usable(d))) worktrees.push(d)
        }
      }
    } catch { /* none named */ }
    dirs.push(...worktrees)
  } else {
    const normalizedRoot = root.replace(/\/+/g, '/')
    if (cwd.replace(/\/+/g, '/').startsWith(normalizedRoot.replace(/\/+$/, '') + '/') && (await usable(normalizedRoot))) dirs.push(normalizedRoot)
  }
  let grants: string[] = []
  try { grants = grantsFor(await $.fs.read(`${await dataDir($, st)}/writable-dirs.json`), roots ? projectKey(roots.commonDir) : root) } catch { /* no file */ }
  for (const grant of grants) {
    const d = grant.replace(/\/+/g, '/')
    if (await usable(d)) dirs.push(d)
  }
  return { gitCwd: roots?.toplevel ?? cwd, addDirs: [...new Set(dirs)], worktrees }
}

// The text of each file the prompt names that is a regular file of at most BRIEF_MAX_BYTES landing inside one of
// `roots` (the repository and its listed worktrees), read where it lands. Paths inside these files are not followed.
// Anything that cannot be placed or read is skipped. The text is only matched against worktree roots, never kept.
async function briefTexts($: EngineInterface, prompt: string, cwd: string, roots: readonly string[]): Promise<string[]> {
  const paths = briefPaths(prompt, cwd)
  if (!paths.length) return []
  const stat = (p: string) => $.fs.stat(p, { resolve: true }).catch(() => undefined)
  const bases: string[] = []
  for (const r of new Set(roots)) {
    const s = await stat(r)
    if (s?.kind === 'dir' && s.realPath && s.realPath.length > 1) bases.push(`${s.realPath.replace(/\/+$/, '')}/`)
  }
  const seen = new Set<string>()
  const texts: string[] = []
  for (const p of paths) {
    const s = await stat(p)
    const real = s?.realPath
    if (s?.kind !== 'file' || s.size > BRIEF_MAX_BYTES || !real || seen.has(real) || !bases.some(b => real.startsWith(b))) continue
    seen.add(real)
    try {
      const t = await $.fs.read(real)
      if (typeof t === 'string' && utf8Bytes(t) <= BRIEF_MAX_BYTES) texts.push(t)
    } catch { /* skipped */ }
  }
  return texts
}

// The change check: the shell's repository plus each brief-named worktree, whose lines carry its root so the paths name
// the right folder. One unreadable status makes the whole check unknown, never "nothing changed".
async function snapshotAll($: EngineInterface, gitCwd: string, worktrees: readonly string[]): Promise<string[] | null> {
  const all = await gitSnapshot($, gitCwd)
  for (const wt of worktrees) {
    if (!all) return null
    const s = await gitSnapshot($, wt)
    if (!s) return null
    all.push(...s.map(l => `${wt}/${l}`))
  }
  return all
}

/** The backend's reading after a run: stored, taught to the estimate when no other task mixed in, marked limited on a
 * limit, and the backend marked unusable when it could not start. */
async function readAfterRun($: EngineInterface, st: State, c: Task, run: CodexRun, overlapped: boolean, now: number): Promise<ProviderReading | null> {
  const agy = c.backend === 'antigravity'
  let after: ProviderReading | null = null
  const provider = agy ? 'antigravity' as const : 'codex' as const
  // Only tasks on the same backend mix its usage delta.
  const sameBackend = (r: Inflight) => (r.backend === 'antigravity') === agy
  if (agy) {
    if (run.outcome !== 'spawn-error') {
      try { after = (await agyState($, st, now, true)).reading } catch { /* best effort */ }
    }
  } else if (run.threadId) {
    try { after = await readCodexRollout($, now, run.threadId) } catch { /* best effort */ }
    if (after) {
      await quietly(() => saveReading($, 'codex', after!))
      await quietly(() => st.cache.put('codex', after!, now))
    }
  }
  if (after && run.outcome !== 'aborted') {
    await quietly(async () => {
      const others = (await listInflight($, now, st.opts.taskTimeoutMs)).filter(sameBackend).length > 0
      await saveEstimate($, c.type, updateEstimate(c.estimate, c.before, after!, overlapped || others), agy ? AGY_ESTIMATE : undefined)
    })
  }
  if (run.limitHit) {
    const limit: ProviderReading = { ...(after ?? c.before ?? emptyReading(now)), readAt: now, limitReached: true }
    await quietly(() => saveReading($, provider, limit))
    await quietly(() => st.cache.put(provider, limit, now))
  }
  if (run.outcome === 'spawn-error') {
    if (agy) {
      st.agyBroken = true
      await agyToastOnce($, st)
    } else {
      st.broken = true
      await quietly(() => toastOnce($, st))
    }
  }
  return after
}

const rowBackend = (c: Pick<Task, 'backend'>) => (c.backend === 'antigravity' ? { backend: 'antigravity' as const } : {})

async function runTask($: EngineInterface, st: State, c: Task, signal: AbortSignal, fullTextPath: string, background: boolean): Promise<Settled> {
  const git = c.sandbox === 'workspace-write'
  const agy = c.backend === 'antigravity'
  // nothing here may throw before the run owns its reservation
  const none = { gitCwd: c.cwd, addDirs: [] as string[], worktrees: [] as string[] }
  const roots = git ? await writableRoots($, st, c.cwd, c.prompt).catch(() => none) : none
  c.gitCwd = roots.gitCwd
  c.worktrees = roots.worktrees
  let run: CodexRun
  let before: string[] | null = null
  let overlapped = false
  try {
    if (git) before = await snapshotAll($, roots.gitCwd, roots.worktrees)
    const record: RunRecord = { agentId: c.agentId, sessionId: c.sessionId, description: c.description, background, ...(c.rowId ? { rowId: c.rowId } : {}), sandbox: c.sandbox, gitCwd: roots.gitCwd, worktrees: roots.worktrees, before, outFile: c.outFile, base: c.base, startedAt: await $.clock.now(), type: c.type, entry: c.entry, ...rowBackend(c) }
    await quietly(() => $.store.set(`run/${c.agentId}`, record))
    // Codex does not create the folder of its -o file; $.fs.write makes missing parents.
    try { await $.fs.write(c.outFile, '') } catch { /* best effort */ }
    if (agy) {
      // Without its profile agy would run with its default tools, so the run stops here and falls back like a failed start.
      const profiled = await ensureAgentFile($).then(() => true, () => false)
      const { writable, home } = await sandboxPaths($, [c.cwd, ...roots.addDirs])
      run = profiled
        ? await runCodex($, {
          argv: buildAgyArgv({ model: c.model!, prompt: c.prompt, cwd: c.cwd, addDirs: roots.addDirs, logFile: `${c.base}.agy.log`, writable, home, ...(c.agent ? { agent: c.agent } : {}) }),
          cwd: c.cwd, timeoutMs: st.opts.taskTimeoutMs, signal, parser: createAgyParser,
        })
        : { outcome: 'spawn-error', exitCode: null, failureMessage: 'could not write the agy agent profile', limitHit: false, durationMs: 0 }
    } else {
      const built = buildCodexArgv({
        cwd: c.cwd, sandbox: c.sandbox, effort: c.effort, model: c.model,
        outFile: c.outFile, prompt: c.prompt, addDirs: roots.addDirs, ...(c.agent ? { agent: c.agent } : {}),
      })
      run = await runCodex($, {
        argv: built.argv, ...(built.input !== undefined ? { input: built.input } : {}),
        cwd: c.cwd, timeoutMs: st.opts.taskTimeoutMs, signal,
      })
    }
  } finally {
    try {
      // A task that started while another ran (or had another start under it) was marked when it reserved.
      overlapped = ((await $.store.get(`inflight/${c.agentId}`)) as Partial<Inflight> | undefined)?.overlapped === true
      await removeInflight($, c.agentId)
    } catch { /* expires by age */ }
  }

  const now = await $.clock.now()
  const after = await readAfterRun($, st, c, run, overlapped, now)

  c.entry.durationMs = run.durationMs
  c.entry.outcome = run.outcome
  if (run.exitCode !== null) c.entry.exitCode = run.exitCode
  const delta = deltaOf(c.before, after)
  if (delta) c.entry.delta = delta
  await quietly(() => writeLog($, st, c.entry))

  await quietly(() => setRun($, c.rowId, run.outcome === 'aborted' ? null : {
    model: c.model ?? 'default', effort: c.effort, running: false, durationMs: run.durationMs, ...(delta ? { delta5h: delta.fiveHour } : {}), ...rowBackend(c),
    ...(run.outcome === 'ok' && run.finalMessage !== undefined ? {} : { failed: true }),
  }))
  await quietly(() => observe($, st))

  if (run.outcome === 'aborted') return { kind: 'aborted' }
  const afterGit = git ? await snapshotAll($, roots.gitCwd, roots.worktrees) : null
  if (run.outcome === 'ok' && run.finalMessage !== undefined) {
    const cut = run.finalMessage.length > st.opts.maxResultChars
    if (cut) { try { await $.fs.write(fullTextPath, run.finalMessage) } catch { /* the report still says it was cut */ } }
    return {
      kind: 'ok', durationMs: run.durationMs,
      report: buildReport({
        finalMessage: run.finalMessage, model: c.model, effort: c.effort, durationMs: run.durationMs, threadId: run.threadId,
        maxResultChars: st.opts.maxResultChars, ...(cut ? { fullTextPath } : {}), gitStatus: afterGit, sandbox: c.sandbox, backend: c.backend,
      }),
    }
  }
  const reason = reasonOf(run, c.backend)
  const changed = git ? changedSince(before, afterGit) : []
  return { kind: 'fail', reason, changed, sandbox: c.sandbox, saved: await saveWork($, c, run, changed), backend: c.backend }
}

// Best effort, never throws: a failed write or git call changes nothing but what the text can name.
async function saveWork($: EngineInterface, c: Pick<Task, 'base' | 'gitCwd' | 'cwd' | 'worktrees'>, run: CodexRun, changed: string[] | null): Promise<Saved> {
  const saved: Saved = {}
  if (run.finalMessage) {
    saved.partial = { text: run.finalMessage }
    try {
      await $.fs.write(`${c.base}.partial.txt`, run.finalMessage)
      saved.partial.path = `${c.base}.partial.txt`
    } catch { /* the text is still given, without a path */ }
  }
  if (run.threadId && (run.limitHit || run.outcome === 'timeout')) saved.resumeThreadId = run.threadId
  if (changed && changed.length > 0) {
    // A path in a brief-named worktree carries its root: git is asked in that worktree, about the path relative to it.
    const groups = new Map<string, string[]>()
    for (const p of changed) {
      const wt = [...(c.worktrees ?? [])].sort((a, b) => b.length - a.length).find(d => p.startsWith(d + '/')) ?? '' // the innermost of nested ones
      groups.set(wt, [...(groups.get(wt) ?? []), p])
    }
    const patches: string[] = []
    for (const [wt, paths] of groups) {
      try {
        const cwd = wt || (c.gitCwd ?? c.cwd)
        const rel = wt ? paths.map(p => p.slice(wt.length + 1)) : paths
        const ls = await $.process.run(['git', 'ls-files', '-z', '--', ...rel], { cwd })
        if (ls.exitCode !== 0) continue
        const tracked = ls.stdout.split('\0').filter(Boolean)
        saved.untracked = [...(saved.untracked ?? []), ...paths.filter((_, i) => !tracked.includes(rel[i]!))]
        if (tracked.length > 0) {
          const prefix = wt ? [`--src-prefix=a${wt}/`, `--dst-prefix=b${wt}/`] : []
          const d = await $.process.run(['git', 'diff', 'HEAD', ...prefix, '--', ...tracked], { cwd })
          if (d.exitCode === 0 && d.stdout.length > 0) patches.push(d.stdout)
        }
      } catch { /* no patch for this folder */ }
    }
    if (patches.length > 0) {
      try {
        await $.fs.write(`${c.base}.patch`, patches.join(''))
        saved.patchPath = `${c.base}.patch`
      } catch { /* no patch */ }
    }
  }
  return saved
}

async function deliverBackground($: EngineInterface, st: State, c: Task, s: Settled, outputFile: string): Promise<void> {
  if (s.kind === 'aborted') return
  const name = BACKEND_NAME[c.backend]
  let text: string
  if (s.kind === 'ok') {
    await quietly(() => $.fs.write(outputFile, s.report)) // the message below is the report's delivery
    text = `[balancer] Background agent "${c.description}" (${c.agentId}) finished on ${name}.\n\n${s.report}`
  } else if (s.reason === 'blocked' && (s.sandbox === 'read-only' || (s.changed !== null && s.changed.length === 0))) {
    // Nothing was changed, so the task is redone once on Claude: no cooldown, since the backend itself worked.
    const notes = s.saved.partial ? partialBlock('blocked', s.saved.partial.text, c.backend) : undefined
    const r = c.noRedo ? { failed: c.noRedo } : await startRedo($, st, c, notes)
    if (!('agentId' in r)) await quietly(() => armRepeat($, st, c))
    // Codex's own one-line reason, so the caller hears an objection (say, to its plan) directly, not only via the redo.
    const reason = s.saved.partial ? blockedReason(s.saved.partial.text) : undefined
    const why = reason ? `${name}'s reason: "${reason}". ` : ''
    // The engine delivers the redo's own report as its notification; this message only links it to the Codex id the model holds.
    text = 'agentId' in r
      ? `[balancer] ${name} reported "${c.description}" (${c.agentId}) blocked, nothing was changed. ${why}` +
        `Balancer is redoing it once on Claude as background agent ${r.agentId}; its report will come from that agent.`
      : c.noRedo
      ? `[balancer] ${name} reported "${c.description}" (${c.agentId}) blocked, nothing was changed. ${why}It was not redone on Claude ` +
        `because the call set ${c.noRedo}, which a redo started by Balancer cannot carry. ${AGAIN}` + (notes ? `\n\n${notes}` : '')
      : `[balancer] ${name} reported "${c.description}" (${c.agentId}) blocked, nothing was changed, and the Claude redo could not start (${r.failed}). ${why}${AGAIN}` +
        (notes ? `\n\n${notes}` : '')
  } else if (s.sandbox === 'read-only' || (s.changed !== null && s.changed.length === 0)) {
    const until = (await $.clock.now()) + COOLDOWN_MS
    if (c.backend === 'antigravity') st.agyCooldownUntil = until
    else st.cooldownUntil = until
    await fellBack($, st, c, s.reason, true)
    text = `[balancer] ${name} could not run "${c.description}" (${s.reason}), nothing was changed, ` +
      `delegate it again and it will run ${c.backend === 'antigravity' ? 'elsewhere' : 'on Claude'}.` +
      (s.saved.partial ? `\n\n${partialBlock(s.reason, s.saved.partial.text, c.backend)}\nPut them in the new brief if they help.` : '')
  } else {
    if (s.reason === 'blocked') await quietly(() => armRepeat($, st, c))
    text = `[balancer] Background agent "${c.description}" (${c.agentId}): ` +
      failureText(s)
  }
  await $.prompt.submit({ text })
}

const AGAIN = 'Delegate it again with the same description; that call will run on Claude.'

async function armRepeat($: EngineInterface, st: State, c: Task): Promise<void> {
  const now = await $.clock.now()
  const description = sameDescription(c.description)
  // One armed entry per call: a second blocked run of the same call does not move a second repeat.
  st.blockedCalls = st.blockedCalls.filter(b => b.until > now &&
    !(b.sessionId === c.sessionId && b.type === c.type && b.description === description && b.prompt === c.prompt))
  st.blockedCalls.push({ sessionId: c.sessionId, type: c.type, description: sameDescription(c.description), prompt: c.prompt, until: now + REPEAT_WINDOW_MS, backend: c.backend })
}

/** Once, for the session's repeat of a blocked call that was not redone: the reason it goes to Claude. */
function takeRepeat(st: State, sessionId: string, type: string, description: string, prompt: string, now: number): ReasonCode | undefined {
  const i = st.blockedCalls.findIndex(b => b.until > now && b.sessionId === sessionId && b.type === type &&
    (b.description === sameDescription(description) || b.prompt === prompt))
  if (i < 0) return undefined
  const [b] = st.blockedCalls.splice(i, 1)
  return b!.backend === 'antigravity' ? 'antigravity-blocked-repeat' : 'codex-blocked-repeat'
}

// The decision log's line for a redo: the outside entry's numbers, now routed to Claude.
async function logRedo($: EngineInterface, st: State, c: Task): Promise<void> {
  const { session, agentType, claudeAfter, codexAfter, antigravityAfter, estimate, mode } = c.entry
  const entry: DecisionEntry = {
    t: await $.clock.now(), session, agentType, route: 'claude', reason: c.backend === 'antigravity' ? 'antigravity-blocked' : 'codex-blocked',
    claudeAfter, codexAfter, ...(antigravityAfter !== undefined ? { antigravityAfter } : {}), estimate, mode,
  }
  pushRecent(st.recent, entry)
  await writeLog($, st, entry)
}

/** Spawns the one Claude redo of a blocked background run: its agent id, or why it could not start. */
async function startRedo($: EngineInterface, st: State, c: Task, notes: string | undefined): Promise<{ agentId: string } | { failed: string }> {
  const reservation = newAgentId()
  let agentId: string
  try {
    await reserveClaude($, st, reservation, c.sessionId, c.type, await $.clock.now())
    const r = await $.agent.spawn({
      prompt: notes ? `${c.prompt}\n\n${notes}` : c.prompt, description: c.description, subagentType: c.type, cwd: c.cwd,
      ...(c.callModel !== undefined ? { model: c.callModel } : {}),
    })
    const deny = (r as { deny?: string }).deny
    if (deny !== undefined || !r.agentId) throw new Error(deny ?? 'no agent id')
    const mapped = mapAgent(st, r.agentId, reservation)
    agentId = r.agentId
    if (!mapped) await quietly(() => releaseClaude($, st, reservation))
  } catch (err) {
    await quietly(() => releaseClaude($, st, reservation))
    return { failed: String((err as { message?: unknown })?.message ?? err).slice(0, 200) }
  }
  await logRedo($, st, c)
  await quietly(() => $.ui.toast(`Balancer: ${BACKEND_NAME[c.backend]} reported blocked, redoing the task on Claude.`))
  return { agentId }
}

// A failure that put the task back on Claude: the row loses its outside line, and the person is told (once, spawn errors already were).
async function fellBack($: EngineInterface, st: State, c: Task, reason: string, cooling = false): Promise<void> {
  await setRun($, c.rowId, null)
  if (reason === MISSING[c.backend]) return
  const later = c.backend === 'antigravity' ? 'subagents skip Antigravity for the next 15 minutes.' : 'subagents run on Claude for the next 15 minutes.'
  await quietly(() => $.ui.toast(
    `Balancer: ${BACKEND_NAME[c.backend]} failed (${reason}), ${cooling ? later : 'the task ran on Claude.'}`,
  ))
}

// ---------- other hooks ----------

export async function onTaskStop($: EngineInterface, st: State, e: TaskStopCall, next: Next<'tool.call', TaskStopCall>) {
  const id = e.task_id ?? e.shell_id
  const run = id === undefined ? undefined : st.runs.get(id)
  if (id === undefined) return next(e)
  if (!run) {
    const record = await $.store.get(`run/${id}`) as RunRecord | undefined
    const name = BACKEND_NAME[record?.agentId === id ? record.backend ?? 'codex' : id.startsWith('agy-') ? 'antigravity' : 'codex']
    if (record?.agentId === id && record.sessionId !== await $.session.id()) {
      return { deny: `Balancer: ${name} run ${id} belongs to another session; only that session can stop it.` }
    }
    if (record?.agentId === id && !st.reconciling.has(id) && await launchEnded($, st, record)) {
      await dropRecord($, id)
      return { deny: `Balancer: ${name} run ${id} is not running; it already ended. Its result, if any, was delivered as a message.` }
    }
    const owner = record?.agentId === id ? await codexOwner($, runPattern(record)) : 'none'
    if (owner === 'elsewhere') {
      return { deny: `Balancer: ${name} run ${id} is running in another open copy of this session; only that copy can stop it.` }
    }
    // Read both again: another instance may have finished the run during the process check.
    if (record?.agentId === id && !st.reconciling.has(id) && (!(await $.store.get(`run/${id}`)) || await launchEnded($, st, record))) {
      await dropRecord($, id)
      return { deny: `Balancer: ${name} run ${id} is not running; it already ended. Its result, if any, was delivered as a message.` }
    }
    if (record?.agentId === id && !st.reconciling.has(id)) {
      // The run died with an earlier module instance; the answer itself tells the model, so no prompt is submitted.
      const lost = await lostRun($, st, record, true, owner === 'orphaned')
      await dropRecord($, id)
      const stopped = taskStopRecord({ taskId: id, description: record.description })
      return { result: lost.text ? { ...stopped, message: lost.text } : stopped }
    }
    if (id.startsWith('codex-') || id.startsWith('agy-')) return { deny: `Balancer: ${name} run ${id} is not running; it already ended. Its result, if any, was delivered as a message.` }
    return next(e)
  }
  run.ac.abort()
  await run.done // the child is killed and the reservation released before the model hears back
  return { result: taskStopRecord({ taskId: id, description: run.description }) }
}

export async function onSessionEnd($: EngineInterface, st: State, e: { sessionId: string }) {
  const mine = [...st.runs.values()].filter(r => r.sessionId === e.sessionId)
  for (const r of mine) r.ac.abort()
  await Promise.allSettled(mine.map(r => r.done))
  for (const [id, sessionId] of st.claudeReservations) {
    if (sessionId === e.sessionId) await releaseClaude($, st, id)
  }
}

async function reserveClaude($: EngineInterface, st: State, id: string, sessionId: string, type: string, startedAt: number): Promise<void> {
  await addInflight($, { id, sessionId, startedAt, cost: st.opts.claudeCost, agentType: type }, CLAUDE_INFLIGHT)
  st.claudeReservations.set(id, sessionId)
}

/** `next(e)` under a Claude reservation: released when the call ends, or, for a background launch, at the agent's turn.complete. */
async function nextOnClaude(
  $: EngineInterface, st: State, reservation: string, e: AgentCall, next: Next<'tool.call', AgentCall>, before?: () => Promise<void>,
) {
  let background = false
  try {
    await before?.()
    const result = await next(e)
    const value = 'result' in result ? result.result : undefined
    if (st.claudeReservations.has(reservation) && value && typeof value === 'object' && 'status' in value && value.status === 'async_launched' && 'agentId' in value && typeof value.agentId === 'string') {
      background = mapAgent(st, value.agentId, reservation)
    }
    return result
  } finally {
    if (!background) await quietly(() => releaseClaude($, st, reservation)) // a store error must not replace the call's result
  }
}

/** Maps a launched agent to its reservation. False when its turn.complete already came: the caller releases at once. */
function mapAgent(st: State, agentId: string, reservation: string): boolean {
  if (st.completedEarly.delete(agentId)) return false
  st.claudeAgents.set(agentId, reservation)
  return true
}

async function releaseClaude($: EngineInterface, st: State, id: string): Promise<void> {
  st.claudeReservations.delete(id)
  for (const [agentId, reservationId] of st.claudeAgents) if (reservationId === id) st.claudeAgents.delete(agentId)
  await removeInflight($, id, CLAUDE_INFLIGHT)
}

export async function onTurnComplete($: EngineInterface, st: State, e: TurnCompleteInput, next: Next<'turn.complete'>) {
  const id = e.agentId === undefined ? undefined : st.claudeAgents.get(e.agentId)
  if (e.agentId !== undefined && !id) {
    st.completedEarly.add(e.agentId)
    if (st.completedEarly.size > 100) st.completedEarly.delete(st.completedEarly.values().next().value!)
  }
  if (id) await quietly(() => releaseClaude($, st, id))
  return next(e)
}

export async function onMeasure($: EngineInterface, st: State, e: SessionMeasureInput) {
  const { tokens, window } = e.context
  if (tokens !== undefined) {
    if (st.tight && st.lastContextTokens !== undefined && st.lastContextTokens >= window * 0.2 && tokens < st.lastContextTokens / 2) st.armed = true
    st.lastContextTokens = tokens
  }
  const now = await $.clock.now()
  const live = claudeFromUsage(e.rateLimits, now)
  // read, merge and write as one step: a lower reading that read the old value must not land after a higher one
  const merged = await st.measureQueue(async () => {
    const stored = await loadReading($, 'claude')
    const m = live ? (mergeClaude(stored, live, now) ?? live) : mergeClaude(stored, null, now)
    if (live) await saveReading($, 'claude', m ?? live)
    return m
  })
  await observe($, st, merged)
}

export async function onBalance($: EngineInterface, st: State, args: string): Promise<{ text: string }> {
  const a = parseBalanceArgs(args)
  if (a.kind === 'usage') return { text: st.opts.antigravity ? USAGE_LINE : USAGE_LINE.replace('|antigravity', '') }
  if (a.kind === 'set') {
    st.sessionMode = a.mode
    return { text: `Balancer mode is now ${a.mode} for this session.` }
  }
  const now = await $.clock.now()
  const all = await listInflight($, now, st.opts.taskTimeoutMs)
  let antigravity: Parameters<typeof formatBalance>[0]['antigravity']
  if (st.opts.antigravity) {
    const a = await agyState($, st, now)
    antigravity = { reading: a.reading, available: a.available, cooldownUntil: st.agyCooldownUntil, inflight: all.filter(r => r.backend === 'antigravity') }
  }
  return {
    text: formatBalance({
      now, mode: modeNow(st), modeFromCommand: st.sessionMode !== undefined,
      claude: await claudeReading($, st, now), codex: await codexReading($, st, now),
      codexAvailable: await codexUsable($, st, now), cooldownUntil: st.cooldownUntil,
      inflight: all.filter(r => r.backend !== 'antigravity'), recent: await recentDecisions($, st),
      ...(antigravity ? { antigravity } : {}),
    }),
  }
}

// ---------- nudge (PRD 9) ----------

/** Attaches the armed reminder to a typed prompt, once. Not to a slash command or a prompt the person did not type.
 * When session.start did not check leftover run records, the first typed prompt does, and carries their messages as
 * context: a prompt submitted from inside this hook would wait for an idle session. */
export async function onPromptSubmit($: EngineInterface, st: State, e: PromptSubmitInput, next: Next<'prompt.submit'>) {
  const typed = !e.command && !e.isMeta
  const lost = typed ? await findLost($, st) : []
  const notes = lost.flatMap(l => l.text === undefined ? [] : [l.text])
  const nudge = typed && modeNow(st) !== 'off' && modeNow(st) !== 'claude' && st.tight && st.armed
  if (nudge) st.armed = false
  const r = notes.length || nudge ? await next({ ...e, context: [...(e.context ?? []), ...notes, ...(nudge ? [NUDGE_TEXT] : [])] }) : await next(e)
  for (const l of lost) await dropRecord($, l.agentId)
  return r
}

// ---------- /codex <task> (PRD 10) ----------

// Same runner, reservation and post-run reading as an Agent run, but asked for by the person: no routing decision,
// no Claude call. A failed run is reported in the answer; nothing falls back, since no Claude task waits.
export async function onCodexCommand($: EngineInterface, st: State, args: string): Promise<{ text: string }> {
  const task = args.trim()
  if (task === '') return { text: CODEX_USAGE }
  if (modeNow(st) === 'off') return { text: 'Balancer is off for this session (mode off), so /codex will not run. Use /balance auto to turn it on.' }
  if (await optedOut($)) return { text: 'This project opted out of Codex (.claude/balancer.json has "codex": false), so /codex will not run here.' }
  const sessionId = await $.session.id()
  const cwd = await $.session.cwd()
  const dd = await dataDir($, st)
  const type = 'command'
  const picked = await st.exclusive(async () => {
    const now = await $.clock.now()
    if (!(await codexUsable($, st, now))) return null
    const claude = await claudeReading($, st, now)
    const codex = await codexReading($, st, now)
    const estimate = await loadEstimate($, type)
    const agentId = newAgentId()
    const others = (await listInflight($, now, st.opts.taskTimeoutMs)).filter(r => r.backend !== 'antigravity')
    await reserve($, { id: agentId, sessionId, startedAt: now, cost: estimate, agentType: type }, others)
    const entry: DecisionEntry = {
      t: now, session: sessionId, agentType: type, route: 'codex', reason: 'mode-codex',
      codexModel: st.opts.codexModel || 'default',
      claudeAfter: Math.round(score(claude, now, st.opts.claudeCost) * 10) / 10,
      codexAfter: Math.round(score(codex, now, estimate) * 10) / 10, estimate, mode: modeNow(st),
    }
    return { agentId, estimate, codex, entry }
  })
  if (!picked) return { text: 'Codex is not available (not installed or not logged in), so /codex cannot run.' }

  const { agentId } = picked
  const c: Task = {
    agentId, sessionId, type, description: '/codex', prompt: task, cwd, sandbox: 'workspace-write', effort: 'high',
    model: st.opts.codexModel || undefined, backend: 'codex',
    outFile: `${dd}/runs/${agentId}.last.txt`, base: `${dd}/runs/${agentId}`, estimate: picked.estimate, before: picked.codex,
    entry: { ...picked.entry, agentId },
  }
  // Registered like a background run so that ending the session stops it.
  const ac = new AbortController()
  let finish = () => {}
  const done = new Promise<void>(r => { finish = r })
  st.runs.set(agentId, { ac, sessionId, description: '/codex', done })
  let s: Settled
  try {
    s = await runTask($, st, c, ac.signal, `${dd}/runs/${agentId}.full.txt`, false)
    if (s.kind === 'ok') return { text: s.report }
    if (s.kind === 'aborted') return { text: 'The Codex run was interrupted.' }
    return { text: failureText(s) }
  } finally {
    await quietly(() => $.store.delete(`run/${agentId}`))
    st.runs.delete(agentId)
    finish()
  }
}

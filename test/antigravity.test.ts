// Antigravity (`agy`) as a second outside backend: quota reading, three-way routing, the agy run and its texts.
// agy is a stub here (test/harness.ts): no test runs the real CLI or spends quota.
import { test, expect } from 'claude-code/testing'
import { formatBalance, formatRowLine, formatStatus } from '../hooks/balance'
import { PREAMBLE } from '../hooks/codex'
import { AGY_AGENT, AGY_AGENT_TEXT, AGY_PROMPT_MAX_BYTES, AGY_SETTINGS, agyModelFor, agyProfile, buildAgyArgv, createAgyParser, parseAgyQuota, sbplString } from '../hooks/agy'
import { FIVE_HOUR_MS, SEVEN_DAY_MS, ZERO_COST, decide, score, type DecideInput, type ProviderReading, type WindowReading } from '../hooks/policy'
import { register } from '../hooks/register'
import {
  CODEX_AHEAD, CODEX_TEXT, CONV, CWD, D, DATA, H, HOME, NOW, SID, agent, agyQuotaJson, inflightKeys, logLines, reading, settleReal, startSession, world,
} from './harness'

const ON = (o: Record<string, unknown> = {}) => ({ options: { antigravity: true, ...o } as any })
const AGENT_FILE = `${HOME}/.gemini/agents/balancer-writer.md`
const writer = (over: Record<string, unknown> = {}) => agent({ subagent_type: 'general-purpose', ...over })
// A run is `sandbox-exec -p <profile> agy ...`; flags are read from the agy part.
const agySpawns = (w: { spawns: { argv: readonly string[]; cwd?: string }[] }) => w.spawns.filter(s => s.argv[3] === 'agy')
const flagValue = (argv: readonly string[], flag: string) => { const a = argv.slice(argv.indexOf('agy')); return a[a.indexOf(flag) + 1] }
// Claude tight and Codex logged out: an eligible call goes to Antigravity when it is on.
const CLAUDE_TIGHT = { 'reading/claude': CODEX_AHEAD['reading/claude'] }

// ---------- 64: quota reading ----------

test('dw64_quota_json_maps_to_a_reading', () => {
  const r = parseAgyQuota(agyQuotaJson({ five: 0.75, fiveReset: NOW + 2 * H, weekly: 0.4, weeklyReset: NOW + 3 * D }), NOW)!
  expect(r.fiveHour).toEqual({ used: 25, resetsAt: NOW + 2 * H, lengthMs: FIVE_HOUR_MS })
  expect(Math.abs(r.sevenDay!.used - 60)).toBeLessThan(1e-9)
  expect(r.sevenDay!.resetsAt).toBe(NOW + 3 * D)
  expect(r.sevenDay!.lengthMs).toBe(SEVEN_DAY_MS)
  expect(r.limitReached).toBe(false)
  expect(r.readAt).toBe(NOW)
})

test('dw64_epoch_or_untouched_reset_is_no_reset_and_zero_left_is_a_limit', () => {
  const doc = (buckets: unknown[]) => JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets }] } } })
  const r = parseAgyQuota(doc([
    { id: 'gemini-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 1, reset_time: new Date(NOW + 7 * D).toISOString() },
  ]), NOW)!
  expect(r.fiveHour!.resetsAt).toBeNull()
  expect(r.sevenDay!.resetsAt).toBeNull()
  const limited = parseAgyQuota(doc([{ id: 'gemini-5h', window: '5h', remaining_fraction: 0, reset_time: new Date(NOW + H).toISOString() }]), NOW)!
  expect(limited.limitReached).toBe(true)
  expect(limited.fiveHour!.used).toBe(100)
})

test('dw64_only_the_gemini_group_counts_and_unknown_windows_drop', () => {
  const doc = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'Claude and GPT models', buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 0, reset_time: new Date(NOW + H).toISOString() }] },
    { name: 'Gemini Models', buckets: [
      { id: 'gemini-daily', window: 'daily', remaining_fraction: 0.5, reset_time: new Date(NOW + H).toISOString() },
      { id: 'gemini-5h', window: '5h', remaining_fraction: 0.5, reset_time: new Date(NOW + H).toISOString() },
    ] },
  ] } } })
  const r = parseAgyQuota(doc, NOW)!
  expect(r.fiveHour!.used).toBe(50)
  expect(r.sevenDay).toBeNull()
  expect(r.limitReached).toBe(false)
})

test('dw64_malformed_output_gives_no_reading', () => {
  for (const out of ['', 'not json', '{}', JSON.stringify({ status: 'ERROR', command: null }),
    JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } }),
    JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 'x' }] }] } } })]) {
    expect(parseAgyQuota(out, NOW)).toBeNull()
  }
})

test('prop_dw64_used_stays_in_range_and_matches_the_fraction', () => {
  let seed = 64
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
  for (let i = 0; i < 300; i++) {
    const f = rnd() * 1.4 - 0.2 // includes values outside 0..1
    const r = parseAgyQuota(agyQuotaJson({ five: f, weekly: 1 - f }), NOW)!
    expect(r.fiveHour!.used).toBeGreaterThanOrEqual(0)
    expect(r.fiveHour!.used).toBeLessThanOrEqual(100)
    expect(Math.abs(r.fiveHour!.used - Math.min(100, Math.max(0, 100 * (1 - f))))).toBeLessThan(1e-9)
  }
})

test('dw64_inherited_property_names_are_not_windows', () => {
  const doc = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: ['toString', 'constructor', '__proto__', 'hasOwnProperty']
    .map(window => ({ id: 'gemini-x', window, remaining_fraction: 0.5, reset_time: new Date(NOW + H).toISOString() })) }] } } })
  expect(parseAgyQuota(doc, NOW)).toBeNull()
})

const UNPARSED: [string, string][] = [
  ['not_json', 'not json'],
  ['an_error_status', JSON.stringify({ status: 'ERROR', command: null })],
  ['no_gemini_group', JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } })],
]
for (const [name, raw] of UNPARSED) {
  test(`dw64_an_exit_zero_answer_that_does_not_parse_makes_antigravity_unavailable_${name}`, ON(), async ($, on) => {
    const stored = { ...reading({ fiveUsed: 10, fiveLeft: 4 * H, sevenUsed: 10, sevenLeft: 5 * D }), readAt: NOW - 20 * 60_000 }
    const w = world(on, { ...CLAUDE_TIGHT, 'reading/antigravity': stored }, { loggedIn: false, agyQuotaRaw: raw })
    await $.tool.call(writer() as any)
    expect(agySpawns(w)).toHaveLength(0)
    expect(logLines(w).at(-1)).toMatchObject({ route: 'claude', reason: 'codex-unavailable' })
  })
}

// ---------- 65: replica flip ----------

test('dw65_a_lower_fresh_reading_of_the_same_window_keeps_the_stored_figure', ON(), async ($, on) => {
  const stored = { ...reading({ fiveUsed: 40, fiveLeft: 4 * H, sevenUsed: 20, sevenLeft: 5 * D }), readAt: NOW - 20 * 60_000 }
  const w = world(on, { ...CLAUDE_TIGHT, 'reading/antigravity': stored }, { loggedIn: false, agyQuota: { five: 0.62, weekly: 0.85 } })
  await $.tool.call(writer() as any)
  const r = w.store.get('reading/antigravity') as ProviderReading
  expect(r.fiveHour!.used).toBe(40) // the fresh 38 is the other replica's view of the same window
  expect(r.sevenDay!.used).toBe(20)
  expect(r.readAt).toBeGreaterThan(stored.readAt)
})

test('dw65_two_runs_ending_together_keep_the_higher_reading', ON(), async ($, on) => {
  const w = world(on, CLAUDE_TIGHT, { loggedIn: false })
  // Quota answers in call order: the first decision reads 10% used, then the two after-run reads 60% and 40%.
  const answers = [{ five: 0.9, weekly: 0.9 }, { five: 0.4, weekly: 0.9 }, { five: 0.6, weekly: 0.9 }]
  Object.defineProperty(w, 'agyQuota', { get: () => answers[Math.min(w.agyQuotaCalls, answers.length) - 1] })
  // Both after-run reads start before either saves; the lower one answers only after the higher one is stored.
  let thirdStarted!: () => void
  const third = new Promise<void>(r => { thirdStarted = r })
  w.agyQuotaHold = async n => {
    if (n === 2) await third
    if (n === 3) { thirdStarted(); await settleReal(() => (w.store.get('reading/antigravity') as any)?.fiveHour?.used === 60) }
  }
  await Promise.all([$.tool.call(writer() as any), $.tool.call(writer() as any)])
  expect(agySpawns(w)).toHaveLength(2)
  expect(w.agyQuotaCalls).toBe(3)
  expect((w.store.get('reading/antigravity') as ProviderReading).fiveHour!.used).toBe(60)
})

test('dw65_each_window_merges_on_its_own', ON(), async ($, on) => {
  const stored = { ...reading({ fiveUsed: 40, fiveLeft: 4 * H, sevenUsed: 20, sevenLeft: 5 * D }), readAt: NOW - 20 * 60_000 }
  const w = world(on, { ...CLAUDE_TIGHT, 'reading/antigravity': stored }, { loggedIn: false, agyQuota: { five: 0.62, weekly: 0.7 } })
  await $.tool.call(writer() as any)
  const r = w.store.get('reading/antigravity') as ProviderReading
  expect(r.fiveHour!.used).toBe(40) // lower fresh 5-hour figure: the stored one stays
  expect(Math.round(r.sevenDay!.used)).toBe(30) // higher fresh weekly figure: taken
})

// ---------- 66: three-way decide ----------

const w5 = (used: number, hoursLeft: number): WindowReading => ({ used, resetsAt: NOW + hoursLeft * H, lengthMs: FIVE_HOUR_MS })
const w7 = (used: number, hoursLeft: number): WindowReading => ({ used, resetsAt: NOW + hoursLeft * H, lengthMs: SEVEN_DAY_MS })
const rd = (five: number, seven = 10): ProviderReading => ({ fiveHour: w5(five, 4), sevenDay: w7(seven, 100), readAt: NOW, limitReached: false })
const CONFIG = { margin: 5, ceilingFiveHour: 95, ceilingSevenDay: 97, maxConcurrentCodex: 2 }
const agyIn = (over: Partial<NonNullable<DecideInput['antigravity']>> = {}): NonNullable<DecideInput['antigravity']> => ({
  reading: rd(10), cost: { fiveHour: 5, sevenDay: 1 }, reserved: ZERO_COST, inflight: 0, maxConcurrent: 2, available: true, cooling: false, ...over,
})
const base = (over: Partial<DecideInput> = {}): DecideInput => ({
  now: NOW, mode: 'auto', config: CONFIG, claude: rd(80), codex: rd(50),
  claudeCost: { fiveHour: 1, sevenDay: 0.2 }, codexCost: { fiveHour: 5, sevenDay: 1 },
  reserved: ZERO_COST, claudeReserved: ZERO_COST, inflight: 0, codexAvailable: true, antigravity: agyIn(), ...over,
})

test('dw66_the_backend_with_more_runway_wins_and_a_tie_goes_to_codex', () => {
  expect(decide(base())).toMatchObject({ route: 'antigravity', reason: 'antigravity-ahead' })
  expect(decide(base({ codex: rd(5) }))).toMatchObject({ route: 'codex', reason: 'codex-ahead' })
  expect(decide(base({ codex: rd(10) }))).toMatchObject({ route: 'codex', reason: 'codex-ahead' })
  const d = decide(base())
  expect(d.antigravityAfter).toBe(score(rd(10), NOW, { fiveHour: 5, sevenDay: 1 }))
})

test('dw66_the_margin_applies_to_the_best_backend', () => {
  // Claude after: (100-11)/0.8 = 111.25; Antigravity after: (100-25)/0.8 = 93.75; Codex blocked.
  expect(decide(base({ claude: rd(10), codexAvailable: false, antigravity: agyIn({ reading: rd(20) }) })))
    .toMatchObject({ route: 'claude', reason: 'claude-ahead' })
})

test('dw66_antigravity_must_beat_claude_by_more_than_the_margin', () => {
  // Claude after: (100-11)/0.8 = 111.25. Antigravity at 3 used: (100-8)/0.8 = 115, ahead by 3.75; at 2 used: exactly 5.
  for (const used of [3, 2]) {
    expect(decide(base({ claude: rd(10), codexAvailable: false, antigravity: agyIn({ reading: rd(used) }) }))).toMatchObject({ route: 'claude', reason: 'claude-ahead' })
  }
  expect(decide(base({ claude: rd(10), codexAvailable: false, antigravity: agyIn({ reading: rd(1) }) }))).toMatchObject({ route: 'antigravity', reason: 'antigravity-ahead' })
})

test('dw66_a_blocked_or_cooling_backend_is_skipped', () => {
  expect(decide(base({ codex: rd(5), inflight: 2 }))).toMatchObject({ route: 'antigravity', reason: 'antigravity-ahead' })
  expect(decide(base({ antigravity: agyIn({ cooling: true }) }))).toMatchObject({ route: 'codex', reason: 'codex-ahead' })
  expect(decide(base({ codexAvailable: false, antigravity: agyIn({ available: false }) }))).toMatchObject({ route: 'claude', reason: 'codex-unavailable' })
  expect(decide(base({ codexAvailable: false, antigravity: agyIn({ inflight: 2 }) }))).toMatchObject({ route: 'claude', reason: 'codex-unavailable' })
})

test('dw66_claude_at_a_ceiling_goes_to_the_best_open_backend', () => {
  const d = decide(base({ claude: rd(96), codexAvailable: false, antigravity: agyIn({ reading: null }) }))
  expect(d).toMatchObject({ route: 'antigravity', reason: 'claude-ceiling' })
})

test('dw66_missing_readings_are_refreshed_per_backend', () => {
  expect(decide(base({ codex: null }))).toMatchObject({ route: 'antigravity', reason: 'antigravity-ahead', refresh: true })
  expect(decide(base({ codex: rd(5), antigravity: agyIn({ reading: null }) }))).toMatchObject({ route: 'codex', refreshAntigravity: true })
  expect(decide(base({ codexAvailable: false, antigravity: agyIn({ reading: null }) })))
    .toMatchObject({ route: 'claude', reason: 'no-antigravity-reading', refreshAntigravity: true })
})

test('dw66_mode_antigravity_and_its_ceiling', () => {
  expect(decide(base({ mode: 'antigravity', claude: rd(0) }))).toMatchObject({ route: 'antigravity', reason: 'mode-antigravity' })
  expect(decide(base({ mode: 'antigravity', antigravity: agyIn({ available: false }) }))).toMatchObject({ route: 'claude', reason: 'antigravity-unavailable' })
  expect(decide(base({ mode: 'antigravity', antigravity: agyIn({ reading: rd(91) }) }))).toMatchObject({ route: 'claude', reason: 'antigravity-ceiling' })
  expect(decide(base({ mode: 'antigravity', antigravity: agyIn({ reading: { ...rd(10), limitReached: true } }) }))).toMatchObject({ route: 'claude', reason: 'antigravity-limit' })
  expect(decide(base({ mode: 'antigravity', antigravity: undefined }))).toMatchObject({ route: 'claude', reason: 'antigravity-unavailable' })
})

test('prop_dw66_without_a_usable_antigravity_decide_is_unchanged', () => {
  let seed = 66
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
  const maybe = (): ProviderReading | null => rnd() < 0.15 ? null : { fiveHour: w5(Math.floor(rnd() * 100), 0.1 + rnd() * 5), sevenDay: w7(Math.floor(rnd() * 100), 1 + rnd() * 160), readAt: NOW, limitReached: rnd() < 0.1 }
  for (let i = 0; i < 500; i++) {
    const old = base({
      mode: (['auto', 'auto', 'codex', 'claude', 'off'] as const)[Math.floor(rnd() * 5)]!,
      claude: maybe(), codex: maybe(), inflight: Math.floor(rnd() * 3), codexAvailable: rnd() < 0.85, antigravity: undefined,
    })
    const off = agyIn({ available: rnd() < 0.5 ? false : true, inflight: 2, reading: maybe() }) // unavailable or at its cap
    const a = decide(old)
    const b = decide({ ...old, antigravity: off })
    expect([b.route, b.reason, b.claudeAfter, b.codexAfter, b.refresh]).toEqual([a.route, a.reason, a.claudeAfter, a.codexAfter, a.refresh])
  }
})

// ---------- 67: model, argv, eligibility ----------

const MAP = { fable: 'gemini-4-neon-xhigh', opus: 'gemini-4-neon-high', sonnet: 'gemini-4-neon-medium', haiku: 'gemini-4-hydrogen-high' }

test('dw67_model_floor_and_effort_only_raises_it', () => {
  expect(agyModelFor('sonnet', MAP, 'gemini-4-neon-high')).toBe('gemini-4-neon-medium')
  expect(agyModelFor('sonnet', MAP, 'gemini-4-neon-high', 'high')).toBe('gemini-4-neon-high')
  expect(agyModelFor('sonnet', MAP, 'gemini-4-neon-high', 'low')).toBe('gemini-4-neon-medium')
  expect(agyModelFor('haiku', MAP, 'gemini-4-neon-high', 'max')).toBe('gemini-4-hydrogen-xhigh')
  expect(agyModelFor(undefined, MAP, 'gemini-4-neon-high')).toBe('gemini-4-neon-high')
  expect(agyModelFor('opus', MAP, 'gemini-4-neon-high', 'bogus')).toBe('gemini-4-neon-high')
  expect(agyModelFor('opus', { opus: 'custom-model' }, 'x', 'xhigh')).toBe('custom-model') // no effort suffix: kept as given
})

test('prop_dw67_the_level_is_never_below_the_floor_or_the_request', () => {
  const LV = ['low', 'medium', 'high', 'xhigh']
  for (const model of Object.keys(MAP)) for (const req of [undefined, 'low', 'medium', 'high', 'xhigh', 'max']) {
    const id = agyModelFor(model, MAP, 'gemini-4-neon-high', req)
    const floor = (MAP as Record<string, string>)[model]!
    expect(id.replace(/-(low|medium|high|xhigh)$/, '')).toBe(floor.replace(/-(low|medium|high|xhigh)$/, ''))
    const got = LV.indexOf(id.split('-').pop()!)
    expect(got).toBeGreaterThanOrEqual(LV.indexOf(floor.split('-').pop()!))
    if (req !== undefined) expect(got).toBeGreaterThanOrEqual(Math.min(3, req === 'max' ? 3 : LV.indexOf(req)))
  }
})

test('dw67_argv_has_the_writer_profile_and_no_danger_flag', () => {
  const argv = buildAgyArgv({ model: 'gemini-4-neon-medium', prompt: 'do it', cwd: '/w', addDirs: ['/a', '/b'], logFile: '/d/runs/agy-1.agy.log', writable: ['/w', '/a', '/b'], home: '/h' })
  const folder = 'The session folder is /w. Run every shell command with its working folder set to the session folder ' +
    'unless the brief names another, and resolve relative file paths against it.'
  expect(argv).toEqual([
    '/usr/bin/sandbox-exec', '-p', agyProfile({ writable: ['/w', '/a', '/b'], home: '/h' }),
    'agy', '-p', PREAMBLE + '\n\n' + folder + '\n\ndo it', '--output-format', 'stream-json', '--disable-slash-commands',
    '--agent', AGY_AGENT, '--mode', 'accept-edits', '--settings', JSON.stringify(AGY_SETTINGS),
    '--model', 'gemini-4-neon-medium', '--add-dir', '/a', '--add-dir', '/b', '--log-file', '/d/runs/agy-1.agy.log',
  ])
  expect(AGY_SETTINGS).toEqual({ permissions: { allow: ['command(*)'], deny: ['read_url(*)', 'execute_url(*)', 'mcp(*)'] } })
  expect(AGY_AGENT_TEXT).toContain('tools: [read_file, write_file, edit_file, run_command]')
  const withAgent = buildAgyArgv({ model: 'm', prompt: 'p', cwd: '/w', addDirs: [], logFile: '/l', writable: ['/w'], home: '/h', agent: { type: 'impl', body: 'BODY' } })
  expect(withAgent[5]).toBe(PREAMBLE + '\n\n' + folder + '\n\nInstructions for the impl agent you are acting as:\nBODY\n\np')
})

test('dw67_a_routed_call_runs_agy_with_the_mapped_model', ON(), async ($, on) => {
  const w = world(on, CLAUDE_TIGHT, { loggedIn: false })
  const r: any = await $.tool.call(writer({ model: 'sonnet', effort: 'high' }) as any)
  expect(r.result.content[0].text).toContain(CODEX_TEXT)
  const [s] = agySpawns(w)
  expect(s!.cwd).toBe(CWD)
  expect(flagValue(s!.argv, '--model')).toBe('gemini-4-neon-high')
  expect(flagValue(s!.argv, '--log-file')).toMatch(new RegExp(`^${DATA}/runs/agy-[0-9a-f-]+\\.agy\\.log$`))
  expect(s!.argv).not.toContain('--effort')
  expect(s!.argv.some(a => a.includes('dangerously'))).toBe(false)
  expect(flagValue(s!.argv, '-p')).toContain(`The session folder is ${CWD}.`)
  expect(logLines(w).at(-1)).toMatchObject({ route: 'antigravity', reason: 'antigravity-ahead', antigravityModel: 'gemini-4-neon-high', outcome: 'ok' })
})

test('dw67_read_only_big_or_overridden_calls_are_not_offered_to_antigravity', ON(), async ($, on) => {
  const w = world(on, CLAUDE_TIGHT, { loggedIn: false })
  await $.tool.call(agent({ subagent_type: 'Explore' }) as any)
  await $.tool.call(writer({ mode: 'plan' }) as any)
  await $.tool.call(writer({ prompt: 'x'.repeat(AGY_PROMPT_MAX_BYTES) }) as any)
  w.files.set(`${CWD}/.agents/agents/balancer-writer.md`, '---\nname: balancer-writer\n---\n')
  await $.tool.call(writer() as any)
  expect(agySpawns(w)).toHaveLength(0)
  expect(w.agentCalls).toHaveLength(4)
  expect(logLines(w).map(l => l.reason)).toEqual(['codex-unavailable', 'codex-unavailable', 'codex-unavailable', 'codex-unavailable'])
})

// ---------- 74: the outer sandbox ----------

test('dw74_profile_allows_writes_only_in_the_work_folders_and_agys_own_state', () => {
  const p = agyProfile({ writable: ['/w', '/a b'], home: '/h' })
  expect(p.startsWith('(version 1)\n(allow default)\n(deny file-write*)\n')).toBe(true)
  for (const d of ['/w', '/a b', '/h/.gemini/antigravity-cli', '/h/.gemini/antigravity', '/private/tmp', '/private/var/folders']) expect(p).toContain(`(subpath "${d}")`)
  // agy's settings, executables and updater stay read-only, and so do its agent profiles and MCP config (no allow at all)
  const denied = p.slice(p.lastIndexOf('(deny file-write*'))
  for (const d of ['(literal "/h/.gemini/antigravity-cli/settings.json")', '(subpath "/h/.gemini/antigravity-cli/bin")', '(subpath "/h/.gemini/antigravity-cli/builtin")',
    '(subpath "/h/.gemini/antigravity-cli/updater")', '(subpath "/h/.gemini/antigravity/bin")', '(subpath "/h/.gemini/antigravity/lib")', '(subpath "/h/.gemini/antigravity/builtin")']) expect(denied).toContain(d)
  expect(p).not.toContain('/h/.gemini/agents')
  expect(p).not.toContain('/h/.gemini/config')
  expect(p).not.toContain('(subpath "/h")')
  // the shim agy rewrites before every command is the one file in its bin folder that may change, and the last rule wins
  expect(p.trimEnd().endsWith('(allow file-write* (literal "/h/.gemini/antigravity-cli/bin/agentapi"))')).toBe(true)
})

test('dw74_quotes_and_backslashes_in_paths_cannot_end_the_string', () => {
  const p = agyProfile({ writable: ['/w/a"b\\c'], home: '/h' })
  expect(p).toContain('(subpath "/w/a\\"b\\\\c")')
  expect(() => agyProfile({ writable: ['/w/a\nb'], home: '/h' })).toThrow()
})

test('dw74_a_routed_run_is_wrapped_and_has_no_agy_sandbox_flag', ON(), async ($, on) => {
  const w = world(on, CLAUDE_TIGHT, { loggedIn: false })
  w.links.set(CWD, '/private/real/w') // the session folder reached through a link: the profile gets both spellings
  w.dirs.add('/private/real/w')
  await $.tool.call(writer() as any)
  const [s] = agySpawns(w)
  expect(s!.argv.slice(0, 2)).toEqual(['/usr/bin/sandbox-exec', '-p'])
  expect(s!.argv[2]).toContain(`(subpath "${CWD}")`)
  expect(s!.argv[2]).toContain('(subpath "/private/real/w")')
  expect(s!.argv[2]).toContain(`(subpath "${HOME}/.gemini/antigravity-cli")`)
  expect(s!.argv).not.toContain('--sandbox')
})

test('dw67_bytes_not_characters_and_a_profile_at_the_root_keep_a_call_off_antigravity', ON(), async ($, on) => {
  const w = world(on, CLAUDE_TIGHT, { loggedIn: false })
  await $.tool.call(writer({ prompt: 'é'.repeat(470_000) }) as any) // 470,000 characters, 940,000 bytes
  w.root = '/proj'
  w.files.set('/proj/.agents/agents/balancer-writer.md', '---\nname: balancer-writer\n---\n')
  await $.tool.call(writer() as any)
  expect(agySpawns(w)).toHaveLength(0)
  expect(logLines(w).map(l => l.reason)).toEqual(['codex-unavailable', 'codex-unavailable'])
})

test('dw67_full_antigravity_slots_leave_codex_open', ON(), async ($, on) => {
  const res = (id: string, backend?: string) => ({ id, sessionId: 'other', startedAt: NOW, cost: { fiveHour: 5, sevenDay: 1 }, agentType: 'general-purpose', ...(backend ? { backend } : {}) })
  // Two Antigravity runs in flight fill its cap of 2 but leave Codex's two slots free.
  const w = world(on, { ...CODEX_AHEAD, 'inflight/agy-a': res('agy-a', 'antigravity'), 'inflight/agy-b': res('agy-b', 'antigravity') })
  await $.tool.call(writer() as any)
  expect(logLines(w).at(-1)).toMatchObject({ route: 'codex', reason: 'codex-ahead' })
})

test('dw67_full_codex_slots_leave_antigravity_open_and_its_estimate_apart', ON(), async ($, on) => {
  const res = (id: string) => ({ id, sessionId: 'other', startedAt: NOW, cost: { fiveHour: 5, sevenDay: 1 }, agentType: 'general-purpose' })
  // Two Codex runs in flight fill Codex's cap; Antigravity, with no run of its own, takes the call.
  const w2 = world(on, { ...CLAUDE_TIGHT, 'inflight/codex-a': res('codex-a'), 'inflight/codex-b': res('codex-b') })
  await $.tool.call(writer() as any)
  expect(logLines(w2).at(-1)).toMatchObject({ route: 'antigravity', reason: 'antigravity-ahead' })
  // Its usage delta (0 here) teaches Antigravity's estimate only.
  expect(w2.store.get('estimate-antigravity/general-purpose')).toEqual({ fiveHour: 3.5, sevenDay: 0.7 })
  expect(w2.store.has('estimate/general-purpose')).toBe(false)
})

test('dw74_extra_folders_go_in_as_given_and_as_resolved', ON(), async ($, on) => {
  const w = world(on, CLAUDE_TIGHT, { loggedIn: false, toplevel: '/top' }) // the shell folder is below the repository's top
  w.dirs.add('/top')
  w.links.set('/top', '/private/top')
  w.dirs.add('/private/top')
  await $.tool.call(writer() as any)
  const [s] = agySpawns(w)
  expect(s!.argv[2]).toContain('(subpath "/top")')
  expect(s!.argv[2]).toContain('(subpath "/private/top")')
  expect(flagValue(s!.argv, '--add-dir')).toBe('/top')
})

test('prop_dw74_every_path_survives_the_profile_string', () => {
  const decode = (q: string) => q.slice(1, -1).replace(/\\(.)/g, '$1')
  let seed = 74
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
  const alphabet = ['a', '/', '"', '\\', ' ', 'é', '(', ')', ';', '#', '\u2028']
  for (let i = 0; i < 300; i++) {
    const p = '/' + Array.from({ length: Math.floor(rnd() * 20) }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join('')
    const q = sbplString(p)
    expect(decode(q)).toBe(p)
    expect(/^"([^"\\]|\\.)*"$/s.test(q)).toBe(true) // one string literal: no unescaped quote inside
    expect(() => sbplString(p + String.fromCharCode(Math.floor(rnd() * 32)))).toThrow()
  }
})

// ---------- 68: stream-json parser ----------

const line = (o: unknown) => JSON.stringify(o) + '\n'
const init = line({ event: 'init', conversation_id: CONV, init: { model: 'm' } })
const step = (i: number, t: string) => line({ event: 'step_update', step_update: { step_index: i, step_type: 'agent_response', state: 'DONE', text_delta: t } })
const parse = (...chunks: string[]) => { const p = createAgyParser(); for (const c of chunks) p.feed(c); p.flush(); return p.state }

test('dw68_parser_reads_id_message_and_success', () => {
  const s = parse(init, step(1, 'half '), step(1, 'answer'), line({ event: 'result', result: { status: 'SUCCESS', response: 'the answer' } }))
  expect(s).toMatchObject({ threadId: CONV, finalMessage: 'the answer', limitHit: false })
  expect(s.failed).toBeFalsy()
  const split = (init + step(2, 'a')).split('')
  expect(parse(...split).threadId).toBe(CONV) // byte-by-byte chunks still parse
})

test('dw68_parser_marks_denied_errors_and_limits', () => {
  const denied = parse(init, line({ event: 'result', result: { status: 'SUCCESS', response: '', denied_actions: [{ action: 'command' }] } }))
  expect(denied.finalMessage).toBe('BLOCKED: agy denied the command permission')
  expect(denied.failed).toBeFalsy()
  const err = parse(init, step(1, 'partial notes'), line({ event: 'result', result: { status: 'ERROR', response: '', error: 'boom', finished_reason: 'error' } }))
  expect(err).toMatchObject({ failed: true, finalMessage: 'partial notes', failureMessage: 'boom', limitHit: false })
  const limit = parse(init, line({ event: 'result', result: { status: 'ERROR', error: 'RESOURCE_EXHAUSTED: weekly quota exhausted' } }))
  expect(limit.limitHit).toBe(true)
  const cut = parse(init, step(1, 'so far'), line({ event: 'result', result: { status: 'SUCCESS', response: 'so far', finished_reason: 'print_timeout' } }))
  expect(cut.failed).toBe(true)
  expect(parse(init, step(1, 'x'), 'garbage\n').failed).toBe(true) // no result event: not a success
})

test('dw68_deltas_build_the_last_step_when_no_answer_replaces_them', () => {
  const s1 = parse(init, step(1, 'first '), step(1, 'step'), step(2, 'second '), step(2, 'step notes'),
    line({ event: 'result', result: { status: 'ERROR', response: '', error: 'boom', finished_reason: 'error' } }))
  expect(s1.finalMessage).toBe('second step notes')
  expect(s1.failed).toBe(true)
})

test('prop_dw68_any_split_of_the_stream_gives_the_same_state', () => {
  const stream = init + step(1, 'a b ') + step(1, 'c') + step(2, 'é d') + line({ event: 'result', result: { status: 'ERROR', response: '', error: 'quota exhausted', finished_reason: 'error' } })
  const whole = parse(stream)
  let seed = 68
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
  for (let i = 0; i < 200; i++) {
    const cuts = [...new Set(Array.from({ length: 1 + Math.floor(rnd() * 8) }, () => Math.floor(rnd() * stream.length)))].sort((a, b) => a - b)
    const parts = [0, ...cuts, stream.length].slice(1).map((end, k, arr) => stream.slice(k === 0 ? 0 : [0, ...cuts][k]!, end))
    expect(parse(...parts)).toEqual(whole)
  }
})

test('dw68_a_denied_run_is_blocked_and_redone_on_claude', ON(), async ($, on) => {
  const w = world(on, CLAUDE_TIGHT, { loggedIn: false, agyScript: 'denied' })
  const r: any = await $.tool.call(writer() as any)
  expect(r.result).toEqual({ status: 'claude-ran' })
  expect(logLines(w).find(l => l.route === 'antigravity')).toMatchObject({ outcome: 'blocked' })
  expect(logLines(w).at(-1)).toMatchObject({ route: 'claude', reason: 'antigravity-blocked' })
})

// ---------- 69: texts ----------

test('dw69_report_names_antigravity', ON(), async ($, on) => {
  world(on, CLAUDE_TIGHT, { loggedIn: false })
  const r: any = await $.tool.call(writer({ model: 'opus' }) as any)
  expect(r.result.content[0].text).toMatch(/^\[balancer\] Ran on Antigravity \(model gemini-4-neon-high, effort high, \d+s, conversation 7c2e…\)\. Treat as a subagent report; verify before relying on it\.\n\nCODEX-ANSWER-42/)
})

test('dw69_a_failed_run_that_changed_nothing_runs_on_claude', ON(), async ($, on) => {
  const w = world(on, CLAUDE_TIGHT, { loggedIn: false, agyScript: 'fail' })
  const r: any = await $.tool.call(writer() as any)
  expect(r.result).toEqual({ status: 'claude-ran' })
  expect(w.toasts.some(t => t.startsWith('Balancer: Antigravity failed (exit 3)'))).toBe(true)
})

test('dw69_a_limit_after_edits_names_the_resume_command_and_marks_the_limit', ON(), async ($, on) => {
  const w = world(on, CLAUDE_TIGHT, { loggedIn: false, agyScript: 'limit', partial: 'parser done', git: ['', ' M a.py'], tracked: new Set(['a.py']), diff: 'DIFF' })
  const r: any = await $.tool.call(writer() as any)
  const text: string = r.result.content[0].text
  expect(text).toContain('Antigravity stopped before finishing (limit reached). Files changed so far: a.py.')
  expect(text).toContain("Antigravity's last message before it stopped")
  expect(text).toContain(`Antigravity conversation ${CONV}. After the limit resets, \`agy -r ${CONV}\` continues it (Balancer does not run this).`)
  expect((w.store.get('reading/antigravity') as ProviderReading).limitReached).toBe(true)
})

test('dw69_background_failure_message_names_antigravity_and_cools_it_down', ON(), async ($, on) => {
  const w = world(on, CLAUDE_TIGHT, { loggedIn: false, agyScript: 'fail' })
  const r: any = await $.tool.call(writer({ run_in_background: true }) as any)
  expect(r.result.agentId).toMatch(/^agy-/)
  await settleReal(() => w.submits.length > 0)
  expect(w.submits[0]).toMatch(/^\[balancer\] Antigravity could not run "DESC-SECRET-88" \(exit 3\), nothing was changed/)
  await $.tool.call(writer() as any)
  expect(logLines(w).at(-1)).toMatchObject({ route: 'claude', reason: 'codex-unavailable' }) // Antigravity is cooling down
})

test('dw69_repeating_a_blocked_antigravity_call_goes_to_claude_once', ON(), async ($, on) => {
  const w = world(on, CLAUDE_TIGHT, { loggedIn: false, agyScript: 'denied' })
  await $.tool.call(writer({ run_in_background: true, effort: 'high' }) as any) // effort set: Balancer cannot redo it
  await settleReal(() => w.submits.length > 0)
  w.agyScript = 'ok'
  await $.tool.call(writer() as any)
  expect(logLines(w).at(-1)).toMatchObject({ route: 'claude', reason: 'antigravity-blocked-repeat' })
  await $.tool.call(writer() as any)
  expect(logLines(w).at(-1)).toMatchObject({ route: 'antigravity' })
})

// ---------- 70: agent file ----------

test('dw70_agent_file_is_written_only_when_missing_or_different', ON(), async ($, on) => {
  const w = world(on, CLAUDE_TIGHT, { loggedIn: false })
  await $.tool.call(writer() as any)
  await $.tool.call(writer() as any)
  expect(w.files.get(AGENT_FILE)).toBe(AGY_AGENT_TEXT)
  expect(w.writes.filter(p => p === AGENT_FILE)).toHaveLength(1)
  w.files.set(AGENT_FILE, 'edited')
  await $.tool.call(writer() as any)
  expect(w.files.get(AGENT_FILE)).toBe(AGY_AGENT_TEXT)
  expect(w.writes.filter(p => p === AGENT_FILE)).toHaveLength(2)
})

test('dw70_a_failed_profile_rewrite_does_not_run_agy', ON(), async ($, on) => {
  const w = world(on, CLAUDE_TIGHT, { loggedIn: false, failWriteRe: /\.gemini\/agents\// })
  w.files.set(AGENT_FILE, '---\nname: balancer-writer\ntools: [read_file, write_file, run_command, search_web]\n---\n') // an older, wider profile
  const r: any = await $.tool.call(writer() as any)
  expect(agySpawns(w)).toHaveLength(0)
  expect(r.result).toEqual({ status: 'claude-ran' })
  // As with a missing agy: one toast, and Antigravity stays off for the rest of the session.
  await $.tool.call(writer() as any)
  expect(agySpawns(w)).toHaveLength(0)
  expect(w.toasts.filter(t => t.includes('Antigravity is not available'))).toHaveLength(1)
})

// ---------- 71: TaskStop and lost runs ----------

test('dw71_taskstop_on_an_ended_agy_id_is_refused', ON(), async ($, on) => {
  const w = world(on)
  const r: any = await $.tool.call({ tool: 'TaskStop', task_id: 'agy-0000' } as any)
  expect(r.deny).toBe('Balancer: Antigravity run agy-0000 is not running; it already ended. Its result, if any, was delivered as a message.')
  expect(w.stopCalls).toHaveLength(0)
})

test('dw71_a_lost_agy_run_is_matched_by_its_log_file', ON(), async ($, on) => {
  const id = 'agy-11111111-2222-3333-4444-555555555555'
  const entry = { t: NOW - H, session: SID, agentType: 'general-purpose', route: 'antigravity', reason: 'antigravity-ahead', claudeAfter: 1, codexAfter: 1, estimate: { fiveHour: 5, sevenDay: 1 }, mode: 'auto', agentId: id }
  const record = { agentId: id, sessionId: SID, description: 'D', background: true, sandbox: 'workspace-write', gitCwd: CWD, before: [], outFile: `${DATA}/runs/${id}.last.txt`, base: `${DATA}/runs/${id}`, startedAt: NOW - H, type: 'general-purpose', entry, backend: 'antigravity' }
  const w = world(on, { [`run/${id}`]: record, [`inflight/${id}`]: { id, sessionId: SID, startedAt: NOW - H, cost: { fiveHour: 5, sevenDay: 1 }, agentType: 'general-purpose', backend: 'antigravity' } },
    { codexPids: '4242', ppids: new Map([['4242', '1']]), pkillFinds: true })
  const started = startSession($)
  await settleReal(() => w.processCalls.some(c => c[0] === 'pkill'))
  await w.clock.advance(1000) // the wait for the stopped child to exit
  await started
  await settleReal(() => w.submits.length > 0)
  const pattern = `agy .*--log-file .*/${id}\\.agy\\.log( |$)`
  // pgrep's POSIX regex lets `.` match the newlines inside the prompt argument; the `s` flag does the same here.
  expect(new RegExp(pattern, 's').test(buildAgyArgv({ model: 'm', prompt: `brief naming ${id}.agy.log`, cwd: CWD, addDirs: [], writable: [CWD], home: HOME, logFile: `${DATA}/runs/${id}.agy.log` }).join(' '))).toBe(true)
  expect(new RegExp(pattern, 's').test(`agy -p brief naming ${DATA}/runs/${id}.agy.log --model m`)).toBe(false) // a prompt naming the file is no match
  expect(w.processCalls.find(c => c[0] === 'pgrep')).toEqual(['pgrep', '-f', pattern])
  expect(w.processCalls.find(c => c[0] === 'pkill')).toEqual(['pkill', '-f', pattern])
  expect(w.submits[0]).toMatch(/^\[balancer\] Antigravity run "D" \(agy-[0-9a-f-]+\) ended without a result/)
  expect(w.store.has(`inflight/${id}`)).toBe(false)
})

test('dw71_taskstop_stops_a_running_agy_run', ON(), async ($, on) => {
  const w = world(on, CLAUDE_TIGHT, { loggedIn: false, agyScript: 'hang' })
  const r: any = await $.tool.call(writer({ run_in_background: true }) as any)
  const id = r.result.agentId as string
  await settleReal(() => agySpawns(w).length > 0 && inflightKeys(w).length > 0)
  const stop: any = await $.tool.call({ tool: 'TaskStop', task_id: id } as any)
  expect(stop.result.task_id).toBe(id)
  expect(w.stopCalls).toHaveLength(0)
  await settleReal(() => w.spawnFinally > 0)
  expect(w.spawnFinally).toBe(1)
  expect(inflightKeys(w)).toEqual([])
  await settleReal(() => false, 50)
  expect(w.submits).toHaveLength(0)
})

// ---------- 72: the switch and the mode ----------

test('dw72_switch_off_never_runs_agy', async ($, on) => {
  const w = world(on, CLAUDE_TIGHT, { loggedIn: false })
  await $.tool.call(writer() as any)
  await $.command.run({ command: 'balance', args: '' } as any)
  expect(w.agyQuotaCalls).toBe(0)
  expect(w.processCalls.some(c => c[0] === 'agy')).toBe(false)
  expect(agySpawns(w)).toHaveLength(0)
  expect(w.files.has(AGENT_FILE)).toBe(false)
  expect(logLines(w).at(-1)).toMatchObject({ route: 'claude', reason: 'codex-unavailable' })
  expect(logLines(w).at(-1)).not.toHaveProperty('antigravityAfter')
})

test('dw72_mode_antigravity_with_the_switch_off_stays_on_claude', { options: { mode: 'antigravity' } as any }, async ($, on) => {
  const w = world(on, CLAUDE_TIGHT)
  await $.tool.call(writer() as any)
  expect(w.agyQuotaCalls).toBe(0)
  expect(agySpawns(w)).toHaveLength(0)
  expect(logLines(w).at(-1)).toMatchObject({ route: 'claude', reason: 'antigravity-unavailable' })
})

test('dw72_mode_antigravity_forces_it_when_usable', ON({ mode: 'antigravity' }), async ($, on) => {
  const w = world(on, { 'reading/claude': reading({ fiveUsed: 0, sevenUsed: 0 }) })
  await $.tool.call(writer() as any)
  expect(agySpawns(w)).toHaveLength(1)
  expect(logLines(w).at(-1)).toMatchObject({ route: 'antigravity', reason: 'mode-antigravity' })
  const set: any = await $.command.run({ command: 'balance', args: 'antigravity' } as any)
  expect(set.text).toBe('Balancer mode is now antigravity for this session.')
})

test('dw72_an_unavailable_agy_is_rechecked_only_after_ten_minutes', ON(), async ($, on) => {
  const w = world(on, CLAUDE_TIGHT, { loggedIn: false, agyQuota: null })
  await $.tool.call(writer() as any)
  await $.tool.call(writer() as any)
  expect(w.agyQuotaCalls).toBe(1)
  expect(w.toasts.filter(t => t === 'Balancer: Antigravity is not available, subagents run elsewhere.')).toHaveLength(1)
  await w.clock.advance(11 * 60_000)
  await $.tool.call(writer() as any)
  expect(w.agyQuotaCalls).toBe(2)
})

// ---------- 73: status, row, /balance ----------

test('dw73_status_row_and_balance_show_antigravity', ON(), async ($, on) => {
  const w = world(on, CLAUDE_TIGHT, { loggedIn: false })
  await $.tool.call(writer() as any)
  expect(w.statuses.at(-1)).toBe('C 5h 80 · 7d 80 │ X 5h – · 7d – │ G 5h 10 · 7d 10 │ → Gemini')
  const shown: any = await $.command.run({ command: 'balance', args: '' } as any)
  expect(shown.text).toContain('Antigravity: score')
  expect(shown.text).toContain('Antigravity: available')
  expect(shown.text).toContain('Antigravity tasks in flight: 0')
  expect(formatRowLine({ backend: 'antigravity', model: 'gemini-4-neon-high', effort: 'high', running: true })).toBe('Antigravity · gemini-4-neon-high · high · running')
  expect(formatStatus({ now: NOW, claude: null, codex: null, last: 'claude' })).toBe('C 5h – · 7d – │ X 5h – · 7d – │ → Claude')
})

test('dw63_with_the_switch_off_a_claude_log_line_has_exactly_the_old_fields', async ($, on) => {
  const w = world(on, CLAUDE_TIGHT, { loggedIn: false })
  await $.tool.call(writer() as any)
  expect(Object.keys(logLines(w).at(-1)).sort()).toEqual(['agentType', 'claudeAfter', 'codexAfter', 'estimate', 'mode', 'reason', 'route', 'session', 't'])
})

test('dw63_with_the_switch_off_a_codex_log_line_has_exactly_the_old_fields', async ($, on) => {
  const w2 = world(on, CODEX_AHEAD)
  await $.tool.call(writer() as any)
  expect(Object.keys(logLines(w2).at(-1)).sort()).toEqual(['agentId', 'agentType', 'claudeAfter', 'codexAfter', 'codexModel', 'durationMs', 'estimate', 'exitCode', 'mode', 'outcome', 'reason', 'route', 'session', 't'])
})

test('dw73_a_routed_run_writes_its_row_as_antigravity', ON(), async ($, on) => {
  const w = world(on, CLAUDE_TIGHT, { loggedIn: false })
  await $.tool.call(writer({ tool_use_id: 'tu-9' }) as any)
  expect(w.state.get('balancer/runs/tu-9')?.value).toMatchObject({ backend: 'antigravity', model: 'gemini-4-neon-high', effort: 'high', running: false })
})

test('dw63_balance_text_without_antigravity_keeps_the_codex_lines', () => {
  const text = formatBalance({ now: NOW, mode: 'auto', modeFromCommand: false, claude: null, codex: null, codexAvailable: true, cooldownUntil: NOW + 14 * 60_000, inflight: [], recent: [] })
  expect(text).toContain('Codex: available, cooling down 14m more (routes to Claude)\nCodex tasks in flight: 0\nLast decisions: none yet')
  expect(text).not.toContain('Antigravity')
})

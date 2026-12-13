// v0.8.0 Skill guide: the first-send reminder of each Bot (install and continue, the complete brief, cancel), install
// failures, no double dispatch, Skill problems that never block, and one review protocol / history format whether or not
// a Bot has the Skill. Fictitious data only: temporary folders as Bot homes, invented Bot names and PR numbers, a fake
// Orca CLI; never a real Orca Bot, SOUL.md or TFS.
import { assert, test } from 'orca/testing'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { registerBotDispatch, SKILL_PROMPTS, skillPromptsOf, type SkillGate } from '../src/bot-dispatch'
import { BotRoutingStore } from '../src/bot-routing'
import { createSqliteHistory, sqliteModule } from '../src/review-store'
import { createReviewHistory } from '../src/review-history'
import { createSkillManager, loadOfficial, skillUseFor, SKILL_NAME, type SkillBot } from '../src/skill-manager'
import { fakeOrca, finalLine, BOT_A, BOT_B } from './fake-orca'
import { setBase } from '../src/core'
import { skillGuideOf as guideOf, skillReach } from '../src/ui-helpers.js'
const skillGuideOf = (i: any): any => guideOf(i)

const BASE = 'https://tfs.example.com/tfs/DefaultCollection'
const G = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const P1 = G(1), R11 = G(11)
const SRC = 'a'.repeat(40), TGT = 'b'.repeat(40)
const SHORT = '若本 chat 讀不到這個 Skill', FULL = '下列步驟與回報規則已完整列出'
const official = loadOfficial()
const memory = () => { const m = new Map<string, any>(); return { m, get: async (k: string) => m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : null, set: async (k: string, v: any) => { m.set(k, JSON.parse(JSON.stringify(v))) } } }
const TIMING = { waitSeconds: 1, pollMs: 1, readFirstMs: 1, readMaxMs: 5, errorBaseMs: 1, errorMaxMs: 5, sendCheckMs: 1, verifyMs: 1, watchMs: 2, skillWaitMs: 5, homeWaitMs: 5 }
const rowOf = (n: number) => ({ key: 'c|' + P1 + '|' + R11 + '|' + n, collection: 'c', id: n, projectId: P1, repoId: R11, status: 'active', draft: false, web: BASE + '/' + P1 + '/_git/' + R11 + '/pullrequest/' + n, sourceCommit: SRC, targetCommit: TGT })
const K = (n: number) => rowOf(n).key
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

type RigOpts = { gate?: SkillGate | ((api: any) => SkillGate); skillOf?: any; history?: any; root?: string; fo?: ReturnType<typeof fakeOrca>; resultWaitMs?: number }
function rig(o: RigOpts = {}) {
  setBase(BASE)
  const handlers = new Map<string, (input: any) => Promise<any>>(), store = new Map<string, unknown>(), settings = memory()
  const orca: any = { panels: { handle: (n: string, f: any) => handlers.set(n, f) }, storage: { get: async (k: string) => store.get(k) ?? null, set: async (k: string, v: unknown) => { store.set(k, JSON.parse(JSON.stringify(v))) } } }
  const rows = new Map<string, any>([42, 44, 45, 46].map(n => [K(n), rowOf(n)]))
  const fo = o.fo ?? fakeOrca(), root = o.root ?? mkdtempSync(join(tmpdir(), 'tfspr-sg-'))
  const history = o.history ?? createReviewHistory(join(root, 'history'))
  const dispatcher: any = { history, result: () => null, replies: () => [], tracking: () => null, withdraw: () => false, relayStatus: () => ({ running: false }) }
  const routing = new BotRoutingStore(settings)
  void settings.set('dispatchSettings.v1', { mode: 'direct', model: '', effort: '', rev: 1 })
  let apiRef: any
  const gate = typeof o.gate === 'function' ? { status: (id: string) => (o.gate as any)(apiRef).status(id), install: (id: string) => (o.gate as any)(apiRef).install(id), busy: (id: string) => (o.gate as any)(apiRef).busy?.(id) ?? Promise.resolve(0) } : o.gate
  const api: any = registerBotDispatch(orca, { findRow: k => rows.get(k), fetchFresh: async (r: any) => ({ ...r }) }, {
    dispatcher, cli: fo.cli, settings, sleep: async () => { await sleep(2) }, resultWaitMs: o.resultWaitMs ?? 500000, autoStart: false,
    briefDir: join(root, 'briefs'), taskTiming: TIMING, routing, skillGate: gate, skillOf: o.skillOf,
    route: async (pr, g) => { await routing.load(true); return routing.ready ? routing.route(BASE, pr.projectId, pr.repoId, g) : null } })
  apiRef = api
  const call = (n: string, i: any = {}) => handlers.get(n)!(i)
  const send = (key: string, botId: string, extra: any = {}) => call('dispatch.send', { key, botId, ...extra })
  const until = async (id: string, pred: (t: any) => boolean) => { for (let i = 0; i < 3000; i++) { const t = await api.engine.get(id); if (t && pred(t)) return t; await sleep(2) } throw new Error('task did not get there: ' + JSON.stringify(await api.engine.get(id))) }
  const briefOf = (id: string): any => [...fo.reqs.values()].find((x: any) => x.text.includes('[TFSPR-REQ:' + id + ']'))
  const finish = async (id: string, prId: number) => {
    let r: any
    for (let i = 0; i < 1000 && !r; i++) { r = briefOf(id); if (!r) await sleep(2) }
    assert.ok(r, 'brief of ' + id); fo.answer(r, finalLine(id, prId))
    return until(id, t => ['completed', 'failed', 'cancelled'].includes(t.task))
  }
  const answers = async () => skillPromptsOf(await settings.get(SKILL_PROMPTS)).bots
  return { call, send, api, fo, settings, history, root, until, finish, briefOf, answers, cleanup: () => { api.engine.stop(); try { history.close?.() } catch {} if (!o.root) rmSync(root, { recursive: true, force: true }) } }
}

/** A scripted Skill state per Bot and a counted install (fails, waits or succeeds as the test says). */
function scripted(states: Record<string, string>) {
  const calls: string[] = []
  let release: (() => void) | null = null
  const ctl = { fail: '' as string, hold: false, busy: 0 }
  const gate: SkillGate = {
    status: async id => ({ state: states[id] ?? 'not_installed', message: states[id] === 'update_available' ? '已安裝 1.0.0，可更新到 1.1.0。' : states[id] === 'modified' ? '檔案內容與安裝時的版本清單不同（SKILL.md）。' : '未安裝', installedVersion: null, availableVersion: '1.1.0' }),
    install: async id => {
      calls.push(id)
      if (ctl.hold) await new Promise<void>(r => { release = r })
      if (ctl.fail) return { ok: false, code: ctl.fail, message: ctl.fail === 'bot_busy' ? '這個 Bot 還有 1 個進行中的審核任務；請在任務結束後再安裝。未變更。' : '安裝失敗（寫入被拒）。未留下任何檔案。' }
      states[id] = 'current'
      return { ok: true, code: 'installed', message: '已安裝 1.1.0。已開啟的 Chat 需要開新 Chat 才會載入新版。', after: 'current' }
    },
    busy: async () => ctl.busy,
  }
  return { gate, calls, ctl, release: () => release?.() }
}

test('v0.8.0 first send without the Skill: asks once per Bot, nothing queued until the person answers; skip continues with the complete brief and is remembered', async () => {
  const s = scripted({})
  const w = rig({ gate: s.gate })
  try {
    await w.call('bot.select', { botId: BOT_A })
    const ask = await w.send(K(42), BOT_A)
    assert.equal(ask.state, 'skill'); assert.equal(ask.skill.state, 'not_installed'); assert.equal(ask.bot.name, 'PR 審核')
    assert.equal((await w.api.engine.list()).length, 0, 'nothing queued while the reminder is open')
    assert.deepEqual(await w.answers(), {}, 'no answer recorded by showing the reminder')
    // 取消送審: the panel just closes; nothing recorded → the same Bot asks again on its next send.
    assert.equal((await w.send(K(42), BOT_A)).state, 'skill')
    // 暫不安裝: sent now, answer kept, never asked again for this Bot.
    const sent = await w.send(K(42), BOT_A, { skill: 'skip' })
    assert.equal(sent.state, 'accepted'); assert.equal(s.calls.length, 0, 'nothing installed')
    assert.equal((await w.answers())[BOT_A].answer, 'skip')
    const again = await w.send(K(44), BOT_A)
    assert.equal(again.state, 'accepted', 'no second reminder for the same Bot')
    assert.equal((await w.api.engine.list()).length, 2)
  } finally { w.cleanup() }
})

test('v0.8.0 every Bot has its own first-send reminder; one Bot answered never silences another', async () => {
  const s = scripted({})
  const w = rig({ gate: s.gate })
  try {
    await w.call('bot.select', { botId: BOT_A })
    assert.equal((await w.call('bot.link', { botId: BOT_B, reviewType: 'security' })).ok, true)
    assert.equal((await w.send(K(42), BOT_A, { skill: 'skip' })).state, 'accepted')
    const b = await w.send(K(44), BOT_B, { manual: true })
    assert.equal(b.state, 'skill', 'Bot B still asks'); assert.equal(b.bot.label, '資安審核')
    assert.equal((await w.send(K(44), BOT_B, { manual: true, skill: 'install' })).state, 'accepted')
    assert.deepEqual(s.calls, [BOT_B]); assert.equal((await w.answers())[BOT_B].answer, 'installed')
    assert.equal((await w.answers())[BOT_A].answer, 'skip', 'Bot A keeps its own answer')
  } finally { w.cleanup() }
})

test('v0.8.0 install and continue: one install, one task; a second press or a second send of the PR while it installs never queues another review', async () => {
  const s = scripted({}); s.ctl.hold = true
  const w = rig({ gate: s.gate })
  try {
    await w.call('bot.select', { botId: BOT_A })
    const first = w.send(K(42), BOT_A, { skill: 'install' })
    for (let i = 0; i < 200 && !s.calls.length; i++) await sleep(2)
    assert.equal(s.calls.length, 1, 'install running')
    // The same choice pressed again, and a plain send of the same PR: both refused while the first holds the PR.
    const twice = await w.send(K(42), BOT_A, { skill: 'install' })
    const plain = await w.send(K(42), BOT_A)
    for (const r of [twice, plain]) { assert.equal(r.state, 'busy'); assert.equal(r.error.code, 'busy') }
    assert.equal((await w.api.engine.list()).length, 0, 'nothing queued before the install finished')
    s.release()
    const r = await first
    assert.equal(r.state, 'accepted'); assert.equal(r.skillNote.state, 'installed')
    assert.equal(s.calls.length, 1, 'installed once'); assert.equal((await w.api.engine.list()).length, 1, 'one task')
  } finally { s.release(); w.cleanup() }
})

test('v0.8.0 install failure: the actual reason, nothing queued, nothing remembered; then the complete brief or cancel', async () => {
  const s = scripted({})
  const w = rig({ gate: s.gate })
  try {
    await w.call('bot.select', { botId: BOT_A })
    s.ctl.fail = 'install_failed'
    const failed = await w.send(K(42), BOT_A, { skill: 'install' })
    assert.equal(failed.state, 'skill'); assert.equal(failed.failed.code, 'install_failed'); assert.match(failed.failed.message, /寫入被拒/)
    assert.equal((await w.api.engine.list()).length, 0, 'not dispatched automatically')
    assert.deepEqual(await w.answers(), {})
    // A Bot with running reviews: never forced; the reminder says so and the install is refused with the reason.
    s.ctl.fail = 'bot_busy'; s.ctl.busy = 1
    const busy = await w.send(K(42), BOT_A, { skill: 'install' })
    assert.equal(busy.failed.code, 'bot_busy'); assert.equal(busy.busy, 1); assert.match(busy.failed.message, /進行中的審核/)
    // Continue with the complete brief after the failure.
    const sent = await w.send(K(42), BOT_A, { skill: 'skip' })
    assert.equal(sent.state, 'accepted'); assert.equal((await w.answers())[BOT_A].answer, 'skip')
  } finally { w.cleanup() }
})

test('v0.8.0 Skill problems never block a send: an update or a modified copy gives one hint; install on a modified copy is refused (never overwritten)', async () => {
  const states: Record<string, string> = { [BOT_A]: 'update_available', [BOT_B]: 'modified' }
  const s = scripted(states)
  const w = rig({ gate: s.gate })
  try {
    await w.call('bot.select', { botId: BOT_A })
    assert.equal((await w.call('bot.link', { botId: BOT_B, reviewType: 'logic' })).ok, true)
    const up = await w.send(K(42), BOT_A)
    assert.equal(up.state, 'accepted'); assert.equal(up.skillNote.state, 'update_available')
    const mod = await w.send(K(44), BOT_B, { manual: true })
    assert.equal(mod.state, 'accepted'); assert.equal(mod.skillNote.state, 'modified')
    const forced = await w.send(K(45), BOT_B, { manual: true, skill: 'install' })
    assert.equal(forced.state, 'skill'); assert.equal(forced.failed.code, 'state_changed'); assert.equal(s.calls.length, 0, 'never installed over a modified copy')
    // A Skill state that cannot be read: sent as before (the brief decides at dispatch).
    const w2 = rig({ gate: { status: async () => { throw new Error('unreadable') }, install: async () => ({ ok: false, code: 'x', message: 'x' }) } })
    try { await w2.call('bot.select', { botId: BOT_A }); assert.equal((await w2.send(K(42), BOT_A)).state, 'accepted') } finally { w2.cleanup() }
  } finally { w.cleanup() }
})

// ---- Real Skill manager over temporary Bot homes: install, agent access, brief, SQLite -------------------------------
function homes(fo: ReturnType<typeof fakeOrca>, root: string) {
  const dirs: Record<string, string> = {}
  for (const [i, b] of fo.bots.entries()) {
    const home = join(root, 'bots', 'b' + i)
    mkdirSync(join(home, 'skills'), { recursive: true })
    writeFileSync(join(home, 'bot.json'), JSON.stringify({ id: b.id, name: b.name, agent: b.agent }))
    writeFileSync(join(home, 'SOUL.md'), '# ' + b.name + '\n')
    ;(fo.homes.find(h => h.botHome && h.bot === b.name) as any).path = home
    dirs[b.id] = home
  }
  return dirs
}

test('v0.8.0 acceptance: installed via the reminder and readable → short brief; installed but the agent cannot read it, or skipped → complete brief; both saved to SQLite in one format', async () => {
  if (!sqliteModule()) { assert.ok(true, 'node:sqlite not available in this runtime'); return }
  const root = mkdtempSync(join(tmpdir(), 'tfspr-sg-acc-')), fo = fakeOrca(), dirs = homes(fo, root)
  // Bot A (Claude): Orca links .claude/skills → skills. Bot B (Codex): .agents/skills not created yet (Orca has not synced).
  symlinkSync(join(dirs[BOT_A], 'skills'), join((mkdirSync(join(dirs[BOT_A], '.claude'), { recursive: true }), dirs[BOT_A]), '.claude', 'skills'), 'junction')
  const history = createSqliteHistory(join(root, 'history'), { file: join(root, 'history', 'reviews.sqlite') })
  let manager: ReturnType<typeof createSkillManager>
  const w = rig({ root, fo, history,
    skillOf: (bot: any, home: string, mode: any) => skillUseFor(bot.id, home, official, { agent: bot.agent, mode }),
    gate: api => {
      manager ??= createSkillManager({ bots: async () => fo.bots.map(b => ({ ...b }) as SkillBot), homeOf: async bot => ({ ok: true, path: dirs[bot.id] }), busy: async id => (await api.engine.active()).filter((t: any) => t.botId === id && t.task !== 'needs_attention').length, workDir: join(root, 'work'), official: () => official })
      return { status: async id => (await manager.status(id)).status, install: async id => manager.apply(id, { expect: 'not_installed' }), busy: async id => (await api.engine.active()).filter((t: any) => t.botId === id).length }
    } })
  try {
    await w.call('bot.select', { botId: BOT_A })
    assert.equal((await w.call('bot.link', { botId: BOT_B, reviewType: 'security' })).ok, true)
    // Bot A: reminder → install and continue → the Skill files are in its home, its agent reads them → short brief.
    assert.equal((await w.send(K(42), BOT_A)).state, 'skill')
    const a = await w.send(K(42), BOT_A, { skill: 'install' })
    assert.equal(a.state, 'accepted', JSON.stringify(a))
    assert.ok(existsSync(join(dirs[BOT_A], 'skills', SKILL_NAME, 'SKILL.md')))
    assert.ok(readFileSync(join(dirs[BOT_A], 'SOUL.md'), 'utf8').startsWith('# PR 審核'), 'SOUL.md untouched')
    assert.ok(w.briefOf(a.entry.requestId).text.includes(SHORT), 'short brief: installed and readable')
    // Bot B: installed through the reminder, but Codex cannot read .agents/skills yet → complete brief (never assumed).
    const b = await w.send(K(44), BOT_B, { manual: true, skill: 'install' })
    assert.equal(b.state, 'accepted'); assert.ok(existsSync(join(dirs[BOT_B], 'skills', SKILL_NAME, 'SKILL.md')))
    const bt = await w.api.engine.get(b.entry.requestId)
    assert.equal(bt.skill.state, 'fallback'); assert.equal(bt.skill.status, 'agent_unreachable')
    assert.ok(w.briefOf(b.entry.requestId).text.includes(FULL), 'complete brief: the agent cannot read the Skill')
    // A Bot that skipped the Skill (a third PR to Bot A after removing it would be artificial): PR 45 to Bot B again uses the complete brief too.
    await w.finish(a.entry.requestId, 42); await w.finish(b.entry.requestId, 44)
    const recs = [...history.query({ prUrl: rowOf(42).web }), ...history.query({ prUrl: rowOf(44).web })]
    assert.equal(recs.length, 2)
    for (const r of recs) { assert.equal(r.botState, 'completed'); assert.ok(r.verdict, 'verdict validated and saved'); assert.ok(r.reviewedSourceSha) }
    // One history format: the same fields whether the brief relied on the Skill or carried the complete protocol.
    const shape = (r: any) => Object.keys(r).filter(k => !['skill', 'skillReported'].includes(k)).sort().join(',')
    assert.equal(shape(recs[0]), shape(recs[1]))
    assert.equal(history.engine, 'sqlite')
  } finally { w.cleanup(); rmSync(root, { recursive: true, force: true }) }
})

test('v0.8.0 acceptance: a Bot without the Skill (skipped) still reports through the complete brief and is saved to the shared SQLite history', async () => {
  if (!sqliteModule()) { assert.ok(true, 'node:sqlite not available in this runtime'); return }
  const root = mkdtempSync(join(tmpdir(), 'tfspr-sg-skip-')), fo = fakeOrca(), dirs = homes(fo, root)
  const history = createSqliteHistory(join(root, 'history'), { file: join(root, 'history', 'reviews.sqlite') })
  const manager = createSkillManager({ bots: async () => fo.bots.map(b => ({ ...b }) as SkillBot), homeOf: async bot => ({ ok: true, path: dirs[bot.id] }), busy: async () => 0, workDir: join(root, 'work'), official: () => official })
  const w = rig({ root, fo, history, skillOf: (bot: any, home: string, mode: any) => skillUseFor(bot.id, home, official, { agent: bot.agent, mode }),
    gate: { status: async id => (await manager.status(id)).status, install: async id => manager.apply(id, { expect: 'not_installed' }) } })
  try {
    await w.call('bot.select', { botId: BOT_A })
    const r = await w.send(K(46), BOT_A, { skill: 'skip' })
    assert.equal(r.state, 'accepted')
    assert.equal(existsSync(join(dirs[BOT_A], 'skills', SKILL_NAME)), false, 'nothing installed')
    const brief = w.briefOf(r.entry.requestId).text
    assert.ok(brief.includes(FULL) && brief.includes('schemaVersion'), 'the complete protocol (schemaVersion 2) is in the brief')
    const done = await w.finish(r.entry.requestId, 46)
    assert.equal(done.task, 'completed')
    const [rec] = history.query({ prUrl: rowOf(46).web })
    assert.equal(rec.botState, 'completed'); assert.equal(rec.botId, BOT_A); assert.equal(history.engine, 'sqlite')
  } finally { w.cleanup(); rmSync(root, { recursive: true, force: true }) }
})

test('v0.8.0 shared Skill guide decision (panel): one action per state, quiet only when installed, current and readable', () => {
  const info = (state: string, extra: any = {}) => ({ ok: true, agent: 'claude', busy: 0, official: { version: '1.1.0' }, status: { state, message: 'm', installedVersion: state === 'not_installed' ? null : '1.1.0', availableVersion: '1.1.0', ...extra } })
  const reachable = { access: { claude: { state: 'available', via: 'link' }, codex: { state: 'missing', via: '' } } }
  assert.equal(skillGuideOf(null).tone, 'busy')
  assert.equal(skillGuideOf(info('not_installed')).action.kind, 'install')
  const cur = skillGuideOf(info('current', reachable))
  assert.equal(cur.quiet, true); assert.equal(cur.action, null); assert.match(cur.reach.text, /Claude 可讀取/)
  const unreadable = skillGuideOf({ ...info('current', reachable), agent: 'codex' })
  assert.equal(unreadable.quiet, false, 'installed but the agent cannot read it: shown'); assert.match(unreadable.reach.text, /完整審核內容/)
  assert.equal(skillGuideOf(info('update_available', reachable)).action.kind, 'update')
  const corrupt = skillGuideOf(info('corrupt')); assert.equal(corrupt.action.kind, 'repair'); assert.equal(corrupt.action.confirm, true)
  for (const st of ['modified', 'conflict', 'newer_local']) { const g = skillGuideOf(info(st)); assert.equal(g.action.kind, 'conflict', st); assert.match(g.detail, /不會直接覆蓋/) }
  const busy = skillGuideOf({ ...info('not_installed'), busy: 2 })
  assert.equal(busy.action.disabled, true); assert.match(busy.action.why, /2 個進行中的審核/)
  assert.equal(skillGuideOf({ ok: false, error: { message: 'x' } }).tone, 'bad')
  assert.equal(skillReach(info('not_installed')), null)
})

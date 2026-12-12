import { assert, test } from 'orca/testing'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { registerBotDispatch } from '../src/bot-dispatch'
import { BotRoutingStore } from '../src/bot-routing'
import { createReviewHistory, reviewTimeline, reviewDigest } from '../src/review-history'
import { buildExport, parseExport } from '../src/transfer'
import { migrateProfiles, profilesOf, typeLabel } from '../src/bot-profiles'
import { reviewBrief, homeBrief, findResult, markerLine, taskMark } from '../src/review-protocol'
import { createHash } from 'node:crypto'
import { prBlock } from '../src/review-tasks'
import { fakeOrca, finalLine, BOT_A, BOT_B } from './fake-orca'
import { setBase } from '../src/core'

/**
 * v0.8.0 multi-Bot dispatch through the worker handlers (fake Orca CLI, in-memory settings, a real history store):
 * association, the one-off choice, per-Bot settings, unlinking, export / import, concurrency, restarts and the shared
 * history. Data is fictional; nothing reaches TFS or a real Orca.
 */
const BASE = 'https://tfs.example.com/tfs/DefaultCollection'
const G = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const P1 = G(1), P2 = G(2), R11 = G(11), R21 = G(21)
const SRC = 'a'.repeat(40), TGT = 'b'.repeat(40)
const memory = () => { const m = new Map<string, any>(); return { m, get: async (k: string) => m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : null, set: async (k: string, v: any) => { m.set(k, JSON.parse(JSON.stringify(v))) } } }
const TIMING = { waitSeconds: 1, pollMs: 1, readFirstMs: 1, readMaxMs: 5, errorBaseMs: 1, errorMaxMs: 5, sendCheckMs: 1, verifyMs: 1, watchMs: 2, skillWaitMs: 5, homeWaitMs: 5 }
const rowOf = (n: number, projectId: string, repoId: string) => ({ key: 'c|' + projectId + '|' + repoId + '|' + n, collection: 'c', id: n, projectId, repoId, status: 'active', draft: false, web: BASE + '/' + projectId + '/_git/' + repoId + '/pullrequest/' + n, sourceCommit: SRC, targetCommit: TGT })
const K = (n: number) => n === 43 ? rowOf(43, P2, R21).key : rowOf(n, P1, R11).key
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

function rig(o: { store?: Map<string, unknown>; settings?: ReturnType<typeof memory>; fo?: ReturnType<typeof fakeOrca>; history?: any; root?: string; skillBusy?: (id: string) => boolean; autoStart?: boolean; resultWaitMs?: number } = {}) {
  setBase(BASE)
  const handlers = new Map<string, (input: any) => Promise<any>>(), store = o.store ?? new Map<string, unknown>(), settings = o.settings ?? memory()
  const orca: any = { panels: { handle: (n: string, f: any) => handlers.set(n, f) }, storage: { get: async (k: string) => store.get(k) ?? null, set: async (k: string, v: unknown) => { store.set(k, JSON.parse(JSON.stringify(v))) } } }
  const rows = new Map<string, any>([42, 44, 45, 46].map(n => [rowOf(n, P1, R11).key, rowOf(n, P1, R11)]))
  rows.set(rowOf(43, P2, R21).key, rowOf(43, P2, R21))
  const fo = o.fo ?? fakeOrca(), root = o.root ?? mkdtempSync(join(tmpdir(), 'tfspr-mb-'))
  const history = o.history ?? createReviewHistory(join(root, 'history'))
  const dispatcher: any = { history, result: () => null, replies: () => [], tracking: () => null, withdraw: () => false, relayStatus: () => ({ running: false }) }
  const routing = new BotRoutingStore(settings)
  if (!o.settings) void settings.set('dispatchSettings.v1', { mode: 'direct', model: '', effort: '', rev: 1 })
  const api: any = registerBotDispatch(orca, { findRow: k => rows.get(k), fetchFresh: async (r: any) => ({ ...r }) }, {
    dispatcher, cli: fo.cli, settings, sleep: async () => { await sleep(2) }, resultWaitMs: o.resultWaitMs ?? 500000, autoStart: o.autoStart ?? false,
    briefDir: join(root, 'briefs'), taskTiming: TIMING, skillBusy: o.skillBusy, routing,
    route: async (pr, g) => { await routing.load(true); return routing.ready ? routing.route(BASE, pr.projectId, pr.repoId, g) : null } })
  const call = (n: string, i: any = {}) => handlers.get(n)!(i)
  const send = (key: string, botId: string, extra: any = {}) => call('dispatch.send', { key, botId, ...extra })
  const until = async (id: string, pred: (t: any) => boolean) => { for (let i = 0; i < 3000; i++) { const t = await api.engine.get(id); if (t && pred(t)) return t; await sleep(2) } throw new Error('task did not get there: ' + JSON.stringify(await api.engine.get(id))) }
  /** The Bot answers a direct-mode brief with a final result for the PR's version. */
  const finish = async (id: string, prId = 42) => {
    let r: any
    for (let i = 0; i < 500 && !r; i++) { r = [...fo.reqs.values()].find((x: any) => x.text.includes('[TFSPR-REQ:' + id + ']')); if (!r) await sleep(2) }
    assert.ok(r, 'brief of ' + id); fo.answer(r, finalLine(id, prId))
    return until(id, t => ['completed', 'failed', 'cancelled'].includes(t.task))
  }
  const chatOf = (id: string) => [...fo.chats.values()].find((c: any) => !c.home && c.entries.some((e: any) => e.role === 'user' && e.text.includes('[TFSPR-REQ:' + id + ']')))
  return { handlers, call, send, api, fo, settings, store, routing, history, rows, root, until, finish, chatOf, done: () => { api.engine.stop() }, cleanup: () => { api.engine.stop(); if (!o.root) rmSync(root, { recursive: true, force: true }) } }
}

test('v0.8.0 one-off Bot: overrides every level, must be an associated and available Bot, and changes no setting', async () => {
  const w = rig()
  try {
    await w.call('bot.select', { botId: BOT_A })
    assert.equal((await w.call('bot.link', { botId: BOT_B, reviewType: 'security' })).ok, true)
    await w.routing.set(BASE, { level: 'repo', projectId: P1, repoId: R11, botId: BOT_A })
    const before = JSON.stringify([await w.settings.get('dispatchBot'), await w.settings.get('botRouting.v1'), await w.settings.get('botProfiles.v1')])
    const r = await w.send(K(42), BOT_B, { manual: true })
    assert.equal(r.state, 'accepted'); assert.equal(r.entry.botId, BOT_B)
    const t = await w.api.engine.get(r.entry.requestId)
    assert.equal(t.snapshot.routeSource, 'manual'); assert.equal(t.snapshot.reviewType, 'security'); assert.equal(t.snapshot.reviewLabel, '資安審核'); assert.equal(t.snapshot.agent, 'codex')
    assert.equal(w.chatOf(r.entry.requestId)!.botId, BOT_B, 'the chat belongs to the chosen Bot')
    // Nothing saved changed; the PR's default is still the repository's Bot.
    assert.equal(JSON.stringify([await w.settings.get('dispatchBot'), await w.settings.get('botRouting.v1'), await w.settings.get('botProfiles.v1')]), before)
    assert.equal((await w.api.targetNow({ projectId: P1, repoId: R11 })).snapshot.botId, BOT_A)
    // Without `manual`, a Bot other than the PR's default is a stale panel (never sent to it).
    assert.equal((await w.send(K(43), BOT_B)).error.code, 'bot_changed')
    // A Bot Orca lists but that is not associated, or one that is paused: refused, nothing queued, no other Bot.
    w.fo.bots.push({ id: G(900), name: '外部 Bot', agent: 'claude', paused: false })
    const unlinked = await w.send(K(43), G(900), { manual: true })
    assert.equal(unlinked.error.code, 'bot_unlinked'); assert.match(unlinked.error.message, /本次指定的 Bot「外部 Bot」沒有關聯到外掛.*未送出/)
    w.fo.bots[1].paused = true
    const paused = await w.send(K(43), BOT_B, { manual: true })
    assert.equal(paused.error.code, 'bot_paused'); assert.match(paused.error.message, /本次指定的 Bot「New bot」已暫停/)
    w.fo.bots[1].paused = false
    assert.equal((await w.api.engine.list()).length, 1, 'only the first request was queued')
  } finally { w.cleanup() }
})

test('v0.8.0 no default Bot at any level: a manual choice still sends; the default send says what to do', async () => {
  const fo = fakeOrca(); fo.bots[0].name = '審核 A'; fo.homes[0].bot = '審核 A'; fo.homes[2].bot = '審核 A'
  const w = rig({ fo })
  try {
    assert.equal((await w.call('bot.link', { botId: BOT_A })).global, true, 'the first associated Bot becomes the global default')
    await w.settings.set('dispatchBot', '')
    const none = await w.send(K(42), BOT_A)
    assert.equal(none.error.code, 'bot_unset'); assert.match(none.error.message, /手動選擇 Bot/)
    const list = await w.call('bot.list')
    assert.equal(list.selected, ''); assert.equal(list.profiles.length, 1)
    const r = await w.send(K(42), BOT_A, { manual: true })
    assert.equal(r.state, 'accepted'); assert.equal((await w.api.engine.get(r.entry.requestId)).snapshot.routeSource, 'manual')
    assert.equal(await w.settings.get('dispatchBot'), '', 'still no global default')
  } finally { w.cleanup() }
})

test('v0.8.0 per-Bot settings: each Bot sends with its own Model / Effort / mode; a change while queued is caught before anything is created', async () => {
  const busy = new Set<string>()
  const w = rig({ skillBusy: id => busy.has(id), resultWaitMs: 40 })
  try {
    await w.call('bot.select', { botId: BOT_A })
    const a0 = (await w.call('bot.settings', { botId: BOT_A }))
    const a1 = await w.call('bot.update', { botId: BOT_A, rev: a0.rev, mode: 'direct', model: 'claude-sonnet-5-5', effort: 'low' })
    assert.equal(a1.ok, true); assert.equal(a1.profile.rev, a0.rev + 1)
    assert.equal((await w.call('bot.update', { botId: BOT_A, rev: a0.rev, mode: 'home' })).error.code, 'settings_stale')
    assert.equal((await w.call('bot.update', { botId: BOT_A, rev: a1.profile.rev, mode: 'direct', model: 'no-such' })).error.code, 'model_unavailable')
    assert.equal((await w.call('bot.link', { botId: BOT_B, reviewType: 'custom', customType: '', mode: 'direct' })).error.code, 'invalid_params', 'a custom type needs a name')
    assert.equal((await w.call('bot.link', { botId: BOT_B, reviewType: 'custom', customType: '前端規範', mode: 'direct', model: 'gpt-6' })).ok, true)
    assert.equal(typeLabel((await w.settings.get('botProfiles.v1')).bots[BOT_B]), '前端規範')
    // Models are listed per Bot (each Bot's own agent).
    assert.equal((await w.call('bot.models', { botId: BOT_B })).agent, 'codex'); assert.equal((await w.call('bot.models', { botId: BOT_A })).agent, 'claude')
    const ra = await w.send(K(42), BOT_A, { settingsRev: a1.profile.rev })
    await w.until(ra.entry.requestId, t => !['queued', 'launching', 'launched', 'sending'].includes(t.task))
    const ca = w.chatOf(ra.entry.requestId)!; assert.equal(ca.model, 'claude-sonnet-5-5'); assert.equal(ca.effort, 'low')
    const rb = await w.send(K(43), BOT_B, { manual: true })
    await w.until(rb.entry.requestId, t => !['queued', 'launching', 'launched', 'sending'].includes(t.task))
    assert.equal(w.chatOf(rb.entry.requestId)!.model, 'gpt-6')
    // The v0.7.x dispatch settings follow the global Bot only (a downgrade keeps it).
    assert.equal((await w.settings.get('dispatchSettings.v1')).model, 'claude-sonnet-5-5')
    // Queued while the Bot's Skill is updated; its settings change meanwhile: stopped before any chat is created.
    busy.add(BOT_A)
    const q = await w.send(K(44), BOT_A, { settingsRev: a1.profile.rev })
    assert.equal(q.state, 'queued')
    const launches = w.fo.count('launch')
    await w.call('bot.update', { botId: BOT_A, rev: a1.profile.rev, mode: 'direct', model: '', effort: '' })
    busy.delete(BOT_A)
    const stopped = await w.until(q.entry.requestId, t => t.task !== 'queued')
    assert.equal(stopped.task, 'needs_attention'); assert.equal(stopped.taskCode, 'target_changed'); assert.equal(w.fo.count('launch'), launches)
  } finally { w.cleanup() }
})

test('v0.8.0 Bots with the same name stay apart; a rename keeps the association, the settings and the history name of the time', async () => {
  const w = rig()
  try {
    w.fo.bots[1].name = 'PR 審核'  // same name as Bot A
    await w.call('bot.select', { botId: BOT_A })
    await w.call('bot.link', { botId: BOT_B, reviewType: 'security' })
    await w.routing.set(BASE, { level: 'project', projectId: P2, botId: BOT_B })
    assert.equal((await w.api.targetNow({ projectId: P1, repoId: R11 })).snapshot.botId, BOT_A)
    assert.equal((await w.api.targetNow({ projectId: P2, repoId: R21 })).snapshot.botId, BOT_B)
    const list = await w.call('bot.list')
    assert.deepEqual(list.profiles.map((p: any) => [p.botId, p.currentName, p.label]).sort(), [[BOT_A, 'PR 審核', '綜合 PR 審核'], [BOT_B, 'PR 審核', '資安審核']].sort())
    // Reviewed, then renamed in Orca: the association and settings stay; the history keeps the name at the time.
    // Orca names a Bot's Home by Bot name only: while two Bots share a name, sending is refused (never the wrong Bot).
    const amb = await w.send(K(43), BOT_B)
    assert.equal(amb.error.code, 'bot_ambiguous'); assert.equal((await w.api.engine.list()).length, 0)
    w.fo.bots[1].name = '資安 Bot'; w.fo.homes[1].bot = '資安 Bot'
    const r = await w.send(K(43), BOT_B)
    await w.finish(r.entry.requestId, 43)
    w.fo.bots[1].name = '資安 Bot（新名稱）'
    const after = await w.call('bot.list')
    assert.equal(after.profiles.find((p: any) => p.botId === BOT_B).currentName, '資安 Bot（新名稱）')
    assert.equal(after.profiles.find((p: any) => p.botId === BOT_B).reviewType, 'security')
    const d = await w.call('reviewHistory.detail', { key: K(43) })
    assert.equal(d.items[0].botName, '資安 Bot'); assert.equal(d.items[0].botId, BOT_B)
  } finally { w.cleanup() }
})

test('v0.8.0 unlink: where the Bot is still used is listed and the person chooses; nothing in Orca or the history is removed', async () => {
  const w = rig()
  try {
    await w.call('bot.select', { botId: BOT_A })
    await w.call('bot.link', { botId: BOT_B, reviewType: 'security' })
    await w.routing.set(BASE, { level: 'project', projectId: P1, botId: BOT_B })
    await w.routing.set(BASE, { level: 'repo', projectId: P2, repoId: R21, botId: BOT_B })
    const r = await w.send(K(42), BOT_B)
    await w.finish(r.entry.requestId)
    const asked = await w.call('bot.unlink', { botId: BOT_B })
    assert.equal(asked.ok, false); assert.equal(asked.error.code, 'bot_in_use'); assert.equal(asked.count, 2); assert.equal(asked.refs.global, false)
    assert.deepEqual(asked.refs.scopes[0].projects, [P1]); assert.deepEqual(asked.refs.scopes[0].repos, [{ repoId: R21, projectId: P2 }])
    assert.ok((await w.settings.get('botProfiles.v1')).bots[BOT_B], 'nothing changed yet')
    assert.equal((await w.call('bot.unlink', { botId: BOT_B, resolution: 'reassign', to: G(999) })).error.code, 'invalid_params')
    const moved = await w.call('bot.unlink', { botId: BOT_B, resolution: 'reassign', to: BOT_A })
    assert.equal(moved.ok, true); assert.equal(moved.moved, 2)
    const routing = await w.settings.get('botRouting.v1'), scope = Object.values(routing.scopes)[0] as any
    assert.equal(scope.projects[P1], BOT_A); assert.equal(scope.repos[R21].botId, BOT_A)
    assert.equal((await w.settings.get('botProfiles.v1')).bots[BOT_B], undefined)
    assert.equal(w.fo.bots.some(b => b.id === BOT_B), true, 'the Orca Bot is untouched')
    assert.equal(w.history.query({ prUrl: rowOf(42, P1, R11).web, botId: BOT_B }).length, 1, 'its review history stays')
    // The global Bot: inherit leaves no default (never another Bot silently).
    const g = await w.call('bot.unlink', { botId: BOT_A })
    assert.equal(g.error.code, 'bot_in_use'); assert.equal(g.refs.global, true); assert.equal(g.count, 3)
    assert.equal((await w.call('bot.unlink', { botId: BOT_A, resolution: 'inherit' })).ok, true)
    assert.equal(await w.settings.get('dispatchBot'), '')
    assert.equal(Object.keys(((Object.values((await w.settings.get('botRouting.v1')).scopes)[0]) as any).projects).length, 0)
    assert.equal((await w.send(K(43), BOT_A)).error.code, 'bot_unset')
    // A routing choice naming an unlinked Bot (e.g. imported later) is reported for that level, never replaced.
    await w.call('bot.select', { botId: BOT_A })
    await w.routing.set(BASE, { level: 'project', projectId: P2, botId: BOT_B })
    const refused = await w.send(K(43), BOT_B)
    assert.equal(refused.error.code, 'bot_unlinked'); assert.match(refused.error.message, /專案指定的 Bot「New bot」沒有關聯/)
  } finally { w.cleanup() }
})

test('v0.8.0 export / import: associated Bots by ID only, missing ones flagged for re-association; Skill state is never carried', async () => {
  const w = rig()
  const fo2 = fakeOrca(); fo2.bots[1] = { id: G(901), name: 'New bot', agent: 'codex', paused: false }  // same name, another ID
  const v = rig({ fo: fo2 })
  try {
    await w.call('bot.select', { botId: BOT_A })
    await w.call('bot.link', { botId: BOT_B, reviewType: 'performance', mode: 'direct', model: 'gpt-6' })
    const text = buildExport('0.8.0', BASE, { dispatchBot: await w.settings.get('dispatchBot'), botProfiles: await w.settings.get('botProfiles.v1'), botRouting: await w.settings.get('botRouting.v1') })
    const doc = JSON.parse(text)
    assert.deepEqual(Object.keys(doc.botProfiles.bots).sort(), [BOT_A, BOT_B].sort())
    assert.equal(doc.botProfiles.bots[BOT_B].reviewType, 'performance'); assert.equal(doc.botProfiles.bots[BOT_B].model, 'gpt-6')
    assert.equal(/skill|installed|access/i.test(JSON.stringify(doc.botProfiles)), false, 'no Skill state in the export')
    const parsed: any = parseExport(text)
    assert.equal(parsed.ok, true); assert.equal(parsed.data.botProfiles[BOT_B].origin, 'import')
    // Another computer: Bot A exists; Bot B does not (a Bot with the same name and another ID is not matched).
    const res = await v.api.importProfiles(parsed.data.botProfiles, await fo2.cli.bots())
    assert.equal(res.imported, 1); assert.equal(res.missing, 1); assert.deepEqual(res.names, ['New bot'])
    const here = (await v.settings.get('botProfiles.v1')).bots
    assert.ok(here[BOT_A]); assert.equal(here[G(901)], undefined); assert.equal(here[BOT_B], undefined)
    await assert.rejects(v.api.importGlobal(BOT_B, await fo2.cli.bots()), /請重新關聯/)
    await v.api.importGlobal(BOT_A, await fo2.cli.bots())
    assert.equal(await v.settings.get('dispatchBot'), BOT_A)
    // Malformed parts are refused, not guessed.
    const bad = JSON.parse(text); bad.botProfiles.bots = { 'not-a-guid': { mode: 'direct' } }
    const p2: any = parseExport(JSON.stringify(bad))
    assert.equal(p2.ok === false || !p2.data.botProfiles || Object.keys(p2.data.botProfiles).length === 0, true)
  } finally { w.cleanup(); v.cleanup() }
})

test('v0.8.0 migration from v0.7.x: explicit global, routed Bots associated, dispatch settings kept; a malformed setting stops it', async () => {
  const m = migrateProfiles({ savedGlobal: BOT_A.toUpperCase(), dispatch: { mode: 'home', model: 'x', effort: 'low' }, routed: [BOT_B, BOT_A], names: { [BOT_A]: 'PR 審核' }, now: '2026-12-12T00:00:00.000Z' })
  assert.deepEqual(Object.keys(m.doc.bots).sort(), [BOT_A, BOT_B].sort()); assert.equal(m.global, '', 'a saved global is already explicit')
  assert.equal(m.doc.bots[BOT_A].mode, 'home'); assert.equal(m.doc.bots[BOT_A].model, 'x'); assert.equal(m.doc.bots[BOT_B].model, '', 'Models belong to an agent: Orca default')
  assert.equal(profilesOf(null), null); assert.deepEqual(profilesOf({ bots: { bad: {} } })!.bots, {})
  const w = rig()
  try {
    await w.settings.set('dispatchSettings.v1', { mode: 'relay' })
    const s = await w.call('bot.settings', {})
    assert.equal(s.ok, false); assert.equal(s.error.code, 'settings_corrupt')
    assert.equal(await w.settings.get('botProfiles.v1'), null, 'nothing written')
    await w.settings.set('dispatchSettings.v1', { mode: 'home', model: '', effort: '', rev: 3 })
    const ok = await w.call('bot.settings', {})
    assert.equal(ok.mode, 'home'); assert.equal(ok.origin, 'migrated')
  } finally { w.cleanup() }
})

test('v0.8.0 concurrency: different PRs run on different Bots at once; one PR never has unfinished tasks on two Bots', async () => {
  const w = rig()
  try {
    await w.call('bot.select', { botId: BOT_A })
    await w.call('bot.link', { botId: BOT_B, reviewType: 'security' })
    const [r1, r2] = await Promise.all([w.send(K(42), BOT_A), w.send(K(43), BOT_B, { manual: true })])
    assert.deepEqual([r1.state, r2.state], ['accepted', 'accepted'])
    const live = await w.api.engine.active()
    assert.deepEqual(live.map((t: any) => t.botId).sort(), [BOT_A, BOT_B].sort())
    assert.notEqual(live[0].chatId, live[1].chatId)
    assert.equal(w.chatOf(r1.entry.requestId)!.botId, BOT_A); assert.equal(w.chatOf(r2.entry.requestId)!.botId, BOT_B)
    // The same PR on another Bot while one may still run: refused (by PR, whatever Bot is chosen).
    const busy = await w.send(K(42), BOT_B, { manual: true, confirm: true })
    assert.equal(busy.state, 'busy'); assert.equal(busy.error.code, 'pr_busy')
    // Two sends of one PR to two Bots at the same moment: exactly one task.
    const [a, b] = await Promise.all([w.send(K(45), BOT_A), w.send(K(45), BOT_B, { manual: true })])
    assert.equal([a, b].filter(x => x.state === 'accepted').length, 1)
    assert.equal((await w.api.engine.list()).filter((t: any) => t.prKey === K(45)).length, 1)
    // The engine's own check is atomic too (two tasks of one PR, two Bots, enqueued together).
    const base = await w.api.engine.get(r1.entry.requestId)
    const mk = (botId: string, n: string) => ({ ...base, requestId: '9' + n.repeat(7) + '-0000-4000-8000-000000000000', prKey: 'c|x|y|99', prUrl: BASE + '/x/_git/y/pullrequest/99', botId, task: 'queued', state: 'queued', chatId: undefined, launchState: undefined, sendState: undefined, attempts: { launch: 0, send: 0, errors: 0, reads: 0, sendChecks: 0 } })
    const res = await Promise.allSettled([w.api.engine.enqueue(mk(BOT_A, '1')), w.api.engine.enqueue(mk(BOT_B, '2'))])
    assert.equal(res.filter(x => x.status === 'fulfilled').length, 1)
    assert.equal((res.find(x => x.status === 'rejected') as any).reason.code, 'pr_busy')
    // A finished task no longer blocks; a stopped one after an unconfirmed send asks first.
    assert.equal(prBlock({ ...base, task: 'completed' }), '')
    assert.equal(prBlock({ ...base, task: 'needs_attention', sendState: 'unknown', taskCode: 'send_unknown' }), 'hard')
    assert.equal(prBlock({ ...base, task: 'needs_attention', sendState: 'sent', taskCode: 'read_failed' }), 'confirm')
    assert.equal(prBlock({ ...base, task: 'needs_attention', launchState: undefined, sendState: undefined, attempts: { launch: 0, send: 0, errors: 0, reads: 0, sendChecks: 0 } }), '')
  } finally { w.cleanup() }
})

test('v0.8.0 a Bot whose Skill is being updated waits; other Bots keep sending', async () => {
  const busy = new Set<string>([BOT_A])
  const w = rig({ skillBusy: id => busy.has(id), resultWaitMs: 40 })
  try {
    await w.call('bot.select', { botId: BOT_A })
    await w.call('bot.link', { botId: BOT_B })
    const a = await w.send(K(42), BOT_A)
    assert.equal(a.state, 'queued')
    const b = await w.send(K(43), BOT_B, { manual: true })
    await w.until(b.entry.requestId, t => t.task !== 'queued' && t.task !== 'launching' && t.task !== 'sending')
    assert.equal((await w.api.engine.get(a.entry.requestId)).task, 'queued', 'Bot A still waits')
    busy.delete(BOT_A)
    const t = await w.until(a.entry.requestId, x => !['queued', 'launching', 'launched', 'sending'].includes(x.task))
    assert.equal(t.botId, BOT_A); assert.ok(w.chatOf(a.entry.requestId))
  } finally { w.cleanup() }
})

test('v0.8.0 Home Chat hand-overs of one Bot never overlap; each task keeps its own request and chat', async () => {
  const w = rig({ resultWaitMs: 40 })
  try {
    await w.call('bot.select', { botId: BOT_A })
    const s = await w.call('bot.settings', { botId: BOT_A })
    await w.call('bot.update', { botId: BOT_A, rev: s.rev, mode: 'home' })
    let overlap = false
    w.fo.onBrief = (chat: any, req: any) => { if (chat.home) setTimeout(() => { void w.fo.delegate(req) }, 15) }
    const [a, b] = await Promise.all([w.send(K(42), BOT_A), w.send(K(44), BOT_A)])
    const ids = [a.entry.requestId, b.entry.requestId]
    for (let i = 0; i < 1500; i++) {
      const ts = await Promise.all(ids.map(id => w.api.engine.get(id)))
      if (ts.filter((t: any) => t.task === 'sending' || t.task === 'delegating').length > 1) overlap = true
      if (ts.every((t: any) => t.task === 'reviewing' || t.task === 'delegated' || t.task === 'awaiting_result')) break
      await sleep(2)
    }
    assert.equal(overlap, false, 'one hand-over at a time per Bot')
    const ts = await Promise.all(ids.map(id => w.api.engine.get(id)))
    assert.notEqual(ts[0].chatId, ts[1].chatId); assert.equal(ts.every((t: any) => t.homeChatId === w.fo.homeA.id), true)
  } finally { w.cleanup() }
})

test('v0.8.0 worker restart: a task resumes on its own Bot and chat, even after the defaults changed', async () => {
  const store = new Map<string, unknown>(), settings = memory(), fo = fakeOrca(), root = mkdtempSync(join(tmpdir(), 'tfspr-mbr-'))
  const history = createReviewHistory(join(root, 'history'))
  const w = rig({ store, settings, fo, history, root })
  void settings.set('dispatchSettings.v1', { mode: 'direct', model: '', effort: '', rev: 1 })
  try {
    await w.call('bot.select', { botId: BOT_A })
    await w.call('bot.link', { botId: BOT_B })
    const r = await w.send(K(42), BOT_B, { manual: true })
    const sent = await w.until(r.entry.requestId, t => t.task === 'reviewing' || t.task === 'awaiting_result')
    w.done()
    // Defaults changed while the worker was down.
    await w.routing.set(BASE, { level: 'project', projectId: P1, botId: BOT_A })
    const w2 = rig({ store, settings, fo, history, root, autoStart: true })
    try {
      const req = [...fo.reqs.values()].find((x: any) => x.text.includes('[TFSPR-REQ:' + r.entry.requestId + ']'))!
      fo.answer(req, finalLine(r.entry.requestId, 42))
      const t = await w2.until(r.entry.requestId, x => x.task === 'completed')
      assert.equal(t.botId, BOT_B); assert.equal(t.chatId, sent.chatId)
      assert.equal(fo.count('launch'), 1, 'nothing launched again'); assert.equal([...fo.reqs.values()].filter((x: any) => x.text.includes('[TFSPR-REQ:' + r.entry.requestId + ']')).length, 1, 'nothing sent again')
      const rec = history.query({ requestId: r.entry.requestId })[0]
      assert.equal(rec.botId, BOT_B); assert.equal(rec.routeSource, 'manual')
    } finally { w2.done() }
  } finally { w.done(); rmSync(root, { recursive: true, force: true }) }
})

test('v0.8.0 shared history: one PR, several Bots, kept apart; filters; legacy records; another Bot never counts for this one', async () => {
  const w = rig()
  try {
    await w.call('bot.select', { botId: BOT_A })
    await w.call('bot.link', { botId: BOT_B, reviewType: 'security' })
    const a = await w.send(K(42), BOT_A); await w.finish(a.entry.requestId)
    const ask = await w.send(K(42), BOT_B, { manual: true })
    assert.equal(ask.state, 'confirm'); assert.deepEqual(ask.choices.map((c: any) => c.basis), ['none'], 'another review type: a new review only')
    const b = await w.send(K(42), BOT_B, { manual: true, basis: 'none' }); await w.finish(b.entry.requestId)
    const recs = w.history.query({ prUrl: rowOf(42, P1, R11).web })
    assert.equal(recs.length, 2)
    const ra = recs.find((r: any) => r.botId === BOT_A), rb = recs.find((r: any) => r.botId === BOT_B)
    assert.equal(ra.scopeType, 'comprehensive'); assert.equal(rb.scopeType, 'security'); assert.equal(rb.routeSource, 'manual'); assert.equal(rb.agent, 'codex'); assert.equal(rb.dispatchMode, 'direct')
    assert.equal(rb.reviewKind, 'initial'); assert.equal(rb.basisRequestId ?? null, null)
    // The same result reported twice is one record (request ID).
    assert.equal(w.history.query({ requestId: b.entry.requestId }).length, 1)
    // Detail: every Bot by default, with facets; filters by Bot, type and round keep the order numbers.
    const all = await w.call('reviewHistory.detail', { key: K(42) })
    assert.equal(all.total, 2); assert.deepEqual(all.facets.bots.map((f: any) => f.key).sort(), [BOT_A, BOT_B].sort())
    const sec = await w.call('reviewHistory.detail', { key: K(42), filter: { type: 'security' } })
    assert.equal(sec.items.length, 1); assert.equal(sec.items[0].botId, BOT_B); assert.equal(sec.items[0].ordinal, 2); assert.equal(sec.items[0].scopeLabel, '資安審核')
    assert.equal((await w.call('reviewHistory.detail', { key: K(42), filter: { bot: BOT_A } })).items[0].ordinal, 1)
    assert.equal((await w.call('reviewHistory.detail', { key: K(42), filter: { round: 'rereview' } })).items.length, 0)
    // The list digest of the PR's default Bot (A) never shows Bot B's later result as A's.
    const dg = (await w.call('reviewHistory.digests', { keys: [K(42)] }))[K(42)]
    assert.equal(dg.botId, BOT_B, 'the last sent Bot'); assert.equal(dg.expected.botId, BOT_A); assert.equal(dg.expected.reviewed, true)
    assert.equal(dg.others.length, 1); assert.equal(dg.others[0].botId, BOT_A); assert.equal(dg.others[0].scopeType, 'comprehensive')
    // A Bot chosen in the list (A, not the last sent): its own last request and its own result, never B's.
    const own = (await w.call('dispatch.botStatus', { items: [{ key: K(42), botId: BOT_A }, { key: K(42), botId: 'not-a-bot' }] }))[K(42)]
    assert.equal(own.botId, BOT_A); assert.equal(own.requestId, a.entry.requestId); assert.equal(own.task, 'completed')
    const da = (await w.call('reviewHistory.digests', { keys: [K(42)], bots: { [K(42)]: BOT_A } }))[K(42)]
    assert.equal(da.botId, BOT_A); assert.equal(da.current.requestId, a.entry.requestId); assert.equal(da.current.conclusion, w.history.query({ requestId: a.entry.requestId })[0].verdict)
    assert.equal(da.others[0].botId, BOT_B)
    assert.deepEqual(await w.call('dispatch.botStatus', { items: [{ key: K(43), botId: BOT_A }] }), {}, 'no request of that Bot: none')
    // B again: its own last review is the basis (never A's), and the brief says so.
    const again = await w.send(K(42), BOT_B, { manual: true, confirm: true })
    const t = await w.api.engine.get(again.entry.requestId)
    assert.equal(t.basis.requestId, b.entry.requestId); assert.equal(t.basis.botId, BOT_B)
  } finally { w.cleanup() }
})

test('v0.8.0 history views: legacy records show as such; another commit is not current; different review types never override each other', () => {
  const url = rowOf(42, P1, R11).web, latest = { sourceSha: SRC, targetSha: TGT }
  const rec = (o: any) => ({ prUrl: url, botState: 'completed', resultSchemaVersion: 2, verdict: 'changes', issues: [{ severity: 'high', title: 'x' }], reviewedSourceSha: SRC, reviewedTargetSha: TGT, ...o })
  const records = [
    rec({ requestId: G(1001), botId: '', botName: '', sentAt: '2026-12-01T00:00:00Z' }),                                                  // legacy relay record without a Bot
    rec({ requestId: G(1002), botId: BOT_A, botName: 'PR 審核', sentAt: '2026-12-02T00:00:00Z', reviewedSourceSha: 'c'.repeat(40) }),     // an older commit
    rec({ requestId: G(1003), botId: BOT_B, botName: '資安', comm: 2, scopeType: 'security', scopeLabel: '資安審核', reviewKind: 'initial', sentAt: '2026-12-03T00:00:00Z', verdict: 'passed', issues: [] }),
  ]
  const tl = reviewTimeline(records, latest, { prUrl: url })
  const legacy: any = tl.items.find((i: any) => i.requestId === G(1001))
  assert.equal(legacy.botKnown, false); assert.equal(legacy.legacy, true); assert.equal(legacy.scopeType, null)
  assert.deepEqual(tl.facets.bots.map((b: any) => b.label).sort(), ['PR 審核', '未知 Bot', '資安'].sort())
  assert.equal(tl.facets.types.find((t: any) => t.key === 'legacy')!.label, '未分類（舊版歷程）')
  assert.equal(tl.items.find((i: any) => i.requestId === G(1002))!.versionState, 'outdated')
  assert.equal(reviewTimeline(records, latest, { prUrl: url, filter: { bot: 'unknown' } }).items.length, 1)
  assert.equal(reviewTimeline(records, latest, { prUrl: url, filter: { version: 'current' } }).items.length, 2)
  // Bot A's digest: its own (outdated) result; Bot B's pass is listed apart and never makes A current.
  const d = reviewDigest(records, latest, { botId: BOT_A, prUrl: url })
  assert.equal(d.lastValid.requestId, G(1002)); assert.equal(d.lastValid.versionState, 'outdated')
  assert.equal(d.others.find((o: any) => o.botId === BOT_B).conclusion, 'passed')
  const e = reviewDigest(records, latest, { botId: BOT_B, prUrl: url, expectedBotId: BOT_A })
  assert.equal(e.expected.reviewed, true); assert.equal(e.expected.current, false, "another Bot's pass never counts for the default Bot")
})

test('v0.8.0 brief: the review type and the basis of a re-review travel in the brief; other scopes never count as fixed', () => {
  const t: any = { requestId: G(2001), prId: 42, prUrl: rowOf(42, P1, R11).web, sha: SRC, targetSha: TGT, botId: BOT_B, botName: '資安', reviewKind: 'rereview', reviewCheck: 'none', reviewLabel: '資安審核',
    basis: { requestId: G(2000), botId: BOT_B, botName: '資安', reviewType: 'security', reviewLabel: '資安審核', sourceSha: 'c'.repeat(40), targetSha: TGT, verdict: 'changes', at: '2026-12-01T00:00:00Z' } }
  const text = reviewBrief(t)
  assert.match(text, /審核範圍分類：資安審核/); assert.match(text, /前次審核/); assert.match(text, new RegExp(G(2000)))
  assert.match(text, /其他 Bot 或其他審核範圍的結果不視為本次結論/)
  const first = reviewBrief({ ...t, reviewKind: 'initial', basis: undefined })
  assert.equal(/前次審核/.test(first), false)
})

test('v0.8.0 notifications: a sentence for the person first, the protocol line last; the v0.7.x first-line form still counts', () => {
  const id = G(3001), sha = (x: string) => createHash('sha256').update(x).digest('hex'), task = { requestId: id, prId: 42, round: 'review' }
  const brief = { kind: 'message', role: 'user', text: taskMark(id) + ' TFS PR 42 審核請求' }
  const say = (text: string) => ({ kind: 'message', role: 'assistant', text })
  const line = finalLine(id, 42).split('\n')[0]
  // New form: summary, full text, status line last (trailing blank lines allowed).
  const r = findResult([brief, say('PR #42 審核完成：需要修正（高 1）。\n\n詳細結果……\n' + line + '\n\n')] as any, task, sha)
  assert.ok(r.final); assert.equal(r.final!.status.review.issues.length, 1)
  assert.match(r.final!.text, /^PR #42 審核完成：需要修正（高 1）。\n\n詳細結果……$/)
  // Old form: unchanged, the same body (and so the same reply ID) as v0.7.x.
  const old = finalLine(id, 42), o = findResult([brief, say(old)] as any, task, sha)
  assert.equal(o.final!.replyId, 'cli-' + sha(id + '\n' + old).slice(0, 32)); assert.equal(o.final!.text, '審核完成。')
  // Anywhere else, in a code block or quoted: never a result.
  for (const text of ['摘要\n' + line + '\n之後的文字', '摘要\n```\n' + line + '\n```', '摘要\n> ' + line])
    assert.equal(findResult([brief, say(text)] as any, task, sha).final, null, text)
  assert.equal(markerLine('只有一行文字', '[TFSPR-STATUS]'), null)
  // The briefs ask for the new form.
  const t: any = { requestId: id, prId: 42, prUrl: 'https://tfs.example.com/tfs/DefaultCollection/p/_git/r/pullrequest/42', sha: SRC, targetSha: TGT, botId: BOT_B, botName: '資安長', reviewKind: 'initial', reviewCheck: 'none' }
  assert.match(reviewBrief(t), /第一行寫一句給使用者看的繁體中文摘要（會顯示在 Orca 通知/); assert.match(reviewBrief(t), /最後一行單獨放單行 \[TFSPR-STATUS\] JSON/)
  const hb = homeBrief(t, { briefFile: 'C:\\x\\brief.md', homeWorktreeId: 'folder:x', agent: 'codex' })
  assert.match(hb, /第一行給使用者看（會顯示在 Orca 通知）：已建立 PR #42 的審核 chat，交給「資安長」審核中。第二行：\[TFSPR-DELEGATED\]/)
  assert.match(hb, /第一行「PR #42 審核交辦失敗：<原因>」/)
})

test('v0.8.0 a review chat that answers with the summary first and the status line last completes and is saved', async () => {
  const w = rig()
  try {
    await w.call('bot.select', { botId: BOT_A })
    const r = await w.send(K(42), BOT_A)
    let req: any
    for (let i = 0; i < 500 && !req; i++) { req = [...w.fo.reqs.values()].find((x: any) => x.text.includes(taskMark(r.entry.requestId))); if (!req) await sleep(2) }
    w.fo.answer(req, 'PR #42 審核完成：需要修正（高 1）。\n除數為 0 時回傳錯誤值。\n' + finalLine(r.entry.requestId, 42).split('\n')[0])
    const t = await w.until(r.entry.requestId, x => ['completed', 'failed', 'needs_attention'].includes(x.task))
    assert.equal(t.task, 'completed')
    const rec = w.history.query({ requestId: r.entry.requestId })[0]
    assert.equal(rec.verdict, 'changes'); assert.equal(rec.issues.length, 1); assert.equal(rec.botState, 'completed')
    // The text for the person (shown under Bot 原始回覆) is the summary and the details, never the protocol line.
    const body = String((t.replies || [])[0]?.body || '')
    assert.match(body, /^PR #42 審核完成：需要修正（高 1）。\n除數為 0 時回傳錯誤值。$/); assert.equal(body.includes('[TFSPR-STATUS]'), false)
  } finally { w.cleanup() }
})

// ---- v0.8.0 acceptance fix: the re-review basis must be a review of the same scope, never just of the same Bot ---------
const revOf = async (w: ReturnType<typeof rig>, id: string) => (await w.call('bot.settings', { botId: id })).rev
/** Finishes a re-review (the Bot answers with the re-review round). */
const finishRereview = async (w: ReturnType<typeof rig>, id: string) => {
  let r: any
  for (let i = 0; i < 500 && !r; i++) { r = [...w.fo.reqs.values()].find((x: any) => x.text.includes('[TFSPR-REQ:' + id + ']')); if (!r) await sleep(2) }
  assert.ok(r, 'brief of ' + id); w.fo.answer(r, finalLine(id, 42, { round: 'rereview' }))
  return w.until(id, t => t.task === 'completed')
}
const retype = async (w: ReturnType<typeof rig>, id: string, reviewType: string, customType = '') => { const r = await w.call('bot.update', { botId: id, rev: await revOf(w, id), reviewType, customType }); assert.equal(r.ok, true, JSON.stringify(r)); return r }

test('v0.8.0 scope match: the type and, for 自訂, the custom name; a legacy record is never the same scope', async () => {
  const { scopeMatch } = await import('../src/bot-profiles')
  assert.equal(scopeMatch({ scopeType: 'security', scopeLabel: '資安審核' }, { reviewType: 'security', reviewLabel: '資安審核' }), 'same')
  assert.equal(scopeMatch({ scopeType: 'security', scopeLabel: '資安審核' }, { reviewType: 'logic', reviewLabel: '程式邏輯審核' }), 'different')
  assert.equal(scopeMatch({ scopeType: 'custom', scopeLabel: '前端效能' }, { reviewType: 'custom', reviewLabel: '後端效能' }), 'different', 'two custom types are not the same scope')
  assert.equal(scopeMatch({ scopeType: 'custom', scopeLabel: '前端 效能' }, { reviewType: 'custom', reviewLabel: ' 前端  效能 ' }), 'same', 'spacing only is the same name')
  assert.equal(scopeMatch({ scopeType: 'custom', scopeLabel: 'UI' }, { reviewType: 'custom', reviewLabel: 'ui' }), 'same')
  assert.equal(scopeMatch({ scopeType: 'custom', scopeLabel: null }, { reviewType: 'custom', reviewLabel: '前端' }), 'unknown')
  assert.equal(scopeMatch({ scopeType: null, scopeLabel: null }, { reviewType: 'comprehensive', reviewLabel: '綜合 PR 審核' }), 'unknown', 'legacy record')
  assert.equal(scopeMatch({ scopeType: 'comprehensive' }, { reviewType: undefined }), 'unknown')
  assert.equal(scopeMatch(null, { reviewType: 'comprehensive' }), 'unknown')
})

test('v0.8.0 re-review basis: the same Bot after its review type changed starts a new review; its earlier scope never counts', async () => {
  const w = rig()
  try {
    await w.call('bot.select', { botId: BOT_A })
    const a1 = await w.send(K(42), BOT_A); await w.finish(a1.entry.requestId)
    assert.equal((await w.api.engine.get(a1.entry.requestId)).reviewKind, 'initial')
    // The person changes Bot A from 綜合 to 資安: A's comprehensive review is not a basis for a security review.
    await retype(w, BOT_A, 'security')
    const ask = await w.send(K(42), BOT_A)
    assert.equal(ask.state, 'confirm'); assert.deepEqual(ask.choices.map((c: any) => c.basis), ['none'], 'a different scope: a new review only')
    assert.equal(ask.bot.label, '資安審核')
    assert.ok(ask.reasons.some((r: string) => /先前（綜合 PR 審核）.*目前的審核類型是「資安審核」.*範圍不同，請建立新審核/.test(r)), ask.reasons.join('\n'))
    assert.ok(!ask.reasons.some((r: string) => /相同版本/.test(r)), 'a review of another scope is not "this version was already reviewed"')
    // Neither the old request as a basis nor sending without a choice.
    const forced = await w.send(K(42), BOT_A, { basis: a1.entry.requestId })
    assert.equal(forced.error.code, 'basis_scope'); assert.match(forced.error.message, /審核範圍.*不同.*未送出/)
    assert.equal((await w.send(K(42), BOT_A, { confirm: true })).error.code, 'basis_required')
    const a2 = await w.send(K(42), BOT_A, { basis: 'none', confirm: true })
    const t2 = await w.api.engine.get(a2.entry.requestId)
    assert.equal(t2.reviewKind, 'initial'); assert.equal(t2.basis, undefined); assert.equal(t2.snapshot.reviewType, 'security')
    await w.finish(a2.entry.requestId)
    const r2 = w.history.query({ requestId: a2.entry.requestId })[0]
    assert.equal(r2.scopeType, 'security'); assert.equal(r2.reviewKind, 'initial'); assert.equal(r2.basisRequestId ?? null, null)
    // Security again: A's own security review is the basis; the comprehensive one never is.
    const a3 = await w.send(K(42), BOT_A, { confirm: true })
    const t3 = await w.api.engine.get(a3.entry.requestId)
    assert.equal(t3.basis.requestId, a2.entry.requestId); assert.equal(t3.basis.reviewLabel, '資安審核'); assert.notEqual(t3.reviewKind, 'initial')
    await finishRereview(w, a3.entry.requestId)
    // Back to 綜合: the earlier comprehensive review of A is the basis again (same Bot, same scope), not the later security ones.
    await retype(w, BOT_A, 'comprehensive')
    const a4 = await w.send(K(42), BOT_A, { confirm: true })
    const t4 = await w.api.engine.get(a4.entry.requestId)
    assert.equal(t4.basis.requestId, a1.entry.requestId); assert.equal(t4.basis.reviewType, 'comprehensive')
  } finally { w.cleanup() }
})

test('v0.8.0 re-review basis: two Bots of different 自訂 types never continue each other; the same custom name may', async () => {
  const w = rig()
  try {
    await w.call('bot.select', { botId: BOT_A })
    await retype(w, BOT_A, 'custom', '前端效能')
    await w.call('bot.link', { botId: BOT_B, reviewType: 'custom', customType: '後端效能' })
    const a = await w.send(K(42), BOT_A); await w.finish(a.entry.requestId)
    assert.equal(w.history.query({ requestId: a.entry.requestId })[0].scopeLabel, '前端效能')
    const ask = await w.send(K(42), BOT_B, { manual: true })
    assert.equal(ask.state, 'confirm'); assert.deepEqual(ask.choices.map((c: any) => c.basis), ['none'], 'both 自訂, different names: a new review only')
    assert.ok(ask.reasons.some((r: string) => /Bot「.*」（前端效能）.*本次改由 ?Bot「.*」（後端效能）.*範圍不同/.test(r)), ask.reasons.join('\n'))
    assert.equal((await w.send(K(42), BOT_B, { manual: true, basis: a.entry.requestId })).error.code, 'basis_scope')
    // B renamed to the same custom name (spacing aside): continuing A's review is offered, and chosen it is a re-review.
    await retype(w, BOT_B, 'custom', ' 前端效能 ')
    const same = await w.send(K(42), BOT_B, { manual: true })
    assert.deepEqual(same.choices.map((c: any) => c.basis), [a.entry.requestId, 'none'])
    const b = await w.send(K(42), BOT_B, { manual: true, basis: a.entry.requestId, confirm: true })
    const t = await w.api.engine.get(b.entry.requestId)
    assert.equal(t.reviewKind, 'rereview'); assert.equal(t.basis.requestId, a.entry.requestId); assert.equal(t.basis.reviewLabel, '前端效能')
  } finally { w.cleanup() }
})

test('v0.8.0 re-review basis: a legacy record without a scope is never claimed to be the same scope', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tfspr-mb-'))
  const real = createReviewHistory(join(root, 'history')), legacyIds = new Set<string>()
  // The legacy record: one written before v0.8.0 (no scope stored).
  const history = new Proxy(real, { get: (o: any, k) => k === 'query' ? (q: any) => o.query(q).map((r: any) => legacyIds.has(r.requestId) ? { ...r, scopeType: null, scopeLabel: null } : r) : typeof o[k] === 'function' ? o[k].bind(o) : o[k] })
  const w = rig({ history, root })
  try {
    await w.call('bot.select', { botId: BOT_A })
    const old = await w.send(K(42), BOT_A); await w.finish(old.entry.requestId); legacyIds.add(old.entry.requestId)
    const ask = await w.send(K(42), BOT_A)
    assert.equal(ask.state, 'confirm')
    assert.deepEqual(ask.choices.map((c: any) => [c.basis, !!c.primary]), [['none', true], [old.entry.requestId, false]], 'a new review is recommended; continuing is the person\'s call')
    assert.ok(ask.reasons.some((r: string) => /舊版歷程沒有記錄審核範圍，無法確認/.test(r)), ask.reasons.join('\n'))
    assert.ok(!ask.reasons.some((r: string) => /審核範圍相同/.test(r)), 'never says the scope is the same')
    assert.ok(!ask.reasons.some((r: string) => /相同版本/.test(r)))
    assert.equal((await w.send(K(42), BOT_A, { confirm: true })).error.code, 'basis_required', 'nothing is decided silently')
    const n = await w.send(K(42), BOT_A, { basis: 'none', confirm: true })
    assert.equal((await w.api.engine.get(n.entry.requestId)).reviewKind, 'initial')
    await w.finish(n.entry.requestId)
    // Another Bot with only a legacy record of A: same rule (never claimed the same scope).
    await w.call('bot.link', { botId: BOT_B, reviewType: 'comprehensive' })
    legacyIds.add(n.entry.requestId)
    const b = await w.send(K(42), BOT_B, { manual: true })
    assert.deepEqual(b.choices.map((c: any) => c.basis), ['none', n.entry.requestId])
    assert.ok(b.reasons.some((r: string) => /舊版歷程，未記錄審核範圍/.test(r)), b.reasons.join('\n'))
    // The person confirms the scope is the same: a re-review of that record, its missing scope stays unlabelled.
    const c = await w.send(K(42), BOT_B, { manual: true, basis: n.entry.requestId, confirm: true })
    const t = await w.api.engine.get(c.entry.requestId)
    assert.equal(t.reviewKind, 'rereview'); assert.equal(t.basis.requestId, n.entry.requestId); assert.equal(t.basis.reviewLabel, '')
    assert.ok(!/前次審核：[^\n]*（/.test(reviewBrief({ ...t })), 'the brief names no scope for it')
  } finally { w.done(); rmSync(root, { recursive: true, force: true }) }
})

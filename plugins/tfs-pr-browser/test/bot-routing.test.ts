// v0.7.1 Bot routing (global / project / repository default Bot). Fictional IDs and names only; no Orca, no TFS.
import { assert, test } from 'orca/testing'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BotRoutingStore, resolveRoute as workerRoute, routingOf, ROUTING_KEY, ROUTING_LIMITS } from '../src/bot-routing'
import { resolveRoute as panelRoute, routeInfo } from '../src/ui-helpers.js'
import { registerBotDispatch } from '../src/bot-dispatch'
import { createReviewHistory } from '../src/review-history'
import { fakeOrca, finalLine } from './fake-orca'
import { DataCenter } from '../src/data-center'
import { setBase } from '../src/core'
import { removeTemp } from './temp-dir'

const BASE = 'https://tfs.example.com/tfs/DefaultCollection'
const G = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const P1 = G(1), P2 = G(2), R11 = G(11), R12 = G(12), R21 = G(21)
const GLOBAL = G(500), SEC = G(501), PERF = G(502)
const memory = () => { const m = new Map<string, any>(); return { m, get: async (k: string) => m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : null, set: async (k: string, v: any) => { m.set(k, JSON.parse(JSON.stringify(v))) } } }

test('v0.7.1 routing: repository > project > global; unset levels inherit; worker and panel resolve the same way', () => {
  const r = routingOf({ projects: { [P1]: SEC }, repos: { [R12]: { projectId: P1, botId: PERF }, [R21]: { projectId: P2, botId: SEC } } })
  const cases: [string, string, string, string, string][] = [
    [P1, R11, GLOBAL, SEC, 'project'],   // repository without its own Bot → its project
    [P1, R12, GLOBAL, PERF, 'repo'],     // repository's own Bot wins over the project
    [P2, R21, GLOBAL, SEC, 'repo'],      // repository Bot under a project that inherits
    [P2, G(22), GLOBAL, GLOBAL, 'global'], // nothing set → global default
    [P2, G(22), '', '', 'none'],         // no global default either
  ]
  for (const [p, repo, g, bot, source] of cases) {
    const w = workerRoute(r, p, repo, g), ui = panelRoute(r, p, repo, g)
    assert.equal(w.botId, bot, p + '/' + repo); assert.equal(w.source, source)
    assert.deepEqual({ botId: ui.botId, source: ui.source }, { botId: w.botId, source: w.source }, 'panel and worker agree for ' + p + '/' + repo)
  }
  // IDs are compared case-insensitively; names never take part.
  assert.equal(workerRoute(r, P1.toUpperCase(), R12.toUpperCase(), GLOBAL).botId, PERF)
  // Malformed entries are dropped, never guessed.
  assert.deepEqual(routingOf({ projects: { 'DEMO-001': SEC, [P1]: 'PR 審核' }, repos: { [R11]: { botId: SEC } } }), { projects: {}, repos: {} })
})

test('v0.7.1 routing store: set, restore inheritance, per collection, survives a restart; refuses to write over unreadable settings', async () => {
  const s = memory(), changed: string[] = []
  const store = new BotRoutingStore(s, scope => changed.push(scope))
  await store.set(BASE, { level: 'project', projectId: P1, botId: SEC })
  await store.set(BASE, { level: 'repo', projectId: P1, repoId: R12, botId: PERF.toUpperCase() })
  assert.deepEqual(store.dto(BASE).projects, { [P1]: SEC }); assert.deepEqual(store.dto(BASE).repos, { [R12]: { projectId: P1, botId: PERF } })
  assert.equal(changed.length, 2)
  // Changing the project's Bot moves every repository that inherits it, never the one with its own Bot.
  await store.set(BASE, { level: 'project', projectId: P1, botId: GLOBAL })
  assert.equal(store.route(BASE, P1, R11, GLOBAL).botId, GLOBAL); assert.equal(store.route(BASE, P1, R12, GLOBAL).botId, PERF)
  // Changing the global default moves everything that inherits it.
  await store.set(BASE, { level: 'project', projectId: P1, botId: null })
  assert.equal(store.route(BASE, P1, R11, SEC).botId, SEC); assert.equal(store.route(BASE, P1, R11, SEC).source, 'global')
  assert.equal(store.route(BASE, P1, R12, SEC).botId, PERF, 'a repository with its own Bot is not affected by upper levels')
  // Restoring inheritance of the repository.
  await store.set(BASE, { level: 'repo', projectId: P1, repoId: R12, botId: '' })
  assert.deepEqual(store.route(BASE, P1, R12, SEC), { botId: SEC, source: 'global', projectBotId: '', repoBotId: '' })
  await store.set(BASE, { level: 'repo', projectId: P1, repoId: R12, botId: PERF })
  // Another collection has its own choices.
  assert.equal(store.route('https://tfs.example.com/tfs/Other', P1, R12, GLOBAL).source, 'global')
  // Restart: a new store reads the same document.
  const again = new BotRoutingStore(s); await again.load()
  assert.equal(again.route(BASE, P1, R12, GLOBAL).botId, PERF)
  assert.equal(s.m.get(ROUTING_KEY).version, 1)
  // Invalid input is refused; nothing written.
  const before = JSON.stringify(s.m.get(ROUTING_KEY))
  for (const bad of [{ level: 'x', projectId: P1 }, { level: 'project', projectId: 'DEMO-001', botId: SEC }, { level: 'repo', projectId: P1, repoId: 'web', botId: SEC }, { level: 'project', projectId: P1, botId: 'PR 審核' }])
    await assert.rejects(store.set(BASE, bad as any))
  assert.equal(JSON.stringify(s.m.get(ROUTING_KEY)), before)
  // Settings that cannot be read are never replaced by an empty set.
  const broken = new BotRoutingStore({ get: async () => { throw new Error('EACCES') }, set: async () => { throw new Error('must not write') } })
  await broken.load(); assert.equal(broken.ready, false); assert.match(broken.error, /EACCES/)
  await assert.rejects(broken.set(BASE, { level: 'project', projectId: P1, botId: SEC }), /EACCES/)
})

test('v0.8.0 panel routing: renaming a Bot keeps the choice (IDs only); a level whose Bot is missing, paused or not associated is reported, never replaced', () => {
  const r = routingOf({ projects: { [P1]: SEC, [P2]: G(599) } })
  const bots = [{ id: GLOBAL, name: 'PR 審核', paused: false }, { id: SEC, name: '資安審核', paused: false }]
  const profiles = [{ botId: GLOBAL, label: '綜合 PR 審核', short: '綜合' }, { botId: SEC, label: '資安審核', short: '資安' }]
  const a = routeInfo(panelRoute(r, P1, R11, GLOBAL), bots, GLOBAL, true, profiles)
  assert.equal(a.name, '資安審核'); assert.equal(a.sourceText, '專案指定'); assert.equal(a.other, false); assert.equal(a.sendable, true)
  assert.equal(a.type, '資安審核'); assert.equal(a.short, '資安'); assert.match(a.title, /審核類型：資安審核/)
  // Named by the project but not associated (e.g. imported from another computer): not sendable, and never the global Bot.
  const unlinked = routeInfo(panelRoute(r, P1, R11, GLOBAL), bots, GLOBAL, true, profiles.slice(0, 1))
  assert.equal(unlinked.state, 'unlinked'); assert.equal(unlinked.sendable, false); assert.equal(unlinked.botId, SEC); assert.match(unlinked.reason, /專案指定的 Bot「資安審核」沒有關聯到外掛.*不會改送其他 Bot/)
  const renamed = routeInfo(panelRoute(r, P1, R11, GLOBAL), [bots[0], { id: SEC, name: '資安審核（新名稱）', paused: false }], GLOBAL, true, profiles)
  assert.equal(renamed.name, '資安審核（新名稱）'); assert.equal(renamed.botId, SEC)
  const missing = routeInfo(panelRoute(r, P2, R21, GLOBAL), bots, GLOBAL, true, profiles)
  assert.equal(missing.state, 'missing'); assert.match(missing.problem, /不存在/); assert.equal(missing.sendable, false)
  const paused = routeInfo(panelRoute(r, P1, R11, GLOBAL), [bots[0], { id: SEC, name: '資安審核', paused: true }], GLOBAL, true, profiles)
  assert.equal(paused.state, 'paused'); assert.equal(paused.sendable, false); assert.match(paused.reason, /已暫停/)
  const same = routeInfo(panelRoute(routingOf({ projects: { [P1]: GLOBAL } }), P1, R11, GLOBAL), bots, GLOBAL, true, profiles)
  assert.equal(same.sendable, true); assert.equal(same.source, 'project')
  // Inheriting the global default (every single-Bot user): sendable, exactly as before.
  const plain = routeInfo(panelRoute({ projects: {}, repos: {} }, P1, R11, GLOBAL), bots, GLOBAL, true, profiles)
  assert.deepEqual([plain.source, plain.sendable, plain.name], ['global', true, 'PR 審核'])
  // No default at any level: said so (a Bot can still be chosen for one request).
  const none = routeInfo(panelRoute({ projects: {}, repos: {} }, P1, R11, ''), bots, '', true, profiles)
  assert.equal(none.state, 'none'); assert.equal(none.sendable, false); assert.match(none.reason, /選單選擇本次要送的 Bot/)
  // Bot list not read yet: no false "missing".
  assert.equal(routeInfo(panelRoute(r, P1, R11, GLOBAL), [], GLOBAL, false).state, 'unread')
})

test('v0.7.1 data center: routing lives with the Bot choice in bots.json; an existing Bot choice stays the global default', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tfspr-routing-'))
  try {
    const storage = new Map<string, any>([['dispatchBot', GLOBAL]])
    const dc = new DataCenter({ env: { LOCALAPPDATA: join(tmp, 'Local') }, version: '0.7.1', post: () => {}, storage: { get: async k => storage.get(k) ?? null, set: async (k, v) => { storage.set(k, v) } }, settings: { get: async () => undefined } })
    await dc.init(); await dc.importLegacy()
    assert.equal(await dc.get('dispatchBot'), GLOBAL, 'the v0.5.x / v0.7.0 single Bot choice is the global default')
    const store = new BotRoutingStore(dc.storage())
    await store.set(BASE, { level: 'project', projectId: P1, botId: SEC })
    const file = JSON.parse(readFileSync(join(dc.root, 'settings', 'bots.json'), 'utf8'))
    assert.equal(file.values.dispatchBot, GLOBAL); assert.equal(file.values.routing.scopes[BASE.toLowerCase()].projects[P1], SEC)
    const restarted = new BotRoutingStore(dc.storage()); await restarted.load()
    assert.equal(restarted.route(BASE, P1, R11, GLOBAL).botId, SEC)
  } finally { removeTemp(tmp) }
})

// The worker as it is wired in worker.ts: the saved global Bot (read by the worker), the routing store, Orca's Bot list.
function dispatchRig() {
  setBase(BASE)
  const handlers = new Map<string, (input: any) => Promise<any>>(), settings = memory(), store = new Map<string, unknown>()
  const orca: any = { panels: { handle: (name: string, fn: any) => handlers.set(name, fn) }, storage: { get: async (k: string) => store.get(k) ?? null, set: async (k: string, v: unknown) => { store.set(k, JSON.parse(JSON.stringify(v))) } } }
  const web = BASE + '/' + P1 + '/_git/' + R11 + '/pullrequest/42'
  const row: any = { key: 'c|' + P1 + '|' + R11 + '|42', collection: 'c', id: 42, projectId: P1, repoId: R11, status: 'active', draft: false, web, sourceCommit: 'a'.repeat(40) }
  const queued: any[] = [], st = { bots: [{ id: GLOBAL, name: 'PR 審核', paused: false }, { id: SEC, name: '資安審核', paused: false }] as any[], settingsFail: false, routingFail: false }
  // v0.7.2: Bots, their Homes and chats come from the (fake) Orca CLI; st.bots is what `bot list` shows right now.
  const fo = fakeOrca(), root = mkdtempSync(join(tmpdir(), 'tfspr-rig-'))
  fo.homes.length = 0
  fo.homes.push({ worktreeId: 'folder:home-global', bot: 'PR 審核', botHome: true, hostId: 'local', isArchived: false }, { worktreeId: 'folder:home-sec', bot: '資安審核', botHome: true, hostId: 'local', isArchived: false })
  const cli: any = Object.assign(Object.create(null), fo.cli, { bots: async () => { fo.bots.length = 0; fo.bots.push(...st.bots.map(b => ({ agent: 'claude', ...b }))); return fo.cli.bots() } })
  const dispatcher: any = { history: createReviewHistory(join(root, 'history')), result: () => null, replies: () => [], tracking: () => null, withdraw: () => false, relayStatus: () => ({ running: false }) }
  const routingStorage = { get: async (k: string) => { if (st.routingFail) throw new Error('EIO'); return settings.get(k) }, set: settings.set }
  const routing = new BotRoutingStore(routingStorage)
  const dcSettings = { get: async (k: string) => { if (st.settingsFail) throw new Error('EIO'); return settings.get(k) }, set: settings.set }
  void settings.set('dispatchSettings.v1', { mode: 'direct', model: '', effort: '', rev: 1 })
  const api: any = registerBotDispatch(orca, { findRow: k => k === row.key ? row : undefined, fetchFresh: async () => ({ ...row }) }, {
    dispatcher, cli, settings: dcSettings, sleep: async () => { await new Promise(r => setTimeout(r, 5)) }, resultWaitMs: 500000, autoStart: false, briefDir: join(root, 'briefs'),
    taskTiming: { waitSeconds: 1, pollMs: 1, readFirstMs: 1, readMaxMs: 5, errorBaseMs: 1, errorMaxMs: 5, sendCheckMs: 1, verifyMs: 1, watchMs: 2 },
    routing, route: async (pr, globalId) => { await routing.load(true); return routing.ready ? routing.route(BASE, pr.projectId, pr.repoId, globalId) : null } })
  const enqueue = api.engine.enqueue
  api.engine.enqueue = async (t: any, o?: any) => { queued.push(t); return enqueue(t, o) }
  const send = (botId: string, extra: any = {}) => handlers.get('dispatch.send')!({ key: row.key, botId, confirm: true, ...extra })
  /** The Bot answers the brief of this task with a final result; resolves once the task is finished. */
  const finish = async (id: string) => {
    const r = [...fo.reqs.values()].find((x: any) => x.text.includes('[TFSPR-REQ:' + id + ']'))
    assert.ok(r, 'brief of ' + id); fo.answer(r!, finalLine(id, 42))
    for (let i = 0; i < 2000; i++) { const t = await api.engine.get(id); if (t && ['completed', 'failed', 'cancelled'].includes(t.task)) return t; await new Promise(res => setTimeout(res, 2)) }
    throw new Error('task did not finish')
  }
  const link = (botId: string, o: any = {}) => handlers.get('bot.link')!({ botId, ...o })
  return { handlers, settings, routing, row, queued, st, send, api, fo, finish, link, select: (id: string) => handlers.get('bot.select')!({ botId: id }) }
}

test('v0.8.0 dispatch: repository > project > global, each Bot with its own settings; an unassociated or broken level is refused, never replaced', async () => {
  const w = dispatchRig()
  await w.select(GLOBAL)
  const at = (o: any = {}) => w.api.targetNow({ projectId: P1, repoId: R11 }, o.manual)
  assert.equal((await at()).snapshot.routeSource, 'global')
  await w.routing.set(BASE, { level: 'project', projectId: P1, botId: SEC })
  // The project names a Bot that is not associated (e.g. an imported setting): refused for that level, nothing queued.
  const refused = await w.send(SEC)
  assert.equal(refused.error.code, 'bot_unlinked'); assert.match(refused.error.message, /專案指定的 Bot「資安審核」沒有關聯.*不會改送其他 Bot。未送出/)
  assert.equal((await w.send(GLOBAL)).error.code, 'bot_unlinked', 'never the global Bot instead')
  // Associated with its own type and settings: the project's Bot is used, with them.
  const linked = await w.link(SEC, { reviewType: 'security', mode: 'direct', model: 'claude-sonnet-5-5', effort: 'low' })
  assert.equal(linked.ok, true); assert.equal(linked.global, false)
  const t1 = await at()
  assert.equal(t1.snapshot.botId, SEC); assert.equal(t1.snapshot.routeSource, 'project'); assert.equal(t1.snapshot.reviewType, 'security')
  assert.equal(t1.snapshot.reviewLabel, '資安審核'); assert.equal(t1.snapshot.model, 'claude-sonnet-5-5'); assert.equal(t1.snapshot.effort, 'low')
  // The panel's Bot ID is not trusted: asking for the global Bot is refused (it is not this PR's Bot).
  assert.equal((await w.send(GLOBAL)).error.code, 'bot_changed')
  // Repository overrides project; clearing it restores the project's Bot, clearing both the global one.
  await w.routing.set(BASE, { level: 'repo', projectId: P1, repoId: R11, botId: GLOBAL })
  assert.equal((await at()).snapshot.botId, GLOBAL); assert.equal((await at()).snapshot.routeSource, 'repo'); assert.equal((await at()).snapshot.model, '')
  await w.routing.set(BASE, { level: 'repo', projectId: P1, repoId: R11, botId: null })
  assert.equal((await at()).snapshot.botId, SEC)
  // A broken level is reported as that level's problem, never skipped to the level above.
  w.st.bots = [{ id: GLOBAL, name: 'PR 審核', paused: false }, { id: SEC, name: '資安審核', paused: true }]
  const paused = await at(); assert.equal(paused.ok, false); assert.equal(paused.code, 'bot_paused'); assert.match(paused.message, /專案指定的 Bot「資安審核」已暫停/)
  w.st.bots = [{ id: GLOBAL, name: 'PR 審核', paused: false }]
  assert.equal((await at()).code, 'bot_missing')
  w.st.bots = [{ id: GLOBAL, name: 'PR 審核', paused: false }, { id: SEC, name: '資安審核', paused: false }]
  w.st.routingFail = true
  assert.equal((await w.send(SEC)).error.code, 'bot_route_unknown', 'unreadable routing: not sent')
  w.st.routingFail = false
  assert.equal(w.queued.length, 0, 'nothing was queued')
  // Sent: the task keeps the Bot, its settings revision and the level it came from.
  const sent = await w.send(SEC)
  assert.equal(sent.state, 'accepted')
  assert.equal(w.queued[0].botId, SEC); assert.equal(w.queued[0].snapshot.routeSource, 'project'); assert.equal(w.queued[0].snapshot.rev, 1)
  await w.routing.set(BASE, { level: 'project', projectId: P1, botId: null })
  await w.finish(sent.entry.requestId)
  // Inheriting the global default again; another Bot reviewed before, with another type: only a new review is offered.
  const ask = await w.send(GLOBAL)
  assert.equal(ask.error.code, 'basis_required')
  const ask2 = await w.handlers.get('dispatch.send')!({ key: w.row.key, botId: GLOBAL })
  assert.equal(ask2.state, 'confirm'); assert.deepEqual(ask2.choices.map((c: any) => c.basis), ['none']); assert.match(ask2.reasons.join(), /審核範圍不同/)
  assert.equal((await w.send(GLOBAL, { basis: sent.entry.requestId })).error.code, 'basis_scope')
  const fresh = await w.send(GLOBAL, { basis: 'none' })
  assert.equal(fresh.state, 'accepted'); assert.equal(w.queued[1].botId, GLOBAL); assert.equal(w.queued[1].reviewKind, 'initial'); assert.equal(w.queued[1].snapshot.routeSource, 'global')
})

test('v0.8.0 dispatch: the worker reads the global Bot itself; stale panel, wrong ID, unset, missing, paused or unreadable settings send nothing', async () => {
  const w = dispatchRig()
  const code = async (id: string) => (await w.send(id)).error?.code
  // Nothing saved and no Bot named 「PR 審核」: no default Bot at any level.
  w.st.bots = [{ id: SEC, name: '資安審核', paused: false }]
  assert.equal(await code(SEC), 'bot_unset')
  assert.match((await w.send(SEC)).error.message, /沒有預設審核 Bot.*手動選擇 Bot.*未送出/)
  // Once the associated Bots exist (v0.8.0), nothing is ever found by its name.
  w.st.bots = [{ id: GLOBAL, name: 'PR 審核', paused: false }, { id: SEC, name: '資安審核', paused: false }]
  assert.equal(await code(GLOBAL), 'bot_unset')
  await w.select(GLOBAL)
  const first = await w.send(GLOBAL)
  assert.equal(first.state, 'accepted'); assert.equal(w.queued.length, 1)
  // The panel still shows the old Bot after the global default changed elsewhere (another window, an import).
  await w.select(SEC)
  const stale = await w.send(GLOBAL)
  assert.equal(stale.error.code, 'bot_changed'); assert.match(stale.error.message, /已變更為「資安審核」.*未送出/)
  // A wrong or malformed Bot ID from the panel.
  assert.equal(await code(G(777)), 'bot_changed'); assert.equal(await code('not-a-guid'), 'bot_unset'); assert.equal(await code(''), 'bot_unset')
  // The saved global Bot was deleted or paused: refused, never sent to 「PR 審核」 instead.
  w.st.bots = [{ id: GLOBAL, name: 'PR 審核', paused: false }]
  assert.equal(await code(SEC), 'bot_missing'); assert.equal(await code(GLOBAL), 'bot_missing')
  w.st.bots = [{ id: GLOBAL, name: 'PR 審核', paused: false }, { id: SEC, name: '資安審核', paused: true }]
  assert.equal(await code(SEC), 'bot_paused')
  // The saved choice cannot be read (data center unavailable) or is malformed.
  w.st.bots = [{ id: GLOBAL, name: 'PR 審核', paused: false }, { id: SEC, name: '資安審核', paused: false }]
  w.st.settingsFail = true; assert.equal(await code(SEC), 'target_unknown'); w.st.settingsFail = false
  await w.settings.set('dispatchBot', 'PR 審核'); assert.equal(await code(GLOBAL), 'bot_global_invalid')
  assert.equal(w.queued.length, 1, 'no refused send reached the queue')
  // bot.list reports the same global Bot (or the reason) the worker uses.
  await w.select(SEC); w.st.bots = [{ id: GLOBAL, name: 'PR 審核', paused: false }]
  const list = await w.handlers.get('bot.list')!({})
  assert.equal(list.selected, ''); assert.match(list.issue, /已不存在/)
  assert.deepEqual(list.profiles.map((p: any) => [p.botId, p.global, p.listed]), [[SEC, true, false], [GLOBAL, false, true]])
  // Back to normal; the PR's first review is still running on 「PR 審核」, so the global Bot waits for it.
  w.st.bots = [{ id: GLOBAL, name: 'PR 審核', paused: false }, { id: SEC, name: '資安審核', paused: false }]
  const busy = await w.send(SEC)
  assert.equal(busy.state, 'busy'); assert.equal(busy.error.code, 'pr_busy')
  await w.finish(first.entry.requestId)
  assert.equal((await w.send(SEC, { basis: 'none' })).state, 'accepted')
  assert.deepEqual(w.queued.map(q => q.botId), [GLOBAL, SEC])
})

test('v0.8.0 migration: the v0.7.x 「PR 審核」 default and routed Bots become associated once, keeping the dispatch settings', async () => {
  const w = dispatchRig()
  await w.settings.set('dispatchSettings.v1', { mode: 'home', model: '', effort: '', rev: 4 })
  await w.routing.set(BASE, { level: 'repo', projectId: P1, repoId: R12, botId: SEC })
  const list = await w.handlers.get('bot.list')!({})
  assert.equal(list.selected, GLOBAL)
  assert.equal(await w.settings.get('dispatchBot'), GLOBAL, 'the implicit default is written explicitly')
  const doc = await w.settings.get('botProfiles.v1')
  assert.deepEqual(Object.keys(doc.bots).sort(), [GLOBAL, SEC])
  assert.equal(doc.bots[GLOBAL].mode, 'home'); assert.equal(doc.bots[GLOBAL].origin, 'migrated'); assert.equal(doc.bots[SEC].mode, 'home'); assert.equal(doc.bots[SEC].reviewType, 'comprehensive')
  // Done once: renaming the Bot later changes nothing (the ID is the identity).
  w.st.bots = [{ id: GLOBAL, name: '改名後', paused: false }, { id: SEC, name: '資安審核', paused: false }]
  const again = await w.handlers.get('bot.list')!({})
  assert.equal(again.selected, GLOBAL); assert.equal(again.profiles.find((p: any) => p.botId === GLOBAL).currentName, '改名後')
})

test('v0.7.1 routing limits: a new collection or entry beyond a limit is refused with a reason; nothing is truncated or lost, also after a restart', async () => {
  const mem = memory()
  // 20 collections saved: a 21st is refused, the 20 stay, and changing or clearing an existing one still works.
  const scopes = Object.fromEntries(Array.from({ length: ROUTING_LIMITS.scopes }, (_, i) => ['https://tfs.example.com/tfs/c' + i, { projects: { [P1]: SEC }, repos: {} }]))
  mem.m.set(ROUTING_KEY, { version: 1, scopes })
  const s = new BotRoutingStore(mem)
  await assert.rejects(s.set(BASE, { level: 'project', projectId: P1, botId: SEC }), /已達上限（最多 20 個 Collection），未儲存。既有設定未變更/)
  assert.equal(Object.keys(mem.m.get(ROUTING_KEY).scopes).length, 20)
  await s.set('https://tfs.example.com/tfs/c3', { level: 'project', projectId: P1, botId: PERF })
  await s.set('https://tfs.example.com/tfs/c4', { level: 'project', projectId: P1, botId: null })
  const restarted = new BotRoutingStore(mem); await restarted.load()
  assert.equal(restarted.route('https://tfs.example.com/tfs/c3', P1, R11, GLOBAL).botId, PERF)
  assert.equal(restarted.route('https://tfs.example.com/tfs/c4', P1, R11, GLOBAL).source, 'global')
  assert.equal(restarted.route('https://tfs.example.com/tfs/c19', P1, R11, GLOBAL).botId, SEC)
  assert.equal(restarted.dto(BASE).warning, '')
  // Per collection: the project limit refuses a new project, not a change of an existing one.
  const full = memory(), projects = Object.fromEntries(Array.from({ length: ROUTING_LIMITS.projects }, (_, i) => [G(10000 + i), SEC]))
  full.m.set(ROUTING_KEY, { version: 1, scopes: { [BASE.toLowerCase()]: { projects, repos: {} } } })
  const f = new BotRoutingStore(full)
  await assert.rejects(f.set(BASE, { level: 'project', projectId: P1, botId: SEC }), /每個 Collection 最多 2000 個專案指定/)
  await f.set(BASE, { level: 'project', projectId: G(10000), botId: PERF })
  assert.equal(Object.keys(full.m.get(ROUTING_KEY).scopes[BASE.toLowerCase()].projects).length, ROUTING_LIMITS.projects)
})

test('v0.7.1 routing over the limits or with unknown entries: read completely, still resolves, warned; a write changes only its own entry', async () => {
  const mem = memory()
  const scopes: Record<string, any> = Object.fromEntries(Array.from({ length: ROUTING_LIMITS.scopes + 3 }, (_, i) => ['https://tfs.example.com/tfs/c' + i, { projects: { [P1]: SEC }, repos: {} }]))
  scopes['https://tfs.example.com/tfs/c22'].projects['DEMO-001'] = 'kept as written'
  scopes['https://tfs.example.com/tfs/c22'].note = 'written by another tool'
  mem.m.set(ROUTING_KEY, { version: 1, scopes, extra: { keep: true } })
  const original = JSON.parse(JSON.stringify(mem.m.get(ROUTING_KEY)))
  const s = new BotRoutingStore(mem); await s.load()
  assert.equal(s.route('https://tfs.example.com/tfs/c22', P1, R11, GLOBAL).botId, SEC, 'the 23rd collection is not dropped')
  assert.match(s.dto(BASE).warning, /Collection 數（23）超過上限 20 個.*全部保留並照常生效.*無法再新增/)
  assert.deepEqual(s.dto(BASE).counts, { scopes: 23, projects: 1, repos: 0 })
  await assert.rejects(s.set(BASE, { level: 'project', projectId: P1, botId: SEC }), /已達上限/)
  assert.deepEqual(mem.m.get(ROUTING_KEY), original, 'a refused write leaves the stored document as it was')
  // Clearing one choice of an over-limit document: only that entry changes; malformed entries and other fields stay.
  await s.set('https://tfs.example.com/tfs/c22', { level: 'project', projectId: P1, botId: null })
  const after = mem.m.get(ROUTING_KEY), expected = JSON.parse(JSON.stringify(original))
  delete expected.scopes['https://tfs.example.com/tfs/c22'].projects[P1]
  assert.deepEqual(after, expected)
  const reread = new BotRoutingStore(mem); await reread.load()
  assert.equal(reread.route('https://tfs.example.com/tfs/c0', P1, R11, GLOBAL).botId, SEC)
  assert.equal(reread.route('https://tfs.example.com/tfs/c22', P1, R11, GLOBAL).source, 'global')
})

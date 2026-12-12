// v0.7.1 Bot routing (global / project / repository default Bot). Fictional IDs and names only; no Orca, no TFS.
import { assert, test } from 'orca/testing'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BotRoutingStore, resolveRoute as workerRoute, routingOf, ROUTING_KEY, ROUTING_LIMITS } from '../src/bot-routing'
import { resolveRoute as panelRoute, routeInfo } from '../src/ui-helpers.js'
import { registerBotDispatch } from '../src/bot-dispatch'
import { createReviewHistory } from '../src/review-history'
import { fakeOrca } from './fake-orca'
import { DataCenter } from '../src/data-center'
import { setBase } from '../src/core'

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

test('v0.7.1 routing: renaming a Bot keeps the choice (IDs only); missing, paused and other Bots are reported, never sent to', () => {
  const r = routingOf({ projects: { [P1]: SEC, [P2]: G(599) } })
  const bots = [{ id: GLOBAL, name: 'PR 審核', paused: false }, { id: SEC, name: '資安審核', paused: false }]
  const a = routeInfo(panelRoute(r, P1, R11, GLOBAL), bots, GLOBAL)
  assert.equal(a.name, '資安審核'); assert.equal(a.sourceText, '專案指定'); assert.equal(a.other, true); assert.equal(a.sendable, false)
  assert.match(a.reason, /尚未支援派送/)
  const renamed = routeInfo(panelRoute(r, P1, R11, GLOBAL), [bots[0], { id: SEC, name: '資安審核（新名稱）', paused: false }], GLOBAL)
  assert.equal(renamed.name, '資安審核（新名稱）'); assert.equal(renamed.botId, SEC)
  const missing = routeInfo(panelRoute(r, P2, R21, GLOBAL), bots, GLOBAL)
  assert.equal(missing.state, 'missing'); assert.match(missing.problem, /不存在/); assert.equal(missing.sendable, false)
  const paused = routeInfo(panelRoute(r, P1, R11, GLOBAL), [bots[0], { id: SEC, name: '資安審核', paused: true }], GLOBAL)
  assert.equal(paused.state, 'paused'); assert.equal(paused.sendable, false)
  // The project names the same Bot as the global default: sendable (it is the Bot the relay sends to).
  const same = routeInfo(panelRoute(routingOf({ projects: { [P1]: GLOBAL } }), P1, R11, GLOBAL), bots, GLOBAL)
  assert.equal(same.other, false); assert.equal(same.sendable, true); assert.equal(same.source, 'project')
  // Inheriting the global default (every single-Bot user): sendable, exactly as before.
  const plain = routeInfo(panelRoute({ projects: {}, repos: {} }, P1, R11, GLOBAL), bots, GLOBAL)
  assert.deepEqual([plain.source, plain.sendable, plain.name], ['global', true, 'PR 審核'])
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
  } finally { rmSync(tmp, { recursive: true, force: true }) }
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
    route: async (pr, globalId) => { await routing.load(true); return routing.ready ? routing.route(BASE, pr.projectId, pr.repoId, globalId) : null } })
  const enqueue = api.engine.enqueue
  api.engine.enqueue = async (t: any) => { queued.push(t); return enqueue(t) }
  const send = (botId: string) => handlers.get('dispatch.send')!({ key: row.key, botId, confirm: true })
  return { handlers, settings, routing, row, queued, st, send, select: (id: string) => handlers.get('bot.select')!({ botId: id }) }
}

test('v0.7.1 dispatch: a PR whose project or repository names another Bot is refused by the worker, nothing is queued', async () => {
  const w = dispatchRig()
  await w.select(GLOBAL)
  await w.routing.set(BASE, { level: 'project', projectId: P1, botId: SEC })
  const refused = await w.send(GLOBAL)
  assert.equal(refused.state, 'error'); assert.equal(refused.error.code, 'bot_route_unsupported'); assert.match(refused.error.message, /專案指定由另一個 Bot/)
  await w.routing.set(BASE, { level: 'repo', projectId: P1, repoId: R11, botId: SEC })
  assert.match((await w.send(GLOBAL)).error.message, /存放庫指定/)
  // The panel's Bot ID is not trusted: asking for the routed Bot itself is refused too (it is not the global default).
  assert.equal((await w.send(SEC)).error.code, 'bot_changed')
  w.st.routingFail = true
  assert.equal((await w.send(GLOBAL)).error.code, 'bot_route_unknown', 'unreadable routing: not sent')
  w.st.routingFail = false
  assert.equal(w.queued.length, 0, 'nothing reached the relay')
  // Inheriting the global default, or a repository naming the global Bot itself: sent as before.
  await w.routing.set(BASE, { level: 'repo', projectId: P1, repoId: R11, botId: GLOBAL })
  assert.equal((await w.send(GLOBAL)).state, 'accepted')
  await w.routing.set(BASE, { level: 'repo', projectId: P1, repoId: R11, botId: null }); await w.routing.set(BASE, { level: 'project', projectId: P1, botId: null })
  assert.equal((await w.send(GLOBAL)).state, 'accepted')
  assert.equal(w.queued.length, 2); assert.equal(w.queued[0].botId, GLOBAL)
})

test('v0.7.1 dispatch: the worker reads the global Bot itself; stale panel, wrong ID, changed, unset, missing, paused or unreadable settings send nothing', async () => {
  const w = dispatchRig()
  const code = async (id: string) => (await w.send(id)).error?.code
  // Nothing saved and no Bot named 「PR 審核」: no global default.
  w.st.bots = [{ id: SEC, name: '資安審核', paused: false }]
  assert.equal(await code(SEC), 'bot_unset')
  assert.match((await w.send(SEC)).error.message, /尚未設定全域預設 Bot.*未送出/)
  // Nothing saved but the long-standing default name exists: unchanged single-Bot behaviour.
  w.st.bots = [{ id: GLOBAL, name: 'PR 審核', paused: false }, { id: SEC, name: '資安審核', paused: false }]
  assert.equal((await w.send(GLOBAL)).state, 'accepted'); assert.equal(w.queued.length, 1)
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
  w.st.settingsFail = true; assert.equal(await code(SEC), 'bot_global_unknown'); w.st.settingsFail = false
  await w.settings.set('dispatchBot', 'PR 審核'); assert.equal(await code(GLOBAL), 'bot_global_invalid')
  assert.equal(w.queued.length, 1, 'no refused send reached the queue')
  // bot.list reports the same global Bot (or the reason) the worker uses.
  await w.select(SEC); w.st.bots = [{ id: GLOBAL, name: 'PR 審核', paused: false }]
  const list = await w.handlers.get('bot.list')!({})
  assert.equal(list.selected, ''); assert.match(list.issue, /已不存在/)
  // Back to normal: the same send and a confirmed re-review both go to the global Bot.
  w.st.bots = [{ id: GLOBAL, name: 'PR 審核', paused: false }, { id: SEC, name: '資安審核', paused: false }]
  assert.equal((await w.send(SEC)).state, 'accepted'); assert.equal((await w.send(SEC)).state, 'accepted')
  assert.deepEqual(w.queued.map(q => q.botId), [GLOBAL, SEC, SEC]); assert.equal(w.queued[2].reviewKind, 'repeat')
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

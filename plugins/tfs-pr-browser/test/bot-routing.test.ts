// v0.7.1 Bot routing (global / project / repository default Bot). Fictional IDs and names only; no Orca, no TFS.
import { assert, test } from 'orca/testing'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BotRoutingStore, resolveRoute as workerRoute, routingOf, ROUTING_KEY } from '../src/bot-routing'
import { resolveRoute as panelRoute, routeInfo } from '../src/ui-helpers.js'
import { registerBotDispatch } from '../src/bot-dispatch'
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

test('v0.7.1 dispatch: a PR whose project or repository names another Bot is refused by the worker, nothing is queued', async () => {
  setBase(BASE)
  const handlers = new Map<string, (input: any) => Promise<any>>(), store = new Map<string, unknown>()
  const orca: any = { panels: { handle: (name: string, fn: any) => handlers.set(name, fn) }, storage: { get: async (k: string) => store.get(k) ?? null, set: async (k: string, v: unknown) => { store.set(k, JSON.parse(JSON.stringify(v))) } } }
  const web = BASE + '/' + P1 + '/_git/' + R11 + '/pullrequest/42'
  const row: any = { key: 'c|' + P1 + '|' + R11 + '|42', collection: 'c', id: 42, projectId: P1, repoId: R11, status: 'active', draft: false, web, sourceCommit: 'a'.repeat(40) }
  const queued: any[] = []
  const dispatcher: any = {
    bots: async () => [{ id: GLOBAL, name: 'PR 審核', paused: false }],
    orcaSupport: async () => ({ ok: true, tested: true }),
    resolveBot: async (id: string) => { if (id !== GLOBAL) throw new Error('missing'); return { id: GLOBAL, name: 'PR 審核', paused: false } },
    chats: async () => [], ensureRelay: async () => 'term_x',
    enqueue: (r: any) => { queued.push(r) }, result: () => ({ state: 'accepted', messageId: 'm' }), replies: () => [], tracking: () => null, withdraw: () => false, relayStatus: () => ({ running: true }),
  }
  let route: any = { botId: SEC, source: 'project' }
  registerBotDispatch(orca, { findRow: k => k === row.key ? row : undefined, fetchFresh: async () => ({ ...row }) }, { dispatcher, sleep: async () => {}, resultWaitMs: 100, route: async () => route })
  const send = (input: any) => handlers.get('dispatch.send')!(input)
  const refused = await send({ key: row.key, botId: GLOBAL, confirm: true })
  assert.equal(refused.state, 'error'); assert.equal(refused.error.code, 'bot_route_unsupported'); assert.match(refused.error.message, /專案指定由另一個 Bot/)
  route = { botId: SEC, source: 'repo' }
  assert.match((await send({ key: row.key, botId: GLOBAL, confirm: true })).error.message, /存放庫指定/)
  route = null
  assert.equal((await send({ key: row.key, botId: GLOBAL, confirm: true })).error.code, 'bot_route_unknown', 'unreadable settings: not sent')
  assert.equal(queued.length, 0, 'nothing reached the relay')
  // Inheriting the global default, or a project naming the global Bot itself: sent as before.
  route = { botId: '', source: 'none' }
  assert.equal((await send({ key: row.key, botId: GLOBAL, confirm: true })).state, 'accepted')
  route = { botId: GLOBAL, source: 'project' }
  assert.equal((await send({ key: row.key, botId: GLOBAL, confirm: true })).state, 'accepted')
  assert.equal(queued.length, 2); assert.equal(queued[0].botId, GLOBAL)
})

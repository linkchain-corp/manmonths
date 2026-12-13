// v0.5.3: project aliases and the custom order of projects and repositories (worker side).
import { assert, test } from 'orca/testing'
import { setBase, normalize, queryOf, setAliasLookup } from '../src/core'
import { buildPage, pageOptionsOf } from '../src/view'
import { SyncEngine } from '../src/sync'
import { LayoutStore, LAYOUT_KEY, layoutOf, layoutView, reorderVisible, appendMissing, aliasOf, orderOf, emptyLayout, type Layout } from '../src/layout'
import { fakeTfs, g } from './testkit'

const BASE = 'https://tfs.example.com/tfs/DefaultCollection', OTHER = 'https://tfs.example.com/tfs/OtherCollection'
const [A, B, C, D] = [g(1), g(2), g(3), g(4)]
const name = (id: string) => ({ [A]: 'A', [B]: 'B', [C]: 'C', [D]: 'D' } as Record<string, string>)[id] ?? id.slice(-2)

// ---- Complete order versus the items shown ---------------------------------------------------------------------------
test('v0.5.3 reorder: only the places of the shown items are refilled (CDBA, show C,A, reorder to A,C → ADBC)', () => {
  const full = [C, D, B, A]
  const next = reorderVisible(full, [A, C])
  assert.deepEqual(next.map(name), ['A', 'D', 'B', 'C'])
  assert.deepEqual(full.map(name), ['C', 'D', 'B', 'A'], 'the input is never changed')
  // B and D come back where they were: the list shows A, D, B, C.
  const v = layoutView({ ...emptyLayout(), projects: next })
  assert.deepEqual([B, A, C, D].sort((x, y) => v.projectRank(x)! - v.projectRank(y)!).map(name), ['A', 'D', 'B', 'C'])
  // Items the order does not hold yet go to its end first; nothing hidden is removed.
  assert.deepEqual(reorderVisible([C, D], [g(9), C]).map(name), ['09', 'D', 'C'])
  assert.deepEqual(appendMissing([C, D], [D, g(9), A]).map(name), ['C', 'D', '09', 'A'])
  assert.equal(appendMissing([C, D], [C]).length, 2)
})
test('v0.5.3 stored layout: order kept exactly as written (never sorted), invalid ids and empty aliases dropped', () => {
  const l = layoutOf({ projects: [D, 'x', C.toUpperCase(), D, A], repos: { [A]: [g(12), g(11), g(12)], bad: [g(11)], [B]: [] }, aliases: { [A]: '  電商\n平台  ', [B]: '   ', nope: 'x' } })
  assert.deepEqual(l.projects, [D, C, A], 'first occurrence kept, lower case, original order (no GUID sort)')
  assert.deepEqual(l.repos, { [A]: [g(12), g(11)] })
  assert.deepEqual(l.aliases, { [A]: '電商 平台' })
  assert.equal(aliasOf('x'.repeat(100)).length, 60)
  assert.deepEqual(orderOf([B, A]), [B, A])
})

// ---- Group order in the list ---------------------------------------------------------------------------------------
type Row = { id: number; p: string; r: string; created: string; activity?: string }
const day = (d: number) => new Date(Date.UTC(2026, 10, d)).toISOString()
function page(list: Row[], opts: any, layout?: Layout) {
  setBase(BASE)
  const prs = list.map(x => normalize({ repository: { id: x.r, name: 'repo' + x.r.slice(-2), project: { id: x.p } }, pullRequestId: x.id, status: 'active', createdBy: { id: g(101), displayName: 'A' }, title: 'T' + x.id, creationDate: x.created }, { id: x.p, name: name(x.p), description: name(x.p) }, 'c', 0))
  const act = new Map(list.map((x, i) => [prs[i].key, x.activity]))
  return buildPage(prs, queryOf({ status: 'all' }), '', [], pageOptionsOf({ sort: 'created', desc: true, pageSize: 25, ...opts }), k => act.get(k) ? { at: act.get(k)!, source: 'comment-published', kind: '', fresh: true } : undefined, () => false, layout ? layoutView(layout) : undefined)
}
const heads = (p: any) => p.items.filter((i: any) => i.type === 'group').map((i: any) => i.group.label)
const ids = (p: any) => p.items.filter((i: any) => i.type === 'row').map((i: any) => i.row.id)
const ROWS: Row[] = [
  { id: 1, p: A, r: g(11), created: day(1) }, { id: 2, p: A, r: g(12), created: day(2) }, { id: 3, p: A, r: g(13), created: day(3) },
  { id: 4, p: B, r: g(21), created: day(4) }, { id: 5, p: B, r: g(22), created: day(5) },
  { id: 6, p: C, r: g(31), created: day(6) }, { id: 7, p: D, r: g(41), created: day(7) },
]
test('v0.5.3 custom order: project → repository and project-only share one project order; the mixed list ignores it', () => {
  const l: Layout = { aliases: {}, projects: [C, D, B, A], repos: {} }
  assert.deepEqual(heads(page(ROWS, { groupMode: 'tree' }, l)).filter((h: string) => !h.startsWith('repo')), ['C', 'D', 'B', 'A'])
  assert.deepEqual(heads(page(ROWS, { groupMode: 'project' }, l)), ['C', 'D', 'B', 'A'])
  assert.deepEqual(ids(page(ROWS, { groupMode: 'none' }, l)), [7, 6, 5, 4, 3, 2, 1], 'mixed list: global PR sort only')
  assert.deepEqual(heads(page(ROWS, { groupMode: 'none' }, l)), [])
  // Without a custom order: favourites first, then name (unchanged default).
  assert.deepEqual(heads(page(ROWS, { groupMode: 'project', pinned: [D] })), ['D', 'A', 'B', 'C'])
  // With a custom order, favourites no longer move groups.
  assert.deepEqual(heads(page(ROWS, { groupMode: 'project', pinned: [A] }, l)), ['C', 'D', 'B', 'A'])
})
test('v0.5.3 custom order: repositories move only inside their project; other projects keep their default order', () => {
  const l: Layout = { aliases: {}, projects: [], repos: { [A]: [g(13), g(11), g(12)] } }
  const tree = heads(page(ROWS, { groupMode: 'tree' }, l))
  assert.deepEqual(tree, ['A', 'repo13', 'repo11', 'repo12', 'B', 'repo21', 'repo22', 'C', 'repo31', 'D', 'repo41'])
  // Project mode: the PR sort spans the project's repositories (repository order does not apply).
  assert.deepEqual(ids(page(ROWS, { groupMode: 'project' }, l)).slice(0, 3), [3, 2, 1])
})
test('v0.5.3 custom order: the PR sort (creation, last activity) never moves a group; sorting happens before paging', () => {
  const l: Layout = { aliases: {}, projects: [B, A, C, D], repos: { [A]: [g(12), g(11), g(13)] } }
  const rows: Row[] = ROWS.map(r => ({ ...r, activity: r.created }))
  const before = heads(page(rows, { groupMode: 'tree', sort: 'updated' }, l))
  rows[0].activity = day(30) // the oldest PR of A, repo11 gets a new comment
  rows.push({ id: 8, p: C, r: g(31), created: day(29) }) // and a new PR in C
  for (const sort of ['updated', 'created', 'title']) assert.deepEqual(heads(page(rows, { groupMode: 'tree', sort }, l)), before, sort)
  assert.deepEqual(before, ['B', 'repo21', 'repo22', 'A', 'repo12', 'repo11', 'repo13', 'C', 'repo31', 'D', 'repo41'])
  // Inside a repository the PRs follow the sort: the new comment puts PR 1 first in repo11 only.
  assert.deepEqual(ids(page(rows, { groupMode: 'project', sort: 'updated' }, l)).slice(0, 5), [5, 4, 1, 3, 2])
  // Paging: groups in the custom order across pages (B 20 PRs, A 20, C 1, D 1; 25 per page).
  const many: Row[] = [...Array.from({ length: 20 }, (_, i) => ({ id: 100 + i, p: A, r: g(11), created: day(1) })), ...Array.from({ length: 20 }, (_, i) => ({ id: 200 + i, p: B, r: g(21), created: day(2) })), { id: 300, p: C, r: g(31), created: day(9) }, { id: 400, p: D, r: g(41), created: day(9) }]
  const pages = [0, 1].map(n => page(many, { groupMode: 'project', page: n }, l))
  assert.deepEqual(pages.map(heads), [['B', 'A'], ['A', 'C', 'D']])
  assert.deepEqual(pages.map(p => p.pageCount), [25, 17])
  assert.equal(ids(pages[0])[0], 219)
})
test('v0.5.3 custom order: a project or repository the order does not hold yet comes last; present ids cover every page', () => {
  const l: Layout = { aliases: {}, projects: [D, C], repos: { [A]: [g(12)] } }
  const p = page(ROWS, { groupMode: 'tree', pageSize: 2 }, l)
  assert.deepEqual(page(ROWS, { groupMode: 'project' }, l).items.filter((i: any) => i.type === 'group').map((i: any) => i.group.label), ['D', 'C', 'A', 'B'])
  assert.deepEqual(heads(page(ROWS, { groupMode: 'tree' }, l)).slice(4, 8), ['A', 'repo12', 'repo11', 'repo13'])
  assert.deepEqual(p.present.projects.slice().sort(), [A, B, C, D].sort())
  assert.equal(p.present.repos.length, 7)
})

// ---- Aliases ---------------------------------------------------------------------------------------------------------
test('v0.5.3 alias: search finds a PR by the alias and by the TFS name; the PR, its keys and TFS calls keep the TFS name', async () => {
  setBase(BASE)
  const tfs = fakeTfs(BASE)
  tfs.add({ id: 1, project: g(1) }); tfs.add({ id: 2, project: g(2), repo: g(21) })
  const aliases: Record<string, string> = { [g(1)]: '電商平台' }
  setAliasLookup(id => aliases[id] || '')
  try {
    const engine = new SyncEngine({ get: tfs.get })
    const ask = async (text: string) => { engine.query('p', { requestId: text, query: { scope: 'all', status: 'all', text }, page: {} }); await engine.wait('p'); return engine.page('p', { page: { groupMode: 'none' } }) }
    const byAlias = await ask('電商')
    assert.deepEqual(byAlias.page.items.map((i: any) => i.row.id), [1])
    assert.equal(byAlias.page.items[0].type === 'row' && byAlias.page.items[0].row.project, 'DEMO-001', 'rows carry the TFS name; the panel shows the alias')
    assert.deepEqual((await ask('DEMO-001')).page.items.map((i: any) => i.row.id), [1])
    assert.deepEqual((await ask('DEMO-002')).page.items.map((i: any) => i.row.id), [2])
    assert.ok(tfs.calls.every(c => !c.path.includes('電商') && !Object.values(c.params).some(v => v.includes('電商'))), 'the alias never reaches TFS')
  } finally { setAliasLookup(() => '') }
})

// ---- Storage ---------------------------------------------------------------------------------------------------------
function memoryStorage(init: Record<string, any> = {}) {
  const data = new Map<string, any>(Object.entries(init)), writes: any[] = []
  const state = { failGet: false, failSet: false, delay: 0 }
  return {
    data, writes, state,
    get: async (k: string) => { if (state.failGet) throw new Error('storage unavailable'); return data.has(k) ? JSON.parse(JSON.stringify(data.get(k))) : null },
    set: async (k: string, v: any) => { if (state.delay) await new Promise(r => setTimeout(r, state.delay)); if (state.failSet) throw new Error('disk full'); writes.push(v); data.set(k, JSON.parse(JSON.stringify(v))) },
  }
}
test('v0.5.3 layout store: survives a restart, keeps each collection apart, reset keeps aliases', async () => {
  const storage = memoryStorage(), changes: string[] = []
  const store = new LayoutStore(storage, s => changes.push(s))
  await store.load()
  await store.setAlias(BASE, A, '電商')
  await store.move(BASE, 'project', '', [A, C], [D, C, B, A]) // first custom order starts from the default order D,C,B,A
  assert.deepEqual(store.get(BASE).projects.map(name), ['D', 'A', 'B', 'C'])
  await store.move(BASE, 'repo', A, [g(12), g(11)], [g(11), g(12), g(13)])
  await store.setAlias(OTHER, A, '另一個')
  // A new worker (plugin reload, Orca restart) reads the same document.
  const again = new LayoutStore(storage); await again.load()
  assert.deepEqual(again.dto(BASE).aliases, { [A]: '電商' })
  assert.deepEqual(again.get(BASE.toUpperCase() + '/').projects, store.get(BASE).projects, 'collection URL case and trailing slash do not matter')
  assert.deepEqual(again.get(BASE).repos, { [A]: [g(12), g(11), g(13)] })
  assert.deepEqual(again.dto(OTHER).aliases, { [A]: '另一個' })
  assert.deepEqual(again.get(OTHER).projects, [], 'another collection is not affected')
  const reset = await again.resetOrder(BASE)
  assert.deepEqual([reset.projects, reset.repos, reset.aliases, reset.custom], [[], {}, { [A]: '電商' }, false])
  await again.setAlias(BASE, A, '')
  assert.deepEqual(again.get(BASE).aliases, {}, 'clearing an alias shows the TFS name again')
  assert.ok(changes.length >= 4)
  assert.equal(storage.data.get(LAYOUT_KEY).version, 1)
})
test('v0.5.3 layout store: new projects and repositories join a custom order at the end; none is removed when TFS omits it', async () => {
  const storage = memoryStorage(), store = new LayoutStore(storage); await store.load()
  assert.equal(await store.appendKnown(BASE, [A, B], null), null, 'no custom order yet: nothing stored')
  await store.move(BASE, 'project', '', [B, A], [A, B])
  await store.move(BASE, 'repo', A, [g(12), g(11)], [g(11), g(12)])
  await store.appendKnown(BASE, [A, C, B], [{ projectId: A, id: g(13) }, { projectId: B, id: g(21) }])
  assert.deepEqual(store.get(BASE).projects.map(name), ['B', 'A', 'C'])
  assert.deepEqual(store.get(BASE).repos, { [A]: [g(12), g(11), g(13)] }, 'a project without a custom repository order stays default')
  // TFS no longer lists B (deleted, no access, or a failed read): B keeps its place.
  await store.appendKnown(BASE, [A, C], [])
  assert.deepEqual(store.get(BASE).projects.map(name), ['B', 'A', 'C'])
})
test('v0.5.3 layout store: an unreadable or failing storage never replaces stored aliases and orders', async () => {
  const storage = memoryStorage({ [LAYOUT_KEY]: { version: 1, scopes: { [BASE.toLowerCase()]: { aliases: { [A]: '電商' }, projects: [C, A], repos: {} } } } })
  storage.state.failGet = true
  const store = new LayoutStore(storage); await store.load()
  assert.equal(store.ready, false)
  await assert.rejects(store.setAlias(BASE, B, 'x'))
  await assert.rejects(store.move(BASE, 'project', '', [A, C], []))
  assert.equal(storage.writes.length, 0, 'nothing written while the stored layout is unknown')
  storage.state.failGet = false
  await store.setAlias(BASE, B, '會員')
  assert.deepEqual(store.get(BASE), { aliases: { [A]: '電商', [B]: '會員' }, projects: [C, A], repos: {} })
  storage.state.failSet = true
  await assert.rejects(store.move(BASE, 'project', '', [A, C], []))
  assert.deepEqual(store.get(BASE).projects, [C, A], 'a failed write keeps the last saved order in memory too')
})
test('v0.5.3 layout store: moves arriving together (two panels, a drag during a live update) are applied one after another', async () => {
  const storage = memoryStorage(), store = new LayoutStore(storage); await store.load()
  storage.state.delay = 5
  await Promise.all([store.move(BASE, 'project', '', [B, A], [A, B, C, D]), store.move(BASE, 'project', '', [D, C], []), store.setAlias(BASE, A, '甲')])
  assert.deepEqual(store.get(BASE).projects.map(name), ['B', 'A', 'D', 'C'])
  assert.deepEqual(store.get(BASE).aliases, { [A]: '甲' })
  assert.deepEqual(storage.data.get(LAYOUT_KEY).scopes[BASE.toLowerCase()].projects.map(name), ['B', 'A', 'D', 'C'])
})
test('v0.5.3 engine: the custom order applies to its pages and new projects listed by TFS join the order', async () => {
  setBase(BASE)
  const tfs = fakeTfs(BASE)
  tfs.projects.push({ id: g(3), name: 'DEMO-003', description: '範例三' }); tfs.repos[g(3)] = [{ id: g(31), name: 'svc' }]
  tfs.add({ id: 1, project: g(1) }); tfs.add({ id: 2, project: g(2), repo: g(21) }); tfs.add({ id: 3, project: g(3), repo: g(31) })
  const storage = memoryStorage(), store = new LayoutStore(storage); await store.load()
  await store.move(BASE, 'project', '', [g(2), g(1)], [g(1), g(2)])
  const engine = new SyncEngine({ get: tfs.get, layout: () => store.view(BASE), listed: (p, r) => { void store.appendKnown(BASE, p ? p.map(x => x.id) : null, r ? r.map(x => ({ projectId: x.projectId, id: x.id })) : null) } })
  engine.query('p', { requestId: '1', query: { scope: 'all', status: 'all' }, page: {} }); await engine.wait('p')
  const labels = (r: any) => r.page.items.filter((i: any) => i.type === 'group' && i.group.level === 'project').map((i: any) => i.group.label)
  assert.deepEqual(labels(engine.page('p', { page: { groupMode: 'project' } })), ['DEMO-002', 'DEMO-001', 'DEMO-003'])
  await engine.projectList(true); await new Promise(r => setTimeout(r, 0))
  assert.deepEqual(store.get(BASE).projects, [g(2), g(1), g(3)], 'DEMO-003 joined at the end')
})

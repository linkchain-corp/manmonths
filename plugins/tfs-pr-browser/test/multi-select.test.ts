// v0.5.1 multi-choice search: query normalization, TFS call planning, merged reads, partial failures and cache keys.
import { assert, test } from 'orca/testing'
import { setBase, queryOf, rangeKey, statusesOf, inServerScope, MAX_CHOICES, defaultQuery } from '../src/core'
import { SyncEngine, planReads, FANOUT } from '../src/sync'
import { fakeTfs, g } from './testkit'

const BASE = 'https://tfs.example.com/tfs/DefaultCollection'
function setup() {
  setBase(BASE)
  const tfs = fakeTfs(BASE), posts: { event: string; payload: any; panel?: string }[] = []
  // A third project with five repositories (project-level grouping of many chosen repositories).
  tfs.projects.push({ id: g(3), name: 'DEMO-003', description: '範例三' })
  tfs.repos[g(3)] = [31, 32, 33, 34, 35].map(n => ({ id: g(n), name: 'r' + n }))
  const engine = new SyncEngine({ get: tfs.get, post: (event, payload, panel) => posts.push({ event, payload, panel }) })
  const q = (panel: string, query: any, page: any = {}, force = false): any => engine.query(panel, { requestId: String(Math.random()), query: { scope: 'all', ...query }, page, force })
  const run = async (panel: string, query: any, page: any = { groupMode: 'none', pageSize: 100 }): Promise<{ first: any; done: any }> => { const first = q(panel, query, page); await engine.wait(panel); return { first, done: engine.page(panel, { page }) } }
  const ids = (r: any) => r.page.items.filter((i: any) => i.type === 'row').map((i: any) => i.row.id).sort((a: number, b: number) => a - b)
  // One TFS list call = its first page (a list is read until an empty page).
  const prCalls = (from = 0) => tfs.calls.slice(from).filter(c => /pullrequests$/.test(c.path) && c.params.$skip === '0')
  return { tfs, engine, posts, q, run, ids, prCalls }
}
const P = (n: number) => ({ id: g(n), name: 'DEMO-00' + n, description: '' })

test('v0.5.1 query sets: deduplicated, sorted, order-independent keys; every status equals no status filter', () => {
  const a = queryOf({ projects: [g(2), g(1), g(2).toUpperCase()], repos: [g(21), g(11)], creators: [g(102), g(101)], statuses: ['completed', 'active', 'active'] })
  const b = queryOf({ projects: [g(1), g(2)], repos: [g(11), g(21), g(11)], creators: [g(101), g(102)], statuses: ['active', 'completed'] })
  assert.deepEqual(a.projects, [g(1), g(2)]); assert.deepEqual(a.repos, [g(11), g(21)]); assert.deepEqual(a.creators, [g(101), g(102)])
  assert.deepEqual(a.statuses, ['active', 'completed'])
  assert.equal(rangeKey(a), rangeKey(b), 'A then B equals B then A')
  assert.notEqual(rangeKey(a), rangeKey(queryOf({ ...b, statuses: ['active'] })), 'a different status set is a different key')
  assert.notEqual(rangeKey(queryOf({ projects: [g(1)] })), rangeKey(queryOf({ repos: [g(1)] })), 'same id in another field is another key')
  // Every status, `all` and an empty list all mean "no status filter"; nothing given keeps the active default.
  for (const v of [['active', 'completed', 'abandoned'], ['all'], ['abandoned', 'all'], []]) assert.deepEqual(statusesOf(v, undefined), [])
  assert.deepEqual(queryOf({}).statuses, ['active']); assert.deepEqual(queryOf(null).statuses, ['active'])
  assert.notEqual(rangeKey(queryOf({ statuses: [] })), rangeKey(queryOf({})))
  assert.throws(() => queryOf({ statuses: ['merged'] })); assert.throws(() => queryOf({ projects: ['PJ2018060'] }), /專案/)
  assert.throws(() => queryOf({ creators: Array.from({ length: MAX_CHOICES + 1 }, (_, i) => g(1000 + i)) }), /最多/)
  assert.equal(defaultQuery.statuses.length, 1)
})

test('v0.5.1 legacy single-choice queries are read as one-item sets', () => {
  const q = queryOf({ project: g(1).toUpperCase(), repo: g(11), creator: g(101), status: 'completed' })
  assert.deepEqual([q.projects, q.repos, q.creators, q.statuses], [[g(1)], [g(11)], [g(101)], ['completed']])
  assert.deepEqual(queryOf({ status: 'all', project: '', repo: '', creator: '' }), { text: '', projects: [], repos: [], creators: [], statuses: [], scope: 'all' })
  assert.throws(() => queryOf({ repo: g(11) }), /必須同時指定專案/)
  // The new API allows repositories of any project without naming the project.
  assert.deepEqual(queryOf({ repos: [g(21), g(11)] }).repos, [g(11), g(21)])
})

test('v0.5.1 OR inside a field, AND between fields', () => {
  const pr: any = { projectId: g(1), repoId: g(11), status: 'completed', creator: { id: g(101) } }
  const q = (x: any) => inServerScope(pr, queryOf({ statuses: [], ...x }))
  assert.equal(q({ projects: [g(2), g(1)] }), true); assert.equal(q({ projects: [g(2)] }), false)
  assert.equal(q({ repos: [g(21), g(11)] }), true); assert.equal(q({ statuses: ['active', 'completed'] }), true); assert.equal(q({ statuses: ['active', 'abandoned'] }), false)
  assert.equal(q({ creators: [g(102), g(101)] }), true)
  assert.equal(q({ projects: [g(1), g(2)], repos: [g(11)], statuses: ['completed'], creators: [g(101), g(103)] }), true)
  assert.equal(q({ projects: [g(1), g(2)], repos: [g(21)] }), false, 'a chosen repository of another project excludes this one')
  assert.equal(q({ projects: [g(1)], creators: [g(102)] }), false)
})

test('v0.5.1 call plan: one call per target and status; creators per value only within the per-target limit', () => {
  const projects = [P(1), P(2), P(3)], repos = [{ id: g(11), name: 'web', projectId: g(1) }, { id: g(12), name: 'api', projectId: g(1) }, { id: g(21), name: 'web', projectId: g(2) }, ...[31, 32, 33, 34, 35].map(n => ({ id: g(n), name: 'r' + n, projectId: g(3) }))]
  const plan = (x: any) => planReads(queryOf(x), projects, repos)
  let p = plan({ projects: [g(1), g(3)] })
  assert.deepEqual(p.targets.map(t => t.key), ['p:' + g(1), 'p:' + g(3)]); assert.deepEqual(p.statuses, ['active']); assert.deepEqual(p.creators, [''])
  p = plan({ repos: [g(11), g(21)], statuses: ['active', 'completed'] })
  assert.deepEqual(p.targets.map(t => t.key), ['r:' + g(11), 'r:' + g(21)]); assert.deepEqual(p.statuses, ['active', 'completed'])
  // Five chosen repositories of one project: one project-level call, filtered locally.
  p = plan({ repos: [31, 32, 33, 34, 35].map(g) })
  assert.deepEqual(p.targets.map(t => t.key), ['p:' + g(3)])
  p = plan({ repos: [31, 32, 33, 34].map(g) }); assert.equal(p.targets.length, FANOUT.reposPerProject)
  // Creators: per creator only while statuses × creators stays within the limit; otherwise no creator filter (local).
  assert.deepEqual(plan({ creators: [g(101), g(102)], statuses: ['active', 'completed'] }).creators, [g(101), g(102)])
  assert.deepEqual(plan({ creators: [g(101), g(102), g(103)], statuses: ['active', 'completed'] }).creators, [''])
  assert.deepEqual(plan({ creators: [101, 102, 103, 104, 105].map(g) }).creators, [''])
  assert.deepEqual(plan({ statuses: [] }).statuses, ['all'])
  for (const x of [{ creators: [101, 102, 103, 104].map(g) }, { creators: [g(101), g(102)], statuses: ['active', 'abandoned'] }, { creators: [101, 102, 103, 104, 105, 106].map(g), statuses: ['active', 'completed'] }]) {
    const r = plan(x); assert.ok(r.statuses.length * r.creators.length <= FANOUT.readsPerTarget, JSON.stringify(x))
  }
  // AND: a repository outside the chosen projects is not read; an unknown id is reported, never read as "no PRs".
  assert.deepEqual(plan({ projects: [g(1)], repos: [g(11), g(21)] }).targets.map(t => t.key), ['r:' + g(11)])
  const missing = plan({ repos: [g(11), g(99)] })
  assert.deepEqual(missing.targets.map(t => t.key), ['r:' + g(11)]); assert.deepEqual(missing.errors.map(e => e.key), ['r:' + g(99)])
  assert.deepEqual(plan({ projects: [g(1), g(98)] }).errors.map(e => e.key), ['p:' + g(98)])
})

test('v0.5.1 several projects: only those projects are read and merged; stats, sort and paging run on the whole result', async () => {
  const t = setup()
  for (let i = 1; i <= 30; i++) t.tfs.add({ id: i, project: [g(1), g(2), g(3)][i % 3], repo: [g(11), g(21), g(31)][i % 3], creator: i % 2 ? g(101) : g(102), reviewers: i % 5 ? [] : [{ id: g(101), vote: 0 }] })
  const r = await t.run('p', { projects: [g(3), g(1)] }, { groupMode: 'none', pageSize: 25, sort: 'id', desc: true })
  const calls = t.prCalls()
  assert.deepEqual(calls.map(c => c.path.split('/')[1]).sort(), [g(1), g(3)])
  const want = t.tfs.prs.filter(p => p.project !== g(2))
  assert.equal(r.done.page.total, want.length); assert.equal(r.done.stats.all, want.length)
  assert.equal(r.done.stats.mine, want.filter(p => p.creator === g(101)).length)
  assert.equal(r.done.stats.review, want.filter(p => p.reviewers?.length).length)
  assert.equal(r.done.page.pages, 1); assert.equal(r.done.page.items.filter((i: any) => i.type === 'row').length, want.length)
  const order = r.done.page.items.filter((i: any) => i.type === 'row').map((i: any) => i.row.id)
  assert.deepEqual(order, [...order].sort((a: number, b: number) => b - a))
  // Tree grouping keeps both projects and their repositories.
  const tree = t.engine.page('p', { page: { groupMode: 'tree', pageSize: 100 } })
  assert.deepEqual(tree.page.items.filter((i: any) => i.type === 'group' && i.group.level === 'project').map((i: any) => i.group.label), ['DEMO-001', 'DEMO-003'])
  // Role tabs keep the multi-choice range.
  const mine = await t.run('p', { projects: [g(1), g(3)], scope: 'mine' })
  assert.equal(mine.done.page.total, r.done.stats.mine)
})

test('v0.5.1 repositories of different projects, several statuses and creators: one call per repository and status, no duplicates', async () => {
  const t = setup()
  let id = 0
  for (const [project, repo] of [[g(1), g(11)], [g(1), g(12)], [g(2), g(21)]]) for (const status of ['active', 'completed', 'abandoned'] as const) for (const creator of [g(101), g(102), g(103)]) t.tfs.add({ id: ++id, project, repo, status, creator })
  const before = t.tfs.calls.length
  const r = await t.run('p', { repos: [g(21), g(11)], statuses: ['completed', 'active'], creators: [g(102), g(101)] })
  const calls = t.prCalls(before)
  assert.equal(calls.length, 2 * 2 * 2, 'repositories × statuses × creators within the limit')
  assert.equal(calls.every(c => /\/repositories\//.test(c.path) && ['active', 'completed'].includes(c.params['searchCriteria.status']) && [g(101), g(102)].includes(c.params['searchCriteria.creatorId'])), true)
  const want = t.tfs.prs.filter(p => [g(11), g(21)].includes(p.repo) && p.status !== 'abandoned' && p.creator !== g(103)).map(p => p.id).sort((a, b) => a - b)
  assert.deepEqual(t.ids(r.done), want); assert.equal(r.done.stats.all, want.length)
  // Three creators with two statuses: no creator filter at TFS (2 calls per repository), the same result locally.
  const n = t.tfs.calls.length
  const wide = await t.run('p', { repos: [g(21), g(11)], statuses: ['completed', 'active'], creators: [g(102), g(101), g(103)] })
  const wideCalls = t.prCalls(n)
  assert.equal(wideCalls.length, 4); assert.equal(wideCalls.every(c => !c.params['searchCriteria.creatorId']), true)
  assert.deepEqual(t.ids(wide.done), t.tfs.prs.filter(p => [g(11), g(21)].includes(p.repo) && p.status !== 'abandoned').map(p => p.id).sort((a, b) => a - b))
  assert.equal(t.engine.diagnostics().lastPlan!.creators, 'local')
  // All four fields together.
  const all4 = await t.run('p', { projects: [g(1), g(2)], repos: [g(12), g(21)], statuses: ['abandoned'], creators: [g(103)] })
  assert.deepEqual(t.ids(all4.done), t.tfs.prs.filter(p => [g(12), g(21)].includes(p.repo) && p.status === 'abandoned' && p.creator === g(103)).map(p => p.id).sort((a, b) => a - b))
})

test('v0.5.1 single choices keep the v0.5.0 calls: one project-level call with the status and creator filters', async () => {
  const t = setup(); t.tfs.add({ id: 1 })
  const before = t.tfs.calls.length
  await t.run('p', { projects: [g(1)], statuses: ['completed'], creators: [g(102)] })
  const calls = t.prCalls(before)
  assert.equal(calls.length, 1); assert.equal(calls[0].path, '/' + g(1) + '/_apis/git/pullrequests')
  assert.equal(calls[0].params['searchCriteria.status'], 'completed'); assert.equal(calls[0].params['searchCriteria.creatorId'], g(102))
  // One repository of one project: the repository call, and the repository list of that project only.
  const n = t.tfs.calls.length
  await t.run('p', { projects: [g(1)], repos: [g(12)] })
  assert.deepEqual(t.tfs.calls.slice(n).map(c => c.path), ['/' + g(1) + '/_apis/git/repositories', '/' + g(1) + '/_apis/git/repositories/' + g(12) + '/pullrequests'])
})

test('v0.5.1 one failed project keeps the other projects fresh and its own cached rows (stale, never pruned)', async () => {
  const t = setup()
  t.tfs.add({ id: 1, project: g(1), repo: g(11) }); t.tfs.add({ id: 2, project: g(2), repo: g(21) })
  await t.run('p', { projects: [g(1), g(2)] })
  t.tfs.add({ id: 3, project: g(1), repo: g(12) })
  t.tfs.state.fail.add(g(2))
  const r = await t.run('p', { projects: [g(2), g(1)] })
  assert.equal(r.done.state, 'partial'); assert.equal(r.done.errors.length, 1); assert.equal(r.done.errors[0].project, 'DEMO-002')
  assert.deepEqual(t.ids(r.done), [1, 2, 3])
  const stale = r.done.page.items.filter((i: any) => i.type === 'row' && i.row.stale).map((i: any) => i.row.id)
  assert.deepEqual(stale, [2])
  // The failed project's PR stays in the cache for the next search.
  t.tfs.state.fail.clear(); t.tfs.state.delayMs = 20
  const again = t.q('q', { projects: [g(2)] }); assert.equal(again.page.total, 1)
  await t.engine.wait('q')
})

test('v0.5.1 a failed repository among several, a timeout and an unknown repository id are reported per target', async () => {
  const t = setup()
  t.tfs.add({ id: 1, project: g(1), repo: g(11) }); t.tfs.add({ id: 2, project: g(2), repo: g(21) })
  // Repository g(21) times out (as client.ts reports a timeout); g(99) does not exist.
  const engine = new SyncEngine({ get: async (path, params, signal, priority) => { if (path.startsWith('/' + g(2) + '/') && /pullrequests$/.test(path)) throw new Error('TFS 逾時（30 秒）'); return t.tfs.get(path, params, signal, priority) } })
  engine.query('p', { requestId: '1', query: { repos: [g(11), g(21), g(99)] }, page: {} })
  await engine.wait('p')
  const r = engine.page('p', { page: { groupMode: 'none' } })
  assert.equal(r.state, 'partial')
  assert.deepEqual(r.errors.map((e: any) => e.message).sort(), ['TFS 逾時（30 秒）', '所選存放庫不在目前可存取清單'])
  assert.deepEqual(r.page.items.filter((i: any) => i.type === 'row').map((i: any) => i.row.id), [1])
  // Every chosen target invalid: an error that names the problem, not an empty "no PRs" list.
  engine.query('p', { requestId: '2', query: { projects: [g(98)] }, page: {} }); await engine.wait('p')
  const bad = engine.page('p', {})
  assert.equal(bad.state, 'error'); assert.match(bad.error, /所選專案不在目前可存取清單/)
})

test('v0.5.1 the same choice in another order shares one TFS read; the cache answers first, then the live read replaces it', async () => {
  const t = setup()
  t.tfs.add({ id: 1, project: g(1), repo: g(11) }); t.tfs.add({ id: 2, project: g(2), repo: g(21), status: 'completed' })
  t.tfs.state.delayMs = 15
  await t.engine.context(); await t.engine.projectList()
  const before = t.tfs.calls.length
  t.q('a', { projects: [g(1), g(2)], statuses: ['active', 'completed'] })
  t.q('b', { projects: [g(2), g(1)], statuses: ['completed', 'active'] })
  await Promise.all([t.engine.wait('a'), t.engine.wait('b')])
  assert.equal(t.prCalls(before).length, 4, 'one shared read: 2 projects × 2 statuses')
  assert.equal(t.engine.page('a', {}).page.total, 2); assert.equal(t.engine.page('b', {}).page.total, 2)
  // SWR: a narrower choice answers from what is held, then reads TFS again.
  t.tfs.add({ id: 3, project: g(1), repo: g(12) })
  const first = t.q('a', { projects: [g(1)], statuses: ['active'] })
  assert.equal(first.page.total, 1); assert.equal(first.state, 'loading')
  await t.engine.wait('a')
  assert.equal(t.engine.page('a', {}).page.total, 2)
})

test('v0.5.1 rapid changes: an older multi-choice read never replaces a newer one; a released list cancels its read', async () => {
  const t = setup()
  t.tfs.add({ id: 1, project: g(1), repo: g(11) }); t.tfs.add({ id: 2, project: g(2), repo: g(21) })
  await t.engine.context(); await t.engine.projectList()
  t.tfs.state.delayFor = path => path.startsWith('/' + g(1) + '/') ? 40 : 1
  const old = t.q('p', { projects: [g(1), g(2)] })
  for (let i = 0; i < 100 && !t.prCalls().length; i++) await new Promise(r => setTimeout(r, 1))
  const latest = t.q('p', { projects: [g(2)] })
  await t.engine.wait('p'); await new Promise(r => setTimeout(r, 60))
  const page = t.engine.page('p', {})
  assert.equal(page.requestId, latest.requestId); assert.deepEqual(t.ids(page), [2])
  assert.equal(t.posts.filter(p => p.event === 'view.changed').every(p => p.payload.requestId !== old.requestId), true)
  assert.ok(t.tfs.state.aborted >= 1, 'the abandoned read was cancelled')
  const aborted = t.tfs.state.aborted
  t.tfs.state.delayFor = () => 50
  const startedBefore = t.prCalls().length
  t.q('p', { projects: [g(1), g(2)], statuses: [] })
  for (let i = 0; i < 100 && t.prCalls().length === startedBefore; i++) await new Promise(r => setTimeout(r, 1))
  t.engine.release('p'); await new Promise(r => setTimeout(r, 80))
  assert.ok(t.tfs.state.aborted > aborted)
})

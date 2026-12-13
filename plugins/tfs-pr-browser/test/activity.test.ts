// v0.5.2: last-activity time (sources, invalid dates), activity sort with groups, activity cache and the sort plan.
import { assert, test } from 'orca/testing'
import { setBase, activityOf, activityTime, latestActivity, idSearchOf, normalize, queryOf } from '../src/core'
import { SyncEngine, ACTIVITY_MAX, ACTIVITY_TTL } from '../src/sync'
import { buildPage, pageOptionsOf, type RowActivity } from '../src/view'
import { sortOf, normalizePrefs, SORTS, activityStatus, activityTitle, sortOptions } from '../src/ui-helpers.js'
import { fakeTfs, g } from './testkit'

const BASE = 'https://tfs.example.com/tfs/DefaultCollection'
function setup() {
  setBase(BASE)
  const tfs = fakeTfs(BASE)
  let now = Date.parse('2026-12-01T00:00:00Z')
  const engine = new SyncEngine({ get: tfs.get, now: () => now })
  let seq = 0
  const q = (panel: string, query: any, page: any = {}, force = false): any => engine.query(panel, { requestId: 'r' + (++seq), query: { scope: 'all', status: 'active', ...query }, page, force })
  const run = async (panel: string, query: any = {}, page: any = {}, force = false) => { const first = q(panel, query, page, force); await engine.wait(panel); return { first, done: engine.page(panel, { page }) } }
  const rows = (r: any) => r.page.items.filter((i: any) => i.type === 'row').map((i: any) => i.row)
  const groups = (r: any) => r.page.items.filter((i: any) => i.type === 'group').map((i: any) => i.group.level[0] + ':' + i.group.label)
  const count = (re: RegExp) => tfs.calls.filter(c => re.test(c.path)).length
  return { tfs, engine, q, run, rows, groups, count, tick: (ms: number) => { now += ms } }
}
const D = (day: number, h = 0) => new Date(Date.UTC(2026, 10, day, h)).toISOString()
const thread = (published: string, updated = published, comments: [string, string][] = [[published, published]], type = '') => ({ publishedDate: published, lastUpdatedDate: updated, comments: comments.map(([p, u]) => ({ publishedDate: p, lastUpdatedDate: u })), ...(type ? { properties: { CodeReviewThreadType: { $value: type } } } : {}) })

// ---- 2. Definition --------------------------------------------------------------------------------------------------
test('v0.5.2 activity: the latest of the eight TFS fields, with the field it came from', () => {
  const pr = { created: D(1), closed: '' }
  assert.deepEqual(activityOf(pr, [], []), { at: D(1), source: 'pr-created', kind: '' })
  assert.equal(activityOf({ created: D(1), closed: D(9) }, [], []).source, 'pr-closed')
  assert.equal(activityOf(pr, [{ createdDate: D(2), updatedDate: D(2) }], []).source, 'iteration-created', 'a new push: created = updated, called a creation')
  assert.equal(activityOf(pr, [{ createdDate: D(2), updatedDate: D(3) }], []).source, 'iteration-updated')
  assert.equal(activityOf(pr, [], [thread(D(4))]).source, 'comment-published', 'a new comment: thread and comment share the time; the comment wins and is not called an update')
  assert.equal(activityOf(pr, [], [thread(D(4), D(5), [[D(4), D(4)]])]).source, 'thread-updated', 'thread changed later than its comments (e.g. status)')
  assert.equal(activityOf(pr, [], [thread(D(4), D(5), [[D(4), D(6)]])]).source, 'comment-updated', 'an edited comment')
  assert.equal(activityOf(pr, [], [{ publishedDate: D(4), lastUpdatedDate: D(4) }]).source, 'thread-published')
  const vote = activityOf(pr, [], [thread(D(7), D(7), [[D(7), D(7)]], 'VoteUpdate')])
  assert.deepEqual([vote.source, vote.kind], ['comment-published', 'VoteUpdate'], 'the thread type is passed on as TFS wrote it, never turned into "a vote"')
  // The real TFS format (7 fraction digits on PR and iteration dates) compares by time, not text.
  assert.equal(activityOf({ created: '2026-12-09T06:38:50.1618714Z', closed: '' }, [{ createdDate: '2026-12-09T06:38:50.2556195Z' }], [thread('2026-12-09T06:42:20.167Z')]).at, '2026-12-09T06:42:20.167Z')
  assert.equal(latestActivity(pr, [{ updatedDate: D(2) }], [{ lastUpdatedDate: D(3) }]), D(3))
})
test('v0.5.2 activity: invalid, empty and unset dates are ignored, never chosen', () => {
  for (const bad of ['', 'garbage', '0001-01-01T00:00:00', '0001-01-01T00:00:00Z', null, undefined, 12345, {}]) assert.equal(activityTime(bad), 0)
  const r = activityOf({ created: D(1), closed: '0001-01-01T00:00:00' }, [{ createdDate: 'x', updatedDate: null }, null], [{ publishedDate: '9999-99-99', comments: [null, { publishedDate: '' }] }, 'junk'])
  assert.deepEqual([r.at, r.source], [D(1), 'pr-created'])
  assert.deepEqual(activityOf({ created: '', closed: '' }, null as any, undefined as any), { at: '', source: '', kind: '' })
})

// ---- 1. Sort options ----------------------------------------------------------------------------------------------
test('v0.5.2 sort options: four choices; legacy PR number sorts become creation time; PR number search unchanged', () => {
  assert.deepEqual(SORTS, ['created-desc', 'created-asc', 'updated-desc', 'title-asc'])
  assert.deepEqual([sortOf('id-desc'), sortOf('id-asc'), sortOf('updated-desc'), sortOf('bogus'), sortOf(undefined)], ['created-desc', 'created-asc', 'updated-desc', 'created-desc', 'created-desc'])
  assert.equal(normalizePrefs({ sort: 'id-desc' }).sort, 'created-desc'); assert.equal(normalizePrefs({ sort: 'id-asc' }).sort, 'created-asc')
  assert.deepEqual(pageOptionsOf({ sort: 'id', desc: false }).sort, 'created'); assert.equal(pageOptionsOf({ sort: 'id', desc: false }).desc, false)
  assert.deepEqual(sortOptions('created-asc'), { sort: 'created', desc: false })
  assert.deepEqual([idSearchOf('#123'), idSearchOf('123'), idSearchOf('PR 123')], [123, 123, null])
})
test('v0.5.2 PR number search still finds the PR and the tie-breaker is still the PR number', async () => {
  const t = setup()
  for (let i = 1; i <= 5; i++) t.tfs.add({ id: i })
  const r = await t.run('p', { text: '#3' })
  assert.deepEqual(t.rows(r.done).map((x: any) => x.id), [3])
  const all = await t.run('p', {}, { groupMode: 'none', sort: 'created', desc: true })
  assert.deepEqual(t.rows(all.done).map((x: any) => x.id), [5, 4, 3, 2, 1], 'equal creation times: newer PR number first')
})

// ---- 3. Activity sort and groups ------------------------------------------------------------------------------------
type Row = { id: number; p: number; r: number; created: string; activity?: string; fresh?: boolean }
function page(list: Row[], opts: any, activity = true) {
  setBase(BASE)
  const pr = (x: Row) => normalize({ repository: { id: g(x.r), name: 'repo' + x.r, project: { id: g(x.p) } }, pullRequestId: x.id, status: 'active', createdBy: { id: g(101), displayName: 'A' }, title: 'T' + x.id, creationDate: x.created }, { id: g(x.p), name: 'P' + x.p, description: 'P' + x.p }, 'c', 0)
  const prs = list.map(pr), byKey = new Map(list.map((x, i) => [prs[i].key, x]))
  const act = (key: string): RowActivity | undefined => { const x = byKey.get(key)!; return activity && x.activity ? { at: x.activity, source: 'comment-published', kind: '', fresh: x.fresh !== false } : undefined }
  return buildPage(prs, queryOf({ status: 'all' }), '', [], pageOptionsOf({ sort: 'updated', desc: true, pageSize: 25, ...opts }), act, () => false)
}
const ids = (p: any) => p.items.filter((i: any) => i.type === 'row').map((i: any) => i.row.id)
const heads = (p: any) => p.items.filter((i: any) => i.type === 'group').map((i: any) => i.group.label)
const DATA: Row[] = [
  // P1 (alphabetically first) only has old PRs; P2 has the newest creation; P3 has an old PR with a brand-new comment.
  { id: 10, p: 1, r: 11, created: D(1), activity: D(2) },
  { id: 11, p: 1, r: 12, created: D(3), activity: D(4) },
  { id: 20, p: 2, r: 21, created: D(10), activity: D(10) },
  { id: 21, p: 2, r: 22, created: D(5), activity: D(6) },
  { id: 30, p: 3, r: 31, created: D(1), activity: D(20) },
  { id: 31, p: 3, r: 32, created: D(2), activity: D(3) },
]
test('v0.5.2 activity sort without groups: an old PR with a new comment comes before newer PRs', () => {
  assert.deepEqual(ids(page(DATA, { groupMode: 'none' })), [30, 20, 21, 11, 31, 10])
})
// v0.5.3: group order and PR order are separate. The activity sort orders the PRs inside each group; the groups keep
// the default order (favourites first, then name) or the custom order, so a new comment never moves a group.
test('v0.5.3 activity sort by project and by project → repository: groups keep their order, PRs inside follow activity', () => {
  assert.deepEqual(heads(page(DATA, { groupMode: 'project' })), ['P1', 'P2', 'P3'])
  assert.deepEqual(ids(page(DATA, { groupMode: 'project' })), [11, 10, 20, 21, 30, 31])
  const tree = page(DATA, { groupMode: 'tree' })
  assert.deepEqual(heads(tree), ['P1', 'repo11', 'repo12', 'P2', 'repo21', 'repo22', 'P3', 'repo31', 'repo32'])
  // Each group still reports its latest activity (all pages) for its tooltip.
  const latest = tree.items.filter((i: any) => i.type === 'group').map((i: any) => i.group.latest)
  assert.equal(latest[0], D(4)); assert.equal(latest[6], D(20))
  assert.deepEqual(heads(page(DATA, { groupMode: 'project', sort: 'created' })), ['P1', 'P2', 'P3'])
  assert.deepEqual(heads(page(DATA, { groupMode: 'project', sort: 'title' })), ['P1', 'P2', 'P3'])
  assert.equal((page(DATA, { groupMode: 'project', sort: 'created' }).items[0] as any).group.latest, '', 'no group time outside the activity sort')
})
test('v0.5.3 activity sort: a new comment on the oldest PR never moves its group; collapse and paging keep the order', () => {
  const many: Row[] = [...Array.from({ length: 30 }, (_, i) => ({ id: 100 + i, p: 1, r: 11, created: D(5), activity: D(6) })), { id: 200, p: 2, r: 21, created: D(1), activity: D(2) }, { id: 300, p: 3, r: 31, created: D(1), activity: D(1, 5) }]
  const before = page(many, { groupMode: 'tree', pageSize: 25 })
  many[31].activity = D(25)
  const p0 = page(many, { groupMode: 'tree', pageSize: 25 })
  assert.deepEqual(heads(p0), heads(before))
  assert.deepEqual(heads(p0), ['P1', 'repo11'])
  const folded = page(many, { groupMode: 'tree', pageSize: 25, collapsed: p0.groupKeys.filter(k => k.startsWith('p:')) })
  assert.deepEqual(heads(folded), ['P1'], 'collapsed project headers keep the group order')
  assert.deepEqual([folded.total, folded.pages, folded.pageCount], [32, 2, 25])
  const p1 = page(many, { groupMode: 'tree', pageSize: 25, page: 1 })
  assert.deepEqual(heads(p1), ['P1', 'repo11', 'P2', 'repo21', 'P3', 'repo31'])
  assert.equal((p1.items[0] as any).group.continued, true)
  const all = [...ids(p0), ...ids(p1)]; assert.equal(new Set(all).size, 32)
  // The mixed list has no groups: every PR by the chosen sort.
  assert.equal(ids(page(many, { groupMode: 'none', pageSize: 25 }))[0], 300)
})
test('v0.5.3 activity sort: favourite projects stay first (no custom order yet), ordered by name; ties stay stable', () => {
  const fav = page(DATA, { groupMode: 'project', pinned: [g(2), g(1)] })
  assert.deepEqual(heads(fav), ['P1', 'P2', 'P3'])
  assert.deepEqual(heads(page(DATA, { groupMode: 'project', pinned: [g(3)] })), ['P3', 'P1', 'P2'])
  const tie: Row[] = [{ id: 1, p: 2, r: 21, created: D(1), activity: D(5) }, { id: 2, p: 1, r: 11, created: D(1), activity: D(5) }, { id: 3, p: 3, r: 31, created: D(1), activity: D(5) }]
  for (let n = 0; n < 3; n++) assert.deepEqual(heads(page(tie, { groupMode: 'project' })), ['P1', 'P2', 'P3'])
  assert.deepEqual(ids(page(tie, { groupMode: 'none' })), [3, 2, 1], 'equal times: newer PR number first')
})
test('v0.5.2 activity sort: missing readings are estimates (creation/close), counted, and never replace a known later time', () => {
  const list: Row[] = [{ id: 1, p: 1, r: 11, created: D(1), activity: D(20), fresh: false }, { id: 2, p: 1, r: 11, created: D(10) }, { id: 3, p: 1, r: 11, created: D(5), activity: D(6) }]
  const r = page(list, { groupMode: 'none' })
  assert.deepEqual(ids(r), [1, 2, 3], 'an older reading (not fresh) still sorts by its time, not by its older creation date')
  assert.equal(r.activityMissing, 2)
  const row1 = (r.items.find((i: any) => i.type === 'row' && i.row.id === 1) as any).row
  assert.deepEqual([row1.updated, row1.updatedSource, row1.updatedFresh], [D(20), 'comment-published', false])
  assert.equal(page(list, { groupMode: 'none', sort: 'created' }).activityMissing, 0)
})

// ---- 5. Cache and plan --------------------------------------------------------------------------------------------
test('v0.5.2 activity cache: hit within 3 minutes, read again after; source returned; detail shows the same time', async () => {
  const t = setup()
  t.tfs.add({ id: 1, extra: { threads: [thread(D(20))], iterations: [{ id: 1, createdDate: D(2) }] } })
  const key = t.rows((await t.run('p')).done)[0].key
  const [a] = await t.engine.activityOf([key])
  assert.deepEqual([a.updated, a.source, a.error], [D(20), 'comment-published', ''])
  await t.engine.activityOf([key]); assert.equal(t.count(/\/threads$/), 1)
  t.tick(ACTIVITY_TTL - 1000); await t.engine.activityOf([key]); assert.equal(t.count(/\/threads$/), 1)
  t.tick(2000)
  const listRow = t.rows(t.engine.page('p', { page: { sort: 'updated' } }))[0]
  assert.deepEqual([listRow.updated, listRow.updatedFresh], [D(20), false], 'expired: still shown, but marked for reading again')
  await t.engine.activityOf([key]); assert.equal(t.count(/\/threads$/), 2)
  const d = await t.engine.detail(key, 'p')
  assert.deepEqual([d.row.updated, d.row.updatedSource], [D(20), 'comment-published'])
  assert.equal(t.count(/\/threads$/), 2, 'the detail reuses the fresh reading')
})
test('v0.5.2 activity cache: a list sync that brings a new Source/Target commit or status makes the reading stale', async () => {
  const t = setup()
  const pr = t.tfs.add({ id: 1, extra: { threads: [thread(D(5))] } })
  const key = t.rows((await t.run('p', { status: 'all' })).done)[0].key
  await t.engine.activityOf([key])
  assert.equal(t.engine.activityFor(key)!.fresh, true)
  pr.commit = 'c'.repeat(40); pr.extra!.threads = [thread(D(5)), thread(D(15))]
  await t.run('p', { status: 'all' })
  assert.deepEqual([t.engine.activityFor(key)!.fresh, t.engine.activityFor(key)!.at], [false, D(5)], 'stale, older time kept as estimate')
  assert.equal((await t.engine.activityOf([key]))[0].updated, D(15)); assert.equal(t.count(/\/threads$/), 2)
  pr.status = 'completed'; pr.closed = D(25)
  await t.run('p', { status: 'all' })
  assert.equal(t.engine.activityFor(key)!.fresh, false)
  const done = (await t.engine.activityOf([key]))[0]
  assert.deepEqual([done.updated, done.source], [D(25), 'pr-closed'])
})
test('v0.5.2 activity cache: manual refresh reads again; requests are shared; an old request never writes after a refresh', async () => {
  const t = setup()
  const pr = t.tfs.add({ id: 1, extra: { threads: [thread(D(5))] } })
  const key = t.rows((await t.run('p')).done)[0].key
  // The list and the detail asking at once share one threads and one iterations call.
  await Promise.all([t.engine.activityOf([key]), t.engine.activityOf([key])])
  assert.deepEqual([t.count(/\/threads$/), t.count(/\/iterations$/)], [1, 1])
  // A manual refresh: readings stop being fresh (still shown) and are read again on request.
  await t.run('p', {}, {}, true)
  assert.equal(t.engine.activityFor(key)!.fresh, false)
  // An old, slow request is overtaken by a refresh: its answer is not stored.
  pr.extra!.threads = [thread(D(9))]
  t.tfs.state.delayFor = path => path.endsWith('/threads') ? 30 : 0
  const slow = t.engine.activityOf([key])
  await new Promise(r => setTimeout(r, 5))
  await t.run('p', {}, {}, true)
  pr.extra!.threads = [thread(D(12))]
  t.tfs.state.delayFor = null
  const fresh = await t.engine.activityOf([key])
  assert.equal(fresh[0].updated, D(12))
  assert.equal((await slow)[0].updated, D(9))
  assert.deepEqual([t.engine.activityFor(key)!.at, t.engine.activityFor(key)!.fresh], [D(12), true], 'the slow, older answer did not overwrite the newer reading')
})
test('v0.5.2 activity cache: failures keep older readings, are not stored, and the next request reads again', async () => {
  const t = setup()
  const pr = t.tfs.add({ id: 1, extra: { threads: [thread(D(5))] } }); t.tfs.add({ id: 2, extra: { threads: [thread(D(6))], fail: { threads: 500 } } })
  const keys = t.rows((await t.run('p')).done).map((r: any) => r.key)
  const k1 = keys.find((k: string) => k.endsWith('|1'))!, k2 = keys.find((k: string) => k.endsWith('|2'))!
  const first = await t.engine.activityOf([k1, k2])
  const r1 = first.find(x => x.key === k1)!, r2 = first.find(x => x.key === k2)!
  assert.deepEqual([r1.updated, r1.error], [D(5), '']); assert.deepEqual([r2.updated, r2.error], ['', '最後活動時間無法讀取'])
  assert.equal(t.engine.activityFor(k2), undefined)
  t.tick(ACTIVITY_TTL + 1000)
  pr.extra!.fail = { threads: 503 }
  const again = (await t.engine.activityOf([k1]))[0]
  assert.deepEqual([again.updated, again.error], [D(5), '最後活動時間無法讀取'], 'a failed re-read keeps the older time')
  const before = t.count(/\/threads$/)
  delete pr.extra!.fail
  assert.equal((await t.engine.activityOf([k1]))[0].error, ''); assert.equal(t.count(/\/threads$/), before + 1, 'retry reads TFS again')
  assert.equal(t.engine.diagnostics().errors.some((e: any) => e.where === '最後活動'), true)
})
test('v0.5.2 activity plan: at most 200 PRs, PRs already read are skipped, best estimate first, list version checked', async () => {
  const t = setup()
  for (let i = 1; i <= 230; i++) t.tfs.add({ id: i, created: new Date(Date.UTC(2026, 9, 1) + i * 3600000).toISOString(), extra: { threads: [] } })
  const r = await t.run('p')
  const requestId = r.first.requestId
  const plan = t.engine.activityPlan('p', ACTIVITY_MAX, requestId)
  assert.deepEqual([plan.keys.length, plan.total, plan.missing, plan.known], [200, 230, 230, 0])
  assert.equal(plan.keys[0].endsWith('|230'), true, 'newest estimate first')
  const page0 = t.engine.page('p', { page: { sort: 'updated', groupMode: 'none' } }).page
  assert.equal(page0.activityMissing, 230)
  await t.engine.activityOf(plan.keys)
  const calls = t.count(/\/threads$/)
  const next = t.engine.activityPlan('p', ACTIVITY_MAX, requestId)
  assert.deepEqual([next.keys.length, next.missing, next.known], [30, 30, 200], 'the limit goes to PRs still missing')
  assert.equal(t.engine.page('p', { page: { sort: 'updated', groupMode: 'none' } }).page.activityMissing, 30, 'still marked as an estimate')
  await t.engine.activityOf(next.keys)
  assert.equal(t.count(/\/threads$/), calls + 30)
  assert.equal(t.engine.page('p', { page: { sort: 'updated', groupMode: 'none' } }).page.activityMissing, 0)
  // activityOf itself never reads more than 200 PRs per request.
  t.tick(ACTIVITY_TTL + 1000)
  const many = await t.engine.activityOf(t.rows(t.engine.page('p', { page: { groupMode: 'none', pageSize: 100 } })).map((x: any) => x.key).concat(plan.keys))
  assert.equal(many.length <= ACTIVITY_MAX, true)
  // A plan for an older list version is refused (fast switching never mixes lists).
  t.q('p', { text: 'x' })
  assert.throws(() => t.engine.activityPlan('p', ACTIVITY_MAX, requestId), /清單已更新/)
  assert.throws(() => t.engine.activityPlan('nobody', ACTIVITY_MAX), /清單已過期/)
})

// ---- Panel helpers ------------------------------------------------------------------------------------------------
test('v0.5.2 activity status line: loading with real counts, done, incomplete, failed and estimated are told apart', () => {
  assert.match(activityStatus({ phase: 'loading', done: 12, total: 38 }, 40, 100).text, /^正在更新最後活動時間 12 \/ 38/)
  assert.equal(activityStatus({ phase: 'done', done: 38, total: 38, failed: 0 }, 0, 100).state, 'complete')
  assert.equal(activityStatus({ phase: 'done', done: 38, total: 38, failed: 0 }, 0, 100).text, '')
  const partial = activityStatus({ phase: 'done', done: 38, total: 38, failed: 3 }, 3, 100)
  assert.deepEqual([partial.state, partial.retry, partial.estimated], ['partial', true, true]); assert.match(partial.text, /3 筆讀取失敗/)
  const failed = activityStatus({ phase: 'failed', done: 0, total: 38, failed: 0, error: '逾時' }, 38, 100)
  assert.deepEqual([failed.state, failed.retry], ['failed', true]); assert.match(failed.text, /查詢失敗（逾時）/)
  const est = activityStatus({ phase: 'done', done: 200, total: 200, failed: 0 }, 36, 236)
  assert.deepEqual([est.state, est.estimated], ['estimated', true]); assert.match(est.text, /估算排序：符合的 236 筆中尚有 36 筆/); assert.equal(/完整|精確排序/.test(est.text), false)
  assert.equal(activityStatus(null, 0, 10).text, '')
  const title = activityTitle({ updated: '2026-12-09T06:42:20.167Z', updatedSource: 'thread-updated', updatedKind: 'VoteUpdate' })
  assert.match(title, /^最後活動：/); assert.match(title, /來源：討論串更新（lastUpdatedDate）/); assert.match(title, /TFS 討論串類型：VoteUpdate/)
  assert.equal(/投票|新增留言|Push/.test(title), false)
  assert.equal(activityTitle({ updated: '' }), '')
})

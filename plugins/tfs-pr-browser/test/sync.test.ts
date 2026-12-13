import { assert, test } from 'orca/testing'
import { setBase } from '../src/core'
import { SyncEngine, IDLE_MS } from '../src/sync'
import { PrStore, TtlCache, CACHE_LIMITS, approxBytes } from '../src/cache'
import { buildPage, pageOptionsOf } from '../src/view'
import { statText } from '../src/ui-helpers.js'
import { fakeTfs, g } from './testkit'

const BASE = 'https://tfs.example.com/tfs/DefaultCollection'

test('v0.4.0 範圍直接限制 Repository API；去重、統計、SWR 與空範圍不外洩', async () => {
  const t = setup()
  t.tfs.add({ id: 1 }); t.tfs.add({ id: 2, project: g(2), repo: g(21) })
  await t.run('p', {})
  const before = t.tfs.calls.length
  const scoped = await t.run('p', { targets: [g(11), g(11)] })
  assert.equal(scoped.first.page.total, 1); assert.equal(scoped.done.page.total, 1)
  assert.equal(scoped.done.stats.all, 1)
  const calls = t.tfs.calls.slice(before).filter(c => /pullrequests$/.test(c.path))
  assert.equal(calls.length, 2); assert.equal(calls.every(c => c.path.includes('/repositories/' + g(11) + '/')), true)
  const count = t.tfs.calls.length
  const empty = await t.run('p', { targets: [] })
  assert.equal(empty.first.page.total, 0); assert.equal(empty.done.page.total, 0)
  assert.equal(empty.done.state, 'complete'); assert.equal(t.tfs.calls.length, count)
  const other = await t.run('p', { targets: [g(21)] })
  assert.deepEqual(t.titles(other.done), ['PR 2'])
})

test('v0.4.0 兩個 Repository 同屬專案且一個失敗時保留快取、不重複 PR', async () => {
  const t = setup(); t.tfs.add({ id: 1 }); t.tfs.add({ id: 2, repo: g(12) })
  await t.run('p', { targets: [g(11), g(12)] })
  t.tfs.state.fail.add(g(1))
  const failed = await t.run('p', { targets: [g(11), g(12)] })
  assert.equal(failed.done.state, 'error'); assert.equal(failed.done.page.total, 2)
})

test('v0.4.0 查詢範圍改變後，較晚回來的詳情不會固定在新的清單', async () => {
  const t = setup(); t.tfs.add({ id: 1 }); t.tfs.add({ id: 2, project: g(2), repo: g(21) })
  const first = await t.run('p', { targets: [g(11)] })
  const key = first.done.page.items.find((i: any) => i.type === 'row').row.key
  t.tfs.state.delayMs = 20
  const detail = t.engine.detail(key, 'p').then(() => false, e => /範圍已變更/.test(e.message))
  t.q('p', { targets: [g(21)] })
  assert.equal(await detail, true)
  await t.engine.wait('p')
  assert.deepEqual(t.titles(t.engine.page('p', {})), ['PR 2'])
})
function setup() {
  setBase(BASE)
  const tfs = fakeTfs(BASE), posts: { event: string; payload: any; panel?: string }[] = []
  let now = Date.parse('2026-12-01T00:00:00Z')
  const engine = new SyncEngine({ get: tfs.get, post: (event, payload, panel) => posts.push({ event, payload, panel }), now: () => now })
  const q = (panel: string, query: any, page: any = {}, force = false): any => engine.query(panel, { requestId: String(Math.random()), query: { scope: 'all', status: 'active', ...query }, page, force })
  const run = async (panel: string, query: any, page: any = {}): Promise<{ first: any; done: any }> => { const first = q(panel, query, page); await engine.wait(panel); return { first, done: engine.page(panel, { page }) } }
  const titles = (r: any) => r.page.items.filter((i: any) => i.type === 'row').map((i: any) => i.row.title)
  return { tfs, engine, posts, q, run, titles, tick: (ms: number) => { now += ms } }
}

test('SWR: answers from cache at once, then replaces with the complete TFS range', async () => {
  const t = setup()
  t.tfs.add({ id: 1, title: '結帳頁 A' }); t.tfs.add({ id: 2, title: '會員 B', project: g(2), repo: g(21) })
  const { first, done } = await t.run('p1', {})
  assert.equal(first.state, 'loading'); assert.equal(first.cached, 0); assert.equal(first.page.total, 0)
  assert.equal(done.state, 'complete'); assert.equal(done.page.total, 2)
  // The next search answers from the cache immediately, and still asks TFS.
  const before = t.tfs.prCalls()
  const second = t.q('p1', { text: '結帳' })
  assert.equal(second.state, 'loading'); assert.deepEqual(t.titles(second), ['結帳頁 A'])
  await t.engine.wait('p1')
  assert.equal(t.tfs.prCalls() > before, true)
  assert.equal(t.posts.some(p => p.event === 'view.changed' && p.payload.state === 'complete'), true)
})

test('search finds PRs created after the cache was filled; empty cache still waits for TFS', async () => {
  const t = setup()
  t.tfs.add({ id: 1, title: 'old' })
  await t.run('p1', {})
  t.tfs.add({ id: 99, title: '全新功能 X' })
  const first = t.q('p1', { text: '全新' })
  assert.equal(first.page.total, 0); assert.equal(first.state, 'loading')
  await t.engine.wait('p1')
  assert.deepEqual(t.titles((t.engine.page('p1', {}) as any)), ['全新功能 X'])
})

test('completed, abandoned and edited PRs leave or change the active list after a complete read', async () => {
  const t = setup()
  const a = t.tfs.add({ id: 1, title: 'A' }), b = t.tfs.add({ id: 2, title: 'B' }), c = t.tfs.add({ id: 3, title: 'C' })
  await t.run('p1', {})
  a.status = 'completed'; b.status = 'abandoned'; c.title = 'C 已改名'; c.commit = 'c'.repeat(40)
  const cached = t.q('p1', {})
  assert.equal(cached.page.total, 3) // stale cache first
  await t.engine.wait('p1')
  const page = (t.engine.page('p1', {}) as any)
  assert.deepEqual(t.titles(page), ['C 已改名'])
  assert.equal(page.page.items.find((i: any) => i.type === 'row').row.sourceCommit, 'c'.repeat(40))
  // The removed PRs are gone from the cache too, so a later cached answer does not bring them back.
  assert.equal(t.q('p2', {}).page.total, 1)
  await t.engine.wait('p2')
  const done = (await t.run('p3', { status: 'completed' })).done
  assert.deepEqual(t.titles(done), ['A'])
})

test('partial failure keeps cached rows of the failed project and never deletes them', async () => {
  const t = setup()
  t.tfs.add({ id: 1, title: 'P1 PR' }); t.tfs.add({ id: 2, title: 'P2 PR', project: g(2), repo: g(21) })
  await t.run('p1', {})
  t.tfs.state.fail.add(g(2))
  t.tfs.prs.splice(0, 1) // gone from project 1: may be removed, project 1 succeeded
  const done = (await t.run('p1', {})).done
  assert.equal(done.state, 'partial'); assert.equal(done.errors.length, 1)
  const rows = done.page.items.filter((i: any) => i.type === 'row').map((i: any) => i.row)
  assert.deepEqual(rows.map((r: any) => [r.title, r.stale]), [['P2 PR', true]])
  assert.equal(done.stats.state, 'partial')
  assert.equal(statText(done.stats, 'all').text.startsWith('≥'), true)
  // A total failure keeps everything shown so far.
  t.tfs.state.failAll = 'Windows 整合驗證連線失敗或逾時（未更新）'
  const err = (await t.run('p1', {})).done
  assert.equal(err.state, 'error'); assert.equal(err.page.total, 1); assert.match(err.error, /逾時/)
})

test('repository filter reads the repository endpoint; same-named repositories stay apart', async () => {
  const t = setup()
  t.tfs.add({ id: 1, title: 'web of 1', repo: g(11) }); t.tfs.add({ id: 2, title: 'api of 1', repo: g(12) }); t.tfs.add({ id: 3, title: 'web of 2', project: g(2), repo: g(21) })
  const all = (await t.run('p1', {}, { groupMode: 'tree' })).done
  const groups = all.page.items.filter((i: any) => i.type === 'group').map((i: any) => i.group)
  const repoGroups = groups.filter((x: any) => x.level === 'repo')
  assert.equal(groups.filter((x: any) => x.level === 'project').length, 2); assert.equal(repoGroups.length, 3)
  assert.equal(repoGroups.filter((x: any) => x.label === 'web').length, 2)
  assert.notEqual(repoGroups.filter((x: any) => x.label === 'web')[0].key, repoGroups.filter((x: any) => x.label === 'web')[1].key)
  assert.deepEqual(repoGroups.filter((x: any) => x.label === 'web').map((x: any) => x.project), ['DEMO-001', 'DEMO-002'])
  // v0.3.0's flat "repo" grouping is read as the tree.
  assert.equal((await t.run('p1', {}, { groupMode: 'repo' })).done.page.groupMode, 'tree')
  const repo = (await t.run('p1', { project: g(1), repo: g(11) })).done
  assert.deepEqual(t.titles(repo), ['web of 1'])
  assert.equal(t.tfs.calls.some(c => c.path === '/' + g(1) + '/_apis/git/repositories/' + g(11) + '/pullrequests'), true)
  const wrong = (await t.run('p1', { project: g(2), repo: g(11) })).done
  assert.equal(wrong.state, 'error'); assert.match(wrong.error, /存放庫不在此專案/)
  assert.throws(() => t.q('p1', { repo: g(11) }), /必須同時指定專案/)
  assert.throws(() => t.q('p1', { project: '../x' }), /無效/)
})

test('a newer query cancels the read nobody waits for; identical reads are shared', async () => {
  const t = setup()
  for (let i = 1; i <= 30; i++) t.tfs.add({ id: i, title: 'PR ' + i })
  await t.run('warm', {}) // context and projects cached
  t.tfs.state.delayMs = 30
  const a = t.q('p1', { status: 'all' })
  await new Promise(r => setTimeout(r, 10))
  const b = t.q('p1', { status: 'completed' })
  await t.engine.wait('p1')
  assert.equal(t.tfs.state.aborted > 0, true)
  assert.equal((t.engine.page('p1', {}) as any).requestId, b.requestId)
  void a
  // Fast typing: many searches over one TFS range share one read.
  const before = t.tfs.prCalls()
  for (let i = 0; i < 20; i++) t.q('p1', { text: 'PR ' + i })
  await t.engine.wait('p1')
  assert.equal(t.tfs.prCalls() - before <= 4, true, 'shared read, not 20')
  assert.equal((t.engine.page('p1', {}) as any).page.total, 1) // 'PR 19'
})

test('collection change cancels reads, clears every cache and refuses rows of the old collection', async () => {
  const t = setup()
  t.tfs.add({ id: 1, title: 'old collection' })
  const done = (await t.run('p1', {})).done
  const oldRow = t.engine.findRow(done.page.items.find((i: any) => i.type === 'row').row.key)!
  t.tfs.state.delayMs = 20
  t.q('p1', { status: 'all' })
  setBase('https://tfs2.example.com/tfs/Other'); t.tfs.state.instance = g(901)
  t.engine.reset()
  await new Promise(r => setTimeout(r, 40))
  assert.equal(t.engine.store.size, 0)
  assert.equal(t.engine.findRow(oldRow.key), undefined)
  assert.equal(t.posts.some(p => p.event === 'collection.changed'), true)
  await assert.rejects(() => t.engine.fetchOne(oldRow), /先前的 TFS Collection/)
  assert.throws(() => (t.engine.page('p1', {}) as any), /過期/)
  t.tfs.state.delayMs = 0
  const fresh = (await t.run('p1', {})).done
  assert.equal(fresh.page.items.find((i: any) => i.type === 'row').row.key.startsWith(g(901)), true)
})

test('stats count active, waiting for me (groups) and mine from one complete read', async () => {
  const t = setup()
  t.tfs.add({ id: 1, creator: g(101) }); t.tfs.add({ id: 2, reviewers: [{ id: g(201), vote: 0, isContainer: true }] }); t.tfs.add({ id: 3, reviewers: [{ id: g(101), vote: 10 }] }); t.tfs.add({ id: 4, status: 'completed', creator: g(101) })
  const done = (await t.run('p1', {})).done
  assert.deepEqual([done.stats.all, done.stats.review, done.stats.mine, done.stats.state], [3, 1, 1, 'complete'])
  const review = (await t.run('p1', { scope: 'review' })).done
  assert.deepEqual(t.titles(review), ['PR 2'])
  const mine = (await t.run('p1', { scope: 'mine', status: 'all' })).done
  assert.deepEqual(t.titles(mine).sort(), ['PR 1', 'PR 4'])
  assert.equal(mine.stats.all, 4); assert.equal(mine.stats.mine, mine.page.total)
  assert.equal(t.tfs.calls.some(c => c.params['searchCriteria.creatorId']), false, 'role does not replace the creator dimension')
})

test('detail and Bot sends read the PR again; idle sweep frees caches after 15 minutes', async () => {
  const t = setup()
  const p = t.tfs.add({ id: 7, title: 'detail' })
  const done = (await t.run('p1', {})).done
  const key = done.page.items.find((i: any) => i.type === 'row').row.key
  p.commit = 'd'.repeat(40); p.status = 'completed'
  const fresh = await t.engine.fetchOne(t.engine.findRow(key)!)
  assert.equal(fresh.pr.sourceCommit, 'd'.repeat(40)); assert.equal(fresh.pr.status, 'completed')
  const d = await t.engine.detail(key)
  assert.equal(d.description, '說明 7'); assert.equal(d.row.updated, '2026-11-03T00:00:00Z')
  assert.equal(t.engine.store.size > 0, true)
  t.tick(IDLE_MS + 60000)
  assert.equal(t.engine.sweep(), true)
  assert.equal(t.engine.store.size, 0)
  assert.equal(t.engine.diagnostics().lists.open, 0)
})

test('LRU cache: shared limit by rows and bytes, recency order, low mode keeps nothing', () => {
  setBase(BASE)
  const pr = (i: number): any => ({ key: 'c|p|r|' + i, collection: 'c', id: i, projectId: 'p', project: 'P', projectName: 'P', repoId: 'r', repo: 'R', title: 'x'.repeat(50), creator: { id: 'u', name: 'U', account: 'A' }, status: 'active', draft: false, created: '', closed: '', source: '', target: '', web: 'https://x/' + i, reviewers: [], sourceCommit: '' })
  const store = new PrStore({ entries: 3, bytes: 1e9 })
  for (let i = 1; i <= 3; i++) store.upsert(pr(i))
  store.get('c|p|r|1'); store.upsert(pr(4))
  assert.deepEqual([...store.values()].map(p => p.id), [3, 1, 4])
  const same = store.upsert({ ...pr(3), title: 'new' })
  assert.equal(store.size, 3); assert.equal(same.title, 'new')
  const bytes = new PrStore({ entries: 100, bytes: approxBytes(pr(1)) * 2 })
  for (let i = 1; i <= 5; i++) bytes.upsert(pr(i))
  assert.equal(bytes.size, 2); assert.equal(bytes.bytes <= approxBytes(pr(1)) * 2, true)
  const low = new PrStore(CACHE_LIMITS.low); low.upsert(pr(1)); assert.equal(low.size, 0)
  let now = 0; const ttl = new TtlCache<number>(1000, 10, () => now); ttl.set('a', 1); now = 999; assert.equal(ttl.get('a'), 1); now = 1001; assert.equal(ttl.get('a'), undefined)
})

test('paging: 25/50/100 per page, collapse preserves PR positions, headers repeat as continued', () => {
  setBase(BASE)
  const rows: any[] = []
  for (let i = 1; i <= 120; i++) rows.push({ key: 'c|' + g(1) + '|' + g(10 + i % 3) + '|' + i, collection: 'c', id: i, projectId: g(1), project: 'P', projectName: 'P', repoId: g(10 + i % 3), repo: 'repo' + (i % 3), title: 't' + i, creator: { id: 'u', name: 'U', account: 'A' }, status: 'active', draft: false, created: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), closed: '', source: '', target: '', web: '', reviewers: [], sourceCommit: '', at: 0 })
  const q = { text: '', projects: [], repos: [], creators: [], scope: 'all' as const, statuses: ['active' as const] }
  const page = (o: any) => buildPage(rows, q, '', [], pageOptionsOf(o), () => undefined, () => false)
  for (const size of [25, 50, 100]) { const p = page({ pageSize: size }); assert.equal(p.items.filter(i => i.type === 'row').length, size); assert.equal(p.pages, Math.ceil(120 / size)) }
  assert.equal(pageOptionsOf({ pageSize: 33 }).pageSize, 25)
  const p0 = page({ pageSize: 25 })
  // Project header (all 120 rows, 3 repositories), then the first repository header (40 rows, 25 on this page).
  assert.equal(p0.items[0].type, 'group'); assert.deepEqual([(p0.items[0] as any).group.level, (p0.items[0] as any).group.count, (p0.items[0] as any).group.repos, (p0.items[0] as any).group.shown], ['project', 120, 3, 25])
  assert.deepEqual([(p0.items[1] as any).group.level, (p0.items[1] as any).group.count, (p0.items[1] as any).group.shown], ['repo', 40, 25])
  const p1 = page({ pageSize: 25, page: 1 })
  assert.equal((p1.items[0] as any).group.continued, true); assert.equal((p1.items[1] as any).group.continued, true)
  assert.equal((p1.items[1] as any).group.shown, 15)
  const collapsedAll = page({ pageSize: 25, collapsed: p0.groupKeys })
  assert.equal(collapsedAll.items.length, 1); assert.equal(collapsedAll.items.every(i => i.type === 'group'), true)
  const one = page({ pageSize: 100, collapsed: [p0.groupKeys[1]] })
  assert.equal(one.items.filter(i => i.type === 'row').length, 60); assert.equal(one.pageCount, 100); assert.equal(one.pages, 2); assert.equal(one.total, 120)
  // v0.5.2: PR number sorting is gone; a legacy 'id' request is creation time in the same direction.
  const legacy = page({ groupMode: 'none', sort: 'id', desc: false, pageSize: 25 }), created = page({ groupMode: 'none', sort: 'created', desc: false, pageSize: 25 })
  assert.deepEqual(legacy.items.map((i: any) => i.row?.id), created.items.map((i: any) => i.row?.id)); assert.equal(legacy.sort, 'created')
})

test('30 matching PRs stay on two pages of 25/5 when projects or repositories collapse', async () => {
  for (const split of ['project', 'repository', 'single']) {
    const t = setup()
    for (let i = 1; i <= 30; i++) t.tfs.add({ id: i, ...(i > 20 && split === 'project' ? { project: g(2), repo: g(21) } : i > 20 && split === 'repository' ? { repo: g(12) } : {}) })
    // Nonmatching PRs never contribute to the page count.
    for (let i = 31; i <= 40; i++) t.tfs.add({ id: i, status: 'completed' })
    await t.run('p', {})
    const page = (index: number, collapsed: string[] = []) => t.engine.page('p', { page: { page: index, pageSize: 25, collapsed } }).page
    const base = [page(0), page(1)]
    assert.deepEqual(base.map(p => [p.total, p.pageCount, p.pages, p.page]), [[30,25,2,0], [30,5,2,1]])
    const keys = base[0].groupKeys
    for (const collapsed of [keys, keys.filter(k => k.startsWith('p:')), keys.filter(k => k.startsWith('r:')), keys.slice(0,1), keys.slice(-1)]) {
      for (const index of [0,1]) {
        const result = page(index, collapsed)
        assert.deepEqual([result.total,result.pageCount,result.pages,result.page], [30,index === 0 ? 25 : 5,2,index], split)
        const originalIds = new Set(base[index].items.flatMap(i => i.type === 'row' ? [i.row.id] : []))
        for (const item of result.items) if (item.type === 'row') assert.ok(originalIds.has(item.row.id), 'collapse must not pull PRs from a different page')
        assert.deepEqual(result.groupKeys, keys)
      }
    }
    const expanded = [page(0),page(1)].flatMap(p => p.items.flatMap(i => i.type === 'row' ? [i.row.id] : []))
    assert.equal(expanded.length,30);assert.equal(new Set(expanded).size,30)
    if (split === 'single') {
      const second = page(1)
      for (const item of second.items) if (item.type === 'group') assert.deepEqual([item.group.count,item.group.shown,item.group.continued],[30,5,true])
      const folded = page(1,keys)
      assert.equal(folded.items.length,1)
      const item = folded.items[0];assert.equal(item.type,'group')
      if (item.type === 'group') assert.deepEqual([item.group.count,item.group.shown,item.group.continued,item.group.collapsed],[30,5,true,true])
    }
  }
})

test('all grouping modes, sizes, pinned projects and collapse patterns keep complete stable page membership', async () => {
  for (const mode of ['low','balanced','performance'] as const) {
    const t=setup();t.engine.setMode(mode)
    for (let i=1;i<=237;i++) t.tfs.add({id:i,project:i%3?g(1):g(2),repo:i%3?(i%2?g(11):g(12)):g(21)})
    await t.run('p',{})
    for (const groupMode of ['tree','project','none']) for (const pageSize of [25,50,100]) {
      const getPage=(page:number,collapsed:string[]=[])=>t.engine.page('p',{page:{page,pageSize,groupMode,sort:'id',desc:false,pinned:[g(2)],collapsed}}).page
      const first=getPage(0), pages=first.pages, all:number[]=[]
      for(let page=0;page<pages;page++) {
        const open=getPage(page), rowIds=open.items.flatMap(i=>i.type==='row'?[i.row.id]:[])
        all.push(...rowIds)
        assert.equal(open.pageCount,Math.min(pageSize,237-page*pageSize))
        assert.equal(rowIds.length,open.pageCount)
        for(const folded of [first.groupKeys,first.groupKeys.filter(k=>k.startsWith('p:')),first.groupKeys.filter(k=>k.startsWith('r:')),first.groupKeys.slice(-1)]) {
          const result=getPage(page,folded)
          assert.deepEqual([result.page,result.pages,result.total,result.pageCount],[open.page,pages,237,open.pageCount])
          for(const item of result.items) if(item.type==='row') assert.ok(rowIds.includes(item.row.id))
          for(const item of result.items) if(item.type==='group') {
            assert.ok(item.group.shown>0&&item.group.shown<=item.group.count)
            const original=open.items.find(i=>i.type==='group'&&i.group.key===item.group.key)
            assert.ok(original&&original.type==='group')
            if(original&&original.type==='group') assert.deepEqual([item.group.shown,item.group.continued],[original.group.shown,original.group.continued])
          }
        }
      }
      assert.equal(all.length,237);assert.equal(new Set(all).size,237)
    }
  }
})

test('paging clamps after results shrink, and empty results have no phantom page rows', async () => {
  const t=setup()
  for(let i=1;i<=30;i++)t.tfs.add({id:i})
  const initial=(await t.run('p',{})).done
  const collapsed=initial.page.groupKeys
  t.tfs.prs.splice(5)
  const reduced=(await t.run('p',{}, {page:1,collapsed})).done
  assert.deepEqual([reduced.page.page,reduced.page.pages,reduced.page.total,reduced.page.pageCount],[0,1,5,5])
  const empty=(await t.run('p',{text:'does-not-match'}, {page:99,collapsed})).done
  assert.deepEqual([empty.page.page,empty.page.pages,empty.page.total,empty.page.pageCount,empty.page.items.length],[0,1,0,0,0])
})

test('a selected repository keeps its combined header and continuation when its page is collapsed', async () => {
  const t=setup()
  for(let i=1;i<=30;i++)t.tfs.add({id:i})
  await t.run('p',{project:g(1),repo:g(11)})
  const opts={page:1,pageSize:25,groupMode:'tree'}
  const open=t.engine.page('p',{page:opts}).page
  assert.deepEqual([open.total,open.pages,open.pageCount],[30,2,5])
  assert.equal(open.items[0].type,'group')
  if(open.items[0].type==='group') assert.deepEqual([open.items[0].group.combined,open.items[0].group.continued,open.items[0].group.shown],[true,true,5])
  const folded=t.engine.page('p',{page:{...opts,collapsed:open.groupKeys}}).page
  assert.deepEqual([folded.page,folded.pageCount,folded.pages,folded.items.length],[1,5,2,1])
})

test('large lists: 20,000 PRs, rapid searches and a bounded cache', async () => {
  const t = setup()
  t.engine.setMode('balanced')
  for (let i = 1; i <= 20000; i++) t.tfs.add({ id: i, title: 'feature ' + i + ' ' + (i % 7 ? 'web' : '報表'), status: i % 5 ? 'completed' : 'active', project: i % 2 ? g(1) : g(2), repo: i % 2 ? (i % 3 ? g(11) : g(12)) : g(21), reviewers: [{ id: g(201), vote: 0 }] })
  let started = performance.now()
  const all = (await t.run('p1', { status: 'all' })).done
  const fullMs = performance.now() - started
  assert.equal(all.page.total, 20000)
  started = performance.now()
  for (let i = 0; i < 50; i++) t.q('p1', { status: 'all', text: 'feature ' + (i * 37) })
  const cachedMs = (performance.now() - started) / 50
  await t.engine.wait('p1')
  assert.equal(t.engine.store.size <= 500, true); assert.equal(t.engine.store.bytes <= 3 * 1024 * 1024, true)
  t.engine.setMode('performance')
  await t.run('p1', { status: 'all' })
  assert.equal(t.engine.store.size <= 2000, true); assert.equal(t.engine.store.bytes <= 12 * 1024 * 1024, true)
  t.engine.setMode('low'); assert.equal(t.engine.store.size, 0)
  t.engine.release('p1')
  console.log('[perf] 20,000 PRs full read+page ' + fullMs.toFixed(0) + ' ms; cached search answer ' + cachedMs.toFixed(1) + ' ms/次; cache ' + t.engine.diagnostics().cache.entries + ' rows after low mode')
  assert.equal(cachedMs < 200, true)
})

test('v0.3.1: cachedMatches counts after filtering; a PR number search shows the exact PR early', async () => {
  const t = setup()
  for (let i = 1; i <= 30; i++) t.tfs.add({ id: 200 + i, title: 'PR ' + i })
  t.tfs.add({ id: 123, title: 'PR 1' }); t.tfs.add({ id: 9, title: 'about 123 things' })
  await t.run('p1', {})
  const first = t.q('p1', { text: '123' })
  // v0.3.0 reported every cached row here; now only rows that match the whole query.
  assert.equal(first.cached, first.page.total)
  assert.deepEqual(t.titles(first).sort(), ['PR 1', 'about 123 things'].sort())
  await t.engine.wait('p1')
  // The full read keeps the substring meaning: PR 123 and the title that contains 123.
  assert.deepEqual(t.titles(t.engine.page('p1', {})).sort(), ['PR 1', 'about 123 things'].sort())
  // Not in the cache yet: the single-PR call brings it before the range read ends.
  t.tfs.add({ id: 77777, title: '新 PR' })
  t.tfs.state.delayFor = path => /^\/_apis\/git\/pullrequests\/\d+$/.test(path) ? 0 : 40
  const changed = t.posts.length, ids = t.tfs.idCalls()
  const early = t.q('p1', { text: '#77777' })
  assert.equal(early.page.total, 0)
  await new Promise(r => setTimeout(r, 15))
  assert.equal(t.tfs.idCalls() - ids, 1)
  assert.deepEqual(t.titles(t.engine.page('p1', {})), ['新 PR'])
  assert.equal(t.posts.slice(changed).some(p => p.event === 'view.changed' && p.payload.state === 'loading'), true)
  await t.engine.wait('p1')
  assert.deepEqual(t.titles(t.engine.page('p1', {})), ['新 PR'])
  assert.equal(t.engine.diagnostics().cache.quickIdHits >= 1, true)
  // A number that does not exist costs one call and changes nothing.
  t.tfs.state.delayFor = null
  const none = (await t.run('p1', { text: '#555' })).done
  assert.equal(none.page.total, 0); assert.equal(none.state, 'complete')
})

test('v0.3.1: a forced refresh never joins an older read; a partial read keeps the last full sync time', async () => {
  const t = setup()
  t.tfs.add({ id: 1, title: 'one' }); t.tfs.add({ id: 2, title: 'two', project: g(2), repo: g(21) })
  await t.run('warm', {})
  const synced = (await t.run('p1', {})).done
  assert.notEqual(synced.lastSync, ''); assert.notEqual(synced.syncedAt, '')
  t.tfs.state.delayMs = 30
  t.q('p1', {})
  await new Promise(r => setTimeout(r, 5))
  const before = t.tfs.prCalls()
  t.tfs.add({ id: 3, title: 'three' })
  t.q('p1', {}, {}, true)
  await t.engine.wait('p1')
  assert.equal(t.tfs.prCalls() - before >= 2, true, 'forced refresh reads TFS again')
  assert.deepEqual(t.titles(t.engine.page('p1', {})).sort(), ['one', 'three', 'two'])
  t.tfs.state.delayMs = 0
  t.tick(60000)
  t.tfs.state.fail.add(g(2))
  const partial = (await t.run('p1', {})).done
  assert.equal(partial.state, 'partial')
  assert.equal(partial.lastSync, synced.lastSync, 'a partial read is not a full sync')
  assert.equal(partial.syncedAt, '')
})

test('v0.3.1: an older answer never overwrites a newer one held by every list', async () => {
  const t = setup()
  const pr = t.tfs.add({ id: 5, title: '舊標題' })
  await t.run('p1', {})
  // A slow range read takes TFS's answer before the PR changes; the detail read sees the change.
  t.tfs.state.delayMs = 40
  t.q('p2', { status: 'all' })
  await new Promise(r => setTimeout(r, 5))
  pr.title = '新標題'; pr.commit = 'e'.repeat(40)
  t.tfs.state.delayMs = 0
  t.tick(1000)
  const key = (t.engine.page('p1', {}).page.items.find((i: any) => i.type === 'row') as any).row.key
  const fresh = await t.engine.fetchOne(t.engine.findRow(key)!)
  assert.equal(fresh.pr.title, '新標題')
  await t.engine.wait('p2')
  // Both lists hold the one shared object and it still has the newer data.
  assert.equal(t.titles(t.engine.page('p1', {}))[0], '新標題')
  assert.equal(t.titles(t.engine.page('p2', {}))[0], '新標題')
  assert.equal(t.engine.findRow(key)!.sourceCommit, 'e'.repeat(40))
  const d = t.engine.diagnostics()
  assert.equal(d.lists.uniqueRows, 1); assert.equal(d.lists.liveRows >= 1, true)
})

test('v0.3.1: low mode keeps only the rows a list needs; balanced keeps the range for refining', async () => {
  const t = setup()
  for (let i = 1; i <= 400; i++) t.tfs.add({ id: i, title: (i % 40 ? 'feature ' : '報表 ') + i, status: i % 4 ? 'completed' : 'active' })
  t.engine.setMode('low')
  await t.run('p1', { status: 'all', text: '報表' })
  let d = t.engine.diagnostics()
  assert.equal(d.lists.rowsHeld, 10); assert.equal(d.cache.entries, 0); assert.equal(d.profile.retainRange, false)
  // Two panels on one range share one canonical object per PR.
  await t.run('p2', { status: 'all', text: '報表 4' })
  d = t.engine.diagnostics()
  assert.equal(d.lists.uniqueRows, 10)
  t.engine.release('p1'); t.engine.release('p2')
  assert.equal(t.engine.diagnostics().lists.rowsHeld, 0); assert.equal(t.engine.diagnostics().lists.open, 0)
  t.engine.setMode('balanced')
  await t.run('p3', { status: 'all', text: '報表' })
  assert.equal(t.engine.diagnostics().lists.rowsHeld, 10)
  assert.equal(t.engine.diagnostics().profile.retainRange, true)
})

test('v0.3.1: the detail keeps its PR for the Bot until closed; repositories come from one collection call', async () => {
  const t = setup()
  t.tfs.add({ id: 1, title: 'A' }); t.tfs.add({ id: 2, title: 'Zulu' })
  const done = (await t.run('p1', {})).done
  const key = done.page.items.find((i: any) => i.type === 'row' && i.row.title === 'A').row.key
  await t.engine.detail(key, 'p1')
  assert.deepEqual(t.titles((await t.run('p1', { text: 'zulu' })).done), ['Zulu'])
  t.engine.setMode('low')
  assert.equal(t.engine.findRow(key)?.title, 'A', 'the open detail still has its PR')
  t.engine.unpin('p1')
  t.engine.registry.clear()
  assert.equal(t.engine.findRow(key), undefined)
  const all = await t.engine.repoList('')
  assert.equal(all.length, 3); assert.equal(all.filter(r => r.name === 'web').length, 2)
  const calls = t.tfs.calls.length
  const one = await t.engine.repoList(g(2))
  assert.deepEqual(one.map(r => r.id), [g(21)])
  assert.equal(t.tfs.calls.length, calls, 'served from the collection list')
})


for (const mode of ['low', 'balanced', 'performance'] as const) test(`role/status/creator intersections and stats share the same base in ${mode} mode`, async () => {
  const t = setup(); t.engine.setMode(mode)
  let id = 0
  for (const status of ['active', 'completed', 'abandoned'] as const) for (const creator of [g(101), g(102)]) {
    for (const draft of [false, true]) t.tfs.add({ id: ++id, title: 'target '+id, status, creator, draft, reviewers: [{ id: g(101), vote: 0 }] })
    t.tfs.add({ id: ++id, title: 'target '+id, status, creator, reviewers: [{ id: g(201), vote: -5, isContainer: true }] })
    t.tfs.add({ id: ++id, title: 'target '+id, status, creator, reviewers: [{ id: g(101), vote: 10 }] })
  }
  t.tfs.add({ id: ++id, title: 'excluded text', creator: g(101) })
  t.tfs.add({ id: ++id, title: 'target other repo', repo: g(12) })
  t.tfs.add({ id: ++id, title: 'target other project', project: g(2), repo: g(21) })
  for (const status of ['active', 'completed', 'abandoned', 'all']) for (const creator of ['', g(101), g(102)]) for (const scope of ['all', 'review', 'mine']) {
    const query = { status, creator, scope, project: g(1), repo: g(11), text: 'target', targets: [g(11)] }
    const base = t.tfs.prs.filter(p => p.project === g(1) && p.repo === g(11) && p.title.startsWith('target') && (status === 'all' || p.status === status) && (!creator || p.creator === creator))
    const counts = { all: base.length, mine: base.filter(p => p.creator === g(101)).length, review: base.filter(p => p.status === 'active' && !p.draft && p.reviewers?.some(r => [g(101), g(201)].includes(r.id) && [0,-5].includes(r.vote))).length }
    const result = await t.run('p', query, { groupMode: 'none' })
    for (const phase of [result.first, result.done]) assert.equal(phase.page.total, phase.stats[scope], JSON.stringify(query))
    assert.deepEqual([result.done.stats.all,result.done.stats.mine,result.done.stats.review], [counts.all,counts.mine,counts.review], JSON.stringify(query))
    assert.equal(result.done.page.total, counts[scope as keyof typeof counts])
    for (const item of result.done.page.items) if (item.type === 'row' && (item.row.status !== 'active' || item.row.draft)) assert.equal(item.row.waitingMe, false)
    assert.deepEqual(result.done.query.statuses, status === 'all' ? [] : [status]); assert.deepEqual(result.done.query.creators, creator ? [creator] : [])
  }
  assert.equal(t.tfs.calls.filter(c => /pullrequests$/.test(c.path)).every(c => !c.params['searchCriteria.creatorId'] || [g(101),g(102)].includes(c.params['searchCriteria.creatorId'])), true)
  if (mode === 'low') { assert.equal(t.engine.store.size, 0); t.engine.release('p'); assert.equal(t.engine.diagnostics().lists.rowsHeld, 0) }
})

test('rapid role/status/creator changes cannot be replaced by an older read, including a shared read in another panel', async () => {
  const t = setup()
  t.tfs.add({ id: 1, creator: g(101), status: 'completed', reviewers: [{ id: g(101), vote: 0 }] })
  t.tfs.add({ id: 2, creator: g(102), reviewers: [{ id: g(101), vote: 0 }] })
  await t.engine.context(); await t.engine.projectList()
  t.tfs.state.delayMs = 30
  t.q('other', { status: 'all' })
  const older = t.q('p', { status: 'all', scope: 'mine' })
  const oldWait = t.engine.wait('p')
  for (let i=0; i<100 && !t.tfs.prCalls(); i++) await new Promise(r=>setTimeout(r,1))
  assert.ok(t.tfs.prCalls(), 'old server read has started before switching')
  t.tfs.state.delayMs = 0
  const latest = t.q('p', { status: 'completed', creator: g(102), scope: 'review' })
  await t.engine.wait('p'); await oldWait; await t.engine.wait('other')
  const page = t.engine.page('p', {})
  assert.equal(page.requestId, latest.requestId); assert.equal(page.page.total, 0)
  assert.equal(page.stats.all, 0); assert.equal(page.stats.review, 0)
  assert.deepEqual(page.query.statuses, ['completed']); assert.deepEqual(page.query.creators, [g(102)])
  assert.equal(t.posts.filter(p => p.panel === 'p' && p.event === 'view.changed').every(p => p.payload.requestId !== older.requestId), true)
  assert.equal(t.engine.page('other', {}).page.total, 2)
})

test('fresh detail changes update role counts and list membership together', async () => {
  const t = setup(), pr = t.tfs.add({ id: 1, reviewers: [{ id: g(101), vote: 0 }] })
  const r = (await t.run('p', { status: 'all', scope: 'review' })).done
  const key = r.page.items.find((i: any) => i.type === 'row').row.key
  pr.status = 'completed'; t.tick(1)
  const detail = await t.engine.detail(key, 'p')
  assert.equal(detail.row.waitingMe, false)
  const page = t.engine.page('p', {})
  assert.equal(page.page.total, 0); assert.equal(page.stats.review, 0); assert.equal(page.stats.all, 1)
})


test('creator options include historical-only creators and cannot be poisoned by a low-mode text query', async () => {
  const t=setup();t.engine.setMode('low')
  t.tfs.add({id:1,creator:g(101),title:'visible'})
  t.tfs.add({id:2,creator:g(103),title:'history only',status:'completed'})
  await t.run('p',{text:'visible'})
  const people=await t.engine.peopleList()
  assert.equal(people.state,'complete')
  assert.deepEqual(people.people.map(p=>p.id).sort(),[g(101),g(103)])
})

// ---- Stage 4: PR detail extras (read only for the open detail, each part on its own) ----------------------------------
const keyOf = (done: any) => done.page.items.find((i: any) => i.type === 'row').row.key
const T = (status: string | undefined, extra: any = {}) => ({ id: Math.random(), status, comments: [{ id: 1, commentType: 'text', content: '討論' }, { id: 2, commentType: 'text', content: '回覆' }], ...extra })
test('stage 4 detail: description beyond the safety limit and long reviewer lists are marked, never cut silently', async () => {
  const t = setup()
  const reviewers = Array.from({ length: 230 }, (_, i) => ({ id: g(300 + i), vote: i % 3 ? 0 : 10, isRequired: i === 0, isContainer: i === 1, displayName: '審核者 ' + i }))
  t.tfs.add({ id: 9, description: '# 標題\n' + 'x'.repeat(70000), reviewers })
  const key = keyOf((await t.run('p', {})).done)
  const d = await t.engine.detail(key, 'p')
  assert.equal(d.description.length, 64000); assert.equal(d.descriptionTruncated, true); assert.equal(d.descriptionLength, 70005)
  assert.equal(d.reviewers.length, 200); assert.equal(d.reviewersTotal, 230)
  assert.deepEqual([d.reviewers[0].required, d.reviewers[1].group], [true, true])
  t.tfs.add({ id: 10, description: '短說明' })
  const short = await t.engine.detail(keyOf((await t.run('q', { text: '#10' })).done), 'q')
  assert.equal(short.descriptionTruncated, false); assert.equal(short.description, '短說明')
})
test('stage 4 extras: threads count discussions (not replies), exclude system events and deleted threads, keep unknown statuses apart', async () => {
  const t = setup()
  t.tfs.add({ id: 11, extra: { threads: [
    T('active'), T('pending'), T('fixed'), T('closed'), T('byDesign'), T('wontFix'), T(undefined), T('someNewStatus'),
    T('active', { isDeleted: true }), T('active', { comments: [{ id: 1, isDeleted: true }] }),
    T(undefined, { comments: [{ id: 1, commentType: 'system', content: '已推送' }], properties: { CodeReviewThreadType: { $type: 'System.String', $value: 'RefUpdate' } } }),
    T(undefined, { comments: [{ id: 1, commentType: 'system' }] }),
  ] } })
  const key = keyOf((await t.run('p', {})).done)
  const r = await t.engine.extra(key, 'threads')
  assert.equal(r.state, 'complete')
  assert.deepEqual(r.data, { total: 8, open: 2, resolved: 4, other: 2, system: 2, deleted: 2 })
})
test('stage 4 extras: changed files over pages (folders excluded), commits through continuation tokens, caps marked partial', async () => {
  const t = setup()
  const changes = [...Array.from({ length: 1500 }, (_, i) => ({ changeType: i % 2 ? 'edit' : 'add', item: { path: '/f' + i } })), { changeType: 'add', item: { path: '/dir', isFolder: true } }, { changeType: 'edit, rename', item: { path: '/r' } }, { changeType: 'delete', item: { path: '/d' } }]
  t.tfs.add({ id: 12, extra: { iterations: [{ id: 1 }, { id: 2 }, { id: 3 }], changes, commits: Array.from({ length: 1234 }, (_, i) => ({ commitId: String(i) })) } })
  const key = keyOf((await t.run('p', {})).done)
  const ch = await t.engine.extra(key, 'changes')
  assert.equal(ch.state, 'complete'); assert.equal(ch.data.files, 1502); assert.deepEqual(ch.data.kinds, { add: 750, edit: 750, rename: 1, delete: 1 }); assert.equal(ch.data.iterations, 3)
  const asked = t.tfs.calls.filter(c => c.path.endsWith('/changes'))
  assert.equal(asked.length, 2); assert.equal(asked.every(c => c.path.includes('/iterations/3/changes') && c.params.$compareTo === '0'), true, 'latest iteration against the merge base')
  const cm = await t.engine.extra(key, 'commits')
  assert.equal(cm.state, 'complete'); assert.equal(cm.data.count, 1234)
  assert.equal(t.tfs.calls.filter(c => c.path.endsWith('/commits')).length, 3)
  // More commits than the cap: the count says so instead of looking complete.
  t.tfs.add({ id: 13, extra: { commits: Array.from({ length: 5600 }, (_, i) => ({ commitId: String(i) })) } })
  const big = await t.engine.extra(keyOf((await t.run('q', { text: '#13' })).done), 'commits')
  assert.equal(big.state, 'partial'); assert.equal(big.data.count, 5000)
})
test('stage 4 extras: work items are the PR links only; unreadable ones are marked; links point at the collection', async () => {
  const t = setup()
  t.tfs.add({ id: 14, title: 'PR 修正 #999 與 #888', extra: { workItems: [101, 102, 101], wit: { 101: { 'System.Title': '結帳錯誤', 'System.WorkItemType': 'Bug', 'System.State': 'Active', 'System.TeamProject': 'DEMO-001' } } } })
  const key = keyOf((await t.run('p', {})).done)
  const w = await t.engine.extra(key, 'workItems')
  assert.equal(w.state, 'complete'); assert.equal(w.data.total, 2)
  assert.deepEqual(w.data.items.map((i: any) => [i.id, i.readable, i.title, i.type, i.state]), [[101, true, '結帳錯誤', 'Bug', 'Active'], [102, false, '', '', '']])
  assert.equal(w.data.items[0].web, BASE + '/DEMO-001/_workitems/edit/101'); assert.equal(w.data.items[1].web, BASE + '/_workitems/edit/102')
  assert.equal(w.data.items.some((i: any) => i.id === 999 || i.id === 888), false, 'numbers in the title are not links')
  assert.equal(t.tfs.calls.find(c => c.path === '/_apis/wit/workitems')?.params.errorPolicy, 'omit')
})
test('stage 4 extras: policies use the preview API with the PR artifact; build validation is told apart; failures are never zeros', async () => {
  const t = setup()
  const policy = (status: string, type: string, name: string, extra: any = {}) => ({ status, configuration: { isEnabled: true, isBlocking: true, type: { id: type, displayName: name }, settings: {}, ...extra } })
  t.tfs.add({ id: 15, extra: { policies: [policy('approved', 'fa4e907d-c16b-4a4c-9dfa-4906e5d171dd', '檢閱者數目下限'), policy('rejected', '0609b952-1397-4640-95ec-e00a01b2c241', 'Build', { settings: { displayName: 'CI 建置' } }), policy('queued', 'x', '選用原則', { isBlocking: false }), policy('approved', 'y', '已停用', { isEnabled: false })] } })
  const key = keyOf((await t.run('p', {})).done)
  await t.engine.detail(key, 'p')
  const p = await t.engine.extra(key, 'policies')
  assert.equal(p.state, 'complete')
  assert.deepEqual(p.data.items.map((i: any) => [i.name, i.build, i.status, i.blocking]), [['檢閱者數目下限', false, 'approved', true], ['CI 建置', true, 'rejected', true], ['選用原則', false, 'queued', false]])
  const call = t.tfs.calls.find(c => c.path.endsWith('/_apis/policy/evaluations'))!
  assert.equal(call.params['api-version'], '5.0-preview.1'); assert.equal(call.params.artifactId, 'vstfs:///CodeReview/CodeReviewId/' + g(1) + '/15')
  // No permission, an API this server lacks, or a failure: each is reported as such, with no data (never a 0).
  t.tfs.add({ id: 16, extra: { fail: { policies: 403, workitems: 404, commits: 500, threads: 401 } } })
  const k16 = keyOf((await t.run('q', { text: '#16' })).done)
  const [pol, wi, cm, th] = await Promise.all(['policies', 'workItems', 'commits', 'threads'].map(part => t.engine.extra(k16, part)))
  assert.deepEqual([pol.state, wi.state, cm.state, th.state], ['forbidden', 'unsupported', 'error', 'forbidden'])
  assert.equal([pol, wi, cm, th].every(r => r.data === null), true)
  await assert.rejects(t.engine.extra(k16, 'diff'), /無效的詳情區塊/)
})
test('release check: policy evaluations are read over every $top/$skip page; an incomplete list is partial, never "all passed"', async () => {
  const t = setup()
  const policy = (i: number, status = 'approved') => ({ evaluationId: 'e' + i, status, configuration: { isEnabled: true, isBlocking: true, type: { id: 't' + i, displayName: '原則 ' + i }, settings: {} } })
  t.tfs.add({ id: 31, extra: { policies: [...Array.from({ length: 230 }, (_, i) => policy(i)), policy(230, 'rejected')] } })
  const key = keyOf((await t.run('p', {})).done)
  const p = await t.engine.extra(key, 'policies')
  assert.equal(p.state, 'complete'); assert.equal(p.data.items.length, 231); assert.equal(p.data.items.at(-1).status, 'rejected', 'the record on the last page is not lost')
  const calls = t.tfs.calls.filter(c => c.path.endsWith('/_apis/policy/evaluations'))
  assert.deepEqual(calls.map(c => [c.params.$top, c.params.$skip]), [['100', '0'], ['100', '100'], ['100', '200']])
  // A server that ignores $skip: the same records come back, the rest cannot be read, so the list is partial.
  t.tfs.add({ id: 32, extra: { policiesIgnoreSkip: true, policies: Array.from({ length: 150 }, (_, i) => policy(i)) } })
  const q = await t.engine.extra(keyOf((await t.run('q', { text: '#32' })).done), 'policies')
  assert.equal(q.state, 'partial'); assert.equal(q.data.items.length, 100)
  // Exactly one full page: one more (empty) page proves the end.
  t.tfs.add({ id: 33, extra: { policies: Array.from({ length: 100 }, (_, i) => policy(i)) } })
  const r = await t.engine.extra(keyOf((await t.run('r', { text: '#33' })).done), 'policies')
  assert.equal(r.state, 'complete'); assert.equal(r.data.items.length, 100)
})
test('release check: a pushed PR never reuses the iterations and changed files of its previous version; threads refresh on demand', async () => {
  const t = setup()
  const pr = t.tfs.add({ id: 34, commit: 'a'.repeat(40), extra: { iterations: [{ id: 1 }], changes: [{ changeType: 'add', item: { path: '/a' } }] } })
  const key = keyOf((await t.run('p', {})).done)
  await t.engine.detail(key, 'p')
  const first = await t.engine.extra(key, 'changes')
  assert.deepEqual([first.data.files, first.data.iterations], [1, 1])
  // A push: new source commit, a second iteration with two files.
  pr.commit = 'c'.repeat(40); pr.extra!.iterations = [{ id: 1 }, { id: 2 }]; pr.extra!.changes = [{ changeType: 'add', item: { path: '/a' } }, { changeType: 'edit', item: { path: '/b' } }]
  await t.engine.detail(key, 'p')
  const second = await t.engine.extra(key, 'changes')
  assert.deepEqual([second.data.files, second.data.iterations], [2, 2], 'iterations read again for the new version')
  assert.equal(t.tfs.calls.filter(c => c.path.endsWith('/iterations/2/changes')).length, 1)
  // Same version: no extra call.
  const before = t.tfs.calls.length
  await t.engine.extra(key, 'changes'); await t.engine.extra(key, 'threads')
  const threadCalls = t.tfs.calls.filter(c => c.path.endsWith('/threads')).length
  assert.equal(t.tfs.calls.slice(before).filter(c => /\/(iterations|changes)$/.test(c.path)).length, 0)
  await t.engine.extra(key, 'threads', true)
  assert.equal(t.tfs.calls.filter(c => c.path.endsWith('/threads')).length, threadCalls + 1, 'a manual refresh reads the threads again')
})
test('release check: a repeated commit token, a non-advancing changes page and a failed title read are never shown as complete', async () => {
  const t = setup()
  t.tfs.add({ id: 35, extra: { commitsRepeatToken: true } })
  const key = keyOf((await t.run('p', {})).done)
  const cm = await t.engine.extra(key, 'commits')
  assert.equal(cm.state, 'partial')
  t.tfs.add({ id: 36, extra: { workItems: [5, 6], wit: { 5: { 'System.Title': 'x' } }, fail: { wit: 500 } } })
  const w = await t.engine.extra(keyOf((await t.run('q', { text: '#36' })).done), 'workItems')
  assert.equal(w.data.titleError, true); assert.deepEqual(w.data.items.map((i: any) => [i.id, i.readable, i.failed]), [[5, false, true], [6, false, true]])
})

test('stage 4 extras: threads and iterations are shared with the last-activity read; results are cached; a manual refresh reads again', async () => {
  const t = setup()
  t.tfs.add({ id: 17, extra: { threads: [T('active')], iterations: [{ id: 1, createdDate: '2026-11-05T00:00:00Z' }], changes: [{ changeType: 'add', item: { path: '/a' } }] } })
  const key = keyOf((await t.run('p', {})).done)
  await t.engine.activityOf([key])
  const count = (re: RegExp) => t.tfs.calls.filter(c => re.test(c.path)).length
  assert.deepEqual([count(/\/threads$/), count(/\/iterations$/)], [1, 1])
  await t.engine.extra(key, 'threads'); await t.engine.extra(key, 'changes')
  assert.deepEqual([count(/\/threads$/), count(/\/iterations$/)], [1, 1], 'the detail reuses what the activity read fetched')
  await t.engine.extra(key, 'threads'); await t.engine.extra(key, 'changes')
  assert.equal(count(/\/changes$/), 1, 'unchanged PR: answered from the cache')
  await t.engine.extra(key, 'threads', true); await t.engine.extra(key, 'changes', true)
  assert.deepEqual([count(/\/threads$/), count(/\/iterations$/), count(/\/changes$/)], [2, 2, 2])
  // Concurrent requests for the same part share one call.
  t.tfs.add({ id: 18 }); const k18 = keyOf((await t.run('q', { text: '#18' })).done)
  await Promise.all([t.engine.extra(k18, 'commits'), t.engine.extra(k18, 'commits')])
  assert.equal(t.tfs.calls.filter(c => c.path.includes('/pullrequests/18/commits')).length, 1)
})

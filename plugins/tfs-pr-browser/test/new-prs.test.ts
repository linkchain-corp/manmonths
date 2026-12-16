// v0.8.3 new PR tracking: the worker's tracker with the real sync engine over the fake TFS and a real SQLite file in a
// temporary folder. Never the real TFS or the real data center. Data is fictional.
import { assert, test } from 'orca/testing'
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setBase, normalize, queryOf } from '../src/core'
import { SyncEngine } from '../src/sync'
import { NewPrTracker, TRACK_FILE, RETENTION } from '../src/new-prs'
import { buildPage, pageOptionsOf } from '../src/view'
import { sqliteModule } from '../src/review-store'
import { DataCenter } from '../src/data-center'
import { fakeTfs, g } from './testkit'
import { removeTemp } from './temp-dir'

const BASE = 'https://tfs.example.com/tfs/DefaultCollection'
const T0 = Date.parse('2026-12-01T00:00:00Z')
const at = (min: number) => new Date(T0 + min * 60000).toISOString()

function world(opts: { mode?: 'low' | 'balanced' } = {}) {
  setBase(BASE)
  const dir = mkdtempSync(join(tmpdir(), 'tfspr-new-')), file = join(dir, 'pr-logs', TRACK_FILE)
  const clock = { now: T0 }, changes: any[] = []
  const tfs = fakeTfs(BASE)
  const state = { file, paused: false }
  const makeTracker = () => new NewPrTracker({ file: () => state.file, paused: () => state.paused, now: () => clock.now, changed: i => changes.push(i) })
  const makeEngine = (tracker: NewPrTracker) => { const e = new SyncEngine({ get: tfs.get, now: () => clock.now, tracker }); if (opts.mode) e.setMode(opts.mode); return e }
  let tracker = makeTracker(), engine = makeEngine(tracker)
  const run = async (panel: string, query: any = {}, page: any = {}, origin = '') => {
    engine.query(panel, { requestId: String(Math.random()), query: { scope: 'all', statuses: ['active'], ...query }, page, force: true, ...(origin ? { origin } : {}) })
    await engine.wait(panel)
    return engine.page(panel, { page })
  }
  const rows = (r: any) => r.page.items.filter((i: any) => i.type === 'row').map((i: any) => i.row)
  const newIds = (r: any) => rows(r).filter((x: any) => x.isNew).map((x: any) => x.id).sort((a: number, b: number) => a - b)
  return {
    dir, file, clock, tfs, state, changes, run, rows, newIds,
    get tracker() { return tracker }, get engine() { return engine },
    /** Orca restarted: a new worker (tracker and engine) over the same file. */
    restart() { tracker = makeTracker(); engine = makeEngine(tracker) },
    tick(min: number) { clock.now += min * 60000 },
    close() { removeTemp(dir) },
  }
}
const sqlite = sqliteModule()
const tableRows = (file: string, sql: string) => { const db = new sqlite.DatabaseSync(file, { readOnly: true }); try { return db.prepare(sql).all() as any[] } finally { db.close() } }

test('v0.8.3 首次安裝／舊版升級：第一次成功同步建立基準，既有 PR 一律不是 NEW；之後新建立的 PR 標記 NEW', async () => {
  const w = world()
  try {
    w.tfs.add({ id: 1, created: at(-600) }); w.tfs.add({ id: 2, repo: g(12), created: at(-10) }); w.tfs.add({ id: 3, project: g(2), repo: g(21), created: at(-1) })
    assert.equal(existsSync(w.file), false, 'no tracking file before the first sync (an upgrade starts here)')
    const first = await w.run('p')
    assert.deepEqual(w.newIds(first), [], 'existing PRs are never new'); assert.equal(first.page.newTotal, 0)
    const d = w.tracker.diagnostics()
    assert.equal(d.state, 'ready'); assert.equal(d.scopes, 2, 'one baseline per project read'); assert.equal(d.records, 0)
    assert.deepEqual(tableRows(w.file, 'SELECT scope FROM coverage ORDER BY scope').map(r => r.scope), ['p:' + g(1), 'p:' + g(2)])
    // A PR created after the baseline.
    w.tick(5); w.tfs.add({ id: 4, created: at(4) })
    const second = await w.run('p')
    assert.deepEqual(w.newIds(second), [4]); assert.equal(second.page.newTotal, 1)
    const groups = second.page.items.filter((i: any) => i.type === 'group').map((i: any) => [i.group.level, i.group.label, i.group.fresh])
    assert.deepEqual(groups, [['project', 'DEMO-001', 1], ['repo', 'api', 0], ['repo', 'web', 1], ['project', 'DEMO-002', 0], ['repo', 'web', 0]])
    const rec = tableRows(w.file, 'SELECT * FROM new_prs')
    assert.equal(rec.length, 1); assert.equal(rec[0].pr_id, 4); assert.equal(rec[0].read_at, null); assert.equal(rec[0].notify_state, 'skipped', 'v0.8.4: a panel read never waits for a notification')
    assert.equal(rec[0].pr_key, 'c|'.replace('c', g(900)) + g(1) + '|' + g(11) + '|4', 'the existing unique PR key (collection|project|repository|id)')
    assert.equal(w.changes.at(-1).added, 1, 'panels are told')
  } finally { w.close() }
})

test('v0.8.3 搜尋、篩選、分頁、切換專案、排序、清除快取、重新載入與重新啟動都不會誤判，未讀 NEW 保留', async () => {
  const w = world()
  try {
    for (let i = 1; i <= 6; i++) w.tfs.add({ id: i, created: at(-100 + i) })
    w.tfs.add({ id: 50, status: 'completed', created: at(-5000), closed: at(-4000) })
    w.tfs.add({ id: 60, project: g(2), repo: g(21), created: at(-50) })
    await w.run('p')
    w.tick(10); w.tfs.add({ id: 7, created: at(9) })
    assert.deepEqual(w.newIds(await w.run('p')), [7])
    // Search, a status filter that shows old completed PRs, a project switch, paging and sorting.
    assert.deepEqual(w.newIds(await w.run('p', { text: 'PR 3' })), [])
    assert.deepEqual(w.newIds(await w.run('p', { statuses: [] })), [7], 'old completed PR 50 is not new')
    assert.deepEqual(w.newIds(await w.run('p', { projects: [g(2)] })), [])
    let seen: number[] = []
    for (let page = 0; page < 4; page++) { const r = await w.run('p', {}, { pageSize: 25, page, sort: 'title', desc: false }); seen.push(...w.newIds(r)) }
    assert.deepEqual([...new Set(seen)], [7])
    const p2 = w.engine.page('p', { page: { pageSize: 25, sort: 'created', desc: false } })
    assert.deepEqual(w.newIds(p2), [7])
    // Cleared caches, a reloaded panel (released list) and a restarted Orca.
    w.engine.clearCaches(); w.engine.release('p')
    assert.deepEqual(w.newIds(await w.run('p2')), [7])
    w.restart()
    assert.deepEqual(w.newIds(await w.run('p')), [7], 'restart keeps the unread mark')
    assert.equal(w.tracker.diagnostics().records, 1)
  } finally { w.close() }
})

test('v0.8.3 Push、活動時間更新、狀態變更不會重新標記；完成或放棄後不再顯示，重新開啟也不會再是 NEW', async () => {
  const w = world()
  try {
    w.tfs.add({ id: 1, created: at(-100) })
    await w.run('p')
    w.tick(5); const a = w.tfs.add({ id: 2, created: at(3) }), b = w.tfs.add({ id: 3, created: at(4) })
    assert.deepEqual(w.newIds(await w.run('p')), [2, 3])
    // Read one, then push and update activity on every PR.
    const row2 = w.engine.findRow(w.rows(await w.run('p')).find((x: any) => x.id === 2).key)!
    assert.equal(w.tracker.markRead({ prs: [row2] }, 'detail'), 1)
    a.commit = 'c'.repeat(40); b.commit = 'd'.repeat(40); a.extra = { threads: [{ lastUpdatedDate: at(20) }] }
    w.tfs.add({ id: 1000, created: at(-1000) })
    w.tick(30)
    assert.deepEqual(w.newIds(await w.run('p')), [3], 'a push or activity never marks again; PR 1000 is old')
    // Completed: no NEW (also with every status shown); reactivated: still not NEW.
    b.status = 'completed'; b.closed = at(40)
    const all = await w.run('p', { statuses: [] })
    assert.deepEqual(w.newIds(all), []); assert.equal(w.rows(all).find((x: any) => x.id === 3).status, 'completed')
    const rec = w.tracker.record(w.rows(all).find((x: any) => x.id === 3).key)!
    assert.equal(rec.status, 'completed'); assert.notEqual(rec.retiredAt, null, 'record kept (retired), not deleted')
    b.status = 'active'; b.closed = ''
    assert.deepEqual(w.newIds(await w.run('p')), [], 'a status change back never marks again')
    // An unread new PR that left the active list (deleted / closed while only active PRs were read) is retired as gone.
    w.tick(1); const c = w.tfs.add({ id: 4, created: at(35) })
    assert.deepEqual(w.newIds(await w.run('p')), [4])
    w.tfs.prs.splice(w.tfs.prs.indexOf(c), 1); w.tick(1)
    await w.run('p')
    assert.equal(w.tracker.unread().length, 0); assert.equal(w.tracker.diagnostics().retired, 2)
  } finally { w.close() }
})

test('v0.8.3 不同查詢範圍：只讀部分建立者或已完成狀態的讀取，不會把未出現的新 PR 當成已結束；一般搜尋不開啟資料庫', async () => {
  const w = world()
  try {
    w.tfs.add({ id: 1, created: at(-100) })
    await w.run('p')
    w.tick(5); w.tfs.add({ id: 2, created: at(3), creator: g(102) })
    assert.deepEqual(w.newIds(await w.run('p')), [2])
    await w.run('p', { creators: [g(103)] })
    await w.run('p', { statuses: ['completed'] })
    assert.deepEqual(w.tracker.unread().map(r => r.id), [2], 'a narrower read proves nothing gone')
    const commits = w.tracker.stats.commits
    await w.run('p', { text: 'PR' }); await w.run('p', { text: 'PR 2' })
    assert.equal(w.tracker.stats.commits, commits, 'nothing to change: no file access')
    assert.deepEqual(w.newIds(await w.run('p', { text: 'PR 2' })), [2])
  } finally { w.close() }
})

test('v0.8.3 新增監控範圍：第一次讀到的專案或存放庫只建立基準，不會把既有 PR 全部判定為 NEW', async () => {
  const w = world()
  try {
    w.tfs.add({ id: 1, created: at(-100) }); w.tfs.add({ id: 2, repo: g(12), created: at(-100) })
    // Only repository web is watched first (a project link / range).
    await w.run('p', { targets: [g(11)] })
    assert.deepEqual(w.tracker.diagnostics().scopes, 1)
    w.tick(10)
    // PRs created meanwhile: in the watched repository (new) and in scopes never read before (not new: their first read).
    w.tfs.add({ id: 3, created: at(5) }); w.tfs.add({ id: 4, repo: g(12), created: at(5) }); w.tfs.add({ id: 5, project: g(2), repo: g(21), created: at(5) })
    assert.deepEqual(w.newIds(await w.run('p')), [3], 'api (via project DEMO-001) and DEMO-002 start watching now')
    w.tick(10); w.tfs.add({ id: 6, repo: g(12), created: at(15) }); w.tfs.add({ id: 7, project: g(2), repo: g(21), created: at(16) })
    assert.deepEqual(w.newIds(await w.run('p')), [3, 6, 7])
  } finally { w.close() }
})

test('v0.8.3 同步失敗或部分成功：失敗的專案不建立基準、不新增或覆蓋紀錄；取消的讀取不使用', async () => {
  const w = world()
  try {
    w.tfs.add({ id: 1, created: at(-100) }); w.tfs.add({ id: 2, project: g(2), repo: g(21), created: at(-100) })
    // First sync: DEMO-001 fails. Only DEMO-002 gets a baseline.
    w.tfs.state.fail.add(g(1))
    const partial = await w.run('p')
    assert.equal(partial.state, 'partial'); assert.equal(w.tracker.diagnostics().scopes, 1)
    w.tick(10); w.tfs.add({ id: 3, created: at(5) }); w.tfs.add({ id: 4, project: g(2), repo: g(21), created: at(5) })
    const again = await w.run('p')
    assert.deepEqual(w.newIds(again), [4], 'a failed project never marks (nor baselines)')
    // DEMO-001 recovers: its first complete read sets the baseline, so PR 3 (created while it failed) is not new.
    w.tfs.state.fail.clear(); w.tick(1)
    assert.deepEqual(w.newIds(await w.run('p')), [4])
    // A later failure of DEMO-001 keeps everything stored as it was.
    w.tick(1); w.tfs.add({ id: 5, created: at(13) }); w.tfs.state.fail.add(g(1))
    const before = tableRows(w.file, 'SELECT pr_key, read_at, retired_at, status FROM new_prs ORDER BY pr_key')
    await w.run('p')
    assert.deepEqual(tableRows(w.file, 'SELECT pr_key, read_at, retired_at, status FROM new_prs ORDER BY pr_key'), before, 'nothing overwritten, PR 4 not retired by a failed read')
    // Everything fails: an error, nothing changes.
    w.tfs.state.fail.add(g(2)); await w.run('p')
    assert.deepEqual(tableRows(w.file, 'SELECT pr_key, read_at, retired_at, status FROM new_prs ORDER BY pr_key'), before)
    w.tfs.state.fail.clear()
    // A cancelled read (released list) hands over nothing.
    w.tfs.state.delayMs = 30
    w.engine.query('x', { requestId: '1', query: { scope: 'all', statuses: ['active'] }, force: true })
    w.engine.release('x'); await new Promise(r => setTimeout(r, 60)); w.tfs.state.delayMs = 0
    assert.equal(w.tracker.unread().map(r => r.id).includes(5), false)
    assert.deepEqual(w.newIds(await w.run('p')), [4, 5])
  } finally { w.close() }
})

test('v0.8.3 低記憶體模式與文字搜尋：追蹤看整個讀取範圍，不只清單保留的列；分頁讀取完整才使用', async () => {
  const w = world({ mode: 'low' })
  try {
    for (let i = 1; i <= 600; i++) w.tfs.add({ id: i, created: at(-1000 + i) })
    await w.run('p', { text: 'PR 1' })
    w.tick(5); w.tfs.add({ id: 601, created: at(3), title: '不相干標題' })
    const r = await w.run('p', { text: 'PR 1' })
    assert.equal(r.page.newTotal, 0, 'not in this search')
    assert.deepEqual(w.tracker.unread().map(x => x.id), [601], 'recognised from rows the list did not keep')
    assert.deepEqual(w.newIds(await w.run('p', { text: '不相干' })), [601])
    // 601 rows with a 250-row page size: several pages, all needed.
    assert.equal(w.tfs.calls.filter(c => /pullrequests$/.test(c.path) && c.params.$skip === '500').length > 0, true)
  } finally { w.close() }
})

test('v0.8.3 已讀：開啟詳情標記單筆、目前清單或整個 Collection；尚未記錄的新 PR 開啟後不會再出現 NEW', async () => {
  const w = world()
  try {
    w.tfs.add({ id: 1, created: at(-100) }); w.tfs.add({ id: 2, project: g(2), repo: g(21), created: at(-100) })
    await w.run('p')
    w.tick(5); w.tfs.add({ id: 3, created: at(3) }); w.tfs.add({ id: 4, created: at(4) }); w.tfs.add({ id: 5, project: g(2), repo: g(21), created: at(4) })
    await w.run('p')
    // List scope: only the NEW PRs of this panel's list (search and filters, every page).
    await w.run('p', { projects: [g(1)] })
    assert.deepEqual(w.engine.newRows('p').map(p => p.id).sort(), [3, 4])
    assert.equal(w.tracker.markRead({ prs: w.engine.newRows('p') }, 'list'), 2)
    assert.deepEqual(w.tracker.unread().map(r => r.id), [5])
    assert.deepEqual(tableRows(w.file, "SELECT pr_id, read_via FROM new_prs WHERE read_at IS NOT NULL ORDER BY pr_id").map(r => [r.pr_id, r.read_via]), [[3, 'list'], [4, 'list']])
    // All: every unread record of the collection.
    assert.equal(w.tracker.markRead({ keys: w.tracker.unread(g(900)).map(r => r.key) }, 'all'), 1)
    assert.equal(w.tracker.unread().length, 0)
    // A new PR found by its number (one-PR read) and opened before any list read recorded it.
    w.tick(5); w.tfs.add({ id: 6, created: at(9) })
    const pr6 = normalize({ repository: { id: g(11), name: 'web', project: { id: g(1) } }, pullRequestId: 6, status: 'active', createdBy: { id: g(102) }, creationDate: at(9) }, { id: g(1), name: 'DEMO-001', description: '' }, g(900), w.clock.now)
    assert.equal(w.tracker.markRead({ prs: [pr6] }, 'detail'), 1)
    assert.deepEqual(w.newIds(await w.run('p')), [], 'opened before it was recorded: never NEW')
    assert.equal(tableRows(w.file, 'SELECT notify_state FROM new_prs WHERE pr_id = 6')[0].notify_state, 'skipped')
    // Marking again changes nothing.
    assert.equal(w.tracker.markRead({ prs: [pr6] }, 'detail'), 0)
  } finally { w.close() }
})

test('v0.8.3 資料庫忙碌或資料中心切換中：寫入延後、不覆蓋；已讀標記保留在記憶體，之後寫入', async () => {
  const w = world()
  try {
    w.tfs.add({ id: 1, created: at(-100) })
    await w.run('p')
    w.tick(5); w.tfs.add({ id: 2, created: at(3) })
    // Another process holds the write lock: the commit is skipped (nothing half-written), memory follows the file.
    const lock = new sqlite.DatabaseSync(w.file); lock.exec('BEGIN EXCLUSIVE')
    await w.run('p')
    assert.equal(w.tracker.unread().length, 0); assert.match(w.tracker.diagnostics().lastError!.code, /busy/)
    lock.exec('ROLLBACK'); lock.close()
    assert.deepEqual(w.newIds(await w.run('p')), [2], 'found again by the next sync (creation time rule)')
    // The data center is switching: no write; a read mark waits in memory (hidden at once) and is written later.
    w.state.paused = true
    const row = w.engine.findRow(w.tracker.unread()[0].key)!
    w.tracker.markRead({ prs: [row] }, 'detail')
    assert.equal(w.tracker.isNew(row), false, 'hidden at once')
    assert.equal(tableRows(w.file, 'SELECT read_at FROM new_prs')[0].read_at, null, 'not written while switching')
    w.state.paused = false
    w.tick(1); await w.run('p')
    assert.notEqual(tableRows(w.file, 'SELECT read_at FROM new_prs')[0].read_at, null, 'written with the next commit')
    // The data center unavailable: nothing happens, nothing throws; available again: works on.
    w.state.file = ''
    w.tick(1); w.tfs.add({ id: 3, created: at(8) })
    const off = await w.run('p')
    assert.equal(off.state, 'complete'); assert.deepEqual(w.newIds(off), []); assert.equal(w.tracker.state, 'unavailable')
    w.state.file = w.file
    assert.deepEqual(w.newIds(await w.run('p')), [3])
  } finally { w.close() }
})

test('v0.8.3 紀錄保存期限：舊的已讀或已完成紀錄清除後提高存放庫下限，不會再被判定為新 PR', async () => {
  const w = world()
  try {
    w.tfs.add({ id: 1, created: at(-100) })
    await w.run('p')
    w.tick(5); w.tfs.add({ id: 2, created: at(3) })
    await w.run('p')
    w.tracker.markRead({ keys: w.tracker.unread().map(r => r.key) }, 'all')
    w.tick((RETENTION.readDays + 1) * 1440)
    await w.run('p')
    assert.equal(tableRows(w.file, 'SELECT COUNT(*) AS n FROM new_prs')[0].n, 0, 'record removed')
    assert.equal(tableRows(w.file, 'SELECT floor_at FROM floors')[0].floor_at, Date.parse(at(3)))
    assert.deepEqual(w.newIds(await w.run('p')), [], 'never new again')
  } finally { w.close() }
})

test('v0.8.3 v0.8.4 介接：新 PR 事件（寫入成功後）與通知狀態欄位', async () => {
  const w = world()
  try {
    w.tfs.add({ id: 1, created: at(-100) })
    const events: any[] = []
    const off = w.tracker.onNew(e => events.push(e))
    await w.run('p')
    assert.equal(events.length, 0, 'the baseline announces nothing')
    w.tick(5); w.tfs.add({ id: 2, created: at(3), title: '新功能' }); w.tfs.add({ id: 3, created: at(4), status: 'completed', closed: at(4) })
    await w.run('p', { statuses: [] }, {}, 'background')
    assert.equal(events.length, 1); assert.equal(events[0].origin, 'background'); assert.deepEqual(events[0].records.map((r: any) => r.id), [2], 'created and closed between reads: recorded, not announced')
    assert.equal(events[0].rows[0].title, '新功能', 'the PR as read, for a notification text (never stored)')
    assert.deepEqual(w.tracker.pendingNotifications().map(r => r.id), [2])
    assert.equal(w.tracker.markNotified([events[0].records[0].key]), 1)
    assert.deepEqual(w.tracker.pendingNotifications(), [])
    assert.equal(tableRows(w.file, 'SELECT notify_state FROM new_prs WHERE pr_id = 2')[0].notify_state, 'sent')
    assert.deepEqual(tableRows(w.file, 'SELECT name FROM pragma_table_info(\'new_prs\') ORDER BY cid').map(r => r.name), ['pr_key', 'collection', 'project_id', 'repo_id', 'pr_id', 'created_at', 'first_seen_at', 'read_at', 'read_via', 'status', 'retired_at', 'notify_state', 'notified_at'], 'no title, description or person is stored')
    off()
  } finally { w.close() }
})

test('v0.8.3 不同 TFS Collection 分開追蹤；不屬於本 Collection 或格式不符的資料庫不會被改寫', async () => {
  const w = world()
  try {
    w.tfs.add({ id: 1, created: at(-100) })
    await w.run('p')
    w.tick(5); w.tfs.add({ id: 2, created: at(3) })
    await w.run('p')
    assert.deepEqual(w.tracker.unread(g(900)).map(r => r.id), [2]); assert.deepEqual(w.tracker.unread(g(901)), [])
    // Another collection (instance id) with the same project and repository ids: its own baseline, nothing new at first.
    w.tfs.state.instance = g(901); w.engine.reset()
    assert.deepEqual(w.newIds(await w.run('p')), [])
    assert.equal(tableRows(w.file, 'SELECT COUNT(DISTINCT collection) AS n FROM coverage')[0].n, 2)
    // A foreign file at the tracking path: refused, never rewritten; lists keep working.
    const other = join(w.dir, 'foreign.sqlite'), db = new sqlite.DatabaseSync(other); db.exec('PRAGMA application_id = 12345; CREATE TABLE x (a)'); db.close()
    w.state.file = other; w.tracker.invalidate()
    const r = await w.run('p')
    assert.equal(r.state, 'complete'); assert.equal(w.tracker.state, 'error'); assert.match(w.tracker.diagnostics().lastError!.code, /foreign_database/)
    assert.deepEqual(tableRows(other, "SELECT name FROM sqlite_master WHERE type = 'table'").map(x => x.name), ['x'])
  } finally { w.close() }
})

test('v0.8.3 view：只看新 PR 只篩選不改變排序；群組數量含所有頁與收合群組；混合清單', () => {
  setBase(BASE)
  const mk = (id: number, p: string, r: string, repo: string, created: string) => normalize({ repository: { id: r, name: repo, project: { id: p } }, pullRequestId: id, status: 'active', createdBy: { id: g(101) }, title: 'T' + id, creationDate: created }, { id: p, name: p === g(1) ? 'A' : 'B', description: '' }, 'c', 0)
  const prs = [mk(1, g(1), g(11), 'a1', at(1)), mk(2, g(1), g(12), 'a2', at(2)), mk(3, g(2), g(21), 'b1', at(3)), mk(4, g(1), g(11), 'a1', at(4)), mk(5, g(1), g(11), 'a1', at(5))]
  const fresh = new Set([2, 4, 5])
  const page = (o: any) => buildPage(prs, queryOf({ status: 'active' }), '', [], pageOptionsOf({ sort: 'created', desc: true, ...o }), () => undefined, () => false, undefined, pr => fresh.has(pr.id))
  const ids = (p: any) => p.items.filter((i: any) => i.type === 'row').map((i: any) => i.row.id)
  const all = page({}), only = page({ onlyNew: true })
  assert.deepEqual(ids(all), [5, 4, 1, 2, 3]); assert.deepEqual(ids(only), [5, 4, 2], 'same order, NEW only')
  assert.equal(all.newTotal, 3); assert.equal(only.newTotal, 3); assert.equal(only.total, 3); assert.equal(only.onlyNew, true)
  const fr = (p: any) => p.items.filter((i: any) => i.type === 'group').map((i: any) => i.group.label + ':' + i.group.fresh)
  assert.deepEqual(fr(all), ['A:3', 'a1:2', 'a2:1', 'B:0', 'b1:0'])
  // Page 2 of 2-row pages and a collapsed project still count the whole group.
  assert.deepEqual(fr(page({ pageSize: 25, collapsed: ['p:' + g(1)] })), ['A:3', 'B:0', 'b1:0'])
  const p1 = buildPage(prs, queryOf({ status: 'active' }), '', [], { ...pageOptionsOf({ sort: 'created' }), pageSize: 2 as any }, () => undefined, () => false, undefined, pr => fresh.has(pr.id))
  assert.equal(p1.items.find((i: any) => i.type === 'group')!.group.fresh, 3)
  assert.deepEqual(page({ groupMode: 'none' }).items.filter((i: any) => i.type === 'row' && i.row.isNew).map((i: any) => i.row.id), [5, 4, 2])
  // Without a tracker nothing is new.
  assert.equal(buildPage(prs, queryOf({ status: 'active' }), '', [], pageOptionsOf({}), () => undefined, () => false).newTotal, 0)
})

test('v0.8.3 資料中心搬移帶著追蹤資料庫；審核歷程的備份與還原不碰它', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tfspr-dcnew-')), env = { LOCALAPPDATA: join(tmp, 'Local') }
  const storage = new Map<string, any>()
  try {
    const dc = new DataCenter({ env, version: '0.8.3', storage: { get: async k => storage.get(k) ?? null, set: async (k, v) => { storage.set(k, v) } }, settings: { get: async () => null } })
    await dc.init()
    setBase(BASE)
    const file = () => { const d = dc.ready && !dc.busy ? dc.dir('reviewHistory') : ''; return d ? join(d, TRACK_FILE) : '' }
    const tfs = fakeTfs(BASE)
    let now = T0
    const tracker = new NewPrTracker({ file, paused: () => dc.changing, now: () => now })
    const engine = new SyncEngine({ get: tfs.get, now: () => now, tracker })
    const run = async () => { engine.query('p', { requestId: String(Math.random()), query: { scope: 'all', statuses: ['active'] }, force: true }); await engine.wait('p'); return engine.page('p', {}) }
    tfs.add({ id: 1, created: at(-100) }); await run()
    now += 5 * 60000; tfs.add({ id: 2, created: at(3) }); await run()
    assert.equal(existsSync(join(dc.dir('reviewHistory'), TRACK_FILE)), true, 'next to the review history')
    assert.equal(readdirSync(dc.dir('reviewHistory')).some(n => /pr-tracking\.sqlite-wal$/.test(n)), false, 'closed after each write (no live WAL)')
    const target = join(tmp, '新的 資料中心')
    const r = await dc.switchTo(target, 'migrate', () => '')
    assert.equal(r.ok, true)
    tracker.invalidate()
    assert.equal(file().startsWith(target), true)
    const p = await run()
    assert.deepEqual(p.page.items.filter((i: any) => i.type === 'row' && i.row.isNew).map((i: any) => i.row.id), [2], 'the unread mark moved with the data center')
  } finally { removeTemp(tmp) }
})

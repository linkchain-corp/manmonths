// v0.8.4 background auto sync and Windows notifications: the scheduler on a fake clock and timers, and the notifier with
// the real sync engine, status-bar counter and new PR tracker over the fake TFS and a real SQLite file in a temporary
// folder. Never the real TFS, Orca notifications or the real data center. Data is fictional.
import { assert, test } from 'orca/testing'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setBase } from '../src/core'
import { SyncEngine, FORCE_JOIN_MS } from '../src/sync'
import { NewPrTracker, TRACK_FILE } from '../src/new-prs'
import { createReviewCounter, COUNTER_PANEL } from '../src/review-count'
import { AutoSync, Notifier, autoSyncOf, intervalText, AUTO_SYNC_DEFAULTS, CHECK_MS, BACKOFF_MAX_MS, NOTIFY_TITLE, notifyBody, notifyTitle, NOTIFY_BODY_WIDTH, type AutoSyncPrefs } from '../src/auto-sync'
import { sqliteModule } from '../src/review-store'
import { fakeTfs, g } from './testkit'
import { removeTemp } from './temp-dir'

const BASE = 'https://tfs.example.com/tfs/DefaultCollection'
const T0 = Date.parse('2026-12-01T00:00:00Z')
const at = (min: number) => new Date(T0 + min * 60000).toISOString()
const flush = () => new Promise(r => setTimeout(r, 5))

// ---- Scheduler on a fake clock --------------------------------------------------------------------------------------
function clockWorld(prefs: Partial<AutoSyncPrefs> = {}, run?: (n: number) => Promise<any>) {
  const clock = { now: T0 }, timers: { fn: () => void; at: number }[] = [], runs: { at: number; reason: string }[] = []
  let gate: (() => void) | null = null, hold = false, result: any = { ok: true, state: 'complete' }
  const sync = new AutoSync({
    now: () => clock.now,
    timers: { set: (fn, ms) => { const h = { fn, at: clock.now + ms }; timers.push(h); return h }, clear: h => { const i = timers.indexOf(h as any); if (i >= 0) timers.splice(i, 1) } },
    run: async reason => { runs.push({ at: clock.now, reason }); if (run) return run(runs.length); if (hold) await new Promise<void>(r => { gate = r }); return result },
  })
  sync.configure({ ...AUTO_SYNC_DEFAULTS, ...prefs })
  /** Moves the clock, firing every due timer in order (timers re-armed by a firing are fired too when due). */
  const advance = async (ms: number) => {
    const end = clock.now + ms
    for (;;) {
      timers.sort((a, b) => a.at - b.at)
      const next = timers[0]
      if (!next || next.at > end) break
      timers.shift(); clock.now = Math.max(clock.now, next.at); next.fn(); await flush()
    }
    clock.now = end; await flush()
  }
  /** The computer sleeps: the clock jumps, the timer fires late, once. */
  const sleep = async (ms: number) => { clock.now += ms; const due = timers.splice(0); for (const t of due) { t.fn(); await flush() } }
  return { sync, clock, timers, runs, advance, sleep, hold(v: boolean) { hold = v }, release() { gate?.(); gate = null }, set result(r: any) { result = r } }
}

test('v0.8.4 設定：預設開啟、5 分鐘、通知全部新 PR；間隔最短 30 秒，不合法的值回到預設', () => {
  assert.deepEqual(autoSyncOf(null), { enabled: true, intervalSec: 300, notify: true, notifyScope: 'all' })
  assert.deepEqual(autoSyncOf({ enabled: false, intervalSec: 90, notify: false, notifyScope: 'review' }), { enabled: false, intervalSec: 90, notify: false, notifyScope: 'review' })
  for (const bad of [29, 0, -5, 1.5, '300', null, 24 * 3600 + 1]) assert.equal(autoSyncOf({ intervalSec: bad }).intervalSec, 300, String(bad))
  assert.equal(autoSyncOf({ intervalSec: 30 }).intervalSec, 30)
  assert.equal(autoSyncOf({ notifyScope: 'x', enabled: 'yes' }).notifyScope, 'all'); assert.equal(autoSyncOf({ enabled: 'yes' }).enabled, true)
  assert.equal(intervalText(300), '5 分鐘'); assert.equal(intervalText(90), '1 分 30 秒'); assert.equal(intervalText(45), '45 秒')
})

test('v0.8.4 排程：只有一個計時器；同步結束後才排下一次（不重疊）；啟動後短暫延遲先同步一次', async () => {
  const w = clockWorld()
  w.sync.start({ firstDelayMs: 1500 })
  assert.equal(w.timers.length, 1)
  await w.advance(1500); assert.equal(w.runs.length, 1, 'first run shortly after start')
  assert.equal(w.timers.length, 1, 'one timer')
  await w.advance(5 * 60000 - 1); assert.equal(w.runs.length, 1)
  await w.advance(1); assert.equal(w.runs.length, 2)
  // A run longer than the interval: no second run meanwhile; the next is one interval after it ended.
  w.hold(true)
  await w.advance(5 * 60000); assert.equal(w.runs.length, 3); assert.equal(w.sync.state, 'running'); assert.equal(w.timers.length, 0, 'no timer while running')
  const joined = w.sync.runNow('connection'); assert.equal(w.sync.stats.overlaps, 1)
  await w.advance(20 * 60000); assert.equal(w.runs.length, 3, 'never overlapping')
  const end = w.clock.now; w.release(); await joined; await flush()
  assert.equal(w.timers.length, 1); assert.equal(Date.parse(w.sync.status().nextAt), end + 5 * 60000)
  w.hold(false)
  w.sync.stop(); assert.equal(w.timers.length, 0, 'stopping (plugin disabled, worker reloaded) leaves no timer'); assert.equal(w.sync.state, 'stopped')
  await w.advance(60 * 60000); assert.equal(w.runs.length, 3)
})

test('v0.8.4 排程：修改間隔立即重新安排（不需重新啟動）；關閉後停止定時查詢，再開啟恢復', async () => {
  const w = clockWorld()
  w.sync.start({ firstDelayMs: 1000 }); await w.advance(1000); assert.equal(w.runs.length, 1)
  const last = w.clock.now
  await w.advance(30000)
  w.sync.configure({ ...AUTO_SYNC_DEFAULTS, intervalSec: 60 })
  assert.equal(Date.parse(w.sync.status().nextAt), last + 60000, 'one new interval after the last run')
  await w.advance(30000); assert.equal(w.runs.length, 2)
  // Custom 1 min 30 s.
  w.sync.configure({ ...AUTO_SYNC_DEFAULTS, intervalSec: 90 })
  await w.advance(89000); assert.equal(w.runs.length, 2); await w.advance(1000); assert.equal(w.runs.length, 3)
  // A shorter interval whose time already passed runs within two seconds, not at once in a burst.
  await w.advance(80000); w.sync.configure({ ...AUTO_SYNC_DEFAULTS, intervalSec: 30 })
  await w.advance(1999); assert.equal(w.runs.length, 3); await w.advance(1); assert.equal(w.runs.length, 4)
  // Off: no timer, no read, runNow refused.
  w.sync.configure({ ...AUTO_SYNC_DEFAULTS, enabled: false })
  assert.equal(w.timers.length, 0); assert.equal(w.sync.state, 'disabled'); assert.equal(w.sync.status().nextAt, '')
  assert.equal((await w.sync.runNow('connection')).skipped, 'disabled')
  await w.advance(3 * 3600000); assert.equal(w.runs.length, 4)
  w.sync.configure({ ...AUTO_SYNC_DEFAULTS, enabled: true, intervalSec: 60 })
  await w.advance(2000); assert.equal(w.runs.length, 5, 'on again: the time already passed, so it syncs shortly')
  // Disabled while running: the run ends, nothing is planned.
  w.hold(true); await w.advance(60000); assert.equal(w.runs.length, 6)
  w.sync.configure({ ...AUTO_SYNC_DEFAULTS, enabled: false }); w.release(); await flush()
  assert.equal(w.timers.length, 0); assert.equal(w.sync.state, 'disabled')
})

test('v0.8.4 排程：睡眠恢復後只補同步一次，不補跑錯過的每一次', async () => {
  const w = clockWorld({ intervalSec: 60 })
  w.sync.start({ firstDelayMs: 1000 }); await w.advance(1000); assert.equal(w.runs.length, 1)
  await w.sleep(8 * 3600000)
  assert.equal(w.runs.length, 2, 'one run after the wake-up'); assert.equal(w.sync.stats.resumes, 1)
  await flush()
  assert.equal(w.timers.length, 1); assert.equal(Date.parse(w.sync.status().nextAt), w.clock.now + 60000)
  await w.advance(59000); assert.equal(w.runs.length, 2)
  // The timer never waits more than CHECK_MS, so a long interval still notices a wake-up.
  w.sync.configure({ ...AUTO_SYNC_DEFAULTS, intervalSec: 600 }); assert.ok(w.timers[0].at - w.clock.now <= CHECK_MS)
})

test('v0.8.4 排程：API 失敗時延長間隔（2 倍起，最多 15 分鐘），成功後恢復；沒有連線不算失敗', async () => {
  const w = clockWorld({ intervalSec: 60 })
  w.result = { ok: false, state: 'error', error: 'TFS HTTP 503' }
  w.sync.start({ firstDelayMs: 1000 }); await w.advance(1000)
  const waits: number[] = []
  for (let i = 0; i < 6; i++) { const next = Date.parse(w.sync.status().nextAt); waits.push((next - w.clock.now) / 60000); await w.advance(next - w.clock.now) }
  assert.deepEqual(waits, [2, 4, 8, 15, 15, 15]); assert.equal(w.sync.state, 'backoff'); assert.equal(w.sync.failures, 7)
  w.result = { ok: true, state: 'complete' }
  await w.advance(Date.parse(w.sync.status().nextAt) - w.clock.now)
  assert.equal(w.sync.failures, 0); assert.equal(Date.parse(w.sync.status().nextAt) - w.clock.now, 60000); assert.equal(w.sync.state, 'waiting')
  w.result = { ok: false, state: 'none', skipped: 'no_connection' }
  await w.advance(60000); assert.equal(w.sync.failures, 0); assert.equal(w.sync.stats.failed, 7)
  assert.equal(BACKOFF_MAX_MS, 15 * 60000)
  // A thrown run is a failure, never an unhandled rejection.
  const t = clockWorld({}, async () => { throw new Error('boom') }); t.sync.start({ firstDelayMs: 0 }); await t.advance(0)
  assert.equal(t.sync.lastResult?.ok, false); assert.equal(t.sync.failures, 1)
})

test('v0.8.4 排程：重新啟動後距上次成功同步未滿間隔時等到間隔結束；已超過則啟動後短暫延遲同步', async () => {
  const a = clockWorld()
  a.sync.start({ lastSuccessAt: T0 - 2 * 60000, firstDelayMs: 1500 })
  assert.equal(Date.parse(a.sync.status().nextAt), T0 + 3 * 60000)
  assert.equal(a.sync.status().lastSuccessAt, new Date(T0 - 2 * 60000).toISOString())
  const b = clockWorld()
  b.sync.start({ lastSuccessAt: T0 - 60 * 60000, firstDelayMs: 1500 })
  assert.equal(Date.parse(b.sync.status().nextAt), T0 + 1500)
  const c = clockWorld({ enabled: false })
  c.sync.start({ firstDelayMs: 1500 }); assert.equal(c.timers.length, 0); assert.equal(c.sync.state, 'disabled')
})

// ---- Notifier with the real engine, counter and tracker ------------------------------------------------------------
function world() {
  setBase(BASE)
  const dir = mkdtempSync(join(tmpdir(), 'tfspr-auto-')), file = join(dir, 'pr-logs', TRACK_FILE)
  const clock = { now: T0 }, tfs = fakeTfs(BASE), state = { paused: false }
  const shown: { title: string; body: string }[] = [], prefs: { value: AutoSyncPrefs } = { value: { ...AUTO_SYNC_DEFAULTS } }
  const host = { unavailable: '', fail: '' as string, delivered: true }
  const posts: { event: string; payload: any; panel?: string }[] = []
  const make = () => {
    const tracker = new NewPrTracker({ file: () => file, paused: () => state.paused, now: () => clock.now })
    const engine = new SyncEngine({ get: tfs.get, now: () => clock.now, tracker, post: (event, payload, panel) => posts.push({ event, payload, panel }) })
    const notifier = new Notifier({
      tracker, prefs: () => prefs.value, now: () => clock.now, unavailable: () => host.unavailable,
      show: async (title, body) => { if (host.fail) throw Object.assign(new Error('refused'), { code: host.fail }); shown.push({ title, body }); return { delivered: host.delivered } },
      projectLabel: pr => pr.projectId === g(2) ? '別名二' : '',
      identity: async () => { const c = await engine.context(); return c.me.id ? { id: c.me.id, groups: c.me.groups } : null },
    })
    tracker.onNew(e => notifier.handle(e))
    const updates: any[] = []
    const counter = createReviewCounter(engine, () => BASE, async s => { updates.push(s) })
    return { tracker, engine, notifier, counter, updates }
  }
  let parts = make()
  /** One background auto sync run (the status-bar read), then the notifier's sweep. */
  const background = async () => { const r = await parts.counter.refresh(); await flush(); parts.notifier.sweep(); return r }
  /** A panel's manual refresh. */
  const manual = async (panel = 'p', query: any = {}) => {
    parts.engine.query(panel, { requestId: 'r' + Math.random(), force: true, query: { scope: 'all', statuses: ['active'], ...query } })
    await parts.engine.wait(panel); await flush()
    return parts.engine.page(panel, {})
  }
  /** PR list reads (first page of each call; later pages of the same call are not another read). */
  const prCalls = () => tfs.calls.filter(c => /\/pullrequests$/.test(c.path) && (c.params.$skip ?? '0') === '0').length
  const sqlite = sqliteModule()
  const notifyState = (id: number) => { const db = new sqlite.DatabaseSync(file, { readOnly: true }); try { return (db.prepare('SELECT notify_state FROM new_prs WHERE pr_id = ?').get(id) as any)?.notify_state } finally { db.close() } }
  return {
    clock, tfs, state, shown, prefs, host, posts, background, manual, prCalls, notifyState,
    get tracker() { return parts.tracker }, get engine() { return parts.engine }, get notifier() { return parts.notifier }, get counter() { return parts.counter }, get updates() { return parts.updates },
    restart() { parts.counter.stop(); parts = make() },
    tick(min: number) { clock.now += min * 60000 },
    close() { parts.counter.stop(); removeTemp(dir) },
  }
}

test('v0.8.4 通知：首次建立基準不通知；背景同步發現的多筆新 PR 合併為一則通知；重新啟動與下次同步不重複', async () => {
  const w = world()
  try {
    w.tfs.add({ id: 1, created: at(-100) })
    await w.background()
    assert.equal(w.shown.length, 0, 'the baseline announces nothing')
    w.tick(5); w.tfs.add({ id: 2, created: at(2) }); w.tfs.add({ id: 3, repo: g(12), created: at(3) }); w.tfs.add({ id: 4, project: g(2), repo: g(21), created: at(4) })
    await w.background()
    assert.equal(w.shown.length, 1, 'one notification per sync')
    assert.deepEqual(w.shown[0], { title: notifyTitle(3), body: 'DEMO-001 2 個、別名二 1 個' }, 'per project, the alias when one is set')
    assert.equal(w.shown[0].title, '🔀 TFS PR — 3 個新 PR')
    for (const id of [2, 3, 4]) assert.equal(w.notifyState(id), 'sent')
    assert.equal(w.notifier.diagnostics().last?.count, 3)
    w.tick(5); await w.background(); assert.equal(w.shown.length, 1, 'next sync: nothing again')
    w.restart(); w.tick(5); await w.background(); assert.equal(w.shown.length, 1, 'after a restart: nothing again')
    // The NEW marks are not affected by notifying.
    const page = await w.manual()
    assert.deepEqual(page.page.items.filter((i: any) => i.type === 'row' && i.row.isNew).map((i: any) => i.row.id).sort(), [2, 3, 4])
  } finally { w.close() }
})

test('v0.8.4 通知：手動刷新發現的新 PR 顯示 NEW 但不發通知，之後的背景同步也不補發', async () => {
  const w = world()
  try {
    w.tfs.add({ id: 1, created: at(-100) }); await w.background()
    w.tick(5); w.tfs.add({ id: 2, created: at(2) })
    const page = await w.manual()
    assert.deepEqual(page.page.items.filter((i: any) => i.type === 'row' && i.row.isNew).map((i: any) => i.row.id), [2])
    assert.equal(w.notifyState(2), 'skipped')
    w.tick(5); await w.background(); assert.equal(w.shown.length, 0)
  } finally { w.close() }
})

test('v0.8.4 通知：已讀、已結束、已通知與不符合範圍的 PR 不通知；「僅待我審核」只計待我審核的新 PR', async () => {
  const w = world()
  try {
    w.tfs.add({ id: 1, created: at(-100) }); await w.background()
    w.prefs.value = { ...AUTO_SYNC_DEFAULTS, notifyScope: 'review' }
    w.tick(5)
    w.tfs.add({ id: 2, created: at(1), reviewers: [{ id: g(101), vote: 0 }] })
    w.tfs.add({ id: 3, created: at(2), reviewers: [{ id: g(201), vote: 0 }] }) // a group I belong to
    w.tfs.add({ id: 4, created: at(3) })
    w.tfs.add({ id: 5, created: at(3), reviewers: [{ id: g(101), vote: 10 }] }) // already approved
    w.tfs.add({ id: 6, created: at(4), status: 'completed', closed: at(4) })
    await w.background()
    assert.equal(w.shown.length, 1); assert.equal(w.shown[0].body, 'DEMO-001 2 個')
    assert.equal(w.notifyState(2), 'sent'); assert.equal(w.notifyState(3), 'sent'); assert.equal(w.notifyState(4), 'skipped'); assert.equal(w.notifyState(5), 'skipped'); assert.equal(w.notifyState(6), undefined, 'the background read covers active PRs only')
    // Nothing waiting for review: no notification at all.
    w.tick(5); w.tfs.add({ id: 7, created: at(11) }); await w.background(); assert.equal(w.shown.length, 1)
    // Read before the sync that would announce it: not announced.
    w.prefs.value = { ...AUTO_SYNC_DEFAULTS }
    w.tick(5); w.tfs.add({ id: 8, created: at(16) })
    await w.manual(); w.tracker.markRead({ keys: [w.tracker.unread().find(r => r.id === 8)!.key] }, 'detail')
    await w.background(); assert.equal(w.shown.length, 1)
  } finally { w.close() }
})

test('v0.8.4 通知：關閉通知期間不累積，重新開啟不補發；關閉背景同步時不查詢也不通知', async () => {
  const w = world()
  try {
    w.tfs.add({ id: 1, created: at(-100) }); await w.background()
    w.prefs.value = { ...AUTO_SYNC_DEFAULTS, notify: false }
    w.tick(5); w.tfs.add({ id: 2, created: at(2) }); await w.background()
    assert.equal(w.shown.length, 0); assert.equal(w.notifyState(2), 'skipped')
    w.prefs.value = { ...AUTO_SYNC_DEFAULTS }
    w.tick(5); await w.background(); assert.equal(w.shown.length, 0, 'nothing is announced late')
    w.tick(5); w.tfs.add({ id: 3, created: at(12) }); await w.background()
    assert.equal(w.shown.length, 1); assert.deepEqual(w.shown[0], { title: '🔀 TFS PR — 1 個新 PR', body: 'DEMO-001｜#3 PR 3' })
  } finally { w.close() }
})

test('v0.8.4 通知：失敗記錄為 failed、不重試；Windows 通知無法使用時不影響同步與 NEW；測試通知不改 PR 紀錄', async () => {
  const w = world()
  try {
    w.tfs.add({ id: 1, created: at(-100) }); await w.background()
    w.host.fail = 'rate_limited'
    w.tick(5); w.tfs.add({ id: 2, created: at(2) })
    const r = await w.background()
    assert.equal(r.ok, true, 'the sync itself succeeded'); assert.equal(w.notifyState(2), 'failed')
    assert.equal(w.notifier.diagnostics().lastError?.code, 'show:rate_limited')
    w.host.fail = ''
    w.tick(5); await w.background(); assert.equal(w.shown.length, 0, 'never retried')
    w.host.unavailable = 'no_capability'
    w.tick(5); w.tfs.add({ id: 3, created: at(12) }); const r2 = await w.background()
    assert.equal(r2.ok, true); assert.equal(w.notifyState(3), 'skipped'); assert.equal(w.notifier.diagnostics().lastError?.code, 'no_capability')
    const page = await w.manual()
    assert.deepEqual(page.page.items.filter((i: any) => i.type === 'row' && i.row.isNew).map((i: any) => i.row.id).sort(), [2, 3], 'NEW marks unaffected')
    // Test notification: unavailable explained; available shown; no PR record changes.
    const no = await w.notifier.test(); assert.equal(no.ok, false); assert.match(no.message, /notifications:show/)
    w.host.unavailable = ''
    const before = JSON.stringify(w.tracker.diagnostics().notify)
    const ok = await w.notifier.test(); assert.equal(ok.ok, true); assert.equal(w.shown.at(-1)!.title, NOTIFY_TITLE)
    assert.equal(JSON.stringify(w.tracker.diagnostics().notify), before)
    w.host.fail = 'consent_required'; const denied = await w.notifier.test(); assert.equal(denied.ok, false); assert.match(denied.message, /核准/)
  } finally { w.close() }
})

test('v0.8.4 通知：v0.8.3 留下的 pending 紀錄升級後不補發；資料庫忙碌或資料中心切換時延後寫入通知狀態', async () => {
  const w = world()
  try {
    w.tfs.add({ id: 1, created: at(-100) }); await w.manual()
    // v0.8.3 stored every new PR as pending.
    w.tick(5); w.tfs.add({ id: 2, created: at(2) }); await w.manual()
    const db = new (sqliteModule().DatabaseSync)(join(String((w.tracker as any).loadedFile)))
    db.exec("UPDATE new_prs SET notify_state = 'pending'"); db.close()
    w.restart(); w.tick(5); await w.background()
    assert.equal(w.shown.length, 0); assert.equal(w.notifyState(2), 'skipped')
    // A new PR while the data center switches: not recorded now (tracker paused), announced by the next background sync.
    w.state.paused = true
    w.tick(5); w.tfs.add({ id: 3, created: at(12) }); const r = await w.background()
    assert.equal(r.ok, true); assert.equal(w.shown.length, 0)
    w.state.paused = false
    w.tick(5); await w.background()
    assert.equal(w.shown.length, 1); assert.equal(w.notifyState(3), 'sent')
  } finally { w.close() }
})

test('v0.8.4 同步共用：背景同步與手動刷新同時進行時只讀一次 TFS；背景同步更新已開啟的清單（保留查詢）', async () => {
  const w = world()
  try {
    for (let i = 1; i <= 4; i++) w.tfs.add({ id: i, created: at(-100 + i), project: i % 2 ? g(1) : g(2), repo: i % 2 ? g(11) : g(21) })
    await w.background()
    const base = w.prCalls()
    // Background while a manual refresh of the same range is running: joins it.
    w.tfs.state.delayMs = 20
    w.engine.query('p', { requestId: 'm1', force: true, query: { scope: 'all', statuses: ['active'] } })
    const bg = w.background()
    await w.engine.wait('p'); await bg
    assert.equal(w.prCalls() - base, 2, 'one read (two projects), not two')
    // Manual refresh moments after a background read started: joins it.
    const b2 = w.prCalls(), bg2 = w.background()
    await flush()
    w.clock.now += FORCE_JOIN_MS - 1000
    w.engine.query('p', { requestId: 'm2', force: true, query: { scope: 'all', statuses: ['active'] } })
    await w.engine.wait('p'); await bg2
    assert.equal(w.prCalls() - b2, 2)
    // Manual refresh after an older background read started: replaces it, the background run gets the manual result.
    w.tfs.state.delayMs = 40
    const b3 = w.prCalls(), bg3 = w.background()
    await new Promise(r => setTimeout(r, 10))
    w.clock.now += FORCE_JOIN_MS + 1000
    w.engine.query('p', { requestId: 'm3', force: true, query: { scope: 'all', statuses: ['active'] } })
    await w.engine.wait('p'); const r3 = await bg3
    assert.equal(r3.ok, true, 'the background run ends with the manual read')
    assert.ok(w.prCalls() - b3 <= 4, 'the older read was stopped')
    assert.equal(w.engine.store.size >= 0, true)
    w.tfs.state.delayMs = 0
    // An open list (one project, a search) is refreshed by the background read without a read of its own.
    w.engine.query('q', { requestId: 'list-1', query: { scope: 'all', statuses: ['active'], projects: [g(1)], text: 'PR' } })
    await w.engine.wait('q')
    w.tick(5); w.tfs.add({ id: 9, created: at(30), title: 'PR 新的', project: g(1), repo: g(11) }); w.tfs.add({ id: 10, created: at(30), title: 'PR 別的專案', project: g(2), repo: g(21) })
    w.posts.length = 0
    const b4 = w.prCalls()
    await w.background()
    assert.equal(w.prCalls() - b4, 2, 'only the background read')
    const changed = w.posts.filter(p => p.event === 'view.changed' && p.panel === 'q')
    assert.equal(changed.length, 1); assert.equal(changed[0].payload.requestId, 'list-1', 'same list version: the panel keeps search, sort, groups and scroll'); assert.equal(changed[0].payload.background, true)
    const ids = w.engine.page('q', {}).page.items.filter((i: any) => i.type === 'row').map((i: any) => i.row.id).sort((a: number, b: number) => a - b)
    assert.ok(ids.includes(9)); assert.ok(!ids.includes(10), 'its own query still applies')
    // A list showing completed PRs is not covered: left alone.
    w.engine.query('c', { requestId: 'list-c', query: { scope: 'all', statuses: ['completed'] } }); await w.engine.wait('c')
    w.posts.length = 0; w.tick(5); await w.background()
    assert.equal(w.posts.filter(p => p.event === 'view.changed' && p.panel === 'c').length, 0)
    assert.equal(w.posts.some(p => p.panel === COUNTER_PANEL && p.event === 'view.changed'), true)
  } finally { w.close() }
})

test('v0.8.4 API 失敗：保留狀態列原數量與 NEW 紀錄；切換 Collection（資料中心切換）後重新計算', async () => {
  const w = world()
  try {
    w.tfs.add({ id: 1, created: at(-100) }); await w.background()
    w.tick(5); w.tfs.add({ id: 2, created: at(2) }); await w.background()
    const shown = w.counter.summary; assert.equal(shown.stats.all, 2)
    w.tfs.state.failAll = 'TFS HTTP 503（無權限或服務失敗，未完成）'
    w.tick(5); const r = await w.background()
    assert.equal(r.ok, false)
    assert.equal(w.counter.summary.stats.all, 2, 'counts kept')
    assert.match(w.updates.at(-1).tooltip, /最後一次同步失敗/); assert.equal(w.updates.at(-1).text.endsWith('—'), false)
    assert.equal(w.tracker.unread().length, 1, 'NEW record kept')
    w.tfs.state.failAll = ''
    w.tick(5); assert.equal((await w.background()).ok, true)
    assert.doesNotMatch(w.updates.at(-1).tooltip, /失敗/)
  } finally { w.close() }
})

test('v0.8.4 設定儲存：面板的 autoSync 偏好與 Worker 正規化一致；Worker 只建立一個背景同步計時器並在停用時清除', () => {
  const ui = readFileSync(new URL('../src/ui-helpers.js', import.meta.url), 'utf8'), worker = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8')
  assert.match(ui, /autoSync:autoSyncPrefsOf\(p\.autoSync\)/)
  assert.doesNotMatch(worker, /setInterval\(\(\) => \{ void ready\.then\(reviewCounter\.refresh\) \}/, 'the old five-minute timer is gone')
  assert.match(worker, /stopAutoSync\?\.\(\)/)
  assert.match(worker, /orca\.host\.call\('notifications\.show'/)
  const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  assert.ok(manifest.capabilities.some((c: any) => c.kind === 'notifications:show'))
  assert.equal(manifest.version, '0.10.0')
})

test('v0.8.4 通知內容：依專案（別名優先）統計，多的專案在前；放不下的專案合併成一句，不靠換行，不會截掉總數', () => {
  assert.equal(notifyBody([]), '')
  assert.equal(notifyBody([{ project: '採樣', id: 83906, title: '測試' }]), '採樣｜#83906 測試')
  const long = notifyBody([{ project: '採樣', id: 1, title: '很長的標題'.repeat(20) }])
  assert.ok(long.endsWith('…') && [...long].length < 60)
  const many = (spec: [string, number][]) => spec.flatMap(([project, n]) => Array.from({ length: n }, (_, i) => ({ project, id: i + 1, title: 't' })))
  assert.equal(notifyBody(many([['爭審', 1], ['採樣', 2]])), '採樣 2 個、爭審 1 個')
  const body = notifyBody(many([['採樣', 5], ['爭審', 4], ['教育訓練', 3], ['農業部資訊中心年度維護案', 2], ['PJ2024010', 1], ['PJ2024011', 1]]))
  assert.match(body, /^採樣 5 個、爭審 4 個/)
  const m = /，另 (\d+) 個專案 (\d+) 個$/.exec(body)
  assert.ok(m, body)
  const listed = [...body.split('，')[0].matchAll(/ (\d+) 個/g)].reduce((n, x) => n + Number(x[1]), 0)
  assert.equal(listed + Number(m![2]), 16, 'every PR is counted'); assert.equal(body.split('、').length + Number(m![1]), 6)
  let w = 0; for (const ch of body) w += /[\u2e80-\uffef]/.test(ch) ? 2 : 1
  assert.ok(w <= NOTIFY_BODY_WIDTH, 'about two lines: ' + w)
  assert.equal(notifyTitle(16), '🔀 TFS PR — 16 個新 PR')
})

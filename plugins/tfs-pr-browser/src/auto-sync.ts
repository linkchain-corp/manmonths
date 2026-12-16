import { pending, type PR } from './core'
import type { NewEvent, NewRecord, NotifyState } from './new-prs'

/**
 * v0.8.4 background auto sync and Windows notifications, in the worker.
 *
 * Sync: one timer per worker (a setTimeout chain, never setInterval), driving the existing status-bar read (the whole
 * Collection's active PRs, independent of every panel's search, filters and sort). That read goes through the sync
 * engine like any panel read, so it shares its request de-duplication and hands its result to the new PR tracker.
 * A run never overlaps the previous one: the next one is planned only after it ended. The timer wakes at most every
 * 30 seconds and compares the wall clock with the planned time, so after the computer sleeps the missed runs are not
 * repeated: one run follows the wake-up, then the interval starts again. A failed run backs off (2x, 4x, … the interval,
 * at most 15 minutes or the interval when it is longer), so an unreachable TFS is not asked over and over.
 *
 * Notifications: only for PRs a background read recognised as new (records stored `pending` by the tracker; reads of
 * panels store `skipped`), one notification per read with the number of PRs, through Orca's `notifications.show`.
 * Sent → `sent`; filtered out, turned off or unavailable → `skipped`; the call failed → `failed` (never retried).
 * Any other `pending` record (left by v0.8.3, by a stopped worker, or by a read while notifications were off) is set to
 * `skipped`, so nothing is announced late.
 */
export type NotifyScope = 'all' | 'review'
export type AutoSyncPrefs = { enabled: boolean; intervalSec: number; notify: boolean; notifyScope: NotifyScope }
export const INTERVAL_PRESETS = [60, 180, 300, 600] as const
export const MIN_INTERVAL_SEC = 30
export const MAX_INTERVAL_SEC = 24 * 3600
export const AUTO_SYNC_DEFAULTS: AutoSyncPrefs = Object.freeze({ enabled: true, intervalSec: 300, notify: true, notifyScope: 'all' }) as AutoSyncPrefs
/** How often the timer looks at the clock (sleep and resume), and the longest wait after a failure. */
export const CHECK_MS = 30000
export const BACKOFF_MAX_MS = 15 * 60000
/** Orca puts the plugin id before the title (`<plugin id>: <title>`); the plugin cannot remove it. */
/**
 * Orca's notifications take only a title and a body (no icon of their own: the toast shows Orca's icon), so the title
 * starts with an emoji that tells a PR notification apart from Orca's other notifications at a glance.
 */
export const NOTIFY_MARK = '🔀'
export const NOTIFY_TITLE = NOTIFY_MARK + ' TFS PR — 測試通知'
export const notifyTitle = (n: number) => NOTIFY_MARK + ' TFS PR — ' + n + ' 個新 PR'
/** One new PR as the notification names it: its project (alias, else the TFS project name) and the PR itself. */
export type NotifyItem = { project: string; id: number; title: string }
/** Display width: CJK and full-width characters count 2, everything else 1. */
const widthOf = (s: string) => { let w = 0; for (const ch of s) w += /[\u2e80-\uffef]/.test(ch) ? 2 : 1; return w }
const clip = (s: string, max: number) => { if (widthOf(s) <= max) return s; let out = '', w = 0; for (const ch of s) { const c = widthOf(ch); if (w + c > max - 1) break; out += ch; w += c } return out + '…' }
/**
 * The body of one notification. A Windows toast shows only a few lines (the Orca prefix already takes part of the
 * title), so the body stays within about two lines and never relies on line breaks:
 * - one PR: its project and the PR (「採樣｜#83906 修正登入失敗」);
 * - several: the projects with the most new PRs first (「採樣 2 個、爭審 1 個」), and when they do not all fit, the
 *   rest as one total (「，另 3 個專案 4 個」). The panel lists every PR.
 */
export const NOTIFY_BODY_WIDTH = 72
export function notifyBody(items: NotifyItem[]): string {
  if (!items.length) return ''
  if (items.length === 1) { const i = items[0]; return clip(clip(i.project || '未知專案', 24) + '｜#' + i.id + ' ' + i.title, NOTIFY_BODY_WIDTH) }
  const groups = new Map<string, number>()
  for (const i of items) { const k = i.project || '未知專案'; groups.set(k, (groups.get(k) ?? 0) + 1) }
  const sorted = [...groups].sort((a, b) => b[1] - a[1])
  const parts: string[] = []
  let shown = 0
  for (let g = 0; g < sorted.length; g++) {
    const [name, n] = sorted[g], part = clip(name, 20) + ' ' + n + ' 個'
    const rest = sorted.length - g - 1, tail = rest ? '，另 99 個專案 999 個' : ''
    if (parts.length && widthOf([...parts, part].join('、') + tail) > NOTIFY_BODY_WIDTH) break
    parts.push(part); shown += n
  }
  const left = sorted.length - parts.length
  return parts.join('、') + (left ? '，另 ' + left + ' 個專案 ' + (items.length - shown) + ' 個' : '')
}
export const TEST_BODY = '這是測試通知。設定正確時，背景自動同步發現新 PR 會以這種方式通知；不影響 PR 紀錄。'

/** The `autoSync` part of the personal preferences; anything unknown or invalid falls back to the defaults. */
export function autoSyncOf(raw: unknown): AutoSyncPrefs {
  const p: any = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const sec = Number(p.intervalSec)
  return {
    enabled: typeof p.enabled === 'boolean' ? p.enabled : AUTO_SYNC_DEFAULTS.enabled,
    intervalSec: Number.isInteger(sec) && sec >= MIN_INTERVAL_SEC && sec <= MAX_INTERVAL_SEC ? sec : AUTO_SYNC_DEFAULTS.intervalSec,
    notify: typeof p.notify === 'boolean' ? p.notify : AUTO_SYNC_DEFAULTS.notify,
    notifyScope: p.notifyScope === 'review' ? 'review' : 'all',
  }
}
/** 「5 分鐘」「1 分 30 秒」「45 秒」. */
export function intervalText(sec: number): string {
  const m = Math.floor(sec / 60), s = sec % 60
  if (!m) return s + ' 秒'
  if (!s) return m + ' 分鐘'
  return m + ' 分 ' + s + ' 秒'
}

export type RunResult = { ok: boolean; state: string; error?: string; skipped?: string }
export type SyncState = 'disabled' | 'waiting' | 'running' | 'backoff' | 'stopped'
type TimerApi = { set: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void }
export type AutoSyncDeps = {
  /** One background read (the status-bar read); resolves when it settled. Never throws to the scheduler. */
  run: (reason: string) => Promise<RunResult>
  now?: () => number
  timers?: TimerApi
  /** Told after every change of the status (panels, status bar tooltip). */
  changed?: () => void
  log?: (message: string) => void
}
const iso = (t: number) => t ? new Date(t).toISOString() : ''

export class AutoSync {
  prefs: AutoSyncPrefs = { ...AUTO_SYNC_DEFAULTS }
  state: SyncState = 'stopped'
  lastRunAt = 0
  lastFinishedAt = 0
  lastSuccessAt = 0
  nextAt = 0
  failures = 0
  lastResult: (RunResult & { at: string; ms: number; reason: string }) | null = null
  stats = { runs: 0, ok: 0, failed: 0, overlaps: 0, resumes: 0, timers: 0 }
  private started = false
  private timer: unknown = null
  private lastCheckAt = 0
  private running: Promise<RunResult> | null = null
  private now: () => number
  private timers: TimerApi
  constructor(private deps: AutoSyncDeps) {
    this.now = deps.now ?? Date.now
    this.timers = deps.timers ?? { set: (fn, ms) => { const t = setTimeout(fn, ms); (t as any).unref?.(); return t }, clear: h => clearTimeout(h as any) }
  }
  get intervalMs() { return this.prefs.intervalSec * 1000 }
  /** Starts the schedule. `lastSuccessAt`: the last successful background sync before this worker (persisted). */
  start(options: { lastSuccessAt?: number; firstDelayMs?: number } = {}) {
    if (this.started) return
    this.started = true
    if (options.lastSuccessAt && options.lastSuccessAt <= this.now()) this.lastSuccessAt = options.lastSuccessAt
    if (!this.prefs.enabled) { this.state = 'disabled'; this.changed(); return }
    const first = options.firstDelayMs ?? 3000
    // Worker restarted soon after a successful sync: the next run keeps the interval; otherwise shortly after start.
    const due = this.lastSuccessAt ? Math.max(this.now() + first, this.lastSuccessAt + this.intervalMs) : this.now() + first
    this.plan(Math.min(due, this.now() + this.intervalMs), 'waiting')
  }
  /** Settings saved in the panel: takes effect at once (a new interval plans the next run from the last one). */
  configure(prefs: AutoSyncPrefs) {
    const before = this.prefs
    this.prefs = { ...prefs }
    if (!this.started) return
    if (before.enabled === prefs.enabled && before.intervalSec === prefs.intervalSec) { this.changed(); return }
    if (!prefs.enabled) { this.clear(); this.nextAt = 0; if (this.state !== 'running') this.state = 'disabled'; this.changed(); return }
    if (this.running) { this.changed(); return } // planned when the running read ends
    const from = this.lastFinishedAt || this.now()
    this.failures = 0
    this.plan(Math.max(this.now() + 2000, from + this.intervalMs), 'waiting')
  }
  /** Worker stopping (plugin disabled, reloaded or updated): no timer is left. */
  stop() { this.started = false; this.clear(); this.nextAt = 0; this.state = 'stopped' }
  /**
   * Runs one background read now (startup, connection changed). A run already in progress is joined, never doubled.
   * The next run is planned one interval after this one ends.
   */
  runNow(reason = 'manual'): Promise<RunResult> {
    if (this.running) { this.stats.overlaps++; return this.running }
    if (!this.started || !this.prefs.enabled) return Promise.resolve({ ok: false, state: 'disabled', skipped: 'disabled' })
    this.clear()
    const started = this.now()
    this.lastRunAt = started; this.state = 'running'; this.nextAt = 0; this.stats.runs++
    this.changed()
    const p = (async () => {
      let r: RunResult
      try { r = await this.deps.run(reason) } catch (e) { r = { ok: false, state: 'error', error: String((e as Error)?.message || e).slice(0, 200) } }
      const end = this.now()
      this.lastFinishedAt = end
      this.lastResult = { ...r, at: iso(end), ms: end - started, reason }
      if (r.skipped) { /* nothing was read (no connection): neither a success nor a failure */ }
      else if (r.ok) { this.stats.ok++; this.failures = 0; this.lastSuccessAt = end }
      else { this.stats.failed++; this.failures++ }
      return r
    })()
    this.running = p
    void p.finally(() => {
      if (this.running === p) this.running = null
      if (!this.started) return
      if (!this.prefs.enabled) { this.state = 'disabled'; this.changed(); return }
      const wait = this.failures ? Math.min(this.intervalMs * 2 ** this.failures, Math.max(this.intervalMs, BACKOFF_MAX_MS)) : this.intervalMs
      this.plan(this.now() + wait, this.failures ? 'backoff' : 'waiting')
    })
    return p
  }
  status() {
    return { enabled: this.prefs.enabled, intervalSec: this.prefs.intervalSec, interval: intervalText(this.prefs.intervalSec), state: this.state, running: !!this.running,
      lastRunAt: iso(this.lastRunAt), lastSuccessAt: iso(this.lastSuccessAt), lastFinishedAt: iso(this.lastFinishedAt), nextAt: iso(this.nextAt),
      failures: this.failures, lastResult: this.lastResult, stats: { ...this.stats }, timer: this.timer !== null }
  }
  // ---- Internals ----------------------------------------------------------------------------------------------------
  private changed() { try { this.deps.changed?.() } catch {} }
  private clear() { if (this.timer !== null) { this.timers.clear(this.timer); this.timer = null } }
  private plan(at: number, state: SyncState) {
    this.clear()
    this.nextAt = at; this.state = state; this.lastCheckAt = this.now()
    this.arm()
    this.changed()
  }
  /** The only timer: wakes at the planned time or within CHECK_MS, whichever comes first. */
  private arm() {
    this.clear()
    const wait = Math.max(0, Math.min(this.nextAt - this.now(), CHECK_MS))
    this.stats.timers++
    this.timer = this.timers.set(() => { this.timer = null; this.check() }, wait)
  }
  private check() {
    if (!this.started || !this.prefs.enabled || this.running) return
    const t = this.now(), expected = Math.max(0, Math.min(this.nextAt - this.lastCheckAt, CHECK_MS))
    // The timer came much later than asked: the computer slept (or the process was suspended). One run, no catching up.
    if (t - this.lastCheckAt > expected + 60000) { this.stats.resumes++; this.deps.log?.('[TFSPR] 背景同步：偵測到睡眠或暫停後恢復，補同步一次') }
    this.lastCheckAt = t
    if (t >= this.nextAt) void this.runNow('timer')
    else this.arm()
  }
}

// ---- Notifications --------------------------------------------------------------------------------------------------
/** The tracker as the notifier uses it. */
export type NotifyTracker = { pendingNotifications(): NewRecord[]; markNotified(keys: string[], state?: Exclude<NotifyState, 'pending'>): number; record(key: string): NewRecord | undefined; notifiable(key: string): boolean }
export type NotifierDeps = {
  tracker: NotifyTracker
  prefs: () => AutoSyncPrefs
  /** Shows one desktop notification; rejects with a host error (`code`) when it cannot. */
  show: (title: string, body: string) => Promise<{ delivered: boolean }>
  /** '' when notifications can be shown; otherwise why not (no capability, older Orca). */
  unavailable: () => string
  /** The signed-in TFS identity and its groups (for 「僅待我審核」); null when it is not known. */
  identity: () => Promise<{ id: string; groups: string[] } | null>
  /** The project's name in the notification: its alias when one is set, else the TFS project name. */
  projectLabel?: (pr: PR) => string
  now?: () => number
  log?: (message: string) => void
  changed?: () => void
}
export class Notifier {
  stats = { sent: 0, notifications: 0, failed: 0, skipped: 0, tests: 0 }
  last: { at: string; count: number; delivered: boolean } | null = null
  lastError: { at: string; code: string } | null = null
  /** Keys being notified right now (never swept), and decided keys whose state could not be written yet. */
  private busy = new Set<string>()
  private unsaved = new Map<string, Exclude<NotifyState, 'pending'>>()
  private now: () => number
  constructor(private deps: NotifierDeps) { this.now = deps.now ?? Date.now }
  /** A tracker event: PRs just recognised as new by one read. Only background reads notify. */
  async handle(e: NewEvent): Promise<{ notified: number; skipped: number }> {
    if (e.origin !== 'background') return { notified: 0, skipped: 0 }
    const prefs = this.deps.prefs()
    const rows = new Map(e.rows.map(r => [r.key, r]))
    const candidates = e.records.filter(r => r.notifyState === 'pending' && r.readAt === null && r.retiredAt === null)
    const keys = candidates.map(r => r.key)
    for (const k of keys) this.busy.add(k)
    try {
      if (!keys.length) return { notified: 0, skipped: 0 }
      if (!prefs.enabled || !prefs.notify) { this.decide(keys, 'skipped'); return { notified: 0, skipped: keys.length } }
      let chosen = keys
      if (prefs.notifyScope === 'review') {
        const me = await this.deps.identity().catch(() => null)
        if (!me || !me.id) { this.error('identity_unknown'); this.decide(keys, 'skipped'); return { notified: 0, skipped: keys.length } }
        chosen = keys.filter(k => { const pr = rows.get(k); return !!pr && pending(pr as PR, me.groups.length ? me.groups : [me.id]) })
      }
      // Read or closed while deciding: no notification for those.
      chosen = chosen.filter(k => this.deps.tracker.notifiable(k))
      const others = keys.filter(k => !chosen.includes(k))
      if (others.length) this.decide(others, 'skipped')
      if (!chosen.length) return { notified: 0, skipped: others.length }
      const why = this.deps.unavailable()
      if (why) { this.error(why); this.decide(chosen, 'skipped'); return { notified: 0, skipped: keys.length } }
      try {
        const items = chosen.map(k => { const pr = rows.get(k) as PR | undefined; return { project: pr ? (this.deps.projectLabel?.(pr) || pr.project) : '', id: pr?.id ?? 0, title: pr?.title ?? '' } })
        const r = await this.deps.show(notifyTitle(chosen.length), notifyBody(items))
        this.decide(chosen, 'sent')
        this.stats.notifications++; this.stats.sent += chosen.length
        this.last = { at: new Date(this.now()).toISOString(), count: chosen.length, delivered: r?.delivered !== false }
        if (r?.delivered === false) this.error('not_delivered')
        return { notified: chosen.length, skipped: others.length }
      } catch (err) {
        // Never retried: a failure is recorded on the PRs and in the diagnostics.
        this.error('show:' + String((err as any)?.code || 'failed').slice(0, 40))
        this.decide(chosen, 'failed'); this.stats.failed += chosen.length
        return { notified: 0, skipped: others.length }
      }
    } finally { for (const k of keys) this.busy.delete(k); this.deps.changed?.() }
  }
  /**
   * After every background run: pending records no event of this worker is handling are never announced late (v0.8.3
   * records, a worker stopped between reading and notifying, reads while notifications were off). Also writes decisions
   * the database refused earlier (busy, data center switching).
   */
  sweep(): number {
    const stale = this.deps.tracker.pendingNotifications().map(r => r.key).filter(k => !this.busy.has(k) && !this.unsaved.has(k))
    if (stale.length) this.decide(stale, 'skipped')
    this.flush()
    return stale.length
  }
  async test(): Promise<{ ok: boolean; delivered: boolean; message: string }> {
    this.stats.tests++
    const why = this.deps.unavailable()
    if (why) return { ok: false, delivered: false, message: UNAVAILABLE_TEXT[why] || why }
    try {
      const r = await this.deps.show(NOTIFY_TITLE, TEST_BODY)
      return { ok: true, delivered: r?.delivered !== false, message: r?.delivered === false ? 'Orca 回報此電腦不支援桌面通知，未顯示。' : '已送出測試通知。沒有看到時，請檢查 Windows 的通知設定與「勿打擾」。' }
    } catch (e) {
      const code = String((e as any)?.code || 'failed')
      return { ok: false, delivered: false, message: (UNAVAILABLE_TEXT[code] || '通知失敗（' + code + '）') }
    }
  }
  diagnostics() {
    return { stats: { ...this.stats }, last: this.last, lastError: this.lastError, unsaved: this.unsaved.size, unavailable: this.deps.unavailable() }
  }
  private decide(keys: string[], state: Exclude<NotifyState, 'pending'>) {
    if (state === 'skipped') this.stats.skipped += keys.length
    for (const k of keys) this.unsaved.set(k, state)
    this.flush()
  }
  private flush() {
    if (!this.unsaved.size) return
    const by = new Map<Exclude<NotifyState, 'pending'>, string[]>()
    for (const [k, s] of this.unsaved) by.set(s, [...(by.get(s) ?? []), k])
    for (const [s, keys] of by) {
      this.deps.tracker.markNotified(keys, s)
      // Written, or no longer pending (read, retired, pruned or already decided): either way nothing is left to do.
      for (const k of keys) { const r = this.deps.tracker.record(k); if (!r || r.notifyState !== 'pending') this.unsaved.delete(k) }
    }
  }
  private error(code: string) { this.lastError = { at: new Date(this.now()).toISOString(), code }; this.deps.log?.('[TFSPR] Windows 通知：' + code) }
}
export const UNAVAILABLE_TEXT: Record<string, string> = {
  no_capability: '外掛沒有通知權限：請在 Orca「設定 → 外掛」核准 TFS PR 清單 v0.8.4 的通知權限（notifications:show）。',
  no_method: '這個 Orca 版本不提供外掛桌面通知。',
  capability_denied: '外掛沒有通知權限：請在 Orca「設定 → 外掛」核准通知權限。',
  consent_required: '外掛尚未獲得核准：請在 Orca「設定 → 外掛」核准此版本。',
  rate_limited: '通知太頻繁，Orca 暫時拒絕，請稍後再試。',
  unavailable: 'Orca 的通知服務目前無法使用。',
  not_permitted: '此環境不允許外掛顯示桌面通知。',
}

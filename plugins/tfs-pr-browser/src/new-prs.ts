import * as filesystem from 'node:fs'
import * as paths from 'node:path'
import { activityTime, type PR } from './core'
import { sqliteModule } from './review-store'

/**
 * v0.8.3 new PR tracking, in the worker (never in the panel): which PRs appeared after this computer started watching
 * their project or repository, and whether the person has looked at them.
 *
 * Rule: a PR is new when TFS says it was created after the baseline of its scope, where the baseline of a scope (a whole
 * project `p:<id>` or one repository `r:<id>`) is set by the first read of that scope that completed successfully (every
 * page, no failed call). A PR is judged by its creation time, never by "not seen before", so a search, filter, page,
 * project switch, sort, cleared cache, reloaded panel, a newly watched scope, a status filter that shows old completed PRs,
 * a push, new activity or a status change can never make an existing PR new. A scope read for the first time sets its
 * baseline and marks nothing (first install and upgrades included). A failed, cancelled or partly failed read changes
 * nothing for the scopes it did not finish.
 *
 * Storage: one SQLite file next to the review history (`<data center>/pr-logs/pr-tracking.sqlite`), separate from
 * reviews.sqlite so a history backup, restore or migration never touches it, and copied with the data center when it
 * moves. The worker opens it only for a write and closes it right after (no open connection while the data center
 * switches; writes wait meanwhile and are retried). Reads are answered from memory, loaded from the file.
 *
 * Kept per PR: PR key (collection|project|repository|id, the existing unique key), creation time, first seen time, read
 * state and time, status, retired time (completed, abandoned or gone: never shown as new again), and the notification
 * state reserved for v0.8.4 Windows notifications (`notify_state` pending / sent / skipped / none, `notified_at`).
 * No title, description or person is stored.
 */
export const TRACK_FILE = 'pr-tracking.sqlite'
export const TRACK_SCHEMA = 1
export const TRACK_APP_ID = 0x54465354 // 'TFST'
/** Records kept after they stop mattering; a removed record raises its repository's floor, so it is never new again. */
export const RETENTION = { retiredDays: 60, readDays: 120 }
/**
 * v0.8.4: `pending` only for PRs a background auto sync recognised (they wait for the one notification of that sync);
 * `skipped` for PRs a panel read recognised, filtered out, or while notifications were off; `failed` when Orca refused the
 * notification (never retried); `none` for PRs already closed when first seen.
 */
export type NotifyState = 'pending' | 'sent' | 'skipped' | 'failed' | 'none'
export type NewRecord = { key: string; collection: string; projectId: string; repoId: string; id: number; createdAt: number; firstSeenAt: number; readAt: number | null; readVia: string; status: string; retiredAt: number | null; notifyState: NotifyState; notifiedAt: number | null }
type Coverage = { baselineAt: number; firstAt: number }
/** One read target of a finished TFS read: its scope key (`p:` project / `r:` repository), whether every call of it succeeded. */
export type TrackTarget = { scope: string; ok: boolean; maxCreated: number; full: boolean }
/**
 * What one finished read hands over. `candidates`: PRs of successfully read targets that may matter (created after their
 * baseline, or already recorded). `present`: keys of recorded PRs that the read returned (any status). `full` targets read
 * every active PR of the scope (status active or all, no creator filter), so a recorded active PR they did not return is gone.
 */
export type TrackCommit = { collection: string; startedAt: number; targets: TrackTarget[]; candidates: PR[]; present: Set<string>; origin?: string }
/** v0.8.4 hook: PRs just recognised as new (after the write succeeded); `origin` 'background' for the auto sync's reads. */
export type NewEvent = { at: number; records: NewRecord[]; rows: PR[]; origin: string }
export type TrackerDeps = {
  /** Absolute path of the tracking database, or '' while the data center cannot be used. */
  file: () => string
  /** True while the data center is switching or busy: writes wait. */
  paused?: () => boolean
  now?: () => number
  log?: (message: string) => void
  /** Told after every committed change (panels repaint their NEW marks). */
  changed?: (info: { added: number; read: number; retired: number }) => void
}
const DAY = 86400000
const isBusy = (e: any) => e?.errcode === 5 || e?.errcode === 6 || /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(String(e?.errstr || e?.message || ''))
const covKey = (collection: string, scope: string) => collection + '|' + scope

export class NewPrTracker {
  private now: () => number
  private loadedFile = ''
  private coverage = new Map<string, Coverage>()
  private floors = new Map<string, number>()
  private records = new Map<string, NewRecord>()
  /** Read marks not written yet (busy database, data center switching); applied with the next write. */
  private pendingReads = new Map<string, { at: number; via: string; pr: PR | null }>()
  private listeners = new Set<(e: NewEvent) => void>()
  state: 'idle' | 'ready' | 'unavailable' | 'error' = 'idle'
  lastError: { at: string; code: string } | null = null
  stats = { commits: 0, added: 0, retired: 0, read: 0, skipped: 0, baselines: 0 }
  lastCommitAt = 0
  private lastPruneAt = 0
  constructor(private deps: TrackerDeps) { this.now = deps.now ?? Date.now }

  // ---- Reading (memory) ------------------------------------------------------------------------------------------
  /** Loads the file named by deps.file() when it changed (data center switched) or was never read. Never throws. */
  ensure(): boolean {
    const file = this.deps.file()
    if (!file) { if (this.state !== 'unavailable') this.reset('unavailable'); return false }
    if (file === this.loadedFile && this.state === 'ready') return true
    if (this.deps.paused?.()) return false
    try { this.withDb(file, db => this.readAll(db)); this.loadedFile = file; this.state = 'ready'; return true }
    catch (e) { this.fail('load', e); return false }
  }
  /** Baseline of a PR's scope: the earliest successful read of its project or repository, raised by its floor; null: never read. */
  baselineOf(collection: string, projectId: string, repoId: string): number | null {
    const p = this.coverage.get(covKey(collection, 'p:' + projectId)), r = this.coverage.get(covKey(collection, 'r:' + repoId))
    if (!p && !r) return null
    const base = Math.min(p ? p.baselineAt : Infinity, r ? r.baselineAt : Infinity)
    return Math.max(base, this.floors.get(collection + '|' + repoId) ?? 0)
  }
  /** Created after its scope's baseline (the rule above), regardless of status. */
  qualifies(pr: Pick<PR, 'collection' | 'projectId' | 'repoId' | 'created'>): boolean {
    const base = this.baselineOf(pr.collection, pr.projectId, pr.repoId), t = activityTime(pr.created)
    return base !== null && t > 0 && t > base
  }
  /** Worth handing to commit(): a recorded PR (its status may change) or one that qualifies as new. Cheap (memory). */
  relevant(pr: PR): boolean {
    const r = this.records.get(pr.key)
    // A recorded PR matters only when its status changed (completed, abandoned, reactivated).
    if (r) return r.status !== pr.status || pr.status !== 'active' && r.retiredAt === null
    return this.state === 'ready' && this.qualifies(pr)
  }
  /** Prepares the tracker before a TFS read (loads the file if needed), so the read can tell which rows matter. */
  prepare(): void { this.ensure() }
  /** A recorded PR not retired yet: a full read that does not return it proves it gone. */
  tracked(key: string): boolean { const r = this.records.get(key); return !!r && r.retiredAt === null }
  /** A recorded PR that is still unread and not retired (status may still need checking). */
  open(key: string): boolean { const r = this.records.get(key); return !!r && r.readAt === null && r.retiredAt === null }
  /** Shown as NEW: recorded, unread, not retired, and active now. */
  isNew(pr: Pick<PR, 'key' | 'status'>): boolean { return pr.status === 'active' && this.open(pr.key) && !this.pendingReads.has(pr.key) }
  record(key: string): NewRecord | undefined { return this.records.get(key) }
  /** Unread, not retired records (optionally of one collection). */
  unread(collection?: string): NewRecord[] { return [...this.records.values()].filter(r => r.readAt === null && r.retiredAt === null && !this.pendingReads.has(r.key) && (!collection || r.collection === collection)) }
  /** v0.8.4: subscribe to PRs recognised as new. Returns the unsubscribe function. */
  onNew(fn: (e: NewEvent) => void): () => void { this.listeners.add(fn); return () => { this.listeners.delete(fn) } }

  // ---- Writing --------------------------------------------------------------------------------------------------
  /**
   * One finished TFS read. Only targets whose every call succeeded count: their scopes get a baseline if they had none
   * (marking nothing), and their candidates are recorded as new when they qualify. Nothing of a failed target is used.
   */
  commit(c: TrackCommit): { added: number; retired: number; baselines: number } {
    const none = { added: 0, retired: 0, baselines: 0 }
    if (!c.collection || !this.ensure()) { this.stats.skipped++; return none }
    if (this.deps.paused?.()) { this.stats.skipped++; return none }
    const ok = c.targets.filter(t => t.ok)
    if (!ok.length && !this.pendingReads.size) return none
    const okScope = new Set(ok.map(t => t.scope))
    const t = this.now()
    // Most reads change nothing (every scope has its baseline, no new or closing PR, nothing gone): no file access then.
    const fullScopes = new Set(ok.filter(x => x.full).map(x => x.scope))
    const goneCandidate = fullScopes.size > 0 && [...this.records.values()].some(r => r.collection === c.collection && r.retiredAt === null && !c.present.has(r.key) && r.firstSeenAt < c.startedAt && (fullScopes.has('p:' + r.projectId) || fullScopes.has('r:' + r.repoId)))
    const work = this.pendingReads.size > 0 || ok.some(x => !this.coverage.has(covKey(c.collection, x.scope))) || c.candidates.length > 0 || goneCandidate || t - this.lastPruneAt > DAY
    if (!work) return none
    this.lastPruneAt = t
    let out = none, fresh: NewRecord[] = [], rows: PR[] = [], readCount = 0
    try {
      this.withDb(this.loadedFile, db => {
        db.exec('BEGIN IMMEDIATE')
        try {
          // Another Orca on this computer may share the data center: read what is stored now, inside the write lock.
          this.readAll(db)
          readCount = this.flushReads(db, t)
          let baselines = 0
          const setCov = db.prepare('INSERT OR IGNORE INTO coverage (collection, scope, baseline_at, first_at) VALUES (?, ?, ?, ?)')
          for (const target of ok) {
            if (this.coverage.has(covKey(c.collection, target.scope))) continue
            // The later of the read's start and the newest creation it saw: everything it saw is old, even with clock skew.
            const at = Math.max(c.startedAt, target.maxCreated)
            setCov.run(c.collection, target.scope, at, t); this.coverage.set(covKey(c.collection, target.scope), { baselineAt: at, firstAt: t }); baselines++
          }
          const insert = db.prepare('INSERT OR IGNORE INTO new_prs (pr_key, collection, project_id, repo_id, pr_id, created_at, first_seen_at, status, retired_at, notify_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          const setStatus = db.prepare('UPDATE new_prs SET status = ?, retired_at = COALESCE(retired_at, ?) WHERE pr_key = ?')
          let added = 0, retired = 0
          const inScope = (pr: Pick<PR, 'projectId' | 'repoId'>) => okScope.has('p:' + pr.projectId) || okScope.has('r:' + pr.repoId)
          for (const pr of c.candidates) {
            if (pr.collection !== c.collection || !inScope(pr)) continue
            const known = this.records.get(pr.key), closed = pr.status !== 'active'
            if (known) {
              if (known.status !== pr.status || closed && known.retiredAt === null) {
                setStatus.run(pr.status, closed ? t : null, pr.key)
                if (closed && known.retiredAt === null) { known.retiredAt = t; retired++ }
                known.status = pr.status
              }
              continue
            }
            if (!this.qualifies(pr)) continue
            // A PR created and closed between two reads is recorded (never new again) but not announced.
            // v0.8.4: only a background auto sync's read waits to notify; a panel read (manual refresh, search) never does.
            const rec: NewRecord = { key: pr.key, collection: pr.collection, projectId: pr.projectId, repoId: pr.repoId, id: pr.id, createdAt: activityTime(pr.created), firstSeenAt: t, readAt: null, readVia: '', status: pr.status, retiredAt: closed ? t : null, notifyState: closed ? 'none' : c.origin === 'background' ? 'pending' : 'skipped', notifiedAt: null }
            insert.run(rec.key, rec.collection, rec.projectId, rec.repoId, rec.id, rec.createdAt, rec.firstSeenAt, rec.status, rec.retiredAt, rec.notifyState)
            this.records.set(rec.key, rec)
            if (closed) continue
            added++; fresh.push(rec); rows.push(pr)
          }
          // A recorded PR (read or not) that a full read of its scope (every active PR, any creator) no longer returned was
          // completed, abandoned or deleted. Only records that existed before this read started (a PR created during the
          // read may be missing from its pages).
          const full = new Set(c.targets.filter(x => x.ok && x.full).map(x => x.scope))
          if (full.size) for (const r of this.records.values()) {
            if (r.collection !== c.collection || r.retiredAt !== null || r.status !== 'active' || c.present.has(r.key) || r.firstSeenAt >= c.startedAt) continue
            if (!full.has('p:' + r.projectId) && !full.has('r:' + r.repoId)) continue
            db.prepare('UPDATE new_prs SET status = ?, retired_at = ? WHERE pr_key = ?').run('gone', t, r.key)
            r.status = 'gone'; r.retiredAt = t; retired++
          }
          this.prune(db, t)
          db.exec('COMMIT')
          out = { added, retired, baselines }
        } catch (e) { try { db.exec('ROLLBACK') } catch {} throw e }
      })
    } catch (e) {
      // Nothing was written: memory is read again from the file at the next write, so it never runs ahead of it.
      this.fail(isBusy(e) ? 'busy' : 'commit', e); this.loadedFile = ''; this.state = 'idle'
      this.ensure()
      return none
    }
    this.stats.commits++; this.stats.added += out.added; this.stats.retired += out.retired; this.stats.baselines += out.baselines; this.lastCommitAt = t
    if (out.added || out.retired || readCount) this.emitChanged({ added: out.added, read: readCount, retired: out.retired })
    if (fresh.length) for (const fn of this.listeners) try { void Promise.resolve(fn({ at: t, records: fresh.map(r => ({ ...r })), rows, origin: c.origin || '' })).catch(() => {}) } catch {}
    return out
  }
  /**
   * Marks PRs read (the PR detail was opened, or 「全部標為已讀」). `prs`: PR objects (a PR not recorded yet that qualifies
   * is recorded as already read, so a later read never shows it as new); `keys`: recorded PRs only.
   * Returns how many unread records changed. A busy database keeps the marks in memory and writes them later.
   */
  markRead(input: { prs?: PR[]; keys?: string[] }, via: 'detail' | 'all' | 'list'): number {
    if (!this.ensure()) return 0
    const t = this.now()
    let n = 0
    for (const pr of input.prs ?? []) {
      if (this.pendingReads.has(pr.key)) continue
      const r = this.records.get(pr.key)
      if (r) { if (r.readAt === null && r.retiredAt === null) { this.pendingReads.set(pr.key, { at: t, via, pr }); n++ } }
      // Not recorded yet but new by the rule: recorded as read, so the next read never shows it as new.
      else if (this.qualifies(pr)) { this.pendingReads.set(pr.key, { at: t, via, pr }); if (pr.status === 'active') n++ }
    }
    for (const key of input.keys ?? []) { const r = this.records.get(key); if (r && r.readAt === null && r.retiredAt === null && !this.pendingReads.has(key)) { this.pendingReads.set(key, { at: t, via, pr: null }); n++ } }
    if (!this.pendingReads.size) return 0
    this.flush()
    if (n) this.emitChanged({ added: 0, read: n, retired: 0 })
    return n
  }
  /** Writes pending read marks now (also retried by every commit). */
  flush(): boolean {
    if (!this.pendingReads.size) return true
    if (!this.ensure() || this.deps.paused?.()) return false
    try {
      this.withDb(this.loadedFile, db => {
        db.exec('BEGIN IMMEDIATE')
        try { this.readAll(db); this.flushReads(db, this.now()); db.exec('COMMIT') } catch (e) { try { db.exec('ROLLBACK') } catch {} throw e }
      })
      return true
    } catch (e) { this.fail(isBusy(e) ? 'busy' : 'mark_read', e); return false }
  }
  /** v0.8.4: record that a notification was shown (or skipped) for these PRs. */
  markNotified(keys: string[], state: Exclude<NotifyState, 'pending'> = 'sent'): number {
    if (!keys.length || !this.ensure() || this.deps.paused?.()) return 0
    const t = this.now()
    let n = 0
    try {
      this.withDb(this.loadedFile, db => {
        const st = db.prepare("UPDATE new_prs SET notify_state = ?, notified_at = ? WHERE pr_key = ? AND notify_state = 'pending'")
        for (const k of keys) { const r = st.run(state, t, k); if (Number(r.changes)) { n++; const rec = this.records.get(k); if (rec) { rec.notifyState = state; rec.notifiedAt = t } } }
      })
    } catch (e) { this.fail('notify', e) }
    return n
  }
  /** PRs waiting for a v0.8.4 notification: unread, not retired, notification pending. */
  pendingNotifications(): NewRecord[] { return this.unread().filter(r => r.notifyState === 'pending') }
  /** v0.8.4: may still be announced now (recorded, unread, not being marked read, not retired, notification pending). */
  notifiable(key: string): boolean { const r = this.records.get(key); return !!r && r.notifyState === 'pending' && r.readAt === null && r.retiredAt === null && r.status === 'active' && !this.pendingReads.has(key) }
  /** The data center moved, was restored or became unavailable: read the file again before the next use. */
  invalidate() { this.loadedFile = ''; if (this.state === 'ready') this.state = 'idle' }
  diagnostics() {
    let unread = 0, retired = 0, read = 0
    const notify: Record<NotifyState, number> = { pending: 0, sent: 0, skipped: 0, failed: 0, none: 0 }
    for (const r of this.records.values()) { if (r.retiredAt !== null) retired++; else if (r.readAt !== null) read++; else unread++; if (r.notifyState in notify) notify[r.notifyState]++ }
    return { state: this.state, file: this.loadedFile ? paths.basename(this.loadedFile) : '', scopes: this.coverage.size, records: this.records.size, unread, read, retired, notify, pendingReads: this.pendingReads.size, lastCommitAt: this.lastCommitAt ? new Date(this.lastCommitAt).toISOString() : '', stats: { ...this.stats }, lastError: this.lastError }
  }

  // ---- Internals --------------------------------------------------------------------------------------------------
  private emitChanged(info: { added: number; read: number; retired: number }) { try { this.deps.changed?.(info) } catch {} }
  private reset(state: NewPrTracker['state']) { this.coverage.clear(); this.floors.clear(); this.records.clear(); this.loadedFile = ''; this.state = state }
  private fail(operation: string, e: any) {
    // Codes only: never a path, URL or message text.
    this.lastError = { at: new Date(this.now()).toISOString(), code: operation + ':' + String(e?.code || (isBusy(e) ? 'busy' : 'error')).slice(0, 40) }
    if (operation !== 'busy') this.deps.log?.('[TFSPR] 新 PR 追蹤：' + this.lastError.code)
    if (operation === 'load') this.reset(e?.code === 'sqlite_unavailable' ? 'unavailable' : 'error')
  }
  private flushReads(db: any, t: number): number {
    let n = 0
    const read = db.prepare('UPDATE new_prs SET read_at = ?, read_via = ? WHERE pr_key = ? AND read_at IS NULL')
    const insert = db.prepare("INSERT OR IGNORE INTO new_prs (pr_key, collection, project_id, repo_id, pr_id, created_at, first_seen_at, status, read_at, read_via, notify_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'skipped')")
    for (const [key, m] of this.pendingReads) {
      const r = this.records.get(key)
      if (r) { if (r.readAt === null) { read.run(m.at, m.via, key); r.readAt = m.at; r.readVia = m.via; n++ } }
      else if (m.pr) {
        const pr = m.pr, rec: NewRecord = { key, collection: pr.collection, projectId: pr.projectId, repoId: pr.repoId, id: pr.id, createdAt: activityTime(pr.created), firstSeenAt: t, readAt: m.at, readVia: m.via, status: pr.status, retiredAt: null, notifyState: 'skipped', notifiedAt: null }
        insert.run(key, rec.collection, rec.projectId, rec.repoId, rec.id, rec.createdAt, rec.firstSeenAt, rec.status, rec.readAt, rec.readVia)
        this.records.set(key, rec)
      }
    }
    this.pendingReads.clear(); this.stats.read += n
    return n
  }
  /** Old retired or read records go; each raises its repository's floor so the PR is never judged new again. */
  private prune(db: any, t: number) {
    const gone = [...this.records.values()].filter(r => r.retiredAt !== null ? r.retiredAt < t - RETENTION.retiredDays * DAY : r.readAt !== null && r.readAt < t - RETENTION.readDays * DAY)
    if (!gone.length) return
    const floor = db.prepare('INSERT INTO floors (collection, repo_id, floor_at) VALUES (?, ?, ?) ON CONFLICT(collection, repo_id) DO UPDATE SET floor_at = MAX(floor_at, excluded.floor_at)')
    const del = db.prepare('DELETE FROM new_prs WHERE pr_key = ?')
    for (const r of gone) {
      floor.run(r.collection, r.repoId, r.createdAt); del.run(r.key); this.records.delete(r.key)
      const k = r.collection + '|' + r.repoId; this.floors.set(k, Math.max(this.floors.get(k) ?? 0, r.createdAt))
    }
  }
  private readAll(db: any) {
    const coverage = new Map<string, Coverage>(), floors = new Map<string, number>(), records = new Map<string, NewRecord>()
    for (const r of db.prepare('SELECT collection, scope, baseline_at, first_at FROM coverage').all() as any[]) coverage.set(covKey(r.collection, r.scope), { baselineAt: Number(r.baseline_at), firstAt: Number(r.first_at) })
    for (const r of db.prepare('SELECT collection, repo_id, floor_at FROM floors').all() as any[]) floors.set(r.collection + '|' + r.repo_id, Number(r.floor_at))
    for (const r of db.prepare('SELECT * FROM new_prs').all() as any[]) records.set(r.pr_key, { key: r.pr_key, collection: r.collection, projectId: r.project_id, repoId: r.repo_id, id: Number(r.pr_id), createdAt: Number(r.created_at), firstSeenAt: Number(r.first_seen_at), readAt: r.read_at === null ? null : Number(r.read_at), readVia: String(r.read_via ?? ''), status: String(r.status), retiredAt: r.retired_at === null ? null : Number(r.retired_at), notifyState: r.notify_state, notifiedAt: r.notified_at === null ? null : Number(r.notified_at) })
    this.coverage = coverage; this.floors = floors; this.records = records
  }
  /** Opens the database for one operation and always closes it (no connection stays open while a data center moves). */
  private withDb<T>(file: string, fn: (db: any) => T): T {
    const sqlite = sqliteModule()
    if (!sqlite) throw Object.assign(new Error('node:sqlite unavailable'), { code: 'sqlite_unavailable' })
    filesystem.mkdirSync(paths.dirname(file), { recursive: true })
    const db = new sqlite.DatabaseSync(file, { timeout: 0 })
    try {
      openSchema(db)
      return fn(db)
    } finally { try { db.close() } catch {} }
  }
}

/** Identity and schema of the tracking database; creates it on first use. A foreign or newer file is refused (never rewritten). */
export function openSchema(db: any) {
  const pragma = (name: string) => { const row = db.prepare('PRAGMA ' + name).get(); return row ? Object.values(row)[0] as any : null }
  // A short wait only: another Orca sharing this data center holds the lock for milliseconds; a longer one would block the worker.
  db.exec('PRAGMA busy_timeout = 200')
  db.exec('PRAGMA synchronous = FULL')
  const app = Number(pragma('application_id')), version = Number(pragma('user_version'))
  if (app !== 0 && app !== TRACK_APP_ID) throw Object.assign(new Error('foreign database'), { code: 'foreign_database' })
  if (version > TRACK_SCHEMA) throw Object.assign(new Error('newer schema'), { code: 'newer_schema' })
  if (version === TRACK_SCHEMA) return
  if (String(pragma('journal_mode = WAL')).toLowerCase() !== 'wal') throw Object.assign(new Error('wal unavailable'), { code: 'wal_unavailable' })
  db.exec('BEGIN IMMEDIATE')
  try {
    if (Number(pragma('user_version')) < TRACK_SCHEMA) {
      db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS coverage (collection TEXT NOT NULL, scope TEXT NOT NULL, baseline_at INTEGER NOT NULL, first_at INTEGER NOT NULL, PRIMARY KEY (collection, scope)) STRICT;
CREATE TABLE IF NOT EXISTS floors (collection TEXT NOT NULL, repo_id TEXT NOT NULL, floor_at INTEGER NOT NULL, PRIMARY KEY (collection, repo_id)) STRICT;
CREATE TABLE IF NOT EXISTS new_prs (
  pr_key TEXT PRIMARY KEY, collection TEXT NOT NULL, project_id TEXT NOT NULL, repo_id TEXT NOT NULL, pr_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL, first_seen_at INTEGER NOT NULL, read_at INTEGER, read_via TEXT, status TEXT NOT NULL, retired_at INTEGER,
  notify_state TEXT NOT NULL DEFAULT 'pending', notified_at INTEGER) STRICT;
CREATE INDEX IF NOT EXISTS new_prs_unread ON new_prs(collection, read_at, retired_at);`)
      db.exec('PRAGMA application_id = ' + TRACK_APP_ID)
      db.exec('PRAGMA user_version = ' + TRACK_SCHEMA)
      db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run('createdAt', new Date().toISOString())
    }
    db.exec('COMMIT')
  } catch (e) { try { db.exec('ROLLBACK') } catch {} throw e }
}

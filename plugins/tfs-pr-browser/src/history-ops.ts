import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { createReviewHistory } from './review-history'
import { createSqliteHistory, integrityOf, sqliteModule, DB_FILE, APPLICATION_ID, type SqliteHistory } from './review-store'
import { DataCenter, DataCenterError, newManifest, sqliteStorage, writeJsonAtomic, checkPath, realOf, inside, samePath, probeWrite, copyDatabase, databaseFingerprint, driveType, DEFAULT_DIRECTORIES, MANIFEST_FILE, type Busy, type Manifest } from './data-center'

/**
 * v0.6.1 review history operations on the current data center, each run with every writer stopped (DataCenter.exclusive):
 *
 * - migrate: v0.6.0 JSON history (schemaVersion 1) → reviews.sqlite (schemaVersion 2). Read through the v0.6.0 store
 *   itself (pending applied, damaged records rebuilt from the journal), written to reviews.sqlite.migrating in batches,
 *   verified (count, every record, PR URL and PR key queries, integrity_check), and only then renamed into place with the
 *   manifest upgraded. The JSON files stay where they are. A failure removes only the .migrating file: nothing changes.
 * - backup: Backup API copy to backups/review-history/, integrity checked.
 * - restore: a backup becomes the database; the current one (with its WAL/SHM) is kept as reviews.sqlite.replaced-<time>.
 * - exportJson: a complete v0.6.0 data center (manifest schemaVersion 1, settings, JSON history) in a new folder, so the
 *   records written since the migration can go back to v0.6.0. Never by editing the manifest alone.
 */
const fail = (code: string, message: string): never => { throw new DataCenterError(code, message) }
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
const yieldNow = () => new Promise<void>(r => setImmediate(r))
const BATCH = 200
/** Record fields only query() adds. */
const bare = ({ issueCounts, issueTotal, ...r }: any) => r
export const BACKUP_RE = /^reviews-\d{8}T\d{6}Z(-[a-z0-9-]{1,24})?\.sqlite$/

export type HistoryHost = {
  dataCenter: DataCenter
  /** Why the history may not change now: relay running, sends queued, events not written ('' = go). */
  blocker: (drain: boolean) => string | Promise<string>
  /** Closes the worker's open history (its SQLite connection) before files move. */
  closeHistory: () => void
  version: string
  /** Test hook: throws at a named stage to prove an interrupted operation changes nothing. */
  fault?: (stage: string) => void
}
export type MigrationReport = { at: string; records: number; unreadable: { requestId: string; code: string }[]; prUrls: number; prKeys: number; ms: number; integrity: string; dbBytes: number; jsonBytes?: number }

const remove = (file: string) => { for (const x of ['', '-wal', '-shm', '-journal']) fs.rmSync(file + x, { force: true }) }
const exists = (file: string) => fs.existsSync(file)

// ---- Migration -------------------------------------------------------------------------------------------------
export type MigrationState = { state: 'idle' | 'waiting' | 'running' | 'confirm' | 'done' | 'failed'; message: string; at: string | null; report?: MigrationReport | null; unreadable?: { requestId: string; code: string }[] }
export const migration: MigrationState = { state: 'idle', message: '', at: null, report: null }
/** "3 筆（corrupt_json 2、invalid_record 1）": counts by reason code only (no content). */
export const unreadableSummary = (list: { code: string }[]) => {
  const by = new Map<string, number>()
  for (const u of list) by.set(u.code, (by.get(u.code) ?? 0) + 1)
  return list.length + ' 筆（' + [...by].map(([c, n]) => c + ' ' + n).join('、') + '）'
}

/**
 * `acceptUnreadable`: the person saw which old records cannot be read and chose to convert the rest. Without it a
 * migration that meets unreadable records stops before switching (state 'confirm'); nothing is changed either way.
 */
export async function migrateHistory(host: HistoryHost, options: { acceptUnreadable?: boolean } = {}): Promise<{ ok: true; report: MigrationReport | null; already?: boolean } | { ok: false; code: string; message: string }> {
  const dc = host.dataCenter
  if (dc.engine === 'sqlite') return { ok: true, report: null, already: true }
  const run = await dc.exclusive(() => host.blocker(true), async progress => {
    const t0 = Date.now()
    const m = dc.manifest!, dir = dc.dir('reviewHistory')
    if (!dir || m.schemaVersion !== 1) fail('state', '資料中心不是 v0.6.0 格式，不需要遷移。')
    host.closeHistory()
    const target = path.join(dir, DB_FILE), temp = target + '.migrating'
    // Leftovers of an interrupted attempt: the .migrating file is ours (derived from JSON, never used); a reviews.sqlite
    // next to a schemaVersion 1 manifest was never switched to (nothing wrote to it): kept aside, not deleted.
    remove(temp)
    if (exists(target)) { const aside = target + '.unused-' + stamp(); fs.renameSync(target, aside); for (const x of ['-wal', '-shm']) if (exists(target + x)) fs.renameSync(target + x, aside + x) }
    const legacy = createReviewHistory(dir)
    legacy.retry()
    if (legacy.diagnostics().pending) fail('pending', '舊版審核歷程還有尚未寫入的事件（檔案可能被占用），未遷移；稍後會再試。')
    const ids = legacy.listIds(), unreadable: { requestId: string; code: string }[] = []
    let store: SqliteHistory | null = createSqliteHistory(dir, { file: temp, writer: 'migration', mode: 'blocking', codec: 'gzip' }), switched = false
    try {
      // 1. Copy in batches (each batch one transaction), yielding between batches.
      let written = 0
      for (let i = 0; i < ids.length; i += BATCH) {
        const r = legacy.records(ids.slice(i, i + BATCH))
        unreadable.push(...r.failed)
        if (r.records.length) written += store.importRecords(r.records)
        host.fault?.('copy')
        progress({ phase: 'copy', done: Math.min(ids.length, i + BATCH), total: ids.length, message: '正在轉換審核歷程 ' + Math.min(ids.length, i + BATCH) + ' / ' + ids.length + ' 筆…' })
        await yieldNow()
      }
      // Unreadable v0.6.0 records are never skipped silently: the person decides (their files stay where they are).
      if (unreadable.length && !options.acceptUnreadable) {
        migration.unreadable = unreadable.slice(0, 200)
        fail('unreadable', '有 ' + unreadableSummary(unreadable) + ' 舊版審核歷程無法讀取（v0.6.0 也讀不到），尚未轉換，原始檔案都保留在原處。確認後可略過這些紀錄繼續轉換。')
      }
      // 2. Verify every record read back equals what the v0.6.0 store reads, and collect the PR lookup keys.
      const urls = new Set<string>(), keys = new Set<string>(), bad = new Set(unreadable.map(u => u.requestId))
      let checked = 0
      for (let i = 0; i < ids.length; i += BATCH) {
        for (const r of legacy.records(ids.slice(i, i + BATCH).filter(id => !bad.has(id))).records) {
          const back = store.load(r.requestId)
          if (!isDeepStrictEqual(back, r)) fail('verify_failed', '轉換後的審核歷程與原始資料不一致（' + r.requestId.slice(0, 8) + '…），未切換。')
          if (r.prUrl) urls.add(r.prUrl); if (r.prKey) keys.add(r.prKey)
          checked++
        }
        progress({ phase: 'verify', done: Math.min(ids.length, i + BATCH), total: ids.length, message: '正在逐筆比對 ' + Math.min(ids.length, i + BATCH) + ' / ' + ids.length + ' 筆…' })
        await yieldNow()
      }
      if (checked !== written || store.listIds().length !== written) fail('verify_failed', '轉換後的筆數不一致（原始 ' + written + '、資料庫 ' + store.listIds().length + '），未切換。')
      // 3. Both PR lookups answer the same requests in the same order as v0.6.0.
      let n = 0
      const lookups: { prUrl?: string; prKey?: string }[] = [...[...urls].map(u => ({ prUrl: u })), ...[...keys].map(k => ({ prKey: k }))]
      for (const f of lookups) {
        const a = legacy.query(f).map(r => r.requestId), b = store.query(f).map(r => r.requestId)
        if (!isDeepStrictEqual(a, b)) fail('verify_failed', '轉換後以 ' + (f.prUrl ? 'PR 網址' : 'PR Key') + ' 查詢的結果與原始資料不一致，未切換。')
        if (++n % 100 === 0) { progress({ phase: 'verify', done: n, total: lookups.length, message: '正在比對 PR 查詢 ' + n + ' / ' + lookups.length + '…' }); await yieldNow() }
      }
      host.fault?.('verify')
      // 4. A self-contained file: WAL written back, connection closed, then integrity_check (worker thread).
      store.checkpoint('TRUNCATE'); store.close(); store = null
      progress({ phase: 'verify', done: 0, total: 0, message: '正在檢查資料庫完整性…' })
      const check = await integrityOf(temp)
      if (check.length !== 1 || check[0] !== 'ok') fail('verify_failed', '轉換後的資料庫未通過完整性檢查，未切換。')
      host.fault?.('integrity')
      // 5. Switch: the database into place, then the manifest (a copy of the old one goes to backups first).
      progress({ phase: 'switch', done: 0, total: 0, message: '正在切換到 SQLite 審核歷程…' })
      for (const x of ['-wal', '-shm']) fs.rmSync(temp + x, { force: true })
      fs.renameSync(temp, target)
      const report: MigrationReport = { at: new Date().toISOString(), records: written, unreadable, prUrls: urls.size, prKeys: keys.size, ms: Date.now() - t0, integrity: 'ok', dbBytes: fs.statSync(target).size }
      try {
        host.fault?.('manifest')
        await writeJsonAtomic(path.join(dc.dir('backups'), 'manifest-v1-' + stamp() + '.json'), m)
        await dc.replaceManifest({ ...m, schemaVersion: 2, ...sqliteStorage(), historyMigration: { from: 'json', at: report.at, records: written, plugin: host.version } } as Manifest)
      } catch (e) {
        // The manifest still says JSON: put the database back aside so nothing reads a half-switched state.
        try { fs.renameSync(target, temp); remove(temp) } catch {}
        throw e
      }
      switched = true
      try { await writeJsonAtomic(path.join(dir, 'migration-v2.json'), { format: 'orca-tfs-pr-browser.history-migration', schemaVersion: 1, ...report }) } catch {}
      return report
    } finally { if (store) try { store.close() } catch {} if (!switched) remove(temp) }
  })
  migration.at = new Date().toISOString()
  if (run.ok) { migration.state = 'done'; migration.report = run.value; migration.unreadable = undefined; migration.message = '已轉換 ' + run.value.records + ' 筆審核歷程到 SQLite。' + (run.value.unreadable.length ? '另有 ' + run.value.unreadable.length + ' 筆舊紀錄原本就無法讀取（v0.6.0 也讀不到），檔案保留在原處。' : ''); return { ok: true, report: run.value } }
  migration.state = run.code === 'blocked' || run.code === 'busy' || run.code === 'pending' ? 'waiting' : run.code === 'unreadable' ? 'confirm' : 'failed'
  if (run.code !== 'unreadable') migration.unreadable = undefined
  migration.message = run.message
  return run
}

// ---- Backup and restore ---------------------------------------------------------------------------------------
const backupDir = (dc: DataCenter) => { const d = dc.dir('backups'); return d ? path.join(d, 'review-history') : '' }
export function listBackups(dc: DataCenter): { name: string; bytes: number; at: string; rows: number | null }[] {
  const d = backupDir(dc)
  let names: string[] = []
  try { names = fs.readdirSync(d).filter(n => BACKUP_RE.test(n)) } catch { return [] }
  return names.sort().reverse().map(name => {
    const f = path.join(d, name), st = fs.statSync(f)
    let rows: number | null = null
    try { rows = databaseFingerprint(f).rows } catch {}
    return { name, bytes: st.size, at: st.mtime.toISOString(), rows }
  })
}
/** Backup API copy of the live database to backups/review-history/ (writers may continue: the copy is a consistent snapshot). */
export async function backupHistory(dc: DataCenter, reason = ''): Promise<{ name: string; rows: number; bytes: number }> {
  const t = dc.historyTarget()
  if (!t || t.engine !== 'sqlite') fail('state', '目前的審核歷程不是 SQLite，無法備份資料庫。')
  if (!exists(t!.file)) fail('missing', '審核歷程資料庫尚未建立（還沒有任何紀錄）。')
  const d = backupDir(dc)
  const name = 'reviews-' + stamp() + (reason ? '-' + reason.replace(/[^a-z0-9-]/gi, '').slice(0, 24).toLowerCase() : '') + '.sqlite'
  const dest = path.join(d, name)
  if (!inside(realOf(dc.root), realOf(d))) fail('unsafe', '備份資料夾不在資料中心內，未備份。')
  const r = await copyDatabase(t!.file, dest, { compare: false })
  return { name, rows: r.rows, bytes: fs.statSync(dest).size }
}
/** A backup file of this data center: a plain name in backups/review-history, really inside it, a database of this plugin. */
function backupFile(dc: DataCenter, name: string) {
  if (!BACKUP_RE.test(String(name))) fail('invalid', '備份名稱不正確。')
  const d = backupDir(dc), f = path.join(d, name)
  if (!exists(f) || !inside(realOf(d), realOf(f))) fail('missing', '找不到這份備份。')
  return f
}
export async function restoreHistory(host: HistoryHost, name: string) {
  const dc = host.dataCenter
  return dc.exclusive(() => host.blocker(true), async progress => {
    const t = dc.historyTarget(true)
    if (!t || t.engine !== 'sqlite') fail('state', '目前的審核歷程不是 SQLite，無法還原資料庫。')
    const source = backupFile(dc, name)
    progress({ phase: 'verify', done: 0, total: 0, message: '正在檢查備份…' })
    const check = await integrityOf(source)
    if (check.length !== 1 || check[0] !== 'ok') fail('verify_failed', '這份備份未通過完整性檢查，未還原。')
    assertOurs(source)
    const file = t!.file, restoring = file + '.restoring'
    remove(restoring)
    progress({ phase: 'copy', done: 0, total: 0, message: '正在複製備份…' })
    const copied = await copyDatabase(source, restoring)
    host.fault?.('restore-copy')
    // No connection may stay open on the current database while it is renamed (its WAL and SHM go with it).
    host.closeHistory()
    progress({ phase: 'switch', done: 0, total: 0, message: '正在切換資料庫…' })
    const replaced = file + '.replaced-' + stamp()
    if (exists(file)) {
      try { const s = createSqliteHistory(t!.dir, { file, writer: 'restore', mode: 'blocking', mustExist: true }); try { s.checkpoint('TRUNCATE') } finally { s.close() } } catch {}
      fs.renameSync(file, replaced)
      for (const x of ['-wal', '-shm']) if (exists(file + x)) fs.renameSync(file + x, replaced + x)
    }
    try {
      host.fault?.('restore-switch')
      fs.renameSync(restoring, file)
      const s = createSqliteHistory(t!.dir, { file, writer: 'restore', mode: 'blocking', mustExist: true })
      try { if (s.listIds().length !== copied.rows) fail('verify_failed', '還原後的筆數不一致。') } finally { s.close() }
    } catch (e) {
      // Put the previous database back exactly as it was.
      try { remove(file); if (exists(replaced)) { fs.renameSync(replaced, file); for (const x of ['-wal', '-shm']) if (exists(replaced + x)) fs.renameSync(replaced + x, file + x) } } catch {}
      throw e
    } finally { remove(restoring) }
    return { rows: copied.rows, replaced: exists(replaced) ? path.basename(replaced) : null }
  })
}
function assertOurs(file: string) {
  const db = new (sqliteModule().DatabaseSync)(file, { readOnly: true })
  try { const app = Number(Object.values(db.prepare('PRAGMA application_id').get() as any)[0]); if (app !== APPLICATION_ID) fail('foreign', '這不是本外掛的審核歷程資料庫，未還原。') } finally { db.close() }
}

// ---- Export to a v0.6.0 data center (rollback) -------------------------------------------------------------------
/** A suggested folder next to the data center (never inside it, so v0.6.0 can open it). */
export const exportSuggestion = (dc: DataCenter) => dc.root ? path.join(path.dirname(dc.root), path.basename(dc.root) + '-v060-' + stamp().slice(0, 15)) : ''
export async function exportJson(host: HistoryHost, input: unknown) {
  const dc = host.dataCenter
  const c = checkPath(input)
  if (!c.ok) return { ok: false as const, code: 'invalid', message: c.error }
  const target = c.path, real = realOf(target)
  if (/^[\\/]{2}/.test(real)) return { ok: false as const, code: 'invalid', message: '此路徑指向網路位置；請改用本機磁碟。' }
  if (dc.root && (samePath(realOf(dc.root), real) || inside(realOf(dc.root), real) || inside(real, realOf(dc.root)))) return { ok: false as const, code: 'invalid', message: '匯出位置不可在目前資料中心裡面，也不可包含它；請選擇一個獨立的新資料夾。' }
  if (await driveType(target) === 'Network') return { ok: false as const, code: 'network', message: '這是網路磁碟機；請改用本機磁碟。' }
  if (exists(target) && fs.readdirSync(target).filter(n => !/^(desktop\.ini|thumbs\.db)$/i.test(n)).length) return { ok: false as const, code: 'occupied', message: '資料夾不是空的；請指定新的資料夾或空資料夾。' }
  const w = probeWrite(target)
  if (!w.ok) return { ok: false as const, code: 'no_permission', message: '無法在此建立資料夾（' + w.code + '）。' }
  return dc.exclusive(() => host.blocker(true), async progress => {
    const t = dc.historyTarget(true)
    if (!t || t.engine !== 'sqlite') fail('state', '目前的審核歷程不是 SQLite，不需要匯出舊版格式。')
    const createdTarget = !exists(target)
    fs.mkdirSync(target, { recursive: true })
    const dirs = { ...DEFAULT_DIRECTORIES }, historyDir = path.join(target, dirs.reviewHistory)
    try {
      // Settings and Bot files as they are (portable JSON), then the history in the v0.6.0 layout.
      for (const name of ['settings', 'bots'] as const) {
        const from = dc.dir(name)
        for (const f of exists(from) ? fs.readdirSync(from, { withFileTypes: true }) : []) if (f.isFile() && !/\.tmp$/i.test(f.name)) { fs.mkdirSync(path.join(target, dirs[name]), { recursive: true }); fs.copyFileSync(path.join(from, f.name), path.join(target, dirs[name], f.name), fs.constants.COPYFILE_EXCL) }
      }
      for (const d of Object.values(dirs)) fs.mkdirSync(path.join(target, d), { recursive: true })
      const store = createSqliteHistory(t!.dir, { file: t!.file, writer: 'export', mode: 'blocking', mustExist: true })
      const index = new Map<string, Set<string>>(), hash = (k: string) => createHash('sha256').update(JSON.stringify(k)).digest('hex')
      let ids: string[] = []
      try {
        ids = store.listIds()
        for (let i = 0; i < ids.length; i += BATCH) {
          for (const id of ids.slice(i, i + BATCH)) {
            const r = store.load(id)
            if (!r) fail('unreadable', '有審核歷程紀錄無法讀取（' + id.slice(0, 8) + '…），未匯出。')
            const file = path.join(historyDir, 'records', id + '.json')
            fs.mkdirSync(path.dirname(file), { recursive: true })
            writeSync(file, JSON.stringify(r, null, 1))
            for (const k of [r.prUrl && 'url:' + r.prUrl, r.prKey && 'key:' + r.prKey].filter(Boolean) as string[]) { if (!index.has(k)) index.set(k, new Set()); index.get(k)!.add(id) }
          }
          host.fault?.('export')
          progress({ phase: 'copy', done: Math.min(ids.length, i + BATCH), total: ids.length, message: '正在匯出 ' + Math.min(ids.length, i + BATCH) + ' / ' + ids.length + ' 筆…' })
          await yieldNow()
        }
        fs.mkdirSync(path.join(historyDir, 'index'), { recursive: true })
        for (const [k, set] of index) writeSync(path.join(historyDir, 'index', hash(k) + '.json'), JSON.stringify([...set], null, 1))
        writeSync(path.join(historyDir, 'index-ready.json'), JSON.stringify({ schemaVersion: 1 }, null, 1))
        // Verify with the v0.6.0 store itself: same records, same PR lookups.
        const back = createReviewHistory(historyDir)
        const got = back.listIds()
        if (got.length !== ids.length) fail('verify_failed', '匯出後筆數不一致。')
        for (let i = 0; i < ids.length; i += BATCH) {
          const r = back.records(ids.slice(i, i + BATCH))
          if (r.failed.length) fail('verify_failed', '匯出的紀錄無法以 v0.6.0 格式讀取。')
          for (const rec of r.records) if (!isDeepStrictEqual(rec, store.load(rec.requestId))) fail('verify_failed', '匯出的紀錄與資料庫不一致。')
          progress({ phase: 'verify', done: Math.min(ids.length, i + BATCH), total: ids.length, message: '正在驗證 ' + Math.min(ids.length, i + BATCH) + ' / ' + ids.length + ' 筆…' })
          await yieldNow()
        }
        for (const k of index.keys()) {
          const f = k.startsWith('url:') ? { prUrl: k.slice(4) } : { prKey: k.slice(4) }
          if (!isDeepStrictEqual(back.query(f).map(bare), store.query(f).map(bare))) fail('verify_failed', '匯出後的 PR 查詢結果不一致。')
        }
      } finally { store.close() }
      // The manifest last: a v0.6.0 data center (schemaVersion 1) of its own identity, naming where it came from.
      const m = { ...newManifest(host.version, { engine: 'json' }), origin: { storageId: dc.manifest!.storageId, migratedAt: new Date().toISOString() } }
      await writeJsonAtomic(path.join(target, MANIFEST_FILE), m, { exclusive: true })
      return { path: target, records: ids.length }
    } catch (e) {
      try { if (createdTarget) fs.rmSync(target, { recursive: true, force: true }); else for (const n of fs.readdirSync(target)) fs.rmSync(path.join(target, n), { recursive: true, force: true }) } catch {}
      throw e
    }
  })
}
const writeSync = (file: string, text: string) => { const fd = fs.openSync(file, 'wx'); try { fs.writeFileSync(fd, text); fs.fsyncSync(fd) } finally { fs.closeSync(fd) } }

/** Data storage figures of the review history, from structured columns and file sizes only (cached by the caller). */
export function historyFigures(store: any, extra: { legacyBytes?: number | null } = {}) {
  if (!store || store.engine !== 'sqlite') return null
  const s = store.stats(), d = store.diagnostics?.()
  return { engine: 'sqlite', records: s.records, rawBytes: s.rawBytes, bodyBytes: s.bodyBytes, storedBytes: s.storedBytes, dbBytes: s.dbBytes, walBytes: s.walBytes, saving: s.rawBytes > 0 ? Math.max(0, 1 - s.bodyBytes / s.rawBytes) : null, gzipRows: s.gzipRows, plainRows: s.plainRows, outbox: s.outbox, waiting: s.waiting, unsaved: s.unsaved ?? 0, conflicts: s.conflicts, quarantined: s.quarantined, recoveredPartial: s.recoveredPartial ?? 0, recoveredComplete: s.recoveredComplete ?? 0, outboxSetAside: s.outboxSetAside ?? 0, isolateFailed: d?.stats?.isolateFailed ?? 0, lastError: d?.lastError ? { at: d.lastError.at, operation: d.lastError.operation, code: d.lastError.code } : null, legacyBytes: extra.legacyBytes ?? null }
}
export const _test = { BATCH, randomUUID }

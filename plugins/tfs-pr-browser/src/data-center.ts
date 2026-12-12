import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { execFile } from 'node:child_process'
import { DB_FILE, sqliteModule, integrityOf, backupDatabase } from './review-store'

/**
 * v0.6.0 data center: one folder the person chooses that holds the plugin's portable settings and the PR review
 * history, so a reinstall (or another Orca install on this computer) finds them again.
 *
 *   <root>/manifest.json   identity (storageId), schemaVersion and the directory layout (relative paths only)
 *   <root>/settings/*.json portable settings (no secrets: the plugin keeps none)
 *   <root>/pr-logs/        review history, written by the worker and the relay: v0.6.1 reviews.sqlite (manifest
 *                          schemaVersion 2); v0.6.0 records/, index/, journal/ (schemaVersion 1, kept after migrating)
 *   <root>/bots, cache, runtime, backups, logs
 *
 * Only Orca storage keeps the bootstrap (`dataCenter.v1`: where the data center is). The relay directories stay
 * in %LOCALAPPDATA%\Orca-TFSPR (they are run state, not data); the relay gets the history directory explicitly.
 * Nothing here deletes data the person owns: a migration copies, keeps the source and switches only after checking.
 */
export const DC_FORMAT = 'orca-tfs-pr-browser'
/** 1: v0.6.0 (JSON review history). 2: v0.6.1 (SQLite review history, `storage` and `compression` describe it). */
export const DC_SCHEMA = 2
export const DB_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.sqlite$/
/** Codecs a reader understands (written: none/gzip only). */
export const KNOWN_CODECS = ['none', 'gzip', 'brotli', 'zstd']
export const SETTINGS_FORMAT = 'orca-tfs-pr-browser.settings'
export const BOOTSTRAP_KEY = 'dataCenter.v1'
/** Last data center used on this computer (outside Orca storage, so a reinstall finds it). Never in a manifest. */
export const LOCATION_FILE = 'data-center-location.json'
export const MANIFEST_FILE = 'manifest.json'
export const JOURNAL_FILE = '.tfspr-migration.json'
export const LEGACY_HISTORY_DIR = 'review-history'
export const DIRECTORY_NAMES = ['settings', 'reviewHistory', 'bots', 'cache', 'runtime', 'backups', 'logs'] as const
export type DirName = typeof DIRECTORY_NAMES[number]
export const DEFAULT_DIRECTORIES: Record<DirName, string> = { settings: 'settings', reviewHistory: 'pr-logs', bots: 'bots', cache: 'cache', runtime: 'runtime', backups: 'backups', logs: 'logs' }
/** Storage key → settings file and field. The keys are the ones v0.5.x kept in Orca storage / settings. */
export const SETTING_FILES = {
  tfsCollectionUrl: { file: 'connection.json', field: 'tfsCollectionUrl' },
  prefs: { file: 'preferences.json', field: 'prefs' },
  'onboarding.v1.dismissed': { file: 'preferences.json', field: 'onboardingDismissed' },
  /** v0.7.1 first-run setup: { completed: true, at, version, via } once the person finished (or an upgrade skipped) it. */
  'setup.v1': { file: 'preferences.json', field: 'setup' },
  'layout.v1': { file: 'layout.json', field: 'layout' },
  'repoColors.v3': { file: 'appearance.json', field: 'repoColors' },
  'repositoryLinks.v1': { file: 'associations.json', field: 'repositoryLinks' },
  dispatchBot: { file: 'bots.json', field: 'dispatchBot' },
  /** v0.7.1 project / repository default Bots (the global default stays `dispatchBot`). */
  'botRouting.v1': { file: 'bots.json', field: 'routing' },
  /** v0.7.2 dispatch mode (Home Chat / direct), optional Model and Effort, and its revision. */
  'dispatchSettings.v1': { file: 'bots.json', field: 'dispatch' },
} as const
export type SettingKey = keyof typeof SETTING_FILES
/** Keys the panel itself reads and writes through the worker. */
export const PANEL_KEYS: readonly string[] = ['prefs', 'repoColors.v3', 'onboarding.v1.dismissed', 'setup.v1']
/** Copied by a migration. cache, runtime and logs belong to one location and are not carried. */
const PORTABLE_DIRS: DirName[] = ['settings', 'reviewHistory', 'bots', 'backups']
/** Lock, election and temporary files of a writer are never copied; a live SQLite database is copied by the Backup API. */
const SKIP_FILE = /^(writer\.lock|reap\.lock)$|\.(tmp|stale)$|\.sqlite\.(migrating|restoring)(-wal|-shm|-journal)?$/i
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const REL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}){0,3}$/
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i
const IGNORED_ENTRIES = new Set(['desktop.ini', 'thumbs.db', '.ds_store'])
const isWin = process.platform === 'win32'

export class DataCenterError extends Error { constructor(readonly code: string, message: string) { super(message) } }
function fail(code: string, message: string): never { throw new DataCenterError(code, message) }
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)

export const appDir = (env: NodeJS.ProcessEnv = process.env) => path.join(env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'Orca-TFSPR')
const norm = (p: string) => { const r = path.resolve(p); return isWin ? r.replace(/^[a-z]:/, d => d.toUpperCase()) : r }
export const samePath = (a: string, b: string) => !!a && !!b && (isWin ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b))
/** `child` lies strictly inside `parent`. */
export function inside(parent: string, child: string): boolean {
  const rel = path.relative(norm(parent), norm(child))
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel)
}
/** The real location (junctions and symbolic links resolved) of a path that may not exist yet. */
export function realOf(p: string): string {
  let probe = norm(p)
  const rest: string[] = []
  for (;;) {
    try { return path.join(fs.realpathSync.native(probe), ...rest.reverse()) } catch {}
    const up = path.dirname(probe)
    if (up === probe) return norm(p)
    rest.push(path.basename(probe)); probe = up
  }
}
const nearestExisting = (p: string) => { let probe = norm(p); while (!fs.existsSync(probe)) { const up = path.dirname(probe); if (up === probe) return ''; probe = up } return probe }

/**
 * A data-center folder typed by the person: a complete local path (drive letter on Windows), no network or device
 * path, no `.`/`..`, no characters or names Windows forbids, not a drive root. Chinese, spaces and other legal
 * characters are kept. Returns the normalized absolute path.
 */
export function checkPath(input: unknown): { ok: true; path: string } | { ok: false; error: string } {
  let raw = String(input ?? '').trim()
  if (/^"[^"]*"$/.test(raw)) raw = raw.slice(1, -1).trim()
  const no = (error: string) => ({ ok: false as const, error })
  if (!raw) return no('請輸入資料夾的完整路徑。')
  if (raw.length > 240) return no('路徑太長（超過 240 個字元）。')
  if (/[\u0000-\u001f\u007f]/.test(raw)) return no('路徑含控制字元。')
  if (isWin) {
    if (/^[\\/]{2}/.test(raw)) return no('不支援網路或裝置路徑（\\\\ 開頭）；目前只支援這台電腦的本機磁碟。')
    if (!/^[a-zA-Z]:[\\/]/.test(raw)) return no('請輸入含磁碟代號的完整路徑，例如 D:\\Orca\\TFS-PR-Browser。')
    if (/[<>"|?*:]/.test(raw.slice(2))) return no('路徑含 Windows 不允許的字元（< > : " | ? *）。')
  } else if (!path.isAbsolute(raw)) return no('請輸入完整路徑。')
  const parts = raw.slice(isWin ? 3 : 1).split(/[\\/]+/).filter(Boolean)
  if (!parts.length) return no('不可直接使用磁碟根目錄，請指定其中的資料夾，例如 D:\\Orca\\TFS-PR-Browser。')
  for (const s of parts) {
    if (s === '.' || s === '..') return no('路徑不可包含「.」或「..」。')
    if (isWin && (RESERVED.test(s) || /[ .]$/.test(s))) return no('資料夾名稱「' + s + '」在 Windows 不合法（保留名稱，或以空白、句點結尾）。')
  }
  return { ok: true, path: norm(raw) }
}

export type HistoryStorage = { engine: 'sqlite'; file: string; schemaVersion: number }
export type Manifest = {
  format: string; schemaVersion: number; storageId: string; createdAt: string
  directories: Record<DirName, string>
  /** schemaVersion 2: the review history engine (SQLite file in directories.reviewHistory, its own schema version). */
  storage?: { reviewHistory: HistoryStorage }
  compression: { reviewHistory: { enabled: boolean; algorithm: string; codecs?: string[] } }
  createdBy?: { plugin: string; version: string }
  origin?: { storageId: string; migratedAt: string }
  /** Set by a move: where (which storageId) and when the data was moved here; the storageId itself stays. */
  movedAt?: string
  historyMigration?: { from: 'json'; at: string; records: number; plugin: string }
}
/** Where and how the review history of a data center is kept. */
export type HistoryTarget = { dir: string; engine: 'json' | 'sqlite'; file: string; codec: 'gzip' | 'none' }
export type ManifestRead = { state: 'ok'; manifest: Manifest } | { state: 'missing' | 'corrupt' | 'foreign' | 'newer' | 'unsupported' | 'unreadable'; error: string; code?: string; schemaVersion?: number }

export const sqliteStorage = (): { storage: Manifest['storage']; compression: Manifest['compression'] } => ({
  storage: { reviewHistory: { engine: 'sqlite', file: DB_FILE, schemaVersion: 1 } },
  compression: { reviewHistory: { enabled: true, algorithm: 'adaptive', codecs: ['none', 'gzip'] } },
})
/**
 * A new manifest. `engine` 'sqlite' (default): schemaVersion 2. 'json': schemaVersion 1, only for a v0.5.x folder whose
 * JSON history is used in place until the migration converts it. A move keeps the source's storageId.
 */
export function newManifest(version: string, options: { reviewHistory?: string; origin?: Manifest['origin']; engine?: 'sqlite' | 'json'; storageId?: string; directories?: Record<DirName, string> } = {}): Manifest {
  const json = options.engine === 'json'
  return {
    format: DC_FORMAT, schemaVersion: json ? 1 : DC_SCHEMA, storageId: options.storageId ?? randomUUID(), createdAt: new Date().toISOString(),
    createdBy: { plugin: 'tfs-pr-browser', version },
    directories: { ...(options.directories ?? DEFAULT_DIRECTORIES), ...(options.reviewHistory ? { reviewHistory: options.reviewHistory } : {}) },
    ...(json ? { compression: { reviewHistory: { enabled: false, algorithm: 'none' } } } : sqliteStorage()),
    ...(options.origin ? { origin: options.origin } : {}),
  }
}

/**
 * Validates a manifest's text. Never repairs or rewrites anything. schemaVersion 1 (JSON history) and 2 (SQLite) are
 * both read; a version 1 data center is converted only by the review history migration, never by reading it.
 */
export function parseManifest(text: string): ManifestRead {
  let m: any
  try { m = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { return { state: 'corrupt', error: 'manifest.json 不是有效的 JSON。' } }
  if (!isObj(m)) return { state: 'corrupt', error: 'manifest.json 內容格式不正確。' }
  if (m.format !== DC_FORMAT) return { state: 'foreign', error: '這個資料夾的 manifest.json 不屬於 TFS PR 清單外掛。' }
  if (Number.isInteger(m.schemaVersion) && m.schemaVersion > DC_SCHEMA) return { state: 'newer', schemaVersion: m.schemaVersion, error: '資料格式版本 ' + m.schemaVersion + ' 比這版外掛支援的版本 ' + DC_SCHEMA + ' 新；請更新外掛。資料未變更。' }
  if (!Number.isInteger(m.schemaVersion) || m.schemaVersion < 1) return { state: 'corrupt', error: 'manifest.json 的 schemaVersion 不正確。' }
  if (!UUID.test(String(m.storageId))) return { state: 'corrupt', error: 'manifest.json 的 storageId 不正確。' }
  if (!Number.isFinite(Date.parse(m.createdAt))) return { state: 'corrupt', error: 'manifest.json 的 createdAt 不正確。' }
  const dirs: Record<string, string> = {}, given = isObj(m.directories) ? m.directories : {}
  for (const name of DIRECTORY_NAMES) {
    const v = given[name] ?? DEFAULT_DIRECTORIES[name]
    if (typeof v !== 'string' || !REL.test(v) || v.split('/').some(s => s === '.' || s === '..' || RESERVED.test(s))) return { state: 'corrupt', error: 'manifest.json 的目錄「' + name + '」不是安全的相對路徑。' }
    dirs[name] = v
  }
  if (new Set(Object.values(dirs).map(v => v.toLowerCase())).size !== DIRECTORY_NAMES.length) return { state: 'corrupt', error: 'manifest.json 的目錄設定重複。' }
  // One directory inside another (e.g. settings = pr-logs/settings) would let one part's files be taken for another's.
  const lower = Object.values(dirs).map(v => v.toLowerCase())
  if (lower.some(a => lower.some(b => a !== b && b.startsWith(a + '/')))) return { state: 'corrupt', error: 'manifest.json 的目錄設定互相包含。' }
  const c = m.compression?.reviewHistory
  if (m.schemaVersion === 1) {
    if (c && (c.enabled === true || (c.algorithm && c.algorithm !== 'none'))) return { state: 'unsupported', error: '這個資料中心啟用了本版外掛不支援的審核歷程壓縮；請更新外掛。資料未變更。' }
    return { state: 'ok', manifest: { ...m, directories: dirs as Record<DirName, string>, compression: { reviewHistory: { enabled: false, algorithm: 'none' } } } as Manifest }
  }
  const st = m.storage?.reviewHistory
  if (!isObj(st) || st.engine !== 'sqlite' || !DB_FILE_RE.test(String(st.file)) || !Number.isInteger(st.schemaVersion) || st.schemaVersion < 1) return { state: 'corrupt', error: 'manifest.json 的審核歷程儲存設定（storage.reviewHistory）不正確。' }
  if (st.schemaVersion > 1) return { state: 'newer', schemaVersion: m.schemaVersion, error: '審核歷程資料庫格式版本 ' + st.schemaVersion + ' 比這版外掛支援的版本 1 新；請更新外掛。資料未變更。' }
  const codecs = Array.isArray(c?.codecs) ? c.codecs : ['none', 'gzip']
  if (!isObj(c) || typeof c.enabled !== 'boolean' || !codecs.length || !codecs.every((x: any) => KNOWN_CODECS.includes(x))) return { state: 'unsupported', error: '這個資料中心的審核歷程壓縮設定本版外掛不支援；請更新外掛。資料未變更。' }
  return { state: 'ok', manifest: { ...m, directories: dirs as Record<DirName, string>, storage: { reviewHistory: { engine: 'sqlite', file: st.file, schemaVersion: st.schemaVersion } }, compression: { reviewHistory: { enabled: c.enabled, algorithm: String(c.algorithm || 'adaptive'), codecs } } } as Manifest }
}
export function readManifest(root: string): ManifestRead {
  let text: string
  try { text = fs.readFileSync(path.join(root, MANIFEST_FILE), 'utf8') } catch (e: any) {
    if (e?.code === 'ENOENT') return { state: 'missing', error: '資料夾內沒有 manifest.json。' }
    return { state: 'unreadable', code: String(e?.code || 'read_failed'), error: 'manifest.json 無法讀取（' + String(e?.code || '讀取失敗') + '，可能是權限不足或檔案被占用）。' }
  }
  return parseManifest(text)
}

/** Atomic JSON write: temp file (exclusive) → fsync → rename, retried briefly while Windows holds the target. */
export async function writeJsonAtomic(file: string, value: unknown, options: { exclusive?: boolean } = {}): Promise<void> {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.' + randomUUID() + '.tmp'
  try {
    const fd = fs.openSync(tmp, 'wx')
    try { fs.writeFileSync(fd, JSON.stringify(value, null, 1) + '\n'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    // Exclusive: never replaces an existing file (a manifest is written once).
    if (options.exclusive) { fs.copyFileSync(tmp, file, fs.constants.COPYFILE_EXCL); return }
    for (let i = 0; ; i++) {
      try { fs.renameSync(tmp, file); return } catch (e: any) { if (i >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(e?.code)) throw e; await new Promise(r => setTimeout(r, 40 * (i + 1))) }
    }
  } finally { try { fs.rmSync(tmp, { force: true }) } catch {} }
}
/** Creates and removes one small file (or folder, for a folder that does not exist yet) to prove write access. */
export function probeWrite(dir: string): { ok: boolean; code: string } {
  const existing = nearestExisting(dir)
  if (!existing) return { ok: false, code: 'ENOENT' }
  const name = '.tfspr-probe-' + randomUUID()
  try {
    if (samePath(existing, dir)) {
      const f = path.join(dir, name + '.tmp')
      fs.writeFileSync(f, 'probe', { flag: 'wx' })
      const back = fs.readFileSync(f, 'utf8'); fs.rmSync(f, { force: true })
      return { ok: back === 'probe', code: back === 'probe' ? '' : 'EIO' }
    }
    const d = path.join(existing, name)
    fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'probe.tmp'), 'probe', { flag: 'wx' }); fs.rmSync(d, { recursive: true, force: true })
    return { ok: true, code: '' }
  } catch (e: any) { return { ok: false, code: String(e?.code || 'EIO') } }
}
const freeBytes = (dir: string): number | null => {
  try { const at = nearestExisting(dir); const s = (fs as any).statfsSync?.(at); return s ? Number(s.bavail) * Number(s.bsize) : null } catch { return null }
}
const yieldNow = () => new Promise<void>(r => setImmediate(r))
/** Files under a directory (relative paths), never following junctions or symbolic links. */
async function listFiles(dir: string, out: { rel: string; size: number }[] = [], prefix = '', skipped = { links: 0 }, skipTop: Set<string> = new Set()): Promise<{ rel: string; size: number }[]> {
  let entries: fs.Dirent[]
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }) } catch (e: any) { if (e?.code === 'ENOENT') return out; throw e }
  for (const e of entries) {
    const rel = prefix ? prefix + '/' + e.name : e.name, full = path.join(dir, e.name)
    if (e.isSymbolicLink()) { skipped.links++; continue }
    if (e.isDirectory()) {
      // A junction is reported as a directory by readdir on some Node versions; lstat tells.
      if (fs.lstatSync(full).isSymbolicLink()) { skipped.links++; continue }
      await listFiles(full, out, rel, skipped)
    } else if (e.isFile() && !SKIP_FILE.test(e.name) && !(prefix === '' && skipTop.has(e.name.toLowerCase()))) out.push({ rel, size: fs.statSync(full).size })
    if (out.length % 200 === 0) await yieldNow()
  }
  return out
}

/** Folder names of file-sync clients. A SQLite database (and its -wal file) there may be synced half-written. */
const CLOUD = /^(onedrive( - .+)?|dropbox|google ?drive|我的雲端硬碟|icloud ?drive|icloud|box|box sync|mega|megasync|pcloud ?drive|nextcloud|owncloud|seadrive)$/i
/** A warning (not a refusal) when a path lies in a file-sync folder; '' otherwise. */
export function cloudFolder(p: string, env: NodeJS.ProcessEnv = process.env): string {
  const real = realOf(p)
  for (const k of ['OneDrive', 'OneDriveCommercial', 'OneDriveConsumer']) { const v = env[k]; if (v && (samePath(v, real) || inside(v, real) || samePath(v, p) || inside(v, p))) return 'OneDrive' }
  const hit = [...real.split(/[\\/]+/), ...path.resolve(p).split(/[\\/]+/)].find(seg => CLOUD.test(seg))
  return hit ? hit : ''
}
const driveTypes = new Map<string, Promise<string>>()
/**
 * Windows drive type of a path's drive letter ('Fixed', 'Removable', 'Network', 'CDRom', 'Ram', …; '' when unknown).
 * A mapped network drive has a letter like a local one: only the drive type tells them apart.
 */
export function driveType(p: string): Promise<string> {
  if (!isWin) return Promise.resolve('')
  const letter = /^([a-zA-Z]):/.exec(realOf(p))?.[1]?.toUpperCase()
  if (!letter) return Promise.resolve(/^[\\/]{2}/.test(realOf(p)) ? 'Network' : '')
  let found = driveTypes.get(letter)
  if (!found) {
    found = new Promise<string>(resolve => execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', "[System.IO.DriveInfo]::new('" + letter + ":\\').DriveType.ToString()"], { windowsHide: true, timeout: 15000, encoding: 'utf8' }, (e: any, out: string) => resolve(e ? '' : String(out || '').trim())))
    driveTypes.set(letter, found)
    void found.then(v => { if (!v) driveTypes.delete(letter) })
  }
  return found
}
/** Real path outside the data center: a junction or symbolic link inside it must not lead elsewhere. */
const escapes = (root: string, dir: string) => { const r = realOf(root), d = realOf(dir); return !(samePath(r, d) || inside(r, d)) }

export type Busy = { phase: 'check' | 'copy' | 'verify' | 'switch'; done: number; total: number; message: string } | null
export type Stats = { settingsFiles: number; historyRecords: number | null; bytes: number | null; measuredAt: string | null; legacyBytes?: number | null }
export type Inspection = {
  valid: boolean; error: string; path: string; state: string; message: string; modes: ('migrate' | 'fresh' | 'use')[]
  exists: boolean; current: boolean; isDefault: boolean; writable: boolean | null; writeError: string; reparse: boolean
  storageId: string | null; schemaVersion: number | null; freeBytes: number | null; incomplete: boolean
  /** File-sync client the folder lies in (a warning; '' when none). */
  cloud: string
  /** v0.7.1: what an existing data center holds (state 'center'), read only, so the person can confirm before using it. */
  preview?: CenterPreview
}
export type CenterPreview = { createdAt: string; engine: 'sqlite' | 'json'; reviewHistory: string; settings: string[]; connection: string; historyRecords: number | null }
/** Settings files and review history of an existing data center (manifest already valid). Never writes or repairs. */
export function previewCenter(root: string, m: Manifest): CenterPreview {
  const settingsDir = path.join(root, m.directories.settings), historyDir = path.join(root, m.directories.reviewHistory)
  let settings: string[] = []
  try { settings = fs.readdirSync(settingsDir).filter(n => /\.json$/i.test(n)).sort() } catch {}
  let connection = ''
  try { const d = JSON.parse(fs.readFileSync(path.join(settingsDir, 'connection.json'), 'utf8').replace(/^\uFEFF/, '')); if (d?.format === SETTINGS_FORMAT && typeof d.values?.tfsCollectionUrl === 'string') connection = d.values.tfsCollectionUrl.slice(0, 300) } catch {}
  const engine = m.storage?.reviewHistory?.engine === 'sqlite' ? 'sqlite' : 'json'
  let historyRecords: number | null = null
  if (engine === 'sqlite') {
    const s = sqliteModule(), file = path.join(historyDir, m.storage!.reviewHistory.file)
    if (s && fs.existsSync(file)) try { const db = new s.DatabaseSync(file, { readOnly: true }); try { historyRecords = Number(db.prepare('SELECT count(*) AS n FROM reviews').get().n) } finally { db.close() } } catch {}
  } else try { historyRecords = fs.readdirSync(path.join(historyDir, 'records')).filter(n => /^[0-9a-f-]{36}\.json$/i.test(n)).length } catch {}
  return { createdAt: m.createdAt, engine, reviewHistory: m.directories.reviewHistory, settings, connection, historyRecords }
}
type Store = { get(key: string): Promise<any>; set(key: string, value: any): Promise<void> }
export type DataCenterDeps = {
  /** Orca storage (`storage:own`): the bootstrap and, once, the v0.5.x values to import. */
  storage: Store
  /** Orca settings (`settings:own`): the v0.5.x TFS Collection URL to import once. */
  settings?: { get(key: string): Promise<any> }
  env?: NodeJS.ProcessEnv
  version: string
  post?: (event: string, payload: unknown) => void
  log?: (message: string) => void
}
type DocFile = { values: Record<string, unknown> }
const MESSAGES: Record<string, string> = {
  not_found: '資料中心資料夾不存在（可能是磁碟未連接、資料夾已被移動或刪除）。外掛不會在別處另建資料中心。',
  drive_missing: '磁碟不存在或無法存取。外掛不會在別處另建資料中心。',
  not_directory: '指定的位置不是資料夾。',
  manifest_missing: '資料夾內找不到 manifest.json，無法確認是本外掛的資料中心；外掛不會自動重建或覆蓋。',
}

/** The data center the worker uses. All reads and writes of portable settings go through it. */
export class DataCenter {
  readonly defaultRoot: string
  root = ''
  state: 'loading' | 'ready' | 'unavailable' = 'loading'
  error: { code: string; message: string } | null = null
  notice = ''
  readOnly = false
  manifest: Manifest | null = null
  busy: Busy = null
  private switching = false
  private docs = new Map<string, DocFile>()
  private chains = new Map<string, Promise<unknown>>()
  private listeners = new Set<(c: { key: string }) => void>()
  private opened: Promise<void> = Promise.resolve()
  private statsCache: { at: number; value: Stats } | null = null
  private measuring: Promise<Stats> | null = null
  constructor(private deps: DataCenterDeps) { this.defaultRoot = appDir(deps.env) }

  get ready() { return this.state === 'ready' }
  /** A switch is being checked or carried out: no send may start, no setting is saved. */
  get changing() { return this.switching || !!this.busy }
  get isDefault() { return samePath(this.root, this.defaultRoot) }
  /** Absolute directory of one part of the data center, always inside it. '' while it cannot be used. */
  dir(name: DirName): string {
    if (!this.ready || !this.manifest) return ''
    const full = path.join(this.root, ...this.manifest.directories[name].split('/'))
    return inside(this.root, full) && !escapes(this.root, full) ? full : ''
  }
  /** Where the review history is read and written; '' while unavailable or moving (no history writes then). */
  historyDir(): string { return this.busy ? '' : this.dir('reviewHistory') }
  /**
   * The review history's directory and engine; null while unavailable or busy (no history reads or writes then).
   * `duringOperation`: also while busy, for the exclusive operation itself (migration, backup, restore, export).
   */
  historyTarget(duringOperation = false): HistoryTarget | null {
    const dir = duringOperation ? this.dir('reviewHistory') : this.historyDir()
    if (!dir || !this.manifest) return null
    const st = this.manifest.storage?.reviewHistory
    if (this.manifest.schemaVersion < 2 || !st) return { dir, engine: 'json', file: '', codec: 'none' }
    return { dir, engine: 'sqlite', file: path.join(dir, st.file), codec: this.manifest.compression.reviewHistory.enabled && (this.manifest.compression.reviewHistory.codecs ?? []).includes('gzip') ? 'gzip' : 'none' }
  }
  get engine(): 'json' | 'sqlite' | null { return this.manifest ? (this.manifest.schemaVersion >= 2 && this.manifest.storage ? 'sqlite' : 'json') : null }
  /**
   * Runs one long data operation (history migration, backup, restore, export) with every writer stopped: `blocked` is
   * the caller's check; while it runs the data center is busy (no send, no setting saved, the history closed).
   */
  async exclusive<T>(blocked: () => Promise<string> | string, fn: (progress: (b: Busy) => void) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; code: string; message: string }> {
    await this.opened
    if (this.switching || this.busy) return { ok: false, code: 'busy', message: '已有一個資料儲存作業進行中。' }
    if (!this.ready) return { ok: false, code: 'unavailable', message: '資料中心目前無法使用。' }
    this.switching = true
    const progress = (b: Busy) => { this.busy = b; try { this.deps.post?.('dataCenter.progress', b) } catch {} }
    try {
      const why = await blocked()
      if (why) return { ok: false, code: 'blocked', message: why }
      progress({ phase: 'check', done: 0, total: 0, message: '正在準備…' })
      return { ok: true, value: await fn(progress) }
    } catch (e: any) {
      this.logError('exclusive', e)
      return { ok: false, code: String(e?.code || 'failed'), message: e instanceof DataCenterError ? e.message : '作業失敗（' + String(e?.code || '未知錯誤') + '）。' }
    } finally { this.switching = false; progress(null) }
  }
  /** Replaces this data center's manifest (history migration only), then reads it back. */
  async replaceManifest(next: Manifest): Promise<void> {
    if (!this.manifest || next.storageId !== this.manifest.storageId) fail('manifest_identity', '資料中心識別碼不一致，未變更 manifest.json。')
    const check = parseManifest(JSON.stringify(next))
    if (check.state !== 'ok') fail('manifest_invalid', '新的 manifest.json 未通過檢查（' + check.state + '），未變更。')
    await writeJsonAtomic(path.join(this.root, MANIFEST_FILE), next)
    const back = readManifest(this.root)
    if (back.state !== 'ok' || back.manifest.schemaVersion !== next.schemaVersion) fail('manifest_verify', 'manifest.json 寫入後讀回不一致。')
    this.manifest = back.manifest; this.statsCache = null
  }

  /** Finds and opens the data center at worker start (bootstrap → last location on this computer → default). */
  init(): Promise<void> {
    this.opened = (async () => {
      let boot: any = null
      try { boot = await this.deps.storage.get(BOOTSTRAP_KEY) } catch { boot = null }
      let root = isObj(boot) && typeof boot.dataDirectory === 'string' ? boot.dataDirectory : ''
      let expected = isObj(boot) && UUID.test(String(boot.storageId)) ? String(boot.storageId) : ''
      if (!root) {
        // No bootstrap (first start or a reinstall): the location this computer last used, when there is one.
        const hint = this.readHint()
        if (hint && !samePath(hint.path, this.defaultRoot)) { root = hint.path; expected = hint.storageId }
      }
      if (!root) root = this.defaultRoot
      await this.open(root, { init: samePath(root, this.defaultRoot) })
      if (this.ready && expected && this.manifest!.storageId !== expected) this.notice = '這個資料中心的識別碼與上次記錄的不同（資料夾可能被替換）。請確認是否為正確的資料中心。'
      if (this.ready) await this.remember(isObj(boot) ? boot : {})
    })()
    return this.opened
  }
  whenOpened() { return this.opened }

  private readHint(): { path: string; storageId: string } | null {
    try {
      const h = JSON.parse(fs.readFileSync(path.join(this.defaultRoot, LOCATION_FILE), 'utf8'))
      const c = checkPath(h?.path)
      return c.ok ? { path: c.path, storageId: UUID.test(String(h.storageId)) ? String(h.storageId) : '' } : null
    } catch { return null }
  }
  /** Bootstrap in Orca storage plus the computer-local location file. */
  private async remember(boot: Record<string, unknown>) {
    const next = { ...boot, dataDirectory: this.root, storageId: this.manifest!.storageId }
    try { if (JSON.stringify(boot) !== JSON.stringify(next)) await this.deps.storage.set(BOOTSTRAP_KEY, next) } catch (e) { this.logError('bootstrap_write', e) }
    try { await writeJsonAtomic(path.join(this.defaultRoot, LOCATION_FILE), { path: this.root, storageId: this.manifest!.storageId, at: new Date().toISOString() }) } catch {}
  }

  /** Opens a folder as the current data center. `init`: create the manifest when it is missing (default location only). */
  private async open(root: string, options: { init?: boolean } = {}) {
    this.state = 'loading'; this.error = null; this.notice = ''; this.readOnly = false; this.manifest = null
    this.docs.clear(); this.statsCache = null
    const unavailable = (code: string, message: string) => { this.state = 'unavailable'; this.error = { code, message }; this.logError('open', { code }) }
    const c = checkPath(root)
    this.root = c.ok ? c.path : String(root)
    if (!c.ok) return unavailable('invalid_path', c.error)
    if (!fs.existsSync(path.parse(this.root).root)) return unavailable('drive_missing', MESSAGES.drive_missing)
    let st: fs.Stats | null = null
    try { st = fs.statSync(this.root) } catch (e: any) { if (e?.code !== 'ENOENT') return unavailable(String(e?.code || 'stat_failed'), '無法存取資料中心資料夾（' + String(e?.code || '讀取失敗') + '）。') }
    if (!st && !options.init) return unavailable('not_found', MESSAGES.not_found)
    if (st && !st.isDirectory()) return unavailable('not_directory', MESSAGES.not_directory)
    let read = readManifest(this.root)
    if (read.state === 'missing' && options.init) {
      try {
        fs.mkdirSync(this.root, { recursive: true })
        // v0.5.x kept the review history in <app dir>\review-history: it stays where it is (no copy, no move).
        // Its JSON history is used where it is (schemaVersion 1) until the review history migration converts it.
        const legacy = fs.existsSync(path.join(this.root, LEGACY_HISTORY_DIR))
        await writeJsonAtomic(path.join(this.root, MANIFEST_FILE), newManifest(this.deps.version, legacy ? { reviewHistory: LEGACY_HISTORY_DIR, engine: 'json' } : {}), { exclusive: true })
      } catch (e: any) { if (e?.code !== 'EEXIST') return unavailable(String(e?.code || 'init_failed'), '無法初始化資料中心（' + String(e?.code || '寫入失敗') + '）。') }
      read = readManifest(this.root)
    }
    if (read.state !== 'ok') return unavailable(read.state === 'missing' ? 'manifest_missing' : 'manifest_' + read.state, read.state === 'missing' ? MESSAGES.manifest_missing : read.error)
    // A directory that is a junction or symbolic link to somewhere outside the data center is never used.
    for (const name of DIRECTORY_NAMES) { const d = path.join(this.root, ...read.manifest.directories[name].split('/')); if (fs.existsSync(d) && escapes(this.root, d)) return unavailable('unsafe_directory', '資料中心的「' + read.manifest.directories[name] + '」資料夾是指向資料中心以外的連結（Junction 或符號連結），為避免讀寫到其他位置，已停止使用。') }
    this.manifest = read.manifest
    const probe = probeWrite(this.root)
    this.readOnly = !probe.ok
    if (this.readOnly) this.notice = '資料中心目前只能讀取（' + probe.code + '：權限不足或檔案被占用）。設定變更不會儲存。'
    else for (const name of DIRECTORY_NAMES) { const d = path.join(this.root, ...this.manifest.directories[name].split('/')); if (inside(this.root, d)) try { fs.mkdirSync(d, { recursive: true }) } catch {} }
    try {
      const moved = JSON.parse(fs.readFileSync(path.join(this.dirOf('runtime'), 'relocated.json'), 'utf8'))
      if (moved?.at) this.notice = (this.notice ? this.notice + ' ' : '') + '這個資料中心的資料已於 ' + new Date(moved.at).toLocaleString('zh-TW', { hour12: false }) + ' 複製到另一個資料中心；若要使用新位置，請在「資料儲存」輸入該位置。'
    } catch {}
    this.state = 'ready'
  }
  private dirOf(name: DirName) { return this.manifest ? path.join(this.root, ...this.manifest.directories[name].split('/')) : '' }

  // ---- Portable settings (the Orca storage API shape, so existing stores use it unchanged) --------------------
  private need(write: boolean) {
    if (this.state === 'loading') fail('loading', '資料中心尚未載入完成。')
    if (!this.ready) fail(this.error?.code || 'unavailable', '資料中心目前無法使用：' + (this.error?.message || '未知原因') + ' 設定未讀取或未儲存。')
    if (write && this.changing) fail('busy', '資料儲存位置正在切換，暫停儲存設定；完成後再試。')
    if (write && this.readOnly) fail('read_only', '資料中心目前只能讀取，設定未儲存。')
  }
  private settingsFile(file: string) { return path.join(this.dirOf('settings'), file) }
  private readDoc(file: string): DocFile {
    let text: string
    try { text = fs.readFileSync(this.settingsFile(file), 'utf8') } catch (e: any) {
      if (e?.code === 'ENOENT') return { values: {} }
      fail('settings_unreadable', 'settings/' + file + ' 無法讀取（' + String(e?.code || '讀取失敗') + '）。')
    }
    let doc: any
    try { doc = JSON.parse(text!.replace(/^\uFEFF/, '')) } catch { fail('settings_corrupt', 'settings/' + file + ' 不是有效的 JSON；外掛不會覆寫，請修正或從 backups 還原。') }
    if (!isObj(doc) || doc.format !== SETTINGS_FORMAT || !isObj(doc.values)) fail('settings_corrupt', 'settings/' + file + ' 格式不正確；外掛不會覆寫，請修正或從 backups 還原。')
    if (doc.schemaVersion !== 1) fail('settings_newer', 'settings/' + file + ' 的格式版本 ' + String(doc.schemaVersion) + ' 不支援；請更新外掛。')
    return { values: doc.values }
  }
  private doc(file: string): DocFile { let d = this.docs.get(file); if (!d) { d = this.readDoc(file); this.docs.set(file, d) } return d }
  async get(key: string): Promise<any> {
    await this.opened
    const spec = (SETTING_FILES as Record<string, { file: string; field: string }>)[key]
    if (!spec) fail('unknown_key', '不支援的設定項目：' + key)
    this.need(false)
    const v = this.doc(spec.file).values[spec.field]
    return v === undefined ? null : JSON.parse(JSON.stringify(v))
  }
  async set(key: string, value: unknown): Promise<void> {
    await this.opened
    const spec = (SETTING_FILES as Record<string, { file: string; field: string }>)[key]
    if (!spec) fail('unknown_key', '不支援的設定項目：' + key)
    const text = value === undefined ? 'null' : JSON.stringify(value)
    if (text.length > 4_000_000) fail('too_large', '設定內容過大，未儲存。')
    const run = async () => {
      this.need(true)
      // Read again under the file's lock: what is on disk is the base (another key of the same file may have changed).
      const doc = this.readDoc(spec.file), values = { ...doc.values }
      if (value === null || value === undefined) delete values[spec.field]; else values[spec.field] = JSON.parse(text)
      await writeJsonAtomic(this.settingsFile(spec.file), { format: SETTINGS_FORMAT, schemaVersion: 1, updatedAt: new Date().toISOString(), values })
      this.docs.set(spec.file, { values })
      if (this.statsCache) this.statsCache.at = 0
    }
    const prev = this.chains.get(spec.file) ?? Promise.resolve()
    const next = prev.then(run, run)
    this.chains.set(spec.file, next.catch(() => {}))
    await next
    for (const l of this.listeners) try { l({ key }) } catch {}
  }
  /** The Orca StorageApi shape over this data center (for LayoutStore, Associations and the Bot choice). */
  storage() {
    return {
      get: (key: string) => this.get(key), set: (key: string, value: any) => this.set(key, value), delete: (key: string) => this.set(key, null),
      keys: async () => { const out: string[] = []; for (const k of Object.keys(SETTING_FILES)) if (await this.get(k).catch(() => null) !== null) out.push(k); return out },
      onDidChange: (listener: (c: { key: string }) => void) => { this.listeners.add(listener); return { dispose: () => { this.listeners.delete(listener) } } },
    }
  }
  private emitAll() { for (const key of Object.keys(SETTING_FILES)) for (const l of this.listeners) try { l({ key }) } catch {} }

  /**
   * Once per bootstrap: copies the v0.5.x values from Orca storage / settings into the data center. A value the data
   * center already has is never overwritten. The imported values are also saved in backups/ first.
   */
  async importLegacy(): Promise<{ imported: string[] }> {
    await this.opened
    if (!this.ready || this.readOnly) return { imported: [] }
    let boot: any = null
    try { boot = await this.deps.storage.get(BOOTSTRAP_KEY) } catch { return { imported: [] } }
    if (isObj(boot) && boot.legacyImported) return { imported: [] }
    const found: Record<string, unknown> = {}
    for (const key of Object.keys(SETTING_FILES)) {
      let v: unknown = null
      try { v = key === 'tfsCollectionUrl' ? await this.deps.settings?.get(key) : await this.deps.storage.get(key) } catch { continue }
      if (v === null || v === undefined || v === '') continue
      if (await this.get(key) !== null) continue
      found[key] = v
    }
    const keys = Object.keys(found)
    if (keys.length) {
      await this.writeBackup('orca-storage-import', { source: 'Orca storage / settings (v0.5.x)', values: found })
      for (const k of keys) await this.set(k, found[k])
    }
    try { await this.deps.storage.set(BOOTSTRAP_KEY, { ...(isObj(boot) ? boot : {}), dataDirectory: this.root, storageId: this.manifest!.storageId, legacyImported: new Date().toISOString() }) } catch (e) { this.logError('bootstrap_write', e) }
    return { imported: keys }
  }
  /** A copy of every settings file in backups/ (before an import replaces settings). Never removed automatically. */
  async backupSettings(reason: string) {
    this.need(true)
    const files: Record<string, unknown> = {}
    for (const n of fs.existsSync(this.dirOf('settings')) ? fs.readdirSync(this.dirOf('settings')) : []) if (/^[a-z-]+\.json$/.test(n)) try { files[n] = JSON.parse(fs.readFileSync(this.settingsFile(n), 'utf8')) } catch { files[n] = null }
    return this.writeBackup(reason, { files })
  }
  private async writeBackup(reason: string, body: Record<string, unknown>) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
    const file = path.join(this.dirOf('backups'), 'settings-' + stamp + '-' + reason.replace(/[^a-z0-9-]/gi, '') + '-' + randomUUID().slice(0, 8) + '.json')
    await writeJsonAtomic(file, { format: 'orca-tfs-pr-browser.backup', schemaVersion: 1, reason, createdAt: new Date().toISOString(), plugin: this.deps.version, ...body })
    return path.basename(file)
  }
  /** Categorical error log in logs/ (operation and error code only: never paths, URLs, input or messages). */
  logError(operation: string, e: any) {
    const line = JSON.stringify({ at: new Date().toISOString(), operation, code: String(e?.code || 'error').slice(0, 40) })
    this.deps.log?.('[TFSPR data-center] ' + line)
    try { const d = this.dirOf('logs'); if (d && this.ready && !this.readOnly) { fs.mkdirSync(d, { recursive: true }); fs.appendFileSync(path.join(d, 'data-center.jsonl'), line + '\n') } } catch {}
  }

  // ---- Status and statistics --------------------------------------------------------------------------------
  /** Counts read with one directory listing each; the size only after `measure()` (never on every status call). */
  async stats(): Promise<Stats | null> {
    if (!this.ready) return null
    if (this.statsCache && Date.now() - this.statsCache.at < 60000) return this.statsCache.value
    const count = async (dir: string, re: RegExp) => { try { return (await fs.promises.readdir(dir)).filter(n => re.test(n)).length } catch { return 0 } }
    // SQLite: the worker adds the record count from the database (structured columns, nothing decoded).
    const value: Stats = { settingsFiles: await count(this.dirOf('settings'), /^[a-z-]+\.json$/), historyRecords: this.engine === 'sqlite' ? null : await count(path.join(this.dirOf('reviewHistory'), 'records'), /^[0-9a-f-]{36}\.json(\.gz)?$/i), bytes: this.statsCache?.value.bytes ?? null, measuredAt: this.statsCache?.value.measuredAt ?? null, legacyBytes: this.statsCache?.value.legacyBytes ?? null }
    this.statsCache = { at: Date.now(), value }
    return value
  }
  /** Size of the data center's own directories, read asynchronously in small steps. */
  measure(): Promise<Stats | null> {
    if (!this.ready) return Promise.resolve(null)
    return this.measuring ??= (async () => {
      let bytes = 0, legacyBytes = 0
      try { bytes += fs.statSync(path.join(this.root, MANIFEST_FILE)).size } catch {}
      // The v0.6.0 JSON history a migration left in place (records, index, journal …) is counted on its own.
      const legacy = /^(records|index|journal|pending|conflicts)\/|^(index-ready\.json|errors\.jsonl|writer\.lock|reap\.lock)$/
      for (const name of DIRECTORY_NAMES) for (const f of await listFiles(this.dirOf(name)).catch(() => [])) { bytes += f.size; if (name === 'reviewHistory' && this.engine === 'sqlite' && legacy.test(f.rel)) legacyBytes += f.size }
      const base = await this.stats()
      const value = { ...(base as Stats), bytes, legacyBytes: this.engine === 'sqlite' ? legacyBytes : null, measuredAt: new Date().toISOString() }
      this.statsCache = { at: Date.now(), value }
      return value
    })().finally(() => { this.measuring = null })
  }
  status() {
    return {
      state: this.state, root: this.root, isDefault: this.isDefault, defaultRoot: this.defaultRoot, readOnly: this.readOnly,
      error: this.error, notice: this.notice, busy: this.busy,
      storageId: this.manifest?.storageId ?? null, schemaVersion: this.manifest?.schemaVersion ?? null, createdAt: this.manifest?.createdAt ?? null,
      directories: this.manifest?.directories ?? null, historyDir: this.dir('reviewHistory'),
      layout: this.manifest ? (this.manifest.directories.reviewHistory === LEGACY_HISTORY_DIR ? 'legacy' : 'standard') : null,
      origin: this.manifest?.origin ?? null, engine: this.engine, historyFile: this.manifest?.storage?.reviewHistory.file ?? null,
      historyMigration: this.manifest?.historyMigration ?? null, movedAt: this.manifest?.movedAt ?? null,
      cloud: this.ready ? cloudFolder(this.root, this.deps.env) : '',
    }
  }

  // ---- Choosing another location --------------------------------------------------------------------------
  /** What a folder holds and which actions are safe there. Writes nothing except a removed probe file. */
  inspect(input: unknown): Inspection {
    const base: Inspection = { valid: false, error: '', path: '', state: 'invalid', message: '', modes: [], exists: false, current: false, isDefault: false, writable: null, writeError: '', reparse: false, storageId: null, schemaVersion: null, freeBytes: null, incomplete: false, cloud: '' }
    const c = checkPath(input)
    if (!c.ok) return { ...base, error: c.error, message: c.error }
    const p = c.path, real = realOf(p)
    const r: Inspection = { ...base, valid: true, path: p, current: samePath(p, this.root), isDefault: samePath(p, this.defaultRoot), reparse: !samePath(real, p), cloud: cloudFolder(p, this.deps.env) }
    // A junction or symbolic link that leads to a network share is a network path.
    if (/^[\\/]{2}/.test(real)) return { ...r, valid: false, state: 'invalid', message: '此路徑經過連結後指向網路位置；目前只支援這台電腦的本機磁碟。', modes: [] }
    const stop = (state: string, message: string) => ({ ...r, state, message, modes: [], valid: state === 'current' })
    if (r.current) return stop('current', '這就是目前使用的資料中心。')
    // The relay directories hold run state of this computer, never a data center.
    for (const d of ['relay-v5', 'relay-v4', 'relay']) { const rd = realOf(path.join(this.defaultRoot, d)); if (samePath(rd, real) || inside(rd, real)) return stop('invalid', '不可使用中繼的執行目錄。') }
    if (this.root && this.ready) {
      const cur = realOf(this.root)
      if (samePath(cur, real)) return stop('current', '這個路徑（經過連結或 Junction）就是目前使用的資料中心。')
      if (inside(cur, real)) return stop('invalid', '不可選擇目前資料中心裡面的資料夾。')
      if (inside(real, cur)) return stop('invalid', '不可選擇包含目前資料中心的上層資料夾，請改用一個獨立的資料夾。')
    }
    if (!fs.existsSync(path.parse(p).root)) return stop('drive_missing', '磁碟 ' + path.parse(p).root + ' 不存在或無法存取。')
    let st: fs.Stats | null = null
    try { st = fs.statSync(p) } catch (e: any) { if (e?.code !== 'ENOENT') return stop('unreadable', '無法存取資料夾（' + String(e?.code || '讀取失敗') + '）。') }
    const w = probeWrite(p)
    r.writable = w.ok; r.writeError = w.code; r.freeBytes = freeBytes(p)
    if (!st) {
      if (!r.writable) return stop('no_permission', '資料夾不存在，且無法在上層建立（' + w.code + '）。')
      return { ...r, state: 'new', message: '資料夾不存在，套用時會建立新的資料中心。', modes: ['migrate', 'fresh'] }
    }
    r.exists = true
    if (!st.isDirectory()) return stop('invalid', '指定的位置不是資料夾。')
    let names: string[]
    try { names = fs.readdirSync(p) } catch (e: any) { return stop('unreadable', '無法讀取資料夾內容（' + String(e?.code || '讀取失敗') + '）。') }
    const m = readManifest(p)
    if (m.state === 'ok') {
      r.storageId = m.manifest.storageId; r.schemaVersion = m.manifest.schemaVersion
      r.preview = previewCenter(p, m.manifest)
      return { ...r, state: 'center', message: '這是既有的資料中心（建立於 ' + new Date(m.manifest.createdAt).toLocaleString('zh-TW', { hour12: false }) + '）。可直接使用其中的設定與審核歷程；不會覆蓋或合併。' + (r.writable ? '' : ' 注意：目前沒有寫入權限，只能讀取。'), modes: ['use'] }
    }
    if (m.state !== 'missing') return stop(m.state === 'unreadable' ? 'unreadable' : m.state, m.error + (m.state === 'corrupt' || m.state === 'foreign' ? ' 外掛不會覆蓋或重建；請修正 manifest.json，或選擇其他資料夾。' : ''))
    if (r.isDefault && names.includes(LEGACY_HISTORY_DIR)) return { ...r, state: 'legacy', message: '這是 v0.5.x 的外掛資料目錄，含有審核歷程；套用時會在原處建立 manifest.json，不搬移檔案。', modes: r.writable ? ['use'] : [] }
    const journal = names.includes(JOURNAL_FILE) ? this.readJournal(p) : null
    const others = names.filter(n => !IGNORED_ENTRIES.has(n.toLowerCase()) && n !== JOURNAL_FILE && !(journal && journal.created.includes(n)))
    if (names.includes(JOURNAL_FILE) && !journal) return stop('occupied', '資料夾內有無法辨識的搬移紀錄（' + JOURNAL_FILE + '），外掛不會刪除；請選擇其他資料夾。')
    if (others.length) return stop('occupied', '資料夾已有其他檔案（' + others.length + ' 項），且不是本外掛的資料中心。外掛不會覆蓋或合併，請選擇空資料夾或既有資料中心。')
    if (!r.writable) return stop('no_permission', '沒有寫入權限（' + w.code + '），無法在此建立資料中心。')
    r.incomplete = !!journal
    return { ...r, state: journal ? 'incomplete' : 'empty', message: journal ? '資料夾內有上次中斷的搬移暫存資料（來源資料未受影響）。重新搬移或建立時會先清除這些暫存資料。' : '空資料夾，可建立新的資料中心。', modes: ['migrate', 'fresh'] }
  }
  private readJournal(root: string): { id: string; created: string[] } | null {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(root, JOURNAL_FILE), 'utf8'))
      const known = new Set(Object.values(DEFAULT_DIRECTORIES))
      if (j?.format !== DC_FORMAT + '.migration' || !Array.isArray(j.created) || !j.created.every((n: any) => known.has(n))) return null
      return { id: String(j.id || ''), created: j.created }
    } catch { return null }
  }
  /** Removes what an interrupted migration created (only the directories its journal lists, then the journal). */
  private clearIncomplete(root: string) {
    const j = this.readJournal(root)
    if (!j) return
    for (const n of j.created) { const d = path.join(root, n); if (inside(root, d)) fs.rmSync(d, { recursive: true, force: true }) }
    fs.rmSync(path.join(root, JOURNAL_FILE), { force: true })
  }

  /**
   * Switches to another folder. `use`: an existing data center as it is. `fresh`: a new, empty data center.
   * `migrate`: copy this data center's portable data there, verify it, then switch (the source stays as it is).
   * `blocked`: the caller's check that nothing (relay, queued sends, pending history events) writes right now.
   * On any failure the current data center stays in use and what this call created at the target is removed.
   */
  async switchTo(input: unknown, mode: 'use' | 'fresh' | 'migrate', blocked: () => Promise<string> | string): Promise<{ ok: true; status: ReturnType<DataCenter['status']>; copied?: { files: number; bytes: number; records: number } } | { ok: false; code: string; message: string }> {
    await this.opened
    if (this.switching || this.busy) return { ok: false, code: 'busy', message: '已有一個資料儲存作業進行中。' }
    this.switching = true
    const progress = (b: Busy) => { this.busy = b; try { this.deps.post?.('dataCenter.progress', b) } catch {} }
    const previous = this.root, wasReady = this.ready
    try {
      // Checked before `busy` is set: while busy the review history is closed, and the check reads it.
      const why = await blocked()
      if (why) return { ok: false, code: 'blocked', message: why }
      progress({ phase: 'check', done: 0, total: 0, message: '正在檢查目的地…' })
      const target = this.inspect(input)
      if (!target.valid || target.current) return { ok: false, code: 'invalid', message: target.message || target.error }
      if (await driveType(target.path) === 'Network') return { ok: false, code: 'network', message: '這是網路磁碟機（對應的網路位置）。審核歷程資料庫不支援網路磁碟，請改用本機磁碟。' }
      if (!target.modes.includes(mode)) return { ok: false, code: 'mode', message: target.message + (mode === 'migrate' && !this.ready ? '' : '（此位置不能「' + ({ use: '使用既有資料', fresh: '建立新資料中心', migrate: '搬移目前資料' } as const)[mode] + '」）') }
      if (mode === 'migrate' && (!wasReady || !this.manifest)) return { ok: false, code: 'source', message: '目前的資料中心無法使用，不能搬移；可改選既有資料中心或建立新的資料中心。' }
      let copied: { files: number; bytes: number; records: number } | undefined
      if (mode === 'migrate') copied = await this.copyTo(target.path, progress)
      else if (mode === 'fresh') {
        if (target.incomplete) this.clearIncomplete(target.path)
        fs.mkdirSync(target.path, { recursive: true })
        await writeJsonAtomic(path.join(target.path, MANIFEST_FILE), newManifest(this.deps.version), { exclusive: true })
      }
      progress({ phase: 'switch', done: 0, total: 0, message: '正在切換到新的資料中心…' })
      const sourceManifest = this.manifest, sourceRuntime = this.ready ? this.dirOf('runtime') : ''
      await this.open(target.path, { init: mode === 'use' && target.state === 'legacy' })
      if (!this.ready) {
        const err = this.error
        await this.open(previous, { init: samePath(previous, this.defaultRoot) })
        return { ok: false, code: 'open_failed', message: '無法開啟新的資料中心（' + (err?.message || '未知原因') + '），仍使用原本的位置。' }
      }
      let boot: any = null
      try { boot = await this.deps.storage.get(BOOTSTRAP_KEY) } catch {}
      await this.remember({ ...(isObj(boot) ? boot : {}), legacyImported: (isObj(boot) && boot.legacyImported) || new Date().toISOString() })
      // A note in the source (no path): opened again after a reinstall, it says its data now lives elsewhere.
      if (mode === 'migrate' && sourceRuntime && sourceManifest) try { await writeJsonAtomic(path.join(sourceRuntime, 'relocated.json'), { at: new Date().toISOString(), targetStorageId: this.manifest!.storageId }) } catch {}
      this.emitAll()
      return { ok: true, status: this.status(), ...(copied ? { copied } : {}) }
    } catch (e: any) {
      this.logError('switch_' + mode, e)
      if (!samePath(this.root, previous)) await this.open(previous, { init: samePath(previous, this.defaultRoot) })
      return { ok: false, code: String(e?.code || 'failed'), message: (e instanceof DataCenterError ? e.message : '資料儲存作業失敗（' + String(e?.code || '未知錯誤') + '）') + '。仍使用原本的資料中心，來源資料未變更。' }
    } finally { this.switching = false; progress(null) }
  }

  /** Copies the portable directories to `target`, verifies every byte and record, then writes the manifest last. */
  private async copyTo(target: string, progress: (b: Busy) => void) {
    const sources = PORTABLE_DIRS.map(name => ({ name, from: this.dirOf(name), to: DEFAULT_DIRECTORIES[name] }))
    // The live review history database is copied by the SQLite Backup API, never byte by byte (its WAL may hold data).
    const dbName = this.engine === 'sqlite' ? this.manifest!.storage!.reviewHistory.file : ''
    const dbFrom = dbName ? path.join(this.dirOf('reviewHistory'), dbName) : ''
    const live = new Set(dbName ? [dbName, dbName + '-wal', dbName + '-shm', dbName + '-journal'].map(n => n.toLowerCase()) : [])
    const files: { from: string; to: string; rel: string; size: number }[] = []
    for (const s of sources) for (const f of await listFiles(s.from, [], '', { links: 0 }, s.name === 'reviewHistory' ? live : new Set())) files.push({ from: path.join(s.from, ...f.rel.split('/')), to: path.join(target, s.to, ...f.rel.split('/')), rel: s.to + '/' + f.rel, size: f.size })
    const dbBytes = dbFrom ? ['', '-wal'].reduce((n, x) => { try { return n + fs.statSync(dbFrom + x).size } catch { return n } }, 0) : 0
    const bytes = files.reduce((n, f) => n + f.size, 0) + dbBytes
    const free = freeBytes(target)
    if (free !== null && free < bytes * 1.2 + 10 * 1048576) fail('no_space', '目的地可用空間不足（需要約 ' + Math.ceil((bytes * 1.2) / 1048576 + 10) + ' MB）。')
    const snapshot = files.map(f => f.rel + ':' + f.size).join('|')
    const existed = fs.existsSync(target)
    if (existed && this.readJournal(target)) this.clearIncomplete(target)
    const created = Object.values(DEFAULT_DIRECTORIES)
    fs.mkdirSync(target, { recursive: true })
    // The journal names what this copy creates, so an interrupted copy can be recognized and cleared later.
    await writeJsonAtomic(path.join(target, JOURNAL_FILE), { format: DC_FORMAT + '.migration', id: randomUUID(), startedAt: new Date().toISOString(), created }, { exclusive: true })
    try {
      for (const d of created) fs.mkdirSync(path.join(target, d), { recursive: true })
      let done = 0
      for (const f of files) {
        fs.mkdirSync(path.dirname(f.to), { recursive: true })
        await fs.promises.copyFile(f.from, f.to, fs.constants.COPYFILE_EXCL)
        if (++done % 25 === 0 || done === files.length) progress({ phase: 'copy', done, total: files.length, message: '正在複製 ' + done + ' / ' + files.length + ' 個檔案…' })
      }
      // Verification: identical bytes, settings parse, every review record and index entry reads back.
      let records = 0
      done = 0
      for (const f of files) {
        const [a, b] = await Promise.all([fs.promises.readFile(f.from), fs.promises.readFile(f.to)])
        if (!a.equals(b)) fail('verify_failed', '複製後的檔案內容不一致（' + f.rel + '）')
        if (f.rel.startsWith(DEFAULT_DIRECTORIES.settings + '/') && f.rel.endsWith('.json')) { try { const d = JSON.parse(b.toString('utf8')); if (d?.format !== SETTINGS_FORMAT) throw 0 } catch { fail('verify_failed', '設定檔無法讀取（' + f.rel + '）') } }
        const rec = new RegExp('^' + DEFAULT_DIRECTORIES.reviewHistory + '/records/([0-9a-f-]{36})\\.json$', 'i').exec(f.rel)
        if (rec) { let r: any = null; try { r = JSON.parse(b.toString('utf8')) } catch {} if (r?.schemaVersion !== 1 || String(r.requestId).toLowerCase() !== rec[1].toLowerCase()) fail('verify_failed', '審核歷程紀錄無法讀取（' + f.rel + '）'); records++ }
        if (new RegExp('^' + DEFAULT_DIRECTORIES.reviewHistory + '/index/[0-9a-f]{64}\\.json$').test(f.rel)) { let ids: any = null; try { ids = JSON.parse(b.toString('utf8')) } catch {} if (!Array.isArray(ids)) fail('verify_failed', '審核索引無法讀取（' + f.rel + '）') }
        if (++done % 25 === 0 || done === files.length) progress({ phase: 'verify', done, total: files.length, message: '正在驗證 ' + done + ' / ' + files.length + ' 個檔案…' })
      }
      // The review history database: Backup API copy, then integrity, row count and every row's size and CRC compared.
      let dbRows = 0, dbFingerprint = ''
      if (dbFrom && fs.existsSync(dbFrom)) {
        progress({ phase: 'copy', done: files.length, total: files.length, message: '正在以 SQLite 備份 API 複製審核歷程資料庫…' })
        const r = await copyDatabase(dbFrom, path.join(target, DEFAULT_DIRECTORIES.reviewHistory, dbName))
        dbRows = r.rows; dbFingerprint = r.fingerprint; records += r.rows
        progress({ phase: 'verify', done: files.length, total: files.length, message: '已驗證審核歷程資料庫（' + r.rows + ' 筆）。' })
      }
      // Nothing may have written to the source meanwhile (the caller stopped every writer; this proves it).
      const again: string[] = []
      for (const s of sources) for (const f of await listFiles(s.from, [], '', { links: 0 }, s.name === 'reviewHistory' ? live : new Set())) again.push(s.to + '/' + f.rel + ':' + f.size)
      if (again.join('|') !== snapshot) fail('source_changed', '搬移期間來源資料有變動，為避免遺漏已中止')
      if (dbFrom && fs.existsSync(dbFrom) && databaseFingerprint(dbFrom).fingerprint !== dbFingerprint) fail('source_changed', '搬移期間審核歷程資料庫有變動，為避免遺漏已中止')
      // A move keeps the data center's identity (storageId) and format; only the place changes.
      const src = this.manifest!
      await writeJsonAtomic(path.join(target, MANIFEST_FILE), { ...newManifest(this.deps.version, { storageId: src.storageId, engine: this.engine === 'sqlite' ? 'sqlite' : 'json', ...(this.engine === 'json' ? { reviewHistory: DEFAULT_DIRECTORIES.reviewHistory } : {}) }), createdAt: src.createdAt, movedAt: new Date().toISOString(), ...(src.storage ? { storage: src.storage, compression: src.compression } : {}), ...(src.historyMigration ? { historyMigration: src.historyMigration } : {}) }, { exclusive: true })
      fs.rmSync(path.join(target, JOURNAL_FILE), { force: true })
      return { files: files.length + (dbRows || (dbFrom && fs.existsSync(dbFrom)) ? 1 : 0), bytes, records }
    } catch (e) {
      // Only what this copy created: the listed directories and the journal; then the folder itself if this created it.
      try { this.clearIncomplete(target); if (!existed && !fs.readdirSync(target).length) fs.rmdirSync(target) } catch {}
      throw e
    }
  }
}

/** Row count and a fingerprint (every row's request ID, size, CRC and write time) of a database file, read only. */
export function databaseFingerprint(file: string): { rows: number; fingerprint: string } {
  const s = sqliteModule()
  if (!s) fail('sqlite_unavailable', '這個執行環境沒有 node:sqlite，無法讀取審核歷程資料庫。')
  const db = new s.DatabaseSync(file, { readOnly: true })
  try {
    const rows = db.prepare('SELECT request_id, raw_size, raw_crc32, written_at FROM reviews ORDER BY request_id').all()
    const h = createHash('sha256')
    for (const r of rows) h.update(r.request_id + ':' + r.raw_size + ':' + r.raw_crc32 + ':' + r.written_at + '\n')
    return { rows: rows.length, fingerprint: rows.length + ':' + h.digest('hex') }
  } finally { db.close() }
}
/**
 * Copies a review history database with the SQLite Backup API into `dest` (which must not exist), then checks the copy:
 * integrity_check ok and the same rows (request ID, size, CRC, write time) as the source. A failed copy is removed.
 */
export async function copyDatabase(source: string, dest: string, options: { compare?: boolean } = {}): Promise<{ rows: number; fingerprint: string }> {
  const s = sqliteModule()
  if (!s) fail('sqlite_unavailable', '這個執行環境沒有 node:sqlite，無法複製審核歷程資料庫。')
  if (fs.existsSync(dest)) fail('exists', '目的地已有審核歷程資料庫，未覆蓋。')
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const tmp = dest + '.' + randomUUID().slice(0, 8) + '.tmp'
  const db = new s.DatabaseSync(source, { timeout: 5000 })
  try {
    await backupDatabase(db, tmp)
    const check = await integrityOf(tmp)
    if (check.length !== 1 || check[0] !== 'ok') fail('verify_failed', '審核歷程資料庫的複本未通過完整性檢查')
    // With every writer stopped (move, restore) the copy must equal the source row by row; a backup taken while
    // writers continue is a consistent snapshot of some moment, checked for integrity only.
    const b = databaseFingerprint(tmp)
    if (options.compare !== false && databaseFingerprint(source).fingerprint !== b.fingerprint) fail('verify_failed', '審核歷程資料庫的複本內容與來源不一致')
    // The copy is a single file (the Backup API writes no WAL into it); rename it into place.
    for (const x of ['-wal', '-shm']) fs.rmSync(tmp + x, { force: true })
    fs.renameSync(tmp, dest)
    return b
  } finally { try { db.close() } catch {} for (const x of ['', '-wal', '-shm', '-journal']) try { fs.rmSync(tmp + x, { force: true }) } catch {} }
}

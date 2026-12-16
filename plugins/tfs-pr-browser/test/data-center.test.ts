// v0.6.0 data center. Every test runs in its own temporary folder with a fake LOCALAPPDATA: never the real one,
// never a real TFS. Data is fictional. T-numbers refer to the stage-1 acceptance list.
import { assert, test } from 'orca/testing'
import * as fs from 'node:fs'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile, execFileSync } from 'node:child_process'
import { DataCenter, checkPath, parseManifest, readManifest, BOOTSTRAP_KEY, LOCATION_FILE, JOURNAL_FILE, SETTINGS_FORMAT, DEFAULT_DIRECTORIES, inside, samePath } from '../src/data-center'
import { createReviewHistory } from '../src/review-history'
import { createDispatcher } from '../src/dispatch'
import { relayScript } from '../src/relay'
import { LayoutStore } from '../src/layout'
import { setBase } from '../src/core'
import { removeTemp } from './temp-dir'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const G = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const RID = (n: number) => '0000000' + (n % 10) + '-2222-4222-8222-' + String(n).padStart(12, '0')
const BOT = 'fb43349b-d3ca-41ac-b7fb-3eb498845769'
const BASE = 'https://tfs.example.com/tfs/DefaultCollection'
const PR = (n: number) => BASE + '/' + G(1) + '/_git/' + G(11) + '/pullrequest/' + n
const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'))

/** A fake LOCALAPPDATA, Orca storage and settings. `storage` is what Orca keeps per install (lost on reinstall). */
function world(seed: { storage?: Record<string, any>; settings?: Record<string, any> } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'tfspr-dc-')), env = { LOCALAPPDATA: join(tmp, 'Local') }
  const storage = new Map<string, any>(Object.entries(seed.storage || {})), settings = new Map<string, any>(Object.entries(seed.settings || {}))
  const events: any[] = [], hooks: { post?: (e: string, p: any) => void } = {}
  const make = () => new DataCenter({ env, version: '0.6.0', post: (e, p) => { events.push([e, p]); hooks.post?.(e, p) },
    storage: { get: async k => storage.has(k) ? JSON.parse(JSON.stringify(storage.get(k))) : null, set: async (k, v) => { storage.set(k, JSON.parse(JSON.stringify(v))) } },
    settings: { get: async k => settings.get(k) } })
  return { tmp, env, storage, settings, events, hooks, make, app: join(tmp, 'Local', 'Orca-TFSPR'), close: () => removeTemp(tmp) }
}
const ingest = (dir: string, n: number, extra: any = {}) => createReviewHistory(dir).ingest({ requestId: RID(n), prId: n, prKey: 'c|' + G(1) + '|' + G(11) + '|' + n, prUrl: PR(n), botId: BOT, botName: 'PR 審核', sha: 'a'.repeat(40), targetSha: 'b'.repeat(40), state: 'accepted', messageId: 'msg_' + n, at: '2026-12-01T00:0' + (n % 10) + ':00Z', ...extra })
const LEGACY = {
  prefs: { version: 3, favorites: [G(1)], viewMode: 'detail', cacheMode: 'low' },
  'repoColors.v3': { [G(1)]: { [G(11)]: 2 } },
  'layout.v1': { version: 1, scopes: { [BASE.toLowerCase()]: { aliases: { [G(1)]: '示範專案' }, projects: [G(2), G(1)], repos: {} } } },
  'repositoryLinks.v1': [{ projectId: 'orca-p1', hostId: 'local', collection: BASE, tfsProjectId: G(1), repoId: G(11), source: 'manual' }],
  dispatchBot: BOT,
  'onboarding.v1.dismissed': true,
}

test('T01 fresh install: the default folder becomes a data center with a manifest, relative directories and no blank settings', async () => {
  const w = world()
  try {
    const dc = w.make(); await dc.init()
    assert.equal(dc.state, 'ready'); assert.equal(dc.isDefault, true)
    const text = readFileSync(join(w.app, 'manifest.json'), 'utf8'), m = JSON.parse(text)
    assert.equal(m.format, 'orca-tfs-pr-browser'); assert.equal(m.schemaVersion, 2, 'v0.6.1: a new data center keeps its history in SQLite'); assert.match(m.storageId, UUID)
    assert.equal(Number.isFinite(Date.parse(m.createdAt)) && m.createdAt.endsWith('Z'), true, 'createdAt is ISO-8601 UTC')
    assert.deepEqual(m.directories, DEFAULT_DIRECTORIES, 'a new data center uses pr-logs')
    assert.deepEqual(m.storage, { reviewHistory: { engine: 'sqlite', file: 'reviews.sqlite', schemaVersion: 1 } })
    assert.deepEqual(m.compression, { reviewHistory: { enabled: true, algorithm: 'adaptive', codecs: ['none', 'gzip'] } })
    assert.equal(text.includes(w.tmp) || /[A-Za-z]:\\\\/.test(text), false, 'no absolute path in the manifest')
    for (const d of Object.values(DEFAULT_DIRECTORIES)) assert.equal(existsSync(join(w.app, d)), true, d)
    assert.deepEqual(readdirSync(join(w.app, 'settings')), [], 'no empty or fake settings files')
    assert.equal(w.storage.get(BOOTSTRAP_KEY).dataDirectory, dc.root); assert.equal(w.storage.get(BOOTSTRAP_KEY).storageId, m.storageId)
    assert.equal(read(join(w.app, LOCATION_FILE)).storageId, m.storageId)
    // A second start keeps the identity (never regenerated).
    const again = w.make(); await again.init()
    assert.equal(again.manifest!.storageId, m.storageId)
  } finally { w.close() }
})

test('T02/T03 upgrade from v0.5.x: history stays in review-history, settings are copied once into the data center, Orca storage untouched', async () => {
  const w = world({ storage: LEGACY, settings: { tfsCollectionUrl: BASE } })
  try {
    mkdirSync(w.app, { recursive: true }); ingest(join(w.app, 'review-history'), 1); ingest(join(w.app, 'review-history'), 2)
    const dc = w.make(); await dc.init()
    assert.equal(dc.manifest!.directories.reviewHistory, 'review-history', 'v0.5.x history is used in place, not moved')
    assert.equal(dc.status().layout, 'legacy')
    const r = await dc.importLegacy()
    assert.deepEqual(r.imported.sort(), [...Object.keys(LEGACY), 'tfsCollectionUrl'].sort())
    for (const [k, v] of Object.entries(LEGACY)) assert.deepEqual(await dc.get(k), v, k)
    assert.equal(await dc.get('tfsCollectionUrl'), BASE)
    // Six portable settings files, each in the settings format.
    const files = readdirSync(join(w.app, 'settings')).sort()
    assert.deepEqual(files, ['appearance.json', 'associations.json', 'bots.json', 'connection.json', 'layout.json', 'preferences.json'])
    for (const f of files) assert.equal(read(join(w.app, 'settings', f)).format, SETTINGS_FORMAT)
    assert.equal(readdirSync(join(w.app, 'backups')).filter(n => n.includes('orca-storage-import')).length, 1, 'imported values are backed up first')
    for (const k of Object.keys(LEGACY)) assert.deepEqual(w.storage.get(k), (LEGACY as any)[k], 'original Orca storage kept: ' + k)
    assert.equal(typeof w.storage.get(BOOTSTRAP_KEY).legacyImported, 'string')
    // Once only: a later start does not import again, even if the old storage changes.
    w.storage.set('prefs', { version: 3, viewMode: 'table' })
    const next = w.make(); await next.init()
    assert.deepEqual((await next.importLegacy()).imported, [])
    assert.equal((await next.get('prefs')).viewMode, 'detail')
    // T04/T05 history: the dispatcher reads the same records through the data center's directory.
    const d = createDispatcher({ dir: join(w.app, 'relay-v5'), legacyDir: join(w.tmp, 'relay-v3'), historyDir: () => next.historyDir() })
    assert.equal(d.history!.query({ prUrl: PR(1) }).length, 1)
    assert.equal(d.history!.root, join(w.app, 'review-history'))
  } finally { w.close() }
})

test('T02 import never overwrites what the data center already holds', async () => {
  const w = world({ storage: { prefs: { version: 3, viewMode: 'detail' }, dispatchBot: BOT } })
  try {
    const first = w.make(); await first.init()
    await first.set('prefs', { version: 3, viewMode: 'compact' })
    const imported = await first.importLegacy()
    assert.deepEqual(imported.imported, ['dispatchBot'])
    assert.equal((await first.get('prefs')).viewMode, 'compact')
  } finally { w.close() }
})

test('T18/T19 settings: atomic per-file writes, same file shared by two keys, restart keeps them; layout and Bot use the data center', async () => {
  const w = world()
  try {
    const dc = w.make(); await dc.init()
    const store = dc.storage()
    const changes: string[] = []; store.onDidChange(c => changes.push(c.key))
    await Promise.all([store.set('prefs', { version: 3, viewMode: 'table' }), store.set('onboarding.v1.dismissed', true), store.set('dispatchBot', BOT)])
    const doc = read(join(w.app, 'settings', 'preferences.json'))
    assert.deepEqual(Object.keys(doc.values).sort(), ['onboardingDismissed', 'prefs'], 'concurrent writes of one file keep both keys')
    assert.equal(readdirSync(join(w.app, 'settings')).some(n => n.endsWith('.tmp')), false, 'no temp files left')
    assert.deepEqual(changes.sort(), ['dispatchBot', 'onboarding.v1.dismissed', 'prefs'])
    const layout = new LayoutStore(store)
    await layout.setAlias(BASE, G(1), '示範')
    assert.equal(read(join(w.app, 'settings', 'layout.json')).values.layout.scopes[BASE.toLowerCase()].aliases[G(1)], '示範')
    await store.delete('dispatchBot')
    assert.equal(await store.get('dispatchBot'), null)
    const backup = await dc.backupSettings('before-import')
    assert.equal(read(join(w.app, 'backups', backup)).files['preferences.json'].values.prefs.viewMode, 'table')
    // Restart: everything is read back from the files.
    const again = w.make(); await again.init()
    assert.equal((await again.get('prefs')).viewMode, 'table'); assert.equal(await again.get('onboarding.v1.dismissed'), true)
    await assert.rejects(() => again.get('secretToken'), (e: any) => e.code === 'unknown_key')
  } finally { w.close() }
})

test('T24 reads use the cache; statistics count names only and measure the size in the background', async () => {
  const w = world()
  try {
    const dc = w.make(); await dc.init()
    await dc.set('prefs', { version: 3, viewMode: 'table' })
    writeFileSync(join(w.app, 'settings', 'preferences.json'), '{"changed outside":true}')
    assert.equal((await dc.get('prefs')).viewMode, 'table', 'the same setting is not read from disk again')
    // v0.6.1: a SQLite data center's record count comes from the database (the worker adds it); the JSON files a
    // migration left behind are counted separately, as their own size.
    const records = join(w.app, 'pr-logs', 'records'); mkdirSync(records, { recursive: true })
    for (let i = 0; i < 3000; i++) writeFileSync(join(records, RID(i + 10000).slice(0, 24) + String(i).padStart(12, '0') + '.json'), '{}')
    let t = Date.now(); const s = await dc.stats()
    assert.equal(s!.historyRecords, null); assert.equal(s!.bytes, null, 'size is not computed by a status read')
    assert.ok(Date.now() - t < 1500, 'status read took ' + (Date.now() - t) + ' ms')
    t = Date.now(); const cached = await dc.stats(); assert.ok(Date.now() - t < 50); assert.equal(cached!.historyRecords, null)
    let ticks = 0; const timer = setInterval(() => ticks++, 1)
    const m = await dc.measure(); clearInterval(timer)
    assert.ok(m!.bytes! >= 6000); assert.ok(ticks > 0, 'the event loop kept running while measuring')
    assert.equal(m!.legacyBytes, 6000, 'old JSON history bytes shown on their own')
  } finally { w.close() }
})

test('T06/T07/T14/T15/T16 migrate to another drive-style folder with Chinese, spaces and symbols: copy, verify, switch, keep the source', async () => {
  const w = world({ storage: LEGACY, settings: { tfsCollectionUrl: BASE } })
  try {
    const src = w.app
    mkdirSync(src, { recursive: true }); for (const n of [1, 2, 3]) ingest(join(src, 'review-history'), n)
    const dc = w.make(); await dc.init(); await dc.importLegacy()
    const before = dc.manifest!.storageId
    const sourceFiles = (dir: string) => readdirSync(dir, { recursive: true } as any).map(String).sort()
    const snapshot = sourceFiles(src).map(f => [f, existsSync(join(src, f)) && fs.statSync(join(src, f)).isFile() ? readFileSync(join(src, f), 'utf8') : ''])
    const target = join(w.tmp, 'E 槽', '資料中心 (測試) #1', 'TFS-PR-Browser')
    const check = dc.inspect(target)
    assert.equal(check.state, 'new'); assert.deepEqual(check.modes, ['migrate', 'fresh']); assert.equal(check.writable, true)
    let historyDuringCopy = 'unset'
    const progress: string[] = []
    w.hooks.post = (e, b) => { if (e === 'dataCenter.progress' && b) { progress.push(b.phase); if (b.phase === 'copy') historyDuringCopy = dc.historyDir() } }
    const r = await dc.switchTo(target, 'migrate', () => '')
    w.hooks.post = undefined
    assert.equal(r.ok, true, JSON.stringify(r))
    if (!r.ok) return
    assert.equal(historyDuringCopy, '', 'the review history is closed while copying')
    assert.ok(progress.includes('copy') && progress.includes('verify') && progress.includes('switch'))
    assert.equal(r.copied!.records, 3)
    assert.equal(samePath(dc.root, target), true)
    const m = read(join(target, 'manifest.json'))
    // v0.6.1: a move keeps the data center's identity (storageId) and its format (a v0.5.x JSON history stays schemaVersion 1).
    assert.equal(m.storageId, before, 'a move keeps the storageId'); assert.equal(typeof m.movedAt, 'string'); assert.equal(m.schemaVersion, 1)
    assert.equal(m.directories.reviewHistory, 'pr-logs', 'the copy uses the standard layout')
    assert.equal(existsSync(join(target, JOURNAL_FILE)), false)
    assert.equal(createReviewHistory(join(target, 'pr-logs')).query({}).length, 3)
    assert.equal(await dc.get('tfsCollectionUrl'), BASE); assert.deepEqual(await dc.get('layout.v1'), LEGACY['layout.v1'])
    assert.equal(samePath(w.storage.get(BOOTSTRAP_KEY).dataDirectory, target), true)
    // T14: the source is still complete (one note added in its runtime folder).
    // The computer-local location file is not data and is expected to name the new location.
    for (const [f, text] of snapshot) if (text && f !== LOCATION_FILE) assert.equal(readFileSync(join(src, f), 'utf8'), text, 'source kept: ' + f)
    assert.equal(existsSync(join(src, 'runtime', 'relocated.json')), true)
    // T16: the target now holds data: migrating there again is refused; nothing is overwritten or merged.
    const back = w.make(); await back.init()
    assert.equal(samePath(back.root, target), true)
    const again = dc.inspect(src)
    assert.equal(again.state, 'center'); assert.deepEqual(again.modes, ['use'])
    const refused = await dc.switchTo(src, 'migrate', () => '')
    assert.equal(refused.ok, false)
    // T15: switching back and forth never duplicates records.
    assert.equal((await dc.switchTo(src, 'use', () => '')).ok, true)
    assert.equal(dc.manifest!.storageId, before, 'reselecting a folder keeps its storageId')
    assert.equal(createReviewHistory(dc.historyDir()).query({}).length, 3)
    assert.match(dc.notice, /複製到另一個資料中心/)
    assert.equal((await dc.switchTo(target, 'use', () => '')).ok, true)
    assert.equal(createReviewHistory(dc.historyDir()).query({}).length, 3)
  } finally { w.close() }
})

test('T05 index: the migrated history rebuilds a removed or damaged index and answers the same', async () => {
  const w = world()
  try {
    const dc = w.make(); await dc.init()
    const h = createReviewHistory(dc.historyDir())
    for (const n of [1, 2, 3]) ingest(dc.historyDir(), n)
    const before = h.query({ prUrl: PR(2) }).map(r => r.requestId)
    rmSync(join(dc.historyDir(), 'index'), { recursive: true, force: true }); rmSync(join(dc.historyDir(), 'index-ready.json'), { force: true })
    assert.deepEqual(createReviewHistory(dc.historyDir()).query({ prUrl: PR(2) }).map(r => r.requestId), before)
    assert.equal(existsSync(join(dc.historyDir(), 'index-ready.json')), true)
  } finally { w.close() }
})

test('T08 reinstall: without Orca storage the computer-local location finds the data center; or the person chooses it again', async () => {
  const w = world({ storage: { prefs: { version: 3, viewMode: 'detail' } } })
  try {
    const dc = w.make(); await dc.init(); await dc.importLegacy()
    const target = join(w.tmp, 'D', 'Orca', 'TFS-PR-Browser')
    assert.equal((await dc.switchTo(target, 'migrate', () => '')).ok, true)
    const id = dc.manifest!.storageId
    // Reinstall: Orca storage and settings are empty.
    w.storage.clear()
    const fresh = w.make(); await fresh.init()
    assert.equal(samePath(fresh.root, target), true); assert.equal(fresh.manifest!.storageId, id)
    assert.equal((await fresh.get('prefs')).viewMode, 'detail')
    assert.deepEqual((await fresh.importLegacy()).imported, [], 'nothing left to import; nothing reset')
    // Reinstall on a computer without the location file: the default is used; choosing the folder restores it.
    w.storage.clear(); rmSync(join(w.app, LOCATION_FILE))
    const other = w.make(); await other.init()
    assert.equal(other.isDefault, true)
    assert.equal(other.inspect(target).state, 'center')
    assert.equal((await other.switchTo(target, 'use', () => '')).ok, true)
    assert.equal(other.manifest!.storageId, id, 'storageId is never regenerated')
    assert.equal((await other.get('prefs')).viewMode, 'detail')
  } finally { w.close() }
})

test('T09 a data center that cannot be reached: reported, nothing created elsewhere, nothing written, defaults never saved over it', async () => {
  const w = world()
  try {
    const missing = join(w.tmp, '移走的資料夾', 'TFS-PR-Browser')
    w.storage.set(BOOTSTRAP_KEY, { dataDirectory: missing, storageId: G(9), legacyImported: '2026-12-01T00:00:00Z' })
    const dc = w.make(); await dc.init()
    assert.equal(dc.state, 'unavailable'); assert.equal(dc.error!.code, 'not_found'); assert.match(dc.error!.message, /不會在別處另建/)
    assert.equal(existsSync(missing), false, 'not recreated')
    assert.equal(existsSync(join(w.app, 'manifest.json')), false, 'no second data center in the default folder')
    await assert.rejects(() => dc.get('prefs'), (e: any) => e.code === 'not_found')
    await assert.rejects(() => dc.set('prefs', { version: 3 }), (e: any) => e.code === 'not_found')
    assert.equal(dc.historyDir(), '')
    assert.equal(createDispatcher({ dir: join(w.app, 'relay-v5'), legacyDir: join(w.tmp, 'relay-v3'), historyDir: () => dc.historyDir() }).history, undefined)
    assert.equal(w.storage.get(BOOTSTRAP_KEY).dataDirectory, missing, 'the bootstrap still names the real location')
    // The folder comes back (drive reconnected): the next start uses it again.
    const real = w.make(); mkdirSync(missing, { recursive: true }); writeFileSync(join(missing, 'manifest.json'), JSON.stringify({ format: 'orca-tfs-pr-browser', schemaVersion: 1, storageId: G(9), createdAt: '2026-12-01T00:00:00Z', directories: DEFAULT_DIRECTORIES, compression: { reviewHistory: { enabled: false, algorithm: 'none' } } }))
    await real.init(); assert.equal(real.state, 'ready'); assert.equal(real.notice, '')
    // A drive that does not exist.
    const letter = ['Q', 'X', 'Y', 'Z'].find(l => !existsSync(l + ':\\'))
    if (letter && process.platform === 'win32') {
      w.storage.set(BOOTSTRAP_KEY, { dataDirectory: letter + ':\\Orca\\TFS-PR-Browser' })
      const gone = w.make(); await gone.init()
      assert.equal(gone.error!.code, 'drive_missing')
      assert.equal(gone.inspect(letter + ':\\Orca\\x').state, 'drive_missing')
    }
    // Switching away from an unavailable data center is possible (use / fresh), migrating from it is not.
    const choose = join(w.tmp, 'new-home')
    assert.deepEqual(dc.inspect(choose).modes, ['migrate', 'fresh'])
    assert.equal((await dc.switchTo(choose, 'migrate', () => '')).ok, false)
    assert.equal((await dc.switchTo(choose, 'fresh', () => '')).ok, true)
    assert.equal(dc.state, 'ready')
  } finally { w.close() }
})

test('T10 no write permission: the check says so and offers nothing; an existing data center opens read-only', async () => {
  if (process.platform !== 'win32') return // Windows paths, junctions, ACLs and node.exe
  const w = world()
  const user = process.env.USERNAME || ''
  const locked = join(w.tmp, 'locked')
  let denied = false
  try {
    const dc = w.make(); await dc.init()
    mkdirSync(locked)
    writeFileSync(join(locked, 'manifest.json'), JSON.stringify({ format: 'orca-tfs-pr-browser', schemaVersion: 1, storageId: G(7), createdAt: '2026-12-01T00:00:00Z', directories: DEFAULT_DIRECTORIES, compression: { reviewHistory: { enabled: false, algorithm: 'none' } } }))
    try { execFileSync('icacls', [locked, '/deny', user + ':(OI)(CI)(WD,AD,WEA,WA)'], { windowsHide: true, stdio: 'ignore' }); denied = true } catch {}
    if (!denied) return
    const r = dc.inspect(locked)
    assert.equal(r.writable, false); assert.equal(r.state, 'center'); assert.match(r.message, /只能讀取/)
    assert.equal(dc.inspect(join(locked, 'sub')).state, 'no_permission', 'cannot create a data center below it')
    assert.equal((await dc.switchTo(locked, 'use', () => '')).ok, true)
    assert.equal(dc.readOnly, true); assert.match(dc.notice, /只能讀取/)
    await assert.rejects(() => dc.set('prefs', { version: 3 }), (e: any) => e.code === 'read_only')
    assert.equal(await dc.get('prefs'), null)
  } finally {
    if (denied) try { execFileSync('icacls', [locked, '/remove:d', user], { windowsHide: true, stdio: 'ignore' }) } catch {}
    w.close()
  }
})

test('T11/T12 damaged, foreign, newer or compressed manifests are reported and never rebuilt or overwritten', async () => {
  const w = world()
  try {
    const cases: [string, string, string][] = [
      ['{ not json', 'manifest_corrupt', 'corrupt'],
      [JSON.stringify({ format: 'other-plugin', schemaVersion: 1 }), 'manifest_foreign', 'foreign'],
      [JSON.stringify({ format: 'orca-tfs-pr-browser', schemaVersion: 3, storageId: G(3), createdAt: '2027-01-01T00:00:00Z', directories: DEFAULT_DIRECTORIES }), 'manifest_newer', 'newer'],
      [JSON.stringify({ format: 'orca-tfs-pr-browser', schemaVersion: 2, storageId: G(3), createdAt: '2027-01-01T00:00:00Z', directories: DEFAULT_DIRECTORIES }), 'manifest_corrupt', 'corrupt'],
      [JSON.stringify({ format: 'orca-tfs-pr-browser', schemaVersion: 2, storageId: G(3), createdAt: '2027-01-01T00:00:00Z', directories: DEFAULT_DIRECTORIES, storage: { reviewHistory: { engine: 'sqlite', file: 'reviews.sqlite', schemaVersion: 2 } }, compression: { reviewHistory: { enabled: true, algorithm: 'adaptive' } } }), 'manifest_newer', 'newer'],
      [JSON.stringify({ format: 'orca-tfs-pr-browser', schemaVersion: 2, storageId: G(3), createdAt: '2027-01-01T00:00:00Z', directories: DEFAULT_DIRECTORIES, storage: { reviewHistory: { engine: 'sqlite', file: '../x.sqlite', schemaVersion: 1 } }, compression: { reviewHistory: { enabled: true, algorithm: 'adaptive' } } }), 'manifest_corrupt', 'corrupt'],
      [JSON.stringify({ format: 'orca-tfs-pr-browser', schemaVersion: 2, storageId: G(3), createdAt: '2027-01-01T00:00:00Z', directories: DEFAULT_DIRECTORIES, storage: { reviewHistory: { engine: 'sqlite', file: 'reviews.sqlite', schemaVersion: 1 } }, compression: { reviewHistory: { enabled: true, algorithm: 'adaptive', codecs: ['lz4'] } } }), 'manifest_unsupported', 'unsupported'],
      [JSON.stringify({ format: 'orca-tfs-pr-browser', schemaVersion: 1, storageId: G(3), createdAt: '2027-01-01T00:00:00Z', directories: DEFAULT_DIRECTORIES, compression: { reviewHistory: { enabled: true, algorithm: 'gzip' } } }), 'manifest_unsupported', 'unsupported'],
      [JSON.stringify({ format: 'orca-tfs-pr-browser', schemaVersion: 1, storageId: G(3), createdAt: '2026-01-01T00:00:00Z', directories: { ...DEFAULT_DIRECTORIES, reviewHistory: '../outside' } }), 'manifest_corrupt', 'corrupt'],
      [JSON.stringify({ format: 'orca-tfs-pr-browser', schemaVersion: 1, storageId: G(3), createdAt: '2026-01-01T00:00:00Z', directories: { ...DEFAULT_DIRECTORIES, settings: 'C:/Windows' } }), 'manifest_corrupt', 'corrupt'],
    ]
    for (const [text, code, state] of cases) {
      mkdirSync(w.app, { recursive: true }); writeFileSync(join(w.app, 'manifest.json'), text)
      w.storage.clear()
      const dc = w.make(); await dc.init()
      assert.equal(dc.state, 'unavailable', code); assert.equal(dc.error!.code, code)
      assert.equal(readFileSync(join(w.app, 'manifest.json'), 'utf8'), text, 'unchanged: ' + code)
      await assert.rejects(() => dc.set('prefs', {}))
      const other = w.make(); await other.init()
      const probe = join(w.tmp, 'probe-' + state); mkdirSync(probe, { recursive: true }); writeFileSync(join(probe, 'manifest.json'), text)
      const r = other.inspect(probe)
      assert.equal(r.state, state); assert.deepEqual(r.modes, [], 'no action offered for ' + state)
    }
    assert.equal(parseManifest(JSON.stringify({ format: 'orca-tfs-pr-browser', schemaVersion: 3 })).state, 'newer')
    // A damaged settings file is reported, never replaced by defaults.
    rmSync(w.app, { recursive: true, force: true }); w.storage.clear()
    const dc = w.make(); await dc.init()
    writeFileSync(join(w.app, 'settings', 'preferences.json'), '{ broken')
    await assert.rejects(() => dc.get('prefs'), (e: any) => e.code === 'settings_corrupt')
    await assert.rejects(() => dc.set('prefs', { version: 3 }), (e: any) => e.code === 'settings_corrupt')
    assert.equal(readFileSync(join(w.app, 'settings', 'preferences.json'), 'utf8'), '{ broken')
  } finally { w.close() }
})

test('T13 a failed migration keeps the current data center, leaves the source untouched and removes only its own partial copy', async () => {
  const w = world({ storage: { prefs: { version: 3, viewMode: 'detail' } } })
  const original = fs.promises.copyFile
  try {
    const dc = w.make(); await dc.init(); await dc.importLegacy()
    for (const n of [1, 2, 3, 4]) ingest(dc.historyDir(), n)
    const root = dc.root, id = dc.manifest!.storageId
    const target = join(w.tmp, 'fails', 'here')
    let copies = 0
    ;(fs.promises as any).copyFile = async (...args: any[]) => { if (++copies === 3) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); return (original as any)(...args) }
    const r = await dc.switchTo(target, 'migrate', () => '')
    ;(fs.promises as any).copyFile = original
    assert.equal(r.ok, false); if (r.ok) return
    assert.equal(r.code, 'ENOSPC'); assert.match(r.message, /仍使用原本的資料中心/)
    assert.equal(dc.root, root); assert.equal(dc.state, 'ready'); assert.equal(dc.manifest!.storageId, id); assert.equal(dc.busy, null)
    assert.equal(existsSync(join(w.tmp, 'fails', 'here')), false, 'the folder this migration created is gone again')
    assert.equal((await dc.get('prefs')).viewMode, 'detail')
    assert.equal(createReviewHistory(dc.historyDir()).query({}).length, 4)
    // Blocked by a writer (relay running, queued sends): refused before anything is touched.
    const blocked = await dc.switchTo(target, 'migrate', () => '審核 Bot 中繼正在執行')
    assert.equal(blocked.ok, false); if (!blocked.ok) assert.equal(blocked.code, 'blocked')
    assert.equal(existsSync(target), false)
    // Changes in the source while copying are detected (the copy is never taken as complete).
    let injected = false
    ;(fs.promises as any).copyFile = async (...args: any[]) => { if (!injected) { injected = true; ingest(join(root, 'review-history'), 9); ingest(dc.dir('reviewHistory'), 9) } return (original as any)(...args) }
    const changed = await dc.switchTo(target, 'migrate', () => '')
    ;(fs.promises as any).copyFile = original
    assert.equal(changed.ok, false); if (!changed.ok) assert.equal(changed.code, 'source_changed')
    assert.equal(dc.root, root)
  } finally { (fs.promises as any).copyFile = original; w.close() }
})

test('T26 an interrupted migration (journal, partial copy, no manifest) is recognized, never used, and cleared before a new copy', async () => {
  const w = world({ storage: { dispatchBot: BOT } })
  try {
    const dc = w.make(); await dc.init(); await dc.importLegacy()
    ingest(dc.historyDir(), 1)
    const target = join(w.tmp, 'half')
    mkdirSync(join(target, 'pr-logs', 'records'), { recursive: true }); mkdirSync(join(target, 'settings'), { recursive: true })
    writeFileSync(join(target, 'pr-logs', 'records', RID(1) + '.json'), '{"half":')
    writeFileSync(join(target, JOURNAL_FILE), JSON.stringify({ format: 'orca-tfs-pr-browser.migration', id: G(5), startedAt: '2026-12-01T00:00:00Z', created: Object.values(DEFAULT_DIRECTORIES) }))
    // Never opened as a data center.
    w.storage.set(BOOTSTRAP_KEY, { dataDirectory: target, legacyImported: 'x' })
    const crashed = w.make(); await crashed.init()
    assert.equal(crashed.state, 'unavailable'); assert.equal(crashed.error!.code, 'manifest_missing')
    const r = dc.inspect(target)
    assert.equal(r.state, 'incomplete'); assert.equal(r.incomplete, true); assert.deepEqual(r.modes, ['migrate', 'fresh'])
    const done = await dc.switchTo(target, 'migrate', () => '')
    assert.equal(done.ok, true)
    assert.equal(existsSync(join(target, JOURNAL_FILE)), false)
    assert.equal(createReviewHistory(join(target, 'pr-logs')).query({}).length, 1)
    // A journal that is not ours is never acted on.
    const foreign = join(w.tmp, 'foreign'); mkdirSync(join(foreign, 'pr-logs'), { recursive: true })
    writeFileSync(join(foreign, JOURNAL_FILE), JSON.stringify({ format: 'x', created: ['..'] }))
    assert.equal(dc.inspect(foreign).state, 'occupied')
  } finally { w.close() }
})

test('T16 a folder with other files is never taken over', async () => {
  const w = world()
  try {
    const dc = w.make(); await dc.init()
    const used = join(w.tmp, '文件'); mkdirSync(used); writeFileSync(join(used, '報告.txt'), '內容')
    const r = dc.inspect(used)
    assert.equal(r.state, 'occupied'); assert.deepEqual(r.modes, [])
    for (const mode of ['migrate', 'fresh', 'use'] as const) assert.equal((await dc.switchTo(used, mode, () => '')).ok, false)
    assert.deepEqual(readdirSync(used), ['報告.txt'])
    const empty = join(w.tmp, '空的'); mkdirSync(empty); writeFileSync(join(empty, 'desktop.ini'), '')
    assert.equal(dc.inspect(empty).state, 'empty', 'Windows folder settings do not count as data')
  } finally { w.close() }
})

test('T23 path checks: legal Windows paths with Chinese and spaces pass; traversal, devices, network, reserved and nested paths are refused', async () => {
  if (process.platform !== 'win32') return // Windows paths, junctions, ACLs and node.exe
  for (const ok of ['C:\\OrcaData\\TFS-PR-Browser', 'D:/Orca/TFS-PR-Browser', 'E:\\資料 中心\\TFS PR (個人) #1', '"D:\\Orca\\TFS-PR-Browser"', 'd:\\orca\\x\\']) assert.equal(checkPath(ok).ok, true, ok)
  assert.equal((checkPath('d:\\orca\\x\\') as any).path, 'D:\\orca\\x')
  for (const bad of ['', 'Orca\\TFS', '\\Orca\\TFS', '\\\\server\\share\\TFS', '\\\\?\\C:\\TFS', '\\\\.\\C:\\TFS', 'C:\\', 'D:', 'C:\\a\\..\\b', 'C:\\a\\.\\b', 'C:\\a\\CON', 'C:\\a\\lpt1.txt', 'C:\\a\\b.', 'C:\\a\\b \\c', 'C:\\a\\b.\\c', 'C:\\a<b', 'C:\\a|b', 'C:\\a\\b:stream', 'C:\\a\u0001b', 'C:\\' + 'x'.repeat(250)]) assert.equal(checkPath(bad).ok, false, JSON.stringify(bad))
  const w = world()
  try {
    const dc = w.make(); await dc.init()
    assert.equal(dc.inspect(join(dc.root, 'settings')).state, 'invalid', 'inside the current data center')
    assert.equal(dc.inspect(join(w.tmp, 'Local')).state, 'invalid', 'a parent of the current data center')
    assert.equal(dc.inspect(join(dc.root, '..', 'Orca-TFSPR')).state, 'current')
    assert.equal(dc.inspect(join(w.app, 'relay-v5')).state, 'invalid', 'never a relay directory')
    // A junction that leads into the current data center is followed and refused.
    const link = join(w.tmp, 'junction')
    symlinkSync(join(dc.root, 'settings'), link, 'junction')
    const r = dc.inspect(link)
    assert.equal(r.reparse, true); assert.equal(r.state, 'invalid')
    const toRoot = join(w.tmp, 'junction-root'); symlinkSync(dc.root, toRoot, 'junction')
    assert.equal(dc.inspect(toRoot).state, 'current')
    // Copying never follows a junction inside the data center.
    const outside = join(w.tmp, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'secret.txt'), 'x')
    symlinkSync(outside, join(dc.dir('bots'), 'link'), 'junction')
    const target = join(w.tmp, 'copy')
    assert.equal((await dc.switchTo(target, 'migrate', () => '')).ok, true)
    assert.equal(existsSync(join(target, 'bots', 'link')), false)
    assert.equal(inside(w.tmp, target), true)
  } finally { w.close() }
})

test('T20 relay: the worker passes the history directory; a relay of the old location is refused; the relay writes where it was told', async () => {
  const w = world()
  try {
    const dc = w.make(); await dc.init()
    const relay = join(w.app, 'relay-v5'); mkdirSync(relay, { recursive: true })
    const d = createDispatcher({ dir: relay, legacyDir: join(w.tmp, 'relay-v3'), historyDir: () => dc.historyDir(), exec: async () => ({ code: 0, stdout: '{"ok":true,"result":{}}', stderr: '' }) })
    const hb = (extra: any) => writeFileSync(join(relay, 'heartbeat.json'), JSON.stringify({ version: 5, handle: 'term_a', state: 'running', at: new Date().toISOString(), ...extra }))
    writeFileSync(join(relay, 'terminal.json'), JSON.stringify({ handle: 'term_a' }))
    const bot = { id: BOT, name: 'PR 審核', paused: false }
    // A v0.5.x relay (no historyDir in its heartbeat) writes next to the relay directory: not this data center (pr-logs).
    hb({})
    await assert.rejects(() => d.ensureRelay(bot), (e: any) => e.code === 'relay_history')
    hb({ historyDir: join(w.tmp, 'old', 'pr-logs') })
    await assert.rejects(() => d.ensureRelay(bot), (e: any) => e.code === 'relay_history')
    hb({ historyDir: dc.historyDir().toUpperCase() })
    assert.equal(await d.ensureRelay(bot), 'term_a', 'same folder (case-insensitive) is the same location')
    // The data center unavailable: no relay start, no send.
    const off = createDispatcher({ dir: relay, legacyDir: join(w.tmp, 'relay-v3'), historyDir: () => '' })
    await assert.rejects(() => off.ensureRelay(bot), (e: any) => e.code === 'data_center')
    assert.equal(off.history, undefined)
    assert.equal(off.migrateHistory().length, 0)
    // queued(): requests waiting in the relay block a switch.
    mkdirSync(join(relay, 'queue'), { recursive: true }); writeFileSync(join(relay, 'queue', RID(1) + '.json'), '{}')
    assert.equal(d.queued(), 1)
  } finally { w.close() }
})

const node = () => execFileSync('C:/Windows/System32/where.exe', ['node.exe'], { encoding: 'utf8' }).split(/\r?\n/).map(s => s.trim()).find(s => s && existsSync(s))!
test('T20 relay script reads historyDir from config.json and records it in its heartbeat (protocol unchanged)', async () => {
  if (process.platform !== 'win32') return // Windows paths, junctions, ACLs and node.exe
  const w = world()
  try {
    setBase(BASE)
    const dir = join(w.tmp, 'Local', 'Orca-TFSPR', 'relay-v5'), history = join(w.tmp, 'D 槽', '資料中心', 'pr-logs')
    for (const s of ['queue', 'claimed', 'results']) mkdirSync(join(dir, s), { recursive: true })
    const cli = join(w.tmp, 'fake-cli.cjs')
    writeFileSync(cli, "const a=process.argv.slice(2);if(a[0]==='orchestration'&&a[1]==='send')console.log(JSON.stringify({ok:true,id:'r1',result:{messageId:'msg_t1'}}));else console.log(JSON.stringify({ok:true,result:{messages:[],chats:[]}}))")
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ cli: [node(), cli], base: BASE, historyDir: history }))
    writeFileSync(join(w.tmp, 'relay.cjs'), relayScript())
    writeFileSync(join(dir, 'queue', RID(1) + '.json'), JSON.stringify({ requestId: RID(1), botId: BOT, botName: 'PR 審核', prId: 7, prUrl: PR(7), sha: 'a'.repeat(40), expiresAt: new Date(Date.now() + 60000).toISOString() }))
    const env = { ...process.env, ORCA_TERMINAL_HANDLE: 'term_test' } as NodeJS.ProcessEnv; delete env.ORCA_CLI_COMMAND
    const code = await new Promise<number>(resolve => execFile(node(), [join(w.tmp, 'relay.cjs'), dir, '--once'], { env, windowsHide: true, timeout: 30000 }, (e: any) => resolve(e ? 1 : 0)))
    assert.equal(code, 0)
    assert.equal(read(join(dir, 'results', RID(1) + '.json')).state, 'accepted', 'same queue/results protocol')
    assert.equal(read(join(dir, 'heartbeat.json')).historyDir, history)
    assert.equal(createReviewHistory(history).query({ requestId: RID(1) })[0].dispatchState, 'accepted')
    assert.equal(existsSync(join(w.tmp, 'Local', 'Orca-TFSPR', 'review-history')), false, 'nothing written to the old location')
  } finally { w.close() }
})

test('T17 a switch is refused while anything writes; the history stays closed while it runs; one switch at a time', async () => {
  const w = world()
  try {
    const dc = w.make(); await dc.init()
    for (const n of [1, 2]) ingest(dc.historyDir(), n)
    let release: () => void = () => {}
    const gate = new Promise<void>(r => { release = r })
    const first = dc.switchTo(join(w.tmp, 'a'), 'fresh', async () => { await gate; return '' })
    await new Promise(r => setImmediate(r))
    assert.equal(dc.changing, true)
    const second = await dc.switchTo(join(w.tmp, 'b'), 'fresh', () => '')
    assert.equal(second.ok, false); if (!second.ok) assert.equal(second.code, 'busy')
    await assert.rejects(() => dc.set('prefs', { version: 3 }), (e: any) => e.code === 'busy' || e.code === 'loading')
    release()
    assert.equal((await first).ok, true)
    assert.equal(dc.changing, false)
    assert.equal(existsSync(join(w.tmp, 'b')), false)
  } finally { w.close() }
})

test('manifest helpers: newest version refused, relative directories only, missing directories default', () => {
  assert.equal(readManifest(join(tmpdir(), 'no-such-' + Date.now())).state, 'missing')
  const ok = parseManifest(JSON.stringify({ format: 'orca-tfs-pr-browser', schemaVersion: 1, storageId: G(1), createdAt: '2026-12-01T00:00:00Z', directories: { settings: 'settings', reviewHistory: 'pr-logs' } }))
  assert.equal(ok.state, 'ok')
  if (ok.state === 'ok') assert.equal(ok.manifest.directories.backups, 'backups')
  assert.equal(parseManifest(JSON.stringify({ format: 'orca-tfs-pr-browser', schemaVersion: 1, storageId: G(1), createdAt: '2026-12-01T00:00:00Z', directories: { settings: 'pr-logs', reviewHistory: 'pr-logs' } })).state, 'corrupt', 'two parts in one folder')
  assert.equal(parseManifest(JSON.stringify({ format: 'orca-tfs-pr-browser', schemaVersion: 1, storageId: 'x', createdAt: '2026-12-01T00:00:00Z' })).state, 'corrupt')
})

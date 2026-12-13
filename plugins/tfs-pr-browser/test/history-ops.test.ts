// v0.6.1 review history operations on a data center: JSON → SQLite migration, backup, restore, move, v0.6.0 export.
// Every test uses its own temporary folder and a fake LOCALAPPDATA; data is fictional.
import { assert, test } from 'orca/testing'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, statSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { DataCenter, BOOTSTRAP_KEY, readManifest, cloudFolder, samePath } from '../src/data-center'
import { createReviewHistory } from '../src/review-history'
import { createSqliteHistory, sqliteModule } from '../src/review-store'
import { createDispatcher, orcaExecutables, NODE_SQLITE_MIN } from '../src/dispatch'
import { migrateHistory, backupHistory, listBackups, restoreHistory, exportJson, migration, type HistoryHost } from '../src/history-ops'

const G = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const RID = (n: number) => '0000000' + (n % 10) + '-4444-4444-8444-' + String(n).padStart(12, '0')
const BOT = 'fb43349b-d3ca-41ac-b7fb-3eb498845769'
const BASE = 'https://tfs.example.com/tfs/DefaultCollection'
const PR = (n: number) => BASE + '/' + G(1) + '/_git/' + G(11) + '/pullrequest/' + n
const at = (m: number) => new Date(Date.UTC(2026, 11, 1, 0, m)).toISOString()
const input = (n: number, pr = n % 7, extra: any = {}) => ({ requestId: RID(n), prId: pr, prKey: 'c|' + G(1) + '|' + G(11) + '|' + pr, prUrl: PR(pr), botId: BOT, botName: 'PR 審核', sha: 'a'.repeat(40), targetSha: 'b'.repeat(40), state: 'accepted', messageId: 'msg_' + n, at: at(n % 50), ...extra })
const final = (n: number, pr = n % 7) => input(n, pr, { replies: [{ id: 'f' + n, requestId: RID(n), phase: 'completed', at: at(n % 50 + 1), schemaVersion: 2 }], reports: [{ replyId: 'f' + n, requestId: RID(n), phase: 'completed', receivedAt: at(n % 50 + 1), review: { conclusion: 'changes_required', sourceSha: 'a'.repeat(40), targetSha: 'b'.repeat(40), reviewedAt: at(n % 50 + 1), issues: [{ severity: 'high', title: '示範問題 ' + n }], limitations: [] } }] })
/** Records and journals of a JSON history (its index is a cache the v0.6.0 store itself rebuilds when it reads). */
const data = (dir: string) => Object.fromEntries(Object.entries(files(dir)).filter(([f]) => /^(records|journal)[\\/]/.test(f)))
const bare = ({ issueCounts, issueTotal, ...r }: any) => r
const files = (dir: string) => Object.fromEntries((readdirSync(dir, { recursive: true } as any) as any[]).map(String).filter(f => statSync(join(dir, f)).isFile()).sort().map(f => [f, createHash('sha256').update(readFileSync(join(dir, f))).digest('hex')]))

function world() {
  const tmp = mkdtempSync(join(tmpdir(), 'tfspr-ops-')), env = { LOCALAPPDATA: join(tmp, 'Local') }
  const storage = new Map<string, any>()
  const make = () => new DataCenter({ env, version: '0.6.1', storage: { get: async k => storage.has(k) ? JSON.parse(JSON.stringify(storage.get(k))) : null, set: async (k, v) => { storage.set(k, JSON.parse(JSON.stringify(v))) } } })
  return { tmp, env, storage, make, app: join(tmp, 'Local', 'Orca-TFSPR'), close: () => { try { rmSync(tmp, { recursive: true, force: true, maxRetries: 2 }) } catch (e: any) { console.log('    (temp folder kept: ' + e.code + ')') } } }
}
/** A v0.6.0 data center (schemaVersion 1, JSON history in pr-logs) with `n` requests, one merged twice. */
function v060(root: string, n: number) {
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'manifest.json'), JSON.stringify({ format: 'orca-tfs-pr-browser', schemaVersion: 1, storageId: G(42), createdAt: '2026-12-01T00:00:00.000Z', createdBy: { plugin: 'tfs-pr-browser', version: '0.6.0' }, directories: { settings: 'settings', reviewHistory: 'pr-logs', bots: 'bots', cache: 'cache', runtime: 'runtime', backups: 'backups', logs: 'logs' }, compression: { reviewHistory: { enabled: false, algorithm: 'none' } } }, null, 1))
  const h = createReviewHistory(join(root, 'pr-logs'))
  for (let i = 1; i <= n; i++) { h.ingest(input(i)); if (i % 3 === 0) h.ingest(final(i)) }
  return h
}
function host(dc: DataCenter, extra: Partial<HistoryHost> = {}): HistoryHost & { d: ReturnType<typeof createDispatcher> } {
  const d = createDispatcher({ dir: join(dc.defaultRoot, 'relay-v5'), legacyDir: join(dc.defaultRoot, 'relay-v3'), historyTarget: () => dc.historyTarget() })
  return { dataCenter: dc, blocker: () => '', closeHistory: () => d.closeHistory(), version: '0.6.1', d, ...extra }
}

test('migration v0.6.0 JSON → SQLite: every record (journal-recovered too) equal, PR URL/key lookups equal, manifest v2, JSON kept; again = nothing to do', async () => {
  const w = world()
  try {
    const legacy = v060(w.app, 60)
    // Record 5 damaged after v0.6.0 wrote it (recovered from its journal); a request with only a prKey (no URL).
    writeFileSync(join(w.app, 'pr-logs', 'records', RID(5) + '.json'), '{ damaged')
    legacy.ingest(input(61, 8, { prUrl: undefined }))
    const expected = legacy.query({}).map(bare), before = files(join(w.app, 'pr-logs'))
    const dc = w.make(); await dc.init()
    assert.equal(dc.engine, 'json')
    const h = host(dc)
    const r = await migrateHistory(h)
    assert.equal(r.ok, true, JSON.stringify(r)); if (!r.ok || !r.report) return
    assert.equal(r.report.records, 61); assert.deepEqual(r.report.unreadable, []); assert.equal(r.report.integrity, 'ok')
    const m = readManifest(w.app); assert.equal(m.state, 'ok'); if (m.state !== 'ok') return
    assert.equal(m.manifest.schemaVersion, 2); assert.equal(m.manifest.storageId, G(42), 'identity kept'); assert.equal(m.manifest.historyMigration!.records, 61)
    assert.equal(dc.engine, 'sqlite'); assert.equal(existsSync(join(w.app, 'pr-logs', 'reviews.sqlite.migrating')), false)
    const s = h.d.history as any
    assert.equal(s.engine, 'sqlite')
    assert.deepEqual(s.query({}).map(bare), expected, 'every record equal, the journal-recovered one included')
    assert.equal(s.query({ requestId: RID(5) }).length, 1)
    for (let pr = 0; pr < 9; pr++) { assert.deepEqual(s.query({ prUrl: PR(pr) }), legacy.query({ prUrl: PR(pr) })); assert.deepEqual(s.query({ prKey: 'c|' + G(1) + '|' + G(11) + '|' + pr }), legacy.query({ prKey: 'c|' + G(1) + '|' + G(11) + '|' + pr })) }
    // The JSON history is untouched (no file changed, none removed); a copy of the v1 manifest is in backups.
    const after = files(join(w.app, 'pr-logs'))
    for (const [f, hash] of Object.entries(before)) assert.equal(after[f], hash, 'kept: ' + f)
    assert.equal(readdirSync(join(w.app, 'backups')).some(n => n.startsWith('manifest-v1-')), true)
    assert.equal(JSON.parse(readFileSync(join(w.app, 'pr-logs', 'migration-v2.json'), 'utf8')).records, 61)
    // New events go to SQLite only; a second migration finds nothing to do.
    s.ingest(input(99, 1))
    assert.equal(legacy.query({ requestId: RID(99) }).length, 0); assert.equal(s.query({ requestId: RID(99) }).length, 1)
    assert.equal((await migrateHistory(h) as any).already, true)
    h.closeHistory()
  } finally { w.close() }
})

test('migration interrupted at copy, verify, integrity or manifest: nothing switches, the JSON history is untouched, a retry succeeds', async () => {
  for (const stage of ['copy', 'verify', 'integrity', 'manifest']) {
    const w = world()
    try {
      v060(w.app, 25)
      const before = data(join(w.app, 'pr-logs')), manifest = readFileSync(join(w.app, 'manifest.json'), 'utf8')
      const dc = w.make(); await dc.init()
      const h = host(dc, { fault: s => { if (s === stage) throw Object.assign(new Error('power cut'), { code: 'EIO' }) } })
      const r = await migrateHistory(h)
      assert.equal(r.ok, false, stage); assert.equal(migration.state, 'failed')
      assert.equal(readFileSync(join(w.app, 'manifest.json'), 'utf8'), manifest, 'manifest unchanged at ' + stage)
      assert.equal(dc.engine, 'json'); assert.equal(dc.busy, null)
      assert.deepEqual(data(join(w.app, 'pr-logs')), before, 'no record or journal added or changed at ' + stage)
      assert.equal(existsSync(join(w.app, 'pr-logs', 'reviews.sqlite')) || existsSync(join(w.app, 'pr-logs', 'reviews.sqlite.migrating')), false, 'no database left at ' + stage)
      assert.equal(createReviewHistory(join(w.app, 'pr-logs')).query({}).length, 25, 'JSON still in use')
      const again = await migrateHistory(host(dc))
      assert.equal(again.ok, true, stage + ': ' + JSON.stringify(again))
      assert.equal(dc.engine, 'sqlite')
      const s = createSqliteHistory(join(w.app, 'pr-logs'), { file: join(w.app, 'pr-logs', 'reviews.sqlite') }); assert.equal(s.stats().records, 25); s.close()
    } finally { w.close() }
  }
})

test('migration waits while a relay or anything else writes, and does not start in a read-only or busy data center', async () => {
  const w = world()
  try {
    v060(w.app, 3)
    const dc = w.make(); await dc.init()
    const r = await migrateHistory(host(dc, { blocker: () => '審核 Bot 中繼正在執行' }))
    assert.equal(r.ok, false); assert.equal(migration.state, 'waiting'); assert.match(migration.message, /中繼/)
    assert.equal(dc.engine, 'json'); assert.equal(existsSync(join(w.app, 'pr-logs', 'reviews.sqlite')), false)
    // A pending v0.6.0 event that cannot be written (held by another process) stops the migration too.
    mkdirSync(join(w.app, 'pr-logs', 'pending'), { recursive: true }); writeFileSync(join(w.app, 'pr-logs', 'writer.lock'), String(process.ppid))
    createReviewHistory(join(w.app, 'pr-logs')).ingest(input(9))
    const p = await migrateHistory(host(dc))
    assert.equal(p.ok, false); if (!p.ok) assert.equal(p.code, 'pending')
    rmSync(join(w.app, 'pr-logs', 'writer.lock'))
    assert.equal((await migrateHistory(host(dc))).ok, true)
    const s = createSqliteHistory(join(w.app, 'pr-logs'), { file: join(w.app, 'pr-logs', 'reviews.sqlite') }); assert.equal(s.stats().records, 4, 'the pending event was applied first'); s.close()
  } finally { w.close() }
})

test('backup (Backup API, integrity checked) and restore: the current database and its WAL are kept aside, never mixed with the restored one', async () => {
  const w = world()
  try {
    const dc = w.make(); await dc.init()
    assert.equal(dc.engine, 'sqlite', 'a new data center starts with SQLite')
    const h = host(dc)
    for (let i = 1; i <= 20; i++) h.d.history!.ingest(final(i))
    const b = await backupHistory(dc, 'manual')
    assert.equal(b.rows, 20); assert.equal(listBackups(dc)[0].name, b.name); assert.equal(listBackups(dc)[0].rows, 20)
    for (let i = 21; i <= 30; i++) h.d.history!.ingest(input(i))
    assert.ok(statSync(join(dc.historyDir(), 'reviews.sqlite-wal')).size > 0, 'recent rows still in the WAL')
    const r = await restoreHistory(h, b.name)
    assert.equal(r.ok, true, JSON.stringify(r)); if (!r.ok) return
    assert.equal(r.value.rows, 20)
    const replaced = join(dc.historyDir(), r.value.replaced!)
    const kept = createSqliteHistory(dc.historyDir(), { file: replaced, mustExist: true }); assert.equal(kept.stats().records, 30, 'the replaced database keeps all 30 rows'); kept.close()
    assert.equal(h.d.history!.query({}).length, 20, 'the worker reopened the restored database')
    // Invalid names and files from elsewhere are refused.
    for (const name of ['..\\..\\x.sqlite', 'reviews.sqlite', 'reviews-20261201T000000Z.sqlite']) { const x = await restoreHistory(h, name); assert.equal(x.ok, false, name) }
    h.closeHistory()
  } finally { w.close() }
})

test('restore interrupted while switching puts the previous database back exactly', async () => {
  const w = world()
  try {
    const dc = w.make(); await dc.init()
    const h = host(dc)
    for (let i = 1; i <= 5; i++) h.d.history!.ingest(input(i))
    const b = await backupHistory(dc)
    for (let i = 6; i <= 8; i++) h.d.history!.ingest(input(i))
    const r = await restoreHistory({ ...h, fault: s => { if (s === 'restore-switch') throw Object.assign(new Error('x'), { code: 'EIO' }) } }, b.name)
    assert.equal(r.ok, false)
    assert.equal(h.d.history!.query({}).length, 8, 'nothing lost'); assert.equal(existsSync(join(dc.historyDir(), 'reviews.sqlite.restoring')), false)
    h.closeHistory()
  } finally { w.close() }
})

test('moving a SQLite data center copies the database with the Backup API (rows still in the WAL arrive), keeps the storageId and the source', async () => {
  const w = world()
  try {
    const dc = w.make(); await dc.init()
    const h = host(dc), id = dc.manifest!.storageId
    for (let i = 1; i <= 40; i++) h.d.history!.ingest(final(i))
    assert.ok(statSync(join(dc.historyDir(), 'reviews.sqlite-wal')).size > 0, 'rows not checkpointed yet')
    const src = dc.root, target = join(w.tmp, 'D 槽', '新資料中心')
    const r = await dc.switchTo(target, 'migrate', () => '')
    assert.equal(r.ok, true, JSON.stringify(r)); if (!r.ok) return
    assert.equal(r.copied!.records, 40)
    assert.equal(dc.manifest!.storageId, id, 'a move keeps the identity'); assert.equal(dc.engine, 'sqlite'); assert.equal(typeof dc.manifest!.movedAt, 'string')
    assert.equal(existsSync(join(target, 'pr-logs', 'reviews.sqlite-wal')), false, 'a WAL file is never copied')
    assert.equal(h.d.history!.query({}).length, 40, 'the worker reads the new location')
    assert.equal(samePath(h.d.history!.root, join(target, 'pr-logs')), true)
    const old = createSqliteHistory(join(src, 'pr-logs'), { file: join(src, 'pr-logs', 'reviews.sqlite'), mustExist: true }); assert.equal(old.stats().records, 40, 'source kept'); old.close()
    h.closeHistory()
  } finally { w.close() }
})

test('export to a v0.6.0 data center: records written after the migration go back too; v0.6.0 reads them unchanged; the export is a separate folder', async () => {
  const w = world()
  try {
    v060(w.app, 12)
    const dc = w.make(); await dc.init(); await dc.set('prefs', { version: 3, viewMode: 'table' })
    const h = host(dc)
    assert.equal((await migrateHistory(h)).ok, true)
    for (let i = 100; i < 105; i++) h.d.history!.ingest(final(i, 2))
    const expected = h.d.history!.query({}).map(bare)
    // Inside the current data center, or a folder with files: refused.
    assert.equal((await exportJson(h, join(w.app, 'x'))).ok, false)
    mkdirSync(join(w.tmp, 'used')); writeFileSync(join(w.tmp, 'used', 'a.txt'), 'x')
    assert.equal((await exportJson(h, join(w.tmp, 'used'))).ok, false)
    const target = join(w.tmp, '回退 v0.6.0')
    const r = await exportJson(h, target)
    assert.equal(r.ok, true, JSON.stringify(r)); if (!r.ok) return
    assert.equal((r as any).value.records, 17)
    const m = JSON.parse(readFileSync(join(target, 'manifest.json'), 'utf8'))
    assert.equal(m.schemaVersion, 1, 'a v0.6.0 manifest'); assert.equal(m.origin.storageId, G(42)); assert.notEqual(m.storageId, G(42))
    assert.deepEqual(createReviewHistory(join(target, 'pr-logs')).query({}).map(bare), expected, 'the v0.6.0 store reads every record, the new ones too')
    assert.deepEqual(JSON.parse(readFileSync(join(target, 'settings', 'preferences.json'), 'utf8')).values.prefs.viewMode, 'table')
    // A v0.6.0-style data center: this version opens it as JSON (and would migrate it again).
    const other = w.make(); const ins = other.inspect(target); assert.equal(ins.state, 'center')
    // The current data center is unchanged.
    assert.equal(dc.engine, 'sqlite'); assert.equal(h.d.history!.query({}).length, 17)
    // An interrupted export leaves no half data center behind.
    const t2 = join(w.tmp, 'export-2')
    const x = await exportJson({ ...h, fault: s => { if (s === 'export') throw Object.assign(new Error('x'), { code: 'ENOSPC' }) } }, t2)
    assert.equal(x.ok, false); assert.equal(existsSync(t2), false)
    h.closeHistory()
  } finally { w.close() }
})

test('reinstall: without Orca storage the location file finds the data center, and the SQLite history is read again', async () => {
  const w = world()
  try {
    const custom = join(w.tmp, '自選位置')
    const dc = w.make(); await dc.init()
    assert.equal((await dc.switchTo(custom, 'fresh', () => '')).ok, true)
    const h = host(dc); for (let i = 1; i <= 6; i++) h.d.history!.ingest(final(i)); h.closeHistory()
    w.storage.clear() // the plugin was removed and installed again: its Orca storage is empty
    const again = w.make(); await again.init()
    assert.equal(samePath(again.root, custom), true); assert.equal(again.engine, 'sqlite')
    const h2 = host(again); assert.equal(h2.d.history!.query({}).length, 6); h2.closeHistory()
    assert.equal(w.storage.get(BOOTSTRAP_KEY).storageId, again.manifest!.storageId)
  } finally { w.close() }
})

test('path hardening: a data center folder that is a junction to elsewhere is never used; cloud-sync folders are flagged', async () => {
  if (process.platform !== 'win32') return
  const w = world()
  try {
    const dc = w.make(); await dc.init()
    const outside = join(w.tmp, 'outside'); mkdirSync(outside)
    const logs = join(w.app, 'logs'); rmSync(logs, { recursive: true, force: true }); symlinkSync(outside, logs, 'junction')
    const again = w.make(); await again.init()
    assert.equal(again.state, 'unavailable'); assert.equal(again.error!.code, 'unsafe_directory')
    rmSync(logs); mkdirSync(logs)
    assert.equal(cloudFolder('C:\\Users\\someone\\OneDrive\\Orca', {}), 'OneDrive')
    assert.equal(cloudFolder('D:\\Dropbox\\TFS', {}), 'Dropbox')
    assert.equal(cloudFolder(join(w.tmp, 'x'), { OneDrive: w.tmp }), 'OneDrive')
    assert.equal(cloudFolder('D:\\Orca\\TFS-PR-Browser', {}), '')
    assert.equal(again.inspect(join(w.tmp, 'Dropbox', 'dc')).cloud, 'Dropbox')
  } finally { w.close() }
})

test('relay runtime: Orca.exe as Node first (ELECTRON_RUN_AS_NODE=1); a system Node only with node:sqlite; the engine must match a running relay', async () => {
  const w = world()
  try {
    const dc = w.make(); await dc.init()
    const orca = join(w.tmp, 'Programs', 'orca', 'Orca.exe'), cli = join(w.tmp, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
    const nodeExe = join(w.tmp, 'nodejs', 'node.exe')
    mkdirSync(join(w.tmp, 'Programs', 'orca', 'resources', 'bin'), { recursive: true }); mkdirSync(join(w.tmp, 'nodejs')); writeFileSync(orca, ''); writeFileSync(cli, ''); writeFileSync(nodeExe, '')
    assert.deepEqual(orcaExecutables({}, orca, cli).length, 1)
    const probes: any[] = []
    const make = (answers: Record<string, string>, extra: any = {}) => createDispatcher({ dir: join(w.app, 'relay-v5'), legacyDir: join(w.tmp, 'relay-v3'), historyTarget: () => dc.historyTarget(), env: { LOCALAPPDATA: join(w.tmp), ORCA_CLI_COMMAND: cli }, execPath: orca,
      probe: async (exe, env) => { probes.push([exe, env.ELECTRON_RUN_AS_NODE]); return answers[exe] ?? '' }, exec: async (file: string) => file.endsWith('where.exe') ? { code: 0, stdout: nodeExe + '\r\n', stderr: '' } : { code: 0, stdout: '{"ok":true,"result":{}}', stderr: '' }, ...extra })
    const a = await make({ [orca]: '{"node":"24.23.0","electron":"45.6.1","sqlite":true}' }).relayRuntime()
    assert.equal(a.kind, 'orca'); assert.equal(probes[0][1], '1', 'probed with ELECTRON_RUN_AS_NODE=1')
    const d = make({})
    assert.match(d.relayCommand(a), /^\$env:ELECTRON_RUN_AS_NODE='1'; & '.*Orca\.exe' '.*relay\.cjs' '.*relay-v5' 2>&1 \| Out-Host ; exit$/)
    // Orca's runtime unusable: a system Node is used only with node:sqlite and >= the minimum version.
    const nodeOk = { [orca]: 'garbage', [nodeExe]: '{"node":"22.14.0","sqlite":true}' }
    const old = { [orca]: '', [nodeExe]: '{"node":"20.11.0","sqlite":false}' }
    const n = await make(nodeOk).relayRuntime()
    assert.equal(n.kind, 'node'); assert.equal(n.exe, nodeExe)
    assert.match(make({}).relayCommand(n), /node\.exe/)
    await assert.rejects(() => make(old).relayRuntime(), (e: any) => e.code === 'no_runtime' && e.message.includes(NODE_SQLITE_MIN))
    // A relay that writes JSON (v0.6.0, no historyEngine) next to a SQLite history is refused.
    const relay = join(w.app, 'relay-v5'); mkdirSync(relay, { recursive: true })
    writeFileSync(join(relay, 'heartbeat.json'), JSON.stringify({ version: 5, pid: process.pid, handle: 'term_x', state: 'running', at: new Date().toISOString(), historyDir: dc.historyDir() }))
    const mismatch = make({ [orca]: '{"node":"24.23.0","sqlite":true}' })
    await assert.rejects(() => mismatch.ensureRelay({ id: BOT, name: 'PR 審核', paused: false }), (e: any) => e.code === 'relay_history')
    mismatch.closeHistory()
    writeFileSync(join(relay, 'heartbeat.json'), JSON.stringify({ version: 5, pid: process.pid, handle: 'term_x', state: 'running', at: new Date().toISOString(), historyDir: dc.historyDir(), historyEngine: 'sqlite', historyFile: join(dc.historyDir(), 'reviews.sqlite') }))
    const ok = make({})
    assert.equal(await ok.ensureRelay({ id: BOT, name: 'PR 審核', paused: false }), 'term_x')
    ok.closeHistory()
  } finally { w.close() }
})

test('performance (production store, 10,000 records): single durable write and PR history query stay in the report\'s range', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tfspr-perf-'))
  try {
    const s = createSqliteHistory(dir, { file: join(dir, 'reviews.sqlite'), mode: 'blocking' })
    // Seed through the real event path in batches (merge + compress per row), then time single writes and queries.
    for (let i = 0; i < 10000; i++) s.ingest(i % 3 ? input(i, i % 1000) : final(i, i % 1000))
    const write: number[] = [], read: number[] = []
    for (let i = 0; i < 200; i++) { const t = performance.now(); s.ingest(final(20000 + i, i)); write.push(performance.now() - t) }
    for (let i = 0; i < 300; i++) { const t = performance.now(); s.query({ prUrl: PR(i % 1000) }); read.push(performance.now() - t) }
    const p = (a: number[], q: number) => [...a].sort((x, y) => x - y)[Math.floor(a.length * q)]
    console.log('    10k rows: write p50 ' + p(write, 0.5).toFixed(2) + ' ms p99 ' + p(write, 0.99).toFixed(2) + ' ms; PR query (10–11 full records) p50 ' + p(read, 0.5).toFixed(2) + ' ms p99 ' + p(read, 0.99).toFixed(2) + ' ms; db ' + (s.stats().dbBytes / 1048576).toFixed(1) + ' MB')
    assert.ok(p(write, 0.5) < 10, 'durable single write p50 ' + p(write, 0.5))
    assert.ok(p(read, 0.5) < 10, 'PR query p50 ' + p(read, 0.5))
    s.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

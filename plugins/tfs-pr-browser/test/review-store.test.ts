// v0.6.1 SQLite review history. Temporary folders only, fictional data (tfs.example.com), never a real TFS or Bot.
import { assert, test } from 'orca/testing'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as zlib from 'node:zlib'
import { execFile, execFileSync } from 'node:child_process'
import { createReviewHistory } from '../src/review-history'
import { createSqliteHistory, codecKit, sqliteStoreSource, sqliteModule, MAX_RAW_BYTES, CODEC_IDS, APPLICATION_ID } from '../src/review-store'
import { relayScript } from '../src/relay'
import { setBase } from '../src/core'
import { removeTemp } from './temp-dir'

const codec = codecKit(zlib)
const RID = (n: number) => '0000000' + (n % 10) + '-3333-4333-8333-' + String(n).padStart(12, '0')
const BOT = 'fb43349b-d3ca-41ac-b7fb-3eb498845769', BOT2 = '0b43349b-d3ca-41ac-b7fb-3eb498845769'
const BASE = 'https://tfs.example.com/tfs/DefaultCollection'
const G = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const PR = (n: number) => BASE + '/' + G(1) + '/_git/' + G(11) + '/pullrequest/' + n
const at = (m: number) => new Date(Date.UTC(2026, 11, 1, 0, m)).toISOString()
const base = (n: number, pr = n, extra: any = {}) => ({ requestId: RID(n), prId: pr, prKey: 'c|' + G(1) + '|' + G(11) + '|' + pr, prUrl: PR(pr), botId: BOT, botName: 'PR 審核', sha: 'a'.repeat(40), targetSha: 'b'.repeat(40), state: 'accepted', messageId: 'msg_' + n, at: at(n), ...extra })
const review = (issues = 2) => ({ conclusion: issues ? 'changes_required' : 'passed', sourceSha: 'a'.repeat(40), targetSha: 'b'.repeat(40), reviewedAt: at(50), issues: Array.from({ length: issues }, (_, i) => ({ severity: ['critical', 'high', 'medium', 'low'][i % 4], title: '示範問題 ' + i + '：變數命名與錯誤處理需要調整。' })), limitations: ['未執行整合測試'] })
const completed = (n: number, pr = n, issues = 2) => base(n, pr, { replies: [{ id: 'r' + n + 'a', requestId: RID(n), phase: 'reviewing', at: at(n + 1) }, { id: 'r' + n + 'b', requestId: RID(n), phase: 'completed', at: at(n + 2), schemaVersion: 2 }], reports: [{ replyId: 'r' + n + 'b', requestId: RID(n), phase: 'completed', receivedAt: at(n + 2), review: review(issues) }] })
const tmp = () => mkdtempSync(join(tmpdir(), 'tfspr-sqlite-'))
const open = (dir: string, extra: any = {}) => createSqliteHistory(dir, { file: join(dir, 'reviews.sqlite'), mode: 'blocking', ...extra })
const node = () => execFileSync('C:/Windows/System32/where.exe', ['node.exe'], { encoding: 'utf8' }).split(/\r?\n/).map(s => s.trim()).find(s => s && existsSync(s))!
const bare = ({ issueCounts, issueTotal, ...r }: any) => r

test('sqlite codec: adaptive gzip (raw below 1 KB or under 10 % saving), every codec read back, corruption and bombs caught', () => {
  const small = Buffer.from('{"a":1}'), text = Buffer.from(JSON.stringify(Array.from({ length: 80 }, (_, i) => ({ title: '示範問題 ' + i, severity: 'high' })))), random = Buffer.from(Array.from({ length: 4096 }, () => Math.floor(Math.random() * 256)))
  assert.equal(codec.encode(small).codec, CODEC_IDS.none)
  const g = codec.encode(text); assert.equal(g.codec, CODEC_IDS.gzip); assert.ok(g.data.length < text.length * 0.9)
  assert.equal(codec.encode(random).codec, CODEC_IDS.none, 'incompressible data stays raw')
  assert.equal(codec.encode(text, 'none').codec, CODEC_IDS.none)
  assert.deepEqual(codec.decode(g.codec, g.data, g.rawSize, g.crc), text)
  // Readers understand brotli and zstd (never written by this version).
  assert.deepEqual(codec.decode(CODEC_IDS.brotli, zlib.brotliCompressSync(text), text.length, codec.crcOf(text)), text)
  if (codec.zstd) assert.deepEqual(codec.decode(CODEC_IDS.zstd, (zlib as any).zstdCompressSync(text), text.length, codec.crcOf(text)), text)
  const code = (fn: () => unknown) => { try { fn(); return 'none' } catch (e: any) { return e.code } }
  const flipped = Buffer.from(g.data); flipped[Math.floor(flipped.length / 2)] ^= 0xff
  assert.ok(['corrupt_data', 'checksum_mismatch', 'size_mismatch'].includes(code(() => codec.decode(g.codec, flipped, g.rawSize, g.crc))))
  assert.equal(code(() => codec.decode(g.codec, g.data.subarray(0, 20), g.rawSize, g.crc)), 'corrupt_data')
  assert.equal(code(() => codec.decode(CODEC_IDS.none, text, text.length, (g.crc! + 1) >>> 0)), 'checksum_mismatch')
  assert.equal(code(() => codec.decode(9, g.data, g.rawSize, g.crc)), 'unknown_codec')
  assert.equal(code(() => codec.decode(g.codec, g.data, MAX_RAW_BYTES + 1, g.crc)), 'too_large', 'declared size over the limit')
  // A bomb: 64 MB of zeros declared as 1 KB stops at the bound, without inflating it.
  const bomb = zlib.gzipSync(Buffer.alloc(64 * 1024 * 1024))
  const before = process.memoryUsage().rss
  assert.equal(code(() => codec.decode(CODEC_IDS.gzip, bomb, 1024, 0)), 'too_large')
  assert.ok(process.memoryUsage().rss - before < 100 * 1024 * 1024, 'memory did not grow by the bomb size')
  assert.equal(code(() => codec.encode(Buffer.alloc(MAX_RAW_BYTES + 1))), 'too_large', 'nothing is written that could not be read back')
})

test('sqlite store answers exactly like the v0.6.0 JSON store for the same events (records, filters, order, counts)', () => {
  const dir = tmp()
  try {
    const json = createReviewHistory(join(dir, 'json')), sql = open(join(dir, 'sql'))
    const events = [base(1), base(2, 1, { botId: BOT2 }), completed(3, 1), base(4, 2, { state: 'queued' }), base(4, 2, { state: 'accepted', updatedAt: at(9) }), completed(5, 2, 0),
      base(6, 3, { replies: [{ id: 'x1', requestId: RID(6), phase: 'failed', at: at(8), system: 'timeout' }] }), base(6, 3, { replies: [{ id: 'x2', requestId: RID(6), phase: 'completed', at: at(12), body: '審核未通過\n高：2、低：1' }] }),
      completed(3, 1), base(7, 4, { state: 'failed', reason: 'x' }), base(8, 5, { prUrl: undefined })]
    for (const e of events) { assert.equal(json.ingest(e), true); assert.equal(sql.ingest(e), true) }
    for (const f of [{}, { prUrl: PR(1) }, { prUrl: PR(2) }, { prKey: 'c|' + G(1) + '|' + G(11) + '|5' }, { requestId: RID(3) }, { prUrl: PR(1), botId: BOT }, { prUrl: PR(1), sourceSha: 'a'.repeat(40), targetSha: 'b'.repeat(40) }, { requestId: RID(5), reviewedSourceSha: 'a'.repeat(40) }, { prUrl: PR(99) }] as any[]) {
      assert.deepEqual(sql.query(f), json.query(f), JSON.stringify(f))
    }
    assert.equal(sql.query({ requestId: RID(6) })[0].botState, 'completed', 'a late real answer replaces the timeout')
    assert.equal(sql.query({ requestId: RID(3) })[0].issueTotal, 2)
    assert.equal(sql.stats().records, 8)
    sql.close()
  } finally { removeTemp(dir) }
})

test('sqlite store: later events of the same request ID merge into its one row; the same event twice changes nothing; identity conflicts are isolated', () => {
  const dir = tmp()
  try {
    const s = open(dir)
    s.ingest(base(1, 1, { state: 'queued' }), 'dispatch-queue')
    s.ingest(base(1, 1, { state: 'sending' }), 'relay-v5')
    s.ingest(base(1, 1, { replies: [{ id: 'm1', requestId: RID(1), phase: 'reviewing', at: at(3), chatId: 'c0000000-0000-4000-8000-000000000001' }] }), 'relay-v5')
    s.ingest(completed(1), 'relay-v5')
    const r = s.query({ requestId: RID(1) })
    assert.equal(r.length, 1); assert.equal(r[0].botState, 'completed'); assert.equal(r[0].dispatchState, 'accepted'); assert.equal(r[0].issueTotal, 2)
    assert.equal(r[0].chatId, 'c0000000-0000-4000-8000-000000000001'); assert.deepEqual(r[0].sources.sort(), ['dispatch-queue', 'relay-v5'])
    const events = r[0].appliedEvents.length
    s.ingest(completed(1), 'relay-v5'); s.ingest(completed(1), 'relay-v5')
    assert.equal(s.query({ requestId: RID(1) })[0].appliedEvents.length, events, 'the same event is applied once')
    assert.equal(s.db.prepare('SELECT count(*) AS n FROM reviews').get().n, 1)
    // Another PR under the same request ID is refused and kept aside; the row does not change.
    const before = s.stamp({ prUrl: PR(1) })
    assert.equal(s.ingest(base(1, 77)), true)
    assert.equal(readdirSync(join(dir, 'conflicts')).length, 1); assert.equal(s.stamp({ prUrl: PR(1) }), before)
    assert.equal(s.coverage(join(dir, 'none')).size, 0)
    s.close()
  } finally { removeTemp(dir) }
})

test('sqlite store: a damaged row is quarantined, never read as data, and rebuilt from the v0.6.0 journal; other rows are unaffected', () => {
  const dir = tmp()
  try {
    // Request 1 existed in v0.6.0 (its journal is still in the directory after a migration).
    const legacy = createReviewHistory(dir); legacy.ingest(base(1)); legacy.ingest(completed(1))
    const s = open(dir)
    s.importRecords(legacy.query({}).map(bare)); s.ingest(base(2))
    s.db.prepare("UPDATE reviews SET body = x'00112233' WHERE request_id = ?").run(RID(1))
    rmSync(join(dir, 'records'), { recursive: true, force: true }) // the record file is gone too: only the journal is left
    assert.deepEqual(s.query({}).map(r => r.requestId), [RID(2)], 'a damaged row is skipped, the others read')
    assert.equal(s.load(RID(1)), null)
    assert.equal(s.stamp({ prUrl: PR(2) })!.startsWith(RID(2)), true)
    // The next event of that request: bytes go to quarantine/, the record is rebuilt from the journal, then merged.
    s.ingest(base(1, 1, { replies: [{ id: 'late', requestId: RID(1), phase: 'reviewing', at: at(40) }] }))
    assert.equal(readdirSync(join(dir, 'quarantine')).length, 1)
    const r = s.query({ requestId: RID(1) })[0]
    assert.equal(r.botState, 'completed', 'the journal brought the completed review back'); assert.equal(r.issueTotal, 2)
    assert.equal(r.legacyReplies.some((x: any) => x.id === 'late'), true)
    assert.equal(JSON.parse(readFileSync(join(dir, 'quarantine', readdirSync(join(dir, 'quarantine'))[0]), 'utf8')).body, Buffer.from([0, 0x11, 0x22, 0x33]).toString('base64'))
    assert.deepEqual(s.integrity(), ['ok'])
    s.close()
  } finally { removeTemp(dir) }
})

test('sqlite store: a locked database never blocks the worker; the write waits on timers, then goes to the outbox; the outbox is applied once', async () => {
  const dir = tmp()
  let s: ReturnType<typeof createSqliteHistory> | undefined, holder: any
  try {
    s = createSqliteHistory(dir, { file: join(dir, 'reviews.sqlite'), mode: 'worker', deadlineMs: 300 })
    s.ingest(base(1))
    holder = new (sqliteModule().DatabaseSync)(join(dir, 'reviews.sqlite')); holder.exec('BEGIN IMMEDIATE')
    let t = performance.now()
    assert.equal(s.ingest(base(2)), true)
    // Not waiting for the lock: a 5 ms spin plus one fsync'd outbox file, far below the 300 ms deadline (and SQLite's
    // own busy handler). The bound leaves room for a loaded machine: the whole suite runs its files in parallel.
    const took = performance.now() - t
    assert.ok(took < 200, 'ingest returned in ' + took.toFixed(1) + ' ms')
    assert.equal(s.diagnostics().pending, 1)
    await new Promise(r => setTimeout(r, 120)); holder.exec('COMMIT')
    await new Promise(r => setTimeout(r, 200))
    assert.equal(s.query({ requestId: RID(2) }).length, 1, 'written after the lock was released'); assert.equal(s.diagnostics().pending, 0)
    // Held past the deadline: durable in the outbox, never reported lost.
    holder.exec('BEGIN IMMEDIATE')
    s.ingest(base(3)); s.ingest(base(3, 3, { state: 'failed', reason: 'x', updatedAt: at(30) }))
    await new Promise(r => setTimeout(r, 700))
    assert.equal(readdirSync(join(dir, 'outbox')).filter(n => n.endsWith('.json')).length, 2)
    assert.equal(s.coverage(join(dir, 'no-relay')).size, 0)
    holder.exec('COMMIT'); holder.close()
    // The same outbox file applied twice (another writer drained it too): idempotent.
    const copy = readdirSync(join(dir, 'outbox'))[0]; writeFileSync(join(dir, 'outbox', '9' + copy.slice(1)), readFileSync(join(dir, 'outbox', copy)))
    assert.equal(s.retry(), true)
    assert.equal(readdirSync(join(dir, 'outbox')).filter(n => n.endsWith('.json')).length, 0, 'removed after commit')
    const r = s.query({ requestId: RID(3) })[0]
    assert.equal(r.dispatchState, 'failed'); assert.equal(r.appliedEvents.length, 2)
  } finally {
    // Close every handle first: on Windows an open database file cannot be removed, and the EPERM of the removal
    // would replace the assertion that actually failed.
    try { if (holder?.isOpen !== false) holder?.close() } catch {}
    try { s?.close() } catch {}
    removeTemp(dir)
  }
})

test('sqlite store: blocking mode (relay) gives up after its retries into the outbox; a broken database also falls back to the outbox, never to silence', () => {
  const dir = tmp()
  try {
    const s = open(dir, { retries: 1 })
    const holder = new (sqliteModule().DatabaseSync)(join(dir, 'reviews.sqlite')); holder.exec('BEGIN IMMEDIATE')
    const t = Date.now()
    assert.equal(s.ingest(base(1)), true)
    assert.ok(Date.now() - t < 2000)
    assert.equal(readdirSync(join(dir, 'outbox')).length, 1)
    holder.exec('ROLLBACK'); holder.close()
    s.ingest(base(2))
    assert.deepEqual(s.query({}).map(r => r.requestId).sort(), [RID(1), RID(2)], 'the next writer applied the outbox first')
    s.close()
    // Unwritable outbox and closed database: false (the caller keeps its own copy: relay files, ledger).
    const t2 = tmp(); const s2 = open(t2); s2.db.close()
    writeFileSync(join(t2, 'outbox'), 'not a folder')
    assert.equal(s2.ingest(base(3)), false)
    removeTemp(t2)
  } finally { removeTemp(dir) }
})

test('sqlite store: 4 processes write 400 requests, half of them events of shared requests: nothing lost, every merge kept, integrity ok', async () => {
  const dir = tmp()
  try {
    open(dir).close()
    const script = join(dir, 'writer.cjs')
    writeFileSync(script, `const openStore=(${sqliteStoreSource()});const [dir,k,events]=process.argv.slice(2);const s=openStore(dir,{file:require('node:path').join(dir,'reviews.sqlite'),writer:'w'+k,mode:'blocking'});let ok=0;for(const e of JSON.parse(require('node:fs').readFileSync(events,'utf8')))if(s.ingest(e,'w'+k))ok++;s.close();console.log(JSON.stringify({ok}))`)
    const runs = await Promise.all([0, 1, 2, 3].map(k => {
      const events = Array.from({ length: 100 }, (_, i) => i < 50 ? base(1000 * (k + 1) + i, 100 + k) : base(i, i, { replies: [{ id: 'w' + k + '-' + i, requestId: RID(i), phase: 'reviewing', at: at(k * 5 + 1) }] }))
      const f = join(dir, 'events-' + k + '.json'); writeFileSync(f, JSON.stringify(events))
      return new Promise<string>((resolve, reject) => execFile(node(), [script, dir, String(k), f], { windowsHide: true, timeout: 120000 }, (e, out) => e ? reject(e) : resolve(out)))
    }))
    for (const out of runs) assert.equal(JSON.parse(out.trim()).ok, 100)
    const s = open(dir)
    s.retry()
    assert.equal(s.stats().records, 4 * 50 + 50)
    for (let i = 50; i < 100; i++) assert.equal(s.query({ requestId: RID(i) })[0].legacyReplies.length, 4, 'all four processes merged into request ' + i)
    assert.deepEqual(s.integrity(), ['ok'])
    assert.equal(new Set(s.db.prepare('SELECT DISTINCT written_by AS w FROM reviews').all().map((r: any) => r.w)).size >= 2, true)
    s.close()
  } finally { removeTemp(dir) }
})

test('sqlite store: WAL stays bounded (checkpoint truncates it); statistics come from columns; stamps change only on writes', () => {
  const dir = tmp()
  try {
    const s = open(dir)
    for (let i = 0; i < 300; i++) s.ingest(completed(i, i % 30, 6))
    const wal = statSync(join(dir, 'reviews.sqlite-wal')).size
    assert.ok(wal > 0)
    assert.equal(Number(Object.values(s.db.prepare('PRAGMA journal_size_limit').get())[0]), 16 * 1024 * 1024)
    assert.equal(Number(Object.values(s.db.prepare('PRAGMA synchronous').get())[0]), 2, 'synchronous=FULL')
    assert.equal(String(Object.values(s.db.prepare('PRAGMA journal_mode').get())[0]), 'wal')
    const c = s.checkpoint('TRUNCATE'); assert.equal(c.busy, 0)
    assert.equal(statSync(join(dir, 'reviews.sqlite-wal')).size, 0, 'WAL truncated after checkpoint')
    const st = s.stats()
    assert.equal(st.records, 300); assert.ok(st.gzipRows > 0); assert.ok(st.rawBytes > st.bodyBytes, 'compressed bodies are smaller')
    assert.equal(st.storedBytes, st.dbBytes + st.walBytes)
    const a = s.stamp({ prUrl: PR(3) }); assert.equal(s.stamp({ prUrl: PR(3) }), a); assert.equal(s.stamp({ prUrl: PR(999) }), 'none')
    s.ingest(base(5000, 3)); assert.notEqual(s.stamp({ prUrl: PR(3) }), a)
    s.close()
  } finally { removeTemp(dir) }
})

test('sqlite store refuses a newer schema or a foreign database and never changes it', () => {
  const dir = tmp()
  try {
    const S = sqliteModule()
    const f1 = join(dir, 'a', 'reviews.sqlite'); mkdirSync(join(dir, 'a')); const d1 = new S.DatabaseSync(f1); d1.exec('PRAGMA application_id = ' + APPLICATION_ID + '; PRAGMA user_version = 2'); d1.close()
    const f2 = join(dir, 'b', 'reviews.sqlite'); mkdirSync(join(dir, 'b')); const d2 = new S.DatabaseSync(f2); d2.exec('PRAGMA application_id = 7; CREATE TABLE x(a)'); d2.close()
    const code = (fn: () => unknown) => { try { fn(); return 'none' } catch (e: any) { return e.code } }
    assert.equal(code(() => createSqliteHistory(join(dir, 'a'), { file: f1 })), 'newer_schema')
    assert.equal(code(() => createSqliteHistory(join(dir, 'b'), { file: f2 })), 'foreign_database')
    const d = new S.DatabaseSync(f2); assert.equal(d.prepare("SELECT count(*) n FROM sqlite_master WHERE name='reviews'").get().n, 0); d.close()
  } finally { removeTemp(dir) }
})

test('relay writes the SQLite history named in config.json through the shared store, and refuses to start when it cannot open it', async () => {
  if (process.platform !== 'win32') return
  const dir0 = tmp()
  try {
    setBase(BASE)
    const relay = join(dir0, 'relay-v5'), history = join(dir0, '資料中心', 'pr-logs'), db = join(history, 'reviews.sqlite')
    for (const s of ['queue', 'claimed', 'results']) mkdirSync(join(relay, s), { recursive: true })
    const cli = join(dir0, 'fake-cli.cjs')
    writeFileSync(cli, "const a=process.argv.slice(2);if(a[0]==='orchestration'&&a[1]==='send')console.log(JSON.stringify({ok:true,id:'r1',result:{messageId:'msg_t1'}}));else if(a[0]==='orchestration'&&a[1]==='check')console.log(JSON.stringify({ok:true,result:{messages:[{id:'m-1',type:'status',payload:{requestId:'msg_t1'},body:'[TFSPR-STATUS] '+JSON.stringify({schemaVersion:2,requestId:'" + RID(1) + "',phase:'completed',review:{conclusion:'changes_required',sourceSha:'" + 'a'.repeat(40) + "',targetSha:'" + 'b'.repeat(40) + "',reviewedAt:'2026-12-01T01:00:00Z',issues:[{severity:'high',title:'示範問題'}],limitations:[]}})+'\\n審核完成'}]}}));else console.log(JSON.stringify({ok:true,result:{messages:[],chats:[]}}))")
    writeFileSync(join(relay, 'config.json'), JSON.stringify({ cli: [node(), cli], base: BASE, historyDir: history, historyEngine: 'sqlite', historyFile: db, historyCodec: 'gzip' }))
    writeFileSync(join(dir0, 'relay.cjs'), relayScript())
    writeFileSync(join(relay, 'queue', RID(1) + '.json'), JSON.stringify({ requestId: RID(1), botId: BOT, botName: 'PR 審核', prId: 7, prUrl: PR(7), sha: 'a'.repeat(40), targetSha: 'b'.repeat(40), expiresAt: new Date(Date.now() + 60000).toISOString() }))
    const env = { ...process.env, ORCA_TERMINAL_HANDLE: 'term_test' } as NodeJS.ProcessEnv; delete env.ORCA_CLI_COMMAND
    const run = () => new Promise<number>(resolve => execFile(node(), [join(dir0, 'relay.cjs'), relay, '--once'], { env, windowsHide: true, timeout: 60000 }, (e: any) => resolve(e ? e.code ?? 1 : 0)))
    assert.equal(await run(), 0)
    const hb = JSON.parse(readFileSync(join(relay, 'heartbeat.json'), 'utf8'))
    assert.equal(hb.historyEngine, 'sqlite'); assert.equal(hb.historyFile, db); assert.equal(hb.version, 5, 'relay protocol unchanged')
    assert.equal(existsSync(join(history, 'records')), false, 'no JSON history written')
    const s = createSqliteHistory(history, { file: db })
    const r = s.query({ requestId: RID(1) })[0]
    assert.equal(r.dispatchState, 'accepted'); assert.equal(r.botState, 'completed'); assert.equal(r.verdict, 'changes'); assert.equal(r.issueTotal, 1)
    assert.deepEqual(s.coverage(relay), new Set([RID(1)]), 'relay files are covered by the database')
    s.close()
    // A relay told to use a history it cannot open stops at once and says why (the worker then reports it).
    writeFileSync(join(relay, 'config.json'), JSON.stringify({ cli: [node(), cli], base: BASE, historyDir: history, historyEngine: 'sqlite', historyFile: 'relative.sqlite' }))
    assert.equal(await run(), 2)
    assert.equal(JSON.parse(readFileSync(join(relay, 'heartbeat.json'), 'utf8')).error, 'history_history_config')
  } finally { removeTemp(dir0) }
})

test('relay ends when the shell of its terminal ends (Orca.exe as Node is not ended by the console), heartbeat stopped', async () => {
  if (process.platform !== 'win32') return
  const dir0 = tmp()
  try {
    const relay = join(dir0, 'relay-v5'), history = join(dir0, 'pr-logs')
    for (const s of ['queue', 'claimed', 'results']) mkdirSync(join(relay, s), { recursive: true })
    const cli = join(dir0, 'fake-cli.cjs')
    writeFileSync(cli, "console.log(JSON.stringify({ok:true,result:{messages:[],chats:[]}}))")
    writeFileSync(join(relay, 'config.json'), JSON.stringify({ cli: [node(), cli], base: BASE, historyDir: history, historyEngine: 'sqlite', historyFile: join(history, 'reviews.sqlite'), historyCodec: 'gzip' }))
    writeFileSync(join(dir0, 'relay.cjs'), relayScript())
    // A stand-in for the terminal's shell: starts the relay, reports its pid, then ends without ending it (detached:
    // Node otherwise ends its children with it; PowerShell does not, which is what happened with Orca.exe as Node).
    const shell = join(dir0, 'shell.cjs')
    writeFileSync(shell, "const c=require('child_process').spawn(process.execPath,[process.argv[2],process.argv[3]],{stdio:'ignore',detached:true,windowsHide:true,env:{...process.env,ORCA_TERMINAL_HANDLE:'term_shell'}});console.log(c.pid);setTimeout(()=>process.exit(0),2500)")
    const env = { ...process.env } as NodeJS.ProcessEnv; delete env.ORCA_CLI_COMMAND
    const pid = Number(execFileSync(node(), [shell, join(dir0, 'relay.cjs'), relay], { env, encoding: 'utf8', timeout: 30000 }).trim())
    const alive = () => { try { process.kill(pid, 0); return true } catch { return false } }
    const until = Date.now() + 10000
    while (alive() && Date.now() < until) await new Promise(r => setTimeout(r, 200))
    const ended = !alive()
    if (!ended) process.kill(pid)
    const hb = JSON.parse(readFileSync(join(relay, 'heartbeat.json'), 'utf8'))
    assert.equal(ended, true, 'the relay ended after its shell: ' + JSON.stringify(hb))
    assert.equal(hb.state, 'stopped'); assert.equal(hb.handle, 'term_shell')
    assert.equal(existsSync(join(relay, 'relay.lock')), false, 'lock released')
  } finally { removeTemp(dir0) }
})

// v0.6.2 review history reliability: nothing pending is lost or reported saved before it is durable.
// Fictional data only; every test uses its own temporary folder.
import { assert, test } from 'orca/testing'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn, execFileSync } from 'node:child_process'
import { createReviewHistory } from '../src/review-history'
import { createSqliteHistory, sqliteStoreSource, sqliteModule } from '../src/review-store'
import { DataCenter, readManifest } from '../src/data-center'
import { createDispatcher } from '../src/dispatch'
import { migrateHistory, migration, type HistoryHost } from '../src/history-ops'

const RID = (n: number) => '0000000' + (n % 10) + '-5555-4555-8555-' + String(n).padStart(12, '0')
const BOT = 'fb43349b-d3ca-41ac-b7fb-3eb498845769'
const BASE = 'https://tfs.example.com/tfs/DefaultCollection'
const G = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const PR = (n: number) => BASE + '/' + G(1) + '/_git/' + G(11) + '/pullrequest/' + n
const at = (m: number) => new Date(Date.UTC(2026, 11, 1, 0, m)).toISOString()
const base = (n: number, pr = n, extra: any = {}) => ({ requestId: RID(n), prId: pr, prKey: 'c|' + G(1) + '|' + G(11) + '|' + pr, prUrl: PR(pr), botId: BOT, botName: 'PR 審核', sha: 'a'.repeat(40), targetSha: 'b'.repeat(40), state: 'accepted', messageId: 'msg_' + n, at: at(n), ...extra })
const reply = (n: number, id: string, minute: number) => base(n, n, { replies: [{ id, requestId: RID(n), phase: 'reviewing', at: at(minute) }] })
const completed = (n: number) => base(n, n, { replies: [{ id: 'c' + n, requestId: RID(n), phase: 'completed', at: at(n + 2), schemaVersion: 2 }], reports: [{ replyId: 'c' + n, requestId: RID(n), phase: 'completed', receivedAt: at(n + 2), review: { conclusion: 'changes_required', sourceSha: 'a'.repeat(40), targetSha: 'b'.repeat(40), reviewedAt: at(n + 2), issues: [{ severity: 'high', title: '示範問題' }], limitations: [] } }] })
const bare = ({ issueCounts, issueTotal, ...r }: any) => r
const tmp = () => mkdtempSync(join(tmpdir(), 'tfspr-rel-'))
const db = (dir: string) => join(dir, 'reviews.sqlite')
const open = (dir: string, extra: any = {}) => createSqliteHistory(dir, { file: db(dir), mode: 'blocking', retries: 0, spinMs: 1, ...extra })
const lock = (dir: string) => { const h = new (sqliteModule().DatabaseSync)(db(dir)); h.exec('BEGIN IMMEDIATE'); return { release: () => { try { h.exec('COMMIT') } catch {} h.close() } } }
const json = (dir: string, sub: string) => existsSync(join(dir, sub)) ? readdirSync(join(dir, sub)).filter(n => n.endsWith('.json')) : []
const node = () => execFileSync('C:/Windows/System32/where.exe', ['node.exe'], { encoding: 'utf8' }).split(/\r?\n/).map(s => s.trim()).find(s => s && existsSync(s))!
/** errors.jsonl holds operations and codes only: no URL, request content, Bot text or message id. */
const assertNoContent = (dir: string) => {
  const text = existsSync(join(dir, 'errors.jsonl')) ? readFileSync(join(dir, 'errors.jsonl'), 'utf8') : ''
  for (const bad of ['tfs.example.com', 'pullrequest', 'msg_', '示範', 'PR 審核']) assert.equal(text.includes(bad), false, 'errors.jsonl must not contain ' + bad)
  for (const line of text.split('\n').filter(Boolean)) assert.deepEqual(Object.keys(JSON.parse(line)).sort(), ['at', 'code', 'operation'])
}

test('worker killed while the database is locked: every event it accepted is in the outbox and is applied after the restart', async () => {
  if (process.platform !== 'win32') return
  const dir = tmp()
  try {
    open(dir).close()
    const script = join(dir, 'worker.cjs')
    writeFileSync(script, `const s=(${sqliteStoreSource()})(process.argv[2],{file:require('node:path').join(process.argv[2],'reviews.sqlite'),writer:'plugin',mode:'worker',deadlineMs:60000});const ev=JSON.parse(require('node:fs').readFileSync(process.argv[3],'utf8'));const ok=ev.map(e=>s.ingest(e,'dispatch'));console.log(JSON.stringify({ok}));setInterval(()=>{},1000)`)
    writeFileSync(join(dir, 'events.json'), JSON.stringify([base(1), reply(1, 'k1', 5), base(2), completed(3)]))
    const held = lock(dir)
    const child = spawn(node(), [script, dir, join(dir, 'events.json')], { windowsHide: true })
    const line = await new Promise<string>((resolve, reject) => { let out = ''; child.stdout.on('data', d => { out += d; if (out.includes('\n')) resolve(out) }); child.on('exit', c => reject(new Error('exited ' + c))); setTimeout(() => reject(new Error('timeout')), 30000) })
    assert.deepEqual(JSON.parse(line).ok, [true, true, true, true], 'accepted only because each event was spooled')
    // Hard kill (TerminateProcess on Windows: no exit handler, no close()).
    child.kill('SIGKILL'); await new Promise(r => child.once('exit', r))
    assert.equal(json(dir, 'outbox').length, 4, 'all four events durable before the kill')
    held.release()
    const s = open(dir)
    assert.equal(s.retry(), true)
    assert.equal(s.stats().records, 3)
    assert.equal(s.query({ requestId: RID(1) })[0].legacyReplies.some((x: any) => x.id === 'k1'), true, 'the later event of request 1 kept')
    assert.equal(s.query({ requestId: RID(3) })[0].botState, 'completed')
    assert.equal(json(dir, 'outbox').length, 0)
    s.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('outbox cannot be written: ingest answers false, the event is held and reported, applied later in order; close() reports what stays unsaved', () => {
  const dir = tmp()
  try {
    const s = open(dir)
    writeFileSync(join(dir, 'outbox'), 'not a folder') // the outbox folder cannot be created
    const held = lock(dir)
    assert.equal(s.ingest(base(1)), false, 'neither committed nor durable: never reported saved')
    assert.equal(s.ingest(reply(1, 'h1', 7)), false, 'a later event waits behind it')
    assert.equal(s.stats().unsaved, 2); assert.equal(s.diagnostics().pending, 2); assert.equal(s.diagnostics().unsaved, 2)
    assert.equal(s.diagnostics().lastError.operation, 'outbox_write')
    assert.equal(s.retry(), false, 'still locked: still held')
    held.release()
    assert.equal(s.retry(), true, 'the database is free again: applied straight from memory')
    assert.equal(s.stats().unsaved, 0)
    const r = s.query({ requestId: RID(1) })[0]
    assert.equal(r.appliedEvents.length, 2); assert.equal(r.legacyReplies.some((x: any) => x.id === 'h1'), true)
    // Locked again at close: what cannot be kept anywhere is reported (codes only), not dropped silently.
    const again = lock(dir)
    assert.equal(s.ingest(base(2)), false)
    s.close(); again.release()
    assert.match(readFileSync(join(dir, 'errors.jsonl'), 'utf8'), /"operation":"unsaved_on_close","code":"unsaved_1"/)
    assertNoContent(dir)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('conflicts cannot be written: the conflicting event stays in the outbox, is never reported isolated, other events still go through', () => {
  const dir = tmp()
  try {
    const s = open(dir)
    s.ingest(base(1))
    writeFileSync(join(dir, 'conflicts'), 'not a folder')
    assert.equal(s.ingest(base(1, 77)), true, 'kept durably (in the outbox), although not isolated')
    assert.equal(json(dir, 'outbox').length, 1); assert.equal(s.stats().conflicts, 0)
    assert.equal(s.diagnostics().stats.isolateFailed, 1); assert.equal(s.diagnostics().lastError.operation, 'isolate_conflict')
    assert.equal(s.retry(), false, 'the outbox file is not removed while conflicts/ cannot be written')
    assert.equal(json(dir, 'outbox').length, 1)
    // Another request is not held up by it.
    s.ingest(base(2)); s.retry()
    assert.equal(s.query({ requestId: RID(2) }).length, 1)
    assert.equal(s.query({ requestId: RID(1) })[0].prId, 1, 'the row of request 1 never changed')
    rmSync(join(dir, 'conflicts'))
    assert.equal(s.retry(), true)
    assert.equal(json(dir, 'outbox').length, 0); assert.equal(json(dir, 'conflicts').length, 1)
    assert.equal(JSON.parse(readFileSync(join(dir, 'conflicts', json(dir, 'conflicts')[0]), 'utf8')).isolated, 'identity_conflict')
    // An outbox file that is not a valid event is moved aside, never deleted, and does not block the rest.
    mkdirSync(join(dir, 'outbox'), { recursive: true }); writeFileSync(join(dir, 'outbox', '0000000000001-' + 'f'.repeat(64) + '.json'), '{"event":{"id":"x"}}')
    assert.equal(s.retry(), true)
    assert.equal(s.stats().outboxSetAside, 1); assert.equal(readdirSync(join(dir, 'quarantine')).some(n => n.startsWith('outbox-')), true)
    s.close()
    assertNoContent(dir)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('pending events retried many times, spooled twice, replayed by two writers: each event applied once, order kept', () => {
  const dir = tmp()
  try {
    const s = open(dir), other = open(dir, { writer: 'relay' })
    writeFileSync(join(dir, 'outbox'), 'x')
    const held = lock(dir)
    assert.equal(s.ingest(base(4)), false)
    for (let i = 0; i < 5; i++) assert.equal(s.retry(), false)
    rmSync(join(dir, 'outbox'))
    assert.equal(s.retry(), false, 'still locked: moved from memory into the outbox')
    assert.equal(s.stats().unsaved, 0); assert.equal(json(dir, 'outbox').length, 1)
    assert.equal(s.ingest(reply(4, 'r4', 9)), true); assert.equal(s.ingest(reply(4, 'r4', 9)), true, 'the same event again')
    const first = json(dir, 'outbox')[0]; writeFileSync(join(dir, 'outbox', '9' + first.slice(1)), readFileSync(join(dir, 'outbox', first)))
    assert.deepEqual(json(dir, 'outbox').slice(0, 3), [...json(dir, 'outbox')].sort().slice(0, 3), 'file names keep write order')
    held.release()
    assert.equal(other.retry(), true); assert.equal(s.retry(), true)
    const r = s.query({ requestId: RID(4) })
    assert.equal(r.length, 1); assert.equal(r[0].appliedEvents.length, 2, 'two distinct events, each once')
    assert.equal(s.db.prepare('SELECT count(*) AS n FROM reviews').get().n, 1)
    s.close(); other.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('damaged SQLite row: complete rebuild only when the migrated version is what the old files hold; otherwise partial, and nothing recoverable is lost', () => {
  const dir = tmp()
  try {
    // Requests 1–3 come from v0.6.0 (records and journal stay next to the database after the migration).
    const legacy = createReviewHistory(dir)
    for (const n of [1, 2, 3]) { legacy.ingest(base(n)); legacy.ingest(completed(n)) }
    const mig = open(dir, { writer: 'migration' }); mig.importRecords(legacy.query({}).map(bare)); mig.close()
    const s = open(dir)
    s.ingest(reply(2, 'after-migration', 30))  // request 2 changed after the migration: the old files miss this
    s.ingest(base(4))                           // request 4 never existed in v0.6.0
    const damage = (n: number) => s.db.prepare("UPDATE reviews SET body = x'00112233' WHERE request_id = ?").run(RID(n))
    for (const n of [1, 2, 4]) damage(n)
    // 1: complete (the migrated version, untouched since).
    s.ingest(reply(1, 'late1', 40))
    let r = s.query({ requestId: RID(1) })[0]
    assert.equal(r.botState, 'completed'); assert.equal(r.legacyReplies.some((x: any) => x.id === 'late1'), true)
    // 2: partial (its post-migration event is not in the old files) — the old data and the new event are both kept,
    // the damaged bytes are in quarantine/.
    s.ingest(reply(2, 'late2', 41))
    r = s.query({ requestId: RID(2) })[0]
    assert.equal(r.botState, 'completed', 'what the old files hold came back'); assert.equal(r.legacyReplies.some((x: any) => x.id === 'late2'), true)
    // 4: no source at all — partial, from 'none'.
    s.ingest(reply(4, 'late4', 42))
    const q = readdirSync(join(dir, 'quarantine')).sort()
    const info = (n: number) => JSON.parse(readFileSync(join(dir, 'quarantine', q.find(f => f.startsWith(RID(n)))!), 'utf8'))
    assert.equal(info(1).recovery, 'complete'); assert.equal(info(1).recoveredFrom, 'record')
    assert.equal(info(2).recovery, 'partial'); assert.equal(info(4).recovery, 'partial'); assert.equal(info(4).recoveredFrom, 'none')
    assert.equal(info(2).body, Buffer.from([0, 0x11, 0x22, 0x33]).toString('base64'), 'the damaged bytes are kept')
    const st = s.stats()
    assert.equal(st.recoveredComplete, 1); assert.equal(st.recoveredPartial, 2); assert.equal(st.quarantined, 3)
    // 3: record file gone but its journal holds every event: still complete (journal events merged).
    rmSync(join(dir, 'records', RID(3) + '.json')); damage(3)
    s.ingest(reply(3, 'late3', 43))
    assert.equal(JSON.parse(readFileSync(join(dir, 'quarantine', readdirSync(join(dir, 'quarantine')).find(f => f.startsWith(RID(3)))!), 'utf8')).recovery, 'complete')
    // quarantine/ cannot be written: the damaged row is not replaced, the event waits in the outbox.
    damage(1); rmSync(join(dir, 'quarantine'), { recursive: true, force: true }); writeFileSync(join(dir, 'quarantine'), 'x')
    const before = s.db.prepare('SELECT body FROM reviews WHERE request_id = ?').get(RID(1)).body
    assert.equal(s.ingest(reply(1, 'late1b', 44)), true)
    assert.deepEqual(Buffer.from(s.db.prepare('SELECT body FROM reviews WHERE request_id = ?').get(RID(1)).body), Buffer.from(before), 'never overwritten without its copy')
    assert.equal(json(dir, 'outbox').length, 1)
    s.close()
    assertNoContent(dir)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('migration with unreadable v0.6.0 records stops before switching and says how many and why; converting the rest needs the person to confirm', async () => {
  const tmpRoot = tmp(), env = { LOCALAPPDATA: join(tmpRoot, 'Local') }, app = join(tmpRoot, 'Local', 'Orca-TFSPR')
  const storage = new Map<string, any>()
  try {
    mkdirSync(app, { recursive: true })
    writeFileSync(join(app, 'manifest.json'), JSON.stringify({ format: 'orca-tfs-pr-browser', schemaVersion: 1, storageId: G(42), createdAt: '2026-12-01T00:00:00.000Z', createdBy: { plugin: 'tfs-pr-browser', version: '0.6.0' }, directories: { settings: 'settings', reviewHistory: 'pr-logs', bots: 'bots', cache: 'cache', runtime: 'runtime', backups: 'backups', logs: 'logs' }, compression: { reviewHistory: { enabled: false, algorithm: 'none' } } }))
    const legacy = createReviewHistory(join(app, 'pr-logs'))
    for (let n = 1; n <= 6; n++) legacy.ingest(completed(n))
    // Requests 2 and 5: damaged record files and no journal left (v0.6.0 cannot read them either).
    for (const n of [2, 5]) { writeFileSync(join(app, 'pr-logs', 'records', RID(n) + '.json'), '{ damaged'); rmSync(join(app, 'pr-logs', 'journal', RID(n)), { recursive: true, force: true }) }
    const damaged = readFileSync(join(app, 'pr-logs', 'records', RID(2) + '.json'), 'utf8'), manifest = readFileSync(join(app, 'manifest.json'), 'utf8')
    const dc = new DataCenter({ env, version: '0.6.2', storage: { get: async k => storage.get(k) ?? null, set: async (k, v) => { storage.set(k, v) } } }); await dc.init()
    const d = createDispatcher({ dir: join(app, 'relay-v5'), legacyDir: join(app, 'relay-v3'), historyTarget: () => dc.historyTarget() })
    const host: HistoryHost = { dataCenter: dc, blocker: () => '', closeHistory: () => d.closeHistory(), version: '0.6.2' }
    const r = await migrateHistory(host)
    assert.equal(r.ok, false); if (!r.ok) { assert.equal(r.code, 'unreadable'); assert.match(r.message, /2 筆/) }
    assert.equal(migration.state, 'confirm'); assert.deepEqual(migration.unreadable!.map(u => u.requestId).sort(), [RID(2), RID(5)].sort())
    assert.equal(readFileSync(join(app, 'manifest.json'), 'utf8'), manifest, 'not switched'); assert.equal(dc.engine, 'json')
    assert.equal(existsSync(join(app, 'pr-logs', 'reviews.sqlite')) || existsSync(join(app, 'pr-logs', 'reviews.sqlite.migrating')), false)
    // The person confirms: the readable four are converted, the damaged files stay exactly as they were.
    const ok = await migrateHistory(host, { acceptUnreadable: true })
    assert.equal(ok.ok, true, JSON.stringify(ok)); if (!ok.ok || !ok.report) return
    assert.equal(ok.report.records, 4); assert.equal(ok.report.unreadable.length, 2)
    assert.equal(migration.state, 'done'); assert.equal(migration.unreadable, undefined)
    assert.equal(readManifest(app).state === 'ok' && (readManifest(app) as any).manifest.schemaVersion, 2)
    assert.equal(readFileSync(join(app, 'pr-logs', 'records', RID(2) + '.json'), 'utf8'), damaged, 'original kept')
    assert.equal(d.history!.query({}).length, 4)
    d.closeHistory()
  } finally { rmSync(tmpRoot, { recursive: true, force: true }) }
})

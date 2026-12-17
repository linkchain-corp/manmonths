import * as filesystem from 'node:fs'
import * as paths from 'node:path'
import * as cryptography from 'node:crypto'
import * as compression from 'node:zlib'
import { reviewModel } from './review-history'

/**
 * v0.6.1 review history in one SQLite file (Node's built-in node:sqlite), from the stage-2A storage report:
 *
 * - One row per review request (request_id UNIQUE). The body is the same merged record as v0.6.0 (snapshot/merge,
 *   appliedEvents, identity rules unchanged), minified JSON, compressed per row when that pays (gzip-6 at 1 KB and up,
 *   kept only when it saves at least 10 %). Every row records its codec, raw size and CRC-32.
 * - Structured columns (PR URL, PR key, Bot, SHAs, times, state, verdict, counts) answer list, stamp and statistics
 *   queries without decoding a body; a full record is decoded only when it is read.
 * - WAL, synchronous=FULL, one BEGIN IMMEDIATE transaction per event (read the row, merge, write back): a later event
 *   of the same request is merged, never ignored. The transaction replaces v0.6.0's writer.lock, pending/ and journal/.
 * - busy_timeout 0: a lock is retried with a short spin and backoff (SQLite's own handler sleeps ≥ 15.6 ms per step
 *   on Windows and blocks the worker's event loop). A write that still cannot commit goes to a durable outbox, applied
 *   by the next writer (idempotent: the event ID is in appliedEvents); normal writes never use the outbox.
 *
 * v0.9.0 adds table `review_chats` (PR + Bot ↔ review chat, chat-reuse.ts) without changing PRAGMA user_version: it is
 * created with IF NOT EXISTS whenever a writer opens the file, so a database of v0.6.1–v0.8.7 gains it on open, and
 * v0.8.7 (which knows nothing of it) still opens a v0.9.0 database (downgrade keeps the review history). `meta` records
 * `chatsSchema`.
 *
 * The worker, the relay and the migration share this code. sqliteHistoryStore and codecKit are serialized into
 * relay.cjs with Function.prototype.toString(): keep them self-contained (no outer names, built-ins via deps).
 */
export const DB_FILE = 'reviews.sqlite'
/** Database schema version (PRAGMA user_version), independent of the data center manifest's schemaVersion. */
export const DB_SCHEMA = 1
export const APPLICATION_ID = 0x54465350 // 'TFSP'
/** Stored codec IDs: never renumber. Written: none and gzip only. Read: all four (zstd where the runtime has it). */
export const CODEC_IDS = { none: 0, gzip: 1, brotli: 2, zstd: 3 } as const
/**
 * Largest record ever decoded or written. A record holds at most 10 structured results (relay MAX_REPORTS), each from
 * one status line of ≤ 64 K characters (≤ 192 KB as UTF-8), plus reply metadata: about 2 MB at the very most.
 */
export const MAX_RAW_BYTES = 4 * 1024 * 1024

/** Per-row compression. Self-contained (serialized into the relay). */
export function codecKit(zlib: any) {
  const ID: any = { none: 0, gzip: 1, brotli: 2, zstd: 3 }, NAME: any = { 0: 'none', 1: 'gzip', 2: 'brotli', 3: 'zstd' }
  const MAX = 4 * 1024 * 1024
  const zstd = typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function'
  const fail = (code: string) => Object.assign(new Error(code), { code })
  const crcOf = (buf: any) => typeof zlib.crc32 === 'function' ? zlib.crc32(buf) >>> 0 : null
  /** `write`: 'gzip' (adaptive: raw below 1 KB or when saving < 10 %) or 'none'. */
  const encode = (raw: any, write = 'gzip') => {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8')
    if (buf.length > MAX) throw fail('too_large')
    const plain = { codec: ID.none, data: buf, rawSize: buf.length, crc: crcOf(buf) }
    if (write !== 'gzip' || buf.length < 1024) return plain
    const data = zlib.gzipSync(buf, { level: 6 })
    return data.length > buf.length * 0.9 ? plain : { codec: ID.gzip, data, rawSize: buf.length, crc: plain.crc }
  }
  /** Decodes one stored body; checks the declared size bound, the exact raw size and the CRC. Throws a coded error. */
  const decode = (codec: number, data: any, rawSize: number, crc: number | null, max = MAX) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
    if (!Number.isSafeInteger(rawSize) || rawSize < 0 || rawSize > max) throw fail('too_large')
    let out: any
    if (codec === ID.none) out = buf
    else {
      const fn = codec === ID.gzip ? zlib.gunzipSync : codec === ID.brotli ? zlib.brotliDecompressSync : codec === ID.zstd ? (zstd ? zlib.zstdDecompressSync : null) : undefined
      if (fn === undefined) throw fail('unknown_codec')
      if (fn === null) throw fail('codec_unavailable')
      // Bounded by the declared size (+1, so an overrun is detected instead of silently cut): a decompression bomb stops here.
      try { out = fn(buf, { maxOutputLength: Math.min(max, rawSize) + 1 }) } catch (e: any) { throw fail(e?.code === 'ERR_BUFFER_TOO_LARGE' || /larger than|maxOutputLength|too large/i.test(String(e?.message)) ? 'too_large' : 'corrupt_data') }
    }
    if (out.length !== rawSize) throw fail('size_mismatch')
    const c = crcOf(out)
    if (crc !== null && crc !== undefined && c !== null && c !== (crc >>> 0)) throw fail('checksum_mismatch')
    return out
  }
  return { ID, NAME, MAX, zstd, encode, decode, crcOf }
}

/**
 * The SQLite review history of one data center. `root`: the history directory (outbox/, conflicts/, quarantine/ and
 * errors.jsonl live there, next to the v0.6.0 JSON files a migration leaves in place); `options.file`: the database.
 * options.mode 'worker': a locked write spins ≤ 5 ms, then retries on timers (≤ 15 s) without blocking, then outbox.
 * options.mode 'blocking' (relay, tools): spins ≤ 25 ms, then sleeps with backoff (≈ 2.5 s), then outbox.
 */
export function sqliteHistoryStore(root: string, options: any, deps: any) {
  const { fs, path, crypto, sqlite, model: m, codec } = deps
  const o = options || {}
  const file = o.file || path.join(root, 'reviews.sqlite'), writer = String(o.writer || 'plugin').slice(0, 40), write = o.codec === 'none' ? 'none' : 'gzip'
  const worker = o.mode === 'worker', spinMs = o.spinMs ?? (worker ? 5 : 25), retries = o.retries ?? 6, deadlineMs = o.deadlineMs ?? 15000
  const SCHEMA = 1, APP = 0x54465350
  const p = (...v: string[]) => path.join(root, ...v)
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())
  let lastError: any = null, corrupt = 0
  const error = (operation: string, e: any) => {
    // Never log input, raw Bot text, URLs or exception messages (which may carry credentials).
    lastError = { at: new Date().toISOString(), operation, code: String(e?.code || 'history_error').slice(0, 40) }
    console.error('[TFSPR review-history] ' + JSON.stringify(lastError))
    try { fs.mkdirSync(root, { recursive: true }); fs.appendFileSync(p('errors.jsonl'), JSON.stringify(lastError) + '\n') } catch {}
  }
  const fail = (code: string) => Object.assign(new Error(code), { code })
  const isBusy = (e: any) => e?.errcode === 5 || e?.errcode === 6 || e?.code === 'busy' || /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(String(e?.errstr || e?.message || ''))
  const atomic = (target: string, value: any) => {
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const tmp = target + '.' + crypto.randomUUID() + '.tmp'
    try {
      const fd = fs.openSync(tmp, 'wx')
      try { fs.writeFileSync(fd, typeof value === 'string' ? value : JSON.stringify(value)); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      fs.renameSync(tmp, target)
    } finally { try { fs.rmSync(tmp, { force: true }) } catch {} }
  }

  // ---- Open: identity and schema checks first (read only), then the schema under the write lock --------------------
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (o.mustExist && !fs.existsSync(file)) throw fail('database_missing')
  const db = new sqlite.DatabaseSync(file, { timeout: 5000 })
  const pragma = (name: string) => { const row = db.prepare('PRAGMA ' + name).get(); return row ? Object.values(row)[0] as any : null }
  try {
    if (String(pragma('journal_mode = WAL')).toLowerCase() !== 'wal') throw fail('wal_unavailable')
    db.exec('PRAGMA synchronous = FULL')
    // The WAL file is cut back to this size after a checkpoint (otherwise it keeps its largest size).
    db.exec('PRAGMA journal_size_limit = ' + ((o.walLimit ?? 16 * 1024 * 1024) | 0))
    const identity = () => {
      const app = Number(pragma('application_id')), version = Number(pragma('user_version'))
      if (app !== 0 && app !== APP) throw fail('foreign_database')
      if (version > SCHEMA) throw fail('newer_schema')
      return { app, version }
    }
    if (identity().version < SCHEMA) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const now = identity()
        if (now.version < SCHEMA) {
          db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY, request_id TEXT NOT NULL, pr_url TEXT, pr_key TEXT, bot_id TEXT,
  source_sha TEXT, target_sha TEXT, sent_at INTEGER, completed_at INTEGER, updated_at INTEGER,
  bot_state TEXT, verdict TEXT, issue_total INTEGER, critical INTEGER, high INTEGER, medium INTEGER, low INTEGER,
  record_schema INTEGER NOT NULL, codec INTEGER NOT NULL, raw_size INTEGER NOT NULL, raw_crc32 INTEGER, body BLOB NOT NULL,
  written_by TEXT, written_at INTEGER NOT NULL) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS reviews_request ON reviews(request_id);
CREATE INDEX IF NOT EXISTS reviews_url_time ON reviews(pr_url, sent_at DESC) WHERE pr_url IS NOT NULL;
CREATE INDEX IF NOT EXISTS reviews_key_time ON reviews(pr_key, sent_at DESC) WHERE pr_key IS NOT NULL;`)
          if (now.app === 0) db.exec('PRAGMA application_id = ' + APP)
          db.exec('PRAGMA user_version = ' + SCHEMA)
          db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run('createdAt', new Date().toISOString())
        }
        db.exec('COMMIT')
      } catch (e) { try { db.exec('ROLLBACK') } catch {} throw e }
    }
    // v0.9.0: the chat bindings (independent of user_version; see the header). Read-only opens never get here.
    // Checked with a read first: an existing table needs no write lock (many writers open the file at once).
    const hasChats = () => !!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'review_chats'").get()
    if (!hasChats()) {
      db.exec('BEGIN IMMEDIATE')
      try {
        if (!hasChats()) {
          db.exec(`CREATE TABLE IF NOT EXISTS review_chats (
  binding_key TEXT PRIMARY KEY, collection TEXT NOT NULL, project_id TEXT NOT NULL, repository_id TEXT NOT NULL, pr_id INTEGER NOT NULL, bot_id TEXT NOT NULL,
  chat_id TEXT NOT NULL, agent TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL, mode TEXT NOT NULL, scope_type TEXT NOT NULL, scope_label TEXT NOT NULL,
  skill TEXT NOT NULL, soul_hash TEXT NOT NULL, reuse_count INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  created_request_id TEXT NOT NULL, last_request_id TEXT NOT NULL, previous_chat_id TEXT, replaced_reason TEXT,
  resolved_request_id TEXT, resolved_conflicts INTEGER) STRICT;
CREATE INDEX IF NOT EXISTS review_chats_chat ON review_chats(chat_id);`)
          db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run('chatsSchema', '1')
        }
        db.exec('COMMIT')
      } catch (e) { try { db.exec('ROLLBACK') } catch {} throw e }
    }
    // v0.9.1: one nullable column (the Model / Effort setting a person confirmed continuing a chat with). Added in place:
    // v0.9.0 names its columns on insert and reads with SELECT *, so it keeps working on this file (downgrade safe).
    const hasAck = () => (db.prepare('PRAGMA table_info(review_chats)').all() as any[]).some(c => c.name === 'compat_ack')
    if (!hasAck()) {
      db.exec('BEGIN IMMEDIATE')
      try {
        if (!hasAck()) { db.exec('ALTER TABLE review_chats ADD COLUMN compat_ack TEXT'); db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('chatsSchema', '2') }
        db.exec('COMMIT')
      } catch (e) { try { db.exec('ROLLBACK') } catch {} throw e }
    }
    // v0.10.0: the PR approval operations (approval-service.ts), the same way as review_chats: created with IF NOT EXISTS,
    // user_version unchanged, so v0.9.x still opens the file (it never reads this table). One row per approval write the
    // person confirmed; the partial unique index allows one write in progress per PR across every process.
    const hasApprovals = () => !!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'pr_approvals'").get()
    if (!hasApprovals()) {
      db.exec('BEGIN IMMEDIATE')
      try {
        if (!hasApprovals()) {
          db.exec(`CREATE TABLE IF NOT EXISTS pr_approvals (
  operation_id TEXT PRIMARY KEY, collection TEXT NOT NULL, project_id TEXT NOT NULL, repository_id TEXT NOT NULL, pr_id INTEGER NOT NULL, pr_key TEXT NOT NULL,
  reviewer_id TEXT NOT NULL, reviewer_name TEXT NOT NULL, was_reviewer INTEGER NOT NULL, vote_before INTEGER,
  basis_request_ids TEXT NOT NULL, source_sha TEXT NOT NULL, target_sha TEXT NOT NULL,
  open_threads INTEGER NOT NULL, negative_votes INTEGER NOT NULL, acknowledged TEXT NOT NULL,
  state TEXT NOT NULL, vote_after INTEGER, reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT) STRICT;
CREATE INDEX IF NOT EXISTS pr_approvals_pr ON pr_approvals(pr_key, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS pr_approvals_writing ON pr_approvals(pr_key) WHERE state = 'writing';`)
          db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run('approvalsSchema', '1')
        }
        db.exec('COMMIT')
      } catch (e) { try { db.exec('ROLLBACK') } catch {} throw e }
    }
    db.exec('PRAGMA busy_timeout = 0')
  } catch (e) { try { db.close() } catch {} throw e }

  const CHAT_COLS = ['binding_key', 'collection', 'project_id', 'repository_id', 'pr_id', 'bot_id', 'chat_id', 'agent', 'model', 'effort', 'mode', 'scope_type', 'scope_label', 'skill', 'soul_hash', 'reuse_count', 'created_at', 'updated_at', 'created_request_id', 'last_request_id', 'previous_chat_id', 'replaced_reason', 'resolved_request_id', 'resolved_conflicts', 'compat_ack']
  const COLS = ['request_id', 'pr_url', 'pr_key', 'bot_id', 'source_sha', 'target_sha', 'sent_at', 'completed_at', 'updated_at', 'bot_state', 'verdict', 'issue_total', 'critical', 'high', 'medium', 'low', 'record_schema', 'codec', 'raw_size', 'raw_crc32', 'body', 'written_by', 'written_at']
  const BODY = 'request_id, codec, raw_size, raw_crc32, body'
  const q = {
    row: db.prepare('SELECT ' + BODY + ' FROM reviews WHERE request_id = ?'),
    rowFull: db.prepare('SELECT ' + BODY + ', written_by, updated_at FROM reviews WHERE request_id = ?'),
    put: db.prepare('INSERT INTO reviews (' + COLS.join(',') + ') VALUES (' + COLS.map(c => ':' + c).join(',') + ') ON CONFLICT(request_id) DO UPDATE SET ' + COLS.filter(c => c !== 'request_id').map(c => c + '=excluded.' + c).join(',')),
    byUrl: db.prepare('SELECT ' + BODY + ' FROM reviews WHERE pr_url = ?'),
    byKey: db.prepare('SELECT ' + BODY + ' FROM reviews WHERE pr_key = ?'),
    all: db.prepare('SELECT ' + BODY + ' FROM reviews ORDER BY request_id'),
    ids: db.prepare('SELECT request_id FROM reviews ORDER BY request_id'),
    stampUrl: db.prepare('SELECT request_id, raw_size, raw_crc32, written_at FROM reviews WHERE pr_url = ? ORDER BY request_id'),
    stampKey: db.prepare('SELECT request_id, raw_size, raw_crc32, written_at FROM reviews WHERE pr_key = ? ORDER BY request_id'),
    totals: db.prepare('SELECT count(*) AS records, coalesce(sum(raw_size), 0) AS raw, coalesce(sum(length(body)), 0) AS stored, coalesce(sum(codec = 1), 0) AS gzip, coalesce(sum(codec = 0), 0) AS plain FROM reviews'),
    chatGet: db.prepare('SELECT * FROM review_chats WHERE binding_key = ?'),
    chatPut: db.prepare('INSERT INTO review_chats (' + CHAT_COLS.join(',') + ') VALUES (' + CHAT_COLS.map(c => ':' + c).join(',') + ') ON CONFLICT(binding_key) DO UPDATE SET ' + CHAT_COLS.filter(c => c !== 'binding_key').map(c => c + '=excluded.' + c).join(',')),
    chatList: db.prepare('SELECT * FROM review_chats ORDER BY updated_at DESC LIMIT ?'),
  }

  /** The record of a stored row: decoded, size and CRC checked, shape checked. Throws a coded error when damaged. */
  const decodeRow = (row: any) => {
    let r: any
    try { r = JSON.parse(codec.decode(Number(row.codec), row.body, Number(row.raw_size), row.raw_crc32 === null ? null : Number(row.raw_crc32)).toString('utf8')) }
    catch (e: any) { throw fail(e?.code && e.code !== 'ERR_INVALID_ARG_TYPE' ? e.code : 'corrupt_data') }
    if (!m.valid(r, row.request_id)) throw fail('invalid_record')
    return r
  }
  const time = (v: any) => { const t = Date.parse(v); return Number.isFinite(t) ? t : null }
  const rowOf = (r: any) => {
    const enc = codec.encode(Buffer.from(JSON.stringify(r), 'utf8'), write), c = m.withCounts(r), n = (v: any) => Number.isInteger(v) ? v : null
    return {
      request_id: r.requestId, pr_url: r.prUrl || null, pr_key: r.prKey || null, bot_id: r.botId || null,
      source_sha: r.reviewedSourceSha || r.sentSourceSha || null, target_sha: r.reviewedTargetSha || r.sentTargetSha || null,
      sent_at: time(r.sentAt), completed_at: time(r.completedAt || r.resultReceivedAt), updated_at: time(r.updatedAt),
      bot_state: r.botState || null, verdict: r.verdict || null, issue_total: n(c.issueTotal),
      critical: n(c.issueCounts?.critical), high: n(c.issueCounts?.high), medium: n(c.issueCounts?.medium), low: n(c.issueCounts?.low),
      record_schema: Number.isInteger(r.schemaVersion) ? r.schemaVersion : 1, codec: enc.codec, raw_size: enc.rawSize, raw_crc32: enc.crc, body: enc.data,
      written_by: writer, written_at: Date.now(),
    }
  }

  /**
   * A damaged row (bad bytes, size, CRC or shape) is copied to quarantine/ first (never lost; if that copy fails the
   * transaction is rolled back and the row stays as it is), then rebuilt from what this directory still holds: the
   * v0.6.0 record and its journal events (migrated data). The rebuild is 'complete' only when the row was last written by
   * the migration and the rebuilt record is that same version; otherwise 'partial' (the quarantine file name says
   * which, the data storage status counts them). Relay files of a request whose record lacks their data are kept by
   * coverage(), so the next migrateRelay() fills that part in again.
   */
  const quarantine = (row: any, why: string, recovery: 'complete' | 'partial', from: string) => {
    atomic(p('quarantine', row.request_id + '-' + Date.now() + '-' + recovery + '.json'), { format: 'orca-tfs-pr-browser.quarantine', schemaVersion: 1, reason: why, recovery, recoveredFrom: from, requestId: row.request_id, codec: row.codec, rawSize: row.raw_size, crc32: row.raw_crc32, writtenBy: row.written_by ?? null, updatedAt: row.updated_at ?? null, body: Buffer.from(row.body).toString('base64'), at: new Date().toISOString() })
    corrupt++
    error('corrupt_record', { code: why + ':' + recovery })
  }
  const legacyRecovery = (id: string): { record: any; from: string } | null => {
    const saved = m.read(p('records', id + '.json'))
    const events = m.names(p('journal', id)).filter((n: string) => n.endsWith('.json')).map((n: string) => m.read(p('journal', id, n))).filter((e: any) => e?.snapshot?.requestId === id)
      .sort((a: any, b: any) => Number.isInteger(a.sequence) && Number.isInteger(b.sequence) ? a.sequence - b.sequence : String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)))
    const hasRecord = m.valid(saved, id)
    if (!hasRecord && !events.length) return null
    // The record plus every journal event it does not include yet (merge is idempotent per event id).
    let r = hasRecord ? JSON.parse(JSON.stringify(saved)) : m.empty(id), used = 0
    for (const e of events) if (!r.appliedEvents.includes(e.id)) try { r = m.merge(r, e); used++ } catch {}
    return { record: r, from: hasRecord ? (used ? 'record+journal' : 'record') : 'journal' }
  }
  const recover = (row: any, why: string) => {
    const rec = legacyRecovery(row.request_id)
    const rowUpdated = row.updated_at === null || row.updated_at === undefined ? null : Number(row.updated_at)
    const complete = !!rec && row.written_by === 'migration' && time(rec.record.updatedAt) === rowUpdated
    quarantine(row, why, complete ? 'complete' : 'partial', rec ? rec.from : 'none')
    return rec ? rec.record : m.empty(row.request_id)
  }

  /** One attempt (throws on a lock). Reads the row, merges the event unless already applied, writes it back. */
  const applyOnce = (e: any): 'written' | 'duplicate' => {
    const id = e.snapshot.requestId
    db.exec('BEGIN IMMEDIATE')
    try {
      const row = q.rowFull.get(id)
      let r: any = null
      if (row) try { r = decodeRow(row) } catch (x: any) { r = recover(row, x.code) }
      else r = m.empty(id)
      if (r.appliedEvents.includes(e.id)) { db.exec('COMMIT'); return 'duplicate' }
      m.merge(r, e)
      q.put.run(rowOf(r))
      db.exec('COMMIT')
      return 'written'
    } catch (x) { try { db.exec('ROLLBACK') } catch {} throw x }
  }
  /** Retries a lock with short busy-waits (≤ spinMs); blocking mode then sleeps with backoff. Throws { code: 'busy' }. */
  const sleepSync = (ms: number) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { const end = Date.now() + ms; while (Date.now() < end) {} } }
  const locked = <T>(fn: () => T, spin = spinMs, sleeps = worker ? 0 : retries): T => {
    const spinEnd = now() + spin
    let slept = 0
    for (;;) {
      try { return fn() } catch (e) {
        if (!isBusy(e)) throw e
        stats.retries++
        if (now() < spinEnd) { const end = now() + 0.05 + Math.random() * 0.25; while (now() < end) {} continue }
        if (slept >= sleeps) throw fail('busy')
        slept++
        sleepSync(Math.min(1000, 25 * 2 ** slept) + Math.floor(Math.random() * 25))
      }
    }
  }
  const stats = { written: 0, duplicates: 0, retries: 0, spooled: 0, outboxApplied: 0, unsaved: 0, isolated: 0, isolateFailed: 0 }

  // ---- Outbox: a write that could not commit, kept durably until a later writer commits it ----------------------
  // An event leaves the writer's hands only once it is committed or its outbox file is written (fsync + rename). If
  // even the outbox cannot be written it is held in memory, retried, counted as unsaved, and ingest() answers false so
  // the caller keeps its own source (relay files, dispatch ledger).
  const outboxDir = p('outbox')
  const outboxFiles = (): string[] => { try { return fs.readdirSync(outboxDir).filter((n: string) => /^\d{13}-[a-f0-9]{64}\.json$/.test(n)).sort() } catch { return [] } }
  let lastSpool = 0
  const spool = (e: any): boolean => {
    try {
      // Names sort in write order (a later event of a request after an earlier one), also within one millisecond.
      lastSpool = Math.max(Date.now(), lastSpool + 1)
      atomic(path.join(outboxDir, String(lastSpool).padStart(13, '0') + '-' + e.id + '.json'), { format: 'orca-tfs-pr-browser.history-outbox', schemaVersion: 1, writer, event: e })
      stats.spooled++
      return true
    } catch (x: any) { error('outbox_write', x); return false }
  }
  const held = new Map<string, any>()
  /** Durable in the outbox, or held in memory (reported) when not even that works. */
  const keep = (e: any): boolean => { if (spool(e)) { held.delete(e.id); return true } if (!held.has(e.id)) stats.unsaved++; held.set(e.id, e); return false }
  /** An event that can never be applied, saved in conflicts/; true only once that file is written. */
  const isolate = (e: any, why: string): boolean => { try { atomic(p('conflicts', e.id + '.json'), { ...e, isolated: why }); stats.isolated++; return true } catch (x: any) { error('isolate_conflict', x); stats.isolateFailed++; return false } }
  /** An outbox file that is not a valid event is moved aside (never deleted) so it does not hold up the others. */
  const setAside = (f: string, n: string) => { try { fs.mkdirSync(p('quarantine'), { recursive: true }); fs.renameSync(f, p('quarantine', 'outbox-' + n)) } catch (x: any) { error('outbox_set_aside', x) } }
  /** Applies spooled events in order; a file is removed only after its event committed, was already applied, or was isolated. */
  let draining = false
  const drainOutbox = () => {
    if (draining) return { applied: 0, left: outboxFiles().length + held.size }
    draining = true
    let applied = 0, stuck = false
    try {
      for (const n of outboxFiles()) {
        const f = path.join(outboxDir, n), job = m.read(f), e = job?.event
        if (!e || !m.UUID.test(String(e.snapshot?.requestId)) || m.hash(e.snapshot) !== e.id) { error('outbox_invalid', { code: 'invalid_event' }); setAside(f, n); continue }
        try { locked(() => applyOnce(e)); fs.rmSync(f, { force: true }); applied++; stats.outboxApplied++ }
        catch (x: any) {
          if (x?.code === 'identity_conflict' || x?.code === 'too_large') { error('apply', x); if (isolate(e, x.code)) fs.rmSync(f, { force: true }); continue }
          stuck = true
          if (!isBusy(x)) error('outbox_apply', x)
          break // Locked or failing: the next attempt starts here again.
        }
      }
      // Held events (the outbox could not be written), after the outbox files: straight into the database, or into
      // the outbox when it is still locked.
      if (!stuck) for (const [id, e] of [...held]) {
        try { const r = locked(() => applyOnce(e)); held.delete(id); applied++; if (r === 'written') stats.written++; else stats.duplicates++ }
        catch (x: any) {
          if (x?.code === 'identity_conflict' || x?.code === 'too_large') { error('apply', x); if (isolate(e, x.code)) held.delete(id); continue }
          if (!isBusy(x)) error('held_apply', x)
          if (spool(e)) held.delete(id)
          break
        }
      }
    } finally { draining = false }
    return { applied, left: outboxFiles().length + held.size }
  }

  // ---- Worker mode: a locked write is spooled first, then drained on timers (never blocking the event loop) ---------
  let timer: any = null, drainUntil = 0, drainAttempt = 0
  const scheduleDrain = () => {
    if (closed || timer) return
    if (!drainAttempt) drainUntil = Date.now() + deadlineMs
    timer = setTimeout(() => {
      timer = null
      let left = 0
      try { left = drainOutbox().left } catch (x: any) { error('outbox_drain', x); left = 1 }
      if (!left) { drainAttempt = 0; return }
      drainAttempt++
      // Past the deadline the files simply wait for the next write, query or retry().
      if (Date.now() < drainUntil) scheduleDrain(); else drainAttempt = 0
    }, Math.min(100, 2 ** Math.min(drainAttempt, 7)) + Math.random() * 5)
    timer.unref?.()
  }

  /**
   * Records one event. True once the event is committed, or durably in the outbox (a later write, query, retry() or,
   * in the worker, a timer commits it). False when it could be saved nowhere: it is then held in memory, retried and
   * reported (stats().unsaved), and the caller keeps its own source (relay files, the dispatch ledger).
   */
  const ingest = (input: any, source = 'dispatch') => {
    let e: any
    try { e = m.eventOf(input, source) } catch (x: any) { error('enqueue', x); return false }
    if (outboxFiles().length || held.size) drainOutbox()
    // Later events of a request wait behind earlier ones still in the outbox.
    if (outboxFiles().length || held.size) { const ok = keep(e); if (worker) scheduleDrain(); return ok }
    try { const s = locked(() => applyOnce(e)); if (s === 'written') stats.written++; else stats.duplicates++; return true }
    catch (x: any) {
      if (x?.code === 'identity_conflict' || x?.code === 'too_large') { error('apply', x); return isolate(e, x.code) || keep(e) }
      if (!isBusy(x)) error('apply', x)
      const ok = keep(e)
      if (worker) scheduleDrain()
      return ok
    }
  }
  const retry = () => !drainOutbox().left

  // ---- Reading ----------------------------------------------------------------------------------------------------
  const decodeOr = (row: any) => { try { return decodeRow(row) } catch (x: any) { corrupt++; error('query_record', x); return null } }
  const load = (id: string) => { const row = q.row.get(String(id).toLowerCase()); return row ? decodeOr(row) : null }
  const query = (filter: { requestId?: string; prUrl?: string; prKey?: string; botId?: string; sourceSha?: string | null; targetSha?: string | null; reviewedSourceSha?: string | null; reviewedTargetSha?: string | null } = {}) => {
    if (outboxFiles().length || held.size) retry()
    const rows = filter.requestId ? (m.UUID.test(filter.requestId) ? [q.row.get(filter.requestId.toLowerCase())].filter(Boolean) : []) : filter.prUrl ? q.byUrl.all(filter.prUrl) : filter.prKey ? q.byKey.all(filter.prKey) : q.all.all()
    const out: any[] = []
    for (const row of rows) { const r = decodeOr(row); if (r && m.matches(r, filter)) out.push(m.withCounts(r)) }
    return out.sort(m.order)
  }
  /** Change marker of one PR's rows from structured columns only (no body is decoded); null means "query again". */
  const stamp = (filter: { prUrl?: string; prKey?: string }) => {
    try {
      if (outboxFiles().length || held.size) retry()
      if (!filter.prUrl && !filter.prKey) return null
      const rows = filter.prUrl ? q.stampUrl.all(filter.prUrl) : q.stampKey.all(filter.prKey)
      return rows.length ? rows.map((r: any) => r.request_id + ':' + r.raw_size + ':' + r.raw_crc32 + ':' + r.written_at).join(',') : 'none'
    } catch { return null }
  }
  // ---- v0.9.0 chat bindings (PR + Bot → review chat). Rows are small and written one statement at a time. -----------
  const str = (v: any) => typeof v === 'string' ? v : ''
  const chatOf = (row: any) => row ? {
    key: row.binding_key, collection: row.collection, projectId: row.project_id, repositoryId: row.repository_id, prId: Number(row.pr_id), botId: row.bot_id, chatId: row.chat_id,
    agent: row.agent, model: row.model, effort: row.effort, mode: row.mode, scopeType: row.scope_type, scopeLabel: row.scope_label, skill: row.skill, soulHash: row.soul_hash,
    reuseCount: Number(row.reuse_count) || 0, createdAt: row.created_at, updatedAt: row.updated_at, createdRequestId: row.created_request_id, lastRequestId: row.last_request_id,
    ...(row.previous_chat_id ? { previousChatId: row.previous_chat_id } : {}), ...(row.replaced_reason ? { replacedReason: row.replaced_reason } : {}),
    ...(row.resolved_request_id ? { resolvedRequestId: row.resolved_request_id, resolvedConflicts: Number(row.resolved_conflicts) || 0 } : {}),
    ...(row.compat_ack ? { compatAck: row.compat_ack } : {}),
  } : null
  const chats = {
    get: (key: string) => chatOf(locked(() => q.chatGet.get(String(key)))),
    /** Insert or replace one binding; false when it could not be written (locked or invalid): the review still goes on. */
    put: (b: any) => {
      if (!b || typeof b.key !== 'string' || !b.key || !m.UUID.test(String(b.chatId)) || !m.UUID.test(String(b.botId)) || !Number.isSafeInteger(b.prId)) return false
      try {
        locked(() => q.chatPut.run({ binding_key: b.key, collection: str(b.collection), project_id: str(b.projectId), repository_id: str(b.repositoryId), pr_id: b.prId, bot_id: String(b.botId).toLowerCase(), chat_id: String(b.chatId).toLowerCase(),
          agent: str(b.agent), model: str(b.model), effort: str(b.effort), mode: str(b.mode), scope_type: str(b.scopeType), scope_label: str(b.scopeLabel), skill: str(b.skill), soul_hash: str(b.soulHash),
          reuse_count: Number.isSafeInteger(b.reuseCount) && b.reuseCount >= 0 ? b.reuseCount : 0, created_at: str(b.createdAt) || new Date().toISOString(), updated_at: str(b.updatedAt) || new Date().toISOString(),
          created_request_id: str(b.createdRequestId), last_request_id: str(b.lastRequestId), previous_chat_id: b.previousChatId ? String(b.previousChatId) : null, replaced_reason: b.replacedReason ? String(b.replacedReason).slice(0, 40) : null,
          resolved_request_id: b.resolvedRequestId ? String(b.resolvedRequestId) : null, resolved_conflicts: Number.isSafeInteger(b.resolvedConflicts) ? b.resolvedConflicts : null, compat_ack: b.compatAck ? String(b.compatAck).slice(0, 200) : null }), spinMs, worker ? 2 : retries)
        return true
      } catch (x: any) { error('chat_binding', x); return false }
    },
    list: (limit = 200) => (locked(() => q.chatList.all(Math.max(1, Math.min(5000, limit | 0)))) as any[]).map(chatOf),
  }
  // ---- v0.10.0 PR approval operations (never a copy of the TFS vote: TFS stays the record of who approved) ----------
  const APPROVAL_COLS = ['operation_id', 'collection', 'project_id', 'repository_id', 'pr_id', 'pr_key', 'reviewer_id', 'reviewer_name', 'was_reviewer', 'vote_before', 'basis_request_ids', 'source_sha', 'target_sha', 'open_threads', 'negative_votes', 'acknowledged', 'state', 'vote_after', 'reason', 'created_at', 'updated_at', 'finished_at']
  const APPROVAL_STATES = ['writing', 'approved', 'needs_review', 'failed', 'unknown', 'not_applied']
  const aq = {
    insert: db.prepare('INSERT INTO pr_approvals (' + APPROVAL_COLS.join(',') + ') VALUES (' + APPROVAL_COLS.map(c => ':' + c).join(',') + ')'),
    finish: db.prepare('UPDATE pr_approvals SET state = :state, vote_after = :vote_after, reason = :reason, updated_at = :updated_at, finished_at = :finished_at WHERE operation_id = :operation_id AND state = :from'),
    get: db.prepare('SELECT * FROM pr_approvals WHERE operation_id = ?'),
    forPr: db.prepare('SELECT * FROM pr_approvals WHERE pr_key = ? ORDER BY created_at DESC LIMIT ?'),
    open: db.prepare("SELECT * FROM pr_approvals WHERE state IN ('writing', 'unknown') ORDER BY created_at DESC LIMIT 200"),
    stale: db.prepare("UPDATE pr_approvals SET state = 'unknown', reason = :reason, updated_at = :updated_at WHERE state = 'writing' AND updated_at < :before"),
    count: db.prepare('SELECT count(*) AS n FROM pr_approvals'),
  }
  const approvalOf = (row: any) => row ? {
    operationId: row.operation_id, collection: row.collection, projectId: row.project_id, repositoryId: row.repository_id, prId: Number(row.pr_id), prKey: row.pr_key,
    reviewerId: row.reviewer_id, reviewerName: row.reviewer_name, wasReviewer: row.was_reviewer === 1, voteBefore: row.vote_before === null ? null : Number(row.vote_before),
    basisRequestIds: (() => { try { const v = JSON.parse(row.basis_request_ids); return Array.isArray(v) ? v.map(String) : [] } catch { return [] } })(),
    sourceSha: row.source_sha, targetSha: row.target_sha, openThreads: Number(row.open_threads), negativeVotes: Number(row.negative_votes),
    acknowledged: (() => { try { const v = JSON.parse(row.acknowledged); return Array.isArray(v) ? v.map(String) : [] } catch { return [] } })(),
    state: row.state, voteAfter: row.vote_after === null ? null : Number(row.vote_after), reason: row.reason ?? null, createdAt: row.created_at, updatedAt: row.updated_at, finishedAt: row.finished_at ?? null,
  } : null
  const int = (v: any) => Number.isSafeInteger(v) ? v : null
  const approvals = {
    /**
     * Records a confirmed approval before its write (state 'writing'). Throws when it cannot be stored durably, or with
     * code 'approval_running' when another write of the same PR is in progress (any process): the write must not start.
     */
    begin: (a: any) => {
      if (!a || !m.UUID.test(String(a.operationId)) || !m.UUID.test(String(a.reviewerId)) || !Number.isSafeInteger(a.prId) || !a.prKey) throw fail('invalid_approval')
      const at = new Date().toISOString()
      try {
        locked(() => aq.insert.run({ operation_id: String(a.operationId).toLowerCase(), collection: str(a.collection), project_id: str(a.projectId), repository_id: str(a.repositoryId), pr_id: a.prId, pr_key: String(a.prKey),
          reviewer_id: String(a.reviewerId).toLowerCase(), reviewer_name: str(a.reviewerName).slice(0, 200), was_reviewer: a.wasReviewer ? 1 : 0, vote_before: int(a.voteBefore),
          basis_request_ids: JSON.stringify((Array.isArray(a.basisRequestIds) ? a.basisRequestIds : []).map(String).slice(0, 20)), source_sha: str(a.sourceSha), target_sha: str(a.targetSha),
          open_threads: int(a.openThreads) ?? 0, negative_votes: int(a.negativeVotes) ?? 0, acknowledged: JSON.stringify((Array.isArray(a.acknowledged) ? a.acknowledged : []).map(String).slice(0, 20)),
          state: 'writing', vote_after: null, reason: null, created_at: at, updated_at: at, finished_at: null }), spinMs, worker ? 2 : retries)
      } catch (x: any) { if (/UNIQUE constraint failed: pr_approvals\.pr_key/i.test(String(x?.message || x?.errstr || ''))) throw fail('approval_running'); error('approval_begin', x); throw fail(x?.code === 'busy' ? 'busy' : 'approval_store') }
      return approvalOf(aq.get.get(String(a.operationId).toLowerCase()))
    },
    /** Moves one operation from `from` to its result; false when it was not in `from` (another writer moved it). */
    finish: (id: string, from: string, r: { state: string; voteAfter?: number | null; reason?: string | null }) => {
      if (!APPROVAL_STATES.includes(r.state) || r.state === 'writing') throw fail('invalid_approval')
      const at = new Date().toISOString(), final = r.state !== 'unknown'
      try { return Number((locked(() => aq.finish.run({ operation_id: String(id).toLowerCase(), from, state: r.state, vote_after: int(r.voteAfter), reason: r.reason ? String(r.reason).slice(0, 300) : null, updated_at: at, finished_at: final ? at : null }), spinMs, worker ? 2 : retries) as any).changes) === 1 }
      catch (x: any) { error('approval_finish', x); return false }
    },
    get: (id: string) => approvalOf(locked(() => aq.get.get(String(id).toLowerCase()))),
    forPr: (prKey: string, limit = 20) => (locked(() => aq.forPr.all(String(prKey), Math.max(1, Math.min(200, limit | 0)))) as any[]).map(approvalOf),
    open: () => (locked(() => aq.open.all()) as any[]).map(approvalOf),
    /** Writes left 'writing' longer than `olderMs` (the process ended mid-write) become 'unknown': never written again. */
    interrupted: (olderMs = 120000) => { try { return Number((locked(() => aq.stale.run({ reason: 'interrupted', updated_at: new Date().toISOString(), before: new Date(Date.now() - olderMs).toISOString() }), spinMs, worker ? 2 : retries) as any).changes) } catch (x: any) { error('approval_recover', x); return -1 } },
    count: () => Number((locked(() => aq.count.get()) as any).n),
  }
  const migrations: Record<string, any> = {}
  const migrateRelay = (dir: string) => {
    let imported = 0, unassociated = 0
    for (const id of m.relayIds(dir)) {
      const input = m.relayInput(dir, id, load(id))
      if (!input) { unassociated++; continue }
      if (ingest(input, 'relay:' + path.basename(dir))) imported++
    }
    migrations[path.basename(dir)] = { at: new Date().toISOString(), imported, unassociated }
    return { imported, unassociated }
  }
  /** Events not applied yet (held, outbox, isolated) block their request; an unreadable one blocks all. */
  const blockedIds = (): Set<string> | null => {
    const blocked = new Set<string>()
    for (const e of held.values()) blocked.add(e.snapshot.requestId)
    for (const n of outboxFiles()) { const id = m.read(path.join(outboxDir, n))?.event?.snapshot?.requestId; if (!m.UUID.test(String(id))) return null; blocked.add(String(id).toLowerCase()) }
    for (const n of m.names(p('conflicts')).filter((n: string) => n.endsWith('.json'))) { const id = m.read(p('conflicts', n))?.snapshot?.requestId; if (!m.UUID.test(String(id))) return null; blocked.add(String(id).toLowerCase()) }
    return blocked
  }
  const coverage = (dir: string) => m.coverage(dir, blockedIds(), (id: string) => load(id))

  // ---- Migration, statistics and maintenance ----------------------------------------------------------------------
  /** Writes complete records (a migration) in one transaction each call; an existing row of the same request is replaced. */
  const importRecords = (records: any[]) => locked(() => {
    db.exec('BEGIN IMMEDIATE')
    try { for (const r of records) { if (!m.valid(r)) throw fail('invalid_record'); q.put.run(rowOf(r)) } db.exec('COMMIT'); return records.length }
    catch (x) { try { db.exec('ROLLBACK') } catch {} throw x }
  }, spinMs, retries)
  const listIds = () => q.ids.all().map((r: any) => r.request_id)
  const size = (f: string) => { try { return fs.statSync(f).size } catch { return 0 } }
  /** From file names only: rebuilt rows (complete / partial; v0.6.1 names count as partial) and set-aside outbox files. */
  const quarantineCounts = () => {
    const names = m.names(p('quarantine')).filter((n: string) => n.endsWith('.json'))
    const outbox = names.filter((n: string) => n.startsWith('outbox-')).length, complete = names.filter((n: string) => n.endsWith('-complete.json')).length
    return { quarantined: names.length - outbox, recoveredPartial: names.length - outbox - complete, recoveredComplete: complete, outboxSetAside: outbox }
  }
  /** Counts and sizes from structured columns and file sizes: nothing is decoded. Database bytes include the WAL. */
  const stats_ = () => {
    const t: any = q.totals.get()
    const dbBytes = size(file), walBytes = size(file + '-wal')
    return { records: Number(t.records), rawBytes: Number(t.raw), bodyBytes: Number(t.stored), gzipRows: Number(t.gzip), plainRows: Number(t.plain), dbBytes, walBytes, storedBytes: dbBytes + walBytes, outbox: outboxFiles().length, waiting: 0, unsaved: held.size, conflicts: m.names(p('conflicts')).filter((n: string) => n.endsWith('.json')).length, corrupt, ...quarantineCounts() }
  }
  const checkpoint = (mode = 'TRUNCATE') => { const r: any = locked(() => db.prepare('PRAGMA wal_checkpoint(' + (['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE'].includes(mode) ? mode : 'PASSIVE') + ')').get(), spinMs, worker ? 0 : retries); return { busy: Number(r?.busy), log: Number(r?.log), checkpointed: Number(r?.checkpointed) } }
  const integrity = (quick = false) => db.prepare(quick ? 'PRAGMA quick_check' : 'PRAGMA integrity_check').all().map((r: any) => String(Object.values(r)[0]))
  let closed = false
  const close = () => {
    if (closed) return
    closed = true; if (timer) clearTimeout(timer); timer = null
    for (const [id, e] of [...held]) if (spool(e)) held.delete(id)
    if (held.size) error('unsaved_on_close', { code: 'unsaved_' + held.size })
    try { db.close() } catch {}
  }
  const diagnostics = () => ({ root, engine: 'sqlite', file, pending: held.size + outboxFiles().length, unsaved: held.size, outbox: outboxFiles().length, conflicts: m.names(p('conflicts')).filter((n: string) => n.endsWith('.json')).length, corrupt, lastError, migrations, stats: { ...stats } })
  return { root, file, engine: 'sqlite' as const, db, chats, approvals, ingest, retry, drainOutbox, migrateRelay, coverage, query, stamp, load, listIds, importRecords, stats: stats_, checkpoint, integrity, close, diagnostics, get closed() { return closed } }
}

/** Node built-ins without `require` (the plugin worker has none): process.getBuiltinModule, Node ≥ 22.3. */
const builtin = (name: string): any => { try { return (process as any).getBuiltinModule?.(name) ?? null } catch { return null } }
/** node:sqlite of this runtime, or null (older Node / Electron, or a runtime that refuses it). */
export function sqliteModule(): any { const s = builtin('node:sqlite'); return s && typeof s.DatabaseSync === 'function' ? s : null }
export type SqliteHistory = ReturnType<typeof sqliteHistoryStore>
export function createSqliteHistory(root: string, options: { file: string; writer?: string; mode?: 'worker' | 'blocking'; codec?: 'gzip' | 'none'; mustExist?: boolean; spinMs?: number; deadlineMs?: number; retries?: number; walLimit?: number }): SqliteHistory {
  const sqlite = sqliteModule()
  if (!sqlite) throw Object.assign(new Error('node:sqlite is not available in this runtime'), { code: 'sqlite_unavailable' })
  return sqliteHistoryStore(root, options, { fs: filesystem, path: paths, crypto: cryptography, sqlite, model: reviewModel(cryptography, filesystem, paths), codec: codecKit(compression) })
}
export const codec = codecKit(compression)

/** The SQLite store as a self-contained expression (`(root, options) => store`) for a generated CommonJS script. */
export function sqliteStoreSource(): string {
  return "(root, options) => (" + sqliteHistoryStore.toString() + ")(root, options, { fs: require('node:fs'), path: require('node:path'), crypto: require('node:crypto'), sqlite: require('node:sqlite'), model: (" + reviewModel.toString() + ")(require('node:crypto'), require('node:fs'), require('node:path')), codec: (" + codecKit.toString() + ")(require('node:zlib')) })"
}

/**
 * PRAGMA integrity_check of a database file in a worker thread (a large file takes seconds), falling back to this
 * thread when worker_threads is unavailable. Opens the file read-only.
 */
export async function integrityOf(dbFile: string): Promise<string[]> {
  const wt = builtin('node:worker_threads')
  const direct = () => { const s = sqliteModule(); const d = new s.DatabaseSync(dbFile, { readOnly: true }); try { return d.prepare('PRAGMA integrity_check').all().map((r: any) => String(Object.values(r)[0])) } finally { d.close() } }
  if (!wt?.Worker) return direct()
  try {
    return await new Promise<string[]>((resolve, reject) => {
      const w = new wt.Worker("const{workerData:d,parentPort:p}=require('node:worker_threads');const{DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(d.file,{readOnly:true});try{p.postMessage({ok:db.prepare('PRAGMA integrity_check').all().map(r=>String(Object.values(r)[0]))})}catch(e){p.postMessage({error:String(e&&e.code||'integrity_failed')})}finally{db.close()}", { eval: true, workerData: { file: dbFile } })
      w.once('message', (v: any) => v?.ok ? resolve(v.ok) : reject(Object.assign(new Error(v?.error || 'integrity_failed'), { code: v?.error || 'integrity_failed' })))
      w.once('error', reject)
    })
  } catch (e: any) { if (e?.code === 'ERR_WORKER_INIT_FAILED' || e?.code === 'ERR_WORKER_PATH') return direct(); throw e }
}

/** Online, consistent copy of an open database through the SQLite Backup API (never a file copy of a live database). */
export async function backupDatabase(source: any, dest: string): Promise<{ pages: number }> {
  const s = sqliteModule()
  if (!s?.backup) throw Object.assign(new Error('backup unavailable'), { code: 'backup_unavailable' })
  // One step (a large rate): a paged backup restarts whenever another connection writes and might never finish.
  const pages = await s.backup(source, dest, { rate: 1 << 30 })
  return { pages: Number(pages) || 0 }
}

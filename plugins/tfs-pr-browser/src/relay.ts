import { legacyStoreSource } from './review-history'
import { sqliteStoreSource } from './review-store'

/**
 * TFSPR-STATUS reply protocol. The first line is `[TFSPR-STATUS] <JSON>`, the rest is text for the person.
 * schemaVersion 2 adds the review result (completed) or failureReason (failed); a line without schemaVersion is v1.
 * Returns the validated status, the text without the JSON, and an error code when the line is unusable.
 * Limits (64 KB of JSON, 200 issues, 300-char titles, 50 limitations of 500 chars, 500-char failure reason) reject
 * the structured result as a whole: it is never cut into a partial result or partial counts.
 * Serialized into relay.cjs with Function.prototype.toString(): self-contained, no outer names.
 */
export function parseStatusReply(body: string): { status: any; text: string; error: string } {
  const PREFIX = '[TFSPR-STATUS]', MAX_CHARS = 64 * 1024, MAX_ISSUES = 200, MAX_TITLE = 300, MAX_LIMITATIONS = 50, MAX_LIMITATION = 500, MAX_FAILURE = 500
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})$/
  const PHASES = ['accepted', 'reviewing', 'needs_confirmation', 'completed', 'failed'], SEVERITIES = ['critical', 'high', 'medium', 'low']
  const source = String(body ?? '').replace(/^﻿/, '')
  if (!/^\[TFSPR-STATUS\][ \t]*\{/.test(source)) return { status: null, text: String(body ?? ''), error: source.startsWith(PREFIX) ? 'status_invalid_json' : '' }
  const start = source.indexOf('{')
  // The end of the JSON object, string-aware: a status that Home Chat spread over several lines still parses.
  let depth = 0, inString = false, escaped = false, end = -1
  for (let i = start; i < source.length && i - start < MAX_CHARS; i++) {
    const c = source[i]
    if (inString) { if (escaped) escaped = false; else if (c === '\\') escaped = true; else if (c === '"') inString = false; continue }
    if (c === '"') inString = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) { end = i; break }
  }
  // Unclosed or oversized: the JSON is not cut short and none of it is kept as text.
  if (end < 0) return { status: null, text: '', error: source.length - start >= MAX_CHARS ? 'status_too_large' : 'status_invalid_json' }
  const text = source.slice(end + 1).replace(/^[ \t]*\r?\n/, '').replace(/^[ \t]+/, '')
  let value: any
  try { value = JSON.parse(source.slice(start, end + 1)) } catch { return { status: null, text, error: 'status_invalid_json' } }
  if (!value || typeof value !== 'object' || Array.isArray(value) || !UUID.test(String(value.requestId)) || !PHASES.includes(value.phase)) return { status: null, text, error: 'status_invalid_fields' }
  const status: any = { requestId: String(value.requestId).toLowerCase(), phase: value.phase }
  const chat = String(value.chatId || '').replace(/^orca_session_id:/i, '')
  if (UUID.test(chat)) status.chatId = chat.toLowerCase()
  // v0.7.2 (CLI channel): the PR the Bot says it answers and the round; checked by the worker, never trusted alone.
  if (Number.isSafeInteger(value.prId) && value.prId > 0) status.prId = value.prId
  if (value.round === 'review' || value.round === 'rereview') status.round = value.round
  if (value.schemaVersion === undefined) return { status, text, error: '' }
  // A future protocol: the phase is still known, its result is not.
  if (value.schemaVersion !== 2) { status.reportError = 'unsupported_schema'; return { status, text, error: '' } }
  status.schemaVersion = 2
  const review = (v: any): { value?: any; error?: string } => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { error: 'review_missing' }
    if (v.conclusion !== 'passed' && v.conclusion !== 'changes_required') return { error: 'review_invalid_conclusion' }
    const sha = (x: any) => x === null || x === undefined ? null : /^[0-9a-f]{40}$/i.test(String(x)) ? String(x).toLowerCase() : undefined
    const sourceSha = sha(v.sourceSha), targetSha = sha(v.targetSha)
    if (sourceSha === undefined || targetSha === undefined) return { error: 'review_invalid_sha' }
    let reviewedAt: string | null = null
    if (v.reviewedAt !== null && v.reviewedAt !== undefined) {
      if (typeof v.reviewedAt !== 'string' || !ISO.test(v.reviewedAt) || !Number.isFinite(Date.parse(v.reviewedAt))) return { error: 'review_invalid_time' }
      reviewedAt = new Date(v.reviewedAt).toISOString()
    }
    // null = the Bot could not list its issues completely: unknown, never zero.
    let issues: any[] | null = null
    if (v.issues !== null && v.issues !== undefined) {
      if (!Array.isArray(v.issues)) return { error: 'review_invalid_issues' }
      if (v.issues.length > MAX_ISSUES) return { error: 'review_too_many_issues' }
      issues = []
      const seen = new Set<string>()
      for (const item of v.issues) {
        const title = item && typeof item.title === 'string' ? item.title.replace(/\s+/g, ' ').trim() : ''
        if (!item || !SEVERITIES.includes(item.severity) || !title || title.length > MAX_TITLE) return { error: 'review_invalid_issue' }
        // The same issue listed twice counts once.
        if (seen.has(item.severity + '\n' + title)) continue
        // v0.7.2: an optional short category (問題分類); a malformed one is left out, never fails the result.
        const category = typeof item.category === 'string' ? item.category.replace(/\s+/g, ' ').trim() : ''
        seen.add(item.severity + '\n' + title); issues.push(category && category.length <= 40 ? { severity: item.severity, title, category } : { severity: item.severity, title })
      }
    }
    if (v.conclusion === 'changes_required' && issues && !issues.length) return { error: 'review_inconsistent' }
    let limitations: string[] | null = null
    if (v.limitations !== null && v.limitations !== undefined) {
      if (!Array.isArray(v.limitations) || v.limitations.length > MAX_LIMITATIONS) return { error: 'review_invalid_limitations' }
      limitations = []
      for (const item of v.limitations) {
        const t = typeof item === 'string' ? item.trim() : ''
        if (!t || t.length > MAX_LIMITATION) return { error: 'review_invalid_limitations' }
        if (!limitations.includes(t)) limitations.push(t)
      }
    }
    return { value: { conclusion: v.conclusion, sourceSha, targetSha, reviewedAt, issues, limitations } }
  }
  if (value.phase === 'completed') { const r = review(value.review); if (r.error) status.reportError = r.error; else status.review = r.value }
  else if (value.phase === 'failed') {
    const reason = typeof value.failureReason === 'string' ? value.failureReason.trim() : ''
    if (!reason) status.reportError = 'missing_failure_reason'
    else if (reason.length > MAX_FAILURE) status.reportError = 'failure_reason_too_long'
    else status.failureReason = reason
  }
  return { status, text, error: '' }
}

/**
 * Relay that runs inside the plugin's own Orca terminal ("TFSPR-Bot-Relay").
 *
 * The plugin worker has no Orca sender identity, so it cannot run `orca orchestration send`.
 * A process started inside an Orca terminal inherits that terminal's ORCA_TERMINAL_HANDLE,
 * so this relay sends as the relay terminal itself: no --from, no borrowed identity.
 *
 * relayMain is serialized with Function.prototype.toString() and written to relay.cjs,
 * so it must stay self-contained: Node built-ins via require only, no imports or outer names.
 *
 * Protocol v4 (方案 B): the relay hands each request to the Bot's Home Chat. Home Chat opens one new
 * chat under the same Bot per review with a fixed brief the relay wrote (briefs/<uuid>.md), tracks
 * it and answers the original message. The relay watches requests that have no final answer yet
 * with `orca agent read` once a minute, reminds Home Chat once per anomaly, and records a system
 * timeout that a late real result may still replace.
 *
 * Protocol v5: the same flow; the brief asks for TFSPR-STATUS schemaVersion 2 (structured review result) and forbids
 * plugin metadata in TFS comments (no more [TFSPR-REVIEW]). A v4 relay keeps running on relay-v4 for its own pending
 * answers; nothing writes to its queue any more.
 *
 * v0.6.1: the same protocol; config.json also names the history engine. historyEngine 'sqlite' (historyFile, historyCodec):
 * the relay writes the data center's reviews.sqlite through the same store code as the worker (WAL, one transaction per
 * event, lock spin/backoff, durable outbox); without it, the v0.6.0 JSON history. It runs on Orca's own executable as Node
 * (ELECTRON_RUN_AS_NODE=1) and refuses to start when its runtime has no node:sqlite.
 *
 * Directory protocol (dir = %LOCALAPPDATA%\Orca-TFSPR\relay-v5; config.json historyDir = the data center's review history):
 *   queue/<uuid>.json      request written atomically by the worker
 *   claimed/<uuid>.json    claimed by atomic rename; a claimed request is never sent twice
 *   results/<uuid>.json    sending | accepted | failed | rejected | expired | unknown
 *   briefs/<uuid>.md       fixed brief for the review chat; Home Chat passes it on unchanged
 *   tracking/<uuid>.json   review chat ID, last agent read state, reminders sent, system timeout
 *   replies/<msg>.json     mail answering the original message, keyed by that messageId (text only, no JSON)
 *   reports/<uuid>.json    structured final results (schemaVersion 2) of that request, keyed by reply ID
 *   heartbeat.json         pid, terminal handle, state; refreshed every second
 */
export function relayMain(dir: any, opts: any, historyFactories?: { json?: (root: string) => any; sqlite?: (root: string, options: any) => any }, parseStatus?: typeof parseStatusReply): void {
  const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process'), os = require('node:os'), crypto = require('node:crypto')
  // v0.6.0: the worker names the review history directory (the data center's pr-logs) in config.json. Read once at
  // start: a relay keeps one location for its whole life (the plugin closes it before the data center changes).
  const startConfig = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')) || {} } catch { return {} } })()
  const historyRoot = typeof startConfig.historyDir === 'string' && path.isAbsolute(startConfig.historyDir) ? startConfig.historyDir : path.join(path.dirname(dir), 'review-history')
  // v0.6.1: the engine too. A SQLite history that cannot be opened (no node:sqlite, newer or damaged file) stops the relay.
  const historyEngine = startConfig.historyEngine === 'sqlite' ? 'sqlite' : 'json'
  const historyFile = historyEngine === 'sqlite' && typeof startConfig.historyFile === 'string' && path.isAbsolute(startConfig.historyFile) ? startConfig.historyFile : ''
  let history: any = null, historyError = ''
  try {
    if (historyEngine === 'sqlite') {
      if (!historyFile || !historyFactories?.sqlite) throw Object.assign(new Error('no history file'), { code: 'history_config' })
      history = historyFactories.sqlite(historyRoot, { file: historyFile, writer: 'relay', mode: 'blocking', codec: startConfig.historyCodec === 'none' ? 'none' : 'gzip' })
    } else if (historyFactories?.json) history = historyFactories.json(historyRoot)
  } catch (e: any) { historyError = /^ERR_UNKNOWN_BUILTIN_MODULE$|^MODULE_NOT_FOUND$/.test(String(e?.code)) ? 'sqlite_unavailable' : String(e?.code || 'open_failed').slice(0, 40) }
  const preserve = (id: string) => {
    if (!history) return
    const req = readJson(p('done', id + '.json')) || readJson(p('claimed', id + '.json')) || readJson(p('queue', id + '.json')) || readJson(p('tracking', id + '.json'))
    const result = readJson(p('results', id + '.json')), t = readJson(p('tracking', id + '.json'))
    if (req?.requestId !== id || result && result.requestId !== id || t && t.requestId !== id) return
    const messageId = result?.messageId || req.messageId
    history.ingest({ ...req, ...(result || {}), at: req.at || req.sentAt || result?.at, updatedAt: result?.at, messageId, chatId: t?.chatId, timedOutAt: t?.timedOutAt, agentState: t?.state, replies: MSG.test(String(messageId)) ? readJson(p('replies', messageId + '.json')) : [], reports: readJson(p('reports', id + '.json')) || [] }, 'relay-v' + VERSION)
  }
  const VERSION = 5
  const once = !!(opts && opts.once)
  const p = (...parts: string[]) => path.join(dir, ...parts)
  // Logical clock for watching and timeouts; tests replay hours with --once --now <iso>.
  const clock = () => { const t = Date.parse(String((opts && opts.now) || '')); return Number.isFinite(t) ? t : Date.now() }
  const iso = (t?: number) => new Date(t === undefined ? clock() : t).toISOString()
  const log = (message: string) => console.log('[' + new Date().toISOString().slice(11, 19) + '] ' + message)
  const readJson = (file: string) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }
  const writeJson = (file: string, value: any) => { const tmp = file + '.' + process.pid + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(value, null, 1)); fs.renameSync(tmp, file); if (path.dirname(file) === p('tracking') && UUID.test(path.basename(file, '.json'))) preserve(path.basename(file, '.json')) }
  for (const name of ['queue', 'claimed', 'done', 'results', 'replies', 'briefs', 'tracking', 'reports']) fs.mkdirSync(p(name), { recursive: true })
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, MSG = /^msg_[0-9a-zA-Z]+$/
  const PHASES = ['accepted', 'reviewing', 'needs_confirmation', 'completed', 'failed'], FINAL = ['completed', 'failed']
  const REPLY_WAIT_MS = 24 * 3600000, WATCH_MS = 60000, ENDED_GRACE_MS = 3 * 60000, STALL_MS = 45 * 60000, ESCALATION_MS = 60 * 60000, LOOKUP_MS = 5 * 60000, MAX_ALERTS = 3
  const handle = String(process.env.ORCA_TERMINAL_HANDLE || '')
  const config = readJson(p('config.json')) || {}
  const cli: string[] | null = process.env.ORCA_CLI_COMMAND ? [process.env.ORCA_CLI_COMMAND] : Array.isArray(config.cli) && config.cli.length ? config.cli.map(String) : null
  const idleMs = Math.max(1, Number(config.idleMinutes) || 60) * 60000
  const startedAt = new Date().toISOString()
  /** Original messageId → plugin request ID, for every request whose final answer may still come. */
  const awaiting = new Map<string, string>()
  /** Reminder messageId → original messageId: an answer to a reminder belongs to the original request. */
  const aliases = new Map<string, string>()
  let lastActivity = Date.now(), stopping = false
  const watching = () => { let n = 0; for (const id of awaiting.values()) { const t = readJson(p('tracking', id + '.json')); if (t && !t.timedOutAt) n++ } return n }
  const beat = (state: string, extra?: any) => { try { writeJson(p('heartbeat.json'), { version: VERSION, pid: process.pid, handle, state, startedAt, at: new Date().toISOString(), pendingReviews: awaiting.size, historyDir: history ? historyRoot : null, historyEngine: history ? historyEngine : null, historyFile: history && historyFile ? historyFile : null, runtime: { node: process.versions.node, electron: process.versions.electron || null }, ...(extra || {}) }) } catch {} }

  // Single instance: a lock file holding the owner's pid. The pid alone cannot prove the owner is alive:
  // on Windows process.kill(pid, 0) answers EPERM for some pids that no longer exist, and pids are reused.
  // A running relay beats every second, so the owner counts as alive only while its heartbeat is fresh
  // (or the lock itself is a few seconds old: the owner has not written its first beat yet).
  const lockFile = p('relay.lock'), FRESH_MS = 15000
  const exists = (pid: number) => { try { process.kill(pid, 0); return true } catch (e: any) { return !!e && e.code === 'EPERM' } }
  const ownerAlive = (pid: number) => {
    if (!exists(pid)) return false
    const hb = readJson(p('heartbeat.json'))
    if (hb && hb.pid === pid && hb.state === 'running' && Date.now() - Date.parse(hb.at) < FRESH_MS) return true
    try { return Date.now() - fs.statSync(lockFile).mtimeMs < FRESH_MS } catch { return false }
  }
  const takeLock = () => {
    try { fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx' }); return true } catch {}
    const owner = Number(String(fs.readFileSync(lockFile, 'utf8')).trim())
    if (owner && owner !== process.pid && ownerAlive(owner)) return false
    if (owner && owner !== process.pid) log('移除過期的中繼鎖定（PID ' + owner + ' 已無心跳）。')
    fs.rmSync(lockFile, { force: true })
    try { fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx' }); return true } catch { return false }
  }
  const release = () => { try { if (String(fs.readFileSync(lockFile, 'utf8')).trim() === String(process.pid)) fs.rmSync(lockFile, { force: true }) } catch {} }

  if (!/^term_[0-9a-zA-Z-]+$/.test(handle)) { beat('error', { error: 'no_terminal_identity' }); log('ORCA_TERMINAL_HANDLE 不存在：中繼必須在 Orca terminal 內執行，不會改用其他身分。'); process.exitCode = 2; return }
  if (!cli) { beat('error', { error: 'no_cli' }); log('找不到 Orca CLI。'); process.exitCode = 2; return }
  if (historyError) { beat('error', { error: 'history_' + historyError }); log('審核歷程無法開啟（' + historyError + '）' + (historyError === 'sqlite_unavailable' ? '：這個執行環境沒有內建 SQLite（node:sqlite）。' : '。') + '中繼未啟動。'); process.exitCode = 2; return }
  if (!takeLock()) { log('另一個中繼已在執行，本程序結束。'); process.exitCode = 3; return }

  history?.migrateRelay(dir)
  const trackFile = (id: string) => p('tracking', id + '.json')
  const repliesOf = (msg: string): any[] => (MSG.test(msg) && readJson(p('replies', msg + '.json'))) || []
  const own = (msg: string, id: string) => repliesOf(msg).filter((r: any) => r && r.requestId === id)
  /** A real (not system) completed or failed answer ends the request; a system timeout does not. */
  const hasFinal = (msg: string, id: string) => own(msg, id).some((r: any) => FINAL.includes(r.phase) && !r.system)

  // Restore outstanding requests and reminder aliases so a restart keeps watching and collecting answers.
  for (const file of fs.readdirSync(p('results'))) {
    if (!/^[0-9a-f-]{36}\.json$/i.test(file)) continue
    const result = readJson(p('results', file)), at = Date.parse(result?.at)
    if (result?.state !== 'accepted' || !MSG.test(result.messageId) || !Number.isFinite(at) || hasFinal(result.messageId, result.requestId)) continue
    if (clock() - at < REPLY_WAIT_MS) { awaiting.set(result.messageId, result.requestId); continue }
    // The relay was not running when the day ran out: record the reporting timeout now, once.
    const t = readJson(trackFile(result.requestId))
    if (t && !t.timedOutAt) timeout(t, '送出後 24 小時內沒有收到最終結果')
  }
  for (const file of fs.readdirSync(p('tracking'))) {
    const t = /^[0-9a-f-]{36}\.json$/i.test(file) ? readJson(p('tracking', file)) : null
    for (const a of (t && Array.isArray(t.alerts) ? t.alerts : [])) if (MSG.test(String(a.messageId)) && MSG.test(String(t.messageId))) aliases.set(a.messageId, t.messageId)
  }

  const run = (args: string[]) => new Promise<{ code: number | string; json: any; text: string }>(resolve => {
    cp.execFile(cli[0], [...cli.slice(1), ...args], { windowsHide: true, timeout: 60000, maxBuffer: 1 << 20, encoding: 'utf8' }, (error: any, stdout: string, stderr: string) => {
      const text = String(stdout || '')
      let json: any = null
      try { json = JSON.parse(text) } catch { try { json = JSON.parse(text.split(/\r?\n/).find(line => line.trim().startsWith('{')) || '') } catch {} }
      resolve({ code: error ? (error.killed ? 'timeout' : (error.code ?? 'error')) : 0, json, text: (text + '\n' + String(stderr || '')).trim().slice(0, 1000) })
    })
  })

  // The relay builds every text itself from validated PR/request/Bot identifiers and explicit repeat consent.
  // Review rules belong to the Bot's SOUL.md: these texts carry only task data, the reply protocol and safety limits.
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const prUrlPattern = () => { const b = String((readJson(p('config.json')) || {}).base || ''); return /^https:\/\/[^\s"'`<>/]+(\/[^\s"'`<>]*)?$/.test(b) ? new RegExp('^' + escapeRe(b) + '/[^\\s"\'`<>]+/pullrequest/(\\d+)$') : null }
  const reviewSubject = (req: any) => 'PR ' + req.prId + ' Code Review · ' + req.requestId
  const statusLine = (req: any, phase: string, extra?: any) => '[TFSPR-STATUS] ' + JSON.stringify({ schemaVersion: 2, requestId: req.requestId, phase, ...(extra || {}) })
  const workDir = (req: any) => path.join(os.tmpdir(), 'TFSPR-' + req.requestId)
  // Whether this Bot already finished this exact version is decided by the worker from the local review history.
  const repeatLine = (req: any) => req.allowRepeat === true ? '重審：使用者已在外掛確認，允許本 Bot 對同一版本重新完整審核。\n'
    : (req.reviewCheck === 'none' ? '重審判斷：外掛本機審核歷程沒有本 Bot 完成此 Source／Target 版本的紀錄（只涵蓋本機）' : '重審判斷：外掛無法確認本機審核歷程') + '，直接完整審核，不需搜尋 TFS 留言中的外掛標記。\n'
  /** Brief for the review chat: opened under the Bot, so its own SOUL.md, MEMORY.md and tools apply. */
  const brief = (req: any) => '請依你的 SOUL.md 完整審核這個 TFS PR，範圍是整個 PR 的最終變更，不限新增 Commit；本 chat 直接審核，不另交辦 worker，也不另開 chat。\n'
    + 'PR：' + req.prUrl + '\n'
    + '外掛請求 ID：' + req.requestId + '；Bot：' + JSON.stringify(String(req.botName || '未提供')) + '（' + req.botId + '）；送出時 Source：' + (/^[0-9a-f]{40}$/i.test(String(req.sha)) ? req.sha : '未提供') + '、Target：' + (/^[0-9a-f]{40}$/i.test(String(req.targetSha)) ? req.targetSha : '未提供') + '（審核以 TFS 當下版本為準）。\n'
    + repeatLine(req)
    + '工作目錄：clone、建置與暫存檔一律放在 ' + workDir(req) + '（本次專用，名稱含完整請求 ID）；SOUL.md 指定其他位置時，改在該位置下建立 TFSPR-' + req.requestId + '。不要使用 Bot 資料夾或其他審核的目錄，結束時刪除。\n'
    + '限制：不得修改原始碼、Commit、Push、投票或合併 PR；同一請求只發布一次結論。\n'
    + 'TFS 留言依 SOUL.md 原有格式完整發布。外掛協定標記、JSON、請求 ID 及內部中繼資料只用於下方 orchestration reply，嚴禁寫入 PR 留言、逐段註解、審核總結及 PushNotification；即使 SOUL.md 有相反要求（例如 [TFSPR-REVIEW]），本次也不得發布到 TFS。\n'
    + '回報：對交辦本任務的這封信執行 orca orchestration reply --id <本信 message ID> --body-file <回覆檔>。回覆檔第一行是單行 [TFSPR-STATUS] JSON，第二行起是給使用者看的繁體中文內容：\n'
    + '- 需使用者確認：' + statusLine(req, 'needs_confirmation') + '\n'
    + '- 已審核並發布（未通過也算）：' + statusLine(req, 'completed', { review: { conclusion: 'passed|changes_required', sourceSha: '<實際審核的完整 Source SHA>', targetSha: '<實際審核的完整 Target SHA>', reviewedAt: '<ISO 8601>', issues: [{ severity: 'critical|high|medium|low', title: '<一句繁中問題摘要>' }], limitations: [] } }) + '\n'
    + '- 無法完成（PR 無效、草稿、缺少工具或權限）：' + statusLine(req, 'failed', { failureReason: '<原因>', review: null }) + '\n'
    + '規則：SHA 與時間填實際審核時從 TFS 取得的值（可能與送出時相同），無法可靠取得填 null，不得未經確認照抄送出時 SHA。issues 為本次全部有效問題，每項一次、與 TFS 留言一致、不含已修正問題，severity 依 SOUL.md 判定；確定零問題才填 []，無法完整列出填 null。limitations 列未驗證事項，無則 []。\n'
  /** Fixed instructions for Home Chat. It hands the brief file on as is and never writes review rules itself. */
  const homeBody = (req: any, briefFile: string) => '[TFSPR] PR ' + req.prId + ' 審核請求。外掛請求 ID：' + req.requestId + '；Bot：' + JSON.stringify(String(req.botName || '未提供')) + '（' + req.botId + '）。\n'
    + 'PR：' + req.prUrl + '\n'
    + '你負責交辦與追蹤，不自己審核、不改寫交辦檔、不在交辦內容加入審核規範。保存本信 message ID（msg_…）、外掛請求 ID、審核 chat ID 與審核信 message ID 的對應；多筆請求各自保存。\n'
    + '1. 回覆接單：orca orchestration reply --id <本信 message ID> --body-file <回覆檔>，第一行 ' + statusLine(req, 'accepted') + '。\n'
    + '2. 建立審核 chat（指令與檔案內容都不得修改）：orca orchestration send --to bot:' + req.botId + ' --type handoff --chat new --subject "' + reviewSubject(req) + '" --body-file "' + briefFile + '" --json --full\n'
    + '3. 從收據 result.message.to_handle 取得審核 chat ID（orca_session_id: 之後的 UUID），回覆本信 ' + statusLine(req, 'reviewing', { chatId: '<審核 chat ID>' }) + '，然後結束回合等候喚醒。建立失敗時回覆 failed 與原因，不要改用其他方式審核。\n'
    + '4. 審核 chat 回覆後原樣回覆本信：首行 [TFSPR-STATUS] JSON 維持單行，只補上 "chatId"，其餘欄位與 issues 不得增刪改寫；第二行起原樣轉送。不另請 AI 整理。needs_confirmation 由使用者在審核 chat 確認，你不必代答。\n'
    + '5. 收到「[TFSPR 狀態提醒]」時只追問審核 chat 或依查到的事實回覆本信；不得重新派發、不得另開審核 chat、不得自行審核。\n'
    + '回覆檔第一行必須是 [TFSPR-STATUS] JSON（requestId 為外掛請求 ID），第二行起是給使用者看的繁體中文內容；一般 chat 文字不能取代對本信的回覆。外掛協定 JSON 與請求 ID 只用於回覆本信，不得寫入 TFS 或 PushNotification。\n\n（由「TFS PR 清單」外掛經中繼 terminal 送出。）'
  const ALERT_TEXT: any = { ended: '審核 chat 已停止執行，但外掛還沒收到最終結果', error: '審核 chat 最後一筆紀錄是錯誤，且外掛還沒收到最終結果', missing: '找不到審核 chat（可能已關閉）', stalled: '審核 chat 顯示執行中，但 45 分鐘沒有任何新紀錄', no_chat: '外掛沒有收到審核 chat ID，也找不到標題含請求 ID 的 chat' }
  const alertBody = (t: any, kind: string) => '[TFSPR 狀態提醒] PR ' + t.prId + '（外掛請求 ID：' + t.requestId + '）\n'
    + '原始請求 message ID：' + t.messageId + '；審核 chat：' + (t.chatId || '尚未回報') + '；偵測：' + ALERT_TEXT[kind] + '（' + iso() + '）。\n'
    + '這是中繼依 orca agent read 發出的提醒，不代表審核失敗，也不是新的審核請求。\n'
    + '1. 不得重新派發、不得另開審核 chat、不得自行審核或發布留言。\n'
    + '2. ' + (t.chatId ? '用 orca orchestration send --to bot:' + t.botId + ' --chat ' + t.chatId + ' --type question --subject ' + JSON.stringify('PR ' + t.prId + ' 狀態確認 · ' + t.requestId) + ' --body <問題> 追問審核 chat 的進度與結果。' : '先查自己的紀錄，以及 orca bot chats --bot ' + t.botId + ' --json 中標題含 ' + t.requestId + ' 的 chat；找到就追問它。確認從未建立審核 chat 時，回覆 failed 並說明，不要補建。') + '\n'
    + '3. 依事實對原始請求回覆：仍在審核 → reviewing（附 chatId）；等待確認 → needs_confirmation；已完成或無法完成 → completed／failed。沒有回應時不要猜測。\n'
    + '回覆方式：orca orchestration reply --id ' + t.messageId + ' --body-file <回覆檔>，第一行 [TFSPR-STATUS] ' + JSON.stringify({ schemaVersion: 2, requestId: t.requestId, phase: '<階段>', chatId: t.chatId || '<審核 chat ID>' }) + '；審核 chat 已回報的 JSON 原樣轉送（只補 chatId）。'
  const problem = (req: any, id: string) => {
    if (!req || typeof req !== 'object') return '請求檔無法讀取'
    if (req.requestId !== id) return '請求編號不一致'
    if (!UUID.test(String(req.botId))) return 'Bot ID 格式不正確'
    const PR_URL = prUrlPattern()
    if (!PR_URL) return '中繼設定缺少 TFS Collection 網址'
    const match = PR_URL.exec(String(req.prUrl))
    if (!match || String(req.prId) !== match[1]) return 'PR 網址不是公司 TFS 的 PR 網址'
    if (!Number.isFinite(Date.parse(req.expiresAt))) return '缺少有效期限'
    return ''
  }
  const finish = (id: string, result: any) => {
    writeJson(p('results', id + '.json'), { requestId: id, at: iso(), ...result })
    try { fs.renameSync(p('claimed', id + '.json'), p('done', id + '.json')) } catch {}
    try { fs.rmSync(p('claimed', id + '.body.txt'), { force: true }) } catch {}
    preserve(id)
  }

  // A request claimed by a relay that stopped mid-send has an unknown outcome: never resend it.
  for (const file of fs.readdirSync(p('claimed'))) {
    if (!/^[0-9a-f-]{36}\.json$/.test(file)) continue
    const id = file.slice(0, -5), previous = readJson(p('results', id + '.json'))
    if (!previous || previous.state === 'sending') { finish(id, { state: 'unknown', reason: '中繼在送出途中中斷，無法確認 Bot 是否收到；不會自動重送，請到 Bot chat 確認。' }); log('請求 ' + id.slice(0, 8) + ' 結果不明（中繼曾中斷），不重送。') }
    else try { fs.renameSync(p('claimed', file), p('done', file)) } catch {}
  }

  async function processQueue() {
    const files = fs.readdirSync(p('queue')).filter((f: string) => /^[0-9a-f-]{36}\.json$/.test(f)).sort()
    for (const file of files) {
      try { fs.renameSync(p('queue', file), p('claimed', file)) } catch { continue }
      lastActivity = Date.now()
      const id = file.slice(0, -5), req = readJson(p('claimed', file)), reason = problem(req, id)
      if (reason) { finish(id, { state: 'rejected', reason }); log('拒絕請求 ' + id.slice(0, 8) + '：' + reason); continue }
      if (Date.parse(req.expiresAt) < Date.now()) { finish(id, { state: 'expired', reason: '請求已逾時，未送出（不會晚送）。' }); log('PR ' + req.prId + ' 請求逾時，未送出。'); continue }
      writeJson(p('results', id + '.json'), { requestId: id, at: iso(), state: 'sending' })
      preserve(id)
      const briefFile = p('briefs', id + '.md'), bodyFile = p('claimed', id + '.body.txt')
      fs.writeFileSync(briefFile, brief(req), 'utf8')
      fs.writeFileSync(bodyFile, homeBody(req, briefFile), 'utf8')
      log('送出 PR ' + req.prId + ' 給 Bot Home Chat…')
      const r = await run(['orchestration', 'send', '--to', 'bot:' + req.botId, '--type', 'handoff', '--subject', 'PR ' + req.prId + ' Code Review', '--body-file', bodyFile, '--json'])
      if (r.code === 0 && r.json && r.json.ok === true) {
        const messageId = String(r.json.result?.messageId || r.json.result?.message?.id || '')
        finish(id, { state: 'accepted', messageId, orcaRequestId: String(r.json.id || ''), note: String(r.json.result?.next || '').slice(0, 500) })
        if (MSG.test(messageId)) {
          awaiting.set(messageId, id)
          writeJson(trackFile(id), { requestId: id, messageId, botId: req.botId, botName: String(req.botName || ''), prId: req.prId, prUrl: req.prUrl, sentAt: iso(), chatId: '', state: '', fingerprint: '', lastChangeAt: iso(), idleSince: null, lastCheckAt: null, lastLookupAt: null, escalatedAt: null, alerts: [], timedOutAt: null })
        }
        log('PR ' + req.prId + '：Orca 已接受（' + messageId + '）。')
      } else if (r.code === 'timeout' || (!r.json && r.code !== 0)) {
        finish(id, { state: 'unknown', reason: 'Orca CLI 逾時或沒有回傳結果，無法確認是否送出；不會自動重送。', detail: r.text })
        log('PR ' + req.prId + '：結果不明，不重送。')
      } else {
        finish(id, { state: 'failed', code: String(r.json?.error?.code || r.code), reason: String(r.json?.error?.message || r.text || 'Orca CLI 拒絕送出').slice(0, 500) })
        log('PR ' + req.prId + '：送出失敗（' + String(r.json?.error?.code || r.code) + '）。')
      }
    }
  }

  const chatIdOf = (value: any) => { const s = String(value || '').replace(/^orca_session_id:/i, ''); return UUID.test(s) ? s.toLowerCase() : '' }
  /** Keeps a final structured result apart from the reply text; one entry per reply, never trimmed or cut. */
  const MAX_REPORTS = 10
  const saveReport = (id: string, item: any): string => {
    const file = p('reports', id + '.json'), list = (readJson(file) || []).filter((x: any) => x && typeof x.replyId === 'string')
    if (list.some((x: any) => x.replyId === item.replyId)) return ''
    if (list.length >= MAX_REPORTS) return 'too_many_reports'
    writeJson(file, [...list, item]); return ''
  }
  // Answers arrive as mail to this terminal; payload.requestId is the messageId of our send (or of a reminder).
  async function collectMail() {
    const r = await run(['orchestration', 'check', '--json'])
    const messages = r.json && r.json.ok === true && Array.isArray(r.json.result?.messages) ? r.json.result.messages : []
    for (const m of messages) {
      let key = MSG.test(String(m?.payload?.requestId || '')) ? String(m.payload.requestId) : 'unmatched'
      if (aliases.has(key)) key = aliases.get(key) as string
      // The status is parsed from the whole body before the text is shortened; its JSON never stays in the text.
      const parsed = parseStatus ? parseStatus(String(m.body || '')) : { status: null, text: String(m.body || ''), error: '' }
      const status: any = parsed.status, body = parsed.text
      if (status && !PHASES.includes(status.phase)) continue
      if (status && readJson(p('results', status.requestId + '.json'))?.messageId !== key) key = 'unmatched'
      const file = p('replies', key + '.json'), list = readJson(file) || []
      if (list.some((x: any) => x.id === m.id)) continue
      const at = iso(), { review, failureReason, ...fields } = status || ({} as any)
      // Only a final answer of the request this message belongs to is kept as its structured result.
      if (status && key !== 'unmatched' && FINAL.includes(status.phase) && (review || failureReason) && m.id) {
        const error = saveReport(status.requestId, { replyId: String(m.id), requestId: status.requestId, phase: status.phase, receivedAt: at, ...(review ? { review } : { failureReason }) })
        if (error) { fields.reportError = error; log('PR 回報 ' + String(m.id).slice(0, 12) + '：結構化結果數量超過上限，未保存。') }
      }
      if (parsed.error || fields.reportError) log('回覆 ' + String(m.id || '').slice(0, 12) + ' 的結構化回報無法使用（' + (parsed.error || fields.reportError) + '），保留已知狀態，不產生審核結果。')
      list.push({ id: String(m.id || ''), type: String(m.type || ''), subject: String(m.subject || '').slice(0, 300), body: body.slice(0, 4000), at, ...fields, ...(parsed.error ? { statusError: parsed.error } : {}) })
      writeJson(file, list.slice(-30)); lastActivity = Date.now()
      if (status && key !== 'unmatched') {
        const t = readJson(trackFile(status.requestId))
        if (t) {
          if (status.chatId) t.chatId = status.chatId
          // Home Chat answered with a decisive phase: the reminder episode is over.
          if (status.phase !== 'accepted' && status.phase !== 'reviewing') t.escalatedAt = null
          writeJson(trackFile(status.requestId), t)
        }
        if (FINAL.includes(status.phase) && awaiting.get(key) === status.requestId) awaiting.delete(key)
      }
      if (status && key !== 'unmatched') preserve(status.requestId)
      log('收到 Bot 回覆（' + key + '）。')
    }
  }

  /** Writes the system timeout once. It is a failed phase marked system, which a later real answer replaces. */
  function timeout(t: any, reason: string) {
    const file = p('replies', t.messageId + '.json'), list = readJson(file) || []
    const id = 'system-timeout-' + t.requestId
    if (!list.some((x: any) => x.id === id)) list.push({ id, type: 'system', subject: '', body: 'Bot 回報逾時：' + reason + '。這是中繼的系統判定，不代表 Bot 審核失敗；之後收到真實結果時會以真實結果為準，未自動重新派發。', at: iso(), requestId: t.requestId, phase: 'failed', system: 'timeout' })
    writeJson(file, list.slice(-30))
    t.timedOutAt = iso(); writeJson(trackFile(t.requestId), t)
    preserve(t.requestId)
    log('PR ' + t.prId + '：Bot 回報逾時（' + reason + '），仍會接收晚到的結果。')
  }
  async function remind(t: any, kind: string) {
    const key = kind + ':' + (t.fingerprint || '-')
    // A reminder Orca refused was never delivered: it neither deduplicates nor counts, and is tried again on the next watch.
    const kept = t.alerts.filter((a: any) => a.state !== 'failed')
    if (kept.some((a: any) => a.key === key) || kept.length >= MAX_ALERTS) return
    t.alerts = t.alerts.filter((a: any) => !(a.key === key && a.state === 'failed'))
    // Persist before sending: a relay that stops mid-send never sends the same reminder again.
    t.alerts.push({ key, kind, at: iso(), messageId: '', state: 'sending' })
    writeJson(trackFile(t.requestId), t)
    const file = p('tracking', t.requestId + '.alert.txt')
    fs.writeFileSync(file, alertBody(t, kind), 'utf8')
    const r = await run(['orchestration', 'send', '--to', 'bot:' + t.botId, '--type', 'question', '--subject', '[TFSPR 狀態提醒] PR ' + t.prId + ' · ' + t.requestId, '--body-file', file, '--json'])
    try { fs.rmSync(file, { force: true }) } catch {}
    const a = t.alerts[t.alerts.length - 1], messageId = String(r.json?.result?.messageId || r.json?.result?.message?.id || '')
    // Same rule as sending a request: no answer at all is unknown (never resent); an answer that is not ok is a failure.
    a.state = r.code === 0 && r.json?.ok === true ? 'sent' : r.code === 'timeout' || (!r.json && r.code !== 0) ? 'unknown' : 'failed'
    if (MSG.test(messageId)) { a.messageId = messageId; aliases.set(messageId, t.messageId) }
    // The 60-minute reminder rule starts only from a reminder Orca accepted.
    if (a.state === 'sent' && (!t.escalatedAt || !kept.length)) t.escalatedAt = a.at
    if (a.state === 'failed') a.error = String(r.json?.error?.code || r.code).slice(0, 100)
    writeJson(trackFile(t.requestId), t)
    log('PR ' + t.prId + '：' + (a.state === 'sent' ? '已提醒 Home Chat（' + ALERT_TEXT[kind] + '）。' : a.state === 'unknown' ? '提醒 Home Chat 的結果不明，不重送。' : '提醒 Home Chat 失敗（' + a.error + '），下次狀態查詢再試。'))
  }
  const fingerprintOf = (entries: any[]) => crypto.createHash('sha1').update(JSON.stringify(entries.map((e: any) => [e && e.kind, e && e.role, e && e.name, e && e.state, String((e && e.text) || '').slice(0, 400)]))).digest('hex').slice(0, 16)

  /** Once a minute: only requests still waiting for a final answer; agent read decides the chat state. */
  async function watch() {
    const now = clock(), chatless: any[] = []
    for (const [messageId, id] of [...awaiting]) {
      if (hasFinal(messageId, id)) { awaiting.delete(messageId); continue }
      const t = readJson(trackFile(id))
      if (!t) continue
      if (now - Date.parse(t.sentAt) >= REPLY_WAIT_MS) { if (!t.timedOutAt) timeout(t, '送出後 24 小時內沒有收到最終結果'); awaiting.delete(messageId); continue }
      if (t.timedOutAt) continue
      // 0.4.4 started this timer before sending; a record whose reminders all failed has nothing to time out from.
      if (t.escalatedAt && t.alerts.some((a: any) => a.state !== 'failed') && now - Date.parse(t.escalatedAt) >= ESCALATION_MS) { timeout(t, '提醒 Home Chat 追問後 60 分鐘仍沒有最終結果'); continue }
      const last = own(messageId, id).filter((r: any) => !r.system).pop()
      // Waiting for the person to confirm a re-review is not an anomaly.
      if (last && last.phase === 'needs_confirmation') { if (t.state !== 'waiting_user') { t.state = 'waiting_user'; t.idleSince = null; writeJson(trackFile(id), t) } continue }
      if (!t.chatId) { chatless.push(t); continue }
      const r = await run(['agent', 'read', 'orca_session_id:' + t.chatId, '--limit', '6', '--json'])
      let state = ''
      if (r.json && r.json.ok === true && r.json.result) {
        const entries = Array.isArray(r.json.result.entries) ? r.json.result.entries : [], fp = fingerprintOf(entries)
        if (fp !== t.fingerprint) { t.fingerprint = fp; t.lastChangeAt = iso(now) }
        const lastEntry = entries[entries.length - 1]
        state = r.json.result.state === 'working' ? 'working' : lastEntry && lastEntry.kind === 'error' ? 'error' : 'ended'
      } else if (r.json && r.json.error && r.json.error.code === 'agent_unknown') { state = 'missing'; t.fingerprint = 'missing' }
      else { t.lastCheckAt = iso(now); t.checkError = r.text.slice(0, 200); writeJson(trackFile(id), t); continue } // Orca busy or restarting: try next minute.
      t.state = state; t.lastCheckAt = iso(now); delete t.checkError
      if (state === 'working') t.idleSince = null
      else if (!t.idleSince) t.idleSince = iso(now)
      writeJson(trackFile(id), t)
      if (state === 'working' && now - Date.parse(t.lastChangeAt) >= STALL_MS) await remind(t, 'stalled')
      else if (state !== 'working' && now - Date.parse(t.idleSince) >= ENDED_GRACE_MS) await remind(t, state)
    }
    // Home Chat has not reported the review chat: look it up by the request ID in its title, from 2 minutes after sending, at most every 5 minutes per request.
    const due = chatless.filter(t => now - Date.parse(t.sentAt) >= 2 * 60000 && (!t.lastLookupAt || now - Date.parse(t.lastLookupAt) >= LOOKUP_MS))
    for (const botId of [...new Set(due.map(t => t.botId))]) {
      const r = await run(['bot', 'chats', '--bot', botId, '--json'])
      const chats = r.json && r.json.ok === true && Array.isArray(r.json.result?.chats) ? r.json.result.chats : null
      for (const t of due.filter(x => x.botId === botId)) {
        t.lastLookupAt = iso(now)
        // Several chats carrying this request ID (e.g. Home Chat reopened one): the latest one wins.
        const hits = (chats || []).filter((c: any) => chatIdOf(c && c.id) && String(c.title || '').includes(t.requestId)).sort((a: any, b: any) => (Number(b.lastActivityAt) || 0) - (Number(a.lastActivityAt) || 0))
        if (hits.length) { t.chatId = chatIdOf(hits[0].id); t.lastChangeAt = iso(now); log('PR ' + t.prId + '：依標題找到審核 chat。') }
        writeJson(trackFile(t.requestId), t)
        if (!t.chatId && chats) {
          const lastAt = Math.max(Date.parse(t.sentAt), ...own(t.messageId, t.requestId).map((x: any) => Date.parse(x.at) || 0))
          if (now - lastAt >= STALL_MS) await remind(t, 'no_chat')
        }
      }
    }
  }

  const stop = (state: string) => { if (stopping) return; stopping = true; beat(state); release(); try { history?.close?.() } catch {} }
  process.on('exit', () => stop('stopped'))
  process.on('SIGINT', () => { stop('stopped'); process.exit(0) })
  process.on('SIGTERM', () => { stop('stopped'); process.exit(0) })

  // The relay ends with its terminal. Node is a console program and is ended with the console; Orca.exe run as Node
  // (v0.6.1) is a GUI program the console does not end, so the relay also watches the shell that started it.
  const shell = Number(process.ppid) || 0
  const shellGone = () => { if (shell <= 4) return false; try { process.kill(shell, 0); return false } catch (e: any) { return !(e && e.code === 'EPERM') } }
  log('TFSPR Bot 中繼 v' + VERSION + ' 已啟動（' + handle.slice(0, 13) + '…）。關閉此 terminal 即停止中繼；外掛需要時會再開啟。')
  let lastMail = 0, lastWatch = 0
  const tick = async () => {
    if (stopping) return
    if (!once && shellGone()) { stop('stopped'); process.exit(0) }
    history?.retry()
    beat('running', { watching: watching() })
    try { await processQueue() } catch (e: any) { log('處理佇列失敗：' + (e && e.message)) }
    if (once || Date.now() - lastMail > 10000) { lastMail = Date.now(); try { await collectMail() } catch {} }
    if (once || Date.now() - lastWatch >= WATCH_MS) { lastWatch = Date.now(); try { await watch() } catch (e: any) { log('狀態查詢失敗：' + (e && e.message)) } }
    if (once) { beat('running', { watching: watching() }); stop('stopped'); return }
    for (const [msg, id] of [...awaiting]) { const t = readJson(trackFile(id)), sent = Date.parse((t && t.sentAt) || (readJson(p('results', id + '.json')) || {}).at); if (Number.isFinite(sent) && clock() - sent >= REPLY_WAIT_MS + 60000) awaiting.delete(msg) }
    // Requests still waiting for a final answer keep the relay (and its mailbox) alive, also after a system timeout.
    if (Date.now() - lastActivity > idleMs && !awaiting.size && !fs.readdirSync(p('queue')).length) { log('閒置逾時，中繼結束。'); stop('idle'); return }
    setTimeout(tick, 1000)
  }
  void tick()
}

/** The script written to relay.cjs and run by Node in the relay terminal. `--once [--now <iso>]` is for tests. */
export function relayScript(): string {
  return "'use strict';\n// Generated by the TFS PR 清單 plugin. Rewritten on every relay start; do not edit.\n(" + relayMain.toString() + ")(process.argv[2], { once: process.argv[3] === '--once', now: process.argv[3] === '--once' ? process.argv[4] : undefined }, { json: (" + legacyStoreSource() + "), sqlite: (" + sqliteStoreSource() + ") }, (" + parseStatusReply.toString() + "));\n"
}

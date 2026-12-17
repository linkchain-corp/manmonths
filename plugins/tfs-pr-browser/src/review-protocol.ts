import { parseStatusReply } from './relay'

/**
 * v0.7.2 review protocol for the Orca CLI channel (both dispatch modes).
 *
 * - The brief is sent with `agent send` as the first and only user message of a new review chat. Its first line is the
 *   task mark `[TFSPR-REQ:<plugin request ID>]`, which lets the worker tell whether a send whose answer was lost
 *   already arrived (PoC phase 2 §5), and lets it check that a chat Home Chat reports really holds this task.
 * - The final result is one line of an assistant message: `[TFSPR-STATUS] <JSON>`, schemaVersion 2 (unchanged
 *   from v0.6.x, parsed by parseStatusReply), plus `prId` (required for CLI tasks) and `round`. The rest of the message
 *   is the full text for the person. v0.8.0: the line is either the first line (v0.7.x, Skill 1.0.0) or the last line
 *   of the message, so that the message can open with a sentence for the person (Orca's notification shows the start
 *   of the last reply). See markerLine.
 * - Home Chat mode adds one report from Home Chat:
 *   `[TFSPR-DELEGATED] {"schemaVersion":2,"requestId","childSessionId","childRequestId"}` (or `"error"`), after which the
 *   worker verifies the child chat itself (Bot, Home workspace, the exact brief, the request ↔ chat link) and tracks it.
 * - v0.7.2 acceptance: every status of a CLI task, final or not, must carry schemaVersion 2, this request ID, this PR and
 *   this round; only assistant messages after this task's own brief count; quoted text and other tasks never do.
 *
 * Only facts the worker knows itself (Bot ID, dispatch mode, Agent, Model, review round) are recorded from the task;
 * what the Bot says about them is checked, never trusted.
 */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const taskMark = (requestId: string) => '[TFSPR-REQ:' + requestId + ']'
export const DELEGATED = '[TFSPR-DELEGATED]'
/** initial = first review of this PR by this Bot here; rereview = a new version (送複審); repeat = same version again, confirmed. */
export type ReviewKind = 'initial' | 'rereview' | 'repeat'
export const roundOf = (kind: ReviewKind) => kind === 'initial' ? 'review' : 'rereview'
export const ROUND_TEXT: Record<string, string> = { review: '審核', rereview: '複審' }
export const chatTitle = (prId: number, kind: ReviewKind, requestId: string) => 'PR ' + prId + ' ' + ROUND_TEXT[roundOf(kind)] + ' · ' + requestId
/** A brief has to fit one Windows command line argument (32 767 characters) with room to spare. */
export const BRIEF_MAX = 12000

/**
 * v0.7.3: the official shared Skill as the worker found it in the Bot home when the task left the queue. `installed`:
 * the current official files are there (which never proves the AI loaded them); `fallback`: not installed, older,
 * changed or unknown, so the brief carries the complete v0.7.2 rules. A task without `skill` (queued by v0.7.2) keeps
 * the v0.7.2 text exactly, so a brief already sent or forwarded is still recognised.
 */
export type SkillUse = {
  state: 'installed' | 'fallback'; version?: string; status?: string
  /** Acceptance fix: how each agent that may read the review brief reaches the files (`claude:link,codex:copy`), and why not. */
  agents?: string; reason?: string
}
export const SKILL_NAME = 'tfspr-review'
export type BriefTask = { requestId: string; prId: number; prUrl: string; sha: string; targetSha?: string; botId: string; botName: string; reviewKind: ReviewKind; reviewCheck?: 'none' | 'unavailable'; skill?: SkillUse
  /** v0.8.0: the Bot's review type (classification of the scope; the review itself follows SOUL.md). */
  reviewLabel?: string
  /** v0.8.0: the earlier review a re-review continues from (shown so the Bot checks those findings, not another Bot's scope). */
  basis?: { requestId: string; botName: string; reviewLabel?: string; sourceSha?: string; targetSha?: string; verdict?: string; at?: string }
  /**
   * v0.9.0 brief revision: 1 adds the rule against interactive tools. A task queued by an earlier version has none and
   * keeps its exact earlier text (a Home Chat delegation compares the child chat's brief with this text).
   * v0.9.2 revision 2: a continued chat re-reads the Bot's SOUL.md and MEMORY.md first (see continuationText).
   */
  briefRev?: number
  /** v0.9.0: this brief continues the review chat of an earlier review of the same PR by the same Bot. */
  continuation?: { previousRequestId: string; count: number; limit: number } }
const hex40 = (v: unknown) => /^[0-9a-f]{40}$/i.test(String(v)) ? String(v).toLowerCase() : ''
const statusLine = (t: BriefTask, phase: string, extra?: any) => '[TFSPR-STATUS] ' + JSON.stringify({ schemaVersion: 2, requestId: t.requestId, prId: t.prId, round: roundOf(t.reviewKind), phase, ...(extra || {}) })

const RULES_FULL = '規則：requestId 與 prId 照抄上方，不得改寫。SHA 與時間填實際審核時從 TFS 取得的值，無法可靠取得填 null，不得未經確認照抄送出時 SHA。issues 為本次全部有效問題，每項一次、與 TFS 留言一致；severity 依 SOUL.md 判定（critical＝嚴重、high＝高、medium＝中、low＝低），category 為簡短分類（例如 安全性、邏輯、效能）。確定零問題才填 []，無法完整列出填 null。limitations 列未驗證事項，無則 []。'
/** With the current official Skill installed: the rules the validator checks stay, the details come from the Skill. */
const RULES_SHORT = '規則：requestId、prId、round 照抄上方，不得改寫。SHA 與時間填實際審核時從 TFS 取得的同一組值，無法可靠取得填 null，不得未經確認照抄送出時 SHA。severity 用 critical／high／medium／low（嚴重／高／中／低）；確定零問題 issues 才填 []，無法完整列出填 null；limitations 無則 []。其餘欄位與格式依 tfspr-review Skill。'
/** The optional fields line; an earlier brief revision keeps its exact earlier text (see BriefTask.briefRev). */
const optional = (rev?: number) => '可選填 reviewType（依 SOUL.md 的審核類型）與 skill（例如 "' + SKILL_NAME + '@' + (rev ? '1.2.0' : '1.1.0') + '"），外掛只記錄。'
/** The line every v0.7.3 brief carries: follow the official Skill; never the old relay Skill or flow. */
function skillLine(skill: SkillUse | undefined, who: 'review' | 'home'): string {
  if (!skill) return ''
  const legacy = '這是新版任務，不使用舊版 tfspr-review-relay Skill、orchestration send／reply 或中繼流程。'
  // Home Chat is an already open chat: it may not have loaded a Skill installed or updated after it started, so its
  // brief never depends on one (every delegation step is in the message); only the new review chat may rely on it.
  if (who === 'home') return '協議：本交辦訊息已列出全部步驟，依本訊息執行即可，不需要另外載入 Skill（已開啟的 Home Chat 可能尚未載入新安裝或更新的 Skill）；審核 chat 會依交辦檔內容遵循官方共用審核 Skill「' + SKILL_NAME + '」。' + legacy + '\n'
  const part = '審核協議與結果回報格式'
  if (skill.state === 'installed') return '協議：必須遵循官方共用審核 Skill「' + SKILL_NAME + '」' + (skill.version ? '（本 Bot 已安裝 ' + skill.version + '，協議 schemaVersion 2）' : '') + '的' + part + '；審核範圍、專業重點與判斷標準仍依你的 SOUL.md。本訊息的任務資料與指令優先於 Skill。若本 chat 讀不到這個 Skill，仍依本訊息的回報格式與規則完成，並在 limitations 註明「未載入 tfspr-review」。' + legacy + '\n'
  return '協議：本任務遵循官方共用審核 Skill「' + SKILL_NAME + '」的' + part + '；本 Bot 尚未安裝最新版、審核 chat 的 Agent 不一定讀得到，或無法確認，下列步驟與回報規則已完整列出，依本訊息即可完成；審核範圍仍依你的 SOUL.md。' + legacy + '\n'
}

/** The review brief (same text in both modes). Task data, the reply protocol and safety limits only: review rules stay in SOUL.md. */
export function reviewBrief(t: BriefTask): string {
  const round = roundOf(t.reviewKind)
  const kind = t.reviewKind === 'repeat' ? '重新審核（同一版本；使用者已在外掛確認，允許本 Bot 對同一版本重新完整審核）'
    : t.reviewKind === 'rereview' ? '複審（PR 有新版本；仍完整審核整個 PR 的最終變更，並確認先前問題是否已修正）'
    : '審核' + (t.reviewCheck === 'none' ? '（外掛本機歷程沒有本 Bot 完成此版本的紀錄）' : t.reviewCheck === 'unavailable' ? '（外掛無法確認本機審核歷程）' : '')
  const workDir = '%TEMP%\\TFSPR-' + t.requestId
  const text = taskMark(t.requestId) + ' TFS PR ' + t.prId + ' ' + ROUND_TEXT[round] + '請求（由「TFS PR 清單」外掛經 Orca CLI 送出）\n'
    + '請依你的 SOUL.md 完整審核這個 TFS PR，範圍是整個 PR 的最終變更，不限新增 Commit；本 chat 直接審核，不另交辦、不另開 chat。\n'
    + skillLine(t.skill, 'review')
    + 'PR：' + t.prUrl + '\n'
    + '外掛請求 ID：' + t.requestId + '；PR 編號：' + t.prId + '；Bot：' + JSON.stringify(String(t.botName || '未提供')) + '（' + t.botId + '）\n'
    + '送出時 Source：' + (hex40(t.sha) || '未提供') + '、Target：' + (hex40(t.targetSha) || '未提供') + '（審核以 TFS 當下版本為準）\n'
    + '類型：' + kind + '\n'
    + (t.reviewLabel ? '審核範圍分類：' + t.reviewLabel + '（外掛的分類標示；實際審核範圍、重點與標準仍依你的 SOUL.md）\n' : '')
    + (t.basis && t.reviewKind !== 'initial' ? '前次審核：' + JSON.stringify(String(t.basis.botName || '未提供')) + (t.basis.reviewLabel ? '（' + t.basis.reviewLabel + '）' : '') + '，請求 ' + t.basis.requestId + (t.basis.at ? '，' + t.basis.at : '') + '，Source ' + (hex40(t.basis.sourceSha) || '未提供') + '、Target ' + (hex40(t.basis.targetSha) || '未提供') + (t.basis.verdict ? '，結論 ' + t.basis.verdict : '') + '。複審請確認該次審核在相同範圍內提出的問題是否已修正；其他 Bot 或其他審核範圍的結果不視為本次結論。\n' : '')
    + '工作目錄：clone、建置與暫存檔一律放在 ' + workDir + '（本次專用）；SOUL.md 指定其他位置時，改在該位置下建立 TFSPR-' + t.requestId + '。結束時刪除。\n'
    + '限制：不得修改原始碼、Commit、Push、投票或合併 PR；同一請求只發布一次結論。TFS 留言依 SOUL.md 原有格式發布；外掛協定標記、JSON、請求 ID 只寫在本 chat 的最終回覆，嚴禁寫入 TFS 留言或 PushNotification。\n'
    + (t.continuation ? continuationText(t) : '')
    + '執行：不要用背景指令、排程或「稍後再回覆」等待；所有工作（含建置、測試）在本回合完成後，才輸出最終結果。' + (t.briefRev ? '長時間的建置或測試也在前景執行到結束，不得轉到背景後先結束回合。不得使用 AskUserQuestion 等需要使用者在介面回答的互動式提問；需要使用者決定時，改回報 needs_confirmation 並在狀態行之前寫清楚要確認什麼。' : '') + '\n'
    + '回報：本 chat 最後一則回覆的第一行寫一句給使用者看的繁體中文摘要（會顯示在 Orca 通知，例如「PR #' + t.prId + ' ' + ROUND_TEXT[round] + '完成：需要修正（高 2、中 1）」或「PR #' + t.prId + ' 無法完成' + ROUND_TEXT[round] + '：<原因>」），接著是完整結果；最後一行單獨放單行 [TFSPR-STATUS] JSON（不放在引用或程式碼區塊裡，之後不再有文字）。只用下列其中一種：\n'
    + '- 已審核並發布（未通過也算）：' + statusLine(t, 'completed', { review: { conclusion: 'passed|changes_required', sourceSha: '<實際審核的完整 Source SHA>', targetSha: '<實際審核的完整 Target SHA>', reviewedAt: '<ISO 8601>', issues: [{ severity: 'critical|high|medium|low', category: '<問題分類>', title: '<一句繁中問題摘要>' }], limitations: [] } }) + '\n'
    + '- 無法完成（PR 無效、草稿、缺少工具或權限）：' + statusLine(t, 'failed', { failureReason: '<原因>', review: null }) + '\n'
    + '- 需使用者確認後才能繼續：' + statusLine(t, 'needs_confirmation') + '\n'
    + (t.skill?.state === 'installed' ? RULES_SHORT : RULES_FULL + (t.skill ? optional(t.briefRev) : '')) + '\n'
  return text
}

/**
 * v0.9.2 (brief revision 2) Orca loads SOUL.md and MEMORY.md only when a chat is created. A changed SOUL.md already makes
 * a new chat (soul_changed), but MEMORY.md is not hashed on purpose: the Bot itself writes it during reviews, so hashing it
 * would end nearly every continuation. A continued chat re-reads both files instead, so later rules in MEMORY.md apply.
 */
export const REREAD_TEXT = '開始審核前，必須重新讀取本 Bot Home 工作區根目錄的 SOUL.md 與 MEMORY.md（本 chat 建立後可能已修改；檔案不存在就略過），審核規則、重點與決定以檔案目前的內容為準，不要只依本 chat 先前載入的內容。'
/** v0.9.0 the continuation part of a brief sent to the review chat of an earlier review (chat-reuse.ts). */
function continuationText(t: BriefTask): string {
  const c = t.continuation!
  return '接續審核：本 chat 先前已處理過這個 PR（前次外掛請求 ' + c.previousRequestId + '；這是第 ' + c.count + ' 次接續' + (c.limit > 0 ? '，上限 ' + c.limit + ' 次' : '') + '）。這是新的請求，請求 ID 以本訊息為準；只回報本次請求 ID 的結果，不要重發或改寫前次的 [TFSPR-STATUS]。'
    + '必須重新從 TFS 讀取這個 PR 目前的 Source／Target SHA、變更、狀態與討論，以 TFS 當下資料為準，不得直接沿用前次結論；前次提出的問題只作為複審比對的依據。工作目錄使用本次請求的目錄，不沿用前次的暫存檔。\n'
    + ((t.briefRev || 0) >= 2 ? REREAD_TEXT + '\n' : '')
}

/**
 * Instructions for Home Chat (mode A). Home Chat decides Agent / Model / Effort by its SOUL.md, opens one review chat
 * under this same Bot in its Home workspace, sends the brief file unchanged, reports both IDs once and stops. It never
 * reviews, never waits for the result and never sends the final result on: the worker tracks the review chat directly.
 */
export function homeBrief(t: BriefTask, o: { briefFile: string; homeWorktreeId: string; agent: string; continueChatId?: string }): string {
  if (o.continueChatId) return homeContinueBrief(t, { briefFile: o.briefFile, chatId: o.continueChatId })
  return '[TFSPR-HOME:' + t.requestId + '] PR ' + t.prId + ' ' + ROUND_TEXT[roundOf(t.reviewKind)] + '交辦（由「TFS PR 清單」外掛經 Orca CLI 送出）\n'
    + 'PR：' + t.prUrl + '\n外掛請求 ID：' + t.requestId + '；Bot：' + JSON.stringify(String(t.botName || '未提供')) + '（' + t.botId + '）\n'
    + skillLine(t.skill, 'home')
    + '你只負責交辦，不自己審核、不改寫交辦檔、不等待或轉送審核結果（外掛會直接追蹤審核 chat）。依序執行：\n'
    + '1. 依你的 SOUL.md 決定審核 chat 的 agent、model、effort；SOUL.md 沒有規定時用 --agent ' + o.agent + '，不加 --model／--effort（--effort 必須搭配 --model）。\n'
    + '2. 在本 Bot 的 Home 工作區建立獨立審核 chat（不帶 --prompt）：orca agent launch --agent <agent> --worktree ' + o.homeWorktreeId + ' --surface chat [--model <model> [--effort <effort>]] --json，記下 result.outcome.sessionId。\n'
    + '3. 把交辦檔「' + o.briefFile + '」的完整內容（UTF-8，一字不改）當成訊息送出：orca agent send orca_session_id:<sessionId> <檔案內容> --json，記下 result.receipt.requestId。\n'
    + '4. 立刻回覆兩行後結束回合（不要等審核完成）。第一行給使用者看（會顯示在 Orca 通知）：已建立 PR #' + t.prId + ' 的' + ROUND_TEXT[roundOf(t.reviewKind)] + ' chat，交給「' + String(t.botName || '本 Bot') + '」' + ROUND_TEXT[roundOf(t.reviewKind)] + '中。第二行：' + DELEGATED + ' ' + JSON.stringify({ schemaVersion: 2, requestId: t.requestId, childSessionId: '<sessionId>', childRequestId: '<requestId>' }) + '\n'
    + '任一步失敗時回覆兩行：第一行「PR #' + t.prId + ' ' + ROUND_TEXT[roundOf(t.reviewKind)] + '交辦失敗：<原因>」；第二行：' + DELEGATED + ' ' + JSON.stringify({ schemaVersion: 2, requestId: t.requestId, error: '<錯誤代碼與原因>' }) + '。不要重試建立第二個 chat，也不要改用其他方式審核。\n'
    + '外掛協定 JSON 與請求 ID 只用於最後一行，不放在引用或程式碼區塊裡，不得寫入 TFS 或 PushNotification。'
}
/**
 * v0.9.0 Home Chat continuation (mode A + an existing review chat): Home Chat still hands the review over, but to the
 * review chat the plugin names (never a new one, never another chat); it reports that chat and its own send's request
 * ID as `[TFSPR-DELEGATED]`, and the plugin verifies both (the chat must be exactly the one named).
 */
function homeContinueBrief(t: BriefTask, o: { briefFile: string; chatId: string }): string {
  const round = ROUND_TEXT[roundOf(t.reviewKind)], c = t.continuation
  return '[TFSPR-HOME:' + t.requestId + '] PR ' + t.prId + ' ' + round + '交辦：接續原審核 chat（由「TFS PR 清單」外掛經 Orca CLI 送出）\n'
    + 'PR：' + t.prUrl + '\n外掛請求 ID：' + t.requestId + '；Bot：' + JSON.stringify(String(t.botName || '未提供')) + '（' + t.botId + '）\n'
    + '指定審核 chat：orca_session_id:' + o.chatId + (c ? '（前次外掛請求 ' + c.previousRequestId + '，第 ' + c.count + ' 次接續）' : '') + '\n'
    + skillLine(t.skill, 'home')
    + '你只負責交辦，不自己審核、不改寫交辦檔、不等待或轉送審核結果（外掛會直接追蹤審核 chat）。這次不建立新 chat，也不得改送其他 chat；agent、model、effort 沿用該 chat 建立時的設定。依序執行：\n'
    + '1. 把交辦檔「' + o.briefFile + '」的完整內容（UTF-8，一字不改）送到上面指定的審核 chat：orca agent send orca_session_id:' + o.chatId + ' <檔案內容> --json，記下 result.receipt.requestId。\n'
    + '2. 立刻回覆兩行後結束回合（不要等審核完成）。第一行給使用者看（會顯示在 Orca 通知）：已把 PR #' + t.prId + ' 的' + round + '交給原審核 chat，由「' + String(t.botName || '本 Bot') + '」接續' + round + '中。第二行：' + DELEGATED + ' ' + JSON.stringify({ schemaVersion: 2, requestId: t.requestId, childSessionId: o.chatId, childRequestId: '<requestId>' }) + '\n'
    + 'childSessionId 必須是上面指定的審核 chat ID。送出失敗（例如找不到該 chat、該 chat 正在執行或等待回應）時不要改建新 chat、不要重試，回覆兩行：第一行「PR #' + t.prId + ' ' + round + '交辦失敗：<原因>」；第二行：' + DELEGATED + ' ' + JSON.stringify({ schemaVersion: 2, requestId: t.requestId, error: '<錯誤代碼與原因>' }) + '。\n'
    + '外掛協定 JSON 與請求 ID 只用於最後一行，不放在引用或程式碼區塊裡，不得寫入 TFS 或 PushNotification。'
}

export type Entry = { kind: string; role: string; text: string }
/**
 * v0.8.0: a protocol line of an assistant message: its first line (v0.7.x) or its last non-empty line, starting with
 * `marker` itself (a quoted, indented-into-a-quote or fenced line never starts with it). `rest`: the other lines, the
 * text for the person. A marker anywhere else in the message never counts.
 */
export function markerLine(text: string, marker: string): { line: string; rest: string; body: string } | null {
  // v0.7.x first line: exactly as before (the body, and so the reply ID, of an old reply does not change).
  const t = String(text || '').replace(/^\ufeff/, '').trimStart()
  if (t.startsWith(marker)) { const k = t.search(/\r?\n/); return { line: (k < 0 ? t : t.slice(0, k)).trim(), rest: k < 0 ? '' : t.slice(k).replace(/^\r?\n/, ''), body: t } }
  const lines = t.replace(/\r\n?/g, '\n').split('\n')
  let j = lines.length - 1; while (j > 0 && !lines[j].trim()) j--
  if (j > 0 && lines[j].trimStart().startsWith(marker)) { const line = lines[j].trim(), rest = lines.slice(0, j).join('\n').replace(/\s+$/, ''); return { line, rest, body: line + '\n' + rest } }
  return null
}
const isUser = (e: Entry) => e.kind === 'message' && e.role === 'user'
const isAssistant = (e: Entry) => e.kind === 'message' && e.role === 'assistant'
/** Index of the first user message carrying `mark`, or -1 (not in the entries read). */
export const anchorOf = (entries: Entry[], mark: string) => entries.findIndex(e => isUser(e) && e.text.includes(mark))
export const homeMark = (requestId: string) => '[TFSPR-HOME:' + requestId + ']'

export type Delegation = { childSessionId: string; childRequestId: string }
export type DelegationFind = { found: Delegation | null; error: string; invalid: string; foreign: number }
/**
 * This request's delegation report in Home Chat: the first line of an assistant message after this task's Home brief
 * (when the brief is among the entries read), `[TFSPR-DELEGATED]` + one JSON object with schemaVersion 2, this request
 * ID and either both child IDs (UUIDs) or an error. Reports of other requests are counted as foreign; quoted text, the
 * user's brief (which shows the format) and malformed reports never count. Two different reports for this request are
 * a conflict (`invalid`), never a choice.
 */
export function findDelegation(entries: Entry[], requestId: string): DelegationFind {
  const id = requestId.toLowerCase(), anchor = anchorOf(entries, homeMark(requestId))
  const seen = new Map<string, { report?: Delegation; error?: string }>()
  let invalid = '', foreign = 0
  for (let i = anchor + 1; i < entries.length; i++) {
    const e = entries[i]
    if (!isAssistant(e)) continue
    const m = markerLine(e.text, DELEGATED)
    if (!m) continue
    const line = m.line.slice(DELEGATED.length).trim()
    let v: any
    try { v = JSON.parse(line) } catch { if (line.toLowerCase().includes(id)) invalid = invalid || 'delegation_invalid_json'; continue }
    if (!v || typeof v !== 'object' || Array.isArray(v)) { invalid = invalid || 'delegation_invalid_json'; continue }
    if (String(v.requestId || '').toLowerCase() !== id) { if (UUID_RE.test(String(v.requestId || ''))) foreign++; else if (line.toLowerCase().includes(id)) invalid = invalid || 'delegation_request_invalid'; continue }
    if (v.schemaVersion !== 2) { invalid = invalid || (v.schemaVersion === undefined ? 'delegation_schema_missing' : 'delegation_schema_unsupported'); continue }
    if (typeof v.error === 'string' && v.error.trim()) { const error = v.error.trim().slice(0, 300); seen.set('e:' + error, { error }); continue }
    const child = String(v.childSessionId || '').replace(/^orca_session_id:/i, '').toLowerCase(), req = String(v.childRequestId || '').toLowerCase()
    if (!UUID_RE.test(child)) { invalid = invalid || 'delegation_child_chat_invalid'; continue }
    if (!UUID_RE.test(req)) { invalid = invalid || 'delegation_child_request_invalid'; continue }
    if (child === req) { invalid = invalid || 'delegation_ids_identical'; continue }
    seen.set('r:' + child + '|' + req, { report: { childSessionId: child, childRequestId: req } })
  }
  const all = [...seen.values()]
  if (all.length > 1) return { found: null, error: '', invalid: 'delegation_conflict', foreign }
  if (all.length === 1) return all[0].error ? { found: null, error: all[0].error, invalid: '', foreign } : { found: all[0].report!, error: '', invalid: '', foreign }
  return { found: null, error: '', invalid, foreign }
}
/** Whether a user message of this chat carries this task's brief (the task mark and the full request ID). */
export const holdsBrief = (entries: Entry[], requestId: string) => entries.some(e => isUser(e) && e.text.includes(taskMark(requestId)))
/** Line endings, a BOM and trailing spaces never count as a change of the brief; anything else does. */
const normal = (s: string) => s.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n').map(l => l.replace(/[ \t]+$/, '')).join('\n').trim()
/** 'exact': a user message is this task's formal brief, unchanged; 'altered': it carries the mark but differs; 'missing'. */
export function briefState(entries: Entry[], requestId: string, brief: string): 'exact' | 'altered' | 'missing' {
  const want = normal(brief), own = entries.filter(e => isUser(e) && e.text.includes(taskMark(requestId)))
  return !own.length ? 'missing' : own.some(e => normal(e.text) === want) ? 'exact' : 'altered'
}

export type FinalResult = { status: any; text: string; replyId: string }
/**
 * v0.9.0 what makes two final results of one request the same result: phase, conclusion, SHA pair, issues (severity,
 * category, title, in any order), limitations and failure reason. Wording outside the status line does not count.
 */
export function resultSignature(s: any): string {
  const r = s?.review
  const issues = Array.isArray(r?.issues) ? r.issues.map((i: any) => [i?.severity, String(i?.category || '').trim(), String(i?.title || '').trim()].join('\u0001')).sort() : r?.issues ?? null
  const lim = Array.isArray(r?.limitations) ? r.limitations.map((l: any) => String(l).trim()).sort() : r?.limitations ?? null
  return JSON.stringify([s?.phase, r ? [r.conclusion, String(r.sourceSha || '').toLowerCase(), String(r.targetSha || '').toLowerCase(), issues, lim] : null, s?.phase === 'failed' ? String(s?.failureReason || '').trim() : null])
}
/**
 * Why a status of this request breaks the CLI protocol (any phase, final or not), or ''. schemaVersion must be 2, the
 * PR must be this task's, and the round must be this task's (審核 review / 複審 rereview).
 */
export function protocolError(s: any, task: { prId: number; round?: string }) {
  if (s.schemaVersion !== 2) return s.reportError === 'unsupported_schema' ? 'unsupported_schema' : 'schema_missing'
  if (!Number.isSafeInteger(s.prId)) return 'pr_missing'
  if (s.prId !== task.prId) return 'pr_mismatch'
  if (task.round) { if (!s.round) return 'round_missing'; if (s.round !== task.round) return 'round_mismatch' }
  return ''
}
/**
 * Looks for this task's result in a review chat's entries. Only assistant messages after this task's brief (when the
 * brief is among the entries read) whose first line is a status line count: the user's brief (which shows the format),
 * tool output and quoted text never do. Statuses of another request ID are counted as foreign and ignored. Every status
 * of this request, needs_confirmation included, must follow the protocol (protocolError). The first valid final status
 * wins; later ones (duplicates) are counted. `invalid`: why a status of this request was rejected (kept out of the
 * history) when no valid final was found.
 */
export function findResult(entries: Entry[], task: { requestId: string; prId: number; round?: string }, hash: (s: string) => string) {
  const id = task.requestId.toLowerCase(), anchor = anchorOf(entries, taskMark(task.requestId))
  let final: FinalResult | null = null, confirm = false, foreign = 0, duplicates = 0, invalid = ''
  const conflicts: FinalResult[] = []
  for (let i = anchor + 1; i < entries.length; i++) {
    const e = entries[i]
    if (!isAssistant(e)) continue
    const m = markerLine(e.text, '[TFSPR-STATUS]')
    if (!m) continue
    const body = m.body
    const parsed = parseStatusReply(body)
    if (parsed.error || !parsed.status) { if (body.toLowerCase().includes(id)) invalid = invalid || parsed.error || 'status_invalid'; continue }
    const s = parsed.status
    if (s.requestId !== id) { foreign++; continue }
    const why = protocolError(s, task)
    if (why) { invalid = invalid || why; continue }
    if (s.phase === 'needs_confirmation') { if (!final) confirm = true; continue }
    if (s.phase !== 'completed' && s.phase !== 'failed') continue
    if (s.reportError || (s.phase === 'completed' && !s.review) || (s.phase === 'failed' && !s.failureReason)) { invalid = invalid || s.reportError || 'result_incomplete'; continue }
    const replyId = 'cli-' + hash(id + '\n' + body).slice(0, 32)
    // v0.9.0: the first valid final result stays. A later one with the same result is a duplicate (ignored); a different
    // one is a conflict, kept for a person beside the first and never replacing it.
    if (final) { if (resultSignature(s) === resultSignature(final.status) || replyId === final.replyId || conflicts.some(c => c.replyId === replyId || resultSignature(c.status) === resultSignature(s))) duplicates++; else conflicts.push({ status: s, text: parsed.text, replyId }); continue }
    final = { status: s, text: parsed.text, replyId }
    confirm = false
  }
  return { final, confirm, foreign, duplicates, conflicts, invalid: final ? '' : invalid }
}

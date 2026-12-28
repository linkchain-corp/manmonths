import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync, renameSync, readdirSync, statSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { CliError, newOperationId, resolveBotTarget, UUID, READ_LIMIT_MAX, type OrcaCli, type BotTarget } from './orca-cli'
import { reviewBrief, homeBrief, findResult, findDelegation, briefState, holdsBrief, homeMark, chatTitle, roundOf, BRIEF_MAX, type ReviewKind, type Entry, type SkillUse, type FinalResult } from './review-protocol'
import { fitEntries, storeBytes, STORAGE_LIMIT } from './storage-fit'
import { bindingKey, collectionKey, planChat, chatBusy, skillTag, blockNote, fill, modelKey, NEW_CHAT_TEXT, CONFIRM_TEXT, REUSE_DEFAULT_LIMIT, type ChatStore, type ChatBinding, type Fingerprint, type ChatPolicy } from './chat-reuse'

/**
 * v0.7.2 review task engine: Worker → Orca CLI → Bot chat → tracking and validation → SQLite.
 *
 * The worker owns every step; the panel only asks for sends and shows states, so closing the panel or switching the
 * Orca project never stops a task. Each task is one plugin request ID with its own durable record (storage key
 * `cliTasks`, keyed by request ID); the per-PR dispatch ledgers the panel reads are mirrors of it.
 *
 * Rules (ORCA-BOT-COMMUNICATION-POC-PHASE2.md, v0.7.2 acceptance):
 * - Every attempt that may have a side effect (launch, send) is counted and written to storage BEFORE the CLI call;
 *   a write that lost to a newer one (e.g. a cancel) stops the attempt. Counters are never reset, across restarts.
 * - The operation ID is written before `agent launch`; every retry reuses it (`--retry-launch`), across restarts.
 * - The chat is launched without a prompt, its Bot ownership verified, then the brief goes out with `agent send`.
 * - A send is retried only after Orca answered that this attempt was not taken (`effectsApplied: false`), at most
 *   `sendAttempts` times in all. Any other outcome — no answer, an error without that proof, an attempt interrupted by a
 *   restart — may have reached the chat: the chat is read for the task mark; found = sent; not found = send_unknown,
 *   for a person. Empty reads, a chat not working or empty places never prove "not sent".
 * - `agent wait` done / success only means the turn ended. A task completes only with a valid final status line of
 *   this request ID, PR and round in an assistant message, read while the chat is not working.
 * - Nothing is re-sent automatically; the old relay is never used as a fallback.
 */
export type TaskState = 'queued' | 'launching' | 'launched' | 'sending' | 'sent' | 'delegating' | 'delegated' | 'reviewing' | 'awaiting_result' | 'needs_confirmation' | 'validating' | 'saving' | 'completed' | 'failed' | 'needs_attention'
export const TERMINAL: TaskState[] = ['completed', 'failed']
/** States before anything may have reached Orca: refused or cancelled without side effects. */
export const PRE_SEND: TaskState[] = ['queued', 'launching', 'launched', 'sending']
/** States a dispatch slot is held in: the side-effect phases (launch, ownership check, send). */
export const DISPATCH_STATES: TaskState[] = ['launching', 'launched', 'sending']
/**
 * The Bot and settings a task was queued with (fixed: later setting changes never move a queued or sent task).
 * v0.8.0: `routeSource` is manual (a one-off choice) / repo / project / global; `rev` is the Bot profile's revision;
 * `reviewType` / `reviewLabel` the Bot's review type at that moment (classification, never the AI's own claim).
 */
export type Snapshot = { botId: string; botName: string; agent: string; model: string; effort: string; mode: 'direct' | 'home'; rev: number; routeSource: string; reviewType?: string; reviewLabel?: string }
/** v0.8.0 the earlier review a re-review continues from (same Bot, or a Bot of the same review type the person chose). */
export type Basis = { requestId: string; botId: string; botName: string; reviewType: string; reviewLabel: string; sourceSha: string; targetSha: string; verdict: string; at: string }
export type Attempts = {
  launch: number; send: number; errors: number; reads: number; sendChecks: number
  /** Ownership checks of a new chat, verifications of a delegation report, TFS reads for the SHA check. */
  verify?: number; delegation?: number; sha?: number
  /** Consecutive CLI errors of the current phase (reset by any successful CLI answer). */
  streak?: number
}
/** One send attempt, written as 'pending' before the CLI call and updated with what Orca answered. */
export type SendAttempt = { n: number; at: string; outcome: 'pending' | 'accepted' | 'refused' | 'lost' | 'error'; code?: string }
/** How the reported Source/Target SHA pair was checked (kept with the saved result). */
export type ShaCheck = 'sent' | 'current' | 'source_only' | 'missing'
/** v0.9.0 later final results of one request that differ from the first (kept beside it, never replacing it). */
export type StatusConflict = { firstReplyId: string; detectedAt: string; items: { replyId: string; phase: string; conclusion?: string; sourceSha?: string | null; targetSha?: string | null; issueTotal?: number | null; failureReason?: string; text: string; at: string }[]; resolvedAt?: string; resolution?: 'keep_first' }
export type CliTask = {
  comm: 2; requestId: string; prKey: string; prId: number; prUrl: string; sha: string; targetSha?: string; collection?: string; collectionId?: string; projectId?: string; repositoryId?: string
  botId: string; botName: string; mode: 'direct' | 'home'; snapshot: Snapshot; reviewKind: ReviewKind; reviewCheck?: 'none' | 'unavailable'; basis?: Basis
  /** Delivery as the older UI knows it: queued/sending (in flight), accepted (Orca took the brief), failed, unknown. */
  state: 'queued' | 'sending' | 'accepted' | 'failed' | 'unknown'
  task: TaskState; taskCode?: string; taskNote?: string; seq: number; at: string; updatedAt: string; chatMode: 'review'
  operationId?: string; homeWorktreeId?: string; chatId?: string; chatTitle?: string; orcaRequestId?: string
  homeChatId?: string; homeRequestId?: string; briefFile?: string
  launchState?: 'launching' | 'launched' | 'verified'; sendState?: 'sending' | 'sent' | 'unknown'; renamed?: boolean
  sends?: SendAttempt[]; sendConfirmedBy?: 'chat' | 'user'
  /** Home mode: the child request ID Home Chat reported, and whether Orca linked it to the child chat. */
  delegatedRequestId?: string; delegationCheck?: 'linked' | 'request_unlinked'
  shaCheck?: ShaCheck
  /** v0.7.3: the official Skill as found in the Bot home at preflight (decides the brief text; never "loaded"). */
  skill?: SkillUse
  /** v0.7.3 optional status fields the Bot reported (recorded only, never trusted for validation). */
  skillReported?: string; reviewType?: string
  lastWait?: { at: string; status: string; outcome?: string; turn?: string }; lastError?: { at: string; code: string; message: string }
  attempts: Attempts
  turnDoneAt?: string; deliveredAt?: string; trackFrom?: string; nextAt?: string; watch?: boolean; recovering?: boolean; duplicates?: number; foreign?: number
  /** needs_attention: when it started; cli_unavailable: the phase that continues once the CLI answers again. */
  attentionAt?: string; pausedFrom?: TaskState
  replies?: any[]; reports?: any[]; savedAt?: string; replyId?: string
  refreshedFor?: string; refreshError?: string; refreshTriedAt?: string; code?: string; reason?: string
  /**
   * v0.9.0 chat continuation (chat-reuse.ts). `chatPolicy`: the person's choice when sending ('new' = always a new chat).
   * `chatReuse`: whether this review continued the chat of an earlier one or created its chat; `reuseCount`: which
   * continuation it is (0 for a new chat); `newChatReason` / `newChatNote`: why a new chat was created; `bindingKey`:
   * the PR + Bot binding; `previousRequestId`: the review whose chat it continued; `soulHash`: the Bot's SOUL.md then.
   */
  chatPolicy?: ChatPolicy; chatReuse?: 'new' | 'reused';
  /** v0.9.0 Home Chat mode continuing a chat: the review chat the plugin told Home Chat to send to (verified against its report). */
  continueChatId?: string; reuseCount?: number; reuseLimitAt?: number; newChatReason?: string; newChatNote?: string; bindingKey?: string; previousRequestId?: string; soulHash?: string
  /** v0.9.0 brief revision (review-protocol BriefTask.briefRev); absent for tasks queued by an earlier version. */
  briefRev?: number
  /** v0.9.0 later final results of this request that differ from the first; `previousConflict`: those of the continued review. */
  statusConflict?: StatusConflict; previousConflict?: StatusConflict
  /**
   * v0.9.1 what the person confirmed (or was shown) before sending: a new chat and why, or continuing which chat. Checked
   * again right before the first side effect; anything else then stops the task (chat_plan_changed, nothing sent).
   * Absent for tasks of an earlier version (decided at dispatch as before).
   */
  chatExpect?: { kind: 'new' | 'reuse'; reason?: string; chatId?: string }
  /** v0.9.1 the person continued a chat whose Model / Effort could not be proven to match (recorded on the binding). */
  compatAccepted?: boolean
  /** v0.9.1 re-showing a continued chat's tab (never focused): opened / present (a tab was there) / off / unsupported / failed. */
  tab?: { state: 'opened' | 'present' | 'off' | 'unsupported' | 'failed'; at: string; code?: string; focused?: boolean }
  /** v0.9.1 the「回報 Home Chat」setting when the review was sent (a report also needs it still on when it is sent). */
  homeReport?: boolean
}
/** The current authoritative target of a task's PR (settings read by the worker itself), or why it cannot be read. */
export type TargetNow = { ok: true; snapshot: Snapshot } | { ok: false; code: string; message: string }
export type TaskDeps = {
  cli: OrcaCli
  storage: { get(key: string): Promise<any>; set(key: string, value: any): Promise<void> }
  /** The review history (SQLite / JSON) of the current data center, or undefined while it cannot be used. */
  history: () => { ingest(input: any, source?: string): boolean } | undefined
  /** Mirrors a task into the per-PR dispatch ledgers the panel reads. */
  mirror: (task: CliTask) => Promise<unknown>
  /** Re-reads the authoritative target (global Bot, routing, dispatch settings) for this PR. */
  targetOf: (task: CliTask) => Promise<TargetNow>
  /** The PR's current Source / Target SHA from TFS (one consistent read), or null when it cannot be read. */
  prVersion: (task: CliTask) => Promise<{ sourceSha: string; targetSha: string } | null>
  /** A reason no send may start now (data center switching), or ''. */
  paused: () => string
  /** v0.7.3: the official Skill in this Bot's home (read from disk at preflight); absent = brief as in v0.7.2. */
  skillOf?: (bot: { id: string; name: string; agent?: string }, homePath: string, mode: 'direct' | 'home') => SkillUse | Promise<SkillUse>
  /**
   * Acceptance fix: true while this Bot's Skill is being installed or updated. A task of that Bot waits in `queued`
   * (no slot held, nothing counted) and reads the Skill only after the operation ended; other Bots are not affected.
   * The Skill manager in turn refuses to update a Bot with active tasks (queued ones included).
   */
  skillBusy?: (botId: string) => boolean
  briefDir: string
  /**
   * v0.9.0 the PR + Bot ↔ chat bindings (SQLite `review_chats`), or undefined while none can be used (a JSON history, the
   * data center switching): then every review creates a new chat and says why. An engine built without `chats` keeps
   * the v0.8.7 behaviour (a new chat every time, nothing recorded about it).
   */
  chats?: () => ChatStore | undefined
  /** v0.9.0 continuations of one chat before a new one is created (0 = unlimited; default 5). */
  reuseLimit?: () => number | Promise<number>
  /** v0.9.0 sha256 of the Bot's SOUL.md in its home ('' when unreadable). */
  soulOf?: (homePath: string | undefined) => string
  /** v0.9.1 whether a continued chat's tab is shown again (setting; default on). Absent = never (background, as v0.9.0). */
  reopenTab?: () => boolean | Promise<boolean>
  /** v0.9.1 a review whose result was saved and closed (completed, or the Bot reported it could not review). Never throws into the engine. */
  onFinished?: (task: CliTask) => void
  now?: () => number
  log?: (m: string) => void
  timing?: Partial<typeof TIMING>
}
export const TASKS_KEY = 'cliTasks'
/**
 * v0.8.0 one review at a time per PR, whichever Bot: a task that may still run (anything not finished, except a
 * needs_attention that stopped before any side effect) blocks another one of the same PR. `hard`: still in progress or
 * watched by the worker (never overridden); the others (stopped after a send, waiting for a person) need an explicit
 * confirmation before a new review is created.
 */
export function prBlock(t: CliTask): 'hard' | 'confirm' | '' {
  if (!t || t.comm !== 2 || TERMINAL.includes(t.task)) return ''
  if (t.task !== 'needs_attention') return 'hard'
  if (!t.launchState && !t.sendState && !(t.attempts?.send)) return ''
  return t.watch || t.taskCode === 'send_unknown' ? 'hard' : 'confirm'
}
/**
 * Whether an existing task of the same PR keeps a new one of `botId` from being created. Another Bot's task blocks while
 * it may run (`hard`), or until the person confirms (`confirm`). The same Bot keeps the v0.7.x rule: a newer request
 * replaces one already sent (a new commit, a repeat), but never one still before its send, and one stopped after an
 * unconfirmed send only with the person's confirmation.
 */
export function blocks(x: CliTask, botId: string, allowConfirmed: boolean): boolean {
  const b = prBlock(x)
  if (!b) return false
  if (String(x.botId).toLowerCase() !== String(botId).toLowerCase()) return b === 'hard' || !allowConfirmed
  if (PRE_SEND.includes(x.task)) return true
  return x.task === 'needs_attention' && !allowConfirmed
}
const samePr = (a: { prKey?: string; prUrl?: string }, b: { prKey?: string; prUrl?: string }) => !!a.prUrl && a.prUrl === b.prUrl || !!a.prKey && a.prKey === b.prKey
/**
 * Every retry limit and time limit of the engine (docs/v0.7.2-通訊架構.md §2 has the table):
 * - preflightAttempts: transient errors resolving the Bot before anything is sent → then failed (nothing sent).
 * - launchAttempts: `agent launch` calls with the same operation ID → then launch_unknown.
 * - verifyAttempts / verifyMs: ownership checks of a new chat → then chat_owner_mismatch (brief not sent).
 * - sendAttempts: `agent send` calls in all; a second one only after Orca proved the first was not taken.
 * - sendCheckAttempts / sendCheckMs: chat reads for the task mark after an unconfirmed send (growing delay, for a
 *   message that shows late) → then send_unknown, still watched every slowWatchMs for attentionWatchMs.
 * - delegationGraceMs / delegationCheckAttempts: Home Chat's report and its verification.
 * - errorLimit: consecutive CLI errors while tracking → cli_unavailable (watched slowly, never resent).
 * - shaAttempts: TFS reads for the SHA check → sha_unverified (watched slowly).
 * - resultGraceMs, trackLimitMs: a turn without result; tracking in all.
 * - dispatchSlots: tasks in the side-effect phases (queued preflight, launching, launched, sending) at once. The CLI
 *   module separately limits Orca processes (createOrcaCli concurrency).
 */
export const TIMING = {
  waitSeconds: 20, pollMs: 1000, readFirstMs: 15000, readMaxMs: 300000, errorBaseMs: 5000, errorMaxMs: 300000,
  sendCheckMs: 8000, delegationGraceMs: 15 * 60000, resultGraceMs: 3 * 3600000, trackLimitMs: 24 * 3600000, slowWatchMs: 10 * 60000,
  attentionWatchMs: 24 * 3600000, watchMs: 15000, preflightAttempts: 3, launchAttempts: 5, verifyAttempts: 3, verifyMs: 2000,
  sendAttempts: 3, sendCheckAttempts: 4, delegationCheckAttempts: 5, errorLimit: 12, shaAttempts: 4, dispatchSlots: 2, keepDays: 7, keepMax: 300,
  /** A queued task looks again this often while its Bot's Skill is being installed or updated. */
  skillWaitMs: 1000,
  /** v0.8.0: a queued Home Chat task looks again this often while another hand-over of the same Bot runs. */
  homeWaitMs: 2000,
}
export const ATTENTION_TEXT: Record<string, string> = {
  target_changed: '排隊期間派送目標或設定已變更，未送出；請確認後重新送審。',
  target_unknown: '無法讀取目前的派送設定，未送出；請確認設定後重新送審。',
  operation_unverified: 'Orca 沒有保留外掛指定的建立 Chat 防重編號，已停止派送，避免重複建立 Chat。',
  launch_conflict: '建立 Chat 的防重編號與先前的請求衝突，未送出審核內容。',
  launch_unknown: '多次無法確認審核 Chat 是否已建立，未送出審核內容；不會再建立新 Chat。',
  chat_owner_mismatch: '新建的 Chat 無法確認屬於指定 Bot，未送出審核內容。',
  send_unknown: '無法確認審核內容是否已送達（Orca 沒有明確回覆）；不會自動重送。外掛會持續低頻檢查 Chat，找到審核內容就接續追蹤；也可以到 Bot chat 確認後選擇「已送達，接續追蹤」或「確認未送出」。',
  chat_missing: '找不到審核 Chat（可能已關閉），無法接續追蹤。',
  chat_fenced: '審核 Chat 的對話已被替換，無法確認結果。',
  delegation_missing: 'Home Chat 已結束回合，但沒有回報有效的交辦資訊（[TFSPR-DELEGATED]）；不會自動重送。',
  delegation_invalid: 'Home Chat 回報的審核 Chat 無法驗證（不屬於此 Bot、找不到本次正式審核內容，或請求 ID 不屬於該 Chat），未接續追蹤。',
  result_missing: 'AI 回合已結束，但沒有收到本次請求的最終審核結果。',
  result_invalid: '收到的審核狀態不符合協議（版本、請求 ID、PR 或審核輪次不符，或格式錯誤），未保存。',
  sha_mismatch: '回報的 Source／Target SHA 組合不是送出時的版本，也不是 TFS 確認的 PR 目前版本，未保存。',
  sha_unverified: '無法向 TFS 確認回報的 Source／Target SHA 組合，結果尚未保存；會低頻重試。',
  tracking_expired: '送出超過 24 小時仍沒有最終結果，已停止自動追蹤；可按「接續追蹤」再試。',
  wait_unproven: 'Orca 無法確認這次送出的回合（可能曾重新啟動），且 Chat 內容不足以判斷；不會自動重送。',
  cli_unavailable: 'Orca CLI 連續無法完成追蹤，已改為低頻重試；不會重送。',
  // v0.9.0 chat continuation: nothing was sent (a person decides; never queued automatically).
  chat_busy: blockNote('chat_busy', { state: 'working' }),
  previous_open: blockNote('previous_open'),
  previous_conflict: blockNote('previous_conflict'),
  chat_unverified: blockNote('chat_unverified'),
  // v0.9.1 the chat plan confirmed before sending no longer holds: nothing was sent; the person sends again and confirms.
  chat_plan_changed: '送出前確認的審核 Chat 安排已變更，未送出；請重新送審並確認。',
  chat_compat_unknown: '無法確認原審核 Chat 的 Model／Effort 與目前設定相容，未送出；請重新送審並選擇接續原 Chat 或建立新 Chat。',
  // The first final result is saved; later different ones are kept beside it for a person (never overwriting it).
  status_conflict: '同一個請求收到不一致的最終結果：已保存第一個有效結果，後續不同的結果另外保留，未自動覆蓋；請到審核 Chat 確認後按「確認採用第一個結果」。確認前不會接續這個 Chat。',
}
/** A turn that Orca merged into another request's turn (e.g. interrupted by an Orca restart) and left without this request's result. */
const SHARED_NOTE = '這次請求的 AI 回合被併入其他訊息的回合（例如 Orca 重新啟動中斷後），沒有本次請求的最終結果；不會當作完成、不會自動重送。外掛會持續低頻檢查，也可以到審核 Chat 確認。'
/** needs_attention states the worker keeps checking on its own (never by sending anything). */
const WATCHED = ['result_missing', 'result_invalid', 'wait_unproven', 'send_unknown', 'sha_unverified', 'cli_unavailable']
const isAttentionWatch = (code: string) => WATCHED.includes(code)
/** Send errors that no retry can fix, even when Orca says nothing was applied. */
const SEND_PERMANENT = ['agent_unknown', 'invalid_argument', 'request_mismatch', 'terminal_agent', 'selector_not_found']
/** Errors resolving the target before any side effect that may pass on their own. */
const TRANSIENT = ['timeout', 'no_cli', 'invalid_json', 'output_too_large', 'invalid_format']
const errorOf = (e: unknown) => ({ code: e instanceof CliError ? e.code : 'error', message: String((e as Error)?.message || '未知錯誤').slice(0, 300) })
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const ZERO: Required<Attempts> = { launch: 0, send: 0, errors: 0, reads: 0, sendChecks: 0, verify: 0, delegation: 0, sha: 0, streak: 0 }
/** v0.10.1 the task record could not be written to Orca storage (nothing of that step was kept). */
export type SaveIssue = { at: string; since: string; code: 'storage_full' | 'storage_write'; message: string; count: number }
const SAVE_TEXT = {
  storage_full: '外掛儲存空間不足，審核進度或結果尚未保存；外掛會自動重試，不會重送審核。請先處理其他需要確認或尚未結束的審核任務，以釋放空間。',
  storage_write: '無法寫入外掛儲存空間，審核進度或結果尚未保存；外掛會自動重試，不會重送審核。',
}
const isSaveError = (e: unknown) => e instanceof CliError && (e.code === 'storage_full' || e.code === 'storage_write')
const lower = (v: unknown) => /^[0-9a-f]{40}$/i.test(String(v ?? '')) ? String(v).toLowerCase() : ''

/** Serializes async work; each call runs after the previous one settles. */
function createLock() {
  let chain: Promise<unknown> = Promise.resolve()
  return <T>(fn: () => Promise<T>): Promise<T> => { const next = chain.then(fn, fn); chain = next.catch(() => {}); return next }
}
const clean = (v: unknown): any => JSON.parse(JSON.stringify(v ?? null))

/**
 * The SHA verdict of a reported review: Source and Target are one version. Accepted are the pair the task was sent
 * with, or the pair TFS gives now; never a mix (sent Source with current Target). An older TFS that gave no Target SHA
 * when sent (and none now) identifies the version by Source alone. A reported null SHA is "missing": saved as an
 * unverified review (the history then never counts it as the current version), unless its known half contradicts.
 */
export type ShaVerdict = { ok: true; check: ShaCheck } | { ok: false; code: 'sha_mismatch' | 'sha_unverified'; detail: string } | { ok: 'tfs' }
/**
 * v0.7.3: a task sent without a Target SHA no longer passes on its Source alone. Whenever the Bot reports a Target or
 * TFS can give one now, TFS decides: the reported pair must be the PR's current pair (a full Target confirmed by TFS);
 * a report missing one half is saved unverified (`missing`, never the current version). Only when TFS gives no Target
 * now either (an older TFS) does the Source alone identify the version (`source_only`, as before).
 */
export function shaVerdict(review: { sourceSha: string | null; targetSha: string | null }, sent: { sha?: string; targetSha?: string }, current?: { sourceSha: string; targetSha: string } | null): ShaVerdict {
  const was = { s: lower(sent.sha), t: lower(sent.targetSha) }, got = { s: lower(review.sourceSha), t: lower(review.targetSha) }
  const now = current === undefined ? undefined : current && lower(current.sourceSha) ? { s: lower(current.sourceSha), t: lower(current.targetSha) } : null
  const tfs = (): ShaVerdict | null => now === undefined ? { ok: 'tfs' } : !now ? { ok: false, code: 'sha_unverified', detail: 'TFS 讀取失敗' } : null
  const pair = (v: { s: string; t: string }) => got.s === v.s && got.t === v.t
  if (was.t) {
    if (got.s && got.t) {
      if (pair(was)) return { ok: true, check: 'sent' }
      const ask = tfs(); if (ask) return ask
      if (now!.t && pair(now!)) return { ok: true, check: 'current' }
      const mixed = got.s === was.s && got.t === now!.t || got.s === now!.s && got.t === was.t
      return { ok: false, code: 'sha_mismatch', detail: mixed ? '送出時與目前版本混合的組合' : !now!.t ? 'TFS 目前沒有 Target SHA，無法確認回報的組合' : '不是送出時或目前的版本' }
    }
    // Missing: the half that is known must still be the sent or the current one.
    const half = got.s ? 's' : got.t ? 't' : ''
    if (!half || got[half] === was[half]) return { ok: true, check: 'missing' }
    const ask = tfs(); if (ask) return ask
    return got[half] === now![half] ? { ok: true, check: 'missing' } : { ok: false, code: 'sha_mismatch', detail: (half === 's' ? 'Source' : 'Target') + ' SHA 不是送出時或目前的版本' }
  }
  // Sent without a Target SHA: nothing the Bot says about the Target can be checked against the send.
  if (!got.s && !got.t) return { ok: true, check: 'missing' }
  const ask = tfs(); if (ask) return ask
  const n = now!
  if (n.t) {
    // TFS has a full pair now: only that pair is a verified version; a half is unverified, anything else rejected.
    if (got.s && got.t) return pair(n) ? { ok: true, check: 'current' } : { ok: false, code: 'sha_mismatch', detail: got.s === was.s || got.s === n.s ? '送出時沒有 Target SHA，回報的 Target 不是 TFS 確認的目前版本（未經確認的混合組合）' : '不是送出時或目前的版本' }
    if (got.s) return got.s === was.s || got.s === n.s ? { ok: true, check: 'missing' } : { ok: false, code: 'sha_mismatch', detail: 'Source SHA 不是送出時或目前的版本' }
    return got.t === n.t ? { ok: true, check: 'missing' } : { ok: false, code: 'sha_mismatch', detail: 'Target SHA 不是 TFS 確認的目前版本' }
  }
  // An older TFS without Target SHA (then and now): the Source alone identifies the version.
  if (got.s) return got.s === was.s || got.s === n.s ? { ok: true, check: 'source_only' } : { ok: false, code: 'sha_mismatch', detail: 'Source SHA 不是送出時或目前的版本' }
  return { ok: true, check: 'missing' }
}

export function createTaskEngine(deps: TaskDeps) {
  const T = { ...TIMING, ...(deps.timing || {}) }
  const now = deps.now ?? Date.now
  const iso = () => new Date(now()).toISOString()
  const log = deps.log ?? (() => {})
  const lock = createLock()
  const timers = new Map<string, ReturnType<typeof setTimeout>>(), running = new Set<string>(), preflight = new Set<string>()
  /** v0.7.3: counting and taking a dispatch slot is one step (no two tasks can both see the last free slot). */
  const slotLock = createLock()
  let stopped = false
  const stats = { steps: 0, resumed: 0, completed: 0, failed: 0, attention: 0, staleWrites: 0, lastStepAt: '' }

  /** v0.10.1 tasks whose last write failed (this worker only): shown on the task until a write of it succeeds. */
  const saveIssues = new Map<string, SaveIssue>()

  // ---- Durable task records ------------------------------------------------------------------------------------
  const readAll = async (): Promise<Record<string, CliTask>> => { const v = await deps.storage.get(TASKS_KEY); return v && typeof v === 'object' && !Array.isArray(v) ? v : {} }
  /** A private copy: two steps (or a step and a cancel) never share one object, so the seq check always holds. */
  const get = async (id: string): Promise<CliTask | undefined> => { const t = (await readAll())[String(id).toLowerCase()]; return t ? clean(t) : undefined }
  /**
   * Writes a task unless a newer write of it exists (compare-and-set on `seq`), then drops old finished tasks (the
   * review history keeps them) and keeps the value under Orca's size limit (storage-fit.ts; unfinished tasks are never cut). `written: false` means another writer (a cancel, another step) got there first.
   */
  const put = (task: CliTask) => lock(() => putNow(task))
  /** put() without the lock, for callers already holding it. */
  async function putNow(task: CliTask) {
    const all = await readAll(), cur = all[task.requestId]
    if (cur && cur.seq > task.seq) { stats.staleWrites++; return { saved: cur, written: false } }
    task.seq = (cur?.seq ?? task.seq) + 1
    task.updatedAt = iso()
    all[task.requestId] = clean(task)
    const limit = now() - T.keepDays * 86400000
    const keep = Object.values(all).filter(t => !TERMINAL.includes(t.task) || Date.parse(t.updatedAt) >= limit).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    const active = keep.filter(t => !TERMINAL.includes(t.task)), done = keep.filter(t => TERMINAL.includes(t.task)).slice(0, Math.max(0, T.keepMax - active.length))
    const list = [...active, ...done].map(t => [t.requestId, t] as [string, CliTask])
    const kept = fitEntries(list, t => t.requestId === task.requestId || !TERMINAL.includes(t.task))
    try { await deps.storage.set(TASKS_KEY, clean(Object.fromEntries(kept))) } catch (e) {
      // Orca's own message goes to the log only; the size decides which of the two it is.
      const code = storeBytes(kept) > STORAGE_LIMIT ? 'storage_full' : 'storage_write', old = saveIssues.get(task.requestId)
      saveIssues.set(task.requestId, { at: iso(), since: old?.since ?? iso(), code, message: SAVE_TEXT[code], count: (old?.count ?? 0) + 1 })
      log('[TFSPR] 審核任務無法存檔（' + code + '）：' + errorOf(e).message)
      throw new CliError(SAVE_TEXT[code], code)
    }
    saveIssues.delete(task.requestId)
    return { saved: all[task.requestId], written: true }
  }
  /** Delivery state the per-PR ledger and the history keep for this task state. */
  const deliveryOf = (t: CliTask): CliTask['state'] => {
    if (t.task === 'queued') return 'queued'
    if (PRE_SEND.includes(t.task)) return 'sending'
    if (t.task === 'failed') return t.sendState === 'sent' ? 'accepted' : t.sendState === 'unknown' && t.taskCode !== 'send_not_delivered' ? 'unknown' : 'failed'
    // Nothing reached the chat unless a send was started: a created but unused chat is not a delivery.
    if (t.task === 'needs_attention') return t.sendState === 'sent' ? 'accepted' : t.sendState === 'unknown' || t.sendState === 'sending' ? 'unknown' : 'failed'
    return 'accepted'
  }
  /**
   * Applies changes and writes the task. Returns false when a newer write won: `t` is then the stored record and the
   * caller must not go on with a side effect (the next step re-reads the task).
   */
  async function commit(t: CliTask, changes: Partial<CliTask>): Promise<boolean> {
    const before = t.task
    Object.assign(t, changes)
    for (const k of Object.keys(changes) as (keyof CliTask)[]) if (changes[k] === undefined) delete t[k]
    t.state = deliveryOf(t)
    const held = t.task === 'failed' || t.task === 'needs_attention'
    if (held) { t.code = t.taskCode; t.reason = t.taskNote } else {
      delete t.code; delete t.reason; delete t.taskCode; delete t.pausedFrom; delete t.attentionAt; delete t.watch
      // A note of an attention state that was left behind no longer applies.
      if ((before === 'needs_attention' || before === 'failed') && !('taskNote' in changes)) delete t.taskNote
    }
    const { saved, written } = await put(t)
    for (const k of Object.keys(t)) delete (t as any)[k]
    Object.assign(t, clean(saved))
    if (!written) return false
    try { await deps.mirror(t) } catch (e) { log('[TFSPR] 任務狀態同步到清單失敗（' + errorOf(e).code + '）') }
    return true
  }
  const attention = async (t: CliTask, code: string, note?: string, extra: Partial<CliTask> = {}) => {
    const ok = await commit(t, { task: 'needs_attention', taskCode: code, taskNote: note || ATTENTION_TEXT[code] || code, watch: isAttentionWatch(code), recovering: undefined, attentionAt: iso(), ...extra })
    if (ok) stats.attention++
    return ok
  }
  const fail = async (t: CliTask, code: string, note: string, extra: Partial<CliTask> = {}) => {
    const ok = await commit(t, { task: 'failed', taskCode: code, taskNote: note.slice(0, 500), watch: undefined, recovering: undefined, nextAt: undefined, ...extra })
    if (ok) stats.failed++
    return ok
  }
  const noteError = (t: CliTask, e: unknown) => { const x = errorOf(e); t.lastError = { at: iso(), ...x }; t.attempts.errors++; t.attempts.streak = (t.attempts.streak || 0) + 1; return x }
  /** A successful CLI answer ends an error streak; true when there was one (the caller then writes the task). */
  const healthy = (t: CliTask) => { const was = !!t.attempts.streak; t.attempts.streak = 0; return was }
  const backoff = (n: number) => Math.min(T.errorMaxMs, T.errorBaseMs * 2 ** Math.max(0, Math.min(n - 1, 8)))
  /**
   * A CLI error while tracking (delegation, wait, read): retried with backoff; after `errorLimit` in a row the task
   * shows 需要確認 (cli_unavailable) and keeps retrying slowly from the same phase. Never a resend.
   */
  async function transient(t: CliTask, e: unknown, timeoutFast = false): Promise<number> {
    const x = noteError(t, e)
    if ((t.attempts.streak || 0) >= T.errorLimit) {
      if (t.task === 'needs_attention' && t.taskCode === 'cli_unavailable') { await commit(t, {}); return T.slowWatchMs }
      const from: TaskState = t.task === 'needs_attention' ? (t.pausedFrom || 'awaiting_result') : t.task
      await attention(t, 'cli_unavailable', 'Orca CLI 連續 ' + t.attempts.streak + ' 次無法完成追蹤（最後錯誤：' + x.code + '），已改為低頻重試；不會重送。', { pausedFrom: from })
      return T.slowWatchMs
    }
    await commit(t, {})
    return timeoutFast && x.code === 'timeout' ? T.pollMs : backoff(t.attempts.streak || 1)
  }
  /** Reads a chat: `small` entries first, all `agent read` allows (100) when `enough` is not met and older ones exist. */
  async function readWide(chat: string, small: number, enough: (entries: Entry[]) => boolean) {
    const r = await deps.cli.read(chat, small)
    if (!r.ok || !r.limited || small >= READ_LIMIT_MAX || enough(r.entries as Entry[])) return r
    return deps.cli.read(chat, READ_LIMIT_MAX)
  }

  // ---- Scheduling ---------------------------------------------------------------------------------------------
  function schedule(id: string, ms: number) {
    if (stopped) return
    const old = timers.get(id)
    if (old) clearTimeout(old)
    const timer = setTimeout(() => { timers.delete(id); void run(id) }, Math.max(0, ms))
    ;(timer as any).unref?.()
    timers.set(id, timer)
  }
  async function run(id: string) {
    if (stopped || running.has(id)) return
    running.add(id)
    let next: number | null = null
    try {
      const t = await get(id)
      if (!t || t.comm !== 2 || TERMINAL.includes(t.task) || (t.task === 'needs_attention' && !t.watch)) return
      stats.steps++; stats.lastStepAt = iso()
      next = await step(t)
    } catch (e) {
      log('[TFSPR] 審核任務步驟失敗（' + errorOf(e).code + '）')
      // v0.10.1 a failed write is retried more and more slowly (it was every 5 seconds without end).
      next = isSaveError(e) ? backoff(saveIssues.get(id)?.count ?? 1) : T.errorBaseMs
    } finally { running.delete(id) }
    if (next !== null) schedule(id, next)
  }

  // ---- Steps --------------------------------------------------------------------------------------------------
  /** The phase a watched needs_attention task continues in (it never sends anything). */
  const phaseOf = (t: CliTask): TaskState | 'watch_send' => {
    if (t.task !== 'needs_attention') return t.task
    if (t.taskCode === 'send_unknown') return 'watch_send'
    if (t.taskCode === 'cli_unavailable' && t.pausedFrom) return t.pausedFrom
    if (t.taskCode === 'sha_unverified') return 'validating'
    return 'awaiting_result'
  }
  /** One step of a task; returns the delay before the next step, or null when nothing more runs on its own. */
  async function step(t: CliTask): Promise<number | null> {
    t.attempts = { ...ZERO, ...(t.attempts || {}) }
    switch (phaseOf(t)) {
      case 'queued': return queued(t)
      case 'launching': return launching(t)
      case 'launched': return launched(t)
      case 'sending': return sending(t)
      case 'watch_send': return watchSend(t)
      case 'sent': case 'delegating': return t.mode === 'home' && !t.chatId ? delegating(t) : tracking(t)
      case 'delegated': case 'reviewing': return tracking(t)
      case 'awaiting_result': case 'needs_confirmation': return result(t)
      case 'validating': return validating(t)
      case 'saving': return saving(t)
      default: return null
    }
  }
  /** Tasks holding a dispatch slot now: in a side-effect phase (stored), or in the preflight of this worker. */
  async function slotsInUse() { return Object.values(await readAll()).filter(x => x && x.comm === 2 && DISPATCH_STATES.includes(x.task) && !preflight.has(x.requestId)).length + preflight.size }
  /**
   * Takes a slot for this task's preflight, or false when all are in use. The count and the claim run under one lock,
   * so concurrent tasks never pass the check together; the claim is released in queued()'s finally on every path
   * (sent on, failed, cancelled, needs attention, an exception). A task that went on to launching holds its slot
   * through its stored state instead.
   */
  const claimSlot = (id: string) => slotLock(async () => {
    if (preflight.has(id)) return true
    if (await slotsInUse() >= T.dispatchSlots) return false
    preflight.add(id)
    return true
  })

  /** Before the first side effect: the target and settings must still be the ones the task was queued with. */
  async function queued(t: CliTask): Promise<number | null> {
    if (deps.paused()) return 30000
    if (skillBusy(t.botId)) return T.skillWaitMs
    // v0.8.0: one Home Chat hand-over of a Bot at a time, so two briefs never interleave in its Home Chat (waits without a slot).
    if (t.mode === 'home' && await homeBusy(t)) return T.homeWaitMs
    if (!(await claimSlot(t.requestId))) return 1000
    try {
      const caps = await deps.cli.capabilities()
      if (!caps.ok) { await fail(t, 'orca_unsupported', caps.message || 'Orca CLI 不支援新版派送，未送出。'); return null }
      const now_ = await deps.targetOf(t)
      if (!now_.ok) { await attention(t, now_.code === 'target_unknown' ? 'target_unknown' : 'target_changed', now_.message); return null }
      const a = t.snapshot, b = now_.snapshot
      const changed = (['botId', 'mode', 'model', 'effort'] as const).filter(k => String(a[k] || '') !== String(b[k] || ''))
      if (changed.length) { await attention(t, 'target_changed', '排隊期間' + changed.map(k => ({ botId: '派送 Bot', mode: '派送方式', model: 'Model', effort: 'Effort' })[k]).join('、') + '已變更，未送出、也不會改送其他 Bot；請確認後重新送審。'); return null }
      let target
      try { target = await resolveBotTarget(deps.cli, t.botId) } catch (e) {
        const x = errorOf(e)
        if (TRANSIENT.includes(x.code) && t.attempts.errors < T.preflightAttempts) { noteError(t, e); await commit(t, {}); return backoff(t.attempts.errors) }
        await fail(t, x.code, x.message); return null
      }
      if (target.bot.agent !== a.agent) { await attention(t, 'target_changed', 'Bot「' + target.bot.name + '」的 Agent 已由 ' + a.agent + ' 變更為 ' + target.bot.agent + '，未送出；請確認後重新送審。'); return null }
      if (a.model) {
        let ok = false
        try { const list = await deps.cli.models(a.agent, target.homeWorktreeId); const m = list.find(x => x.id === a.model); ok = !!m && (!a.effort || m.efforts.includes(a.effort)) } catch (e) { await fail(t, 'model_check_failed', '無法確認 Model「' + a.model + '」是否可用（' + errorOf(e).message + '），未送出。'); return null }
        if (!ok) { await fail(t, 'model_unavailable', 'Model「' + a.model + '」' + (a.effort ? '或 Effort「' + a.effort + '」' : '') + '目前不可用，未送出；請到審核 Bot 設定重新選擇。'); return null }
      }
      // v0.7.3: which brief this task gets is decided once, here, and kept with the task (resends and checks reuse it).
      // A Skill operation of this Bot that started during the checks above: wait for it (the slot is released below).
      if (skillBusy(t.botId)) return T.skillWaitMs
      const skill = await skillUse(target, t.mode)
      if (skillBusy(t.botId)) return T.skillWaitMs
      // v0.9.0: continue the chat of this PR + Bot's last review, or create a new one (and say why). Decided here, right
      // before the first side effect, from the chat's own state in Orca; nothing is sent to a chat that is not idle.
      let chat: Partial<CliTask> = {}
      if (deps.chats) {
        const d = await decideChat(t, target, skill)
        if (d.kind === 'error') {
          if (t.attempts.errors < T.preflightAttempts) { noteError(t, d.error); await commit(t, {}); return backoff(t.attempts.errors) }
          await attention(t, 'chat_unverified', blockNote('chat_unverified') + '（' + errorOf(d.error).code + '）', { bindingKey: d.bindingKey || undefined }); return null
        }
        if (d.kind === 'block') { await attention(t, d.code, d.note, { bindingKey: d.bindingKey, ...(d.previousRequestId ? { previousRequestId: d.previousRequestId } : {}), ...(d.conflict ? { previousConflict: d.conflict } : {}) }); return null }
        // v0.9.1 never silently: a chat whose Model / Effort cannot be proven is continued only on the person's word.
        if (d.kind === 'ask') { await attention(t, 'chat_compat_unknown', d.note + ' ' + ATTENTION_TEXT.chat_compat_unknown, { bindingKey: d.bindingKey }); return null }
        // v0.9.1 what was confirmed before sending must still be what happens (a new chat and its reason, or that chat).
        const exp = t.chatExpect
        if (exp) {
          const same = d.kind === 'reuse' ? exp.kind === 'reuse' && exp.chatId === d.chatId : exp.kind === 'new' && exp.reason === d.reason
          if (!same) {
            const was = exp.kind === 'reuse' ? '接續原審核 Chat' : '建立新 Chat（' + (CONFIRM_TEXT[exp.reason || ''] || NEW_CHAT_TEXT[exp.reason || ''] || exp.reason || '') + '）'
            const is = d.kind === 'reuse' ? '接續原審核 Chat' : '建立新 Chat（' + (d.why || d.note) + '）'
            await attention(t, 'chat_plan_changed', '送出前確認的是「' + was + '」，派送前重新檢查變成「' + is + '」；原確認不沿用，未送出。請重新送審並確認。', { bindingKey: d.bindingKey || undefined }); return null
          }
        }
        if (d.kind === 'reuse') {
          const reused: Partial<CliTask> = { chatReuse: 'reused', reuseCount: d.count, reuseLimitAt: d.limit, previousRequestId: d.previousRequestId || undefined, bindingKey: d.bindingKey, soulHash: d.soulHash || undefined, newChatReason: undefined, newChatNote: undefined,
            homeWorktreeId: target.homeWorktreeId, botName: target.bot.name, sendState: undefined, compatAccepted: d.accepted || undefined, ...(skill ? { skill } : {}) }
          if (t.mode === 'home') {
            // Home Chat mode stays Home Chat mode: Home Chat sends the brief to the chat the plugin names and reports it
            // ([TFSPR-DELEGATED]); the review chat is tracked only after that report is verified to be exactly this chat.
            if (!target.homeChatId) { await fail(t, 'home_chat_missing', 'Bot「' + target.bot.name + '」沒有唯一的 Home Chat，無法以 Home Chat 主控方式交辦，未送出。'); return null }
            const next = { ...t, ...reused, continueChatId: d.chatId } as CliTask
            const file = writeBrief(next)
            await commit(t, { task: 'sending', ...reused, continueChatId: d.chatId, homeChatId: target.homeChatId, briefFile: file })
            return 0
          }
          // Direct mode: the brief goes straight to the existing review chat.
          await commit(t, { task: 'sending', chatId: d.chatId, ...reused })
          return 0
        }
        chat = { chatReuse: 'new', reuseCount: 0, newChatReason: d.reason, newChatNote: d.note, bindingKey: d.bindingKey || undefined, soulHash: d.soulHash || undefined }
      }
      if (t.mode === 'home') {
        if (!target.homeChatId) { await fail(t, 'home_chat_missing', 'Bot「' + target.bot.name + '」沒有唯一的 Home Chat，無法以 Home Chat 主控方式交辦，未送出。'); return null }
        const file = writeBrief({ ...t, ...(skill ? { skill } : {}) })
        // A cancel written meanwhile wins (compare-and-set): nothing is sent then.
        await commit(t, { task: 'sending', homeWorktreeId: target.homeWorktreeId, homeChatId: target.homeChatId, briefFile: file, sendState: undefined, botName: target.bot.name, ...(skill ? { skill } : {}), ...chat })
        return 0
      }
      // The operation ID is durable before the launch: a lost answer or a restart retries this same ID.
      await commit(t, { task: 'launching', launchState: 'launching', operationId: newOperationId(now()), homeWorktreeId: target.homeWorktreeId, botName: target.bot.name, ...(skill ? { skill } : {}), ...chat })
      return 0
    } finally { preflight.delete(t.requestId) }
  }
  /** Another task of the same Bot is handing over through its Home Chat right now (sent, report not verified yet). */
  async function homeBusy(t: CliTask) { return Object.values(await readAll()).some(x => x && x.comm === 2 && x.requestId !== t.requestId && String(x.botId).toLowerCase() === String(t.botId).toLowerCase() && x.mode === 'home' && (x.task === 'sending' || x.task === 'delegating')) }
  /** The Skill state for the brief; anything that cannot be read is a fallback (the complete v0.7.2 rules). */
  const skillBusy = (botId: string) => { try { return !!deps.skillBusy?.(botId) } catch { return false } }
  async function skillUse(target: { bot: { id: string; name: string; agent?: string }; homePath?: string }, mode: 'direct' | 'home'): Promise<SkillUse | undefined> {
    // No Skill source at all (an engine built without one): the v0.7.2 brief, unchanged.
    if (!deps.skillOf) return undefined
    if (!target.homePath) return { state: 'fallback', status: 'unknown' }
    try { const s = await deps.skillOf(target.bot, target.homePath, mode); return s && (s.state === 'installed' || s.state === 'fallback') ? s : { state: 'fallback', status: 'unknown' } } catch { return { state: 'fallback', status: 'unknown' } }
  }
  // ---- v0.9.0 chat continuation -------------------------------------------------------------------------------------
  const chatStore = (): ChatStore | undefined => { try { return deps.chats?.() } catch { return undefined } }
  const reuseLimit = async () => { try { const v = await deps.reuseLimit?.(); return Number.isInteger(v) && (v as number) >= 0 ? v as number : REUSE_DEFAULT_LIMIT } catch { return REUSE_DEFAULT_LIMIT } }
  const fingerprintOf = (t: CliTask, agent: string, skill: SkillUse | undefined, soulHash: string): Fingerprint => ({ agent, model: t.snapshot?.model || '', effort: t.snapshot?.effort || '', mode: t.mode, scopeType: t.snapshot?.reviewType || '', scopeLabel: t.snapshot?.reviewLabel || '', skill: skillTag(skill), soulHash })
  const conflictOf = (first: FinalResult, later: FinalResult[]): StatusConflict => ({ firstReplyId: first.replyId, detectedAt: iso(), items: later.slice(0, 10).map(c => ({ replyId: c.replyId, phase: String(c.status.phase), ...(c.status.review ? { conclusion: c.status.review.conclusion, sourceSha: c.status.review.sourceSha ?? null, targetSha: c.status.review.targetSha ?? null, issueTotal: Array.isArray(c.status.review.issues) ? c.status.review.issues.length : null } : {}), ...(c.status.failureReason ? { failureReason: String(c.status.failureReason).slice(0, 300) } : {}), text: c.text.slice(0, 2000), at: iso() })) })
  type ChatDecision =
    | { kind: 'new'; reason: string; note: string; why: string; bindingKey: string; soulHash: string; binding?: ChatBinding | null }
    | { kind: 'reuse'; chatId: string; count: number; limit: number; previousRequestId: string; bindingKey: string; soulHash: string; binding: ChatBinding; accepted?: boolean }
    | { kind: 'ask'; chatId: string; count: number; limit: number; note: string; previousRequestId: string; bindingKey: string; soulHash: string; binding: ChatBinding }
    | { kind: 'block'; code: string; note: string; bindingKey: string; soulHash: string; chatId: string; previousRequestId?: string; conflict?: StatusConflict; state?: string }
    | { kind: 'error'; error: unknown; bindingKey: string; soulHash: string }
  /**
   * Continue the bound chat, create a new one (with the reason), or stop (`block`: the chat is not idle, its previous
   * review is not closed, or that review's result is in conflict). Only reads: nothing is sent or changed in Orca.
   */
  async function decideChat(t: CliTask, target: BotTarget, skill: SkillUse | undefined): Promise<ChatDecision> {
    let soulHash = ''
    try { soulHash = deps.soulOf?.(target.homePath) || '' } catch {}
    const key = bindingKey(t)
    const fresh = (reason: string, note?: string, binding?: ChatBinding | null, why?: string): ChatDecision => ({ kind: 'new', reason, note: note || NEW_CHAT_TEXT[reason] || reason, why: why || CONFIRM_TEXT[reason] || note || NEW_CHAT_TEXT[reason] || reason, bindingKey: key, soulHash, binding })
    if (t.chatPolicy === 'new') return fresh('user_new')
    if (!key) return fresh('identity_incomplete')
    const store = chatStore()
    if (!store) return fresh('no_store')
    let b: ChatBinding | null
    try { b = store.get(key) } catch { return fresh('store_error') }
    const agentNow = target.bot.agent || t.snapshot.agent
    const plan = planChat(b, fingerprintOf(t, agentNow, skill, soulHash), await reuseLimit(), t.chatPolicy || 'auto')
    if (!plan.reuse && !plan.ask) return fresh(plan.reason, plan.note, b, plan.why)
    const block = (code: string, v: { state?: string; req?: string } = {}, extra: Partial<Extract<ChatDecision, { kind: 'block' }>> = {}): ChatDecision => ({ kind: 'block', code, note: blockNote(code, v), bindingKey: key, soulHash, chatId: plan.chatId, ...extra })
    // A review of this plugin on that chat that has not ended: never a second request on top of it.
    // (A Home Chat continuation names the chat in `continueChatId` until Home Chat's report is verified.)
    const open = Object.values(await readAll()).find(x => x && x.comm === 2 && x.requestId !== t.requestId && (x.chatId === plan.chatId || x.continueChatId === plan.chatId) &&!TERMINAL.includes(x.task) && !(x.task === 'needs_attention' && !x.sendState && !x.launchState && !x.attempts?.send))
    if (open) return open.taskCode === 'status_conflict' ? block('previous_conflict', { req: open.requestId }, { previousRequestId: open.requestId }) : block('previous_open', { req: open.requestId }, { previousRequestId: open.requestId })
    try {
      const caps = await deps.cli.capabilities()
      if (caps.features && (caps.features as any).botChatsAll === false) return fresh('cli_no_all', undefined, b)
    } catch {}
    try {
      const [c, sh] = await Promise.all([deps.cli.botChats(t.botId, true), deps.cli.show(plan.chatId)])
      if (!sh.ok) { if (['agent_unknown', 'selector_not_found'].includes(sh.error.code)) return fresh('chat_missing', undefined, b); throw new CliError(sh.error.message, sh.error.code) }
      const listed = c.chats.some(x => x.id === plan.chatId && !x.home), named = !c.bot || c.bot.toLowerCase() === target.bot.name.toLowerCase()
      // A closed chat shows no places (PoC 10b): only a place in another workspace says it is not this Bot's.
      if (!listed || !named || sh.places.some(p => p.worktreeId && p.worktreeId !== target.homeWorktreeId)) return fresh('chat_foreign', undefined, b)
      const r = await deps.cli.read(plan.chatId, READ_LIMIT_MAX)
      if (!r.ok) { if (r.error.code === 'agent_unknown') return fresh('chat_missing', undefined, b); if (r.error.code === 'fenced') return fresh('chat_fenced', undefined, b); throw new CliError(r.error.message, r.error.code) }
      // v0.9.1 the chat's own Agent as Orca reports it (the binding records what was asked for when it was created).
      const actual = String(r.agent || sh.places.find(p => p.agent)?.agent || '')
      if (actual && actual !== agentNow) return fresh('chat_agent', fill(NEW_CHAT_TEXT.chat_agent, { from: actual, to: agentNow }), b, fill(CONFIRM_TEXT.chat_agent, { from: actual, to: agentNow }))
      const busy = chatBusy(sh.places, r)
      if (busy) return block('chat_busy', { state: busy })
      // The previous review's result is checked again: the chat may have given a different final result since.
      if (b!.lastRequestId) {
        const f = findResult(r.entries as Entry[], { requestId: b!.lastRequestId, prId: t.prId }, sha256)
        const n = f.final ? f.conflicts.length : 0
        if (n && !(b!.resolvedRequestId === b!.lastRequestId && (b!.resolvedConflicts || 0) >= n)) {
          const conflict = conflictOf(f.final!, f.conflicts)
          try { deps.history()?.ingest({ requestId: b!.lastRequestId, comm: 2, prUrl: t.prUrl, prKey: t.prKey, prId: t.prId, botId: t.botId, snapshot: t.snapshot, updatedAt: iso(), statusConflict: conflict }, 'cli-v2') } catch {}
          return block('previous_conflict', { req: b!.lastRequestId }, { previousRequestId: b!.lastRequestId, conflict })
        }
      }
      if (plan.ask) return { kind: 'ask', chatId: plan.chatId, count: plan.count, limit: plan.limit, note: plan.note, previousRequestId: b!.lastRequestId, bindingKey: key, soulHash, binding: b! }
      return { kind: 'reuse', chatId: plan.chatId, count: plan.count, limit: plan.limit, previousRequestId: b!.lastRequestId, bindingKey: key, soulHash, binding: b!, ...(plan.accepted ? { accepted: true } : {}) }
    } catch (e) { return { kind: 'error', error: e, bindingKey: key, soulHash } }
  }
  /**
   * Records which chat this PR + Bot continues next time, once the brief reached the chat: a new chat replaces the
   * binding (keeping the chat it replaced and why); a continuation counts up. A failure here never stops the review.
   */
  function bindChat(t: CliTask) {
    if (!deps.chats || !t.bindingKey || !t.chatReuse || !UUID.test(String(t.chatId))) return
    const store = chatStore()
    if (!store) return
    try {
      const cur = store.get(t.bindingKey), at = iso()
      if (t.chatReuse === 'reused') {
        // The binding moved to another chat meanwhile (another review created one): that newer binding stays.
        // v0.9.1 a continuation the person accepted although its Model / Effort could not be proven: remembered for exactly
        // this setting, so the same combination is not asked again (a different one is).
        if (cur && cur.chatId === t.chatId) store.put({ ...cur, reuseCount: Math.max(cur.reuseCount, t.reuseCount || 0), lastRequestId: t.requestId, updatedAt: at, ...(t.compatAccepted ? { compatAck: modelKey(fingerprintOf(t, t.snapshot.agent, t.skill, t.soulHash || '')) } : {}) })
        return
      }
      if (cur && cur.lastRequestId === t.requestId) return
      const fp = fingerprintOf(t, t.snapshot.agent, t.skill, t.soulHash || '')
      store.put({ key: t.bindingKey, collection: collectionKey(t.collection), projectId: String(t.projectId || '').toLowerCase(), repositoryId: String(t.repositoryId || '').toLowerCase(), prId: t.prId, botId: String(t.botId).toLowerCase(), chatId: t.chatId!, ...fp,
        reuseCount: 0, createdAt: at, updatedAt: at, createdRequestId: t.requestId, lastRequestId: t.requestId, ...(cur && cur.chatId !== t.chatId ? { previousChatId: cur.chatId, replacedReason: t.newChatReason || '' } : {}) })
    } catch (e) { log('[TFSPR] 無法記錄審核 Chat 對應（' + errorOf(e).code + '）') }
  }
  /** Marks a status conflict as seen by a person in the binding, so the next continuation does not stop for it again. */
  function markResolved(key: string | undefined, requestId: string, count: number) {
    if (!key) return
    const store = chatStore()
    try { const cur = store?.get(key); if (cur && cur.lastRequestId === requestId) store!.put({ ...cur, resolvedRequestId: requestId, resolvedConflicts: count, updatedAt: iso() }) } catch {}
  }
  /**
   * v0.9.0 what a send would do with the chat now (dispatch.send asks before queueing): continue it (which
   * continuation), create a new one (why), or stop (why). Reads only; the task engine decides again at dispatch.
   */
  async function previewChat(t: CliTask) {
    if (!deps.chats) return null
    let target: BotTarget
    try { target = await resolveBotTarget(deps.cli, t.botId) } catch { return null }
    const d = await decideChat(t, target, await skillUse(target, t.mode))
    return d.kind === 'reuse' ? { reuse: true, chatId: d.chatId, count: d.count, limit: d.limit, previousRequestId: d.previousRequestId, ...(d.accepted ? { accepted: true } : {}) }
      : d.kind === 'ask' ? { reuse: false, ask: true, reason: 'compat_unknown', note: d.note, why: d.note, chatId: d.chatId, count: d.count, limit: d.limit, previousRequestId: d.previousRequestId }
        : d.kind === 'new' ? { reuse: false, reason: d.reason, note: d.note, why: d.why, hadChat: !!d.binding }
          : d.kind === 'block' ? { reuse: false, block: d.code, note: d.note, previousRequestId: d.previousRequestId || '' }
            : { reuse: false, block: 'chat_unverified', note: blockNote('chat_unverified') }
  }
  /** The person's answer to a status conflict: the first result stays; the later ones stay recorded beside it. */
  async function resolveConflict(requestId: string) {
    const t = await get(requestId)
    if (!t) return { ok: false, message: '找不到這個審核任務。' }
    t.attempts = { ...ZERO, ...(t.attempts || {}) }
    if (t.task === 'needs_attention' && t.taskCode === 'status_conflict' && t.statusConflict) {
      const sc: StatusConflict = { ...t.statusConflict, resolvedAt: iso(), resolution: 'keep_first' }
      const kept = '你已確認採用第一個最終結果；後續不一致的結果保留在審核歷程，未覆蓋。'
      // The first result decides how the task ends, exactly as it would have without the conflict.
      const firstFailed = t.replies?.[0]?.phase === 'failed'
      const ok = firstFailed ? await fail(t, 'bot_failed', 'Bot 回報無法完成審核。' + kept, { statusConflict: sc }) : await commit(t, { task: 'completed', statusConflict: sc, taskNote: kept })
      if (!ok) return { ok: false, message: '任務狀態剛剛變更，請重新整理後再試。' }
      try { deps.history()?.ingest(historyInput(t), 'cli-v2') } catch {}
      markResolved(t.bindingKey, t.requestId, sc.items.length)
      finished(t, t.replies?.[0] ? { phase: t.replies[0].phase, ...firstReport(t) } : undefined)
      return { ok: true, task: t }
    }
    if (t.task === 'needs_attention' && t.taskCode === 'previous_conflict' && t.previousRequestId) {
      const prev = await get(t.previousRequestId)
      if (prev && prev.task === 'needs_attention' && prev.taskCode === 'status_conflict') return { ok: false, message: '請先在前次審核（請求 ' + prev.requestId + '）確認採用第一個結果。' }
      if (t.previousConflict) {
        const sc: StatusConflict = { ...t.previousConflict, resolvedAt: iso(), resolution: 'keep_first' }
        try { deps.history()?.ingest({ requestId: t.previousRequestId, comm: 2, prUrl: t.prUrl, prKey: t.prKey, prId: t.prId, botId: t.botId, snapshot: t.snapshot, updatedAt: iso(), statusConflict: sc }, 'cli-v2') } catch {}
        markResolved(t.bindingKey, t.previousRequestId, sc.items.length)
      }
      // Back to the queue: the chat is checked again before anything is sent.
      if (!(await commit(t, { task: 'queued', taskCode: undefined, taskNote: undefined, previousConflict: undefined, attentionAt: undefined, watch: undefined, attempts: { ...t.attempts, errors: 0, streak: 0 } }))) return { ok: false, message: '任務狀態剛剛變更，請重新整理後再試。' }
      schedule(t.requestId, 0)
      return { ok: true, task: t }
    }
    return { ok: false, message: '這個任務沒有需要確認的結果衝突。' }
  }
  /**
   * v0.9.0 before a send (dispatch.send found `previous_conflict`): the person keeps the first result of the review the
   * continuation would follow, so this send continues the chat. The earlier task that still waits for that answer is
   * closed exactly as「確認採用第一個結果」on it would; a conflict found only in the chat is recorded as resolved in
   * the history and the binding. Nothing is sent here; the caller previews again (the chat is re-checked).
   */
  async function acceptPrevious(t: CliTask) {
    if (!deps.chats) return { ok: false, message: '這個版本沒有可接續的審核 Chat。' }
    let target: BotTarget
    try { target = await resolveBotTarget(deps.cli, t.botId) } catch (e) { return { ok: false, message: errorOf(e).message } }
    const d = await decideChat(t, target, await skillUse(target, t.mode))
    if (d.kind !== 'block' || d.code !== 'previous_conflict' || !d.previousRequestId) return { ok: true, changed: false }
    const prev = await get(d.previousRequestId)
    if (prev && prev.task === 'needs_attention' && prev.taskCode === 'status_conflict') {
      const r = await resolveConflict(prev.requestId)
      return r.ok ? { ok: true, changed: true, previousRequestId: prev.requestId } : { ok: false, message: r.message }
    }
    if (!d.conflict) return { ok: false, message: '前次審核（請求 ' + d.previousRequestId + '）的結果衝突無法確認，請稍後再試。' }
    const sc: StatusConflict = { ...d.conflict, resolvedAt: iso(), resolution: 'keep_first' }
    try { deps.history()?.ingest({ requestId: d.previousRequestId, comm: 2, prUrl: t.prUrl, prKey: t.prKey, prId: t.prId, botId: t.botId, snapshot: t.snapshot, updatedAt: iso(), statusConflict: sc }, 'cli-v2') } catch {}
    markResolved(d.bindingKey, d.previousRequestId, sc.items.length)
    return { ok: true, changed: true, previousRequestId: d.previousRequestId }
  }

  function writeBrief(t: CliTask) {
    mkdirSync(deps.briefDir, { recursive: true })
    const file = join(deps.briefDir, t.requestId + '.md'), tmp = file + '.' + process.pid + '.tmp'
    writeFileSync(tmp, '﻿' + reviewBrief(briefOf(t)), 'utf8'); renameSync(tmp, file)
    return file
  }
  const briefOf = (t: CliTask) => ({ requestId: t.requestId, prId: t.prId, prUrl: t.prUrl, sha: t.sha, targetSha: t.targetSha, botId: t.botId, botName: t.botName, reviewKind: t.reviewKind, reviewCheck: t.reviewCheck, ...(t.skill ? { skill: t.skill } : {}), ...(t.snapshot?.reviewLabel ? { reviewLabel: t.snapshot.reviewLabel } : {}), ...(t.basis ? { basis: t.basis } : {}),
    ...(t.briefRev ? { briefRev: t.briefRev } : {}), ...(t.chatReuse === 'reused' && t.previousRequestId ? { continuation: { previousRequestId: t.previousRequestId, count: t.reuseCount || 1, limit: t.reuseLimitAt ?? 0 } } : {}) })
  /**
   * v0.9.0 a Home Chat hand-over: every Home Chat mode task, a new review chat or a continuation alike (Home Chat sends
   * a continuation to the chat the plugin names, `continueChatId`; it is never skipped).
   */
  const viaHome = (t: CliTask) => t.mode === 'home'

  async function launching(t: CliTask): Promise<number | null> {
    if (deps.paused()) return 30000
    if (!t.operationId || !t.homeWorktreeId) { await attention(t, 'launch_unknown', '缺少建立 Chat 的防重紀錄，未送出審核內容。'); return null }
    if (t.attempts.launch >= T.launchAttempts) { await attention(t, 'launch_unknown'); return null }
    // Counted and written before the call (a restart never gets a fresh count); a lost write means stop here.
    t.attempts.launch++
    if (!(await commit(t, {}))) return 0
    let r
    try { r = await deps.cli.launch({ agent: t.snapshot.agent, worktreeId: t.homeWorktreeId, operationId: t.operationId, model: t.snapshot.model || undefined, effort: t.snapshot.effort || undefined }) }
    catch (e) {
      noteError(t, e)
      // No answer: the chat may exist. Retry with the same operation ID (never a fresh launch), a bounded number of times.
      if (t.attempts.launch >= T.launchAttempts) { await attention(t, 'launch_unknown'); return null }
      await commit(t, {}); return backoff(t.attempts.launch)
    }
    if (!r.ok) {
      const effects = r.error.data?.effectsApplied
      if (r.error.code === 'agent_session_operation_conflict') { await attention(t, 'launch_conflict'); return null }
      if (effects === false || ['selector_not_found', 'invalid_argument', 'agent_unknown'].includes(r.error.code)) { await fail(t, 'launch_failed', '無法建立審核 Chat（' + r.error.code + '：' + r.error.message + '），未送出。'); return null }
      noteError(t, new CliError(r.error.message, r.error.code))
      if (t.attempts.launch >= T.launchAttempts) { await attention(t, 'launch_unknown'); return null }
      await commit(t, {}); return backoff(t.attempts.launch)
    }
    if (!deps.cli.verifyOperationId(t.operationId, r.operationId)) { await attention(t, 'operation_unverified', undefined, r.sessionId ? { chatId: r.sessionId } : {}); return null }
    if (!r.sessionId || r.kind !== 'structured') { await attention(t, 'launch_unknown', 'Orca 沒有建立 Chat 介面（' + (r.kind || '未知') + '），未送出審核內容。', r.sessionId ? { chatId: r.sessionId } : {}); return null }
    healthy(t)
    await commit(t, { task: 'launched', launchState: 'launched', chatId: r.sessionId, recovering: undefined })
    return 0
  }

  /** The new chat must be one of this Bot's chats, in its Home workspace, before the brief is sent. */
  async function launched(t: CliTask): Promise<number | null> {
    const chat = t.chatId!
    let owned = false, why = ''
    try {
      const [c, s] = await Promise.all([deps.cli.botChats(t.botId), deps.cli.show(chat)])
      // Real Orca 1.4.305 returns no places for a new chat-surface session (live run, v0.7.2): an empty list is not
      // proof of anything, so the Bot's own chat list decides; a place in another workspace still rejects the chat.
      const listed = c.chats.some(x => x.id === chat && !x.home), inHome = s.ok && (s.places.length === 0 || s.places.some(p => p.worktreeId === t.homeWorktreeId))
      const named = !c.bot || c.bot.toLowerCase() === t.botName.toLowerCase()
      owned = listed && inHome && named
      why = !listed ? 'Bot 的 Chat 清單沒有這個 Chat' : !named ? 'Orca 回傳的 Bot 名稱不符' : !s.ok ? '無法讀取 Chat 狀態（' + s.error.code + '）' : !inHome ? 'Chat 不在 Bot 的 Home 工作區' : ''
    } catch (e) { noteError(t, e); why = errorOf(e).message }
    if (!owned) {
      t.attempts.verify = (t.attempts.verify || 0) + 1
      if (t.attempts.verify < T.verifyAttempts) { await commit(t, {}); return T.verifyMs }
      await attention(t, 'chat_owner_mismatch', '新建的 Chat 無法確認屬於 Bot「' + t.botName + '」（' + (why || '驗證失敗') + '），未送出審核內容；這個空白 Chat 留在 Orca，不會再使用。')
      return null
    }
    if (!t.renamed) { const name = chatTitle(t.prId, t.reviewKind, t.requestId); try { if (await deps.cli.rename(chat, name)) t.chatTitle = name } catch {} t.renamed = true }
    // The send itself writes its attempt before the call (sending()); nothing was sent yet.
    await commit(t, { task: 'sending', launchState: 'verified', sendState: undefined })
    return 0
  }

  const sendTarget = (t: CliTask) => viaHome(t) ? t.homeChatId! : t.chatId!
  const markSend = (t: CliTask, outcome: SendAttempt['outcome'], code?: string): SendAttempt[] => {
    const list = [...(t.sends || [])], last = list[list.length - 1]
    if (last && last.n === t.attempts.send) list[list.length - 1] = { ...last, outcome, ...(code ? { code } : {}) }
    return list.slice(-10)
  }
  /**
   * v0.9.1 a continued review chat gets its tab back (setting on) before the review goes to it, without focus: a chat
   * Orca shows somewhere (`agent show` lists a place) is left alone; otherwise `bot chats open` without --focus. Any
   * failure is recorded only: the dispatch and the tracking go on exactly the same.
   */
  async function reopenTab(t: CliTask): Promise<NonNullable<CliTask['tab']>> {
    const at = iso(), chat = viaHome(t) ? t.continueChatId : t.chatId
    try { if (!deps.reopenTab || !(await deps.reopenTab())) return { state: 'off', at } } catch { return { state: 'off', at } }
    if (!chat || !UUID.test(chat)) return { state: 'failed', at, code: 'no_chat' }
    try {
      const caps = await deps.cli.capabilities()
      if (!(caps.features as any)?.chatOpen || typeof (deps.cli as any).openChatQuiet !== 'function') return { state: 'unsupported', at }
      // `agent show` lists a place for a chat whose tab is closed too (verified 2026-12-17 on Orca 1.4.311: PR 84194's
      // chat had a place but no tab in its workspace), so it cannot tell whether a tab is shown: always ask Orca to show
      // it. `bot chats open` without --focus shows the chat's own tab (never a new chat) and leaves the focus alone.
      const r = await deps.cli.openChatQuiet(t.botId, chat)
      return { state: 'opened', at, ...(r.focused ? { focused: true } : {}) }
    } catch (e) { const x = errorOf(e); log('[TFSPR] 無法重新顯示審核 Chat 頁籤（' + x.code + '），審核照常派送'); return { state: 'failed', at, code: x.code } }
  }
  async function sending(t: CliTask): Promise<number | null> {
    if (deps.paused() && !t.attempts.send) return 30000
    if (t.chatReuse === 'reused' && !t.tab && !t.attempts.send && !t.orcaRequestId) { const tab = await reopenTab(t); if (!(await commit(t, { tab }))) return 0 }
    const target = sendTarget(t)
    const text = viaHome(t) ? homeBrief(briefOf(t), { briefFile: t.briefFile!, homeWorktreeId: t.homeWorktreeId!, agent: t.snapshot.agent, ...(t.continueChatId ? { continueChatId: t.continueChatId } : {}) }) : reviewBrief(briefOf(t))
    if (text.length > BRIEF_MAX) { await fail(t, 'brief_too_long', '審核內容超過單次送出上限，未送出。'); return null }
    // A request ID already known (saved right after an earlier send): it was accepted; never a second send.
    if (t.orcaRequestId) return sentOk(t, t.orcaRequestId)
    // An attempt that started and was not proven refused may have reached Orca: look for it, never send again.
    const last = t.sends?.[t.sends.length - 1]
    if (t.attempts.send > 0 && !(last && last.n === t.attempts.send && last.outcome === 'refused')) return checkSent(t, target)
    if (t.attempts.send >= T.sendAttempts) { await fail(t, 'send_refused', 'Orca 連續 ' + t.attempts.send + ' 次明確表示未接受審核內容（未產生任何效果），未送出。', { sendState: undefined }); return null }
    // Written before the call: after a restart this attempt counts, and its outcome is unknown until proven.
    t.attempts.send++
    if (!(await commit(t, { sendState: 'sending', sends: [...(t.sends || []), { n: t.attempts.send, at: iso(), outcome: 'pending' as const }].slice(-10) }))) return 0
    let r
    try { r = await deps.cli.send(target, text) } catch (e) { const x = noteError(t, e); await commit(t, { sendState: 'unknown', sends: markSend(t, 'lost', x.code) }); return T.sendCheckMs }
    if (!r.ok) {
      noteError(t, new CliError(r.error.message, r.error.code))
      if (r.error.data?.effectsApplied === false) {
        // Orca proved this attempt was not taken: safe to retry, a bounded number of times, unless it can never work.
        if (SEND_PERMANENT.includes(r.error.code) || t.attempts.send >= T.sendAttempts) { await fail(t, 'send_refused', 'Orca 未接受審核內容（' + r.error.code + '：' + r.error.message + '），未送出。', { sendState: undefined, sends: markSend(t, 'refused', r.error.code) }); return null }
        await commit(t, { sendState: undefined, sends: markSend(t, 'refused', r.error.code) })
        return backoff(t.attempts.send)
      }
      await commit(t, { sendState: 'unknown', sends: markSend(t, 'error', r.error.code) }); return T.sendCheckMs
    }
    if (!r.requestId) { await commit(t, { sendState: 'unknown', sends: markSend(t, 'error', 'no_request_id') }); return T.sendCheckMs }
    healthy(t)
    await commit(t, { orcaRequestId: r.requestId, sends: markSend(t, 'accepted') })
    return sentOk(t, r.requestId)
  }
  async function sentOk(t: CliTask, requestId: string) {
    if (viaHome(t)) await commit(t, { task: 'delegating', sendState: 'sent', homeRequestId: requestId, orcaRequestId: undefined, deliveredAt: t.deliveredAt || iso(), recovering: undefined })
    else {
      // v0.9.0 a continued chat is renamed to this request (the title is how a person finds it; best effort).
      if (t.chatReuse === 'reused' && !t.renamed) { const name = chatTitle(t.prId, t.reviewKind, t.requestId); try { if (await deps.cli.rename(t.chatId!, name)) t.chatTitle = name } catch {} t.renamed = true }
      if (await commit(t, { task: 'sent', sendState: 'sent', orcaRequestId: requestId, deliveredAt: t.deliveredAt || iso(), recovering: undefined })) bindChat(t)
    }
    return 0
  }
  /** Whether the chat holds this task's message: the review brief (direct) or the Home brief (Home Chat). */
  const holdsOwn = (t: CliTask, entries: Entry[]) => viaHome(t) ? entries.some(e => e.kind === 'message' && e.role === 'user' && e.text.includes(homeMark(t.requestId))) : holdsBrief(entries, t.requestId)
  /** Found in the chat: sent, tracked by reading (no Orca request ID is known). */
  async function foundSent(t: CliTask, by: 'chat' | 'user') {
    const note = by === 'user' ? '你已確認審核內容送達；改以讀取 Chat 追蹤。' : '送出回應不明，已在 Chat 找到審核內容；改以讀取 Chat 追蹤。'
    const sends = markSend(t, 'accepted', by === 'user' ? 'confirmed_by_user' : 'found_in_chat')
    if (viaHome(t)) return commit(t, { task: 'delegating', sendState: 'sent', sendConfirmedBy: by, sends, deliveredAt: t.deliveredAt || iso(), recovering: undefined, taskNote: note, attempts: { ...t.attempts, streak: 0 } })
    const ok = await commit(t, { task: 'sent', sendState: 'sent', sendConfirmedBy: by, sends, deliveredAt: t.deliveredAt || iso(), recovering: undefined, taskNote: note, attempts: { ...t.attempts, streak: 0 } })
    if (ok) bindChat(t)
    return ok
  }
  /**
   * The outcome of a send is not proven. The chat is read (100 entries) for this task's mark, a few times with growing
   * delays (a queued or slow message may show late). Found → sent. Not found → send_unknown: never resent; the
   * worker keeps checking slowly and a person can confirm either way. Each check is counted in storage.
   */
  async function checkSent(t: CliTask, target: string): Promise<number | null> {
    // An attempt still 'pending' here was cut off (the worker stopped between writing it and storing the answer).
    if (t.sends?.[t.sends.length - 1]?.outcome === 'pending') t.sends = markSend(t, 'lost', 'interrupted')
    t.attempts.sendChecks++
    let r
    try { r = await deps.cli.read(target, READ_LIMIT_MAX) } catch (e) {
      noteError(t, e)
      if (t.attempts.sendChecks >= T.sendCheckAttempts) { await attention(t, 'send_unknown', undefined, { sendState: 'unknown' }); return T.slowWatchMs }
      await commit(t, { sendState: 'unknown' }); return backoff(t.attempts.sendChecks)
    }
    if (!r.ok) {
      if (r.error.code === 'agent_unknown') { await attention(t, 'chat_missing', undefined, { sendState: 'unknown' }); return null }
      noteError(t, new CliError(r.error.message, r.error.code))
      if (t.attempts.sendChecks >= T.sendCheckAttempts) { await attention(t, 'send_unknown', undefined, { sendState: 'unknown' }); return T.slowWatchMs }
      await commit(t, { sendState: 'unknown' }); return backoff(t.attempts.sendChecks)
    }
    if (holdsOwn(t, r.entries as Entry[])) { await foundSent(t, 'chat'); return 0 }
    if (t.attempts.sendChecks >= T.sendCheckAttempts) { await attention(t, 'send_unknown', undefined, { sendState: 'unknown' }); return T.slowWatchMs }
    await commit(t, { sendState: 'unknown' })
    return T.sendCheckMs * t.attempts.sendChecks
  }
  /** send_unknown, watched: the mark showing up later means sent. Nothing is ever sent from here. */
  async function watchSend(t: CliTask): Promise<number | null> {
    if (now() - Date.parse(t.attentionAt || t.updatedAt) >= T.attentionWatchMs) { await commit(t, { watch: false }); return null }
    let r
    try { r = await deps.cli.read(sendTarget(t), READ_LIMIT_MAX) } catch { return T.slowWatchMs }
    if (r.ok && holdsOwn(t, r.entries as Entry[])) { await foundSent(t, 'chat'); return 0 }
    return T.slowWatchMs
  }

  /** Mode A: Home Chat's turn → its [TFSPR-DELEGATED] report → the child chat, verified, then tracked directly. */
  async function delegating(t: CliTask): Promise<number | null> {
    if (t.homeRequestId && !t.turnDoneAt) {
      let w
      try { w = await deps.cli.wait(t.homeRequestId, T.waitSeconds) } catch (e) { return transient(t, e) }
      if (!w.ok) return transient(t, new CliError(w.error.message, w.error.code))
      t.lastWait = { at: iso(), status: w.status, outcome: w.outcome }
      if (w.status === 'timed_out') { if (healthy(t) || t.recovering || t.task !== 'delegating') await commit(t, { task: 'delegating', recovering: undefined }); return T.pollMs }
      if (w.status === 'refused') { await fail(t, 'delegation_failed', 'Home Chat 拒絕了交辦訊息，未送出。'); return null }
      if (w.status === 'fenced') { await attention(t, 'chat_fenced'); return null }
      if (w.status === 'done' && w.outcome === 'failure') { await fail(t, 'delegation_failed', 'Home Chat 處理交辦時發生錯誤；不會自動重送，請到 Home Chat 查看。'); return null }
      healthy(t)
      await commit(t, { task: 'delegating', turnDoneAt: iso(), recovering: undefined })
    }
    let r
    try { r = await readWide(t.homeChatId!, 30, es => !!findDelegation(es, t.requestId).found) } catch (e) { return transient(t, e) }
    if (!r.ok) return transient(t, new CliError(r.error.message, r.error.code))
    if (healthy(t) || t.task !== 'delegating') await commit(t, { task: 'delegating', recovering: undefined })
    const d = r.state === 'working' ? null : findDelegation(r.entries as Entry[], t.requestId)
    if (d?.error) { await fail(t, 'delegation_failed', 'Home Chat 回報交辦失敗：' + d.error + '。不會自動重送。'); return null }
    if (d?.invalid) { await attention(t, 'delegation_invalid', 'Home Chat 的交辦回報不符合協議（' + d.invalid + '），未接續追蹤；不會自動重送。'); return null }
    if (!d?.found) {
      const since = Date.parse(t.turnDoneAt || t.deliveredAt || t.at)
      if (now() - since >= T.delegationGraceMs) { await attention(t, 'delegation_missing'); return null }
      return T.watchMs
    }
    return verifyChild(t, d.found)
  }
  /**
   * The child chat must be one of this Bot's chats (and Orca must name this Bot), sit in its Home workspace and hold
   * this task's formal brief unchanged. The reported request ID must be the child chat's own: when Orca links it to
   * another chat the report is rejected; when Orca gives no link (unproven, no session in the answer) it is recorded
   * as unverified and the child chat is tracked by reading it, never by that request ID.
   */
  async function verifyChild(t: CliTask, d: { childSessionId: string; childRequestId: string }): Promise<number | null> {
    let why = '', link: 'linked' | 'request_unlinked' = 'request_unlinked'
    try {
      const [c, s, rd] = await Promise.all([deps.cli.botChats(t.botId, !!t.continueChatId), deps.cli.show(d.childSessionId), deps.cli.read(d.childSessionId, READ_LIMIT_MAX)])
      let w: Awaited<ReturnType<OrcaCli['wait']>> | null = null
      try { w = await deps.cli.wait(d.childRequestId, 1) } catch {}
      const listed = c.chats.some(x => x.id === d.childSessionId && !x.home), named = !c.bot || c.bot.toLowerCase() === t.botName.toLowerCase()
      const inHome = s.ok && (s.places.length === 0 || s.places.some(p => p.worktreeId === t.homeWorktreeId))
      const brief = rd.ok ? briefState(rd.entries as Entry[], t.requestId, reviewBrief(briefOf(t))) : 'missing'
      const linkedTo = w && w.ok && w.status !== 'unproven' ? w.sessionId : ''
      if (linkedTo) link = linkedTo === d.childSessionId ? 'linked' : 'request_unlinked'
      // v0.9.0 a continuation: Home Chat must have sent to exactly the chat the plugin named (never a new or another chat).
      why = t.continueChatId && d.childSessionId !== t.continueChatId ? '回報的審核 Chat 不是外掛指定的原審核 Chat（指定 ' + t.continueChatId + '）'
        : !listed ? '子 Chat 不在 Bot 的 Chat 清單' : !named ? 'Orca 回傳的 Bot 名稱不符' : !s.ok ? '無法讀取子 Chat 狀態' : !inHome ? '子 Chat 不在 Bot 的 Home 工作區'
        : brief === 'missing' ? '子 Chat 沒有本次的審核內容' : brief === 'altered' ? '子 Chat 的審核內容與本次正式內容不一致' : linkedTo && linkedTo !== d.childSessionId ? '回報的請求 ID 屬於另一個 Chat' : ''
    } catch (e) {
      noteError(t, e)
      t.attempts.delegation = (t.attempts.delegation || 0) + 1
      if (t.attempts.delegation < T.delegationCheckAttempts) { await commit(t, {}); return backoff(t.attempts.delegation) }
      await attention(t, 'delegation_invalid', '多次無法驗證 Home Chat 回報的審核 Chat（' + errorOf(e).code + '），未接續追蹤；不會自動重送。')
      return null
    }
    if (why) { await attention(t, 'delegation_invalid', 'Home Chat 回報的審核 Chat 無法驗證：' + why + '。未接續追蹤，不會自動重送。', { delegatedRequestId: d.childRequestId }); return null }
    const name = chatTitle(t.prId, t.reviewKind, t.requestId)
    try { if (await deps.cli.rename(d.childSessionId, name)) t.chatTitle = name } catch {}
    if (await commit(t, { task: 'delegated', chatId: d.childSessionId, delegatedRequestId: d.childRequestId, delegationCheck: link, orcaRequestId: link === 'linked' ? d.childRequestId : undefined,
      taskNote: link === 'linked' ? undefined : 'Orca 無法證明 Home Chat 回報的請求 ID 屬於這個審核 Chat；不使用該請求 ID，改以讀取 Chat 追蹤。',
      turnDoneAt: undefined, recovering: undefined, attempts: { ...t.attempts, delegation: 0, streak: 0 } })) bindChat(t)
    return 0
  }

  /** Waits on this task's own Orca request (bounded waits); without one, watches the chat by reading it. */
  async function tracking(t: CliTask): Promise<number | null> {
    if (now() - Date.parse(t.trackFrom || t.deliveredAt || t.at) >= T.trackLimitMs) { await attention(t, 'tracking_expired'); return null }
    if (!t.orcaRequestId || t.lastWait?.status === 'unproven') {
      let s
      try { s = await deps.cli.show(t.chatId!) } catch (e) { return transient(t, e) }
      if (s.ok && s.places.some(p => p.state === 'working')) { if (healthy(t) || t.task !== 'reviewing' || t.recovering) await commit(t, { task: 'reviewing', recovering: undefined }); return T.watchMs }
      healthy(t)
      await commit(t, { task: 'awaiting_result', turnDoneAt: t.turnDoneAt || iso(), recovering: undefined })
      return 0
    }
    let w
    try { w = await deps.cli.wait(t.orcaRequestId, T.waitSeconds) } catch (e) { return transient(t, e, true) }
    if (!w.ok) return transient(t, new CliError(w.error.message, w.error.code))
    const lastWait = { at: iso(), status: w.status, outcome: w.outcome, ...(w.turn ? { turn: w.turn } : {}) }
    const reset = healthy(t)
    switch (w.status) {
      case 'timed_out': {
        // Persist the progress at most once a minute (the panel reads the mirror); a running turn is "審核中".
        if (reset || t.task !== 'reviewing' || t.recovering || !t.lastWait || now() - Date.parse(t.lastWait.at) > 60000) await commit(t, { task: 'reviewing', lastWait, recovering: undefined })
        return T.pollMs
      }
      case 'done': case 'shared':
        if (w.outcome === 'failure') {
          let detail = ''
          try { const r = await deps.cli.read(t.chatId!, 5); if (r.ok) detail = [...r.entries].reverse().find(e => e.kind === 'error')?.text || '' } catch {}
          await fail(t, 'agent_error', 'AI 回合執行失敗' + (detail ? '：' + detail.slice(0, 300) : '') + '。不會自動重送，請到審核 Chat 查看。', { lastWait })
          return null
        }
        await commit(t, { task: 'awaiting_result', lastWait, turnDoneAt: iso(), recovering: undefined })
        return 0
      case 'unproven':
        // Orca no longer knows this request (e.g. after an Orca restart): the chat itself decides from here on.
        await commit(t, { lastWait, recovering: undefined })
        return 0
      case 'fenced': await attention(t, 'chat_fenced', undefined, { lastWait }); return null
      case 'refused': await fail(t, 'send_refused', 'Bot 拒絕了這次審核請求（refused），未執行。', { lastWait }); return null
      default: return transient(t, new CliError('未知的等待結果：' + w.status, 'wait_unknown'))
    }
  }

  /** Reads the chat (never while a turn is running) and looks for this task's final result. */
  async function result(t: CliTask): Promise<number | null> {
    if (now() - Date.parse(t.trackFrom || t.deliveredAt || t.at) >= T.trackLimitMs) { if (t.task !== 'needs_attention' || t.taskCode !== 'tracking_expired') await attention(t, 'tracking_expired'); return null }
    t.attempts.reads++
    const task = { requestId: t.requestId, prId: t.prId, round: roundOf(t.reviewKind) }
    let r
    try { r = await readWide(t.chatId!, 30, es => !!findResult(es, task, sha256).final) } catch (e) { return transient(t, e) }
    if (!r.ok) {
      if (r.error.code === 'agent_unknown') { await attention(t, 'chat_missing'); return null }
      return transient(t, new CliError(r.error.message, r.error.code))
    }
    if (healthy(t)) await commit(t, {})
    // An unfinished turn (the Bot went on in a new turn): never parse partial output.
    if (r.state === 'working') { await commit(t, { task: 'reviewing', recovering: undefined }); return T.watchMs }
    if (r.state !== 'done') {
      // No state is "unknown", never done: only parse when Orca's own last state for the chat is done.
      let done = false
      try { const s = await deps.cli.show(t.chatId!); done = s.ok && s.places.length > 0 && s.places.every(p => p.state === 'done') } catch {}
      if (!done) return readDelay(t)
    }
    const found = findResult(r.entries as Entry[], task, sha256)
    if (found.final) {
      await commit(t, { task: 'validating', attempts: { ...t.attempts, sha: 0 }, duplicates: found.duplicates || undefined, foreign: found.foreign || undefined, recovering: undefined, watch: undefined,
        // v0.9.0: the first valid final result is the one validated and saved; different later ones are kept for a person.
        statusConflict: found.conflicts.length ? conflictOf(found.final, found.conflicts) : undefined,
        replyId: found.final.replyId,
        replies: [{ id: found.final.replyId, type: 'status', subject: '', body: found.final.text.slice(0, 4000), at: iso(), requestId: t.requestId, phase: found.final.status.phase, schemaVersion: 2, chatId: t.chatId }],
        reports: [{ replyId: found.final.replyId, requestId: t.requestId, phase: found.final.status.phase, receivedAt: iso(), ...(found.final.status.reviewType ? { reviewType: found.final.status.reviewType } : {}), ...(found.final.status.skill ? { skill: found.final.status.skill } : {}), ...(found.final.status.review ? { review: found.final.status.review } : { failureReason: found.final.status.failureReason }) }] })
      return 0
    }
    // Orca lost the request (wait unproven) and the chat shows no answer at all: a person decides, nothing is resent.
    if (t.lastWait?.status === 'unproven' && !r.entries.some(e => e.kind === 'message' && e.role === 'assistant')) { if (t.task !== 'needs_attention' || t.taskCode !== 'wait_unproven') await attention(t, 'wait_unproven'); return T.slowWatchMs }
    if (found.confirm) { if (t.task !== 'needs_confirmation') await commit(t, { task: 'needs_confirmation', recovering: undefined }); return 60000 }
    if (found.invalid) { if (t.task !== 'needs_attention' || t.taskCode !== 'result_invalid') await attention(t, 'result_invalid', '收到的審核狀態不符合協議（' + found.invalid + '），未保存；會繼續等候正確的結果。'); return T.slowWatchMs }
    // v0.9.0: a turn Orca merged into another request's turn (PoC: interrupted by a restart) ended without this result:
    // never completed on `wait` done/shared alone; a person checks (still watched, a late result is taken).
    if (t.lastWait?.turn === 'shared') { if (t.task !== 'needs_attention' || t.taskCode !== 'result_missing') await attention(t, 'result_missing', SHARED_NOTE); return T.slowWatchMs }
    // The turn ended without a result: the Bot may still finish in a later turn. Wait, then ask for a person.
    const doneAt = Date.parse(t.turnDoneAt || iso())
    if (now() - doneAt >= T.resultGraceMs) { if (t.task !== 'needs_attention' || t.taskCode !== 'result_missing') await attention(t, 'result_missing'); return T.slowWatchMs }
    if (t.task !== 'awaiting_result' || t.recovering) await commit(t, { task: 'awaiting_result', recovering: undefined })
    return readDelay(t)
  }
  const readDelay = (t: CliTask) => Math.min(T.readMaxMs, Math.round(T.readFirstMs * 1.5 ** Math.max(0, Math.min(t.attempts.reads - 1, 10))))

  /**
   * The reported Source/Target SHA pair (shaVerdict): the sent pair passes at once; otherwise TFS is asked for the
   * PR's current pair (a few times, counted). TFS unreadable → sha_unverified (not saved, retried slowly); another
   * pair → sha_mismatch (not saved). A null SHA is saved as an unverified review (`shaCheck: missing`).
   */
  async function validating(t: CliTask): Promise<number | null> {
    const review = t.reports?.[0]?.review
    let check: ShaCheck | undefined
    if (review) {
      let v = shaVerdict(review, t)
      if (v.ok === 'tfs') {
        let pr: { sourceSha: string; targetSha: string } | null = null
        t.attempts.sha = (t.attempts.sha || 0) + 1
        try { pr = await deps.prVersion(t) } catch {}
        v = shaVerdict(review, t, pr)
      }
      if (v.ok === false && v.code === 'sha_unverified') {
        if (t.task === 'needs_attention') { if (now() - Date.parse(t.attentionAt || t.updatedAt) >= T.attentionWatchMs) { await commit(t, { watch: false }); return null } await commit(t, {}); return T.slowWatchMs }
        if ((t.attempts.sha || 0) >= T.shaAttempts) { await attention(t, 'sha_unverified', undefined, { lastError: { at: iso(), code: 'sha_unverified', message: v.detail } }); return T.slowWatchMs }
        await commit(t, {}); return backoff(t.attempts.sha || 1)
      }
      if (v.ok === false) { await attention(t, 'sha_mismatch', ATTENTION_TEXT.sha_mismatch.replace('，未保存', '（' + v.detail + '），未保存'), { watch: undefined, replies: undefined, reports: undefined }); return null }
      if (v.ok === true) check = v.check
    }
    const reports = check ? t.reports!.map((x, i) => i === 0 ? { ...x, shaCheck: check } : x) : t.reports
    const first = t.reports?.[0] || {}
    await commit(t, { task: 'saving', shaCheck: check, reports, attempts: { ...t.attempts, errors: 0, sha: 0 }, ...(typeof first.reviewType === 'string' ? { reviewType: first.reviewType } : {}), ...(typeof first.skill === 'string' ? { skillReported: first.skill } : {}) })
    return 0
  }
  /** Saved once the history committed it (or holds it durably in its outbox); until then the task stays 'saving'. */
  async function saving(t: CliTask): Promise<number | null> {
    const h = deps.history()
    let ok = false
    try { ok = !!h && h.ingest(historyInput(t), 'cli-v2') === true } catch {}
    if (!ok) { t.attempts.errors++; t.lastError = { at: iso(), code: h ? 'history_write' : 'history_unavailable', message: h ? '審核歷程暫時無法寫入，稍後重試。' : '資料中心目前無法使用，稍後重試保存。' }; await commit(t, {}); return backoff(t.attempts.errors) }
    const phase = t.reports?.[0]?.phase
    stats.completed++
    // v0.9.0: saved (the first result), but not closed until a person looked at the different later result(s).
    if (t.statusConflict && !t.statusConflict.resolvedAt) { await commit(t, { task: 'needs_attention', taskCode: 'status_conflict', taskNote: ATTENTION_TEXT.status_conflict, watch: false, attentionAt: iso(), savedAt: iso(), reports: undefined, nextAt: undefined }); return null }
    const result = t.reports?.[0]
    let closed = false
    if (phase === 'failed') closed = await commit(t, { task: 'failed', taskCode: 'bot_failed', taskNote: 'Bot 回報無法完成審核：' + String(t.reports?.[0]?.failureReason || '').slice(0, 300), savedAt: iso(), reports: undefined, nextAt: undefined })
    else closed = await commit(t, { task: 'completed', savedAt: iso(), reports: undefined, nextAt: undefined, taskCode: undefined, taskNote: t.shaCheck === 'missing' ? 'Bot 沒有回報完整的 Source／Target SHA：結果已保存為未驗證版本，不會視為目前版本已審核。' : undefined })
    if (closed) finished(t, result)
    return null
  }
  /** v0.9.1 the first saved result of a task, as reported (for the Home Chat summary). */
  const firstReport = (t: CliTask) => { try { const line = String(t.replies?.[0]?.body || '').split(/\r?\n/).find(l => l.startsWith('[TFSPR-STATUS]')); const s = line ? JSON.parse(line.slice('[TFSPR-STATUS]'.length).trim()) : null; return s ? { review: s.review, failureReason: s.failureReason } : {} } catch { return {} } }
  /** v0.9.1 a closed review (result saved): tells the worker (Home Chat summary); a failure there never reaches the task. */
  function finished(t: CliTask, result: any) { try { deps.onFinished?.({ ...clean(t), reports: result ? [result] : [] } as CliTask) } catch {} }
  /** What the review history keeps of a task (the same event shape the relay and the ledger use). */
  function historyInput(t: CliTask) {
    const { replies, reports, ...rest } = t
    const route = dispatchRoute(t)
    return { ...rest, ...(route ? { dispatchRoute: route } : {}), state: deliveryOf(t), replies: replies ?? [], reports: reports ?? [] }
  }

  // ---- Public interface --------------------------------------------------------------------------------------
  /**
   * Persists a new task (state 'queued', nothing sent yet) and starts it. v0.8.0: refused (nothing written) while a task
   * of the same PR may still run — any Bot; checked and written under the task lock, so two sends never both pass.
   */
  async function enqueue(task: CliTask, o: { allowConfirmed?: boolean } = {}) {
    const r = await lock(async () => {
      const blocked = Object.values(await readAll()).find(x => x && x.requestId !== task.requestId && samePr(x, task) && blocks(x, task.botId, !!o.allowConfirmed))
      if (blocked) return { blocked }
      try { return await putNow({ ...task, seq: 0 }) } catch (e) {
        // Never stored, so nothing retries it: the send itself fails with the reason.
        saveIssues.delete(task.requestId)
        throw isSaveError(e) ? new CliError((e as CliError).code === 'storage_full' ? '外掛儲存空間不足，未建立新的審核，也沒有送出。請先處理其他需要確認或尚未結束的審核任務。' : '無法寫入外掛儲存空間，未建立新的審核，也沒有送出；請稍後再試。', (e as CliError).code) : e
      }
    })
    if ('blocked' in r) throw Object.assign(new CliError('這個 PR 已有可能仍在執行的審核任務（Bot「' + r.blocked.botName + '」，請求 ' + r.blocked.requestId + '），未建立新的審核。', 'pr_busy'), { task: clean(r.blocked) })
    const t = r.saved
    try { await deps.mirror(t) } catch {}
    deps.history()?.ingest(historyInput(t), 'cli-v2')
    schedule(t.requestId, 0)
    return t
  }
  /** After a worker start: every unfinished task continues from its record (never a new launch or send). */
  async function resume() {
    const all = Object.values(await readAll()).filter(t => t && t.comm === 2 && !TERMINAL.includes(t.task) && !(t.task === 'needs_attention' && !t.watch))
    let delay = 500
    for (const t of all) {
      stats.resumed++
      // v0.10.1 one task that cannot be written never keeps the others from continuing.
      if (t.task !== 'queued') { t.recovering = true; try { await commit(t, {}) } catch {} }
      schedule(t.requestId, delay); delay += 400
    }
    return all.length
  }
  /**
   * 「接續追蹤」: a task waiting for a person continues tracking the same chat and request. Never launches or sends
   * again; a task that may not have been sent stays as it is (see confirmSend).
   */
  async function resumeTask(requestId: string) {
    const t = await get(requestId)
    if (!t) return { ok: false, message: '找不到這個審核任務。' }
    if (TERMINAL.includes(t.task)) return { ok: false, message: '這個審核任務已結束。' }
    if (!t.chatId || t.sendState !== 'sent') return { ok: false, message: '這個任務無法確認已送出，不能接續追蹤；請到 Bot chat 確認後，選擇「已送達，接續追蹤」或「確認未送出」。' }
    t.attempts = { ...ZERO, ...(t.attempts || {}) }
    const ok = await commit(t, { task: t.orcaRequestId && t.lastWait?.status !== 'unproven' ? 'reviewing' : 'awaiting_result', taskCode: undefined, taskNote: undefined, watch: undefined, trackFrom: iso(), turnDoneAt: undefined, attempts: { ...t.attempts, errors: 0, reads: 0, streak: 0 } })
    if (!ok) return { ok: false, message: '任務狀態剛剛變更，請重新整理後再試。' }
    schedule(t.requestId, 0)
    return { ok: true, task: t }
  }
  /**
   * A person's answer to send_unknown, after looking at the Bot chat: 'sent' → tracked by reading that chat (never a
   * resend); 'not_sent' → the task ends (failed, nothing delivered) and a new review request can be made.
   */
  async function confirmSend(requestId: string, decision: 'sent' | 'not_sent') {
    const t = await get(requestId)
    if (!t || TERMINAL.includes(t.task)) return { ok: false, message: '這個審核任務已結束。' }
    if (t.task !== 'needs_attention' || t.taskCode !== 'send_unknown') return { ok: false, message: '這個任務不需要確認送出結果。' }
    t.attempts = { ...ZERO, ...(t.attempts || {}) }
    const ok = decision === 'sent' ? await foundSent(t, 'user') : decision === 'not_sent' ? await fail(t, 'send_not_delivered', '你已確認審核內容沒有送達 Bot chat；這個任務已結束，可以重新送審。', { sendConfirmedBy: 'user' }) : false
    if (!ok) return { ok: false, message: '任務狀態剛剛變更，請重新整理後再試。' }
    if (decision === 'sent') schedule(t.requestId, 0)
    else { const timer = timers.get(requestId); if (timer) { clearTimeout(timer); timers.delete(requestId) } }
    return { ok: true, task: t }
  }
  /**
   * Cancels a task that has not reached Orca yet (queued, or stopped for confirmation before any side effect). The
   * cancel is a compare-and-set write: when the worker's preflight wrote first (launch started), the cancel is
   * refused; when the cancel wrote first, the preflight's own write is dropped and nothing is launched or sent.
   */
  async function cancel(requestId: string) {
    const t = await get(requestId)
    if (!t || TERMINAL.includes(t.task)) return { ok: false, message: '這個審核任務已結束。' }
    if (t.task !== 'queued' && !(t.task === 'needs_attention' && !t.launchState && !t.sendState && !t.attempts?.send)) return { ok: false, message: '這個任務已開始派送，無法取消；請到 Bot chat 確認。' }
    if (!(await fail(t, 'cancelled', '已取消，未送出。'))) return { ok: false, message: '這個任務剛開始派送，無法取消；請到 Bot chat 確認。' }
    const timer = timers.get(requestId); if (timer) { clearTimeout(timer); timers.delete(requestId) }
    return { ok: true }
  }
  /** Removes brief files of finished tasks older than the keep period (Home Chat mode). */
  function cleanup() {
    let removed = 0
    try { for (const n of readdirSync(deps.briefDir)) { const f = join(deps.briefDir, n); if (/\.(md|tmp)$/.test(n) && now() - statSync(f).mtimeMs > T.keepDays * 86400000) { try { rmSync(f, { force: true }); removed++ } catch {} } } } catch {}
    return removed
  }
  async function list() { return Object.values(await readAll()) }
  async function active() { return (await list()).filter(t => !TERMINAL.includes(t.task)) }
  /** v0.8.0: unfinished tasks of one PR (any Bot), newest first. */
  async function activeFor(pr: { prKey?: string; prUrl?: string }) { return (await active()).filter(t => samePr(t, pr)).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)) }
  function stop() { stopped = true; for (const t of timers.values()) clearTimeout(t); timers.clear() }
  const diagnostics = async () => {
    const all = await list(), by: Record<string, number> = {}, routes: Record<string, number> = {}
    for (const t of all) { by[t.task] = (by[t.task] || 0) + 1; const r = dispatchRoute(t) || (t.mode === 'home' ? 'home' : 'direct'); routes[r] = (routes[r] || 0) + 1 }
    const inDispatch = all.filter(t => DISPATCH_STATES.includes(t.task) && !preflight.has(t.requestId)).length
    return { tasks: all.length, storage: { bytes: storeBytes(all.map(t => [t.requestId, t])), limit: STORAGE_LIMIT, unsaved: saveIssues.size }, byState: by, byRoute: routes, scheduled: timers.size, running: running.size, dispatching: inDispatch + preflight.size, preflight: preflight.size,
      limits: { dispatchSlots: T.dispatchSlots, dispatchStates: DISPATCH_STATES, launchAttempts: T.launchAttempts, sendAttempts: T.sendAttempts, sendCheckAttempts: T.sendCheckAttempts, errorLimit: T.errorLimit, shaAttempts: T.shaAttempts, delegationGraceMs: T.delegationGraceMs, resultGraceMs: T.resultGraceMs, trackLimitMs: T.trackLimitMs },
      ...stats, cli: deps.cli.stats }
  }
  const saveIssue = (id: string) => saveIssues.get(String(id).toLowerCase())
  return { saveIssue, enqueue, resume, resumeTask, confirmSend, cancel, get, list, active, activeFor, cleanup, stop, diagnostics, run, deliveryOf, historyInput, previewChat, resolveConflict, acceptPrevious }
}
export type TaskEngine = ReturnType<typeof createTaskEngine>
/**
 * v0.9.0 how a task actually reached (or will reach) its review chat: through Home Chat or directly, into a new chat or
 * the continued one. '' before that is decided (queued) or for a task of an earlier version (no chat decision kept).
 */
export type DispatchRoute = 'direct_new' | 'direct_reuse' | 'home_new' | 'home_reuse'
export function dispatchRoute(t: { mode?: string; chatReuse?: string }): DispatchRoute | '' {
  if (t.chatReuse !== 'new' && t.chatReuse !== 'reused') return ''
  return ((t.mode === 'home' ? 'home_' : 'direct_') + (t.chatReuse === 'reused' ? 'reuse' : 'new')) as DispatchRoute
}
export const ROUTE_TEXT: Record<DispatchRoute, string> = { direct_new: '直接派送 · 新建審核 Chat', direct_reuse: '直接派送 · 接續原審核 Chat', home_new: 'Home Chat 主控 · 新建審核 Chat', home_reuse: 'Home Chat 主控 · 接續原審核 Chat（指定 Chat ID）' }
export const isTaskTerminal = (t: { task?: string }) => TERMINAL.includes(t.task as TaskState)
export const isTaskBusy = (t: { comm?: number; task?: string }) => t.comm === 2 && PRE_SEND.includes(t.task as TaskState)
export { UUID }

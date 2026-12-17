import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * v0.9.0 continuing an earlier review chat (docs: v0.9.0 PoC report §5–§7).
 *
 * The same PR reviewed again by the same Bot goes to the review chat of its last review with `agent send` (never
 * worker-start), so the Bot keeps that chat's context. Everything else of the v0.7.2 channel stays: each review is one
 * plugin request with its own Orca request ID, ledger record, `[TFSPR-STATUS]` and history record.
 *
 * - The PR + Bot ↔ chat binding lives in the data center's SQLite database (table `review_chats`), keyed by TFS
 *   Collection, Project, Repository, PR ID and Bot ID. A chat is identified only by its `orca_session_id` UUID, which
 *   survives a closed tab, a released worker and an Orca restart (runtime IDs, terminal handles, dispatch IDs and titles
 *   do not).
 * - A continued chat keeps the SOUL.md, Skill, Agent, Model and Effort it was created with. Whenever one of them changed,
 *   the review type changed, the binding's continuation count reached the limit (v0.9.1: default 0 = unlimited), or the
 *   chat cannot be found or proven to be the Bot's, a new chat is needed; v0.9.1 shows that reason before anything is
 *   sent (dispatch.send) and the person confirms it.
 * - v0.9.1: the dispatch mode (direct / Home Chat) no longer decides anything here: each review goes the way the Bot is
 *   set now, into the same chat. Switching modes only matters for the Model / Effort: a Home Chat picks them through
 *   SOUL.md, so the plugin cannot prove a chat made one way matches the other way's settings; then the person decides
 *   (`ask`), never the plugin silently.
 * - A chat that is working, waiting for a person, blocked, or whose previous review has not ended is never sent to;
 *   this version does not queue such a review automatically (the person waits, or chooses a new chat).
 */
export const REUSE_SETTING = 'chatReuse.v1'
/** v0.9.1: 0 = unlimited (was 5 in v0.9.0; a limit the person saved is kept). */
export const REUSE_DEFAULT_LIMIT = 0
export const REUSE_MAX_LIMIT = 100
/** Orca chat states in which a new message would be queued behind (or merged into) an unfinished turn. */
export const BUSY_STATES = ['working', 'waiting', 'blocked']
/** The Orca version the continuation path was verified on (PoC 2026-12-16). */
export const REUSE_VERIFIED = '1.4.311'

/**
 * v0.9.1 defaults of the other review-chat settings (all Bots): reopen a continued chat's tab (on), and report each
 * finished Home Chat review back to its Home Chat (off: Orca has no way to post into a chat without an AI turn, so the
 * person turns it on knowingly; verified on Orca 1.4.311).
 */
export const REOPEN_DEFAULT = true
export const HOME_REPORT_DEFAULT = false
export type ReuseSettings = { limit: number; updatedAt?: string; limitSet: boolean; reopenTab: boolean; homeReport: boolean }
/**
 * The stored setting, or the default. A limit is used only when one was saved (v0.9.0 wrote `limit` only when the person
 * pressed 儲存上限, so a stored limit is always the person's own and survives the new default); a value out of range is
 * clamped; anything unreadable is the default.
 */
export function reuseSettingsOf(raw: unknown): ReuseSettings {
  const v: any = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const n = v.limit === null || v.limit === undefined || v.limit === '' ? NaN : Number(v.limit)
  const set = Number.isInteger(n) && n >= 0
  const limit = set ? Math.min(REUSE_MAX_LIMIT, n) : REUSE_DEFAULT_LIMIT
  return { limit, limitSet: set, ...(typeof v.updatedAt === 'string' ? { updatedAt: v.updatedAt } : {}),
    reopenTab: typeof v.reopenTab === 'boolean' ? v.reopenTab : REOPEN_DEFAULT, homeReport: typeof v.homeReport === 'boolean' ? v.homeReport : HOME_REPORT_DEFAULT }
}
/** The stored document after one change; fields not changed are kept exactly (a limit never saved stays unsaved). */
export function reuseSettingsPatch(raw: unknown, patch: { limit?: number; reopenTab?: boolean; homeReport?: boolean }, at: string) {
  const v: any = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {}
  if (patch.limit !== undefined) { v.limit = patch.limit; v.updatedAt = at }
  if (patch.reopenTab !== undefined) v.reopenTab = patch.reopenTab
  if (patch.homeReport !== undefined) v.homeReport = patch.homeReport
  v.changedAt = at
  return v
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** The collection URL as one key: lower case, no trailing slash. '' when it is not an http(s) URL. */
export function collectionKey(v: unknown): string {
  const s = String(v ?? '').trim()
  if (!/^https?:\/\/[^\s]+$/i.test(s)) return ''
  return s.replace(/\/+$/, '').toLowerCase()
}
export type BindingIdentity = { collection?: string; projectId?: string; repositoryId?: string; prId?: number; botId?: string }
/**
 * The binding key of a PR + Bot: [collection, project, repository, PR ID, Bot ID], or '' when any part is missing or
 * malformed (such a review always gets a new chat: a binding must never match another PR or Bot).
 */
export function bindingKey(t: BindingIdentity): string {
  const c = collectionKey(t.collection), p = String(t.projectId ?? '').toLowerCase(), r = String(t.repositoryId ?? '').toLowerCase(), b = String(t.botId ?? '').toLowerCase()
  if (!c || !p || !r || !UUID.test(b) || !Number.isSafeInteger(t.prId) || (t.prId as number) <= 0 || !/^[0-9a-z._-]{1,80}$/i.test(p) || !/^[0-9a-z._-]{1,80}$/i.test(r)) return ''
  return JSON.stringify([c, p, r, t.prId, b])
}

/**
 * What a chat was created with; a continued chat keeps all of it. `mode` is how it was created (direct: the plugin
 * launched it with `model` / `effort`, '' = Orca's default; home: Home Chat launched it, Model / Effort per SOUL.md).
 */
export type Fingerprint = { agent: string; model: string; effort: string; mode: string; scopeType: string; scopeLabel: string; skill: string; soulHash: string }
/**
 * v0.9.1 the Model / Effort a review would use now, as one comparable key: direct → the Bot's own setting; home →
 * whatever SOUL.md makes Home Chat choose (identified by the SOUL.md hash: the plugin never reads a model from it).
 */
export const modelKey = (f: Pick<Fingerprint, 'mode' | 'model' | 'effort' | 'soulHash'>) => f.mode === 'home' ? 'home|' + (f.soulHash || '?') : 'direct|' + (f.model || '') + '|' + (f.effort || '')
/** One stored binding (one row of `review_chats`). */
export type ChatBinding = Fingerprint & {
  key: string; collection: string; projectId: string; repositoryId: string; prId: number; botId: string; chatId: string
  /** Continuations sent to this chat after the review that created it. */
  reuseCount: number
  createdAt: string; updatedAt: string; createdRequestId: string; lastRequestId: string
  previousChatId?: string; replacedReason?: string
  /** A person accepted the status conflict of this request (the first result stays); `resolvedConflicts`: how many later results they saw. */
  resolvedRequestId?: string; resolvedConflicts?: number
  /** v0.9.1 the Model / Effort setting (modelKey) a person confirmed continuing this chat with, when it could not be proven. */
  compatAck?: string
}
/** The SQLite store of bindings (review-store.ts); absent with a JSON history or while the data center is unavailable. */
export type ChatStore = {
  get(key: string): ChatBinding | null
  put(b: ChatBinding): boolean
  list(limit?: number): ChatBinding[]
}

/** `state@version` of the Skill the brief relied on (a fallback brief and an installed Skill are different). */
export const skillTag = (s: { state?: string; version?: string } | undefined) => s ? (s.state || 'unknown') + '@' + (s.version || '') : 'none'

/** sha256 of a Bot's SOUL.md (BOM and line endings ignored), or '' when it cannot be read. */
export function soulHashOf(homePath: string | undefined, read: (f: string) => Buffer | string = f => readFileSync(f)): string {
  if (!homePath) return ''
  try { return createHash('sha256').update(String(read(join(homePath, 'SOUL.md'))).replace(/^﻿/, '').replace(/\r\n?/g, '\n')).digest('hex') } catch { return '' }
}
/**
 * A SOUL.md written for the old rule "a new chat for every review" (the v0.7.x Soul text, e.g. `--chat new` or 「每次…獨立
 * Chat」): the plugin never edits it, it only reminds the person (v0.9.0 continues the chat of the last review).
 */
export function soulCompat(text: string): string {
  const t = String(text || '')
  const hit = /--chat\s+new/i.test(t) || /每次[^\n。]{0,30}(新|獨立)[^\n。]{0,10}(chat|Chat|聊天|對話)/.test(t)
  return hit ? 'SOUL.md 仍寫著「每次審核都建立新的獨立 Chat」（例如 --chat new）；v0.9.0 起同一個 PR 的複審預設接續原審核 Chat。外掛不會修改 SOUL.md，請參考新版 Soul 範本手動更新，或在送審時選擇「建立新 Chat」。' : ''
}
export function soulTextOf(homePath: string | undefined): string {
  if (!homePath) return ''
  try { return String(readFileSync(join(homePath, 'SOUL.md'))) } catch { return '' }
}

/** Why a new chat was created instead of continuing (the text shown to the person and kept with the task). */
export const NEW_CHAT_TEXT: Record<string, string> = {
  first: '這個 PR 由此 Bot 第一次審核（沒有可接續的 Chat），建立新 Chat。',
  user_new: '你選擇建立新 Chat。',
  limit_reached: '原 Chat 已送審 {total} 次（首次 1 次＋接續 {n} 次），已達接續上限 {limit} 次，改建新 Chat。',
  agent_changed: 'Bot 的 Agent／Model／Effort 已變更（原 {from}，現 {to}）；舊 Chat 會沿用建立時的設定，改建新 Chat。',
  scope_changed: '審核類型已變更（原 {from}，現 {to}），改建新 Chat。',
  skill_changed: '共用審核 Skill 已變更（原 {from}，現 {to}）；舊 Chat 不會載入新版，改建新 Chat。',
  soul_changed: 'SOUL.md 已修改；舊 Chat 仍使用修改前的內容，改建新 Chat。',
  chat_missing: '原 Chat 在 Orca 已不存在，改建新 Chat。',
  chat_foreign: '原 Chat 不在此 Bot 的 Chat 清單（無法確認屬於此 Bot），改建新 Chat。',
  chat_fenced: '原 Chat 的對話已被替換，改建新 Chat。',
  no_store: '資料中心沒有可用的 SQLite 審核歷程，無法保存 Chat 對應，建立新 Chat。',
  store_error: '無法讀取 Chat 對應紀錄，建立新 Chat。',
  identity_incomplete: '這個 PR 缺少完整的 Collection／Project／Repository 識別，無法對應既有 Chat，建立新 Chat。',
  cli_no_all: 'Orca CLI 不支援列出已關閉的 Chat（bot chats --all），無法確認原 Chat，建立新 Chat。',
  chat_agent: '原審核 Chat 實際使用的 Agent（{from}）與 Bot 目前的 Agent（{to}）不同，改建新 Chat。',
}
/** v0.9.0 records may still name this reason (the mode no longer decides the chat in v0.9.1). */
export const LEGACY_REASON_TEXT: Record<string, string> = { mode_changed: '派送方式已變更（v0.9.0 規則），改建新 Chat。' }
/**
 * v0.9.1 the reason as the pre-send confirmation says it (「原因：…」), before anything is sent. `first` never asks.
 */
export const CONFIRM_TEXT: Record<string, string> = {
  user_new: '你選擇建立新 Chat。',
  limit_reached: '此審核 Chat 已送審 {total} 次（首次 1 次＋接續 {n} 次），已達接續上限 {limit} 次。',
  agent_changed: 'Bot 的 Agent／Model／Effort 已變更（原 {from}，現 {to}），原 Chat 會沿用建立時的設定。',
  chat_agent: '原審核 Chat 實際使用的 Agent（{from}）與 Bot 目前的 Agent（{to}）不同。',
  scope_changed: '審核類型已變更（原 {from}，現 {to}）。',
  skill_changed: '共用審核 Skill 的版本或相容狀態已變更（原 {from}，現 {to}），原 Chat 不會載入新版。',
  soul_changed: 'Bot 的 SOUL.md 內容已修改，原 Chat 仍使用修改前的內容。',
  chat_missing: '原審核 Chat 在 Orca 已不存在。',
  chat_foreign: '無法確認原審核 Chat 屬於此 Bot（不在此 Bot 的 Chat 清單）。',
  chat_fenced: '原審核 Chat 的對話已被替換。',
  no_store: '資料中心沒有可用的 SQLite 審核歷程，無法確認或保存 Chat 對應，無法安全接續原審核 Chat。',
  store_error: '無法讀取 Chat 對應紀錄，無法安全接續原審核 Chat。',
  identity_incomplete: '這個 PR 缺少完整的 Collection／Project／Repository 識別，無法安全接續原審核 Chat。',
  cli_no_all: 'Orca CLI 不支援列出已關閉的 Chat（bot chats --all），無法確認原審核 Chat。',
}
/** v0.9.1 the Model / Effort of the existing chat cannot be proven to match the current setting (the person decides). */
export const ASK_TEXT = '原審核 Chat 由{from}建立，本次為{to}；外掛無法確認原 Chat 實際使用的 Model／Effort 與目前設定相容。接續會沿用原 Chat 的 Model／Effort 與對話脈絡；建立新 Chat 則依目前設定。'

/** Why the review was not sent to the existing chat and nothing was sent (a person decides; never queued). */
export const BLOCK_TEXT: Record<string, string> = {
  chat_busy: '原審核 Chat 目前{state}，不會直接接續派送（本版本不自動排隊）；請等它結束後再送，或選擇建立新 Chat。',
  previous_open: '原審核 Chat 的前次審核（請求 {req}）尚未結案，不會直接接續派送；請等它結束、處理後再送，或選擇建立新 Chat。',
  previous_conflict: '原審核 Chat 的前次審核（請求 {req}）出現不一致的最終結果，需要確認；確認前不會接續派送。請到審核 Chat 查看後選擇「確認採用第一個結果並接續」（後續結果保留在歷程），或選擇建立新 Chat。',
  chat_unverified: '無法讀取原審核 Chat 的狀態，不能確認它是否空閒，未送出；請稍後再試，或選擇建立新 Chat。',
}
const STATE_TEXT: Record<string, string> = { working: '仍在執行中（working）', waiting: '正在等待使用者回應（waiting）', blocked: '被權限或確認擋住（blocked）' }
export const fill = (s: string, v: Record<string, string | number>) => s.replace(/\{(\w+)\}/g, (_, k) => String(v[k] ?? ''))
export const blockNote = (code: string, v: { state?: string; req?: string } = {}) => fill(BLOCK_TEXT[code] || code, { state: STATE_TEXT[v.state || ''] || v.state || '', req: v.req || '' })

export const show = (f: Fingerprint, k: 'agent' | 'mode' | 'scope' | 'skill') => k === 'agent' ? [f.agent || '—', f.model || 'Orca 預設', f.effort].filter(Boolean).join(' / ') : k === 'mode' ? (f.mode === 'home' ? 'Home Chat 主控' : '直接派送') : k === 'scope' ? (f.scopeLabel || f.scopeType || '未分類') : f.skill.replace(/^installed@/, '已安裝 ').replace(/^fallback@/, '完整審核內容 ').replace(/^none$/, '未使用').trim()

/**
 * `ask`: everything else allows continuing the chat, but its Model / Effort cannot be proven to match (it was created
 * the other way: direct vs Home Chat); `chatPolicy: 'reuse'` (the person's 「接續原 Chat」) or a stored `compatAck`
 * for exactly this setting continues it.
 */
export type ChatPlan =
  | { reuse: true; chatId: string; count: number; limit: number; binding: ChatBinding; accepted?: boolean }
  | { reuse: false; ask: true; reason: 'compat_unknown'; note: string; why: string; chatId: string; count: number; limit: number; binding: ChatBinding }
  | { reuse: false; ask?: false; reason: string; note: string; why: string; binding?: ChatBinding | null }
export type ChatPolicy = 'auto' | 'new' | 'reuse'
const askNote = (b: Fingerprint, now: Fingerprint) => fill(ASK_TEXT, { from: b.mode === 'home' ? ' Home Chat 主控（Model／Effort 依 SOUL.md）' : '直接派送（' + show(b, 'agent') + '）', to: now.mode === 'home' ? ' Home Chat 主控（Model／Effort 依 SOUL.md）' : '直接派送（' + show(now, 'agent') + '）' })
/**
 * The decision that needs no Orca call: continue the bound chat, create a new one (with the reason), or ask. The chat's
 * own state (exists, belongs to the Bot, idle, previous review closed, its actual Agent) is checked afterwards by the
 * task engine.
 *
 * v0.9.1 compatibility: Agent always; Model / Effort only when both sides are known — two direct settings compare as
 * they are, two Home Chat ones are the same while SOUL.md is (soul_changed covers a change); a direct one against a Home
 * Chat one is unknown (`ask`). The dispatch mode itself is no reason for a new chat.
 */
export function planChat(binding: ChatBinding | null, now: Fingerprint, limit: number, policy: ChatPolicy = 'auto'): ChatPlan {
  const make = (reason: string, v: Record<string, string | number> = {}) => ({ reuse: false as const, reason, note: fill(NEW_CHAT_TEXT[reason] || reason, v), why: fill(CONFIRM_TEXT[reason] || NEW_CHAT_TEXT[reason] || reason, v), binding })
  if (policy === 'new') return make('user_new')
  if (!binding) return make('first')
  const b = binding
  const known = b.mode !== 'home' && now.mode !== 'home', bothHome = b.mode === 'home' && now.mode === 'home'
  if (b.agent !== now.agent || known && (b.model !== now.model || b.effort !== now.effort)) return make('agent_changed', { from: show(b, 'agent'), to: show(now, 'agent') })
  if (b.scopeType !== now.scopeType || b.scopeLabel !== now.scopeLabel) return make('scope_changed', { from: show(b, 'scope'), to: show(now, 'scope') })
  if (b.skill !== now.skill) return make('skill_changed', { from: show(b, 'skill'), to: show(now, 'skill') })
  if (b.soulHash && now.soulHash && b.soulHash !== now.soulHash) return make('soul_changed')
  if (limit > 0 && b.reuseCount >= limit) return make('limit_reached', { n: b.reuseCount, total: b.reuseCount + 1, limit })
  const proven = known || bothHome
  const accepted = !proven && (policy === 'reuse' || !!b.compatAck && b.compatAck === modelKey(now))
  if (!proven && !accepted) { const note = askNote(b, now); return { reuse: false, ask: true, reason: 'compat_unknown', note, why: note, chatId: b.chatId, count: b.reuseCount + 1, limit, binding: b } }
  return { reuse: true, chatId: b.chatId, count: b.reuseCount + 1, limit, binding: b, ...(accepted ? { accepted: true } : {}) }
}
/** v0.9.1 the confirmation a plan needs before sending, as one comparable token (a changed plan never reuses an answer). */
export const planToken = (p: { kind: string; chatId?: string; reason?: string }) => createHash('sha256').update(['v1', p.kind, p.chatId || '', p.reason || ''].join('|')).digest('hex').slice(0, 20)

/**
 * Whether the chat may take a new message now: '' (idle), or the busy state. `places` from `agent show`; `read` from
 * `agent read` (its own state, and a pending question the chat waits on, which Orca 1.4.311 shows as the last entry).
 */
export function chatBusy(places: { state: string }[], read?: { state?: string; entries?: { kind: string; pending?: boolean }[] }): string {
  for (const s of BUSY_STATES) if (places.some(p => p.state === s)) return s
  if (read?.state && BUSY_STATES.includes(read.state)) return read.state
  const last = read?.entries?.[read.entries.length - 1]
  if (last && last.kind === 'question' && last.pending !== false) return 'waiting'
  return ''
}

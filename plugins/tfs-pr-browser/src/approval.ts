import { createHash } from 'node:crypto'
import { versionState, isCompletedReview } from './review-history'
import { REVIEW_TYPES, isReviewType } from './bot-profiles'

/*
 * v0.10.0 PR 快捷核准: what decides whether the logged-on person may approve a PR from the plugin. Pure functions over
 * data read just now (TFS) and the local review history; approval-service.ts does the reading, the confirmation token
 * and the one write. Nothing here guesses: anything that cannot be read or recognised blocks the approval.
 *
 * - AI review (aiGate): per Bot and review scope, its newest completed review; a later round of the same Bot and scope
 *   that the Bot itself ended as ⚪ 無法完成審核 for this version (or an unconfirmed one) blocks instead. A pass counts only when it is a
 *   structured result for exactly the current Source/Target SHA. Any scope whose newest result for this version (or a
 *   version that cannot be confirmed) needs changes blocks; a result of an earlier version does not (superseded by the
 *   push, and Bots that never took part are not required). A task still open, an unconfirmed STATUS conflict or a
 *   legacy send in flight blocks.
 * - TFS (tfsGate): active, not a draft, auto-complete off, the reviewed SHAs equal to the branch heads and the latest
 *   iteration, approval permission, no unresolved discussion of anyone (one thread = one discussion; deleted threads and
 *   system events never count; an unrecognised status is never taken for resolved), no reviewer voting "waiting for
 *   author" or "rejected". Reviewers who have not voted never block. The person need not be a reviewer yet: TFS adds them
 *   with the vote (shown before confirming).
 */
export type Reason = { code: string; text: string }
export type Basis = { requestId: string; botId: string; botName: string; scope: string; completedAt: string | null }
export type AiGate = { state: 'passed' | 'blocked' | 'none'; passed: Basis[]; blockers: Reason[] }

const HEX40 = /^[0-9a-f]{40}$/i
const sha = (v: unknown) => HEX40.test(String(v ?? '')) ? String(v).toLowerCase() : ''
const lc = (v: unknown) => String(v ?? '').trim().toLowerCase()
const newest = (r: any) => String(r?.completedAt || r?.resultReceivedAt || r?.sentAt || '')
/** The review scope of a record as people read it (the type the Bot had when it reviewed). */
export function scopeText(r: { scopeType?: string | null; scopeLabel?: string | null }): string {
  if (r.scopeType === 'custom') return String(r.scopeLabel || REVIEW_TYPES.custom)
  return isReviewType(r.scopeType) ? REVIEW_TYPES[r.scopeType] : '未分類審核'
}
const scopeKey = (r: any) => (isReviewType(r.scopeType) ? r.scopeType : 'legacy') + (r.scopeType === 'custom' ? '|' + lc(r.scopeLabel) : '')
const botLabel = (r: any) => '「' + (r.botName || '未知 Bot') + '」（' + scopeText(r) + '）'
const FINAL = (r: any) => r && r.botState === 'completed' && (r.verdict === 'passed' || r.verdict === 'changes')
/** A Bot's own ⚪ 無法完成審核 (reported as failed, or an incomplete verdict); dispatch failures and timeouts are not reviews. */
const UNABLE = (r: any) => !!r && (r.failureReason === 'bot_reported_failure' || r.failureReason === 'bot_reported_incomplete' || r.verdict === 'incomplete')
/** Review rounds in the order they were sent (a later send is a later round, whenever its result came). */
const sentOrder = (r: any) => String(r?.sentAt || newest(r))
/** The version a round was about: the reviewed SHAs, else the SHAs it was sent for. */
const roundVersion = (r: any, latest: { sourceSha?: string | null; targetSha?: string | null }) =>
  versionState({ reviewedSourceSha: r?.reviewedSourceSha || r?.sentSourceSha, reviewedTargetSha: r?.reviewedTargetSha || r?.sentTargetSha }, latest)

/**
 * The AI side of one PR. `records`: every history record of the PR (any Bot); `active`: its unfinished review tasks;
 * `legacyBusy`: a send of the legacy relay still queued or sending.
 */
export function aiGate(records: any[], latest: { sourceSha?: string | null; targetSha?: string | null }, o: { active?: { requestId?: string; botName?: string; task?: string }[]; legacyBusy?: boolean } = {}): AiGate {
  const passed: Basis[] = [], blockers: Reason[] = []
  if (!sha(latest.sourceSha) || !sha(latest.targetSha)) return { state: 'none', passed, blockers: [{ code: 'sha_unknown', text: 'PR 的 Source／Target SHA 無法確認。' }] }
  const groups = new Map<string, any[]>()
  for (const r of records || []) {
    if (!r || !lc(r.botId)) continue
    const k = lc(r.botId) + '|' + scopeKey(r)
    if (!groups.has(k)) groups.set(k, [])
    groups.get(k)!.push(r)
  }
  for (const list of groups.values()) {
    const last = list.filter(FINAL).sort((a, b) => newest(b).localeCompare(newest(a)))[0]
    // A later round of the same Bot and scope that ended in ⚪ for this version (or one that cannot be confirmed)
    // withdraws the earlier conclusion: the last word on this version is "could not review".
    const unable = list.filter(r => UNABLE(r) && (!last || sentOrder(r) > sentOrder(last)) && roundVersion(r, latest) !== 'outdated')
      .sort((a, b) => sentOrder(b).localeCompare(sentOrder(a)))[0]
    if (unable) {
      blockers.push(roundVersion(unable, latest) === 'current'
        ? { code: 'bot_unable', text: 'AI 審核 ' + botLabel(unable) + '對目前版本的最新一輪為「無法完成審核」，較早的結果不再作為依據。' }
        : { code: 'bot_unknown_version', text: 'AI 審核 ' + botLabel(unable) + '最新一輪為「無法完成審核」，且無法確認審核版本。' })
      continue
    }
    if (!last) continue
    const v = versionState(last, latest)
    if (v === 'outdated') continue
    const issues = Array.isArray(last.issues) ? last.issues.length : 0
    if (last.verdict === 'passed' && !issues) {
      if (v === 'current' && isCompletedReview(last)) passed.push({ requestId: String(last.requestId), botId: lc(last.botId), botName: String(last.botName || ''), scope: scopeText(last), completedAt: last.completedAt || last.resultReceivedAt || null })
      continue
    }
    const total = last.verdict === 'passed' ? issues : Number.isInteger(last.issueTotal) ? last.issueTotal : Array.isArray(last.issues) ? issues : null
    blockers.push(v === 'current'
      ? { code: 'bot_changes', text: 'AI 審核 ' + botLabel(last) + (last.verdict === 'passed' ? '結果不一致（通過但列出問題）' : '需要修正' + (total ? '（' + total + ' 項）' : '')) + '。' }
      : { code: 'bot_unknown_version', text: 'AI 審核 ' + botLabel(last) + '的需要修正結果無法確認審核版本。' })
  }
  for (const r of records || []) if (r?.statusConflict && Array.isArray(r.statusConflict.items) && r.statusConflict.items.length && !r.statusConflict.resolvedAt) { blockers.push({ code: 'status_conflict', text: 'AI 審核 ' + botLabel(r) + '有尚未確認的 STATUS 結果衝突。' }); break }
  const open = (o.active || [])[0]
  if (open) blockers.push({ code: 'task_open', text: '審核任務尚未結案（Bot「' + (open.botName || '未知') + '」' + (open.requestId ? '，請求 ' + String(open.requestId).slice(0, 8) : '') + '）。' })
  if (o.legacyBusy) blockers.push({ code: 'task_open', text: '舊版中繼的送審仍在處理中。' })
  return { state: passed.length ? (blockers.length ? 'blocked' : 'passed') : 'none', passed, blockers }
}

// ---- TFS side --------------------------------------------------------------------------------------------------------
const SYSTEM_THREAD = /^(VoteUpdate|RefUpdate|ReviewersUpdate|StatusUpdate|AutoCompleteUpdate|PolicyStatusUpdate|IsDraftUpdate|MergeAttempt|ResolvedStatusUpdate)$/
const OPEN = new Set(['active', 'pending']), RESOLVED = new Set(['fixed', 'wontFix', 'closed', 'byDesign'])
export const THREAD_STATUS: Record<string, string> = { active: '作用中', pending: '擱置中', fixed: '已解決', wontFix: '不會修正', closed: '已關閉', byDesign: '依設計' }
export const SUMMARY_MAX = 120
/** Raw comment text, whitespace collapsed and cut (never rendered as HTML; no AI). */
export const summaryOf = (text: unknown) => { const s = String(text ?? '').replace(/\s+/g, ' ').trim(); return s.length > SUMMARY_MAX ? s.slice(0, SUMMARY_MAX) + '…' : s }
export type ThreadItem = { id: number; status: string; statusText: string; author: string; summary: string; file: string; url: string }
export type ThreadFacts = { total: number; open: ThreadItem[]; unknown: ThreadItem[]; resolved: number; system: number; deleted: number }
/** One thread = one discussion; deleted threads and system events are counted apart, never as discussions. */
export function classifyThreads(threads: any[], web: string): ThreadFacts {
  const out: ThreadFacts = { total: 0, open: [], unknown: [], resolved: 0, system: 0, deleted: 0 }
  for (const t of threads) {
    const comments = Array.isArray(t?.comments) ? t.comments : []
    if (t?.isDeleted === true || comments.length && comments.every((x: any) => x?.isDeleted === true)) { out.deleted++; continue }
    const type = String(t?.properties?.CodeReviewThreadType?.$value ?? '')
    if (SYSTEM_THREAD.test(type) || comments.length && comments.every((x: any) => x?.commentType === 'system')) { out.system++; continue }
    out.total++
    const status = String(t?.status ?? '')
    if (RESOLVED.has(status)) { out.resolved++; continue }
    const first = comments.find((x: any) => x && x.isDeleted !== true && x.commentType !== 'system') || comments[0] || {}
    const id = Number(t?.id)
    const item: ThreadItem = { id: Number.isSafeInteger(id) ? id : 0, status, statusText: THREAD_STATUS[status] || (status ? '無法辨識（' + status.slice(0, 20) + '）' : '無狀態'),
      author: String(first?.author?.displayName || '未知'), summary: summaryOf(first?.content), file: String(t?.threadContext?.filePath || '').slice(0, 300),
      url: web && Number.isSafeInteger(id) ? web + '?_a=overview&discussionId=' + id : web }
    ;(OPEN.has(status) ? out.open : out.unknown).push(item)
  }
  return out
}
export const VOTE_TEXT: Record<number, string> = { 10: '核准', 5: '核准（附建議）', 0: '尚未投票', [-5]: '等待作者修正', [-10]: '拒絕核准' }
export type Negative = { id: string; name: string; vote: number; text: string; group: boolean }
export type TfsInput = {
  me: { id: string; name: string }
  pr: any
  threads: any[]
  iterations: any[]
  heads: { source: string; target: string }
  permission: boolean | null
  /** Policy evaluations of the PR (null: could not be read). */
  policies: any[] | null
  web: string
}
export type TfsFacts = {
  status: string; draft: boolean; autoComplete: boolean
  source: string; target: string; sourceHead: string; targetHead: string; iteration: { id: number; source: string; target: string } | null
  mine: { present: boolean; vote: number | null }
  negatives: Negative[]; threads: ThreadFacts; permission: boolean | null; resetOnPush: boolean | null
  reviewers: { id: string; vote: number; required: boolean; group: boolean; declined: boolean }[]
}
const MIN_REVIEWERS_POLICY = 'fa4e907d-c16b-4a4c-9dfa-4906e5d171dd'
/** Does the minimum-reviewers policy of this PR reset approvals on a push? true / false / null (none read or unknown). */
export function resetOnPushOf(policies: any[] | null): boolean | null {
  if (!Array.isArray(policies)) return null
  const mins = policies.filter(e => lc(e?.configuration?.type?.id) === MIN_REVIEWERS_POLICY && e?.configuration?.isEnabled !== false)
  if (!mins.length) return false
  return mins.some(e => e?.configuration?.settings?.resetOnSourcePush === true)
}
export function tfsFacts(x: TfsInput): TfsFacts {
  const p = x.pr || {}, me = lc(x.me.id)
  const reviewers = (Array.isArray(p.reviewers) ? p.reviewers : []).map((r: any) => ({ id: lc(r?.id), vote: Number(r?.vote ?? 0), required: r?.isRequired === true, group: r?.isContainer === true, declined: r?.hasDeclined === true, name: String(r?.displayName || r?.uniqueName || '未知') }))
  const mineRow = reviewers.find((r: any) => r.id === me && !r.group)
  const last = (Array.isArray(x.iterations) ? x.iterations : []).filter((i: any) => Number.isSafeInteger(i?.id)).sort((a: any, b: any) => b.id - a.id)[0]
  return {
    status: String(p.status ?? ''), draft: p.isDraft === true, autoComplete: !!p.autoCompleteSetBy,
    source: sha(p.lastMergeSourceCommit?.commitId), target: sha(p.lastMergeTargetCommit?.commitId), sourceHead: sha(x.heads.source), targetHead: sha(x.heads.target),
    iteration: last ? { id: last.id, source: sha(last.sourceRefCommit?.commitId), target: sha(last.targetRefCommit?.commitId) } : null,
    mine: { present: !!mineRow, vote: mineRow ? mineRow.vote : null },
    negatives: reviewers.filter((r: any) => r.vote < 0).map((r: any) => ({ id: r.id, name: r.name, vote: r.vote, group: r.group, text: VOTE_TEXT[r.vote] || '負面投票（' + r.vote + '）' })),
    threads: classifyThreads(Array.isArray(x.threads) ? x.threads : [], x.web), permission: x.permission, resetOnPush: resetOnPushOf(x.policies),
    reviewers: reviewers.map(({ id, vote, required, group, declined }: any) => ({ id, vote, required, group, declined })),
  }
}
/** Everything on the TFS side that stops the approval, in the order a person reads it. */
export function tfsBlockers(f: TfsFacts): Reason[] {
  const out: Reason[] = []
  if (f.status !== 'active') out.push({ code: 'not_active', text: f.status === 'completed' ? 'PR 已完成。' : f.status === 'abandoned' ? 'PR 已放棄。' : 'PR 不是作用中狀態（' + (f.status || '未知') + '）。' })
  if (f.draft) out.push({ code: 'draft', text: 'PR 為草稿。' })
  if (f.autoComplete) out.push({ code: 'auto_complete', text: 'PR 已啟用自動完成（Auto-complete），不提供快捷核准；外掛不會變更此設定，請到 TFS PR 頁面處理。' })
  if (!f.source || !f.target) out.push({ code: 'sha_unknown', text: 'PR 的 Source／Target SHA 無法確認。' })
  else {
    if (!f.sourceHead || f.sourceHead !== f.source) out.push({ code: 'source_moved', text: f.sourceHead ? '來源分支已有新的 Commit，TFS 尚未更新 PR 版本；請稍後重新整理並重新審核。' : '無法確認來源分支目前的 Commit。' })
    if (!f.targetHead || f.targetHead !== f.target) out.push({ code: 'target_moved', text: f.targetHead ? '目標分支已有新的 Commit，PR 的合併資訊尚未更新；請稍後重新整理並重新審核。' : '無法確認目標分支目前的 Commit。' })
    if (!f.iteration || f.iteration.source !== f.source) out.push({ code: 'iteration_mismatch', text: '最新 Iteration 與 PR 的 Source SHA 不一致，無法確認版本。' })
  }
  if (f.permission === false) out.push({ code: 'no_permission', text: '目前登入帳號沒有此存放庫的 PR 參與（投票）權限。' })
  else if (f.permission !== true) out.push({ code: 'permission_unknown', text: '無法確認目前登入帳號的核准權限。' })
  for (const n of f.negatives) out.push({ code: 'negative_vote', text: n.name + (n.group ? '（群組）' : '') + '：' + n.text + '。' })
  if (f.threads.open.length) out.push({ code: 'open_threads', text: '尚有 ' + f.threads.open.length + ' 則未解決的討論。' })
  if (f.threads.unknown.length) out.push({ code: 'unknown_threads', text: '有 ' + f.threads.unknown.length + ' 則討論的狀態無法辨識，不視為已解決。' })
  return out
}
/** Shown before confirming (never a reason to stop): adding oneself as reviewer, and votes that survive a push. */
export function tfsNotices(f: TfsFacts): Reason[] {
  const out: Reason[] = []
  if (!f.mine.present) out.push({ code: 'add_self', text: '您目前不在此 PR 的審核者名單中，核准後 TFS 將新增您為審核者，並投下核准票。' })
  if (f.resetOnPush === false) out.push({ code: 'no_reset', text: '此分支政策未設定「有新推送時重設核准票」：核准後若再有新的 Commit，您的核准票仍會保留，請自行留意。' })
  else if (f.resetOnPush === null) out.push({ code: 'reset_unknown', text: '無法確認分支政策是否會在有新推送時重設核准票：核准後若再有新的 Commit，核准票可能仍會保留。' })
  return out
}

// ---- Fingerprints (what a confirmation is bound to) --------------------------------------------------------------------
const hash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
/** The version the person confirmed: a change means the AI review no longer matches (re-review). */
export const versionSig = (f: TfsFacts) => hash([f.source, f.target, f.sourceHead, f.targetHead, f.iteration?.id ?? null, f.iteration?.source ?? null, f.iteration?.target ?? null])
/** Everything else the confirmation showed: a change shows the confirmation again. */
export function stateSig(me: string, f: TfsFacts, threads: any[], ai: AiGate) {
  const th = (Array.isArray(threads) ? threads : []).filter(t => !SYSTEM_THREAD.test(String(t?.properties?.CodeReviewThreadType?.$value ?? ''))).map(t => [t?.id, t?.status, t?.isDeleted === true, Array.isArray(t?.comments) ? t.comments.length : 0, t?.lastUpdatedDate]).sort((a, b) => Number(a[0]) - Number(b[0]))
  return hash([lc(me), f.status, f.draft, f.autoComplete, f.mine, f.permission, f.resetOnPush, [...f.reviewers].sort((a, b) => a.id.localeCompare(b.id)).map(r => [r.id, r.vote, r.required, r.group, r.declined]), th, ai.passed.map(b => b.requestId).sort(), ai.blockers.map(b => b.code + b.text)])
}
/**
 * After the write: what TFS shows now against what was confirmed. `approved` only when the person's own individual vote
 * is 10 and nothing else moved; anything else is for a person to check (never undone by the plugin).
 */
export function verifyAfter(before: TfsFacts, after: TfsFacts, me: string): { state: 'approved' | 'needs_review' | 'not_applied'; problems: string[] } {
  const problems: string[] = []
  if (after.mine.vote !== 10) return { state: after.mine.present ? 'needs_review' : 'not_applied', problems: ['重新讀取 TFS 後，您的投票為「' + (after.mine.vote === null ? '不在審核者名單' : VOTE_TEXT[after.mine.vote] || after.mine.vote) + '」，不是核准。'] }
  if (versionSig(before) !== versionSig(after)) problems.push('核准期間 PR 版本已變更（Source／Target 或 Iteration），核准票可能落在新版本上。')
  if (after.status !== 'active' || after.draft || after.autoComplete !== before.autoComplete) problems.push('核准期間 PR 狀態、草稿或自動完成設定已變更。')
  // A group's vote follows its members' (TFS updates it when a member votes): groups are compared without it.
  const others = (f: TfsFacts) => f.reviewers.filter(r => r.id !== lc(me) || r.group).map(r => [r.id, r.group ? '' : r.vote, r.required, r.group].join('|')).sort().join(',')
  if (others(before) !== others(after)) problems.push('核准期間其他審核者名單或投票已變更。')
  return { state: problems.length ? 'needs_review' : 'approved', problems }
}

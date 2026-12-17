import * as filesystem from 'node:fs'
import * as paths from 'node:path'
import * as cryptography from 'node:crypto'
import * as childProcesses from 'node:child_process'
import { REVIEW_TYPES, isReviewType } from './bot-profiles'

export type ReviewIssue = { severity: 'critical' | 'high' | 'medium' | 'low'; title: string }

export const createReviewHistory = (root: string) => reviewHistoryStore(root, { fs: filesystem, path: paths, crypto: cryptography, cp: childProcesses, model: reviewModel(cryptography, filesystem, paths) })

/**
 * The meaning of a review record, shared by the v0.6.0 JSON store and the v0.6.1 SQLite store: how one event
 * (a dispatch ledger entry or what a relay knows of one request) becomes a snapshot, how snapshots merge into the
 * durable record (appliedEvents makes a merge idempotent), and what a relay directory holds for one request.
 * Serialized into the relay with Function.prototype.toString(): self-contained, no outer names.
 */
export function reviewModel(crypto: any, fs?: any, path?: any) {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const phases = ['accepted', 'reviewing', 'needs_confirmation', 'completed', 'failed']
  const states = ['queued', 'sending', 'accepted', 'failed', 'rejected', 'expired', 'unknown']
  const hash = (v: any) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex')
  const read = (file: string): any => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }
  const names = (dir: string): string[] => { try { return fs.readdirSync(dir) } catch { return [] } }
  const text = (v: any) => typeof v === 'string' && v ? v.slice(0, 500) : null
  const date = (v: any) => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null
  const sha = (v: any) => /^[0-9a-f]{40}$/i.test(String(v)) ? String(v).toLowerCase() : null
  const url = (v: any) => { try { const u = new URL(v); return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash ? u.href : null } catch { return null } }
  // Preserve only protocol metadata, a recognized conclusion and explicit counts. Never persist raw bodies/code/secrets.
  const conclusion = (body: any) => {
    const lines = String(body || '').split(/\r?\n/).map((l: string) => l.replace(/\*\*|__/g, '').replace(/^[\s#>*\-•]+/, '').trim()).filter(Boolean)
    const verdict = /^(🟢\s*)?審核通過/.test(lines[0] || '') ? 'passed' : /^(🔴\s*)?審核未通過/.test(lines[0] || '') ? 'changes' : /^(⚪\s*)?無法完成審核/.test(lines[0] || '') ? 'incomplete' : null
    const counts: any = {}, levels: any = { '嚴重': 'critical', '高': 'high', '中': 'medium', '低': 'low' }
    let valid = true
    for (const line of lines.slice(1, 13)) {
      const rest = line.replace(/^(各等級)?(未修正的?)?問題(數量|統計)?\s*[：:]/, '')
      const re = /(?:🔴|🟠|🟡|🔵)?\s*(嚴重|高|中|低)\s*[：:]?\s*(\d{1,3})\s*(?:項|個|件)?/g, hits = [...rest.matchAll(re)]
      if (!hits.length || rest.replace(re, '').replace(/[、，,|｜／/·・;；\s]/g, '')) continue
      for (const h of hits) { const k = levels[h[1]]; if (k in counts) valid = false; counts[k] = Number(h[2]) }
    }
    const totals = lines.map((line: string) => /^(?:問題總數|問題總計|未修正問題總數)\s*[：:]\s*(\d{1,6})\s*(?:項|個|件)?$/.exec(line)).filter(Boolean).map((m: any) => Number(m[1]))
    return { verdict, counts: valid && Object.keys(counts).length ? counts : null, total: totals.length && totals.every((n: number) => n === totals[0]) ? totals[0] : null }
  }
  const code = (v: any) => typeof v === 'string' && /^[a-z0-9_]{1,40}$/.test(v) ? v : null
  // Structured results arrive validated by the relay; checked again here because history may be fed from elsewhere.
  const severities = ['critical', 'high', 'medium', 'low']
  const review = (v: any) => {
    if (!v || typeof v !== 'object' || !['passed', 'changes_required'].includes(v.conclusion)) return null
    const optionalSha = (x: any) => x === null || x === undefined ? null : sha(x) || undefined
    const sourceSha = optionalSha(v.sourceSha), targetSha = optionalSha(v.targetSha), reviewedAt = v.reviewedAt === null || v.reviewedAt === undefined ? null : date(v.reviewedAt) || undefined
    const issues = v.issues === null || v.issues === undefined ? null : Array.isArray(v.issues) && v.issues.length <= 200 && v.issues.every((i: any) => severities.includes(i?.severity) && typeof i.title === 'string' && i.title.trim() && i.title.length <= 300) ? v.issues.map((i: any) => typeof i.category === 'string' && i.category.trim() && i.category.length <= 40 ? { severity: i.severity, title: i.title.trim(), category: i.category.trim() } : { severity: i.severity, title: i.title.trim() }) : undefined
    const limitations = v.limitations === null || v.limitations === undefined ? null : Array.isArray(v.limitations) && v.limitations.length <= 50 && v.limitations.every((l: any) => typeof l === 'string' && l.trim() && l.length <= 500) ? v.limitations.map((l: string) => l.trim()) : undefined
    if ([sourceSha, targetSha, reviewedAt, issues, limitations].includes(undefined) || v.conclusion === 'changes_required' && issues && !issues.length) return null
    return { conclusion: v.conclusion, sourceSha, targetSha, reviewedAt, issues, limitations }
  }
  const snapshot = (input: any, source: string) => {
    if (!UUID.test(String(input?.requestId))) throw Object.assign(new Error('invalid_request'), { code: 'invalid_request' })
    const parts = typeof input.prKey === 'string' ? input.prKey.split('|') : []
    const keyed = parts.length === 4 && String(input.prId) === parts[3] ? parts : []
    const collection = url(input.collection) || url(keyed[0])
    const collectionId = UUID.test(String(input.collectionId || keyed[0])) ? String(input.collectionId || keyed[0]).toLowerCase() : null
    // Final structured results (schemaVersion 2) of this request, keyed by the reply that carried them.
    const reports = (Array.isArray(input.reports) ? input.reports : []).filter((x: any) => x && (x.requestId === undefined || x.requestId === input.requestId) && text(x.replyId) && ['completed', 'failed'].includes(x.phase))
    const structured = (id: string | null, phase: string | null) => {
      const rep = reports.find((x: any) => text(x.replyId) === id && x.phase === phase)
      if (!rep) return {}
      if (phase === 'failed') return text(rep.failureReason) ? { failureDetail: String(rep.failureReason).slice(0, 500) } : { reportError: 'invalid_report' }
      const value = review(rep.review)
      return value ? { review: value } : { reportError: 'invalid_report' }
    }
    const replies = (Array.isArray(input.replies) ? input.replies : []).filter((r: any) => r?.requestId === input.requestId).map((r: any) => {
      const id = text(r.id), phase = phases.includes(r.phase) ? r.phase : null
      return {
        id, requestId: input.requestId, phase,
        at: date(r.at), chatId: UUID.test(String(r.chatId)) ? r.chatId : null, system: r.system === 'timeout' ? 'timeout' : null,
        ...conclusion(r.body), source: 'legacy-status',
        schemaVersion: r.schemaVersion === 2 ? 2 : null, reportError: code(r.reportError) || code(r.statusError), ...structured(id, phase)
      }
    }).filter((r: any) => r.id)
    // A structured result whose reply fell out of the relay's last-30 window still counts.
    for (const rep of reports) if (!replies.some((r: any) => r.id === text(rep.replyId))) replies.push({ id: text(rep.replyId), requestId: input.requestId, phase: rep.phase, at: date(rep.receivedAt), chatId: null, system: null, verdict: null, counts: null, total: null, source: 'status-v2', schemaVersion: 2, reportError: null, ...structured(text(rep.replyId), rep.phase) })
    return {
      requestId: input.requestId.toLowerCase(), prKey: text(input.prKey), prId: Number.isSafeInteger(input.prId) ? input.prId : null,
      prUrl: url(input.prUrl), collection, collectionId, serverUrl: collection ? new URL(collection).origin : null, projectId: text(input.projectId) || (UUID.test(String(keyed[1])) ? keyed[1] : null), repositoryId: text(input.repositoryId || input.repoId) || (UUID.test(String(keyed[2])) ? keyed[2] : null),
      botId: UUID.test(String(input.botId)) ? input.botId.toLowerCase() : null, botName: text(input.botName),
      sentAt: date(input.sentAt || input.at), updatedAt: date(input.updatedAt || input.at),
      dispatchState: states.includes(input.state) ? input.state : null, messageId: /^msg_[a-z0-9]+$/i.test(String(input.messageId)) ? input.messageId : null,
      chatId: UUID.test(String(input.chatId)) ? input.chatId : null, sourceSha: sha(input.sha), targetSha: sha(input.targetSha),
      // Failure descriptions are categorical; free text may contain code/credentials.
      failureCode: input.reason || input.code ? (states.includes(input.state) ? 'dispatch_' + input.state : 'execution_incomplete') : null,
      timedOutAt: date(input.watch?.timedOutAt || input.timedOutAt), agentState: ['working', 'ended', 'error', 'missing', 'waiting_user'].includes(input.watch?.state || input.agentState) ? (input.watch?.state || input.agentState) : null,
      replies, source: /^[a-z0-9:_.-]+$/i.test(source) ? source : 'legacy',
      // v0.7.2 Orca CLI channel: what the worker itself knows of the task (never taken from the Bot's own words).
      ...cliFields(input)
    }
  }
  const TASKS = ['queued', 'launching', 'launched', 'sending', 'sent', 'delegating', 'delegated', 'reviewing', 'awaiting_result', 'needs_confirmation', 'validating', 'saving', 'completed', 'failed', 'needs_attention']
  const cliFields = (input: any) => input?.comm !== 2 ? {} : {
    comm: 2, dispatchMode: ['direct', 'home'].includes(input.mode) ? input.mode : null, taskState: TASKS.includes(input.task) ? input.task : null,
    operationId: /^\d{13}-[0-9a-f]{32}$/.test(String(input.operationId)) ? input.operationId : null,
    orcaRequestId: UUID.test(String(input.orcaRequestId)) ? String(input.orcaRequestId).toLowerCase() : null,
    homeChatId: UUID.test(String(input.homeChatId)) ? String(input.homeChatId).toLowerCase() : null,
    homeRequestId: UUID.test(String(input.homeRequestId)) ? String(input.homeRequestId).toLowerCase() : null,
    homeWorktreeId: typeof input.homeWorktreeId === 'string' && /^[a-z]+:[^\s]{1,200}$/i.test(input.homeWorktreeId) ? input.homeWorktreeId : null,
    agent: /^[a-z0-9._-]{1,40}$/i.test(String(input.snapshot?.agent ?? '')) ? input.snapshot.agent : null,
    model: /^[A-Za-z0-9._:\/-]{1,100}$/.test(String(input.snapshot?.model ?? '')) ? input.snapshot.model : null,
    effort: /^[a-z]{1,20}$/i.test(String(input.snapshot?.effort ?? '')) ? input.snapshot.effort : null,
    reviewKind: ['initial', 'rereview', 'repeat'].includes(input.reviewKind) ? input.reviewKind : null,
    settingsRev: Number.isSafeInteger(input.snapshot?.rev) ? input.snapshot.rev : null,
    failureCode: input.code && code(String(input.code)) ? 'cli_' + input.code : null,
    // v0.7.2 acceptance: how the reported SHA pair and the Home Chat delegation were verified (never inferred).
    shaCheck: ['sent', 'current', 'source_only', 'missing'].includes(input.shaCheck) ? input.shaCheck : null,
    delegationCheck: ['linked', 'request_unlinked'].includes(input.delegationCheck) ? input.delegationCheck : null,
    // v0.7.3: the official Skill as the worker found it at dispatch (installed = files present, never "loaded"), and what
    // the Bot reported about it and its review type (recorded, never used to validate).
    skillState: ['installed', 'fallback'].includes(input.skill?.state) ? input.skill.state : null,
    skillVersion: /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(String(input.skill?.version)) ? input.skill.version : null,
    skillReported: /^tfspr-review@\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(String(input.skillReported)) ? input.skillReported : null,
    reviewType: typeof input.reviewType === 'string' && input.reviewType.length <= 40 ? input.reviewType : null,
    // v0.8.0: how the worker chose the Bot (one-off / repository / project / global) and the Bot's review type at that
    // moment, from the task's own snapshot (never from the Bot's report); the earlier review a re-review continued from.
    routeSource: ['manual', 'repo', 'project', 'global'].includes(input.snapshot?.routeSource) ? input.snapshot.routeSource : null,
    scopeType: ['comprehensive', 'security', 'logic', 'performance', 'architecture', 'testing', 'custom'].includes(input.snapshot?.reviewType) ? input.snapshot.reviewType : null,
    scopeLabel: typeof input.snapshot?.reviewLabel === 'string' && input.snapshot.reviewLabel.trim() && input.snapshot.reviewLabel.length <= 40 ? input.snapshot.reviewLabel.trim() : null,
    basisRequestId: UUID.test(String(input.basis?.requestId)) ? String(input.basis.requestId).toLowerCase() : null,
    // v0.9.0: whether this review created its chat or continued the chat of an earlier review (and which continuation
    // it was), why a new chat was created, the request it continued from, and a status conflict (later final results of
    // this request that differ from the first, kept beside it, never replacing it).
    chatReuse: ['new', 'reused'].includes(input.chatReuse) ? input.chatReuse : null,
    // How the review actually reached its chat (review-tasks dispatchRoute): Home Chat or direct, new or continued.
    dispatchRoute: ['direct_new', 'direct_reuse', 'home_new', 'home_reuse'].includes(input.dispatchRoute) ? input.dispatchRoute : null,
    reuseCount: Number.isSafeInteger(input.reuseCount) && input.reuseCount >= 0 && input.reuseCount <= 10000 ? input.reuseCount : null,
    newChatReason: typeof input.newChatReason === 'string' && /^[a-z_]{1,40}$/.test(input.newChatReason) ? input.newChatReason : null,
    previousRequestId: UUID.test(String(input.previousRequestId)) ? String(input.previousRequestId).toLowerCase() : null,
    statusConflict: conflictOf(input.statusConflict),
  }
  /** A status conflict as kept in the record: counts, times and each later result's summary (bounded, no raw Bot text beyond 2000 characters each). */
  const conflictOf = (v: any) => {
    if (!v || typeof v !== 'object' || !Array.isArray(v.items) || !v.items.length) return null
    const items = v.items.slice(0, 10).map((x: any) => ({ replyId: text(x?.replyId), phase: ['completed', 'failed'].includes(x?.phase) ? x.phase : null, conclusion: ['passed', 'changes_required'].includes(x?.conclusion) ? x.conclusion : null,
      sourceSha: sha(x?.sourceSha), targetSha: sha(x?.targetSha), issueTotal: Number.isSafeInteger(x?.issueTotal) ? x.issueTotal : null, failureReason: typeof x?.failureReason === 'string' ? x.failureReason.slice(0, 300) : null,
      text: typeof x?.text === 'string' ? x.text.slice(0, 2000) : null, at: date(x?.at) })).filter((x: any) => x.replyId)
    if (!items.length) return null
    return { firstReplyId: text(v.firstReplyId), detectedAt: date(v.detectedAt), items, resolvedAt: date(v.resolvedAt), resolution: v.resolution === 'keep_first' ? 'keep_first' : null }
  }
  const empty = (id: string) => ({ schemaVersion: 1, requestId: id, serverUrl: null, collectionId: null, collection: null, projectId: null, repositoryId: null, prId: null, prKey: null, prUrl: null, botId: null, botName: null,
    sentAt: null, updatedAt: null, dispatchState: null, botState: 'unknown', agentState: null, chatId: null, messageId: null,
    sentSourceSha: null, sentTargetSha: null, reviewedSourceSha: null, reviewedTargetSha: null, verdict: null,
    completedAt: null, resultReceivedAt: null, issues: null, unverified: null, limitations: null, failureReason: null, timedOutAt: null,
    resultSchemaVersion: null, failureDetail: null, structuredError: null,
    legacyCounts: null, legacyTotal: null, finalReplyId: null, legacyReplies: [] as any[], sources: [] as string[], appliedEvents: [] as string[] })
  const merge = (r: any, e: any) => {
    const s = e.snapshot
    // Identity can be enriched, never reassigned to another PR/Bot/message/version.
    for (const k of ['prId', 'prUrl', 'botId', 'messageId', 'collectionId', 'collection', 'projectId', 'repositoryId', 'sourceSha', 'targetSha']) {
      const field = k === 'sourceSha' ? 'sentSourceSha' : k === 'targetSha' ? 'sentTargetSha' : k
      if (r[field] && s[k] && r[field] !== s[k]) throw Object.assign(new Error('identity_conflict'), { code: 'identity_conflict' })
    }
    for (const k of ['serverUrl', 'collectionId', 'collection', 'projectId', 'repositoryId', 'prId', 'prKey', 'prUrl', 'botId', 'botName', 'messageId', 'chatId']) if (!r[k] && s[k]) r[k] = s[k]
    if (!r.sentAt && s.sentAt) r.sentAt = s.sentAt
    if (!r.sentSourceSha) r.sentSourceSha = s.sourceSha
    if (!r.sentTargetSha) r.sentTargetSha = s.targetSha
    const newer = !r.updatedAt || !!s.updatedAt && s.updatedAt >= r.updatedAt
    if (s.dispatchState && (r.dispatchState === null || newer && (!['queued', 'sending'].includes(s.dispatchState) || ['queued', 'sending'].includes(r.dispatchState)))) r.dispatchState = s.dispatchState
    if (newer) { if (s.agentState) r.agentState = s.agentState; if (s.updatedAt) r.updatedAt = s.updatedAt }
    // The relay's review chat of this same request (reported or found by title) may move to a newer chat.
    if (newer && s.chatId) r.chatId = s.chatId
    if (s.timedOutAt && !r.timedOutAt) r.timedOutAt = s.timedOutAt
    // v0.7.2 CLI task facts: identifiers are kept once known; the task state follows the newest event.
    if (s.comm === 2) {
      for (const k of ['comm', 'dispatchMode', 'operationId', 'orcaRequestId', 'homeChatId', 'homeRequestId', 'homeWorktreeId', 'agent', 'model', 'effort', 'reviewKind', 'settingsRev', 'delegationCheck', 'skillState', 'skillVersion', 'skillReported', 'reviewType', 'routeSource', 'scopeType', 'scopeLabel', 'basisRequestId', 'chatReuse', 'dispatchRoute', 'reuseCount', 'newChatReason', 'previousRequestId']) if ((r[k] === null || r[k] === undefined) && s[k] !== null && s[k] !== undefined) r[k] = s[k]
      if (s.taskState && (newer || !r.taskState)) r.taskState = s.taskState
      if (s.shaCheck) r.shaCheck = s.shaCheck
      // A conflict only grows (more later results) or gets resolved; a resolution is never undone by an older event.
      if (s.statusConflict) {
        const a = r.statusConflict, b = s.statusConflict
        if (!a) r.statusConflict = b
        else {
          const items = [...a.items]; for (const x of b.items) if (!items.some((y: any) => y.replyId === x.replyId)) items.push(x)
          r.statusConflict = { ...a, items: items.slice(0, 10), resolvedAt: a.resolvedAt || b.resolvedAt, resolution: a.resolution || b.resolution }
          if (items.length > a.items.length && a.resolvedAt && !b.resolvedAt) { r.statusConflict.resolvedAt = null; r.statusConflict.resolution = null }
        }
      }
    }
    for (const reply of s.replies) {
      const known = r.legacyReplies.find((x: any) => x.id === reply.id)
      if (!known) { r.legacyReplies.push(reply); continue }
      // The same reply seen again with its structured result: enrich, never replace what is known.
      for (const k of ['schemaVersion', 'review', 'failureDetail']) if (known[k] == null && reply[k] != null) known[k] = reply[k]
      if (known.review || known.failureDetail) known.reportError = null
      else if (known.reportError == null && reply.reportError) known.reportError = reply.reportError
    }
    r.legacyReplies.sort((a: any, b: any) => String(a.at || '').localeCompare(String(b.at || '')))
    let final: any = r.finalReplyId ? r.legacyReplies.find((reply: any) => reply.id === r.finalReplyId) : null
    let phase = final?.phase || 'unknown'
    for (const reply of r.legacyReplies) {
      if (final || !reply.phase) continue
      if (reply.system === 'timeout') { phase = 'timeout'; continue }
      if (phase === 'timeout' && ['accepted', 'reviewing'].includes(reply.phase)) continue
      phase = reply.phase
      if (['completed', 'failed'].includes(phase)) final = reply
    }
    // A completed answer without a structured result yields to one of the same request that has it (e.g. the
    // v1 text arrived first); a valid structured result is never replaced by a later intermediate or text reply.
    if (final?.phase === 'completed' && !final.review) final = r.legacyReplies.find((x: any) => x.phase === 'completed' && x.review && !x.system) || final
    // Every reply here belongs to this request: the latest one naming its review chat wins.
    for (const reply of r.legacyReplies) if (reply.chatId) r.chatId = reply.chatId
    r.botState = phase
    for (const reply of r.legacyReplies) if (reply.at && (!r.updatedAt || reply.at > r.updatedAt)) r.updatedAt = reply.at
    if (final) {
      r.finalReplyId = final.id
      // Receipt time by the plugin; the Bot's own review time is completedAt (schemaVersion 2 only).
      r.resultReceivedAt = final.at
      const structured = final.schemaVersion === 2 || !!final.review || !!final.failureDetail
      r.resultSchemaVersion = structured ? 2 : 1
      // A schemaVersion 2 answer without a valid result stays unknown: no verdict or counts from its text.
      r.verdict = final.phase !== 'completed' ? null : final.review ? (final.review.conclusion === 'passed' ? 'passed' : 'changes') : structured ? null : final.verdict
      r.legacyCounts = structured ? null : final.counts
      r.legacyTotal = structured ? null : final.total ?? null
      r.reviewedSourceSha = final.review ? final.review.sourceSha : null
      r.reviewedTargetSha = final.review ? final.review.targetSha : null
      r.completedAt = final.review ? final.review.reviewedAt : null
      r.issues = final.review ? final.review.issues : null
      r.limitations = final.review ? final.review.limitations : null
      r.failureDetail = final.phase === 'failed' ? final.failureDetail ?? null : null
      r.structuredError = structured && !final.review && !final.failureDetail ? final.reportError || 'missing_result' : null
    }
    r.failureReason = final?.phase === 'failed' ? 'bot_reported_failure' : final?.verdict === 'incomplete' ? 'bot_reported_incomplete' : phase === 'timeout' ? 'relay_timeout' : ['failed', 'rejected', 'expired', 'unknown'].includes(r.dispatchState) ? (s.failureCode || 'dispatch_' + r.dispatchState) : null
    if (!r.sources.includes(s.source)) r.sources.push(s.source)
    r.appliedEvents.push(e.id)
    return r
  }
  /** A stored record in the shape v0.6.0 keeps (schemaVersion 1, the arrays merge needs). */
  const valid = (r: any, id?: string) => r?.schemaVersion === 1 && (id === undefined || r.requestId === id) && UUID.test(String(r?.requestId)) && Array.isArray(r.appliedEvents) && Array.isArray(r.legacyReplies) && Array.isArray(r.sources)
  /** One event per distinct snapshot: the same snapshot seen again is the same event (idempotent). */
  const eventOf = (input: any, source: string) => { const s = snapshot(input, source); return { id: hash(s), createdAt: new Date().toISOString(), snapshot: s } }
  /** The query() row: the record plus the counts the UI reads. */
  const withCounts = (r: any) => {
    const counts = r.issues ? r.issues.reduce((c: any, i: any) => { c[i.severity]++; return c }, { critical: 0, high: 0, medium: 0, low: 0 }) : r.legacyCounts
    return { ...r, issueCounts: counts, issueTotal: r.issues ? r.issues.length : r.legacyTotal ?? (counts && Object.keys(counts).length === 4 ? Object.values(counts).reduce((a: any, b: any) => a + b, 0) : null) }
  }
  const matches = (r: any, filter: any) => !Object.entries(filter).some(([k, v]) => r[k === 'sourceSha' ? 'sentSourceSha' : k === 'targetSha' ? 'sentTargetSha' : k] !== v)
  const order = (a: any, b: any) => String(b.sentAt || '').localeCompare(String(a.sentAt || '')) || a.requestId.localeCompare(b.requestId)
  /** Request IDs a relay directory holds data for. */
  const relayIds = (dir: string) => {
    const ids = new Set<string>()
    for (const sub of ['queue', 'claimed', 'done', 'results', 'tracking', 'reports']) for (const n of names(path.join(dir, sub))) if (UUID.test(n.slice(0, -5)) && n.endsWith('.json')) ids.add(n.slice(0, -5).toLowerCase())
    for (const n of names(path.join(dir, 'replies'))) {
      if (!/^msg_[a-z0-9]+\.json$/i.test(n)) continue
      const list = read(path.join(dir, 'replies', n))
      for (const r of Array.isArray(list) ? list : []) if (UUID.test(String(r?.requestId))) ids.add(String(r.requestId).toLowerCase())
    }
    return ids
  }
  /** Everything a relay directory knows about one request, or null when it cannot be tied to one dispatch identity. `saved`: the stored record, if any. */
  const relayInput = (dir: string, id: string, saved: any): any => {
    const candidates = ['done', 'claimed', 'queue', 'tracking'].map(sub => read(path.join(dir, sub, id + '.json'))).filter(v => v?.requestId === id)
    if (saved?.schemaVersion === 1 && saved.requestId === id && saved.prUrl && saved.botId) candidates.push({ requestId: id, prUrl: saved.prUrl, prId: saved.prId, prKey: saved.prKey, botId: saved.botId, botName: saved.botName, collection: saved.collection, collectionId: saved.collectionId, projectId: saved.projectId, repositoryId: saved.repositoryId, sha: saved.sentSourceSha, targetSha: saved.sentTargetSha, at: saved.sentAt, state: saved.dispatchState, messageId: saved.messageId })
    const req = candidates.find(v => v.prUrl && v.botId), res = read(path.join(dir, 'results', id + '.json')), tracking = read(path.join(dir, 'tracking', id + '.json'))
    if (!req || res && res.requestId !== id || req?.messageId && res?.messageId && req.messageId !== res.messageId) return null
    if (candidates.some(v => v.prUrl && v.prUrl !== req.prUrl || v.botId && v.botId !== req.botId)) return null
    const messageId = res?.messageId || req.messageId || candidates.find(v => v.messageId)?.messageId
    if (tracking?.messageId && messageId && tracking.messageId !== messageId) return null
    const replies = /^msg_[a-z0-9]+$/i.test(String(messageId)) ? read(path.join(dir, 'replies', messageId + '.json')) : []
    const reports = read(path.join(dir, 'reports', id + '.json'))
    return { ...req, ...(res || {}), at: req.at || req.sentAt || res?.at, updatedAt: res?.at || req.updatedAt || req.sentAt,
      state: res?.state || req.state || (fs.existsSync(path.join(dir, 'queue', id + '.json')) ? 'queued' : null),
      messageId, chatId: tracking?.chatId, timedOutAt: tracking?.timedOutAt, agentState: tracking?.state, replies: Array.isArray(replies) ? replies : [], reports: Array.isArray(reports) ? reports : [] }
  }
  /**
   * Request IDs of a relay directory whose data the durable record already holds, so its relay files may be cleaned.
   * `blocked`: requests with an event not applied yet (null: an unreadable one, which could belong to any request).
   * Not covered either: a missing or unreadable record, data that cannot be tied to one dispatch, or any
   * reply/result/chat/timeout the record does not have yet.
   */
  const coverage = (dir: string, blocked: Set<string> | null, recordOf: (id: string) => any) => {
    const covered = new Set<string>()
    if (!blocked) return covered
    for (const id of relayIds(dir)) {
      if (blocked.has(id)) continue
      const r = recordOf(id), input = relayInput(dir, id, r)
      if (!input || r?.schemaVersion !== 1 || r.requestId !== id || !Array.isArray(r.legacyReplies)) continue
      const has = (replyId: any) => r.legacyReplies.find((x: any) => x.id === text(replyId))
      if (input.state && states.includes(input.state) && !r.dispatchState) continue
      if (input.messageId && /^msg_[a-z0-9]+$/i.test(String(input.messageId)) && r.messageId !== input.messageId) continue
      if (UUID.test(String(input.chatId)) && !r.chatId || date(input.timedOutAt) && !r.timedOutAt) continue
      if (!input.replies.filter((x: any) => x?.requestId === id && text(x.id)).every((x: any) => has(x.id))) continue
      if (!input.reports.filter((x: any) => x && text(x.replyId)).every((x: any) => { const y = has(x.replyId); return y && (y.review || y.failureDetail || y.reportError) })) continue
      covered.add(id)
    }
    return covered
  }
  return { UUID, states, hash, read, names, text, date, snapshot, empty, merge, valid, eventOf, withCounts, matches, order, relayIds, relayInput, coverage }
}

/** Durable, local review history (v0.6.0 JSON layout). Serialized into the relay: keep this factory self-contained. */
export function reviewHistoryStore(root: string, modules?: { fs: any; path: any; crypto: any; cp?: any; model?: any }) {
  const fs = modules?.fs ?? require('node:fs'), path = modules?.path ?? require('node:path'), crypto = modules?.crypto ?? require('node:crypto')
  // The model must be given when this function is serialized on its own (it has no outer names).
  const m: ReturnType<typeof reviewModel> = modules?.model ?? reviewModel(crypto, fs, path)
  const { UUID, hash, read, names, merge, empty } = m
  const p = (...v: string[]) => path.join(root, ...v)
  const atomic = (file: string, value: any) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + '.' + crypto.randomUUID() + '.tmp'
    try {
      const fd = fs.openSync(tmp, 'wx')
      try { fs.writeFileSync(fd, JSON.stringify(value, null, 1)); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      fs.renameSync(tmp, file)
    } finally { try { fs.rmSync(tmp, { force: true }) } catch {} }
  }
  let lastError: any = null
  const error = (operation: string, e: any) => {
    // Never log input, raw Bot text, URLs or exception messages (which may carry credentials).
    lastError = { at: new Date().toISOString(), operation, code: String(e?.code || 'history_error') }
    console.error('[TFSPR review-history] ' + JSON.stringify(lastError))
    try { fs.mkdirSync(root, { recursive: true }); fs.appendFileSync(p('errors.jsonl'), JSON.stringify(lastError) + '\n') } catch {}
  }
  const recordFile = (id: string) => p('records', id + '.json')
  const indexFile = (key: string) => p('index', hash(key) + '.json')
  const indexKeys = (r: any) => [r.prUrl && 'url:' + r.prUrl, r.prKey && 'key:' + r.prKey].filter(Boolean) as string[]
  const indexRecord = (r: any) => { for (const key of indexKeys(r)) { const file = indexFile(key), ids = read(file); atomic(file, [...new Set([...(Array.isArray(ids) ? ids.filter((id: any) => UUID.test(id)) : []), r.requestId])]) } }
  /** A writer holds the lock for milliseconds: one this old belongs to a process that hung or whose PID was reused. */
  const STALE_LOCK_MS = 5 * 60000, EMPTY_LOCK_MS = 10000, STALE_REAP_MS = 30000
  const alive = (owner: number) => {
    try { process.kill(owner, 0); return true } catch (e: any) {
      if (e.code === 'ESRCH') return false
      if (e.code !== 'EPERM' || process.platform !== 'win32') return true
      // Windows can report EPERM for a dead PID; verify via the OS before reclaiming.
      try {
        const cp = modules?.cp ?? require('node:child_process')
        const listing = cp.execFileSync('tasklist.exe', ['/FI', 'PID eq ' + owner, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 5000, encoding: 'utf8' })
        return !String(listing).trim() || String(listing).includes('"' + owner + '"')
      } catch { return true }
    }
  }
  const readText = (file: string) => { try { return String(fs.readFileSync(file, 'utf8')) } catch { return null } }
  /** One reaper at a time. An election file left by a reaper that died mid-election is reclaimed after 30 seconds. */
  const elect = (file: string) => {
    const token = process.pid + ':' + crypto.randomUUID()
    try { fs.writeFileSync(file, token, { flag: 'wx' }); return token } catch (e: any) { if (e.code !== 'EEXIST') return '' }
    try {
      if (Date.now() - fs.statSync(file).mtimeMs < STALE_REAP_MS) return ''
      const before = readText(file), moved = file + '.' + crypto.randomUUID() + '.stale'
      fs.renameSync(file, moved)
      const after = readText(moved)
      fs.rmSync(moved, { force: true })
      if (after !== before) return '' // Raced with a fresh election: leave this round to it.
      fs.writeFileSync(file, token, { flag: 'wx' }); return token
    } catch { return '' }
  }
  const acquire = () => {
    fs.mkdirSync(root, { recursive: true })
    const file = p('writer.lock'), reap = p('reap.lock')
    const create = () => { try { fs.writeFileSync(file, String(process.pid), { flag: 'wx' }); return true } catch (e: any) { if (e.code !== 'EEXIST') throw e; return false } }
    if (create()) return true
    let content = '', age = 0
    try { content = String(fs.readFileSync(file, 'utf8')).trim(); age = Date.now() - fs.statSync(file).mtimeMs } catch (e: any) { if (e.code === 'ENOENT') return create(); throw e }
    const owner = Number(content)
    // Empty: a creator that has not written its PID yet, or died before it did (stale after 10 seconds).
    const stale = owner ? owner !== process.pid && (age > STALE_LOCK_MS || !alive(owner)) : age > EMPTY_LOCK_MS
    if (!stale) return false
    const token = elect(reap)
    if (!token) return false
    // Never unlink a lock that someone acquired after we read it.
    try { if (readText(file)?.trim() === content) fs.unlinkSync(file) } catch {} finally { if (readText(reap) === token) fs.rmSync(reap, { force: true }) }
    return create()
  }
  const load = (id: string): any => {
    const r = read(recordFile(id))
    if (m.valid(r, id)) return r
    if (!fs.existsSync(recordFile(id))) return empty(id)
    error('corrupt_record', { code: 'corrupt_record' })
    const events = names(p('journal', id)).filter(n => n.endsWith('.json')).map(n => read(p('journal', id, n))).filter(e => e?.snapshot?.requestId === id).sort((a, b) => Number.isInteger(a.sequence) && Number.isInteger(b.sequence) ? a.sequence - b.sequence : a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    if (!events.length) throw Object.assign(new Error('corrupt_record_without_journal'), { code: 'corrupt_record_without_journal' })
    let recovered = empty(id)
    for (const e of events) recovered = merge(recovered, e)
    return recovered
  }
  const drain = () => {
    let locked = false
    try {
      locked = acquire(); if (!locked) return false
      for (const n of names(p('pending')).filter(n => /^[a-f0-9]{64}\.json$/.test(n)).sort()) {
        const e = read(p('pending', n))
        try {
          if (!e || !UUID.test(String(e.snapshot?.requestId)) || e.id + '.json' !== n) throw Object.assign(new Error('invalid_event'), { code: 'invalid_event' })
          const r = load(e.snapshot.requestId)
          if (!r.appliedEvents.includes(e.id)) merge(r, e)
          atomic(p('journal', e.snapshot.requestId, e.id + '.json'), { ...e, sequence: r.appliedEvents.indexOf(e.id) })
          atomic(recordFile(r.requestId), r); indexRecord(r)
          fs.rmSync(p('pending', n))
        } catch (failure: any) {
          error('apply', failure)
          if (failure?.code === 'identity_conflict') try { atomic(p('conflicts', n), e); fs.rmSync(p('pending', n)) } catch (e: any) { error('isolate_conflict', e) }
        }
      }
      return true
    } catch (e: any) { error('retry', e); return false }
    finally { if (locked) try { fs.unlinkSync(p('writer.lock')) } catch {} }
  }
  const memoryPending = new Map<string, any>()
  const persist = (e: any) => {
    // Durable outbox first. Only identity-validated events enter the recovery journal.
    atomic(p('pending', e.id + '.json'), e)
  }
  const retry = () => {
    for (const [id, e] of memoryPending) try { persist(e); memoryPending.delete(id) } catch (e: any) { error('retry_enqueue', e) }
    return drain()
  }
  const ingest = (input: any, source = 'dispatch') => {
    try {
      const s = m.snapshot(input, source), id = hash(s)
      if (!fs.existsSync(p('journal', s.requestId, id + '.json')) || fs.existsSync(p('pending', id + '.json'))) {
        const e = { id, createdAt: new Date().toISOString(), snapshot: s }
        memoryPending.set(id, e)
        persist(e); memoryPending.delete(id)
      }
      retry(); return true
    } catch (e: any) { error('enqueue', e); return false }
  }
  const migrations: Record<string, any> = {}
  const migrateRelay = (dir: string) => {
    let imported = 0, unassociated = 0
    for (const id of m.relayIds(dir)) {
      const input = m.relayInput(dir, id, read(recordFile(id)))
      if (!input) { unassociated++; continue }
      if (ingest(input, 'relay:' + path.basename(dir))) imported++
    }
    migrations[path.basename(dir)] = { at: new Date().toISOString(), imported, unassociated }
    return { imported, unassociated }
  }
  /** Pending and isolated events of this process and others block their request; an unreadable one blocks all. */
  const blockedIds = (): Set<string> | null => {
    const blocked = new Set<string>()
    for (const e of memoryPending.values()) blocked.add(e.snapshot.requestId)
    for (const sub of ['pending', 'conflicts']) for (const n of names(p(sub)).filter(n => n.endsWith('.json'))) {
      const id = read(p(sub, n))?.snapshot?.requestId
      if (!UUID.test(String(id))) return null
      blocked.add(String(id).toLowerCase())
    }
    return blocked
  }
  const coverage = (dir: string) => m.coverage(dir, blockedIds(), (id: string) => read(recordFile(id)))
  const rebuildIndex = () => {
    let locked = false
    try {
      retry(); locked = acquire(); if (!locked) return false
      for (const n of names(p('index'))) if (/^[a-f0-9]{64}\.json$/.test(n)) fs.rmSync(p('index', n))
      for (const n of names(p('records'))) if (UUID.test(n.slice(0, -5)) && n.endsWith('.json')) try { const r = load(n.slice(0, -5)); atomic(recordFile(r.requestId), r); indexRecord(r) } catch (e: any) { error('rebuild_record', e) }
      atomic(p('index-ready.json'), { schemaVersion: 1 }); return true
    } catch (e: any) { error('rebuild_index', e); return false }
    finally { if (locked) try { fs.unlinkSync(p('writer.lock')) } catch {} }
  }
  const query = (filter: { requestId?: string; prUrl?: string; prKey?: string; botId?: string; sourceSha?: string | null; targetSha?: string | null; reviewedSourceSha?: string | null; reviewedTargetSha?: string | null } = {}) => {
    retry()
    if (!read(p('index-ready.json'))) rebuildIndex()
    let ids: string[]
    if (filter.requestId) ids = UUID.test(filter.requestId) ? [filter.requestId.toLowerCase()] : []
    else if (filter.prUrl || filter.prKey) {
      const file = indexFile(filter.prUrl ? 'url:' + filter.prUrl : 'key:' + filter.prKey)
      if (fs.existsSync(file) && !Array.isArray(read(file))) { error('corrupt_index', { code: 'corrupt_index' }); rebuildIndex() }
      ids = read(file) || []
    } else ids = names(p('records')).filter(n => n.endsWith('.json')).map(n => n.slice(0, -5))
    const out: any[] = []
    for (const id of ids) {
      if (!UUID.test(id) || !fs.existsSync(recordFile(id))) continue
      try {
        const r = load(id)
        if (!m.matches(r, filter)) continue
        out.push(m.withCounts(r))
      } catch (e: any) { error('query_record', e) }
    }
    return out.sort(m.order)
  }
  /**
   * Cheap change marker of one PR's records (index entry plus each record file's size and time), so a caller can keep
   * query() results until the history really changes. Pending events are applied first; null means "query again".
   */
  const stamp = (filter: { prUrl?: string; prKey?: string }) => {
    try {
      if (memoryPending.size || names(p('pending')).some(n => n.endsWith('.json'))) retry()
      if (!read(p('index-ready.json')) || !filter.prUrl && !filter.prKey) return null
      const file = indexFile(filter.prUrl ? 'url:' + filter.prUrl : 'key:' + filter.prKey)
      if (!fs.existsSync(file)) return 'none'
      const ids = read(file)
      if (!Array.isArray(ids)) return null
      return ids.map((id: any) => { try { const s = fs.statSync(recordFile(String(id))); return id + ':' + s.size + ':' + s.mtimeMs } catch { return id + ':-' } }).join(',')
    } catch { return null }
  }
  /** v0.6.1 migration: every stored request ID, and records read by the same rules as query() (journal recovery included). */
  const listIds = () => names(p('records')).filter(n => n.endsWith('.json') && UUID.test(n.slice(0, -5))).map(n => n.slice(0, -5).toLowerCase()).sort()
  const records = (ids: string[]) => {
    const out: any[] = [], failed: { requestId: string; code: string }[] = []
    for (const id of ids) { try { const r = load(id); if (m.valid(r, id)) out.push(r); else failed.push({ requestId: id, code: 'invalid_record' }) } catch (e: any) { failed.push({ requestId: id, code: String(e?.code || 'unreadable') }) } }
    return { records: out, failed }
  }
  return { root, engine: 'json' as const, ingest, retry, migrateRelay, coverage, query, stamp, rebuildIndex, listIds, records, diagnostics: () => ({ root, engine: 'json', pending: new Set([...names(p('pending')).map(n => n.replace(/\.json$/, '')), ...memoryPending.keys()]).size, conflicts: names(p('conflicts')).filter(n => n.endsWith('.json')).length, lastError, migrations }) }
}

/** The legacy store as a self-contained expression (`root => store`), for a generated script (relay.cjs, tests). */
export function legacyStoreSource(): string {
  return "(root) => (" + reviewHistoryStore.toString() + ")(root, { fs: require('node:fs'), path: require('node:path'), crypto: require('node:crypto'), cp: require('node:child_process'), model: (" + reviewModel.toString() + ")(require('node:crypto'), require('node:fs'), require('node:path')) })"
}

// ---- Shared result interface (worker side; not serialized into the relay). ----

export type ReviewRecord = ReturnType<ReturnType<typeof reviewHistoryStore>['query']>[number]
/** A level the Bot's legacy text did not list is null (unknown), never 0. */
export type SeverityCounts = { critical: number | null; high: number | null; medium: number | null; low: number | null }
/** current: both reviewed SHAs equal the latest; outdated: a known reviewed SHA differs; unknown: cannot be confirmed. */
export type VersionState = 'current' | 'outdated' | 'unknown'
const HEX40 = /^[0-9a-f]{40}$/i
const shaOf = (v: unknown) => HEX40.test(String(v)) ? String(v).toLowerCase() : ''

/** Counts per severity from the complete issue list, or the legacy text counts; null when unknown (never zeros). */
export function severityCounts(record: any): SeverityCounts | null {
  if (Array.isArray(record?.issues)) {
    const counts = { critical: 0, high: 0, medium: 0, low: 0 }
    for (const issue of record.issues) if (issue && issue.severity in counts) counts[issue.severity as keyof typeof counts]++
    return counts
  }
  const legacy = record?.legacyCounts, n = (v: unknown) => Number.isInteger(v) ? v as number : null
  return legacy && typeof legacy === 'object' ? { critical: n(legacy.critical), high: n(legacy.high), medium: n(legacy.medium), low: n(legacy.low) } : null
}

/**
 * Compares the version the Bot actually reviewed with the PR's latest Source/Target SHA. Only the reviewed SHAs of a
 * structured result count; the SHA the plugin sent is never taken for the reviewed one.
 */
export function versionState(record: any, latest: { sourceSha?: string | null; targetSha?: string | null }): VersionState {
  const pairs = [[shaOf(record?.reviewedSourceSha), shaOf(latest?.sourceSha)], [shaOf(record?.reviewedTargetSha), shaOf(latest?.targetSha)]]
  if (pairs.some(([reviewed, now]) => reviewed && now && reviewed !== now)) return 'outdated'
  return pairs.every(([reviewed, now]) => reviewed && now) ? 'current' : 'unknown'
}

/** A real, structured, completed review with both reviewed SHAs: the only kind that proves a version was reviewed. */
export function isCompletedReview(record: any): boolean {
  return !!record && record.botState === 'completed' && record.resultSchemaVersion === 2 && (record.verdict === 'passed' || record.verdict === 'changes') && !!shaOf(record.reviewedSourceSha) && !!shaOf(record.reviewedTargetSha)
}

/**
 * The latest completed review of this Bot for exactly this PR and version (same Server/Collection, Project,
 * Repository, PR, Bot, reviewed Source and Target SHA). Sends, failures, drafts, timeouts and other Bots never count.
 * Finding none does not prove the PR was never reviewed: history covers this computer only.
 */
export function findSameVersionReview(records: any[], q: { botId: string; prUrl: string; prId?: number; collectionId?: string; projectId?: string; repositoryId?: string; sourceSha: string; targetSha: string }): any | null {
  const source = shaOf(q.sourceSha), target = shaOf(q.targetSha), same = (a: any, b: any) => !a || !b || String(a).toLowerCase() === String(b).toLowerCase()
  if (!source || !target) return null
  const hits = (records || []).filter(r => isCompletedReview(r) && String(r.botId).toLowerCase() === String(q.botId).toLowerCase() && r.prUrl === q.prUrl
    && same(r.prId, q.prId) && same(r.collectionId, q.collectionId) && same(r.projectId, q.projectId) && same(r.repositoryId, q.repositoryId)
    && r.reviewedSourceSha === source && r.reviewedTargetSha === target)
  return hits.sort((a, b) => String(b.completedAt || b.resultReceivedAt || '').localeCompare(String(a.completedAt || a.resultReceivedAt || '')))[0] ?? null
}

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low']
const newest = (r: any) => String(r?.completedAt || r?.resultReceivedAt || r?.sentAt || '')
/**
 * One record as the review UI shows it (list badge, tooltip, and the PR detail later). Facts only, never inferred:
 * - conclusion: passed / changes / incomplete (legacy ⚪) / inconsistent (a pass that lists issues, which the review
 *   rules forbid: neither a pass nor zero issues) / null (no reliable conclusion).
 * - issues: sorted 嚴重 → 低, same severity in the Bot's order; null when the Bot did not list them.
 * - counts/total: null (or a null level) when unknown, never 0.
 */
export function reviewView(record: any, latest: { sourceSha?: string | null; targetSha?: string | null }) {
  if (!record) return null
  const issues = Array.isArray(record.issues) ? record.issues.map((i: any, n: number) => ({ i, n })).sort((a: any, b: any) => SEVERITY_ORDER.indexOf(a.i.severity) - SEVERITY_ORDER.indexOf(b.i.severity) || a.n - b.n).map((x: any) => ({ severity: x.i.severity, title: String(x.i.title) })) : null
  const counts = severityCounts(record)
  const all = !!counts && Object.values(counts).every(v => Number.isInteger(v))
  const total = issues ? issues.length : Number.isInteger(record.legacyTotal) ? record.legacyTotal : all ? Object.values(counts!).reduce((a: number, b) => a + (b as number), 0) : null
  const completed = record.botState === 'completed'
  const verdict = completed ? record.verdict : null
  const conclusion = verdict === 'passed' ? (issues && issues.length ? 'inconsistent' : 'passed') : verdict === 'changes' || verdict === 'incomplete' ? verdict : null
  return {
    requestId: record.requestId, botId: record.botId, botName: record.botName ?? null, prUrl: record.prUrl ?? null,
    sentAt: record.sentAt ?? null, updatedAt: record.updatedAt ?? null, dispatchState: record.dispatchState ?? null, botState: record.botState ?? 'unknown',
    timedOutAt: record.timedOutAt ?? null, structured: record.resultSchemaVersion === 2, conclusion,
    completedAt: record.completedAt ?? null, resultReceivedAt: record.resultReceivedAt ?? null,
    sentSourceSha: record.sentSourceSha ?? null, sentTargetSha: record.sentTargetSha ?? null,
    reviewedSourceSha: record.reviewedSourceSha ?? null, reviewedTargetSha: record.reviewedTargetSha ?? null,
    issues, counts, total, limitations: Array.isArray(record.limitations) ? record.limitations : null, unverified: Array.isArray(record.unverified) ? record.unverified : null,
    failureReason: record.failureReason ?? null, failureDetail: record.failureDetail ?? null, structuredError: record.structuredError ?? null,
    versionState: versionState(record, latest),
    // v0.8.0: what the worker recorded about the task (configured values; null = not recorded, e.g. older versions).
    comm: record.comm === 2 ? 2 : null, legacy: record.comm !== 2, botKnown: !!record.botId,
    scopeType: record.scopeType ?? null, scopeLabel: record.scopeLabel ?? null, routeSource: record.routeSource ?? null,
    round: record.reviewKind ? (record.reviewKind === 'initial' ? 'review' : 'rereview') : null, reviewKind: record.reviewKind ?? null,
    dispatchMode: record.dispatchMode ?? null, agent: record.agent ?? null, model: record.comm === 2 ? record.model ?? '' : null, effort: record.comm === 2 ? record.effort ?? '' : null,
    shaCheck: record.shaCheck ?? null, taskState: record.taskState ?? null, basisRequestId: record.basisRequestId ?? null, reportedType: record.reviewType ?? null,
    // v0.9.0: the chat of this review (new or continued, which continuation), why a new one was made, and a status conflict.
    chatId: record.chatId ?? null, chatReuse: record.chatReuse ?? null, dispatchRoute: record.dispatchRoute ?? null, reuseCount: Number.isInteger(record.reuseCount) ? record.reuseCount : null, newChatReason: record.newChatReason ?? null,
    previousRequestId: record.previousRequestId ?? null, statusConflict: record.statusConflict ?? null,
  }
}
export type ReviewView = NonNullable<ReturnType<typeof reviewView>>
/**
 * What the review UI needs of one PR and one Bot, from the durable history only:
 * - current: the record of the task the panel tracks (its request ID), or without one this Bot's newest record.
 * - lastValid: this Bot's newest completed review with a passed/changes conclusion (may be `current` itself).
 * - reviewCount: how many reviews of this PR this Bot completed with a conclusion, on this computer.
 * Records of another PR, another Bot or another request are never used.
 */
export function reviewDigest(records: any[], latest: { sourceSha?: string | null; targetSha?: string | null }, q: { botId: string; prUrl: string; requestId?: string; expectedBotId?: string }) {
  const bot = String(q.botId || '').toLowerCase()
  const own = (records || []).filter(r => r && r.prUrl === q.prUrl && String(r.botId || '').toLowerCase() === bot)
  const byTime = [...own].sort((a, b) => String(b.sentAt || '').localeCompare(String(a.sentAt || '')))
  const current = q.requestId ? own.find(r => r.requestId === String(q.requestId).toLowerCase()) ?? null : byTime[0] ?? null
  const valid = own.filter(r => r.botState === 'completed' && (r.verdict === 'passed' && !(Array.isArray(r.issues) && r.issues.length) || r.verdict === 'changes'))
  const lastValid = valid.sort((a, b) => newest(b).localeCompare(newest(a)))[0] ?? null
  return {
    botId: bot, prUrl: q.prUrl, latest: { sourceSha: latest.sourceSha || null, targetSha: latest.targetSha || null },
    current: reviewView(current, latest), lastValid: reviewView(lastValid, latest),
    reviewCount: own.filter(r => r.botState === 'completed' && (r.verdict === 'passed' || r.verdict === 'changes')).length,
    ...multiBot(records, latest, q.prUrl, bot, String(q.expectedBotId || '').toLowerCase()),
  }
}
/**
 * v0.8.0 the other Bots' results of the same PR, each kept apart (never merged into this Bot's result): per Bot its
 * newest completed review with a passed / changes conclusion, its review type and whether it is for the latest version.
 * `expected`: the Bot this PR goes to by default, when it is not the digest's Bot — whether it reviewed the latest
 * version itself (another Bot's pass never counts for it).
 */
function multiBot(records: any[], latest: { sourceSha?: string | null; targetSha?: string | null }, prUrl: string, bot: string, expected: string) {
  const mine = (records || []).filter(r => r && r.prUrl === prUrl)
  const valid = mine.filter(r => r.botState === 'completed' && (r.verdict === 'passed' && !(Array.isArray(r.issues) && r.issues.length) || r.verdict === 'changes')).sort((a, b) => newest(b).localeCompare(newest(a)))
  const others: any[] = []
  for (const r of valid) {
    const id = String(r.botId || '').toLowerCase()
    if (!id || id === bot || others.some(o => o.botId === id)) continue
    const v = reviewView(r, latest)!
    others.push({ botId: id, botName: r.botName ?? null, scopeType: r.scopeType ?? null, scopeLabel: r.scopeLabel ?? null, requestId: r.requestId, conclusion: v.conclusion, total: v.total, versionState: v.versionState, at: r.completedAt || r.resultReceivedAt || null })
    if (others.length >= 10) break
  }
  const out: any = { others }
  if (expected && expected !== bot) {
    const e = valid.find(r => String(r.botId || '').toLowerCase() === expected)
    out.expected = { botId: expected, reviewed: !!e, current: !!e && isCompletedReview(e) && versionState(e, latest) === 'current', last: e ? { requestId: e.requestId, conclusion: reviewView(e, latest)!.conclusion, versionState: versionState(e, latest), at: e.completedAt || e.resultReceivedAt || null } : null }
  }
  return out
}

/** Latest result, every review (newest first) and counts of one PR (optionally one Bot), against the latest version. */
export function reviewSummary(records: any[], latest: { sourceSha?: string | null; targetSha?: string | null }, botId?: string) {
  const own = (records || []).filter(r => !botId || String(r.botId).toLowerCase() === botId.toLowerCase())
  const result = own.find(r => r.botState === 'completed' || r.botState === 'failed') ?? null
  return {
    latest: result ? { ...result, counts: severityCounts(result), versionState: versionState(result, latest) } : null,
    history: own.map(r => ({ requestId: r.requestId, botId: r.botId, botName: r.botName, sentAt: r.sentAt, botState: r.botState, verdict: r.verdict, completedAt: r.completedAt, resultReceivedAt: r.resultReceivedAt, reviewedSourceSha: r.reviewedSourceSha, reviewedTargetSha: r.reviewedTargetSha, issueTotal: r.issueTotal ?? null, counts: severityCounts(r), failureReason: r.failureReason, failureDetail: r.failureDetail ?? null, versionState: versionState(r, latest) })),
  }
}

const sentTime = (r: any) => { const t = Date.parse(r?.sentAt); return Number.isFinite(t) ? t : NaN }
const IN_FLIGHT_STATES = ['accepted', 'reviewing', 'needs_confirmation', 'unknown']
/**
 * What one task came to: completed (a passed/changes conclusion the rules accept), running (sent within a day and no
 * final answer yet) or incomplete (failure, timeout, undelivered, or ended without a usable conclusion).
 */
export function taskOutcome(view: ReviewView, now = Date.now()): 'completed' | 'running' | 'incomplete' {
  if (view.botState === 'completed') return view.conclusion === 'passed' || view.conclusion === 'changes' ? 'completed' : 'incomplete'
  if (view.botState === 'failed' || view.botState === 'timeout' || view.timedOutAt) return 'incomplete'
  if (view.dispatchState && !['queued', 'sending', 'accepted'].includes(view.dispatchState)) return 'incomplete'
  const sent = sentTime(view)
  return IN_FLIGHT_STATES.includes(view.botState) && Number.isFinite(sent) && now - sent < 24 * 3600000 ? 'running' : 'incomplete'
}
export const TIMELINE_PAGE = 10, TREND_POINTS = 6
/**
 * Every review task of one PR on this computer (all Bots), for the PR detail: newest first by send time (a late report
 * never moves a task), each with its order number, in pages. Trends per Bot use only completed tasks with a reliable
 * issue total, oldest first, the latest TREND_POINTS of them; failures, timeouts and unknown totals are never taken
 * for 0. `botId` (the PR's tracked or selected Bot) is listed first.
 */
/** v0.8.0 history filter keys: a Bot ('' all; 'unknown' records without a Bot), a review type ('legacy' = unclassified), a round. */
export type TimelineFilter = { bot?: string; type?: string; round?: string; outcome?: string; version?: string }
const typeKey = (r: any) => r.scopeType || 'legacy'
const roundKey = (r: any) => r.reviewKind ? (r.reviewKind === 'initial' ? 'review' : 'rereview') : 'unknown'
const botKey = (r: any) => String(r.botId || '').toLowerCase() || 'unknown'
export function reviewTimeline(records: any[], latest: { sourceSha?: string | null; targetSha?: string | null }, q: { prUrl: string; botId?: string; offset?: number; limit?: number; now?: number; filter?: TimelineFilter }) {
  const now = q.now ?? Date.now()
  const all = (records || []).filter(r => r && r.prUrl === q.prUrl && typeof r.requestId === 'string')
  // Facets over every task of the PR (the choices stay visible while a filter is on). Names are those at the time.
  const facet = (key: (r: any) => string, label: (r: any) => string) => { const m = new Map<string, { key: string; label: string; count: number }>(); for (const r of [...all].sort((a, b) => String(b.sentAt || '').localeCompare(String(a.sentAt || '')))) { const k = key(r); const e = m.get(k); if (e) e.count++; else m.set(k, { key: k, label: label(r), count: 1 }) } return [...m.values()] }
  const facets = { bots: facet(botKey, r => r.botId ? r.botName || '（名稱未記錄）' : '未知 Bot'), types: facet(typeKey, r => r.scopeType === 'custom' ? REVIEW_TYPES.custom : isReviewType(r.scopeType) ? REVIEW_TYPES[r.scopeType as keyof typeof REVIEW_TYPES] : '未分類（舊版歷程）'), rounds: facet(roundKey, r => ({ review: '審核', rereview: '複審', unknown: '未記錄' } as any)[roundKey(r)]) }
  const f = q.filter || {}
  const outcomeOf = (r: any) => taskOutcome(reviewView(r, latest)!, now), versionOf = (r: any) => versionState(r, latest)
  const own = all.filter(r => (!f.bot || botKey(r) === String(f.bot).toLowerCase()) && (!f.type || typeKey(r) === f.type) && (!f.round || roundKey(r) === f.round) && (!f.outcome || outcomeOf(r) === f.outcome) && (!f.version || versionOf(r) === f.version))
  const timed = own.filter(r => Number.isFinite(sentTime(r))).sort((a, b) => sentTime(a) - sentTime(b) || a.requestId.localeCompare(b.requestId))
  const untimed = own.filter(r => !Number.isFinite(sentTime(r))).sort((a, b) => a.requestId.localeCompare(b.requestId))
  // The order number counts every task of the PR, so a filtered list keeps the same 「第 N 次」.
  const ordinal = new Map(all.filter(r => Number.isFinite(sentTime(r))).sort((a, b) => sentTime(a) - sentTime(b) || a.requestId.localeCompare(b.requestId)).map((r, i) => [r.requestId, i + 1]))
  const rows = [...timed].reverse().concat(untimed).map(r => {
    const view = reviewView(r, latest)!
    return { ...view, ordinal: ordinal.get(r.requestId) ?? null, outcome: taskOutcome(view, now), hasChat: /^[0-9a-f-]{36}$/i.test(String(r.chatId || '')) }
  })
  const offset = Math.max(0, Math.min(rows.length, Math.floor(Number(q.offset) || 0))), limit = Math.max(1, Math.min(50, Math.floor(Number(q.limit) || TIMELINE_PAGE)))
  const bots = new Map<string, { botId: string; botName: string | null; points: any[] }>()
  for (const v of [...rows].reverse()) {
    if (v.outcome !== 'completed' || !Number.isInteger(v.total) || v.ordinal === null) continue
    const id = String(v.botId || '').toLowerCase()
    if (!bots.has(id)) bots.set(id, { botId: id, botName: v.botName, points: [] })
    bots.get(id)!.points.push({ requestId: v.requestId, ordinal: v.ordinal, total: v.total, conclusion: v.conclusion, at: v.completedAt || v.resultReceivedAt || v.sentAt })
  }
  const first = String(q.botId || '').toLowerCase()
  const trends = [...bots.values()].filter(b => b.points.length >= 2).sort((a, b) => (a.botId === first ? 0 : 1) - (b.botId === first ? 0 : 1))
    .map(b => ({ ...b, omitted: Math.max(0, b.points.length - TREND_POINTS), points: b.points.slice(-TREND_POINTS) }))
  const count = (o: string) => rows.filter(v => v.outcome === o).length
  return { prUrl: q.prUrl, total: rows.length, all: all.length, filtered: !!(f.bot || f.type || f.round || f.outcome || f.version), facets, completed: count('completed'), running: count('running'), incomplete: count('incomplete'), offset, limit, items: rows.slice(offset, offset + limit), trends }
}

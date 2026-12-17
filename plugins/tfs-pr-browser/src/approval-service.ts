import { randomUUID } from 'node:crypto'
import { GUID, type JsonGet, type PR } from './core'
import type { NativeReply } from './client'
import { tfsFacts, tfsBlockers, tfsNotices, versionSig, stateSig, verifyAfter, VOTE_TEXT, type AiGate, type Reason, type TfsFacts } from './approval'

/*
 * v0.10.0 PR 快捷核准 (worker side). The person asks to approve one PR; the worker reads everything again from TFS and
 * the local review history, and answers with what it found. Only when nothing blocks does the answer carry a
 * confirmation token: random, held only in this worker's memory, bound to the PR, the TFS identity, the version and
 * everything the confirmation showed, valid for TOKEN_MS and usable once. Confirming re-reads everything again and
 * compares; any change shows the confirmation again (a version change asks for a new review). The operation is recorded
 * in the SQLite history before the one PUT; no record, no write. A lost answer is never sent again: the vote is read
 * back, and what cannot be proven stays "核准結果待確認" until the person asks to check it. The panel never supplies the
 * identity, the vote, the URL or the method; and nothing here ever undoes a vote, changes another reviewer, merges or
 * completes a PR, or touches auto-complete.
 */
export const TOKEN_MS = 3 * 60000
export const WRITE_TIMEOUT_MS = 50000
const READ_TIMEOUT_MS = 60000
export type ApprovalRecord = { operationId: string; prKey: string; state: string; reason: string | null; sourceSha: string; targetSha: string; reviewerId: string; reviewerName: string; voteAfter: number | null; createdAt: string; updatedAt: string; finishedAt: string | null; wasReviewer: boolean; voteBefore: number | null; basisRequestIds: string[]; acknowledged: string[] }
export type ApprovalStore = {
  begin(a: any): ApprovalRecord | null
  finish(id: string, from: string, r: { state: string; voteAfter?: number | null; reason?: string | null }): boolean
  get(id: string): ApprovalRecord | null
  forPr(prKey: string, limit?: number): (ApprovalRecord | null)[]
  interrupted(olderMs?: number): number
}
export type ApprovalDeps = {
  get: JsonGet
  put: (t: { projectId: string; repoId: string; prId: number; reviewerId: string }, signal: AbortSignal) => Promise<NativeReply>
  /** The saved collection URL (the collection ID falls back to it, as the sync engine does). */
  base: () => string
  findRow: (key: string) => PR | undefined
  /** The AI side read now from the history and the task records (never the panel's copy). */
  ai: (row: PR, latest: { sourceSha: string; targetSha: string }) => Promise<AiGate>
  /** The AI side for list rows: cached history, no TFS call. */
  aiCached: (rows: PR[]) => Promise<Map<string, AiGate>>
  /** The approval records of the SQLite history, or null when they cannot be written now. */
  store: () => ApprovalStore | null
  /** The setting, read when asked (unreadable counts as off). */
  enabled: () => Promise<boolean>
  /** Why no write may start now (data center switching), or ''. */
  paused: () => string
  refreshRow: (row: PR) => Promise<void>
  changed: (key: string) => void
  counts: () => void
  now?: () => number
  log?: (m: string) => void
}
type Read = { me: { id: string; name: string }; facts: TfsFacts; ai: AiGate; blockers: Reason[]; notices: Reason[]; vsig: string; ssig: string }
type Token = { key: string; me: string; vsig: string; ssig: string; expires: number; read: Read }
const lc = (v: unknown) => String(v ?? '').trim().toLowerCase()
const fail = (message: string, code = 'approval_failed') => Object.assign(new Error(message), { code })
export const RESULT_TEXT: Record<string, string> = {
  approved: '我已核准', needs_review: '需要人工確認', failed: '核准失敗', unknown: '核准結果待確認', not_applied: '未核准（TFS 沒有這張核准票）', writing: '核准中…',
}

export function createApprovalService(deps: ApprovalDeps) {
  const now = deps.now ?? Date.now
  const log = (m: string) => { try { deps.log?.('[TFSPR] ' + m) } catch {} }
  const tokens = new Map<string, Token>()
  const busy = new Set<string>()
  let recovered: ApprovalStore | null = null
  /** Writes a process left in progress (it ended mid-write) are marked unknown once per store, never sent again. */
  const storeNow = () => { const s = deps.store(); if (s && recovered !== s) { recovered = s; try { const n = s.interrupted(); if (n > 0) log('核准紀錄：' + n + ' 筆中斷的核准標示為「核准結果待確認」') } catch {} } return s }
  const sweep = () => { const t = now(); for (const [k, v] of tokens) if (v.expires <= t) tokens.delete(k) }
  const rowOf = (key: string) => { const row = deps.findRow(String(key ?? '')); if (!row || !row.web || !GUID.test(row.projectId) || !GUID.test(row.repoId) || !Number.isSafeInteger(row.id)) throw fail('清單已過期，請重新整理。', 'conflict'); return row }
  const opView = (o: ApprovalRecord | null) => o ? { operationId: o.operationId, state: o.state, text: RESULT_TEXT[o.state] || o.state, reason: o.reason, reviewerName: o.reviewerName, createdAt: o.createdAt, finishedAt: o.finishedAt, sourceSha: o.sourceSha, targetSha: o.targetSha, wasReviewer: o.wasReviewer } : null
  const lastOp = (key: string) => { try { return storeNow()?.forPr(key, 1)[0] ?? null } catch { return null } }

  /** Everything the decision needs, read now from TFS (api-version 7.1) and the local history. Throws when incomplete. */
  async function read(row: PR): Promise<Read> {
    const signal = AbortSignal.timeout(READ_TIMEOUT_MS), v = { 'api-version': '7.1' }
    const conn = await deps.get('/_apis/connectionData', {}, signal, 3)
    const u = conn.body?.authenticatedUser, meId = lc(u?.id)
    if (!GUID.test(meId)) throw fail('無法確認目前登入的 TFS 身分，未核准。')
    const instance = GUID.test(String(conn.body?.instanceId)) ? lc(conn.body.instanceId) : lc(deps.base())
    if (instance !== row.collection) throw fail('TFS Collection 已變更，請重新整理清單。', 'conflict')
    const me = { id: meId, name: String(u?.providerDisplayName || u?.customDisplayName || u?.displayName || '') }
    const root = '/' + row.projectId + '/_apis/git/repositories/' + row.repoId + '/pullRequests/' + row.id
    const [p, th, it] = await Promise.all([deps.get(root, v, signal, 3), deps.get(root + '/threads', v, signal, 3), deps.get(root + '/iterations', v, signal, 3)])
    const pr = p.body
    if (!pr || pr.pullRequestId !== row.id || lc(pr.repository?.id) !== row.repoId || !Array.isArray(pr.reviewers)) throw fail('TFS 回傳的 PR 資料不完整，未核准。')
    if (!Array.isArray(th.body?.value) || !Array.isArray(it.body?.value)) throw fail('TFS 回傳的討論或版本資料不完整，未核准。')
    const head = async (ref: unknown) => {
      const name = String(ref ?? '')
      if (!/^refs\/heads\/[^\s]+$/.test(name)) return ''
      const r = await deps.get('/' + row.projectId + '/_apis/git/repositories/' + row.repoId + '/refs', { filter: name.slice(5), 'api-version': '7.1' }, signal, 3)
      if (!Array.isArray(r.body?.value)) throw fail('TFS 回傳的分支資料不完整，未核准。')
      const hit = r.body.value.filter((x: any) => x?.name === name)
      return hit.length === 1 ? String(hit[0].objectId ?? '') : ''
    }
    const [source, target] = await Promise.all([head(pr.sourceRefName), head(pr.targetRefName)])
    let permission: boolean | null = null
    try {
      const r = await deps.get('/_apis/permissions/2e9eb7ed-3c0a-47d4-87c1-0ffdd275fd87/16384', { tokens: 'repoV2/' + row.projectId + '/' + row.repoId, 'api-version': '7.1' }, signal, 3)
      const value = r.body?.value
      permission = Array.isArray(value) && value.length === 1 && typeof value[0] === 'boolean' ? value[0] : null
    } catch (e) { if (signal.aborted) throw e }
    let policies: any[] | null = null
    try {
      const artifact = /^vstfs:\/\/\/CodeReview\/CodeReviewId\/[0-9a-f-]{36}\/\d{1,10}$/i.test(String(pr.artifactId)) ? String(pr.artifactId) : 'vstfs:///CodeReview/CodeReviewId/' + row.projectId + '/' + row.id
      const r = await deps.get('/' + row.projectId + '/_apis/policy/evaluations', { artifactId: artifact, '$top': '200', 'api-version': '7.1-preview.1' }, signal, 3)
      if (Array.isArray(r.body?.value) && r.body.value.length < 200) policies = r.body.value
    } catch (e) { if (signal.aborted) throw e }
    const facts = tfsFacts({ me, pr, threads: th.body.value, iterations: it.body.value, heads: { source, target }, permission, policies, web: row.web })
    const ai = await deps.ai(row, { sourceSha: facts.source, targetSha: facts.target })
    const aiBlockers: Reason[] = ai.state === 'none' ? [{ code: 'ai_none', text: '目前版本沒有有效的 AI 審核通過結果（尚未審核、審核中、未通過或版本已過期）。' }, ...ai.blockers.filter(b => b.code !== 'sha_unknown')] : ai.blockers
    return { me, facts, ai, blockers: [...aiBlockers, ...tfsBlockers(facts)], notices: tfsNotices(facts), vsig: versionSig(facts), ssig: stateSig(me.id, facts, th.body.value, ai) }
  }
  /** What the panel shows for one read: never the token's contents, only its random ID. */
  function view(row: PR, r: Read, token?: string) {
    const f = r.facts, approved = f.mine.vote === 10
    return {
      key: row.key, web: row.web, state: approved ? 'approved' : r.blockers.length ? 'blocked' : 'ready',
      me: { name: r.me.name }, wasReviewer: f.mine.present, myVote: f.mine.vote, myVoteText: f.mine.vote === null ? '' : VOTE_TEXT[f.mine.vote] || String(f.mine.vote),
      ai: { passed: r.ai.passed }, blockers: r.blockers, notices: approved ? [] : r.notices,
      threads: { total: f.threads.total, resolved: f.threads.resolved, open: f.threads.open, unknown: f.threads.unknown }, negatives: f.negatives,
      sourceSha: f.source, targetSha: f.target, resetOnPush: f.resetOnPush,
      ...(token ? { token, expiresAt: new Date(tokens.get(token)!.expires).toISOString() } : {}),
      checkedAt: new Date(now()).toISOString(), busy: busy.has(row.key), lastOp: opView(lastOp(row.key)),
    }
  }
  const issue = (row: PR, r: Read) => {
    if (r.blockers.length || r.facts.mine.vote === 10) return undefined
    sweep()
    const id = randomUUID()
    tokens.set(id, { key: row.key, me: r.me.id, vsig: r.vsig, ssig: r.ssig, expires: now() + TOKEN_MS, read: r })
    return id
  }
  const refusal = async (message: string, code: string) => ({ result: 'refused', code, message })

  /** 「PR 核准」: reads everything now and answers what it found (with a token only when it may be approved). */
  async function check(input: any) {
    if (!(await deps.enabled())) return refusal('已在設定關閉「PR 核准」，不提供核准。', 'disabled')
    const row = rowOf(input?.key)
    const r = await read(row)
    const token = issue(row, r)
    return { result: 'checked', view: view(row, r, token) }
  }

  /** 「確認核准」: the token, everything read again, the record, the one write, the read back. */
  async function confirm(input: any) {
    const key = String(input?.key ?? ''), tokenId = String(input?.token ?? '')
    const t = tokens.get(tokenId)
    tokens.delete(tokenId)
    if (!t || t.key !== key || t.expires <= now()) return refusal('確認已過期或無效（每次確認只能使用一次，有效 ' + TOKEN_MS / 60000 + ' 分鐘），請重新按「PR 核准」。', 'token')
    if (!(await deps.enabled())) return refusal('已在設定關閉「PR 核准」，未核准。', 'disabled')
    const pause = deps.paused(); if (pause) return refusal(pause, 'paused')
    if (busy.has(key)) return refusal('這個 PR 的核准正在進行中，請稍候。', 'busy')
    busy.add(key)
    try {
      const store = storeNow()
      if (!store) return refusal('審核歷程資料庫目前無法寫入（需要 SQLite 資料中心），無法保存核准紀錄與防重資訊，未核准。', 'store')
      const prev = store.forPr(key, 5).find(o => o && (o.state === 'writing' || o.state === 'unknown'))
      if (prev) return { result: 'refused', code: 'pending_op', message: '前一次核准的結果尚未確認，請先按「重新確認結果」。', operation: opView(prev) }
      const row = rowOf(key)
      let r: Read
      try { r = await read(row) } catch (e) { return refusal(((e as Error).message || '讀取 TFS 失敗') + '（未核准）', 'read_failed') }
      if (r.me.id !== t.me) return { result: 'changed', code: 'identity', message: '目前登入的 TFS 身分與確認時不同，請重新確認。', view: view(row, r, issue(row, r)) }
      if (r.facts.mine.vote === 10) return { result: 'already', message: '您已核准此 PR（TFS 目前的投票），未重複投票。', view: view(row, r) }
      if (r.vsig !== t.vsig) return { result: 'version_changed', message: 'PR 版本在確認後已變更（Source／Target 或 Iteration），請重新審核後再核准。未核准。', view: view(row, r) }
      if (r.blockers.length) return { result: 'blocked', message: '確認後狀態已變更，目前未符合核准條件。未核准。', view: view(row, r) }
      if (r.ssig !== t.ssig) return { result: 'changed', code: 'state', message: '確認後討論、投票、自動完成、權限或 AI 審核狀態有變更，請重新確認。未核准。', view: view(row, r, issue(row, r)) }
      const f = r.facts, operationId = randomUUID()
      let op: ApprovalRecord | null
      try {
        op = store.begin({ operationId, collection: row.collection, projectId: row.projectId, repositoryId: row.repoId, prId: row.id, prKey: row.key, reviewerId: r.me.id, reviewerName: r.me.name,
          wasReviewer: f.mine.present, voteBefore: f.mine.vote, basisRequestIds: r.ai.passed.map(b => b.requestId), sourceSha: f.source, targetSha: f.target,
          openThreads: f.threads.open.length + f.threads.unknown.length, negativeVotes: f.negatives.length, acknowledged: r.notices.map(n => n.code) })
      } catch (e: any) { return refusal(e?.code === 'approval_running' ? '這個 PR 已有另一個核准操作進行中（可能在另一個 Orca 視窗），未核准。' : '核准紀錄無法保存（' + String(e?.code || 'store') + '），未核准。', 'store') }
      if (!op) return refusal('核准紀錄無法保存，未核准。', 'store')
      deps.changed(key)
      log('核准送出 op=' + operationId.slice(0, 8))
      // ---- the one write -------------------------------------------------------------------------------------------
      let sent: 'ok' | 'failed' | 'unknown' = 'unknown', why = ''
      try {
        const reply = await deps.put({ projectId: row.projectId, repoId: row.repoId, prId: row.id, reviewerId: r.me.id }, AbortSignal.timeout(WRITE_TIMEOUT_MS))
        if (reply.status === 200) sent = 'ok'
        else if (reply.status === 401) { sent = 'failed'; why = 'TFS 驗證失敗（HTTP 401）：目前的 Windows 帳號未通過 TFS 驗證。' }
        else if (reply.status === 403) { sent = 'failed'; why = '沒有核准權限（HTTP 403）：TFS 拒絕這次投票。' }
        else if (reply.status === 404) { sent = 'failed'; why = 'TFS 找不到這個 PR 或審核者資源（HTTP 404）。' }
        else if (reply.status >= 400 && reply.status < 500) { sent = 'failed'; why = 'TFS 拒絕這次投票（HTTP ' + reply.status + '）。' }
        else why = 'TFS 回應 HTTP ' + reply.status + '，無法確認是否已投票。'
      } catch (e) { why = '連線逾時或回應遺失（' + String((e as Error)?.message || '未知').slice(0, 120) + '），無法確認是否已投票。' }
      if (sent === 'failed') {
        store.finish(operationId, 'writing', { state: 'failed', reason: why })
        deps.changed(key)
        return { result: 'failed', message: why + '未核准，AI 審核結果不受影響。', operation: opView(store.get(operationId)) }
      }
      // ---- read back (also after a lost answer: what TFS holds decides, never a second write) ------------------------
      let after: Read | null = null
      try { after = await read(row) } catch (e) { why = (why ? why + ' ' : '') + '核准後重新讀取 TFS 失敗：' + String((e as Error)?.message || '未知').slice(0, 120) }
      let state: string, reason: string
      if (!after) { state = 'unknown'; reason = why || '核准後無法重新讀取 TFS。' }
      else if (after.me.id !== r.me.id) { state = 'needs_review'; reason = '核准後 TFS 登入身分不同。' }
      else {
        const v = verifyAfter(f, after.facts, r.me.id)
        if (v.state === 'approved') { state = 'approved'; reason = sent === 'ok' ? '' : '回應遺失，但重新讀取 TFS 確認您的核准票已存在。' }
        else if (v.state === 'not_applied' && sent !== 'ok') { state = 'unknown'; reason = why + ' 重新讀取時沒有您的核准票；請稍後按「重新確認結果」。' }
        else { state = 'needs_review'; reason = v.problems.join(' ') }
      }
      store.finish(operationId, 'writing', { state, voteAfter: after ? after.facts.mine.vote : null, reason })
      log('核准結果 ' + state + ' op=' + operationId.slice(0, 8))
      try { await deps.refreshRow(row) } catch {}
      deps.changed(key); try { deps.counts() } catch {}
      const text = state === 'approved' ? '已核准：TFS 確認您的核准票（' + (r.me.name || '目前登入帳號') + '）。外掛不會合併或完成 PR。'
        : state === 'needs_review' ? '已送出核准，但需要人工確認：' + reason + ' 外掛不會撤回投票或修改 PR，請到 TFS 確認。'
        : '核准結果待確認：' + reason + ' 外掛不會自動重送。'
      return { result: state, message: text, operation: opView(store.get(operationId)), ...(after ? { view: view(row, after) } : {}) }
    } finally { busy.delete(key) }
  }

  /** 「重新確認結果」of an unknown operation: reads the vote back; never writes to TFS. */
  async function recheck(input: any) {
    const key = String(input?.key ?? ''), id = lc(input?.operationId)
    const store = storeNow()
    if (!store) return refusal('審核歷程資料庫目前無法使用。', 'store')
    const op = GUID.test(id) ? store.get(id) : null
    if (!op || op.prKey !== key) return refusal('找不到這次核准紀錄。', 'missing')
    if (op.state === 'writing') { store.interrupted(); const again = store.get(op.operationId); if (!again || again.state === 'writing') return refusal('這次核准仍在進行中，請稍候再確認。', 'busy'); op.state = again.state }
    if (op.state !== 'unknown') return { result: op.state, message: '這次核准已有結果：' + (RESULT_TEXT[op.state] || op.state) + '。', operation: opView(op) }
    if (busy.has(key)) return refusal('這個 PR 的核准正在進行中，請稍候。', 'busy')
    busy.add(key)
    try {
      const row = rowOf(key)
      let r: Read
      try { r = await read(row) } catch (e) { return refusal(((e as Error).message || '讀取 TFS 失敗') + '；結果仍待確認。', 'read_failed') }
      if (r.me.id !== op.reviewerId) return refusal('目前登入的 TFS 身分與核准時不同，無法確認該次核准；結果仍待確認。', 'identity')
      const same = r.facts.source === op.sourceSha && r.facts.target === op.targetSha
      const state = r.facts.mine.vote === 10 ? (same ? 'approved' : 'needs_review') : 'not_applied'
      const reason = state === 'approved' ? '重新確認：TFS 已有您的核准票。' : state === 'needs_review' ? '重新確認：TFS 已有您的核准票，但 PR 版本已與核准時不同。' : '重新確認：TFS 沒有您的核准票（目前為「' + (r.facts.mine.vote === null ? '不在審核者名單' : VOTE_TEXT[r.facts.mine.vote] || r.facts.mine.vote) + '」）。'
      store.finish(op.operationId, 'unknown', { state, voteAfter: r.facts.mine.vote, reason })
      try { await deps.refreshRow(row) } catch {}
      deps.changed(key); if (state === 'approved') try { deps.counts() } catch {}
      return { result: state, message: reason, operation: opView(store.get(op.operationId)), view: view(row, r) }
    } finally { busy.delete(key) }
  }

  /** List rows: the AI side from the cached history and the last operation; no TFS call. */
  async function list(input: any) {
    if (!(await deps.enabled())) return { enabled: false, items: {} }
    const keys: string[] = Array.isArray(input?.keys) ? input.keys.slice(0, 100).map(String) : []
    const rows = keys.map(k => deps.findRow(k)).filter((r): r is PR => !!r && !!r.web)
    const ai = await deps.aiCached(rows)
    const items: Record<string, unknown> = {}
    for (const row of rows) {
      const g = ai.get(row.key), op = lastOp(row.key)
      items[row.key] = { ai: g ? g.state : 'none', reasons: g ? g.blockers.map(b => b.text) : [], passed: g ? g.passed.map(b => ({ botName: b.botName, scope: b.scope })) : [], op: opView(op), busy: busy.has(row.key) }
    }
    return { enabled: true, items }
  }
  async function history(input: any) {
    const key = String(input?.key ?? ''), store = storeNow()
    if (!store) return { available: false, items: [] }
    try { return { available: true, items: store.forPr(key, 10).map(opView) } } catch { return { available: false, items: [] } }
  }
  return { check, confirm, recheck, list, history, isBusy: (key: string) => busy.has(key), tokenCount: () => { sweep(); return tokens.size } }
}
export type ApprovalService = ReturnType<typeof createApprovalService>

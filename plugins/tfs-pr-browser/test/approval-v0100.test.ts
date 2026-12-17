// v0.10.0 PR 快捷核准: decision rules, the worker service (token, re-check, one write, read back, records), the SQLite
// approval records and the fixed TFS write. Everything here runs against fakes (Mock): no real TFS is contacted.
import { assert, test } from 'orca/testing'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { aiGate, classifyThreads, tfsFacts, tfsBlockers, tfsNotices, verifyAfter, resetOnPushOf, summaryOf, SUMMARY_MAX } from '../src/approval'
import { createApprovalService, TOKEN_MS } from '../src/approval-service'
import { createSqliteHistory, backupDatabase, sqliteModule } from '../src/review-store'
import { approvePut, NativeHttp, HELPER_SCRIPT, APPROVE_BODY, type HelperProcess } from '../src/client'
import { setBase, type PR } from '../src/core'
import { rowDto } from '../src/view'
import { normalizePrefs } from '../src/ui-helpers.js'
import { removeTemp } from './temp-dir'

const G = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const BASE = 'https://tfs.example.com/tfs/DefaultCollection'
const COLL = G(900), ME = G(101), OTHER = G(102), THIRD = G(103), GROUP = G(201), P = G(1), R = G(11), BOT1 = G(501), BOT2 = G(502)
const SRC = 'a'.repeat(40), TGT = 'b'.repeat(40), SRC2 = 'c'.repeat(40), TGT2 = 'd'.repeat(40)
const MIN_POLICY = 'fa4e907d-c16b-4a4c-9dfa-4906e5d171dd'
const row: PR = { key: 'c|' + P + '|' + R + '|7', collection: COLL, id: 7, projectId: P, project: 'DEMO', projectName: '範例', repoId: R, repo: 'web', title: 'PR 7', creator: { id: OTHER, name: '陳美玲', account: 'EXAMPLE\\mei' }, status: 'active', draft: false, created: '2026-12-01T00:00:00Z', closed: '', source: 'refs/heads/f7', target: 'refs/heads/main', web: BASE + '/' + P + '/_git/' + R + '/pullrequest/7', reviewers: [], sourceCommit: SRC, targetCommit: TGT, at: 0 }
const rec = (o: any = {}) => ({ requestId: o.id || randomUUID(), prUrl: row.web, botId: o.bot || BOT1, botName: o.name || 'PR 審核', botState: o.state || 'completed', verdict: o.verdict || 'passed', resultSchemaVersion: 2,
  reviewedSourceSha: o.src ?? SRC, reviewedTargetSha: o.tgt ?? TGT, issues: o.issues || [], scopeType: o.scope || 'comprehensive', completedAt: o.at || '2026-12-17T01:00:00Z', sentAt: o.sent || '2026-12-17T00:00:00Z', ...(o.extra || {}) })
const userThread = (id: number, status: string, extra: any = {}) => ({ id, status, isDeleted: false, lastUpdatedDate: '2026-12-17T00:00:00Z', comments: [{ id: 1, author: { displayName: '王工程師' }, content: '請確認這段 ' + id, commentType: 'text' }, { id: 2, parentCommentId: 1, author: { displayName: '陳工程師' }, content: '回覆', commentType: 'text' }], properties: {}, ...extra })
const systemThread = (id: number, type: string) => ({ id, isDeleted: false, comments: [{ id: 1, content: 'x', commentType: 'system' }], properties: { CodeReviewThreadType: { $value: type } } })

/** Fake TFS for the approval reads and the one PUT (state shared, answers cloned like JSON over the wire). */
function fakeTfs() {
  const st: any = {
    me: ME, name: '王小明', instance: COLL,
    pr: { pullRequestId: 7, repository: { id: R, project: { id: P } }, status: 'active', isDraft: false, reviewers: [{ id: OTHER, vote: 0, displayName: '陳美玲' }], lastMergeSourceCommit: { commitId: SRC }, lastMergeTargetCommit: { commitId: TGT }, sourceRefName: 'refs/heads/f7', targetRefName: 'refs/heads/main', artifactId: 'vstfs:///CodeReview/CodeReviewId/' + P + '/7' },
    threads: [userThread(1, 'fixed'), systemThread(2, 'VoteUpdate')], iterations: [{ id: 1, sourceRefCommit: { commitId: SRC }, targetRefCommit: { commitId: TGT } }],
    heads: { source: SRC, target: TGT }, permission: true, policies: [{ configuration: { type: { id: MIN_POLICY }, isEnabled: true, settings: { resetOnSourcePush: true } } }],
    fail: {} as Record<string, string>, puts: [] as any[], gets: [] as string[], onPut: null as any, afterGet: null as any,
  }
  const root = '/' + P + '/_apis/git/repositories/' + R + '/pullRequests/7'
  const clone = (v: any) => JSON.parse(JSON.stringify(v))
  const get = async (path: string, params: Record<string, string>) => {
    st.gets.push(path)
    for (const [k, v] of Object.entries(st.fail)) if (path.endsWith(k as string)) throw new Error(String(v))
    let body: any
    if (path === '/_apis/connectionData') body = { instanceId: st.instance, authenticatedUser: { id: st.me, providerDisplayName: st.name } }
    else if (path === root) body = st.pr
    else if (path === root + '/threads') body = { value: st.threads }
    else if (path === root + '/iterations') body = { value: st.iterations }
    else if (path === '/' + P + '/_apis/git/repositories/' + R + '/refs') body = { value: [{ name: 'refs/' + params.filter, objectId: params.filter === 'heads/f7' ? st.heads.source : st.heads.target }] }
    else if (path.startsWith('/_apis/permissions/')) { if (st.permission === 'fail') throw new Error('TFS HTTP 500'); body = { value: [st.permission] } }
    else if (path === '/' + P + '/_apis/policy/evaluations') body = { value: st.policies }
    else throw new Error('unexpected ' + path)
    const out = { body: clone(body), token: '' }
    st.afterGet?.(path)
    return out
  }
  /** Default: TFS applies the vote (adding the person when absent), answers 200 with the reviewer. */
  const apply = () => { const mine = st.pr.reviewers.find((r: any) => r.id === st.me && !r.isContainer); if (mine) mine.vote = 10; else st.pr.reviewers.push({ id: st.me, vote: 10, displayName: st.name }) }
  const put = async (t: any, signal: AbortSignal) => {
    st.puts.push({ ...t, aborted: signal.aborted })
    if (st.onPut) return st.onPut(t, apply)
    apply()
    return { status: 200, token: '', body: JSON.stringify({ id: t.reviewerId, vote: 10 }) }
  }
  return { st, get: get as any, put }
}
function service(t: ReturnType<typeof fakeTfs>, o: { records?: any[]; active?: any[]; noStore?: boolean; enabled?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tfspr-approve-'))
  const h = createSqliteHistory(dir, { file: join(dir, 'reviews.sqlite'), mode: 'blocking' })
  const ctl: any = { records: o.records ?? [rec()], active: o.active ?? [], enabled: o.enabled ?? true, clock: Date.parse('2026-12-17T02:00:00Z'), changed: [] as string[], counts: 0, refreshed: 0, noStore: !!o.noStore, paused: '' }
  const s = createApprovalService({
    get: t.get, put: t.put, base: () => BASE, findRow: k => k === row.key ? row : undefined,
    ai: async (_r, latest) => aiGate(ctl.records, latest, { active: ctl.active }),
    aiCached: async rows => new Map(rows.map(r => [r.key, aiGate(ctl.records, { sourceSha: r.sourceCommit, targetSha: r.targetCommit }, { active: ctl.active })])),
    store: () => ctl.noStore ? null : h.approvals as any, enabled: async () => ctl.enabled, paused: () => ctl.paused,
    refreshRow: async () => { ctl.refreshed++ }, changed: k => { ctl.changed.push(k) }, counts: () => { ctl.counts++ }, now: () => ctl.clock,
  })
  return { s, h, ctl, done: () => { try { h.close() } catch {} removeTemp(dir) } }
}
const checkOk = async (s: any) => { const r = await s.check({ key: row.key }); assert.equal(r.result, 'checked'); return r.view }

// ---- AI side ------------------------------------------------------------------------------------------------------------
test('v0.10.0 AI gate: a structured pass of the current version is the basis; failures, outdated and unstructured results are not', () => {
  const now = { sourceSha: SRC, targetSha: TGT }
  assert.equal(aiGate([rec()], now).state, 'passed')
  assert.equal(aiGate([], now).state, 'none')
  assert.equal(aiGate([rec({ src: SRC2 })], now).state, 'none', 'a pass of an earlier version does not count')
  assert.equal(aiGate([rec({ extra: { resultSchemaVersion: 1 } })], now).state, 'none', 'a legacy (unstructured) pass does not count')
  assert.equal(aiGate([rec({ state: 'failed', verdict: undefined })], now).state, 'none')
  assert.equal(aiGate([rec({ verdict: 'incomplete' })], now).state, 'none')
  assert.equal(aiGate([rec()], { sourceSha: '', targetSha: TGT }).blockers[0].code, 'sha_unknown')
})
test('v0.10.0 AI gate: several Bots and scopes are judged apart; one pass never covers another scope that needs changes', () => {
  const now = { sourceSha: SRC, targetSha: TGT }
  const sec = rec({ bot: BOT2, name: '資安 Bot', scope: 'security', verdict: 'changes', issues: [{ severity: 'high', title: 'x' }], extra: { issueTotal: 1 } })
  const g = aiGate([rec(), sec], now)
  assert.equal(g.state, 'blocked'); assert.match(g.blockers[0].text, /資安 Bot.*資安審核.*需要修正（1 項）/)
  // The same Bot's later re-review that passes replaces its earlier "changes" (superseded, not blocking).
  const later = rec({ bot: BOT2, name: '資安 Bot', scope: 'security', at: '2026-12-17T03:00:00Z' })
  assert.equal(aiGate([rec(), sec, later], now).state, 'passed')
  // "changes" of an earlier version: superseded by the push, not blocking (and that Bot need not review again).
  assert.equal(aiGate([rec(), rec({ bot: BOT2, scope: 'security', verdict: 'changes', src: SRC2 })], now).state, 'passed')
  // "changes" whose reviewed version cannot be confirmed: blocks (never assumed outdated).
  assert.equal(aiGate([rec(), rec({ bot: BOT2, scope: 'security', verdict: 'changes', src: '' })], now).blockers[0].code, 'bot_unknown_version')
  // A pass that lists issues is inconsistent: blocks.
  assert.match(aiGate([rec(), rec({ bot: BOT2, scope: 'logic', issues: [{ severity: 'low', title: 'y' }] })], now).blockers[0].text, /結果不一致/)
  // Same Bot, two scopes (a custom one per label): each its own result.
  assert.equal(aiGate([rec(), rec({ scope: 'custom', extra: { scopeLabel: 'API' }, verdict: 'changes' })], now).state, 'blocked')
  // Bots that never reviewed are not required: one passing Bot is enough when nothing else stands.
  assert.deepEqual(aiGate([rec()], now).passed.map(b => b.scope), ['綜合 PR 審核'])
})
test('v0.10.0 AI gate (PR #43 review): a later round ending in ⚪ 無法完成審核 for this version withdraws the earlier pass', () => {
  const now = { sourceSha: SRC, targetSha: TGT }
  const pass = rec({ at: '2026-12-17T01:00:00Z', sent: '2026-12-17T00:50:00Z' })
  // The reviewer's case: same Bot, scope and SHA; passed at 01:00, then the Bot reports failure at 05:00.
  const unable = (o: any = {}) => rec({ state: 'failed', verdict: null, at: null, sent: '2026-12-17T04:50:00Z', extra: { failureReason: 'bot_reported_failure', completedAt: null, resultReceivedAt: '2026-12-17T05:00:00Z', sentSourceSha: SRC, sentTargetSha: TGT, reviewedSourceSha: null, reviewedTargetSha: null, ...o } })
  const g = aiGate([pass, unable()], now)
  assert.equal(g.state, 'none'); assert.equal(g.passed.length, 0); assert.equal(g.blockers[0].code, 'bot_unable'); assert.match(g.blockers[0].text, /無法完成審核/)
  // ⚪ as an incomplete verdict (structured report) blocks the same way.
  assert.equal(aiGate([pass, rec({ verdict: 'incomplete', at: '2026-12-17T05:00:00Z', sent: '2026-12-17T04:50:00Z', extra: { failureReason: 'bot_reported_incomplete' } })], now).blockers[0].code, 'bot_unable')
  // A ⚪ whose version cannot be confirmed blocks as unknown.
  assert.equal(aiGate([pass, unable({ sentSourceSha: null, sentTargetSha: null })], now).blockers[0].code, 'bot_unknown_version')
  // A ⚪ of an earlier version, or one sent before the pass, does not withdraw it.
  assert.equal(aiGate([pass, unable({ sentSourceSha: SRC2 })], now).state, 'passed')
  assert.equal(aiGate([pass, unable({}), rec({ id: G(77), at: '2026-12-17T06:00:00Z', sent: '2026-12-17T05:50:00Z' })], now).state, 'passed', 'a pass re-reviewed after the ⚪ counts again')
  assert.equal(aiGate([rec({ at: '2026-12-17T06:00:00Z', sent: '2026-12-17T05:30:00Z' }), unable()], now).state, 'passed', 'the ⚪ was sent before the pass')
  // Dispatch failures and timeouts are not reviews: they never withdraw a pass.
  for (const failureReason of ['relay_timeout', 'dispatch_failed', 'dispatch_expired']) assert.equal(aiGate([pass, unable({ failureReason })], now).state, 'passed', failureReason)
  // Another Bot's ⚪ for this version blocks too (a scope that took part and could not finish).
  const other = rec({ bot: BOT2, name: '資安 Bot', scope: 'security', state: 'failed', verdict: null, at: null, extra: { failureReason: 'bot_reported_failure', completedAt: null, sentSourceSha: SRC, sentTargetSha: TGT } })
  assert.match(aiGate([pass, other], now).blockers.map(b => b.text).join(), /資安 Bot.*無法完成審核/)
})
test('v0.10.0 AI gate: an open task, a legacy send in flight and an unconfirmed STATUS conflict block', () => {
  const now = { sourceSha: SRC, targetSha: TGT }
  assert.equal(aiGate([rec()], now, { active: [{ requestId: G(9), botName: 'PR 審核', task: 'reviewing' }] }).blockers[0].code, 'task_open')
  assert.equal(aiGate([rec()], now, { legacyBusy: true }).blockers[0].code, 'task_open')
  const conflict = rec({ extra: { statusConflict: { items: [{ phase: 'completed', conclusion: 'changes' }], resolvedAt: null } } })
  assert.equal(aiGate([conflict], now).blockers[0].code, 'status_conflict')
  const resolved = rec({ extra: { statusConflict: { items: [{ phase: 'completed', conclusion: 'changes' }], resolvedAt: '2026-12-17T01:30:00Z' } } })
  assert.equal(aiGate([resolved], now).state, 'passed')
})

// ---- TFS side -----------------------------------------------------------------------------------------------------------
test('v0.10.0 threads: one thread is one discussion; deleted and system threads never count; an unknown status is not resolved', () => {
  const f = classifyThreads([userThread(1, 'active'), userThread(2, 'pending'), userThread(3, 'fixed'), userThread(4, 'closed'), userThread(5, 'wontFix'), userThread(6, 'byDesign'), userThread(7, 'unknown'), userThread(8, ''), userThread(9, 'active', { isDeleted: true }),
    { ...userThread(10, 'active'), comments: [{ isDeleted: true, commentType: 'text' }] }, systemThread(11, 'VoteUpdate'), systemThread(12, 'RefUpdate'), { id: 13, status: 'active', comments: [{ commentType: 'system', content: 'x' }], properties: {} }], row.web)
  assert.equal(f.total, 8); assert.equal(f.resolved, 4); assert.equal(f.deleted, 2); assert.equal(f.system, 3)
  assert.deepEqual(f.open.map(t => t.id), [1, 2]); assert.deepEqual(f.unknown.map(t => t.id), [7, 8])
  assert.equal(f.open[0].author, '王工程師'); assert.equal(f.open[0].url, row.web + '?_a=overview&discussionId=1'); assert.equal(f.unknown[1].statusText, '無狀態')
  assert.equal(summaryOf('x'.repeat(500)).length, SUMMARY_MAX + 1); assert.equal(summaryOf('a\n\n  b'), 'a b')
})
test('v0.10.0 TFS blockers: status, draft, auto-complete, versions, permission, negative votes and discussions; unvoted reviewers never block', () => {
  const base = { me: { id: ME, name: '王小明' }, threads: [], iterations: [{ id: 1, sourceRefCommit: { commitId: SRC }, targetRefCommit: { commitId: TGT } }], heads: { source: SRC, target: TGT }, permission: true, policies: [], web: row.web }
  const pr = (o: any = {}) => ({ status: 'active', isDraft: false, reviewers: [{ id: OTHER, vote: 0 }, { id: THIRD, vote: 0, isRequired: true }], lastMergeSourceCommit: { commitId: SRC }, lastMergeTargetCommit: { commitId: TGT }, ...o })
  const codes = (x: any) => tfsBlockers(tfsFacts({ ...base, ...x })).map(b => b.code)
  assert.deepEqual(codes({ pr: pr() }), [])
  assert.deepEqual(codes({ pr: pr({ status: 'completed' }) }), ['not_active'])
  assert.deepEqual(codes({ pr: pr({ status: 'abandoned' }) }), ['not_active'])
  assert.deepEqual(codes({ pr: pr({ isDraft: true }) }), ['draft'])
  assert.deepEqual(codes({ pr: pr({ autoCompleteSetBy: { id: OTHER } }) }), ['auto_complete'])
  assert.deepEqual(codes({ pr: pr(), heads: { source: SRC2, target: TGT } }), ['source_moved'])
  assert.deepEqual(codes({ pr: pr(), heads: { source: SRC, target: TGT2 } }), ['target_moved'])
  assert.deepEqual(codes({ pr: pr(), heads: { source: '', target: TGT } }), ['source_moved'])
  assert.deepEqual(codes({ pr: pr(), iterations: [{ id: 2, sourceRefCommit: { commitId: SRC2 } }] }), ['iteration_mismatch'])
  assert.deepEqual(codes({ pr: pr({ lastMergeSourceCommit: null }) }), ['sha_unknown'])
  assert.deepEqual(codes({ pr: pr(), permission: false }), ['no_permission'])
  assert.deepEqual(codes({ pr: pr(), permission: null }), ['permission_unknown'])
  const neg = tfsBlockers(tfsFacts({ ...base, pr: pr({ reviewers: [{ id: OTHER, vote: -5, displayName: '王工程師' }, { id: THIRD, vote: -10, displayName: '陳工程師' }, { id: G(104), vote: 5 }] }) }))
  assert.deepEqual(neg.map(b => b.text), ['王工程師：等待作者修正。', '陳工程師：拒絕核准。'])
  assert.deepEqual(codes({ pr: pr(), threads: [userThread(1, 'active'), userThread(2, 'active'), userThread(3, 'fixed')] }), ['open_threads'])
  assert.match(tfsBlockers(tfsFacts({ ...base, pr: pr(), threads: [userThread(1, 'active'), userThread(2, 'pending')] }))[0].text, /尚有 2 則未解決的討論/)
  assert.deepEqual(codes({ pr: pr(), threads: [userThread(1, 'weird')] }), ['unknown_threads'])
})
test('v0.10.0 notices: adding oneself, approvals that survive a push; reset policy read from the minimum-reviewers policy', () => {
  const base = { me: { id: ME, name: '' }, threads: [], iterations: [], heads: { source: SRC, target: TGT }, permission: true, web: row.web }
  const f = (pr: any, policies: any) => tfsNotices(tfsFacts({ ...base, pr: { status: 'active', reviewers: [], lastMergeSourceCommit: { commitId: SRC }, lastMergeTargetCommit: { commitId: TGT }, ...pr }, policies })).map(n => n.code)
  const reset = [{ configuration: { type: { id: MIN_POLICY }, settings: { resetOnSourcePush: true } } }]
  assert.deepEqual(f({ reviewers: [{ id: ME, vote: 0 }] }, reset), [])
  assert.deepEqual(f({}, reset), ['add_self'])
  assert.deepEqual(f({ reviewers: [{ id: GROUP, vote: 0, isContainer: true }] }, reset), ['add_self'], 'a group membership is not an individual reviewer')
  assert.deepEqual(f({ reviewers: [{ id: ME, vote: 0 }] }, [{ configuration: { type: { id: MIN_POLICY }, settings: { resetOnSourcePush: false } } }]), ['no_reset'])
  assert.deepEqual(f({ reviewers: [{ id: ME, vote: 0 }] }, []), ['no_reset'])
  assert.deepEqual(f({ reviewers: [{ id: ME, vote: 0 }] }, null), ['reset_unknown'])
  assert.equal(resetOnPushOf([{ configuration: { type: { id: MIN_POLICY }, isEnabled: false, settings: { resetOnSourcePush: true } } }]), false)
})
test('v0.10.0 read back: only the person\'s own vote 10 with nothing else moved is approved; a group vote following its member is expected', () => {
  const base = { me: { id: ME, name: '' }, threads: [], iterations: [{ id: 1, sourceRefCommit: { commitId: SRC } }], heads: { source: SRC, target: TGT }, permission: true, policies: [], web: row.web }
  const f = (reviewers: any[], o: any = {}) => tfsFacts({ ...base, pr: { status: 'active', reviewers, lastMergeSourceCommit: { commitId: SRC }, lastMergeTargetCommit: { commitId: TGT }, ...o } , ...(o.heads ? { heads: o.heads } : {}) })
  const before = f([{ id: OTHER, vote: 0 }, { id: GROUP, vote: 0, isContainer: true }])
  assert.equal(verifyAfter(before, f([{ id: OTHER, vote: 0 }, { id: GROUP, vote: 10, isContainer: true }, { id: ME, vote: 10 }]), ME).state, 'approved')
  assert.equal(verifyAfter(before, f([{ id: OTHER, vote: -5 }, { id: GROUP, vote: 0, isContainer: true }, { id: ME, vote: 10 }]), ME).state, 'needs_review')
  assert.equal(verifyAfter(before, f([{ id: GROUP, vote: 0, isContainer: true }, { id: ME, vote: 10 }]), ME).state, 'needs_review', 'a reviewer removed meanwhile')
  assert.equal(verifyAfter(before, f([{ id: OTHER, vote: 0 }, { id: GROUP, vote: 0, isContainer: true }, { id: ME, vote: 10 }], { heads: { source: SRC2, target: TGT } }), ME).state, 'needs_review')
  assert.equal(verifyAfter(before, f([{ id: OTHER, vote: 0 }, { id: GROUP, vote: 0, isContainer: true }]), ME).state, 'not_applied')
  assert.equal(verifyAfter(before, f([{ id: OTHER, vote: 0 }, { id: GROUP, vote: 0, isContainer: true }, { id: ME, vote: 5 }]), ME).state, 'needs_review')
})

// ---- Service ------------------------------------------------------------------------------------------------------------
test('v0.10.0 service: an existing reviewer approves once; the record, the read back and the refresh follow; the AI history is untouched', async () => {
  const t = fakeTfs(); t.st.pr.reviewers.push({ id: ME, vote: 0, displayName: '王小明' })
  const x = service(t)
  try {
    const records = JSON.stringify(x.ctl.records)
    const v = await checkOk(x.s)
    assert.equal(v.state, 'ready'); assert.equal(v.wasReviewer, true); assert.equal(typeof v.token, 'string'); assert.deepEqual(v.notices, [])
    assert.equal(v.me.name, '王小明'); assert.equal(v.ai.passed.length, 1)
    assert.equal(t.st.puts.length, 0, 'checking never writes')
    const r = await x.s.confirm({ key: row.key, token: v.token })
    assert.equal(r.result, 'approved', r.message)
    assert.equal(t.st.puts.length, 1); assert.equal(t.st.puts[0].reviewerId, ME, 'the reviewer is the connectionData identity'); assert.equal(t.st.puts[0].prId, 7)
    assert.equal(r.view.state, 'approved'); assert.equal(r.operation.state, 'approved')
    const op = x.h.approvals.forPr(row.key)[0]!
    assert.equal(op.state, 'approved'); assert.equal(op.voteBefore, 0); assert.equal(op.voteAfter, 10); assert.equal(op.wasReviewer, true); assert.equal(op.sourceSha, SRC); assert.equal(op.reviewerId, ME)
    assert.deepEqual(op.basisRequestIds, [x.ctl.records[0].requestId])
    assert.equal(x.ctl.refreshed, 1); assert.equal(x.ctl.counts, 1); assert.ok(x.ctl.changed.includes(row.key))
    assert.equal(JSON.stringify(x.ctl.records), records)
    // Approved: the next check offers no token and no second vote.
    const again = await checkOk(x.s); assert.equal(again.state, 'approved'); assert.equal(again.token, undefined)
  } finally { x.done() }
})
test('v0.10.0 service: not a reviewer (or no reviewers at all) asks 「加入自己並核准」 and TFS adds the person with the vote', async () => {
  const t = fakeTfs(); t.st.pr.reviewers = []
  const x = service(t)
  try {
    const v = await checkOk(x.s)
    assert.equal(v.state, 'ready'); assert.equal(v.wasReviewer, false); assert.equal(v.notices[0].code, 'add_self')
    assert.match(v.notices[0].text, /^您目前不在此 PR 的審核者名單中，核准後 TFS 將新增您為審核者，並投下核准票。$/)
    const r = await x.s.confirm({ key: row.key, token: v.token })
    assert.equal(r.result, 'approved', r.message)
    assert.deepEqual(t.st.pr.reviewers.map((x: any) => [x.id, x.vote]), [[ME, 10]], 'only the person was added')
    const op = x.h.approvals.forPr(row.key)[0]!; assert.equal(op.wasReviewer, false); assert.equal(op.voteBefore, null); assert.deepEqual(op.acknowledged, ['add_self'])
  } finally { x.done() }
})
test('v0.10.0 service: a cancelled confirmation writes nothing; blocked PRs get the reasons and no token', async () => {
  const t = fakeTfs()
  const x = service(t)
  try {
    await checkOk(x.s) // the person presses 取消: the panel simply drops the block
    assert.equal(t.st.puts.length, 0); assert.equal(x.h.approvals.forPr(row.key).length, 0)
    t.st.threads.push(userThread(5, 'active'), userThread(6, 'active')); t.st.pr.reviewers.push({ id: THIRD, vote: -5, displayName: '王工程師' }, { id: G(104), vote: -10, displayName: '陳工程師' })
    const v = await checkOk(x.s)
    assert.equal(v.state, 'blocked'); assert.equal(v.token, undefined)
    assert.deepEqual(v.blockers.map((b: any) => b.text), ['王工程師：等待作者修正。', '陳工程師：拒絕核准。', '尚有 2 則未解決的討論。'])
    assert.equal(v.threads.open.length, 2); assert.equal(v.threads.open[0].summary, '請確認這段 5')
    // Without a token nothing can be confirmed (no "仍要核准").
    assert.equal((await x.s.confirm({ key: row.key, token: 'x' })).result, 'refused'); assert.equal(t.st.puts.length, 0)
  } finally { x.done() }
})
test('v0.10.0 service: no AI pass, a running task, another Bot needing changes and auto-complete each block with the reason', async () => {
  const cases: [any, (t: any, x: any) => void, RegExp][] = [
    [{ records: [] }, () => {}, /沒有有效的 AI 審核通過結果/],
    [{}, (_t, x) => { x.ctl.records = [rec({ src: SRC2 })] }, /沒有有效的 AI 審核通過結果/],
    [{}, (_t, x) => { x.ctl.active = [{ requestId: G(9), botName: 'PR 審核' }] }, /審核任務尚未結案/],
    [{}, (_t, x) => { x.ctl.records.push(rec({ bot: BOT2, name: '資安審核 Bot', scope: 'security', verdict: 'changes' })) }, /資安審核 Bot.*需要修正/],
    [{}, t => { t.st.pr.autoCompleteSetBy = { id: OTHER } }, /自動完成/],
    [{}, t => { t.st.pr.isDraft = true }, /草稿/],
    [{}, t => { t.st.pr.status = 'completed' }, /已完成/],
    [{}, t => { t.st.permission = false }, /沒有此存放庫的 PR 參與/],
    [{}, t => { t.st.permission = 'fail' }, /無法確認目前登入帳號的核准權限/],
  ]
  for (const [o, arrange, why] of cases) {
    const t = fakeTfs(), x = service(t, o)
    try { arrange(t, x); const v = await checkOk(x.s); assert.equal(v.state, 'blocked'); assert.match(v.blockers.map((b: any) => b.text).join('\n'), why); assert.equal(v.token, undefined) } finally { x.done() }
  }
})
test('v0.10.0 service: incomplete or failed reads stop the approval (never judged on partial data)', async () => {
  for (const fail of ['/threads', '/iterations', '/refs', '/connectionData']) {
    const t = fakeTfs(), x = service(t)
    try { t.st.fail[fail] = 'TFS HTTP 500'; await assert.rejects(() => x.s.check({ key: row.key })); assert.equal(t.st.puts.length, 0) } finally { x.done() }
  }
  const t = fakeTfs(), x = service(t)
  try { t.st.instance = G(999); await assert.rejects(() => x.s.check({ key: row.key }), /Collection 已變更/) } finally { x.done() }
  const t2 = fakeTfs(), x2 = service(t2)
  try { delete t2.st.pr.reviewers; await assert.rejects(() => x2.s.check({ key: row.key }), /不完整/) } finally { x2.done() }
})
test('v0.10.0 service: more threads and reviewers than the detail shows are all counted', async () => {
  const t = fakeTfs()
  for (let i = 0; i < 300; i++) t.st.threads.push(userThread(100 + i, 'fixed'))
  t.st.threads.push(userThread(999, 'active'))
  for (let i = 0; i < 249; i++) t.st.pr.reviewers.push({ id: '00000000-0000-4000-9000-' + String(i).padStart(12, '0'), vote: 0 })
  t.st.pr.reviewers.push({ id: G(300), vote: -10, displayName: '最後一位' })
  const x = service(t)
  try { const v = await checkOk(x.s); assert.equal(v.threads.open.length, 1); assert.equal(v.threads.resolved, 301); assert.match(v.blockers.map((b: any) => b.text).join(), /最後一位：拒絕核准/) } finally { x.done() }
})
test('v0.10.0 token: single use, expires, bound to its PR; a forged, reused or other-PR token never writes', async () => {
  const t = fakeTfs(), x = service(t)
  try {
    const v = await checkOk(x.s)
    assert.equal((await x.s.confirm({ key: 'c|other|pr|8', token: v.token })).result, 'refused', 'another PR')
    assert.equal((await x.s.confirm({ key: row.key, token: v.token })).result, 'refused', 'already consumed by the attempt above')
    const v2 = await checkOk(x.s); x.ctl.clock += TOKEN_MS + 1
    assert.equal((await x.s.confirm({ key: row.key, token: v2.token })).result, 'refused', 'expired')
    assert.equal((await x.s.confirm({ key: row.key, token: randomUUID() })).result, 'refused', 'forged')
    // Fields the panel might add are ignored: the reviewer, vote and URL come from the worker only.
    const v3 = await checkOk(x.s)
    const r = await x.s.confirm({ key: row.key, token: v3.token, reviewerId: OTHER, vote: -10, url: 'https://evil.example/', method: 'DELETE' })
    assert.equal(r.result, 'approved'); assert.equal(t.st.puts.length, 1); assert.equal(t.st.puts[0].reviewerId, ME)
    const reuse = await x.s.confirm({ key: row.key, token: v3.token }); assert.equal(reuse.result, 'refused'); assert.equal(t.st.puts.length, 1)
  } finally { x.done() }
})
test('v0.10.0 confirm re-checks: version, discussions, votes, auto-complete, identity and AI changes after the check never write', async () => {
  const cases: [string, (t: any, x: any) => void, string][] = [
    ['source push', t => { t.st.pr.lastMergeSourceCommit.commitId = SRC2; t.st.heads.source = SRC2; t.st.iterations.push({ id: 2, sourceRefCommit: { commitId: SRC2 }, targetRefCommit: { commitId: TGT } }) }, 'version_changed'],
    ['target moved', t => { t.st.heads.target = TGT2 }, 'version_changed'],
    ['new discussion', t => { t.st.threads.push(userThread(9, 'active')) }, 'blocked'],
    ['someone waits for author', t => { t.st.pr.reviewers[0].vote = -5 }, 'blocked'],
    ['auto-complete turned on', t => { t.st.pr.autoCompleteSetBy = { id: OTHER } }, 'blocked'],
    ['identity switched', t => { t.st.me = G(150) }, 'changed'],
    ['another Bot now needs changes', (_t, x) => { x.ctl.records.push(rec({ bot: BOT2, scope: 'security', verdict: 'changes' })) }, 'blocked'],
    ['a resolved reply added (shown again)', t => { t.st.threads.push(userThread(8, 'closed')) }, 'changed'],
    ['another reviewer approves (shown again)', t => { t.st.pr.reviewers[0].vote = 10 }, 'changed'],
    ['setting turned off', (_t, x) => { x.ctl.enabled = false }, 'refused'],
    ['data center switching', (_t, x) => { x.ctl.paused = '資料儲存位置正在切換' }, 'refused'],
  ]
  for (const [name, change, expected] of cases) {
    const t = fakeTfs(), x = service(t)
    try {
      const v = await checkOk(x.s); change(t, x)
      const r = await x.s.confirm({ key: row.key, token: v.token })
      assert.equal(r.result, expected, name + ': ' + r.message); assert.equal(t.st.puts.length, 0, name)
      if (expected === 'changed' && name !== 'identity switched') assert.equal(typeof r.view.token, 'string', name + ' offers a new confirmation')
      if (expected === 'version_changed') assert.match(r.message, /重新審核/)
    } finally { x.done() }
  }
})
test('v0.10.0 the same PR is never approved twice at once; another PR is not held up', async () => {
  const t = fakeTfs(), x = service(t)
  try {
    let release!: () => void
    t.st.onPut = async (_t: any, apply: () => void) => { await new Promise<void>(r => { release = r }); apply(); return { status: 200, token: '', body: '{}' } }
    const a = await checkOk(x.s), b = await checkOk(x.s)
    const first = x.s.confirm({ key: row.key, token: a.token })
    await new Promise(r => setTimeout(r, 30))
    assert.equal(x.s.isBusy(row.key), true)
    const second = await x.s.confirm({ key: row.key, token: b.token })
    assert.equal(second.result, 'refused'); assert.match(second.message, /進行中/)
    const listed = await x.s.list({ keys: [row.key] }); assert.equal((listed.items as any)[row.key].busy, true)
    release(); assert.equal((await first).result, 'approved'); assert.equal(t.st.puts.length, 1)
  } finally { x.done() }
})
test('v0.10.0 write failures: 401, 403, 404 and 409 are failures (recorded, never retried); the AI result is untouched', async () => {
  for (const [status, re] of [[401, /401/], [403, /沒有核准權限（HTTP 403）/], [404, /404/], [409, /409/]] as [number, RegExp][]) {
    const t = fakeTfs(), x = service(t)
    try {
      t.st.onPut = async () => ({ status, token: '', body: '' })
      const v = await checkOk(x.s), r = await x.s.confirm({ key: row.key, token: v.token })
      assert.equal(r.result, 'failed'); assert.match(r.message, re); assert.match(r.message, /AI 審核結果不受影響/)
      assert.equal(t.st.puts.length, 1); assert.equal(x.h.approvals.forPr(row.key)[0]!.state, 'failed')
      // A failed write is no pending operation: the person may try again after fixing the cause.
      const again = await checkOk(x.s); assert.equal(typeof again.token, 'string')
    } finally { x.done() }
  }
})
test('v0.10.0 lost answers: a timeout with the vote applied is proven by reading back; without it the result waits for 重新確認結果 (never resent)', async () => {
  { // Applied, answer lost.
    const t = fakeTfs(), x = service(t)
    try {
      t.st.onPut = async (_t: any, apply: () => void) => { apply(); throw new Error('Windows 整合驗證連線失敗或逾時（未更新）：超過 40 秒未回應，已中止') }
      const v = await checkOk(x.s), r = await x.s.confirm({ key: row.key, token: v.token })
      assert.equal(r.result, 'approved'); assert.match(r.operation.reason, /回應遺失/); assert.equal(t.st.puts.length, 1)
    } finally { x.done() }
  }
  { // Not applied: unknown, blocks a new write until checked; the check reads only.
    const t = fakeTfs(), x = service(t)
    try {
      t.st.onPut = async () => { throw new Error('回應遺失') }
      const v = await checkOk(x.s), r = await x.s.confirm({ key: row.key, token: v.token })
      assert.equal(r.result, 'unknown'); assert.match(r.message, /核准結果待確認/); assert.match(r.message, /不會自動重送/)
      const v2 = await checkOk(x.s)
      const blocked = await x.s.confirm({ key: row.key, token: v2.token })
      assert.equal(blocked.result, 'refused'); assert.equal(blocked.code, 'pending_op'); assert.equal(t.st.puts.length, 1)
      const listed: any = await x.s.list({ keys: [row.key] }); assert.equal(listed.items[row.key].op.state, 'unknown')
      const c = await x.s.recheck({ key: row.key, operationId: r.operation.operationId })
      assert.equal(c.result, 'not_applied'); assert.equal(t.st.puts.length, 1, 'rechecking never writes')
      const v3 = await checkOk(x.s); assert.equal((await x.s.confirm({ key: row.key, token: v3.token })).result, 'unknown')
    } finally { x.done() }
  }
  { // 500: unknown; a late vote found by 重新確認結果.
    const t = fakeTfs(), x = service(t)
    try {
      let late!: () => void
      t.st.onPut = async (_t: any, apply: () => void) => { late = apply; return { status: 500, token: '', body: '' } }
      const v = await checkOk(x.s), r = await x.s.confirm({ key: row.key, token: v.token })
      assert.equal(r.result, 'unknown'); late()
      const c = await x.s.recheck({ key: row.key, operationId: r.operation.operationId })
      assert.equal(c.result, 'approved'); assert.equal(x.h.approvals.get(r.operation.operationId)!.state, 'approved')
    } finally { x.done() }
  }
  { // Applied, but reading back fails: unknown.
    const t = fakeTfs(), x = service(t)
    try {
      const v = await checkOk(x.s)
      t.st.onPut = async (_t: any, apply: () => void) => { apply(); t.st.fail['/threads'] = 'TFS HTTP 503'; return { status: 200, token: '', body: '{}' } }
      const r = await x.s.confirm({ key: row.key, token: v.token })
      assert.equal(r.result, 'unknown'); assert.match(r.message, /重新讀取 TFS 失敗/)
    } finally { x.done() }
  }
})
test('v0.10.0 a push during the write is marked 需要人工確認 (the vote is never withdrawn); so is a reviewer change', async () => {
  for (const [name, during] of [['push', (t: any) => { t.st.heads.source = SRC2; t.st.pr.lastMergeSourceCommit.commitId = SRC2 }], ['reviewer', (t: any) => { t.st.pr.reviewers[0].vote = -10 }]] as [string, (t: any) => void][]) {
    const t = fakeTfs(), x = service(t)
    try {
      t.st.onPut = async (_t: any, apply: () => void) => { apply(); during(t); return { status: 200, token: '', body: '{}' } }
      const v = await checkOk(x.s), r = await x.s.confirm({ key: row.key, token: v.token })
      assert.equal(r.result, 'needs_review', name); assert.match(r.message, /需要人工確認/); assert.match(r.message, /不會撤回投票/)
      assert.equal(t.st.puts.length, 1)
    } finally { x.done() }
  }
})
test('v0.10.0 records: no store, no write; a write left in progress by an ended process becomes 待確認 and is never sent again', async () => {
  { const t = fakeTfs(), x = service(t, { noStore: true }); try { const v = await checkOk(x.s); const r = await x.s.confirm({ key: row.key, token: v.token }); assert.equal(r.result, 'refused'); assert.match(r.message, /無法保存核准紀錄/); assert.equal(t.st.puts.length, 0) } finally { x.done() } }
  const t = fakeTfs(), x = service(t)
  try {
    const old = x.h.approvals.begin({ operationId: randomUUID(), collection: COLL, projectId: P, repositoryId: R, prId: 7, prKey: row.key, reviewerId: ME, reviewerName: '王小明', wasReviewer: true, voteBefore: 0, basisRequestIds: [], sourceSha: SRC, targetSha: TGT, openThreads: 0, negativeVotes: 0, acknowledged: [] })!
    x.h.db.prepare('UPDATE pr_approvals SET updated_at = ? WHERE operation_id = ?').run('2026-01-01T00:00:00.000Z', old.operationId)
    const v = await checkOk(x.s) // the first use of the store marks the interrupted write
    assert.equal(x.h.approvals.get(old.operationId)!.state, 'unknown'); assert.equal(x.h.approvals.get(old.operationId)!.reason, 'interrupted')
    const r = await x.s.confirm({ key: row.key, token: v.token }); assert.equal(r.code, 'pending_op'); assert.equal(t.st.puts.length, 0)
  } finally { x.done() }
})
test('v0.10.0 the setting turned off: the worker refuses checks and lists nothing (not only hidden in the panel)', async () => {
  const t = fakeTfs(), x = service(t, { enabled: false })
  try {
    const r = await x.s.check({ key: row.key }); assert.equal(r.result, 'refused'); assert.equal(r.code, 'disabled')
    assert.deepEqual(await x.s.list({ keys: [row.key] }), { enabled: false, items: {} })
    assert.equal(t.st.gets.length, 0); assert.equal(t.st.puts.length, 0)
  } finally { x.done() }
  assert.deepEqual(normalizePrefs(null).approval, { enabled: true }, 'on by default')
  assert.deepEqual(normalizePrefs({ approval: { enabled: false } }).approval, { enabled: false })
  assert.deepEqual(normalizePrefs({ approval: 'x' }).approval, { enabled: true })
})
test('v0.10.0 list rows: the AI side from the history only (no TFS call) and the last operation', async () => {
  const t = fakeTfs(), x = service(t)
  try {
    const l: any = await x.s.list({ keys: [row.key, 'missing'] })
    assert.equal(l.enabled, true); assert.deepEqual(Object.keys(l.items), [row.key]); assert.equal(l.items[row.key].ai, 'passed'); assert.equal(l.items[row.key].op, null)
    assert.equal(t.st.gets.length, 0)
    x.ctl.records.push(rec({ bot: BOT2, name: '資安審核 Bot', scope: 'security', verdict: 'changes' }))
    const b: any = await x.s.list({ keys: [row.key] }); assert.equal(b.items[row.key].ai, 'blocked'); assert.match(b.items[row.key].reasons[0], /資安審核 Bot/)
  } finally { x.done() }
})
test('v0.10.0 rows carry the person\'s own TFS vote and auto-complete (so 「我已核准」 follows TFS, also when TFS resets it)', () => {
  const pr: PR = { ...row, reviewers: [{ id: ME, vote: 10, group: false }, { id: GROUP, vote: 0, group: true }], autoComplete: true }
  const d = rowDto(pr, ME, [ME, GROUP], '', false)
  assert.equal(d.myVote, 10); assert.equal(d.autoComplete, true)
  assert.equal(rowDto({ ...pr, reviewers: [{ id: ME, vote: 0, group: false }] }, ME, [ME], '', false).myVote, 0, 'a vote TFS reset')
  assert.equal(rowDto({ ...pr, reviewers: [{ id: GROUP, vote: 10, group: true }] }, ME, [ME, GROUP], '', false).myVote, null)
  assert.equal(rowDto({ ...row }, ME, [ME], '', false).autoComplete, false)
})

// ---- SQLite records -----------------------------------------------------------------------------------------------------
test('v0.10.0 SQLite: one write in progress per PR across connections; finish is compare-and-set; v0.9.2 files gain the table on open; backup keeps it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tfspr-approve-db-')), file = join(dir, 'reviews.sqlite')
  let a: any, b: any
  try {
    a = createSqliteHistory(dir, { file, mode: 'blocking' }); b = createSqliteHistory(dir, { file, mode: 'blocking' })
    const op = (id = randomUUID()) => ({ operationId: id, collection: COLL, projectId: P, repositoryId: R, prId: 7, prKey: row.key, reviewerId: ME, reviewerName: '王小明', wasReviewer: true, voteBefore: 0, basisRequestIds: [G(1)], sourceSha: SRC, targetSha: TGT, openThreads: 0, negativeVotes: 0, acknowledged: ['no_reset'] })
    const first = a.approvals.begin(op())
    assert.throws(() => b.approvals.begin(op()), (e: any) => e.code === 'approval_running')
    assert.equal(b.approvals.finish(first.operationId, 'unknown', { state: 'approved' }), false, 'not in that state')
    assert.equal(b.approvals.finish(first.operationId, 'writing', { state: 'approved', voteAfter: 10 }), true)
    assert.equal(a.approvals.finish(first.operationId, 'writing', { state: 'failed' }), false, 'already finished by the other connection')
    assert.equal(a.approvals.get(first.operationId).state, 'approved')
    assert.ok(b.approvals.begin(op()), 'a new write may start once the earlier one finished')
    assert.throws(() => a.approvals.begin({ ...op(), reviewerId: 'not-a-guid' }))
    // The review history is not touched by approval records.
    assert.equal(a.listIds().length, 0)
    const dest = join(dir, 'backup.sqlite')
    await backupDatabase(a.db, dest)
    const s = sqliteModule(), copy = new s.DatabaseSync(dest, { readOnly: true })
    try { assert.equal(Number(copy.prepare('SELECT count(*) AS n FROM pr_approvals').get().n), 2) } finally { copy.close() }
    // A v0.9.2 database (no approval table, same user_version) gains it on open and keeps its reviews.
    a.ingest({ requestId: G(77), prUrl: row.web, botId: BOT1, state: 'accepted', at: '2026-12-17T00:00:00Z', updatedAt: '2026-12-17T00:00:00Z', sentAt: '2026-12-17T00:00:00Z' }, 'test')
    a.close(); b.close(); a = b = null
    const raw = new s.DatabaseSync(file); raw.exec('DROP TABLE pr_approvals'); const version = raw.prepare('PRAGMA user_version').get(); raw.close()
    a = createSqliteHistory(dir, { file, mode: 'blocking' })
    assert.equal(a.approvals.count(), 0); assert.equal(a.listIds().length, 1)
    assert.deepEqual(a.db.prepare('PRAGMA user_version').get(), version, 'schema version unchanged (downgrade keeps working)')
  } finally { try { a?.close() } catch {} try { b?.close() } catch {} removeTemp(dir) }
})

// ---- The fixed TFS write ------------------------------------------------------------------------------------------------
test('v0.10.0 approvePut: the one fixed endpoint, method, version and body; ids validated; no other write exists', async () => {
  setBase(BASE)
  const sent: any[] = []
  const http = { put: async (url: string, body: string) => { sent.push({ url, body }); return { status: 200, token: '', body: '{}' } } }
  await approvePut({ projectId: P, repoId: R, prId: 7, reviewerId: ME }, AbortSignal.timeout(1000), http)
  assert.deepEqual(sent, [{ url: BASE + '/' + P + '/_apis/git/repositories/' + R + '/pullRequests/7/reviewers/' + ME + '?api-version=7.1', body: '{"vote":10}' }])
  assert.equal(APPROVE_BODY, '{"vote":10}')
  for (const bad of [{ projectId: '../x', repoId: R, prId: 7, reviewerId: ME }, { projectId: P, repoId: R, prId: 7, reviewerId: 'me' }, { projectId: P, repoId: R, prId: -1, reviewerId: ME }, { projectId: P, repoId: R, prId: 1.5, reviewerId: ME }, { projectId: P, repoId: R + '/x', prId: 7, reviewerId: ME }])
    await assert.rejects(() => approvePut(bad as any, AbortSignal.timeout(1000), http), /核准目標不正確/)
  assert.equal(sent.length, 1)
  // The helper accepts exactly one other method, PUT, and still never follows redirects or bypasses anything.
  assert.equal(HELPER_SCRIPT.includes("if ($f[2] -ne 'PUT') { throw 'method' }"), true)
  assert.equal(HELPER_SCRIPT.includes('"'), false)
  for (const banned of ['POST', 'PATCH', 'DELETE', 'Invoke-Expression', 'ServerCertificateValidationCallback']) assert.equal(HELPER_SCRIPT.includes(banned), false, banned)
  assert.equal(HELPER_SCRIPT.includes('AllowAutoRedirect = $false'), true)
})
test('v0.10.0 NativeHttp put: the body travels base64 on its own line field (never in the script); GET lines are unchanged', async () => {
  const lines: string[] = []
  const spawn = () => {
    const ev = new EventEmitter(), so = new EventEmitter()
    const p: any = {
      stdin: { write: (s: string) => { lines.push(s); const id = s.split('\t')[0]; queueMicrotask(() => so.emit('data', id + '\tH\t200\t\t' + Buffer.from('{"vote":10}').toString('base64') + '\r\n')); return true }, end: () => {}, on: () => p.stdin },
      stdout: { setEncoding: () => p.stdout, on: (e: string, f: any) => so.on(e, f) }, stderr: { setEncoding: () => p.stderr, on: () => p.stderr },
      on: (e: string, f: any) => { ev.on(e, f); return p }, kill: () => {},
    }
    queueMicrotask(() => so.emit('data', 'R\tFullLanguage\r\n'))
    return p as HelperProcess
  }
  const n = new NativeHttp(spawn, { platform: 'win32' })
  const r = await n.put('https://tfs.example.com/x?api-version=7.1', '{"vote":10}', AbortSignal.timeout(5000))
  assert.equal(r.status, 200)
  await n.get('https://tfs.example.com/y', AbortSignal.timeout(5000))
  assert.deepEqual(lines, ['1\thttps://tfs.example.com/x?api-version=7.1\tPUT\t' + Buffer.from('{"vote":10}').toString('base64') + '\n', '2\thttps://tfs.example.com/y\n'])
  n.close()
})

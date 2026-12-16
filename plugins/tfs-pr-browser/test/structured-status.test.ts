import { assert, test } from 'orca/testing'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync, readdirSync, linkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { parseStatusReply } from '../src/relay'
import { createReviewHistory, severityCounts, versionState, findSameVersionReview, reviewSummary, isCompletedReview, reviewDigest, reviewView } from '../src/review-history'
import { cleanupRelay } from '../src/dispatch'
import { removeTemp } from './temp-dir'

const id = (n: number) => '00000000-2222-4222-8222-' + String(n).padStart(12, '0')
const BOT = id(99), OTHER_BOT = id(98), URL = 'https://tfs.example.com/tfs/DefaultCollection/p/_git/r/pullrequest/42'
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40), D = 'd'.repeat(40)
const time = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString()
const line = (v: any) => '[TFSPR-STATUS] ' + JSON.stringify(v)
const v2 = (requestId: string, phase: string, extra: any = {}) => ({ schemaVersion: 2, requestId, phase, ...extra })
const review = (extra: any = {}) => ({ conclusion: 'changes_required', sourceSha: A, targetSha: B, reviewedAt: '2026-12-01T08:30:00+08:00', issues: [{ severity: 'high', title: '檔案上傳缺少安全性驗證' }, { severity: 'medium', title: '異常處理可能導致資料不一致' }], limitations: [], ...extra })
const entry = (n: number, extra: any = {}) => ({ requestId: id(n), prId: 42, prKey: 'c|p|r|42', prUrl: URL, botId: BOT, botName: 'Bot', sha: A, targetSha: B, state: 'accepted', messageId: 'msg_' + n, at: time(n), updatedAt: time(n), ...extra })
const reply = (n: number, phase: string, at: number, extra: any = {}) => ({ requestId: id(n), id: 'reply_' + n + '_' + at, phase, at: time(at), ...extra })
const report = (n: number, at: number, phase: string, body: any) => ({ replyId: 'reply_' + n + '_' + at, requestId: id(n), phase, receivedAt: time(at), ...body })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'tfspr-structured-')), dir = join(root, 'review-history')
  return { root, dir, h: createReviewHistory(dir), close: () => removeTemp(root) }
}

test('status v2: completed with issues, zero issues, failed draft; JSON never stays in the text', () => {
  const r = parseStatusReply(line(v2(id(1), 'completed', { review: review() })) + '\n🔴 審核未通過\n高：1、中：1')
  assert.equal(r.error, ''); assert.equal(r.text, '🔴 審核未通過\n高：1、中：1')
  assert.equal(r.status.schemaVersion, 2); assert.equal(r.status.review.issues.length, 2)
  assert.equal(r.status.review.reviewedAt, '2026-12-01T00:30:00.000Z') // normalized ISO
  assert.equal(r.text.includes('schemaVersion'), false)
  const zero = parseStatusReply(line(v2(id(1), 'completed', { review: review({ conclusion: 'passed', issues: [] }) })) + '\n🟢 審核通過')
  assert.deepEqual(zero.status.review.issues, []); assert.equal(zero.status.reportError, undefined)
  const draft = parseStatusReply(line(v2(id(1), 'failed', { failureReason: 'PR 目前仍為草稿', review: null })) + '\n⚪ 無法完成審核')
  assert.equal(draft.status.phase, 'failed'); assert.equal(draft.status.failureReason, 'PR 目前仍為草稿'); assert.equal(draft.status.review, undefined)
  // Intermediate phases carry no result, even when one is attached.
  const mid = parseStatusReply(line(v2(id(1), 'reviewing', { review: review(), chatId: 'orca_session_id:C0000000-0000-4000-8000-000000000001' })))
  assert.equal(mid.status.review, undefined); assert.equal(mid.status.chatId, 'c0000000-0000-4000-8000-000000000001')
  // v1 lines still parse as before.
  const v1 = parseStatusReply('[TFSPR-STATUS] {"requestId":"' + id(1) + '","phase":"completed"}\n審核通過')
  assert.deepEqual([v1.status.phase, v1.status.schemaVersion, v1.text], ['completed', undefined, '審核通過'])
  assert.deepEqual(parseStatusReply('一般回覆'), { status: null, text: '一般回覆', error: '' })
})

test('status v2: results over 4000 characters parse whole; malformed or oversized data is an error, never a partial result', () => {
  const issues = Array.from({ length: 150 }, (_, i) => ({ severity: ['critical', 'high', 'medium', 'low'][i % 4], title: '問題 ' + i + ' ' + '說明'.repeat(40) }))
  const big = line(v2(id(1), 'completed', { review: review({ issues }) }))
  assert.equal(big.length > 4000, true)
  const r = parseStatusReply(big + '\n結論')
  assert.equal(r.status.review.issues.length, 150); assert.equal(r.text, '結論')
  // A forwarded JSON spread over several lines still parses.
  const pretty = parseStatusReply('[TFSPR-STATUS] ' + JSON.stringify(v2(id(1), 'completed', { review: review() }), null, 2) + '\n內容')
  assert.equal(pretty.status.review.issues.length, 2); assert.equal(pretty.text, '內容')
  const bad = (status: any) => parseStatusReply(line(status) + '\ntext').status
  assert.equal(bad(v2(id(1), 'completed', { review: review({ issues: Array.from({ length: 201 }, () => ({ severity: 'low', title: 'x' })) }) })).reportError, 'review_too_many_issues')
  assert.equal(bad(v2(id(1), 'completed', { review: review({ conclusion: 'ok' }) })).reportError, 'review_invalid_conclusion')
  assert.equal(bad(v2(id(1), 'completed', { review: review({ sourceSha: 'abc' }) })).reportError, 'review_invalid_sha')
  assert.equal(bad(v2(id(1), 'completed', { review: review({ reviewedAt: 'yesterday' }) })).reportError, 'review_invalid_time')
  assert.equal(bad(v2(id(1), 'completed', { review: review({ issues: [{ severity: 'P0', title: 'x' }] }) })).reportError, 'review_invalid_issue')
  assert.equal(bad(v2(id(1), 'completed', { review: review({ issues: [{ severity: 'low', title: 'x'.repeat(301) }] }) })).reportError, 'review_invalid_issue')
  assert.equal(bad(v2(id(1), 'completed', { review: review({ issues: [] }) })).reportError, 'review_inconsistent')
  assert.equal(bad(v2(id(1), 'completed', {})).reportError, 'review_missing')
  assert.equal(bad(v2(id(1), 'failed', { review: null })).reportError, 'missing_failure_reason')
  assert.equal(bad({ ...v2(id(1), 'completed', { review: review() }), schemaVersion: 3 }).reportError, 'unsupported_schema')
  for (const s of [bad(v2(id(1), 'completed', { review: review({ conclusion: 'ok' }) })), bad({ ...v2(id(1), 'completed', { review: review() }), schemaVersion: 3 })]) assert.equal(s.review, undefined)
  // Unknown count (null) is kept as unknown; duplicates count once.
  assert.equal(bad(v2(id(1), 'completed', { review: review({ issues: null }) })).review.issues, null)
  assert.equal(bad(v2(id(1), 'completed', { review: review({ issues: [{ severity: 'low', title: '同一問題' }, { severity: 'low', title: ' 同一問題 ' }] }) })).review.issues.length, 1)
  // Oversized or broken JSON: nothing of it is kept, neither as a status nor as text.
  const huge = parseStatusReply('[TFSPR-STATUS] {"schemaVersion":2,"requestId":"' + id(1) + '","phase":"completed","pad":"' + 'x'.repeat(70000) + '"}\ntext')
  assert.deepEqual([huge.status, huge.error, huge.text], [null, 'status_too_large', ''])
  const broken = parseStatusReply('[TFSPR-STATUS] {"requestId": oops}\n內容')
  assert.deepEqual([broken.status, broken.error, broken.text], [null, 'status_invalid_json', '內容'])
  assert.equal(parseStatusReply(line({ schemaVersion: 2, requestId: 'not-a-uuid', phase: 'completed' })).error, 'status_invalid_fields')
})

test('history: structured result fills reviewed SHAs, review time apart from receipt time, issues, limitations and counts', () => {
  const f = fixture()
  try {
    f.h.ingest(entry(1, { replies: [reply(1, 'reviewing', 2), reply(1, 'completed', 9, { schemaVersion: 2, body: '🔴 審核未通過' })], reports: [report(1, 9, 'completed', { review: review({ sourceSha: C, issues: [{ severity: 'critical', title: '甲' }, { severity: 'high', title: '乙' }, { severity: 'high', title: '丙' }, { severity: 'low', title: '丁' }], limitations: ['未執行整合測試'] }) })] }))
    const r = f.h.query({ requestId: id(1) })[0]
    assert.deepEqual([r.verdict, r.botState, r.resultSchemaVersion], ['changes', 'completed', 2])
    assert.deepEqual([r.reviewedSourceSha, r.reviewedTargetSha, r.sentSourceSha], [C, B, A]) // the sent SHA is never taken for the reviewed one
    assert.equal(r.completedAt, '2026-12-01T00:30:00.000Z'); assert.equal(r.resultReceivedAt, time(9))
    assert.deepEqual(r.limitations, ['未執行整合測試']); assert.equal(r.issueTotal, 4)
    assert.deepEqual(r.issueCounts, { critical: 1, high: 2, medium: 0, low: 1 }); assert.deepEqual(severityCounts(r), r.issueCounts)
    assert.equal(isCompletedReview(r), true)
    // Zero issues only for a complete review with an empty list.
    f.h.ingest(entry(2, { replies: [reply(2, 'completed', 5, { schemaVersion: 2 })], reports: [report(2, 5, 'completed', { review: review({ conclusion: 'passed', issues: [] }) })] }))
    const z = f.h.query({ requestId: id(2) })[0]
    assert.deepEqual([z.verdict, z.issueTotal, z.issueCounts.high], ['passed', 0, 0])
    // Failed (draft): no verdict, no counts, the Bot's reason kept apart from the categorical code.
    f.h.ingest(entry(3, { replies: [reply(3, 'failed', 5, { schemaVersion: 2, body: '⚪ 無法完成審核' })], reports: [report(3, 5, 'failed', { failureReason: 'PR 目前仍為草稿' })] }))
    const x = f.h.query({ requestId: id(3) })[0]
    assert.deepEqual([x.verdict, x.issueTotal, x.issueCounts, x.failureReason, x.failureDetail], [null, null, null, 'bot_reported_failure', 'PR 目前仍為草稿'])
    assert.equal(isCompletedReview(x), false)
    // schemaVersion 2 without a valid result: unknown, never derived from its text, never a pass.
    f.h.ingest(entry(4, { replies: [reply(4, 'completed', 5, { schemaVersion: 2, reportError: 'review_invalid_sha', body: '🟢 審核通過' })] }))
    const u = f.h.query({ requestId: id(4) })[0]
    assert.deepEqual([u.verdict, u.issueTotal, u.structuredError, isCompletedReview(u)], [null, null, 'review_invalid_sha', false])
  } finally { f.close() }
})

test('history: duplicate and late reports, older v1 text and intermediate phases never lose or replace a structured result', () => {
  const f = fixture()
  try {
    const final = reply(1, 'completed', 6, { schemaVersion: 2 }), rep = report(1, 6, 'completed', { review: review() })
    f.h.ingest(entry(1, { replies: [final], reports: [rep] }))
    f.h.ingest(entry(1, { replies: [final], reports: [rep] }))
    f.h.ingest(entry(1, { replies: [final, reply(1, 'reviewing', 7), reply(1, 'completed', 8, { body: '🟢 審核通過' }), reply(1, 'failed', 9, { system: 'timeout' })], reports: [rep] }))
    const r = f.h.query({ requestId: id(1) })
    assert.equal(r.length, 1); assert.equal(r[0].verdict, 'changes'); assert.equal(r[0].finalReplyId, final.id); assert.equal(r[0].issueTotal, 2)
    // v1 text arrived first, the structured result of the same request later: the structured one wins.
    f.h.ingest(entry(2, { replies: [reply(2, 'completed', 3, { body: '🟢 審核通過' })] }))
    assert.deepEqual([f.h.query({ requestId: id(2) })[0].verdict, f.h.query({ requestId: id(2) })[0].resultSchemaVersion], ['passed', 1])
    f.h.ingest(entry(2, { replies: [reply(2, 'completed', 3, { body: '🟢 審核通過' }), reply(2, 'completed', 4, { schemaVersion: 2 })], reports: [report(2, 4, 'completed', { review: review() })] }))
    const two = f.h.query({ requestId: id(2) })[0]
    assert.deepEqual([two.verdict, two.resultSchemaVersion, two.issueTotal], ['changes', 2, 2])
    // A reply that fell out of the relay's last-30 window: the report alone still records the result.
    f.h.ingest(entry(3, { replies: [], reports: [report(3, 5, 'completed', { review: review({ conclusion: 'passed', issues: [] }) })] }))
    assert.equal(f.h.query({ requestId: id(3) })[0].verdict, 'passed')
    // A report naming another request is ignored.
    f.h.ingest(entry(4, { replies: [reply(4, 'completed', 5, { schemaVersion: 2 })], reports: [{ ...report(4, 5, 'completed', { review: review() }), requestId: id(5) }] }))
    assert.deepEqual([f.h.query({ requestId: id(4) })[0].verdict, f.h.query({ requestId: id(4) })[0].structuredError], [null, 'missing_result'])
  } finally { f.close() }
})

test('history: legacy records without the new fields stay as they were; no reviewed SHA, issues or counts are invented', () => {
  const f = fixture()
  try {
    f.h.ingest(entry(1, { replies: [reply(1, 'completed', 3, { body: '審核未通過\n高：2、低：1' })] }))
    const r = f.h.query({ requestId: id(1) })[0]
    assert.deepEqual([r.verdict, r.resultSchemaVersion, r.reviewedSourceSha, r.completedAt, r.issues], ['changes', 1, null, null, null])
    // Levels the text did not list stay unknown: no total, no zeros.
    assert.equal(r.issueTotal, null); assert.deepEqual(severityCounts(r), { critical: null, high: 2, medium: null, low: 1 })
    assert.equal(isCompletedReview(r), false) // a legacy result does not prove which version was reviewed
    assert.equal(versionState(r, { sourceSha: A, targetSha: B }), 'unknown')
    // A phase-1 record written before this change (no new fields at all) still loads and queries.
    const file = join(f.dir, 'records', id(1) + '.json'), old = JSON.parse(readFileSync(file, 'utf8'))
    for (const k of ['resultSchemaVersion', 'failureDetail', 'structuredError']) delete old[k]
    for (const x of old.legacyReplies) { delete x.schemaVersion; delete x.reportError }
    writeFileSync(file, JSON.stringify(old))
    const again = createReviewHistory(f.dir).query({ requestId: id(1) })[0]
    assert.deepEqual([again.verdict, again.legacyCounts.high, again.resultSchemaVersion], ['changes', 2, undefined])
  } finally { f.close() }
})

test('version state and same-version lookup: actual reviewed SHAs only, per Bot, per PR; outdated after Source or Target moves', () => {
  const f = fixture()
  try {
    f.h.ingest(entry(1, { replies: [reply(1, 'completed', 5, { schemaVersion: 2 })], reports: [report(1, 5, 'completed', { review: review() })] }))
    f.h.ingest(entry(2, { botId: OTHER_BOT, replies: [reply(2, 'completed', 6, { schemaVersion: 2 })], reports: [report(2, 6, 'completed', { review: review({ conclusion: 'passed', issues: [] }) })] }))
    f.h.ingest(entry(3, { replies: [reply(3, 'failed', 7, { schemaVersion: 2 })], reports: [report(3, 7, 'failed', { failureReason: '草稿' })] }))
    f.h.ingest(entry(4, { sha: C })) // sent only
    f.h.ingest(entry(5, { replies: [reply(5, 'completed', 9, { schemaVersion: 2 })], reports: [report(5, 9, 'completed', { review: review({ sourceSha: null }) })] }))
    const all = f.h.query({ prUrl: URL }), mine = all.filter((r: any) => r.botId === BOT)
    const q = { botId: BOT, prUrl: URL, prId: 42, sourceSha: A, targetSha: B }
    assert.equal(findSameVersionReview(mine, q)?.requestId, id(1))
    assert.equal(findSameVersionReview(all, { ...q, botId: OTHER_BOT })?.requestId, id(2)) // each Bot on its own
    assert.equal(findSameVersionReview(all, { ...q, botId: id(97) }), null)
    assert.equal(findSameVersionReview(all, { ...q, sourceSha: C }), null) // only sent at C, never reviewed: not done
    assert.equal(findSameVersionReview(all, { ...q, targetSha: D }), null) // target moved
    assert.equal(findSameVersionReview(all, { ...q, prUrl: URL.replace('/42', '/43') }), null)
    assert.equal(findSameVersionReview(all, { ...q, repositoryId: id(50) }), findSameVersionReview(all, q)) // record without repo ID: no conflict
    const r1 = all.find((r: any) => r.requestId === id(1))
    assert.equal(versionState(r1, { sourceSha: A, targetSha: B }), 'current')
    assert.equal(versionState(r1, { sourceSha: C, targetSha: B }), 'outdated')
    assert.equal(versionState(r1, { sourceSha: A, targetSha: D }), 'outdated')
    assert.equal(versionState(r1, { sourceSha: A, targetSha: null }), 'unknown')
    const r5 = all.find((r: any) => r.requestId === id(5))
    assert.equal(versionState(r5, { sourceSha: A, targetSha: B }), 'unknown') // reviewed Source unknown
    assert.equal(versionState(r5, { sourceSha: A, targetSha: D }), 'outdated') // the known Target already differs
    const s = reviewSummary(all, { sourceSha: C, targetSha: B }, BOT)
    assert.equal(s.latest?.requestId, id(5)); assert.equal(s.history.length, 4)
    assert.equal(s.history.find(h => h.requestId === id(1))?.versionState, 'outdated')
    assert.deepEqual(s.history.find(h => h.requestId === id(1))?.counts, { critical: 0, high: 1, medium: 1, low: 0 })
    assert.equal(s.history.find(h => h.requestId === id(3))?.counts, null)
  } finally { f.close() }
})

test('cleanup keeps relay files of requests the history does not fully hold: pending, conflicts, other writers, unmigrated data', () => {
  const f = fixture(), relay = join(f.root, 'relay-v5')
  const old = new Date(Date.parse(time(0)) - 10 * 86400000), now = Date.parse(time(0))
  const put = (sub: string, name: string, value: any) => { mkdirSync(join(relay, sub), { recursive: true }); const file = join(relay, sub, name); writeFileSync(file, JSON.stringify(value)); utimesSync(file, old, old) }
  const request = (n: number) => {
    put('done', id(n) + '.json', { requestId: id(n), botId: BOT, botName: 'Bot', prId: 42, prUrl: URL, sha: A, targetSha: B, at: old.toISOString() })
    put('results', id(n) + '.json', { requestId: id(n), state: 'accepted', messageId: 'msg_' + n, at: old.toISOString() })
    put('replies', 'msg_' + n + '.json', [{ id: 'reply_' + n, requestId: id(n), phase: 'completed', schemaVersion: 2, at: old.toISOString(), body: '結論' }])
    put('reports', id(n) + '.json', [{ replyId: 'reply_' + n, requestId: id(n), phase: 'completed', receivedAt: old.toISOString(), review: review() }])
    put('tracking', id(n) + '.json', { requestId: id(n), messageId: 'msg_' + n, chatId: 'c0000000-0000-4000-8000-00000000000' + n, timedOutAt: null })
  }
  try {
    for (const n of [1, 2, 3, 4]) request(n)
    f.h.migrateRelay(relay)
    // 2: another process's write is still pending; 3: its event was isolated as a conflict; 4: a reply arrived after migration.
    mkdirSync(join(f.dir, 'pending'), { recursive: true }); mkdirSync(join(f.dir, 'conflicts'), { recursive: true })
    writeFileSync(join(f.dir, 'pending', 'f'.repeat(64) + '.json'), JSON.stringify({ id: 'f'.repeat(64), snapshot: { requestId: id(2) } }))
    writeFileSync(join(f.dir, 'conflicts', 'e'.repeat(64) + '.json'), JSON.stringify({ id: 'e'.repeat(64), snapshot: { requestId: id(3) } }))
    put('replies', 'msg_4.json', [{ id: 'reply_4', requestId: id(4), phase: 'completed', at: old.toISOString() }, { id: 'reply_4b', requestId: id(4), phase: 'completed', at: old.toISOString() }])
    // 5: relay files that cannot be tied to a dispatch identity are never migrated, so never cleaned.
    put('results', id(5) + '.json', { requestId: id(5), state: 'accepted', messageId: 'msg_5', at: old.toISOString() })
    const covered = f.h.coverage(relay)
    assert.deepEqual([...covered].sort(), [id(1)])
    const removed = cleanupRelay(relay, now, 7, covered)
    assert.equal(removed.results, 1); assert.equal(removed.reports, 1); assert.equal(removed.kept > 0, true)
    for (const n of [2, 3, 4, 5]) assert.equal(existsSync(join(relay, 'results', id(n) + '.json')), true, 'kept ' + n)
    for (const n of [2, 3, 4]) assert.equal(existsSync(join(relay, 'reports', id(n) + '.json')), true, 'report kept ' + n)
    assert.equal(existsSync(join(relay, 'replies', 'msg_4.json')), true)
    assert.equal(existsSync(join(relay, 'results', id(1) + '.json')), false)
    // An unreadable pending event could belong to any request: nothing counts as covered.
    writeFileSync(join(f.dir, 'pending', '0'.repeat(64) + '.json'), '{broken')
    assert.equal(f.h.coverage(relay).size, 0)
    // The history still has request 1 after its relay files are gone.
    assert.equal(f.h.query({ requestId: id(1) })[0].issueTotal, 2)
  } finally { f.close() }
})

test('history locks: a writer or reaper that died (empty, dead, stale or hard-link reap.lock) never blocks writes forever', () => {
  const f = fixture()
  const ago = (file: string, ms: number) => { const t = new Date(Date.now() - ms); utimesSync(file, t, t) }
  try {
    f.h.ingest(entry(1))
    const lock = join(f.dir, 'writer.lock'), reap = join(f.dir, 'reap.lock')
    // Died after creating the lock but before writing its PID.
    writeFileSync(lock, ''); f.h.ingest(entry(2))
    assert.equal(f.h.diagnostics().pending, 1) // a fresh empty lock may still be a live creator
    ago(lock, 20000); assert.equal(f.h.retry(), true); assert.equal(f.h.diagnostics().pending, 0)
    // A dead writer together with a reaper that died mid-election.
    writeFileSync(lock, '99999999'); writeFileSync(reap, '99999998:x')
    f.h.ingest(entry(3)); assert.equal(f.h.diagnostics().pending, 1)
    ago(reap, 60000); assert.equal(f.h.retry(), true); assert.equal(f.h.diagnostics().pending, 0)
    assert.equal(existsSync(reap), false)
    // A phase-1 reap.lock (hard link to a dead writer's lock, old mtime) is reclaimed too.
    writeFileSync(lock, '99999997'); ago(lock, 600000); linkSync(lock, reap)
    f.h.ingest(entry(4)); assert.equal(f.h.diagnostics().pending, 0)
    // A lock held far longer than any write (hung process or reused PID) is stale even when the PID answers.
    writeFileSync(lock, String(process.ppid || 4)); ago(lock, 10 * 60000)
    f.h.ingest(entry(5)); assert.equal(f.h.diagnostics().pending, 0)
    assert.equal(f.h.query({ prUrl: URL }).length, 5)
    assert.equal(readdirSync(f.dir).some(n => n.endsWith('.stale')), false)
  } finally { f.close() }
})

test('stage 3 digest: one PR and one Bot, issues sorted by severity, unknown never 0, inconsistent pass is not a pass', () => {
  const f = fixture()
  try {
    const issues = [{ severity: 'low', title: '低1' }, { severity: 'critical', title: '嚴重1' }, { severity: 'medium', title: '中1' }, { severity: 'critical', title: '嚴重2' }, { severity: 'high', title: '高1' }]
    f.h.ingest(entry(1, { replies: [reply(1, 'completed', 5, { schemaVersion: 2 })], reports: [report(1, 5, 'completed', { review: review({ issues }) })] }))
    f.h.ingest(entry(2, { botId: OTHER_BOT, replies: [reply(2, 'completed', 6, { schemaVersion: 2 })], reports: [report(2, 6, 'completed', { review: review({ conclusion: 'passed', issues: [] }) })] }))
    f.h.ingest(entry(3, { replies: [reply(3, 'reviewing', 7)] }))
    const all = f.h.query({ prUrl: URL })
    const d = reviewDigest(all, { sourceSha: A, targetSha: B }, { botId: BOT, prUrl: URL, requestId: id(3) })
    // The tracked request is the current task; the last valid result is an earlier request of the same Bot.
    assert.equal(d.current?.requestId, id(3)); assert.equal(d.current?.botState, 'reviewing'); assert.equal(d.current?.conclusion, null)
    assert.equal(d.lastValid?.requestId, id(1)); assert.equal(d.reviewCount, 1)
    assert.deepEqual(d.lastValid?.issues?.map((i: any) => i.title), ['嚴重1', '嚴重2', '高1', '中1', '低1'])
    assert.deepEqual(d.lastValid?.counts, { critical: 2, high: 1, medium: 1, low: 1 }); assert.equal(d.lastValid?.total, 5)
    assert.equal(d.lastValid?.versionState, 'current'); assert.equal(d.lastValid?.reviewedTargetSha, B)
    // Another Bot's pass is never part of this Bot's digest, and vice versa.
    const other = reviewDigest(all, { sourceSha: A, targetSha: B }, { botId: OTHER_BOT, prUrl: URL })
    assert.equal(other.current?.requestId, id(2)); assert.equal(other.lastValid?.conclusion, 'passed'); assert.deepEqual(other.lastValid?.counts, { critical: 0, high: 0, medium: 0, low: 0 })
    // Another PR's URL or an unknown request gives nothing of this PR.
    assert.equal(reviewDigest(all, {}, { botId: BOT, prUrl: URL + '0' }).current, null)
    assert.equal(reviewDigest(all, {}, { botId: BOT, prUrl: URL, requestId: id(77) }).current, null)
    // Target moved since the review: outdated.
    assert.equal(reviewDigest(all, { sourceSha: A, targetSha: D }, { botId: BOT, prUrl: URL }).lastValid?.versionState, 'outdated')
    // A pass that lists issues breaks the review rules: "inconsistent", never a pass and never valid.
    const bad = reviewView({ botState: 'completed', verdict: 'passed', resultSchemaVersion: 2, issues: [{ severity: 'low', title: 'x' }] }, {})
    assert.equal(bad?.conclusion, 'inconsistent'); assert.equal(bad?.total, 1)
    // Legacy text counts: levels the Bot did not list stay null; no total without all four or an explicit total.
    const legacy = reviewView({ botState: 'completed', verdict: 'changes', resultSchemaVersion: 1, legacyCounts: { critical: 1 } }, { sourceSha: A, targetSha: B })
    assert.deepEqual(legacy?.counts, { critical: 1, high: null, medium: null, low: null }); assert.equal(legacy?.total, null); assert.equal(legacy?.versionState, 'unknown')
    const legacyPass = reviewView({ botState: 'completed', verdict: 'passed', resultSchemaVersion: 1, legacyCounts: null }, {})
    assert.equal(legacyPass?.counts, null); assert.equal(legacyPass?.total, null); assert.equal(legacyPass?.structured, false)
  } finally { f.close() }
})

test('stage 3 stamp: unchanged history keeps its marker; a new result changes it; a PR without records is "none"', () => {
  const f = fixture()
  try {
    f.h.ingest(entry(1))
    f.h.query({ prUrl: URL })
    const first = f.h.stamp({ prUrl: URL })
    assert.equal(typeof first, 'string'); assert.equal(f.h.stamp({ prUrl: URL }), first)
    assert.equal(f.h.stamp({ prUrl: URL + '0' }), 'none')
    f.h.ingest(entry(1, { updatedAt: time(9), replies: [reply(1, 'completed', 9, { schemaVersion: 2 })], reports: [report(1, 9, 'completed', { review: review() })] }))
    assert.notEqual(f.h.stamp({ prUrl: URL }), first)
  } finally { f.close() }
})

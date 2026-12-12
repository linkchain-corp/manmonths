// v0.7.2 acceptance fixes: send de-duplication, full SHA version checks, shared protocol validation, dispatch limits.
// Fictitious data only (fake Orca, example.com URLs, invented PR numbers).
import { assert, test } from 'orca/testing'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { TASKS_KEY, shaVerdict, sha256, type CliTask } from '../src/review-tasks'
import { findDelegation, findResult, briefState, reviewBrief, taskMark, homeMark } from '../src/review-protocol'
import { isCompletedReview, versionState } from '../src/review-history'
import { fakeOrca, finalLine, reveal, BOT_A } from './fake-orca'
import { sleep, harness, reviewChats, userMessages } from './task-harness'

const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40), D = 'd'.repeat(40)
const homeTask = (h: ReturnType<typeof harness>, n = 42) => h.task(n, { mode: 'home', snapshot: { botId: BOT_A, botName: 'PR 審核', agent: 'claude', model: '', effort: '', mode: 'home', rev: 1, routeSource: 'global' } })
const reviewOf = (source: string | null, target: string | null) => ({ review: { conclusion: 'passed', sourceSha: source, targetSha: target, reviewedAt: null, issues: [], limitations: [] } })
const stored = (h: ReturnType<typeof harness>, id: string) => (h.store.get(TASKS_KEY) as any)?.[id] as CliTask | undefined

// ---- 1. Send de-duplication ------------------------------------------------------------------------------------

test('send: an explicit refusal (effectsApplied:false) is retried, bounded; every attempt is in storage before the call', async () => {
  const h = harness()
  try {
    h.orca.faults.sendRefused = 2
    const seen: number[] = []
    const send = h.orca.cli.send
    ;(h.orca.cli as any).send = async (...a: any[]) => { seen.push(stored(h, t.requestId)!.attempts.send); return (send as any)(...a) }
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t.requestId, 42)), 5)
    const t = h.task()
    await h.engine.enqueue(t)
    const end = await h.until(t.requestId, x => x.task === 'completed')
    assert.deepEqual(seen, [1, 2, 3]) // attempt n was durable before call n
    assert.deepEqual(end.sends!.map(s => s.outcome), ['refused', 'refused', 'accepted'])
    assert.equal(userMessages(reviewChats(h)[0]), 1)
  } finally { h.done() }
  // Refused every time: stops at the limit; a refusal no retry can fix stops at once. Nothing was ever delivered.
  const h2 = harness()
  try {
    h2.orca.faults.sendRefused = 9
    const t = h2.task(); await h2.engine.enqueue(t)
    const end = await h2.until(t.requestId, x => x.task === 'failed')
    assert.equal(end.taskCode, 'send_refused'); assert.equal(end.state, 'failed'); assert.equal(h2.orca.count('send'), 3)
    h2.orca.faults.sendRefused = 1; h2.orca.faults.sendRefusedCode = 'invalid_argument'
    const t2 = h2.task(43); await h2.engine.enqueue(t2)
    assert.equal((await h2.until(t2.requestId, x => x.task === 'failed')).taskCode, 'send_refused')
    assert.equal(h2.orca.count('send'), 4)
  } finally { h2.done() }
})

test('send: delayed display — the brief shows only on a later read; found, never resent', async () => {
  const h = harness()
  try {
    h.orca.faults.sendLost = 1; h.orca.faults.sendHiddenReads = 3
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t.requestId, 42)), 30)
    const t = h.task()
    await h.engine.enqueue(t)
    const end = await h.until(t.requestId, x => x.task === 'completed')
    assert.equal(h.orca.count('send'), 1); assert.equal(userMessages(reviewChats(h)[0]), 1)
    assert.equal(end.sendConfirmedBy, 'chat'); assert.equal(end.attempts.sendChecks, 3)
  } finally { h.done() }
})

test('send: answer lost and the brief does not show — send_unknown is watched; when it shows later, tracking resumes (one send)', async () => {
  const h = harness()
  try {
    h.orca.faults.sendLost = 1; h.orca.faults.sendHiddenReads = -1
    const t = h.task()
    await h.engine.enqueue(t)
    const att = await h.until(t.requestId, x => x.task === 'needs_attention')
    assert.equal(att.taskCode, 'send_unknown'); assert.equal(att.watch, true); assert.equal(att.state, 'unknown')
    const chat = reviewChats(h)[0]
    reveal(chat); chat.entries.push({ kind: 'message', role: 'assistant', text: finalLine(t.requestId, 42) }); chat.state = 'done'
    await h.engine.run(t.requestId)
    await h.until(t.requestId, x => x.task === 'completed')
    assert.equal(h.orca.count('send'), 1); assert.equal(userMessages(chat), 1)
  } finally { h.done() }
})

test('send: CLI state out of sync (read without state, show failing, empty chat) never proves "not sent"', async () => {
  const h = harness()
  try {
    h.orca.faults.sendLostBefore = 1; h.orca.faults.readNoState = true; h.orca.faults.showThrow = 50
    const t = h.task()
    await h.engine.enqueue(t)
    const end = await h.until(t.requestId, x => x.task === 'needs_attention' || x.task === 'failed')
    // show failing during the ownership check only delays it (bounded); the send is never repeated.
    assert.equal(end.task === 'needs_attention' && ['send_unknown', 'chat_owner_mismatch'].includes(end.taskCode!), true)
    assert.equal(h.orca.count('send') <= 1, true)
    assert.equal(userMessages(reviewChats(h)[0]), 0)
  } finally { h.done() }
  const h2 = harness()
  try {
    // Ownership verified, then show fails throughout and reads show an idle empty chat: still send_unknown.
    h2.orca.faults.sendLostBefore = 1
    const t = h2.task(); await h2.engine.enqueue(t)
    await h2.until(t.requestId, x => x.task === 'sending' && x.attempts.send === 1)
    h2.orca.faults.showThrow = 50; h2.orca.faults.readNoState = true
    const end = await h2.until(t.requestId, x => x.task === 'needs_attention')
    assert.equal(end.taskCode, 'send_unknown'); assert.equal(h2.orca.count('send'), 1)
  } finally { h2.done() }
})

test('send: the worker stops during a retry send — the attempt count survives the restart; no further send', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tfspr-acc-send-'))
  const store = new Map<string, unknown>(), orca = fakeOrca()
  try {
    orca.faults.sendRefused = 1
    let calls = 0
    const send = orca.cli.send
    ;(orca.cli as any).send = async (...a: any[]) => { calls++; if (calls === 2) return new Promise(() => {}); return (send as any)(...a) } // call 2 never answers
    const a = harness({ storage: store, orca, dir })
    const t = a.task()
    await a.engine.enqueue(t)
    const mid = await a.until(t.requestId, x => x.attempts.send === 2 && x.sends?.[1]?.outcome === 'pending')
    assert.equal(mid.sends![0].outcome, 'refused')
    a.engine.stop()
    const b = harness({ storage: store, orca, dir })
    assert.equal(await b.engine.resume(), 1)
    const end = await b.until(t.requestId, x => x.task === 'needs_attention')
    assert.equal(end.taskCode, 'send_unknown')
    assert.equal(end.attempts.send, 2) // never reset by the restart
    assert.equal(calls, 2)
    // The person saw the brief in the chat: tracked by reading, never resent.
    reviewChats(b)[0].entries.push({ kind: 'message', role: 'user', text: reviewBrief({ ...t, sha: A, targetSha: B } as any) }, { kind: 'message', role: 'assistant', text: finalLine(t.requestId, 42) })
    assert.equal((await b.engine.confirmSend(t.requestId, 'sent')).ok, true)
    const done = await b.until(t.requestId, x => x.task === 'completed')
    assert.equal(done.sendConfirmedBy, 'user'); assert.equal(calls, 2)
    b.engine.stop()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('send: worker stopped right after a delivered send (answer never stored) — the mark is found after the restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tfspr-acc-send2-'))
  const store = new Map<string, unknown>(), orca = fakeOrca()
  try {
    let calls = 0
    const send = orca.cli.send
    ;(orca.cli as any).send = async (...a: any[]) => { calls++; await (send as any)(...a); return new Promise(() => {}) } // delivered; the worker dies before the answer
    const a = harness({ storage: store, orca, dir })
    const t = a.task()
    await a.engine.enqueue(t)
    await a.until(t.requestId, x => x.sends?.[0]?.outcome === 'pending')
    await sleep(20)
    a.engine.stop()
    const b = harness({ storage: store, orca, dir })
    await b.engine.resume()
    const chat = reviewChats(b)[0]
    setTimeout(() => { chat.entries.push({ kind: 'message', role: 'assistant', text: finalLine(t.requestId, 42) }); chat.state = 'done' }, 20)
    await b.until(t.requestId, x => x.task === 'completed')
    assert.equal(calls, 1); assert.equal(userMessages(chat), 1)
    b.engine.stop()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ---- 2. SHA: one version is one Source/Target pair ---------------------------------------------------------------

test('SHA verdict: sent pair, TFS current pair, mixes, null SHA, older TFS without Target, TFS failure', () => {
  const sent = { sha: A, targetSha: B }
  assert.deepEqual(shaVerdict({ sourceSha: A, targetSha: B }, sent), { ok: true, check: 'sent' })
  assert.deepEqual(shaVerdict({ sourceSha: C, targetSha: D }, sent), { ok: 'tfs' })
  assert.deepEqual(shaVerdict({ sourceSha: C, targetSha: D }, sent, { sourceSha: C, targetSha: D }), { ok: true, check: 'current' })
  // Source moved only: the current pair shares the sent Target, and is accepted as the current version.
  assert.deepEqual(shaVerdict({ sourceSha: C, targetSha: B }, sent, { sourceSha: C, targetSha: B }), { ok: true, check: 'current' })
  // Mixed: sent Source with current Target (and the reverse) is no version that existed together.
  const m1 = shaVerdict({ sourceSha: A, targetSha: D }, sent, { sourceSha: C, targetSha: D }) as any
  assert.equal(m1.ok, false); assert.equal(m1.code, 'sha_mismatch'); assert.equal(m1.detail.includes('混合'), true)
  const m2 = shaVerdict({ sourceSha: C, targetSha: B }, sent, { sourceSha: C, targetSha: D }) as any
  assert.equal(m2.code, 'sha_mismatch')
  // TFS unreadable: unverified, never passed.
  assert.equal((shaVerdict({ sourceSha: C, targetSha: D }, sent, null) as any).code, 'sha_unverified')
  // Missing SHA: saved unverified; a known half that contradicts both versions is a mismatch.
  assert.deepEqual(shaVerdict({ sourceSha: null, targetSha: null }, sent), { ok: true, check: 'missing' })
  assert.deepEqual(shaVerdict({ sourceSha: A, targetSha: null }, sent), { ok: true, check: 'missing' })
  assert.deepEqual(shaVerdict({ sourceSha: C, targetSha: null }, sent), { ok: 'tfs' })
  assert.equal((shaVerdict({ sourceSha: C, targetSha: null }, sent, { sourceSha: D, targetSha: B }) as any).code, 'sha_mismatch')
  // Older TFS: no Target SHA when sent (and none now): the Source alone identifies the version. v0.7.3: TFS is asked
  // first (a Target it gives now is never ignored; see skill-v073.test.ts for the cases where it does).
  assert.deepEqual(shaVerdict({ sourceSha: A, targetSha: null }, { sha: A, targetSha: '' }), { ok: 'tfs' })
  assert.deepEqual(shaVerdict({ sourceSha: A, targetSha: null }, { sha: A, targetSha: '' }, { sourceSha: A, targetSha: '' }), { ok: true, check: 'source_only' })
  assert.deepEqual(shaVerdict({ sourceSha: A, targetSha: D }, { sha: A }, { sourceSha: A, targetSha: '' }), { ok: true, check: 'source_only' })
  assert.deepEqual(shaVerdict({ sourceSha: C, targetSha: null }, { sha: A }, { sourceSha: C, targetSha: '' }), { ok: true, check: 'source_only' })
})

test('SHA in the engine: null SHA saved as unverified (never the current version); mixed pair not saved; TFS failure watched then saved', async () => {
  const h = harness()
  try {
    // Null Source/Target: saved, marked missing; the history never takes it for a reviewed version.
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t1.requestId, 42, reviewOf(null, null))), 5)
    const t1 = h.task(42); await h.engine.enqueue(t1)
    const e1 = await h.until(t1.requestId, x => x.task === 'completed')
    assert.equal(e1.shaCheck, 'missing')
    const r1 = h.record(t1.requestId)
    assert.equal(r1.shaCheck, 'missing'); assert.equal(isCompletedReview(r1), false)
    assert.equal(versionState(r1, { sourceSha: A, targetSha: B }), 'unknown')
    // Mixed: sent Source + the PR's current Target.
    h.ctl.version = { sourceSha: C, targetSha: D }
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t2.requestId, 43, reviewOf(A, D))), 5)
    const t2 = h.task(43); await h.engine.enqueue(t2)
    const e2 = await h.until(t2.requestId, x => x.task === 'needs_attention')
    assert.equal(e2.taskCode, 'sha_mismatch'); assert.equal(e2.taskNote!.includes('混合'), true)
    assert.equal(h.record(t2.requestId).botState, 'unknown')
    // TFS cannot be read: sha_unverified (not saved, watched); once TFS answers, the current pair is saved.
    h.ctl.versionFail = 99
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t3.requestId, 44, reviewOf(C, D))), 5)
    const t3 = h.task(44); await h.engine.enqueue(t3)
    const e3 = await h.until(t3.requestId, x => x.task === 'needs_attention')
    assert.equal(e3.taskCode, 'sha_unverified'); assert.equal(e3.watch, true); assert.equal(e3.attempts.sha, 4)
    assert.equal(h.record(t3.requestId).botState, 'unknown')
    h.ctl.versionFail = 0
    await h.engine.run(t3.requestId)
    const d3 = await h.until(t3.requestId, x => x.task === 'completed')
    assert.equal(d3.shaCheck, 'current')
    const r3 = h.record(t3.requestId)
    assert.equal(isCompletedReview(r3), true); assert.equal(versionState(r3, { sourceSha: C, targetSha: D }), 'current')
  } finally { h.done() }
})

test('SHA in the engine: PR updated during the review; older TFS without Target SHA stays compatible', async () => {
  const h = harness()
  try {
    // Sent V1 (A,B); the Bot reviewed V1 while the PR moved on: the sent pair passes, the record is then outdated.
    h.ctl.version = { sourceSha: C, targetSha: D }
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t1.requestId, 42, reviewOf(A, B))), 5)
    const t1 = h.task(42); await h.engine.enqueue(t1)
    assert.equal((await h.until(t1.requestId, x => x.task === 'completed')).shaCheck, 'sent')
    assert.equal(versionState(h.record(t1.requestId), { sourceSha: C, targetSha: D }), 'outdated')
    // The Bot reviewed an intermediate V2 (C,B) and the PR is at V3 (C,D) by now: neither sent nor current → not saved.
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t2.requestId, 43, reviewOf(C, B))), 5)
    const t2 = h.task(43); await h.engine.enqueue(t2)
    assert.equal((await h.until(t2.requestId, x => x.task === 'needs_attention')).taskCode, 'sha_mismatch')
    // Older TFS: no Target SHA at send, none now.
    h.ctl.version = { sourceSha: C, targetSha: '' }
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t3.requestId, 44, reviewOf(C, null))), 5)
    const t3 = h.task(44, { targetSha: undefined }); await h.engine.enqueue(t3)
    assert.equal((await h.until(t3.requestId, x => x.task === 'completed')).shaCheck, 'source_only')
  } finally { h.done() }
})

// ---- 3. Shared protocol validation -------------------------------------------------------------------------------

test('protocol: [TFSPR-DELEGATED] needs schemaVersion 2, this request ID, two distinct UUIDs; quotes, briefs, conflicts and older lines never count', () => {
  const id = randomUUID(), child = randomUUID(), req = randomUUID()
  const D = (v: any) => '[TFSPR-DELEGATED] ' + JSON.stringify(v)
  const brief = { kind: 'message', role: 'user', text: homeMark(id) + ' 交辦\n回覆格式：' + D({ schemaVersion: 2, requestId: id, childSessionId: '<sessionId>', childRequestId: '<requestId>' }) }
  const say = (text: string) => ({ kind: 'message', role: 'assistant', text })
  const ok = { schemaVersion: 2, requestId: id, childSessionId: child, childRequestId: req }
  assert.deepEqual(findDelegation([brief, say(D(ok))], id).found, { childSessionId: child, childRequestId: req })
  assert.equal(findDelegation([brief], id).found, null)
  assert.equal(findDelegation([brief, say(D({ ...ok, schemaVersion: undefined }))], id).invalid, 'delegation_schema_missing')
  assert.equal(findDelegation([brief, say(D({ ...ok, schemaVersion: 3 }))], id).invalid, 'delegation_schema_unsupported')
  assert.equal(findDelegation([brief, say(D({ ...ok, childSessionId: 'abc' }))], id).invalid, 'delegation_child_chat_invalid')
  assert.equal(findDelegation([brief, say(D({ ...ok, childRequestId: 'abc' }))], id).invalid, 'delegation_child_request_invalid')
  assert.equal(findDelegation([brief, say(D({ ...ok, childRequestId: child }))], id).invalid, 'delegation_ids_identical')
  assert.equal(findDelegation([brief, say(D(ok)), say(D({ ...ok, childSessionId: randomUUID() }))], id).invalid, 'delegation_conflict')
  assert.equal(findDelegation([brief, say('> ' + D(ok))], id).found, null) // quoted
  // v0.8.0: a sentence for the person first (Orca's notification shows it), the report as the last line.
  assert.deepEqual(findDelegation([brief, say('已建立 PR #42 的審核 chat，交給「資安長」審核中。\n' + D(ok) + '\n')], id).found, { childSessionId: child, childRequestId: req })
  assert.equal(findDelegation([brief, say('交辦結果如下：\n' + D(ok) + '\n之後還有文字')], id).found, null) // neither first nor last line
  assert.equal(findDelegation([brief, say('交辦結果如下：\n```\n' + D(ok) + '\n```')], id).found, null) // in a code block
  assert.equal(findDelegation([brief, say('交辦結果如下：\n> ' + D(ok))], id).found, null) // quoted last line
  const other = findDelegation([brief, say(D({ ...ok, requestId: randomUUID() }))], id)
  assert.equal(other.found, null); assert.equal(other.foreign, 1)
  assert.equal(findDelegation([say(D(ok)), brief], id).found, null) // a report older than this task's brief
  assert.equal(findDelegation([brief, say(D(ok)), say(D(ok))], id).found!.childSessionId, child) // the same report twice is one
  assert.equal(findDelegation([brief, say(D({ schemaVersion: 2, requestId: id, error: 'launch_failed' }))], id).error, 'launch_failed')
})

test('protocol: every status of this request must carry schemaVersion 2, this PR and this round — needs_confirmation too', () => {
  const id = randomUUID(), sayAt = (text: string) => ({ kind: 'message', role: 'assistant', text })
  const brief = { kind: 'message', role: 'user', text: taskMark(id) + ' 審核請求' }
  const S = (v: any) => '[TFSPR-STATUS] ' + JSON.stringify({ schemaVersion: 2, requestId: id, prId: 42, round: 'review', ...v }) + '\n說明'
  const T = { requestId: id, prId: 42, round: 'review' }
  assert.equal(findResult([brief, sayAt(S({ phase: 'needs_confirmation' }))], T, sha256).confirm, true)
  assert.equal(findResult([brief, sayAt(S({ phase: 'needs_confirmation', schemaVersion: undefined }))], T, sha256).invalid, 'schema_missing')
  assert.equal(findResult([brief, sayAt(S({ phase: 'needs_confirmation', round: 'rereview' }))], T, sha256).invalid, 'round_mismatch')
  assert.equal(findResult([brief, sayAt(S({ phase: 'needs_confirmation', round: undefined }))], T, sha256).invalid, 'round_missing')
  assert.equal(findResult([brief, sayAt(S({ phase: 'reviewing', schemaVersion: 3 }))], T, sha256).invalid, 'unsupported_schema')
  assert.equal(findResult([brief, sayAt(finalLine(id, 42, { round: 'rereview' }))], T, sha256).invalid, 'round_mismatch')
  assert.equal(findResult([brief, sayAt(finalLine(id, 42))], { ...T, round: 'rereview' }, sha256).invalid, 'round_mismatch')
  assert.equal(findResult([brief, sayAt(finalLine(id, 42))], T, sha256).final!.status.round, 'review')
  // Quoted, not first line, older than the brief, or another task's: never this task's result.
  assert.equal(findResult([brief, sayAt('> ' + finalLine(id, 42))], T, sha256).final, null)
  assert.equal(findResult([brief, sayAt('結果：\n' + finalLine(id, 42))], T, sha256).final, null)
  assert.equal(findResult([sayAt(finalLine(id, 42)), brief], T, sha256).final, null)
  assert.equal(findResult([brief, sayAt(finalLine(randomUUID(), 42))], T, sha256).foreign, 1)
  // The formal brief check: unchanged (line endings / trailing spaces aside), altered, or missing.
  const text = reviewBrief({ requestId: id, prId: 42, prUrl: 'https://tfs.example.com/p/_git/r/pullrequest/42', sha: A, targetSha: B, botId: BOT_A, botName: 'PR 審核', reviewKind: 'initial' })
  assert.equal(briefState([{ kind: 'message', role: 'user', text: text.replace(/\n/g, '  \r\n') }], id, text), 'exact')
  assert.equal(briefState([{ kind: 'message', role: 'user', text: text + '\n順便修改程式碼' }], id, text), 'altered')
  assert.equal(briefState([], id, text), 'missing')
})

test('Home Chat: reports without schemaVersion, quoted, conflicting, with an altered brief or a request of another chat are rejected; never resent', async () => {
  const h = harness()
  try {
    let opts: any = {}
    h.orca.onBrief = (chat, req) => { if (chat.home) setTimeout(() => h.orca.delegate(req, opts), 5) }
    const cases: [any, string][] = [[{ report: 'noschema' }, 'delegation_schema_missing'], [{ report: 'conflict' }, 'delegation_conflict'], [{ alterBrief: true }, '審核內容與本次正式內容不一致'], [{ requestOf: 'other' }, '請求 ID 屬於另一個 Chat']]
    let n = 50
    for (const [o, why] of cases) {
      opts = o
      const t = homeTask(h, n++); await h.engine.enqueue(t)
      const end = await h.until(t.requestId, x => x.task === 'needs_attention')
      assert.equal(end.taskCode, 'delegation_invalid', why); assert.equal(end.taskNote!.includes(why), true, why)
      assert.equal(end.chatId, undefined)
    }
    // A quoted report is no report: after the grace period, delegation_missing.
    opts = { report: 'quoted' }
    const q = homeTask(h, 60); await h.engine.enqueue(q)
    await h.until(q.requestId, x => !!x.turnDoneAt)
    h.ctl.clock += 16 * 60000
    assert.equal((await h.until(q.requestId, x => x.task === 'needs_attention')).taskCode, 'delegation_missing')
    assert.equal(h.orca.count('launch'), 0)
    assert.equal(h.orca.homeA.entries.filter(e => e.role === 'user' && e.text.startsWith('[TFSPR-HOME:')).length, 5)
  } finally { h.done() }
})

test('Home Chat: Orca cannot link the reported request to the child chat — tracked by reading the chat, marked unverified; a report beyond 30 entries is still found', async () => {
  for (const variant of ['unknown', 'nosession'] as const) {
    const h = harness()
    try {
      let child: any
      if (variant === 'nosession') h.orca.faults.waitNoSession = true
      h.orca.onBrief = (chat, req) => { if (chat.home) setTimeout(async () => { child = await h.orca.delegate(req, { requestOf: variant === 'unknown' ? 'unknown' : 'own', filler: 40 }) }, 5) }
      const t = homeTask(h); await h.engine.enqueue(t)
      const mid = await h.until(t.requestId, x => ['delegated', 'reviewing', 'awaiting_result'].includes(x.task))
      assert.equal(mid.delegationCheck, 'request_unlinked', variant)
      assert.equal(mid.orcaRequestId, undefined); assert.equal(mid.delegatedRequestId, child.childReq.id)
      assert.equal(h.orca.calls.some(c => c.cmd === 'read' && c.args.sessionId === h.orca.homeA.id && c.args.limit === 100), true) // widened past 30
      h.orca.answer(child.childReq, finalLine(t.requestId, 42))
      await h.until(t.requestId, x => x.task === 'completed')
      assert.equal(h.record(t.requestId).delegationCheck, 'request_unlinked')
    } finally { h.done() }
  }
  // Linked by Orca: the child request ID is used for waiting.
  const h = harness()
  try {
    let child: any
    h.orca.onBrief = (chat, req) => { if (chat.home) setTimeout(async () => { child = await h.orca.delegate(req) }, 5) }
    const t = homeTask(h); await h.engine.enqueue(t)
    const mid = await h.until(t.requestId, x => x.task === 'delegated' || x.task === 'reviewing')
    assert.equal(mid.delegationCheck, 'linked'); assert.equal(mid.orcaRequestId, child.childReq.id)
    h.orca.answer(child.childReq, finalLine(t.requestId, 42))
    await h.until(t.requestId, x => x.task === 'completed')
  } finally { h.done() }
})

test('direct: a result beyond the 30 newest entries is read with 100; a wrong round is never saved', async () => {
  const h = harness()
  try {
    h.orca.onBrief = (chat, req) => setTimeout(() => { h.orca.answer(req, finalLine(t.requestId, 42)); for (let i = 0; i < 40; i++) chat.entries.push({ kind: 'tool', role: '', text: '' }) }, 5)
    const t = h.task(); await h.engine.enqueue(t)
    await h.until(t.requestId, x => x.task === 'completed')
    assert.equal(h.orca.calls.some(c => c.cmd === 'read' && c.args.limit === 100), true)
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t2.requestId, 43, { round: 'review' })), 5)
    const t2 = h.task(43, { reviewKind: 'rereview' }); await h.engine.enqueue(t2)
    const bad = await h.until(t2.requestId, x => x.task === 'needs_attention')
    assert.equal(bad.taskCode, 'result_invalid'); assert.equal(bad.taskNote!.includes('round_mismatch'), true)
    assert.equal(h.record(t2.requestId).botState, 'unknown')
  } finally { h.done() }
})

// ---- 4. Dispatch slots, limits and the cancel race ---------------------------------------------------------------

test('dispatch slots cover launch and send, not only the preflight', async () => {
  const h = harness()
  try {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const launch = h.orca.cli.launch
    ;(h.orca.cli as any).launch = async (o: any) => { await gate; return launch(o) }
    h.orca.onBrief = (_c, req) => setTimeout(() => { const id = /\[TFSPR-REQ:([0-9a-f-]{36})\]/.exec(req.text)![1]; h.orca.answer(req, finalLine(id, ts.find(x => x.requestId === id)!.prId)) }, 5)
    const ts = [42, 43, 44].map(n => h.task(n))
    for (const t of ts) await h.engine.enqueue(t)
    await h.until(ts[1].requestId, x => x.task === 'launching')
    await sleep(60)
    assert.equal((await h.get(ts[2].requestId))!.task, 'queued')
    assert.equal((await h.engine.diagnostics()).dispatching, 2)
    release()
    for (const t of ts) await h.until(t.requestId, x => x.task === 'completed')
    const d = await h.engine.diagnostics()
    assert.equal(d.limits.dispatchSlots, 2); assert.deepEqual(d.limits.dispatchStates, ['launching', 'launched', 'sending'])
  } finally { h.done() }
})

test('cancel races the preflight: whichever write lands first wins; a cancelled task is never launched', async () => {
  const h = harness()
  try {
    // The cancel lands while the worker is still in its preflight checks: the worker's launch write is dropped.
    let go!: () => void
    const gate = new Promise<void>(r => { go = r })
    const caps = h.orca.cli.capabilities
    ;(h.orca.cli as any).capabilities = async () => { const c = await caps(); await gate; return c }
    const t = h.task()
    await h.engine.enqueue(t)
    await sleep(20)
    assert.equal((await h.engine.diagnostics()).preflight, 1)
    assert.equal((await h.engine.cancel(t.requestId)).ok, true)
    go()
    await sleep(40)
    const end = (await h.get(t.requestId))!
    assert.equal(end.task, 'failed'); assert.equal(end.taskCode, 'cancelled'); assert.equal(end.operationId, undefined)
    assert.equal(h.orca.count('launch'), 0); assert.equal(h.orca.count('send'), 0)
  } finally { h.done() }
  const h2 = harness()
  try {
    // The worker's launch write lands first; a cancel that read the task while it was still queued is refused.
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const launch = h2.orca.cli.launch
    ;(h2.orca.cli as any).launch = async (o: any) => { await gate; return launch(o) }
    h2.orca.onBrief = (_c, req) => setTimeout(() => h2.orca.answer(req, finalLine(t.requestId, 42)), 5)
    const t = h2.task()
    await h2.engine.enqueue(t)
    const queuedRecords = JSON.parse(JSON.stringify(h2.store.get(TASKS_KEY)))
    await h2.until(t.requestId, x => x.task === 'launching')
    const live = h2.store.get(TASKS_KEY)
    // The cancel's read sees the queued record (synchronously, before the store is put back); its write sees the live one.
    h2.store.set(TASKS_KEY, queuedRecords)
    const pending = h2.engine.cancel(t.requestId)
    h2.store.set(TASKS_KEY, live)
    const r = await pending
    assert.equal(r.ok, false)
    assert.equal((await h2.get(t.requestId))!.task, 'launching')
    release()
    await h2.until(t.requestId, x => x.task === 'completed')
    assert.equal(h2.orca.count('send'), 1)
  } finally { h2.done() }
})

test('persistent CLI errors: tracking turns into 需要確認 (cli_unavailable) instead of staying busy, and recovers; launch retries survive a restart', async () => {
  const h = harness()
  try {
    let req: any
    h.orca.onBrief = (_c, r) => { req = r }
    const t = h.task(); await h.engine.enqueue(t)
    await h.until(t.requestId, x => x.task === 'reviewing')
    h.orca.faults.waitThrow = 1000
    const att = await h.until(t.requestId, x => x.task === 'needs_attention')
    assert.equal(att.taskCode, 'cli_unavailable'); assert.equal(att.watch, true); assert.equal(att.pausedFrom, 'reviewing')
    assert.equal(att.attempts.streak! >= 12, true)
    h.orca.faults.waitThrow = 0
    h.orca.answer(req, finalLine(t.requestId, 42))
    await h.engine.run(t.requestId)
    const end = await h.until(t.requestId, x => x.task === 'completed')
    assert.equal(end.attempts.streak, 0); assert.equal(h.orca.count('send'), 1)
  } finally { h.done() }
  const dir = mkdtempSync(join(tmpdir(), 'tfspr-acc-launch-'))
  const store = new Map<string, unknown>(), orca = fakeOrca()
  try {
    orca.faults.launchLost = 1000
    const a = harness({ storage: store, orca, dir, timing: { errorBaseMs: 30, errorMaxMs: 30 } })
    const t = a.task(); await a.engine.enqueue(t)
    await a.until(t.requestId, x => x.attempts.launch >= 2)
    a.engine.stop(); await sleep(80)
    const b = harness({ storage: store, orca, dir })
    await b.engine.resume()
    const end = await b.until(t.requestId, x => x.task === 'needs_attention')
    assert.equal(end.taskCode, 'launch_unknown')
    assert.equal(orca.count('launch'), 5); assert.equal(end.attempts.launch, 5)
    assert.equal(orca.count('send'), 0)
    b.engine.stop()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

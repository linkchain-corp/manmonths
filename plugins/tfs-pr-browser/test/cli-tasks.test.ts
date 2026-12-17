import { assert, test } from 'orca/testing'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { TASKS_KEY } from '../src/review-tasks'
import { reviewBrief, homeBrief, findResult, findDelegation, taskMark, chatTitle, BRIEF_MAX } from '../src/review-protocol'
import { sha256 } from '../src/review-tasks'
import { fakeOrca, finalLine, BOT_A, BOT_B, HOME_A } from './fake-orca'
import { BASE, sleep, harness, reviewChats, userMessages } from './task-harness'
import { removeTemp } from './temp-dir'

test('direct mode: operation ID persisted before launch, ownership verified, brief sent once, result validated and saved', async () => {
  const h = harness()
  try {
    const launches: any[] = []
    h.orca.onBrief = (chat, req) => setTimeout(() => h.orca.answer(req, finalLine(t.requestId, 42)), 20)
    const t = h.task()
    // The operation ID must already be in storage when launch runs.
    const launch = h.orca.cli.launch
    ;(h.orca.cli as any).launch = async (o: any) => { launches.push({ op: o.operationId, stored: (h.store.get(TASKS_KEY) as any)[t.requestId]?.operationId }); return launch(o) }
    await h.engine.enqueue(t)
    const end = await h.until(t.requestId, x => x.task === 'completed')
    assert.equal(launches.length, 1)
    assert.equal(launches[0].op, launches[0].stored)
    assert.equal(/^\d{13}-[0-9a-f]{32}$/.test(launches[0].op), true)
    const chats = reviewChats(h)
    assert.equal(chats.length, 1)
    assert.equal(chats[0].worktreeId, HOME_A)
    assert.equal(chats[0].botId, BOT_A)
    assert.equal(chats[0].title, chatTitle(42, 'initial', t.requestId))
    assert.equal(userMessages(chats[0]), 1)
    assert.equal(chats[0].entries[0].text.startsWith(taskMark(t.requestId)), true)
    // Plugin request ID and Orca request ID are different identifiers, both kept.
    assert.notEqual(end.orcaRequestId, t.requestId)
    assert.equal(!!h.orca.reqs.get(end.orcaRequestId!), true)
    assert.equal(end.chatId, chats[0].id)
    assert.equal(end.state, 'accepted')
    const rec = h.record(t.requestId)
    assert.equal(rec.botState, 'completed')
    assert.equal(rec.verdict, 'changes')
    assert.equal(rec.issues[0].category, '邏輯')
    assert.equal(rec.comm, 2); assert.equal(rec.dispatchMode, 'direct'); assert.equal(rec.agent, 'claude')
    assert.equal(rec.orcaRequestId, end.orcaRequestId); assert.equal(rec.operationId, end.operationId)
    assert.equal(rec.chatId, chats[0].id)
    // The panel's ledger mirror followed every state on the way.
    const seen = new Set(h.mirrored.filter(m => m.requestId === t.requestId).map(m => m.task))
    for (const s of ['queued', 'launching', 'launched', 'sending', 'sent', 'completed']) assert.equal(seen.has(s as any), true, s)
  } finally { h.done() }
})

test('AI turn done is not a finished review: no final line → awaiting result → needs attention after the grace period → a late result completes', async () => {
  const h = harness()
  try {
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, '我在背景跑建置，稍後回報。'), 5)
    const t = h.task()
    await h.engine.enqueue(t)
    await h.until(t.requestId, x => x.task === 'awaiting_result')
    assert.equal(h.record(t.requestId).botState, 'unknown')
    h.ctl.clock += 3 * 3600000 + 1000
    const att = await h.until(t.requestId, x => x.task === 'needs_attention')
    assert.equal(att.taskCode, 'result_missing'); assert.equal(att.watch, true)
    // The Bot finishes in a later turn: the slow watch picks the result up.
    const chat = reviewChats(h)[0]
    chat.entries.push({ kind: 'message', role: 'assistant', text: finalLine(t.requestId, 42) })
    await h.engine.run(t.requestId)
    await h.until(t.requestId, x => x.task === 'completed')
    assert.equal(h.orca.count('send'), 1)
    assert.equal(h.orca.count('launch'), 1)
  } finally { h.done() }
})

test('launch answer lost: retried with the same operation ID, exactly one chat; brief sent once', async () => {
  const h = harness()
  try {
    h.orca.faults.launchLost = 2
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t.requestId, 42)), 5)
    const t = h.task()
    await h.engine.enqueue(t)
    await h.until(t.requestId, x => x.task === 'completed')
    const ops = h.orca.calls.filter(c => c.cmd === 'launch').map(c => c.args.operationId)
    assert.equal(ops.length, 3); assert.equal(new Set(ops).size, 1)
    assert.equal(reviewChats(h).length, 1)
    assert.equal(userMessages(reviewChats(h)[0]), 1)
  } finally { h.done() }
})

test('send answer lost after delivery: the task mark is found in the chat, never sent again; tracked by reading', async () => {
  const h = harness()
  try {
    h.orca.faults.sendLost = 1
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t.requestId, 42)), 30)
    const t = h.task()
    await h.engine.enqueue(t)
    const end = await h.until(t.requestId, x => x.task === 'completed')
    assert.equal(h.orca.count('send'), 1)
    assert.equal(userMessages(reviewChats(h)[0]), 1)
    assert.equal(end.orcaRequestId, undefined) // no Orca request ID could be learned: tracked by reading the chat
    assert.equal(end.sendState, 'sent')
  } finally { h.done() }
})

test('send lost before delivery: an empty, idle chat is not proof — send_unknown, never resent; a person confirms', async () => {
  const h = harness()
  try {
    h.orca.faults.sendLostBefore = 1
    const t = h.task()
    await h.engine.enqueue(t)
    const end = await h.until(t.requestId, x => x.task === 'needs_attention')
    assert.equal(end.taskCode, 'send_unknown'); assert.equal(end.state, 'unknown'); assert.equal(end.watch, true)
    assert.equal(h.orca.count('send'), 1)
    assert.equal(userMessages(reviewChats(h)[0]), 0)
    assert.equal(end.attempts.sendChecks, 4) // bounded reads for the mark, every one counted in storage
    assert.equal(end.sends!.length, 1); assert.equal(end.sends![0].outcome, 'lost')
    // The person looked at the chat: not there → the task ends, nothing delivered, a new request may be made.
    const r = await h.engine.confirmSend(t.requestId, 'not_sent')
    assert.equal(r.ok, true)
    const after = (await h.get(t.requestId))!
    assert.equal(after.task, 'failed'); assert.equal(after.taskCode, 'send_not_delivered'); assert.equal(after.state, 'failed')
    assert.equal(h.orca.count('send'), 1)
  } finally { h.done() }
})

test('a launched chat that does not belong to the Bot gets no brief', async () => {
  const h = harness()
  try {
    h.orca.faults.launchOutsideBot = true
    const t = h.task()
    await h.engine.enqueue(t)
    const end = await h.until(t.requestId, x => x.task === 'needs_attention')
    assert.equal(end.taskCode, 'chat_owner_mismatch')
    assert.equal(h.orca.count('send'), 0)
    assert.equal(end.state, 'failed') // nothing reached any chat
  } finally { h.done() }
})

test('real Orca shows no places for a new chat: the Bot chat list decides; a place in another workspace still rejects', async () => {
  // Live run on Orca 1.4.305 (v0.7.2): `agent show` of a just-launched chat-surface session returns places: [].
  const h = harness()
  try {
    const show = h.orca.cli.show
    ;(h.orca.cli as any).show = async (id: string) => { const r: any = await show(id); return r.ok ? { ok: true, places: [] } : r }
    h.orca.onBrief = (chat, req) => setTimeout(() => h.orca.answer(req, finalLine(t.requestId, 42)), 20)
    const t = h.task()
    await h.engine.enqueue(t)
    const end = await h.until(t.requestId, x => x.task === 'completed')
    assert.equal(h.orca.count('send'), 1)
    assert.equal(h.record(t.requestId).botState, 'completed')
  } finally { h.done() }
  const h2 = harness()
  try {
    ;(h2.orca.cli as any).show = async () => ({ ok: true, places: [{ state: 'idle', worktreeId: 'other-worktree', agent: 'claude', workspace: 'x' }] })
    const t = h2.task()
    await h2.engine.enqueue(t)
    const end = await h2.until(t.requestId, x => x.task === 'needs_attention')
    assert.equal(end.taskCode, 'chat_owner_mismatch')
    assert.equal(h2.orca.count('send'), 0)
  } finally { h2.done() }
})

test('an Orca that does not keep the caller operation ID: launch stops, CLI dispatch is disabled', async () => {
  const h = harness()
  try {
    h.orca.faults.launchOtherOp = true
    const t = h.task()
    await h.engine.enqueue(t)
    const end = await h.until(t.requestId, x => x.task === 'needs_attention')
    assert.equal(end.taskCode, 'operation_unverified')
    assert.equal(h.orca.count('send'), 0)
    assert.equal((await h.orca.cli.capabilities()).ok, false)
    const t2 = h.task(43)
    await h.engine.enqueue(t2)
    assert.equal((await h.until(t2.requestId, x => x.task === 'failed')).taskCode, 'orca_unsupported')
    assert.equal(h.orca.count('launch'), 1)
  } finally { h.done() }
})

test('target changed while queued: needs confirmation, never sent to another Bot', async () => {
  const h = harness()
  try {
    const t = h.task()
    h.ctl.target = { ok: true, snapshot: { ...t.snapshot, botId: BOT_B, botName: 'New bot', agent: 'codex' } }
    await h.engine.enqueue(t)
    const end = await h.until(t.requestId, x => x.task === 'needs_attention')
    assert.equal(end.taskCode, 'target_changed')
    assert.equal(end.taskNote!.includes('派送 Bot'), true)
    assert.equal(h.orca.count('launch'), 0)
    // Mode / Model changes count too; a settings read failure is its own state.
    const t2 = h.task(43); h.ctl.target = { ok: true, snapshot: { ...t2.snapshot, model: 'claude-sonnet-5-5' } }
    await h.engine.enqueue(t2)
    assert.equal((await h.until(t2.requestId, x => x.task === 'needs_attention')).taskNote!.includes('Model'), true)
    const t3 = h.task(44); h.ctl.target = { ok: false, code: 'target_unknown', message: '無法讀取派送設定' }
    await h.engine.enqueue(t3)
    assert.equal((await h.until(t3.requestId, x => x.task === 'needs_attention')).taskCode, 'target_unknown')
    assert.equal(h.orca.count('launch'), 0)
    // Not sent yet: it can be cancelled.
    assert.equal((await h.engine.cancel(t.requestId)).ok, true)
    assert.equal((await h.get(t.requestId))!.task, 'failed')
  } finally { h.done() }
})

test('Bot paused, deleted, renamed or with a duplicate name: refused or followed by ID, never another Bot', async () => {
  const h = harness()
  try {
    h.orca.bots[0].paused = true
    const a = h.task(); await h.engine.enqueue(a)
    assert.equal((await h.until(a.requestId, x => x.task === 'failed')).taskCode, 'bot_paused')
    h.orca.bots[0].paused = false
    h.orca.bots.push({ id: '11111111-1111-4111-8111-111111111111', name: 'pr 審核', agent: 'claude', paused: false })
    const b = h.task(43); await h.engine.enqueue(b)
    assert.equal((await h.until(b.requestId, x => x.task === 'failed')).taskCode, 'bot_ambiguous')
    h.orca.bots.pop()
    const deleted = h.orca.bots.shift()!
    const c = h.task(44); await h.engine.enqueue(c)
    assert.equal((await h.until(c.requestId, x => x.task === 'failed')).taskCode, 'bot_missing')
    assert.equal(h.orca.count('launch'), 0)
    // Renamed (same ID): its Home follows the new name.
    h.orca.bots.unshift({ ...deleted, name: '審核機器人' }); h.orca.homes[0].bot = '審核機器人'
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(d.requestId, 45)), 5)
    const d = h.task(45); await h.engine.enqueue(d)
    const end = await h.until(d.requestId, x => x.task === 'completed')
    assert.equal(end.botName, '審核機器人'); assert.equal(end.botId, BOT_A)
  } finally { h.done() }
})

test('results: user brief, other requests, wrong PR, broken JSON and duplicates never become this task\'s result', async () => {
  const h = harness()
  try {
    let req: any
    h.orca.onBrief = (_c, r) => { req = r }
    const t = h.task()
    await h.engine.enqueue(t)
    await h.until(t.requestId, x => x.task === 'reviewing' || x.task === 'sent')
    const chat = reviewChats(h)[0]
    const other = randomUUID()
    chat.entries.push({ kind: 'message', role: 'assistant', text: finalLine(other, 42) }) // another request
    chat.entries.push({ kind: 'tool', role: '', text: finalLine(t.requestId, 42) }) // tool output
    chat.entries.push({ kind: 'message', role: 'assistant', text: '[TFSPR-STATUS] {"schemaVersion":2,"requestId":"' + t.requestId + '","prId":42,"phase":"completed","review":{' }) // cut JSON
    h.orca.answer(req)
    const bad = await h.until(t.requestId, x => x.task === 'needs_attention')
    assert.equal(bad.taskCode, 'result_invalid')
    assert.equal(h.record(t.requestId).botState, 'unknown')
    chat.entries.push({ kind: 'message', role: 'assistant', text: finalLine(t.requestId, 99) }) // wrong PR
    await h.engine.run(t.requestId)
    assert.equal((await h.get(t.requestId))!.task, 'needs_attention')
    chat.entries.push({ kind: 'message', role: 'assistant', text: finalLine(t.requestId, 42, {}, '第一次結果') })
    // v0.9.0: the same result again (other wording) is a duplicate; a different one is a conflict for a person.
    chat.entries.push({ kind: 'message', role: 'assistant', text: finalLine(t.requestId, 42, {}, '同一結果，換句話說') })
    chat.entries.push({ kind: 'message', role: 'assistant', text: finalLine(t.requestId, 42, { review: { conclusion: 'passed', sourceSha: null, targetSha: null, reviewedAt: null, issues: [], limitations: [] } }, '重複結果') })
    await h.engine.run(t.requestId)
    const end = await h.until(t.requestId, x => x.task === 'needs_attention' && x.taskCode === 'status_conflict')
    assert.equal(end.duplicates, 1); assert.equal(end.foreign, 1)
    assert.equal(end.statusConflict!.items.length, 1); assert.equal(end.statusConflict!.items[0].conclusion, 'passed')
    const rec = h.record(t.requestId)
    assert.equal(rec.verdict, 'changes') // the first valid final, not the later one
    assert.equal(rec.statusConflict.items.length, 1); assert.equal(rec.statusConflict.resolvedAt, null)
    assert.equal(h.real.query({ prUrl: t.prUrl }).length, 1)
    const ok = await h.engine.resolveConflict(t.requestId)
    assert.equal(ok.ok, true)
    assert.equal((await h.get(t.requestId))!.task, 'completed')
    assert.equal(h.record(t.requestId).verdict, 'changes'); assert.ok(h.record(t.requestId).statusConflict.resolvedAt)
  } finally { h.done() }
})

test('reported SHAs: the sent or the current TFS version pass; any other is not saved', async () => {
  const h = harness()
  try {
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t.requestId, 42, { review: { conclusion: 'passed', sourceSha: 'c'.repeat(40), targetSha: 'b'.repeat(40), reviewedAt: null, issues: [], limitations: [] } })), 5)
    const t = h.task()
    h.ctl.version = { sourceSha: 'c'.repeat(40), targetSha: 'b'.repeat(40) }
    await h.engine.enqueue(t)
    await h.until(t.requestId, x => x.task === 'completed')
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t2.requestId, 43, { review: { conclusion: 'passed', sourceSha: 'd'.repeat(40), targetSha: 'b'.repeat(40), reviewedAt: null, issues: [], limitations: [] } })), 5)
    const t2 = h.task(43)
    await h.engine.enqueue(t2)
    const bad = await h.until(t2.requestId, x => x.task === 'needs_attention')
    assert.equal(bad.taskCode, 'sha_mismatch')
    assert.equal(h.record(t2.requestId).botState, 'unknown')
  } finally { h.done() }
})

test('history write failure: the task stays in saving and completes once the history accepts it; one record', async () => {
  const h = harness()
  try {
    h.ctl.historyOn = false
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t.requestId, 42)), 5)
    const t = h.task()
    await h.engine.enqueue(t)
    const saving = await h.until(t.requestId, x => x.task === 'saving' && (x.attempts?.errors ?? 0) >= 2)
    assert.equal(saving.lastError!.code, 'history_unavailable')
    h.ctl.historyOn = true; h.ctl.historyFail = 2
    await h.until(t.requestId, x => x.task === 'completed')
    assert.equal(h.real.query({ prUrl: t.prUrl }).length, 1)
    assert.equal(h.record(t.requestId).botState, 'completed')
  } finally { h.done() }
})

test('worker restart mid-review: the new engine resumes the same chat and Orca request, no new launch or send', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tfspr-cli-restart-'))
  const store = new Map<string, unknown>(), orca = fakeOrca()
  try {
    let req: any
    orca.onBrief = (_c, r) => { req = r }
    const a = harness({ storage: store, orca, dir })
    const t = a.task()
    await a.engine.enqueue(t)
    await a.until(t.requestId, x => x.task === 'reviewing')
    a.engine.stop()
    const before = { launch: orca.count('launch'), send: orca.count('send') }
    orca.answer(req, finalLine(t.requestId, 42))
    const b = harness({ storage: store, orca, dir })
    assert.equal(await b.engine.resume(), 1)
    const end = await b.until(t.requestId, x => x.task === 'completed')
    assert.equal(orca.count('launch'), before.launch); assert.equal(orca.count('send'), before.send)
    assert.equal(end.orcaRequestId, req.id)
    assert.equal(b.mirrored.some(m => m.recovering === true), true) // shown as 恢復追蹤中 meanwhile
    b.engine.stop()
    // Restart between the persisted operation ID and the launch answer: the same ID is replayed, one chat.
    orca.faults.launchLost = 1
    const c = harness({ storage: store, orca, dir })
    const t2 = c.task(43)
    orca.onBrief = null
    await c.engine.enqueue(t2)
    await c.until(t2.requestId, x => (x.attempts?.launch ?? 0) >= 1 && !!x.operationId)
    c.engine.stop()
    const d = harness({ storage: store, orca, dir })
    await d.engine.resume()
    await d.until(t2.requestId, x => x.task === 'sent' || x.task === 'reviewing')
    assert.equal(new Set(orca.calls.filter(x => x.cmd === 'launch' && x.args.operationId).map(x => x.args.operationId)).size, 2) // t and t2 only
    assert.equal(reviewChats({ orca } as any).length, 2)
    d.engine.stop()
  } finally { removeTemp(dir) }
})

test('restart while the brief may have been sent: the chat is checked first, nothing is sent twice', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tfspr-cli-restart2-'))
  const store = new Map<string, unknown>(), orca = fakeOrca()
  try {
    const a = harness({ storage: store, orca, dir })
    const t = a.task()
    // The send reaches the chat but the worker stops before it learns the Orca request ID.
    orca.faults.sendLost = 1
    await a.engine.enqueue(t)
    await a.until(t.requestId, x => x.sendState === 'unknown' || x.task === 'sent')
    a.engine.stop()
    const b = harness({ storage: store, orca, dir })
    orca.onBrief = null
    await b.engine.resume()
    const chat = reviewChats(b)[0]
    setTimeout(() => { chat.entries.push({ kind: 'message', role: 'assistant', text: finalLine(t.requestId, 42) }); chat.state = 'done' }, 20)
    await b.until(t.requestId, x => x.task === 'completed')
    assert.equal(userMessages(chat), 1)
    b.engine.stop()
  } finally { removeTemp(dir) }
})

test('Orca lost the request (wait unproven): a result in the chat still completes; an unanswered brief needs a person', async () => {
  const h = harness()
  try {
    let req: any
    h.orca.onBrief = (_c, r) => { req = r }
    const t = h.task()
    await h.engine.enqueue(t)
    await h.until(t.requestId, x => x.task === 'reviewing')
    req.forgotten = true; reviewChats(h)[0].state = 'done'
    const att = await h.until(t.requestId, x => x.task === 'needs_attention')
    assert.equal(att.taskCode, 'wait_unproven')
    assert.equal(h.orca.count('send'), 1)
    reviewChats(h)[0].entries.push({ kind: 'message', role: 'assistant', text: finalLine(t.requestId, 42) })
    await h.engine.run(t.requestId)
    await h.until(t.requestId, x => x.task === 'completed')
  } finally { h.done() }
})

test('turn failure (e.g. unusable model): failed with the error text, never re-sent', async () => {
  const h = harness()
  try {
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, undefined, 'failure'), 5)
    const t = h.task()
    await h.engine.enqueue(t)
    const end = await h.until(t.requestId, x => x.task === 'failed')
    assert.equal(end.taskCode, 'agent_error')
    assert.equal(end.taskNote!.includes("couldn't use"), true)
    assert.equal(h.orca.count('send'), 1)
  } finally { h.done() }
})

test('model and effort are passed to launch only after the Orca model list confirms them', async () => {
  const h = harness()
  try {
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t.requestId, 42)), 5)
    const t = h.task(42, { snapshot: { botId: BOT_A, botName: 'PR 審核', agent: 'claude', model: 'claude-sonnet-5-5', effort: 'low', mode: 'direct', rev: 2, routeSource: 'global' } })
    await h.engine.enqueue(t)
    await h.until(t.requestId, x => x.task === 'completed')
    const chat = reviewChats(h)[0]
    assert.equal(chat.model, 'claude-sonnet-5-5'); assert.equal(chat.effort, 'low')
    const rec = h.record(t.requestId); assert.equal(rec.model, 'claude-sonnet-5-5'); assert.equal(rec.effort, 'low')
    const bad = h.task(43, { snapshot: { ...t.snapshot, model: 'no-such-model', effort: '' } })
    await h.engine.enqueue(bad)
    assert.equal((await h.until(bad.requestId, x => x.task === 'failed')).taskCode, 'model_unavailable')
    assert.equal(h.orca.count('launch'), 1)
  } finally { h.done() }
})

test('Home Chat mode: delegation report verified, the child chat tracked directly; Home done is not review done', async () => {
  const h = harness()
  try {
    let child: any
    h.orca.onBrief = (chat, req) => { if (chat.home) setTimeout(async () => { child = await h.orca.delegate(req) }, 5) }
    const t = h.task(42, { mode: 'home', snapshot: { botId: BOT_A, botName: 'PR 審核', agent: 'claude', model: '', effort: '', mode: 'home', rev: 1, routeSource: 'global' } })
    await h.engine.enqueue(t)
    const mid = await h.until(t.requestId, x => x.task === 'delegated' || x.task === 'reviewing')
    assert.equal(mid.chatId, child.child.id)
    assert.equal(mid.orcaRequestId, child.childReq.id)
    assert.equal(mid.homeChatId, h.orca.homeA.id)
    assert.notEqual(mid.homeRequestId, mid.orcaRequestId)
    assert.equal(h.orca.count('launch'), 0) // Home Chat launched the child, not the worker
    assert.equal(h.orca.homeA.entries.some(e => e.role === 'user' && e.text.startsWith('[TFSPR-HOME:' + t.requestId + ']')), true)
    // Not finished until the child chat reports.
    await sleep(30)
    assert.notEqual((await h.get(t.requestId))!.task, 'completed')
    h.orca.answer(child.childReq, finalLine(t.requestId, 42))
    await h.until(t.requestId, x => x.task === 'completed')
    const rec = h.record(t.requestId)
    assert.equal(rec.dispatchMode, 'home'); assert.equal(rec.homeChatId, h.orca.homeA.id); assert.equal(rec.chatId, child.child.id)
    assert.equal(existsSync(mid.briefFile!), true)
    assert.equal(readFileSync(mid.briefFile!, 'utf8').includes(taskMark(t.requestId)), true)
  } finally { h.done() }
})

test('Home Chat mode: missing, failed, foreign or unverifiable delegation reports never resend', async () => {
  const h = harness()
  try {
    const mk = (n: number) => h.task(n, { mode: 'home', snapshot: { botId: BOT_A, botName: 'PR 審核', agent: 'claude', model: '', effort: '', mode: 'home', rev: 1, routeSource: 'global' } })
    let report: any = 'none', wt: string | undefined
    h.orca.onBrief = (chat, req) => { if (chat.home) setTimeout(() => h.orca.delegate(req, { report, childWorktree: wt }), 5) }
    const a = mk(42); await h.engine.enqueue(a)
    await h.until(a.requestId, x => !!x.turnDoneAt)
    h.ctl.clock += 16 * 60000
    assert.equal((await h.until(a.requestId, x => x.task === 'needs_attention')).taskCode, 'delegation_missing')
    report = 'error'
    const b = mk(43); await h.engine.enqueue(b)
    assert.equal((await h.until(b.requestId, x => x.task === 'failed')).taskCode, 'delegation_failed')
    report = 'ok'; wt = 'folder:elsewhere'
    const c = mk(44); await h.engine.enqueue(c)
    assert.equal((await h.until(c.requestId, x => x.task === 'needs_attention')).taskCode, 'delegation_invalid')
    assert.equal(h.orca.homeA.entries.filter(e => e.role === 'user' && e.text.startsWith('[TFSPR-HOME:')).length, 3)
  } finally { h.done() }
})

test('Home Chat send whose answer was lost is never repeated (a queued message may not show yet)', async () => {
  const h = harness()
  try {
    h.orca.faults.sendLostBefore = 1
    const t = h.task(42, { mode: 'home', snapshot: { botId: BOT_A, botName: 'PR 審核', agent: 'claude', model: '', effort: '', mode: 'home', rev: 1, routeSource: 'global' } })
    await h.engine.enqueue(t)
    const end = await h.until(t.requestId, x => x.task === 'needs_attention')
    assert.equal(end.taskCode, 'send_unknown'); assert.equal(end.state, 'unknown')
    assert.equal(h.orca.count('send'), 1)
    // 接續追蹤 is refused: it was never confirmed sent (that needs a new request after checking the chat).
    assert.equal((await h.engine.resumeTask(t.requestId)).ok, false)
  } finally { h.done() }
})

test('several PRs of one Bot run independently; 繁體中文, special characters and a large structured result are kept whole', async () => {
  const h = harness()
  try {
    const issues = Array.from({ length: 200 }, (_, i) => ({ severity: ['critical', 'high', 'medium', 'low'][i % 4], category: '分類「' + i + '」', title: '問題 ' + i + '：<&>"\'`$%{} 「」『』 \\n 🔴 ' + 'x'.repeat(200) }))
    const text = '## 審核結果\n繁中說明「」『』<&>"\'`$%{}\n🔴 嚴重\n' + '內容'.repeat(1500)
    const tasks = [42, 43, 44].map(n => h.task(n))
    h.orca.onBrief = (chat, req) => {
      const id = /\[TFSPR-REQ:([0-9a-f-]{36})\]/.exec(req.text)![1], t = tasks.find(x => x.requestId === id)!
      setTimeout(() => h.orca.answer(req, finalLine(id, t.prId, { review: { conclusion: 'changes_required', sourceSha: 'a'.repeat(40), targetSha: 'b'.repeat(40), reviewedAt: '2026-12-12T10:00:00Z', issues, limitations: ['未執行整合測試'] } }, text)), 5 + t.prId % 3)
    }
    await Promise.all(tasks.map(t => h.engine.enqueue(t)))
    for (const t of tasks) await h.until(t.requestId, x => x.task === 'completed', 8000)
    assert.equal(reviewChats(h).length, 3)
    for (const t of tasks) {
      const rec = h.record(t.requestId)
      assert.equal(rec.prId, t.prId)
      assert.equal(rec.issues.length, 200)
      assert.deepEqual(rec.issues.map((i: any) => i.title), issues.map(i => i.title))
      assert.equal(rec.issues[1].category, '分類「1」')
      const chat = reviewChats(h).find(c => c.id === rec.chatId)!
      assert.equal(chat.entries[0].text.includes(t.requestId), true)
      const mirror = [...h.mirrored].reverse().find(m => m.requestId === t.requestId)!
      assert.equal(mirror.replies![0].body, text.slice(0, 4000))
    }
  } finally { h.done() }
})

test('needs confirmation from the Bot keeps watching; 接續追蹤 restarts tracking of the same chat after expiry', async () => {
  const h = harness()
  try {
    let req: any
    h.orca.onBrief = (_c, r) => { req = r; setTimeout(() => h.orca.answer(r, '[TFSPR-STATUS] ' + JSON.stringify({ schemaVersion: 2, requestId: t.requestId, prId: 42, round: 'review', phase: 'needs_confirmation' }) + '\n要重審嗎？'), 5) }
    const t = h.task()
    await h.engine.enqueue(t)
    await h.until(t.requestId, x => x.task === 'needs_confirmation')
    h.ctl.clock += 25 * 3600000
    await h.engine.run(t.requestId)
    const exp = await h.until(t.requestId, x => x.task === 'needs_attention')
    assert.equal(exp.taskCode, 'tracking_expired'); assert.equal(exp.watch, false)
    reviewChats(h)[0].entries.push({ kind: 'message', role: 'assistant', text: finalLine(t.requestId, 42) })
    assert.equal((await h.engine.resumeTask(t.requestId)).ok, true)
    await h.until(t.requestId, x => x.task === 'completed')
    assert.equal(h.orca.count('send'), 1); assert.equal(h.orca.count('launch'), 1)
    assert.equal(req.text.startsWith(taskMark(t.requestId)), true)
  } finally { h.done() }
})

test('data center switching pauses new dispatch; the queued task starts afterwards', async () => {
  const h = harness()
  try {
    h.ctl.paused = '資料儲存位置正在切換'
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t.requestId, 42)), 5)
    const t = h.task()
    await h.engine.enqueue(t)
    await sleep(40)
    assert.equal((await h.get(t.requestId))!.task, 'queued')
    assert.equal(h.orca.count('launch'), 0)
    h.ctl.paused = ''
    await h.engine.run(t.requestId)
    await h.until(t.requestId, x => x.task === 'completed')
  } finally { h.done() }
})

test('protocol: brief, Home brief and result finder', () => {
  const id = randomUUID()
  const b = reviewBrief({ requestId: id, prId: 42, prUrl: BASE + '/p/_git/r/pullrequest/42', sha: 'a'.repeat(40), targetSha: 'b'.repeat(40), botId: BOT_A, botName: 'PR 審核', reviewKind: 'rereview' })
  assert.equal(b.startsWith(taskMark(id)), true)
  for (const needed of ['"prId":42', '"round":"rereview"', '"schemaVersion":2', 'critical', '嚴重', 'category', '不要用背景指令', '複審', 'a'.repeat(40)]) assert.equal(b.includes(needed), true, needed)
  assert.equal(b.includes('orchestration reply'), false)
  assert.equal(b.length < BRIEF_MAX, true)
  const hb = homeBrief({ requestId: id, prId: 42, prUrl: 'u', sha: '', botId: BOT_A, botName: 'PR 審核', reviewKind: 'initial' }, { briefFile: 'C:\\x\\b.md', homeWorktreeId: HOME_A, agent: 'claude' })
  for (const needed of ['[TFSPR-HOME:' + id + ']', '[TFSPR-DELEGATED]', '"schemaVersion":2', HOME_A, '--surface chat', 'SOUL.md', '不自己審核', '--effort 必須搭配 --model']) assert.equal(hb.includes(needed), true, needed)
  // The user brief shows the status format but is never a result; neither is the Home brief.
  const entries = [{ kind: 'message', role: 'user', text: b }, { kind: 'message', role: 'assistant', text: '好的，開始審核。' }]
  assert.equal(findResult(entries, { requestId: id, prId: 42 }, sha256).final, null)
  assert.equal(findDelegation([{ kind: 'message', role: 'user', text: hb }], id).found, null)
  const r = findResult([...entries, { kind: 'message', role: 'assistant', text: finalLine(id, 42) }], { requestId: id, prId: 42 }, sha256)
  assert.equal(r.final!.status.review.issues[0].category, '邏輯')
  assert.equal(r.final!.text, '審核完成。')
  assert.equal(findResult([{ kind: 'message', role: 'assistant', text: finalLine(id, 42).replace('"prId":42,', '') }], { requestId: id, prId: 42 }, sha256).invalid, 'pr_missing')
  assert.equal(chatTitle(42, 'initial', id), 'PR 42 審核 · ' + id)
  assert.equal(chatTitle(42, 'repeat', id), 'PR 42 複審 · ' + id)
})

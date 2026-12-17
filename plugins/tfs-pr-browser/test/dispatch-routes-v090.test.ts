// v0.9.0 follow-up: the four dispatch routes (direct / Home Chat × new / continued chat) and the send-time STATUS
// conflict confirmation. Fictional data only (tfs.example.com), an in-memory Orca (fake-orca.ts) and SQLite files in
// temporary folders. Nothing reaches TFS or a real Orca.
import { assert, test } from 'orca/testing'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSqliteHistory } from '../src/review-store'
import { bindingKey } from '../src/chat-reuse'
import { homeBrief } from '../src/review-protocol'
import { dispatchRoute } from '../src/review-tasks'
import { registerBotDispatch } from '../src/bot-dispatch'
import { setBase } from '../src/core'
import { fakeOrca, finalLine, BOT_A } from './fake-orca'
import { BASE, harness } from './task-harness'
import { removeTemp } from './temp-dir'
import { routeText, chatInfo } from '../src/ui-helpers.js'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const openDb = (dir: string) => createSqliteHistory(dir, { file: join(dir, 'reviews.sqlite'), mode: 'blocking' })
const HOME_SNAP = { botId: BOT_A, botName: 'PR 審核', agent: 'claude', model: '', effort: '', mode: 'home' as const, rev: 1, routeSource: 'global' }
const roundOf = (t: any) => t && t.reviewKind && t.reviewKind !== 'initial' ? 'rereview' : 'review'

/**
 * Engine-level rig: chat bindings in a real SQLite file. A review chat answers its brief with a final result; Home Chat
 * hands the brief over the way its Home brief says (a new chat, or `agent send` to the chat the plugin names).
 */
function setup(o: { ignoreNamed?: () => boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tfspr-routes-'))
  const db = openDb(dir)
  const h = harness({ dir, chats: () => db.chats })
  const ids: string[] = []
  const reply = (req: any) => { const rid = [...ids].reverse().find(k => req.text.includes('[TFSPR-REQ:' + k + ']')); if (rid) setTimeout(() => h.orca.answer(req, finalLine(rid, 42)), 3) }
  h.orca.onBrief = (chat: any, req: any) => {
    if (!chat.home) return reply(req)
    setTimeout(async () => { const r = await h.orca.delegate(req, { ignoreNamed: o.ignoreNamed?.() }); if (r.childReq) reply(r.childReq) }, 3)
  }
  const review = async (mode: 'direct' | 'home', extra: any = {}, end = (x: any) => x.task === 'completed') => {
    const t = h.task(42, { briefRev: 1, mode, snapshot: { ...HOME_SNAP, mode }, ...extra })
    ids.push(t.requestId)
    await h.engine.enqueue(t)
    return h.until(t.requestId, end)
  }
  const key = bindingKey({ collection: BASE, projectId: h.task().projectId, repositoryId: h.task().repositoryId, prId: 42, botId: BOT_A })
  const close = () => { h.engine.stop(); try { db.close() } catch {}; removeTemp(dir) }
  return { h, db, review, key, close }
}
const sendsTo = (h: any) => h.orca.calls.filter((c: any) => c.cmd === 'send').map((c: any) => c.args.sessionId)

test('four routes: direct new / direct continued / Home Chat new / Home Chat continued, each recorded as it really ran', async () => {
  const s = setup()
  try {
    // Direct: a new chat (agent launch), then the same chat continued (agent send straight to it).
    const d1 = await s.review('direct')
    const d2 = await s.review('direct')
    assert.equal(dispatchRoute(d1), 'direct_new'); assert.equal(dispatchRoute(d2), 'direct_reuse')
    assert.equal(d2.chatId, d1.chatId); assert.equal(s.h.orca.count('launch'), 1)
    assert.equal(d2.homeChatId, undefined, 'direct mode never involves Home Chat')
    assert.equal(s.h.record(d1.requestId).dispatchRoute, 'direct_new'); assert.equal(s.h.record(d2.requestId).dispatchRoute, 'direct_reuse')
    assert.equal(s.h.record(d2.requestId).dispatchMode, 'direct')

    // v0.9.1 switching to Home Chat is no reason for a new chat by itself; Model / Effort cannot be proven there, so an
    // unanswered plan stops before anything is sent. Here the person chose a new chat — created by Home Chat (the plugin
    // itself launches nothing).
    const launches = s.h.orca.count('launch'), before = sendsTo(s.h).length
    const asked = await s.review('home', {}, x => x.task === 'needs_attention')
    assert.equal(asked.taskCode, 'chat_compat_unknown'); assert.deepEqual(sendsTo(s.h).slice(before), [], 'nothing sent')
    await s.h.engine.cancel(asked.requestId)
    const h1 = await s.review('home', { chatPolicy: 'new' })
    assert.equal(h1.newChatReason, 'user_new'); assert.equal(dispatchRoute(h1), 'home_new')
    assert.equal(s.h.orca.count('launch'), launches, 'the plugin launched nothing in Home Chat mode')
    assert.equal(s.h.orca.count('home launch'), 1)
    assert.equal(h1.homeChatId, s.h.orca.homeA.id); assert.ok(h1.homeRequestId); assert.notEqual(h1.chatId, d1.chatId)
    assert.deepEqual(sendsTo(s.h).slice(before), [s.h.orca.homeA.id])

    // Home Chat continued: still through Home Chat, which sends to the chat the plugin names and reports it.
    const h2 = await s.review('home')
    assert.equal(dispatchRoute(h2), 'home_reuse'); assert.equal(h2.chatReuse, 'reused'); assert.equal(h2.reuseCount, 1); assert.equal(h2.previousRequestId, h1.requestId)
    assert.equal(h2.continueChatId, h1.chatId); assert.equal(h2.chatId, h1.chatId)
    assert.equal(h2.homeChatId, s.h.orca.homeA.id); assert.ok(h2.homeRequestId); assert.ok(h2.delegatedRequestId); assert.equal(h2.delegationCheck, 'linked')
    assert.deepEqual(sendsTo(s.h).slice(before), [s.h.orca.homeA.id, s.h.orca.homeA.id], 'never sent straight to the review chat')
    assert.equal(s.h.orca.count('home launch'), 1, 'Home Chat created no second chat'); assert.equal(s.h.orca.count('home send'), 1)
    // The Home brief named the chat and the continuation; the review chat holds the continuation brief.
    const homeText = s.h.orca.homeA.entries.filter((e: any) => e.role === 'user' && e.text.includes(h2.requestId))[0].text
    assert.ok(homeText.includes('指定審核 chat：orca_session_id:' + h1.chatId)); assert.ok(homeText.includes('不建立新 chat'))
    assert.ok(homeText.includes('"childSessionId":"' + h1.chatId + '"'))
    const child = s.h.orca.chats.get(h1.chatId!)!
    assert.ok(child.entries.some((e: any) => e.role === 'user' && e.text.includes('[TFSPR-REQ:' + h2.requestId + ']') && e.text.includes('接續審核')))
    // Binding counted once the report was verified; history and diagnostics say Home Chat + continued.
    const b = s.db.chats.get(s.key)!
    assert.equal(b.chatId, h1.chatId); assert.equal(b.reuseCount, 1); assert.equal(b.lastRequestId, h2.requestId); assert.equal(b.mode, 'home')
    const r2 = s.h.record(h2.requestId)
    assert.equal(r2.dispatchMode, 'home'); assert.equal(r2.dispatchRoute, 'home_reuse'); assert.equal(r2.chatId, h1.chatId); assert.equal(r2.homeChatId, s.h.orca.homeA.id); assert.equal(r2.chatReuse, 'reused')
    assert.equal(s.h.record(h1.requestId).dispatchRoute, 'home_new')
    const diag = await s.h.engine.diagnostics()
    assert.deepEqual(diag.byRoute, { direct_new: 1, direct_reuse: 1, home_new: 1, home_reuse: 1, home: 1 }, 'the cancelled task that asked first never got a chat (mode only)')
  } finally { s.close() }
})

test('v0.9.1 mode switch continues the same chat (all four directions); each review records the mode it really ran in', async () => {
  const s = setup()
  try {
    const d1 = await s.review('direct')
    // direct → Home Chat: the person confirmed continuing (policy 'reuse'); Home Chat sends to the named chat.
    const h1 = await s.review('home', { chatPolicy: 'reuse' })
    assert.equal(h1.chatReuse, 'reused'); assert.equal(h1.chatId, d1.chatId); assert.equal(dispatchRoute(h1), 'home_reuse'); assert.equal(h1.reuseCount, 1)
    assert.equal(s.h.orca.count('home launch'), 0)
    // The answer is remembered for this binding (same Bot, same SOUL.md): the next Home Chat review asks nothing.
    assert.ok(s.db.chats.get(s.key)!.compatAck)
    const h2 = await s.review('home')
    assert.equal(h2.chatReuse, 'reused'); assert.equal(h2.chatId, d1.chatId); assert.equal(h2.reuseCount, 2)
    // Home Chat → direct: the binding now says home, so Model / Effort are again unproven; confirmed, it continues.
    const d2 = await s.review('direct', { chatPolicy: 'reuse' })
    assert.equal(d2.chatReuse, 'reused'); assert.equal(d2.chatId, d1.chatId); assert.equal(dispatchRoute(d2), 'direct_reuse')
    // direct → direct: proven, continued.
    const d3 = await s.review('direct')
    assert.equal(d3.chatReuse, 'reused'); assert.equal(d3.chatId, d1.chatId); assert.equal(d3.reuseCount, 4)
    assert.equal(s.h.orca.count('launch'), 1, 'one review chat for all of them')
    assert.deepEqual([d1, h1, h2, d2, d3].map(t => s.h.record(t.requestId).dispatchMode), ['direct', 'home', 'home', 'direct', 'direct'])
    // The snapshot of a finished review is never rewritten by a later one.
    assert.equal(s.h.record(h1.requestId).dispatchRoute, 'home_reuse'); assert.equal(s.h.record(d1.requestId).dispatchRoute, 'direct_new')
  } finally { s.close() }
})

test('Home Chat continuation: a report of any chat other than the one named is rejected; the binding stays', async () => {
  let ignore = false
  const s = setup({ ignoreNamed: () => ignore })
  try {
    const h1 = await s.review('home')
    ignore = true
    const h2 = await s.review('home', {}, x => x.task === 'needs_attention' || x.task === 'failed')
    assert.equal(h2.taskCode, 'delegation_invalid'); assert.ok(h2.taskNote!.includes('外掛指定的原審核 Chat'))
    assert.equal(h2.chatId, undefined, 'the other chat is never tracked'); assert.equal(h2.continueChatId, h1.chatId)
    const b = s.db.chats.get(s.key)!
    assert.equal(b.chatId, h1.chatId); assert.equal(b.reuseCount, 0); assert.equal(b.lastRequestId, h1.requestId)
    // The chat the continuation named counts as busy for the next send until this task is dealt with.
    const p = await s.h.engine.previewChat(s.h.task(42, { mode: 'home', snapshot: HOME_SNAP }))
    assert.equal((p as any).block, 'previous_open')
  } finally { s.close() }
})

test('Home brief: a continuation names the chat and asks for [TFSPR-DELEGATED] with it; a new chat brief is unchanged', () => {
  const t = { requestId: '00000000-0000-4000-8000-000000000123', prId: 42, prUrl: BASE + '/p/_git/r/pullrequest/42', sha: 'a'.repeat(40), botId: BOT_A, botName: 'PR 審核', reviewKind: 'rereview' as const, continuation: { previousRequestId: '00000000-0000-4000-8000-000000000122', count: 2, limit: 5 } }
  const chat = '11111111-2222-4333-8444-555555555555'
  const fresh = homeBrief(t, { briefFile: 'C:/b.md', homeWorktreeId: 'repo:x', agent: 'claude' })
  const cont = homeBrief(t, { briefFile: 'C:/b.md', homeWorktreeId: 'repo:x', agent: 'claude', continueChatId: chat })
  assert.ok(fresh.includes('orca agent launch') && !fresh.includes('指定審核 chat'))
  assert.ok(!cont.includes('orca agent launch'), 'no new chat'); assert.ok(cont.includes('orca agent send orca_session_id:' + chat))
  assert.ok(cont.includes('[TFSPR-DELEGATED] {"schemaVersion":2,"requestId":"' + t.requestId + '","childSessionId":"' + chat + '"'))
  assert.ok(cont.includes(t.continuation.previousRequestId)); assert.ok(cont.startsWith('[TFSPR-HOME:' + t.requestId + ']'))
})

// ---- dispatch.send: the send-time STATUS conflict confirmation ---------------------------------------------------
const G = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const P1 = G(1), R11 = G(11)
const memory = () => { const m = new Map<string, any>(); return { m, get: async (k: string) => m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : null, set: async (k: string, v: any) => { m.set(k, JSON.parse(JSON.stringify(v))) } } }
const TIMING = { waitSeconds: 1, pollMs: 1, readFirstMs: 1, readMaxMs: 5, errorBaseMs: 1, errorMaxMs: 5, sendCheckMs: 1, verifyMs: 1, watchMs: 2, skillWaitMs: 5, homeWaitMs: 5 }
const ROW = { key: 'c|' + P1 + '|' + R11 + '|42', collection: 'c', id: 42, projectId: P1, repoId: R11, status: 'active', draft: false, web: BASE + '/' + P1 + '/_git/' + R11 + '/pullrequest/42', sourceCommit: 'a'.repeat(40), targetCommit: 'b'.repeat(40) }

/** The worker handlers over a SQLite history (so chats are continued), in direct or Home Chat mode. */
async function rig(mode: 'direct' | 'home') {
  setBase(BASE)
  const handlers = new Map<string, (input: any) => Promise<any>>(), store = new Map<string, unknown>(), settings = memory()
  const orca: any = { panels: { handle: (n: string, f: any) => handlers.set(n, f) }, storage: { get: async (k: string) => store.get(k) ?? null, set: async (k: string, v: unknown) => { store.set(k, JSON.parse(JSON.stringify(v))) } } }
  const fo = fakeOrca(), root = mkdtempSync(join(tmpdir(), 'tfspr-routes-send-'))
  const history = openDb(root)
  const dispatcher: any = { history, result: () => null, replies: () => [], tracking: () => null, withdraw: () => false, relayStatus: () => ({ running: false }) }
  await settings.set('dispatchSettings.v1', { mode: 'direct', model: '', effort: '', rev: 1 })
  const api: any = registerBotDispatch(orca, { findRow: (k: string) => k === ROW.key ? ROW : undefined, fetchFresh: async (r: any) => ({ ...r }) } as any, {
    dispatcher, cli: fo.cli, settings, sleep: async () => { await sleep(2) }, resultWaitMs: 40, autoStart: false, briefDir: join(root, 'briefs'), taskTiming: TIMING } as any)
  const call = (n: string, i: any = {}) => handlers.get(n)!(i)
  await call('bot.select', { botId: BOT_A })
  if (mode === 'home') { const st = await call('bot.settings', { botId: BOT_A }); assert.equal((await call('bot.update', { botId: BOT_A, rev: st.rev, mode: 'home' })).ok, true) }
  const until = async (id: string, pred: (t: any) => boolean) => { for (let i = 0; i < 3000; i++) { const t = await api.engine.get(id); if (t && pred(t)) return t; await sleep(2) } throw new Error('task did not get there: ' + JSON.stringify(await api.engine.get(id))) }
  // Review chats answer with a final result; Home Chat hands over as its brief says.
  const answerReview = async (req: any) => { const id = /\[TFSPR-REQ:([0-9a-f-]{36})\]/.exec(req.text)?.[1]; if (!id) return; const t = await api.engine.get(id); setTimeout(() => fo.answer(req, finalLine(id, 42, { round: roundOf(t) })), 3) }
  fo.onBrief = (chat: any, req: any) => { if (!chat.home) { void answerReview(req); return } setTimeout(async () => { const r = await fo.delegate(req); if (r.childReq) void answerReview(r.childReq) }, 3) }
  const send = (extra: any = {}) => call('dispatch.send', { key: ROW.key, botId: BOT_A, confirm: true, ...extra })
  const done = async (r: any) => { assert.ok(r.entry?.requestId, 'queued: ' + JSON.stringify(r)); return until(r.entry.requestId, t => ['completed', 'failed', 'needs_attention'].includes(t.task)) }
  const record = (id: string) => history.query({ requestId: id })[0]
  const close = () => { api.engine.stop(); try { history.close() } catch {}; removeTemp(root) }
  return { call, send, done, until, api, fo, history, record, close }
}
/** A later, different final result of `id` in its chat (the Bot answered again with another conclusion). */
const conflictIn = (fo: any, chatId: string, id: string, round = 'review') => fo.chats.get(chatId).entries.push({ kind: 'message', role: 'assistant', text: finalLine(id, 42, { round, review: { conclusion: 'passed', sourceSha: 'a'.repeat(40), targetSha: 'b'.repeat(40), reviewedAt: null, issues: [], limitations: [] } }, '不同結果') })

for (const mode of ['direct', 'home'] as const) {
  test('send-time STATUS conflict (' + mode + '): confirm offers keep-first-and-continue and a new chat; keep first continues the same chat', async () => {
    const w = await rig(mode)
    try {
      const a = await w.done(await w.send())
      assert.equal(a.task, 'completed'); assert.equal(a.mode, mode)
      conflictIn(w.fo, a.chatId, a.requestId)
      const tasks = (await w.api.engine.list()).length
      // The send stops for the person: both choices offered, keep-first first; nothing queued or sent.
      const c = await w.send()
      assert.equal(c.state, 'confirm'); assert.equal(c.chat.block, 'previous_conflict'); assert.equal(c.chat.previousRequestId, a.requestId)
      assert.deepEqual(c.chatChoices.map((x: any) => x.chat), ['keep_first', 'new'])
      assert.ok(c.reasons[0].includes('確認採用第一個結果並接續'))
      assert.equal((await w.api.engine.list()).length, tasks, 'nothing queued')
      // Keep the first result → queued and sent to the same chat (through Home Chat in Home Chat mode).
      const homeSends = w.fo.calls.filter((x: any) => x.cmd === 'send' && x.args.sessionId === w.fo.homeA.id).length
      const k = await w.send({ chat: 'keep_first' })
      assert.equal(k.keptFirst, a.requestId); assert.equal(k.chat.reuse, true)
      const b = await w.done(k)
      assert.equal(b.task, 'completed'); assert.equal(b.chatReuse, 'reused'); assert.equal(b.chatId, a.chatId); assert.equal(b.previousRequestId, a.requestId)
      assert.equal(dispatchRoute(b), mode + '_reuse')
      if (mode === 'home') { assert.equal(w.fo.calls.filter((x: any) => x.cmd === 'send' && x.args.sessionId === w.fo.homeA.id).length, homeSends + 1); assert.equal(b.continueChatId, a.chatId) }
      // The first result stays; the conflict is recorded as resolved; the binding does not stop for it again.
      const ra = w.record(a.requestId)
      assert.equal(ra.verdict, 'changes'); assert.ok(ra.statusConflict.resolvedAt); assert.equal(ra.statusConflict.resolution, 'keep_first')
      assert.equal(w.record(b.requestId).dispatchRoute, mode + '_reuse'); assert.equal(w.record(b.requestId).dispatchMode, mode)
      const again = await w.done(await w.send())
      assert.equal(again.chatReuse, 'reused'); assert.equal(again.chatId, a.chatId)
      // Another conflict, and this time the person chooses a new chat instead.
      conflictIn(w.fo, a.chatId, again.requestId, 'rereview')
      assert.equal((await w.send()).chat.block, 'previous_conflict')
      // v0.9.1 a new chat is confirmed first: without the plan's token nothing is queued.
      const c2 = await w.send({ chat: 'new' })
      assert.equal(c2.state, 'confirm'); assert.equal(c2.chat.action, 'new'); assert.equal(c2.chat.reason, 'user_new'); assert.equal(c2.chat.confirmNew, true)
      const n = await w.done(await w.send({ chat: 'new', chatToken: c.chatChoices.find((x: any) => x.chat === 'new').token }))
      assert.equal(n.chatReuse, 'new'); assert.equal(n.newChatReason, 'user_new'); assert.notEqual(n.chatId, a.chatId)
      assert.equal(dispatchRoute(n), mode + '_new')
    } finally { w.close() }
  })
}

test('send-time STATUS conflict while the previous task itself still waits for confirmation: keep first closes it and continues', async () => {
  const w = await rig('direct')
  try {
    // The Bot gave two different final results within the first review: that task stops at status_conflict.
    w.fo.onBrief = (_chat: any, req: any) => { const id = /\[TFSPR-REQ:([0-9a-f-]{36})\]/.exec(req.text)![1]; setTimeout(() => { w.fo.chats.get(req.sessionId).entries.push({ kind: 'message', role: 'assistant', text: finalLine(id, 42) }); w.fo.answer(req, finalLine(id, 42, { review: { conclusion: 'passed', sourceSha: 'a'.repeat(40), targetSha: 'b'.repeat(40), reviewedAt: null, issues: [], limitations: [] } })) }, 3) }
    const a = await w.done(await w.send())
    assert.equal(a.task, 'needs_attention'); assert.equal(a.taskCode, 'status_conflict')
    w.fo.onBrief = (_chat: any, req: any) => { const id = /\[TFSPR-REQ:([0-9a-f-]{36})\]/.exec(req.text)?.[1]; if (id) setTimeout(() => w.fo.answer(req, finalLine(id, 42, { round: 'rereview' })), 3) }
    const c = await w.send()
    assert.equal(c.state, 'confirm'); assert.equal(c.chat.block, 'previous_conflict'); assert.equal(c.chatChoices[0].chat, 'keep_first')
    const k = await w.send({ chat: 'keep_first' })
    assert.equal(k.keptFirst, a.requestId)
    const prev = await w.api.engine.get(a.requestId)
    assert.equal(prev.task, 'completed'); assert.equal(prev.statusConflict.resolution, 'keep_first')
    const b = await w.done(k)
    assert.equal(b.task, 'completed'); assert.equal(b.chatReuse, 'reused'); assert.equal(b.chatId, a.chatId)
  } finally { w.close() }
})

test('keep_first is only acted on for a previous_conflict: a busy chat is still refused, nothing is resolved', async () => {
  const w = await rig('direct')
  try {
    const a = await w.done(await w.send())
    w.fo.chats.get(a.chatId).state = 'working'
    const r = await w.send({ chat: 'keep_first' })
    assert.equal(r.state, 'confirm'); assert.equal(r.chat.block, 'chat_busy')
    assert.deepEqual(r.chatChoices.map((x: any) => x.chat), ['new'], 'keep-first is offered only for a result conflict')
    assert.ok(!w.record(a.requestId).statusConflict, 'no conflict recorded or resolved')
  } finally { w.close() }
})

test('panel text: the route shown for a task and a history record follows what really ran', () => {
  assert.equal(routeText({ mode: 'direct', chatReuse: 'new' }), '直接派送 · 新建審核 Chat')
  assert.equal(routeText({ mode: 'direct', chatReuse: 'reused' }), '直接派送 · 接續原審核 Chat')
  assert.equal(routeText({ mode: 'home', chatReuse: 'new' }), 'Home Chat 主控 · 新建審核 Chat')
  assert.equal(routeText({ mode: 'home', chatReuse: 'reused' }), 'Home Chat 主控 · 接續原審核 Chat（指定 Chat ID）')
  assert.equal(routeText({ dispatchMode: 'home', dispatchRoute: 'home_reuse' }), 'Home Chat 主控 · 接續原審核 Chat（指定 Chat ID）')
  assert.equal(routeText({ dispatchMode: 'home', chatReuse: null }), 'Home Chat 主控', 'an earlier version: the mode only')
  assert.equal(routeText({ mode: 'direct' }), '直接派送')
  assert.ok(chatInfo({ mode: 'home', chatReuse: 'reused', reuseCount: 1, reuseLimitAt: 5 }).startsWith('經 Home Chat 接續原審核 Chat'))
  assert.ok(chatInfo({ mode: 'direct', chatReuse: 'reused', reuseCount: 1, reuseLimitAt: 5 }).startsWith('接續原審核 Chat'))
})

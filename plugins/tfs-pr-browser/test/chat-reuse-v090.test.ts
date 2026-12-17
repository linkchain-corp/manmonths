// v0.9.0 review chat continuation (chat-reuse.ts, review-tasks.ts decideChat/bindChat, review-store.ts review_chats).
// Fictional data only (tfs.example.com), an in-memory Orca (fake-orca.ts) and SQLite files in temporary folders.
import { assert, test } from 'orca/testing'
import { mkdtempSync, copyFileSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSqliteHistory, DB_SCHEMA } from '../src/review-store'
import { planChat, bindingKey, chatBusy, soulCompat, reuseSettingsOf, modelKey, REUSE_DEFAULT_LIMIT, type Fingerprint } from '../src/chat-reuse'
import { reviewBrief } from '../src/review-protocol'
import { fakeOrca, finalLine, BOT_A, BOT_B, HOME_B } from './fake-orca'
import { BASE, harness, reviewChats } from './task-harness'
import { removeTemp } from './temp-dir'

const openDb = (dir: string) => createSqliteHistory(dir, { file: join(dir, 'reviews.sqlite'), mode: 'blocking' })

/** A harness whose engine keeps chat bindings in a real SQLite file; every brief is answered with a final result. */
function setup(o: { reuseLimit?: () => number; soul?: { hash: string }; dir?: string; orca?: ReturnType<typeof fakeOrca>; storage?: Map<string, unknown>; auto?: boolean } = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'tfspr-reuse-'))
  const db = openDb(dir)
  const h = harness({ dir, orca: o.orca, storage: o.storage, chats: () => db.chats, reuseLimit: o.reuseLimit, soulOf: o.soul ? () => o.soul!.hash : undefined })
  const ids: Record<string, string> = {}
  // The newest request named in the brief is the one sent (a continuation brief also names the previous request).
  if (o.auto !== false) h.orca.onBrief = (_c, req) => { const rid = Object.keys(ids).reverse().find(k => req.text.includes(k)) || ''; setTimeout(() => h.orca.answer(req, finalLine(rid, Number(ids[rid] || 42))), 3) }
  /** Enqueues and runs one review of PR `n` to its end. */
  const review = async (n = 42, extra: any = {}, end = (x: any) => x.task === 'completed') => {
    const t = h.task(n, { briefRev: 1, ...extra }); ids[t.requestId] = String(n) // briefRev 1: as dispatch.send creates v0.9.0 tasks
    await h.engine.enqueue(t)
    return h.until(t.requestId, end)
  }
  const close = () => { h.engine.stop(); try { db.close() } catch {}; if (!o.dir) removeTemp(dir) }
  return { h, db, dir, review, close, key: (botId = BOT_A, n = 42) => bindingKey({ collection: BASE, projectId: h.task().projectId, repositoryId: h.task().repositoryId, prId: n, botId }) }
}

const fp = (x: Partial<Fingerprint> = {}): Fingerprint => ({ agent: 'claude', model: '', effort: '', mode: 'direct', scopeType: '', scopeLabel: '', skill: 'none', soulHash: 'h1', ...x })
const bound = (x: any = {}) => ({ ...fp(), key: 'k', collection: 'c', projectId: 'p', repositoryId: 'r', prId: 1, botId: BOT_A, chatId: 'aaaa0000-0000-4000-8000-000000000001', reuseCount: 0, createdAt: '', updatedAt: '', createdRequestId: 'q', lastRequestId: 'q', ...x })

test('planChat / bindingKey / chatBusy: identity, compatibility reasons, limit (0 = unlimited) and busy states', () => {
  // Identity: collection (case, trailing slash), project, repository, PR and Bot; anything missing → no binding.
  const id = { collection: BASE + '/', projectId: 'P', repositoryId: 'R', prId: 7, botId: BOT_A.toUpperCase() }
  assert.equal(bindingKey(id), bindingKey({ ...id, collection: BASE.toUpperCase() }))
  assert.notEqual(bindingKey(id), bindingKey({ ...id, botId: BOT_B }))
  assert.notEqual(bindingKey(id), bindingKey({ ...id, prId: 8 }))
  assert.notEqual(bindingKey(id), bindingKey({ ...id, repositoryId: 'R2' }))
  assert.equal(bindingKey({ ...id, projectId: '' }), '')
  assert.equal(planChat(null, fp(), 5).reuse, false)
  assert.equal((planChat(null, fp(), 5) as any).reason, 'first')
  assert.deepEqual([planChat(bound(), fp(), 5)].map((p: any) => [p.reuse, p.count]), [[true, 1]])
  const reason = (b: any, now: any, limit = 5, policy: any = 'auto') => (planChat(bound(b), fp(now), limit, policy) as any).reason
  assert.equal(reason({}, {}, 5, 'new'), 'user_new')
  assert.equal(reason({}, { agent: 'codex' }), 'agent_changed')
  assert.equal(reason({}, { model: 'claude-sonnet-5-5' }), 'agent_changed')
  assert.equal(reason({}, { effort: 'high' }), 'agent_changed')
  // v0.9.1 a mode switch is no reason for a new chat: Model / Effort that cannot be proven (Home Chat may set them in
  // SOUL.md) are asked; the answer (policy 'reuse', or the binding's compat_ack for this model key) continues the chat.
  assert.equal(reason({}, { mode: 'home' }), 'compat_unknown')
  assert.equal(reason({ mode: 'home' }, {}), 'compat_unknown')
  assert.equal(planChat(bound(), fp({ mode: 'home' }), 5, 'reuse').reuse, true)
  assert.equal((planChat(bound(), fp({ mode: 'home' }), 5, 'reuse') as any).accepted, true)
  assert.equal(planChat(bound({ compatAck: modelKey(fp({ mode: 'home' })) }), fp({ mode: 'home' }), 5).reuse, true, 'remembered per binding')
  assert.equal(reason({ compatAck: modelKey(fp({ mode: 'home', soulHash: 'h0' })) }, { mode: 'home' }), 'compat_unknown', 'an answer for another SOUL.md is not reused')
  assert.equal(planChat(bound({ mode: 'home' }), fp({ mode: 'home' }), 5).reuse, true, 'Home Chat → Home Chat, same SOUL.md')
  assert.equal(reason({ model: 'x' }, { mode: 'home', model: '' }), 'compat_unknown', 'a blank Home Chat model is not read as a change')
  assert.equal(reason({}, { mode: 'home', agent: 'codex' }), 'agent_changed', 'the agent is still compared')
  assert.equal(reason({}, { scopeLabel: '安全性' }), 'scope_changed')
  assert.equal(reason({}, { skill: 'installed@1.2.0' }), 'skill_changed')
  assert.equal(reason({}, { soulHash: 'h2' }), 'soul_changed')
  assert.equal(planChat(bound(), fp({ soulHash: '' }), 5).reuse, true, 'an unreadable SOUL.md is not a change')
  assert.equal(reason({ reuseCount: 5 }, {}, 5), 'limit_reached')
  assert.ok((planChat(bound({ reuseCount: 5 }), fp(), 5) as any).note.includes('5'))
  assert.equal(planChat(bound({ reuseCount: 4 }), fp(), 5).reuse, true)
  assert.equal(planChat(bound({ reuseCount: 999 }), fp(), 0).reuse, true, '0 = no limit')
  // Busy: working / waiting / blocked (agent show), or a pending question as the last entry (agent read, Orca 1.4.311).
  for (const s of ['working', 'waiting', 'blocked']) assert.equal(chatBusy([{ state: s }]), s)
  assert.equal(chatBusy([{ state: 'done' }], { state: 'done', entries: [{ kind: 'question', pending: true }] }), 'waiting')
  assert.equal(chatBusy([{ state: 'done' }], { state: 'done', entries: [{ kind: 'message' }] }), '')
  assert.equal(chatBusy([], { state: 'done', entries: [] }), '', 'a closed chat (no places) is idle')
  // Settings: default 5, 0 allowed, out of range falls back.
  assert.equal(reuseSettingsOf(undefined).limit, REUSE_DEFAULT_LIMIT)
  assert.equal(reuseSettingsOf({ limit: 0 }).limit, 0)
  assert.equal(reuseSettingsOf({ limit: -1 }).limit, REUSE_DEFAULT_LIMIT)
  // SOUL.md compatibility reminder: only for text that asks for a new chat every time.
  assert.ok(soulCompat('每次審核都請建立新的 Chat。'))
  assert.ok(soulCompat('請用 orca agent launch --chat new 交辦'))
  assert.equal(soulCompat('你是嚴謹的審核員。'), '')
})

test('continuation: agent send to the bound chat, own request ID, TFS re-read brief, binding counted, history per review', async () => {
  const s = setup()
  try {
    const a = await s.review()
    assert.equal(a.chatReuse, 'new'); assert.equal(a.newChatReason, 'first')
    const chat = a.chatId!
    let b0 = s.db.chats.get(s.key())!
    assert.equal(b0.chatId, chat); assert.equal(b0.reuseCount, 0); assert.equal(b0.lastRequestId, a.requestId); assert.equal(b0.createdRequestId, a.requestId)
    const b = await s.review()
    assert.equal(b.chatReuse, 'reused'); assert.equal(b.chatId, chat); assert.equal(b.reuseCount, 1); assert.equal(b.previousRequestId, a.requestId)
    assert.notEqual(b.requestId, a.requestId)
    assert.equal(s.h.orca.count('launch'), 1, 'no second chat'); assert.equal(s.h.orca.count('send'), 2)
    assert.equal(reviewChats(s.h).length, 1)
    // The continuation brief asks for the latest TFS data and names the previous request only for comparison.
    const sent = s.h.orca.chats.get(chat)!.entries.filter(e => e.role === 'user').map(e => e.text)
    assert.equal(sent.length, 2)
    assert.ok(sent[1].includes('接續審核') && sent[1].includes(a.requestId) && sent[1].includes(b.requestId))
    assert.ok(sent[1].includes('AskUserQuestion'), 'v0.9.0 brief: no interactive prompts')
    assert.ok(!sent[0].includes('接續審核'))
    b0 = s.db.chats.get(s.key())!
    assert.equal(b0.reuseCount, 1); assert.equal(b0.lastRequestId, b.requestId); assert.equal(b0.createdRequestId, a.requestId)
    // Each review keeps its own record: request ID, chat ID, SHA reviewed, new or continued.
    const ra = s.h.record(a.requestId), rb = s.h.record(b.requestId)
    assert.equal(ra.chatReuse, 'new'); assert.equal(rb.chatReuse, 'reused'); assert.equal(rb.reuseCount, 1)
    assert.equal(ra.chatId, chat); assert.equal(rb.chatId, chat)
    assert.equal(rb.sentSourceSha, 'a'.repeat(40)); assert.equal(rb.reviewedSourceSha, 'a'.repeat(40)); assert.equal(rb.previousRequestId, a.requestId)
    assert.equal(s.h.real.query({ prUrl: a.prUrl }).length, 2)
  } finally { s.close() }
})

test('continuation limit: default 5 then a new chat with the reason; 0 means no limit', async () => {
  const s = setup({ reuseLimit: () => 2 })
  try {
    const first = await s.review()
    await s.review(); await s.review()
    const d = await s.review()
    assert.equal(d.chatReuse, 'new'); assert.equal(d.newChatReason, 'limit_reached'); assert.ok(d.newChatNote!.includes('2'))
    assert.notEqual(d.chatId, first.chatId)
    const b = s.db.chats.get(s.key())!
    assert.equal(b.chatId, d.chatId); assert.equal(b.reuseCount, 0); assert.equal(b.previousChatId, first.chatId); assert.equal(b.replacedReason, 'limit_reached')
    assert.equal(s.h.record(d.requestId).newChatReason, 'limit_reached')
  } finally { s.close() }
  const u = setup({ reuseLimit: () => 0 })
  try {
    const first = await u.review()
    for (let i = 1; i <= 7; i++) { const t = await u.review(); assert.equal(t.chatReuse, 'reused'); assert.equal(t.chatId, first.chatId); assert.equal(t.reuseCount, i) }
    assert.equal(u.h.orca.count('launch'), 1)
  } finally { u.close() }
  const def = setup()
  try {
    // v0.9.1 the default is no limit (0): the same chat is continued past the old default of 5.
    const first = await def.review()
    for (let i = 1; i <= 7; i++) { const t = await def.review(); assert.equal(t.chatReuse, 'reused'); assert.equal(t.chatId, first.chatId) }
  } finally { def.close() }
  const five = setup({ reuseLimit: () => 5 })
  try {
    for (let i = 0; i <= 5; i++) await five.review()
    const t = await five.review()
    assert.equal(t.newChatReason, 'limit_reached', 'a custom limit still applies')
  } finally { five.close() }
})

test('a new chat when the agent, Model, review scope or SOUL.md changed, or the person asked for it; the reason is kept', async () => {
  const soul = { hash: 'soul-1' }
  const s = setup({ soul })
  try {
    const a = await s.review()
    const snap = a.snapshot
    const m = await s.review(42, { snapshot: { ...snap, model: 'claude-sonnet-5-5' } })
    assert.equal(m.chatReuse, 'new'); assert.equal(m.newChatReason, 'agent_changed'); assert.ok(m.newChatNote!.includes('claude-sonnet-5-5'))
    const sc = await s.review(42, { snapshot: { ...snap, model: 'claude-sonnet-5-5', reviewLabel: '安全性', reviewType: 'security' } })
    assert.equal(sc.newChatReason, 'scope_changed')
    soul.hash = 'soul-2'
    const so = await s.review(42, { snapshot: sc.snapshot })
    assert.equal(so.newChatReason, 'soul_changed')
    const same = await s.review(42, { snapshot: sc.snapshot })
    assert.equal(same.chatReuse, 'reused'); assert.equal(same.chatId, so.chatId)
    const user = await s.review(42, { snapshot: sc.snapshot, chatPolicy: 'new' })
    assert.equal(user.chatReuse, 'new'); assert.equal(user.newChatReason, 'user_new')
    assert.equal(s.db.chats.get(s.key())!.chatId, user.chatId)
    assert.equal(s.db.chats.get(s.key())!.replacedReason, 'user_new')
    assert.equal(new Set([a, m, sc, so, user].map(t => t.chatId)).size, 5)
  } finally { s.close() }
})

test('busy chat (working / waiting / blocked / pending question) or an open previous review: nothing is sent', async () => {
  const s = setup()
  try {
    const a = await s.review()
    const chat = s.h.orca.chats.get(a.chatId!)!
    const sends = () => s.h.orca.count('send')
    for (const st of ['working', 'waiting', 'blocked'] as const) {
      chat.state = st
      const before = sends()
      const t = await s.review(42, {}, x => x.task === 'needs_attention')
      assert.equal(t.taskCode, 'chat_busy'); assert.equal(sends(), before)
      assert.equal(s.h.orca.count('launch'), 1, 'no new chat instead either')
      await s.h.engine.cancel?.(t.requestId)
    }
    chat.state = 'done'; chat.entries.push({ kind: 'question', role: 'assistant', text: '要繼續嗎？', pending: true })
    const q = await s.review(42, {}, x => x.task === 'needs_attention')
    assert.equal(q.taskCode, 'chat_busy')
    chat.entries.pop()
    // Preview while a review on that chat is still running: previous_open.
    s.h.orca.onBrief = () => {}
    const run = s.h.task(42); await s.h.engine.enqueue(run)
    await s.h.until(run.requestId, x => x.task === 'reviewing' || x.task === 'sent')
    const p = await s.h.engine.previewChat(s.h.task(42))
    assert.equal(p!.reuse, false); assert.equal((p as any).block, 'previous_open'); assert.equal((p as any).previousRequestId, run.requestId)
  } finally { s.close() }
})

test('STATUS conflict: same result ignored, different result needs a person; checked again before the next continuation', async () => {
  const s = setup()
  try {
    const a = await s.review()
    const chat = s.h.orca.chats.get(a.chatId!)!
    // After the first review ended, the chat reported the same result again (ignored) and then a different one.
    chat.entries.push({ kind: 'message', role: 'assistant', text: finalLine(a.requestId, 42, {}, '同一個結果') })
    const p0 = await s.h.engine.previewChat(s.h.task(42))
    assert.equal(p0!.reuse, true, 'an identical repeated result is not a conflict')
    chat.entries.push({ kind: 'message', role: 'assistant', text: finalLine(a.requestId, 42, { review: { conclusion: 'passed', sourceSha: 'a'.repeat(40), targetSha: 'b'.repeat(40), reviewedAt: null, issues: [], limitations: [] } }, '不同結果') })
    const sends = s.h.orca.count('send')
    const b = await s.review(42, {}, x => x.task === 'needs_attention')
    assert.equal(b.taskCode, 'previous_conflict'); assert.equal(b.previousRequestId, a.requestId)
    assert.equal(s.h.orca.count('send'), sends, 'not continued on top of a conflicting result')
    const ra = s.h.record(a.requestId)
    assert.equal(ra.verdict, 'changes', 'the first valid result stays'); assert.equal(ra.statusConflict.items[0].conclusion, 'passed'); assert.equal(ra.statusConflict.resolvedAt, null)
    // The person keeps the first result: the task goes back to the queue and continues the chat.
    assert.equal((await s.h.engine.resolveConflict(b.requestId)).ok, true)
    const done = await s.h.until(b.requestId, x => x.task === 'completed')
    assert.equal(done.chatReuse, 'reused'); assert.equal(done.chatId, a.chatId)
    assert.ok(s.h.record(a.requestId).statusConflict.resolvedAt)
    assert.equal(s.h.record(a.requestId).verdict, 'changes')
    // The resolved conflict of the earlier request does not stop the following continuation.
    const c = await s.review()
    assert.equal(c.chatReuse, 'reused'); assert.equal(c.reuseCount, 2)
  } finally { s.close() }
})

test('Codex Bot and several Bots: one binding per PR + Bot, each continues its own chat in its own Home', async () => {
  const s = setup()
  try {
    const codex = { botId: BOT_B, botName: 'New bot', snapshot: { botId: BOT_B, botName: 'New bot', agent: 'codex', model: '', effort: '', mode: 'direct', rev: 1, routeSource: 'global' } }
    const a1 = await s.review(42)
    const c1 = await s.review(42, codex)
    assert.equal(c1.chatReuse, 'new'); assert.equal(c1.newChatReason, 'first', 'another Bot never continues the first Bot\'s chat')
    const c2 = await s.review(42, codex)
    assert.equal(c2.chatReuse, 'reused'); assert.equal(c2.chatId, c1.chatId)
    const cc = s.h.orca.chats.get(c1.chatId!)!
    assert.equal(cc.agent, 'codex'); assert.equal(cc.worktreeId, HOME_B); assert.equal(cc.botId, BOT_B)
    const a2 = await s.review(42)
    assert.equal(a2.chatReuse, 'reused'); assert.equal(a2.chatId, a1.chatId)
    const other = await s.review(43)
    assert.equal(other.chatReuse, 'new', 'another PR has its own binding')
    assert.equal(s.db.chats.get(s.key(BOT_B))!.chatId, c1.chatId)
    assert.equal(s.db.chats.get(s.key(BOT_A))!.chatId, a1.chatId)
    assert.equal(s.db.chats.list().length, 3)
    // A bound chat that turns out to belong to another Bot is never continued.
    s.db.chats.put({ ...s.db.chats.get(s.key(BOT_A, 43))!, chatId: c1.chatId! })
    const f = await s.review(43)
    assert.equal(f.chatReuse, 'new'); assert.equal(f.newChatReason, 'chat_foreign')
  } finally { s.close() }
})

test('closed or deleted chat: a closed chat is found with bot chats --all and continued; a deleted one gets a new chat', async () => {
  const s = setup()
  try {
    const a = await s.review()
    s.h.orca.chats.get(a.chatId!)!.closed = true
    const b = await s.review()
    assert.equal(b.chatReuse, 'reused'); assert.equal(b.chatId, a.chatId)
    assert.ok(s.h.orca.calls.some((c: any) => c.cmd === 'bot chats' && c.all === true))
    s.h.orca.chats.delete(a.chatId!)
    const c = await s.review()
    assert.equal(c.chatReuse, 'new'); assert.equal(c.newChatReason, 'chat_missing')
    // An Orca CLI without `bot chats --all`: always a new chat, with the reason.
    s.h.orca.faults.capabilities = { features: { botChatsAll: false } as any }
    const d = await s.review()
    assert.equal(d.chatReuse, 'new'); assert.equal(d.newChatReason, 'cli_no_all')
  } finally { s.close() }
})

test('Orca restart during a continuation: resumed on the same chat and request; a shared turn is never shown as done', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tfspr-reuse-restart-'))
  const store = new Map<string, unknown>(), orca = fakeOrca()
  try {
    const s1 = setup({ dir, orca, storage: store })
    const a = await s1.review()
    let req: any
    orca.onBrief = (_c, r) => { req = r }
    const t = s1.h.task(42); await s1.h.engine.enqueue(t)
    await s1.h.until(t.requestId, x => x.task === 'reviewing')
    s1.h.engine.stop(); s1.db.close()
    const sends = orca.count('send'), launches = orca.count('launch')
    // Orca restarted: the interrupted turn ended without this request's result (merged into another turn).
    orca.faults.waitTurn = 'shared'
    orca.answer(req, '（Orca 重新啟動後的回覆，沒有最終結果）')
    const s2 = setup({ dir, orca, storage: store, auto: false })
    assert.equal(await s2.h.engine.resume(), 1)
    const end = await s2.h.until(t.requestId, x => x.task === 'needs_attention')
    assert.equal(end.taskCode, 'result_missing'); assert.ok(end.taskNote!.includes('併入'))
    assert.equal(end.chatId, a.chatId); assert.equal(end.chatReuse, 'reused')
    assert.equal(orca.count('send'), sends, 'nothing resent'); assert.equal(orca.count('launch'), launches)
    assert.notEqual(s2.h.record(t.requestId).botState, 'completed')
    // The binding survived the restart (SQLite) and still points at the chat.
    assert.equal(s2.db.chats.get(s2.key())!.chatId, a.chatId)
    s2.h.engine.stop(); s2.db.close()
  } finally { removeTemp(dir) }
})

test('SQLite upgrade: a v0.8.7 database gains review_chats, keeps its reviews and user_version; reopening is idempotent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tfspr-reuse-upgrade-'))
  try {
    let db = openDb(dir)
    assert.equal(db.ingest({ requestId: '00000001-3333-4333-8333-000000000001', prId: 42, prKey: 'c|p|r|42', prUrl: BASE + '/p/_git/r/pullrequest/42', botId: BOT_A, botName: 'PR 審核', sha: 'a'.repeat(40), targetSha: 'b'.repeat(40), state: 'accepted', at: '2026-12-01T00:00:00.000Z' }), true)
    // Make it exactly what v0.8.7 left behind: no review_chats table, no chatsSchema marker.
    db.db.exec('DROP TABLE review_chats'); db.db.exec("DELETE FROM meta WHERE key = 'chatsSchema'")
    db.close()
    db = openDb(dir)
    const has = db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'review_chats'").get()
    assert.ok(has, 'table added on open')
    assert.equal(Number((db.db.prepare('PRAGMA user_version').get() as any).user_version), DB_SCHEMA)
    assert.equal(DB_SCHEMA, 1, 'v0.8.7 (schema 1) can still open the file after a downgrade')
    assert.equal(db.query({ prUrl: BASE + '/p/_git/r/pullrequest/42' }).length, 1, 'existing reviews intact')
    assert.equal(db.chats.list().length, 0)
    const key = bindingKey({ collection: BASE, projectId: 'p', repositoryId: 'r', prId: 42, botId: BOT_A })
    assert.equal(db.chats.put({ ...bound(), key, chatId: 'aaaa0000-0000-4000-8000-0000000000aa', reuseCount: 3 }), true)
    assert.equal(db.chats.put({ ...bound(), key: '', chatId: 'x' }), false, 'invalid bindings are refused')
    db.close()
    db = openDb(dir)
    assert.equal(db.chats.get(key)!.reuseCount, 3)
    assert.equal(db.chats.get(key)!.chatId, 'aaaa0000-0000-4000-8000-0000000000aa')
    assert.equal(db.query({ prUrl: BASE + '/p/_git/r/pullrequest/42' }).length, 1)
    db.close()
  } finally { removeTemp(dir) }
})

test('v0.8.7 tasks and briefs are unchanged: no binding store → a new chat every time; old tasks keep the 1.1.0 brief', async () => {
  const h = harness()
  try {
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(cur, 42)), 3)
    let cur = ''
    for (let i = 0; i < 2; i++) { const t = h.task(); cur = t.requestId; await h.engine.enqueue(t); const e = await h.until(t.requestId, x => x.task === 'completed'); assert.equal(e.chatReuse, undefined) }
    assert.equal(h.orca.count('launch'), 2)
  } finally { h.done() }
  const brief = (rev?: number) => reviewBrief({ requestId: '00000000-0000-4000-8000-000000000123', prId: 42, prUrl: BASE + '/p/_git/r/pullrequest/42', sha: 'a'.repeat(40), targetSha: 'b'.repeat(40), botId: BOT_A, botName: 'PR 審核', reviewKind: 'initial', skill: { state: 'fallback', status: 'unknown' }, ...(rev ? { briefRev: rev } : {}) } as any)
  assert.ok(brief().includes('1.1.0') && !brief().includes('AskUserQuestion'))
  assert.ok(brief(1).includes('1.2.0') && brief(1).includes('AskUserQuestion'))
})

test('panel scripts parse as ES modules (as Orca loads them): no duplicate declarations jsdom would accept', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url)), dir = mkdtempSync(join(tmpdir(), 'tfspr-esm-'))
  try {
    for (const f of readdirSync(src).filter(f => f.endsWith('.js'))) {
      const copy = join(dir, f.replace(/\.js$/, '.mjs')); copyFileSync(join(src, f), copy)
      try { execFileSync(process.execPath, ['--check', copy], { stdio: 'pipe' }) } catch (e: any) { assert.fail(f + ': ' + String(e.stderr || e.message)) }
    }
  } finally { removeTemp(dir) }
})

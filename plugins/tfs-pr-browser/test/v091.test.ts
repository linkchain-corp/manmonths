// v0.9.1: review-chat tab reopen, mode switch / Model-Effort compatibility question, pre-send confirmation tokens,
// default continuation limit, Home Chat completion report, and the published-update check.
// Mock tests only: fictional data (tfs.example.com), an in-memory Orca (fake-orca.ts), a fake GitHub fetch and SQLite
// files in temporary folders. Nothing reaches TFS, GitHub or a real Orca.
import { assert, test } from 'orca/testing'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSqliteHistory } from '../src/review-store'
import { bindingKey, reuseSettingsOf, reuseSettingsPatch, planToken, REUSE_SETTING, REOPEN_DEFAULT, HOME_REPORT_DEFAULT } from '../src/chat-reuse'
import { createHomeReporter, reportText, REPORTS_KEY, REPORT_MARK } from '../src/home-report'
import { createUpdateChecker, pickRelease, updatePrefsOf, runtimeOf, RUNTIME_KEY, PLUGIN_ID, PLUGIN_PATH, REPO, CATALOG_URL, type UpdatePrefs } from '../src/update-check'
import { registerBotDispatch } from '../src/bot-dispatch'
import { reviewBrief, REREAD_TEXT } from '../src/review-protocol'
import { setBase } from '../src/core'
import { fakeOrca, finalLine, BOT_A, BOT_B } from './fake-orca'
import { BASE, harness } from './task-harness'
import { removeTemp } from './temp-dir'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const openDb = (dir: string) => createSqliteHistory(dir, { file: join(dir, 'reviews.sqlite'), mode: 'blocking' })
const SNAP = { botId: BOT_A, botName: 'PR 審核', agent: 'claude', model: '', effort: '', mode: 'direct' as const, rev: 1, routeSource: 'global' }
const CHAT_OPEN = { features: { chatOpen: true } as any }

/** Engine rig over a SQLite chat store; review chats answer every brief with a final result. */
function setup(o: { reopen?: () => boolean; finished?: (t: any) => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tfspr-v091-'))
  const db = openDb(dir)
  const h = harness({ dir, chats: () => db.chats, reopenTab: o.reopen, onFinished: o.finished })
  const ids: string[] = []
  const reply = (req: any) => { const rid = [...ids].reverse().find(k => req.text.includes('[TFSPR-REQ:' + k + ']')); if (rid) setTimeout(() => h.orca.answer(req, finalLine(rid, 42)), 3) }
  h.orca.onBrief = (chat: any, req: any) => {
    if (!chat.home) return reply(req)
    if (!/\[TFSPR-HOME:/.test(req.text)) return
    setTimeout(async () => { const r = await h.orca.delegate(req); if (r.childReq) reply(r.childReq) }, 3)
  }
  const review = async (extra: any = {}, end = (x: any) => ['completed', 'failed', 'needs_attention'].includes(x.task)) => {
    const mode = extra.mode || 'direct'
    const t = h.task(42, { briefRev: 1, mode, snapshot: { ...SNAP, mode }, ...extra })
    ids.push(t.requestId)
    await h.engine.enqueue(t)
    return h.until(t.requestId, end)
  }
  const key = bindingKey({ collection: BASE, projectId: h.task().projectId, repositoryId: h.task().repositoryId, prId: 42, botId: BOT_A })
  const close = () => { h.engine.stop(); try { db.close() } catch {}; removeTemp(dir) }
  return { h, db, review, key, close }
}
const reviewSends = (h: any, chatId: string) => h.orca.calls.filter((c: any) => c.cmd === 'send' && c.args.sessionId === chatId).length

// ---- §2 reopening a closed review chat's tab ----------------------------------------------------------------------

test('tab: the review chat is shown again (bot chats open, never --focus) before every continuation', async () => {
  const s = setup({ reopen: () => true })
  try {
    s.h.orca.faults.capabilities = CHAT_OPEN
    const a = await s.review()
    assert.equal(a.tab, undefined, 'a new chat opens its own tab')
    s.h.orca.chats.get(a.chatId!)!.closed = true
    const b = await s.review()
    assert.equal(b.chatReuse, 'reused'); assert.equal(b.chatId, a.chatId)
    assert.equal(b.tab!.state, 'opened'); assert.ok(!b.tab!.focused)
    const opens = s.h.orca.calls.filter((c: any) => c.cmd === 'open')
    assert.equal(opens.length, 1); assert.deepEqual(opens[0].args, { botId: BOT_A, chatId: a.chatId })
    // Opened before the brief: the open call comes before this review's send.
    const order = s.h.orca.calls.map((c: any) => c.cmd)
    assert.ok(order.lastIndexOf('open') < order.lastIndexOf('send'))
    // An open chat is asked to show again too (`agent show` cannot tell a shown tab from a closed one); Orca shows its own tab.
    const c = await s.review()
    assert.equal(c.tab!.state, 'opened'); assert.equal(s.h.orca.count('open'), 2)
    assert.equal(s.h.orca.count('launch'), 1, 'never a new chat for it')
  } finally { s.close() }
})

test('tab: off, an Orca without `bot chats open`, or a failed open never stop the review', async () => {
  for (const [name, reopen, caps, openThrow, want] of [['off', false, CHAT_OPEN, 0, 'off'], ['unsupported', true, null, 0, 'unsupported'], ['failed', true, CHAT_OPEN, 1, 'failed']] as const) {
    const s = setup({ reopen: () => reopen })
    try {
      s.h.orca.faults.capabilities = caps as any
      const a = await s.review()
      s.h.orca.chats.get(a.chatId!)!.closed = true
      s.h.orca.faults.openThrow = openThrow
      const b = await s.review()
      assert.equal(b.task, 'completed', name); assert.equal(b.chatReuse, 'reused', name); assert.equal(b.tab!.state, want, name)
      assert.equal(reviewSends(s.h, a.chatId!), 2, name + ': the brief still went to the same chat')
      if (want !== 'failed') assert.equal(s.h.orca.count('open'), 0, name)
    } finally { s.close() }
  }
})

test('tab: Home Chat mode reopens the named review chat too (Home Chat sends to it)', async () => {
  const s = setup({ reopen: () => true })
  try {
    s.h.orca.faults.capabilities = CHAT_OPEN
    const a = await s.review({ mode: 'home' })
    s.h.orca.chats.get(a.chatId!)!.closed = true
    const b = await s.review({ mode: 'home' })
    assert.equal(b.chatReuse, 'reused'); assert.equal(b.tab!.state, 'opened')
    assert.deepEqual(s.h.orca.calls.filter((c: any) => c.cmd === 'open').map((c: any) => c.args.chatId), [a.chatId])
  } finally { s.close() }
})

// ---- §3 / §4 plan checks in the engine ------------------------------------------------------------------------------

test('engine: a plan that changed after the person confirmed stops before anything is sent (chat_plan_changed)', async () => {
  const s = setup()
  try {
    const a = await s.review()
    const sends = s.h.orca.count('send'), launches = s.h.orca.count('launch')
    // Confirmed "continue chat X", but the binding now names another chat.
    const b = await s.review({ chatExpect: { kind: 'reuse', chatId: '99999999-0000-4000-8000-000000000001' } })
    assert.equal(b.task, 'needs_attention'); assert.equal(b.taskCode, 'chat_plan_changed')
    // Confirmed "a new chat (limit reached)", but now the chat would be continued.
    const c0 = await s.h.engine.cancel(b.requestId); void c0
    const c = await s.review({ chatExpect: { kind: 'new', reason: 'limit_reached' } })
    assert.equal(c.taskCode, 'chat_plan_changed')
    assert.equal(s.h.orca.count('send'), sends); assert.equal(s.h.orca.count('launch'), launches, 'nothing sent or launched')
    await s.h.engine.cancel(c.requestId)
    const d = await s.review({ chatExpect: { kind: 'reuse', chatId: a.chatId } })
    assert.equal(d.task, 'completed'); assert.equal(d.chatId, a.chatId)
  } finally { s.close() }
})

test('engine: the chat\'s actual agent (agent read) differs from the Bot → a new chat (chat_agent); unknown compatibility asks', async () => {
  const s = setup()
  try {
    const a = await s.review()
    s.h.orca.chats.get(a.chatId!)!.agent = 'codex'
    const b = await s.review()
    assert.equal(b.chatReuse, 'new'); assert.equal(b.newChatReason, 'chat_agent'); assert.notEqual(b.chatId, a.chatId)
    // Home Chat now: Model / Effort may come from SOUL.md → asked, nothing sent.
    const sends = s.h.orca.count('send')
    const c = await s.review({ mode: 'home' })
    assert.equal(c.task, 'needs_attention'); assert.equal(c.taskCode, 'chat_compat_unknown'); assert.equal(s.h.orca.count('send'), sends)
    // A preview says so too (the panel asks the person before queueing).
    await s.h.engine.cancel(c.requestId)
    const p: any = await s.h.engine.previewChat(s.h.task(42, { mode: 'home', snapshot: { ...SNAP, mode: 'home' } }))
    assert.equal(p.ask, true); assert.equal(p.chatId, b.chatId); assert.ok(p.note.includes('Model'))
  } finally { s.close() }
})

test('engine: onFinished is called once per finished review with its result (for the Home Chat report)', async () => {
  const seen: any[] = []
  const s = setup({ finished: t => seen.push(t) })
  try {
    const a = await s.review({ mode: 'home' })
    await sleep(20)
    assert.equal(seen.length, 1); assert.equal(seen[0].requestId, a.requestId); assert.equal(seen[0].reports.length, 1); assert.equal(seen[0].mode, 'home')
    assert.ok(seen[0].homeChatId)
  } finally { s.close() }
})

// ---- §5 settings -----------------------------------------------------------------------------------------------------

test('settings: no limit by default; a limit the person saved is kept; new toggles default reopen on / report off', () => {
  assert.equal(reuseSettingsOf(undefined).limit, 0)
  assert.equal(reuseSettingsOf({}).limit, 0, 'v0.9.0 users who never saved a limit get 0 (unlimited)')
  assert.equal(reuseSettingsOf({ limit: 5, updatedAt: '2026-12-16T00:00:00Z' }).limit, 5, 'an explicitly saved 5 stays 5')
  assert.equal(reuseSettingsOf({ limit: 3 }).limitSet, true)
  assert.equal(reuseSettingsOf({}).reopenTab, REOPEN_DEFAULT); assert.equal(REOPEN_DEFAULT, true)
  assert.equal(reuseSettingsOf({}).homeReport, HOME_REPORT_DEFAULT); assert.equal(HOME_REPORT_DEFAULT, false)
  const saved = { limit: 7, updatedAt: 'x' }
  const v = reuseSettingsPatch(saved, { reopenTab: false }, '2026-12-17T00:00:00Z')
  assert.equal(v.limit, 7); assert.equal(v.updatedAt, 'x', 'changing a toggle does not touch the limit'); assert.equal(reuseSettingsOf(v).reopenTab, false)
  assert.equal(reuseSettingsOf(reuseSettingsPatch(v, { homeReport: true }, 'y')).homeReport, true)
  assert.equal(planToken({ kind: 'new', reason: 'user_new' }), planToken({ kind: 'new', reason: 'user_new' }))
  assert.notEqual(planToken({ kind: 'reuse', chatId: 'a' }), planToken({ kind: 'reuse', chatId: 'b' }))
})

// ---- §4 dispatch.send: pre-send confirmation --------------------------------------------------------------------------
const G = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const P1 = G(1), R11 = G(11)
const memory = () => { const m = new Map<string, any>(); return { m, get: async (k: string) => m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : null, set: async (k: string, v: any) => { m.set(k, JSON.parse(JSON.stringify(v))) } } }
const TIMING = { waitSeconds: 1, pollMs: 1, readFirstMs: 1, readMaxMs: 5, errorBaseMs: 1, errorMaxMs: 5, sendCheckMs: 1, verifyMs: 1, watchMs: 2, skillWaitMs: 5, homeWaitMs: 5 }
const ROW = { key: 'c|' + P1 + '|' + R11 + '|42', collection: 'c', id: 42, projectId: P1, repoId: R11, status: 'active', draft: false, web: BASE + '/' + P1 + '/_git/' + R11 + '/pullrequest/42', sourceCommit: 'a'.repeat(40), targetCommit: 'b'.repeat(40) }

async function rig() {
  setBase(BASE)
  const handlers = new Map<string, (input: any) => Promise<any>>(), store = new Map<string, unknown>(), settings = memory()
  const orca: any = { panels: { handle: (n: string, f: any) => handlers.set(n, f) }, storage: { get: async (k: string) => store.get(k) ?? null, set: async (k: string, v: unknown) => { store.set(k, JSON.parse(JSON.stringify(v))) } } }
  const fo = fakeOrca(), root = mkdtempSync(join(tmpdir(), 'tfspr-v091-send-'))
  const history = openDb(root)
  const dispatcher: any = { history, result: () => null, replies: () => [], tracking: () => null, withdraw: () => false, relayStatus: () => ({ running: false }) }
  await settings.set('dispatchSettings.v1', { mode: 'direct', model: '', effort: '', rev: 1 })
  const api: any = registerBotDispatch(orca, { findRow: (k: string) => k === ROW.key ? ROW : undefined, fetchFresh: async (r: any) => ({ ...r }) } as any, {
    dispatcher, cli: fo.cli, settings, sleep: async () => { await sleep(2) }, resultWaitMs: 40, autoStart: false, briefDir: join(root, 'briefs'), taskTiming: TIMING, reportTiming: { firstDelayMs: 1, retryMs: 5 } } as any)
  const call = (n: string, i: any = {}) => handlers.get(n)!(i)
  await call('bot.select', { botId: BOT_A })
  const until = async (id: string, pred: (t: any) => boolean) => { for (let i = 0; i < 3000; i++) { const t = await api.engine.get(id); if (t && pred(t)) return t; await sleep(2) } throw new Error('task did not get there: ' + JSON.stringify(await api.engine.get(id))) }
  const answerReview = async (req: any) => { const id = /\[TFSPR-REQ:([0-9a-f-]{36})\]/.exec(req.text)?.[1]; if (!id) return; const t = await api.engine.get(id); setTimeout(() => fo.answer(req, finalLine(id, 42, { round: t && t.reviewKind && t.reviewKind !== 'initial' ? 'rereview' : 'review' })), 3) }
  fo.onBrief = (chat: any, req: any) => {
    if (!chat.home) { void answerReview(req); return }
    if (req.text.startsWith(REPORT_MARK)) { setTimeout(() => fo.answer(req, 'PR 42 第 1 輪審核：需要修正。'), 3); return }
    setTimeout(async () => { const r = await fo.delegate(req); if (r.childReq) void answerReview(r.childReq) }, 3)
  }
  const send = (extra: any = {}) => call('dispatch.send', { key: ROW.key, botId: BOT_A, confirm: true, ...extra })
  const done = async (r: any) => { assert.ok(r.entry?.requestId && r.state !== 'confirm', 'queued: ' + JSON.stringify(r).slice(0, 400)); return until(r.entry.requestId, t => ['completed', 'failed', 'needs_attention'].includes(t.task)) }
  const mode = async (m: 'direct' | 'home') => { const st = await call('bot.settings', { botId: BOT_A }); assert.equal((await call('bot.update', { botId: BOT_A, rev: st.rev, mode: m })).ok, true) }
  const close = () => { api.engine.stop(); try { history.close() } catch {}; removeTemp(root) }
  return { call, send, done, until, api, fo, history, settings, store, mode, close }
}

test('send: first review and a normal continuation need no chat confirmation; the plan is named when it continues', async () => {
  const w = await rig()
  try {
    const a = await w.done(await w.send())
    assert.equal(a.chatReuse, 'new'); assert.equal(a.newChatReason, 'first')
    const r = await w.send()
    assert.notEqual(r.state, 'confirm'); assert.equal(r.chat.reuse, true)
    const b = await w.done(r)
    assert.equal(b.chatReuse, 'reused'); assert.equal(b.chatId, a.chatId)
    // When another question shows the block anyway (here: not confirmed), the continuation is named with its count.
    const c = await w.send({ confirm: false })
    if (c.state === 'confirm') { assert.equal(c.chat.action, 'reuse'); assert.equal(c.chat.count, 2); assert.equal(c.chat.confirmNew, false) }
  } finally { w.close() }
})

test('send: limit reached → confirm 建立新 Chat with the reason; nothing queued until the token comes back; then a new chat', async () => {
  const w = await rig()
  try {
    assert.equal((await w.call('chatReuse.set', { limit: 1 })).limit, 1)
    const a = await w.done(await w.send())
    await w.done(await w.send())
    const before = (await w.api.engine.list()).length
    const c = await w.send()
    assert.equal(c.state, 'confirm'); assert.equal(c.chat.action, 'new'); assert.equal(c.chat.reason, 'limit_reached'); assert.equal(c.chat.confirmNew, true)
    assert.equal(c.chat.why, '此審核 Chat 已送審 2 次（首次 1 次＋接續 1 次），已達接續上限 1 次。')
    assert.equal((await w.api.engine.list()).length, before, 'cancel = nothing queued (the person just does not answer)')
    // A token from another plan is stale: asked again with a note, still nothing queued.
    const stale = await w.send({ chatToken: planToken({ kind: 'reuse', chatId: a.chatId }) })
    assert.equal(stale.state, 'confirm'); assert.ok(stale.reasons.some((x: string) => x.includes('已變更')))
    assert.equal((await w.api.engine.list()).length, before)
    const n = await w.done(await w.send({ chatToken: c.chat.token }))
    assert.equal(n.chatReuse, 'new'); assert.equal(n.newChatReason, 'limit_reached'); assert.notEqual(n.chatId, a.chatId)
    // The history still counts all reviews of the old chat; a later review continues the new one.
    const m = await w.done(await w.send())
    assert.equal(m.chatId, n.chatId)
  } finally { w.close() }
})

test('send: direct → Home Chat asks 接續原 Chat / 建立新 Chat; 接續 continues the same chat and is remembered', async () => {
  const w = await rig()
  try {
    const a = await w.done(await w.send())
    await w.mode('home')
    const c = await w.send()
    assert.equal(c.state, 'confirm'); assert.equal(c.chat.action, 'ask'); assert.equal(c.chat.reason, 'compat_unknown')
    assert.deepEqual(c.chatChoices.map((x: any) => x.chat), ['reuse', 'new'])
    const r = await w.send({ chat: 'reuse', chatToken: c.chatChoices[0].token })
    const b = await w.done(r)
    assert.equal(b.task, 'completed'); assert.equal(b.chatReuse, 'reused'); assert.equal(b.chatId, a.chatId); assert.equal(b.mode, 'home')
    assert.equal(w.fo.count('home launch'), 0, 'Home Chat continued the chat instead of creating one')
    // Remembered for this binding (same Bot / SOUL.md): the next send asks nothing.
    const again = await w.send()
    assert.notEqual(again.state, 'confirm'); assert.equal((await w.done(again)).chatId, a.chatId)
  } finally { w.close() }
})

test('send: direct → Home Chat, the person chooses a new chat instead', async () => {
  const w = await rig()
  try {
    const a = await w.done(await w.send())
    await w.mode('home')
    const c = await w.send()
    const n = await w.done(await w.send({ chat: 'new', chatToken: c.chatChoices[1].token }))
    assert.equal(n.chatReuse, 'new'); assert.equal(n.newChatReason, 'user_new'); assert.notEqual(n.chatId, a.chatId)
  } finally { w.close() }
})

test('send: user asks for a new chat → confirm first (merged with the same-version question), one answer sends', async () => {
  const w = await rig()
  try {
    const a = await w.done(await w.send())
    // Same SHA again, not yet confirmed: both questions in one confirm block.
    const c = await w.send({ chat: 'new', confirm: false })
    assert.equal(c.state, 'confirm'); assert.equal(c.chat.action, 'new'); assert.equal(c.chat.reason, 'user_new')
    assert.ok(c.reasons.some((x: string) => x.includes('相同版本')), JSON.stringify(c.reasons))
    const n = await w.done(await w.send({ chat: 'new', confirm: true, chatToken: c.chat.token }))
    assert.equal(n.chatReuse, 'new'); assert.notEqual(n.chatId, a.chatId)
  } finally { w.close() }
})

test('chatReuse.get / set: defaults, partial saves, validation', async () => {
  const w = await rig()
  try {
    const g = await w.call('chatReuse.get')
    assert.equal(g.limit, 0); assert.equal(g.reopenTab, true); assert.equal(g.homeReport, false); assert.equal(g.defaultLimit, 0)
    assert.equal((await w.call('chatReuse.set', { reopenTab: false })).reopenTab, false)
    assert.equal((await w.call('chatReuse.set', { homeReport: true })).homeReport, true)
    const s = await w.call('chatReuse.get')
    assert.equal(s.reopenTab, false); assert.equal(s.homeReport, true); assert.equal(s.limit, 0)
    assert.equal((await w.call('chatReuse.set', { homeReport: 'yes' })).ok, false)
    assert.equal((await w.call('chatReuse.set', { limit: 101 })).ok, false)
    assert.equal((await w.call('chatReuse.set', {})).ok, false)
  } finally { w.close() }
})

test('Home report end to end: on → one [TFSPR-REPORT] to the task\'s own Home Chat after completion; off by default sends none', async () => {
  const w = await rig()
  try {
    await w.mode('home')
    const a = await w.done(await w.send())
    await sleep(60)
    const r0 = (await w.call('homeReport.status', { requestId: a.requestId })).report
    assert.equal(r0.state, 'skipped'); assert.equal(r0.code, 'off')
    const reports = () => w.fo.homeA.entries.filter((e: any) => e.role === 'user' && String(e.text).startsWith(REPORT_MARK))
    assert.equal(reports().length, 0)
    await w.call('chatReuse.set', { homeReport: true })
    const b = await w.done(await w.send())
    for (let i = 0; i < 200 && (await w.call('homeReport.status', { requestId: b.requestId })).report?.state !== 'sent'; i++) await sleep(5)
    const r1 = (await w.call('homeReport.status', { requestId: b.requestId })).report
    assert.equal(r1.state, 'sent'); assert.equal(r1.homeChatId, w.fo.homeA.id); assert.equal(r1.botId, BOT_A)
    assert.equal(reports().length, 1)
    const text = reports()[0].text
    assert.ok(text.includes('PR 42')); assert.ok(text.includes('2–4 行繁體中文向使用者回報')); assert.ok(!text.includes('NO_REPLY')); assert.ok(!text.includes('[TFSPR-REQ:')); assert.ok(!text.includes('[TFSPR-HOME:'))
    assert.ok(!w.fo.homeB.entries.some((e: any) => String(e.text).startsWith(REPORT_MARK)), 'never another Bot\'s Home Chat')
    // The review itself is unchanged by the report.
    assert.equal((await w.api.engine.get(b.requestId)).task, 'completed')
  } finally { w.close() }
})

// ---- §1 Home report unit ------------------------------------------------------------------------------------------------

function reporterRig(o: { enabled?: boolean } = {}) {
  const fo = fakeOrca(), store = new Map<string, any>()
  const storage = { get: async (k: string) => store.has(k) ? JSON.parse(JSON.stringify(store.get(k))) : null, set: async (k: string, v: any) => { store.set(k, JSON.parse(JSON.stringify(v))) } }
  const ctl = { enabled: o.enabled ?? true, handing: false, clock: Date.parse('2026-12-17T10:00:00Z') }
  const mk = () => createHomeReporter({ cli: fo.cli as any, storage, enabled: async () => ctl.enabled, handing: async () => ctl.handing, now: () => ctl.clock, timing: { firstDelayMs: 1, retryMs: 3, errorMs: 3, idleWaitMs: 60000 } })
  let seq = 900
  const task = (x: any = {}) => ({ requestId: G(seq++), botId: BOT_A, botName: 'PR 審核', mode: 'home', homeChatId: fo.homeA.id, prId: 42, homeReport: true, ...x })
  const sent = () => fo.calls.filter((c: any) => c.cmd === 'send')
  return { fo, store, ctl, mk, task, sent }
}
const settle = async (rep: any, id: string, states = ['sent', 'unknown', 'skipped', 'failed']) => { for (let i = 0; i < 300; i++) { const r = await rep.get(id); if (r && states.includes(r.state)) return r; await sleep(3) } return rep.get(id) }

test('Home report: skipped when not Home Chat, off at send time, off now, or no Home Chat; text never carries brief markers', async () => {
  const x = reporterRig()
  const rep = x.mk()
  try {
    assert.equal((await rep.queue(x.task({ mode: 'direct' }), 't')).code, 'not_home')
    assert.equal((await rep.queue(x.task({ homeReport: false }), 't')).code, 'off')
    assert.equal((await rep.queue(x.task({ homeChatId: '' }), 't')).code, 'no_home')
    x.ctl.enabled = false
    const t = x.task(); await rep.queue(t, 't')
    assert.equal((await settle(rep, t.requestId)).code, 'off')
    assert.equal(x.sent().length, 0)
    const text = reportText({ requestId: G(1), prId: 42, reviewKind: 'rereview', chatId: G(2), reuseCount: 2 }, { phase: 'final', review: { conclusion: 'changes_required', issues: [{ severity: 'high', title: 'A' }, { severity: 'low', title: 'B' }, { severity: 'critical', title: 'C' }] } }, 3)
    assert.ok(text.startsWith(REPORT_MARK)); assert.ok(text.includes('第 3 輪')); assert.ok(text.includes('需要修正')); assert.ok(text.includes('需要修正｜嚴重 1、高 1、中 0、低 1（共 3 項）')); assert.ok(text.includes('重點：[嚴重] C；[高] A；[低] B')); assert.ok(text.includes('（接續第 2 次）｜Request ID：' + G(1)))
    assert.ok(text.indexOf('[嚴重] C') < text.indexOf('[高] A'), 'most severe first'); assert.ok(!/\[TFSPR-(REQ|HOME):/.test(text))
  } finally { rep.stop() }
})

test('Home report: once per request ID; waits while Home Chat is busy or handing over; never to a changed Home Chat', async () => {
  const x = reporterRig()
  const rep = x.mk()
  try {
    const t = x.task()
    x.fo.homeA.state = 'working'
    await rep.queue(t, 'hello'); await rep.queue(t, 'hello')
    await sleep(30)
    assert.equal(x.sent().length, 0, 'not while Home Chat works'); assert.equal((await rep.get(t.requestId)).state, 'waiting')
    x.fo.homeA.state = 'done'; x.ctl.handing = true
    await sleep(30)
    assert.equal(x.sent().length, 0, 'not while a hand-over of the same Bot runs')
    x.ctl.handing = false
    const r = await settle(rep, t.requestId)
    assert.equal(r.state, 'sent'); assert.equal(x.sent().length, 1); assert.equal(x.sent()[0].args.sessionId, x.fo.homeA.id)
    assert.equal(r.text, undefined, 'the text is not kept after it ended')
    await rep.queue(t, 'hello'); await sleep(20)
    assert.equal(x.sent().length, 1, 'a second queue of the same request changes nothing')
    // The Bot's Home Chat is another one now: skipped, never sent to the other chat.
    const u = x.task({ homeChatId: G(777) })
    await rep.queue(u, 'x')
    assert.equal((await settle(rep, u.requestId)).code, 'home_changed'); assert.equal(x.sent().length, 1)
  } finally { rep.stop() }
})

test('Home report: an unproven send is unknown and never resent; a send cut off by a restart becomes unknown', async () => {
  const x = reporterRig()
  const rep = x.mk()
  try {
    x.fo.faults.sendLostBefore = 1
    const t = x.task(); await rep.queue(t, 'x')
    const r = await settle(rep, t.requestId)
    assert.equal(r.state, 'unknown'); await sleep(20); assert.equal(x.sent().length, 1, 'one attempt only')
    // Refused with effectsApplied:false: retried (bounded).
    x.fo.faults.sendRefused = 1
    const u = x.task(); await rep.queue(u, 'x')
    assert.equal((await settle(rep, u.requestId)).state, 'sent'); assert.equal(x.sent().length, 3)
  } finally { rep.stop() }
  // Restart while 'sending': the stored attempt is unknown and not repeated.
  const y = reporterRig()
  const id = G(950)
  y.store.set(REPORTS_KEY, { [id]: { requestId: id, botId: BOT_A, botName: '', homeChatId: y.fo.homeA.id, prId: 1, state: 'sending', at: '2026-12-17T10:00:00Z', updatedAt: '2026-12-17T10:00:00Z', attempts: 1, checks: 1, text: 'x' } })
  const rep2 = y.mk()
  try { await rep2.resume(); await sleep(20); assert.equal((await rep2.get(id)).state, 'unknown'); assert.equal(y.sent().length, 0) } finally { rep2.stop() }
})

// ---- §6–§9 update check ---------------------------------------------------------------------------------------------------
const rel = (version: string, x: any = {}) => ({ version, commit: 'c'.repeat(40), minimumOrca: '1.4.0', ...x })
const catalog = (releases: any[], extra: any[] = []) => ({ name: '人月外掛庫', plugins: [...extra, { id: PLUGIN_ID, name: 'TFS PR 清單', source: { url: REPO, path: PLUGIN_PATH }, releases }] })

test('pickRelease: only this plugin\'s published releases count; semver order; malformed or other plugins ignored', () => {
  const p = pickRelease(catalog([rel('0.9.9'), rel('0.10.0'), rel('0.9.10')]))
  assert.ok(p.ok); assert.equal((p as any).latest.version, '0.10.0', '0.10.0 > 0.9.10 > 0.9.9')
  // Another plugin with a higher version, a dev branch entry without commit, a pre-release: none of them count.
  const q = pickRelease(catalog([rel('0.9.1'), rel('0.9.5', { commit: 'dev' }), rel('1.0.0-beta.1'), { version: '0.9.6' }], [{ id: 'linkchain-corp.other', source: { url: REPO, path: 'plugins/other' }, releases: [rel('9.9.9')] }]))
  assert.equal((q as any).latest.version, '0.9.1')
  assert.equal(pickRelease({ plugins: [] }).ok, false)
  assert.equal((pickRelease({ plugins: [{ id: PLUGIN_ID, source: { url: 'https://github.com/someone/fork', path: PLUGIN_PATH }, releases: [rel('9.0.0')] }] }) as any).code, 'catalog_source')
  assert.equal((pickRelease(catalog([])) as any).code, 'no_release')
  assert.equal((pickRelease(null) as any).code, 'catalog_invalid')
  assert.deepEqual(updatePrefsOf(undefined), { enabled: true, notify: true, intervalMin: 60 })
  assert.equal(updatePrefsOf({ intervalMin: 45 }).intervalMin, 60, 'only the offered intervals')
  for (const n of [30, 60, 180, 360, 1440]) assert.equal(updatePrefsOf({ intervalMin: n }).intervalMin, n)
})

function checkerRig(o: { installed?: string; prefs?: Partial<UpdatePrefs>; store?: Map<string, any>; orca?: string } = {}) {
  const store = o.store ?? new Map<string, any>()
  const storage = { get: async (k: string) => store.has(k) ? JSON.parse(JSON.stringify(store.get(k))) : null, set: async (k: string, v: any) => { store.set(k, JSON.parse(JSON.stringify(v))) } }
  const ctl = { reply: { status: 200, headers: {} as any, body: JSON.stringify(catalog([rel('0.9.1')])) }, throw: '' as string, delay: 0, clock: Date.parse('2026-12-17T10:00:00Z'), prefs: { enabled: true, notify: true, intervalMin: 60, ...(o.prefs || {}) } }
  const fetches: any[] = [], notes: any[] = [], views: any[] = []
  const c = createUpdateChecker({
    installed: o.installed ?? '0.9.1', storage, prefs: () => ctl.prefs, orcaVersion: async () => o.orca ?? '1.4.311',
    notify: async (title, body) => { notes.push({ title, body }); return { delivered: true } }, notifyUnavailable: () => '', changed: v => views.push(v),
    fetchText: async (url, opt) => { fetches.push({ url, opt }); if (ctl.delay) await sleep(ctl.delay); if (ctl.throw) throw Object.assign(new Error(ctl.throw), { code: ctl.throw }); return ctl.reply },
    now: () => ctl.clock, timing: { startDelayMs: 100000 },
  })
  return { c, ctl, fetches, notes, views, store }
}

test('update check: newer release → available + one notification with the agreed text; never twice for the same version', async () => {
  const x = checkerRig()
  try {
    x.ctl.reply.body = JSON.stringify(catalog([rel('0.9.1'), rel('0.9.2')]))
    const v = await x.c.checkNow()
    assert.equal(v.hasUpdate, true); assert.equal(v.latest, '0.9.2'); assert.equal(v.status, 'available'); assert.equal(v.statusText, '有新版本')
    assert.equal(x.fetches.length, 1); assert.equal(x.fetches[0].url, CATALOG_URL)
    assert.deepEqual(x.notes, [{ title: 'TFS PR Browser 有新版本', body: 'v0.9.2 已發布，目前安裝版本為 v0.9.1，請前往 ORCA 外掛管理更新。' }])
    await x.c.checkNow()
    assert.equal(x.notes.length, 1, 'same version: no second notification')
  } finally { x.c.stop() }
  // After a restart (same storage): still notified once, the hint is shown from the stored result right away.
  const y = checkerRig({ store: x.store })
  try {
    const v0 = await y.c.status()
    assert.equal(v0.hasUpdate, true, 'shown after restart before any new check')
    y.ctl.reply.body = JSON.stringify(catalog([rel('0.9.2')]))
    await y.c.checkNow(); assert.equal(y.notes.length, 0)
    // A higher version is notified again.
    y.ctl.reply.body = JSON.stringify(catalog([rel('0.9.2'), rel('0.10.0')]))
    await y.c.checkNow(); assert.equal(y.notes.length, 1); assert.ok(y.notes[0].body.startsWith('v0.10.0 已發布'))
  } finally { y.c.stop() }
  // Updated (installed is now the latest): no hint, no notification.
  const z = checkerRig({ store: x.store, installed: '0.10.0' })
  try {
    z.ctl.reply.body = JSON.stringify(catalog([rel('0.10.0')]))
    const v = await z.c.checkNow(); assert.equal(v.hasUpdate, false); assert.equal(v.status, 'latest'); assert.equal(z.notes.length, 0)
  } finally { z.c.stop() }
})

test('update check: failures keep the last good result; rate limit waits; notify off; a release needing a newer Orca is not "available"', async () => {
  const x = checkerRig()
  try {
    x.ctl.reply.body = JSON.stringify(catalog([rel('0.9.3')]))
    await x.c.checkNow()
    x.ctl.throw = 'timeout'
    let v = await x.c.checkNow()
    assert.equal(v.lastError!.code, 'timeout'); assert.equal(v.hasUpdate, true, 'the last successful result stays'); assert.equal(v.latest, '0.9.3')
    x.ctl.throw = ''
    x.ctl.reply = { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(x.ctl.clock / 1000) + 7200) }, body: '' }
    v = await x.c.checkNow()
    assert.equal(v.lastError!.code, 'rate_limited'); assert.ok(v.nextAt >= x.ctl.clock + 7200 * 1000 - 1000, 'next check after the reset')
    x.ctl.reply = { status: 500, headers: {}, body: '' }
    assert.equal((await x.c.checkNow()).lastError!.code, 'http')
    x.ctl.reply = { status: 200, headers: {}, body: '{oops' }
    assert.equal((await x.c.checkNow()).lastError!.code, 'invalid_json')
  } finally { x.c.stop() }
  const n = checkerRig({ prefs: { notify: false } })
  try { n.ctl.reply.body = JSON.stringify(catalog([rel('0.9.4')])); const v = await n.c.checkNow(); assert.equal(v.hasUpdate, true); assert.equal(n.notes.length, 0); assert.equal(runtimeOf(n.store.get(RUNTIME_KEY)).notified, null) } finally { n.c.stop() }
  const o = checkerRig({ orca: '1.4.311' })
  try { o.ctl.reply.body = JSON.stringify(catalog([rel('0.9.5', { minimumOrca: '1.5.0' })])); const v = await o.c.checkNow(); assert.equal(v.hasUpdate, false); assert.equal(v.needsOrca, true); assert.equal(o.notes.length, 0) } finally { o.c.stop() }
  const dev = checkerRig({ installed: '0.9.2' })
  try { dev.ctl.reply.body = JSON.stringify(catalog([rel('0.9.1')])); const v = await dev.c.checkNow(); assert.equal(v.hasUpdate, false); assert.equal(v.ahead, true, 'a dev install newer than the catalog'); assert.equal(dev.notes.length, 0) } finally { dev.c.stop() }
})

test('update check: one request at a time; off → no timer; start is idempotent; nothing but the catalog URL is fetched', async () => {
  const x = checkerRig()
  try {
    x.ctl.delay = 20
    const [a, b] = await Promise.all([x.c.checkNow(), x.c.checkNow()])
    assert.equal(x.fetches.length, 1, 'never two requests at once'); assert.equal(a.latest, b.latest)
    await x.c.start(); await x.c.start()
    assert.ok(x.c.view().nextAt > 0)
    x.ctl.prefs = { ...x.ctl.prefs, enabled: false }
    x.c.configure({ enabled: true, notify: true, intervalMin: 60 })
    assert.equal(x.c.view().nextAt, 0)
    assert.ok(x.fetches.every(f => f.url === CATALOG_URL && !/tfs|token|bot/i.test(JSON.stringify(f.opt))))
  } finally { x.c.stop() }
  const off = checkerRig({ prefs: { enabled: false } })
  try { await off.c.start(); await sleep(10); assert.equal(off.fetches.length, 0); assert.equal(off.c.view().status, 'disabled') } finally { off.c.stop() }
})
// ---- v0.9.2 a continued chat re-reads SOUL.md and MEMORY.md (brief revision 2) -----------------------------------------
test('v0.9.2 brief: only a revision-2 continuation asks to re-read SOUL.md and MEMORY.md; earlier revisions keep their text', () => {
  const base: any = { requestId: G(123), prId: 42, prUrl: BASE + '/p/_git/r/pullrequest/42', sha: 'a'.repeat(40), botId: BOT_A, botName: 'PR 審核', reviewKind: 'rereview', skill: { state: 'installed', version: '1.2.0' } }
  const cont = { previousRequestId: G(122), count: 1, limit: 0 }
  assert.ok(REREAD_TEXT.includes('SOUL.md') && REREAD_TEXT.includes('MEMORY.md'))
  assert.ok(reviewBrief({ ...base, briefRev: 2, continuation: cont }).includes(REREAD_TEXT))
  assert.ok(!reviewBrief({ ...base, briefRev: 1, continuation: cont }).includes(REREAD_TEXT), 'a v0.9.1 task keeps its exact brief')
  assert.ok(!reviewBrief({ ...base, briefRev: 2 }).includes(REREAD_TEXT), 'a new chat loads both files itself')
  assert.equal(reviewBrief({ ...base, briefRev: 2, continuation: cont }).replace(REREAD_TEXT + '\n', ''), reviewBrief({ ...base, briefRev: 1, continuation: cont }), 'nothing else changes')
})

test('v0.9.2 send: the continuation brief reaching the review chat asks to re-read SOUL.md and MEMORY.md (direct and Home Chat)', async () => {
  const w = await rig()
  const userTexts = (chatId: string, id: string) => w.fo.chats.get(chatId)!.entries.filter((e: any) => e.role === 'user' && e.text.includes('[TFSPR-REQ:' + id + ']')).map((e: any) => e.text)
  try {
    const a = await w.done(await w.send())
    assert.equal(a.briefRev, 2)
    assert.ok(userTexts(a.chatId, a.requestId).every((t: string) => !t.includes(REREAD_TEXT)), 'the first review: a new chat')
    const b = await w.done(await w.send())
    assert.equal(b.chatReuse, 'reused'); assert.equal(b.chatId, a.chatId)
    assert.ok(userTexts(b.chatId, b.requestId).some((t: string) => t.includes('接續審核') && t.includes(REREAD_TEXT)), 'direct continuation')
    // Home Chat forwards the same brief file unchanged to the named chat.
    await w.mode('home')
    const ask = await w.send()
    const r = ask.state === 'confirm' && ask.chatChoices ? await w.send({ chat: 'reuse', chatToken: ask.chatChoices.find((c: any) => c.chat === 'reuse').token }) : ask
    const h = await w.done(r)
    assert.equal(h.chatReuse, 'reused'); assert.equal(h.chatId, a.chatId)
    assert.ok(userTexts(h.chatId, h.requestId).some((t: string) => t.includes(REREAD_TEXT)), 'Home Chat continuation')
  } finally { w.close() }
})
test('v0.9.3 目前安裝版本：Worker 版本取自 orca-plugin.json，與 package.json、更新紀錄最新一版一致，worker.ts 不再寫死版本號', async () => {
  const read = (f: string) => readFileSync(new URL('../' + f, import.meta.url), 'utf8')
  const manifest = JSON.parse(read('orca-plugin.json')), pkg = JSON.parse(read('package.json')), notes = JSON.parse(read('WHATS_NEW.json'))
  const { VERSION } = await import('../src/worker')
  assert.equal(VERSION, manifest.version)
  assert.equal(pkg.version, manifest.version)
  assert.equal(notes.releases[0].version, manifest.version)
  assert.doesNotMatch(read('src/worker.ts'), /VERSION\s*(:\s*string\s*)?=\s*['"]\d/, 'no hand-kept version literal')
})
void BOT_B; void REUSE_SETTING

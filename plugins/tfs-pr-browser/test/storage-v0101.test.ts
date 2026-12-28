// v0.10.1 one Orca storage value stays under Orca's 262,144 byte limit: the shared cut (storage-fit.ts), the task list, both
// dispatch ledgers, and what is shown while a write fails. Data is fictional; nothing reaches TFS or a real Orca.
import { assert, test } from 'orca/testing'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fitEntries, fullerReplies, slimBody, slimReplies, storeBytes, STORAGE_BUDGET, STORAGE_LIMIT } from '../src/storage-fit'
import { TASKS_KEY } from '../src/review-tasks'
import { registerBotDispatch } from '../src/bot-dispatch'
import { createReviewHistory } from '../src/review-history'
import { setBase } from '../src/core'
import { parseConclusion, taskLabel, reviewSummary, shouldPollBot } from '../src/ui-helpers.js'
import { fakeOrca, finalLine, BOT_A } from './fake-orca'
import { BASE, harness, sleep } from './task-harness'
import { removeTemp } from './temp-dir'

const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8')
/** Orca storage as it is: a read gives a copy, a value over the limit is refused and the old one stays. */
class OrcaStore extends Map<string, unknown> {
  refused = 0; failAll = false
  get(k: string): any { const v = super.get(k); return v === undefined ? v : JSON.parse(JSON.stringify(v)) }
  set(k: string, v: unknown) { if (this.failAll) throw new Error('disk error'); if (size(v) > STORAGE_LIMIT) { this.refused++; throw new Error('value exceeds 262144 bytes') } return super.set(k, v) }
}
const REPLY = '🔴 審核未通過\n此版本仍有問題需要修正\n🔴 嚴重：0　🟠 高：1　🟡 中：2　🔵 低：0\n問題總數：3\n' + '說明文字'.repeat(260)
const T0 = Date.parse('2026-12-12T10:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()
/** A finished task (or ledger record) of `minutes` ago, about 5 KB as in the reported case. */
const old = (n: number, minutes: number, extra: any = {}) => { const id = randomUUID(), at = iso(T0 - minutes * 60000); return { comm: 2, requestId: id, prKey: 'c|p|r|' + n, prId: n, prUrl: BASE + '/p/_git/r/pullrequest/' + n, sha: 'a'.repeat(40), botId: BOT_A, botName: 'PR 審核', mode: 'direct', snapshot: { botId: BOT_A, agent: 'claude' }, reviewKind: 'initial', chatMode: 'review',
  state: 'accepted', task: 'completed', seq: 9, at, updatedAt: at, savedAt: at, taskNote: 'x'.repeat(900), attempts: { launch: 1, send: 1, errors: 0, reads: 1 }, replies: [{ id: 'r' + n, requestId: id, phase: 'completed', at, body: REPLY }], ...extra } as any }
const byId = (list: any[]) => Object.fromEntries(list.map(t => [t.requestId, t]))
/** Finished tasks filling the value up to just under Orca's limit (the reported state: 53 tasks, 260,006 bytes). */
function nearlyFull(extra: any = {}) {
  const list: any[] = []
  for (let i = 0; ; i++) { const t = old(1000 + i, 60 + i, extra); if (size(byId([...list, t])) > STORAGE_LIMIT - 500) break; list.push(t) }
  return list
}

test('v0.10.1 fit: unchanged under the budget; then the oldest lose reply text first, and only then are dropped; protected records are never touched', () => {
  const few = [old(1, 1), old(2, 2)].map(t => [t.requestId, t] as [string, any])
  assert.equal(fitEntries(few, () => false), few)
  assert.equal(storeBytes(few), size(Object.fromEntries(few)) + 1, 'counted as UTF-8 JSON, never less than Orca counts')
  const list = nearlyFull().map(t => [t.requestId, t] as [string, any]), before = JSON.stringify(list)
  const kept = fitEntries(list, () => false)
  assert.ok(size(Object.fromEntries(kept)) <= STORAGE_BUDGET)
  assert.equal(kept.length, list.length, 'cutting text was enough: nothing dropped')
  assert.equal(kept[0][1].replies[0].body, REPLY, 'the newest keeps its text'); assert.equal(kept.at(-1)![1].replies[0].trimmed, true)
  assert.equal(JSON.stringify(list), before, 'the given records are not modified')
  const small = fitEntries(list, (_, k) => k === list.at(-1)![0], 60000)
  assert.ok(size(Object.fromEntries(small)) <= 60000); assert.equal(small.at(-1)![0], list.at(-1)![0]); assert.equal(small.at(-1)![1].replies[0].body, REPLY)
  assert.deepEqual(small.slice(0, -1).map(e => e[0]), list.slice(0, small.length - 1).map(e => e[0]), 'the newest stay')
  assert.equal(fitEntries(list, () => true).length, list.length, 'all protected: left as is')
})

test('v0.10.1 a cut reply still gives the same conclusion, counts and total, in the panel and in the history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tfspr-fit-'))
  try {
    const history = createReviewHistory(join(dir, 'history'))
    for (const body of [REPLY, '**🟢 審核通過**\n\n' + '沒有問題。'.repeat(300), '⚪ 無法完成審核\n無法讀取差異\n' + '細節'.repeat(400), '一般回覆\n' + '內容'.repeat(400)]) {
      const cut = slimBody(body)
      assert.ok(cut.length < 400); assert.deepEqual(parseConclusion(cut), parseConclusion(body))
      const seen = [body, cut].map(b => { const t = old(7, 1); t.replies[0].body = b; assert.equal(history.ingest(t, 'test'), true); const r: any = history.query({ requestId: t.requestId })[0]; return [r.verdict, r.counts, r.total] })
      assert.deepEqual(seen[1], seen[0])
    }
  } finally { removeTemp(dir) }
  const short = [{ id: 'a', body: '已接單' }]
  assert.equal(slimReplies(short), short)
  const full = [{ id: 'a', phase: 'completed', body: REPLY }], cut = slimReplies(full)
  assert.equal(slimReplies(cut), cut); assert.deepEqual(fullerReplies(cut, full), full); assert.equal(fullerReplies(full, cut), full)
})

test('v0.10.1 the reported case: a full task list no longer keeps a result from being saved', async () => {
  const store = new OrcaStore(), list = nearlyFull(), waiting = old(900, 9000, { task: 'needs_attention', taskCode: 'chat_missing', watch: false, savedAt: undefined })
  list.pop(); list.pop()
  store.set(TASKS_KEY, byId([...list, waiting]))
  assert.ok(size(store.get(TASKS_KEY)) > 240000)
  const h = harness({ storage: store })
  try {
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t.requestId, 42, {}, REPLY)), 5)
    const t = h.task()
    await h.engine.enqueue(t)
    await h.until(t.requestId, x => x.task === 'completed')
    assert.equal(h.record(t.requestId).botState, 'completed', 'in the review history')
    assert.equal(store.refused, 0)
    const all: any = store.get(TASKS_KEY)
    assert.ok(size(all) <= STORAGE_BUDGET)
    assert.equal(all[waiting.requestId].replies[0].body, REPLY, 'an unfinished task is never cut, however old')
    assert.equal(h.engine.saveIssue(t.requestId), undefined)
    const d: any = await h.engine.diagnostics(); assert.equal(d.storage.limit, STORAGE_LIMIT); assert.equal(d.storage.unsaved, 0)
  } finally { h.done() }
})

test('v0.10.1 a write that fails is shown, retried with growing delays, and saved once there is room; nothing is sent again', async () => {
  const store = new OrcaStore(), h = harness({ storage: store, timing: { errorBaseMs: 20, errorMaxMs: 80 } })
  try {
    let req: any
    h.orca.onBrief = (_c, r) => { req = r }
    const t = h.task()
    await h.engine.enqueue(t)
    await h.until(t.requestId, x => x.task === 'reviewing' || x.task === 'sent')
    // Unfinished tasks alone fill the storage: they are never removed, so the write has to fail.
    const mine = (store.get(TASKS_KEY) as any)[t.requestId], open = nearlyFull({ task: 'needs_attention', taskCode: 'chat_missing', watch: false })
    open.pop(); Map.prototype.set.call(store, TASKS_KEY, { ...byId(open), ...byId([mine]), pad: { requestId: 'pad', task: 'needs_attention', updatedAt: iso(T0), text: 'x'.repeat(12000) } })
    assert.ok(size(store.get(TASKS_KEY)) > STORAGE_LIMIT)
    h.orca.answer(req, finalLine(t.requestId, 42))
    for (let i = 0; i < 1000 && (h.engine.saveIssue(t.requestId)?.count ?? 0) < 3; i++) await sleep(3)
    const issue = h.engine.saveIssue(t.requestId)!
    assert.equal(issue.code, 'storage_full'); assert.ok(issue.count >= 3); assert.match(issue.message, /儲存空間不足.*尚未保存/)
    assert.equal(Object.keys(store.get(TASKS_KEY) as any).length, open.length + 2, 'nothing unfinished was removed')
    const from = issue.count; await sleep(200)
    assert.ok(h.engine.saveIssue(t.requestId)!.count - from <= 4, 'retries slow down')
    // A new review cannot be stored: refused with the reason, never sent, no leftover issue.
    const other = h.task(43)
    await assert.rejects(h.engine.enqueue(other), (e: any) => e.code === 'storage_full' && /未建立新的審核/.test(e.message))
    assert.equal(h.engine.saveIssue(other.requestId), undefined)
    Map.prototype.set.call(store, TASKS_KEY, byId([mine]))
    await h.until(t.requestId, x => x.task === 'completed')
    assert.equal(h.engine.saveIssue(t.requestId), undefined); assert.equal(h.orca.count('send'), 1)
  } finally { h.done() }
})

test('v0.10.1 after a restart a failed write of one task does not stop the others from continuing', async () => {
  const store = new OrcaStore(), h = harness({ storage: store })
  try {
    const a = old(1, 5, { task: 'reviewing' }), b = old(2, 6, { task: 'reviewing' })
    store.set(TASKS_KEY, byId([a, b])); store.failAll = true
    assert.equal(await h.engine.resume(), 2)
    assert.equal(h.engine.saveIssue(a.requestId)!.code, 'storage_write'); assert.ok(h.engine.saveIssue(b.requestId))
    assert.equal((await h.engine.diagnostics() as any).scheduled, 2)
  } finally { h.done() }
})

test('v0.10.1 both dispatch ledgers stay under the limit; a running task keeps its record; a failed write reaches the panel but is never stored', async () => {
  setBase(BASE)
  const G = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
  const row: any = { key: 'c|' + G(1) + '|' + G(11) + '|42', collection: 'c', id: 42, projectId: G(1), repoId: G(11), status: 'active', draft: false, web: BASE + '/' + G(1) + '/_git/' + G(11) + '/pullrequest/42', sourceCommit: 'a'.repeat(40), targetCommit: 'b'.repeat(40) }
  const root = mkdtempSync(join(tmpdir(), 'tfspr-led-')), store = new OrcaStore(), handlers = new Map<string, any>(), fo = fakeOrca()
  const list = nearlyFull(); list.splice(-7)
  // The oldest record is of a task the engine still has open; another one only looks open (its last mirror write failed).
  const open = old(900, 9000, { task: 'needs_attention', taskCode: 'chat_missing', watch: false }), stale = old(901, 9001, { task: 'reviewing' })
  // Requests of the old relay (no comm): one may still get its answer within 24 hours, one is past that, one has its final answer, one is not accepted yet.
  const relay = (n: number, hours: number, phase: string, state = 'accepted') => { const e = old(n, hours * 60, { state, task: undefined, savedAt: undefined }); delete e.comm; e.replies[0].phase = phase; return e }
  const records = [...list, relay(902, 23, 'reviewing'), relay(903, 25, 'reviewing'), relay(904, 23, 'completed'), relay(905, 25, 'accepted', 'sending'), open, stale]
  store.set('dispatchLedger', Object.fromEntries(records.map(e => [e.prKey, e])))
  store.set('dispatchBotLedger', Object.fromEntries(records.map(e => [JSON.stringify([e.prKey, e.botId]), e])))
  store.set(TASKS_KEY, byId([open, { ...stale, task: 'completed', seq: 10 }]))
  const settings = new Map<string, any>([['dispatchSettings.v1', { mode: 'direct', model: '', effort: '', rev: 1 }], ['dispatchBot', BOT_A]])
  const orca: any = { panels: { handle: (n: string, f: any) => handlers.set(n, f) }, storage: { get: async (k: string) => JSON.parse(JSON.stringify(store.get(k) ?? null)), set: async (k: string, v: unknown) => { store.set(k, JSON.parse(JSON.stringify(v))) } } }
  const dispatcher: any = { history: createReviewHistory(join(root, 'history')), result: () => null, replies: () => [], tracking: () => null, withdraw: () => false, relayStatus: () => ({ running: false }) }
  const api: any = registerBotDispatch(orca, { findRow: k => k === row.key ? row : undefined, fetchFresh: async () => ({ ...row }) }, { dispatcher, cli: fo.cli, autoStart: false, now: () => T0, sleep: async () => { await sleep(2) }, briefDir: join(root, 'briefs'),
    taskTiming: { waitSeconds: 1, pollMs: 1, readFirstMs: 1, readMaxMs: 5, errorBaseMs: 1, errorMaxMs: 5, sendCheckMs: 1, verifyMs: 1, watchMs: 2 },
    settings: { get: async k => settings.get(k) ?? null, set: async (k, v) => { settings.set(k, v) } } })
  try {
    const sent = await handlers.get('dispatch.send')({ key: row.key, botId: BOT_A })
    assert.equal(sent.state, 'accepted', JSON.stringify(sent))
    const id = sent.entry.requestId
    // A write of the running task fails: the status answer says so, the stored records do not carry it.
    store.failAll = true
    for (let i = 0; i < 1000 && !api.engine.saveIssue(id); i++) { await handlers.get('dispatch.resume')({ requestId: id }).catch(() => {}); await sleep(2) }
    const shown = (await handlers.get('dispatch.status')({ keys: [row.key] }))[row.key]
    assert.equal(shown.saveError.code, 'storage_write')
    store.failAll = false
    fo.answer([...fo.reqs.values()].find((x: any) => x.text.includes(id))!, finalLine(id, 42, {}, REPLY))
    for (let i = 0; i < 2000 && (await api.engine.get(id))?.task !== 'completed'; i++) await sleep(2)
    for (let i = 0; i < 500 && (store.get('dispatchLedger') as any)[row.key].task !== 'completed'; i++) await sleep(2)
    assert.equal(store.refused, 0)
    for (const name of ['dispatchLedger', 'dispatchBotLedger']) {
      const all: any = store.get(name), one = (n: number) => Object.values<any>(all).find(e => e.prId === n)
      assert.ok(size(all) <= STORAGE_BUDGET, name + ' ' + size(all))
      assert.equal(one(42).task, 'completed'); assert.equal(JSON.stringify(all).includes('saveError'), false)
      assert.equal(one(900).replies[0].body, REPLY, 'the engine still has it open'); assert.equal(one(901).replies[0].trimmed, true, 'finished as the engine knows')
      assert.equal(one(902).replies[0].body, REPLY, 'the old relay may still answer'); assert.equal(one(905).replies[0].body, REPLY, 'still being sent')
      assert.equal(one(903).replies[0].trimmed, true, 'no answer after 24 hours'); assert.equal(one(904).replies[0].trimmed, true, 'already answered')
    }
    assert.equal((await handlers.get('dispatch.status')({ keys: [row.key] }))[row.key].saveError, undefined)
  } finally { api.engine.stop(); removeTemp(root) }
})

test('v0.10.1 panel: a failed write reads 存檔失敗 instead of 等待結果, and polling goes on; a finished task never shows it', () => {
  const saveError = { at: iso(T0), since: iso(T0), code: 'storage_full', message: '外掛儲存空間不足', count: 3 }
  const e = old(1, 1, { task: 'awaiting_result', savedAt: undefined, replies: [], saveError })
  assert.deepEqual([taskLabel(e)!.key, taskLabel(e)!.label, taskLabel(e)!.tone], ['unsaved', '存檔失敗', 'warn'])
  assert.equal(taskLabel({ ...e, recovering: true })!.key, 'unsaved'); assert.equal(taskLabel({ ...e, saveError: undefined })!.label, '等待結果')
  assert.equal(taskLabel({ ...e, task: 'completed' })!.key, 'completed')
  const s = reviewSummary(e, { key: e.prKey, web: e.prUrl, sourceCommit: e.sha }, null, T0)
  assert.equal(s.label, '存檔失敗'); assert.equal(s.note, '外掛儲存空間不足'); assert.equal(shouldPollBot(e, T0), true)
})

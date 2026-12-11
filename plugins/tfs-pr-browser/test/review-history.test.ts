import { assert, test } from 'orca/testing'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile, execFileSync } from 'node:child_process'
import { createReviewHistory, reviewHistoryStore } from '../src/review-history'
import { registerBotDispatch } from '../src/bot-dispatch'
import { cleanupRelay } from '../src/dispatch'

const id = (n: number) => '00000000-1111-4111-8111-' + String(n).padStart(12, '0')
const bot = id(99), url = 'https://tfs.example.com/tfs/DefaultCollection/p/_git/r/pullrequest/42'
const time = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString()
const entry = (n: number, extra: any = {}) => ({ requestId: id(n), prId: 42, prKey: 'c|p|r|42', prUrl: url, botId: bot, botName: 'Bot', sha: 'a'.repeat(40), targetSha: 'b'.repeat(40), state: 'accepted', messageId: 'msg_' + n, at: time(n), updatedAt: time(n), ...extra })
const reply = (n: number, phase: string, at: number, extra: any = {}) => ({ requestId: id(n), id: 'reply_' + n + '_' + at, phase, at: time(at), ...extra })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'tfspr-history-')), dir = join(root, 'review-history')
  return { root, dir, h: createReviewHistory(dir), close: () => rmSync(root, { recursive: true, force: true }) }
}

test('history: three sends of identical PR/Bot/commits remain independent; duplicate and older reports never replace latest task', () => {
  const f = fixture()
  try {
    for (const n of [1, 2, 3]) f.h.ingest(entry(n))
    const e = entry(1, { replies: [reply(1, 'completed', 8, { body: '審核未通過\n高：2、低：1' })] })
    f.h.ingest(e); f.h.ingest(e)
    const records = f.h.query({ prUrl: url, botId: bot, sourceSha: 'a'.repeat(40), targetSha: 'b'.repeat(40) })
    assert.equal(records.length, 3); assert.equal(records[0].requestId, id(3))
    assert.equal(records[0].botState, 'unknown'); assert.equal(records[0].issueTotal, null)
    assert.equal(records[2].legacyReplies.length, 1); assert.equal(records[2].legacyCounts.high, 2)
    assert.equal(records[2].issues, null); assert.equal(records[2].reviewedSourceSha, null)
    assert.equal(records[2].completedAt, null); assert.equal(records[2].resultReceivedAt, time(8))
    assert.equal(f.h.query({ requestId: id(1), reviewedSourceSha: 'a'.repeat(40) }).length, 0)
  } finally { f.close() }
})

test('history: timeout is distinct from Bot failure, late real final replaces timeout, final never regresses', () => {
  const f = fixture()
  try {
    f.h.ingest(entry(1, { replies: [reply(1, 'failed', 3, { system: 'timeout' })] }))
    assert.equal(f.h.query({ requestId: id(1) })[0].botState, 'timeout')
    f.h.ingest(entry(1, { replies: [reply(1, 'reviewing', 4)] }))
    assert.equal(f.h.query({ requestId: id(1) })[0].botState, 'timeout')
    f.h.ingest(entry(1, { replies: [reply(1, 'completed', 5, { body: '審核通過' })] }))
    f.h.ingest(entry(1, { replies: [reply(1, 'needs_confirmation', 6)] }))
    f.h.ingest(entry(1, { replies: [reply(1, 'failed', 2)] }))
    const r = f.h.query({ requestId: id(1) })[0]
    assert.equal(r.botState, 'completed'); assert.equal(r.verdict, 'passed'); assert.equal(r.failureReason, null)
    f.h.ingest(entry(2, { replies: [reply(2, 'failed', 7)] }))
    const failed = f.h.query({ requestId: id(2) })[0]
    assert.equal(failed.botState, 'failed'); assert.equal(failed.failureReason, 'bot_reported_failure'); assert.equal(failed.issueTotal, null)
    f.h.ingest(entry(3, { state: 'unknown', reason: 'interrupted' }))
    assert.equal(f.h.query({ requestId: id(3) })[0].failureReason, 'dispatch_unknown')
  } finally { f.close() }
})

test('history: validates request identity, filters foreign reports, never persists code or credentials from replies', () => {
  const f = fixture()
  try {
    f.h.ingest(entry(1, { replies: [reply(2, 'completed', 2), reply(1, 'completed', 3, { body: '審核未通過\n高：1\nsecret-PAT code contents', apiKey: 'secret-PAT' })], password: 'secret-PAT' }))
    f.h.ingest(entry(1, { prUrl: url.replace('/42', '/43') }))
    const r = f.h.query({ requestId: id(1) })[0]
    assert.equal(r.prUrl, url); assert.equal(r.legacyReplies.length, 1)
    const all = JSON.stringify(r) + readFileSync(join(f.dir, 'records', id(1) + '.json'), 'utf8')
    assert.equal(all.includes('secret-PAT'), false); assert.equal(all.includes('code contents'), false)
    assert.equal(f.h.diagnostics().pending, 0); assert.equal(f.h.diagnostics().conflicts, 1)
    writeFileSync(join(f.dir, 'records', id(1) + '.json'), '{broken')
    assert.equal(f.h.query({ requestId: id(1) })[0].prUrl, url)
  } finally { f.close() }
})

test('history: relay migration is repeatable, retains originals, imports failures/queue/tracking and rejects ambiguous identities', () => {
  const f = fixture(), relay = join(f.root, 'relay-v4')
  const put = (sub: string, name: string, value: any) => { mkdirSync(join(relay, sub), { recursive: true }); writeFileSync(join(relay, sub, name + '.json'), JSON.stringify(value)) }
  try {
    put('done', id(1), entry(1)); put('results', id(1), { requestId: id(1), state: 'accepted', messageId: 'msg_1', at: time(1) })
    put('replies', 'msg_1', [reply(1, 'completed', 4, { body: '審核未通過\n嚴重：0、高：2、中：0、低：1' })])
    put('queue', id(2), entry(2, { state: 'queued' }))
    put('tracking', id(3), entry(3, { sentAt: time(3), state: 'error' }))
    put('done', id(4), entry(4)); put('results', id(4), { requestId: id(5), state: 'accepted' })
    const a = f.h.migrateRelay(relay), b = f.h.migrateRelay(relay)
    assert.equal(a.imported, 3); assert.equal(a.unassociated, 1); assert.equal(b.imported, 3)
    const list = f.h.query({ prUrl: url }); assert.equal(list.length, 3)
    assert.equal(f.h.query({ requestId: id(1) })[0].issueTotal, 3)
    assert.equal(f.h.query({ requestId: id(2) })[0].botState, 'unknown')
    assert.equal(f.h.query({ requestId: id(3) })[0].botState, 'unknown')
    assert.equal(existsSync(join(relay, 'done', id(1) + '.json')), true)
  } finally { f.close() }
})

test('history: survives seven-day cleanup, process recreation/reinstall and rebuilding a damaged index; corrupt records isolated and recovered', () => {
  const f = fixture(), relay = join(f.root, 'relay-v4')
  try {
    f.h.ingest(entry(1)); f.h.ingest(entry(2)); f.h.query({ prUrl: url })
    mkdirSync(join(relay, 'results'), { recursive: true })
    writeFileSync(join(relay, 'results', id(1) + '.json'), JSON.stringify({ state: 'accepted', at: time(1) }))
    cleanupRelay(relay, Date.parse(time(1)) + 8 * 86400000)
    assert.equal(existsSync(join(f.dir, 'records', id(1) + '.json')), true)
    writeFileSync(join(f.dir, 'records', id(1) + '.json'), '{broken')
    // An unrecoverable single legacy record must not hide its neighbours.
    writeFileSync(join(f.dir, 'records', id(9) + '.json'), '{broken')
    const restarted = createReviewHistory(f.dir)
    assert.equal(restarted.query({ prUrl: url }).length, 2)
    assert.equal(restarted.query({ requestId: id(9) }).length, 0)
    assert.equal(restarted.rebuildIndex(), true)
    assert.equal(restarted.query({ prKey: 'c|p|r|42' }).length, 2)
    assert.equal(restarted.query({ requestId: id(1) })[0].requestId, id(1))
  } finally { f.close() }
})

test('history: write failure leaves retryable work; disk pending survives restart and live writer lock prevents overwrites', () => {
  const f = fixture()
  try {
    writeFileSync(f.dir, 'blocked')
    assert.equal(f.h.ingest(entry(1)), false)
    assert.equal(f.h.diagnostics().pending, 1)
    rmSync(f.dir); assert.equal(f.h.retry(), true)
    assert.equal(f.h.query({ requestId: id(1) }).length, 1)
    writeFileSync(join(f.dir, 'writer.lock'), String(process.pid))
    f.h.ingest(entry(2)); assert.equal(f.h.diagnostics().pending, 1)
    rmSync(join(f.dir, 'writer.lock'))
    const restarted = createReviewHistory(f.dir)
    assert.equal(restarted.query({ prUrl: url }).length, 2)
    assert.equal(restarted.diagnostics().pending, 0)
    writeFileSync(join(f.dir, 'writer.lock'), '99999999')
    restarted.ingest(entry(3))
    assert.equal(restarted.query({ requestId: id(3) }).length, 1)
  } finally { f.close() }
})

test('history: independent Node writers merge same-request phases without corrupting records or indexes', async () => {
  const f = fixture()
  try {
    f.h.ingest(entry(1))
    const script = join(f.root, 'writer.cjs')
    writeFileSync(script, 'const store=(' + reviewHistoryStore.toString() + ')(process.argv[2]);store.ingest(JSON.parse(process.argv[3]));')
    const node = execFileSync('C:/Windows/System32/where.exe', ['node.exe'], { encoding: 'utf8' }).split(/\r?\n/).find(s => existsSync(s.trim()))!.trim()
    const run = (n: number) => new Promise<number>(resolve => execFile(node, [script, f.dir, JSON.stringify(entry(1, { replies: [reply(1, n === 8 ? 'completed' : 'reviewing', n)] }))], { windowsHide: true }, (e: any) => resolve(e ? 1 : 0)))
    const codes = await Promise.all([3, 4, 5, 6, 7, 8].map(run))
    assert.equal(codes.every(c => c === 0), true)
    f.h.retry()
    const r = f.h.query({ requestId: id(1) })[0]
    assert.equal(r.legacyReplies.length, 6); assert.equal(r.botState, 'completed')
    assert.equal(f.h.query({ prUrl: url }).length, 1); assert.equal(f.h.diagnostics().pending, 0)
  } finally { f.close() }
})


test('history: both capped storage ledgers migrate before a save and query; duplicate request IDs merge without TFS reads', async () => {
  const f = fixture(), handlers = new Map<string, any>()
  try {
    const store = new Map<string, any>([['dispatchLedger', { key: entry(1) }], ['dispatchBotLedger', { one: entry(1), two: entry(2) }]])
    const orca: any = { panels: { handle: (k: string, fn: any) => handlers.set(k, fn) }, storage: { get: async (k: string) => store.get(k) } }
    let migrations = 0, fetches = 0
    const dispatcher: any = { history: f.h, migrateHistory: () => { migrations++ } }
    registerBotDispatch(orca, { findRow: () => undefined, fetchFresh: async () => { fetches++; throw new Error('unexpected TFS call') } }, { dispatcher })
    const records = await handlers.get('reviewHistory.query')({ prUrl: url })
    assert.equal(records.length, 2); assert.equal(fetches, 0); assert.equal(migrations, 1)
    assert.equal(store.get('dispatchLedger').key.requestId, id(1))
    assert.equal(records.find((r: any) => r.requestId === id(1)).sources.length, 2)
  } finally { f.close() }
})

test('history: remaining result/reply files merge only through a known dispatch identity', () => {
  const f = fixture(), relay = join(f.root, 'relay-v4')
  try {
    f.h.ingest(entry(1)); f.h.ingest(entry(2))
    mkdirSync(join(relay, 'results'), { recursive: true }); mkdirSync(join(relay, 'replies'))
    writeFileSync(join(relay, 'results', id(1) + '.json'), JSON.stringify({ requestId: id(1), state: 'accepted', messageId: 'msg_1', at: time(1) }))
    writeFileSync(join(relay, 'replies', 'msg_1.json'), JSON.stringify([reply(1, 'completed', 4)]))
    writeFileSync(join(relay, 'replies', 'msg_2.json'), JSON.stringify([reply(2, 'failed', 5)]))
    writeFileSync(join(relay, 'replies', 'msg_foreign.json'), JSON.stringify([reply(3, 'completed', 6)]))
    const migration = f.h.migrateRelay(relay)
    assert.equal(migration.imported, 2); assert.equal(migration.unassociated, 1)
    assert.equal(f.h.query({ requestId: id(1) })[0].botState, 'completed')
    assert.equal(f.h.query({ requestId: id(2) })[0].botState, 'failed')
    assert.equal(f.h.query({ requestId: id(3) }).length, 0)
  } finally { f.close() }
})


test('history: legacy total-only counts remain reliable without fabricating issues or severity counts', () => {
  const f = fixture()
  try {
    f.h.ingest(entry(1, { replies: [reply(1, 'completed', 3, { body: '審核未通過\n問題總數：7' })] }))
    const r = f.h.query({ requestId: id(1) })[0]
    assert.equal(r.issueTotal, 7); assert.equal(r.issueCounts, null); assert.equal(r.issues, null)
  } finally { f.close() }
})

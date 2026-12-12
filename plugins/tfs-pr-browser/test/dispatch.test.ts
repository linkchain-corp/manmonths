import { assert, test } from 'orca/testing'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReviewHistory } from '../src/review-history'
import { relayScript } from '../src/relay'
import { confirmReasons, createDispatcher, resolveCli, versionBelow, psQuote, subjectOf, cleanupRelay, phaseOf, type LedgerEntry } from '../src/dispatch'
import { registerBotDispatch } from '../src/bot-dispatch'
import { fakeOrca, finalLine } from './fake-orca'
import { setBase, parseBase, prIdOf, isReviewText, normalize } from '../src/core'

const BOT = 'fb43349b-d3ca-41ac-b7fb-3eb498845769'
const BASE_URL = 'https://tfs.example.com/tfs/DefaultCollection'
const URL42 = BASE_URL + '/p1/_git/r1/pullrequest/42'
setBase(BASE_URL)
// Spawn a real Node, never process.execPath: under Orca that can be the desktop app itself.
const node = () => execFileSync('C:/Windows/System32/where.exe', ['node.exe'], { encoding: 'utf8' }).split(/\r?\n/).map(s => s.trim()).find(s => s && existsSync(s))!
const runNode = (args: string[], env: NodeJS.ProcessEnv) => new Promise<number>(resolve => execFile(node(), args, { env, windowsHide: true, timeout: 30000 }, (e: any) => resolve(e ? (typeof e.code === 'number' ? e.code : 1) : 0)))
const cleanEnv = (extra: Record<string, string>) => { const env: NodeJS.ProcessEnv = { ...process.env, ...extra }; delete env.ORCA_CLI_COMMAND; if (!extra.ORCA_TERMINAL_HANDLE) delete env.ORCA_TERMINAL_HANDLE; return env }
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

// A stand-in Orca CLI: records each call and answers send / check / agent read / bot chats like the real one.
// FAKE_MAIL: mail for `check`; FAKE_AGENT: { chatId: { state, entries } | 'busy' } (absent = agent_unknown); FAKE_CHATS: bot chats.
const FAKE_CLI = `
const fs=require('node:fs');const args=process.argv.slice(2);const log=process.env.FAKE_LOG
const entry={args};const i=args.indexOf('--body-file');if(i>=0)entry.body=fs.readFileSync(args[i+1],'utf8')
fs.appendFileSync(log,JSON.stringify(entry)+'\\n')
const read=(f,d)=>{try{return JSON.parse(fs.readFileSync(f,'utf8'))}catch{return d}}
const out=v=>console.log(JSON.stringify(v))
if(args[0]==='orchestration'&&args[1]==='send'){
  const subject=args[args.indexOf('--subject')+1]||'',seqFile=log+'.seq',seq=read(seqFile,0)+1;fs.writeFileSync(seqFile,String(seq))
  // FAKE_ALERT_FAIL: 'refused' = Orca answers ok:false for reminders; 'silent' = the CLI dies without output (outcome unknown).
  if(subject.startsWith('[TFSPR 狀態提醒]')&&process.env.FAKE_ALERT_FAIL==='refused'){out({ok:false,error:{code:'bot_unavailable',message:'Bot is not reachable'}});process.exit(1)}
  if(subject.startsWith('[TFSPR 狀態提醒]')&&process.env.FAKE_ALERT_FAIL==='silent')process.exit(1)
  const pr=(/PR (\\d+)/.exec(subject)||[])[1]
  out({id:'req-'+seq,ok:true,result:{messageId:(subject.startsWith('[TFSPR 狀態提醒]')?'msg_alert':'msg_pr'+pr+'n')+seq,next:'delivered'}})
}
else if(args[0]==='orchestration'&&args[1]==='check')out({ok:true,result:{messages:process.env.FAKE_MAIL?read(process.env.FAKE_MAIL,[]):[]}})
else if(args[0]==='agent'&&args[1]==='read'){
  const id=args[2].replace('orca_session_id:',''),a=read(process.env.FAKE_AGENT||'',{})[id]
  if(a==='busy'){out({ok:false,error:{code:'runtime_unavailable',message:'Orca is starting'}});process.exit(1)}
  if(!a){out({ok:false,error:{code:'agent_unknown',message:'No agent orca_session_id:'+id+' on this Orca.'}});process.exit(1)}
  out({ok:true,result:{orcaSessionId:id,kind:'chat',entries:a.entries||[],limited:true,...(a.state?{state:a.state}:{})}})
}
else if(args[0]==='bot'&&args[1]==='chats')out({ok:true,result:{chats:read(process.env.FAKE_CHATS||'',[])}})
else {out({ok:false,error:{code:'unexpected',message:'unexpected'}});process.exit(1)}
`

const ID = (n: number) => '0000000' + n + '-1111-4111-8111-111111111111'
const CHAT = (n: number) => 'c0000000-0000-4000-8000-00000000000' + n
function relayFixture() {
  const root = mkdtempSync(join(tmpdir(), 'tfspr-relay-')), dir = join(root, 'relay')
  for (const d of ['queue', 'claimed', 'results']) mkdirSync(join(dir, d), { recursive: true })
  writeFileSync(join(root, 'relay.cjs'), relayScript())
  writeFileSync(join(root, 'fake-cli.cjs'), FAKE_CLI)
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ cli: [node(), join(root, 'fake-cli.cjs')], base: BASE_URL }))
  const log = join(root, 'cli.log'), mailFile = join(root, 'mail.json'), agentFile = join(root, 'agents.json'), chatsFile = join(root, 'chats.json')
  writeFileSync(mailFile, '[]'); writeFileSync(agentFile, '{}'); writeFileSync(chatsFile, '[]')
  const request = (id: string, extra: any = {}) => writeFileSync(join(dir, 'queue', id + '.json'), JSON.stringify({ requestId: id, botId: BOT, botName: 'PR 審核', prId: 42, prUrl: URL42, sha: 'a'.repeat(40), expiresAt: new Date(Date.now() + 60000).toISOString(), ...extra }))
  const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
  const sends = () => calls().filter(c => c.args[1] === 'send')
  const reviews = () => sends().filter(c => !c.args[c.args.indexOf('--subject') + 1].startsWith('[TFSPR 狀態提醒]'))
  const reminders = () => sends().filter(c => c.args[c.args.indexOf('--subject') + 1].startsWith('[TFSPR 狀態提醒]'))
  const reads = () => calls().filter(c => c.args[0] === 'agent')
  const mail = (list: any[]) => writeFileSync(mailFile, JSON.stringify(list))
  const agents = (map: any) => writeFileSync(agentFile, JSON.stringify(map))
  const chats = (list: any[]) => writeFileSync(chatsFile, JSON.stringify(list))
  const result = (id: string) => readJson(join(dir, 'results', id + '.json'))
  const replies = (msg: string) => existsSync(join(dir, 'replies', msg + '.json')) ? readJson(join(dir, 'replies', msg + '.json')) : []
  const tracking = (id: string) => readJson(join(dir, 'tracking', id + '.json'))
  const heartbeat = () => readJson(join(dir, 'heartbeat.json'))
  const status = (id: string, msg: string, requestId: string, phase: string, text: string, extra: any = {}) => ({ id, type: 'status', payload: { requestId: msg }, body: '[TFSPR-STATUS] ' + JSON.stringify({ requestId, phase, ...extra }) + '\n' + text })
  const run = (env: Record<string, string> = {}, now?: number) => runNode([join(root, 'relay.cjs'), dir, '--once', ...(now ? [new Date(now).toISOString()] : [])], cleanEnv({ ORCA_TERMINAL_HANDLE: 'term_relay', FAKE_LOG: log, FAKE_MAIL: mailFile, FAKE_AGENT: agentFile, FAKE_CHATS: chatsFile, ...env }))
  return { root, dir, log, request, calls, sends, reviews, reminders, reads, mail, agents, chats, result, replies, tracking, heartbeat, status, run }
}
const done = (text = '本輪審核結束') => ({ state: 'done', entries: [{ kind: 'message', role: 'assistant', text }] })

test('relay v4 sends one fixed Home Chat handoff with a concise brief file and never resends', async () => {
  const f = relayFixture()
  try {
    const ok = ID(1), bad = ID(2), old = ID(3), crashed = ID(4)
    f.request(ok)
    f.request(bad, { prUrl: 'https://evil.invalid/pullrequest/42' })
    f.request(old, { expiresAt: new Date(Date.now() - 1000).toISOString() })
    writeFileSync(join(f.dir, 'claimed', crashed + '.json'), JSON.stringify({ requestId: crashed }))
    writeFileSync(join(f.dir, 'results', crashed + '.json'), JSON.stringify({ state: 'sending' }))
    assert.equal(await f.run(), 0)
    assert.equal(f.result(ok).state, 'accepted')
    assert.equal(f.result(bad).state, 'rejected')
    assert.equal(f.result(old).state, 'expired')
    assert.equal(f.result(crashed).state, 'unknown')
    assert.equal(f.sends().length, 1)
    const a = f.sends()[0].args, home = f.sends()[0].body
    assert.deepEqual(a.slice(0, 8), ['orchestration', 'send', '--to', 'bot:' + BOT, '--type', 'handoff', '--subject', subjectOf(42)])
    assert.equal(a.includes('--chat'), false) // Home Chat stays in control.
    assert.equal(a.includes('--from'), false)
    // Home Chat gets the exact command: a new chat under the same Bot with the relay's own brief file, unchanged.
    const briefFile = join(f.dir, 'briefs', ok + '.md')
    assert.equal(home.includes('--chat new'), true)
    assert.equal(home.includes('--body-file "' + briefFile + '"'), true) // a plain Windows path, not JSON-escaped
    assert.equal(home.includes('PR 42 Code Review · ' + ok), true)
    assert.equal(home.includes('不改寫交辦檔'), true)
    assert.equal(home.includes('"phase":"reviewing","chatId"'), true)
    assert.equal(home.includes('不得重新派發'), true)
    assert.equal(home.includes('worker-start'), false)
    const brief = readFileSync(briefFile, 'utf8')
    for (const needed of [URL42, ok, BOT, 'SOUL.md', 'TFSPR-' + ok, '"schemaVersion":2', '"phase":"completed"', '"phase":"failed"', '"review":null', '不得修改原始碼', '不限新增 Commit', 'a'.repeat(40)]) assert.equal(brief.includes(needed), true, needed)
    // The brief carries task data and protocol only: no personal review rules, and it stays short.
    for (const rule of ['問題等級', '🔴', '嚴重', '商業邏輯', '審核結論', '邊界條件']) assert.equal(brief.includes(rule) || home.includes(rule), false, rule)
    assert.equal(brief.length < 3000, true, 'brief length ' + brief.length)
    assert.equal(home.length < 1700, true, 'home length ' + home.length)
    assert.equal(f.tracking(ok).messageId, f.result(ok).messageId)
    assert.equal(f.heartbeat().version, 5)
    assert.equal(f.heartbeat().handle, 'term_relay')
    // Running again sends nothing: every request is settled.
    assert.equal(await f.run(), 0)
    assert.equal(f.sends().length, 1)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('several PRs at once: status, chat IDs and replies stay with their own request, across relay restarts', async () => {
  const f = relayFixture()
  try {
    const one = ID(1), two = ID(2), three = ID(3)
    f.request(one); f.request(two, { prId: 43, prUrl: URL42.replace('/42', '/43') }); f.request(three, { prId: 44, prUrl: URL42.replace('/42', '/44') })
    assert.equal(await f.run(), 0)
    const m1 = f.result(one).messageId, m2 = f.result(two).messageId, m3 = f.result(three).messageId
    assert.equal(new Set([m1, m2, m3]).size, 3)
    f.agents({ [CHAT(1)]: { state: 'working', entries: [] }, [CHAT(2)]: { state: 'working', entries: [] } })
    f.mail([f.status('a1', m1, one, 'accepted', '已接單'), f.status('r1', m1, one, 'reviewing', '審核 chat 已建立', { chatId: 'orca_session_id:' + CHAT(1) }), f.status('r2', m2, two, 'reviewing', '43 審核中', { chatId: CHAT(2) }), f.status('bad', m3, three, 'reviewing', '錯誤的 chat', { chatId: 'not-a-uuid' })])
    assert.equal(await f.run(), 0)
    assert.equal(f.replies(m1)[1].chatId, CHAT(1))
    assert.equal(f.tracking(one).chatId, CHAT(1))
    assert.equal(f.tracking(two).chatId, CHAT(2))
    assert.equal(f.tracking(three).chatId, '') // invalid chat IDs are ignored
    assert.equal(f.heartbeat().pendingReviews, 3)
    // Restart: the waiting list and task mapping come back from disk.
    assert.equal(await f.run(), 0)
    assert.equal(f.heartbeat().pendingReviews, 3)
    assert.equal(f.reads().filter(c => c.args[2] === 'orca_session_id:' + CHAT(1)).length >= 2, true)
    // 43 finishes before 42; a status naming the wrong request stays out of 42.
    f.mail([f.status('wrong', m1, two, 'completed', '錯配結果'), f.status('d2', m2, two, 'completed', '43 審核未通過'), f.status('d1', m1, one, 'completed', '42 審核通過'), f.status('f3', m3, three, 'failed', '44 是草稿')])
    assert.equal(await f.run(), 0)
    assert.deepEqual(f.replies(m1).map((r: any) => r.body), ['已接單', '審核 chat 已建立', '42 審核通過'])
    assert.equal(f.replies(m2).at(-1).body, '43 審核未通過')
    assert.equal(f.replies('unmatched')[0].body, '錯配結果')
    assert.equal(f.heartbeat().pendingReviews, 0)
    const readsBefore = f.reads().length
    assert.equal(await f.run(), 0)
    assert.equal(f.reads().length, readsBefore) // finished requests are never queried again
    assert.equal(f.reviews().length, 3)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('same PR reviewed again: answers of the older request never land on the newer one', async () => {
  const f = relayFixture()
  try {
    const first = ID(1), second = ID(2)
    f.request(first)
    assert.equal(await f.run(), 0)
    f.request(second, { allowRepeat: true })
    assert.equal(await f.run(), 0)
    const m1 = f.result(first).messageId, m2 = f.result(second).messageId
    assert.notEqual(m1, m2)
    assert.equal(readFileSync(join(f.dir, 'briefs', second + '.md'), 'utf8').includes('使用者已在外掛確認'), true)
    assert.equal(readFileSync(join(f.dir, 'briefs', first + '.md'), 'utf8').includes('外掛無法確認本機審核歷程'), true)
    // The first review's late result, and one that claims the second request's ID on the first message.
    f.mail([f.status('r2', m2, second, 'reviewing', '第二輪審核中', { chatId: CHAT(2) }), f.status('late1', m1, first, 'completed', '第一輪結論（晚到）'), f.status('cross', m1, second, 'completed', '冒用第二輪')])
    assert.equal(await f.run(), 0)
    assert.deepEqual(f.replies(m2).map((r: any) => r.phase), ['reviewing'])
    assert.equal(f.replies(m1)[0].body, '第一輪結論（晚到）')
    assert.equal(f.replies('unmatched')[0].body, '冒用第二輪')
    assert.equal(f.tracking(second).chatId, CHAT(2))
    assert.equal(f.heartbeat().pendingReviews, 1)
    const history = createReviewHistory(join(f.root, 'review-history'))
    assert.equal(history.query({ requestId: first })[0].botState, 'completed')
    assert.equal(history.query({ requestId: second })[0].botState, 'reviewing')
    assert.equal(history.query({ prUrl: URL42 }).length, 2)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('ended without a report: one persisted reminder, then Bot 回報逾時, then a late real result replaces it', async () => {
  const f = relayFixture()
  try {
    const id = ID(1), t0 = Date.now(), min = 60000
    f.request(id)
    assert.equal(await f.run({}, t0), 0)
    const msg = f.result(id).messageId
    f.mail([f.status('r', msg, id, 'reviewing', '審核中', { chatId: CHAT(1) })])
    f.agents({ [CHAT(1)]: done() })
    assert.equal(await f.run({}, t0 + min), 0)
    assert.equal(f.reminders().length, 0) // within the 3-minute grace
    assert.equal(await f.run({}, t0 + 5 * min), 0)
    assert.equal(f.reminders().length, 1)
    const reminder = f.reminders()[0]
    assert.deepEqual(reminder.args.slice(2, 6), ['--to', 'bot:' + BOT, '--type', 'question'])
    for (const needed of [id, msg, CHAT(1), '不得重新派發', '不代表審核失敗', '--chat ' + CHAT(1)]) assert.equal(reminder.body.includes(needed), true, needed)
    assert.equal(f.tracking(id).alerts.length, 1)
    // Restarted relay, same anomaly: no second reminder.
    for (const at of [6, 20, 40]) assert.equal(await f.run({}, t0 + at * min), 0)
    assert.equal(f.reminders().length, 1)
    assert.equal(f.replies(msg).some((r: any) => r.system), false) // not failed yet
    // 60 minutes after the reminder without a final answer: system timeout, never a re-dispatch.
    assert.equal(await f.run({}, t0 + 66 * min), 0)
    const timeoutReply = f.replies(msg).find((r: any) => r.system === 'timeout')
    assert.equal(timeoutReply.phase, 'failed'); assert.equal(timeoutReply.requestId, id)
    assert.equal(timeoutReply.body.includes('Bot 回報逾時'), true)
    assert.equal(!!f.tracking(id).timedOutAt, true)
    const reads = f.reads().length
    assert.equal(await f.run({}, t0 + 70 * min), 0)
    assert.equal(f.reads().length, reads) // no more status queries after the timeout
    assert.equal(f.heartbeat().pendingReviews, 1) // but the mailbox still waits for a late answer
    // Late real result, sent as an answer to the reminder: filed under the original request.
    f.mail([f.status('late', f.tracking(id).alerts[0].messageId, id, 'completed', '審核完成（晚到）')])
    assert.equal(await f.run({}, t0 + 90 * min), 0)
    const list = f.replies(msg)
    assert.equal(list.at(-1).body, '審核完成（晚到）')
    assert.equal(phaseOf({ requestId: id, replies: list }), 'completed')
    assert.equal(f.heartbeat().pendingReviews, 0)
    assert.equal(f.reviews().length, 1)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('watch rules: 45 minutes unchanged while working, missing chat, needs confirmation, Orca busy, lookup by title, 24-hour cap', async () => {
  const f = relayFixture()
  try {
    const stalled = ID(1), active = ID(2), missing = ID(3), confirm = ID(4), busy = ID(5), chatless = ID(6), t0 = Date.now(), min = 60000
    f.request(stalled); f.request(active, { prId: 43, prUrl: URL42.replace('/42', '/43') }); f.request(missing, { prId: 44, prUrl: URL42.replace('/42', '/44') })
    f.request(confirm, { prId: 45, prUrl: URL42.replace('/42', '/45') }); f.request(busy, { prId: 46, prUrl: URL42.replace('/42', '/46') }); f.request(chatless, { prId: 47, prUrl: URL42.replace('/42', '/47') })
    assert.equal(await f.run({}, t0), 0)
    const msg = (id: string) => f.result(id).messageId
    f.mail([
      f.status('s', msg(stalled), stalled, 'reviewing', '', { chatId: CHAT(1) }), f.status('a', msg(active), active, 'reviewing', '', { chatId: CHAT(2) }),
      f.status('m', msg(missing), missing, 'reviewing', '', { chatId: CHAT(3) }), f.status('c', msg(confirm), confirm, 'reviewing', '', { chatId: CHAT(4) }),
      f.status('c2', msg(confirm), confirm, 'needs_confirmation', '同版本已審核過，等候確認'), f.status('b', msg(busy), busy, 'reviewing', '', { chatId: CHAT(5) }),
      f.status('x', msg(chatless), chatless, 'accepted', '已接單'),
    ])
    const working = (text: string) => ({ state: 'working', entries: [{ kind: 'tool', name: 'Bash', state: 'running', text }] })
    f.agents({ [CHAT(1)]: working('dotnet build'), [CHAT(2)]: working('step 0'), [CHAT(4)]: done('要重新審核嗎？'), [CHAT(5)]: 'busy' })
    // Two chats carry the request ID (an older one listed first): the latest activity wins.
    f.chats([{ id: CHAT(8), title: "your owner's agent: PR 47 Code Review · " + chatless, lastActivityAt: 1000 }, { id: CHAT(6), title: "your owner's agent: PR 47 Code Review · " + chatless, lastActivityAt: 2000 }, { id: CHAT(7), title: 'PR 47 Code Review' }])
    assert.equal(await f.run({}, t0 + min), 0)
    assert.equal(f.calls().filter(c => c.args[0] === 'bot').length, 0) // no lookup right after sending
    for (const at of [10, 30]) { f.agents({ [CHAT(1)]: working('dotnet build'), [CHAT(2)]: working('step ' + at), [CHAT(4)]: done('要重新審核嗎？'), [CHAT(5)]: 'busy', [CHAT(6)]: working('reading diff') }); assert.equal(await f.run({}, t0 + at * min), 0) }
    assert.equal(f.tracking(chatless).chatId, CHAT(6)) // found through the full request ID in the title, not the legacy-style one
    assert.equal(f.calls().filter(c => c.args[0] === 'bot').length, 1)
    const kinds = () => f.reminders().map(r => /PR (\d+)/.exec(r.args[r.args.indexOf('--subject') + 1])![1] + ':' + Object.entries({ stalled: '45 分鐘', missing: '找不到審核 chat', ended: '已停止執行' }).find(([, t]) => r.body.includes(t))?.[0])
    assert.deepEqual(kinds(), ['44:missing']) // a missing chat is reported after the grace; the others are fine so far
    f.agents({ [CHAT(1)]: working('dotnet build'), [CHAT(2)]: working('step 50'), [CHAT(4)]: done('要重新審核嗎？'), [CHAT(5)]: 'busy', [CHAT(6)]: working('reading diff') })
    assert.equal(await f.run({}, t0 + 50 * min), 0)
    // Only the chat that showed nothing new for 45 minutes; the person-confirmation wait and Orca being busy are not anomalies.
    assert.deepEqual(kinds().sort(), ['42:stalled', '44:missing'])
    assert.equal(f.tracking(busy).alerts.length, 0)
    assert.equal(!!f.tracking(busy).checkError, true)
    assert.equal(f.tracking(confirm).alerts.length, 0)
    // 24 hours after sending, every request still without a final answer gets the system timeout.
    assert.equal(await f.run({}, t0 + 24 * 3600000 + min), 0)
    for (const id of [stalled, active, missing, confirm, busy, chatless]) assert.equal(f.replies(msg(id)).some((r: any) => r.system === 'timeout'), true, id)
    assert.equal(f.heartbeat().pendingReviews, 0)
    assert.equal(f.reviews().length, 6)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('upgrade: a v3 relay keeps its own directory and mailbox; v4 never touches its queue and still reads its answers', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tfspr-upgrade-')), dir = join(root, 'relay-v4'), legacyDir = join(root, 'relay')
  try {
    for (const d of ['queue', 'results', 'replies']) mkdirSync(join(legacyDir, d), { recursive: true })
    writeFileSync(join(legacyDir, 'heartbeat.json'), JSON.stringify({ version: 3, handle: 'term_old', state: 'running', at: new Date().toISOString(), pendingReviews: 3 }))
    const oldId = ID(9)
    writeFileSync(join(legacyDir, 'results', oldId + '.json'), JSON.stringify({ requestId: oldId, state: 'accepted', messageId: 'msg_old1' }))
    writeFileSync(join(legacyDir, 'replies', 'msg_old1.json'), JSON.stringify([{ id: 'x', requestId: oldId, phase: 'completed', body: '舊版完成' }]))
    const d = createDispatcher({ dir, legacyDir, env: {} })
    // The v3 relay keeps running for its pending answers; the new relay directory is separate.
    assert.equal(d.relayStatus().legacy?.pendingReviews, 3)
    assert.equal(d.relayStatus().running, false)
    assert.equal(d.result(oldId).messageId, 'msg_old1')
    assert.equal(d.replies('msg_old1')[0].body, '舊版完成')
    mkdirSync(dir, { recursive: true })
    // A relay that ended itself after an idle hour is not an anomaly; a silent one with the same terminal is.
    writeFileSync(join(dir, 'terminal.json'), JSON.stringify({ workspace: 'path:x', handle: 'term_new', botId: BOT }))
    writeFileSync(join(dir, 'heartbeat.json'), JSON.stringify({ version: 5, handle: 'term_new', state: 'idle', at: '2026-12-07T16:05:43Z' }))
    assert.deepEqual([d.relayStatus().running, d.relayStatus().idle], [false, true])
    writeFileSync(join(dir, 'heartbeat.json'), JSON.stringify({ version: 5, handle: 'term_new', state: 'running', at: '2026-12-07T16:05:43Z' }))
    assert.deepEqual([d.relayStatus().running, d.relayStatus().idle], [false, false])
    rmSync(join(dir, 'terminal.json'))
    writeFileSync(join(dir, 'heartbeat.json'), JSON.stringify({ version: 5, handle: 'term_new', state: 'running', at: new Date().toISOString() }))
    assert.equal(await d.ensureRelay({ id: BOT, name: 'PR 審核', paused: false }), 'term_new')
    d.enqueue({ requestId: ID(1), botId: BOT, botName: 'PR 審核', allowRepeat: false, prId: 42, prUrl: URL42, sha: 'a'.repeat(40), expiresAt: new Date().toISOString() })
    assert.equal(existsSync(join(dir, 'queue', ID(1) + '.json')), true)
    assert.equal(readdirSync(join(legacyDir, 'queue')).length, 0) // the old relay never sees new requests
    // A relay of another protocol in the v4 directory is refused rather than fed the new prompt.
    writeFileSync(join(dir, 'heartbeat.json'), JSON.stringify({ version: 4, handle: 'term_x', state: 'running', at: new Date().toISOString() }))
    await assert.rejects(() => d.ensureRelay({ id: BOT, name: 'PR 審核', paused: false }), (e: any) => e.code === 'relay_upgrade')
    // A legacy request still queued can be withdrawn.
    writeFileSync(join(legacyDir, 'queue', ID(8) + '.json'), '{}')
    assert.equal(d.withdraw(ID(8)), true)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('relay refuses to run without its own Orca terminal identity', async () => {
  const f = relayFixture()
  try {
    f.request('55555555-5555-4555-8555-555555555555')
    assert.equal(await f.run({ ORCA_TERMINAL_HANDLE: '' }), 2)
    assert.equal(f.calls().length, 0)
    assert.equal(readJson(join(f.dir, 'heartbeat.json')).error, 'no_terminal_identity')
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('relay takes over a lock left by a relay that is gone, even when its pid still answers', async () => {
  const f = relayFixture()
  try {
    // The test runner's own pid exists (like a pid that Windows reports with EPERM), but no fresh heartbeat names it.
    const lock = join(f.dir, 'relay.lock'), old = new Date(Date.now() - 3600000)
    writeFileSync(lock, String(process.pid)); utimesSync(lock, old, old)
    writeFileSync(join(f.dir, 'heartbeat.json'), JSON.stringify({ pid: process.pid, state: 'stopped', at: old.toISOString() }))
    f.request('66666666-6666-4666-8666-666666666666')
    assert.equal(await f.run({ ORCA_TERMINAL_HANDLE: 'term_test-2' }), 0)
    assert.equal(readJson(join(f.dir, 'results', '66666666-6666-4666-8666-666666666666.json')).state, 'accepted')
    // A live relay (fresh heartbeat with its pid) keeps its lock: a second one leaves.
    writeFileSync(lock, String(process.pid))
    writeFileSync(join(f.dir, 'heartbeat.json'), JSON.stringify({ pid: process.pid, state: 'running', at: new Date().toISOString() }))
    assert.equal(await f.run({ ORCA_TERMINAL_HANDLE: 'term_test-3' }), 3)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('confirm reasons cover earlier sends, new commits and existing Bot chats for the PR', () => {
  const entry = { state: 'accepted', at: '2026-12-04T10:00:00Z', sha: 'a'.repeat(40), chatId: 'mine' } as LedgerEntry
  assert.equal(confirmReasons(undefined, [], 42, '').length, 0)
  assert.equal(confirmReasons({ ...entry, state: 'failed' }, [], 42, '').length, 0)
  // A new Source commit is a re-review of a new version: no confirmation, also not for older chats of the PR.
  assert.equal(confirmReasons(entry, [], 42, 'b'.repeat(40)).length, 0)
  assert.equal(confirmReasons(entry, [{ id: 'auto', title: "your owner's agent: PR 42 Code Review" }], 42, 'b'.repeat(40)).length, 0)
  assert.equal(confirmReasons({ ...entry, state: 'unknown' }, [], 42, 'b'.repeat(40)).length, 0)
  assert.equal(confirmReasons(entry, [], 42, 'a'.repeat(40))[0].includes('commit 未變更'), true)
  const chats = [{ id: 'auto', title: "your owner's agent: PR 42 Code Review" }, { id: 'mine', title: 'PR 42 Code Review' }, { id: 'x', title: 'PR 420 Code Review' }]
  const reasons = confirmReasons(undefined, chats, 42, '')
  assert.equal(reasons.length, 1)
  assert.equal(reasons[0].includes('2 個'), true) // 'PR 420 Code Review' does not contain 'PR 42 Code Review'
  assert.equal(confirmReasons(entry, chats, 42, '')[1].includes('1 個'), true)
  // Review chats the plugin opened (title carries the request ID) are covered by the ledger, not warned again.
  const own = [{ id: 'r1', title: "your owner's agent: PR 42 Code Review · 11111111-1111-4111-8111-111111111111" }, { id: 'r2', title: 'PR 42 Code Review · 22222222-2222-4222-8222-222222222222' }]
  assert.equal(confirmReasons(undefined, own, 42, '').length, 0)
  assert.equal(confirmReasons(undefined, [...own, chats[0]], 42, '')[0].includes('1 個'), true)
})

test('CLI resolution prefers the environment, then Orca next to its executable', () => {
  const has = (set: string[]) => (p: string) => set.includes(p)
  assert.equal(resolveCli({ ORCA_CLI_COMMAND: 'C:/a/orca.exe' }, has(['C:/a/orca.exe']), 'C:/o/Orca.exe'), 'C:/a/orca.exe')
  const beside = join('C:/o', 'resources', 'bin', 'orca.exe')
  assert.equal(resolveCli({}, has([beside]), 'C:/o/Orca.exe'), beside)
  assert.equal(resolveCli({}, has([]), 'C:/o/Orca.exe'), null)
  assert.equal(psQuote("C:\\it's\\node.exe"), "'C:\\it''s\\node.exe'")
})

function dispatchHarness(over: any = {}) {
  const handlers = new Map<string, (input: any) => Promise<any>>(), store = new Map<string, unknown>()
  const orca: any = { panels: { handle: (name: string, fn: any) => handlers.set(name, fn) }, storage: { get: async (k: string) => store.get(k) ?? null, set: async (k: string, v: unknown) => { await new Promise(r => setTimeout(r, 1)); store.set(k, JSON.parse(JSON.stringify(v))) } } }
  const row: any = { key: 'c|p|r|42', collection: 'c', id: 42, status: 'active', draft: false, web: URL42, sourceCommit: 'a'.repeat(40), projectId: 'p', repoId: 'r' }
  const rows = new Map<string, any>([[row.key, row]])
  for (const n of over.rows ?? []) rows.set('c|p|r|' + n, { ...row, key: 'c|p|r|' + n, id: n, web: BASE_URL + '/p1/_git/r1/pullrequest/' + n })
  const fresh: any = { ...row }
  // v0.7.2: new sends go through the (fake) Orca CLI; `chatList` adds open chats of BOT the way `bot chats` lists them.
  const fo = fakeOrca()
  const historyRoot = over.history === undefined ? mkdtempSync(join(tmpdir(), 'tfspr-dh-')) : ''
  const history = over.history === undefined ? createReviewHistory(join(historyRoot, 'history')) : over.history
  const state = { chatList: [{ id: 'home1', title: 'Home', home: true }, { id: 'a0000000-0000-4000-8000-0000000000a1', title: "your owner's agent: PR 42 Code Review" }] as any[], queued: [] as any[], relays: 0, fetches: 0, failFetch: false, hold: null as null | Promise<void>, opened: [] as string[] }
  const extra = over.chats ?? (async () => state.chatList)
  const cli: any = Object.assign(Object.create(null), fo.cli, {
    botChats: async (id: string) => { const r = await fo.cli.botChats(id); if (id !== BOT) return r; const more = (await extra()).map((c: any) => ({ id: c.id, title: c.title, home: c.home === true, closed: false, at: c.at ?? 0 })); return { bot: r.bot, chats: [...r.chats.filter(c => !c.home), ...more] } },
    launch: async (o: any) => { if (state.hold) await state.hold; return fo.cli.launch(o) },
    openChat: async (botId: string, chatId: string) => { if (over.openChat) return over.openChat({ id: botId }, chatId); state.opened.push(chatId); return {} },
  })
  const dispatcher: any = {
    history,
    ensureRelay: async () => { state.relays++; return 'term_x' },
    orcaSupport: async () => ({ version: '1.4.305', ok: true, tested: true, min: '1.4.293', missing: [], message: '' }),
    resolveBot: async (id: string) => ({ id, name: 'PR 審核', paused: false }),
    result: () => null, replies: () => [], tracking: () => null, withdraw: () => false, relayStatus: () => ({ running: false }),
    ...over, chats: undefined, openChat: undefined, rows: undefined,
  }
  if (over.history !== undefined) dispatcher.history = over.history
  // Existing tests send directly; dispatch-mode defaults have their own tests.
  store.set('dispatchSettings.v1', { mode: 'direct', model: '', effort: '', rev: 1 })
  let now = Date.parse('2026-12-04T10:00:00Z')
  const api: any = registerBotDispatch(orca, { findRow: key => rows.get(key), fetchFresh: async (r: any) => { state.fetches++; if (state.failFetch) throw new Error('TFS HTTP 503'); return r.key === row.key ? { ...fresh } : { ...r } } }, { dispatcher, cli, sleep: async () => { await new Promise(r => setTimeout(r, 5)) }, resultWaitMs: 500000, now: () => now, autoStart: false, briefDir: join(historyRoot || tmpdir(), 'briefs-' + Date.now() + Math.random()), taskTiming: { waitSeconds: 1, pollMs: 1, readFirstMs: 1, readMaxMs: 5, errorBaseMs: 1, errorMaxMs: 5, sendCheckMs: 1, verifyMs: 1, watchMs: 2 } })
  const enqueue = api.engine.enqueue
  api.engine.enqueue = async (t: any) => { state.queued.push(t); return enqueue(t) }
  // v0.7.1: the worker sends only to the saved global default Bot; `as` saves that choice first, as the panel does.
  const send = async (input: any, as?: string) => { if (as) await handlers.get('bot.select')!({ botId: as }); return handlers.get('dispatch.send')!(input) }
  /** The task as the engine has it now. */
  const task = (id: string) => api.engine.get(id)
  const until = async (id: string, pred: (t: any) => boolean) => { for (let i = 0; i < 2000; i++) { const t = await task(id); if (t && pred(t)) return t; await new Promise(r => setTimeout(r, 2)) } throw new Error('task did not get there: ' + JSON.stringify(await task(id))) }
  /** The review chat a task's brief went to. */
  const chatOf = (id: string) => [...fo.chats.values()].find(c => !c.home && c.entries.some(e => e.role === 'user' && e.text.includes('[TFSPR-REQ:' + id + ']')))
  /** v0.8.0: the Bot answers a direct-mode brief with a final result; resolves once the task is finished. */
  const finish = async (id: string) => { const r = [...fo.reqs.values()].find((x: any) => x.text.includes('[TFSPR-REQ:' + id + ']')); assert.ok(r, 'brief of ' + id); fo.answer(r!, finalLine(id, 42)); return until(id, t => ['completed', 'failed', 'cancelled'].includes(t.task)) }
  return { handlers, store, row, rows, fresh, state, dispatcher, send, api, fo, task, until, chatOf, finish, tick: (ms: number) => { now += ms }, done: () => { api.engine.stop(); if (historyRoot) rmSync(historyRoot, { recursive: true, force: true }) } }
}

test('worker dispatch: re-reads the PR, refuses stale rows, asks before repeats, in-flight is busy', async () => {
  const h = dispatchHarness()
  try {
    assert.equal((await h.send({ key: 'other', botId: BOT })).error.code, 'stale')
    const first = await h.send({ key: h.row.key, botId: BOT })
    assert.equal(first.state, 'confirm') // the Bot already has a chat for PR 42
    assert.equal(h.state.fetches, 1)
    assert.equal(h.state.queued.length, 0); assert.equal(h.fo.count('launch'), 0)
    const sent = await h.send({ key: h.row.key, botId: BOT, confirm: true })
    assert.equal(sent.state, 'accepted')
    // v0.7.2 direct mode: the worker created the review chat itself and knows it right away.
    const chat = h.chatOf(sent.entry.requestId)!
    assert.equal(sent.entry.chatId, chat.id)
    assert.equal(sent.entry.comm, 2); assert.equal(sent.entry.mode, 'direct')
    assert.equal(sent.entry.chatMode, 'review')
    assert.equal(sent.entry.sha, 'a'.repeat(40))
    // Everything crossing the host boundary must be plain JSON (an undefined field made Orca answer "Invalid input").
    const stored = JSON.stringify(h.store.get('dispatchLedger'))
    assert.equal(JSON.stringify(JSON.parse(stored)), stored)
    assert.equal(Object.values(sent.entry).includes(undefined), false)
    assert.equal('reason' in sent.entry, false)
    assert.equal(h.state.queued[0].prUrl, URL42)
    assert.equal(h.state.queued[0].botId, BOT)
    assert.equal(h.state.queued[0].botName, 'PR 審核')
    assert.equal(h.state.queued[0].reviewKind, 'repeat')
    assert.equal(h.state.queued[0].sha, 'a'.repeat(40))
    assert.equal(chat.entries[0].text.includes(URL42), true)
    // New commit since the last send (SHA read just now): sent right away as a re-review, without asking again,
    // even though the Bot still has an older chat for this PR.
    h.fresh.sourceCommit = 'b'.repeat(40)
    h.tick(1000)
    const again = await h.send({ key: h.row.key, botId: BOT })
    assert.equal(again.state, 'accepted')
    assert.equal(again.sha, 'b'.repeat(40))
    assert.equal(h.state.queued[1].sha, 'b'.repeat(40))
    assert.equal(h.state.queued[1].reviewKind, 'rereview')
    // The same version again still asks first.
    const same = await h.send({ key: h.row.key, botId: BOT })
    assert.equal(same.state, 'confirm')
    assert.equal(same.reasons[0].includes('commit 未變更'), true)
    // A request still being dispatched (no chat yet) is refused without asking.
    let release!: () => void
    h.state.hold = new Promise<void>(r => { release = r })
    h.tick(1000)
    const pending = h.send({ key: h.row.key, botId: BOT, confirm: true })
    const id = await (async () => { for (let i = 0; i < 500; i++) { if (h.state.queued[2]) return h.state.queued[2].requestId; await new Promise(r => setTimeout(r, 2)) } })()
    await h.until(id, t => t.task === 'launching')
    assert.equal((await h.send({ key: h.row.key, botId: BOT, confirm: true })).error.code, 'busy') // same key still being sent
    release(); h.state.hold = null
    assert.equal((await pending).state, 'accepted')
    // TFS says the PR is no longer active: nothing is sent.
    h.fresh.status = 'completed'
    const closed = await h.send({ key: h.row.key, botId: BOT, confirm: true })
    assert.equal(closed.error.code, 'not_active')
    assert.equal(h.state.queued.length, 3)
    assert.equal(h.fo.count('launch'), 3); assert.equal(h.fo.count('send'), 3)
  } finally { h.done() }
})

test('different Bots review the same PR one at a time (v0.8.0); switching back retains each Bot confirmation history', async () => {
  const other = '2d5a1c33-8389-4795-8428-20ca32bbaab7'
  const h = dispatchHarness({ chats: async () => [] })
  try {
    h.fo.bots[0].name = '原 Bot'; h.fo.homes[0].bot = '原 Bot'
    h.fo.bots[1].name = '同事 Bot'; h.fo.homes[1].bot = '同事 Bot'
    const a = await h.send({ key: h.row.key, botId: BOT }, BOT)
    assert.equal(a.state, 'accepted')
    assert.equal(h.state.queued[0].reviewKind, 'initial')
    h.tick(1000)
    // v0.8.0: one PR never runs on two Bots at once; choosing another Bot does not bypass that. Nothing is queued.
    const busy = await h.send({ key: h.row.key, botId: other }, other)
    assert.equal(busy.state, 'busy'); assert.equal(busy.error.code, 'pr_busy'); assert.match(busy.error.message, /原 Bot/)
    assert.equal(h.state.queued.length, 1)
    await h.finish(a.entry.requestId)
    // The other Bot never reviewed it: whether to continue that review is the person's choice (same review type).
    const ask = await h.send({ key: h.row.key, botId: other }, other)
    assert.equal(ask.state, 'confirm'); assert.deepEqual(ask.choices.map((c: any) => c.basis), [a.entry.requestId, 'none'])
    const b = await h.send({ key: h.row.key, botId: other, basis: 'none' }, other)
    assert.equal(b.state, 'accepted')
    assert.equal(h.state.queued[1].reviewKind, 'initial'); assert.equal(h.state.queued[1].basis, undefined)
    assert.equal(h.state.queued[1].snapshot.agent, 'codex') // the Bot's own agent
    await h.finish(b.entry.requestId)
    const original = await h.send({ key: h.row.key, botId: BOT }, BOT)
    assert.equal(original.state, 'confirm')
    assert.equal(original.reasons[0].includes('原 Bot'), true)
    assert.equal(original.reasons[0].includes(BOT), true)
    assert.equal(h.state.queued.length, 2)
    const colleague = await h.send({ key: h.row.key, botId: other }, other)
    assert.equal(colleague.state, 'confirm')
    assert.equal(colleague.reasons[0].includes('同事 Bot'), true)
    h.tick(1000)
    assert.equal((await h.send({ key: h.row.key, botId: BOT, confirm: true }, BOT)).state, 'accepted')
    assert.equal(h.state.queued[2].reviewKind, 'repeat')
    assert.equal(h.state.queued[2].botId, BOT)
    // Its own last review is the basis (never the other Bot's).
    assert.equal(h.state.queued[2].basis.requestId, a.entry.requestId)
    // Each chat sits in its own Bot's Home workspace.
    assert.equal(h.chatOf(h.state.queued[1].requestId)!.worktreeId, h.fo.homes[1].worktreeId)
    assert.equal(h.chatOf(h.state.queued[2].requestId)!.worktreeId, h.fo.homes[0].worktreeId)
  } finally { h.done() }
})

test('v0.4.3 Home Chat records still open the active Home and refresh a reply window of unchanged length', async () => {
  let replies: any[] = [], opened = ''
  const h = dispatchHarness({ replies: () => replies, openChat: async (_bot: any, id: string) => { opened = id } })
  const at = '2026-12-04T09:00:00Z', requestId = '99999999-9999-4999-8999-999999999999'
  h.store.set('dispatchLedger', { [h.row.key]: { requestId, prKey: h.row.key, prId: 42, prUrl: URL42, sha: h.row.sourceCommit, botId: BOT, botName: 'PR 審核', state: 'accepted', at, updatedAt: at, messageId: 'msg_old', chatMode: 'home', chatId: 'home1' } })
  replies = [{ id: 'ack', requestId, phase: 'accepted', body: '接單' }]
  await h.handlers.get('dispatch.status')!({ keys: [h.row.key] })
  replies = [{ id: 'final', requestId, phase: 'completed', body: '完成' }]
  const result = await h.handlers.get('dispatch.status')!({ keys: [h.row.key] })
  assert.equal(result[h.row.key].replies[0].body, '完成')
  const home2 = 'e0000000-0000-4000-8000-0000000000e2'
  h.state.chatList = [{ id: home2, title: 'Home', home: true }]
  assert.equal((await h.handlers.get('dispatch.openChat')!({ key: h.row.key })).opened, true)
  assert.equal(opened, home2)
})

test('legacy relay request: review chat ID comes from the status line or the relay lookup, and opens only while the chat is still open', async () => {
  const chatA = 'aaaaaaaa-0000-4000-8000-000000000001', chatB = 'bbbbbbbb-0000-4000-8000-000000000002'
  let replies: any[] = [], track: any = null, opened = ''
  const h = dispatchHarness({ replies: () => replies, tracking: () => track, openChat: async (_bot: any, id: string) => { opened = id } })
  try {
    h.state.chatList = []
    // A request the v0.7.1 relay sent (no comm version): still tracked and opened the old way.
    const id = '77777777-7777-4777-8777-777777777777', at = '2026-12-04T09:50:00.000Z'
    h.store.set('dispatchLedger', { [h.row.key]: { requestId: id, prKey: h.row.key, prId: 42, prUrl: URL42, sha: h.row.sourceCommit, botId: BOT, botName: 'PR 審核', state: 'accepted', at, updatedAt: at, messageId: 'msg_a42', chatMode: 'review' } })
    // Before Home Chat reports anything there is no review chat to open, and no Home fallback pretends otherwise.
    const none = await h.handlers.get('dispatch.openChat')!({ key: h.row.key })
    assert.equal(none.opened, false); assert.equal(none.message.includes('還沒建立審核 chat'), true)
    // The relay found it by the request ID in its title (Home Chat lost its context).
    track = { chatId: chatA.toUpperCase(), state: 'working', alerts: [] }
    let status = await h.handlers.get('dispatch.status')!({ keys: [h.row.key] })
    assert.equal(status[h.row.key].chatId, chatA)
    // Home Chat's status line wins; the ledger keeps it across worker restarts (storage).
    replies = [{ id: 'r', requestId: id, phase: 'reviewing', chatId: chatB }, { id: 'old', requestId: 'another-request', phase: 'reviewing', chatId: chatA }]
    track = { chatId: chatA, state: 'ended', alerts: [{ at: '2026-12-04T10:30:00Z', kind: 'ended' }], timedOutAt: null }
    status = await h.handlers.get('dispatch.status')!({ keys: [h.row.key] })
    assert.equal(status[h.row.key].chatId, chatB)
    assert.equal(status[h.row.key].watch.alerts, 1)
    assert.equal((h.store.get('dispatchLedger') as any)[h.row.key].chatId, chatB)
    h.state.chatList = [{ id: chatB, title: "your owner's agent: PR 42 Code Review · " + id }]
    assert.equal((await h.handlers.get('dispatch.openChat')!({ key: h.row.key })).opened, true)
    assert.equal(opened, chatB)
    // Several open chats for this request (Home Chat opened another one): the latest is opened and remembered.
    const chatC = 'cccccccc-0000-4000-8000-000000000003'
    h.state.chatList = [{ id: chatC, title: "your owner's agent: PR 42 Code Review · " + id, at: 2000 }, { id: chatB, title: "your owner's agent: PR 42 Code Review · " + id, at: 1000 }, { id: chatA, title: 'PR 42 Code Review · another-request', at: 3000 }]
    assert.equal((await h.handlers.get('dispatch.openChat')!({ key: h.row.key })).opened, true)
    assert.equal(opened, chatC)
    assert.equal((h.store.get('dispatchLedger') as any)[h.row.key].chatId, chatC)
    // Closed chat: not opened blindly.
    h.state.chatList = []; opened = ''
    const closed = await h.handlers.get('dispatch.openChat')!({ key: h.row.key })
    assert.equal(closed.opened, false); assert.equal(opened, '')
    // v0.7.2 tasks open the chat the worker created (or verified from Home Chat's report).
    h.fresh.sourceCommit = 'c'.repeat(40)
    const sent = await h.send({ key: h.row.key, botId: BOT })
    assert.equal(sent.state, 'accepted')
    assert.equal((await h.handlers.get('dispatch.openChat')!({ key: h.row.key })).opened, true)
    assert.equal(opened, h.chatOf(sent.entry.requestId)!.id)
  } finally { h.done() }
})

test('after a completed review the one PR is re-read once; a failed re-read is retried later and never changes the review state', async () => {
  const h = dispatchHarness()
  try {
    h.state.chatList = []
    let req: any
    h.fo.onBrief = (_c, r) => { req = r }
    h.fresh.targetCommit = 'b'.repeat(40) // the reported SHAs are the sent ones: no TFS read to check them
    const sent = await h.send({ key: h.row.key, botId: BOT })
    const id = sent.entry.requestId, sendFetches = h.state.fetches
    await h.until(id, t => t.task === 'reviewing')
    await h.handlers.get('dispatch.status')!({ keys: [h.row.key] })
    assert.equal(h.state.fetches, sendFetches) // nothing to refresh while reviewing
    // The AI turn ended without a final result: not a finished review, no TFS read.
    h.fo.answer(req, '還在看，稍後回報。')
    await h.until(id, t => t.task === 'awaiting_result')
    await h.handlers.get('dispatch.status')!({ keys: [h.row.key] })
    assert.equal(h.state.fetches, sendFetches)
    // The late real result: TFS read fails first.
    h.chatOf(id)!.entries.push({ kind: 'message', role: 'assistant', text: finalLine(id, 42) })
    await h.api.engine.run(id)
    await h.until(id, t => t.task === 'completed')
    h.state.failFetch = true
    let s = (await h.handlers.get('dispatch.status')!({ keys: [h.row.key] }))[h.row.key]
    assert.equal(h.state.fetches, sendFetches + 1)
    assert.equal(s.refreshedFor, undefined); assert.equal(!!s.refreshError, true)
    assert.equal(phaseOf(s), 'completed'); assert.equal(s.task, 'completed')
    await h.handlers.get('dispatch.status')!({ keys: [h.row.key] })
    assert.equal(h.state.fetches, sendFetches + 1) // backoff
    h.state.failFetch = false; h.tick(61000)
    s = (await h.handlers.get('dispatch.status')!({ keys: [h.row.key] }))[h.row.key]
    assert.equal(h.state.fetches, sendFetches + 2)
    assert.equal(s.refreshedFor, id); assert.equal(s.refreshError, undefined)
    h.tick(600000)
    await h.handlers.get('dispatch.status')!({ keys: [h.row.key] })
    assert.equal(h.state.fetches, sendFetches + 2) // exactly one successful re-read per request
  } finally { h.done() }
})

test('same PR reviewed again: the newer request owns the PR state; a late result of the older one changes nothing', async () => {
  const h = dispatchHarness()
  try {
    h.state.chatList = []
    const first = await h.send({ key: h.row.key, botId: BOT })
    h.fresh.sourceCommit = 'b'.repeat(40)
    h.tick(1000)
    const second = await h.send({ key: h.row.key, botId: BOT, confirm: true })
    assert.equal(second.state, 'accepted')
    assert.notEqual(first.entry.requestId, second.entry.requestId)
    assert.notEqual(first.entry.chatId, second.entry.chatId)
    // The older request finishes late, in its own chat.
    h.fo.answer([...h.fo.reqs.values()].find(r => r.sessionId === first.entry.chatId)!, finalLine(first.entry.requestId, 42))
    await h.until(first.entry.requestId, t => t.task === 'completed')
    const s = (await h.handlers.get('dispatch.status')!({ keys: [h.row.key] }))[h.row.key]
    assert.equal(s.requestId, second.entry.requestId)
    assert.notEqual(s.task, 'completed')
    assert.equal(s.sha, 'b'.repeat(40))
    // Its result is kept in the history under its own request.
    assert.equal(h.dispatcher.history.query({ requestId: first.entry.requestId })[0].botState, 'completed')
  } finally { h.done() }
})

test('legacy dispatch records only warn for their own Bot', async () => {
  const other = '2d5a1c33-8389-4795-8428-20ca32bbaab7'
  const h = dispatchHarness({ chats: async () => [] })
  try {
    const old = { prKey: h.row.key, botId: BOT, botName: '舊 Bot', state: 'accepted', at: '2026-12-04T09:00:00Z', updatedAt: '2026-12-04T09:00:00Z', sha: h.row.sourceCommit, requestId: 'old' }
    h.store.set('dispatchLedger', { [h.row.key]: old })
    assert.equal((await h.send({ key: h.row.key, botId: BOT }, BOT)).state, 'confirm')
    const sent = await h.send({ key: h.row.key, botId: other }, other)
    assert.equal(sent.state, 'accepted')
    await h.finish(sent.entry.requestId)
    const again = await h.send({ key: h.row.key, botId: BOT }, BOT)
    assert.equal(again.state, 'confirm'); assert.equal(again.reasons.some((r: string) => r.includes('舊 Bot')), true)
  } finally { h.done() }
})

test('worker dispatch: drafts ask first; a failed re-read sends nothing', async () => {
  const h = dispatchHarness()
  try {
    h.state.chatList = []; h.fresh.draft = true
    const r = await h.send({ key: h.row.key, botId: BOT })
    assert.equal(r.state, 'confirm'); assert.equal(r.reasons.some((x: string) => x.includes('草稿')), true)
    h.state.failFetch = true
    const failed = await h.send({ key: h.row.key, botId: BOT, confirm: true })
    assert.equal(failed.error.code, 'refresh_failed'); assert.equal(h.state.queued.length, 0); assert.equal(h.fo.count('launch'), 0)
  } finally { h.done() }
})

test('worker dispatch: concurrent sends and status refreshes keep every ledger entry and chat link', async () => {
  const h = dispatchHarness({ rows: [43, 44] })
  try {
    h.state.chatList = []
    const keys = ['c|p|r|42', 'c|p|r|43', 'c|p|r|44']
    const status = (k: string[]) => h.handlers.get('dispatch.status')!({ keys: k })
    const results = await Promise.all([...keys.map(key => h.handlers.get('dispatch.send')!({ key, botId: BOT })), status(keys), status(keys)])
    assert.deepEqual(results.slice(0, 3).map((r: any) => r.state), ['accepted', 'accepted', 'accepted'])
    await Promise.all([status(keys), status(keys)])
    const ledger: any = h.store.get('dispatchLedger')
    assert.deepEqual(Object.keys(ledger).sort(), keys.sort())
    for (const key of keys) {
      const e = ledger[key], chat = h.chatOf(e.requestId)!
      assert.equal(e.chatId, chat.id, 'own chat for ' + key)
      assert.equal(e.prId, Number(key.split('|')[3]))
      assert.equal(chat.title.startsWith('PR ' + e.prId + ' 審核'), true)
    }
    assert.equal(h.state.queued.length, 3); assert.equal(h.fo.count('launch'), 3); assert.equal(h.fo.count('send'), 3)
  } finally { h.done() }
})

test('relay cleanup removes only settled files older than 7 days', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tfspr-clean-'))
  try {
    for (const d of ['queue', 'claimed', 'done', 'results', 'replies', 'briefs', 'tracking']) mkdirSync(join(dir, d), { recursive: true })
    const now = Date.parse('2026-12-20T00:00:00Z'), old = new Date('2026-12-01T00:00:00Z'), recent = new Date('2026-12-18T00:00:00Z')
    const id = (n: number) => n + '1111111-1111-4111-8111-111111111111'
    const put = (path: string, value: any, at: Date) => { writeFileSync(join(dir, path), JSON.stringify(value)); utimesSync(join(dir, path), at, at) }
    put('results/' + id(1) + '.json', { state: 'accepted', at: old.toISOString() }, old); put('done/' + id(1) + '.json', {}, old)
    put('results/' + id(2) + '.json', { state: 'sending', at: old.toISOString() }, old)
    put('results/' + id(3) + '.json', { state: 'failed', at: recent.toISOString() }, recent)
    put('queue/' + id(4) + '.json', {}, old); put('claimed/' + id(5) + '.json', {}, old)
    put('replies/msg_old1.json', [], old); put('replies/msg_new1.json', [], recent)
    put('heartbeat.json', {}, old); put('config.json.123.tmp', {}, old)
    put('briefs/' + id(1) + '.md', 'x', old); put('tracking/' + id(1) + '.json', {}, old); put('tracking/' + id(3) + '.json', {}, recent); put('briefs/' + id(3) + '.md', 'x', recent)
    const removed = cleanupRelay(dir, now)
    assert.deepEqual(removed, { results: 1, done: 1, replies: 1, temp: 1, tracking: 2, reports: 0, kept: 0 })
    for (const kept of ['tracking/' + id(3) + '.json', 'briefs/' + id(3) + '.md']) assert.equal(existsSync(join(dir, kept)), true, kept)
    for (const kept of ['results/' + id(2) + '.json', 'results/' + id(3) + '.json', 'queue/' + id(4) + '.json', 'claimed/' + id(5) + '.json', 'replies/msg_new1.json', 'heartbeat.json']) assert.equal(existsSync(join(dir, kept)), true, kept)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('collection URL setting: validated, escaped, and required for PR links', () => {
  assert.equal(parseBase(''), '')
  assert.equal(parseBase(' https://tfs.example.com/tfs/DefaultCollection/ '), BASE_URL)
  for (const bad of ['http://tfs.example.com/tfs', 'https://u:p@tfs.example.com/tfs', 'https://tfs.example.com/tfs?x=1', 'not a url']) assert.throws(() => parseBase(bad))
  assert.equal(prIdOf(URL42), '42')
  assert.equal(prIdOf('https://tfs.example.com/tfs/DefaultCollectionX/p/_git/r/pullrequest/42'), null)
  assert.equal(prIdOf('https://tfsXexample.com/tfs/DefaultCollection/p/_git/r/pullrequest/42'), null)
  assert.equal(prIdOf(URL42, ''), null)
  assert.equal(isReviewText(URL42 + ' 請審核'), true)
  assert.equal(isReviewText('https://evil.invalid/x 請審核'), false)
})

test('Orca support: features decide, only a definite "unsupported" blocks, and the result is probed once', async () => {
  assert.equal(versionBelow('1.4.274', '1.4.293'), true); assert.equal(versionBelow('1.4.293', '1.4.293'), false); assert.equal(versionBelow('1.5.0', '1.4.293'), false); assert.equal(versionBelow('1.10.0', '1.9.9'), false)
  const probe = (answer: (args: string[]) => { code: number | string; stdout: string; stderr?: string }) => {
    const calls: string[][] = []
    const d = createDispatcher({ dir: join(tmpdir(), 'tfspr-orca-' + process.pid), env: { ORCA_CLI_COMMAND: process.execPath }, exec: async (_f, args) => { calls.push(args); const r = answer(args); return { stderr: '', ...r } } })
    return { d, calls }
  }
  const json = (v: any) => JSON.stringify(v)
  const NEW_HELP = 'Usage: orca orchestration send --subject <text> [--chat <id|new> | --item <n>]'
  // Current Orca: status reports the version, agent read knows the command, send supports --chat new.
  const cur = probe(a => a[0] === 'status' ? { code: 0, stdout: json({ ok: true, result: { runtime: { appVersion: '1.4.293' } } }) } : a[0] === 'agent' ? { code: 1, stdout: json({ ok: false, error: { code: 'agent_unknown' } }) } : { code: 0, stdout: NEW_HELP })
  const ok = await cur.d.orcaSupport()
  assert.deepEqual([ok.ok, ok.tested, ok.version, ok.missing.length], [true, true, '1.4.293', 0])
  await cur.d.orcaSupport(); assert.equal(cur.calls.length, 3) // probed once per worker
  // Older but capable: allowed, flagged as untested.
  const mid = probe(a => a[0] === 'status' ? { code: 0, stdout: json({ ok: true, result: { runtime: { appVersion: '1.4.280' } } }) } : a[0] === 'agent' ? { code: 1, stdout: json({ ok: false, error: { code: 'agent_unknown' } }) } : { code: 0, stdout: NEW_HELP })
  const m = await mid.d.orcaSupport(); assert.deepEqual([m.ok, m.tested], [true, false])
  // Too old: no status version (falls back to --version), unknown agent read, send without --chat.
  const old = probe(a => a[0] === 'status' ? { code: 1, stdout: json({ ok: false, error: { code: 'invalid_argument', message: 'Unknown command: status' } }) } : a[0] === '--version' ? { code: 0, stdout: '1.4.250\n' } : a[0] === 'agent' ? { code: 1, stdout: json({ ok: false, error: { code: 'invalid_argument', message: 'Unknown command: agent read' } }) } : { code: 0, stdout: 'Usage: orca orchestration send --subject <text> [--to <bot>]' })
  const o = await old.d.orcaSupport()
  assert.equal(o.ok, false); assert.equal(o.version, '1.4.250'); assert.equal(o.missing.length, 2)
  assert.equal(o.message.startsWith('Orca 版本過低（目前 1.4.250）'), true); assert.equal(o.message.includes('1.4.293'), true); assert.equal(o.message.includes('TFS 查詢不受影響'), true)
  // CLI busy or failing: never blocks sending.
  const busy = probe(() => ({ code: 'timeout', stdout: '' }))
  const b = await busy.d.orcaSupport(); assert.equal(b.ok, true)
})

test('an Orca without the review features refuses to send or start the relay, with the version message', async () => {
  const message = 'Orca CLI 缺少新版審核派送需要的功能：建立 Chat 防重編號（--retry-launch）。請更新 Orca（建議 1.4.305 以上）；TFS 查詢不受影響。'
  const h = dispatchHarness()
  try {
    h.fo.faults.capabilities = { ok: false, version: '1.4.274', missing: ['建立 Chat 防重編號（--retry-launch）'], message }
    const r = await h.send({ key: h.row.key, botId: BOT })
    assert.equal(r.state, 'error'); assert.equal(r.error.code, 'orca_too_old'); assert.equal(r.error.message, message)
    assert.equal(h.state.queued.length, 0); assert.equal(h.state.relays, 0); assert.equal(h.state.fetches, 0)
    // Never a fallback to the old relay: it starts only for its own pending requests, and there are none.
    const relay = await h.handlers.get('relay.start')!({ botId: BOT })
    assert.equal(relay.started, false); assert.equal(relay.error.code, 'relay_not_needed'); assert.equal(h.state.relays, 0)
    assert.equal((await h.handlers.get('bot.orca')!({})).ok, false)
  } finally { h.done() }
})

// v0.4.5 regression: a reminder Orca refused is not recorded as sent, does not start the 60-minute reminder timer,
// and is tried again on the next (unchanged, once a minute) watch. An unknown outcome is never resent.
test('reminder send failure: not recorded as sent, no 60-minute timer, retried next minute; unknown outcome not resent', async () => {
  const f = relayFixture()
  try {
    const id = ID(1), t0 = Date.now(), min = 60000
    f.request(id)
    assert.equal(await f.run({}, t0), 0)
    const msg = f.result(id).messageId
    f.mail([f.status('r', msg, id, 'reviewing', '審核中', { chatId: CHAT(1) })])
    f.agents({ [CHAT(1)]: done() })
    assert.equal(await f.run({}, t0 + min), 0)
    assert.equal(await f.run({ FAKE_ALERT_FAIL: 'refused' }, t0 + 5 * min), 0)
    assert.equal(f.reminders().length, 1) // tried once
    let t = f.tracking(id)
    assert.equal(t.alerts.filter((a: any) => a.state === 'sent').length, 0)
    assert.equal(t.alerts.every((a: any) => a.state === 'failed'), true)
    assert.equal(t.escalatedAt, null, 'a refused reminder must not start the 60-minute timer')
    // The worker shows no reminder for it.
    const d = createDispatcher({ dir: f.dir })
    assert.equal(d.tracking(id).alerts.filter((a: any) => a.state !== 'failed').length, 0)
    // A tracking record written by 0.4.4 already started the timer before its failed send: that start does not count.
    writeFileSync(join(f.dir, 'tracking', id + '.json'), JSON.stringify({ ...t, escalatedAt: new Date(t0 + 5 * min).toISOString() }))
    // Still refused for over an hour: retried each watch, never a system timeout (only the 24-hour cap applies).
    for (const at of [6, 30, 70]) assert.equal(await f.run({ FAKE_ALERT_FAIL: 'refused' }, t0 + at * min), 0)
    assert.equal(f.reminders().length, 4)
    t = f.tracking(id)
    assert.equal(t.alerts.length, 1) // the failed attempt is replaced, not piled up
    assert.equal(f.replies(msg).some((r: any) => r.system), false)
    assert.equal(!!t.timedOutAt, false)
    // Orca accepts it now: sent once, and the 60-minute rule starts from this reminder.
    assert.equal(await f.run({}, t0 + 71 * min), 0)
    assert.equal(f.reminders().length, 5)
    t = f.tracking(id)
    assert.deepEqual(t.alerts.map((a: any) => a.state), ['sent'])
    assert.equal(Date.parse(t.escalatedAt), t0 + 71 * min)
    assert.equal(await f.run({}, t0 + 72 * min), 0)
    assert.equal(f.reminders().length, 5) // deduplicated after a real send
    assert.equal(await f.run({}, t0 + 130 * min), 0)
    assert.equal(f.replies(msg).some((r: any) => r.system === 'timeout'), false)
    assert.equal(await f.run({}, t0 + 132 * min), 0)
    assert.equal(f.replies(msg).some((r: any) => r.system === 'timeout'), true)
    assert.equal(f.reviews().length, 1)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
  // Outcome unknown (CLI died without an answer): not resent, not shown as sent, timer not started.
  const g = relayFixture()
  try {
    const id = ID(2), t0 = Date.now(), min = 60000
    g.request(id)
    assert.equal(await g.run({}, t0), 0)
    const msg = g.result(id).messageId
    g.mail([g.status('r', msg, id, 'reviewing', '審核中', { chatId: CHAT(1) })])
    g.agents({ [CHAT(1)]: done() })
    assert.equal(await g.run({}, t0 + min), 0)
    assert.equal(await g.run({ FAKE_ALERT_FAIL: 'silent' }, t0 + 5 * min), 0)
    assert.equal(await g.run({}, t0 + 6 * min), 0)
    assert.equal(g.reminders().length, 1)
    assert.deepEqual(g.tracking(id).alerts.map((a: any) => a.state), ['unknown'])
    assert.equal(g.tracking(id).escalatedAt, null)
  } finally { rmSync(g.root, { recursive: true, force: true }) }
})

test('worker shows only reminders that were really sent; legacy records without a send state still count', async () => {
  let track: any = null
  const h = dispatchHarness({ tracking: () => track })
  try {
    h.state.chatList = []
    const at = '2026-12-04T09:50:00.000Z'
    h.store.set('dispatchLedger', { [h.row.key]: { requestId: '77777777-7777-4777-8777-777777777777', prKey: h.row.key, prId: 42, prUrl: URL42, sha: h.row.sourceCommit, botId: BOT, botName: 'PR 審核', state: 'accepted', at, updatedAt: at, messageId: 'msg_a42', chatMode: 'review' } })
    track = { chatId: '', state: 'ended', alerts: [{ key: 'ended:x', kind: 'ended', at: '2026-12-04T10:30:00Z', state: 'failed' }], timedOutAt: null }
    let status = await h.handlers.get('dispatch.status')!({ keys: [h.row.key] })
    assert.equal(status[h.row.key].watch.alerts, 0)
    assert.equal('lastAlertAt' in status[h.row.key].watch, false)
    track = { ...track, alerts: [{ at: '2026-12-04T10:20:00Z', kind: 'stalled' }, { key: 'ended:x', kind: 'ended', at: '2026-12-04T10:30:00Z', state: 'unknown' }, { key: 'error:y', kind: 'error', at: '2026-12-04T10:40:00Z', state: 'sent' }] }
    status = await h.handlers.get('dispatch.status')!({ keys: [h.row.key] })
    assert.equal(status[h.row.key].watch.alerts, 2)
    assert.equal(status[h.row.key].watch.lastAlertAt, '2026-12-04T10:40:00Z')
  } finally { h.done() }
})

// v0.4.5 regression: the local review version is Source + Target SHA; records written before 0.4.5 have only Source.
test('Target SHA: recorded with the send, passed to the brief, and compared only when both sides have it', async () => {
  const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40)
  const entry = { state: 'accepted', at: '2026-12-04T10:00:00Z', sha: A, targetSha: B } as LedgerEntry
  assert.equal(confirmReasons(entry, [], 42, A, B)[0].includes('commit 未變更'), true)
  const moved = confirmReasons(entry, [], 42, A, C)[0]
  assert.equal(moved.includes('Target'), true); assert.equal(moved.includes('commit 未變更'), false)
  assert.equal(confirmReasons(entry, [], 42, C, C).length, 0) // new Source commit: no confirmation
  // Legacy record (no targetSha) or an unknown current target: Source alone decides, exactly as before.
  const legacy = { state: 'accepted', at: '2026-12-04T10:00:00Z', sha: A } as LedgerEntry
  assert.equal(confirmReasons(legacy, [], 42, A, C)[0].includes('commit 未變更'), true)
  assert.equal(confirmReasons(legacy, [], 42, A)[0].includes('commit 未變更'), true)
  assert.equal(confirmReasons(entry, [], 42, A, '')[0].includes('commit 未變更'), true)
  // Worker: the PR read right before sending gives both SHAs to the ledger and the relay request.
  const h = dispatchHarness()
  h.state.chatList = []
  h.fresh.targetCommit = B
  const sent = await h.send({ key: h.row.key, botId: BOT })
  assert.equal(sent.state, 'accepted')
  assert.equal(sent.entry.sha, A); assert.equal(sent.entry.targetSha, B)
  assert.equal(h.state.queued[0].sha, A); assert.equal(h.state.queued[0].targetSha, B)
  assert.equal((h.store.get('dispatchLedger') as any)[h.row.key].targetSha, B)
  h.fresh.targetCommit = C
  const again = await h.send({ key: h.row.key, botId: BOT })
  assert.equal(again.state, 'confirm'); assert.equal(again.reasons[0].includes('Target'), true)
  // No target known (older TFS answer): nothing undefined crosses the host boundary.
  const n = dispatchHarness()
  n.state.chatList = []
  const plain = await n.send({ key: n.row.key, botId: BOT })
  assert.equal('targetSha' in plain.entry, false)
  // Relay: the brief names both SHAs; a request queued by 0.4.4 (no targetSha) still goes out.
  const f = relayFixture()
  try {
    f.request(ID(1), { targetSha: B }); f.request(ID(2), { prId: 43, prUrl: URL42.replace('/42', '/43') })
    assert.equal(await f.run(), 0)
    assert.equal(f.reviews().length, 2)
    const briefOf = (id: string) => readFileSync(join(f.dir, 'briefs', id + '.md'), 'utf8')
    assert.equal(briefOf(ID(1)).includes('Target：' + B), true)
    assert.equal(briefOf(ID(1)).includes('Source：' + A), true)
    assert.equal(briefOf(ID(2)).includes('Target：未提供'), true)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
  // core: the PR list/detail answer's lastMergeTargetCommit is kept, lower-cased; anything else is empty.
  const raw = { repository: { id: 'r', name: 'R', project: { id: 'p' } }, pullRequestId: 7, createdBy: { id: 'u' }, status: 'active', lastMergeSourceCommit: { commitId: A }, lastMergeTargetCommit: { commitId: 'D'.repeat(40) } }
  assert.equal(normalize(raw, { id: 'p', name: 'P', description: '' }, 'c').targetCommit, 'd'.repeat(40))
  assert.equal(normalize({ ...raw, lastMergeTargetCommit: { commitId: 'x' } }, { id: 'p', name: 'P', description: '' }, 'c').targetCommit, '')
})

// Reinstalling the plugin clears its storage (the dispatch ledger) but not the relay directory. The relay's own
// record of what was sent (done/ + an accepted result, kept 7 days) still tells which version this Bot was given.
test('after a reinstall the relay record of the last send decides: new commit sends directly, same version asks', async () => {
  const A = 'a'.repeat(40), B = 'b'.repeat(40)
  const root = mkdtempSync(join(tmpdir(), 'tfspr-sent-')), dir = join(root, 'relay')
  try {
    for (const sub of ['done', 'results']) mkdirSync(join(dir, sub), { recursive: true })
    const sent = (id: string, extra: any, state = 'accepted', at = '2026-12-04T09:00:00.000Z') => {
      writeFileSync(join(dir, 'done', id + '.json'), JSON.stringify({ requestId: id, botId: BOT, botName: 'PR 審核', prId: 42, prUrl: URL42, sha: A, expiresAt: at, ...extra }))
      writeFileSync(join(dir, 'results', id + '.json'), JSON.stringify({ requestId: id, at, state, messageId: 'msg_x' }))
    }
    sent(ID(1), {}, 'accepted', '2026-12-04T09:00:00.000Z')
    sent(ID(2), { sha: B }, 'failed', '2026-12-04T11:00:00.000Z') // not delivered: never counts
    sent(ID(3), { botId: '2d5a1c33-8389-4795-8428-20ca32bbaab7' }, 'accepted', '2026-12-04T12:00:00.000Z') // another Bot
    sent(ID(4), { prId: 43, prUrl: URL42.replace('/42', '/43'), sha: B }, 'accepted', '2026-12-04T12:00:00.000Z') // another PR
    const d = createDispatcher({ dir, legacyDir: join(root, 'none') })
    const last = d.lastSent(URL42, BOT)!
    assert.equal(last.requestId, ID(1)); assert.equal(last.sha, A); assert.equal(last.state, 'accepted')
    assert.equal(d.lastSent(URL42.replace('/42', '/44'), BOT), undefined)
  } finally { rmSync(root, { recursive: true, force: true }) }
  // Worker: empty ledger (reinstalled), the Bot still has an older "PR 42 Code Review" chat and review comments.
  let record: any = { requestId: ID(1), prKey: 'c|p|r|42', prId: 42, prUrl: URL42, sha: A, botId: BOT, botName: 'PR 審核', state: 'accepted', at: '2026-12-04T09:00:00.000Z', updatedAt: '2026-12-04T09:00:00.000Z', chatMode: 'review' }
  const h = dispatchHarness({ lastSent: () => record })
  h.fresh.sourceCommit = B
  const direct = await h.send({ key: h.row.key, botId: BOT })
  assert.equal(direct.state, 'accepted', 'a new commit after a send the relay remembers goes out without asking')
  assert.equal(h.state.queued[0].sha, B)
  // Same version as the remembered send: asks first, naming the earlier send.
  const s = dispatchHarness({ lastSent: () => record })
  const ask = await s.send({ key: s.row.key, botId: BOT })
  assert.equal(ask.state, 'confirm'); assert.equal(ask.reasons[0].includes('commit 未變更'), true)
  assert.equal(s.state.queued.length, 0)
  // The remembered send is written back to plugin storage, for this PR and this Bot.
  const stored = (s.store.get('dispatchBotLedger') as any)[JSON.stringify([s.row.key, BOT])]
  assert.equal(stored.requestId, ID(1)); assert.equal(stored.sha, A); assert.equal(stored.prKey, s.row.key)
  assert.equal((s.store.get('dispatchLedger') as any)[s.row.key].requestId, ID(1))
  // Nothing remembered anywhere: the older chat still asks, as before.
  record = undefined
  const n = dispatchHarness({ lastSent: () => record })
  n.fresh.sourceCommit = B
  assert.equal((await n.send({ key: n.row.key, botId: BOT })).state, 'confirm')
})

test('after a reinstall the list status restores the last send of each Bot for a listed PR into storage, once, without TFS reads', async () => {
  const OTHER = '2d5a1c33-8389-4795-8428-20ca32bbaab7', A = 'a'.repeat(40), B = 'b'.repeat(40)
  const rec = (id: string, botId: string, at: string, extra: any = {}) => ({ requestId: id, prKey: '', prId: 42, prUrl: URL42, sha: A, botId, botName: botId === BOT ? 'PR 審核' : '另一個 Bot', state: 'accepted', at, updatedAt: at, chatMode: 'review', messageId: 'msg_' + id.slice(0, 7), ...extra })
  const records = [
    rec(ID(1), BOT, '2026-12-04T08:00:00.000Z'), rec(ID(2), BOT, '2026-12-04T09:00:00.000Z', { sha: B }),
    rec(ID(3), OTHER, '2026-12-04T07:00:00.000Z'), { ...rec(ID(4), BOT, '2026-12-04T12:00:00.000Z'), prId: 43, prUrl: URL42.replace('/42', '/43') },
  ]
  let scans = 0
  const replies = (msg: string) => msg === 'msg_' + ID(2).slice(0, 7) ? [{ id: 'done', requestId: ID(2), phase: 'completed', body: '審核完成' }] : []
  const h = dispatchHarness({ sentRecords: () => { scans++; return records }, replies })
  const status = await h.handlers.get('dispatch.status')!({ keys: [h.row.key, 'c|p|r|404'] })
  const entry = status[h.row.key]
  assert.equal(entry.requestId, ID(2)); assert.equal(entry.sha, B) // newest send of PR 42 wins the PR row
  assert.equal(phaseOf(entry), 'completed')
  assert.equal(entry.refreshedFor, ID(2)) // an ended review is not re-read from TFS because of the restore
  assert.equal(h.state.fetches, 0)
  const byBot = h.store.get('dispatchBotLedger') as any
  assert.equal(byBot[JSON.stringify([h.row.key, BOT])].requestId, ID(2))
  assert.equal(byBot[JSON.stringify([h.row.key, OTHER])].requestId, ID(3)) // the other Bot's history comes back too
  assert.equal(Object.keys(byBot).length, 2) // PR 43 is not listed: not restored
  assert.equal(scans, 1)
  // Later polls do not scan the relay files again.
  await h.handlers.get('dispatch.status')!({ keys: [h.row.key, 'c|p|r|404'] })
  assert.equal(scans, 1)
  // An existing record is never replaced by the relay files.
  const k = dispatchHarness({ sentRecords: () => { scans++; return records }, replies })
  await k.send({ key: k.row.key, botId: BOT, confirm: true })
  const sentId = (k.store.get('dispatchLedger') as any)[k.row.key].requestId
  scans = 0
  assert.equal((await k.handlers.get('dispatch.status')!({ keys: [k.row.key] }))[k.row.key].requestId, sentId)
  assert.equal(scans, 0)
})

// ---- v0.4.7: structured TFSPR-STATUS (schemaVersion 2), no plugin metadata in TFS, history-based repeat check ----

const SRC = 'a'.repeat(40), TGT = 'b'.repeat(40)
const v2review = (extra: any = {}) => ({ conclusion: 'changes_required', sourceSha: SRC, targetSha: TGT, reviewedAt: '2026-12-08T10:00:00Z', issues: [{ severity: 'high', title: '檔案上傳缺少安全性驗證' }, { severity: 'medium', title: '異常處理可能導致資料不一致' }], limitations: [], ...extra })

test('brief and Home Chat text: structured report spec, no [TFSPR-REVIEW] request, metadata forbidden in TFS comments and PushNotification', async () => {
  const f = relayFixture()
  try {
    f.request(ID(1), { targetSha: TGT, reviewCheck: 'none' }); f.request(ID(2), { prId: 43, prUrl: URL42.replace('/42', '/43'), allowRepeat: true }); f.request(ID(3), { prId: 44, prUrl: URL42.replace('/42', '/44') })
    assert.equal(await f.run(), 0)
    const brief = (id: string) => readFileSync(join(f.dir, 'briefs', id + '.md'), 'utf8'), b = brief(ID(1))
    // No instruction to attach plugin metadata to TFS; only the explicit prohibition names the old marker.
    assert.equal(b.includes('附 [TFSPR-REVIEW]'), false); assert.equal(b.split('[TFSPR-REVIEW]').length, 2)
    assert.equal(/嚴禁寫入 PR 留言、逐段註解、審核總結及 PushNotification/.test(b), true)
    assert.equal(b.includes('即使 SOUL.md 有相反要求'), true)
    for (const needed of ['"sourceSha":"<實際審核的完整 Source SHA>"', '"targetSha":"<實際審核的完整 Target SHA>"', '"reviewedAt":"<ISO 8601>"', 'critical|high|medium|low', '"limitations":[]', '"failureReason":"<原因>"', '填 null', '確定零問題才填 []', '單行 [TFSPR-STATUS] JSON']) assert.equal(b.includes(needed), true, needed)
    // Every example status line in the brief is one line of valid JSON carrying this request ID.
    for (const l of b.split('\n').filter(x => x.includes('[TFSPR-STATUS] {'))) { const json = JSON.parse(l.slice(l.indexOf('{'))); assert.equal(json.requestId, ID(1)); assert.equal(json.schemaVersion, 2) }
    // The repeat decision comes from the plugin; the Bot is not sent looking for plugin markers.
    assert.equal(b.includes('本機審核歷程沒有本 Bot 完成此 Source／Target 版本的紀錄'), true); assert.equal(b.includes('不需搜尋 TFS 留言中的外掛標記'), true)
    assert.equal(brief(ID(2)).includes('使用者已在外掛確認'), true); assert.equal(brief(ID(3)).includes('外掛無法確認本機審核歷程'), true)
    for (const id of [ID(1), ID(2), ID(3)]) assert.equal(brief(id).includes('先回報 needs_confirmation'), false)
    const home = f.reviews()[0].body
    for (const needed of ['只補上 "chatId"', '不得增刪改寫', '不另請 AI 整理', '不得寫入 TFS 或 PushNotification', '"schemaVersion":2']) assert.equal(home.includes(needed), true, needed)
    // No review rules or full SOUL repeated in either text.
    for (const rule of ['問題等級', '發布前檢查', '嚴重：', '商業邏輯']) assert.equal(b.includes(rule) || home.includes(rule), false, rule)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('relay: Home Chat forwards the structured result (over 4000 chars) with chatId; it is stored whole and apart from the text', async () => {
  const f = relayFixture()
  try {
    const one = ID(1), two = ID(2)
    f.request(one, { targetSha: TGT }); f.request(two, { prId: 43, prUrl: URL42.replace('/42', '/43'), targetSha: TGT })
    assert.equal(await f.run(), 0)
    const m1 = f.result(one).messageId, m2 = f.result(two).messageId
    const issues = Array.from({ length: 60 }, (_, i) => ({ severity: ['critical', 'high', 'medium', 'low'][i % 4], title: '問題摘要第 ' + i + ' 項：' + '影響說明'.repeat(12) }))
    const line = (id: string, phase: string, extra: any) => '[TFSPR-STATUS] ' + JSON.stringify({ schemaVersion: 2, requestId: id, phase, ...extra })
    const final = line(one, 'completed', { review: v2review({ issues }), chatId: CHAT(1) }) + '\n🔴 審核未通過\n' + '說明'.repeat(3000)
    assert.equal(final.split('\n')[0].length > 4000, true)
    f.mail([
      { id: 'a1', type: 'status', payload: { requestId: m1 }, body: line(one, 'reviewing', { chatId: CHAT(1) }) + '\n審核中' },
      { id: 'd1', type: 'status', payload: { requestId: m1 }, body: final },
      // The same final mailed again, and another request's result on this message: neither adds anything.
      { id: 'd1', type: 'status', payload: { requestId: m1 }, body: final },
      { id: 'x1', type: 'status', payload: { requestId: m1 }, body: line(two, 'completed', { review: v2review() }) + '\n冒用' },
      // A broken structured result: the phase stays known, no result is made up.
      { id: 'd2', type: 'status', payload: { requestId: m2 }, body: line(two, 'completed', { review: v2review({ conclusion: 'looks good' }) }) + '\n🟢 審核通過' },
    ])
    assert.equal(await f.run(), 0)
    const list = f.replies(m1)
    assert.deepEqual(list.map((r: any) => r.id), ['a1', 'd1'])
    const d1 = list[1]
    assert.equal(d1.body.startsWith('🔴 審核未通過'), true); assert.equal(d1.body.length, 4000) // the text keeps its limit
    assert.equal(d1.body.includes('schemaVersion') || d1.body.includes('[TFSPR-STATUS]'), false)
    assert.deepEqual([d1.phase, d1.schemaVersion, d1.chatId, 'review' in d1], ['completed', 2, CHAT(1), false])
    const reports = readJson(join(f.dir, 'reports', one + '.json'))
    assert.equal(reports.length, 1); assert.equal(reports[0].replyId, 'd1'); assert.equal(reports[0].review.issues.length, 60)
    assert.equal(f.replies('unmatched')[0].body, '冒用'); assert.equal(existsSync(join(f.dir, 'reports', two + '.json')), false)
    const d2 = f.replies(m2)[0]
    assert.deepEqual([d2.phase, d2.reportError], ['completed', 'review_invalid_conclusion'])
    const history = createReviewHistory(join(f.root, 'review-history'))
    const r1 = history.query({ requestId: one })[0], r2 = history.query({ requestId: two })[0]
    assert.deepEqual([r1.verdict, r1.issueTotal, r1.issueCounts.critical, r1.reviewedSourceSha, r1.chatId, r1.completedAt], ['changes', 60, 15, SRC, CHAT(1), '2026-12-08T10:00:00.000Z'])
    assert.deepEqual([r2.botState, r2.verdict, r2.issueTotal, r2.structuredError], ['completed', null, null, 'review_invalid_conclusion'])
    assert.equal(f.heartbeat().pendingReviews, 0)
    // Restarted relay: nothing is collected twice, the result stays.
    assert.equal(await f.run(), 0)
    assert.equal(readJson(join(f.dir, 'reports', one + '.json')).length, 1)
    assert.equal(history.query({ requestId: one })[0].issueTotal, 60)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('worker: a completed review of this exact version by this Bot asks first; sends, failures, other Bots and new versions do not', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tfspr-repeat-'))
  try {
    const history = createReviewHistory(join(root, 'review-history'))
    const base = { prId: 42, prKey: 'c|p|r|42', prUrl: URL42, botName: 'PR 審核', sha: SRC, targetSha: TGT, state: 'accepted', at: '2026-12-04T08:00:00.000Z', updatedAt: '2026-12-04T08:00:00.000Z', comm: 2, snapshot: { reviewType: 'comprehensive', reviewLabel: '綜合 PR 審核' } } // v0.8.0 records carry their scope; only a review of the Bot's current scope counts as the same version
    const done = (requestId: string, botId: string, review: any, phase = 'completed', at = base.at) => history.ingest({ ...base, at, updatedAt: at, requestId, botId, messageId: 'msg_' + requestId.slice(0, 7), replies: [{ id: 'r' + requestId, requestId, phase, schemaVersion: 2, at: '2026-12-04T09:00:00.000Z' }], reports: [{ replyId: 'r' + requestId, requestId, phase, receivedAt: '2026-12-04T09:00:00.000Z', ...(phase === 'failed' ? { failureReason: '草稿' } : { review }) }] })
    const OTHER = '2d5a1c33-8389-4795-8428-20ca32bbaab7'
    done(ID(1), OTHER, v2review()) // another Bot reviewed this version
    done(ID(2), BOT, null, 'failed') // this Bot failed on it
    const h = dispatchHarness({ history, chats: async () => [] })
    h.fresh.targetCommit = TGT
    // v0.8.0: another Bot reviewed this version: the person chooses (never taken as this Bot's review).
    const ask0 = await h.send({ key: h.row.key, botId: BOT })
    assert.equal(ask0.state, 'confirm'); assert.equal(ask0.choices.some((c: any) => c.basis === 'none'), true)
    const first = await h.send({ key: h.row.key, botId: BOT, basis: 'none' })
    assert.equal(first.state, 'accepted'); assert.equal(h.state.queued[0].reviewCheck, 'none'); assert.equal(h.state.queued[0].reviewKind, 'initial')
    // This Bot completed the same Source/Target: asks, naming the result; confirming allows the re-review.
    done(ID(3), BOT, v2review({ conclusion: 'passed', issues: [] }), 'completed', '2026-12-04T08:30:00.000Z')
    const k = dispatchHarness({ history, chats: async () => [] })
    k.fresh.targetCommit = TGT
    const ask = await k.send({ key: k.row.key, botId: BOT })
    assert.equal(ask.state, 'confirm'); assert.equal(ask.reasons.some((r: string) => r.includes('相同版本') && r.includes('審核通過')), true)
    const yes = await k.send({ key: k.row.key, botId: BOT, confirm: true })
    assert.equal(yes.state, 'accepted'); assert.equal(k.state.queued[0].reviewKind, 'repeat')
    // Target moved: a new version, sent without asking.
    const m = dispatchHarness({ history, chats: async () => [] })
    m.fresh.targetCommit = 'c'.repeat(40)
    assert.equal((await m.send({ key: m.row.key, botId: BOT })).state, 'accepted')
    // v0.7.2: no history available means the result could not be saved: nothing is sent (the worker saves results now).
    const n = dispatchHarness({ history: null, chats: async () => [] })
    const none = await n.send({ key: n.row.key, botId: BOT })
    assert.equal(none.error.code, 'data_center'); assert.equal(n.fo.count('launch'), 0)
    // The shared query handler answers from the history only.
    const s = await k.handlers.get('reviewHistory.summary')!({ prUrl: URL42, botId: BOT, sourceSha: SRC, targetSha: TGT })
    assert.equal(s.latest.requestId, ID(3)); assert.equal(s.latest.versionState, 'current'); assert.deepEqual(s.latest.counts, { critical: 0, high: 0, medium: 0, low: 0 })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('stage 3 worker: review digests come in one batch from the history, per tracked request and Bot, cached until the history changes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tfspr-digest-'))
  try {
    const history = createReviewHistory(join(root, 'review-history'))
    const base = { prId: 42, prKey: 'c|p|r|42', prUrl: URL42, botName: 'PR 審核', sha: SRC, targetSha: TGT, state: 'accepted', at: '2026-12-04T08:00:00.000Z', updatedAt: '2026-12-04T08:00:00.000Z' }
    const done = (requestId: string, botId: string, review: any, at = base.at) => history.ingest({ ...base, at, updatedAt: at, requestId, botId, messageId: 'msg_' + requestId.slice(0, 7), replies: [{ id: 'r' + requestId, requestId, phase: 'completed', schemaVersion: 2, at }], reports: [{ replyId: 'r' + requestId, requestId, phase: 'completed', receivedAt: at, review }] })
    const OTHER = '2d5a1c33-8389-4795-8428-20ca32bbaab7'
    done(ID(1), BOT, v2review())
    done(ID(2), OTHER, v2review({ conclusion: 'passed', issues: [] }), '2026-12-04T09:00:00.000Z')
    let queries = 0
    const counted = { ...history, query: (f: any) => { queries++; return history.query(f) } }
    const h = dispatchHarness({ history: counted })
    h.row.targetCommit = TGT
    const digests = h.handlers.get('reviewHistory.digests')!
    // Nothing sent from this panel: the selected Bot's history only, never the other Bot's later pass.
    let r = await digests({ keys: [h.row.key, 'unknown-key'], botId: BOT })
    assert.deepEqual(Object.keys(r), [h.row.key])
    assert.equal(r[h.row.key].current.requestId, ID(1)); assert.equal(r[h.row.key].current.conclusion, 'changes'); assert.equal(r[h.row.key].current.total, 2)
    assert.equal(r[h.row.key].current.versionState, 'current'); assert.equal(r[h.row.key].reviewCount, 1)
    // A newer send of this Bot is in flight: it is the current task, the earlier result stays apart as lastValid.
    const ledger = { [h.row.key]: { ...base, requestId: ID(3), botId: BOT, state: 'accepted', at: '2026-12-04T10:00:00.000Z', updatedAt: '2026-12-04T10:00:00.000Z', replies: [] } }
    await h.store.set('dispatchLedger', ledger); history.ingest(ledger[h.row.key])
    r = await digests({ keys: [h.row.key], botId: OTHER })
    assert.equal(r[h.row.key].botId, BOT, 'the tracked send decides the Bot, not the selection')
    assert.equal(r[h.row.key].current.requestId, ID(3)); assert.equal(r[h.row.key].current.conclusion, null); assert.equal(r[h.row.key].lastValid.requestId, ID(1))
    // Unchanged history: answered from the cache, no TFS read and no Orca call.
    const before = queries
    await digests({ keys: [h.row.key] }); await digests({ keys: [h.row.key] })
    assert.equal(queries, before); assert.equal(h.state.fetches, 0); assert.equal(h.state.relays, 0)
    // A new Source commit on the PR: the same result is now outdated.
    h.row.sourceCommit = 'c'.repeat(40)
    r = await digests({ keys: [h.row.key] })
    assert.equal(r[h.row.key].lastValid.versionState, 'outdated')
    // The history changed: read again.
    done(ID(4), BOT, v2review({ conclusion: 'passed', issues: [] }), '2026-12-04T11:00:00.000Z')
    await digests({ keys: [h.row.key] })
    assert.equal(queries, before + 1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('upgrade v4 → v5: the v4 relay keeps its pending answers; v5 reads them, never writes to the old queue, restores old sends', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tfspr-v5-')), dir = join(root, 'relay-v5'), v4 = join(root, 'relay-v4'), v3 = join(root, 'relay')
  try {
    for (const d of ['queue', 'results', 'replies', 'tracking', 'done']) mkdirSync(join(v4, d), { recursive: true })
    writeFileSync(join(v4, 'heartbeat.json'), JSON.stringify({ version: 4, handle: 'term_v4', state: 'running', at: new Date().toISOString(), pendingReviews: 2 }))
    const pending = ID(7)
    writeFileSync(join(v4, 'done', pending + '.json'), JSON.stringify({ requestId: pending, botId: BOT, botName: 'PR 審核', prId: 42, prUrl: URL42, sha: SRC }))
    writeFileSync(join(v4, 'results', pending + '.json'), JSON.stringify({ requestId: pending, state: 'accepted', messageId: 'msg_v4a', at: '2026-12-08T01:00:00.000Z' }))
    writeFileSync(join(v4, 'replies', 'msg_v4a.json'), JSON.stringify([{ id: 'x', requestId: pending, phase: 'reviewing', chatId: CHAT(4), body: '審核中' }]))
    writeFileSync(join(v4, 'tracking', pending + '.json'), JSON.stringify({ requestId: pending, messageId: 'msg_v4a', chatId: CHAT(4), alerts: [] }))
    const d = createDispatcher({ dir, legacyDirs: [{ dir: v4, chatMode: 'review' }, { dir: v3, chatMode: 'home' }], env: {} })
    assert.equal(d.relayStatus().running, false); assert.deepEqual([d.relayStatus().legacy?.version, d.relayStatus().legacy?.pendingReviews], [4, 2])
    assert.equal(d.result(pending).messageId, 'msg_v4a'); assert.equal(d.replies('msg_v4a')[0].body, '審核中'); assert.equal(d.tracking(pending).chatId, CHAT(4))
    const restored = d.sentRecords().find(e => e.requestId === pending)!
    assert.equal(restored.chatMode, 'review')
    // A running v5 relay takes new requests; the v4 queue never sees one.
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'heartbeat.json'), JSON.stringify({ version: 5, handle: 'term_v5', state: 'running', at: new Date().toISOString() }))
    assert.equal(await d.ensureRelay({ id: BOT, name: 'PR 審核', paused: false }), 'term_v5')
    d.enqueue({ requestId: ID(1), botId: BOT, botName: 'PR 審核', allowRepeat: false, reviewCheck: 'none', prId: 42, prUrl: URL42, sha: SRC, expiresAt: new Date().toISOString() })
    assert.equal(existsSync(join(dir, 'queue', ID(1) + '.json')), true); assert.equal(readdirSync(join(v4, 'queue')).length, 0)
    // A v4 relay in the v5 directory is refused, never fed the new brief.
    writeFileSync(join(dir, 'heartbeat.json'), JSON.stringify({ version: 4, handle: 'term_x', state: 'running', at: new Date().toISOString() }))
    await assert.rejects(() => d.ensureRelay({ id: BOT, name: 'PR 審核', paused: false }), (e: any) => e.code === 'relay_upgrade')
    // A request the old worker left in the v4 queue can still be withdrawn; history imports every directory.
    writeFileSync(join(v4, 'queue', ID(8) + '.json'), '{}')
    assert.equal(d.withdraw(ID(8)), true)
    d.migrateHistory()
    assert.equal(d.history!.query({ requestId: pending })[0].chatId, CHAT(4))
    assert.deepEqual(d.relayDirs(), [dir, v4, v3])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('stage 4 worker: the detail history lists every task newest first, numbered by send time; trends skip unknown totals; chats open only for their own task', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tfspr-timeline-'))
  try {
    const history = createReviewHistory(join(root, 'review-history'))
    const base = { prId: 42, prKey: 'c|p|r|42', prUrl: URL42, botName: 'PR 審核', sha: SRC, targetSha: TGT, state: 'accepted' }
    const send = (n: number, at: string, report: any, reportAt = at, extra: any = {}) => history.ingest({ ...base, requestId: ID(n), botId: BOT, chatId: CHAT(n), messageId: 'msg_' + n, at, updatedAt: reportAt, ...extra,
      replies: report ? [{ id: 'r' + n, requestId: ID(n), phase: report.phase, schemaVersion: 2, at: reportAt }] : [],
      reports: report ? [{ replyId: 'r' + n, requestId: ID(n), phase: report.phase, receivedAt: reportAt, ...(report.phase === 'failed' ? { failureReason: '缺少建置工具' } : { review: report.review }) }] : [] })
    // 1 and 2 review the same commit; 1 reports late (after 3 was sent) and must stay first in order.
    send(1, '2026-12-04T08:00:00.000Z', { phase: 'completed', review: v2review() }, '2026-12-04T12:00:00.000Z')
    send(2, '2026-12-04T09:00:00.000Z', { phase: 'completed', review: v2review({ issues: [{ severity: 'high', title: '檔案上傳缺少安全性驗證' }] }) })
    send(3, '2026-12-04T10:00:00.000Z', { phase: 'failed' })
    send(4, '2026-12-04T11:00:00.000Z', { phase: 'completed', review: v2review({ conclusion: 'passed', issues: [] }) })
    send(5, '2026-12-04T11:30:00.000Z', null, '2026-12-04T11:30:00.000Z', { chatId: undefined })
    const opened: string[] = []
    const h = dispatchHarness({ history, chats: async () => [{ id: CHAT(2), title: 'PR 42' }, { id: CHAT(4), title: 'PR 42' }], openChat: async (_b: any, id: string) => { opened.push(id) } })
    h.row.targetCommit = TGT
    const detail = h.handlers.get('reviewHistory.detail')!
    const r = await detail({ key: h.row.key, botId: BOT })
    assert.equal(r.total, 5); assert.equal(r.completed, 3); assert.equal(r.incomplete + r.running, 2)
    assert.deepEqual(r.items.map((i: any) => i.requestId), [ID(5), ID(4), ID(3), ID(2), ID(1)])
    assert.deepEqual(r.items.map((i: any) => i.ordinal), [5, 4, 3, 2, 1])
    assert.equal(r.items[2].outcome, 'incomplete'); assert.equal(r.items[2].total, null, 'a failed review has no count, never 0')
    assert.equal(r.items[3].sourceSha, r.items[4].sourceSha, 'the same commit twice: two entries')
    assert.deepEqual(r.trends[0].points.map((p: any) => p.total), [2, 1, 0], 'only completed reviews with a known total')
    const page = await detail({ key: h.row.key, botId: BOT, offset: 2, limit: 2 })
    assert.deepEqual(page.items.map((i: any) => i.requestId), [ID(3), ID(2)]); assert.equal(page.total, 5)
    // Chats: only the one recorded for that task; a closed one is reported, nothing is recreated.
    const open = h.handlers.get('reviewHistory.openChat')!
    assert.deepEqual(await open({ key: h.row.key, requestId: ID(2) }), { opened: true }); assert.deepEqual(opened, [CHAT(2)])
    assert.equal((await open({ key: h.row.key, requestId: ID(1) })).message, '這次審核的 chat 已不存在或已關閉；歷程內容仍可閱讀。')
    assert.equal((await open({ key: h.row.key, requestId: ID(5) })).message, '這次審核沒有可靠的審核 chat 紀錄。')
    assert.equal((await open({ key: h.row.key, requestId: ID(9) })).message, '找不到這次審核的紀錄。')
    h.row.web = BASE_URL + '/p1/_git/r1/pullrequest/43'
    assert.equal((await open({ key: h.row.key, requestId: ID(2) })).opened, false, 'another PR never opens this PR chat')
    assert.deepEqual(opened, [CHAT(2)]); assert.equal(h.state.fetches, 0); assert.equal(h.state.queued.length, 0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// ---- v0.7.2: dispatch settings, CLI status, legacy relay transition, task actions ----

test('v0.7.2 dispatch settings: new installs send directly, upgrades keep Home Chat; decided once and never changed behind the person', async () => {
  const fresh = dispatchHarness()
  try {
    fresh.store.delete('dispatchSettings.v1')
    const s = await fresh.handlers.get('bot.settings')!({})
    assert.equal(s.mode, 'direct'); assert.equal((fresh.store.get('dispatchSettings.v1') as any).origin, 'new'); assert.equal(s.rev, 1); assert.equal(s.model, '')
    // Written once: a later first send does not turn it into an "upgrade".
    await fresh.send({ key: fresh.row.key, botId: BOT }, BOT)
    assert.equal((await fresh.handlers.get('bot.settings')!({})).mode, 'direct')
  } finally { fresh.done() }
  const old = dispatchHarness()
  try {
    old.store.delete('dispatchSettings.v1')
    old.store.set('dispatchBot', BOT) // v0.7.1 saved a global Bot
    const s = await old.handlers.get('bot.settings')!({})
    assert.equal(s.mode, 'home'); assert.equal((old.store.get('dispatchSettings.v1') as any).origin, 'upgrade'); assert.equal(s.origin, 'migrated')
  } finally { old.done() }
  // An unreadable or malformed settings value is reported, never replaced by a default.
  const bad = dispatchHarness()
  try {
    bad.store.set('dispatchSettings.v1', { mode: 'relay' })
    const s = await bad.handlers.get('bot.settings')!({})
    assert.equal(s.ok, false); assert.equal(s.error.code, 'settings_corrupt')
    const r = await bad.send({ key: bad.row.key, botId: BOT })
    assert.equal(r.error.code, 'target_unknown'); assert.equal(bad.fo.count('launch'), 0)
  } finally { bad.done() }
})

test('v0.7.2 settings changes: revision checked, Model and Effort checked against Orca, Home Chat mode carries no Model; stale panels send nothing', async () => {
  const h = dispatchHarness()
  try {
    const set = (v: any) => h.handlers.get('bot.settings.set')!(v)
    assert.equal((await set({ rev: 9, mode: 'direct' })).error.code, 'settings_stale')
    assert.equal((await set({ rev: 1, mode: 'direct', model: 'no-such-model' })).error.code, 'model_unavailable')
    assert.equal((await set({ rev: 1, mode: 'direct', model: 'claude-sonnet-5-5', effort: 'high' })).error.code, 'effort_unavailable')
    assert.equal((await set({ rev: 1, mode: 'relay' })).error.code, 'invalid_params')
    const ok = await set({ rev: 1, mode: 'direct', model: 'claude-sonnet-5-5', effort: 'low' })
    assert.equal(ok.ok, true); assert.equal(ok.rev, 2); assert.equal(ok.model, 'claude-sonnet-5-5')
    const models = await h.handlers.get('bot.models')!({})
    assert.equal(models.agent, 'claude'); assert.equal(models.models.some((m: any) => m.id === 'claude-opus-5-5' && m.isDefault), true)
    // The panel still showed revision 1: refused before anything is created.
    h.state.chatList = []
    const stale = await h.send({ key: h.row.key, botId: BOT, settingsRev: 1 })
    assert.equal(stale.error.code, 'settings_changed'); assert.equal(h.fo.count('launch'), 0)
    const sent = await h.send({ key: h.row.key, botId: BOT, settingsRev: 2 })
    assert.equal(sent.state, 'accepted')
    const chat = h.chatOf(sent.entry.requestId)!
    assert.equal(chat.model, 'claude-sonnet-5-5'); assert.equal(chat.effort, 'low')
    assert.equal(sent.entry.snapshot.model, 'claude-sonnet-5-5'); assert.equal(sent.entry.snapshot.rev, 2)
    // Home Chat mode: Model / Effort are not used (Home Chat launches the review chat itself).
    const home = await set({ rev: 2, mode: 'home', model: 'claude-sonnet-5-5', effort: 'low' })
    assert.equal(home.mode, 'home'); assert.equal(home.model, ''); assert.equal(home.effort, '')
  } finally { h.done() }
})

test('v0.7.2 Home Chat mode through the worker: the Home Chat gets the delegation brief, the worker follows the child chat it reports', async () => {
  const h = dispatchHarness()
  try {
    h.store.set('dispatchSettings.v1', { mode: 'home', model: '', effort: '', rev: 3 })
    h.state.chatList = [{ id: h.fo.homeA.id, title: 'Home', home: true }]
    let child: any
    h.fo.onBrief = (chat, req) => { if (chat.home) setTimeout(async () => { child = await h.fo.delegate(req) }, 5) }
    const sent = await h.send({ key: h.row.key, botId: BOT })
    assert.equal(sent.state, 'accepted'); assert.equal(sent.entry.mode, 'home')
    assert.equal(h.fo.count('launch'), 0)
    const id = sent.entry.requestId
    const t = await h.until(id, x => x.task === 'delegated' || x.task === 'reviewing')
    assert.equal(t.chatId, child.child.id); assert.equal(t.homeChatId, h.fo.homeA.id)
    h.fo.answer(child.childReq, finalLine(id, 42))
    await h.until(id, x => x.task === 'completed')
    const s = (await h.handlers.get('dispatch.status')!({ keys: [h.row.key] }))[h.row.key]
    assert.equal(s.task, 'completed'); assert.equal(s.chatId, child.child.id); assert.equal(phaseOf(s), 'completed')
    const rec = h.dispatcher.history.query({ requestId: id })[0]
    assert.equal(rec.dispatchMode, 'home'); assert.equal(rec.homeChatId, h.fo.homeA.id)
  } finally { h.done() }
})

test('v0.7.2 task actions and status: cancel only before sending, 接續追蹤 only after, CLI status and the legacy relay transition', async () => {
  const h = dispatchHarness()
  try {
    h.state.chatList = []
    // CLI status: features, task counts, no old requests (the relay card stays hidden).
    const st = await h.handlers.get('bot.cli')!({})
    assert.equal(st.caps.ok, true); assert.equal(st.legacy.pending, 0); assert.equal(typeof st.tasks.tasks, 'number')
    // A send that needs a person before anything happened can be cancelled; nothing is created afterwards.
    h.fo.bots[0].paused = true
    const paused = await h.send({ key: h.row.key, botId: BOT }, BOT)
    assert.equal(paused.error.code, 'bot_paused')
    h.fo.bots[0].paused = false
    let release!: () => void
    h.state.hold = new Promise<void>(r => { release = r })
    const pending = h.send({ key: h.row.key, botId: BOT })
    await new Promise(r => setTimeout(r, 30))
    const id = h.state.queued[0].requestId
    // While the launch runs the task is not cancelled from under it (a chat may already exist).
    await h.until(id, t => t.task === 'launching')
    assert.equal((await h.handlers.get('dispatch.cancel')!({ requestId: id })).ok, false)
    release(); h.state.hold = null
    await pending
    const t = await h.until(id, x => x.task === 'reviewing')
    assert.equal((await h.handlers.get('dispatch.cancel')!({ key: h.row.key })).ok, false) // already sent: only the chat can stop it
    // 接續追蹤 of a task that is still tracked keeps the same chat and request.
    h.tick(25 * 3600000)
    await h.api.engine.run(id)
    await h.until(id, x => x.task === 'needs_attention' && x.taskCode === 'tracking_expired')
    const resumed = await h.handlers.get('dispatch.resume')!({ key: h.row.key })
    assert.equal(resumed.ok, true)
    h.fo.answer([...h.fo.reqs.values()].find(r => r.sessionId === t.chatId)!, finalLine(id, 42))
    await h.until(id, x => x.task === 'completed')
    assert.equal(h.fo.count('launch'), 1); assert.equal(h.fo.count('send'), 1)
    assert.equal((await h.handlers.get('dispatch.resume')!({ requestId: 'not-an-id' })).ok, false)
    // An old relay request still waiting: the relay may be started for it (only then), and only for its answers.
    const at = new Date(Date.parse('2026-12-04T10:00:00Z') + 25 * 3600000 - 3600000).toISOString()
    h.store.set('dispatchBotLedger', { [JSON.stringify(['c|p|r|43', BOT])]: { requestId: '77777777-7777-4777-8777-777777777777', prKey: 'c|p|r|43', prId: 43, prUrl: URL42.replace('/42', '/43'), sha: 'a'.repeat(40), botId: BOT, botName: 'PR 審核', state: 'accepted', at, updatedAt: at, messageId: 'msg_x', chatMode: 'review' } })
    assert.equal((await h.handlers.get('bot.cli')!({})).legacy.pending, 1)
    const started = await h.handlers.get('relay.start')!({ botId: BOT })
    assert.equal(started.started, true); assert.equal(h.state.relays, 1)
  } finally { h.done() }
})

test('v0.7.2 bot list: an unreadable global Bot setting is reported, never covered by a Bot name', async () => {
  const h = dispatchHarness()
  try {
    const orcaApi: any = { panels: { handle: (n: string, f: any) => reg.set(n, f) }, storage: { get: async (k: string) => h.store.get(k) ?? null, set: async (k: string, v: unknown) => { h.store.set(k, v) } } }
    const reg = new Map<string, any>()
    const api: any = registerBotDispatch(orcaApi, { findRow: () => h.row, fetchFresh: async () => ({ ...h.row }) }, { dispatcher: h.dispatcher, cli: h.fo.cli, autoStart: false, settings: { get: async () => { throw new Error('EIO: bots.json') }, set: async () => {} } })
    const list = await reg.get('bot.list')({})
    assert.equal(list.ok, true); assert.equal(list.selected, ''); assert.equal(list.settingsError, true); assert.match(list.issue, /無法讀取審核 Bot 設定/)
    const sent = await reg.get('dispatch.send')({ key: h.row.key, botId: BOT })
    assert.equal(sent.error.code, 'target_unknown'); assert.equal(h.fo.count('launch'), 0)
    api.engine.stop()
  } finally { h.done() }
})

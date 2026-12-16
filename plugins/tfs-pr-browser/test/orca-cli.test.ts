import { assert, test } from 'orca/testing'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOrcaCli, defaultExec, resolveBotTarget, createLimiter, newOperationId, OPERATION_ID, versionBelow, type Exec, type ExecResult } from '../src/orca-cli'
import { removeTemp } from './temp-dir'

const BOT = 'fb43349b-d3ca-41ac-b7fb-3eb498845769', HOME = 'folder:776a475c-42c3-409a-8ed8-23e234b12713'
const SID = '0b7c2a8e-0000-4000-8000-00000000000a', RID = '0b7c2a8e-0000-4000-8000-00000000000b'
const ok = (result: any): ExecResult => ({ code: 0, stdout: JSON.stringify({ id: 'local', ok: true, result }), stderr: '' })
const err = (code: string, message = code, data?: any, exit: number | string = 1): ExecResult => ({ code: exit, stdout: JSON.stringify({ id: 'local', ok: false, error: { code, message, data } }), stderr: '' })
/** A scripted CLI: `answers(args)` returns what `orca <args> --json` would print. */
function scripted(answers: (args: string[]) => ExecResult | Promise<ExecResult>) {
  const calls: { file: string; args: string[]; timeout: number; env?: NodeJS.ProcessEnv; cwd?: string }[] = []
  const exec: Exec = async (file, args, timeout, o) => { calls.push({ file, args, timeout, env: o?.env, cwd: o?.cwd }); return answers(args) }
  const env = { ORCA_CLI_COMMAND: process.execPath, LOCALAPPDATA: tmpdir(), ORCA_TERMINAL_HANDLE: 'term_x', ORCA_SESSION_ID: 's', ORCA_PANE_KEY: 'p', PATH: process.env.PATH }
  return { cli: createOrcaCli({ exec, env }), calls }
}

test('every CLI call adds --json, runs without the worker terminal identity, and from one fixed directory', async () => {
  const { cli, calls } = scripted(() => ok({ bots: [] }))
  await cli.bots(); await cli.bots()
  assert.deepEqual(calls[0].args, ['bot', 'list', '--json'])
  assert.equal(calls[0].file, process.execPath)
  for (const k of ['ORCA_TERMINAL_HANDLE', 'ORCA_SESSION_ID', 'ORCA_PANE_KEY']) assert.equal(calls[0].env![k], undefined, k)
  assert.equal(calls[0].env!.PATH, process.env.PATH)
  assert.equal(calls[0].cwd, join(tmpdir(), 'Orca-TFSPR'))
  assert.equal(calls[0].cwd, calls[1].cwd)
})

test('failures are told apart: no CLI, spawn failure, timeout, oversize output, non-JSON output, Orca error envelopes', async () => {
  const none = createOrcaCli({ exec: async () => ok({}), env: { LOCALAPPDATA: join(tmpdir(), 'no-such-orca-' + Date.now()) }, execPath: join(tmpdir(), 'nowhere', 'Orca.exe') })
  await assert.rejects(() => none.bots(), (e: any) => e.code === 'no_cli')
  const cases: [ExecResult, string][] = [
    [{ code: 'ENOENT', stdout: '', stderr: '' }, 'no_cli'],
    [{ code: 'timeout', stdout: '', stderr: '' }, 'timeout'],
    [{ code: 'too_large', stdout: '', stderr: '', tooLarge: true }, 'output_too_large'],
    [{ code: 0, stdout: 'Error: something went wrong', stderr: '' }, 'invalid_json'],
    [{ code: 0, stdout: '{"ok":true,"result":{"bots":[', stderr: '' }, 'invalid_json'],
    [{ code: 0, stdout: '{"result":{}}', stderr: '' }, 'invalid_json'],
    [ok({ notBots: 1 }), 'invalid_format'],
    [err('runtime_unavailable', 'Orca is not running'), 'runtime_unavailable'],
  ]
  for (const [answer, code] of cases) {
    const { cli } = scripted(() => answer)
    await assert.rejects(() => cli.bots(), (e: any) => e.code === code)
  }
  const { cli } = scripted(() => ({ code: 'timeout', stdout: '', stderr: '' }))
  await assert.rejects(() => cli.bots())
  assert.equal(cli.stats.timeouts, 1); assert.equal(cli.stats.lastError!.code, 'timeout'); assert.equal(cli.stats.lastError!.command, 'bot list')
})

test('a JSON line after other output and a UTF-8 BOM are still read; exit code 2 of a wait timeout is not a failure', async () => {
  const { cli } = scripted(args => args[1] === 'wait'
    ? { code: 2, stdout: JSON.stringify({ ok: true, result: { status: 'timed_out', stage: 'turn_running', orcaSessionId: SID } }), stderr: '' }
    : { code: 0, stdout: 'warning: update available\n' + JSON.stringify({ ok: true, result: { bots: [{ id: BOT.toUpperCase(), name: 'PR 審核', agent: 'claude', paused: false }, { id: 'not-a-uuid', name: 'x' }] } }), stderr: '' })
  const bots = await cli.bots()
  assert.deepEqual(bots, [{ id: BOT, name: 'PR 審核', paused: false, agent: 'claude' }])
  const w = await cli.wait(RID, 20)
  assert.equal(w.ok, true); assert.equal(w.ok && w.status, 'timed_out'); assert.equal(w.ok && w.reason, 'turn_running')
})

test('launch / send / wait / read / show arguments and bounds follow the verified commands', async () => {
  const { cli, calls } = scripted(args => {
    if (args[1] === 'launch') return ok({ outcome: { kind: 'structured', sessionId: SID.toUpperCase() }, operationId: args[args.indexOf('--retry-launch') + 1], worktreeId: HOME })
    if (args[1] === 'send') return ok({ status: 'accepted', receipt: { requestId: RID, orcaSessionId: SID, delivery: 'queued' }, mutation: { replayed: args.includes('--retry-request') } })
    if (args[1] === 'read') return ok({ entries: [{ kind: 'message', role: 'assistant', text: '好' }, { kind: 'tool', text: 5 }], limited: true })
    if (args[1] === 'show') return ok({ places: [{ state: 'working', worktreeId: HOME, agent: 'claude' }] })
    return ok({ status: 'done', outcome: 'success', orcaSessionId: SID })
  })
  const op = newOperationId(1765533600000)
  assert.equal(OPERATION_ID.test(op), true)
  const l = await cli.launch({ agent: 'claude', worktreeId: HOME, operationId: op, model: '', effort: 'high' })
  assert.deepEqual(calls.at(-1)!.args, ['agent', 'launch', '--agent', 'claude', '--worktree', HOME, '--surface', 'chat', '--retry-launch', op, '--json'])
  assert.equal(l.ok && l.sessionId, SID); assert.equal(l.ok && l.operationId, op)
  await cli.launch({ agent: 'claude', worktreeId: HOME, operationId: op, model: 'claude-opus-5-5', effort: 'high' })
  assert.deepEqual(calls.at(-1)!.args.slice(10), ['--model', 'claude-opus-5-5', '--effort', 'high', '--json'])
  await assert.rejects(() => cli.launch({ agent: 'claude', worktreeId: HOME, operationId: 'abc' }), (e: any) => e.code === 'invalid_operation')
  const text = '審核「PR 42」\n"quoted" & | > %PATH% $HOME `x`'
  const s = await cli.send(SID, text)
  assert.deepEqual(calls.at(-1)!.args, ['agent', 'send', 'orca_session_id:' + SID, text, '--json'])
  assert.equal(s.ok && s.requestId, RID); assert.equal(s.ok && s.replayed, false)
  const again = await cli.send(SID, text, RID)
  assert.deepEqual(calls.at(-1)!.args.slice(4), ['--retry-request', RID, '--json'])
  assert.equal(again.ok && again.replayed, true)
  await cli.wait(RID, 5000)
  assert.deepEqual(calls.at(-1)!.args, ['agent', 'wait', RID, '--timeout', '600', '--json'])
  await cli.wait(RID, 0)
  assert.equal(calls.at(-1)!.args[4], '1')
  const r = await cli.read(SID, 500)
  assert.equal(calls.at(-1)!.args[4], '100')
  assert.equal(r.ok && r.state, '') // no state: unknown, never "done"
  assert.equal(r.ok && r.limited, true) // limited:true says nothing about cut text; entries are kept whole
  assert.equal(r.ok && r.entries[1].text, '')
  await cli.read(SID, 0)
  assert.equal(calls.at(-1)!.args[4], '1')
  const sh = await cli.show(SID)
  assert.equal(sh.ok && sh.places[0].state, 'working')
})

test('Orca error answers of launch and send are returned with their code and data, not thrown', async () => {
  const { cli } = scripted(args => args[1] === 'launch' ? err('agent_session_operation_conflict', 'conflict') : err('retry_not_replayable', 'no', { effectsApplied: false }))
  const l = await cli.launch({ agent: 'claude', worktreeId: HOME, operationId: newOperationId() })
  assert.equal(l.ok, false); assert.equal(!l.ok && l.error.code, 'agent_session_operation_conflict')
  const s = await cli.send(SID, 'x', RID)
  assert.equal(!s.ok && s.error.data.effectsApplied, false)
})

test('real child process: 繁體中文, quotes, newlines and shell characters survive without a shell; size limit; timeout; missing file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tfspr-exec-'))
  try {
    const echo = join(dir, 'echo.cjs')
    writeFileSync(echo, "const a = process.argv.slice(2); if (a[0] === 'big') { process.stdout.write('x'.repeat(9 * 1024 * 1024)) } else if (a[0] === 'slow') { setTimeout(() => {}, 10000) } else { process.stdout.write('\\uFEFF' + JSON.stringify({ ok: true, result: { args: a, cwd: process.cwd(), handle: process.env.ORCA_TERMINAL_HANDLE ?? null } })) }")
    const tricky = ['審核「PR 42」：嚴重／高／中／低 🔴', 'line1\nline2\r\nline3', 'say "hi" and \'bye\'', '& | > < ^ %PATH% !x! $HOME `id`', 'C:\\path with spaces\\', '']
    const r = await defaultExec(process.execPath, [echo, ...tricky], 20000, { cwd: dir, env: { ...process.env } })
    assert.equal(r.code, 0)
    const json = JSON.parse(r.stdout)
    assert.deepEqual(json.result.args, tricky)
    // Through the CLI module (ORCA_CLI_COMMAND = node; --json is appended after the script's arguments).
    const cli = createOrcaCli({ env: { ORCA_CLI_COMMAND: process.execPath, LOCALAPPDATA: dir, ORCA_TERMINAL_HANDLE: 'term_secret' } })
    const a = await cli.call([echo, ...tricky])
    assert.deepEqual(a.result.args, [...tricky, '--json'])
    assert.equal(a.result.handle, null)
    assert.equal(a.result.cwd.toLowerCase(), join(dir, 'Orca-TFSPR').toLowerCase())
    const big = await defaultExec(process.execPath, [echo, 'big'], 20000)
    assert.equal(big.tooLarge, true)
    const slow = await defaultExec(process.execPath, [echo, 'slow'], 300)
    assert.equal(slow.code, 'timeout')
    const missing = await defaultExec(join(dir, 'missing.exe'), [], 5000)
    assert.equal(missing.code, 'ENOENT')
  } finally { removeTemp(dir) }
})

test('at most N CLI processes run at once', async () => {
  const lim = createLimiter(2)
  let now = 0, peak = 0
  await Promise.all(Array.from({ length: 7 }, () => lim.run(async () => { now++; peak = Math.max(peak, now); await new Promise(r => setTimeout(r, 5)); now-- })))
  assert.equal(peak, 2); assert.equal(lim.active, 0)
})

test('feature detection reads help pages and list formats; missing features or an unkept operation ID disable dispatch', async () => {
  const help: Record<string, string> = {
    'agent launch': 'Usage: orca agent launch --agent <a> [--surface chat|terminal] [--retry-launch <id>]', 'agent send': 'Usage: orca agent send <target> <text> [--retry-request <id>]',
    'agent wait': 'Usage: orca agent wait <id>', 'agent read': 'Usage: orca agent read <t> [--limit <n>]', 'agent show': 'Usage: orca agent show <t>', 'agent models': 'Usage: orca agent models --agent <a>',
    'chat rename': 'Usage: orca chat rename --session <id> --name <n>', 'bot chats': 'Usage: orca bot chats --bot <id>',
  }
  let drop = ''
  const { cli } = scripted(args => {
    if (args[0] === '--version') return { code: 0, stdout: 'orca 1.4.305\n', stderr: '' }
    if (args.includes('--help')) { const k = args.slice(0, 2).join(' '); return { code: 0, stdout: k === drop ? 'Unknown command' : help[k] ?? '', stderr: '' } }
    if (args[0] === 'bot') return ok({ bots: [{ id: BOT, name: 'b', agent: 'claude', paused: false }] })
    return ok({ worktrees: [] })
  })
  const c = await cli.capabilities()
  assert.equal(c.ok, true); assert.equal(c.version, '1.4.305'); assert.equal(c.belowRecommended, false); assert.deepEqual(c.missing, [])
  drop = 'agent send'; help['agent launch'] = help['agent launch'].replace(' [--retry-launch <id>]', '')
  const c2 = await cli.capabilities(true)
  assert.equal(c2.ok, false); assert.equal(c2.features.retryLaunch, false); assert.equal(c2.features.send, false)
  assert.equal(c2.message.includes('TFS 查詢不受影響'), true)
  drop = ''; help['agent launch'] += ' [--retry-launch <id>]'
  assert.equal((await cli.capabilities(true)).ok, true)
  assert.equal(cli.verifyOperationId('1-a', '1-b'), false)
  const c3 = await cli.capabilities()
  assert.equal(c3.ok, false); assert.equal(c3.operationIdVerified, false)
  assert.equal(versionBelow('1.4.274', '1.4.305'), true); assert.equal(versionBelow('1.10.0', '1.4.305'), false)
})

test('Bot target: resolved by ID every time; paused, deleted, same-name, no Home, several Homes and name mismatch are refused', async () => {
  const OTHER = '2d5a1c33-8389-4795-8428-20ca32bbaab7'
  const mk = (bots: any[], worktrees: any[], chatsBot = 'PR 審核') => ({
    bots: async () => bots,
    worktrees: async () => ({ list: worktrees, truncated: false }),
    botChats: async () => ({ bot: chatsBot, chats: [{ id: SID, title: 'Home', home: true, closed: false, at: 0 }] }),
  })
  const bot = { id: BOT, name: 'PR 審核', agent: 'claude', paused: false }
  const home = { worktreeId: HOME, bot: 'PR 審核', botHome: true, hostId: 'local', isArchived: false }
  const t = await resolveBotTarget(mk([bot], [home, { ...home, worktreeId: 'folder:x', botHome: false }]), BOT.toUpperCase())
  assert.equal(t.homeWorktreeId, HOME); assert.equal(t.homeChatId, SID); assert.equal(t.bot.agent, 'claude')
  const refuse = async (cli: any, id: string, code: string) => assert.rejects(() => resolveBotTarget(cli, id), (e: any) => e.code === code)
  await refuse(mk([bot], [home]), 'not-a-uuid', 'bot_invalid')
  await refuse(mk([bot], [home]), OTHER, 'bot_missing')
  await refuse(mk([{ ...bot, paused: true }], [home]), BOT, 'bot_paused')
  await refuse(mk([bot, { ...bot, id: OTHER, name: 'pr 審核' }], [home]), BOT, 'bot_ambiguous')
  await refuse(mk([{ ...bot, agent: undefined }], [home]), BOT, 'bot_agent_unknown')
  await refuse(mk([bot], []), BOT, 'bot_home')
  await refuse(mk([bot], [{ ...home, isArchived: true }]), BOT, 'bot_home')
  await refuse(mk([bot], [{ ...home, hostId: 'remote-1' }]), BOT, 'bot_home')
  await refuse(mk([bot], [home, { ...home, worktreeId: 'folder:y' }]), BOT, 'bot_home')
  await refuse(mk([bot], [home], '另一個 Bot'), BOT, 'bot_mismatch')
})

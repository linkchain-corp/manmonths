import { assert, test } from 'orca/testing'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { NativeHttp, HELPER_SCRIPT, networkReason, parseReply, probeConnection, type HelperProcess } from '../src/client'

// v0.8.1: Windows integrated authentication through .NET in a reused Windows PowerShell helper (no curl.exe).
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64')
type Fake = HelperProcess & { lines: string[]; ended: boolean; killed: boolean; out(line: string): void; close(code?: number | null): void; fail(code: string): void; err(s: string): void }
function fakeSpawn(answer: (id: string, url: string, p: Fake) => void = (id, url, p) => p.out(id + '\tH\t200\t' + b64('') + '\t' + b64(JSON.stringify({ url })))) {
  const made: Fake[] = []
  const spawn = () => {
    const ev = new EventEmitter(), so = new EventEmitter(), se = new EventEmitter()
    const p: Fake = {
      lines: [], ended: false, killed: false,
      stdin: { write: (s: string) => { const [id, url] = s.trimEnd().split('\t'); p.lines.push(s); queueMicrotask(() => answer(id, url, p)); return true }, end: () => { p.ended = true }, on: () => p.stdin },
      stdout: { setEncoding: () => p.stdout, on: (e: string, f: any) => so.on(e, f) },
      stderr: { setEncoding: () => p.stderr, on: (e: string, f: any) => se.on(e, f) },
      on: (e: string, f: any) => { ev.on(e, f); return p },
      kill: () => { p.killed = true; queueMicrotask(() => ev.emit('close', null)) },
      out: line => so.emit('data', line + '\r\n'),
      close: (code = 0) => ev.emit('close', code),
      fail: code => ev.emit('error', Object.assign(new Error(code), { code })),
      err: s => se.emit('data', s)
    } as Fake
    made.push(p); queueMicrotask(() => p.out('R\tFullLanguage'))
    return p
  }
  return { spawn, made }
}
const live = () => AbortSignal.timeout(5000)
const win = { platform: 'win32' }

test('v0.8.1 helper script: fixed text, no curl, no .ps1 file, nothing bypassed, logged-on user only', () => {
  assert.equal(HELPER_SCRIPT.includes('"'), false, 'single quotes only, so the command line passes it unchanged')
  for (const banned of ['curl', 'ExecutionPolicy', 'Bypass', '-File', 'Invoke-Expression', 'iex ', 'Set-ItemProperty', 'ServerCertificateValidationCallback', 'Credentials = New', 'Method = \'POST']) assert.equal(HELPER_SCRIPT.includes(banned), false, banned)
  for (const needed of ['UseDefaultCredentials = $true', 'AllowAutoRedirect = $false', "Method = 'GET'", 'FullLanguage', '[Console]::In.ReadLine()', 'x-ms-continuationtoken']) assert.equal(HELPER_SCRIPT.includes(needed), true, needed)
})

test('v0.8.1 one helper serves request after request; status, Unicode body and continuation token come back as sent', async () => {
  const { spawn, made } = fakeSpawn((id, url, p) => p.out(id + '\tH\t200\t' + b64('tok-1') + '\t' + b64(JSON.stringify({ title: '中文 PR ✓', url }))))
  const n = new NativeHttp(spawn, win)
  const a = await n.get('https://tfs.example.com/tfs/C/_apis/x?q=%E4%B8%AD', live())
  assert.deepEqual(parseReply(a), { body: { title: '中文 PR ✓', url: 'https://tfs.example.com/tfs/C/_apis/x?q=%E4%B8%AD' }, token: 'tok-1' })
  await n.get('https://tfs.example.com/tfs/C/_apis/y', live())
  assert.equal(n.spawned, 1)
  assert.deepEqual(made[0].lines, ['1\thttps://tfs.example.com/tfs/C/_apis/x?q=%E4%B8%AD\n', '2\thttps://tfs.example.com/tfs/C/_apis/y\n'])
  n.close(); assert.equal(made[0].ended, true)
})

test('v0.8.1 concurrent requests each get their own helper; an idle helper ends by itself', async () => {
  const { spawn, made } = fakeSpawn()
  const n = new NativeHttp(spawn, { ...win, idleMs: 20 })
  await Promise.all([1, 2, 3].map(i => n.get('https://tfs.example.com/' + i, live())))
  assert.equal(n.spawned, 3)
  await new Promise(r => setTimeout(r, 60))
  assert.deepEqual(made.map(p => p.ended), [true, true, true])
  await n.get('https://tfs.example.com/again', live())
  assert.equal(n.spawned, 4)
  n.close()
})

test('v0.8.1 TFS answers: 401 explains Windows sign-in, 404 stays distinguishable, others and bad JSON are errors', () => {
  assert.throws(() => parseReply({ status: 401, token: '', body: '' }), /TFS HTTP 401（目前的 Windows 帳號未通過 TFS 驗證/)
  let e: any; try { parseReply({ status: 404, token: '', body: '' }) } catch (x) { e = x }
  assert.equal(e.status, 404)
  assert.throws(() => parseReply({ status: 302, token: '', body: '' }), /TFS HTTP 302（無權限或服務失敗，未完成）/)
  assert.throws(() => parseReply({ status: 500, token: '', body: '' }), /TFS HTTP 500/)
  assert.throws(() => parseReply({ status: 200, token: '', body: '<html>login</html>' }), /TFS JSON 無法解析/)
})

test('v0.8.1 network failures say why (DNS, connection, timeout, certificate) after the usual prefix', async () => {
  const { spawn } = fakeSpawn((id, url, p) => p.out(id + '\tE\t' + url.split('/').pop() + '\t' + b64('The remote name could not be resolved')))
  const n = new NativeHttp(spawn, win)
  for (const [kind, text] of [['NameResolutionFailure', '找不到 TFS 主機'], ['ConnectFailure', '無法連線到 TFS 主機'], ['Timeout', '超過 40 秒'], ['TrustFailure', 'HTTPS 憑證'], ['ProtocolError', 'The remote name']]) {
    await assert.rejects(n.get('https://tfs.example.com/' + kind, live()), (e: any) => e.message.startsWith('Windows 整合驗證連線失敗或逾時（未更新）：') && e.message.includes(text))
  }
  assert.equal(n.spawned, 1, 'a network failure keeps the helper')
  assert.equal(networkReason('Other', 'x'.repeat(300)).length, 201)
  n.close()
})

test('v0.8.1 PowerShell missing, blocked, constrained or exiting: a clear reason, never a hang; the next request starts a new helper', async () => {
  const enoent = new NativeHttp(() => { const { spawn } = fakeSpawn(() => {}); const p = spawn(); queueMicrotask(() => (p as any).fail('ENOENT')); return p }, win)
  await assert.rejects(enoent.get('https://tfs.example.com/', live()), /找不到 Windows PowerShell/)
  const blocked = new NativeHttp(() => { const { spawn } = fakeSpawn(() => {}); const p = spawn() as Fake; queueMicrotask(() => { p.err('Program \'powershell.exe\' failed to run: This program is blocked by group policy.\r\n'); p.close(1) }); return p }, win)
  await assert.rejects(blocked.get('https://tfs.example.com/', live()), /Windows PowerShell 意外結束：Program 'powershell.exe' failed to run: This program is blocked by group policy\.；可能被公司原則或防毒軟體封鎖/)
  const { spawn: clm } = fakeSpawn(() => {})
  const constrained = new NativeHttp(() => { const p = clm() as Fake; queueMicrotask(() => p.out('R\tConstrainedLanguage')); return p }, win)
  await assert.rejects(constrained.get('https://tfs.example.com/', live()), /受限語言模式（ConstrainedLanguage/)
  let first = true
  const { spawn: flaky } = fakeSpawn((id, url, p) => { if (first) { first = false; p.close(1) } else p.out(id + '\tH\t200\t\t' + b64('{}')) })
  const n = new NativeHttp(flaky, win)
  await assert.rejects(n.get('https://tfs.example.com/', live()), /意外結束（結束代碼 1）/)
  assert.deepEqual((await n.get('https://tfs.example.com/', live())).status, 200)
  assert.equal(n.spawned, 2)
  n.close()
})

test('v0.8.1 cancel and the 45 s limit stop the helper; output that is not an answer is ignored', async () => {
  const { spawn, made } = fakeSpawn((id, url, p) => { if (url.endsWith('/noise')) { p.out('WARNING: something'); p.out('999\tH\t200\t\t'); p.out(id + '\tH\t204\t\t') } })
  const n = new NativeHttp(spawn, { ...win, timeoutMs: 30 })
  const ac = new AbortController(); const pending = n.get('https://tfs.example.com/slow', ac.signal); setTimeout(() => ac.abort(), 5)
  await assert.rejects(pending, (e: any) => e.message === '查詢已取消')
  assert.equal(made[0].killed, true)
  await assert.rejects(n.get('https://tfs.example.com/slow', live()), /超過 45 秒未回應，已中止/)
  assert.equal(made[1].killed, true)
  assert.equal((await n.get('https://tfs.example.com/noise', live())).status, 204)
  const aborted = new AbortController(); aborted.abort()
  await assert.rejects(n.get('https://tfs.example.com/', aborted.signal))
  await assert.rejects(new NativeHttp(spawn, { platform: 'linux' }).get('https://tfs.example.com/', live()), /只支援 Windows/)
  n.close()
})

test('v0.8.1 test connection still reports what TFS answered (401 through the new message)', async () => {
  const r = await probeConnection('https://tfs.example.com/tfs/C', async () => parseReply({ status: 401, token: '', body: '' }))
  assert.equal(r.ok, false)
  assert.equal(!r.ok && r.step, 'connect')
  assert.equal(!r.ok && r.message.startsWith('TFS HTTP 401（目前的 Windows 帳號未通過 TFS 驗證'), true)
})

test('v0.8.1 real Windows PowerShell helper (Windows only): GET, Unicode, token, no redirect, refused connection, reuse', async () => {
  if (process.platform !== 'win32') return
  const server = createServer((req, res) => {
    if (req.url === '/moved') { res.writeHead(302, { Location: '/ok' }); res.end(); return }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'x-ms-continuationtoken': 'next-page' })
    res.end(JSON.stringify({ method: req.method, url: req.url, text: '範例專案 ✓' }))
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const base = 'http://127.0.0.1:' + (server.address() as any).port
  const n = new NativeHttp()
  try {
    const ok = parseReply(await n.get(base + '/a?q=%E4%B8%AD', AbortSignal.timeout(30000)))
    assert.deepEqual(ok, { body: { method: 'GET', url: '/a?q=%E4%B8%AD', text: '範例專案 ✓' }, token: 'next-page' })
    assert.equal((await n.get(base + '/moved', AbortSignal.timeout(30000))).status, 302)
    await assert.rejects(n.get('http://127.0.0.1:9/', AbortSignal.timeout(30000)), /Windows 整合驗證連線失敗或逾時（未更新）：/)
    assert.equal(n.spawned, 1)
  } finally { n.close(); server.close() }
})

import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { requireBase, Gate, GUID, type JsonGet } from './core'
/** At most four TFS requests at once for the whole worker; higher priority waits less. */
export const gate = new Gate(4)
/** Read-only GET with Windows integrated authentication (see NativeHttp). */
export const get: JsonGet = async (path, params, signal, priority = 0) => gate.run(() => request(requireBase(), path, params, signal), priority)
/** One read-only GET against a given collection URL (the saved one, or one being tested before it is saved). */
async function request(base: string, path: string, params: Record<string, string>, signal: AbortSignal): Promise<{ body: any; token: string }> {
  signal.throwIfAborted()
  if (!/^\/[a-zA-Z0-9_/-]*$/.test(path)) throw new Error('無效 REST 路徑')
  const url = new URL(base + path); for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  if (url.protocol !== 'https:') throw new Error('TFS 網址必須以 https:// 開頭')
  return parseReply(await native.get(url.href, signal))
}
/** TFS status and body to what the callers expect: JSON of a 200, a 404 they can tell apart, every other status an error. */
export function parseReply(reply: NativeReply): { body: any; token: string } {
  if (reply.status === 404) throw Object.assign(new Error('TFS 找不到此資源（HTTP 404）'), { status: 404 })
  if (reply.status === 401) throw new Error('TFS HTTP 401（目前的 Windows 帳號未通過 TFS 驗證：請確認電腦已登入公司網域，且瀏覽器開啟 TFS 不需輸入密碼；未完成）')
  if (reply.status !== 200) throw new Error('TFS HTTP ' + reply.status + '（無權限或服務失敗，未完成）')
  try { return { body: JSON.parse(reply.body), token: reply.token } } catch { throw new Error('TFS JSON 無法解析（未完成）') }
}
/**
 * v0.10.0 the one TFS write of the plugin: the logged-on person's own approval vote on one PR of the saved collection
 * (PUT …/pullRequests/{id}/reviewers/{reviewerId}, api-version 7.1, body {"vote":10}). The method, path shape, API
 * version and body are fixed here; the IDs must be GUIDs and a PR number, and the reviewer ID is the caller's
 * connectionData identity (approval-service.ts). No other write and no general REST proxy exist. The answer is returned
 * as it came (status and body): a lost answer is an error the caller treats as "result unknown" (never retried).
 */
export const APPROVE_BODY = '{"vote":10}'
export type PutHttp = { put(url: string, body: string, signal: AbortSignal): Promise<NativeReply> }
export async function approvePut(t: { projectId: string; repoId: string; prId: number; reviewerId: string }, signal: AbortSignal, http?: PutHttp): Promise<NativeReply> {
  const base = requireBase()
  if (![t.projectId, t.repoId, t.reviewerId].every(v => GUID.test(String(v))) || !Number.isSafeInteger(t.prId) || t.prId <= 0) throw new Error('核准目標不正確，未送出')
  const url = new URL(base + '/' + t.projectId.toLowerCase() + '/_apis/git/repositories/' + t.repoId.toLowerCase() + '/pullRequests/' + t.prId + '/reviewers/' + t.reviewerId.toLowerCase())
  url.searchParams.set('api-version', '7.1')
  if (url.protocol !== 'https:') throw new Error('TFS 網址必須以 https:// 開頭')
  return gate.run(() => (http ?? native).put(url.href, APPROVE_BODY, signal), 3)
}
export type ProbeGet = (base: string, path: string, params: Record<string, string>, signal: AbortSignal) => Promise<{ body: any; token: string }>
/**
 * v0.7.1 "測試連線": the same read-only requests and Windows integrated authentication as a query, against a collection
 * URL that is not saved yet. Reads who the server sees (connectionData) and whether one project can be listed. Nothing
 * is written; the result is what TFS actually answered.
 */
export async function probeConnection(base: string, getter: ProbeGet = (b, p, q, s) => gate.run(() => request(b, p, q, s), 2), timeoutMs = 45000): Promise<{ ok: true; user: string; projects: number | null } | { ok: false; step: 'connect' | 'projects'; message: string }> {
  const signal = AbortSignal.timeout(timeoutMs)
  let user = ''
  try {
    const c = await getter(base, '/_apis/connectionData', {}, signal)
    const u = c.body?.authenticatedUser
    if (!c.body || typeof c.body !== 'object' || !u) return { ok: false, step: 'connect', message: '這個網址有回應，但不是 TFS／Azure DevOps Server 的 Collection（找不到登入身分資訊）。' }
    user = String(u.providerDisplayName || u.customDisplayName || u.displayName || '')
  } catch (e: any) { return { ok: false, step: 'connect', message: e?.status === 404 ? '找不到這個 Collection（HTTP 404），請確認 TFS 網址與 Collection 名稱。' : String(e?.message || '連線失敗') } }
  try {
    const p = await getter(base, '/_apis/projects', { 'api-version': '5.0', '$top': '1', stateFilter: 'wellFormed' }, signal)
    const count = Array.isArray(p.body?.value) ? (Number.isInteger(p.body?.count) && p.body.count > p.body.value.length ? p.body.count : p.body.value.length) : null
    return { ok: true, user, projects: count }
  } catch (e: any) { return { ok: false, step: 'projects', message: '已登入' + (user ? '為「' + user + '」' : '') + '，但無法讀取專案清單：' + String(e?.message || '讀取失敗') } }
}

/*
 * v0.8.1 Windows integrated authentication through .NET instead of curl.exe. curl 8.22 and later (Windows Update ships
 * it as C:\Windows\System32\curl.exe) no longer fall back from Negotiate to NTLM and have no NTLM at all, so a domain
 * without a Kerberos ticket for TFS answers 401. .NET HttpWebRequest with the logged-on user's default credentials lets
 * Windows choose Kerberos or NTLM, as a browser does.
 *
 * The request runs in Windows PowerShell 5.1 (part of every Windows): a fixed script passed with -Command, never a .ps1
 * file, so the execution policy (Restricted by default on Windows clients) does not apply and nothing is changed or
 * bypassed. No request value is ever part of the script: requests and answers are lines on stdin/stdout, all ASCII
 * (the URL is percent-encoded, the answer base64). A helper serves one request at a time and stays for the next one
 * (a PowerShell start costs ~200 ms, a sync makes many requests); at most four run (the gate), an idle one ends after a
 * minute, and every one ends by itself when the worker goes away (its stdin closes).
 */
const T = '\t'
/** The helper script: single quotes only, so the Windows command line passes it to PowerShell unchanged. */
export const HELPER_SCRIPT = [
  "$l = $ExecutionContext.SessionState.LanguageMode",
  // Constrained Language Mode (AppLocker / WDAC) cannot use .NET here: say so and stop.
  "if ($l -ne 'FullLanguage') { Write-Output ('R' + [char]9 + $l); exit 3 }",
  "$ErrorActionPreference = 'Stop'",
  "$T = [char]9",
  "$u = New-Object System.Text.UTF8Encoding($false)",
  "function B([string]$s) { [Convert]::ToBase64String($u.GetBytes($s)) }",
  "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12",
  "$o = [Console]::Out",
  "$o.WriteLine('R' + $T + $l); $o.Flush()",
  "while ($null -ne ($line = [Console]::In.ReadLine())) {" +
    " $f = $line.Split($T); $id = $f[0];" +
    " try {" +
      " $rq = [Net.WebRequest]::Create($f[1]); $rq.Method = 'GET'; $rq.UseDefaultCredentials = $true; $rq.AllowAutoRedirect = $false;" +
      " $rq.Accept = 'application/json'; $rq.UserAgent = 'Orca-TFS-PR-Browser'; $rq.Timeout = 40000; $rq.ReadWriteTimeout = 40000;" +
      " $rq.AutomaticDecompression = [Net.DecompressionMethods]::GZip -bor [Net.DecompressionMethods]::Deflate;" +
      // v0.10.0: a third field 'PUT' (the only other method) with a base64 JSON body: the reviewer vote of the PR approval.
      " if ($f.Length -gt 2) { if ($f[2] -ne 'PUT') { throw 'method' }; $rq.Method = 'PUT'; $bb = [Convert]::FromBase64String($f[3]); $rq.ContentType = 'application/json; charset=utf-8'; $rq.ContentLength = $bb.Length; $ws = $rq.GetRequestStream(); try { $ws.Write($bb, 0, $bb.Length) } finally { $ws.Dispose() } };" +
      " try { $rs = $rq.GetResponse() } catch { $w = $_.Exception.InnerException; if ($w -is [Net.WebException] -and $null -ne $w.Response) { $rs = $w.Response } else { throw } };" +
      " try { $st = [int]$rs.StatusCode; $tk = [string]$rs.Headers['x-ms-continuationtoken']; $bd = '';" +
        " if ($st -eq 200) { $sr = New-Object System.IO.StreamReader($rs.GetResponseStream(), $u); try { $bd = $sr.ReadToEnd() } finally { $sr.Dispose() } } }" +
      " finally { $rs.Dispose() };" +
      " $o.WriteLine($id + $T + 'H' + $T + $st + $T + (B $tk) + $T + (B $bd))" +
    " } catch {" +
      " $e = $_.Exception; while ($null -ne $e.InnerException -and -not ($e -is [Net.WebException])) { $e = $e.InnerException };" +
      " $k = if ($e -is [Net.WebException]) { [string]$e.Status } else { 'Error' };" +
      " $o.WriteLine($id + $T + 'E' + $T + $k + $T + (B $e.Message))" +
    " };" +
    " $o.Flush()" +
  " }"
].join('; ')
export type NativeReply = { status: number; token: string; body: string }
/** The parts of a child process the helper uses (a real one, or a fake in tests). */
export type HelperProcess = {
  stdin: { write(s: string): unknown; end(): unknown; on(e: 'error', f: (e: Error) => void): unknown }
  stdout: { setEncoding(e: BufferEncoding): unknown; on(e: 'data', f: (s: string) => void): unknown }
  stderr: { setEncoding(e: BufferEncoding): unknown; on(e: 'data', f: (s: string) => void): unknown }
  on(e: 'error', f: (e: NodeJS.ErrnoException) => void): unknown
  on(e: 'close', f: (code: number | null) => void): unknown
  kill(): unknown
}
export type HelperSpawn = () => HelperProcess
export const POWERSHELL = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const spawnHelper: HelperSpawn = () => spawn(POWERSHELL, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', HELPER_SCRIPT], { windowsHide: true, stdio: 'pipe' })
const FAIL = 'Windows 整合驗證連線失敗或逾時（未更新）：'
const MAX_LINE = 96 * 1024 * 1024
const short = (s: string) => s.length > 200 ? s.slice(0, 200) + '…' : s
/** A .NET network failure (WebExceptionStatus name and message) as the reason shown after FAIL. */
export function networkReason(kind: string, message: string): string {
  switch (kind) {
    case 'NameResolutionFailure': return '找不到 TFS 主機（DNS 無法解析），請確認網址與公司網路或 VPN'
    case 'ConnectFailure': return '無法連線到 TFS 主機，請確認公司網路或 VPN'
    case 'Timeout': return '超過 40 秒未回應，已中止'
    case 'TrustFailure': case 'SecureChannelFailure': return 'HTTPS 憑證或加密連線失敗，請洽 IT：' + short(message)
    default: return short(message) || kind || '未知錯誤'
  }
}

class Helper {
  private child: HelperProcess
  private buffer = ''
  private stderr = ''
  private next = 1
  private current: { id: string; resolve: (r: NativeReply) => void; reject: (e: Error) => void } | null = null
  dead = false
  idleTimer: ReturnType<typeof setTimeout> | null = null
  constructor(spawnFn: HelperSpawn) {
    this.child = spawnFn()
    this.child.stdout.setEncoding('latin1'); this.child.stderr.setEncoding('utf8')
    this.child.stdout.on('data', s => this.read(s))
    this.child.stderr.on('data', s => { this.stderr = (this.stderr + s).slice(-4096) })
    this.child.stdin.on('error', () => {})
    this.child.on('error', (e: NodeJS.ErrnoException) => this.die(e?.code === 'ENOENT' ? '找不到 Windows PowerShell（' + POWERSHELL + '）' : '無法啟動 Windows PowerShell（可能被公司原則或防毒軟體封鎖）' + (e?.code ? '：' + e.code : '')))
    this.child.on('close', code => {
      const line = this.stderr.split(/\r?\n/).map(s => s.trim()).filter(Boolean).pop()
      this.die('Windows PowerShell 意外結束' + (line ? '：' + short(line) : code != null ? '（結束代碼 ' + code + '）' : '') + '；可能被公司原則或防毒軟體封鎖')
    })
  }
  /** One request (GET, or the approval PUT with its JSON body); the caller waits for it before sending another. */
  request(url: string, put?: string): Promise<NativeReply> {
    if (/[\t\r\n]/.test(url)) return Promise.reject(new Error('無效網址'))
    if (this.dead) return Promise.reject(new Error(FAIL + 'Windows PowerShell 已結束'))
    const id = String(this.next++)
    // The body travels as base64 (ASCII, no tab or newline), never as part of the script.
    const line = id + T + url + (put === undefined ? '' : T + 'PUT' + T + Buffer.from(put, 'utf8').toString('base64')) + '\n'
    return new Promise((resolve, reject) => { this.current = { id, resolve, reject }; this.child.stdin.write(line) })
  }
  close() { if (!this.dead) { this.dead = true; this.child.stdin.end() } }
  kill(reason: string) { this.die(reason); try { this.child.kill() } catch {} }
  private read(s: string) {
    this.buffer += s
    if (this.buffer.length > MAX_LINE) { this.kill('TFS 回應過大（超過 64 MB），請縮小查詢範圍'); return }
    let nl
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).replace(/\r$/, ''); this.buffer = this.buffer.slice(nl + 1)
      this.line(line.split(T))
    }
  }
  private line(f: string[]) {
    if (f[0] === 'R') { if (f[1] !== 'FullLanguage') this.kill('Windows PowerShell 處於受限語言模式（' + (f[1] || '?') + '，公司原則限制），無法使用 Windows 整合驗證，請洽 IT'); return }
    const c = this.current
    if (!c || f[0] !== c.id) return
    this.current = null
    const text = (b64: string | undefined) => Buffer.from(b64 || '', 'base64').toString('utf8')
    if (f[1] === 'H' && /^\d+$/.test(f[2] || '')) c.resolve({ status: Number(f[2]), token: text(f[3]), body: text(f[4]) })
    else if (f[1] === 'E') c.reject(new Error(FAIL + networkReason(f[2] || '', text(f[3]))))
    else c.reject(new Error(FAIL + 'Windows PowerShell 回傳格式不正確'))
  }
  private die(reason: string) {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null }
    const was = this.dead; this.dead = true
    const c = this.current; this.current = null
    if (c) c.reject(new Error(reason.startsWith('TFS ') || reason.startsWith('查詢') ? reason : FAIL + reason))
    if (!was) try { this.child.stdin.end() } catch {}
  }
}

/** Reused PowerShell helpers, one request each at a time. */
export class NativeHttp {
  private idle: Helper[] = []
  spawned = 0
  constructor(private spawnFn: HelperSpawn = spawnHelper, private options: { timeoutMs?: number; idleMs?: number; platform?: string } = {}) {}
  async get(url: string, signal: AbortSignal): Promise<NativeReply> { return this.send(url, signal) }
  /** v0.10.0: the reviewer-vote PUT of the PR approval (approvePut is its only caller). Never retried here. */
  async put(url: string, body: string, signal: AbortSignal): Promise<NativeReply> { return this.send(url, signal, body) }
  private async send(url: string, signal: AbortSignal, put?: string): Promise<NativeReply> {
    signal.throwIfAborted()
    if ((this.options.platform ?? process.platform) !== 'win32') throw new Error('Windows 整合驗證只支援 Windows')
    let h: Helper | undefined
    while ((h = this.idle.pop()) && h.dead) {}
    if (h) { if (h.idleTimer) clearTimeout(h.idleTimer); h.idleTimer = null } else { h = new Helper(this.spawnFn); this.spawned++ }
    const helper = h
    const onAbort = () => helper.kill('查詢已取消')
    const timer = setTimeout(() => helper.kill('超過 45 秒未回應，已中止'), this.options.timeoutMs ?? 45000)
    signal.addEventListener('abort', onAbort, { once: true })
    try { return await helper.request(url, put) }
    finally {
      clearTimeout(timer); signal.removeEventListener('abort', onAbort)
      if (!helper.dead) {
        helper.idleTimer = setTimeout(() => { this.idle = this.idle.filter(x => x !== helper); helper.close() }, this.options.idleMs ?? 60000)
        ;(helper.idleTimer as any).unref?.()
        this.idle.push(helper)
      }
    }
  }
  /** Ends every idle helper (tests; the worker's helpers also end when it exits). */
  close() { for (const h of this.idle.splice(0)) h.close() }
}
const native = new NativeHttp()

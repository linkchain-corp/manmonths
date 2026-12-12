import { execFile } from 'node:child_process'
import { requireBase, Gate, type JsonGet } from './core'
/** At most four TFS requests at once for the whole worker; higher priority waits less. */
export const gate = new Gate(4)
/** Read-only GET with Windows integrated authentication through the system curl.exe. */
export const get: JsonGet = async (path, params, signal, priority = 0) => gate.run(() => request(requireBase(), path, params, signal), priority)
/** One read-only GET against a given collection URL (the saved one, or one being tested before it is saved). */
async function request(base: string, path: string, params: Record<string, string>, signal: AbortSignal): Promise<{ body: any; token: string }> {
  signal.throwIfAborted()
  if (!/^\/[a-zA-Z0-9_/-]*$/.test(path)) throw new Error('無效 REST 路徑')
  const url = new URL(base + path); for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
  const output = await new Promise<string>((resolve, reject) => {
    execFile('C:/Windows/System32/curl.exe', ['--disable', '--request', 'GET', '--negotiate', '--user', ':', '--silent', '--show-error', '--proto', '=https', '--connect-timeout', '8', '--max-time', '40', '--header', 'Accept: application/json', '--write-out', '\n__ORCA_HTTP__%{http_code}|%header{x-ms-continuationtoken}', url.href], { windowsHide: true, signal, maxBuffer: 64 * 1024 * 1024, timeout: 45000 }, (error, stdout, stderr) => {
      if (error) { reject(new Error(signal.aborted ? '查詢已取消' : 'Windows 整合驗證連線失敗或逾時（未更新）' + curlReason(error, stderr))); return }
      resolve(stdout)
    })
  })
  const marker = output.lastIndexOf('\n__ORCA_HTTP__'); if (marker < 0) throw new Error('HTTP 回應缺少狀態')
  const [status, token = ''] = output.slice(marker + 14).trim().split('|')
  if (status === '404') throw Object.assign(new Error('TFS 找不到此資源（HTTP 404）'), { status: 404 })
  if (status !== '200') throw new Error('TFS HTTP ' + status + '（無權限或服務失敗，未完成）')
  try { return { body: JSON.parse(output.slice(0, marker)), token } } catch { throw new Error('TFS JSON 無法解析（未完成）') }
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
/** curl's own error line (e.g. "curl: (6) Could not resolve host: …"), so the panel shows why the connection failed. */
export function curlReason(error: { killed?: boolean, code?: unknown }, stderr: string | Buffer | undefined): string {
  const line = String(stderr ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).pop()
  const reason = line ? line.replace(/^curl:\s*/, '') : error.killed ? '超過 45 秒未回應，已中止' : typeof error.code === 'number' ? 'curl 結束代碼 ' + error.code : typeof error.code === 'string' ? error.code : ''
  return reason ? '：' + (reason.length > 200 ? reason.slice(0, 200) + '…' : reason) : ''
}

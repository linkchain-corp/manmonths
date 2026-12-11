import { execFile } from 'node:child_process'
import { requireBase, Gate, type JsonGet } from './core'
/** At most four TFS requests at once for the whole worker; higher priority waits less. */
export const gate = new Gate(4)
/** Read-only GET with Windows integrated authentication through the system curl.exe. */
export const get: JsonGet = async (path, params, signal, priority = 0) => gate.run(async () => {
  signal.throwIfAborted()
  if (!/^\/[a-zA-Z0-9_/-]*$/.test(path)) throw new Error('無效 REST 路徑')
  const url = new URL(requireBase() + path); for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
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
}, priority)
/** curl's own error line (e.g. "curl: (6) Could not resolve host: …"), so the panel shows why the connection failed. */
export function curlReason(error: { killed?: boolean, code?: unknown }, stderr: string | Buffer | undefined): string {
  const line = String(stderr ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).pop()
  const reason = line ? line.replace(/^curl:\s*/, '') : error.killed ? '超過 45 秒未回應，已中止' : typeof error.code === 'number' ? 'curl 結束代碼 ' + error.code : typeof error.code === 'string' ? error.code : ''
  return reason ? '：' + (reason.length > 200 ? reason.slice(0, 200) + '…' : reason) : ''
}

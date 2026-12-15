import { spawn as spawnProcess } from 'node:child_process';
import { win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('./windows-request.ps1', import.meta.url));
const makeError = (message, code = 'action_failed', fallbackToPat = false) =>
  Object.assign(new Error(message), { code, fallbackToPat });

export async function tfsRequestWindows(config, relativePath, { method = 'GET', body = null, contentType = 'application/json', responseType = 'json', maxBytes = 0 } = {}, dependencies = {}) {
  const binary = responseType === 'binary';
  // base64 會讓輸出變成約 4/3 倍；文字回應維持原本 40 MB 的上限
  const outputLimit = binary ? Math.ceil((maxBytes || 64 * 1024 * 1024) * 1.4) + 1024 * 1024 : 40 * 1024 * 1024;
  const platform = dependencies.platform ?? process.platform;
  const spawn = dependencies.spawn ?? spawnProcess;
  const readOnly = ['GET', 'HEAD'].includes(method.toUpperCase());
  if (!config.tfsUrl) throw makeError('尚未設定 TFS Collection 網址，請先在面板設定中填寫。', 'invalid_params');
  if (platform !== 'win32') throw makeError('Windows 整合驗證只支援 Windows 系統，請改用 PAT。', 'unavailable', true);
  let url;
  try {
    const base = new URL(config.tfsUrl.replace(/\/+$/, '') + '/');
    url = new URL(relativePath.replace(/^\/+/, ''), base);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== base.origin || url.username || url.password) throw new Error();
  } catch { throw makeError('TFS 網址格式不正確，且請求必須與 Collection 網址同源。', 'invalid_params'); }

  const result = await new Promise((resolve, reject) => {
    let child;
    let settled = false;
    let timer;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    try {
      const executable = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      // Fixed script, no inline PowerShell and no request values in command-line arguments.
      child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', helper], { windowsHide: true });
    } catch {
      finish(makeError('無法啟動 Windows 原生驗證程式，請確認 Windows PowerShell 可用。', 'unavailable', true));
      return;
    }
    const output = [];
    let size = 0;
    timer = setTimeout(() => {
      finish(makeError('連線 TFS 伺服器逾時，請檢查網路或內網 VPN 連線。', 'timeout'));
      child.kill();
    }, dependencies.timeoutMs ?? (binary ? 110000 : 30000));
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > outputLimit) {
        finish(makeError('TFS 回應過大，請縮小查詢範圍。'));
        child.kill();
      } else output.push(chunk);
    });
    // A policy/compiler error can print diagnostics; never include raw stderr or input in UI.
    child.stderr.on('data', () => {});
    child.stdin.on('error', () => {});
    child.on('error', () => finish(makeError('無法啟動 Windows 原生驗證程式，請確認 Windows PowerShell 未被系統原則封鎖。', 'unavailable', true)));
    child.on('close', exit => {
      if (settled) return;
      let response;
      try { response = JSON.parse(Buffer.concat(output).toString('utf8').replace(/^\uFEFF/, '')); }
      catch { finish(makeError('Windows 原生驗證程式未回傳有效結果；請確認 PowerShell 未被系統原則或防毒封鎖。', 'unavailable', readOnly)); return; }
      if (!response || typeof response !== 'object' || (!response.kind && !Number.isInteger(response.status))) {
        finish(makeError('Windows 原生驗證程式回傳的結果格式不正確。', 'unavailable', readOnly));
      } else if (exit !== 0 || response.kind === 'unavailable') {
        finish(makeError('Windows 原生驗證程式無法執行；請確認 PowerShell 未被系統原則或防毒封鎖。', 'unavailable', response.kind === 'unavailable' || readOnly));
      } else finish(null, response);
    });
    child.stdin.end(JSON.stringify({ url: url.href, method, body: body === null ? null : JSON.stringify(body), contentType, allowInsecureTls: Boolean(config.allowInsecureTls), ...(binary ? { binary: true, maxBytes: maxBytes || 64 * 1024 * 1024 } : {}) }), 'utf8');
  });
  if (result.kind) {
    if (result.kind === 'timeout') throw makeError('連線 TFS 伺服器逾時，請檢查網路或內網 VPN 連線。', 'timeout');
    if (result.kind === 'tls') throw makeError('SSL 憑證驗證失敗：若為公司內網自簽憑證，請在設定勾選「允許內網自簽 HTTPS 憑證」。');
    if (result.kind === 'size') throw makeError(binary ? '檔案超過可下載的大小上限。' : 'TFS 回應過大，請縮小查詢範圍。', 'too_large');
    throw makeError('無法連線至 TFS，請確認網址、網路或內網 VPN 連線。');
  }
  const status = result.status;
  const text = typeof result.text === 'string' ? result.text.trim() : '';
  if (status === 401 || status === 203) throw makeError(`Windows 整合驗證失敗 (HTTP ${status})：請確認目前 Windows 帳號、網域連線及 TFS 權限；也可改用 PAT。`, 'not_permitted', true);
  if (status === 403) throw makeError('TFS 權限不足 (HTTP 403)：目前登入的帳號沒有此操作的權限。', 'not_permitted');
  if (status === 404) throw makeError('找不到 TFS 資源 (HTTP 404)：請檢查 Collection 網址與專案名稱是否正確。', 'invalid_params');
  if (status >= 300 && status < 400) throw makeError(`TFS 回傳重新導向 (HTTP ${status})：請改用最終的 Collection 網址。`, 'invalid_params');
  if (binary && status >= 200 && status < 300) {
    if (typeof result.base64 !== 'string') throw makeError('Windows 原生驗證程式未回傳檔案內容。', 'unavailable', readOnly);
    const buffer = Buffer.from(result.base64, 'base64');
    // 收到 HTML 登入頁（例如驗證被導向）時不當作檔案
    if (/text\/html/i.test(String(result.contentType || ''))) throw makeError('TFS 未回傳檔案內容，可能收到登入頁；請確認驗證設定。', 'not_permitted', readOnly);
    return { buffer, contentType: String(result.contentType || ''), size: buffer.length };
  }
  let parsed;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = undefined; }
  if (status >= 200 && status < 300) {
    if (parsed === undefined) throw makeError('TFS 未回傳 JSON 資料，可能收到登入頁；請確認 Collection 網址與驗證設定。', 'not_permitted', readOnly);
    return parsed;
  }
  const message = parsed?.message || parsed?.value?.Message;
  throw makeError(`TFS API 錯誤 (HTTP ${Number.isInteger(status) ? status : '?'})：${typeof message === 'string' ? message.slice(0, 300) : '未知錯誤'}`);
}

// 第四階段：本機快取的保護。
//
// 1. 加密：快取檔案內容以 AES-256-GCM 加密。資料金鑰為隨機產生（不寫死在程式），
//    Windows 以 DPAPI（CurrentUser）保護後才存進 meta.json；其他 Windows 帳號、或把檔案複製到其他電腦都無法解開。
//    非 Windows（開發環境）改為權限 0600 的金鑰檔。
// 2. 存取權限：Windows 以 icacls 移除繼承的權限，只保留目前使用者與 SYSTEM（完全控制）；
//    其他平台設為 0700／0600。設定頁可查看檢查結果。
// 3. 所有外部程式都以固定參數啟動（不經過 shell），不傳送任何認證資訊。
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

const DPAPI_HELPER = fileURLToPath(new URL('./dpapi.ps1', import.meta.url));
const sysDir = () => process.env.SystemRoot || 'C:\\Windows';

function run(exe, args, { input = null, timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(exe, args, { windowsHide: true, shell: false });
    } catch {
      resolve({ code: -1, out: '' });
      return;
    }
    const out = [];
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, timeoutMs);
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', () => {});
    child.stdin.on('error', () => {});
    child.on('error', () => { clearTimeout(timer); resolve({ code: -1, out: '' }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out: Buffer.concat(out).toString('utf8') }); });
    if (input !== null) child.stdin.end(input, 'utf8'); else child.stdin.end();
  });
}

async function dpapi(op, buf) {
  const exe = win32.join(sysDir(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const r = await run(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', DPAPI_HELPER], { input: JSON.stringify({ op, data: buf.toString('base64') }) });
  let res = null;
  try { res = JSON.parse(r.out.replace(/^\uFEFF/, '')); } catch { res = null; }
  if (r.code !== 0 || !res?.ok || typeof res.data !== 'string') throw new Error(`DPAPI ${op} 失敗`);
  return Buffer.from(res.data, 'base64');
}

export const dpapiProtect = (buf) => dpapi('protect', buf);
export const dpapiUnprotect = (buf) => dpapi('unprotect', buf);

/**
 * 取得（或建立）快取資料金鑰。
 * meta：meta.json 的內容（可能含 key 欄位：{ method, blob }），回傳 { key, method, metaKey, created }。
 * mode：'auto'（Windows 用 DPAPI，否則用金鑰檔）| 'file' | 'none'（不加密，只供測試）。
 */
export async function loadDataKey(dir, meta, { mode = 'auto', platform = process.platform } = {}) {
  const want = mode === 'auto' ? (platform === 'win32' ? 'dpapi' : 'file') : mode;
  if (want === 'none') return { key: null, method: 'none', metaKey: null, created: false };
  const existing = meta && meta.key && meta.key.method === want ? meta.key : null;
  if (want === 'dpapi') {
    if (existing?.blob) {
      const key = await dpapiUnprotect(Buffer.from(existing.blob, 'base64')); // 失敗就丟出：由呼叫端重建快取
      if (key.length !== 32) throw new Error('快取金鑰格式不正確');
      return { key, method: 'dpapi', metaKey: existing, created: false };
    }
    const key = crypto.randomBytes(32);
    const blob = await dpapiProtect(key);
    return { key, method: 'dpapi', metaKey: { method: 'dpapi', blob: blob.toString('base64') }, created: true };
  }
  // 金鑰檔（非 Windows 開發環境；或明確指定 file，例如自動化測試）
  const keyFile = path.join(dir, 'cache.key');
  if (existing) {
    try {
      const key = Buffer.from(await fsp.readFile(keyFile, 'utf8'), 'base64');
      if (key.length === 32) return { key, method: 'file', metaKey: existing, created: false };
    } catch { /* 重建 */ }
    throw new Error('快取金鑰檔遺失');
  }
  const key = crypto.randomBytes(32);
  await fsp.writeFile(keyFile, key.toString('base64'), { encoding: 'utf8', mode: 0o600 });
  return { key, method: 'file', metaKey: { method: 'file' }, created: true };
}

// ---------------------------------------------------------------- 加密格式
// "TWC2" + iv(12) + tag(16) + 密文；附加資料（AAD）為檔案的相對位置，避免檔案被搬到其他身分的資料夾後仍可解開
const MAGIC = Buffer.from('TWC2');
export function encrypt(key, plain, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(String(aad), 'utf8'));
  const data = Buffer.concat([c.update(Buffer.from(plain, 'utf8')), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), data]);
}
export function decrypt(key, buf, aad) {
  if (!Buffer.isBuffer(buf) || buf.length < 32 || !buf.subarray(0, 4).equals(MAGIC)) throw new Error('不是加密的快取檔');
  const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(4, 16));
  d.setAAD(Buffer.from(String(aad), 'utf8'));
  d.setAuthTag(buf.subarray(16, 32));
  return Buffer.concat([d.update(buf.subarray(32)), d.final()]).toString('utf8');
}

// ---------------------------------------------------------------- 存取權限
const BROAD = /^(everyone|\S*\\?users|\S*\\?authenticated users|nt authority\\authenticated users|builtin\\users|\S*\\?guests|nt authority\\interactive|creator owner)$/i;

async function currentSid() {
  const r = await run(win32.join(sysDir(), 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh']);
  const m = /"([^"]+)","(S-1-[0-9-]+)"/.exec(r.out);
  return m ? { name: m[1], sid: m[2] } : null;
}

/** 讀取 icacls 的結果，回傳 [{ principal, rights }] */
export function parseIcacls(text, dir) {
  const out = [];
  const lines = String(text || '').split(/\r?\n/);
  for (let line of lines) {
    if (!line.trim() || /^Successfully processed|^已順利處理/.test(line.trim())) continue;
    if (dir && line.toLowerCase().startsWith(dir.toLowerCase())) line = line.slice(dir.length);
    const m = /^\s*(.+?):(\(.+\))\s*$/.exec(line);
    if (m) out.push({ principal: m[1].trim(), rights: m[2] });
  }
  return out;
}

/** 檢查資料夾權限：broad 表示有一般使用者群組（Users、Everyone…）或其他帳號可存取 */
export async function inspectDirectory(dir, { platform = process.platform } = {}) {
  if (platform !== 'win32') {
    try {
      const st = await fsp.stat(dir);
      const mode = st.mode & 0o777;
      return { checked: true, method: 'posix', mode: mode.toString(8), restricted: (mode & 0o077) === 0, others: (mode & 0o077) ? ['group/other'] : [] };
    } catch {
      return { checked: false, method: 'posix', restricted: false, others: [] };
    }
  }
  const r = await run(win32.join(sysDir(), 'System32', 'icacls.exe'), [dir]);
  if (r.code !== 0) return { checked: false, method: 'acl', restricted: false, others: [] };
  const me = await currentSid();
  const entries = parseIcacls(r.out, dir);
  const allowed = (p) => /^nt authority\\system$/i.test(p) || /^\*?S-1-5-18$/i.test(p) || (me && (p.toLowerCase() === me.name.toLowerCase() || p === me.sid || p === `*${me.sid}`));
  const others = entries.map((e) => e.principal).filter((p) => !allowed(p));
  return { checked: true, method: 'acl', restricted: others.length === 0, others: [...new Set(others)], broad: others.some((p) => BROAD.test(p) || /administrators/i.test(p)) };
}

/**
 * 限制資料夾權限：只保留目前使用者與 SYSTEM，移除繼承（其他一般帳號無法讀取）。
 * 失敗時不影響外掛運作（回傳檢查結果，設定頁顯示）。
 */
export async function restrictDirectory(dir, { platform = process.platform } = {}) {
  if (platform !== 'win32') {
    try { await fsp.chmod(dir, 0o700); } catch { /* ignore */ }
    return inspectDirectory(dir, { platform });
  }
  const me = await currentSid();
  if (!me) return { checked: false, method: 'acl', restricted: false, others: [], error: '無法取得目前使用者' };
  const icacls = win32.join(sysDir(), 'System32', 'icacls.exe');
  // 只設定資料夾本身（可繼承給新檔案）；既有的檔案與子資料夾改回「繼承資料夾的權限」
  await run(icacls, [dir, '/inheritance:r', '/grant:r', `*${me.sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '/C', '/Q']);
  // 移除其他明確授權的帳號（例如舊版留下的權限）
  const before = await inspectDirectory(dir, { platform });
  for (const p of before.others || []) {
    await run(icacls, [dir, '/remove:g', p, '/C', '/Q']);
  }
  if (fs.readdirSync(dir).length) await run(icacls, [path.join(dir, '*'), '/reset', '/T', '/C', '/Q']);
  return inspectDirectory(dir, { platform });
}

export function restrictFileSync(file) {
  if (process.platform !== 'win32') { try { fs.chmodSync(file, 0o600); } catch { /* ignore */ } }
}

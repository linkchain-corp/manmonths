// 正式版打包（開發用）：產生 dist/tfs-work-items-v<版本>/ 與安裝 ZIP，並驗證三者內容一致。
// 執行（在 repo 根目錄）：node plugins/tfs-work-items/test/release/build-release.mjs
//
// 只打包執行所需的檔案（RELEASE_ROOTS）：manifest、README、CHANGELOG、assets、panel、worker。
// 不包含 test/（模擬資料、測試程式、E2E 腳本）。帳密、PAT、個人設定與快取存在 Orca 的外掛儲存區與使用者資料夾，
// 本來就不在外掛資料夾中；這裡另外掃描出貨檔案，確認沒有 PAT、Authorization 標頭或私人網址。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const RELEASE_ROOTS = ['orca-plugin.json', 'README.md', 'CHANGELOG.md', 'assets', 'panel', 'worker'];
export const ZIP_FOLDER = 'tfs-work-items';
// 出貨檔案中允許出現的網址主機（範例網址、授權條款、SVG 命名空間、repo）
export const ALLOWED_HOSTS = new Set(['tfs.company.com', 'tfs.example.com', 'github.com', 'www.w3.org', 'www.apache.org']);
const VENDOR_HOSTS = {
  'worker/vendor/domino-LICENSE.txt': new Set(['angular.dev']), // 上游授權來源
  'worker/vendor/turndown.cjs': new Set(['www.ibm.com']) // DOM parser 的歷史 HTML DTD 識別字串，不會連線
};

/** 出貨的檔案（相對路徑，/ 分隔，排序固定） */
export function releaseFiles(dir = PLUGIN_DIR) {
  const out = [];
  const walk = (rel) => {
    const full = path.join(dir, rel);
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(full).sort()) {
        if (name.startsWith('.') || name === 'node_modules') continue;
        walk(path.posix.join(rel, name));
      }
    } else if (st.isFile()) {
      out.push(rel);
    }
  };
  for (const r of RELEASE_ROOTS) walk(r);
  return out.sort();
}

const TEXT = /\.(mjs|cjs|js|json|html|css|md|txt|ps1|svg)$/i;
/** 出貨檔案的敏感內容檢查：回傳問題清單（空陣列＝通過） */
export function scanSensitive(files, read) {
  const problems = [];
  for (const f of files) {
    if (/(^|\/)(test|tests|__tests__|fixtures?)\//i.test(f)) problems.push(`${f}：測試檔案不應出貨`);
    if (/\.(zip|log|env|pem|pfx|key|db|sqlite)$|(^|\/)(cache|storage|settings|secrets?)\.json$/i.test(f)) problems.push(`${f}：不應出貨的檔案類型`);
    if (!TEXT.test(f)) continue;
    const text = read(f).toString('utf8');
    if (/\b[a-z2-7]{52}\b/.test(text)) problems.push(`${f}：疑似 Azure DevOps PAT`);
    if (/Authorization:\s*(Basic|Bearer)\s+[A-Za-z0-9+/=._-]{16,}/i.test(text)) problems.push(`${f}：含 Authorization 標頭值`);
    if (/\b[\w.+-]+@(?!example\.)[\w-]+\.(tw|com|net|org)\b/i.test(text.replace(/@(anthropic|types|orca)[\w./-]*/gi, ''))) problems.push(`${f}：含電子郵件地址`);
    for (const m of text.matchAll(/https?:\/\/([A-Za-z0-9.-]+)/g)) {
      if (!ALLOWED_HOSTS.has(m[1].toLowerCase()) && !VENDOR_HOSTS[f]?.has(m[1].toLowerCase())) problems.push(`${f}：含未列入允許清單的網址主機 ${m[1]}`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------- ZIP（store／deflate，UTF-8 檔名）
function dosTime(d) {
  const t = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const day = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { t, day };
}

export function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const crc = zlib.crc32(e.data) >>> 0;
    const deflated = zlib.deflateRawSync(e.data, { level: 9 });
    const useDeflate = deflated.length < e.data.length;
    const body = useDeflate ? deflated : e.data;
    const { t, day } = dosTime(e.mtime || new Date());
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 檔名
    local.writeUInt16LE(useDeflate ? 8 : 0, 8);
    local.writeUInt16LE(t, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(useDeflate ? 8 : 0, 10);
    central.writeUInt16LE(t, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** 讀回 ZIP：{ 檔名: Buffer }（驗證用，只支援 store／deflate） */
export function readZip(buf) {
  const endAt = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (endAt < 0) throw new Error('不是 ZIP 檔');
  const count = buf.readUInt16LE(endAt + 10);
  let p = buf.readUInt32LE(endAt + 16);
  const out = {};
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('ZIP 中央目錄格式不正確');
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const lo = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    const start = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28);
    const raw = buf.subarray(start, start + csize);
    const data = method === 8 ? zlib.inflateRawSync(raw) : method === 0 ? Buffer.from(raw) : null;
    if (!data) throw new Error(`不支援的壓縮方式：${name}`);
    if ((zlib.crc32(data) >>> 0) !== crc) throw new Error(`CRC 不符：${name}`);
    if (!name.endsWith('/')) out[name] = data;
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** 產生 dist 資料夾與 ZIP，並驗證與原始碼逐檔一致 */
export function buildRelease({ pluginDir = PLUGIN_DIR, outDir } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'orca-plugin.json'), 'utf8'));
  const version = manifest.version;
  outDir ||= path.resolve(pluginDir, '..', '..', 'dist');
  const files = releaseFiles(pluginDir);
  const read = (f) => fs.readFileSync(path.join(pluginDir, f));
  const problems = scanSensitive(files, read);
  for (const need of [manifest.main, manifest.icon, ...(manifest.contributes?.panels || []).map((p) => p.entry)]) {
    if (!files.includes(need)) problems.push(`manifest 指向的檔案沒有出貨：${need}`);
  }
  if (problems.length) throw new Error(`打包檢查未通過：\n${problems.join('\n')}`);

  const distDir = path.join(outDir, `tfs-work-items-v${version}`);
  fs.rmSync(distDir, { recursive: true, force: true });
  for (const f of files) {
    const to = path.join(distDir, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(pluginDir, f), to);
  }
  const zipPath = path.join(outDir, `tfs-work-items-v${version}.zip`);
  const zip = makeZip(files.map((f) => ({ name: `${ZIP_FOLDER}/${f}`, data: read(f), mtime: fs.statSync(path.join(pluginDir, f)).mtime })));
  fs.writeFileSync(zipPath, zip);

  // 驗證：原始碼、dist、ZIP 逐檔相同，dist 與 ZIP 沒有多餘檔案
  const entries = readZip(fs.readFileSync(zipPath));
  const distFiles = releaseFilesAll(distDir);
  const zipFiles = Object.keys(entries).map((n) => n.slice(ZIP_FOLDER.length + 1)).sort();
  if (JSON.stringify(distFiles) !== JSON.stringify(files)) throw new Error('dist 的檔案清單與原始碼不同');
  if (JSON.stringify(zipFiles) !== JSON.stringify(files)) throw new Error('ZIP 的檔案清單與原始碼不同');
  const manifestOut = [];
  for (const f of files) {
    const h = sha(read(f));
    if (sha(fs.readFileSync(path.join(distDir, f))) !== h) throw new Error(`dist 內容與原始碼不同：${f}`);
    if (sha(entries[`${ZIP_FOLDER}/${f}`]) !== h) throw new Error(`ZIP 內容與原始碼不同：${f}`);
    manifestOut.push({ file: f, bytes: read(f).length, sha256: h });
  }
  return { version, files, distDir, zipPath, zipBytes: zip.length, zipSha256: sha(zip), entries: manifestOut };
}

function releaseFilesAll(dir) {
  const out = [];
  const walk = (rel) => {
    const full = rel ? path.join(dir, rel) : dir;
    for (const name of fs.readdirSync(full).sort()) {
      const r = rel ? path.posix.join(rel, name) : name;
      if (fs.statSync(path.join(dir, r)).isDirectory()) walk(r); else out.push(r);
    }
  };
  walk('');
  return out.sort();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = buildRelease();
  console.log(`v${r.version}：${r.files.length} 個檔案`);
  console.log(`dist：${r.distDir}`);
  console.log(`ZIP：${r.zipPath}（${r.zipBytes} bytes，SHA-256 ${r.zipSha256}）`);
  console.log('原始碼、dist、ZIP 逐檔一致；不含 test/；敏感內容檢查通過。');
}

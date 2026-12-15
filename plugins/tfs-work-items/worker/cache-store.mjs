// 持久化快取：每筆資料一個 JSON 檔，依「身分命名空間」分資料夾。
//
// 為什麼不用 orca.storage：Host 的外掛儲存區單一值上限 256 KB、總量 5 MB，而且每次寫入都會重寫整個檔案，
// 放不下數千筆工項的查詢結果。Worker 是受信任的 Node 程序，可以直接使用本機檔案；不需要另外架設服務或開 HTTP 連接埠。
//
// 目錄結構（預設 Windows：%USERPROFILE%\AppData\Local\orca-tfs-work-items\cache）：
//   meta.json                 { format, salt, key }：格式版本、本機隨機鹽（用來雜湊識別資料）、以 DPAPI 保護的資料金鑰
//   sessions.json             { 認證指紋: { ns, at } }：同一組設定下次開啟時，在確認身分前就能找到自己的快取
//   <ns>/<kind>.<hash>.json   AES-256-GCM 加密的 { v, kind, key, savedAt, data }（第四階段起）
//
// 安全性：
// - 不寫入 PAT、密碼或 Authorization 標頭。認證指紋是「本機鹽 + 網址 + 認證方式 + Windows 帳號 + PAT 的 SHA-256」再雜湊，
//   無法還原 PAT；換 PAT 或換帳號就是不同的指紋，找不到上一個身分的快取。
// - ns（命名空間）= 鹽 + Collection 網址 + Collection ID + 使用者身分 ID 的雜湊；不同身分永遠不共用資料。
// - 檔案毀損（JSON 解析失敗、格式不符）時刪除該檔並當作沒有快取，不影響外掛運作。
// - 第四階段：檔案內容加密（金鑰隨機產生，以 Windows DPAPI CurrentUser 保護，不寫死在程式）；
//   資料夾權限只保留目前使用者與 SYSTEM（見 secure-store.mjs）。DPAPI 無法使用時只用記憶體，不寫入未加密的資料。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { loadDataKey, encrypt, decrypt, restrictDirectory, inspectDirectory } from './secure-store.mjs';

export const CACHE_FORMAT = 2; // 2：第四階段起檔案內容加密（舊格式的快取會整個重建）
export const KINDS = ['list', 'item', 'detail', 'projects', 'types', 'states', 'paths', 'tags', 'people', 'me', 'overlay', 'fields'];
const KIND_RE = /^[a-z]{1,16}$/;
const NS_RE = /^[0-9a-f]{32}$/;
const MAX_SESSIONS = 50;

export function defaultCacheDir() {
  if (process.env.TFS_WORK_ITEMS_CACHE_DIR) return process.env.TFS_WORK_ITEMS_CACHE_DIR;
  const home = os.homedir();
  return process.platform === 'win32'
    ? path.join(home, 'AppData', 'Local', 'orca-tfs-work-items', 'cache')
    : path.join(home, '.cache', 'orca-tfs-work-items');
}

export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

/**
 * @param {object} o
 * @param {string} o.dir 快取資料夾
 * @param {number} o.maxBytes 容量上限（超過時刪除最久沒用的資料）
 * @param {number} o.ttlMs 有效期限（超過就刪除，不再顯示）
 * @param {boolean} o.enabled 停用時所有讀寫都不動作
 */
export function createCacheStore({
  dir = defaultCacheDir(), maxBytes = 200 * 1024 * 1024, ttlMs = 7 * 86400000, enabled = true, now = Date.now, log = () => {},
  // 'auto'：Windows 用 DPAPI、其他平台用金鑰檔；'file'：金鑰檔（自動化測試用，避免每次啟動 PowerShell）；'none'：不加密（只供測試）
  encryption = process.env.TFS_WORK_ITEMS_CACHE_KEY || 'auto',
  protectDir = true
} = {}) {
  let salt = '';
  let dataKey = null;        // AES-256 金鑰（只在記憶體）
  let keyMethod = 'none';
  let acl = { checked: false };
  let ready = null;          // init() 的 Promise
  let broken = '';           // 無法使用檔案快取的原因（例如沒有寫入權限）；此時改為只用記憶體
  let sessions = {};
  const index = new Map();   // 檔案路徑 -> { ns, kind, bytes, at }
  const hot = new Map();     // 檔案路徑 -> { value, savedAt }：最近讀寫的資料（已解析），避免重複解析大型 JSON
  const HOT_MAX = 24;
  const queues = new Map();  // 檔案路徑 -> 寫入佇列
  let total = 0;
  const cfg = { maxBytes, ttlMs, enabled };

  const fileOf = (ns, kind, key) => path.join(dir, ns, `${kind}.${sha256(`${kind}\u0000${key}`).slice(0, 40)}.json`);
  const fileOfHash = (ns, kind, hash) => path.join(dir, ns, `${kind}.${hash}.json`);
  const hashOf = (kind, key) => sha256(`${kind}\u0000${key}`).slice(0, 40);

  function remember(file, value, savedAt, key) {
    hot.delete(file);
    hot.set(file, { value, savedAt, key });
    while (hot.size > HOT_MAX) hot.delete(hot.keys().next().value);
  }

  async function wipeDir() {
    for (const name of await fsp.readdir(dir).catch(() => [])) {
      await fsp.rm(path.join(dir, name), { recursive: true, force: true }).catch(() => {});
    }
    index.clear();
    hot.clear();
    total = 0;
  }

  // 金鑰檢查值：以金鑰加密固定字串（AES-GCM 驗證失敗即代表金鑰不符），不洩漏金鑰本身
  const CHECK_TEXT = 'tfs-work-items-cache-key-check';
  const keyCheckOf = (key) => encrypt(key, CHECK_TEXT, 'meta.json#check').toString('base64');
  const keyMatches = (key, check) => {
    try { return decrypt(key, Buffer.from(String(check), 'base64'), 'meta.json#check') === CHECK_TEXT; } catch { return false; }
  };

  // 加密的附加資料：命名空間資料夾＋檔名（檔案被搬到其他身分的資料夾後無法解開）
  const aadOf = (file) => path.relative(dir, file).split(path.sep).join('/');

  async function writeAtomic(file, text, { secret = false } = {}) {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fsp.mkdir(path.dirname(file), { recursive: true });
    if (secret) {
      if (!dataKey) throw new Error('快取金鑰無法使用');
      await fsp.writeFile(tmp, encrypt(dataKey, text, aadOf(file)), { mode: 0o600 });
    } else {
      await fsp.writeFile(tmp, text, { encoding: 'utf8', mode: 0o600 });
    }
    try {
      await fsp.rename(tmp, file);
    } catch (e) {
      // Windows：目標檔正被讀取時 rename 可能暫時失敗，稍後重試一次
      await new Promise((r) => setTimeout(r, 30));
      try { await fsp.rename(tmp, file); } catch (e2) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw e2; }
    }
  }

  async function init() {
    try {
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      // 限制資料夾權限（只保留目前使用者與 SYSTEM）；失敗不影響運作，設定頁會顯示檢查結果
      if (protectDir) acl = await restrictDirectory(dir).catch(() => ({ checked: false }));
      let meta = null;
      try { meta = JSON.parse(await fsp.readFile(path.join(dir, 'meta.json'), 'utf8')); } catch { meta = null; }
      let fresh = false;
      if (!meta || meta.format !== CACHE_FORMAT || typeof meta.salt !== 'string' || meta.salt.length < 32) {
        // 第一次使用、格式升級（含舊版未加密的快取）或 meta 毀損：整個快取重建（快取只是加速，重建不會遺失使用者設定）
        await wipeDir();
        meta = { format: CACHE_FORMAT, salt: crypto.randomBytes(24).toString('hex') };
        fresh = true;
      }
      // 資料金鑰：解不開（換了 Windows 帳號、金鑰毀損）就清空快取並換新的金鑰
      let k;
      try {
        k = await loadDataKey(dir, fresh ? null : meta, { mode: encryption });
      } catch {
        if (!fresh) { await wipeDir(); meta = { format: CACHE_FORMAT, salt: crypto.randomBytes(24).toString('hex') }; }
        k = await loadDataKey(dir, null, { mode: encryption }); // 再失敗就丟出：改為只用記憶體
        fresh = true;
      }
      // v1.8.0：金鑰檢查值。金鑰「讀得到但不是原本那把」（例如金鑰檔被替換、DPAPI 解出其他內容）時，
      // 舊版不會發現，快取檔只會在逐筆讀取失敗時才刪除；現在開啟時就確認，不符就整個清空並換新金鑰。
      if (!fresh && k.key && meta.check && !keyMatches(k.key, meta.check)) {
        await wipeDir();
        meta = { format: CACHE_FORMAT, salt: crypto.randomBytes(24).toString('hex') };
        k = await loadDataKey(dir, null, { mode: encryption });
        fresh = true;
        log('TFS 快取金鑰與快取資料不符，已清空快取並建立新的金鑰。');
      }
      dataKey = k.key;
      keyMethod = k.method;
      if (k.created || fresh || (k.key && !meta.check)) {
        // 舊版（v1.7.x）的 meta 沒有檢查值：補上，既有快取繼續使用
        meta = { ...meta, key: k.metaKey || undefined, check: k.key ? keyCheckOf(k.key) : undefined };
        await writeAtomic(path.join(dir, 'meta.json'), JSON.stringify(meta));
      }
      salt = meta.salt;
      try {
        const s = JSON.parse(await fsp.readFile(path.join(dir, 'sessions.json'), 'utf8'));
        sessions = s && typeof s === 'object' && !Array.isArray(s) ? s : {};
      } catch { sessions = {}; }
      // 建立索引：只看檔名與檔案大小、時間，不解析內容
      const t = now();
      for (const ns of await fsp.readdir(dir)) {
        if (!NS_RE.test(ns)) continue;
        const nsDir = path.join(dir, ns);
        for (const name of await fsp.readdir(nsDir).catch(() => [])) {
          const file = path.join(nsDir, name);
          if (name.endsWith('.tmp')) { await fsp.rm(file, { force: true }).catch(() => {}); continue; }
          const m = /^([a-z]{1,16})\.[0-9a-f]{40}\.json$/.exec(name);
          if (!m) continue;
          const st = await fsp.stat(file).catch(() => null);
          if (!st) continue;
          if (t - st.mtimeMs > cfg.ttlMs) { await fsp.rm(file, { force: true }).catch(() => {}); continue; }
          index.set(file, { ns, kind: m[1], bytes: st.size, at: st.mtimeMs });
          total += st.size;
        }
      }
      await trim();
    } catch (e) {
      broken = e.message || String(e);
      dataKey = null;
      log(`TFS 快取無法使用檔案儲存，改為只用記憶體：${broken}`);
    }
  }

  const ensure = () => (ready ||= init());
  const usable = async () => {
    if (!cfg.enabled) return false;
    await ensure();
    return !broken;
  };

  // 依最後使用時間刪除，直到低於容量上限
  async function trim() {
    if (total <= cfg.maxBytes) return;
    const list = [...index.entries()].sort((a, b) => a[1].at - b[1].at);
    for (const [file, info] of list) {
      if (total <= cfg.maxBytes * 0.9) break;
      await removeFile(file, info);
    }
  }

  async function removeFile(file, info = index.get(file)) {
    hot.delete(file);
    if (info) { total -= info.bytes; index.delete(file); }
    await fsp.rm(file, { force: true }).catch(() => {});
  }

  // 同一個檔案的寫入依序進行
  function queued(file, fn) {
    const prev = queues.get(file) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    queues.set(file, tail);
    tail.then(() => { if (queues.get(file) === tail) queues.delete(file); });
    return run;
  }

  async function readFile(file, kind, key) {
    const info = index.get(file);
    if (!info) return null;
    if (now() - info.at > cfg.ttlMs) { await removeFile(file, info); return null; }
    const h = hot.get(file);
    if (h) { remember(file, h.value, h.savedAt, h.key); return { data: h.value, savedAt: h.savedAt, key: h.key }; }
    let parsed;
    try {
      parsed = JSON.parse(decrypt(dataKey, await fsp.readFile(file), aadOf(file)));
    } catch {
      await removeFile(file, info); // 毀損：刪除後重建
      return null;
    }
    if (!parsed || parsed.v !== CACHE_FORMAT || parsed.kind !== kind || (key !== undefined && parsed.key !== key) || !Number.isFinite(parsed.savedAt)) {
      await removeFile(file, info);
      return null;
    }
    remember(file, parsed.data, parsed.savedAt, parsed.key);
    return { data: parsed.data, savedAt: parsed.savedAt, key: parsed.key };
  }

  const store = {
    get dir() { return dir; },
    get enabled() { return cfg.enabled; },
    get broken() { return broken; },
    ready: ensure,

    configure({ enabled: en, maxBytes: mb, ttlMs: ttl } = {}) {
      if (typeof en === 'boolean') cfg.enabled = en;
      if (Number.isFinite(mb) && mb > 0) cfg.maxBytes = mb;
      if (Number.isFinite(ttl) && ttl > 0) cfg.ttlMs = ttl;
      if (ready && !broken) trim().catch(() => {});
    },

    /** 以本機鹽雜湊（認證指紋、命名空間都用這個，不同電腦的雜湊值不同） */
    async hash(text) {
      await ensure();
      return sha256(`${salt}\u0000${text}`).slice(0, 32);
    },

    async getSession(credKey) {
      if (!(await usable())) return null;
      const s = sessions[credKey];
      return s && NS_RE.test(String(s.ns)) ? s : null;
    },
    async setSession(credKey, ns, extra = {}) {
      if (!(await usable()) || !NS_RE.test(ns)) return;
      // extra 只放非機密的識別資訊（例如 Collection ID），離線時用來找回別名
      const collectionId = /^[0-9a-f-]{0,64}$/i.test(String(extra.collectionId || '')) ? String(extra.collectionId || '') : '';
      sessions[credKey] = { ns, at: now(), ...(collectionId ? { collectionId } : {}) };
      const keys = Object.keys(sessions).sort((a, b) => sessions[b].at - sessions[a].at);
      for (const k of keys.slice(MAX_SESSIONS)) delete sessions[k];
      await queued(path.join(dir, 'sessions.json'), () => writeAtomic(path.join(dir, 'sessions.json'), JSON.stringify(sessions))).catch(() => {});
    },
    async deleteSession(credKey) {
      if (!sessions[credKey]) return;
      delete sessions[credKey];
      if (broken || !ready) return;
      await queued(path.join(dir, 'sessions.json'), () => writeAtomic(path.join(dir, 'sessions.json'), JSON.stringify(sessions))).catch(() => {});
    },

    /** 讀取；沒有、過期或毀損都回傳 null。回傳 { data, savedAt, ageMs } */
    async get(ns, kind, key) {
      if (!NS_RE.test(String(ns)) || !KIND_RE.test(kind) || !(await usable())) return null;
      const file = fileOf(ns, kind, key);
      const r = await readFile(file, kind, key);
      return r ? { data: r.data, savedAt: r.savedAt, ageMs: Math.max(0, now() - r.savedAt) } : null;
    },

    /** 以雜湊（token）讀取：載入更多時，Worker 重新啟動後仍能找回同一份查詢結果 */
    async getByHash(ns, kind, hash) {
      if (!NS_RE.test(String(ns)) || !KIND_RE.test(kind) || !/^[0-9a-f]{40}$/.test(String(hash)) || !(await usable())) return null;
      const r = await readFile(fileOfHash(ns, kind, hash), kind, undefined);
      return r ? { data: r.data, savedAt: r.savedAt, key: r.key, ageMs: Math.max(0, now() - r.savedAt) } : null;
    },

    hashOf,

    async set(ns, kind, key, data, { savedAt = now() } = {}) {
      if (!NS_RE.test(String(ns)) || !KIND_RE.test(kind) || !(await usable())) return false;
      const file = fileOf(ns, kind, key);
      let text;
      try {
        text = JSON.stringify({ v: CACHE_FORMAT, kind, key, savedAt, data });
      } catch {
        return false;
      }
      const bytes = Buffer.byteLength(text, 'utf8');
      if (bytes > cfg.maxBytes / 2) return false; // 單筆超過容量一半就不存，避免把其他資料全部擠掉
      // 先更新記憶體中的索引與內容：寫入完成前讀取也能取得最新資料
      remember(file, data, savedAt, key);
      const prev = index.get(file);
      if (prev) total -= prev.bytes;
      index.set(file, { ns, kind, bytes, at: now() });
      total += bytes;
      try {
        await queued(file, () => writeAtomic(file, text, { secret: true }));
      } catch (e) {
        hot.delete(file);
        if (index.get(file)?.bytes === bytes) { index.delete(file); total -= bytes; }
        log(`TFS 快取寫入失敗：${e.message}`);
        return false;
      }
      await trim();
      return true;
    },

    async delete(ns, kind, key) {
      if (!NS_RE.test(String(ns)) || !(await usable())) return;
      const file = fileOf(ns, kind, key);
      await queued(file, () => removeFile(file));
    },

    /** 某個命名空間中某種資料的所有鍵（例如更新工項後找出所有清單快取） */
    async entries(ns, kind) {
      if (!(await usable())) return [];
      return [...index.entries()].filter(([, i]) => i.ns === ns && i.kind === kind).map(([file, i]) => ({ file, ...i }));
    },

    /** 某個命名空間中某種資料的檔名雜湊（可用 getByHash 讀取） */
    async hashes(ns, kind) {
      if (!(await usable())) return [];
      const out = [];
      for (const [file, i] of index) {
        if (i.ns !== ns || i.kind !== kind) continue;
        const m = /\.([0-9a-f]{40})\.json$/.exec(file);
        if (m) out.push(m[1]);
      }
      return out;
    },

    async deleteKind(ns, kind) {
      if (!(await usable())) return 0;
      const list = [...index.entries()].filter(([, i]) => i.ns === ns && (!kind || i.kind === kind));
      for (const [file, info] of list) await queued(file, () => removeFile(file, info));
      return list.length;
    },

    /** 刪除一個身分的全部快取（登出、清除 PAT 時） */
    async dropNamespace(ns) {
      if (!NS_RE.test(String(ns))) return;
      await ensure();
      if (broken) return;
      for (const [file, info] of [...index.entries()]) if (info.ns === ns) await queued(file, () => removeFile(file, info));
      await fsp.rm(path.join(dir, ns), { recursive: true, force: true }).catch(() => {});
      for (const [k, s] of Object.entries(sessions)) if (s.ns === ns) await store.deleteSession(k);
    },

    /** 清除全部快取（只有快取資料；專案別名、收藏、排序等偏好存在 Orca 外掛儲存區，不受影響） */
    async clear() {
      await ensure();
      if (broken) return;
      for (const file of [...queues.keys()]) await queues.get(file)?.catch(() => {});
      for (const name of await fsp.readdir(dir).catch(() => [])) {
        if (name === 'meta.json' || name === 'cache.key') continue; // 保留鹽值與資料金鑰
        await fsp.rm(path.join(dir, name), { recursive: true, force: true }).catch(() => {});
      }
      index.clear();
      hot.clear();
      total = 0;
      sessions = {};
    },

    async stats() {
      await ensure();
      const byKind = {};
      for (const i of index.values()) {
        const k = byKind[i.kind] || (byKind[i.kind] = { entries: 0, bytes: 0 });
        k.entries++;
        k.bytes += i.bytes;
      }
      return { enabled: cfg.enabled, broken, dir, bytes: total, entries: index.size, maxBytes: cfg.maxBytes, ttlMs: cfg.ttlMs, byKind, encryption: broken ? 'none' : keyMethod, acl };
    },

    /** 重新檢查資料夾權限（設定頁） */
    async checkAcl() {
      await ensure();
      acl = await inspectDirectory(dir).catch(() => ({ checked: false }));
      return acl;
    },

    // 測試用
    _hotClear() { hot.clear(); }
  };
  return store;
}

/** 同步檢查資料夾是否可寫（設定頁顯示用） */
export function cacheDirWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

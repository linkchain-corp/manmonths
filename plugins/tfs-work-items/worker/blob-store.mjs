// 第四階段：圖片與附件的短期暫存（只在記憶體，不寫入磁碟）。
//
// - Orca 面板與 Worker 之間單次回應最多 1 MiB，因此大型檔案分段（chunk）傳給面板。
// - 每筆資料綁定「身分命名空間」（ns，見 index.mjs）：換帳號、換 Collection 後無法再讀取前一身分的內容。
// - 有效期限（預設 10 分鐘）、總容量上限（預設 128 MB）、單檔上限；超過時刪除最久沒用的資料。
// - Worker 停止、登出、清除快取、驗證失敗時全部釋放。使用者下載後存到電腦的檔案不在這裡，不受影響。
import crypto from 'node:crypto';

export const CHUNK_BYTES = 700 * 1024; // base64 後約 933 KB，加上 JSON 外框仍小於 1 MiB

export function createBlobStore({ maxBytes = 128 * 1024 * 1024, ttlMs = 10 * 60 * 1000, now = Date.now } = {}) {
  const entries = new Map(); // token -> { ns, key, buf, mime, name, at }
  const byKey = new Map();   // `${ns}|${key}` -> token（同一份內容重複開啟時直接使用）
  let total = 0;

  function drop(token) {
    const e = entries.get(token);
    if (!e) return;
    entries.delete(token);
    if (byKey.get(`${e.ns}|${e.key}`) === token) byKey.delete(`${e.ns}|${e.key}`);
    total -= e.buf.length;
  }

  function sweep() {
    const t = now();
    for (const [token, e] of entries) if (t - e.at > ttlMs) drop(token);
    if (total <= maxBytes) return;
    const list = [...entries.entries()].sort((a, b) => a[1].at - b[1].at);
    for (const [token] of list) {
      if (total <= maxBytes * 0.8) break;
      drop(token);
    }
  }

  const meta = (token, e) => ({
    token,
    size: e.buf.length,
    mime: e.mime,
    name: e.name,
    chunkSize: CHUNK_BYTES,
    chunks: Math.max(1, Math.ceil(e.buf.length / CHUNK_BYTES))
  });

  return {
    /** 存入一份內容，回傳給面板的資訊（token、大小、段數） */
    put(ns, key, buf, { mime = 'application/octet-stream', name = '' } = {}) {
      if (!ns) throw new Error('沒有確認身分，不暫存內容');
      const old = byKey.get(`${ns}|${key}`);
      if (old) drop(old);
      const token = crypto.randomBytes(16).toString('hex');
      const e = { ns, key, buf, mime, name, at: now() };
      entries.set(token, e);
      byKey.set(`${ns}|${key}`, token);
      total += buf.length;
      sweep();
      return entries.has(token) ? meta(token, e) : null;
    },
    /** 同一身分已暫存的同一份內容 */
    find(ns, key) {
      sweep();
      const token = byKey.get(`${ns}|${key}`);
      const e = token && entries.get(token);
      if (!e || e.ns !== ns) return null;
      e.at = now();
      return meta(token, e);
    },
    /** 取一段（base64）；token 不存在、過期或屬於其他身分時回傳 null */
    chunk(ns, token, index) {
      const e = entries.get(String(token || ''));
      if (!e || e.ns !== ns || now() - e.at > ttlMs) return null;
      const i = Math.trunc(Number(index));
      const count = Math.max(1, Math.ceil(e.buf.length / CHUNK_BYTES));
      if (!Number.isInteger(i) || i < 0 || i >= count) return null;
      e.at = now();
      return { index: i, chunks: count, data: e.buf.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES).toString('base64') };
    },
    get(ns, token) {
      const e = entries.get(String(token || ''));
      return e && e.ns === ns ? e : null;
    },
    release(token) { drop(String(token || '')); },
    /** 刪除某身分的全部暫存（登出、驗證失敗） */
    clearNs(ns) { for (const [t, e] of [...entries]) if (e.ns === ns) drop(t); },
    clear() { entries.clear(); byKey.clear(); total = 0; },
    stats() { sweep(); return { entries: entries.size, bytes: total, maxBytes, ttlMs }; }
  };
}

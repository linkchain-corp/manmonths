// 第四階段：圖片與附件的取得（掛在 window.TfsMedia）。
//
// - 面板的 CSP 只允許 data:／blob: 圖片，不會直接連線到 TFS 或外部網址；內容一律由 Worker 以目前的認證下載。
// - Worker 回應單次最多 1 MiB：大型檔案分段取得後在面板組成 Blob，以 object URL 顯示。
// - 延遲載入：圖片進入可視範圍附近才下載，同時最多 3 張，文字內容不必等待圖片。
// - 面板端只保留最近使用的圖片（數量與容量上限），離開詳情頁或身分改變時全部釋放（revokeObjectURL）。
(function (root) {
  'use strict';

  const MAX_ITEMS = 80;
  const MAX_BYTES = 120 * 1024 * 1024;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function create({ request }) {
    // Orca 限制每個面板 10 秒最多 120 次請求：遇到 rate_limited 依建議時間重試
    async function call(name, input) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await request(name, input);
        } catch (e) {
          if (e && e.code === 'rate_limited' && attempt < 6) { await sleep(Math.min(5000, Number(e.retryAfterMs) || 800 * (attempt + 1))); continue; }
          throw e;
        }
      }
    }

    const cache = new Map();    // url -> { url: objectUrl, blob, size, mime, name }
    const pending = new Map();  // url -> Promise
    let bytes = 0;
    let generation = 0;         // clear() 後，進行中的下載結果不再放進快取

    function remember(key, entry) {
      if (cache.has(key)) { const old = cache.get(key); bytes -= old.size; cache.delete(key); }
      cache.set(key, entry);
      bytes += entry.size;
      while ((cache.size > MAX_ITEMS || bytes > MAX_BYTES) && cache.size > 1) {
        const [k, v] = cache.entries().next().value;
        cache.delete(k);
        bytes -= v.size;
        try { URL.revokeObjectURL(v.url); } catch { /* ignore */ }
      }
    }

    async function readAll(result, onProgress) {
      const parts = [];
      let got = 0;
      for (let i = 0; i < result.chunks; i++) {
        const data = i === 0 && result.data ? result.data : (await call('tfs.blobChunk', { token: result.token, index: i })).data;
        const bytesPart = b64ToBytes(data);
        parts.push(bytesPart);
        got += bytesPart.length;
        if (onProgress) onProgress({ phase: 'transfer', received: got, total: result.size });
      }
      return new Blob(parts, { type: result.mime || 'application/octet-stream' });
    }

    /** 取得同源 TFS 圖片（或附件圖片），回傳 { url: objectUrl, blob, size, mime, name } */
    function loadImage(src, { name = '', force = false } = {}) {
      if (!force && cache.has(src)) { const v = cache.get(src); cache.delete(src); cache.set(src, v); return Promise.resolve(v); }
      if (!force && pending.has(src)) return pending.get(src);
      const gen = generation;
      const p = (async () => {
        const res = await call('tfs.blobStart', { url: src, name, purpose: 'image', wait: true, force });
        const blob = await readAll(res.result);
        const entry = { url: URL.createObjectURL(blob), blob, size: blob.size, mime: res.result.mime, name: res.result.name || name };
        if (gen === generation) remember(src, entry); else { /* 已清除：只給這次使用 */ }
        return entry;
      })().finally(() => { if (pending.get(src) === p) pending.delete(src); });
      pending.set(src, p);
      return p;
    }

    /** data:image 內嵌圖片：轉成 Blob（下載用） */
    async function dataUrlToBlob(src) {
      const m = /^data:([^;,]+);base64,(.*)$/is.exec(src);
      if (!m) throw new Error('圖片格式不正確');
      return new Blob([b64ToBytes(m[2].replace(/\s+/g, ''))], { type: m[1] });
    }

    /**
     * 下載附件（使用者操作時才下載）：回傳 Blob。onProgress({ phase: 'download'|'transfer', received, total })
     * signal：{ cancelled } 物件，設為 true 時停止等待
     */
    async function downloadFile(att, { onProgress, signal } = {}) {
      if (cache.has(att.url) && cache.get(att.url).blob) return cache.get(att.url).blob;
      let st = await call('tfs.blobStart', { url: att.url, name: att.name, purpose: 'file' });
      while (st.state === 'loading') {
        if (signal && signal.cancelled) throw Object.assign(new Error('已取消'), { code: 'cancelled' });
        if (onProgress) onProgress({ phase: 'download', received: st.received || 0, total: st.total || att.size || 0 });
        await sleep(350);
        st = await call('tfs.blobStatus', { job: st.job });
      }
      if (st.state === 'error') throw Object.assign(new Error(st.error || '下載失敗'), { code: st.code });
      return readAll(st.result, onProgress);
    }

    /** 批次下載（ZIP）：onProgress({ phase, done, count, files }) */
    async function downloadZip(files, zipName, { onProgress, signal } = {}) {
      let st = await call('tfs.zipStart', { files: files.map((f) => ({ url: f.url, name: f.name, size: f.size || 0 })), zipName });
      while (st.state === 'loading') {
        if (signal && signal.cancelled) throw Object.assign(new Error('已取消'), { code: 'cancelled' });
        if (onProgress) onProgress({ phase: 'download', done: st.done || 0, count: files.length, files: st.files || [] });
        await sleep(350);
        st = await call('tfs.blobStatus', { job: st.job });
      }
      if (st.state === 'error') throw Object.assign(new Error(st.error || '下載失敗'), { files: st.files || [] });
      const blob = await readAll(st.result, (p) => onProgress && onProgress({ ...p, done: files.length, count: files.length, files: st.files }));
      call('tfs.blobRelease', { token: st.result.token }).catch(() => {});
      return { blob, files: st.files || [], names: st.result.names || [] };
    }

    function clear() {
      generation++;
      for (const v of cache.values()) { try { URL.revokeObjectURL(v.url); } catch { /* ignore */ } }
      cache.clear();
      pending.clear();
      bytes = 0;
    }

    return { call, loadImage, dataUrlToBlob, downloadFile, downloadZip, clear, stats: () => ({ items: cache.size, bytes }) };
  }

  root.TfsMedia = { create };
})(typeof window !== 'undefined' ? window : globalThis);

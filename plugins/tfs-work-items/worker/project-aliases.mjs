// 專案自訂別名：只用於外掛的顯示與搜尋，不會修改 TFS 的專案名稱，也不會當成專案名稱送到 TFS API。
// 對應鍵為「Collection 識別（connectionData.instanceId）＋ Project ID」，避免跨 Collection 或同名專案衝突；
// 取不到 Collection ID 時以 Collection 網址代替。

export const ALIASES_KEY = 'projectAliases.v1';
export const EXPORT_FORMAT = 'orca-tfs-project-aliases';
export const ALIAS_MAX_CHARS = 60;
export const MAX_ENTRIES = 3000;
// TFS 的 Project ID 與 Collection ID 都是 GUID；也接受其他不含特殊字元的識別字串
const ID_RE = /^[A-Za-z0-9._-]{1,80}$/;

export function normalizeCollectionUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '').toLowerCase();
}

function cleanId(v) {
  const s = String(v || '').trim().replace(/^\{|\}$/g, '');
  return ID_RE.test(s) ? s.toLowerCase() : '';
}

/** 別名：去掉控制字元、合併空白，最多 60 字；空字串代表沒有別名 */
export function cleanAlias(v) {
  const s = String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(s);
  return chars.length > ALIAS_MAX_CHARS ? chars.slice(0, ALIAS_MAX_CHARS).join('') : s;
}

export function normalizeCollection(c = {}) {
  return { id: cleanId(c.id), url: normalizeCollectionUrl(c.url) };
}

/** 兩邊都有 Collection ID 時只比 ID（同一個 Collection 換網址仍有效）；否則比網址 */
export function sameCollection(entry, coll) {
  const a = normalizeCollection({ id: entry.collectionId, url: entry.collectionUrl });
  const b = normalizeCollection(coll);
  if (a.id && b.id) return a.id === b.id;
  return Boolean(a.url && b.url && a.url === b.url);
}

const entryKey = (e) => `${e.collectionId || `url:${e.collectionUrl}`}|${e.projectId}`;

export function normalizeStore(raw) {
  const out = new Map();
  for (const e of Array.isArray(raw?.entries) ? raw.entries : []) {
    if (!e || typeof e !== 'object') continue;
    const projectId = cleanId(e.projectId);
    const alias = cleanAlias(e.alias);
    const coll = normalizeCollection({ id: e.collectionId, url: e.collectionUrl });
    if (!projectId || !alias || (!coll.id && !coll.url)) continue;
    const entry = {
      collectionId: coll.id,
      collectionUrl: coll.url,
      projectId,
      projectName: String(e.projectName || '').trim().slice(0, 256),
      alias,
      updatedAt: String(e.updatedAt || '')
    };
    out.set(entryKey(entry), entry);
  }
  return { version: 1, entries: [...out.values()].slice(-MAX_ENTRIES) };
}

function findEntry(store, coll, projectId) {
  const id = cleanId(projectId);
  return store.entries.find((e) => e.projectId === id && sameCollection(e, coll)) || null;
}

/** 回傳加上 alias 欄位的專案清單（name、id 等原始資訊不變） */
export function applyAliases(projects, store, coll) {
  const map = new Map(store.entries.filter((e) => sameCollection(e, coll)).map((e) => [e.projectId, e.alias]));
  return (projects || []).map((p) => ({ ...p, alias: map.get(cleanId(p.id)) || '' }));
}

/**
 * 新增、修改或刪除別名。changes：[{ projectId, alias }]，alias 為空字串＝還原原始名稱。
 * 只接受目前 Collection 中存在的專案。
 */
export function setAliases(store, coll, projects, changes, now = new Date().toISOString()) {
  const c = normalizeCollection(coll);
  const byId = new Map((projects || []).map((p) => [cleanId(p.id), p]));
  let entries = store.entries.slice();
  let changed = 0;
  const unknown = [];
  for (const ch of Array.isArray(changes) ? changes : []) {
    const id = cleanId(ch?.projectId);
    const p = byId.get(id);
    if (!id || !p) {
      unknown.push(String(ch?.projectId || ''));
      continue;
    }
    const alias = cleanAlias(ch.alias);
    const cur = entries.find((e) => e.projectId === id && sameCollection(e, c));
    // 別名與原始名稱相同就視為沒有別名
    const effective = alias && alias !== p.name ? alias : '';
    if ((cur?.alias || '') === effective) continue;
    entries = entries.filter((e) => e !== cur);
    if (effective) {
      entries.push({ collectionId: c.id, collectionUrl: c.url, projectId: id, projectName: p.name, alias: effective, updatedAt: now });
    }
    changed++;
  }
  return { store: normalizeStore({ entries }), changed, unknown };
}

/** 匯出目前 Collection 的別名（同事可直接匯入同一個 Collection） */
export function exportAliases(store, coll, projects, now = new Date().toISOString()) {
  const c = normalizeCollection(coll);
  const names = new Map((projects || []).map((p) => [cleanId(p.id), p.name]));
  const aliases = store.entries
    .filter((e) => sameCollection(e, c))
    .map((e) => ({ projectId: e.projectId, projectName: names.get(e.projectId) || e.projectName, alias: e.alias }))
    .sort((a, b) => a.projectName.localeCompare(b.projectName, 'zh-Hant'));
  return { format: EXPORT_FORMAT, version: 1, exportedAt: now, collection: { id: c.id, url: c.url }, aliases };
}

/**
 * 解析匯入內容。支援：
 * - 本外掛匯出的格式 { format, collection, aliases: [{ projectId, projectName, alias }] }
 * - 陣列 [{ projectId?, projectName?, alias }]
 * - 簡易對照 { "專案名稱或案號": "別名" }
 */
export function parseImport(data) {
  let obj = data;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj.replace(/^﻿/, ''));
    } catch {
      throw new Error('匯入內容不是有效的 JSON。');
    }
  }
  if (!obj || typeof obj !== 'object') throw new Error('匯入內容格式不正確。');
  let list;
  let collection = null;
  if (Array.isArray(obj)) list = obj;
  else if (Array.isArray(obj.aliases)) {
    list = obj.aliases;
    if (obj.collection && typeof obj.collection === 'object') collection = normalizeCollection(obj.collection);
  } else {
    list = Object.entries(obj)
      .filter(([, v]) => typeof v === 'string')
      .map(([projectName, alias]) => ({ projectName, alias }));
  }
  if (list.length > MAX_ENTRIES) throw new Error(`一次最多匯入 ${MAX_ENTRIES} 筆。`);
  const rows = list.map((x) => ({
    projectId: cleanId(x?.projectId),
    projectName: String(x?.projectName ?? x?.name ?? '').trim(),
    alias: cleanAlias(x?.alias)
  }));
  if (!rows.length) throw new Error('匯入內容沒有任何別名。');
  return { collection, rows };
}

/**
 * 匯入預覽（不寫入）。每列 status：
 * new 新增、same 相同（略過）、conflict 已有不同別名、missing 目前 Collection 找不到專案、invalid 資料不完整
 */
export function previewImport(store, coll, projects, data) {
  const { collection, rows } = parseImport(data);
  const c = normalizeCollection(coll);
  const otherCollection = Boolean(collection && (collection.id || collection.url) &&
    !sameCollection({ collectionId: collection.id, collectionUrl: collection.url }, c));
  const byId = new Map((projects || []).map((p) => [cleanId(p.id), p]));
  const byName = new Map((projects || []).map((p) => [p.name.toLowerCase(), p]));
  const seen = new Set();
  const out = rows.map((r) => {
    // 專案 ID 優先；沒有 ID（手寫對照表）才依名稱比對
    const p = (r.projectId && byId.get(r.projectId)) || (!r.projectId && r.projectName && byName.get(r.projectName.toLowerCase())) || null;
    const base = { projectId: p ? cleanId(p.id) : r.projectId, projectName: p ? p.name : r.projectName, alias: r.alias };
    if (!r.alias || (!r.projectId && !r.projectName)) return { ...base, status: 'invalid', currentAlias: '' };
    if (!p) return { ...base, status: 'missing', currentAlias: '' };
    const key = base.projectId;
    if (seen.has(key)) return { ...base, status: 'duplicate', currentAlias: '' };
    seen.add(key);
    const cur = findEntry(store, c, key)?.alias || '';
    const status = !cur ? 'new' : cur === r.alias ? 'same' : 'conflict';
    return { ...base, currentAlias: cur, status };
  });
  const counts = {};
  for (const r of out) counts[r.status] = (counts[r.status] || 0) + 1;
  return { otherCollection, collection, rows: out, counts };
}

/**
 * 套用匯入。conflict：'keep' 保留現有別名（預設）| 'replace' 使用匯入的別名；
 * exclude：使用者在預覽中取消勾選的專案 ID。只匯入目前 Collection 找得到的專案。
 */
export function applyImport(store, coll, projects, data, { conflict = 'keep', exclude = [] } = {}) {
  const preview = previewImport(store, coll, projects, data);
  const skip = new Set((exclude || []).map(cleanId));
  const changes = [];
  let added = 0;
  let replaced = 0;
  let skipped = 0;
  for (const r of preview.rows) {
    if (skip.has(r.projectId)) { skipped++; continue; }
    if (r.status === 'new') { changes.push(r); added++; }
    else if (r.status === 'conflict' && conflict === 'replace') { changes.push(r); replaced++; }
    else skipped++;
  }
  const res = setAliases(store, coll, projects, changes);
  return { store: res.store, added, replaced, skipped };
}

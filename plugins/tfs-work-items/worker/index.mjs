import { tfsRequestWindows } from './windows-auth.mjs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import { resolveTargetWorkspace, describeWorkspace, linkedRepoIdsFromRelations } from './workspace-target.mjs';
import { sendTextToTerminal, findWorkspaceOfTerminal, focusTerminal } from './terminal-input.mjs';
import { normalizeListInput, buildWiql, classifyTypeStates, canonicalQueryKey, HIDDEN_TYPES } from './query.mjs';
import { createOrcaLinks } from './orca-links.mjs';
import * as Aliases from './project-aliases.mjs';
import { createCacheStore, defaultCacheDir, sha256 } from './cache-store.mjs';
import * as Detail from './detail.mjs';
import { createBlobStore } from './blob-store.mjs';
import { createOrcaCli } from './orca-cli.mjs';
import { createChatDispatch } from './chat-dispatch.mjs';
import { descriptionMarkdown } from './description-markdown.mjs';

// 外掛版本：與 orca-plugin.json、CHANGELOG、README 一致（test/panel-ui.test.mjs 會檢查）
export const PLUGIN_VERSION = '1.10.0';
const SECRET_PAT_KEY = 'tfs_pat';
const PREFS_KEY = 'panelPrefs.v2';

// ---------------------------------------------------------------------------
// 快取（第三階段）：記憶體 ＋ 持久化檔案快取，採 Stale-While-Revalidate。
//   - 每筆資料記錄取得時間；在「新鮮期」內直接使用，超過就先回傳舊資料、背景向 TFS 更新（SWR），
//     超過有效期限（設定，預設 7 天）的資料會被刪除，不再使用。
//   - 依 TFS 網址、Collection ID、登入身分隔離（命名空間 ns，見 resolveNs）；認證資訊不寫入快取。
// ---------------------------------------------------------------------------
let store = null;                     // createCacheStore()；activate 時建立
let blobs = createBlobStore();        // 圖片與附件的短期暫存（只在記憶體）
const blobJobs = new Map();           // 下載工作（進度查詢用）
const mem = new Map();                // `${scope}|${kind}|${key}` -> { value, at }（記憶體層，LRU）
const MEM_MAX = 4000;
const inflight = new Map();           // 同一份資料同時只向 TFS 要一次
let notifyMeta = () => {};            // 背景更新完成時通知面板（activate 時設定）

const FRESH = {
  projects: 30 * 60 * 1000,
  types: 12 * 60 * 60 * 1000,         // 工項類型與狀態定義很少變動
  states: 12 * 60 * 60 * 1000,
  paths: 60 * 60 * 1000,
  tags: 60 * 60 * 1000,
  people: 30 * 60 * 1000,
  me: 24 * 60 * 60 * 1000
};

function memSet(k, value, at = Date.now()) {
  mem.delete(k);
  mem.set(k, { value, at });
  while (mem.size > MEM_MAX) mem.delete(mem.keys().next().value);
}

// 記憶體快取的範圍：認證指紋（同一組認證＝同一個身分；身分確認前後都相同）。磁碟快取另以命名空間隔離
// v1.8.1：Windows 模式依實際通道（Windows／PAT）分開，避免 PAT 備援的回應混入 Windows 身分的記憶體快取
const scopeOf = (cfg) => `cred:${cfg.scopeKey || cfg.credKey || `${cfg.tfsUrl}|${cfg.authMode}`}`;

function once(key, fn) {
  const hit = inflight.get(key);
  if (hit) return hit;
  const p = Promise.resolve().then(fn).finally(() => { if (inflight.get(key) === p) inflight.delete(key); });
  inflight.set(key, p);
  return p;
}

// 簡單的並行數量限制：避免一次對 TFS 發出大量請求
function createLimiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}
const metaLimit = createLimiter(4);   // 篩選選項等中繼資料的並行上限
const bgLimit = createLimiter(2);     // 背景預先載入的並行上限（更保守）

/** 只看快取（記憶體→檔案），不呼叫 TFS；回傳 { value, at } 或 null */
async function metaPeek(cfg, kind, key) {
  const k = `${scopeOf(cfg)}|${kind}|${key}`;
  let hit = mem.get(k);
  if (!hit && cfg.ns && store) {
    const d = await store.get(cfg.ns, kind, key).catch(() => null);
    if (d) { hit = { value: d.data, at: d.savedAt }; memSet(k, d.data, d.savedAt); }
  }
  return hit || null;
}

/**
 * SWR 取得中繼資料：
 *   新鮮 → 直接回傳；過期但仍在有效期限內 → 回傳舊資料並在背景更新；沒有 → 向 TFS 取得。
 *   向 TFS 取得失敗時，若有舊資料就沿用（認證失敗除外）。
 */
async function meta(cfg, kind, key, load, { fresh = FRESH[kind] ?? 600000, swr = true, force = false, limit = metaLimit } = {}) {
  const k = `${scopeOf(cfg)}|${kind}|${key}`;
  const hit = force ? null : await metaPeek(cfg, kind, key);
  const run = () => once(`${k}|load`, () => limit(async () => {
    const value = await load();
    const at = Date.now();
    memSet(`${scopeOf(cfg)}|${kind}|${key}`, value, at); // 載入期間可能切換認證通道：以載入後的範圍保存
    if (store) nsForWrite(cfg).then((ns) => { if (ns) return store.set(ns, kind, key, value, { savedAt: at }); }).catch(() => {});
    return value;
  }));
  if (hit && Date.now() - hit.at < fresh) return hit.value;
  if (hit && swr) {
    run().then(() => notifyMeta(kind), () => {});
    return hit.value;
  }
  try {
    return await run();
  } catch (e) {
    if (hit && !isAuthFailure(e)) return hit.value;
    throw e;
  }
}

// 寫入快取用的命名空間：身分確認中時等確認完成（確認失敗就不寫）
async function nsForWrite(cfg) {
  if (cfg.ns) return cfg.ns;
  return cfg.nsReady ? cfg.nsReady : '';
}

function clearMetaCache() {
  mem.clear();
  inflight.clear();
}

const isAuthFailure = (e) => Boolean(e && (e.authFailed || /驗證失敗 \(HTTP (401|203)\)/.test(e.message || '')));

// 依「專案 + 工項類型」取得該類型 workflow 的狀態清單與分類（category）
// category：Proposed / InProgress / Resolved / Completed / Removed（TFS 2018u2+）；舊版沒有則為 null
// 狀態資料依 Collection（命名空間）、專案 ID、類型區分：不同專案的同名類型可能有不同的狀態定義。
async function fetchTypeStateMeta(cfg, project, wiType) {
  const proj = String(project || cfg.project || '').trim();
  const type = String(wiType || '').trim();
  if (!proj || !type) return [];

  // 工項類型清單（workitemtypes）若已帶有狀態，就不必再逐一呼叫 states 端點
  const typeMeta = await metaPeek(cfg, 'types', projectKey(proj));
  const embedded = typeMeta?.value?.states?.[type];
  if (Array.isArray(embedded) && embedded.length) return embedded;

  return meta(cfg, 'states', `${projectKey(proj)}|${type}`, async () => {
    const base = `${encodeURIComponent(proj)}/_apis/wit/workitemtypes/${encodeURIComponent(type)}`;
    const states = [];
    const add = (raw, category = null) => {
      const name = String(raw || '').trim();
      if (name && !states.some((s) => s.name === name)) states.push({ name, category: category || null });
    };
    // 1) 專用 states 端點（TFS 2018+ / Azure DevOps）
    try {
      const res = await tfsRequest(cfg, `${base}/states?api-version=5.0-preview.1`);
      for (const st of res?.value || []) add(st.name, st.category);
    } catch (e) {
      if (isAuthFailure(e)) throw e;
      // 忽略，改用型別定義 fallback
    }
    // 2) Fallback：讀取工項類型定義，使用 states 或 transitions 的 key
    if (states.length === 0) {
      const def = await tfsRequest(cfg, `${base}?api-version=${encodeURIComponent(cfg.apiVersion)}`);
      if (Array.isArray(def?.states)) {
        for (const st of def.states) add(typeof st === 'string' ? st : st?.name, typeof st === 'object' ? st?.category : null);
      }
      if (states.length === 0 && def?.transitions && typeof def.transitions === 'object') {
        for (const [from, targets] of Object.entries(def.transitions)) {
          add(from);
          for (const t of Array.isArray(targets) ? targets : []) add(t?.to);
        }
      }
    }
    return states;
  }, { limit: (fn) => fn() });
}

async function fetchWorkItemTypeStates(cfg, project, wiType) {
  return (await fetchTypeStateMeta(cfg, project, wiType)).map((s) => s.name);
}

// ---- 工項類型、狀態、人員、路徑、標籤：一律向 TFS 動態取得，不寫死清單 ----
// 第三階段：不再用「最多 N 個專案」的硬上限截斷，改為「每次最多同步載入 N 個尚未快取的專案」，
// 其餘在背景以低並行數繼續載入，完成後通知面板；已快取的專案不受限制。
const TYPE_SYNC_BUDGET = 24;    // 一次查詢最多同步讀取幾個「尚未快取」專案的工項類型
const STATE_SYNC_BUDGET = 48;   // 一次查詢最多同步發出幾個 states 請求
const PATH_SYNC_BUDGET = 12;    // Iteration／Area／標籤選項：一次同步讀取的專案數

// 專案的快取鍵：優先用專案 ID（同一 Collection 中改名不影響），沒有目錄資料時用名稱
let catalogIds = new Map();      // 專案名稱（小寫）-> id
const projectKey = (name) => catalogIds.get(String(name || '').toLowerCase()) || `name:${String(name || '').toLowerCase()}`;

// TFS 回傳的類型顏色可能是 RRGGBB 或 AARRGGBB（實測地端 TFS 為 FFCC293D）
const hexColor = (c) => {
  const v = String(c || '').trim().replace(/^#/, '');
  if (/^[0-9a-f]{8}$/i.test(v)) return `#${v.slice(2)}`;
  return /^[0-9a-f]{6}$/i.test(v) ? `#${v}` : '';
};

/**
 * 專案的工項類型：workitemtypes（名稱、顏色、是否停用）＋ workitemtypecategories 的 Microsoft.HiddenCategory。
 * 類別端點取不到時，以常見的隱藏類型名稱判斷。
 * 較新的伺服器在 workitemtypes 回應中就帶有各類型的狀態與分類（states），一併保存，省去逐一呼叫 states 端點。
 */
async function fetchProjectTypeMeta(cfg, project, opts = {}) {
  return meta(cfg, 'types', projectKey(project), async () => {
    const api = encodeURIComponent(cfg.apiVersion);
    const res = await tfsRequest(cfg, `${encodeURIComponent(project)}/_apis/wit/workitemtypes?api-version=${api}`);
    const raw = (res?.value || []).filter((t) => !t.isDisabled && String(t.name || '').trim());
    const all = raw.map((t) => ({ name: String(t.name).trim(), color: hexColor(t.color) }));
    const states = {};
    for (const t of raw) {
      if (!Array.isArray(t.states) || !t.states.length) continue;
      const list = t.states
        .map((st) => ({ name: String(st?.name || '').trim(), category: st?.category || null }))
        .filter((st) => st.name);
      if (list.length) states[String(t.name).trim()] = list;
    }
    let hidden = null;
    try {
      const cats = await tfsRequest(cfg, `${encodeURIComponent(project)}/_apis/wit/workitemtypecategories?api-version=${api}`);
      const h = (cats?.value || []).find((c) => c.referenceName === 'Microsoft.HiddenCategory');
      if (h) hidden = new Set((h.workItemTypes || []).map((t) => String(t.name || '').trim()));
    } catch (e) {
      if (isAuthFailure(e)) throw e;
      // 舊版或權限不足：改用名稱判斷
    }
    const isHidden = (n) => (hidden ? hidden.has(n) : HIDDEN_TYPES.has(n));
    return { types: all.filter((t) => !isHidden(t.name)), hidden: all.filter((t) => isHidden(t.name)).map((t) => t.name), states };
  }, opts);
}

/**
 * 要讀取中繼資料的專案：查詢指定的專案；全部專案時用專案目錄。
 * priority：面板目前最需要的專案（例如收藏、最近使用、預設專案）排在前面，優先載入。
 */
function metaProjects(cfg, projects, catalog, priority = []) {
  const names = [];
  const seen = new Set();
  const add = (n) => { const k = String(n || '').toLowerCase(); if (n && !seen.has(k)) { seen.add(k); names.push(n); } };
  if (projects && projects.length) projects.forEach(add);
  else {
    const inCatalog = new Set((catalog || []).map((p) => p.name.toLowerCase()));
    for (const n of priority || []) if (inCatalog.has(String(n).toLowerCase())) add((catalog || []).find((p) => p.name.toLowerCase() === String(n).toLowerCase()).name);
    if (cfg.project && inCatalog.has(cfg.project.toLowerCase())) add(cfg.project);
    for (const p of catalog || []) add(p.name);
  }
  return { list: names, total: names.length };
}

// 背景預先載入（低並行），完成後通知面板重新取得篩選選項
const warming = new Set();
function warmProjects(cfg, kind, names, loader) {
  const todo = names.filter((n) => !warming.has(`${scopeOf(cfg)}|${kind}|${n}`));
  if (!todo.length) return;
  todo.forEach((n) => warming.add(`${scopeOf(cfg)}|${kind}|${n}`));
  Promise.allSettled(todo.map((n) => bgLimit(() => loader(n)).finally(() => warming.delete(`${scopeOf(cfg)}|${kind}|${n}`))))
    .then(() => notifyMeta(kind));
}

async function mapSettled(items, limit, fn) {
  const errors = [];
  await mapLimit(items, limit, async (x) => {
    try { await fn(x); } catch (e) { errors.push({ item: x, error: e }); }
  });
  const auth = errors.find((e) => isAuthFailure(e.error));
  if (auth) throw auth.error;
  return errors;
}

/**
 * 多個專案的工項類型合併去重：{ types: [{ name, color, projects }], hidden: string[], byProject: Map, pending: string[] }
 * 已快取的專案不限數量；尚未快取的專案每次最多同步讀取 budget 個，其餘背景載入（pending）。
 */
async function collectTypes(cfg, projectNames, { budget = TYPE_SYNC_BUDGET, background = true } = {}) {
  const byProject = new Map();
  const cachedNames = new Set();
  await Promise.all(projectNames.map(async (p) => { if (await metaPeek(cfg, 'types', projectKey(p))) cachedNames.add(p); }));
  const missing = projectNames.filter((p) => !cachedNames.has(p));
  const now = [...projectNames.filter((p) => cachedNames.has(p)), ...missing.slice(0, budget)];
  const pending = missing.slice(budget);
  const failed = await mapSettled(now, 4, async (p) => { byProject.set(p, await fetchProjectTypeMeta(cfg, p)); });
  const errors = failed.map((f) => ({ project: f.item, message: f.error.message }));
  if (pending.length && background) warmProjects(cfg, 'types', pending, (p) => fetchProjectTypeMeta(cfg, p, { limit: (fn) => fn() }));
  const types = new Map();
  const hidden = new Set(HIDDEN_TYPES);
  for (const p of projectNames) {
    const m = byProject.get(p);
    if (!m) continue;
    for (const t of m.types) {
      const prev = types.get(t.name);
      if (prev) { prev.projects++; if (!prev.color) prev.color = t.color; } else types.set(t.name, { ...t, projects: 1 });
    }
    m.hidden.forEach((n) => hidden.add(n));
  }
  // 名稱在某專案是一般類型、在另一專案是隱藏類型時，以一般類型為準（可以查詢）
  for (const n of types.keys()) hidden.delete(n);
  return { types: [...types.values()], hidden: [...hidden], byProject, errors, pending };
}

/**
 * 依「專案 × 工項類型」整理狀態分類（第三階段：不再跨專案合併同名類型）：
 *   table: Map<專案, Map<類型, { closed, open }>>（給 WIQL）
 *   states: [{ name, category, closed, open, types, projects }]（給篩選選單，名稱去重；
 *           closed／open 分別表示在任一專案是否為結案／未結案狀態）
 *   pending: 尚未取得狀態資料的「專案|類型」數量（背景載入中）
 */
async function collectStateTable(cfg, wantedTypes, byProject, projectNames, { budget = STATE_SYNC_BUDGET, background = true } = {}) {
  const pairs = [];
  for (const p of projectNames) {
    const m = byProject.get(p);
    if (!m) continue;
    const visible = m.types.map((t) => t.name);
    const list = wantedTypes.length ? wantedTypes.filter((t) => visible.includes(t)) : visible;
    for (const t of list) pairs.push([p, t]);
  }
  // 已有資料（類型清單內含或已快取）的直接用；其餘依預算同步讀取
  const ready = [];
  const need = [];
  for (const [p, t] of pairs) {
    const embedded = byProject.get(p)?.states?.[t];
    if (Array.isArray(embedded) && embedded.length) { ready.push([p, t, embedded]); continue; }
    const hit = await metaPeek(cfg, 'states', `${projectKey(p)}|${t}`);
    if (hit && Array.isArray(hit.value) && hit.value.length) {
      ready.push([p, t, hit.value]);
      if (Date.now() - hit.at >= FRESH.states) fetchTypeStateMeta(cfg, p, t).catch(() => {}); // 背景更新
    } else need.push([p, t]);
  }
  const now = need.slice(0, budget);
  const later = need.slice(budget);
  const failed = await mapSettled(now, 4, async ([p, t]) => {
    const st = await fetchTypeStateMeta(cfg, p, t);
    if (st.length) ready.push([p, t, st]);
  });
  if (later.length && background) {
    warmProjects(cfg, 'states', later.map(([p, t]) => `${p}\u0000${t}`), (k) => { const [p, t] = k.split('\u0000'); return fetchTypeStateMeta(cfg, p, t); });
  }
  const table = new Map();
  const states = new Map();
  for (const [p, t, meta] of ready) {
    if (!table.has(p)) table.set(p, new Map());
    const info = { closed: [], open: [] };
    for (const st of classifyTypeStates(meta)) {
      (st.closed ? info.closed : info.open).push(st.name);
      const prev = states.get(st.name);
      if (!prev) states.set(st.name, { name: st.name, category: st.category, closed: st.closed, open: !st.closed, types: [t], projects: [p] });
      else {
        if (st.closed) prev.closed = true; else prev.open = true;
        if (!prev.types.includes(t)) prev.types.push(t);
        if (!prev.projects.includes(p)) prev.projects.push(p);
      }
    }
    table.get(p).set(t, info);
  }
  const ORDER = { Proposed: 0, InProgress: 1, Resolved: 2, Completed: 3, Removed: 4 };
  const list = [...states.values()].sort((a, b) => (ORDER[a.category] ?? 1.5) - (ORDER[b.category] ?? 1.5));
  return { table, states: list, pending: later.length, errors: failed.map((f) => ({ project: f.item[0], type: f.item[1], message: f.error.message })) };
}

// ---- 人員搜尋：依姓名、帳號、Email 向 TFS 查詢，不一次載入全部人員 ----
const PEOPLE_MAX = 20;
const prop = (o, k) => {
  const v = o?.properties?.[k];
  return String((v && typeof v === 'object' ? v.$value : v) ?? '').trim();
};

// Identity Picker（TFS 2017+ 網頁的人員輸入框使用的端點，前綴比對姓名、帳號、Email）
async function identityPickerSearch(cfg, text) {
  const res = await tfsRequest(cfg, '_apis/IdentityPicker/Identities?api-version=5.0-preview.1', {
    method: 'POST',
    body: {
      query: text,
      identityTypes: ['user'],
      operationScopes: ['ims', 'source'],
      options: { MinResults: 5, MaxResults: PEOPLE_MAX },
      properties: ['DisplayName', 'Mail', 'SamAccountName', 'ScopeName', 'SignInAddress', 'Active']
    }
  });
  const out = [];
  for (const r of res?.results || []) {
    for (const i of r.identities || []) {
      if (i.entityType && i.entityType !== 'User') continue;
      if (i.active === false) continue;
      const sam = String(i.samAccountName || '').trim();
      const scope = String(i.scopeName || '').trim();
      const account = sam && scope && !sam.includes('\\') ? `${scope}\\${sam}` : sam || String(i.signInAddress || i.mail || '').trim();
      const name = String(i.displayName || account).trim();
      if (!name) continue;
      out.push({ name, account, id: String(i.localId || i.originId || '').trim(), mail: String(i.mail || '').trim() });
    }
  }
  return out;
}

// Identities（PR 外掛已驗證的身分端點）：searchFilter=General 比對顯示名稱、帳號或 Email（AD 的模糊名稱解析）
async function identitiesSearch(cfg, text) {
  const res = await tfsRequest(
    cfg,
    `_apis/identities?searchFilter=General&filterValue=${encodeURIComponent(text)}&queryMembership=None&api-version=5.0`
  );
  const out = [];
  for (const i of res?.value || []) {
    if (i.isContainer || i.isActive === false) continue;
    const acc = prop(i, 'Account');
    const dom = prop(i, 'Domain');
    const account = acc && dom && !acc.includes('\\') && !acc.includes('@') ? `${dom}\\${acc}` : acc;
    const name = String(i.providerDisplayName || i.customDisplayName || account).trim();
    if (!name) continue;
    out.push({ name, account, id: String(i.id || '').trim(), mail: prop(i, 'Mail') });
  }
  return out;
}

// Identity Picker 的 scopeName 可能是 DNS 網域，與 WIQL 使用的「網域\帳號」不同：以身分 id 向 identities 端點確認帳號
async function resolveAccounts(cfg, people) {
  const ids = [...new Set(people.map((p) => p.id).filter((id) => /^[\w-]{1,64}$/.test(id)))];
  if (!ids.length) return people;
  const accounts = new Map();
  try {
    const res = await tfsRequest(cfg, `_apis/identities?identityIds=${ids.map(encodeURIComponent).join(',')}&queryMembership=None&api-version=5.0`);
    for (const i of res?.value || []) {
      const acc = prop(i, 'Account');
      const dom = prop(i, 'Domain');
      if (acc) accounts.set(String(i.id), acc && dom && !acc.includes('\\') && !acc.includes('@') ? `${dom}\\${acc}` : acc);
    }
  } catch {
    // 確認不到時沿用 Identity Picker 的帳號
  }
  return people.map((p) => (accounts.has(p.id) ? { ...p, account: accounts.get(p.id) } : p));
}

async function searchPeople(cfg, rawText) {
  const text = String(rawText || '').trim().slice(0, 100);
  if (text.length < 2) return { people: [], source: 'none', text };
  return meta(cfg, 'people', text.toLowerCase(), async () => {
    const errors = [];
    let people = [];
    let source = '';
    // 1) identities（General：比對顯示名稱、帳號、Email；回傳 WIQL 可用的「網域\帳號」）
    try {
      people = await identitiesSearch(cfg, text);
      source = 'identities';
    } catch (e) {
      errors.push(e.message);
    }
    // 2) 找不到或端點不可用時，改用 Identity Picker（網頁人員輸入框使用的前綴搜尋）
    if (!people.length) {
      try {
        const r = await identityPickerSearch(cfg, text);
        if (r.length || !source) { people = await resolveAccounts(cfg, r); source = 'identityPicker'; }
      } catch (e) {
        errors.push(e.message);
      }
    }
    if (!source) throw makeError(`無法搜尋 TFS 人員：${errors[0] || '伺服器不支援人員搜尋'}`, 'unsupported');
    const seen = new Set();
    people = people.filter((p) => {
      const k = (p.account || p.id || p.name).toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    return { people: people.slice(0, PEOPLE_MAX), source, text };
  }, { swr: false });
}

// 目前登入者。connectionData 在 TFS 上只有預覽版 API，帶 api-version=5.0 會被拒絕（HTTP 400）；
// 與 PR 外掛相同，不帶 api-version 呼叫
function fetchConnectionData(cfg) {
  return tfsRequest(cfg, '_apis/connectionData?connectOptions=1&lastChangeId=-1&lastChangeId64=-1');
}

// ---- Iteration／Area 路徑（classificationnodes）----
async function fetchPaths(cfg, project, kind, opts = {}) {
  const group = kind === 'areas' ? 'Areas' : 'Iterations';
  return meta(cfg, 'paths', `${projectKey(project)}|${group}`, async () => {
    const res = await tfsRequest(
      cfg,
      `${encodeURIComponent(project)}/_apis/wit/classificationnodes/${group}?$depth=10&api-version=${encodeURIComponent(cfg.apiVersion)}`
    );
    const out = [];
    const walk = (node, prefix, depth) => {
      if (!node || !node.name) return;
      const path = prefix ? `${prefix}\\${node.name}` : String(node.name);
      out.push({
        path,
        name: String(node.name),
        depth,
        start: node.attributes?.startDate || '',
        finish: node.attributes?.finishDate || ''
      });
      for (const c of node.children || []) walk(c, path, depth + 1);
    };
    walk(res, '', 0);
    return out;
  }, opts);
}

// ---- 標籤：wit/tags（Azure DevOps Server 2019+）；舊版改用 tagging 端點 ----
async function fetchTags(cfg, project, projectId, opts = {}) {
  return meta(cfg, 'tags', projectKey(project), async () => {
    try {
      const res = await tfsRequest(cfg, `${encodeURIComponent(project)}/_apis/wit/tags?api-version=5.0-preview.1`);
      return { source: 'wit', tags: (res?.value || []).map((t) => String(t.name || '').trim()).filter(Boolean) };
    } catch (e) {
      if (!projectId || !/HTTP (400|404)/.test(e.message || '')) throw e;
    }
    const res = await tfsRequest(cfg, `_apis/tagging/scopes/${encodeURIComponent(projectId)}/tags?api-version=1.0`);
    return { source: 'tagging', tags: (res?.value || []).filter((t) => t.active !== false).map((t) => String(t.name || '').trim()).filter(Boolean) };
  }, opts);
}

// 往上追溯父項，直到「需求」層（或沒有父項 / 達到上限）為止
const REQUIREMENT_TYPES = new Set(['Requirement', '需求']);
const MAX_ANCESTOR_DEPTH = 8;
const PARENT_FIELDS = [
  'System.Id',
  'System.TeamProject',
  'System.Title',
  'System.WorkItemType',
  'System.State',
  'System.Parent'
].join(',');

async function fetchWorkItemAncestors(cfg, id) {
  const ancestors = [];
  const seen = new Set([Number(id)]);

  const fetchOne = async (wid) => {
    const res = await tfsRequest(
      cfg,
      `_apis/wit/workitems/${encodeURIComponent(wid)}?fields=${encodeURIComponent(PARENT_FIELDS)}&api-version=${encodeURIComponent(cfg.apiVersion)}`
    );
    return res || null;
  };

  let current = await fetchOne(id);
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth++) {
    const parentId = Number(current?.fields?.['System.Parent']);
    if (!parentId || seen.has(parentId)) break;
    seen.add(parentId);

    const parent = await fetchOne(parentId);
    if (!parent) break;
    const f = parent.fields || {};
    const projectName = String(f['System.TeamProject'] || '').trim();
    const type = String(f['System.WorkItemType'] || '');
    ancestors.push({
      id: parent.id,
      type,
      title: f['System.Title'] || '',
      state: f['System.State'] || '',
      webUrl: parent._links?.html?.href || buildWorkItemWebUrl(cfg, projectName, parent.id),
      isRequirement: REQUIREMENT_TYPES.has(type)
    });
    if (REQUIREMENT_TYPES.has(type)) break;
    current = parent;
  }
  return ancestors; // 由最近的父項到最上層
}

let cachedProjects = []; // [{ id, name, description, label }]（最後一次取得的專案目錄，供錯誤時沿用）
let cachedProjectMap = new Map(); // name -> { id, name, description, label }

function normalizeBaseUrl(rawUrl) {
  return String(rawUrl || '').trim().replace(/\/+$/, '');
}

function makeError(message, code = 'action_failed') {
  const err = new Error(message);
  err.code = code;
  return err;
}

async function loadConfig(orca) {
  const all = await orca.settings.get();
  const pat = await orca.secrets.get(SECRET_PAT_KEY);
  return {
    tfsUrl: normalizeBaseUrl(all.tfsUrl || ''),
    project: String(all.project || '').trim(),
    apiVersion: String(all.apiVersion || '5.0').trim(),
    allowInsecureTls: Boolean(all.allowInsecureTls),
    defaultAgent: String(all.defaultAgent || 'claude').trim() || 'claude',
    authMode: normalizeAuthMode(all.authMode),
    maxLoadedItems: normalizeMaxLoaded(all.maxLoadedItems),
    ...normalizePerfSettings(all),
    pat: pat || ''
  };
}

// ---- 第三階段：效能與快取設定（都有預設值，舊版設定不需要調整即可使用） ----
export const PERF_DEFAULTS = { cacheEnabled: true, cacheTtlDays: 7, cacheMaxMB: 200, backgroundRefresh: true, autoRefreshMinutes: 0, pageSize: 200 };
const clampInt = (v, min, max, def) => {
  const n = Math.trunc(Number(v));
  if (v === '' || v === null || v === undefined || !Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
};
function normalizePerfSettings(all = {}) {
  return {
    cacheEnabled: all.cacheEnabled === undefined ? PERF_DEFAULTS.cacheEnabled : all.cacheEnabled !== false,
    cacheTtlDays: clampInt(all.cacheTtlDays, 1, 90, PERF_DEFAULTS.cacheTtlDays),
    cacheMaxMB: clampInt(all.cacheMaxMB, 20, 2000, PERF_DEFAULTS.cacheMaxMB),
    backgroundRefresh: all.backgroundRefresh === undefined ? PERF_DEFAULTS.backgroundRefresh : all.backgroundRefresh !== false,
    autoRefreshMinutes: clampInt(all.autoRefreshMinutes, 0, 240, PERF_DEFAULTS.autoRefreshMinutes),
    pageSize: clampInt(all.pageSize, 50, 1000, PERF_DEFAULTS.pageSize)
  };
}

function normalizeAuthMode(mode) {
  return mode === 'windows' ? 'windows' : 'pat';
}

// Windows 整合驗證失敗後，短時間內直接走 PAT，避免每個請求都多跑一次失敗的 Windows 驗證
const WINDOWS_AUTH_RETRY_MS = 5 * 60 * 1000;
const windowsAuthFailedAt = new Map(); // tfsUrl -> timestamp

// 認證失敗（401／203）時的處理（activate 時設定）：解除目前身分與快取的對應，避免繼續顯示前一身分的資料
let onAuthFailure = () => {};
// 實際使用的認證通道（Windows／PAT）與快取範圍綁定的通道不同時的處理（activate 時設定）：
// 以實際通道重新確認身分，再決定這次請求的快取命名空間與附件暫存範圍（v1.8.1）
let onChannelSwitch = () => {};

// Windows 測試用：替換 Windows 整合驗證的傳輸（單元測試以 mock 模擬不同帳號）
let windowsTransport = tfsRequestWindows;
export function __setWindowsTransportForTests(fn) { windowsTransport = fn || tfsRequestWindows; }

// 這次請求預計使用的認證通道：PAT 模式一律 PAT；Windows 模式在最近失敗的重試間隔內直接走 PAT
function expectedChannel(config) {
  if (config.authMode !== 'windows') return 'pat';
  const failedAt = windowsAuthFailedAt.get(config.tfsUrl) || 0;
  return Boolean(config.pat) && Date.now() - failedAt < WINDOWS_AUTH_RETRY_MS ? 'pat' : 'windows';
}
// 快取範圍目前綁定的通道（尚未綁定時視為設定的主要通道）
const boundChannel = (config) => config.nsChannel || (config.authMode === 'windows' ? 'windows' : 'pat');
const channelSwitched = (config) => !config.skipRebind && Boolean(config.authUsed) && config.authUsed !== boundChannel(config);

// 依設定的認證方式送出請求；Windows 驗證失敗時，若有 PAT 就自動改用 PAT。
// 實際通道與快取範圍的通道不同時，先以實際通道確認身分並切換命名空間，才把結果（或錯誤）交給呼叫端，
// 呼叫端之後的快取讀寫、撤銷（purge）都會落在實際身分的範圍。
async function tfsRequest(config, relativePath, options = {}) {
  let res;
  try {
    res = await tfsRequestRaw(config, relativePath, options);
  } catch (err) {
    if (isAuthFailure(err)) {
      err.authFailed = true;
      try { await onAuthFailure(config); } catch { /* 不影響原本的錯誤 */ }
    } else if (channelSwitched(config)) {
      try { await onChannelSwitch(config); } catch { /* onChannelSwitch 失敗時已清除命名空間 */ }
    }
    throw err;
  }
  if (channelSwitched(config)) {
    try { await onChannelSwitch(config); } catch { /* onChannelSwitch 失敗時已清除命名空間 */ }
  }
  return res;
}

async function tfsRequestRaw(config, relativePath, options = {}) {
  // forceChannel：只用指定的通道（身分確認用），不做 Windows→PAT 備援
  if (config.authMode !== 'windows' || config.forceChannel === 'pat') {
    config.authUsed = 'pat';
    return tfsRequestPat(config, relativePath, options);
  }
  if (config.forceChannel === 'windows') {
    config.authUsed = 'windows';
    return windowsTransport(config, relativePath, options);
  }

  if (expectedChannel(config) === 'windows') {
    try {
      config.authUsed = 'windows';
      const res = await windowsTransport(config, relativePath, options);
      windowsAuthFailedAt.delete(config.tfsUrl);
      return res;
    } catch (err) {
      if (!(err.fallbackToPat && config.pat)) throw err;
      windowsAuthFailedAt.set(config.tfsUrl, Date.now());
    }
  }
  // 先記錄實際通道再送出：PAT 請求失敗（例如 403）時，呼叫端的撤銷也要落在 PAT 身分的範圍
  config.authUsed = 'pat';
  return tfsRequestPat(config, relativePath, options);
}

function tfsRequestPat(config, relativePath, { method = 'GET', body = null, contentType = 'application/json', responseType = 'json', maxBytes = 0, onProgress = null } = {}) {
  const binary = responseType === 'binary';
  return new Promise((resolve, reject) => {
    if (!config.tfsUrl) {
      reject(makeError('尚未設定 TFS Collection 網址，請先在面板設定中填寫。', 'invalid_params'));
      return;
    }
    if (!config.pat) {
      reject(makeError('尚未設定 PAT (Personal Access Token)，請先在面板設定中填入。', 'invalid_params'));
      return;
    }

    let targetUrl;
    try {
      const base = config.tfsUrl + '/';
      const rel = relativePath.replace(/^\/+/, '');
      targetUrl = new URL(rel, base);
    } catch (e) {
      reject(makeError(`TFS 網址格式不正確：${e.message}`, 'invalid_params'));
      return;
    }

    const isHttps = targetUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const authToken = Buffer.from(`:${config.pat}`, 'utf8').toString('base64');

    const payload = body !== null ? JSON.stringify(body) : null;
    // 認證標頭只送往設定的 Collection 網址（同源）；目標網址一律由 Collection 網址與相對路徑組成
    if (targetUrl.origin !== new URL(config.tfsUrl + '/').origin || targetUrl.username || targetUrl.password) {
      reject(makeError('請求必須與 Collection 網址同源。', 'invalid_params'));
      return;
    }
    const headers = {
      Authorization: `Basic ${authToken}`,
      Accept: binary ? '*/*' : 'application/json',
      'User-Agent': `Orca-TFS-WorkItems/${PLUGIN_VERSION}`
    };

    if (payload !== null) {
      headers['Content-Type'] = contentType;
      headers['Content-Length'] = Buffer.byteLength(payload, 'utf8');
    }

    const reqOptions = {
      method,
      hostname: targetUrl.hostname,
      port: targetUrl.port || (isHttps ? 443 : 80),
      path: targetUrl.pathname + targetUrl.search,
      headers,
      timeout: binary ? 60000 : 20000
    };

    if (isHttps && config.allowInsecureTls) {
      reqOptions.rejectUnauthorized = false;
    }

    const req = transport.request(reqOptions, (res) => {
      const chunks = [];
      let received = 0;
      const total = Number(res.headers['content-length']) || 0;
      const ok = res.statusCode >= 200 && res.statusCode < 300;
      const limit = binary ? (maxBytes || 64 * 1024 * 1024) : 40 * 1024 * 1024;
      if (ok && total > limit) {
        req.destroy();
        reject(makeError(binary ? '檔案超過可下載的大小上限。' : 'TFS 回應過大，請縮小查詢範圍。', 'too_large'));
        return;
      }
      res.on('data', (chunk) => {
        received += chunk.length;
        if (received > limit) {
          req.destroy();
          reject(makeError(binary ? '檔案超過可下載的大小上限。' : 'TFS 回應過大，請縮小查詢範圍。', 'too_large'));
          return;
        }
        chunks.push(chunk);
        if (binary && ok && onProgress) { try { onProgress(received, total); } catch { /* ignore */ } }
      });
      res.on('end', () => {
        if (binary && ok) {
          // 收到 HTML（例如被導向登入頁）時不當作檔案
          if (/text\/html/i.test(String(res.headers['content-type'] || ''))) {
            reject(makeError('TFS 未回傳檔案內容，可能收到登入頁；請確認驗證設定。', 'not_permitted'));
            return;
          }
          const buffer = Buffer.concat(chunks);
          resolve({ buffer, contentType: String(res.headers['content-type'] || ''), size: buffer.length });
          return;
        }
        if (res.statusCode >= 300 && res.statusCode < 400) {
          // 不跟隨重新導向：避免認證資訊送往其他伺服器
          reject(makeError(`TFS 回傳重新導向 (HTTP ${res.statusCode})：請改用最終的 Collection 網址。`, 'invalid_params'));
          return;
        }
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch {
          parsed = null;
        }

        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(parsed);
          return;
        }

        const serverMsg =
          parsed?.message ||
          parsed?.value?.Message ||
          (raw && raw.length < 300 ? raw : '');

        if (res.statusCode === 401 || res.statusCode === 203) {
          reject(Object.assign(makeError(`TFS 驗證失敗 (HTTP ${res.statusCode})：請確認 PAT 是否正確、未過期，且具備 Work Items (Read & Write) 權限。`, 'not_permitted'), { authFailed: true }));
          return;
        }
        if (res.statusCode === 403) {
          reject(makeError(`TFS 權限不足 (HTTP 403)：${serverMsg || '請確認 PAT 權限範圍。'}`, 'not_permitted'));
          return;
        }
        if (res.statusCode === 404) {
          reject(makeError(`找不到 TFS 資源 (HTTP 404)：請檢查 Collection 網址與專案名稱是否正確。${serverMsg ? `(${serverMsg})` : ''}`, 'invalid_params'));
          return;
        }
        reject(makeError(`TFS API 錯誤 (HTTP ${res.statusCode})：${serverMsg || res.statusMessage || '未知錯誤'}`));
      });
    });

    req.on('timeout', () => {
      req.destroy();
      reject(makeError('連線 TFS 伺服器逾時，請檢查網路或內網 VPN 連線。', 'timeout'));
    });

    req.on('error', (err) => {
      if (err.code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || err.code === 'UNABLE_TO_VERIFY_LEAF_CERT' || err.code === 'SELF_SIGNED_CERT_IN_CHAIN' || /certificate/i.test(err.message)) {
        reject(makeError(`SSL 憑證驗證失敗 (${err.code || err.message})：若為公司內網自簽憑證，請在設定勾選「允許內網自簽 HTTPS 憑證」。`));
        return;
      }
      reject(makeError(`無法連線至 TFS：${err.message}`));
    });

    if (payload !== null) {
      req.write(payload, 'utf8');
    }
    req.end();
  });
}

function truncateText(text, maxChars = 20) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const chars = Array.from(clean);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : clean;
}

// 專案目錄：分頁讀取（每頁 500 筆，不再只取前 500 個專案），並快取（SWR）
async function fetchProjectsCatalog(cfg, forceRefresh = false) {
  const list = await meta(cfg, 'projects', 'catalog', async () => {
    const out = [];
    const PAGE = 500;
    for (let skip = 0; skip < 20000; skip += PAGE) {
      const data = await tfsRequest(cfg, `_apis/projects?$top=${PAGE}&$skip=${skip}&api-version=${encodeURIComponent(cfg.apiVersion)}`);
      const rows = data?.value || [];
      for (const p of rows) {
        const name = String(p.name || '').trim();
        const desc = String(p.description || '').replace(/\s+/g, ' ').trim();
        // Prefer description (truncated to 20 chars) as primary display label instead of cryptic code like pj2014
        if (name && !out.some((x) => x.name === name)) out.push({ id: p.id, name, description: desc, label: truncateText(desc, 20) || name });
      }
      if (rows.length < PAGE) break;
    }
    out.sort((a, b) => a.label.localeCompare(b.label, 'zh-Hant'));
    return out;
  }, { force: forceRefresh });
  cachedProjects = list;
  cachedProjectMap = new Map(list.map((p) => [p.name, p]));
  catalogIds = new Map(list.filter((p) => p.id).map((p) => [p.name.toLowerCase(), `id:${String(p.id).toLowerCase()}`]));
  return { projects: cachedProjects, projectMap: cachedProjectMap };
}

function formatAssignedTo(raw) {
  if (!raw) return '';
  if (typeof raw === 'string') return raw.replace(/\s*<[^<>]+>\s*$/, '') || raw;
  return raw.displayName || raw.uniqueName || '';
}

function identityAccount(raw) {
  if (raw && typeof raw === 'object') return String(raw.uniqueName || '');
  const m = /<([^<>]+)>\s*$/.exec(String(raw || '')); // 舊版 API 回傳「名稱 <網域\帳號>」字串
  return m ? m[1].trim() : '';
}

function buildWorkItemWebUrl(config, projectName, id) {
  if (!config.tfsUrl) return '';
  if (projectName) {
    return `${config.tfsUrl}/${encodeURIComponent(projectName)}/_workitems/edit/${id}`;
  }
  return `${config.tfsUrl}/_workitems/edit/${id}`;
}

function normalizeWorkItem(config, item, projectMap) {
  const f = item.fields || {};
  const projectName = String(f['System.TeamProject'] || '').trim();
  const projInfo = projectMap.get(projectName);
  const projectLabel = projInfo?.label || projectName || '未分類專案';

  return {
    id: item.id,
    rev: item.rev,
    projectName,
    projectLabel,
    type: f['System.WorkItemType'] || 'Task',
    title: f['System.Title'] || '',
    state: f['System.State'] || '',
    assignedTo: formatAssignedTo(f['System.AssignedTo']),
    assignedToId: identityAccount(f['System.AssignedTo']),
    createdBy: formatAssignedTo(f['System.CreatedBy']),
    createdById: identityAccount(f['System.CreatedBy']),
    tags: String(f['System.Tags'] || '').split(';').map((t) => t.trim()).filter(Boolean),
    priority: f['Microsoft.VSTS.Common.Priority'] ?? null,
    areaPath: f['System.AreaPath'] || '',
    iterationPath: f['System.IterationPath'] || '',
    description: f['System.Description'] || '',
    reproSteps: f['Microsoft.VSTS.TCM.ReproSteps'] || '',
    createdDate: f['System.CreatedDate'] || '',
    changedDate: f['System.ChangedDate'] || '',
    webUrl: item._links?.html?.href || buildWorkItemWebUrl(config, projectName, item.id)
  };
}

// HTML 實體：數字實體（TFS 會把 emoji 存成 &#128205; 這類）與常見的具名實體；單次替換，&amp;lt; 只解成 &lt;（v1.8.0 修正）
const NAMED_ENTITIES = { nbsp: ' ', lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", ensp: ' ', emsp: ' ', thinsp: ' ', ndash: '–', mdash: '—', hellip: '…', middot: '·', bull: '•', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™', times: '×', divide: '÷', deg: '°', plusmn: '±', rarr: '→', larr: '←', uarr: '↑', darr: '↓' };
function decodeEntities(text) {
  return text.replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z]{2,8});/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      // 無效碼位與控制字元（換行、Tab 除外）原樣保留，不帶進終端機輸入
      if (!(cp > 0) || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) || (cp < 0x20 && cp !== 9 && cp !== 10) || (cp >= 0x7f && cp <= 0x9f)) return m;
      return cp === 0xa0 ? ' ' : String.fromCodePoint(cp);
    }
    const v = NAMED_ENTITIES[e.toLowerCase()];
    return v === undefined ? m : v;
  });
}

export function stripHtml(html) {
  if (!html) return '';
  const text = decodeEntities(String(html)
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ''));
  // HTML 原始碼的縮排與空白行不是內容：每行去掉前後空白，連續空行只留一行
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t ]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const WORK_ITEM_FIELDS = [
  'System.Id',
  'System.TeamProject',
  'System.Title',
  'System.WorkItemType',
  'System.State',
  'System.AssignedTo',
  'System.IterationPath',
  'System.AreaPath',
  'System.CreatedDate',
  'System.ChangedDate',
  'Microsoft.VSTS.Common.Priority',
  'System.CreatedBy',
  'System.Tags',
  'System.Description',
  'Microsoft.VSTS.TCM.ReproSteps'
].join(',');

// 工項查詢的數量上限：
// - WIQL 只回傳 id，單一查詢最多 20000 筆（TFS / Azure DevOps 的限制），所以總數（total）是準確的
// - 批次取得工項明細一次最多 200 筆，超過會被伺服器拒絕，所以要分批
// - 面板最多載入「設定的筆數」明細（最近更新的優先），避免一次拉太多資料；超過時會標示被截斷
//   筆數可在設定調整（maxLoadedItems），預設 1000，限制在 50–5000
const WIQL_MAX_IDS = 20000;
const WORK_ITEMS_BATCH = 200;
const MAX_LOADED_DEFAULT = 1000;
const MAX_LOADED_MIN = 50;
const MAX_LOADED_MAX = 5000;
const DETAIL_CONCURRENCY = 3;

// 設定值轉成合法的載入上限：不是數字就用預設值，超出範圍就夾回 50–5000
function normalizeMaxLoaded(value) {
  const n = Math.trunc(Number(value));
  if (value === '' || value === null || value === undefined || !Number.isFinite(n)) return MAX_LOADED_DEFAULT;
  return Math.min(MAX_LOADED_MAX, Math.max(MAX_LOADED_MIN, n));
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i], i);
      }
    })
  );
  return results;
}

// 清單只取顯示需要的欄位；說明與重現步驟（HTML，通常很大）在開啟詳情時才讀取並快取
const LIST_FIELDS = WORK_ITEM_FIELDS.split(',').filter((f) => f !== 'System.Description' && f !== 'Microsoft.VSTS.TCM.ReproSteps').join(',');
const LIST_CACHE_VERSION = 2;

const urlKey = (u) => normalizeBaseUrl(u).toLowerCase();
function windowsUser() {
  try { const u = os.userInfo(); return `${os.hostname()}\\${u.username}`.toLowerCase(); } catch { return ''; }
}

// Worker 停止時釋放圖片與附件暫存（Orca 最多等待 2 秒）
export function deactivate() {
  try { blobs.clear(); blobJobs.clear(); } catch { /* ignore */ }
}

export default function activate(orca) {
  orca.log('TFS Work Items worker activated.');

  // 面板 plugin.request 沒帶資料時 Orca 傳 null；統一轉成空物件，避免 handler 讀取 null 的屬性
  const handle = (name, fn) => orca.panels.handle(name, (input, ctx) => fn(input ?? {}, ctx));
  const post = (event, payload) => { try { orca.panels.post?.(event, payload); } catch { /* 面板未開啟 */ } };

  // 持久化快取：設定在每次讀取設定時套用（啟用、有效期限、容量）
  const orcaCli = createOrcaCli();
  store = createCacheStore({ dir: defaultCacheDir(), log: (m) => orca.log(m) });
  blobs = createBlobStore();
  blobJobs.clear();
  let metaTimer = null;
  const metaKinds = new Set();
  notifyMeta = (kind) => {
    metaKinds.add(kind);
    clearTimeout(metaTimer);
    metaTimer = setTimeout(() => { post('tfs.metaUpdated', { kinds: [...metaKinds] }); metaKinds.clear(); }, 400);
  };

  async function config() {
    const cfg = await loadConfig(orca);
    store.configure({ enabled: cfg.cacheEnabled, maxBytes: cfg.cacheMaxMB * 1024 * 1024, ttlMs: cfg.cacheTtlDays * 86400000 });
    return cfg;
  }

  // ---- 身分與快取命名空間 ----
  // 認證指紋：本機鹽 + 網址 + 認證方式 + Windows 帳號 + PAT 雜湊，再雜湊一次（不含可還原的認證資訊）
  async function credKeyOf(cfg) {
    if (!cfg.credKey) {
      cfg.credKey = await store.hash(['cred', urlKey(cfg.tfsUrl), cfg.authMode, cfg.authMode === 'windows' ? windowsUser() : '', cfg.pat ? sha256(cfg.pat) : ''].join('|'));
    }
    return cfg.credKey;
  }
  // 通道指紋：Windows 模式下 Windows 與 PAT 備援可能是不同帳號，身分確認結果與記憶體快取依實際通道分開。
  // Windows 通道（及 PAT 模式）沿用原本的認證指紋，升級後既有的對應不受影響。
  const channelKey = (cfg, base, channel) => (cfg.authMode === 'windows' && channel === 'pat' ? `${base}|pat` : base);
  const channelKeysOf = (cfg, base) => (cfg.authMode === 'windows' ? [base, `${base}|pat`] : [base]);
  const verified = new Map(); // 通道指紋 -> { ns, idKey, collectionId, userId, channel, at }
  const VERIFY_MS = 30 * 60 * 1000;
  const fresh = (v) => Boolean(v) && Date.now() - v.at < VERIFY_MS;

  // 以 connectionData 確認目前身分（使用者 ID 與 Collection ID）。
  //   channel：指定通道（'windows'／'pat'）時只用該通道確認，不備援；未指定時依一般規則（Windows 失敗改用 PAT），
  //            結果記在實際使用的通道底下。
  //   idKey：身分識別（圖片與附件暫存綁定這個值，換帳號或換 Collection 後讀不到前一身分的內容）
  //   ns：持久化快取的命名空間（停用快取時為空）
  async function verifyIdentity(cfg, channel = '') {
    const base = await credKeyOf(cfg);
    return once(`verify|${base}|${channel || 'auto'}|${cfg.cacheEnabled ? 1 : 0}`, async () => {
      // 確認用的請求不觸發通道切換處理（避免遞迴），也不改動呼叫端設定的狀態
      const probe = { ...cfg, forceChannel: channel || '', skipRebind: true, authUsed: '' };
      const conn = await fetchConnectionData(probe);
      const used = probe.authUsed || (cfg.authMode === 'windows' ? 'windows' : 'pat');
      const key = channelKey(cfg, base, used);
      const userId = String(conn?.authenticatedUser?.id || '').toLowerCase();
      const collectionId = String(conn?.instanceId || '').toLowerCase();
      if (!userId) return { ns: '', idKey: '', collectionId, userId: '', channel: used, key };
      const idKey = sha256(['id', urlKey(cfg.tfsUrl), collectionId, userId].join('|')).slice(0, 32);
      const ns = cfg.cacheEnabled ? await store.hash(['ns', urlKey(cfg.tfsUrl), collectionId, userId].join('|')) : '';
      const v = { ns, idKey, collectionId, userId, channel: used, key, at: Date.now() };
      verified.set(key, v);
      if (ns) {
        const prev = await store.getSession(key);
        if (!prev || prev.ns !== ns || prev.collectionId !== collectionId) {
          store.setSession(key, ns, { collectionId }).catch(() => {});
          if (prev && prev.ns !== ns) post('tfs.cacheReset', { reason: 'identity-changed' }); // 同一組設定登入成不同身分
        }
      }
      return v;
    });
  }

  /**
   * 目前設定對應的快取命名空間（第四階段資安補強）。
   * 一律先確認「目前登入的身分」（connectionData，同一個 Worker 30 分鐘內沿用確認結果），
   * 確認後才使用該身分的快取；不再只依上次登入的對應就讀取快取（重新啟動、換帳號、換 Server／Collection 都會重新確認）。
   *   network=false：只用這次 Worker 執行期間已確認的結果，不呼叫 TFS；沒有確認過就不讀快取。
   *   確認失敗（離線等）時不讀取任何快取；認證失敗（401）時丟出錯誤。
   */
  async function resolveNs(cfg, { network = true } = {}) {
    cfg.ns = '';
    cfg.idKey = '';
    cfg.identity = null;
    const base = await credKeyOf(cfg); // 記憶體快取也依認證指紋分開（停用磁碟快取時同樣不混用不同身分的資料）
    // 預計使用的通道（Windows 模式在重試間隔內直接走 PAT）；之後實際通道不同時由 onChannelSwitch 重新綁定
    const expected = expectedChannel(cfg);
    cfg.nsChannel = expected;
    cfg.scopeKey = channelKey(cfg, base, expected);
    if (!cfg.tfsUrl || (cfg.authMode !== 'windows' && !cfg.pat)) return '';
    let v = verified.get(cfg.scopeKey);
    if (!fresh(v) || (cfg.cacheEnabled && !v.ns && v.userId)) {
      if (!network) return '';
      try {
        v = await verifyIdentity(cfg);
      } catch (e) {
        if (isAuthFailure(e)) throw e;
        return ''; // 無法確認身分：不讀快取（查詢本身仍會照常向 TFS 送出並回報錯誤）
      }
      // 確認時實際走的通道（例如 Windows 失敗改用 PAT）決定這次的範圍
      cfg.nsChannel = v.channel || expected;
      cfg.scopeKey = channelKey(cfg, base, cfg.nsChannel);
    }
    cfg.idKey = v.idKey || '';
    cfg.identity = v;
    return (cfg.ns = cfg.cacheEnabled ? v.ns || '' : '');
  }

  // 實際認證通道與快取範圍的通道不同（Windows 驗證失敗改用 PAT，或重試間隔過後改回 Windows）：
  // 先清除這次請求的命名空間與暫存範圍，以實際通道重新確認身分，確認成功才綁定該身分的範圍；
  // 確認失敗時這次請求不讀寫持久快取，也不寫入附件暫存。
  onChannelSwitch = async (cfg) => {
    const channel = cfg.authUsed;
    cfg.ns = '';
    cfg.idKey = '';
    cfg.identity = null;
    cfg.nsChannel = channel;
    const base = await credKeyOf(cfg);
    cfg.scopeKey = channelKey(cfg, base, channel);
    if (!cfg.tfsUrl) return;
    let v = verified.get(cfg.scopeKey);
    if (!fresh(v) || (cfg.cacheEnabled && !v.ns && v.userId)) {
      try { v = await verifyIdentity(cfg, channel); } catch { return; }
    }
    if (!v || v.channel !== channel) return;
    cfg.idKey = v.idKey || '';
    cfg.identity = v;
    cfg.ns = cfg.cacheEnabled ? v.ns || '' : '';
  };

  async function ctx({ network = true } = {}) {
    const cfg = await config();
    await resolveNs(cfg, { network });
    return cfg;
  }

  // 圖片與附件需要確認過的身分（暫存綁定身分）
  async function ctxWithIdentity() {
    const cfg = await ctx();
    if (!cfg.idKey) {
      const v = await verifyIdentity(cfg);
      cfg.idKey = v.idKey || '';
      cfg.nsChannel = v.channel || cfg.nsChannel;
      cfg.scopeKey = channelKey(cfg, await credKeyOf(cfg), cfg.nsChannel);
    }
    if (!cfg.idKey) throw makeError('無法確認目前登入的 TFS 身分，暫不載入圖片與附件。', 'not_permitted');
    return cfg;
  }

  // 認證失敗：解除這組認證與快取的對應、釋放圖片與附件暫存，之後必須重新確認身分才會再讀取快取
  onAuthFailure = async (cfg) => {
    if (!cfg?.tfsUrl) return;
    const base = await credKeyOf(cfg);
    // Windows 模式兩個通道都解除（無法得知失敗的是哪一個帳號的暫存）
    const keys = channelKeysOf(cfg, base);
    const idKeys = keys.map((k) => verified.get(k)?.idKey);
    for (const key of keys) {
      verified.delete(key);
      await store.deleteSession(key);
      for (const k of [...mem.keys()]) if (k.startsWith(`cred:${key}|`)) mem.delete(k);
    }
    if (idKeys.every(Boolean)) idKeys.forEach((k) => blobs.clearNs(k)); else blobs.clear();
    blobJobs.clear();
    post('tfs.cacheReset', { reason: 'auth-failed' });
  };

  // Orca 專案自動關聯（Host 不支援時 supported() 為 false，面板會隱藏相關功能）
  const links = createOrcaLinks(orca, {
    getTfsUrl: async () => (await loadConfig(orca)).tfsUrl,
    listTfsProjects: async () => (await fetchProjectsCatalog(await ctx(), false)).projects
  });

  const publicConfig = (cfg) => ({
    tfsUrl: cfg.tfsUrl,
    project: cfg.project,
    apiVersion: cfg.apiVersion,
    allowInsecureTls: cfg.allowInsecureTls,
    defaultAgent: cfg.defaultAgent,
    authMode: cfg.authMode,
    maxLoadedItems: cfg.maxLoadedItems,
    cacheEnabled: cfg.cacheEnabled,
    cacheTtlDays: cfg.cacheTtlDays,
    cacheMaxMB: cfg.cacheMaxMB,
    backgroundRefresh: cfg.backgroundRefresh,
    autoRefreshMinutes: cfg.autoRefreshMinutes,
    pageSize: cfg.pageSize,
    hasPat: Boolean(cfg.pat),
    orcaLinksSupported: links.supported()
  });

  handle('tfs.getConfig', async () => publicConfig(await config()));

  handle('tfs.saveConfig', async (input = {}) => {
    const before = await config();
    if (typeof input.tfsUrl === 'string') {
      await orca.settings.set('tfsUrl', normalizeBaseUrl(input.tfsUrl));
    }
    if (typeof input.project === 'string') {
      await orca.settings.set('project', input.project.trim());
    }
    if (typeof input.apiVersion === 'string' && input.apiVersion) {
      await orca.settings.set('apiVersion', input.apiVersion.trim());
    }
    if (typeof input.allowInsecureTls === 'boolean') {
      await orca.settings.set('allowInsecureTls', input.allowInsecureTls);
    }
    if (typeof input.defaultAgent === 'string' && input.defaultAgent.trim()) {
      await orca.settings.set('defaultAgent', input.defaultAgent.trim());
    }
    if (typeof input.authMode === 'string') {
      await orca.settings.set('authMode', normalizeAuthMode(input.authMode));
    }
    if (input.maxLoadedItems !== undefined) {
      await orca.settings.set('maxLoadedItems', normalizeMaxLoaded(input.maxLoadedItems));
    }
    // 效能與快取設定（沒有傳入的欄位保持原值）
    const perf = normalizePerfSettings({ ...before, ...input });
    for (const k of Object.keys(PERF_DEFAULTS)) {
      if (input[k] !== undefined) await orca.settings.set(k, perf[k]);
    }
    if (typeof input.pat === 'string' && input.pat.trim()) {
      await orca.secrets.set(SECRET_PAT_KEY, input.pat.trim());
    }
    windowsAuthFailedAt.clear();
    clearMetaCache();
    verified.clear();
    briefCache.clear();
    blobs.clear();
    blobJobs.clear();
    links.invalidate();
    const cfg = await config();
    if (!cfg.cacheEnabled && before.cacheEnabled) await store.clear(); // 停用快取時一併刪除已存的資料
    return {
      ok: true,
      hasPat: Boolean(cfg.pat)
    };
  });

  // 清除 PAT（登出）：刪除這個身分的快取，不再顯示前一身分的資料
  handle('tfs.clearPat', async () => {
    const cfg = await config();
    const base = await credKeyOf(cfg).catch(() => '');
    // 刪除這組認證（Windows 模式含 PAT 備援通道）對應的快取（不需要先確認身分：刪除不會顯示任何資料）
    const keys = base ? channelKeysOf(cfg, base) : [];
    const nsList = new Set();
    for (const key of keys) {
      nsList.add(verified.get(key)?.ns);
      nsList.add((await store.getSession(key).catch(() => null))?.ns);
    }
    nsList.delete(undefined); nsList.delete('');
    for (const ns of nsList) await store.dropNamespace(ns);
    for (const key of keys) { verified.delete(key); await store.deleteSession(key); }
    blobs.clear();
    blobJobs.clear();
    clearMetaCache();
    briefCache.clear();
    await orca.secrets.delete(SECRET_PAT_KEY);
    post('tfs.cacheReset', { reason: 'logout' });
    return { ok: true };
  });

  handle('tfs.testConnection', async (input) => {
    const baseCfg = await config();
    const cfg = {
      ...baseCfg,
      ...(input?.tfsUrl !== undefined ? { tfsUrl: normalizeBaseUrl(input.tfsUrl) } : {}),
      ...(input?.apiVersion ? { apiVersion: String(input.apiVersion).trim() } : {}),
      ...(typeof input?.allowInsecureTls === 'boolean' ? { allowInsecureTls: input.allowInsecureTls } : {}),
      ...(input?.authMode ? { authMode: normalizeAuthMode(input.authMode) } : {}),
      ...(input?.pat ? { pat: String(input.pat).trim() } : {})
    };
    cfg.ns = '';
    cfg.credKey = '';

    windowsAuthFailedAt.clear(); // 測試連線時一定重新嘗試 Windows 驗證
    await resolveNs(cfg, { network: true });
    const { projects } = await fetchProjectsCatalog(cfg, true);
    return {
      ok: true,
      projects: await withAliases(cfg, projects),
      authMode: cfg.authMode,
      authUsed: cfg.authUsed || cfg.authMode
    };
  });

  handle('tfs.listProjects', async (input = {}) => {
    const cfg = await ctx();
    const { projects } = await fetchProjectsCatalog(cfg, Boolean(input.force));
    return { projects: await withAliases(cfg, projects) };
  });

  // ---- 專案自訂別名（只影響外掛顯示與搜尋；查詢、關聯、收藏一律使用原始專案名稱）----
  let aliasWrite = Promise.resolve();
  async function readAliasStore() {
    if (!orca.storage) return Aliases.normalizeStore(null);
    try {
      return Aliases.normalizeStore(await orca.storage.get(Aliases.ALIASES_KEY));
    } catch {
      return Aliases.normalizeStore(null);
    }
  }
  // 寫入依序進行，避免同時修改互相覆蓋
  function updateAliasStore(fn) {
    const run = aliasWrite.then(async () => {
      if (!orca.storage) throw makeError('此 Orca 版本不支援外掛儲存區，無法保存專案別名。', 'unsupported');
      const { store: next, ...rest } = await fn(await readAliasStore());
      await orca.storage.set(Aliases.ALIASES_KEY, next);
      return rest;
    });
    aliasWrite = run.catch(() => {});
    return run;
  }
  // Collection 識別：connectionData.instanceId（Collection 的 ID）；取不到時只用網址。
  // 已確認過身分時直接使用，只讀快取時（network=false）用上次保存的值，不呼叫 TFS。
  const collectionIds = new Map();
  async function currentCollection(cfg, { network = true } = {}) {
    const key = `${urlKey(cfg.tfsUrl)}|${cfg.authMode}`;
    if (collectionIds.has(key)) return { id: collectionIds.get(key), url: cfg.tfsUrl };
    const v = cfg.credKey && verified.get(cfg.credKey);
    let id = v ? v.collectionId : '';
    if (!id && cfg.credKey) id = (await store.getSession(cfg.credKey))?.collectionId || '';
    if (!id && network) id = await fetchConnectionData(cfg).then((c) => String(c?.instanceId || '')).catch(() => '');
    if (id || network) collectionIds.set(key, id);
    return { id, url: cfg.tfsUrl };
  }
  async function withAliases(cfg, projects, opts) {
    const s = await readAliasStore();
    if (!s.entries.length) return projects.map((p) => ({ ...p, alias: '' }));
    return Aliases.applyAliases(projects, s, await currentCollection(cfg, opts));
  }
  // expectedTfsUrl：面板編輯別名時專案清單所屬的 Collection 網址。與已儲存的連線設定不同時拒絕，
  // 避免設定頁改了 Collection（或還沒儲存）時把舊 Collection 的別名寫進新的 Collection。
  async function aliasContext(input = {}) {
    const cfg = await ctx();
    if (!cfg.tfsUrl) throw makeError('尚未儲存 TFS 連線設定，請先儲存連線設定。', 'not_configured');
    if (input.expectedTfsUrl !== undefined && input.expectedTfsUrl !== null &&
        Aliases.normalizeCollectionUrl(normalizeBaseUrl(input.expectedTfsUrl)) !== Aliases.normalizeCollectionUrl(cfg.tfsUrl)) {
      throw makeError('這些專案名稱屬於其他 Collection（與已儲存的連線設定不同），未寫入。請先按「儲存設定」儲存連線設定，或重新載入專案清單後再編輯。', 'collection_changed');
    }
    const { projects } = await fetchProjectsCatalog(cfg, false);
    return { cfg, projects, coll: await currentCollection(cfg) };
  }

  handle('aliases.set', async (input = {}) => {
    const { cfg, projects, coll } = await aliasContext(input);
    const res = await updateAliasStore((s) => Aliases.setAliases(s, coll, projects, input.changes));
    return { ...res, projects: await withAliases(cfg, projects) };
  });

  handle('aliases.export', async () => {
    const { projects, coll } = await aliasContext();
    return Aliases.exportAliases(await readAliasStore(), coll, projects);
  });

  handle('aliases.previewImport', async (input = {}) => {
    const { projects, coll } = await aliasContext(input);
    try {
      return Aliases.previewImport(await readAliasStore(), coll, projects, input.data);
    } catch (e) {
      throw makeError(e.message, 'invalid_params');
    }
  });

  handle('aliases.applyImport', async (input = {}) => {
    const { cfg, projects, coll } = await aliasContext(input);
    let res;
    try {
      res = await updateAliasStore((s) => Aliases.applyImport(s, coll, projects, input.data, {
        conflict: input.conflict === 'replace' ? 'replace' : 'keep',
        exclude: Array.isArray(input.exclude) ? input.exclude : []
      }));
    } catch (e) {
      throw e.code ? e : makeError(e.message, 'invalid_params');
    }
    return { ...res, projects: await withAliases(cfg, projects) };
  });

  handle('tfs.getWorkItemTypeStates', async (input = {}) => {
    const cfg = await ctx();
    const states = await fetchWorkItemTypeStates(cfg, input.project, input.type);
    return { states };
  });

  handle('tfs.getWorkItemAncestors', async (input = {}) => {
    const id = Number(input.id);
    if (!Number.isInteger(id) || id <= 0) {
      throw makeError('缺少有效的工項 ID。', 'invalid_params');
    }
    const cfg = await ctx();
    const ancestors = await fetchWorkItemAncestors(cfg, id);
    return { ancestors };
  });

  const budgetOf = (v, def, max) => clampInt(v, 0, max, def);
  const strArr = (v) => (Array.isArray(v) ? v.map(String).filter(Boolean) : []);

  // 篩選選項：依查詢的專案動態取得工項類型與狀態（跨專案合併、去重），不寫死類型。
  // 已快取的專案不限數量；尚未快取的專案每次同步載入一批，其餘背景載入（pending），面板可「繼續載入」。
  handle('tfs.listFilterOptions', async (input = {}) => {
    const cfg = await ctx();
    const { projects } = await fetchProjectsCatalog(cfg, false).catch((e) => { if (isAuthFailure(e)) throw e; return { projects: cachedProjects }; });
    const scope = metaProjects(cfg, strArr(input.projects), projects, strArr(input.priority));
    const t = await collectTypes(cfg, scope.list, { budget: budgetOf(input.budget, TYPE_SYNC_BUDGET, 500) });
    const selTypes = strArr(input.types);
    const loadedProjects = scope.list.filter((p) => t.byProject.has(p));
    const st = await collectStateTable(cfg, selTypes, t.byProject, loadedProjects, { budget: budgetOf(input.budget, STATE_SYNC_BUDGET, 2000) * (input.budget ? 4 : 1) });
    t.types.sort((a, b) => b.projects - a.projects || a.name.localeCompare(b.name, 'zh-Hant'));
    return {
      types: t.types,
      states: st.states,
      hiddenTypes: t.hidden,
      projectCount: scope.total,
      typeProjects: loadedProjects.length,
      pending: t.pending.length,
      statePending: st.pending,
      partial: t.pending.length > 0 || st.pending > 0 || t.errors.length > 0,
      errors: t.errors
    };
  });

  // 人員搜尋（指派對象、建立者）：輸入至少 2 個字才向 TFS 查詢，最多 20 筆；結果快取 30 分鐘
  handle('tfs.searchPeople', async (input = {}) => {
    const cfg = await ctx();
    return searchPeople(cfg, input.text);
  });

  // 目前登入者（顯示用；查詢條件一律用 WIQL 的 @Me）
  handle('tfs.getMe', async () => {
    const cfg = await ctx();
    return meta(cfg, 'me', 'me', async () => {
      const conn = await fetchConnectionData(cfg);
      const u = conn?.authenticatedUser || {};
      const raw = prop(u, 'Account');
      const dom = prop(u, 'Domain');
      // 與人員搜尋相同格式（網域\帳號），面板才能辨識搜尋結果中的本人
      const acc = raw && dom && !raw.includes('\\') && !raw.includes('@') ? `${dom}\\${raw}` : raw;
      const me = { name: String(u.providerDisplayName || u.customDisplayName || acc || '').trim(), account: acc, id: String(u.id || '') };
      // 內部部署 TFS 的 connectionData 常不帶 Domain；以 identities 依 ID 補齊網域帳號
      if (me.id && me.account && !me.account.includes('\\') && !me.account.includes('@')) {
        const [resolved] = await resolveAccounts(cfg, [me]);
        return resolved;
      }
      return me;
    });
  });

  // Iteration／Area 路徑選項：已快取的專案全部列出；尚未快取的同步載入一批，其餘背景載入
  async function perProject(cfg, input, kind, loader) {
    const { projects } = await fetchProjectsCatalog(cfg, false).catch((e) => { if (isAuthFailure(e)) throw e; return { projects: cachedProjects }; });
    const scope = metaProjects(cfg, strArr(input.projects), projects, strArr(input.priority));
    const budget = budgetOf(input.budget, PATH_SYNC_BUDGET, 500);
    const cachedNames = new Set();
    await Promise.all(scope.list.map(async (p) => { if (await metaPeek(cfg, kind.kind, kind.key(p))) cachedNames.add(p); }));
    const missing = scope.list.filter((p) => !cachedNames.has(p));
    const now = [...scope.list.filter((p) => cachedNames.has(p)), ...missing.slice(0, budget)];
    const pending = missing.slice(budget);
    const out = new Map();
    const failed = await mapSettled(now, 4, async (p) => { out.set(p, await loader(p)); });
    if (pending.length) warmProjects(cfg, kind.kind, pending, (p) => loader(p, { limit: (fn) => fn() }));
    return { scope, out, pending, errors: failed.map((f) => ({ project: f.item, message: f.error.message })) };
  }

  handle('tfs.listPaths', async (input = {}) => {
    const cfg = await ctx();
    const kind = input.kind === 'areas' ? 'areas' : 'iterations';
    const group = kind === 'areas' ? 'Areas' : 'Iterations';
    const r = await perProject(cfg, input, { kind: 'paths', key: (p) => `${projectKey(p)}|${group}` }, (p, o) => fetchPaths(cfg, p, kind, o));
    const out = r.scope.list.filter((p) => r.out.has(p)).map((p) => ({ project: p, paths: r.out.get(p) }));
    return { kind, projects: out, partial: r.pending.length > 0, pending: r.pending.length, projectCount: r.scope.total, errors: r.errors };
  });

  // 標籤選項；伺服器不提供標籤清單時回傳 supported:false（面板改為直接輸入標籤）
  handle('tfs.listTags', async (input = {}) => {
    const cfg = await ctx();
    const idOf = (p) => cachedProjects.find((x) => x.name === p)?.id;
    const r = await perProject(cfg, input, { kind: 'tags', key: (p) => projectKey(p) }, (p, o) => fetchTags(cfg, p, idOf(p), o));
    const tags = new Map();
    for (const v of r.out.values()) for (const t of v.tags) if (!tags.has(t.toLowerCase())) tags.set(t.toLowerCase(), t);
    return {
      supported: r.out.size > 0 || r.scope.list.length === 0 || r.pending.length > 0,
      tags: [...tags.values()].sort((a, b) => a.localeCompare(b, 'zh-Hant')),
      partial: r.pending.length > 0,
      pending: r.pending.length,
      projectCount: r.scope.total,
      errors: r.errors
    };
  });

  // ---- 工項清單（SWR）----
  // 每個查詢的結果（排序後的完整 id 清單＋已載入的工項）依「命名空間＋正規化查詢條件」保存；
  // 面板先用 cache.peekList 立即顯示，再以 tfs.listWorkItems 背景更新；載入更多用 tfs.loadMore。
  const listMemo = new Map(); // token -> { ns, key, ids, loadedIds:Set }（最近的查詢，載入更多用）
  const LIST_MEMO_MAX = 20;

  async function fetchDetails(cfg, ids, projectMap, fields = LIST_FIELDS) {
    const chunks = [];
    for (let i = 0; i < ids.length; i += WORK_ITEMS_BATCH) chunks.push(ids.slice(i, i + WORK_ITEMS_BATCH));
    const batches = await mapLimit(chunks, DETAIL_CONCURRENCY, (chunk) =>
      tfsRequest(cfg, `_apis/wit/workitems?ids=${chunk.join(',')}&fields=${encodeURIComponent(fields)}&api-version=${encodeURIComponent(cfg.apiVersion)}`)
    );
    const byId = new Map();
    for (const batchRes of batches) {
      for (const item of batchRes?.value || []) byId.set(item.id, normalizeWorkItem(cfg, item, projectMap));
    }
    return ids.map((id) => byId.get(id)).filter(Boolean);
  }

  // 最近被建立或更新的工項（overlay）：讀取舊的清單快取時套用，避免顯示更新前的內容
  async function readOverlay(cfg) {
    if (!cfg.ns) return { items: {} };
    const hit = await store.get(cfg.ns, 'overlay', 'recent').catch(() => null);
    return hit?.data && typeof hit.data === 'object' ? hit.data : { items: {} };
  }
  async function writeOverlay(cfg, item, kind) {
    if (!cfg.ns || !item?.id) return;
    const o = await readOverlay(cfg);
    const items = { ...(o.items || {}) };
    items[item.id] = { item, kind, at: Date.now() };
    const keep = Object.entries(items).sort((a, b) => b[1].at - a[1].at).slice(0, 200);
    await store.set(cfg.ns, 'overlay', 'recent', { items: Object.fromEntries(keep), at: Date.now() });
    await store.set(cfg.ns, 'item', String(item.id), item);
  }

  function rememberList(token, entry) {
    listMemo.delete(token);
    listMemo.set(token, entry);
    while (listMemo.size > LIST_MEMO_MAX) listMemo.delete(listMemo.keys().next().value);
  }

  async function saveList(cfg, key, data) {
    const ns = await nsForWrite(cfg);
    if (!ns) return;
    await store.set(ns, 'list', key, data, { savedAt: data.syncedAt });
  }

  handle('tfs.listWorkItems', async (input = {}) => {
    const cfg = await ctx();
    const { projects, projectMap } = await fetchProjectsCatalog(cfg, false).catch((e) => {
      if (isAuthFailure(e)) throw e;
      return { projects: cachedProjects, projectMap: cachedProjectMap };
    });

    const q = normalizeListInput(input, cfg);
    const key = canonicalQueryKey(q);
    const token = store.hashOf('list', key);
    const paged = Number(input.pageSize) > 0;
    // 載入筆數：分頁模式為「每頁筆數」與「目前已載入筆數」較大者（背景更新時保留已載入的範圍），上限為設定的最多載入數
    const want = paged
      ? Math.min(cfg.maxLoadedItems, Math.max(clampInt(input.pageSize, 1, MAX_LOADED_MAX, cfg.pageSize), clampInt(input.keepLoaded, 0, MAX_LOADED_MAX, 0)))
      : cfg.maxLoadedItems;
    const syncedAt = Date.now();
    let keep = want;
    if (paged && input.keepCached && cfg.ns) {
      const prev = await store.get(cfg.ns, 'list', key).catch(() => null);
      const n = prev?.data?.v === LIST_CACHE_VERSION && Array.isArray(prev.data.items) ? prev.data.items.length : 0;
      keep = Math.min(cfg.maxLoadedItems, Math.max(want, n));
    }

    // #ID 精確查詢：不套用專案、類型、狀態、指派篩選，直接以使用者的 TFS 權限讀取該筆。
    // 找不到或沒有權限（404／403）時回傳空結果，不當成連線錯誤。
    const idMatch = q.search.match(/^#\s*(\d{1,9})$|^(\d{1,9})$/);
    if (idMatch) {
      const targetId = Number(idMatch[1] || idMatch[2]);
      let item = null;
      let notFound = false;
      try {
        item = await tfsRequest(
          cfg,
          `_apis/wit/workitems/${targetId}?fields=${encodeURIComponent(WORK_ITEM_FIELDS)}&api-version=${encodeURIComponent(cfg.apiVersion)}`
        );
      } catch (err) {
        if (isAuthFailure(err) || !/HTTP 40[34]/.test(err.message || '')) throw err;
        notFound = true;
        // 伺服器已明確表示沒有權限或不存在：與工項詳情相同，先撤銷這筆工項的所有快取再回傳（v1.8.1）
        await purgeItem(cfg, targetId, isForbidden(err) ? 'forbidden' : 'not-found');
      }
      const found = item ? [normalizeWorkItem(cfg, item, projectMap)] : [];
      const res = { items: found, total: found.length, loaded: found.length, truncated: false, hasMore: false, exactId: targetId, notFound, syncedAt, token, v: LIST_CACHE_VERSION };
      if (found.length) store.set(cfg.ns, 'item', String(targetId), found[0]).catch(() => {});
      saveList(cfg, key, { ...res, ids: found.map((i) => i.id) }).catch(() => {});
      return { ...res, projects: await withAliases(cfg, projects) };
    }

    // 類型與狀態分類依查詢的專案動態取得（類型不限時排除各專案的隱藏類型）。
    // 狀態依「專案 × 類型」判斷，不假設同名類型在所有專案相同；沒有資料的專案明確降級為常見名稱判斷。
    const typeScope = metaProjects(cfg, q.projects, projects);
    const typeMeta = await collectTypes(cfg, typeScope.list);
    let stateTable = new Map();
    let coverage = null;
    if (!q.states.length && q.stateMode !== 'all') {
      const known = typeScope.list.filter((p) => typeMeta.byProject.has(p));
      stateTable = (await collectStateTable(cfg, q.types, typeMeta.byProject, known)).table;
    }
    const query = buildWiql(q, new Map(), {
      hiddenTypes: typeMeta.hidden,
      stateTable,
      scopeProjects: typeScope.list,
      onCoverage: (c) => { coverage = c; }
    });

    // 單一專案用專案層級端點；多個或全部專案用 Collection 層級端點
    const wiqlPath = q.projects.length === 1
      ? `${encodeURIComponent(q.projects[0])}/_apis/wit/wiql?$top=${WIQL_MAX_IDS}&api-version=${encodeURIComponent(cfg.apiVersion)}`
      : `_apis/wit/wiql?$top=${WIQL_MAX_IDS}&api-version=${encodeURIComponent(cfg.apiVersion)}`;

    let wiqlRes;
    try {
      wiqlRes = await tfsRequest(cfg, wiqlPath, { method: 'POST', body: { query } });
    } catch (e) {
      // 403：失去這個範圍的權限 → 刪除這個查詢的快取，面板也會停止顯示
      if (/HTTP 403/.test(e.message || '') && cfg.ns) await store.delete(cfg.ns, 'list', key).catch(() => {});
      throw e;
    }

    // WIQL 在伺服器端依選擇的欄位排序，所以只載入前 N 筆時，留下的是「全部符合工項」排序後的前 N 筆
    const ids = (wiqlRes?.workItems || []).map((w) => w.id);
    const total = ids.length;
    // 恰好等於查詢上限，代表實際可能更多（伺服器已在上限截斷），此時不顯示推測的總數
    const queryLimitReached = total >= WIQL_MAX_IDS;
    const stateCoverage = coverage && coverage.fallback.length
      ? { fallback: coverage.fallback.slice(0, 50), fallbackCount: coverage.fallback.length, known: coverage.known.length }
      : null;
    const base = {
      sort: q.sort, stateMode: q.stateMode, sortedBy: 'server', filteredBy: 'server', syncedAt, token, v: LIST_CACHE_VERSION,
      ...(stateCoverage ? { stateCoverage } : {})
    };
    const items = total ? await fetchDetails(cfg, ids.slice(0, keep), projectMap) : [];
    const res = {
      ...base,
      items,
      total,
      loaded: items.length,
      limit: cfg.maxLoadedItems,
      pageSize: paged ? clampInt(input.pageSize, 1, MAX_LOADED_MAX, cfg.pageSize) : null,
      hasMore: total > items.length && items.length < cfg.maxLoadedItems,
      truncated: total > items.length || queryLimitReached,
      ...(queryLimitReached ? { queryLimitReached: true } : {})
    };
    rememberList(token, { ns: cfg.ns, key, ids });
    if (!cfg.ns && cfg.nsReady) cfg.nsReady.then((ns) => { if (ns) rememberList(token, { ns, key, ids }); });
    saveList(cfg, key, { ...res, ids }).catch(() => {});
    return { ...res, projects: await withAliases(cfg, projects) };
  });

  // 只讀快取：立即回傳相同查詢條件上次的結果（不呼叫 TFS），沒有就回傳 hit:false
  handle('cache.peekList', async (input = {}) => {
    // 先確認目前登入的身分，確認後才讀取該身分的快取（不呼叫工項查詢）
    let cfg;
    try { cfg = await ctx(); } catch (e) { if (isAuthFailure(e)) return { hit: false, reason: 'auth-failed' }; throw e; }
    if (!cfg.ns) return { hit: false, reason: cfg.cacheEnabled ? 'unverified' : 'disabled' };
    const q = normalizeListInput(input, cfg);
    const key = canonicalQueryKey(q);
    const hit = await store.get(cfg.ns, 'list', key);
    if (!hit || hit.data?.v !== LIST_CACHE_VERSION) return { hit: false, reason: 'miss' };
    const { ids, ...data } = hit.data;
    // 套用最近更新過的工項（overlay），並標示快取是否在更新之後就沒有重新整理過
    const overlay = await readOverlay(cfg);
    let invalidated = false;
    const items = (data.items || []).map((it) => {
      const o = overlay.items?.[it.id];
      if (o && o.at > hit.savedAt) { invalidated = true; return { ...it, ...o.item }; }
      return it;
    });
    if (Object.values(overlay.items || {}).some((o) => o.kind === 'created' && o.at > hit.savedAt)) invalidated = true;
    let projects = null;
    const cat = await metaPeek(cfg, 'projects', 'catalog');
    if (cat?.value) projects = await withAliases(cfg, cat.value, { network: false });
    rememberList(data.token, { ns: cfg.ns, key, ids: ids || [] });
    return { hit: true, ...data, items, projects, cachedAt: hit.savedAt, ageMs: hit.ageMs, invalidated, fromCache: true };
  });

  // 載入更多：依上次查詢（同一份排序後的 id 清單）繼續取得明細；Worker 重新啟動後也能從快取找回
  handle('tfs.loadMore', async (input = {}) => {
    const cfg = await ctx();
    const token = String(input.token || '');
    let memo = listMemo.get(token);
    if ((!memo || memo.ns !== cfg.ns) && cfg.ns) {
      const hit = await store.getByHash(cfg.ns, 'list', token);
      if (hit?.data?.ids) { memo = { ns: cfg.ns, key: hit.key, ids: hit.data.ids }; rememberList(token, memo); }
    }
    if (!memo || memo.ns !== cfg.ns) throw makeError('清單已過期，請重新整理後再載入更多。', 'invalid_params');
    const offset = clampInt(input.offset, 0, WIQL_MAX_IDS, 0);
    const room = Math.max(0, cfg.maxLoadedItems - offset);
    const count = Math.min(room, clampInt(input.count, 1, 1000, cfg.pageSize));
    const { projectMap } = await fetchProjectsCatalog(cfg, false).catch((e) => { if (isAuthFailure(e)) throw e; return { projectMap: cachedProjectMap }; });
    const slice = memo.ids.slice(offset, offset + count);
    const items = slice.length ? await fetchDetails(cfg, slice, projectMap) : [];
    const loaded = offset + items.length;
    // 快取同步保存新的載入範圍：下次開啟時顯示相同的筆數
    if (cfg.ns) {
      const hit = await store.get(cfg.ns, 'list', memo.key);
      if (hit?.data && Array.isArray(hit.data.items) && hit.data.items.length === offset) {
        const data = { ...hit.data, items: [...hit.data.items, ...items], loaded };
        data.hasMore = data.total > loaded && loaded < cfg.maxLoadedItems;
        await store.set(cfg.ns, 'list', memo.key, data, { savedAt: hit.savedAt }).catch(() => {});
      }
    }
    return { items, offset, loaded, total: memo.ids.length, hasMore: memo.ids.length > loaded && loaded < cfg.maxLoadedItems, limit: cfg.maxLoadedItems };
  });

  // 工項詳情（含說明、重現步驟）：cacheOnly 只讀快取；否則向 TFS 取得並更新快取
  handle('tfs.getWorkItem', async (input = {}) => {
    const id = Number(input.id);
    if (!Number.isInteger(id) || id <= 0) throw makeError('缺少有效的工項 ID。', 'invalid_params');
    if (input.cacheOnly) {
      const cfg = await ctx();
      const hit = cfg.ns ? await store.get(cfg.ns, 'item', String(id)) : null;
      return hit ? { item: hit.data, cachedAt: hit.savedAt, fromCache: true } : { item: null };
    }
    const cfg = await ctx();
    const { projectMap } = await fetchProjectsCatalog(cfg, false).catch((e) => { if (isAuthFailure(e)) throw e; return { projectMap: cachedProjectMap }; });
    const raw = await tfsRequest(cfg, `_apis/wit/workitems/${id}?fields=${encodeURIComponent(WORK_ITEM_FIELDS)}&api-version=${encodeURIComponent(cfg.apiVersion)}`);
    const item = normalizeWorkItem(cfg, raw, projectMap);
    nsForWrite(cfg).then((ns) => ns && store.set(ns, 'item', String(id), item)).catch(() => {});
    return { item, cachedAt: Date.now(), fromCache: false };
  });

  // ======================================================================
  // 第四階段：工項詳情、關聯、留言、圖片與附件
  // ======================================================================
  const DETAIL_V = 1;
  // 詳情快取的「權限風險」控制：只確認了登入身分不代表仍有這筆工項的權限。
  // 快取超過這個時間就不先顯示，等 TFS 重新確認（有權限）後才顯示；顯示快取後一律在背景重新向 TFS 取得。
  const DETAIL_TRUST_MS = 12 * 60 * 60 * 1000;
  const MAX_BLOB = 60 * 1024 * 1024;       // 單一附件（Orca 的另存新檔上限為 64 MiB）
  const MAX_ZIP = 60 * 1024 * 1024;        // 批次下載的 ZIP 總大小
  const blobLimit = createLimiter(3);
  const isForbidden = (e) => /HTTP 403/.test(e?.message || '');
  const isNotFound = (e) => /HTTP 404/.test(e?.message || '');

  // 欄位定義（名稱與型別）：用來判斷哪些欄位是 HTML、取得自訂欄位的顯示名稱
  async function fetchFieldMeta(cfg) {
    return meta(cfg, 'fields', 'all', async () => {
      const res = await tfsRequest(cfg, `_apis/wit/fields?api-version=${encodeURIComponent(cfg.apiVersion)}`);
      const out = {};
      for (const f of res?.value || []) {
        if (f?.referenceName) out[f.referenceName] = { name: String(f.name || ''), type: String(f.type || '') };
      }
      return out;
    }, { fresh: 12 * 60 * 60 * 1000 });
  }

  function normalizeDetail(cfg, raw, projectMap, fieldMeta) {
    const base = normalizeWorkItem(cfg, raw, projectMap);
    const f = raw.fields || {};
    const { rich, extra } = Detail.splitFields(f, fieldMeta);
    const rel = Detail.splitRelations(raw.relations, cfg.tfsUrl);
    return {
      ...base,
      detailV: DETAIL_V,
      reason: String(f['System.Reason'] || ''),
      changedBy: formatAssignedTo(f['System.ChangedBy']),
      rich,
      extra,
      relations: rel.groups,
      relationCount: rel.groups.reduce((n, g) => n + g.ids.length, 0),
      attachments: rel.attachments.map((a) => ({ ...a, webUrl: a.valid ? Detail.attachmentWebUrl(cfg.tfsUrl, a.id, a.name) : '' })),
      links: rel.links,
      artifacts: rel.artifacts,
      commentCount: Number.isFinite(Number(f['System.CommentCount'])) ? Number(f['System.CommentCount']) : null,
      descriptionLoaded: true
    };
  }

  // 工項被刪除或失去權限（404／403）：移除這筆工項在快取中的所有資料，並通知面板不要再顯示
  async function purgeItem(cfg, id, reason) {
    const ns = cfg.ns;
    if (ns) {
      await store.delete(ns, 'detail', String(id)).catch(() => {});
      await store.delete(ns, 'item', String(id)).catch(() => {});
      const o = await readOverlay(cfg).catch(() => null);
      if (o?.items?.[id]) {
        const items = { ...o.items };
        delete items[id];
        await store.set(ns, 'overlay', 'recent', { ...o, items }).catch(() => {});
      }
      for (const hash of await store.hashes(ns, 'list').catch(() => [])) {
        const hit = await store.getByHash(ns, 'list', hash).catch(() => null);
        if (!hit?.data || !Array.isArray(hit.data.items)) continue;
        if (!hit.data.items.some((i) => i.id === id) && !(hit.data.ids || []).includes(id)) continue;
        const items = hit.data.items.filter((i) => i.id !== id);
        const ids = (hit.data.ids || []).filter((x) => x !== id);
        const total = Math.max(0, (hit.data.total || 0) - 1);
        await store.set(ns, 'list', hit.key, { ...hit.data, items, ids, loaded: items.length, total }, { savedAt: hit.savedAt }).catch(() => {});
      }
    }
    post('tfs.itemRevoked', { id, reason });
  }

  // 工項詳情（說明、重現步驟、驗收條件、系統資訊、其他欄位、關聯、附件）
  //   cacheOnly：先確認目前身分，再讀取該身分的詳情快取（太舊的不顯示）；否則向 TFS 取得並更新快取
  handle('tfs.getWorkItemDetail', async (input = {}) => {
    const id = Number(input.id);
    if (!Number.isInteger(id) || id <= 0) throw makeError('缺少有效的工項 ID。', 'invalid_params');
    if (input.cacheOnly) {
      let cfg;
      try { cfg = await ctx(); } catch (e) { if (isAuthFailure(e)) return { item: null, reason: 'auth-failed' }; throw e; }
      if (!cfg.ns) return { item: null, reason: cfg.cacheEnabled ? 'unverified' : 'disabled' };
      const hit = await store.get(cfg.ns, 'detail', String(id));
      if (!hit || hit.data?.detailV !== DETAIL_V) return { item: null, reason: 'miss' };
      if (hit.ageMs > DETAIL_TRUST_MS) return { item: null, reason: 'stale' };
      return { item: hit.data, cachedAt: hit.savedAt, fromCache: true };
    }
    const cfg = await ctx();
    const { projectMap } = await fetchProjectsCatalog(cfg, false).catch((e) => { if (isAuthFailure(e)) throw e; return { projectMap: cachedProjectMap }; });
    const fieldMeta = await fetchFieldMeta(cfg).catch((e) => { if (isAuthFailure(e)) throw e; return null; });
    let raw;
    try {
      raw = await tfsRequest(cfg, `_apis/wit/workitems/${id}?$expand=all&api-version=${encodeURIComponent(cfg.apiVersion)}`);
    } catch (e) {
      if (isForbidden(e) || isNotFound(e)) {
        await purgeItem(cfg, id, isForbidden(e) ? 'forbidden' : 'not-found');
        e.code = isForbidden(e) ? 'not_permitted' : 'invalid_params';
        e.message = isForbidden(e)
          ? `沒有權限讀取工項 #${id}（HTTP 403），已移除這筆工項的本機快取。`
          : `找不到工項 #${id}（HTTP 404），可能已刪除或沒有權限，已移除這筆工項的本機快取。`;
      }
      throw e;
    }
    const item = normalizeDetail(cfg, raw, projectMap, fieldMeta);
    if (cfg.ns) {
      store.set(cfg.ns, 'detail', String(id), item).catch(() => {});
      store.set(cfg.ns, 'item', String(id), { ...normalizeWorkItem(cfg, raw, projectMap) }).catch(() => {});
    }
    return { item, cachedAt: Date.now(), fromCache: false };
  });

  // 關聯工項的摘要（編號、類型、標題、狀態、指派對象）：只查詢目前這一層，一次最多 200 筆（批次 API）
  const RELATED_FIELDS = 'System.Id,System.TeamProject,System.Title,System.WorkItemType,System.State,System.AssignedTo';
  handle('tfs.getRelatedItems', async (input = {}) => {
    const ids = [...new Set((Array.isArray(input.ids) ? input.ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 400);
    if (!ids.length) return { items: [], missing: [] };
    const cfg = await ctx();
    const { projectMap } = await fetchProjectsCatalog(cfg, false).catch((e) => { if (isAuthFailure(e)) throw e; return { projectMap: cachedProjectMap }; });
    const found = new Map();
    const brief = (it) => {
      const n = normalizeWorkItem(cfg, it, projectMap);
      return { id: n.id, type: n.type, title: n.title, state: n.state, assignedTo: n.assignedTo, projectName: n.projectName, projectLabel: n.projectLabel, webUrl: n.webUrl };
    };
    const single = async (wid) => {
      try {
        const it = await tfsRequest(cfg, `_apis/wit/workitems/${wid}?fields=${encodeURIComponent(RELATED_FIELDS)}&api-version=${encodeURIComponent(cfg.apiVersion)}`);
        if (it?.id) found.set(it.id, brief(it));
      } catch (e) {
        if (isAuthFailure(e) || !(isForbidden(e) || isNotFound(e))) throw e;
      }
    };
    for (let i = 0; i < ids.length; i += WORK_ITEMS_BATCH) {
      const chunk = ids.slice(i, i + WORK_ITEMS_BATCH);
      try {
        // errorPolicy=omit：沒有權限或已刪除的工項回傳 null，不讓整批失敗
        const res = await tfsRequest(cfg, `_apis/wit/workitems?ids=${chunk.join(',')}&fields=${encodeURIComponent(RELATED_FIELDS)}&errorPolicy=omit&api-version=${encodeURIComponent(cfg.apiVersion)}`);
        for (const it of res?.value || []) if (it && it.id) found.set(it.id, brief(it));
      } catch (e) {
        if (isAuthFailure(e)) throw e;
        // 舊版不支援 errorPolicy、或其中一筆沒有權限時整批失敗：改為逐筆讀取（限制並行數）
        await mapLimit(chunk, 4, single);
      }
    }
    return { items: ids.filter((i) => found.has(i)).map((i) => found.get(i)), missing: ids.filter((i) => !found.has(i)) };
  });

  // 討論與留言（唯讀）。v1.7.1 修正：
  //   v1.7.0 以 api-version=5.0-preview.2 呼叫留言 API，但 Azure DevOps Server（實測 2022）對這個版本號回應的是
  //   「舊版依修訂版號」的格式（revision／revisedBy／revisedDate，以 fromRevision 分頁），且沒帶 fromRevision 時
  //   回傳 totalCount 卻是空的 comments，造成「有討論數量、展開後空白」。
  //   現在的順序：
  //     1. 新版留言 API（7.1-preview.4 → 7.0-preview.3 → 6.0-preview.3 → 5.1-preview.3）：留言者、時間、內容、編輯紀錄、格式
  //     2. 舊版留言 API（5.0-preview.2 → 4.1-preview.2，帶 fromRevision）：TFS 2018 等舊版伺服器
  //     3. 工項更新紀錄（updates）中的 System.History：沒有任何留言 API 時
  //   只有「這個版本不支援」（HTTP 400／404 或回傳格式不符）才往下一級；逾時、5xx、權限錯誤直接回報給面板（可重試），
  //   不會把失敗當作「沒有討論」。可用的版本記在記憶體中，同一個 Collection 不再重複探測。
  const COMMENT_MODERN = ['7.1-preview.4', '7.0-preview.3', '6.0-preview.3', '5.1-preview.3'];
  const COMMENT_LEGACY = ['5.0-preview.2', '4.1-preview.2'];
  const commentApiMemo = new Map(); // tfsUrl -> { kind: 'modern'|'legacy'|'updates', version }
  const isUnsupported = (e) => /HTTP 40[04]/.test(e?.message || '') && !isForbidden(e);

  async function modernComments(cfg, project, id, version, { top, order, continuationToken }) {
    const q = new URLSearchParams({ $top: String(top), order, $expand: 'renderedText', 'api-version': version });
    if (continuationToken) q.set('continuationToken', String(continuationToken).slice(0, 500));
    const res = await tfsRequest(cfg, `${encodeURIComponent(project)}/_apis/wit/workItems/${id}/comments?${q}`);
    if (!Detail.isModernCommentList(res)) return null; // 回傳的是舊版格式或其他內容：視為這個版本不適用
    return {
      source: 'comments',
      apiVersion: version,
      comments: Detail.normalizeComments(res),
      totalCount: Number.isFinite(Number(res.totalCount)) ? Number(res.totalCount) : null,
      next: res.continuationToken ? { continuationToken: String(res.continuationToken) } : null,
      editTime: true
    };
  }

  async function legacyComments(cfg, project, id, version, { top, fromRevision }) {
    const q = new URLSearchParams({ fromRevision: String(fromRevision || 1), $top: String(top), order: 'asc', 'api-version': version });
    const res = await tfsRequest(cfg, `${encodeURIComponent(project)}/_apis/wit/workItems/${id}/comments?${q}`);
    if (!Detail.isLegacyCommentList(res)) return null;
    const comments = Detail.normalizeLegacyComments(res);
    const revs = (res.comments || []).map((c) => Number(c.revision)).filter(Number.isFinite);
    const last = revs.length ? Math.max(...revs) : 0;
    const more = comments.length >= top && Number(res.fromRevisionCount) > comments.length && last > 0;
    return {
      source: 'legacy',
      apiVersion: version,
      comments,
      totalCount: Number.isFinite(Number(res.totalCount)) ? Number(res.totalCount) : null,
      next: more ? { fromRevision: last + 1 } : null,
      editTime: false,
      note: '此 TFS 版本只有舊版留言 API：可顯示留言者、時間與內容，但無法顯示編輯紀錄。'
    };
  }

  handle('tfs.getComments', async (input = {}) => {
    const id = Number(input.id);
    if (!Number.isInteger(id) || id <= 0) throw makeError('缺少有效的工項 ID。', 'invalid_params');
    const cfg = await ctx();
    const project = String(input.project || '').trim();
    const top = clampInt(input.top, 1, 200, 50);
    const order = input.order === 'asc' ? 'asc' : 'desc';
    const memo = commentApiMemo.get(cfg.tfsUrl);
    const remember = (kind, version) => commentApiMemo.set(cfg.tfsUrl, { kind, version });

    // 後續分頁：沿用第一頁的來源與版本
    if (input.source === 'comments' && input.apiVersion && project) {
      const r = await modernComments(cfg, project, id, String(input.apiVersion), { top, order, continuationToken: input.continuationToken });
      if (r) return r;
      throw makeError('TFS 留言 API 回傳的格式不正確，請重新載入討論。');
    }
    if (input.source === 'legacy' && input.apiVersion && project) {
      const r = await legacyComments(cfg, project, id, String(input.apiVersion), { top: 200, fromRevision: clampInt(input.fromRevision, 1, 1000000, 1) });
      if (r) return r;
      throw makeError('TFS 留言 API 回傳的格式不正確，請重新載入討論。');
    }

    if (input.source !== 'updates' && project) {
      const tried = [];
      const modern = memo?.kind === 'modern' ? [memo.version, ...COMMENT_MODERN.filter((v) => v !== memo.version)] : memo?.kind ? [] : COMMENT_MODERN;
      for (const v of modern) {
        try {
          const r = await modernComments(cfg, project, id, v, { top, order });
          if (r) { remember('modern', v); return r; }
          tried.push(`${v}：格式不符`);
        } catch (e) {
          if (!isUnsupported(e)) throw e; // 逾時、5xx、權限：交給面板顯示錯誤與重試
          tried.push(`${v}：${/HTTP 404/.test(e.message) ? '404' : '400'}`);
        }
      }
      const legacy = memo?.kind === 'legacy' ? [memo.version, ...COMMENT_LEGACY.filter((v) => v !== memo.version)] : memo?.kind === 'updates' ? [] : COMMENT_LEGACY;
      for (const v of legacy) {
        try {
          const r = await legacyComments(cfg, project, id, v, { top: 200, fromRevision: 1 });
          if (r) { remember('legacy', v); return r; }
        } catch (e) {
          if (!isUnsupported(e)) throw e;
        }
      }
      remember('updates', '');
    }
    const skip = clampInt(input.skip, 0, 100000, 0);
    const PAGE = 200;
    const res = await tfsRequest(cfg, `_apis/wit/workitems/${id}/updates?$top=${PAGE}&$skip=${skip}&api-version=${encodeURIComponent(cfg.apiVersion)}`);
    const list = Detail.commentsFromUpdates(res);
    const count = Array.isArray(res?.value) ? res.value.length : 0;
    return {
      source: 'updates',
      apiVersion: cfg.apiVersion,
      comments: list,
      totalCount: null,
      next: count >= PAGE ? { skip: skip + PAGE } : null,
      editTime: false,
      note: input.source === 'updates'
        ? '已改由工項歷程中的「討論」紀錄顯示；這個來源無法顯示留言的編輯紀錄。'
        : '此 TFS 版本沒有可用的留言 API，改由工項歷程中的「討論」紀錄顯示；無法顯示留言的編輯紀錄。'
    };
  });

  // ---- 圖片與附件：驗證來源 → 以 Collection 網址重新組出請求 → 下載到記憶體暫存 → 分段傳給面板 ----
  function attachmentTarget(cfg, url) {
    const parsed = Detail.parseAttachmentUrl(cfg.tfsUrl, url);
    if (!parsed) throw makeError('這個圖片或附件的網址不是來自目前設定的 TFS Collection，基於安全不會以你的身分載入。', 'not_permitted');
    return parsed;
  }

  async function downloadAttachment(cfg, parsed, name, job) {
    const res = await tfsRequest(cfg, Detail.attachmentRequestPath(parsed.id, name || parsed.fileName, cfg.apiVersion), {
      responseType: 'binary',
      maxBytes: MAX_BLOB,
      onProgress: (received, total) => { if (job) { job.received = received; job.total = total; } }
    });
    return res.buffer;
  }

  // 下載期間可能切換認證通道：暫存一律放在實際身分的範圍，無法確認身分時不暫存
  function rebindJob(cfg, job) {
    if (!cfg.idKey) throw makeError('無法確認目前登入的 TFS 身分，暫不載入圖片與附件。', 'not_permitted');
    job.idKey = cfg.idKey;
  }

  function newJob(cfg, extra = {}) {
    for (const [k, j] of blobJobs) if (Date.now() - j.at > 15 * 60 * 1000) blobJobs.delete(k);
    const id = sha256(`${Date.now()}|${Math.random()}|${blobJobs.size}`).slice(0, 24);
    const job = { id, idKey: cfg.idKey, state: 'loading', received: 0, total: 0, at: Date.now(), ...extra };
    blobJobs.set(id, job);
    return job;
  }
  const jobView = (j) => ({
    job: j.id, state: j.state, received: j.received, total: j.total, error: j.error || '', code: j.code || '',
    ...(j.result ? { result: j.result } : {}), ...(j.files ? { files: j.files, done: j.done || 0 } : {})
  });
  // 第一段直接附在結果中：小圖片只需要一次往返
  const withFirstChunk = (cfg, meta) => (meta && meta.chunks === 1 ? { ...meta, data: blobs.chunk(cfg.idKey, meta.token, 0)?.data || '' } : meta);

  // 開始下載單一圖片或附件；wait=true 時等下載完成再回傳（圖片），否則回傳工作代號由面板查詢進度（附件）
  handle('tfs.blobStart', async (input = {}) => {
    const cfg = await ctxWithIdentity();
    const parsed = attachmentTarget(cfg, input.url);
    const purpose = input.purpose === 'image' ? 'image' : 'file';
    const name = Detail.safeFileName(input.name || parsed.fileName || (purpose === 'image' ? 'image.png' : 'attachment'));
    const cacheKey = `att:${parsed.id}`;
    const hit = !input.force && blobs.find(cfg.idKey, cacheKey);
    if (hit) {
      if (purpose === 'image' && !String(hit.mime).startsWith('image/')) throw makeError('這個附件不是可顯示的圖片格式。', 'invalid_params');
      return { job: '', state: 'done', received: hit.size, total: hit.size, result: withFirstChunk(cfg, { ...hit, name }) };
    }
    const job = newJob(cfg);
    const run = blobLimit(async () => {
      const buf = await downloadAttachment(cfg, parsed, name, job);
      const sniffed = Detail.sniffImage(buf);
      if (purpose === 'image' && !sniffed) throw makeError('這個附件不是可顯示的圖片格式（只支援 PNG、JPEG、GIF、WebP、BMP）。', 'invalid_params');
      const mime = sniffed || Detail.mimeFromName(name);
      rebindJob(cfg, job);
      job.result = blobs.put(cfg.idKey, cacheKey, buf, { mime, name });
      job.received = buf.length;
      job.total = buf.length;
      job.state = 'done';
    }).catch((e) => {
      job.state = 'error';
      job.error = e.message || String(e);
      job.code = e.code || '';
      if (isForbidden(e) || isNotFound(e)) job.error = `無法下載：${isForbidden(e) ? '沒有權限（HTTP 403）' : '找不到檔案或已刪除（HTTP 404）'}`;
    });
    if (input.wait) {
      await run;
      if (job.state === 'error') { blobJobs.delete(job.id); throw makeError(job.error, job.code || 'action_failed'); }
      blobJobs.delete(job.id);
      return { job: '', state: 'done', received: job.received, total: job.total, result: withFirstChunk(cfg, job.result) };
    }
    return jobView(job);
  });

  handle('tfs.blobStatus', async (input = {}) => {
    const cfg = await ctxWithIdentity();
    const j = blobJobs.get(String(input.job || ''));
    if (!j || j.idKey !== cfg.idKey) throw makeError('下載工作已不存在，請重試。', 'invalid_params');
    return jobView(j);
  });

  handle('tfs.blobChunk', async (input = {}) => {
    const cfg = await ctxWithIdentity();
    const c = blobs.chunk(cfg.idKey, input.token, input.index);
    if (!c) throw makeError('暫存內容已過期或屬於其他身分，請重新載入。', 'invalid_params');
    return c;
  });

  // all：離開詳情頁時釋放所有圖片與附件暫存（只在記憶體中，不影響使用者已儲存的檔案）
  handle('tfs.blobRelease', async (input = {}) => {
    if (input.all === true) { blobs.clear(); return { ok: true }; }
    for (const t of Array.isArray(input.tokens) ? input.tokens.slice(0, 200) : [input.token]) blobs.release(t);
    return { ok: true };
  });

  // 批次下載：依序下載選取的附件，組成一個 ZIP（同名檔案自動加上編號，不會互相覆蓋）
  handle('tfs.zipStart', async (input = {}) => {
    const cfg = await ctxWithIdentity();
    const list = (Array.isArray(input.files) ? input.files : []).slice(0, 100).map((f) => ({ url: String(f?.url || ''), name: Detail.safeFileName(f?.name), size: Number(f?.size) || 0 }));
    if (!list.length) throw makeError('沒有選取要下載的附件。', 'invalid_params');
    const parsed = list.map((f) => ({ ...f, target: attachmentTarget(cfg, f.url) }));
    const expected = parsed.reduce((n, f) => n + (f.size || 0), 0);
    if (expected > MAX_ZIP) throw makeError(`選取的附件共約 ${Math.round(expected / 1048576)} MB，超過批次下載上限 ${MAX_ZIP / 1048576} MB，請分批下載。`, 'too_large');
    const zipName = Detail.safeFileName(input.zipName || 'attachments.zip');
    const job = newJob(cfg, { files: parsed.map((f) => ({ name: f.name, state: 'pending', error: '' })), done: 0, total: expected });
    (async () => {
      const ok = [];
      let bytes = 0;
      for (let i = 0; i < parsed.length; i++) {
        const f = parsed[i];
        const row = job.files[i];
        row.state = 'loading';
        try {
          const hit = blobs.find(cfg.idKey, `att:${f.target.id}`);
          const buf = hit ? blobs.get(cfg.idKey, hit.token).buf : await blobLimit(() => downloadAttachment(cfg, f.target, f.name, null));
          bytes += buf.length;
          if (bytes > MAX_ZIP) throw makeError(`超過批次下載上限 ${MAX_ZIP / 1048576} MB`, 'too_large');
          ok.push({ name: f.name, data: buf });
          row.state = 'done';
          job.received = bytes;
        } catch (e) {
          row.state = 'error';
          row.error = isForbidden(e) ? '沒有權限（HTTP 403）' : isNotFound(e) ? '找不到檔案（HTTP 404）' : (e.message || String(e));
          if (isAuthFailure(e)) { job.state = 'error'; job.error = e.message; return; }
        }
        job.done = i + 1;
      }
      if (!ok.length) { job.state = 'error'; job.error = '所有附件都下載失敗。'; return; }
      // 下載期間切換了認證通道（不同身分）：不把兩個身分的檔案混在同一個 ZIP
      if (cfg.idKey !== job.idKey) { job.state = 'error'; job.error = '下載期間 TFS 登入身分已變更，請重新下載。'; job.code = 'not_permitted'; return; }
      const zip = Detail.buildZip(ok);
      job.result = { ...blobs.put(cfg.idKey, `zip:${job.id}`, zip.buffer, { mime: 'application/zip', name: zipName }), names: zip.names };
      job.state = 'done';
    })().catch((e) => { job.state = 'error'; job.error = e.message || String(e); });
    return jobView(job);
  });

  // ---- 快取管理 ----
  handle('cache.stats', async (input = {}) => {
    await config();
    if (input.checkAcl) await store.checkAcl();
    const st = await store.stats();
    return { ...st, dir: st.dir, temp: blobs.stats() };
  });

  // 清除快取：只刪除快取資料；專案別名、收藏、排序與其他偏好存在外掛儲存區，不受影響
  handle('cache.clear', async () => {
    await store.clear();
    clearMetaCache();
    verified.clear();
    listMemo.clear();
    blobs.clear();
    blobJobs.clear();
    return { ok: true, stats: await store.stats() };
  });

  // ---- 個人查詢偏好（只存在本機的外掛儲存區，不傳送到外部服務） ----
  handle('prefs.get', async () => {
    if (!orca.storage) return { supported: false, prefs: null };
    try {
      return { supported: true, prefs: (await orca.storage.get(PREFS_KEY)) ?? null };
    } catch {
      return { supported: false, prefs: null };
    }
  });

  handle('prefs.set', async (input = {}) => {
    if (!orca.storage) return { ok: false };
    const value = input && typeof input.prefs === 'object' && input.prefs ? input.prefs : null;
    // 大小上限：偏好只含名稱與條件，正常情況遠小於此
    if (!value || JSON.stringify(value).length > 200000) throw makeError('偏好資料格式不正確。', 'invalid_params');
    await orca.storage.set(PREFS_KEY, value);
    return { ok: true };
  });

  // ---- Orca 專案自動關聯 ----
  handle('orca.links.list', async (input = {}) => links.inventory({ force: Boolean(input.force) }));
  handle('orca.links.current', async (input = {}) => links.current({ force: Boolean(input.force) }));
  handle('orca.links.set', async (input = {}) => {
    const res = await links.set(input);
    try { orca.panels.post?.('orca.linksChanged', {}); } catch { /* 面板未開啟 */ }
    return res;
  });
  if (typeof orca.events?.on === 'function' && links.supported()) {
    orca.events.on('workspace.changed', ({ context } = {}) => {
      if (!links.workspaceChanged(context)) return;
      try { orca.panels.post?.('orca.workspaceChanged', { workspaceId: context?.workspaceId || '' }); } catch { /* 面板未開啟 */ }
    });
  }

  handle('tfs.createWorkItem', async (input = {}) => {
    const cfg = await ctx();
    const targetProject = String(input.project || cfg.project || '').trim();
    if (!targetProject || targetProject === '__ALL__') {
      throw makeError('請選擇要建立工項的目標專案。', 'invalid_params');
    }

    const type = input.type === 'Bug' ? 'Bug' : 'Task';
    const title = String(input.title || '').trim();
    if (!title) {
      throw makeError('請輸入工項標題。', 'invalid_params');
    }

    const patch = [
      { op: 'add', path: '/fields/System.Title', value: title }
    ];

    const descText = String(input.description || '').trim();
    if (descText) {
      const htmlDesc = descText
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\n/g, '<br/>');
      if (type === 'Bug') {
        patch.push({ op: 'add', path: '/fields/Microsoft.VSTS.TCM.ReproSteps', value: htmlDesc });
      }
      patch.push({ op: 'add', path: '/fields/System.Description', value: htmlDesc });
    }

    if (input.priority !== undefined && input.priority !== null && input.priority !== '') {
      const prio = Number(input.priority);
      if (Number.isInteger(prio) && prio >= 1 && prio <= 4) {
        patch.push({ op: 'add', path: '/fields/Microsoft.VSTS.Common.Priority', value: prio });
      }
    }

    if (input.areaPath && String(input.areaPath).trim()) {
      patch.push({ op: 'add', path: '/fields/System.AreaPath', value: String(input.areaPath).trim() });
    }

    if (input.iterationPath && String(input.iterationPath).trim()) {
      patch.push({ op: 'add', path: '/fields/System.IterationPath', value: String(input.iterationPath).trim() });
    }

    if (input.assignToMe) {
      try {
        const conn = await fetchConnectionData(cfg);
        const userName = conn?.authenticatedUser?.providerDisplayName || conn?.authenticatedUser?.customDisplayName;
        if (userName) {
          patch.push({ op: 'add', path: '/fields/System.AssignedTo', value: userName });
        }
      } catch (e) {
        orca.log(`Unable to resolve current TFS user for assignToMe: ${e.message}`);
      }
    }

    const created = await tfsRequest(
      cfg,
      `${encodeURIComponent(targetProject)}/_apis/wit/workitems/$${type}?api-version=${encodeURIComponent(cfg.apiVersion)}`,
      {
        method: 'POST',
        body: patch,
        contentType: 'application/json-patch+json'
      }
    );

    const { projectMap } = await fetchProjectsCatalog(cfg, false).catch(() => ({ projectMap: cachedProjectMap }));
    const normalized = normalizeWorkItem(cfg, created, projectMap);
    // 快取：記錄新建立的工項，舊的清單快取顯示時會標示需重新整理
    await writeOverlay(cfg, normalized, 'created').catch(() => {});
    orca.host.call('notifications.show', {
      title: `已建立 TFS ${normalized.type} #${normalized.id} (${normalized.projectLabel})`,
      body: normalized.title
    }).catch(() => {});

    return { item: normalized };
  });

  handle('tfs.updateWorkItem', async (input = {}) => {
    const cfg = await ctx();
    const id = Number(input.id);
    if (!Number.isInteger(id) || id <= 0) {
      throw makeError('無效的工項 ID。', 'invalid_params');
    }

    const patch = [];
    if (typeof input.state === 'string' && input.state.trim()) {
      patch.push({ op: 'add', path: '/fields/System.State', value: input.state.trim() });
    }
    if (typeof input.comment === 'string' && input.comment.trim()) {
      const htmlComment = input.comment
        .trim()
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\n/g, '<br/>');
      patch.push({ op: 'add', path: '/fields/System.History', value: htmlComment });
    }

    if (patch.length === 0) {
      throw makeError('沒有需要更新的欄位。', 'invalid_params');
    }

    const updated = await tfsRequest(
      cfg,
      `_apis/wit/workitems/${id}?api-version=${encodeURIComponent(cfg.apiVersion)}`,
      {
        method: 'PATCH',
        body: patch,
        contentType: 'application/json-patch+json'
      }
    );

    const { projectMap } = await fetchProjectsCatalog(cfg, false).catch(() => ({ projectMap: cachedProjectMap }));
    const item = normalizeWorkItem(cfg, updated, projectMap);
    // 快取：更新後的內容覆蓋舊的清單快取與詳情快取
    await writeOverlay(cfg, item, 'updated').catch(() => {});
    return { item };
  });

  handle('tfs.listCurrentAgents', async () => {
    const [ctx, res] = await Promise.all([
      orca.host.call('workspace.readContext').catch(() => null),
      orca.host.call('agents.list').catch(() => ({ agents: [] }))
    ]);
    const agents = (res?.agents || []).filter((a) => Boolean(a.terminalId));
    return {
      workspaceName: ctx?.displayName || '',
      agents
    };
  });

  // 工項內容（派送給 Agent／聊天共用）：清單不含說明欄位時向 TFS 讀取，取得失敗就略過
  async function buildWorkItemBrief(cfg, input) {
    let descSrc = input.reproSteps || input.description || '';
    if (!descSrc && Number(input.id) > 0 && !input.descriptionLoaded) {
      const raw = await tfsRequest(cfg, `_apis/wit/workitems/${Number(input.id)}?fields=${encodeURIComponent('System.Description,Microsoft.VSTS.TCM.ReproSteps')}&api-version=${encodeURIComponent(cfg.apiVersion)}`).catch(() => null);
      descSrc = raw?.fields?.['Microsoft.VSTS.TCM.ReproSteps'] || raw?.fields?.['System.Description'] || '';
    }
    const cleanDesc = stripHtml(descSrc);
    const { markdown: markdownDesc, images } = descriptionMarkdown(descSrc, { baseUrl: input.webUrl || `${cfg.tfsUrl.replace(/\/+$/, '')}/` });
    const projPart = input.projectLabel
      ? `${input.projectLabel}${input.projectName && input.projectLabel !== input.projectName ? ` (${input.projectName})` : ''}`
      : '';
    // 上層路徑（需求 > 工作 ...），取得失敗就略過
    const ancestors = await fetchWorkItemAncestors(cfg, input.id).catch(() => []);
    const ancestorText = ancestors
      .slice()
      .reverse()
      .map((p) => `${p.type} #${p.id} ${p.title}`)
      .join(' > ');
    return { cleanDesc, markdownDesc, images, projPart, ancestorText };
  }

  // 終端機用：單行文字，避免換行被終端機當成 Enter 而提前送出（v1.7 格式，不變）
  function terminalDraftOf(input, b) {
    const singleLineDesc = b.cleanDesc.replace(/\s*\n+\s*/g, ' | ').slice(0, 1500);
    return [
      `Azure DevOps ${input.type || 'Task'} #${input.id}`,
      b.projPart ? `專案：${b.projPart}` : '',
      b.ancestorText ? `上層：${b.ancestorText}` : '',
      `標題：${input.title || ''}`,
      input.state ? `狀態：${input.state}` : '',
      singleLineDesc ? `說明：${singleLineDesc}` : '',
      '請先閱讀並理解以上工項，等我確認後再開始動手。'
    ].filter(Boolean).join('；').slice(0, 4000);
  }

  // 開新的 CLI（v1.7 流程）：不帶 prompt 啟動（帶 prompt 時 Orca 會自動送出），待 CLI 就緒後只輸入文字、不按 Enter
  async function launchCliWithDraft({ workspaceId, agent, text }) {
    const res = await orca.host.call('agent.launch', { workspaceId, agent });
    // agent.launch 是在背景開啟分頁，不會自動切換；先切過去讓使用者看到 CLI 正在啟動
    await focusTerminal(orca, res.terminalId);
    await waitForAgentReady(orca, workspaceId, res.terminalId);
    await sendTextToTerminal(orca, res.terminalId, text).catch((err) => {
      throw makeError(`已開啟新的 CLI，但無法將工項內容放入輸入框，請到該終端機手動貼上。（${err?.message || err}）`);
    });
    return { terminalId: res.terminalId };
  }

  // v1.8.0：傳送至聊天（新聊天、新 Claude／Codex CLI、既有聊天）。舊的 tfs.launchAgent 保留不變
  const briefCache = new Map();
  const chat = createChatDispatch(orca, {
    cli: orcaCli,
    getTfsUrl: async () => (await loadConfig(orca)).tfsUrl,
    links,
    loadBrief: async (raw, { detail = true } = {}) => {
      // 有自訂名稱時，工項資訊的「專案」以自訂名稱顯示（原始名稱放括號）
      const input = raw.projectAlias ? { ...raw, projectLabel: String(raw.projectAlias) } : raw;
      if (!detail) {
        const projPart = input.projectLabel && input.projectLabel !== input.projectName ? `${input.projectLabel} (${input.projectName})` : '';
        return { cleanDesc: '', projPart, ancestorText: '' };
      }
      // 預覽與送出常在幾秒內連續呼叫：同一工項的描述與上層路徑短暫重複使用，避免重複呼叫 TFS。
      // 依 Collection 與登入身分分開（換帳號或換 Collection 不會用到前一身分的內容）
      const cfg = await ctx();
      const key = `${urlKey(cfg.tfsUrl)}|${cfg.idKey || cfg.authMode}|${input.id}|${input.descriptionLoaded ? 1 : 0}|${sha256(JSON.stringify([input.description || '', input.reproSteps || '', input.webUrl || '']))}|${input.projectLabel || ''}`;
      const hit = briefCache.get(key);
      if (hit && Date.now() - hit.at < 60000) return hit.brief;
      const brief = await buildWorkItemBrief(cfg, input);
      briefCache.set(key, { at: Date.now(), brief });
      if (briefCache.size > 50) briefCache.delete(briefCache.keys().next().value);
      return brief;
    },
    launchCli: launchCliWithDraft,
    sendTerminal: ({ terminalId, text }) => sendTextToTerminal(orca, terminalId, text),
    findWorkspaceOfTerminal: (terminalId) => findWorkspaceOfTerminal(orca, terminalId)
  });
  chat.register(handle);

  // 把工項內容「放進」Agent 的輸入框但不送出，由使用者確認後自行按 Enter。
  // 有指定現有終端機就送給它；否則開新的 CLI。（v1.7 介面，保留相容）
  handle('tfs.launchAgent', async (input = {}) => {
    const cfg = await ctx();
    const draftPrompt = terminalDraftOf(input, await buildWorkItemBrief(cfg, input));

    // 送給現有 Agent。下拉選單是打開工項時載入的，使用者之後可能把那個 Agent 關掉；
    // 終端機已不存在時改走下方「開新的 CLI」
    let staleNote = '';
    if (input.terminalId) {
      try {
        await sendTextToTerminal(orca, input.terminalId, draftPrompt);
        const ctx = await orca.host.call('workspace.readContext').catch(() => null);
        return {
          ok: true,
          mode: 'existing',
          terminalId: input.terminalId,
          workspaceName: ctx?.displayName || '目前視窗',
          agent: '目前視窗的 Agent'
        };
      } catch (err) {
        const gone = err.code === 'terminal_gone' || !(await findWorkspaceOfTerminal(orca, input.terminalId));
        if (!gone) throw err;
        staleNote = '原本選的 Agent 已關閉，改開新的 CLI；';
      }
    }

    // 依工項所屬的 TFS 專案／Repo 找對應的 Orca 工作區，再開新的 CLI
    const target = await resolveTargetWorkspace(orca, {
      tfsUrl: cfg.tfsUrl,
      item: input,
      fetchLinkedRepos: (id) => fetchLinkedRepos(cfg, id)
    });
    const agentName = String(input.agent || cfg.defaultAgent || 'claude').trim();
    const res = await launchCliWithDraft({ workspaceId: target.workspace.id, agent: agentName, text: draftPrompt });

    return {
      ok: true,
      mode: 'new',
      terminalId: res.terminalId,
      workspaceName: describeWorkspace(target.workspace),
      matchReason: `${staleNote}${target.reason}`,
      agent: agentName
    };
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 工項連結的 Git Repo（Commit / 分支 / PR），回傳 [{ project, repo }]（小寫），依連結次數多寡排序
async function fetchLinkedRepos(cfg, id) {
  const apiVersion = encodeURIComponent(cfg.apiVersion);
  const item = await tfsRequest(cfg, `_apis/wit/workitems/${encodeURIComponent(id)}?$expand=relations&api-version=${apiVersion}`);
  const repos = [];
  for (const repoId of linkedRepoIdsFromRelations(item?.relations)) {
    const repo = await tfsRequest(cfg, `_apis/git/repositories/${encodeURIComponent(repoId)}?api-version=${apiVersion}`).catch(() => null);
    if (repo?.name) {
      repos.push({ project: String(repo.project?.name || '').toLowerCase(), repo: String(repo.name).toLowerCase() });
    }
  }
  return repos;
}

// 等 Agent CLI 進入可輸入狀態（waiting / done）；偵測不到時最多等 timeoutMs 後仍繼續
async function waitForAgentReady(orca, workspaceId, terminalId, timeoutMs = 15000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    let res = await orca.host.call('agents.list', { workspaceId }).catch(() => null);
    if (!res) res = await orca.host.call('agents.list', {}).catch(() => null);
    const agent = (res?.agents || []).find((a) => a.terminalId === terminalId);
    if (agent && (agent.state === 'waiting' || agent.state === 'done')) {
      await sleep(800); // 讓輸入框完成渲染
      return true;
    }
    await sleep(500);
  }
  return false;
}

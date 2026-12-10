import { tfsRequestWindows } from './windows-auth.mjs';
import http from 'node:http';
import https from 'node:https';
import { resolveTargetWorkspace, describeWorkspace, linkedRepoIdsFromRelations } from './workspace-target.mjs';
import { sendTextToTerminal, findWorkspaceOfTerminal, focusTerminal } from './terminal-input.mjs';
import { normalizeListInput, buildWiql, classifyTypeStates, HIDDEN_TYPES } from './query.mjs';
import { createOrcaLinks } from './orca-links.mjs';
import * as Aliases from './project-aliases.mjs';

const SECRET_PAT_KEY = 'tfs_pat';
const PREFS_KEY = 'panelPrefs.v2';

// 依「專案 + 工項類型」取得該類型 workflow 的狀態清單與分類（category）
// category：Proposed / InProgress / Resolved / Completed / Removed（TFS 2018u2+）；舊版沒有則為 null
const cachedTypeStates = new Map(); // key -> [{ name, category }]

async function fetchTypeStateMeta(cfg, project, wiType) {
  const proj = String(project || cfg.project || '').trim();
  const type = String(wiType || '').trim();
  if (!proj || !type) return [];

  const cacheKey = `${cfg.tfsUrl}|${proj}|${type}|${cfg.apiVersion}`;
  const cached = cachedTypeStates.get(cacheKey);
  if (cached && cached.length > 0) return cached;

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
  } catch {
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

  if (states.length > 0) cachedTypeStates.set(cacheKey, states);
  return states;
}

async function fetchWorkItemTypeStates(cfg, project, wiType) {
  return (await fetchTypeStateMeta(cfg, project, wiType)).map((s) => s.name);
}

// ---- 工項類型、狀態、人員、路徑、標籤：一律向 TFS 動態取得，不寫死清單 ----
const META_TTL_MS = 10 * 60 * 1000;
const TYPE_PROJECT_CAP = 60;   // 讀取工項類型的專案數上限（每個專案 1～2 個請求）
const STATE_PROJECT_CAP = 8;   // 讀取狀態分類的專案數上限（每個專案 × 類型 1 個請求）
const PATH_PROJECT_CAP = 30;   // Iteration／Area／標籤選項的專案數上限
const metaCache = new Map();   // key -> { at, value }

async function cached(key, ttl, load) {
  const hit = metaCache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = await load();
  metaCache.set(key, { at: Date.now(), value });
  return value;
}

function clearMetaCache() {
  metaCache.clear();
  cachedTypeStates.clear();
}

// TFS 回傳的類型顏色可能是 RRGGBB 或 AARRGGBB（實測地端 TFS 為 FFCC293D）
const hexColor = (c) => {
  const v = String(c || '').trim().replace(/^#/, '');
  if (/^[0-9a-f]{8}$/i.test(v)) return `#${v.slice(2)}`;
  return /^[0-9a-f]{6}$/i.test(v) ? `#${v}` : '';
};

/**
 * 專案的工項類型：workitemtypes（名稱、顏色、是否停用）＋ workitemtypecategories 的 Microsoft.HiddenCategory。
 * 類別端點取不到時，以常見的隱藏類型名稱判斷。
 */
async function fetchProjectTypeMeta(cfg, project) {
  return cached(`types|${cfg.tfsUrl}|${project}|${cfg.apiVersion}`, META_TTL_MS, async () => {
    const api = encodeURIComponent(cfg.apiVersion);
    const res = await tfsRequest(cfg, `${encodeURIComponent(project)}/_apis/wit/workitemtypes?api-version=${api}`);
    const all = (res?.value || [])
      .filter((t) => !t.isDisabled)
      .map((t) => ({ name: String(t.name || '').trim(), color: hexColor(t.color) }))
      .filter((t) => t.name);
    let hidden = null;
    try {
      const cats = await tfsRequest(cfg, `${encodeURIComponent(project)}/_apis/wit/workitemtypecategories?api-version=${api}`);
      const h = (cats?.value || []).find((c) => c.referenceName === 'Microsoft.HiddenCategory');
      if (h) hidden = new Set((h.workItemTypes || []).map((t) => String(t.name || '').trim()));
    } catch {
      // 舊版或權限不足：改用名稱判斷
    }
    const isHidden = (n) => (hidden ? hidden.has(n) : HIDDEN_TYPES.has(n));
    return { types: all.filter((t) => !isHidden(t.name)), hidden: all.filter((t) => isHidden(t.name)).map((t) => t.name) };
  });
}

// 要讀取中繼資料的專案：查詢指定的專案；全部專案時用專案目錄（預設專案優先）。超過上限時標示 partial。
function metaProjects(cfg, projects, catalog, cap) {
  const names = [];
  const add = (n) => { if (n && !names.includes(n)) names.push(n); };
  if (projects && projects.length) projects.forEach(add);
  else {
    if (cfg.project && (catalog || []).some((p) => p.name === cfg.project)) add(cfg.project);
    for (const p of catalog || []) add(p.name);
  }
  return { list: names.slice(0, cap), total: names.length, partial: names.length > cap };
}

/** 多個專案的工項類型合併去重：{ types: [{ name, color, projects }], hidden: string[], byProject: Map } */
async function collectTypes(cfg, projectNames) {
  const byProject = new Map();
  const errors = [];
  await mapLimit(projectNames, 6, async (p) => {
    try { byProject.set(p, await fetchProjectTypeMeta(cfg, p)); } catch (e) { errors.push({ project: p, message: e.message }); }
  });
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
  return { types: [...types.values()], hidden: [...hidden], byProject, errors };
}

/**
 * 各工項類型的狀態分類（跨專案合併）：
 *   stateInfo: Map<類型, { closed, open }>（給 WIQL）
 *   states: [{ name, category, closed, types }]（給篩選選單，名稱去重）
 */
async function collectStates(cfg, wantedTypes, byProject, projectNames) {
  const pairs = [];
  for (const p of projectNames) {
    const m = byProject.get(p);
    const visible = m ? m.types.map((t) => t.name) : [];
    const list = wantedTypes.length ? wantedTypes.filter((t) => !m || visible.includes(t)) : visible;
    for (const t of list) pairs.push([p, t]);
  }
  const stateInfo = new Map();
  const states = new Map();
  await mapLimit(pairs, 6, async ([p, t]) => {
    const meta = await fetchTypeStateMeta(cfg, p, t).catch(() => []);
    if (!meta.length) return;
    const info = stateInfo.get(t) || { closed: [], open: [] };
    for (const st of classifyTypeStates(meta)) {
      const closed = st.closed;
      const bucket = closed ? info.closed : info.open;
      if (!bucket.includes(st.name)) bucket.push(st.name);
      const prev = states.get(st.name);
      if (!prev) states.set(st.name, { name: st.name, category: st.category, closed, types: [t] });
      else {
        if (closed) prev.closed = true;
        if (!prev.types.includes(t)) prev.types.push(t);
      }
    }
    stateInfo.set(t, info);
  });
  const ORDER = { Proposed: 0, InProgress: 1, Resolved: 2, Completed: 3, Removed: 4 };
  const list = [...states.values()].sort((a, b) => (ORDER[a.category] ?? 1.5) - (ORDER[b.category] ?? 1.5));
  return { stateInfo, states: list };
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
  return cached(`people|${cfg.tfsUrl}|${text.toLowerCase()}`, 5 * 60 * 1000, async () => {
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
  });
}

// 目前登入者。connectionData 在 TFS 上只有預覽版 API，帶 api-version=5.0 會被拒絕（HTTP 400）；
// 與 PR 外掛相同，不帶 api-version 呼叫
function fetchConnectionData(cfg) {
  return tfsRequest(cfg, '_apis/connectionData?connectOptions=1&lastChangeId=-1&lastChangeId64=-1');
}

// ---- Iteration／Area 路徑（classificationnodes）----
async function fetchPaths(cfg, project, kind) {
  const group = kind === 'areas' ? 'Areas' : 'Iterations';
  return cached(`paths|${cfg.tfsUrl}|${project}|${group}`, META_TTL_MS, async () => {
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
  });
}

// ---- 標籤：wit/tags（Azure DevOps Server 2019+）；舊版改用 tagging 端點 ----
async function fetchTags(cfg, project, projectId) {
  return cached(`tags|${cfg.tfsUrl}|${project}`, META_TTL_MS, async () => {
    try {
      const res = await tfsRequest(cfg, `${encodeURIComponent(project)}/_apis/wit/tags?api-version=5.0-preview.1`);
      return { source: 'wit', tags: (res?.value || []).map((t) => String(t.name || '').trim()).filter(Boolean) };
    } catch (e) {
      if (!projectId || !/HTTP (400|404)/.test(e.message || '')) throw e;
    }
    const res = await tfsRequest(cfg, `_apis/tagging/scopes/${encodeURIComponent(projectId)}/tags?api-version=1.0`);
    return { source: 'tagging', tags: (res?.value || []).filter((t) => t.active !== false).map((t) => String(t.name || '').trim()).filter(Boolean) };
  });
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

let cachedProjectKey = '';
let cachedProjects = []; // [{ name, description, label }]
let cachedProjectMap = new Map(); // name -> { name, description, label }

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
    pat: pat || ''
  };
}

function normalizeAuthMode(mode) {
  return mode === 'windows' ? 'windows' : 'pat';
}

// Windows 整合驗證失敗後，短時間內直接走 PAT，避免每個請求都多跑一次失敗的 Windows 驗證
const WINDOWS_AUTH_RETRY_MS = 5 * 60 * 1000;
const windowsAuthFailedAt = new Map(); // tfsUrl -> timestamp

// 依設定的認證方式送出請求；Windows 驗證失敗時，若有 PAT 就自動改用 PAT
async function tfsRequest(config, relativePath, options = {}) {
  if (config.authMode !== 'windows') {
    const res = await tfsRequestPat(config, relativePath, options);
    config.authUsed = 'pat';
    return res;
  }

  const failedAt = windowsAuthFailedAt.get(config.tfsUrl) || 0;
  const skipWindows = Boolean(config.pat) && Date.now() - failedAt < WINDOWS_AUTH_RETRY_MS;
  if (!skipWindows) {
    try {
      const res = await tfsRequestWindows(config, relativePath, options);
      windowsAuthFailedAt.delete(config.tfsUrl);
      config.authUsed = 'windows';
      return res;
    } catch (err) {
      if (!(err.fallbackToPat && config.pat)) throw err;
      windowsAuthFailedAt.set(config.tfsUrl, Date.now());
    }
  }
  const res = await tfsRequestPat(config, relativePath, options);
  config.authUsed = 'pat';
  return res;
}

function tfsRequestPat(config, relativePath, { method = 'GET', body = null, contentType = 'application/json' } = {}) {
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
    const headers = {
      Authorization: `Basic ${authToken}`,
      Accept: 'application/json',
      'User-Agent': 'Orca-TFS-WorkItems/1.1.0'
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
      timeout: 20000
    };

    if (isHttps && config.allowInsecureTls) {
      reqOptions.rejectUnauthorized = false;
    }

    const req = transport.request(reqOptions, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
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
          reject(makeError(`TFS 驗證失敗 (HTTP ${res.statusCode})：請確認 PAT 是否正確、未過期，且具備 Work Items (Read & Write) 權限。`, 'not_permitted'));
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

async function fetchProjectsCatalog(cfg, forceRefresh = false) {
  const cacheKey = `${cfg.tfsUrl}|${cfg.apiVersion}|${cfg.allowInsecureTls}`;
  if (!forceRefresh && cachedProjectKey === cacheKey && cachedProjects.length > 0) {
    return { projects: cachedProjects, projectMap: cachedProjectMap };
  }

  const data = await tfsRequest(cfg, `_apis/projects?$top=500&api-version=${encodeURIComponent(cfg.apiVersion)}`);
  const list = (data?.value || []).map((p) => {
    const name = String(p.name || '').trim();
    const desc = String(p.description || '').replace(/\s+/g, ' ').trim();
    // Prefer description (truncated to 20 chars) as primary display label instead of cryptic code like pj2014
    const label = truncateText(desc, 20) || name;
    return {
      id: p.id,
      name,
      description: desc,
      label
    };
  });

  list.sort((a, b) => a.label.localeCompare(b.label, 'zh-Hant'));
  cachedProjectKey = cacheKey;
  cachedProjects = list;
  cachedProjectMap = new Map(list.map((p) => [p.name, p]));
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

function stripHtml(html) {
  if (!html) return '';
  return String(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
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

export default function activate(orca) {
  orca.log('TFS Work Items worker activated.');

  // Orca 專案自動關聯（Host 不支援時 supported() 為 false，面板會隱藏相關功能）
  const links = createOrcaLinks(orca, {
    getTfsUrl: async () => (await loadConfig(orca)).tfsUrl,
    listTfsProjects: async () => (await fetchProjectsCatalog(await loadConfig(orca), false)).projects
  });

  orca.panels.handle('tfs.getConfig', async () => {
    const cfg = await loadConfig(orca);
    return {
      tfsUrl: cfg.tfsUrl,
      project: cfg.project,
      apiVersion: cfg.apiVersion,
      allowInsecureTls: cfg.allowInsecureTls,
      defaultAgent: cfg.defaultAgent,
      authMode: cfg.authMode,
      maxLoadedItems: cfg.maxLoadedItems,
      hasPat: Boolean(cfg.pat),
      orcaLinksSupported: links.supported()
    };
  });

  orca.panels.handle('tfs.saveConfig', async (input = {}) => {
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
    if (typeof input.pat === 'string' && input.pat.trim()) {
      await orca.secrets.set(SECRET_PAT_KEY, input.pat.trim());
    }
    windowsAuthFailedAt.clear();
    cachedProjectKey = '';
    clearMetaCache();
    links.invalidate();
    const cfg = await loadConfig(orca);
    return {
      ok: true,
      hasPat: Boolean(cfg.pat)
    };
  });

  orca.panels.handle('tfs.clearPat', async () => {
    await orca.secrets.delete(SECRET_PAT_KEY);
    return { ok: true };
  });

  orca.panels.handle('tfs.testConnection', async (input) => {
    const baseCfg = await loadConfig(orca);
    const cfg = {
      ...baseCfg,
      ...(input?.tfsUrl !== undefined ? { tfsUrl: normalizeBaseUrl(input.tfsUrl) } : {}),
      ...(input?.apiVersion ? { apiVersion: String(input.apiVersion).trim() } : {}),
      ...(typeof input?.allowInsecureTls === 'boolean' ? { allowInsecureTls: input.allowInsecureTls } : {}),
      ...(input?.authMode ? { authMode: normalizeAuthMode(input.authMode) } : {}),
      ...(input?.pat ? { pat: String(input.pat).trim() } : {})
    };

    windowsAuthFailedAt.clear(); // 測試連線時一定重新嘗試 Windows 驗證
    const { projects } = await fetchProjectsCatalog(cfg, true);
    return {
      ok: true,
      projects: await withAliases(cfg, projects),
      authMode: cfg.authMode,
      authUsed: cfg.authUsed || cfg.authMode
    };
  });

  orca.panels.handle('tfs.listProjects', async (input = {}) => {
    const cfg = await loadConfig(orca);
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
      const { store, ...rest } = await fn(await readAliasStore());
      await orca.storage.set(Aliases.ALIASES_KEY, store);
      return rest;
    });
    aliasWrite = run.catch(() => {});
    return run;
  }
  // Collection 識別：connectionData.instanceId（Collection 的 ID）；取不到時只用網址
  async function currentCollection(cfg) {
    const id = await cached(`collection|${cfg.tfsUrl}|${cfg.authMode}`, 24 * 60 * 60 * 1000, async () => {
      const conn = await fetchConnectionData(cfg);
      return String(conn?.instanceId || '');
    }).catch(() => '');
    return { id, url: cfg.tfsUrl };
  }
  async function withAliases(cfg, projects) {
    const store = await readAliasStore();
    if (!store.entries.length) return projects.map((p) => ({ ...p, alias: '' }));
    return Aliases.applyAliases(projects, store, await currentCollection(cfg));
  }
  async function aliasContext() {
    const cfg = await loadConfig(orca);
    const { projects } = await fetchProjectsCatalog(cfg, false);
    return { cfg, projects, coll: await currentCollection(cfg) };
  }

  orca.panels.handle('aliases.set', async (input = {}) => {
    const { cfg, projects, coll } = await aliasContext();
    const res = await updateAliasStore((store) => Aliases.setAliases(store, coll, projects, input.changes));
    return { ...res, projects: await withAliases(cfg, projects) };
  });

  orca.panels.handle('aliases.export', async () => {
    const { projects, coll } = await aliasContext();
    return Aliases.exportAliases(await readAliasStore(), coll, projects);
  });

  orca.panels.handle('aliases.previewImport', async (input = {}) => {
    const { projects, coll } = await aliasContext();
    try {
      return Aliases.previewImport(await readAliasStore(), coll, projects, input.data);
    } catch (e) {
      throw makeError(e.message, 'invalid_params');
    }
  });

  orca.panels.handle('aliases.applyImport', async (input = {}) => {
    const { cfg, projects, coll } = await aliasContext();
    let res;
    try {
      res = await updateAliasStore((store) => Aliases.applyImport(store, coll, projects, input.data, {
        conflict: input.conflict === 'replace' ? 'replace' : 'keep',
        exclude: Array.isArray(input.exclude) ? input.exclude : []
      }));
    } catch (e) {
      throw e.code ? e : makeError(e.message, 'invalid_params');
    }
    return { ...res, projects: await withAliases(cfg, projects) };
  });

  orca.panels.handle('tfs.getWorkItemTypeStates', async (input = {}) => {
    const cfg = await loadConfig(orca);
    const states = await fetchWorkItemTypeStates(cfg, input.project, input.type);
    return { states };
  });

  orca.panels.handle('tfs.getWorkItemAncestors', async (input = {}) => {
    const id = Number(input.id);
    if (!Number.isInteger(id) || id <= 0) {
      throw makeError('缺少有效的工項 ID。', 'invalid_params');
    }
    const cfg = await loadConfig(orca);
    const ancestors = await fetchWorkItemAncestors(cfg, id);
    return { ancestors };
  });

  // 篩選選項：依查詢的專案動態取得工項類型與狀態（跨專案合併、去重），不寫死類型
  orca.panels.handle('tfs.listFilterOptions', async (input = {}) => {
    const cfg = await loadConfig(orca);
    const { projects } = await fetchProjectsCatalog(cfg, false).catch(() => ({ projects: cachedProjects }));
    const wanted = Array.isArray(input.projects) ? input.projects.map(String).filter(Boolean) : [];
    const typeScope = metaProjects(cfg, wanted, projects, TYPE_PROJECT_CAP);
    const t = await collectTypes(cfg, typeScope.list);
    const selTypes = Array.isArray(input.types) ? input.types.map(String).filter(Boolean) : [];
    const stateScope = metaProjects(cfg, typeScope.list, projects, STATE_PROJECT_CAP);
    const st = await collectStates(cfg, selTypes, t.byProject, stateScope.list);
    t.types.sort((a, b) => b.projects - a.projects || a.name.localeCompare(b.name, 'zh-Hant'));
    return {
      types: t.types,
      states: st.states,
      hiddenTypes: t.hidden,
      projectCount: typeScope.total,
      typeProjects: typeScope.list.length,
      stateProjects: stateScope.list,
      partial: typeScope.partial || typeScope.list.length > stateScope.list.length,
      errors: t.errors
    };
  });

  // 人員搜尋（指派對象、建立者）：輸入至少 2 個字才向 TFS 查詢，最多 20 筆
  orca.panels.handle('tfs.searchPeople', async (input = {}) => {
    const cfg = await loadConfig(orca);
    return searchPeople(cfg, input.text);
  });

  // 目前登入者（顯示用；查詢條件一律用 WIQL 的 @Me）
  orca.panels.handle('tfs.getMe', async () => {
    const cfg = await loadConfig(orca);
    return cached(`me|${cfg.tfsUrl}|${cfg.authMode}`, META_TTL_MS, async () => {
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

  // Iteration／Area 路徑選項
  orca.panels.handle('tfs.listPaths', async (input = {}) => {
    const cfg = await loadConfig(orca);
    const kind = input.kind === 'areas' ? 'areas' : 'iterations';
    const { projects } = await fetchProjectsCatalog(cfg, false).catch(() => ({ projects: cachedProjects }));
    const wanted = Array.isArray(input.projects) ? input.projects.map(String).filter(Boolean) : [];
    const scope = metaProjects(cfg, wanted, projects, PATH_PROJECT_CAP);
    const out = [];
    const errors = [];
    await mapLimit(scope.list, 6, async (p) => {
      try { out.push({ project: p, paths: await fetchPaths(cfg, p, kind) }); } catch (e) { errors.push({ project: p, message: e.message }); }
    });
    out.sort((a, b) => scope.list.indexOf(a.project) - scope.list.indexOf(b.project));
    return { kind, projects: out, partial: scope.partial, projectCount: scope.total, errors };
  });

  // 標籤選項；伺服器不提供標籤清單時回傳 supported:false（面板改為直接輸入標籤）
  orca.panels.handle('tfs.listTags', async (input = {}) => {
    const cfg = await loadConfig(orca);
    const { projects } = await fetchProjectsCatalog(cfg, false).catch(() => ({ projects: cachedProjects }));
    const wanted = Array.isArray(input.projects) ? input.projects.map(String).filter(Boolean) : [];
    const scope = metaProjects(cfg, wanted, projects, PATH_PROJECT_CAP);
    const tags = new Map();
    const errors = [];
    let ok = 0;
    await mapLimit(scope.list, 6, async (p) => {
      try {
        const r = await fetchTags(cfg, p, projects.find((x) => x.name === p)?.id);
        ok++;
        for (const t of r.tags) if (!tags.has(t.toLowerCase())) tags.set(t.toLowerCase(), t);
      } catch (e) {
        errors.push({ project: p, message: e.message });
      }
    });
    return {
      supported: ok > 0 || scope.list.length === 0,
      tags: [...tags.values()].sort((a, b) => a.localeCompare(b, 'zh-Hant')),
      partial: scope.partial,
      errors
    };
  });

  orca.panels.handle('tfs.listWorkItems', async (input = {}) => {
    const cfg = await loadConfig(orca);
    const { projects, projectMap } = await fetchProjectsCatalog(cfg, false).catch(() => ({
      projects: cachedProjects,
      projectMap: cachedProjectMap
    }));

    const q = normalizeListInput(input, cfg);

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
        if (!/HTTP 40[34]/.test(err.message || '')) throw err;
        notFound = true;
      }
      const found = item ? [normalizeWorkItem(cfg, item, projectMap)] : [];
      return { items: found, projects: await withAliases(cfg, projects), total: found.length, loaded: found.length, truncated: false, exactId: targetId, notFound };
    }

    // 類型與狀態分類依查詢的專案動態取得（類型不限時排除各專案的隱藏類型）
    const typeScope = metaProjects(cfg, q.projects, projects, TYPE_PROJECT_CAP);
    const typeMeta = await collectTypes(cfg, typeScope.list);
    let stateInfo = new Map();
    if (!q.states.length && q.stateMode !== 'all') {
      const stateScope = metaProjects(cfg, typeScope.list, projects, STATE_PROJECT_CAP);
      stateInfo = (await collectStates(cfg, q.types, typeMeta.byProject, stateScope.list)).stateInfo;
    }
    const query = buildWiql(q, stateInfo, { hiddenTypes: typeMeta.hidden });

    // 單一專案用專案層級端點；多個或全部專案用 Collection 層級端點
    const wiqlPath = q.projects.length === 1
      ? `${encodeURIComponent(q.projects[0])}/_apis/wit/wiql?$top=${WIQL_MAX_IDS}&api-version=${encodeURIComponent(cfg.apiVersion)}`
      : `_apis/wit/wiql?$top=${WIQL_MAX_IDS}&api-version=${encodeURIComponent(cfg.apiVersion)}`;

    const wiqlRes = await tfsRequest(cfg, wiqlPath, {
      method: 'POST',
      body: { query }
    });

    // WIQL 在伺服器端依選擇的欄位排序，所以截斷時留下的是「全部符合工項」排序後的前 N 筆
    const ids = (wiqlRes?.workItems || []).map((w) => w.id);
    const total = ids.length;
    // 恰好等於查詢上限，代表實際可能更多（伺服器已在上限截斷）
    const queryLimitReached = total >= WIQL_MAX_IDS;
    const base = { projects: await withAliases(cfg, projects), sort: q.sort, stateMode: q.stateMode, sortedBy: 'server', filteredBy: 'server' };
    if (total === 0) {
      return { ...base, items: [], total: 0, loaded: 0, truncated: false };
    }

    const loadIds = ids.slice(0, cfg.maxLoadedItems);
    const chunks = [];
    for (let i = 0; i < loadIds.length; i += WORK_ITEMS_BATCH) chunks.push(loadIds.slice(i, i + WORK_ITEMS_BATCH));
    const batches = await mapLimit(chunks, DETAIL_CONCURRENCY, (chunk) =>
      tfsRequest(
        cfg,
        `_apis/wit/workitems?ids=${chunk.join(',')}&fields=${encodeURIComponent(WORK_ITEM_FIELDS)}&api-version=${encodeURIComponent(cfg.apiVersion)}`
      )
    );

    const byId = new Map();
    for (const batchRes of batches) {
      for (const item of batchRes?.value || []) byId.set(item.id, normalizeWorkItem(cfg, item, projectMap));
    }
    const ordered = loadIds.map((id) => byId.get(id)).filter(Boolean);
    return {
      ...base,
      items: ordered,
      total,
      loaded: ordered.length,
      limit: cfg.maxLoadedItems,
      truncated: total > ordered.length || queryLimitReached,
      ...(queryLimitReached ? { queryLimitReached: true } : {})
    };
  });

  // ---- 個人查詢偏好（只存在本機的外掛儲存區，不傳送到外部服務） ----
  orca.panels.handle('prefs.get', async () => {
    if (!orca.storage) return { supported: false, prefs: null };
    try {
      return { supported: true, prefs: (await orca.storage.get(PREFS_KEY)) ?? null };
    } catch {
      return { supported: false, prefs: null };
    }
  });

  orca.panels.handle('prefs.set', async (input = {}) => {
    if (!orca.storage) return { ok: false };
    const value = input && typeof input.prefs === 'object' && input.prefs ? input.prefs : null;
    // 大小上限：偏好只含名稱與條件，正常情況遠小於此
    if (!value || JSON.stringify(value).length > 200000) throw makeError('偏好資料格式不正確。', 'invalid_params');
    await orca.storage.set(PREFS_KEY, value);
    return { ok: true };
  });

  // ---- Orca 專案自動關聯 ----
  orca.panels.handle('orca.links.list', async (input = {}) => links.inventory({ force: Boolean(input.force) }));
  orca.panels.handle('orca.links.current', async (input = {}) => links.current({ force: Boolean(input.force) }));
  orca.panels.handle('orca.links.set', async (input = {}) => {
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

  orca.panels.handle('tfs.createWorkItem', async (input = {}) => {
    const cfg = await loadConfig(orca);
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
    orca.host.call('notifications.show', {
      title: `已建立 TFS ${normalized.type} #${normalized.id} (${normalized.projectLabel})`,
      body: normalized.title
    }).catch(() => {});

    return { item: normalized };
  });

  orca.panels.handle('tfs.updateWorkItem', async (input = {}) => {
    const cfg = await loadConfig(orca);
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
    return { item: normalizeWorkItem(cfg, updated, projectMap) };
  });

  orca.panels.handle('tfs.listCurrentAgents', async () => {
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

  // 把工項內容「放進」Agent 的輸入框但不送出，由使用者確認後自行按 Enter。
  // 有指定現有終端機就送給它；否則開新的 CLI。
  orca.panels.handle('tfs.launchAgent', async (input = {}) => {
    const cfg = await loadConfig(orca);
    const cleanDesc = stripHtml(input.reproSteps || input.description || '');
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

    // 單行文字：避免換行被終端機當成 Enter 而提前送出
    const singleLineDesc = cleanDesc.replace(/\s*\n+\s*/g, ' | ').slice(0, 1500);
    const draftPrompt = [
      `Azure DevOps ${input.type || 'Task'} #${input.id}`,
      projPart ? `專案：${projPart}` : '',
      ancestorText ? `上層：${ancestorText}` : '',
      `標題：${input.title || ''}`,
      input.state ? `狀態：${input.state}` : '',
      singleLineDesc ? `說明：${singleLineDesc}` : '',
      '請先閱讀並理解以上工項，等我確認後再開始動手。'
    ].filter(Boolean).join('；').slice(0, 4000);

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

    // 不帶 prompt 啟動（帶 prompt 時 Orca 會自動送出），待 CLI 就緒後只輸入文字、不按 Enter
    const res = await orca.host.call('agent.launch', {
      workspaceId: target.workspace.id,
      agent: agentName
    });

    // agent.launch 是在背景開啟分頁，不會自動切換；先切過去讓使用者看到 CLI 正在啟動
    await focusTerminal(orca, res.terminalId);
    await waitForAgentReady(orca, target.workspace.id, res.terminalId);
    await sendTextToTerminal(orca, res.terminalId, draftPrompt).catch((err) => {
      throw makeError(`已開啟新的 CLI，但無法將工項內容放入輸入框，請到該終端機手動貼上。（${err?.message || err}）`);
    });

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

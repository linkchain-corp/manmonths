// 模擬 Azure DevOps / TFS REST API，供測試工項查詢使用（只實作面板會呼叫到的端點）。
// 刻意貼近真實行為：WIQL 只回傳 id、依 $top 截斷；工項批次端點一次最多 200 筆。

import http from 'node:http';

export const COLLECTION = '/tfs/DefaultCollection';
export const STATES = ['已提議', '作用中', '已解決', '已關閉'];

// 產生測試資料：id 越大越新（ChangedDate 越近）
export function makeItems({ perProject = { ProjA: 200, ProjB: 120, ProjC: 30 } } = {}) {
  const items = [];
  let id = 1000;
  for (const [project, n] of Object.entries(perProject)) {
    for (let i = 0; i < n; i++) {
      id++;
      items.push({
        id,
        project,
        type: id % 3 === 0 ? 'Bug' : 'Task',
        state: STATES[id % STATES.length],
        title: `工項 ${id} ${project}`
      });
    }
  }
  // 依 ChangedDate 由新到舊（這裡以 id 代表時間先後，且讓各專案交錯）
  items.sort((a, b) => ((b.id * 7919) % 10007) - ((a.id * 7919) % 10007));
  const people = [ME, { displayName: '王小明', uniqueName: 'CORP\\ming' }, null];
  const creators = [ME, PEOPLE[1], PEOPLE[2], PEOPLE[3]];
  const tagSets = ['UI; 緊急', 'API', '', '緊急'];
  items.forEach((it, i) => {
    it.changed = new Date(Date.UTC(2026, 10, 20) - i * 60000).toISOString();
    // 建立時間與更新時間順序不同；優先權有重複值與空值，用來驗證排序穩定
    it.created = new Date(Date.UTC(2026, 0, 1) + ((it.id * 37) % 500) * 3600000).toISOString();
    it.priority = it.id % 5 === 0 ? null : (it.id % 4) + 1;
    it.assignedTo = people[it.id % 3];
    it.createdBy = creators[it.id % 4];
    it.iteration = `${it.project}\\Release 1\\Sprint ${(it.id % 3) + 1}`;
    it.area = it.id % 2 ? `${it.project}\\前端` : `${it.project}\\後端`;
    it.tags = tagSets[it.id % 4];
  });
  return items;
}

// ---- 迷你 WIQL 評估器：支援面板會產生的語法 ----
// 條件：[Field] = 'v' | <> 'v' | IN (...) | NOT IN (...) | CONTAINS 'v' | = @Me，可用 AND / OR / 括號組合
// ORDER BY [Field] ASC|DESC, ...
export const ME = { displayName: '測試使用者', uniqueName: 'CORP\\me' };
// 模擬的 TFS 人員目錄（含同名不同帳號的人），只供人員搜尋端點使用
export const PEOPLE = [
  { ...ME, mail: 'me@corp.example', id: 'guid-me' },
  { displayName: '王小明', uniqueName: 'CORP\\ming', mail: 'ming@corp.example', id: 'guid-ming' },
  { displayName: '王小明', uniqueName: 'CORP\\ming2', mail: 'ming.wang@corp.example', id: 'guid-ming2' },
  { displayName: '陳美華', uniqueName: 'CORP\\mei', mail: 'mei.chen@corp.example', id: 'guid-mei' },
  { displayName: 'Lin Ya-Ting', uniqueName: 'CORP\\yating', mail: 'yating@corp.example', id: 'guid-yating' }
];
export const MOCK_TODAY = '2026-11-20';

function tokenize(s) {
  const out = [];
  const re = /\s*(\[[^\]]+\]|'(?:[^']|'')*'|@Me\b|@Today\b|\d+|\(|\)|,|<>|>=|<=|<|>|=|-|NOT\s+IN\b|IN\b|UNDER\b|CONTAINS\b|AND\b|OR\b)/giy;
  let m;
  let last = 0;
  while ((m = re.exec(s))) {
    out.push(m[1]);
    last = re.lastIndex;
  }
  if (s.slice(last).trim()) throw new Error(`mock WIQL 無法解析：${s.slice(last)}`);
  return out;
}

function fieldValue(item, field) {
  switch (field) {
    case 'System.TeamProject': return item.project;
    case 'System.WorkItemType': return item.type;
    case 'System.State': return item.state;
    case 'System.Title': return item.title;
    case 'System.Id': return item.id;
    case 'System.ChangedDate': return item.changed;
    case 'System.CreatedDate': return item.created || item.changed;
    case 'Microsoft.VSTS.Common.Priority': return item.priority ?? null;
    case 'System.AssignedTo': return item.assignedTo || null;
    case 'System.CreatedBy': return item.createdBy || null;
    case 'System.IterationPath': return item.iteration || item.project;
    case 'System.AreaPath': return item.area || item.project;
    case 'System.Tags': return item.tags || '';
    default: throw new Error(`mock 不支援欄位 ${field}`);
  }
}

const unq = (t) => (t.startsWith("'") ? t.slice(1, -1).replace(/''/g, "'") : t);
const matchesIdentity = (who, v) => !!who && (v === who.displayName || v === who.uniqueName || v === `${who.displayName} <${who.uniqueName}>`);
const IDENTITY_FIELDS = new Set(['System.AssignedTo', 'System.CreatedBy']);
const dayMs = 86400000;

function parseExpr(tokens, today) {
  let i = 0;
  const peek = () => tokens[i];
  const next = () => tokens[i++];
  const up = (t) => String(t || '').toUpperCase().replace(/\s+/g, ' ');
  // 日期值：'YYYY-MM-DD' 或 @Today [- N]
  function dateValue() {
    const t = next();
    if (t === '@Today') {
      let ms = Date.parse(`${today}T00:00:00Z`);
      if (peek() === '-') { next(); ms -= Number(next()) * dayMs; }
      return ms;
    }
    return Date.parse(`${unq(t)}T00:00:00Z`);
  }
  function primary() {
    if (peek() === '(') {
      next();
      const e = orExpr();
      if (next() !== ')') throw new Error('mock WIQL 缺少 )');
      return e;
    }
    const field = next().slice(1, -1);
    const op = up(next());
    if (op === 'IN' || op === 'NOT IN') {
      if (next() !== '(') throw new Error('mock WIQL IN 缺少 (');
      const vals = [];
      while (peek() !== ')') { const t = next(); if (t !== ',') vals.push(unq(t)); }
      next();
      if (IDENTITY_FIELDS.has(field)) return (it) => vals.some((v) => matchesIdentity(fieldValue(it, field), v)) === (op === 'IN');
      return (it) => vals.includes(String(fieldValue(it, field))) === (op === 'IN');
    }
    if (op === '>=' || op === '<' || op === '>' || op === '<=') {
      const v = dateValue();
      return (it) => {
        const x = Date.parse(fieldValue(it, field));
        return op === '>=' ? x >= v : op === '<' ? x < v : op === '>' ? x > v : x <= v;
      };
    }
    const raw = next();
    if (IDENTITY_FIELDS.has(field)) {
      const who = (it) => fieldValue(it, field);
      if (raw === '@Me') return (it) => matchesIdentity(who(it), ME.uniqueName);
      const v = unq(raw);
      if (v === '') return (it) => !who(it);
      return (it) => matchesIdentity(who(it), v) === (op === '=');
    }
    const v = unq(raw);
    if (op === 'UNDER') {
      const k = v.toLowerCase();
      return (it) => { const x = String(fieldValue(it, field)).toLowerCase(); return x === k || x.startsWith(`${k}\\`); };
    }
    if (op === 'CONTAINS' && field === 'System.Tags') {
      return (it) => String(fieldValue(it, field)).split(';').map((t) => t.trim().toLowerCase()).includes(v.toLowerCase());
    }
    if (op === '=') return (it) => String(fieldValue(it, field)) === v;
    if (op === '<>') return (it) => String(fieldValue(it, field)) !== v;
    if (op === 'CONTAINS') return (it) => String(fieldValue(it, field)).includes(v);
    throw new Error(`mock WIQL 不支援運算子 ${op}`);
  }
  function andExpr() {
    let l = primary();
    while (up(peek()) === 'AND') { next(); const a = l, b = primary(); l = (it) => a(it) && b(it); }
    return l;
  }
  function orExpr() {
    let l = andExpr();
    while (up(peek()) === 'OR') { next(); const a = l, b = andExpr(); l = (it) => a(it) || b(it); }
    return l;
  }
  const e = orExpr();
  if (i !== tokens.length) throw new Error('mock WIQL 有多餘的內容');
  return e;
}

export function applyQuery(items, query, { today = MOCK_TODAY } = {}) {
  const m = /^SELECT \[System\.Id\] FROM WorkItems\s*(?:WHERE (.*?))?\s*ORDER BY (.*)$/s.exec(query);
  if (!m) throw new Error(`mock WIQL 格式不符：${query}`);
  const pred = m[1] ? parseExpr(tokenize(m[1]), today) : () => true;
  const order = m[2].split(',').map((p) => {
    const mm = /\[([^\]]+)\]\s*(ASC|DESC)?/i.exec(p.trim());
    return { field: mm[1], dir: /DESC/i.test(mm[2] || '') ? -1 : 1 };
  });
  const cmp = (a, b) => {
    for (const o of order) {
      const va = fieldValue(a, o.field);
      const vb = fieldValue(b, o.field);
      if (va === vb) continue;
      if (va === null || va === undefined) return 1; // 空值排最後
      if (vb === null || vb === undefined) return -1;
      const c = typeof va === 'number' ? va - vb : String(va).localeCompare(String(vb), 'zh-Hant');
      if (c) return c * o.dir;
    }
    return 0;
  };
  return items.filter(pred).sort(cmp);
}

// 狀態分類：預設用中文 Process；可為特定專案指定不同的 Process（例如英文 Scrum）
export const STATE_META = [
  { name: '已提議', category: 'Proposed' },
  { name: '作用中', category: 'InProgress' },
  { name: '已解決', category: 'Resolved' },
  { name: '已關閉', category: 'Completed' }
];

function itemFields(it) {
  return {
    'System.Id': it.id,
    'System.TeamProject': it.project,
    'System.Title': it.title,
    'System.WorkItemType': it.type,
    'System.State': it.state,
    'System.ChangedDate': it.changed,
    'System.CreatedDate': it.created || it.changed,
    ...(it.priority !== undefined && it.priority !== null ? { 'Microsoft.VSTS.Common.Priority': it.priority } : {}),
    ...(it.assignedTo ? { 'System.AssignedTo': it.assignedTo } : {}),
    ...(it.createdBy ? { 'System.CreatedBy': it.createdBy } : {}),
    'System.IterationPath': it.iteration || it.project,
    'System.AreaPath': it.area || it.project,
    ...(it.tags ? { 'System.Tags': it.tags } : {}),
    ...(it.description ? { 'System.Description': it.description } : {}),
    // 第四階段：Bug 的重現步驟、驗收條件、系統資訊與其他（含自訂）欄位
    ...(it.reproSteps ? { 'Microsoft.VSTS.TCM.ReproSteps': it.reproSteps } : {}),
    ...(it.acceptance ? { 'Microsoft.VSTS.Common.AcceptanceCriteria': it.acceptance } : {}),
    ...(it.systemInfo ? { 'Microsoft.VSTS.TCM.SystemInfo': it.systemInfo } : {}),
    // 討論數量（實際 TFS 一律有這個欄位）；commentCount 可覆寫，模擬數量與實際內容不一致
    ...(it.commentCount !== undefined ? { 'System.CommentCount': it.commentCount } : it.comments ? { 'System.CommentCount': it.comments.filter((c) => !c.isDeleted).length } : {}),
    ...(it.fields || {})
  };
}

// 第四階段：欄位定義（_apis/wit/fields），決定哪些欄位是 HTML
export const FIELD_DEFS = [
  { referenceName: 'System.Description', name: 'Description', type: 'html' },
  { referenceName: 'Microsoft.VSTS.TCM.ReproSteps', name: 'Repro Steps', type: 'html' },
  { referenceName: 'Microsoft.VSTS.Common.AcceptanceCriteria', name: 'Acceptance Criteria', type: 'html' },
  { referenceName: 'Microsoft.VSTS.TCM.SystemInfo', name: 'System Info', type: 'html' },
  { referenceName: 'System.History', name: 'History', type: 'history' },
  { referenceName: 'Custom.BusinessImpact', name: '業務影響說明', type: 'html' },
  { referenceName: 'Custom.Customer', name: '客戶名稱', type: 'string' },
  { referenceName: 'Microsoft.VSTS.Common.Severity', name: 'Severity', type: 'string' },
  { referenceName: 'Microsoft.VSTS.Scheduling.RemainingWork', name: 'Remaining Work', type: 'double' }
];

// 第四階段：附件內容（GUID -> { name, data: Buffer, contentType }）
export const attachmentUrl = (base, guid, name) => `${base}/_apis/wit/attachments/${guid}${name ? `?fileName=${encodeURIComponent(name)}` : ''}`;

// 依路徑清單組出 classificationnodes 的樹（根節點名稱 = 專案名稱）
function pathTree(project, paths) {
  const root = { id: 1, name: project, children: [] };
  for (const p of [...paths].sort()) {
    const parts = p.split('\\').slice(1);
    let node = root;
    for (const part of parts) {
      let c = node.children.find((x) => x.name === part);
      if (!c) { c = { id: Math.floor(Math.random() * 1e6), name: part, children: [] }; node.children.push(c); }
      node = c;
    }
  }
  const strip = (n) => (n.children.length ? { ...n, hasChildren: true, children: n.children.map(strip) } : { id: n.id, name: n.name, hasChildren: false });
  return strip(root);
}

export const DEFAULT_TYPES = [
  { name: 'Task', color: 'F2CB1D' },
  { name: 'Bug', color: 'CC293D' },
  { name: '需求', color: '009CCC' },
  { name: 'Test Case', color: '004B50' },
  { name: 'Shared Steps', color: '004B50' }
];

/**
 * 選項：
 * - types：全部專案共用的工項類型（名稱陣列或 { name, color }）；projectTypes：{ 專案: 類型 } 個別指定
 * - hiddenTypes：Microsoft.HiddenCategory 的類型（預設 Shared Steps）；categories:false 模擬類別端點失敗
 * - stateMeta：{ 專案 或 專案|類型: 狀態 } 個別指定狀態分類
 * - identityPicker:false 模擬沒有 Identity Picker 端點；identities:false 模擬身分端點失敗，'empty' 模擬 General 搜尋找不到
 * - tagsApi：'wit'（預設）| 'tagging'（舊版）| 'none'
 * - collectionId：connectionData 的 instanceId（Collection ID；null 模擬沒有回傳）
 * - meAccountNoDomain：connectionData 的 Account 不含網域（內部部署 TFS 實測如此）
 * - control（第三階段）：可在測試中途改變的行為
 *     authFail：所有請求回傳 401；offline：直接中斷連線；userId／collectionId：connectionData 回傳的身分與 Collection
 *     typesIncludeStates：workitemtypes 回應內含 states（新版 TFS）
 *     connectionDataFail(req)：回傳 HTTP 狀態碼時 connectionData 失敗（模擬無法確認身分）
 *   請求標頭 x-mock-user：connectionData 回傳該帳號（測試以此模擬 Windows 整合驗證的帳號）
 */
export async function startMockTfs({
  items = makeItems(), onRequest, attachments = new Map(), commentsApi = true, fieldsApi = true, errorPolicyApi = true, stateMeta = {}, delay = null, types = null, projectTypes = {}, descriptions = {},
  hiddenTypes = ['Shared Steps'], categories = true, identityPicker = true, identities = true, tagsApi = 'wit', today = MOCK_TODAY, meAccountNoDomain = false,
  collectionId = '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0', control = {}
} = {}) {
  const log = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    for await (const c of req) body += c;
    log.push({ method: req.method, path: url.pathname, search: url.search, body });
    onRequest?.(req, url, body);
    if (delay) {
      const ms = await delay(req, url, body);
      if (ms) await new Promise((r) => setTimeout(r, ms));
    }
    const json = (status, obj) => {
      const b = Buffer.from(JSON.stringify(obj));
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': b.length });
      res.end(b);
    };
    const p = url.pathname.replace(COLLECTION, '');
    if (control.offline) { req.socket.destroy(); return; }
    if (control.authFail) {
      res.writeHead(401, { 'Content-Type': 'text/plain', 'WWW-Authenticate': 'Basic realm="mock"' });
      return res.end('Unauthorized');
    }

    if (p === '/_apis/projects') {
      const names = [...new Set(items.map((i) => i.project))];
      return json(200, { value: names.map((n) => ({ id: `id-${n}`, name: n, description: descriptions[n] ?? `${n} 專案說明` })) });
    }
    const st = /^\/([^/]+)\/_apis\/wit\/workitemtypes\/([^/]+)\/states$/.exec(p);
    if (st) {
      const proj = decodeURIComponent(st[1]);
      const type = decodeURIComponent(st[2]);
      return json(200, { value: stateMeta[`${proj}|${type}`] || stateMeta[proj] || STATE_META });
    }
    const wt = /^\/([^/]+)\/_apis\/wit\/workitemtypes$/.exec(p);
    if (wt) {
      const proj = decodeURIComponent(wt[1]);
      const list = (projectTypes[proj] || types || DEFAULT_TYPES).map((t) => (typeof t === 'string' ? { name: t } : t));
      return json(200, { value: list.map((t) => ({
        name: t.name, color: t.color, isDisabled: false,
        ...(control.typesIncludeStates ? { states: (stateMeta[`${proj}|${t.name}`] || stateMeta[proj] || STATE_META).map((s) => ({ name: s.name, category: s.category, color: 'b2b2b2' })) } : {})
      })) });
    }
    const wc = /^\/([^/]+)\/_apis\/wit\/workitemtypecategories$/.exec(p);
    if (wc) {
      if (!categories) return json(404, { message: 'mock：沒有類別端點' });
      return json(200, { value: [
        { name: 'Hidden Types Category', referenceName: 'Microsoft.HiddenCategory', workItemTypes: hiddenTypes.map((name) => ({ name })) },
        { name: 'Bug Category', referenceName: 'Microsoft.BugCategory', workItemTypes: [{ name: 'Bug' }] }
      ] });
    }
    const cn = /^\/([^/]+)\/_apis\/wit\/classificationnodes\/(Iterations|Areas)$/.exec(p);
    if (cn) {
      const proj = decodeURIComponent(cn[1]);
      const mine = items.filter((i) => i.project === proj);
      if (!mine.length) return json(404, { message: 'TF200016: 專案不存在' });
      const key = cn[2] === 'Iterations' ? 'iteration' : 'area';
      return json(200, pathTree(proj, new Set(mine.map((i) => i[key] || proj))));
    }
    const tg = /^\/([^/]+)\/_apis\/wit\/tags$/.exec(p);
    if (tg) {
      if (tagsApi !== 'wit') return json(404, { message: 'mock：此版本沒有 wit/tags' });
      const proj = decodeURIComponent(tg[1]);
      const set = new Set(items.filter((i) => i.project === proj).flatMap((i) => String(i.tags || '').split(';').map((t) => t.trim()).filter(Boolean)));
      return json(200, { value: [...set].map((name, n) => ({ id: `t${n}`, name })) });
    }
    const tgs = /^\/_apis\/tagging\/scopes\/([^/]+)\/tags$/.exec(p);
    if (tgs) {
      if (tagsApi !== 'tagging') return json(404, { message: 'mock：沒有 tagging 端點' });
      const proj = decodeURIComponent(tgs[1]).replace(/^id-/, '');
      const set = new Set(items.filter((i) => i.project === proj).flatMap((i) => String(i.tags || '').split(';').map((t) => t.trim()).filter(Boolean)));
      return json(200, { value: [...set].map((name, n) => ({ id: `t${n}`, name, active: true })) });
    }
    const match = (person, q) => {
      const k = q.toLowerCase();
      const acc = person.uniqueName.split('\\')[1];
      return [person.displayName, acc, person.mail].some((v) => String(v || '').toLowerCase().startsWith(k)) || person.displayName.toLowerCase().includes(k);
    };
    if (p === '/_apis/IdentityPicker/Identities' && req.method === 'POST') {
      if (!identityPicker) return json(404, { message: 'mock：沒有 IdentityPicker' });
      const { query: text } = JSON.parse(body || '{}');
      const found = PEOPLE.filter((x) => match(x, String(text || '')));
      return json(200, { results: [{ queryToken: text, identities: found.map((x) => ({
        entityId: `vss.ad.${x.id}`, entityType: 'User', originDirectory: 'ad', originId: x.id, localId: x.id,
        // 真實環境的 scopeName 可能是 DNS 網域（與 WIQL 用的 NetBIOS 網域不同），Worker 要以身分 id 確認帳號
        displayName: x.displayName, scopeName: 'corp.example', samAccountName: x.uniqueName.split('\\')[1], mail: x.mail, active: true
      })) }] });
    }
    if (p === '/_apis/identities' && url.searchParams.get('identityIds')) {
      if (!identities) return json(500, { message: 'mock：身分端點失敗' });
      const want = url.searchParams.get('identityIds').split(',');
      return json(200, { count: want.length, value: PEOPLE.filter((x) => want.includes(x.id)).map((x) => ({
        id: x.id, providerDisplayName: x.displayName, isContainer: false, isActive: true,
        properties: { Account: { $value: x.uniqueName.split('\\')[1] }, Domain: { $value: x.uniqueName.split('\\')[0] }, Mail: { $value: x.mail } }
      })) });
    }
    if (p === '/_apis/identities' && url.searchParams.get('searchFilter') === 'General') {
      if (identities === 'empty') return json(200, { count: 0, value: [] });
      if (!identities) return json(500, { message: 'mock：身分端點失敗' });
      const text = String(url.searchParams.get('filterValue') || '');
      const found = PEOPLE.filter((x) => match(x, text));
      return json(200, { count: found.length, value: [
        ...found.map((x) => ({
          id: x.id, providerDisplayName: x.displayName, isContainer: false, isActive: true,
          properties: { Account: { $value: x.uniqueName.split('\\')[1] }, Domain: { $value: x.uniqueName.split('\\')[0] }, Mail: { $value: x.mail } }
        })),
        { id: 'grp', providerDisplayName: `[Proj]\\${text} 群組`, isContainer: true, properties: {} }
      ] });
    }
    if (p === '/_apis/connectionData') {
      const cid = control.collectionId !== undefined ? control.collectionId : collectionId;
      // v1.8.1：x-mock-user 模擬 Windows 整合驗證的帳號（與 PAT 帳號不同）；connectionDataFail(req) 回傳狀態碼模擬確認失敗
      const failStatus = control.connectionDataFail?.(req);
      if (failStatus) return json(failStatus, { message: 'mock：connectionData 失敗' });
      return json(200, { instanceId: cid || undefined, deploymentId: 'dep-0001', authenticatedUser: { id: req.headers['x-mock-user'] || control.userId || 'guid-me', providerDisplayName: ME.displayName, properties: { Account: { $value: meAccountNoDomain ? ME.uniqueName.split('\\')[1] : ME.uniqueName } } } });
    }
    if (/\/_apis\/wit\/wiql$/.test(p) && req.method === 'POST') {
      const { query } = JSON.parse(body);
      let rows;
      try {
        rows = applyQuery(items, query, { today });
      } catch (e) {
        return json(400, { message: `TF51006: WIQL 語法錯誤（mock）：${e.message}` });
      }
      const top = Number(url.searchParams.get('$top'));
      // 真實伺服器：超過 20000 筆的查詢會失敗；有 $top 就截斷
      if (!top && rows.length > 20000) return json(400, { message: 'VS402337: 查詢超過 20000 筆上限' });
      if (top) rows = rows.slice(0, top);
      return json(200, { workItems: rows.map((r) => ({ id: r.id })) });
    }
    // ---- 第四階段：欄位定義、附件、留言、更新紀錄 ----
    if (p === '/_apis/wit/fields') {
      if (!fieldsApi) return json(404, { message: 'mock：沒有欄位端點' });
      return json(200, { count: FIELD_DEFS.length, value: FIELD_DEFS });
    }
    const att = /^(?:\/[^/]+)?\/_apis\/wit\/attachments\/([0-9a-fA-F-]{36})$/.exec(p);
    if (att) {
      const a = attachments.get(att[1].toLowerCase());
      if (control.attachFail && control.attachFail > 0) { control.attachFail--; return json(500, { message: 'mock：暫時失敗' }); }
      if (!a) return json(404, { message: 'mock：找不到附件' });
      if (a.forbidden) return json(403, { message: 'mock：沒有權限' });
      res.writeHead(200, { 'Content-Type': a.contentType || 'application/octet-stream', 'Content-Length': a.data.length });
      return res.end(a.data);
    }
    const cm = /^\/([^/]+)\/_apis\/wit\/workItems\/(\d+)\/comments$/.exec(p);
    if (cm) {
      if (!commentsApi) return json(404, { message: 'mock：此版本沒有留言 API' });
      if (control.commentsFail) return json(control.commentsFail, { message: `mock：留言 API 失敗 (${control.commentsFail})` });
      if (control.commentsOffline) { req.socket.destroy(); return; }
      const it = items.find((i) => i.id === Number(cm[2]));
      if (!it) return json(404, { message: 'TF401232: 找不到工項' });
      if (it.forbidden) return json(403, { message: 'TF237088: 沒有權限讀取工項' });
      // 依 api-version 回傳不同格式（依實際 Azure DevOps Server 2022 的回應整理，見 CHANGELOG v1.7.1）：
      //   4.x／5.0-preview.x：舊版「依修訂版號」格式（revision、revisedBy、revisedDate），以 fromRevision 分頁；
      //     5.0-preview.2 不帶 fromRevision 時回傳 totalCount 但 comments 為空（v1.7.0 討論空白的根因）
      //   5.1-preview.3 以上：新版格式（id、createdBy、modifiedDate、format、renderedText），以 continuationToken 分頁
      //   commentsApi：'legacy' 模擬只有舊版留言 API 的伺服器（TFS 2018），新版版本號回 400
      const ver = String(url.searchParams.get('api-version') || '');
      const major = parseFloat(ver) || 0;
      const modern = major >= 5.1;
      if (modern && commentsApi === 'legacy') return json(400, { message: `The requested REST API version of ${ver} is out of range for this server.` });
      const top = Number(url.searchParams.get('$top')) || 200;
      if (!modern) {
        const asc = [...(it.comments || [])].filter((c) => !c.isDeleted).sort((a, b) => Date.parse(a.createdDate) - Date.parse(b.createdDate));
        const all = asc.map((c, i) => ({
          revision: i + 2, text: c.text, renderedText: c.text, format: c.format || 'html', revisedBy: c.createdBy, revisedDate: c.createdDate,
          url: `${COLLECTION}/_apis/wit/workItems/${it.id}/comments/${i + 2}`
        }));
        const fromParam = url.searchParams.get('fromRevision');
        if (fromParam === null && ver.startsWith('5.0')) return json(200, { totalCount: all.length, fromRevisionCount: 0, count: 0, comments: [] });
        const from = Number(fromParam) || 1;
        let list = all.filter((c) => c.revision >= from);
        if (url.searchParams.get('order') === 'desc') list = list.reverse();
        const page = list.slice(0, top);
        return json(200, { totalCount: all.length, fromRevisionCount: list.length, count: page.length, comments: page });
      }
      const all = [...(it.comments || [])].sort((a, b) => (url.searchParams.get('order') === 'asc' ? 1 : -1) * (Date.parse(a.createdDate) - Date.parse(b.createdDate)));
      const start = Number(url.searchParams.get('continuationToken')) || 0;
      const page = all.slice(start, start + top).map((c) => ({ workItemId: it.id, version: 1, format: 'html', ...c }));
      return json(200, {
        totalCount: all.filter((c) => !c.isDeleted).length, count: page.length, comments: page,
        ...(start + top < all.length ? { continuationToken: String(start + top) } : {})
      });
    }
    const upd = /^\/_apis\/wit\/workitems\/(\d+)\/updates$/.exec(p);
    if (upd) {
      const it = items.find((i) => i.id === Number(upd[1]));
      if (!it) return json(404, { message: 'TF401232: 找不到工項' });
      if (it.forbidden) return json(403, { message: 'TF237088: 沒有權限讀取工項' });
      const all = (it.comments || []).map((c, i) => ({
        id: i + 2, rev: i + 2, revisedBy: c.createdBy, revisedDate: c.createdDate,
        fields: { 'System.History': { newValue: c.text }, 'System.ChangedDate': { newValue: c.createdDate } }
      }));
      const top = Number(url.searchParams.get('$top')) || 200;
      const skip = Number(url.searchParams.get('$skip')) || 0;
      return json(200, { count: all.length, value: [{ id: 1, rev: 1, fields: {} }, ...all].slice(skip, skip + top) });
    }
    const single = /^\/_apis\/wit\/workitems\/(\d+)$/.exec(p);
    // 更新工項（JSON Patch）：只支援測試需要的欄位
    if (single && req.method === 'PATCH') {
      const it = items.find((i) => i.id === Number(single[1]));
      if (!it) return json(404, { message: 'TF401232: 找不到工項' });
      for (const op of JSON.parse(body)) {
        if (op.path === '/fields/System.State') it.state = op.value;
        if (op.path === '/fields/System.Title') it.title = op.value;
      }
      it.changed = new Date().toISOString();
      return json(200, { id: it.id, rev: 2, fields: itemFields(it) });
    }
    const create = /^\/([^/]+)\/_apis\/wit\/workitems\/\$([^/]+)$/.exec(p);
    if (create && req.method === 'POST') {
      const fields = Object.fromEntries(JSON.parse(body).map((op) => [op.path.replace('/fields/', ''), op.value]));
      const it = {
        id: Math.max(0, ...items.map((i) => i.id)) + 1, project: decodeURIComponent(create[1]), type: decodeURIComponent(create[2]),
        state: '已提議', title: fields['System.Title'], changed: new Date().toISOString(), created: new Date().toISOString(),
        ...(fields['System.Description'] ? { description: fields['System.Description'] } : {})
      };
      items.unshift(it);
      return json(200, { id: it.id, rev: 1, fields: itemFields(it) });
    }
    if (single) {
      const it = items.find((i) => i.id === Number(single[1]));
      if (!it) return json(404, { message: 'TF401232: 找不到工項' });
      if (it.forbidden) return json(403, { message: 'TF237088: 沒有權限讀取工項' });
      const expand = url.searchParams.get('$expand');
      if (expand && url.searchParams.get('fields')) return json(400, { message: 'VS403437: 不能同時指定 $expand 與 fields' });
      if (expand) {
        const base = `http://${req.headers.host}${COLLECTION}`;
        return json(200, {
          id: it.id, rev: 3, fields: Object.fromEntries(Object.entries(itemFields(it)).map(([k, v]) => [k, typeof v === 'string' ? v.replaceAll('{base}', base) : v])),
          ...(/all|relations/i.test(expand) ? { relations: (it.relations || []).map((r) => ({ ...r, url: r.url.replace('{base}', base) })) } : {}),
          _links: { html: { href: `${base}/${encodeURIComponent(it.project)}/_workitems/edit/${it.id}` } }
        });
      }
      return json(200, { id: it.id, rev: 1, fields: pickFields(itemFields(it), url.searchParams.get('fields')) });
    }
    if (p === '/_apis/wit/workitems') {
      const ids = String(url.searchParams.get('ids') || '').split(',').filter(Boolean).map(Number);
      if (ids.length > 200) return json(400, { message: 'VS403474: 一次最多只能取得 200 筆工項' });
      const byId = new Map(items.map((i) => [i.id, i]));
      // errorPolicy=omit：找不到或沒有權限的工項回傳 null；沒有指定時，整批失敗（與真實伺服器相同）
      const omit = url.searchParams.get('errorPolicy') === 'omit';
      if (omit && !errorPolicyApi) return json(400, { message: 'mock：此版本不支援 errorPolicy' });
      const bad = ids.find((i) => !byId.has(i) || byId.get(i).forbidden);
      if (bad && !omit && url.searchParams.get('fields')?.includes('System.AssignedTo') && control.strictBatch) {
        return json(byId.has(bad) ? 403 : 404, { message: `TF401232: 工項 ${bad} 不存在或沒有權限` });
      }
      return json(200, {
        count: ids.length,
        value: omit
          ? ids.map((i) => (byId.has(i) && !byId.get(i).forbidden ? { id: i, rev: 1, fields: pickFields(itemFields(byId.get(i)), url.searchParams.get('fields')) } : null))
          : ids.filter((i) => byId.has(i) && !byId.get(i).forbidden).map((i) => {
            const it = byId.get(i);
            return { id: it.id, rev: 1, fields: pickFields(itemFields(it), url.searchParams.get('fields')) };
          })
      });
    }
    return json(404, { message: `mock 沒有實作：${req.method} ${url.pathname}` });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}${COLLECTION}`,
    items,
    control,
    log,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); })
  };
}

// 與真實伺服器相同：有指定 fields 時只回傳這些欄位
function pickFields(fields, list) {
  if (!list) return fields;
  const want = new Set(String(list).split(','));
  return Object.fromEntries(Object.entries(fields).filter(([k]) => want.has(k)));
}

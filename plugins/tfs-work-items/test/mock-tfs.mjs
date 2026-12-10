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
  items.forEach((it, i) => {
    it.changed = new Date(Date.UTC(2026, 10, 20) - i * 60000).toISOString();
    // 建立時間與更新時間順序不同；優先權有重複值與空值，用來驗證排序穩定
    it.created = new Date(Date.UTC(2026, 0, 1) + ((it.id * 37) % 500) * 3600000).toISOString();
    it.priority = it.id % 5 === 0 ? null : (it.id % 4) + 1;
    it.assignedTo = people[it.id % 3];
  });
  return items;
}

// ---- 迷你 WIQL 評估器：支援面板會產生的語法 ----
// 條件：[Field] = 'v' | <> 'v' | IN (...) | NOT IN (...) | CONTAINS 'v' | = @Me，可用 AND / OR / 括號組合
// ORDER BY [Field] ASC|DESC, ...
export const ME = { displayName: '測試使用者', uniqueName: 'CORP\\me' };

function tokenize(s) {
  const out = [];
  const re = /\s*(\[[^\]]+\]|'(?:[^']|'')*'|@Me|\(|\)|,|<>|=|NOT\s+IN\b|IN\b|CONTAINS\b|AND\b|OR\b)/giy;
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
    default: throw new Error(`mock 不支援欄位 ${field}`);
  }
}

const unq = (t) => t.slice(1, -1).replace(/''/g, "'");
const matchesIdentity = (who, v) => !!who && (v === who.displayName || v === who.uniqueName || v === `${who.displayName} <${who.uniqueName}>`);

function parseExpr(tokens) {
  let i = 0;
  const peek = () => tokens[i];
  const next = () => tokens[i++];
  const up = (t) => String(t || '').toUpperCase().replace(/\s+/g, ' ');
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
      return (it) => vals.includes(String(fieldValue(it, field))) === (op === 'IN');
    }
    const raw = next();
    if (field === 'System.AssignedTo') {
      const who = (it) => fieldValue(it, field);
      if (raw === '@Me') return (it) => matchesIdentity(who(it), ME.uniqueName);
      const v = unq(raw);
      if (v === '') return (it) => !who(it);
      return (it) => matchesIdentity(who(it), v) === (op === '=');
    }
    const v = unq(raw);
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

export function applyQuery(items, query) {
  const m = /^SELECT \[System\.Id\] FROM WorkItems\s*(?:WHERE (.*?))?\s*ORDER BY (.*)$/s.exec(query);
  if (!m) throw new Error(`mock WIQL 格式不符：${query}`);
  const pred = m[1] ? parseExpr(tokenize(m[1])) : () => true;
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
    ...(it.assignedTo ? { 'System.AssignedTo': it.assignedTo } : {})
  };
}

export async function startMockTfs({ items = makeItems(), onRequest, stateMeta = {}, delay = null, types = null, descriptions = {} } = {}) {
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

    if (p === '/_apis/projects') {
      const names = [...new Set(items.map((i) => i.project))];
      return json(200, { value: names.map((n) => ({ id: `id-${n}`, name: n, description: descriptions[n] ?? `${n} 專案說明` })) });
    }
    const st = /^\/([^/]+)\/_apis\/wit\/workitemtypes\/([^/]+)\/states$/.exec(p);
    if (st) {
      const proj = decodeURIComponent(st[1]);
      return json(200, { value: stateMeta[proj] || STATE_META });
    }
    const wt = /^\/([^/]+)\/_apis\/wit\/workitemtypes$/.exec(p);
    if (wt) {
      const names = types || ['Task', 'Bug', '需求', 'Test Case'];
      return json(200, { value: names.map((name) => ({ name })) });
    }
    if (/\/_apis\/wit\/wiql$/.test(p) && req.method === 'POST') {
      const { query } = JSON.parse(body);
      let rows = applyQuery(items, query);
      const top = Number(url.searchParams.get('$top'));
      // 真實伺服器：超過 20000 筆的查詢會失敗；有 $top 就截斷
      if (!top && rows.length > 20000) return json(400, { message: 'VS402337: 查詢超過 20000 筆上限' });
      if (top) rows = rows.slice(0, top);
      return json(200, { workItems: rows.map((r) => ({ id: r.id })) });
    }
    const single = /^\/_apis\/wit\/workitems\/(\d+)$/.exec(p);
    if (single) {
      const it = items.find((i) => i.id === Number(single[1]));
      if (!it) return json(404, { message: 'TF401232: 找不到工項' });
      if (it.forbidden) return json(403, { message: 'TF237088: 沒有權限讀取工項' });
      return json(200, { id: it.id, rev: 1, fields: itemFields(it) });
    }
    if (p === '/_apis/wit/workitems') {
      const ids = String(url.searchParams.get('ids') || '').split(',').filter(Boolean).map(Number);
      if (ids.length > 200) return json(400, { message: 'VS403474: 一次最多只能取得 200 筆工項' });
      const byId = new Map(items.map((i) => [i.id, i]));
      return json(200, {
        count: ids.length,
        value: ids.filter((i) => byId.has(i)).map((i) => {
          const it = byId.get(i);
          return { id: it.id, rev: 1, fields: itemFields(it) };
        })
      });
    }
    return json(404, { message: `mock 沒有實作：${req.method} ${url.pathname}` });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}${COLLECTION}`,
    items,
    log,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); })
  };
}

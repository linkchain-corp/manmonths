// 工項清單查詢：把面板的搜尋條件轉成 WIQL。
// 純函式，不呼叫 TFS，方便單元測試。

// 狀態分類：TFS 2018 Update 2+／Azure DevOps 的 states 端點會回傳 category
// （Proposed / InProgress / Resolved / Completed / Removed）。Completed 與 Removed 視為已結案。
// 沒有 category（舊版 TFS）時才退回以名稱判斷。
export const CLOSED_CATEGORIES = new Set(['Completed', 'Removed']);
export const FALLBACK_CLOSED_STATES = new Set([
  'Closed',
  'Done',
  'Removed',
  'Completed',
  'Cut',
  '已關閉',
  '已完成',
  '完成',
  '已移除',
  '已刪除'
]);

// 類型不限時要排除的「隱藏類型」：TFS 的 Microsoft.HiddenCategory（測試計畫、程式碼審查、意見反應等）。
// 正式做法是讀各專案的 workitemtypecategories；取不到時才用這份常見名稱。Test Case 不是隱藏類型，可以查詢。
export const HIDDEN_TYPES = new Set([
  'Code Review Request',
  'Code Review Response',
  'Feedback Request',
  'Feedback Response',
  'Shared Steps',
  'Shared Parameter',
  'Test Plan',
  'Test Suite'
]);

export const SORT_FIELDS = {
  changed: 'System.ChangedDate',
  created: 'System.CreatedDate',
  id: 'System.Id',
  priority: 'Microsoft.VSTS.Common.Priority',
  title: 'System.Title'
};

const DEFAULT_DIR = { changed: 'desc', created: 'desc', id: 'desc', priority: 'asc', title: 'asc' };

export const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;
const list = (arr) => arr.map(quote).join(', ');

const cleanList = (v, max = 200) =>
  Array.isArray(v) ? [...new Set(v.map((x) => String(x ?? '').trim()).filter(Boolean))].slice(0, max) : [];

export function isClosedState(state) {
  if (state && typeof state === 'object') {
    if (state.category) return CLOSED_CATEGORIES.has(state.category);
    return FALLBACK_CLOSED_STATES.has(String(state.name || '').trim());
  }
  return FALLBACK_CLOSED_STATES.has(String(state || '').trim());
}

/**
 * 一個工項類型的狀態是否已結案。
 * TFS 對「沒有放在待辦清單（backlog）上的類型」（例如測試案例）會把未對應的狀態都回報成 Removed，
 * 實測地端 TFS：測試案例的「設計／就緒」是 Removed、「已關閉」是 Completed。
 * 所以只有當該類型另有 Proposed／InProgress／Resolved 狀態時，Removed 才代表「已移除」（結案）；
 * 否則只把 Completed 視為結案。沒有 category（舊版 TFS）時用名稱判斷。
 */
export function classifyTypeStates(states) {
  const list = Array.isArray(states) ? states : [];
  const hasWorkflow = list.some((s) => ['Proposed', 'InProgress', 'Resolved'].includes(s && s.category));
  return list.map((s) => {
    if (!s || !s.category) return { ...s, closed: isClosedState(s) };
    if (s.category === 'Removed' && !hasWorkflow) return { ...s, closed: false };
    return { ...s, closed: CLOSED_CATEGORIES.has(s.category) };
  });
}

export function normalizeSort(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const field = Object.prototype.hasOwnProperty.call(SORT_FIELDS, s.field) ? s.field : 'changed';
  const dir = s.dir === 'asc' || s.dir === 'desc' ? s.dir : DEFAULT_DIR[field];
  return { field, dir };
}

const MAX_PEOPLE = 50;
const MAX_PATHS = 50;
const MAX_TAGS = 30;
export const PRIORITIES = [1, 2, 3, 4];
export const DATE_PRESETS = { today: 0, '7d': 7, '30d': 30, '90d': 90 };

const clip = (v, n = 200) => String(v ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, n);

/** 人員：name 顯示名稱、account 網域帳號（uniqueName，WIQL 用它區分同名的人）、id TFS 身分 GUID、mail */
export function normalizePerson(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = clip(raw.name);
  const account = clip(raw.account ?? raw.uniqueName ?? '');
  const id = clip(raw.id);
  const mail = clip(raw.mail);
  if (!name && !account) return null;
  return { name: name || account, account, id, mail };
}

export const personKey = (p) => String(p?.account || p?.id || p?.name || '').toLowerCase();

/**
 * 人員選擇：{ me, none, people[] }；三者都沒有 = 不限（全部人員）。
 * allowNone=false 時忽略 none（建立者沒有「未指派」）。
 */
export function normalizePeopleSelection(raw, { allowNone = true } = {}) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const seen = new Set();
  const people = [];
  for (const x of Array.isArray(r.people) ? r.people : []) {
    const p = normalizePerson(x);
    const k = p && personKey(p);
    if (!p || seen.has(k)) continue;
    seen.add(k);
    people.push(p);
    if (people.length >= MAX_PEOPLE) break;
  }
  return { me: r.me === true, none: allowNone && r.none === true, people };
}

const isEmptySelection = (s) => !s.me && !s.none && s.people.length === 0;

function validDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return '';
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : '';
}

/** 時間區間：{ preset: today|7d|30d|90d } 或 { preset: 'custom', from, to }（YYYY-MM-DD，含當天）；沒有條件回傳 null */
export function normalizeDateRange(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (Object.prototype.hasOwnProperty.call(DATE_PRESETS, raw.preset)) return { preset: raw.preset };
  let from = validDate(raw.from);
  let to = validDate(raw.to);
  if (!from && !to) return null;
  if (from && to && from > to) [from, to] = [to, from];
  return { preset: 'custom', from, to };
}

const nextDay = (s) => {
  const d = new Date(`${s}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

const cleanPaths = (v) => cleanList(v, MAX_PATHS).map((x) => clip(x, 400)).filter(Boolean);

/**
 * 把面板輸入（含第一階段的舊參數）整理成一致的格式。
 * - projects: string[]（空陣列 = 全部專案）；舊參數 project（'' 或 '__ALL__' = 全部）
 * - types: string[]（空 = 不限類型，只排除隱藏類型）；舊參數 type（'All' | 'Task' | 'Bug'）
 * - stateMode: 'open' | 'closed' | 'all'；states: 指定狀態（多選）；舊參數 state
 * - assignees: { me, none, people[] }；舊參數 assignee（mine|all|unassigned|person）＋ person、scope
 * - creators: { me, people[] }
 * - priorities、iterations、areas、tags（tagMode any|all）、created、changed（時間區間）
 */
export function normalizeListInput(input = {}, cfg = {}) {
  let projects = cleanList(input.projects);
  if (!Array.isArray(input.projects)) {
    const single = String(input.project !== undefined ? input.project : cfg.project || '').trim();
    projects = single && single !== '__ALL__' ? [single] : [];
  }
  let types = cleanList(input.types, 100);
  if (!Array.isArray(input.types) && input.type && input.type !== 'All') types = cleanList([input.type]);

  const rawStates = Array.isArray(input.states) ? input.states : input.state ? [input.state] : [];
  const states = cleanList(rawStates, 100).filter((s) => s !== '__ALL_OPEN__');
  const stateMode = ['open', 'closed', 'all'].includes(input.stateMode) ? input.stateMode : 'open';

  let assignees;
  if (input.assignees && typeof input.assignees === 'object') {
    assignees = normalizePeopleSelection(input.assignees);
  } else {
    // 第一階段／第二階段初版的單選參數
    let a = ['mine', 'all', 'unassigned', 'person'].includes(input.assignee) ? input.assignee : null;
    if (!a) a = input.scope === 'all' ? 'all' : input.scope === 'unassigned' ? 'unassigned' : 'mine';
    const legacy = input.person && typeof input.person === 'object'
      ? normalizePerson({ name: input.person.name, account: input.person.account ?? input.person.id })
      : null;
    if (a === 'person' && !legacy) a = 'mine';
    assignees = { me: a === 'mine', none: a === 'unassigned', people: a === 'person' ? [legacy] : [] };
  }

  const priorities = [...new Set((Array.isArray(input.priorities) ? input.priorities : []).map(Number))]
    .filter((n) => PRIORITIES.includes(n))
    .sort();

  return {
    projects,
    types,
    stateMode,
    states,
    assignees,
    creators: normalizePeopleSelection(input.creators, { allowNone: false }),
    priorities,
    iterations: cleanPaths(input.iterations),
    areas: cleanPaths(input.areas),
    tags: cleanList(input.tags, MAX_TAGS).map((t) => clip(t, 100)).filter(Boolean),
    tagMode: input.tagMode === 'all' ? 'all' : 'any',
    created: normalizeDateRange(input.created),
    changed: normalizeDateRange(input.changed),
    search: String(input.search || '').trim(),
    sort: normalizeSort(input.sort)
  };
}

/** WIQL 可以比對的人員字串：「顯示名稱 <網域\帳號>」，同名的人也能區分；沒有帳號時才用名稱 */
export function identityValue(person) {
  if (!person) return '';
  const name = person.name || '';
  const account = person.account || '';
  if (name && account && name !== account) return `${name} <${account}>`;
  return account || name;
}

function identityClause(field, sel, allowNone) {
  const parts = [];
  if (sel.me) parts.push(`[${field}] = @Me`);
  if (allowNone && sel.none) parts.push(`[${field}] = ''`);
  const vals = [...new Set(sel.people.map(identityValue).filter(Boolean))];
  if (vals.length === 1) parts.push(`[${field}] = ${quote(vals[0])}`);
  else if (vals.length > 1) parts.push(`[${field}] IN (${list(vals)})`);
  if (!parts.length) return '';
  return parts.length === 1 ? parts[0] : `(${parts.join(' OR ')})`;
}

function orGroup(parts) {
  if (!parts.length) return '';
  return parts.length === 1 ? parts[0] : `(${parts.join(' OR ')})`;
}

function dateClauses(field, r) {
  if (!r) return [];
  if (r.preset !== 'custom') {
    const days = DATE_PRESETS[r.preset];
    return [days ? `[${field}] >= @Today - ${days}` : `[${field}] >= @Today`];
  }
  const out = [];
  if (r.from) out.push(`[${field}] >= ${quote(r.from)}`);
  if (r.to) out.push(`[${field}] < ${quote(nextDay(r.to))}`); // 含結束當天
  return out;
}

/** 進階條件數量（建立者、優先權、Iteration、Area、標籤、建立時間、更新時間） */
export function advancedCount(q) {
  return [
    !isEmptySelection(q.creators),
    q.priorities.length > 0,
    q.iterations.length > 0,
    q.areas.length > 0,
    q.tags.length > 0,
    Boolean(q.created),
    Boolean(q.changed)
  ].filter(Boolean).length;
}

/**
 * 狀態條件。stateInfo：Map<類型, { closed: string[], open?: string[] }>（也接受 Map<類型, string[]>）。
 * 各類型的已結案狀態名稱不同（例如 Agile 的 Closed、Scrum 的 Done），合併成一個條件時
 * 要確認沒有「某類型的已結案名稱是另一類型的未結案狀態」；有衝突才依類型分組。
 */
function stateClause(q, stateInfo, typeList) {
  const info = (t) => {
    const v = stateInfo.get(t);
    if (!v) return null;
    return Array.isArray(v) ? { closed: v, open: [] } : { closed: v.closed || [], open: v.open || [] };
  };
  const closedOf = (t) => {
    const i = info(t);
    return i && i.closed.length ? [...new Set(i.closed)] : [...FALLBACK_CLOSED_STATES];
  };
  const op = q.stateMode === 'open' ? 'NOT IN' : 'IN';
  const known = typeList.length ? typeList : [...stateInfo.keys()];
  if (!known.length) return `[System.State] ${op} (${list([...FALLBACK_CLOSED_STATES])})`;

  const union = [...new Set(known.flatMap(closedOf))];
  if (!q.types.length) for (const s of FALLBACK_CLOSED_STATES) if (!union.includes(s)) union.push(s); // 沒取到資料的類型
  const unionSet = new Set(union);
  const conflict = known.some((t) => (info(t)?.open || []).some((s) => unionSet.has(s)));
  if (!conflict) return `[System.State] ${op} (${list(union)})`;

  const parts = known.map((t) => `([System.WorkItemType] = ${quote(t)} AND [System.State] ${op} (${list(closedOf(t))}))`);
  if (!q.types.length) {
    // 類型不限：其他（沒取到狀態資料的）類型用名稱判斷
    parts.push(`([System.WorkItemType] NOT IN (${list(known)}) AND [System.State] ${op} (${list([...FALLBACK_CLOSED_STATES])}))`);
  }
  return `(${parts.join(' OR ')})`;
}

/**
 * 組 WIQL。
 * stateInfo：Map<類型, { closed, open }> 各工項類型的狀態分類（依 category，含舊版名稱備援）。
 * options.hiddenTypes：類型不限時要排除的隱藏類型。
 */
export function buildWiql(q, stateInfo = new Map(), { hiddenTypes = [...HIDDEN_TYPES] } = {}) {
  const conditions = [];
  if (q.projects.length === 1) conditions.push(`[System.TeamProject] = ${quote(q.projects[0])}`);
  else if (q.projects.length > 1) conditions.push(`[System.TeamProject] IN (${list(q.projects)})`);

  const assignee = identityClause('System.AssignedTo', q.assignees, true);
  if (assignee) conditions.push(assignee);

  if (q.types.length === 1) conditions.push(`[System.WorkItemType] = ${quote(q.types[0])}`);
  else if (q.types.length > 1) conditions.push(`[System.WorkItemType] IN (${list(q.types)})`);
  else if (hiddenTypes.length) conditions.push(`[System.WorkItemType] NOT IN (${list(hiddenTypes)})`);

  if (q.states.length === 1) {
    conditions.push(`[System.State] = ${quote(q.states[0])}`);
  } else if (q.states.length > 1) {
    conditions.push(`[System.State] IN (${list(q.states)})`);
  } else if (q.stateMode !== 'all') {
    conditions.push(stateClause(q, stateInfo, q.types));
  }

  const creator = identityClause('System.CreatedBy', q.creators, false);
  if (creator) conditions.push(creator);
  if (q.priorities.length === 1) conditions.push(`[Microsoft.VSTS.Common.Priority] = ${q.priorities[0]}`);
  else if (q.priorities.length > 1) conditions.push(`[Microsoft.VSTS.Common.Priority] IN (${q.priorities.join(', ')})`);
  const iter = orGroup(q.iterations.map((p) => `[System.IterationPath] UNDER ${quote(p)}`));
  if (iter) conditions.push(iter);
  const area = orGroup(q.areas.map((p) => `[System.AreaPath] UNDER ${quote(p)}`));
  if (area) conditions.push(area);
  if (q.tags.length) {
    const parts = q.tags.map((t) => `[System.Tags] CONTAINS ${quote(t)}`);
    conditions.push(q.tagMode === 'all' ? parts.join(' AND ') : orGroup(parts));
  }
  conditions.push(...dateClauses('System.CreatedDate', q.created));
  conditions.push(...dateClauses('System.ChangedDate', q.changed));

  if (q.search) conditions.push(`[System.Title] CONTAINS ${quote(q.search)}`);

  const field = SORT_FIELDS[q.sort.field];
  const dir = q.sort.dir === 'asc' ? 'ASC' : 'DESC';
  // 以編號當第二排序鍵，相同值的工項順序固定，重新整理時不會跳動
  const order = q.sort.field === 'id' ? `[System.Id] ${dir}` : `[${field}] ${dir}, [System.Id] ${dir}`;
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return `SELECT [System.Id] FROM WorkItems ${where} ORDER BY ${order}`;
}

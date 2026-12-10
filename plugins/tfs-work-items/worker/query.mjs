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

export const DEFAULT_TYPES = ['Task', 'Bug'];

// 測試管理、程式碼審查、意見反應等工項不在面板的清單範圍
export const HIDDEN_TYPES = new Set([
  'Code Review Request',
  'Code Review Response',
  'Feedback Request',
  'Feedback Response',
  'Shared Steps',
  'Shared Parameter',
  'Test Case',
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

export function normalizeSort(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const field = Object.prototype.hasOwnProperty.call(SORT_FIELDS, s.field) ? s.field : 'changed';
  const dir = s.dir === 'asc' || s.dir === 'desc' ? s.dir : DEFAULT_DIR[field];
  return { field, dir };
}

/**
 * 把面板輸入（含第一階段的舊參數）整理成一致的格式。
 * - projects: string[]（空陣列 = 全部專案）；舊參數 project（'' 或 '__ALL__' = 全部）
 * - types: string[]（空 = Task、Bug）；舊參數 type（'All' | 'Task' | 'Bug'）
 * - stateMode: 'open' | 'closed' | 'all'；states: 指定狀態（多選）；舊參數 state
 * - assignee: 'mine' | 'all' | 'unassigned' | 'person'；舊參數 scope
 */
export function normalizeListInput(input = {}, cfg = {}) {
  let projects = cleanList(input.projects);
  if (!Array.isArray(input.projects)) {
    const single = String(input.project !== undefined ? input.project : cfg.project || '').trim();
    projects = single && single !== '__ALL__' ? [single] : [];
  }
  let types = cleanList(input.types, 50);
  if (!Array.isArray(input.types) && (input.type === 'Task' || input.type === 'Bug')) types = [input.type];

  const rawStates = Array.isArray(input.states) ? input.states : input.state ? [input.state] : [];
  const states = cleanList(rawStates, 100).filter((s) => s !== '__ALL_OPEN__');
  const stateMode = ['open', 'closed', 'all'].includes(input.stateMode) ? input.stateMode : 'open';

  let assignee = ['mine', 'all', 'unassigned', 'person'].includes(input.assignee) ? input.assignee : null;
  if (!assignee) assignee = input.scope === 'all' ? 'all' : input.scope === 'unassigned' ? 'unassigned' : 'mine';
  const person = input.person && typeof input.person === 'object'
    ? { name: String(input.person.name || '').trim(), id: String(input.person.id || '').trim() }
    : null;
  if (assignee === 'person' && !(person && (person.name || person.id))) assignee = 'mine';

  return {
    projects,
    types,
    stateMode,
    states,
    assignee,
    person: assignee === 'person' ? person : null,
    search: String(input.search || '').trim(),
    sort: normalizeSort(input.sort)
  };
}

/** WIQL 可以比對的指派對象字串：「顯示名稱 <網域\帳號>」 */
export function identityValue(person) {
  if (!person) return '';
  if (person.name && person.id && person.name !== person.id) return `${person.name} <${person.id}>`;
  return person.id || person.name;
}

/**
 * 組 WIQL。
 * closedByType：Map<type, string[]> 各工項類型的已結案狀態（依 category，含舊版名稱備援）。
 */
export function buildWiql(q, closedByType = new Map()) {
  const conditions = [];
  if (q.projects.length === 1) conditions.push(`[System.TeamProject] = ${quote(q.projects[0])}`);
  else if (q.projects.length > 1) conditions.push(`[System.TeamProject] IN (${list(q.projects)})`);

  if (q.assignee === 'mine') conditions.push('[System.AssignedTo] = @Me');
  else if (q.assignee === 'unassigned') conditions.push("[System.AssignedTo] = ''");
  else if (q.assignee === 'person') conditions.push(`[System.AssignedTo] = ${quote(identityValue(q.person))}`);

  const types = q.types.length ? q.types : DEFAULT_TYPES;
  if (types.length === 1) conditions.push(`[System.WorkItemType] = ${quote(types[0])}`);
  else conditions.push(`[System.WorkItemType] IN (${list(types)})`);

  if (q.states.length === 1) {
    conditions.push(`[System.State] = ${quote(q.states[0])}`);
  } else if (q.states.length > 1) {
    conditions.push(`[System.State] IN (${list(q.states)})`);
  } else if (q.stateMode !== 'all') {
    // 未結案／已結案：依各類型的狀態分類判斷，不同 Process Template 的狀態名稱可以不同
    const parts = types.map((t) => {
      // 有分類資料就只用分類結果；取不到（舊版 TFS 或該類型查詢失敗）才用常見名稱
      const known = closedByType.get(t);
      const closed = known && known.length ? [...new Set(known)] : [...FALLBACK_CLOSED_STATES];
      const op = q.stateMode === 'open' ? 'NOT IN' : 'IN';
      return { t, clause: `[System.State] ${op} (${list(closed)})` };
    });
    const same = parts.every((p) => p.clause === parts[0].clause);
    if (same) conditions.push(parts[0].clause);
    else {
      conditions.push(`(${parts.map((p) => `([System.WorkItemType] = ${quote(p.t)} AND ${p.clause})`).join(' OR ')})`);
    }
  }

  if (q.search) conditions.push(`[System.Title] CONTAINS ${quote(q.search)}`);

  const field = SORT_FIELDS[q.sort.field];
  const dir = q.sort.dir === 'asc' ? 'ASC' : 'DESC';
  // 以編號當第二排序鍵，相同值的工項順序固定，重新整理時不會跳動
  const order = q.sort.field === 'id' ? `[System.Id] ${dir}` : `[${field}] ${dir}, [System.Id] ${dir}`;
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  return `SELECT [System.Id] FROM WorkItems ${where} ORDER BY ${order}`;
}

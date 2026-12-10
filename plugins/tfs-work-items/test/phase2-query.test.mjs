// 第二階段：多選查詢、狀態分類、#ID 精確查詢、排序、指派對象、偏好保存（Worker，模擬 TFS）
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import activate from '../worker/index.mjs';
import { startMockTfs, makeItems, applyQuery, ME } from './mock-tfs.mjs';
import { normalizeListInput, buildWiql, isClosedState } from '../worker/query.mjs';

const closers = [];
after(async () => { for (const c of closers) await c(); });

async function boot(items, { settings: extra = {}, mock = {}, storage = new Map() } = {}) {
  const tfs = await startMockTfs({ items, ...mock });
  closers.push(tfs.close);
  const handlers = new Map();
  const settings = { tfsUrl: tfs.url, project: '', apiVersion: '5.0', allowInsecureTls: false, authMode: 'pat', defaultAgent: 'claude', ...extra };
  activate({
    log() {},
    settings: { get: async (k) => (k ? settings[k] : { ...settings }), set: async (k, v) => { settings[k] = v; } },
    secrets: { get: async () => 'pat-token', set: async () => {}, delete: async () => {} },
    storage: { get: async (k) => (storage.has(k) ? storage.get(k) : null), set: async (k, v) => { storage.set(k, v); } },
    host: { call: async () => ({}), has: () => false },
    panels: { handle: (n, f) => handlers.set(n, f), post() {} }
  });
  return { tfs, storage, call: (name, input) => handlers.get(name)(input || {}, {}), list: (input) => handlers.get('tfs.listWorkItems')(input || {}, {}) };
}

const ids = (res) => res.items.map((i) => i.id);
const byChangedDesc = (a, b) => (a.changed < b.changed ? 1 : a.changed > b.changed ? -1 : b.id - a.id);

// ---- 多選 ----

test('專案多選：只回傳選取的專案，數量完整', async () => {
  const { tfs, list } = await boot(makeItems());
  const res = await list({ assignee: 'all', projects: ['ProjA', 'ProjC'] });
  const expected = tfs.items.filter((i) => ['ProjA', 'ProjC'].includes(i.project) && i.state !== '已關閉');
  assert.equal(res.total, expected.length);
  assert.ok(res.items.every((i) => ['ProjA', 'ProjC'].includes(i.projectName)));
  assert.ok(res.items.some((i) => i.projectName === 'ProjA') && res.items.some((i) => i.projectName === 'ProjC'));
  const wiql = tfs.log.find((r) => r.path.endsWith('/_apis/wit/wiql'));
  assert.ok(!/\/ProjA\/_apis/.test(wiql.path), '多個專案用 Collection 層級端點');
  assert.match(JSON.parse(wiql.body).query, /\[System\.TeamProject\] IN \('ProjA', 'ProjC'\)/);
});

test('單一專案仍用專案層級端點（與第一階段相同）', async () => {
  const { tfs, list } = await boot(makeItems());
  await list({ assignee: 'all', projects: ['ProjB'] });
  assert.ok(tfs.log.some((r) => r.path.endsWith('/ProjB/_apis/wit/wiql')));
});

test('類型多選：未選 = 不限類型（只排除隱藏類型）；選了就照選擇查詢', async () => {
  const items = makeItems({ perProject: { ProjA: 60 } });
  Object.assign(items[0], { type: '需求', state: '作用中' });
  Object.assign(items[1], { type: 'Test Case', state: '作用中' });
  Object.assign(items[2], { type: 'Shared Steps', state: '作用中' });
  const { tfs, list } = await boot(items);
  const none = await list({ assignee: 'all', types: [], stateMode: 'all' });
  assert.equal(none.total, items.length - 1, '不限類型：含需求與 Test Case，只排除 HiddenCategory 的 Shared Steps');
  assert.ok(!none.items.some((i) => i.type === 'Shared Steps'));
  assert.match(JSON.parse(tfs.log.find((r) => r.path.endsWith('/wiql')).body).query, /\[System\.WorkItemType\] NOT IN \([^)]*'Shared Steps'/);
  assert.ok(!/'Task', 'Bug'/.test(JSON.parse(tfs.log.find((r) => r.path.endsWith('/wiql')).body).query), '不再寫死 Task、Bug');
  const req = await list({ assignee: 'all', types: ['需求'] });
  assert.deepEqual(ids(req), [items[0].id]);
  const bugAndReq = await list({ assignee: 'all', types: ['Bug', '需求'] });
  assert.ok(bugAndReq.items.every((i) => ['Bug', '需求'].includes(i.type)));
  assert.ok(bugAndReq.items.some((i) => i.type === '需求') && bugAndReq.items.some((i) => i.type === 'Bug'));
  // 明確選了隱藏類型也照查
  assert.deepEqual(ids(await list({ assignee: 'all', types: ['Shared Steps'] })), [items[2].id]);
});

test('專案＋類型＋狀態同時多選', async () => {
  const { tfs, list } = await boot(makeItems());
  const res = await list({ assignee: 'all', projects: ['ProjA', 'ProjB'], types: ['Bug'], states: ['已提議', '作用中'] });
  const expected = tfs.items.filter((i) => ['ProjA', 'ProjB'].includes(i.project) && i.type === 'Bug' && ['已提議', '作用中'].includes(i.state));
  assert.equal(res.total, expected.length);
  assert.ok(expected.length > 10);
});

// ---- 狀態分類 ----

test('未結案／已結案／全部狀態：依 states 端點的 category 判斷，不同 Process 的名稱都正確', async () => {
  const items = makeItems({ perProject: { ProjA: 40, Scrum: 40 } });
  // Scrum 專案使用英文狀態：Done 是已結案，Approved 是進行中
  const scrumStates = ['New', 'Approved', 'Committed', 'Done'];
  items.filter((i) => i.project === 'Scrum').forEach((i, n) => { i.state = scrumStates[n % 4]; });
  const stateMeta = {
    Scrum: [
      { name: 'New', category: 'Proposed' }, { name: 'Approved', category: 'InProgress' },
      { name: 'Committed', category: 'InProgress' }, { name: 'Done', category: 'Completed' }
    ]
  };
  const { tfs, list } = await boot(items, { mock: { stateMeta } });
  const closedNames = new Set(['已關閉', 'Done']);
  const open = await list({ assignee: 'all', projects: ['ProjA', 'Scrum'], stateMode: 'open' });
  assert.equal(open.total, tfs.items.filter((i) => !closedNames.has(i.state)).length);
  assert.ok(open.items.every((i) => !closedNames.has(i.state)));
  const closed = await list({ assignee: 'all', projects: ['ProjA', 'Scrum'], stateMode: 'closed' });
  assert.equal(closed.total, tfs.items.filter((i) => closedNames.has(i.state)).length);
  assert.ok(closed.items.some((i) => i.state === 'Done') && closed.items.some((i) => i.state === '已關閉'));
  const all = await list({ assignee: 'all', projects: ['ProjA', 'Scrum'], stateMode: 'all' });
  assert.equal(all.total, tfs.items.length);
});

test('自訂狀態名稱也能依分類判斷（不靠固定英文名稱）', async () => {
  const items = makeItems({ perProject: { Custom: 30 } });
  items.forEach((i, n) => { i.state = n % 2 ? '結案歸檔' : '處理中'; });
  const stateMeta = { Custom: [{ name: '處理中', category: 'InProgress' }, { name: '結案歸檔', category: 'Completed' }] };
  const { list } = await boot(items, { mock: { stateMeta } });
  const open = await list({ assignee: 'all', projects: ['Custom'] });
  assert.ok(open.items.length > 0 && open.items.every((i) => i.state === '處理中'));
  const closed = await list({ assignee: 'all', projects: ['Custom'], stateMode: 'closed' });
  assert.ok(closed.items.length > 0 && closed.items.every((i) => i.state === '結案歸檔'));
});

test('篩選選項：類型由 TFS 動態取得（含顏色、Test Case，排除隱藏類型）與狀態分類', async () => {
  const { call } = await boot(makeItems());
  const res = await call('tfs.listFilterOptions', { projects: ['ProjA'] });
  const names = res.types.map((t) => t.name);
  assert.deepEqual(names.sort(), ['Bug', 'Task', 'Test Case', '需求'].sort());
  assert.equal(res.types.find((t) => t.name === 'Bug').color, '#CC293D');
  assert.ok(res.hiddenTypes.includes('Shared Steps'));
  assert.deepEqual(res.states.map((s) => [s.name, s.closed]), [['已提議', false], ['作用中', false], ['已解決', false], ['已關閉', true]]);
});

test('isClosedState：有 category 用 category，沒有才用名稱', () => {
  assert.equal(isClosedState({ name: 'Done', category: 'InProgress' }), false);
  assert.equal(isClosedState({ name: '封存', category: 'Removed' }), true);
  assert.equal(isClosedState({ name: 'Closed' }), true);
  assert.equal(isClosedState('作用中'), false);
});

// ---- #ID 精確查詢 ----

test('#ID 精確查詢：不受專案、類型、狀態、指派篩選限制（含已結案工項）', async () => {
  const items = makeItems();
  const target = items.find((i) => i.state === '已關閉' && i.project === 'ProjC' && i.assignedTo !== ME);
  assert.ok(target, '測試資料要有符合的工項');
  const { list } = await boot(items);
  const res = await list({ search: `#${target.id}`, projects: ['ProjA'], types: [target.type === 'Bug' ? 'Task' : 'Bug'], stateMode: 'open', states: ['作用中'], assignee: 'mine' });
  assert.deepEqual(ids(res), [target.id]);
  assert.equal(res.items[0].state, '已關閉');
  assert.equal(res.exactId, target.id);
  // 純數字也視為編號
  assert.deepEqual(ids(await list({ search: String(target.id) })), [target.id]);
});

test('#ID 精確查詢仍遵守 TFS 權限：403 時回傳 0 筆，不顯示內容', async () => {
  const items = makeItems({ perProject: { ProjA: 10 } });
  items[3].forbidden = true;
  const { list } = await boot(items);
  const res = await list({ search: `#${items[3].id}` });
  assert.equal(res.total, 0);
  assert.equal(res.notFound, true);
});

// ---- 指派對象 ----

test('指派對象：指派給我、未指派、指定人員', async () => {
  const { tfs, list } = await boot(makeItems());
  const open = tfs.items.filter((i) => i.state !== '已關閉');
  const mine = await list({ assignee: 'mine' });
  assert.equal(mine.total, open.filter((i) => i.assignedTo === ME).length);
  const unassigned = await list({ assignee: 'unassigned' });
  assert.equal(unassigned.total, open.filter((i) => !i.assignedTo).length);
  assert.ok(unassigned.items.every((i) => !i.assignedTo));
  const ming = await list({ assignee: 'person', person: { name: '王小明', id: 'CORP\\ming' } });
  assert.equal(ming.total, open.filter((i) => i.assignedTo?.uniqueName === 'CORP\\ming').length);
  assert.ok(ming.items.every((i) => i.assignedTo === '王小明' && i.assignedToId === 'CORP\\ming'));
  // 指定人員但沒有名稱時退回「指派給我」，不會查全部
  assert.equal((await list({ assignee: 'person', person: {} })).total, mine.total);
});

test('舊參數 scope / type / project / state 仍相容', () => {
  const q = normalizeListInput({ scope: 'all', type: 'Bug', project: 'P1', state: '作用中' });
  assert.deepEqual([q.assignees, q.types, q.projects, q.states], [{ me: false, none: false, people: [] }, ['Bug'], ['P1'], ['作用中']]);
  assert.deepEqual(normalizeListInput({ type: 'All' }).types, [], '舊參數 All = 不限類型');
  assert.deepEqual(normalizeListInput({}).assignees, { me: true, none: false, people: [] }, '沒有指定時是指派給我');
  assert.deepEqual(normalizeListInput({ assignee: 'person', person: { name: '王小明', id: 'CORP\\ming' } }).assignees.people,
    [{ name: '王小明', account: 'CORP\\ming', id: '', mail: '' }], '第二階段初版的 person.id 是帳號');
  const d = normalizeListInput({ project: '__ALL__' }, { project: 'Def' });
  assert.deepEqual(d.projects, []);
  assert.deepEqual(normalizeListInput({}, { project: 'Def' }).projects, ['Def'], '沒傳 project 時用預設專案（第一階段行為）');
});

// ---- 排序 ----

const SORTS = [
  ['changed', 'desc'], ['changed', 'asc'], ['created', 'desc'], ['created', 'asc'],
  ['id', 'desc'], ['id', 'asc'], ['priority', 'asc'], ['priority', 'desc'], ['title', 'asc'], ['title', 'desc']
];

test('排序：五種欄位、升冪降冪都與「全部符合工項」排序後的前 N 筆一致', async () => {
  const items = makeItems({ perProject: { ProjA: 400 } });
  const { tfs, list } = await boot(items, { settings: { maxLoadedItems: 120 } });
  for (const [field, dir] of SORTS) {
    const res = await list({ assignee: 'all', sort: { field, dir } });
    const q = normalizeListInput({ assignee: 'all', sort: { field, dir } });
    const expected = applyQuery(tfs.items, buildWiql(q, new Map([['Task', ['已關閉']], ['Bug', ['已關閉']]])));
    assert.equal(res.total, expected.length, `${field} ${dir}`);
    assert.equal(res.truncated, true);
    assert.deepEqual(ids(res), expected.slice(0, 120).map((i) => i.id), `${field} ${dir} 前 120 筆`);
    assert.deepEqual(res.sort, { field, dir });
  }
});

test('排序穩定：相同優先權以編號排序，重複查詢順序不變；空值排最後', async () => {
  const items = makeItems({ perProject: { ProjA: 200 } });
  const { list } = await boot(items);
  const a = await list({ assignee: 'all', sort: { field: 'priority', dir: 'asc' } });
  const b = await list({ assignee: 'all', sort: { field: 'priority', dir: 'asc' } });
  assert.deepEqual(ids(a), ids(b));
  for (let i = 1; i < a.items.length; i++) {
    const p = a.items[i - 1];
    const c = a.items[i];
    if (p.priority === c.priority) assert.ok(p.id < c.id, `同優先權 ${p.priority} 要依編號升冪`);
    if (p.priority === null) assert.equal(c.priority, null, '空值要在最後');
  }
  assert.match(buildWiql(normalizeListInput({ sort: { field: 'priority', dir: 'asc' } })), /ORDER BY \[Microsoft\.VSTS\.Common\.Priority\] ASC, \[System\.Id\] ASC$/);
  assert.match(buildWiql(normalizeListInput({})), /ORDER BY \[System\.ChangedDate\] DESC, \[System\.Id\] DESC$/, '預設：最後更新、降冪');
});

test('排序欄位不合法時回到預設，不會組出錯誤的 WIQL', () => {
  const q = normalizeListInput({ sort: { field: 'System.Title; DROP', dir: 'sideways' } });
  assert.deepEqual(q.sort, { field: 'changed', dir: 'desc' });
});

test('特殊字元：專案、類型、狀態、人員名稱的單引號都會被跳脫', () => {
  const w = buildWiql(normalizeListInput({ projects: ["O'P", 'X'], types: ["T'1"], states: ["Won't fix"], assignee: 'person', person: { name: "O'Neil", id: '' } }));
  assert.match(w, /IN \('O''P', 'X'\)/);
  assert.match(w, /\[System\.WorkItemType\] = 'T''1'/);
  assert.match(w, /\[System\.State\] = 'Won''t fix'/);
  assert.match(w, /\[System\.AssignedTo\] = 'O''Neil'/);
});

// ---- 偏好保存 ----

test('偏好保存：寫入外掛儲存區，重新啟動 Worker 後可讀回', async () => {
  const storage = new Map();
  const a = await boot(makeItems({ perProject: { ProjA: 5 } }), { storage });
  assert.deepEqual(await a.call('prefs.get'), { supported: true, prefs: null });
  const prefs = { version: 2, favorites: ['ProjA'], recentSearches: ['登入', '#123'], query: { range: 'favorites', sort: { field: 'title', dir: 'asc' } } };
  await a.call('prefs.set', { prefs });
  const b = await boot(makeItems({ perProject: { ProjA: 5 } }), { storage });
  assert.deepEqual((await b.call('prefs.get')).prefs, prefs);
  await assert.rejects(b.call('prefs.set', { prefs: null }), /格式/);
});

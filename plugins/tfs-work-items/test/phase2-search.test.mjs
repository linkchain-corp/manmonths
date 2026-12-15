import './helpers/isolate-cache.mjs';
// 第二階段追加：完整工項搜尋與篩選（動態類型與狀態、人員搜尋、進階篩選），Worker ＋ 模擬 TFS
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import activate from '../worker/index.mjs';
import { startMockTfs, makeItems, ME, PEOPLE, MOCK_TODAY } from './mock-tfs.mjs';
import { normalizeListInput, buildWiql, advancedCount, normalizeDateRange, classifyTypeStates } from '../worker/query.mjs';

const closers = [];
after(async () => { for (const c of closers) await c(); });

async function boot(items, { settings: extra = {}, mock = {} } = {}) {
  const tfs = await startMockTfs({ items, ...mock });
  closers.push(tfs.close);
  const handlers = new Map();
  const settings = { tfsUrl: tfs.url, project: '', apiVersion: '5.0', allowInsecureTls: false, authMode: 'pat', defaultAgent: 'claude', ...extra };
  activate({
    log() {},
    settings: { get: async (k) => (k ? settings[k] : { ...settings }), set: async (k, v) => { settings[k] = v; } },
    secrets: { get: async () => 'pat-token', set: async () => {}, delete: async () => {} },
    storage: { get: async () => null, set: async () => {} },
    host: { call: async () => ({}), has: () => false },
    panels: { handle: (n, f) => handlers.set(n, f), post() {} }
  });
  const call = (name, input) => handlers.get(name)(input || {}, {});
  return { tfs, call, list: (input) => call('tfs.listWorkItems', input) };
}

const ids = (res) => res.items.map((i) => i.id).sort((a, b) => a - b);
const idsOf = (arr) => arr.map((i) => i.id).sort((a, b) => a - b);
const lastWiql = (tfs) => JSON.parse(tfs.log.filter((r) => r.path.endsWith('/wiql')).at(-1).body).query;
const MING2 = PEOPLE[2];
const MEI = PEOPLE[3];

// ---- 動態工項類型與狀態 ----

const PROCESS = {
  // Agile
  AgileProj: {
    types: [{ name: 'Epic', color: 'FF7B00' }, { name: 'Feature', color: '773B93' }, { name: 'User Story', color: '009CCC' }, { name: 'Task', color: 'F2CB1D' }, { name: 'Bug', color: 'CC293D' }, { name: 'Issue', color: 'B4009E' }],
    states: [{ name: 'New', category: 'Proposed' }, { name: 'Active', category: 'InProgress' }, { name: 'Resolved', category: 'Resolved' }, { name: 'Closed', category: 'Completed' }, { name: 'Removed', category: 'Removed' }]
  },
  // Scrum
  ScrumProj: {
    types: [{ name: 'Epic', color: 'FF7B00' }, { name: 'Product Backlog Item', color: '009CCC' }, { name: 'Task', color: 'F2CB1D' }, { name: 'Bug', color: 'CC293D' }, { name: 'Impediment', color: 'B4009E' }, { name: 'Test Case', color: '004B50' }],
    states: [{ name: 'New', category: 'Proposed' }, { name: 'Approved', category: 'Proposed' }, { name: 'Committed', category: 'InProgress' }, { name: 'Done', category: 'Completed' }, { name: 'Removed', category: 'Removed' }]
  },
  // CMMI ＋ 自訂類型：自訂類型的「Done」是進行中（與 Scrum 的 Done 衝突）
  CmmiProj: {
    types: [{ name: 'Requirement', color: '009CCC' }, { name: 'Task', color: 'F2CB1D' }, { name: 'Bug', color: 'CC293D' }, { name: '客戶回報', color: '339933' }],
    states: [{ name: 'Proposed', category: 'Proposed' }, { name: 'Active', category: 'InProgress' }, { name: 'Resolved', category: 'Resolved' }, { name: 'Closed', category: 'Completed' }],
    custom: [{ name: '待處理', category: 'Proposed' }, { name: 'Done', category: 'InProgress' }, { name: '已結案', category: 'Completed' }]
  }
};

function processItems() {
  const items = makeItems({ perProject: { AgileProj: 60, ScrumProj: 60, CmmiProj: 60 } });
  const counters = {};
  for (const it of items) {
    const p = PROCESS[it.project];
    const n = (counters[it.project] = (counters[it.project] || 0) + 1);
    it.type = p.types[n % p.types.length].name;
    const states = it.type === '客戶回報' ? p.custom : p.states;
    it.state = states[n % states.length].name;
  }
  const stateMeta = { 'CmmiProj|客戶回報': PROCESS.CmmiProj.custom };
  for (const [proj, p] of Object.entries(PROCESS)) stateMeta[proj] = p.states;
  const projectTypes = Object.fromEntries(Object.entries(PROCESS).map(([k, v]) => [k, v.types]));
  return { items, mock: { stateMeta, projectTypes } };
}

const closedOf = (it) => {
  const p = PROCESS[it.project];
  const states = it.type === '客戶回報' ? p.custom : p.states;
  const c = states.find((s) => s.name === it.state).category;
  return c === 'Completed' || c === 'Removed';
};

test('跨專案類型整合與去重：Epic、Feature、User Story、PBI、Requirement、Issue、Test Case、自訂類型', async () => {
  const { items, mock } = processItems();
  const { call } = await boot(items, { mock });
  const res = await call('tfs.listFilterOptions', { projects: [] });
  const names = res.types.map((t) => t.name);
  for (const n of ['Epic', 'Feature', 'User Story', 'Product Backlog Item', 'Requirement', 'Task', 'Bug', 'Issue', 'Impediment', 'Test Case', '客戶回報']) {
    assert.ok(names.includes(n), `應包含 ${n}`);
  }
  assert.equal(names.length, new Set(names).size, '類型名稱不重複');
  assert.equal(res.types.find((t) => t.name === 'Task').projects, 3, 'Task 出現在 3 個專案');
  assert.equal(res.types.find((t) => t.name === 'Epic').projects, 2);
  assert.equal(res.projectCount, 3);
  // 狀態去重，並標示屬於哪些類型
  const done = res.states.filter((s) => s.name === 'Done');
  assert.equal(done.length, 1);
  assert.ok(done[0].types.includes('Task') && done[0].types.includes('客戶回報'));
  // 只看選取的類型：Requirement 只有 CMMI 的狀態
  const req = await call('tfs.listFilterOptions', { projects: [], types: ['Requirement'] });
  assert.deepEqual(req.states.map((s) => s.name), ['Proposed', 'Active', 'Resolved', 'Closed']);
});

test('跨 Process 的未結案／已結案：類型不限時也正確，同名狀態分類衝突（自訂類型的 Done）會依類型分開判斷', async () => {
  const { items, mock } = processItems();
  const { tfs, list } = await boot(items, { mock });
  const open = await list({ assignee: 'all', stateMode: 'open' });
  assert.deepEqual(ids(open), idsOf(items.filter((i) => !closedOf(i))));
  assert.ok(open.items.some((i) => i.type === '客戶回報' && i.state === 'Done'), '自訂類型的 Done 是進行中，要出現在未結案');
  assert.ok(!open.items.some((i) => i.type !== '客戶回報' && i.state === 'Done'), 'Scrum 的 Done 已結案，不出現');
  // 第三階段：狀態依「專案 × 類型」判斷；CmmiProj 的已結案狀態不含 Done，ScrumProj 的含 Done
  const w = lastWiql(tfs);
  const cmmi = /\[System\.TeamProject\] = 'CmmiProj' AND \[System\.State\] NOT IN \(([^)]*)\)/.exec(w);
  assert.ok(cmmi, w);
  assert.ok(cmmi[1].includes("'已結案'") && !cmmi[1].includes("'Done'"), cmmi[1]);
  assert.match(w, /'ScrumProj'\)? AND \[System\.State\] NOT IN \([^)]*'Done'/);
  const closed = await list({ assignee: 'all', stateMode: 'closed' });
  assert.deepEqual(ids(closed), idsOf(items.filter(closedOf)));
  const all = await list({ assignee: 'all', stateMode: 'all' });
  assert.equal(all.total, items.length);
  // 跨專案選多個類型
  const sel = await list({ assignee: 'all', types: ['Epic', 'User Story', 'Product Backlog Item'], stateMode: 'all' });
  assert.deepEqual(ids(sel), idsOf(items.filter((i) => ['Epic', 'User Story', 'Product Backlog Item'].includes(i.type))));
});

test('各種工項類型在清單資料中都完整（類型、標籤、建立者、Iteration）', async () => {
  const { items, mock } = processItems();
  const { list } = await boot(items, { mock });
  const res = await list({ assignee: 'all', stateMode: 'all', types: ['Feature', 'Impediment', '客戶回報'] });
  assert.ok(res.items.length > 0);
  for (const it of res.items) {
    const src = items.find((x) => x.id === it.id);
    assert.equal(it.type, src.type);
    assert.equal(it.title, src.title);
    assert.equal(it.iterationPath, src.iteration);
    assert.deepEqual(it.tags, String(src.tags || '').split(';').map((t) => t.trim()).filter(Boolean));
    assert.equal(it.createdById, src.createdBy.uniqueName);
  }
});

test('類別端點不可用時，以常見名稱排除隱藏類型', async () => {
  const items = makeItems({ perProject: { ProjA: 20 } });
  items[0].type = 'Test Plan';
  items[1].type = 'Test Case';
  const { list, call } = await boot(items, { mock: { categories: false, types: ['Task', 'Bug', 'Test Case', 'Test Plan'] } });
  const opts = await call('tfs.listFilterOptions', { projects: ['ProjA'] });
  assert.deepEqual(opts.types.map((t) => t.name).sort(), ['Bug', 'Task', 'Test Case']);
  const res = await list({ assignee: 'all', stateMode: 'all' });
  assert.equal(res.total, 19);
});

// ---- 人員搜尋 ----

test('人員搜尋：依姓名、帳號、Email 查 TFS（identities），同名不同帳號分開列出，排除群組', async () => {
  const { tfs, call } = await boot(makeItems({ perProject: { ProjA: 5 } }));
  const byName = await call('tfs.searchPeople', { text: '王小' });
  assert.equal(byName.source, 'identities');
  assert.deepEqual(byName.people.map((p) => p.account), ['CORP\\ming', 'CORP\\ming2']);
  assert.ok(byName.people.every((p) => p.name === '王小明' && p.id && p.mail));
  assert.deepEqual((await call('tfs.searchPeople', { text: 'yating' })).people.map((p) => p.name), ['Lin Ya-Ting']);
  assert.deepEqual((await call('tfs.searchPeople', { text: 'mei.chen@' })).people.map((p) => p.account), ['CORP\\mei']);
  // 少於 2 個字不查詢，避免一次載入大量人員
  const before = tfs.log.length;
  assert.deepEqual((await call('tfs.searchPeople', { text: '王' })).people, []);
  assert.equal(tfs.log.length, before);
  // 同樣的字有快取
  await call('tfs.searchPeople', { text: '王小' });
  assert.equal(tfs.log.length, before);
});

test('人員搜尋：identities 找不到或失敗時改用 Identity Picker，並以身分 id 確認「網域\\帳號」；兩者都失敗時回報錯誤，不產生假資料', async () => {
  const a = await boot(makeItems({ perProject: { ProjA: 5 } }), { mock: { identities: 'empty' } });
  const res = await a.call('tfs.searchPeople', { text: '陳美' });
  assert.equal(res.source, 'identityPicker');
  assert.deepEqual(res.people, [{ name: '陳美華', account: 'CORP\\mei', id: 'guid-mei', mail: 'mei.chen@corp.example' }], 'DNS 網域 corp.example 會被確認成 CORP');
  const b = await boot(makeItems({ perProject: { ProjA: 5 } }), { mock: { identities: false } });
  const rb = await b.call('tfs.searchPeople', { text: '陳美' });
  assert.equal(rb.source, 'identityPicker');
  assert.equal(rb.people[0].account, 'corp.example\\mei', '無法確認時沿用 Identity Picker 的帳號');
  const c = await boot(makeItems({ perProject: { ProjA: 5 } }), { mock: { identityPicker: false, identities: false } });
  await assert.rejects(c.call('tfs.searchPeople', { text: '陳美' }), /無法搜尋 TFS 人員/);
});

test('目前登入者：connectionData', async () => {
  const { call } = await boot(makeItems({ perProject: { ProjA: 5 } }));
  assert.deepEqual(await call('tfs.getMe'), { name: ME.displayName, account: ME.uniqueName, id: 'guid-me' });
  // 內部部署 TFS 的 connectionData 只有帳號沒有網域：以 identities 依 ID 補齊，才能與人員搜尋結果比對
  const b = await boot(makeItems({ perProject: { ProjA: 5 } }), { mock: { meAccountNoDomain: true } });
  assert.equal((await b.call('tfs.getMe')).account, ME.uniqueName);
});

test('指派對象多選：目前登入者＋未指派＋指定人員；同名人員依帳號區分', async () => {
  const items = makeItems({ perProject: { ProjA: 90 } });
  items.slice(0, 5).forEach((i) => { i.assignedTo = MING2; });
  const { tfs, list } = await boot(items);
  const pick = (p) => ({ name: p.displayName, account: p.uniqueName, id: p.id, mail: p.mail });
  const res = await list({ assignees: { me: true, none: true, people: [pick(MING2)] }, stateMode: 'all' });
  assert.deepEqual(ids(res), idsOf(items.filter((i) => i.assignedTo === ME || !i.assignedTo || i.assignedTo === MING2)));
  assert.match(lastWiql(tfs), /\(\[System\.AssignedTo\] = @Me OR \[System\.AssignedTo\] = '' OR \[System\.AssignedTo\] = '王小明 <CORP\\ming2>'\)/);
  // 只選 CORP\ming2：不會混入另一位王小明（CORP\ming）
  const only = await list({ assignees: { people: [pick(MING2)] }, stateMode: 'all' });
  assert.deepEqual(ids(only), idsOf(items.slice(0, 5)));
  // 兩位以上用 IN
  const two = await list({ assignees: { people: [pick(MING2), pick(PEOPLE[1])] }, stateMode: 'all' });
  assert.match(lastWiql(tfs), /\[System\.AssignedTo\] IN \('王小明 <CORP\\ming2>', '王小明 <CORP\\ming>'\)/);
  assert.deepEqual(ids(two), idsOf(items.filter((i) => i.assignedTo === MING2 || i.assignedTo?.uniqueName === 'CORP\\ming')));
  // 全部人員：沒有指派條件
  const all = await list({ assignees: {}, stateMode: 'all' });
  assert.equal(all.total, items.length);
  assert.ok(!/AssignedTo/.test(lastWiql(tfs)));
});

test('建立者：目前登入者＋指定人員（沒有「未指派」）', async () => {
  const items = makeItems({ perProject: { ProjA: 80 } });
  const { tfs, list } = await boot(items);
  const res = await list({ assignees: {}, stateMode: 'all', creators: { me: true, none: true, people: [{ name: MEI.displayName, account: MEI.uniqueName }] } });
  assert.deepEqual(ids(res), idsOf(items.filter((i) => i.createdBy === ME || i.createdBy === MEI)));
  assert.ok(!/CreatedBy\] = ''/.test(lastWiql(tfs)));
});

// ---- 進階篩選 ----

const dayStart = (s) => Date.parse(`${s}T00:00:00Z`);
const minus = (days) => dayStart(MOCK_TODAY) - days * 86400000;

test('優先權、Iteration、Area、標籤（任一／全部）：伺服器端篩選，結果與完整資料一致', async () => {
  const items = makeItems({ perProject: { ProjA: 150, ProjB: 80 } });
  const { tfs, list } = await boot(items);
  const base = { assignees: {}, stateMode: 'all' };
  const prio = await list({ ...base, priorities: [1, 2] });
  assert.deepEqual(ids(prio), idsOf(items.filter((i) => [1, 2].includes(i.priority))));
  const iter = await list({ ...base, iterations: ['ProjA\\Release 1\\Sprint 2', 'ProjB\\Release 1'] });
  assert.deepEqual(ids(iter), idsOf(items.filter((i) => i.iteration === 'ProjA\\Release 1\\Sprint 2' || i.iteration.startsWith('ProjB\\Release 1\\'))));
  assert.match(lastWiql(tfs), /\(\[System\.IterationPath\] UNDER 'ProjA\\Release 1\\Sprint 2' OR \[System\.IterationPath\] UNDER 'ProjB\\Release 1'\)/);
  const area = await list({ ...base, areas: ['ProjA\\前端'] });
  assert.deepEqual(ids(area), idsOf(items.filter((i) => i.area === 'ProjA\\前端')));
  const tags = (i) => String(i.tags || '').split(';').map((t) => t.trim());
  const any = await list({ ...base, tags: ['UI', 'API'] });
  assert.deepEqual(ids(any), idsOf(items.filter((i) => tags(i).includes('UI') || tags(i).includes('API'))));
  const allTags = await list({ ...base, tags: ['UI', '緊急'], tagMode: 'all' });
  assert.deepEqual(ids(allTags), idsOf(items.filter((i) => tags(i).includes('UI') && tags(i).includes('緊急'))));
  assert.ok(allTags.total > 0 && allTags.total < any.total + 1000);
});

test('建立時間與最後更新時間區間：預設區間（@Today）與自訂日期（含結束當天）', async () => {
  const items = makeItems({ perProject: { ProjA: 300 } });
  const { tfs, list } = await boot(items);
  const base = { assignees: {}, stateMode: 'all' };
  const recent = await list({ ...base, changed: { preset: '7d' } });
  assert.match(lastWiql(tfs), /\[System\.ChangedDate\] >= @Today - 7/);
  assert.deepEqual(ids(recent), idsOf(items.filter((i) => Date.parse(i.changed) >= minus(7))));
  const created = await list({ ...base, created: { preset: 'custom', from: '2026-01-05', to: '2026-01-10' } });
  assert.deepEqual(ids(created), idsOf(items.filter((i) => Date.parse(i.created) >= dayStart('2026-01-05') && Date.parse(i.created) < dayStart('2026-01-11'))));
  assert.ok(created.total > 0);
  assert.match(lastWiql(tfs), /\[System\.CreatedDate\] >= '2026-01-05' AND \[System\.CreatedDate\] < '2026-01-11'/);
  // 只有開始或結束日期
  const after = await list({ ...base, created: { preset: 'custom', from: '2026-01-15' } });
  assert.deepEqual(ids(after), idsOf(items.filter((i) => Date.parse(i.created) >= dayStart('2026-01-15'))));
  // 日期顛倒會自動對調；格式錯誤視為沒有條件
  assert.deepEqual(normalizeDateRange({ preset: 'custom', from: '2026-03-01', to: '2026-01-01' }), { preset: 'custom', from: '2026-01-01', to: '2026-03-01' });
  assert.equal(normalizeDateRange({ preset: 'custom', from: '2026-02-30' }), null);
  assert.equal(normalizeDateRange({ preset: 'custom', from: "2026-01-01' OR 1=1" }), null);
});

test('所有條件可組合，且由伺服器端篩選：載入上限很小時，總數仍是完整符合筆數', async () => {
  const items = makeItems({ perProject: { ProjA: 400, ProjB: 300 } });
  const { list } = await boot(items, { settings: { maxLoadedItems: 50 } });
  const input = {
    projects: ['ProjA', 'ProjB'], types: ['Task', 'Bug'], stateMode: 'open',
    assignees: { me: true, none: true }, creators: { me: true, people: [{ name: '王小明', account: 'CORP\\ming' }] },
    priorities: [1, 2, 3], iterations: ['ProjA\\Release 1', 'ProjB\\Release 1\\Sprint 1'], areas: ['ProjA\\後端', 'ProjB'],
    tags: ['緊急'], changed: { preset: '90d' }
  };
  const tags = (i) => String(i.tags || '').split(';').map((t) => t.trim());
  const expected = items.filter((i) => i.state !== '已關閉' && (i.assignedTo === ME || !i.assignedTo)
    && (i.createdBy === ME || i.createdBy?.uniqueName === 'CORP\\ming') && [1, 2, 3].includes(i.priority)
    && (i.iteration.startsWith('ProjA\\Release 1\\') || i.iteration === 'ProjB\\Release 1\\Sprint 1')
    && (i.area === 'ProjA\\後端' || i.area.startsWith('ProjB\\')) && tags(i).includes('緊急') && Date.parse(i.changed) >= minus(90));
  const res = await list(input);
  assert.equal(res.total, expected.length);
  assert.ok(expected.length > 0, '測試資料要有符合的工項');
  assert.equal(res.filteredBy, 'server');
  if (expected.length <= 50) assert.deepEqual(ids(res), idsOf(expected));
  else assert.equal(res.truncated, true);
  assert.ok(res.items.every((i) => expected.some((e) => e.id === i.id)));
});

test('#ID 精確查詢也不受進階篩選限制', async () => {
  const items = makeItems({ perProject: { ProjA: 30 } });
  const target = items.find((i) => i.priority === 4);
  const { list } = await boot(items);
  const res = await list({ search: `#${target.id}`, priorities: [1], tags: ['不存在'], created: { preset: 'today' } });
  assert.deepEqual(ids(res), [target.id]);
});

test('Iteration／Area 選項：依專案讀取 classificationnodes，組成 WIQL 可用的路徑', async () => {
  const { call } = await boot(makeItems({ perProject: { ProjA: 20, ProjB: 10 } }));
  const it = await call('tfs.listPaths', { kind: 'iterations', projects: ['ProjA'] });
  assert.deepEqual(it.projects.map((p) => p.project), ['ProjA']);
  assert.deepEqual(it.projects[0].paths.map((p) => p.path), ['ProjA', 'ProjA\\Release 1', 'ProjA\\Release 1\\Sprint 1', 'ProjA\\Release 1\\Sprint 2', 'ProjA\\Release 1\\Sprint 3']);
  const ar = await call('tfs.listPaths', { kind: 'areas', projects: [] });
  assert.deepEqual(ar.projects.map((p) => p.project).sort(), ['ProjA', 'ProjB']);
  assert.ok(ar.projects[0].paths.some((p) => p.path.endsWith('\\前端')));
});

test('標籤選項：wit/tags；舊版改用 tagging 端點；都不支援時回報 supported:false', async () => {
  const a = await boot(makeItems({ perProject: { ProjA: 20 } }));
  assert.deepEqual((await a.call('tfs.listTags', { projects: ['ProjA'] })).tags.sort(), ['API', 'UI', '緊急']);
  const b = await boot(makeItems({ perProject: { ProjA: 20 } }), { mock: { tagsApi: 'tagging' } });
  const rb = await b.call('tfs.listTags', { projects: ['ProjA'] });
  assert.equal(rb.supported, true);
  assert.deepEqual(rb.tags.sort(), ['API', 'UI', '緊急']);
  const c = await boot(makeItems({ perProject: { ProjA: 20 } }), { mock: { tagsApi: 'none' } });
  const rc = await c.call('tfs.listTags', { projects: ['ProjA'] });
  assert.equal(rc.supported, false);
  assert.deepEqual(rc.tags, []);
  assert.ok(rc.errors.length > 0);
});

test('進階條件數量與 WIQL 跳脫', () => {
  const q = normalizeListInput({ creators: { me: true }, priorities: [9, 2, '1'], iterations: ["P\\It's"], tags: ["a'b"], created: { preset: 'today' } });
  assert.deepEqual(q.priorities, [1, 2], '只接受 1–4');
  assert.equal(advancedCount(q), 5);
  assert.equal(advancedCount(normalizeListInput({})), 0);
  const w = buildWiql(q);
  assert.match(w, /UNDER 'P\\It''s'/);
  assert.match(w, /CONTAINS 'a''b'/);
  assert.match(w, /\[System\.CreatedDate\] >= @Today(?! -)/);
  const p = buildWiql(normalizeListInput({ assignees: { people: [{ name: "O'Neil", account: "CORP\\o'neil" }] } }));
  assert.match(p, /\[System\.AssignedTo\] = 'O''Neil <CORP\\o''neil>'/);
});

test('實際 TFS 的回應格式：AARRGGBB 類型顏色；不在待辦清單的類型（測試案例）其 Removed 狀態不算結案', async () => {
  // 以下狀態分類取自實際地端 TFS（唯讀探測）的回應
  const testCase = [{ name: '已關閉', category: 'Completed' }, { name: '設計', category: 'Removed' }, { name: '就緒', category: 'Removed' }];
  assert.deepEqual(classifyTypeStates(testCase).map((s) => [s.name, s.closed]), [['已關閉', true], ['設計', false], ['就緒', false]]);
  const feedback = [{ name: '已移除', category: 'Removed' }, { name: '已關閉', category: 'Completed' }, { name: '作用中', category: 'InProgress' }];
  assert.deepEqual(classifyTypeStates(feedback).map((s) => s.closed), [true, true, false], '有一般流程的類型：Removed 才是已移除');
  const items = makeItems({ perProject: { ProjA: 30 } });
  items.forEach((i, n) => { i.type = '測試案例'; i.state = testCase[n % 3].name; });
  const { list, call } = await boot(items, { mock: { types: [{ name: '測試案例', color: 'FF004B50' }, { name: 'Bug', color: 'FFCC293D' }], stateMeta: { 'ProjA|測試案例': testCase } } });
  const opts = await call('tfs.listFilterOptions', { projects: ['ProjA'] });
  assert.equal(opts.types.find((t) => t.name === 'Bug').color, '#CC293D');
  assert.equal(opts.types.find((t) => t.name === '測試案例').color, '#004B50');
  const open = await list({ assignees: {}, types: ['測試案例'] });
  assert.deepEqual(ids(open), idsOf(items.filter((i) => i.state !== '已關閉')), '設計、就緒的測試案例要出現在未結案');
});

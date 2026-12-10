import './helpers/isolate-cache.mjs';
// 第三階段：持久化快取（隔離、過期、清除、毀損重建）、SWR、分頁載入、跨專案狀態、篩選選項分批載入（Worker ＋ 模擬 TFS）
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import activate from '../worker/index.mjs';
import { createCacheStore } from '../worker/cache-store.mjs';
import { buildStateClause, canonicalQueryKey, normalizeListInput, buildWiql } from '../worker/query.mjs';
import { startMockTfs, makeItems } from './mock-tfs.mjs';

const closers = [];
after(async () => { for (const c of closers) await c(); });
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tfs-wi-p3-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 啟動 Worker；cacheDir 相同代表「同一台電腦重新開啟」。
 * 回傳 restart()：以相同設定、相同快取資料夾重新啟動（模擬重開 Orca）。
 */
async function boot({ items = makeItems(), mock = {}, settings: extra = {}, cacheDir = tmpDir(), tfs = null, pat = 'pat-token' } = {}) {
  const server = tfs || await startMockTfs({ items, ...mock });
  if (!tfs) closers.push(server.close);
  const settings = { tfsUrl: server.url, project: '', apiVersion: '5.0', allowInsecureTls: false, authMode: 'pat', defaultAgent: 'claude', ...extra };
  const storage = new Map();
  const posts = [];
  const secret = { pat };
  let handlers;
  const start = () => {
    process.env.TFS_WORK_ITEMS_CACHE_DIR = cacheDir;
    handlers = new Map();
    activate({
      log() {},
      settings: { get: async (k) => (k ? settings[k] : { ...settings }), set: async (k, v) => { settings[k] = v; } },
      secrets: { get: async () => secret.pat, set: async (k, v) => { secret.pat = v; }, delete: async () => { secret.pat = null; } },
      storage: { get: async (k) => (storage.has(k) ? storage.get(k) : null), set: async (k, v) => { storage.set(k, v); } },
      host: { call: async () => ({}), has: () => false },
      panels: { handle: (n, f) => handlers.set(n, f), post: (e, p) => posts.push([e, p]) }
    });
  };
  start();
  const call = (name, input) => handlers.get(name)(input || {}, {});
  return {
    tfs: server, call, settings, storage, posts, secret, cacheDir,
    list: (input) => call('tfs.listWorkItems', input),
    peek: (input) => call('cache.peekList', input),
    restart: async () => { await sleep(80); start(); }
  };
}

const Q = (extra = {}) => ({ assignees: { me: false, none: false, people: [] }, stateMode: 'all', ...extra });
const reqCount = (tfs, re) => tfs.log.filter((r) => re.test(r.path)).length;
const waitFiles = async (dir) => { for (let i = 0; i < 50; i++) { if (fs.existsSync(dir) && fs.readdirSync(dir).length > 2) return; await sleep(20); } };

// ---------------------------------------------------------------- 快取儲存區
test('快取儲存區：寫入讀取、命名空間隔離、過期、容量清理、清除保留設定檔', async () => {
  const dir = tmpDir();
  let now = 1_000_000;
  const s = createCacheStore({ dir, ttlMs: 1000, maxBytes: 64 * 1024, now: () => now });
  const ns1 = await s.hash('user-1');
  const ns2 = await s.hash('user-2');
  assert.notEqual(ns1, ns2);
  await s.set(ns1, 'list', 'k', { a: 1 });
  assert.deepEqual((await s.get(ns1, 'list', 'k')).data, { a: 1 });
  assert.equal(await s.get(ns2, 'list', 'k'), null, '不同身分不共用');
  // 過期
  now += 1001;
  assert.equal(await s.get(ns1, 'list', 'k'), null, '超過有效期限不再使用');
  // 容量：超過上限時刪除最久沒用的
  now += 10;
  const big = 'x'.repeat(10 * 1024);
  for (let i = 0; i < 12; i++) { await s.set(ns1, 'item', String(i), { big }); now += 1; }
  const st = await s.stats();
  assert.ok(st.bytes <= 64 * 1024, `用量 ${st.bytes}`);
  assert.equal(await s.get(ns1, 'item', '0'), null, '最舊的被清掉');
  assert.ok(await s.get(ns1, 'item', '11'), '最新的保留');
  // 清除
  await s.setSession('cred', ns1);
  await s.clear();
  assert.equal((await s.stats()).entries, 0);
  assert.ok(fs.existsSync(path.join(dir, 'meta.json')), '保留鹽值設定檔');
  assert.equal(await s.getSession('cred'), null, '清除時一併清除身分對應');
});

test('快取儲存區：檔案毀損時自動刪除並重建，不影響其他資料', async () => {
  const dir = tmpDir();
  const s = createCacheStore({ dir });
  const ns = await s.hash('u');
  await s.set(ns, 'list', 'a', { ok: 1 });
  await s.set(ns, 'list', 'b', { ok: 2 });
  const files = fs.readdirSync(path.join(dir, ns));
  fs.writeFileSync(path.join(dir, ns, files[0]), '{ 這不是 JSON');
  const s2 = createCacheStore({ dir });
  const got = [await s2.get(ns, 'list', 'a'), await s2.get(ns, 'list', 'b')];
  assert.equal(got.filter(Boolean).length, 1, '毀損的那筆回傳 null，另一筆正常');
  // meta.json 毀損：重建（換新的鹽值，舊資料不再對應）
  fs.writeFileSync(path.join(dir, 'meta.json'), 'garbage');
  const s3 = createCacheStore({ dir });
  await s3.set(await s3.hash('u'), 'list', 'c', { ok: 3 });
  assert.deepEqual((await s3.get(await s3.hash('u'), 'list', 'c')).data, { ok: 3 });
  // 停用：不寫入磁碟
  const s4 = createCacheStore({ dir: tmpDir(), enabled: false });
  assert.equal(await s4.set(await s4.hash('u'), 'list', 'x', 1), false);
});

// ---------------------------------------------------------------- 查詢條件正規化
test('查詢條件正規化：陣列順序、大小寫不同視為同一個查詢；排序不同則不同', () => {
  const a = canonicalQueryKey(normalizeListInput({ projects: ['B', 'A'], types: ['Task', 'Bug'], tags: ['UI', 'api'], assignees: { me: true, none: false, people: [] } }, {}));
  const b = canonicalQueryKey(normalizeListInput({ projects: ['A', 'B'], types: ['Bug', 'Task'], tags: ['API', 'ui'], assignees: { me: true, none: false, people: [] } }, {}));
  assert.equal(a, b);
  const c = canonicalQueryKey(normalizeListInput({ projects: ['A', 'B'], types: ['Bug', 'Task'], tags: ['API', 'ui'], sort: { field: 'id', dir: 'asc' } }, {}));
  assert.notEqual(a, c);
});

// ---------------------------------------------------------------- SWR／持久化
test('重新開啟後先確認身分再取得快取（只呼叫 connectionData，不查詢工項），且查詢條件順序不同也能命中', async () => {
  const w = await boot();
  const q = Q({ projects: ['ProjA', 'ProjB'], types: ['Task', 'Bug'] });
  const res = await w.list({ ...q, pageSize: 100 });
  assert.equal(res.items.length, 100);
  await waitFiles(w.cacheDir);
  await w.restart();
  const before = w.tfs.log.length;
  const hit = await w.peek({ ...q, projects: ['ProjB', 'ProjA'], types: ['Bug', 'Task'] });
  assert.equal(hit.hit, true);
  // 第四階段：重新啟動後先以 connectionData 確認目前身分，確認一致才讀快取；不呼叫工項查詢
  assert.deepEqual(w.tfs.log.slice(before).map((r) => r.path.replace(/^.*?\/_apis/, '/_apis')), ['/_apis/connectionData'], '只確認身分，不查詢工項');
  assert.deepEqual(hit.items.map((i) => i.id), res.items.map((i) => i.id));
  assert.equal(hit.total, res.total);
  assert.ok(hit.cachedAt > 0 && hit.ageMs >= 0);
  assert.equal((await w.peek(Q({ projects: ['ProjC'] }))).hit, false, '其他條件沒有快取');
});

test('分頁載入：總數準確、依伺服器排序繼續載入、受最多載入數限制；重新啟動後仍可載入更多', async () => {
  const w = await boot({ settings: { maxLoadedItems: 230 } });
  const legacy = await w.list(Q()); // 不分頁（舊版行為）：一次載入到上限
  assert.equal(legacy.items.length, 230);
  const p1 = await w.list({ ...Q(), pageSize: 100 });
  assert.equal(p1.total, 350);
  assert.equal(p1.items.length, 100);
  assert.equal(p1.hasMore, true);
  assert.ok(p1.token);
  assert.ok(!('description' in p1.items[0]) || !p1.items[0].description, '清單不含說明欄位');
  const p2 = await w.call('tfs.loadMore', { token: p1.token, offset: 100, count: 100 });
  assert.deepEqual([...p1.items, ...p2.items].map((i) => i.id), legacy.items.slice(0, 200).map((i) => i.id), '與一次載入的順序相同');
  assert.equal(p2.loaded, 200);
  await w.restart();
  const p3 = await w.call('tfs.loadMore', { token: p1.token, offset: 200, count: 100 });
  assert.equal(p3.items.length, 30, '受最多載入數（230）限制');
  assert.equal(p3.hasMore, false);
  assert.deepEqual(p3.items.map((i) => i.id), legacy.items.slice(200, 230).map((i) => i.id));
  // 快取保存目前已載入的範圍；背景更新時保留已載入筆數
  const hit = await w.peek(Q());
  assert.equal(hit.items.length, 230);
  const again = await w.list({ ...Q(), pageSize: 100, keepLoaded: 230 });
  assert.equal(again.items.length, 230);
});

test('工項詳情：說明在需要時讀取並快取；cacheOnly 不呼叫 TFS', async () => {
  const items = makeItems({ perProject: { ProjA: 5 } });
  items[0].description = '<p>說明內容</p>';
  const w = await boot({ items });
  await w.list(Q());
  assert.equal((await w.call('tfs.getWorkItem', { id: items[0].id, cacheOnly: true })).item, null);
  const full = await w.call('tfs.getWorkItem', { id: items[0].id });
  assert.equal(full.item.description, '<p>說明內容</p>');
  await sleep(50);
  const before = w.tfs.log.length;
  const cached = await w.call('tfs.getWorkItem', { id: items[0].id, cacheOnly: true });
  assert.equal(cached.item.description, '<p>說明內容</p>');
  assert.equal(w.tfs.log.length, before);
});

// ---------------------------------------------------------------- 隔離
test('身分隔離：不同 PAT（不同帳號）看不到彼此的快取；登出（清除 PAT）刪除該身分的快取', async () => {
  const control = {};
  const w = await boot({ mock: { control } });
  await w.list(Q());
  await waitFiles(w.cacheDir);
  assert.equal((await w.peek(Q())).hit, true);
  // 換成另一個帳號的 PAT
  w.secret.pat = 'other-users-pat';
  control.userId = 'guid-other';
  await w.restart();
  assert.equal((await w.peek(Q())).hit, false, '新帳號沒有確認過身分前不讀任何快取');
  await w.list(Q());
  await sleep(50);
  assert.equal((await w.peek(Q())).hit, true, '新帳號有自己的快取');
  // 換回原帳號：原本的快取仍在
  w.secret.pat = 'pat-token';
  control.userId = undefined;
  await w.restart();
  assert.equal((await w.peek(Q())).hit, true);
  // 登出：刪除這個身分的快取
  await w.call('tfs.clearPat');
  w.secret.pat = 'pat-token';
  await w.restart();
  assert.equal((await w.peek(Q())).hit, false, '登出後不再顯示前一個身分的資料');
});

test('Collection 隔離：不同 TFS 網址（Collection）不共用快取', async () => {
  const cacheDir = tmpDir();
  const a = await boot({ cacheDir, items: makeItems({ perProject: { ProjA: 20 } }) });
  await a.list(Q());
  await sleep(50);
  const b = await boot({ cacheDir, items: makeItems({ perProject: { ProjZ: 20 } }), mock: { collectionId: '99999999-0000-0000-0000-000000000000' } });
  assert.equal((await b.peek(Q())).hit, false);
  const resB = await b.list(Q());
  assert.ok(resB.items.every((i) => i.projectName === 'ProjZ'));
  await sleep(50);
  assert.ok((await b.peek(Q())).items.every((i) => i.projectName === 'ProjZ'));
});

test('驗證失敗（401）：解除快取對應，重新開啟時不顯示快取；恢復後重新確認身分', async () => {
  const control = {};
  const w = await boot({ mock: { control } });
  await w.list(Q());
  await sleep(50);
  control.authFail = true;
  await assert.rejects(w.list(Q()), /驗證失敗/);
  assert.ok(w.posts.some(([e, p]) => e === 'tfs.cacheReset' && p.reason === 'auth-failed'));
  assert.equal((await w.peek(Q())).hit, false);
  await w.restart();
  assert.equal((await w.peek(Q())).hit, false);
  control.authFail = false;
  await w.list(Q());
  await sleep(50);
  assert.equal((await w.peek(Q())).hit, true);
});

test('快取不含 PAT 或認證資訊；清除快取不影響別名與偏好', async () => {
  const w = await boot({ pat: 'super-secret-pat-123' });
  await w.list(Q());
  await w.call('tfs.listFilterOptions', { projects: [] });
  await w.call('prefs.set', { prefs: { version: 2, projectOrder: ['ProjB', 'ProjA'], favorites: ['ProjC'] } });
  await sleep(100);
  const files = [];
  const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else files.push(p); } };
  walk(w.cacheDir);
  assert.ok(files.length > 3);
  for (const f of files) {
    const t = fs.readFileSync(f, 'utf8');
    assert.ok(!t.includes('super-secret-pat-123') && !t.includes(Buffer.from(':super-secret-pat-123').toString('base64')), `${f} 含有 PAT`);
  }
  await w.call('cache.clear');
  assert.equal((await w.call('cache.stats')).entries, 0);
  assert.deepEqual((await w.call('prefs.get')).prefs.projectOrder, ['ProjB', 'ProjA']);
  assert.equal((await w.peek(Q())).hit, false);
});

test('快取資料夾毀損：自動重建，查詢不受影響', async () => {
  const w = await boot();
  await w.list(Q());
  await sleep(80);
  const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else fs.writeFileSync(p, '\u0000壞掉'); } };
  walk(w.cacheDir);
  await w.restart();
  assert.equal((await w.peek(Q())).hit, false);
  const res = await w.list(Q());
  assert.equal(res.total, 350);
  await sleep(80);
  assert.equal((await w.peek(Q())).hit, true, '重建後重新寫入');
});

test('停用快取：不寫入磁碟並刪除既有快取', async () => {
  const w = await boot();
  await w.list(Q());
  await sleep(50);
  await w.call('tfs.saveConfig', { cacheEnabled: false });
  assert.equal((await w.call('tfs.getConfig')).cacheEnabled, false);
  assert.equal((await w.peek(Q())).hit, false);
  await w.list(Q());
  await sleep(50);
  const st = await w.call('cache.stats');
  assert.equal(st.entries, 0);
  assert.equal(st.enabled, false);
});

test('設定：新的效能設定有預設值、範圍限制，且與舊設定相容', async () => {
  const w = await boot();
  const cfg = await w.call('tfs.getConfig');
  assert.deepEqual([cfg.cacheEnabled, cfg.cacheTtlDays, cfg.cacheMaxMB, cfg.backgroundRefresh, cfg.autoRefreshMinutes, cfg.pageSize], [true, 7, 200, true, 0, 200]);
  await w.call('tfs.saveConfig', { cacheTtlDays: 999, cacheMaxMB: 1, pageSize: 5, autoRefreshMinutes: -3 });
  const c2 = await w.call('tfs.getConfig');
  assert.deepEqual([c2.cacheTtlDays, c2.cacheMaxMB, c2.pageSize, c2.autoRefreshMinutes], [90, 20, 50, 0]);
  assert.equal(c2.maxLoadedItems, 1000, '既有設定不受影響');
});

// ---------------------------------------------------------------- 建立／更新後的快取
test('建立與更新工項後：相關快取套用新內容並標示需重新整理（背景更新後恢復正常）', async () => {
  const items = makeItems({ perProject: { ProjA: 10 } });
  const w = await boot({ items });
  await w.list(Q());
  await sleep(60);
  const target = items[3];
  const upd = await w.call('tfs.updateWorkItem', { id: target.id, state: '已關閉' });
  assert.equal(upd.item.state, '已關閉');
  const p1 = await w.peek(Q());
  assert.equal(p1.items.find((i) => i.id === target.id).state, '已關閉', '舊快取套用更新後的內容');
  assert.equal(p1.invalidated, true);
  assert.equal((await w.call('tfs.getWorkItem', { id: target.id, cacheOnly: true })).item.state, '已關閉', '詳情快取也更新');
  // 重新查詢後快取恢復為最新
  await sleep(5);
  await w.list(Q());
  await sleep(60);
  assert.equal((await w.peek(Q())).invalidated, false);
  // 建立：舊快取標示需重新整理
  const created = await w.call('tfs.createWorkItem', { project: 'ProjA', type: 'Task', title: '新工項' });
  assert.ok(created.item.id);
  assert.equal((await w.peek(Q())).invalidated, true);
});

// ---------------------------------------------------------------- 跨專案狀態
test('跨專案狀態：依專案 × 類型判斷；同名類型在不同專案狀態不同時分開處理', () => {
  const table = new Map([
    ['A', new Map([['Task', { closed: ['Done'], open: ['New'] }], ['Bug', { closed: ['Closed'], open: ['Active'] }]])],
    ['B', new Map([['Task', { closed: ['Closed'], open: ['Done'] }]])] // 自訂流程：Done 是進行中
  ]);
  const q = normalizeListInput({ stateMode: 'open', assignees: { me: false, none: false, people: [] } }, {});
  const r = buildStateClause(q, table, ['A', 'B', 'C']);
  assert.equal(r.coverage.mode, 'grouped');
  assert.deepEqual(r.coverage.fallback, ['C'], '沒有資料的專案明確降級');
  assert.match(r.clause, /\[System\.TeamProject\] = 'B'/);
  const bPart = /\[System\.TeamProject\] = 'B' AND \[System\.State\] NOT IN \(([^)]*)\)/.exec(r.clause);
  assert.ok(bPart && bPart[1].includes("'Closed'") && !bPart[1].includes("'Done'"), 'B 的 Done 是進行中，不排除');
  const aPart = /\[System\.TeamProject\] = 'A' AND \[System\.State\] NOT IN \(([^)]*)\)/.exec(r.clause);
  assert.ok(aPart && aPart[1].includes("'Done'") && !aPart[1].includes("'New'"));
  // C 沒有資料：用常見名稱判斷，不會被排除
  assert.match(r.clause, /NOT IN \('A', 'B'\)/);
  // 同一專案內同名狀態分類衝突：依類型分開
  const t2 = new Map([['A', new Map([['Task', { closed: ['Done'], open: [] }], ['Story', { closed: [], open: ['Done'] }]])]]);
  const r2 = buildStateClause(q, t2, ['A']);
  assert.match(r2.clause, /\[System\.WorkItemType\] = 'Task'|\[System\.WorkItemType\] IN \('Task'\)/);
  const wiql = buildWiql(q, new Map(), { stateTable: table, scopeProjects: ['A', 'B'] });
  assert.match(wiql, /^SELECT \[System\.Id\] FROM WorkItems WHERE /);
});

test('跨專案狀態（Worker）：某專案取不到狀態分類時，其他專案仍正確；回報降級的專案', async () => {
  const items = makeItems({ perProject: { ProjA: 30, ProjB: 30, ProjC: 30 } });
  const control = {};
  const w = await boot({ items, mock: { control, stateMeta: { ProjB: [{ name: 'New', category: 'Proposed' }, { name: '已關閉', category: 'InProgress' }, { name: '已移除', category: 'Removed' }, { name: '作用中', category: 'InProgress' }, { name: '已解決', category: 'Resolved' }] } } });
  const res = await w.list(Q({ stateMode: 'open' }));
  // ProjB 的「已關閉」是進行中：要出現在未結案
  assert.ok(res.items.some((i) => i.projectName === 'ProjB' && i.state === '已關閉'));
  assert.ok(!res.items.some((i) => i.projectName === 'ProjA' && i.state === '已關閉'));
  assert.equal(res.stateCoverage, undefined, '全部專案都有分類資料');
});

test('篩選選項分批載入：超過預算的專案在背景載入並通知面板；並行請求數有上限', async () => {
  const per = {};
  for (let i = 0; i < 40; i++) per[`P${String(i).padStart(2, '0')}`] = 2;
  let active = 0;
  let peak = 0;
  const w = await boot({
    items: makeItems({ perProject: per }),
    mock: { delay: async (req, url) => { if (!/workitemtypes|categories/.test(url.pathname)) return 0; active++; peak = Math.max(peak, active); await sleep(15); active--; return 0; } }
  });
  const r1 = await w.call('tfs.listFilterOptions', { projects: [], budget: 5 });
  assert.equal(r1.projectCount, 40);
  assert.equal(r1.partial, true);
  assert.ok(r1.pending >= 30, `背景載入 ${r1.pending} 個專案`);
  assert.ok(r1.typeProjects >= 5 && r1.typeProjects < 40);
  // 背景載入完成後通知面板
  for (let i = 0; i < 200 && !w.posts.some(([e]) => e === 'tfs.metaUpdated'); i++) await sleep(25);
  for (let i = 0; i < 200; i++) {
    const r = await w.call('tfs.listFilterOptions', { projects: [] , budget: 0 });
    if (!r.partial) break;
    await sleep(50);
  }
  const r2 = await w.call('tfs.listFilterOptions', { projects: [], budget: 0 });
  assert.equal(r2.partial, false, '背景載入完成後選項完整');
  assert.equal(r2.typeProjects, 40);
  assert.ok(w.posts.some(([e]) => e === 'tfs.metaUpdated'));
  assert.ok(peak <= 6, `並行請求數 ${peak}`);
});

test('類型回應內含狀態（新版 TFS）時不另外查詢狀態', async () => {
  const w = await boot({ mock: { control: { typesIncludeStates: true } } });
  await w.list(Q({ stateMode: 'open' }));
  assert.equal(reqCount(w.tfs, /\/states$/), 0);
});

test('1,000 與 5,000 筆：分頁查詢與載入更多的伺服器端結果完整且不重複', async () => {
  for (const n of [1000, 5000]) {
    const w = await boot({ items: makeItems({ perProject: { ProjA: n * 0.6, ProjB: n * 0.4 } }), settings: { maxLoadedItems: 5000 } });
    const t0 = Date.now();
    const p = await w.list({ ...Q(), pageSize: 200 });
    assert.equal(p.total, n);
    const seen = new Set(p.items.map((i) => i.id));
    let loaded = p.items.length;
    while (loaded < n) {
      const m = await w.call('tfs.loadMore', { token: p.token, offset: loaded, count: 1000 });
      for (const it of m.items) { assert.ok(!seen.has(it.id), '不重複'); seen.add(it.id); }
      loaded = m.loaded;
      if (!m.hasMore) break;
    }
    assert.equal(seen.size, n);
    assert.ok(Date.now() - t0 < 20000);
    await sleep(100);
    const hit = await w.peek(Q());
    assert.equal(hit.items.length, n, '快取保存全部已載入的工項');
  }
});

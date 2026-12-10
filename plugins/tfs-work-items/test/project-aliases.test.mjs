import './helpers/isolate-cache.mjs';
// 第二階段追加：專案自訂別名（Worker 純邏輯 ＋ 透過模擬 TFS 的 handler）
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import activate from '../worker/index.mjs';
import { startMockTfs, makeItems } from './mock-tfs.mjs';
import * as A from '../worker/project-aliases.mjs';

const closers = [];
after(async () => { for (const c of closers) await c(); });

const COLL = { id: '0B1C2D3E-4F50-6172-8394-A5B6C7D8E9F0', url: 'https://tfs.corp/tfs/DefaultCollection/' };
const OTHER = { id: '11111111-2222-3333-4444-555555555555', url: 'https://tfs.corp/tfs/Other' };
const PROJECTS = [
  { id: 'aaaaaaaa-0000-0000-0000-000000000001', name: 'PJ2014', description: '' },
  { id: 'aaaaaaaa-0000-0000-0000-000000000002', name: 'PJ2015', description: '會員系統' },
  { id: 'aaaaaaaa-0000-0000-0000-000000000003', name: 'Shared', description: '' }
];
const [P1, P2, P3] = PROJECTS;

test('別名新增、修改、刪除（還原原始名稱）', () => {
  let store = A.normalizeStore(null);
  let r = A.setAliases(store, COLL, PROJECTS, [{ projectId: P1.id, alias: '  訂單   系統 ' }, { projectId: P2.id, alias: '會員中心' }]);
  assert.equal(r.changed, 2);
  store = r.store;
  let list = A.applyAliases(PROJECTS, store, COLL);
  assert.deepEqual(list.map((p) => p.alias), ['訂單 系統', '會員中心', '']);
  assert.deepEqual(list.map((p) => p.name), ['PJ2014', 'PJ2015', 'Shared'], '原始名稱不變');
  r = A.setAliases(store, COLL, PROJECTS, [{ projectId: P1.id, alias: '訂單系統' }]);
  assert.equal(r.changed, 1);
  store = r.store;
  r = A.setAliases(store, COLL, PROJECTS, [{ projectId: P2.id, alias: '' }, { projectId: P1.id, alias: '訂單系統' }]);
  assert.equal(r.changed, 1, '相同別名不算變更');
  store = r.store;
  list = A.applyAliases(PROJECTS, store, COLL);
  assert.deepEqual(list.map((p) => p.alias), ['訂單系統', '', '']);
  assert.equal(store.entries.length, 1);
  // 與原始名稱相同＝沒有別名；不存在的專案不寫入
  r = A.setAliases(store, COLL, PROJECTS, [{ projectId: P3.id, alias: 'Shared' }, { projectId: 'nope', alias: 'x' }]);
  assert.equal(r.changed, 0);
  assert.deepEqual(r.unknown, ['nope']);
  // 長度上限與控制字元
  r = A.setAliases(store, COLL, PROJECTS, [{ projectId: P3.id, alias: `a\u0007${'長'.repeat(80)}` }]);
  assert.equal(Array.from(A.applyAliases(PROJECTS, r.store, COLL)[2].alias).length, A.ALIAS_MAX_CHARS);
});

test('以 Collection ID ＋ Project ID 對應：跨 Collection 不衝突，同一 Collection 換網址仍有效', () => {
  const store = A.setAliases(A.normalizeStore(null), COLL, PROJECTS, [{ projectId: P1.id, alias: '訂單系統' }]).store;
  assert.equal(A.applyAliases(PROJECTS, store, OTHER)[0].alias, '', '其他 Collection 的同一個 ID 不套用');
  assert.equal(A.applyAliases(PROJECTS, store, { id: COLL.id, url: 'http://10.0.0.5:8080/tfs/DefaultCollection' })[0].alias, '訂單系統');
  // 取不到 Collection ID 時以網址比對（大小寫、結尾斜線不影響）
  assert.equal(A.applyAliases(PROJECTS, store, { id: '', url: 'HTTPS://tfs.corp/tfs/defaultcollection' })[0].alias, '訂單系統');
  // 同名專案（不同 ID）不會共用別名
  const renamed = [{ ...P1, id: 'bbbbbbbb-0000-0000-0000-000000000001' }];
  assert.equal(A.applyAliases(renamed, store, COLL)[0].alias, '');
  // 專案改名後別名仍依 ID 套用
  assert.equal(A.applyAliases([{ ...P1, name: 'PJ2014-new' }], store, COLL)[0].alias, '訂單系統');
});

test('舊版或損壞的儲存資料：視為沒有別名', () => {
  assert.deepEqual(A.normalizeStore(undefined), { version: 1, entries: [] });
  assert.deepEqual(A.normalizeStore({ entries: [null, { projectId: 'x' }, { alias: 'a' }, 'bad'] }).entries, []);
  assert.deepEqual(A.applyAliases(PROJECTS, A.normalizeStore('garbage'), COLL).map((p) => p.alias), ['', '', '']);
});

test('匯出與匯入預覽：新增、相同、衝突、找不到、重複、資料不完整', () => {
  let store = A.setAliases(A.normalizeStore(null), COLL, PROJECTS, [{ projectId: P1.id, alias: '訂單系統' }, { projectId: P2.id, alias: '會員中心' }]).store;
  const exported = A.exportAliases(store, COLL, PROJECTS, '2026-12-10T00:00:00.000Z');
  assert.equal(exported.format, A.EXPORT_FORMAT);
  assert.equal(exported.collection.id, COLL.id.toLowerCase());
  assert.deepEqual(exported.aliases.map((x) => [x.projectName, x.alias]), [['PJ2014', '訂單系統'], ['PJ2015', '會員中心']]);

  const incoming = {
    ...exported,
    aliases: [
      { projectId: P1.id, projectName: 'PJ2014', alias: '訂單系統' },           // same
      { projectId: P2.id, projectName: 'PJ2015', alias: '會員平台' },           // conflict
      { projectName: 'shared', alias: '共用元件' },                             // new（依名稱，不分大小寫）
      { projectId: 'cccccccc-0000-0000-0000-000000000009', projectName: 'Gone', alias: 'X' }, // missing
      { projectName: 'Shared', alias: '共用' },                                // duplicate
      { projectName: 'PJ2015', alias: '' }                                      // invalid
    ]
  };
  const pv = A.previewImport(store, COLL, PROJECTS, JSON.stringify(incoming));
  assert.equal(pv.otherCollection, false);
  assert.deepEqual(pv.rows.map((r) => r.status), ['same', 'conflict', 'new', 'missing', 'duplicate', 'invalid']);
  assert.equal(pv.rows[1].currentAlias, '會員中心');
  assert.deepEqual(pv.counts, { same: 1, conflict: 1, new: 1, missing: 1, duplicate: 1, invalid: 1 });

  // 預設保留現有：只新增，不覆蓋
  let r = A.applyImport(store, COLL, PROJECTS, incoming);
  assert.deepEqual([r.added, r.replaced], [1, 0]);
  assert.deepEqual(A.applyAliases(PROJECTS, r.store, COLL).map((p) => p.alias), ['訂單系統', '會員中心', '共用元件']);
  // 使用匯入，但使用者在預覽取消勾選新增的項目
  r = A.applyImport(store, COLL, PROJECTS, incoming, { conflict: 'replace', exclude: [P3.id] });
  assert.deepEqual([r.added, r.replaced], [0, 1]);
  assert.deepEqual(A.applyAliases(PROJECTS, r.store, COLL).map((p) => p.alias), ['訂單系統', '會員平台', '']);
});

test('匯入格式：簡易對照、陣列、其他 Collection 與錯誤內容', () => {
  const store = A.normalizeStore(null);
  const simple = A.previewImport(store, COLL, PROJECTS, '﻿{"PJ2014": "訂單系統", "PJ9999": "不存在"}');
  assert.deepEqual(simple.rows.map((r) => [r.projectName, r.status]), [['PJ2014', 'new'], ['PJ9999', 'missing']]);
  const arr = A.previewImport(store, COLL, PROJECTS, [{ projectId: P2.id, alias: '會員' }]);
  assert.equal(arr.rows[0].projectName, 'PJ2015');
  const other = A.previewImport(store, COLL, PROJECTS, { collection: OTHER, aliases: [{ projectId: 'dddddddd-0000-0000-0000-000000000001', projectName: 'PJ2014', alias: 'X' }] });
  assert.equal(other.otherCollection, true);
  assert.equal(other.rows[0].status, 'missing', '其他 Collection 的專案 ID 不會依名稱誤配');
  assert.throws(() => A.parseImport('{not json'), /不是有效的 JSON/);
  assert.throws(() => A.parseImport({ aliases: [] }), /沒有任何別名/);
});

async function boot({ mock = {}, storage = new Map() } = {}) {
  const tfs = await startMockTfs({ items: makeItems({ perProject: { PJ2014: 6, PJ2015: 4 } }), descriptions: { PJ2014: '', PJ2015: '會員系統' }, ...mock });
  closers.push(tfs.close);
  const handlers = new Map();
  const settings = { tfsUrl: tfs.url, project: '', apiVersion: '5.0', allowInsecureTls: false, authMode: 'pat', defaultAgent: 'claude', maxLoadedItems: 1000 };
  activate({
    log() {},
    settings: { get: async (k) => (k ? settings[k] : { ...settings }), set: async (k, v) => { settings[k] = v; } },
    secrets: { get: async () => 'pat-token', set: async () => {}, delete: async () => {} },
    storage: { get: async (k) => storage.get(k) ?? null, set: async (k, v) => { storage.set(k, JSON.parse(JSON.stringify(v))); } },
    host: { call: async () => ({}), has: () => false },
    panels: { handle: (n, f) => handlers.set(n, f), post() {} }
  });
  const call = (name, input) => handlers.get(name)(input || {}, {});
  return { tfs, call, storage, settings };
}

test('Worker：別名持久化、套用到專案清單與工項查詢；查詢仍用原始專案名稱', async () => {
  const { tfs, call, storage } = await boot();
  const before = (await call('tfs.listProjects')).projects;
  assert.deepEqual(before.map((p) => p.alias), ['', '']);
  const pj = before.find((p) => p.name === 'PJ2014');
  const res = await call('aliases.set', { changes: [{ projectId: pj.id, alias: '訂單系統' }] });
  assert.equal(res.changed, 1);
  assert.equal(res.projects.find((p) => p.name === 'PJ2014').alias, '訂單系統');
  const saved = storage.get(A.ALIASES_KEY);
  assert.equal(saved.entries[0].collectionId, '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0', '以 connectionData 的 Collection ID 為鍵');
  assert.equal(saved.entries[0].projectId, pj.id.toLowerCase());

  const list = await call('tfs.listWorkItems', { projects: ['PJ2014'], stateMode: 'all', assignees: {} });
  assert.equal(list.projects.find((p) => p.name === 'PJ2014').alias, '訂單系統');
  assert.ok(list.items.length > 0 && list.items.every((i) => i.projectName === 'PJ2014'));
  // 送到 TFS 的請求只含原始專案名稱，不含別名
  assert.ok(!tfs.log.some((r) => decodeURIComponent(r.path + (r.body || '')).includes('訂單系統')), '別名不得送到 TFS API');
  assert.ok(tfs.log.some((r) => r.path.startsWith('/') && decodeURIComponent(r.path).includes('PJ2014')));

  // 同一個 Worker 重新啟動（儲存區保留）後仍有效
  const again = await boot({ storage });
  assert.equal((await again.call('tfs.listProjects')).projects.find((p) => p.name === 'PJ2014').alias, '訂單系統');
});

test('Worker：匯出、預覽、匯入；其他 Collection 的設定不套用', async () => {
  const a = await boot();
  const pj = (await a.call('tfs.listProjects')).projects;
  await a.call('aliases.set', { changes: pj.map((p) => ({ projectId: p.id, alias: `名稱-${p.name}` })) });
  const exported = await a.call('aliases.export');
  assert.equal(exported.aliases.length, 2);

  // 同事（同一個 Collection、已有一個不同名稱）匯入
  const b = await boot();
  const bp = (await b.call('tfs.listProjects')).projects;
  await b.call('aliases.set', { changes: [{ projectId: bp[0].id, alias: '我的名稱' }] });
  const pv = await b.call('aliases.previewImport', { data: JSON.stringify(exported) });
  assert.deepEqual(pv.rows.map((r) => r.status).sort(), ['conflict', 'new']);
  const r = await b.call('aliases.applyImport', { data: JSON.stringify(exported) });
  assert.deepEqual([r.added, r.replaced, r.skipped], [1, 0, 1], '預設不覆蓋既有名稱');
  assert.equal(r.projects.find((p) => p.id === bp[0].id).alias, '我的名稱');
  await assert.rejects(b.call('aliases.previewImport', { data: 'oops' }), /不是有效的 JSON/);

  // 不同 Collection（Collection ID 不同）：同 ID 的專案也不套用
  const c = await boot({ mock: { collectionId: '99999999-9999-9999-9999-999999999999' }, storage: a.storage });
  assert.deepEqual((await c.call('tfs.listProjects')).projects.map((p) => p.alias), ['', '']);
});

test('Worker：取不到 Collection ID 時以網址對應', async () => {
  const { call, storage } = await boot({ mock: { collectionId: null } });
  const pj = (await call('tfs.listProjects')).projects[0];
  await call('aliases.set', { changes: [{ projectId: pj.id, alias: '別名' }] });
  const e = storage.get(A.ALIASES_KEY).entries[0];
  assert.equal(e.collectionId, '');
  assert.ok(e.collectionUrl.endsWith('/tfs/defaultcollection') || e.collectionUrl.length > 0);
  assert.equal((await call('tfs.listProjects')).projects[0].alias, '別名');
});

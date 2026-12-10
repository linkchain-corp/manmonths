// 面板介面的純邏輯與結構檢查（不需瀏覽器）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = (p) => fs.readFileSync(new URL(`../panel/${p}`, import.meta.url), 'utf8');
const sandbox = {};
vm.runInNewContext(read('ui-helpers.js'), sandbox);
const UI = sandbox.TfsUi;

test('專案配色：第一次載入時相鄰專案不同色，且 8 色輪循', () => {
  const names = Array.from({ length: 20 }, (_, i) => `pj${2000 + i}`);
  const map = UI.assignProjectColors(names, {});
  for (let i = 1; i < names.length; i++) assert.notEqual(map[names[i]], map[names[i - 1]], `${names[i - 1]} / ${names[i]}`);
  const used = new Set(names.slice(0, 8).map((n) => map[n]));
  assert.equal(used.size, 8, '前 8 個專案要用到 8 種色系');
  for (const v of Object.values(map)) assert.ok(Number.isInteger(v) && v >= 0 && v < 8);
});

test('專案配色：既有分配不變，新專案避開相鄰色系', () => {
  const first = UI.assignProjectColors(['A', 'C', 'E'], {});
  const next = UI.assignProjectColors(['A', 'B', 'C', 'D', 'E'], first);
  for (const k of ['A', 'C', 'E']) assert.equal(next[k], first[k], `${k} 顏色要維持`);
  assert.notEqual(next.B, next.A);
  assert.notEqual(next.B, next.C);
  assert.notEqual(next.D, next.C);
  assert.notEqual(next.D, next.E);
});

test('專案配色：篩選後只剩部分專案時顏色不變；同樣輸入結果一致', () => {
  const all = ['甲', '乙', '丙', '丁', '戊'];
  const map = UI.assignProjectColors(all, {});
  const filtered = UI.assignProjectColors(['乙', '丁'], map);
  assert.equal(filtered['乙'], map['乙']);
  assert.equal(filtered['丁'], map['丁']);
  assert.deepEqual({ ...UI.assignProjectColors(all, {}) }, { ...map });
});

test('專案配色：忽略無效的既有值', () => {
  const map = UI.assignProjectColors(['A', 'B'], { A: 99, B: -1, C: 'x' });
  assert.ok(map.A >= 0 && map.A < 8);
  assert.ok(map.B >= 0 && map.B < 8);
  assert.equal(map.C, undefined);
});

test('偏好設定：缺少或損壞時回到預設值', () => {
  const d = UI.normalizePrefs(null);
  assert.equal(d.version, 2);
  assert.equal(d.viewMode, 'compact');
  assert.equal(d.collapsed.length, 0);
  assert.deepEqual({ ...d.projectColors }, {});
  assert.equal(d.query, null, '沒有保存過查詢條件時為 null，由預設專案決定');
  assert.equal(d.autoLink, true);
  assert.equal(d.favorites.length + d.recentProjects.length + d.recentSearches.length, 0);
  const p = UI.normalizePrefs({ viewMode: 'table', collapsed: 'x', projectColors: { a: 3, b: 12, c: '1' } });
  assert.equal(p.viewMode, 'compact');
  assert.equal(p.collapsed.length, 0);
  assert.deepEqual({ ...p.projectColors }, { a: 3 });
  const q = UI.normalizePrefs({ viewMode: 'detailed', collapsed: ['p1', 'p1', 2, 'p2'] });
  assert.equal(q.viewMode, 'detailed');
  assert.deepEqual([...q.collapsed], ['p1', 'p2']);
});

test('狀態色調：常見中英文狀態', () => {
  assert.equal(UI.stateTone('新增'), 'new');
  assert.equal(UI.stateTone('已提議'), 'new');
  assert.equal(UI.stateTone('Active'), 'active');
  assert.equal(UI.stateTone('作用中'), 'active');
  assert.equal(UI.stateTone('已解決'), 'resolved');
  assert.equal(UI.stateTone('自訂狀態'), 'other');
  assert.equal(UI.stateTone(''), 'other');
});

test('時間格式：相對時間與日期', () => {
  const now = new Date('2026-12-10T12:00:00Z');
  assert.equal(UI.relativeTime('2026-12-10T11:59:40Z', now), '剛剛');
  assert.equal(UI.relativeTime('2026-12-10T11:30:00Z', now), '30 分鐘前');
  assert.equal(UI.relativeTime('2026-12-10T07:00:00Z', now), '5 小時前');
  assert.equal(UI.relativeTime('2026-12-07T12:00:00Z', now), '3 天前');
  assert.match(UI.relativeTime('2026-09-01T12:00:00Z', now), /^2026\/09\/0[12]$/);
  assert.equal(UI.relativeTime('', now), '');
  assert.equal(UI.relativeTime('not a date', now), '');
  assert.match(UI.formatDateTime('2026-12-10T12:00:00Z'), /^2026\/12\/1[01] \d\d:\d\d$/);
});

test('Iteration 只顯示最後一段', () => {
  assert.equal(UI.shortIteration('MyProj\\2026 Q4\\Sprint 3'), 'Sprint 3');
  assert.equal(UI.shortIteration('MyProj'), 'MyProj');
  assert.equal(UI.shortIteration(''), '');
});

test('篩選差異：與預設查詢條件比較', () => {
  const d = { project: '__ALL__', scope: 'mine', type: 'All', states: [], search: '' };
  assert.deepEqual([...UI.changedFilters(d, d)], []);
  assert.deepEqual([...UI.changedFilters({ ...d, scope: 'all', states: ['作用中'], search: ' x ' }, d)], ['scope', 'states', 'search']);
  assert.deepEqual([...UI.changedFilters({ ...d, project: 'pj1' }, { ...d, project: 'pj1' })], []);
  assert.deepEqual([...UI.changedFilters({ ...d, states: ['b', 'a'] }, { ...d, states: ['a', 'b'] })], []);
});

test('面板結構：panel.js 使用的元素 id 都存在於 index.html', () => {
  const html = read('index.html');
  const js = read('panel.js');
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const used = [...new Set([...js.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]))];
  const missing = used.filter((id) => !ids.has(id));
  assert.deepEqual(missing, []);
  assert.ok(used.length > 50);
});

test('面板結構：圖示都有定義，且不載入外部資源', () => {
  const html = read('index.html');
  const js = read('panel.js');
  const defined = new Set([...html.matchAll(/<symbol id="i-([^"]+)"/g)].map((m) => m[1]));
  const usedHtml = [...html.matchAll(/href="#i-([^"]+)"/g)].map((m) => m[1]);
  const usedJs = [...js.matchAll(/icon\('([^']+)'/g)].map((m) => m[1]);
  const typeIcons = ['task', 'bug', 'item'];
  const missing = [...new Set([...usedHtml, ...usedJs, ...typeIcons])].filter((n) => !defined.has(n));
  assert.deepEqual(missing, []);
  assert.doesNotMatch(html, /(src|href)="https?:/i, '不可引用外部 CDN');
  assert.doesNotMatch(read('panel.css'), /@import|url\(\s*['"]?https?:/);
});

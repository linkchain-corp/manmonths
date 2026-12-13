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
  const typeIcons = ['task', 'bug', 'item', 'epic', 'feature', 'story', 'issue', 'testcase'];
  usedJs.push(...[...js.matchAll(/icon: '([^']+)'/g)].map((m) => m[1]));
  const missing = [...new Set([...usedHtml, ...usedJs, ...typeIcons])].filter((n) => !defined.has(n));
  assert.deepEqual(missing, []);
  assert.doesNotMatch(html, /(src|href)="https?:/i, '不可引用外部 CDN');
  assert.doesNotMatch(read('panel.css'), /@import|url\(\s*['"]?https?:/);
});

const plain = (x) => JSON.parse(JSON.stringify(x));

test('第二階段追加：舊版單選指派轉成多選格式；進階條件預設為空', () => {
  const q = UI.normalizeQuery({ assignee: 'person', person: { name: '王小明', id: 'CORP\\ming' } });
  assert.deepEqual(plain(q.assignees), { me: false, none: false, people: [{ name: '王小明', account: 'CORP\\ming', id: '', mail: '' }] });
  assert.deepEqual(plain(UI.normalizeQuery({ assignee: 'unassigned' }).assignees), { me: false, none: true, people: [] });
  assert.deepEqual(plain(UI.normalizeQuery({}).assignees), { me: true, none: false, people: [] }, '預設指派給我');
  assert.deepEqual(plain(UI.normalizeQuery({}).types), [], '預設不限類型');
  const d = UI.normalizeQuery({});
  assert.deepEqual(plain([d.creators.people, d.priorities, d.iterations, d.areas, d.tags, d.created, d.changed]), [[], [], [], [], [], null, null]);
  // 建立者沒有「未指派」；同一人（帳號不分大小寫）只保留一次；優先權只接受 1–4
  const c = UI.normalizeQuery({ creators: { none: true, people: [{ name: 'A', account: 'D\\a' }, { name: 'A2', account: 'd\\A' }] }, priorities: [3, '1', 7] });
  assert.equal(c.creators.none, false);
  assert.equal(c.creators.people.length, 1);
  assert.deepEqual(plain(c.priorities), [1, 3]);
});

test('第二階段追加：進階條件數、人員摘要、時間區間文字', () => {
  const q = UI.normalizeQuery({ creators: { me: true }, tags: ['x'], created: { preset: '30d' }, changed: { preset: 'custom', from: '2026-01-02', to: '2026-01-01' } });
  assert.deepEqual(plain(UI.advancedActive(q)), ['creator', 'tags', 'created', 'changed']);
  assert.deepEqual(plain(q.changed), { preset: 'custom', from: '2026-01-01', to: '2026-01-02' }, '日期顛倒自動對調');
  assert.equal(UI.dateRangeText(q.created), '近 30 天');
  assert.equal(UI.dateRangeText(q.changed), '2026/01/01–2026/01/02');
  assert.equal(UI.dateRangeText({ preset: 'custom', from: '2026-03-01' }), '2026/03/01 起');
  assert.equal(UI.normalizeDateRange({ preset: 'custom', from: 'bad' }), null);
  assert.equal(UI.summarizePeople({ me: false, none: false, people: [] }).text, '全部人員');
  assert.equal(UI.summarizePeople({ me: true, none: true, people: [] }).text, '目前登入者、未指派');
  assert.equal(UI.summarizePeople({ me: true, none: false, people: [{ name: 'B' }, { name: 'C' }] }).text, '目前登入者 等 3 項');
});

test('第二階段追加：查詢鍵包含所有條件（順序不同視為相同）', () => {
  const base = { projects: [], types: [], assignees: { me: true, people: [] }, sort: { field: 'changed', dir: 'desc' } };
  const a = UI.queryKey({ ...base, tags: ['b', 'A'], priorities: [2, 1], assignees: { people: [{ account: 'X\\b' }, { account: 'X\\a' }] } });
  const b = UI.queryKey({ ...base, tags: ['a', 'B'], priorities: [1, 2], assignees: { people: [{ account: 'x\\a' }, { account: 'x\\B' }] } });
  assert.equal(a, b);
  for (const extra of [{ iterations: ['P\\S1'] }, { areas: ['P'] }, { created: { preset: '7d' } }, { changed: { preset: 'today' } }, { creators: { me: true } }, { tags: ['a'], tagMode: 'all' }]) {
    assert.notEqual(UI.queryKey({ ...base, ...extra }), UI.queryKey(base), JSON.stringify(extra));
  }
  // 進階條件不同時，清除篩選要能偵測
  assert.deepEqual(plain(UI.changedFilters(UI.normalizeQuery({ priorities: [1] }), UI.normalizeQuery({}))), ['advanced']);
  assert.deepEqual(plain(UI.changedFilters(UI.normalizeQuery({ assignees: {} }), UI.normalizeQuery({}))), ['scope']);
});

test('第二階段追加：最近選過的人員依帳號去重、最多 15 位，偏好保存相容', () => {
  let list = [];
  for (let i = 0; i < 20; i++) list = UI.pushRecentPerson(list, { name: `P${i}`, account: `D\\p${i}` });
  assert.equal(list.length, 15);
  assert.equal(list[0].name, 'P19');
  list = UI.pushRecentPerson(list, { name: 'P10 新名稱', account: 'd\\P10' });
  assert.equal(list[0].name, 'P10 新名稱');
  assert.equal(list.filter((p) => p.account.toLowerCase() === 'd\\p10').length, 1);
  const prefs = UI.normalizePrefs({ recentPeople: [{ name: 'A', account: 'D\\a' }, 'bad', null], advOpen: true });
  assert.deepEqual(plain(prefs.recentPeople), [{ name: 'A', account: 'D\\a', id: '', mail: '' }]);
  assert.equal(prefs.advOpen, true);
  assert.equal(UI.normalizePrefs({}).advOpen, false, '進階篩選預設收合');
});

test('個人化專案配色：預設多色＋藍色；無效值回到預設；切換模式不影響專案顏色分配、排序、別名與收藏', () => {
  const d = UI.normalizePrefs(null);
  assert.equal(d.colorMode, 'multi', '預設維持多色模式');
  assert.equal(d.colorHue, 'blue');
  assert.deepEqual([...UI.COLOR_MODES], ['multi', 'tonal', 'uniform']);
  assert.deepEqual([...UI.COLOR_HUES], ['blue', 'teal', 'green', 'amber', 'orange', 'rose', 'purple', 'magenta', 'gray']);
  const bad = UI.normalizePrefs({ colorMode: 'rainbow', colorHue: 'pink' });
  assert.equal(bad.colorMode, 'multi');
  assert.equal(bad.colorHue, 'blue');
  const base = { projectColors: { A: 3, B: 5 }, projectOrder: ['B', 'A'], favorites: ['A'], collapsed: ['B'] };
  for (const mode of UI.COLOR_MODES) {
    for (const hue of UI.COLOR_HUES) {
      const p = UI.normalizePrefs({ ...base, colorMode: mode, colorHue: hue });
      assert.equal(p.colorMode, mode);
      assert.equal(p.colorHue, hue);
      assert.deepEqual({ ...p.projectColors }, { A: 3, B: 5 }, '原本的多色分配要保留，切回多色時恢復');
      assert.deepEqual([...p.projectOrder], ['B', 'A']);
      assert.deepEqual([...p.favorites], ['A']);
      assert.deepEqual([...p.collapsed], ['B']);
    }
  }
});

test('個人化專案配色：CSS 只覆寫專案識別色，不動語意配色；9 個色系都有深淺主題變數', () => {
  const css = read('panel.css');
  const rules = css.split('/* 第三階段：個人化專案配色')[1].split('/* 設定頁：專案配色 */')[0];
  for (const m of rules.matchAll(/\{([^}]*)\}/g)) {
    for (const decl of m[1].split(';').map((x) => x.trim()).filter(Boolean)) {
      assert.match(decl, /^--(pc|hue|pc-mix-bg):/, `配色規則只能設定專案色變數：${decl}`);
    }
  }
  for (const h of UI.COLOR_HUES.filter((x) => x !== 'blue')) assert.ok(rules.includes(`[data-pc-hue="${h}"]`), h);
  assert.equal((css.match(/--p8:/g) || []).length, 2, '灰色色系要有深色與淺色版本');
  const html = read('index.html');
  for (const id of ['pc-mode', 'pc-hues', 'pc-preview', 'btn-pc-reset']) assert.ok(html.includes(`id="${id}"`), id);
});

test('設定頁區塊收合：預設全部展開，只保存字串清單；每個有標題的設定區塊都有 id', () => {
  assert.deepEqual([...UI.normalizePrefs(null).settingsCollapsed], []);
  assert.deepEqual([...UI.normalizePrefs({ settingsCollapsed: ['perf-section', 3, '', 'perf-section', 'conn-section'] }).settingsCollapsed], ['perf-section', 'conn-section']);
  const html = read('index.html');
  const settings = html.slice(html.indexOf('id="view-settings"'), html.indexOf('id="view-create"'));
  const sections = [...settings.matchAll(/<div([^>]*)class="form-section"[^>]*>\s*<h3 class="form-section-title">([^<]+)<\/h3>/g)];
  assert.ok(sections.length >= 5, `找到 ${sections.length} 個區塊`);
  for (const m of sections) assert.match(m[1], /id="[a-z-]+-section"/, `「${m[2]}」需要 id 才能記住收合狀態`);
});

// ---------------------------------------------------------------- v1.7.1
test('版本資訊一致：orca-plugin.json、CHANGELOG、README、Worker 的 PLUGIN_VERSION', async () => {
  const root = new URL('../', import.meta.url);
  const manifest = JSON.parse(fs.readFileSync(new URL('orca-plugin.json', root), 'utf8'));
  const changelog = fs.readFileSync(new URL('CHANGELOG.md', root), 'utf8');
  const readme = fs.readFileSync(new URL('README.md', root), 'utf8');
  const worker = fs.readFileSync(new URL('worker/index.mjs', root), 'utf8');
  const v = manifest.version;
  assert.match(v, /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/, '語意化版本（開發版可帶 -alpha.N）');
  assert.equal(/^## (\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/m.exec(changelog)[1], v, 'CHANGELOG 最上面的版本');
  assert.ok(readme.includes(`## ${v} 版本說明`), 'README 有這一版的說明');
  assert.equal(/PLUGIN_VERSION = '([\w.-]+)'/.exec(worker)[1], v, 'Worker 的版本常數');
  assert.ok(!/Orca-TFS-WorkItems\/\d/.test(worker), 'User-Agent 不寫死版本');
});

test('頁籤式詳情：五個頁籤依序、每個頁籤有對應的內容容器，固定資訊區包含必要元素', () => {
  const html = read('index.html');
  const detail = read('detail-view.js');
  const tabs = [...detail.matchAll(/\{ key: '(\w+)', label: '([^']+)'/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(tabs, [['desc', '描述'], ['comments', '討論'], ['attachments', '附件'], ['links', '連結'], ['other', '其他']]);
  for (const [k] of tabs) assert.match(html, new RegExp(`id="dpanel-${k}" class="dpanel"[^>]*>[\\s\\S]*?class="dpanel-body"`), `缺少 dpanel-${k}`);
  const fixed = html.slice(html.indexOf('class="detail-fixed"'), html.indexOf('id="detail-tabs"'));
  for (const id of ['btn-close-detail', 'detail-badges', 'detail-title', 'detail-project', 'detail-assignee', 'btn-detail-refresh', 'btn-detail-open']) {
    assert.ok(fixed.includes(`id="${id}"`), `固定資訊區缺少 ${id}`);
  }
  assert.ok(html.indexOf('id="detail-tabs"') < html.indexOf('id="detail-body"'), '頁籤列在內容區上方');
  assert.ok(html.indexOf('id="detail-body"') < html.indexOf('class="detail-actions"'), '傳送至聊天在內容區下方（不在頁籤內）');
  assert.ok(!/innerHTML\s*=\s*(?!['"`]{2})/.test(detail), 'detail-view.js 不使用 innerHTML 放內容');
});

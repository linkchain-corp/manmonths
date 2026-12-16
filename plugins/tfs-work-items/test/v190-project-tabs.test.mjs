// v1.9.0 專案頁籤：純邏輯（不需瀏覽器）與面板結構檢查
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = (p) => fs.readFileSync(new URL(`../panel/${p}`, import.meta.url), 'utf8');
const sandbox = {};
vm.runInNewContext(read('ui-helpers.js'), sandbox);
const UI = sandbox.TfsUi;
const plain = (v) => JSON.parse(JSON.stringify(v));

test('偏好：新安裝與 1.8 升級預設分組清單，頁籤選擇為空', () => {
  const fresh = UI.normalizePrefs(null);
  assert.equal(fresh.listLayout, 'groups');
  assert.deepEqual(plain(fresh.projectTabs), {});
  // 1.8.x 的偏好（沒有新欄位）：其他設定不變
  const v18 = { version: 2, viewMode: 'detailed', groupBy: 'none', collapsed: ['A'], projectOrder: ['B', 'A'], colorMode: 'tonal' };
  const up = UI.normalizePrefs(v18);
  assert.equal(up.listLayout, 'groups');
  assert.equal(up.viewMode, 'detailed');
  assert.equal(up.groupBy, 'none');
  assert.deepEqual(plain(up.projectOrder), ['B', 'A']);
  assert.equal(UI.normalizePrefs({ listLayout: 'tabs' }).listLayout, 'tabs');
  assert.equal(UI.normalizePrefs({ listLayout: 'weird' }).listLayout, 'groups');
});

test('偏好：頁籤選擇依 Collection 分開，忽略無效值並限制數量', () => {
  const k1 = UI.collectionKey('https://TFS.company.com/tfs/DefaultCollection/');
  const k2 = UI.collectionKey('https://tfs.company.com/tfs/Other');
  assert.equal(k1, 'https://tfs.company.com/tfs/defaultcollection');
  let m = UI.rememberProjectTab({}, k1, 'ERP');
  m = UI.rememberProjectTab(m, k2, 'WebShop');
  assert.deepEqual(plain(m), { [k1]: 'ERP', [k2]: 'WebShop' });
  // 選「全部」：不保存（刪除該 Collection 的紀錄），不影響其他 Collection
  m = UI.rememberProjectTab(m, k1, '');
  assert.deepEqual(plain(m), { [k2]: 'WebShop' });
  assert.deepEqual(plain(UI.normalizeProjectTabs({ a: 'x', b: 3, '': 'y', c: '' })), { a: 'x' });
  assert.deepEqual(plain(UI.normalizeProjectTabs(['x'])), {});
  let big = {};
  for (let i = 0; i < 30; i++) big = UI.rememberProjectTab(big, `c${i}`, `p${i}`);
  assert.equal(Object.keys(big).length, 20);
  assert.ok(big.c29 && !big.c0, '保留最近使用的 Collection');
  // 正規化後仍是合法偏好
  assert.deepEqual(plain(UI.normalizePrefs({ projectTabs: big }).projectTabs), plain(big));
});

const items = (spec) => {
  const out = [];
  let id = 1;
  for (const [project, n] of spec) for (let i = 0; i < n; i++) out.push({ id: id++, projectName: project });
  return out;
};

test('頁籤：只有有工項的專案，數量正確，依自訂順序（不依數量）', () => {
  const list = items([['交大', 36], ['台大', 1], ['北醫', 18], ['其他', 19]]);
  const order = ['台大', '交大', '北醫', '其他', '沒有工項的專案'];
  const tabs = plain(UI.buildProjectTabs(list, order, (k) => `別名-${k}`));
  assert.deepEqual(tabs.map((t) => t.key), ['台大', '交大', '北醫', '其他']);
  assert.deepEqual(tabs.map((t) => t.count), [1, 36, 18, 19]);
  assert.equal(tabs[0].label, '別名-台大');
  assert.equal(tabs[0].name, '台大');
  // 工項順序改變（例如最後活動時間）不影響頁籤順序
  const shuffled = list.slice().reverse();
  assert.deepEqual(plain(UI.buildProjectTabs(shuffled, order)).map((t) => t.key), ['台大', '交大', '北醫', '其他']);
});

test('頁籤：沒有自訂順序時依顯示名稱；沒有專案名稱的工項歸為 unknown', () => {
  const list = [...items([['B', 2], ['A', 1]]), { id: 99, projectName: '' }];
  const tabs = plain(UI.buildProjectTabs(list, [], (k) => ({ A: '乙', B: '甲' })[k] || k));
  assert.deepEqual(tabs.map((t) => t.key), ['B', 'A', 'unknown'].sort((a, b) => {
    const l = { A: '乙', B: '甲', unknown: 'unknown' };
    return l[a].localeCompare(l[b], 'zh-Hant');
  }));
  const unknown = tabs.find((t) => t.key === 'unknown');
  assert.equal(unknown.name, '');
  assert.equal(unknown.count, 1);
  assert.deepEqual(plain(UI.buildProjectTabs([], ['A'])), []);
});

test('頁籤：大量專案時效能可接受', () => {
  const spec = Array.from({ length: 300 }, (_, i) => [`P${i}`, 17]);
  const list = items(spec);
  const order = spec.map((s) => s[0]).reverse();
  const t0 = Date.now();
  let tabs;
  for (let i = 0; i < 20; i++) tabs = UI.buildProjectTabs(list, order);
  assert.equal(tabs.length, 300);
  assert.equal(tabs[0].key, 'P299');
  assert.ok(Date.now() - t0 < 1500, `20 次產生 300 個頁籤（5100 筆）花了 ${Date.now() - t0}ms`);
});

test('目前頁籤：新搜尋回到全部、載入中維持、專案消失才回到全部', () => {
  const tabs = [{ key: 'A' }, { key: 'B' }];
  assert.equal(UI.resolveActiveTab('A', tabs), 'A');
  assert.equal(UI.resolveActiveTab('A', tabs, { searchChanged: true }), '');
  assert.equal(UI.resolveActiveTab('C', tabs), '', '目前專案已沒有符合的工項');
  assert.equal(UI.resolveActiveTab('C', [], { ready: false }), 'C', '載入中不判斷');
  assert.equal(UI.resolveActiveTab('', tabs), '');
});

test('溢出選單搜尋：比對別名與原始專案名稱，不分大小寫', () => {
  const t = { key: 'NTU-Hospital', name: 'NTU-Hospital', label: '台大醫院' };
  assert.ok(UI.matchProjectTab(t, ''));
  assert.ok(UI.matchProjectTab(t, '台大'));
  assert.ok(UI.matchProjectTab(t, 'ntu'));
  assert.ok(UI.matchProjectTab(t, ' hospital '));
  assert.ok(!UI.matchProjectTab(t, '交大'));
});

test('面板結構：版面切換按鈕、頁籤列位置與溢出元件', () => {
  const html = read('index.html');
  const iBar = html.indexOf('id="list-bar"');
  const iTabs = html.indexOf('id="project-tabs"');
  const iContent = html.indexOf('id="content"');
  assert.ok(iBar > 0 && iTabs > iBar && iContent > iTabs, '頁籤列在結果列之後、捲動區之前（不隨清單捲動）');
  assert.match(html, /id="list-layout"[^>]*role="group"/);
  assert.match(html, /data-layout="groups"[^>]*aria-pressed="true"[^>]*title="[^"]+"/);
  assert.match(html, /data-layout="tabs"[^>]*title="[^"]+"/);
  for (const cls of ['pt-fixed', 'pt-track', 'pt-prev', 'pt-next']) assert.ok(html.includes(cls), cls);
  assert.match(html, /id="pt-more"[^>]*aria-haspopup="listbox"/);
  assert.ok(html.includes('id="i-layout-groups"') && html.includes('id="i-layout-tabs"'));
  const css = read('panel.css');
  assert.match(css, /\.pt-track\s*\{[^}]*overflow-x:\s*auto/);
  assert.match(css, /\.ptab\s*\{[^}]*white-space:\s*nowrap/);
  assert.match(css, /\.pt-label\s*\{[^}]*text-overflow:\s*ellipsis/);
});

test('面板程式：切換頁籤只重繪，不呼叫 Worker', () => {
  const js = read('panel.js');
  const body = (name) => {
    const at = js.indexOf(`function ${name}(`);
    assert.ok(at > 0, name);
    let depth = 0;
    let i = js.indexOf('{', at);
    const start = i;
    for (; i < js.length; i++) {
      if (js[i] === '{') depth++;
      else if (js[i] === '}' && --depth === 0) break;
    }
    return js.slice(start, i + 1);
  };
  for (const fn of ['switchTab', 'setListLayout', 'openTabMenu', 'renderProjectTabs', 'updateProjectTabs', 'setActiveTab']) {
    const b = body(fn);
    assert.ok(!/callWorker|refreshWorkItems|loadFilterOptions|queryChanged/.test(b), `${fn} 不應查詢 TFS`);
  }
});

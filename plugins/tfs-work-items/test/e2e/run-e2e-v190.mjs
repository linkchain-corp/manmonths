// v1.9.0 E2E（開發用）：專案頁籤檢視模式。
// 真實 Worker ＋ 模擬 TFS ＋ Mock Orca Host ＋ 無頭 Chrome。
// 執行：node plugins/tfs-work-items/test/e2e/run-e2e-v190.mjs <截圖輸出資料夾>
// 這是模擬環境的自動化驗證：專案、工項與 Collection 都是模擬資料，不等於在實際 Orca／TFS 中驗證。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHarness, demoItems, PROJECT_DESC } from './harness.mjs';
import { startMockTfs } from '../mock-tfs.mjs';
import { launchBrowser, sleep } from './cdp.mjs';

const OUT = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'tfs-wi-e2e-v190-shots'));
fs.mkdirSync(OUT, { recursive: true });
const results = [];
let h;
let browser;
let page;
let trace = '';
const control = {};

async function step(name, fn) {
  const t = Date.now();
  try {
    let timer;
    await Promise.race([fn(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`步驟逾時（120 秒）：${trace}`)), 120000); })]);
    clearTimeout(timer);
    results.push({ name, ok: true, ms: Date.now() - t });
    console.log(`✔ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.message });
    console.log(`✖ ${name}\n    ${err.message}`);
    try { await page?.screenshot(path.join(OUT, `FAIL-v190-${results.length}.png`)); } catch { /* ignore */ }
  } finally {
    if (h) h.state.delay = null;
  }
}

// 恢復為全部專案、全部類型與狀態（各步驟獨立，不受前一步驟失敗影響）
async function resetQuery() {
  const cur = await prefsGet();
  await rpc('prefs.set', { prefs: { ...cur, query: PREFS().query } });
}

const shot = (name) => { trace = `截圖 ${name}`; return page.screenshot(path.join(OUT, `${name}.png`)); };
const rpc = (name, input) => page.eval(`return window.orca.plugin.request(${JSON.stringify(name)}, ${JSON.stringify(input || {})});`);
const prefsGet = async () => { await sleep(500); return (await rpc('prefs.get')).prefs || {}; };
const settle = async () => {
  await sleep(450);
  await page.waitFor(`!document.querySelector('#btn-refresh').classList.contains('is-loading')`, { label: '查詢完成', timeout: 30000 });
  await sleep(80);
};
const wiCount = () => h.tfs.log.length;
const clickRow = (label) => page.eval(`const r = [...document.querySelectorAll('#pk-pop .pk-row')].find((x) => x.querySelector('.pk-main').textContent === ${JSON.stringify(label)}); if (!r) throw new Error('找不到選項 ' + ${JSON.stringify(label)}); r.click();`);
const closePop = () => page.eval(`document.querySelector('#content').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));`);
const tabs = () => page.eval(`
  const bar = document.querySelector('#project-tabs');
  return { hidden: bar.classList.contains('hidden'), overflow: bar.classList.contains('is-overflow'),
    list: [...bar.querySelectorAll('.ptab')].map((b) => ({ key: b.dataset.key, label: b.querySelector('.pt-label').textContent, count: b.querySelector('.pt-count').textContent,
      active: b.getAttribute('aria-selected') === 'true', title: b.title, fixed: Boolean(b.closest('.pt-fixed')) })) };`);
const activeKey = async () => (await tabs()).list.find((t) => t.active)?.key;
const clickTab = async (key) => {
  await page.eval(`const b = [...document.querySelectorAll('#project-tabs .ptab')].find((x) => x.dataset.key === ${JSON.stringify(key)}); if (!b) throw new Error('找不到頁籤 ' + ${JSON.stringify(key)}); b.click();`);
  await sleep(60);
};
const listInfo = () => page.eval(`
  const cards = [...document.querySelectorAll('#view-list .wi')];
  return { grp: [...document.querySelectorAll('#view-list .grp')].map((g) => ({ key: g.dataset.key, count: g.querySelector('.g-count').textContent })),
    ids: cards.map((c) => Number(c.dataset.id)), top: document.querySelector('#content').scrollTop,
    spacer: [...document.querySelectorAll('#view-list .g-spacer')].reduce((n, s) => n + s.offsetHeight, 0) };`);
const search = async (q) => {
  await page.eval(`const i = document.querySelector('#search-input'); i.focus(); i.value = ${JSON.stringify(q)}; i.dispatchEvent(new InputEvent('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));`);
  await settle();
};
const setLayout = async (layout) => { await page.click(`#list-layout button[data-layout="${layout}"]`); await sleep(80); };
const projectOf = (id) => h.tfs.items.find((i) => i.id === id)?.project;

// 全部專案、全部人員、全部狀態，關閉自動關聯（1.8 格式：沒有 listLayout／projectTabs）
const PREFS = (extra = {}) => ({ version: 2, viewMode: 'compact', collapsed: [], projectColors: {}, favorites: [], recentProjects: [], recentSearches: [], autoLink: false, advOpen: false, recentPeople: [],
  query: { range: 'all', projects: [], types: [], stateMode: 'all', states: [], assignees: { me: false, none: false, people: [] }, creators: { me: false, none: false, people: [] }, priorities: [], iterations: [], areas: [], tags: [], tagMode: 'any', created: null, changed: null, sort: { field: 'changed', dir: 'desc' } }, ...extra });

async function openPanel({ width = 420, height = 860, theme = 'dark', wait = true } = {}) {
  if (page) page.close();
  page = await browser.newPage();
  await page.setViewport(width, height);
  await page.goto(`${h.url}?theme=${theme}&csp=1`);
  if (wait) {
    await page.waitFor(`/^(共|已載入|未查詢|#|找不到|無法載入)/.test(document.querySelector('#list-count').textContent)`, { label: '清單載入', timeout: 30000 });
    await settle();
  }
}

// 模擬資料：6 個專案＋ERP 額外 400 筆（單一專案有大量工項）
function bigItems() {
  const items = demoItems();
  let id = 9000;
  for (let i = 0; i < 400; i++) {
    items.push({ ...items[1], id: id++, project: 'ERP', type: i % 2 ? 'Task' : 'Bug', state: '作用中', title: `ERP 批次工項 ${i + 1}`, changed: new Date(Date.UTC(2026, 10, 1) - i * 60000).toISOString(), iteration: 'ERP\\Release 1\\Sprint 1', area: 'ERP\\後端', tags: '' });
  }
  return items;
}

const storageFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tfs-wi-store190-')), 'storage.json');
let tfs2 = null;
let coll1Tab = 'Billing';
try {
  fs.writeFileSync(storageFile, JSON.stringify({ 'panelPrefs.v2': PREFS() }));
  h = await startHarness({ storageFile, control, items: bigItems() });
  h.settings.pageSize = 1000; // 一次載入全部（未完整載入的情境另外測）
  browser = await launchBrowser();
  const ALL = Object.keys(PROJECT_DESC);
  const countOf = (p, pred = () => true) => h.tfs.items.filter((i) => i.project === p && pred(i)).length;

  await step('升級（1.8 偏好）：預設維持分組清單，不顯示頁籤列', async () => {
    await openPanel();
    const t = await tabs();
    assert.equal(t.hidden, true, '分組清單不顯示頁籤列');
    assert.equal(await page.eval(`return document.querySelector('#list-layout button[data-layout="groups"]').getAttribute('aria-pressed');`), 'true');
    const li = await listInfo();
    assert.ok(li.grp.length >= 6, '分組清單照舊');
    assert.equal((await prefsGet()).listLayout ?? 'groups', 'groups');
    await shot('v190-01-groups-dark');
  });

  let groupOrder;
  await step('切換為專案頁籤：全部固定左側，順序與分組清單相同，數量正確；不查詢 TFS', async () => {
    groupOrder = (await listInfo()).grp;
    const before = wiCount();
    await setLayout('tabs');
    const t = await tabs();
    assert.equal(t.hidden, false);
    assert.equal(t.list[0].key, '');
    assert.equal(t.list[0].label, '全部');
    assert.equal(t.list[0].fixed, true, '全部頁籤固定在左側（不在捲動區內）');
    assert.equal(t.list[0].count, String(h.tfs.items.length));
    assert.deepEqual(t.list.slice(1).map((x) => x.key), groupOrder.map((g) => g.key), '頁籤順序＝分組順序（自訂排序）');
    assert.deepEqual(t.list.slice(1).map((x) => x.count), groupOrder.map((g) => g.count));
    for (const p of ALL) assert.equal(t.list.find((x) => x.key === p).count, String(countOf(p)), `${p} 數量`);
    assert.equal(await activeKey(), '', '預設選擇全部');
    assert.deepEqual((await listInfo()).grp.map((g) => g.key), groupOrder.map((g) => g.key), '全部頁籤維持既有專案分組');
    assert.equal(wiCount(), before, '切換版面不呼叫 TFS');
    assert.equal((await prefsGet()).listLayout, 'tabs', '記住檢視模式');
    await shot('v190-02-tabs-all-dark');
  });

  await step('選擇單一專案：只顯示該專案工項、不顯示專案標題；快速切換不查詢 TFS', async () => {
    const before = wiCount();
    await clickTab('Billing');
    let li = await listInfo();
    assert.equal(li.grp.length, 0, '單一專案不重複顯示專案分組標題');
    assert.ok(li.ids.length > 0 && li.ids.every((id) => projectOf(id) === 'Billing'), '只顯示 Billing 工項');
    assert.equal(li.ids.length, countOf('Billing'));
    assert.equal(await activeKey(), 'Billing');
    await shot('v190-03-tab-project-dark');
    // 大量工項的專案（ERP 400+ 筆）與其他專案之間快速切換
    const t0 = Date.now();
    for (let r = 0; r < 5; r++) for (const p of ['ERP', 'WebShop', 'Infra', '', 'ERP', 'Mobile']) await clickTab(p);
    const ms = Date.now() - t0;
    li = await listInfo();
    assert.ok(li.ids.every((id) => projectOf(id) === 'Mobile'));
    assert.equal(wiCount(), before, '切換頁籤不呼叫 TFS');
    console.log(`    快速切換 30 次（含 ERP ${countOf('ERP')} 筆）：${ms}ms`);
    // ERP 工項多：先繪製一部分，其餘以占位表示
    await clickTab('ERP');
    li = await listInfo();
    assert.ok(li.ids.length < countOf('ERP') && li.spacer > 0, '大量工項維持增量繪製');
    assert.ok(li.ids.every((id) => projectOf(id) === 'ERP'));
  });

  await step('各頁籤獨立記憶捲動位置（全部頁籤也有獨立位置）', async () => {
    await clickTab('ERP');
    await page.eval(`document.querySelector('#content').scrollTop = 3000;`);
    await sleep(400); // 捲動後繪製其餘工項
    const erpTop = await page.eval(`return document.querySelector('#content').scrollTop;`);
    const erpFirst = await page.eval(`const c = document.querySelector('#content').getBoundingClientRect().top; return [...document.querySelectorAll('.wi')].find((e) => e.getBoundingClientRect().bottom > c + 1)?.dataset.id;`);
    assert.ok(erpTop > 2000);
    await clickTab('WebShop');
    assert.equal(await page.eval(`return document.querySelector('#content').scrollTop;`), 0, '第一次開啟 WebShop 從頂端開始');
    await page.eval(`document.querySelector('#content').scrollTop = 120;`);
    await clickTab('');
    await page.eval(`document.querySelector('#content').scrollTop = 900;`);
    await sleep(200);
    const allTop = await page.eval(`return document.querySelector('#content').scrollTop;`);
    await clickTab('ERP');
    assert.equal(await page.eval(`return document.querySelector('#content').scrollTop;`), erpTop, '回到 ERP 恢復位置');
    assert.equal(await page.eval(`const c = document.querySelector('#content').getBoundingClientRect().top; return [...document.querySelectorAll('.wi')].find((e) => e.getBoundingClientRect().bottom > c + 1)?.dataset.id;`), erpFirst, '同一筆工項在畫面頂端');
    await clickTab('WebShop');
    assert.equal(await page.eval(`return document.querySelector('#content').scrollTop;`), 120);
    await clickTab('');
    assert.equal(await page.eval(`return document.querySelector('#content').scrollTop;`), allTop, '全部頁籤的位置');
  });

  await step('從工項詳情返回：恢復原本頁籤與捲動位置', async () => {
    await clickTab('ERP');
    const top = await page.eval(`return document.querySelector('#content').scrollTop;`);
    const id = await page.eval(`const c = document.querySelector('#content').getBoundingClientRect(); const e = [...document.querySelectorAll('.wi')].find((x) => x.getBoundingClientRect().top > c.top + 40); e.click(); return e.dataset.id;`);
    await page.waitFor(`!document.querySelector('#view-detail').classList.contains('hidden')`);
    assert.equal(await page.eval(`return document.querySelector('#project-tabs').classList.contains('hidden');`), true, '詳情頁不顯示頁籤列');
    await sleep(300);
    await page.click('#btn-close-detail');
    await sleep(150);
    assert.equal(await activeKey(), 'ERP');
    assert.equal(await page.eval(`return document.querySelector('#content').scrollTop;`), top);
    assert.ok(await page.eval(`return Boolean(document.querySelector('.wi[data-id="${id}"]'));`));
  });

  await step('切換回分組清單：保留搜尋、篩選與排序；各版面分別記憶位置', async () => {
    const q1 = (await prefsGet()).query;
    const before = wiCount();
    await setLayout('groups');
    assert.equal((await tabs()).hidden, true);
    assert.ok((await listInfo()).grp.length >= 6);
    assert.deepEqual((await prefsGet()).query, q1, '查詢條件不變');
    await setLayout('tabs');
    assert.equal(await activeKey(), 'ERP', '回到頁籤版面時保留選擇的頁籤');
    assert.equal(wiCount(), before);
  });

  await step('跨專案關鍵字搜尋：自動切換到全部，只顯示有結果的專案；清除後恢復', async () => {
    await clickTab('ERP');
    await search('登入');
    let t = await tabs();
    assert.equal(await activeKey(), '', '新搜尋切到全部');
    const ids = (await rpc('tfs.listWorkItems', { projects: [], types: [], stateMode: 'all', states: [], assignees: { me: false, none: false, people: [] }, creators: { me: false, none: false, people: [] }, search: '登入', sort: { field: 'changed', dir: 'desc' } })).items;
    const expect = {};
    for (const it of ids) expect[it.projectName] = (expect[it.projectName] || 0) + 1;
    assert.deepEqual(Object.fromEntries(t.list.slice(1).map((x) => [x.key, Number(x.count)])), expect, '頁籤與數量＝搜尋結果');
    assert.ok(!t.list.some((x) => x.key === 'ERP') || expect.ERP, '沒有結果的專案暫時隱藏');
    assert.equal(t.list[0].count, String(ids.length));
    // 搜尋結果中切換頁籤（不再查詢）
    const p = t.list[1].key;
    const before = wiCount();
    await clickTab(p);
    assert.ok((await listInfo()).ids.every((id) => projectOf(id) === p));
    assert.equal(wiCount(), before);
    await shot('v190-04-search-cross-project');
    // 再次新搜尋：回到全部
    await search('發票');
    assert.equal(await activeKey(), '');
    // 清除搜尋：恢復原本的頁籤
    await page.click('#search-clear');
    await settle();
    t = await tabs();
    assert.equal(t.list.length, 7, '恢復所有專案頁籤');
    assert.equal(await activeKey(), 'ERP', '恢復搜尋前的頁籤');
  });

  await step('工項編號搜尋：跨專案、不受目前頁籤限制', async () => {
    await clickTab('Billing');
    const target = h.tfs.items.find((i) => i.project === 'Infra');
    await search(`#${target.id}`);
    const t = await tabs();
    assert.equal(await activeKey(), '');
    assert.deepEqual(t.list.map((x) => [x.key, x.count]), [['', '1'], ['Infra', '1']]);
    assert.deepEqual((await listInfo()).ids, [target.id]);
    await page.click('#search-clear');
    await settle();
    assert.equal(await activeKey(), 'Billing');
  });

  await step('篩選條件（類型）同步更新頁籤與數量；目前專案仍有工項時不切換', async () => {
    await clickTab('WebShop');
    await page.click('#pk-type');
    await clickRow('Bug');
    await closePop();
    await settle();
    try {
    const t = await tabs();
    for (const x of t.list.slice(1)) assert.equal(Number(x.count), countOf(x.key, (i) => i.type === 'Bug'), `${x.key} 的 Bug 數量`);
    assert.equal(await activeKey(), 'WebShop', '篩選變更不任意切換頁籤');
    assert.ok((await listInfo()).ids.every((id) => projectOf(id) === 'WebShop' && h.tfs.items.find((i) => i.id === id).type === 'Bug'));
    assert.equal(await page.eval(`return document.querySelector('#content').scrollTop;`), 0, '新條件從頂端開始（不套用舊位置）');
    } finally {
      await resetQuery();
      await openPanel();
    }
    assert.equal((await tabs()).list.length, 7);
  });

  await step('背景更新：同步數量、不切換頁籤；目前專案消失才回到全部', async () => {
    await clickTab('Mobile');
    await page.eval(`document.querySelector('#content').scrollTop = 100;`);
    // 新增一筆 Mobile 工項
    h.tfs.items.push({ ...h.tfs.items.find((i) => i.project === 'Mobile'), id: 20001, title: '背景更新新增', changed: new Date(Date.UTC(2026, 11, 12)).toISOString() });
    await page.click('#btn-refresh');
    await settle();
    let t = await tabs();
    assert.equal(t.list.find((x) => x.key === 'Mobile').count, String(countOf('Mobile')));
    assert.equal(await activeKey(), 'Mobile', '背景更新不切換');
    // Mobile 的工項全部移除（刪除或失去權限）
    const keep = h.tfs.items.filter((i) => i.project !== 'Mobile' || i.id === -1);
    const removed = h.tfs.items.filter((i) => i.project === 'Mobile');
    h.tfs.items.length = 0;
    h.tfs.items.push(...keep);
    await page.click('#btn-refresh');
    await settle();
    t = await tabs();
    assert.ok(!t.list.some((x) => x.key === 'Mobile'), 'Mobile 頁籤隱藏');
    assert.equal(await activeKey(), '', '目前專案消失：回到全部');
    h.tfs.items.push(...removed);
    await page.click('#btn-refresh');
    await settle();
    assert.ok((await tabs()).list.some((x) => x.key === 'Mobile'));
  });

  await step('專案別名、配色與自訂排序：兩種版面同步', async () => {
    const projects = (await rpc('tfs.listProjects')).projects;
    const erp = projects.find((p) => p.name === 'ERP');
    await rpc('aliases.set', { changes: [{ projectId: erp.id, alias: '企業資源規劃（長名稱測試用的專案別名）' }] });
    await rpc('prefs.set', { prefs: { ...(await prefsGet()), projectOrder: ['Infra', 'ERP', 'WebShop', 'Billing', 'Mobile', 'DataHub'] } });
    await openPanel();
    const t = await tabs();
    assert.deepEqual(t.list.slice(1).map((x) => x.key), ['Infra', 'ERP', 'WebShop', 'Billing', 'Mobile', 'DataHub']);
    const e = t.list.find((x) => x.key === 'ERP');
    assert.equal(e.label, '企業資源規劃（長名稱測試用的專案別名）');
    assert.match(e.title, /企業資源規劃（長名稱測試用的專案別名）\n原始專案名稱：ERP\n\d+ 筆/);
    const w = await page.eval(`const b = document.querySelector('#project-tabs .ptab[data-key="ERP"] .pt-label'); return { sw: b.scrollWidth, cw: b.clientWidth };`);
    assert.ok(w.sw > w.cw, '長名稱截斷');
    // 配色：頁籤與分組標題使用同一個專案色
    const pc = await page.eval(`const t = document.querySelector('#project-tabs .ptab[data-key="ERP"]'); return [...t.classList].find((c) => /^pc-\\d$/.test(c));`);
    await setLayout('groups');
    assert.deepEqual((await listInfo()).grp.map((g) => g.key), ['Infra', 'ERP', 'WebShop', 'Billing', 'Mobile', 'DataHub']);
    assert.equal(await page.eval(`return [...document.querySelector('.grp[data-key="ERP"] .group').classList].find((c) => /^pc-\\d$/.test(c));`), pc);
    // 在分組清單以鍵盤調整順序 → 頁籤同步
    await page.eval(`document.querySelector('.grp[data-key="WebShop"] .group').focus();`);
    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38, modifiers: 1 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38, modifiers: 1 });
    await sleep(150);
    await setLayout('tabs');
    assert.deepEqual((await tabs()).list.slice(1, 4).map((x) => x.key), ['Infra', 'WebShop', 'ERP']);
    // 同色系配色
    await rpc('prefs.set', { prefs: { ...(await prefsGet()), colorMode: 'tonal', colorHue: 'teal' } });
    await openPanel();
    await shot('v190-05-tabs-tonal-alias');
    await rpc('prefs.set', { prefs: { ...(await prefsGet()), colorMode: 'multi' } });
  });

  await step('重新開啟外掛：恢復檢視模式與最後選擇的頁籤', async () => {
    await openPanel();
    await clickTab('Billing');
    await sleep(500);
    await h.restartWorker();
    await openPanel();
    assert.equal((await tabs()).hidden, false);
    assert.equal(await activeKey(), 'Billing');
    assert.equal(await page.eval(`return document.querySelector('#list-layout button[data-layout="tabs"]').getAttribute('aria-pressed');`), 'true');
  });

  await step('深色／淺色主題與不同側欄寬度', async () => {
    await openPanel({ theme: 'light', width: 420 });
    await clickTab('ERP');
    coll1Tab = 'ERP';
    await shot('v190-06-tabs-light');
    for (const w of [360, 300]) {
      await openPanel({ theme: 'dark', width: w });
      const box = await page.eval(`const r = document.querySelector('#project-tabs').getBoundingClientRect(); return { w: r.width, h: r.height, sw: document.documentElement.scrollWidth };`);
      assert.ok(box.h <= 36, `單列（高度 ${box.h}）`);
      assert.ok(box.sw <= w, '沒有水平捲軸');
      await shot(`v190-07-tabs-${w}`);
    }
    await openPanel({ theme: 'light', width: 300 });
    await shot('v190-08-tabs-light-300');
  });

  // ---- 大量專案、溢出、未完整載入、切換 Collection：另一個 Collection（另一台模擬 TFS） ----
  await step('大量專案：水平捲動、左右按鈕、溢出選單搜尋別名與名稱', async () => {
    const many = [];
    let id = 50000;
    for (let p = 1; p <= 45; p++) {
      for (let k = 0; k < 1 + (p % 4); k++) {
        many.push({ ...demoItems()[0], id: id++, project: `Proj-${String(p).padStart(2, '0')}`, title: `專案 ${p} 的工項 ${k + 1}`, state: '作用中', changed: new Date(Date.UTC(2026, 11, 1) - id * 1000).toISOString() });
      }
    }
    await resetQuery();
    const descriptions = Object.fromEntries([...new Set(many.map((i) => i.project))].map((n) => [n, '']));
    tfs2 = await startMockTfs({ items: many, descriptions, today: '2026-12-10', collectionId: '9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a' });
    h.settings.tfsUrl = tfs2.url;
    await h.restartWorker();
    await openPanel({ width: 380 });
    let t = await tabs();
    assert.equal(t.list.length, 46);
    assert.equal(await activeKey(), '', '另一個 Collection 沒有記住的頁籤（不沿用 Billing）');
    assert.equal(t.overflow, true, '超出可視範圍');
    const nav = await page.eval(`return { prev: getComputedStyle(document.querySelector('.pt-prev')).display, more: getComputedStyle(document.querySelector('#pt-more')).display, prevDis: document.querySelector('.pt-prev').disabled };`);
    assert.notEqual(nav.more, 'none', '顯示溢出選單按鈕');
    assert.notEqual(nav.prev, 'none', '顯示左右捲動按鈕');
    assert.equal(nav.prevDis, true, '在最左側時向左按鈕停用');
    await page.click('.pt-next');
    await sleep(500);
    assert.ok(await page.eval(`return document.querySelector('.pt-track').scrollLeft > 0;`), '向右捲動');
    assert.ok(await page.eval(`return document.querySelector('.pt-prev').getBoundingClientRect().width >= 28 && document.querySelector('.pt-next').getBoundingClientRect().width >= 28;`), '左右捲動按鈕至少 28px 寬');
    // 滑鼠按住頁籤（中間區域）左右拖曳：捲動頁籤列，放開後不切換頁籤
    const before = await page.eval(`const t = document.querySelector('.pt-track'); const r = t.getBoundingClientRect(); const b = t.querySelector('.ptab').getBoundingClientRect(); return { left: t.scrollLeft, x: Math.round(r.left + r.width / 2), y: Math.round(b.top + b.height / 2) };`);
    const activeBefore = await activeKey();
    const mouse = (type, x, extra = {}) => page.send('Input.dispatchMouseEvent', { type, x, y: before.y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra });
    await mouse('mousePressed', before.x);
    for (let dx = 10; dx <= 120; dx += 10) await mouse('mouseMoved', before.x - dx);
    await mouse('mouseReleased', before.x - 120);
    await sleep(150);
    const panned = await page.eval(`return document.querySelector('.pt-track').scrollLeft;`);
    assert.ok(Math.abs(panned - before.left - 120) <= 2, `向左拖曳 120px 時頁籤列向右捲動 120px（${before.left} → ${panned}）`);
    assert.equal(await activeKey(), activeBefore, '拖曳放開不切換頁籤');
    await mouse('mousePressed', before.x - 30);
    for (let dx = 10; dx <= 60; dx += 10) await mouse('mouseMoved', before.x - 30 + dx);
    await mouse('mouseReleased', before.x + 30);
    await sleep(150);
    assert.ok(Math.abs(await page.eval(`return document.querySelector('.pt-track').scrollLeft;`) - (panned - 60)) <= 2, '向右拖曳時頁籤列向左捲動');
    // 沒有拖曳的單純點擊仍會切換頁籤
    const target = await page.eval(`const t = document.querySelector('.pt-track'); const r = t.getBoundingClientRect(); const b = [...t.querySelectorAll('.ptab')].find((x) => { const q = x.getBoundingClientRect(); return q.left > r.left + 40 && q.right < r.right - 40 && !x.classList.contains('is-active'); }); const q = b.getBoundingClientRect(); return { key: b.dataset.key, x: Math.round(q.left + q.width / 2) };`);
    await mouse('mousePressed', target.x);
    await mouse('mouseReleased', target.x);
    await sleep(300);
    assert.equal(await activeKey(), target.key, '單純點擊切換頁籤');
    await clickTab('');
    await sleep(300);
    await shot('v190-09-many-tabs-overflow');
    // 別名：Proj-33 → 北醫附設
    const projects = (await rpc('tfs.listProjects')).projects;
    await rpc('aliases.set', { changes: [{ projectId: projects.find((p) => p.name === 'Proj-33').id, alias: '北醫附設' }] });
    await openPanel({ width: 380 });
    await page.click('#pt-more');
    await page.waitFor(`!document.querySelector('#pk-pop').classList.contains('hidden')`);
    assert.equal(await page.eval(`return document.querySelectorAll('#pk-pop .pk-row').length;`), 46);
    await page.eval(`const i = document.querySelector('#pk-pop input'); i.value = '北醫'; i.dispatchEvent(new InputEvent('input', { bubbles: true }));`);
    await sleep(100);
    assert.deepEqual(await page.eval(`return [...document.querySelectorAll('#pk-pop .pk-row .pk-main')].map((e) => e.textContent);`), ['北醫附設'], '以別名搜尋');
    await shot('v190-10-overflow-menu-search');
    await page.eval(`const i = document.querySelector('#pk-pop input'); i.value = 'proj-4'; i.dispatchEvent(new InputEvent('input', { bubbles: true }));`);
    await sleep(100);
    assert.equal(await page.eval(`return document.querySelectorAll('#pk-pop .pk-row').length;`), 6, '以原始名稱搜尋（Proj-40～45）');
    await clickRow('Proj-44');
    await sleep(500);
    assert.equal(await activeKey(), 'Proj-44');
    const vis = await page.eval(`const t = document.querySelector('.pt-track').getBoundingClientRect(); const b = document.querySelector('#project-tabs .ptab[data-key="Proj-44"]').getBoundingClientRect(); return b.left >= t.left - 1 && b.right <= t.right + 1;`);
    assert.ok(vis, '選中的頁籤捲動到可視範圍');
    assert.ok((await listInfo()).ids.every((i) => tfs2.items.find((x) => x.id === i)?.project === 'Proj-44'));
    // 鍵盤：← 切到前一個頁籤，Home 回到全部
    await page.eval(`document.querySelector('#project-tabs .ptab[data-key="Proj-44"]').focus();`);
    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
    await sleep(80);
    assert.equal(await activeKey(), 'Proj-43');
    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 });
    await sleep(80);
    assert.equal(await activeKey(), '');
    await page.eval(`document.querySelector('#project-tabs .ptab[data-key="Proj-10"]').click();`);
    await sleep(500);
  });

  await step('切換 Collection：檢視狀態依 Collection 隔離', async () => {
    h.settings.tfsUrl = h.tfs.url;
    await h.restartWorker();
    await openPanel();
    assert.equal(await activeKey(), coll1Tab, '原 Collection 的頁籤');
    h.settings.tfsUrl = tfs2.url;
    await h.restartWorker();
    await openPanel({ width: 380 });
    assert.equal(await activeKey(), 'Proj-10', '另一個 Collection 的頁籤');
    const p = await prefsGet();
    assert.equal(Object.keys(p.projectTabs).length, 2);
  });

  await step('清單未完整載入：數量標示為已載入（+），載入更多後同步更新', async () => {
    h.settings.pageSize = 50;
    // 換一個沒有快取的排序（重新開啟時會沿用快取中已載入的筆數）
    await rpc('prefs.set', { prefs: { ...(await prefsGet()), query: { ...PREFS().query, sort: { field: 'title', dir: 'asc' } } } });
    await h.restartWorker();
    await openPanel({ width: 420 });
    let t = await tabs();
    assert.equal(t.list[0].count, '50+');
    assert.match(t.list[0].title, /已載入 50／\d+ 筆符合條件/);
    assert.ok(t.list.slice(1).every((x) => x.count.endsWith('+')), '專案數量標示為已載入');
    assert.match(t.list[1].title, /已載入 \d+ 筆（清單尚未完整載入，實際可能更多）/);
    await shot('v190-11-partial-counts');
    const before = t.list.slice(1).reduce((n, x) => n + parseInt(x.count, 10), 0);
    await page.eval(`document.querySelector('#content').scrollTop = 1e6;`);
    await sleep(200);
    await page.click('#btn-load-more');
    await page.waitFor(`document.querySelector('#project-tabs .ptab[data-key=""] .pt-count').textContent !== '50+'`, { label: '載入更多' });
    t = await tabs();
    const after = t.list.slice(1).reduce((n, x) => n + parseInt(x.count, 10), 0);
    assert.ok(after > before);
    h.settings.pageSize = 1000;
  });

  await step('快速切換搜尋條件：較舊的回應不覆蓋新的頁籤', async () => {
    h.settings.tfsUrl = h.tfs.url;
    await h.restartWorker();
    await openPanel();
    let first = true;
    h.state.delay = (req, url) => (url.pathname.endsWith('/wiql') && first ? (first = false, 1500) : 0);
    await page.eval(`const i = document.querySelector('#search-input'); i.focus(); i.value = '登入'; i.dispatchEvent(new InputEvent('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));`);
    await sleep(150);
    await search('ERP 批次工項 1');
    await sleep(1800);
    const t = await tabs();
    assert.deepEqual(t.list.slice(1).map((x) => x.key), ['ERP'], '只有第二次搜尋的結果');
    await page.click('#search-clear');
    await settle();
  });

  await step('沒有工項：只顯示全部（0）', async () => {
    await search('不可能出現的關鍵字 zzzz');
    const t = await tabs();
    assert.deepEqual(t.list.map((x) => [x.key, x.count]), [['', '0']]);
    assert.match(await page.eval(`return document.querySelector('#view-list').textContent;`), /沒有符合條件的工項/);
    await page.click('#search-clear');
    await settle();
  });
} catch (err) {
  console.error(err);
  results.push({ name: '執行', ok: false, error: err.message });
} finally {
  try { browser?.close(); } catch { /* ignore */ }
  try { await h?.close(); } catch { /* ignore */ }
  try { await tfs2?.close(); } catch { /* ignore */ }
  const fail = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - fail}/${results.length} 通過；截圖：${OUT}`);
  process.exit(fail ? 1 : 0);
}

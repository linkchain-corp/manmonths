// 第二階段 E2E（開發用）：真實 Worker ＋ 模擬 TFS ＋ Mock Orca Host，以無頭 Chrome 操作面板。
// 執行：node plugins/tfs-work-items/test/e2e/run-e2e.mjs <截圖輸出資料夾>
// 這是模擬環境的自動化驗證，不等於在實際 Orca／TFS 環境中驗證。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHarness } from './harness.mjs';
import { launchBrowser, sleep } from './cdp.mjs';

const OUT = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'tfs-wi-e2e-shots'));
const storageFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tfs-wi-store-')), 'storage.json');
const results = [];
let h;
let browser;
let page;

async function step(name, fn) {
  const t = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t });
    console.log(`✔ ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.message });
    console.log(`✖ ${name}\n    ${err.message}`);
    try { await page?.screenshot(path.join(OUT, `FAIL-${results.length}.png`)); } catch { /* ignore */ }
  }
}

const wiqlLog = () => h.tfs.log.filter((r) => r.path.endsWith('/_apis/wit/wiql')).map((r) => ({ path: r.path, query: JSON.parse(r.body).query }));
const lastWiql = () => wiqlLog().at(-1);
const listIds = () => page.eval(`return [...document.querySelectorAll('.wi')].map((e) => Number(e.dataset.id));`);
const text = (sel) => page.eval(`return (document.querySelector(${JSON.stringify(sel)})?.textContent || '').trim();`);
const settle = async () => {
  await sleep(450); // 篩選 debounce 300ms
  await page.waitFor(`!document.querySelector('#btn-refresh').classList.contains('is-loading')`, { label: '查詢完成' });
  await sleep(60);
};
const popRows = () => page.eval(`return [...document.querySelectorAll('#pk-pop .pk-row')].map((r) => ({ text: r.querySelector('.pk-main').textContent, checked: r.classList.contains('checked'), sec: r.previousElementSibling && r.previousElementSibling.classList.contains('pk-sec') ? r.previousElementSibling.textContent : null }));`);
const clickRow = (label) => page.eval(`const r = [...document.querySelectorAll('#pk-pop .pk-row')].find((x) => x.querySelector('.pk-main').textContent === ${JSON.stringify(label)}); if (!r) throw new Error('找不到選項 ' + ${JSON.stringify(label)}); r.click();`);
const closePop = () => page.eval(`document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); document.querySelector('#content').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));`);
const shot = (name) => page.screenshot(path.join(OUT, `${name}.png`));
const noHScroll = async (label) => {
  const [sw, cw] = await page.eval(`return [document.documentElement.scrollWidth, document.documentElement.clientWidth];`);
  assert.ok(sw <= cw, `${label}：出現水平捲軸（${sw} > ${cw}）`);
};
const popInViewport = async () => {
  const r = await page.eval(`const p = document.querySelector('#pk-pop'); if (p.classList.contains('hidden')) return null; const b = p.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom, w: innerWidth, h: innerHeight };`);
  assert.ok(r, '選單沒有開啟');
  assert.ok(r.l >= 0 && r.r <= r.w && r.t >= 0 && r.b <= r.h, `選單超出可視範圍 ${JSON.stringify(r)}`);
};

async function openPanel({ width = 400, height = 800, theme = 'dark' } = {}) {
  if (page) page.close();
  page = await browser.newPage();
  await page.setViewport(width, height);
  await page.goto(`${h.url}?theme=${theme}`);
  await page.waitFor(`/^(共|已載入|未查詢|#|找不到)/.test(document.querySelector('#list-count').textContent)`, { label: '清單載入' });
  await settle();
}

try {
  fs.mkdirSync(OUT, { recursive: true });
  h = await startHarness({ storageFile });
  browser = await launchBrowser();

  await step('開啟外掛：自動偵測目前 Orca 專案（Git remote 相符）並帶入 TFS 專案查詢', async () => {
    await openPanel();
    assert.match(await text('#pk-project'), /Orca：shop-web/);
    assert.match(lastWiql().path, /\/WebShop\/_apis\/wit\/wiql/);
    const ids = await listIds();
    const expected = h.tfs.items.filter((i) => i.project === 'WebShop' && i.state !== '已關閉' && ['Task', 'Bug'].includes(i.type) && i.assignedTo?.uniqueName === 'CORP\\me');
    assert.equal(ids.length, expected.length);
    await shot('01-main-auto-link');
  });

  await step('專案收藏：星號收藏後置頂，取消收藏後移除；收藏專案範圍', async () => {
    await page.click('#pk-project');
    await page.waitFor(`!document.querySelector('#pk-pop').classList.contains('hidden')`);
    await popInViewport();
    // 收藏 Billing 與 Mobile
    for (const name of ['帳務與發票', '行動 App']) {
      await page.eval(`const r = [...document.querySelectorAll('#pk-pop .pk-row')].find((x) => x.querySelector('.pk-main').textContent === ${JSON.stringify(name)}); r.querySelector('.pk-side').click();`);
    }
    const rows = await popRows();
    const favSec = await page.eval(`return [...document.querySelectorAll('#pk-pop .pk-sec')].map((s) => s.textContent);`);
    assert.ok(favSec.includes('★ 收藏'), '要有收藏區');
    const firstProj = rows.findIndex((r) => r.text === '帳務與發票');
    const allIdx = rows.findIndex((r) => r.text === '電商前台網站');
    assert.ok(firstProj >= 0 && firstProj < allIdx, '收藏的專案要排在其他專案前面');
    await shot('02-project-favorites');
    // 取消收藏 Mobile
    await page.eval(`const r = [...document.querySelectorAll('#pk-pop .pk-row')].find((x) => x.querySelector('.pk-main').textContent === '行動 App' && x.querySelector('.pk-side.is-on')); r.querySelector('.pk-side').click();`);
    const favs = await page.eval(`return [...document.querySelectorAll('#pk-pop .pk-side.is-on')].length;`);
    assert.equal(favs, 1, '取消收藏後只剩 1 個');
    // 切到收藏專案範圍
    await clickRow('收藏專案');
    await settle();
    assert.match(await text('#pk-project'), /收藏專案（1）/);
    assert.match(lastWiql().path, /\/Billing\/_apis\/wit\/wiql/);
  });

  await step('專案搜尋與多選：搜尋關鍵字、勾選兩個專案後自動查詢（不需搜尋按鈕）', async () => {
    await page.click('#pk-project');
    await page.eval(`const i = document.querySelector('#pk-pop .pk-search input'); i.value = '平台'; i.dispatchEvent(new InputEvent('input', { bubbles: true }));`);
    let rows = await popRows();
    assert.deepEqual(rows.map((r) => r.text), ['資料平台'], '搜尋描述');
    await clickRow('資料平台');
    await page.eval(`const i = document.querySelector('#pk-pop .pk-search input'); i.value = ''; i.dispatchEvent(new InputEvent('input', { bubbles: true }));`);
    await clickRow('企業資源規劃核心');
    rows = await popRows();
    assert.match(await text('#pk-pop .pk-count'), /已選 2 個專案/);
    await shot('03-project-multiselect');
    await closePop();
    await settle();
    assert.equal(await text('#pk-project .pk-label'), '2 個專案');
    assert.match(lastWiql().query, /\[System\.TeamProject\] IN \('DataHub', 'ERP'\)|\[System\.TeamProject\] IN \('ERP', 'DataHub'\)/);
    const projs = await page.eval(`return [...new Set([...document.querySelectorAll('.group .g-code')].map((e) => e.textContent))];`);
    assert.ok(projs.length >= 1 && projs.every((p) => ['DataHub', 'ERP'].includes(p)), `依專案分組：${projs}`);
  });

  await step('類型多選與狀態：選 Bug＋需求、已結案；全部人員', async () => {
    await page.click('#pk-assignee');
    await clickRow('全部人員');
    await page.click('#pk-type');
    await clickRow('Bug');
    await clickRow('需求');
    assert.match(await text('#pk-pop .pk-count'), /已選 2 種/);
    await shot('04-type-multiselect');
    await closePop();
    await page.click('#pk-state');
    await page.waitFor(`document.querySelectorAll('#pk-pop .pk-row').length >= 3`);
    await clickRow('已結案');
    await settle();
    await shot('05-state-closed');
    await closePop();
    const q = lastWiql().query;
    assert.match(q, /\[System\.WorkItemType\] IN \('Bug', '需求'\)/);
    assert.match(q, /\[System\.State\] IN \('已關閉'\)/, '已結案依 category 判斷');
    const ids = await listIds();
    const expected = h.tfs.items.filter((i) => ['DataHub', 'ERP'].includes(i.project) && ['Bug', '需求'].includes(i.type) && i.state === '已關閉');
    assert.equal(ids.length, expected.length);
    assert.ok(ids.length > 0, '已結案工項要查得到');
  });

  await step('狀態多選：未結案中複選「已提議＋作用中」', async () => {
    await page.click('#pk-state');
    await clickRow('未結案');
    await settle();
    await page.waitFor(`[...document.querySelectorAll('#pk-pop .pk-main')].some((e) => e.textContent === '已提議')`, { label: '狀態選項' });
    await clickRow('已提議');
    await clickRow('作用中');
    await closePop();
    await settle();
    assert.match(lastWiql().query, /\[System\.State\] IN \('已提議', '作用中'\)/);
    assert.equal(await text('#pk-state .pk-label'), '已提議、作用中');
  });

  await step('#ID 精確查詢：不受篩選限制（已結案、其他專案），清除後恢復原條件', async () => {
    const target = h.tfs.items.find((i) => i.project === 'Infra' && i.state === '已關閉' && i.type === 'Task');
    const before = await page.eval(`return document.querySelector('#pk-project .pk-label').textContent + '|' + document.querySelector('#pk-state .pk-label').textContent;`);
    await page.eval(`const i = document.querySelector('#search-input'); i.focus(); i.value = '#${target.id}'; i.dispatchEvent(new InputEvent('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));`);
    await settle();
    assert.deepEqual(await listIds(), [target.id]);
    assert.ok(!(await page.eval(`return document.querySelector('#exact-note').classList.contains('hidden');`)), '顯示精確查詢提示');
    await shot('06-exact-id');
    const after = await page.eval(`return document.querySelector('#pk-project .pk-label').textContent + '|' + document.querySelector('#pk-state .pk-label').textContent;`);
    assert.equal(after, before, '原篩選條件不被覆蓋');
    await page.click('#search-clear');
    await settle();
    assert.match(lastWiql().query, /\[System\.State\] IN \('已提議', '作用中'\)/, '清除後恢復原條件查詢');
  });

  await step('中文 IME 組字：組字期間不查詢，組字完成後才查詢一次', async () => {
    const before = wiqlLog().length;
    await page.eval(`
      const i = document.querySelector('#search-input'); i.focus();
      i.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      for (const v of ['ㄉ', 'ㄉㄥ', '登', '登ㄖ', '登入']) { i.value = v; i.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true })); }
      i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true, keyCode: 229 }));`);
    await sleep(900);
    assert.equal(wiqlLog().length, before, '組字中（含選字 Enter）不可送出查詢');
    await page.eval(`const i = document.querySelector('#search-input'); i.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '登入' }));`);
    await settle();
    assert.equal(wiqlLog().length, before + 1, '組字完成後只查詢一次');
    assert.match(lastWiql().query, /CONTAINS '登入'/);
  });

  await step('最近搜尋：記錄、去重、點擊重新查詢、刪除單筆、清除全部', async () => {
    // 送出幾筆搜尋（Enter）
    for (const q of ['發票', '登入', '#4101', '發票']) {
      await page.eval(`const i = document.querySelector('#search-input'); i.focus(); i.value = ${JSON.stringify(q)}; i.dispatchEvent(new InputEvent('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));`);
      await settle();
    }
    await page.click('#search-clear');
    await settle();
    await page.eval(`document.querySelector('#search-input').blur(); document.querySelector('#search-input').focus();`);
    await page.waitFor(`!document.querySelector('#pk-pop').classList.contains('hidden')`, { label: '顯示搜尋紀錄' });
    const hist = (await popRows()).map((r) => r.text);
    assert.deepEqual(hist.slice(0, 3), ['發票', '#4101', '登入'], '新的在前、去重');
    assert.ok(hist.length <= 10);
    await shot('07-search-history');
    await page.eval(`const r = [...document.querySelectorAll('#pk-pop .pk-row')].find((x) => x.querySelector('.pk-main').textContent === '#4101'); r.querySelector('.pk-side').click();`);
    assert.deepEqual((await popRows()).map((r) => r.text).slice(0, 2), ['發票', '登入']);
    assert.ok(!(await popRows()).some((r) => r.text === '#4101'), '已刪除');
    await clickRow('登入');
    await settle();
    assert.equal(await page.eval(`return document.querySelector('#search-input').value;`), '登入');
    assert.match(lastWiql().query, /CONTAINS '登入'/);
    // 清除全部
    await page.click('#search-clear');
    await settle();
    await page.eval(`document.querySelector('#search-input').blur(); document.querySelector('#search-input').focus();`);
    await page.waitFor(`!document.querySelector('#pk-pop').classList.contains('hidden')`);
    await page.eval(`[...document.querySelectorAll('#pk-pop .pk-act')].find((b) => b.textContent === '清除全部').click();`);
    assert.ok(await page.eval(`return document.querySelector('#pk-pop').classList.contains('hidden');`));
    const stored = h.state.storage.get('panelPrefs.v2');
    await sleep(400);
    assert.deepEqual(h.state.storage.get('panelPrefs.v2').recentSearches, [], '清除後已保存');
    void stored;
    await page.eval(`document.querySelector('#search-input').blur();`);
  });

  await step('排序：五種欄位與升降冪，結果與全部符合工項排序後一致、穩定', async () => {
    // 先擴大範圍：全部專案、全部人員、全部狀態、Task＋Bug
    await page.click('#pk-project');
    await clickRow('全部專案');
    await page.click('#pk-type');
    await page.eval(`[...document.querySelectorAll('#pk-pop .pk-act')].find((b) => b.textContent === '清除').click();`);
    await closePop();
    await page.click('#pk-state');
    await clickRow('全部狀態');
    await closePop();
    await settle();
    const all = h.tfs.items.filter((i) => ['Task', 'Bug'].includes(i.type));
    const cmp = {
      changed: (a, b) => a.changed.localeCompare(b.changed) || a.id - b.id,
      created: (a, b) => a.created.localeCompare(b.created) || a.id - b.id,
      id: (a, b) => a.id - b.id,
      priority: (a, b) => (a.priority === null) - (b.priority === null) || (a.priority ?? 0) - (b.priority ?? 0) || a.id - b.id,
      title: (a, b) => a.title.localeCompare(b.title, 'zh-Hant') || a.id - b.id
    };
    const labels = { changed: '最後更新', created: '建立時間', id: '工項編號', priority: '優先權', title: '工項標題' };
    for (const field of ['title', 'priority', 'id', 'created', 'changed']) {
      await page.click('#btn-sort');
      if (field === 'title') { await popInViewport(); await shot('08-sort-menu'); }
      await clickRow(labels[field]);
      await settle();
      for (const dir of ['asc', 'desc']) {
        const cur = await page.eval(`return document.querySelector('#sort-dir-icon').getAttribute('href');`);
        if ((cur === '#i-arrow-up') !== (dir === 'asc')) { await page.click('#btn-sort-dir'); await settle(); }
        let expected = all.slice().sort(cmp[field]);
        if (dir === 'desc') expected = field === 'priority' ? all.slice().sort((a, b) => (a.priority === null) - (b.priority === null) || (b.priority ?? 0) - (a.priority ?? 0) || b.id - a.id) : expected.reverse();
        const ids = await page.eval(`return [...document.querySelectorAll('.wi')].map((e) => Number(e.dataset.id));`);
        // 依專案分組顯示：組內順序必須與排序結果一致
        const byProject = (list) => { const m = {}; for (const id of list) { const it = h.tfs.items.find((x) => x.id === id); (m[it.project] ||= []).push(id); } return m; };
        assert.deepEqual(byProject(ids), byProject(expected.map((i) => i.id)), `${field} ${dir}`);
      }
    }
    // 穩定：重複查詢順序不變
    const a = await listIds();
    await page.click('#btn-refresh');
    await settle();
    assert.deepEqual(await listIds(), a, '重新整理後順序不變');
    await shot('09-sorted-grouped');
  });

  await step('截斷時：明確標示只載入依排序取前 N 筆', async () => {
    h.settings.maxLoadedItems = 50;
    await page.click('#btn-refresh');
    await settle();
    const note = await text('.list-note');
    assert.match(note, /依「最後更新.」排序的前 50 筆/);
    assert.match(await text('#list-scope'), /依最後更新.取前 50 筆/);
    h.settings.maxLoadedItems = 1000;
    await page.click('#btn-refresh');
    await settle();
  });

  await step('查詢競態：快速切換條件時，只採用最後一次查詢結果', async () => {
    // 讓「Bug」查詢延遲 1.2 秒，之後的「Task」查詢立即回應
    h.state.delay = (req, url, body) => (url.pathname.endsWith('/wiql') && /WorkItemType\] = 'Bug'/.test(body) ? 1200 : 0);
    await page.click('#pk-type');
    await clickRow('Bug');
    await sleep(380); // Bug 查詢已送出
    await clickRow('Bug');
    await clickRow('Task');
    await closePop();
    await sleep(1800);
    await settle();
    const types = await page.eval(`return [...new Set([...document.querySelectorAll('.wi .wi-type')].map((e) => e.title))];`);
    assert.deepEqual(types, ['Task'], '慢回應的舊查詢不可覆蓋新結果');
    assert.equal(await text('#pk-type .pk-label'), 'Task');
    h.state.delay = null;
  });

  await step('指派對象：未指派與指定人員', async () => {
    await page.click('#pk-assignee');
    await clickRow('未指派');
    await settle();
    assert.match(lastWiql().query, /\[System\.AssignedTo\] = ''/);
    await page.click('#pk-assignee');
    await clickRow('王小明');
    await settle();
    assert.match(lastWiql().query, /\[System\.AssignedTo\] = '王小明 <CORP\\ming>'/);
    const who = await page.eval(`return [...new Set(${'[...document.querySelectorAll(".wi")]'}.map((e) => e.dataset.id))].length;`);
    assert.ok(who > 0);
  });

  await step('Orca 專案切換：有關聯自動帶入、其他條件保留；未關聯不切換', async () => {
    const keep = await page.eval(`return ['#pk-type', '#pk-state', '#pk-assignee'].map((s) => document.querySelector(s + ' .pk-label').textContent).join('|') + '|' + document.querySelector('#sort-label').textContent;`);
    h.focus('ws-docs'); // 尚未關聯
    await sleep(500);
    await settle();
    assert.equal(await text('#pk-project .pk-label'), '所有專案', '未關聯：不切換、不猜測');
    assert.match(await text('.list-note'), /尚未關聯 TFS 專案，維持原本的查詢條件/);
    const n = wiqlLog().length;
    h.focus('ws-shop'); // 已自動關聯
    await sleep(500);
    await settle();
    assert.match(await text('#pk-project .pk-label'), /Orca：shop-web/);
    assert.equal(wiqlLog().length, n + 1, '只查詢一次');
    assert.match(lastWiql().path, /\/WebShop\/_apis/);
    const keep2 = await page.eval(`return ['#pk-type', '#pk-state', '#pk-assignee'].map((s) => document.querySelector(s + ' .pk-label').textContent).join('|') + '|' + document.querySelector('#sort-label').textContent;`);
    assert.equal(keep2, keep, '其他搜尋條件保留');
    // 同一個 Workspace 的事件重複送達（終端機變化）不重複查詢
    h.focus('ws-shop');
    await sleep(400);
    assert.equal(wiqlLog().length, n + 1, '重複事件不重新查詢');
  });

  await step('手動指定關聯（多個 TFS 專案）、取消關聯、恢復自動偵測', async () => {
    await page.click('#btn-settings');
    await page.waitFor(`document.querySelectorAll('#links-list .link-row').length === 3`, { label: '關聯清單' });
    // erp-core：remote 指向其他 Collection，不可自動關聯
    const erpBadge = await page.eval(`const r = [...document.querySelectorAll('.link-row')].find((x) => x.querySelector('.lr-name').textContent === 'erp-core'); return r.querySelector('.lr-badge:not(.is-current)').textContent;`);
    assert.equal(erpBadge, '未關聯');
    await page.eval(`const r = [...document.querySelectorAll('.link-row')].find((x) => x.querySelector('.lr-name').textContent === 'erp-core'); [...r.querySelectorAll('button')].find((b) => b.textContent.includes('指定 TFS 專案')).click();`);
    await page.waitFor(`!document.querySelector('#pk-pop').classList.contains('hidden')`);
    await clickRow('企業資源規劃核心');
    await clickRow('帳務與發票');
    await shot('10-link-editor');
    await closePop();
    await page.waitFor(`[...document.querySelectorAll('.link-row')].some((x) => x.querySelector('.lr-name').textContent === 'erp-core' && x.querySelector('.lr-badge.is-manual'))`, { label: '手動關聯已儲存' });
    await page.eval(`document.querySelector('#links-section').scrollIntoView();`);
    await shot('11-orca-links-settings');
    // 切到 erp-core：帶入 2 個 TFS 專案
    await page.click('#btn-close-settings');
    h.focus('ws-erp');
    await sleep(500);
    await settle();
    assert.match(await text('#pk-project .pk-label'), /Orca：erp-core（2）/);
    assert.match(lastWiql().query, /\[System\.TeamProject\] IN \('ERP', 'Billing'\)/);
    // 手動改選其他專案後，不會被自動關聯覆蓋（直到下一次切換 Orca 專案）
    await page.click('#pk-project');
    await clickRow('行動 App');
    await closePop();
    await settle();
    assert.equal(await text('#pk-project .pk-label'), '行動 App');
    h.focus('ws-erp'); // 同一個 Workspace 的重複事件
    await sleep(400);
    assert.equal(await text('#pk-project .pk-label'), '行動 App', '手動選擇不被覆蓋');
    // 取消 shop-web 的關聯
    await page.click('#btn-settings');
    await page.waitFor(`document.querySelectorAll('#links-list .link-row').length === 3`);
    await page.eval(`const r = [...document.querySelectorAll('.link-row')].find((x) => x.querySelector('.lr-name').textContent === 'shop-web'); [...r.querySelectorAll('button')].find((b) => b.textContent.includes('取消關聯')).click();`);
    await page.waitFor(`[...document.querySelectorAll('.link-row')].some((x) => x.querySelector('.lr-name').textContent === 'shop-web' && x.querySelector('.lr-badge.is-none'))`);
    await page.click('#btn-close-settings');
    h.focus('ws-shop');
    await sleep(500);
    await settle();
    assert.equal(await text('#pk-project .pk-label'), '行動 App', '取消關聯後切換不會改變查詢');
    // 恢復自動偵測
    await page.click('#btn-settings');
    await page.waitFor(`document.querySelectorAll('#links-list .link-row').length === 3`);
    await page.eval(`const r = [...document.querySelectorAll('.link-row')].find((x) => x.querySelector('.lr-name').textContent === 'shop-web'); [...r.querySelectorAll('button')].find((b) => b.textContent.includes('恢復自動偵測')).click();`);
    await page.waitFor(`[...document.querySelectorAll('.link-row')].some((x) => x.querySelector('.lr-name').textContent === 'shop-web' && x.querySelector('.lr-badge.is-auto'))`);
    await page.click('#btn-close-settings');
  });

  await step('停用自動關聯：切換 Orca 專案時不改變查詢條件', async () => {
    await page.click('#btn-settings');
    await page.eval(`const c = document.querySelector('#cfg-autolink'); c.checked = false; c.dispatchEvent(new Event('change'));`);
    await page.click('#btn-close-settings');
    const n = wiqlLog().length;
    h.focus('ws-erp');
    await sleep(500);
    assert.equal(await text('#pk-project .pk-label'), '行動 App');
    assert.equal(wiqlLog().length, n, '停用時不重新查詢');
    // 手動選「目前 Orca 專案」仍可使用
    await page.click('#pk-project');
    await clickRow('目前 Orca 專案');
    await settle();
    assert.match(await text('#pk-project .pk-label'), /Orca：erp-core/);
    // 再啟用
    await page.click('#btn-settings');
    await page.eval(`const c = document.querySelector('#cfg-autolink'); c.checked = true; c.dispatchEvent(new Event('change'));`);
    await page.click('#btn-close-settings');
    await settle();
  });

  await step('目前 Orca 專案未關聯且範圍為 Orca：不查詢、不猜測，提供設定入口', async () => {
    h.focus('ws-docs');
    await sleep(500);
    await settle();
    assert.equal(await text('#list-count'), '未查詢');
    assert.match(await text('.empty-title'), /尚未關聯 TFS 專案/);
    await shot('12-orca-unlinked');
    h.focus('ws-erp');
    await sleep(500);
    await settle();
  });

  await step('個人偏好持久化與重新開啟後恢復（含 Worker 重新啟動）', async () => {
    // 設定一組條件：手動 2 個專案、Bug、已結案、全部人員、標題升冪、詳細模式
    await page.click('#pk-project');
    await clickRow('全部專案');
    await page.click('#pk-project');
    await clickRow('資料平台');
    await clickRow('基礎設施維運');
    await closePop();
    await page.click('#pk-type');
    await page.eval(`[...document.querySelectorAll('#pk-pop .pk-act')].find((b) => b.textContent === '清除').click();`);
    await clickRow('Bug');
    await closePop();
    await page.click('#pk-state');
    await clickRow('已結案');
    await closePop();
    await page.click('#pk-assignee');
    await clickRow('全部人員');
    await page.click('#btn-sort');
    await clickRow('工項標題');
    await page.click('[data-view="detailed"]');
    await settle();
    await sleep(500); // 偏好寫入 debounce
    const snapshot = await page.eval(`return ['#pk-project', '#pk-type', '#pk-state', '#pk-assignee'].map((s) => document.querySelector(s + ' .pk-label').textContent).concat(document.querySelector('#sort-label').textContent, document.querySelector('#sort-dir-icon').getAttribute('href'));`);
    // 停用自動關聯，才能驗證「上次使用的專案」被恢復
    await page.click('#btn-settings');
    await page.eval(`const c = document.querySelector('#cfg-autolink'); c.checked = false; c.dispatchEvent(new Event('change'));`);
    await page.click('#btn-close-settings');
    await sleep(500);
    // 模擬關閉外掛：重新啟動 Worker（只保留外掛儲存區）並清掉面板的 localStorage
    await page.eval(`localStorage.clear();`);
    await h.restartWorker();
    await openPanel();
    const restored = await page.eval(`return ['#pk-project', '#pk-type', '#pk-state', '#pk-assignee'].map((s) => document.querySelector(s + ' .pk-label').textContent).concat(document.querySelector('#sort-label').textContent, document.querySelector('#sort-dir-icon').getAttribute('href'));`);
    assert.deepEqual(restored, snapshot);
    assert.equal(await page.eval(`return document.querySelector('[data-view="detailed"]').getAttribute('aria-pressed');`), 'true', '顯示模式恢復');
    assert.match(lastWiql().query, /ORDER BY \[System\.Title\] ASC/);
    const prefs = JSON.parse(fs.readFileSync(storageFile, 'utf8'))['panelPrefs.v2'];
    assert.deepEqual(prefs.favorites, ['Billing']);
    assert.ok(Array.isArray(prefs.recentProjects) && prefs.recentProjects.includes('Infra'));
    assert.equal(prefs.autoLink, false);
    assert.ok(!JSON.stringify(prefs).includes('mock-pat'), '偏好不含認證資訊');
    // 啟用自動關聯後重新開啟：目前 Orca 專案有關聯 → 優先使用
    await page.click('#btn-settings');
    await page.eval(`const c = document.querySelector('#cfg-autolink'); c.checked = true; c.dispatchEvent(new Event('change'));`);
    await sleep(600);
    await h.restartWorker();
    await openPanel();
    assert.match(await text('#pk-project .pk-label'), /Orca：erp-core/, '自動關聯優先於上次使用的專案');
    assert.equal(await text('#pk-type .pk-label'), 'Bug', '其他條件仍恢復');
  });

  await step('第一階段回歸：分組展開收合、配色、精簡／詳細、詳情頁與返回保留條件', async () => {
    await page.click('#pk-project');
    await clickRow('全部專案');
    await page.click('#pk-state');
    await clickRow('全部狀態');
    await closePop();
    await settle();
    const groups = await page.eval(`return [...document.querySelectorAll('.group')].map((g) => [g.dataset.key, [...g.classList].find((c) => c.startsWith('pc-'))]);`);
    assert.ok(groups.length >= 3, `分組數 ${groups.length}：${await text('#pk-project')} / ${await text('#pk-type')} / ${await text('#pk-state')} / ${await text('#pk-assignee')} / ${await text('#list-count')}`);
    // 收藏的專案群組置頂
    assert.equal(groups[0][0], 'Billing');
    await page.click('#btn-collapse-all');
    assert.equal(await page.eval(`return document.querySelectorAll('.wi').length;`), 0);
    await page.click('#btn-expand-all');
    assert.ok(await page.eval(`return document.querySelectorAll('.wi').length > 0;`));
    await page.click('[data-view="compact"]');
    await page.click('.wi');
    await page.waitFor(`!document.querySelector('#view-detail').classList.contains('hidden')`);
    await page.click('#btn-close-detail');
    assert.equal(await text('#pk-state .pk-label'), '全部狀態', '返回清單保留條件');
    const groups2 = await page.eval(`return [...document.querySelectorAll('.group')].map((g) => [g.dataset.key, [...g.classList].find((c) => c.startsWith('pc-'))]);`);
    assert.deepEqual(groups2, groups, '配色不變');
  });

  await step('清除篩選：恢復預設條件（排序保留）', async () => {
    assert.ok(!(await page.eval(`return document.querySelector('#btn-clear-filters').classList.contains('hidden');`)));
    await page.click('#btn-clear-filters');
    await settle();
    assert.match(await text('#pk-project .pk-label'), /Orca：erp-core/, '自動關聯中：預設範圍是目前 Orca 專案');
    assert.equal(await text('#pk-type .pk-label'), 'Task、Bug');
    assert.equal(await text('#pk-state .pk-label'), '未結案');
    assert.equal(await text('#pk-assignee .pk-label'), '指派給我');
    assert.equal(await text('#sort-label'), '工項標題', '排序不是篩選條件，保留');
  });

  await step('窄側邊欄（280px）：無水平捲軸、選單不超出可視範圍；淺色主題', async () => {
    await openPanel({ width: 280, height: 700 });
    await noHScroll('280px 清單');
    await page.click('#pk-assignee');
    await popInViewport();
    await closePop();
    await page.click('#btn-sort');
    await popInViewport();
    await shot('13-narrow-280-sort');
    await closePop();
    await page.click('#pk-project');
    await popInViewport();
    await noHScroll('280px 選單開啟');
    await closePop();
    // 搜尋欄位於底部附近時，選單往上展開
    await openPanel({ width: 360, height: 760, theme: 'light' });
    await shot('14-light-main');
    await page.click('#pk-project');
    await shot('15-light-project-picker');
    await popInViewport();
    await closePop();
    await page.click('#btn-settings');
    await page.waitFor(`document.querySelectorAll('#links-list .link-row').length === 3`);
    await page.eval(`document.querySelector('#links-section').scrollIntoView();`);
    await noHScroll('設定頁');
    await shot('16-light-orca-links');
  });

  await step('頁面沒有 JavaScript 錯誤', async () => {
    assert.deepEqual(page.errors, []);
  });
} finally {
  try { page?.close(); } catch { /* ignore */ }
  await browser?.close();
  await h?.close();
}

const failed = results.filter((r) => !r.ok);
fs.writeFileSync(path.join(OUT, 'e2e-results.json'), JSON.stringify({ environment: 'Mock Orca Host + 模擬 TFS（自動化，非實際環境）', results }, null, 2));
console.log(`\n${results.length - failed.length}/${results.length} 通過；截圖：${OUT}`);
process.exitCode = failed.length ? 1 : 0;

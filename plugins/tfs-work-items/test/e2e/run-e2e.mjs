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
let trace = ''; // 最後一個動作，逾時時用來定位

async function step(name, fn) {
  const t = Date.now();
  try {
    let timer;
    await Promise.race([fn(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`步驟逾時（90 秒）：${trace}`)), 90000); })]);
    clearTimeout(timer);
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
const shot = (name) => { trace = `截圖 ${name}`; return page.screenshot(path.join(OUT, `${name}.png`)); };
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
    // 類型不再寫死 Task、Bug：預設查全部類型
    const expected = h.tfs.items.filter((i) => i.project === 'WebShop' && i.state !== '已關閉' && i.assignedTo?.uniqueName === 'CORP\\me');
    assert.ok(!/'Task', 'Bug'/.test(lastWiql().query), 'WIQL 不寫死 Task、Bug');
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
    // 先擴大範圍：全部專案、全部人員、全部狀態、全部類型
    await page.click('#pk-project');
    await clickRow('全部專案');
    await page.click('#pk-type');
    await page.eval(`[...document.querySelectorAll('#pk-pop .pk-act')].find((b) => b.textContent === '清除').click();`);
    await closePop();
    await page.click('#pk-state');
    await clickRow('全部狀態');
    await closePop();
    await settle();
    const all = h.tfs.items.slice(); // 類型不限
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
    assert.match(note, /共 150 筆符合條件.*依「最後更新.」的前 50 筆/);
    // 第三階段：分別顯示已載入與總數
    assert.equal(await text('#list-count'), '已載入 50／150 筆');
    assert.match(await text('#list-scope'), /共 150 筆符合，依最後更新./);
    h.settings.maxLoadedItems = 1000;
    await page.click('#btn-refresh');
    await settle();
  });

  await step('動態工項類型：依 TFS 回傳列出各專案類型（跨專案去重），自訂類型的圖示與顏色、詳情頁都正確', async () => {
    await page.click('#pk-type');
    await page.waitFor(`document.querySelectorAll('#pk-pop .pk-row').length >= 10`, { label: '類型選項' });
    const names = (await popRows()).map((r) => r.text);
    for (const n of ['Epic', 'Feature', 'User Story', 'Product Backlog Item', '需求', 'Task', 'Bug', 'Issue', 'Impediment', 'Test Case', '維運工單']) {
      assert.ok(names.includes(n), `類型選單要有 ${n}`);
    }
    assert.equal(names.length, new Set(names).size, '類型名稱不重複');
    const taskSub = await page.eval(`return [...document.querySelectorAll('#pk-pop .pk-row')].find((x) => x.querySelector('.pk-main').textContent === 'Task').querySelector('.pk-sub').textContent;`);
    assert.equal(taskSub, '6 個專案');
    await popInViewport();
    await shot('17-type-dynamic');
    for (const n of ['Epic', 'User Story', 'Test Case', '維運工單']) await clickRow(n);
    await closePop();
    await settle();
    const want = ['Epic', 'User Story', 'Test Case', '維運工單'];
    const expected = h.tfs.items.filter((i) => want.includes(i.type)).map((i) => i.id).sort((a, b) => a - b);
    assert.deepEqual((await listIds()).sort((a, b) => a - b), expected);
    assert.match(lastWiql().query, /\[System\.WorkItemType\] IN \('Epic', 'User Story', 'Test Case', '維運工單'\)/);
    const icons = await page.eval(`return Object.fromEntries([...document.querySelectorAll('.wi .wi-type')].map((e) => [e.title, [e.className, e.style.getPropertyValue('--type-c')]]));`);
    assert.match(icons.Epic[0], /is-epic/);
    assert.match(icons['User Story'][0], /is-story/);
    assert.match(icons['Test Case'][0], /is-test/);
    assert.match(icons['維運工單'][0], /is-custom/);
    assert.equal(icons['維運工單'][1], '#339933', '自訂類型使用 TFS 回傳的顏色');
    await page.click('[data-view="detailed"]');
    await shot('18-type-list');
    await page.click('[data-view="compact"]');
    // 各種類型的詳情頁都能正常開啟
    for (const t of ['Test Case', '維運工單']) {
      await page.eval(`[...document.querySelectorAll('.wi')].find((e) => e.querySelector('.wi-type').title === ${JSON.stringify(t)}).click();`);
      await page.waitFor(`!document.querySelector('#view-detail').classList.contains('hidden')`);
      assert.match(await text('#detail-badges'), new RegExp(t));
      assert.ok((await text('#detail-title')).length > 0);
      await page.click('#btn-close-detail');
    }
    await page.click('#pk-type');
    await page.eval(`[...document.querySelectorAll('#pk-pop .pk-act')].find((b) => b.textContent === '清除').click();`);
    await closePop();
    await settle();
    assert.equal(await text('#pk-type .pk-label'), '全部類型');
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

  await step('人員搜尋：依姓名、Email 搜尋 TFS 人員，同名以帳號區分，指派對象多人選取', async () => {
    await page.click('#pk-assignee');
    await clickRow('全部人員');
    await clickRow('未指派');
    const typeIn = (v) => page.eval(`const i = document.querySelector('#pk-pop .pk-search input'); i.value = ${JSON.stringify(v)}; i.dispatchEvent(new InputEvent('input', { bubbles: true }));`);
    await typeIn('王小');
    await page.waitFor(`[...document.querySelectorAll('#pk-pop .pk-sub')].some((e) => e.textContent.includes('ming.wang@corp.example'))`, { label: '人員搜尋結果' });
    const found = await page.eval(`return [...document.querySelectorAll('#pk-pop .pk-row')].filter((r) => r.querySelector('.pk-main').textContent === '王小明').map((r) => r.querySelector('.pk-sub').textContent);`);
    assert.deepEqual(found, ['CORP\\ming · ming@corp.example', 'CORP\\ming2 · ming.wang@corp.example'], '同名人員以帳號與 Email 區分');
    await page.eval(`[...document.querySelectorAll('#pk-pop .pk-row')].find((r) => (r.querySelector('.pk-sub')?.textContent || '').startsWith('CORP\\\\ming2')).click();`);
    await popInViewport();
    await shot('19-people-search');
    await typeIn('mei.chen');
    await page.waitFor(`[...document.querySelectorAll('#pk-pop .pk-main')].some((e) => e.textContent === '陳美華')`, { label: '以 Email 搜尋' });
    await clickRow('陳美華');
    assert.match(await text('#pk-pop .pk-count'), /已選 3 項（其中人員 2 位）/);
    await typeIn('');
    const sections = await page.eval(`return [...document.querySelectorAll('#pk-pop .pk-sec')].map((s) => s.textContent);`);
    assert.ok(sections.includes('已選取（2 位）'), `已選取區：${sections}`);
    await closePop();
    await settle();
    assert.match(lastWiql().query, /\(\[System\.AssignedTo\] = '' OR \[System\.AssignedTo\] IN \('王小明 <CORP\\ming2>', '陳美華 <CORP\\mei>'\)\)/);
    const types = await page.eval(`return document.querySelector('#pk-type .pk-label').textContent;`);
    const ids = (await listIds()).sort((a, b) => a - b);
    const expected = h.tfs.items
      .filter((i) => (types === '全部類型' || i.type === types) && (!i.assignedTo || ['CORP\\ming2', 'CORP\\mei'].includes(i.assignedTo.uniqueName)))
      .map((i) => i.id).sort((a, b) => a - b);
    assert.deepEqual(ids, expected);
    assert.ok(!(await listIds()).some((id) => h.tfs.items.find((i) => i.id === id).assignedTo?.uniqueName === 'CORP\\ming'), '另一位同名的王小明不會混入');
    assert.equal(await text('#pk-assignee .pk-label'), '未指派 等 3 項');
    await sleep(400);
    const recent = h.state.storage.get('panelPrefs.v2').recentPeople.map((p) => p.account);
    assert.deepEqual(recent.slice(0, 2), ['CORP\\mei', 'CORP\\ming2'], '最近選過的人員已保存');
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

  await step('v1.8.0 修正：較舊的 Orca 專案讀取晚到時，不蓋掉切換後的 Orca 專案', async () => {
    // 範圍為「目前 Orca 專案」（erp-core）。設定頁重新偵測（force）讀到 erp-core 但回應很慢；
    // 期間切換到 shop-web（用快取，很快）。舊的回應晚到時不可把目前 Orca 專案改回 erp-core。
    await page.click('#btn-settings');
    await page.waitFor(`!document.querySelector('#view-settings').classList.contains('hidden')`);
    await sleep(300);
    h.setHostDelay('project.list', 1500);
    await page.click('#btn-links-refresh');
    await sleep(100);
    h.focus('ws-shop');
    await sleep(2500);
    h.setHostDelay('project.list', 0);
    // 設定頁的「目前 Orca 專案」是面板記住的結果（還原修正時晚到的 erp-core 會蓋掉 shop-web）
    assert.match(await text('#links-current'), /目前 Orca 專案：shop-web/);
    await page.click('#btn-close-settings');
    await settle();
    // 重新選「目前 Orca 專案」：使用面板記住的結果，不重新讀取
    await page.click('#pk-project');
    await clickRow('目前 Orca 專案');
    await settle();
    assert.match(await text('#pk-project .pk-label'), /Orca：shop-web/);
    h.focus('ws-erp');
    await sleep(500);
    await settle();
    assert.match(await text('#pk-project .pk-label'), /Orca：erp-core/);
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
    // 第三階段：收藏只影響專案選單，清單的專案順序預設依顯示名稱（自訂順序另外測試）
    const labels = await page.eval(`return [...document.querySelectorAll('.group .g-label')].map((e) => e.textContent);`);
    assert.deepEqual(labels, labels.slice().sort((a, b) => a.localeCompare(b, 'zh-Hant')));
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

  await step('進階篩選：預設收合；建立者、優先權、Iteration、Area、標籤、建立與更新時間可組合，由伺服器端篩選', async () => {
    assert.ok(await page.eval(`return document.querySelector('#adv-grid').classList.contains('hidden');`), '預設收合');
    assert.ok(await page.eval(`return document.querySelector('#adv-count').classList.contains('hidden');`));
    await page.click('#pk-type');
    await page.eval(`[...document.querySelectorAll('#pk-pop .pk-act')].find((b) => b.textContent === '清除').click();`);
    await closePop();
    await page.click('#btn-adv');
    assert.equal(await page.eval(`return document.querySelector('#btn-adv').getAttribute('aria-expanded');`), 'true');
    const typeIn = (v) => page.eval(`const i = document.querySelector('#pk-pop .pk-search input'); i.value = ${JSON.stringify(v)}; i.dispatchEvent(new InputEvent('input', { bubbles: true }));`);
    // 建立者：我建立的 ＋ 搜尋帳號 yating
    await page.click('#pk-creator');
    await clickRow('我建立的');
    await typeIn('yating');
    await page.waitFor(`[...document.querySelectorAll('#pk-pop .pk-main')].some((e) => e.textContent === 'Lin Ya-Ting')`, { label: '以帳號搜尋' });
    await clickRow('Lin Ya-Ting');
    await closePop();
    // 優先權 1、2
    await page.click('#pk-priority');
    await clickRow('1（最高）');
    await clickRow('2');
    await closePop();
    // Iteration：三個專案的 Release 1
    await page.click('#pk-iteration');
    await page.waitFor(`[...document.querySelectorAll('#pk-pop .pk-main')].some((e) => e.textContent === 'Release 1')`, { label: 'Iteration 路徑' });
    const clickIn = (sec, label) => page.eval(`
      let cur = null; let hit = null;
      for (const n of document.querySelectorAll('#pk-pop .pk-list > *')) {
        if (n.classList.contains('pk-sec')) cur = n.textContent;
        else if (cur === ${JSON.stringify(sec)} && n.classList.contains('pk-row') && n.querySelector('.pk-main').textContent === ${JSON.stringify(label)}) { hit = n; break; }
      }
      if (!hit) throw new Error('找不到 ' + ${JSON.stringify(sec + ' / ' + label)});
      hit.click();`);
    for (const sec of ['電商前台網站', '行動 App', '帳務與發票']) await clickIn(sec, 'Release 1');
    assert.match(await text('#pk-pop .pk-count'), /已選 3 個路徑/);
    await popInViewport();
    await shot('20-iteration-picker');
    await closePop();
    // Area：選單列出各專案的 Area 路徑（此步驟不加入條件）
    await page.click('#pk-area');
    await page.waitFor(`[...document.querySelectorAll('#pk-pop .pk-main')].some((e) => e.textContent === '前端')`, { label: 'Area 路徑' });
    await closePop();
    // 標籤：緊急、UI（符合任一）
    await page.click('#pk-tags');
    await page.waitFor(`[...document.querySelectorAll('#pk-pop .pk-main')].some((e) => e.textContent === '緊急')`, { label: '標籤選項' });
    await clickRow('緊急');
    await clickRow('UI');
    await closePop();
    // 建立時間：自訂區間；最後更新：近 7 天
    await page.click('#pk-created');
    await clickRow('自訂區間');
    await page.eval(`const [a, b] = document.querySelectorAll('#pk-pop .pk-dates input'); a.value = '2026-10-01'; a.dispatchEvent(new Event('change', { bubbles: true })); b.value = '2026-11-30'; b.dispatchEvent(new Event('change', { bubbles: true }));`);
    assert.match(await page.eval(`return [...document.querySelectorAll('#pk-pop .pk-sub')].map((e) => e.textContent).join('|');`), /2026\/10\/01–2026\/11\/30/);
    await closePop();
    await page.click('#pk-changed');
    await clickRow('近 7 天');
    await settle();
    await shot('21-advanced-open');
    const q = lastWiql().query;
    assert.match(q, /\(\[System\.CreatedBy\] = @Me OR \[System\.CreatedBy\] = 'Lin Ya-Ting <CORP\\yating>'\)/);
    assert.match(q, /\[Microsoft\.VSTS\.Common\.Priority\] IN \(1, 2\)/);
    assert.match(q, /\[System\.IterationPath\] UNDER 'WebShop\\Release 1'/);
    assert.match(q, /\(\[System\.Tags\] CONTAINS '緊急' OR \[System\.Tags\] CONTAINS 'UI'\)/);
    assert.match(q, /\[System\.CreatedDate\] >= '2026-10-01' AND \[System\.CreatedDate\] < '2026-12-01'/);
    assert.match(q, /\[System\.ChangedDate\] >= @Today - 7/);
    const tags = (i) => String(i.tags || '').split(';').map((t) => t.trim());
    const expected = h.tfs.items.filter((i) => ['CORP\\me', 'CORP\\yating'].includes(i.createdBy.uniqueName) && [1, 2].includes(i.priority)
      && ['WebShop', 'Mobile', 'Billing'].some((p) => i.iteration.startsWith(`${p}\\Release 1\\`)) && (tags(i).includes('緊急') || tags(i).includes('UI'))
      && i.created >= '2026-10-01' && i.created < '2026-12-01'
      && Date.parse(i.changed) >= Date.parse('2026-12-03T00:00:00Z')).map((i) => i.id).sort((a, b) => a - b);
    assert.ok(expected.length > 0, '測試資料要有符合的工項');
    assert.deepEqual((await listIds()).sort((a, b) => a - b), expected);
    // 收合後仍顯示生效的條件數
    await page.click('#btn-adv');
    assert.ok(await page.eval(`return document.querySelector('#adv-grid').classList.contains('hidden');`));
    assert.equal(await text('#adv-count'), '6');
    await sleep(200); // 等箭頭動畫結束再截圖
    assert.match(await text('#list-scope'), /9 項篩選/, '進階條件逐項計入篩選數');
    assert.match(await text('#adv-summary'), /建立者：我建立的、Lin Ya-Ting；優先權 1、2；Iteration：Release 1 等 3 個；標籤：緊急、UI（任一）；建立：2026\/10\/01–2026\/11\/30；更新：近 7 天/);
    await shot('22-advanced-collapsed');
    // 詳情頁顯示建立者與標籤
    await page.click('.wi');
    await page.waitFor(`!document.querySelector('#view-detail').classList.contains('hidden')`);
    assert.match(await text('#detail-info'), /建立者/);
    assert.ok(await page.eval(`return document.querySelectorAll('#detail-info .tag-chip').length > 0;`), '顯示標籤');
    await shot('25-detail-tags');
    await page.click('#btn-close-detail');
    // 重新開啟（Worker 重新啟動、清掉 localStorage）：進階條件與收合狀態都恢復
    await sleep(500);
    await page.eval(`localStorage.clear();`);
    await h.restartWorker();
    await openPanel();
    assert.equal(await text('#adv-count'), '6', '進階條件保存');
    assert.ok(await page.eval(`return document.querySelector('#adv-grid').classList.contains('hidden');`), '收合狀態保存');
    const q2 = lastWiql().query;
    for (const re of [/CreatedBy\] = 'Lin Ya-Ting <CORP\\yating>'/, /Priority\] IN \(1, 2\)/, /UNDER 'Billing\\Release 1'/, /CONTAINS 'UI'/, /CreatedDate\] < '2026-12-01'/, /ChangedDate\] >= @Today - 7/]) {
      assert.match(q2, re);
    }
  });

  await step('清除篩選：恢復預設條件（排序保留）', async () => {
    assert.ok(!(await page.eval(`return document.querySelector('#btn-clear-filters').classList.contains('hidden');`)));
    await page.click('#btn-clear-filters');
    await settle();
    assert.match(await text('#pk-project .pk-label'), /Orca：erp-core/, '自動關聯中：預設範圍是目前 Orca 專案');
    assert.equal(await text('#pk-type .pk-label'), '全部類型');
    assert.ok(await page.eval(`return document.querySelector('#adv-count').classList.contains('hidden');`), '進階條件也一併清除');
    assert.ok(!/Priority|IterationPath|Tags|CreatedBy|CreatedDate\] >=/.test(lastWiql().query));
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
    // 進階篩選展開後仍不出現水平捲軸；人員選單不超出畫面
    await page.click('#btn-adv');
    await noHScroll('280px 進階篩選');
    await page.click('#pk-creator');
    await popInViewport();
    await sleep(200);
    await shot('23-narrow-280-advanced');
    await closePop();
    await page.click('#btn-adv');
    // 搜尋欄位於底部附近時，選單往上展開
    await openPanel({ width: 360, height: 760, theme: 'light' });
    await shot('14-light-main');
    await page.click('#pk-project');
    await shot('15-light-project-picker');
    await popInViewport();
    await closePop();
    await page.click('#btn-adv');
    await page.click('#pk-priority');
    await clickRow('1（最高）');
    await closePop();
    await settle();
    await shot('24-light-advanced');
    await page.click('#pk-priority');
    await page.eval(`[...document.querySelectorAll('#pk-pop .pk-act')].find((b) => b.textContent === '清除').click();`);
    await closePop();
    await page.click('#btn-adv');
    await settle();
    await page.click('#btn-settings');
    await page.waitFor(`document.querySelectorAll('#links-list .link-row').length === 3`);
    await page.eval(`document.querySelector('#links-section').scrollIntoView();`);
    await noHScroll('設定頁');
    await shot('16-light-orca-links');
  });

  await step('專案自訂別名：設定、搜尋、分組與詳情套用、匯入預覽與匯出、還原；查詢仍用原始專案名稱', async () => {
    await openPanel();
    const store = () => JSON.parse(fs.readFileSync(storageFile, 'utf8'));
    const colorsBefore = store()['panelPrefs.v2'].projectColors;
    const favBefore = store()['panelPrefs.v2'].favorites;
    const setAlias = (name, value) => page.eval(`const r = [...document.querySelectorAll('#alias-list .alias-row')].find((x) => x.querySelector('.ar-code').textContent === ${JSON.stringify(name)}); const i = r.querySelector('.ar-input'); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new InputEvent('input', { bubbles: true }));`);
    const aliasRows = () => page.eval(`return [...document.querySelectorAll('#alias-list .alias-row')].map((r) => [r.querySelector('.ar-code').textContent, r.querySelector('.ar-input').value]);`);
    const aliasSearch = (q) => page.eval(`const i = document.querySelector('#alias-search'); i.value = ${JSON.stringify(q)}; i.dispatchEvent(new InputEvent('input', { bubbles: true }));`);
    const banner = () => text('#banner');

    // 1. 從專案選單進入「名稱管理」
    await page.click('#pk-project');
    await page.eval(`[...document.querySelectorAll('#pk-pop .pk-act')].find((b) => b.textContent === '名稱管理').click();`);
    await page.waitFor(`!document.querySelector('#view-settings').classList.contains('hidden') && document.querySelectorAll('#alias-list .alias-row').length === 6`, { label: '名稱管理' });
    assert.match(await text('#alias-summary'), /0／6 個專案已自訂名稱/);

    // 2. 批次設定兩個專案，儲存一次
    await setAlias('Infra', '雲端維運平台');
    await setAlias('DataHub', '數據中台');
    assert.match(await text('#alias-dirty'), /2 個專案的名稱尚未儲存/);
    await page.click('#btn-alias-save');
    await page.waitFor(`/已更新 2 個專案的名稱/.test(document.querySelector('#banner').textContent)`, { label: '儲存別名' });
    const saved = store()['projectAliases.v1'].entries;
    assert.deepEqual(saved.map((e) => [e.projectId, e.alias]).sort(), [['id-datahub', '數據中台'], ['id-infra', '雲端維運平台']]);
    assert.ok(saved.every((e) => e.collectionId === '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0'), '以 Collection ID 為鍵');
    await page.eval(`document.querySelector('#alias-section').scrollIntoView();`);
    await sleep(100);
    await shot('26-alias-settings');
    // 搜尋：別名、原始名稱、描述都找得到；篩選已命名
    await aliasSearch('雲端');
    assert.deepEqual((await aliasRows()).map((r) => r[0]), ['Infra']);
    await aliasSearch('infra');
    assert.deepEqual((await aliasRows()).map((r) => r[0]), ['Infra']);
    await aliasSearch('');
    await page.click('#alias-filter [data-filter="set"]');
    assert.deepEqual((await aliasRows()).map((r) => r[0]).sort(), ['DataHub', 'Infra']);
    await page.click('#alias-filter [data-filter="all"]');
    await page.click('#btn-close-settings');

    // 3. 專案選單：依別名搜尋，主要文字是別名、原始名稱是次要文字；查詢用原始名稱
    await page.click('#pk-project');
    await page.eval(`const i = document.querySelector('#pk-pop .pk-search input'); i.value = '雲端'; i.dispatchEvent(new InputEvent('input', { bubbles: true }));`);
    const row = await page.eval(`const r = [...document.querySelectorAll('#pk-pop .pk-row')][0]; return [r.querySelector('.pk-main').textContent, r.querySelector('.pk-sub').textContent];`);
    assert.deepEqual(row, ['雲端維運平台', 'Infra']);
    await page.eval(`const i = document.querySelector('#pk-pop .pk-search input'); i.value = 'Infra'; i.dispatchEvent(new InputEvent('input', { bubbles: true }));`);
    assert.deepEqual((await popRows()).map((r) => r.text), ['雲端維運平台'], '原始名稱也搜尋得到');
    await page.eval(`const i = document.querySelector('#pk-pop .pk-search input'); i.value = ''; i.dispatchEvent(new InputEvent('input', { bubbles: true }));`);
    await clickRow('全部專案');
    await page.click('#pk-project');
    await sleep(150);
    await shot('27-alias-project-picker');
    await clickRow('雲端維運平台');
    await clickRow('數據中台');
    await closePop();
    await page.click('#pk-assignee');
    await clickRow('全部人員');
    await page.click('#pk-state');
    await clickRow('全部狀態');
    await closePop();
    await settle();
    assert.match(lastWiql().query, /\[System\.TeamProject\] IN \('Infra', 'DataHub'\)/);

    // 4. 工項分組與詳情
    const groups = await page.eval(`return [...document.querySelectorAll('.group')].map((g) => [g.dataset.key, g.querySelector('.g-label').textContent, g.querySelector('.g-code')?.textContent || '']);`);
    assert.deepEqual(groups.map((g) => g[1]).sort(), ['數據中台', '雲端維運平台']);
    assert.ok(groups.every((g) => g[2] === g[0]), '原始名稱為次要文字');
    await shot('28-alias-groups');
    // 第一個分組的第一筆工項
    const firstGroup = groups[0];
    await page.eval(`document.querySelector('.wi').click();`);
    await page.waitFor(`!document.querySelector('#view-detail').classList.contains('hidden')`);
    assert.equal(await text('#detail-project .plabel'), firstGroup[1]);
    assert.equal(await text('#detail-project .pcode'), firstGroup[0]);
    await page.click('#btn-close-detail');

    // 5. 匯入：預覽、重複項目預設保留、取消勾選
    await page.click('#btn-settings');
    await page.waitFor(`!document.querySelector('#view-settings').classList.contains('hidden') && document.querySelectorAll('#alias-list .alias-row').length === 6`, { label: '設定頁' });
    await page.click('#btn-alias-import');
    await page.eval(`const t = document.querySelector('#alias-io-panel textarea'); t.value = JSON.stringify({ Billing: '帳務中心', Infra: '維運平台', Mobile: '行動應用', Nope: '不存在' });`);
    await page.eval(`[...document.querySelectorAll('#alias-io-panel button')].find((b) => b.textContent === '預覽').click();`);
    await page.waitFor(`document.querySelectorAll('#alias-io-panel .aio-item').length === 4`, { label: '匯入預覽' });
    const pv = await page.eval(`return [...document.querySelectorAll('#alias-io-panel .aio-item')].map((r) => [r.querySelector('.ar-code').textContent, r.querySelector('.aio-badge').textContent, r.querySelector('input').checked]);`);
    assert.deepEqual(pv, [['Billing', '新增', true], ['Infra', '已有名稱', false], ['Mobile', '新增', true], ['Nope', '找不到專案', false]]);
    await page.eval(`document.querySelector('#alias-section').scrollIntoView();`);
    await sleep(100);
    await shot('29-alias-import-preview');
    // 取消勾選 Mobile
    await page.eval(`const r = [...document.querySelectorAll('#alias-io-panel .aio-item')].find((x) => x.querySelector('.ar-code').textContent === 'Mobile'); r.querySelector('input').click();`);
    await page.eval(`[...document.querySelectorAll('#alias-io-panel button')].find((b) => /^匯入 \\d+ 筆$/.test(b.textContent)).click();`);
    await page.waitFor(`/匯入完成/.test(document.querySelector('#banner').textContent)`, { label: '匯入完成' });
    assert.match(await banner(), /新增 1 筆、取代 0 筆、略過 3 筆/);
    const after = Object.fromEntries(await aliasRows());
    assert.equal(after.Billing, '帳務中心');
    assert.equal(after.Infra, '雲端維運平台', '已有名稱不會被覆蓋');
    assert.equal(after.Mobile, '', '取消勾選的項目不匯入');

    // 6. 匯出
    await page.click('#btn-alias-export');
    await page.waitFor(`document.querySelector('#alias-io-panel textarea')?.readOnly`, { label: '匯出' });
    const exported = JSON.parse(await page.eval(`return document.querySelector('#alias-io-panel textarea').value;`));
    assert.equal(exported.format, 'orca-tfs-project-aliases');
    assert.equal(exported.collection.id, '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0');
    assert.deepEqual(exported.aliases.map((a) => [a.projectName, a.alias]), [['Billing', '帳務中心'], ['DataHub', '數據中台'], ['Infra', '雲端維運平台']]);

    // 窄側邊欄：名稱管理不出現水平捲軸
    await page.setViewport(280, 700);
    await page.eval(`document.querySelector('#alias-section').scrollIntoView();`);
    await sleep(150);
    await noHScroll('280px 名稱管理');
    await shot('30-alias-narrow-280');
    await page.setViewport(400, 800);
    // 7. Orca 關聯設定也顯示別名（關聯本身仍存原始名稱）
    await page.waitFor(`document.querySelectorAll('#links-list .link-row').length === 3`);
    const chips = await page.eval(`const r = [...document.querySelectorAll('.link-row')].find((x) => x.querySelector('.lr-name').textContent === 'erp-core'); return [...r.querySelectorAll('.lr-chip')].map((c) => c.textContent);`);
    assert.ok(chips.includes('帳務中心'), `關聯顯示別名：${chips}`);

    // 8. 還原原始名稱
    await page.eval(`const r = [...document.querySelectorAll('#alias-list .alias-row')].find((x) => x.querySelector('.ar-code').textContent === 'DataHub'); r.querySelector('.ar-reset').click();`);
    await page.click('#btn-alias-save');
    await page.waitFor(`/已更新 1 個專案的名稱/.test(document.querySelector('#banner').textContent)`);
    await page.click('#btn-close-settings');
    await settle();
    assert.deepEqual((await page.eval(`return [...document.querySelectorAll('.group .g-label')].map((e) => e.textContent);`)).sort(), ['資料平台', '雲端維運平台'], '還原後顯示描述');

    // 9. 重新啟動後仍有效；配色、收藏、篩選與關聯不受影響；別名從未送到 TFS
    await sleep(500);
    await h.restartWorker();
    await openPanel();
    // 自動關聯開啟中：範圍為目前 Orca 專案 erp-core（ERP＋Billing），Billing 顯示別名
    assert.match(await text('#pk-project .pk-label'), /Orca：erp-core/);
    const labels = await page.eval(`return [...document.querySelectorAll('.group .g-label')].map((e) => e.textContent);`);
    assert.ok(labels.includes('帳務中心'), `重新啟動後別名仍有效：${labels}`);
    assert.match(lastWiql().query, /\[System\.TeamProject\] IN \('ERP', 'Billing'\)/);
    const prefs = store()['panelPrefs.v2'];
    assert.deepEqual(prefs.projectColors, { ...colorsBefore, ...prefs.projectColors }, '配色不變');
    for (const [k, v] of Object.entries(colorsBefore)) assert.equal(prefs.projectColors[k], v, `專案 ${k} 配色不變`);
    assert.deepEqual(prefs.favorites, favBefore, '收藏不變');
    assert.ok(JSON.stringify(store()['orcaProjectLinks.v1'] || {}).includes('Billing'), '關聯仍存原始名稱');
    const leaked = h.tfs.log.filter((r) => /雲端維運平台|數據中台|帳務中心/.test(decodeURIComponent(r.path) + (r.body || '')));
    assert.deepEqual(leaked, [], '別名不得送到 TFS API');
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

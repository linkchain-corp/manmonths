// 第三階段 E2E（開發用）：快取（SWR）、持久化與隔離、大量清單、專案自訂順序。
// 真實 Worker ＋ 模擬 TFS ＋ Mock Orca Host ＋ 無頭 Chrome。
// 執行：node plugins/tfs-work-items/test/e2e/run-e2e-phase3.mjs <截圖輸出資料夾>
// 這是模擬環境的自動化驗證，不等於在實際 Orca／TFS 環境中驗證。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHarness, PROJECT_DESC } from './harness.mjs';
import { launchBrowser, sleep } from './cdp.mjs';
import { ME, PEOPLE } from '../mock-tfs.mjs';

const OUT = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'tfs-wi-e2e3-shots'));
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
    try { await page?.screenshot(path.join(OUT, `FAIL-p3-${results.length}.png`)); } catch { /* ignore */ }
  } finally {
    // 每個步驟結束都還原模擬環境，避免失敗的步驟影響後續步驟
    if (h) h.state.delay = null;
    control.offline = false;
    control.authFail = false;
  }
}

const text = (sel) => page.eval(`return (document.querySelector(${JSON.stringify(sel)})?.textContent || '').trim();`);
const listIds = () => page.eval(`return [...document.querySelectorAll('.wi')].map((e) => Number(e.dataset.id));`);
const groupKeys = () => page.eval(`return [...document.querySelectorAll('.grp')].map((g) => g.dataset.key);`);
const sync = () => page.eval(`return document.querySelector('#view-list').dataset.sync || '';`);
const shot = (name) => { trace = `截圖 ${name}`; return page.screenshot(path.join(OUT, `${name}.png`)); };
const settle = async () => {
  await sleep(450);
  await page.waitFor(`!document.querySelector('#btn-refresh').classList.contains('is-loading')`, { label: '查詢完成', timeout: 30000 });
  await sleep(80);
};
const rpc = (name, input) => page.eval(`return window.orca.plugin.request(${JSON.stringify(name)}, ${JSON.stringify(input || {})});`);
const clickRow = (label) => page.eval(`const r = [...document.querySelectorAll('#pk-pop .pk-row')].find((x) => x.querySelector('.pk-main').textContent === ${JSON.stringify(label)} || x.querySelector('.pk-sub')?.textContent === ${JSON.stringify(label)}); if (!r) throw new Error('找不到選項 ' + ${JSON.stringify(label)}); r.click();`);
const closePop = () => page.eval(`document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); document.querySelector('#content').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));`);
const wiqlCount = () => h.tfs.log.filter((r) => r.path.endsWith('/_apis/wit/wiql')).length;

// 全部專案、全部人員、全部狀態，關閉自動關聯
const PREFS = (extra = {}) => ({ version: 2, viewMode: 'compact', collapsed: [], projectColors: {}, favorites: [], recentProjects: [], recentSearches: [], autoLink: false, advOpen: false, recentPeople: [],
  query: { range: 'all', projects: [], types: [], stateMode: 'all', states: [], assignees: { me: false, none: false, people: [] }, creators: { me: false, none: false, people: [] }, priorities: [], iterations: [], areas: [], tags: [], tagMode: 'any', created: null, changed: null, sort: { field: 'changed', dir: 'desc' } }, ...extra });

// 面板的偏好延遲 300ms 才保存：讀取前先等待
const prefsGet = async () => { await sleep(500); return (await rpc('prefs.get')).prefs || {}; };

// 把查詢條件恢復為全部專案（各步驟獨立，不受前一步驟的條件影響）
async function resetQuery() {
  const cur = await prefsGet();
  await rpc('prefs.set', { prefs: { ...cur, query: PREFS().query, groupBy: 'project' } });
}

async function openPanel({ width = 400, height = 820, theme = 'dark', wait = true } = {}) {
  if (page) page.close();
  page = await browser.newPage();
  await page.setViewport(width, height);
  await page.goto(`${h.url}?theme=${theme}`);
  if (wait) {
    await page.waitFor(`/^(共|已載入|未查詢|#|找不到|無法載入)/.test(document.querySelector('#list-count').textContent)`, { label: '清單載入', timeout: 30000 });
    await settle();
  }
}

// 以滑鼠拖曳（CDP Input 事件 → pointer 事件）
async function drag(fromSel, toY, { steps = 8, hold = null } = {}) {
  const from = await page.eval(`const r = document.querySelector(${JSON.stringify(fromSel)}).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
  const m = (type, x, y, extra = {}) => page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y });
  await m('mousePressed', from.x, from.y);
  for (let i = 1; i <= steps; i++) await m('mouseMoved', from.x, from.y + ((toY - from.y) * i) / steps);
  if (hold) await hold();
  await m('mouseReleased', from.x, toY);
  await sleep(350); // 落下動畫後才套用新順序
}
const handleOf = (key) => `.grp[data-key="${key}"] .g-handle`;
const headTop = (key) => page.eval(`return document.querySelector('.grp[data-key="${key}"] .ghead').getBoundingClientRect().top;`);

const storageFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tfs-wi-store3-')), 'storage.json');
try {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(storageFile, JSON.stringify({ 'panelPrefs.v2': PREFS() }));
  h = await startHarness({ storageFile, control });
  browser = await launchBrowser();
  const ALL = Object.keys(PROJECT_DESC); // WebShop, ERP, Billing, Mobile, DataHub, Infra
  const items = h.tfs.items;

  await step('第一次開啟（沒有快取）：顯示載入狀態，完成後顯示更新時間', async () => {
    let wiqlDelay = 900;
    h.state.delay = (req, url) => (url.pathname.endsWith('/wiql') ? wiqlDelay : 0);
    await openPanel({ wait: false });
    await page.waitFor(`document.querySelector('#list-count').textContent === '載入中…'`, { label: '載入中' });
    assert.equal(await page.eval(`return document.querySelectorAll('.wi').length;`), 0, '沒有快取時不顯示任何工項');
    await page.waitFor(`/^共/.test(document.querySelector('#list-count').textContent)`, { timeout: 20000, label: '載入完成' });
    await settle();
    assert.equal(await sync(), 'ok');
    assert.match(await text('#sync-status'), /剛剛更新/);
    assert.equal(await text('#list-count'), `共 ${items.length} 筆`);
    wiqlDelay = 0;
    h.state.delay = null;
    await shot('p3-01-first-open');
  });

  await step('重新開啟（Worker 重新啟動＝模擬重開 Orca）：先顯示快取，再背景更新，不閃爍', async () => {
    const before = await listIds();
    await h.restartWorker();
    let release;
    const gate = new Promise((r) => { release = r; });
    h.state.delay = async (req, url) => { if (url.pathname.endsWith('/wiql')) await gate; return 0; };
    await openPanel({ wait: false });
    await page.waitFor(`document.querySelectorAll('.wi').length > 0`, { label: '快取顯示', timeout: 10000 });
    assert.equal(await sync(), 'refreshing', '顯示快取並在背景更新');
    assert.match(await text('#sync-status'), /快取.*更新中/);
    assert.deepEqual(await listIds(), before, '快取內容與上次相同');
    // 標記一張卡片：背景更新後內容沒變，節點應該被重複使用（只更新必要的 DOM）
    await page.eval(`document.querySelector('.wi').__mark = 1;`);
    await shot('p3-02-cached-refreshing');
    release();
    h.state.delay = null;
    await page.waitFor(`document.querySelector('#view-list').dataset.sync === 'ok'`, { label: '背景更新完成', timeout: 20000 });
    assert.equal(await page.eval(`return document.querySelector('.wi').__mark === 1;`), true, '內容相同的卡片沒有重建');
    assert.deepEqual(await listIds(), before);
  });

  await step('背景更新只更新有變動的工項，並保持捲動位置', async () => {
    await page.eval(`document.querySelector('#content').scrollTop = 600;`);
    await sleep(200);
    const anchor = await page.eval(`const c = document.querySelector('#content'); const top = c.getBoundingClientRect().top; const n = [...document.querySelectorAll('.wi')].find((e) => e.getBoundingClientRect().bottom > top + 1); n.__mark2 = 1; return { id: n.dataset.id, off: n.getBoundingClientRect().top - top };`);
    // 伺服器上有一筆工項改了標題、一筆新工項（排在最前面）
    const changed = items.find((i) => String(i.id) !== anchor.id);
    changed.title = `${changed.title}（已更新）`;
    items.push({ ...items[0], id: 9999, title: '剛新增的工項', changed: '2026-12-10T09:00:00Z', project: 'WebShop' });
    await page.click('#btn-refresh');
    await settle();
    const after = await page.eval(`const c = document.querySelector('#content'); const top = c.getBoundingClientRect().top; const n = document.querySelector('.wi[data-id="${anchor.id}"]'); return { off: n.getBoundingClientRect().top - top, same: n.__mark2 === 1 };`);
    assert.ok(Math.abs(after.off - anchor.off) <= 2, `捲動位置保持（${anchor.off} → ${after.off}）`);
    assert.ok(after.same, '未變動的卡片沒有重建');
    assert.match(await page.eval(`return document.querySelector('.wi[data-id="${changed.id}"] .wi-title')?.textContent || '';`), /已更新/);
    assert.ok((await listIds()).includes(9999));
    items.pop();
  });

  await step('快速切換查詢條件：只顯示最後一次條件的結果；切回時立即顯示該條件的快取', async () => {
    await page.eval(`document.querySelector('#content').scrollTop = 0;`);
    // 先查一次 ERP（建立快取），再回到全部
    await page.click('#pk-project');
    await clickRow('ERP');
    await closePop();
    await settle();
    const erpIds = await listIds();
    assert.ok(erpIds.length > 0 && erpIds.every((id) => items.find((i) => i.id === id).project === 'ERP'));
    // ERP 很慢、Billing 很快：ERP → Billing 快速切換
    h.state.delay = (req, url, body) => (url.pathname.endsWith('/wiql') && /ERP/.test(url.pathname + body) ? 1500 : 0);
    await page.click('#pk-project');
    await clickRow('ERP'); // 取消 ERP（＝全部）
    await clickRow('Billing');
    await closePop();
    await sleep(400); // 選單操作 debounce 300ms 後送出查詢
    // 切換時不能顯示其他條件的結果
    const mid = await listIds();
    assert.ok(mid.every((id) => items.find((i) => i.id === id).project === 'Billing'), '切換中只顯示 Billing 的快取或載入狀態');
    await settle();
    await sleep(1600);
    const ids = await listIds();
    assert.ok(ids.length > 0 && ids.every((id) => items.find((i) => i.id === id).project === 'Billing'), '最後結果只有 Billing');
    h.state.delay = (req, url) => (url.pathname.endsWith('/wiql') ? 1200 : 0);
    await page.click('#pk-project');
    await clickRow('Billing');
    await clickRow('ERP');
    await closePop();
    await sleep(400); // debounce
    await page.waitFor(`document.querySelectorAll('.wi').length > 0`, { label: 'ERP 快取', timeout: 3000 });
    assert.deepEqual(await listIds(), erpIds, '切回 ERP 立即顯示 ERP 的快取');
    assert.equal(await sync(), 'refreshing');
    await settle();
    h.state.delay = null;
  });

  await step('API 失敗／離線：保留相同條件的快取，顯示更新失敗與重試', async () => {
    const before = await listIds();
    control.offline = true;
    await page.click('#btn-refresh');
    await settle();
    assert.deepEqual(await listIds(), before, '失敗時保留快取');
    assert.equal(await sync(), 'error');
    assert.match(await text('#sync-status'), /更新失敗/);
    await shot('p3-03-offline-kept');
    control.offline = false;
    await page.eval(`document.querySelector('#sync-status .sync-retry').click();`);
    await settle();
    assert.equal(await sync(), 'ok');
  });

  // 第四階段資安要求：重新開啟時必須先向 TFS 確認目前身分才使用快取；離線時無法確認，因此不顯示快取（資安優先於 SWR）
  await step('離線重新開啟：無法確認身分時不顯示快取，清楚顯示無法連線；恢復連線後先顯示快取再更新', async () => {
    await h.restartWorker();
    control.offline = true;
    await openPanel({ wait: false });
    await page.waitFor(`/無法連線|連線失敗/.test(document.querySelector('#content').textContent + document.querySelector('#conn-status').textContent)`, { label: '顯示無法連線', timeout: 20000 });
    assert.equal(await page.eval(`return document.querySelectorAll('.wi').length;`), 0, '未確認身分前不顯示快取');
    await shot('p3-03b-offline-no-cache');
    control.offline = false;
    await page.click('#btn-refresh');
    await settle();
    assert.ok((await listIds()).length > 0, '恢復連線後取得資料');
  });

  await step('驗證失敗：不再顯示資料；重新開啟時也不顯示前一個身分的快取', async () => {
    await openPanel();
    control.authFail = true;
    await page.click('#btn-refresh');
    await settle();
    assert.equal(await page.eval(`return document.querySelectorAll('.wi').length;`), 0, '驗證失敗時清空清單');
    assert.match(await text('#view-list'), /驗證失敗/);
    await shot('p3-04-auth-failed');
    await h.restartWorker();
    await openPanel({ wait: false });
    await sleep(1500);
    assert.equal(await page.eval(`return document.querySelectorAll('.wi').length;`), 0, '驗證失敗後重新開啟不顯示快取');
    control.authFail = false;
    await page.click('#btn-refresh');
    await settle();
    assert.ok((await listIds()).length > 0, '驗證恢復後重新取得資料');
  });

  await step('切換帳號（不同 PAT／使用者）：不顯示前一個帳號的快取', async () => {
    await h.restartWorker();
    h.state.pat = 'another-users-pat';
    control.userId = 'guid-other-user';
    let release;
    const gate = new Promise((r) => { release = r; });
    h.state.delay = async (req, url) => { if (url.pathname.endsWith('/wiql')) await gate; return 0; };
    await openPanel({ wait: false });
    await sleep(1200);
    assert.equal(await page.eval(`return document.querySelectorAll('.wi').length;`), 0, '新帳號沒有快取時顯示載入狀態，不顯示前一帳號的資料');
    assert.equal(await text('#list-count'), '載入中…');
    release();
    h.state.delay = null;
    await settle();
    // 換回原帳號：原帳號的快取仍在
    await h.restartWorker();
    h.state.pat = 'mock-pat';
    control.userId = undefined;
    await openPanel();
    assert.ok((await listIds()).length > 0);
  });

  await step('快取檔案不含 PAT 或認證資訊', async () => {
    const files = [];
    const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else files.push(p); } };
    walk(h.cacheDir);
    assert.ok(files.length > 3, `有快取檔案（${files.length}）`);
    const secrets = ['mock-pat', 'another-users-pat', Buffer.from(':mock-pat').toString('base64'), Buffer.from(':another-users-pat').toString('base64')];
    for (const f of files) {
      const t = fs.readFileSync(f, 'utf8');
      for (const s of secrets) assert.ok(!t.includes(s), `${path.basename(f)} 含有認證資訊`);
    }
  });

  await step('專案自訂順序：拖曳把手調整、重新整理與重新開啟後保留；與工項排序互不影響', async () => {
    await resetQuery();
    await openPanel();
    const keys0 = await groupKeys();
    assert.deepEqual(keys0.length, ALL.length);
    // 全部收合後拖曳（專案標題都在畫面上）；把最後一組拖到最上面
    await page.click('#btn-collapse-all');
    const last = keys0.at(-1);
    await drag(handleOf(last), (await headTop(keys0[0])) + 3, {
      hold: async () => {
        assert.ok(await page.eval(`return Boolean(document.querySelector('#view-list .grp.is-lifted'));`), '拖曳中的專案浮起跟著指標');
        await sleep(250); // 等其他專案滑開的動畫
        const shifted = await page.eval(`return [...document.querySelectorAll('#view-list .grp:not(.is-lifted)')].map((g) => new DOMMatrix(getComputedStyle(g).transform).m42);`);
        assert.ok(shifted.every((y) => y > 0), `其他專案往下滑開讓出位置：${shifted}`);
        await shot('p3-05-dragging');
      }
    });
    const keys1 = await groupKeys();
    assert.deepEqual(keys1, [last, ...keys0.slice(0, -1)]);
    // 拖曳把手不會展開／收合
    assert.equal(await page.eval(`return document.querySelectorAll('.group.is-collapsed').length;`), ALL.length);
    await page.click('#btn-expand-all');
    await page.click('#btn-refresh');
    await settle();
    assert.deepEqual(await groupKeys(), keys1, '重新整理後順序不變');
    // 改工項排序：專案順序不變，組內依新的排序
    await page.click('#btn-sort');
    await clickRow('工項編號');
    await settle();
    assert.deepEqual(await groupKeys(), keys1, '工項排序不影響專案順序');
    const inGroup = await page.eval(`return [...document.querySelectorAll('.grp')[0].querySelectorAll('.wi')].map((e) => Number(e.dataset.id));`);
    const asc = inGroup.slice().sort((a, b) => a - b);
    assert.ok(JSON.stringify(inGroup) === JSON.stringify(asc) || JSON.stringify(inGroup) === JSON.stringify(asc.slice().reverse()), '組內依編號排序');
    // 重新開啟
    await h.restartWorker();
    await openPanel();
    assert.deepEqual(await groupKeys(), keys1, '重新開啟後順序保留');
    // 鍵盤：Alt+↓
    await page.eval(`document.querySelector('.grp .group').focus();`);
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, modifiers: 1 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, modifiers: 1 });
    await sleep(150);
    assert.deepEqual(await groupKeys(), [keys1[1], keys1[0], ...keys1.slice(2)], 'Alt+↓ 下移');
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38, modifiers: 1 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38, modifiers: 1 });
    await sleep(150);
    assert.deepEqual(await groupKeys(), keys1);
  });

  await step('篩選時拖曳只調整看得到的專案，隱藏的專案位置不變；重新出現時回到原位置', async () => {
    // 完整順序設為 C,D,B,A 的情境：用 4 個專案驗證
    const [A, B, C, D] = ['Billing', 'DataHub', 'ERP', 'Infra'];
    await rpc('prefs.set', { prefs: { ...(await prefsGet()), query: PREFS().query, projectOrder: [C, D, B, A, 'Mobile', 'WebShop'] } });
    await openPanel();
    await page.click('#pk-project');
    await clickRow(A);
    await clickRow(C);
    await closePop();
    await settle();
    assert.deepEqual(await groupKeys(), [C, A]);
    await page.click('#btn-collapse-all');
    await drag(handleOf(A), (await headTop(C)) + 3);
    assert.deepEqual(await groupKeys(), [A, C]);
    await page.click('#btn-expand-all');
    const prefs = (await prefsGet());
    assert.deepEqual(prefs.projectOrder.slice(0, 4), [A, D, B, C], '完整順序 A,D,B,C');
    // 隱藏的專案重新出現
    await page.click('#pk-project');
    await clickRow('全部專案');
    await closePop();
    await settle();
    assert.deepEqual(await groupKeys(), [A, D, B, C, 'Mobile', 'WebShop']);
  });

  await step('排序管理：列出所有專案（含沒有符合工項的專案）、上下移動、別名不影響順序、恢復預設', async () => {
    // 只查 WebShop 的 Bug，其他專案沒有工項
    await page.click('#pk-project');
    await page.eval(`[...document.querySelectorAll('#pk-pop .pk-act')].find((b) => b.textContent === '排序管理').click();`);
    await page.waitFor(`!document.querySelector('#view-settings').classList.contains('hidden') && document.querySelectorAll('#alias-list .alias-row').length > 0`, { label: '排序管理' });
    const names = await page.eval(`return [...document.querySelectorAll('#alias-list .alias-row')].map((r) => r.dataset.name);`);
    assert.deepEqual(names, ['Billing', 'Infra', 'DataHub', 'ERP', 'Mobile', 'WebShop']);
    assert.ok(await page.eval(`const r = document.querySelector('#alias-order-head').getBoundingClientRect(); return r.top >= 0 && r.top < innerHeight;`), '捲到名稱與順序');
    // 鍵盤：選取把手後按 ↑
    await page.eval(`document.querySelector('#alias-list .alias-row[data-name="WebShop"] .ar-handle').focus();`);
    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 });
    await sleep(100);
    assert.equal(await page.eval(`return document.activeElement?.closest('.alias-row')?.dataset.name;`), 'WebShop', '移動後焦點留在同一個專案');
    let order = (await prefsGet()).projectOrder;
    assert.deepEqual(order.slice(-2), ['WebShop', 'Mobile']);
    // 拖曳排序管理的列
    const firstTop = await page.eval(`return document.querySelector('#alias-list .alias-row').getBoundingClientRect().top;`);
    await drag('#alias-list .alias-row[data-name="Mobile"] .ar-handle', firstTop + 2);
    order = (await prefsGet()).projectOrder;
    assert.equal(order[0], 'Mobile');
    // 自訂名稱欄位按 Alt+↓ 也可調整順序
    await page.eval(`document.querySelector('#alias-list .alias-row[data-name="Mobile"] .ar-input').focus();`);
    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, modifiers: 1 });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40, modifiers: 1 });
    await sleep(100);
    order = (await prefsGet()).projectOrder;
    assert.equal(order[1], 'Mobile', 'Alt+↓ 下移一位');
    assert.equal(await page.eval(`return document.activeElement?.classList.contains('ar-input') && document.activeElement.closest('.alias-row').dataset.name;`), 'Mobile');
    await page.eval(`document.querySelector('#alias-section').scrollIntoView();`);
    await shot('p3-06-order-manager');
    // 別名：改名後順序不變
    const projects = (await rpc('tfs.listProjects')).projects;
    const erp = projects.find((p) => p.name === 'ERP');
    await rpc('aliases.set', { changes: [{ projectId: erp.id, alias: 'ZZZ 最後的名字' }] });
    await page.click('#btn-close-settings');
    await settle();
    await page.click('#btn-refresh');
    await settle();
    const keys = await groupKeys();
    assert.deepEqual(keys, order.filter((n) => keys.includes(n)), '別名不影響自訂順序');
    await rpc('aliases.set', { changes: [{ projectId: erp.id, alias: '' }] });
    // 恢復預設
    await page.click('#btn-settings');
    await page.waitFor(`!document.querySelector('#view-settings').classList.contains('hidden')`);
    await page.click('#btn-order-reset');
    assert.deepEqual((await prefsGet()).projectOrder, []);
    await page.click('#btn-close-settings');
    await settle();
  });

  await step('設定頁：效能與快取（用量、清除快取不影響別名、收藏與排序）', async () => {
    await rpc('prefs.set', { prefs: { ...(await prefsGet()), projectOrder: ['Infra', 'WebShop'], favorites: ['ERP'] } });
    const projects = (await rpc('tfs.listProjects')).projects;
    const erp = projects.find((p) => p.name === 'ERP');
    await rpc('aliases.set', { changes: [{ projectId: erp.id, alias: '企業核心' }] });
    await openPanel();
    await page.click('#btn-settings');
    await page.waitFor(`/目前使用/.test(document.querySelector('#cache-usage').textContent)`, { label: '快取用量' });
    await page.eval(`document.querySelector('#perf-section').scrollIntoView();`);
    await shot('p3-07-perf-settings');
    await page.click('#btn-clear-cache');
    await page.waitFor(`/共 0 筆快取|共 [0-9] 筆快取/.test(document.querySelector('#cache-usage').textContent)`, { label: '清除後用量' });
    const prefs = (await prefsGet());
    assert.deepEqual(prefs.projectOrder, ['Infra', 'WebShop']);
    assert.deepEqual(prefs.favorites, ['ERP']);
    assert.equal((await rpc('tfs.listProjects')).projects.find((p) => p.name === 'ERP').alias, '企業核心');
    // 清除後重新開啟：沒有快取（載入中）
    await h.restartWorker();
    let release;
    const gate = new Promise((r) => { release = r; });
    h.state.delay = async (req, url) => { if (url.pathname.endsWith('/wiql')) await gate; return 0; };
    await openPanel({ wait: false });
    await sleep(1000);
    assert.equal(await page.eval(`return document.querySelectorAll('.wi').length;`), 0, '清除快取後沒有快取可顯示');
    release();
    h.state.delay = null;
    await settle();
    await rpc('aliases.set', { changes: [{ projectId: erp.id, alias: '' }] });
    await rpc('prefs.set', { prefs: { ...(await prefsGet()), projectOrder: [], favorites: [] } });
  });

  await step('不分組：所有工項一起依排序；分組時專案不會因最新工項而跳到最上面', async () => {
    await resetQuery();
    await openPanel();
    const keys = await groupKeys();
    // 讓 WebShop 以外的最後一個專案有最新工項：專案順序不變
    const lastKey = keys.at(-1);
    const target = items.find((i) => i.project === lastKey);
    target.changed = '2026-12-11T00:00:00Z';
    await page.click('#btn-refresh');
    await settle();
    assert.deepEqual(await groupKeys(), keys, '有最新工項的專案沒有跳到最上面');
    await page.click('#btn-sort');
    await clickRow('不分組');
    await sleep(200);
    assert.equal(await page.eval(`return document.querySelectorAll('.grp').length;`), 0);
    assert.equal((await listIds())[0], target.id, '不分組時最新的工項排第一');
    await page.click('#btn-sort');
    await clickRow('依專案分組');
    await sleep(200);
    assert.deepEqual(await groupKeys(), keys);
  });

  await step('詳情頁：說明在開啟時才載入（清單不含說明）', async () => {
    const id = Number(await page.eval(`return document.querySelector('.wi').dataset.id;`));
    const it = items.find((i) => i.id === id);
    it.description = '<p>詳細說明內容 ABC</p>';
    await page.eval(`document.querySelector('.wi[data-id="${it.id}"]').click();`);
    await page.waitFor(`/詳細說明內容 ABC/.test(document.querySelector('#detail-body').textContent)`, { label: '說明載入', timeout: 15000 });
    const batch = h.tfs.log.filter((r) => r.path.endsWith('/_apis/wit/workitems')).at(-1);
    assert.ok(!/System\.Description/.test(decodeURIComponent(batch.search)), '清單請求不含說明欄位');
    await page.click('#btn-close-detail');
  });

  await step('個人化專案配色：三種模式即時套用、保存、不呼叫 TFS；不影響排序／別名／收藏／展開；切回多色恢復原色', async () => {
    await resetQuery();
    const collapsed = ALL.filter((n) => n !== 'Infra');
    await rpc('prefs.set', { prefs: { ...(await prefsGet()), projectOrder: ['Infra', 'WebShop'], favorites: ['ERP'], collapsed, colorMode: 'multi', colorHue: 'blue' } });
    const projects = (await rpc('tfs.listProjects')).projects;
    const erp = projects.find((p) => p.name === 'ERP');
    await rpc('aliases.set', { changes: [{ projectId: erp.id, alias: '企業核心' }] });
    await openPanel();
    const look = () => page.eval(`return [...document.querySelectorAll('.grp .group')].map((g) => { const c = getComputedStyle(g); return c.boxShadow + '|' + c.backgroundColor + '|' + c.color; });`);
    const cardLook = () => page.eval(`return [...document.querySelectorAll('.wi.in-group')].slice(0, 3).map((g) => getComputedStyle(g).boxShadow);`);
    const keys = await groupKeys();
    const multi = await look();
    const multiCards = await cardLook();
    assert.equal(new Set(multi).size, keys.length, '多色：每個專案不同色');
    const typeColor = await page.eval(`return getComputedStyle(document.querySelector('.wi .wi-type')).color;`);
    const stateColor = await page.eval(`return getComputedStyle(document.querySelector('.wi .state')).color;`);
    await page.click('#btn-settings');
    await page.waitFor(`document.querySelector('#pc-preview .pv-group')`, { label: '配色預覽' });
    await sleep(800);
    const stats0 = await rpc('cache.stats');
    const reqs0 = h.tfs.log.length;
    await page.click('#pc-mode button[data-mode="tonal"]');
    assert.equal(await page.eval(`return document.body.dataset.pcMode;`), 'tonal', '立即套用');
    const pv = await page.eval(`return [...document.querySelectorAll('#pc-preview .pv-group')].map((g) => getComputedStyle(g).boxShadow);`);
    assert.equal(new Set(pv).size, pv.length, '預覽：同色系仍可區分專案');
    await page.click('#pc-hues button[data-hue="green"]');
    await page.click('#pc-mode button[data-mode="uniform"]');
    const pv2 = await page.eval(`return [...document.querySelectorAll('#pc-preview .pv-group')].map((g) => getComputedStyle(g).boxShadow);`);
    assert.equal(new Set(pv2).size, 1, '預覽：統一模式同一顏色');
    await sleep(500);
    assert.equal(h.tfs.log.length, reqs0, '切換配色不呼叫 TFS');
    assert.deepEqual(await rpc('cache.stats'), stats0, '切換配色不清除快取');
    await page.click('#btn-close-settings');
    await sleep(200);
    const uni = await look();
    assert.equal(new Set(uni).size, 1, '統一：所有專案同一色系與樣式');
    assert.notDeepEqual(uni[0], multi[0]);
    assert.equal(await page.eval(`return getComputedStyle(document.querySelector('.wi .wi-type')).color;`), typeColor, '工項類型顏色不變');
    assert.equal(await page.eval(`return getComputedStyle(document.querySelector('.wi .state')).color;`), stateColor, '狀態顏色不變');
    assert.deepEqual(await groupKeys(), keys, '專案順序不變');

    let pr = await prefsGet();
    assert.equal(pr.colorMode, 'uniform');
    assert.equal(pr.colorHue, 'green');
    assert.deepEqual(pr.projectOrder, ['Infra', 'WebShop']);
    assert.deepEqual(pr.favorites, ['ERP']);
    assert.deepEqual([...pr.collapsed].sort(), [...collapsed].sort());
    assert.equal((await rpc('tfs.listProjects')).projects.find((p) => p.name === 'ERP').alias, '企業核心');

    // 重新開啟：保留配色
    await h.restartWorker();
    await openPanel();
    assert.equal(await page.eval(`return document.body.dataset.pcMode + '/' + document.body.dataset.pcHue;`), 'uniform/green');
    assert.equal(new Set(await look()).size, 1);

    // 同色系：同一色系但仍可區分
    await rpc('prefs.set', { prefs: { ...(await prefsGet()), colorMode: 'tonal', colorHue: 'blue' } });
    await openPanel();
    const tonal = await look();
    assert.equal(new Set(tonal).size, keys.length, '同色系：各專案深淺不同');

    // 還原預設：回到多色，各專案恢復原本顏色
    await page.click('#btn-settings');
    await page.waitFor(`document.querySelector('#pc-preview .pv-group')`, { label: '配色預覽' });
    await page.click('#btn-pc-reset');
    await page.click('#btn-close-settings');
    await sleep(200);
    assert.equal(await page.eval(`return document.body.dataset.pcMode;`), 'multi');
    assert.deepEqual(await look(), multi, '切回多色時恢復原本各專案的色彩');
    assert.deepEqual(await cardLook(), multiCards, '工項卡片的專案識別色也恢復');
    pr = await prefsGet();
    assert.equal(pr.colorMode, 'multi');

    // 截圖：三種模式 × 深色／淺色（清單與設定頁）
    const modes = [['multi', 'blue'], ['tonal', 'blue'], ['uniform', 'teal']];
    for (const theme of ['dark', 'light']) {
      for (const [mode, hue] of modes) {
        // 只展開一個專案，讓所有專案標題（展開／收合）與工項卡片都在畫面中
        await rpc('prefs.set', { prefs: { ...(await prefsGet()), colorMode: mode, colorHue: hue, collapsed: ALL.filter((n) => n !== 'Mobile') } });
        await openPanel({ theme, height: 1000 });
        await page.eval(`document.querySelector('.wi.in-group')?.classList.add('selected');`);
        await shot(`p3-10-color-${mode}-${theme}`);
        await page.click('#btn-settings');
        await page.waitFor(`document.querySelector('#pc-preview .pv-group')`, { label: '配色預覽' });
        await page.eval(`document.querySelector('#alias-section').scrollIntoView();`);
        await sleep(100);
        await shot(`p3-11-color-settings-${mode}-${theme}`);
      }
    }
    await rpc('aliases.set', { changes: [{ projectId: erp.id, alias: '' }] });
    await rpc('prefs.set', { prefs: { ...(await prefsGet()), projectOrder: [], favorites: [], collapsed: [], colorMode: 'multi', colorHue: 'blue' } });
    await openPanel();
  });

  await step('設定頁：依標題展開／收合區塊，重新開啟後保留；從其他入口跳到區塊時自動展開', async () => {
    await openPanel();
    await page.click('#btn-settings');
    await page.waitFor(`document.querySelector('#perf-section .fs-toggle')`, { label: '區塊標題' });
    const expanded = (id) => page.eval(`const b = document.getElementById(${JSON.stringify(id + '-body')}); return document.querySelector('#' + ${JSON.stringify(id)} + ' .fs-toggle').getAttribute('aria-expanded') === 'true' && !b.hidden && b.offsetHeight > 0;`);
    const ids = await page.eval(`return [...document.querySelectorAll('#view-settings .form-section .fs-toggle')].map((b) => b.closest('.form-section').id);`);
    assert.deepEqual(ids, ['conn-section', 'alias-section', 'links-section', 'list-section', 'perf-section']);
    for (const id of ids) assert.ok(await expanded(id), `${id} 預設展開`);
    for (const id of ['alias-section', 'links-section', 'perf-section']) await page.click(`#${id} .fs-toggle`);
    assert.ok(!(await expanded('perf-section')));
    assert.ok(await expanded('conn-section'));
    await shot('p3-12-settings-collapsed');
    // 鍵盤也可操作（按鈕）
    await page.eval(`document.querySelector('#perf-section .fs-toggle').focus();`);
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await sleep(100);
    assert.ok(await expanded('perf-section'), 'Enter 展開');
    assert.deepEqual([...(await prefsGet()).settingsCollapsed].sort(), ['alias-section', 'links-section']);
    // 重新開啟後保留
    await h.restartWorker();
    await openPanel();
    await page.click('#btn-settings');
    await sleep(200);
    assert.ok(!(await expanded('alias-section')));
    assert.ok(await expanded('perf-section'));
    // 從專案選單的「排序管理」進入：自動展開專案顯示順序
    await page.click('#btn-close-settings');
    await page.click('#pk-project');
    await sleep(150);
    await page.eval(`[...document.querySelectorAll('#pk-pop .pk-act')].find((b) => b.textContent === '排序管理').click();`);
    await page.waitFor(`!document.querySelector('#view-settings').classList.contains('hidden')`, { label: '排序管理' });
    await sleep(200);
    assert.ok(await expanded('alias-section'), '排序管理入口自動展開');
    // 恢復全部展開
    for (const id of ['links-section']) await page.click(`#${id} .fs-toggle`);
    assert.deepEqual([...(await prefsGet()).settingsCollapsed], []);
  });

  await step('頁面沒有 JavaScript 錯誤', async () => {
    assert.deepEqual(page.errors, []);
  });

  // ---- 大量資料 ----
  await h.close();
  const big = [];
  const states = ['已提議', '作用中', '已解決', '已關閉'];
  const projs = [...ALL, 'Portal', 'CRM', 'HR', 'Report', 'Gateway', 'Search'];
  for (let i = 0; i < 5000; i++) {
    const project = projs[(i * 7) % projs.length];
    big.push({ id: 20000 + i, project, type: i % 3 ? 'Task' : 'Bug', state: states[i % 4], title: `大量工項 ${i} ${project}`, changed: new Date(Date.UTC(2026, 11, 10, 8) - i * 61000).toISOString(), assignedTo: [ME, PEOPLE[1], null][i % 3], iteration: `${project}\\Sprint ${1 + (i % 3)}` });
  }
  fs.writeFileSync(storageFile, JSON.stringify({ 'panelPrefs.v2': PREFS() }));
  h = await startHarness({ storageFile, items: big, control });
  h.settings.maxLoadedItems = 5000;

  await step('5,000 筆：分頁載入（每次 200 筆），只繪製可見附近的工項，總數／已載入／未載入分開顯示', async () => {
    await openPanel();
    assert.equal(await text('#list-count'), '已載入 200／5000 筆');
    assert.match(await text('#list-scope'), /共 5000 筆符合.*尚有 4800 筆未載入/);
    const cards = await page.eval(`return document.querySelectorAll('.wi').length;`);
    assert.ok(cards <= 200, `第一次繪製 ${cards} 張卡片`);
    const nodes = await page.eval(`return document.getElementsByTagName('*').length;`);
    assert.ok(nodes < 4000, `DOM 節點 ${nodes}`);
    // 收合一個專案：不繪製該專案的工項
    const k = (await groupKeys())[0];
    await page.eval(`document.querySelector('.grp[data-key="${k}"] .group').click();`);
    await sleep(100);
    assert.equal(await page.eval(`return document.querySelectorAll('.grp[data-key="${k}"] .wi').length;`), 0);
    await page.eval(`document.querySelector('.grp[data-key="${k}"] .group').click();`);
    await sleep(100);
    await shot('p3-08-5000-first-page');
  });

  await step('5,000 筆：載入更多保持捲動位置；捲到最下方時繪製其餘工項', async () => {
    await page.eval(`const c = document.querySelector('#content'); c.scrollTop = c.scrollHeight;`);
    await sleep(500);
    await page.waitFor(`document.querySelector('#btn-load-more')`, { label: '載入更多按鈕' });
    await shot('p3-09-load-more');
    const before = await page.eval(`const c = document.querySelector('#content'); const top = c.getBoundingClientRect().top; const n = [...document.querySelectorAll('.wi')].find((e) => e.getBoundingClientRect().bottom > top + 1); return { id: n.dataset.id, off: n.getBoundingClientRect().top - top };`);
    await page.click('#btn-load-more');
    await page.waitFor(`/^已載入 400／5000/.test(document.querySelector('#list-count').textContent)`, { label: '載入第 2 頁', timeout: 15000 });
    await sleep(300);
    const after = await page.eval(`const c = document.querySelector('#content'); const top = c.getBoundingClientRect().top; const n = document.querySelector('.wi[data-id="${before.id}"]'); return n ? n.getBoundingClientRect().top - top : null;`);
    assert.ok(after !== null && Math.abs(after - before.off) <= 2, `載入更多後捲動位置保持（${before.off} → ${after}）`);
    // 連續載入到 1000 筆，DOM 仍只包含捲動過的範圍
    for (let n = 600; n <= 1000; n += 200) {
      await page.click('#btn-load-more');
      await page.waitFor(`/^已載入 ${n}／5000/.test(document.querySelector('#list-count').textContent)`, { label: `載入到 ${n}`, timeout: 15000 });
    }
    const loadedIds = (await rpc('cache.peekList', { projects: [], types: [], stateMode: 'all', states: [], assignees: { me: false, none: false, people: [] }, creators: { me: false, none: false, people: [] }, priorities: [], iterations: [], areas: [], tags: [], tagMode: 'any', created: null, changed: null, sort: { field: 'changed', dir: 'desc' }, search: '' }));
    assert.equal(loadedIds.items.length, 1000, '快取保存已載入的範圍');
  });

  await step('5,000 筆全部載入：重新開啟先顯示快取的 5,000 筆，背景更新保留已載入範圍', async () => {
    h.settings.pageSize = 1000;
    await openPanel();
    while (!/^共 5000 筆/.test(await text('#list-count'))) {
      const has = await page.eval(`return Boolean(document.querySelector('#btn-load-more'));`);
      if (!has) await page.eval(`const c = document.querySelector('#content'); c.scrollTop = c.scrollHeight;`);
      await page.waitFor(`document.querySelector('#btn-load-more') && !document.querySelector('#btn-load-more').disabled`, { label: '載入更多', timeout: 20000 });
      await page.click('#btn-load-more');
      await sleep(400);
    }
    const cards = await page.eval(`return document.querySelectorAll('.wi').length;`);
    assert.ok(cards < 1500, `5,000 筆中只繪製 ${cards} 張卡片`);
    await h.restartWorker();
    const t0 = Date.now();
    await openPanel({ wait: false });
    await page.waitFor(`document.querySelectorAll('.wi').length > 0`, { label: '快取顯示', timeout: 10000 });
    const shown = Date.now() - t0;
    await settle();
    assert.equal(await text('#list-count'), '共 5000 筆', '背景更新保留已載入的 5000 筆');
    console.log(`    （快取顯示 ${shown}ms，含頁面載入）`);
    h.settings.pageSize = 200;
  });

  await step('頁面沒有 JavaScript 錯誤（大量資料）', async () => {
    assert.deepEqual(page.errors, []);
  });
} catch (err) {
  console.error(err);
  results.push({ name: '執行環境', ok: false, error: err.message });
} finally {
  try { page?.close(); } catch { /* ignore */ }
  try { await browser?.close(); } catch { /* ignore */ }
  try { await h?.close(); } catch { /* ignore */ }
}
const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} 通過；截圖：${OUT}`);
fs.writeFileSync(path.join(OUT, 'results-phase3.json'), JSON.stringify(results, null, 2));
process.exit(passed === results.length ? 0 : 1);

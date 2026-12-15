// v1.7.1 E2E（開發用）：頁籤式工項詳情、討論內容顯示修正、各頁籤的載入／錯誤／重試、快速切換、寬度與主題。
// 真實 Worker ＋ 模擬 TFS（依 api-version 回傳實際伺服器的新舊留言格式）＋ Mock Orca Host ＋ 無頭 Chrome。
// 執行：node plugins/tfs-work-items/test/e2e/run-e2e-v171.mjs <截圖輸出資料夾>
// 這是模擬環境的自動化驗證：資料、圖片與附件都是測試產生的模擬內容，不等於在實際 Orca／TFS 環境中驗證。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHarness, demoItems } from './harness.mjs';
import { launchBrowser, sleep } from './cdp.mjs';
import { ME, PEOPLE } from '../mock-tfs.mjs';
import { attachments, A, phase4Items, imgTag, attRel, base } from './fixtures-detail.mjs';

const OUT = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'tfs-wi-e2e-v171-shots'));
fs.mkdirSync(OUT, { recursive: true });
const results = [];
let h;
let browser;
let page;
let trace = '';
const control = {};

// ---------------------------------------------------------------- v1.7.1 模擬工項
const LONG_URL = `https://example.com/very/long/path/${'segment-'.repeat(30)}end?query=${'x'.repeat(80)}`;
function v171Items() {
  const rich = [
    { id: 11, text: `<p>請參考<a href="https://example.com/spec">規格文件</a>，<a href="#" data-vss-mention="version:2.0,abc">@${ME.displayName}</a> 請協助確認。</p><ul><li>第一點</li><li><b>第二點</b></li></ul>`, createdBy: PEOPLE[1], createdDate: '2026-12-01T02:00:00Z', modifiedDate: '2026-12-01T02:00:00Z' },
    { id: 12, text: `<p>測試截圖如下：</p>${imgTag(A.comment, 300, 180)}<p>超長網址：<a href="${LONG_URL}">${LONG_URL}</a></p><p>${'很長的一段文字沒有空白'.repeat(30)}</p>`, createdBy: PEOPLE[3], createdDate: '2026-12-02T05:30:00Z', modifiedDate: '2026-12-02T06:40:00Z', modifiedBy: PEOPLE[3], version: 3 },
    { id: 13, format: 'markdown', text: '**Markdown 留言**', renderedText: '<p><strong>Markdown 留言</strong>（伺服器轉好的 HTML）</p>', createdBy: ME, createdDate: '2026-12-03T01:00:00Z', modifiedDate: '2026-12-03T01:00:00Z' },
    { id: 14, format: 'markdown', text: '# 只有 Markdown 原文\n<script>window.__xss="md"</script>\n- 不解析為 HTML', createdBy: PEOPLE[2], createdDate: '2026-12-04T01:00:00Z', modifiedDate: '2026-12-04T01:00:00Z' },
    { id: 15, text: '<p>XSS 留言 <img src=x onerror="window.__xss=\'cm\'"><a href="javascript:window.__xss=1">js</a><svg onload="window.__xss=2"></svg><iframe src="https://evil.example"></iframe></p>', createdBy: PEOPLE[4] || PEOPLE[1], createdDate: '2026-12-05T01:00:00Z', modifiedDate: '2026-12-05T01:00:00Z' },
    { id: 16, text: '<p>這則已刪除</p>', isDeleted: true, createdBy: PEOPLE[1], createdDate: '2026-12-06T01:00:00Z' }
  ];
  return [
    base(9020, { type: 'Task', title: '空白工項：沒有描述、討論、附件與連結', description: '', commentCount: 0, tags: '' }),
    base(9021, { type: 'Task', title: '討論格式：HTML、圖片、超連結、Markdown、編輯紀錄', description: '<p>見討論。</p>', comments: rich, relations: [attRel(A.diagram)] }),
    base(9022, { type: 'User Story', title: 'User Story：描述與驗收條件', description: '<p>身為會員，我想要<b>一鍵結帳</b>。</p>', acceptance: '<ol><li>點一下即可完成</li><li>顯示訂單編號</li></ol>' }),
    base(9023, { type: 'Task', title: '數量不一致：TFS 回報 5 則但沒有內容', description: '<p>-</p>', commentCount: 5, comments: [] }),
    base(9024, { type: 'Task', title: '討論載入失敗測試', description: '<p>-</p>', comments: [{ id: 41, text: '<p>錯誤恢復後應顯示這則</p>', createdBy: PEOPLE[1], createdDate: '2026-12-01T00:00:00Z' }] })
  ];
}

// ---------------------------------------------------------------- 共用步驟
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
    try { await page?.screenshot(path.join(OUT, `FAIL-v171-${results.length}.png`)); } catch { /* ignore */ }
  } finally {
    if (h) h.state.delay = null;
    control.offline = false;
    control.commentsFail = 0;
    control.commentsOffline = false;
  }
}

const text = (sel) => page.eval(`return (document.querySelector(${JSON.stringify(sel)})?.textContent || '').trim();`);
const shot = (name) => { trace = `截圖 ${name}`; return page.screenshot(path.join(OUT, `${name}.png`)); };
const rpc = (name, input) => page.eval(`return window.orca.plugin.request(${JSON.stringify(name)}, ${JSON.stringify(input || {})});`);
const settle = async () => {
  await sleep(400);
  await page.waitFor(`!document.querySelector('#btn-refresh').classList.contains('is-loading')`, { label: '查詢完成', timeout: 30000 });
};
const detailReady = () => page.waitFor(`!document.querySelector('#btn-detail-refresh').classList.contains('is-loading') && !document.querySelector('#dpanel-desc .dnote.is-loading')`, { label: '詳情載入完成', timeout: 30000 });
const tab = (key) => page.eval(`document.querySelector('#dtab-${key}').click();`);
const activeTab = () => page.eval(`return document.querySelector('.dtab.is-active')?.dataset.tab || '';`);
const counts = () => page.eval(`return Object.fromEntries([...document.querySelectorAll('.dtab')].map((b) => [b.dataset.tab, b.querySelector('.dtab-count').classList.contains('hidden') ? null : b.querySelector('.dtab-count').textContent]));`);
const commentCalls = (id) => h.tfs.log.filter((l) => new RegExp(`/workItems/${id}/comments$`, 'i').test(l.path)).length;
const relatedCalls = () => h.tfs.log.filter((l) => /\/_apis\/wit\/workitems$/i.test(l.path) && /errorPolicy/.test(l.search) && /RELATED|System.AssignedTo/i.test(decodeURIComponent(l.search))).length;
const curId = () => page.eval(`return Number((document.querySelector('#detail-header-id')?.textContent || '').replace('#', ''));`);

const PREFS = {
  version: 2, viewMode: 'compact', collapsed: [], projectColors: {}, favorites: [], recentProjects: [], recentSearches: [], autoLink: false, advOpen: false, recentPeople: [],
  query: { range: 'all', projects: [], types: [], stateMode: 'all', states: [], assignees: { me: false, none: false, people: [] }, creators: { me: false, none: false, people: [] }, priorities: [], iterations: [], areas: [], tags: [], tagMode: 'any', created: null, changed: null, sort: { field: 'changed', dir: 'desc' } }
};

async function openPanel({ width = 420, height = 860, theme = 'dark' } = {}) {
  if (page) page.close();
  page = await browser.newPage();
  await page.setViewport(width, height);
  await page.goto(`${h.url}?theme=${theme}&csp=1`);
  await page.eval(`window.__csp = []; document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));`);
  await page.waitFor(`/^(共|已載入|未查詢|#|找不到|無法載入)/.test(document.querySelector('#list-count').textContent)`, { label: '清單載入', timeout: 30000 });
  await settle();
}

async function openItem(id, { wait = true } = {}) {
  trace = `開啟 #${id}`;
  if (await page.eval(`return !document.querySelector('#view-detail').classList.contains('hidden');`)) {
    await page.click('#btn-close-detail');
  }
  await page.eval(`const i = document.querySelector('#search-input'); i.focus(); i.value = '#${id}'; i.dispatchEvent(new InputEvent('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));`);
  await settle();
  await page.waitFor(`document.querySelector('.wi[data-id="${id}"]')`, { label: `清單出現 #${id}`, timeout: 15000 });
  await page.click(`.wi[data-id="${id}"]`);
  await page.waitFor(`!document.querySelector('#view-detail').classList.contains('hidden')`);
  if (wait) await detailReady();
}

const noOverflow = () => page.eval(`
  const b = document.querySelector('#detail-body'); const c = document.querySelector('#content'); const v = document.querySelector('#view-detail');
  return { body: b.scrollWidth <= b.clientWidth + 1, content: c.scrollWidth <= c.clientWidth + 1, view: v.scrollWidth <= v.clientWidth + 1, bw: [b.scrollWidth, b.clientWidth] };`);

// ---------------------------------------------------------------- 測試
try {
  const items = [...demoItems(), ...phase4Items(), ...v171Items()];
  const storageFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tfs-wi-e2e171-')), 'storage.json');
  h = await startHarness({ items, storageFile, control, attachments });
  for (const it of h.tfs.items) for (const c of it.comments || []) c.text = c.text.replaceAll('{base}', h.tfs.url);
  browser = await launchBrowser();
  await openPanel();
  await rpc('prefs.set', { prefs: PREFS });
  await openPanel();

  await step('固定資訊區與頁籤：預設「描述」、數量尚未取得時不顯示 0、載入後顯示正確數量', async () => {
    // 詳情 API 延遲：觀察載入中的頁籤數量
    h.state.delay = (req, url) => (/\/workitems\/9001$/i.test(url.pathname) && /expand=all/i.test(url.search) ? 1500 : 0);
    await openItem(9001, { wait: false });
    await sleep(300);
    const loading = await counts();
    assert.deepEqual(loading, { desc: null, comments: null, attachments: null, links: null, other: null }, `載入中不顯示數量：${JSON.stringify(loading)}`);
    await detailReady();
    assert.equal(await activeTab(), 'desc');
    const tabs = await page.eval(`return [...document.querySelectorAll('.dtab')].map((b) => b.querySelector('.dtab-label').textContent);`);
    assert.deepEqual(tabs, ['描述', '討論', '附件', '連結', '其他']);
    const c = await counts();
    assert.equal(c.comments, '4', '討論數量（System.CommentCount）');
    assert.equal(c.attachments, '9');
    assert.equal(c.links, '7', '5 個工項關聯 + 1 個超連結 + 1 個 Commit');
    // 固定資訊區：返回、編號、類型、狀態、標題、專案、指派、重新整理、開啟 TFS
    const head = await page.eval(`return {
      back: !!document.querySelector('.detail-fixed #btn-close-detail'), id: document.querySelector('#detail-header-id').textContent,
      badges: document.querySelector('#detail-badges').textContent, title: document.querySelector('#detail-title').textContent,
      project: document.querySelector('#detail-project').textContent, assignee: document.querySelector('#detail-assignee').textContent,
      refresh: !!document.querySelector('.detail-fixed #btn-detail-refresh'), open: !!document.querySelector('.detail-fixed #btn-detail-open') };`);
    assert.ok(head.back && head.refresh && head.open);
    assert.equal(head.id, '#9001');
    assert.match(head.badges, /Bug/);
    assert.match(head.badges, /作用中/);
    assert.match(head.title, /結帳頁送出後畫面停住/);
    assert.match(head.project, /WebShop/);
    assert.match(head.assignee, new RegExp(ME.displayName));
    // 描述：說明、重現步驟、系統資訊、自訂 HTML 欄位
    const blocks = await page.eval(`return [...document.querySelectorAll('#dpanel-desc .dblock-title')].map((e) => e.textContent);`);
    assert.deepEqual(blocks.slice(0, 3), ['說明', '重現步驟', '系統資訊']);
    assert.ok(blocks.includes('業務影響說明'));
    // 討論尚未開啟：不呼叫留言 API（延遲載入）
    assert.equal(commentCalls(9001), 0, '還沒切到討論頁籤就不載入討論');
    await shot('v171-01-desc-dark');
  });

  await step('內容區獨立捲動：捲動描述時固定資訊區與頁籤列不動', async () => {
    const before = await page.eval(`return { tabs: document.querySelector('#detail-tabs').getBoundingClientRect().top, title: document.querySelector('#detail-title').getBoundingClientRect().top, actions: document.querySelector('.detail-actions').getBoundingClientRect().top };`);
    await page.eval(`document.querySelector('#detail-body').scrollTop = 400;`);
    await sleep(50);
    const after = await page.eval(`return { top: document.querySelector('#detail-body').scrollTop, tabs: document.querySelector('#detail-tabs').getBoundingClientRect().top, title: document.querySelector('#detail-title').getBoundingClientRect().top, actions: document.querySelector('.detail-actions').getBoundingClientRect().top, content: document.querySelector('#content').scrollTop };`);
    assert.ok(after.top > 300, '內容區有捲動');
    assert.equal(after.tabs, before.tabs);
    assert.equal(after.title, before.title);
    assert.equal(after.actions, before.actions, '傳送給 Agent 固定在底部');
    assert.equal(after.content, 0, '外層不捲動');
    await page.eval(`document.querySelector('#detail-body').scrollTop = 0;`);
  });

  await step('討論頁籤：留言者、時間、完整內容、圖片、超連結、提及、Markdown、編輯紀錄、刪除的留言、XSS', async () => {
    await openItem(9021);
    assert.equal((await counts()).comments, '5', '已刪除的留言不計入');
    await tab('comments');
    await page.waitFor(`document.querySelectorAll('#dpanel-comments .cm').length === 5`, { label: '討論載入', timeout: 15000 });
    const list = await page.eval(`return [...document.querySelectorAll('#dpanel-comments .cm')].map((c) => ({ who: c.querySelector('.cm-who').textContent, time: c.querySelector('.cm-time')?.title || '', edited: c.querySelector('.cm-edited')?.title || '', text: (c.querySelector('.rt')?.textContent || '').trim() }));`);
    assert.equal(list[0].who, PEOPLE[4]?.displayName || PEOPLE[1].displayName, '預設由新到舊');
    assert.ok(list.every((c) => c.who && c.time && c.text), `每則都有留言者、時間與內容：${JSON.stringify(list.map((c) => [c.who, !!c.time, c.text.length]))}`);
    const md = list.find((c) => c.text.includes('Markdown 留言'));
    assert.match(md.text, /伺服器轉好的 HTML/);
    assert.ok(await page.eval(`return !!document.querySelector('#dpanel-comments .cm strong');`), 'Markdown 以 renderedText 顯示格式');
    const plain = list.find((c) => c.text.includes('只有 Markdown 原文'));
    assert.match(plain.text, /<script>/, 'Markdown 原文以純文字顯示（不解析 HTML）');
    const edited = list.find((c) => c.edited);
    assert.match(edited.edited, /編輯時間：.*第 3 版/);
    assert.ok(!list.some((c) => c.text.includes('這則已刪除')));
    // 超連結：改由 Orca 開啟；提及：不可點
    assert.ok(await page.eval(`return [...document.querySelectorAll('#dpanel-comments .rt-link')].some((a) => a.textContent === '規格文件');`));
    assert.equal(await page.eval(`return document.querySelector('#dpanel-comments .rt-mention')?.textContent;`), `@${ME.displayName}`);
    assert.equal(await page.eval(`return document.querySelector('#dpanel-comments .rt-mention').hasAttribute('data-rt-href');`), false);
    await page.eval(`[...document.querySelectorAll('#dpanel-comments .rt-link')].find((a) => a.textContent === '規格文件').click();`);
    assert.ok((await page.eval(`return window.__opened || [];`)).includes('https://example.com/spec'));
    // XSS：沒有執行、沒有危險節點
    assert.equal(await page.eval(`return window.__xss || null;`), null);
    assert.equal(await page.eval(`return document.querySelectorAll('#dpanel-comments script, #dpanel-comments iframe, #dpanel-comments svg:not(.ic), #dpanel-comments [onerror], #dpanel-comments [onload]').length;`), 0);
    // 圖片：捲動到附近時才載入
    await page.eval(`document.querySelector('#dpanel-comments .cm .rt-imgbox').scrollIntoView();`);
    await page.waitFor(`document.querySelector('#dpanel-comments .rt-imgbox.is-loaded')`, { label: '留言圖片', timeout: 15000 });
    // 長網址、長文字不撐開版面
    const o = await noOverflow();
    assert.ok(o.body && o.view, `沒有水平溢出：${JSON.stringify(o)}`);
    await page.eval(`document.querySelector('#detail-body').scrollTop = 0;`);
    await sleep(100);
    await shot('v171-02-comments-dark');
  });

  await step('頁籤資料重複使用：來回切換頁籤、返回同一工項時不重複呼叫 API', async () => {
    const n = commentCalls(9021);
    for (const k of ['attachments', 'links', 'other', 'desc', 'comments', 'desc', 'comments']) { await tab(k); await sleep(30); }
    assert.equal(await page.eval(`return document.querySelectorAll('#dpanel-comments .cm').length;`), 5);
    assert.equal(commentCalls(9021), n, '切換頁籤不重新載入討論');
    // 返回清單再開啟同一工項：沿用記憶體中的討論；切到不同工項時回到「描述」
    await openItem(9022);
    assert.equal(await activeTab(), 'desc', '不同工項回到描述頁籤');
    const blocks = await page.eval(`return [...document.querySelectorAll('#dpanel-desc .dblock-title')].map((e) => e.textContent);`);
    assert.deepEqual(blocks, ['說明', '驗收條件'], 'User Story：說明與驗收條件');
    await openItem(9021);
    assert.equal(await activeTab(), 'desc');
    await tab('comments');
    assert.equal(await page.eval(`return document.querySelectorAll('#dpanel-comments .cm').length;`), 5, '立即顯示先前載入的討論');
    await sleep(300);
    assert.equal(commentCalls(9021), n, '工項沒有變更（rev 相同）時不重新取得');
  });

  await step('重新整理：目前頁籤的討論與工項一起更新（新增留言後數量與內容都更新）', async () => {
    const it = h.tfs.items.find((i) => i.id === 9021);
    it.comments.push({ id: 17, text: '<p>重新整理後新增的留言</p>', createdBy: ME, createdDate: '2026-12-11T01:00:00Z', modifiedDate: '2026-12-11T01:00:00Z' });
    it.changed = '2026-12-11T01:00:00Z';
    const n = commentCalls(9021);
    await page.click('#btn-detail-refresh');
    await page.waitFor(`[...document.querySelectorAll('#dpanel-comments .cm')].some((c) => c.textContent.includes('重新整理後新增的留言'))`, { label: '新留言', timeout: 15000 });
    await detailReady();
    assert.equal((await counts()).comments, '6');
    assert.ok(commentCalls(9021) > n, '重新整理會重新取得討論');
    assert.equal(await activeTab(), 'comments', '重新整理不改變目前頁籤');
  });

  await step('附件頁籤：清單、圖片預覽（放大、縮小、拖曳）、單檔下載、批次下載', async () => {
    await openItem(9001);
    await tab('attachments');
    const rows = await page.eval(`return [...document.querySelectorAll('#dpanel-attachments .att')].map((r) => r.querySelector('.att-name').textContent);`);
    assert.equal(rows.length, 9);
    assert.match(await text('#dpanel-attachments .dpanel-summary'), /共 9 個附件（圖片 3）/);
    await shot('v171-03-attachments-dark');
    await page.eval(`[...document.querySelectorAll('#dpanel-attachments .att')].find((r) => r.querySelector('.att-name').textContent === 'screenshot.png').querySelector('.att-name').click();`);
    await page.waitFor(`document.querySelector('.iv:not(.hidden) .iv-img') && document.querySelector('.iv-img').naturalWidth > 0`, { label: '預覽', timeout: 15000 });
    const z0 = await text('.iv-zoom');
    await page.eval(`document.querySelector('.iv').dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true }));`);
    await sleep(100);
    const z1 = await text('.iv-zoom');
    assert.notEqual(z0, z1, `放大：${z0} → ${z1}`);
    await page.eval(`document.querySelector('.iv').dispatchEvent(new KeyboardEvent('keydown', { key: '-', bubbles: true }));`);
    await sleep(100);
    assert.equal(await text('.iv-zoom'), z0, '縮小回原比例');
    await shot('v171-04-image-preview');
    await page.eval(`document.querySelector('.iv').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));`);
    await sleep(100);
    const row = (name) => `[...document.querySelectorAll('#dpanel-attachments .att')].find((r) => r.querySelector('.att-name').textContent === ${JSON.stringify(name)})`;
    await page.eval(`window.__saved = []; ${row('diagram.png')}.querySelector('.att-dl').click();`);
    await page.waitFor(`(window.__saved || []).some((s) => s.name === 'diagram.png')`, { label: '單檔下載', timeout: 15000 });
    await page.eval(`${row('diagram.png')}.querySelector('.att-check').click(); ${row('規格書.pdf')}.querySelector('.att-check').click();`);
    assert.match(await text('#dpanel-attachments .att-batch'), /下載所選（2）為 ZIP/);
    await page.eval(`document.querySelector('#dpanel-attachments .att-batch').click();`);
    await page.waitFor(`(window.__saved || []).some((s) => /\\.zip$/.test(s.name))`, { label: '批次下載', timeout: 20000 });
  });

  await step('連結頁籤：上層、下層、相關與其他關聯、超連結、Commit；點選關聯工項開啟後回到描述頁籤', async () => {
    await tab('links');
    await page.waitFor(`document.querySelectorAll('#dpanel-links .rel-row:not(.is-loading)').length >= 5`, { label: '關聯載入', timeout: 15000 });
    const groups = await page.eval(`return [...document.querySelectorAll('#dpanel-links .rel-label')].map((e) => e.textContent);`);
    assert.ok(groups[0].startsWith('上層工項'), groups.join('|'));
    assert.ok(groups.some((g) => g.startsWith('子工項')) && groups.some((g) => g.startsWith('相關工項')) && groups.some((g) => g.startsWith('超連結')) && groups.some((g) => g.startsWith('其他連結')));
    assert.match(await text('#dpanel-links'), /無法存取（沒有權限或已刪除）/);
    await page.waitFor(`!document.querySelector('#detail-parents-wrap').classList.contains('hidden')`, { label: '上層路徑', timeout: 10000 });
    await shot('v171-05-links-dark');
    const n = relatedCalls();
    await tab('desc'); await tab('links');
    assert.equal(relatedCalls(), n, '切換頁籤不重新查詢關聯工項');
    await page.eval(`[...document.querySelectorAll('#dpanel-links .rel-open')].find((b) => b.textContent.includes('#9003')).click();`);
    await page.waitFor(`document.querySelector('#detail-header-id').textContent === '#9003'`, { label: '開啟 #9003' });
    await detailReady();
    assert.equal(await activeTab(), 'desc', '開啟另一筆工項時回到描述頁籤');
    await page.click('#btn-detail-up');
    await page.waitFor(`document.querySelector('#detail-header-id').textContent === '#9001'`, { label: '回到 #9001' });
    await detailReady();
    assert.equal(await activeTab(), 'desc');
  });

  await step('其他頁籤：建立者、建立時間、修改時間、優先權、Area、Iteration、標籤與其他欄位', async () => {
    await tab('other');
    const t = await text('#dpanel-other');
    for (const k of ['建立者', '建立時間', '最後更新', '優先權', 'Area', 'Iteration', '標籤', '嚴重性', '客戶名稱']) assert.ok(t.includes(k), `缺少 ${k}`);
    await shot('v171-06-other-dark');
  });

  await step('空狀態：沒有描述、討論、附件、連結的工項（數量顯示 0，內容顯示友善的空狀態）', async () => {
    await openItem(9020);
    const c = await counts();
    assert.deepEqual([c.comments, c.attachments, c.links], ['0', '0', '0']);
    assert.match(await text('#dpanel-desc .dempty'), /這筆工項沒有描述內容/);
    await shot('v171-07-empty-desc');
    await tab('comments');
    await page.waitFor(`document.querySelector('#dpanel-comments .dempty')`, { label: '討論空狀態', timeout: 10000 });
    assert.match(await text('#dpanel-comments .dempty'), /目前沒有討論/);
    await shot('v171-08-empty-comments');
    await tab('attachments');
    assert.match(await text('#dpanel-attachments .dempty'), /沒有附件/);
    await tab('links');
    assert.match(await text('#dpanel-links .dempty'), /沒有連結/);
  });

  await step('討論載入失敗：伺服器錯誤、權限不足、網路錯誤都明確顯示原因與重新載入，不顯示成沒有討論', async () => {
    await openItem(9024);
    for (const [mode, re] of [['500', /無法載入討論（TFS 伺服器錯誤）/], ['403', /無法載入討論（權限不足）/], ['offline', /無法載入討論/]]) {
      if (mode === 'offline') control.commentsOffline = true; else control.commentsFail = Number(mode);
      await page.eval(`window.__k = (window.__k || 0) + 1;`);
      if (await activeTab() === 'comments') await page.click('#dpanel-comments .dstate .btn');
      else await tab('comments');
      await page.waitFor(`document.querySelector('#dpanel-comments .dstate.is-error')`, { label: `錯誤 ${mode}`, timeout: 20000 });
      const msg = await text('#dpanel-comments .dstate');
      assert.match(msg, re, `${mode}：${msg}`);
      assert.equal(await page.eval(`return !!document.querySelector('#dpanel-comments .dempty');`), false, '不可顯示「沒有討論」');
      assert.equal((await counts()).comments, '1', '錯誤時保留 TFS 回報的數量');
      if (mode === '500') await shot('v171-09-comments-error');
      control.commentsFail = 0;
      control.commentsOffline = false;
    }
    await page.click('#dpanel-comments .dstate .btn');
    await page.waitFor(`document.querySelectorAll('#dpanel-comments .cm').length === 1`, { label: '重試成功', timeout: 15000 });
    assert.match(await text('#dpanel-comments .cm'), /錯誤恢復後應顯示這則/);
  });

  await step('數量與內容不一致：顯示警告與「改從工項歷程讀取」，不顯示成沒有討論', async () => {
    await openItem(9023);
    assert.equal((await counts()).comments, '5');
    await tab('comments');
    await page.waitFor(`document.querySelector('#dpanel-comments .dstate.is-warn')`, { label: '不一致警告', timeout: 15000 });
    assert.match(await text('#dpanel-comments .dstate'), /TFS 回報這筆工項有 5 則討論/);
    assert.ok(await page.eval(`return [...document.querySelectorAll('#dpanel-comments .dstate .btn')].some((b) => b.textContent === '改從工項歷程讀取');`));
    await shot('v171-10-comments-mismatch');
  });

  await step('快速切換工項：慢的舊請求不會覆蓋新工項的討論；快速切換頁籤不重複呼叫 API', async () => {
    // 9024 的留言 API 延遲 2 秒；開啟後立刻改看 9021
    h.state.delay = (req, url) => (/\/workItems\/9024\/comments$/i.test(url.pathname) ? 2000 : 0);
    await openItem(9024);
    await page.eval(`window.__dummy = 1;`);
    // 清掉 9024 的頁籤資料：重新整理後再開討論，觸發慢請求
    await page.click('#btn-detail-refresh');
    await detailReady();
    await tab('comments');
    const before = commentCalls(9024);
    for (let i = 0; i < 6; i++) { await tab(i % 2 ? 'desc' : 'comments'); }
    await openItem(9021);
    await tab('comments');
    await page.waitFor(`document.querySelectorAll('#dpanel-comments .cm').length === 6`, { label: '9021 討論', timeout: 15000 });
    await sleep(2300); // 等 9024 的慢請求回來
    assert.equal(await curId(), 9021);
    const txt = await text('#dpanel-comments');
    assert.ok(!txt.includes('錯誤恢復後應顯示這則'), '舊工項的討論不可出現在新工項');
    assert.equal(await page.eval(`return document.querySelectorAll('#dpanel-comments .cm').length;`), 6);
    assert.ok(commentCalls(9024) - before <= 1, `快速切換頁籤只發出一次請求（${commentCalls(9024) - before}）`);
  });

  await step('傳送至 AI 聊天：切換頁籤後仍傳送目前工項（不受頁籤影響）', async () => {
    await page.eval(`
      const orig = window.orca.plugin.request;
      window.__sent = [];
      window.orca.plugin.request = (name, input, opts) => name === 'chat.dispatch' ? (window.__sent.push(input), Promise.resolve({ ok: true, mode: 'new-chat', surface: 'chat', agent: 'claude', workspaceName: 'shop-web', projectName: 'shop-web' })) : orig(name, input, opts);`);
    await tab('links');
    // v1.8.0：「傳送給 Agent」改為「傳送至聊天」（#chat-dispatch）
    await page.waitFor(`!document.querySelector('#chat-dispatch .cd-send').disabled`, { label: '可傳送', timeout: 15000 });
    await page.click('#chat-dispatch .cd-send');
    await page.waitFor(`window.__sent.length === 1`, { label: '傳送' });
    const sent = await page.eval(`return window.__sent[0];`);
    assert.equal(sent.item.id, 9021);
    assert.match(sent.item.title, /討論格式/);
    assert.equal(await activeTab(), 'links');
    await page.waitFor(`/#9021 已送出/.test(document.querySelector('#chat-dispatch .cd-status').textContent)`, { label: '派送結果' });
  });

  for (const [w, hgt] of [[300, 720], [360, 760], [640, 820]]) {
    await step(`側欄寬度 ${w}px：頁籤可操作（必要時水平捲動）、內容不溢出`, async () => {
      await openPanel({ width: w, height: hgt });
      await openItem(9001);
      const t = await page.eval(`const l = document.querySelector('#detail-tabs'); const r = [...l.querySelectorAll('.dtab')].map((b) => b.getBoundingClientRect()); return { sw: l.scrollWidth, cw: l.clientWidth, minW: Math.min(...r.map((x) => x.width)), h: Math.min(...r.map((x) => x.height)) };`);
      assert.ok(t.minW >= 36 && t.h >= 30, `頁籤沒有被擠壓：${JSON.stringify(t)}`);
      await tab('other');
      await page.eval(`document.querySelector('#dtab-other').scrollIntoView({ inline: 'nearest' });`);
      assert.equal(await activeTab(), 'other');
      const vis = await page.eval(`const b = document.querySelector('#dtab-other').getBoundingClientRect(); const l = document.querySelector('#detail-tabs').getBoundingClientRect(); return b.right <= l.right + 1 && b.left >= l.left - 1;`);
      assert.ok(vis, '選中的頁籤捲動到可見範圍');
      for (const k of ['desc', 'comments', 'attachments', 'links']) {
        await tab(k);
        if (k === 'comments') await page.waitFor(`document.querySelectorAll('#dpanel-comments .cm').length >= 4`, { label: '討論', timeout: 15000 });
        const o = await noOverflow();
        assert.ok(o.body && o.view && o.content, `${k} 溢出：${JSON.stringify(o)}`);
      }
      await tab('desc');
      if (w === 300) {
        await shot('v171-11-narrow-300-desc');
        await tab('comments');
        await shot('v171-12-narrow-300-comments');
      }
      if (w === 640) await shot('v171-13-wide-640');
    });
  }

  await step('淺色主題：描述、討論、附件、連結', async () => {
    await openPanel({ theme: 'light' });
    await openItem(9001);
    await shot('v171-14-desc-light');
    await tab('comments');
    await page.waitFor(`document.querySelectorAll('#dpanel-comments .cm').length === 4`, { label: '討論', timeout: 15000 });
    await shot('v171-15-comments-light');
    await tab('attachments');
    await shot('v171-16-attachments-light');
    await tab('links');
    await page.waitFor(`document.querySelectorAll('#dpanel-links .rel-row:not(.is-loading)').length >= 5`, { label: '關聯', timeout: 15000 });
    await shot('v171-17-links-light');
    const color = await page.eval(`return getComputedStyle(document.querySelector('.dtab.is-active')).color;`);
    assert.ok(color, '選中頁籤有樣式');
  });

  await step('主題切換：保留目前頁籤與已載入的討論', async () => {
    await tab('comments');
    const n = commentCalls(9001);
    await page.eval(`window.__setTheme && window.__setTheme('dark');`);
    await sleep(200);
    assert.equal(await activeTab(), 'comments');
    assert.equal(commentCalls(9001), n);
  });

  await step('頁面沒有 JavaScript 錯誤與 CSP 違規', async () => {
    assert.deepEqual(page.errors, []);
    assert.deepEqual(await page.eval(`return window.__csp;`), []);
  });

  // 只有舊版留言 API 的伺服器（TFS 2018）
  await page.close(); page = null;
  await h.close();
  h = await startHarness({ items: [...demoItems(), ...phase4Items(), ...v171Items()], storageFile, control, attachments, commentsApi: 'legacy' });
  for (const it of h.tfs.items) for (const c of it.comments || []) c.text = c.text.replaceAll('{base}', h.tfs.url);
  await openPanel();
  await step('只有舊版留言 API（新版本號回 400）：改用舊版格式，留言者、時間、內容正確', async () => {
    await openItem(9001);
    await tab('comments');
    await page.waitFor(`document.querySelectorAll('#dpanel-comments .cm').length === 4`, { label: '舊版留言', timeout: 15000 });
    const who = await page.eval(`return [...document.querySelectorAll('#dpanel-comments .cm-who')].map((e) => e.textContent);`);
    assert.ok(who.every((w) => w && w !== '（未知）'), who.join(','));
    assert.match(await text('#dpanel-comments .cm-note'), /舊版留言 API/);
    assert.equal(await page.eval(`return window.__xss || null;`), null);
    await shot('v171-18-comments-legacy-api');
  });

  await page.close(); page = null;
  await h.close();
  h = await startHarness({ items: [...demoItems(), ...phase4Items(), ...v171Items()], storageFile, control, attachments, commentsApi: false });
  for (const it of h.tfs.items) for (const c of it.comments || []) c.text = c.text.replaceAll('{base}', h.tfs.url);
  await openPanel();
  await step('沒有留言 API：改由工項歷程顯示並說明限制', async () => {
    await openItem(9001);
    await tab('comments');
    await page.waitFor(`document.querySelectorAll('#dpanel-comments .cm').length === 4`, { label: '歷程討論', timeout: 15000 });
    assert.match(await text('#dpanel-comments .cm-note'), /沒有可用的留言 API/);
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
fs.writeFileSync(path.join(OUT, 'results-v171.json'), JSON.stringify(results, null, 2));
process.exit(passed === results.length ? 0 : 1);

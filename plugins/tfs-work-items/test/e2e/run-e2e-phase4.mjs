// 第四階段 E2E（開發用）：工項詳情、安全的 HTML、圖片預覽、附件、關聯瀏覽、討論、快取與權限。
// 真實 Worker ＋ 模擬 TFS ＋ Mock Orca Host（含 files.saveAs／shell.openExternal 紀錄）＋ 無頭 Chrome。
// 面板以 ?csp=1 載入，套用與 Orca 面板相同的 CSP（圖片只允許 data:／blob:，不允許外部連線、iframe、object）。
// 執行：node plugins/tfs-work-items/test/e2e/run-e2e-phase4.mjs <截圖輸出資料夾>
// 這是模擬環境的自動化驗證：資料、圖片與附件都是測試產生的模擬內容，不等於在實際 Orca／TFS 環境中驗證。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { startHarness, demoItems } from './harness.mjs';
import { launchBrowser, sleep } from './cdp.mjs';
import { ME, PEOPLE } from '../mock-tfs.mjs';

const OUT = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'tfs-wi-e2e4-shots'));
fs.mkdirSync(OUT, { recursive: true });
const results = [];
let h;
let browser;
let page;
let trace = '';
const control = {};

// ---------------------------------------------------------------- 模擬圖片（PNG）
const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = (buf) => { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function png(w, h, hue = 210, label = 0) {
  const row = w * 3 + 1;
  const raw = Buffer.alloc(row * h);
  for (let y = 0; y < h; y++) {
    raw[y * row] = 0;
    for (let x = 0; x < w; x++) {
      const grid = (x % 80 < 2 || y % 80 < 2) ? 60 : 0;
      const t = x / w;
      const u = y / h;
      const [r, g, b] = hsl((hue + t * 60 + label * 15) % 360, 0.55, 0.35 + u * 0.3);
      const o = y * row + 1 + x * 3;
      raw[o] = Math.min(255, r + grid); raw[o + 1] = Math.min(255, g + grid); raw[o + 2] = Math.min(255, b + grid);
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function hsl(h, s, l) {
  const a = s * Math.min(l, 1 - l);
  const f = (n) => { const k = (n + h / 30) % 12; return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))); };
  return [f(0), f(8), f(4)];
}

// ---------------------------------------------------------------- 模擬附件與工項
const guid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const attachments = new Map();
const addAtt = (n, name, data, contentType) => { attachments.set(guid(n), { name, data, contentType }); return { guid: guid(n), name, size: data.length }; };
const A = {
  inline: addAtt(1, 'step1-畫面.png', png(640, 360, 200), 'image/png'),
  shot: addAtt(2, 'screenshot.png', png(1600, 900, 20), 'image/png'),
  diagram: addAtt(3, 'diagram.png', png(420, 260, 140), 'image/png'),
  log1: addAtt(4, 'server.log', Buffer.from(Array.from({ length: 400 }, (_, i) => `2026-12-10 08:${String(i % 60).padStart(2, '0')}:00 INFO 第 ${i + 1} 行 <script>alert(1)</script> 不會被執行`).join('\n')), 'text/plain'),
  log2: addAtt(5, 'server.log', Buffer.from('另一個同名的 server.log\n'), 'text/plain'),
  pdf: addAtt(6, '規格書.pdf', Buffer.from('%PDF-1.4\n% mock\n'), 'application/pdf'),
  zip: addAtt(7, 'tools.zip', Buffer.from('PK\u0005\u0006' + '\0'.repeat(18)), 'application/zip'),
  exe: addAtt(8, 'setup.exe', Buffer.from('MZ mock'), 'application/octet-stream'),
  comment: addAtt(9, 'comment-img.png', png(300, 180, 300), 'image/png'),
  huge: addAtt(10, 'huge-4000x3000.png', png(4000, 3000, 90), 'image/png')
};
const MISSING = { guid: guid(99), name: 'missing.png', size: 1234 };
const many = Array.from({ length: 24 }, (_, i) => addAtt(100 + i, `capture-${String(i + 1).padStart(2, '0')}.png`, png(800, 450, (i * 37) % 360, i), 'image/png'));

const attRel = (a, comment = '') => ({ rel: 'AttachedFile', url: `{base}/_apis/wit/attachments/${a.guid}`, attributes: { name: a.name, resourceSize: a.size, comment, resourceCreatedDate: '2026-12-09T03:00:00Z' } });
const wiRel = (rel, id) => ({ rel, url: `{base}/_apis/wit/workItems/${id}`, attributes: {} });
const imgTag = (a, w, h) => `<img src="{base}/_apis/wit/attachments/${a.guid}?fileName=${encodeURIComponent(a.name)}"${w ? ` width="${w}" height="${h}"` : ''} alt="${a.name}">`;
const DATA_IMG = `data:image/png;base64,${png(120, 60, 50).toString('base64')}`;

const base = (id, extra) => ({
  id, project: 'WebShop', state: '作用中', changed: '2026-12-10T07:30:00Z', created: '2026-11-02T02:00:00Z', priority: 2,
  assignedTo: ME, createdBy: PEOPLE[1], iteration: 'WebShop\\Release 2\\Sprint 3', area: 'WebShop\\前端', tags: 'UI; 客戶回報', ...extra
});

const XSS = [
  '<script>window.__xss = "script"</script>',
  '<img src=x onerror="window.__xss=\'onerror\'">',
  '<a href="javascript:window.__xss=\'js-href\'">點我（javascript: 連結）</a>',
  '<a href="JaVaScRiPt:window.__xss=1">大小寫混合</a>',
  '<a href="&#106;avascript:window.__xss=2">實體編碼</a>',
  '<a href="data:text/html,<script>window.__xss=3</script>">data 連結</a>',
  '<a href="vbscript:msgbox(1)">vbscript</a>',
  '<iframe src="https://evil.example/"></iframe>',
  '<object data="https://evil.example/x.swf"></object><embed src="https://evil.example/x.swf">',
  '<svg onload="window.__xss=\'svg\'"><circle r="5"/></svg>',
  '<math><mtext><table><mglyph><style><img src=x onerror="window.__xss=\'mxss\'"></style></mglyph></table></mtext></math>',
  '<form action="https://evil.example/"><input name="pw" value="x"><button>送出</button></form>',
  '<div style="background:url(https://tracker.example/p.gif)">背景追蹤</div>',
  '<div style="position:fixed;top:0;left:0;width:100%;height:100%;z-index:9999;background:red">覆蓋整個畫面</div>',
  '<p style="color:expression(alert(1))">expression</p>',
  '<style>body{display:none}</style>',
  '<link rel="stylesheet" href="https://evil.example/x.css">',
  '<meta http-equiv="refresh" content="0;url=https://evil.example/">',
  '<base href="https://evil.example/">',
  '<img src="https://tracker.example/pixel.gif" width="1" height="1">',
  '<p onclick="window.__xss=\'click\'" onmouseover="window.__xss=\'over\'">事件屬性</p>',
  '<details open ontoggle="window.__xss=\'toggle\'"><summary>ontoggle</summary>內容</details>',
  '<a href="https://example.com/ok" target="_blank" rel="opener">正常連結</a>',
  '<p>正常文字 <b>粗體</b> <i>斜體</i> <u>底線</u></p>'
].join('\n');

const RICH_DESC = `
<h2>問題摘要</h2>
<p>使用者在<b>結帳頁</b>按下「送出」後，<span style="color:#cc0000">畫面停住沒有回應</span>，<i>約 30 秒</i>後出現逾時。<u>只發生在 Edge</u>。</p>
<ul><li>影響約 <b>3%</b> 訂單</li><li>相關工項：<a href="{base}/WebShop/_workitems/edit/9002">#9002 調查結帳 API 逾時</a></li><li>外部參考：<a href="https://example.com/checkout-spec">結帳規格</a>、<a href="mailto:qa@example.com">聯絡 QA</a></li></ul>
<ol><li>第一步</li><li>第二步<ol><li>巢狀項目</li></ol></li></ol>
<table border="1" width="900"><tr><th>瀏覽器</th><th>版本</th><th>結果</th><th>備註（很長的欄位內容，確認表格可以獨立水平捲動而不撐開側邊欄）</th></tr>
<tr><td>Edge</td><td>131</td><td style="background-color:#ffd6d6">失敗</td><td>逾時 30 秒</td></tr>
<tr><td>Chrome</td><td>131</td><td style="background-color:#d6ffd6">成功</td><td>—</td></tr></table>
<pre><code>POST /api/checkout HTTP/1.1
Content-Type: application/json
{"orderId": 123456, "items": [{"sku": "A-001", "qty": 2}], "coupon": null, "note": "非常長的一行程式碼用來確認程式碼區塊可以水平捲動而不是撐開整個面板"}</code></pre>
<p>步驟一截圖：</p>${imgTag(A.inline, 640, 360)}
<p>內嵌（data:）圖片：<img src="${DATA_IMG}" alt="data 圖片"></p>
<p>外部圖片（不應自動載入）：<img src="https://tracker.example/banner.png" alt="外部圖片" width="400" height="120"></p>
<p><font color="#000000">原本是黑色的字（深色主題要自動調整成看得見）</font> 與 <span style="background-color:#000000;color:#000001">黑底黑字</span></p>`;

function phase4Items() {
  const comments = [
    { id: 1, text: '<p>我也遇到，<b>Edge 131</b> 才會發生。</p>', createdBy: PEOPLE[1], createdDate: '2026-12-08T02:00:00Z' },
    { id: 2, text: `<p>附上截圖：</p>${imgTag(A.comment, 300, 180)}`, createdBy: PEOPLE[3], createdDate: '2026-12-08T05:30:00Z', modifiedDate: '2026-12-08T06:10:00Z', modifiedBy: PEOPLE[3] },
    { id: 3, text: '<p>XSS 測試留言 <img src=x onerror="window.__xss=\'comment\'"><a href="javascript:window.__xss=9">連結</a><script>window.__xss="c"</script></p>', createdBy: PEOPLE[2], createdDate: '2026-12-09T01:00:00Z' },
    { id: 4, text: '<p>已修正，請協助驗證。</p>', createdBy: ME, createdDate: '2026-12-10T03:00:00Z' }
  ];
  const lots = Array.from({ length: 63 }, (_, i) => ({ id: 100 + i, text: `<p>第 ${i + 1} 則討論</p>`, createdBy: PEOPLE[i % 4], createdDate: new Date(Date.UTC(2026, 10, 1) + i * 3600000).toISOString() }));
  return [
    base(9001, {
      type: 'Bug', title: '結帳頁送出後畫面停住（Edge）', description: RICH_DESC,
      reproSteps: '<ol><li>登入會員</li><li>加入商品到購物車</li><li>在結帳頁按「送出」</li></ol><p><b>預期</b>：顯示訂單完成頁；<b>實際</b>：畫面停住。</p>',
      systemInfo: '<p>Windows 11 23H2、Edge 131.0、解析度 1920×1080</p>',
      fields: { 'System.Parent': 9003, 'Custom.Customer': '大型零售客戶 A', 'Microsoft.VSTS.Common.Severity': '2 - High', 'Custom.BusinessImpact': '<p>影響<b>週末促銷</b>營收。</p>', 'System.Reason': '已核准' },
      relations: [
        wiRel('System.LinkTypes.Hierarchy-Reverse', 9003), wiRel('System.LinkTypes.Hierarchy-Forward', 9004),
        wiRel('System.LinkTypes.Related', 9002), wiRel('System.LinkTypes.Dependency-Reverse', 9005), wiRel('System.LinkTypes.Duplicate-Forward', 99999),
        attRel(A.shot, '錯誤畫面'), attRel(A.diagram), attRel(A.log1, '伺服器紀錄'), attRel(A.log2), attRel(A.pdf), attRel(A.zip), attRel(A.exe), attRel(MISSING),
        { rel: 'AttachedFile', url: 'https://evil.example/_apis/wit/attachments/' + guid(1), attributes: { name: '外部附件.png', resourceSize: 10 } },
        { rel: 'Hyperlink', url: 'https://example.com/checkout-spec', attributes: { comment: '結帳規格文件' } },
        { rel: 'Hyperlink', url: 'javascript:alert(1)', attributes: {} },
        { rel: 'ArtifactLink', url: 'vstfs:///Git/Commit/abc%2Fdef', attributes: { name: 'Fixed in Commit' } }
      ],
      comments
    }),
    base(9002, { type: 'Task', title: '調查結帳 API 逾時', description: '<p>檢查 API Gateway 與資料庫連線池。</p>', relations: [wiRel('System.LinkTypes.Related', 9001), wiRel('System.LinkTypes.Hierarchy-Reverse', 9003)], fields: { 'Microsoft.VSTS.Scheduling.RemainingWork': 6 } }),
    base(9003, { type: 'Feature', title: '結帳流程改版', state: '作用中', description: '<p>新版結帳流程。</p>', acceptance: '<ul><li>三步驟內完成結帳</li><li>支援 Edge／Chrome／Safari</li></ul>', relations: [wiRel('System.LinkTypes.Hierarchy-Forward', 9001), wiRel('System.LinkTypes.Hierarchy-Forward', 9002)] }),
    base(9004, { project: 'ERP', type: '需求', title: '訂單逾時自動重試（需求）', iteration: 'ERP\\Release 1\\Sprint 1', area: 'ERP\\後端', description: '<p>需求說明：逾時時自動重試一次。</p>', acceptance: '<p>重試後仍失敗要顯示明確訊息。</p>', relations: [wiRel('System.LinkTypes.Hierarchy-Reverse', 9001)], comments: lots }),
    base(9005, { type: 'Task', title: '機密：付款閘道設定', forbidden: true }),
    base(9006, { project: 'Infra', type: '維運工單', title: '自訂類型：主機憑證更新', iteration: 'Infra\\Release 1\\Sprint 1', area: 'Infra\\維運', description: '<p>更新 <code>*.example.com</code> 憑證。</p>', fields: { 'Custom.BusinessImpact': '<p>憑證過期會造成<b>全站無法連線</b>。</p>', 'Custom.Customer': '內部' } }),
    base(9010, { type: 'Task', title: 'XSS 測試內容', description: XSS, reproSteps: '' }),
    base(9011, { type: 'Task', title: '大量圖片與超大圖片', description: `<p>超大圖片（4000×3000）：</p>${imgTag(A.huge, 4000, 3000)}${many.map((a, i) => `<p>第 ${i + 1} 張</p>${imgTag(a, 800, 450)}`).join('')}`, relations: many.slice(0, 6).map((a) => attRel(a)) })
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
    try { await page?.screenshot(path.join(OUT, `FAIL-p4-${results.length}.png`)); } catch { /* ignore */ }
  } finally {
    if (h) h.state.delay = null;
    control.offline = false;
    control.authFail = false;
    control.attachFail = 0;
  }
}

const text = (sel) => page.eval(`return (document.querySelector(${JSON.stringify(sel)})?.textContent || '').trim();`);
const shot = (name) => { trace = `截圖 ${name}`; return page.screenshot(path.join(OUT, `${name}.png`)); };
const rpc = (name, input) => page.eval(`return window.orca.plugin.request(${JSON.stringify(name)}, ${JSON.stringify(input || {})});`);
const settle = async () => {
  await sleep(400);
  await page.waitFor(`!document.querySelector('#btn-refresh').classList.contains('is-loading')`, { label: '查詢完成', timeout: 30000 });
};
const detailReady = () => page.waitFor(`!document.querySelector('#btn-detail-refresh').classList.contains('is-loading') && !document.querySelector('#detail-body .dnote.is-loading')`, { label: '詳情載入完成', timeout: 30000 });
const sectionKeys = () => page.eval(`return [...document.querySelectorAll('#detail-body > .dsec')].map((s) => s.dataset.key + (s.classList.contains('is-collapsed') ? ':c' : ''));`);
const openSection = (key) => page.eval(`const s = document.querySelector('#detail-body .dsec[data-key=${JSON.stringify(key)}]'); if (!s) throw new Error('沒有區塊 ${key}'); if (s.classList.contains('is-collapsed')) s.querySelector('.dsec-toggle').click();`);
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
  // 記錄 CSP 違規：清理後的內容不應嘗試載入任何外部資源或執行內嵌程式
  await page.eval(`window.__csp = []; document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));`);
  await page.waitFor(`/^(共|已載入|未查詢|#|找不到|無法載入)/.test(document.querySelector('#list-count').textContent)`, { label: '清單載入', timeout: 30000 });
  await settle();
}

async function openItem(id) {
  trace = `開啟 #${id}`;
  if (await page.eval(`return !document.querySelector('#view-detail').classList.contains('hidden');`)) {
    await page.click('#btn-close-detail');
  }
  await page.eval(`const i = document.querySelector('#search-input'); i.focus(); i.value = '#${id}'; i.dispatchEvent(new InputEvent('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));`);
  await settle();
  await page.waitFor(`document.querySelector('.wi[data-id="${id}"]')`, { label: `清單出現 #${id}`, timeout: 15000 });
  await page.click(`.wi[data-id="${id}"]`);
  await page.waitFor(`!document.querySelector('#view-detail').classList.contains('hidden')`);
  await detailReady();
}

async function clearSearch() {
  await page.eval(`document.querySelector('#search-clear')?.click();`);
}

// CDP 滑鼠事件（產生真正的 wheel／pointer 事件）
const mouse = (type, x, y, extra = {}) => page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra });
const ivState = () => page.eval(`const t = document.querySelector('.iv-img').style.transform; const m = /translate\\((-?[\\d.]+)px, (-?[\\d.]+)px\\) scale\\(([\\d.e-]+)\\)/.exec(t) || []; return { x: Number(m[1]), y: Number(m[2]), scale: Number(m[3]), zoom: document.querySelector('.iv-zoom').textContent, count: document.querySelector('.iv-count').textContent, name: document.querySelector('.iv .iv-name').textContent };`);
const key = (k) => page.eval(`document.querySelector('.iv').dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true }));`);
const saved = () => page.eval(`return window.__saved || [];`);

// ---------------------------------------------------------------- 測試
try {
  const items = [...demoItems(), ...phase4Items()];
  const storageFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tfs-wi-e2e4-')), 'storage.json');
  h = await startHarness({ items, storageFile, control, attachments });
  // 留言 HTML 裡的 {base}（模擬 TFS 只替換欄位與關聯）
  for (const it of h.tfs.items) for (const c of it.comments || []) c.text = c.text.replaceAll('{base}', h.tfs.url);
  browser = await launchBrowser();
  await openPanel();
  await rpc('prefs.set', { prefs: PREFS });
  await openPanel();

  await step('Bug 詳情：基本資訊精簡、說明與重現步驟分開、系統資訊、其他欄位、低頻區塊預設收合', async () => {
    await openItem(9001);
    assert.match(await text('#detail-badges'), /Bug/);
    assert.match(await text('#detail-badges'), /已核准/, '顯示原因');
    assert.equal(await text('#detail-title'), '結帳頁送出後畫面停住（Edge）');
    const keys = await sectionKeys();
    assert.deepEqual(keys.slice(0, 4), ['rich:System.Description', 'rich:Microsoft.VSTS.TCM.ReproSteps', 'rich:Microsoft.VSTS.TCM.SystemInfo', 'rich:Custom.BusinessImpact'], `HTML 欄位依序：${keys}`);
    assert.ok(keys.includes('attachments') && keys.includes('relations'), '附件與關聯預設展開');
    assert.ok(keys.includes('links:c') && keys.includes('fields:c') && keys.includes('comments:c'), `低頻區塊預設收合：${keys}`);
    const titles = await page.eval(`return [...document.querySelectorAll('#detail-body .dsec-title')].map((e) => e.textContent);`);
    assert.ok(titles.includes('說明') && titles.includes('重現步驟') && titles.includes('系統資訊') && titles.includes('業務影響說明'), titles.join(','));
    await openSection('fields');
    const fields = await text('#detail-body .dsec[data-key="fields"] .dfields');
    assert.match(fields, /大型零售客戶 A/);
    assert.match(fields, /2 - High/);
    // 內嵌 TFS 圖片延遲載入完成、data: 圖片直接顯示、外部圖片不載入
    await page.waitFor(`document.querySelector('.rt-imgbox.is-tfs.is-loaded')`, { label: '內嵌圖片載入', timeout: 20000 });
    assert.ok(await page.eval(`return Boolean(document.querySelector('.rt-imgbox.is-data.is-loaded'));`), 'data: 圖片顯示');
    const ext = await page.eval(`const b = document.querySelector('.rt-imgbox.is-external'); return { img: b.querySelector('img') ? b.querySelector('img').getAttribute('src') : null, text: b.textContent };`);
    assert.equal(ext.img, null, '外部圖片沒有 src');
    assert.match(ext.text, /tracker\.example/);
    assert.ok(await page.eval(`return document.querySelector('.rt-imgbox.is-tfs img').src.startsWith('blob:');`), 'TFS 圖片以 blob: 顯示（Worker 下載，不直接連線 TFS）');
    // 表格與程式碼區塊不撐開側邊欄
    const overflow = await page.eval(`const c = document.querySelector('#content'); const t = document.querySelector('.rt-table'); const pre = document.querySelector('.rt-pre'); return { sw: c.scrollWidth, cw: c.clientWidth, table: t.getBoundingClientRect().width <= t.closest('.rt').clientWidth, pre: pre.scrollWidth > pre.clientWidth && pre.getBoundingClientRect().width <= pre.closest('.rt').clientWidth };`);
    assert.ok(overflow.sw <= overflow.cw + 1, `沒有水平捲動（${overflow.sw} > ${overflow.cw}）`);
    assert.ok(overflow.table, '表格不超過內容寬度（過寬時在自己的區塊內捲動）');
    assert.ok(overflow.pre, '長程式碼在程式碼區塊內水平捲動，不撐開側邊欄');
    await page.eval(`document.querySelector('#content').scrollTop = 0;`);
    await shot('p4-01-bug-detail-dark');
    await page.eval(`document.querySelector('.rt-table').scrollIntoView({ block: 'center' });`);
    await sleep(200);
    await shot('p4-02-rich-table-code');
    const sync = await text('#detail-sync');
    assert.match(sync, /已更新/);
  });

  await step('HTML 安全：XSS、事件屬性、危險網址、惡意 CSS 全部移除，CSP 沒有任何違規', async () => {
    await openItem(9010);
    await sleep(500);
    const r = await page.eval(`
      const body = document.querySelector('#detail-body');
      const bad = body.querySelectorAll('.rt script, .rt iframe, .rt object, .rt embed, .rt form, .rt input, .rt button, .rt style, .rt link, .rt meta, .rt base, .rt svg, .rt math');
      const attrs = [];
      for (const e of [...body.querySelectorAll('.rt *')].filter((x) => !x.closest('.rt-ext, .rt-imgerr'))) for (const a of e.attributes) {
        if (/^on/i.test(a.name)) attrs.push(e.tagName + ' ' + a.name);
        if (/^(href|src|action|formaction|xlink:href)$/i.test(a.name)) attrs.push(e.tagName + ' ' + a.name + '=' + a.value);
        if (a.name === 'style' && /url\\(|expression|position\\s*:\\s*fixed|z-index/i.test(a.value)) attrs.push(e.tagName + ' style=' + a.value);
      }
      const links = [...body.querySelectorAll('.rt-link')].map((a) => a.getAttribute('data-rt-href'));
      // 外部圖片的提示與按鈕是面板自己加的（不是工項內容），不列入檢查
      return { bad: [...bad].filter((e) => !e.closest('.rt-ext, .rt-imgerr')).map((e) => e.tagName), attrs, xss: window.__xss || null, csp: window.__csp, links, text: body.textContent };`);
    assert.deepEqual(r.bad, [], `不應有危險元素：${r.bad}`);
    assert.deepEqual(r.attrs.filter((a) => !/^IMG src=blob:/.test(a)), [], `不應有事件屬性或網址屬性：${r.attrs}`);
    assert.equal(r.xss, null, '沒有任何程式碼被執行');
    assert.deepEqual(r.csp, [], `沒有 CSP 違規（代表沒有嘗試載入外部資源）：${r.csp}`);
    assert.deepEqual(r.links, ['https://example.com/ok'], `只保留安全的 http(s) 連結：${r.links}`);
    assert.match(r.text, /正常文字 粗體 斜體 底線/);
    const fixed = await page.eval(`return [...document.querySelectorAll('#detail-body *')].some((e) => getComputedStyle(e).position === 'fixed');`);
    assert.equal(fixed, false, '沒有元素能覆蓋整個畫面');
    await shot('p4-03-xss-sanitized');
  });

  await step('內文連結：外部連結交給 Orca 開啟，工項連結在外掛內開啟並可返回（保留捲動位置）', async () => {
    await openItem(9001);
    await page.eval(`window.__opened = [];`);
    await page.eval(`[...document.querySelectorAll('#detail-body .rt-link')].find((a) => a.textContent === '結帳規格').click();`);
    await page.eval(`[...document.querySelectorAll('#detail-body .rt-link')].find((a) => a.textContent === '聯絡 QA').click();`);
    assert.deepEqual(await page.eval(`return window.__opened;`), ['https://example.com/checkout-spec', 'mailto:qa@example.com']);
    await page.eval(`document.querySelector('#content').scrollTop = 260;`);
    await sleep(100);
    await page.eval(`[...document.querySelectorAll('#detail-body .rt-link')].find((a) => a.textContent.startsWith('#9002')).click();`);
    await page.waitFor(`document.querySelector('#detail-header-id').textContent === '#9002'`, { label: '開啟 #9002' });
    await detailReady();
    assert.equal(await text('#detail-trail'), '#9001#9002');
    assert.ok(!(await page.eval(`return document.querySelector('#btn-detail-up').classList.contains('hidden');`)));
    await shot('p4-04-nav-trail');
    await page.click('#btn-detail-up');
    await page.waitFor(`document.querySelector('#detail-header-id').textContent === '#9001'`, { label: '回到 #9001' });
    await sleep(150);
    const top = await page.eval(`return document.querySelector('#content').scrollTop;`);
    assert.ok(Math.abs(top - 260) < 4, `返回後保留捲動位置（${top}）`);
    assert.ok(await page.eval(`return document.querySelector('#detail-trail').classList.contains('hidden');`), '回到第一層時隱藏路徑');
  });

  await step('關聯：分組顯示類型／編號／標題／狀態／指派，無權限與不存在的工項清楚標示；循環關聯不會無限堆疊', async () => {
    await openItem(9001);
    await page.waitFor(`document.querySelectorAll('#detail-body .rel-row:not(.is-loading)').length >= 5`, { label: '關聯載入', timeout: 15000 });
    const rel = await page.eval(`return [...document.querySelectorAll('#detail-body .rel-group')].map((g) => ({ label: g.querySelector('.rel-label').textContent, rows: [...g.querySelectorAll('.rel-row')].map((r) => r.textContent.replace(/\\s+/g, ' ').trim()) }));`);
    const labels = rel.map((g) => g.label);
    assert.deepEqual(labels, ['上層工項（Parent）（1）', '子工項（Child）（1）', '相關工項（Related）（1）', '前置工項（Predecessor）（1）', '重複工項（Duplicate）（1）'], labels.join('|'));
    assert.match(rel[0].rows[0], /#9003\s*結帳流程改版/);
    assert.match(rel[0].rows[0], /作用中/);
    assert.match(rel[3].rows[0], /#9005\s*無法存取/);
    assert.match(rel[4].rows[0], /#99999\s*無法存取/);
    await page.eval(`document.querySelector('#detail-body .dsec[data-key="relations"]').scrollIntoView();`);
    await sleep(100);
    await shot('p4-05-relations');
    // 9001 → 9003（上層）→ 9001（子工項，循環）：回到第一層，不會變成 9001 > 9003 > 9001
    await page.eval(`[...document.querySelectorAll('#detail-body .rel-open')].find((b) => b.textContent.includes('#9003')).click();`);
    await page.waitFor(`document.querySelector('#detail-header-id').textContent === '#9003'`);
    await detailReady();
    assert.ok(await page.eval(`return [...document.querySelectorAll('#detail-body .dsec-title')].some((e) => e.textContent === '驗收條件');`), 'Feature 顯示驗收條件');
    await page.waitFor(`document.querySelectorAll('#detail-body .rel-open').length >= 2`, { label: '9003 關聯', timeout: 15000 });
    await page.eval(`[...document.querySelectorAll('#detail-body .rel-open')].find((b) => b.textContent.includes('#9002')).click();`);
    await page.waitFor(`document.querySelector('#detail-header-id').textContent === '#9002'`);
    await detailReady();
    assert.equal(await text('#detail-trail'), '#9001#9003#9002');
    await page.waitFor(`document.querySelectorAll('#detail-body .rel-open').length >= 2`, { label: '9002 關聯', timeout: 15000 });
    await page.eval(`[...document.querySelectorAll('#detail-body .rel-open')].find((b) => b.textContent.includes('#9001')).click();`);
    await page.waitFor(`document.querySelector('#detail-header-id').textContent === '#9001'`);
    assert.ok(await page.eval(`return document.querySelector('#detail-trail').classList.contains('hidden');`), '循環回到 #9001 時路徑回到第一層');
    // 上層路徑的連結也在外掛內開啟
    await page.waitFor(`document.querySelector('#detail-parents .parent-link')`, { label: '上層路徑', timeout: 10000 });
    await page.eval(`window.__opened = []; document.querySelector('#detail-parents .parent-link').click();`);
    await page.waitFor(`document.querySelector('#detail-header-id').textContent === '#9003'`);
    assert.deepEqual(await page.eval(`return window.__opened;`), [], '上層連結不再開啟瀏覽器');
    // 「在瀏覽器開啟原始工項」
    await page.click('#btn-detail-open');
    assert.equal((await page.eval(`return window.__opened;`)).length, 1);
    await page.click('#btn-close-detail');
    await clearSearch();
  });

  await step('附件：名稱／圖示／大小、單檔下載、同名檔案批次 ZIP、失敗重試、可執行檔被阻擋、使用者操作過期時改為再按一次', async () => {
    await openItem(9001);
    const rows = await page.eval(`return [...document.querySelectorAll('#detail-body .att')].map((r) => ({ name: r.querySelector('.att-name').textContent, title: r.querySelector('.att-name').title, meta: r.querySelector('.att-meta').textContent, icon: r.querySelector('.att-icon').className, invalid: r.classList.contains('is-invalid') }));`);
    assert.deepEqual(rows.map((r) => r.name), ['screenshot.png', 'diagram.png', 'server.log', 'server.log', '規格書.pdf', 'tools.zip', 'setup.exe', 'missing.png', '外部附件.png']);
    assert.match(rows[0].meta, /KB|MB/);
    assert.match(rows[0].icon, /k-image/);
    assert.match(rows[4].icon, /k-pdf/);
    assert.match(rows[2].title, /伺服器紀錄/, '長名稱與說明以 tooltip 顯示');
    assert.ok(rows[8].invalid, '不在目前 Collection 的附件停用');
    await page.eval(`document.querySelector('#detail-body .dsec[data-key="attachments"]').scrollIntoView();`);
    await sleep(100);
    await shot('p4-06-attachments');

    const row = (name, nth = 0) => `[...document.querySelectorAll('#detail-body .att')].filter((r) => r.querySelector('.att-name').textContent === ${JSON.stringify(name)})[${nth}]`;
    // 單檔下載
    await page.eval(`window.__saved = []; ${row('server.log')}.querySelector('.att-dl').click();`);
    await page.waitFor(`(window.__saved || []).length === 1`, { label: '儲存 server.log', timeout: 15000 });
    let s = await saved();
    assert.equal(s[0].name, 'server.log');
    assert.equal(s[0].size, A.log1.size);
    // 批次：兩個同名 server.log ＋ diagram.png → ZIP，名稱自動編號
    await page.eval(`${row('server.log', 0)}.querySelector('.att-check').click(); ${row('server.log', 1)}.querySelector('.att-check').click(); ${row('diagram.png')}.querySelector('.att-check').click();`);
    assert.match(await text('#detail-body .att-batch'), /下載所選（3）為 ZIP/);
    await page.eval(`window.__saved = []; document.querySelector('#detail-body .att-batch').click();`);
    await page.waitFor(`(window.__saved || []).length === 1`, { label: '儲存 ZIP', timeout: 20000 });
    s = await saved();
    assert.equal(s[0].name, 'Bug-9001-附件.zip');
    assert.deepEqual(s[0].head.slice(0, 2), [0x50, 0x4b], 'ZIP 檔頭');
    await sleep(100);
    assert.match(await page.eval(`return ${row('server.log', 1)}.querySelector('.att-status').textContent;`), /server \(2\)\.log/, '同名檔案在 ZIP 中自動編號，不互相覆蓋');
    await shot('p4-07-batch-zip');
    // 失敗與重試
    await page.eval(`${row('missing.png')}.querySelector('.att-dl').click();`);
    await page.waitFor(`${row('missing.png')}.querySelector('.att-status.is-error')`, { label: '下載失敗', timeout: 15000 });
    assert.match(await page.eval(`return ${row('missing.png')}.querySelector('.att-status').textContent;`), /下載失敗.*重試/);
    control.attachFail = 1; // 第一次 500、重試成功
    await page.eval(`window.__saved = []; ${row('diagram.png')}.querySelector('.att-dl').click();`);
    await page.waitFor(`(window.__saved || []).length === 1 || ${row('diagram.png')}.querySelector('.att-status.is-error')`, { label: 'diagram 下載', timeout: 15000 });
    if (!(await saved()).length) {
      await page.eval(`${row('diagram.png')}.querySelector('.att-status .btn').click();`);
      await page.waitFor(`(window.__saved || []).length === 1`, { label: '重試後儲存', timeout: 15000 });
    }
    // 可執行檔：Orca 拒絕儲存，顯示原因
    await page.eval(`window.__saveMode = 'blocked'; ${row('setup.exe')}.querySelector('.att-dl').click();`);
    await page.waitFor(`${row('setup.exe')}.querySelector('.att-status.is-error')`, { label: 'exe 被阻擋', timeout: 15000 });
    assert.match(await page.eval(`return ${row('setup.exe')}.querySelector('.att-status').textContent;`), /不允許外掛儲存可執行的檔案類型/);
    // 使用者操作過期：改顯示「儲存」按鈕，再按一次即可存檔
    await page.eval(`window.__saveMode = 'gesture'; window.__saved = []; ${row('tools.zip')}.querySelector('.att-dl').click();`);
    await page.waitFor(`${row('tools.zip')}.querySelector('.att-status .btn')`, { label: '顯示儲存按鈕', timeout: 15000 });
    assert.match(await page.eval(`return ${row('tools.zip')}.querySelector('.att-status').textContent;`), /請按「儲存」/);
    await page.eval(`${row('tools.zip')}.querySelector('.att-status .btn').click();`);
    await page.waitFor(`(window.__saved || []).length === 1`, { label: '再按一次後儲存', timeout: 15000 });
    // 取消儲存
    await page.eval(`window.__saveMode = 'cancelled'; ${row('規格書.pdf')}.querySelector('.att-dl').click();`);
    await page.waitFor(`/已取消儲存/.test(${row('規格書.pdf')}.querySelector('.att-status').textContent)`, { label: '取消', timeout: 15000 });
    await page.eval(`window.__saveMode = 'saved';`);
    // PDF 預覽改在瀏覽器開啟（面板 CSP 不允許 iframe／object）
    await page.eval(`window.__opened = []; ${row('規格書.pdf')}.querySelector('.att-preview').click();`);
    assert.match((await page.eval(`return window.__opened;`))[0], /_apis\/wit\/attachments\/.*download=true|_apis\/wit\/attachments\//);
    // 文字預覽：以純文字顯示（不執行內容中的 <script>）
    await page.eval(`${row('server.log')}.querySelector('.att-preview').click();`);
    await page.waitFor(`document.querySelector('.tv') && !document.querySelector('.tv').classList.contains('hidden')`, { label: '文字預覽', timeout: 15000 });
    assert.match(await text('.tv-pre'), /第 400 行 <script>alert\(1\)<\/script>/);
    assert.equal(await page.eval(`return document.querySelectorAll('.tv-pre *').length;`), 0, '文字預覽沒有任何 HTML 元素');
    await shot('p4-08-text-preview');
    await page.eval(`document.querySelector('.tv').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));`);
    assert.ok(await page.eval(`return document.querySelector('.tv').classList.contains('hidden');`));
    assert.equal(await page.eval(`return window.__xss || null;`), null);
  });

  await step('圖片預覽：放大、縮小、滾輪縮放、拖曳、適合視窗、100%、比例顯示、上一張／下一張、下載、Esc 關閉', async () => {
    await openItem(9001);
    await page.waitFor(`document.querySelector('.rt-imgbox.is-tfs.is-loaded')`, { label: '內嵌圖片', timeout: 20000 });
    const renders = await page.eval(`window.__renders = 0; new MutationObserver((m) => { window.__renders += m.length; }).observe(document.querySelector('#detail-body'), { childList: true, subtree: true }); return 0;`);
    await page.eval(`document.querySelector('.rt-imgbox.is-tfs.is-loaded').click();`);
    await page.waitFor(`document.querySelector('.iv') && !document.querySelector('.iv').classList.contains('hidden') && !document.querySelector('.iv-img').classList.contains('hidden')`, { label: '預覽開啟', timeout: 15000 });
    await sleep(100);
    let st = await ivState();
    assert.equal(st.name, 'step1-畫面.png');
    assert.equal(st.count, '1 / 2', '內文中的 TFS 圖片與 data: 圖片可切換');
    const fit = st.scale;
    assert.ok(fit > 0 && fit <= 1, `適合視窗 ${fit}`);
    assert.equal(st.zoom, `${Math.round(fit * 100)}%`);
    await shot('p4-09-viewer-fit');
    await key('+');
    await sleep(60);
    st = await ivState();
    assert.ok(Math.abs(st.scale - fit * 1.25) < 0.01, `放大 ${st.scale}`);
    await key('-');
    await sleep(60);
    assert.ok(Math.abs((await ivState()).scale - fit) < 0.01, '縮小');
    // 滾輪：以游標位置為中心放大
    const box = await page.eval(`const r = document.querySelector('.iv-stage').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
    await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: box.x + 40, y: box.y + 20, deltaX: 0, deltaY: -400 });
    await sleep(80);
    st = await ivState();
    assert.ok(st.scale > fit * 1.5, `滾輪放大 ${st.scale}`);
    // 拖曳移動
    await key('1');
    await sleep(60);
    st = await ivState();
    assert.equal(st.zoom, '100%');
    await mouse('mousePressed', box.x, box.y);
    await mouse('mouseMoved', box.x - 60, box.y - 30);
    await mouse('mouseMoved', box.x - 120, box.y - 50);
    await mouse('mouseReleased', box.x - 120, box.y - 50);
    await sleep(80);
    const moved = await ivState();
    assert.ok(moved.x < st.x - 50, `拖曳移動 ${st.x} → ${moved.x}`);
    await shot('p4-10-viewer-zoom');
    await key('0');
    await sleep(60);
    assert.ok(Math.abs((await ivState()).scale - fit) < 0.01, '適合視窗');
    // 下一張（data: 圖片）、上一張
    await key('ArrowRight');
    await page.waitFor(`document.querySelector('.iv-count').textContent === '2 / 2' && !document.querySelector('.iv-img').classList.contains('hidden')`, { label: '下一張' });
    await key('ArrowLeft');
    await page.waitFor(`document.querySelector('.iv-count').textContent === '1 / 2'`, { label: '上一張' });
    // 下載原圖
    await page.eval(`window.__saved = []; [...document.querySelectorAll('.iv-btn')].find((b) => b.title === '下載原始圖片').click();`);
    await page.waitFor(`(window.__saved || []).length === 1`, { label: '下載原圖', timeout: 10000 });
    assert.equal((await saved())[0].size, A.inline.size, '下載的是原始檔案');
    assert.equal(await page.eval(`return window.__renders;`), 0, '縮放與拖曳不會重新繪製詳情頁');
    await key('Escape');
    assert.ok(await page.eval(`return document.querySelector('.iv').classList.contains('hidden');`), 'Esc 關閉');
    // 附件圖片預覽（screenshot.png 1600×900）
    await page.eval(`[...document.querySelectorAll('#detail-body .att')].find((r) => r.querySelector('.att-name').textContent === 'screenshot.png').querySelector('.att-preview').click();`);
    await page.waitFor(`!document.querySelector('.iv').classList.contains('hidden') && !document.querySelector('.iv-img').classList.contains('hidden')`, { label: '附件預覽', timeout: 15000 });
    st = await ivState();
    assert.equal(st.name, 'screenshot.png');
    assert.equal(st.count, '1 / 3', '附件中的圖片（含下載失敗的 missing.png）可切換');
    await shot('p4-11-viewer-attachment');
    await key('Escape');
    void renders;
  });

  await step('大量與超大圖片：延遲載入（同時最多 3 張）、不阻擋文字、不產生水平捲動', async () => {
    await openItem(9011);
    const first = await page.eval(`return { boxes: document.querySelectorAll('.rt-imgbox.is-tfs').length, text: document.querySelector('#detail-body .rt').textContent.includes('第 24 張') };`);
    assert.equal(first.boxes, 25);
    assert.ok(first.text, '文字立即顯示，不等圖片');
    await sleep(1500);
    const early = await page.eval(`return document.querySelectorAll('.rt-imgbox.is-tfs.is-loaded').length;`);
    assert.ok(early < 25, `只載入可視範圍附近的圖片（${early}/25）`);
    const t0 = Date.now();
    for (let i = 0; i < 40; i++) {
      await page.eval(`document.querySelector('#content').scrollTop += 600;`);
      await sleep(120);
    }
    await page.waitFor(`document.querySelectorAll('.rt-imgbox.is-tfs.is-loaded').length === 25`, { label: '全部載入', timeout: 60000 });
    console.log(`    （捲動後 25 張圖片載入完成：${Date.now() - t0}ms，含捲動時間）`);
    const g = await page.eval(`const c = document.querySelector('#content'); const w = document.querySelector('#detail-body .rt').clientWidth; return { sw: c.scrollWidth, cw: c.clientWidth, maxImg: Math.max(...[...document.querySelectorAll('.rt-imgbox')].map((b) => b.getBoundingClientRect().width)), w };`);
    assert.ok(g.sw <= g.cw + 1, '沒有水平捲動');
    assert.ok(g.maxImg <= g.w, `圖片不超過內容寬度（${g.maxImg} ≤ ${g.w}）`);
    await page.eval(`document.querySelector('#content').scrollTop = 0;`);
    await sleep(200);
    await shot('p4-12-many-images');
    const stats = await rpc('cache.stats');
    assert.ok(stats.temp, '暫存統計');
    console.log(`    （Worker 暫存：${JSON.stringify(stats.temp)}）`);
  });

  await step('討論：作者、時間、編輯時間、HTML 安全、留言圖片、排序切換、分頁載入', async () => {
    await openItem(9001);
    await openSection('comments');
    await page.waitFor(`document.querySelectorAll('#detail-body .cm').length === 4`, { label: '討論載入', timeout: 15000 });
    const list = await page.eval(`return [...document.querySelectorAll('#detail-body .cm')].map((c) => ({ who: c.querySelector('.cm-who').textContent, time: c.querySelector('.cm-time').title, edited: c.querySelector('.cm-edited')?.title || '', text: c.querySelector('.rt').textContent }));`);
    assert.equal(list[0].who, ME.displayName, '預設由新到舊');
    assert.match(list[2].edited, /編輯時間/);
    assert.equal(await page.eval(`return document.querySelectorAll('#detail-body .cm script, #detail-body .cm [onerror]').length;`), 0);
    assert.equal(await page.eval(`return document.querySelector('#detail-body .cm .rt-imgbox').classList.contains('is-loaded');`), false, '留言圖片在捲動到附近前不下載');
    await page.eval(`document.querySelector('#detail-body .dsec[data-key="comments"]').scrollIntoView();`);
    await page.waitFor(`document.querySelector('#detail-body .cm .rt-imgbox.is-loaded')`, { label: '留言圖片', timeout: 15000 });
    assert.equal(await page.eval(`return window.__xss || null;`), null);
    await shot('p4-13-comments');
    await page.eval(`document.querySelector('#detail-body .cm-sort').click();`);
    await page.waitFor(`document.querySelector('#detail-body .cm .cm-who')?.textContent === ${JSON.stringify(PEOPLE[1].displayName)}`, { label: '由舊到新' });
    await page.eval(`document.querySelector('#detail-body .cm-sort').click();`);
    await page.waitFor(`document.querySelector('#detail-body .cm .cm-who')?.textContent === ${JSON.stringify(ME.displayName)}`, { label: '由新到舊' });
    // 63 則：先 50 則，再載入更多
    await openItem(9004);
    await openSection('comments');
    await page.waitFor(`document.querySelectorAll('#detail-body .cm').length === 50`, { label: '第一頁', timeout: 15000 });
    assert.equal(await text('#detail-body .dsec[data-key="comments"] .dsec-count'), '63');
    await page.eval(`document.querySelector('#detail-body .cm-foot .btn').click();`);
    await page.waitFor(`document.querySelectorAll('#detail-body .cm').length === 63`, { label: '載入更多', timeout: 15000 });
    assert.ok(await page.eval(`return [...document.querySelectorAll('#detail-body .dsec-title')].some((e) => e.textContent === '驗收條件');`), '需求顯示驗收條件');
  });

  await step('背景更新：保留捲動位置與區塊展開狀態，內容變更時更新畫面', async () => {
    await openItem(9001);
    // 收合「系統資訊」，捲到中段
    await page.eval(`document.querySelector('#detail-body .dsec[data-key="rich:Microsoft.VSTS.TCM.SystemInfo"] .dsec-toggle').click();`);
    await page.eval(`document.querySelector('#content').scrollTop = 420;`);
    await sleep(100);
    const it = h.tfs.items.find((i) => i.id === 9001);
    it.reproSteps += '<p>（背景更新新增的一行）</p>';
    it.changed = new Date().toISOString();
    await page.click('#btn-detail-refresh');
    await page.waitFor(`document.querySelector('#detail-body').textContent.includes('背景更新新增的一行')`, { label: '更新內容', timeout: 15000 });
    await detailReady();
    const st = await page.eval(`return { top: document.querySelector('#content').scrollTop, sys: document.querySelector('#detail-body .dsec[data-key="rich:Microsoft.VSTS.TCM.SystemInfo"]').classList.contains('is-collapsed') };`);
    assert.ok(Math.abs(st.top - 420) < 4, `保留捲動位置（${st.top}）`);
    assert.ok(st.sys, '保留收合狀態');
    // 內容相同時不重新繪製
    const n = await page.eval(`window.__m = 0; new MutationObserver((m) => { window.__m += m.length; }).observe(document.querySelector('#detail-body'), { childList: true, subtree: true }); return 0;`);
    await page.click('#btn-detail-refresh');
    await detailReady();
    await sleep(200);
    assert.equal(await page.eval(`return window.__m;`), n, '內容相同時不重繪');
    await page.eval(`document.querySelector('#detail-body .dsec[data-key="rich:Microsoft.VSTS.TCM.SystemInfo"] .dsec-toggle').click();`);
  });

  await step('快取優先：重新開啟時先顯示同一身分的詳情快取，再於背景更新', async () => {
    await page.click('#btn-close-detail');
    h.state.delay = (req, url) => (/workitems\/9001\?/i.test(url) ? 2500 : 0);
    await openItem(9002).catch(() => {});
    await page.click('#btn-close-detail');
    await page.eval(`const i = document.querySelector('#search-input'); i.value = '#9001'; i.dispatchEvent(new InputEvent('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));`);
    await settle();
    await page.click('.wi[data-id="9001"]');
    const t0 = Date.now();
    await page.waitFor(`document.querySelector('#detail-body .dsec[data-key="rich:System.Description"]')`, { label: '快取內容', timeout: 5000 });
    const shown = Date.now() - t0;
    assert.ok(shown < 2000, `先顯示快取（${shown}ms，網路延遲 2500ms）`);
    assert.match(await text('#detail-sync'), /正在更新/);
    await shot('p4-14-cache-first');
    await detailReady();
    assert.match(await text('#detail-sync'), /已更新/);
  });

  await step('權限撤銷（403）與刪除（404）：移除該工項快取、從清單移除、顯示明確訊息', async () => {
    const it = h.tfs.items.find((i) => i.id === 9002);
    await openItem(9002);
    it.forbidden = true;
    await page.click('#btn-detail-refresh');
    await page.waitFor(`/沒有權限讀取工項 #9002/.test(document.querySelector('#detail-body').textContent)`, { label: '403 訊息', timeout: 15000 });
    assert.equal(await page.eval(`return document.querySelectorAll('#detail-body .dsec').length;`), 0, '不再顯示快取內容');
    await shot('p4-15-revoked-403');
    const peek = await rpc('tfs.getWorkItemDetail', { id: 9002, cacheOnly: true });
    assert.equal(peek.item, null, '詳情快取已移除');
    await page.click('#btn-close-detail');
    assert.equal(await page.eval(`return Boolean(document.querySelector('.wi[data-id="9002"]'));`), false, '清單移除該工項');
    it.forbidden = false;
    // 404：工項被刪除
    await openItem(9006);
    const idx = h.tfs.items.findIndex((i) => i.id === 9006);
    const [removed] = h.tfs.items.splice(idx, 1);
    await page.click('#btn-detail-refresh');
    await page.waitFor(`/找不到工項 #9006/.test(document.querySelector('#detail-body').textContent)`, { label: '404 訊息', timeout: 15000 });
    h.tfs.items.splice(idx, 0, removed);
    await page.click('#btn-close-detail');
    await clearSearch();
  });

  await step('驗證失敗（401）：停止顯示快取內容；恢復後可重新載入', async () => {
    await openItem(9001);
    control.authFail = true;
    await page.click('#btn-detail-refresh');
    await page.waitFor(`/驗證失敗/.test(document.querySelector('#detail-body').textContent)`, { label: '401 訊息', timeout: 15000 });
    assert.equal(await page.eval(`return document.querySelectorAll('#detail-body .dsec').length;`), 0, '不顯示快取內容');
    assert.equal(await page.eval(`return document.querySelectorAll('img[src^="blob:"]').length;`), 0, '圖片已釋放');
    const peek = await rpc('tfs.getWorkItemDetail', { id: 9001, cacheOnly: true });
    assert.equal(peek.item, null, `驗證失敗後不提供快取（${peek.reason}）`);
    await shot('p4-16-auth-failed');
    control.authFail = false;
    await page.click('#btn-detail-refresh');
    await page.waitFor(`document.querySelector('#detail-body .dsec')`, { label: '恢復', timeout: 15000 });
  });

  await step('切換身分（同一組設定登入成不同使用者）：不顯示前一個身分的詳情快取與圖片', async () => {
    await openItem(9001);
    await page.click('#btn-close-detail');
    control.userId = 'guid-other-user';
    await h.restartWorker();
    await openPanel();
    const peek = await rpc('tfs.getWorkItemDetail', { id: 9001, cacheOnly: true });
    assert.equal(peek.item, null, `新身分沒有舊身分的快取（${peek.reason}）`);
    const blob = await rpc('cache.stats').then((s) => s.temp);
    assert.equal(blob.entries, 0, '暫存圖片不跨身分');
    control.userId = undefined;
    await h.restartWorker();
    await openPanel();
  });

  await step('其他類型：Task、Feature、需求、自訂類型（維運工單＋自訂 HTML 欄位）都能顯示', async () => {
    for (const [id, expect] of [[9002, /說明/], [9003, /驗收條件/], [9004, /驗收條件/], [9006, /業務影響說明/]]) {
      await openItem(id);
      const titles = await page.eval(`return [...document.querySelectorAll('#detail-body .dsec-title')].map((e) => e.textContent).join(',');`);
      assert.match(titles, expect, `#${id}：${titles}`);
    }
    await shot('p4-17-custom-type');
    await page.click('#btn-close-detail');
    await clearSearch();
  });

  await step('淺色主題與窄側邊欄（300px）：內容、表格、圖片與預覽可讀且不溢出', async () => {
    await openPanel({ theme: 'light' });
    await openItem(9001);
    await page.waitFor(`document.querySelector('.rt-imgbox.is-tfs.is-loaded')`, { label: '圖片', timeout: 20000 });
    // 原本黑色的字在淺色主題保持黑色系，在深色主題會被調亮（另見深色截圖）
    await page.eval(`document.querySelector('#content').scrollTop = 0;`);
    await shot('p4-18-bug-detail-light');
    await page.eval(`document.querySelector('.rt-imgbox.is-tfs.is-loaded').click();`);
    await page.waitFor(`!document.querySelector('.iv-img').classList.contains('hidden')`, { label: '預覽', timeout: 10000 });
    await shot('p4-19-viewer-light');
    await key('Escape');
    await openPanel({ width: 300, theme: 'dark' });
    await openItem(9001);
    const g = await page.eval(`const c = document.querySelector('#content'); return { sw: c.scrollWidth, cw: c.clientWidth };`);
    assert.ok(g.sw <= g.cw + 1, `窄寬度沒有水平捲動（${g.sw}/${g.cw}）`);
    await shot('p4-20-narrow-300');
    await page.eval(`document.querySelector('#detail-body .dsec[data-key="attachments"]').scrollIntoView();`);
    await sleep(100);
    await shot('p4-21-narrow-attachments');
  });

  await step('深色主題：原本黑色的文字自動調亮（對比足夠）', async () => {
    await openPanel({ theme: 'dark' });
    await openItem(9001);
    const c = await page.eval(`const f = [...document.querySelectorAll('#detail-body .rt *')].find((e) => e.textContent.startsWith('原本是黑色的字')); return getComputedStyle(f).color;`);
    const [r, g, b] = c.match(/\d+/g).map(Number);
    assert.ok(r + g + b > 300, `深色主題下的文字顏色 ${c}`);
  });

  await step('返回清單：保留搜尋、捲動與展開狀態；圖片與暫存已釋放', async () => {
    await page.click('#btn-close-detail');
    await clearSearch();
    await settle();
    await page.eval(`document.querySelector('#content').scrollTop = 900;`);
    await sleep(150);
    await page.eval(`document.querySelectorAll('.wi')[12].click();`);
    await page.waitFor(`!document.querySelector('#view-detail').classList.contains('hidden')`);
    await detailReady();
    await page.click('#btn-close-detail');
    await sleep(200);
    const top = await page.eval(`return document.querySelector('#content').scrollTop;`);
    assert.ok(Math.abs(top - 900) < 4, `保留清單捲動（${top}）`);
    assert.equal(await page.eval(`return document.querySelectorAll('img[src^="blob:"]').length;`), 0, '面板中的圖片已釋放');
    await sleep(200);
    const temp = (await rpc('cache.stats')).temp;
    assert.equal(temp.entries, 0, `Worker 暫存已釋放：${JSON.stringify(temp)}`);
  });

  await step('本機快取：加密與 Windows 存取權限檢查', async () => {
    const st = await rpc('cache.stats', { checkAcl: true });
    console.log(`    （encryption=${JSON.stringify(st.encryption)} acl=${JSON.stringify(st.acl)}）`);
    assert.ok(st.encryption && st.encryption !== 'none', '快取已加密');
    if (process.platform === 'win32') assert.ok(st.acl && st.acl.restricted, '快取資料夾只有目前使用者與 SYSTEM 可存取');
    // 快取檔案內容不是明文
    const files = [];
    const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else files.push(p); } };
    walk(h.cacheDir);
    const leaked = files.filter((f) => !/meta\.json$/.test(f)).filter((f) => /結帳頁送出後畫面停住/.test(fs.readFileSync(f, 'utf8')));
    assert.deepEqual(leaked, [], '快取檔案中沒有明文工項內容');
  });

  await step('設定頁：顯示快取加密方式、資料夾權限與圖片暫存用量', async () => {
    await page.click('#btn-settings');
    await page.waitFor(`/AES-256-GCM/.test(document.querySelector('#cache-usage').textContent)`, { label: '快取狀態', timeout: 15000 });
    const t = await text('#cache-usage');
    assert.match(t, /DPAPI|金鑰檔/);
    if (process.platform === 'win32') assert.match(t, /只允許目前使用者與 SYSTEM 存取/);
    assert.match(t, /圖片與附件暫存/);
    await page.eval(`document.querySelector('#perf-section').scrollIntoView();`);
    await sleep(150);
    await shot('p4-23-settings-cache-security');
  });

  await step('頁面沒有 JavaScript 錯誤與 CSP 違規', async () => {
    assert.deepEqual(page.errors, []);
    assert.deepEqual(await page.eval(`return window.__csp;`), []);
  });

  // 舊版 TFS：沒有留言 API，改用更新紀錄
  await page.close(); page = null;
  await h.close();
  h = await startHarness({ items: [...demoItems(), ...phase4Items()], storageFile, control, attachments, commentsApi: false });
  for (const it of h.tfs.items) for (const c of it.comments || []) c.text = c.text.replaceAll('{base}', h.tfs.url);
  await openPanel();
  await step('舊版 TFS 沒有留言 API：改由歷程顯示討論並說明限制（不顯示假資料）', async () => {
    await openItem(9001);
    await openSection('comments');
    await page.waitFor(`document.querySelectorAll('#detail-body .cm').length === 4`, { label: '歷程討論', timeout: 15000 });
    assert.match(await text('#detail-body .dsec[data-key="comments"] .dnote'), /沒有留言 API.*無法顯示留言的編輯時間/);
    assert.equal(await page.eval(`return document.querySelectorAll('#detail-body .cm-edited').length;`), 0);
    assert.equal(await page.eval(`return window.__xss || null;`), null);
    await page.eval(`document.querySelector('#detail-body .dsec[data-key="comments"]').scrollIntoView();`);
    await sleep(100);
    await shot('p4-22-comments-updates-fallback');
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
fs.writeFileSync(path.join(OUT, 'results-phase4.json'), JSON.stringify(results, null, 2));
process.exit(passed === results.length ? 0 : 1);

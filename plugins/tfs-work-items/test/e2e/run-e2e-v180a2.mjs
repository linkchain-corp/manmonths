// v1.8.0-alpha.2 E2E（開發用）：AI 任務類型、自訂 Prompt、傳送模式（MCP 精簡／完整內容）、首次安裝與設定儲存。
// 真實 Worker ＋ 模擬 TFS ＋ Mock Orca Host ＋ 模擬 Orca CLI（test/fake-orca-cli.mjs）＋ 無頭 Chrome。
// 執行：node plugins/tfs-work-items/test/e2e/run-e2e-v180a2.mjs <截圖輸出資料夾>
// 這是模擬環境的自動化驗證：聊天、工作區與工項都是模擬資料，不等於在實際 Orca／TFS 中驗證（不會呼叫真實的 orca.exe）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHarness, demoItems } from './harness.mjs';
import { launchBrowser, sleep } from './cdp.mjs';

const OUT = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'tfs-wi-e2e-v180a2-shots'));
fs.mkdirSync(OUT, { recursive: true });
const results = [];
let h;
let browser;
let page;
let trace = '';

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
    try { await page?.screenshot(path.join(OUT, `FAIL-a2-${results.length}.png`)); } catch { /* ignore */ }
  } finally {
    h?.setOrcaState({ delayMs: 0, fail: {} });
  }
}

const shot = (name) => { trace = `截圖 ${name}`; return page.screenshot(path.join(OUT, `${name}.png`)); };
const settle = async () => {
  await sleep(400);
  await page.waitFor(`!document.querySelector('#btn-refresh').classList.contains('is-loading')`, { label: '查詢完成', timeout: 30000 });
};
const detailReady = () => page.waitFor(`!document.querySelector('#btn-detail-refresh').classList.contains('is-loading') && !document.querySelector('#dpanel-desc .dnote.is-loading')`, { label: '詳情載入完成', timeout: 30000 });
const cd = () => page.eval(`
  const r = document.querySelector('#chat-dispatch');
  const q = (s) => r.querySelector(s);
  return {
    mode: q('.cd-mode').value,
    task: q('.cd-task').value, tasks: [...q('.cd-task').options].map((o) => o.textContent),
    sendMode: q('.cd-sendmode button.active')?.dataset.mode || '',
    promptOpen: !q('.cd-prompt').classList.contains('hidden'), prompt: q('.cd-prompt-input').value,
    edited: !q('.cd-dot').classList.contains('hidden'), mcpNote: !q('.cd-mcp-note').classList.contains('hidden'),
    preview: q('.cd-preview').textContent, previewMeta: q('.cd-preview-meta').textContent,
    target: q('.cd-target-main').textContent, sendDisabled: q('.cd-send').disabled,
    status: q('.cd-status').textContent.trim(), statusKind: q('.cd-status').className, height: r.getBoundingClientRect().height
  };`);
const waitCd = (cond, label, timeout = 15000) => page.waitFor(`(() => { const r = document.querySelector('#chat-dispatch'); const q = (s) => r.querySelector(s); return ${cond}; })()`, { label, timeout });
const setMode = (v) => page.eval(`const s = document.querySelector('#chat-dispatch .cd-mode'); s.value = ${JSON.stringify(v)}; s.dispatchEvent(new Event('change', { bubbles: true }));`);
const setTask = (v) => page.eval(`const s = document.querySelector('#chat-dispatch .cd-task'); s.value = ${JSON.stringify(v)}; s.dispatchEvent(new Event('change', { bubbles: true }));`);
const setSendMode = (v) => page.eval(`document.querySelector('#chat-dispatch .cd-sendmode button[data-mode="${v}"]').click();`);
const typePrompt = (text) => page.eval(`const t = document.querySelector('#chat-dispatch .cd-prompt-input'); t.focus(); t.value = ${JSON.stringify(text)}; t.dispatchEvent(new InputEvent('input', { bubbles: true })); t.blur();`);
const targetReady = () => waitCd(`!/解析 Orca 專案中/.test(q('.cd-target-main').textContent) && !/偵測/.test(q('.cd-status').textContent) && q('.cd-task').options.length === 6`, '派送區就緒');
const previewHas = (re, label) => waitCd(`${re}.test(q('.cd-preview').textContent) && !q('.cd-preview').classList.contains('is-loading')`, label);
const sendAndWait = async () => {
  await page.click('#chat-dispatch .cd-send');
  await waitCd(`q('.cd-status').classList.contains('is-ok') || q('.cd-status').classList.contains('is-error')`, '傳送完成', 30000);
  const s = await cd();
  assert.ok(/is-ok/.test(s.statusKind), `傳送成功：${s.status}`);
  return s;
};

async function openPanel({ width = 420, height = 900, theme = 'dark', waitList = true } = {}) {
  if (page) page.close();
  page = await browser.newPage();
  await page.setViewport(width, height);
  await page.goto(`${h.url}?theme=${theme}&csp=1`);
  if (!waitList) { await sleep(800); return; }
  await page.waitFor(`/^(共|已載入|未查詢|#|找不到|無法載入)/.test(document.querySelector('#list-count').textContent)`, { label: '清單載入', timeout: 30000 });
  await page.eval(`const t = [...document.body.children].find((e) => /模擬環境/.test(e.textContent) && e.style.position === 'fixed'); if (t) { t.style.bottom = 'auto'; t.style.top = '40px'; t.style.left = 'auto'; t.style.right = '6px'; }`);
  await settle();
}

async function openItem(id) {
  trace = `開啟 #${id}`;
  if (await page.eval(`return !document.querySelector('#view-detail').classList.contains('hidden');`)) await page.click('#btn-close-detail');
  await page.eval(`const i = document.querySelector('#search-input'); i.focus(); i.value = '#${id}'; i.dispatchEvent(new InputEvent('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));`);
  await settle();
  await page.waitFor(`document.querySelector('.wi[data-id="${id}"]')`, { label: `清單出現 #${id}`, timeout: 15000 });
  await page.click(`.wi[data-id="${id}"]`);
  await page.waitFor(`!document.querySelector('#view-detail').classList.contains('hidden')`);
  await detailReady();
  await targetReady();
}

async function openSettingsSection(id) {
  if (await page.eval(`return !document.querySelector('#view-detail').classList.contains('hidden');`)) await page.click('#btn-close-detail');
  await page.eval(`document.querySelector('#btn-settings').click();`);
  await page.waitFor(`!document.querySelector('#view-settings').classList.contains('hidden')`, { label: '設定頁' });
  await expand(id);
}
const expand = (id) => page.eval(`const b = document.querySelector('#${id} .fs-toggle'); if (b && b.getAttribute('aria-expanded') !== 'true') b.click(); document.querySelector('#${id}').scrollIntoView({ block: 'start' });`);

const noOverflow = () => page.eval(`
  const r = document.querySelector('#chat-dispatch'); const v = document.querySelector('#view-detail');
  return { cd: r.scrollWidth <= r.clientWidth + 1, view: v.scrollWidth <= v.clientWidth + 1, w: [r.scrollWidth, r.clientWidth] };`);

try {
  const items = demoItems();
  const shopItems = items.filter((i) => i.project === 'WebShop');
  const erpItems = items.filter((i) => i.project === 'ERP');
  const [A, A2] = shopItems;
  const [E1] = erpItems;
  const storageFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tfs-wi-e2e-a2-')), 'storage.json');
  // 1.10.0 起預設只準備草稿；這支腳本驗證直接送出流程，先開啟自動送出（草稿模式另見 run-e2e-v180.mjs 最後的步驟）
  fs.writeFileSync(storageFile, JSON.stringify({ 'chatDispatch.v1': { settings: { autoSubmit: true } } }));
  h = await startHarness({ items, storageFile });
  browser = await launchBrowser();

  // ---------------------------------------------------------------- 首次安裝
  await step('首次安裝：連線、專案名稱與 Prompt 範本在同一次「儲存設定」完成', async () => {
    const url = h.settings.tfsUrl;
    h.settings.tfsUrl = '';
    h.state.pat = null;
    await h.restartWorker();
    await openPanel({ waitList: false });
    await page.waitFor(`!document.querySelector('#view-settings').classList.contains('hidden')`, { label: '首次開啟顯示設定頁', timeout: 20000 });
    await page.eval(`
      const u = document.querySelector('#cfg-url'); u.value = ${JSON.stringify(url)}; u.dispatchEvent(new Event('input', { bubbles: true }));
      const p = document.querySelector('#cfg-pat'); p.value = 'first-install-pat'; p.dispatchEvent(new Event('input', { bubbles: true }));`);
    await page.click('#btn-test-conn');
    await page.waitFor(`document.querySelector('.alias-row[data-id="id-webshop"] .ar-input')`, { label: '專案清單', timeout: 20000 });
    await expand('alias-section');
    await page.eval(`const i = document.querySelector('.alias-row[data-id="id-webshop"] .ar-input'); i.value = '電商前台'; i.dispatchEvent(new Event('input', { bubbles: true }));`);
    await expand('prompt-section');
    await page.waitFor(`document.querySelector('#prompt-settings .ps-template')`, { label: 'Prompt 設定' });
    await page.eval(`const s = document.querySelector('#ps-task'); s.value = 'feature'; s.dispatchEvent(new Event('change', { bubbles: true }));`);
    await page.eval(`const t = document.querySelector('#prompt-settings .ps-template'); t.value = '首次安裝自訂：開發 {id}（{projectAlias}）'; t.dispatchEvent(new Event('input', { bubbles: true }));`);
    await shot('a2-01-first-install-before-save');
    await page.click('#btn-save-settings');
    await page.waitFor(`!document.querySelector('#view-list').classList.contains('hidden') && document.querySelector('#view-settings').classList.contains('hidden')`, { label: '儲存後回到清單', timeout: 30000 });
    await settle();
    assert.equal(h.settings.tfsUrl, url);
    assert.equal(h.state.pat, 'first-install-pat');
    const aliases = h.state.storage.get('projectAliases.v1');
    assert.deepEqual(aliases.entries.map((e) => [e.projectId, e.alias]), [['id-webshop', '電商前台']], '專案名稱與連線設定一起儲存');
    assert.equal(h.state.storage.get('chatDispatch.v1').settings.templates.feature, '首次安裝自訂：開發 {id}（{projectAlias}）');
    const banner = await page.eval(`return document.querySelector('#banner').classList.contains('hidden') ? '' : document.querySelector('#banner-text').textContent;`);
    assert.ok(!/失敗/.test(banner), `沒有錯誤：${banner}`);
    await shot('a2-02-first-install-saved');
  });

  await step('修改 Collection：舊 Collection 的名稱編輯不會寫入新的 Collection（捨棄並說明）', async () => {
    const url = h.settings.tfsUrl;
    await openSettingsSection('alias-section');
    await page.waitFor(`document.querySelector('.alias-row[data-id="id-erp"] .ar-input')`, { label: '專案清單' });
    await page.eval(`const i = document.querySelector('.alias-row[data-id="id-erp"] .ar-input'); i.value = '舊 Collection 的編輯'; i.dispatchEvent(new Event('input', { bubbles: true }));`);
    const other = url.replace('DefaultCollection', 'OtherCollection');
    await page.eval(`const u = document.querySelector('#cfg-url'); u.value = ${JSON.stringify(other)}; u.dispatchEvent(new Event('input', { bubbles: true }));`);
    await page.click('#btn-save-settings');
    await page.waitFor(`/Collection 已變更/.test(document.querySelector('#banner-text').textContent) && !document.querySelector('#banner').classList.contains('hidden')`, { label: '捨棄說明', timeout: 30000 });
    assert.equal(h.settings.tfsUrl, other);
    const entries = h.state.storage.get('projectAliases.v1').entries;
    assert.ok(!entries.some((e) => e.alias === '舊 Collection 的編輯'), '舊編輯沒有寫入');
    await shot('a2-03-collection-changed');
    // 改回原本的 Collection
    await openSettingsSection('conn-section');
    await page.eval(`const u = document.querySelector('#cfg-url'); u.value = ${JSON.stringify(url)}; u.dispatchEvent(new Event('input', { bubbles: true }));`);
    await page.click('#btn-save-settings');
    await page.waitFor(`document.querySelector('#view-settings').classList.contains('hidden')`, { label: '回到清單', timeout: 30000 });
    await settle();
  });

  // ---------------------------------------------------------------- 派送區
  await step('派送區：六種任務（預設一般聊天）、傳送模式預設完整內容、Prompt 預設收合，派送區保持精簡', async () => {
    await openPanel();
    await openItem(A.id);
    const s = await cd();
    assert.deepEqual(s.tasks, ['一般聊天', '功能開發', 'Bug 修正', '需求分析', '程式碼審查', '測試規劃']);
    assert.equal(s.task, 'chat');
    assert.equal(s.sendMode, 'full');
    assert.equal(s.promptOpen, false);
    assert.equal(s.mcpNote, false);
    assert.equal(s.mode, 'new-chat', 'alpha.1 的派送方式保留');
    assert.ok(s.height < 190, `派送區精簡（${s.height}px）`);
    await shot('a2-04-dispatch-default-dark');
  });

  await step('展開 Prompt：顯示範本與實際傳送內容預覽（完整內容附加工項資訊）', async () => {
    await page.click('#chat-dispatch .cd-prompt-toggle');
    await previewHas(`/Azure DevOps/`, '完整內容預覽');
    const s = await cd();
    assert.equal(s.promptOpen, true);
    assert.match(s.prompt, /^請先閱讀並理解工項 #\{id\}/);
    assert.ok(s.preview.startsWith(`請先閱讀並理解工項 #${A.id}「`), '預覽已替換變數');
    assert.match(s.preview, /- 專案：電商前台 \(WebShop\)/);
    assert.match(s.previewMeta, /聊天：多行/);
    await shot('a2-05-prompt-expanded-full');
  });

  await step('功能開發＋MCP 精簡＋臨時修改：預覽即實際送出內容，範本不變', async () => {
    await setTask('feature');
    await setSendMode('mcp');
    await previewHas(`/TFS MCP/`, 'MCP 預覽');
    let s = await cd();
    assert.equal(s.mcpNote, true, 'MCP 模式提示需安裝 TFS MCP');
    assert.ok(s.preview.startsWith(`首次安裝自訂：開發 ${A.id}（電商前台）`), `使用設定頁的自訂範本：${s.preview.slice(0, 40)}`);
    assert.ok(!/- 專案：/.test(s.preview), 'MCP 不附加詳細資訊');
    await shot('a2-06-feature-mcp');
    await typePrompt('臨時：請處理 {id}「{title}」，類型 {type}，專案 {project}');
    await previewHas(`/^臨時：請處理/`, '臨時修改預覽');
    s = await cd();
    assert.equal(s.edited, true, '顯示已修改標記');
    await shot('a2-07-temp-edit');
    const preview = s.preview;
    await sendAndWait();
    const st = h.orcaState();
    assert.equal(st.prompts.at(-1).prompt, preview, '送出的內容＝預覽');
    assert.match((await cd()).status, /功能開發、MCP 精簡、臨時 Prompt/);
    assert.equal(h.state.storage.get('chatDispatch.v1').settings.templates.feature, '首次安裝自訂：開發 {id}（{projectAlias}）', '臨時修改不影響範本');
    await shot('a2-08-sent-temp-prompt');
  });

  await step('Claude CLI＋Bug 修正（完整內容）、Codex CLI＋測試規劃（MCP）：終端機單行、只放進輸入框', async () => {
    await setMode('new-cli:claude');
    await setTask('bugfix');
    await setSendMode('full');
    await previewHas(`/終端機|Azure DevOps/`, '預覽');
    await waitCd(`/終端機：單行/.test(q('.cd-preview-meta').textContent)`, '終端機預覽');
    let s = await cd();
    assert.equal(s.edited, false, '換任務後臨時修改還原');
    assert.ok(!s.preview.includes('\n'));
    await sendAndWait();
    let sent = h.state.sentText.at(-1);
    assert.equal(sent.enter, false);
    assert.ok(!sent.text.includes('\n'));
    assert.match(sent.text, new RegExp(`^讀取工項 ${A.id} 並修正這個 Bug.*；Azure DevOps`));
    await setMode('new-cli:codex');
    await setTask('testplan');
    await setSendMode('mcp');
    await sendAndWait();
    sent = h.state.sentText.at(-1);
    assert.match(sent.text, new RegExp(`^讀取工項 ${A.id} 並規劃測試.*TFS MCP`));
    assert.equal(h.state.launched.at(-1).agent, 'codex');
    await shot('a2-09-codex-cli-mcp');
  });

  await step('既有聊天＋需求分析：Orca 直接送出；跨專案確認仍保留', async () => {
    await setMode('existing');
    await setTask('analysis');
    await waitCd(`!/讀取/.test(q('.cd-target-main').textContent) && !q('.cd-target').classList.contains('is-empty')`, '自動選聊天', 20000);
    await sendAndWait();
    assert.match(h.orcaState().sent.at(-1).text, new RegExp(`^讀取工項 ${A.id} 並進行需求分析`));
    await page.click('#chat-dispatch .cd-target');
    await waitCd(`q('.cd-item')`, '聊天清單');
    await page.eval(`[...document.querySelectorAll('#chat-dispatch .cd-scope button')].find((b) => b.textContent === '全部專案').click();`);
    await page.eval(`[...document.querySelectorAll('#chat-dispatch .cd-item')].find((i) => /ERP 報表匯出效能/.test(i.textContent)).click();`);
    const s = await cd();
    assert.equal(s.sendDisabled, true, '其他專案的聊天未確認前不能送出');
    await shot('a2-10-existing-cross-confirm');
  });

  await step('防重複：剛送過的同一對象幾秒內不重送；連點只送出一次', async () => {
    await setMode('new-chat');
    await page.click('#chat-dispatch .cd-send');
    await waitCd(`q('.cd-status').classList.contains('is-ok') || q('.cd-status').classList.contains('is-error')`, '結果', 30000);
    const dup = await cd();
    if (/is-error/.test(dup.statusKind)) assert.match(dup.status, /剛剛已傳送過/, 'alpha.1 的防重複仍有效');
    await sleep(4500);
    h.setOrcaState({ delayMs: 900 });
    const before = h.orcaState().launched || 0;
    await page.eval(`const b = document.querySelector('#chat-dispatch .cd-send'); b.click(); b.click(); b.click();`);
    await waitCd(`q('.cd-status').classList.contains('is-busy')`, '處理中');
    assert.equal((await cd()).sendDisabled, true, '傳送中停用按鈕');
    await waitCd(`q('.cd-status').classList.contains('is-ok')`, '傳送完成', 30000);
    assert.equal(h.orcaState().launched, before + 1);
  });

  await step('切換工項：臨時修改還原；任務與傳送模式沿用；重新開啟面板後記住', async () => {
    await typePrompt('只給這一筆的臨時內容 {id}');
    await openItem(E1.id);
    let s = await cd();
    assert.equal(s.edited, false);
    assert.equal(s.task, 'analysis');
    assert.equal(s.sendMode, 'mcp');
    assert.ok(!s.prompt.startsWith('只給這一筆'), '臨時修改不帶到其他工項');
    await openPanel();
    await openItem(A2.id);
    s = await cd();
    assert.deepEqual([s.task, s.sendMode], ['analysis', 'mcp'], '記住上次任務及傳送模式');
  });

  await step('設定頁：修改範本、還原預設、變更預設傳送模式；派送區立即套用', async () => {
    await setSendMode('full'); // 派送區目前記住「完整內容」，接著把預設改成 MCP 精簡
    await openSettingsSection('prompt-section');
    await page.waitFor(`document.querySelector('#prompt-settings .ps-template')`, { label: 'Prompt 設定' });
    await page.eval(`const s = document.querySelector('#ps-task'); s.value = 'feature'; s.dispatchEvent(new Event('change', { bubbles: true }));`);
    const custom = await page.eval(`return document.querySelector('#prompt-settings .ps-template').value;`);
    assert.equal(custom, '首次安裝自訂：開發 {id}（{projectAlias}）');
    await page.eval(`[...document.querySelectorAll('#prompt-settings button')].find((b) => b.textContent === '還原預設').click();`);
    const restored = await page.eval(`return document.querySelector('#prompt-settings .ps-template').value;`);
    assert.equal(restored, '讀取工項 {id} 並處理開發，如果需要開工作樹請開，主分支需要先提取後再開分支，有任何問題請先詢問我。');
    await page.eval(`const s = document.querySelector('#ps-task'); s.value = 'review'; s.dispatchEvent(new Event('change', { bubbles: true }));`);
    await page.eval(`const t = document.querySelector('#prompt-settings .ps-template'); t.value = '審查 {id}：{title}（{url}）'; t.dispatchEvent(new Event('input', { bubbles: true }));`);
    await page.eval(`document.querySelector('#prompt-settings .ps-mode button[data-mode="mcp"]').click();`);
    await page.eval(`document.querySelector('#prompt-section').scrollIntoView({ block: 'start' });`);
    await shot('a2-11-settings-prompts-dark');
    await page.click('#btn-save-settings');
    await page.waitFor(`document.querySelector('#view-settings').classList.contains('hidden')`, { label: '儲存完成', timeout: 30000 });
    await settle();
    const saved = h.state.storage.get('chatDispatch.v1');
    assert.deepEqual(Object.keys(saved.settings.templates), ['review'], '功能開發已還原預設（不保存）');
    assert.equal(saved.settings.defaultSendMode, 'mcp');
    await openItem(A.id);
    await setTask('review');
    let s = await cd();
    assert.equal(s.sendMode, 'mcp', '預設模式變更後立即套用');
    if (!s.promptOpen) await page.click('#chat-dispatch .cd-prompt-toggle');
    await previewHas(new RegExp(`^審查 ${A.id}：`).toString(), '新範本預覽');
    s = await cd();
    assert.match(s.preview, /（http/);
  });

  await step('淺色主題與窄側欄（300px）：Prompt 展開時不溢出', async () => {
    await openPanel({ theme: 'light' });
    await openItem(A.id);
    if (!(await cd()).promptOpen) await page.click('#chat-dispatch .cd-prompt-toggle');
    await previewHas(`/Azure DevOps|TFS MCP/`, '預覽');
    await shot('a2-12-light-prompt');
    await openSettingsSection('prompt-section');
    await page.waitFor(`document.querySelector('#prompt-settings .ps-template')`, { label: 'Prompt 設定' });
    await shot('a2-13-light-settings');
    for (const [w, theme] of [[300, 'dark'], [300, 'light'], [520, 'dark']]) {
      await openPanel({ width: w, theme });
      await openItem(A.id);
      if (!(await cd()).promptOpen) await page.click('#chat-dispatch .cd-prompt-toggle');
      await setSendMode('mcp');
      await previewHas(`/TFS MCP/`, '預覽');
      const o = await noOverflow();
      assert.ok(o.cd && o.view, `寬度 ${w}px 不溢出：${JSON.stringify(o)}`);
      await shot(`a2-14-width-${w}-${theme}`);
    }
  });
} catch (err) {
  console.error(err);
  results.push({ name: '執行環境', ok: false, error: err.message });
} finally {
  try { page?.close(); } catch { /* ignore */ }
  try { await browser?.close(); } catch { /* ignore */ }
  try { await h?.close(); } catch { /* ignore */ }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通過；截圖：${OUT}`);
fs.writeFileSync(path.join(OUT, 'results-v180a2.json'), JSON.stringify(results, null, 2));
process.exit(failed.length ? 1 : 0);

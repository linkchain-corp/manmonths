// v1.8.0 E2E（開發用）：傳送至聊天（新聊天、新 Claude／Codex CLI、既有聊天、專案對應、防重複、切換工項、主題與寬度）。
// 真實 Worker ＋ 模擬 TFS ＋ Mock Orca Host ＋ 模擬 Orca CLI（test/fake-orca-cli.mjs）＋ 無頭 Chrome。
// 執行：node plugins/tfs-work-items/test/e2e/run-e2e-v180.mjs <截圖輸出資料夾>
// 這是模擬環境的自動化驗證：聊天、工作區與工項都是模擬資料，不等於在實際 Orca／TFS 中驗證（不會呼叫真實的 orca.exe）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHarness, demoItems } from './harness.mjs';
import { launchBrowser, sleep } from './cdp.mjs';

const OUT = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'tfs-wi-e2e-v180-shots'));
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
    try { await page?.screenshot(path.join(OUT, `FAIL-v180-${results.length}.png`)); } catch { /* ignore */ }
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
    modes: [...q('.cd-mode').options].map((o) => ({ v: o.value, t: o.textContent, d: o.disabled })),
    agentHidden: q('.cd-agent').classList.contains('hidden'), agent: q('.cd-agent').value,
    target: q('.cd-target-main').textContent, src: q('.cd-target-src').textContent, warn: q('.cd-target').classList.contains('is-warn'),
    sendDisabled: q('.cd-send').disabled, sendText: q('.cd-send').textContent.trim(),
    status: q('.cd-status').textContent.trim(), statusKind: q('.cd-status').className,
    cross: !q('.cd-cross').classList.contains('hidden'), pop: !q('.cd-pop').classList.contains('hidden')
  };`);
const waitCd = (cond, label, timeout = 15000) => page.waitFor(`(() => { const r = document.querySelector('#chat-dispatch'); const q = (s) => r.querySelector(s); return ${cond}; })()`, { label, timeout });
const setMode = (v) => page.eval(`const s = document.querySelector('#chat-dispatch .cd-mode'); s.value = ${JSON.stringify(v)}; s.dispatchEvent(new Event('change', { bubbles: true }));`);
const targetReady = () => waitCd(`!/解析 Orca 專案中/.test(q('.cd-target-main').textContent) && !/偵測/.test(q('.cd-status').textContent)`, '派送對象解析完成');

async function openPanel({ width = 420, height = 860, theme = 'dark' } = {}) {
  if (page) page.close();
  page = await browser.newPage();
  await page.setViewport(width, height);
  await page.goto(`${h.url}?theme=${theme}&csp=1`);
  await page.waitFor(`/^(共|已載入|未查詢|#|找不到|無法載入)/.test(document.querySelector('#list-count').textContent)`, { label: '清單載入', timeout: 30000 });
  // 「模擬環境」標籤移到右上角，避免蓋住底部派送區的狀態列（標籤仍保留在截圖中）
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

const noOverflow = () => page.eval(`
  const r = document.querySelector('#chat-dispatch'); const v = document.querySelector('#view-detail');
  return { cd: r.scrollWidth <= r.clientWidth + 1, view: v.scrollWidth <= v.clientWidth + 1, w: [r.scrollWidth, r.clientWidth] };`);

try {
  const items = demoItems();
  const shopItems = items.filter((i) => i.project === 'WebShop');
  const erpItems = items.filter((i) => i.project === 'ERP');
  const [A, A2] = shopItems;
  const [E1, E2] = erpItems;
  const storageFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tfs-wi-e2e180-')), 'storage.json');
  // 1.10.0 起預設只準備草稿；這支腳本驗證直接送出流程，先開啟自動送出（草稿模式見最後的步驟）
  fs.writeFileSync(storageFile, JSON.stringify({ 'chatDispatch.v1': { settings: { autoSubmit: true } } }));
  h = await startHarness({ items, storageFile });
  browser = await launchBrowser();
  await openPanel();

  await step('派送區：標題改為「傳送至聊天」，依 Orca 能力提供 4 種方式；已關聯的專案自動帶入工作區', async () => {
    await openItem(A.id);
    const s = await cd();
    assert.equal(await page.eval(`return document.querySelector('#chat-dispatch .section-title').textContent.trim();`), '傳送至聊天');
    assert.deepEqual(s.modes.map((m) => [m.v, m.t, m.d]), [['new-chat', '開新的聊天', false], ['new-cli:claude', '開新的 Claude CLI', false], ['new-cli:codex', '開新的 Codex CLI', false], ['existing', '傳送至既有聊天', false]]);
    assert.equal(s.mode, 'new-chat');
    assert.equal(s.agentHidden, false);
    assert.equal(s.agent, 'codex', 'Orca 的預設 Agent');
    assert.match(s.target, /shop-web › shop-web/);
    assert.equal(s.src, '依 Orca 專案關聯');
    assert.equal(s.sendDisabled, false);
    assert.match(s.status, /由 Orca 直接送出/);
    const box = await page.eval(`const r = document.querySelector('#chat-dispatch').getBoundingClientRect(); return { h: r.height, vh: innerHeight };`);
    assert.ok(box.h < 190, `派送區精簡（${box.h}px；alpha.2 多一行任務／傳送模式）`);
    await shot('v180-01-dispatch-new-chat-dark');
  });

  await step('開新的聊天：建立並送出，顯示處理中與結果；連點只建立一個聊天', async () => {
    h.setOrcaState({ delayMs: 900 });
    await page.eval(`const b = document.querySelector('#chat-dispatch .cd-send'); b.click(); b.click(); b.click();`);
    await waitCd(`q('.cd-status').classList.contains('is-busy')`, '處理中');
    const busy = await cd();
    assert.equal(busy.sendDisabled, true, '傳送中停用按鈕');
    assert.equal(busy.sendText, '傳送中…');
    await shot('v180-02-sending');
    await waitCd(`q('.cd-status').classList.contains('is-ok')`, '傳送完成', 30000);
    const done = await cd();
    assert.match(done.status, new RegExp(`已在「shop-web」開新的 Codex 聊天，#${A.id} 已送出`));
    const st = h.orcaState();
    assert.equal(st.launched, 1, `只建立一個聊天（${st.launched}）`);
    const p = st.prompts[0];
    assert.deepEqual([p.agent, p.worktreeId, p.surface], ['codex', 'ws-shop', 'chat']);
    assert.match(p.prompt, new RegExp(`#${A.id}`));
    await shot('v180-03-sent-new-chat');
  });

  await step('開新的 Claude CLI：沿用 v1.7 流程（只放進輸入框，不按 Enter）', async () => {
    await setMode('new-cli:claude');
    let s = await cd();
    assert.equal(s.agentHidden, true, 'CLI 不顯示 Agent 選單');
    assert.match(s.status, /只放進輸入框/);
    await page.click('#chat-dispatch .cd-send');
    await waitCd(`q('.cd-status').classList.contains('is-ok')`, 'CLI 開啟完成', 30000);
    s = await cd();
    assert.match(s.status, /開新的 Claude CLI.*已放入輸入框/);
    const l = h.state.launched.at(-1);
    assert.deepEqual([l.workspaceId, l.agent], ['ws-shop', 'claude']);
    const sent = h.state.sentText.at(-1);
    assert.equal(sent.enter, false);
    assert.ok(!sent.text.includes('\n'));
    await shot('v180-04-sent-claude-cli');
  });

  await step('既有聊天：預設只列此專案並自動選最近的聊天；可搜尋全部專案，顯示名稱、類型與所屬專案', async () => {
    await setMode('existing');
    // 此專案最近的聊天是步驟 2 剛建立的（已以工項命名）
    await waitCd(`/^#${A.id} /.test(q('.cd-target-main').textContent)`, '自動選此專案最近的聊天');
    let s = await cd();
    assert.match(s.src, /Codex 聊天 · shop-web/);
    await page.click('#chat-dispatch .cd-target');
    await waitCd(`q('.cd-item')`, '聊天清單');
    const rows = await page.eval(`return [...document.querySelectorAll('#chat-dispatch .cd-item')].map((i) => i.textContent);`);
    assert.ok(rows.length >= 3 && rows.every((r) => /shop-web/.test(r)), `只列此專案：${rows.join(' | ')}`);
    assert.ok(rows.some((r) => /Claude CLI/.test(r)), '終端機 Agent 也列出');
    await shot('v180-05-existing-picker-project');
    await page.eval(`[...document.querySelectorAll('#chat-dispatch .cd-scope button')].find((b) => b.textContent === '全部專案').click();`);
    await page.eval(`const i = document.querySelector('#chat-dispatch .cd-pop input[type=search]'); i.value = 'ERP'; i.dispatchEvent(new InputEvent('input', { bubbles: true }));`);
    const found = await page.eval(`return [...document.querySelectorAll('#chat-dispatch .cd-item')].map((i) => i.textContent);`);
    assert.equal(found.length, 1);
    assert.match(found[0], /ERP 報表匯出效能/);
    assert.match(found[0], /Claude 聊天/);
    assert.match(found[0], /erp-core › erp-core/);
    await shot('v180-06-existing-picker-search-all');
    await page.click('#chat-dispatch .cd-item');
    s = await cd();
    assert.equal(s.cross, true, '其他專案的聊天顯示確認');
    assert.equal(s.sendDisabled, true, '未勾選前不能傳送');
    await shot('v180-07-cross-project-confirm');
    await page.click('#chat-dispatch .cd-cross input');
    s = await cd();
    assert.equal(s.sendDisabled, false);
    await page.click('#chat-dispatch .cd-send');
    await waitCd(`q('.cd-status').classList.contains('is-ok')`, '傳送完成', 30000);
    s = await cd();
    assert.match(s.status, /已傳送到聊天「ERP 報表匯出效能」/);
    const st = h.orcaState();
    assert.equal(st.sent.at(-1).sessionId, 'aaaaaaaa-0003-4000-8000-000000000003');
  });

  await step('未設定對應的 TFS 專案：要求手動選擇（不自動用目前工作區）；選擇並記住後下次自動帶入', async () => {
    await openItem(E1.id);
    let s = await cd();
    assert.equal(s.mode, 'existing', '切換工項時保留目前的派送方式');
    await setMode('new-chat');
    s = await cd();
    assert.equal(s.warn, true);
    assert.match(s.target, /選擇 Orca 專案與工作區/);
    assert.equal(s.sendDisabled, true);
    await shot('v180-08-unmapped');
    await page.click('#chat-dispatch .cd-target');
    await page.eval(`const s = document.querySelector('#chat-dispatch .cd-pop select'); s.value = [...s.options].find((o) => /erp-core/.test(o.textContent)).value; s.dispatchEvent(new Event('change', { bubbles: true }));`);
    const remember = await page.eval(`const r = document.querySelector('#chat-dispatch .cd-remember'); return { shown: !r.classList.contains('hidden'), checked: r.querySelector('input').checked, text: r.textContent };`);
    assert.deepEqual([remember.shown, remember.checked], [true, true]);
    assert.match(remember.text, /TFS 專案「ERP」/);
    await shot('v180-09-pick-project');
    await page.eval(`[...document.querySelectorAll('#chat-dispatch .cd-pop button')].find((b) => b.textContent === '套用').click();`);
    s = await cd();
    assert.match(s.target, /erp-core › erp-core/);
    assert.equal(s.src, '手動選擇');
    await page.click('#chat-dispatch .cd-send');
    await waitCd(`q('.cd-status').classList.contains('is-ok')`, '傳送完成', 30000);
    assert.equal(h.orcaState().prompts.at(-1).worktreeId, 'ws-erp');
    await openItem(E2.id);
    s = await cd();
    assert.match(s.target, /erp-core › erp-core/);
    assert.equal(s.src, '依派送對應');
  });

  await step('切換工項：傳送中切到其他工項，不影響新工項的派送區，結果以橫幅通知、送往原本的工作區', async () => {
    await openItem(A2.id);
    await setMode('new-chat');
    h.setOrcaState({ delayMs: 1500 });
    const before = h.orcaState().launched;
    await page.click('#chat-dispatch .cd-send');
    await waitCd(`q('.cd-status').classList.contains('is-busy')`, '處理中');
    // 直接在詳情內切到 ERP 工項（不經過清單）
    await page.eval(`document.querySelector('#btn-close-detail').click();`);
    await openItem(E2.id);
    let s = await cd();
    assert.equal(s.sendText, '傳送', '新工項不是傳送中');
    assert.match(s.target, /erp-core/);
    await page.waitFor(`/#${A2.id}/.test(document.querySelector('#banner-text')?.textContent || '') && !document.querySelector('#banner').classList.contains('hidden')`, { label: '橫幅通知原工項結果', timeout: 30000 });
    s = await cd();
    assert.ok(!/已送出/.test(s.status) || !new RegExp(`#${A2.id}`).test(s.status), '結果不寫到目前工項的派送區');
    const st = h.orcaState();
    assert.equal(st.launched, before + 1);
    assert.equal(st.prompts.at(-1).worktreeId, 'ws-shop', '送往原工項的工作區');
    assert.match(st.prompts.at(-1).prompt, new RegExp(`#${A2.id}`));
    await shot('v180-10-switch-during-send');
  });

  await step('錯誤處理：Orca 拒絕時顯示原因並可再次傳送', async () => {
    h.setOrcaState({ fail: { launch: 'agent_launch_failed' } });
    await setMode('new-chat');
    await page.click('#chat-dispatch .cd-send');
    await waitCd(`q('.cd-status').classList.contains('is-error')`, '顯示錯誤', 30000);
    const s = await cd();
    assert.match(s.status, /fake failure/);
    assert.equal(s.sendDisabled, false, '可再次傳送');
    await shot('v180-11-error');
  });

  await step('v1.8.0 修正：選定的聊天已關閉時，依 Worker 回傳的原因清除選擇並重新整理清單（錯誤碼規則與 Orca 相同）', async () => {
    h.setOrcaState({ fail: {} });
    await setMode('existing');
    await waitCd(`q('.cd-target-main').textContent.trim().length > 0 && !/讀取|解析/.test(q('.cd-target-main').textContent)`, '自動選擇聊天');
    const before = (await cd()).target;
    const st = h.orcaState();
    const gone = st.agents.find((a) => a.kind === 'chat' && a.title && before.includes(a.title));
    assert.ok(gone, `找得到選定的聊天：${before}`);
    // 在 Orca 中關閉這個聊天（面板的清單還沒更新）
    h.setOrcaState({ agents: st.agents.filter((a) => a.orcaSessionId !== gone.orcaSessionId) });
    const lists = h.orcaState().log.filter((l) => l.cmd === 'agent list').length;
    await page.click('#chat-dispatch .cd-send');
    await waitCd(`q('.cd-status').classList.contains('is-error')`, '顯示錯誤', 30000);
    assert.match((await cd()).status, /找不到這個聊天/);
    await page.waitFor(`!document.querySelector('#chat-dispatch .cd-target-main').textContent.includes(${JSON.stringify(gone.title)})`, { label: '清除已關閉的聊天', timeout: 15000 });
    // 送出前確認目標一次（+1），失敗後重新讀取清單（+1）
    const until = Date.now() + 10000;
    while (h.orcaState().log.filter((l) => l.cmd === 'agent list').length < lists + 2 && Date.now() < until) await sleep(200);
    assert.ok(h.orcaState().log.filter((l) => l.cmd === 'agent list').length >= lists + 2, '重新讀取聊天清單');
    assert.ok(!(h.orcaState().sent || []).some((x) => x.sessionId === gone.orcaSessionId), '沒有送出');
    await shot('v180-11b-chat-gone');
  });

  await step('設定頁：聊天派送對應可修改與清除', async () => {
    await page.eval(`document.querySelector('#btn-settings').click();`);
    await page.waitFor(`document.querySelector('#dispatch-map .cd-map-row:not(.cd-map-add)')`, { label: '對應清單' });
    const rows = await page.eval(`return [...document.querySelectorAll('#dispatch-map .cd-map-row:not(.cd-map-add)')].map((r) => [r.querySelector('.cd-map-tfs').textContent, r.querySelector('select').selectedOptions[0].textContent]);`);
    assert.deepEqual(rows, [['ERP', 'erp-core']]);
    await page.eval(`document.querySelector('#dispatch-section').scrollIntoView({ block: 'start' });`);
    await shot('v180-12-settings-mapping');
    await page.eval(`[...document.querySelectorAll('#dispatch-map .cd-map-row button')].find((b) => b.textContent === '清除').click();`);
    await page.waitFor(`!document.querySelector('#dispatch-map .cd-map-row:not(.cd-map-add)')`, { label: '已清除' });
    await page.eval(`document.querySelector('#btn-close-settings')?.click();`);
  });

  await step('重新開啟面板：記住上次的派送方式與 Agent', async () => {
    await openPanel();
    await openItem(A.id);
    const s = await cd();
    assert.equal(s.mode, 'new-chat');
    assert.equal(s.agent, 'codex');
  });

  await step('淺色主題與窄側欄（300px）：不溢出、按鈕換行', async () => {
    await openPanel({ theme: 'light' });
    await openItem(A.id);
    await shot('v180-13-light');
    await setMode('existing');
    await waitCd(`!/讀取/.test(q('.cd-target-main').textContent)`, '聊天清單');
    await page.click('#chat-dispatch .cd-target');
    await waitCd(`q('.cd-item')`, '聊天清單');
    await shot('v180-14-light-existing-picker');
    await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));`);
    assert.equal((await cd()).pop, false, 'Esc 關閉選單');
    await setMode('new-chat');
    for (const w of [300, 520]) {
      await openPanel({ width: w, theme: w === 300 ? 'dark' : 'light' });
      await openItem(A.id);
      const o = await noOverflow();
      assert.ok(o.cd && o.view, `寬度 ${w}px 不溢出：${JSON.stringify(o)}`);
      await shot(`v180-15-width-${w}`);
    }
  });

  await step('自動送出關閉（1.10.0 預設）：只準備草稿、不建立聊天；連續準備草稿不被防重複擋下', async () => {
    const key = 'chatDispatch.v1';
    const saved = h.state.storage.get(key);
    h.state.storage.set(key, { ...saved, settings: { ...saved.settings, autoSubmit: false } });
    try {
      await openPanel();
      await openItem(A.id);
      await setMode('new-chat');
      let s = await cd();
      assert.equal(s.sendText, '準備草稿');
      assert.match(s.status, /草稿/);
      const before = h.orcaState().launched || 0;
      for (let i = 0; i < 2; i++) {
        await page.click('#chat-dispatch .cd-send');
        await waitCd(`!q('.cd-status').classList.contains('is-busy') && /草稿已準備|已傳送過/.test(q('.cd-status').textContent)`, `第 ${i + 1} 次準備草稿`, 30000);
        s = await cd();
        assert.match(s.status, new RegExp(`#${A.id} 草稿已準備，尚未送出`), `第 ${i + 1} 次：${s.status}`);
        assert.doesNotMatch(s.status, /已傳送過/);
      }
      const draft = await page.eval(`const t = document.querySelector('#chat-dispatch textarea[aria-label="待確認的聊天草稿"]'); return { shown: !t.closest('.field').classList.contains('hidden'), text: t.value };`);
      assert.equal(draft.shown, true, '顯示草稿文字框');
      assert.match(draft.text, new RegExp(`${A.id}`));
      assert.equal(h.orcaState().launched || 0, before, '沒有建立聊天');
      await shot('v180-17-draft-only');
    } finally {
      h.state.storage.set(key, saved);
    }
  });

  await step('找不到 Orca CLI：「開新的聊天」停用並說明，CLI 與終端機 Agent 仍可使用', async () => {
    const prev = process.env.TFS_WORK_ITEMS_FAKE_ORCA_CLI;
    const prevLocal = process.env.LOCALAPPDATA;
    process.env.TFS_WORK_ITEMS_FAKE_ORCA_CLI = path.join(os.tmpdir(), 'missing-fake.mjs');
    process.env.LOCALAPPDATA = path.join(os.tmpdir(), 'no-orca-here');
    try {
      await openPanel();
      await openItem(A.id);
      await page.click('#chat-dispatch .cd-refresh');
      await waitCd(`q('.cd-mode').options[0]?.disabled === true`, '新聊天停用', 20000);
      const s = await cd();
      assert.match(s.modes[0].t, /無法使用/);
      assert.equal(s.modes[1].d, false);
      assert.equal(s.mode, 'new-cli:claude');
      await shot('v180-16-no-cli');
    } finally {
      process.env.TFS_WORK_ITEMS_FAKE_ORCA_CLI = prev;
      process.env.LOCALAPPDATA = prevLocal;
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
fs.writeFileSync(path.join(OUT, 'results-v180.json'), JSON.stringify(results, null, 2));
process.exit(failed.length ? 1 : 0);

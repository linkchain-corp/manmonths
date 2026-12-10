// 效能量測（開發用，不會打包進外掛）：真實 Worker ＋ 模擬 TFS ＋ Mock Orca Host，以無頭 Chrome 操作面板。
// 執行：node plugins/tfs-work-items/test/e2e/bench.mjs <輸出資料夾> <標籤，例如 v1.5.0 或 v1.6.0>
// 同一份腳本可對修改前後的程式碼執行（只用兩版共同的畫面元素），資料量、網路延遲、設定完全相同。
// 結果是 Mock 環境的數據，不代表實際 Orca／TFS 環境的絕對數字，只用來比較修改前後。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHarness, PROJECT_DESC } from './harness.mjs';
import { launchBrowser, sleep } from './cdp.mjs';
import { ME, PEOPLE } from '../mock-tfs.mjs';

const OUT = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'tfs-wi-bench'));
const LABEL = process.argv[3] || 'current';
const SIZES = (process.env.BENCH_SIZES || '1000,5000').split(',').map(Number);
const LATENCY_MS = Number(process.env.BENCH_LATENCY || 60); // 每個 TFS 請求的固定延遲（模擬內網）
const RUNS = Number(process.env.BENCH_RUNS || 3);
fs.mkdirSync(OUT, { recursive: true });

const PROJECTS = [...Object.keys(PROJECT_DESC), 'Portal', 'CRM', 'HR', 'Report', 'Gateway', 'Search'];
const DESC = '<div>重現步驟：</div><ol><li>開啟頁面並登入測試帳號</li><li>操作功能後觀察結果</li></ol><div>預期結果：資料正確顯示，不應出現錯誤訊息。實際結果：畫面停留在載入中，需要重新整理才會顯示。</div>'.repeat(3);

function benchItems(n) {
  const states = ['已提議', '作用中', '已解決', '已關閉'];
  const people = [ME, PEOPLE[1], PEOPLE[3], null];
  const items = [];
  for (let i = 0; i < n; i++) {
    const project = PROJECTS[(i * 7) % PROJECTS.length];
    items.push({
      id: 20000 + i,
      project,
      type: i % 3 === 0 ? 'Bug' : 'Task',
      state: states[i % 4],
      title: `效能測試工項 ${i} ${project} 的標題文字`,
      changed: new Date(Date.UTC(2026, 11, 10, 8) - i * 61000).toISOString(),
      created: new Date(Date.UTC(2026, 6, 1) + ((i * 7919) % 4000) * 3600000).toISOString(),
      priority: (i % 4) + 1,
      assignedTo: people[i % 4],
      createdBy: people[(i + 1) % 3],
      iteration: `${project}\\Release 1\\Sprint ${1 + (i % 3)}`,
      area: `${project}\\${['前端', '後端'][i % 2]}`,
      tags: i % 5 === 0 ? '緊急' : '',
      description: DESC
    });
  }
  return items;
}

// 兩版共通的偏好格式：全部專案、全部人員、全部狀態，關閉自動關聯（避免依 Orca 專案縮小範圍）
const PREFS = { version: 2, viewMode: 'compact', collapsed: [], projectColors: {}, favorites: [], recentProjects: [], recentSearches: [], autoLink: false, advOpen: false, recentPeople: [],
  query: { range: 'all', projects: [], types: [], stateMode: 'all', states: [], assignees: { me: false, none: false, people: [] }, creators: { me: false, none: false, people: [] }, priorities: [], iterations: [], areas: [], tags: [], tagMode: 'any', created: null, changed: null, sort: { field: 'changed', dir: 'desc' } } };

const PROBE = `
  window.__bench = { firstItem: 0, settled: 0 };
  const mark = () => {
    const b = window.__bench;
    if (!b.firstItem && document.querySelector('.wi')) b.firstItem = performance.now();
    const btn = document.querySelector('#btn-refresh');
    if (b.firstItem && !b.settled && btn && !btn.classList.contains('is-loading') && /^(共|已載入)/.test((document.querySelector('#list-count') || {}).textContent || '')) b.settled = performance.now();
  };
  new MutationObserver(mark).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
`;

const median = (arr) => { const a = arr.filter(Number.isFinite).sort((x, y) => x - y); return a.length ? a[Math.floor((a.length - 1) / 2)] : null; };
const r1 = (v) => (v === null || v === undefined ? null : Math.round(v));

async function measureOpen(browser, h) {
  const page = await browser.newPage();
  await page.setViewport(400, 900);
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE });
  await page.goto(`${h.url}?theme=dark`);
  await page.waitFor('window.__bench && window.__bench.settled > 0', { timeout: 120000, label: '清單載入完成' });
  await sleep(300);
  const m = await page.eval(`return { ...window.__bench, cards: document.querySelectorAll('.wi').length, nodes: document.getElementsByTagName('*').length, heap: performance.memory ? performance.memory.usedJSHeapSize : 0, count: document.querySelector('#list-count').textContent, scope: document.querySelector('#list-scope').textContent };`);
  return { page, m };
}

// 在頁面中點擊並等待條件成立，回傳頁面內量到的毫秒數
async function timed(page, action, until, settledToo = true) {
  return page.eval(`
    const t0 = performance.now();
    ${action}
    const until = () => { try { return ${until}; } catch { return false; } };
    let first = 0;
    for (let i = 0; i < 5000; i++) {
      if (!first && until()) first = performance.now() - t0;
      const btn = document.querySelector('#btn-refresh');
      if (first && (!${settledToo} || (btn && !btn.classList.contains('is-loading')))) return { first, settled: performance.now() - t0 };
      await new Promise((r) => setTimeout(r, 5));
    }
    return { first, settled: null, timeout: true, firstId: document.querySelector('.wi')?.dataset.id, count: document.querySelector('#list-count').textContent };
  `);
}

// 打開專案選單（未開啟時）並點選專案；選單內容在查詢後可能重繪，所以每次重新尋找
const openPicker = `if (document.querySelector('#pk-pop').classList.contains('hidden')) { document.querySelector('#pk-project').click(); for (let i = 0; i < 100 && !document.querySelector('#pk-pop .pk-row'); i++) await new Promise((r) => setTimeout(r, 10)); }`;
const pick = (name) => `${openPicker} const row = [...document.querySelectorAll('#pk-pop .pk-row')].find((x) => x.querySelector('.pk-sub')?.textContent === ${JSON.stringify(name)} || x.querySelector('.pk-main').textContent === ${JSON.stringify(name)}); if (!row) throw new Error('找不到專案 ' + ${JSON.stringify(name)}); row.click();`;
const pickAll = `${openPicker} const row = [...document.querySelectorAll('#pk-pop .pk-row')].find((x) => x.querySelector('.pk-main').textContent === '全部專案'); if (!row) throw new Error('找不到全部專案'); row.click();`;

const results = { label: LABEL, environment: `Mock Orca Host ＋ 模擬 TFS（每個請求延遲 ${LATENCY_MS}ms）＋ 無頭 Chrome 400×900；非實際 Orca／TFS 環境`, node: process.version, date: new Date().toISOString(), runs: RUNS, sizes: {} };

const browser = await launchBrowser();
try {
  for (const n of SIZES) {
    const runs = [];
    for (let run = 0; run < RUNS; run++) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tfs-wi-bench-'));
      process.env.TFS_WORK_ITEMS_CACHE_DIR = path.join(tmp, 'cache'); // v1.6.0 的檔案快取位置；舊版忽略
      const storageFile = path.join(tmp, 'storage.json');
      fs.writeFileSync(storageFile, JSON.stringify({ 'panelPrefs.v2': PREFS }));
      const items = benchItems(n);
      const h = await startHarness({ items, storageFile, delay: () => LATENCY_MS });
      h.settings.maxLoadedItems = 5000;
      if (process.env.BENCH_PAGE_SIZE) h.settings.pageSize = Number(process.env.BENCH_PAGE_SIZE); // v1.6.0：每次載入筆數；舊版忽略
      await h.restartWorker();
      const r = {};
      try {
        // 1) 首次開啟（沒有任何快取）
        let { page, m } = await measureOpen(browser, h);
        r.cold = { firstItem: m.firstItem, settled: m.settled, cards: m.cards, nodes: m.nodes, heapMB: m.heap / 1048576, count: m.count, scope: m.scope };
        // 2) 重新繪製成本：切換精簡／詳細模式（同步重繪整個清單）
        const rr = await page.eval(`const t0 = performance.now(); document.querySelector('#view-mode button[data-view="detailed"]').click(); const t1 = performance.now(); document.querySelector('#view-mode button[data-view="compact"]').click(); return { detailed: t1 - t0, compact: performance.now() - t1 };`);
        r.rerender = rr;
        await sleep(400); // 讓偏好寫入
        // 3) 切換專案（選單點選單一專案），再切回全部專案
        const target = PROJECTS[1];
        const firstOf = items.filter((it) => it.project === target).sort((a, b) => b.changed.localeCompare(a.changed))[0].id;
        const cnt = items.filter((it) => it.project === target).length;
        const countIs = (c) => `/\\b${c}\\b/.test(document.querySelector('#list-count').textContent + ' ' + document.querySelector('#list-scope').textContent)`;
        r.switchProject = await timed(page,
          `${pick(target)}`,
          `document.querySelector('.wi') && Number(document.querySelector('.wi').dataset.id) === ${firstOf} && !document.querySelector('.group') && ${countIs(cnt)}`);
        await sleep(200);
        r.switchBackAll = await timed(page,
          `${pickAll}`,
          `document.querySelectorAll('.group').length > 1 && document.querySelector('.wi') && ${countIs(n)}`);
        await sleep(200);
        r.switchProjectAgain = await timed(page,
          `${pick(target)}`,
          `document.querySelector('.wi') && Number(document.querySelector('.wi').dataset.id) === ${firstOf} && !document.querySelector('.group') && ${countIs(cnt)}`);
        // 回到全部專案，讓下一次開啟時查詢條件與首次相同
        await page.eval(`${pickAll}`);
        await sleep(300);
        await page.waitFor(`!document.querySelector('#btn-refresh').classList.contains('is-loading')`, { timeout: 120000 });
        await sleep(500);
        if (run === 0) await page.screenshot(path.join(OUT, `${LABEL}-${n}-list.png`));
        page.close();
        // 4) 重新開啟（重新啟動 Worker，模擬 Orca 重新啟動；偏好與快取保留）
        await h.restartWorker();
        ({ page, m } = await measureOpen(browser, h));
        r.warm = { firstItem: m.firstItem, settled: m.settled, cards: m.cards, nodes: m.nodes, heapMB: m.heap / 1048576 };
        // 5) 捲到底部（大量 DOM 的捲動與版面成本）
        r.scrollBottom = await page.eval(`const c = document.querySelector('#content'); const t0 = performance.now(); c.scrollTop = c.scrollHeight; c.getBoundingClientRect(); await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); return performance.now() - t0;`);
        page.close();
        r.requests = h.tfs.log.length;
      } finally {
        await h.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
      runs.push(r);
      console.log(`${LABEL} n=${n} run ${run + 1}: cold ${r1(r.cold.firstItem)}/${r1(r.cold.settled)}ms, warm ${r1(r.warm.firstItem)}/${r1(r.warm.settled)}ms, switch ${r1(r.switchProject.first)}ms, back ${r1(r.switchBackAll.first)}ms, again ${r1(r.switchProjectAgain.first)}ms, cards ${r.cold.cards}, nodes ${r.cold.nodes}`);
    }
    const med = (f) => r1(median(runs.map(f)));
    results.sizes[n] = {
      coldFirstItemMs: med((r) => r.cold.firstItem),
      coldSettledMs: med((r) => r.cold.settled),
      warmFirstItemMs: med((r) => r.warm.firstItem),
      warmSettledMs: med((r) => r.warm.settled),
      switchProjectFirstMs: med((r) => r.switchProject.first),
      switchProjectSettledMs: med((r) => r.switchProject.settled),
      switchBackAllFirstMs: med((r) => r.switchBackAll.first),
      switchBackAllSettledMs: med((r) => r.switchBackAll.settled),
      switchProjectAgainFirstMs: med((r) => r.switchProjectAgain.first),
      rerenderDetailedMs: med((r) => r.rerender.detailed),
      rerenderCompactMs: med((r) => r.rerender.compact),
      scrollBottomMs: med((r) => r.scrollBottom),
      wiCards: runs[0].cold.cards,
      domNodes: runs[0].cold.nodes,
      heapMB: Math.round(median(runs.map((r) => r.cold.heapMB)) * 10) / 10,
      listCount: runs[0].cold.count,
      listScope: runs[0].cold.scope,
      requests: runs[0].requests
    };
  }
} finally {
  await browser.close();
}
fs.writeFileSync(path.join(OUT, `bench-${LABEL}.json`), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));

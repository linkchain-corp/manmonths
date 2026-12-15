// 開發用 E2E 測試環境（不會打包進外掛）：
//   真實的 worker/index.mjs ＋ 模擬 TFS（mock-tfs.mjs）＋ 模擬 Orca Host（本檔）
//   面板以一般網頁開啟，window.orca 由 /mock-host.js 提供，經 HTTP 轉給 Worker。
// 畫面左下角固定顯示「模擬環境」標籤：截圖中的資料、Orca 專案與 TFS 回應都是模擬資料。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { startMockTfs, ME, PEOPLE } from '../mock-tfs.mjs';
import { ORCA_BRIDGE_CODES } from '../../worker/chat-dispatch.mjs';

const PLUGIN_DIR = fileURLToPath(new URL('../../', import.meta.url));

export const ORCA_PROJECTS = [
  { id: 'op-shop', name: 'shop-web', kind: 'git', hostId: 'local', path: 'C:\\src\\shop-web' },
  { id: 'op-erp', name: 'erp-core', kind: 'git', hostId: 'local', path: 'C:\\src\\erp-core' },
  { id: 'op-docs', name: 'team-docs', kind: 'folder', hostId: 'local', path: 'C:\\src\\docs' }
];
export const ORCA_WORKSPACES = [
  { id: 'ws-shop', kind: 'worktree', name: 'shop-web', projectId: 'op-shop', hostId: 'local', path: 'C:\\src\\shop-web', branch: 'main' },
  { id: 'ws-erp', kind: 'worktree', name: 'erp-core', projectId: 'op-erp', hostId: 'local', path: 'C:\\src\\erp-core', branch: 'main' },
  { id: 'ws-docs', kind: 'folder', name: 'team-docs', projectId: 'op-docs', hostId: 'local', path: 'C:\\src\\docs', branch: null }
];

export const PROJECT_DESC = {
  WebShop: '電商前台網站',
  ERP: '企業資源規劃核心',
  Billing: '帳務與發票',
  Mobile: '行動 App',
  DataHub: '資料平台',
  Infra: '基礎設施維運'
};

// 各專案的 Process 不同：工項類型由模擬 TFS 的 workitemtypes 端點回傳（含顏色），面板不寫死類型
export const PROJECT_TYPES = {
  WebShop: [['Epic', 'FF7B00'], ['Feature', '773B93'], ['User Story', '009CCC'], ['Task', 'F2CB1D'], ['Bug', 'CC293D'], ['Issue', 'B4009E']],
  ERP: [['需求', '009CCC'], ['Task', 'F2CB1D'], ['Bug', 'CC293D']],
  Billing: [['Product Backlog Item', '009CCC'], ['Task', 'F2CB1D'], ['Bug', 'CC293D'], ['Impediment', 'B4009E']],
  Mobile: [['User Story', '009CCC'], ['Task', 'F2CB1D'], ['Bug', 'CC293D'], ['Test Case', '004B50']],
  DataHub: [['需求', '009CCC'], ['Task', 'F2CB1D'], ['Bug', 'CC293D']],
  Infra: [['維運工單', '339933'], ['Task', 'F2CB1D'], ['Bug', 'CC293D']]
};

// 模擬資料：6 個專案、不同類型與狀態、指派對象、建立者、優先權、Iteration、Area、標籤
export function demoItems() {
  const titles = ['登入頁驗證碼無法顯示', '訂單匯出 Excel 欄位錯位', '發票號碼重複檢查', '首頁載入速度優化', '會員等級計算錯誤',
    '購物車數量上限', 'API 逾時重試機制', '報表權限控管', '推播通知設定', '密碼重設信件延遲', '商品搜尋排序', '退貨流程調整'];
  const states = ['已提議', '作用中', '已解決', '已關閉'];
  const people = [ME, PEOPLE[1], PEOPLE[3], null, PEOPLE[2]];
  const creators = [ME, PEOPLE[1], PEOPLE[3], PEOPLE[4], PEOPLE[2]];
  const tagSets = ['緊急', 'UI', 'API; 緊急', '', 'UI; 客戶回報', ''];
  const items = [];
  let id = 4100;
  const projects = Object.keys(PROJECT_DESC);
  for (let i = 0; i < 150; i++) {
    id += 1 + (i % 3);
    const project = projects[(i + Math.floor(i / 3)) % projects.length];
    const types = PROJECT_TYPES[project].map((t) => t[0]);
    // 第一階段的測試資料型態（需求／Bug／Task）保留，其他類型穿插其中
    let type = i % 11 === 0 ? (types.includes('需求') ? '需求' : types[0]) : i % 3 === 0 ? 'Bug' : 'Task';
    if (i % 5 === 1 && !['ERP', 'DataHub'].includes(project)) type = types[(i >> 1) % types.length];
    if (project === 'Mobile' && i % 4 === 2) type = 'Test Case';
    items.push({
      id,
      project,
      type,
      state: states[(i * 7) % 4],
      title: `${titles[(i * 5) % titles.length]}${i >= titles.length ? `（${Math.floor(i / titles.length) + 1}）` : ''}`,
      changed: new Date(Date.UTC(2026, 11, 10, 8) - i * 47 * 60000).toISOString(),
      created: new Date(Date.UTC(2026, 9, 1) + ((i * 7919) % 1500) * 3600000).toISOString(),
      priority: i % 7 === 0 ? null : (i % 4) + 1,
      assignedTo: people[(i + Math.floor(i / 6)) % 5 === 4 && i % 2 ? 4 : ((i + Math.floor(i / 6)) % 4)],
      createdBy: creators[(i * 3 + Math.floor(i / 5)) % 5],
      iteration: `${project}\\Release ${1 + (i % 2)}\\Sprint ${1 + (Math.floor(i / 2) % 3)}`,
      area: `${project}\\${['前端', '後端', '維運'][i % 3]}`,
      tags: tagSets[(i * 5 + Math.floor(i / 4)) % tagSets.length]
    });
  }
  return items;
}

// v1.8.0：模擬 Orca CLI（聊天）的初始狀態。E2E 一律使用 test/fake-orca-cli.mjs，不會呼叫真實的 orca.exe。
export function defaultOrcaCliState(now = Date.now()) {
  return {
    version: '1.4.308',
    installed: [{ id: 'claude', name: 'Claude', default: false }, { id: 'codex', name: 'Codex', default: true }],
    agents: [
      { orcaSessionId: 'aaaaaaaa-0001-4000-8000-000000000001', kind: 'chat', agent: 'claude', state: 'done', worktreeId: 'op-shop::C:/src/shop-web', workspace: 'shop-web', repo: 'shop-web', hostId: 'local', title: '結帳流程重構討論', updatedAt: now - 5 * 60000 },
      { orcaSessionId: 'aaaaaaaa-0002-4000-8000-000000000002', kind: 'chat', agent: 'codex', state: 'working', worktreeId: 'op-shop::C:/src/shop-web', workspace: 'shop-web', repo: 'shop-web', hostId: 'local', title: '登入頁驗證碼問題', updatedAt: now - 40 * 60000 },
      { orcaSessionId: 'aaaaaaaa-0003-4000-8000-000000000003', kind: 'chat', agent: 'claude', state: 'waiting', worktreeId: 'op-erp::C:/src/erp-core', workspace: 'erp-core', repo: 'erp-core', hostId: 'local', title: 'ERP 報表匯出效能', updatedAt: now - 3 * 3600000 },
      { orcaSessionId: 'aaaaaaaa-0004-4000-8000-000000000004', kind: 'chat', agent: 'codex', state: 'done', worktreeId: 'folder:f-notes', workspace: '個人筆記', hostId: 'local', title: '週報整理', updatedAt: now - 26 * 3600000 }
    ],
    workspaceNames: { 'ws-shop': 'shop-web', 'ws-erp': 'erp-core', 'ws-docs': 'team-docs' }
  };
}

export async function startHarness({ items = demoItems(), storageFile, delay = null, cacheDir = null, control = {}, attachments, commentsApi = true, orcaCli = defaultOrcaCliState() } = {}) {
  const projectTypes = Object.fromEntries(Object.entries(PROJECT_TYPES).map(([k, v]) => [k, v.map(([name, color]) => ({ name, color }))]));
  const tfs = await startMockTfs({
    items, descriptions: PROJECT_DESC, projectTypes, today: '2026-12-10', control, commentsApi,
    ...(attachments ? { attachments } : {}),
    delay: (req, url, body) => (state.delay ? state.delay(req, url, body) : 0)
  });
  // 用真的本機 Git 儲存庫模擬 Orca 專案：shop-web 的 remote 指向模擬 TFS 的 WebShop 專案（測試自動偵測），
  // erp-core 的 remote 指向其他 Collection（不可自動關聯），team-docs 是一般資料夾
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tfs-wi-e2e-'));
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { windowsHide: true, stdio: 'ignore' });
  for (const p of ORCA_PROJECTS) {
    p.path = path.join(root, p.name);
    fs.mkdirSync(p.path, { recursive: true });
    if (p.kind === 'git') git(p.path, 'init', '-q');
  }
  git(ORCA_PROJECTS[0].path, 'remote', 'add', 'origin', `${tfs.url}/WebShop/_git/shop-web`);
  git(ORCA_PROJECTS[1].path, 'remote', 'add', 'origin', tfs.url.replace('DefaultCollection', 'OtherCollection') + '/ERP/_git/erp-core');
  for (const w of ORCA_WORKSPACES) w.path = ORCA_PROJECTS.find((p) => p.id === w.projectId).path;
  // 持久化快取放在測試用的暫存資料夾（同一個 harness 重新啟動 worker 時沿用，模擬重新開啟 Orca）
  const cacheRoot = cacheDir || path.join(root, 'cache');
  // 模擬 Orca CLI：Worker 優先使用 TFS_WORK_ITEMS_FAKE_ORCA_CLI（只接受 .mjs），不會執行真實的 orca.exe
  const orcaState = path.join(root, 'orca-cli-state.json');
  fs.writeFileSync(orcaState, JSON.stringify(orcaCli));
  process.env.TFS_WORK_ITEMS_FAKE_ORCA_CLI = path.join(PLUGIN_DIR, 'test', 'fake-orca-cli.mjs');
  delete process.env.ORCA_CLI_COMMAND; // 在 Orca 終端機內執行時會有這個變數：移除，避免任何情況下找到真實的 CLI
  process.env.TFS_WI_FAKE_ORCA_STATE = orcaState;
  process.env.TFS_WORK_ITEMS_CACHE_DIR = cacheRoot;
  const state = {
    focused: 'ws-shop',
    delay,
    pat: 'mock-pat',
    storage: new Map(storageFile && fs.existsSync(storageFile) ? Object.entries(JSON.parse(fs.readFileSync(storageFile, 'utf8'))) : []),
    sse: new Set(),
    workerEvents: new Map(),
    handlers: new Map(),
    // Host API 的終端機 Agent（v1.7 派送流程）
    hostAgents: { 'ws-shop': [{ terminalId: 'term-shop-1', title: 'Claude Code', agent: 'claude', state: 'waiting', stateStartedAt: Date.now() - 120000 }] },
    launched: [],
    sentText: [],
    hostDelays: {}
  };
  const persist = () => { if (storageFile) fs.writeFileSync(storageFile, JSON.stringify(Object.fromEntries(state.storage))); };
  const settings = { tfsUrl: tfs.url, project: '', apiVersion: '5.0', allowInsecureTls: false, authMode: 'pat', defaultAgent: 'claude', maxLoadedItems: 1000 };

  const post = (event, payload) => {
    const data = `data: ${JSON.stringify({ event, payload })}\n\n`;
    for (const res of state.sse) res.write(data);
  };

  async function bootWorker() {
    state.handlers.clear();
    state.workerEvents.clear();
    // 每次重新載入 worker 模組，模擬外掛重新開啟（模組層級的快取也會重置）
    const mod = await import(`${pathToFileURL(path.join(PLUGIN_DIR, 'worker/index.mjs')).href}?v=${Date.now()}`);
    mod.default({
      api: { major: 1, minor: 10 },
      log() {},
      settings: { get: async (k) => (k ? settings[k] : { ...settings }), set: async (k, v) => { settings[k] = v; } },
      secrets: { get: async () => state.pat, set: async (k, v) => { state.pat = v; }, delete: async () => { state.pat = null; } },
      storage: {
        get: async (k) => (state.storage.has(k) ? state.storage.get(k) : null),
        set: async (k, v) => { state.storage.set(k, v); persist(); }
      },
      host: {
        has: (m) => ['project.list', 'workspace.list', 'workspace.readContext', 'agents.list', 'agent.launch', 'terminal.sendText', 'terminal.focus', 'terminal.list'].includes(m),
        call: async (m, p = {}) => {
          // 模擬 Host 回應變慢（例如重新讀取 Orca 專案清單），驗證面板只採用最後一次請求的結果
          if (state.hostDelays[m]) await new Promise((r) => setTimeout(r, state.hostDelays[m]));
          if (m === 'project.list') return { projects: ORCA_PROJECTS, truncated: false };
          if (m === 'workspace.list') return { workspaces: ORCA_WORKSPACES, truncated: false };
          if (m === 'workspace.readContext') {
            const w = ORCA_WORKSPACES.find((x) => x.id === state.focused);
            return w ? { workspaceId: w.id, branch: w.branch || '', displayName: w.name, terminals: [] } : null;
          }
          if (m === 'agents.list') return { agents: state.hostAgents[p?.workspaceId || state.focused] || [] };
          if (m === 'agent.launch') {
            await new Promise((r) => setTimeout(r, state.launchDelayMs ?? 300));
            const t = { terminalId: `term-new-${state.launched.length + 1}`, title: `${p.agent} CLI`, agent: p.agent, state: 'waiting', stateStartedAt: Date.now() };
            state.launched.push({ ...p, terminalId: t.terminalId });
            (state.hostAgents[p.workspaceId] ||= []).push(t);
            return { terminalId: t.terminalId };
          }
          if (m === 'terminal.list') return { terminals: (state.hostAgents[p.workspaceId] || []).map((a) => ({ id: a.terminalId })) };
          if (m === 'terminal.focus') return { focused: true };
          if (m === 'terminal.sendText') { state.sentText.push(p); return { accepted: true }; }
          throw Object.assign(new Error(`mock host 不支援 ${m}`), { code: 'unknown_method' });
        }
      },
      events: { on: (name, fn) => state.workerEvents.set(name, fn) },
      panels: { handle: (n, f) => state.handlers.set(n, f), post }
    });
  }
  await bootWorker();

  const mockHostJs = `
    (function(){
      const listeners = new Map();
      const es = new EventSource('/events');
      es.onmessage = (m) => { const { event, payload } = JSON.parse(m.data); (listeners.get(event) || []).forEach((f) => f(payload)); };
      async function request(name, input) {
        const r = await fetch('/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, input: input === undefined ? null : input }) });
        const j = await r.json();
        if (!j.ok) { const e = new Error(j.error); e.code = j.code; throw e; }
        return j.result;
      }
      window.orca = {
        plugin: { request, on: (e, f) => { if (!listeners.has(e)) listeners.set(e, []); listeners.get(e).push(f); return { dispose(){} }; } },
        on: () => ({ dispose(){} }),
        settings: { get: async () => null, set: async () => {} },
        shell: { openExternal: async (url) => { (window.__opened = window.__opened || []).push(url); return { opened: false }; } },
        // 模擬 Orca 的儲存對話框：記錄檔名、類型與內容（不寫入磁碟）。
        // window.__saveMode：'saved'（預設）、'cancelled'、'gesture'（模擬「使用者操作已過期」）、'blocked'（可執行檔類型）
        files: {
          saveAs: async ({ suggestedName, mimeType, data }) => {
            const mode = window.__saveMode || 'saved';
            if (mode === 'gesture') { window.__saveMode = 'saved'; const e = new Error('files.saveAs needs a click or key press in the frame'); e.code = 'not_permitted'; throw e; }
            if (mode === 'blocked') { const e = new Error('plugins cannot save .exe files: they would run when opened'); throw e; }
            const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new TextEncoder().encode(String(data));
            (window.__saved = window.__saved || []).push({ name: suggestedName, mime: mimeType, size: bytes.length, head: Array.from(bytes.slice(0, 8)) });
            return { status: mode === 'cancelled' ? 'cancelled' : 'saved' };
          }
        }
      };
      const tag = () => { const b = document.createElement('div'); b.textContent = '模擬環境：Mock Orca Host ＋ 模擬 TFS 資料'; b.style.cssText = 'position:fixed;left:6px;bottom:6px;z-index:99;padding:2px 7px;border-radius:4px;font:600 10.5px/1.5 system-ui,sans-serif;background:#7c3aed;color:#fff;opacity:.92;pointer-events:none'; document.body.appendChild(b); };
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', tag); else tag();
    })();`;

  const THEME = {
    dark: '--orca-background:#16181d;--orca-foreground:#d7dce5;--orca-card:#1c1f26;--orca-popover:#20242c;--orca-border:#30353f;--orca-input:#353b46;--orca-muted-foreground:#8f98a8;--orca-ring:#5b8def;--orca-primary:#3b6fd8;--orca-accent:#2a2f3a',
    light: '--orca-background:#ffffff;--orca-foreground:#1f2328;--orca-card:#ffffff;--orca-popover:#ffffff;--orca-border:#d0d7de;--orca-input:#c9d1d9;--orca-muted-foreground:#59636e;--orca-ring:#0969da;--orca-primary:#0969da;--orca-accent:#eef1f5'
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': ok\n\n');
      state.sse.add(res);
      req.on('close', () => state.sse.delete(res));
      return;
    }
    if (url.pathname === '/rpc') {
      let body = '';
      for await (const c of req) body += c;
      const { name, input } = JSON.parse(body);
      const h = state.handlers.get(name);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (!h) return res.end(JSON.stringify({ ok: false, error: `unknown ${name}`, code: 'unknown_method' }));
      try {
        res.end(JSON.stringify({ ok: true, result: await h(input ?? {}, { panel: { id: 'tfs-work-items' } }) }));
      } catch (e) {
        // 與 Orca 外掛橋接相同（1.4.309 實測）：只有允許清單內的錯誤碼原樣傳給面板，其他一律變成 action_failed，data 丟掉
        res.end(JSON.stringify({ ok: false, error: e.message, code: ORCA_BRIDGE_CODES.has(e.code) ? e.code : 'action_failed' }));
      }
      return;
    }
    if (url.pathname === '/mock-host.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      return res.end(mockHostJs);
    }
    if (url.pathname === '/' || url.pathname === '/panel/index.html') {
      const theme = url.searchParams.get('theme') === 'light' ? 'light' : 'dark';
      let html = fs.readFileSync(path.join(PLUGIN_DIR, 'panel/index.html'), 'utf8');
      html = html.replace('<html lang="zh-TW">', `<html lang="zh-TW" class="${theme}" style="${THEME[theme]}">`);
      html = html.replace('<script src="ui-helpers.js"></script>', '<script src="/mock-host.js"></script>\n  <script src="ui-helpers.js"></script>');
      html = html.replace('href="panel.css"', 'href="/panel/panel.css"').replace(/src="(?!\/|https?:|\.\.\/)([^"]+\.js)"/g, 'src="/panel/$1"').replace('src="../assets/icon.png"', 'src="/assets/icon.png"');
      // ?csp=1：套用與 Orca 面板相同限制的 CSP（圖片只允許 data:／blob:，不允許 iframe／object、外部連線）
      if (url.searchParams.get('csp') === '1') {
        html = html.replace('<head>', `<head>\n  <meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' data: blob:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">`);
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    const file = path.join(PLUGIN_DIR, decodeURIComponent(url.pathname));
    if (!file.startsWith(PLUGIN_DIR) || !fs.existsSync(file)) {
      res.writeHead(404);
      return res.end();
    }
    const type = { '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.html': 'text/html' }[path.extname(file)] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
    res.end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    tfs,
    state,
    settings,
    // 模擬切換 Orca 左側的 Workspace（觸發 workspace.changed）
    focus(workspaceId) {
      state.focused = workspaceId;
      const w = ORCA_WORKSPACES.find((x) => x.id === workspaceId);
      state.workerEvents.get('workspace.changed')?.({ context: w ? { workspaceId: w.id, branch: w.branch || '', displayName: w.name, terminals: [] } : null });
    },
    restartWorker: bootWorker,
    setHostDelay(method, ms) { if (ms) state.hostDelays[method] = ms; else delete state.hostDelays[method]; },
    orcaState: () => JSON.parse(fs.readFileSync(orcaState, 'utf8')),
    setOrcaState: (patch) => fs.writeFileSync(orcaState, JSON.stringify({ ...JSON.parse(fs.readFileSync(orcaState, 'utf8')), ...patch })),
    cacheDir: cacheRoot,
    async close() {
      for (const r of state.sse) r.end();
      await new Promise((r) => server.close(r));
      await tfs.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

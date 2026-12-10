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
import { startMockTfs, ME } from '../mock-tfs.mjs';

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

// 模擬資料：6 個專案、不同類型與狀態、指派對象、優先權
export function demoItems() {
  const titles = ['登入頁驗證碼無法顯示', '訂單匯出 Excel 欄位錯位', '發票號碼重複檢查', '首頁載入速度優化', '會員等級計算錯誤',
    '購物車數量上限', 'API 逾時重試機制', '報表權限控管', '推播通知設定', '密碼重設信件延遲', '商品搜尋排序', '退貨流程調整'];
  const states = ['已提議', '作用中', '已解決', '已關閉'];
  const people = [ME, { displayName: '王小明', uniqueName: 'CORP\\ming' }, { displayName: '陳美玲', uniqueName: 'CORP\\meiling' }, null];
  const items = [];
  let id = 4100;
  const projects = Object.keys(PROJECT_DESC);
  for (let i = 0; i < 150; i++) {
    id += 1 + (i % 3);
    const project = projects[(i + Math.floor(i / 3)) % projects.length];
    items.push({
      id,
      project,
      type: i % 11 === 0 ? '需求' : i % 3 === 0 ? 'Bug' : 'Task',
      state: states[(i * 7) % 4],
      title: `${titles[(i * 5) % titles.length]}${i >= titles.length ? `（${Math.floor(i / titles.length) + 1}）` : ''}`,
      changed: new Date(Date.UTC(2026, 11, 10, 8) - i * 47 * 60000).toISOString(),
      created: new Date(Date.UTC(2026, 9, 1) + ((i * 7919) % 1500) * 3600000).toISOString(),
      priority: i % 7 === 0 ? null : (i % 4) + 1,
      assignedTo: people[(i + Math.floor(i / 6)) % 4]
    });
  }
  return items;
}

export async function startHarness({ items = demoItems(), storageFile, delay = null } = {}) {
  const tfs = await startMockTfs({ items, descriptions: PROJECT_DESC, delay: (req, url, body) => (state.delay ? state.delay(req, url, body) : 0) });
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
  const state = {
    focused: 'ws-shop',
    delay,
    storage: new Map(storageFile && fs.existsSync(storageFile) ? Object.entries(JSON.parse(fs.readFileSync(storageFile, 'utf8'))) : []),
    sse: new Set(),
    workerEvents: new Map(),
    handlers: new Map()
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
      log() {},
      settings: { get: async (k) => (k ? settings[k] : { ...settings }), set: async (k, v) => { settings[k] = v; } },
      secrets: { get: async () => 'mock-pat', set: async () => {}, delete: async () => {} },
      storage: {
        get: async (k) => (state.storage.has(k) ? state.storage.get(k) : null),
        set: async (k, v) => { state.storage.set(k, v); persist(); }
      },
      host: {
        has: (m) => ['project.list', 'workspace.list', 'workspace.readContext', 'agents.list'].includes(m),
        call: async (m) => {
          if (m === 'project.list') return { projects: ORCA_PROJECTS, truncated: false };
          if (m === 'workspace.list') return { workspaces: ORCA_WORKSPACES, truncated: false };
          if (m === 'workspace.readContext') {
            const w = ORCA_WORKSPACES.find((x) => x.id === state.focused);
            return w ? { workspaceId: w.id, branch: w.branch || '', displayName: w.name, terminals: [] } : null;
          }
          if (m === 'agents.list') return { agents: [] };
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
        shell: { openExternal: async () => ({ opened: false }) }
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
        res.end(JSON.stringify({ ok: false, error: e.message, code: e.code }));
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
      html = html.replace('href="panel.css"', 'href="/panel/panel.css"').replace('src="ui-helpers.js"', 'src="/panel/ui-helpers.js"').replace('src="panel.js"', 'src="/panel/panel.js"').replace('src="../assets/icon.png"', 'src="/assets/icon.png"');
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
    async close() {
      for (const r of state.sse) r.end();
      await new Promise((r) => server.close(r));
      await tfs.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

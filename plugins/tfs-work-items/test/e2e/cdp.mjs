// 極簡 Chrome DevTools Protocol 驅動（開發用，不需額外套件）：啟動無頭 Chrome、執行 JS、截圖。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function launchBrowser() {
  const exe = CANDIDATES.find((p) => fs.existsSync(p));
  if (!exe) throw new Error('找不到 Chrome / Edge，可用 CHROME_PATH 指定');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tfs-wi-cdp-'));
  const port = 9300 + Math.floor(Math.random() * 500);
  const proc = spawn(exe, [
    '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars', '--lang=zh-TW', 'about:blank'
  ], { stdio: 'ignore', windowsHide: true });
  let version;
  for (let i = 0; i < 100 && !version; i++) {
    await sleep(100);
    version = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json()).catch(() => null);
  }
  if (!version) throw new Error('Chrome 啟動逾時');
  return {
    port,
    async newPage() {
      const target = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' }).then((r) => r.json());
      const page = await connectPage(target.webSocketDebuggerUrl);
      // 關閉分頁（不只是斷線），否則面板的 SSE 連線會累積，超過瀏覽器每個主機 6 條連線的上限
      const disconnect = page.close;
      page.close = () => {
        disconnect();
        fetch(`http://127.0.0.1:${port}/json/close/${target.id}`).catch(() => {});
      };
      return page;
    },
    async close() {
      proc.kill();
      await sleep(300);
      try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* Chrome 可能還在釋放檔案 */ }
    }
  };
}

async function connectPage(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pending = new Map();
  const listeners = [];
  const errors = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    } else if (msg.method) {
      if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text);
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push(msg.params.args.map((a) => a.value ?? a.description).join(' '));
      for (const l of listeners) l(msg);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const n = ++id;
    // 頁面卡住（例如無窮迴圈）時不要讓測試無限等待
    const timer = setTimeout(() => { pending.delete(n); reject(new Error(`CDP 逾時：${method} ${String(params.expression || '').slice(0, 120)}`)); }, 30000);
    pending.set(n, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true }); // 無頭模式下讓 focus／blur 事件正常觸發

  const page = {
    send,
    errors,
    async setViewport(width, height) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    },
    async goto(url) {
      const loaded = new Promise((r) => listeners.push((m) => { if (m.method === 'Page.loadEventFired') r(); }));
      await send('Page.navigate', { url });
      await Promise.race([loaded, sleep(20000).then(() => { throw new Error(`頁面載入逾時：${url}`); })]);
    },
    async eval(expr) {
      const res = await send('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) throw new Error(`頁面執行錯誤：${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
      return res.result.value;
    },
    async waitFor(expr, { timeout = 8000, label = expr } = {}) {
      const start = Date.now();
      while (Date.now() - start < timeout) {
        if (await page.eval(`return Boolean(${expr});`).catch(() => false)) return;
        await sleep(60);
      }
      throw new Error(`等待逾時：${label}`);
    },
    async click(selector) {
      page.lastAction = `click ${selector}`;
      await page.eval(`const e = document.querySelector(${JSON.stringify(selector)}); if (!e) throw new Error('找不到 ' + ${JSON.stringify(selector)}); e.click();`);
    },
    async screenshot(file) {
      const { data } = await send('Page.captureScreenshot', { format: 'png' });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
    },
    close() { ws.close(); }
  };
  return page;
}

export { sleep };

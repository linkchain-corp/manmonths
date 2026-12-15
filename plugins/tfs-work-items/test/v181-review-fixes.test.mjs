import './helpers/isolate-cache.mjs';
// v1.8.1：PR #33 審查修正
//   [P1] Windows 驗證失敗改用 PAT（可能是不同帳號）時，快取必須落在實際身分的命名空間
//   [P2] #ID 精確搜尋收到 403／404 時，撤銷這筆工項的所有快取
// 全部使用模擬 TFS（test/mock-tfs.mjs）與合成帳號，不連線真實 TFS。
import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import activate, { __setWindowsTransportForTests } from '../worker/index.mjs';
import { startMockTfs, makeItems } from './mock-tfs.mjs';

const closers = [];
after(async () => { for (const c of closers) await c(); });
afterEach(() => __setWindowsTransportForTests(null));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tfs-wi-v181-'));

// 模擬 Windows 整合驗證：以標頭 x-mock-user 指定 Windows 帳號；down=true 時回傳可改用 PAT 的失敗
function windowsAs(state) {
  return (cfg, relativePath, { method = 'GET', body = null, contentType = 'application/json' } = {}) => {
    state.calls = (state.calls || 0) + 1;
    if (state.down) {
      const e = new Error('Windows 整合驗證失敗 (HTTP 401)：模擬');
      e.code = 'not_permitted';
      e.fallbackToPat = true;
      return Promise.reject(e);
    }
    const url = new URL(relativePath.replace(/^\/+/, ''), cfg.tfsUrl + '/');
    const payload = body !== null ? JSON.stringify(body) : null;
    return new Promise((resolve, reject) => {
      const req = http.request(url, { method, headers: { 'x-mock-user': state.user, ...(payload ? { 'Content-Type': contentType } : {}) } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 200 && res.statusCode < 300) return resolve(text ? JSON.parse(text) : null);
          const e = new Error(`TFS API 錯誤 (HTTP ${res.statusCode})：${text.slice(0, 100)}`);
          e.code = res.statusCode === 403 ? 'not_permitted' : 'action_failed';
          reject(e);
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  };
}

async function boot({ items, control = {}, settings: extra = {} } = {}) {
  const server = await startMockTfs({ items, control });
  closers.push(server.close);
  const settings = { tfsUrl: server.url, project: '', apiVersion: '5.0', allowInsecureTls: false, authMode: 'pat', defaultAgent: 'claude', ...extra };
  const posts = [];
  const handlers = new Map();
  process.env.TFS_WORK_ITEMS_CACHE_DIR = tmpDir();
  activate({
    log() {},
    settings: { get: async (k) => (k ? settings[k] : { ...settings }), set: async (k, v) => { settings[k] = v; } },
    secrets: { get: async () => 'synthetic-pat-B', set: async () => {}, delete: async () => {} },
    storage: { get: async () => null, set: async () => {} },
    host: { call: async () => ({}), has: () => false },
    panels: { handle: (n, f) => handlers.set(n, f), post: (e, p) => posts.push([e, p]) }
  });
  const call = (name, input) => handlers.get(name)(input || {}, {});
  return { tfs: server, call, settings, posts };
}

const Q = { assignees: { me: false, none: false, people: [] }, stateMode: 'all' };

// Windows A 建立身分 → Windows 失敗改用 PAT B 取得工項 → 重新連線回到 Windows A
async function windowsThenPat({ windowsUser, control = {} }) {
  const items = makeItems({ perProject: { ProjA: 5 } });
  const win = { user: windowsUser, down: false };
  __setWindowsTransportForTests(windowsAs(win));
  const w = await boot({ items, control, settings: { authMode: 'windows' } });
  const target = items[0].id;
  // 1. Windows 帳號 A 通過 connectionData，建立 namespace(A)
  await w.call('tfs.listProjects');
  // 2. Windows 回 401，改由 PAT 取得工項詳情
  win.down = true;
  const det = await w.call('tfs.getWorkItemDetail', { id: target });
  assert.equal(det.fromCache, false);
  await sleep(80);
  // 3. 恢復 Windows A 並重新確認身分（測試連線會重新嘗試 Windows 驗證）
  win.down = false;
  const conn = await w.call('tfs.testConnection', {});
  assert.equal(conn.authUsed, 'windows');
  return { w, win, target, items };
}

test('[P1] Windows A → PAT B → Windows A：B 的工項只寫入 B 的範圍，A 的 cacheOnly 取不到', async () => {
  const { w, target } = await windowsThenPat({ windowsUser: 'guid-windows-A' });
  const asA = await w.call('tfs.getWorkItemDetail', { id: target, cacheOnly: true });
  assert.equal(asA.item, null, '切回 Windows A 後不得從快取取得 PAT B 的工項');
  assert.equal(asA.reason, 'miss');
  // 改用 PAT 模式（帳號 B）：B 的範圍確實有這筆快取
  w.settings.authMode = 'pat';
  const asB = await w.call('tfs.getWorkItemDetail', { id: target, cacheOnly: true });
  assert.ok(asB.item, 'PAT B 的回應寫入 B 自己的範圍');
  assert.equal(asB.fromCache, true);
});

test('[P1] Windows 與 PAT 實際是同一個帳號：備援取得的工項可由 Windows 身分使用', async () => {
  const { w, target } = await windowsThenPat({ windowsUser: 'guid-me' }); // PAT 在 mock 中也是 guid-me
  const asA = await w.call('tfs.getWorkItemDetail', { id: target, cacheOnly: true });
  assert.ok(asA.item, '同一身分共用命名空間');
  assert.equal(asA.fromCache, true);
});

test('[P1] PAT 備援的身分確認失敗：這次回應不寫入任何快取', async () => {
  // PAT（沒有 x-mock-user 標頭）的 connectionData 只在第一次之後失敗
  const control = { connectionDataFail: (req) => (!req.headers['x-mock-user'] && control.patVerifyBroken ? 500 : 0) };
  control.patVerifyBroken = true;
  const { w, target } = await windowsThenPat({ windowsUser: 'guid-windows-A', control });
  assert.equal((await w.call('tfs.getWorkItemDetail', { id: target, cacheOnly: true })).item, null, 'A 的範圍沒有');
  control.patVerifyBroken = false;
  w.settings.authMode = 'pat';
  const asB = await w.call('tfs.getWorkItemDetail', { id: target, cacheOnly: true });
  assert.equal(asB.item, null, '身分未確認時也不寫入 B 的範圍');
});

test('[P1] 備援期間的清單查詢也寫入 B 的範圍，切回 A 後 peekList 不顯示 B 的清單', async () => {
  const items = makeItems({ perProject: { ProjA: 5 } });
  const win = { user: 'guid-windows-A', down: false };
  __setWindowsTransportForTests(windowsAs(win));
  const w = await boot({ items, settings: { authMode: 'windows' } });
  await w.call('tfs.listProjects');
  win.down = true;
  const list = await w.call('tfs.listWorkItems', Q);
  assert.equal(list.items.length, 5);
  await sleep(80);
  win.down = false;
  await w.call('tfs.testConnection', {});
  assert.equal((await w.call('cache.peekList', Q)).hit, false, 'A 沒有這個查詢的快取');
  w.settings.authMode = 'pat';
  assert.equal((await w.call('cache.peekList', Q)).hit, true, 'B 的範圍有');
});

test('[P2] #ID 精確搜尋收到 403：撤銷詳情、清單、最近更新 overlay 中的這筆工項', async () => {
  const items = makeItems({ perProject: { ProjA: 6 } });
  const w = await boot({ items });
  const created = await w.call('tfs.createWorkItem', { project: 'ProjA', type: 'Task', title: '模擬新工項' });
  const id = created.id ?? created.item?.id;
  assert.ok(id, '建立模擬工項');
  const list = await w.call('tfs.listWorkItems', Q);
  assert.ok(list.items.some((i) => i.id === id));
  await w.call('tfs.getWorkItemDetail', { id });
  await sleep(80);
  assert.ok((await w.call('tfs.getWorkItemDetail', { id, cacheOnly: true })).item);

  items.find((i) => i.id === id).forbidden = true;
  const res = await w.call('tfs.listWorkItems', { ...Q, search: `#${id}` });
  assert.deepEqual([res.items.length, res.notFound], [0, true]);
  assert.equal((await w.call('tfs.getWorkItemDetail', { id, cacheOnly: true })).item, null, 'cacheOnly 不再回傳詳情');
  const peek = await w.call('cache.peekList', Q);
  assert.ok(!peek.items.some((i) => i.id === id), '一般清單快取（含 overlay）不含這筆');
  assert.deepEqual(w.posts.filter(([e]) => e === 'tfs.itemRevoked').map(([, p]) => [p.id, p.reason]), [[id, 'forbidden']]);
});

test('[P2] #ID 精確搜尋收到 404（已刪除）：同樣撤銷快取', async () => {
  const items = makeItems({ perProject: { ProjA: 6 } });
  const w = await boot({ items });
  const list = await w.call('tfs.listWorkItems', Q);
  const id = list.items[0].id;
  await w.call('tfs.getWorkItemDetail', { id });
  await sleep(80);
  items.splice(items.findIndex((i) => i.id === id), 1);
  const res = await w.call('tfs.listWorkItems', { ...Q, search: String(id) });
  assert.equal(res.notFound, true);
  assert.equal((await w.call('tfs.getWorkItemDetail', { id, cacheOnly: true })).item, null);
  const peek = await w.call('cache.peekList', Q);
  assert.ok(!peek.items.some((i) => i.id === id));
  assert.equal(peek.total, list.total - 1);
  assert.deepEqual(w.posts.filter(([e]) => e === 'tfs.itemRevoked').map(([, p]) => [p.id, p.reason]), [[id, 'not-found']]);
});

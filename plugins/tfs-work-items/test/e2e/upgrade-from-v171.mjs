// 升級相容性（開發用）：由 v1.7.1 升級到目前版本。
// 以 git 取出 v1.7.1 實際的 Worker（48bf8f9），對模擬 TFS 產生真實的 1.7.1 外掛儲存（偏好、專案自訂名稱、Orca 專案關聯）
// 與加密快取（清單、工項詳情），再用目前的 Worker 開啟「同一份」儲存與快取資料夾，確認資料沿用、新功能使用預設值。
// 執行（在 repo 根目錄）：node plugins/tfs-work-items/test/e2e/upgrade-from-v171.mjs
// 這是模擬環境的自動化驗證（模擬 TFS、模擬 Orca Host），不會連線真實的 TFS，也不會呼叫真實的 orca.exe。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const V171 = '48bf8f9';
const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const REPO = path.resolve(PLUGIN_DIR, '..', '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tfs-wi-upgrade-'));
const cacheDir = path.join(root, 'cache');
process.env.TFS_WORK_ITEMS_CACHE_DIR = cacheDir;
process.env.TFS_WORK_ITEMS_FAKE_ORCA_CLI = path.join(PLUGIN_DIR, 'test', 'fake-orca-cli.mjs');
process.env.TFS_WI_FAKE_ORCA_STATE = path.join(root, 'orca-cli-state.json');
delete process.env.ORCA_CLI_COMMAND;
fs.writeFileSync(process.env.TFS_WI_FAKE_ORCA_STATE, JSON.stringify({ version: '1.4.309', agents: [], chats: [] }));

// v1.7.1 的 Worker：逐檔從 git 取出到暫存資料夾（原始位元組）
const oldDir = path.join(root, 'v171');
const files = execFileSync('git', ['-C', REPO, 'ls-tree', '-r', '--name-only', V171, '--', 'plugins/tfs-work-items/worker', 'plugins/tfs-work-items/orca-plugin.json'], { encoding: 'utf8' }).split('\n').filter(Boolean);
for (const f of files) {
  const out = path.join(oldDir, f);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, execFileSync('git', ['-C', REPO, 'show', `${V171}:${f}`], { maxBuffer: 64 * 1024 * 1024 }));
}
const oldWorker = path.join(oldDir, 'plugins', 'tfs-work-items', 'worker', 'index.mjs');
assert.match(fs.readFileSync(path.join(oldDir, 'plugins', 'tfs-work-items', 'orca-plugin.json'), 'utf8'), /"version": "1\.7\.1"/);

const { startMockTfs, makeItems } = await import(pathToFileURL(path.join(PLUGIN_DIR, 'test', 'mock-tfs.mjs')).href);
const tfs = await startMockTfs({ items: makeItems({ perProject: { ProjA: 12, ProjB: 8 } }) });

// 同一份 Orca 外掛儲存（storage:own）、設定（settings:own）與 PAT（secrets:own）
const storage = new Map();
const settings = { tfsUrl: tfs.url, project: '', apiVersion: '5.0', allowInsecureTls: false, authMode: 'pat', defaultAgent: 'claude', maxLoadedItems: 1000 };
let pat = 'mock-pat';
const PROJECTS = [{ id: 'op-shop', name: 'shop-web', hostId: 'local', kind: 'git' }];
const WORKSPACES = [{ id: 'op-shop::C:/src/shop', kind: 'worktree', name: 'shop-web', projectId: 'op-shop', hostId: 'local', branch: 'main', lastActivityAt: 1, terminalCount: 0 }];

async function boot(file) {
  const handlers = new Map();
  const mod = await import(`${pathToFileURL(file).href}?v=${Date.now()}`);
  mod.default({
    api: { major: 1, minor: 10 },
    log() {},
    settings: { get: async (k) => (k ? settings[k] : { ...settings }), set: async (k, v) => { settings[k] = v; } },
    secrets: { get: async () => pat, set: async (k, v) => { pat = v; }, delete: async () => { pat = null; } },
    storage: { get: async (k) => (storage.has(k) ? structuredClone(storage.get(k)) : null), set: async (k, v) => { storage.set(k, structuredClone(v)); } },
    host: {
      has: (m) => ['project.list', 'workspace.list', 'workspace.readContext', 'agents.list', 'agent.launch', 'terminal.sendText', 'terminal.focus', 'terminal.list'].includes(m),
      call: async (m) => {
        if (m === 'project.list') return { projects: PROJECTS, truncated: false };
        if (m === 'workspace.list') return { workspaces: WORKSPACES, truncated: false };
        if (m === 'workspace.readContext') return { workspaceId: WORKSPACES[0].id, displayName: 'shop-web', branch: 'main', terminals: [] };
        if (m === 'agents.list') return { agents: [] };
        return {};
      }
    },
    events: { on() {} },
    panels: { handle: (n, f) => handlers.set(n, f), post() {} }
  });
  return (name, input) => handlers.get(name)(input ?? {}, { panel: { id: 'tfs-work-items' } });
}

const results = [];
const step = async (name, fn) => {
  try { await fn(); results.push({ name, ok: true }); console.log(`✔ ${name}`); }
  catch (e) { results.push({ name, ok: false, error: e.message }); console.log(`✖ ${name}\n    ${e.message}`); }
};

let old;
let listQuery;
let firstId;
await step('v1.7.1：寫入偏好、專案自訂名稱、Orca 專案關聯，並建立清單與詳情的加密快取', async () => {
  old = await boot(oldWorker);
  const conn = await old('tfs.testConnection', {});
  const projA = conn.projects.find((p) => p.name === 'ProjA');
  await old('aliases.set', { changes: [{ projectId: projA.id, alias: '購物網站' }] });
  await old('prefs.set', { prefs: { viewMode: 'detail', favorites: ['ProjA'], query: { range: 'manual', projects: ['ProjA'] }, autoLink: true } });
  await old('orca.links.set', { projectId: 'op-shop', hostId: 'local', mode: 'manual', tfsProjects: ['ProjA'] });
  listQuery = { range: 'manual', projects: ['ProjA'], assignee: 'all', stateMode: 'all', pageSize: 50 };
  const list = await old('tfs.listWorkItems', listQuery);
  assert.ok(list.items.length > 0, '1.7.1 清單有資料');
  firstId = list.items[0].id;
  const detail = await old('tfs.getWorkItemDetail', { id: firstId });
  assert.equal(detail.item.id, firstId);
  const stats = await old('cache.stats', {});
  assert.ok(stats.bytes > 0 || stats.totalBytes > 0 || JSON.stringify(stats).match(/[1-9]/), '已寫入快取');
  assert.ok(fs.readdirSync(cacheDir).length > 0, '快取資料夾有檔案');
});
const storageKeys171 = [...storage.keys()].sort();

let cur;
await step(`目前版本（${JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'orca-plugin.json'), 'utf8')).version}）開啟同一份資料：設定、偏好、名稱、關聯都沿用`, async () => {
  cur = await boot(path.join(PLUGIN_DIR, 'worker', 'index.mjs'));
  const cfg = await cur('tfs.getConfig', {});
  assert.equal(cfg.tfsUrl, tfs.url);
  assert.equal(cfg.hasPat, true, 'PAT 沿用（secrets:own）');
  const prefs = await cur('prefs.get', {});
  assert.equal(prefs.prefs.viewMode, 'detail');
  assert.deepEqual(prefs.prefs.favorites, ['ProjA']);
  const projects = await cur('tfs.listProjects', {});
  assert.equal(projects.projects.find((p) => p.name === 'ProjA')?.alias, '購物網站', '專案自訂名稱沿用');
  const links = await cur('orca.links.current', {});
  assert.deepEqual(links.tfsProjects, ['ProjA'], 'Orca 專案關聯沿用');
});

await step('v1.7.1 的加密快取：可直接讀取（清單與詳情），不需要重新下載', async () => {
  const peek = await cur('cache.peekList', listQuery);
  assert.equal(peek.hit, true, `清單快取命中（${peek.reason || ''}）`);
  assert.ok(peek.items.some((i) => i.id === firstId));
  const d = await cur('tfs.getWorkItemDetail', { id: firstId, cacheOnly: true });
  assert.equal(d.item?.id, firstId, '詳情快取命中');
});

await step('新功能使用預設值：傳送至聊天、AI 任務與 Prompt、傳送模式', async () => {
  const s = await cur('chat.settings.get', {});
  assert.equal(s.defaultSendMode, 'full', '預設為完整內容');
  assert.equal(s.tasks.length, 6);
  assert.ok(s.tasks.every((t) => t.template === t.defaultTemplate), '範本都是預設');
  const caps = await cur('chat.capabilities', {});
  assert.equal(caps.cli.found, true);
  const t = await cur('chat.resolveTarget', { item: { id: firstId, projectName: 'ProjA' } });
  assert.equal(t.state, 'mapped', '依 v1.7.1 的 Orca 專案關聯反查派送對應');
  assert.equal(t.mapping.projectId, 'op-shop');
  const p = await cur('chat.preview', { item: { id: firstId, title: 't', projectName: 'ProjA', webUrl: 'https://x/1' } });
  assert.equal(p.sendMode, 'full');
  assert.ok(p.chat.length > 0);
});

await step('v1.7 的派送介面（tfs.launchAgent、tfs.listCurrentAgents）仍可使用', async () => {
  const r = await cur('tfs.listCurrentAgents', {});
  assert.ok(Array.isArray(r.agents));
});

await step('升級不刪除、不改寫 v1.7.1 的儲存項目（只新增 v1.8 的派送設定）', async () => {
  for (const k of storageKeys171) assert.ok(storage.has(k), `保留 ${k}`);
  const added = [...storage.keys()].filter((k) => !storageKeys171.includes(k));
  assert.ok(added.every((k) => /^chatDispatch\./.test(k)), `新增的項目：${added.join(', ') || '（無）'}`);
});

await tfs.close();
fs.rmSync(root, { recursive: true, force: true });
const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} 通過（v1.7.1 儲存項目：${storageKeys171.join(', ')}）`);
process.exit(passed === results.length ? 0 : 1);

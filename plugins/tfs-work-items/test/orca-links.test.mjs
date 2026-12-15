import './helpers/isolate-cache.mjs';
// Orca 專案自動關聯（使用 Mock Host：模擬 project.list / workspace.list / workspace.readContext 與 storage）
// 注意：這裡是自動化測試的模擬資料，不代表實際 Orca 環境驗證結果。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOrcaLinks, remoteProject, LINKS_KEY } from '../worker/orca-links.mjs';

const TFS = 'https://tfs.example.com/tfs/DefaultCollection';
const CATALOG = [{ name: 'WebShop' }, { name: 'Billing' }, { name: 'manmonths' }];

function mockHost({ projects, workspaces, focused = 'ws-1', methods } = {}) {
  const store = new Map();
  const calls = [];
  const state = { focused };
  const host = {
    has: (m) => (methods || ['project.list', 'workspace.list', 'workspace.readContext']).includes(m),
    call: async (m) => {
      calls.push(m);
      if (m === 'project.list') return { projects, truncated: false };
      if (m === 'workspace.list') return { workspaces, truncated: false };
      if (m === 'workspace.readContext') return state.focused ? { workspaceId: state.focused, displayName: state.focused, branch: 'main', terminals: [] } : null;
      throw new Error(`unknown ${m}`);
    }
  };
  return { orca: { host, storage: { get: async (k) => store.get(k) ?? null, set: async (k, v) => { store.set(k, v); } } }, store, calls, state };
}

const PROJECTS = [
  { id: 'p-shop', name: 'shop-web', kind: 'git', hostId: 'local', path: 'C:\\src\\shop-web' },
  { id: 'p-bill', name: 'Billing', kind: 'git', hostId: 'local', path: 'C:\\src\\billing' },
  { id: 'p-docs', name: 'docs', kind: 'folder', hostId: 'local', path: 'C:\\src\\docs' },
  { id: 'p-remote', name: 'remote-svc', kind: 'git', hostId: 'ssh:box', path: '/srv/remote' }
];
const WORKSPACES = [
  { id: 'ws-1', projectId: 'p-shop', hostId: 'local', name: 'shop-web' },
  { id: 'ws-2', projectId: 'p-bill', hostId: 'local', name: 'billing' },
  { id: 'ws-3', projectId: 'p-docs', hostId: 'local', name: 'docs' }
];
const REMOTES = {
  'C:\\src\\shop-web': ['https://tfs.example.com/tfs/DefaultCollection/WebShop/_git/shop-web'],
  // 不同 Collection 的 remote：不可套用
  'C:\\src\\billing': ['https://tfs.example.com/tfs/OtherCollection/Billing/_git/billing']
};

function make(opts = {}) {
  const h = mockHost({ projects: PROJECTS, workspaces: WORKSPACES, ...opts });
  const links = createOrcaLinks(h.orca, {
    getTfsUrl: async () => TFS,
    listTfsProjects: async () => CATALOG,
    readRemotes: async (p) => (p.hostId === 'local' && p.kind === 'git' ? REMOTES[p.path] || [] : [])
  });
  return { ...h, links };
}

test('remote 必須與 Collection 完全相同才算數', () => {
  const coll = { host: 'tfs.example.com', path: '/tfs/DefaultCollection' };
  assert.equal(remoteProject('https://tfs.example.com/tfs/DefaultCollection/WebShop/_git/shop-web', coll), 'webshop');
  assert.equal(remoteProject('https://tfs.example.com/tfs/OtherCollection/WebShop/_git/shop-web', coll), '');
  assert.equal(remoteProject('https://evil.example.com/tfs/DefaultCollection/WebShop/_git/x', coll), '');
  assert.equal(remoteProject('git@tfs.example.com:v3/x/WebShop/shop', coll), '', 'scp 形式不猜測');
});

test('自動偵測：Git remote 完全相符才自動關聯；名稱相同只列為建議；不同 Collection 不套用', async () => {
  const { links } = make();
  const inv = await links.inventory();
  assert.equal(inv.supported, true);
  const row = (id) => inv.rows.find((r) => r.id === id);
  assert.deepEqual(row('p-shop').link, { source: 'auto', tfsProjects: ['WebShop'] });
  assert.equal(row('p-bill').link, null, '不同 Collection 不可自動關聯');
  assert.deepEqual(row('p-bill').suggested, ['Billing'], '名稱相同只當建議');
  assert.equal(row('p-docs').link, null);
  assert.match(row('p-remote').note, /手動/);
});

test('目前 Orca 專案：有關聯回傳 TFS 專案；沒有關聯時不猜測', async () => {
  const { links, state } = make();
  const cur = await links.current();
  assert.equal(cur.state, 'linked');
  assert.deepEqual(cur.tfsProjects, ['WebShop']);
  assert.equal(cur.orcaProject.name, 'shop-web');
  state.focused = 'ws-2';
  const bill = await links.current();
  assert.equal(bill.state, 'unlinked');
  assert.deepEqual(bill.tfsProjects, [], '有建議也不會自動套用');
  assert.deepEqual(bill.suggested, ['Billing']);
  state.focused = '';
  assert.equal((await links.current()).state, 'no-workspace');
});

test('手動關聯多個 TFS 專案、取消關聯、恢復自動偵測，並持久化', async () => {
  const h = make();
  const { links, store, state } = h;
  await links.set({ projectId: 'p-bill', hostId: 'local', mode: 'manual', tfsProjects: ['Billing', 'manmonths'] });
  state.focused = 'ws-2';
  let cur = await links.current();
  assert.deepEqual(cur.tfsProjects, ['Billing', 'manmonths']);
  assert.equal(cur.source, 'manual');
  const saved = store.get(LINKS_KEY);
  assert.ok(saved['tfs.example.com/tfs/defaultcollection']['local|p-bill'], '依 Collection 保存');

  // 手動關聯不會被自動偵測覆蓋
  await links.set({ projectId: 'p-shop', hostId: 'local', mode: 'manual', tfsProjects: ['manmonths'] });
  state.focused = 'ws-1';
  assert.deepEqual((await links.current({ force: true })).tfsProjects, ['manmonths']);

  // 取消關聯：自動偵測也不再套用
  await links.set({ projectId: 'p-shop', hostId: 'local', mode: 'none' });
  cur = await links.current({ force: true });
  assert.equal(cur.state, 'unlinked');
  assert.equal(cur.source, 'none');

  // 恢復自動偵測
  await links.set({ projectId: 'p-shop', hostId: 'local', mode: 'auto' });
  assert.deepEqual((await links.current({ force: true })).tfsProjects, ['WebShop']);

  // 重新建立（模擬重開 Orca）後設定仍在
  const again = createOrcaLinks(h.orca, { getTfsUrl: async () => TFS, listTfsProjects: async () => CATALOG, readRemotes: async () => [] });
  state.focused = 'ws-2';
  assert.deepEqual((await again.current()).tfsProjects, ['Billing', 'manmonths']);

  await assert.rejects(links.set({ projectId: 'p-shop', hostId: 'local', mode: 'manual', tfsProjects: [] }), /至少/);
  await assert.rejects(links.set({ projectId: 'nope', hostId: 'local', mode: 'none' }), /找不到/);
});

test('手動關聯的 TFS 專案已不存在時標示失效，不會查詢不存在的專案', async () => {
  const { links, state } = make();
  await links.set({ projectId: 'p-bill', hostId: 'local', mode: 'manual', tfsProjects: ['Billing', 'GoneProject'] });
  state.focused = 'ws-2';
  const cur = await links.current({ force: true });
  assert.deepEqual(cur.tfsProjects, ['Billing']);
  const row = (await links.inventory()).rows.find((r) => r.id === 'p-bill');
  assert.deepEqual(row.link.missing, ['GoneProject']);
});

test('workspace.changed 去重：同一個 Workspace 的終端機變化不重複觸發', () => {
  const { links } = make();
  assert.equal(links.workspaceChanged({ workspaceId: 'ws-1' }), true);
  assert.equal(links.workspaceChanged({ workspaceId: 'ws-1' }), false);
  assert.equal(links.workspaceChanged({ workspaceId: 'ws-2' }), true);
  assert.equal(links.workspaceChanged(null), true);
  assert.equal(links.workspaceChanged(null), false);
});

test('Host 不支援 project.list（舊版 Orca）時回報不支援，不呼叫任何 API', async () => {
  const { links, calls } = make({ methods: ['workspace.readContext'] });
  assert.equal(links.supported(), false);
  assert.equal((await links.inventory()).supported, false);
  assert.equal((await links.current()).state, 'unsupported');
  assert.deepEqual(calls, []);
});

test('清單快取 5 分鐘；新建的 Workspace 不在快取時會重新讀取', async () => {
  const h = make();
  await h.links.current();
  const before = h.calls.filter((c) => c === 'project.list').length;
  await h.links.current();
  assert.equal(h.calls.filter((c) => c === 'project.list').length, before, '快取期間不重複讀取');
  WORKSPACES.push({ id: 'ws-new', projectId: 'p-shop', hostId: 'local', name: 'new' });
  h.state.focused = 'ws-new';
  const cur = await h.links.current();
  WORKSPACES.pop();
  assert.deepEqual(cur.tfsProjects, ['WebShop']);
});

test('Worker 只在 Workspace 真的切換時通知面板', async () => {
  const { default: activate } = await import('../worker/index.mjs');
  const posts = [];
  let handler = null;
  const h = mockHost({ projects: PROJECTS, workspaces: WORKSPACES });
  activate({
    log() {},
    settings: { get: async (k) => (k ? { tfsUrl: TFS }[k] : { tfsUrl: TFS }), set: async () => {} },
    secrets: { get: async () => 'x', set: async () => {}, delete: async () => {} },
    storage: h.orca.storage,
    host: h.orca.host,
    events: { on: (name, fn) => { if (name === 'workspace.changed') handler = fn; } },
    panels: { handle() {}, post: (e, p) => posts.push([e, p]) }
  });
  assert.ok(handler, '要訂閱 workspace.changed');
  handler({ context: { workspaceId: 'ws-1', terminals: [] } });
  handler({ context: { workspaceId: 'ws-1', terminals: [{ id: 't1' }] } });
  handler({ context: { workspaceId: 'ws-2', terminals: [] } });
  assert.deepEqual(posts, [['orca.workspaceChanged', { workspaceId: 'ws-1' }], ['orca.workspaceChanged', { workspaceId: 'ws-2' }]]);
});

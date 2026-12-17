import './helpers/isolate-cache.mjs';
// v1.8.0：傳送至聊天（Orca CLI 建立／列出／傳送聊天、Claude／Codex CLI、專案對應、防重複、跨專案保護）。
// 使用模擬 TFS（test/mock-tfs.mjs）、模擬 Orca Host（本檔）與模擬 Orca CLI（test/fake-orca-cli.mjs）。
// 安全：所有測試都把 Orca CLI 指向模擬程式，並把 LOCALAPPDATA 改到暫存資料夾，絕不呼叫真實的 orca.exe。
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import activate from '../worker/index.mjs';
import { createOrcaCli, worktreeSelector, projectIdOfWorktree, versionBelow, resolveCli, CliError } from '../worker/orca-cli.mjs';
import { createChatDispatch, sanitizeStore, DISPATCH_KEY, ORCA_BRIDGE_CODES, dispatchFailure } from '../worker/chat-dispatch.mjs';
import { startMockTfs, makeItems } from './mock-tfs.mjs';

const FAKE_CLI = fileURLToPath(new URL('./fake-orca-cli.mjs', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tfs-wi-chat-'));
process.env.LOCALAPPDATA = path.join(tmp, 'localappdata'); // 找不到真實的 orca.exe
delete process.env.ORCA_CLI_COMMAND;
const STATE = path.join(tmp, 'orca-state.json');
process.env.TFS_WORK_ITEMS_FAKE_ORCA_CLI = FAKE_CLI;
process.env.TFS_WI_FAKE_ORCA_STATE = STATE;

const closers = [];
after(async () => { for (const c of closers) await c(); fs.rmSync(tmp, { recursive: true, force: true }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readState = () => JSON.parse(fs.readFileSync(STATE, 'utf8'));
const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';

function resetCli(extra = {}) {
  fs.writeFileSync(STATE, JSON.stringify({
    version: '1.4.308',
    installed: [{ id: 'claude', name: 'Claude', default: false }, { id: 'codex', name: 'Codex', default: true }],
    agents: [
      { orcaSessionId: S1, kind: 'chat', agent: 'claude', state: 'done', worktreeId: 'op-a::C:/src/a', workspace: 'a-main', repo: 'repo-a', hostId: 'local', title: '登入問題討論', updatedAt: 2000 },
      { orcaSessionId: S2, kind: 'chat', agent: 'codex', state: 'working', worktreeId: 'op-b::C:/src/b', workspace: 'b-main', repo: 'repo-b', hostId: 'local', title: '報表重構', updatedAt: 1000 },
      { orcaSessionId: '33333333-3333-4333-8333-333333333333', kind: 'terminal', agent: 'claude', state: 'blocked', worktreeId: 'op-a::C:/src/a', workspace: 'a-main', hostId: 'local', title: null, updatedAt: 3000 }
    ],
    workspaceNames: { 'op-a::C:/src/a': 'a-main', 'op-b::C:/src/b': 'b-main' },
    ...extra
  }));
}
beforeEach(() => resetCli());

const PROJECTS = [
  { id: 'op-a', name: 'repo-a', kind: 'git', hostId: 'local', path: 'C:\\nonexistent\\a' },
  { id: 'op-b', name: 'repo-b', kind: 'git', hostId: 'local', path: 'C:\\nonexistent\\b' }
];
const WORKSPACES = [
  { id: 'op-a::C:/src/a', kind: 'worktree', name: 'a-main', projectId: 'op-a', hostId: 'local', path: 'C:/src/a', branch: 'main', status: { lastActivityAt: 10, terminalCount: 1 } },
  { id: 'identity:a-feature', kind: 'worktree', name: 'a-feature', projectId: 'op-a', hostId: 'local', path: 'C:/src/a2', branch: 'feature', status: { lastActivityAt: 50, terminalCount: 0 } },
  { id: 'op-b::C:/src/b', kind: 'worktree', name: 'b-main', projectId: 'op-b', hostId: 'local', path: 'C:/src/b', branch: 'main', status: { lastActivityAt: 30, terminalCount: 0 } },
  { id: 'folder:f1', kind: 'folder', name: 'notes', projectId: null, hostId: null, path: 'C:/notes', branch: null }
];

async function boot({ items = makeItems({ perProject: { ProjA: 3, ProjB: 3 } }), storage = {}, hostMethods = null, focused = 'op-b::C:/src/b' } = {}) {
  const server = await startMockTfs({ items });
  closers.push(server.close);
  const settings = { tfsUrl: server.url, project: '', apiVersion: '5.0', allowInsecureTls: false, authMode: 'pat', defaultAgent: 'claude' };
  const store = new Map(Object.entries(storage));
  const host = { calls: [], launched: [], sent: [], terminals: { 'op-a::C:/src/a': [{ id: 'term-a1' }] } };
  const methods = hostMethods || ['project.list', 'workspace.list', 'workspace.readContext', 'agents.list', 'agent.launch', 'terminal.sendText', 'terminal.focus', 'terminal.list'];
  const handlers = new Map();
  activate({
    api: { major: 1, minor: 10 },
    log() {},
    settings: { get: async (k) => (k ? settings[k] : { ...settings }), set: async (k, v) => { settings[k] = v; } },
    secrets: { get: async () => 'pat-token', set: async () => {}, delete: async () => {} },
    storage: { get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : null), set: async (k, v) => { store.set(k, structuredClone(v)); } },
    host: {
      has: (m) => methods.includes(m),
      call: async (m, p = {}) => {
        host.calls.push([m, p]);
        if (!methods.includes(m)) throw Object.assign(new Error(`unknown ${m}`), { code: 'unknown_method' });
        if (m === 'project.list') return { projects: PROJECTS, truncated: false };
        if (m === 'workspace.list') return { workspaces: WORKSPACES, truncated: false };
        if (m === 'workspace.readContext') { const w = WORKSPACES.find((x) => x.id === focused); return w ? { workspaceId: w.id, displayName: w.name, branch: w.branch || '', terminals: [] } : null; }
        if (m === 'agents.list') {
          const ws = p?.workspaceId || focused;
          const base = ws === 'op-a::C:/src/a' ? [{ terminalId: 'term-a1', title: 'Claude Code', agent: 'claude', state: 'waiting', stateStartedAt: 5000 }] : [];
          return { agents: [...base, ...host.launched.filter((l) => l.workspaceId === ws).map((l) => ({ terminalId: l.terminalId, agent: l.agent, state: 'waiting', stateStartedAt: 1 }))] };
        }
        if (m === 'agent.launch') { const t = { terminalId: `term-new-${host.launched.length + 1}`, ...p }; host.launched.push(t); (host.terminals[p.workspaceId] ||= []).push({ id: t.terminalId }); return { terminalId: t.terminalId }; }
        if (m === 'terminal.list') return { terminals: host.terminals[p.workspaceId] || [] };
        if (m === 'terminal.focus') return { focused: true };
        if (m === 'terminal.sendText') { host.sent.push(p); return { accepted: true }; }
        return {};
      }
    },
    events: { on() {} },
    panels: { handle: (n, f) => handlers.set(n, f), post() {} }
  });
  // 模擬 Orca 外掛橋接（1.4.309 實測）：錯誤碼只保留允許清單（其他變成 action_failed）、data 丟掉；
  // chat.dispatch 的失敗結果依面板的做法還原成錯誤（panel/chat-dispatch.js）
  const call = async (name, input) => {
    let r;
    try {
      r = await handlers.get(name)(input || {}, {});
    } catch (e) {
      throw Object.assign(new Error(e?.message || String(e)), { code: ORCA_BRIDGE_CODES.has(e?.code) ? e.code : 'action_failed' });
    }
    if (name === 'chat.dispatch' && r && r.ok === false && r.dispatchError) throw Object.assign(new Error(r.dispatchError.message), { code: r.dispatchError.code, data: r.dispatchError.data });
    return r;
  };
  const raw = (name, input) => handlers.get(name)(input || {}, {});
  return { call, raw, host, store, settings, tfs: server, items };
}

const collKeyOf = (url) => { const u = new URL(url); return `${u.hostname.toLowerCase()}${u.port ? `:${u.port}` : ''}${u.pathname.replace(/\/+$/, '').toLowerCase()}`; };
const linkStorage = (url, rows) => ({ 'orcaProjectLinks.v1': { [collKeyOf(url)]: rows } });
const itemOf = (w, project = 'ProjA') => { const it = w.items.find((x) => x.project === project); return { id: it.id, type: it.type, title: it.title, state: it.state, projectName: project, webUrl: `${w.settings.tfsUrl}/${project}/_workitems/edit/${it.id}` }; };
let rid = 0;
const req = () => `req-${Date.now()}-${++rid}`;

test('草稿與預覽保留描述的 Markdown 表格與圖片來源；同長度描述更新不會用到舊內容', async () => {
  const w = await boot();
  const item = { ...itemOf(w), descriptionLoaded: true,
    description: '<table><tr><th>套件</th><th>狀態</th></tr><tr><td>Spire.PDF</td><td>通過</td></tr></table><img src="/image.png" alt="截圖">' };
  const preview = await w.call('chat.preview', { item });
  assert.ok(preview.chat.includes('| Spire.PDF | 通過 |'));
  assert.ok(preview.chat.includes('![截圖]('));
  assert.match(preview.chat, /尚未附加圖片檔/);
  const draft = await w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'existing-chat', sessionId: S1 } });
  assert.equal(draft.draft, preview.chat);
  assert.equal(draft.submitted, false);
  const changed = { ...item, description: item.description.replace('通過', '待審') };
  const updated = await w.call('chat.preview', { item: changed });
  assert.ok(updated.chat.includes('| Spire.PDF | 待審 |'));
  assert.ok(!updated.chat.includes('| Spire.PDF | 通過 |'));
});

test('聊天預設保留草稿：新安裝與舊設定都不啟動聊天或送出訊息', async () => {
  for (const settings of [undefined, { defaultSendMode: 'mcp' }, { autoSubmit: 'true' }]) {
    resetCli();
    const w = await boot({ storage: settings ? { [DISPATCH_KEY]: { settings } } : {} });
    assert.equal((await w.call('chat.settings.get')).autoSubmit, false);
    assert.equal((await w.call('chat.capabilities')).autoSubmit, false);
    const item = itemOf(w);
    for (const target of [
      { kind: 'new-chat', agent: 'claude', workspaceId: 'op-a::C:/src/a' },
      { kind: 'existing-chat', sessionId: S1 }
    ]) {
      const input = { requestId: req(), item, target, autoSubmit: true, task: 'analysis', sendMode: 'full' };
      const preview = await w.call('chat.preview', input);
      const r = await w.call('chat.dispatch', input);
      assert.equal(r.submitted, false, '派送參數不能繞過已儲存的設定');
      assert.equal(r.draft, preview.chat);
      assert.equal(readState().launched, undefined);
      assert.equal(readState().sent, undefined);
      assert.equal(w.host.sent.length, 0);
    }
  }
});

test('準備草稿不列入防重複：連續準備草稿都會產生新內容；開啟自動送出後第一次送出不被擋', async () => {
  resetCli();
  const w = await boot();
  const item = itemOf(w);
  const target = { kind: 'new-chat', agent: 'claude', workspaceId: 'op-a::C:/src/a' };
  const a = await w.call('chat.dispatch', { requestId: req(), item, target, task: 'analysis' });
  const b = await w.call('chat.dispatch', { requestId: req(), item, target, task: 'feature' });
  assert.equal(typeof a.draft, 'string');
  assert.equal(typeof b.draft, 'string');
  assert.notEqual(a.draft, b.draft, '第二次草稿依新任務重新產生');
  await w.call('chat.settings.set', { autoSubmit: true });
  const sent = await w.call('chat.dispatch', { requestId: req(), item, target });
  assert.equal(sent.submitted, true);
  await assert.rejects(w.call('chat.dispatch', { requestId: req(), item, target }), (e) => e.code === 'duplicate', '實際送出後仍防重複');
  assert.equal(readState().launched, 1);
});

test('自動送出需明確啟用，保存後生效；關閉後回到草稿，其他設定更新不重設此選項', async () => {
  const w = await boot();
  for (const value of ['true', 1, null, {}]) {
    await assert.rejects(w.call('chat.settings.set', { autoSubmit: value }), (e) => e.code === 'invalid_params');
  }
  await w.call('chat.settings.set', { autoSubmit: true });
  await w.call('chat.settings.set', { defaultSendMode: 'mcp' });
  assert.equal(w.store.get(DISPATCH_KEY).settings.autoSubmit, true);
  assert.equal((await w.call('chat.capabilities')).autoSubmit, true);
  const item = itemOf(w);
  const sent = await w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'existing-chat', sessionId: S1 } });
  assert.equal(sent.submitted, true);
  assert.equal(readState().sent.length, 1);
  await w.call('chat.settings.set', { autoSubmit: false });
  const draft = await w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'existing-chat', sessionId: S2 } });
  assert.equal(draft.submitted, false);
  assert.equal(readState().sent.length, 1);
  assert.equal((await w.call('chat.settings.get')).autoSubmit, false);
});

// ---------------------------------------------------------------- CLI 模組
test('CLI：工作區選擇器、專案 ID、版本比較、模擬 CLI 只接受 .mjs', () => {
  assert.equal(worktreeSelector('op-a::C:/src/a'), 'id:op-a::C:/src/a');
  assert.equal(worktreeSelector('identity:abc'), 'identity:abc');
  assert.equal(worktreeSelector('folder:f1'), 'folder:f1');
  assert.equal(worktreeSelector(''), '');
  assert.equal(projectIdOfWorktree('6efadfbd-89d8::E:/x/y'), '6efadfbd-89d8');
  assert.equal(projectIdOfWorktree('folder:abc'), '');
  assert.equal(versionBelow('1.4.305', '1.4.308'), true);
  assert.equal(versionBelow('1.5.0', '1.4.308'), false);
  const exists = () => true;
  assert.equal(resolveCli({ TFS_WORK_ITEMS_FAKE_ORCA_CLI: 'C:/x/evil.exe', LOCALAPPDATA: '' }, () => false, 'C:/node/node.exe'), null, '模擬 CLI 不接受 .exe');
  assert.deepEqual(resolveCli({ TFS_WORK_ITEMS_FAKE_ORCA_CLI: 'C:/x/fake.mjs' }, exists, 'C:/node/node.exe'), { file: 'C:/node/node.exe', prefix: ['C:/x/fake.mjs'], fake: true });
  assert.equal(resolveCli({ ORCA_CLI_COMMAND: 'C:/o/orca.cmd' }, (p) => p.endsWith('.cmd'), 'C:/node/node.exe'), null, '只執行 .exe（不經過 shell）');
});

test('CLI：Orca 錯誤帶代碼丟出；非 JSON、逾時、找不到 CLI 都有固定代碼；參數不經過 shell', async () => {
  const calls = [];
  const mk = (r) => createOrcaCli({ env: { TFS_WORK_ITEMS_FAKE_ORCA_CLI: FAKE_CLI }, exec: async (file, args) => { calls.push(args); return r; } });
  await assert.rejects(mk({ code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'agent_not_found', message: 'nope' } }), stderr: '' }).send(S1, 'hi'), (e) => e instanceof CliError && e.code === 'agent_not_found');
  await assert.rejects(mk({ code: 0, stdout: 'garbage', stderr: '' }).list(), (e) => e.code === 'invalid_json');
  await assert.rejects(mk({ code: 'timeout', stdout: '', stderr: '' }).launchChat({ agent: 'claude', selector: 'id:x', prompt: 'p' }), (e) => e.code === 'timeout');
  await assert.rejects(mk({ code: 0, stdout: '{}', stderr: '' }).launchChat({ agent: 'bad agent;rm', selector: 'id:x' }), (e) => e.code === 'invalid_params');
  await assert.rejects(mk({ code: 0, stdout: '{}', stderr: '' }).send('not-a-uuid', 'x'), (e) => e.code === 'invalid_params');
  const ok = mk({ code: 0, stdout: JSON.stringify({ ok: true, result: { outcome: { kind: 'structured', sessionId: S1.toUpperCase(), handle: 'h' }, worktreeId: 'w' } }), stderr: '' });
  const r = await ok.launchChat({ agent: 'claude', selector: 'id:op-a::C:/src/a', prompt: '第一行\n第二行 "引號" & | <>' });
  assert.equal(r.sessionId, S1);
  assert.deepEqual(calls.at(-1).slice(1), ['agent', 'launch', '--agent', 'claude', '--worktree', 'id:op-a::C:/src/a', '--surface', 'chat', '--prompt', '第一行\n第二行 "引號" & | <>', '--focus', '--json']);
  const none = createOrcaCli({ env: { LOCALAPPDATA: path.join(tmp, 'none') }, execPath: path.join(tmp, 'node.exe') });
  await assert.rejects(none.list(), (e) => e.code === 'no_cli');
});

// ---------------------------------------------------------------- 能力偵測
test('能力：有 CLI 時提供新聊天、Claude／Codex CLI 與既有聊天；Agent 清單來自 Orca', async () => {
  const w = await boot();
  const caps = await w.call('chat.capabilities', { force: true });
  assert.equal(caps.cli.found, true);
  assert.equal(caps.cli.version, '1.4.308');
  assert.deepEqual(caps.options.map((o) => [o.kind, o.agent || '', o.available]), [['new-chat', '', true], ['new-cli', 'claude', true], ['new-cli', 'codex', true], ['existing', '', true]]);
  assert.equal(caps.defaultAgent, 'codex', 'Orca 的預設 Agent');
  assert.deepEqual(caps.agents.map((a) => a.id), ['claude', 'codex']);
});

test('能力：舊版 Orca（agent launch 沒有 --surface）不提供新聊天；沒有 Codex 時 Codex CLI 不可用並說明原因', async () => {
  resetCli({ noChatSurface: true, installed: [{ id: 'claude', name: 'Claude', default: true }] });
  const w = await boot();
  const caps = await w.call('chat.capabilities', { force: true });
  const by = Object.fromEntries(caps.options.map((o) => [`${o.kind}${o.agent ? `:${o.agent}` : ''}`, o]));
  assert.equal(by['new-chat'].available, false);
  assert.match(by['new-chat'].reason, /--surface chat/);
  assert.equal(by['new-cli:claude'].available, true);
  assert.equal(by['new-cli:codex'].available, false);
  assert.match(by['new-cli:codex'].reason, /Codex/);
});

test('能力：找不到 Orca CLI 時只提供 CLI（Host API）與既有終端機 Agent，不顯示無效的聊天選項', async () => {
  process.env.TFS_WORK_ITEMS_FAKE_ORCA_CLI = path.join(tmp, 'missing.mjs');
  try {
    const w = await boot();
    const caps = await w.call('chat.capabilities', { force: true });
    assert.equal(caps.cli.found, false);
    const by = Object.fromEntries(caps.options.map((o) => [`${o.kind}${o.agent ? `:${o.agent}` : ''}`, o]));
    assert.equal(by['new-chat'].available, false);
    assert.match(by['new-chat'].reason, /找不到 Orca CLI/);
    assert.equal(by['new-cli:claude'].available, true, 'CLI 清單讀不到時不擋（沿用 v1.7，由 Orca 回報）');
    assert.equal(by.existing.available, true);
    assert.equal(by.existing.chats, false);
    const list = await w.call('chat.listExisting', { force: true });
    assert.ok(list.chats.every((c) => c.kind === 'terminal'), '只列出終端機 Agent');
  } finally {
    process.env.TFS_WORK_ITEMS_FAKE_ORCA_CLI = FAKE_CLI;
  }
});

// ---------------------------------------------------------------- 專案對應
test('專案對應：未設定時要求手動選擇；既有 Orca 專案關聯可反查；派送對應優先；Orca 專案移除後標示失效', async () => {
  let w = await boot();
  let t = await w.call('chat.resolveTarget', { item: itemOf(w) });
  assert.equal(t.state, 'none');
  assert.equal(t.mapping, null);
  assert.equal(t.suggestedWorkspaceId, '', '沒有對應時不自動選工作區（不會誤送到目前的工作區）');
  assert.equal(t.focusedWorkspaceId, 'op-b::C:/src/b');

  const server = await startMockTfs({ items: makeItems({ perProject: { ProjA: 1 } }) });
  closers.push(server.close);
  w = await boot({ storage: {} });
  const links = linkStorage(w.settings.tfsUrl, { 'local|op-a': { source: 'manual', tfsProjects: ['ProjA'] } });
  for (const [k, v] of Object.entries(links)) w.store.set(k, v);
  t = await w.call('chat.resolveTarget', { item: itemOf(w) });
  assert.equal(t.state, 'mapped');
  assert.equal(t.mapping.source, 'link');
  assert.equal(t.mapping.projectId, 'op-a');
  assert.equal(t.suggestedWorkspaceId, 'identity:a-feature', '專案內最近使用的工作區');

  await w.call('chat.mapping.set', { tfsProject: 'ProjA', projectId: 'op-b', hostId: 'local' });
  t = await w.call('chat.resolveTarget', { item: itemOf(w) });
  assert.equal(t.mapping.source, 'dispatch');
  assert.equal(t.mapping.projectId, 'op-b');
  assert.equal(t.suggestedWorkspaceId, 'op-b::C:/src/b', '目前聚焦的工作區屬於該專案時優先');

  const list = await w.call('chat.mapping.list');
  assert.deepEqual(list.rows.map((r) => [r.tfsProject, r.projectName, r.valid]), [['ProjA', 'repo-b', true]]);
  await w.call('chat.mapping.clear', { tfsProject: 'proja' });
  t = await w.call('chat.resolveTarget', { item: itemOf(w) });
  assert.equal(t.mapping.source, 'link', '清除後回到既有關聯');

  // 對應到已移除的 Orca 專案
  const coll = collKeyOf(w.settings.tfsUrl);
  w.store.set(DISPATCH_KEY, { maps: { [coll]: { proja: { tfsProject: 'ProjA', projectId: 'op-gone', hostId: 'local', name: '舊專案', at: 1 } } } });
  t = await w.call('chat.resolveTarget', { item: itemOf(w) });
  assert.equal(t.state, 'invalid');
  assert.equal(t.saved.name, '舊專案');
});

test('專案對應：多個 Orca 專案關聯到同一個 TFS 專案時不自動選擇', async () => {
  const w = await boot();
  w.store.set('orcaProjectLinks.v1', linkStorage(w.settings.tfsUrl, { 'local|op-a': { source: 'manual', tfsProjects: ['ProjA'] }, 'local|op-b': { source: 'manual', tfsProjects: ['ProjA'] } })['orcaProjectLinks.v1']);
  const t = await w.call('chat.resolveTarget', { item: itemOf(w) });
  assert.equal(t.state, 'ambiguous');
  assert.equal(t.candidates.length, 2);
  assert.equal(t.suggestedWorkspaceId, '');
});

// ---------------------------------------------------------------- 派送
test('開新的聊天：以 --surface chat 在指定工作區建立、內容多行並由 Orca 送出、聊天以工項命名、記住派送方式與對應', async () => {
  const w = await boot();
  await w.call('chat.settings.set', { autoSubmit: true });
  const item = itemOf(w);
  const r = await w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'new-chat', agent: 'claude', workspaceId: 'identity:a-feature' }, remember: true });
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'new-chat');
  assert.equal(r.surface, 'chat');
  assert.equal(r.submitted, true);
  assert.equal(r.projectName, 'repo-a');
  const st = readState();
  assert.equal(st.launched, 1);
  const p = st.prompts[0];
  assert.deepEqual([p.agent, p.worktreeId, p.surface, p.focus], ['claude', 'identity:a-feature', 'chat', true]);
  assert.match(p.prompt, new RegExp(`#${item.id}`));
  assert.ok(p.prompt.includes('\n'), '聊天內容保留換行');
  assert.match(p.prompt, /等我確認後再開始動手/);
  assert.match(p.prompt, /- 連結：http/);
  const created = st.agents.find((a) => a.orcaSessionId === p.sessionId);
  assert.equal(created.title, `#${item.id} ${item.title}`.slice(0, 60), '新聊天以工項命名');
  const saved = w.store.get(DISPATCH_KEY);
  assert.deepEqual(saved.prefs, { kind: 'new-chat', chatAgent: 'claude', task: 'chat', sendMode: 'full' }, '預設任務為一般聊天、預設完整內容');
  assert.equal(Object.values(saved.maps)[0].proja.projectId, 'op-a');
  const caps = await w.call('chat.capabilities');
  assert.deepEqual(caps.prefs, { kind: 'new-chat', chatAgent: 'claude', task: 'chat', sendMode: 'full' }, '下次開啟時帶回上次的派送方式');
});

test('開新的聊天：Orca 回報 journaled（實測的正常值）不顯示警告；回報失敗時提示到聊天確認；Orca 改開終端機時說明', async () => {
  const w = await boot();
  await w.call('chat.settings.set', { autoSubmit: true });
  const item = itemOf(w);
  const ok = await w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'new-chat', agent: 'claude', workspaceId: 'op-a::C:/src/a' } });
  assert.equal(ok.warning, '');
  resetCli({ promptOutcome: 'delivery-failed' });
  const bad = await w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'new-chat', agent: 'codex', workspaceId: 'op-a::C:/src/a' } });
  assert.match(bad.warning, /可能沒有送達/);
  resetCli({ launchKind: 'terminal' });
  const term = await w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'new-chat', agent: 'claude', workspaceId: 'op-b::C:/src/b' } });
  assert.equal(term.surface, 'terminal');
  assert.match(term.note, /改以終端機開啟/);
});

test('開新的 Claude／Codex CLI：沿用 Host API agent.launch，只放進輸入框（不按 Enter），內容為單行', async () => {
  const w = await boot();
  const item = itemOf(w);
  const r = await w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'new-cli', agent: 'codex', workspaceId: 'op-b::C:/src/b' } });
  assert.equal(r.mode, 'new-cli');
  assert.equal(r.submitted, false);
  assert.deepEqual(w.host.launched.map((l) => [l.workspaceId, l.agent]), [['op-b::C:/src/b', 'codex']]);
  const sent = w.host.sent.at(-1);
  assert.equal(sent.terminalId, r.terminalId);
  assert.equal(sent.enter, false);
  assert.ok(!sent.text.includes('\n'), '終端機內容不含換行');
  assert.match(sent.text, new RegExp(`#${item.id}`));
  assert.equal(readState().launched || 0, 0, '沒有經過 Orca CLI');
  assert.deepEqual(w.store.get(DISPATCH_KEY).prefs, { kind: 'new-cli', cliAgent: 'codex', task: 'chat', sendMode: 'full' });
});

test('既有聊天：清單含名稱、類型、所屬專案（含終端機 Agent）；傳送使用 agent send；已關閉的聊天不送出', async () => {
  const w = await boot();
  await w.call('chat.settings.set', { autoSubmit: true });
  const list = await w.call('chat.listExisting', { force: true });
  const chat1 = list.chats.find((c) => c.sessionId === S1);
  assert.deepEqual([chat1.title, chat1.typeLabel, chat1.projectName, chat1.workspace], ['登入問題討論', 'Claude 聊天', 'repo-a', 'a-main']);
  const chat2 = list.chats.find((c) => c.sessionId === S2);
  assert.deepEqual([chat2.typeLabel, chat2.projectName], ['Codex 聊天', 'repo-b']);
  assert.ok(!list.chats.some((c) => c.sessionId === '33333333-3333-4333-8333-333333333333'), 'CLI 的終端機 Agent 不列為聊天（不能用 agent send）');
  const term = list.chats.find((c) => c.kind === 'terminal');
  assert.deepEqual([term.terminalId, term.typeLabel, term.projectName], ['term-a1', 'Claude CLI', 'repo-a']);

  const item = itemOf(w, 'ProjB');
  const r = await w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'existing-chat', sessionId: S2 } });
  assert.equal(r.mode, 'existing-chat');
  assert.equal(r.chatTitle, '報表重構');
  assert.equal(r.queued, true, '聊天忙碌時排在目前回合之後');
  const sent = readState().sent.at(-1);
  assert.equal(sent.sessionId, S2);
  assert.match(sent.text, new RegExp(`#${item.id}`));

  await assert.rejects(w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'existing-chat', sessionId: '44444444-4444-4444-8444-444444444444' } }), (e) => e.code === 'chat_gone');

  const t = await w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'existing-terminal', terminalId: 'term-a1' } });
  assert.equal(t.mode, 'existing-terminal');
  assert.equal(w.host.sent.at(-1).enter, false);
});

test('專案保護：目標屬於其他 Orca 專案時拒絕且不建立；勾選允許後才送出；面板的預期專案與 Worker 不同時拒絕', async () => {
  const w = await boot();
  await w.call('chat.settings.set', { autoSubmit: true });
  await w.call('chat.mapping.set', { tfsProject: 'ProjA', projectId: 'op-a', hostId: 'local' });
  const item = itemOf(w);
  await assert.rejects(
    w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'new-chat', agent: 'claude', workspaceId: 'op-b::C:/src/b' }, expectedProjectId: 'op-a', expectedHostId: 'local' }),
    (e) => e.code === 'cross_project' && /repo-b/.test(e.message) && /repo-a/.test(e.message)
  );
  await assert.rejects(w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'existing-chat', sessionId: S2 }, expectedProjectId: 'op-a' }), (e) => e.code === 'cross_project');
  assert.equal(readState().launched || 0, 0);
  assert.equal(readState().sent, undefined);
  // 工項切換的競態：面板仍以舊工項的預期專案送出 → Worker 以這筆工項的對應為準
  await assert.rejects(
    w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'new-chat', agent: 'claude', workspaceId: 'op-b::C:/src/b' }, expectedProjectId: 'op-b' }),
    (e) => e.code === 'mapping_changed'
  );
  const ok = await w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'existing-chat', sessionId: S2 }, expectedProjectId: 'op-a', allowCrossProject: true });
  assert.equal(ok.crossProject, true);
  assert.equal(readState().sent.length, 1);
  // 不同 TFS 專案的工項（沒有對應）：以使用者選的工作區為準
  const other = await w.call('chat.dispatch', { requestId: req(), item: itemOf(w, 'ProjB'), target: { kind: 'new-cli', agent: 'claude', workspaceId: 'op-b::C:/src/b' } });
  assert.equal(other.mode, 'new-cli');
});

test('防重複：同一請求只執行一次；同一工項送往同一對象進行中時拒絕；剛完成的幾秒內不重送', async () => {
  resetCli({ delayMs: 400 });
  const w = await boot();
  await w.call('chat.settings.set', { autoSubmit: true });
  const item = itemOf(w);
  const target = { kind: 'new-chat', agent: 'claude', workspaceId: 'op-a::C:/src/a' };
  const id = req();
  const a = w.call('chat.dispatch', { requestId: id, item, target });
  const b = w.call('chat.dispatch', { requestId: id, item, target });
  const c = w.call('chat.dispatch', { requestId: req(), item, target });
  const [ra, rb, rc] = await Promise.allSettled([a, b, c]);
  assert.equal(ra.status, 'fulfilled');
  assert.equal(rb.status, 'fulfilled');
  assert.equal(rb.value, ra.value, '同一請求回傳同一結果');
  assert.equal(rc.status, 'rejected');
  assert.equal(rc.reason.code, 'busy');
  await assert.rejects(w.call('chat.dispatch', { requestId: req(), item, target }), (e) => e.code === 'duplicate');
  assert.equal(readState().launched, 1, '只建立一個聊天');
  // 不同對象不受影響
  const other = await w.call('chat.dispatch', { requestId: req(), item, target: { ...target, agent: 'codex' } });
  assert.equal(other.ok, true);
});

test('失敗處理：Orca 拒絕時帶回原因且不記住派送方式；工作區已移除時不送出', async () => {
  resetCli({ fail: { launch: 'agent_launch_failed' } });
  const w = await boot();
  await w.call('chat.settings.set', { autoSubmit: true });
  const item = itemOf(w);
  await assert.rejects(w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'new-chat', agent: 'claude', workspaceId: 'op-a::C:/src/a' } }), (e) => e.code === 'agent_launch_failed');
  assert.deepEqual(w.store.get(DISPATCH_KEY).prefs, {});
  await assert.rejects(w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'new-chat', agent: 'claude', workspaceId: 'op-gone::x' } }), (e) => e.code === 'workspace_gone');
  await assert.rejects(w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'new-cli', agent: 'gemini', workspaceId: 'op-a::C:/src/a' } }), (e) => e.code === 'invalid_params');
  await assert.rejects(w.call('chat.dispatch', { item, target: { kind: 'new-cli', agent: 'claude', workspaceId: 'op-a::C:/src/a' } }), (e) => e.code === 'invalid_params', '缺少請求編號');
});

test('逾時：建立聊天的回覆遺失時回報「結果不明」，不自動重試', async () => {
  let launches = 0;
  const cli = {
    capabilities: async () => ({ cli: true, features: { launchChat: true, list: true, send: true, installed: true } }),
    installed: async () => [{ id: 'claude', name: 'Claude', default: true }],
    list: async () => ({ agents: [] }),
    launchChat: async () => { launches++; throw new CliError('Orca CLI 逾時：agent launch', 'timeout'); },
    rename: async () => true
  };
  const orca = {
    host: { has: () => true, call: async (m) => (m === 'project.list' ? { projects: PROJECTS } : m === 'workspace.list' ? { workspaces: WORKSPACES } : {}) },
    storage: { get: async () => ({ settings: { autoSubmit: true } }), set: async () => {} }
  };
  const d = createChatDispatch(orca, { cli, getTfsUrl: async () => 'https://tfs.example.com/tfs/DefaultCollection', loadBrief: async () => ({ cleanDesc: '', projPart: '', ancestorText: '' }), launchCli: async () => ({}), sendTerminal: async () => {}, findWorkspaceOfTerminal: async () => null });
  await assert.rejects(d.dispatch({ requestId: req(), item: { id: 1, projectName: 'P' }, target: { kind: 'new-chat', agent: 'claude', workspaceId: 'op-a::C:/src/a' } }), (e) => e.code === 'unknown_outcome' && /未自動重試/.test(e.message));
  assert.equal(launches, 1);
});

test('相容性：v1.7 的 tfs.launchAgent 與 tfs.listCurrentAgents 仍可使用', async () => {
  const w = await boot({ focused: 'op-a::C:/src/a' });
  const cur = await w.call('tfs.listCurrentAgents');
  assert.deepEqual(cur.agents.map((a) => a.terminalId), ['term-a1']);
  const item = itemOf(w);
  const r = await w.call('tfs.launchAgent', { ...item, terminalId: 'term-a1' });
  assert.equal(r.mode, 'existing');
  const sent = w.host.sent.at(-1);
  assert.equal(sent.enter, false);
  assert.match(sent.text, new RegExp(`^Azure DevOps ${item.type} #${item.id}；`), 'v1.7 的單行格式不變');
});

test('儲存格式：未知欄位與不合法的值會被忽略', () => {
  const s = sanitizeStore({ prefs: { kind: 'hack', chatAgent: 'Bad Agent', cliAgent: 'gemini', existingScope: 'all' }, maps: { c: { x: { tfsProject: 'X', projectId: '', hostId: 1 }, y: { tfsProject: 'Y', projectId: 'p', hostId: 'local', name: 'n', at: 5 } } } });
  assert.deepEqual(s.prefs, { existingScope: 'all' });
  assert.deepEqual(Object.keys(s.maps.c), ['y']);
  assert.deepEqual(sanitizeStore('x'), { prefs: {}, maps: {}, settings: { templates: {}, defaultSendMode: 'full', autoSubmit: false } });
});

// ---------------------------------------------------------------- v1.8.0-alpha.2：任務類型、Prompt 範本、傳送模式
test('Prompt 設定：六種任務與預設範本；修改、還原預設；變更預設傳送模式時派送區記住的模式一併更新；不合法的輸入被拒絕', async () => {
  const w = await boot();
  let st = await w.call('chat.settings.get');
  assert.deepEqual(st.tasks.map((t) => [t.id, t.isDefault]), [['chat', true], ['feature', true], ['bugfix', true], ['analysis', true], ['review', true], ['testplan', true]]);
  assert.equal(st.defaultSendMode, 'full');
  assert.deepEqual(st.variables.map((v) => v.key), ['id', 'title', 'project', 'projectAlias', 'url', 'description', 'type']);
  const caps = await w.call('chat.capabilities');
  assert.equal(caps.tasks.length, 6, '派送區從能力資訊取得任務與範本');
  assert.equal(caps.defaultTask, 'chat');

  st = await w.call('chat.settings.set', { templates: { feature: '開發 {id}：{title}（{projectAlias}）' }, defaultSendMode: 'mcp' });
  assert.equal(st.tasks.find((t) => t.id === 'feature').template, '開發 {id}：{title}（{projectAlias}）');
  assert.equal(st.tasks.find((t) => t.id === 'feature').isDefault, false);
  assert.equal(st.defaultSendMode, 'mcp');
  assert.equal(st.prefs.sendMode, 'mcp', '預設模式變更時立即生效');
  // 還原預設：送空白或與預設相同的內容
  st = await w.call('chat.settings.set', { templates: { feature: '' } });
  assert.equal(st.tasks.find((t) => t.id === 'feature').isDefault, true);
  assert.deepEqual(w.store.get(DISPATCH_KEY).settings.templates, {}, '還原後不保存預設內容');
  await assert.rejects(w.call('chat.settings.set', { templates: { hack: 'x' } }), (e) => e.code === 'invalid_params');
  await assert.rejects(w.call('chat.settings.set', { defaultSendMode: 'everything' }), (e) => e.code === 'invalid_params');
  await assert.rejects(w.call('chat.settings.set', { templates: { chat: 'x'.repeat(2001) } }), (e) => e.code === 'invalid_params');
});

test('預覽：與實際送出內容相同；臨時修改只用於這次、不改範本；變數替換；空白 Prompt 不送出', async () => {
  const w = await boot();
  await w.call('chat.settings.set', { autoSubmit: true });
  const item = { ...itemOf(w), projectLabel: '甲專案' };
  const p = await w.call('chat.preview', { item, task: 'feature', sendMode: 'full' });
  assert.equal(p.task, 'feature');
  assert.equal(p.edited, false);
  assert.ok(p.chat.startsWith(`讀取工項 ${item.id} 並處理開發`));
  const r = await w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'new-chat', agent: 'claude', workspaceId: 'op-a::C:/src/a' }, task: 'feature', sendMode: 'full' });
  assert.equal(readState().prompts[0].prompt, p.chat, '預覽＝實際送出');
  assert.equal(r.task, 'feature');

  const tmp1 = '臨時：{id} {title} {project} {projectAlias} {type} {url} {nope}';
  const p2 = await w.call('chat.preview', { item, task: 'feature', sendMode: 'mcp', promptTemplate: tmp1 });
  assert.equal(p2.edited, true);
  assert.equal(p2.prompt, `臨時：${item.id} ${item.title} ProjA 甲專案 ${item.type} ${item.webUrl} {nope}`);
  assert.deepEqual(p2.unknown, ['nope']);
  const r2 = await w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'existing-chat', sessionId: S1 }, task: 'feature', sendMode: 'mcp', promptTemplate: tmp1 });
  assert.equal(r2.edited, true);
  assert.equal(readState().sent.at(-1).text, p2.chat);
  assert.equal((await w.call('chat.settings.get')).tasks.find((t) => t.id === 'feature').isDefault, true, '臨時修改不影響範本');

  const launched = readState().launched;
  await assert.rejects(w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'new-chat', agent: 'codex', workspaceId: 'op-a::C:/src/a' }, task: 'chat', promptTemplate: '   ' }), (e) => e.code === 'invalid_params');
  assert.equal(readState().launched, launched, 'Prompt 空白時不建立聊天');
  await assert.rejects(w.call('chat.preview', { item: { id: 0 } }), (e) => e.code === 'invalid_params');
});

test('四種派送 × 兩種傳送模式：一般聊天、Claude CLI、Codex CLI、既有聊天、既有終端機；任務與模式記住', async () => {
  const w = await boot();
  await w.call('chat.settings.set', { autoSubmit: true });
  const item = itemOf(w);
  await w.call('chat.settings.set', { templates: { review: '審查 {id}「{title}」' } });
  // 新聊天＋完整內容（多行、附加詳細資訊）
  await w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'new-chat', agent: 'claude', workspaceId: 'op-a::C:/src/a' }, task: 'review', sendMode: 'full' });
  const chatFull = readState().prompts.at(-1).prompt;
  assert.ok(chatFull.startsWith(`審查 ${item.id}「${item.title}」\n`));
  assert.match(chatFull, /- 連結：http/);
  // Claude CLI＋MCP 精簡（單行、不附加詳細資訊）
  await w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'new-cli', agent: 'claude', workspaceId: 'op-a::C:/src/a' }, task: 'bugfix', sendMode: 'mcp' });
  let sent = w.host.sent.at(-1);
  assert.ok(!sent.text.includes('\n'));
  assert.equal(sent.enter, false);
  assert.match(sent.text, new RegExp(`^讀取工項 ${item.id} 並修正這個 Bug`));
  assert.match(sent.text, /TFS MCP/);
  assert.ok(!/狀態：|說明：/.test(sent.text));
  // Codex CLI＋完整內容
  await w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'new-cli', agent: 'codex', workspaceId: 'op-b::C:/src/b' }, task: 'testplan', sendMode: 'full' });
  sent = w.host.sent.at(-1);
  assert.ok(!sent.text.includes('\n'));
  assert.match(sent.text, new RegExp(`^讀取工項 ${item.id} 並規劃測試.*；Azure DevOps ${item.type} #${item.id}`));
  // 既有聊天＋MCP；既有終端機＋完整內容
  await w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'existing-chat', sessionId: S1 }, task: 'analysis', sendMode: 'mcp' });
  assert.match(readState().sent.at(-1).text, new RegExp(`^讀取工項 ${item.id} 並進行需求分析`));
  await w.call('chat.dispatch', { requestId: req(), item, target: { kind: 'existing-terminal', terminalId: 'term-a1' }, sendMode: 'full' });
  sent = w.host.sent.at(-1);
  assert.equal(sent.terminalId, 'term-a1');
  assert.match(sent.text, new RegExp(`^請先閱讀並理解工項 #${item.id}`), '沒有指定任務時使用一般聊天');
  const prefs = w.store.get(DISPATCH_KEY).prefs;
  assert.deepEqual([prefs.task, prefs.sendMode], ['chat', 'full'], '記住上次的任務與傳送模式');
  await w.call('chat.prefs.set', { task: 'review', sendMode: 'mcp' });
  const caps = await w.call('chat.capabilities');
  assert.deepEqual([caps.prefs.task, caps.prefs.sendMode], ['review', 'mcp']);
  await w.call('chat.prefs.set', { task: 'hack', sendMode: 'x' });
  assert.deepEqual([w.store.get(DISPATCH_KEY).prefs.task, w.store.get(DISPATCH_KEY).prefs.sendMode], [undefined, undefined], '不合法的值不保存');
});

test('MCP 精簡模式不向 TFS 讀取描述與上層路徑；完整內容模式會讀取；未儲存傳送模式時依設定的預設模式', async () => {
  const w = await boot();
  const item = itemOf(w);
  const before = w.tfs.log.length;
  await w.call('chat.preview', { item, task: 'feature', sendMode: 'mcp' });
  assert.equal(w.tfs.log.slice(before).filter((l) => /workitems/.test(l.path)).length, 0, 'MCP 精簡：不呼叫 TFS');
  await w.call('chat.preview', { item, task: 'feature', sendMode: 'full' });
  assert.ok(w.tfs.log.slice(before).some((l) => /workitems/.test(l.path)), '完整內容：讀取描述');
  await w.call('chat.settings.set', { defaultSendMode: 'mcp' });
  const p = await w.call('chat.preview', { item, task: 'chat' });
  assert.equal(p.sendMode, 'mcp');
});

// v1.8.0 修正：實機（Orca 1.4.309）只把固定幾種錯誤碼傳給面板，其他變成 action_failed、data 丟掉。
// 派送失敗的原因改以結果回傳，面板才能依原因處理（重新整理聊天清單、重新解析對應、顯示跨專案勾選）。
test('派送失敗的原因能通過 Orca 橋接：Orca 不認得的錯誤碼以結果回傳，Orca 認得的照常拋出', async () => {
  const fail = dispatchFailure(Object.assign(new Error('找不到這個聊天'), { code: 'chat_gone', data: { a: 1 } }));
  assert.deepEqual(fail, { ok: false, dispatchError: { code: 'chat_gone', message: '找不到這個聊天', data: { a: 1 } } });
  for (const code of ['timeout', 'invalid_params', 'action_failed']) {
    assert.throws(() => dispatchFailure(Object.assign(new Error('x'), { code })), (e) => e.code === code, `${code} 照常拋出`);
  }
  assert.throws(() => dispatchFailure(new Error('沒有錯誤碼')), /沒有錯誤碼/);
  for (const code of ['chat_gone', 'terminal_gone', 'workspace_gone', 'mapping_changed', 'cross_project', 'busy', 'duplicate', 'unknown_outcome', 'not_accepted', 'no_cli']) {
    assert.ok(!ORCA_BRIDGE_CODES.has(code), `${code} 不在 Orca 的允許清單（會被改成 action_failed）`);
  }

  // Worker 的 handler 直接回傳失敗結果（不經過測試的橋接模擬），錯誤碼保留
  const w = await boot();
  const item = itemOf(w);
  const r = await w.raw('chat.dispatch', { requestId: req(), item, target: { kind: 'existing-chat', sessionId: '44444444-4444-4444-8444-444444444444' } });
  assert.equal(r.ok, false);
  assert.equal(r.dispatchError.code, 'chat_gone');
  assert.match(r.dispatchError.message, /找不到這個聊天/);
  // 參數錯誤是 Orca 認得的錯誤碼：照常拋出
  await assert.rejects(w.raw('chat.dispatch', { item, target: { kind: 'new-cli', agent: 'claude', workspaceId: 'op-a::C:/src/a' } }), (e) => e.code === 'invalid_params');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import activate from '../worker/index.mjs';
import { readBotFolders, showChat } from '../worker/orca-chat.mjs';
import { resolveCli } from '../worker/orca-cli.mjs';
import { PALETTE, assignColors, colorOf } from '../worker/colors.mjs';
import { createHistory } from '../worker/history.mjs';
import { buildBoard, statusOf } from '../worker/model.mjs';
import { HOLD_MS, KEEP_MS, createSeats } from '../worker/seats.mjs';
import { progressOf } from '../worker/progress.mjs';

const agent = (id, over = {}) => ({ orcaSessionId: id, agentType: 'claude', state: 'done', address: `term_${id}`, stateStartedAt: 1, conversationName: id, activity: {}, ...over });
const tree = (repoId, branch, agents, over = {}) => ({ worktreeId: `${repoId}::${branch}`, repoId, repo: repoId, hostId: 'local', branch: `refs/heads/${branch}`, agents, ...over });

test('狀態對應', () => {
  assert.equal(statusOf({ state: 'blocked' }), 'wait');
  assert.equal(statusOf({ state: 'waiting' }), 'wait');
  assert.equal(statusOf({ state: 'working', activity: { unread: true } }), 'run');
  assert.equal(statusOf({ state: 'done', activity: { unread: true } }), 'unread');
  assert.equal(statusOf({ state: 'done' }), 'idle');
});

test('同專案多個 worktree 合併一列、卡片帶分支；沒有工作或封存的不顯示', () => {
  const { board } = buildBoard({ worktrees: [
    tree('a', 'main', [agent('1')]), tree('a', 'feat/x', [agent('2', { state: 'working' })]),
    tree('b', 'main', []), tree('c', 'main', [agent('3')], { isArchived: true })
  ] });
  assert.deepEqual(board.projects.map((p) => p.name), ['a']);
  assert.deepEqual(board.projects[0].jobs.map((j) => j.branch), ['feat/x', 'main']);
});

test('需要處理的工作排最前，子 Agent 不另列', () => {
  const { board } = buildBoard({ worktrees: [tree('a', 'main', [
    agent('1'), agent('2', { activity: { unread: true } }), agent('3', { state: 'waiting' }), agent('4', { parentPaneKey: 'x' })
  ])] });
  assert.deepEqual(board.projects[0].jobs.map((j) => j.id), ['3', '2', '1']);
});

test('進度文字', () => {
  assert.equal(progressOf({ toolName: 'Edit', toolInput: 'F:\\a\\board.css' }, 'run'), '正在編輯 board.css');
  assert.equal(progressOf({ toolName: 'Bash', toolInput: 'ls' }, 'run'), '正在執行指令');
  assert.equal(progressOf({ toolName: 'AskUserQuestion', toolInput: '{"questions":[{"question":"要疊加嗎？"}]}' }, 'wait'), '要疊加嗎？');
  assert.equal(progressOf({ toolName: 'Bash', toolInput: 'rm x' }, 'wait'), '等你核准：執行指令');
  assert.equal(progressOf({ lastAssistantMessage: '## **報表變快**了。還有細節\n更多' }, 'idle'), '報表變快了');
});

test('時間軸：執行、等待、完成依實際時間收尾', () => {
  const h = createHistory(null);
  const T = 1e12;
  h.record([{ id: 'a', status: 'run', since: T }], T + 5);
  h.record([{ id: 'a', status: 'wait', since: T + 100 }], T + 110);
  h.record([{ id: 'a', status: 'run', since: T + 200 }], T + 210);
  assert.equal(h.record([{ id: 'a', status: 'run', since: T + 200 }], T + 220), false);
  h.record([{ id: 'a', status: 'idle', since: T + 300 }], T + 400);
  assert.deepEqual(h.of('a'), [[T, T + 100, 'r'], [T + 100, T + 200, 'w'], [T + 200, T + 300, 'r']]);
  h.record([], T + 25 * 3600 * 1000);
  assert.deepEqual(h.of('a'), []);
});

test('時間軸：重新啟動後，還在跑的接回去，已停的不算關機時段', () => {
  const T = 1e12;
  const saved = { alive: T + 100, jobs: { live: [[T, null, 'r']], dead: [[T, null, 'r']] } };
  const h = createHistory(saved);
  h.record([{ id: 'live', status: 'run', since: T }, { id: 'dead', status: 'idle', since: T + 9000 }], T + 9000);
  assert.deepEqual(h.of('live'), [[T, null, 'r']]);
  assert.deepEqual(h.of('dead'), [[T, T + 100, 'r']]);
});

function start(worktrees, { fail = () => false, show, bots, chats = {}, saved = {}, folders = async () => new Map() } = {}) {
  const handlers = {};
  const calls = [];
  const cli = async (args) => {
    calls.push(args);
    if (fail(args)) throw new Error('is a chat session, not a terminal');
    if (args[1] === 'installed') return { agents: [{ id: 'claude', name: 'Claude' }] };
    if (args[1] === 'ps') return { worktrees };
    if (args[0] === 'bot' && args[1] === 'list') return { bots };
    if (args[1] === 'chats' && args[2] === '--bot') return { chats: chats[args[3]] ? [{ id: args[3], ...chats[args[3]] }] : [] };
    return {};
  };
  activate({ panels: { handle: (n, f) => { handlers[n] = f; }, post() {} }, events: { on() {} }, host: {}, log() {}, storage: { get: async (k) => saved[k] ?? null, set: async (k, v) => { saved[k] = v; } } }, { cli, show: show ?? (async (...a) => { calls.push(['show', ...a]); }), folders });
  return { handlers, calls, sent: () => calls.filter((c) => c[1] === 'launch') };
}

test('點工作會切到它的終端機；沒有終端機時開啟工作區', async () => {
  const { handlers, calls } = start([tree('a', 'main', [agent('t'), agent('chat', { address: null })])]);
  await handlers['job.focus']({ id: 't' });
  assert.deepEqual(calls.at(-1), ['terminal', 'switch', '--terminal', 'term_t']);
  await handlers['job.focus']({ id: 'chat' });
  assert.deepEqual(calls.at(-1), ['worktree', 'activate', '--worktree', 'id:a::main']);
  await assert.rejects(handlers['job.focus']({ id: 'gone' }), /已經關閉/);
});

const chat = (id) => agent(id, { address: `orca_session_id:${id}` });

test('點 Git 專案的聊天：先開啟工作區再選分頁，不當成終端機', async () => {
  const { handlers, calls } = start([tree('a', 'main', [chat('c')])]);
  assert.deepEqual(await handlers['job.focus']({ id: 'c' }), { ok: true, message: '' });
  assert.deepEqual(calls.slice(-2), [['worktree', 'activate', '--worktree', 'id:a::main'], ['show', 'c', 'a::main']]);
});

test('選不到聊天分頁時仍開啟工作區並提示', async () => {
  const { handlers, calls } = start([tree('a', 'main', [chat('c')])], { show: async () => { throw new Error('gone'); } });
  assert.match((await handlers['job.focus']({ id: 'c' })).message, /已開啟工作區/);
  assert.equal(calls.at(-1)[1], 'activate');
});

test('點 Bot 的聊天使用公開指令', async () => {
  const { handlers, calls } = start([tree('a', '', [chat('c')], { bot: '小幫手' })]);
  await handlers['job.focus']({ id: 'c' });
  assert.deepEqual(calls.at(-1), ['bot', 'chats', 'open', 'c', '--bot', '小幫手', '--focus']);
  assert.ok(!calls.some((c) => c[0] === 'show'));
});

test('Bot 標上分類，讀不到時不影響總覽', async () => {
  const trees = [tree('a', 'main', [agent('t')]), tree('b', '', [chat('c')], { bot: '小幫手', worktreeId: 'folder:w1' }), tree('b', '', [chat('d')], { bot: '另一個', worktreeId: 'folder:w2' })];
  const find = async (o) => Object.fromEntries((await start(trees, o).handlers['board.get']()).projects.flatMap((p) => p.jobs).map((j) => [j.id, j.folder]));
  assert.deepEqual(await find({ folders: async () => new Map([['folder:w1', '管理類']]) }), { t: undefined, c: '管理類', d: '' });
  assert.deepEqual(await find({ folders: async () => { throw new Error('gone'); } }), { t: undefined, c: '', d: '' });
});

const listed = async (o, trees) => Object.fromEntries((await start(trees, o).handlers['board.get']()).projects.flatMap((p) => p.jobs).map((j) => [j.id, j.paused]));

test('從沒對話過的 Bot 不列出，招呼語還沒看或對話過就列出', async () => {
  const bot = (id, over, w) => tree('b', '', [agent(id, { address: `orca_session_id:${id}`, prompt: 'Getting set up', ...over })], { bot: id, worktreeId: `folder:${id}`, ...w });
  const trees = [bot('new'), bot('unread', { activity: { unread: true } }), bot('busy', { state: 'working' }), bot('talked', { prompt: '查一下' }), tree('a', 'main', [agent('git', { prompt: 'Getting set up' })])];
  assert.deepEqual(Object.keys(await listed({}, trees)).sort(), ['busy', 'git', 'talked', 'unread']);
  assert.deepEqual((await start([bot('new')]).handlers['board.get']()).projects, [], '沒有工作的專案不留空卡片');
});

test('對話已清除的 Bot 不列出，有新動靜才重查，讀不到時照常列出', async () => {
  const bot = (id, over, w) => tree('b', '', [agent(id, { address: `orca_session_id:${id}`, prompt: '舊的提問', updatedAt: 1, ...over })], { bot: id, worktreeId: `folder:${id}`, ...w });
  const gone = { lastAsked: null, lastSaid: null };
  const chats = { clear: gone, stopped: { lastAsked: '查一下', lastSaid: null }, busy: gone, unread: gone, far: gone, replied: gone };
  const trees = [bot('clear'), bot('stopped'), bot('busy', { state: 'working' }), bot('unread', { activity: { unread: true } }),
    bot('far', {}, { hostId: 'ssh:x' }), bot('replied', { lastAssistantMessage: '好了' }), bot('missing')];
  const { handlers, calls } = start(trees, { chats });
  const ids = async () => (await handlers['board.get']({ force: true })).projects.flatMap((p) => p.jobs).map((j) => j.id).sort();
  const asked = () => calls.filter((c) => c[1] === 'chats').map((c) => c[3]);
  const rest = ['busy', 'far', 'missing', 'replied', 'stopped', 'unread'];
  assert.deepEqual(await ids(), rest);
  assert.deepEqual(asked(), ['clear', 'stopped', 'missing'], '只查可能已清除的');
  assert.deepEqual(await ids(), rest);
  assert.equal(asked().length, 3, '沒有新動靜不重查');

  trees[0].agents[0].state = 'working';
  assert.ok((await ids()).includes('clear'), '開始新對話就出現');
  Object.assign(trees[0].agents[0], { state: 'done', updatedAt: 2 });
  chats.clear = { lastAsked: '新的提問', lastSaid: null };
  assert.ok((await ids()).includes('clear'), '新對話結束後仍列出');
  Object.assign(trees[0].agents[0], { updatedAt: 3 });
  chats.clear = gone;
  assert.ok(!(await ids()).includes('clear'), '剛清除就收起，不等保留時間');

  assert.deepEqual(Object.keys(await listed({ chats, fail: (a) => a[1] === 'chats' }, [bot('clear')])), ['clear']);
});

test('標出已暫停的 Bot，其他主機的同名 Bot 不套用，讀不到時照常列出', async () => {
  const trees = [tree('b', '', [chat('p')], { bot: '甲', worktreeId: 'folder:1' }), tree('b', '', [chat('q')], { bot: '乙', worktreeId: 'folder:2' }), tree('b', '', [chat('r')], { bot: '甲', worktreeId: 'folder:3', hostId: 'ssh:x' })];
  const bots = [{ name: '甲', paused: true }, { name: '乙', paused: false }];
  assert.deepEqual(await listed({ bots }, trees), { p: true, q: false, r: false });
  assert.deepEqual(await listed({ fail: (a) => a[0] === 'bot' }, trees), { p: false, q: false, r: false });
});

test('記住是否顯示已暫停的 Bot', async () => {
  const saved = {};
  const { handlers } = start([], { saved });
  assert.equal((await handlers['board.get']()).showPaused, false);
  await handlers['paused.show']({ on: true });
  assert.equal((await handlers['board.get']()).showPaused, true);
  assert.equal((await start([], { saved }).handlers['board.get']()).showPaused, true);
});

test('切換失敗時顯示中文提示，不帶出 CLI 的英文', async () => {
  const { handlers } = start([tree('a', 'main', [agent('t'), chat('g')]), tree('b', '', [chat('c')], { bot: '小幫手' })],
    { fail: (a) => ['switch', 'activate', 'chats'].includes(a[1]) });
  for (const id of ['t', 'g', 'c']) {
    await assert.rejects(handlers['job.focus']({ id }), (e) => /^無法/.test(e.message) && !/session/.test(e.message));
  }
});

test('切到聊天分頁：已有分頁、分頁已關閉、拒絕、逾時與讀不到連線資訊', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'work-board-'));
  const win = process.platform === 'win32';
  const endpoint = win ? `\\\\.\\pipe\\work-board-${process.pid}` : join(dir, 's');
  const file = join(dir, 'orca-runtime.json');
  await writeFile(file, JSON.stringify({ authToken: 'k', transports: [{ kind: 'websocket', endpoint: 'x' }, { kind: win ? 'named-pipe' : 'unix', endpoint }] }));
  let tabs, answers, got;
  const server = createServer((s) => s.on('data', (d) => {
    const q = JSON.parse(d);
    got.push(q);
    const a = answers[q.method]?.(q.params);
    if (a) s.write(`${JSON.stringify({ id: 'other', ok: true })}\n${JSON.stringify({ id: q.id, ...a })}\n`);
  }));
  const reset = (over = {}) => {
    got = [];
    tabs = [{ id: 'file' }, { id: 'tab-c', sessionId: 'c' }];
    answers = { 'session.tabs.list': () => ({ ok: true, result: { tabs } }), 'session.tabs.activate': () => ({ ok: true, result: {} }), ...over };
  };
  await new Promise((r) => server.listen(endpoint, r));
  t.after(async () => { server.close(); await rm(dir, { recursive: true, force: true }); });
  const go = (o) => showChat('c', 'a::main', { file, ...o });

  reset();
  await go();
  assert.deepEqual(got.map((q) => q.method), ['session.tabs.list', 'session.tabs.activate']);
  assert.deepEqual(got[1].params, { worktree: 'id:a::main', tabId: 'tab-c', navigation: 'host' });
  assert.equal(got[1].authToken, 'k');

  reset({ 'agentSession.reveal': () => { tabs = [{ id: 'new', sessionId: 'c2' }]; return { ok: true, result: { ok: true, sessionId: 'c2' } }; } });
  tabs = [];
  await go();
  assert.equal(got.at(-1).params.tabId, 'new');

  reset({ 'agentSession.reveal': () => ({ ok: true, result: { ok: false, refusal: { message: 'gone' } } }) });
  tabs = [];
  await assert.rejects(go(), /gone/);
  reset({ 'session.tabs.activate': () => ({ ok: false, error: { message: 'unknown method' } }) });
  await assert.rejects(go(), /unknown method/);
  reset({ 'bots.list': () => ({ ok: true, result: { bots: [{ id: '1', hostId: 'local', folderWorkspaceId: 'w1' }, { id: '2', folderWorkspaceId: 'w2' }, { id: '3', folderWorkspaceId: 'w3' }],
    botSidebarFolders: { folders: [{ name: '管理類', keys: ['local/1', 'local/2'] }, { name: '別台', keys: ['other/3'] }] } } }) });
  assert.deepEqual([...await readBotFolders({ file })], [['folder:w1', '管理類'], ['folder:w2', '管理類']]);
  reset({ 'bots.list': () => ({ ok: true, result: { bots: [] } }) });
  assert.equal((await readBotFolders({ file })).size, 0);

  reset({ 'session.tabs.list': () => null });
  await assert.rejects(go({ timeout: 50 }), /沒有在時間內/);
  await assert.rejects(go({ file: join(dir, 'none') }), /連線資訊/);
});

test('開新工作只接受總覽上的專案、分支與 Agent', async () => {
  const { handlers, sent } = start([tree('a', 'main', [agent('1')])]);
  const ok = { projectId: 'local|a', worktreeId: 'a::main', agent: 'claude', text: '' };
  await handlers['job.create'](ok);
  assert.deepEqual(sent()[0], ['agent', 'launch', '--agent', 'claude', '--worktree', 'id:a::main', '--focus']);
  await assert.rejects(handlers['job.create']({ ...ok, worktreeId: 'zzz' }), /工作區/);
  await assert.rejects(handlers['job.create']({ ...ok, agent: 'rm' }), /Agent/);
});

test('專案顏色：不重複分配、固定不變、尊重 Orca 設定', () => {
  const saved = {};
  assert.equal(assignColors(saved, PALETTE.map((_, i) => `p${i}`)), true);
  assert.equal(new Set(Object.values(saved)).size, PALETTE.length);
  const before = { ...saved };
  assert.equal(assignColors(saved, ['p3', 'p1']), false);
  assert.deepEqual(saved, before);
  assert.equal(colorOf(1, '#737373'), PALETTE[1]);
  assert.equal(colorOf(1, '#22c55e'), '#22c55e');
});

test('執行中的順序固定，短暫停下不會換位置', () => {
  const seats = createSeats();
  const run = (since) => ({ state: 'working', stateStartedAt: since });
  const look = (now, ...list) => {
    const { projects } = buildBoard({ worktrees: list.map(([id, over]) => tree(id, 'main', [agent(id, over)])) }).board;
    seats.arrange(projects, now);
    return Object.fromEntries(projects.map((p) => [p.id.slice(6), p]));
  };
  let r = look(1000, ['b', run(200)], ['a', run(100)]);
  assert.ok(r.a.seat < r.b.seat, '先開始的在前');
  const [a, b] = [r.a.seat, r.b.seat];
  r = look(2000, ['c', run(1900)], ['b', run(1950)], ['a', {}]);
  assert.deepEqual([r.a.seat, r.a.held, r.b.seat], [a, true, b]);
  assert.ok(r.c.seat > b, '新的排在後面');
  r = look(2000 + HOLD_MS, ['a', {}], ['b', run(1950)]);
  assert.equal(r.a.held, false);
  r = look(2000 + KEEP_MS, ['a', run(9)], ['b', run(1950)]);
  assert.equal(r.a.seat, a, '短時間內再開始會回到原位');
  look(3000 + KEEP_MS, ['a', {}], ['b', run(1950)]);
  r = look(3001 + 2 * KEEP_MS, ['a', run(9)], ['b', run(1950)]);
  assert.ok(r.a.seat > b, '隔很久才重新入座');
});

test('同專案執行中的 Agent 不因新一輪開始而互換', () => {
  const seats = createSeats();
  const order = (x, y) => {
    const { projects } = buildBoard({ worktrees: [tree('a', 'main', [agent('x', { state: 'working', stateStartedAt: x }), agent('y', { state: 'working', stateStartedAt: y })])] }).board;
    seats.arrange(projects, 1000);
    return projects[0].jobs.map((j) => j.id);
  };
  assert.deepEqual(order(1, 2), ['x', 'y']);
  assert.deepEqual(order(50, 2), ['x', 'y']);
  assert.deepEqual(order(50, 90), ['x', 'y']);
});

test('找 Orca CLI：Windows 只接受 .exe，Linux 與 macOS 沒有副檔名', () => {
  const find = (platform, env, ...files) => resolveCli(env, (p) => files.includes(p), '/app/orca', platform);
  assert.equal(find('win32', { ORCA_CLI_COMMAND: 'C:/o/orca.exe' }, 'C:/o/orca.exe'), 'C:/o/orca.exe');
  assert.equal(find('win32', { ORCA_CLI_COMMAND: 'C:/o/orca.cmd' }, 'C:/o/orca.cmd'), null);
  const shim = '/home/u/.config/orca/linux-orca-cli-shim/orca';
  const bundled = join('/app/resources', 'bin', 'orca-ide');
  const local = join('/home/u', '.local', 'bin', 'orca-ide');
  const env = { ORCA_CLI_COMMAND: shim, ORCA_APP_RESOURCES_PATH: '/app/resources', HOME: '/home/u' };
  assert.equal(find('linux', env, shim, bundled, local), shim);
  assert.equal(find('linux', env, bundled, local), bundled);
  assert.equal(find('linux', env, local), local);
  assert.equal(find('linux', { ORCA_CLI_COMMAND: 'orca' }, 'orca'), null, '不接受相對路徑');
  assert.equal(find('darwin', env, join('/app/resources', 'bin', 'orca')), join('/app/resources', 'bin', 'orca'));
});

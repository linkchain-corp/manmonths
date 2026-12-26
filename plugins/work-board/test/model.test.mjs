import test from 'node:test';
import assert from 'node:assert/strict';
import activate from '../worker/index.mjs';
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

function start(worktrees) {
  const handlers = {};
  const calls = [];
  const cli = async (args) => {
    calls.push(args);
    if (args[1] === 'installed') return { agents: [{ id: 'claude', name: 'Claude' }] };
    if (args[1] === 'ps') return { worktrees };
    return {};
  };
  activate({ panels: { handle: (n, f) => { handlers[n] = f; }, post() {} }, events: { on() {} }, host: {}, log() {}, storage: { get: async () => null, set: async () => {} } }, { cli });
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

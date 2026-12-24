import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runCli } from './orca-cli.mjs';
import { buildBoard } from './model.mjs';
import { createHistory } from './history.mjs';
import { assignColors, colorOf } from './colors.mjs';

const BOARD_FILE = '工作總覽.orcaboard';
const MAX_TEXT = 8000;
const CACHE_MS = 1500;
const HISTORY_KEY = 'history.v1';
const COLORS_KEY = 'colors.v1';
const ALIVE_MS = 60000;
const BADGES_MS = 5 * 60000;

export default function activate(orca, { cli = runCli } = {}) {
  let snapshot = null;
  let loadedAt = 0;
  let loading = null;
  let names = null;
  let dirtyTimer = null;
  const history = orca.storage.get(HISTORY_KEY).catch(() => null).then((saved) => createHistory(saved));
  const saveHistory = (h) => orca.storage.set(HISTORY_KEY, h.serialize()).catch((e) => orca.log(`時間軸無法儲存：${e?.message || e}`));

  const colors = orca.storage.get(COLORS_KEY).catch(() => null).then((saved) => ({ ...saved }));
  let badges = {};
  let badgesAt = 0;

  async function paint(projects) {
    if (Date.now() - badgesAt > BADGES_MS) {
      badgesAt = Date.now();
      const r = await cli(['repo', 'list']).catch(() => null);
      if (r?.repos) badges = Object.fromEntries(r.repos.map((x) => [x.id, x.badgeColor]));
    }
    const saved = await colors;
    if (assignColors(saved, projects.map((p) => p.id))) await orca.storage.set(COLORS_KEY, saved).catch((e) => orca.log(`專案顏色無法儲存：${e?.message || e}`));
    for (const p of projects) p.color = colorOf(saved[p.id], badges[p.repoId]);
  }

  async function load(force = false) {
    if (loading) return loading;
    if (!force && snapshot && Date.now() - loadedAt < CACHE_MS) return snapshot;
    loading = (async () => {
      if (!names) {
        const r = await cli(['agent', 'installed']).catch(() => null);
        if (r?.agents) names = Object.fromEntries(r.agents.map((a) => [a.id, a.name]));
      }
      snapshot = buildBoard(await cli(['worktree', 'ps', '--limit', '500']), names ?? {});
      snapshot.board.installed = Object.entries(names ?? {}).map(([id, name]) => ({ id, name }));
      await paint(snapshot.board.projects);
      const h = await history;
      const jobs = snapshot.board.projects.flatMap((p) => p.jobs);
      if (h.record(jobs)) await saveHistory(h);
      for (const j of jobs) j.segs = h.of(j.id);
      loadedAt = Date.now();
      return snapshot;
    })().finally(() => { loading = null; });
    return loading;
  }

  async function job(id) {
    const found = (await load()).details.get(String(id));
    if (!found) throw new Error('這個工作已經關閉，請重新整理。');
    return found;
  }

  const text = (v) => {
    const s = String(v ?? '').trim();
    if (s.length > MAX_TEXT) throw new Error(`內容太長，最多 ${MAX_TEXT} 字。`);
    return s;
  };

  orca.panels.handle('board.get', async (input, context) => ({
    ...(await load(input?.force === true)).board,
    surface: context?.panel?.surface ?? 'panel'
  }));

  orca.panels.handle('job.focus', async (input) => {
    const j = await job(input?.id);
    if (j.terminal) await cli(['terminal', 'switch', '--terminal', j.terminal]);
    else await cli(['worktree', 'activate', '--worktree', `id:${j.worktreeId}`]);
    return { ok: true };
  });

  orca.panels.handle('job.create', async (input) => {
    const { board } = await load();
    const project = board.projects.find((p) => p.id === input?.projectId);
    const tree = project?.worktrees.find((w) => w.id === input?.worktreeId);
    if (!tree) throw new Error('找不到這個專案的工作區，請重新整理。');
    if (!board.installed.some((a) => a.id === input?.agent)) throw new Error('找不到這個 Agent。');
    const body = String(input?.text ?? '').trim();
    const args = ['agent', 'launch', '--agent', input.agent, '--worktree', `id:${tree.id}`, '--focus'];
    if (body) args.push(`--prompt=${text(body)}`);
    await cli(args, 90000);
    loadedAt = 0;
    return { ok: true };
  });

  // 寬版：Orca 的外掛面板只能在右側欄，主畫面分頁要靠自訂編輯器開一個檔案。
  // 檔案放在 .git 資料夾裡，不會出現在版本控制的變更清單。
  orca.panels.handle('board.openWide', async () => {
    const context = await orca.host.call('workspace.readContext').catch(() => null);
    const { workspaces } = await orca.host.call('workspace.list', { includeStatus: false });
    const local = workspaces.filter((w) => !w.hostId || w.hostId === 'local');
    const current = (w) => (w.id === context?.workspaceId || (context && w.branch === context.branch && w.name === context.displayName) ? 0 : 1);
    local.sort((a, b) => current(a) - current(b));
    for (const w of local) {
      const git = join(w.path, '.git');
      if (!(await stat(git).catch(() => null))?.isDirectory()) continue;
      await writeFile(join(git, BOARD_FILE), '這個檔案由「工作總覽」外掛使用，可以刪除。\n', 'utf8');
      await orca.host.call('editor.open', { workspaceId: w.id, path: `.git/${BOARD_FILE}` });
      return { ok: true };
    }
    throw new Error('找不到可以開啟大畫面的本機 Git 專案。');
  });

  orca.events.on('agent.status.changed', () => {
    // 面板沒開也要讀一次，時間軸才會連續
    dirtyTimer ??= setTimeout(() => {
      dirtyTimer = null;
      load(true).then(() => orca.panels.post('board.changed', null), (e) => orca.log(`更新失敗：${e?.message || e}`));
    }, 800);
  });

  // 記下最後存活時間，Orca 中途關閉時不會把關機的時段算成執行中
  setInterval(async () => { const h = await history; if (h.hasOpen()) saveHistory(h); }, ALIVE_MS).unref();
}

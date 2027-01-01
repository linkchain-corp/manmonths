import { runCli } from './orca-cli.mjs';
import { readBotFolders, showChat } from './orca-chat.mjs';
import { buildBoard } from './model.mjs';
import { createHistory } from './history.mjs';
import { assignColors, colorOf } from './colors.mjs';
import { createSeats } from './seats.mjs';

const MAX_TEXT = 8000;
const CACHE_MS = 1500;
const HISTORY_KEY = 'history.v1';
const COLORS_KEY = 'colors.v1';
const PAUSED_KEY = 'showPaused.v1';
const ALIVE_MS = 60000;
const BADGES_MS = 5 * 60000;
const BOTS_MS = 30000;
const CHATS_TIMEOUT_MS = 5000;

export default function activate(orca, { cli = runCli, show = showChat, folders = readBotFolders } = {}) {
  let snapshot = null;
  let loadedAt = 0;
  let loading = null;
  let names = null;
  let dirtyTimer = null;
  const seats = createSeats();
  const history = orca.storage.get(HISTORY_KEY).catch(() => null).then((saved) => createHistory(saved));
  const saveHistory = (h) => orca.storage.set(HISTORY_KEY, h.serialize()).catch((e) => orca.log(`時間軸無法儲存：${e?.message || e}`));

  const colors = orca.storage.get(COLORS_KEY).catch(() => null).then((saved) => ({ ...saved }));
  let badges = {};
  let badgesAt = 0;
  let botFolders = new Map();
  let pausedBots = new Set();
  let botsAt = 0;
  let chatChecks = new Map();
  let showPaused = orca.storage.get(PAUSED_KEY).catch(() => null).then((saved) => saved === true);

  /** 標上 Bot 的分類與是否暫停；讀不到時沿用上次的結果，不影響其他功能 */
  async function label({ board, details }) {
    const bots = board.projects.flatMap((p) => p.jobs).filter((j) => details.get(j.id).bot);
    if (!bots.length) return;
    if (Date.now() - botsAt > BOTS_MS) {
      botsAt = Date.now();
      [botFolders, pausedBots] = await Promise.all([
        folders().catch((e) => { orca.log(`讀取 Bot 分類失敗：${e?.message || e}`); return botFolders; }),
        cli(['bot', 'list']).then((r) => (r?.bots ? new Set(r.bots.filter((b) => b.paused).map((b) => b.name)) : pausedBots),
          (e) => { orca.log(`讀取 Bot 暫停狀態失敗：${e?.message || e}`); return pausedBots; })
      ]);
    }
    for (const j of bots) {
      const d = details.get(j.id);
      j.folder = botFolders.get(d.worktreeId) || '';
      // bot list 只列這台電腦的 Bot，其他主機的同名 Bot 不能套用
      j.paused = d.local && pausedBots.has(d.bot);
    }
  }

  /**
   * 找出對話已清除的 Bot 聊天：最後提問與最後回覆都是空的。
   * 只查停下來又沒有回覆的聊天，有新動靜才重查；讀不到時照常列出，過一會再試。
   */
  async function findCleared({ board, details }) {
    const now = Date.now();
    const checks = new Map();
    const pending = new Map();
    for (const j of board.projects.flatMap((p) => p.jobs)) {
      const d = details.get(j.id);
      if (j.status !== 'idle' || !d.local || !d.chat || !d.noReply || d.untouched) continue;
      const old = chatChecks.get(j.id);
      if (old?.updatedAt === d.updatedAt && (!old.failed || now - old.at < BOTS_MS)) { checks.set(j.id, old); continue; }
      const check = { updatedAt: d.updatedAt, at: now, failed: true, cleared: false };
      checks.set(j.id, check);
      pending.set(d.bot, [...(pending.get(d.bot) ?? []), { chat: d.chat, check }]);
    }
    chatChecks = checks;
    await Promise.all([...pending].map(async ([bot, items]) => {
      try {
        const { chats } = await cli(['bot', 'chats', '--bot', bot], CHATS_TIMEOUT_MS);
        for (const { chat, check } of items) {
          const c = chats.find((x) => x.id === chat);
          if (!c) continue;
          check.failed = false;
          check.cleared = c.lastAsked === null && c.lastSaid === null;
        }
      } catch (e) { orca.log(`讀取 Bot 聊天失敗：${e?.message || e}`); }
    }));
  }

  /** 從沒對話過、對話已清除的 Bot 不列出，有動靜或還沒看時例外 */
  function dropEmpty({ board, details }) {
    const empty = (j) => chatChecks.get(j.id)?.cleared || (details.get(j.id).untouched && !j.held);
    for (const p of board.projects) p.jobs = p.jobs.filter((j) => j.status !== 'idle' || !empty(j));
    board.projects = board.projects.filter((p) => p.jobs.length);
  }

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
      seats.arrange(snapshot.board.projects);
      await paint(snapshot.board.projects);
      await Promise.all([label(snapshot), findCleared(snapshot)]);
      const h = await history;
      const jobs = snapshot.board.projects.flatMap((p) => p.jobs);
      if (h.record(jobs)) await saveHistory(h);
      for (const j of jobs) j.segs = h.of(j.id);
      dropEmpty(snapshot);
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

  orca.panels.handle('board.get', async (input) => ({ ...(await load(input?.force === true)).board, showPaused: await showPaused }));

  orca.panels.handle('paused.show', async (input) => {
    const on = input?.on === true;
    showPaused = Promise.resolve(on);
    await orca.storage.set(PAUSED_KEY, on).catch((e) => orca.log(`顯示設定無法儲存：${e?.message || e}`));
    return { ok: true };
  });

  orca.panels.handle('job.focus', async (input) => {
    const j = await job(input?.id);
    // CLI 的錯誤是寫給 Agent 看的英文，只留在紀錄裡
    const open = (args, message) => cli(args).catch((e) => {
      orca.log(`切換失敗：${e?.message || e}`);
      throw new Error(message);
    });
    if (j.terminal) {
      await open(['terminal', 'switch', '--terminal', j.terminal], '無法切到這個終端機，請從 Orca 左側欄開啟。');
      return { ok: true };
    }
    if (j.chat && j.bot) {
      await open(['bot', 'chats', 'open', j.chat, '--bot', j.bot, '--focus'], '無法開啟這個 Bot 的聊天，請從 Orca 左側欄開啟。');
      return { ok: true };
    }
    // 先開啟工作區再選聊天分頁，順序相反會被 Orca 還原成上次的分頁
    await open(['worktree', 'activate', '--worktree', `id:${j.worktreeId}`], '無法開啟這個工作區，請從 Orca 左側欄開啟。');
    const picked = !j.chat || await show(j.chat, j.worktreeId).then(() => true, (e) => { orca.log(`切到聊天分頁失敗：${e?.message || e}`); return false; });
    return { ok: true, message: picked ? '' : '已開啟工作區，但無法切到這個聊天，請在上方分頁選取。' };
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

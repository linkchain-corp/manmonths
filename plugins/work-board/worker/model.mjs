// 把 `orca worktree ps --json` 的結果依專案整理。純函式，方便測試。
import { progressOf } from './progress.mjs';

const NAMES = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
export const STATUS_ORDER = ['wait', 'unread', 'run', 'idle'];

const line = (v, max) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
};

/** Orca 的 blocked 與 waiting 都代表需要人處理（見 orca-host.d.ts 的 agent.status.changed）。 */
export function statusOf(agent) {
  if (agent.state === 'blocked' || agent.state === 'waiting') return 'wait';
  if (agent.state === 'working') return 'run';
  return agent.activity?.unread ? 'unread' : 'idle';
}

// 新 Bot 自動打招呼時，Orca 把那次的提問記成這段文字，使用者開口後就會換掉。這是 Orca 的內部用字，改掉時只會多列出 Bot，不會少列。
const GREETING = 'Getting set up';

// 聊天的位址是 orca_session_id:…，不能當成終端機切換
const CHAT = 'orca_session_id:';
const addressOf = (address) => (address?.startsWith(CHAT) ? { terminal: '', chat: address.slice(CHAT.length) } : { terminal: address || '', chat: '' });

const branchOf = (w) => String(w.branch || '').replace(/^refs\/heads\//, '') || w.displayName || '';
const rank = (s) => STATUS_ORDER.indexOf(s);

export function buildBoard(ps, agentNames = {}) {
  const projects = new Map();
  const details = new Map();
  for (const w of ps?.worktrees ?? []) {
    if (w.isArchived) continue;
    const pid = `${w.hostId || 'local'}|${w.repoId || w.worktreeId}`;
    if (!projects.has(pid)) projects.set(pid, { id: pid, repoId: w.repoId || '', name: w.repo || w.displayName || w.path, worktrees: [], jobs: [] });
    const project = projects.get(pid);
    const branch = branchOf(w);
    project.worktrees.push({ id: w.worktreeId, branch, active: Number(w.lastActivityAt) || 0 });
    for (const a of w.agents ?? []) {
      // 子 Agent 屬於上層工作，不另外列一張卡片
      if (a.parentPaneKey) continue;
      const id = a.orcaSessionId || a.paneKey;
      if (!id || details.has(id)) continue;
      const status = statusOf(a);
      const job = {
        id,
        agentId: a.agentType || '',
        agent: agentNames[a.agentType] || NAMES[a.agentType] || a.agentType || 'Agent',
        branch,
        status,
        since: Number(a.stateStartedAt) || Number(a.updatedAt) || 0,
        title: line(a.conversationName || a.taskTitle || a.activity?.title || a.prompt, 120) || '未命名對話',
        progress: progressOf(a, status)
      };
      project.jobs.push(job);
      details.set(id, {
        ...addressOf(a.address),
        bot: w.bot || '',
        local: !w.hostId || w.hostId === 'local',
        untouched: Boolean(w.bot) && a.prompt === GREETING,
        // 對話清除後回覆會變空，提問卻還留著；是否真的清除要再查聊天清單
        noReply: Boolean(w.bot) && !a.lastAssistantMessage,
        updatedAt: Number(a.updatedAt) || 0,
        worktreeId: w.worktreeId
      });
    }
  }

  const list = [...projects.values()].filter((p) => p.jobs.length);
  for (const p of list) {
    p.jobs.sort((x, y) => rank(x.status) - rank(y.status) || y.since - x.since);
    p.worktrees.sort((x, y) => y.active - x.active);
  }
  return { board: { projects: list }, details };
}

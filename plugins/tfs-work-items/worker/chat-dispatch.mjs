// v1.8.0：工項「傳送至聊天」。
//
// 傳送對象（依 Orca 實際支援能力提供，不支援的不顯示成可用選項）：
//   new-chat         預設回傳草稿；自動送出開啟時：Orca CLI agent launch --surface chat
//   new-cli          開新的 Claude CLI／Codex CLI（終端機）：Host API agent.launch（沿用 v1.7 的流程，只放進輸入框不送出）
//   existing-chat    預設回傳草稿；自動送出開啟時：Orca CLI agent send（忙碌時排在目前回合之後）
//   existing-terminal 既有終端機 Agent：Host API terminal.sendText（沿用 v1.7，只放進輸入框不送出）
//
// 專案對應（TFS 專案 → Orca 專案），依序：
//   1. 本功能的派送對應（設定頁或派送時勾選「記住」），依 Collection 分開保存
//   2. 既有「Orca 專案關聯」反查：恰好一個 Orca 專案關聯到這個 TFS 專案
//   3. 都沒有：要求使用者手動選擇（不會自動改用目前或最近的工作區）
// 派送時 Worker 會再確認一次：目標所在的 Orca 專案與面板顯示的預期專案一致，否則拒絕（避免切換工項後誤送）。
//
// v1.8.0：任務類型與 Prompt 範本、傳送模式（MCP 精簡／完整內容），見 prompt-templates.mjs。
//   內容一律由 Worker 依「任務＋範本（可含派送前的臨時修改）＋傳送模式」組出；面板預覽也走同一個函式（chat.preview）。
import { worktreeSelector, projectIdOfWorktree, CliError } from './orca-cli.mjs';
import * as Prompts from './prompt-templates.mjs';

export const DISPATCH_KEY = 'chatDispatch.v1';
const MAX_MAPPINGS = 500;
const DEDUPE_MS = 4000;
const LIST_TTL_MS = 15000;
const MAX_TERMINAL_WORKSPACES = 20;
export const CLI_AGENTS = ['claude', 'codex'];

const err = (message, code = 'action_failed', extra) => Object.assign(new Error(message), { code }, extra || {});
const lower = (s) => String(s || '').trim().toLowerCase();

function collectionKeyOf(tfsUrl) {
  try {
    const u = new URL(tfsUrl);
    return `${u.hostname.toLowerCase()}${u.port ? `:${u.port}` : ''}${decodeURIComponent(u.pathname).replace(/\/+$/, '').toLowerCase()}`;
  } catch {
    return '';
  }
}

export function sanitizeStore(raw) {
  const out = { prefs: {}, maps: {}, settings: { templates: {}, defaultSendMode: Prompts.DEFAULT_SEND_MODE, autoSubmit: false } };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const p = raw.prefs && typeof raw.prefs === 'object' ? raw.prefs : {};
  if (['new-chat', 'new-cli', 'existing'].includes(p.kind)) out.prefs.kind = p.kind;
  if (typeof p.chatAgent === 'string' && /^[a-z0-9-]{1,40}$/.test(p.chatAgent)) out.prefs.chatAgent = p.chatAgent;
  if (CLI_AGENTS.includes(p.cliAgent)) out.prefs.cliAgent = p.cliAgent;
  if (['project', 'all'].includes(p.existingScope)) out.prefs.existingScope = p.existingScope;
  if (Prompts.isTask(p.task)) out.prefs.task = p.task;
  if (Prompts.isSendMode(p.sendMode)) out.prefs.sendMode = p.sendMode;
  const st = raw.settings && typeof raw.settings === 'object' && !Array.isArray(raw.settings) ? raw.settings : {};
  out.settings.templates = Prompts.sanitizeTemplates(st.templates);
  out.settings.autoSubmit = st.autoSubmit === true;
  if (Prompts.isSendMode(st.defaultSendMode)) out.settings.defaultSendMode = st.defaultSendMode;
  for (const [coll, m] of Object.entries(raw.maps && typeof raw.maps === 'object' ? raw.maps : {}).slice(0, 50)) {
    if (!m || typeof m !== 'object') continue;
    const rows = {};
    for (const [k, v] of Object.entries(m).slice(0, MAX_MAPPINGS)) {
      if (!v || typeof v.projectId !== 'string' || !v.projectId || typeof v.tfsProject !== 'string') continue;
      rows[lower(k)] = { tfsProject: v.tfsProject.slice(0, 200), projectId: v.projectId.slice(0, 600), hostId: typeof v.hostId === 'string' ? v.hostId : null, name: String(v.name || '').slice(0, 120), at: Number(v.at) || 0 };
    }
    out.maps[coll] = rows;
  }
  return out;
}

const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** CLI 的 worktreeId（`<repoId>::<path>`、`folder:<id>`）對應到 Host API 的工作區：先比對 id，再比對路徑 */
export function workspaceOfWorktree(worktreeId, wss) {
  const id = String(worktreeId || '');
  if (!id) return null;
  const exact = wss.find((w) => w.id === id);
  if (exact) return exact;
  const at = id.indexOf('::');
  if (at > 0) {
    const repo = id.slice(0, at);
    const p = normPath(id.slice(at + 2));
    return wss.find((w) => w.projectId === repo && normPath(w.path) === p) || null;
  }
  return null;
}
/** 聊天所屬的 Orca 專案：Host 工作區的 projectId，找不到時用 worktreeId 的 repoId；資料夾工作區沒有專案 */
export function projectOfWorktree(worktreeId, wss) {
  const w = workspaceOfWorktree(worktreeId, wss);
  return w ? (w.projectId || '') : projectIdOfWorktree(worktreeId);
}
const typeLabel = (kind, agent, agentNames = {}) => {
  const name = agentNames[agent] || (agent ? agent.charAt(0).toUpperCase() + agent.slice(1) : 'Agent');
  return kind === 'chat' ? `${name} 聊天` : `${name} CLI`;
};

/**
 * @param {object} orca  Worker 的 orca 物件（host、storage）
 * @param {object} deps
 *   cli               createOrcaCli()
 *   getTfsUrl()       目前的 Collection 網址
 *   links             createOrcaLinks()（反查既有的 Orca 專案關聯；可省略）
 *   loadBrief(item, { detail })  → { cleanDesc, projPart, ancestorText }：工項描述（純文字）、專案顯示、上層路徑。
 *                    detail=false（MCP 精簡且範本沒有用到 {description}）時可不向 TFS 讀取
 *   launchCli({ workspaceId, agent, text })  → { terminalId }：沿用 v1.7 的新 CLI 流程
 *   sendTerminal({ terminalId, text })       沿用 v1.7 的終端機輸入流程
 *   findWorkspaceOfTerminal(terminalId)     → workspaceId | null
 */
export function createChatDispatch(orca, deps) {
  const { cli, getTfsUrl, links = null, loadBrief, launchCli, sendTerminal, findWorkspaceOfTerminal, now = () => Date.now() } = deps;
  const has = (m) => Boolean(orca.host?.has?.(m));
  let writes = Promise.resolve();
  let listCache = null; // { at, data }
  const inflight = new Map();   // requestId -> Promise
  const busyKeys = new Map();   // `${itemId}|${target}` -> requestId
  const recent = new Map();     // `${itemId}|${target}` -> { at, result }

  async function readStore() {
    if (!orca.storage) return sanitizeStore(null);
    try { return sanitizeStore(await orca.storage.get(DISPATCH_KEY)); } catch { return sanitizeStore(null); }
  }
  function writeStore(mutate) {
    const task = writes.then(async () => {
      if (!orca.storage) throw err('此 Orca 版本不支援外掛儲存區，無法保存設定。', 'unsupported');
      const s = await readStore();
      mutate(s);
      await orca.storage.set(DISPATCH_KEY, s);
      return s;
    });
    writes = task.catch(() => {});
    return task;
  }

  async function orcaProjects() {
    if (!has('project.list')) return [];
    const r = await orca.host.call('project.list', {}).catch(() => null);
    return (r?.projects || []).map((p) => ({ id: p.id, hostId: p.hostId ?? null, name: p.name || p.id, kind: p.kind, hidden: Boolean(p.hidden) }));
  }
  async function workspaces() {
    if (!has('workspace.list')) return [];
    let r = await orca.host.call('workspace.list', { includeStatus: true }).catch(() => null);
    if (!r) r = await orca.host.call('workspace.list', {}).catch(() => null);
    return (r?.workspaces || []).map((w) => ({
      id: w.id, kind: w.kind, name: w.name, projectId: w.projectId ?? null, project: w.project ?? null, hostId: w.hostId ?? null,
      branch: w.branch ? String(w.branch).replace(/^refs\/heads\//, '') : '', path: w.path || '',
      lastActivityAt: w.status?.lastActivityAt || 0, terminalCount: w.status?.terminalCount ?? null
    }));
  }
  async function focusedWorkspaceId() {
    if (!has('workspace.readContext')) return '';
    const c = await orca.host.call('workspace.readContext', {}).catch(() => null);
    return c?.workspaceId || '';
  }

  // ---------------------------------------------------------------- 能力
  async function capabilities({ force = false } = {}) {
    const caps = await cli.capabilities(force).catch((e) => ({ cli: false, features: {}, missing: [], message: e.message }));
    let agents = [];
    let agentsError = '';
    if (caps.cli && caps.features?.installed) {
      try { agents = await cli.installed(); } catch (e) { agentsError = e.message; }
    }
    const store = await readStore();
    const hostLaunch = has('agent.launch') && has('workspace.list');
    const hostSend = has('terminal.sendText');
    const installedIds = new Set(agents.map((a) => a.id));
    // CLI 讀不到已安裝清單時不擋（沿用 v1.7：由 Orca 啟動時回報錯誤）
    const cliAgentOk = (id) => !agents.length || installedIds.has(id);
    const chatOk = Boolean(caps.cli && caps.features?.launchChat && agents.length);
    const existingChatOk = Boolean(caps.cli && caps.features?.list && caps.features?.send);
    const existingTermOk = has('agents.list') && hostSend;
    const options = [
      { kind: 'new-chat', label: '開新的聊天', available: chatOk, reason: chatOk ? '' : (caps.message || agentsError || '找不到可用的 Agent。') },
      { kind: 'new-cli', agent: 'claude', label: '開新的 Claude CLI', available: hostLaunch && cliAgentOk('claude'), reason: !hostLaunch ? '此 Orca 版本不支援由外掛啟動 Agent。' : cliAgentOk('claude') ? '' : 'Orca 偵測不到 Claude CLI（或已在設定中停用）。' },
      { kind: 'new-cli', agent: 'codex', label: '開新的 Codex CLI', available: hostLaunch && cliAgentOk('codex'), reason: !hostLaunch ? '此 Orca 版本不支援由外掛啟動 Agent。' : cliAgentOk('codex') ? '' : 'Orca 偵測不到 Codex CLI（或已在設定中停用）。' },
      { kind: 'existing', label: '傳送至既有聊天', available: existingChatOk || existingTermOk, reason: existingChatOk || existingTermOk ? '' : '此 Orca 版本無法列出聊天。', chats: existingChatOk, terminals: existingTermOk }
    ];
    return {
      cli: { found: Boolean(caps.cli), version: caps.version || '', verified: caps.verified || '', belowVerified: Boolean(caps.belowVerified), features: caps.features || {}, message: caps.message || '' },
      agents,
      chatAgents: agents,
      defaultAgent: agents.find((a) => a.default)?.id || agents[0]?.id || '',
      options,
      prefs: store.prefs,
      ...promptSettingsOf(store)
    };
  }

  // ---------------------------------------------------------------- 任務與 Prompt 範本
  function promptSettingsOf(store) {
    return {
      tasks: Prompts.effectiveTasks(store.settings.templates),
      defaultTask: Prompts.DEFAULT_TASK,
      sendModes: [
        { id: 'full', label: '完整內容', hint: '附加工項詳細資訊（編號、標題、專案、上層、狀態、連結與說明），未安裝 TFS MCP 的 Agent 也能處理' },
        { id: 'mcp', label: 'MCP 精簡', hint: '只傳工項編號、標題、連結與任務提示詞，由 Agent 用 TFS MCP 讀取內容；Agent 需已安裝 TFS MCP' }
      ],
      defaultSendMode: store.settings.defaultSendMode,
      autoSubmit: store.settings.autoSubmit,
      variables: Prompts.VARIABLES,
      templateMax: Prompts.TEMPLATE_MAX
    };
  }

  async function settingsGet() {
    return promptSettingsOf(await readStore());
  }

  /**
   * 設定頁儲存：templates { task: 文字 }（空白或與預設相同＝使用預設）、defaultSendMode。
   * 變更預設傳送模式時，派送區上次記住的模式也改成新的預設，讓設定立即生效。
   */
  async function settingsSet(input = {}) {
    if (input.autoSubmit !== undefined && typeof input.autoSubmit !== 'boolean') throw err('自動送出設定必須是布林值。', 'invalid_params');
    if (input.templates !== undefined && (typeof input.templates !== 'object' || input.templates === null || Array.isArray(input.templates))) {
      throw err('範本格式不正確。', 'invalid_params');
    }
    if (input.defaultSendMode !== undefined && !Prompts.isSendMode(input.defaultSendMode)) throw err('不支援的傳送模式。', 'invalid_params');
    for (const [k, v] of Object.entries(input.templates || {})) {
      if (!Prompts.isTask(k)) throw err(`不支援的任務類型：${k}`, 'invalid_params');
      if (typeof v !== 'string') throw err('範本必須是文字。', 'invalid_params');
      if (Array.from(v.trim()).length > Prompts.TEMPLATE_MAX) throw err(`範本最多 ${Prompts.TEMPLATE_MAX} 字。`, 'invalid_params');
    }
    const s = await writeStore((st) => {
      if (input.autoSubmit !== undefined) st.settings.autoSubmit = input.autoSubmit;
      if (input.templates) {
        const next = { ...st.settings.templates };
        for (const [k, v] of Object.entries(input.templates)) {
          const t = Prompts.cleanTemplate(v);
          if (!t || t === Prompts.DEFAULT_TEMPLATES[k]) delete next[k]; else next[k] = t;
        }
        st.settings.templates = next;
      }
      if (input.defaultSendMode && input.defaultSendMode !== st.settings.defaultSendMode) {
        st.settings.defaultSendMode = input.defaultSendMode;
        st.prefs.sendMode = input.defaultSendMode;
      }
    });
    return { ...promptSettingsOf(s), prefs: s.prefs };
  }

  function normalizeCompose(input = {}, store) {
    const task = Prompts.isTask(input.task) ? input.task : Prompts.DEFAULT_TASK;
    const sendMode = Prompts.isSendMode(input.sendMode) ? input.sendMode : store.settings.defaultSendMode;
    const saved = Prompts.effectiveTasks(store.settings.templates).find((t) => t.id === task).template;
    let template = saved;
    let edited = false;
    if (typeof input.promptTemplate === 'string') {
      const t = Prompts.cleanTemplate(input.promptTemplate, Prompts.OVERRIDE_MAX);
      if (!t) throw err('Prompt 不可空白。', 'invalid_params');
      if (Array.from(input.promptTemplate.trim()).length > Prompts.OVERRIDE_MAX) throw err(`Prompt 最多 ${Prompts.OVERRIDE_MAX} 字。`, 'invalid_params');
      edited = t !== saved;
      template = t;
    }
    return { task, sendMode, template, edited };
  }

  async function compose(item, opts) {
    const brief = await loadBrief(item, { detail: Prompts.needsBrief(opts.template, opts.sendMode) });
    return Prompts.composeMessage({ item, brief: brief || {}, template: opts.template, sendMode: opts.sendMode });
  }

  /** 派送前預覽：與實際送出使用同一個組合函式 */
  async function preview(input = {}) {
    const item = input.item || {};
    if (!(Number(item.id) > 0)) throw err('工項編號不正確。', 'invalid_params');
    const opts = normalizeCompose(input, await readStore());
    const m = await compose(item, opts);
    return { itemId: Number(item.id), task: opts.task, sendMode: opts.sendMode, edited: opts.edited, template: opts.template, ...m };
  }

  // ---------------------------------------------------------------- 專案對應
  async function linkCandidates(tfsProject) {
    if (!links?.supported?.()) return [];
    const inv = await links.inventory({}).catch(() => null);
    if (!inv?.supported) return [];
    const want = lower(tfsProject);
    return inv.rows
      .filter((r) => r.link && r.link.source !== 'none' && (r.link.tfsProjects || []).some((n) => lower(n) === want))
      .map((r) => ({ projectId: r.id, hostId: r.hostId ?? null, name: r.name, source: r.link.source }));
  }

  /** 工項所屬 TFS 專案的派送對應：{ state: 'mapped'|'ambiguous'|'invalid'|'none', mapping, candidates } */
  async function resolveMapping(tfsProject, { projects = null } = {}) {
    const coll = collectionKeyOf(await getTfsUrl());
    const store = await readStore();
    const list = projects || await orcaProjects();
    const saved = coll ? store.maps[coll]?.[lower(tfsProject)] : null;
    if (saved) {
      const p = list.find((x) => x.id === saved.projectId && (x.hostId ?? null) === (saved.hostId ?? null)) || list.find((x) => x.id === saved.projectId);
      if (p) return { state: 'mapped', mapping: { projectId: p.id, hostId: p.hostId, name: p.name, source: 'dispatch' }, candidates: [] };
      return { state: 'invalid', mapping: null, saved: { name: saved.name, projectId: saved.projectId }, candidates: [] };
    }
    const cands = (await linkCandidates(tfsProject)).filter((c) => list.some((p) => p.id === c.projectId));
    if (cands.length === 1) return { state: 'mapped', mapping: { ...cands[0], source: 'link' }, candidates: cands };
    return { state: cands.length > 1 ? 'ambiguous' : 'none', mapping: null, candidates: cands };
  }

  function pickWorkspace(list, focusedId) {
    if (!list.length) return null;
    return list.find((w) => w.id === focusedId) || list.slice().sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0))[0];
  }

  /** 面板開啟工項時呼叫：對應、Orca 專案清單、工作區清單與建議的工作區 */
  async function resolveTarget({ item = {} } = {}) {
    const tfsProject = String(item.projectName || '').trim();
    const [projects, wss, focused] = await Promise.all([orcaProjects(), workspaces(), focusedWorkspaceId()]);
    const res = tfsProject ? await resolveMapping(tfsProject, { projects }) : { state: 'none', mapping: null, candidates: [] };
    const wsOf = (p) => wss.filter((w) => w.projectId === p.projectId && (w.hostId ?? null) === (p.hostId ?? null)).length
      ? wss.filter((w) => w.projectId === p.projectId && (w.hostId ?? null) === (p.hostId ?? null))
      : wss.filter((w) => w.projectId === p.projectId);
    const suggested = res.mapping ? pickWorkspace(wsOf(res.mapping), focused) : null;
    return {
      itemId: Number(item.id) || 0,
      tfsProject,
      ...res,
      projects: projects.filter((p) => !p.hidden || (res.mapping && p.id === res.mapping.projectId)),
      workspaces: wss.map(({ id, kind, name, projectId, hostId, branch, lastActivityAt }) => ({ id, kind, name, projectId, hostId, branch, lastActivityAt })),
      focusedWorkspaceId: focused,
      suggestedWorkspaceId: suggested?.id || ''
    };
  }

  async function mappingList() {
    const coll = collectionKeyOf(await getTfsUrl());
    const [store, projects] = await Promise.all([readStore(), orcaProjects()]);
    const rows = Object.values(store.maps[coll] || {}).map((m) => {
      const p = projects.find((x) => x.id === m.projectId && (x.hostId ?? null) === (m.hostId ?? null)) || projects.find((x) => x.id === m.projectId);
      return { tfsProject: m.tfsProject, projectId: m.projectId, hostId: m.hostId, projectName: p?.name || m.name, valid: Boolean(p), at: m.at };
    }).sort((a, b) => a.tfsProject.localeCompare(b.tfsProject, 'zh-Hant'));
    return { collectionKey: coll, rows, projects: projects.filter((p) => !p.hidden), supported: has('project.list') && Boolean(orca.storage) };
  }

  // 面板帶來的 Collection 網址與已儲存的不同（設定頁改了網址但還沒儲存）：拒絕，避免寫到錯的 Collection
  function assertCollection(coll, expectedTfsUrl) {
    if (expectedTfsUrl === undefined || expectedTfsUrl === null) return;
    if (collectionKeyOf(String(expectedTfsUrl)) !== coll) {
      throw err('Collection 網址已變更但尚未儲存，請先儲存連線設定再修改派送對應。', 'collection_changed');
    }
  }

  async function mappingSet({ tfsProject, projectId, hostId = null, expectedTfsUrl } = {}) {
    const name = String(tfsProject || '').trim();
    if (!name) throw err('請指定 TFS 專案。', 'invalid_params');
    const coll = collectionKeyOf(await getTfsUrl());
    if (!coll) throw err('尚未設定 TFS Collection 網址。', 'invalid_params');
    assertCollection(coll, expectedTfsUrl);
    const projects = await orcaProjects();
    const p = projects.find((x) => x.id === projectId && (x.hostId ?? null) === (hostId ?? null)) || projects.find((x) => x.id === projectId);
    if (!p) throw err('找不到這個 Orca 專案，請重新整理後再試。', 'invalid_params');
    await writeStore((s) => {
      const m = s.maps[coll] || (s.maps[coll] = {});
      m[lower(name)] = { tfsProject: name, projectId: p.id, hostId: p.hostId, name: p.name, at: now() };
      const keys = Object.keys(m);
      if (keys.length > MAX_MAPPINGS) for (const k of keys.sort((a, b) => m[a].at - m[b].at).slice(0, keys.length - MAX_MAPPINGS)) delete m[k];
    });
    return mappingList();
  }

  async function mappingClear({ tfsProject, expectedTfsUrl } = {}) {
    const coll = collectionKeyOf(await getTfsUrl());
    assertCollection(coll, expectedTfsUrl);
    await writeStore((s) => { if (s.maps[coll]) delete s.maps[coll][lower(tfsProject)]; });
    return mappingList();
  }

  async function prefsSet(input = {}) {
    const s = await writeStore((st) => {
      const next = sanitizeStore({ prefs: { ...st.prefs, ...input } }).prefs;
      st.prefs = next;
    });
    return s.prefs;
  }

  // ---------------------------------------------------------------- 既有聊天
  async function listExisting({ force = false } = {}) {
    if (!force && listCache && now() - listCache.at < LIST_TTL_MS) return listCache.data;
    const warnings = [];
    const [projects, wss, caps, agents] = await Promise.all([
      orcaProjects(), workspaces(),
      cli.capabilities().catch(() => ({ features: {} })),
      cli.installed().catch(() => [])
    ]);
    const agentNames = Object.fromEntries(agents.map((a) => [a.id, a.name]));
    const projName = (projectId, hostId) => (projects.find((p) => p.id === projectId && (p.hostId ?? null) === (hostId ?? null)) || projects.find((p) => p.id === projectId))?.name || '';
    const out = [];
    let truncated = false;
    if (caps.features?.list && caps.features?.send) {
      try {
        const r = await cli.list();
        truncated = r.truncated;
        for (const a of r.agents) {
          if (a.kind !== 'chat') continue; // 終端機 Agent 不能用 agent send，改由下方 Host API 列出
          const projectId = projectOfWorktree(a.worktreeId, wss);
          const hostId = a.hostId === 'local' ? 'local' : a.hostId;
          out.push({
            key: `chat:${a.sessionId}`, kind: 'chat', sessionId: a.sessionId, agent: a.agent, typeLabel: typeLabel('chat', a.agent, agentNames),
            title: a.title || a.workspace || '（未命名聊天）', workspace: a.workspace, worktreeId: a.worktreeId,
            projectId, hostId, projectName: projectId ? (projName(projectId, hostId) || a.repo) : '', folder: a.worktreeId.startsWith('folder:'),
            state: a.state, updatedAt: a.updatedAt
          });
        }
      } catch (e) {
        warnings.push(`無法讀取聊天清單：${e.message}`);
      }
    }
    // 終端機 Agent：Host API agents.list（host API 1.10 可指定工作區；舊版只列目前工作區）
    if (has('agents.list') && has('terminal.sendText')) {
      const focused = await focusedWorkspaceId();
      const minor = Number(orca.api?.minor ?? 99);
      const targets = (minor >= 10
        ? wss.filter((w) => (w.hostId ?? 'local') === 'local' && (w.terminalCount === null ? w.id === focused : w.terminalCount > 0))
        : wss.filter((w) => w.id === focused)).slice(0, MAX_TERMINAL_WORKSPACES);
      if (!targets.length && focused) targets.push(wss.find((w) => w.id === focused) || { id: focused, name: '', projectId: null });
      const seen = new Set();
      for (const w of targets) {
        const res = await orca.host.call('agents.list', minor >= 10 ? { workspaceId: w.id } : undefined).catch(() => null);
        for (const a of res?.agents || []) {
          if (!a.terminalId || seen.has(a.terminalId)) continue;
          seen.add(a.terminalId);
          out.push({
            key: `term:${a.terminalId}`, kind: 'terminal', terminalId: a.terminalId, agent: a.agent || '', typeLabel: typeLabel('terminal', a.agent, agentNames),
            title: a.title || a.task?.title || w.name || '終端機 Agent', workspace: w.name || '', workspaceId: w.id,
            projectId: w.projectId || '', hostId: w.hostId ?? null, projectName: w.projectId ? projName(w.projectId, w.hostId) : '', folder: !w.projectId,
            state: a.state, updatedAt: a.stateStartedAt || 0
          });
        }
      }
    }
    out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const data = { chats: out.slice(0, 300), truncated: truncated || out.length > 300, warnings, at: now() };
    listCache = { at: now(), data };
    return data;
  }

  // ---------------------------------------------------------------- 派送
  function targetKeyOf(t) {
    if (t.kind === 'existing-chat') return `chat:${t.sessionId}`;
    if (t.kind === 'existing-terminal') return `term:${t.terminalId}`;
    return `${t.kind}:${t.agent}:${t.workspaceId}`;
  }

  /** 目標實際所在的 Orca 專案（派送前重新讀取，不信任面板傳來的名稱） */
  async function locateTarget(t, wss) {
    if (t.kind === 'new-chat' || t.kind === 'new-cli') {
      const w = wss.find((x) => x.id === t.workspaceId);
      if (!w) throw err('找不到選擇的 Orca 工作區（可能已關閉或移除），未送出。請重新選擇。', 'workspace_gone');
      return { projectId: w.projectId || '', hostId: w.hostId ?? null, workspace: w };
    }
    if (t.kind === 'existing-chat') {
      const r = await cli.list();
      const a = r.agents.find((x) => x.sessionId === lower(t.sessionId) && x.kind === 'chat');
      if (!a) throw err('找不到這個聊天（可能已關閉），未送出。請重新整理清單。', 'chat_gone');
      const w = workspaceOfWorktree(a.worktreeId, wss);
      return { projectId: projectOfWorktree(a.worktreeId, wss), hostId: a.hostId || null, chat: a, workspace: w || { name: a.workspace } };
    }
    if (t.kind === 'existing-terminal') {
      const wsId = await findWorkspaceOfTerminal(t.terminalId);
      if (!wsId) throw err('原本選的終端機 Agent 已關閉，未送出。請重新整理清單。', 'terminal_gone');
      const w = wss.find((x) => x.id === wsId);
      return { projectId: w?.projectId || '', hostId: w?.hostId ?? null, workspace: w || { id: wsId, name: '' } };
    }
    throw err('不支援的傳送對象。', 'invalid_params');
  }

  function normalizeTarget(t = {}) {
    const kind = String(t.kind || '');
    if (kind === 'new-chat') {
      if (!/^[a-z0-9-]{1,40}$/.test(String(t.agent || ''))) throw err('請選擇聊天使用的 Agent。', 'invalid_params');
      if (!t.workspaceId) throw err('請先選擇 Orca 專案與工作區。', 'invalid_params');
      return { kind, agent: t.agent, workspaceId: String(t.workspaceId) };
    }
    if (kind === 'new-cli') {
      if (!CLI_AGENTS.includes(t.agent)) throw err('只支援 Claude CLI 與 Codex CLI。', 'invalid_params');
      if (!t.workspaceId) throw err('請先選擇 Orca 專案與工作區。', 'invalid_params');
      return { kind, agent: t.agent, workspaceId: String(t.workspaceId) };
    }
    if (kind === 'existing-chat') {
      if (!/^[0-9a-f-]{36}$/i.test(String(t.sessionId || ''))) throw err('請選擇要傳送的聊天。', 'invalid_params');
      return { kind, sessionId: lower(t.sessionId) };
    }
    if (kind === 'existing-terminal') {
      if (!t.terminalId) throw err('請選擇要傳送的終端機 Agent。', 'invalid_params');
      return { kind, terminalId: String(t.terminalId) };
    }
    throw err('不支援的傳送對象。', 'invalid_params');
  }

  async function run(input) {
    const item = input.item || {};
    const itemId = Number(item.id);
    if (!Number.isInteger(itemId) || itemId <= 0) throw err('工項編號不正確。', 'invalid_params');
    const target = normalizeTarget(input.target);
    const [projects, wss] = await Promise.all([orcaProjects(), workspaces()]);
    const loc = await locateTarget(target, wss);

    // 專案保護：以 Worker 重新解析的對應為準
    const tfsProject = String(item.projectName || '').trim();
    const res = tfsProject ? await resolveMapping(tfsProject, { projects }) : { state: 'none', mapping: null };
    const expected = input.expectedProjectId ? { projectId: String(input.expectedProjectId), hostId: input.expectedHostId ?? null } : null;
    if (res.mapping && expected && res.mapping.projectId !== expected.projectId && !input.allowCrossProject) {
      throw err(`TFS 專案「${tfsProject}」的對應已變更為「${res.mapping.name}」，請確認傳送對象後再送出。`, 'mapping_changed', { data: { mapping: res.mapping } });
    }
    const want = expected || (res.mapping ? { projectId: res.mapping.projectId, hostId: res.mapping.hostId } : null);
    const wantName = want ? (projects.find((p) => p.id === want.projectId)?.name || res.mapping?.name || want.projectId) : '';
    const gotName = loc.projectId ? (projects.find((p) => p.id === loc.projectId)?.name || loc.projectId) : '（不屬於任何 Orca 專案）';
    if (want && loc.projectId !== want.projectId && !input.allowCrossProject) {
      throw err(`傳送對象屬於「${gotName}」，與這筆工項對應的 Orca 專案「${wantName}」不同，未送出。若確定要傳送到其他專案，請勾選「允許傳送到其他專案」。`, 'cross_project', { data: { expected: wantName, actual: gotName } });
    }

    const store = await readStore();
    const opts = normalizeCompose(input, store);
    const brief = await compose(item, opts);
    brief.title = `#${itemId} ${String(item.title || '').replace(/\s+/g, ' ')}`.slice(0, 60);
    let result;
    // Orca CLI / Host API 尚無聊天草稿輸入介面。關閉自動送出時回傳草稿，
    // 由面板供使用者檢查、複製；絕不以 agent send 或 launch --prompt 替代。
    if (!store.settings.autoSubmit && (target.kind === 'new-chat' || target.kind === 'existing-chat')) {
      result = { mode: target.kind, surface: 'chat', submitted: false, draft: brief.chat, workspaceName: loc.workspace.name, projectName: gotName, chatTitle: loc.chat?.title || loc.chat?.workspace || '' };
    } else if (target.kind === 'new-chat') {
      const r = await cli.launchChat({ agent: target.agent, selector: worktreeSelector(target.workspaceId), prompt: brief.chat, focus: true }).catch((e) => {
        if (e.code === 'timeout') throw err('Orca 沒有在時限內回覆建立結果，聊天可能已建立。為避免重複建立，未自動重試，請先到 Orca 確認。', 'unknown_outcome');
        throw e;
      });
      if (r.kind === 'structured' && r.sessionId && brief.title) await cli.rename(r.sessionId, brief.title);
      result = {
        mode: 'new-chat', surface: r.kind === 'structured' ? 'chat' : 'terminal', sessionId: r.sessionId, agent: target.agent,
        workspaceName: loc.workspace.name, projectName: gotName, submitted: true,
        note: r.kind === 'structured' ? '' : `Orca 改以終端機開啟${r.detail ? `（${r.detail}）` : ''}`,
        // Orca 1.4.308 實測：聊天的 prompt 回報 journaled（已收下並送出）；終端機回報 handed-to-terminal。只有明確失敗才提示
        warning: r.warning || (r.promptOutcome && /fail|refus|reject|drop|lost|not[-_ ]|unavailable/i.test(r.promptOutcome) ? `內容可能沒有送達（Orca 回報：${r.promptOutcome}），請到聊天確認` : '')
      };
    } else if (target.kind === 'new-cli') {
      const r = await launchCli({ workspaceId: target.workspaceId, agent: target.agent, text: brief.terminal });
      result = { mode: 'new-cli', surface: 'terminal', terminalId: r.terminalId, agent: target.agent, workspaceName: loc.workspace.name, projectName: gotName, submitted: false };
    } else if (target.kind === 'existing-chat') {
      const r = await cli.send(target.sessionId, brief.chat);
      if (r.status && !/accepted|queued|delivered|sent|ok/i.test(r.status)) throw err(`Orca 沒有接受這則訊息（${r.status}）。`, 'not_accepted');
      result = { mode: 'existing-chat', surface: 'chat', sessionId: target.sessionId, requestId: r.requestId, chatTitle: loc.chat.title || loc.chat.workspace, agent: loc.chat.agent, workspaceName: loc.chat.workspace, projectName: gotName, submitted: true, queued: /queue/i.test(r.delivery) };
    } else {
      await sendTerminal({ terminalId: target.terminalId, text: brief.terminal });
      result = { mode: 'existing-terminal', surface: 'terminal', terminalId: target.terminalId, workspaceName: loc.workspace.name, projectName: gotName, submitted: false };
    }

    // 記住對應與上次的派送方式（失敗不影響已完成的派送）
    if (input.remember && tfsProject && loc.projectId && (target.kind === 'new-chat' || target.kind === 'new-cli')) {
      await mappingSet({ tfsProject, projectId: loc.projectId, hostId: loc.hostId }).catch(() => {});
      result.remembered = true;
    }
    await prefsSet({
      ...(target.kind === 'new-chat' ? { kind: 'new-chat', chatAgent: target.agent }
        : target.kind === 'new-cli' ? { kind: 'new-cli', cliAgent: target.agent }
          : { kind: 'existing' }),
      task: opts.task,
      sendMode: opts.sendMode
    }).catch(() => {});
    listCache = null;
    return { ok: true, itemId, crossProject: Boolean(want && loc.projectId !== want.projectId), task: opts.task, sendMode: opts.sendMode, edited: opts.edited, ...result };
  }

  /** 防重複：同一個 requestId 只執行一次；同一工項送往同一對象進行中時拒絕，剛完成的幾秒內也不重送 */
  function dispatch(input = {}) {
    const requestId = String(input.requestId || '');
    if (!/^[A-Za-z0-9-]{8,80}$/.test(requestId)) return Promise.reject(err('缺少請求編號。', 'invalid_params'));
    if (inflight.has(requestId)) return inflight.get(requestId);
    let key;
    try { key = `${Number(input.item?.id)}|${targetKeyOf(normalizeTarget(input.target))}`; } catch (e) { return Promise.reject(e); }
    if (busyKeys.has(key)) return Promise.reject(err('同一筆工項正在傳送到這個對象，請稍候。', 'busy'));
    const last = recent.get(key);
    if (last && now() - last.at < DEDUPE_MS) return Promise.reject(err('剛剛已傳送過相同內容到這個對象；若要再傳一次，請稍候幾秒。', 'duplicate', { data: { previous: last.result } }));
    busyKeys.set(key, requestId);
    const p = run(input)
      // 準備草稿沒有送出任何內容，不列入「剛剛已傳送過」的判斷
      .then((r) => { if (typeof r.draft !== 'string') recent.set(key, { at: now(), result: r }); return r; })
      .finally(() => {
        busyKeys.delete(key);
        setTimeout(() => inflight.delete(requestId), 60000);
        for (const [k, v] of recent) if (now() - v.at > DEDUPE_MS * 4) recent.delete(k);
      });
    inflight.set(requestId, p);
    return p;
  }

  function register(handle) {
    handle('chat.capabilities', (input) => capabilities(input));
    handle('chat.resolveTarget', (input) => resolveTarget(input));
    handle('chat.listExisting', (input) => listExisting(input));
    handle('chat.dispatch', (input) => dispatch(input).catch(dispatchFailure));
    handle('chat.mapping.list', () => mappingList());
    handle('chat.mapping.set', (input) => mappingSet(input));
    handle('chat.mapping.clear', (input) => mappingClear(input));
    handle('chat.prefs.set', (input) => prefsSet(input));
    handle('chat.preview', (input) => preview(input));
    handle('chat.settings.get', () => settingsGet());
    handle('chat.settings.set', (input) => settingsSet(input));
  }

  return { capabilities, resolveTarget, resolveMapping, listExisting, dispatch, mappingList, mappingSet, mappingClear, prefsSet, preview, settingsGet, settingsSet, register };
}

/**
 * Orca 外掛橋接（1.4.309 實測）只把這些錯誤碼原樣傳給面板，其他一律變成 action_failed，錯誤的 data 也不會傳過去。
 * 派送失敗時面板要依原因處理（聊天已關閉→重新整理清單、對應已變更→重新解析、跨專案→顯示允許勾選），
 * 所以 Orca 不認得的錯誤碼改以結果 { ok: false, dispatchError: { code, message, data } } 回傳，面板收到後還原成錯誤（v1.8.0 修正）。
 */
export const ORCA_BRIDGE_CODES = new Set(['invalid_request', 'invalid_params', 'unknown_method', 'capability_denied', 'consent_required', 'not_permitted', 'rate_limited', 'unavailable', 'action_failed', 'cancelled', 'timeout', 'conflict', 'too_large']);
export function dispatchFailure(e) {
  const code = typeof e?.code === 'string' ? e.code : '';
  if (!code || ORCA_BRIDGE_CODES.has(code)) throw e;
  let data;
  try { data = e.data === undefined ? undefined : JSON.parse(JSON.stringify(e.data)); } catch { data = undefined; }
  return { ok: false, dispatchError: { code: code.slice(0, 64), message: String(e.message || e).slice(0, 4000), ...(data === undefined ? {} : { data }) } };
}

export { CliError };

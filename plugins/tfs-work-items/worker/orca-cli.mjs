// Orca 官方 CLI（orca.exe）通訊：建立聊天、列出聊天、傳送訊息。
//
// 為什麼用 CLI：Orca 外掛 Host API（1.10）沒有聊天相關方法；agent.launch 只能開終端機（Host 端固定
// surface: 'terminal'），也沒有列出或傳訊息給聊天的方法。Orca CLI 提供官方支援的指令：
//   orca agent installed --json                 已安裝、可啟動的 Agent（含 Orca 預設 Agent）
//   orca agent list --json                      聊天與終端機 Agent，含 Orca Session ID、所屬工作區
//   orca agent launch --surface chat --json     在指定工作區開新的聊天（--prompt 由 Orca 在就緒後送出）
//   orca agent send <id> <text> --json          傳訊息給既有聊天（終端機 Agent 會被拒絕）
//   orca chat rename --session <id> --name ...  聊天改名（選用）
// 同 repo 的 TFS PR 外掛已在 Orca 1.4.305 驗證過同一組指令與回傳格式；本外掛在 1.4.308 重新確認。
//
// 安全：以 execFile 執行（不經過 shell）、參數固定、限制並行數、逾時與輸出大小；不傳遞外掛自身的終端機識別。
// 不使用 --retry-launch：建立聊天的回覆遺失時不自動重試（避免重複建立），改請使用者到 Orca 確認。
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 已實際驗證的 Orca 版本（低於此版本只提示，仍以功能偵測為準） */
export const CLI_VERIFIED = '1.4.308';
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

export class CliError extends Error {
  constructor(message, code = 'action_failed', data) {
    super(message);
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

export function versionBelow(a, b) {
  const x = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const y = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
}

/**
 * 找 orca.exe：外掛 Worker 拿不到 ORCA_CLI_COMMAND，先找 Orca 執行檔旁邊的 resources/bin。
 * TFS_WORK_ITEMS_FAKE_ORCA_CLI（只接受 .mjs）供自動化測試指定模擬 CLI，以 Node 執行。
 */
export function resolveCli(env = process.env, exists = existsSync, execPath = process.execPath) {
  const fake = env.TFS_WORK_ITEMS_FAKE_ORCA_CLI;
  if (fake && /\.mjs$/i.test(fake) && exists(fake)) return { file: execPath, prefix: [fake], fake: true };
  const candidates = [
    env.ORCA_CLI_COMMAND,
    join(dirname(execPath), 'resources', 'bin', 'orca.exe'),
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe') : ''
  ];
  const file = candidates.find((c) => Boolean(c) && /\.exe$/i.test(c) && exists(c));
  return file ? { file, prefix: [], fake: false } : null;
}

const decoder = new TextDecoder('utf-8', { fatal: false });
export function defaultExec(file, args, timeoutMs, options = {}) {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { windowsHide: true, shell: false, timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, encoding: 'buffer', cwd: options.cwd, env: options.env }, (error, stdout, stderr) => {
        const out = decoder.decode(stdout || Buffer.alloc(0)).replace(/^﻿/, '');
        const err = decoder.decode(stderr || Buffer.alloc(0));
        const tooLarge = Boolean(error) && (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || /maxBuffer/i.test(String(error.message)));
        resolve({ code: error ? (tooLarge ? 'too_large' : error.killed ? 'timeout' : (error.code ?? 'error')) : 0, stdout: out, stderr: err.slice(0, 2000) });
      });
    } catch (e) {
      resolve({ code: e?.code === 'ENOENT' ? 'ENOENT' : 'spawn_failed', stdout: '', stderr: String(e?.message || '').slice(0, 500) });
    }
  });
}

function createLimiter(n) {
  let active = 0;
  const waiting = [];
  const next = () => { if (active < n && waiting.length) { active++; waiting.shift()(); } };
  return (fn) => new Promise((resolve, reject) => {
    waiting.push(() => { Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; next(); }); });
    next();
  });
}

/** stdout 的 JSON：整段，或第一行是 JSON 物件的那一行 */
function parseEnvelope(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  try { return JSON.parse(t); } catch { /* 逐行找 */ }
  for (const line of t.split(/\r?\n/)) {
    if (line.trim().startsWith('{')) { try { return JSON.parse(line); } catch { /* next */ } }
  }
  return null;
}

const str = (v, max = 300) => (typeof v === 'string' ? v : v == null ? '' : String(v)).slice(0, max);

export function createOrcaCli({ exec = defaultExec, env = process.env, execPath = process.execPath, concurrency = 3, now = Date.now } = {}) {
  const limit = createLimiter(concurrency);
  // Worker 自己的終端機識別不能傳給 CLI（聊天指令不需要；也避免借用別的終端機身分）
  const childEnv = () => {
    const e = { ...env };
    for (const k of ['ORCA_TERMINAL_HANDLE', 'ORCA_SESSION_ID', 'ORCA_PANE_KEY', 'ORCA_AGENT_SESSION_ID', 'ORCA_AGENT_SESSION_SPAWN_TOKEN']) delete e[k];
    return e;
  };
  const cwd = () => {
    const d = join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'orca-tfs-work-items', 'cli');
    try { mkdirSync(d, { recursive: true }); return d; } catch { return undefined; }
  };
  const locate = () => resolveCli(env, existsSync, execPath);

  async function call(args, timeoutMs = 30000) {
    const cli = locate();
    const command = args.slice(0, 2).join(' ');
    if (!cli) throw new CliError('找不到 Orca CLI（orca.exe），無法使用聊天功能。', 'no_cli');
    const r = await limit(() => exec(cli.file, [...cli.prefix, ...args, '--json'], timeoutMs, { cwd: cwd(), env: childEnv() }));
    if (r.code === 'ENOENT' || r.code === 'spawn_failed') throw new CliError(`無法執行 Orca CLI（${r.code}）。`, 'no_cli');
    if (r.code === 'too_large') throw new CliError(`Orca CLI 回傳內容過大：${command}`, 'output_too_large');
    if (r.code === 'timeout') throw new CliError(`Orca CLI 逾時：${command}`, 'timeout');
    const json = parseEnvelope(r.stdout);
    if (!json || typeof json !== 'object' || typeof json.ok !== 'boolean') {
      throw new CliError(`Orca CLI 回傳格式無法解析：${command}${r.stderr ? `（${r.stderr.slice(0, 200)}）` : ''}`, 'invalid_json');
    }
    if (!json.ok) {
      throw new CliError(str(json.error?.message || r.stderr || 'Orca CLI 失敗', 400), str(json.error?.code || 'cli_failed', 80), json.error?.data);
    }
    return json.result ?? null;
  }

  async function text(args, timeoutMs = 15000) {
    const cli = locate();
    if (!cli) return '';
    try {
      const r = await limit(() => exec(cli.file, [...cli.prefix, ...args], timeoutMs, { cwd: cwd(), env: childEnv() }));
      return r.code === 'timeout' ? '' : `${r.stdout}\n${r.stderr}`;
    } catch {
      return '';
    }
  }

  // ---------------------------------------------------------------- 指令
  async function installed() {
    const r = await call(['agent', 'installed'], 30000);
    if (!Array.isArray(r?.agents)) throw new CliError('Agent 清單格式不正確。', 'invalid_format');
    return r.agents
      .filter((a) => typeof a?.id === 'string' && AGENT_ID.test(a.id))
      .map((a) => ({ id: a.id, name: str(a.name || a.id, 60), default: a.default === true }));
  }

  /** 聊天與終端機 Agent（只取顯示需要的欄位，不保留對話內容） */
  async function list() {
    const r = await call(['agent', 'list'], 30000);
    if (!Array.isArray(r?.agents)) throw new CliError('聊天清單格式不正確。', 'invalid_format');
    const agents = r.agents
      .filter((a) => a && UUID.test(String(a.orcaSessionId || '')))
      .map((a) => ({
        sessionId: String(a.orcaSessionId).toLowerCase(),
        kind: a.kind === 'chat' ? 'chat' : 'terminal',
        agent: str(a.agent, 40),
        state: str(a.state, 20),
        worktreeId: str(a.worktreeId, 600),
        workspace: str(a.workspace, 120),
        repo: str(a.repo, 120),
        hostId: str(a.hostId || 'local', 120),
        title: str(a.title, 160),
        updatedAt: Number(a.updatedAt) || 0
      }));
    return { agents, truncated: r.truncated === true };
  }

  /**
   * 開新的聊天。selector 是 CLI 的 --worktree 選擇器（見 worktreeSelector）。
   * 回傳 { kind: 'structured'|'terminal', sessionId, handle, worktreeId, detail, promptOutcome, warning }。
   */
  async function launchChat({ agent, selector, prompt, focus = true }) {
    if (!AGENT_ID.test(String(agent || ''))) throw new CliError('Agent 名稱不正確。', 'invalid_params');
    if (!selector) throw new CliError('沒有指定工作區。', 'invalid_params');
    const args = ['agent', 'launch', '--agent', agent, '--worktree', selector, '--surface', 'chat'];
    if (prompt) args.push('--prompt', prompt);
    if (focus) args.push('--focus');
    const r = await call(args, 90000);
    const sessionId = String(r?.outcome?.sessionId ?? '').toLowerCase();
    return {
      kind: r?.outcome?.kind === 'structured' ? 'structured' : str(r?.outcome?.kind, 30),
      sessionId: UUID.test(sessionId) ? sessionId : '',
      handle: str(r?.outcome?.handle, 200),
      worktreeId: str(r?.worktreeId, 600),
      detail: str(r?.receipt?.detail, 300),
      promptOutcome: str(r?.prompt?.outcome, 60),
      warning: str(r?.warning, 300)
    };
  }

  /** 傳訊息給既有聊天；Orca 回覆 accepted 代表聊天已收下（忙碌時排在目前回合之後） */
  async function send(sessionId, message) {
    const id = String(sessionId || '').toLowerCase();
    if (!UUID.test(id)) throw new CliError('聊天 ID 格式不正確。', 'invalid_params');
    const r = await call(['agent', 'send', `orca_session_id:${id}`, String(message)], 60000);
    const rec = r?.receipt || {};
    const requestId = String(rec.requestId ?? r?.mutation?.requestId ?? '').toLowerCase();
    return { status: str(r?.status, 40), requestId: UUID.test(requestId) ? requestId : '', delivery: str(rec.delivery, 60) };
  }

  async function rename(sessionId, name) {
    try {
      const r = await call(['chat', 'rename', '--session', String(sessionId), '--name', String(name).slice(0, 120)], 20000);
      return r?.applied !== false;
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------- 功能偵測（只讀說明文字，沒有副作用）
  let caps = null;
  async function probe() {
    const cli = locate();
    const features = { installed: false, list: false, launchChat: false, send: false, rename: false };
    let version = '';
    if (cli) {
      version = /\d+\.\d+\.\d+/.exec(await text(['--version']))?.[0] ?? '';
      const [launchHelp, sendHelp, listHelp, installedHelp, renameHelp] = await Promise.all(
        [['agent', 'launch'], ['agent', 'send'], ['agent', 'list'], ['agent', 'installed'], ['chat', 'rename']].map((c) => text([...c, '--help']))
      );
      const usage = (help, cmd) => new RegExp(`Usage: orca ${cmd.replace(' ', '\\s+')}`).test(help);
      features.launchChat = usage(launchHelp, 'agent launch') && /--surface\s+chat\|terminal|--surface <?chat/.test(launchHelp) && /--worktree/.test(launchHelp) && /--prompt/.test(launchHelp);
      features.send = usage(sendHelp, 'agent send');
      features.list = usage(listHelp, 'agent list');
      features.installed = usage(installedHelp, 'agent installed');
      features.rename = usage(renameHelp, 'chat rename') && /--session/.test(renameHelp);
    }
    const missing = [];
    if (!features.launchChat) missing.push('建立聊天（agent launch --surface chat）');
    if (!features.list) missing.push('聊天清單（agent list）');
    if (!features.send) missing.push('傳送訊息（agent send）');
    const below = Boolean(version) && versionBelow(version, CLI_VERIFIED);
    return {
      cli: Boolean(cli),
      fake: Boolean(cli?.fake),
      version,
      verified: CLI_VERIFIED,
      belowVerified: below,
      features,
      missing,
      checkedAt: new Date(now()).toISOString(),
      message: !cli
        ? '找不到 Orca CLI（orca.exe），只能使用終端機 Agent 派送。'
        : missing.length
          ? `Orca CLI 缺少：${missing.join('、')}。請更新 Orca；終端機 Agent 派送不受影響。`
          : below ? `Orca ${version} 低於已驗證的 ${CLI_VERIFIED}；功能偵測通過，建議更新。` : ''
    };
  }
  function capabilities(force = false) {
    if (force || !caps) {
      const p = probe();
      caps = p;
      p.catch(() => { if (caps === p) caps = null; });
    }
    return caps;
  }

  return { call, installed, list, launchChat, send, rename, capabilities, locate };
}

/**
 * Host API workspace.list 的 id → CLI --worktree 選擇器。
 * Orca 的 Host 端以同樣規則轉換（identity: 原樣、資料夾工作區 folder: 原樣、其他加上 id:）。
 */
export function worktreeSelector(workspaceId) {
  const id = String(workspaceId || '').trim();
  if (!id) return '';
  if (id.startsWith('identity:') || id.startsWith('folder:')) return id;
  return `id:${id}`;
}

/** CLI agent list 的 worktreeId（`<repoId>::<path>`）→ Host API 的專案 ID（repoId）；資料夾工作區沒有專案 */
export function projectIdOfWorktree(worktreeId) {
  const id = String(worktreeId || '');
  if (!id || id.startsWith('folder:')) return '';
  const at = id.indexOf('::');
  return at > 0 ? id.slice(0, at) : '';
}

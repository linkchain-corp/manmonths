import { execFile } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'

/**
 * v0.7.2 Orca CLI communication module. Every Orca CLI call of the plugin goes through here: locating orca.exe,
 * running it with execFile (never a shell), bounded concurrency, timeouts, output size, UTF-8 decoding and JSON
 * parsing, and feature detection. Callers get typed results or a CliError with a stable code.
 *
 * Only commands, arguments and result formats verified in ORCA-BOT-COMMUNICATION-POC(-PHASE2).md on Orca 1.4.305 are
 * used: bot list / bot chats / worktree ps / agent launch (--surface chat, --retry-launch) / agent send
 * (--retry-request) / agent wait / agent read / agent show / agent models / chat rename. `orchestration send` is never
 * used here: it needs a sender terminal the worker does not have.
 */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** The Orca version the CLI channel was verified on (PoC phases 1 and 2). Recommended, never the only check. */
export const CLI_RECOMMENDED = '1.4.305'
/** `--retry-launch` operation IDs as Orca issues them: `<ms>-<32 hex>` (PoC phase 2 §4). */
export const OPERATION_ID = /^\d{13}-[0-9a-f]{32}$/
export const newOperationId = (now = Date.now()) => now + '-' + randomBytes(16).toString('hex')
/** `agent read --limit` range (PoC phase 2 §7). */
export const READ_LIMIT_MAX = 100
/** `agent wait --timeout` upper bound in seconds (PoC phase 2 §1.1). */
export const WAIT_MAX_SECONDS = 600
/** Largest stdout accepted from one call (61 KB replies were verified; this leaves ample room). */
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024

export class CliError extends Error {
  constructor(message: string, readonly code: string, readonly data?: any) { super(message) }
}
export type ExecResult = { code: number | string; stdout: string; stderr: string; tooLarge?: boolean }
export type Exec = (file: string, args: string[], timeoutMs: number, options?: { cwd?: string; env?: NodeJS.ProcessEnv }) => Promise<ExecResult>

export function versionBelow(a: string, b: string): boolean {
  const x = a.split('.').map(n => parseInt(n, 10) || 0), y = b.split('.').map(n => parseInt(n, 10) || 0)
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0)
  return false
}

/** The plugin worker does not get ORCA_CLI_COMMAND; find this Orca's own CLI next to its executable first. */
export function resolveCli(env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = existsSync, execPath = process.execPath): string | null {
  const candidates = [env.ORCA_CLI_COMMAND, join(dirname(execPath), 'resources', 'bin', 'orca.exe'), env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe') : '']
  return candidates.find(c => !!c && exists(c)) ?? null
}
/** A fixed working directory for every CLI call (`--retry-launch` must be re-issued "from the same directory"). */
export const cliWorkDir = (env: NodeJS.ProcessEnv = process.env) => join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Orca-TFSPR')

const decoder = new TextDecoder('utf-8', { fatal: false })
/** execFile without a shell; stdout decoded as UTF-8 (繁體中文 safe), BOM removed, size bounded. */
export const defaultExec: Exec = (file, args, timeoutMs, options = {}) => new Promise(resolve => {
  try {
    execFile(file, args, { windowsHide: true, shell: false, timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, encoding: 'buffer', cwd: options.cwd, env: options.env }, (error: any, stdout: any, stderr: any) => {
      const out = decoder.decode(stdout || Buffer.alloc(0)).replace(/^﻿/, ''), err = decoder.decode(stderr || Buffer.alloc(0))
      const tooLarge = !!error && (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || /maxBuffer/i.test(String(error.message)))
      resolve({ code: error ? (tooLarge ? 'too_large' : error.killed ? 'timeout' : (error.code ?? 'error')) : 0, stdout: out, stderr: err.slice(0, 2000), tooLarge })
    })
  } catch (e: any) { resolve({ code: e?.code === 'ENOENT' ? 'ENOENT' : 'spawn_failed', stdout: '', stderr: String(e?.message || '').slice(0, 500) }) }
})

/** Counting semaphore: at most `n` CLI processes at once, so tracking many reviews never piles up processes. */
export function createLimiter(n: number) {
  let active = 0
  const waiting: (() => void)[] = []
  const next = () => { if (active < n && waiting.length) { active++; waiting.shift()!() } }
  return {
    run<T>(fn: () => Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => { waiting.push(() => { fn().then(resolve, reject).finally(() => { active--; next() }) }); next() })
    },
    get active() { return active }, get waiting() { return waiting.length },
  }
}

/** One parsed CLI answer. `ok` is Orca's own verdict; `json` the whole envelope. Exit codes are never trusted alone. */
export type CliAnswer = { ok: boolean; json: any; result: any; error: { code: string; message: string; data?: any } | null; exit: number | string }

export type Bot = { id: string; name: string; paused: boolean; agent?: string }
/** v0.9.0 `pending`: a `question` entry the chat still waits on (Orca 1.4.311 shows an unanswered AskUserQuestion so). */
export type ReadEntry = { kind: string; role: string; text: string; pending?: boolean }
export type Place = { state: string; worktreeId: string; agent: string; workspace: string }
export type BotChat = { id: string; title: string; home: boolean; closed: boolean; at: number }
export type Capabilities = {
  ok: boolean; cli: boolean; version: string; recommended: string; belowRecommended: boolean
  features: Record<'launch' | 'surfaceChat' | 'retryLaunch' | 'send' | 'retryRequest' | 'wait' | 'read' | 'show' | 'models' | 'rename' | 'botList' | 'botChats' | 'worktreePs' | 'botChatsAll' | 'chatOpen', boolean>
  missing: string[]; checkedAt: string; message: string
  /** Set after the first real launch: Orca kept the operation ID the plugin generated (PoC phase 2 §4, not documented). */
  operationIdVerified: boolean | null
}
const FEATURE_TEXT: Record<string, string> = { launch: '建立 Chat（agent launch）', surfaceChat: '指定 Chat 介面（--surface chat）', retryLaunch: '建立 Chat 防重（--retry-launch）', send: '送出訊息（agent send）', retryRequest: '送出防重（--retry-request）', wait: '等待回合（agent wait）', read: '讀取 Chat（agent read）', show: 'Chat 狀態（agent show）', models: 'Model 清單（agent models）', rename: 'Chat 改名（chat rename）', botList: 'Bot 清單（bot list）', botChats: 'Bot Chat 清單（bot chats）', worktreePs: '工作區清單（worktree ps）', botChatsAll: '列出已關閉 Chat（bot chats --all）', chatOpen: '重新顯示 Chat 頁籤（bot chats open）' }
/** Features without which the CLI channel is not used at all (models and rename are optional). */
const REQUIRED = ['launch', 'surfaceChat', 'retryLaunch', 'send', 'retryRequest', 'wait', 'read', 'show', 'botList', 'botChats', 'worktreePs']

export function createOrcaCli(options: { exec?: Exec; env?: NodeJS.ProcessEnv; execPath?: string; concurrency?: number; now?: () => number } = {}) {
  const run = options.exec ?? defaultExec
  const env = options.env ?? process.env
  const now = options.now ?? Date.now
  const limiter = createLimiter(options.concurrency ?? 4)
  // The worker's own identity variables never reach the CLI: the agent commands need none (PoC §9), and an inherited
  // terminal handle must never be borrowed.
  const childEnv = () => { const e: NodeJS.ProcessEnv = { ...env }; for (const k of ['ORCA_TERMINAL_HANDLE', 'ORCA_SESSION_ID', 'ORCA_PANE_KEY']) delete e[k]; return e }
  const cwd = () => { const d = cliWorkDir(env); try { mkdirSync(d, { recursive: true }); return d } catch { return undefined } }
  const path = () => resolveCli(env, existsSync, options.execPath ?? process.execPath)
  const stats = { calls: 0, failures: 0, timeouts: 0, invalidJson: 0, tooLarge: 0, lastError: null as null | { at: string; command: string; code: string } }
  const note = (command: string, code: string) => { stats.failures++; stats.lastError = { at: new Date(now()).toISOString(), command, code } }

  /** The JSON envelope of stdout: the whole text, or the first line that is a JSON object. */
  const parse = (text: string): any => {
    const t = text.trim()
    if (!t) return null
    try { return JSON.parse(t) } catch {}
    for (const line of t.split(/\r?\n/)) if (line.trim().startsWith('{')) try { return JSON.parse(line) } catch {}
    return null
  }
  /**
   * Runs `orca <args> --json`. Throws CliError for: no CLI (no_cli), timeout, too much output (output_too_large),
   * output that is not JSON (invalid_json). An Orca error envelope (ok:false) is returned, not thrown: callers decide.
   */
  async function call(args: string[], timeoutMs = 30000): Promise<CliAnswer> {
    const file = path()
    const command = args.slice(0, 2).join(' ')
    if (!file) { note(command, 'no_cli'); throw new CliError('找不到 Orca CLI（orca.exe）。', 'no_cli') }
    stats.calls++
    const r = await limiter.run(() => run(file, [...args, '--json'], timeoutMs, { cwd: cwd(), env: childEnv() }))
    if (r.code === 'ENOENT' || r.code === 'spawn_failed') { note(command, 'no_cli'); throw new CliError('無法執行 Orca CLI（' + r.code + '）。', 'no_cli') }
    if (r.tooLarge || r.code === 'too_large') { stats.tooLarge++; note(command, 'output_too_large'); throw new CliError('Orca CLI 回傳內容過大：' + command, 'output_too_large') }
    if (r.code === 'timeout') { stats.timeouts++; note(command, 'timeout'); throw new CliError('Orca CLI 逾時：' + command, 'timeout') }
    const json = parse(r.stdout)
    if (!json || typeof json !== 'object' || typeof json.ok !== 'boolean') { stats.invalidJson++; note(command, 'invalid_json'); throw new CliError('Orca CLI 回傳格式無法解析：' + command, 'invalid_json') }
    const error = json.ok ? null : { code: String(json.error?.code || 'cli_failed').slice(0, 80), message: String(json.error?.message || r.stderr || 'Orca CLI 失敗').slice(0, 400), data: json.error?.data }
    if (error) note(command, error.code)
    return { ok: json.ok, json, result: json.result ?? null, error, exit: r.code }
  }
  /** call() that throws Orca's own error as a CliError. */
  async function must(args: string[], timeoutMs?: number) {
    const a = await call(args, timeoutMs)
    if (!a.ok) throw new CliError(a.error!.message, a.error!.code, a.error!.data)
    return a.result
  }
  /** Plain text of `orca <args>` (help pages, --version), or '' when it cannot run. Never throws. */
  async function text(args: string[], timeoutMs = 15000): Promise<string> {
    const file = path()
    if (!file) return ''
    try { const r = await limiter.run(() => run(file, args, timeoutMs, { cwd: cwd(), env: childEnv() })); return r.code === 'timeout' ? '' : r.stdout + '\n' + r.stderr } catch { return '' }
  }

  // ---- Typed commands ------------------------------------------------------------------------------------------
  async function bots(): Promise<Bot[]> {
    const r = await must(['bot', 'list'])
    if (!Array.isArray(r?.bots)) throw new CliError('Bot 清單格式不正確。', 'invalid_format')
    return r.bots.filter((b: any) => UUID.test(String(b?.id)) && typeof b?.name === 'string').map((b: any) => ({ id: String(b.id).toLowerCase(), name: String(b.name), paused: b.paused === true, ...(typeof b.agent === 'string' && b.agent ? { agent: b.agent } : {}) }))
  }
  /**
   * `result.bot` is the name Orca resolved the ID to (PoC phase 2 §11), used to cross-check the Bot. v0.9.0 `all`: closed
   * chats too (`--all`; Orca hides chats it closed once finished or quiet, which `agent send` still continues).
   */
  async function botChats(botId: string, all = false): Promise<{ bot: string; chats: BotChat[] }> {
    const r = await must(['bot', 'chats', '--bot', botId, ...(all ? ['--all'] : [])])
    if (!Array.isArray(r?.chats)) throw new CliError('Bot Chat 清單格式不正確。', 'invalid_format')
    return { bot: String(r.bot ?? ''), chats: r.chats.filter((c: any) => UUID.test(String(c?.id))).map((c: any) => ({ id: String(c.id).toLowerCase(), title: String(c.title ?? ''), home: c.home === true, closed: c.closed === true, at: Number(c.lastActivityAt) || 0 })) }
  }
  async function worktrees(): Promise<{ list: any[]; truncated: boolean }> {
    const r = await must(['worktree', 'ps', '--limit', '500'])
    if (!Array.isArray(r?.worktrees)) throw new CliError('工作區清單格式不正確。', 'invalid_format')
    return { list: r.worktrees, truncated: r.truncated === true }
  }
  /** Launches a chat without a prompt (PoC §7: a prompt at launch gives no request ID to track). */
  async function launch(o: { agent: string; worktreeId: string; operationId: string; model?: string; effort?: string }) {
    if (!OPERATION_ID.test(o.operationId)) throw new CliError('operationId 格式不正確。', 'invalid_operation')
    const args = ['agent', 'launch', '--agent', o.agent, '--worktree', o.worktreeId, '--surface', 'chat', '--retry-launch', o.operationId]
    if (o.model) { args.push('--model', o.model); if (o.effort) args.push('--effort', o.effort) }
    const a = await call(args, 90000)
    if (!a.ok) return { ok: false as const, error: a.error! }
    const r = a.result, sessionId = String(r?.outcome?.sessionId ?? '').toLowerCase()
    return { ok: true as const, kind: String(r?.outcome?.kind ?? ''), sessionId: UUID.test(sessionId) ? sessionId : '', worktreeId: String(r?.worktreeId ?? ''), operationId: String(r?.operationId ?? '') }
  }
  /** Sends one message; `retryRequest` replays an earlier send (never sends twice, PoC phase 2 §5). */
  async function send(sessionId: string, textValue: string, retryRequest?: string) {
    const args = ['agent', 'send', 'orca_session_id:' + sessionId, textValue]
    if (retryRequest) args.push('--retry-request', retryRequest)
    const a = await call(args, 60000)
    if (!a.ok) return { ok: false as const, error: a.error! }
    const rec = a.result?.receipt, requestId = String(rec?.requestId ?? a.result?.mutation?.requestId ?? '').toLowerCase()
    return { ok: true as const, status: String(a.result?.status ?? ''), requestId: UUID.test(requestId) ? requestId : '', sessionId: String(rec?.orcaSessionId ?? '').toLowerCase(), delivery: String(rec?.delivery ?? ''), replayed: a.result?.mutation?.replayed === true }
  }
  /** `agent wait`: done / shared / timed_out / unproven / fenced / refused. Exit code 2 (timed_out) is not a failure. */
  async function wait(requestId: string, seconds: number) {
    const s = Math.max(1, Math.min(WAIT_MAX_SECONDS, Math.floor(seconds)))
    const a = await call(['agent', 'wait', requestId, '--timeout', String(s)], (s + 30) * 1000)
    if (!a.ok) return { ok: false as const, error: a.error! }
    const r = a.result
    return { ok: true as const, status: String(r?.status ?? ''), outcome: String(r?.outcome ?? ''), turn: String(r?.turn ?? ''), reason: String(r?.reason ?? r?.stage ?? ''), sessionId: String(r?.orcaSessionId ?? '').toLowerCase() }
  }
  /** `agent read`: newest `limit` entries (1–100). `state` only when Orca reports one ('working' = unfinished turn). */
  async function read(sessionId: string, limit = 20) {
    const n = Math.max(1, Math.min(READ_LIMIT_MAX, Math.floor(limit)))
    const a = await call(['agent', 'read', 'orca_session_id:' + sessionId, '--limit', String(n)], 60000)
    if (!a.ok) return { ok: false as const, error: a.error! }
    const r = a.result
    if (!Array.isArray(r?.entries)) throw new CliError('Chat 內容格式不正確。', 'invalid_format')
    return { ok: true as const, state: typeof r.state === 'string' ? r.state : '', limited: r.limited === true, agent: String(r.agent ?? ''), entries: (r.entries as any[]).map((e: any): ReadEntry => ({ kind: String(e?.kind ?? ''), role: String(e?.role ?? ''), text: typeof e?.text === 'string' ? e.text : '', ...(typeof e?.pending === 'boolean' ? { pending: e.pending } : {}) })) }
  }
  async function show(sessionId: string) {
    const a = await call(['agent', 'show', 'orca_session_id:' + sessionId], 30000)
    if (!a.ok) return { ok: false as const, error: a.error! }
    const places: any[] = Array.isArray(a.result?.places) ? a.result.places : []
    return { ok: true as const, places: places.map((p: any): Place => ({ state: String(p?.state ?? ''), worktreeId: String(p?.worktreeId ?? ''), agent: String(p?.agent ?? ''), workspace: String(p?.workspace ?? '') })) }
  }
  async function models(agent: string, worktreeId?: string): Promise<{ id: string; label: string; isDefault: boolean; efforts: string[]; defaultEffort: string }[]> {
    const r = await must(['agent', 'models', '--agent', agent, ...(worktreeId ? ['--worktree', worktreeId] : [])], 60000)
    if (!Array.isArray(r?.models)) throw new CliError('Model 清單格式不正確。', 'invalid_format')
    return r.models.filter((m: any) => typeof m?.id === 'string' && m.id).map((m: any) => ({ id: m.id, label: String(m.label || m.id), isDefault: m.isDefault === true, efforts: Array.isArray(m.efforts) ? m.efforts.map((e: any) => String(e?.value ?? '')).filter(Boolean) : [], defaultEffort: String(m.defaultEffort || '') }))
  }
  async function rename(sessionId: string, name: string) { const a = await call(['chat', 'rename', '--session', sessionId, '--name', name.slice(0, 120)], 20000); return a.ok && a.result?.applied === true }
  async function openChat(botId: string, chatId: string) { return must(['bot', 'chats', 'open', chatId, '--bot', botId, '--focus']) }
  /**
   * v0.9.1 gives a chat its tab in the Bot's Home again WITHOUT --focus: the tab is added, the active tab and the
   * person's focus stay as they are (Orca 1.4.311 answers `focused: false`; verified on a real Bot, 2026-12-17). Used
   * only for a continued review chat; `focused: true` in an answer is reported, never requested.
   */
  async function openChatQuiet(botId: string, chatId: string) {
    const r = await must(['bot', 'chats', 'open', chatId, '--bot', botId], 20000)
    return { sessionId: String(r?.sessionId ?? r?.chatId ?? '').toLowerCase(), focused: r?.focused === true }
  }

  // ---- Feature detection (no side effects): help pages and list formats, re-run when the Orca version changes --------
  let caps: Promise<Capabilities> | null = null, capsVersion = ''
  let operationIdVerified: boolean | null = null
  async function probe(): Promise<Capabilities> {
    const features: Capabilities['features'] = { launch: false, surfaceChat: false, retryLaunch: false, send: false, retryRequest: false, wait: false, read: false, show: false, models: false, rename: false, botList: false, botChats: false, worktreePs: false, botChatsAll: false, chatOpen: false }
    const file = path()
    let version = ''
    if (file) {
      version = /\d+\.\d+\.\d+/.exec(await text(['--version']))?.[0] ?? ''
      const [launchHelp, sendHelp, waitHelp, readHelp, showHelp, modelsHelp, renameHelp, chatsHelp, openHelp] = await Promise.all([['agent', 'launch'], ['agent', 'send'], ['agent', 'wait'], ['agent', 'read'], ['agent', 'show'], ['agent', 'models'], ['chat', 'rename'], ['bot', 'chats'], ['bot', 'chats', 'open']].map(c => text([...c, '--help'])))
      const usage = (help: string, cmd: string) => new RegExp('Usage: orca ' + cmd.replace(' ', '\\s+')).test(help)
      features.launch = usage(launchHelp, 'agent launch'); features.surfaceChat = /--surface\s+chat\|terminal|--surface <?chat/.test(launchHelp); features.retryLaunch = /--retry-launch/.test(launchHelp)
      features.send = usage(sendHelp, 'agent send'); features.retryRequest = /--retry-request/.test(sendHelp)
      features.wait = usage(waitHelp, 'agent wait'); features.read = usage(readHelp, 'agent read') && /--limit/.test(readHelp); features.show = usage(showHelp, 'agent show')
      features.models = usage(modelsHelp, 'agent models'); features.rename = usage(renameHelp, 'chat rename') && /--session/.test(renameHelp)
      features.botChats = usage(chatsHelp, 'bot chats')
      // v0.9.0 optional: without it a review never continues an earlier chat (a closed one could not be verified).
      features.botChatsAll = features.botChats && /--all/.test(chatsHelp)
      // v0.9.1 optional: re-showing a continued chat's tab. Only an Orca whose help offers --focus as an option (so leaving
      // it out means "no focus") is used; otherwise the review simply continues in the background.
      features.chatOpen = /Usage: orca bot chats open/.test(openHelp) && /--focus/.test(openHelp)
      try { const b = await call(['bot', 'list'], 20000); features.botList = b.ok && Array.isArray(b.result?.bots) && b.result.bots.every((x: any) => 'id' in x && 'name' in x && 'agent' in x && 'paused' in x) } catch {}
      try { const w = await call(['worktree', 'ps', '--limit', '1'], 20000); features.worktreePs = w.ok && Array.isArray(w.result?.worktrees) } catch {}
    }
    const missing = REQUIRED.filter(k => !(features as any)[k]).map(k => FEATURE_TEXT[k])
    const ok = !!file && !missing.length && operationIdVerified !== false
    const below = !!version && versionBelow(version, CLI_RECOMMENDED)
    const message = !file ? '找不到 Orca CLI（orca.exe），無法派送審核。' : operationIdVerified === false ? '這個 Orca 版本沒有保留外掛指定的建立 Chat 防重編號（--retry-launch），已停用新版派送，避免重複建立 Chat。請更新 Orca 或回報問題。' : missing.length ? 'Orca CLI 缺少新版審核派送需要的功能：' + missing.join('、') + '。請更新 Orca（建議 ' + CLI_RECOMMENDED + ' 以上）；TFS 查詢不受影響。' : below ? 'Orca ' + version + ' 低於已驗證的 ' + CLI_RECOMMENDED + '；功能偵測通過，仍可派送，建議更新。' : ''
    capsVersion = version
    return { ok, cli: !!file, version, recommended: CLI_RECOMMENDED, belowRecommended: below, features, missing, checkedAt: new Date(now()).toISOString(), message, operationIdVerified }
  }
  /** Cached per worker; `force` probes again (an Orca update restarts the worker, and the panel can ask). */
  function capabilities(force = false): Promise<Capabilities> {
    if (force || !caps) { const p = probe(); caps = p; p.catch(() => { if (caps === p) caps = null }) }
    return caps!
  }
  /** Records what the first real launch showed about caller-made operation IDs; a mismatch disables new launches. */
  function verifyOperationId(sent: string, returned: string) {
    const okNow = !!returned && returned === sent
    if (operationIdVerified !== false) operationIdVerified = okNow
    if (!okNow) caps = null
    return okNow
  }
  return { call, must, text, bots, botChats, worktrees, launch, send, wait, read, show, models, rename, openChat, openChatQuiet, capabilities, verifyOperationId, path, get stats() { return { ...stats, active: limiter.active, waiting: limiter.waiting } }, get version() { return capsVersion } }
}
export type OrcaCli = ReturnType<typeof createOrcaCli>

/**
 * The Bot a task is sent to, resolved by ID every time (PoC phase 2 §11). Refuses with a coded CliError when: the ID is
 * not listed (deleted), the Bot is paused, its name is not unique (case-insensitive, Orca matches names that way and
 * `worktree ps` links Bot and Home only by name), it has not exactly one local unarchived Bot Home (`botHome:true`), or
 * `bot chats --bot <id>` resolves the ID to another name. Folders on disk are never used to decide a Bot exists.
 */
export type BotTarget = { bot: Bot; homeWorktreeId: string; homeChatId: string; chats: BotChat[]; homePath?: string }
export async function resolveBotTarget(cli: Pick<OrcaCli, 'bots' | 'worktrees' | 'botChats'>, botId: string): Promise<BotTarget> {
  const id = String(botId || '').toLowerCase()
  if (!UUID.test(id)) throw new CliError('Bot ID 格式不正確，未送出。', 'bot_invalid')
  const all = await cli.bots()
  const hits = all.filter(b => b.id === id)
  if (hits.length !== 1) throw new CliError(hits.length ? 'Orca 列出多個相同 ID 的 Bot，無法確認派送目標，未送出。' : '找不到指定的 Bot（可能已刪除），未送出。', hits.length ? 'bot_ambiguous' : 'bot_missing')
  const bot = hits[0]
  if (bot.paused) throw new CliError('Bot「' + bot.name + '」已暫停，未送出。', 'bot_paused')
  if (all.filter(b => b.name.toLowerCase() === bot.name.toLowerCase()).length !== 1) throw new CliError('有多個名為「' + bot.name + '」的 Bot（名稱不分大小寫相同），無法唯一確認派送目標，未送出。', 'bot_ambiguous')
  if (!bot.agent) throw new CliError('Orca 沒有提供 Bot「' + bot.name + '」的 Agent，無法建立審核 Chat，未送出。', 'bot_agent_unknown')
  const w = await cli.worktrees()
  const homes = w.list.filter((x: any) => x && x.botHome === true && typeof x.bot === 'string' && x.bot.toLowerCase() === bot.name.toLowerCase() && (x.hostId === undefined || x.hostId === 'local') && x.isArchived !== true && typeof x.worktreeId === 'string')
  if (homes.length !== 1) throw new CliError(homes.length ? 'Bot「' + bot.name + '」有多個 Home 工作區，無法確認派送位置，未送出。' : w.truncated ? 'Orca 工作區清單過長，找不到 Bot「' + bot.name + '」的 Home 工作區，未送出。' : '找不到 Bot「' + bot.name + '」的 Home 工作區（botHome），未送出。', 'bot_home')
  const c = await cli.botChats(bot.id)
  if (c.bot && c.bot.toLowerCase() !== bot.name.toLowerCase()) throw new CliError('Bot ID 與名稱對不上（Orca 回傳「' + c.bot + '」），未送出。', 'bot_mismatch')
  const home = c.chats.filter(x => x.home && !x.closed)
  return { bot, homeWorktreeId: String(homes[0].worktreeId), homeChatId: home.length === 1 ? home[0].id : '', chats: c.chats, ...(typeof homes[0].path === 'string' && homes[0].path ? { homePath: String(homes[0].path) } : {}) }
}

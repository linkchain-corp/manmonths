import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, readdirSync, statSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { homedir } from 'node:os'
import { relayScript } from './relay'
import { createReviewHistory } from './review-history'
import { createSqliteHistory } from './review-store'
import type { HistoryTarget } from './data-center'
import { getBase } from './core'

export const RELAY_TITLE = 'TFSPR-Bot-Relay'
export const DEFAULT_BOT = 'PR 審核'
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const subjectOf = (prId: number) => 'PR ' + prId + ' Code Review'
export type Bot = { id: string; name: string; paused: boolean; agent?: string }
/** `at` is Orca's lastActivityAt (ms); when several chats match, the latest one wins. */
export type Chat = { id: string; title: string; home?: boolean; at?: number }
export type Phase = 'accepted' | 'reviewing' | 'needs_confirmation' | 'completed' | 'failed'
export type DispatchState = 'queued' | 'sending' | 'accepted' | 'failed' | 'rejected' | 'expired' | 'unknown'
/** `system: 'timeout'` marks the relay's own timeout: shown as「Bot 回報逾時」, replaced by a later real answer. */
export type Reply = { id: string; type: string; subject: string; body: string; at: string; requestId?: string; phase?: Phase; chatId?: string; system?: 'timeout'; schemaVersion?: 2; reportError?: string; statusError?: string }
/** What the relay last saw of the review chat; reminders are the anomaly notes sent to Home Chat. */
export type Watch = { state?: string; lastCheckAt?: string | null; alerts: number; lastAlertAt?: string; lastAlertKind?: string; timedOutAt?: string | null }
/**
 * chatMode: 'home' = v0.4.3 (Home Chat + worker, opens Home Chat); 'review' = v0.4.4 (Home Chat opens one review
 * chat per request; chatId is that chat). No chatMode = v0.4.2 per-PR chat.
 */
/** `sha` is the Source SHA at send time; `targetSha` (0.4.5+) the Target SHA. Older records have no targetSha. */
export type LedgerEntry = { collection?: string; collectionId?: string; projectId?: string; repositoryId?: string; requestId: string; prKey: string; prId: number; prUrl: string; sha: string; targetSha?: string; botId: string; botName: string; state: DispatchState; at: string; updatedAt: string; messageId?: string; chatMode?: 'home' | 'review'; chatId?: string; chatTitle?: string; chatsBefore?: string[]; reason?: string; code?: string; replies?: Reply[]; watch?: Watch; refreshedFor?: string; refreshError?: string; refreshTriedAt?: string }
export const IN_FLIGHT: DispatchState[] = ['queued', 'sending']
/** Relay outcomes that will not change any more. */
export const SETTLED = ['accepted', 'failed', 'rejected', 'expired', 'unknown']
export const RELAY_KEEP_DAYS = 7
export const RELAY_VERSION = 5
export const FINAL_PHASES = ['completed', 'failed']

/**
 * The phase of the entry's own request. A real completed/failed is final; the relay's system timeout is
 * reported as 'timeout' and a later real needs_confirmation/completed/failed of the same request replaces it.
 * Answers of any other request (an older review of the same PR) never count.
 */
export function phaseOf(entry: Pick<LedgerEntry, 'requestId' | 'replies'> | undefined): Phase | 'timeout' | '' {
  let phase: Phase | 'timeout' | '' = ''
  for (const reply of entry?.replies ?? []) {
    if (!reply || reply.requestId !== entry!.requestId || !reply.phase) continue
    if (phase === 'completed' || phase === 'failed') break
    if (reply.system === 'timeout') { phase = 'timeout'; continue }
    if (phase === 'timeout' && (reply.phase === 'accepted' || reply.phase === 'reviewing')) continue
    phase = reply.phase
  }
  return phase
}
/** The most recently sent of these records (by the relay's result time). */
export function latestSent(list: LedgerEntry[]): LedgerEntry | undefined {
  return list.reduce<LedgerEntry | undefined>((a, e) => !a || Date.parse(e.at) > Date.parse(a.at) ? e : a, undefined)
}
/** A review chat title the plugin itself asked for: `PR <id> Code Review · <request uuid>`. */
export const PLUGIN_CHAT = /PR \d+ Code Review · [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

/**
 * Removes relay files of requests that finished more than `days` ago. Never touches queue/ or
 * claimed/ (requests not finished yet), a result still 'sending', or the relay's own control files.
 */
export function cleanupRelay(dir: string, now = Date.now(), days = RELAY_KEEP_DAYS, covered?: Set<string>): { results: number; done: number; replies: number; temp: number; tracking: number; reports: number; kept: number } {
  const limit = now - days * 86400000, removed = { results: 0, done: 0, replies: 0, temp: 0, tracking: 0, reports: 0, kept: 0 }
  // With `covered` (the review history's check), files of a request the durable history does not fully hold yet are kept.
  const saved = (name: string) => { if (!covered || covered.has(name.slice(0, 36).toLowerCase())) return true; removed.kept++; return false }
  const list = (sub: string) => { try { return readdirSync(join(dir, sub)) } catch { return [] as string[] } }
  const age = (path: string) => { try { return statSync(path).mtimeMs } catch { return now } }
  const remove = (path: string) => { try { rmSync(path, { force: true }); return true } catch { return false } }
  const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}.json$/i
  const settledOld = new Set<string>()
  for (const name of list('results')) {
    if (!ID.test(name)) continue
    const path = join(dir, 'results', name)
    let result: any = null; try { result = JSON.parse(readFileSync(path, 'utf8')) } catch {}
    const at = Date.parse(result?.at) || age(path)
    if (result && SETTLED.includes(result.state) && at < limit && saved(name)) { if (remove(path)) { removed.results++; settledOld.add(name) } }
  }
  for (const name of list('done')) {
    if (!ID.test(name)) continue
    const path = join(dir, 'done', name)
    // A done request whose result is gone (cleaned now or earlier) and is itself old.
    if ((settledOld.has(name) || !existsSync(join(dir, 'results', name))) && age(path) < limit && saved(name)) { if (remove(path)) removed.done++ }
  }
  for (const name of list('replies')) {
    if (!/^(msg_[0-9a-zA-Z]+|unmatched).json$/.test(name)) continue
    const path = join(dir, 'replies', name)
    if (age(path) >= limit) continue
    if (covered) {
      let list: any = null; try { list = JSON.parse(readFileSync(path, 'utf8')) } catch {}
      const ids = Array.isArray(list) ? [...new Set(list.map((r: any) => String(r?.requestId || '')).filter((id: string) => UUID.test(id)))] as string[] : []
      if (name !== 'unmatched.json' && !ids.every(id => saved(id))) continue
    }
    if (remove(path)) removed.replies++
  }
  // Briefs and watch records of requests sent more than `days` ago (a request waits for answers at most 24 hours).
  for (const sub of ['briefs', 'tracking']) for (const name of list(sub)) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(md|json)$/i.test(name)) continue
    const path = join(dir, sub, name)
    if (age(path) < limit && (sub === 'briefs' || saved(name)) && remove(path)) removed.tracking++
  }
  // Structured results: removed only once the review history holds them.
  for (const name of list('reports')) {
    if (!ID.test(name)) continue
    const path = join(dir, 'reports', name)
    if (age(path) < limit && saved(name) && remove(path)) removed.reports++
  }
  for (const sub of ['', 'results', 'replies', 'done', 'tracking', 'reports']) for (const name of list(sub)) {
    const path = join(dir, sub, name)
    if (/\.(tmp|alert\.txt)$/.test(name) && age(path) < now - 86400000 && remove(path)) removed.temp++
  }
  return removed
}

/**
 * Each relay protocol uses its own directory. An older relay still waiting for answers keeps running on its
 * directory and its own terminal mailbox; nothing writes to its queue any more, so it never sends again.
 * v5 = structured TFSPR-STATUS (schemaVersion 2), v4 = Home Chat + review chat with [TFSPR-REVIEW], v3 (relay) = Home Chat.
 */
const appDir = (env: NodeJS.ProcessEnv) => join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Orca-TFSPR')
export function relayDir(env: NodeJS.ProcessEnv = process.env): string { return join(appDir(env), 'relay-v5') }
export function relayV4Dir(env: NodeJS.ProcessEnv = process.env): string { return join(appDir(env), 'relay-v4') }
export function legacyRelayDir(env: NodeJS.ProcessEnv = process.env): string { return join(appDir(env), 'relay') }
/** Older relay directories, newest first, with the chat mode of the requests they hold. */
export function legacyRelayDirs(env: NodeJS.ProcessEnv = process.env): { dir: string; chatMode: 'review' | 'home' }[] {
  return [{ dir: relayV4Dir(env), chatMode: 'review' }, { dir: legacyRelayDir(env), chatMode: 'home' }]
}

/** The relay's runtime: Orca's own executable as Node (ELECTRON_RUN_AS_NODE=1, the worker's runtime) or, as a checked fallback, a system Node. */
export type RelayRuntime = { kind: 'orca' | 'node'; exe: string; node: string; sqlite: boolean }
/** Oldest Node whose node:sqlite needs no flag (DatabaseSync); the relay checks it again when it starts. */
export const NODE_SQLITE_MIN = '22.13.0'
/** Orca.exe candidates: the worker's own executable, the one next to the CLI, the default per-user install. */
export function orcaExecutables(env: NodeJS.ProcessEnv = process.env, execPath = process.execPath, cli: string | null = resolveCli(env, existsSync, execPath)): string[] {
  const list = [basename(execPath).toLowerCase() === 'orca.exe' ? execPath : '', cli ? join(dirname(cli), '..', '..', 'Orca.exe') : '', env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs', 'orca', 'Orca.exe') : '']
  return [...new Set(list.filter(Boolean))]
}
/** Probes one runtime: runs a one-line check as Node and reads its Node version and whether node:sqlite opens. */
export const PROBE = "let s=false;try{new (require('node:sqlite').DatabaseSync)(':memory:').close();s=true}catch{}process.stdout.write(JSON.stringify({node:process.versions.node,electron:process.versions.electron||null,sqlite:s}))"

/** The plugin worker does not get ORCA_CLI_COMMAND; find this Orca's own CLI next to its executable first. */
export function resolveCli(env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = existsSync, execPath = process.execPath): string | null {
  const candidates = [env.ORCA_CLI_COMMAND, join(dirname(execPath), 'resources', 'bin', 'orca.exe'), env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe') : '']
  return candidates.find(c => !!c && exists(c)) ?? null
}

/** Reasons the person must confirm before another send for the same PR; in-flight requests are refused elsewhere. */
export function confirmReasons(entry: LedgerEntry | undefined, chats: Chat[], prId: number, sha: string, targetSha = ''): string[] {
  const reasons: string[] = []
  // A new Source commit since that send is a review of a new version (送複審): sent without asking again.
  const newCommit = !!(entry?.sha && sha && entry.sha !== sha)
  if (entry && (entry.state === 'accepted' || entry.state === 'unknown') && !newCommit) {
    const when = entry.at ? new Date(entry.at).toLocaleString('zh-TW', { hour12: false }) : '先前'
    const what = entry.state === 'accepted' ? 'Orca 已接受' : '結果不明'
    // Target is compared only when both the record and the current read have it (records before 0.4.5 have Source only).
    const targetMoved = !!(entry.targetSha && targetSha && entry.targetSha !== targetSha)
    reasons.push('此 PR 已於 ' + when + ' 送給 Bot「' + entry.botName + '」（' + entry.botId + '；' + what + '，不代表已完成審核）' + (targetMoved ?'；Source 相同，但之後目標分支有更新（Target SHA 不同）。' : entry.sha && sha ? '；commit 未變更。' : '。') + '是否再次送審？')
  }
  const subject = subjectOf(prId)
  // Review chats the plugin itself opened carry the request ID; the ledger already covers those.
  // With a new commit the ledger already knows this PR was sent; older chats for it are not a reason to ask either.
  const existing = newCommit ? [] : chats.filter(c => c.title.includes(subject) && c.id !== entry?.chatId && !PLUGIN_CHAT.test(c.title))
  if (existing.length) reasons.push('Bot 已有 ' + existing.length + ' 個「' + subject + '」chat，這個 PR 可能已經送過。')
  return reasons
}

/** Single quotes for PowerShell: the only escape inside them is a doubled quote. */
export const psQuote = (value: string) => "'" + value.replace(/'/g, "''") + "'"

type Exec = (file: string, args: string[], timeoutMs: number) => Promise<{ code: number | string; stdout: string; stderr: string }>
/** The Orca version v0.4.4's Bot review flow was verified on; older ones are checked feature by feature. */
export const ORCA_TESTED = '1.4.293'
export type OrcaSupport = { version: string; ok: boolean; tested: boolean; min: string; missing: string[]; message: string }
export function versionBelow(a: string, b: string): boolean {
  const x = a.split('.').map(n => parseInt(n, 10) || 0), y = b.split('.').map(n => parseInt(n, 10) || 0)
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0)
  return false
}
const exec: Exec = (file, args, timeoutMs) => new Promise(resolve => {
  execFile(file, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (error: any, stdout, stderr) => resolve({ code: error ? (error.killed ? 'timeout' : (error.code ?? 'error')) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') }))
})

export class CliError extends Error { constructor(message: string, readonly code: string) { super(message) } }

/** Two paths name the same folder (case-insensitive on Windows). */
const samePath = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase().replace(/[\\/]+$/, '') === b.toLowerCase().replace(/[\\/]+$/, '') : a.replace(/\/+$/, '') === b.replace(/\/+$/, '')
/**
 * `legacyDir` (tests) is one older Home Chat (v3) directory; by default the v4 and v3 directories are read.
 * `historyDir` (v0.6.0): where the review history lives now (the data center's pr-logs); '' while the data center
 * cannot be used or is moving, and then nothing is written to any history. Default: next to the relay directory.
 */
export function createDispatcher(options: { exec?: Exec; env?: NodeJS.ProcessEnv; sleep?: (ms: number) => Promise<void>; dir?: string; legacyDir?: string; legacyDirs?: { dir: string; chatMode: 'review' | 'home' }[]; historyDir?: () => string; historyTarget?: () => HistoryTarget | null; probe?: (exe: string, env: NodeJS.ProcessEnv) => Promise<string>; execPath?: string } = {}) {
  const run = options.exec ?? exec
  const env = options.env ?? process.env
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
  const dir = options.dir ?? relayDir(env)
  const legacies = options.legacyDirs ?? (options.legacyDir || options.dir ? [{ dir: options.legacyDir ?? join(dir, 'legacy'), chatMode: 'home' as const }] : legacyRelayDirs(env))
  const legacyDir = legacies[legacies.length - 1].dir
  /** Where a relay that does not say otherwise (v0.5.x, or no historyDir in its config) writes the history. */
  const relayDefaultHistory = join(dirname(dir), 'review-history')
  // `historyDir` alone (tests, v0.6.0 callers) means the JSON history of that directory.
  const historyTarget = options.historyTarget ?? (() => { const d = (options.historyDir ?? (() => relayDefaultHistory))(); return d ? { dir: d, engine: 'json' as const, file: '', codec: 'none' as const } : null })
  type Store = ReturnType<typeof createReviewHistory> | ReturnType<typeof createSqliteHistory>
  let opened: { key: string; root: string; target: HistoryTarget; store: Store } | null = null
  let openError: { key: string; code: string; at: number } | null = null
  /** Closes the open review history (the SQLite connection), e.g. before the data center restores or moves it. */
  const closeHistory = () => { const o = opened; opened = null; openError = null; if (o && o.store.engine === 'sqlite') (o.store as any).close() }
  /** The review history of the current data center; undefined while it cannot be used (nothing is written then). */
  const historyOf = (): Store | undefined => {
    const t = historyTarget()
    if (!t) return undefined
    const key = t.engine + '|' + t.dir + '|' + t.file
    if (opened && opened.key === key && !(opened.store as any).closed) return opened.store
    if (openError && openError.key === key && Date.now() - openError.at < 30000) return undefined
    closeHistory()
    try { opened = { key, root: t.dir, target: t, store: t.engine === 'sqlite' ? createSqliteHistory(t.dir, { file: t.file, writer: 'plugin', mode: 'worker', codec: t.codec }) : createReviewHistory(t.dir) } }
    catch (e: any) { openError = { key, code: String(e?.code || 'open_failed'), at: Date.now() }; console.error('[TFSPR review-history] open failed ' + openError.code); return undefined }
    return opened.store
  }
  const historyError = () => openError ? openError.code : ''
  /** Every relay directory this worker reads, newest protocol first. */
  const relayDirs = () => [dir, ...legacies.map(l => l.dir)]
  const migrateHistory = () => { const h = historyOf(); return h ? relayDirs().map(d => h.migrateRelay(d)) : [] }
  const file = (...parts: string[]) => join(dir, ...parts)
  const readJson = (path: string): any => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null } }
  /** First of the current and older relay directories that has this file. */
  const readAny = (...parts: string[]): any => { for (const d of relayDirs()) { const v = readJson(join(d, ...parts)); if (v !== null) return v } return null }
  const writeJson = (path: string, value: unknown) => { mkdirSync(dirname(path), { recursive: true }); const tmp = path + '.' + process.pid + '.tmp'; writeFileSync(tmp, JSON.stringify(value, null, 1)); renameSync(tmp, path) }

  async function cli(args: string[], timeoutMs = 30000): Promise<any> {
    const path = resolveCli(env)
    if (!path) throw new CliError('找不到 Orca CLI（orca.exe）。', 'no_cli')
    const r = await run(path, [...args, '--json'], timeoutMs)
    let json: any = null
    try { json = JSON.parse(r.stdout) } catch { try { json = JSON.parse(r.stdout.split(/\r?\n/).find(l => l.trim().startsWith('{')) || '') } catch {} }
    if (r.code === 'timeout') throw new CliError('Orca CLI 逾時：' + args.slice(0, 2).join(' '), 'timeout')
    if (!json || json.ok !== true) throw new CliError(String(json?.error?.message || r.stderr || 'Orca CLI 失敗').slice(0, 400), String(json?.error?.code || 'cli_failed'))
    return json
  }

  // Probed once per worker (an Orca update restarts the plugin). Only a definite "not supported" blocks sending;
  // a busy or unreachable CLI never does — sending then reports its own error.
  let support: Promise<OrcaSupport> | null = null
  function orcaSupport(): Promise<OrcaSupport> {
    return support ??= (async () => {
      const path = resolveCli(env), missing: string[] = []
      let version = ''
      if (path) {
        const text = async (args: string[]) => { try { const r = await run(path, args, 15000); return r.code === 'timeout' ? '' : r.stdout + '\n' + r.stderr } catch { return '' } }
        try { version = String((await cli(['status'], 15000)).result?.runtime?.appVersion ?? '') } catch {}
        if (!/^\d+\.\d+\.\d+/.test(version)) version = /\d+\.\d+\.\d+/.exec(await text(['--version']))?.[0] ?? ''
        if (/Unknown command/i.test(await text(['agent', 'read', 'orca_session_id:00000000-0000-4000-8000-000000000000', '--limit', '1', '--json']))) missing.push('審核 chat 狀態查詢（agent read）')
        const help = await text(['orchestration', 'send', '--help'])
        if (/Usage: orca orchestration send/i.test(help) && !/--chat <id\|new>|--chat new/.test(help)) missing.push('開新審核 chat（--chat new）')
      }
      const ok = !missing.length
      const message = ok ? '' : 'Orca 版本過低' + (version ? '（目前 ' + version + '）' : '') + '，不支援' + missing.join('、') + '，無法送 Bot 審核。請更新 Orca（建議 ' + ORCA_TESTED + ' 以上）；TFS 查詢不受影響。'
      return { version, ok, tested: !version || !versionBelow(version, ORCA_TESTED), min: ORCA_TESTED, missing, message }
    })()
  }
  async function bots(): Promise<Bot[]> {
    const json = await cli(['bot', 'list'])
    const list = Array.isArray(json.result?.bots) ? json.result.bots : []
    return list.filter((b: any) => UUID.test(String(b?.id)) && typeof b?.name === 'string').map((b: any) => ({ id: String(b.id), name: String(b.name), paused: b.paused === true, ...(typeof b.agent === 'string' && b.agent ? { agent: b.agent } : {}) }))
  }
  /** Exactly one unpaused Bot with this id, whose name is not shared. */
  async function resolveBot(botId: string): Promise<Bot> {
    const all = await bots(), bot = all.find(b => b.id === botId)
    if (!bot) throw new CliError('找不到所選 Bot，請重新選擇。', 'bot_missing')
    if (bot.paused) throw new CliError('Bot「' + bot.name + '」已暫停，未送出。', 'bot_paused')
    if (all.filter(b => b.name === bot.name).length !== 1) throw new CliError('有多個名為「' + bot.name + '」的 Bot，未送出。', 'bot_ambiguous')
    return bot
  }
  async function chats(bot: Bot): Promise<Chat[]> {
    const json = await cli(['bot', 'chats', '--bot', bot.id])
    const list = Array.isArray(json.result?.chats) ? json.result.chats : []
    return list.filter((c: any) => typeof c?.id === 'string' && c.closed !== true).map((c: any) => ({ id: String(c.id), title: String(c.title ?? ''), home: c.home === true, at: Number(c.lastActivityAt) || 0 }))
  }
  async function botHome(bot: Bot): Promise<string> {
    const json = await cli(['worktree', 'ps', '--limit', '200'])
    const homes = (Array.isArray(json.result?.worktrees) ? json.result.worktrees : []).filter((w: any) => w?.bot === bot.name && w.botHome === true && w.hostId === 'local' && w.isArchived === false && typeof w.path === 'string')
    if (homes.length !== 1) throw new CliError('找不到 Bot「' + bot.name + '」唯一的本機工作區（找到 ' + homes.length + ' 個），未建立中繼。', 'bot_home')
    if (!existsSync(homes[0].path)) throw new CliError('Bot 工作區路徑不存在，未建立中繼。', 'bot_home')
    return String(homes[0].path)
  }
  const probe = options.probe ?? ((exe: string, probeEnv: NodeJS.ProcessEnv) => new Promise<string>(resolve => execFile(exe, ['-e', PROBE], { env: probeEnv, windowsHide: true, timeout: 20000, encoding: 'utf8' }, (_e: any, out: string) => resolve(String(out || '')))))
  let runtimeFound: Promise<RelayRuntime> | null = null
  /**
   * Where the relay runs. First Orca's own executable as Node (ELECTRON_RUN_AS_NODE=1: the same runtime as this worker,
   * nothing for the person to install); a system Node only as a fallback, and only one whose node:sqlite works.
   */
  function relayRuntime(): Promise<RelayRuntime> {
    const found = runtimeFound ??= (async () => {
      const parse = (text: string) => { try { const v = JSON.parse(text.trim().split(/\r?\n/).pop() || ''); return typeof v?.node === 'string' ? v : null } catch { return null } }
      for (const exe of orcaExecutables(env, options.execPath ?? process.execPath)) {
        if (!existsSync(exe)) continue
        const v = parse(await probe(exe, { ...env, ELECTRON_RUN_AS_NODE: '1' }))
        if (v?.sqlite) return { kind: 'orca', exe, node: v.node, sqlite: true } as RelayRuntime
      }
      const candidates: string[] = basename(options.execPath ?? process.execPath).toLowerCase() === 'node.exe' ? [options.execPath ?? process.execPath] : []
      const r = await run('C:/Windows/System32/where.exe', ['node.exe'], 8000)
      if (r.code === 0) candidates.push(...r.stdout.split(/\r?\n/).map(s => s.trim()).filter(s => /node\.exe$/i.test(s) && existsSync(s)))
      let old = ''
      for (const exe of [...new Set(candidates)]) {
        const v = parse(await probe(exe, env))
        if (v?.sqlite && !versionBelow(v.node, NODE_SQLITE_MIN)) return { kind: 'node', exe, node: v.node, sqlite: true } as RelayRuntime
        if (v) old = v.node
      }
      throw new CliError(old ? '找不到可執行中繼的環境：無法以 Orca 執行環境啟動，系統 Node.js ' + old + ' 也太舊（需要 ' + NODE_SQLITE_MIN + ' 以上，才有內建 SQLite）。未建立中繼、未送出。' : '找不到可執行中繼的環境（Orca 執行環境無法使用，也沒有 Node.js ' + NODE_SQLITE_MIN + ' 以上）。未建立中繼、未送出。', 'no_runtime')
    })()
    // A failed search is tried again next time (Orca may have been updated meanwhile).
    found.catch(() => { if (runtimeFound === found) runtimeFound = null })
    return found
  }
  /** PowerShell command of the relay terminal. Orca.exe is a GUI-subsystem program: piping its output makes PowerShell wait for it and show what it prints. */
  const relayCommand = (rt: RelayRuntime) => rt.kind === 'orca'
    ? "$env:ELECTRON_RUN_AS_NODE='1'; & " + psQuote(rt.exe) + ' ' + psQuote(file('relay.cjs')) + ' ' + psQuote(dir) + ' 2>&1 | Out-Host ; exit'
    : '& ' + psQuote(rt.exe) + ' ' + psQuote(file('relay.cjs')) + ' ' + psQuote(dir) + ' ; exit'

  const heartbeat = () => readJson(file('heartbeat.json'))
  const terminalState = () => readJson(file('terminal.json'))
  function relayStatus() {
    const hb = heartbeat(), state = terminalState()
    const fresh = !!hb && hb.state === 'running' && Date.now() - Date.parse(hb.at) < 10000
    // Older relays still running for their own pending answers (they never get new requests).
    const olds = legacies.map(l => readJson(join(l.dir, 'heartbeat.json'))).filter(o => !!o && o.state === 'running' && Date.now() - Date.parse(o.at) < 10000)
    const old = olds[0], legacyRunning = !!old
    // The relay ends itself after an idle hour (heartbeat 'idle' from that same terminal): normal, restarted on the next send.
    const idle = !fresh && !!hb && hb.state === 'idle' && !!state?.handle && state.handle === hb.handle
    return { running: fresh && (!state?.handle || state.handle === hb.handle), idle, heartbeat: hb, terminal: state, pendingCreate: !!state && !state.handle, dir, legacy: legacyRunning ? { running: true, version: old.version, versions: olds.map(o => o.version), pendingReviews: olds.reduce((n, o) => n + (Number(o.pendingReviews) || 0), 0) } : null }
  }

  /** Make sure our own relay terminal runs in the Bot's home. Never types into a terminal; a dead relay's terminal is closed and replaced. */
  async function ensureRelay(bot: Bot): Promise<string> {
    const status = relayStatus()
    // The relay must write the review history where the plugin reads it (the current data center), with the same engine.
    const store = historyOf(), target = opened?.target
    if (!store || !target) throw new CliError(historyError() === 'sqlite_unavailable' ? '這個 Orca 執行環境沒有內建 SQLite（node:sqlite），無法開啟審核歷程。請更新 Orca。未送出。' : historyError() ? '審核歷程資料庫無法開啟（' + historyError() + '）。請到「設定 → 資料儲存」確認後再送審。未送出。' : '資料中心目前無法使用或正在搬移，無法保存審核歷程。請到「設定 → 資料儲存」確認後再送審。未送出。', 'data_center')
    const historyRoot = target.dir
    if (status.running) {
      if (status.heartbeat.version !== RELAY_VERSION) throw new CliError('中繼仍使用舊版派送規則。請等現有請求收到最終回覆後，在面板關閉中繼再送審，外掛會建立新版中繼。未送出。', 'relay_upgrade')
      // A relay started before the data center changed (or by v0.5.x, which says nothing) keeps its old history location.
      const writes = typeof status.heartbeat.historyDir === 'string' && status.heartbeat.historyDir ? status.heartbeat.historyDir : relayDefaultHistory
      // A relay of v0.6.0 (no historyEngine) writes JSON: it must not write next to a SQLite history, nor the reverse.
      const engine = status.heartbeat.historyEngine === 'sqlite' ? 'sqlite' : 'json', dbFile = String(status.heartbeat.historyFile || '')
      if (!samePath(writes, historyRoot) || engine !== target.engine || engine === 'sqlite' && !samePath(dbFile, target.file)) throw new CliError('執行中的中繼仍寫入另一個審核歷程位置（資料儲存位置變更前啟動）。請等現有審核回報後，在「審核 Bot」面板關閉中繼再送審；外掛會用目前的資料中心重新啟動中繼。未送出。', 'relay_history')
      return String(status.heartbeat.handle)
    }
    if (status.pendingCreate) throw new CliError('上次建立中繼 terminal 的結果不明。請在 Orca 檢查 Bot 工作區是否有「' + RELAY_TITLE + '」，關閉多餘的分頁後按「重設中繼」。未送出。', 'relay_unknown')
    const home = await botHome(bot), workspace = 'path:' + home
    const old = status.terminal
    if (old?.handle) {
      const listed = await cli(['terminal', 'list', '--worktree', old.workspace || workspace]).catch(() => null)
      const present = Array.isArray(listed?.result?.terminals) && listed.result.terminals.some((t: any) => t?.handle === old.handle)
      if (present) await cli(['terminal', 'close', '--terminal', old.handle]).catch(() => null)
    }
    const runtime = await relayRuntime(), cliPath = resolveCli(env)
    mkdirSync(dir, { recursive: true })
    writeFileSync(file('relay.cjs'), relayScript(), 'utf8')
    // historyDir: passed explicitly, never derived from the relay directory (v0.6.0 data center); v0.6.1 adds the engine.
    writeJson(file('config.json'), { cli: cliPath ? [cliPath] : [], idleMinutes: 60, base: getBase(), historyDir: historyRoot, historyEngine: target.engine, ...(target.engine === 'sqlite' ? { historyFile: target.file, historyCodec: target.codec } : {}), runtime: { kind: runtime.kind, node: runtime.node } })
    // Record the intent before creating: an ambiguous create must never lead to a second terminal.
    writeJson(file('terminal.json'), { workspace, handle: null, botId: bot.id, createdAt: new Date().toISOString() })
    const command = relayCommand(runtime)
    const created = await cli(['terminal', 'create', '--worktree', workspace, '--title', RELAY_TITLE, '--shell', 'powershell.exe', '--command', command], 45000)
    const terminal = created.result?.terminal
    if (!/^term_/.test(String(terminal?.handle)) || terminal?.executionHostId !== 'local') throw new CliError('建立中繼 terminal 沒有回傳可驗證的本機 handle。請檢查 Orca 後按「重設中繼」。', 'relay_unknown')
    writeJson(file('terminal.json'), { workspace, handle: terminal.handle, tabId: terminal.tabId ?? null, botId: bot.id, createdAt: new Date().toISOString() })
    for (let i = 0; i < 40; i++) {
      const hb = heartbeat()
      if (hb?.handle === terminal.handle && hb.state === 'running' && Date.now() - Date.parse(hb.at) < 10000) return terminal.handle
      if (hb?.handle === terminal.handle && hb.state === 'error') throw new CliError('中繼啟動失敗（' + hb.error + '）。未送出。', 'relay_error')
      await sleep(500)
    }
    throw new CliError('中繼 terminal 已建立，但 20 秒內沒有啟動訊號。未送出；請查看 Bot 工作區的「' + RELAY_TITLE + '」分頁。', 'relay_timeout')
  }

  function enqueue(request: { requestId: string; botId: string; botName: string; allowRepeat: boolean; reviewCheck?: 'none' | 'unavailable'; prId: number; prUrl: string; sha: string; targetSha?: string; expiresAt: string; at?: string; prKey?: string; collection?: string; collectionId?: string; projectId?: string; repositoryId?: string }) {
    mkdirSync(file('queue'), { recursive: true })
    // The relay checks PR URLs against the collection URL in its config; keep it current with the setting.
    const config = readJson(file('config.json'))
    if (config && config.base !== getBase()) writeJson(file('config.json'), { ...config, base: getBase() })
    const target = file('queue', request.requestId + '.json'), tmp = target + '.tmp'
    writeFileSync(tmp, JSON.stringify(request)); renameSync(tmp, target)
    historyOf()?.ingest({ ...request, state: 'queued', at: request.at }, 'dispatch-queue')
  }
  // Requests sent by an older relay live in its directory: read their results and answers there.
  const result = (requestId: string) => UUID.test(requestId) ? readAny('results', requestId + '.json') : null
  const replies = (messageId: string): Reply[] => /^msg_[0-9a-zA-Z]+$/.test(messageId) ? (readAny('replies', messageId + '.json') ?? []) : []
  /** The relay's watch record of a v4/v5 request: review chat ID, last state, reminders, system timeout. */
  const tracking = (requestId: string): any => UUID.test(requestId) ? readAny('tracking', requestId + '.json') : null
  /**
   * The last request for this PR and Bot that Orca accepted, from the relay's own files (done/ + results/, kept 7 days).
   * The relay directory survives a plugin reinstall, which clears the ledger in plugin storage.
   */
  function lastSent(prUrl: string, botId: string): LedgerEntry | undefined {
    return latestSent(sentRecords().filter(e => e.prUrl === prUrl && e.botId === botId))
  }
  /**
   * Every request Orca accepted (or whose outcome is unknown) that the relay files still hold, as ledger entries
   * without prKey. v4 requests are review-chat records; requests in the legacy (v3) directory are Home Chat records.
   */
  function sentRecords(): LedgerEntry[] {
    const out: LedgerEntry[] = []
    const hex = (v: unknown) => /^[0-9a-f]{40}$/i.test(String(v)) ? String(v).toLowerCase() : ''
    for (const [root, chatMode] of [[dir, 'review'] as const, ...legacies.map(l => [l.dir, l.chatMode] as const)]) {
      let names: string[] = []
      try { names = readdirSync(join(root, 'done')) } catch {}
      for (const name of names) {
        if (!/^[0-9a-f-]{36}\.json$/i.test(name)) continue
        const req = readJson(join(root, 'done', name)), res = readJson(join(root, 'results', name))
        if (!req || !UUID.test(String(req.requestId)) || !UUID.test(String(req.botId)) || typeof req.prUrl !== 'string' || !res || (res.state !== 'accepted' && res.state !== 'unknown')) continue
        const at = String(res.at || '')
        if (!Number.isFinite(Date.parse(at)) || !Number.isSafeInteger(Number(req.prId))) continue
        const target = hex(req.targetSha), extra: Partial<LedgerEntry> = {}
        for (const k of ['messageId', 'reason', 'code'] as const) if (res[k]) extra[k] = String(res[k])
        out.push({ requestId: String(req.requestId), prKey: '', prId: Number(req.prId), prUrl: req.prUrl, sha: hex(req.sha), ...(target ? { targetSha: target } : {}), botId: String(req.botId), botName: String(req.botName || ''), state: res.state, at, updatedAt: at, chatMode, ...extra })
      }
    }
    return out
  }
  /** Withdraw a request the relay has not claimed yet. */
  function withdraw(requestId: string): boolean {
    for (const d of relayDirs()) try { rmSync(join(d, 'queue', requestId + '.json')); return true } catch {}
    return false
  }
  async function closeRelay() {
    const state = terminalState()
    if (state?.handle) await cli(['terminal', 'close', '--terminal', state.handle]).catch(() => null)
    rmSync(file('terminal.json'), { force: true })
    // A killed relay cannot write its own last beat; a relay that is somehow still alive overwrites this within 2 seconds.
    const hb = heartbeat()
    if (hb && hb.state === 'running') writeJson(file('heartbeat.json'), { ...hb, state: 'stopped', at: new Date().toISOString() })
    return { closed: !!state?.handle }
  }
  function resetRelay() {
    if (relayStatus().running) throw new CliError('中繼仍在執行，不需要重設。', 'relay_running')
    rmSync(file('terminal.json'), { force: true })
    return { reset: true }
  }
  async function openChat(bot: Bot | { id: string }, chatId: string) {
    if (!UUID.test(chatId)) throw new CliError('Chat ID 不正確。', 'bad_chat')
    return cli(['bot', 'chats', 'open', chatId, '--bot', bot.id, '--focus'])
  }
  /** Requests waiting in a relay queue or being sent (none may exist while the data center switches). */
  function queued(): number {
    let n = 0
    for (const d of relayDirs()) for (const sub of ['queue', 'claimed']) { try { n += readdirSync(join(d, sub)).filter(x => /^[0-9a-f-]{36}\.json$/i.test(x)).length } catch {} }
    return n
  }
  return { cli, orcaSupport, bots, botHome, resolveBot, chats, ensureRelay, enqueue, result, replies, tracking, lastSent, sentRecords, withdraw, relayStatus, closeRelay, resetRelay, openChat, dir, legacyDir, relayDirs, get history() { return historyOf() }, historyError, closeHistory, relayRuntime, relayCommand, migrateHistory, queued }
}
export type Dispatcher = ReturnType<typeof createDispatcher>

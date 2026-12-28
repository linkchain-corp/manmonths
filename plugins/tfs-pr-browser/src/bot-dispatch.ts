import type { OrcaWorkerApi } from 'orca/worker'
import { randomUUID } from 'node:crypto'
import { getBase, prIdOf, type PR } from './core'
import { findSameVersionReview, reviewSummary, reviewDigest, reviewTimeline } from './review-history'
import { createDispatcher, confirmReasons, subjectOf, phaseOf, latestSent, UUID, DEFAULT_BOT, IN_FLIGHT, FINAL_PHASES, CliError, type Dispatcher, type LedgerEntry, type Bot, type Chat, type Watch } from './dispatch'
import { createOrcaCli, resolveBotTarget, cliWorkDir, type OrcaCli } from './orca-cli'
import { createTaskEngine, prBlock, PRE_SEND, TERMINAL, ATTENTION_TEXT, type CliTask, type Snapshot, type TargetNow, type TaskDeps, type Basis } from './review-tasks'
import type { ReviewKind } from './review-protocol'
import { PROFILES_KEY, PROFILE_LIMIT, profilesOf, migrateProfiles, profileView, typeLabel, isReviewType, scopeMatch, refCount, MODEL_RE, EFFORT_RE, REVIEW_TYPES, type ProfilesDoc, type BotProfile, type BotRefs } from './bot-profiles'
import { isCompletedReview } from './review-history'
import { aiGate, type AiGate } from './approval'
import { REUSE_SETTING, REUSE_DEFAULT_LIMIT, REUSE_MAX_LIMIT, REOPEN_DEFAULT, HOME_REPORT_DEFAULT, reuseSettingsOf, reuseSettingsPatch, soulHashOf, soulTextOf, soulCompat, planToken, type ChatPolicy } from './chat-reuse'
import { createHomeReporter, reportText, type HomeReporter } from './home-report'
import { join } from 'node:path'
import { fitEntries, fullerReplies, slimReplies, storeBytes, STORAGE_BUDGET } from './storage-fit'

const LEDGER = 'dispatchLedger', BOT_LEDGER = 'dispatchBotLedger', BOT = 'dispatchBot'
/** v0.7.2 dispatch settings (data center bots.json): mode, optional Model / Effort, and a revision the panel echoes. */
export const DISPATCH_SETTINGS = 'dispatchSettings.v1'
export type DispatchSettings = { mode: 'direct' | 'home'; model: string; effort: string; rev: number; origin?: string; updatedAt?: string }
/** The stored settings, or null when none are stored. Throws when the stored value is unusable. */
export function settingsOf(raw: unknown): DispatchSettings | null {
  if (raw === null || raw === undefined) return null
  const v: any = raw
  if (!v || typeof v !== 'object' || !['direct', 'home'].includes(v.mode)) throw new CliError('派送設定格式不正確，請到「設定 → 審核 Bot」重新儲存。', 'settings_corrupt')
  const model = typeof v.model === 'string' && /^[A-Za-z0-9._:\/-]{1,100}$/.test(v.model) ? v.model : ''
  const effort = model && typeof v.effort === 'string' && /^[a-z]{1,20}$/i.test(v.effort) ? v.effort : ''
  return { mode: v.mode, model, effort, rev: Number.isSafeInteger(v.rev) && v.rev > 0 ? v.rev : 1, ...(typeof v.origin === 'string' ? { origin: v.origin } : {}), ...(typeof v.updatedAt === 'string' ? { updatedAt: v.updatedAt } : {}) }
}
/** A request the relay has not answered after this long is no longer treated as in flight. */
const STUCK_MS = 20 * 60000
/** A failed single-PR refresh after a review is retried on a later status call, no sooner than this. */
const PR_RETRY_MS = 60000
const errorOf = (e: unknown) => ({ code: e instanceof CliError ? e.code : 'error', message: (e as Error)?.message || '未知錯誤' })

export type DispatchDeps = {
  /** A row this worker read from TFS; never a URL from the panel. */
  findRow: (key: string) => PR | undefined
  /** Reads the PR again from TFS right before sending. */
  fetchFresh: (row: PR) => Promise<PR>
}

/** Serializes async work; each call runs after the previous one settles. */
export function createLock() {
  let chain: Promise<unknown> = Promise.resolve()
  return <T>(fn: () => Promise<T>): Promise<T> => { const next = chain.then(fn, fn); chain = next.catch(() => {}); return next }
}

/**
 * Panel handlers for sending a PR to the review Bot through the relay terminal.
 * Ledger writes go through one lock and merge per PR, so concurrent sends and status refreshes
 * never overwrite each other. Only the relay start and enqueue are serialized; waiting for the
 * relay's answer happens outside the lock, so one slow send does not block another PR.
 */
/**
 * v0.7.1: the global default Bot. The saved choice when there is one: that Bot, or no Bot with the reason (deleted,
 * paused) — never another Bot in its place. With nothing saved, the one unpaused Bot named "PR 審核" (the long-standing
 * default, so a person who never chose keeps working); otherwise none.
 */
export function globalBotOf(saved: unknown, bots: Bot[]): { bot: Bot | null; code: string; issue: string } {
  const id = typeof saved === 'string' ? saved.trim().toLowerCase() : ''
  if (id) {
    if (!UUID.test(id)) return { bot: null, code: 'bot_global_invalid', issue: '全域預設 Bot 設定格式不正確，請重新選擇。' }
    const bot = bots.find(b => b.id.toLowerCase() === id)
    if (!bot) return { bot: null, code: 'bot_missing', issue: '全域預設 Bot 已不存在（可能已刪除），請重新選擇。' }
    if (bot.paused) return { bot: null, code: 'bot_paused', issue: '全域預設 Bot「' + bot.name + '」已暫停，請恢復或改選其他 Bot。' }
    return { bot, code: '', issue: '' }
  }
  const named = bots.filter(b => b.name === DEFAULT_BOT && !b.paused)
  if (named.length === 1) return { bot: named[0], code: '', issue: '' }
  return { bot: null, code: 'bot_unset', issue: '尚未設定全域預設 Bot，請到「設定 → 審核 Bot」選擇。' }
}

/** v0.8.0 what the send-time Skill reminder needs from the Skill manager (see worker.ts). */
export type SkillGate = {
  status: (botId: string) => Promise<{ state: string; message: string; installedVersion?: string | null; availableVersion?: string; access?: unknown; recovery?: unknown }>
  install: (botId: string) => Promise<{ ok: boolean; code: string; message: string; after?: string }>
  /** Review tasks of this Bot still running (an install waits for them; the reminder says so instead of offering it). */
  busy?: (botId: string) => Promise<number>
}
/** v0.8.0 the person's answer to each Bot's first-send Skill reminder (data center bots.json `skillPrompts`). */
export const SKILL_PROMPTS = 'skillPrompts.v1'
export type SkillPromptAnswer = 'installed' | 'skip'
/** States that never block a send but are worth one hint (update, repair, a conflict the plugin will not overwrite). */
const SKILL_HINT_STATES = ['update_available', 'corrupt', 'modified', 'conflict', 'newer_local']
export function skillPromptsOf(raw: unknown): { version: 1; bots: Record<string, { answer: SkillPromptAnswer; at: string }> } {
  const bots: Record<string, { answer: SkillPromptAnswer; at: string }> = {}
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) && (raw as any).bots && typeof (raw as any).bots === 'object' ? (raw as any).bots : {}
  for (const [k, v] of Object.entries(src)) if (UUID.test(k) && v && typeof v === 'object' && ['installed', 'skip'].includes((v as any).answer)) bots[k.toLowerCase()] = { answer: (v as any).answer, at: String((v as any).at || '') }
  return { version: 1, bots }
}

export function registerBotDispatch(orca: OrcaWorkerApi, deps: DispatchDeps, options: { dispatcher?: Dispatcher; resultWaitMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number
  /** v0.6.0: where the chosen Bot is kept (the data center); the send ledgers stay in Orca storage. */
  settings?: { get(key: string): Promise<any>; set(key: string, value: any): Promise<void> }
  /** v0.6.0: a reason no send may start now (the data center is switching), or ''. */
  paused?: () => string
  /**
   * v0.7.1: the Bot a PR is meant for (repository > project > global), resolved with the global default Bot the worker
   * read itself, or null when the routing setting cannot be read. Dispatch still goes to one Bot (the global default);
   * a PR meant for another Bot is refused.
   */
  route?: (pr: PR, globalId: string) => Promise<{ botId: string; source: string } | null>
  /** v0.7.2: the Orca CLI channel, its task engine's brief directory and timing (tests). */
  cli?: OrcaCli; briefDir?: string; taskTiming?: TaskDeps['timing']; log?: (m: string) => void; autoStart?: boolean
  /** v0.7.3: the official Skill in a Bot home (chooses the brief text). */
  skillOf?: TaskDeps['skillOf']
  /** Acceptance fix: true while a Bot's Skill is being installed or updated (its new tasks wait). */
  skillBusy?: TaskDeps['skillBusy']
  /** v0.8.0: the project / repository defaults, for unlinking a Bot (where it is used) and the profile migration. */
  routing?: { load(force?: boolean): Promise<void>; readonly ready: boolean; refs(botId: string): BotRefs['scopes']; replaceBot(from: string, to: string): Promise<number>; botIds(): string[] }
  /**
   * v0.8.0 first-send Skill reminder: the Bot's Skill state as its home has it now, and the plugin's own install (the
   * v0.7.3 manager: Bot lock, backup, journal, refuses while the Bot has running reviews). Absent: no reminder.
   */
  skillGate?: SkillGate
  /** v0.9.0 sha256 of a Bot's SOUL.md (tests replace the disk read). */
  soulOf?: TaskDeps['soulOf']
  /** v0.9.1 Home Chat completion report timing (tests). */
  reportTiming?: Parameters<typeof createHomeReporter>[0]['timing'] } = {}) {
  const d = options.dispatcher ?? createDispatcher()
  const cli = options.cli ?? createOrcaCli()
  const settings = options.settings ?? orca.storage
  const paused = options.paused ?? (() => '')
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
  const now = options.now ?? Date.now
  const resultWaitMs = options.resultWaitMs ?? 75000
  // Host messages must be plain JSON: an `undefined` field makes Orca reject the whole value ("Invalid input").
  const clean = (value: unknown): any => JSON.parse(JSON.stringify(value ?? null))
  const handle = (name: string, fn: (input: any) => Promise<unknown>) => orca.panels.handle(name, async (input: any) => clean(await fn(input)))
  const relayLock = createLock(), ledgerLock = createLock()
  const sendingKeys = new Set<string>(), refreshingPr = new Set<string>()
  const skillGate = options.skillGate
  const promptLock = createLock()
  const ledger = async (): Promise<Record<string, LedgerEntry>> => { const v = await orca.storage.get(LEDGER); return v && typeof v === 'object' && !Array.isArray(v) ? v as any : {} }
  const botKey = (prKey: string, botId: string) => JSON.stringify([prKey, botId])
  const botLedger = async (): Promise<Record<string, LedgerEntry>> => { const v = await orca.storage.get(BOT_LEDGER); return v && typeof v === 'object' && !Array.isArray(v) ? v as any : {} }
  // Preserve both capped ledgers once per worker, before later saves can evict entries.
  const migrateStorageHistory = async () => {
    for (const source of [LEDGER, BOT_LEDGER]) {
      try {
        const entries = source === LEDGER ? await ledger() : await botLedger()
        for (const e of Object.values(entries)) d.history?.ingest(e, source)
      } catch (e: any) { console.error('[TFSPR review-history] migration failed', source, String(e?.code || 'storage_read_failed')) }
    }
    d.migrateHistory?.()
  }
  const historyReady = migrateStorageHistory()
  /**
   * v0.10.1 a ledger under Orca's size limit (storage-fit.ts). Never touched: the record being written, a task the engine
   * still has unfinished, and an old relay request that may still get its answer. The engine is asked rather than the
   * ledger's own copy, which stays behind when an earlier mirror write failed.
   */
  async function fitLedger(entries: [string, LedgerEntry][], writing: string): Promise<[string, LedgerEntry][]> {
    if (storeBytes(entries) <= STORAGE_BUDGET) return entries
    const open = await engine.active().then(l => new Set(l.map(t => t.requestId)), () => null)
    const relayOpen = (e: LedgerEntry) => IN_FLIGHT.includes(e.state) || e.state === 'accepted' && !FINAL_PHASES.includes(phaseOf(e)) && now() - Date.parse(e.at) < 24 * 3600000
    return fitEntries(entries, e => e.requestId === writing || (e.comm === 2 ? open ? open.has(e.requestId) : !TERMINAL.includes(e.task as any) : relayOpen(e)))
  }
  /** Read-merge-write of one entry under the ledger lock; the newest updatedAt wins for that PR. */
  const save = (entry: LedgerEntry) => ledgerLock(async () => {
    await historyReady
    d.history?.ingest(entry, 'dispatchLedger')
    const all = await ledger(), byBot = await botLedger(), key = botKey(entry.prKey, entry.botId)
    const latest = all[entry.prKey]
    if (latest && !byBot[botKey(latest.prKey, latest.botId)]) byBot[botKey(latest.prKey, latest.botId)] = latest
    const current = byBot[key] ?? (all[entry.prKey]?.botId === entry.botId ? all[entry.prKey] : undefined)
    if (current && current.requestId !== entry.requestId && Date.parse(current.at) > Date.parse(entry.at)) return current
    if (current && current.requestId === entry.requestId) {
      // Same request saved from two places: keep whatever either side learned.
      if (!IN_FLIGHT.includes(current.state) && IN_FLIGHT.includes(entry.state)) { entry.state = current.state; for (const k of ['messageId', 'reason', 'code'] as const) { if (current[k]) entry[k] = current[k]; else delete entry[k] } }
      if (!entry.chatId && current.chatId) { entry.chatId = current.chatId; entry.chatTitle = current.chatTitle; delete entry.chatsBefore }
      if ((current.replies?.length ?? 0) > (entry.replies?.length ?? 0)) entry.replies = current.replies
      const known = entry.replies
      if (current.refreshedFor === entry.requestId && entry.refreshedFor !== entry.requestId) { entry.refreshedFor = current.refreshedFor; delete entry.refreshError; delete entry.refreshTriedAt }
      if (!entry.watch && current.watch) entry.watch = current.watch
      // v0.7.2 CLI tasks: the engine's newer record (higher seq) wins for every task field.
      if (entry.comm === 2 && (current.seq ?? 0) > (entry.seq ?? 0)) { const keep = { refreshedFor: entry.refreshedFor, refreshError: entry.refreshError, refreshTriedAt: entry.refreshTriedAt }; Object.assign(entry, current, Object.fromEntries(Object.entries(keep).filter(([, v]) => v !== undefined))) }
      // v0.10.1 the full text of a reply is never replaced by its cut copy.
      entry.replies = fullerReplies(fullerReplies(entry.replies, current.replies), known)
    }
    byBot[key] = clean(entry)
    const botKeep = Object.entries(byBot).sort((a, b) => Date.parse(b[1].updatedAt) - Date.parse(a[1].updatedAt)).slice(0, 500)
    await orca.storage.set(BOT_LEDGER, clean(Object.fromEntries(await fitLedger(botKeep, entry.requestId))))
    if (!all[entry.prKey] || all[entry.prKey].requestId === entry.requestId || Date.parse(all[entry.prKey].at) <= Date.parse(entry.at)) all[entry.prKey] = clean(entry)
    const keep = Object.values(all).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, 500)
    await orca.storage.set(LEDGER, clean(Object.fromEntries(await fitLedger(keep.map(e => [e.prKey, e]), entry.requestId))))
    return entry
  })

  // ---- v0.7.2 Orca CLI channel: dispatch settings, the authoritative target, the task engine ------------------------
  /** Settings as the worker uses them. Nothing stored: an install with earlier sends or a saved Bot keeps Home Chat mode; a new one sends directly. */
  async function dispatchSettings(): Promise<DispatchSettings & { explicit: boolean }> {
    const stored = settingsOf(await settings.get(DISPATCH_SETTINGS))
    if (stored) return { ...stored, explicit: true }
    let existing = false
    try { existing = !!(await settings.get(BOT)) || Object.keys(await ledger()).length > 0 } catch {}
    const value: DispatchSettings = { mode: existing ? 'home' : 'direct', model: '', effort: '', rev: 1, origin: existing ? 'upgrade' : 'new', updatedAt: new Date(now()).toISOString() }
    // Written once, so the choice never changes behind the person's back later (e.g. after the first send).
    try { await settings.set(DISPATCH_SETTINGS, value) } catch {}
    return { ...value, explicit: false }
  }
  // ---- v0.8.0 associated Bots (bot-profiles.ts) ---------------------------------------------------------------------
  const profileLock = createLock()
  const lc = (v: unknown) => String(v ?? '').trim().toLowerCase()
  /**
   * The stored profiles. None stored yet (an upgrade from v0.7.x or a new install): created once from what the install
   * already has (migrateProfiles), so the global Bot keeps its dispatch settings and nothing has to be set again. Before
   * the first write the 「PR 審核」 fallback of v0.7.x needs Orca's Bot list; when that cannot be read and no global Bot
   * was saved, nothing is written now (tried again on the next read) rather than losing that choice.
   */
  async function readProfiles(listed?: Bot[] | null): Promise<ProfilesDoc> {
    const doc = profilesOf(await settings.get(PROFILES_KEY))
    if (doc) return doc
    return profileLock(async () => {
      const again = profilesOf(await settings.get(PROFILES_KEY))
      if (again) return again
      const saved = await settings.get(BOT)
      let bots = listed ?? null
      if (!bots) try { bots = await cli.bots() } catch { bots = null }
      const savedId = lc(saved)
      if (!savedId && !bots) throw new CliError('無法讀取 Orca 的 Bot 清單，暫時無法建立已關聯 Bot 設定；請稍後再試。', 'bot_list_failed')
      const named = !savedId && bots ? bots.filter(b => b.name === DEFAULT_BOT && !b.paused) : []
      // A malformed v0.7.2 dispatch setting stops the migration (reported), never replaced by a default mode.
      const ds: DispatchSettings = await dispatchSettings()
      let routed: string[] = []
      if (options.routing) { try { await options.routing.load(true); if (options.routing.ready) routed = options.routing.botIds() } catch {} }
      const names: Record<string, string> = {}
      for (const b of bots || []) names[lc(b.id)] = b.name
      const m = migrateProfiles({ savedGlobal: saved, namedFallback: named.length === 1 ? named[0].id : '', dispatch: ds, routed, names, now: new Date(now()).toISOString() })
      await settings.set(PROFILES_KEY, m.doc)
      // The 「PR 審核」 Bot v0.7.x used without a saved choice is written as the explicit global default (it no longer guesses by name).
      if (m.global) await settings.set(BOT, m.global)
      return m.doc
    })
  }
  /** Read-modify-write of the profiles under one lock (never two writers on the same document). */
  const writeProfiles = <T>(fn: (doc: ProfilesDoc) => Promise<T> | T) => profileLock(async () => {
    const doc = profilesOf(await settings.get(PROFILES_KEY))
    if (!doc) throw new CliError('已關聯 Bot 設定尚未建立，請重新整理後再試。', 'profiles_missing')
    const out = await fn(doc)
    await settings.set(PROFILES_KEY, doc)
    return out
  })
  /** v0.7.x reads `dispatchSettings.v1`: the global Bot's settings are mirrored there (best effort) so a downgrade keeps them. */
  async function mirrorGlobal(p: BotProfile | undefined) {
    if (!p) return
    try { await settings.set(DISPATCH_SETTINGS, { mode: p.mode, model: p.mode === 'direct' ? p.model : '', effort: p.mode === 'direct' ? p.effort : '', rev: p.rev, origin: 'v0.8-global', updatedAt: new Date(now()).toISOString() }) } catch {}
  }
  /**
   * The global default Bot: the saved choice when it is an associated Bot that Orca lists unpaused; otherwise none, with
   * the reason (never another Bot in its place, never a Bot found by its name).
   */
  function globalOf(saved: unknown, doc: ProfilesDoc, bots: Bot[] | null): { id: string; bot: Bot | null; code: string; issue: string } {
    const id = lc(saved)
    if (!id) return { id: '', bot: null, code: 'bot_unset', issue: '尚未設定全域預設 Bot。' }
    if (!UUID.test(id)) return { id: '', bot: null, code: 'bot_global_invalid', issue: '全域預設 Bot 設定格式不正確，請重新選擇。' }
    const p = doc.bots[id], bot = bots?.find(b => lc(b.id) === id) ?? null
    if (!p) return { id, bot: null, code: 'bot_unlinked', issue: '全域預設 Bot 沒有關聯到外掛（' + (bot ? '「' + bot.name + '」' : id.slice(0, 8) + '…') + '），請重新關聯或改選。' }
    if (!bots) return { id, bot: null, code: '', issue: '' }
    if (!bot) return { id, bot: null, code: 'bot_missing', issue: '全域預設 Bot「' + (p.name || id.slice(0, 8)) + '」已不存在（可能已刪除），請重新選擇。' }
    if (bot.paused) return { id, bot: null, code: 'bot_paused', issue: '全域預設 Bot「' + bot.name + '」已暫停，請恢復或改選其他 Bot。' }
    return { id, bot, code: '', issue: '' }
  }
  const WHERE: Record<string, string> = { manual: '本次指定的', repo: '存放庫指定的', project: '專案指定的', global: '全域預設' }
  /**
   * The Bot and settings a PR goes to right now, read by the worker itself (v0.8.0): a one-off choice (`manual`, which
   * must be an associated Bot) or else repository > project > global. The chosen Bot must be associated, listed by Orca
   * and unpaused; any problem is reported for that level and nothing is sent — no other level or Bot is tried instead.
   * Each Bot uses its own profile (dispatch mode, Model, Effort, review type). A read failure is reported as such.
   */
  async function targetNow(pr: { projectId?: string; repoId?: string }, manual?: string): Promise<TargetNow & { bot?: Bot; profile?: BotProfile; settings?: DispatchSettings }> {
    let saved: unknown, listed: Bot[], doc: ProfilesDoc
    try { listed = await cli.bots() } catch (e) { return { ok: false, code: errorOf(e).code === 'no_cli' ? 'no_cli' : 'bot_list_failed', message: '無法讀取 Orca 的 Bot 清單（' + errorOf(e).message + '），未送出。' } }
    // The profiles first: their one-time migration may write the global default v0.7.x used implicitly.
    try { doc = await readProfiles(listed) } catch (e) { return { ok: false, code: 'target_unknown', message: '無法讀取已關聯 Bot 設定（' + errorOf(e).message + '），未送出。' } }
    try { saved = await settings.get(BOT) } catch (e) { return { ok: false, code: 'bot_global_unknown', message: '無法讀取全域預設 Bot 設定（' + errorOf(e).message + '），未送出。' } }
    const g = globalOf(saved, doc, listed)
    let botId: string, source: string
    if (manual !== undefined) {
      botId = lc(manual); source = 'manual'
      if (!UUID.test(botId)) return { ok: false, code: 'bot_invalid', message: '指定的 Bot ID 格式不正確，未送出。' }
    } else {
      const r = options.route ? await options.route({ projectId: pr.projectId, repoId: pr.repoId } as PR, g.id).catch(() => null) : { botId: g.id, source: g.id ? 'global' : 'none' }
      if (!r) return { ok: false, code: 'bot_route_unknown', message: '無法讀取 Bot 關聯設定，無法確認這個 PR 應由哪個 Bot 審核，未送出。' }
      botId = lc(r.botId); source = r.source
      if (!botId) return { ok: false, code: g.code === 'bot_global_invalid' ? g.code : 'bot_unset', message: (g.code === 'bot_global_invalid' ? g.issue : '沒有預設審核 Bot（全域、專案與存放庫都沒有指定）；可從送審按鈕的選單手動選擇 Bot，或到「設定 → 審核 Bot」設定全域預設。') + '未送出。' }
      if (source === 'global' && g.code) return { ok: false, code: g.code, message: g.issue + '未送出。' }
    }
    const where = WHERE[source] || '', p = doc.bots[botId], bot = listed.find(b => lc(b.id) === botId)
    const fix = source === 'manual' ? '請改選其他 Bot。' : source === 'global' ? '請到「設定 → 審核 Bot」重新選擇。' : '請恢復繼承或改指定其他 Bot；不會改送其他 Bot。'
    if (!p) return { ok: false, code: 'bot_unlinked', message: where + ' Bot' + (bot ? '「' + bot.name + '」' : '（' + botId.slice(0, 8) + '…）') + '沒有關聯到外掛（可能已解除關聯，或是匯入自其他電腦的設定）；' + fix + '未送出。' }
    if (!bot) return { ok: false, code: 'bot_missing', message: where + ' Bot「' + (p.name || botId.slice(0, 8)) + '」在 Orca 已不存在（可能已刪除）；' + fix + '未送出。' }
    if (bot.paused) return { ok: false, code: 'bot_paused', message: where + ' Bot「' + bot.name + '」已暫停；請在 Orca 恢復，或' + fix.replace(/^請/, '') + '未送出。' }
    const home = p.mode === 'home'
    const snapshot: Snapshot = { botId, botName: bot.name, agent: bot.agent || '', model: home ? '' : p.model, effort: home ? '' : p.effort, mode: p.mode, rev: p.rev, routeSource: source, reviewType: p.reviewType, reviewLabel: typeLabel(p) }
    return { ok: true, snapshot, bot, profile: p, settings: { mode: p.mode, model: p.model, effort: p.effort, rev: p.rev } }
  }
  const UNREADABLE = ['target_unknown', 'bot_global_unknown', 'bot_list_failed', 'no_cli', 'bot_route_unknown']
  const engine = createTaskEngine({
    cli, storage: orca.storage, history: () => d.history, log: options.log ?? (m => { try { orca.log?.(m) } catch {} }), now, timing: options.taskTiming,
    briefDir: options.briefDir ?? join(cliWorkDir(), 'briefs'), paused, skillOf: options.skillOf, skillBusy: options.skillBusy,
    // v0.9.0 chat continuation: the bindings live in the data center's SQLite history (none with a JSON history).
    chats: () => { const h: any = d.history; return h && h.engine === 'sqlite' && !h.closed && h.chats ? h.chats : undefined },
    reuseLimit: async () => reuseSettingsOf(await settings.get(REUSE_SETTING)).limit,
    soulOf: options.soulOf ?? soulHashOf,
    // v0.9.1 a continued chat's tab is shown again (no focus) while the setting is on.
    reopenTab: async () => reuseSettingsOf(await settings.get(REUSE_SETTING)).reopenTab,
    // v0.9.1 a closed Home Chat review: the optional summary to its own Home Chat (decided and sent by the reporter).
    onFinished: t => { void queueReport(t).catch(() => {}) },
    mirror: async t => { await historyReady; return save(t as unknown as LedgerEntry) },
    // A setting or list that cannot be read right now is "unknown" (a person checks); anything else means the target moved.
    // A one-off choice stays the task's own: re-checked as that same Bot, never re-resolved to a default.
    targetOf: async t => { const r = await targetNow({ projectId: t.projectId, repoId: t.repositoryId }, t.snapshot?.routeSource === 'manual' ? t.botId : undefined); return r.ok ? { ok: true, snapshot: r.snapshot } : { ok: false, code: UNREADABLE.includes(r.code) ? 'target_unknown' : 'target_changed', message: r.message } },
    prVersion: async t => { const row = deps.findRow(t.prKey); if (!row) return null; const pr = await deps.fetchFresh(row); return pr.web === t.prUrl ? { sourceSha: pr.sourceCommit || '', targetSha: pr.targetCommit || '' } : null },
  })
  // ---- v0.9.1 Home Chat completion report (home-report.ts) -------------------------------------------------------------
  const reporter: HomeReporter = createHomeReporter({
    cli, storage: orca.storage, now, timing: options.reportTiming, log: options.log ?? (m => { try { orca.log?.(m) } catch {} }),
    enabled: async () => reuseSettingsOf(await settings.get(REUSE_SETTING)).homeReport,
    // Another hand-over of the same Bot through its Home Chat is on its way: the report waits (never interleaved with a brief).
    handing: async botId => (await engine.active()).some(x => lc(x.botId) === lc(botId) && x.mode === 'home' && ['queued', 'sending', 'delegating'].includes(x.task)),
  })
  /** The round of this review: this Bot's completed reviews of the PR in the history, this one included (null when unknown). */
  const roundOfTask = (t: CliTask): number | null => { try { const list: any[] = d.history?.query({ prUrl: t.prUrl }) ?? []; const n = list.filter(r => lc(r.botId) === lc(t.botId) && isCompletedReview(r)).length; return n || null } catch { return null } }
  async function queueReport(t: CliTask) {
    if (t.mode !== 'home') return
    const r = t.reports?.[0]
    await reporter.queue(t, reportText(t, r ? { phase: r.phase, review: r.review, failureReason: r.failureReason } : undefined, roundOfTask(t)))
  }
  // Unfinished tasks continue as soon as the worker starts (a statusBarItems plugin's worker runs while enabled).
  if (options.autoStart !== false) void historyReady.then(() => engine.resume()).then(n => { if (n) try { orca.log?.('[TFSPR] 接續追蹤 ' + n + ' 個審核任務') } catch {} }).catch(() => {})
  if (options.autoStart !== false) void reporter.resume().catch(() => {})
  /** A Bot's open chats and opening one, through the one CLI module (the old dispatcher's own CLI caller serves only the legacy relay start). */
  const chatsOf = async (bot: { id: string; name?: string; paused?: boolean }): Promise<{ id: string; title: string; home?: boolean; at?: number }[]> => (await cli.botChats(bot.id)).chats.filter(c => !c.closed).map(c => ({ id: c.id, title: c.title, home: c.home, at: c.at }))
  const openChatOf = async (bot: { id: string }, chatId: string) => { if (!UUID.test(chatId)) throw new CliError('Chat ID 不正確。', 'bad_chat'); return cli.openChat(bot.id, chatId) }
  /** The engine's record of a CLI task is the live one; the ledger keeps a mirror of it. */
  async function liveTask(entry: LedgerEntry): Promise<LedgerEntry> {
    const live = await engine.get(entry.requestId).catch(() => undefined)
    return live && (live.seq ?? 0) > (entry.seq ?? 0) ? { ...entry, ...(live as unknown as LedgerEntry), refreshedFor: entry.refreshedFor, ...(entry.refreshError ? { refreshError: entry.refreshError, refreshTriedAt: entry.refreshTriedAt } : {}) } : entry
  }

  /** v0.10.1 a status read never fails because its ledger copy could not be written (the engine's record is the live one). */
  const saveRead = (entry: LedgerEntry) => save(entry).catch(e => { try { orca.log?.('[TFSPR] 派送紀錄無法存檔：' + errorOf(e).message.slice(0, 200)) } catch {} return entry })
  /** v0.10.1 the entry as the panel gets it: with the task's failed write, if any (never stored). */
  const withSaveIssue = (entry: LedgerEntry): LedgerEntry => { const issue = entry.comm === 2 ? engine.saveIssue(entry.requestId) : undefined; return issue ? { ...entry, saveError: issue } as LedgerEntry : entry }
  /** Pull the relay's result and the Bot's replies into the ledger entry. */
  async function refresh(entry: LedgerEntry): Promise<LedgerEntry> {
    let changed = false
    const stamp = () => { entry.updatedAt = new Date(now()).toISOString(); changed = true }
    if (entry.comm === 2) {
      // CLI task: the engine tracks it; only the one-PR re-read after a final result happens here.
      const live = await liveTask(entry)
      if (live !== entry) { entry = live; changed = true }
      if (TERMINAL.includes(entry.task as any) && entry.savedAt) await refreshPr(entry, stamp)
      return changed ? saveRead(entry) : entry
    }
    if (IN_FLIGHT.includes(entry.state)) {
      const r = d.result(entry.requestId)
      if (r && r.state && r.state !== entry.state) { entry.state = r.state; for (const k of ['messageId', 'reason', 'code'] as const) { if (r[k]) entry[k] = String(r[k]); else delete entry[k] }; stamp() }
      else if (!r && !sendingKeys.has(entry.prKey) && now() - Date.parse(entry.at) > STUCK_MS) {
        // The relay never answered (closed, or its files were cleaned): stop blocking new sends.
        if (d.withdraw(entry.requestId)) Object.assign(entry, { state: 'expired', reason: '中繼沒有取件，已撤回，未送出。' })
        else Object.assign(entry, { state: 'unknown', reason: '超過 20 分鐘沒有中繼結果，無法確認是否送出；請到 Bot chat 確認。' })
        stamp()
      }
    }
    if (entry.messageId) {
      const replies = d.replies(entry.messageId)
      // A record whose replies were cut to save space is not filled again from the relay files (only new answers are).
      const same = JSON.stringify(entry.replies ?? [])
      if (JSON.stringify(replies) !== same && JSON.stringify(slimReplies(replies as any[])) !== same) { entry.replies = replies; stamp() }
    }
    if (entry.chatMode === 'review') {
      // The review chat Home Chat opened: from its own status line, or found by the relay through the request ID in its title.
      const t = d.tracking(entry.requestId)
      const reported = [...(entry.replies ?? [])].reverse().find(r => r.requestId === entry.requestId && !!r.chatId && UUID.test(r.chatId))?.chatId
      const chatId = reported || (t && UUID.test(String(t.chatId)) ? String(t.chatId).toLowerCase() : '')
      if (chatId && chatId !== entry.chatId) { entry.chatId = chatId; delete entry.chatTitle; stamp() }
      if (t) {
        // Only reminders Orca accepted (records before 0.4.5 have no state): a failed or unknown send is not shown as sent.
        const alerts = (Array.isArray(t.alerts) ? t.alerts : []).filter((a: any) => a && (a.state === undefined || a.state === 'sent')), last = alerts[alerts.length - 1]
        const watch: Watch = { state: String(t.state || ''), alerts: alerts.length, ...(last ? { lastAlertAt: String(last.at), lastAlertKind: String(last.kind) } : {}), timedOutAt: t.timedOutAt ? String(t.timedOutAt) : null }
        if (JSON.stringify(watch) !== JSON.stringify(entry.watch ?? null)) { entry.watch = watch; stamp() }
      }
    }
    await refreshPr(entry, stamp)
    return changed ? saveRead(entry) : entry
  }
  /**
   * Once a review is really completed or failed, read that one PR again (status, commits) instead of the whole list.
   * Only a successful read records refreshedFor; a failure is kept and retried later, never touching the review state.
   */
  async function refreshPr(entry: LedgerEntry, stamp: () => void) {
    if (!FINAL_PHASES.includes(phaseOf(entry)) || entry.refreshedFor === entry.requestId || refreshingPr.has(entry.requestId)) return
    if (entry.refreshTriedAt && now() - Date.parse(entry.refreshTriedAt) < PR_RETRY_MS) return
    const row = deps.findRow(entry.prKey)
    if (!row) return // Not in any list now: nothing to update; tried again when it is listed.
    refreshingPr.add(entry.requestId)
    try { await deps.fetchFresh(row); entry.refreshedFor = entry.requestId; delete entry.refreshError; delete entry.refreshTriedAt }
    catch (e) { entry.refreshError = errorOf(e).message.slice(0, 200); entry.refreshTriedAt = new Date(now()).toISOString() }
    finally { refreshingPr.delete(entry.requestId); stamp() }
  }
  /**
   * Writes a send the relay remembers back into the ledger (plugin storage is cleared by a reinstall; the relay
   * directory is not). A review that already ended counts as re-read: a reinstall never triggers a burst of TFS reads.
   */
  async function restore(record: LedgerEntry, prKey: string): Promise<LedgerEntry> {
    const entry: LedgerEntry = { ...record, prKey }
    if (entry.messageId && FINAL_PHASES.includes(phaseOf({ requestId: entry.requestId, replies: d.replies(entry.messageId) }))) entry.refreshedFor = entry.requestId
    return save(entry)
  }
  /** Keys this worker already looked up in the relay files; a PR is looked up once, not on every status poll. */
  const restoreTried = new Set<string>()
  const latest = (list: Chat[]) => list.reduce<Chat | undefined>((a, c) => !a || (c.at ?? 0) > (a.at ?? 0) ? c : a, undefined)
  async function findChat(entry: LedgerEntry, attempts: number) {
    const before = new Set(entry.chatsBefore ?? [])
    for (let i = 0; i < attempts; i++) {
      try {
        const chat = latest((await chatsOf({ id: entry.botId, name: entry.botName, paused: false })).filter(c => entry.chatMode === 'home' ? c.home === true : entry.chatMode === 'review' ? c.title.includes(entry.requestId) : !before.has(c.id) && c.title.includes(subjectOf(entry.prId))))
        if (chat) { entry.chatId = chat.id; entry.chatTitle = chat.title; delete entry.chatsBefore; entry.updatedAt = new Date(now()).toISOString(); return save(entry) }
      } catch {}
      if (i < attempts - 1) await sleep(1500)
    }
    return entry
  }

  handle('reviewHistory.query', async (input: any) => { await historyReady; return d.history?.query(input || {}) ?? [] })
  /** Shared result data for one PR (latest result, every review, counts, version against the given latest SHAs). Not used by the list rendering. */
  handle('reviewHistory.summary', async (input: any) => {
    await historyReady
    const prUrl = String(input?.prUrl ?? ''), botId = UUID.test(String(input?.botId ?? '')) ? String(input.botId) : undefined
    if (!prUrl) return { latest: null, history: [] }
    return reviewSummary(d.history?.query({ prUrl }) ?? [], { sourceSha: input?.sourceSha ?? null, targetSha: input?.targetSha ?? null }, botId)
  })
  /**
   * Review data of the listed PRs in one call, for the list badge and its tooltip (which never fetch on hover).
   * Each PR uses the Bot of its tracked send (or the selected Bot when nothing was sent from this panel), the request
   * the ledger tracks, and the PR's latest Source/Target SHA as this worker read them from TFS. Records are read through
   * the history index and kept until that PR's index or record files change; nothing here calls TFS, Orca or a Bot.
   */
  const recordCache = new Map<string, { stamp: string; records: any[] }>()
  const recordsOf = (prUrl: string) => {
    const h = d.history
    if (!h) return []
    const stamp = h.stamp?.({ prUrl }) ?? null, hit = recordCache.get(prUrl)
    if (stamp !== null && hit && hit.stamp === stamp) return hit.records
    const records = stamp === 'none' ? [] : h.query({ prUrl })
    recordCache.delete(prUrl)
    // Kept only when nothing changed while reading; otherwise the next call reads again.
    const after = h.stamp?.({ prUrl }) ?? null
    if (after !== null && after === stamp) { recordCache.set(prUrl, { stamp: after, records }); if (recordCache.size > 300) recordCache.delete(recordCache.keys().next().value as string) }
    return records
  }
  handle('reviewHistory.digests', async (input: any) => {
    await historyReady
    const keys: string[] = Array.isArray(input?.keys) ? input.keys.slice(0, 100).map(String) : []
    const selected = UUID.test(String(input?.botId ?? '')) ? String(input.botId).toLowerCase() : ''
    // v0.8.0: the Bot whose record the panel shows for a PR (a one-off choice, or the record it holds); its own last
    // request is used, so the badge and the button never mix two Bots.
    const asked: Record<string, string> = input?.bots && typeof input.bots === 'object' ? input.bots : {}
    const all = await ledger(), byBot = Object.keys(asked).length ? await botLedger() : {}, out: Record<string, unknown> = {}
    // v0.8.0: the Bot each PR goes to by default (repository > project > global), so its badge never shows another Bot's
    // result as that Bot's. Unreadable routing: the global default only.
    let savedGlobal = ''
    try { savedGlobal = lc(await settings.get(BOT)) } catch {}
    for (const key of keys) {
      const row = deps.findRow(key)
      if (!row || !row.web) continue
      const want = UUID.test(String(asked[key] ?? '')) ? String(asked[key]).toLowerCase() : ''
      const own = !want || all[key]?.botId === want ? all[key] : byBot[botKey(key, want)]
      const entry = own && own.prUrl === row.web ? own : undefined
      let expected = savedGlobal || selected
      if (options.route) { const r = await options.route(row, savedGlobal).catch(() => null); if (r) expected = lc(r.botId) }
      const botId = want || entry?.botId || expected
      if (!UUID.test(botId)) continue
      try {
        const digest = reviewDigest(recordsOf(row.web), { sourceSha: row.sourceCommit, targetSha: row.targetCommit }, { botId, prUrl: row.web, requestId: entry?.requestId, expectedBotId: UUID.test(expected) ? expected : undefined })
        if (digest.current || digest.lastValid || digest.others.length) out[key] = digest
      } catch { /* history unreadable for this PR: the badge falls back to the dispatch record */ }
    }
    return out
  })
  /**
   * Every review task of one PR (all Bots) for its open detail, newest first, in pages, with per-Bot trends. Read from the
   * same cached history records as the list digests; nothing here calls TFS, Orca or a Bot. Local to this computer.
   */
  handle('reviewHistory.detail', async (input: any) => {
    await historyReady
    const row = deps.findRow(String(input?.key ?? ''))
    if (!row || !row.web) throw Object.assign(new Error('清單已過期，請重新整理。'), { code: 'conflict' })
    const entry = (await ledger())[row.key], selected = UUID.test(String(input?.botId ?? '')) ? String(input.botId) : ''
    const botId = entry && entry.prUrl === row.web ? entry.botId : selected
    const f = input?.filter && typeof input.filter === 'object' ? input.filter : {}
    const pick = (v: unknown) => typeof v === 'string' && /^[a-z0-9-]{1,40}$/i.test(v) ? v : ''
    return reviewTimeline(recordsOf(row.web), { sourceSha: row.sourceCommit, targetSha: row.targetCommit }, { prUrl: row.web, botId, offset: input?.offset, limit: input?.limit, now: now(), filter: { bot: pick(f.bot), type: pick(f.type), round: pick(f.round), outcome: pick(f.outcome), version: pick(f.version) } })
  })
  /**
   * Opens the review chat recorded for exactly this request (never the latest review's chat). The chat must still be one
   * of the Bot's open chats; a closed one is reported, and nothing is recreated or sent again.
   */
  handle('reviewHistory.openChat', async (input: any) => {
    await historyReady
    const row = deps.findRow(String(input?.key ?? '')), id = String(input?.requestId ?? '').toLowerCase()
    const missing = { opened: false, message: '找不到這次審核的紀錄。' }
    if (!row || !UUID.test(id)) return missing
    const rec = (d.history?.query({ requestId: id }) ?? [])[0]
    if (!rec || rec.prUrl !== row.web) return missing
    if (!UUID.test(String(rec.chatId)) || !UUID.test(String(rec.botId))) return { opened: false, message: '這次審核沒有可靠的審核 chat 紀錄。' }
    let listed: Chat[]
    try { listed = await chatsOf({ id: rec.botId, name: rec.botName || '', paused: false }) } catch { return { opened: false, message: '無法讀取 Bot 的 chat 清單，請稍後再試。' } }
    if (!listed.some(c => c.id === rec.chatId)) return { opened: false, message: '這次審核的 chat 已不存在或已關閉；歷程內容仍可閱讀。' }
    try { await openChatOf({ id: rec.botId }, rec.chatId); return { opened: true } } catch (e) { return { opened: false, message: errorOf(e).message } }
  })
  // ---- v0.10.0 PR approval: the AI side of one PR (approval.ts aiGate) --------------------------------------------------
  const lowUrl = (row: PR) => row.web
  /** Read now (the history itself, every task record, the legacy ledger): used right before an approval. Throws when unreadable. */
  async function approvalAi(row: PR, latest: { sourceSha: string; targetSha: string }): Promise<AiGate> {
    await historyReady
    const h = d.history
    if (!h || (h as any).closed) throw new CliError('審核歷程目前無法讀取，無法確認 AI 審核結果，未核准。', 'history_unavailable')
    const records = h.query({ prUrl: lowUrl(row) })
    const active = await engine.activeFor({ prKey: row.key, prUrl: row.web })
    const legacy = (await ledger())[row.key]
    return aiGate(records, latest, { active, legacyBusy: !!legacy && legacy.comm !== 2 && legacy.prUrl === row.web && IN_FLIGHT.includes(legacy.state) })
  }
  /** For list rows: cached history records and one read of the task records; never throws (an unreadable PR is left out). */
  async function approvalAiCached(rows: PR[]): Promise<Map<string, AiGate>> {
    await historyReady
    const out = new Map<string, AiGate>()
    let active: CliTask[] = [], all: Record<string, LedgerEntry> = {}
    try { active = await engine.active(); all = await ledger() } catch { return out }
    for (const row of rows) {
      try {
        const legacy = all[row.key]
        out.set(row.key, aiGate(recordsOf(row.web), { sourceSha: row.sourceCommit, targetSha: row.targetCommit }, { active: active.filter(t => t.prKey === row.key || t.prUrl === row.web), legacyBusy: !!legacy && legacy.comm !== 2 && legacy.prUrl === row.web && IN_FLIGHT.includes(legacy.state) }))
      } catch {}
    }
    return out
  }
  handle('reviewHistory.retry', async () => { await historyReady; await migrateStorageHistory(); d.history?.retry(); return d.history?.diagnostics() ?? null })
  /**
   * v0.8.0 Orca's Bots, the global default and the associated Bots (each with the Bot as Orca lists it now). A settings
   * file that cannot be read is reported as such, never covered by a Bot found by its name.
   */
  handle('bot.list', async () => {
    let bots: Bot[]
    try { bots = await cli.bots() } catch (e) { return { ok: false, bots: [], selected: '', profiles: [], error: errorOf(e), relay: d.relayStatus() } }
    let saved: unknown, doc: ProfilesDoc
    try { doc = await readProfiles(bots); saved = await settings.get(BOT) } catch (e) { return { ok: true, bots, selected: '', profiles: [], settingsError: true, issue: '無法讀取審核 Bot 設定（' + errorOf(e).message + '）；修正資料儲存後再送審。', relay: d.relayStatus() } }
    const g = globalOf(saved, doc, bots)
    const profiles = Object.values(doc.bots).map(p => profileView(p, bots, g.id)).sort((x, y) => Number(y.global) - Number(x.global) || (x.currentName || x.name).localeCompare(y.currentName || y.name, 'zh-Hant') || x.botId.localeCompare(y.botId))
    return { ok: true, bots, selected: g.bot?.id ?? '', saved: g.id, issue: g.issue, issueCode: g.code, profiles, limit: PROFILE_LIMIT, relay: d.relayStatus() }
  })
  /** Checks a Model / Effort against what Orca lists for the Bot's agent in its Home workspace. '' = usable. */
  async function modelIssue(botId: string, model: string, effort: string): Promise<{ code: string; message: string } | null> {
    if (!model) return null
    try {
      const target = await resolveBotTarget(cli, botId), list = await cli.models(target.bot.agent!, target.homeWorktreeId), m = list.find(x => x.id === model)
      if (!m) return { code: 'model_unavailable', message: 'Agent「' + target.bot.agent + '」目前沒有 Model「' + model + '」，未儲存。' }
      if (effort && !m.efforts.includes(effort)) return { code: 'effort_unavailable', message: 'Model「' + model + '」不支援 Effort「' + effort + '」，未儲存。' }
      return null
    } catch (e) { return { code: 'model_check_failed', message: '無法確認 Model 是否可用（' + errorOf(e).message + '），未儲存。' } }
  }
  /** The fields a person may set on an associated Bot, checked; `error` when one is invalid. */
  function fieldsOf(input: any, base: BotProfile | null): { error?: { code: string; message: string }; v?: Pick<BotProfile, 'reviewType' | 'customType' | 'mode' | 'model' | 'effort'> } {
    const bad = (message: string) => ({ error: { code: 'invalid_params', message } })
    const reviewType = input?.reviewType === undefined ? base?.reviewType ?? 'comprehensive' : input.reviewType
    if (!isReviewType(reviewType)) return bad('審核類型不正確。')
    const customType = reviewType === 'custom' ? String(input?.customType ?? base?.customType ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim() : ''
    if (reviewType === 'custom' && (!customType || customType.length > 20)) return bad('自訂審核類型請填 1–20 個字。')
    const mode = input?.mode === undefined ? base?.mode ?? 'direct' : input.mode
    if (mode !== 'direct' && mode !== 'home') return bad('派送方式不正確。')
    const model = mode === 'direct' ? (input?.model === undefined ? base?.model ?? '' : typeof input.model === 'string' ? input.model.trim() : '') : ''
    const effort = model ? (input?.effort === undefined ? (model === base?.model ? base?.effort ?? '' : '') : typeof input.effort === 'string' ? input.effort.trim() : '') : ''
    if (model && !MODEL_RE.test(model) || effort && !EFFORT_RE.test(effort)) return bad('Model 或 Effort 格式不正確。')
    return { v: { reviewType, customType, mode, model, effort } }
  }
  /** Associates an Orca Bot with the plugin (nothing in Orca changes). The Bot must be one Orca lists. */
  handle('bot.link', async (input: any) => {
    const id = lc(input?.botId)
    if (!UUID.test(id)) return { ok: false, error: { code: 'invalid_params', message: 'Bot ID 格式不正確。' } }
    let bots: Bot[]
    try { bots = await cli.bots() } catch (e) { return { ok: false, error: errorOf(e) } }
    const bot = bots.find(b => lc(b.id) === id)
    if (!bot) return { ok: false, error: { code: 'bot_missing', message: 'Orca 沒有這個 Bot（可能已刪除），請重新整理清單。' } }
    try { await readProfiles(bots) } catch (e) { return { ok: false, error: errorOf(e) } }
    const f = fieldsOf(input, null)
    if (f.error) return { ok: false, error: f.error }
    const issue = await modelIssue(id, f.v!.model, f.v!.effort)
    if (issue) return { ok: false, error: issue }
    try {
      const p = await writeProfiles(doc => {
        if (doc.bots[id]) throw new CliError('Bot「' + bot.name + '」已經關聯。', 'already_linked')
        if (Object.keys(doc.bots).length >= PROFILE_LIMIT) throw new CliError('最多關聯 ' + PROFILE_LIMIT + ' 個 Bot。', 'limit')
        const at = new Date(now()).toISOString()
        return doc.bots[id] = { botId: id, name: bot.name, ...f.v!, rev: 1, linkedAt: at, updatedAt: at, origin: 'user' }
      })
      // The first associated Bot of an install without a global default becomes it (the simple single-Bot flow).
      let global = false
      if (input?.global === true || !lc(await settings.get(BOT).catch(() => 'x'))) { await settings.set(BOT, id); await mirrorGlobal(p); global = true }
      return { ok: true, profile: profileView(p, bots, global ? id : ''), global }
    } catch (e) { return { ok: false, error: errorOf(e) } }
  })
  /** Changes an associated Bot's review type and dispatch settings. `rev`: what the panel showed (a stale panel is refused). */
  async function updateProfile(input: any) {
    const id = lc(input?.botId)
    if (!UUID.test(id)) return { ok: false, error: { code: 'invalid_params', message: 'Bot ID 格式不正確。' } }
    let doc: ProfilesDoc
    try { doc = await readProfiles() } catch (e) { return { ok: false, error: errorOf(e) } }
    const cur = doc.bots[id]
    if (!cur) return { ok: false, error: { code: 'bot_unlinked', message: '這個 Bot 沒有關聯到外掛，請重新整理。' } }
    if (Number(input?.rev) !== cur.rev) return { ok: false, error: { code: 'settings_stale', message: 'Bot 設定已在其他地方變更，請重新讀取後再儲存。' }, profile: cur }
    const f = fieldsOf(input, cur)
    if (f.error) return { ok: false, error: f.error }
    if (f.v!.model && (f.v!.model !== cur.model || f.v!.effort !== cur.effort)) { const issue = await modelIssue(id, f.v!.model, f.v!.effort); if (issue) return { ok: false, error: issue } }
    try {
      const p = await writeProfiles(doc => {
        const now0 = doc.bots[id]
        if (!now0) throw new CliError('這個 Bot 已解除關聯。', 'bot_unlinked')
        if (now0.rev !== cur.rev) throw new CliError('Bot 設定已在其他地方變更，請重新讀取後再儲存。', 'settings_stale')
        return doc.bots[id] = { ...now0, ...f.v!, rev: now0.rev + 1, updatedAt: new Date(now()).toISOString(), origin: now0.origin === 'import' ? 'user' : now0.origin }
      })
      if (lc(await settings.get(BOT).catch(() => '')) === id) await mirrorGlobal(p)
      return { ok: true, profile: p, ...p, explicit: true }
    } catch (e) { return { ok: false, error: errorOf(e) } }
  }
  handle('bot.update', updateProfile)
  /**
   * Unlinks a Bot from the plugin: only the plugin's own entry goes. The Orca Bot, its chats, Soul, Skills and the review
   * history stay. A Bot still named as the global, a project or a repository default is not unlinked until the person
   * says what those places should do (`resolution`): 'inherit' (they follow the level above; the global becomes unset)
   * or 'reassign' (`to`, another associated Bot). Nothing is sent to another Bot behind the person's back.
   */
  handle('bot.unlink', async (input: any) => {
    const id = lc(input?.botId)
    if (!UUID.test(id)) return { ok: false, error: { code: 'invalid_params', message: 'Bot ID 格式不正確。' } }
    let doc: ProfilesDoc, saved = ''
    try { doc = await readProfiles(); saved = lc(await settings.get(BOT)) } catch (e) { return { ok: false, error: errorOf(e) } }
    if (!doc.bots[id]) return { ok: true, unlinked: false }
    let scopes: BotRefs['scopes'] = []
    if (options.routing) {
      try { await options.routing.load(true) } catch {}
      if (!options.routing.ready) return { ok: false, error: { code: 'routing_unknown', message: '無法讀取專案／存放庫的 Bot 設定，不能確認這個 Bot 是否仍被使用；未解除關聯。' } }
      scopes = options.routing.refs(id)
    }
    const refs: BotRefs = { global: saved === id, scopes }
    const used = refCount(refs)
    const resolution = input?.resolution, to = lc(input?.to)
    if (used && resolution !== 'inherit' && resolution !== 'reassign') return { ok: false, error: { code: 'bot_in_use', message: '這個 Bot 仍是 ' + used + ' 個地方的預設審核 Bot，請選擇這些地方要改為繼承上層或改指定其他 Bot。' }, refs, count: used }
    if (resolution === 'reassign' && used) {
      if (!UUID.test(to) || to === id || !doc.bots[to]) return { ok: false, error: { code: 'invalid_params', message: '請選擇另一個已關聯的 Bot。' }, refs, count: used }
    }
    try {
      if (used && options.routing && scopes.length) await options.routing.replaceBot(id, resolution === 'reassign' ? to : '')
      if (refs.global) { await settings.set(BOT, resolution === 'reassign' ? to : ''); if (resolution === 'reassign') await mirrorGlobal(doc.bots[to]) }
      await writeProfiles(doc => { delete doc.bots[id] })
      return { ok: true, unlinked: true, moved: used, to: resolution === 'reassign' ? to : '' }
    } catch (e) { return { ok: false, error: errorOf(e) } }
  })
  // ---- dispatch settings of one associated Bot (v0.7.2 handlers, per Bot since v0.8.0; no botId = the global Bot) ----
  const botOfInput = async (input: any) => { await readProfiles(); return UUID.test(lc(input?.botId)) ? lc(input.botId) : lc(await settings.get(BOT)) }
  handle('bot.settings', async (input: any) => {
    try {
      const id = await botOfInput(input), doc = await readProfiles(), p = doc.bots[id]
      if (!p) return { ok: false, error: { code: id ? 'bot_unlinked' : 'bot_unset', message: id ? '這個 Bot 沒有關聯到外掛。' : '尚未設定全域預設 Bot。' } }
      return { ok: true, botId: p.botId, mode: p.mode, model: p.model, effort: p.effort, rev: p.rev, reviewType: p.reviewType, customType: p.customType, label: typeLabel(p), origin: p.origin, updatedAt: p.updatedAt, explicit: true }
    } catch (e) { return { ok: false, error: errorOf(e) } }
  })
  handle('bot.settings.set', async (input: any) => {
    let id: string
    try { id = await botOfInput(input) } catch (e) { return { ok: false, error: errorOf(e) } }
    if (!id) return { ok: false, error: { code: 'bot_unset', message: '請先選擇全域預設 Bot。' } }
    if (input?.mode !== 'home' && input?.mode !== 'direct') return { ok: false, error: { code: 'invalid_params', message: '派送方式不正確。' } }
    return updateProfile({ ...input, botId: id, model: input?.model ?? '', effort: input?.effort ?? '' })
  })
  /** Models of one associated Bot's agent (for its settings). Read only. */
  handle('bot.models', async (input: any) => {
    let id: string
    try { id = await botOfInput(input) } catch (e) { return { ok: false, models: [], error: errorOf(e) } }
    if (!UUID.test(id)) return { ok: false, models: [], error: { code: 'bot_unset', message: '請先選擇 Bot。' } }
    try { const target = await resolveBotTarget(cli, id); return { ok: true, agent: target.bot.agent, botId: target.bot.id, homeChat: !!target.homeChatId, models: await cli.models(target.bot.agent!, target.homeWorktreeId) } }
    catch (e) { return { ok: false, models: [], error: errorOf(e) } }
  })
  /** CLI availability and feature detection (`force` probes again), the task engine and the old relay's transition. */
  handle('bot.cli', async (input: any) => {
    let caps: any = null
    try { caps = await cli.capabilities(input?.force === true) } catch (e) { caps = { ok: false, message: errorOf(e).message } }
    return { caps, path: cli.path() ? 'found' : '', tasks: await engine.diagnostics(), legacy: await legacyStatus() }
  })
  /** Old relay requests still waiting for their answers (only those keep the relay in use). */
  async function legacyStatus() {
    const none = {} as Record<string, LedgerEntry>
    const byId = new Map<string, LedgerEntry>()
    for (const e of [...Object.values(await ledger().catch(() => none)), ...Object.values(await botLedger().catch(() => none))]) if (e?.requestId) byId.set(e.requestId, e)
    const list = [...byId.values()]
    const pending = list.filter(e => e.comm !== 2 && e.state === 'accepted' && (e.chatMode === 'review' || e.chatMode === 'home') && !FINAL_PHASES.includes(phaseOf(e)) && now() - Date.parse(e.at) < 24 * 3600000)
    const r = d.relayStatus()
    return { pending: pending.length, keys: pending.slice(0, 20).map(e => e.prKey), relayRunning: !!r.running, relayPending: Number(r.heartbeat?.pendingReviews) || 0, legacyRunning: !!r.legacy?.running }
  }
  const taskOf = async (input: any) => {
    const id = String(input?.requestId ?? '').toLowerCase()
    if (UUID.test(id)) return id
    const e = (await ledger())[String(input?.key ?? '')]
    return e?.comm === 2 ? e.requestId : ''
  }
  /** 「接續追蹤」: the same chat and request, nothing launched or sent again. */
  handle('dispatch.resume', async (input: any) => { const id = await taskOf(input); return id ? engine.resumeTask(id) : { ok: false, message: '找不到可接續的審核任務。' } })
  handle('dispatch.cancel', async (input: any) => { const id = await taskOf(input); return id ? engine.cancel(id) : { ok: false, message: '找不到可取消的審核任務。' } })
  /** v0.9.0 a status conflict: the person keeps the first final result (the later ones stay recorded beside it). */
  handle('dispatch.resolveConflict', async (input: any) => { const id = await taskOf(input); return id ? engine.resolveConflict(id) : { ok: false, message: '找不到需要確認的審核任務。' } })
  /** v0.9.0 continuations of one review chat before a new one is created (0 = unlimited). */
  // v0.9.1 also the two switches 接續時重新開啟 Chat 頁籤 (reopenTab) and 審核完成後回報 Home Chat (homeReport); each save
  // changes only the field it names (a limit never saved stays unsaved, so it follows the default).
  const defaults = { defaultLimit: REUSE_DEFAULT_LIMIT, max: REUSE_MAX_LIMIT, defaultReopenTab: REOPEN_DEFAULT, defaultHomeReport: HOME_REPORT_DEFAULT }
  handle('chatReuse.get', async () => { try { return { ok: true, ...reuseSettingsOf(await settings.get(REUSE_SETTING)), ...defaults } } catch (e) { return { ok: false, ...reuseSettingsOf(null), ...defaults, error: errorOf(e) } } })
  const reuseSaveLock = createLock()
  handle('chatReuse.set', async (input: any) => {
    const patch: { limit?: number; reopenTab?: boolean; homeReport?: boolean } = {}
    if (input?.limit !== undefined) {
      const n = Number(input.limit)
      if (!Number.isInteger(n) || n < 0 || n > REUSE_MAX_LIMIT) return { ok: false, error: { code: 'invalid_params', message: '接續次數上限請填 0–' + REUSE_MAX_LIMIT + ' 的整數（0 代表不限制）。' } }
      patch.limit = n
    }
    for (const k of ['reopenTab', 'homeReport'] as const) if (input?.[k] !== undefined) { if (typeof input[k] !== 'boolean') return { ok: false, error: { code: 'invalid_params', message: '設定值不正確。' } }; patch[k] = input[k] }
    if (!Object.keys(patch).length) return { ok: false, error: { code: 'invalid_params', message: '沒有要儲存的設定。' } }
    return reuseSaveLock(async () => {
      try { const v = reuseSettingsPatch(await settings.get(REUSE_SETTING), patch, new Date(now()).toISOString()); await settings.set(REUSE_SETTING, v); return { ok: true, ...reuseSettingsOf(v) } } catch (e) { return { ok: false, error: errorOf(e) } }
    })
  })
  handle('homeReport.status', async (input: any) => { const id = lc(input?.requestId); try { return { ok: true, report: UUID.test(id) ? await reporter.get(id) : null, summary: await reporter.diagnostics() } } catch (e) { return { ok: false, error: errorOf(e) } } })
  /** v0.9.0 the Bot's SOUL.md read for the compatibility reminder only (never written by the plugin). */
  handle('bot.soul', async (input: any) => {
    const id = lc(input?.botId)
    if (!UUID.test(id)) return { ok: false, warning: '', error: { code: 'invalid_params', message: 'Bot ID 格式不正確。' } }
    try { const target = await resolveBotTarget(cli, id), text = soulTextOf(target.homePath); return { ok: true, found: !!text, warning: soulCompat(text) } } catch (e) { return { ok: false, warning: '', error: errorOf(e) } }
  })
  handle('dispatch.confirmSend', async (input: any) => { const id = await taskOf(input); if (!id) return { ok: false, message: '找不到需要確認的審核任務。' }; const d = input?.decision; return d === 'sent' || d === 'not_sent' ? engine.confirmSend(id, d) : { ok: false, message: '確認選項不正確。' } })
  // v0.7.2: the CLI channel's feature check (the old relay's check is used only to start it for old requests).
  handle('bot.orca', async () => { try { const c = await cli.capabilities(); return { version: c.version, ok: c.ok, tested: !c.belowRecommended, min: c.recommended, missing: c.missing, message: c.message } } catch (e) { return { version: '', ok: false, tested: false, min: '', missing: [], message: errorOf(e).message } } })
  handle('bot.select', async (input: any) => {
    const id = String(input?.botId ?? '')
    if (!UUID.test(id)) throw new Error('Bot ID 格式不正確')
    // v0.8.0: the global default is an associated Bot. Choosing a Bot Orca lists that is not associated yet associates it
    // (default settings), so the single-Bot flow stays one step.
    const bots = await cli.bots()
    const bot = bots.find(b => lc(b.id) === lc(id))
    if (!bot) return { ok: false, error: { code: 'bot_missing', message: 'Orca 沒有這個 Bot（可能已刪除），請重新整理清單。' } }
    await readProfiles(bots)
    const p = await writeProfiles(doc => { const key = lc(id); if (!doc.bots[key]) { if (Object.keys(doc.bots).length >= PROFILE_LIMIT) throw new CliError('最多關聯 ' + PROFILE_LIMIT + ' 個 Bot。', 'limit'); const at = new Date(now()).toISOString(); doc.bots[key] = { botId: key, name: bot.name, reviewType: 'comprehensive', customType: '', mode: 'direct', model: '', effort: '', rev: 1, linkedAt: at, updatedAt: at, origin: 'user' } } return doc.bots[key] })
    await settings.set(BOT, lc(id)); await mirrorGlobal(p); return { ok: true }
  })

  handle('dispatch.send', async (input: any) => {
    const key = String(input?.key ?? '')
    if (sendingKeys.has(key)) return { state: 'busy', error: { code: 'busy', message: '這個 PR 正在送出中，請等候結果。' } }
    if (paused()) return { state: 'error', error: { code: 'data_center', message: paused() } }
    const row = deps.findRow(key)
    if (!row) return { state: 'error', error: { code: 'stale', message: '清單已過期，請重新整理後再送。' } }
    // v0.7.2: the Orca CLI channel only. A failed feature check never falls back to the old relay.
    let caps
    try { caps = await cli.capabilities() } catch (e) { return { state: 'error', error: { code: 'orca_unsupported', message: '無法偵測 Orca CLI 功能（' + errorOf(e).message + '），未送出。' } } }
    if (!caps.ok) return { state: 'error', error: { code: 'orca_too_old', message: caps.message } }
    sendingKeys.add(key)
    try {
      // Always the PR as TFS has it now: status and source commit decide what the Bot reviews.
      let pr: PR
      try { pr = await deps.fetchFresh(row) } catch (e) { return { state: 'error', error: { code: 'refresh_failed', message: '無法重新取得 PR 最新狀態，未送出：' + errorOf(e).message } } }
      if (prIdOf(pr.web) !== String(pr.id)) return { state: 'error', error: { code: 'bad_url', message: '此 PR 的網址不在目前設定的 TFS Collection 底下，未送出。' } }
      if (pr.status !== 'active') return { state: 'error', error: { code: 'not_active', message: 'PR 目前為「' + ({ completed: '已完成', abandoned: '已放棄' } as any)[pr.status] + '」，只能送進行中的 PR。' }, status: pr.status }
      const refuse = (code: string, message: string) => ({ state: 'error', error: { code, message } })
      // The worker decides the Bot and settings itself (v0.8.0): a one-off choice must be an associated, available Bot;
      // otherwise repository > project > global. What the panel showed is only checked against it: a different Bot or
      // settings revision means the panel is out of date; nothing is sent to another Bot.
      const asked = String(input?.botId ?? '').toLowerCase(), manual = input?.manual === true
      if (!UUID.test(asked)) return refuse('bot_unset', '沒有指定要送給哪個 Bot；請重新整理 Bot 清單後再送。未送出。')
      const target = await targetNow({ projectId: pr.projectId, repoId: pr.repoId }, manual ? asked : undefined)
      if (!target.ok) return refuse(target.code, target.message)
      const snap = target.snapshot
      if (snap.botId !== asked) return refuse('bot_changed', '這個 PR 的預設審核 Bot 已變更為「' + snap.botName + '」，面板上的 Bot 設定已過期；請重新整理後確認再送。未送出。')
      if (input?.settingsRev !== undefined && input?.settingsRev !== null && Number(input.settingsRev) !== snap.rev) return refuse('settings_changed', 'Bot「' + snap.botName + '」的派送設定已變更，面板上的設定已過期；請重新整理後確認再送。未送出。')
      let bot: Bot
      try { bot = (await resolveBotTarget(cli, snap.botId)).bot } catch (e) { return { state: 'error', error: errorOf(e) } }
      if (!d.history) return refuse('data_center', '資料中心目前無法使用或正在搬移，無法保存審核結果。請到「設定 → 資料儲存」確認後再送審。未送出。')
      const all = await ledger()
      const history = await botLedger()
      let ownPrevious = history[botKey(pr.key, bot.id)] ?? (all[pr.key]?.botId === bot.id ? all[pr.key] : undefined)
      // No record in plugin storage (e.g. after a reinstall): restore this Bot's last send from the relay's files.
      if (!ownPrevious) { const sent = d.lastSent?.(pr.web, bot.id); if (sent) ownPrevious = await restore(sent, pr.key) }
      const previous = ownPrevious ? await refresh(ownPrevious) : undefined
      if (previous && (IN_FLIGHT.includes(previous.state) || previous.comm === 2 && PRE_SEND.includes(previous.task as any))) return { state: 'busy', entry: previous }
      // v0.8.0 one PR, one unfinished review: a task of any Bot that may still run blocks a new one (dedupe is by PR, never
      // bypassed by choosing another Bot). A task that needs a person's check of whether it was sent asks first.
      const reasons: string[] = []
      const live = await engine.activeFor({ prKey: pr.key, prUrl: pr.web })
      const hard = live.find(t => lc(t.botId) !== lc(bot.id) && prBlock(t) === 'hard')
      if (hard) return { state: 'busy', entry: hard, error: { code: 'pr_busy', message: '這個 PR 已由 Bot「' + hard.botName + '」審核中（請求 ' + hard.requestId + '）；同一個 PR 一次只會有一個進行中的審核，請等它結束或取消後再送。未送出。' } }
      const unsure = live.find(t => lc(t.botId) !== lc(bot.id) && prBlock(t) === 'confirm')
      const unsureReason = unsure ? 'Bot「' + unsure.botName + '」的審核請求（' + unsure.requestId + '）無法確認是否仍在執行；建立新的審核請求前，請先到該 Bot 的 chat 確認。' : ''
      // An old relay request (v0.7.1 and earlier) of another Bot still waiting for its answer also blocks.
      const legacy = all[pr.key]
      if (legacy && legacy.comm !== 2 && legacy.botId !== bot.id && legacy.prUrl === pr.web && IN_FLIGHT.includes(legacy.state) && now() - Date.parse(legacy.at) < STUCK_MS) return { state: 'busy', entry: legacy, error: { code: 'pr_busy', message: '這個 PR 還有 Bot「' + legacy.botName + '」的舊版審核請求在等待結果；請等它結束後再送。未送出。' } }
      let chats: { id: string; title: string; home?: boolean }[] = [], chatWarning = ''
      try { chats = await chatsOf(bot) } catch { chatWarning = '無法讀取 Bot 的 chat 清單，不能確認是否已有人送過。' }
      reasons.push(...confirmReasons(previous, chats, pr.id, pr.sourceCommit, pr.targetCommit))
      if (previous?.comm === 2 && previous.task === 'needs_attention' && previous.sendState !== 'sent' && previous.sendState) reasons.push('上一次審核請求（' + previous.requestId + '）無法確認是否已送出；建立新的審核請求前，請先到 Bot chat 確認。')
      // Whether this Bot already finished this exact version comes from the local review history (actual reviewed
      // Source/Target SHA of a completed structured result), not from a send or from markers in TFS comments.
      let reviewCheck: 'none' | 'unavailable' = 'unavailable', reviewedBefore = false, basis: Basis | undefined, crossBasis = false, freshScope = false
      let choices: { basis: string; label: string; hint: string; primary?: boolean }[] | undefined
      const wantBasis = typeof input?.basis === 'string' ? input.basis.toLowerCase() : ''
      try {
        await historyReady
        if (d.history) {
          const prRecords: any[] = d.history.query({ prUrl: pr.web })
          const records = prRecords.filter(r => lc(r.botId) === lc(bot.id))
          // v0.8.0 re-review scope: a basis must be a review of the same scope as this Bot's review type NOW. The Bot ID
          // alone is not enough (its type may have been changed since); 自訂 also compares the custom name; a legacy record
          // without a scope is never claimed to be the same scope. A same-scope review of this Bot is the basis; anything
          // else (this Bot in another scope, a legacy record, another Bot) is the person's choice, never decided silently:
          // same scope → continue or start new; different scope → new only; unknown scope → new, or continue only when
          // the person confirms the scope is the same.
          const doneOf = (list: any[]) => list.filter(isCompletedReview).sort((x, y) => String(y.completedAt || y.resultReceivedAt || '').localeCompare(String(x.completedAt || x.resultReceivedAt || '')))
          const labelOf = (r: any) => r.scopeLabel || (isReviewType(r.scopeType) && r.scopeType !== 'custom' ? REVIEW_TYPES[r.scopeType as keyof typeof REVIEW_TYPES] : '')
          const basisOf = (r: any): Basis => ({ requestId: r.requestId, botId: lc(r.botId), botName: r.botName || '', reviewType: r.scopeType || '', reviewLabel: labelOf(r), sourceSha: r.reviewedSourceSha, targetSha: r.reviewedTargetSha, verdict: r.verdict, at: r.completedAt || r.resultReceivedAt || '' })
          const scope = (r: any) => scopeMatch(r, snap)
          const ownSame = doneOf(records).filter(r => scope(r) === 'same')
          reviewedBefore = ownSame.length > 0
          if (ownSame[0]) basis = basisOf(ownSame[0])
          else {
            const rest = doneOf(prRecords.filter(r => r.botId))
            // The closest match first: a review of the same scope (another Bot), then the latest of any other.
            const other = rest.find(r => scope(r) === 'same') ?? rest[0]
            if (other) {
              const match = scope(other), self = !!other.botId && lc(other.botId) === lc(bot.id)
              const where = (self ? 'Bot「' + bot.name + '」先前' : 'Bot「' + (other.botName || '未知 Bot') + '」') + '（' + (labelOf(other) || (match === 'unknown' ? '舊版歷程，未記錄審核範圍' : '未分類')) + '）'
              const nowLabel = 'Bot「' + bot.name + '」（' + (snap.reviewLabel || '未分類') + '）'
              if (wantBasis === 'none') freshScope = true
              else if (wantBasis && wantBasis === lc(other.requestId)) {
                if (match === 'different') return refuse('basis_scope', where + '的審核範圍與' + nowLabel + '不同，不能當成複審接續；請改建立新審核。未送出。')
                basis = basisOf(other); crossBasis = true
              } else if (wantBasis) return refuse('basis_changed', '這個 PR 的審核歷程已變更，請重新確認要接續哪一次審核。未送出。')
              else {
                const fresh = { basis: 'none', label: '建立新審核', hint: '不參照先前的審核結果，從頭審核' }
                choices = match === 'same'
                  ? [{ basis: lc(other.requestId), label: '接續複審', hint: '請' + nowLabel + '確認' + where + '提出的問題是否已修正' }, fresh]
                  : match === 'different'
                    ? [{ ...fresh, hint: '審核範圍不同，' + where + '的結果不視為本次結論' }]
                    : [{ ...fresh, primary: true }, { basis: lc(other.requestId), label: '範圍相同，接續複審', hint: '舊版歷程沒有記錄審核範圍；只有你確認與' + nowLabel + '的範圍相同時才選' }]
                const verdict = other.verdict === 'passed' ? '審核通過' : '需要修正'
                reasons.push(self
                  ? where + '審核過這個 PR（' + verdict + '），目前的審核類型是「' + (snap.reviewLabel || '未分類') + '」。' + (match === 'different' ? '審核範圍不同，請建立新審核；不會把先前的結果當作本次結論。' : '舊版歷程沒有記錄審核範圍，無法確認與目前相同；建議建立新審核，確認範圍相同時才接續複審。')
                  : '這個 PR 上次由' + where + '審核（' + verdict + '），本次改由 ' + nowLabel + '審核。' + (match === 'same' ? '審核範圍相同，可以接續複審或建立新審核。' : match === 'different' ? '審核範圍不同，請建立新審核；不會把先前的結果當作本次結論。' : '舊版歷程沒有記錄審核範圍，無法確認與本次相同；建議建立新審核，確認範圍相同時才接續複審。'))
              }
            }
          }
          // Only a same-scope review of this Bot counts as "this exact version was already reviewed".
          const done = findSameVersionReview(ownSame, { botId: bot.id, prUrl: pr.web, prId: pr.id, collectionId: UUID.test(pr.collection) ? pr.collection : undefined, projectId: pr.projectId, repositoryId: pr.repoId, sourceSha: pr.sourceCommit, targetSha: pr.targetCommit })
          reviewCheck = 'none'
          if (done) reasons.push('Bot「' + bot.name + '」（' + bot.id + '）已於 ' + new Date(done.completedAt || done.resultReceivedAt).toLocaleString('zh-TW', { hour12: false }) + ' 完成此 PR 相同版本（Source／Target SHA 皆相同）、相同審核範圍的審核，結論：' + (done.verdict === 'passed' ? '審核通過' : '需要修正') + '。是否重新審核？')
        }
      } catch {}
      const repeatRequested = reasons.length > 0 && !choices
      if (unsureReason) reasons.push(unsureReason)
      if (pr.draft) reasons.push('此 PR 目前是草稿；Bot 依審核規則會停止並回報，不會進行審核。')
      if (chatWarning) reasons.push(chatWarning)
      // v0.9.0 the review chat: by default this PR + Bot's last review chat is continued; the person may ask for a new one.
      // A chat that is busy, or whose previous review has not ended (or whose result is in conflict), is never sent to:
      // the person chooses a new chat or waits (no automatic queue in this version).
      // 'keep_first': the previous review's results conflict and the person keeps its first result, then this send continues the chat.
      // v0.9.1 'reuse': the person continues a chat whose Model / Effort could not be proven to match (asked below).
      const chatPolicy: ChatPolicy = input?.chat === 'new' ? 'new' : input?.chat === 'reuse' ? 'reuse' : 'auto'
      const probe = { comm: 2, requestId: '', prKey: pr.key, prId: pr.id, prUrl: pr.web, collection: getBase(), projectId: pr.projectId, repositoryId: pr.repoId, botId: bot.id, botName: bot.name, mode: snap.mode, snapshot: { ...snap, botName: bot.name }, chatPolicy } as unknown as CliTask
      let chat: any = null, kept: any = null
      try { chat = await engine.previewChat(probe) } catch {}
      if (chat?.block === 'previous_conflict' && input?.chat === 'keep_first') {
        try { kept = await engine.acceptPrevious(probe) } catch (e) { kept = { ok: false, message: errorOf(e).message } }
        if (!kept?.ok) return refuse('conflict_unresolved', '無法確認前次審核的結果衝突：' + (kept?.message || '未知錯誤') + '。未送出。')
        // Checked again: the chat must still be idle and the previous review closed before anything is queued.
        chat = null
        try { chat = await engine.previewChat(probe) } catch {}
      }
      const confirmView = (extra: string[] = []) => ({ state: 'confirm', reasons: [...extra, ...(input?.confirm === true ? [] : reasons)], entry: previous ?? null, sha: pr.sourceCommit, mode: snap.mode, ...(choices && input?.confirm !== true ? { choices } : {}), bot: { id: bot.id, name: bot.name, label: snap.reviewLabel || '' } })
      if (chat?.block) {
        const chatChoices = [
          ...(chat.block === 'previous_conflict' ? [{ chat: 'keep_first', label: '確認採用第一個結果並接續', hint: '你已在審核 Chat 看過前次審核（請求 ' + (chat.previousRequestId || '') + '）的不一致結果：採用它的第一個最終結果（後續結果保留在歷程），再接續原審核 Chat 送出這次審核' }] : []),
          { chat: 'new', label: '建立新 Chat 並送審', hint: '不接續原審核 Chat，另外建立新的審核 Chat；原 Chat 與其紀錄保留不變', token: planToken({ kind: 'new', reason: 'user_new' }) },
        ]
        return { ...confirmView([chat.note]), chat: { action: 'block', ...chat }, chatChoices }
      }
      // v0.9.1 pre-send confirmation of the review chat (merged with every other question above, one block, one answer):
      // - a new chat for any reason but the first review of this PR by this Bot: shown with its reason, confirmed first;
      // - a chat whose Model / Effort cannot be proven: the person chooses 接續原 Chat or 建立新 Chat;
      // - a continuation needs no question of its own (it is only named when the block is shown anyway).
      // The answer carries the plan's token: a plan that changed since (another chat, another reason) is asked again,
      // and the task keeps the plan as `chatExpect`, checked once more right before the first side effect.
      const action: 'reuse' | 'new' | 'ask' | '' = !chat ? '' : chat.ask ? 'ask' : chat.reuse ? 'reuse' : 'new'
      const hadReview = !!previous || reviewedBefore || !!basis
      // Reasons that do not by themselves mean an earlier chat exists ask only when this Bot reviewed the PR before. An
      // environment that cannot continue any chat (a JSON history, a PR without full identity, an Orca without
      // `bot chats --all`) creates a new chat every time, as v0.8.7 did: never asked on every review, only named.
      const SYSTEMIC = ['no_store', 'identity_incomplete', 'cli_no_all'], needsPrior = ['user_new', 'store_error'].includes(chat?.reason)
      const confirmNew = action === 'new' && chat.reason !== 'first' && !SYSTEMIC.includes(chat.reason) && (!needsPrior || !!chat.hadChat || hadReview)
      const token = action === 'reuse' ? planToken({ kind: 'reuse', chatId: chat.chatId }) : action === 'new' ? planToken({ kind: 'new', reason: chat.reason }) : ''
      const chatView = !action ? null : { action, reason: chat.reason || '', why: chat.why || chat.note || '', note: chat.note || '', count: chat.count ?? 0, limit: chat.limit ?? 0, chatId: chat.chatId || '', confirmNew, token,
        ...(action === 'ask' ? { reuseToken: planToken({ kind: 'reuse', chatId: chat.chatId }), newToken: planToken({ kind: 'new', reason: 'user_new' }) } : {}) }
      const answered = typeof input?.chatToken === 'string' && input.chatToken !== '' ? String(input.chatToken) : ''
      const stale = !!answered && answered !== token
      const needChat = action === 'ask' || confirmNew || chatPolicy === 'reuse'
      // 'ask' has no plan of its own until the person answers (the answer comes back as policy 'reuse' or 'new'): always asked.
      if ((reasons.length && input?.confirm !== true) || action === 'ask' || (needChat && answered !== token) || stale) {
        const changed = stale ? ['送出前確認的審核 Chat 安排已變更（' + (action === 'reuse' ? '現在會接續原審核 Chat（第 ' + chatView!.count + ' 次）' : action === 'new' ? '現在需要建立新 Chat' : '需要重新選擇') + '），原確認不沿用，請重新確認。'] : []
        return { ...confirmView(changed), ...(chatView ? { chat: chatView } : {}), ...(action === 'ask' ? { chatChoices: [
          { chat: 'reuse', label: '接續原 Chat 並送審', hint: '沿用原審核 Chat 的對話脈絡與它的 Model／Effort', token: chatView!.reuseToken },
          { chat: 'new', label: '建立新 Chat 並送審', hint: '依目前設定建立新的審核 Chat；原 Chat 與歷程保留', token: chatView!.newToken },
        ] } : {}) }
      }
      if (choices) return refuse('basis_required', '請先選擇要接續複審或建立新審核。未送出。')
      // v0.8.0 the Skill reminder comes after every other question: what the person answers here is the last step before the task is queued.
      const gate = await skillStep(bot, snap.reviewLabel || '', input?.skill)
      if (gate.stop) return gate.stop
      if (paused()) return refuse('data_center', paused())
      const newCommit = !!(previous?.sha && pr.sourceCommit && previous.sha !== pr.sourceCommit)
      const reviewKind: ReviewKind = crossBasis ? 'rereview' : freshScope ? 'initial' : newCommit ? 'rereview' : input?.confirm === true && repeatRequested ? 'repeat' : reviewedBefore ? 'rereview' : 'initial'
      const at = new Date(now()).toISOString()
      // The reviewed version is Source + Target SHA as TFS has them now; targetSha is left out when TFS did not give one.
      const task: CliTask = { comm: 2, requestId: randomUUID(), prKey: pr.key, prId: pr.id, prUrl: pr.web, sha: pr.sourceCommit, ...(pr.targetCommit ? { targetSha: pr.targetCommit } : {}),
        collection: getBase(), ...(UUID.test(pr.collection) ? { collectionId: pr.collection } : {}), projectId: pr.projectId, repositoryId: pr.repoId,
        botId: bot.id, botName: bot.name, mode: snap.mode, snapshot: { ...snap, botName: bot.name }, reviewKind, reviewCheck, ...(basis && reviewKind !== 'initial' ? { basis } : {}),
        chatPolicy, briefRev: 2,...(action === 'reuse' ? { chatExpect: { kind: 'reuse', chatId: chat.chatId } } : action === 'new' ? { chatExpect: { kind: 'new', reason: chat.reason } } : {}),
        ...(snap.mode === 'home' ? { homeReport: await homeReportOn() } : {}),
        state: 'queued', task: 'queued', seq: 0, at, updatedAt: at, chatMode: 'review', attempts: { launch: 0, send: 0, errors: 0, reads: 0, sendChecks: 0 } }
      let entry: any
      try { entry = await engine.enqueue(task, { allowConfirmed: input?.confirm === true && reasons.length > 0 }) }
      catch (e: any) { if (e?.code === 'pr_busy') return { state: 'busy', entry: e.task ?? null, error: errorOf(e) }; throw e }
      // The panel waits for the dispatch itself (queued → chat → brief sent); tracking the review goes on in the worker.
      for (let waited = 0; waited < resultWaitMs; waited += 500) {
        const live = await engine.get(task.requestId)
        if (live) entry = live
        if (!entry || !PRE_SEND.includes(entry.task)) break
        await sleep(500)
      }
      return { state: entry.state, entry: (await ledger())[pr.key]?.requestId === entry.requestId ? (await ledger())[pr.key] : entry, sha: pr.sourceCommit, ...(gate.note ? { skillNote: gate.note } : {}), ...(chat ? { chat } : {}), ...(kept?.changed ? { keptFirst: kept.previousRequestId } : {}) }
    } catch (e: any) {
      return { state: 'error', error: e?.dispatchError ?? errorOf(e) }
    } finally { sendingKeys.delete(key) }
  })

  const homeReportOn = async () => { try { return reuseSettingsOf(await settings.get(REUSE_SETTING)).homeReport } catch { return false } }
  // ---- v0.8.0 first-send Skill reminder -------------------------------------------------------------------------------
  const readSkillPrompts = async () => { try { return skillPromptsOf(await settings.get(SKILL_PROMPTS)) } catch { return skillPromptsOf(null) } }
  /** One answer per Bot, kept: the reminder is never shown again for that Bot (the Skill can still be installed in the settings). */
  const recordSkillPrompt = (botId: string, answer: SkillPromptAnswer) => promptLock(async () => {
    const doc = await readSkillPrompts()
    doc.bots[lc(botId)] = { answer, at: new Date(now()).toISOString() }
    try { await settings.set(SKILL_PROMPTS, doc) } catch {}
  })
  /**
   * The Skill step of a send (`want`: what the person chose in the reminder: install, skip, or nothing yet).
   *
   * - Not installed and never answered for this Bot: stop and ask (state `skill`). Nothing is queued.
   * - install: the official Skill is installed through the Skill manager first (same lock, backup, journal, and refusal
   *   while the Bot has running reviews). A failure stops with its actual reason; nothing is queued, the person chooses
   *   again (the complete brief or cancel). The send itself goes on in this same request, so a second press can never
   *   queue a second review (the PR's send lock is held throughout).
   * - skip: answered once; the brief carries the complete protocol (skillOf finds no Skill).
   * - Anything else (current, an update, damage, a modified copy, an unreadable state): never blocks; the task engine
   *   decides the brief at dispatch exactly as before, and a hint is returned for the panel.
   */
  async function skillStep(bot: Bot, label: string, want: unknown): Promise<{ stop?: any; note?: any }> {
    if (!skillGate) return {}
    const id = lc(bot.id), view = { id: bot.id, name: bot.name, label }
    let st: Awaited<ReturnType<SkillGate['status']>>
    try { st = await skillGate.status(id) } catch { return {} }
    const skill = { state: st.state, message: st.message, installedVersion: st.installedVersion ?? null, availableVersion: st.availableVersion ?? '', access: st.access ?? null }
    if (st.state === 'not_installed') {
      let busy = 0
      try { busy = skillGate.busy ? await skillGate.busy(id) : 0 } catch { busy = -1 }
      if (want === 'install') {
        let r: Awaited<ReturnType<SkillGate['install']>>
        try { r = await skillGate.install(id) } catch (e) { r = { ok: false, code: 'install_failed', message: errorOf(e).message } }
        if (!r.ok) {
          let now2 = skill
          try { const again = await skillGate.status(id); now2 = { ...skill, state: again.state, message: again.message, installedVersion: again.installedVersion ?? null, access: again.access ?? null } } catch {}
          return { stop: { state: 'skill', bot: view, skill: now2, busy, failed: { code: r.code, message: r.message } } }
        }
        await recordSkillPrompt(id, 'installed')
        return { note: { state: 'installed', message: r.message } }
      }
      if (want === 'skip') { await recordSkillPrompt(id, 'skip'); return { note: { state: 'skipped', message: '' } } }
      if (!(await readSkillPrompts()).bots[id]) return { stop: { state: 'skill', bot: view, skill, busy } }
      return {}
    }
    // Installed by someone else meanwhile, or another state now: nothing is overwritten without the settings' own confirmation.
    if (want === 'install' && st.state !== 'current') return { stop: { state: 'skill', bot: view, skill, failed: { code: 'state_changed', message: 'Skill 狀態已變更為「' + st.message + '」，外掛不會直接覆蓋。未安裝、未送出；可以使用完整審核內容繼續，或到「設定 → 共用審核 Skill」處理。' } } }
    if (SKILL_HINT_STATES.includes(st.state)) return { note: { state: st.state, message: st.message } }
    return {}
  }
  handle('skills.prompt', async (input: any) => { const id = lc(input?.botId); return { ok: UUID.test(id), answer: UUID.test(id) ? (await readSkillPrompts()).bots[id]?.answer ?? null : null } })

  handle('dispatch.status', async (input: any) => {
    const keys: string[] = Array.isArray(input?.keys) ? input.keys.slice(0, 100).map(String) : []
    let all = await ledger()
    const out: Record<string, LedgerEntry> = {}
    // Listed PRs without any record (e.g. after a reinstall): restore each Bot's last send of them from the relay files, once.
    const missing = keys.filter(key => !all[key] && !restoreTried.has(key)).map(key => deps.findRow(key)).filter((row): row is PR => !!row)
    if (missing.length && d.sentRecords) {
      const records = d.sentRecords()
      for (const row of missing) {
        restoreTried.add(row.key)
        const mine = records.filter(e => e.prUrl === row.web)
        for (const botId of new Set(mine.map(e => e.botId))) await restore(latestSent(mine.filter(e => e.botId === botId))!, row.key)
      }
      all = await ledger()
    }
    for (const key of keys) if (all[key]) {
      const entry = await refresh(all[key])
      out[key] = entry.state === 'accepted' && !entry.chatId && (entry.chatMode === 'home' || entry.chatsBefore) ? await findChat(entry, 1) : withSaveIssue(entry)
    }
    return out
  })
  /** v0.8.0 one Bot's last request of each given PR (the one-off choice of the list): {key: entry}; none when it has none. */
  handle('dispatch.botStatus', async (input: any) => {
    const items: any[] = Array.isArray(input?.items) ? input.items.slice(0, 20) : []
    const all = await ledger(), byBot = await botLedger(), out: Record<string, LedgerEntry> = {}
    for (const it of items) {
      const key = String(it?.key ?? ''), bot = String(it?.botId ?? '').toLowerCase()
      if (!key || !UUID.test(bot)) continue
      const own = all[key]?.botId === bot ? all[key] : byBot[botKey(key, bot)]
      if (own) out[key] = withSaveIssue(await refresh(own))
    }
    return out
  })
  handle('dispatch.openChat', async (input: any) => {
    const key = String(input?.key ?? ''), bot = String(input?.botId ?? '').toLowerCase(), latestOf = (await ledger())[key]
    const entry = UUID.test(bot) && latestOf?.botId !== bot ? (await botLedger())[botKey(key, bot)] : latestOf
    if (!entry) throw new Error('沒有這個 PR 的送出紀錄')
    let found = entry
    if (entry.chatMode === 'review') {
      // Open the chat that actually runs the review; it must still be one of the Bot's open chats.
      // The reported chat or any open chat titled with this request ID: the latest one is opened.
      const listed = await chatsOf({ id: entry.botId, name: entry.botName, paused: false }).catch(() => null)
      const pick = listed ? latest(listed.filter(c => c.id === entry.chatId || c.title.includes(entry.requestId))) : undefined
      if (pick) { if (pick.id !== entry.chatId) { entry.chatId = pick.id; entry.chatTitle = pick.title; entry.updatedAt = new Date(now()).toISOString(); await save(entry) } }
      else if (listed) found = { ...entry, chatId: undefined }
      if (!found.chatId) return { opened: false, message: entry.chatId ? '審核 chat 已關閉或找不到，請到 Bot 的 chat 清單查看。' : 'Home Chat 還沒建立審核 chat，請稍後再試，或到 Bot 的 Home Chat 查看。' }
    } else if (entry.chatMode === 'home' || !entry.chatId && entry.chatsBefore) found = await findChat(entry, 1)
    if (!found.chatId) return { opened: false, message: '還找不到這個 PR 的 Bot chat，請稍後再試，或直接到 Bot 的 chat 清單查看。' }
    try { await openChatOf({ id: found.botId }, found.chatId); return { opened: true } } catch (e) { return { opened: false, message: errorOf(e).message } }
  })
  handle('relay.status', async () => d.relayStatus())
  // The old relay is started only for requests it sent that still wait for answers (transition); never for new reviews.
  handle('relay.start', async (input: any) => relayLock(async () => { if (!(await legacyStatus()).pending) return { started: false, error: { code: 'relay_not_needed', message: '沒有等待結果的舊版中繼請求；新版審核不使用中繼。' }, relay: d.relayStatus() }; try { const support = await d.orcaSupport(); if (!support.ok) return { started: false, error: { code: 'orca_too_old', message: support.message } }; const bot = await d.resolveBot(String(input?.botId ?? '')); return { started: true, handle: await d.ensureRelay(bot), relay: d.relayStatus() } } catch (e) { return { started: false, error: errorOf(e), relay: d.relayStatus() } } }))
  handle('relay.close', async () => relayLock(() => d.closeRelay()))
  handle('relay.reset', async () => relayLock(async () => { try { return d.resetRelay() } catch (e) { return { reset: false, error: errorOf(e) } } }))
  // v0.6.0 `sending`: sends being prepared right now (none may be while the data center switches).
  /**
   * v0.8.0 settings import: profiles of Bots this Orca lists are written (Bot IDs only, never matched by name); the others
   * are counted so the person re-associates them. Skill state is never imported (it belongs to each Bot home here).
   */
  async function importProfiles(incoming: Record<string, BotProfile>, bots: Bot[]) {
    await readProfiles(bots)
    const known = new Set(bots.map(b => lc(b.id)))
    const missing: string[] = []
    let imported = 0
    await writeProfiles(doc => {
      for (const [id, p] of Object.entries(incoming)) {
        if (!known.has(id)) { missing.push(p.name || id); continue }
        const cur = doc.bots[id]
        if (!cur && Object.keys(doc.bots).length >= PROFILE_LIMIT) { missing.push(p.name || id); continue }
        const at = new Date(now()).toISOString(), bot = bots.find(b => lc(b.id) === id)!
        doc.bots[id] = { botId: id, name: bot.name, reviewType: p.reviewType, customType: p.customType, mode: p.mode, model: p.model, effort: p.effort, rev: (cur?.rev ?? 0) + 1, linkedAt: cur?.linkedAt || at, updatedAt: at, origin: 'import' }
        imported++
      }
    })
    const saved = lc(await settings.get(BOT).catch(() => ''))
    if (saved && incoming[saved] && known.has(saved)) await mirrorGlobal((await readProfiles(bots)).bots[saved])
    return { imported, missing: missing.length, names: missing.slice(0, 10) }
  }
  /** v0.8.0 import of the global default: the Bot must be one this Orca lists; it is associated when it is not yet. */
  async function importGlobal(id: string, bots: Bot[]) {
    const bot = bots.find(b => lc(b.id) === lc(id))
    if (!bot) throw new Error('這台電腦的 Orca 沒有這個 Bot，未變更全域預設 Bot；請重新關聯')
    await readProfiles(bots)
    const p = await writeProfiles(doc => { const key = lc(id); if (!doc.bots[key]) { const at = new Date(now()).toISOString(); doc.bots[key] = { botId: key, name: bot.name, reviewType: 'comprehensive', customType: '', mode: 'direct', model: '', effort: '', rev: 1, linkedAt: at, updatedAt: at, origin: 'import' } } return doc.bots[key] })
    await settings.set(BOT, lc(id)); await mirrorGlobal(p)
  }
  return Object.assign(d, { sending: () => sendingKeys.size, engine, cli, legacyStatus, dispatchSettings, readProfiles, targetNow, importProfiles, importGlobal, approvalAi, approvalAiCached })
}

import type { OrcaWorkerApi } from 'orca/worker'
import { randomUUID } from 'node:crypto'
import { getBase, prIdOf, type PR } from './core'
import { findSameVersionReview, reviewSummary, reviewDigest, reviewTimeline } from './review-history'
import { createDispatcher, confirmReasons, subjectOf, phaseOf, latestSent, UUID, DEFAULT_BOT, IN_FLIGHT, FINAL_PHASES, CliError, type Dispatcher, type LedgerEntry, type Bot, type Chat, type Watch } from './dispatch'
import { createOrcaCli, resolveBotTarget, cliWorkDir, type OrcaCli } from './orca-cli'
import { createTaskEngine, PRE_SEND, TERMINAL, ATTENTION_TEXT, type CliTask, type Snapshot, type TargetNow, type TaskDeps } from './review-tasks'
import type { ReviewKind } from './review-protocol'
import { join } from 'node:path'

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
  skillBusy?: TaskDeps['skillBusy'] } = {}) {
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
      if (current.refreshedFor === entry.requestId && entry.refreshedFor !== entry.requestId) { entry.refreshedFor = current.refreshedFor; delete entry.refreshError; delete entry.refreshTriedAt }
      if (!entry.watch && current.watch) entry.watch = current.watch
      // v0.7.2 CLI tasks: the engine's newer record (higher seq) wins for every task field.
      if (entry.comm === 2 && (current.seq ?? 0) > (entry.seq ?? 0)) { const keep = { refreshedFor: entry.refreshedFor, refreshError: entry.refreshError, refreshTriedAt: entry.refreshTriedAt }; Object.assign(entry, current, Object.fromEntries(Object.entries(keep).filter(([, v]) => v !== undefined))) }
    }
    byBot[key] = clean(entry)
    const botKeep = Object.entries(byBot).sort((a, b) => Date.parse(b[1].updatedAt) - Date.parse(a[1].updatedAt)).slice(0, 500)
    await orca.storage.set(BOT_LEDGER, clean(Object.fromEntries(botKeep)))
    if (!all[entry.prKey] || all[entry.prKey].requestId === entry.requestId || Date.parse(all[entry.prKey].at) <= Date.parse(entry.at)) all[entry.prKey] = clean(entry)
    const keep = Object.values(all).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, 500)
    await orca.storage.set(LEDGER, clean(Object.fromEntries(keep.map(e => [e.prKey, e]))))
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
  /**
   * The Bot and settings a PR goes to right now, read by the worker itself: the saved global default, the PR's routing
   * resolved with it, the Bot as Orca lists it, and the dispatch settings. A read failure is reported as such (never a
   * placeholder Bot name). Multi-Bot dispatch is not open yet: a PR meant for another Bot is refused.
   */
  async function targetNow(pr: { projectId?: string; repoId?: string }): Promise<TargetNow & { bot?: Bot; settings?: DispatchSettings }> {
    let saved: unknown, s: DispatchSettings
    try { saved = await settings.get(BOT) } catch (e) { return { ok: false, code: 'bot_global_unknown', message: '無法讀取全域預設 Bot 設定（' + errorOf(e).message + '），未送出。' } }
    try { s = await dispatchSettings() } catch (e) { return { ok: false, code: 'target_unknown', message: '無法讀取派送設定（' + errorOf(e).message + '），未送出。' } }
    let listed: Bot[]
    try { listed = await cli.bots() } catch (e) { return { ok: false, code: errorOf(e).code === 'no_cli' ? 'no_cli' : 'bot_list_failed', message: '無法讀取 Orca 的 Bot 清單（' + errorOf(e).message + '），未送出。' } }
    const g = globalBotOf(saved, listed)
    if (!g.bot) return { ok: false, code: g.code, message: g.issue + '未送出。' }
    const globalId = g.bot.id.toLowerCase()
    const r = options.route ? await options.route({ projectId: pr.projectId, repoId: pr.repoId } as PR, globalId).catch(() => null) : { botId: globalId, source: 'global' }
    if (!r) return { ok: false, bot: g.bot, code: 'bot_route_unknown', message: '無法讀取 Bot 關聯設定，無法確認這個 PR 應由哪個 Bot 審核，未送出。' }
    if (String(r.botId).toLowerCase() !== globalId) return { ok: false, bot: g.bot, code: 'bot_route_unsupported', message: '這個 PR 的' + (r.source === 'repo' ? '存放庫' : r.source === 'project' ? '專案' : '') + '指定由另一個 Bot 審核；目前版本只能送給全域預設 Bot，尚未支援派送給其他 Bot。未送出。' }
    const home = s.mode === 'home'
    const snapshot: Snapshot = { botId: globalId, botName: g.bot.name, agent: g.bot.agent || '', model: home ? '' : s.model, effort: home ? '' : s.effort, mode: s.mode, rev: s.rev, routeSource: r.source }
    return { ok: true, snapshot, bot: g.bot, settings: s }
  }
  const UNREADABLE = ['target_unknown', 'bot_global_unknown', 'bot_list_failed', 'no_cli', 'bot_route_unknown']
  const engine = createTaskEngine({
    cli, storage: orca.storage, history: () => d.history, log: options.log ?? (m => { try { orca.log?.(m) } catch {} }), now, timing: options.taskTiming,
    briefDir: options.briefDir ?? join(cliWorkDir(), 'briefs'), paused, skillOf: options.skillOf, skillBusy: options.skillBusy,
    mirror: async t => { await historyReady; return save(t as unknown as LedgerEntry) },
    // A setting or list that cannot be read right now is "unknown" (a person checks); anything else means the target moved.
    targetOf: async t => { const r = await targetNow({ projectId: t.projectId, repoId: t.repositoryId }); return r.ok ? { ok: true, snapshot: r.snapshot } : { ok: false, code: UNREADABLE.includes(r.code) ? 'target_unknown' : 'target_changed', message: r.message } },
    prVersion: async t => { const row = deps.findRow(t.prKey); if (!row) return null; const pr = await deps.fetchFresh(row); return pr.web === t.prUrl ? { sourceSha: pr.sourceCommit || '', targetSha: pr.targetCommit || '' } : null },
  })
  // Unfinished tasks continue as soon as the worker starts (a statusBarItems plugin's worker runs while enabled).
  if (options.autoStart !== false) void historyReady.then(() => engine.resume()).then(n => { if (n) try { orca.log?.('[TFSPR] 接續追蹤 ' + n + ' 個審核任務') } catch {} }).catch(() => {})
  /** A Bot's open chats and opening one, through the one CLI module (the old dispatcher's own CLI caller serves only the legacy relay start). */
  const chatsOf = async (bot: { id: string; name?: string; paused?: boolean }): Promise<{ id: string; title: string; home?: boolean; at?: number }[]> => (await cli.botChats(bot.id)).chats.filter(c => !c.closed).map(c => ({ id: c.id, title: c.title, home: c.home, at: c.at }))
  const openChatOf = async (bot: { id: string }, chatId: string) => { if (!UUID.test(chatId)) throw new CliError('Chat ID 不正確。', 'bad_chat'); return cli.openChat(bot.id, chatId) }
  /** The engine's record of a CLI task is the live one; the ledger keeps a mirror of it. */
  async function liveTask(entry: LedgerEntry): Promise<LedgerEntry> {
    const live = await engine.get(entry.requestId).catch(() => undefined)
    return live && (live.seq ?? 0) > (entry.seq ?? 0) ? { ...entry, ...(live as unknown as LedgerEntry), refreshedFor: entry.refreshedFor, ...(entry.refreshError ? { refreshError: entry.refreshError, refreshTriedAt: entry.refreshTriedAt } : {}) } : entry
  }

  /** Pull the relay's result and the Bot's replies into the ledger entry. */
  async function refresh(entry: LedgerEntry): Promise<LedgerEntry> {
    let changed = false
    const stamp = () => { entry.updatedAt = new Date(now()).toISOString(); changed = true }
    if (entry.comm === 2) {
      // CLI task: the engine tracks it; only the one-PR re-read after a final result happens here.
      const live = await liveTask(entry)
      if (live !== entry) { entry = live; changed = true }
      if (TERMINAL.includes(entry.task as any) && entry.savedAt) await refreshPr(entry, stamp)
      return changed ? save(entry) : entry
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
      if (JSON.stringify(replies) !== JSON.stringify(entry.replies ?? [])) { entry.replies = replies; stamp() }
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
    return changed ? save(entry) : entry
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
    const all = await ledger(), out: Record<string, unknown> = {}
    for (const key of keys) {
      const row = deps.findRow(key)
      if (!row || !row.web) continue
      const entry = all[key] && all[key].prUrl === row.web ? all[key] : undefined
      const botId = entry?.botId || selected
      if (!UUID.test(botId)) continue
      try {
        const digest = reviewDigest(recordsOf(row.web), { sourceSha: row.sourceCommit, targetSha: row.targetCommit }, { botId, prUrl: row.web, requestId: entry?.requestId })
        if (digest.current || digest.lastValid) out[key] = digest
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
    return reviewTimeline(recordsOf(row.web), { sourceSha: row.sourceCommit, targetSha: row.targetCommit }, { prUrl: row.web, botId, offset: input?.offset, limit: input?.limit, now: now() })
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
  handle('reviewHistory.retry', async () => { await historyReady; await migrateStorageHistory(); d.history?.retry(); return d.history?.diagnostics() ?? null })
  handle('bot.list', async () => {
    let bots: Bot[]
    try { bots = await cli.bots() } catch (e) { return { ok: false, bots: [], selected: '', error: errorOf(e), relay: d.relayStatus() } }
    // v0.7.2: a settings file that cannot be read is reported as such, never covered by the default Bot name.
    let saved: unknown
    try { saved = await settings.get(BOT) } catch (e) { return { ok: true, bots, selected: '', settingsError: true, issue: '無法讀取全域預設 Bot 設定（' + errorOf(e).message + '）；修正資料儲存後再送審。', relay: d.relayStatus() } }
    const g = globalBotOf(saved, bots)
    return { ok: true, bots, selected: g.bot?.id ?? '', issue: g.issue, relay: d.relayStatus() }
  })
  // ---- v0.7.2 dispatch settings, CLI channel status, task actions -------------------------------------------------
  handle('bot.settings', async () => {
    try { const s = await dispatchSettings(); return { ok: true, ...s } }
    catch (e) { return { ok: false, error: errorOf(e) } }
  })
  /** `rev`: the revision the panel showed; a different stored one means another change came first (面板設定過期). */
  handle('bot.settings.set', async (input: any) => {
    let current: DispatchSettings
    try { current = await dispatchSettings() } catch (e) { return { ok: false, error: errorOf(e) } }
    if (Number(input?.rev) !== current.rev) return { ok: false, error: { code: 'settings_stale', message: '派送設定已在其他地方變更，請重新讀取後再儲存。' }, settings: current }
    const mode = input?.mode === 'home' ? 'home' : input?.mode === 'direct' ? 'direct' : ''
    if (!mode) return { ok: false, error: { code: 'invalid_params', message: '派送方式不正確。' } }
    const model = mode === 'direct' && typeof input?.model === 'string' ? input.model.trim() : '', effort = model && typeof input?.effort === 'string' ? input.effort.trim() : ''
    if (model && !/^[A-Za-z0-9._:\/-]{1,100}$/.test(model) || effort && !/^[a-z]{1,20}$/i.test(effort)) return { ok: false, error: { code: 'invalid_params', message: 'Model 或 Effort 格式不正確。' } }
    if (model) {
      // Checked against the models Orca lists for the global Bot's agent, in its Home workspace.
      const t = await targetNow({})
      if (!t.ok || !t.bot) return { ok: false, error: { code: t.ok ? 'bot_unset' : t.code, message: t.ok ? '請先選擇全域預設 Bot。' : t.message.replace(/未送出。$/, '未儲存。') } }
      try {
        const target = await resolveBotTarget(cli, t.bot.id), list = await cli.models(target.bot.agent!, target.homeWorktreeId), m = list.find(x => x.id === model)
        if (!m) return { ok: false, error: { code: 'model_unavailable', message: 'Agent「' + target.bot.agent + '」目前沒有 Model「' + model + '」，未儲存。' } }
        if (effort && !m.efforts.includes(effort)) return { ok: false, error: { code: 'effort_unavailable', message: 'Model「' + model + '」不支援 Effort「' + effort + '」，未儲存。' } }
      } catch (e) { return { ok: false, error: { code: 'model_check_failed', message: '無法確認 Model 是否可用（' + errorOf(e).message + '），未儲存。' } } }
    }
    const next: DispatchSettings = { mode, model, effort, rev: current.rev + 1, origin: 'user', updatedAt: new Date(now()).toISOString() }
    await settings.set(DISPATCH_SETTINGS, next)
    return { ok: true, ...next, explicit: true }
  })
  /** Models of the global Bot's agent (for the settings list). Read only. */
  handle('bot.models', async () => {
    const t = await targetNow({})
    if (!t.ok || !t.bot) return { ok: false, models: [], error: t.ok ? { code: 'bot_unset', message: '請先選擇全域預設 Bot。' } : { code: t.code, message: t.message.replace(/未送出。$/, '') } }
    try { const target = await resolveBotTarget(cli, t.bot.id); return { ok: true, agent: target.bot.agent, botId: target.bot.id, homeChat: !!target.homeChatId, models: await cli.models(target.bot.agent!, target.homeWorktreeId) } }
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
  handle('dispatch.confirmSend', async (input: any) => { const id = await taskOf(input); if (!id) return { ok: false, message: '找不到需要確認的審核任務。' }; const d = input?.decision; return d === 'sent' || d === 'not_sent' ? engine.confirmSend(id, d) : { ok: false, message: '確認選項不正確。' } })
  // v0.7.2: the CLI channel's feature check (the old relay's check is used only to start it for old requests).
  handle('bot.orca', async () => { try { const c = await cli.capabilities(); return { version: c.version, ok: c.ok, tested: !c.belowRecommended, min: c.recommended, missing: c.missing, message: c.message } } catch (e) { return { version: '', ok: false, tested: false, min: '', missing: [], message: errorOf(e).message } } })
  handle('bot.select', async (input: any) => {
    const id = String(input?.botId ?? '')
    if (!UUID.test(id)) throw new Error('Bot ID 格式不正確')
    // Settings are fixed before the first Bot choice is saved: a new install starts with direct dispatch.
    try { await dispatchSettings() } catch {}
    await settings.set(BOT, id); return { ok: true }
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
      // The worker decides the Bot and settings itself. What the panel showed is only checked against them: a different
      // Bot or settings revision means the panel is out of date; nothing is sent to another Bot.
      const target = await targetNow({ projectId: pr.projectId, repoId: pr.repoId })
      const asked = String(input?.botId ?? '').toLowerCase(), globalBot = target.bot
      // The panel's Bot is compared with the global default first (v0.7.1 order), then the PR's routing decides.
      if (globalBot && UUID.test(asked) && asked !== globalBot.id.toLowerCase()) return refuse('bot_changed', '全域預設 Bot 已變更為「' + globalBot.name + '」，面板上的 Bot 設定已過期；請重新整理後確認再送。未送出。')
      if (!target.ok) return refuse(target.code, target.message)
      const snap = target.snapshot
      if (!UUID.test(asked)) return refuse('bot_unset', '沒有指定要送給哪個 Bot；請重新整理 Bot 清單後再送。未送出。')
      if (input?.settingsRev !== undefined && input?.settingsRev !== null && Number(input.settingsRev) !== snap.rev) return refuse('settings_changed', '審核 Bot 的派送設定已變更，面板上的設定已過期；請重新整理後確認再送。未送出。')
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
      let chats: { id: string; title: string; home?: boolean }[] = [], chatWarning = ''
      try { chats = await chatsOf(bot) } catch { chatWarning = '無法讀取 Bot 的 chat 清單，不能確認是否已有人送過。' }
      const reasons = confirmReasons(previous, chats, pr.id, pr.sourceCommit, pr.targetCommit)
      if (previous?.comm === 2 && previous.task === 'needs_attention' && previous.sendState !== 'sent' && previous.sendState) reasons.push('上一次審核請求（' + previous.requestId + '）無法確認是否已送出；建立新的審核請求前，請先到 Bot chat 確認。')
      // Whether this Bot already finished this exact version comes from the local review history (actual reviewed
      // Source/Target SHA of a completed structured result), not from a send or from markers in TFS comments.
      let reviewCheck: 'none' | 'unavailable' = 'unavailable', reviewedBefore = false
      try {
        await historyReady
        if (d.history) {
          const records = d.history.query({ prUrl: pr.web, botId: bot.id })
          reviewedBefore = records.some((r: any) => r.botState === 'completed')
          const done = findSameVersionReview(records, { botId: bot.id, prUrl: pr.web, prId: pr.id, collectionId: UUID.test(pr.collection) ? pr.collection : undefined, projectId: pr.projectId, repositoryId: pr.repoId, sourceSha: pr.sourceCommit, targetSha: pr.targetCommit })
          reviewCheck = 'none'
          if (done) reasons.push('Bot「' + bot.name + '」（' + bot.id + '）已於 ' + new Date(done.completedAt || done.resultReceivedAt).toLocaleString('zh-TW', { hour12: false }) + ' 完成此 PR 相同版本（Source／Target SHA 皆相同）的審核，結論：' + (done.verdict === 'passed' ? '審核通過' : '需要修正') + '。是否重新審核？')
        }
      } catch {}
      const repeatRequested = reasons.length > 0
      if (pr.draft) reasons.push('此 PR 目前是草稿；Bot 依審核規則會停止並回報，不會進行審核。')
      if (chatWarning) reasons.push(chatWarning)
      if (reasons.length && input?.confirm !== true) return { state: 'confirm', reasons, entry: previous ?? null, sha: pr.sourceCommit, mode: snap.mode }
      if (paused()) return refuse('data_center', paused())
      const newCommit = !!(previous?.sha && pr.sourceCommit && previous.sha !== pr.sourceCommit)
      const reviewKind: ReviewKind = newCommit ? 'rereview' : input?.confirm === true && repeatRequested ? 'repeat' : reviewedBefore ? 'rereview' : 'initial'
      const at = new Date(now()).toISOString()
      // The reviewed version is Source + Target SHA as TFS has them now; targetSha is left out when TFS did not give one.
      const task: CliTask = { comm: 2, requestId: randomUUID(), prKey: pr.key, prId: pr.id, prUrl: pr.web, sha: pr.sourceCommit, ...(pr.targetCommit ? { targetSha: pr.targetCommit } : {}),
        collection: getBase(), ...(UUID.test(pr.collection) ? { collectionId: pr.collection } : {}), projectId: pr.projectId, repositoryId: pr.repoId,
        botId: bot.id, botName: bot.name, mode: snap.mode, snapshot: { ...snap, botName: bot.name }, reviewKind, reviewCheck,
        state: 'queued', task: 'queued', seq: 0, at, updatedAt: at, chatMode: 'review', attempts: { launch: 0, send: 0, errors: 0, reads: 0, sendChecks: 0 } }
      let entry: any = await engine.enqueue(task)
      // The panel waits for the dispatch itself (queued → chat → brief sent); tracking the review goes on in the worker.
      for (let waited = 0; waited < resultWaitMs; waited += 500) {
        const live = await engine.get(task.requestId)
        if (live) entry = live
        if (!entry || !PRE_SEND.includes(entry.task)) break
        await sleep(500)
      }
      return { state: entry.state, entry: (await ledger())[pr.key]?.requestId === entry.requestId ? (await ledger())[pr.key] : entry, sha: pr.sourceCommit }
    } catch (e: any) {
      return { state: 'error', error: e?.dispatchError ?? errorOf(e) }
    } finally { sendingKeys.delete(key) }
  })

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
      out[key] = entry.state === 'accepted' && !entry.chatId && (entry.chatMode === 'home' || entry.chatsBefore) ? await findChat(entry, 1) : entry
    }
    return out
  })
  handle('dispatch.openChat', async (input: any) => {
    const entry = (await ledger())[String(input?.key ?? '')]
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
  return Object.assign(d, { sending: () => sendingKeys.size, engine, cli, legacyStatus, dispatchSettings })
}

import type { OrcaWorkerApi } from 'orca/worker'
import { randomUUID } from 'node:crypto'
import { getBase, prIdOf, type PR } from './core'
import { findSameVersionReview, reviewSummary, reviewDigest, reviewTimeline } from './review-history'
import { createDispatcher, confirmReasons, subjectOf, phaseOf, latestSent, UUID, DEFAULT_BOT, IN_FLIGHT, FINAL_PHASES, CliError, type Dispatcher, type LedgerEntry, type Bot, type Chat, type Watch } from './dispatch'

const LEDGER = 'dispatchLedger', BOT_LEDGER = 'dispatchBotLedger', BOT = 'dispatchBot'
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
  route?: (pr: PR, globalId: string) => Promise<{ botId: string; source: string } | null> } = {}) {
  const d = options.dispatcher ?? createDispatcher()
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
    }
    byBot[key] = clean(entry)
    const botKeep = Object.entries(byBot).sort((a, b) => Date.parse(b[1].updatedAt) - Date.parse(a[1].updatedAt)).slice(0, 500)
    await orca.storage.set(BOT_LEDGER, clean(Object.fromEntries(botKeep)))
    if (!all[entry.prKey] || all[entry.prKey].requestId === entry.requestId || Date.parse(all[entry.prKey].at) <= Date.parse(entry.at)) all[entry.prKey] = clean(entry)
    const keep = Object.values(all).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, 500)
    await orca.storage.set(LEDGER, clean(Object.fromEntries(keep.map(e => [e.prKey, e]))))
    return entry
  })

  /** Pull the relay's result and the Bot's replies into the ledger entry. */
  async function refresh(entry: LedgerEntry): Promise<LedgerEntry> {
    let changed = false
    const stamp = () => { entry.updatedAt = new Date(now()).toISOString(); changed = true }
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
        const chat = latest((await d.chats({ id: entry.botId, name: entry.botName, paused: false })).filter(c => entry.chatMode === 'home' ? c.home === true : entry.chatMode === 'review' ? c.title.includes(entry.requestId) : !before.has(c.id) && c.title.includes(subjectOf(entry.prId))))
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
    try { listed = await d.chats({ id: rec.botId, name: rec.botName || '', paused: false }) } catch { return { opened: false, message: '無法讀取 Bot 的 chat 清單，請稍後再試。' } }
    if (!listed.some(c => c.id === rec.chatId)) return { opened: false, message: '這次審核的 chat 已不存在或已關閉；歷程內容仍可閱讀。' }
    try { await d.openChat({ id: rec.botId }, rec.chatId); return { opened: true } } catch (e) { return { opened: false, message: errorOf(e).message } }
  })
  handle('reviewHistory.retry', async () => { await historyReady; await migrateStorageHistory(); d.history?.retry(); return d.history?.diagnostics() ?? null })
  handle('bot.list', async () => {
    try {
      // The saved choice is optional: an unreadable data center falls back to the default Bot name.
      const bots = await d.bots(), saved = await settings.get(BOT).catch(() => '')
      const g = globalBotOf(saved, bots)
      return { ok: true, bots, selected: g.bot?.id ?? '', issue: g.issue, relay: d.relayStatus() }
    } catch (e) { return { ok: false, bots: [], selected: '', error: errorOf(e), relay: d.relayStatus() } }
  })
  handle('bot.orca', async () => d.orcaSupport())
  handle('bot.select', async (input: any) => {
    const id = String(input?.botId ?? '')
    if (!UUID.test(id)) throw new Error('Bot ID 格式不正確')
    await settings.set(BOT, id); return { ok: true }
  })

  handle('dispatch.send', async (input: any) => {
    const key = String(input?.key ?? '')
    if (sendingKeys.has(key)) return { state: 'busy', error: { code: 'busy', message: '這個 PR 正在送出中，請等候結果。' } }
    if (paused()) return { state: 'error', error: { code: 'data_center', message: paused() } }
    const row = deps.findRow(key)
    if (!row) return { state: 'error', error: { code: 'stale', message: '清單已過期，請重新整理後再送。' } }
    const support = await d.orcaSupport()
    if (!support.ok) return { state: 'error', error: { code: 'orca_too_old', message: support.message } }
    sendingKeys.add(key)
    try {
      // Always the PR as TFS has it now: status and source commit decide what the Bot reviews.
      let pr: PR
      try { pr = await deps.fetchFresh(row) } catch (e) { return { state: 'error', error: { code: 'refresh_failed', message: '無法重新取得 PR 最新狀態，未送出：' + errorOf(e).message } } }
      if (prIdOf(pr.web) !== String(pr.id)) return { state: 'error', error: { code: 'bad_url', message: '此 PR 的網址不在目前設定的 TFS Collection 底下，未送出。' } }
      if (pr.status !== 'active') return { state: 'error', error: { code: 'not_active', message: 'PR 目前為「' + ({ completed: '已完成', abandoned: '已放棄' } as any)[pr.status] + '」，只能送進行中的 PR。' }, status: pr.status }
      // v0.7.1: the worker decides the Bot itself. The panel's Bot ID is only checked against it: the saved global
      // default (read now), the PR's routing resolved with that global Bot, and the Bot as Orca lists it must all name
      // the same Bot. Anything else is refused with its reason; nothing is sent to another Bot.
      const refuse = (code: string, message: string) => ({ state: 'error', error: { code, message } })
      let saved: unknown
      try { saved = await settings.get(BOT) } catch (e) { return refuse('bot_global_unknown', '無法讀取全域預設 Bot 設定（' + errorOf(e).message + '），未送出。') }
      let listed: Bot[]
      try { listed = await d.bots() } catch (e) { return { state: 'error', error: errorOf(e) } }
      const g = globalBotOf(saved, listed)
      if (!g.bot) return refuse(g.code, g.issue + '未送出。')
      const globalId = g.bot.id.toLowerCase(), asked = String(input?.botId ?? '').toLowerCase()
      if (!UUID.test(asked)) return refuse('bot_unset', '沒有指定要送給哪個 Bot；請重新整理 Bot 清單後再送。未送出。')
      if (asked !== globalId) return refuse('bot_changed', '全域預設 Bot 已變更為「' + g.bot.name + '」，面板上的 Bot 設定已過期；請重新整理後確認再送。未送出。')
      const r = options.route ? await options.route(pr, globalId).catch(() => null) : { botId: globalId, source: 'global' }
      if (!r) return refuse('bot_route_unknown', '無法讀取 Bot 關聯設定，無法確認這個 PR 應由哪個 Bot 審核，未送出。')
      if (String(r.botId).toLowerCase() !== globalId)
        return refuse('bot_route_unsupported', '這個 PR 的' + (r.source === 'repo' ? '存放庫' : r.source === 'project' ? '專案' : '') + '指定由另一個 Bot 審核；目前版本只能送給全域預設 Bot，尚未支援派送給其他 Bot。未送出。')
      let bot: Bot
      try { bot = await d.resolveBot(g.bot.id) } catch (e) { return { state: 'error', error: errorOf(e) } }
      const all = await ledger()
      const history = await botLedger()
      let ownPrevious = history[botKey(pr.key, bot.id)] ?? (all[pr.key]?.botId === bot.id ? all[pr.key] : undefined)
      // No record in plugin storage (e.g. after a reinstall): restore this Bot's last send from the relay's files.
      if (!ownPrevious) { const sent = d.lastSent?.(pr.web, bot.id); if (sent) ownPrevious = await restore(sent, pr.key) }
      const previous = ownPrevious ? await refresh(ownPrevious) : undefined
      if (previous && IN_FLIGHT.includes(previous.state)) return { state: 'busy', entry: previous }
      let chats: { id: string; title: string; home?: boolean }[] = [], chatWarning = ''
      try { chats = await d.chats(bot) } catch { chatWarning = '無法讀取 Bot 的 chat 清單，不能確認是否已有人送過。' }
      const reasons = confirmReasons(previous, chats, pr.id, pr.sourceCommit, pr.targetCommit)
      // Whether this Bot already finished this exact version comes from the local review history (actual reviewed
      // Source/Target SHA of a completed structured result), not from a send or from markers in TFS comments.
      let reviewCheck: 'none' | 'unavailable' = 'unavailable'
      try {
        await historyReady
        if (d.history) {
          const done = findSameVersionReview(d.history.query({ prUrl: pr.web, botId: bot.id }), { botId: bot.id, prUrl: pr.web, prId: pr.id, collectionId: UUID.test(pr.collection) ? pr.collection : undefined, projectId: pr.projectId, repositoryId: pr.repoId, sourceSha: pr.sourceCommit, targetSha: pr.targetCommit })
          reviewCheck = 'none'
          if (done) reasons.push('Bot「' + bot.name + '」（' + bot.id + '）已於 ' + new Date(done.completedAt || done.resultReceivedAt).toLocaleString('zh-TW', { hour12: false }) + ' 完成此 PR 相同版本（Source／Target SHA 皆相同）的審核，結論：' + (done.verdict === 'passed' ? '審核通過' : '需要修正') + '。是否重新審核？')
        }
      } catch {}
      const repeatRequested = reasons.length > 0
      if (pr.draft) reasons.push('此 PR 目前是草稿；Bot 依審核規則會停止並回報，不會進行審核。')
      if (chatWarning) reasons.push(chatWarning)
      if (reasons.length && input?.confirm !== true) return { state: 'confirm', reasons, entry: previous ?? null, sha: pr.sourceCommit }
      const entry = await relayLock(async () => {
        if (paused()) throw new CliError(paused(), 'data_center')
        await d.ensureRelay(bot)
        const at = new Date(now())
        // The reviewed version is Source + Target SHA as TFS has them now; targetSha is left out when TFS did not give one.
        const target = pr.targetCommit ? { targetSha: pr.targetCommit } : {}
        const e: LedgerEntry = { collection: getBase(), collectionId: UUID.test(pr.collection) ? pr.collection : undefined, projectId: pr.projectId, repositoryId: pr.repoId, requestId: randomUUID(), prKey: pr.key, prId: pr.id, prUrl: pr.web, sha: pr.sourceCommit, ...target, botId: bot.id, botName: bot.name, state: 'queued', at: at.toISOString(), updatedAt: at.toISOString(), chatMode: 'review' }
        await save(e)
        try { d.enqueue({ requestId: e.requestId, at: e.at, prKey: e.prKey, collection: e.collection, collectionId: e.collectionId, projectId: e.projectId, repositoryId: e.repositoryId, botId: bot.id, botName: bot.name, allowRepeat: input?.confirm === true && repeatRequested, reviewCheck, prId: pr.id, prUrl: pr.web, sha: pr.sourceCommit, ...target, expiresAt: new Date(at.getTime() + 10 * 60000).toISOString() }) }
        catch (error) { d.history?.ingest({ ...e, state: 'failed', code: 'enqueue_failed', updatedAt: new Date(now()).toISOString() }, 'dispatch-queue'); throw error }
        return e
      }).catch(e => { throw Object.assign(new Error(errorOf(e).message), { dispatchError: errorOf(e) }) })
      for (let waited = 0; waited < resultWaitMs && IN_FLIGHT.includes(entry.state); waited += 500) { await sleep(500); await refresh(entry) }
      if (entry.state === 'queued' && d.withdraw(entry.requestId)) { Object.assign(entry, { state: 'expired', reason: '中繼沒有在時限內取件，已撤回，未送出。', updatedAt: new Date(now()).toISOString() }); await save(entry) }
      // The review chat does not exist yet: Home Chat opens it and reports its ID (or the relay finds it by title).
      return { state: entry.state, entry, sha: pr.sourceCommit }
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
      const listed = await d.chats({ id: entry.botId, name: entry.botName, paused: false }).catch(() => null)
      const pick = listed ? latest(listed.filter(c => c.id === entry.chatId || c.title.includes(entry.requestId))) : undefined
      if (pick) { if (pick.id !== entry.chatId) { entry.chatId = pick.id; entry.chatTitle = pick.title; entry.updatedAt = new Date(now()).toISOString(); await save(entry) } }
      else if (listed) found = { ...entry, chatId: undefined }
      if (!found.chatId) return { opened: false, message: entry.chatId ? '審核 chat 已關閉或找不到，請到 Bot 的 chat 清單查看。' : 'Home Chat 還沒建立審核 chat，請稍後再試，或到 Bot 的 Home Chat 查看。' }
    } else if (entry.chatMode === 'home' || !entry.chatId && entry.chatsBefore) found = await findChat(entry, 1)
    if (!found.chatId) return { opened: false, message: '還找不到這個 PR 的 Bot chat，請稍後再試，或直接到 Bot 的 chat 清單查看。' }
    try { await d.openChat({ id: found.botId }, found.chatId); return { opened: true } } catch (e) { return { opened: false, message: errorOf(e).message } }
  })
  handle('relay.status', async () => d.relayStatus())
  handle('relay.start', async (input: any) => relayLock(async () => { try { const support = await d.orcaSupport(); if (!support.ok) return { started: false, error: { code: 'orca_too_old', message: support.message } }; const bot = await d.resolveBot(String(input?.botId ?? '')); return { started: true, handle: await d.ensureRelay(bot), relay: d.relayStatus() } } catch (e) { return { started: false, error: errorOf(e), relay: d.relayStatus() } } }))
  handle('relay.close', async () => relayLock(() => d.closeRelay()))
  handle('relay.reset', async () => relayLock(async () => { try { return d.resetRelay() } catch (e) { return { reset: false, error: errorOf(e) } } }))
  // v0.6.0 `sending`: sends being prepared right now (none may be while the data center switches).
  return Object.assign(d, { sending: () => sendingKeys.size })
}

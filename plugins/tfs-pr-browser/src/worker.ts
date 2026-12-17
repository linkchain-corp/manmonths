import { createWhatsNew } from './whats-new'
import { createUpdateChecker, updatePrefsOf, UPDATE_DEFAULTS, type UpdatePrefs } from './update-check'
import type { OrcaWorkerApi } from 'orca/worker'
import { writeClipboard, writeSettingsExport, writeSoulTemplate, writeSkillSnippet } from './clipboard'
import { registerBotDispatch } from './bot-dispatch'
import { loadSoulTemplates } from './soul'
import { BotRoutingStore } from './bot-routing'
import { get, probeConnection, approvePut } from './client'
import { createApprovalService, type ApprovalStore } from './approval-service'
import { BASE_SETTING, getBase, setBase, parseBase, GUID, lower, setAliasLookup } from './core'
import { LayoutStore, LAYOUT_KEY, scopeOf } from './layout'
import { collate } from './view'
import { cacheModeOf } from './cache'
import { createReviewCounter, countSnapshot } from './review-count'
import { AutoSync, Notifier, autoSyncOf, AUTO_SYNC_DEFAULTS, UNAVAILABLE_TEXT, type AutoSyncPrefs } from './auto-sync'
import { Associations } from './associations'
import { SyncEngine, ACTIVITY_MAX } from './sync'
import { cleanupRelay, createDispatcher } from './dispatch'
import { createOrcaCli, cliWorkDir } from './orca-cli'
import { createSkillManager, loadOfficial, skillUseFor, SOUL_SNIPPET, STATE_TEXT, type SkillPackage } from './skill-manager'
import { KEYS, PARTS, buildExport, parseExport, mergeScopes, mergeLinks, type Part } from './transfer'
import { DataCenter, PANEL_KEYS } from './data-center'
import { listFolders } from './folders'
import { NewPrTracker, TRACK_FILE } from './new-prs'
import { migrateHistory, migration, backupHistory, listBackups, restoreHistory, exportJson, exportSuggestion, historyFigures, type HistoryHost } from './history-ops'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** v0.9.3: the installed version is the manifest's own (a hand-kept copy here fell behind in v0.9.2 and showed v0.9.1). */
export const VERSION: string = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8')).version
export const PREFS = 'prefs'
/** v0.2.0 kept query summaries in storage; v0.3.0 keeps no PR data on disk. */
const LEGACY_KEYS = ['lastQuerySummary', 'lastPeopleSummary', 'lastHistorySummary']
const timers: ReturnType<typeof setInterval>[] = []
let stopReviewCounter: (() => void) | undefined
let stopTasks: (() => void) | undefined
let stopAutoSync: (() => void) | undefined
let stopUpdates: (() => void) | undefined
/** v0.8.4: the auto sync's last success and the status-bar counts (no PR data), kept in Orca storage across restarts. */
export const AUTO_RUNTIME_KEY = 'autoSync.runtime'

export default function activate(orca: OrcaWorkerApi): void {
  let baseError = ''
  // v0.6.0 data center: every portable setting and the review history live in the folder the person chose; Orca
  // storage keeps only the bootstrap (where that folder is) and the send ledgers. The worker is the only writer.
  const dataCenter = new DataCenter({ storage: orca.storage, settings: orca.settings, version: VERSION, post: (event, payload) => { try { orca.panels.post(event, payload as any) } catch {} }, log: m => orca.log(m) })
  const store = dataCenter.storage()
  const dcReady = (async () => {
    await dataCenter.init()
    try { const r = await dataCenter.importLegacy(); if (r.imported.length) orca.log('[TFSPR] v0.5.x 設定已複製到資料中心：' + r.imported.join(', ')) } catch (e) { dataCenter.logError('import_legacy', e) }
    await mirrorConnection()
  })()
  // v0.5.3 project aliases and custom group order, per collection; the worker is their only writer.
  const layout = new LayoutStore(store, scope => { if (scope === scopeOf(getBase())) { try { orca.panels.post('layout.changed', layout.dto(getBase()) as any) } catch {} } })
  void layout.load()
  setAliasLookup(id => layout.ready ? layout.view(getBase()).alias(id) : '')
  // v0.7.1 project / repository default Bots, per collection (IDs only); the global default is the existing Bot choice.
  const routing = new BotRoutingStore(store, scope => { if (scope === scopeOf(getBase())) { try { orca.panels.post('botRouting.changed', routing.dto(getBase()) as any) } catch {} } })
  void routing.load()
  // v0.8.3 new PR tracking: decided here from every successful TFS read (panel lists and the background auto sync's
  // status-bar read alike, so it does not need an open panel); stored next to the review history, written only while nothing moves.
  const tracker = new NewPrTracker({
    file: () => { if (!dataCenter.ready || dataCenter.busy) return ''; const dir = dataCenter.dir('reviewHistory'); return dir ? join(dir, TRACK_FILE) : '' },
    paused: () => dataCenter.changing, log: m => orca.log(m),
    changed: info => { try { orca.panels.post('newPrs.changed', info as any) } catch {} },
  })
  const engine = new SyncEngine({ get, tracker, post: (event, payload, panel) => { try { orca.panels.post(event, payload, panel ? { panel } : undefined) } catch {} }, baseError: () => baseError, log: m => orca.log(m),
    layout: () => layout.ready && getBase() ? layout.view(getBase()) : undefined,
    listed: (projects, repos) => { const base = getBase(); if (base) void layout.appendKnown(base, projects ? projects.map(p => p.id) : null, repos ? repos.map(r => ({ projectId: r.projectId, id: r.id })) : null) } })
  const associations = new Associations(orca, force => engine.repoList('', force), undefined, store)
  // ---- v0.8.4 background auto sync and Windows notifications (see auto-sync.ts) ----------------------------------
  // One timer drives the status-bar read (every active PR of the Collection, whatever the panels show); the read goes
  // through the sync engine (shared, de-duplicated reads) and the new PR tracker; it also refreshes open lists it covers.
  let autoPrefs: AutoSyncPrefs = { ...AUTO_SYNC_DEFAULTS }
  /** Counts shown from before this worker started (until the first read), with the time they were read. */
  let restoredAt = 0
  const hhmm = (t: string | number) => { if (!t) return ''; const d = new Date(t); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') }
  const syncNote = () => {
    const st = autoSync.status(), parts: string[] = []
    if (restoredAt && !st.lastRunAt) parts.push('以下為 ' + hhmm(restoredAt) + ' 同步的數量（Orca 或外掛重新啟動前）。')
    if (!st.enabled) parts.push('背景自動同步已關閉：不定時查詢 TFS，數量停在最後一次同步；清單的手動重新整理不受影響。')
    else parts.push('背景自動同步：每 ' + st.interval + (st.lastSuccessAt ? ' · 最後成功 ' + hhmm(st.lastSuccessAt) : '') + (st.running ? ' · 同步中' : st.nextAt ? ' · 下次 ' + hhmm(st.nextAt) : '') + (st.state === 'backoff' ? '（同步失敗，延長間隔）' : '') + '；每 4 秒輪播，不受清單篩選影響。')
    return parts.join('\n')
  }
  const grantedNotify = () => { const g = (orca as any).grantedCapabilities; return !Array.isArray(g) || g.includes('notifications:show') }
  const notifyUnavailable = () => !orca.host.has('notifications.show') ? 'no_method' : !grantedNotify() ? 'no_capability' : ''
  const notifier = new Notifier({
    tracker, prefs: () => autoPrefs, log: m => orca.log(m), changed: () => postAutoSync(),
    show: async (title, body) => await orca.host.call('notifications.show', { title, body }) as { delivered: boolean },
    unavailable: notifyUnavailable,
    projectLabel: pr => (layout.ready ? layout.view(getBase()).alias(pr.projectId) : '') || pr.project,
    identity: async () => { try { const c = await engine.context(); return c.me.id ? { id: c.me.id, groups: c.me.groups } : null } catch { return null } },
  })
  tracker.onNew(e => notifier.handle(e))
  let repaintCounter = () => {}
  const autoSync = new AutoSync({
    log: m => orca.log(m),
    changed: () => { repaintCounter(); postAutoSync() },
    run: async () => {
      await ready
      const r = await reviewCounter.refresh()
      try { notifier.sweep() } catch {}
      if (r.ok) { restoredAt = 0; void orca.storage.set(AUTO_RUNTIME_KEY, { lastSuccessAt: Date.now(), base: getBase(), counts: countSnapshot(reviewCounter.summary) } as any).catch(() => {}) }
      return r
    },
  })
  // Strict JSON (Orca refuses an answer with fields left undefined).
  const autoStatus = () => JSON.parse(JSON.stringify({ ...autoSync.status(), prefs: autoPrefs, notify: notifier.diagnostics(), notifyUnavailable: notifyUnavailable() ? UNAVAILABLE_TEXT[notifyUnavailable()] : '' }))
  let postTimer: ReturnType<typeof setTimeout> | null = null
  /** Panels showing the settings or diagnostics repaint the status (at most every 300 ms). */
  function postAutoSync() { if (postTimer) return; postTimer = setTimeout(() => { postTimer = null; try { orca.panels.post('autoSync.changed', autoStatus() as any) } catch {} }, 300); (postTimer as any).unref?.() }
  const reviewCounter = createReviewCounter(engine, getBase, async status => { await orca.host.call('statusBar.update', { id: 'tfs-reader', ...status }) }, { note: syncNote })
  repaintCounter = reviewCounter.repaint
  stopReviewCounter = reviewCounter.stop
  stopAutoSync = () => { autoSync.stop(); if (postTimer) clearTimeout(postTimer) }
  const queryTokens = new Map<string, symbol>()
  // The TFS collection URL lives in the data center (settings/connection.json); the Orca setting mirrors it so the
  // Orca Settings page shows (and can change) it. While the data center cannot be read, the Orca setting is used as is.
  const readConnection = async () => dataCenter.ready ? await dataCenter.get(BASE_SETTING) : await orca.settings.get(BASE_SETTING)
  async function mirrorConnection() {
    if (!dataCenter.ready) return
    try { const dc = String(await dataCenter.get(BASE_SETTING) ?? ''), shown = String(await orca.settings.get(BASE_SETTING) ?? ''); if (dc !== shown) await orca.settings.set(BASE_SETTING, dc) } catch (e) { dataCenter.logError('connection_mirror', e) }
  }
  const loadBase = async () => {
    const before = getBase()
    try { setBase(await readConnection()); baseError = '' } catch (e) { setBase(''); baseError = (e as Error).message }
    if (before !== getBase()) { queryTokens.clear(); associations.invalidate(); engine.reset(); reviewCounter.reset() }
  }
  let ready = dcReady.then(loadBase)
  orca.settings.onDidChange(({ key }) => {
    if (key !== BASE_SETTING) return
    // Changed on Orca's Settings page (or by the mirror itself, which then matches and writes nothing).
    ready = (async () => {
      await dcReady
      if (dataCenter.ready && !dataCenter.readOnly && !dataCenter.changing) try {
        const shown = String(await orca.settings.get(BASE_SETTING) ?? '').trim(), saved = String(await dataCenter.get(BASE_SETTING) ?? '')
        if (shown !== saved) { let parsed: string | null = null; try { parsed = parseBase(shown) } catch {} if (parsed !== null && parsed !== saved) await dataCenter.set(BASE_SETTING, parsed || null) }
      } catch (e) { dataCenter.logError('connection_sync', e) }
      await loadBase()
    })()
    // A new collection is read at once (when the auto sync is on); otherwise the status bar waits for the next sync.
    void ready.then(() => autoSync.runNow('connection'))
  })
  timers.push(setInterval(() => { void reviewCounter.rotate() }, 4000))
  // v0.8.4: the auto sync settings are part of the personal preferences (saved, exported and imported with them).
  // v0.9.1 new release check (update-check.ts): its three choices are personal preferences (prefs.updateCheck).
  let updatePrefs: UpdatePrefs = { ...UPDATE_DEFAULTS }
  const updates = createUpdateChecker({
    installed: VERSION, storage: orca.storage, prefs: () => updatePrefs, log: m => orca.log(m),
    orcaVersion: async () => { try { return (await orcaCli.capabilities()).version || '' } catch { return '' } },
    notify: async (title, body) => await orca.host.call('notifications.show', { title, body }) as { delivered: boolean },
    notifyUnavailable: () => notifyUnavailable() ? UNAVAILABLE_TEXT[notifyUnavailable()] : '',
    changed: view => { try { orca.panels.post('updateCheck.changed', JSON.parse(JSON.stringify(view))) } catch {} },
  })
  stopUpdates = () => updates.stop()
  const loadPrefs = async () => {
    try {
      const p: any = await store.get(PREFS); engine.setMode(cacheModeOf(p?.cacheMode)); autoPrefs = autoSyncOf(p?.autoSync); autoSync.configure(autoPrefs)
      const prev = updatePrefs; updatePrefs = updatePrefsOf(p?.updateCheck); updates.configure(prev)
    } catch {}
  }
  void loadPrefs()
  void (async () => {
    await ready; await loadPrefs()
    let saved: any = null
    try { saved = await orca.storage.get(AUTO_RUNTIME_KEY) } catch {}
    const same = !!saved && typeof saved === 'object' && saved.base === getBase() && !!getBase()
    const lastSuccessAt = same && Number.isSafeInteger(saved.lastSuccessAt) && saved.lastSuccessAt <= Date.now() ? saved.lastSuccessAt as number : 0
    if (lastSuccessAt && saved.counts) { restoredAt = lastSuccessAt; reviewCounter.restore(saved.counts) }
    autoSync.start({ lastSuccessAt, firstDelayMs: 1500 })
    reviewCounter.repaint()
    // Orca start or the plugin enabled: one check soon, then every interval (no panel needed).
    void updates.start()
  })()
  store.onDidChange(({ key }) => { if (key === PREFS) void loadPrefs(); else if (key === LAYOUT_KEY && !layout.ready) void layout.load() })
  void (async () => { for (const key of LEGACY_KEYS) try { if (await orca.storage.get(key) !== null) await orca.storage.delete(key) } catch {} })()

  const panelOf = (ctx: any) => String(ctx?.panel?.id ?? 'orca-cli')
  orca.panels.handle('view.query', async (input: any, ctx) => { await ready; const panel = panelOf(ctx), token = Symbol(); queryTokens.set(panel, token); const range = await associations.scope(String(input?.query?.range || 'all')); if (!range.targets) associations.warm(rows => orca.panels.post('links.changed', { rows })); if (queryTokens.get(panel) !== token) throw new Error('查詢範圍已變更，舊查詢取消。'); return { ...engine.query(panel, { ...input, query: { ...input?.query, targets: range.targets } }), rangeWarning: range.warning || '', links: associations.snapshot() } })
  orca.panels.handle('view.page', async (input: any, ctx) => engine.page(panelOf(ctx), input))
  orca.panels.handle('view.wait', async (_input: any, ctx) => engine.wait(panelOf(ctx)))
  orca.panels.handle('view.release', async (_input: any, ctx) => ({ released: (queryTokens.delete(panelOf(ctx)), engine.release(panelOf(ctx))) }))
  // Last activity. `plan`: which PRs of this list still need a reading to sort by activity (no TFS call; at most 200,
  // PRs already read are skipped). `keys`: read those PRs (at most 100 per request; the panel sends small batches).
  orca.panels.handle('view.activity', async (input: any, ctx) => {
    if (input?.plan === true) return engine.activityPlan(panelOf(ctx), ACTIVITY_MAX, input?.requestId ? String(input.requestId) : undefined)
    const keys = Array.isArray(input?.keys) ? input.keys.slice(0, 100).map(String) : []
    return { items: await engine.activityOf(keys) }
  })
  orca.panels.handle('meta.projects', async (input: any) => { await ready; const range = await associations.scope(String(input?.range || 'all')); const repos = range.targets ? await engine.repoList('', input?.force === true) : null; return { projects: (await engine.projectList(input?.force === true)).filter(p => !repos || repos.some(r => range.targets!.includes(r.id) && r.projectId === p.id)) } })
  // `project` empty: repositories of every project in one collection-level call (grouped by project in the panel).
  orca.panels.handle('meta.repos', async (input: any) => {
    await ready
    const project = String(input?.project ?? '').toLowerCase()
    if (project && !GUID.test(project)) throw Object.assign(new Error('無效的專案 ID'), { code: 'invalid_params' })
    const range = await associations.scope(String(input?.range || 'all')); return { project, repos: (await engine.repoList(project, input?.force === true)).filter(r => !range.targets || range.targets.includes(r.id)).map(({ id, projectId, name }) => ({ id, projectId, name })) }
  })
  orca.panels.handle('links.support', async (input: any) => {
    const supported = associations.supported()
    if (!supported || input?.verify !== true) return { supported, hostApi: orca.api }
    const [projects, workspaces, context] = await Promise.all([orca.host.call('project.list', {}), orca.host.call('workspace.list', {}), orca.host.call('workspace.readContext', {})])
    return { supported, hostApi: orca.api, projects: projects.projects.length, workspaces: workspaces.workspaces.length, truncated: projects.truncated || workspaces.truncated, currentWorkspaceIdentified: !!context?.workspaceId }
  })
  orca.panels.handle('links.list', async (input: any) => { await ready; return associations.inventory(input?.force === true) })
  orca.panels.handle('links.open', async (input: any) => { await ready; return associations.open(input) })
  orca.panels.handle('links.set', async (input: any) => { await ready; const result = await associations.set(input); engine.clearCaches(); orca.panels.post('links.changed', { rows: result.rows }); return result })
  let lastWorkspace: string | undefined
  if (orca.host.has('project.list')) orca.events.on('workspace.changed', ({ context }) => { const id = context?.workspaceId || ''; if (id !== lastWorkspace) { lastWorkspace = id; orca.panels.post('links.workspaceChanged', {}) } })
  // ---- v0.5.3 project aliases and custom order (UI only: never sent to TFS, the Bot or the project links) ----
  const layoutDto = async () => { await ready; await layout.load(); return layout.dto(getBase()) }
  const needBase = () => { if (!getBase()) throw new Error(baseError || '尚未設定 TFS Collection 網址。') }
  orca.panels.handle('layout.get', async () => layoutDto())
  orca.panels.handle('layout.alias', async (input: any) => { await ready; needBase(); return layout.setAlias(getBase(), String(input?.projectId ?? ''), String(input?.alias ?? '').slice(0, 500)) })
  orca.panels.handle('layout.reset', async () => { await ready; needBase(); return layout.resetOrder(getBase()) })
  // `visible`: the ids shown, in their new order (a list drag, or the whole list on the management page). The default
  // order of every known item is the starting point when no custom order exists yet (favourites first, then name).
  orca.panels.handle('layout.move', async (input: any) => {
    await ready; needBase()
    const kind = input?.kind === 'repo' ? 'repo' : 'project', projectId = lower(input?.projectId), visible = Array.isArray(input?.visible) ? input.visible.slice(0, 2000).map(lower) : []
    if (visible.some((id: string) => !GUID.test(id))) throw Object.assign(new Error('無效的排序項目'), { code: 'invalid_params' })
    let known: string[] = []
    try {
      if (kind === 'project') {
        const pinned = new Set<string>(Array.isArray(input?.pinned) ? input.pinned.map(lower) : [])
        known = [...await engine.projectList()].sort((a, b) => (pinned.has(a.id) ? 0 : 1) - (pinned.has(b.id) ? 0 : 1) || collate(a.name, b.name) || a.id.localeCompare(b.id)).map(p => p.id)
      } else known = [...await engine.repoList(projectId)].sort((a, b) => collate(a.name, b.name) || a.id.localeCompare(b.id)).map(r => r.id)
    } catch { /* TFS unavailable: the visible items alone start the order; nothing stored is lost */ }
    return layout.move(getBase(), kind, projectId, visible, known)
  })
  // Every project and repository the account can read (TFS project and repository APIs, not the PR list).
  orca.panels.handle('layout.inventory', async (input: any) => {
    const dto = await layoutDto(); needBase()
    const force = input?.force === true
    const [p, r] = await Promise.allSettled([engine.projectList(force), engine.repoList('', force)])
    return { layout: layout.dto(getBase()), loadedLayout: dto.loaded, projects: p.status === 'fulfilled' ? p.value.map(({ id, name, description }) => ({ id, name, description })) : null, repos: r.status === 'fulfilled' ? r.value.map(({ id, projectId, name }) => ({ id, projectId, name })) : null,
      error: [p, r].filter(x => x.status === 'rejected').map(x => ((x as PromiseRejectedResult).reason?.message || '讀取失敗')).join('；') }
  })
  orca.panels.handle('botRouting.get', async () => { await dcReady; await routing.load(); return routing.dto(getBase()) })
  orca.panels.handle('botRouting.set', async (input: any) => { await dcReady; needBase(); return routing.set(getBase(), input || {}) })
  orca.panels.handle('connection.get', async () => { await ready; return { base: getBase(), configured: !!getBase(), error: baseError } })
  /** Saves the collection URL in the data center, then mirrors it to the Orca setting. */
  const saveConnection = async (base: string) => {
    await dcReady
    if (!dataCenter.ready) throw new Error('資料中心目前無法使用（' + (dataCenter.error?.message || '未知原因') + '），TFS 連線未儲存。請先到「設定 → 資料儲存」確認位置。')
    await dataCenter.set(BASE_SETTING, base)
    await mirrorConnection()
    ready = loadBase(); await ready
  }
  /** A collection URL the person typed: https, no credentials, not a PR, repository or API URL. */
  const collectionOf = (input: any) => { const base = parseBase(String(input?.base ?? '').slice(0, 300)); if (!base) throw new Error('請填入 TFS Collection 網址。'); if (/\/(?:_git|_apis|pullrequest)(?:\/|$)/i.test(new URL(base).pathname)) throw new Error('請填入 TFS Collection 網址，不是單一 PR、存放庫或 API 網址。'); return base }
  orca.panels.handle('connection.save', async (input: any) => { await saveConnection(collectionOf(input)); return { base: getBase(), configured: !!getBase() } })
  // v0.7.1: tests a collection URL without saving it (same read-only requests and Windows authentication as a query).
  orca.panels.handle('connection.test', async (input: any) => {
    let base: string
    try { base = collectionOf(input) } catch (e) { return { ok: false, step: 'input', message: (e as Error).message, base: '' } }
    return { ...await probeConnection(base), base }
  })
  // ---- v0.5.4 settings export / import (moving between a folder install and a Git install, or another computer) ----
  // v0.5.7: `{ copy: false }` only builds the text (the panel saves it to a file through Orca's save dialog).
  orca.panels.handle('settings.export', async (input: any) => {
    await ready
    if (!dataCenter.ready) throw new Error('資料中心目前無法使用（' + (dataCenter.error?.message || '未知原因') + '），無法匯出設定。')
    const get = async (key: string) => { try { return await store.get(key) } catch { return null } }
    const text = buildExport(VERSION, getBase(), { prefs: await get(KEYS.prefs), repoColors: await get(KEYS.repoColors), layout: await get(KEYS.layout), dispatchBot: await get(KEYS.bot), botProfiles: await get(KEYS.profiles), botRouting: await get(KEYS.routing), repositoryLinks: await get(KEYS.links), onboarding: await get(KEYS.onboarding) })
    if (input?.copy === false) return { text, copied: false, reason: '' }
    const copy = await writeSettingsExport(text)
    return { text, ...copy }
  })
  // What a pasted export holds, compared with this install. Nothing is written.
  orca.panels.handle('settings.importPreview', async (input: any) => {
    await ready
    const parsed = parseExport(input?.text)
    if (!parsed.ok) return parsed
    const d = parsed.data
    let links = { usable: 0, skipped: 0, error: '' }
    if (d.repositoryLinks) try { const m = await associations.matchLinks(d.repositoryLinks); links = { usable: m.usable.length, skipped: m.skipped, error: '' } } catch (e) { links.error = (e as Error).message }
    const scopes = d.layout ? Object.values(d.layout) : []
    // Bot IDs belong to one Orca install: those this Orca does not have are counted (they show as 「Bot 不存在」).
    let known: Set<string> | null = null
    if (d.botRouting || d.dispatchBot || d.botProfiles) try { known = new Set((await botDispatcher.bots()).map(b => b.id.toLowerCase())) } catch {}
    let routingInfo: Record<string, unknown> | null = null
    if (d.botRouting) {
      await routing.load(true)
      const list = Object.entries(d.botRouting.scopes), ids = new Set(list.flatMap(([, r]) => [...Object.values(r.projects), ...Object.values(r.repos).map(x => x.botId)]))
      routingInfo = { collections: list.length, projects: list.reduce((n, [, r]) => n + Object.keys(r.projects).length, 0), repos: list.reduce((n, [, r]) => n + Object.keys(r.repos).length, 0),
        skipped: d.botRouting.skipped, current: list.some(([k]) => k === scopeOf(getBase())), replaces: list.filter(([k]) => { const c = routing.get(k); return Object.keys(c.projects).length + Object.keys(c.repos).length > 0 }).length,
        bots: ids.size, unknownBots: known ? [...ids].filter(id => !known!.has(id)).length : null, readable: routing.ready }
    }
    return { ok: true, plugin: parsed.plugin, exportedAt: parsed.exportedAt, current: getBase(), parts: {
      connection: d.connection ? { url: d.connection, same: d.connection === getBase() } : null,
      prefs: d.prefs ? { favorites: Array.isArray(d.prefs.favorites) ? d.prefs.favorites.length : 0 } : null,
      repoColors: d.repoColors ? { repos: Object.values(d.repoColors).reduce((n: number, v: any) => n + (v && typeof v === 'object' ? Object.keys(v).length : 0), 0) } : null,
      layout: d.layout ? { collections: scopes.length, aliases: scopes.reduce((n, l) => n + Object.keys(l.aliases).length, 0), ordered: scopes.reduce((n, l) => n + (l.projects.length ? 1 : 0) + Object.keys(l.repos).length, 0) } : null,
      dispatchBot: d.dispatchBot ? { found: known ? known.has(d.dispatchBot) : null } : null,
      botProfiles: d.botProfiles ? { total: Object.keys(d.botProfiles).length, unknownBots: known ? Object.keys(d.botProfiles).filter(id => !known!.has(id)).length : null } : null,
      botRouting: routingInfo,
      repositoryLinks: d.repositoryLinks ? { total: d.repositoryLinks.length, ...links } : null,
      onboarding: d.onboarding ? {} : null,
    } }
  })
  // Writes the chosen worker-owned parts; the panel writes its own (prefs, colours, onboarding) from `panel`.
  orca.panels.handle('settings.import', async (input: any) => {
    await ready
    const parsed = parseExport(input?.text)
    if (!parsed.ok) throw new Error(parsed.error)
    const want = new Set<Part>((Array.isArray(input?.parts) ? input.parts : []).filter((p: any) => (PARTS as readonly string[]).includes(p)))
    const d = parsed.data, done: Record<string, unknown> = {}, failed: Record<string, string> = {}
    // A copy of the current settings files in backups/ before anything is replaced (stops the import when it fails).
    await dataCenter.backupSettings('before-import')
    const step = async (part: Part, fn: () => Promise<unknown>) => { if (!want.has(part)) return; try { done[part] = await fn() ?? true } catch (e) { failed[part] = (e as Error).message || '未知錯誤' } }
    await step('connection', async () => { if (!d.connection || d.connection === getBase()) return false; await saveConnection(d.connection); return true })
    await step('layout', async () => d.layout ? layout.importScopes(d.layout, mergeScopes) : 0)
    // A Bot ID this Orca does not have is not written: the global default stays as it is (never another Bot).
    // v0.8.0: associated Bots first (only those this Orca lists; the others are to be re-associated), then the global default.
    let listed: Awaited<ReturnType<typeof orcaCli.bots>> | null = null
    const botsHere = async () => listed ??= await orcaCli.bots()
    await step('botProfiles', async () => {
      if (!d.botProfiles) return false
      let bots
      try { bots = await botsHere() } catch { throw new Error('無法讀取 Orca 的 Bot 清單，未匯入已關聯 Bot') }
      return dispatcher.importProfiles(d.botProfiles, bots)
    })
    await step('dispatchBot', async () => {
      if (!d.dispatchBot) return false
      let bots
      try { bots = await botsHere() } catch { throw new Error('無法讀取 Orca 的 Bot 清單，未變更全域預設 Bot') }
      await dispatcher.importGlobal(d.dispatchBot, bots); return true
    })
    await step('botRouting', async () => d.botRouting ? routing.importScopes(d.botRouting.scopes) : 0)
    await step('repositoryLinks', async () => { if (!d.repositoryLinks) return { imported: 0, skipped: 0 }; const r = await associations.importLinks(d.repositoryLinks, mergeLinks); engine.clearCaches(); return r })
    const panel: Record<string, unknown> = {}
    if (want.has('prefs') && d.prefs) panel.prefs = d.prefs
    if (want.has('repoColors') && d.repoColors) panel.repoColors = d.repoColors
    if (want.has('onboarding') && d.onboarding) panel.onboarding = true
    return { done, failed, panel, base: getBase() }
  })
  orca.panels.handle('meta.context', async () => { await ready; const ctx = await engine.context(); return { me: { name: ctx.me.name, known: !!ctx.me.id, warning: ctx.me.warning }, base: getBase() } })
  orca.panels.handle('people.list', async (input: any) => { await ready; const range = await associations.scope(String(input?.range || 'all')); return engine.peopleList(range.targets) })
  // v0.8.3: opening a PR's detail clears its NEW mark (the PR as the list holds it; before the TFS read, which may fail).
  orca.panels.handle('pr.detail', async (input: any, ctx) => {
    const key = String(input?.key ?? ''), row = engine.findRow(key)
    if (row) try { tracker.markRead({ prs: [row] }, 'detail') } catch {}
    return engine.detail(key, panelOf(ctx))
  })
  // v0.8.3 new PRs: counts for the list bar and 「全部標為已讀」. `scope` 'list': the NEW PRs of this panel's list (its
  // search and filters, every page); 'all': every unread new PR of the current TFS Collection. Nothing is read from TFS.
  const collectionNow = async () => { try { return (await engine.context()).collection } catch { return '' } }
  orca.panels.handle('newPrs.status', async (_input: any, ctx) => {
    await ready
    let list = 0
    try { list = engine.newRows(panelOf(ctx)).length } catch {}
    const collection = await collectionNow()
    tracker.ensure()
    return { list, all: collection ? tracker.unread(collection).length : 0, state: tracker.state }
  })
  orca.panels.handle('newPrs.markRead', async (input: any, ctx) => {
    await ready
    const scope = input?.scope === 'all' ? 'all' : 'list'
    if (scope === 'list') return { scope, marked: tracker.markRead({ prs: engine.newRows(panelOf(ctx)) }, 'list') }
    const collection = await collectionNow()
    if (!collection) throw new Error('目前無法確認 TFS Collection，未變更已讀狀態。')
    tracker.ensure()
    return { scope, marked: tracker.markRead({ keys: tracker.unread(collection).map(r => r.key) }, 'all') }
  })
  // Extra PR information, one part per request, only for the open detail (never for list rows, never polled).
  orca.panels.handle('pr.extra', async (input: any) => { await ready; return engine.extra(String(input?.key ?? ''), String(input?.part ?? ''), input?.force === true) })
  orca.panels.handle('pr.unpin', async (_input: any, ctx) => { engine.unpin(panelOf(ctx)); return { ok: true } })
  orca.panels.handle('clipboard.write', async (input: any) => writeClipboard(String(input?.text ?? '')))
  // v0.7.1: Soul reference templates (read, preview, copy). The plugin never creates a Bot or writes a SOUL.md; Bots
  // the person created in Orca are only chosen below. Files an earlier version wrote (data center bots/, Bot folders)
  // are left exactly as they are.
  orca.panels.handle('soul.templates', async () => { try { return { ok: true, templates: loadSoulTemplates() } } catch (e) { return { ok: false, templates: [], error: '無法讀取 Soul 範本檔案（' + String((e as any)?.code || 'read_failed') + '）' } } })
  orca.panels.handle('clipboard.writeSoulTemplate', async (input: any) => writeSoulTemplate(String(input?.id ?? '').slice(0, 40)))
  const botDispatcher = createDispatcher({ historyTarget: () => dataCenter.historyTarget() })
  // v0.7.2: one Orca CLI module for every Bot call (dispatch, tracking, settings checks).
  const orcaCli = createOrcaCli()
  // v0.7.3: the official shared review Skill (one release resource in the plugin; installed per Bot on request).
  let official: SkillPackage | null = null
  const officialSkill = () => official ??= loadOfficial()
  const dispatcher = registerBotDispatch(orca, { findRow: key => engine.findRow(key), fetchFresh: async row => (await engine.fetchOne(row, 3)).pr }, {
    dispatcher: botDispatcher, settings: store, cli: orcaCli, log: m => orca.log(m),
    // The brief relies on the Skill only when the agent(s) that will read it in a new chat reach the current files.
    skillOf: (bot, home, mode) => { try { return skillUseFor(bot.id, home, officialSkill(), { agent: bot.agent, mode }) } catch { return { state: 'fallback', status: 'unknown' } } },
    // A Bot's new tasks wait while its Skill is installed or updated (the manager refuses updates while tasks run).
    skillBusy: botId => skills.isBusy(botId),
    // v0.8.0 first-send reminder: the same manager as the settings (state read from the Bot home, install with its lock,
    // backup and journal; refused while the Bot has running reviews).
    skillGate: { status: async botId => (await skills.status(botId)).status, install: async botId => { wtCache = null; return skills.apply(botId, { expect: 'not_installed' }) }, busy: botId => skillTasks(botId) },
    // v0.8.0: repository > project > global; each level's Bot is checked by the dispatcher (never another Bot instead).
    routing,
    route: async (pr, globalId) => { await routing.load(true); return routing.ready ? routing.route(getBase(), pr.projectId, pr.repoId, globalId) : null },
    paused: () => dataCenter.changing ? '資料儲存位置正在切換，暫停送審；完成後再送出。' : '' })
  stopTasks = () => dispatcher.engine.stop()
  // ---- v0.10.0 PR 快捷核准 (approval-service.ts): the person's own approval vote, after a fresh check and confirmation ----
  // The setting (prefs.approval.enabled, default on) is read from the data center on every request: turned off, the
  // worker refuses every check and write (the panel hiding the button is not the protection).
  const approvalEnabled = async () => { try { const p: any = await store.get(PREFS); return !(p && typeof p === 'object' && p.approval && p.approval.enabled === false) } catch { return false } }
  const approvals = createApprovalService({
    get, put: approvePut, base: getBase, findRow: key => engine.findRow(key),
    ai: (row, latest) => dispatcher.approvalAi(row, latest), aiCached: rows => dispatcher.approvalAiCached(rows),
    store: () => { const h: any = dispatcher.history; return !dataCenter.changing && h && h.engine === 'sqlite' && !h.closed && h.approvals ? h.approvals as ApprovalStore : null },
    enabled: approvalEnabled,
    paused: () => dataCenter.changing ? '資料儲存位置正在切換，暫停核准；完成後再操作。' : dataCenter.readOnly ? '資料中心目前為唯讀，無法保存核准紀錄，未核准。' : '',
    refreshRow: async row => { await engine.fetchOne(row, 3) },
    changed: key => { try { orca.panels.post('approval.changed', { key } as any) } catch {} },
    counts: () => { void reviewCounter.refresh().catch(() => {}) },
    log: m => orca.log(m),
  })
  const approvalCall = (fn: (input: any) => Promise<any>) => async (input: any) => { await ready; try { return plainJson(await fn(input)) } catch (e: any) { return plainJson({ result: 'error', code: String(e?.code || 'approval_failed'), message: String(e?.message || '核准檢查失敗').slice(0, 300) }) } }
  const plainJson = (v: unknown) => JSON.parse(JSON.stringify(v ?? null))
  orca.panels.handle('approval.list', approvalCall(input => approvals.list(input)))
  orca.panels.handle('approval.check', approvalCall(input => approvals.check(input)))
  orca.panels.handle('approval.confirm', approvalCall(input => approvals.confirm(input)))
  orca.panels.handle('approval.recheck', approvalCall(input => approvals.recheck(input)))
  orca.panels.handle('approval.history', approvalCall(input => approvals.history(input)))
  let wtCache: { at: number; value: ReturnType<typeof orcaCli.worktrees> } | null = null
  /** Review tasks of one Bot that may still run (an install or update of its Skill waits for them). */
  const skillTasks = async (botId: string) => (await dispatcher.engine.active()).filter(t => String(t.botId).toLowerCase() === botId && (t.task !== 'needs_attention' || t.watch)).length
  const skills = createSkillManager({
    bots: () => orcaCli.bots(),
    // The Bot Home as Orca lists it: exactly one local, unarchived botHome workspace with this Bot's name.
    homeOf: async bot => {
      // One `worktree ps` serves a whole list read (a few seconds); every install still re-reads it.
      if (!wtCache || Date.now() - wtCache.at > 3000) wtCache = { at: Date.now(), value: orcaCli.worktrees() }
      let w
      try { w = await wtCache.value } catch (e) { wtCache = null; throw e }
      const homes = w.list.filter((x: any) => x && x.botHome === true && typeof x.bot === 'string' && x.bot.toLowerCase() === bot.name.toLowerCase() && (x.hostId === undefined || x.hostId === 'local') && x.isArchived !== true && typeof x.path === 'string' && x.path)
      if (homes.length !== 1) return { ok: false as const, code: homes.length ? 'home_ambiguous' : 'home_missing', message: homes.length ? '這個 Bot 有多個 Home 工作區，無法確認 Bot 資料夾。' : w.truncated ? 'Orca 工作區清單過長，找不到這個 Bot 的資料夾。' : 'Orca 沒有列出這個 Bot 的本機資料夾（Bot Home）。' }
      return { ok: true as const, path: String(homes[0].path) }
    },
    busy: botId => skillTasks(botId),
    workDir: cliWorkDir(), official: officialSkill, log: m => orca.log(m),
  })
  // Orca accepts only strict JSON from a handler: fields left `undefined` (e.g. no backup) would make it reject the whole
  // answer, so every Skill answer goes through one JSON round trip.
  const plain = <T,>(v: T): T => JSON.parse(JSON.stringify(v ?? null))
  /**
   * v0.8.0 one Bot's Skill as the shared Skill guide shows it (first-run setup, linking a Bot, the send reminder): the state
   * read from its home now (version, integrity, what each agent reaches), its running reviews (an install waits for them)
   * and whether an install of it runs right now. Read only.
   */
  orca.panels.handle('skills.status', async (input: any) => {
    const id = String(input?.botId ?? '').toLowerCase()
    try {
      if (input?.fresh === true) wtCache = null
      const r = await skills.status(id)
      let busy = 0
      try { busy = await skillTasks(id) } catch { busy = -1 }
      return plain({ ok: true, botId: id, name: r.bot?.name || '', agent: r.bot?.agent || '', status: r.status, busy, installing: skills.isBusy(id), official: skills.officialInfo(), states: STATE_TEXT })
    } catch (e) { return plain({ ...skillError(e), botId: id, states: STATE_TEXT }) }
  })
  const skillError = (e: unknown) => ({ ok: false, error: { code: String((e as any)?.code || 'skills_failed'), message: String((e as any)?.message || e).slice(0, 300) } })
  orca.panels.handle('skills.list', async () => { try { return plain({ ok: true, ...(await skills.list()), states: STATE_TEXT, soulSnippet: SOUL_SNIPPET }) } catch (e) { let info = null; try { info = skills.officialInfo() } catch {} return plain({ ...skillError(e), official: info, bots: [], states: STATE_TEXT, soulSnippet: SOUL_SNIPPET }) } })
  orca.panels.handle('skills.apply', async (input: any) => {
    const items = Array.isArray(input?.items) ? input.items.slice(0, 100).map((x: any) => ({ botId: String(x?.botId ?? ''), expect: typeof x?.expect === 'string' ? x.expect : undefined, confirm: x?.confirm === true })) : []
    if (!items.length) return plain({ ok: false, results: [], error: { code: 'invalid_params', message: '沒有選擇 Bot。' } })
    wtCache = null
    try { return plain({ ok: true, ...(await skills.applyMany(items)) }) } catch (e) { return plain({ ...skillError(e), results: [] }) }
  })
  orca.panels.handle('clipboard.writeSkillSnippet', async () => writeSkillSnippet())
  orca.panels.handle('skills.diff', async (input: any) => { try { return plain(await skills.diff(String(input?.botId ?? ''))) } catch (e) { return plain({ ok: false, message: String((e as any)?.message || e) }) } })
  orca.panels.handle('skills.export', async (input: any) => { try { return plain(skills.exportPackage(String(input?.path ?? '').slice(0, 400))) } catch (e) { return plain({ ok: false, message: String((e as any)?.message || e) }) } })
  let lastCleanup: any = null
  // Every relay directory (v5 and the older v4/v3 ones) is cleaned by the same 7-day rule once its requests are settled.
  // Files of a request are removed only when the review history already holds all of its data (checked per request,
  // also against pending and isolated events of other processes); the rest is kept for the next run.
  const cleanup = () => {
    try {
      // Without a usable review history nothing can prove a relay file is saved: nothing is cleaned.
      const history = dispatcher.history
      if (!history) { lastCleanup = { at: new Date().toISOString(), skipped: 'data_center' }; return }
      dispatcher.migrateHistory()
      const total = { results: 0, done: 0, replies: 0, temp: 0, tracking: 0, reports: 0, kept: 0 }
      for (const dir of dispatcher.relayDirs()) { const r = cleanupRelay(dir, Date.now(), undefined, history.coverage(dir)); for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += r[k] }
      // Daily: write the WAL back and cut it to its size limit (skipped when another process holds the database).
      let checkpoint: any = null
      if (history.engine === 'sqlite') try { checkpoint = (history as any).checkpoint('TRUNCATE') } catch (e: any) { checkpoint = { error: String(e?.code || 'busy') } }
      const briefs = dispatcher.engine.cleanup()
      lastCleanup = { at: new Date().toISOString(), ...total, briefs, checkpoint }
    } catch (e) { lastCleanup = { at: new Date().toISOString(), error: (e as Error).message } }
  }
  orca.panels.handle('cache.clear', async () => { engine.clearCaches(); engine.metrics.reset(); return { cleared: true } })
  orca.panels.handle('diagnostics.get', async () => ({ version: VERSION, base: getBase(), baseError, hostApi: orca.api, ...engine.diagnostics(), relay: dispatcher.relayStatus(), relayCleanup: lastCleanup, cliTasks: await dispatcher.engine.diagnostics().catch(() => null), legacyRelay: await dispatcher.legacyStatus().catch(() => null), reviewHistory: dispatcher.history?.diagnostics() ?? null, newPrs: tracker.diagnostics(), autoSync: autoStatus(), dataCenter: dataCenter.status() }))
  // ---- v0.8.4 auto sync and notifications: status for the settings, and a test notification (no PR record changes) ----
  orca.panels.handle('autoSync.status', async () => autoStatus() as any)
  orca.panels.handle('autoSync.testNotify', async () => notifier.test())
  // ---- v0.6.0 data center: the panel's own settings, status, checks and switching ----------------------------
  const panelKey = (input: any) => { const key = String(input?.key ?? ''); if (!PANEL_KEYS.includes(key)) throw Object.assign(new Error('不支援的設定項目'), { code: 'invalid_params' }); return key }
  const whatsNew = createWhatsNew(store, VERSION)
  orca.panels.handle('updates.list', async () => whatsNew.list())
  orca.panels.handle('updates.open', async () => whatsNew.open())
  orca.panels.handle('updates.present', async () => whatsNew.present())
  orca.panels.handle('updates.dismiss', async () => whatsNew.dismiss())
  // v0.9.1 the new release check (before an update; the notice above is after one).
  orca.panels.handle('updateCheck.status', async () => JSON.parse(JSON.stringify(await updates.status())))
  orca.panels.handle('updateCheck.now', async () => JSON.parse(JSON.stringify(await updates.checkNow())))
  orca.panels.handle('store.get', async (input: any) => ({ value: await store.get(panelKey(input)) }))
  orca.panels.handle('store.set', async (input: any) => { const key = panelKey(input); if (key === PREFS) await whatsNew.savePrefs(input?.value); else await store.set(key, input?.value ?? null); return { ok: true } })
  /** Why the data center may not switch now (''): every writer of the review history must be stopped. */
  const switchBlocker = (drain: boolean) => {
    const r = dispatcher.relayStatus()
    if (r.running || r.pendingCreate) return '審核 Bot 中繼正在執行' + (r.pendingCreate ? '（或建立結果不明）' : '') + '。為避免審核歷程寫到舊位置，請等審核結果回報後，在「審核 Bot」面板按「關閉中繼」，再切換資料儲存位置。'
    if (r.legacy?.running) return '舊版中繼仍在等候審核結果，請等它結束後再切換資料儲存位置。'
    if (dispatcher.sending() || dispatcher.queued()) return '仍有審核請求正在送出或排隊，請等送出完成後再切換。'
    const h = dispatcher.history
    if (h) { if (drain) h.retry(); const pending = h.diagnostics().pending; if (pending) return '審核歷程還有 ' + pending + ' 筆事件尚未寫入（檔案可能被占用），請稍後再試。' }
    return ''
  }
  // ---- v0.6.1 SQLite review history: figures, migration, backup, restore, v0.6.0 export ----------------------------
  const historyHost: HistoryHost = { dataCenter, blocker: switchBlocker, closeHistory: () => dispatcher.closeHistory(), version: VERSION }
  let figures: { at: number; value: any } | null = null
  /** Counts and sizes from structured columns and file sizes only, at most every 15 seconds (never decodes a record). */
  const historyNow = () => {
    if (dataCenter.changing || dataCenter.engine !== 'sqlite') return null
    if (figures && Date.now() - figures.at < 15000) return figures.value
    let value: any = null
    try { value = historyFigures(dispatcher.history) } catch (e) { dataCenter.logError('history_figures', e) }
    if (!value && dispatcher.historyError()) value = { engine: 'sqlite', error: dispatcher.historyError() }
    figures = { at: Date.now(), value }
    return value
  }
  const dcStatus = async () => {
    await dcReady
    const history = historyNow(), stats = await dataCenter.stats()
    if (stats && history && Number.isInteger(history.records)) stats.historyRecords = history.records
    return { ...dataCenter.status(), stats, history, migration: { ...migration }, backups: dataCenter.engine === 'sqlite' ? listBackups(dataCenter).length : 0, exportSuggestion: exportSuggestion(dataCenter), blocker: dataCenter.changing ? '' : switchBlocker(false) }
  }
  const announce = async () => { figures = null; engine.clearCaches(); try { orca.panels.post('dataCenter.changed', await dcStatus() as any) } catch {} }
  /** v0.6.0 data centers are converted when nothing writes (sends paused meanwhile); tried again every minute until done. */
  let migrating: Promise<unknown> | null = null
  /** Never retried on its own after a failure or while waiting for the person's decision on unreadable records. */
  const autoMigrate = (options: { acceptUnreadable?: boolean } = {}) => {
    if (migrating || !dataCenter.ready || dataCenter.readOnly || dataCenter.changing || dataCenter.engine !== 'json' || migration.state === 'failed' || migration.state === 'confirm') return migrating
    return migrating = (async () => {
      migration.state = 'running'; migration.message = '正在將審核歷程轉換為 SQLite…'
      const r = await migrateHistory(historyHost, options)
      if (r.ok && !r.already) { orca.log('[TFSPR] 審核歷程已轉換為 SQLite：' + r.report?.records + ' 筆'); figures = null; await announce() }
      else if (!r.ok) { orca.log('[TFSPR] 審核歷程尚未轉換（' + r.code + '）'); try { orca.panels.post('dataCenter.changed', await dcStatus() as any) } catch {} }
    })().finally(() => { migrating = null })
  }
  void dcReady.then(() => { const t = setTimeout(autoMigrate, 10000); (t as any).unref?.() })
  timers.push(setInterval(autoMigrate, 60000))
  orca.panels.handle('history.migrate', async (input: any) => {
    await dcReady
    if (dataCenter.engine !== 'json') return { ok: true, already: true }
    // Started by the person: a failed attempt may be tried again.
    // acceptUnreadable: the person confirmed converting without the unreadable records listed in the status.
    if (migration.state === 'failed' || migration.state === 'confirm') migration.state = 'idle'
    if (input?.acceptUnreadable === true) { if (migrating) await migrating; await autoMigrate({ acceptUnreadable: true }); return { ok: migration.state === 'done', state: migration.state, message: migration.message } }
    if (migrating) await migrating; else await autoMigrate()
    return { ok: migration.state === 'done', state: migration.state, message: migration.message }
  })
  orca.panels.handle('history.backups', async () => { await dcReady; return { backups: listBackups(dataCenter) } })
  orca.panels.handle('history.backup', async () => {
    await dcReady
    if (dataCenter.changing) throw new Error('已有一個資料儲存作業進行中。')
    const r = await backupHistory(dataCenter, 'manual')
    return { ...r, backups: listBackups(dataCenter) }
  })
  orca.panels.handle('history.restore', async (input: any) => {
    await dcReady
    const r = await restoreHistory(historyHost, String(input?.name ?? '').slice(0, 120))
    if (r.ok) await announce()
    return r
  })
  orca.panels.handle('history.exportJson', async (input: any) => { await dcReady; return exportJson(historyHost, String(input?.path ?? '').slice(0, 400)) })
  orca.panels.handle('dataCenter.status', async () => dcStatus())
  // v0.7.1: drives and subfolders for the folder browser (read only); the chosen path still goes through inspect/apply.
  orca.panels.handle('folders.list', async (input: any) => listFolders(String(input?.path ?? '').slice(0, 260)))
  orca.panels.handle('dataCenter.measure', async () => { await dcReady; return { stats: await dataCenter.measure() } })
  orca.panels.handle('dataCenter.inspect', async (input: any) => { await dcReady; return { ...dataCenter.inspect(String(input?.path ?? '').slice(0, 400)), blocker: switchBlocker(false) } })
  orca.panels.handle('dataCenter.apply', async (input: any) => {
    await dcReady
    const mode = ['use', 'fresh', 'migrate'].includes(input?.mode) ? input.mode : ''
    if (!mode) throw Object.assign(new Error('無效的操作'), { code: 'invalid_params' })
    const result = await dataCenter.switchTo(String(input?.path ?? '').slice(0, 400), mode, () => switchBlocker(true))
    if (result.ok) {
      // Everything read from the old location is read again from the new one.
      engine.clearCaches(); associations.invalidate(); tracker.invalidate()
      await layout.load(true); await routing.load(true)
      try { orca.panels.post('botRouting.changed', routing.dto(getBase()) as any) } catch {}
      await mirrorConnection()
      ready = loadBase(); await ready; void autoSync.runNow('dataCenter')
      void loadPrefs()
      try { dispatcher.migrateHistory() } catch (e) { dataCenter.logError('migrate_relay_history', e) }
      figures = null; migration.state = 'idle'
      orca.panels.post('dataCenter.changed', await dcStatus() as any)
    }
    return result
  })
  // Opens the current data center in Windows Explorer (Orca's host API has no "open folder"; only this fixed path).
  orca.panels.handle('dataCenter.open', async () => {
    await dcReady
    if (!dataCenter.ready || !existsSync(dataCenter.root)) return { opened: false, message: '資料中心目前無法使用，無法開啟資料夾。' }
    if (process.platform !== 'win32') return { opened: false, message: '此平台不支援開啟資料夾。' }
    const explorer = join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe')
    return new Promise(resolve => execFile(explorer, [dataCenter.root], { windowsHide: false }, (e: any) => resolve(e && e.code === 'ENOENT' ? { opened: false, message: '找不到 Windows 檔案總管。' } : { opened: true })))
  })
  // Idle upkeep: free caches after 15 minutes without use; clean finished relay files daily.
  timers.push(setInterval(() => engine.sweep(), 60000))
  timers.push(setInterval(cleanup, 24 * 3600000))
  const first = setTimeout(cleanup, 30000)
  for (const t of [...timers, first]) (t as any).unref?.()
}
export function deactivate() { stopUpdates?.(); stopUpdates = undefined; stopAutoSync?.(); stopAutoSync = undefined; stopReviewCounter?.(); stopReviewCounter = undefined; stopTasks?.(); stopTasks = undefined; for (const t of timers.splice(0)) clearInterval(t) }

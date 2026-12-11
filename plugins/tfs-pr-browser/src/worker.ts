import type { OrcaWorkerApi } from 'orca/worker'
import { writeClipboard, writeSettingsExport } from './clipboard'
import { registerBotDispatch } from './bot-dispatch'
import { DEFAULT_SOUL } from './soul'
import { get } from './client'
import { BASE_SETTING, getBase, setBase, parseBase, GUID, lower, setAliasLookup } from './core'
import { LayoutStore, LAYOUT_KEY, scopeOf } from './layout'
import { collate } from './view'
import { cacheModeOf } from './cache'
import { createReviewCounter } from './review-count'
import { Associations } from './associations'
import { SyncEngine, ACTIVITY_MAX } from './sync'
import { cleanupRelay } from './dispatch'
import { KEYS, PARTS, buildExport, parseExport, mergeScopes, mergeLinks, type Part } from './transfer'

export const VERSION = '0.5.9'
export const PREFS = 'prefs'
/** v0.2.0 kept query summaries in storage; v0.3.0 keeps no PR data on disk. */
const LEGACY_KEYS = ['lastQuerySummary', 'lastPeopleSummary', 'lastHistorySummary']
const timers: ReturnType<typeof setInterval>[] = []
let stopReviewCounter: (() => void) | undefined

export default function activate(orca: OrcaWorkerApi): void {
  let baseError = ''
  // v0.5.3 project aliases and custom group order, per collection; the worker is their only writer.
  const layout = new LayoutStore(orca.storage as any, scope => { if (scope === scopeOf(getBase())) { try { orca.panels.post('layout.changed', layout.dto(getBase()) as any) } catch {} } })
  void layout.load()
  setAliasLookup(id => layout.ready ? layout.view(getBase()).alias(id) : '')
  const engine = new SyncEngine({ get, post: (event, payload, panel) => { try { orca.panels.post(event, payload, panel ? { panel } : undefined) } catch {} }, baseError: () => baseError, log: m => orca.log(m),
    layout: () => layout.ready && getBase() ? layout.view(getBase()) : undefined,
    listed: (projects, repos) => { const base = getBase(); if (base) void layout.appendKnown(base, projects ? projects.map(p => p.id) : null, repos ? repos.map(r => ({ projectId: r.projectId, id: r.id })) : null) } })
  const associations = new Associations(orca, force => engine.repoList('', force))
  const reviewCounter = createReviewCounter(engine, getBase, async status => { await orca.host.call('statusBar.update', { id: 'tfs-reader', ...status }) })
  stopReviewCounter = reviewCounter.stop
  const queryTokens = new Map<string, symbol>()
  // The TFS collection URL is a plugin setting, so the source holds no company address.
  const loadBase = async () => {
    const before = getBase()
    try { setBase(await orca.settings.get(BASE_SETTING)); baseError = '' } catch (e) { setBase(''); baseError = (e as Error).message }
    if (before !== getBase()) { queryTokens.clear(); associations.invalidate(); engine.reset(); reviewCounter.reset() }
  }
  let ready = loadBase()
  orca.settings.onDidChange(({ key }) => { if (key === BASE_SETTING) { ready = loadBase(); void ready.then(reviewCounter.refresh) } })
  void ready.then(reviewCounter.refresh)
  timers.push(setInterval(() => { void ready.then(reviewCounter.refresh) }, 5 * 60000))
  timers.push(setInterval(() => { void reviewCounter.rotate() }, 4000))
  const loadPrefs = async () => { try { const p: any = await orca.storage.get(PREFS); engine.setMode(cacheModeOf(p?.cacheMode)) } catch {} }
  void loadPrefs()
  orca.storage.onDidChange(({ key }) => { if (key === PREFS) void loadPrefs(); else if (key === LAYOUT_KEY && !layout.ready) void layout.load() })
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
  orca.panels.handle('connection.get', async () => { await ready; return { base: getBase(), configured: !!getBase(), error: baseError } })
  orca.panels.handle('connection.save', async (input: any) => { const base = parseBase(String(input?.base ?? '').slice(0, 300)); if (!base) throw new Error('請填入 TFS Collection 網址。'); if (/\/(?:_git|_apis|pullrequest)(?:\/|$)/i.test(new URL(base).pathname)) throw new Error('請填入 TFS Collection 網址，不是單一 PR、存放庫或 API 網址。'); await orca.settings.set(BASE_SETTING, base); ready = loadBase(); await ready; return { base: getBase(), configured: !!getBase() } })
  // ---- v0.5.4 settings export / import (moving between a folder install and a Git install, or another computer) ----
  // v0.5.7: `{ copy: false }` only builds the text (the panel saves it to a file through Orca's save dialog).
  orca.panels.handle('settings.export', async (input: any) => {
    await ready
    const get = async (key: string) => { try { return await orca.storage.get(key) } catch { return null } }
    const text = buildExport(VERSION, getBase(), { prefs: await get(KEYS.prefs), repoColors: await get(KEYS.repoColors), layout: await get(KEYS.layout), dispatchBot: await get(KEYS.bot), repositoryLinks: await get(KEYS.links), onboarding: await get(KEYS.onboarding) })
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
    return { ok: true, plugin: parsed.plugin, exportedAt: parsed.exportedAt, current: getBase(), parts: {
      connection: d.connection ? { url: d.connection, same: d.connection === getBase() } : null,
      prefs: d.prefs ? { favorites: Array.isArray(d.prefs.favorites) ? d.prefs.favorites.length : 0 } : null,
      repoColors: d.repoColors ? { repos: Object.values(d.repoColors).reduce((n: number, v: any) => n + (v && typeof v === 'object' ? Object.keys(v).length : 0), 0) } : null,
      layout: d.layout ? { collections: scopes.length, aliases: scopes.reduce((n, l) => n + Object.keys(l.aliases).length, 0), ordered: scopes.reduce((n, l) => n + (l.projects.length ? 1 : 0) + Object.keys(l.repos).length, 0) } : null,
      dispatchBot: d.dispatchBot ? {} : null,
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
    const step = async (part: Part, fn: () => Promise<unknown>) => { if (!want.has(part)) return; try { done[part] = await fn() ?? true } catch (e) { failed[part] = (e as Error).message || '未知錯誤' } }
    await step('connection', async () => { if (!d.connection || d.connection === getBase()) return false; await orca.settings.set(BASE_SETTING, d.connection); ready = loadBase(); await ready; return true })
    await step('layout', async () => d.layout ? layout.importScopes(d.layout, mergeScopes) : 0)
    await step('dispatchBot', async () => { if (!d.dispatchBot) return false; await orca.storage.set(KEYS.bot, d.dispatchBot); return true })
    await step('repositoryLinks', async () => { if (!d.repositoryLinks) return { imported: 0, skipped: 0 }; const r = await associations.importLinks(d.repositoryLinks, mergeLinks); engine.clearCaches(); return r })
    const panel: Record<string, unknown> = {}
    if (want.has('prefs') && d.prefs) panel.prefs = d.prefs
    if (want.has('repoColors') && d.repoColors) panel.repoColors = d.repoColors
    if (want.has('onboarding') && d.onboarding) panel.onboarding = true
    return { done, failed, panel, base: getBase() }
  })
  orca.panels.handle('meta.context', async () => { await ready; const ctx = await engine.context(); return { me: { name: ctx.me.name, known: !!ctx.me.id, warning: ctx.me.warning }, base: getBase() } })
  orca.panels.handle('people.list', async (input: any) => { await ready; const range = await associations.scope(String(input?.range || 'all')); return engine.peopleList(range.targets) })
  orca.panels.handle('pr.detail', async (input: any, ctx) => engine.detail(String(input?.key ?? ''), panelOf(ctx)))
  // Extra PR information, one part per request, only for the open detail (never for list rows, never polled).
  orca.panels.handle('pr.extra', async (input: any) => { await ready; return engine.extra(String(input?.key ?? ''), String(input?.part ?? ''), input?.force === true) })
  orca.panels.handle('pr.unpin', async (_input: any, ctx) => { engine.unpin(panelOf(ctx)); return { ok: true } })
  orca.panels.handle('clipboard.write', async (input: any) => writeClipboard(String(input?.text ?? '')))
  orca.panels.handle('clipboard.writeSoul', async () => writeClipboard(DEFAULT_SOUL))
  const dispatcher = registerBotDispatch(orca, { findRow: key => engine.findRow(key), fetchFresh: async row => (await engine.fetchOne(row, 3)).pr })
  let lastCleanup: any = null
  // Every relay directory (v5 and the older v4/v3 ones) is cleaned by the same 7-day rule once its requests are settled.
  // Files of a request are removed only when the review history already holds all of its data (checked per request,
  // also against pending and isolated events of other processes); the rest is kept for the next run.
  const cleanup = () => {
    try {
      dispatcher.migrateHistory()
      const total = { results: 0, done: 0, replies: 0, temp: 0, tracking: 0, reports: 0, kept: 0 }
      for (const dir of dispatcher.relayDirs()) { const r = cleanupRelay(dir, Date.now(), undefined, dispatcher.history.coverage(dir)); for (const k of Object.keys(total) as (keyof typeof total)[]) total[k] += r[k] }
      lastCleanup = { at: new Date().toISOString(), ...total }
    } catch (e) { lastCleanup = { at: new Date().toISOString(), error: (e as Error).message } }
  }
  orca.panels.handle('cache.clear', async () => { engine.clearCaches(); engine.metrics.reset(); return { cleared: true } })
  orca.panels.handle('diagnostics.get', async () => ({ version: VERSION, base: getBase(), baseError, hostApi: orca.api, ...engine.diagnostics(), relay: dispatcher.relayStatus(), relayCleanup: lastCleanup, reviewHistory: dispatcher.history.diagnostics() }))
  // Idle upkeep: free caches after 15 minutes without use; clean finished relay files daily.
  timers.push(setInterval(() => engine.sweep(), 60000))
  timers.push(setInterval(cleanup, 24 * 3600000))
  const first = setTimeout(cleanup, 30000)
  for (const t of [...timers, first]) (t as any).unref?.()
}
export function deactivate() { stopReviewCounter?.(); stopReviewCounter = undefined; for (const t of timers.splice(0)) clearInterval(t) }

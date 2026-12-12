import { GUID, lower } from './core'
import { scopeOf } from './layout'

/**
 * v0.7.1 Bot routing: which review Bot a PR is meant for, at three levels.
 *
 *   repository > project > global
 *
 * The global default is the existing single Bot choice (`dispatchBot`), unchanged on disk: a v0.7.0 (or older) Bot
 * choice therefore *is* the global default after an upgrade, with nothing to migrate or lose. Project and repository
 * choices are kept under their own key, `botRouting.v1`, per TFS collection, keyed only by IDs (Bot ID, Project ID,
 * Repository ID); names and aliases are never keys, so renaming a project, a repository or a Bot keeps the choice.
 * Removing a choice ("恢復繼承") deletes the entry; the level then inherits again.
 *
 * v0.8.0: dispatch follows this resolution (a one-off choice in the panel comes first). The resolved Bot must be one
 * of the associated Bots (bot-profiles.ts) that Orca lists unpaused; otherwise nothing is sent and no other level is
 * tried in its place (the person restores inheritance or picks another Bot).
 */
export const ROUTING_KEY = 'botRouting.v1'
export const ROUTING_LIMITS = { projects: 2000, repos: 5000, scopes: 20 }
export type Routing = { projects: Record<string, string>; repos: Record<string, { projectId: string; botId: string }> }
export type RouteSource = 'repo' | 'project' | 'global' | 'none'
export type Route = { botId: string; source: RouteSource; projectBotId: string; repoBotId: string }
export type RoutingDto = Routing & { scope: string; loaded: boolean; error: string; warning: string; counts: RoutingCounts; limits: typeof ROUTING_LIMITS }
export type RoutingCounts = { scopes: number; projects: number; repos: number }

export const emptyRouting = (): Routing => ({ projects: {}, repos: {} })
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const scopeKeyOk = (k: string) => !!k && k.length <= 400

/**
 * One collection's choices: lower-case GUIDs only; malformed entries are skipped for resolving. Nothing is truncated
 * here: a stored document over the limits is still read completely (see BotRoutingStore for how it is written).
 */
export function routingOf(raw: unknown): Routing {
  const out = emptyRouting(), o = isObj(raw) ? raw : {}
  if (isObj(o.projects)) for (const [k, v] of Object.entries(o.projects)) { const p = lower(k), b = lower(v); if (GUID.test(p) && GUID.test(b)) out.projects[p] = b }
  if (isObj(o.repos)) for (const [k, v] of Object.entries(o.repos)) {
    const r = lower(k), p = lower(isObj(v) ? v.projectId : ''), b = lower(isObj(v) ? v.botId : '')
    if (GUID.test(r) && GUID.test(p) && GUID.test(b)) out.repos[r] = { projectId: p, botId: b }
  }
  return out
}
export function routingStoreOf(raw: unknown): Record<string, Routing> {
  const scopes: Record<string, Routing> = {}, s = isObj(raw) && isObj(raw.scopes) ? raw.scopes : {}
  for (const [k, v] of Object.entries(s)) if (scopeKeyOk(k)) scopes[scopeOf(k)] = routingOf(v)
  return scopes
}
/** Collections and the largest per-collection counts of a set of choices. */
export function routingCounts(scopes: Record<string, Routing>): RoutingCounts {
  const all = Object.values(scopes)
  return { scopes: all.length, projects: Math.max(0, ...all.map(r => Object.keys(r.projects).length)), repos: Math.max(0, ...all.map(r => Object.keys(r.repos).length)) }
}
/** Why a set of choices is over the limits, or ''. */
export function overLimit(c: RoutingCounts): string {
  if (c.scopes > ROUTING_LIMITS.scopes) return 'Collection 數（' + c.scopes + '）超過上限 ' + ROUTING_LIMITS.scopes + ' 個'
  if (c.projects > ROUTING_LIMITS.projects) return '單一 Collection 的專案指定（' + c.projects + '）超過上限 ' + ROUTING_LIMITS.projects + ' 筆'
  if (c.repos > ROUTING_LIMITS.repos) return '單一 Collection 的存放庫指定（' + c.repos + '）超過上限 ' + ROUTING_LIMITS.repos + ' 筆'
  return ''
}

/**
 * The Bot a PR of this project and repository is meant for. `globalId`: the global default ('' when none). A repository
 * choice wins over its project's, which wins over the global default. A repository choice recorded under another
 * project (the repository moved) still applies: repository IDs are unique within a collection.
 */
export function resolveRoute(r: Routing, projectId: string, repoId: string, globalId: string): Route {
  const projectBotId = r.projects[lower(projectId)] || '', repoBotId = r.repos[lower(repoId)]?.botId || '', g = lower(globalId)
  if (repoBotId) return { botId: repoBotId, source: 'repo', projectBotId, repoBotId }
  if (projectBotId) return { botId: projectBotId, source: 'project', projectBotId, repoBotId }
  return { botId: GUID.test(g) ? g : '', source: GUID.test(g) ? 'global' : 'none', projectBotId, repoBotId }
}

type Storage = { get(key: string): Promise<any>; set(key: string, value: any): Promise<void> }
/**
 * The stored choices. Reading never truncates: a document over the limits (written by hand or by another tool) is read
 * completely and still resolves, and the settings page shows a warning. Writing changes only the one entry it is about
 * and keeps everything else of the stored document exactly as it was (other collections, malformed or unknown entries,
 * other fields), so nothing is lost silently. An entry that would add a collection, a project choice or a repository
 * choice beyond a limit is refused with the reason; changing or removing an existing choice is always allowed.
 */
export class BotRoutingStore {
  private scopes: Record<string, Routing> = {}
  private doc: Record<string, any> = {}
  private loaded = false
  private loading: Promise<void> | null = null
  private chain: Promise<unknown> = Promise.resolve()
  error = ''
  constructor(private storage: Storage, private onChange: (scope: string) => void = () => {}) {}
  get ready() { return this.loaded }
  load(force = false): Promise<void> {
    if (this.loaded && !force) return Promise.resolve()
    if (this.loading) return this.loading
    this.loading = (async () => {
      try { const raw = await this.storage.get(ROUTING_KEY); this.doc = isObj(raw) ? raw : {}; this.scopes = routingStoreOf(this.doc); this.loaded = true; this.error = '' }
      catch (e) { this.loaded = false; this.error = '無法讀取 Bot 關聯設定：' + ((e as Error).message || '未知錯誤') }
      finally { this.loading = null }
    })()
    return this.loading
  }
  get(scope: string): Routing { return this.scopes[scopeOf(scope)] ?? emptyRouting() }
  counts(): RoutingCounts { return routingCounts(this.scopes) }
  /** All collections' choices (valid entries only), for the settings export. */
  all(): Record<string, Routing> { return JSON.parse(JSON.stringify(this.scopes)) }
  dto(scope: string): RoutingDto {
    const r = this.get(scope), counts = this.counts(), over = overLimit(counts)
    return { projects: { ...r.projects }, repos: { ...r.repos }, scope: scopeOf(scope), loaded: this.loaded, error: this.error, counts, limits: ROUTING_LIMITS,
      warning: over ? '已儲存的 Bot 關聯：' + over + '。既有設定全部保留並照常生效，但無法再新增；可先恢復繼承部分項目。' : '' }
  }
  route(scope: string, projectId: string, repoId: string, globalId: string): Route { return resolveRoute(this.get(scope), projectId, repoId, globalId) }
  private serial<T>(run: () => Promise<T>): Promise<T> { const p = this.chain.then(run, run); this.chain = p.catch(() => {}); return p }
  /** The stored scope object whose key is this collection (any letter case), if any. */
  private rawKey(key: string) { const scopes = isObj(this.doc.scopes) ? this.doc.scopes : {}; return Object.keys(scopes).find(k => scopeKeyOk(k) && scopeOf(k) === key) }
  /**
   * Sets or clears (botId '' / null) one choice. Refused while the stored choices cannot be read, so they are never
   * replaced by an empty set. Writes are serialized.
   */
  set(scope: string, input: { level?: unknown; projectId?: unknown; repoId?: unknown; botId?: unknown }): Promise<RoutingDto> {
    const level = input?.level, projectId = lower(input?.projectId), repoId = lower(input?.repoId), botId = lower(input?.botId ?? '')
    const bad = (m: string) => Promise.reject(Object.assign(new Error(m), { code: 'invalid_params' }))
    if (level !== 'project' && level !== 'repo') return bad('無效的設定層級')
    if (!GUID.test(projectId)) return bad('無效的專案 ID')
    if (level === 'repo' && !GUID.test(repoId)) return bad('無效的存放庫 ID')
    if (botId && !GUID.test(botId)) return bad('Bot ID 格式不正確')
    return this.serial(async () => {
      await this.load(true)
      if (!this.loaded) throw new Error(this.error || 'Bot 關聯設定尚未讀取完成，未儲存。')
      const key = scopeOf(scope)
      if (!key) throw new Error('尚未設定 TFS Collection，無法儲存 Bot 關聯。')
      const cur = this.get(key), id = level === 'project' ? projectId : repoId
      const has = level === 'project' ? id in cur.projects : id in cur.repos
      const same = level === 'project' ? (cur.projects[id] || '') === botId : (botId ? cur.repos[id]?.botId === botId && cur.repos[id]?.projectId === projectId : !has)
      if (same) return this.dto(key)
      if (botId && !has) {
        const limit = (m: string) => Object.assign(new Error('Bot 關聯設定已達上限（' + m + '），未儲存。既有設定未變更。'), { code: 'limit' })
        if (!(key in this.scopes) && Object.keys(this.scopes).length >= ROUTING_LIMITS.scopes) throw limit('最多 ' + ROUTING_LIMITS.scopes + ' 個 Collection')
        if (level === 'project' && Object.keys(cur.projects).length >= ROUTING_LIMITS.projects) throw limit('每個 Collection 最多 ' + ROUTING_LIMITS.projects + ' 個專案指定')
        if (level === 'repo' && Object.keys(cur.repos).length >= ROUTING_LIMITS.repos) throw limit('每個 Collection 最多 ' + ROUTING_LIMITS.repos + ' 個存放庫指定')
      }
      // Only this entry changes; everything else of the stored document is written back as it was read.
      const doc = JSON.parse(JSON.stringify(this.doc)), scopes = isObj(doc.scopes) ? doc.scopes : {}, rk = this.rawKey(key) ?? key
      const sc = isObj(scopes[rk]) ? scopes[rk] : {}, field = level === 'project' ? 'projects' : 'repos', map = isObj(sc[field]) ? sc[field] : {}
      for (const k of Object.keys(map)) if (lower(k) === id) delete map[k]
      if (botId) map[id] = level === 'project' ? botId : { projectId, botId }
      sc[field] = map; scopes[rk] = sc; doc.scopes = scopes; doc.version = 1
      await this.storage.set(ROUTING_KEY, doc)
      this.doc = doc; this.scopes = routingStoreOf(doc)
      this.onChange(key)
      return this.dto(key)
    })
  }
  /** v0.8.0: every project / repository choice that names this Bot, per collection (valid entries only). */
  refs(botId: string): { scope: string; projects: string[]; repos: { repoId: string; projectId: string }[] }[] {
    const id = lower(botId), out: { scope: string; projects: string[]; repos: { repoId: string; projectId: string }[] }[] = []
    for (const [scope, r] of Object.entries(this.scopes)) {
      const projects = Object.entries(r.projects).filter(([, b]) => b === id).map(([p]) => p)
      const repos = Object.entries(r.repos).filter(([, v]) => v.botId === id).map(([repoId, v]) => ({ repoId, projectId: v.projectId }))
      if (projects.length || repos.length) out.push({ scope, projects, repos })
    }
    return out
  }
  /** Every Bot ID any collection names (for the v0.8.0 profile migration). */
  botIds(): string[] { return [...new Set(Object.values(this.scopes).flatMap(r => [...Object.values(r.projects), ...Object.values(r.repos).map(x => x.botId)]))] }
  /**
   * v0.8.0 unlinking a Bot: each choice naming `from` is cleared (`to` '' → the level inherits again) or moved to `to`,
   * in every collection, in one write. Malformed or unknown stored entries stay exactly as they were. Returns how many
   * choices changed. Refused while the stored choices cannot be read.
   */
  replaceBot(from: string, to: string): Promise<number> {
    const a = lower(from), b = lower(to)
    if (!GUID.test(a) || (b && !GUID.test(b))) return Promise.reject(Object.assign(new Error('Bot ID 格式不正確'), { code: 'invalid_params' }))
    return this.serial(async () => {
      await this.load(true)
      if (!this.loaded) throw new Error(this.error || 'Bot 關聯設定尚未讀取完成，未變更。')
      const doc = JSON.parse(JSON.stringify(this.doc)), scopes = isObj(doc.scopes) ? doc.scopes : {}
      let n = 0
      for (const sc of Object.values(scopes)) {
        if (!isObj(sc)) continue
        if (isObj(sc.projects)) for (const [k, v] of Object.entries(sc.projects)) if (lower(v) === a && GUID.test(lower(k))) { if (b) sc.projects[k] = b; else delete sc.projects[k]; n++ }
        if (isObj(sc.repos)) for (const [k, v] of Object.entries(sc.repos)) if (isObj(v) && lower(v.botId) === a && GUID.test(lower(k))) { if (b) (v as any).botId = b; else delete sc.repos[k]; n++ }
      }
      if (!n) return 0
      doc.scopes = scopes; doc.version = 1
      await this.storage.set(ROUTING_KEY, doc)
      this.doc = doc; this.scopes = routingStoreOf(doc)
      for (const k of Object.keys(this.scopes)) this.onChange(k)
      return n
    })
  }
  /**
   * Settings import: each imported collection replaces that collection's choices; other collections stay as stored.
   * Refused as a whole (nothing written) when it would go over a limit. Returns the number of collections written.
   */
  importScopes(incoming: Record<string, Routing>): Promise<number> {
    return this.serial(async () => {
      await this.load(true)
      if (!this.loaded) throw new Error(this.error || 'Bot 關聯設定尚未讀取完成，未匯入。')
      const clean = routingStoreOf({ scopes: incoming }), keys = Object.keys(clean)
      if (!keys.length) return 0
      const next = { ...this.scopes, ...clean }, over = overLimit(routingCounts(next))
      if (over && !overLimit(this.counts())) throw Object.assign(new Error('匯入後 Bot 關聯：' + over + '，未匯入。既有設定未變更。'), { code: 'limit' })
      if (over) throw Object.assign(new Error('目前已儲存的 Bot 關聯：' + overLimit(this.counts()) + '，先恢復繼承部分項目後再匯入。未匯入。'), { code: 'limit' })
      const doc = JSON.parse(JSON.stringify(this.doc)), scopes = isObj(doc.scopes) ? doc.scopes : {}
      for (const k of keys) { const rk = this.rawKey(k); if (rk && rk !== k) delete scopes[rk]; scopes[k] = clean[k] }
      doc.scopes = scopes; doc.version = 1
      await this.storage.set(ROUTING_KEY, doc)
      this.doc = doc; this.scopes = routingStoreOf(doc)
      for (const k of keys) this.onChange(k)
      return keys.length
    })
  }
}

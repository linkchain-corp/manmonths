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
 * Dispatch is not changed in this version: the relay sends to the global default Bot only. A PR whose resolved Bot is
 * another one is reported as not dispatchable (panel and worker both), so the plugin never shows one Bot and sends to
 * another. Multi-Bot dispatch comes later.
 */
export const ROUTING_KEY = 'botRouting.v1'
export const ROUTING_LIMITS = { projects: 2000, repos: 5000, scopes: 20 }
export type Routing = { projects: Record<string, string>; repos: Record<string, { projectId: string; botId: string }> }
export type RouteSource = 'repo' | 'project' | 'global' | 'none'
export type Route = { botId: string; source: RouteSource; projectBotId: string; repoBotId: string }
export type RoutingDto = Routing & { scope: string; loaded: boolean; error: string }

export const emptyRouting = (): Routing => ({ projects: {}, repos: {} })
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)

/** One collection's choices: lower-case GUIDs only; anything malformed is dropped, the rest kept as written. */
export function routingOf(raw: unknown): Routing {
  const out = emptyRouting(), o = isObj(raw) ? raw : {}
  if (isObj(o.projects)) for (const [k, v] of Object.entries(o.projects).slice(0, ROUTING_LIMITS.projects)) { const p = lower(k), b = lower(v); if (GUID.test(p) && GUID.test(b)) out.projects[p] = b }
  if (isObj(o.repos)) for (const [k, v] of Object.entries(o.repos).slice(0, ROUTING_LIMITS.repos)) {
    const r = lower(k), p = lower(isObj(v) ? v.projectId : ''), b = lower(isObj(v) ? v.botId : '')
    if (GUID.test(r) && GUID.test(p) && GUID.test(b)) out.repos[r] = { projectId: p, botId: b }
  }
  return out
}
export function routingStoreOf(raw: unknown): Record<string, Routing> {
  const scopes: Record<string, Routing> = {}, s = isObj(raw) && isObj(raw.scopes) ? raw.scopes : {}
  for (const [k, v] of Object.entries(s).slice(0, ROUTING_LIMITS.scopes)) if (k && k.length <= 400) scopes[k] = routingOf(v)
  return scopes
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
export class BotRoutingStore {
  private scopes: Record<string, Routing> = {}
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
      try { this.scopes = routingStoreOf(await this.storage.get(ROUTING_KEY)); this.loaded = true; this.error = '' }
      catch (e) { this.loaded = false; this.error = '無法讀取 Bot 關聯設定：' + ((e as Error).message || '未知錯誤') }
      finally { this.loading = null }
    })()
    return this.loading
  }
  get(scope: string): Routing { return this.scopes[scopeOf(scope)] ?? emptyRouting() }
  dto(scope: string): RoutingDto { const r = this.get(scope); return { projects: { ...r.projects }, repos: { ...r.repos }, scope: scopeOf(scope), loaded: this.loaded, error: this.error } }
  route(scope: string, projectId: string, repoId: string, globalId: string): Route { return resolveRoute(this.get(scope), projectId, repoId, globalId) }
  /**
   * Sets or clears (botId '' / null) one choice. Refused while the stored choices cannot be read, so they are never
   * replaced by an empty set. Writes are serialized; each one writes the whole document.
   */
  set(scope: string, input: { level?: unknown; projectId?: unknown; repoId?: unknown; botId?: unknown }): Promise<RoutingDto> {
    const level = input?.level, projectId = lower(input?.projectId), repoId = lower(input?.repoId), botId = lower(input?.botId ?? '')
    const bad = (m: string) => Promise.reject(Object.assign(new Error(m), { code: 'invalid_params' }))
    if (level !== 'project' && level !== 'repo') return bad('無效的設定層級')
    if (!GUID.test(projectId)) return bad('無效的專案 ID')
    if (level === 'repo' && !GUID.test(repoId)) return bad('無效的存放庫 ID')
    if (botId && !GUID.test(botId)) return bad('Bot ID 格式不正確')
    const run = async () => {
      await this.load()
      if (!this.loaded) throw new Error(this.error || 'Bot 關聯設定尚未讀取完成，未儲存。')
      const key = scopeOf(scope)
      if (!key) throw new Error('尚未設定 TFS Collection，無法儲存 Bot 關聯。')
      const cur = this.get(key), next: Routing = { projects: { ...cur.projects }, repos: { ...cur.repos } }
      if (level === 'project') { if (botId) next.projects[projectId] = botId; else delete next.projects[projectId] }
      else { if (botId) next.repos[repoId] = { projectId, botId }; else delete next.repos[repoId] }
      if (JSON.stringify(next) === JSON.stringify(cur)) return this.dto(key)
      if (Object.keys(next.projects).length > ROUTING_LIMITS.projects || Object.keys(next.repos).length > ROUTING_LIMITS.repos) throw new Error('Bot 關聯設定已達上限，未儲存。')
      const scopes = { ...this.scopes, [key]: next }
      await this.storage.set(ROUTING_KEY, { version: 1, scopes })
      this.scopes = scopes
      this.onChange(key)
      return this.dto(key)
    }
    const p = this.chain.then(run, run)
    this.chain = p.catch(() => {})
    return p
  }
}

import { GUID, lower } from './core'

/**
 * v0.5.3 project aliases and the custom order of projects and repositories, per TFS collection.
 *
 * Kept by the worker (the one writer) under one storage key, `layout.v1`: `{ version, scopes: { <collection>: Layout } }`.
 * Ids are lower-case GUIDs (project id, repository id); names and aliases are never keys. Orders are arrays kept exactly
 * as written (never sorted or deduplicated into another order). An empty `projects` list means "no custom project
 * order yet"; a project without an entry in `repos` keeps the default repository order.
 *
 * Nothing here is removed because it is not shown or not returned by TFS for a while: a project or repository that
 * left the list keeps its alias and its place, so it comes back where it was.
 */
export const LAYOUT_KEY = 'layout.v1'
export const ALIAS_MAX = 60
/** Upper bounds of what is kept (far above any real collection; a larger input is cut, never reordered). */
export const LAYOUT_LIMITS = { projects: 2000, repos: 2000, aliases: 2000, scopes: 20 }
export type Layout = { aliases: Record<string, string>; projects: string[]; repos: Record<string, string[]> }
export type LayoutDto = Layout & { scope: string; custom: boolean; loaded: boolean; error: string }

export const emptyLayout = (): Layout => ({ aliases: {}, projects: [], repos: {} })
/** A display alias: one line, trimmed, without control characters, at most ALIAS_MAX characters. Empty: none. */
export function aliasOf(value: unknown): string {
  return [...String(value ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, ALIAS_MAX).join('').trim()
}
/** Ids in the given order: lower-case GUIDs only, first occurrence kept. Never sorts. */
export function orderOf(list: unknown, max = LAYOUT_LIMITS.projects): string[] {
  const out: string[] = [], seen = new Set<string>()
  for (const v of Array.isArray(list) ? list : []) {
    const id = lower(v)
    if (!GUID.test(id) || seen.has(id)) continue
    seen.add(id); out.push(id)
    if (out.length >= max) break
  }
  return out
}
export function layoutOf(raw: any): Layout {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const aliases: Record<string, string> = {}
  if (o.aliases && typeof o.aliases === 'object' && !Array.isArray(o.aliases))
    for (const [k, v] of Object.entries(o.aliases).slice(0, LAYOUT_LIMITS.aliases)) { const id = lower(k), a = aliasOf(v); if (GUID.test(id) && a) aliases[id] = a }
  const repos: Record<string, string[]> = {}
  if (o.repos && typeof o.repos === 'object' && !Array.isArray(o.repos))
    for (const [k, v] of Object.entries(o.repos).slice(0, LAYOUT_LIMITS.projects)) { const id = lower(k), list = orderOf(v, LAYOUT_LIMITS.repos); if (GUID.test(id) && list.length) repos[id] = list }
  return { aliases, projects: orderOf(o.projects), repos }
}
/** The stored document; malformed scopes are dropped, everything else kept as written. */
export function layoutStoreOf(raw: any): Record<string, Layout> {
  const scopes: Record<string, Layout> = {}
  const s = raw && typeof raw === 'object' && raw.scopes && typeof raw.scopes === 'object' && !Array.isArray(raw.scopes) ? raw.scopes : {}
  for (const [k, v] of Object.entries(s).slice(0, LAYOUT_LIMITS.scopes)) if (k && k.length <= 400) scopes[k] = layoutOf(v)
  return scopes
}
/** The collection a layout belongs to (the normalised collection URL, case-insensitive). */
export const scopeOf = (collection: string) => lower(collection).replace(/\/+$/, '')

/**
 * Applies a reorder of the visible items to the complete order. `full`: the complete stored order; `visible`: the items
 * shown, in their new order. Items of `visible` that `full` does not hold yet are added at its end first. Then the
 * positions the visible items occupy in `full` are refilled with them in their new order; every other item keeps its
 * position. Example: full C,D,B,A, visible (C,A) reordered to A,C → A,D,B,C.
 */
export function reorderVisible(full: string[], visible: string[]): string[] {
  const next = [...full], want = orderOf(visible, LAYOUT_LIMITS.repos + LAYOUT_LIMITS.projects)
  for (const id of want) if (!next.includes(id)) next.push(id)
  const slots: number[] = []
  const set = new Set(want)
  next.forEach((id, i) => { if (set.has(id)) slots.push(i) })
  slots.forEach((slot, i) => { next[slot] = want[i] })
  return next
}
/** New ids go to the end, in the order given; nothing is removed or moved. */
export function appendMissing(full: string[], ids: string[]): string[] {
  const have = new Set(full), add = orderOf(ids).filter(id => !have.has(id))
  return add.length ? [...full, ...add] : full
}
/** Sorts items by a custom order (listed ids first, in that order); the rest after, by `fallback`. */
export function byOrder<T>(items: T[], idOf: (x: T) => string, order: string[], fallback: (a: T, b: T) => number): T[] {
  const rank = new Map(order.map((id, i) => [id, i]))
  return [...items].sort((a, b) => {
    const ra = rank.get(idOf(a)), rb = rank.get(idOf(b))
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return fallback(a, b)
  })
}

/** Read access buildPage and the text search need. */
export type LayoutView = { alias(projectId: string): string; projectRank(projectId: string): number | undefined; repoRank(projectId: string, repoId: string): number | undefined; customProjects: boolean; customRepos(projectId: string): boolean }
export function layoutView(l: Layout): LayoutView {
  const pr = new Map(l.projects.map((id, i) => [id, i])), rr = new Map<string, Map<string, number>>()
  for (const [p, list] of Object.entries(l.repos)) rr.set(p, new Map(list.map((id, i) => [id, i])))
  return { alias: id => l.aliases[id] || '', projectRank: id => pr.get(id), repoRank: (p, r) => rr.get(p)?.get(r), customProjects: l.projects.length > 0, customRepos: p => rr.has(p) }
}

type Storage = { get(key: string): Promise<any>; set(key: string, value: any): Promise<void> }
/**
 * The worker's copy of `layout.v1`. Loaded once (retried while storage fails, and never written before a successful
 * load, so a read failure cannot wipe what is stored). Writes are serialised and keep every other collection's scope.
 */
export class LayoutStore {
  private scopes: Record<string, Layout> = {}
  private loaded = false
  private loading: Promise<void> | null = null
  private chain: Promise<unknown> = Promise.resolve()
  private views = new Map<string, LayoutView>()
  error = ''
  constructor(private storage: Storage, private onChange: (scope: string) => void = () => {}) {}
  get ready() { return this.loaded }
  load(force = false): Promise<void> {
    if (this.loaded && !force) return Promise.resolve()
    if (this.loading) return this.loading
    this.loading = (async () => {
      try { this.scopes = layoutStoreOf(await this.storage.get(LAYOUT_KEY)); this.loaded = true; this.error = ''; this.views.clear() }
      catch (e) { this.error = '無法讀取專案別名與排序設定：' + ((e as Error).message || '未知錯誤') }
      finally { this.loading = null }
    })()
    return this.loading
  }
  /** The layout of a collection (an empty one when none is stored). Never creates a scope by reading. */
  get(scope: string): Layout { return this.scopes[scopeOf(scope)] ?? emptyLayout() }
  view(scope: string): LayoutView {
    const key = scopeOf(scope)
    let v = this.views.get(key)
    if (!v) { v = layoutView(this.get(key)); this.views.set(key, v) }
    return v
  }
  dto(scope: string): LayoutDto { const l = this.get(scope); return { ...l, scope: scopeOf(scope), custom: l.projects.length > 0 || Object.keys(l.repos).length > 0, loaded: this.loaded, error: this.error } }
  /**
   * Changes one collection's layout. `change` gets a copy and returns whether anything changed. Refused (throws) while
   * the stored layout cannot be read, so nothing stored is ever replaced by an empty layout.
   */
  update(scope: string, change: (l: Layout) => boolean): Promise<LayoutDto> {
    const run = async () => {
      await this.load()
      if (!this.loaded) throw new Error(this.error || '專案別名與排序設定尚未讀取完成，未儲存。')
      const key = scopeOf(scope)
      if (!key) throw new Error('尚未設定 TFS Collection，無法儲存專案設定。')
      const current = this.get(key), copy: Layout = { aliases: { ...current.aliases }, projects: [...current.projects], repos: Object.fromEntries(Object.entries(current.repos).map(([k, v]) => [k, [...v]])) }
      if (!change(copy)) return this.dto(key)
      const next = layoutOf(copy)
      const scopes = { ...this.scopes, [key]: next }
      await this.storage.set(LAYOUT_KEY, { version: 1, scopes } as any)
      this.scopes = scopes; this.views.delete(key)
      this.onChange(key)
      return this.dto(key)
    }
    const p = this.chain.then(run, run)
    this.chain = p.catch(() => {})
    return p
  }
  setAlias(scope: string, projectId: string, alias: unknown) {
    const id = lower(projectId), a = aliasOf(alias)
    if (!GUID.test(id)) throw Object.assign(new Error('無效的專案 ID'), { code: 'invalid_params' })
    return this.update(scope, l => { if ((l.aliases[id] || '') === a) return false; if (a) l.aliases[id] = a; else delete l.aliases[id]; return true })
  }
  /**
   * A drag or a move button. `visible`: the ids shown, in their new order. `known`: the complete list in its current
   * default order, used only when no custom order exists yet (it becomes the starting custom order).
   */
  move(scope: string, kind: 'project' | 'repo', projectId: string, visible: string[], known: string[]) {
    const pid = lower(projectId)
    if (kind === 'repo' && !GUID.test(pid)) throw Object.assign(new Error('無效的專案 ID'), { code: 'invalid_params' })
    const want = orderOf(visible, LAYOUT_LIMITS.repos)
    return this.update(scope, l => {
      const full = kind === 'project' ? l.projects : l.repos[pid] ?? []
      const base = full.length ? full : orderOf(known, LAYOUT_LIMITS.repos)
      const next = reorderVisible(base, want)
      if (full.length && next.length === full.length && next.every((id, i) => id === full[i])) return false
      if (kind === 'project') l.projects = next; else l.repos[pid] = next
      return true
    })
  }
  /** Ids TFS listed that a custom order does not hold yet go to its end; without a custom order nothing is stored. */
  appendKnown(scope: string, projects: string[] | null, repos: { projectId: string; id: string }[] | null) {
    if (!this.loaded) return Promise.resolve(null)
    const l = this.get(scope)
    const addP = projects && l.projects.length ? orderOf(projects).filter(id => !l.projects.includes(id)) : []
    const addR = new Map<string, string[]>()
    for (const r of repos || []) { const own = l.repos[r.projectId]; if (own && !own.includes(r.id)) { const list = addR.get(r.projectId) || []; list.push(r.id); addR.set(r.projectId, list) } }
    if (!addP.length && !addR.size) return Promise.resolve(null)
    return this.update(scope, x => {
      let changed = false
      if (addP.length && x.projects.length) { const n = appendMissing(x.projects, addP); changed = n !== x.projects; x.projects = n }
      for (const [p, ids] of addR) if (x.repos[p]) { const n = appendMissing(x.repos[p], ids); if (n !== x.repos[p]) { x.repos[p] = n; changed = true } }
      return changed
    }).catch(() => null)
  }
  /**
   * v0.5.4 settings import: each imported collection replaces that collection's layout; other collections stay.
   * Refused while the stored layout cannot be read. Returns the number of collections written.
   */
  importScopes(incoming: Record<string, Layout>, merge: (cur: Record<string, Layout>, inc: Record<string, Layout>, max: number) => Record<string, Layout>): Promise<number> {
    const run = async () => {
      await this.load()
      if (!this.loaded) throw new Error(this.error || '專案別名與排序設定尚未讀取完成，未匯入。')
      const clean = layoutStoreOf({ scopes: incoming })
      const keys = Object.keys(clean)
      if (!keys.length) return 0
      const scopes = merge(this.scopes, Object.fromEntries(keys.map(k => [scopeOf(k), clean[k]])), LAYOUT_LIMITS.scopes)
      await this.storage.set(LAYOUT_KEY, { version: 1, scopes } as any)
      this.scopes = scopes; this.views.clear()
      for (const k of keys) this.onChange(scopeOf(k))
      return keys.filter(k => scopeOf(k) in scopes).length
    }
    const p = this.chain.then(run, run)
    this.chain = p.catch(() => {})
    return p
  }
  /** Back to the default order of projects and repositories; aliases stay. */
  resetOrder(scope: string) { return this.update(scope, l => { if (!l.projects.length && !Object.keys(l.repos).length) return false; l.projects = []; l.repos = {}; return true }) }
}

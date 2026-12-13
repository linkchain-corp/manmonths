import { GUID, lower, parseBase } from './core'
import { layoutStoreOf, LAYOUT_KEY, type Layout } from './layout'
import { ROUTING_KEY, routingOf, overLimit, routingCounts, type Routing } from './bot-routing'
import { PROFILES_KEY, PROFILE_LIMIT, profilesOf, type BotProfile } from './bot-profiles'

/**
 * v0.5.4 settings export / import (JSON text the user copies and pastes).
 *
 * Orca keeps a plugin's storage and settings per install identity (`<publisher>.<id>`), so a folder install
 * (`local.tfs-pr-browser`) and a Git install (`<owner>.tfs-pr-browser`) do not share them. This moves the user's own
 * choices across; it never carries PR data, the dispatch ledgers (send records) or anything secret.
 *
 * Validation happens completely before anything is written: a text that is not a valid export changes nothing.
 */
export const EXPORT_FORMAT = 'orca-tfs-pr-settings'
export const EXPORT_VERSION = 1
export const IMPORT_MAX_CHARS = 1_000_000
export const KEYS = { prefs: 'prefs', repoColors: 'repoColors.v3', layout: LAYOUT_KEY, bot: 'dispatchBot', links: 'repositoryLinks.v1', onboarding: 'onboarding.v1.dismissed', routing: ROUTING_KEY, profiles: PROFILES_KEY } as const
export const PARTS = ['connection', 'prefs', 'repoColors', 'layout', 'dispatchBot', 'botProfiles', 'botRouting', 'repositoryLinks', 'onboarding'] as const
export type Part = typeof PARTS[number]
export type Link = { projectId: string; hostId: string | null; collection: string; tfsProjectId: string; repoId: string; source: 'manual' | 'auto' | 'none' }
export type ImportData = {
  connection?: string
  prefs?: Record<string, unknown>
  repoColors?: Record<string, unknown>
  layout?: Record<string, Layout>
  dispatchBot?: string
  /** v0.7.1: project / repository default Bots per collection (IDs only), and how many malformed entries were left out. */
  botRouting?: { scopes: Record<string, Routing>; skipped: number }
  /** v0.8.0: associated Bots with their review type and dispatch settings (IDs only; matched by ID on import, never by name). */
  botProfiles?: Record<string, BotProfile>
  repositoryLinks?: Link[]
  onboarding?: boolean
}
export type Parsed = { ok: true; data: ImportData; plugin: string; exportedAt: string } | { ok: false; error: string }

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Orca project links in the stored shape only (the same filter the associations use when reading them). */
export function linksOf(raw: unknown): Link[] {
  if (!Array.isArray(raw)) return []
  const out: Link[] = []
  for (const l of raw.slice(0, 300)) {
    if (!isObj(l) || typeof l.projectId !== 'string' || !l.projectId || l.projectId.length > 200 || !['manual', 'auto', 'none'].includes(l.source)) continue
    if (typeof l.collection !== 'string' || !l.collection || l.collection.length > 400) continue
    if (l.hostId !== null && typeof l.hostId !== 'string') continue
    if (l.source !== 'none' && !(GUID.test(String(l.repoId)) && GUID.test(String(l.tfsProjectId)))) continue
    out.push({ projectId: l.projectId, hostId: l.hostId ?? null, collection: l.collection, tfsProjectId: l.source === 'none' ? '' : lower(l.tfsProjectId), repoId: l.source === 'none' ? '' : lower(l.repoId), source: l.source })
  }
  return out
}

/**
 * v0.7.1 Bot routing in an export: collection URL (as the store keys it) → { projects: {projectId: botId},
 * repos: {repoId: {projectId, botId}} }. `strict` (import): the shape must be right and the counts within the limits,
 * or the whole text is refused; malformed single entries are left out and counted.
 */
export function routingPartOf(raw: unknown, strict: boolean): { scopes: Record<string, Routing>; skipped: number } | string {
  if (!isObj(raw) || !isObj(raw.scopes)) return 'Bot 關聯設定格式不正確。'
  const scopes: Record<string, Routing> = {}
  let skipped = 0
  for (const [k, v] of Object.entries(raw.scopes)) {
    const key = lower(k).replace(/\/+$/, '')
    if (!key || key.length > 400 || !/^https?:\/\//.test(key)) { if (strict) return 'Bot 關聯設定的 Collection 網址不正確。'; continue }
    if (!isObj(v) || (v.projects !== undefined && !isObj(v.projects)) || (v.repos !== undefined && !isObj(v.repos))) { if (strict) return 'Bot 關聯設定格式不正確（' + key + '）。'; continue }
    const r = routingOf(v)
    skipped += Object.keys(v.projects ?? {}).length - Object.keys(r.projects).length + Object.keys(v.repos ?? {}).length - Object.keys(r.repos).length
    if (Object.keys(r.projects).length || Object.keys(r.repos).length) scopes[key] = r
  }
  const over = overLimit(routingCounts(scopes))
  if (over && strict) return 'Bot 關聯設定：' + over + '，無法匯入。'
  return { scopes, skipped }
}

/** The export document. `values`: the stored values by part (null/absent parts are left out). */
export function buildExport(version: string, base: string, values: { prefs?: unknown; repoColors?: unknown; layout?: unknown; dispatchBot?: unknown; botProfiles?: unknown; botRouting?: unknown; repositoryLinks?: unknown; onboarding?: unknown }, now = new Date()): string {
  const doc: Record<string, unknown> = { format: EXPORT_FORMAT, version: EXPORT_VERSION, plugin: version, exportedAt: now.toISOString() }
  if (base) doc.connection = { tfsCollectionUrl: base }
  if (isObj(values.prefs)) doc.prefs = values.prefs
  if (isObj(values.repoColors) && Object.keys(values.repoColors).length) doc.repoColors = values.repoColors
  const scopes = layoutStoreOf(values.layout)
  if (Object.keys(scopes).length) doc.layout = { version: 1, scopes }
  if (typeof values.dispatchBot === 'string' && UUID.test(values.dispatchBot)) doc.dispatchBot = values.dispatchBot
  const routing = isObj(values.botRouting) ? routingPartOf(values.botRouting, false) : null
  if (routing && typeof routing === 'object' && Object.keys(routing.scopes).length) doc.botRouting = { version: 1, scopes: routing.scopes }
  // Only what the person set (review type, dispatch mode, Model / Effort, the name when linked); never a Skill state.
  const profiles = profilesOf(values.botProfiles)
  if (profiles && Object.keys(profiles.bots).length) doc.botProfiles = { version: 1, bots: Object.fromEntries(Object.values(profiles.bots).map(p => [p.botId, { name: p.name, reviewType: p.reviewType, ...(p.reviewType === 'custom' ? { customType: p.customType } : {}), mode: p.mode, model: p.model, effort: p.effort }])) }
  const links = linksOf(values.repositoryLinks)
  if (links.length) doc.repositoryLinks = links
  if (values.onboarding === true) doc.onboardingDismissed = true
  return JSON.stringify(doc, null, 1)
}

/** Reads a pasted export. Never throws; the error text is shown as is. */
export function parseExport(text: unknown): Parsed {
  const raw = String(text ?? '').trim()
  if (!raw) return { ok: false, error: '請貼上匯出的設定內容。' }
  if (raw.length > IMPORT_MAX_CHARS) return { ok: false, error: '內容過大（超過 1,000,000 字元），不是本外掛匯出的設定。' }
  let doc: any
  try { doc = JSON.parse(raw) } catch { return { ok: false, error: '不是有效的 JSON，請確認完整貼上匯出內容（從 { 到 }）。' } }
  if (!isObj(doc) || doc.format !== EXPORT_FORMAT) return { ok: false, error: '這不是「TFS PR 清單」匯出的設定。' }
  if (doc.version !== EXPORT_VERSION) return { ok: false, error: '設定格式版本 ' + String(doc.version) + ' 不支援，請更新外掛後再匯入。' }
  const data: ImportData = {}
  if (doc.connection !== undefined) {
    if (!isObj(doc.connection)) return { ok: false, error: 'TFS 連線設定格式不正確。' }
    try { const base = parseBase(String(doc.connection.tfsCollectionUrl ?? '').slice(0, 300)); if (base) data.connection = base } catch (e) { return { ok: false, error: 'TFS Collection 網址不正確：' + (e as Error).message } }
  }
  if (doc.prefs !== undefined) { if (!isObj(doc.prefs)) return { ok: false, error: '檢視偏好格式不正確。' }; data.prefs = doc.prefs }
  if (doc.repoColors !== undefined) { if (!isObj(doc.repoColors)) return { ok: false, error: '存放庫配色格式不正確。' }; data.repoColors = doc.repoColors }
  if (doc.layout !== undefined) {
    if (!isObj(doc.layout) || !isObj(doc.layout.scopes)) return { ok: false, error: '專案別名與排序格式不正確。' }
    const scopes = layoutStoreOf(doc.layout)
    if (Object.keys(scopes).length) data.layout = scopes
  }
  if (doc.dispatchBot !== undefined) { if (typeof doc.dispatchBot !== 'string' || !UUID.test(doc.dispatchBot)) return { ok: false, error: '審核 Bot 格式不正確。' }; data.dispatchBot = doc.dispatchBot.toLowerCase() }
  // Absent in exports before v0.7.1: then nothing about Bot routing is imported or changed.
  if (doc.botRouting !== undefined) {
    if (!isObj(doc.botRouting) || (doc.botRouting.version !== undefined && doc.botRouting.version !== 1)) return { ok: false, error: 'Bot 關聯設定格式不正確。' }
    const r = routingPartOf(doc.botRouting, true)
    if (typeof r === 'string') return { ok: false, error: r }
    if (Object.keys(r.scopes).length) data.botRouting = r
  }
  // Absent in exports before v0.8.0: associated Bots are then left as they are.
  if (doc.botProfiles !== undefined) {
    if (!isObj(doc.botProfiles) || (doc.botProfiles.version !== undefined && doc.botProfiles.version !== 1) || !isObj(doc.botProfiles.bots)) return { ok: false, error: '已關聯 Bot 的設定格式不正確。' }
    if (Object.keys(doc.botProfiles.bots).length > PROFILE_LIMIT) return { ok: false, error: '已關聯 Bot 超過 ' + PROFILE_LIMIT + ' 個，無法匯入。' }
    const p = profilesOf({ bots: Object.fromEntries(Object.entries(doc.botProfiles.bots).map(([k, v]: [string, any]) => [k, { ...(isObj(v) ? v : {}), origin: 'import' }])) })
    if (p && Object.keys(p.bots).length) data.botProfiles = p.bots
  }
  if (doc.repositoryLinks !== undefined) {
    if (!Array.isArray(doc.repositoryLinks)) return { ok: false, error: 'Orca 專案關聯格式不正確。' }
    const links = linksOf(doc.repositoryLinks)
    if (links.length) data.repositoryLinks = links
  }
  if (doc.onboardingDismissed === true) data.onboarding = true
  if (!Object.keys(data).length) return { ok: false, error: '匯出內容沒有可匯入的設定。' }
  return { ok: true, data, plugin: typeof doc.plugin === 'string' ? doc.plugin.slice(0, 40) : '', exportedAt: typeof doc.exportedAt === 'string' ? doc.exportedAt.slice(0, 40) : '' }
}

/** Imported scopes replace the same collection's layout; other collections stay. At most `max` scopes are kept. */
export function mergeScopes(current: Record<string, Layout>, incoming: Record<string, Layout>, max: number): Record<string, Layout> {
  const out = { ...current }
  for (const [k, v] of Object.entries(incoming)) { if (!(k in out) && Object.keys(out).length >= max) continue; out[k] = v }
  return out
}
/** Imported links replace the link of the same Orca project, host and collection; the others stay. */
export function mergeLinks(current: Link[], incoming: Link[]): Link[] {
  const same = (a: Link, b: Link) => a.projectId === b.projectId && a.hostId === b.hostId && a.collection === b.collection
  return [...current.filter(c => !incoming.some(i => same(c, i))), ...incoming].slice(-300)
}

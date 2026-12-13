import { GUID, lower } from './core'

/**
 * v0.8.0 associated Bots: the Orca Bots the person linked to this plugin, each with its own review type and dispatch
 * settings. Stored in the data center (`botProfiles.v1`, settings/bots.json) next to the global default (`dispatchBot`)
 * and the project / repository defaults (`botRouting.v1`), keyed by Bot ID only: a renamed Bot keeps its settings, two
 * Bots with the same name stay apart. The plugin never creates, changes or deletes an Orca Bot, chat, Soul or Skill here;
 * unlinking only removes the plugin's own entry.
 *
 * - The Agent is the Bot's own (as Orca lists it): the Soul and Skills of a Bot belong to its agent, so it is shown, never
 *   overridden. Model / Effort are optional (empty = Orca's default, never "the Bot's own model").
 * - The review type names the scope a Bot covers and classifies its history; the review itself follows the Bot's Soul.
 * - `rev` of each profile is what the panel echoes when it sends or saves (a stale panel is refused, never guessed).
 */
export const PROFILES_KEY = 'botProfiles.v1'
export const PROFILE_LIMIT = 50
export const REVIEW_TYPES = {
  comprehensive: '綜合 PR 審核', security: '資安審核', logic: '程式邏輯審核', performance: '效能審核',
  architecture: '架構與維護性審核', testing: '測試品質審核', custom: '自訂類型',
} as const
export type ReviewType = keyof typeof REVIEW_TYPES
/** A short tag for narrow places (list badges, menus). */
export const REVIEW_SHORT: Record<ReviewType, string> = { comprehensive: '綜合', security: '資安', logic: '邏輯', performance: '效能', architecture: '架構', testing: '測試', custom: '自訂' }
export type DispatchMode = 'direct' | 'home'
export type BotProfile = {
  botId: string; name: string; reviewType: ReviewType; customType: string
  mode: DispatchMode; model: string; effort: string; rev: number
  linkedAt: string; updatedAt: string; origin: 'migrated' | 'user' | 'import'
}
export type ProfilesDoc = { version: 1; bots: Record<string, BotProfile>; migratedAt?: string; origin?: string }

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
export const MODEL_RE = /^[A-Za-z0-9._:\/-]{1,100}$/
export const EFFORT_RE = /^[a-z]{1,20}$/i
const clip = (v: unknown, n: number) => typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, n) : ''
export const isReviewType = (v: unknown): v is ReviewType => typeof v === 'string' && Object.prototype.hasOwnProperty.call(REVIEW_TYPES, v)
/** The label of a profile's review type ('自訂' shows the person's own name for it). */
export const typeLabel = (p: { reviewType?: string; customType?: string } | null | undefined) => !p || !isReviewType(p.reviewType) ? '' : p.reviewType === 'custom' ? (clip(p.customType, 20) || REVIEW_TYPES.custom) : REVIEW_TYPES[p.reviewType]
const scopeName = (v: unknown) => typeof v === 'string' ? v.normalize('NFKC').replace(/[\x00-\x1f\x7f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase() : ''
/**
 * Whether a history record was reviewed in the same scope as a Bot's review type now (v0.8.0 re-review basis).
 * 'same' only when both types are known and equal, and for 自訂 when the custom names match as well; 'different' when
 * they are known to differ; 'unknown' when the record (a legacy one without a scope) or the setting cannot tell. A Bot
 * ID alone never makes two reviews the same scope: the person may have changed the Bot's review type since.
 */
export function scopeMatch(record: { scopeType?: unknown; scopeLabel?: unknown } | null | undefined, now: { reviewType?: unknown; reviewLabel?: unknown } | null | undefined): 'same' | 'different' | 'unknown' {
  if (!record || !now || !isReviewType(record.scopeType) || !isReviewType(now.reviewType)) return 'unknown'
  if (record.scopeType !== now.reviewType) return 'different'
  if (record.scopeType !== 'custom') return 'same'
  const a = scopeName(record.scopeLabel), b = scopeName(now.reviewLabel)
  return !a || !b ? 'unknown' : a === b ? 'same' : 'different'
}
export const typeShort = (p: { reviewType?: string; customType?: string } | null | undefined) => !p || !isReviewType(p.reviewType) ? '' : p.reviewType === 'custom' ? (clip(p.customType, 6) || REVIEW_SHORT.custom) : REVIEW_SHORT[p.reviewType]

/** One stored profile, normalised; null when it cannot belong to a Bot (bad ID). Unknown fields are dropped. */
export function profileOf(id: string, raw: unknown): BotProfile | null {
  const botId = lower(id)
  if (!GUID.test(botId) || !isObj(raw)) return null
  const model = typeof raw.model === 'string' && MODEL_RE.test(raw.model) ? raw.model : ''
  return {
    botId, name: clip(raw.name, 200), reviewType: isReviewType(raw.reviewType) ? raw.reviewType : 'comprehensive',
    customType: raw.reviewType === 'custom' ? clip(raw.customType, 20) : '',
    mode: raw.mode === 'home' ? 'home' : 'direct', model, effort: model && typeof raw.effort === 'string' && EFFORT_RE.test(raw.effort) ? raw.effort : '',
    rev: Number.isSafeInteger(raw.rev) && raw.rev > 0 ? raw.rev : 1,
    linkedAt: typeof raw.linkedAt === 'string' ? raw.linkedAt : '', updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    origin: raw.origin === 'migrated' || raw.origin === 'import' ? raw.origin : 'user',
  }
}
/** The stored document, or null when nothing is stored yet (a migration is then due). Malformed entries are skipped. */
export function profilesOf(raw: unknown): ProfilesDoc | null {
  if (raw === null || raw === undefined) return null
  const out: ProfilesDoc = { version: 1, bots: {} }
  if (!isObj(raw)) return out
  if (isObj(raw.bots)) for (const [k, v] of Object.entries(raw.bots)) { const p = profileOf(k, v); if (p) out.bots[p.botId] = p }
  if (typeof raw.migratedAt === 'string') out.migratedAt = raw.migratedAt
  if (typeof raw.origin === 'string') out.origin = raw.origin
  return out
}

/**
 * The first profiles of an install that has none yet (an upgrade from v0.7.x, or a new install). Nothing is lost and
 * nothing has to be set again:
 * - the global default Bot (the saved `dispatchBot`, or — only when nothing was saved — the one unpaused Bot named
 *   「PR 審核」 v0.7.x would have used) keeps the stored dispatch settings (mode, Model, Effort) and becomes explicit;
 * - every Bot a project or repository already names gets a profile too (v0.7.1–v0.7.3 kept those choices without
 *   sending to them), with the same dispatch mode and Orca's default Model (Models belong to an agent);
 * - the review type starts as 綜合 PR 審核 (never guessed from a name) and can be changed afterwards.
 */
export function migrateProfiles(o: { savedGlobal: unknown; namedFallback?: string; dispatch: { mode?: string; model?: string; effort?: string } | null; routed: string[]; names: Record<string, string>; now: string }): { doc: ProfilesDoc; global: string } {
  const saved = lower(typeof o.savedGlobal === 'string' ? o.savedGlobal : '')
  const global = GUID.test(saved) ? saved : !saved && o.namedFallback && GUID.test(lower(o.namedFallback)) ? lower(o.namedFallback) : ''
  const mode: DispatchMode = o.dispatch?.mode === 'home' ? 'home' : 'direct'
  const doc: ProfilesDoc = { version: 1, bots: {}, migratedAt: o.now, origin: global || o.routed.length ? 'v0.7' : 'new' }
  const add = (id: string, withModel: boolean) => {
    if (!GUID.test(id) || doc.bots[id] || Object.keys(doc.bots).length >= PROFILE_LIMIT) return
    const model = withModel && typeof o.dispatch?.model === 'string' && MODEL_RE.test(o.dispatch.model) ? o.dispatch.model : ''
    doc.bots[id] = { botId: id, name: clip(o.names[id], 200), reviewType: 'comprehensive', customType: '', mode, model, effort: model && typeof o.dispatch?.effort === 'string' && EFFORT_RE.test(o.dispatch.effort) ? o.dispatch.effort : '', rev: 1, linkedAt: o.now, updatedAt: o.now, origin: 'migrated' }
  }
  if (global) add(global, true)
  for (const id of o.routed.map(lower)) add(id, false)
  return { doc, global: global && !saved ? global : '' }
}

export type ProfileView = BotProfile & { label: string; short: string; listed: boolean; paused: boolean; agent: string; currentName: string; global: boolean }
/** A profile as the panel shows it, with the Bot as Orca lists it now (name, paused, agent); never a placeholder name. */
export function profileView(p: BotProfile, listed: { id: string; name: string; paused: boolean; agent?: string }[] | null, globalId: string): ProfileView {
  const b = listed?.find(x => lower(x.id) === p.botId)
  return { ...p, label: typeLabel(p), short: typeShort(p), listed: !!b, paused: !!b?.paused, agent: b?.agent || '', currentName: b?.name || '', global: p.botId === lower(globalId) }
}

/** Where a Bot is still used as a default: the global default, and project / repository choices per collection. */
export type BotRefs = { global: boolean; scopes: { scope: string; projects: string[]; repos: { repoId: string; projectId: string }[] }[] }
export const refCount = (r: BotRefs) => (r.global ? 1 : 0) + r.scopes.reduce((n, s) => n + s.projects.length + s.repos.length, 0)

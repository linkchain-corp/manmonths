import { readFileSync } from 'node:fs'

export type Release = { version: string; date: string | null; title: string; highlights: string[]; notices: string[] }
export const releases: Release[] = JSON.parse(readFileSync(new URL('../WHATS_NEW.json', import.meta.url), 'utf8')).releases
export const CHANGELOG_URL = 'https://github.com/linkchain-corp/manmonths/blob/main/plugins/tfs-pr-browser/CHANGELOG.md'
const validVersion = (v: unknown): v is string => typeof v === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v)
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number), right = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1
  return 0
}
export function updateStateOf(raw: any) {
  return { lastUsedVersion: validVersion(raw?.lastUsedVersion) ? raw.lastUsedVersion : '', dismissedVersion: validVersion(raw?.dismissedVersion) ? raw.dismissedVersion : '', lastNotifiedVersion: validVersion(raw?.lastNotifiedVersion) ? raw.lastNotifiedVersion : '' }
}
export function upgradeFrom(prefs: any, current: string) {
  const state = updateStateOf(prefs?.updates)
  // Versions before 0.8.5 did not record their version. Existing preferences identify an upgrade,
  // but only this release's changes can be claimed; the actual previous version is unknown.
  const previous = state.lastUsedVersion || (prefs && typeof prefs === 'object' && Object.keys(prefs).length ? '0.8.4' : '')
  const changed = previous && compareVersions(current, previous) > 0 && state.dismissedVersion !== current && (!state.lastNotifiedVersion || compareVersions(current, state.lastNotifiedVersion) > 0)
    ? releases.filter(r => compareVersions(r.version, previous) > 0 && compareVersions(r.version, current) <= 0).sort((a,b) => compareVersions(b.version,a.version)) : []
  const summary = changed.length === 1 ? changed[0].highlights.join('；') + '。'
    : changed.length ? changed.slice(0,3).map(r => r.title).join('、') + (changed.length > 3 ? `等 ${changed.length} 個版本的改善。` : '。') : ''
  const lastNotifiedVersion = !state.lastNotifiedVersion || compareVersions(current,state.lastNotifiedVersion) > 0 ? current : state.lastNotifiedVersion
  return { state: { ...state, lastUsedVersion: current, lastNotifiedVersion }, notice: changed.length ? { version: current, previous, count: changed.length, summary } : null }
}

/** All preference writes and first-panel claims share a queue, so stale panels, imports and resets
 * cannot overwrite the worker-owned update state. Failed reads/writes never consume a notice. */
export function createWhatsNew(store: { get(key: string): Promise<any>; set(key: string, value: any): Promise<any> }, version: string) {
  let tail = Promise.resolve<any>(null)
  function serial<T>(fn: () => Promise<T>): Promise<T> { const next = tail.then(fn, fn); tail = next.catch(() => null); return next }
  return {
    list: () => ({ version, releases: [...releases].sort((a,b) => compareVersions(b.version,a.version)), changelogUrl: CHANGELOG_URL, notice: null }),
    open: () => serial(async () => {
      const prefs = await store.get('prefs'), result = upgradeFrom(prefs, version)
      await store.set('prefs', { ...(prefs || {}), updates: result.state })
      return { version, releases: [...releases].sort((a,b) => compareVersions(b.version,a.version)), changelogUrl: CHANGELOG_URL, notice: result.notice }
    }),
    dismiss: () => serial(async () => {
      const prefs = await store.get('prefs')
      await store.set('prefs', { ...(prefs || {}), updates: { ...updateStateOf(prefs?.updates), dismissedVersion: version } })
      return { ok: true }
    }),
    savePrefs: (value: any) => serial(async () => {
      const prefs = await store.get('prefs')
      await store.set('prefs', { ...(value || {}), ...(prefs?.updates ? { updates: updateStateOf(prefs.updates) } : {}) })
    }),
  }
}

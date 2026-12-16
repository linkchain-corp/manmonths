import { readFileSync } from 'node:fs'

export type Release = { version: string; date: string | null; title: string; highlights: string[]; notices: string[] }
export const releases: Release[] = JSON.parse(readFileSync(new URL('../WHATS_NEW.json', import.meta.url), 'utf8')).releases
export const CHANGELOG_URL = 'https://github.com/linkchain-corp/manmonths/blob/main/plugins/tfs-pr-browser/CHANGELOG.md'
const SETUP_KEY = 'setup.v1', INTRO_KEY = 'onboarding.v1.dismissed'

/** Semantic versions of this plugin: MAJOR.MINOR.PATCH, numeric parts only (no pre-release tags are ever shipped). */
export const validVersion = (v: unknown): v is string => typeof v === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v)
/** Numeric, part by part: 0.10.0 > 0.9.9 (a string comparison would say otherwise). */
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number), right = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1
  return 0
}
const maxVersion = (...list: string[]) => list.filter(validVersion).reduce((a, b) => (!a || compareVersions(b, a) > 0 ? b : a), '')
const newestFirst = (list: Release[]) => [...list].sort((a, b) => compareVersions(b.version, a.version))

/**
 * prefs.updates (v0.8.7). Three different facts are kept apart:
 * - lastUsedVersion: the version that last opened the panel (an upgrade or downgrade is a change of it);
 * - acknowledgedVersion: the newest version whose notice the user closed ("我知道了", ×, Esc or the full history);
 * - pendingFrom / pendingSince: an upgrade not yet acknowledged: releases after pendingFrom (exclusive), or from
 *   pendingSince on (inclusive) when the version before the upgrade could not be known. It survives restarts and
 *   further upgrades until acknowledged, so a skipped notice widens instead of being lost.
 * dismissedVersion and lastNotifiedVersion are the v0.8.5/v0.8.6 fields. They are written only on acknowledgement,
 * so a downgrade to v0.8.6 (which keeps just those three fields) neither repeats nor swallows a notice.
 */
export type UpdateState = { lastUsedVersion: string; acknowledgedVersion: string; pendingFrom: string; pendingSince: string; dismissedVersion: string; lastNotifiedVersion: string }
export function updateStateOf(raw: any): UpdateState {
  const v = (k: string) => (validVersion(raw?.[k]) ? raw[k] : '')
  const dismissedVersion = v('dismissedVersion'), lastNotifiedVersion = v('lastNotifiedVersion')
  // v0.8.5/v0.8.6 consumed a notice when it was shown, so what they presented or dismissed counts as acknowledged.
  const acknowledgedVersion = maxVersion(v('acknowledgedVersion'), dismissedVersion, lastNotifiedVersion)
  const pendingFrom = v('pendingFrom'), pendingSince = pendingFrom ? '' : v('pendingSince')
  return { lastUsedVersion: v('lastUsedVersion'), acknowledgedVersion, pendingFrom, pendingSince, dismissedVersion, lastNotifiedVersion }
}
const tracked = (s: UpdateState) => !!(s.lastUsedVersion || s.acknowledgedVersion || s.pendingFrom || s.pendingSince)

export type Notice = { version: string; previous: string | null; count: number; releases: Release[]; summary: string; key: string }
/** The releases of a range: after `from` (exclusive) or from `since` (inclusive), up to `current`, newest first. */
export function releasesBetween(current: string, from: string, since = ''): Release[] {
  return newestFirst(releases.filter(r => compareVersions(r.version, current) <= 0 && (since ? compareVersions(r.version, since) >= 0 : compareVersions(r.version, from) > 0)))
}
function noticeOf(current: string, from: string, since: string): Notice | null {
  const changed = releasesBetween(current, from, since)
  if (!changed.length) return null
  const summary = changed.length === 1 ? changed[0].highlights.join('；') + '。'
    : changed.slice(0, 3).map(r => r.title).join('、') + (changed.length > 3 ? `等 ${changed.length} 個版本的改善。` : '。')
  return { version: current, previous: from || null, count: changed.length, releases: changed, summary, key: (from || '≥' + since) + '>' + current }
}

/**
 * What this start of `current` means for the stored state, without consuming anything.
 * `legacy`: data from a version before v0.8.5 exists (preferences or a completed setup) but no version was recorded.
 */
export function upgradeFrom(prefs: any, current: string, legacy = !!(prefs && typeof prefs === 'object' && Object.keys(prefs).some(k => k !== 'updates'))) {
  const state = updateStateOf(prefs?.updates)
  if (!tracked(state)) {
    // Fresh install: only the baseline. Before v0.8.5 no version was recorded: the previous version is unknown, so
    // only this release is claimed (never the whole history, never a guessed version).
    if (!legacy) return { state: { ...state, lastUsedVersion: current, acknowledgedVersion: current }, notice: null }
    const next = { ...state, lastUsedVersion: current, pendingSince: current }
    return { state: next, notice: noticeOf(current, '', current) }
  }
  const next = { ...state, lastUsedVersion: current }
  // A downgrade (or a data center last used by a newer version) shows nothing; a pending range stays for later.
  const downgrade = !!state.lastUsedVersion && compareVersions(current, state.lastUsedVersion) < 0
  if (!state.pendingFrom && !state.pendingSince) {
    const from = maxVersion(state.acknowledgedVersion, state.lastUsedVersion)
    if (downgrade || compareVersions(current, from) <= 0) return { state: next, notice: null }
    next.pendingFrom = from
  }
  if (downgrade) return { state: next, notice: null }
  return { state: next, notice: noticeOf(current, next.pendingFrom, next.pendingSince) }
}
/** The state once `current`'s notice is acknowledged: no pending range; the v0.8.5/v0.8.6 fields agree. */
export function acknowledge(raw: any, current: string): UpdateState {
  const s = updateStateOf(raw), ack = maxVersion(s.acknowledgedVersion, current)
  return { ...s, lastUsedVersion: s.lastUsedVersion || current, acknowledgedVersion: ack, pendingFrom: '', pendingSince: '', dismissedVersion: ack, lastNotifiedVersion: maxVersion(s.lastNotifiedVersion, ack) }
}
const clean = (s: UpdateState) => Object.fromEntries(Object.entries(s).filter(([, v]) => v)) as Partial<UpdateState>

/**
 * All preference writes, claims and acknowledgements share a queue, so stale panels, imports and resets cannot
 * overwrite the worker-owned update state. Failed reads/writes never consume a notice.
 * Within one worker session a notice the panel has shown (`present`) is not offered again, so reloading the panel,
 * switching workspace or a second panel does not repeat it; an unacknowledged notice returns on the next Orca start.
 */
export function createWhatsNew(store: { get(key: string): Promise<any>; set(key: string, value: any): Promise<any> }, version: string) {
  let tail = Promise.resolve<any>(null)
  function serial<T>(fn: () => Promise<T>): Promise<T> { const next = tail.then(fn, fn); tail = next.catch(() => null); return next }
  const presented = new Set<string>()
  const history = () => ({ version, releases: newestFirst(releases), changelogUrl: CHANGELOG_URL })
  async function legacyData(prefs: any) {
    if (prefs && typeof prefs === 'object' && Object.keys(prefs).some(k => k !== 'updates')) return true
    const setup = await store.get(SETUP_KEY), intro = await store.get(INTRO_KEY)
    return !!(setup && typeof setup === 'object' && setup.completed === true) || intro === true
  }
  async function current() {
    const prefs = await store.get('prefs'), state = updateStateOf(prefs?.updates)
    const result = upgradeFrom(prefs, version, tracked(state) ? false : await legacyData(prefs))
    return { prefs, result }
  }
  return {
    list: () => ({ ...history(), notice: null }),
    /** Records the baseline or the pending range (never consumes it) and reports the notice not yet shown this session. */
    open: () => serial(async () => {
      const { prefs, result } = await current()
      const before = JSON.stringify(clean(updateStateOf(prefs?.updates))), after = clean(result.state)
      if (JSON.stringify(after) !== before || !prefs?.updates) await store.set('prefs', { ...(prefs || {}), updates: after })
      const notice = result.notice && !presented.has(result.notice.key) ? result.notice : null
      return { ...history(), notice }
    }),
    /** The panel is about to show the notice: true for exactly one caller per session while it is still pending. */
    present: () => serial(async () => {
      const { result } = await current()
      if (!result.notice || presented.has(result.notice.key)) return { show: false }
      presented.add(result.notice.key)
      return { show: true }
    }),
    dismiss: () => serial(async () => {
      const prefs = await store.get('prefs'), { result } = await current()
      await store.set('prefs', { ...(prefs || {}), updates: clean(acknowledge(prefs?.updates, version)) })
      if (result.notice) presented.add(result.notice.key)
      return { ok: true }
    }),
    /** The panel's preferences: whatever `updates` the panel or an imported file carries is ignored. */
    savePrefs: (value: any) => serial(async () => {
      const prefs = await store.get('prefs')
      const { updates: _ignored, ...rest } = value && typeof value === 'object' ? value : ({} as any)
      await store.set('prefs', { ...rest, ...(prefs?.updates ? { updates: clean(updateStateOf(prefs.updates)) } : {}) })
    }),
  }
}

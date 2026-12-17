import { request } from 'node:https'
import { validVersion, compareVersions } from './whats-new'

/**
 * v0.9.1 checking for a newer published release (before it is installed; the v0.8.7 「更新紀錄」 notice after an update
 * is separate and unchanged).
 *
 * Source: the Orca plugin catalog this plugin is published through — `orca-catalog.json` on the `main` branch of
 * github.com/linkchain-corp/manmonths, the same file Orca's 外掛管理 reads (`orca plugin catalog list`). Only the entry
 * whose `id` is exactly linkchain-corp.tfs-pr-browser (and whose source is this repository's plugins/tfs-pr-browser)
 * counts; within it only `releases` that name a commit and a plain MAJOR.MINOR.PATCH version (a release Orca can
 * install). Never another plugin's version, the repository's own version, a package.json on a branch, or a hard-coded
 * number. A release that needs a newer Orca than this one is reported as such, never as an update ready to install.
 *
 * Privacy: one anonymous GET of that public file, with a generic User-Agent and nothing else (no TFS address, account,
 * PR, Bot or any other data of this computer). The plugin never downloads, installs or replaces itself: updating stays
 * with Orca's own plugin manager.
 *
 * Runtime state (last check, latest version found, the version already notified) is kept in Orca storage on this
 * computer only (`RUNTIME_KEY`): never exported, imported or moved with the data center. The three choices (check on/off,
 * notify on/off, interval) are part of the personal preferences (`prefs.updateCheck`).
 */
export const CATALOG_URL = 'https://raw.githubusercontent.com/linkchain-corp/manmonths/main/orca-catalog.json'
export const PLUGIN_ID = 'linkchain-corp.tfs-pr-browser'
export const PLUGIN_PATH = 'plugins/tfs-pr-browser'
export const REPO = 'https://github.com/linkchain-corp/manmonths'
export const PLUGIN_URL = REPO + '/tree/main/' + PLUGIN_PATH
export const CHANGELOG = REPO + '/blob/main/' + PLUGIN_PATH + '/CHANGELOG.md'
export const RUNTIME_KEY = 'updateCheck.runtime'
/** Minutes; 60 by default. */
export const UPDATE_INTERVALS = [30, 60, 180, 360, 1440] as const
export type UpdatePrefs = { enabled: boolean; notify: boolean; intervalMin: number }
export const UPDATE_DEFAULTS: UpdatePrefs = Object.freeze({ enabled: true, notify: true, intervalMin: 60 }) as UpdatePrefs
export function updatePrefsOf(raw: unknown): UpdatePrefs {
  const p: any = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const n = Number(p.intervalMin)
  return { enabled: typeof p.enabled === 'boolean' ? p.enabled : UPDATE_DEFAULTS.enabled, notify: typeof p.notify === 'boolean' ? p.notify : UPDATE_DEFAULTS.notify, intervalMin: (UPDATE_INTERVALS as readonly number[]).includes(n) ? n : UPDATE_DEFAULTS.intervalMin }
}
export const TIMING = { startDelayMs: 15000, timeoutMs: 15000, maxBytes: 2 * 1024 * 1024 }

export type Release = { version: string; commit: string; minimumOrca: string }
export type Pick = { ok: true; latest: Release; releases: number } | { ok: false; code: string; message: string }
const HEX40 = /^[0-9a-f]{40}$/i
const repoOf = (u: unknown) => String(u ?? '').trim().toLowerCase().replace(/\.git$/, '').replace(/\/+$/, '')
/** The newest installable release of this plugin in a catalog document, or why there is none. */
export function pickRelease(doc: any): Pick {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.plugins)) return { ok: false, code: 'catalog_invalid', message: '外掛目錄格式不正確。' }
  const hits = doc.plugins.filter((p: any) => p && p.id === PLUGIN_ID)
  if (hits.length !== 1) return { ok: false, code: hits.length ? 'catalog_ambiguous' : 'catalog_missing', message: hits.length ? '外掛目錄中有多個相同 ID 的項目，無法判斷。' : '外掛目錄中找不到 TFS PR 清單。' }
  const p = hits[0], src = p.source || {}
  if (repoOf(src.url) !== REPO || String(src.path ?? '').replace(/^\/+|\/+$/g, '') !== PLUGIN_PATH) return { ok: false, code: 'catalog_source', message: '外掛目錄中的來源不是本外掛的正式發布位置。' }
  const list: Release[] = (Array.isArray(p.releases) ? p.releases : [])
    .filter((r: any) => r && validVersion(r.version) && HEX40.test(String(r.commit ?? '')))
    .map((r: any) => ({ version: r.version, commit: String(r.commit).toLowerCase(), minimumOrca: validVersion(r.minimumOrca) ? r.minimumOrca : '' }))
  if (!list.length) return { ok: false, code: 'no_release', message: '外掛目錄中沒有可安裝的正式版本。' }
  const latest = list.reduce((a, b) => compareVersions(b.version, a.version) > 0 ? b : a)
  return { ok: true, latest, releases: list.length }
}

export type Runtime = {
  lastSuccessAt: number; lastAttemptAt: number; latest: (Release & { at: number }) | null
  lastError: { code: string; message: string; at: number } | null
  /** The newest version a notification was sent (or tried) for: once per version. */
  notified: { version: string; at: number; delivered: boolean; error?: string } | null
  nextAt: number
}
export const runtimeOf = (raw: any): Runtime => {
  const r = raw && typeof raw === 'object' ? raw : {}
  const num = (v: any) => Number.isSafeInteger(v) && v > 0 ? v : 0
  const latest = r.latest && validVersion(r.latest.version) ? { version: r.latest.version, commit: String(r.latest.commit || ''), minimumOrca: validVersion(r.latest.minimumOrca) ? r.latest.minimumOrca : '', at: num(r.latest.at) } : null
  const notified = r.notified && validVersion(r.notified.version) ? { version: r.notified.version, at: num(r.notified.at), delivered: r.notified.delivered === true, ...(r.notified.error ? { error: String(r.notified.error).slice(0, 80) } : {}) } : null
  return { lastSuccessAt: num(r.lastSuccessAt), lastAttemptAt: num(r.lastAttemptAt), latest, lastError: r.lastError && r.lastError.code ? { code: String(r.lastError.code), message: String(r.lastError.message || ''), at: num(r.lastError.at) } : null, notified, nextAt: num(r.nextAt) }
}
export type UpdateStatus = 'latest' | 'available' | 'checking' | 'failed' | 'disabled' | 'unknown'
export const STATUS_TEXT: Record<UpdateStatus, string> = { latest: '已是最新版', available: '有新版本', checking: '檢查中', failed: '檢查失敗', disabled: '已關閉自動檢查', unknown: '尚未檢查' }
export type Fetched = { status: number; headers: Record<string, string | string[] | undefined>; body: string }
export type FetchText = (url: string, o: { timeoutMs: number; maxBytes: number }) => Promise<Fetched>
/** One GET with node:https: a generic User-Agent only, no cookies or credentials, bounded time and size, no redirects. */
export const httpsText: FetchText = (url, o) => new Promise((resolve, reject) => {
  const req = request(url, { method: 'GET', headers: { 'User-Agent': 'tfs-pr-browser-update-check', Accept: 'application/json' }, timeout: o.timeoutMs }, res => {
    const chunks: Buffer[] = []; let size = 0
    res.on('data', (c: Buffer) => { size += c.length; if (size > o.maxBytes) { req.destroy(Object.assign(new Error('too large'), { code: 'too_large' })); return } chunks.push(c) })
    res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers as any, body: Buffer.concat(chunks).toString('utf8') }))
    res.on('error', reject)
  })
  req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'timeout' })))
  req.on('error', reject)
  req.end()
})
const ERR_TEXT: Record<string, string> = { timeout: '連線逾時', rate_limited: 'GitHub 限制了查詢次數（限流），稍後會再試', http: 'GitHub 回應錯誤', network: '無法連線到 GitHub', invalid_json: '外掛目錄內容無法解析', too_large: '外掛目錄內容過大' }

export type CheckerDeps = {
  installed: string
  storage: { get(key: string): Promise<any>; set(key: string, value: any): Promise<void> }
  prefs: () => UpdatePrefs
  orcaVersion: () => Promise<string>
  notify: (title: string, body: string) => Promise<{ delivered: boolean }>
  /** '' or why notifications cannot be shown (no method / no capability). */
  notifyUnavailable: () => string
  changed: (view: ReturnType<ReturnType<typeof createUpdateChecker>['view']>) => void
  fetchText?: FetchText
  now?: () => number
  log?: (m: string) => void
  timing?: Partial<typeof TIMING>
}
export function createUpdateChecker(deps: CheckerDeps) {
  const T = { ...TIMING, ...(deps.timing || {}) }
  const now = deps.now ?? Date.now, log = deps.log ?? (() => {}), fetchText = deps.fetchText ?? httpsText
  let rt: Runtime = runtimeOf(null), loaded: Promise<void> | null = null, inflight: Promise<unknown> | null = null
  let timer: ReturnType<typeof setTimeout> | null = null, stopped = false, started = false, orca = ''
  const load = () => loaded ??= (async () => { try { rt = runtimeOf(await deps.storage.get(RUNTIME_KEY)) } catch {} })()
  const save = async () => { try { await deps.storage.set(RUNTIME_KEY, JSON.parse(JSON.stringify(rt))) } catch {} }
  const intervalMs = () => deps.prefs().intervalMin * 60000
  /** Whether a release is newer than the installed one and installable on this Orca. */
  const newer = (r: Release | null) => !!r && compareVersions(r.version, deps.installed) > 0
  const needsOrca = (r: Release | null) => !!r && !!r.minimumOrca && !!orca && compareVersions(r.minimumOrca, orca) > 0
  function view() {
    const p = deps.prefs(), latest = rt.latest
    const available = newer(latest) && !needsOrca(latest)
    const failed = !!rt.lastError && rt.lastError.at >= rt.lastSuccessAt
    // A newer release found earlier stays shown after a failed check (the last successful result is kept).
    const status: UpdateStatus = inflight ? 'checking' : available ? 'available' : failed ? 'failed' : latest ? 'latest' : !p.enabled ? 'disabled' : 'unknown'
    return {
      installed: deps.installed, latest: latest ? latest.version : '', latestCommit: latest?.commit || '', minimumOrca: latest?.minimumOrca || '', orcaVersion: orca,
      hasUpdate: available, needsOrca: newer(latest) && needsOrca(latest), ahead: !!latest && compareVersions(deps.installed, latest.version) > 0,
      status, statusText: STATUS_TEXT[status], checking: !!inflight, lastFailed: failed,
      lastSuccessAt: rt.lastSuccessAt || 0, lastAttemptAt: rt.lastAttemptAt || 0, lastError: rt.lastError, nextAt: p.enabled && !stopped ? rt.nextAt || 0 : 0,
      notified: rt.notified, prefs: p, notifyUnavailable: deps.notifyUnavailable(), source: CATALOG_URL, pluginUrl: PLUGIN_URL, changelog: CHANGELOG, repo: REPO,
    }
  }
  const emit = () => { try { deps.changed(view()) } catch {} }
  function plan(at: number) {
    if (timer) { clearTimeout(timer); timer = null }
    if (stopped || !deps.prefs().enabled) { rt.nextAt = 0; return }
    rt.nextAt = at
    timer = setTimeout(() => { timer = null; void check('timer') }, Math.max(1000, at - now()))
    ;(timer as any).unref?.()
  }
  /** One check (a second caller while one runs gets the same one: never two requests at once). */
  function check(reason: 'start' | 'timer' | 'manual' | 'enabled'): Promise<unknown> {
    if (inflight) return inflight
    inflight = (async () => {
      await load()
      try { orca = await deps.orcaVersion() } catch {}
      rt.lastAttemptAt = now(); emit()
      let retryAt = 0
      try {
        const r = await fetchText(CATALOG_URL, { timeoutMs: T.timeoutMs, maxBytes: T.maxBytes })
        const h = (k: string) => { const v = r.headers[k]; return Array.isArray(v) ? v[0] : v }
        if (r.status === 429 || r.status === 403 && h('x-ratelimit-remaining') === '0') {
          const after = Number(h('retry-after')), reset = Number(h('x-ratelimit-reset'))
          retryAt = after > 0 ? now() + after * 1000 : reset > 0 ? reset * 1000 : 0
          throw Object.assign(new Error('HTTP ' + r.status), { code: 'rate_limited' })
        }
        if (r.status !== 200) throw Object.assign(new Error('HTTP ' + r.status), { code: 'http' })
        let doc: any
        try { doc = JSON.parse(r.body) } catch { throw Object.assign(new Error('invalid json'), { code: 'invalid_json' }) }
        const pick = pickRelease(doc)
        if (!pick.ok) throw Object.assign(new Error(pick.message), { code: pick.code })
        rt.latest = { ...pick.latest, at: now() }; rt.lastSuccessAt = now(); rt.lastError = null
      } catch (e: any) {
        const code = String(e?.code || '').toLowerCase()
        const c = ['timeout', 'rate_limited', 'http', 'invalid_json', 'too_large', 'catalog_invalid', 'catalog_missing', 'catalog_ambiguous', 'catalog_source', 'no_release'].includes(code) ? code : 'network'
        rt.lastError = { code: c, message: (ERR_TEXT[c] || String(e?.message || '檢查失敗')) + (c === 'http' ? '（' + String(e?.message || '') + '）' : ''), at: now() }
        log('[TFSPR] 新版本檢查失敗（' + c + '）；TFS 查詢與其他功能不受影響')
      }
      await maybeNotify()
      plan(Math.max(now() + intervalMs(), retryAt))
      await save()
    })().finally(() => { inflight = null; emit() })
    void reason
    return inflight
  }
  /** Once per version: the record is written before the notification, so a restart in between never repeats it. */
  async function maybeNotify() {
    const latest = rt.latest
    if (!latest || !newer(latest) || needsOrca(latest) || !deps.prefs().notify) return
    if (rt.notified && compareVersions(latest.version, rt.notified.version) <= 0) return
    const why = deps.notifyUnavailable()
    rt.notified = { version: latest.version, at: now(), delivered: false, ...(why ? { error: why } : {}) }
    await save()
    if (why) return
    try {
      const r = await deps.notify('TFS PR Browser 有新版本', 'v' + latest.version + ' 已發布，目前安裝版本為 v' + deps.installed + '，請前往 ORCA 外掛管理更新。')
      rt.notified = { ...rt.notified, delivered: r?.delivered !== false }
    } catch (e: any) { rt.notified = { ...rt.notified, error: String(e?.code || 'notify_failed').slice(0, 80) } }
  }
  return {
    /** Orca start or the plugin enabled: one check soon (when on), then every interval. Idempotent. */
    async start() {
      if (started || stopped) return
      started = true
      await load()
      if (deps.prefs().enabled) plan(now() + T.startDelayMs); else rt.nextAt = 0
      emit()
    },
    /** New preferences: the timer follows (turned on → checks soon; a new interval counts from the last attempt). */
    configure(prev: UpdatePrefs | null) {
      if (!started || stopped) return
      const p = deps.prefs()
      if (!p.enabled) { plan(0); emit(); return }
      if (!prev || !prev.enabled) { plan(now() + 3000); emit(); return }
      if (prev.intervalMin !== p.intervalMin) { plan(Math.max(now() + 3000, (rt.lastAttemptAt || now()) + intervalMs())); emit() }
      if (!prev.notify && p.notify) void maybeNotify().then(save).then(emit)
    },
    checkNow: async () => { await check('manual'); return view() },
    view, status: async () => { await load(); return view() },
    stop() { stopped = true; if (timer) clearTimeout(timer); timer = null },
    get inflight() { return !!inflight },
  }
}
export type UpdateChecker = ReturnType<typeof createUpdateChecker>

import { CACHE_LIMITS, MODE_PROFILES, PrStore, RowRegistry, TtlCache, type CacheMode } from './cache'
import { creators, GUID, inServerScope, matches, activityOf, activityTime, lower, normalize, pages, person, clearInterned, internedSize, idSearchOf, refines, rangeKey, type JsonGet, type Activity, type Person, type PR, type Project, type Query, type Repo, queryOf, getBase } from './core'
import { buildPage, estimateOf, pageOptionsOf, rowDto, statsOf, type PageResult, type RowActivity } from './view'
import type { LayoutView } from './layout'
import type { TrackCommit } from './new-prs'

export type Me = { id: string; name: string; groups: string[]; groupsComplete: boolean; warning: string }
export type Context = { collection: string; me: Me }
export type FetchState = 'loading' | 'complete' | 'partial' | 'error' | 'cancelled'
export type ServerScope = Pick<Query, 'projects' | 'repos' | 'statuses' | 'creators' | 'targets'>
type ProjectError = { projectId: string; project: string; message: string }
/**
 * Limits of one search's TFS calls. TFS takes one status and one creator per call (no lists), so a choice of several
 * is either read per value or read without that filter and filtered here, whichever keeps the calls per project or
 * repository at READS_PER_TARGET or fewer (never every combination of the four fields). A project with more than
 * REPOS_PER_PROJECT chosen repositories is read once at project level and filtered here.
 */
export const FANOUT = { readsPerTarget: 4, reposPerProject: 4 }
/** What one TFS list call covers: a whole project or one repository. `key` marks a failed target (`p:` / `r:` + id). */
export type ReadTarget = { project: Project; repositoryId: string; key: string; label: string }
export type ReadPlan = { targets: ReadTarget[]; statuses: string[]; creators: string[]; errors: (ProjectError & { key: string })[] }
/**
 * The TFS calls of one search: targets (projects or repositories) × statuses × creators, where a status or creator
 * list that would exceed the per-target limit becomes one unfiltered call (`all` / no creator) filtered locally.
 * `repos` is the repository list the choice is checked against (collection-wide, or the one chosen project's);
 * chosen ids missing from a collection-wide list are reported, never silently read as "no PRs".
 */
export function planReads(s: ServerScope, projects: Project[], repos: Repo[] | null, reposComplete = true): ReadPlan {
  const byId = new Map(projects.map(p => [p.id, p])), errors: ReadPlan['errors'] = [], targets: ReadTarget[] = []
  if (s.targets || s.repos.length) {
    const all = repos ?? []
    if (!s.targets && reposComplete) for (const id of s.repos) if (!all.some(r => r.id === id)) errors.push({ key: 'r:' + id, projectId: '', project: '存放庫 ' + id.slice(0, 8), message: '所選存放庫不在目前可存取清單' })
    const groups = new Map<string, Repo[]>()
    for (const r of all) {
      if (s.targets && !s.targets.includes(r.id) || s.projects.length && !s.projects.includes(r.projectId) || s.repos.length && !s.repos.includes(r.id)) continue
      if (!groups.has(r.projectId)) groups.set(r.projectId, [])
      groups.get(r.projectId)!.push(r)
    }
    for (const [pid, list] of groups) {
      const p = byId.get(pid); if (!p) continue
      if (!s.targets && list.length > FANOUT.reposPerProject) targets.push({ project: p, repositoryId: '', key: 'p:' + pid, label: p.name })
      else for (const r of list) targets.push({ project: p, repositoryId: r.id, key: 'r:' + r.id, label: p.name + (s.targets ? '' : ' / ' + r.name) })
    }
  } else {
    for (const id of s.projects) if (!byId.has(id)) errors.push({ key: 'p:' + id, projectId: id, project: '專案 ' + id.slice(0, 8), message: '所選專案不在目前可存取清單' })
    for (const p of projects) if (!s.projects.length || s.projects.includes(p.id)) targets.push({ project: p, repositoryId: '', key: 'p:' + p.id, label: p.name })
  }
  const statuses = s.statuses.length ? [...s.statuses] : ['all']
  const creators = s.creators.length && s.creators.length * statuses.length <= FANOUT.readsPerTarget ? [...s.creators] : ['']
  return { targets, statuses, creators, errors }
}
/** A subscriber of a read: a panel's query, or `null` for one that needs the whole range (creator options). */
type Want = Query | null
/**
 * One TFS read of a range (project, repository, status, creator). Roles are local intersections. While it runs it holds the rows its
 * subscribers need: the whole range (balanced, performance) or only rows some subscriber's search matches
 * (low). When it settles each list takes its matches and the read lets go of every row.
 */
type Fetch = { origin: string; track: TrackState | null; collection: string; key: string; epoch: number; scope: ServerScope; controller: AbortController; subs: Map<string, Want>; retainRange: boolean; state: FetchState; error: string; errors: ProjectError[]; failed: Set<string>; rows: PR[]; keys: Set<string>; seen: Set<string>; calls: number; creators: Person[]; done: number; total: number; pages: number; read: number; startedAt: number; finishedAt: number; promise: Promise<void>; priority: number; me: Me | null }
/**
 * v0.8.3 what a read collects for new PR tracking, apart from the rows it keeps for lists (low mode keeps only matches):
 * per target the newest creation time it saw and the PRs that may matter; per call nothing counts until every page arrived.
 */
type TrackState = { targets: Map<string, { maxCreated: number; candidates: PR[]; full: boolean }>; present: Set<string> }
/** The worker's new PR tracker as the sync engine uses it (see new-prs.ts). */
export type SyncTracker = { prepare(): void; relevant(pr: PR): boolean; tracked(key: string): boolean; isNew(pr: PR): boolean; commit(c: TrackCommit): unknown }
/** One panel's base matches (all query dimensions except role), shared by list and role counts. */
type View = { panel: string; requestId: string; query: Query; fetch: Fetch | null; fetchKey: string; rows: PR[]; stale: Set<string>; state: FetchState; error: string; errors: ProjectError[]; syncedAt: string; lastAccess: number; me: Me | null; lastProgress: number; done: Promise<void>; controller: AbortController; pinned: PR | null }
/**
 * `layout`: the custom group order of the current collection (v0.5.3), applied before paging. `listed`: told about every
 * complete project or repository list read from TFS (never a failed or partial read), so new ones join a custom order.
 */
export type Deps = { get: JsonGet; post?: (event: string, payload: any, panel?: string) => void; now?: () => number; log?: (message: string) => void; baseError?: () => string; layout?: () => LayoutView | undefined; listed?: (projects: Project[] | null, repos: Repo[] | null) => void; tracker?: SyncTracker }

export const IDLE_MS = 15 * 60000
/**
 * v0.8.4: who started a read. 'background': the auto sync (status-bar read); anything else is a panel or another caller.
 * A manual refresh joins a background read of the same range that started at most this long ago (no second TFS read).
 */
export const BACKGROUND = 'background'
export const FORCE_JOIN_MS = 15000
const CONTEXT_TTL = 10 * 60000, AUX_TTL = 5 * 60000
export const ACTIVITY_TTL = 3 * 60000
/** PRs whose activity one request reads at most (each costs a threads and an iterations call). */
export const ACTIVITY_MAX = 200
/**
 * One last-activity reading. `sig` is the PR version it was read for (Source/Target commit and status), `gen` the manual
 * refresh it belongs to: a reading for another version or an earlier refresh is no longer fresh, but stays a lower bound.
 */
type ActivityEntry = Activity & { sig: string; gen: number }
export type ActivityItem = { key: string; updated: string; source: string; kind: string; error: string }
const sigOf = (pr: Pick<PR, 'sourceCommit' | 'targetCommit' | 'status'>) => pr.sourceCommit + '|' + pr.targetCommit + '|' + pr.status
/** PR description kept for the detail: TFS usually caps it near 4,000 characters; anything longer is marked, never cut silently. */
export const DESCRIPTION_MAX = 64000
/** Reviewers returned to the detail; a longer list is marked incomplete with its real total. */
export const REVIEWERS_MAX = 200
/** Safety caps of the detail's extra reads (one PR, read only when its detail is open). */
export const EXTRA_LIMITS = { changes: 5000, commits: 5000, workItems: 200, policies: 1000 }
export const EXTRA_PARTS = ['changes', 'commits', 'workItems', 'threads', 'policies'] as const
export type ExtraPart = typeof EXTRA_PARTS[number]
/** complete; partial (a cap was reached); unsupported (this TFS has no such API); forbidden (no permission); error. */
export type ExtraState = 'complete' | 'partial' | 'unsupported' | 'forbidden' | 'error'
const BUILD_POLICY = '0609b952-1397-4640-95ec-e00a01b2c241'
const ARTIFACT = /^vstfs:\/\/\/CodeReview\/CodeReviewId\/[0-9a-f-]{36}\/\d{1,10}$/i
/** System events TFS writes as discussion threads (votes, pushes, reviewer and status changes): never a discussion. */
const SYSTEM_THREAD = /^(VoteUpdate|RefUpdate|ReviewersUpdate|StatusUpdate|AutoCompleteUpdate|PolicyStatusUpdate|IsDraftUpdate|MergeAttempt|ResolvedStatusUpdate)$/
const OPEN_THREAD = new Set(['active', 'pending']), RESOLVED_THREAD = new Set(['fixed', 'wontFix', 'closed', 'byDesign'])
/** Classifies a failed extra read without hiding it: never shown as zero. */
function extraFailure(e: unknown): { state: ExtraState; error: string } {
  const message = errMessage(e), status = (e as any)?.status ?? Number(/HTTP (\d{3})/.exec(message)?.[1] ?? 0)
  if (status === 401 || status === 403) return { state: 'forbidden', error: '沒有讀取權限' }
  if (status === 404 || status === 400) return { state: 'unsupported', error: '此 TFS 版本或設定不支援' }
  return { state: 'error', error: message.slice(0, 200) }
}
const errMessage = (e: unknown) => (e as Error)?.message || '未知錯誤'
const ALL_REPOS = '*'

/** API call counters for the diagnostics view. */
export class ApiMetrics {
  calls = 0; failures = 0; totalMs = 0; maxMs = 0; inFlight = 0
  private recent: number[] = []
  record(ms: number, ok: boolean) { this.calls++; if (!ok) this.failures++; this.totalMs += ms; this.maxMs = Math.max(this.maxMs, ms); this.recent.push(ms); if (this.recent.length > 200) this.recent.shift() }
  snapshot() {
    const sorted = [...this.recent].sort((a, b) => a - b), at = (p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : 0
    return { calls: this.calls, failures: this.failures, inFlight: this.inFlight, avgMs: this.calls ? Math.round(this.totalMs / this.calls) : 0, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: this.maxMs }
  }
  reset() { this.calls = 0; this.failures = 0; this.totalMs = 0; this.maxMs = 0; this.recent = [] }
}

/**
 * Stale-while-revalidate PR lists. A query answers at once from rows the worker already holds that match
 * it, then reads the whole matching range from TFS (never only the cached PRs) and replaces the list.
 * Identical TFS reads are shared; a read nobody waits for any more is cancelled.
 */
export class SyncEngine {
  epoch = 0
  readonly store = new PrStore(CACHE_LIMITS.balanced)
  readonly registry = new RowRegistry()
  readonly metrics = new ApiMetrics()
  mode: CacheMode = 'balanced'
  private now: () => number
  private contexts: TtlCache<Context>
  private projects: TtlCache<Project[]>
  private repos: TtlCache<Repo[]>
  private activity: TtlCache<ActivityEntry>
  /** Bumped by a manual refresh: every earlier activity reading (and raw threads/iterations) stops being fresh. */
  private activityGen = 0
  private people: TtlCache<Person[]>
  /** Raw threads/iterations of a few PRs, shared by the last-activity read and the open detail (no second call). */
  private prRaw: TtlCache<any[]>
  /** Results of the detail's extra reads, per PR version and part. */
  private extras: TtlCache<any>
  /** artifactId of PRs whose detail was read (policy evaluations need it). */
  private artifacts = new Map<string, string>()
  private fetches = new Map<string, Fetch>()
  private views = new Map<string, View>()
  private inflight = new Map<string, Promise<any>>()
  private epochController = new AbortController()
  private errors: { at: string; where: string; message: string }[] = []
  private swr = { hits: 0, misses: 0 }
  private aux = { hits: 0, misses: 0 }
  private quick = { calls: 0, hits: 0 }
  lastActivity: number
  /** Time of the last read that completed without any failed project. */
  lastSync = ''
  /** TFS calls of the last range read (diagnostics: how a multi-choice search was split). */
  lastPlan: { targets: number; calls: number; statuses: string; creators: string } | null = null
  constructor(private deps: Deps) {
    this.now = deps.now ?? Date.now
    this.contexts = new TtlCache(CONTEXT_TTL, 4, this.now)
    this.projects = new TtlCache(AUX_TTL, 4, this.now)
    this.repos = new TtlCache(AUX_TTL, 300, this.now)
    this.activity = new TtlCache(ACTIVITY_TTL, MODE_PROFILES.balanced.activity, this.now)
    this.people = new TtlCache(AUX_TTL, 2, this.now)
    this.prRaw = new TtlCache(ACTIVITY_TTL, 20, this.now)
    this.extras = new TtlCache(ACTIVITY_TTL, 60, this.now)
    this.lastActivity = this.now()
  }
  private get profile() { return MODE_PROFILES[this.mode] }

  // ---- TFS access -------------------------------------------------------
  private get: JsonGet = async (path, params, signal, priority) => {
    const started = this.now(); this.metrics.inFlight++
    try { const r = await this.deps.get(path, params, signal, priority); this.metrics.record(this.now() - started, true); return r }
    catch (e) { this.metrics.record(this.now() - started, false); throw e }
    finally { this.metrics.inFlight-- }
  }
  private once<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const hit = this.inflight.get(key); if (hit) return hit
    const p = fn().finally(() => { if (this.inflight.get(key) === p) this.inflight.delete(key) })
    this.inflight.set(key, p); return p
  }
  private note(where: string, message: string) {
    this.errors.push({ at: new Date(this.now()).toISOString(), where, message: message.slice(0, 300) }); if (this.errors.length > 10) this.errors.shift()
  }
  private check(epoch: number) { if (epoch !== this.epoch) throw new Error('TFS Collection 已變更，這次查詢作廢') }
  private requireReady() { const err = this.deps.baseError?.(); if (err) throw new Error(err); if (!getBase()) throw new Error('尚未設定 TFS Collection 網址：請到 Orca 設定 → 外掛「TFS PR 清單」填入（例如 https://tfs.example.com/tfs/DefaultCollection）。') }

  async context(force = false): Promise<Context> {
    this.requireReady()
    const key = this.epoch + '|' + lower(getBase())
    const hit = force ? undefined : this.contexts.get(key)
    if (hit) { this.aux.hits++; return hit }
    this.aux.misses++
    const epoch = this.epoch, signal = this.epochController.signal
    return this.once('context:' + key + (force ? ':f' : ''), async () => {
      const me: Me = { id: '', name: '', groups: [], groupsComplete: false, warning: '' }
      let collection = lower(getBase())
      try {
        const res = await this.get('/_apis/connectionData', { connectOptions: '1', lastChangeId: '-1', lastChangeId64: '-1' }, signal, 3)
        if (GUID.test(String(res.body?.instanceId))) collection = lower(res.body.instanceId)
        const who = person(res.body?.authenticatedUser); if (!who.id) throw new Error('no identity')
        me.id = who.id; me.name = who.name; me.groups = [who.id]
        try {
          const groups = await this.get('/_apis/identities', { identityIds: who.id, queryMembership: 'Expanded', 'api-version': '5.0' }, signal, 3)
          const entry = groups.body?.value?.find((x: any) => lower(x.id) === who.id); if (!entry || !Array.isArray(entry.memberOf)) throw new Error()
          const descriptors = entry.memberOf.map((x: any) => typeof x === 'string' ? x : x.descriptor).filter(Boolean)
          const resolved: string[] = []
          for (let offset = 0; offset < descriptors.length; offset += 20) {
            const batch = descriptors.slice(offset, offset + 20)
            const ids = await this.get('/_apis/identities', { descriptors: batch.join(','), 'api-version': '5.0' }, signal, 3)
            if (!Array.isArray(ids.body?.value) || ids.body.value.length !== batch.length) throw new Error()
            for (const g of ids.body.value) { if (!g?.id) throw new Error(); resolved.push(lower(g.id)) }
          }
          me.groups = [...new Set([who.id, ...resolved])]; me.groupsComplete = true
        } catch (e) { if (signal.aborted) throw e; me.warning = '群組成員資格未能讀取；「待我審核」只含直接指派給你的 PR，不含群組。' }
      } catch (e) { if (signal.aborted) throw e; me.warning = '目前帳號身分無法解析；「待我審核」與「我建立的」不可使用。' }
      this.check(epoch)
      const ctx = { collection, me }
      this.contexts.set(key, ctx); return ctx
    })
  }
  private listed(projects: Project[] | null, repos: Repo[] | null) { try { this.deps.listed?.(projects, repos) } catch {} }
  async projectList(force = false): Promise<Project[]> {
    this.requireReady()
    const key = String(this.epoch)
    const hit = force ? undefined : this.projects.get(key)
    if (hit) { this.aux.hits++; return hit }
    this.aux.misses++
    const epoch = this.epoch
    return this.once('projects:' + key + (force ? ':f' : ''), async () => {
      const list: Project[] = []
      await pages(this.get, '/_apis/projects', { 'api-version': '5.0', stateFilter: 'wellFormed' }, this.epochController.signal, rows => { for (const p of rows) if (GUID.test(String(p.id))) list.push({ id: lower(p.id), name: String(p.name), description: String(p.description || p.name) }) }, 'projects', 100, 3)
      this.check(epoch)
      list.sort((a, b) => a.name.localeCompare(b.name, 'en'))
      this.projects.set(key, list); this.listed(list, null); return list
    })
  }
  /**
   * Repositories of one project, or of every project at once (`projectId` empty: one collection-level call).
   * A fresh collection-wide list also answers single projects, so switching projects costs no call.
   */
  async repoList(projectId: string, force = false): Promise<Repo[]> {
    this.requireReady()
    if (projectId && !GUID.test(projectId)) throw new Error('無效的專案 ID')
    const pid = lower(projectId), epoch = this.epoch
    const key = epoch + '|' + (pid || ALL_REPOS)
    const hit = force ? undefined : this.repos.get(key)
    if (hit) { this.aux.hits++; return hit }
    if (pid && !force) { const all = this.repos.get(epoch + '|' + ALL_REPOS); if (all) { this.aux.hits++; return all.filter(r => r.projectId === pid) } }
    this.aux.misses++
    return this.once('repos:' + key + (force ? ':f' : ''), async () => {
      const res = await this.get((pid ? '/' + pid : '') + '/_apis/git/repositories', { 'api-version': '5.0' }, this.epochController.signal, 3)
      if (!Array.isArray(res.body?.value)) throw new Error('TFS 存放庫清單格式不完整')
      this.check(epoch)
      const list: Repo[] = res.body.value.filter((r: any) => GUID.test(String(r?.id)) && (pid || GUID.test(String(r?.project?.id))))
        .map((r: any) => ({ id: lower(r.id), name: String(r.name ?? r.id), projectId: pid || lower(r.project.id), remoteUrl: String(r.remoteUrl || ''), sshUrl: String(r.sshUrl || '') }))
        .sort((a: Repo, b: Repo) => a.name.localeCompare(b.name, 'en') || a.id.localeCompare(b.id))
      this.repos.set(key, list); this.listed(null, list); return list
    })
  }

  // ---- Range reads ------------------------------------------------------
  // Only server dimensions key a shared read. Each view retains its own text/role query; low mode joins only safe refinements.
  private fetchKey(s: ServerScope) { return this.epoch + '|' + rangeKey(s) }
  /** A running read can serve `want` only if it has kept (or will keep) every row `want` needs. */
  private joinable(f: Fetch, want: Want) {
    if (f.retainRange) return true
    for (const has of f.subs.values()) if (has === null || want !== null && refines(has, want)) return true
    return false
  }
  private startFetch(scope: ServerScope, force: boolean, priority: number, subs: [string, Want][], origin = ''): Fetch {
    const key = this.fetchKey(scope), running = this.fetches.get(key)
    const live = !!running && running.state === 'loading' && !running.controller.signal.aborted
    // A forced refresh never joins a read that started before it: it must see what TFS has now. v0.8.4 exceptions that
    // spare a second TFS read of the same range: the background sync joins any running read (it only needs a current
    // read), and a manual refresh joins a background read that started moments ago.
    const joinForced = origin === BACKGROUND || running?.origin === BACKGROUND && this.now() - running.startedAt <= FORCE_JOIN_MS
    if (live && (!force || joinForced) && subs.every(([, w]) => this.joinable(running!, w))) {
      for (const [id, w] of subs) running!.subs.set(id, w)
      running!.priority = Math.max(running!.priority, priority); return running!
    }
    const f: Fetch = { origin, track: null, collection: '', key, epoch: this.epoch, scope, controller: new AbortController(), subs: new Map(subs), retainRange: this.profile.retainRange, state: 'loading', error: '', errors: [], failed: new Set(), rows: [], keys: new Set(), seen: new Set(), calls: 0, creators: [], done: 0, total: 0, pages: 0, read: 0, startedAt: this.now(), finishedAt: 0, promise: Promise.resolve(), priority, me: null }
    this.fetches.set(key, f)
    f.promise = this.runFetch(f, force)
    // v0.8.4: a manual refresh replaces an older background read of the same range: the background subscriber moves to
    // the new read and the old one stops (one TFS read, never two). The new read counts as the manual one.
    if (live && running!.origin === BACKGROUND && origin !== BACKGROUND) {
      for (const [id, w] of running!.subs) if (!f.subs.has(id)) f.subs.set(id, w)
      for (const v of this.views.values()) if (v.fetch === running) { v.fetch = f; v.done = f.promise }
      running!.subs.clear(); running!.controller.abort()
    }
    return f
  }
  private unsubscribe(f: Fetch | null | undefined, subscriber: string) {
    if (!f) return
    f.subs.delete(subscriber)
    if (!f.subs.size && f.state === 'loading') f.controller.abort()
  }
  /** Does some subscriber of this read need this row? */
  private wanted(f: Fetch, pr: PR) {
    for (const want of f.subs.values()) if (want === null || matches(pr, want, f.me?.id ?? '', f.me?.groups ?? [])) return true
    return false
  }
  private async runFetch(f: Fetch, force: boolean) {
    await Promise.resolve() // Register subscribers before an empty range settles.
    const signal = f.controller.signal, s = f.scope, profile = this.profile
    try {
      const empty = s.targets && !s.targets.length
      const ctx = empty ? { collection: '', me: { id: '', name: '', groups: [], groupsComplete: false, warning: '' } } : await this.context(force); f.me = ctx.me; f.collection = ctx.collection
      const projects = empty ? [] : await this.projectList(force)
      signal.throwIfAborted()
      // Repositories are needed only for a range or chosen repositories. One chosen project keeps the per-project list
      // (answered from a fresh collection-wide list when there is one); otherwise one collection-wide call.
      const one = !s.targets && s.projects.length === 1
      const repos = empty ? [] : s.targets || s.repos.length ? await this.repoList(one ? s.projects[0] : '', force) : null
      const plan = planReads(s, projects, repos, !one)
      for (const e of plan.errors) { f.failed.add(e.key); f.errors.push({ projectId: e.projectId, project: e.project, message: e.message }) }
      if (!plan.targets.length && !s.targets) {
        if (plan.errors.length) throw new Error(plan.errors[0].message + '，請重新選擇。')
        if (s.repos.length) throw new Error('所選存放庫不在此專案中，請重新選擇。')
        if (s.projects.length) throw new Error('所選專案不在目前可存取清單，請重新選擇。')
      }
      const targets = plan.targets, perTarget = plan.statuses.length * plan.creators.length
      const reads: { target: ReadTarget; status: string; creator: string }[] = []
      for (const target of targets) for (const status of plan.statuses) for (const creator of plan.creators) reads.push({ target, status, creator })
      const left = new Map(targets.map(t => [t.key, perTarget]))
      f.total = targets.length; f.calls = reads.length
      if (!f.subs.has('people')) this.lastPlan = { targets: targets.length, calls: reads.length, statuses: plan.statuses.join(','), creators: !s.creators.length ? 'none' : plan.creators[0] ? 'server' : 'local' }
      // v0.8.3: a target reads every active PR of its scope when its calls cover status active (or all) without a creator filter.
      const tracker = this.deps.tracker
      try { tracker?.prepare() } catch {}
      const track: TrackState | null = tracker && ctx.collection ? { targets: new Map(targets.map(t => [t.key, { maxCreated: 0, candidates: [], full: plan.creators.length === 1 && !plan.creators[0] && plan.statuses.some(x => x === 'all' || x === 'active') }])), present: new Set() } : null
      f.track = track
      let next = 0
      const worker = async () => {
        while (next < reads.length) {
          signal.throwIfAborted()
          const { target, status, creator } = reads[next++], p = target.project, local: PR[] = [], seenNew: PR[] = []
          let newest = 0
          try {
            const path = target.repositoryId ? '/' + p.id + '/_apis/git/repositories/' + target.repositoryId + '/pullrequests' : '/' + p.id + '/_apis/git/pullrequests'
            const params: Record<string, string> = { 'api-version': '5.0', 'searchCriteria.status': status }
            if (creator) params['searchCriteria.creatorId'] = creator
            // A page is as fresh as the moment it was asked for, not when it arrived: a slow answer must not
            // overwrite what a later request (detail, Bot check) already brought.
            let asked = 0
            const timed: JsonGet = (...args) => { asked = this.now(); return this.get(...args) }
            await pages(timed, path, params, signal, rows => {
              f.pages++; f.read += rows.length
              const at = asked
              for (const raw of rows) {
                // Rows nobody needs are dropped right here; rows some list or the cache already holds are updated in place.
                const fresh = normalize(raw, p, ctx.collection, at)
                if (this.store.peek(fresh.key)) f.seen.add(fresh.key)
                // New PR tracking looks at every row of the range (not only the rows lists keep); kept until the call completes.
                if (track) { const c = activityTime(fresh.created); if (c > newest) newest = c; if (tracker!.relevant(fresh)) seenNew.push(fresh); if (tracker!.tracked(fresh.key)) track.present.add(fresh.key) }
                const live = this.registry.get(fresh.key)
                if (f.retainRange || this.wanted(f, fresh)) local.push(this.registry.adopt(fresh))
                else if (live) this.registry.adopt(fresh)
              }
              this.progress(f)
            }, 'prs', profile.pageSize, f.priority)
            // A call counts only when every page arrived; a half-read call keeps the cached rows of its target.
            // Calls never overlap (disjoint targets, statuses and creators); the key check is a safety net.
            for (const pr of local) if (!f.keys.has(pr.key)) { f.keys.add(pr.key); f.rows.push(pr) }
            if (track) { const tt = track.targets.get(target.key)!; if (newest > tt.maxCreated) tt.maxCreated = newest; tt.candidates.push(...seenNew) }
          } catch (e) {
            if (signal.aborted) throw e
            if (!f.failed.has(target.key)) { f.failed.add(target.key); f.errors.push({ projectId: p.id, project: target.label, message: errMessage(e) }) }
          } finally {
            const n = left.get(target.key)! - 1; left.set(target.key, n)
            if (!n) f.done++
            this.progress(f)
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(profile.concurrency, reads.length) }, worker))
      this.check(f.epoch); signal.throwIfAborted()
      if (targets.length && targets.every(t => f.failed.has(t.key))) throw new Error(f.errors[0].message + (f.errors.length > 1 ? '（全部 ' + f.errors.length + ' 個專案或存放庫都失敗）' : ''))
      f.state = f.errors.length ? 'partial' : 'complete'
      if (f.errors.length) this.note('查詢', f.errors.length + ' 個專案或存放庫失敗：' + f.errors.map(e => e.project + '：' + e.message).join('；'))
    } catch (e) {
      f.state = signal.aborted || f.epoch !== this.epoch ? 'cancelled' : 'error'; f.error = errMessage(e)
      if (f.state === 'error') this.note('查詢', f.error)
    }
    f.finishedAt = this.now()
    if (this.fetches.get(f.key) === f) this.fetches.delete(f.key)
    if (f.epoch === this.epoch) this.settle(f)
    // The read lets go of everything; lists keep what they match.
    f.rows = []; f.keys = new Set(); f.seen = new Set(); f.subs.clear()
  }
  /** A row whose project or repository was not read completely: never taken as gone, kept as stale. */
  private unsynced(f: Fetch, pr: PR) { return f.failed.has('p:' + pr.projectId) || f.failed.has('r:' + pr.repoId) }
  /** Drop cached rows a complete read of their project or repository proved gone from this range (unless a newer read saw them). */
  private prune(f: Fetch) {
    for (const pr of [...this.store.values()]) if (!f.keys.has(pr.key) && !f.seen.has(pr.key) && !this.unsynced(f, pr) && pr.at <= f.startedAt && inServerScope(pr, f.scope)) this.store.delete(pr.key)
  }
  private progress(f: Fetch) {
    const t = this.now()
    for (const v of this.views.values()) {
      if (v.fetch !== f || t - v.lastProgress < 300) continue
      v.lastProgress = t
      this.deps.post?.('view.progress', { requestId: v.requestId, done: f.done, total: f.total, pages: f.pages, read: f.read }, v.panel)
    }
  }
  private viewMatches(v: View, pr: PR) {
    return matches(pr, { ...v.query, scope: 'all' }, v.me?.id ?? '', v.me?.groups ?? [])
  }
  /**
   * v0.8.3: hands a finished read to the new PR tracker. Only a complete or partly failed read, and of that only the
   * targets whose every call succeeded; a cancelled or failed read hands over nothing.
   */
  private track(f: Fetch) {
    const tr = this.deps.tracker, t = f.track
    if (!tr || !t || !f.collection || !(f.state === 'complete' || f.state === 'partial')) return
    const targets: TrackCommit['targets'] = [], candidates: PR[] = []
    for (const [scope, x] of t.targets) {
      const ok = !f.failed.has(scope)
      targets.push({ scope, ok, maxCreated: x.maxCreated, full: x.full })
      if (ok) candidates.push(...x.candidates)
    }
    try { tr.commit({ collection: f.collection, startedAt: f.startedAt, targets, candidates, present: t.present, origin: f.origin }) } catch (e) { this.note('新 PR 追蹤', errMessage(e)) }
  }
  private settle(f: Fetch) {
    const ok = f.state === 'complete' || f.state === 'partial'
    this.track(f); f.track = null
    if (ok) this.prune(f)
    if (f.state === 'complete') this.lastSync = new Date(f.finishedAt).toISOString()
    // Cache order: least useful first, so the LRU keeps active PRs and what lists show.
    if (ok) for (const pr of f.rows) if (pr.status === 'active') this.store.upsert(pr)
    for (const v of this.views.values()) {
      if (v.fetch !== f) continue
      v.fetch = null
      if (f.state === 'cancelled') continue
      v.me = f.me ?? v.me
      if (f.state === 'complete') { v.rows = f.rows.filter(pr => this.viewMatches(v, pr)); v.stale = new Set() }
      else if (f.state === 'partial') {
        // Rows of the projects or repositories that failed stay (marked stale); every other target shows what it read.
        const keep = v.rows.filter(pr => !f.keys.has(pr.key) && this.unsynced(f, pr) && inServerScope(pr, f.scope))
        v.rows = [...f.rows.filter(pr => this.viewMatches(v, pr)), ...keep]; v.stale = new Set(keep.map(pr => pr.key))
      } else v.stale = new Set(v.rows.map(pr => pr.key))
      v.state = f.state; v.error = f.error; v.errors = f.errors
      if (f.state === 'complete') v.syncedAt = new Date(f.finishedAt).toISOString()
      if (ok) for (const pr of v.rows.slice(0, this.store.limits.entries)) this.store.upsert(pr)
      this.deps.post?.('view.changed', this.viewSummary(v), v.panel)
    }
    if (ok && f.origin === BACKGROUND) this.refreshCovered(f)
    if (f.subs.has('people')) f.creators = creators(f.rows)
  }
  /**
   * v0.8.4: a background read (every active PR of the Collection) also refreshes open lists it fully covers (active
   * status only; any project, repository, creator, range, search or role), with no TFS read of their own. The list keeps
   * its query, page, sort and collapsed groups; the panel repaints it in place. Lists that are loading, or that show other
   * statuses, are left as they are (their NEW marks still repaint through the tracker's change event).
   */
  private refreshCovered(f: Fetch) {
    const s = f.scope
    if (s.targets || s.projects.length || s.repos.length || s.creators.length || s.statuses.length !== 1 || s.statuses[0] !== 'active' || !f.retainRange && !this.keptAll(f)) return
    for (const v of this.views.values()) {
      if (v.fetch || v.state === 'loading' || f.subs.has(v.panel) || v.fetchKey.split('|')[0] !== String(f.epoch)) continue
      if (v.query.statuses.length !== 1 || v.query.statuses[0] !== 'active') continue
      const read = f.rows.filter(pr => this.viewMatches(v, pr))
      if (f.state === 'complete') { v.rows = read; v.stale = new Set() }
      else {
        const keep = v.rows.filter(pr => !f.keys.has(pr.key) && this.unsynced(f, pr))
        v.rows = [...read, ...keep]; v.stale = new Set(keep.map(pr => pr.key))
      }
      v.me = f.me ?? v.me; v.state = f.state; v.error = f.error; v.errors = f.errors
      if (f.state === 'complete') v.syncedAt = new Date(f.finishedAt).toISOString()
      if (v.pinned && !v.rows.includes(v.pinned)) { const again = v.rows.find(pr => pr.key === v.pinned!.key); if (again) v.pinned = again }
      this.deps.post?.('view.changed', { ...this.viewSummary(v), background: true }, v.panel)
    }
  }
  /** Low mode keeps only rows some subscriber wanted: covered lists can be refreshed only when one wanted every row. */
  private keptAll(f: Fetch) { for (const w of f.subs.values()) if (w === null || !w.text && w.scope === 'all' && !w.creators.length && !w.projects.length && !w.repos.length && !w.targets) return true; return false }

  // ---- Panel-facing ------------------------------------------------------
  private serverScope(q: Query): ServerScope { return { projects: q.projects, repos: q.repos, statuses: q.statuses, creators: q.creators, targets: q.targets } }
  viewSummary(v: View) {
    const stats = statsOf(v.rows, v.me?.id ?? '', v.me?.groups ?? [], !!v.me?.groupsComplete, v.query)
    return { requestId: v.requestId, state: v.state, error: v.error, errors: v.errors.map(e => ({ project: e.project, message: e.message })), syncedAt: v.syncedAt, lastSync: this.lastSync, me: v.me ? { name: v.me.name, warning: v.me.warning, known: !!v.me.id } : null, query: v.query, stats: { ...stats, state: v.state } }
  }
  /** Start a list for one panel: answer from what is held now, and read TFS in the background. */
  query(panel: string, input: any): any {
    this.touch()
    const q = queryOf(input?.query), requestId = String(input?.requestId ?? '').slice(0, 80), force = input?.force === true
    // A manual refresh also reads last activity again (on demand); older readings stay as estimates meanwhile.
    // v0.8.4: the background sync is not a manual refresh: it leaves the activity readings of open lists fresh.
    if (force && input?.origin !== BACKGROUND) this.activityGen++
    const previous = this.views.get(panel)
    const scope = this.serverScope(q)
    const fetchKey = this.fetchKey(scope)
    const ctx = this.contexts.get(this.epoch + '|' + lower(getBase()))
    const me = ctx?.me ?? previous?.me ?? null
    previous?.controller.abort()
    const view: View = { panel, requestId, query: q, fetch: null, fetchKey, rows: [], stale: new Set(), state: 'loading', error: '', errors: [], syncedAt: '', lastAccess: this.now(), me, lastProgress: 0, done: Promise.resolve(), controller: new AbortController(), pinned: previous?.pinned ?? null }
    // SWR base rows preserve status, creator, text and range; role is applied by both page and stats.
    {
      const pool = new Map<string, PR>()
      const take = (pr: PR) => { if (!pool.has(pr.key) && this.viewMatches(view, pr)) pool.set(pr.key, pr) }
      for (const pr of this.store.values()) take(pr)
      if (previous && previous.fetchKey.split('|')[0] === String(this.epoch)) { for (const pr of previous.rows) take(pr); if (previous.pinned) take(previous.pinned) }
      view.rows = [...pool.values()]
    }
    this.views.set(panel, view)
    const cachedMatches = view.rows.filter(pr => matches(pr, q, me?.id ?? '', me?.groups ?? [])).length
    if (cachedMatches) this.swr.hits++; else this.swr.misses++
    let f: Fetch
    try { f = this.startFetch(scope, force, 2, [[panel, { ...q, scope: 'all' }]], input?.origin === BACKGROUND ? BACKGROUND : '') }
    catch (e) { view.state = 'error'; view.error = errMessage(e); if (previous) this.unsubscribe(previous.fetch, panel); return { ...this.viewSummary(view), page: this.pageOf(view, input?.page), cached: cachedMatches } }
    if (previous && previous.fetch && previous.fetch !== f) this.unsubscribe(previous.fetch, panel)
    view.fetch = f; view.done = f.promise
    const id = idSearchOf(q.text)
    if (id !== null && !q.targets) void this.quickId(view, id)
    return { ...this.viewSummary(view), page: this.pageOf(view, input?.page), cached: cachedMatches, progress: { done: f.done, total: f.total, pages: f.pages, read: f.read } }
  }
  /**
   * A search that is only a PR number: read that one PR by id at once (one call) and show it while the full
   * read still runs. The full read decides the final list, so the number keeps matching titles, project
   * codes and other PR numbers as before; the shortcut only makes the exact PR appear sooner.
   */
  private async quickId(v: View, id: number) {
    try {
      const ctx = await this.context()
      if (this.views.get(v.panel) !== v || v.state !== 'loading') return
      this.quick.calls++
      const asked = this.now()
      const res = await this.get('/_apis/git/pullrequests/' + id, { 'api-version': '5.0' }, AbortSignal.any([v.controller.signal, this.epochController.signal]), 3)
      const projectId = lower(res.body?.repository?.project?.id)
      const project = (await this.projectList()).find(p => p.id === projectId)
      if (!project || this.views.get(v.panel) !== v || v.state !== 'loading') return
      const pr = this.registry.adopt(normalize(res.body, project, ctx.collection, asked))
      if (!this.viewMatches(v, pr) || v.rows.includes(pr)) return
      v.rows = [pr, ...v.rows]; this.quick.hits++
      this.deps.post?.('view.changed', this.viewSummary(v), v.panel)
    } catch { /* not found, no access, or cancelled: the full read answers */ }
  }
  pageOf(v: View, input: any): PageResult {
    const me = v.me?.id ?? '', ids = v.me?.groups ?? []
    const tr = this.deps.tracker
    return buildPage(v.rows, v.query, me, ids, pageOptionsOf(input), key => this.activityFor(key), key => v.stale.has(key), this.deps.layout?.(), tr ? pr => tr.isNew(pr) : undefined)
  }
  page(panel: string, input: any) {
    this.touch()
    const v = this.views.get(panel)
    if (!v) throw Object.assign(new Error('清單已過期，請重新整理。'), { code: 'conflict' })
    if (input?.requestId && String(input.requestId) !== v.requestId) throw Object.assign(new Error('清單已更新，請重新整理頁面。'), { code: 'conflict' })
    v.lastAccess = this.now()
    return { ...this.viewSummary(v), page: this.pageOf(v, input?.page) }
  }
  /** v0.8.3: PRs of a panel's list (every page, its search and filters) that show as NEW. */
  newRows(panel: string): PR[] {
    const v = this.views.get(panel), tr = this.deps.tracker
    if (!v) throw Object.assign(new Error('清單已過期，請重新整理。'), { code: 'conflict' })
    if (!tr) return []
    return v.rows.filter(pr => tr.isNew(pr) && matches(pr, v.query, v.me?.id ?? '', v.me?.groups ?? []))
  }
  async wait(panel: string) {
    const v = this.views.get(panel); if (!v) throw new Error('沒有進行中的清單')
    // v0.8.4: a background read replaced by a manual refresh hands its list to the new read: wait for that one.
    let done: Promise<void>
    do { done = v.done; await done } while (v.done !== done && this.views.get(panel) === v)
    return this.viewSummary(v)
  }
  release(panel: string) {
    const v = this.views.get(panel); if (!v) return false
    v.controller.abort()
    this.unsubscribe(v.fetch, panel)
    this.views.delete(panel); return true
  }
  async peopleList(targets?: string[]): Promise<{ state: FetchState | 'none'; people: Person[] }> {
    this.touch()
    const key = this.epoch + (targets ? '|' + targets.join(',') : '')
    const hit = this.people.get(key)
    if (hit) return { state: 'complete', people: hit }
    const f = this.startFetch({ projects: [], repos: [], statuses: [], creators: [], targets }, false, 1, [['people', null]])
    await f.promise
    if (f.state === 'complete') this.people.set(key, f.creators)
    return { state: f.state, people: f.state === 'complete' || f.state === 'partial' ? f.creators : [] }
  }
  findRow(key: string): PR | undefined {
    const hit = this.registry.get(key) ?? this.store.get(key); if (hit) return hit
    for (const v of this.views.values()) { if (v.pinned?.key === key) return v.pinned; const row = v.rows.find(r => r.key === key); if (row) return row }
    return undefined
  }
  /** Reads one PR again from TFS (detail view, and right before sending it to the Bot). */
  async fetchOne(row: PR, priority = 3): Promise<{ pr: PR; raw: any }> {
    const ctx = await this.context()
    if (row.collection !== ctx.collection) throw new Error('這個 PR 屬於先前的 TFS Collection，請重新整理清單。')
    const epoch = this.epoch, asked = this.now()
    const res = await this.get('/' + row.projectId + '/_apis/git/repositories/' + row.repoId + '/pullrequests/' + row.id, { 'api-version': '5.0' }, this.epochController.signal, priority)
    this.check(epoch)
    const pr = normalize(res.body, { id: row.projectId, name: row.project, description: row.projectName }, ctx.collection, asked)
    if (pr.key !== row.key) throw new Error('TFS 回傳的 PR 與清單不一致')
    // Every list holds the shared object, so they all see the new state; a stray copy is brought up to date too.
    const canonical = this.registry.adopt(pr)
    if (row !== canonical && pr.at >= row.at) Object.assign(row, pr)
    this.store.upsert(canonical)
    return { pr: canonical, raw: res.body }
  }
  async detail(key: string, panel = '') {
    this.touch()
    const owner = this.views.get(panel)
    const row = this.findRow(key)
    if (!row) throw Object.assign(new Error('清單已過期，請重新整理。'), { code: 'conflict' })
    const ctx = await this.context()
    const { pr, raw } = await this.fetchOne(row)
    if (owner && this.views.get(panel) !== owner) throw Object.assign(new Error('查詢範圍已變更，舊的 PR 詳情已取消。'), { code: 'conflict' })
    // The open detail keeps its PR available (Bot send, copy) even if the list no longer shows it.
    const v = this.views.get(panel); if (v) v.pinned = pr
    // The same reading the list uses (shared cache and request); an older reading stays if a fresh one fails.
    let act: { at: string; source: string; kind: string; fresh?: boolean } | undefined = this.activityFor(pr.key)
    if (!act?.fresh) { const r = (await this.activityOf([pr.key]))[0]; if (r?.updated) act = { at: r.updated, source: r.source, kind: r.kind, fresh: !r.error } }
    const all = Array.isArray(raw.reviewers) ? raw.reviewers : []
    const reviewers = all.slice(0, REVIEWERS_MAX).map((r: any) => ({ name: String(r.displayName ?? r.uniqueName ?? '未知'), vote: Number(r.vote ?? 0), required: r.isRequired === true, group: r.isContainer === true, declined: r.hasDeclined === true }))
    const description = String(raw.description ?? '')
    if (ARTIFACT.test(String(raw.artifactId))) { this.artifacts.set(pr.key, String(raw.artifactId)); if (this.artifacts.size > 50) this.artifacts.delete(this.artifacts.keys().next().value as string) }
    return {
      row: rowDto(pr, ctx.me.id, ctx.me.groups, act?.at ?? '', false, act?.source, act?.kind, !!act?.fresh),
      description: description.slice(0, DESCRIPTION_MAX), descriptionLength: description.length, descriptionTruncated: description.length > DESCRIPTION_MAX,
      reviewers, reviewersTotal: all.length,
      mergeStatus: String(raw.mergeStatus ?? ''), targetCommit: /^[0-9a-f]{40}$/i.test(String(raw.lastMergeTargetCommit?.commitId)) ? String(raw.lastMergeTargetCommit.commitId).toLowerCase() : '',
    }
  }
  /** The panel closed the detail: the list no longer needs to keep that PR. */
  unpin(panel: string) { const v = this.views.get(panel); if (v) v.pinned = null }
  /** What the worker knows of a PR's last activity: fresh, or an older reading kept as a lower bound. */
  activityFor(key: string): RowActivity | undefined {
    const hit = this.activity.peek(key); if (!hit) return undefined
    const row = this.findRow(key), e = hit.value
    return { at: e.at, source: e.source, kind: e.kind, fresh: !hit.expired && e.gen === this.activityGen && !!row && e.sig === sigOf(row) }
  }
  /**
   * Last activity of PRs from TFS threads and iterations; read only when asked for, at most ACTIVITY_MAX PRs and three at
   * a time. A fresh reading answers without a call; the same PR asked by the list and the detail at once shares one
   * read. A reading is stored only if, when it arrives, the PR is still the version it was read for and no manual
   * refresh came in between; a failure keeps any older reading and is never stored, so asking again reads again.
   */
  async activityOf(keys: string[]): Promise<ActivityItem[]> {
    this.touch()
    const out: ActivityItem[] = []
    const epoch = this.epoch
    let next = 0
    const list = [...new Set(keys)].slice(0, ACTIVITY_MAX)
    const worker = async () => {
      while (next < list.length) {
        const key = list[next++]
        const known = this.activityFor(key)
        if (known?.fresh) { this.aux.hits++; out.push({ key, updated: known.at, source: known.source, kind: known.kind, error: '' }); continue }
        this.aux.misses++
        const row = this.findRow(key)
        if (!row) { out.push({ key, updated: known?.at ?? '', source: known?.source ?? '', kind: known?.kind ?? '', error: '清單已過期' }); continue }
        const sig = sigOf(row), gen = this.activityGen
        try {
          const a = await this.once('activity:' + epoch + '|' + gen + '|' + key + '|' + sig, async () => {
            const [iterations, threads] = await Promise.all([this.rawOf(row, 'iterations', 1), this.rawOf(row, 'threads', 1)])
            this.check(epoch)
            const v = activityOf(row, iterations, threads)
            // A PR pushed, completed or refreshed meanwhile: this reading is out of date and is not stored.
            if (gen === this.activityGen && sig === sigOf(row) && v.at) this.activity.set(key, { ...v, sig, gen })
            return v
          })
          out.push({ key, updated: a.at, source: a.source, kind: a.kind, error: '' })
        } catch (e) {
          this.note('最後活動', '#' + row.id + '：' + errMessage(e))
          out.push({ key, updated: known?.at ?? '', source: known?.source ?? '', kind: known?.kind ?? '', error: '最後活動時間無法讀取' })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, list.length) }, worker))
    return out
  }
  private prPath(row: PR) { return '/' + row.projectId + '/_apis/git/repositories/' + row.repoId + '/pullrequests/' + row.id }
  /**
   * Threads or iterations of one PR: one call shared by the last-activity read and the open detail (same epoch, PR and
   * Source/Target commit), kept a few minutes; `force` (manual refresh of the detail) reads again. Keyed by the commits,
   * so a pushed PR never reuses the iterations (and changed-file counts) of its previous version; threads can change
   * without a push and rely on the short lifetime and the manual refresh.
   */
  private rawOf(row: PR, kind: 'threads' | 'iterations', priority = 1, force = false): Promise<any[]> {
    const key = [this.epoch, this.activityGen, row.key, row.sourceCommit, row.targetCommit, row.status, kind].join('|'), epoch = this.epoch
    const hit = force ? undefined : this.prRaw.get(key)
    if (hit) { this.aux.hits++; return Promise.resolve(hit) }
    return this.once('raw:' + key + (force ? ':f' : ''), async () => {
      const res = await this.get(this.prPath(row) + '/' + kind, { 'api-version': '5.0' }, this.epochController.signal, priority)
      if (!Array.isArray(res.body?.value)) throw new Error('活動清單格式不完整')
      this.check(epoch)
      this.prRaw.set(key, res.body.value); return res.body.value
    })
  }
  /**
   * One extra part of an open PR detail, read only on request (never for list rows, never polled). Each part fails on
   * its own: a missing permission, an API this TFS lacks or a failure is reported as such, never as zero.
   */
  async extra(key: string, part: string, force = false): Promise<{ part: string; state: ExtraState; data: any; error: string; at: string }> {
    this.touch()
    if (!(EXTRA_PARTS as readonly string[]).includes(part)) throw Object.assign(new Error('無效的詳情區塊'), { code: 'invalid_params' })
    const row = this.findRow(key)
    if (!row) throw Object.assign(new Error('清單已過期，請重新整理。'), { code: 'conflict' })
    const ctx = await this.context()
    if (row.collection !== ctx.collection) throw new Error('這個 PR 屬於先前的 TFS Collection，請重新整理清單。')
    const cacheKey = [this.epoch, row.key, part, row.sourceCommit, row.targetCommit].join('|'), epoch = this.epoch
    const hit = force ? undefined : this.extras.get(cacheKey)
    if (hit) { this.aux.hits++; return hit }
    this.aux.misses++
    return this.once('extra:' + cacheKey + (force ? ':f' : ''), async () => {
      let out: { part: string; state: ExtraState; data: any; error: string; at: string }
      try {
        const r = await this.readExtra(row, part as ExtraPart, force)
        this.check(epoch)
        out = { part, state: r.partial ? 'partial' : 'complete', data: r.data, error: '', at: new Date(this.now()).toISOString() }
        this.extras.set(cacheKey, out)
      } catch (e) {
        this.check(epoch)
        out = { part, ...extraFailure(e), data: null, at: new Date(this.now()).toISOString() }
        this.note('PR 詳情', part + '：' + out.error)
      }
      return out
    })
  }
  private async readExtra(row: PR, part: ExtraPart, force: boolean): Promise<{ data: any; partial: boolean }> {
    const signal = this.epochController.signal, path = this.prPath(row)
    if (part === 'threads') {
      // One discussion = one thread (replies are not separate issues). Deleted threads and system events are counted apart.
      const threads = await this.rawOf(row, 'threads', 2, force)
      const c = { total: 0, open: 0, resolved: 0, other: 0, system: 0, deleted: 0 }
      for (const t of threads) {
        const comments = Array.isArray(t?.comments) ? t.comments : []
        if (t?.isDeleted === true || comments.length && comments.every((x: any) => x?.isDeleted === true)) { c.deleted++; continue }
        const type = String(t?.properties?.CodeReviewThreadType?.$value ?? '')
        if (SYSTEM_THREAD.test(type) || comments.length && comments.every((x: any) => x?.commentType === 'system')) { c.system++; continue }
        c.total++
        const status = String(t?.status ?? '')
        if (OPEN_THREAD.has(status)) c.open++; else if (RESOLVED_THREAD.has(status)) c.resolved++; else c.other++
      }
      return { data: c, partial: false }
    }
    if (part === 'changes') {
      // Files changed by the whole PR: the latest iteration compared with the merge base (iteration 0). No file content is read.
      const iterations = await this.rawOf(row, 'iterations', 2, force)
      const last = iterations.reduce((m: number, it: any) => Number.isSafeInteger(it?.id) && it.id > m ? it.id : m, 0)
      if (!last) return { data: { files: 0, kinds: {}, iterations: 0 }, partial: false }
      const kinds: Record<string, number> = {}
      // Not proven complete until TFS says there is no next page (a page cap or a non-advancing skip stays partial).
      let files = 0, skip = 0, partial = true
      for (let n = 0; n < 50; n++) {
        const res = await this.get(path + '/iterations/' + last + '/changes', { 'api-version': '5.0', '$top': '1000', '$skip': String(skip), '$compareTo': '0' }, signal, 2)
        const entries = res.body?.changeEntries
        if (!Array.isArray(entries)) throw new Error('變更清單格式不完整')
        for (const e of entries) {
          if (e?.item?.isFolder === true || e?.item?.gitObjectType === 'tree') continue
          files++
          // One kind per file ("edit, rename" is a rename): add / delete / rename / edit, anything else other.
          const types = String(e?.changeType ?? '').split(/\s*,\s*/), kind = ['add', 'delete', 'rename', 'edit'].find(k => types.includes(k)) || 'other'
          kinds[kind] = (kinds[kind] || 0) + 1
        }
        const next = Number(res.body?.nextSkip)
        if (!entries.length || !Number.isSafeInteger(next) || next <= 0) { partial = false; break }
        if (next <= skip) break
        skip = next
        if (skip >= EXTRA_LIMITS.changes) break
      }
      return { data: { files, kinds, iterations: iterations.length }, partial }
    }
    if (part === 'commits') {
      let count = 0, token = '', partial = false
      for (let n = 0; ; n++) {
        if (count >= EXTRA_LIMITS.commits) { partial = true; break }
        const res = await this.get(path + '/commits', { 'api-version': '5.0', '$top': '500', ...(token ? { continuationToken: token } : {}) }, signal, 2)
        if (!Array.isArray(res.body?.value)) throw new Error('Commit 清單格式不完整')
        count += res.body.value.length
        if (!res.token) break
        // A repeated token or an empty page that still has one: completeness cannot be confirmed.
        if (res.token === token || !res.body.value.length) { partial = true; break }
        token = res.token
      }
      return { data: { count }, partial }
    }
    if (part === 'workItems') {
      // Only work items TFS has actually linked to the PR; numbers in the title are never taken for links.
      const refs = await this.get(path + '/workitems', { 'api-version': '5.0' }, signal, 2)
      if (!Array.isArray(refs.body?.value)) throw new Error('Work Item 清單格式不完整')
      const ids = [...new Set<number>(refs.body.value.map((r: any) => Number(r?.id)).filter((n: number) => Number.isSafeInteger(n) && n > 0))]
      const shown = ids.slice(0, EXTRA_LIMITS.workItems), items: any[] = []
      let titleError = false
      for (let i = 0; i < shown.length; i += 100) {
        const batch = shown.slice(i, i + 100)
        let found = new Map<number, any>(), failed = false
        try {
          const res = await this.get('/_apis/wit/workitems', { ids: batch.join(','), fields: 'System.Title,System.WorkItemType,System.State,System.TeamProject', errorPolicy: 'omit', 'api-version': '5.0' }, signal, 2)
          if (!Array.isArray(res.body?.value)) throw new Error('Work Item 內容格式不完整')
          for (const w of res.body.value) if (Number.isSafeInteger(w?.id)) found.set(w.id, w)
        } catch (e) { if (signal.aborted) throw e; found = new Map(); failed = true; titleError = true }
        for (const id of batch) {
          const w = found.get(id), f = w?.fields || {}, project = String(f['System.TeamProject'] ?? '')
          // A failed title read is kept apart from "no permission or deleted" (the item is missing from a good answer).
          items.push({ id, title: w ? String(f['System.Title'] ?? '') : '', type: w ? String(f['System.WorkItemType'] ?? '') : '', state: w ? String(f['System.State'] ?? '') : '', readable: !!w, failed: !w && failed,
            web: getBase() + (project && !/[\/?#]/.test(project) ? '/' + encodeURIComponent(project) : '') + '/_workitems/edit/' + id })
        }
      }
      return { data: { total: ids.length, items, titleError }, partial: ids.length > shown.length }
    }
    // Policy evaluations (preview API since TFS 2018): build validation and the other branch policies of this PR.
    // The API pages with $top/$skip (no continuation token on TFS); a list is complete only when a short page ends it.
    const artifactId = this.artifacts.get(row.key) || 'vstfs:///CodeReview/CodeReviewId/' + row.projectId + '/' + row.id
    const top = 100, records: any[] = [], seen = new Set<string>()
    let partial = true
    for (let skip = 0; skip < EXTRA_LIMITS.policies;) {
      const res = await this.get('/' + row.projectId + '/_apis/policy/evaluations', { artifactId, '$top': String(top), '$skip': String(skip), 'api-version': '5.0-preview.1' }, signal, 2)
      if (!Array.isArray(res.body?.value)) throw new Error('分支原則格式不完整')
      const page = res.body.value
      let added = 0
      for (const e of page) {
        const id = String(e?.evaluationId ?? '')
        if (id && seen.has(id)) continue
        if (id) seen.add(id)
        records.push(e); added++
      }
      if (page.length < top) { partial = false; break }
      // TFS ignored $skip (the same records again): the rest cannot be read, so the list stays partial.
      if (!added) break
      skip += page.length
    }
    const items = records.map((e: any) => {
      const type = String(e?.configuration?.type?.id ?? '').toLowerCase(), build = type === BUILD_POLICY
      const name = String((build && e?.configuration?.settings?.displayName) || e?.configuration?.type?.displayName || '未命名原則')
      return { name, build, status: String(e?.status ?? 'unknown'), blocking: e?.configuration?.isBlocking === true, enabled: e?.configuration?.isEnabled !== false }
    }).filter((p: any) => p.enabled)
    return { data: { items }, partial }
  }
  /**
   * Which PRs of a panel's list still need a last-activity reading to sort by activity: every matching PR without a fresh
   * reading, best estimate first (an older reading or creation/close; ties: newer PR number), at most `limit`. PRs with a
   * fresh reading are never read again, so the limit goes to the PRs still missing. `requestId` must be the list's.
   */
  activityPlan(panel: string, limit: number, requestId?: string): { keys: string[]; total: number; known: number; missing: number } {
    const v = this.views.get(panel)
    if (!v) throw Object.assign(new Error('清單已過期，請重新整理。'), { code: 'conflict' })
    if (requestId && requestId !== v.requestId) throw Object.assign(new Error('清單已更新，舊的最後活動查詢取消。'), { code: 'conflict' })
    const rows = v.rows.filter(pr => matches(pr, v.query, v.me?.id ?? '', v.me?.groups ?? []))
    const missing: { key: string; t: number; id: number }[] = []
    for (const pr of rows) {
      const a = this.activityFor(pr.key)
      if (a?.fresh) continue
      missing.push({ key: pr.key, id: pr.id, t: Math.max(estimateOf(pr), a ? Date.parse(a.at) || 0 : 0) })
    }
    missing.sort((a, b) => b.t - a.t || b.id - a.id || (a.key < b.key ? -1 : 1))
    return { keys: missing.slice(0, Math.max(0, limit)).map(m => m.key), total: rows.length, known: rows.length - missing.length, missing: missing.length }
  }

  // ---- Upkeep -----------------------------------------------------------
  touch() { this.lastActivity = this.now() }
  setMode(mode: CacheMode) { this.mode = mode; this.store.setLimits(CACHE_LIMITS[mode]); this.activity.setMax(MODE_PROFILES[mode].activity) }
  /** Drop everything that is only there to be faster. Open lists keep their rows. */
  clearCaches() {
    // In-flight activity readings belong to the cleared generation and are not stored when they arrive.
    this.activityGen++
    this.store.clear(); this.store.resetStats(); this.projects.clear(); this.repos.clear(); this.activity.clear(); this.prRaw.clear(); this.extras.clear(); this.artifacts.clear(); this.people.clear(); this.contexts.clear(); clearInterned()
    this.swr = { hits: 0, misses: 0 }; this.aux = { hits: 0, misses: 0 }; this.quick = { calls: 0, hits: 0 }
  }
  /** Idle for IDLE_MS: free the cache and lists nobody looked at; called once a minute. */
  sweep() {
    const t = this.now()
    for (const [panel, v] of this.views) if (t - v.lastAccess > IDLE_MS && v.state !== 'loading') { v.controller.abort(); this.views.delete(panel) }
    if (t - this.lastActivity > IDLE_MS && (this.store.size || this.activity.size || this.repos.size)) { this.clearCaches(); return true }
    return false
  }
  /** Collection changed: cancel every read and forget everything read from the old one. */
  reset() {
    this.epoch++
    this.epochController.abort(); this.epochController = new AbortController()
    for (const f of this.fetches.values()) f.controller.abort()
    for (const v of this.views.values()) v.controller.abort()
    this.fetches.clear(); this.inflight.clear();
    const panels = [...this.views.keys()]
    this.views.clear(); this.clearCaches(); this.registry.clear(); this.lastSync = ''
    for (const panel of panels) this.deps.post?.('collection.changed', { base: getBase() }, panel)
  }
  diagnostics() {
    const rate = (h: number, m: number) => h + m ? Math.round(h / (h + m) * 100) : null
    let held = 0
    const unique = new Set<string>()
    for (const v of this.views.values()) { held += v.rows.length; for (const pr of v.rows) unique.add(pr.key) }
    let reading = 0, readingRows = 0
    for (const f of this.fetches.values()) if (f.state === 'loading') { reading++; readingRows += f.rows.length }
    const mem = process.memoryUsage(), p = this.profile
    return {
      epoch: this.epoch, mode: this.mode, lastSync: this.lastSync, lastPlan: this.lastPlan, idleMinutes: Math.floor((this.now() - this.lastActivity) / 60000),
      profile: { pageSize: p.pageSize, concurrency: p.concurrency, retainRange: p.retainRange },
      activityGen: this.activityGen, cache: { entries: this.store.size, bytes: this.store.bytes, maxEntries: this.store.limits.entries, maxBytes: this.store.limits.bytes, swrHitRate: rate(this.swr.hits, this.swr.misses), swrHits: this.swr.hits, swrMisses: this.swr.misses, auxHitRate: rate(this.aux.hits, this.aux.misses), projects: this.projects.size, repos: this.repos.size, activity: this.activity.size, interned: internedSize(), quickIdCalls: this.quick.calls, quickIdHits: this.quick.hits },
      api: this.metrics.snapshot(),
      lists: { open: this.views.size, rowsHeld: held, uniqueRows: unique.size, readsInFlight: reading, readRows: readingRows, liveRows: this.registry.size },
      memory: { heapUsedMiB: Math.round(mem.heapUsed / 1048576 * 10) / 10, rssMiB: Math.round(mem.rss / 1048576 * 10) / 10 },
      errors: [...this.errors].reverse(),
    }
  }
}

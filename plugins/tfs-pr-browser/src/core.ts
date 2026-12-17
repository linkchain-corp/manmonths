
/** Setting key for the TFS collection URL, e.g. https://tfs.example.com/tfs/DefaultCollection */
export const BASE_SETTING = 'tfsCollectionUrl'
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** Normalizes a collection URL: https only, no credentials, query or hash, no trailing slash. Empty stays empty. */
export function parseBase(value: unknown): string {
  const text = String(value ?? '').trim()
  if (!text) return ''
  let u: URL
  try { u = new URL(text) } catch { throw new Error('TFS Collection 網址格式不正確') }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) throw new Error('TFS Collection 網址必須是 https，且不可含帳密、查詢字串或 #')
  const path = u.pathname.replace(/\/+$/, '')
  if (/[\s"'`<>]/.test(path)) throw new Error('TFS Collection 網址含不允許的字元')
  return u.origin + path
}
let base = ''
export const getBase = () => base
export function setBase(value: unknown): string { base = parseBase(value); return base }
export function requireBase(): string {
  if (!base) throw new Error('尚未設定 TFS Collection 網址：請到 Orca 設定 → 外掛「TFS PR 清單」填入（例如 https://tfs.example.com/tfs/DefaultCollection）。')
  return base
}
/** PR web URL under the given collection; returns the PR id or null. */
export function prIdOf(url: string, collection: string = base): string | null {
  if (!collection) return null
  const m = new RegExp('^' + escapeRe(collection) + '/[^\\s"\'`<>]+/pullrequest/(\\d+)$').exec(url)
  return m ? m[1] : null
}
export function isReviewText(text: string, collection: string = base): boolean {
  return !!collection && new RegExp('^' + escapeRe(collection) + '/[^\\s]+ 請審核$').test(text)
}
export const lower = (value: unknown) => String(value ?? '').toLocaleLowerCase()
export const identityKey = (value: unknown) => lower(value).trim()
/** TFS ids (projects, repositories, identities) are GUIDs; anything else is refused before it reaches a URL. */
export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Many rows share the same project, repository, person, status and target-branch strings; keep one copy of each.
// Values that are unique per PR (title, source branch, commit, dates) are never pooled: they would only grow the pool.
const interned = new Map<string, string>()
export const INTERN_MAX = 8000
export function intern(value: unknown): string {
  const s = String(value ?? '')
  if (s.length > 200) return s
  const hit = interned.get(s); if (hit !== undefined) return hit
  if (interned.size >= INTERN_MAX) interned.clear()
  interned.set(s, s); return s
}
export const clearInterned = () => { interned.clear(); people.clear() }
export const internedSize = () => interned.size

export type Person = { id: string; name: string; account: string }
export type Project = { id: string; name: string; description: string }
export type Repo = { id: string; name: string; projectId: string; remoteUrl?: string; sshUrl?: string }
export type Reviewer = { id: string; vote: number; group: boolean }
/**
 * One PR as the list needs it: only the fields shown, filtered, sorted or sent to the Bot.
 * `at` is when this copy was read from TFS (worker clock); an older read never overwrites a newer one.
 */
export type PR = { key: string; collection: string; id: number; projectId: string; project: string; projectName: string; repoId: string; repo: string; title: string; creator: Person; status: string; draft: boolean; created: string; closed: string; source: string; target: string; web: string; reviewers: Reviewer[]; sourceCommit: string; targetCommit: string; at: number; autoComplete?: boolean }
export type Scope = 'all' | 'mine' | 'review'
/** One TFS PR status; `Status` adds the legacy single-select `all`. */
export type StatusOne = 'active' | 'completed' | 'abandoned'
export type Status = StatusOne | 'all'
export const STATUSES: readonly StatusOne[] = ['active', 'completed', 'abandoned']
/**
 * One search. v0.5.1: projects, repositories, statuses and creators are sets (OR inside a field, AND between fields);
 * an empty set does not restrict that field. Every set is deduplicated and sorted (statuses in their fixed order), and
 * choosing every status is the same as choosing none, so equal searches always have the same key.
 * Repository and identity ids are GUIDs, never display names.
 */
export type Query = { text: string; projects: string[]; repos: string[]; creators: string[]; statuses: StatusOne[]; scope: Scope; targets?: string[] }
export const defaultQuery: Query = { text: '', projects: [], repos: [], creators: [], statuses: ['active'], scope: 'all' }
/** Upper bound of each chosen set; a larger choice is refused (never cut silently). */
export const MAX_CHOICES = 300
function idsOf(list: unknown, single: unknown, label: string): string[] {
  const raw = Array.isArray(list) ? list : single === undefined || single === null || single === '' ? [] : [single]
  const out = new Set<string>()
  for (const v of raw) {
    const id = identityKey(v)
    if (!id) continue
    if (!GUID.test(id)) throw new Error('無效的' + label + ' ID')
    out.add(id)
  }
  if (out.size > MAX_CHOICES) throw new Error(label + '最多可選 ' + MAX_CHOICES + ' 個')
  return [...out].sort()
}
/** Statuses of a query: the v0.5.1 `statuses` list, else the legacy single `status` (missing: active; `all`: none). */
export function statusesOf(list: unknown, single: unknown): StatusOne[] {
  if (Array.isArray(list)) {
    const set = new Set<string>()
    for (const v of list) { if (v === 'all') return []; if (!(STATUSES as readonly string[]).includes(v)) throw new Error('無效的查詢範圍'); set.add(v) }
    const out = STATUSES.filter(s => set.has(s))
    return out.length === STATUSES.length ? [] : out
  }
  const status = single ?? 'active'
  if (status === 'all') return []
  if (!(STATUSES as readonly string[]).includes(status as string)) throw new Error('無效的查詢範圍')
  return [status as StatusOne]
}
/** Normalizes a query from the panel. Accepts the v0.5.1 sets and the older single `project`/`repo`/`creator`/`status`. */
export function queryOf(input: any): Query {
  if (!input || typeof input !== 'object') return { ...defaultQuery, statuses: [...defaultQuery.statuses] }
  const scope = input.scope ?? 'all'
  if (!['all', 'mine', 'review'].includes(scope)) throw new Error('無效的查詢範圍')
  const statuses = statusesOf(input.statuses, input.status)
  const projects = idsOf(input.projects, input.project, '專案'), repos = idsOf(input.repos, input.repo, '存放庫'), creators = idsOf(input.creators, input.creator, '建立者')
  // The single-select API always named the project of a repository.
  if (!Array.isArray(input.repos) && input.repo && !Array.isArray(input.projects) && !input.project) throw new Error('指定存放庫時必須同時指定專案')
  const targets = Array.isArray(input.targets) ? [...new Set<string>(input.targets.map(lower).filter((x: string) => GUID.test(x)))].sort().slice(0, 300) : undefined
  return { text: String(input.text ?? '').slice(0, 500), projects, repos, creators, statuses, scope, ...(targets ? { targets } : {}) }
}
/** A stable text of the TFS range of a query (sets already sorted): the same choice in any order gives the same key. */
export function rangeKey(q: Pick<Query, 'projects' | 'repos' | 'statuses' | 'creators' | 'targets'>): string {
  return [q.projects.join(',') || '*', q.repos.join(',') || '*', q.statuses.join(',') || 'all', q.creators.join(',') || '*', q.targets ? q.targets.join(',') : '*'].join('|')
}
export function person(raw: any): Person { return { id: identityKey(raw?.id), name: String(raw?.displayName ?? raw?.customDisplayName ?? raw?.providerDisplayName ?? '未知使用者'), account: String(raw?.uniqueName ?? '帳號未提供') } }
const people = new Map<string, Person>()
function sharedPerson(raw: any): Person {
  const p = person(raw), hit = people.get(p.id)
  if (hit && hit.name === p.name && hit.account === p.account) return hit
  const shared = { id: intern(p.id), name: intern(p.name), account: intern(p.account) }
  if (people.size > 5000) people.clear()
  people.set(shared.id, shared); return shared
}
export const prKey = (collection: string, projectId: string, repoId: string, id: number) => [lower(collection), lower(projectId), lower(repoId), id].join('|')
export function normalize(raw: any, project: Project, collection: string, at = Date.now()): PR {
  const BASE = requireBase()
  if (!raw?.repository?.id || !Number.isSafeInteger(raw.pullRequestId) || !raw.createdBy?.id) throw new Error('TFS PR 欄位不完整')
  const repoId = lower(raw.repository.id), projectId = lower(raw.repository.project?.id || project.id)
  const fallback = BASE + '/' + encodeURIComponent(projectId) + '/_git/' + encodeURIComponent(repoId) + '/pullrequest/' + raw.pullRequestId
  let web = fallback
  try { const u = new URL(raw._links?.web?.href); if (u.origin === new URL(BASE).origin && u.pathname.startsWith(new URL(BASE).pathname + '/') && !u.pathname.includes('/_apis/') && u.pathname.includes('/pullrequest/')) web = u.href } catch {}
  const commit = String(raw.lastMergeSourceCommit?.commitId ?? ''), targetCommit = String(raw.lastMergeTargetCommit?.commitId ?? '')
  return {
    key: prKey(collection, projectId, repoId, raw.pullRequestId), collection: intern(lower(collection)), id: raw.pullRequestId,
    projectId: intern(projectId), project: intern(project.name), projectName: intern(project.description),
    repoId: intern(repoId), repo: intern(raw.repository.name ?? repoId), title: String(raw.title ?? ''), creator: sharedPerson(raw.createdBy),
    status: intern(raw.status), draft: raw.isDraft === true, created: String(raw.creationDate ?? ''), closed: String(raw.closedDate ?? ''),
    source: String(raw.sourceRefName ?? ''), target: intern(raw.targetRefName ?? ''), web,
    reviewers: (raw.reviewers || []).map((r: any) => ({ id: intern(identityKey(r.id)), vote: Number(r.vote ?? 0), group: !!r.isContainer })),
    sourceCommit: /^[0-9a-f]{40}$/i.test(commit) ? commit.toLowerCase() : '', targetCommit: /^[0-9a-f]{40}$/i.test(targetCommit) ? targetCommit.toLowerCase() : '', at,
    // v0.10.0: auto-complete as the list read it (only hides the approval button; the approval check reads the PR again).
    ...(raw.autoCompleteSetBy?.id ? { autoComplete: true } : {}),
  }
}
export const wordsOf = (text: string) => lower(text).trim().split(/\s+/).filter(Boolean)
/** `#123` means exactly PR 123; any other word is a substring of project, repository, title, creator or PR number. */
export const EXACT_ID = /^#(\d{1,10})$/
/** The PR number a search is about when it is nothing but a number (`12345` or `#12345`). */
export function idSearchOf(text: string): number | null {
  const m = /^#?(\d{1,10})$/.exec(String(text ?? '').trim())
  const n = m ? Number(m[1]) : NaN
  return Number.isSafeInteger(n) && n > 0 ? n : null
}
/**
 * v0.5.3: the display alias of a project (UI only), so a search finds a PR by its project's alias as well as by the
 * TFS name. Set by the worker from the stored layout; never used for a TFS call, a key or the Bot.
 */
let projectAlias: (projectId: string) => string = () => ''
export function setAliasLookup(lookup: (projectId: string) => string) { projectAlias = lookup }
export function textMatches(pr: PR, text: string): boolean {
  const words = wordsOf(text)
  if (!words.length) return true
  const haystack = lower(pr.project + ' ' + pr.projectName + ' ' + projectAlias(pr.projectId) + ' ' + pr.repo + ' ' + pr.title + ' ' + pr.creator.name + ' ' + pr.creator.account + ' ' + pr.id)
  return words.every(word => { const exact = EXACT_ID.exec(word); return exact ? pr.id === Number(exact[1]) : haystack.includes(word) })
}
/**
 * True when every PR matching `next` also matches `prev` (same TFS range assumed), so a read that kept
 * only `prev`'s matches can answer `next`: the same or narrower scope, and every old word still required.
 */
export function refines(prev: Pick<Query, 'text' | 'scope'>, next: Pick<Query, 'text' | 'scope'>): boolean {
  if (prev.scope !== 'all' && prev.scope !== next.scope) return false
  const nextWords = wordsOf(next.text)
  return wordsOf(prev.text).every(w => EXACT_ID.test(w) ? nextWords.includes(w) : nextWords.some(n => !EXACT_ID.test(n) && n.includes(w)))
}
/** Pending review applies only to active, published PRs, including direct and group assignments. */
export function pending(pr: PR, ids: string[]): boolean { if (pr.status !== 'active' || pr.draft) return false; const set = new Set(ids.map(identityKey)); return pr.reviewers.some(r => set.has(r.id) && (r.vote === 0 || r.vote === -5)) }
/** The range part of a query: projects, repositories, statuses and creators (each an OR set; fields AND). Text and scope are local. */
export function inServerScope(pr: PR, q: Pick<Query, 'projects' | 'repos' | 'statuses' | 'creators' | 'targets'>): boolean {
  return (!q.targets || q.targets.includes(pr.repoId)) && (!q.projects.length || q.projects.includes(pr.projectId)) && (!q.repos.length || q.repos.includes(pr.repoId))
    && (!q.statuses.length || (q.statuses as string[]).includes(pr.status)) && (!q.creators.length || q.creators.includes(pr.creator.id))
}
export function matches(pr: PR, q: Query, me: string, ids: string[]): boolean {
  return inServerScope(pr, q) && (q.scope === 'all' || q.scope === 'mine' && !!me && pr.creator.id === identityKey(me) || q.scope === 'review' && !!me && pending(pr, ids)) && textMatches(pr, q.text)
}
export function creators(rows: Iterable<PR>): Person[] { const map = new Map<string, Person>(); for (const row of rows) if (row.creator.id) map.set(row.creator.id, row.creator); return [...map.values()].sort((a, b) => (a.name + a.account).localeCompare(b.name + b.account, 'zh-Hant')) }
export function reviewText(pr: Pick<PR, 'web'>): string { return pr.web + ' 請審核' }
/**
 * Where a last-activity time came from: the TFS field it was read from, never a guessed user action
 * (a thread update is not called a comment, a vote or a push).
 */
export type ActivitySource = 'pr-created' | 'pr-closed' | 'iteration-created' | 'iteration-updated' | 'thread-published' | 'thread-updated' | 'comment-published' | 'comment-updated'
export const ACTIVITY_SOURCES: readonly ActivitySource[] = ['pr-created', 'pr-closed', 'iteration-created', 'iteration-updated', 'thread-published', 'thread-updated', 'comment-published', 'comment-updated']
/** The latest valid time and its source; `kind` is the thread type TFS wrote (e.g. VoteUpdate), shown as sent. */
export type Activity = { at: string; source: ActivitySource | ''; kind: string }
/**
 * A TFS time worth comparing: an ISO text Date.parse accepts (TFS sends up to 7 fraction digits) after 1970.
 * TFS writes `0001-01-01T00:00:00` for an unset date; that and anything unparsable is ignored.
 */
export function activityTime(value: unknown): number {
  if (typeof value !== 'string' || !value) return 0
  const t = Date.parse(value)
  return Number.isFinite(t) && t > 0 ? t : 0
}
/**
 * Last TFS activity of a PR: the latest of PR creation/close, iteration created/updated, thread published/updated and
 * comment published/updated. Times of this plugin (sync, Bot review, cache writes) never take part. On equal times the
 * more specific source wins: a comment over its thread, and a publish over an update of the same time (TFS writes
 * lastUpdatedDate = publishedDate for a new comment, so that is not called an update).
 */
const TIE: Record<ActivitySource, number> = { 'comment-published': 8, 'comment-updated': 7, 'thread-published': 6, 'thread-updated': 5, 'iteration-created': 4, 'iteration-updated': 3, 'pr-closed': 2, 'pr-created': 1 }
export function activityOf(pr: Pick<PR, 'created' | 'closed'>, iterations: any[], threads: any[]): Activity {
  let best: Activity = { at: '', source: '', kind: '' }, bestT = 0
  const take = (value: unknown, source: ActivitySource, kind = '') => {
    const t = activityTime(value)
    if (t && (t > bestT || t === bestT && TIE[source] > (best.source ? TIE[best.source] : 0))) { bestT = t; best = { at: value as string, source, kind } }
  }
  take(pr.created, 'pr-created'); take(pr.closed, 'pr-closed')
  for (const x of Array.isArray(iterations) ? iterations : []) { take(x?.createdDate, 'iteration-created'); take(x?.updatedDate, 'iteration-updated') }
  for (const x of Array.isArray(threads) ? threads : []) {
    const kind = String(x?.properties?.CodeReviewThreadType?.$value ?? '').slice(0, 60)
    take(x?.publishedDate, 'thread-published', kind); take(x?.lastUpdatedDate, 'thread-updated', kind)
    for (const c of Array.isArray(x?.comments) ? x.comments : []) { take(c?.publishedDate, 'comment-published', kind); take(c?.lastUpdatedDate, 'comment-updated', kind) }
  }
  return best
}
export function latestActivity(pr: Pick<PR, 'created' | 'closed'>, iterations: any[], threads: any[]): string { return activityOf(pr, iterations, threads).at }
/** Bounded concurrency with priorities: a higher number runs first. */
export class Gate {
  private active = 0
  private queue: { run: () => void; priority: number; seq: number }[] = []
  private seq = 0
  constructor(private max = 4) {}
  get running() { return this.active }
  get waiting() { return this.queue.length }
  run<T>(action: () => Promise<T>, priority = 0): Promise<T> {
    return new Promise((resolve, reject) => {
      const run = () => { this.active++; action().then(resolve, reject).finally(() => { this.active--; this.next() }) }
      this.queue.push({ run, priority, seq: this.seq++ })
      this.queue.sort((a, b) => b.priority - a.priority || a.seq - b.seq)
      this.next()
    })
  }
  private next() { if (this.active < this.max) { const task = this.queue.shift(); task?.run() } }
}
export type JsonGet = (path: string, params: Record<string, string>, signal: AbortSignal, priority?: number) => Promise<{ body: any; token: string }>
export const PR_PAGE = 1000
/**
 * Reads every page. PRs are read until an empty page, because a server may return fewer rows
 * than asked for (security trimming or a size clamp) even when more exist.
 */
export async function pages(get: JsonGet, path: string, params: Record<string, string>, signal: AbortSignal, onPage: (rows: any[]) => void, mode: 'projects' | 'prs', size = mode === 'prs' ? PR_PAGE : 100, priority = 0): Promise<void> {
  let skip = 0, token = '', previousToken = ''; const seen = new Set<string>()
  for (let page = 0; page < 10000; page++) {
    signal.throwIfAborted()
    const result = await get(path, { ...params, '$top': String(size), ...(token ? { continuationToken: token } : { '$skip': String(skip) }) }, signal, priority)
    if (!Array.isArray(result.body?.value)) throw new Error('TFS 回應不是完整清單格式')
    const rows = result.body.value
    if (!rows.length) { if (result.token) throw new Error('空分頁仍帶 continuation token，無法確認完整性'); return }
    const stamp = rows.length + ':' + String(rows[0]?.id ?? rows[0]?.pullRequestId) + ':' + String(rows[rows.length - 1]?.id ?? rows[rows.length - 1]?.pullRequestId)
    if (seen.has(stamp)) throw new Error('TFS 重複分頁，停止以避免誤判全量')
    seen.add(stamp); onPage(rows); skip += rows.length
    if (mode === 'projects' && result.token) { previousToken = token; token = result.token; if (token === previousToken) throw new Error('重複 continuation token') }
    else { token = ''; if (mode === 'projects' && rows.length < size) return }
  }
  throw new Error('分頁超過安全上限，未完成')
}

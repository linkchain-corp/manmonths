import { matches, pending, GUID, activityTime, type PR, type Query } from './core'
import type { LayoutView } from './layout'

/** `tree`: project → repository → PR (default); `project`: projects only; `none`: one mixed list. */
export type GroupMode = 'tree' | 'project' | 'none'
/** v0.3.0 had a flat `repo` grouping; it becomes the project → repository tree. */
export const groupModeOf = (value: unknown): GroupMode => value === 'project' || value === 'none' ? value : 'tree'
/** v0.5.2: PR number sorting is no longer offered; a stored or sent `id` sort reads as `created` (same direction). */
export type SortKey = 'created' | 'updated' | 'title'
/**
 * v0.8.2 group order, apart from the PR sort: `custom` keeps the custom (drag) order, or the default order without one;
 * the others order projects and repositories automatically and never change the saved custom order.
 */
export type GroupSort = 'custom' | 'activity-desc' | 'activity-asc' | 'name-asc' | 'name-desc'
export const GROUP_SORTS: readonly GroupSort[] = ['custom', 'activity-desc', 'activity-asc', 'name-asc', 'name-desc']
export const groupSortOf = (value: unknown): GroupSort => GROUP_SORTS.includes(value as GroupSort) ? value as GroupSort : 'custom'
/** `onlyNew` (v0.8.3): only PRs shown as NEW; a local filter of the list (no TFS read, sort and grouping unchanged). */
export type PageOptions = { groupMode: GroupMode; groupSort: GroupSort; sort: SortKey; desc: boolean; pageSize: 25 | 50 | 100; page: number; collapsed: string[]; pinned: string[]; onlyNew: boolean }
export const defaultPage: PageOptions = { groupMode: 'tree', groupSort: 'custom', sort: 'created', desc: true, pageSize: 25, page: 0, collapsed: [], pinned: [], onlyNew: false }
export const GROUP_KEY = /^(p:[0-9a-f-]{36}|r:[0-9a-f-]{36}\/[0-9a-f-]{36})$/
export function pageOptionsOf(input: any): PageOptions {
  const o = input && typeof input === 'object' ? input : {}
  return {
    groupMode: groupModeOf(o.groupMode),
    groupSort: groupSortOf(o.groupSort),
    sort: ['created', 'updated', 'title'].includes(o.sort) ? o.sort : 'created',
    desc: o.desc !== false,
    pageSize: [25, 50, 100].includes(Number(o.pageSize)) ? Number(o.pageSize) as 25 | 50 | 100 : 25,
    page: Math.max(0, Math.min(100000, Math.floor(Number(o.page) || 0))),
    collapsed: Array.isArray(o.collapsed) ? o.collapsed.slice(0, 2000).map(String).filter((k: string) => GROUP_KEY.test(k)) : [],
    pinned: Array.isArray(o.pinned) ? o.pinned.slice(0, 50).map(String).filter((k: string) => GUID.test(k)).map((k: string) => k.toLowerCase()) : [],
    onlyNew: o.onlyNew === true,
  }
}
/**
 * What the panel draws for one PR. Reviewer ids stay in the worker. `updated` is the last TFS activity known for this PR
 * (empty: not read yet), `updatedSource` the TFS field it came from, `updatedKind` the thread type TFS wrote, if any,
 * and `updatedFresh` whether that reading is current (false: an older reading, to be read again on demand).
 */
export type RowDto = { key: string; id: number; projectId: string; project: string; projectName: string; repoId: string; repo: string; title: string; creator: { id: string; name: string; account: string }; status: string; draft: boolean; created: string; closed: string; source: string; target: string; web: string; sourceCommit: string; targetCommit: string; reviewers: number; approvals: number; rejections: number; waitingMe: boolean; autoComplete: boolean; myVote: number | null; updated: string; updatedSource: string; updatedKind: string; updatedFresh: boolean; stale: boolean; isNew: boolean }
/**
 * Last activity the worker holds for a PR. `fresh`: read within the activity lifetime for the PR's current commits and
 * status; otherwise it is an older reading, still a true lower bound (TFS activity only moves forward), used to estimate.
 */
export type RowActivity = { at: string; source: string; kind: string; fresh: boolean }
/**
 * A group header. `count` and `visible` are its full query count; `shown` is the PR count
 * assigned to this page, including collapsed descendants. Collapse affects rendering only.
 * `continued` marks a group whose PR range started on an earlier page. A `combined` header
 * names project and repository on one line (tree mode with one repository chosen).
 */
/** `fresh` (v0.8.3): PRs of the group shown as NEW (unread), all pages, collapsed or not. */
export type GroupDto = { key: string; level: 'project' | 'repo'; label: string; sub: string; project: string; projectId: string; repoId: string; count: number; shown: number; visible: number; repos: number; collapsed: boolean; continued: boolean; combined: boolean; latest: string; fresh: number }
export type Item = { type: 'group'; group: GroupDto } | { type: 'row'; row: RowDto; group: string; depth: number }
/**
 * `present`: every project id and `projectId/repositoryId` of the complete matching result (all pages, any grouping),
 * so the management page can say which ones the current list does not show (never "no PRs").
 */
/** `newTotal` (v0.8.3): PRs shown as NEW among every PR matching the search and filters (with or without `onlyNew`). */
export type PageResult = { newTotal: number; onlyNew: boolean; total: number; groups: number; projects: number; repos: number; present: { projects: string[]; repos: string[] }; groupKeys: string[]; page: number; pages: number; pageSize: number; pageCount: number; items: Item[]; activityMissing: number; groupMode: GroupMode; groupSort: GroupSort; sort: SortKey }

export const projectKey = (projectId: string) => 'p:' + projectId
export const repoKey = (projectId: string, repoId: string) => 'r:' + projectId + '/' + repoId
export function rowDto(pr: PR, me: string, groups: string[], updated: string, stale: boolean, source = '', kind = '', fresh = false, isNew = false): RowDto {
  let approvals = 0, rejections = 0
  for (const r of pr.reviewers) { if (r.vote >= 5) approvals++; else if (r.vote <= -5) rejections++ }
  return { key: pr.key, id: pr.id, projectId: pr.projectId, project: pr.project, projectName: pr.projectName, repoId: pr.repoId, repo: pr.repo, title: pr.title, creator: pr.creator, status: pr.status, draft: pr.draft, created: pr.created, closed: pr.closed, source: pr.source, target: pr.target, web: pr.web, sourceCommit: pr.sourceCommit, targetCommit: pr.targetCommit, reviewers: pr.reviewers.filter(r => !r.group).length, approvals, rejections, waitingMe: !!me && pending(pr, groups), autoComplete: pr.autoComplete === true, myVote: me ? pr.reviewers.find(r => r.id === me && !r.group)?.vote ?? null : null, updated, updatedSource: updated ? source : '', updatedKind: updated ? kind : '', updatedFresh: !!updated && fresh, stale, isNew }
}
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
export const collate = (a: string, b: string) => collator.compare(a, b)
const time = activityTime
/** Estimated last activity without a reading: the later of creation and close (always a true lower bound). */
export const estimateOf = (pr: Pick<PR, 'created' | 'closed'>) => Math.max(time(pr.created), time(pr.closed))

type Node = { key: string; level: 'project' | 'repo'; label: string; sub: string; project: string; projectId: string; repoId: string; combined: boolean; rows: PR[]; children: Node[]; count: number; start: number; end: number; latest: number; name: string; fresh: number }
const newNode = (key: string, level: 'project' | 'repo', pr: PR, combined = false): Node => level === 'project'
  ? { key, level, label: pr.project, sub: pr.projectName !== pr.project ? pr.projectName : '', project: pr.project, projectId: pr.projectId, repoId: '', combined, rows: [], children: [], count: 0, start: 0, end: 0, latest: 0, name: '', fresh: 0 }
  : { key, level, label: pr.repo, sub: '', project: pr.project, projectId: pr.projectId, repoId: pr.repoId, combined, rows: [], children: [], count: 0, start: 0, end: 0, latest: 0, name: '', fresh: 0 }

/**
 * Filters, sorts, groups and pages one list.
 *
 * Group order and PR order are separate (v0.5.3). Groups: projects in the custom project order when one exists
 * (`order`), else favourite projects first, then by name; repositories in their project's custom order when one
 * exists, else by name. Items a custom order does not hold yet follow it in the default order. The PR sort (creation,
 * last activity, title) orders only the PRs inside each group, so new PRs or activity never move a group. The mixed list
 * (`none`) has no groups: every PR by the chosen sort. Ties: newer PR number first, then the PR key.
 *
 * v0.8.2 group sort (`opts.groupSort`, ignored by the mixed list): `custom` is the order above. Otherwise projects and
 * repositories are ordered by their latest PR activity among the matching PRs (a reading or, without one, the later of
 * creation and close) or by their shown name (project alias, else code; repository name), each level on its own, with
 * the custom/default order as the stable tie-break. The custom order itself is only read, never changed.
 *
 * A PR without a fresh activity reading counts as `activityMissing` and sorts by its best estimate: an older reading or
 * creation/close. The latest activity of each group (all pages, collapsed or not) is still reported for its tooltip.
 *
 * Paging counts every matching PR before collapse is applied. Headers and collapsed state never
 * consume or remove slots. Groups intersecting a page repeat their headers as `continued`.
 */
export function buildPage(rows: Iterable<PR>, q: Query, me: string, ids: string[], opts: PageOptions, activity: (key: string) => RowActivity | undefined, stale: (key: string) => boolean, order?: LayoutView, isNew?: (pr: PR) => boolean): PageResult {
  // v0.8.3: NEW is decided once per PR (the worker's tracker); `onlyNew` filters after the search, never re-sorts.
  const matched: PR[] = [], fresh = new Set<string>()
  for (const pr of rows) {
    if (!matches(pr, q, me, ids)) continue
    const n = !!isNew && isNew(pr)
    if (n) fresh.add(pr.key)
    if (opts.onlyNew && !n) continue
    matched.push(pr)
  }
  let activityMissing = 0
  const mode = opts.groupMode, combined = mode === 'tree' && q.repos.length === 1
  const groupSort = mode === 'none' ? 'custom' : opts.groupSort
  const groupByActivity = groupSort === 'activity-desc' || groupSort === 'activity-asc'
  const byActivity = opts.sort === 'updated'
  const activityOf = (pr: PR) => {
    const a = activity(pr.key)
    if (!a?.fresh) activityMissing++
    // A reading is never replaced by an older estimate: the later of both is used.
    return Math.max(estimateOf(pr), a ? time(a.at) : 0)
  }
  const sortValue = (pr: PR, act: number): number | string => opts.sort === 'title' ? pr.title.toLocaleLowerCase() : byActivity ? act : time(pr.created)
  const keyed = matched.map(pr => { const act = byActivity || groupByActivity ? activityOf(pr) : 0; return { pr, act, v: sortValue(pr, act) } })
  const dir = opts.desc ? -1 : 1
  keyed.sort((a, b) => (a.v < b.v ? -1 : a.v > b.v ? 1 : 0) * dir || (b.pr.id - a.pr.id) || (a.pr.key < b.pr.key ? -1 : a.pr.key > b.pr.key ? 1 : 0))

  // Build the group tree (rows keep the sorted order inside each group).
  const top: Node[] = [], byKey = new Map<string, Node>()
  const nodeOf = (key: string, level: 'project' | 'repo', pr: PR, parent: Node[] | null, isCombined = false) => {
    let n = byKey.get(key)
    if (!n) { n = newNode(key, level, pr, isCombined); byKey.set(key, n); (parent ?? top).push(n) }
    return n
  }
  const projects = new Set<string>(), repos = new Set<string>()
  for (const { pr, act } of keyed) {
    projects.add(pr.projectId); repos.add(pr.projectId + '/' + pr.repoId)
    const t = act
    let leaf: Node
    if (mode === 'none') leaf = nodeOf('all', 'project', pr, null)
    else if (mode === 'project') leaf = nodeOf(projectKey(pr.projectId), 'project', pr, null)
    else if (combined) leaf = nodeOf(repoKey(pr.projectId, pr.repoId), 'repo', pr, null, true)
    else { const p = nodeOf(projectKey(pr.projectId), 'project', pr, null); p.count++; if (t > p.latest) p.latest = t; if (fresh.has(pr.key)) p.fresh++; leaf = nodeOf(repoKey(pr.projectId, pr.repoId), 'repo', pr, p.children) }
    leaf.rows.push(pr); leaf.count++; if (t > leaf.latest) leaf.latest = t; if (fresh.has(pr.key)) leaf.fresh++
  }
  const pinned = new Map(opts.pinned.map((id, i) => [id, i]))
  // A custom order ranks first (listed items in its order), then the default order; never the PR sort.
  const ranked = (ra: number | undefined, rb: number | undefined) => ra !== undefined && rb !== undefined ? ra - rb : ra !== undefined ? -1 : rb !== undefined ? 1 : 0
  const customProjects = !!order?.customProjects
  const defaultProject = (a: Node, b: Node) => (customProjects ? 0 : (pinned.has(a.projectId) ? 0 : 1) - (pinned.has(b.projectId) ? 0 : 1)) || collate(a.project, b.project) || a.projectId.localeCompare(b.projectId)
  const byProject = (a: Node, b: Node) => (customProjects ? ranked(order!.projectRank(a.projectId), order!.projectRank(b.projectId)) : 0) || defaultProject(a, b)
  const byRepo = (a: Node, b: Node) => (order && a.projectId === b.projectId && order.customRepos(a.projectId) ? ranked(order.repoRank(a.projectId, a.repoId), order.repoRank(b.projectId, b.repoId)) : 0) || collate(a.label, b.label) || a.repoId.localeCompare(b.repoId)
  // v0.8.2: an automatic group sort comes first; the custom/default order stays as its stable tie-break.
  for (const n of byKey.values()) n.name = n.level === 'project' || n.combined ? (order?.alias(n.projectId) || n.project) : n.label
  const nameOf = (n: Node, level: 'project' | 'repo') => level === 'repo' ? n.label : n.name
  const auto = (level: 'project' | 'repo') => (a: Node, b: Node) => {
    if (groupByActivity) return (a.latest - b.latest) * (groupSort === 'activity-desc' ? -1 : 1)
    if (groupSort === 'name-asc' || groupSort === 'name-desc') return collate(nameOf(a, level), nameOf(b, level)) * (groupSort === 'name-desc' ? -1 : 1)
    return 0
  }
  const projectAuto = auto('project'), repoAuto = auto('repo')
  const projectOrder = (a: Node, b: Node) => projectAuto(a, b) || byProject(a, b)
  const repoOrder = (a: Node, b: Node) => repoAuto(a, b) || byRepo(a, b)
  top.sort(combined ? (a, b) => projectOrder(a, b) || byRepo(a, b) : projectOrder)
  for (const n of top) n.children.sort(repoOrder)

  // Assign stable positions to the complete ordered result, before applying presentation state.
  const collapsed = mode === 'none' ? new Set<string>() : new Set(opts.collapsed)
  let index = 0
  const layout = (n: Node) => {
    n.start = index
    if (n.children.length) for (const c of n.children) layout(c)
    else index += n.rows.length
    n.end = index
  }
  for (const n of top) layout(n)
  const size = opts.pageSize, total = matched.length
  const pages = Math.max(1, Math.ceil(total / size))
  const page = Math.min(opts.page, pages - 1), from = page * size, to = Math.min(from + size, total)
  const pageCount = to - from
  const header = (n: Node, isCollapsed: boolean, continued: boolean, shown: number): Item => ({ type: 'group', group: { key: n.key, level: n.level, label: n.label, sub: n.sub, project: n.project, projectId: n.projectId, repoId: n.repoId, count: n.count, shown, visible: n.end - n.start, repos: n.children.length, collapsed: isCollapsed, continued, combined: n.combined, latest: (byActivity || groupByActivity) && n.latest ? new Date(n.latest).toISOString() : '', fresh: n.fresh } })
  const depth = mode === 'none' ? 0 : mode === 'tree' && !combined ? 2 : 1
  const emit = (n: Node): Item[] => {
    const lo = Math.max(n.start, from), hi = Math.min(n.end, to)
    if (lo >= hi) return []
    if (collapsed.has(n.key)) return [header(n, true, n.start < from, hi - lo)]
    if (!n.children.length) {
      const out: Item[] = mode === 'none' ? [] : [header(n, false, lo > n.start, hi - lo)]
      for (let i = lo; i < hi; i++) { const pr = n.rows[i - n.start]; const a = activity(pr.key); out.push({ type: 'row', row: rowDto(pr, me, ids, a?.at ?? '', stale(pr.key), a?.source, a?.kind, a?.fresh, fresh.has(pr.key)), group: n.key, depth }) }
      return out
    }
    const inner = n.children.flatMap(emit)
    if (!inner.length) return []
    return [header(n, false, n.start < from, hi - lo), ...inner]
  }
  const items = top.flatMap(emit)
  const groupKeys: string[] = []
  if (mode !== 'none') for (const n of top) { groupKeys.push(n.key); for (const c of n.children) groupKeys.push(c.key) }
  return { newTotal: fresh.size, onlyNew: opts.onlyNew, total: matched.length, groups: mode === 'none' ? (matched.length ? 1 : 0) : top.length, projects: projects.size, repos: repos.size, present: { projects: [...projects].slice(0, 2000), repos: [...repos].slice(0, 4000) }, groupKeys: groupKeys.slice(0, 2000), page, pages, pageSize: size, pageCount, items, activityMissing: byActivity || groupByActivity ? activityMissing : 0, groupMode: mode, groupSort, sort: opts.sort }
}

/** Each count is the result of choosing that role while preserving every other query dimension. */
export type Stats = { all: number; review: number; mine: number; reviewComplete: boolean; mineComplete: boolean }
export function statsOf(rows: Iterable<PR>, me: string, ids: string[], groupsComplete: boolean, query: Query): Stats {
  const queries = { all: { ...query, scope: 'all' as const }, review: { ...query, scope: 'review' as const }, mine: { ...query, scope: 'mine' as const } }
  const counts = { all: 0, review: 0, mine: 0 }
  for (const pr of rows) for (const role of ['all', 'review', 'mine'] as const) if (matches(pr, queries[role], me, ids)) counts[role]++
  return { ...counts, reviewComplete: !!me && groupsComplete, mineComplete: !!me }
}

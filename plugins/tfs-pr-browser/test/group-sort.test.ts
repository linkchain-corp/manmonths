// v0.8.2 group sort: projects and repositories ordered apart from the PR sort; the custom order is only read.
import { assert, test } from 'orca/testing'
import { setBase, normalize, queryOf } from '../src/core'
import { buildPage, pageOptionsOf, groupSortOf, GROUP_SORTS } from '../src/view'
import { layoutView, type Layout } from '../src/layout'
import { normalizePrefs, groupSortOf as panelGroupSortOf, GROUP_SORTS as PANEL_GROUP_SORTS, DEFAULT_PREFS } from '../src/ui-helpers.js'
import { g } from './testkit'

const BASE = 'https://tfs.example.com/tfs/DefaultCollection'
const [A, B, C] = [g(1), g(2), g(3)]
const NAMES: Record<string, string> = { [A]: 'Alpha', [B]: 'beta', [C]: 'Gamma' }
type Row = { id: number; p: string; r: string; repo: string; created: string; activity?: string; title?: string }
const day = (d: number, h = 0) => new Date(Date.UTC(2026, 10, d, h)).toISOString()
function page(list: Row[], opts: any, layout?: Layout, query: any = { status: 'all' }) {
  setBase(BASE)
  const prs = list.map(x => normalize({ repository: { id: x.r, name: x.repo, project: { id: x.p } }, pullRequestId: x.id, status: 'active', createdBy: { id: g(101), displayName: 'A' }, title: x.title ?? 'T' + x.id, creationDate: x.created }, { id: x.p, name: NAMES[x.p], description: NAMES[x.p] }, 'c', 0))
  const act = new Map(list.map((x, i) => [prs[i].key, x.activity]))
  return buildPage(prs, queryOf(query), '', [], pageOptionsOf({ sort: 'created', desc: true, pageSize: 25, ...opts }), k => act.get(k) ? { at: act.get(k)!, source: 'comment-published', kind: '', fresh: true } : undefined, () => false, layout ? layoutView(layout) : undefined)
}
const groups = (p: any, level: string) => p.items.filter((i: any) => i.type === 'group' && i.group.level === level).map((i: any) => i.group.label)
const ids = (p: any) => p.items.filter((i: any) => i.type === 'row').map((i: any) => i.row.id)

// Alpha: newest activity day 5 (repo a2); beta: day 9 (repo b1); Gamma: day 3.
const ROWS: Row[] = [
  { id: 1, p: A, r: g(11), repo: 'a1', created: day(1), activity: day(2) },
  { id: 2, p: A, r: g(12), repo: 'a2', created: day(2), activity: day(5) },
  { id: 3, p: B, r: g(21), repo: 'b1', created: day(3), activity: day(9) },
  { id: 4, p: B, r: g(22), repo: 'b2', created: day(4), activity: day(4) },
  { id: 5, p: C, r: g(31), repo: 'c1', created: day(3) },
]

test('v0.8.2 group sort options: default custom, unknown values fall back, panel and worker agree', () => {
  assert.deepEqual([...GROUP_SORTS], ['custom', 'activity-desc', 'activity-asc', 'name-asc', 'name-desc'])
  assert.deepEqual([...PANEL_GROUP_SORTS], [...GROUP_SORTS])
  assert.equal(pageOptionsOf({}).groupSort, 'custom')
  assert.equal(pageOptionsOf({ groupSort: 'name-desc' }).groupSort, 'name-desc')
  assert.equal(groupSortOf('bogus'), 'custom'); assert.equal(panelGroupSortOf(undefined), 'custom')
  assert.equal(DEFAULT_PREFS.groupSort, 'custom')
  assert.equal(normalizePrefs(null).groupSort, 'custom', 'older prefs without the field read as custom')
  assert.equal(normalizePrefs({ groupSort: 'activity-asc', sort: 'title-asc' }).groupSort, 'activity-asc')
  assert.equal(normalizePrefs({ groupSort: 'activity-asc', sort: 'title-asc' }).sort, 'title-asc', 'the PR sort is kept apart')
  assert.equal(normalizePrefs({ groupSort: 42 }).groupSort, 'custom')
})

test('v0.8.2 custom group sort keeps the custom order (and the default order without one)', () => {
  const l: Layout = { aliases: {}, projects: [C, A, B], repos: { [A]: [g(12), g(11)] } }
  assert.deepEqual(groups(page(ROWS, { groupMode: 'tree', groupSort: 'custom' }, l), 'project'), ['Gamma', 'Alpha', 'beta'])
  assert.deepEqual(groups(page(ROWS, { groupMode: 'tree' }, l), 'repo'), ['c1', 'a2', 'a1', 'b1', 'b2'])
  assert.deepEqual(groups(page(ROWS, { groupMode: 'project' }), 'project'), ['Alpha', 'beta', 'Gamma'], 'default: by name')
})

test('v0.8.2 last-activity group sort: newest PR activity of each group; projects and repositories each sorted', () => {
  const l: Layout = { aliases: {}, projects: [C, A, B], repos: { [A]: [g(11), g(12)] } }
  const desc = page(ROWS, { groupMode: 'tree', groupSort: 'activity-desc' }, l)
  assert.deepEqual(groups(desc, 'project'), ['beta', 'Alpha', 'Gamma'], 'beta (day 9) › Alpha (day 5) › Gamma (created day 3, no reading)')
  assert.deepEqual(groups(desc, 'repo'), ['b1', 'b2', 'a2', 'a1', 'c1'], 'repositories inside each project by their own activity, over the custom order')
  const asc = page(ROWS, { groupMode: 'tree', groupSort: 'activity-asc' }, l)
  assert.deepEqual(groups(asc, 'project'), ['Gamma', 'Alpha', 'beta'])
  assert.deepEqual(groups(asc, 'repo'), ['c1', 'a1', 'a2', 'b2', 'b1'])
  // The PR sort inside the groups is untouched by the group sort.
  assert.deepEqual(ids(page(ROWS, { groupMode: 'project', groupSort: 'activity-desc', sort: 'created', desc: false })), [3, 4, 1, 2, 5])
  assert.deepEqual(ids(page(ROWS, { groupMode: 'project', groupSort: 'activity-desc', sort: 'created', desc: true })), [4, 3, 2, 1, 5])
  // The latest activity is reported for the header tooltip and missing readings are counted for the estimate note.
  const head = desc.items.find((i: any) => i.type === 'group' && i.group.label === 'Gamma') as any
  assert.equal(head.group.latest, day(3))
  assert.equal(desc.activityMissing, 1)
  assert.equal(desc.groupSort, 'activity-desc')
})

test('v0.8.2 only the matching PRs count: a search changes which PR is the newest of a group', () => {
  const rows = ROWS.map(r => r.id === 3 ? { ...r, title: 'other' } : { ...r, title: 'fix ' + r.id })
  const p = page(rows, { groupMode: 'project', groupSort: 'activity-desc' }, undefined, { status: 'all', text: 'fix' })
  assert.deepEqual(groups(p, 'project'), ['Alpha', 'beta', 'Gamma'], 'without PR 3, beta is only as new as day 4')
})

test('v0.8.2 equal activity: the custom (or default) order breaks the tie, the same on every refresh', () => {
  const tie: Row[] = [
    { id: 1, p: A, r: g(11), repo: 'a1', created: day(1), activity: day(6) },
    { id: 2, p: B, r: g(21), repo: 'b1', created: day(1), activity: day(6) },
    { id: 3, p: C, r: g(31), repo: 'c1', created: day(1), activity: day(6) },
  ]
  const l: Layout = { aliases: {}, projects: [B, C, A], repos: {} }
  for (let n = 0; n < 3; n++) {
    assert.deepEqual(groups(page(tie, { groupMode: 'project', groupSort: 'activity-desc' }, l), 'project'), ['beta', 'Gamma', 'Alpha'])
    assert.deepEqual(groups(page([...tie].reverse(), { groupMode: 'project', groupSort: 'activity-asc' }, l), 'project'), ['beta', 'Gamma', 'Alpha'])
    assert.deepEqual(groups(page([...tie].reverse(), { groupMode: 'project', groupSort: 'activity-desc' }), 'project'), ['Alpha', 'beta', 'Gamma'], 'no custom order: by name')
  }
})

test('v0.8.2 name group sort: the shown name (alias first), case-insensitive; repositories by name inside their project', () => {
  const l: Layout = { aliases: { [C]: 'aardvark' }, projects: [B, C, A], repos: { [A]: [g(12), g(11)] } }
  assert.deepEqual(groups(page(ROWS, { groupMode: 'project', groupSort: 'name-asc' }, l), 'project'), ['Gamma', 'Alpha', 'beta'], 'Gamma shows as "aardvark"')
  assert.deepEqual(groups(page(ROWS, { groupMode: 'project', groupSort: 'name-desc' }, l), 'project'), ['beta', 'Alpha', 'Gamma'])
  assert.deepEqual(groups(page(ROWS, { groupMode: 'tree', groupSort: 'name-asc' }, l), 'repo'), ['c1', 'a1', 'a2', 'b1', 'b2'])
  assert.deepEqual(groups(page(ROWS, { groupMode: 'tree', groupSort: 'name-desc' }, l), 'repo'), ['b2', 'b1', 'a2', 'a1', 'c1'])
})

test('v0.8.2 project-only grouping sorts projects only; the mixed list ignores the group sort; the layout is never changed', () => {
  const l: Layout = { aliases: {}, projects: [C, A, B], repos: { [A]: [g(12), g(11)] } }
  const copy = JSON.parse(JSON.stringify(l))
  const p = page(ROWS, { groupMode: 'project', groupSort: 'activity-desc' }, l)
  assert.deepEqual(groups(p, 'project'), ['beta', 'Alpha', 'Gamma']); assert.deepEqual(groups(p, 'repo'), [])
  const none = page(ROWS, { groupMode: 'none', groupSort: 'name-desc' }, l)
  assert.deepEqual(ids(none), ids(page(ROWS, { groupMode: 'none' }, l)), 'mixed list: PR sort only')
  assert.equal(none.groupSort, 'custom'); assert.equal(none.activityMissing, 0)
  for (const s of GROUP_SORTS) page(ROWS, { groupMode: 'tree', groupSort: s }, l)
  assert.deepEqual(l, copy, 'automatic group sorts only read the custom order')
  assert.deepEqual(groups(page(ROWS, { groupMode: 'tree', groupSort: 'custom' }, l), 'project'), ['Gamma', 'Alpha', 'beta'], 'back to custom: the order as it was')
})

test('v0.8.2 paging follows the group order: the newest group fills the first page', () => {
  const p0 = page(ROWS, { groupMode: 'project', groupSort: 'activity-desc', pageSize: 25 })
  assert.deepEqual(p0.groupKeys, ['p:' + B, 'p:' + A, 'p:' + C])
})

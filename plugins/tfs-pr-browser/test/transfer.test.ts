// v0.5.4 settings export / import: format, validation before any write, merge rules.
import { assert, test } from 'orca/testing'
import { buildExport, parseExport, mergeScopes, mergeLinks, linksOf, EXPORT_FORMAT, type Link } from '../src/transfer'
import { LayoutStore, LAYOUT_KEY, emptyLayout } from '../src/layout'
import { g } from './testkit'

const BASE = 'https://tfs.example.com/tfs/DefaultCollection'
const scope = BASE.toLowerCase()
const link = (n: number, collection = BASE, source: Link['source'] = 'manual'): Link => ({ projectId: 'orca-' + n, hostId: 'local', collection, tfsProjectId: source === 'none' ? '' : g(n), repoId: source === 'none' ? '' : g(100 + n), source })
const memory = (init: Record<string, any> = {}) => { const data = new Map(Object.entries(init)); return { data, get: async (k: string) => data.has(k) ? data.get(k) : null, set: async (k: string, v: any) => { data.set(k, v) } } }

test('v0.5.4 export: own settings only; ledgers, PR data and empty parts are left out', () => {
  const text = buildExport('0.5.4', BASE, {
    prefs: { viewMode: 'table', favorites: [g(1)] }, repoColors: { [g(1)]: { [g(2)]: 3 } },
    layout: { version: 1, scopes: { [scope]: { aliases: { [g(1)]: '電商' }, projects: [g(1), g(2)], repos: {} } } },
    dispatchBot: g(9), repositoryLinks: [link(1), { bogus: true }], onboarding: true,
  }, new Date('2026-12-11T00:00:00Z'))
  const doc = JSON.parse(text)
  assert.equal(doc.format, EXPORT_FORMAT); assert.equal(doc.version, 1); assert.equal(doc.plugin, '0.5.4'); assert.equal(doc.exportedAt, '2026-12-11T00:00:00.000Z')
  assert.deepEqual(doc.connection, { tfsCollectionUrl: BASE })
  assert.equal(doc.layout.scopes[scope].aliases[g(1)], '電商')
  assert.equal(doc.repositoryLinks.length, 1); assert.equal(doc.onboardingDismissed, true)
  assert.equal(/dispatchLedger|dispatchBotLedger/.test(text), false)
  const bare = JSON.parse(buildExport('0.5.4', '', { repoColors: {}, layout: null, dispatchBot: 'not-a-uuid', onboarding: false }))
  assert.deepEqual(Object.keys(bare).sort(), ['exportedAt', 'format', 'plugin', 'version'])
})

test('v0.5.4 import: an export reads back as the same settings', () => {
  const text = buildExport('0.5.4', BASE, { prefs: { sort: 'title-asc' }, layout: { version: 1, scopes: { [scope]: { aliases: {}, projects: [g(2), g(1)], repos: { [g(1)]: [g(4), g(3)] } } } }, dispatchBot: g(9).toUpperCase(), repositoryLinks: [link(1), link(2, BASE, 'none')] })
  const r = parseExport(text)
  assert.equal(r.ok, true)
  if (!r.ok) return
  assert.equal(r.data.connection, BASE); assert.deepEqual(r.data.prefs, { sort: 'title-asc' })
  assert.deepEqual(r.data.layout![scope].projects, [g(2), g(1)]); assert.deepEqual(r.data.layout![scope].repos[g(1)], [g(4), g(3)])
  assert.equal(r.data.dispatchBot, g(9)); assert.equal(r.data.repositoryLinks!.length, 2); assert.equal(r.data.onboarding, undefined)
})

test('v0.5.4 import: anything that is not a valid export is refused with a reason (nothing is applied)', () => {
  const bad = (text: unknown, part: string) => { const r = parseExport(text); assert.equal(r.ok, false); if (!r.ok) assert.ok(r.error.includes(part), r.error) }
  bad('', '請貼上'); bad('{oops', '不是有效的 JSON'); bad('[]', '不是「TFS PR 清單」'); bad(JSON.stringify({ format: 'other' }), '不是「TFS PR 清單」')
  bad(JSON.stringify({ format: EXPORT_FORMAT, version: 2 }), '版本 2 不支援')
  bad(JSON.stringify({ format: EXPORT_FORMAT, version: 1, connection: { tfsCollectionUrl: 'http://tfs/x' } }), 'TFS Collection 網址不正確')
  bad(JSON.stringify({ format: EXPORT_FORMAT, version: 1, prefs: [] }), '檢視偏好')
  bad(JSON.stringify({ format: EXPORT_FORMAT, version: 1, layout: { scopes: [] } }), '專案別名與排序')
  bad(JSON.stringify({ format: EXPORT_FORMAT, version: 1, dispatchBot: '<img>' }), '審核 Bot')
  bad(JSON.stringify({ format: EXPORT_FORMAT, version: 1, repositoryLinks: {} }), 'Orca 專案關聯')
  bad(JSON.stringify({ format: EXPORT_FORMAT, version: 1 }), '沒有可匯入')
  bad('x'.repeat(1_000_001), '內容過大')
})

test('v0.5.4 import: malformed entries inside a valid export are dropped, not trusted', () => {
  assert.deepEqual(linksOf([link(1), { ...link(2), repoId: 'x' }, { ...link(3), source: 'evil' }, null, { ...link(4), hostId: 5 }]).map(l => l.projectId), ['orca-1'])
  const r = parseExport(JSON.stringify({ format: EXPORT_FORMAT, version: 1, layout: { version: 1, scopes: { [scope]: { aliases: { [g(1)]: 'a\u0000b', bad: 'x' }, projects: [g(1), g(1), 'nope'] } } } }))
  assert.equal(r.ok, true); if (!r.ok) return
  assert.deepEqual(r.data.layout![scope].aliases, { [g(1)]: 'a b' }); assert.deepEqual(r.data.layout![scope].projects, [g(1)])
})

test('v0.5.4 merge: an imported collection replaces only its own layout; links replace the same Orca project only', () => {
  const other = 'https://tfs.other/tfs/c', mine = { ...emptyLayout(), projects: [g(1)] }, theirs = { ...emptyLayout(), projects: [g(2)] }
  const merged = mergeScopes({ [scope]: mine, [other]: mine }, { [scope]: theirs }, 20)
  assert.deepEqual(merged[scope].projects, [g(2)]); assert.deepEqual(merged[other].projects, [g(1)])
  assert.equal(Object.keys(mergeScopes({ [other]: mine }, { [scope]: theirs }, 1)).length, 1)
  const links = mergeLinks([link(1), link(2), link(1, other)], [{ ...link(1), repoId: g(500) }])
  assert.equal(links.length, 3); assert.equal(links.find(l => l.projectId === 'orca-1' && l.collection === BASE)!.repoId, g(500))
  assert.equal(links.find(l => l.collection === other)!.repoId, g(101))
})

test('v0.5.4 LayoutStore.importScopes: written once, other collections kept, refused while storage cannot be read', async () => {
  const other = 'https://tfs.other/tfs/c'
  const storage = memory({ [LAYOUT_KEY]: { version: 1, scopes: { [other]: { aliases: { [g(7)]: '保留' }, projects: [], repos: {} } } } }), changes: string[] = []
  const store = new LayoutStore(storage, s => changes.push(s)); await store.load()
  const n = await store.importScopes({ [BASE.toUpperCase()]: { aliases: { [g(1)]: '電商' }, projects: [g(2), g(1)], repos: {} } }, mergeScopes)
  assert.equal(n, 1); assert.deepEqual(changes, [scope])
  const saved = storage.data.get(LAYOUT_KEY)
  assert.equal(saved.scopes[other].aliases[g(7)], '保留'); assert.deepEqual(saved.scopes[scope].projects, [g(2), g(1)])
  assert.equal(store.view(BASE).alias(g(1)), '電商')
  const broken = new LayoutStore({ get: async () => { throw new Error('disk') }, set: async () => { throw new Error('must not write') } })
  await assert.rejects(broken.importScopes({ [scope]: emptyLayout() }, mergeScopes), /無法讀取/)
})

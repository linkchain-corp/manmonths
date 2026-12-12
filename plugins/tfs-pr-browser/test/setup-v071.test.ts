// v0.7.1 first-run setup and Soul reference templates (worker side). Temporary folders and fake TFS answers only:
// never the real LOCALAPPDATA, never a real TFS. Data is fictional.
import { assert, test } from 'orca/testing'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { probeConnection } from '../src/client'
import { listFolders, dataCenterAt } from '../src/folders'
import { DataCenter, PANEL_KEYS } from '../src/data-center'
import { SOUL_TEMPLATES, loadSoulTemplates, soulTemplate } from '../src/soul'
import { writeClipboard, writeSoulTemplate } from '../src/clipboard'
import { setupComplete } from '../src/ui-helpers.js'

const BASE = 'https://tfs.example.com/tfs/DefaultCollection'
const G = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')

// ---- 測試連線 -------------------------------------------------------------------------------------------------
test('v0.7.1 connection test: who TFS sees and whether projects can be read; real failure reasons; nothing saved', async () => {
  const seen: string[] = []
  const ok = await probeConnection(BASE, async (base, path, params) => {
    seen.push(base + path + (params['$top'] ? '?$top=' + params['$top'] : ''))
    if (path === '/_apis/connectionData') return { body: { authenticatedUser: { providerDisplayName: '王小明' } }, token: '' }
    return { body: { count: 1, value: [{ id: G(1), name: 'DEMO-001' }] }, token: '' }
  })
  assert.deepEqual(ok, { ok: true, user: '王小明', projects: 1 })
  assert.deepEqual(seen, [BASE + '/_apis/connectionData', BASE + '/_apis/projects?$top=1'], 'two read-only GETs')
  const none = await probeConnection(BASE, async (_b, path) => path === '/_apis/connectionData' ? { body: { authenticatedUser: { customDisplayName: 'Demo' } }, token: '' } : { body: { count: 0, value: [] }, token: '' })
  assert.deepEqual(none, { ok: true, user: 'Demo', projects: 0 })
  const notFound = await probeConnection(BASE, async () => { throw Object.assign(new Error('TFS HTTP 404'), { status: 404 }) })
  assert.equal(notFound.ok, false); assert.equal((notFound as any).step, 'connect'); assert.match((notFound as any).message, /找不到這個 Collection（HTTP 404）/)
  const denied = await probeConnection(BASE, async () => { throw new Error('TFS HTTP 401：Windows 帳號未通過驗證') })
  assert.deepEqual(denied, { ok: false, step: 'connect', message: 'TFS HTTP 401：Windows 帳號未通過驗證' })
  const notTfs = await probeConnection(BASE, async () => ({ body: '<html>', token: '' }))
  assert.equal(notTfs.ok, false); assert.match((notTfs as any).message, /不是 TFS／Azure DevOps Server 的 Collection/)
  const noProjects = await probeConnection(BASE, async (_b, path) => { if (path === '/_apis/connectionData') return { body: { authenticatedUser: { displayName: '王小明' } }, token: '' }; throw new Error('TFS HTTP 403') })
  assert.deepEqual(noProjects, { ok: false, step: 'projects', message: '已登入為「王小明」，但無法讀取專案清單：TFS HTTP 403' })
})

test('v0.7.1 setup completion: an explicit completion or an earlier dismissal', () => {
  assert.equal(setupComplete({ completed: true }, null), true); assert.equal(setupComplete(null, true), true, 'a v0.4–v0.7.0 dismissal counts')
  assert.equal(setupComplete({ completed: false }, false), false); assert.equal(setupComplete(null, null), false)
})

// ---- 資料夾瀏覽 -------------------------------------------------------------------------------------------------
test('v0.7.1 folder browser: drives first, then sorted subfolders; system and dot folders hidden; data centers marked', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tfspr-folders-'))
  try {
    for (const d of ['乙資料夾', 'a folder', '甲', '$RECYCLE.BIN', '.git', 'System Volume Information']) mkdirSync(join(tmp, d))
    writeFileSync(join(tmp, 'file.txt'), 'x')
    // A real data center (created by the data center itself) is recognised by its manifest.
    const center = join(tmp, '甲')
    const dc = new DataCenter({ env: { LOCALAPPDATA: join(tmp, 'Local') }, version: '0.7.1', post: () => {}, storage: { get: async () => null, set: async () => {} }, settings: { get: async () => undefined } })
    await dc.init()
    assert.equal((await dc.switchTo(center, 'fresh', () => '')).ok, true)
    const drives = await listFolders('', async () => [{ root: 'C:\\', label: '', type: 'Fixed', usable: true, freeBytes: 1 }])
    assert.equal(drives.ok, true); assert.deepEqual((drives as any).drives.map((d: any) => d.root), ['C:\\']); assert.equal((drives as any).path, '')
    const r: any = await listFolders(tmp)
    assert.equal(r.ok, true)
    assert.deepEqual(r.folders.map((f: any) => f.name).filter((n: string) => n !== 'Local'), ['a folder', '乙資料夾', '甲'].sort((a, b) => a.localeCompare(b, 'zh-Hant', { sensitivity: 'base', numeric: true })))
    assert.equal(r.folders.find((f: any) => f.name === '甲').dataCenter, true); assert.equal(r.folders.find((f: any) => f.name === 'a folder').dataCenter, false)
    assert.equal(r.parent.length > 0, true)
    assert.equal(dataCenterAt(center)?.storageId, dc.manifest!.storageId)
    const inside: any = await listFolders(center)
    assert.equal(inside.dataCenter?.storageId, dc.manifest!.storageId)
    const missing: any = await listFolders(join(tmp, 'nope'))
    assert.equal(missing.ok, false); assert.equal(missing.message, '資料夾不存在。')
    const file: any = await listFolders(join(tmp, 'file.txt'))
    assert.equal(file.ok, false); assert.equal(file.message, '這不是資料夾。')
    if (process.platform === 'win32') {
      assert.equal(((await listFolders('\\\\server\\share')) as any).message, '只能瀏覽這台電腦的本機磁碟。')
      assert.equal(((await listFolders('relative\\path')) as any).ok, false)
    }
    // Browsing only reads: nothing was created in the folders it listed.
    assert.deepEqual(readdirSync(join(tmp, 'a folder')), [])
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})

// ---- 既有資料中心預覽、完成狀態 ---------------------------------------------------------------------------------
test('v0.7.1 existing data center: inspect validates the manifest, then previews settings and history read-only', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tfspr-preview-'))
  try {
    const env = { LOCALAPPDATA: join(tmp, 'Local') }
    const make = () => new DataCenter({ env, version: '0.7.1', post: () => {}, storage: { get: async () => null, set: async () => {} }, settings: { get: async () => undefined } })
    const old = make(); await old.init()
    const target = join(tmp, 'E', 'Backup', 'TFS-PR-Browser')
    assert.equal((await old.switchTo(target, 'fresh', () => '')).ok, true)
    await old.set('tfsCollectionUrl', BASE)
    await old.set('prefs', { version: 3, viewMode: 'detail' })
    await old.set('setup.v1', { completed: true, at: '2026-12-01T00:00:00Z', via: 'wizard' })
    const before = readFileSync(join(target, 'manifest.json'), 'utf8')
    // A second install (its own default location) checks the folder.
    rmSync(join(tmp, 'Local'), { recursive: true, force: true })
    const fresh = make(); await fresh.init()
    const r: any = fresh.inspect(target)
    assert.equal(r.state, 'center'); assert.deepEqual(r.modes, ['use'], 'an existing data center can only be used, never overwritten')
    assert.equal(r.storageId, old.manifest!.storageId)
    assert.ok(r.preview, 'a preview of what it holds')
    assert.equal(r.preview.engine, 'sqlite'); assert.equal(r.preview.reviewHistory, 'pr-logs')
    assert.deepEqual(r.preview.settings, ['connection.json', 'preferences.json']); assert.equal(r.preview.connection, BASE)
    assert.equal(typeof r.preview.createdAt, 'string')
    assert.equal(r.preview.historyRecords === null || r.preview.historyRecords >= 0, true)
    assert.equal(readFileSync(join(target, 'manifest.json'), 'utf8'), before, 'inspecting writes nothing')
    // Folders without a valid manifest get no preview.
    mkdirSync(join(tmp, 'Empty'))
    assert.equal((fresh.inspect(join(tmp, 'Empty')) as any).preview, undefined)
    // Using it restores the setup state and preferences; nothing of the old location is touched.
    assert.equal((await fresh.switchTo(target, 'use', () => '')).ok, true)
    assert.equal((await fresh.get('setup.v1')).completed, true); assert.equal((await fresh.get('prefs')).viewMode, 'detail')
    assert.equal(readFileSync(join(target, 'manifest.json'), 'utf8'), before)
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})

test('v0.7.1 setup state is a panel key stored with the preferences of the data center', async () => {
  assert.ok(PANEL_KEYS.includes('setup.v1')); assert.ok(PANEL_KEYS.includes('onboarding.v1.dismissed'))
  const tmp = mkdtempSync(join(tmpdir(), 'tfspr-setup-'))
  try {
    const dc = new DataCenter({ env: { LOCALAPPDATA: join(tmp, 'Local') }, version: '0.7.1', post: () => {}, storage: { get: async () => null, set: async () => {} }, settings: { get: async () => undefined } })
    await dc.init()
    assert.equal(await dc.get('setup.v1'), null)
    await dc.set('setup.v1', { completed: true, at: '2026-12-12T00:00:00Z', via: 'upgrade' })
    const file = JSON.parse(readFileSync(join(dc.root, 'settings', 'preferences.json'), 'utf8'))
    assert.deepEqual(file.values.setup, { completed: true, at: '2026-12-12T00:00:00Z', via: 'upgrade' })
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})

// ---- Soul 參考範本 ----------------------------------------------------------------------------------------------
test('v0.7.1 Soul templates: six Traditional Chinese templates, comprehensive recommended, four severities, no protocol details', () => {
  const list = loadSoulTemplates()
  assert.deepEqual(list.map(t => t.id), ['comprehensive', 'security', 'logic', 'performance', 'architecture', 'testing'])
  assert.deepEqual(list.map(t => t.name), ['綜合 PR 審核', '資安審核', '程式邏輯審核', '效能審核', '架構與維護性審核', '測試品質審核'])
  assert.deepEqual(list.filter(t => t.recommended).map(t => t.id), ['comprehensive'])
  assert.equal(SOUL_TEMPLATES.length, 6)
  for (const t of list) {
    assert.ok(t.summary.length > 4 && t.focus.length > 0, t.id)
    assert.ok(t.markdown.startsWith('# '), t.id + ' starts with a title')
    assert.ok(!t.markdown.includes('\r') && !t.markdown.startsWith('\uFEFF'), t.id + ' LF, no BOM')
    for (const s of ['嚴重', '高', '中', '低']) assert.ok(t.markdown.includes(s), t.id + ' severity ' + s)
    for (const r of ['🟢 審核通過', '🔴 審核未通過', '⚪ 無法完成審核']) assert.ok(t.markdown.includes(r), t.id + ' result ' + r)
    // Soul defines role, scope and behaviour only: no storage, relay, schema, product or person names.
    for (const banned of [/SQLite/i, /Relay/i, /中繼/, /JSON/i, /Schema/i, /TFSPR/i, /LC-Orca-Agent/i, /Home Chat/i, /Skill/i, /data-center/i, /manifest/i])
      assert.ok(!banned.test(t.markdown), t.id + ' mentions ' + banned)
    assert.ok(t.markdown.length < 6000, t.id + ' stays concise')
  }
  assert.equal(soulTemplate('security')?.name, '資安審核'); assert.equal(soulTemplate('nope'), null)
})

test('v0.7.1 clipboard: a Soul template is copied by id only; the review-text clipboard refuses Soul text and anything else', async () => {
  const written: string[] = []
  const exec = async (file: string, _args: string[], input: Buffer | null) => { if (input) written.push(input.toString('utf16le')); return written.at(-1) ?? '' }
  if (process.platform === 'win32') {
    const ok = await writeSoulTemplate('security', exec as any)
    assert.equal(ok.copied, true); assert.equal(written.at(-1), soulTemplate('security')!.markdown)
  }
  const unknown = await writeSoulTemplate('..\\secrets\\SOUL.md', async () => { throw new Error('must not run') })
  assert.equal(unknown.copied, false)
  const soulAsReview = await writeClipboard(soulTemplate('comprehensive')!.markdown, async () => { throw new Error('must not run') })
  assert.equal(soulAsReview.copied, false, 'review clipboard only takes review messages')
})

test('v0.7.1 the v0.7.0 Bot factory is gone from the runtime: no templates, no factory module, no Bot creation handlers', async () => {
  const root = new URL('../', import.meta.url)
  assert.equal(existsSync(new URL('bot-templates', root)), false)
  assert.equal(existsSync(new URL('src/bot-factory.ts', root)), false)
  assert.equal(existsSync(new URL('src/bot-templates.ts', root)), false)
  const worker = readFileSync(new URL('src/worker.ts', root), 'utf8'), app = readFileSync(new URL('src/app.js', root), 'utf8'), html = readFileSync(new URL('src/panel.html', root), 'utf8')
  for (const text of [worker, app, html]) {
    assert.ok(!/bots\.factory|bot\.defaultSoul|clipboard\.writeSoul['"]|botCreate|botTemplate/.test(text))
  }
  const files = readdirSync(new URL('soul-templates/', root)).sort()
  assert.deepEqual(files, ['architecture.md', 'comprehensive.md', 'logic.md', 'performance.md', 'quality.md', 'security.md'])
})

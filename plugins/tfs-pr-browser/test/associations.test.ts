import { assert, test } from 'orca/testing'
import { Associations, candidates, localRemotes, remoteKey } from '../src/associations'
import { setBase } from '../src/core'
import { g } from './testkit'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const BASE = 'https://tfs.example.com/tfs/DefaultCollection'
const repos = [
  { id: g(11), projectId: g(1), name: 'web', remoteUrl: BASE + '/P/_git/web' },
  { id: g(21), projectId: g(2), name: 'web', remoteUrl: BASE + '/Q/_git/web' },
]
function setup() {
  setBase(BASE)
  let saved: any = null, focus: any = { workspaceId: 'w1' }, scans = 0, calls = 0
  const projects = [{ id: 'p1', name: 'web', kind: 'git', path: 'C:/demo', hostId: 'local' }, { id: 'p2', name: 'web', kind: 'git', path: '/remote/demo', hostId: 'ssh:demo' }]
  const workspaces = [{ id: 'w1', name: 'main', projectId: 'p1', hostId: 'local' }, { id: 'w2', name: 'other', projectId: 'p1', hostId: 'local' }, { id: 'w3', name: 'remote', projectId: 'p2', hostId: 'ssh:demo' }]
  const api: any = { host: { has: () => true, call: async (method: string) => {
    calls++
    if (method === 'project.list') return { projects, truncated: false }
    if (method === 'workspace.list') return { workspaces, truncated: false }
    return focus
  } }, storage: { get: async () => saved, set: async (_: string, value: any) => { saved = value } } }
  let available = [...repos]
  const create = () => new Associations(api, async () => available, async p => { scans++; return p.hostId === 'local' ? [repos[0].remoteUrl] : [] })
  return { api, manager: create(), create, focus: (v: any) => { focus = v }, available: (v: any) => { available = v }, scans: () => scans, calls: () => calls, saved: () => saved }
}

test('v0.4.0 遠端網址：編碼、協定及尾斜線，保留主機、連接埠及 Collection 邊界', () => {
  assert.equal(remoteKey('https://user:secret@TFS.example.com/tfs/C/P/_git/%E7%B6%B2%E7%AB%99/'), remoteKey('http://tfs.example.com/tfs/C/P/_git/網站'))
  assert.equal(remoteKey('git@tfs.example.com:tfs/C/P/_git/web.git'), remoteKey('ssh://git@tfs.example.com/tfs/C/P/_git/web.git'))
  assert.notEqual(remoteKey(BASE + '/P/_git/web'), remoteKey(BASE.replace('DefaultCollection', 'OtherCollection') + '/P/_git/web'))
  assert.notEqual(remoteKey(BASE + '/P/_git/web'), remoteKey(BASE.replace('tfs.example.com', 'other.example.com') + '/P/_git/web'))
  assert.notEqual(remoteKey(BASE + '/P/_git/web'), remoteKey(BASE.replace('.com/', '.com:8443/') + '/P/_git/web'))
  assert.equal(remoteKey(BASE + '/P/_git/a%2fb'), '')
  assert.equal(remoteKey('file:///C:/repo'), '')
  assert.equal(remoteKey(BASE + '/P/_git/web?token=x'), '')
})

test('v0.4.0 同名僅建議，多個 Remote 候選不猜測，非 TFS 不關聯', () => {
  assert.deepEqual(candidates([], repos, 'web'), { ids: [], suggested: [g(11), g(21)] })
  assert.deepEqual(candidates(repos.map(r => r.remoteUrl), repos, 'web').ids, [g(11), g(21)])
  assert.deepEqual(candidates(['git@github.com:demo/web.git'], repos, 'web').ids, [])
})

test('v0.4.0 自動與手動關聯、跨主機、Workspace 去重及有限快取', async () => {
  const t = setup(), inventory = await t.manager.inventory()
  assert.equal(inventory.rows[0].state, 'linked'); assert.equal(inventory.rows[1].state, 'unlinked')
  assert.deepEqual((await t.manager.scope('orca')).targets, [g(11)])
  assert.deepEqual((await t.manager.scope('workspace')).targets, [g(11)])
  const scans = t.scans(); await t.manager.inventory(); assert.equal(t.scans(), scans)
  await t.manager.set({ projectId: 'p2', hostId: 'ssh:demo', tfsProjectId: g(1), repoId: g(11) })
  assert.deepEqual((await t.manager.scope('orca')).targets, [g(11)])
  assert.equal((await t.manager.inventory(true)).rows[1].link.source, 'manual')
  assert.equal(JSON.stringify(t.saved()).includes('C:/'), false)
  assert.equal(JSON.stringify(t.saved()).includes('secret'), false)
})

test('v0.4.0 手動設定失效不被自動覆蓋；解除關聯重啟後仍有效', async () => {
  const t = setup()
  await t.manager.set({ projectId: 'p1', hostId: 'local', tfsProjectId: g(2), repoId: g(21) })
  t.available([repos[0]])
  assert.equal((await t.manager.inventory(true)).rows[0].state, 'invalid')
  await t.manager.set({ projectId: 'p1', hostId: 'local', repoId: '' })
  assert.equal((await t.create().inventory()).rows[0].state, 'unlinked')
})

test('v0.4.0 無目前 Workspace 與舊 SDK 不擴大查詢範圍', async () => {
  const t = setup(); t.focus(null)
  assert.deepEqual((await t.manager.scope('workspace')).targets, [])
  t.api.host.has = () => false
  assert.equal((await t.manager.inventory()).supported, false)
  let failed = false; try { await t.manager.scope('orca') } catch { failed = true }
  assert.equal(failed, true)
  assert.deepEqual(await t.manager.scope('all'), {})
})

test('v0.4.0 非 Git、遠端及 UNC 專案不執行本機 Git', async () => {
  for (const p of [{ kind: 'folder', hostId: 'local', path: 'C:/demo' }, { kind: 'git', hostId: 'ssh:test', path: 'C:/demo' }, { kind: 'git', hostId: 'local', path: '\\\\server\\share' }]) {
    assert.deepEqual(await localRemotes({ id: 'p', name: 'demo', ...p }), [])
  }
})

test('v0.4.0 真實暫存 Git：非 origin Remote、一般 Worktree 與非 Git 資料夾', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tfspr-git-test-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, windowsHide: true, stdio: 'pipe' })
  try {
    const repo = join(root, 'repo'), worktree = join(root, 'worktree')
    git('init', repo); git('-C', repo, '-c', 'user.name=測試', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', '測試資料')
    git('-C', repo, 'remote', 'add', 'upstream', repos[0].remoteUrl)
    git('-C', repo, 'worktree', 'add', '-b', 'fixture', worktree)
    const p = { id: 'fixture', name: 'fixture', kind: 'git', hostId: 'local', path: repo }
    assert.deepEqual(await localRemotes(p), [repos[0].remoteUrl])
    assert.deepEqual(await localRemotes({ ...p, path: worktree }), [repos[0].remoteUrl])
    assert.deepEqual(await localRemotes({ ...p, path: root }), [])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('v0.4.0 開啟 Workspace 只接受已關聯的穩定 ID，不建立 Workspace', async () => {
  const t = setup(), methods: string[] = [], call = t.api.host.call
  t.api.host.call = async (method: string, params: any) => { methods.push(method); return method === 'workspace.open' ? { opened: params.workspaceId === 'w2' } : call(method) }
  assert.deepEqual(await t.manager.open({ repoId: g(11), tfsProjectId: g(1), workspaceId: 'w2' }), { opened: true })
  let failed = false; try { await t.manager.open({ repoId: g(21), tfsProjectId: g(2), workspaceId: 'w2' }) } catch { failed = true }
  assert.equal(failed, true); assert.equal(methods.includes('workspace.create'), false)
})

test('v0.4.0 並行手動修改不遺失其他專案的設定', async () => {
  const t = setup()
  await Promise.all([
    t.manager.set({ projectId: 'p1', hostId: 'local', tfsProjectId: g(2), repoId: g(21) }),
    t.manager.set({ projectId: 'p2', hostId: 'ssh:demo', tfsProjectId: g(1), repoId: g(11) }),
  ])
  assert.equal(t.saved().filter((r: any) => r.source === 'manual').length, 2)
})

test('v0.4.0 清單截斷或 TFS 權限錯誤回報失敗，保留上次完整快取', async () => {
  const t = setup(), first = await t.manager.inventory(), original = t.api.host.call
  t.api.host.call = async (method: string) => method === 'project.list' ? { projects: [], truncated: true } : original(method)
  let failed = false; try { await t.manager.inventory(true) } catch { failed = true }
  assert.equal(failed, true)
  assert.deepEqual(t.manager.snapshot(), first.rows)
  t.api.host.call = original
  const denied = new Associations(t.api, async () => { throw new Error('TFS 權限不足（HTTP 403）') })
  let message = ''; try { await denied.scope('orca') } catch (e) { message = (e as Error).message }
  assert.equal(message.includes('403'), true)
})

test('v0.4.0 Git 偵測失敗顯示原因，仍可手動選擇；橋接資料沒有 undefined', async () => {
  const t = setup(), manager = new Associations(t.api, async () => repos, async () => { throw new Error('Git 不可用，請手動關聯。') })
  const inventory = await manager.inventory()
  assert.equal(inventory.rows[0].reason.includes('Git'), true)
  const visit = (x: any) => { assert.notEqual(x, undefined); if (x && typeof x === 'object') for (const v of Object.values(x)) visit(v) }
  visit(inventory)
  await manager.set({ projectId: 'p1', hostId: 'local', tfsProjectId: g(1), repoId: g(11) })
  assert.equal((await manager.inventory()).rows[0].state, 'linked')
})

// v0.4.6 regression: after the plugin updates or reloads, the worker starts with no association rows, so an all-TFS list
// lost its repository link and Workspace buttons until the association page was opened. The first list query now reads
// the associations once in the background and hands the rows to the panel; it never rescans after that.
test('v0.4.6 重新載入後清單第一次查詢於背景補讀一次關聯，之後不重複掃描', async () => {
  const t = setup(), posted: any[][] = []
  t.manager.warm(rows => posted.push(rows))
  await new Promise(r => setTimeout(r, 0))
  assert.equal(posted.length, 1); assert.equal(posted[0][0].state, 'linked'); assert.equal(t.manager.snapshot()[0].state, 'linked')
  const scans = t.scans()
  t.manager.warm(rows => posted.push(rows)); await new Promise(r => setTimeout(r, 0))
  assert.equal(posted.length, 1); assert.equal(t.scans(), scans)
  // Already read (association page or an Orca range first): nothing more to read or post.
  const read = t.create(); await read.inventory(); const before = t.scans()
  read.warm(rows => posted.push(rows)); await new Promise(r => setTimeout(r, 0))
  assert.equal(posted.length, 1); assert.equal(t.scans(), before)
  // Unsupported host or a failed read: silent, the list keeps working without associations.
  const failing = t.create(); t.api.host.call = async () => { throw new Error('denied') }
  failing.warm(rows => posted.push(rows)); await new Promise(r => setTimeout(r, 0))
  assert.equal(posted.length, 1)
})

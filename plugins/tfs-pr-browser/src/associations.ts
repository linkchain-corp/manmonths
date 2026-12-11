import type { OrcaWorkerApi } from 'orca/worker'
import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { getBase, GUID, type Repo } from './core'

type Project = { id: string; name: string; kind: string; hostId: string | null; path: string }
type Link = { projectId: string; hostId: string | null; collection: string; tfsProjectId: string; repoId: string; source: 'manual' | 'auto' | 'none' }
const KEY = 'repositoryLinks.v1'
/** Only compare complete server + collection + project + repository paths. Never infer SSH aliases. */
export function remoteKey(raw: string): string {
  try {
    const value = raw.trim()
    const scp = /^([^/@:]+@)?([^/:]+):(.+)$/.exec(value)
    const u = new URL(!value.includes('://') && scp ? 'ssh://' + scp[2] + '/' + scp[3] : value)
    if (!['https:', 'http:', 'ssh:'].includes(u.protocol) || u.search || u.hash) return ''
    const parts = u.pathname.split('/').filter(Boolean).map(x => {
      const v = decodeURIComponent(x)
      if (/[\\/\x00-\x1f]/.test(v) || v === '.' || v === '..') throw new Error()
      return v.toLowerCase()
    })
    if (!parts.length) return ''
    return u.hostname.toLowerCase() + (u.port ? ':' + u.port : '') + '/' + parts.join('/')
  } catch { return '' }
}

export async function localRemotes(project: Project): Promise<string[]> {
  // Host API paths belong to their recorded host. Never run a local Git against a remote/WSL path.
  if (project.hostId !== 'local' || !isAbsolute(project.path) || /^(\\\\|\/\/)/.test(project.path) || project.kind !== 'git') return []
  return new Promise((resolve, reject) => {
    execFile('git', ['--no-optional-locks', '-C', project.path, 'config', '--local', '--get-regexp', '^remote\..*\.url$'],
      { timeout: 3000, maxBuffer: 64 * 1024, windowsHide: true, shell: false, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' } },
      (error, stdout) => {
        if (error && ![1, 128].includes(Number(error.code))) { reject(new Error('無法安全讀取 Git Remote（Git 不可用或查詢超時），請手動關聯。')); return }
        resolve(error ? [] : stdout.split(/\r?\n/).map(x => x.replace(/^\S+\s+/, '').trim()).filter(Boolean).slice(0, 30))
      })
  })
}

export function candidates(remotes: string[], repos: Repo[], name: string): { ids: string[]; suggested: string[] } {
  const urls = (r: Repo) => [r.remoteUrl, r.sshUrl].filter(Boolean) as string[]
  const exact = repos.filter(r => urls(r).some(u => remotes.includes(u)))
  const normalized = repos.filter(r => urls(r).some(u => !!remoteKey(u) && remotes.some(x => remoteKey(x) === remoteKey(u))))
  // Multiple remotes can name distinct TFS repositories. Treat the union as ambiguous.
  const ids = [...new Set([...exact, ...normalized].map(r => r.id))]
  return { ids, suggested: repos.filter(r => r.name.toLowerCase() === name.toLowerCase()).map(r => r.id) }
}

export class Associations {
  private links: Link[] = []
  private rows: any[] = []
  private at = 0
  private collection = ''
  private pending: Promise<any> | null = null
  private writes: Promise<unknown> = Promise.resolve()
  /** v0.6.0: the links are kept in the data center (`store`); Orca storage only when none is given (tests). */
  private store: { get(key: string): Promise<any>; set(key: string, value: any): Promise<void> }
  constructor(private orca: OrcaWorkerApi, private repositories: (force: boolean) => Promise<Repo[]>, private detect = localRemotes, store?: { get(key: string): Promise<any>; set(key: string, value: any): Promise<void> }) { this.store = store ?? orca.storage }
  supported() { return this.orca.host.has('project.list') && this.orca.host.has('workspace.list') && this.orca.host.has('workspace.readContext') }
  invalidate() { this.at = 0 }
  /** v0.5.4 settings import: only links of Orca projects that exist here (same project id and host). */
  async matchLinks(links: Link[]): Promise<{ usable: Link[]; skipped: number }> {
    if (!links.length) return { usable: [], skipped: 0 }
    if (!this.supported()) return { usable: [], skipped: links.length }
    const ps = await this.orca.host.call('project.list', {}).catch(() => { throw new Error('無法讀取 Orca 專案清單，請確認 Workspace 讀取權限與主機連線。') })
    const usable = links.filter(l => ps.projects.some(p => p.id === l.projectId && p.hostId === l.hostId))
    return { usable, skipped: links.length - usable.length }
  }
  importLinks(links: Link[], merge: (cur: Link[], inc: Link[]) => Link[]): Promise<{ imported: number; skipped: number }> {
    const task = this.writes.then(async () => {
      const { usable, skipped } = await this.matchLinks(links)
      if (usable.length) {
        const saved = await this.store.get(KEY)
        const current = Array.isArray(saved) ? saved.filter((l: any) => l && typeof l.projectId === 'string') as Link[] : []
        await this.store.set(KEY, merge(current, usable) as any)
        this.at = 0
      }
      return { imported: usable.length, skipped }
    })
    this.writes = task.catch(() => {})
    return task
  }
  snapshot() { return this.collection === getBase() ? this.rows : [] }
  private warmed = false
  /** Once per worker: read the associations in the background when nothing has read them yet (an all-TFS list after a reload), so repository headers get their link and Workspace buttons without opening the association page. Failures stay silent. */
  warm(post: (rows: any[]) => void) {
    if (this.warmed || !this.supported()) return
    this.warmed = true
    if (this.at && this.collection === getBase()) return
    this.inventory().then(r => { if (r?.supported && r.rows?.length) post(r.rows) }).catch(() => {})
  }
  async inventory(force = false): Promise<any> {
    if (!this.supported()) return { supported: false, rows: [], warning: '此 Orca 版本不支援專案整合，請使用全部 TFS。' }
    if (this.collection !== getBase()) { this.at = 0; this.rows = []; this.collection = getBase() }
    if (!force && this.at && Date.now() - this.at < 300000) return { supported: true, rows: this.rows }
    if (this.pending) return this.pending
    this.pending = this.refresh(force).finally(() => { this.pending = null })
    return this.pending
  }
  private async refresh(force: boolean) {
    const base = getBase()
    const [ps, ws, repos, saved] = await Promise.all([
      this.orca.host.call('project.list', {}).catch(() => { throw new Error('無法讀取 Orca 專案清單，請確認 Workspace 讀取權限與主機連線。') }), this.orca.host.call('workspace.list', {}).catch(() => { throw new Error('無法讀取 Orca Workspace 清單，請確認讀取權限與主機連線。') }),
      this.repositories(force), this.store.get(KEY),
    ])
    if (base !== getBase()) throw new Error('TFS Collection 已變更，請重新偵測關聯。')
    if (ps.truncated || ws.truncated || ps.projects.length > 300) throw new Error('Orca 專案或 Workspace 清單超過整合上限，請縮小範圍或使用全部 TFS。')
    const links = Array.isArray(saved) ? saved.slice(0, 300).filter((l: any) => l && typeof l.projectId === 'string' && (l.source === 'none' || GUID.test(l.repoId) && GUID.test(l.tfsProjectId)) && ['manual', 'auto', 'none'].includes(l.source)) as Link[] : []
    const rows: any[] = []
    const started = Date.now()
    for (const p of ps.projects) {
      const old = links.find(l => l.projectId === p.id && l.hostId === p.hostId && l.collection === base)
      const found = old && repos.find(r => r.id === old.repoId && r.projectId === old.tfsProjectId)
      let link = old
      let detectionError = ''
      let picks: { ids: string[]; suggested: string[] } = { ids: [], suggested: [] }
      if (!old || old.source === 'auto') {
        try {
          if (Date.now() - started > 10000) throw new Error('本次 Git 偵測已達時間上限，請手動關聯或重新偵測。')
          picks = candidates(await this.detect(p), repos, p.name)
        } catch (e) { detectionError = (e as Error).message }
        const r = picks.ids.length === 1 ? repos.find(r => r.id === picks.ids[0]) : null
        link = r ? { projectId: p.id, hostId: p.hostId, collection: base, tfsProjectId: r.projectId, repoId: r.id, source: 'auto' } : old && (!found || detectionError) ? old : undefined
      }
      rows.push({ id: p.id, hostId: p.hostId, name: p.name, kind: p.kind, state: link && link.source !== 'none' ? (!detectionError && repos.some(r => r.id === link!.repoId && r.projectId === link!.tfsProjectId) ? 'linked' : 'invalid') : 'unlinked', link: link || null, candidates: picks.ids, suggested: picks.suggested, workspaces: ws.workspaces.filter(w => w.projectId === p.id && w.hostId === p.hostId).map(w => ({ id: w.id, name: w.name })), reason: detectionError || (old?.source === 'manual' && !found ? '手動關聯已失效，請重新確認；不會自動覆蓋。' : p.hostId !== 'local' ? '遠端專案請手動關聯。' : picks.ids.length > 1 ? '多個候選存放庫，請手動選擇。' : !link ? '沒有可確認的 TFS Remote；可手動關聯。' : '') })
    }
    if (base !== getBase()) throw new Error('TFS Collection 已變更，請重新偵測關聯。')
    const retained = links.filter(l => l.collection !== base || !ps.projects.some(p => p.id === l.projectId && p.hostId === l.hostId))
    const current = rows.map(r => r.link).filter(Boolean)
    await this.store.set(KEY, [...retained, ...current].slice(-300))
    this.rows = rows
    this.links = [...retained, ...current].slice(-300)
    this.at = Date.now()
    return { supported: true, rows: this.rows }
  }
  set(input: any): Promise<any> {
    const task = this.writes.then(() => this.save(input))
    this.writes = task.catch(() => {})
    return task
  }
  private async save(input: any) {
    await this.inventory()
    const row = this.rows.find(r => r.id === input?.projectId && r.hostId === input?.hostId)
    if (!row) throw new Error('找不到 Orca 專案，請重新偵測。')
    const base = getBase()
    const repos = await this.repositories(true)
    if (base !== getBase()) throw new Error('TFS Collection 已變更，請重新確認關聯。')
    const repo = input.repoId ? repos.find(r => r.id === input.repoId && r.projectId === input.tfsProjectId) : null
    if (input.repoId && !repo) throw new Error('存放庫已刪除或權限不足，請重新選擇。')
    const links = this.links.filter(l => !(l.projectId === row.id && l.hostId === row.hostId && l.collection === getBase()))
    // Explicitly unlinked projects stay unlinked across restarts.
    if (!repo) links.push({ projectId: row.id, hostId: row.hostId, collection: getBase(), tfsProjectId: '', repoId: '', source: 'none' })
    if (repo) links.push({ projectId: row.id, hostId: row.hostId, collection: getBase(), tfsProjectId: repo.projectId, repoId: repo.id, source: 'manual' })
    await this.store.set(KEY, links.slice(-300))
    this.at = 0
    return this.inventory()
  }
  async open(input: any) {
    if (!this.orca.host.has('workspace.open')) throw new Error('此 Orca 版本不支援開啟 Workspace。')
    await this.inventory()
    const row = this.rows.find(r => r.state === 'linked' && r.link.repoId === input?.repoId && r.link.tfsProjectId === input?.tfsProjectId && r.workspaces.some((w: any) => w.id === input?.workspaceId))
    if (!row) throw new Error('Workspace 已不存在或關聯已失效，請重新偵測。')
    return this.orca.host.call('workspace.open', { workspaceId: String(input.workspaceId) }).catch(() => { throw new Error('無法開啟對應 Workspace，請確認 Workspace 仍存在且已授予開啟權限。') })
  }
  async scope(range: string): Promise<{ targets?: string[]; warning?: string }> {
    if (!range || range === 'all') return {}
    if (!['orca', 'workspace'].includes(range)) throw new Error('無效的查詢範圍。')
    const inventory = await this.inventory()
    if (!inventory.supported) throw new Error(inventory.warning)
    let rows = this.rows
    if (range === 'workspace') {
      const context = await this.orca.host.call('workspace.readContext', {}).catch(() => { throw new Error('無法讀取目前 Workspace，請確認讀取權限與主機連線。') })
      if (!context?.workspaceId) return { targets: [], warning: '沒有可辨識的目前 Workspace，請重新偵測或瀏覽全部 TFS。' }
      if (!rows.some(r => r.workspaces.some((w: any) => w.id === context.workspaceId))) {
        // A newly created Workspace may not be in the five-minute inventory yet.
        // Read only the host's Workspace list; do not rescan Git or TFS on every switch.
        const ws = await this.orca.host.call('workspace.list', {}).catch(() => { throw new Error('無法重新讀取 Workspace 清單，請稍後重新偵測。') })
        if (ws.truncated) throw new Error('Workspace 清單已截斷，無法安全確認目前範圍。')
        for (const row of rows) row.workspaces = ws.workspaces.filter(w => w.projectId === row.id && w.hostId === row.hostId).map(w => ({ id: w.id, name: w.name }))
      }
      rows = rows.filter(r => r.workspaces.some((w: any) => w.id === context.workspaceId))
      if (rows.length > 1) return { targets: [], warning: '目前 Workspace 對應多個 Orca 專案，無法安全決定存放庫，請重新確認關聯。' }
    }
    const targets = [...new Set<string>(rows.filter(r => r.state === 'linked').map(r => r.link.repoId))].sort()
    const missing = rows.filter(r => r.state !== 'linked').length
    return { targets, warning: !targets.length ? '目前範圍沒有有效關聯，請手動關聯、重新偵測或瀏覽全部 TFS。' : missing ? '部分 Orca 專案未關聯或關聯失效，本次只查詢已成功關聯的存放庫。' : '' }
  }
}

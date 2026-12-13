// Test-only fake of the TFS REST API used by the worker (no network). Not loaded by the plugin at runtime.
import type { JsonGet } from '../src/core'

export const g = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
export type FakePr = { id: number; project: string; repo: string; title: string; status: 'active' | 'completed' | 'abandoned'; creator: string; reviewers?: { id: string; vote: number; isContainer?: boolean; isRequired?: boolean; displayName?: string }[]; commit?: string; draft?: boolean; created?: string; closed?: string; description?: string
  /** Stage 4 detail extras: raw TFS answers per sub-resource; `fail` maps a part to an HTTP status. */
  extra?: { threads?: any[]; iterations?: any[]; changes?: any[]; commits?: any[]; workItems?: number[]; wit?: Record<number, any>; policies?: any[]; policiesIgnoreSkip?: boolean; commitsRepeatToken?: boolean; fail?: Record<string, number> } }

export function fakeTfs(base: string) {
  const projects = [{ id: g(1), name: 'DEMO-001', description: '範例一' }, { id: g(2), name: 'DEMO-002', description: '範例二' }]
  const repos: Record<string, { id: string; name: string }[]> = { [g(1)]: [{ id: g(11), name: 'web' }, { id: g(12), name: 'api' }], [g(2)]: [{ id: g(21), name: 'web' }] }
  const people: Record<string, string> = { [g(101)]: '王小明', [g(102)]: '陳美玲', [g(103)]: '林志豪' }
  const prs: FakePr[] = []
  const calls: { path: string; params: Record<string, string> }[] = []
  const state = { me: g(101), groups: [g(201)], fail: new Set<string>(), failAll: '', delayMs: 0, aborted: 0, identityFails: false, instance: g(900), delayFor: null as null | ((path: string) => number) }
  const repoOf = (id: string) => Object.values(repos).flat().find(r => r.id === id)!
  const raw = (p: FakePr) => ({
    repository: { id: p.repo, name: repoOf(p.repo).name, project: { id: p.project } }, pullRequestId: p.id, status: p.status, isDraft: !!p.draft,
    createdBy: { id: p.creator, displayName: people[p.creator] || 'X', uniqueName: 'EXAMPLE\\' + p.creator.slice(-3) }, title: p.title,
    creationDate: p.created || '2026-11-01T00:00:00Z', closedDate: p.closed, sourceRefName: 'refs/heads/f' + p.id, targetRefName: 'refs/heads/main',
    reviewers: p.reviewers || [], lastMergeSourceCommit: { commitId: p.commit || 'a'.repeat(40) }, lastMergeTargetCommit: { commitId: 'b'.repeat(40) },
    description: p.description ?? '說明 ' + p.id, mergeStatus: 'succeeded', artifactId: 'vstfs:///CodeReview/CodeReviewId/' + p.project + '/' + p.id, _links: { web: { href: base + '/' + p.project + '/_git/' + p.repo + '/pullrequest/' + p.id } },
  })
  const page = (list: any[], params: Record<string, string>) => { const skip = Number(params.$skip || 0), top = Number(params.$top || 100); return { body: { value: list.slice(skip, skip + top) }, token: '' } }
  // The answer is taken when the request arrives (like a server), then delivered after the delay, so a slow
  // request can bring back data that is older than a later, faster one. Bodies go through JSON like the real answers.
  const get: JsonGet = async (path, params, signal) => {
    calls.push({ path, params })
    let answer: () => { body: any; token: string }
    try { const r = respond(path, params); answer = () => JSON.parse(JSON.stringify(r)) } catch (e) { answer = () => { throw e } }
    const delay = state.delayFor ? state.delayFor(path) : state.delayMs
    if (delay) await new Promise<void>((resolve, reject) => { const t = setTimeout(resolve, delay); signal.addEventListener('abort', () => { clearTimeout(t); state.aborted++; reject(new Error('查詢已取消')) }, { once: true }) })
    signal.throwIfAborted()
    return answer()
  }
  const fail = (status: number): never => { throw Object.assign(new Error(status === 404 ? 'TFS 找不到此資源（HTTP 404）' : 'TFS HTTP ' + status + '（無權限或服務失敗，未完成）'), status === 404 ? { status } : {}) }
  const respond = (path: string, params: Record<string, string>): { body: any; token: string } => {
    if (state.failAll) throw new Error(state.failAll)
    if (path === '/_apis/connectionData') return { body: { instanceId: state.instance, authenticatedUser: { id: state.me, displayName: people[state.me] } }, token: '' }
    if (path === '/_apis/identities') {
      if (state.identityFails) throw new Error('HTTP 500')
      if (params.identityIds) return { body: { value: [{ id: state.me, memberOf: state.groups.map(x => 'desc-' + x) }] }, token: '' }
      return { body: { value: params.descriptors.split(',').map(d => ({ id: d.slice(5) })) }, token: '' }
    }
    if (path === '/_apis/projects') return page(projects, params)
    if (path === '/_apis/git/repositories') return { body: { value: Object.entries(repos).flatMap(([p, list]) => list.map(r => ({ ...r, project: { id: p, name: projects.find(x => x.id === p)!.name } }))) }, token: '' }
    let m = /^\/_apis\/git\/pullrequests\/(\d+)$/.exec(path)
    if (m) { const pr = prs.find(p => p.id === Number(m![1])); if (!pr) throw Object.assign(new Error('TFS 找不到此資源（HTTP 404）'), { status: 404 }); return { body: raw(pr), token: '' } }
    m = /^\/([^/]+)\/_apis\/git\/repositories$/.exec(path)
    if (m) return { body: { value: repos[m[1]] || [] }, token: '' }
    m = /^\/([^/]+)\/_apis\/git\/repositories\/([^/]+)\/pullrequests\/(\d+)(\/iterations|\/threads|\/iterations\/\d+\/changes|\/commits|\/workitems)?$/.exec(path)
    if (m) {
      const pr = prs.find(p => p.project === m![1] && p.repo === m![2] && p.id === Number(m![3]))
      if (!pr) throw new Error('TFS 找不到此資源（HTTP 404）')
      const x = pr.extra || {}, part = !m[4] ? '' : /changes$/.test(m[4]) ? 'changes' : m[4].slice(1)
      if (part && x.fail?.[part]) fail(x.fail[part])
      if (m[4] === '/iterations') return { body: { value: x.iterations ?? [{ id: 1, createdDate: '2026-11-02T00:00:00Z' }] }, token: '' }
      if (m[4] === '/threads') return { body: { value: x.threads ?? [{ lastUpdatedDate: '2026-11-03T00:00:00Z' }] }, token: '' }
      if (part === 'changes') { const all = x.changes ?? [], skip = Number(params.$skip || 0), top = Number(params.$top || 100), next = skip + top; return { body: { changeEntries: all.slice(skip, next), ...(next < all.length ? { nextSkip: next, nextTop: top } : {}) }, token: '' } }
      if (m[4] === '/commits' && x.commitsRepeatToken) return { body: { count: 1, value: [{ commitId: 'c' }] }, token: 'same' }
      if (m[4] === '/commits') { const all = x.commits ?? [], start = Number(params.continuationToken || 0), top = Number(params.$top || 100), next = start + top; return { body: { count: Math.min(top, all.length - start), value: all.slice(start, next) }, token: next < all.length ? String(next) : '' } }
      if (m[4] === '/workitems') return { body: { count: (x.workItems ?? []).length, value: (x.workItems ?? []).map(id => ({ id: String(id), url: base + '/_apis/wit/workItems/' + id })) }, token: '' }
      return { body: raw(pr), token: '' }
    }
    if (path === '/_apis/wit/workitems') {
      const pr = prs.find(p => p.extra?.wit), wit = pr?.extra?.wit || {}
      if (pr?.extra?.fail?.wit) fail(pr.extra.fail.wit)
      return { body: { count: 0, value: params.ids.split(',').map(Number).map(id => wit[id] ? { id, rev: 1, fields: wit[id] } : null) }, token: '' }
    }
    m = /^\/([^/]+)\/_apis\/policy\/evaluations$/.exec(path)
    if (m) {
      if (params['api-version'] !== '5.0-preview.1') fail(400)
      const id = Number(/\/(\d+)$/.exec(params.artifactId)?.[1]), pr = prs.find(p => p.project === m![1] && p.id === id)
      if (!pr) fail(404)
      if (pr!.extra?.fail?.policies) fail(pr!.extra.fail.policies)
      // Paged with $top/$skip and no continuation token, as on the company TFS; optionally a server that ignores $skip.
      const all = pr!.extra?.policies ?? [], skip = pr!.extra?.policiesIgnoreSkip ? 0 : Number(params.$skip || 0), top = Number(params.$top || 1000)
      return { body: { count: 0, value: all.slice(skip, skip + top) }, token: '' }
    }
    m = /^\/([^/]+)\/_apis\/git(?:\/repositories\/([^/]+))?\/pullrequests$/.exec(path)
    if (m) {
      if (state.fail.has(m[1])) throw new Error('TFS HTTP 500（無權限或服務失敗，未完成）')
      const status = params['searchCriteria.status'], creator = params['searchCriteria.creatorId']
      const list = prs.filter(p => p.project === m![1] && (!m![2] || p.repo === m![2]) && (status === 'all' || p.status === status) && (!creator || p.creator === creator)).sort((a, b) => b.id - a.id)
      return page(list.map(raw), params)
    }
    throw new Error('unexpected path ' + path)
  }
  const add = (p: Partial<FakePr> & { id: number }) => { const full: FakePr = { project: g(1), repo: g(11), title: 'PR ' + p.id, status: 'active', creator: g(102), ...p }; prs.push(full); return full }
  return { get, prs, calls, state, projects, repos, add, prCalls: () => calls.filter(c => /pullrequests$/.test(c.path)).length, idCalls: () => calls.filter(c => /^\/_apis\/git\/pullrequests\/\d+$/.test(c.path)).length }
}

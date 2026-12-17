// Shared test harness for the v0.7.2 task engine (cli-tasks / cli-acceptance tests). Test-only, never loaded by the plugin.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createReviewHistory } from '../src/review-history'
import { createTaskEngine, type CliTask, type TargetNow, type TaskDeps } from '../src/review-tasks'
import { fakeOrca, BOT_A } from './fake-orca'

export const BASE = 'https://tfs.example.com/tfs/DefaultCollection'
const P = '00000000-0000-4000-8000-000000000001', R = '00000000-0000-4000-8000-000000000011'
export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
export const FAST = { waitSeconds: 1, pollMs: 1, readFirstMs: 1, readMaxMs: 5, errorBaseMs: 1, errorMaxMs: 5, sendCheckMs: 1, verifyMs: 1, watchMs: 2 }

export function harness(o: { storage?: Map<string, unknown>; orca?: ReturnType<typeof fakeOrca>; dir?: string; timing?: any; skillOf?: TaskDeps['skillOf']; skillBusy?: TaskDeps['skillBusy']; targetDelay?: number; storageDelay?: number
  /** v0.9.0 chat continuation (absent: the engine behaves as v0.8.7, a new chat every time). */
  chats?: TaskDeps['chats']; reuseLimit?: TaskDeps['reuseLimit']; soulOf?: TaskDeps['soulOf']
  /** v0.9.1 reopen a closed review chat's tab before continuing it; a finished review is reported. */
  reopenTab?: TaskDeps['reopenTab']; onFinished?: TaskDeps['onFinished'] } = {}) {
  const orca = o.orca ?? fakeOrca()
  const store = o.storage ?? new Map<string, unknown>()
  // storageDelay: orca.storage is an IPC round trip in Orca; concurrent steps then interleave like they do there.
  // Replies of reads waiting at the same moment are delivered together (one tick), as IPC answers can arrive back to back.
  let batch: (() => void)[] = []
  const delivered = () => new Promise<void>(r => { batch.push(r); if (batch.length === 1) setTimeout(() => { const b = batch; batch = []; for (const f of b) f() }, o.storageDelay) })
  const storage = { get: async (k: string) => { if (o.storageDelay) await delivered(); return store.get(k) ?? null }, set: async (k: string, v: unknown) => { store.set(k, JSON.parse(JSON.stringify(v))) } }
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'tfspr-cli-'))
  const real = createReviewHistory(join(dir, 'history'))
  const ctl = { historyOn: true, historyFail: 0, target: null as TargetNow | null, version: { sourceSha: 'a'.repeat(40), targetSha: 'b'.repeat(40) } as any, paused: '', versionFail: 0, inTarget: 0, maxInTarget: 0, targetThrow: 0, clock: Date.parse('2026-12-12T10:00:00Z') }
  const mirrored: CliTask[] = []
  const engine = createTaskEngine({
    cli: orca.cli, storage, now: () => ctl.clock, timing: { ...FAST, ...(o.timing || {}) }, briefDir: join(dir, 'briefs'), paused: () => ctl.paused,
    history: () => ctl.historyOn ? { ingest: (input: any, source?: string) => { if (ctl.historyFail) { ctl.historyFail--; return false } return real.ingest(input, source) } } : undefined,
    mirror: async t => { mirrored.push(JSON.parse(JSON.stringify(t))) },
    targetOf: async t => { ctl.inTarget++; ctl.maxInTarget = Math.max(ctl.maxInTarget, ctl.inTarget); try { if (o.targetDelay) await sleep(o.targetDelay); if (ctl.targetThrow) { ctl.targetThrow--; throw new Error('target exploded') } return ctl.target ?? { ok: true, snapshot: t.snapshot } } finally { ctl.inTarget-- } },
    skillOf: o.skillOf, skillBusy: o.skillBusy, chats: o.chats, reuseLimit: o.reuseLimit, soulOf: o.soulOf, reopenTab: o.reopenTab, onFinished: o.onFinished,
    prVersion: async () => { if (ctl.versionFail) { ctl.versionFail--; return null } return ctl.version },
  })
  const at = new Date(ctl.clock).toISOString()
  const task = (n = 42, extra: Partial<CliTask> = {}): CliTask => ({ comm: 2, requestId: randomUUID(), prKey: 'c|' + P + '|' + R + '|' + n, prId: n, prUrl: BASE + '/p/_git/r/pullrequest/' + n, sha: 'a'.repeat(40), targetSha: 'b'.repeat(40), projectId: P, repositoryId: R, collection: BASE,
    botId: BOT_A, botName: 'PR 審核', mode: 'direct', snapshot: { botId: BOT_A, botName: 'PR 審核', agent: 'claude', model: '', effort: '', mode: 'direct', rev: 1, routeSource: 'global' }, reviewKind: 'initial',
    state: 'queued', task: 'queued', seq: 0, at, updatedAt: at, chatMode: 'review', attempts: { launch: 0, send: 0, errors: 0, reads: 0, sendChecks: 0 }, ...extra } as CliTask)
  const get = (id: string) => engine.get(id)
  const until = async (id: string, pred: (t: CliTask) => boolean, ms = 4000) => {
    const end = Date.now() + ms
    let t: CliTask | undefined
    while (Date.now() < end) { t = await get(id); if (t && pred(t)) return t; await sleep(3) }
    throw new Error('timed out; task is ' + JSON.stringify(t && { task: t.task, code: t.taskCode, note: t.taskNote, err: t.lastError }))
  }
  const record = (id: string) => real.query({ requestId: id })[0]
  const done = () => { engine.stop(); if (!o.dir) rmSync(dir, { recursive: true, force: true }) }
  return { orca, store, engine, ctl, task, get, until, record, mirrored, real, dir, done }
}
/** Review chats only (not Home chats). */
export const reviewChats = (h: ReturnType<typeof harness>) => [...h.orca.chats.values()].filter(c => !c.home)
export const userMessages = (c: any) => c.entries.filter((e: any) => e.role === 'user').length


import type { PR } from './core'

export type CacheMode = 'low' | 'balanced' | 'performance'
/** Extra PRs kept beyond what an open list shows, shared by every project and repository. */
export const CACHE_LIMITS: Record<CacheMode, { entries: number; bytes: number }> = {
  low: { entries: 0, bytes: 0 },
  balanced: { entries: 500, bytes: 3 * 1024 * 1024 },
  performance: { entries: 2000, bytes: 12 * 1024 * 1024 },
}
/**
 * How each mode reads TFS. A smaller page means a smaller JSON response held at once (a TFS PR is about
 * 9 KB of JSON, mostly reviewers and completion options), fewer parallel projects mean fewer responses
 * at once. `retainRange` keeps the whole TFS range only while a read runs, so another search over the same
 * range can share the read; without it (low) a read keeps only the PRs its searches match.
 */
export const MODE_PROFILES: Record<CacheMode, { pageSize: number; concurrency: number; retainRange: boolean; activity: number }> = {
  low: { pageSize: 250, concurrency: 2, retainRange: false, activity: 300 },
  // Same reads as v0.3.0: measured on the real TFS, 500 per page with 3 projects at once was ~30% slower
  // (5.5 s vs 4.2 s for all 11.7k PRs) without a lower worker RSS.
  balanced: { pageSize: 1000, concurrency: 4, retainRange: true, activity: 2000 },
  performance: { pageSize: 1000, concurrency: 4, retainRange: true, activity: 3000 },
}
export const cacheModeOf = (value: unknown): CacheMode => value === 'low' || value === 'performance' ? value : 'balanced'

/** Rough V8 size of one row: strings plus object overhead. Shared (interned) strings are counted per row, so this over-estimates. */
export function approxBytes(pr: PR): number {
  return 200 + 2 * (pr.key.length + pr.title.length + pr.web.length + pr.created.length + pr.closed.length + pr.sourceCommit.length + pr.source.length) + pr.reviewers.length * 48
}

/**
 * Least recently used PRs kept outside the open lists, so the next search can answer at once.
 * It holds the same objects the lists hold (see RowRegistry), never a second copy. Rows go first once
 * either the row or the byte limit is passed.
 */
export class PrStore {
  private map = new Map<string, { pr: PR; bytes: number }>()
  private total = 0
  hits = 0
  misses = 0
  constructor(private limit = CACHE_LIMITS.balanced) {}
  get size() { return this.map.size }
  get bytes() { return this.total }
  get limits() { return this.limit }
  setLimits(limit: { entries: number; bytes: number }) { this.limit = limit; this.trim() }
  get(key: string): PR | undefined {
    const hit = this.map.get(key)
    if (!hit) { this.misses++; return undefined }
    this.hits++; this.map.delete(key); this.map.set(key, hit); return hit.pr
  }
  peek(key: string): PR | undefined { return this.map.get(key)?.pr }
  /** Keeps `pr` as the most recently used row (low mode keeps nothing) and returns it. */
  upsert(pr: PR): PR {
    if (this.limit.entries <= 0) return pr
    const hit = this.map.get(pr.key)
    if (hit) { this.total -= hit.bytes; this.map.delete(pr.key) }
    const bytes = approxBytes(pr)
    this.map.set(pr.key, { pr, bytes }); this.total += bytes
    this.trim(); return pr
  }
  delete(key: string) { const hit = this.map.get(key); if (hit) { this.total -= hit.bytes; this.map.delete(key) } }
  values(): IterableIterator<PR> { const it = this.map.values(); return (function* () { for (const v of it) yield v.pr })() }
  clear() { this.map.clear(); this.total = 0 }
  resetStats() { this.hits = 0; this.misses = 0 }
  private trim() {
    for (const [key, v] of this.map) {
      if (this.map.size <= this.limit.entries && this.total <= this.limit.bytes) break
      this.map.delete(key); this.total -= v.bytes
    }
  }
}

/**
 * One object per PR for the whole worker. Lists, the LRU cache, a running read and an open detail all
 * share it, so a PR that two lists show is stored once and an update reaches every list. The registry
 * itself holds nothing: an object no list or cache uses any more is garbage collected as usual.
 */
export class RowRegistry {
  private map = new Map<string, WeakRef<PR>>()
  private gone = new FinalizationRegistry<string>(key => { const ref = this.map.get(key); if (ref && ref.deref() === undefined) this.map.delete(key) })
  get(key: string): PR | undefined { return this.map.get(key)?.deref() }
  /** The shared object for this PR: the live one, updated in place unless `pr` is an older read. */
  adopt(pr: PR): PR {
    const live = this.get(pr.key)
    if (live) { if (live !== pr && pr.at >= live.at) Object.assign(live, pr); return live }
    this.map.set(pr.key, new WeakRef(pr)); this.gone.register(pr, pr.key)
    return pr
  }
  /** Entries not yet collected; an upper bound of the PR objects alive in the worker. */
  get size() { return this.map.size }
  clear() { this.map.clear() }
}

/** Small time-limited cache for projects, repositories, identity and activity. */
export class TtlCache<T> {
  private map = new Map<string, { value: T; at: number }>()
  constructor(private ttlMs: number, private max = 500, private now: () => number = Date.now) {}
  get(key: string): T | undefined {
    const hit = this.map.get(key)
    if (!hit) return undefined
    if (this.now() - hit.at > this.ttlMs) { this.map.delete(key); return undefined }
    return hit.value
  }
  set(key: string, value: T) {
    this.map.delete(key); this.map.set(key, { value, at: this.now() })
    this.trim()
  }
  /** The entry even after its lifetime (never removed here); `expired` says whether `get` would still answer it. */
  peek(key: string): { value: T; expired: boolean; at: number } | undefined {
    const hit = this.map.get(key)
    return hit ? { value: hit.value, expired: this.now() - hit.at > this.ttlMs, at: hit.at } : undefined
  }
  setMax(max: number) { this.max = max; this.trim() }
  delete(key: string) { this.map.delete(key) }
  clear() { this.map.clear() }
  get size() { return this.map.size }
  private trim() { while (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string) }
}

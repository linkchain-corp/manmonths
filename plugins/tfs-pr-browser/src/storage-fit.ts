/**
 * v0.10.1 keeps one Orca storage value under Orca's size limit. Orca refuses a plugin storage value over 262,144 bytes
 * (UTF-8 JSON), and the task list and the dispatch ledgers are one value each: counting days or entries is not enough.
 *
 * Nothing changes below STORAGE_BUDGET. Above it, the oldest records that may be touched first lose the long text of
 * their Bot replies (phase, time, conclusion and counts stay), and only when that is not enough are dropped, oldest
 * first. Protected records (unfinished ones, the one being written) are never touched; when they alone are too large
 * the write is left to fail and the caller shows it.
 */
export const STORAGE_LIMIT = 262144
/** Kept free: the records of running tasks grow (a result is about 5 KB) between two writes. */
export const STORAGE_BUDGET = 200 * 1024
/** A reply shorter than this is not worth cutting. */
const SLIM_MIN = 600
const LINE_MAX = 160

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v) ?? '', 'utf8')
/** Size of the stored object: braces, and per entry its key, a colon and a comma. */
const entryBytes = (key: string, value: unknown) => bytes(key) + bytes(value) + 2
export const storeBytes = (entries: [string, unknown][]) => entries.reduce((n, [k, v]) => n + entryBytes(k, v), 2)

const plain = (l: string) => l.replace(/\*\*|__/g, '').replace(/^[\s#>*\-•]+/, '').trim()
const TOTAL = /^(?:問題總數|問題總計|未修正問題總數)\s*[：:]\s*\d{1,6}\s*(?:項|個|件)?$/
const LEVEL = /(?:嚴重|高|中|低)\s*[：:]?\s*\d{1,3}/
/**
 * The lines the conclusion is read from (review-history `conclusion`, ui-helpers `parseConclusion`): the first line,
 * the reason after it, the counts per level within the first 13 lines, and a stated total anywhere.
 */
export function slimBody(body: string): string {
  const lines = body.split(/\r?\n/).filter(l => plain(l))
  return lines.filter((l, i) => i < 2 || i < 13 && plain(l).length <= LINE_MAX && LEVEL.test(l) || TOTAL.test(plain(l))).map(l => l.length > LINE_MAX ? l.slice(0, LINE_MAX) + '…' : l).join('\n')
}
/** Replies without their long text, marked `trimmed`; the same array when there is nothing to cut. */
export function slimReplies<T extends { body?: unknown; trimmed?: boolean }>(replies: T[]): T[] {
  let cut = false
  const out = replies.map(r => {
    if (!r || r.trimmed || typeof r.body !== 'string' || Buffer.byteLength(r.body, 'utf8') < SLIM_MIN) return r
    const body = slimBody(r.body)
    if (body.length >= r.body.length) return r
    cut = true
    return { ...r, body, trimmed: true }
  })
  return cut ? out : replies
}
/** The replies of `a`, with the full text of `b` where `a` only has the cut version of the same reply. */
export function fullerReplies(a: any[] | undefined, b: any[] | undefined): any[] | undefined {
  if (!a?.some(r => r?.trimmed) || !b?.length) return a
  return a.map(r => r?.trimmed ? b.find(x => x && !x.trimmed && x.id === r.id && x.phase === r.phase) ?? r : r)
}

/** `entries` newest first. Returns what to store, in the same order; the given records are not modified. */
export function fitEntries<T extends { replies?: any[] }>(entries: [string, T][], isProtected: (value: T, key: string) => boolean, budget = STORAGE_BUDGET): [string, T][] {
  let total = storeBytes(entries)
  if (total <= budget) return entries
  const out: ([string, T] | null)[] = [...entries]
  const oldest = entries.map((_, i) => i).filter(i => !isProtected(entries[i][1], entries[i][0])).reverse()
  for (const i of oldest) {
    if (total <= budget) break
    const [key, value] = entries[i], replies = value.replies
    const slim = Array.isArray(replies) ? slimReplies(replies) : replies
    if (slim === replies) continue
    out[i] = [key, { ...value, replies: slim }]
    total -= entryBytes(key, value) - entryBytes(key, out[i]![1])
  }
  for (const i of oldest) {
    if (total <= budget) break
    total -= entryBytes(out[i]![0], out[i]![1])
    out[i] = null
  }
  return out.filter((e): e is [string, T] => !!e)
}

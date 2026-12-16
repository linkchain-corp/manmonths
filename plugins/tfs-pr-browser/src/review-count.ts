/** A Collection-wide count, independent of every panel's filters. Never persists PR data (only the three counts). */
export const COUNT_ROLES = ['all', 'review', 'mine'] as const
type CountRole = typeof COUNT_ROLES[number]
type CountStatus = { text: string; tooltip: string; tone: 'neutral' | 'accent' | 'warning' | 'success' }
const LABELS = { all: '全部 PR', review: '待我審核 PR', mine: '我建立的 PR' }
const TONES = { all: 'accent', review: 'warning', mine: 'success' } as const
/** The status-bar read's own list in the sync engine; v0.8.4 marks its reads as the background auto sync. */
export const COUNTER_PANEL = '__review_notification__'
export const DEFAULT_NOTE = '每 4 秒輪播；每 5 分鐘更新資料，不受清單篩選影響。'

function valueOf(s: any, role: CountRole): string {
  if (!s || !['complete', 'partial'].includes(s.state)) return '—'
  if (role !== 'all' && !s.me?.known) return '—'
  const n = s.stats?.[role]
  if (!Number.isSafeInteger(n) || n < 0) return '—'
  const partial = s.state !== 'complete' || role === 'review' && !s.stats.reviewComplete || role === 'mine' && !s.stats.mineComplete
  return String(n) + (partial ? '+' : '')
}

/** `note`: v0.8.4 the auto sync line (interval, last success, failure kept); defaults to the v0.8.3 text. */
export function reviewCountStatus(s: any, role: CountRole = 'review', note = DEFAULT_NOTE): CountStatus {
  const value = valueOf(s, role), text = LABELS[role] + ' ' + value
  if (!s) return { text, tooltip: '請先設定 TFS Collection 網址', tone: 'neutral' }
  const tooltip = '整個 Collection 的作用中 PR\n' + COUNT_ROLES.map(r => LABELS[r] + ' ' + valueOf(s, r)).join(' · ') + '\n' + note + '\n+ 表示至少此數量（資料或群組身分不完整）；— 表示無法確認。'
  return { text, tooltip, tone: value === '—' || value.endsWith('+') ? 'warning' : TONES[role] }
}
/** The counts kept across a worker restart (no PR data). */
export function countSnapshot(s: any): { state: string; me: { known: boolean }; stats: Record<string, number | boolean> } | null {
  if (!s || !['complete', 'partial'].includes(s.state)) return null
  const st = s.stats ?? {}, num = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : -1
  return { state: s.state, me: { known: !!s.me?.known }, stats: { all: num(st.all), review: num(st.review), mine: num(st.mine), reviewComplete: !!st.reviewComplete, mineComplete: !!st.mineComplete } }
}

export type CounterResult = { ok: boolean; state: string; error?: string; skipped?: string }
export type CounterOptions = {
  /** The tooltip's update line (v0.8.4 auto sync status); read at every repaint. */
  note?: () => string
  /** A successful read was shown (the worker keeps its counts for the next start). */
  shown?: (summary: any) => void
}
export function createReviewCounter(engine: { query: (panel: string, input: any) => any; wait: (panel: string) => Promise<any>; release: (panel: string) => unknown }, base: () => string, update: (status: ReturnType<typeof reviewCountStatus>) => Promise<unknown>, options: CounterOptions = {}) {
  const panel = COUNTER_PANEL
  let generation = 0, running: Promise<CounterResult> | null = null, stopped = false, index = 0
  /** The last good summary (kept when a later read fails: the status bar keeps its counts) and the failure since. */
  let summary: any = null, failure = ''
  const note = () => { const n = options.note?.() || DEFAULT_NOTE; return failure ? failure + '\n' + n : n }
  const frame = () => reviewCountStatus(summary, COUNT_ROLES[index], note())
  const paint = () => summary ? update(frame()) : Promise.resolve()
  /** No counts yet: with a connection it waits for the first sync (the note says when), without one it asks for it. */
  const empty = () => base() ? { text: LABELS.all + ' —', tooltip: '尚未取得數量。\n' + note(), tone: 'neutral' as const } : reviewCountStatus(null, 'all')
  const rotate = async () => { if (stopped || !summary) return; index = (index + 1) % COUNT_ROLES.length; await update(frame()).catch(() => {}) }
  const reset = () => { if (stopped) return; generation++; engine.release(panel); summary = null; failure = ''; index = 0; void update(empty()).catch(() => {}) }
  const refresh = (): Promise<CounterResult> => {
    if (stopped) return Promise.resolve({ ok: false, state: 'stopped', skipped: 'stopped' })
    if (running) return running
    if (!base()) { reset(); return Promise.resolve({ ok: false, state: 'none', skipped: 'no_connection' }) }
    const token = generation
    // A failed read keeps the counts shown (marked in the tooltip); without counts yet it shows —.
    const failed = async (message: string, state: string): Promise<CounterResult> => {
      const at = new Date(), hh = String(at.getHours()).padStart(2, '0'), mm = String(at.getMinutes()).padStart(2, '0')
      failure = '最後一次同步失敗（' + hh + ':' + mm + '）：' + message.slice(0, 120) + (summary ? '；以下為先前成功同步的數量。' : '')
      if (summary) await paint().catch(() => {})
      else await update(reviewCountStatus({ state: 'error' }, 'all', note())).catch(() => {})
      return { ok: false, state, error: message.slice(0, 200) }
    }
    const p = (async (): Promise<CounterResult> => {
      try {
        engine.query(panel, { requestId: 'notification', force: true, origin: 'background', query: { statuses: ['active'], scope: 'review' } })
        const s = await engine.wait(panel)
        if (stopped || token !== generation) return { ok: false, state: 'stale', skipped: 'stale' }
        if (s && (s.state === 'complete' || s.state === 'partial')) {
          summary = s; failure = ''
          try { options.shown?.(s) } catch {}
          await paint().catch(() => {})
          return { ok: true, state: s.state, ...(s.state === 'partial' ? { error: (s.errors?.length || 0) + ' 個專案或存放庫失敗' } : {}) }
        }
        return failed(String(s?.error || s?.state || '未知錯誤'), String(s?.state || 'error'))
      } catch (e) {
        if (stopped || token !== generation) return { ok: false, state: 'stale', skipped: 'stale' }
        return failed(String((e as Error)?.message || e), 'error')
      }
      finally { if (token === generation) engine.release(panel) }
    })()
    running = p
    void p.finally(() => { if (running === p) running = null; if (!stopped && token !== generation && base()) void refresh() })
    return p
  }
  /** Counts kept from before a worker restart, shown until the next read (marked in the tooltip by `note`). */
  const restore = (snapshot: any) => { if (stopped || summary || !snapshot || !base()) return; summary = snapshot; void paint().catch(() => {}) }
  return { refresh, rotate, reset, restore, repaint: () => { if (!stopped) void (summary ? paint() : update(empty())).catch(() => {}) }, get summary() { return summary }, stop: () => { stopped = true; generation++; summary = null; engine.release(panel) } }
}

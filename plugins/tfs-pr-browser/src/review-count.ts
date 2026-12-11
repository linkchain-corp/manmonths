/** A Collection-wide count, independent of every panel's filters. Never persists PR data. */
export const COUNT_ROLES = ['all', 'review', 'mine'] as const
type CountRole = typeof COUNT_ROLES[number]
type CountStatus = { text: string; tooltip: string; tone: 'neutral' | 'accent' | 'warning' | 'success' }
const LABELS = { all: '全部 PR', review: '待我審核 PR', mine: '我建立的 PR' }
const TONES = { all: 'accent', review: 'warning', mine: 'success' } as const

function valueOf(s: any, role: CountRole): string {
  if (!s || !['complete', 'partial'].includes(s.state)) return '—'
  if (role !== 'all' && !s.me?.known) return '—'
  const n = s.stats?.[role]
  if (!Number.isSafeInteger(n) || n < 0) return '—'
  const partial = s.state !== 'complete' || role === 'review' && !s.stats.reviewComplete || role === 'mine' && !s.stats.mineComplete
  return String(n) + (partial ? '+' : '')
}

export function reviewCountStatus(s: any, role: CountRole = 'review'): CountStatus {
  const value = valueOf(s, role), text = LABELS[role] + ' ' + value
  if (!s) return { text, tooltip: '請先設定 TFS Collection 網址', tone: 'neutral' }
  const tooltip = '整個 Collection 的作用中 PR\n' + COUNT_ROLES.map(r => LABELS[r] + ' ' + valueOf(s, r)).join(' · ') + '\n每 4 秒輪播；每 5 分鐘更新資料，不受清單篩選影響。+ 表示至少此數量（資料或群組身分不完整）；— 表示無法確認。'
  return { text, tooltip, tone: value === '—' || value.endsWith('+') ? 'warning' : TONES[role] }
}

export function createReviewCounter(engine: { query: (panel: string, input: any) => any; wait: (panel: string) => Promise<any>; release: (panel: string) => unknown }, base: () => string, update: (status: ReturnType<typeof reviewCountStatus>) => Promise<unknown>) {
  const panel = '__review_notification__'
  let generation = 0, running = false, stopped = false, index = 0
  let frames: CountStatus[] | null = null
  const show = (summary: any) => { frames = COUNT_ROLES.map(role => reviewCountStatus(summary, role)); return update(frames[index]) }
  const rotate = async () => { if (stopped || !frames) return; index = (index + 1) % COUNT_ROLES.length; await update(frames[index]).catch(() => {}) }
  const reset = () => { if (stopped) return; generation++; engine.release(panel); frames = null; index = 0; void update(reviewCountStatus(null, 'all')).catch(() => {}) }
  const refresh = async () => {
    if (running || stopped) return
    if (!base()) { reset(); return }
    running = true
    const token = generation
    try {
      engine.query(panel, { requestId: 'notification', force: true, query: { statuses: ['active'], scope: 'review' } })
      const summary = await engine.wait(panel)
      if (!stopped && token === generation) await show(summary)
    } catch { if (!stopped && token === generation) await show({ state: 'error' }).catch(() => {}) }
    finally { if (token === generation) engine.release(panel); running = false; if (!stopped && token !== generation && base()) void refresh() }
  }
  return { refresh, rotate, reset, stop: () => { stopped = true; generation++; frames = null; engine.release(panel) } }
}

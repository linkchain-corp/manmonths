/** A Collection-wide count, independent of every panel's filters. Never persists PR data. */
export function reviewCountStatus(s: any): { text: string; tooltip: string; tone: 'neutral' | 'accent' | 'warning' } {
  if (!s) return { text: '待我審核 —', tooltip: '請先設定 TFS Collection 網址', tone: 'neutral' }
  if (s.state !== 'complete' && s.state !== 'partial') return { text: '待我審核 —', tooltip: '待審核數量更新失敗，請開啟 PR 清單確認連線', tone: 'warning' }
  if (!s.me?.known) return { text: '待我審核 —', tooltip: '無法確認目前 TFS 身分', tone: 'warning' }
  const partial = s.state !== 'complete' || !s.stats?.reviewComplete
  const n = Number(s.stats?.review)
  if (!Number.isSafeInteger(n) || n < 0) return { text: '待我審核 —', tooltip: '未取得待審核數量', tone: 'warning' }
  return { text: '待我審核 ' + n + (partial ? '+' : ''), tooltip: '整個 Collection 的作用中 PR：' + (partial ? '至少 ' : '') + n + ' 筆待我審核' + (partial ? '（部分資料或群組身分未能確認）' : '') + '；每 5 分鐘更新，不受清單篩選影響', tone: partial ? 'warning' : n ? 'accent' : 'neutral' }
}

export function createReviewCounter(engine: { query: (panel: string, input: any) => any; wait: (panel: string) => Promise<any>; release: (panel: string) => unknown }, base: () => string, update: (status: ReturnType<typeof reviewCountStatus>) => Promise<unknown>) {
  const panel = '__review_notification__'
  let generation = 0, running = false, stopped = false
  const reset = () => { generation++; engine.release(panel); void update(reviewCountStatus(null)).catch(() => {}) }
  const refresh = async () => {
    if (running || stopped) return
    if (!base()) { reset(); return }
    running = true
    const token = generation
    try {
      engine.query(panel, { requestId: 'notification', force: true, query: { statuses: ['active'], scope: 'review' } })
      const summary = await engine.wait(panel)
      if (!stopped && token === generation) await update(reviewCountStatus(summary))
    } catch { if (!stopped && token === generation) await update(reviewCountStatus({ state: 'error' })).catch(() => {}) }
    finally { if (token === generation) engine.release(panel); running = false; if (!stopped && token !== generation && base()) void refresh() }
  }
  return { refresh, reset, stop: () => { stopped = true; generation++; engine.release(panel) } }
}

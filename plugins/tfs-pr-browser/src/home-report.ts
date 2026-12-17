import { CliError, resolveBotTarget, UUID, type OrcaCli } from './orca-cli'
import { chatBusy } from './chat-reuse'
import { ROUND_TEXT, roundOf, type ReviewKind } from './review-protocol'

/**
 * v0.9.1 optional completion report to Home Chat (setting「審核完成後回報 Home Chat」, default off).
 *
 * Only for Home Chat mode reviews. The plugin still reads the result from the review chat itself; this is an extra,
 * short Traditional Chinese summary posted to the Home Chat that handed the review over, so the person sees it there.
 *
 * Orca 1.4.311 has no way to put a message into a chat without an AI turn (verified 2026-12-17: `agent send` always
 * starts one; `orchestration send --type status` lands as a user message that the Bot answers with NO_REPLY, and needs
 * a sender the plugin worker does not have). So the report is an `agent send` that:
 * - goes only to the task's own Bot and Home Chat (the Bot is resolved by ID again; a Home Chat that changed since is
 *   never replaced by another one: the report is skipped);
 * - is sent only while that Home Chat is idle (not working / waiting / blocked / asking, and no hand-over of the same
 *   Bot in progress): never queued behind or steered into the person's work; it waits up to `idleWaitMs`, then is skipped;
 * - is a data-only brief the Bot turns into a 2–4 line report to the person: no dispatch, no review, no tools (the marker is [TFSPR-REPORT]; it never carries
 *   the brief markers [TFSPR-REQ:…] / [TFSPR-HOME:…], so nothing of the plugin mistakes it for a hand-over);
 * - is sent at most once per request ID: the attempt is written before the CLI call; an attempt whose outcome is not
 *   proven (no answer, an error without effectsApplied:false, a restart in between) becomes `unknown` and is never
 *   repeated. Only Orca's own "nothing was applied" allows another attempt (bounded).
 * A failure here never touches the review task, its result or the history.
 */
export const REPORTS_KEY = 'homeReports'
export const REPORT_MARK = '[TFSPR-REPORT]'
export type ReportState = 'waiting' | 'sending' | 'sent' | 'unknown' | 'skipped' | 'failed'
export type Report = {
  requestId: string; botId: string; botName: string; homeChatId: string; prId: number
  state: ReportState; code?: string; note?: string; at: string; updatedAt: string; attempts: number; checks: number
  orcaRequestId?: string; sentAt?: string
  /** The summary, kept only until the report ends (a restart while waiting for an idle Home Chat goes on with it). */
  text?: string
}
export const REPORT_TIMING = { firstDelayMs: 3000, idleWaitMs: 30 * 60000, retryMs: 60000, errorMs: 120000, attempts: 3, keepDays: 7, keepMax: 300 }
export const REPORT_TEXT: Record<string, string> = {
  off: '設定為不回報 Home Chat。', not_home: '不是 Home Chat 主控的審核。', no_home: '任務沒有記錄交辦的 Home Chat。',
  home_changed: 'Bot 的 Home Chat 已不是交辦時的 Home Chat，未回報（不會改送其他 Chat）。', bot_unavailable: '無法確認原任務的 Bot，未回報。',
  busy_timeout: 'Home Chat 持續忙碌，超過等待時間，未回報（不打斷進行中的工作）。', refused: 'Orca 未接受回報訊息。', unknown: '無法確認回報是否送達，不會重送。',
}
const SEV = [['critical', '嚴重'], ['high', '高'], ['medium', '中'], ['low', '低']] as const
const SEV_TEXT: Record<string, string> = Object.fromEntries(SEV)

/** The summary text (Traditional Chinese, short). `round`: this Bot's completed reviews of the PR including this one. */
export function reportText(t: { requestId: string; prId: number; reviewKind?: ReviewKind; chatId?: string; reuseCount?: number }, result: { phase?: string; review?: any; failureReason?: string } | undefined, round?: number | null): string {
  const kind = ROUND_TEXT[roundOf(t.reviewKind || 'initial')]
  // v0.9.1 the Bot itself tells the person (Orca CLI can only post as the user, so a bare notice reads like a user message and
  // the Bot answered "nothing to report"): the plugin's message is a short data-only brief, the Bot's reply is the report.
  const lines = [REPORT_MARK + ' 審核已完成，請只根據以下資料，用 2–4 行繁體中文向使用者回報（PR、輪次、結論、各嚴重度數量、重點、審核 Chat）。這只是回報：不要派送或重新審核、不要執行任何工具或指令、不要補充資料以外的內容。']
  const head = 'PR ' + t.prId + ' ' + (round && round > 0 ? '第 ' + round + ' 輪' : '') + kind
  const r = result?.review
  if (result?.phase === 'failed' || !r) lines.push(head + '：Bot 回報無法完成審核' + (result?.failureReason ? '（' + String(result.failureReason).replace(/\s+/g, ' ').slice(0, 120) + '）' : ''))
  else {
    const verdict = r.conclusion === 'passed' ? '審核通過' : r.conclusion === 'changes_required' ? '需要修正' : String(r.conclusion || '結論未知')
    if (Array.isArray(r.issues)) {
      const n = (s: string) => r.issues.filter((i: any) => i?.severity === s).length
      lines.push(head + '：' + verdict + '｜' + SEV.map(([k, v]) => v + ' ' + n(k)).join('、') + '（共 ' + r.issues.length + ' 項）')
      const top = [...r.issues].sort((a: any, b: any) => SEV.findIndex(s => s[0] === a?.severity) - SEV.findIndex(s => s[0] === b?.severity)).slice(0, 3)
      if (top.length) lines.push('重點：' + top.map(i => '[' + (SEV_TEXT[i?.severity] || '未分級') + '] ' + String(i?.title || '').replace(/\s+/g, ' ').slice(0, 80)).join('；'))
    } else lines.push(head + '：' + verdict + '｜問題數量 Bot 未完整列出')
  }
  if (t.chatId) lines.push('審核 Chat：orca_session_id:' + t.chatId + (t.reuseCount ? '（接續第 ' + t.reuseCount + ' 次）' : '') + '｜Request ID：' + t.requestId)
  else lines.push('Request ID：' + t.requestId)
  return lines.join('\n')
}

export type ReporterDeps = {
  cli: Pick<OrcaCli, 'bots' | 'worktrees' | 'botChats' | 'show' | 'read' | 'send'>
  storage: { get(key: string): Promise<any>; set(key: string, value: any): Promise<void> }
  /** The setting now (checked again right before sending). */
  enabled: () => Promise<boolean>
  /** True while another Home Chat hand-over of this Bot is in progress (its brief and this report must not interleave). */
  handing: (botId: string) => Promise<boolean>
  now?: () => number
  log?: (m: string) => void
  timing?: Partial<typeof REPORT_TIMING>
}
export function createHomeReporter(deps: ReporterDeps) {
  const T = { ...REPORT_TIMING, ...(deps.timing || {}) }
  const now = deps.now ?? Date.now, iso = () => new Date(now()).toISOString(), log = deps.log ?? (() => {})
  const timers = new Map<string, ReturnType<typeof setTimeout>>(), running = new Set<string>()
  let chain: Promise<unknown> = Promise.resolve(), stopped = false
  const lock = <X>(fn: () => Promise<X>): Promise<X> => { const n = chain.then(fn, fn); chain = n.catch(() => {}); return n }
  const readAll = async (): Promise<Record<string, Report>> => { const v = await deps.storage.get(REPORTS_KEY); return v && typeof v === 'object' && !Array.isArray(v) ? v : {} }
  const write = (r: Report) => lock(async () => {
    const all = await readAll(); r.updatedAt = iso(); all[r.requestId] = JSON.parse(JSON.stringify(r))
    const limit = now() - T.keepDays * 86400000
    const keep = Object.values(all).filter(x => x && (x.state === 'waiting' || Date.parse(x.updatedAt) >= limit)).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).slice(0, T.keepMax)
    await deps.storage.set(REPORTS_KEY, Object.fromEntries(keep.map(x => [x.requestId, x])))
  })
  const schedule = (id: string, ms: number) => { if (stopped) return; const old = timers.get(id); if (old) clearTimeout(old); const tm = setTimeout(() => { timers.delete(id); void run(id) }, Math.max(0, ms)); (tm as any).unref?.(); timers.set(id, tm) }
  const end = async (r: Report, state: ReportState, code: string, note?: string) => { r.state = state; r.code = code; r.note = note || REPORT_TEXT[code] || code; delete r.text; await write(r); if (state !== 'sent') log('[TFSPR] Home Chat 完成回報未送出（' + code + '）：請求 ' + r.requestId) }

  /**
   * A finished Home Chat review: records the report once per request ID (a second call changes nothing) and starts it.
   * `wanted`: the setting when the review was sent (a report needs it on then and still on when it is sent).
   */
  async function queue(t: { requestId: string; botId: string; botName?: string; mode?: string; homeChatId?: string; prId: number; homeReport?: boolean }, text: string) {
    const id = String(t.requestId).toLowerCase()
    const created = await lock(async () => {
      const all = await readAll()
      if (all[id]) return null
      const at = iso()
      const r: Report = { requestId: id, botId: String(t.botId).toLowerCase(), botName: t.botName || '', homeChatId: String(t.homeChatId || '').toLowerCase(), prId: t.prId, state: 'waiting', at, updatedAt: at, attempts: 0, checks: 0, text: String(text).slice(0, 4000) }
      if (t.mode !== 'home') Object.assign(r, { state: 'skipped', code: 'not_home', note: REPORT_TEXT.not_home })
      else if (t.homeReport !== true) Object.assign(r, { state: 'skipped', code: 'off', note: REPORT_TEXT.off })
      else if (!UUID.test(r.homeChatId)) Object.assign(r, { state: 'skipped', code: 'no_home', note: REPORT_TEXT.no_home })
      if (r.state !== 'waiting') delete r.text
      all[id] = r
      await deps.storage.set(REPORTS_KEY, all)
      return r
    })
    if (!created || created.state !== 'waiting') return created
    schedule(id, T.firstDelayMs)
    return created
  }
  async function run(id: string) {
    if (stopped || running.has(id)) return
    running.add(id)
    let next: number | null = null
    try { next = await step(id) } catch (e) { log('[TFSPR] Home Chat 完成回報步驟失敗（' + String((e as any)?.code || 'error') + '）'); next = T.errorMs } finally { running.delete(id) }
    if (next !== null) schedule(id, next)
  }
  async function step(id: string): Promise<number | null> {
    const r = (await readAll())[id]
    if (!r || r.state !== 'waiting') return null
    const text = r.text
    if (!text) { await end(r, 'skipped', 'no_text', '回報內容遺失，未送出。'); return null }
    if (!(await deps.enabled().catch(() => false))) { await end(r, 'skipped', 'off'); return null }
    if (now() - Date.parse(r.at) >= T.idleWaitMs) { await end(r, 'skipped', 'busy_timeout'); return null }
    r.checks++
    // The task's own Bot, and its Home Chat exactly: never another Bot's or another chat.
    let target
    try { target = await resolveBotTarget(deps.cli as any, r.botId) } catch (e) {
      const code = e instanceof CliError ? e.code : 'error'
      if (['bot_missing', 'bot_invalid', 'bot_mismatch', 'bot_ambiguous'].includes(code)) { await end(r, 'skipped', 'bot_unavailable', REPORT_TEXT.bot_unavailable + '（' + code + '）'); return null }
      await write(r); return T.retryMs
    }
    if (target.homeChatId !== r.homeChatId) { await end(r, 'skipped', 'home_changed'); return null }
    // Idle only: Orca would queue a message behind a running turn (and a person may be answering a question there).
    let busy = ''
    try {
      if (await deps.handing(r.botId)) busy = 'handing'
      else {
        const [sh, rd] = await Promise.all([deps.cli.show(r.homeChatId), deps.cli.read(r.homeChatId, 5)])
        if (!sh.ok || !rd.ok) busy = 'unknown'
        else busy = chatBusy(sh.places, rd as any)
      }
    } catch { busy = 'unknown' }
    if (busy) { await write(r); return T.retryMs }
    // Written before the call: after a restart this attempt counts and is never repeated unless proven refused.
    r.state = 'sending'; r.attempts++
    await write(r)
    let a
    try { a = await deps.cli.send(r.homeChatId, text) } catch (e) { await end(r, 'unknown', 'unknown', REPORT_TEXT.unknown + '（' + (e instanceof CliError ? e.code : 'error') + '）'); return null }
    if (!a.ok) {
      if (a.error?.data?.effectsApplied === false && r.attempts < T.attempts) { r.state = 'waiting'; r.code = a.error.code; await write(r); return T.retryMs }
      if (a.error?.data?.effectsApplied === false) { await end(r, 'failed', 'refused', REPORT_TEXT.refused + '（' + a.error.code + '）'); return null }
      await end(r, 'unknown', 'unknown', REPORT_TEXT.unknown + '（' + a.error.code + '）'); return null
    }
    r.state = 'sent'; r.code = ''; r.note = ''; r.sentAt = iso(); delete r.text; if (a.requestId) r.orcaRequestId = a.requestId
    await write(r)
    return null
  }
  /** After a worker start: an attempt that was cut off is unknown (never resent); a waiting one goes on waiting. */
  async function resume() {
    const all = await readAll()
    let delay = T.firstDelayMs
    for (const r of Object.values(all)) {
      if (!r) continue
      if (r.state === 'sending') await end(r, 'unknown', 'unknown', REPORT_TEXT.unknown + '（送出時外掛重新啟動）')
      else if (r.state === 'waiting') { schedule(r.requestId, delay); delay += 1000 }
    }
  }
  async function get(id: string) { return (await readAll())[String(id).toLowerCase()] ?? null }
  async function diagnostics() {
    const all = Object.values(await readAll()), by: Record<string, number> = {}
    for (const r of all) by[r.state] = (by[r.state] || 0) + 1
    return { total: all.length, byState: by, last: all.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0] ?? null }
  }
  function stop() { stopped = true; for (const t of timers.values()) clearTimeout(t); timers.clear() }
  return { queue, run, resume, get, diagnostics, stop }
}
export type HomeReporter = ReturnType<typeof createHomeReporter>

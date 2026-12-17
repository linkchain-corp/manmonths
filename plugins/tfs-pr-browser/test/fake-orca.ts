// Test-only in-memory Orca for the v0.7.2 CLI channel: Bots, Bot Home workspaces, chats, launch operation IDs and send
// receipts behave as ORCA-BOT-COMMUNICATION-POC(-PHASE2).md recorded them on Orca 1.4.305. Not loaded by the plugin.
import { CliError, type Capabilities, type OrcaCli } from '../src/orca-cli'

export const BOT_A = 'fb43349b-d3ca-41ac-b7fb-3eb498845769'
export const BOT_B = '2d5a1c33-8389-4795-8428-20ca32bbaab7'
export const HOME_A = 'folder:776a475c-42c3-409a-8ed8-23e234b12713'
export const HOME_B = 'folder:e541dd01-0000-4000-8000-000000000001'
let seq = 0
const uuid = () => { seq++; const h = seq.toString(16).padStart(12, '0'); return 'aaaa' + h.slice(0, 4) + '-0000-4000-8000-' + h }

type Chat = { id: string; botId: string; worktreeId: string; home: boolean; title: string; entries: { kind: string; role: string; text: string; pending?: boolean }[]; state: 'done' | 'working' | 'waiting' | 'blocked'; closed: boolean; agent: string; model?: string; effort?: string
  /** Entries Orca accepted but `agent read` does not show yet, each with the reads left before it shows (-1 = never). */
  hidden?: { entry: { kind: string; role: string; text: string }; reads: number; at: number }[] }
type Req = { id: string; sessionId: string; text: string; status: 'running' | 'done'; outcome: 'success' | 'failure'; forgotten?: boolean }
export function fakeOrca() {
  const bots = [{ id: BOT_A, name: 'PR 審核', agent: 'claude', paused: false }, { id: BOT_B, name: 'New bot', agent: 'codex', paused: false }]
  const homes = [{ worktreeId: HOME_A, bot: 'PR 審核', botHome: true, hostId: 'local', isArchived: false }, { worktreeId: HOME_B, bot: 'New bot', botHome: true, hostId: 'local', isArchived: false }, { worktreeId: 'folder:review-pr-1', bot: 'PR 審核', botHome: false, hostId: 'local', isArchived: false }]
  const chats = new Map<string, Chat>(), ops = new Map<string, { sessionId: string; agent: string }>(), reqs = new Map<string, Req>()
  const homeA: Chat = { id: uuid(), botId: BOT_A, worktreeId: HOME_A, home: true, title: 'Home', entries: [{ kind: 'message', role: 'user', text: '舊訊息' }, { kind: 'message', role: 'assistant', text: '好的' }], state: 'done', closed: false, agent: 'claude' }
  const homeB: Chat = { id: uuid(), botId: BOT_B, worktreeId: HOME_B, home: true, title: 'Home', entries: [], state: 'done', closed: false, agent: 'codex' }
  chats.set(homeA.id, homeA); chats.set(homeB.id, homeB)
  const calls: { cmd: string; args: any }[] = []
  /** Failure injection, consumed once unless noted. */
  const faults = {
    launchLost: 0, sendLost: 0, sendLostBefore: 0, waitThrow: 0, readThrow: 0, botsThrow: false, waitUnproven: false,
    /** launch answers with a different operation ID (an Orca that does not keep the caller's ID). */
    launchOtherOp: false, launchOutsideBot: false,
    /** send answers ok:false with effectsApplied:false (nothing taken) this many times, with this code. */
    sendRefused: 0, sendRefusedCode: 'agent_busy',
    /** The next delivered message shows in `agent read` only after this many reads (-1 = not until revealed). */
    sendHiddenReads: 0,
    /** `agent show` throws (CLI failure) this many times; `agent read` reports no state (CLI state out of sync). */
    showThrow: 0, readNoState: false,
    /** `agent wait` answers without orcaSessionId (Orca gives no request ↔ chat link). */
    waitNoSession: false,
    /** v0.9.0 `agent wait` reports this turn kind ('shared': merged into another request's turn, e.g. after a restart). */
    waitTurn: '' as string,
    capabilities: null as Partial<Capabilities> | null,
    /** v0.9.1 `bot chats open` (without --focus) throws this many times. */
    openThrow: 0,
  }
  /** Called with each brief that reaches a review chat; tests reply through it (default: nothing). */
  let onBrief: ((chat: Chat, req: Req) => void) | null = null
  let opVerified: boolean | null = null
  const homeOf = (botId: string) => [...chats.values()].find(c => c.botId === botId && c.home)!
  const botOfWorktree = (wt: string) => bots.find(b => homes.some(h => h.worktreeId === wt && h.botHome && h.bot === b.name))
  const cli: OrcaCli = {
    call: async () => { throw new Error('not used') }, must: async () => { throw new Error('not used') }, text: async () => '',
    path: () => 'C:/fake/orca.exe', get version() { return '1.4.305' },
    get stats() { return { calls: calls.length, failures: 0, timeouts: 0, invalidJson: 0, tooLarge: 0, lastError: null, active: 0, waiting: 0 } },
    capabilities: async () => ({ ok: opVerified !== false, cli: true, version: '1.4.305', recommended: '1.4.305', belowRecommended: false, features: {} as any, missing: [], checkedAt: '', message: opVerified === false ? 'op' : '', operationIdVerified: opVerified, ...(faults.capabilities || {}) }) as Capabilities,
    verifyOperationId: (a: string, b: string) => { const ok = a === b; if (opVerified !== false) opVerified = ok; return ok },
    bots: async () => { calls.push({ cmd: 'bot list', args: null }); if (faults.botsThrow) throw new CliError('Orca CLI 逾時：bot list', 'timeout'); return bots.map(b => ({ ...b })) },
    // v0.9.0: closed chats only with `all` (bot chats --all), as Orca 1.4.311 does.
    botChats: async (botId: string, all = false) => { calls.push({ cmd: 'bot chats', args: botId, ...(all ? { all: true } : {}) } as any); const b = bots.find(x => x.id === botId); if (!b) throw new CliError('No bot named ' + botId, 'invalid_argument'); return { bot: b.name, chats: [...chats.values()].filter(c => c.botId === botId && (all || !c.closed)).map(c => ({ id: c.id, title: c.title, home: c.home, closed: c.closed, at: 0 })) } },
    worktrees: async () => ({ list: homes.map(h => ({ ...h })), truncated: false }),
    launch: async (o: any) => {
      calls.push({ cmd: 'launch', args: o })
      const known = ops.get(o.operationId)
      if (known && known.agent !== o.agent) return { ok: false, error: { code: 'agent_session_operation_conflict', message: 'conflict' } }
      if (!homes.some(h => h.worktreeId === o.worktreeId)) return { ok: false, error: { code: 'selector_not_found', message: 'selector_not_found' } }
      let sessionId = known?.sessionId
      if (!sessionId) {
        const owner = faults.launchOutsideBot ? null : botOfWorktree(o.worktreeId)
        const c: Chat = { id: uuid(), botId: owner?.id || 'none', worktreeId: faults.launchOutsideBot ? 'folder:elsewhere' : o.worktreeId, home: false, title: owner?.name || 'chat', entries: [], state: 'done', closed: false, agent: o.agent, model: o.model, effort: o.effort }
        chats.set(c.id, c); sessionId = c.id; ops.set(o.operationId, { sessionId, agent: o.agent })
      }
      if (faults.launchLost) { faults.launchLost--; throw new CliError('Orca CLI 逾時：agent launch', 'timeout') }
      return { ok: true, kind: 'structured', sessionId, worktreeId: o.worktreeId, operationId: faults.launchOtherOp ? Date.now() + '-' + 'f'.repeat(32) : o.operationId }
    },
    send: async (sessionId: string, text: string, retryRequest?: string) => {
      calls.push({ cmd: 'send', args: { sessionId, retryRequest } })
      if (retryRequest) { const r = reqs.get(retryRequest); if (!r) return { ok: false, error: { code: 'retry_not_replayable', message: 'no receipt', data: { effectsApplied: false } } }; if (r.text !== text) return { ok: false, error: { code: 'request_mismatch', message: 'mismatch' } }; return { ok: true, status: 'accepted', requestId: r.id, sessionId: r.sessionId, delivery: 'admitted_submitted', replayed: true } }
      const c = chats.get(sessionId)
      if (!c) return { ok: false, error: { code: 'agent_unknown', message: 'No agent', data: { effectsApplied: false } } }
      if (faults.sendLostBefore) { faults.sendLostBefore--; throw new CliError('Orca CLI 逾時：agent send', 'timeout') }
      if (faults.sendRefused) { faults.sendRefused--; return { ok: false, error: { code: faults.sendRefusedCode, message: 'not taken', data: { effectsApplied: false } } } }
      const r: Req = { id: uuid(), sessionId, text, status: 'running', outcome: 'success' }
      // Sending to a closed chat reopens it (PoC 10b).
      reqs.set(r.id, r); c.state = 'working'; c.closed = false
      if (faults.sendHiddenReads) { (c.hidden ||= []).push({ entry: { kind: 'message', role: 'user', text }, reads: faults.sendHiddenReads, at: c.entries.length }); faults.sendHiddenReads = 0 } else c.entries.push({ kind: 'message', role: 'user', text })
      onBrief?.(c, r)
      if (faults.sendLost) { faults.sendLost--; throw new CliError('Orca CLI 逾時：agent send', 'timeout') }
      return { ok: true, status: 'accepted', requestId: r.id, sessionId, delivery: 'admitted_submitted', replayed: false }
    },
    wait: async (requestId: string) => {
      calls.push({ cmd: 'wait', args: requestId })
      if (faults.waitThrow) { faults.waitThrow--; throw new CliError('Orca CLI 逾時：agent wait', 'timeout') }
      const r = reqs.get(requestId)
      if (!r || r.forgotten || faults.waitUnproven) return { ok: true, status: 'unproven', outcome: '', turn: '', reason: 'receipt_unavailable', sessionId: '' }
      const sid = faults.waitNoSession ? '' : r.sessionId
      return r.status === 'running' ? { ok: true, status: 'timed_out', outcome: '', turn: '', reason: 'turn_running', sessionId: sid } : { ok: true, status: 'done', outcome: r.outcome, turn: faults.waitTurn || 'own', reason: '', sessionId: sid }
    },
    read: async (sessionId: string, limit = 20) => {
      calls.push({ cmd: 'read', args: { sessionId, limit } })
      if (faults.readThrow) { faults.readThrow--; throw new CliError('Orca CLI 逾時：agent read', 'timeout') }
      const c = chats.get(sessionId)
      if (!c) return { ok: false, error: { code: 'agent_unknown', message: 'No agent' } }
      // A late message shows where it was sent (before any reply to it), not at the end.
      for (const h of c.hidden || []) if (h.reads > 0 && --h.reads === 0) c.entries.splice(h.at, 0, h.entry)
      if (c.hidden) c.hidden = c.hidden.filter(h => h.reads !== 0)
      const entries = c.entries.slice(-limit)
      return { ok: true, state: faults.readNoState ? '' : c.state, limited: c.entries.length > limit, agent: c.agent, entries: entries.map(e => ({ ...e })) }
    },
    show: async (sessionId: string) => { calls.push({ cmd: 'show', args: sessionId }); if (faults.showThrow) { faults.showThrow--; throw new CliError('Orca CLI 逾時：agent show', 'timeout') } const c = chats.get(sessionId); return c ? { ok: true, places: c.closed ? [] : [{ state: c.state, worktreeId: c.worktreeId, agent: c.agent, workspace: 'x' }] } : { ok: false, error: { code: 'agent_unknown', message: 'No agent' } } },
    models: async (agent: string) => agent === 'claude' ? [{ id: 'claude-opus-5-5', label: 'Opus', isDefault: true, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }, { id: 'claude-sonnet-5-5', label: 'Sonnet', isDefault: false, efforts: ['low', 'medium'], defaultEffort: 'medium' }] : [{ id: 'gpt-6', label: 'GPT', isDefault: true, efforts: [], defaultEffort: '' }],
    rename: async (sessionId: string, name: string) => { const c = chats.get(sessionId); if (c) c.title = name; return !!c },
    openChat: async () => ({}),
    // v0.9.1 `bot chats open <id> --bot <bot>` without --focus: shows a closed chat again in its own tab, never focused.
    openChatQuiet: async (botId: string, chatId: string) => { calls.push({ cmd: 'open', args: { botId, chatId } }); if (faults.openThrow) { faults.openThrow--; throw new CliError('Orca CLI 逾時：bot chats open', 'timeout') } const c = chats.get(chatId); if (!c) throw new CliError('No chat ' + chatId, 'invalid_argument'); c.closed = false; return { sessionId: chatId, focused: false } },
  } as unknown as OrcaCli
  /** The Bot finishes the turn of this request, optionally answering with `text` first. */
  const answer = (req: Req | string, text?: string, outcome: 'success' | 'failure' = 'success') => {
    const r = typeof req === 'string' ? reqs.get(req)! : req, c = chats.get(r.sessionId)!
    if (text !== undefined) c.entries.push({ kind: 'message', role: 'assistant', text })
    if (outcome === 'failure') c.entries.push({ kind: 'error', role: '', text: 'Claude couldn\'t use the model.' })
    r.status = 'done'; r.outcome = outcome; c.state = 'done'
  }
  /**
   * Home Chat (mode A) launching and briefing a child chat the way the PoC showed, then reporting both IDs. v0.9.0: a
   * Home brief that names a review chat (a continuation) is sent to that chat with `agent send` instead; `ignoreNamed`
   * makes Home Chat launch a new chat anyway (a Home Chat that does not follow the brief).
   */
  const delegate = async (homeReq: Req, o: { report?: 'ok' | 'none' | 'error' | 'foreign' | 'noschema' | 'conflict' | 'quoted'; childWorktree?: string; alterBrief?: boolean; requestOf?: 'own' | 'other' | 'unknown'; filler?: number; ignoreNamed?: boolean } = {}) => {
    const home = chats.get(homeReq.sessionId)!
    const id = /\[TFSPR-HOME:([0-9a-f-]{36})\]/.exec(homeReq.text)![1]
    const file = /交辦檔「([^」]+)」/.exec(homeReq.text)![1]
    const { readFileSync } = await import('node:fs')
    const brief = readFileSync(file, 'utf8').replace(/^\uFEFF/, '') + (o.alterBrief ? '\n另外請順便修正程式碼。' : '')
    const named = /指定審核 chat：orca_session_id:([0-9a-f-]{36})/.exec(homeReq.text)?.[1]
    let child: Chat
    if (named && !o.ignoreNamed) {
      calls.push({ cmd: 'home send', args: { sessionId: named } })
      child = chats.get(named)!
      if (!child) { answer(homeReq, 'PR 交辦失敗\n[TFSPR-DELEGATED] ' + JSON.stringify({ schemaVersion: 2, requestId: id, error: 'agent_unknown' })); return { child: null as any, childReq: null as any } }
      child.entries.push({ kind: 'message', role: 'user', text: brief }); child.state = 'working'; child.closed = false
    } else {
      calls.push({ cmd: 'home launch', args: { worktreeId: o.childWorktree || home.worktreeId } })
      child = { id: uuid(), botId: o.childWorktree ? 'none' : home.botId, worktreeId: o.childWorktree || home.worktreeId, home: false, title: 'child', entries: [{ kind: 'message', role: 'user', text: brief }], state: 'working', closed: false, agent: home.agent }
      chats.set(child.id, child)
    }
    // The child request: its own (Orca links it to the child), one of another chat, or one Orca does not know.
    const cr: Req = { id: uuid(), sessionId: o.requestOf === 'other' ? home.id : child.id, text: brief, status: 'running', outcome: 'success', forgotten: o.requestOf === 'unknown' }
    reqs.set(cr.id, cr)
    const D = (v: any) => '[TFSPR-DELEGATED] ' + JSON.stringify({ schemaVersion: 2, ...v })
    const ok = { requestId: id, childSessionId: child.id, childRequestId: cr.id }
    const line = o.report === 'error' ? D({ requestId: id, error: 'launch_failed' }) : o.report === 'foreign' ? D({ ...ok, requestId: '00000000-0000-4000-8000-000000000999' }) : o.report === 'none' ? '交辦完成。'
      : o.report === 'noschema' ? '[TFSPR-DELEGATED] ' + JSON.stringify(ok) : o.report === 'quoted' ? '> ' + D(ok) : D(ok)
    if (o.report === 'conflict') home.entries.push({ kind: 'message', role: 'assistant', text: D({ ...ok, childSessionId: uuid() }) })
    answer(homeReq, line)
    for (let i = 0; i < (o.filler || 0); i++) home.entries.push({ kind: 'message', role: i % 2 ? 'assistant' : 'user', text: '其他對話 ' + i })
    return { child, childReq: cr }
  }
  return { cli, bots, homes, chats, ops, reqs, calls, faults, answer, delegate, homeA, homeB, homeOf, set onBrief(fn: ((chat: Chat, req: Req) => void) | null) { onBrief = fn }, count: (cmd: string) => calls.filter(c => c.cmd === cmd).length }
}
export type FakeOrca = ReturnType<typeof fakeOrca>

/** A final status line of the CLI protocol. */
/** Reveals messages Orca accepted but did not show yet (sendHiddenReads: -1). */
export function reveal(chat: { entries: any[]; hidden?: { entry: any; reads: number; at: number }[] }) { for (const h of chat.hidden || []) chat.entries.splice(h.at, 0, h.entry); chat.hidden = [] }
export function finalLine(requestId: string, prId: number, extra: any = {}, text = '審核完成。') {
  return '[TFSPR-STATUS] ' + JSON.stringify({ schemaVersion: 2, requestId, prId, round: 'review', phase: 'completed', review: { conclusion: 'changes_required', sourceSha: 'a'.repeat(40), targetSha: 'b'.repeat(40), reviewedAt: '2026-12-12T10:00:00Z', issues: [{ severity: 'high', category: '邏輯', title: '除數為 0 時回傳錯誤值' }], limitations: [] }, ...extra }) + '\n' + text
}

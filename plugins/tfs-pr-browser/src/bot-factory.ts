import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { loadTemplates, renderTemplate, templateDto, botNameProblem, sameName, sha256, templatesRoot, AGENT_LABELS, type Template, type RenderedFile } from './bot-templates'
import { writeJsonAtomic, LOCATION_FILE, type DataCenter } from './data-center'

/**
 * v0.7.0 creating a Bot from a template.
 *
 * Orca has no supported interface for a plugin to create or import a Bot: `orca bot create` only proposes one from a
 * Bot's own chat, Orca's bot sharing goes through its cloud links, and both end with the owner pressing Create in Orca.
 * Orca's database is never touched. So creating takes three steps, each checked:
 *
 *   1. prepare  The plugin reserves the name in the data center (bots/pending/<id>.json) and remembers which Bots
 *               exist now. Nothing is written anywhere else.
 *   2. (Orca)   The person creates the Bot in Orca with that name. Orca makes its home (~/.orca/bots/<name>) as usual.
 *   3. apply    Only a Bot that did not exist at step 1 can be chosen. The template is staged in the Bot home, moved into
 *               place (SOUL.md, after backing up the one Orca wrote, and new skills/ folders: an existing skill is never
 *               replaced), then the binding is written to the data center (bots/bindings/<botId>.json). Any failure rolls
 *               back what this step wrote; an interrupted step is rolled back (or finished, when the binding exists)
 *               the next time the list is read.
 *
 * The binding holds no absolute path: the Bot finds the data center through the plugin's location file, its
 * manifest and storageId (skill tfspr-data-center), so a moved data center is found again.
 */
export const BINDING_FORMAT = 'orca-tfs-pr-browser.bot-binding'
export const RESERVATION_FORMAT = 'orca-tfs-pr-browser.bot-reservation'
export const RESERVATION_TTL_MS = 24 * 3600000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STAGING = '.tfspr-install-'

export type FactoryBot = { id: string; name: string; paused: boolean; agent?: string }
export type Reservation = {
  format: string; schemaVersion: 1; id: string; storageId: string
  template: { id: string; version: string; name: string }; botName: string; agent: string
  createdAt: string; expiresAt: string; knownBotIds: string[]
  state: 'awaiting_bot' | 'installing'
  /** While installing: the journal rollback works from. */
  botId?: string; installing?: { startedAt: string; plan: { to: string; sha256: string }[]; skillDirs: string[]; memory: string[]; soulBefore: string | null; createdSkillsRoot: boolean; createdMemoryRoot: boolean }
  lastError?: { code: string; message: string; at: string }
}
export type Binding = {
  format: string; schemaVersion: 1; botId: string; botName: string; agent: string; storageId: string
  template: { id: string; version: string; name: string }; reservationId: string; createdAt: string; installedAt: string
  createdBy: { plugin: string; version: string }
  installed: { to: string; sha256: string; bytes: number }[]
  /** Relative to the data center's bots directory. */
  soulBackup: string | null
  package: Record<string, unknown>
}
export class FactoryError extends Error { constructor(readonly code: string, message: string) { super(message) } }
const fail = (code: string, message: string): never => { throw new FactoryError(code, message) }
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const readJson = (file: string): any => { try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')) } catch { return null } }
const exists = (p: string) => { try { fs.lstatSync(p); return true } catch { return false } }
const fileSha = (p: string): string | null => { try { const st = fs.lstatSync(p); return st.isFile() ? sha256(fs.readFileSync(p)) : null } catch { return null } }

/** Writes a file and flushes it before returning. */
function writeDurable(file: string, data: string | Buffer, flag = 'wx') {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const fd = fs.openSync(file, flag)
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}
/** Windows may hold a file briefly (an editor, a scanner): retry a rename a few times. */
function renameRetry(from: string, to: string) {
  for (let i = 0; ; i++) {
    try { fs.renameSync(from, to); return } catch (e: any) {
      if (i >= 5 || !/^(EPERM|EBUSY|EACCES)$/.test(String(e?.code))) throw e
      const until = Date.now() + 60 * (i + 1); while (Date.now() < until) { /* short spin: renames are rare */ }
    }
  }
}
const inside = (root: string, p: string) => { const r = path.relative(root, p); return !!r && !r.startsWith('..') && !path.isAbsolute(r) }

export type FactoryDeps = {
  dataCenter: Pick<DataCenter, 'ready' | 'readOnly' | 'changing' | 'root' | 'manifest' | 'dir' | 'defaultRoot' | 'isDefault'>
  /** Orca's Bots (`orca bot list`). */
  bots: () => Promise<FactoryBot[]>
  /** The Bot's home folder, from Orca (`orca worktree ps`). */
  botHome: (bot: FactoryBot) => Promise<string>
  /** Makes this Bot the one PRs are sent to. */
  selectBot?: (botId: string) => Promise<void>
  version: string
  templatesRoot?: string
  now?: () => number
  /** Tests: throws at a named step to prove the rollback. */
  fault?: (step: string) => void
  log?: (message: string) => void
}

export function createBotFactory(deps: FactoryDeps) {
  const now = deps.now ?? Date.now
  const iso = () => new Date(now()).toISOString()
  const fault = deps.fault ?? (() => {})
  const root = deps.templatesRoot ?? templatesRoot()
  let chain: Promise<unknown> = Promise.resolve()
  const lock = <T>(fn: () => Promise<T>): Promise<T> => { const next = chain.then(fn, fn); chain = next.catch(() => {}); return next }
  /** Reservations an apply of this worker is working on: never recovered underneath it. */
  const active = new Set<string>()

  const dc = deps.dataCenter
  const botsDir = () => dc.dir('bots')
  const pendingDir = () => path.join(botsDir(), 'pending')
  const bindingsDir = () => path.join(botsDir(), 'bindings')
  const pendingFile = (id: string) => path.join(pendingDir(), id + '.json')
  const bindingFile = (botId: string) => path.join(bindingsDir(), botId + '.json')
  const backupRel = (botId: string) => 'bindings/' + botId + '/SOUL.before-template.md'
  const storageId = () => dc.manifest?.storageId ?? ''
  const need = (write: boolean) => {
    if (!dc.ready || !dc.manifest || !botsDir()) fail('data_center', '資料中心目前無法使用，無法建立 Bot 或讀取 Bot 關聯。請到「設定 → 資料儲存」確認。')
    if (write && dc.changing) fail('busy', '資料儲存位置正在切換，請完成後再建立 Bot。')
    if (write && dc.readOnly) fail('read_only', '資料中心目前只能讀取，無法建立 Bot。')
  }
  const templates = () => loadTemplates(root)
  const templateOf = (id: string): Template => {
    const t = templates().templates.find(x => x.id === id)
    return t ?? fail('template_missing', '找不到 Bot 範本「' + id + '」，可能已從這版外掛移除。')
  }

  // ---- Data center information shown before creating -------------------------------------------------------
  function dataCenterInfo() {
    if (!dc.ready || !dc.manifest) return { ready: false, root: dc.root, storageId: null, botsDir: '', history: null, locationFile: path.join(dc.defaultRoot, LOCATION_FILE) }
    const m = dc.manifest, dir = dc.dir('reviewHistory'), st = m.storage?.reviewHistory
    return {
      ready: true, root: dc.root, isDefault: dc.isDefault, storageId: m.storageId, botsDir: botsDir(), bindingsDir: bindingsDir(),
      directories: { bots: m.directories.bots, reviewHistory: m.directories.reviewHistory },
      history: { dir, engine: st ? st.engine : 'json', file: st ? path.join(dir, st.file) : null },
      locationFile: path.join(dc.defaultRoot, LOCATION_FILE),
    }
  }

  // ---- Reservations and bindings on disk -------------------------------------------------------------------
  function readReservation(id: string): Reservation | null {
    if (!UUID.test(id)) return null
    const r = readJson(pendingFile(id))
    return isObj(r) && r.format === RESERVATION_FORMAT && r.schemaVersion === 1 && r.id === id ? r as Reservation : null
  }
  function reservations(): Reservation[] {
    let names: string[] = []
    try { names = fs.readdirSync(pendingDir()) } catch { return [] }
    return names.filter(n => /^[0-9a-f-]{36}\.json$/i.test(n)).map(n => readReservation(n.slice(0, -5))).filter((r): r is Reservation => !!r).sort((a, b) => a.createdAt < b.createdAt ? -1 : 1)
  }
  const saveReservation = (r: Reservation) => writeJsonAtomic(pendingFile(r.id), r)
  function readBinding(botId: string): Binding | null {
    if (!UUID.test(botId)) return null
    const b = readJson(bindingFile(botId))
    return isObj(b) && b.format === BINDING_FORMAT && b.schemaVersion === 1 && b.botId === botId ? b as Binding : null
  }
  function bindings(): Binding[] {
    let names: string[] = []
    try { names = fs.readdirSync(bindingsDir()) } catch { return [] }
    return names.filter(n => /^[0-9a-f-]{36}\.json$/i.test(n)).map(n => readBinding(n.slice(0, -5))).filter((b): b is Binding => !!b).sort((a, b) => a.installedAt < b.installedAt ? -1 : 1)
  }
  const expired = (r: Reservation) => now() > Date.parse(r.expiresAt)

  // ---- Bot home --------------------------------------------------------------------------------------------
  /** The Bot's home, checked to be that Bot's (Orca's bot.json there names it). */
  async function homeOf(bot: FactoryBot): Promise<string> {
    let home = ''
    try { home = await deps.botHome(bot) } catch (e: any) { fail('bot_home', 'Orca 尚未提供這個 Bot 的資料夾（' + String(e?.message || e) + '）。Bot 剛建立時請稍候幾秒再試。') }
    let st: fs.Stats | null = null
    try { st = fs.statSync(home) } catch {}
    if (!st || !st.isDirectory()) fail('bot_home', '找不到 Bot 的資料夾，未變更任何檔案。')
    const own = readJson(path.join(home, 'bot.json'))
    if (!isObj(own) || own.id !== bot.id) fail('bot_home', 'Bot 資料夾中的 bot.json 與所選 Bot 不一致，為避免寫錯 Bot，未變更任何檔案。')
    return home
  }
  function conflictsIn(home: string, files: RenderedFile[]): string[] {
    const out: string[] = []
    for (const dir of [...new Set(files.filter(f => f.to.startsWith('skills/')).map(f => f.to.split('/').slice(0, 2).join('/')))]) if (exists(path.join(home, ...dir.split('/')))) out.push(dir)
    for (const f of files.filter(f => f.to.startsWith('memory/'))) if (exists(path.join(home, ...f.to.split('/')))) out.push(f.to)
    for (const name of ['skills', 'memory']) { const p = path.join(home, name); if (exists(p) && !fs.lstatSync(p).isDirectory()) out.push(name) }
    return out
  }

  // ---- Rollback and recovery -------------------------------------------------------------------------------
  /**
   * Undoes an apply from its journal: removes only what matches the template exactly, restores the backed-up SOUL.md
   * when the template's is still there, and removes the staging folder and the backup. Returns what had to stay.
   */
  function rollback(r: Reservation, home: string | null): string[] {
    const left: string[] = []
    const j = r.installing
    if (!j || !r.botId) return left
    const expected = new Map(j.plan.map(p => [p.to, p.sha256]))
    if (home) {
      try { fs.rmSync(path.join(home, STAGING + r.id), { recursive: true, force: true }) } catch { left.push(STAGING + r.id) }
      for (const dir of j.skillDirs) {
        const full = path.join(home, 'skills', dir)
        if (!exists(full)) continue
        const mine = j.plan.filter(p => p.to.startsWith('skills/' + dir + '/'))
        let files: string[] = []
        try { files = listFiles(full) } catch {}
        const same = files.length === mine.length && mine.every(p => fileSha(path.join(home, ...p.to.split('/'))) === p.sha256)
        if (same) { try { fs.rmSync(full, { recursive: true, force: true }) } catch { left.push('skills/' + dir) } } else left.push('skills/' + dir)
      }
      for (const topic of j.memory) {
        const to = 'memory/' + topic + '.md', full = path.join(home, 'memory', topic + '.md')
        if (fileSha(full) === expected.get(to)) { try { fs.rmSync(full, { force: true }) } catch { left.push(to) } } else if (exists(full)) left.push(to)
      }
      for (const [name, created] of [['skills', j.createdSkillsRoot], ['memory', j.createdMemoryRoot]] as const) if (created) try { fs.rmdirSync(path.join(home, name)) } catch {}
      const soul = path.join(home, 'SOUL.md'), backup = path.join(botsDir(), ...backupRel(r.botId).split('/'))
      if (fileSha(soul) === expected.get('SOUL.md')) {
        try {
          if (j.soulBefore && fileSha(backup) === j.soulBefore) { const tmp = soul + '.' + r.id + '.restore'; fs.copyFileSync(backup, tmp); renameRetry(tmp, soul) }
          else if (!j.soulBefore) fs.rmSync(soul, { force: true })
          else left.push('SOUL.md')
        } catch { left.push('SOUL.md') }
      }
    }
    if (!readBinding(r.botId) && !left.includes('SOUL.md')) try { fs.rmSync(path.join(bindingsDir(), r.botId), { recursive: true, force: true }) } catch {}
    return left
  }
  function listFiles(dir: string, rel = ''): string[] {
    const out: string[] = []
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? rel + '/' + e.name : e.name
      if (e.isDirectory()) out.push(...listFiles(dir, r)); else out.push(r)
    }
    return out
  }
  /** An apply that stopped half way (worker or Orca closed): finished when its binding exists, rolled back otherwise. */
  async function recover() {
    if (!dc.ready || dc.readOnly || dc.changing || !botsDir()) return
    for (const r of reservations()) {
      if (r.state !== 'installing' || active.has(r.id) || !r.botId) continue
      if (readBinding(r.botId)) { try { fs.rmSync(pendingFile(r.id), { force: true }) } catch {} continue }
      let home: string | null = null
      try { const bot = (await deps.bots()).find(b => b.id === r.botId); if (bot) home = await homeOf(bot) } catch {}
      const left = rollback(r, home)
      const message = '上次套用範本時中斷，已復原寫入的檔案' + (left.length ? '；以下項目內容已變更，保留未刪：' + left.join('、') : '') + (home ? '' : '（找不到該 Bot 的資料夾，只清除資料中心內的暫存）') + '。可再套用一次。'
      const next: Reservation = { ...r, state: 'awaiting_bot', lastError: { code: 'interrupted', message, at: iso() } }
      delete next.installing; delete next.botId
      try { await saveReservation(next) } catch {}
      deps.log?.('[TFSPR bots] recovered interrupted apply ' + r.id.slice(0, 8) + ' left=' + left.length)
    }
  }

  // ---- Panel operations ------------------------------------------------------------------------------------
  /** Templates, the data center, reservations and bindings (the bindings matched against Orca's Bots). */
  async function status() {
    const t = templates()
    const base = { templates: t.templates.map(templateDto), templateErrors: t.errors, dataCenter: dataCenterInfo(), agentLabels: AGENT_LABELS }
    if (!dc.ready || !dc.manifest || !botsDir()) return { ...base, reservations: [], bindings: [], botsError: null, error: { code: 'data_center', message: '資料中心目前無法使用，無法建立 Bot 或讀取 Bot 關聯。' } }
    await lock(recover)
    let bots: FactoryBot[] | null = null, botsError: { code: string; message: string } | null = null
    try { bots = await deps.bots() } catch (e: any) { botsError = { code: String(e?.code || 'bots'), message: String(e?.message || '無法讀取 Orca Bot 清單') } }
    const sid = storageId()
    return {
      ...base, botsError, error: null,
      reservations: reservations().map(r => ({ id: r.id, template: r.template, botName: r.botName, agent: r.agent, createdAt: r.createdAt, expiresAt: r.expiresAt, expired: expired(r), state: r.state, lastError: r.lastError ?? null, purpose: templates().templates.find(x => x.id === r.template.id)?.purpose ?? '' })),
      bindings: bindings().map(b => {
        const bot = bots?.find(x => x.id === b.botId)
        const state = b.storageId !== sid ? 'other_data_center' : !bots ? 'unknown' : !bot ? 'bot_missing' : 'ok'
        return { botId: b.botId, botName: bot?.name ?? b.botName, savedName: b.botName, agent: bot?.agent ?? b.agent, template: b.template, installedAt: b.installedAt, state, storageId: b.storageId }
      }),
    }
  }

  async function prepare(input: any) {
    return lock(async () => {
      need(true)
      const t = templateOf(String(input?.templateId ?? ''))
      const botName = String(input?.botName ?? '').trim()
      const problem = botNameProblem(botName)
      if (problem) fail('bad_name', problem)
      const agent = String(input?.agent ?? t.defaults.agent)
      if (!t.defaults.agents.includes(agent)) fail('bad_agent', '這個範本不支援所選的 agent。')
      let bots: FactoryBot[]
      try { bots = await deps.bots() } catch (e: any) { return fail('bots', '無法讀取 Orca Bot 清單（' + String(e?.message || e) + '），未建立。') }
      if (bots.some(b => sameName(b.name, botName))) fail('name_taken', '已經有名為「' + botName + '」的 Bot。請換一個名稱（例如「' + suggestName(botName, bots.map(b => b.name)) + '」）；既有的 Bot 不會被變更。')
      const pending = reservations().filter(r => !expired(r))
      if (pending.some(r => sameName(r.botName, botName))) fail('name_reserved', '「' + botName + '」已在建立中，請先完成或取消那一筆。')
      const created = now()
      const r: Reservation = {
        format: RESERVATION_FORMAT, schemaVersion: 1, id: randomUUID(), storageId: storageId(),
        template: { id: t.id, version: t.version, name: t.name }, botName, agent,
        createdAt: new Date(created).toISOString(), expiresAt: new Date(created + RESERVATION_TTL_MS).toISOString(),
        knownBotIds: bots.map(b => b.id), state: 'awaiting_bot',
      }
      fs.mkdirSync(pendingDir(), { recursive: true })
      await writeJsonAtomic(pendingFile(r.id), r, { exclusive: true })
      return { reservation: { id: r.id, botName, agent, template: r.template, expiresAt: r.expiresAt, purpose: t.purpose } }
    })
  }

  /** The Bots that appeared since the reservation; `match` when exactly one has the reserved name. */
  async function check(input: any): Promise<any> {
    return lock(async () => {
      need(false)
      await recover()
      const r = readReservation(String(input?.reservationId ?? '')) ?? fail('no_reservation', '找不到這筆建立紀錄，可能已完成或取消。')
      if (expired(r)) return { state: 'expired', message: '這筆建立已超過 24 小時，請取消後重新建立，以免把無關的 Bot 當成新 Bot。' }
      let bots: FactoryBot[]
      try { bots = await deps.bots() } catch (e: any) { return { state: 'error', message: '無法讀取 Orca Bot 清單（' + String(e?.message || e) + '）。' } }
      const known = new Set(r.knownBotIds), bound = new Set(bindings().map(b => b.botId))
      const fresh = bots.filter(b => !known.has(b.id) && !bound.has(b.id))
      const exact = fresh.filter(b => sameName(b.name, r.botName))
      const candidates = fresh.map(b => ({ id: b.id, name: b.name, agent: b.agent ?? '', paused: b.paused, exact: sameName(b.name, r.botName) }))
      if (!fresh.length) return { state: 'waiting', candidates }
      // The person may pick any Bot that appeared since (e.g. renamed in Orca); otherwise only an exact, single name match.
      const chosen = String(input?.botId ?? '')
      const pick = chosen ? fresh.find(b => b.id === chosen) ?? null : exact.length === 1 ? exact[0] : null
      if (chosen && !pick) return { state: 'choose', candidates, message: '所選的 Bot 不是這筆建立之後才出現的新 Bot，不能使用。' }
      if (!pick) return { state: 'choose', candidates }
      return { state: 'found', candidates, ...(await planFor(r, pick, bots)) }
    })
  }
  async function planFor(r: Reservation, bot: FactoryBot, bots: FactoryBot[]) {
    const t = templateOf(r.template.id)
    const { files } = renderTemplate(t, { botName: bot.name })
    let home = '', homeError = ''
    try { home = await homeOf(bot) } catch (e: any) { homeError = String(e?.message || e) }
    const conflicts = home ? conflictsIn(home, files) : []
    const soulExists = home ? exists(path.join(home, 'SOUL.md')) : false
    const warnings: string[] = []
    if (bot.agent && bot.agent !== r.agent) warnings.push('這個 Bot 在 Orca 使用「' + (AGENT_LABELS[bot.agent] ?? bot.agent) + '」，與建立時選的「' + (AGENT_LABELS[r.agent] ?? r.agent) + '」不同；以 Orca 的設定為準。')
    if (!sameName(bot.name, r.botName)) warnings.push('這個 Bot 的名稱是「' + bot.name + '」，與建立時輸入的「' + r.botName + '」不同；SOUL.md 會使用「' + bot.name + '」。')
    if (bots.filter(b => sameName(b.name, bot.name)).length > 1) warnings.push('有多個同名 Bot，送審時外掛會拒絕；請先在 Orca 改名。')
    if (bot.paused) warnings.push('這個 Bot 目前已暫停。')
    if (t.version !== r.template.version) warnings.push('範本已更新為 ' + t.version + '（建立時為 ' + r.template.version + '），將安裝新版。')
    return {
      bot: { id: bot.id, name: bot.name, agent: bot.agent ?? '', paused: bot.paused }, homeError, conflicts, warnings,
      plan: { soul: soulExists ? 'replace' : 'create', files: files.map(f => ({ to: f.to, bytes: f.bytes })), skills: t.skills, memory: t.memory, binding: dc.manifest!.directories.bots + '/bindings/' + bot.id + '.json', backup: soulExists ? dc.manifest!.directories.bots + '/' + backupRel(bot.id) : null },
      template: { id: t.id, version: t.version, name: t.name },
    }
  }

  async function apply(input: any) {
    return lock(async () => {
      need(true)
      await recover()
      const r = readReservation(String(input?.reservationId ?? '')) ?? fail('no_reservation', '找不到這筆建立紀錄，可能已完成或取消。')
      if (r.state !== 'awaiting_bot') fail('busy', '這筆建立正在處理中。')
      if (expired(r)) fail('expired', '這筆建立已超過 24 小時，請取消後重新建立。')
      if (r.storageId !== storageId()) fail('other_data_center', '這筆建立屬於另一個資料中心，請取消後重新建立。')
      const botId = String(input?.botId ?? '')
      if (!UUID.test(botId)) fail('bad_bot', 'Bot ID 格式不正確。')
      if (r.knownBotIds.includes(botId)) fail('existing_bot', '只能套用到建立這筆紀錄之後才出現的新 Bot；既有的 Bot 不會被變更。')
      if (readBinding(botId)) fail('already_bound', '這個 Bot 已經由範本建立過，不會再次覆蓋。')
      let bots: FactoryBot[]
      try { bots = await deps.bots() } catch (e: any) { return fail('bots', '無法讀取 Orca Bot 清單（' + String(e?.message || e) + '），未變更任何檔案。') }
      const bot = bots.find(b => b.id === botId) ?? fail('bot_missing', '在 Orca 找不到這個 Bot，未變更任何檔案。')
      const t = templateOf(r.template.id)
      const home = await homeOf(bot)
      const { files, manifest } = renderTemplate(t, { botName: bot.name })
      for (const f of files) { const full = path.join(home, ...f.to.split('/')); if (!inside(home, full)) fail('unsafe_path', '範本檔案路徑不安全：' + f.to) }
      const conflicts = conflictsIn(home, files)
      if (conflicts.length) fail('conflict', 'Bot 資料夾已經有 ' + conflicts.join('、') + '，不會覆蓋既有的 Skills 或記憶；未變更任何檔案。')
      const soulPath = path.join(home, 'SOUL.md')
      const soulBefore = exists(soulPath) ? fs.readFileSync(soulPath) : null
      const skillDirs = [...new Set(files.filter(f => f.to.startsWith('skills/')).map(f => f.to.split('/')[1]))]
      const memory = files.filter(f => f.to.startsWith('memory/')).map(f => f.to.slice(7, -3))
      const journal: Reservation = {
        ...r, state: 'installing', botId,
        installing: { startedAt: iso(), plan: files.map(f => ({ to: f.to, sha256: f.sha256 })), skillDirs, memory, soulBefore: soulBefore ? sha256(soulBefore) : null, createdSkillsRoot: skillDirs.length > 0 && !exists(path.join(home, 'skills')), createdMemoryRoot: memory.length > 0 && !exists(path.join(home, 'memory')) },
      }
      delete journal.lastError
      active.add(r.id)
      try {
        await saveReservation(journal)
        let committed = false
        try {
          const backupFile = path.join(botsDir(), ...backupRel(botId).split('/'))
          if (soulBefore) { fs.rmSync(path.dirname(backupFile), { recursive: true, force: true }); writeDurable(backupFile, soulBefore); if (fileSha(backupFile) !== journal.installing!.soulBefore) fail('backup_failed', 'SOUL.md 備份驗證失敗。') }
          fault('backup')
          const staging = path.join(home, STAGING + r.id)
          fs.rmSync(staging, { recursive: true, force: true })
          for (const f of files) writeDurable(path.join(staging, ...f.to.split('/')), f.text)
          for (const f of files) if (fileSha(path.join(staging, ...f.to.split('/'))) !== f.sha256) fail('stage_failed', '暫存檔驗證失敗：' + f.to)
          fault('stage')
          if (skillDirs.length) fs.mkdirSync(path.join(home, 'skills'), { recursive: true })
          for (const dir of skillDirs) {
            const dest = path.join(home, 'skills', dir)
            if (exists(dest)) fail('conflict', 'Bot 資料夾已經有 skills/' + dir + '（剛剛才出現），不會覆蓋。')
            renameRetry(path.join(staging, 'skills', dir), dest)
            fault('skill:' + dir)
          }
          if (memory.length) fs.mkdirSync(path.join(home, 'memory'), { recursive: true })
          for (const topic of memory) {
            const dest = path.join(home, 'memory', topic + '.md')
            if (exists(dest)) fail('conflict', 'Bot 資料夾已經有 memory/' + topic + '.md（剛剛才出現），不會覆蓋。')
            renameRetry(path.join(staging, 'memory', topic + '.md'), dest)
          }
          // Orca's first-run turn may rewrite SOUL.md: if it changed since the backup, stop and roll back (never lose that edit).
          const nowSoul = exists(soulPath) ? fs.readFileSync(soulPath) : null
          if ((nowSoul ? sha256(nowSoul) : null) !== journal.installing!.soulBefore) fail('soul_changed', 'Bot 的 SOUL.md 在套用途中被變更（可能是 Bot 正在第一次對話），已復原；請稍候再套用。')
          renameRetry(path.join(staging, 'SOUL.md'), soulPath)
          fault('soul')
          fs.rmSync(staging, { recursive: true, force: true })
          for (const f of files) if (fileSha(path.join(home, ...f.to.split('/'))) !== f.sha256) fail('verify_failed', '安裝後驗證失敗：' + f.to)
          const binding: Binding = {
            format: BINDING_FORMAT, schemaVersion: 1, botId, botName: bot.name, agent: bot.agent || r.agent, storageId: storageId(),
            template: { id: t.id, version: t.version, name: t.name }, reservationId: r.id, createdAt: r.createdAt, installedAt: iso(),
            createdBy: { plugin: 'tfs-pr-browser', version: deps.version },
            installed: files.map(f => ({ to: f.to, sha256: f.sha256, bytes: f.bytes })), soulBackup: soulBefore ? backupRel(botId) : null, package: manifest,
          }
          fault('binding')
          await writeJsonAtomic(bindingFile(botId), binding, { exclusive: true })
          committed = true
          fault('finish')
          fs.rmSync(pendingFile(r.id), { force: true })
        } catch (e: any) {
          if (committed) { deps.log?.('[TFSPR bots] binding written, reservation cleanup deferred'); return done(botId, bot, t) }
          const left = rollback(journal, home)
          const code = e instanceof FactoryError ? e.code : String(e?.code || 'apply_failed')
          const message = (e instanceof FactoryError ? e.message : '套用範本失敗（' + code + '）。') + (left.length ? ' 以下項目內容已變更，保留未刪：' + left.join('、') + '。' : ' 已復原，Bot 資料夾維持套用前的內容。')
          const back: Reservation = { ...r, state: 'awaiting_bot', lastError: { code, message, at: iso() } }
          try { await saveReservation(back) } catch {}
          deps.log?.('[TFSPR bots] apply failed ' + code + ' left=' + left.length)
          throw new FactoryError(code, message)
        }
        return done(botId, bot, t)
      } finally { active.delete(r.id) }
    })
    async function done(botId: string, bot: FactoryBot, t: Template) {
      let selected = false
      if (input?.select === true && deps.selectBot) { try { await deps.selectBot(botId); selected = true } catch {} }
      return { ok: true, bot: { id: botId, name: bot.name, agent: bot.agent ?? '' }, template: { id: t.id, version: t.version, name: t.name }, selected }
    }
  }

  async function cancel(input: any) {
    return lock(async () => {
      need(true)
      const r = readReservation(String(input?.reservationId ?? '')) ?? fail('no_reservation', '找不到這筆建立紀錄，可能已完成或取消。')
      if (r.state === 'installing') fail('busy', '這筆建立正在套用，請稍候。')
      fs.rmSync(pendingFile(r.id), { force: true })
      return { ok: true }
    })
  }

  /** Template identity per Bot ID, for the Bot list. */
  function boundBots(): Record<string, { template: Binding['template']; installedAt: string; sameDataCenter: boolean }> {
    if (!dc.ready || !botsDir()) return {}
    const sid = storageId(), out: Record<string, any> = {}
    for (const b of bindings()) out[b.botId] = { template: b.template, installedAt: b.installedAt, sameDataCenter: b.storageId === sid }
    return out
  }

  /** The SOUL.md a template gives a Bot of the default name (manual setup fallback). */
  function defaultSoul(templateId = 'pr-review'): { name: string; soul: string } | null {
    const t = templates().templates.find(x => x.id === templateId)
    if (!t) return null
    const soul = renderTemplate(t, { botName: t.defaults.botName }).files.find(f => f.to === 'SOUL.md')
    return soul ? { name: t.defaults.botName, soul: soul.text } : null
  }

  return { status, prepare, check, apply, cancel, recover: () => lock(recover), boundBots, defaultSoul, dataCenterInfo, reservations, bindings, templates }
}
export type BotFactory = ReturnType<typeof createBotFactory>

/** A free name like「PR 審核 2」. */
export function suggestName(name: string, taken: string[]): string {
  for (let i = 2; i < 100; i++) { const n = name.trim() + ' ' + i; if (!taken.some(t => sameName(t, n))) return n }
  return name.trim() + ' ' + Date.now().toString(36)
}

/** Panel handlers: `bots.factory.*`. */
export function registerBotFactory(orca: { panels: { handle(name: string, fn: (input: any) => any): void } }, factory: BotFactory) {
  const clean = (value: unknown): any => JSON.parse(JSON.stringify(value ?? null))
  const errorOf = (e: any) => ({ code: e instanceof FactoryError ? e.code : String(e?.code || 'error'), message: String(e?.message || '未知錯誤') })
  const handle = (name: string, fn: (input: any) => Promise<unknown>) => orca.panels.handle(name, async (input: any) => { try { return clean(await fn(input)) } catch (e) { return clean({ ok: false, error: errorOf(e) }) } })
  handle('bots.factory.status', () => factory.status())
  handle('bots.factory.prepare', input => factory.prepare(input))
  handle('bots.factory.check', input => factory.check(input))
  handle('bots.factory.apply', input => factory.apply(input))
  handle('bots.factory.cancel', input => factory.cancel(input))
}

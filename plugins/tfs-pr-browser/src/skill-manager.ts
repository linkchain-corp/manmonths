import * as fs from 'node:fs'
import * as path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'

/**
 * v0.7.3 official shared review Skill (`tfspr-review`): one release resource inside the plugin, installed per Bot.
 *
 * Orca 1.4.305 has no command or plugin API to install a Skill into one Bot (`orca skills install` only installs Orca's
 * own bundled skills; `bot tools` manages MCP tools). A Bot's own Skills are the folders `<Bot Home>/skills/<name>/`
 * with a SKILL.md: Orca links them into the agents' folders (`.claude/skills`, `.agents/skills` → `skills`, a junction
 * on Windows, a copy where a link cannot be made). So installing is a safe file copy into that folder:
 *
 * - The Bot and its home are resolved again by ID before every operation (Orca's Bot list + its one local, unarchived
 *   Bot Home workspace), and the home's bot.json must name the same Bot ID. Only `<home>/skills/tfspr-review` is ever
 *   written; it must resolve inside the home, and neither `skills` nor the Skill folder may be a link.
 * - Staged next to the target (same volume), verified, swapped by rename; an existing copy is backed up outside the
 *   Bot home first (%LOCALAPPDATA%\Orca-TFSPR\skill-backups) and restored when anything fails. A journal lets an
 *   interrupted swap be finished or rolled back the next time that Bot is read.
 * - Nothing else in the Bot home is touched: not SOUL.md, not other Skills, not the old `tfspr-review-relay`.
 * - A same-name Skill the plugin did not install, a modified official copy, a damaged one or a newer local version is
 *   never replaced without the person's explicit confirmation; a newer one is never replaced automatically.
 *
 * The state is always read from the Bot home itself; nothing cached in the data center decides it (a data center moved
 * from another computer carries no Skill state).
 */
export const SKILL_NAME = 'tfspr-review'
export const LEGACY_SKILL = 'tfspr-review-relay'
export const MANIFEST_FILE = 'tfspr-skill.json'
export const SKILL_FORMAT = 'orca-tfs-pr-browser.skill'
/** Official releases (version → content digest): an older installed version is recognised as genuine. */
export const KNOWN_RELEASES: Record<string, string> = {
  /** v0.8.0–v0.8.7 (tfspr-review 1.1.0): recognised as genuine, offered as an update to the current release. */
  '1.1.0': 'bbc0492c16057fd545e1eb645f672071017caa4bc0d4cb5f5d8c7ad776838d10',
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/
const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}(\/[A-Za-z0-9][A-Za-z0-9._-]{0,80}){0,3}$/
const MAX_FILE = 512 * 1024
/** The steps an install journal records, in order (recover() refuses any other value). */
const JOURNAL_PHASES = ['staging', 'moving', 'swapping', 'verified']

export type SkillFile = { path: string; sha256: string; bytes: number }
export type SkillManifest = {
  format: string; formatVersion: 1; name: string; version: string; description?: string
  protocol: { schemaVersion: number; markers?: string[] }
  compatibility?: { plugin?: string; orca?: string; agents?: string[]; coexistsWith?: string[] }
  files: SkillFile[]
}
export type SkillPackage = { manifest: SkillManifest; digest: string; files: (SkillFile & { content: Buffer })[]; dir: string }

/** Text files are hashed normalised (BOM removed, CRLF → LF): a Git checkout that changes line endings is no edit. */
export const normalText = (b: Buffer | string) => (typeof b === 'string' ? b : b.toString('utf8')).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
export const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
export const fileHash = (b: Buffer) => sha256(normalText(b))
export const digestOf = (files: { path: string; sha256: string }[]) => sha256([...files].sort((a, b) => a.path < b.path ? -1 : 1).map(f => f.path + '\0' + f.sha256).join('\n'))
export function compareVersion(a: string, b: string): number {
  const x = a.split('.').map(Number), y = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0) ? -1 : 1
  return 0
}
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const readJson = (file: string): any => { try { return JSON.parse(normalText(fs.readFileSync(file))) } catch { return undefined } }
const lstat = (p: string) => { try { return fs.lstatSync(p) } catch { return null } }

/** A manifest as it must be (format, name, version, protocol, safe file paths with hashes), or why not. */
export function manifestProblem(m: unknown): string {
  if (!isObj(m)) return 'manifest_invalid'
  if (m.format !== SKILL_FORMAT || m.formatVersion !== 1) return 'manifest_format'
  if (m.name !== SKILL_NAME) return 'manifest_name'
  if (typeof m.version !== 'string' || !VERSION_RE.test(m.version)) return 'manifest_version'
  if (!isObj(m.protocol) || !Number.isSafeInteger(m.protocol.schemaVersion)) return 'manifest_protocol'
  if (!Array.isArray(m.files) || !m.files.length || m.files.length > 20) return 'manifest_files'
  const seen = new Set<string>()
  for (const f of m.files) {
    if (!isObj(f) || typeof f.path !== 'string' || !SAFE_FILE.test(f.path) || f.path.split('/').some((s: string) => s === '..' || s === '.') || f.path === MANIFEST_FILE) return 'manifest_files'
    if (typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256) || seen.has(f.path.toLowerCase())) return 'manifest_files'
    seen.add(f.path.toLowerCase())
  }
  if (!m.files.some((f: any) => f.path === 'SKILL.md')) return 'manifest_files'
  return ''
}

export function skillSourceDir(): string { return fileURLToPath(new URL('../skills/' + SKILL_NAME + '/', import.meta.url)) }
/** The plugin's own release resource, checked against its manifest (a damaged plugin copy is never installed). */
export function loadOfficial(dir: string = skillSourceDir()): SkillPackage {
  const manifest = readJson(path.join(dir, MANIFEST_FILE))
  const why = manifestProblem(manifest)
  if (why) throw Object.assign(new Error('外掛內的官方 Skill 資源不完整（' + why + '）。'), { code: 'package_corrupt' })
  const files = (manifest as SkillManifest).files.map(f => {
    const content = fs.readFileSync(path.join(dir, ...f.path.split('/')))
    const sha = fileHash(content)
    if (sha !== f.sha256) throw Object.assign(new Error('外掛內的官方 Skill 檔案 ' + f.path + ' 與清單雜湊不符。'), { code: 'package_corrupt' })
    return { ...f, bytes: Buffer.byteLength(normalText(content)), content: Buffer.from(normalText(content), 'utf8') }
  })
  return { manifest, digest: digestOf(files), files, dir }
}

export type SkillState = 'not_installed' | 'current' | 'update_available' | 'newer_local' | 'modified' | 'corrupt' | 'conflict' | 'unknown' | 'bot_unavailable'
export const STATE_TEXT: Record<SkillState, string> = {
  not_installed: '未安裝', current: '已是最新版本', update_available: '可更新', newer_local: '本機版本較新', modified: '內容已被修改',
  corrupt: '安裝損毀', conflict: '同名 Skill 衝突', unknown: '無法確認', bot_unavailable: 'Bot 不存在或不可用',
}
export type FileCheck = { path: string; state: 'same' | 'changed' | 'missing' | 'extra' }
export type SkillStatus = {
  state: SkillState; message: string; installedVersion: string | null; availableVersion: string; schemaVersion: number | null
  /** The installed copy carries the plugin's manifest (managed by the plugin), whatever its state. */
  managed: boolean; files: FileCheck[]
  /** The old relay Skill sits next to it (never touched). */
  legacy: boolean
  /** How Orca exposes the Bot's skills to each agent: link (to skills/), copy, missing, other. */
  exposure: { claude: string; agents: string }
  /**
   * Whether each supported agent reaches the current official files through the folder it reads (`.claude/skills` for
   * Claude Code, `.agents/skills` for Codex), checked through the link or in the copy, file by file. Installed (files in
   * `skills/`) is not the same as reachable by an agent, and neither proves that a chat loaded the Skill.
   */
  access?: Record<AgentName, AgentAccess>
  /** An interrupted install that could not be finished or rolled back: every operation on this Bot stays stopped. */
  recovery?: RecoveryProblem
}
export type RecoveryProblem = { code: string; message: string; journal: string; backup?: string }
export type AgentName = 'claude' | 'codex'
export const AGENTS: AgentName[] = ['claude', 'codex']
/** The folder each agent reads a Bot's Skills from (Orca links or copies `<Bot Home>/skills` there). */
export const AGENT_SKILL_DIRS: Record<AgentName, string[]> = { claude: ['.claude', 'skills'], codex: ['.agents', 'skills'] }
export type AgentAccessState = 'available' | 'missing' | 'not_synced' | 'stale' | 'other' | 'unknown'
export type AgentAccess = { state: AgentAccessState; via: 'link' | 'copy' | ''; message: string }
export const ACCESS_TEXT: Record<AgentAccessState, string> = {
  available: '可讀取', missing: '缺少 skills 連結', not_synced: '複本尚未同步', stale: '讀到的內容與官方不同', other: '連結指向其他位置', unknown: '無法確認',
}

/**
 * The state of the official Skill in one Bot home, read from disk. `home` must already be verified as the Bot's.
 * Never throws: anything unreadable is `unknown`.
 */
export function inspectHome(home: string, official: SkillPackage): SkillStatus {
  const base = { availableVersion: official.manifest.version, installedVersion: null as string | null, schemaVersion: null as number | null, managed: false, files: [] as FileCheck[], legacy: false, exposure: { claude: 'missing', agents: 'missing' }, access: undefined as Record<AgentName, AgentAccess> | undefined }
  const out =(state: SkillState, message = STATE_TEXT[state], extra: Partial<SkillStatus> = {}): SkillStatus => ({ ...base, state, message, ...extra })
  try {
    const skills = path.join(home, 'skills'), dir = path.join(skills, SKILL_NAME)
    base.legacy = !!lstat(path.join(skills, LEGACY_SKILL))?.isDirectory()
    base.exposure = { claude: exposure(home, ['.claude', 'skills'], skills), agents: exposure(home, ['.agents', 'skills'], skills) }
    base.access = { claude: agentAccess(home, 'claude', official), codex: agentAccess(home, 'codex', official) }
    const root = lstat(skills)
    if (root && (root.isSymbolicLink() || !root.isDirectory())) return out('unknown', 'Bot 的 skills 不是一般資料夾（可能是連結），外掛不會寫入。')
    const st = lstat(dir)
    if (!st) return out('not_installed')
    if (st.isSymbolicLink() || !st.isDirectory()) return out('conflict', '已有同名的 ' + SKILL_NAME + '，但不是一般資料夾（可能是連結），外掛不會變更。')
    const mf = path.join(dir, MANIFEST_FILE)
    if (!lstat(mf)) return out('conflict', '已有同名的 ' + SKILL_NAME + ' Skill，但不是由外掛安裝（沒有版本清單）。')
    const manifest = readJson(mf)
    const why = manifestProblem(manifest)
    if (why) return out('corrupt', '版本清單無法讀取或格式錯誤（' + why + '）。', { managed: true })
    const m = manifest as SkillManifest
    const files: FileCheck[] = []
    let broken = false, changed = false
    for (const f of m.files) {
      const p = path.join(dir, ...f.path.split('/')), s = lstat(p)
      if (!s || !s.isFile() || s.size > MAX_FILE) { files.push({ path: f.path, state: 'missing' }); broken = true; continue }
      const same = fileHash(fs.readFileSync(p)) === f.sha256
      files.push({ path: f.path, state: same ? 'same' : 'changed' }); if (!same) changed = true
    }
    for (const name of listFiles(dir)) if (name !== MANIFEST_FILE && !m.files.some(f => f.path.toLowerCase() === name.toLowerCase())) files.push({ path: name, state: 'extra' })
    const extra = files.some(f => f.state === 'extra')
    const info = { managed: true, installedVersion: m.version, schemaVersion: m.protocol.schemaVersion, files }
    if (broken) return out('corrupt', '缺少 ' + files.filter(f => f.state === 'missing').map(f => f.path).join('、') + '。', info)
    if (changed || extra) return out('modified', (changed ? '檔案內容與安裝時的版本清單不同（' + files.filter(f => f.state === 'changed').map(f => f.path).join('、') + '）' : '多了外掛沒有安裝的檔案（' + files.filter(f => f.state === 'extra').map(f => f.path).join('、') + '）') + '。', info)
    const cmp = compareVersion(m.version, official.manifest.version), digest = digestOf(m.files)
    if (cmp === 0) return digest === official.digest ? out('current', STATE_TEXT.current, info) : out('modified', '版本號與官方 ' + m.version + ' 相同，但內容不同（版本清單可能被修改）。', info)
    if (cmp < 0) return KNOWN_RELEASES[m.version] && KNOWN_RELEASES[m.version] !== digest ? out('modified', '版本 ' + m.version + ' 的內容與官方發行版不同。', info) : out('update_available', '已安裝 ' + m.version + '，可更新到 ' + official.manifest.version + '。', info)
    return out('newer_local', '已安裝 ' + m.version + '，比外掛內的 ' + official.manifest.version + ' 新；不會自動降級。', info)
  } catch (e: any) { return out('unknown', '無法讀取 Bot 的 Skill（' + String(e?.code || e?.message || 'read_failed') + '）。') }
}
/** Files of a folder (relative, `/`), at most 50, never following links. */
function listFiles(dir: string, rel = '', out: string[] = []): string[] {
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (out.length >= 50) break
    const r = rel ? rel + '/' + e.name : e.name
    if (e.isDirectory() && !e.isSymbolicLink()) listFiles(dir, r, out); else out.push(r)
  }
  return out
}
function exposure(home: string, parts: string[], skills: string): string {
  const p = path.join(home, ...parts), st = lstat(p)
  if (!st) return 'missing'
  if (st.isSymbolicLink()) { try { return samePath(fs.realpathSync(p), fs.realpathSync(skills)) ? 'link' : 'other' } catch { return 'other' } }
  return st.isDirectory() ? (lstat(path.join(p, SKILL_NAME)) ? 'copy' : 'directory') : 'other'
}
/**
 * Whether `agent` reaches the current official Skill through its own folder: a link to this Bot's `skills` (followed and
 * checked file by file), or a copy Orca keeps where it cannot link (its `tfspr-review` checked the same way). The
 * plugin only reads these folders; Orca creates and syncs them. Never throws.
 */
export function agentAccess(home: string, agent: AgentName, pkg: SkillPackage): AgentAccess {
  const rel = AGENT_SKILL_DIRS[agent].join('/')
  const res = (state: AgentAccessState, via: AgentAccess['via'], message: string): AgentAccess => ({ state, via, message })
  try {
    const p = path.join(home, ...AGENT_SKILL_DIRS[agent]), st = lstat(p), skills = path.join(home, 'skills')
    if (!st) return res('missing', '', rel + ' 不存在（Orca 會在同步 Bot 時建立，時機未確認）。')
    if (st.isSymbolicLink()) {
      let real: string
      try { real = fs.realpathSync(p) } catch { return res('other', 'link', rel + ' 是失效的連結。') }
      if (!lstat(skills) || !samePath(real, fs.realpathSync(skills))) return res('other', 'link', rel + ' 沒有指向這個 Bot 的 skills。')
      return filesMatch(path.join(p, SKILL_NAME), pkg) ? res('available', 'link', rel + ' 連結到 skills，讀得到官方版本。') : res('stale', 'link', '經由 ' + rel + ' 讀到的 ' + SKILL_NAME + ' 不是官方版本。')
    }
    if (!st.isDirectory()) return res('other', '', rel + ' 不是資料夾或連結。')
    const inner = path.join(p, SKILL_NAME)
    if (!lstat(inner)) return res('not_synced', 'copy', rel + ' 是複本，尚未包含 ' + SKILL_NAME + '（Orca 尚未同步）。')
    return filesMatch(inner, pkg) ? res('available', 'copy', rel + ' 的複本與官方版本相同。') : res('stale', 'copy', rel + ' 的複本與官方版本不同（可能尚未同步新版）。')
  } catch (e: any) { return res('unknown', '', '無法讀取 ' + rel + '（' + String(e?.code || 'read_failed') + '）。') }
}
/** Every official file is in `dir` (links followed by the OS, as the agent would) with the official content. */
function filesMatch(dir: string, pkg: SkillPackage): boolean {
  if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false
  for (const f of pkg.files) {
    const p = path.join(dir, ...f.path.split('/')), st = fs.statSync(p, { throwIfNoEntry: false })
    if (!st?.isFile() || st.size > MAX_FILE || fileHash(fs.readFileSync(p)) !== f.sha256) return false
  }
  return true
}
const samePath = (a: string, b: string) => path.resolve(a).replace(/[\\/]+$/, '').toLowerCase() === path.resolve(b).replace(/[\\/]+$/, '').toLowerCase()
/** True when `child` is `parent` itself or inside it (after resolving `..`). */
export const inside = (parent: string, child: string) => { const r = path.relative(path.resolve(parent), path.resolve(child)); return r === '' || !!r && !r.startsWith('..') && !path.isAbsolute(r) }

// ---- Differences (shown before a confirmed replacement) -------------------------------------------------------
export type DiffLine = { op: ' ' | '+' | '-'; text: string }
/** A small line diff (LCS), changed lines with one line of context, at most `max` lines. */
export function lineDiff(a: string, b: string, max = 80): { lines: DiffLine[]; added: number; removed: number; truncated: boolean } {
  const x = normalText(a).split('\n').slice(0, 600), y = normalText(b).split('\n').slice(0, 600)
  const n = x.length, m = y.length, L: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1])
  const all: DiffLine[] = []
  let i = 0, j = 0, added = 0, removed = 0
  while (i < n || j < m) {
    if (i < n && j < m && x[i] === y[j]) { all.push({ op: ' ', text: x[i] }); i++; j++ }
    else if (i < n && (j >= m || L[i + 1][j] >= L[i][j + 1])) { all.push({ op: '-', text: x[i++] }); removed++ }
    else { all.push({ op: '+', text: y[j++] }); added++ }
  }
  const keep = all.map((l, k) => l.op !== ' ' || all[k - 1]?.op && all[k - 1].op !== ' ' || all[k + 1]?.op && all[k + 1].op !== ' ')
  const lines = all.filter((_, k) => keep[k])
  return { lines: lines.slice(0, max).map(l => ({ op: l.op, text: l.text.slice(0, 300) })), added, removed, truncated: lines.length > max }
}

// ---- Operations -----------------------------------------------------------------------------------------------
export type SkillBot = { id: string; name: string; paused: boolean; agent?: string }
export type HomeResolution = { ok: true; bot: SkillBot; home: string } | { ok: false; code: string; message: string; bot?: SkillBot }
export type SkillDeps = {
  /** Every Bot Orca lists. */
  bots: () => Promise<SkillBot[]>
  /** The Bot's one local Bot Home folder as Orca reports it (not yet checked against bot.json). */
  homeOf: (bot: SkillBot, bots: SkillBot[]) => Promise<{ ok: true; path: string } | { ok: false; code: string; message: string }>
  /** Review tasks of this Bot still running (an update waits for them). */
  busy: (botId: string) => Promise<number>
  /** Where backups, journals and nothing else live (outside every Bot home). */
  workDir: string
  official?: () => SkillPackage
  now?: () => number
  log?: (m: string) => void
  /** Tests: fail at a named step of an install. */
  fault?: (step: string) => void
}
export type OpAction = 'install' | 'update' | 'replace' | 'none'
export type OpResult = { botId: string; botName: string; ok: boolean; action: OpAction; code: string; message: string; before?: SkillState; after?: SkillState; backup?: string }
/** What may happen to each state without and with the person's explicit confirmation. */
export function planFor(state: SkillState): { action: OpAction; confirm: boolean; reason: string } {
  switch (state) {
    case 'not_installed': return { action: 'install', confirm: false, reason: '' }
    case 'update_available': return { action: 'update', confirm: false, reason: '' }
    case 'current': return { action: 'none', confirm: false, reason: '已是最新版本，不需要安裝。' }
    case 'modified': return { action: 'replace', confirm: true, reason: '官方 Skill 已被修改，需要確認後才會以官方版本取代（原內容先備份）。' }
    case 'corrupt': return { action: 'replace', confirm: true, reason: '安裝損毀，需要確認後才會以官方版本重新安裝（原內容先備份）。' }
    case 'conflict': return { action: 'replace', confirm: true, reason: '已有同名但非外掛管理的 Skill，需要確認後才會取代（原內容先備份）。' }
    case 'newer_local': return { action: 'replace', confirm: true, reason: '本機版本較新，不會自動降級；確認後才會以外掛內的版本取代（原內容先備份）。' }
    default: return { action: 'none', confirm: false, reason: '' }
  }
}

export function createSkillManager(deps: SkillDeps) {
  const now = deps.now ?? Date.now
  const log = deps.log ?? (() => {})
  const fault = deps.fault ?? (() => {})
  const official = deps.official ?? (() => loadOfficial())
  const locks = new Set<string>()
  const journalDir = path.join(deps.workDir, 'skill-ops'), backupDir = path.join(deps.workDir, 'skill-backups')
  const journalOf = (botId: string) => path.join(journalDir, botId.toLowerCase() + '.json')

  /** The Bot by ID and its verified home: Orca lists it once, its name is unique, and the home's bot.json names it. */
  async function resolve(botId: string): Promise<HomeResolution> {
    const id = String(botId || '').toLowerCase()
    if (!UUID.test(id)) return { ok: false, code: 'bot_invalid', message: 'Bot ID 格式不正確。' }
    let all: SkillBot[]
    try { all = await deps.bots() } catch (e: any) { return { ok: false, code: 'bots_unreadable', message: '無法讀取 Orca 的 Bot 清單（' + String(e?.message || e) + '）。' } }
    const hits = all.filter(b => b.id.toLowerCase() === id)
    if (hits.length !== 1) return { ok: false, code: 'bot_missing', message: hits.length ? 'Orca 列出多個相同 ID 的 Bot。' : '找不到這個 Bot（可能已刪除）。' }
    const bot = hits[0]
    if (all.filter(b => b.name.toLowerCase() === bot.name.toLowerCase()).length !== 1) return { ok: false, bot, code: 'bot_ambiguous', message: '有多個名為「' + bot.name + '」的 Bot，無法確認 Bot 資料夾。' }
    let h
    try { h = await deps.homeOf(bot, all) } catch (e: any) { return { ok: false, bot, code: 'home_unreadable', message: '無法讀取 Bot 資料夾（' + String(e?.message || e) + '）。' } }
    if (!h.ok) return { ok: false, bot, code: h.code, message: h.message }
    if (!path.isAbsolute(h.path)) return { ok: false, bot, code: 'home_invalid', message: 'Bot 資料夾路徑不正確。' }
    let real: string
    try { real = fs.realpathSync(h.path) } catch { return { ok: false, bot, code: 'home_missing', message: 'Bot 資料夾不存在。' } }
    if (!lstat(real)?.isDirectory()) return { ok: false, bot, code: 'home_missing', message: 'Bot 資料夾不存在。' }
    const own = readJson(path.join(real, 'bot.json'))
    if (!isObj(own) || String(own.id || '').toLowerCase() !== id) return { ok: false, bot, code: 'home_mismatch', message: 'Bot 資料夾中的 bot.json 與這個 Bot 不一致，為避免寫錯 Bot，不會變更。' }
    return { ok: true, bot, home: real }
  }

  /**
   * Finishes or rolls back an interrupted swap of this Bot (the journal is written atomically before every step).
   *
   * - The journal must parse, name this Bot, this (already re-verified) Bot home and paths of the plugin's own naming
   *   directly inside it; `skills`, the target and the side folders must be plain folders, never links. Anything else
   *   stops: nothing is touched and the journal stays exactly as it is.
   * - Verified → the old copy is dropped. Anything earlier → the new copy is removed and the old one put back; a fresh
   *   install that stopped half-way leaves nothing behind. An unverified target is removed only when the journal says
   *   there was nothing before (`hadTarget: false`); an original that can be found nowhere is never "recovered" by
   *   guessing.
   * - Any failure keeps the journal (never overwritten by a later operation: apply() stops first) and reports it with
   *   the backup location.
   */
  function recover(botId: string, home: string, pkg: SkillPackage): { ok: true; did: string } | ({ ok: false } & RecoveryProblem) {
    const file = journalOf(botId)
    if (!lstat(file)) return { ok: true, did: '' }
    const target = path.join(home, 'skills', SKILL_NAME)
    let j: any, backup = ''
    const stop = (code: string, why: string) => {
      const message = '上次中斷的 Skill 安裝無法自動復原（' + why + '）。已停止這個 Bot 的 Skill 安裝與更新；復原紀錄保留在 ' + file + (backup ? '，原內容的備份在 ' + backup : '') + '。請確認 ' + target + ' 的內容後再移除復原紀錄。'
      log('[TFSPR skill] 無法復原中斷的 Skill 安裝（' + code + '）')
      return { ok: false as const, code, message, journal: file, ...(backup ? { backup } : {}) }
    }
    try { j = JSON.parse(normalText(fs.readFileSync(file))) } catch (e: any) { return stop('journal_corrupt', e instanceof SyntaxError ? '復原紀錄損毀，無法解析' : '無法讀取復原紀錄：' + String(e?.code || e?.message)) }
    if (!isObj(j)) return stop('journal_corrupt', '復原紀錄格式錯誤')
    backup = typeof j.backup === 'string' && path.isAbsolute(j.backup) && inside(backupDir, j.backup) ? j.backup : ''
    if (String(j.botId || '').toLowerCase() !== botId.toLowerCase()) return stop('journal_corrupt', '復原紀錄不屬於這個 Bot')
    if (!JOURNAL_PHASES.includes(j.phase)) return stop('journal_corrupt', '復原紀錄的步驟不明')
    if (typeof j.home !== 'string' || !samePath(j.home, home)) return stop('recovery_unsafe', '復原紀錄記載的 Bot 資料夾與目前不同')
    const side = (v: unknown, kind: 'new' | 'old') => typeof v === 'string' && path.isAbsolute(v) && samePath(path.dirname(v), home) && new RegExp('^\\.tfspr-skill-' + kind + '-\\d{1,16}-[0-9a-f]{8}$').test(path.basename(v)) ? v : null
    const staging = side(j.staging, 'new'), old = side(j.old, 'old')
    if (!staging || !old) return stop('journal_corrupt', '復原紀錄的暫存路徑不是外掛的格式')
    // Re-verified on disk: plain folders only, never a link to somewhere else.
    const root = lstat(path.join(home, 'skills'))
    if (root && (root.isSymbolicLink() || !root.isDirectory())) return stop('recovery_unsafe', 'Bot 的 skills 不是一般資料夾')
    for (const p of [target, staging, old]) { const st = lstat(p); if (st && (st.isSymbolicLink() || !st.isDirectory())) return stop('recovery_unsafe', path.basename(p) + ' 不是一般資料夾') }
    const hadTarget = j.hadTarget !== false
    try {
      fault('recover')
      if (j.phase === 'verified') {
        if (lstat(old)) {
          if (verifyDir(target, pkg)) fs.rmSync(old, { recursive: true, force: true })
          else { if (lstat(target)) fs.rmSync(target, { recursive: true, force: true }); renameRetry(old, target) }
        }
      } else if (lstat(old)) {
        // The original was moved aside: whatever is at the target now is the new, unverified copy.
        if (lstat(target)) fs.rmSync(target, { recursive: true, force: true })
        renameRetry(old, target)
      } else if (lstat(target)) {
        // No original aside: either it was never moved (hadTarget) or this was a fresh install.
        if (!hadTarget && j.phase === 'swapping' && !verifyDir(target, pkg)) fs.rmSync(target, { recursive: true, force: true })
      } else if (hadTarget && j.phase !== 'staging') return stop('recovery_failed', '找不到原本的 Skill，也找不到移開的舊資料夾')
      if (lstat(staging)) fs.rmSync(staging, { recursive: true, force: true })
      if (hadTarget && !lstat(target)) return stop('recovery_failed', '復原後仍找不到原本的 Skill')
      fs.rmSync(file, { force: true })
      log('[TFSPR skill] 已處理中斷的 Skill 安裝（' + String(j.phase) + '）')
      return { ok: true, did: String(j.phase) }
    } catch (e: any) { return stop('recovery_failed', String(e?.code || e?.message || 'error')) }
  }

  async function status(botId: string): Promise<{ bot?: SkillBot; status: SkillStatus; home?: string }> {
    const pkg = official()
    const r = await resolve(botId)
    if (!r.ok) return { bot: r.bot, status: { state: 'bot_unavailable', message: r.message, installedVersion: null, availableVersion: pkg.manifest.version, schemaVersion: null, managed: false, files: [], legacy: false, exposure: { claude: 'missing', agents: 'missing' } } }
    // An operation of this Bot owns its journal while it runs; a read never recovers underneath it.
    if (!locks.has(r.bot.id.toLowerCase())) {
      const rec = recover(r.bot.id, r.home, pkg)
      if (!rec.ok) { const { ok: _ok, ...problem } = rec; return { bot: r.bot, status: { ...inspectHome(r.home, pkg), state: 'unknown', message: problem.message, recovery: problem }, home: r.home } }
    }
    return { bot: r.bot, status: inspectHome(r.home, pkg), home: r.home }
  }
  /** Every Bot Orca lists with its Skill state (read again from each home). */
  async function list() {
    const pkg = official()
    const bots = await deps.bots()
    const rows = []
    for (const b of bots) {
      const s = await status(b.id)
      rows.push({ id: b.id, name: b.name, agent: b.agent || '', paused: b.paused, ...s.status })
    }
    return { official: officialInfo(pkg), bots: rows, checkedAt: new Date(now()).toISOString() }
  }
  function officialInfo(pkg = official()) {
    const m = pkg.manifest
    return { name: m.name, version: m.version, schemaVersion: m.protocol.schemaVersion, markers: m.protocol.markers || [], compatibility: m.compatibility || {}, files: m.files.map(f => ({ path: f.path, sha256: f.sha256, bytes: f.bytes })), digest: pkg.digest }
  }

  /**
   * Installs or updates the official Skill for one Bot. `confirm` must be true to replace anything the person has to
   * approve (modified, damaged, a same-name Skill, a newer local version); `expect` is the state the person saw, and a
   * different state now stops the operation (shown again first).
   */
  async function apply(botId: string, o: { confirm?: boolean; expect?: SkillState } = {}): Promise<OpResult> {
    const id = String(botId || '').toLowerCase()
    const result = (x: Partial<OpResult> & { ok: boolean; code: string; message: string }, name = ''): OpResult => ({ botId: id, botName: name, action: 'none', ...x })
    if (!UUID.test(id)) return result({ ok: false, code: 'bot_invalid', message: 'Bot ID 格式不正確。' })
    if (locks.has(id)) return result({ ok: false, code: 'busy_op', message: '這個 Bot 的 Skill 正在安裝或更新，請稍候。' })
    locks.add(id)
    try {
      let pkg: SkillPackage
      try { pkg = official() } catch (e: any) { return result({ ok: false, code: 'package_corrupt', message: String(e?.message || e) }) }
      const r = await resolve(id)
      if (!r.ok) return result({ ok: false, code: r.code, message: r.message + '未變更。' }, r.bot?.name)
      const name = r.bot.name, home = r.home
      // An interrupted earlier operation is finished or rolled back first; when that fails nothing more is done here
      // (the journal and the backup stay as they are for the person).
      const rec = recover(id, home, pkg)
      if (!rec.ok) return result({ ok: false, code: rec.code, message: rec.message, backup: rec.backup }, name)
      const before = inspectHome(home, pkg)
      if (o.expect && o.expect !== before.state) return result({ ok: false, code: 'state_changed', message: 'Skill 狀態已變更（現在是「' + STATE_TEXT[before.state] + '」），請重新整理後再操作。未變更。', before: before.state }, name)
      const plan = planFor(before.state)
      if (before.state === 'current') return result({ ok: true, code: 'already_current', message: '已是最新版本（' + pkg.manifest.version + '），不需要安裝。', before: before.state, after: before.state }, name)
      if (plan.action === 'none') return result({ ok: false, code: 'not_applicable', message: before.message + '未變更。', before: before.state }, name)
      if (plan.confirm && o.confirm !== true) return result({ ok: false, code: 'needs_confirmation', message: plan.reason, before: before.state, action: plan.action }, name)
      const running = await deps.busy(id).catch(() => -1)
      if (running !== 0) return result({ ok: false, code: 'bot_busy', message: running < 0 ? '無法確認這個 Bot 是否有進行中的審核，請稍後再試。未變更。' : '這個 Bot 還有 ' + running + ' 個進行中的審核任務；為避免同一個審核前後使用不同版本的協議，請在任務結束後再' + (plan.action === 'install' ? '安裝' : '更新') + '。未變更。', before: before.state, action: plan.action }, name)
      const out = swapIn(id, name, home, pkg, before)
      return result({ ...out, before: before.state, action: plan.action }, name)
    } finally { locks.delete(id) }
  }

  /** Stage → verify → back up → swap → verify; any failure restores what was there. */
  function swapIn(botId: string, botName: string, home: string, pkg: SkillPackage, before: SkillStatus): { ok: boolean; code: string; message: string; after?: SkillState; backup?: string } {
    const skills = path.join(home, 'skills'), target = path.join(skills, SKILL_NAME)
    if (!inside(home, target) || !samePath(path.dirname(path.dirname(target)), home)) return { ok: false, code: 'path_invalid', message: 'Skill 目標路徑不在 Bot 資料夾內，未變更。' }
    const tag = now() + '-' + randomBytes(4).toString('hex')
    const staging = path.join(home, '.tfspr-skill-new-' + tag), old = path.join(home, '.tfspr-skill-old-' + tag)
    const journal = journalOf(botId)
    const root = lstat(skills)
    if (root && (root.isSymbolicLink() || !root.isDirectory())) return { ok: false, code: 'path_invalid', message: 'Bot 的 skills 不是一般資料夾（可能是連結），未變更。' }
    const cur = lstat(target)
    if (cur && (cur.isSymbolicLink() || !cur.isDirectory())) return { ok: false, code: 'path_invalid', message: '已有的 ' + SKILL_NAME + ' 不是一般資料夾（可能是連結到其他位置），外掛不會變更；請手動處理。' }
    // A journal of another operation is never overwritten (recover() handles or reports it before this point).
    if (lstat(journal)) return { ok: false, code: 'journal_exists', message: '這個 Bot 還有未處理的 Skill 復原紀錄（' + journal + '），未變更。' }
    const hadTarget = !!cur
    let backup = '', swapped = false, movedOld = false, ownJournal = false
    /** Atomic: a complete journal replaces the previous one by rename, so a crash leaves the old or the new record. */
    const writeJournal = (phase: string) => {
      fs.mkdirSync(journalDir, { recursive: true })
      writeAtomic(journal, JSON.stringify({ v: 2, botId, botName, home, staging, old, hadTarget, ...(backup ? { backup } : {}), phase, at: new Date(now()).toISOString(), version: pkg.manifest.version }))
      ownJournal = true
    }
    try {
      // 1. Stage the release next to the target (same volume, so the swap is a rename) and verify it.
      writeJournal('staging')
      fs.mkdirSync(staging)
      for (const f of pkg.files) writeDurable(path.join(staging, ...f.path.split('/')), f.content)
      writeDurable(path.join(staging, MANIFEST_FILE), JSON.stringify(pkg.manifest, null, 2) + '\n')
      fault('staged')
      if (!verifyDir(staging, pkg)) throw Object.assign(new Error('暫存的 Skill 檔案驗證失敗'), { code: 'stage_verify' })
      // 2. Back up what is there now, outside the Bot home, and check the copy.
      if (lstat(target)) {
        backup = path.join(backupDir, botId, tag + '-' + (before.installedVersion || before.state))
        copyDir(target, path.join(backup, SKILL_NAME))
        writeDurable(path.join(backup, 'backup.json'), JSON.stringify({ botId, botName, home, state: before.state, version: before.installedVersion, at: new Date(now()).toISOString(), reason: 'before ' + (before.state === 'update_available' ? 'update' : 'replace') }, null, 2))
        if (!sameTree(target, path.join(backup, SKILL_NAME))) throw Object.assign(new Error('備份驗證失敗'), { code: 'backup_failed' })
        pruneBackups(botId)
        fault('backed_up')
        writeJournal('moving')
        renameRetry(target, old); movedOld = true
      }
      // 3. Swap in and verify the installed files.
      fs.mkdirSync(skills, { recursive: true })
      writeJournal('swapping')
      fault('before_swap')
      renameRetry(staging, target); swapped = true
      fault('swapped')
      const after = inspectHome(home, pkg)
      if (after.state !== 'current') throw Object.assign(new Error('安裝後驗證失敗（' + after.message + '）'), { code: 'verify_failed' })
      writeJournal('verified')
      if (movedOld) fs.rmSync(old, { recursive: true, force: true })
      fs.rmSync(journal, { force: true })
      log('[TFSPR skill] ' + botName + '：已安裝 ' + SKILL_NAME + ' ' + pkg.manifest.version)
      return { ok: true, code: before.state === 'not_installed' ? 'installed' : 'updated', message: (before.state === 'not_installed' ? '已安裝 ' : '已更新為 ') + pkg.manifest.version + (backup ? '；原內容已備份。' : '。') + '已開啟的 Chat 需要開新 Chat 才會載入新版。', after: 'current', backup: backup || undefined }
    } catch (e: any) {
      // Tests: the worker is gone at this point (no rollback runs); the next read recovers from the journal.
      if (e?.simulatedCrash) throw e
      if (!ownJournal) return { ok: false, code: String(e?.code || 'journal_failed'), message: '無法寫入安裝紀錄（' + String(e?.message || e?.code).slice(0, 200) + '），未變更。' }
      // Roll back: the new copy out, the old one back.
      let restored = true
      try {
        if (swapped && lstat(target)) fs.rmSync(target, { recursive: true, force: true })
        if (movedOld && lstat(old) && !lstat(target)) renameRetry(old, target)
        if (lstat(staging)) fs.rmSync(staging, { recursive: true, force: true })
        if (movedOld && !lstat(target)) restored = false
      } catch { restored = false }
      if (restored) try { fs.rmSync(journal, { force: true }) } catch {}
      const code = String(e?.code || 'install_failed')
      log('[TFSPR skill] ' + botName + '：安裝失敗（' + code + '），' + (restored ? '已恢復原狀' : '未能完全恢復'))
      return { ok: false, code: restored ? code : 'rollback_incomplete', message: '安裝失敗（' + String(e?.message || code).slice(0, 200) + '）。' + (restored ? (before.state === 'not_installed' ? '未留下任何檔案。' : '已恢復原本的 Skill。') : '未能完全恢復，原內容的備份在 ' + (backup || '（無，這是全新安裝）') + '；復原紀錄保留在 ' + journal + '，下次讀取這個 Bot 時會再嘗試復原，完成前不會再安裝或更新。'), backup: backup || undefined, after: inspectHome(home, pkg).state }
    }
  }
  function verifyDir(dir: string, pkg: SkillPackage): boolean {
    for (const f of pkg.files) { const p = path.join(dir, ...f.path.split('/')); if (!lstat(p)?.isFile() || fileHash(fs.readFileSync(p)) !== f.sha256) return false }
    return manifestProblem(readJson(path.join(dir, MANIFEST_FILE))) === ''
  }
  function pruneBackups(botId: string) {
    try {
      const dir = path.join(backupDir, botId), list = fs.readdirSync(dir).filter(n => /^\d{13}-/.test(n)).sort()
      for (const n of list.slice(0, Math.max(0, list.length - 5))) fs.rmSync(path.join(dir, n), { recursive: true, force: true })
    } catch {}
  }

  /** One Bot after another; every Bot gets its own result (success, failure or the reason it was skipped). */
  async function applyMany(items: { botId: string; expect?: SkillState; confirm?: boolean }[]) {
    const results: OpResult[] = []
    const seen = new Set<string>()
    for (const it of items.slice(0, 100)) {
      const id = String(it?.botId || '').toLowerCase()
      if (seen.has(id)) continue
      seen.add(id)
      results.push(await apply(id, { expect: it.expect, confirm: it.confirm === true }))
    }
    return { results, succeeded: results.filter(r => r.ok && r.code !== 'already_current').length, unchanged: results.filter(r => r.code === 'already_current').length, failed: results.filter(r => !r.ok).length }
  }

  /** Differences between the installed copy and the official release (files and versions). */
  async function diff(botId: string) {
    const pkg = official()
    const r = await resolve(botId)
    if (!r.ok) return { ok: false, message: r.message }
    const dir = path.join(r.home, 'skills', SKILL_NAME), st = inspectHome(r.home, pkg)
    if (!lstat(dir)) return { ok: true, status: st, files: [] }
    const files = []
    for (const f of pkg.files) {
      const p = path.join(dir, ...f.path.split('/'))
      const local = lstat(p)?.isFile() && (lstat(p)!.size <= MAX_FILE) ? fs.readFileSync(p, 'utf8') : null
      files.push({ path: f.path, state: local === null ? 'missing' : fileHash(Buffer.from(local)) === f.sha256 ? 'same' : 'changed', diff: local === null || fileHash(Buffer.from(local)) === f.sha256 ? null : lineDiff(local, normalText(f.content)) })
    }
    for (const name of listFiles(dir)) if (name !== MANIFEST_FILE && !pkg.files.some(f => f.path.toLowerCase() === name.toLowerCase())) files.push({ path: name, state: 'extra', diff: null })
    return { ok: true, status: st, official: officialInfo(pkg), files }
  }

  /**
   * Writes the official package for a manual install to `<parent>/tfspr-review-<version>/`: the Skill folder, its
   * manifest and the install notes. Refuses an existing folder (nothing is overwritten) and checks what it wrote.
   */
  function exportPackage(parent: string) {
    const pkg = official()
    const p = String(parent || '').trim()
    if (!p || !path.isAbsolute(p)) return { ok: false, message: '請輸入完整的資料夾路徑（例如 D:\\Skills）。' }
    if (!lstat(p)?.isDirectory()) return { ok: false, message: '資料夾不存在：' + p }
    const out = path.join(p, SKILL_NAME + '-' + pkg.manifest.version)
    if (lstat(out)) return { ok: false, message: '已有 ' + out + '，不會覆蓋；請換一個資料夾或先移走它。' }
    try {
      fs.mkdirSync(out)
      const dir = path.join(out, SKILL_NAME)
      fs.mkdirSync(dir)
      for (const f of pkg.files) writeDurable(path.join(dir, ...f.path.split('/')), f.content)
      writeDurable(path.join(dir, MANIFEST_FILE), JSON.stringify(pkg.manifest, null, 2) + '\n')
      const notes = path.join(pkg.dir, '..', 'MANUAL-INSTALL.md')
      writeDurable(path.join(out, '安裝說明.md'), lstat(notes) ? normalText(fs.readFileSync(notes)) : manualNotes(pkg))
      if (!verifyDir(dir, pkg)) throw Object.assign(new Error('匯出的檔案驗證失敗'), { code: 'export_verify' })
      return { ok: true, path: out, version: pkg.manifest.version, files: pkg.files.length + 2 }
    } catch (e: any) {
      try { fs.rmSync(out, { recursive: true, force: true }) } catch {}
      return { ok: false, message: '匯出失敗（' + String(e?.message || e?.code) + '），未留下檔案。' }
    }
  }
  /** True while an install or update of this Bot's Skill runs (new review tasks of this Bot wait for it). */
  const isBusy = (botId: string) => locks.has(String(botId || '').toLowerCase())
  return { resolve, status, list, apply, applyMany, diff, exportPackage, officialInfo, recover, isBusy, get busyBots() { return [...locks] } }
}
export type SkillManager = ReturnType<typeof createSkillManager>

export function manualNotes(pkg: SkillPackage) {
  return '# 手動安裝 ' + SKILL_NAME + ' ' + pkg.manifest.version + '\n\n1. 在 Orca 找到 Bot 的資料夾（預設 `%USERPROFILE%\\.orca\\bots\\<Bot 資料夾>`，裡面有 bot.json 與 SOUL.md）。\n2. 把 `' + SKILL_NAME + '` 整個資料夾複製到 `<Bot 資料夾>\\skills\\`，結果是 `<Bot 資料夾>\\skills\\' + SKILL_NAME + '\\SKILL.md`。\n3. 已有同名資料夾時先備份再取代。\n4. 開一個新的 Bot Chat，Skill 才會載入。\n'
}

/** Writes a file and flushes it before returning. */
/**
 * Replaces `file` atomically: the complete content is written and flushed to a new file in the same folder, then renamed
 * over the old one. A crash leaves either the previous or the new content, never a torn mix.
 */
export function writeAtomic(file: string, data: string) {
  const tmp = file + '.' + process.pid + '-' + randomBytes(4).toString('hex') + '.tmp'
  try { writeDurable(tmp, data); renameRetry(tmp, file) } catch (e) { try { fs.rmSync(tmp, { force: true }) } catch {} throw e }
}
export function writeDurable(file: string, data: string | Buffer, flag = 'wx') {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const fd = fs.openSync(file, flag)
  try { fs.writeSync(fd, typeof data === 'string' ? Buffer.from(data, 'utf8') : data); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}
/** Windows may hold a just-written folder open (indexers, Orca's own watcher) for a moment. */
export function renameRetry(from: string, to: string) {
  let last: any
  for (let i = 0; i < 8; i++) {
    try { fs.renameSync(from, to); return } catch (e: any) { last = e; if (!['EPERM', 'EBUSY', 'EACCES'].includes(e?.code)) throw e; const until = Date.now() + 50 * (i + 1); while (Date.now() < until) { /* short wait */ } }
  }
  throw last
}
/** Regular files only: links inside a Skill folder are neither copied nor followed. */
function copyDir(from: string, to: string) {
  fs.mkdirSync(to, { recursive: true })
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name), b = path.join(to, e.name)
    if (e.isDirectory()) copyDir(a, b); else if (e.isFile()) writeDurable(b, fs.readFileSync(a))
  }
}
function regularFiles(dir: string, rel = '', out: string[] = []): string[] {
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? rel + '/' + e.name : e.name
    if (e.isDirectory()) regularFiles(dir, r, out); else if (e.isFile()) out.push(r)
  }
  return out
}
/** Same regular files with the same bytes. */
function sameTree(a: string, b: string): boolean {
  const x = regularFiles(a).sort(), y = regularFiles(b).sort()
  return x.join('\n') === y.join('\n') && x.every(f => sha256(fs.readFileSync(path.join(a, ...f.split('/')))) === sha256(fs.readFileSync(path.join(b, ...f.split('/')))))
}

/**
 * What the brief may rely on (task engine preflight). Four things are kept apart:
 * - installed: the current official files are in `<Bot Home>/skills/tfspr-review` (bot.json names this Bot);
 * - reachable: the agent that will read the brief finds those same files through its own folder (`.claude/skills`
 *   or `.agents/skills`: a link to `skills`, or an up-to-date copy);
 * - loaded: only a chat that starts after this check can have loaded them (Orca and the agents read Skills when a
 *   session starts); an already open chat — Home Chat above all — may still hold an older list or none;
 * - used: only the Bot's optional `skill` field says so, and it is recorded, never trusted.
 *
 * `installed` (the short brief) is returned only when the first two hold for every agent that may read the review
 * brief, in a chat started after this check:
 * - direct: the worker launches a new chat with the Bot's own agent → that agent must reach the files;
 * - home: Home Chat (already open) only forwards the brief, which carries every delegation step itself; the review chat
 *   it opens is new, but its agent is chosen by Home Chat from SOUL.md → every supported agent must reach the files.
 * Anything else, an unknown or unsupported agent, or anything unreadable → `fallback` (the complete rules).
 */
export function skillUseFor(botId: string, homePath: string, pkg: SkillPackage, o: { agent?: string; mode?: 'direct' | 'home' } = {}): { state: 'installed' | 'fallback'; version?: string; status: SkillState | 'agent_unreachable' | 'agent_unknown'; agents?: string; reason?: string } {
  try {
    const home = fs.realpathSync(homePath)
    const own = readJson(path.join(home, 'bot.json'))
    if (!isObj(own) || String(own.id || '').toLowerCase() !== String(botId).toLowerCase()) return { state: 'fallback', status: 'bot_unavailable' }
    const s = inspectHome(home, pkg)
    if (s.state !== 'current') return { state: 'fallback', status: s.state, ...(s.installedVersion ? { version: s.installedVersion } : {}) }
    const version = s.installedVersion || pkg.manifest.version
    const agent = String(o.agent || '').toLowerCase()
    if (!(AGENTS as string[]).includes(agent)) return { state: 'fallback', status: 'agent_unknown', version, reason: agent ? 'Agent「' + agent + '」的 Skill 載入方式未經確認' : '無法確認審核 Chat 使用的 Agent' }
    const need: AgentName[] = o.mode === 'home' ? [agent as AgentName, ...AGENTS.filter(a => a !== agent)] : [agent as AgentName]
    const access = s.access || { claude: agentAccess(home, 'claude', pkg), codex: agentAccess(home, 'codex', pkg) }
    const missing = need.filter(a => access[a].state !== 'available')
    const agents = need.map(a => a + ':' + (access[a].state === 'available' ? access[a].via : access[a].state)).join(',')
    if (missing.length) return { state: 'fallback', status: 'agent_unreachable', version, agents, reason: missing.map(a => access[a].message).join(' ') + (o.mode === 'home' && missing.some(a => a !== agent) ? '（Home Chat 可能改用其他 Agent 開審核 Chat）' : '') }
    return { state: 'installed', version, status: 'current', agents }
  } catch { return { state: 'fallback', status: 'unknown' } }
}
/** The short SOUL.md addition the settings offer to copy (the plugin never writes a SOUL.md). */
export const SOUL_SNIPPET = '收到 TFS PR Browser 的正式審核任務（第一行是 [TFSPR-REQ:…] 或 [TFSPR-HOME:…]）時，必須遵循 tfspr-review Skill 的審核協議及結果回報格式；審核範圍與判斷標準仍依本 SOUL.md。同一個 PR 的複審可能接續送到先前的審核 Chat：可參考前次脈絡，但每次都重新從 TFS 讀取最新資料，結論以 TFS 當下狀態為準。'

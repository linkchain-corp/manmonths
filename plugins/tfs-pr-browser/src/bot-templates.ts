import * as fs from 'node:fs'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

/**
 * v0.7.0 Bot templates. Each folder of `bot-templates/` is one template: `template.json` (identity, defaults) and a
 * `package/` laid out as an Orca bot package (the format Orca's own bot sharing uses):
 *
 *   package/dev.orca.bot-sharing/bot.json   Orca package manifest, schemaVersion 1 (name, purpose, agentHint, skills…)
 *   package/SOUL.md                         → <bot home>/SOUL.md
 *   package/skills/<name>/<path>            → <bot home>/skills/<name>/<path> (Orca links them for the agent)
 *   package/memory/<topic>.md               → <bot home>/memory/<topic>.md
 *
 * Nothing here knows any particular template: the panel lists whatever validates, so a new Bot is a new folder.
 * Templates are read-only data; only `{{botName}}` is filled in.
 */
export const TEMPLATE_FORMAT = 'orca-tfs-pr-browser.bot-template'
export const PACKAGE_MANIFEST = 'dev.orca.bot-sharing/bot.json'
export const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
/** Orca's skill and memory names: lowercase letters, digits and dashes. */
export const PART_RE = /^[a-z0-9][a-z0-9-]{0,63}$/
const AGENT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
const SEMVER = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i
const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.-]*)\s*\}\}/g
export const VARIABLES = ['botName'] as const
export const LIMITS = { files: 64, fileBytes: 256 * 1024, totalBytes: 1024 * 1024, botName: 60 }
export const AGENT_LABELS: Record<string, string> = { claude: 'Claude Code', codex: 'Codex' }

export type TemplateFile = { path: string; to: string; bytes: number; text: string }
export type Template = {
  id: string; name: string; description: string; version: string
  defaults: { botName: string; agent: string; agents: string[]; selectForDispatch: boolean }
  requirements: string[]
  /** From the Orca package manifest. */
  purpose: string; agentHint: string; skills: string[]; memory: string[]; setupNote: string
  manifest: Record<string, unknown>
  files: TemplateFile[]
}
export type TemplateError = { id: string; message: string }
export type RenderedFile = { to: string; text: string; sha256: string; bytes: number }

/** The plugin's own bot-templates folder (the worker module lives in <plugin>/src). */
export function templatesRoot(): string { return fileURLToPath(new URL('../bot-templates/', import.meta.url)) }
export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown, max: number) => typeof v === 'string' && v.trim().length > 0 && v.length <= max

/** '' when the name can be a Bot name (Orca folder and display name); otherwise why not. */
export function botNameProblem(input: unknown): string {
  const name = typeof input === 'string' ? input.trim() : ''
  if (!name) return '請輸入 Bot 名稱。'
  if (name.length > LIMITS.botName) return 'Bot 名稱最多 ' + LIMITS.botName + ' 個字。'
  if (/[\u0000-\u001f\u007f]/.test(name)) return 'Bot 名稱不能包含控制字元。'
  if (/[\\/:*?"<>|{}]/.test(name)) return 'Bot 名稱不能包含 \\ / : * ? " < > | { }。'
  if (/^\.+$/.test(name)) return 'Bot 名稱不正確。'
  return ''
}
/** Orca compares Bot names without case. */
export const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/** Where a package file goes in the Bot home, by Orca's package rules; null = not installed (manifest) or not allowed. */
export function destinationOf(rel: string): { to: string; role: 'soul' | 'skill' | 'memory' } | { role: 'manifest' } | null {
  if (rel === PACKAGE_MANIFEST) return { role: 'manifest' }
  if (rel === 'SOUL.md') return { to: 'SOUL.md', role: 'soul' }
  const memory = /^memory\/([^/]+)\.md$/.exec(rel)
  if (memory) return PART_RE.test(memory[1]) ? { to: rel, role: 'memory' } : null
  const skill = /^skills\/([^/]+)\/(.+)$/.exec(rel)
  if (skill && PART_RE.test(skill[1]) && skill[2].split('/').every(s => SEGMENT.test(s) && !RESERVED.test(s) && s !== '.' && s !== '..')) return { to: rel, role: 'skill' }
  return null
}

function walk(root: string, rel = '', out: { rel: string; full: string }[] = []): { rel: string; full: string }[] {
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const r = rel ? rel + '/' + entry.name : entry.name
    if (entry.isSymbolicLink()) throw new Error('套件內不可有連結：' + r)
    if (entry.isDirectory()) walk(root, r, out)
    else if (entry.isFile()) out.push({ rel: r, full: path.join(root, r) })
    else throw new Error('套件內有不支援的項目：' + r)
    if (out.length > LIMITS.files) throw new Error('套件檔案超過 ' + LIMITS.files + ' 個。')
  }
  return out
}

/** Reads and checks one template folder. Throws a readable message when it cannot be offered. */
export function readTemplate(dir: string): Template {
  const id = path.basename(dir)
  let meta: any
  try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'template.json'), 'utf8').replace(/^﻿/, '')) } catch { throw new Error('template.json 無法讀取或不是有效的 JSON。') }
  if (!isObj(meta) || meta.format !== TEMPLATE_FORMAT) throw new Error('template.json 的 format 不正確。')
  if (meta.schemaVersion !== 1) throw new Error('template.json 的 schemaVersion ' + String(meta.schemaVersion) + ' 不支援；請更新外掛。')
  if (!ID_RE.test(String(meta.id)) || meta.id !== id) throw new Error('範本 ID 必須與資料夾名稱相同，且只用小寫英數與 -。')
  if (!str(meta.name, 40)) throw new Error('範本名稱不正確。')
  if (!str(meta.description, 400)) throw new Error('範本描述不正確。')
  if (!SEMVER.test(String(meta.version))) throw new Error('範本版本必須是「主.次.修」。')
  const d = isObj(meta.defaults) ? meta.defaults : {}
  const agents: string[] = Array.isArray(d.agents) ? d.agents.map(String) : []
  if (!agents.length || agents.length > 8 || !agents.every(a => AGENT_RE.test(a)) || new Set(agents).size !== agents.length) throw new Error('defaults.agents 不正確。')
  if (!agents.includes(String(d.agent))) throw new Error('defaults.agent 必須在 defaults.agents 之中。')
  if (botNameProblem(d.botName)) throw new Error('defaults.botName 不正確：' + botNameProblem(d.botName))
  const requirements: string[] = Array.isArray(meta.requirements) ? meta.requirements : []
  if (requirements.length > 10 || !requirements.every(r => str(r, 300))) throw new Error('requirements 不正確。')
  const pkgRel = String(meta.package ?? 'package')
  if (!SEGMENT.test(pkgRel)) throw new Error('package 必須是範本資料夾內的資料夾名稱。')
  const pkg = path.join(dir, pkgRel)
  if (!fs.existsSync(pkg) || !fs.lstatSync(pkg).isDirectory()) throw new Error('找不到套件資料夾 ' + pkgRel + '。')

  const files: TemplateFile[] = []
  let manifest: any = null, total = 0
  for (const f of walk(pkg)) {
    const dest = destinationOf(f.rel)
    if (!dest) throw new Error('套件內有 Orca Bot 套件不允許的檔案：' + f.rel)
    const data = fs.readFileSync(f.full)
    if (data.length > LIMITS.fileBytes) throw new Error('檔案過大：' + f.rel)
    total += data.length
    if (total > LIMITS.totalBytes) throw new Error('套件總大小超過 ' + Math.round(LIMITS.totalBytes / 1024) + ' KB。')
    const text = data.toString('utf8')
    if (text.includes('\u0000') || Buffer.from(text, 'utf8').length !== data.length) throw new Error('只支援 UTF-8 文字檔：' + f.rel)
    for (const m of text.matchAll(PLACEHOLDER)) if (!(VARIABLES as readonly string[]).includes(m[1])) throw new Error(f.rel + ' 使用了不支援的變數 {{' + m[1] + '}}。')
    if (dest.role === 'manifest') { try { manifest = JSON.parse(text.replace(/^﻿/, '')) } catch { throw new Error(PACKAGE_MANIFEST + ' 不是有效的 JSON。') } continue }
    files.push({ path: f.rel, to: dest.to, bytes: data.length, text })
  }
  if (!isObj(manifest)) throw new Error('套件缺少 ' + PACKAGE_MANIFEST + '。')
  if (manifest.schemaVersion !== 1) throw new Error(PACKAGE_MANIFEST + ' 的 schemaVersion 必須是 1。')
  if (typeof manifest.purpose !== 'string' || manifest.purpose.length > 200) throw new Error(PACKAGE_MANIFEST + ' 的 purpose 不正確（最多 200 字）。')
  if (!agents.includes(String(manifest.agentHint))) throw new Error(PACKAGE_MANIFEST + ' 的 agentHint 必須是範本可選的 agent。')
  if (manifest.setupNote !== undefined && (typeof manifest.setupNote !== 'string' || manifest.setupNote.length > 2000)) throw new Error(PACKAGE_MANIFEST + ' 的 setupNote 不正確。')
  const names = (key: string) => Array.isArray(manifest[key]) ? manifest[key].map((s: any) => String(s?.name ?? s?.topic ?? '')) : []
  const skills = names('skills'), memory = names('memory')
  const skillDirs = [...new Set(files.filter(f => f.to.startsWith('skills/')).map(f => f.to.split('/')[1]))].sort()
  const memoryFiles = files.filter(f => f.to.startsWith('memory/')).map(f => f.to.slice(7, -3)).sort()
  if (JSON.stringify([...skills].sort()) !== JSON.stringify(skillDirs)) throw new Error(PACKAGE_MANIFEST + ' 的 skills 清單與 skills/ 資料夾不一致。')
  if (JSON.stringify([...memory].sort()) !== JSON.stringify(memoryFiles)) throw new Error(PACKAGE_MANIFEST + ' 的 memory 清單與 memory/ 檔案不一致。')
  for (const s of skillDirs) if (!files.some(f => f.to === 'skills/' + s + '/SKILL.md')) throw new Error('skill「' + s + '」缺少 SKILL.md。')
  if (!files.some(f => f.to === 'SOUL.md')) throw new Error('套件缺少 SOUL.md。')
  for (const key of ['tools', 'connectors', 'schedules', 'eventSuggestions']) if (Array.isArray(manifest[key]) && manifest[key].length) throw new Error(PACKAGE_MANIFEST + ' 的 ' + key + ' 這一版外掛無法安裝，請留空。')
  return {
    id, name: meta.name.trim(), description: meta.description.trim(), version: meta.version,
    defaults: { botName: d.botName.trim(), agent: String(d.agent), agents, selectForDispatch: d.selectForDispatch !== false },
    requirements, purpose: manifest.purpose, agentHint: String(manifest.agentHint), skills: skillDirs, memory: memoryFiles,
    setupNote: typeof manifest.setupNote === 'string' ? manifest.setupNote : '', manifest, files,
  }
}

/** Every template folder: the valid ones, and why the others cannot be offered. Never throws. */
export function loadTemplates(root = templatesRoot()): { templates: Template[]; errors: TemplateError[] } {
  const templates: Template[] = [], errors: TemplateError[] = []
  let entries: fs.Dirent[] = []
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch (e: any) { return { templates, errors: [{ id: '', message: '找不到 Bot 範本資料夾（' + String(e?.code || '讀取失敗') + '）。' }] } }
  for (const e of entries.sort((a, b) => a.name < b.name ? -1 : 1)) {
    if (!e.isDirectory()) continue
    try { templates.push(readTemplate(path.join(root, e.name))) } catch (err: any) { errors.push({ id: e.name, message: String(err?.message || err) }) }
  }
  return { templates, errors }
}

/** The files a Bot named `botName` gets, with their hashes, and the rendered Orca package manifest. */
export function renderTemplate(t: Template, vars: { botName: string }): { files: RenderedFile[]; manifest: Record<string, unknown> } {
  const problem = botNameProblem(vars.botName)
  if (problem) throw new Error(problem)
  const name = vars.botName.trim()
  const fill = (text: string) => text.replace(PLACEHOLDER, (_m, key) => key === 'botName' ? name : _m)
  const files = t.files.map(f => { const text = fill(f.text); return { to: f.to, text, sha256: sha256(text), bytes: Buffer.byteLength(text) } })
  return { files, manifest: JSON.parse(fill(JSON.stringify(t.manifest))) }
}

/** What the panel shows of a template (no file contents). */
export function templateDto(t: Template) {
  return {
    id: t.id, name: t.name, description: t.description, version: t.version, defaults: t.defaults, requirements: t.requirements,
    purpose: t.purpose, setupNote: t.setupNote, skills: t.skills, memory: t.memory,
    agents: t.defaults.agents.map(id => ({ id, label: AGENT_LABELS[id] ?? id })),
    files: t.files.map(f => ({ to: f.to, bytes: f.bytes })),
  }
}

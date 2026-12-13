import * as fs from 'node:fs'
import * as path from 'node:path'
import { execFile } from 'node:child_process'
import { readManifest, MANIFEST_FILE } from './data-center'

/**
 * v0.7.1 folder browser for choosing a data-center location. Orca's plugin host API has no folder picker, so the panel
 * lists this computer's drives and folders through the worker (read only: nothing is created, moved or written here).
 * The chosen path still goes through dataCenter.inspect / dataCenter.apply, which do every check.
 */
export type Drive = { root: string; label: string; type: string; usable: boolean; freeBytes: number | null }
export type FolderEntry = { name: string; path: string; dataCenter: boolean }
export type FolderList =
  | { ok: true; path: ''; parent: null; drives: Drive[]; folders: [] }
  | { ok: true; path: string; parent: string; drives: null; folders: FolderEntry[]; truncated: boolean; dataCenter: DataCenterHint | null }
  | { ok: false; path: string; message: string }
export type DataCenterHint = { storageId: string; schemaVersion: number; createdAt: string }

export const MAX_FOLDERS = 500
const isWin = process.platform === 'win32'
/** Folders Windows keeps for itself; never a sensible place for a data center. */
const SYSTEM = /^(\$recycle\.bin|system volume information|\$windows\.~(bt|ws)|recovery|config\.msi|msocache|perflogs|documents and settings)$/i

type DriveReader = () => Promise<Drive[]>
/** Every drive letter with its type; one PowerShell call. Network, optical and not-ready drives are listed but not usable. */
export const readDrives: DriveReader = () => new Promise(resolve => {
  if (!isWin) { resolve([{ root: '/', label: '', type: 'Fixed', usable: true, freeBytes: null }]); return }
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = "[Console]::OutputEncoding=[Text.Encoding]::UTF8;@([System.IO.DriveInfo]::GetDrives()|ForEach-Object{$r=$_.IsReady;[pscustomobject]@{n=$_.Name;t=$_.DriveType.ToString();r=$r;l=$(if($r){$_.VolumeLabel}else{''});f=$(if($r){$_.AvailableFreeSpace}else{$null})}})|ConvertTo-Json -Compress"
  execFile(ps, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 15000, encoding: 'utf8' }, (error, out) => {
    let rows: any[] = []
    if (!error) try { const v = JSON.parse(String(out || '').trim() || '[]'); rows = Array.isArray(v) ? v : [v] } catch {}
    if (!rows.length) { resolve(fallbackDrives()); return }
    resolve(rows.filter(d => /^[A-Za-z]:\\$/.test(String(d?.n))).map(d => {
      const type = String(d.t || ''), ready = d.r === true
      return { root: String(d.n).toUpperCase(), label: String(d.l || ''), type, usable: ready && (type === 'Fixed' || type === 'Removable'), freeBytes: Number.isFinite(d.f) ? Number(d.f) : null }
    }))
  })
})
/** Without PowerShell: drive letters that answer a stat (type unknown). */
function fallbackDrives(): Drive[] {
  const out: Drive[] = []
  for (let c = 67; c <= 90; c++) { const root = String.fromCharCode(c) + ':\\'; try { fs.statSync(root); out.push({ root, label: '', type: '', usable: true, freeBytes: null }) } catch {} }
  return out
}

/** A folder holding a readable data center of this plugin (manifest checked), or null. */
export function dataCenterAt(dir: string): DataCenterHint | null {
  try { if (!fs.statSync(path.join(dir, MANIFEST_FILE)).isFile()) return null } catch { return null }
  const m = readManifest(dir)
  return m.state === 'ok' ? { storageId: m.manifest.storageId, schemaVersion: m.manifest.schemaVersion, createdAt: m.manifest.createdAt } : null
}

/** Drives (no path) or the subfolders of one folder, sorted by name. Links and junctions are listed by their own name only. */
export async function listFolders(input: unknown, drives: DriveReader = readDrives): Promise<FolderList> {
  const raw = String(input ?? '').trim()
  if (!raw) return { ok: true, path: '', parent: null, drives: await drives(), folders: [] }
  if (isWin && (!/^[a-zA-Z]:[\\/]?/.test(raw) || /^[\\/]{2}/.test(raw))) return { ok: false, path: raw, message: '只能瀏覽這台電腦的本機磁碟。' }
  if (raw.length > 240 || /[\u0000-\u001f\u007f]/.test(raw)) return { ok: false, path: raw, message: '路徑格式不正確。' }
  let dir = path.resolve(isWin && /^[a-zA-Z]:$/.test(raw) ? raw + '\\' : raw)
  if (isWin) dir = dir.replace(/^[a-z]:/, d => d.toUpperCase())
  let entries: fs.Dirent[]
  try {
    if (!fs.statSync(dir).isDirectory()) return { ok: false, path: dir, message: '這不是資料夾。' }
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (e: any) { return { ok: false, path: dir, message: e?.code === 'ENOENT' ? '資料夾不存在。' : e?.code === 'EPERM' || e?.code === 'EACCES' ? '沒有權限讀取這個資料夾。' : '無法讀取這個資料夾（' + String(e?.code || '讀取失敗') + '）。' } }
  const up = path.dirname(dir), parent = up === dir ? '' : up
  const dirs = entries.filter(e => (e.isDirectory() || e.isSymbolicLink()) && !SYSTEM.test(e.name) && !e.name.startsWith('.'))
  const sorted = dirs.map(e => e.name).sort((a, b) => a.localeCompare(b, 'zh-Hant', { sensitivity: 'base', numeric: true }))
  const folders = sorted.slice(0, MAX_FOLDERS).map(name => { const p = path.join(dir, name); return { name, path: p, dataCenter: !!dataCenterAt(p) } })
  return { ok: true, path: dir, parent, drives: null, folders, truncated: sorted.length > MAX_FOLDERS, dataCenter: dataCenterAt(dir) }
}

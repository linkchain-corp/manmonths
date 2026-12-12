import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * v0.7.1 Soul reference templates: Markdown the person reads, copies and pastes into the SOUL.md of a Bot they created
 * in Orca themselves. The plugin never creates a Bot, installs a Skill or writes a SOUL.md.
 *
 * A template only says who the reviewer is, what it reviews and how it behaves. How a request reaches the Bot and how
 * the Bot answers the plugin are carried by every request itself, so no template mentions them.
 */
export type SoulTemplateInfo = { id: string; name: string; recommended: boolean; summary: string; focus: string[]; file: string }
export type SoulTemplate = SoulTemplateInfo & { markdown: string }

export const SOUL_TEMPLATES: readonly SoulTemplateInfo[] = Object.freeze([
  { id: 'comprehensive', name: '綜合 PR 審核', recommended: true, file: 'comprehensive.md',
    summary: '一個 Bot 涵蓋所有主要審核領域，適合大多數團隊作為唯一的審核 Bot。',
    focus: ['程式正確性', '商業邏輯', '資安', '效能', '架構', '測試'] },
  { id: 'security', name: '資安審核', recommended: false, file: 'security.md',
    summary: '深入檢查可被利用的弱點與敏感資料風險，適合處理登入、權限、金流或個資的專案。',
    focus: ['驗證授權', 'OWASP', '輸入驗證', '敏感資料', '供應鏈'] },
  { id: 'logic', name: '程式邏輯審核', recommended: false, file: 'logic.md',
    summary: '確認程式行為與需求一致，在各種輸入下都得到正確結果。',
    focus: ['商業規則', '邊界值', '資料一致性', '例外', '回歸'] },
  { id: 'performance', name: '效能審核', recommended: false, file: 'performance.md',
    summary: '找出資料量或使用人數增加後會變慢、吃光資源或互相卡住的程式。',
    focus: ['SQL', 'N+1', '重複運算', 'CPU', '記憶體', 'I/O', '併發'] },
  { id: 'architecture', name: '架構與維護性審核', recommended: false, file: 'architecture.md',
    summary: '確認變更放在對的位置、容易理解與修改，並維持既有呼叫端的相容性。',
    focus: ['模組職責', '耦合度', '技術債', '可讀性', '相容性'] },
  { id: 'testing', name: '測試品質審核', recommended: false, file: 'quality.md',
    summary: '確認變更的行為有足夠且有效的測試，之後修改時能及早發現回歸。',
    focus: ['單元測試', '整合測試', '覆蓋率', '異常', '回歸'] },
].map(t => Object.freeze({ ...t, focus: Object.freeze(t.focus) as unknown as string[] })))

export function soulTemplatesDir(): string { return fileURLToPath(new URL('../soul-templates/', import.meta.url)) }

let cache: SoulTemplate[] | null = null
/** Every template with its Markdown (LF line breaks). Read once; the files ship with the plugin and never change. */
export function loadSoulTemplates(dir: string = soulTemplatesDir()): SoulTemplate[] {
  if (cache && dir === soulTemplatesDir()) return cache
  const list = SOUL_TEMPLATES.map(t => ({ ...t, focus: [...t.focus], markdown: fs.readFileSync(path.join(dir, t.file), 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n') }))
  if (dir === soulTemplatesDir()) cache = list
  return list
}
export function soulTemplate(id: string): SoulTemplate | null { return loadSoulTemplates().find(t => t.id === id) ?? null }

import { execFile } from 'node:child_process'
import { isReviewText } from './core'
import { soulTemplate } from './soul'
import { SOUL_SNIPPET } from './skill-manager'
type Run=(file:string,args:string[],input:Buffer|null)=>Promise<string>
const run:Run=(file,args,input)=>new Promise((resolve,reject)=>{
  const child=execFile(file,args,{windowsHide:true,timeout:8000,maxBuffer:2*1024*1024,encoding:'buffer'},(error,stdout)=>{if(error)reject(error);else resolve(Buffer.from(stdout).toString('utf8'))})
  if(input)child.stdin?.end(input);else child.stdin?.end()
})
/** Writes the review text with Windows clip.exe, then reads it back to confirm. Only the confirmed comparison result leaves the worker; clipboard content is never returned or logged. */
export async function writeClipboard(text:string,exec:Run=run):Promise<{copied:boolean;reason:string}>{
  // Only the plugin's own texts: a PR review line. Soul templates go through writeSoulTemplate (by id).
  if(!(isReviewText(text)&&text.length<=2000))return {copied:false,reason:'只允許複製本外掛產生的 PR 審核訊息'}
  return put(text,exec)
}
/** v0.7.1: a Soul reference template, chosen by id; the text comes from the plugin's own files, never from the panel. */
export async function writeSoulTemplate(id:string,exec:Run=run):Promise<{copied:boolean;reason:string}>{
  let t=null
  try{t=soulTemplate(id)}catch{return {copied:false,reason:'無法讀取範本檔案'}}
  if(!t)return {copied:false,reason:'找不到這個範本'}
  return put(t.markdown,exec)
}
/** v0.7.3: the short SOUL.md addition for the shared review Skill (fixed text of the plugin, never from the panel). */
export function writeSkillSnippet(exec:Run=run):Promise<{copied:boolean;reason:string}>{return put(SOUL_SNIPPET,exec)}
/** v0.5.4: the settings export, which the worker builds itself from its own storage (never text from the panel). */
export function writeSettingsExport(text:string,exec:Run=run):Promise<{copied:boolean;reason:string}>{return put(text,exec)}
async function put(text:string,exec:Run):Promise<{copied:boolean;reason:string}>{
  if(process.platform!=='win32')return {copied:false,reason:'此平台未提供 Worker 剪貼簿寫入'}
  try{
    await exec('C:/Windows/System32/clip.exe',[],Buffer.from(text,'utf16le'))
    const back=await exec('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',['-NoProfile','-NonInteractive','-Command','[Console]::OutputEncoding=[Text.Encoding]::UTF8;[Console]::Out.Write((Get-Clipboard -Raw))'],null)
    // Windows stores line breaks as CRLF; the text is the same either way.
    const lf=(v:string)=>v.replace(/\r\n/g,'\n')
    return lf(back)===lf(text)?{copied:true,reason:''}:{copied:false,reason:'剪貼簿回讀內容不一致'}
  }catch{return {copied:false,reason:'系統剪貼簿寫入失敗'}}
}

/** @param {(version:number)=>void} run @param {{set:(fn:()=>void,ms:number)=>any,clear:(id:any)=>void}} timers */
export function createQueryClock(run, timers={set:(fn,ms)=>setTimeout(fn,ms),clear:id=>clearTimeout(id)}, delay=350) {
  let version=0, timer=null, composing=false
  const invalidate=()=>{version++;if(timer!==null)timers.clear(timer);timer=null;return version}
  return {
    schedule(immediate=false){const id=invalidate();if(composing)return id;timer=timers.set(()=>{timer=null;run(id)},immediate?0:delay);return id},
    compositionStart(){composing=true;invalidate()},
    compositionEnd(){composing=false;return this.schedule()},
    current(id){return id===version},
    get composing(){return composing},
    get version(){return version}
  }
}
export function personOptions(people,text){const words=String(text).toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);return people.filter(p=>words.every(w=>(p.name+' '+p.account).toLocaleLowerCase().includes(w)))}
export function manualCopy(field,text){field.value=text;field.focus();field.select();return '尚未複製，請按 Ctrl+C，再自行貼到 Bot 聊天。'}

/** Keep an anchored popup inside the viewport, preferring the side with room for its content. */
export function popupPosition(anchor,popup,viewport){
  const pad=8,gap=4,width=Math.min(popup.width,Math.max(0,viewport.width-2*pad))
  const below=Math.max(0,viewport.height-anchor.bottom-pad-gap),above=Math.max(0,anchor.top-pad-gap)
  const down=below>=popup.height||below>=above,maxHeight=down?below:above,height=Math.min(popup.height,maxHeight)
  return {width,maxHeight,left:Math.max(pad,Math.min(anchor.right-width,viewport.width-pad-width)),top:Math.max(pad,Math.min(down?anchor.bottom+gap:anchor.top-gap-height,viewport.height-pad-height))}
}

/** v3 (0.5.1): projects, repositories and statuses are sets. v2 single `project`/`status` and `repoByProject` still load. */
export const PREFS_VERSION=3
export const PR_STATUSES=Object.freeze(['active','completed','abandoned'])
export const DEFAULT_PREFS=Object.freeze({version:PREFS_VERSION,range:'all',cacheMode:'balanced',viewMode:'compact',detailLayout:'split',groupMode:'tree',groupSort:'custom',sort:'created-desc',pageSize:25,statuses:['active'],projects:[],repos:[],status:'active',project:'',repoByProject:{},favorites:[],collapsed:[]})
const GUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** Collapsed group keys: `p:<project id>` or `r:<project id>/<repository id>`. */
export const GROUP_KEY=/^(p:[0-9a-f-]{36}|r:[0-9a-f-]{36}\/[0-9a-f-]{36})$/i
export const MAX_COLLAPSED=400
/** Largest set of chosen projects, repositories or creators (the worker refuses more). */
export const MAX_CHOICES=300
/** v0.3.0 stored `repo` (flat repository groups); v0.3.1 shows the project → repository tree instead. */
export const groupModeOf=v=>v==='project'||v==='none'?v:'tree'
/** v0.5.2: PR number sorts are no longer offered; a stored one becomes creation time in the same direction. */
export const SORTS=['created-desc','created-asc','updated-desc','title-asc']
export const LEGACY_SORTS=Object.freeze({'id-desc':'created-desc','id-asc':'created-asc'})
export const sortOf=v=>SORTS.includes(v)?v:LEGACY_SORTS[v]||'created-desc'
/** v0.8.2 group order (projects and repositories), apart from the PR sort. `custom`: the saved drag order (default). */
export const GROUP_SORTS=Object.freeze(['custom','activity-desc','activity-asc','name-asc','name-desc'])
export const groupSortOf=v=>GROUP_SORTS.includes(v)?v:'custom'
/** A status set in its fixed order; every status (or `all`) is the same as none: no status filter. */
export function normalizeStatuses(list,legacy){
  if(Array.isArray(list)){if(list.includes('all'))return [];const set=new Set(list.filter(v=>PR_STATUSES.includes(v)));const out=PR_STATUSES.filter(v=>set.has(v));return out.length===PR_STATUSES.length?[]:out}
  if(legacy==='all')return []
  return [PR_STATUSES.includes(legacy)?legacy:'active']
}
/** Unique, lower-case GUIDs, sorted (order of choice never matters). */
export const idSet=list=>[...new Set((Array.isArray(list)?list:[]).map(x=>String(x).toLowerCase()).filter(x=>GUID.test(x)))].sort().slice(0,MAX_CHOICES)
/** Chosen repositories as `projectId/repositoryId`, both GUIDs. */
export const repoSet=list=>[...new Set((Array.isArray(list)?list:[]).map(x=>String(x).toLowerCase()).filter(x=>{const [p,r,...rest]=x.split('/');return !rest.length&&GUID.test(p||'')&&GUID.test(r||'')}))].sort().slice(0,MAX_CHOICES)
/**
 * v0.8.4 background auto sync and Windows notifications (the worker reads the same field with autoSyncOf in auto-sync.ts):
 * on by default, every 5 minutes (presets 1, 3, 5, 10 minutes or a custom time of at least 30 seconds), notify all new PRs.
 */
export const AUTO_SYNC_PRESETS=Object.freeze([60,180,300,600])
export const AUTO_SYNC_MIN=30,AUTO_SYNC_MAX=24*3600
export function autoSyncPrefsOf(raw){
  const p=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw:{},sec=Number(p.intervalSec)
  return {enabled:typeof p.enabled==='boolean'?p.enabled:true,intervalSec:Number.isInteger(sec)&&sec>=AUTO_SYNC_MIN&&sec<=AUTO_SYNC_MAX?sec:300,notify:typeof p.notify==='boolean'?p.notify:true,notifyScope:p.notifyScope==='review'?'review':'all'}
}
/**
 * v0.9.1 the new-release check (the worker reads the same field with updatePrefsOf in update-check.ts): check on, every
 * hour (30 minutes, 1, 3, 6 or 24 hours), an Orca notification on. What was found and notified stays on this computer.
 */
export const UPDATE_CHECK_INTERVALS=Object.freeze([30,60,180,360,1440])
export function updateCheckPrefsOf(raw){
  const p=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw:{},n=Number(p.intervalMin)
  return {enabled:typeof p.enabled==='boolean'?p.enabled:true,notify:typeof p.notify==='boolean'?p.notify:true,intervalMin:UPDATE_CHECK_INTERVALS.includes(n)?n:60}
}
/** 「5 分鐘」「1 分 30 秒」「45 秒」. */
export function intervalLabel(sec){const m=Math.floor(sec/60),s=sec%60;return !m?s+' 秒':!s?m+' 分鐘':m+' 分 '+s+' 秒'}
/** A custom interval typed as minutes and seconds: whole numbers, at least 30 seconds, at most 24 hours. */
export function customInterval(min,sec){
  const ms=String(min??'').trim(),ss=String(sec??'').trim()
  if(!/^\d{0,4}$/.test(ms)||!/^\d{0,4}$/.test(ss))return {ok:false,error:'分與秒請填入 0 以上的整數。'}
  const m=Number(ms||0),s=Number(ss||0)
  if(s>59)return {ok:false,error:'秒數請填 0～59。'}
  const total=m*60+s
  if(total<AUTO_SYNC_MIN)return {ok:false,error:'刷新間隔最短 30 秒。'}
  if(total>AUTO_SYNC_MAX)return {ok:false,error:'刷新間隔最長 24 小時。'}
  return {ok:true,sec:total}
}
/** Personal preferences from storage: unknown or invalid fields fall back to defaults (v0.2.0 stored none, v0.3.0 is version 1). */
export function normalizePrefs(raw){
  const p=raw&&typeof raw==='object'&&!Array.isArray(raw)?raw:{}
  const pick=(v,list,d)=>list.includes(v)?v:d
  const repoByProject={}
  if(p.repoByProject&&typeof p.repoByProject==='object')for(const [k,v]of Object.entries(p.repoByProject).slice(0,200))if(GUID.test(k)&&GUID.test(String(v)))repoByProject[k.toLowerCase()]=String(v).toLowerCase()
  // v2 (one project, its remembered repository, one status) becomes one-item sets.
  const legacyProject=GUID.test(String(p.project||''))?String(p.project).toLowerCase():''
  const projects=Array.isArray(p.projects)?idSet(p.projects):legacyProject?[legacyProject]:[]
  const repos=Array.isArray(p.repos)?repoSet(p.repos):legacyProject&&repoByProject[legacyProject]?[legacyProject+'/'+repoByProject[legacyProject]]:[]
  const statuses=normalizeStatuses(p.statuses,p.status)
  return mirrorLegacy({
    version:PREFS_VERSION,
    range:pick(p.range,['all','orca','workspace'],'all'),
    cacheMode:pick(p.cacheMode,['low','balanced','performance'],'balanced'),
    viewMode:pick(p.viewMode,['compact','detail','table'],'compact'),
    detailLayout:pick(p.detailLayout,['split','full'],'split'),
    groupMode:groupModeOf(p.groupMode),
    groupSort:groupSortOf(p.groupSort),
    sort:sortOf(p.sort),
    pageSize:pick(Number(p.pageSize),[25,50,100],25),
    statuses,projects,repos,status:'active',project:'',
    repoByProject,
    favorites:Array.isArray(p.favorites)?[...new Set(p.favorites.map(String).filter(x=>GUID.test(x)).map(x=>x.toLowerCase()))].slice(0,50):[],
    autoSync:autoSyncPrefsOf(p.autoSync),
    updateCheck:updateCheckPrefsOf(p.updateCheck),
    collapsed:Array.isArray(p.collapsed)?[...new Set(p.collapsed.map(String).filter(x=>GROUP_KEY.test(x)).map(x=>x.toLowerCase()))].slice(-MAX_COLLAPSED):[],
    approval:approvalPrefsOf(p.approval),
  })
}
/** v0.10.0 PR 快捷核准: shown after a passing AI review (default on). The confirmation before approving is always on. */
export function approvalPrefsOf(raw){return {enabled:!(raw&&typeof raw==='object'&&raw.enabled===false)}}
/** Keeps the v2 single fields in step (a downgrade to 0.5.0 still reads a sensible project and status). */
export function mirrorLegacy(prefs){
  // Several statuses read as "all" in 0.5.0 (a superset, never fewer PRs).
  prefs.status=prefs.statuses.length===1?prefs.statuses[0]:'all'
  prefs.project=prefs.projects.length===1?prefs.projects[0]:''
  if(prefs.project){const r=prefs.repos.filter(x=>x.startsWith(prefs.project+'/'));if(r.length===1)prefs.repoByProject[prefs.project]=r[0].split('/')[1]}
  return prefs
}
/**
 * Collapsed text of a multi-choice field: nothing chosen → `empty`; one → its name; more → first name and "+N".
 * `title` lists every chosen item for the hover text.
 */
export function choiceSummary(labels,empty){
  const list=labels.filter(Boolean)
  if(!list.length)return {text:empty,title:empty}
  return {text:list.length===1?list[0]:list[0]+' +'+(list.length-1),title:list.length===1?list[0]:'已選 '+list.length+' 項：\n'+list.join('\n')}
}
/** Same chosen set? (order never matters) */
export const sameSet=(a,b)=>a.length===b.length&&a.every(x=>b.includes(x))
export function sortOptions(value){const [sort,dir]=String(value).split('-');return {sort,desc:dir!=='asc'}}

/**
 * Keyed DOM update: reuses the element of each key, moves only what changed place, removes the rest.
 * `update(el,item)` runs only when `signature(item)` differs from the last one drawn into that element,
 * so an unchanged row is never touched (focus, selection and scroll stay where they are).
 */
export function reconcile(container,items,keyOf,create,update,signature=()=>null){
  const existing=new Map()
  for(const el of [...container.children])if(el.dataset&&el.dataset.key!==undefined)existing.set(el.dataset.key,el);else el.remove()
  let prev=null,created=0,updated=0
  for(const item of items){
    const key=keyOf(item);let el=existing.get(key)
    const sig=signature(item)
    if(el){existing.delete(key);if(sig===null||el.__sig!==sig){update(el,item);updated++}}
    else{el=create(item);el.dataset.key=key;update(el,item);created++}
    el.__sig=sig
    const next=prev?prev.nextSibling:container.firstChild
    if(el!==next)container.insertBefore(el,next)
    prev=el
  }
  for(const el of existing.values())el.remove()
  return {created,updated,removed:existing.size}
}

export function relTime(value,now=Date.now()){
  const t=Date.parse(value);if(!Number.isFinite(t))return ''
  const m=Math.round((now-t)/60000)
  if(m<1)return '剛剛';if(m<60)return m+' 分鐘前'
  const h=Math.round(m/60);if(h<24)return h+' 小時前'
  const d=Math.round(h/24);if(d<31)return d+' 天前'
  return new Date(t).toLocaleDateString('zh-TW')
}
/** TFS field a last-activity time came from (never a guessed action such as a new comment, a push or a vote). */
export const ACTIVITY_SOURCE_LABEL=Object.freeze({'pr-created':'PR 建立（creationDate）','pr-closed':'PR 關閉（closedDate）','iteration-created':'Iteration 建立（createdDate）','iteration-updated':'Iteration 更新（updatedDate）','thread-published':'討論串建立（publishedDate）','thread-updated':'討論串更新（lastUpdatedDate）','comment-published':'留言發布（publishedDate）','comment-updated':'留言更新（lastUpdatedDate）'})
/** Hover text of a last-activity time: full time and its TFS source (the thread type only as TFS wrote it). */
export function activityTitle(row){
  if(!row||!row.updated)return ''
  const src=ACTIVITY_SOURCE_LABEL[row.updatedSource]
  return '最後活動：'+fullTime(row.updated)+(src?'\n來源：'+src:'')+(row.updatedKind?'\nTFS 討論串類型：'+row.updatedKind:'')
}
/**
 * Status line of the last-activity sort, kept apart from the list sync. `run`: null (no run yet: waiting for the list),
 * or {phase:'loading'|'done'|'failed', done, total, failed}; `missing`: matching PRs still without a fresh reading,
 * `matched`: all matching PRs. Progress is only ever the real number of PRs processed.
 */
export function activityStatus(run,missing,matched){
  const n=v=>Number(v||0).toLocaleString()
  if(!run)return {text:missing?'清單同步完成後更新最後活動時間；目前為估算排序。':'',estimated:missing>0,retry:false,state:'waiting'}
  if(run.phase==='loading')return {text:'正在更新最後活動時間 '+n(run.done)+' / '+n(run.total)+(missing?' · 估算排序：尚有 '+n(missing)+' 筆 PR 未取得最後活動時間':''),estimated:missing>0,retry:false,state:'loading'}
  if(run.phase==='failed')return {text:'最後活動時間查詢失敗'+(run.error?'（'+run.error+'）':'')+'；保留已取得的時間，'+(missing?'其餘 '+n(missing)+' 筆暫以建立／關閉時間估算排序。':'排序可能不是最新。'),estimated:missing>0,retry:true,state:'failed'}
  if(run.failed)return {text:'最後活動時間資料不完整：'+n(run.failed)+' 筆讀取失敗'+(missing?'，共 '+n(missing)+' 筆暫以建立／關閉時間估算排序（不保證精確）。':'。'),estimated:missing>0,retry:true,state:'partial'}
  if(missing)return {text:'估算排序：符合的 '+n(matched)+' 筆中尚有 '+n(missing)+' 筆未取得最後活動時間（每次最多查詢 200 筆），暫以建立／關閉時間排序，順序不保證精確。',estimated:true,retry:true,state:'estimated'}
  return {text:'',estimated:false,retry:false,state:'complete'}
}
export const fullTime=value=>value&&Number.isFinite(Date.parse(value))?new Date(value).toLocaleString('zh-TW',{hour12:false}):'—'
/** TFS state of a PR, kept apart from anything the Bot did. */
export function prState(row){
  if(row.status==='active'&&row.draft)return {key:'draft',label:'草稿'}
  return {key:row.status,label:{active:'作用中',completed:'已完成',abandoned:'已放棄'}[row.status]||row.status}
}
/**
 * Phase of the entry's own request. A real completed/failed is final. The relay's system timeout reads 'timeout'
 * and a later real needs_confirmation/completed/failed of the same request replaces it; answers of another
 * (older) request of the same PR never count.
 */
export function reviewPhase(entry){
  let phase=''
  for(const reply of entry?.replies||[]){
    if(!reply||reply.requestId!==entry.requestId||!['accepted','reviewing','needs_confirmation','completed','failed'].includes(reply.phase))continue
    if(phase==='completed'||phase==='failed')break
    if(reply.system==='timeout'){phase='timeout';continue}
    if(phase==='timeout'&&(reply.phase==='accepted'||reply.phase==='reviewing'))continue
    phase=reply.phase
  }
  return phase
}
const DAY=24*3600000
/** No final answer a day after sending: the relay no longer listens, so it shows as a reporting timeout. */
const overdue=(entry,now)=>entry.state==='accepted'&&(entry.chatMode==='home'||entry.chatMode==='review')&&!['completed','failed'].includes(reviewPhase(entry))&&now-Date.parse(entry.at)>=DAY
/**
 * v0.7.2 CLI tasks (comm 2): what the worker's task engine is doing, in the eight states the list and the detail show.
 * Kept apart from the AI's own claims: only the worker's validated, saved result reads 審核完成.
 */
export const TASK_LABELS={queued:['sending','排隊中'],dispatching:['sending','派送中'],reviewing:['sending','審核中'],waiting:['warn','等待結果'],recovering:['sending','恢復追蹤中'],attention:['warn','需要確認'],unsaved:['warn','存檔失敗'],completed:['ok','審核完成'],failed:['bad','執行失敗']}
const TASK_GROUP={queued:'queued',launching:'dispatching',launched:'dispatching',sending:'dispatching',delegating:'dispatching',sent:'reviewing',delegated:'reviewing',reviewing:'reviewing',awaiting_result:'waiting',validating:'waiting',saving:'waiting',needs_confirmation:'attention',needs_attention:'attention',completed:'completed',failed:'failed'}
export const isCliTask=entry=>!!entry&&entry.comm===2
const CLI_SUMMARY={queued:{key:'delivered',label:'排隊中',icon:'send',note:'等待派送；Worker 會在派送前再次確認 Bot 與設定。'},dispatching:{key:'delivered',label:'派送中',icon:'send',note:'正在建立審核 Chat 並送出審核內容。'},
  reviewing:{key:'reviewing',label:'審核中',icon:'clock',note:'Bot 正在審核，尚未取得結果。'},recovering:{key:'reviewing',label:'恢復追蹤中',icon:'clock',note:'Worker 重新啟動後正在接續追蹤同一個審核 Chat。'},
  waiting:{key:'reviewing',label:'等待結果',icon:'clock',note:'AI 回合已結束，正在等候並驗證結構化結果；回合結束不代表審核完成。'},
  unsaved:{key:'incomplete',label:'存檔失敗',icon:'warn',note:'審核進度或結果尚未保存；外掛會自動重試，不會重送審核。'},
  attention:{key:'incomplete',label:'需要確認',icon:'warn',note:'需要你確認後才能繼續；不會自動重送。'},failed:{key:'incomplete',label:'執行失敗',icon:'warn',note:'這次審核任務沒有完成。'}}
export function taskLabel(entry){
  if(!isCliTask(entry))return null
  const group=TASK_GROUP[entry.task]||'attention'
  const open=group!=='completed'&&group!=='failed'
  // v0.10.1 saveError: the worker could not write this task (e.g. the plugin storage is full); it keeps retrying.
  const key=open&&entry.saveError?'unsaved':open&&entry.recovering?'recovering':group
  const [tone,label]=TASK_LABELS[key]
  return {key,tone,label,task:entry.task}
}
/** 接續追蹤 (same chat and request) is offered only for a task confirmed sent; 取消 only before anything reached Orca. */
export function taskActions(entry){
  if(!isCliTask(entry)||entry.task==='completed'||entry.task==='failed')return {resume:false,cancel:false,confirmSend:false,resolveConflict:false}
  const stuck=entry.task==='needs_attention'&&!entry.watch||entry.task==='awaiting_result'||entry.task==='needs_confirmation'
  // send_unknown: only a person who looked at the Bot chat decides (sent → track by reading; not sent → end the task).
  const unsure=entry.task==='needs_attention'&&entry.taskCode==='send_unknown'
  // v0.9.0 a status conflict (this request, or the review a continuation would follow): the person keeps the first result.
  const conflict=entry.task==='needs_attention'&&(entry.taskCode==='status_conflict'||entry.taskCode==='previous_conflict')
  return {resume:stuck&&entry.sendState==='sent'&&!!entry.chatId&&!conflict,cancel:entry.task==='queued'||entry.task==='needs_attention'&&!entry.launchState&&!entry.sendState&&!(entry.attempts&&entry.attempts.send),confirmSend:unsure,resolveConflict:conflict}
}
/**
 * v0.9.0 the review chat of a task: continued (which continuation of how many) or new (and why). '' when the task was
 * queued by an earlier version (nothing recorded).
 */
export const NEW_CHAT_REASONS={first:'第一次審核',user_new:'你選擇建立新 Chat',limit_reached:'達到接續次數上限',agent_changed:'Agent／Model／Effort 已變更',mode_changed:'派送方式已變更（v0.9.0）',chat_agent:'原 Chat 的 Agent 與 Bot 不同',compat_unknown:'無法確認 Model／Effort 相容',scope_changed:'審核類型已變更',skill_changed:'共用 Skill 已變更',soul_changed:'SOUL.md 已修改',chat_missing:'原 Chat 已不存在',chat_foreign:'原 Chat 無法確認屬於此 Bot',chat_fenced:'原 Chat 的對話已被替換',no_store:'沒有可用的 SQLite 歷程',store_error:'無法讀取 Chat 對應',identity_incomplete:'PR 識別不完整',cli_no_all:'Orca CLI 不支援 --all'}
/**
 * v0.9.0 how a review actually reached its chat: the dispatch mode plus new or continued chat (task entry, or a history
 * view with dispatchMode / dispatchRoute). Only the mode for an entry of an earlier version (no chat decision kept).
 */
export const ROUTE_TEXT={direct_new:'直接派送 · 新建審核 Chat',direct_reuse:'直接派送 · 接續原審核 Chat',home_new:'Home Chat 主控 · 新建審核 Chat',home_reuse:'Home Chat 主控 · 接續原審核 Chat（指定 Chat ID）'}
export function routeText(v){
  if(!v)return ''
  const mode=v.mode||v.dispatchMode,route=v.dispatchRoute||(v.chatReuse==='new'||v.chatReuse==='reused'?(mode==='home'?'home_':'direct_')+(v.chatReuse==='reused'?'reuse':'new'):'')
  return ROUTE_TEXT[route]||(mode==='home'?'Home Chat 主控':mode?'直接派送':'')
}
export function chatInfo(entry){
  if(!entry||!entry.chatReuse)return ''
  if(entry.chatReuse==='reused')return (entry.mode==='home'?'經 Home Chat 接續原審核 Chat':'接續原審核 Chat')+'（第 '+(entry.reuseCount||1)+' 次接續'+(entry.reuseLimitAt>0?'，上限 '+entry.reuseLimitAt+' 次':'，不限次數')+'）'+(entry.previousRequestId?'；前次請求 '+entry.previousRequestId:'')
  if(!entry.newChatReason||entry.newChatReason==='first')return '建立新的審核 Chat（這個 PR 由此 Bot 第一次審核）'
  return '建立新的審核 Chat：'+(entry.newChatNote||NEW_CHAT_REASONS[entry.newChatReason]||entry.newChatReason)
}
export function shouldPollBot(entry,now=Date.now()){
  // CLI tasks: the worker tracks them; the panel only reads the state while the task is not finished.
  if(isCliTask(entry))return entry.task!=='completed'&&entry.task!=='failed'&&!(entry.task==='needs_attention'&&!entry.watch)&&now-Date.parse(entry.at)<2*DAY
  if(entry.state==='queued'||entry.state==='sending')return true
  if(entry.state!=='accepted')return false
  if(entry.chatMode!=='home'&&entry.chatMode!=='review')return !(entry.replies||[]).length&&now-Date.parse(entry.at)<3*3600000
  // A system timeout keeps polling the local status: a late real answer may still replace it within the day.
  return !['completed','failed'].includes(reviewPhase(entry))&&now-Date.parse(entry.at)<DAY
}
export function botState(entry,row,now=Date.now()){
  if(!entry)return null
  const newCommit=!!(entry.sha&&row&&row.sourceCommit&&entry.sha!==row.sourceCommit)
  const task=taskLabel(entry)
  if(task)return {tone:task.tone==='sending'?'sending':task.tone,label:'Bot '+task.label,replies:(entry.replies||[]).filter(r=>!r.system).length,newCommit,task}
  const map={queued:['sending','Bot 送出中'],sending:['sending','Bot 送出中'],accepted:['ok','已送達 Bot'],unknown:['warn','Bot 結果不明'],failed:['bad','Bot 未送出'],rejected:['bad','Bot 未送出'],expired:['bad','Bot 未送出']}
  const phases={accepted:['ok','Home 已接單'],reviewing:['sending',entry.chatMode==='review'?'Bot 審核中':'子代理審核中'],needs_confirmation:['warn','等待重審確認'],completed:['ok','Bot 審核完成'],failed:['bad','Bot 無法完成審核'],timeout:['warn','Bot 回報逾時']}
  const phase=overdue(entry,now)?'timeout':reviewPhase(entry)
  const [tone,label]=(entry.state==='accepted'&&phases[phase])||map[entry.state]||['warn','Bot 狀態不明']
  // The reply count is what the Bot answered; the relay's own timeout note is not a reply.
  return {tone,label,replies:(entry.replies||[]).filter(r=>!r.system).length,newCommit}
}
/** Count shown for a stat: never a partial number presented as complete. */
export function statText(stats,field){
  if(!stats||typeof stats[field]!=='number')return {text:'—',title:'統計尚未完成',exact:false}
  const n=stats[field]
  if(field==='mine'&&!stats.mineComplete)return {text:'—',title:'目前帳號身分無法解析',exact:false}
  if(field==='review'&&!stats.mineComplete)return {text:'—',title:'目前帳號身分無法解析',exact:false}
  if(field==='review'&&!stats.reviewComplete)return {text:'≥'+n,title:'群組成員資格未讀取：只含直接指派給你的 PR',exact:false}
  if(stats.state==='partial')return {text:'≥'+n,title:'部分專案查詢失敗：至少 '+n+' 筆',exact:false}
  if(stats.state==='error')return {text:String(n),title:'同步失敗，顯示目前符合條件的快取筆數',exact:false}
  if(stats.state==='loading')return {text:String(n),title:'同步中，顯示目前符合條件的快取筆數',exact:false}
  return {text:String(n),title:'完整統計',exact:true}
}
/* v0.4.6 repository colours (classification only; never a status). Eight colours dealt in this order, round robin
   per project: [name, dark background, dark text]. Hover, the PR group and the light theme derive from these. */
export const REPO_PALETTE=[
  ['灰綠','#233b34','#a1d5be'],['灰紫','#343047','#c9b9e5'],['暗金','#3d3929','#d9c88e'],['青藍','#233a40','#a1ced9'],
  ['灰玫瑰','#3d2e38','#dab1c9'],['橄欖綠','#333b2b','#bacd9d'],['靛藍','#2c3248','#b0bce6'],['暖棕','#3d3330','#e2bda5']]
const rgbOf=h=>[1,3,5].map(i=>parseInt(h.slice(i,i+2),16))
const hexOf=c=>'#'+c.map(v=>Math.round(Math.max(0,Math.min(255,v))).toString(16).padStart(2,'0')).join('')
/** t of colour a, the rest b. */
const mixHex=(a,b,t)=>{const x=rgbOf(a),y=rgbOf(b);return hexOf(x.map((v,i)=>v*t+y[i]*(1-t)))}
function hslOf(hex){
  const [r,g,b]=rgbOf(hex).map(v=>v/255),max=Math.max(r,g,b),min=Math.min(r,g,b),l=(max+min)/2,d=max-min
  if(!d)return [0,0,l]
  const s=d/(1-Math.abs(2*l-1)),h=max===r?((g-b)/d+6)%6:max===g?(b-r)/d+2:(r-g)/d+4
  return [h*60,s,l]
}
function hexOfHsl(h,s,l){
  const c=(1-Math.abs(2*l-1))*s,x=c*(1-Math.abs((h/60)%2-1)),m=l-c/2,k=Math.floor(((h%360)+360)%360/60)
  const [r,g,b]=[[c,x,0],[x,c,0],[0,c,x],[0,x,c],[x,0,c],[c,0,x]][k]
  return hexOf([r,g,b].map(v=>(v+m)*255))
}
const clamp=(v,lo,hi)=>Math.min(hi,Math.max(lo,v))
/** Every shade one repository colour needs, for the dark (d) and light (l) themes. The PR group is the header colour faded almost to neutral. */
export function repoShades(i){
  const [name,bg,fg]=REPO_PALETTE[((i%REPO_PALETTE.length)+REPO_PALETTE.length)%REPO_PALETTE.length],[h,s]=hslOf(fg)
  return {name,bgD:bg,fgD:fg,hoverD:mixHex(fg,bg,.08),bodyD:mixHex(bg,'#161616',.29),
    bgL:hexOfHsl(h,clamp(s,.25,.5),.91),fgL:hexOfHsl(h,clamp(s,.35,.6),.27),hoverL:hexOfHsl(h,clamp(s,.25,.5),.87),bodyL:hexOfHsl(h,clamp(s*.7,.2,.4),.965)}
}
const validIndex=v=>Number.isSafeInteger(v)&&v>=0&&v<REPO_PALETTE.length
/** Stored map { projectId: { repoId: colour index } }; anything malformed is dropped. */
export function normalizeRepoColors(v){
  const out={}
  if(!v||typeof v!=='object'||Array.isArray(v))return out
  for(const [p,repos] of Object.entries(v)){
    if(!repos||typeof repos!=='object'||Array.isArray(repos))continue
    const own={};for(const [r,i] of Object.entries(repos))if(validIndex(i))own[r]=i
    if(Object.keys(own).length)out[p]=own
  }
  return out
}
/** Deals colours, in the order given (the list's display order: by name within each project), to repositories that
    have none yet, continuing each project's round robin, so the first eight of a project differ and the ninth reuses the
    first; a colour once given is kept. Returns whether anything was added. */
export function dealRepoColors(map,list){
  let changed=false
  for(const r of list||[]){
    if(!r||!r.projectId||!r.id)continue
    const own=map[r.projectId]||(map[r.projectId]={})
    if(validIndex(own[r.id]))continue
    own[r.id]=Object.keys(own).length%REPO_PALETTE.length;changed=true
  }
  return changed
}
/**
 * The colours shown on one page. Each repository shows its stored colour, unless the repository header right before it
 * (no project header between) already shows that colour; then it shows the next palette colour that differs from that
 * header and from the next header's stored colour. Depends only on the header sequence, so collapsing changes nothing.
 * `headers`: [{ level, projectId, repoId }] in display order; returns Map 'projectId/repoId' → colour index.
 */
export function displayRepoColors(headers,stored){
  const shown=new Map(),n=REPO_PALETTE.length
  let prev=-1
  for(let i=0;i<headers.length;i++){
    const h=headers[i]
    if(h.level!=='repo'){prev=-1;continue}
    const base=stored(h.projectId,h.repoId),next=headers[i+1]?.level==='repo'?stored(headers[i+1].projectId,headers[i+1].repoId):-1
    let c=base
    if(c===prev){for(let k=1;k<n;k++){const t=(base+k)%n;if(t!==prev&&t!==next){c=t;break}}if(c===prev)c=(base+1)%n}
    shown.set(h.projectId+'/'+h.repoId,c);prev=c
  }
  return shown
}
/** What another panel stored wins; colours only this panel dealt are added. */
export function mergeRepoColors(stored,local){
  const map=normalizeRepoColors(stored);let changed=false
  for(const [p,repos] of Object.entries(local))for(const [r,i] of Object.entries(repos)){
    const own=map[p]||(map[p]={})
    if(validIndex(own[r])){if(own[r]!==i)changed=true}else own[r]=i
  }
  return {map,changed}
}
/* AI review summary (status semantics, kept apart from the repository colours). Decided here only; the list badge and
   its hover card read the same result. Sources, in order of trust:
   1. the durable review history (worker `reviewHistory.digests`, built by review-history.ts reviewDigest): the
      structured TFSPR-STATUS v2 result, its issues, severity counts and versionState;
   2. the panel's live dispatch record, for what the current task is doing right now (it is never hidden by an older
      completed result);
   3. only when the history has no record of the request: the legacy text parse of the Bot's reply.
   Nothing is inferred from the number of replies; an unknown count is null, never 0; the SHA the plugin sent is never
   taken for the SHA the Bot reviewed. */
export const SEVERITIES=[['critical','嚴重'],['high','高'],['medium','中'],['low','低']]
const LEVEL={'嚴重':'critical','高':'high','中':'medium','低':'low'}
const conclusions=new Map()
const cleanLine=l=>l.replace(/\*\*|__/g,'').replace(/^[\s#>*\-•]+/,'').trim()
/**
 * Legacy (pre-v2) compatibility: the conclusion the SOUL puts on the first line of a completed reply
 * (🟢 審核通過／🔴 審核未通過／⚪ 無法完成審核) and, when the reply lists them on lines of their own
 * (「🔴 嚴重：1、🟠 高：2」), the open issues per level. A level the text does not list is unknown (null), not 0, and a
 * pass says nothing about counts. A line with anything else on it is not a count. Cached by text.
 */
export function parseConclusion(body){
  const text=String(body||'');if(conclusions.has(text))return conclusions.get(text)
  const lines=text.split(/\r?\n/).map(cleanLine).filter(Boolean),first=lines[0]||''
  const verdict=/^(🟢\s*)?審核通過/.test(first)?'passed':/^(🔴\s*)?審核未通過/.test(first)?'changes':/^(⚪\s*)?無法完成審核/.test(first)?'incomplete':''
  let counts=null
  if(verdict==='changes'){
    const seg=/(?:🔴|🟠|🟡|🔵)?\s*(嚴重|高|中|低)\s*[：:]?\s*(\d{1,3})\s*(?:項|個|件)?/g,found={}
    let ok=true,any=false
    for(const line of lines.slice(1,13)){
      const rest=line.replace(/^(各等級)?(未修正的?)?問題(數量|統計)?\s*[：:]/,'')
      const hits=[...rest.matchAll(seg)]
      if(!hits.length||rest.replace(seg,'').replace(/[、，,|｜／/·・;；\s]/g,''))continue
      for(const h of hits){const k=LEVEL[h[1]];if(k in found)ok=false;found[k]=Number(h[2]);any=true}
    }
    if(any&&ok)counts={critical:found.critical??null,high:found.high??null,medium:found.medium??null,low:found.low??null}
  }
  const reason=verdict?(lines[1]||''):first
  const out={verdict,counts,reason:reason.slice(0,160)}
  if(conclusions.size>500)conclusions.clear()
  conclusions.set(text,out);return out
}
const known=c=>!!c&&SEVERITIES.every(([k])=>Number.isInteger(c[k]))
/** Sum of the four levels, only when every level is known. */
export const countTotal=c=>known(c)?c.critical+c.high+c.medium+c.low:null
const HEX=/^[0-9a-f]{40}$/i
const shaOf=v=>HEX.test(String(v||''))?String(v).toLowerCase():''
const lower=v=>String(v||'').toLowerCase()
/** History data that belongs to this PR, this Bot and (with a tracked send) this very request; anything else is dropped. */
export function digestFor(digest,entry,row){
  if(!digest||typeof digest!=='object'||!row||digest.prUrl!==row.web)return null
  if(entry&&entry.botId&&lower(digest.botId)!==lower(entry.botId))return null
  const own=v=>v&&lower(v.botId)===lower(digest.botId)&&(!v.prUrl||v.prUrl===row.web)?v:null
  const current=own(digest.current),cur=current&&(!entry||lower(current.requestId)===lower(entry.requestId))?current:null
  return {...digest,current:cur,lastValid:own(digest.lastValid)}
}
const conclusionText={passed:'🟢 審核通過',changes:'🔴 審核未通過',incomplete:'⚪ 無法完成審核',inconsistent:'結論與問題清單不一致'}
const STUCK=20*60000
/**
 * Review summary of one PR. Keys (list colour/icon): none 尚未送審, delivered 已送達／送出中／結論未取得,
 * reviewing 審核中／等待確認, passed 審核通過, changes 需要修正, outdated 版本已更新, incomplete 審核未完成.
 * `result` is this task's own completed result (never another request's); `previous` is the last valid result of an
 * earlier request, shown apart while the current task runs or failed. "Delivered" and "completed" are never a pass.
 */
export function reviewSummary(entry,row,digest=null,now=Date.now()){
  const latestSha=shaOf(row?.sourceCommit),latestTarget=shaOf(row?.targetCommit)
  const d=digestFor(digest,entry,row),rec=d?.current||null
  const base={botName:entry?.botName||rec?.botName||d?.lastValid?.botName||'',sentAt:entry?.at||rec?.sentAt||'',resultAt:'',latestSha,latestTarget,
    sentSha:shaOf(entry?.sha||rec?.sentSourceSha),sentTarget:shaOf(entry?.targetSha||rec?.sentTargetSha),reviewCount:d?d.reviewCount:null,
    result:null,previous:null,version:null,counts:null,total:null,issues:null,verdict:'',reason:'',limitations:null,unverified:null,legacy:false,requestId:entry?.requestId||rec?.requestId||''}
  if(!entry&&!rec){
    if(!d?.lastValid)return {...base,key:'none',label:'尚未送審',icon:'dash',note:'尚未送給 Bot 審核。'}
  }
  // The task: what the plugin's own record (or, after a reinstall, the history) says the current request is doing.
  let dispatch=entry?entry.state:rec?.dispatchState,phase=''
  if(entry)phase=overdue(entry,now)?'timeout':reviewPhase(entry)
  else if(rec)phase=['accepted','reviewing','needs_confirmation','completed','failed','timeout'].includes(rec.botState)?rec.botState:''
  // The history already holds this request's final answer the dispatch record has not read yet.
  if(rec&&['completed','failed'].includes(rec.botState)&&!['completed','failed'].includes(phase))phase=rec.botState
  if(!entry&&rec&&!['completed','failed'].includes(phase)&&Date.parse(rec.sentAt)<now-DAY)phase='timeout'
  if(!entry&&!rec)dispatch='none'
  let s
  if(dispatch==='none')s={key:'none',label:'尚未送審',icon:'dash',note:'這個 Bot 尚未送審此 PR 的新任務。'}
  else if((dispatch==='queued'||dispatch==='sending')&&(entry||Date.parse(rec.updatedAt||rec.sentAt)>now-STUCK))s={key:'delivered',label:'送出中',icon:'send',note:'正在送給 Bot，Orca 尚未確認接受。'}
  else if(dispatch==='queued'||dispatch==='sending'||dispatch==='unknown')s={key:'incomplete',label:'審核未完成',icon:'warn',note:'無法確認 Bot 是否收到這次送審。'}
  else if(dispatch&&dispatch!=='accepted')s={key:'incomplete',label:'審核未完成',icon:'warn',note:'這次送審沒有送達 Bot。',reason:String(entry?.reason||entry?.code||'')}
  else if(phase==='completed'||phase==='failed')s=finalOf(entry,rec,phase)
  else if(phase==='timeout')s={key:'incomplete',label:'審核未完成',icon:'warn',note:'超過時限仍未收到最終結果（中繼判定逾時，不代表審核失敗；之後收到結果會自動更新）。',resultAt:rec?.timedOutAt||''}
  else if(phase==='needs_confirmation')s={key:'reviewing',label:'等待確認',icon:'clock',note:'本 Bot 審核過相同版本，正等待你在審核 chat 確認是否重審。'}
  else if(phase==='reviewing')s={key:'reviewing',label:'審核中',icon:'clock',note:'Bot 正在審核，尚未取得結果。'}
  else s={key:'delivered',label:'已送達',icon:'bot',note:phase==='accepted'?'Home Chat 已接單；這不代表審核完成。':'Orca 已接受送審任務；這不代表審核完成。'}
  // v0.7.2 CLI task: until the worker validated and saved a result, the task state decides (a reply alone never does).
  const task=taskLabel(entry)
  if(task&&task.key!=='completed'&&!(task.key==='failed'&&(phase==='failed'||phase==='completed'))){
    const c=CLI_SUMMARY[task.key]
    s=task.key==='attention'||task.key==='failed'?{...c,note:entry.taskNote||c.note,reason:String(entry.taskCode||'')}:task.key==='unsaved'?{...c,note:entry.saveError.message||c.note,reason:String(entry.saveError.code||'')}:{...c}
  }
  // Completed (validated and saved) but the saved result is not read yet: never "已送達".
  // (v0.8.0: also when the task's own phase is final: a CLI task's result is in the history only, never in reply text.)
  else if(task&&task.key==='completed'&&!(rec&&['completed','failed'].includes(rec.botState)))s={key:'delivered',label:'審核完成',icon:'bot',note:'結果已驗證並存入審核歷程；結論讀取中。'}
  s={...base,...s}
  // An earlier valid result is shown apart (never as this task's result) while this task has none of its own.
  const lv=d?.lastValid
  if(lv&&!s.result&&lower(lv.requestId)!==lower(s.requestId))s.previous=lv
  if(s.result&&s.result.versionState==='outdated'){
    const r=s.result,src=shaOf(r.reviewedSourceSha)&&latestSha&&shaOf(r.reviewedSourceSha)!==latestSha,tgt=shaOf(r.reviewedTargetSha)&&latestTarget&&shaOf(r.reviewedTargetSha)!==latestTarget
    return {...s,key:'outdated',label:'版本已更新',icon:'refresh',prior:{key:s.key,label:s.label},changed:{source:!!src,target:!!tgt},
      note:'審核後 PR 的'+(src&&tgt?' Source 與 Target ':src?' Source ':tgt?' Target ':'')+'版本已變更；以下為前次審核版本的結果，不適用於最新版本。'}
  }
  return s
}
/** The final answer of the current request: the structured result when there is one, else the legacy text. */
function finalOf(entry,rec,phase){
  const at=rec?.resultReceivedAt||''
  if(rec&&rec.botState===phase){
    const view={...rec}
    if(phase==='failed')return {key:'incomplete',label:'審核未完成',icon:'warn',note:'Bot 回報無法完成審核（不是程式碼審核結果）。',reason:rec.failureDetail||textReason(entry,phase),resultAt:at,structured:rec.structured}
    const common={result:view,version:rec.versionState,counts:rec.counts,total:rec.total,issues:rec.issues,limitations:rec.limitations,unverified:rec.unverified,resultAt:at,completedAt:rec.completedAt||'',legacy:!rec.structured}
    if(rec.conclusion==='passed')return {...common,key:'passed',label:'審核通過',icon:'check',verdict:conclusionText.passed,note:rec.structured&&Array.isArray(rec.issues)&&!rec.issues.length?'':'回覆未提供完整問題資訊；問題數量未知。'}
    if(rec.conclusion==='changes')return {...common,key:'changes',label:'需要修正'+(rec.total?' · '+rec.total+' 項':''),icon:'issue',verdict:conclusionText.changes,note:rec.total?'':'回覆未提供可確認的問題總數，請查看 TFS 審核留言。'}
    if(rec.conclusion==='incomplete')return {key:'incomplete',label:'審核未完成',icon:'warn',verdict:conclusionText.incomplete,note:'Bot 已結束，但未能完成審核（不是程式碼審核結果）。',reason:textReason(entry,phase),resultAt:at}
    if(rec.conclusion==='inconsistent')return {...common,result:null,version:null,key:'delivered',label:'結論未取得',icon:'bot',verdict:conclusionText.inconsistent,note:'結構化結果標示通過，卻列出 '+rec.issues.length+' 項問題（審核規範：任何有效問題都不得通過）；不採用此結論，請以 TFS 審核留言為準。'}
    return {key:'delivered',label:'結論未取得',icon:'bot',resultAt:at,note:rec.structured?'Bot 回報審核已結束，但結構化結果無法使用'+(rec.structuredError?'（'+rec.structuredError+'）':'')+'；保留已知狀態，請以 TFS 審核留言為準。':'Bot 回報審核已結束，但回覆沒有可辨識的結論；請以 TFS 審核留言為準。'}
  }
  // No history record of this request (history unavailable): the legacy text of the dispatch record.
  const own=(entry?.replies||[]).filter(r=>r&&r.requestId===entry.requestId&&!r.system),final=[...own].reverse().find(r=>r.phase===phase),c=parseConclusion(final?.body),when=final?.at||''
  if(phase==='failed')return {key:'incomplete',label:'審核未完成',icon:'warn',note:'Bot 回報無法完成審核（不是程式碼審核結果）。',reason:c.reason,resultAt:when}
  const total=countTotal(c.counts),legacy={legacy:true,resultAt:when,counts:c.counts,total}
  if(c.verdict==='passed')return {...legacy,result:{conclusion:'passed',versionState:'unknown'},version:'unknown',key:'passed',label:'審核通過',icon:'check',verdict:conclusionText.passed,note:'舊版回覆：未提供完整問題資訊與實際審核版本。'}
  if(c.verdict==='changes')return {...legacy,result:{conclusion:'changes',versionState:'unknown'},version:'unknown',key:'changes',label:'需要修正'+(total?' · '+total+' 項':''),icon:'issue',verdict:conclusionText.changes,note:total?'':'回覆未提供可確認的問題總數，請查看 TFS 審核留言。'}
  if(c.verdict==='incomplete')return {key:'incomplete',label:'審核未完成',icon:'warn',note:'Bot 已結束，但未能完成審核（不是程式碼審核結果）。',verdict:conclusionText.incomplete,reason:c.reason,resultAt:when}
  return {key:'delivered',label:'結論未取得',icon:'bot',note:'Bot 回報審核已結束，但回覆沒有可辨識的結論；請以 TFS 審核留言為準。',resultAt:when}
}
/** The failure reason line the Bot wrote (legacy text), when the history has none. */
function textReason(entry,phase){
  const own=(entry?.replies||[]).filter(r=>r&&r.requestId===entry.requestId&&!r.system),final=[...own].reverse().find(r=>r.phase===phase)
  return final?parseConclusion(final.body).reason:''
}
/**
 * A final answer the dispatch record already shows but the history does not hold yet (the relay writes both within
 * moments). Polling continues on the existing 20-second cycle for at most ten minutes, so the structured result is
 * picked up without a reload; nothing else is polled more often.
 */
export function reviewLagging(entry,digest,row,now=Date.now()){
  if(!entry||entry.state!=='accepted')return false
  const phase=reviewPhase(entry)
  if(phase!=='completed'&&phase!=='failed')return false
  const final=[...(entry.replies||[])].reverse().find(r=>r&&r.requestId===entry.requestId&&r.phase===phase&&!r.system)
  const at=Date.parse(final?.at||entry.updatedAt)
  if(!Number.isFinite(at)||now-at>10*60000)return false
  const d=digestFor(digest,entry,row)
  return !d?.current||d.current.botState!==phase
}

/* ---- Safe Markdown (PR descriptions) -------------------------------------------------------------------------------
   Untrusted text in, DOM nodes out: every node is made with createElement and text with createTextNode, so raw HTML,
   scripts and event attributes in the text stay plain text. The only attributes set are href (checked), start, title
   and class (plus type on the plugin's own "view in TFS" button under a cut table). Images are never loaded (shown as a link-like label), nothing is fetched, nothing is executed. */
export const MD_MAX=64000
const MD_DEPTH=8
/** Table limits: anything beyond is not drawn and the table says so. */
export const MD_TABLE_ROWS=500,MD_TABLE_COLS=30
/**
 * The one rule for every link the panel opens (Markdown links and app.js openUrl): an absolute http(s) URL without
 * credentials, normalised, or '' (mailto:, javascript:, data:, file:, relative and anything malformed are refused).
 * Never throws, whatever the input (malformed percent-encoding included).
 */
export function safeLink(raw){
  try{
    const text=String(raw??'').replace(/[\u0000-\u001f\u007f\s]+/g,'')
    if(!text||text.length>2048)return ''
    const u=new URL(text)
    return (u.protocol==='https:'||u.protocol==='http:')&&!u.username&&!u.password?u.href:''
  }catch{return ''}
}
/** mailto: cannot be opened by the plugin: such a link is shown as its plain text, not as a link that does nothing. */
const isMailto=raw=>/^\s*mailto:/i.test(String(raw??''))
const FENCE=/^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/,HEADING=/^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/,HR=/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const QUOTE=/^ {0,3}>\s?/,ITEM=/^( {0,3})([-*+]|\d{1,9}[.)])(\s+|$)(.*)$/,DELIM=/^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/
const splitRow=line=>{let s=line.trim();if(s.startsWith('|'))s=s.slice(1);if(s.endsWith('|')&&!s.endsWith('\\|'))s=s.slice(0,-1);const cells=[];let cur='';for(let i=0;i<s.length;i++){if(s[i]==='\\'&&s[i+1]==='|'){cur+='|';i++}else if(s[i]==='|'){cells.push(cur.trim());cur=''}else cur+=s[i]}cells.push(cur.trim());return cells}
const indentOf=line=>line.match(/^ */)[0].length
/** Block structure of Markdown lines (CommonMark subset plus GitHub tables). */
function mdBlocks(lines,depth){
  const out=[];let i=0
  const blank=l=>!l.trim()
  const starts=l=>FENCE.test(l)||HEADING.test(l)||HR.test(l)||QUOTE.test(l)||ITEM.test(l)
  while(i<lines.length){
    const line=lines[i]
    if(blank(line)){i++;continue}
    let m
    if((m=FENCE.exec(line))){
      const mark=m[1],body=[];i++
      while(i<lines.length&&!new RegExp('^ {0,3}'+mark[0]+'{'+mark.length+',}\\s*$').test(lines[i]))body.push(lines[i++])
      i++;out.push({t:'code',text:body.join('\n'),lang:m[2]});continue
    }
    if(indentOf(line)>=4&&depth===0&&!(out.at(-1)?.t==='p')){const body=[];while(i<lines.length&&(indentOf(lines[i])>=4||blank(lines[i])))body.push(lines[i++].slice(4));while(body.length&&!body.at(-1).trim())body.pop();out.push({t:'code',text:body.join('\n'),lang:''});continue}
    if((m=HEADING.exec(line))){out.push({t:'h',level:m[1].length,text:m[2]||''});i++;continue}
    if(HR.test(line)){out.push({t:'hr'});i++;continue}
    if(QUOTE.test(line)){const body=[];while(i<lines.length&&!blank(lines[i])&&(QUOTE.test(lines[i])||!starts(lines[i])))body.push(lines[i++].replace(QUOTE,''));out.push({t:'quote',children:depth<MD_DEPTH?mdBlocks(body,depth+1):[{t:'p',text:body.join('\n')}]});continue}
    if((m=ITEM.exec(line))){
      const ordered=/\d/.test(m[2]),items=[],start=ordered?parseInt(m[2],10):1
      while(i<lines.length){
        const it=ITEM.exec(lines[i]);if(!it||/\d/.test(it[2])!==ordered)break
        const pad=it[1].length+it[2].length+Math.max(1,Math.min(it[3].length||1,4)),body=[it[4]];i++
        while(i<lines.length){
          const l=lines[i]
          if(blank(l)){const next=lines[i+1];if(next!==undefined&&!blank(next)&&indentOf(next)>=pad){body.push('');i++;continue}break}
          if(indentOf(l)>=pad){body.push(l.slice(pad));i++;continue}
          if(ITEM.test(l)||starts(l))break
          body.push(l.trim());i++
        }
        items.push(depth<MD_DEPTH?mdBlocks(body,depth+1):[{t:'p',text:body.join('\n')}])
        if(i<lines.length&&blank(lines[i])&&ITEM.test(lines[i+1]||''))i++
      }
      out.push({t:'list',ordered,start,items});continue
    }
    if(line.includes('|')&&i+1<lines.length&&DELIM.test(lines[i+1])&&lines[i+1].includes('-')){
      const head=splitRow(line),align=splitRow(lines[i+1]).map(c=>/^:-+:$/.test(c)?'center':/-+:$/.test(c)?'right':/^:-/.test(c)?'left':'')
      // Every row of the table is consumed (rows past the limit never fall through as paragraphs) and counted; the header
      // decides the columns (cells beyond it are not part of the table).
      const rows=[];let moreRows=0;i+=2
      while(i<lines.length&&!blank(lines[i])&&lines[i].includes('|')){const r=splitRow(lines[i++]);if(rows.length<MD_TABLE_ROWS)rows.push(r);else moreRows++}
      out.push({t:'table',head:head.slice(0,MD_TABLE_COLS),align:align.slice(0,MD_TABLE_COLS),rows:rows.map(r=>r.slice(0,MD_TABLE_COLS)),moreRows,moreCols:Math.max(0,head.length-MD_TABLE_COLS)});continue
    }
    const body=[line];i++
    while(i<lines.length&&!blank(lines[i])&&!starts(lines[i])&&!(lines[i].includes('|')&&DELIM.test(lines[i+1]||'')&&(lines[i+1]||'').includes('-')))body.push(lines[i++])
    out.push({t:'p',text:body.join('\n')})
  }
  return out
}
/**
 * Inline Markdown into `parent`: code spans, links (checked by safeLink), autolinks, bare http(s) URLs, images (as a
 * label, never loaded), **strong**, *em*, ~~strike~~, backslash escapes and line breaks. Anything else is text.
 */
function mdInline(doc,parent,text,ctx,depth=0){
  const s=String(text);let buf='',i=0
  const flush=()=>{if(buf){parent.append(doc.createTextNode(buf));buf=''}}
  const link=(label,url,image)=>{
    const href=safeLink(url)
    if(image){const span=doc.createElement('span');span.className='md-image';span.textContent='圖片：'+(label||'未命名')+(href?'（未自動載入）':'');if(href)span.title=href;return span}
    if(!href&&isMailto(url)){const span=doc.createElement('span');mdInline(doc,span,label||String(url).replace(/^\s*mailto:/i,''),{...ctx,noLinks:true},depth+1);return span}
    if(!href){const span=doc.createElement('span');mdInline(doc,span,label,ctx,depth+1);span.title='已停用不安全或無法辨識的連結';span.className='md-badlink';return span}
    const a=doc.createElement('a');a.href=href;a.rel='noopener noreferrer';a.title=href;mdInline(doc,a,label||href,{...ctx,noLinks:true},depth+1)
    a.addEventListener('click',e=>{e.preventDefault();ctx.onLink?.(href)});return a
  }
  while(i<s.length){
    const c=s[i],rest=s.slice(i)
    if(c==='\\'&&i+1<s.length){if(s[i+1]==='\n'){flush();parent.append(doc.createElement('br'));i+=2;continue}if(/[!-\/:-@\[-`{-~]/.test(s[i+1])){buf+=s[i+1];i+=2;continue}}
    if(c==='\n'){flush();parent.append(doc.createElement('br'));i++;continue}
    if(c==='`'){const m=/^(`+)([\s\S]*?[^`])\1(?!`)/.exec(rest);if(m){flush();const code=doc.createElement('code');code.textContent=m[2].replace(/^ (.+) $/,'$1');parent.append(code);i+=m[0].length;continue}}
    if(depth<MD_DEPTH&&!ctx.noLinks&&(c==='['||c==='!'&&s[i+1]==='[')){
      const m=/^(!?)\[((?:\\.|[^\[\]\\]|\[[^\]]*\])*)\]\(\s*<?([^\s<>()]*(?:\([^\s()]*\)[^\s<>()]*)*)>?(?:\s+["'(][^"')]*["')])?\s*\)/.exec(rest)
      if(m){flush();parent.append(link(m[2],m[3],!!m[1]));i+=m[0].length;continue}
    }
    if(c==='<'&&!ctx.noLinks){const m=/^<((?:https?|mailto):[^\s<>]+)>/i.exec(rest);if(m){flush();parent.append(link(isMailto(m[1])?m[1].replace(/^mailto:/i,''):m[1],m[1],false));i+=m[0].length;continue}}
    if((c==='h'||c==='H')&&!ctx.noLinks&&/^https?:\/\//i.test(rest)&&!/[\w/]$/.test(buf)){const m=/^https?:\/\/[^\s<>"'`]+/i.exec(rest);let url=m[0].replace(/[.,;:!?。，；：！？）)\]」』]+$/,'');flush();parent.append(link(url,url,false));i+=url.length;continue}
    if(depth<MD_DEPTH&&(c==='*'||c==='_'||c==='~')){
      const two=s.slice(i,i+2)
      if(two==='**'||two==='__'||two==='~~'){const end=s.indexOf(two,i+2);if(end>i+2&&s[i+2]!==' '&&(c!=='_'||!/\w/.test(s[i-1]||''))){flush();const el=doc.createElement(c==='~'?'del':'strong');mdInline(doc,el,s.slice(i+2,end),ctx,depth+1);parent.append(el);i=end+2;continue}}
      else if(c!=='~'){const end=s.indexOf(c,i+1);if(end>i+1&&s[i+1]!==' '&&s[end-1]!==' '&&(c!=='_'||!/\w/.test(s[i-1]||'')&&!/\w/.test(s[end+1]||''))){flush();const el=doc.createElement('em');mdInline(doc,el,s.slice(i+1,end),ctx,depth+1);parent.append(el);i=end+1;continue}}
    }
    buf+=c;i++
  }
  flush()
}
function mdRender(doc,blocks,ctx,parent){
  for(const b of blocks){
    let el
    if(b.t==='p'){el=doc.createElement('p');mdInline(doc,el,b.text.replace(/ {2,}\n/g,'\n').trim(),ctx)}
    else if(b.t==='h'){el=doc.createElement('h'+Math.min(6,b.level+2));el.className='md-h'+b.level;mdInline(doc,el,b.text,ctx)}
    else if(b.t==='hr')el=doc.createElement('hr')
    else if(b.t==='code'){el=doc.createElement('pre');const code=doc.createElement('code');code.textContent=b.text;el.append(code)}
    else if(b.t==='quote'){el=doc.createElement('blockquote');mdRender(doc,b.children,ctx,el)}
    else if(b.t==='list'){
      el=doc.createElement(b.ordered?'ol':'ul');if(b.ordered&&b.start!==1)el.setAttribute('start',String(b.start))
      for(const item of b.items){const li=doc.createElement('li');if(item.length===1&&item[0].t==='p')mdInline(doc,li,item[0].text.trim(),ctx);else mdRender(doc,item,ctx,li);el.append(li)}
    }else if(b.t==='table'){
      el=doc.createElement('div');el.className='md-table';const table=doc.createElement('table'),thead=doc.createElement('thead'),tr=doc.createElement('tr')
      b.head.forEach((h,n)=>{const th=doc.createElement('th');if(b.align[n])th.className='al-'+b.align[n];mdInline(doc,th,h,ctx);tr.append(th)})
      thead.append(tr);table.append(thead);const tbody=doc.createElement('tbody')
      for(const r of b.rows){const row=doc.createElement('tr');b.head.forEach((_,n)=>{const td=doc.createElement('td');if(b.align[n])td.className='al-'+b.align[n];mdInline(doc,td,r[n]??'',ctx);row.append(td)});tbody.append(row)}
      table.append(tbody);el.append(table)
      if(b.moreRows||b.moreCols){
        // Said plainly, with a way to the full text in TFS when the panel gives one.
        if(el)parent.append(el)
        const parts=[];if(b.moreRows)parts.push('其餘 '+b.moreRows+' 列');if(b.moreCols)parts.push('超過 '+MD_TABLE_COLS+' 欄的 '+b.moreCols+' 欄')
        el=doc.createElement('p');el.className='md-note dnote warn'
        el.append(doc.createTextNode('表格過大，只顯示前 '+MD_TABLE_ROWS+' 列、'+MD_TABLE_COLS+' 欄；'+parts.join('與')+'未呈現（內容不完整）。'))
        if(ctx.onFull){const more=doc.createElement('button');more.type='button';more.className='btn small link';more.textContent='在 TFS 查看完整內容 ↗';more.addEventListener('click',()=>ctx.onFull());el.append(' ',more)}
      }
    }
    if(el)parent.append(el)
  }
}
/** Renders untrusted Markdown into a fragment of `doc`; `onLink(url)` opens a checked link (the default action is blocked). */
export function renderMarkdown(text,doc,ctx={}){
  const src=String(text||'').slice(0,MD_MAX).replace(/\r\n?/g,'\n').replace(/\t/g,'    ')
  let frag=doc.createDocumentFragment()
  try{mdRender(doc,mdBlocks(src.split('\n'),0),ctx,frag)}
  catch{
    // Never lose the whole detail to one odd construct: the text is shown as plain text instead.
    frag=doc.createDocumentFragment();const pre=doc.createElement('pre'),code=doc.createElement('code');code.textContent=src;pre.append(code);frag.append(pre)
  }
  return frag
}

/* ---- v0.5.3 custom group order (panel side; the worker applies the same rule before paging) ---------------------- */
const layoutCollator=new Intl.Collator('en',{numeric:true,sensitivity:'base'})
/**
 * Items in a custom order: listed ids first, in that order; the rest after it in the default order (favourite projects
 * first, then name, then id). Without a custom order, the default order alone. Never changes `items` or `order`.
 */
export function orderByLayout(items,order,{pinned=[],idOf=x=>x.id,nameOf=x=>x.name}={}){
  const rank=new Map((order||[]).map((id,i)=>[id,i])),pin=new Set(rank.size?[]:pinned)
  return [...items].sort((a,b)=>{
    const ra=rank.get(idOf(a)),rb=rank.get(idOf(b))
    if(ra!==undefined&&rb!==undefined)return ra-rb
    if(ra!==undefined)return -1
    if(rb!==undefined)return 1
    return (pin.has(idOf(a))?0:1)-(pin.has(idOf(b))?0:1)||layoutCollator.compare(nameOf(a),nameOf(b))||String(idOf(a)).localeCompare(String(idOf(b)))
  })
}
/** `list` with the item at `from` moved to index `to` (of the resulting list). */
export function moveItem(list,from,to){const out=[...list];if(from<0||from>=out.length)return out;const [x]=out.splice(from,1);out.splice(Math.max(0,Math.min(out.length,to)),0,x);return out}
/** Insertion point for a pointer at `y` among blocks whose vertical middles are `mids` (in order): 0 … mids.length. */
export function dropIndex(mids,y){let i=0;while(i<mids.length&&mids[i]<y)i++;return i}
/**
 * The new order after dropping the item at `from` at insertion point `index` (0 … length, counted before removal), or
 * null when that leaves the order unchanged.
 */
export function dropOrder(ids,from,index){if(from<0||index<0||index===from||index===from+1)return null;return moveItem(ids,from,index>from?index-1:index)}

/* ---- v0.7.1 first-run setup --------------------------------------------------------------------------------------- */
/**
 * Whether the first-run setup is finished: an explicit v0.7.1 completion, or the v0.4–v0.7.0 welcome dismissed. A person
 * upgrading with a saved connection is never sent through it again (the panel records that as via: 'upgrade').
 */
export function setupComplete(setup,dismissed){return !!(setup&&typeof setup==='object'&&setup.completed===true)||dismissed===true}

// ---- v0.7.1 Bot routing (repository > project > global). Same rules as plugin/src/bot-routing.ts (worker). ----
const ROUTE_GUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const ROUTE_SOURCE={repo:'存放庫指定',project:'專案指定',global:'繼承全域預設',none:'未設定'}
/** The Bot a PR of this project/repository is meant for. `routing`: { projects:{id:botId}, repos:{id:{projectId,botId}} }. */
export function resolveRoute(routing,projectId,repoId,globalId){
  const lc=v=>String(v??'').toLowerCase(),r=routing||{}
  const projectBotId=lc(r.projects?.[lc(projectId)]),repoBotId=lc(r.repos?.[lc(repoId)]?.botId),g=lc(globalId)
  if(ROUTE_GUID.test(repoBotId))return {botId:repoBotId,source:'repo',projectBotId:ROUTE_GUID.test(projectBotId)?projectBotId:'',repoBotId}
  if(ROUTE_GUID.test(projectBotId))return {botId:projectBotId,source:'project',projectBotId,repoBotId:''}
  return ROUTE_GUID.test(g)?{botId:g,source:'global',projectBotId:'',repoBotId:''}:{botId:'',source:'none',projectBotId:'',repoBotId:''}
}
/** v0.8.0 review types (same keys and labels as the worker's bot-profiles.ts). */
export const REVIEW_TYPES={comprehensive:'綜合 PR 審核',security:'資安審核',logic:'程式邏輯審核',performance:'效能審核',architecture:'架構與維護性審核',testing:'測試品質審核',custom:'自訂類型'}
export const REVIEW_SHORT={comprehensive:'綜合',security:'資安',logic:'邏輯',performance:'效能',architecture:'架構',testing:'測試',custom:'自訂'}
/**
 * What a route means for display and sending (v0.8.0). `bots`: Orca's Bot list ([{id,name,paused}]); `globalId`: the
 * global default; `profiles`: the associated Bots ([{botId,label,short,...}]), or undefined when not read (then an
 * association is not checked). `state`: ok, missing (no such Bot), paused, unlinked (not associated), unread (list not
 * read), none. A level whose Bot has a problem is reported as such: the worker never sends to another level instead.
 */
export function routeInfo(route,bots,globalId,botsKnown=true,profiles){
  const lc=v=>String(v??'').toLowerCase(),bot=(bots||[]).find(b=>lc(b.id)===route.botId),profile=Array.isArray(profiles)?profiles.find(p=>lc(p.botId)===route.botId)||null:null
  const state=!route.botId?'none':!botsKnown?'unread':!bot?'missing':bot.paused?'paused':Array.isArray(profiles)&&!profile?'unlinked':'ok'
  const name=bot?bot.name:route.botId?(profile?.name||(botsKnown?'找不到的 Bot':'Bot'))+'（'+route.botId.slice(0,8)+'…）':'未設定'
  const sendable=state==='ok'
  const sourceText=ROUTE_SOURCE[route.source]
  const level=route.source==='repo'?'存放庫指定的':route.source==='project'?'專案指定的':'全域預設'
  const problem=state==='missing'?'Bot 不存在（可能已刪除）':state==='paused'?'Bot 已暫停':state==='unlinked'?'Bot 沒有關聯到外掛':state==='none'?'沒有預設審核 Bot':''
  const fix=route.source==='repo'||route.source==='project'?'請恢復繼承或改指定其他 Bot；不會改送其他 Bot。':'請到「設定 → 審核 Bot」重新選擇。'
  const reason=state==='none'?'沒有預設審核 Bot（全域、專案與存放庫都沒有指定）；可從送審按鈕旁的選單選擇本次要送的 Bot。':problem?level+' Bot「'+name+'」'+problem.replace(/^Bot /,'')+'；'+fix:''
  const type=profile?profile.label||'':'',short=profile?profile.short||'':''
  return {botId:route.botId,source:route.source,sourceText,name,state,other:false,sendable,problem,reason,profile,type,short,
    title:'預計審核 Bot：'+name+'（'+sourceText+'）'+(type?'\n審核類型：'+type:'')+(problem?'\n⚠ '+problem:'')}
}

// ---- v0.8.0 shared Skill guide ---------------------------------------------------------------------------------
// One decision for every place that shows one Bot's tfspr-review (first-run setup, linking a Bot, the send reminder):
// what to say and which single action fits. `info` is the worker's skills.status answer. Pure; the panel draws it.
export const SKILL_PURPOSE='共用審核 Skill（tfspr-review）提供送審協議與結構化回報格式，讓送審內容可以精簡；審核範圍與判斷仍依 Bot 的 SOUL.md。不安裝也能送審：外掛會改送包含完整協議的審核內容，結果同樣經外掛驗證並存入同一份審核歷程。'
const AGENT_LABEL={claude:'Claude',codex:'Codex'}
const ACCESS_SHORT={missing:'缺少 skills 連結',not_synced:'複本尚未同步',stale:'讀到的不是官方版本',other:'連結指向其他位置',unknown:'無法確認'}
/** What the Bot's own agent reaches: {ok, text}; null when nothing is installed to reach. */
export function skillReach(info){
  const st=info?.status,agent=String(info?.agent||'').toLowerCase(),acc=st?.access
  if(!st||!acc||!['current','update_available'].includes(st.state))return null
  const a=acc[agent]
  if(!a)return {ok:false,text:'無法確認 Agent'+(agent?'「'+agent+'」':'')+'是否讀得到；送審使用完整審核內容。'}
  if(a.state==='available')return {ok:st.state==='current',text:(AGENT_LABEL[agent]||agent)+' 可讀取（'+(a.via==='copy'?'複本':'連結')+'）'+(st.state==='current'?'；新開的審核 Chat 會依 Skill 回報。':'，但讀到的是舊版；送審使用完整審核內容。')}
  return {ok:false,text:(AGENT_LABEL[agent]||agent)+' 目前讀不到（'+(ACCESS_SHORT[a.state]||a.state)+'）。Orca 同步 Bot 的 Skills 後才可讀取；在此之前送審使用完整審核內容，照常運作。'}
}
/**
 * {tone, title, detail, reach, action, quiet}: tone ok | warn | bad | busy | none; action null or {kind: install | update |
 * repair | conflict, label, confirm, disabled, why}; quiet: installed, current and readable (nothing to ask the person).
 */
export function skillGuideOf(info){
  if(!info)return {tone:'busy',title:'正在檢查 Skill…',detail:'',reach:null,action:null,quiet:false}
  if(info.ok===false)return {tone:'bad',title:'無法檢查 Skill',detail:info.error?.message||'未知錯誤',reach:null,action:null,quiet:false}
  const st=info.status||{},avail=info.official?.version||st.availableVersion||'',busy=Number(info.busy)||0
  const blocked=info.installing?'這個 Bot 的 Skill 正在安裝或更新，請稍候。':busy>0?'這個 Bot 還有 '+busy+' 個進行中的審核，等審核結束後再安裝或更新（不會強制中斷）。':busy<0?'無法確認這個 Bot 是否有進行中的審核，請稍後再試。':''
  const act=(kind,label,confirm=false)=>({kind,label,confirm,disabled:!!blocked&&kind!=='conflict',why:kind==='conflict'?'':blocked})
  const reach=skillReach(info)
  if(st.recovery)return {tone:'bad',title:'上次安裝中斷，需要人工確認',detail:st.message||'',reach:null,action:null,quiet:false}
  switch(st.state){
    case 'not_installed':return {tone:'warn',title:'尚未安裝共用審核 Skill',detail:SKILL_PURPOSE,reach:null,action:act('install','安裝 Skill '+avail),quiet:false}
    case 'current':return {tone:reach&&reach.ok?'ok':'warn',title:'已安裝 '+(st.installedVersion||avail)+'（最新版本，檔案完整）',detail:'',reach,action:null,quiet:!!(reach&&reach.ok)}
    case 'update_available':return {tone:'warn',title:'已安裝 '+st.installedVersion+'，可更新到 '+(st.availableVersion||avail),detail:'更新前會先備份原內容，失敗時恢復原狀。更新前送審照常進行。',reach,action:act('update','更新到 '+(st.availableVersion||avail)),quiet:false}
    case 'corrupt':return {tone:'bad',title:'Skill 安裝損毀',detail:(st.message||'')+' 修復會以官方版本重新安裝（原內容先備份）。修復前送審使用完整審核內容。',reach:null,action:act('repair','修復 Skill',true),quiet:false}
    case 'modified':case 'conflict':case 'newer_local':return {tone:'bad',title:st.state==='modified'?'Skill 內容已被修改':st.state==='conflict'?'已有同名 Skill（不是外掛安裝）':'本機 Skill 版本較新',detail:(st.message||'')+' 外掛不會直接覆蓋；請到「設定 → 共用審核 Skill」檢視差異後再決定。在此之前送審使用完整審核內容。',reach:null,action:act('conflict','檢視差異…'),quiet:false}
    case 'bot_unavailable':return {tone:'bad',title:'無法確認這個 Bot 的 Skill',detail:st.message||'',reach:null,action:null,quiet:false}
    default:return {tone:'warn',title:'無法確認 Skill 狀態',detail:(st.message||'')+' 送審使用完整審核內容。',reach:null,action:null,quiet:false}
  }
}

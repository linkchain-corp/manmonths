import {createWhatsNew} from '../src/whats-new'
import {assert,test} from 'orca/testing'
import {JSDOM} from 'jsdom'
import {readFile} from 'node:fs/promises'
import * as helpers from '../src/ui-helpers.js'
import {buildPage,pageOptionsOf} from '../src/view'
import {queryOf} from '../src/core'
import {LayoutStore} from '../src/layout'
const flush=async()=>{for(let n=0;n<8;n++)await new Promise(r=>setImmediate(r))}
const G=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0')
/** Sets a multi-choice select as a closed picker commits it (one change event). */
const choose=async(t:any,id:string,values:string[])=>{const s=t.by(id);for(const o of s.options)o.selected=values.includes(o.value);s.dispatchEvent(new t.win.Event('change'));await t.tick(0)}
const chosen=(t:any,id:string)=>[...t.by(id).selectedOptions].map((o:any)=>o.value)
/** The last query as plain data of this realm (the panel's arrays belong to the jsdom window). */
const lastQuery=(t:any)=>JSON.parse(JSON.stringify(t.callsOf('view.query').at(-1)!.input.query))
const THREE=[{id:G(1),name:'DEMO-001',description:'範例一'},{id:G(2),name:'DEMO-002',description:'範例二'},{id:G(3),name:'DEMO-003',description:'範例三'}]
type Opts={updatesUnavailable?:boolean;updates?:(store:any)=>any;storage?:Map<string,any>;legacyStorage?:Record<string,any>;storedPrefs?:any;bots?:any;introDismissed?:boolean;connection?:any;introWriteFails?:boolean;links?:any[];projects?:any[];virtualTimers?:boolean;orca?:any;storedRepoColors?:any;files?:any;setup?:any;soul?:any;comm?:any;skills?:(name:string,input:any)=>any;approval?:(name:string,input:any)=>any}
async function setup(opts:Opts={}){
  const html=await readFile(new URL('../src/panel.html',import.meta.url),'utf8')
  const source=await readFile(new URL('../src/app.js',import.meta.url),'utf8')
  const dom=new JSDOM(html,{url:'https://preview.invalid/',runScripts:'outside-only'})
  const win=dom.window as any;win.HTMLElement.prototype.scrollIntoView=()=>{};win.scrollTo=()=>{}
  // jsdom does not implement the browser's modal top layer.
  win.HTMLDialogElement.prototype.showModal=function(){this.open=true}
  win.HTMLDialogElement.prototype.close=function(){this.open=false}
  let at=0,next=0
  const tasks=new Map<number,{at:number;fn:()=>void}>()
  const timers={set:(fn:()=>void,ms:number)=>{tasks.set(++next,{at:at+ms,fn});return next},clear:(id:number)=>{tasks.delete(id)}}
  if(opts.virtualTimers){win.setTimeout=timers.set;win.clearTimeout=timers.clear}
  win.testHelpers={...helpers,createQueryClock:(run:any)=>helpers.createQueryClock(run,timers)}
  const row=(id:number,extra:any={})=>({key:'c|'+G(1)+'|'+G(11)+'|'+id,id,projectId:G(1),project:'DEMO-001',projectName:'範例一',repoId:G(11),repo:'web',title:'PR 標題 '+id,creator:{id:G(101),name:'王小明',account:'EXAMPLE\\ming'},status:'active',draft:false,created:'2026-11-01T00:00:00Z',closed:'',source:'refs/heads/f'+id,target:'refs/heads/main',web:'https://tfs.example.com/tfs/DefaultCollection/'+G(1)+'/_git/'+G(11)+'/pullrequest/'+id,sourceCommit:'a'.repeat(40),reviewers:1,approvals:0,rejections:0,waitingMe:false,updated:'',stale:false,...extra})
  const state:any={rows:[row(1),row(2,{repoId:G(12),repo:'api',key:'c|'+G(1)+'|'+G(12)+'|2'}),row(3,{status:'active',draft:true})],viewState:'complete',stats:{all:3,review:1,mine:2,reviewComplete:true,mineComplete:true,state:'complete'},cached:0,error:''}
  const calls:{name:string;input:any}[]=[],storage=opts.storage??new Map<string,any>()
  // v0.8.7: the worker's update service over the same data center keys (prefs, setup.v1, onboarding.v1.dismissed);
  // `opts.updates` shares one service between panels, i.e. a panel reload inside one Orca session.
  // The setup flags are left out here (as before v0.8.7), so the many tests with introDismissed are not "legacy upgrades";
  // whats-new.test.ts covers detecting a version-less upgrade from them.
  const updateStore={get:async(key:string)=>key!=='prefs'?null:storage.has(key)?JSON.parse(JSON.stringify(storage.get(key))):null,set:async(key:string,value:any)=>{if(state.updateWriteFails)throw new Error('locked');storage.set(key,JSON.parse(JSON.stringify(value)))}}
  const updates=opts.updates?opts.updates(updateStore):createWhatsNew(updateStore,'0.8.7')
  // v0.5.3: the real worker layout store over a test storage (aliases and custom order, per collection).
  const LBASE='https://tfs.example.com/tfs/DefaultCollection',layoutData=new Map<string,any>()
  const layoutStore=new LayoutStore({get:async(k:string)=>layoutData.has(k)?JSON.parse(JSON.stringify(layoutData.get(k))):null,set:async(k:string,v:any)=>{layoutData.set(k,JSON.parse(JSON.stringify(v)))}})
  if(opts.storedPrefs!==undefined)storage.set('prefs',opts.storedPrefs)
  if(opts.introDismissed!==undefined)storage.set('onboarding.v1.dismissed',opts.introDismissed)
  if(opts.setup!==undefined)storage.set('setup.v1',opts.setup)
  for(const [k,v] of Object.entries(opts.legacyStorage||{}))storage.set(k,v)
  if(opts.storedRepoColors!==undefined)storage.set('repoColors.v3',opts.storedRepoColors)
  // v0.7.2 dispatch settings and the Orca CLI channel, as the worker answers them.
  const FEATURES=['launch','surfaceChat','retryLaunch','send','retryRequest','wait','read','show','models','rename','botList','botChats','worktreePs']
  let comm:any={settings:{ok:true,mode:'direct',model:'',effort:'',rev:1,origin:'new',explicit:true},
    cli:{caps:{ok:true,cli:true,version:'1.4.305',recommended:'1.4.305',belowRecommended:false,features:Object.fromEntries(FEATURES.map(k=>[k,true])),missing:[],message:'',checkedAt:'2026-12-12T10:00:00Z',operationIdVerified:true},tasks:{tasks:0,byState:{},cli:{calls:0,failures:0,timeouts:0,lastError:null}},legacy:{pending:0,keys:[]}},
    models:{ok:true,agent:'claude',botId:G(500),homeChat:true,models:[{id:'claude-opus-5-5',label:'Opus',isDefault:true,efforts:['low','medium','high'],defaultEffort:'medium'},{id:'claude-sonnet-5-5',label:'Sonnet',isDefault:false,efforts:['low','medium'],defaultEffort:'medium'}]},action:{ok:true},...(opts.comm||{})}
  let extras:any={},historyReply:any=null,extraHook:null|((input:any)=>any)=null,detailHook:null|((input:any)=>any)=null
  let listeners=new Map<string,(p:any)=>void>(),botList=opts.bots??{ok:true,bots:[{id:G(500),name:'PR 審核',paused:false}],selected:G(500),relay:{running:false}},linked=new Set<string>(),profileEdits=new Map<string,any>(),unlinkHook:null|((input:any)=>any)=null,clipboard={copied:true,reason:''},sendReplies:any[]=[],dispatch:any={},reviews:any={},botStatus:any={},detail:any=null,statusHook:null|((input:any)=>any)=null
  // Same shape as the worker's buildPage: project → repository → PR (tree), projects only, or a mixed list.
  const pageOf=(input:any)=>{
    if(state.realPaging){
      const rows=state.rows.map((r:any)=>({...r,collection:'c',at:0,reviewers:[]}))
      const result=buildPage(rows,queryOf(input.query||state.lastQuery),'',[],pageOptionsOf(input.page),()=>undefined,()=>false,layoutStore.ready?layoutStore.view(LBASE):undefined)
      return {...result,items:result.items.map(i=>i.type==='row'?{...i,row:state.rows.find((r:any)=>r.key===i.row.key)}:i)}
    }
    const o=input.page||{},size=o.pageSize||25,collapsed=new Set(o.collapsed||[]),mode=o.groupMode||'tree'
    const items:any[]=[],keys:string[]=[],projects=new Map<string,any[]>()
    // v0.8.3: NEW as the worker reports it (row.isNew), the local "only new" filter and the group counts.
    const all=state.rows,newTotal=all.filter((r:any)=>r.isNew).length,shownRows=o.onlyNew?all.filter((r:any)=>r.isNew):all,fresh=(list:any[])=>list.filter((r:any)=>r.isNew).length
    for(const r of shownRows){if(!projects.has(r.projectId))projects.set(r.projectId,[]);projects.get(r.projectId)!.push(r)}
    const head=(key:string,level:string,r:any,count:number,extra:any={})=>({type:'group',group:{key,level,label:level==='repo'?r.repo:r.project,sub:level==='repo'?'':r.projectName,project:r.project,projectId:r.projectId,repoId:level==='repo'?r.repoId:'',count,shown:count,repos:0,collapsed:collapsed.has(key),continued:false,combined:false,fresh:0,...extra}})
    if(mode==='none')for(const r of shownRows.slice(0,size))items.push({type:'row',row:r,group:'all',depth:0})
    else for(const [pid,rows]of projects){
      const pk='p:'+pid;keys.push(pk)
      const repos=new Map<string,any[]>();for(const r of rows){if(!repos.has(r.repoId))repos.set(r.repoId,[]);repos.get(r.repoId)!.push(r)}
      items.push(head(pk,'project',rows[0],rows.length,{repos:mode==='tree'?repos.size:0,fresh:fresh(rows)}))
      if(collapsed.has(pk))continue
      if(mode==='project'){for(const r of rows)items.push({type:'row',row:r,group:pk,depth:1});continue}
      for(const [rid,list]of repos){const rk='r:'+pid+'/'+rid;keys.push(rk);items.push(head(rk,'repo',list[0],list.length,{fresh:fresh(list)}));if(!collapsed.has(rk))for(const r of list)items.push({type:'row',row:r,group:rk,depth:2})}
    }
    return {newTotal,onlyNew:!!o.onlyNew,pageCount:Math.min(size,shownRows.length),total:shownRows.length,groups:projects.size,projects:projects.size,repos:new Set(state.rows.map((r:any)=>r.repoId)).size,groupKeys:keys,page:0,pages:1,pageSize:size,items,activityMissing:state.activityMissing??0,groupMode:mode}
  }
  const summary=(requestId:string)=>({requestId,query:state.lastQuery,state:state.viewState,error:state.error,errors:state.viewState==='partial'?[{project:'DEMO-002',message:'HTTP 500'}]:[],syncedAt:'2026-12-01T01:02:03Z',lastSync:'2026-12-01T01:02:03Z',me:{name:'王小明',warning:'',known:true},stats:state.stats})
  win.orca={plugin:{
    on:(name:string,fn:any)=>{listeners.set(name,fn)},
    request:async(name:string,input:any)=>{
      calls.push({name,input})
      if(name==='updates.open'){if(opts.updatesUnavailable)throw new Error('unavailable');return updates.open()}
      if(name==='updates.list')return updates.list()
      if(name==='updates.present')return updates.present()
      if(name==='updates.dismiss')return updates.dismiss()
      if(name==='links.list')return {supported:true,rows:opts.links||[]}
      if(name==='layout.get'){await layoutStore.load();return layoutStore.dto(LBASE)}
      if(name==='layout.alias')return layoutStore.setAlias(LBASE,input.projectId,input.alias)
      if(name==='layout.reset')return layoutStore.resetOrder(LBASE)
      if(name==='layout.move'){const ps=(opts.projects||[{id:G(1),name:'DEMO-001'},{id:G(2),name:'DEMO-002'}]).map((p:any)=>p.id),rs:Record<string,string[]>={[G(1)]:[G(12),G(11)],[G(2)]:[G(21)]};return layoutStore.move(LBASE,input.kind,input.projectId,input.visible,input.kind==='project'?ps:rs[input.projectId]||[])}
      if(name==='layout.inventory'){if(state.inventoryFail)throw new Error('TFS HTTP 503');return {layout:layoutStore.dto(LBASE),projects:opts.projects||[{id:G(1),name:'DEMO-001',description:'範例一'},{id:G(2),name:'DEMO-002',description:'範例二'}],repos:[{id:G(11),name:'web',projectId:G(1)},{id:G(12),name:'api',projectId:G(1)},{id:G(21),name:'web',projectId:G(2)}],error:''}}
      if(name==='links.open'&&state.workspaceOpenError)throw new Error(state.workspaceOpenError)
      if(name==='links.set'){const row=opts.links?.find(r=>r.id===input.projectId);if(row){row.state=input.repoId?'linked':'unlinked';row.link=input.repoId?{tfsProjectId:input.tfsProjectId,repoId:input.repoId,source:'manual'}:null}return {ok:true}}
      // v0.6.0: the panel's own settings go through the worker (data center); the same test map stands in for it.
      if(name==='store.get')return {value:storage.has(input.key)?storage.get(input.key):null}
      if(name==='store.set'){if(input.key==='onboarding.v1.dismissed'&&opts.introWriteFails)throw new Error('無法儲存');if(input.key==='prefs')await updates.savePrefs(input.value);else if(input.value===null)storage.delete(input.key);else storage.set(input.key,JSON.parse(JSON.stringify(input.value)));return {ok:true}}
      if(name==='dataCenter.status')return state.dataCenter??{state:'ready',root:'C:\\Users\\demo\\AppData\\Local\\Orca-TFSPR',isDefault:true,defaultRoot:'C:\\Users\\demo\\AppData\\Local\\Orca-TFSPR',readOnly:false,error:null,notice:'',busy:null,storageId:'11111111-2222-4333-8444-555555555555',schemaVersion:1,layout:'standard',stats:{settingsFiles:6,historyRecords:128,bytes:null,measuredAt:null},blocker:''}
      if(name==='dataCenter.inspect'&&state.inspectHook)return state.inspectHook(input)
      if(name==='dataCenter.apply'&&state.applyHook)return state.applyHook(input)
      if(name==='dataCenter.measure')return {stats:{settingsFiles:6,historyRecords:128,bytes:13107200,measuredAt:'2026-12-01T02:03:04Z'}}
      if(name==='connection.get')return state.connectionAfter??opts.connection??{configured:true,base:'https://tfs.example.com/tfs/DefaultCollection'}
      if(name==='connection.test')return state.testHook?state.testHook(input):{ok:true,user:'王小明',projects:2,base:input.base}
      if(name==='folders.list')return state.foldersHook?state.foldersHook(input):{ok:true,path:'',parent:'',drives:[{root:'C:\\',label:'',type:'Fixed',usable:true,freeBytes:null}],folders:[],truncated:false,dataCenter:null}
      if(name==='soul.templates')return opts.soul??{ok:true,templates:[{id:'comprehensive',name:'綜合 PR 審核',recommended:true,summary:'預設',focus:['正確性'],file:'comprehensive.md',markdown:'# 綜合 PR 審核\n'}]}
      if(name==='connection.save'){if(input.base==='bad')throw new Error('TFS Collection 網址格式不正確');return {configured:true,base:input.base}}
      if(name==='relay.status')return botList.relay
      if(name==='view.query'){state.lastRequest=input.requestId;state.lastQuery=input.query;const result={...summary(input.requestId),query:input.query,state:'loading',cached:state.cached,page:pageOf(input),progress:{done:0,total:2,pages:0,read:0}};if(state.holdQuery){state.holdQuery=false;await new Promise<void>(resolve=>{state.releaseQuery=resolve})}return result}
      if(name==='view.page')return {...summary(input.requestId),page:pageOf(input)}
      if(name==='view.activity'&&state.activityHook)return await state.activityHook(input)
      if(name==='view.activity'&&input.plan)return {keys:[],total:state.rows.length,known:state.rows.length,missing:0}
      if(name==='view.activity')return {items:(input.keys||[]).map((k:string)=>({key:k,updated:'2026-11-30T00:00:00Z',source:'thread-updated',kind:'',error:''}))}
      if(name==='meta.projects')return {projects:opts.projects||[{id:G(1),name:'DEMO-001',description:'範例一'},{id:G(2),name:'DEMO-002',description:'範例二'}]}
      if(name==='meta.repos'){const all=[{id:G(11),name:'web',projectId:G(1)},{id:G(12),name:'api',projectId:G(1)},{id:G(21),name:'web',projectId:G(2)}];return {project:input.project,repos:input.project?all.filter(r=>r.projectId===input.project):all}}
      if(name==='people.list')return {state:'complete',people:[{id:G(101),name:'同名',account:'DOMAIN\\one'},{id:G(102),name:'同名',account:'DOMAIN\\two'}]}
      // v0.8.0: the worker lists the associated Bots; a test that gives none gets what the worker's migration would
      // associate (the global Bot and the Bots the routing names) plus the Bots chosen since (bot.select / bot.link).
      if(name==='bot.list'){
        if(!botList||!Array.isArray(botList.bots)||botList.profiles)return botList
        const r=state.routing||{projects:{},repos:{}},ids=new Set([...linked,...(botList.selected?[String(botList.selected).toLowerCase()]:[]),...Object.values(r.projects||{}).map((x:any)=>String(x).toLowerCase()),...Object.values(r.repos||{}).map((x:any)=>String(x.botId).toLowerCase())])
        const s0=comm.settings||{},profiles=[...ids].map(id=>{const b=botList.bots.find((x:any)=>x.id.toLowerCase()===id),own=profileEdits.get(id)||{};const reviewType=own.reviewType||'comprehensive';return {botId:id,name:b?.name||'',reviewType,customType:own.customType||'',mode:own.mode||s0.mode||'direct',model:own.model??s0.model??'',effort:own.effort??s0.effort??'',rev:own.rev||s0.rev||1,label:({comprehensive:'綜合 PR 審核',security:'資安審核',logic:'程式邏輯審核',performance:'效能審核',architecture:'架構與維護性審核',testing:'測試品質審核'} as any)[reviewType]||own.customType||'自訂類型',short:({comprehensive:'綜合',security:'資安',logic:'邏輯',performance:'效能',architecture:'架構',testing:'測試'} as any)[reviewType]||'自訂',listed:!!b,paused:!!b?.paused,agent:b?.agent||'claude',currentName:b?.name||'',global:id===String(botList.selected||'').toLowerCase()}}).sort((x:any,y:any)=>Number(y.global)-Number(x.global))
        return {...botList,saved:botList.saved??botList.selected??'',profiles}
      }
      if(name==='bot.select'){if(botList&&input.botId){botList={...botList,selected:input.botId};linked.add(String(input.botId).toLowerCase())}return {ok:true}}
      if(name==='bot.link'){linked.add(String(input.botId).toLowerCase());profileEdits.set(String(input.botId).toLowerCase(),{reviewType:input.reviewType,customType:input.customType,mode:input.mode,rev:1});const b=botList.bots.find((x:any)=>x.id.toLowerCase()===String(input.botId).toLowerCase());return {ok:true,global:false,profile:{botId:input.botId,name:b?.name,currentName:b?.name}}}
      if(name==='bot.unlink')return unlinkHook?unlinkHook(input):(linked.delete(String(input.botId).toLowerCase()),{ok:true,unlinked:true,moved:0,to:''})
      // v0.7.1 Bot routing: the same document the worker keeps (IDs only), per test.
      if(name==='botRouting.get')return {...JSON.parse(JSON.stringify(state.routing||{projects:{},repos:{}})),scope:'',loaded:true,error:'',warning:state.routingWarning||''}
      if(name==='botRouting.set'){if(state.routingFails)throw new Error('資料中心無法寫入');const r=state.routing||(state.routing={projects:{},repos:{}});if(input.level==='project'){if(input.botId)r.projects[input.projectId]=input.botId;else delete r.projects[input.projectId]}else{if(input.botId)r.repos[input.repoId]={projectId:input.projectId,botId:input.botId};else delete r.repos[input.repoId]}return {...JSON.parse(JSON.stringify(r)),scope:'',loaded:true,error:''}}
      if(name==='settings.export')return {text:'{"format":"orca-tfs-pr-settings"}',copied:false,reason:''}
      if(name==='settings.importPreview')return state.importPreview||{ok:false,error:'測試用'}
      if(name==='settings.import')return state.importResult
      // v0.8.4 auto sync status and the test notification (the worker's answers, per test).
      if(name==='autoSync.status')return state.autoStatus??{enabled:true,intervalSec:300,interval:'5 分鐘',state:'waiting',running:false,lastRunAt:'2026-12-01T01:00:00Z',lastSuccessAt:'2026-12-01T01:00:00Z',nextAt:'2026-12-01T01:05:00Z',failures:0,lastResult:{ok:true,state:'complete'},stats:{runs:1,ok:1,failed:0,overlaps:0,resumes:0},notify:{stats:{notifications:2,sent:3,failed:0,skipped:1,tests:0},last:{at:'2026-12-01T00:55:00Z',count:2,delivered:true},lastError:null},notifyUnavailable:''}
      if(name==='autoSync.testNotify'){if(state.testNotifyFails)throw new Error('Orca 拒絕');return {ok:true,delivered:true,message:'已送出測試通知。'}}
      if(name==='clipboard.write'||name==='clipboard.writeSoulTemplate')return clipboard
      if(name==='dispatch.send')return sendReplies.shift()
      // v0.9.1 the review-chat toggles and the published-update check (the worker's answers, per test).
      if(name==='chatReuse.get')return state.reuse??{}
      if(name==='chatReuse.set'){state.reuse={...(state.reuse||{}),...input,ok:true};return state.reuse}
      if(name==='updateCheck.status'||name==='updateCheck.now')return state.updateView??{}
      if(name==='dispatch.status')return statusHook?await statusHook(input):dispatch
      if(name==='reviewHistory.digests')return typeof reviews==='function'?reviews(input):reviews
      if(name==='dispatch.botStatus')return botStatus
      if(name==='dispatch.openChat')return {opened:true}
      if(name==='bot.settings')return comm.settings
      if(name==='bot.update'){if(input.rev!==comm.settings.rev)return {ok:false,error:{code:'settings_stale',message:'Bot 設定已在其他地方變更，請重新讀取後再儲存。'}};comm.settings={ok:true,mode:input.mode,model:input.model,effort:input.effort,reviewType:input.reviewType,customType:input.customType,rev:comm.settings.rev+1,origin:'user',explicit:true};return {ok:true,profile:comm.settings}}
      if(name==='bot.settings.set'){if(input.rev!==comm.settings.rev)return {ok:false,error:{code:'settings_stale',message:'派送設定已在其他地方變更，請重新讀取後再儲存。'},settings:comm.settings};comm.settings={ok:true,mode:input.mode,model:input.model,effort:input.effort,rev:comm.settings.rev+1,origin:'user',explicit:true};return comm.settings}
      if(name==='bot.cli')return comm.cli
      if(name.startsWith('approval.')){const r=opts.approval?.(name,input);if(r!==undefined)return await r}
      if(name.startsWith('skills.')||name==='clipboard.writeSkillSnippet'){const r=opts.skills?.(name,input);if(r!==undefined)return await r}
      if(name==='bot.models')return comm.models
      if(name==='dispatch.resume'||name==='dispatch.cancel'||name==='dispatch.confirmSend')return comm.action
      if(name==='bot.orca')return opts.orca??{version:'1.4.293',ok:true,tested:true,min:'1.4.293',missing:[],message:''}
      if(name==='pr.extra'){if(extraHook)return await extraHook(input);return extras[input.part]??{part:input.part,state:'complete',error:'',data:{changes:{files:3,kinds:{add:1,edit:2},iterations:2},commits:{count:4},workItems:{total:0,items:[]},threads:{total:2,open:1,resolved:1,other:0,system:3,deleted:0},policies:{items:[]}}[input.part as string]}}
      if(name==='reviewHistory.detail')return historyReply??{prUrl:'',total:0,completed:0,running:0,incomplete:0,offset:0,limit:10,items:[],trends:[]}
      if(name==='reviewHistory.openChat')return {opened:true}
      if(name==='newPrs.status')return {list:state.rows.filter((r:any)=>r.isNew).length,all:state.rows.filter((r:any)=>r.isNew).length+(state.otherNew||0),state:'ready'}
      if(name==='newPrs.markRead'){if(state.markFails)throw new Error(state.markFails);let n=0;for(const r of state.rows)if(r.isNew){r.isNew=false;n++}if(input.scope==='all'){n+=state.otherNew||0;state.otherNew=0}return {scope:input.scope,marked:n}}
      if(name==='pr.detail'&&detailHook)return await detailHook(input)
      if(name==='pr.detail')return detail??{row:state.rows.find((r:any)=>r.key===input.key),description:'<img src=x onerror="window.pwned=1">說明',reviewers:[{name:'陳美玲',vote:10,required:true,group:false}],mergeStatus:'succeeded',targetCommit:''}
      if(name==='diagnostics.get')return {version:'0.3.1',profile:{pageSize:500,concurrency:3,retainRange:true},base:'https://tfs.example.com',lastSync:'',api:{calls:3,failures:0,inFlight:0,avgMs:10,p50Ms:9,p95Ms:20,maxMs:30},cache:{entries:3,bytes:2048,maxEntries:500,maxBytes:3145728,swrHitRate:50,swrHits:1,swrMisses:1,auxHitRate:80,projects:1,repos:1,activity:0},mode:'balanced',lists:{open:1,rowsHeld:3,readsInFlight:0},memory:{heapUsedMiB:20,rssMiB:80},relay:{running:false},relayCleanup:null,errors:[]}
      return {}
    }},storage:{get:async(k:string)=>storage.has(k)?storage.get(k):null,set:async(k:string,v:any)=>{if(k==='onboarding.v1.dismissed'&&opts.introWriteFails)throw new Error('無法儲存');storage.set(k,JSON.parse(JSON.stringify(v)))}},shell:{openExternal:async(url:string)=>{calls.push({name:'shell.openExternal',input:{url}});return {opened:false}}},...(opts.files?{files:opts.files}:{})}
  win.eval(source.replace(/^import\s*\{([^}]*)\}[^\n]*\n/,(_m:string,names:string)=>'const {'+names+'}=window.testHelpers;\n'))
  const tick=async(ms:number)=>{await flush();at+=ms;for(const[id,t]of [...tasks])if(t.at<=at){tasks.delete(id);t.fn()}await flush()}
  const emit=async(name:string,payload:any)=>{listeners.get(name)?.(payload);await flush()}
  await tick(0)
  const by=(id:string)=>win.document.getElementById(id)
  const complete=async(extra:any={})=>{await emit('view.changed',{...summary(state.lastRequest),...extra})}
  const buttons=(root:any,text:string)=>[...root.querySelectorAll('button')].filter((b:any)=>b.textContent===text) as any[]
  // Requests that reach TFS, Orca or the worker's TFS state; v0.6.0 local settings saves (store.*) are not counted.
  const remoteCalls=()=>calls.filter(c=>!c.name.startsWith('store.')).length
  return {win,dom,tick,emit,state,row,calls,remoteCalls,storage,layoutStore,layoutData,LBASE,complete,by,buttons,callsOf:(n:string)=>calls.filter(c=>c.name===n),setClipboard:(v:any)=>{clipboard=v},setBots:(v:any)=>{botList=v},setUnlinkHook:(v:any)=>{unlinkHook=v},linked,profileEdits,setComm:(v:any)=>{comm={...comm,...v}},getComm:()=>comm,sendReplies,setDispatch:(v:any)=>{dispatch=v},setBotStatus:(v:any)=>{botStatus=v},setReviews:(v:any)=>{reviews=v},setDetail:(v:any)=>{detail=v},setExtras:(v:any)=>{extras=v},setHistory:(v:any)=>{historyReply=v},setExtraHook:(v:any)=>{extraHook=v},setDetailHook:(v:any)=>{detailHook=v},setStatusHook:(v:any)=>{statusHook=v},close:()=>dom.window.close()}
}

test('DOM desktop Panel never opens a browser on startup or management navigation; TFS opens only on explicit click',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete();assert.equal(t.callsOf('shell.openExternal').length,0)
  t.by('settingsBtn').click();t.by('pageBack').click();t.by('helpBtn').click();t.by('pageBack').click();await t.tick(0)
  assert.equal(t.callsOf('shell.openExternal').length,0)
  t.by('rows').querySelector('button[aria-label="在 TFS 開啟"]').click();await t.tick(0)
  assert.equal(t.callsOf('shell.openExternal').length,1);assert.equal(t.callsOf('shell.openExternal')[0].input.url,t.state.rows[0].web)
 }finally{t.close()}
})

test('DOM primary filters are visible; multi-choice pickers filter locally, tick without querying and commit exact IDs on close',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete()
  assert.equal(t.by('advToggle'),null);assert.equal(t.win.document.querySelector('.primaryfilters').children.length,4)
  for(const id of ['contextSearch','repoSearch','statusSearch','person'])assert.equal(t.by(id).getAttribute('role'),'combobox')
  for(const id of ['contextListbox','repoListbox','statusListbox','creatorListbox'])assert.equal(t.by(id).getAttribute('aria-multiselectable'),'true')
  const queries=t.callsOf('view.query').length,meta=t.callsOf('meta.projects').length+t.callsOf('meta.repos').length
  const input=t.by('contextSearch');input.focus();input.value='範例二';input.dispatchEvent(new t.win.Event('input'))
  assert.equal(t.by('contextOptions').querySelectorAll('[role=option]').length,1)
  input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Enter',bubbles:true}));await t.tick(0)
  assert.equal(t.callsOf('view.query').length,queries,'ticking only updates the choice');assert.equal(input.getAttribute('aria-expanded'),'true')
  assert.equal(t.by('contextOptions').querySelector('[role=option]').getAttribute('aria-selected'),'true')
  assert.equal(t.callsOf('meta.projects').length+t.callsOf('meta.repos').length,meta)
  input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await t.tick(0)
  assert.equal(t.callsOf('view.query').length,queries+1);assert.deepEqual(lastQuery(t).projects,[G(2)])
  // Opening and closing without a change never queries again.
  input.dispatchEvent(new t.win.Event('click'));input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await t.tick(0)
  assert.equal(t.callsOf('view.query').length,queries+1)
  // Repository options follow the chosen projects.
  const repo=t.by('repoSearch');repo.focus();await t.tick(0)
  assert.deepEqual([...t.by('repoOptions').querySelectorAll('[role=option]')].map((b:any)=>b.dataset.repoId),[G(21)])
  t.by('repoOptions').querySelector('[role=option]').click();await t.tick(0);assert.equal(t.callsOf('view.query').length,queries+1)
  t.by('repoOptions').querySelector('.picker-done').click();await t.tick(0)
  assert.deepEqual(lastQuery(t).repos,[G(21)]);assert.equal(repo.getAttribute('aria-expanded'),'false')
  input.focus();input.value='不存在';input.dispatchEvent(new t.win.Event('input'));input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
  assert.deepEqual(chosen(t,'context'),['project:'+G(2)]);assert.equal(input.getAttribute('aria-expanded'),'false');assert.equal(input.value,'DEMO-002')
 }finally{t.close()}
})
test('DOM repository search preserves nonselectable Project headers, full names, icons and duplicate-name IDs',async()=>{
 const longName='這是一個超過十八個字的長專案名稱，後段仍可搜尋且保留完整提示'
 const t=await setup({introDismissed:true,projects:[{id:G(1),name:'DEMO-001',description:longName},{id:G(2),name:'DEMO-002',description:'另一個專案'}]})
 try{
  await t.complete();const queries=t.callsOf('view.query').length,api=t.calls.length,input=t.by('repoSearch')
  input.focus();input.value='web';input.dispatchEvent(new t.win.Event('input'))
  const groups=[...t.by('repoOptions').querySelectorAll('[role=group]')]
  assert.equal(groups.length,2);assert.equal(groups[0].dataset.projectId,G(1));assert.equal(groups[1].dataset.projectId,G(2))
  for(const group of groups){const h=group.querySelector('.picker-group');assert.equal(h.tagName,'DIV');assert.equal(h.getAttribute('role'),'presentation');assert.equal(h.tabIndex,-1);assert.ok(h.querySelector('.i-project'));assert.equal(group.querySelectorAll('[role=option]').length,1);assert.ok(group.querySelector('.picker-repo .i-repo'))}
  assert.equal(groups[0].querySelector('.picker-description').textContent,longName);assert.equal(groups[0].querySelector('.picker-group').title.includes(longName),true)
  assert.equal(groups[1].querySelector('[role=option]').getAttribute('aria-label'),'DEMO-002 / web')
  groups[0].querySelector('.picker-group').click();assert.equal(t.calls.length,api)
  input.value='後段仍可搜尋';input.dispatchEvent(new t.win.Event('input'));assert.equal(t.by('repoOptions').querySelectorAll('[role=group]').length,1);assert.equal(t.by('repoOptions').querySelectorAll('[role=option]').length,2)
  input.value='DEMO-002';input.dispatchEvent(new t.win.Event('input'));assert.equal(t.by('repoOptions').querySelectorAll('[role=group]').length,1)
  assert.equal(t.callsOf('view.query').length,queries);assert.equal(t.calls.length,api)
  t.by('repoOptions').querySelector('[role=option]').click();await t.tick(0)
  assert.equal(t.callsOf('view.query').length,queries);input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await t.tick(0)
  // A repository of another project never changes the project choice.
  assert.deepEqual(lastQuery(t).repos,[G(21)]);assert.deepEqual(lastQuery(t).projects,[])
  assert.equal(input.value,'DEMO-002 / web');assert.equal(input.title.includes('另一個專案'),true)
  await choose(t,'context',['project:'+G(1)])
  assert.deepEqual(lastQuery(t).projects,[G(1)]);assert.deepEqual(lastQuery(t).repos,[],'a repository outside the chosen projects is dropped')
  await choose(t,'repo',[G(1)+'/'+G(11)])
  assert.equal(input.value,'web')
 }finally{t.close()}
})

test('DOM picker keyboard skips disabled options, ticks with Enter and separates chosen from keyboard highlight',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete();const input=t.by('statusSearch'),select=t.by('status'),count=t.callsOf('view.query').length
  select.querySelector('option[value=completed]').disabled=true;await t.tick(0);input.focus()
  const sel=()=>[...t.by('statusOptions').querySelectorAll('[aria-selected=true]')].map((b:any)=>b.textContent)
  assert.deepEqual(sel(),['作用中'])
  input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}))
  assert.equal(t.by('statusOptions').querySelector('.highlighted').textContent,'已放棄');assert.deepEqual(sel(),['作用中'])
  input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Enter',bubbles:true}));await t.tick(0)
  assert.deepEqual(sel(),['作用中','已放棄']);assert.equal(t.callsOf('view.query').length,count)
  input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await t.tick(0)
  assert.deepEqual(lastQuery(t).statuses,['active','abandoned']);assert.equal(input.value,'作用中 +1');assert.match(input.title,/已放棄/)
  input.focus();input.dispatchEvent(new t.win.Event('click'));input.value='不存在';input.dispatchEvent(new t.win.Event('input'));assert.equal(t.by('statusOptions').querySelectorAll('[role=option]').length,0)
  input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));assert.equal(input.value,'作用中 +1');assert.equal(input.getAttribute('aria-expanded'),'false')
 }finally{t.close()}
})
test('DOM all primary pickers share SVG, expanded, typed ticking, commit on Escape, clear and default behavior',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete()
  const fields=[['contextSearch','context','範例一','DEMO-001'],['repoSearch','repo','api','api'],['statusSearch','status','已完成','作用中 +1'],['person','creator','DOMAIN\\two','同名（DOMAIN\\two）']]
  for(const [inputId,selectId,term,text]of fields){
   const input=t.by(inputId),wrap=input.parentElement,toggle=wrap.querySelector('.combobtn:not(.clearbtn)'),clear=wrap.querySelector('.clearbtn')
   assert.equal(toggle.querySelector('svg path').getAttribute('d'),'M4 6l4 4 4-4');assert.equal(toggle.textContent,'')
   input.focus();input.dispatchEvent(new t.win.Event('click'));await t.tick(0)
   assert.equal(input.getAttribute('aria-expanded'),'true');assert.equal(toggle.getAttribute('aria-expanded'),'true');assert.equal(wrap.classList.contains('is-open'),true)
   const count=t.callsOf('view.query').length
   input.value=term;input.dispatchEvent(new t.win.Event('input'));await t.tick(0)
   input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Enter',bubbles:true}));await t.tick(0)
   assert.equal(t.callsOf('view.query').length,count);assert.equal(input.getAttribute('aria-expanded'),'true')
   input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await t.tick(0)
   assert.equal(t.callsOf('view.query').length,count+1)
   assert.equal(input.value.includes(text),true,input.value);assert.equal(clear.hidden,false)
   assert.equal(input.getAttribute('aria-expanded'),'false');assert.equal(toggle.getAttribute('aria-expanded'),'false')
   input.dispatchEvent(new t.win.Event('click'));input.value='未選取的文字';input.dispatchEvent(new t.win.Event('input'))
   input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));assert.equal(input.value.includes(text),true)
   clear.click();await t.tick(0);assert.equal(clear.hidden,true)
   const defaults:any={context:['range:all'],repo:[],status:['active'],creator:[]};assert.deepEqual(chosen(t,selectId),defaults[selectId])
  }
  const q=lastQuery(t);assert.deepEqual([q.projects,q.repos,q.statuses,q.creators],[[],[],['active'],[]])
 }finally{t.close()}
})
test('DOM secondary pickers use shared SVG/keyboard handling and synchronize Disabled without opening',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete();const requests=t.callsOf('view.query').length
  for(const id of ['sort','pageSize','bot','cacheMode']){
   const select=t.by(id),input=t.by(id+'Search'),wrap=input.parentElement,toggle=wrap.querySelector('.combobtn:not(.clearbtn)')
   assert.equal(select.hidden,true);assert.equal(input.readOnly,true);assert.equal(toggle.querySelector('svg path').getAttribute('d'),'M4 6l4 4 4-4')
   input.focus();input.dispatchEvent(new t.win.Event('click'));assert.equal(toggle.getAttribute('aria-expanded'),'true')
   select.disabled=true;await t.tick(0);assert.equal(input.disabled,true);assert.equal(toggle.disabled,true);assert.equal(toggle.getAttribute('aria-expanded'),'false')
   select.disabled=false;await t.tick(0);assert.equal(input.disabled,false)
  }
  assert.equal(t.callsOf('view.query').length,requests)
  const size=t.by('pageSizeSearch');size.focus();size.dispatchEvent(new t.win.Event('click'));size.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));size.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Enter',bubbles:true}));await t.tick(0)
  assert.equal(t.by('pageSize').value,'50');assert.equal(t.callsOf('view.page').at(-1)?.input.page.pageSize,50)
  t.by('groupBtn').click();assert.equal(t.by('groupBtn').getAttribute('aria-expanded'),'true');assert.equal(t.by('groupBtn').querySelector('.chevron path').getAttribute('d'),'M4 6l4 4 4-4')
 }finally{t.close()}
})

test('DOM clear resets query range, projects, repositories, statuses and creators in one action',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete();assert.equal(t.by('clearFilters').hidden,true)
  await choose(t,'context',['range:orca'])
  assert.equal(t.by('clearFilters').hidden,false)
  await choose(t,'status',['completed','abandoned'])
  t.by('clearFilters').click();await t.tick(0)
  const query=lastQuery(t)
  assert.equal(query.range,'all');assert.deepEqual([query.projects,query.repos,query.statuses,query.creators],[[],[],['active'],[]])
  assert.equal(t.by('clearFilters').hidden,true);assert.equal(t.by('contextSearch').value,'全部 TFS');assert.equal(t.by('statusSearch').value,'作用中')
 }finally{t.close()}
})
test('DOM Bot shortcut shows setup, chosen name and dispatch state without extra queries',async()=>{
 const t=await setup({introDismissed:true,bots:{ok:true,bots:[],selected:'',relay:{running:false}}})
 try{
  await t.complete();await t.tick(0);assert.equal(t.by('botSummary').textContent,'設定 Bot');assert.equal(t.by('botRelaySummary').textContent,'未設定')
  const queries=t.callsOf('view.query').length;t.by('botChip').click();await t.tick(0)
  assert.equal(t.by('botPanel').open,true);assert.equal(t.callsOf('view.query').length,queries)
  t.setBots({ok:true,bots:[{id:G(500),name:'審核專用 Bot',paused:false}],selected:G(500),relay:{running:false,pendingCreate:true}})
  t.by('reloadBots').click();await t.tick(0);await t.tick(0)
  // An unclear old relay record with no old request waiting is not a problem of the new dispatch.
  assert.equal(t.by('botSummary').textContent,'審核專用 Bot');assert.equal(t.by('botRelaySummary').textContent,'直接派送');assert.equal(t.by('botChip').classList.contains('attention'),false)
  assert.match(t.by('botChip').title,/全域預設審核 Bot：審核專用 Bot（綜合 PR 審核 · 直接派送）\n已關聯 1 個 Bot/)
  // Orca CLI without the needed features: said on the chip and in the card; never a fallback to the relay.
  const message='Orca CLI 缺少新版審核派送需要的功能：送出防重（--retry-request）。請更新 Orca（建議 1.4.305 以上）；TFS 查詢不受影響。'
  t.setComm({cli:{...t.getComm().cli,caps:{...t.getComm().cli.caps,ok:false,features:{...t.getComm().cli.caps.features,retryRequest:false},missing:['送出防重（--retry-request）'],message}}})
  t.by('commRecheck').click();await t.tick(0);await t.tick(0)
  assert.equal(t.callsOf('bot.cli').at(-1)!.input.force,true)
  assert.equal(t.by('botRelaySummary').textContent,'⚠ 無法派送');assert.equal(t.by('botChip').classList.contains('attention'),true)
  assert.equal(t.by('commIssue').hidden,false);assert.equal(t.by('commIssueText').textContent,message)
  assert.equal(t.by('commState').textContent,'無法派送')
  assert.equal([...t.by('commFeatures').querySelectorAll('li.off')].some((li:any)=>li.textContent.includes('--retry-request')),true)
  assert.equal(t.callsOf('relay.start').length,0)
 }finally{t.close()}
})

test('DOM Workspace icon reveals choices without API calls or collapsing Repository',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete();await t.emit('links.changed',{rows:[{id:'orca-1',name:'本機工作',state:'linked',link:{tfsProjectId:G(1),repoId:G(11)},workspaces:[{id:'w1',name:'main'},{id:'w2',name:'feature'}]}]})
  const action=t.by('rows').querySelector('.workspace-action'),toggle=action.querySelector('button'),select=action.querySelector('select'),group=action.closest('.group'),popup=action.querySelector('.workspace-popup')
  assert.equal(popup.hidden,true);const expanded=group.getAttribute('aria-expanded')
  toggle.click();assert.equal(popup.hidden,false);assert.equal(t.callsOf('links.open').length,0);assert.equal(group.getAttribute('aria-expanded'),expanded)
  select.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));assert.equal(popup.hidden,true)
  toggle.click();select.value='w2';select.dispatchEvent(new t.win.Event('change',{bubbles:true}));await t.tick(0)
  assert.equal(t.callsOf('links.open').length,1);assert.equal(t.callsOf('links.open')[0].input.workspaceId,'w2');assert.equal(popup.hidden,true)
 }finally{t.close()}
})

test('Workspace popup escapes the group stack, searches exact workspace options, and closes with Escape/outside/scroll and stays positioned on resize',async()=>{
 const t=await setup({introDismissed:true})
 try {
  await t.complete();await t.emit('links.changed',{rows:[{id:'orca-1',name:'DEMO',state:'linked',link:{tfsProjectId:G(1),repoId:G(11)},workspaces:[{id:'w1',name:'main'},{id:'w2',name:'feature'}]}]})
  const action=t.by('rows').querySelector('.workspace-action'),toggle=action.querySelector('button'),popup=action.querySelector('.workspace-popup'),input=popup.querySelector('input'),group=action.closest('.group')
  const initial=group.getAttribute('aria-expanded'),queries=t.callsOf('view.query').length
  toggle.click()
  assert.equal(popup.parentElement,t.by('app'),'overlay is outside all sticky group stacking contexts')
  assert.equal(toggle.getAttribute('aria-controls'),popup.id)
  assert.equal(input.getAttribute('aria-expanded'),'true')
  assert.deepEqual([...popup.querySelectorAll('[role=option]')].map((o:any)=>o.textContent),['開啟 Workspace…','main','feature'])
  input.value='feature';input.dispatchEvent(new t.win.Event('input'))
  assert.deepEqual([...popup.querySelectorAll('[role=option]')].map((o:any)=>o.textContent),['feature'])
  input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))
  assert.equal(popup.hidden,true);assert.equal(t.win.document.activeElement,toggle)
  for(const event of ['pointerdown','scroll']){
   toggle.click();assert.equal(popup.hidden,false)
   t.win.document.dispatchEvent(new t.win.Event(event,{bubbles:true}))
   assert.equal(popup.hidden,true);assert.equal(popup.parentElement,action)
  }
  toggle.click();t.win.dispatchEvent(new t.win.Event('resize'))
  assert.equal(popup.hidden,false);assert.ok(parseFloat(popup.style.left)>=8)
  input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))
  assert.equal(group.getAttribute('aria-expanded'),initial)
  assert.equal(t.callsOf('links.open').length,0);assert.equal(t.callsOf('view.query').length,queries)
 } finally {t.close()}
})

test('Workspace overlay closes in one Escape and selects only the intended workspace',async()=>{
 const t=await setup({introDismissed:true})
 try {
  await t.complete();await t.emit('links.changed',{rows:[{id:'orca-1',name:'DEMO',state:'linked',link:{tfsProjectId:G(1),repoId:G(11)},workspaces:[{id:'w1',name:'main'},{id:'w2',name:'feature'}]}]})
  const action=t.by('rows').querySelector('.workspace-action'),toggle=action.querySelector('button'),popup=action.querySelector('.workspace-popup'),input=popup.querySelector('input')
  toggle.click();assert.equal(popup.hidden,false);assert.equal(popup.parentElement,t.by('app'))
  input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));assert.equal(popup.hidden,true)
  toggle.click();input.value='feature';input.dispatchEvent(new t.win.Event('input'))
  input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));await t.tick(0)
  assert.equal(t.callsOf('links.open').length,1)
  assert.deepEqual({...t.callsOf('links.open')[0].input},{workspaceId:'w2',tfsProjectId:G(1),repoId:G(11)})
  assert.equal(popup.hidden,true);assert.equal(action.querySelector('select').disabled,false)
  assert.equal(action.querySelector('select').value,'')
 } finally {t.close()}
})

test('Workspace popup cleans up when its header is replaced, and open failures remain visible',async()=>{
 const t=await setup({introDismissed:true})
 try {
  await t.complete();const rows=[{id:'orca-1',name:'DEMO',state:'linked',link:{tfsProjectId:G(1),repoId:G(11)},workspaces:[{id:'w1',name:'main'}]}]
  await t.emit('links.changed',{rows})
  let action=t.by('rows').querySelector('.workspace-action'),popup=action.querySelector('.workspace-popup')
  action.querySelector('button').click();assert.equal(popup.parentElement,t.by('app'))
  await t.emit('links.changed',{rows:[{...rows[0],name:'DEMO renamed'}]})
  assert.equal(popup.hidden,true);assert.equal(t.by('app').querySelector(':scope>.workspace-popup'),null)
  action=t.by('rows').querySelector('.workspace-action');popup=action.querySelector('.workspace-popup')
  t.state.workspaceOpenError='Workspace is unavailable'
  action.querySelector('button').click();popup.querySelectorAll('[role=option]')[1].click();await t.tick(0)
  assert.equal(popup.hidden,true);assert.equal(action.querySelector('select').disabled,false)
  assert.match(t.by('rangeWarning').textContent,/Workspace is unavailable/)
  assert.equal(t.by('rangeWarning').hidden,false)
 } finally {t.close()}
})

test('DOM SWR: cached rows show at once, the complete result patches the same elements and keeps focus',async()=>{
 const t=await setup()
 try{
  assert.equal(t.callsOf('view.query').length,1)
  assert.equal(t.by('count').textContent.includes('快取，同步中'),true)
  assert.equal(t.by('listPane').classList.contains('loading'),true)
  const firstEl=[...t.by('rows').querySelectorAll('article')].find((a:any)=>a.textContent.includes('PR 標題 1'))
  t.by('search').focus()
  t.state.rows[1]={...t.state.rows[1],title:'已改名 2'}
  await t.complete()
  const sameEl=[...t.by('rows').querySelectorAll('article')].find((a:any)=>a.textContent.includes('PR 標題 1'))
  assert.equal(sameEl,firstEl,'unchanged row element reused')
  assert.equal(t.by('rows').textContent.includes('已改名 2'),true)
  assert.equal(t.win.document.activeElement,t.by('search'))
  assert.equal(t.by('listPane').classList.contains('loading'),false)
  assert.equal(t.by('syncText').textContent,'已同步')
  assert.equal(t.by('lastSync').textContent.startsWith('最後成功同步'),true)
  assert.equal(t.by('statAll').textContent,'3');assert.equal(t.by('statReview').textContent,'1')
  // Project → repository headers carry counts of the whole query; TFS state and draft are separate badges.
  assert.equal(t.by('rows').querySelector('.group.lv-project .gcount').textContent,'3')
  assert.equal(t.by('rows').querySelector('.group.lv-project .grepos').textContent,'2 個存放庫')
  assert.equal(t.by('rows').querySelector('.group.lv-repo .gcount').textContent,'2')
  assert.equal(t.by('rows').querySelector('.group.lv-repo .gpath').textContent,'DEMO-001 /')
  assert.equal(t.by('rows').textContent.includes('草稿'),true)
 }finally{t.close()}
})

test('DOM v0.4.0：三種查詢範圍、快速切換、保存設定及只在 Workspace 模式回應切換',async()=>{
 const t=await setup()
 try{
  assert.equal(t.by('queryRange').value,'all')
  for(const value of ['orca','workspace','orca']){t.by('queryRange').value=value;t.by('queryRange').dispatchEvent(new t.win.Event('change'));await t.tick(0)}
  assert.equal(t.callsOf('view.query').at(-1)?.input.query.range,'orca')
  assert.equal(t.callsOf('view.release').length>=3,true)
  const count=t.callsOf('view.query').length
  await t.emit('links.workspaceChanged',{});await t.tick(0)
  assert.equal(t.callsOf('view.query').length,count)
  t.by('queryRange').value='workspace';t.by('queryRange').dispatchEvent(new t.win.Event('change'));await t.tick(0)
  await t.emit('links.workspaceChanged',{});await t.tick(0)
  assert.equal(t.callsOf('view.query').length,count+2)
  await new Promise(r=>setTimeout(r,350));assert.equal(t.storage.get('prefs').range,'workspace')
  t.by('browseAll').click();await t.tick(0)
  assert.equal(t.callsOf('view.query').at(-1)?.input.query.range,'all')
 }finally{t.close()}
})

test('DOM v0.4.1 unified context: one range or several projects, never both; repositories narrow to the chosen projects',async()=>{
 const t=await setup({introDismissed:true,storedPrefs:{favorites:[G(1)]},projects:THREE})
 try{
  await t.complete()
  const context=t.by('context')
  assert.equal(context.querySelector('optgroup').label,'★ 收藏')
  for(const range of ['orca','workspace','all']){
   await choose(t,'context',['range:'+range]);await t.complete()
   assert.equal(lastQuery(t).range,range)
   assert.equal(t.callsOf('meta.repos').at(-1)?.input.range,range)
  }
  await choose(t,'context',['project:'+G(2),'project:'+G(1)])
  assert.deepEqual(lastQuery(t).projects,[G(1),G(2)]);assert.equal(lastQuery(t).range,'all')
  await choose(t,'repo',[G(1)+'/'+G(12),G(2)+'/'+G(21)])
  assert.deepEqual(lastQuery(t).repos,[G(12),G(21)])
  assert.deepEqual(chosen(t,'context'),['project:'+G(1),'project:'+G(2)])
  assert.equal(t.by('contextSearch').value,'DEMO-001 +1');assert.match(t.by('contextSearch').title,/DEMO-002 · 範例二/)
  assert.equal(t.by('repoSearch').value,'DEMO-001 / api +1')
  // Choosing a range again clears the projects: a range and chosen projects never form one condition.
  await choose(t,'context',['range:all'])
  assert.deepEqual(lastQuery(t).projects,[]);assert.deepEqual(chosen(t,'context'),['range:all']);assert.deepEqual(lastQuery(t).repos,[G(12),G(21)])
  // A different range starts over without projects or repositories.
  // Every project of the range ticked is the range itself (same result, no project condition).
  await choose(t,'context',['project:'+G(1),'project:'+G(2),'project:'+G(3)])
  assert.deepEqual(lastQuery(t).projects,[]);assert.deepEqual(chosen(t,'context'),['range:all']);assert.equal(t.by('contextSearch').value,'全部 TFS')
  await choose(t,'context',['range:orca'])
  assert.deepEqual([lastQuery(t).range,lastQuery(t).projects,lastQuery(t).repos],['orca',[],[]])
 }finally{t.close()}
})
test('DOM v0.4.1 management replaces content and returns without changing query, page options or collapsed DOM',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete()
  t.by('search').value='保留搜尋';t.by('search').dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Enter'}));await t.tick(0);await t.complete()
  t.by('rows').querySelector('.group').click();await t.tick(0)
  const rows=t.by('rows').firstChild,queries=t.callsOf('view.query').length,pageCalls=t.callsOf('view.page').length
  t.by('settingsBtn').click();await t.tick(0)
  assert.equal(t.by('management').hidden,false);assert.equal(t.by('layout').classList.contains('page-hidden'),true)
  t.win.document.querySelector('[data-settings="linksPanel"]').click();await t.tick(0)
  t.by('pageBack').click();await t.tick(0)
  assert.equal(t.by('search').value,'保留搜尋');assert.equal(t.by('rows').firstChild,rows)
  assert.equal(t.callsOf('view.query').length,queries);assert.equal(t.callsOf('view.page').length,pageCalls)
  assert.equal(t.by('layout').classList.contains('page-hidden'),false);assert.equal(t.win.document.activeElement,t.by('settingsBtn'))
 }finally{t.close()}
})

test('DOM v0.4.1 associations use read-only summaries, search, edit/cancel/save and a secondary unlink menu',async()=>{
 const t=await setup({introDismissed:true,links:[{id:'orca-1',name:'範例工作',hostId:'local',state:'linked',link:{tfsProjectId:G(1),repoId:G(11),source:'manual'},workspaces:[{id:'ws-1',name:'main'}]},{id:'orca-2',name:'失效工作',hostId:'local',state:'invalid',link:{tfsProjectId:G(2),repoId:G(21),source:'manual'},workspaces:[]}]})
 try{
  await t.complete();t.by('settingsBtn').click();t.win.document.querySelector('[data-settings="linksPanel"]').click();await t.tick(0)
  let row=t.by('linksRows').firstChild
  assert.equal(row.querySelector('.row').hidden,true);assert.equal(row.querySelector('.linksummary').textContent,'DEMO-001 / web')
  assert.equal(t.by('linksRows').lastChild.classList.contains('state-invalid'),true)
  t.by('linksSearch').value='失效';t.by('linksSearch').dispatchEvent(new t.win.Event('input'));assert.equal(row.hidden,true)
  t.by('linksSearch').value='';t.by('linksSearch').dispatchEvent(new t.win.Event('input'))
  t.buttons(row,'修改')[0].click();assert.equal(row.querySelector('.row').hidden,false)
  t.buttons(row,'取消')[0].click();assert.equal(row.querySelector('.row').hidden,true)
  t.buttons(row,'修改')[0].click();row.querySelectorAll('.row select')[1].value=G(12);t.buttons(row,'儲存關聯')[0].click();await t.tick(0)
  assert.equal(t.callsOf('links.set').at(-1)?.input.repoId,G(12))
  row=t.by('linksRows').firstChild;assert.equal(row.querySelector('.row').hidden,true);assert.equal(row.querySelector('.linksummary').textContent,'DEMO-001 / api')
  t.buttons(row,'解除')[0].click();await t.tick(0)
  assert.equal(t.callsOf('links.set').at(-1)?.input.repoId,'');assert.equal(t.by('linksRows').firstChild.classList.contains('state-unlinked'),true)
  t.by('redetect').click();await t.tick(0);assert.equal(t.callsOf('links.list').at(-1)?.input.force,true)
 }finally{t.close()}
})

test('首次設定：完成狀態儲存失敗仍可關閉、告知未保存，不阻止查詢',async()=>{
 const t=await setup({introWriteFails:true})
 try{
  t.by('helpBtn').click();t.by('replayIntro').click();await t.tick(0)
  t.by('dismissIntro').click();await t.tick(0)
  assert.equal(t.by('onboarding').hidden,true)
  assert.equal(t.by('errorText').textContent.includes('無法儲存'),true)
  assert.equal(t.callsOf('view.query').length,1)
 }finally{t.close()}
})

test('內建說明：精確編號與關鍵字範例由使用者觸發，Escape 回到說明按鈕',async()=>{
 const t=await setup({introDismissed:true})
 try{
  t.by('helpBtn').click();await t.tick(0)
  assert.equal(t.by('helpBtn').getAttribute('aria-expanded'),'true')
  t.win.document.querySelector('[data-search-example="#12345"]').click();await t.tick(0)
  assert.equal(t.callsOf('view.query').at(-1)?.input.query.text,'#12345')
  assert.equal(t.callsOf('dispatch.send').length,0)
  t.by('helpBtn').click();await t.tick(0)
  t.win.document.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
  assert.equal(t.by('helpPanel').open,false);assert.equal(t.win.document.activeElement,t.by('helpBtn'))
  t.win.document.querySelector('[data-guide="performance"]').click();await t.tick(0)
  assert.equal(t.by('settingsPanel').open,true)
  assert.equal(t.by('cacheModeHint').textContent.includes('適合大多數人'),true)
  t.by('cacheMode').value='low';t.by('cacheMode').dispatchEvent(new t.win.Event('change'))
  assert.equal(t.by('cacheModeHint').textContent.includes('查詢可能較慢'),true)
 }finally{t.close()}
})

test('Bot 與舊版中繼：只在舊請求等待時顯示，異常給復原入口，Bot 讀取失敗不冒充未設定',async()=>{
 const t=await setup({bots:{ok:false,bots:[],selected:'',error:{message:'讀取失敗'},relay:{running:false,pendingCreate:true}}})
 try{
  await t.tick(0)
  assert.equal(t.by('botIssueText').textContent.includes('無法讀取 Bot'),true)
  assert.equal(t.by('botGuide').classList.contains('attention'),false);assert.equal(t.by('botState').textContent,'讀取失敗')
  // No old request waits: the transition section stays hidden.
  assert.equal(t.by('legacyRelay').hidden,true)
  t.setComm({cli:{...t.getComm().cli,legacy:{pending:2,keys:['a','b']}}})
  t.by('commRecheck').click();await t.tick(0);await t.tick(0)
  assert.equal(t.by('legacyRelay').hidden,false);assert.match(t.by('legacyRelayText').textContent,/還有 2 筆舊版（中繼）送出的請求.*不會轉換或重新派送/)
  assert.equal(t.by('relayIssue').hidden,false);assert.equal(t.by('relayReset').hidden,false)
  assert.equal(t.callsOf('view.query').length,1)
  t.by('relayRecheck').click();await t.tick(0);assert.equal(t.callsOf('relay.status').length,1)
  t.setBots({ok:true,bots:[{id:G(500),name:'審核',paused:false}],selected:G(500),relay:{running:false}})
  t.by('reloadBots').click();await t.tick(0)
  assert.equal(t.by('relayIssue').hidden,true);assert.equal(t.by('relayStatus').textContent,'中繼未啟動')
  assert.equal(t.by('botIssue').hidden,true)
  // Ended after an idle hour: its terminal is still recorded, but this is normal.
  t.setBots({ok:true,bots:[{id:G(500),name:'審核',paused:false}],selected:G(500),relay:{running:false,idle:true,terminal:{handle:'term_x'}}})
  t.by('reloadBots').click();await t.tick(0);await t.tick(0)
  assert.equal(t.by('relayIssue').hidden,true);assert.equal(t.by('relayStatus').textContent,'中繼閒置已結束')
  assert.equal(t.by('botRelaySummary').textContent.includes('⚠'),false)
  t.setBots({ok:true,bots:[{id:G(500),name:'審核',paused:false}],selected:G(500),relay:{running:false,terminal:{handle:'term_x'}}})
  t.by('reloadBots').click();await t.tick(0);await t.tick(0)
  assert.equal(t.by('relayIssue').hidden,false);assert.equal(t.by('botRelaySummary').textContent,'直接派送 · ⚠ 舊中繼')
 }finally{t.close()}
})

test('圖示操作均具繁體中文 Tooltip 與無障礙名稱',async()=>{
 const t=await setup()
 try{
  for(const b of t.win.document.querySelectorAll('button.icon,button.combobtn,#viewMode button,#advToggle,#groupBtn')){
   assert.equal(!!b.title,true);assert.equal(!!b.getAttribute('aria-label'),true)
  }
 }finally{t.close()}
})

test('Bot 可讀取但舊中繼建立不明時，不顯示 Bot 讀取失敗；沒有舊請求時不打擾',async()=>{
 const t=await setup({bots:{ok:true,bots:[{id:G(500),name:'審核',paused:false}],selected:G(500),relay:{running:false,pendingCreate:true}}})
 try{
  await t.tick(0);await t.tick(0)
  assert.equal(t.by('botIssue').hidden,true)
  assert.equal(t.by('relayIssueText').textContent.includes('建立結果不明'),true)
  assert.equal(t.by('legacyRelay').hidden,true);assert.equal(t.by('botChip').classList.contains('attention'),false)
  t.setComm({cli:{...t.getComm().cli,legacy:{pending:1,keys:['a']}}})
  t.by('reloadBots').click();await t.tick(0);await t.tick(0)
  assert.equal(t.by('legacyRelay').hidden,false);assert.equal(t.by('relayReset').hidden,false);assert.equal(t.by('botChip').classList.contains('attention'),true)
  t.setBots({ok:true,bots:[{id:G(500),name:'審核',paused:false}],selected:G(500),relay:{running:true}})
  t.by('reloadBots').click();await t.tick(0);await t.tick(0)
  assert.equal(t.by('relayIssue').hidden,true)
  assert.equal(t.by('botChip').classList.contains('attention'),false)
 }finally{t.close()}
})
test('DOM: failures keep rows and say so; events of older queries are ignored',async()=>{
 const t=await setup()
 try{
  await t.complete()
  const old=t.state.lastRequest
  t.by('search').value='x';t.by('search').dispatchEvent(new t.win.Event('input'));await t.tick(350)
  assert.notEqual(t.state.lastRequest,old)
  await t.emit('view.changed',{requestId:old,state:'error',error:'stale'})
  assert.equal(t.by('error').hidden,true)
  t.state.viewState='error';t.state.error='HTTP 403'
  await t.complete()
  assert.equal(t.by('rows').textContent.includes('PR 標題 1'),true)
  assert.equal(t.by('error').hidden,false);assert.equal(t.by('errorText').textContent,'HTTP 403')
  assert.equal(t.by('sync').classList.contains('error'),true)
  t.state.viewState='partial';t.state.stats={...t.state.stats,state:'partial'}
  await t.complete()
  assert.equal(t.by('errorTitle').textContent.includes('部分專案'),true)
  assert.equal(t.by('statAll').textContent,'≥3')
  t.state.viewState='complete';t.state.rows=[]
  await t.complete()
  assert.equal(t.by('rows').textContent.includes('TFS 最新資料中沒有符合條件的 PR'),true)
 }finally{t.close()}
})
test('DOM: an empty cache says it is still asking TFS, never "no PRs"',async()=>{
 const t=await setup()
 try{
  t.state.rows=[]
  t.by('refresh').click();await t.tick(0)
  assert.equal(t.callsOf('view.query').at(-1)!.input.force,true)
  assert.equal(t.by('rows').textContent.includes('正在向 TFS 查詢'),true)
 }finally{t.close()}
})
test('DOM: stats switch scope; projects, repositories, favorites and clearing filters',async()=>{
 const t=await setup({projects:THREE})
 try{
  await t.complete()
  await choose(t,'status',['completed'])
  t.win.document.querySelector('[data-scope=review]').click();await t.tick(0)
  let q=lastQuery(t)
  assert.equal(q.scope,'review');assert.deepEqual(q.statuses,['completed'])
  assert.equal(t.by('context').querySelectorAll('option[value^="project:"]').length,3)
  await choose(t,'context',['project:'+G(1)])
  assert.deepEqual(lastQuery(t).projects,[G(1)])
  assert.equal(t.by('repo').disabled,false);assert.equal(t.by('repo').options.length,2)
  await choose(t,'repo',[G(1)+'/'+G(12)])
  assert.deepEqual(lastQuery(t).repos,[G(12)])
  assert.equal(t.by('favorite').disabled,false);t.by('favorite').click();await t.tick(0)
  assert.equal(t.by('context').querySelector('optgroup').label,'★ 收藏')
  // Several projects: the star is inactive with a hint; favourites stay as they are.
  await choose(t,'context',['project:'+G(1),'project:'+G(2)])
  const fav=t.by('favorite');assert.equal(fav.getAttribute('aria-disabled'),'true');assert.match(fav.title,/單一專案/)
  fav.click();await t.tick(0);assert.deepEqual(lastQuery(t).repos,[G(12)])
  // Unticking the project of a chosen repository drops that repository.
  await choose(t,'context',['project:'+G(2)])
  assert.deepEqual(lastQuery(t).repos,[]);assert.equal(fav.getAttribute('aria-disabled'),null);assert.equal(fav.textContent,'☆')
  await new Promise(r=>setTimeout(r,350))
  const saved=t.storage.get('prefs');assert.deepEqual(saved.favorites,[G(1)]);assert.deepEqual(saved.projects,[G(2)]);assert.deepEqual(saved.statuses,['completed']);assert.equal(saved.version,3)
  assert.equal(saved.project,G(2));assert.equal(saved.status,'completed')
  t.by('search').value='abc';t.by('clearFilters').click();await t.tick(0)
  q=lastQuery(t)
  assert.deepEqual([q.text,q.projects,q.repos,q.scope,q.statuses,q.creators],['',[],[],'all',['active'],[]])
 }finally{t.close()}
})
test('DOM v0.3.1: with all projects the repository menu is grouped by project; repositories of several projects are chosen by id',async()=>{
 const t=await setup()
 try{
  await t.complete()
  assert.equal(t.by('clearFilters').hidden,true)
  const groups=[...t.by('repo').querySelectorAll('optgroup')].map((g:any)=>[g.label,g.querySelectorAll('option').length])
  assert.equal(JSON.stringify(groups),JSON.stringify([['DEMO-001 · 範例一',2],['DEMO-002 · 範例二',1]]))
  // Two repositories named web: told apart by project, never by name.
  const webs=[...t.by('repo').querySelectorAll('option')].filter((o:any)=>o.textContent==='web').map((o:any)=>o.value)
  assert.equal(JSON.stringify(webs),JSON.stringify([G(1)+'/'+G(11),G(2)+'/'+G(21)]))
  await choose(t,'repo',[G(2)+'/'+G(21),G(1)+'/'+G(11)])
  const q=lastQuery(t)
  assert.deepEqual(q.repos,[G(11),G(21)]);assert.deepEqual(q.projects,[])
  assert.deepEqual(chosen(t,'repo'),[G(1)+'/'+G(11),G(2)+'/'+G(21)]);assert.equal(t.by('repoSearch').value,'DEMO-001 / web +1')
  assert.match(t.by('repoSearch').title,/DEMO-002 · 範例二 \/ web/)
  assert.equal(t.by('clearFilters').hidden,false)
  // Sorting by last activity with rows still unread is marked as an estimate.
  t.state.activityMissing=1
  t.by('sort').value='updated-desc';t.by('sort').dispatchEvent(new t.win.Event('change'));await t.tick(0)
  await t.complete();await t.tick(0)
  assert.equal(t.by('estimate').hidden,false);assert.match(t.by('activityHint').textContent,/估算排序/)
  t.state.activityMissing=0;await t.complete();await t.tick(0)
  assert.equal(t.by('estimate').hidden,true)
 }finally{t.close()}
})
test('DOM: grouping, collapse, view modes, sort and page size; preferences persist',async()=>{
 const t=await setup({storedPrefs:{viewMode:'table',pageSize:50,sort:'nope'}})
 try{
  await t.complete()
  assert.equal(t.by('rows').querySelector('table.prs')!==null,true)
  assert.equal(t.callsOf('view.query')[0].input.page.pageSize,50)
  assert.equal(t.by('sort').value,'created-desc')
  // A repository and a project collapse on their own; the state is remembered in preferences.
  const repoHead=t.by('rows').querySelector('.group.lv-repo');repoHead.click();await t.tick(0)
  assert.equal(JSON.stringify(t.callsOf('view.page').at(-1)!.input.page.collapsed),JSON.stringify(['r:'+G(1)+'/'+G(11)]))
  assert.equal(t.by('rows').querySelectorAll('tr.prrow').length,1)
  const projHead=t.by('rows').querySelector('.group.lv-project');projHead.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true}));await t.tick(0)
  assert.equal(t.callsOf('view.page').at(-1)!.input.page.collapsed.length,2)
  assert.equal(t.by('rows').querySelectorAll('tr.prrow').length,0)
  t.by('groupBtn').click();assert.equal(t.by('groupMenu').hidden,false)
  t.by('expandAll').click();await t.tick(0)
  assert.equal(t.callsOf('view.page').at(-1)!.input.page.collapsed.length,0);assert.equal(t.by('groupMenu').hidden,true)
  t.by('collapseAll').click();await t.tick(0)
  assert.equal(t.callsOf('view.page').at(-1)!.input.page.collapsed.length,3)
  await new Promise(r=>setTimeout(r,350));assert.equal(t.storage.get('prefs').collapsed.length,3)
  t.by('expandAll').click();await t.tick(0)
  t.win.document.querySelector('[data-view=detail]').click();await t.tick(0)
  assert.equal(t.by('rows').querySelector('table.prs'),null)
  assert.equal(t.by('rows').querySelector('article.detailmode')!==null,true)
  assert.equal(t.by('rows').textContent.includes('f1 → main'),true)
  t.win.document.querySelector('[data-group=project]').click();await t.tick(0)
  assert.equal(t.callsOf('view.page').at(-1)!.input.page.groupMode,'project')
  assert.equal(t.by('rows').querySelector('article .meta .loc').textContent,'web')
  t.win.document.querySelector('[data-group=none]').click();await t.tick(0)
  assert.equal(t.callsOf('view.page').at(-1)!.input.page.groupMode,'none')
  assert.equal(t.by('groupLabel').textContent,'混合清單')
  assert.equal(t.by('rows').querySelector('article .meta .loc').textContent,'DEMO-001 / web')
  t.by('sort').value='created-asc';t.by('sort').dispatchEvent(new t.win.Event('change'));await t.tick(0)
  assert.deepEqual([t.callsOf('view.page').at(-1)!.input.page.sort,t.callsOf('view.page').at(-1)!.input.page.desc],['created',false])
  t.by('pageSize').value='100';t.by('pageSize').dispatchEvent(new t.win.Event('change'));await t.tick(0)
  assert.equal(t.callsOf('view.page').at(-1)!.input.page.pageSize,100)
  await new Promise(r=>setTimeout(r,350))
  const saved=t.storage.get('prefs');assert.deepEqual([saved.viewMode,saved.groupMode,saved.sort,saved.pageSize],['detail','none','created-asc',100])
  t.by('resetPrefs').click();await t.tick(0)
  assert.equal(t.storage.get('prefs').viewMode,'compact')
  assert.equal(t.by('viewMode').querySelector('[aria-pressed=true]').dataset.view,'compact')
 }finally{t.close()}
})
test('DOM: detail loads fresh data and shows TFS text as text only',async()=>{
 const t=await setup()
 try{
  t.state.rows[0]={...t.state.rows[0],title:'<img src=x onerror="window.pwned=1">標題'}
  await t.complete()
  const title=t.by('rows').querySelector('.title');title.click();await t.tick(0)
  assert.equal(t.by('detail').hidden,false)
  assert.equal(t.callsOf('pr.detail').length,1)
  assert.equal(t.by('detailContent').querySelector('img'),null);assert.equal(t.by('rows').querySelector('img'),null)
  assert.equal(t.win.pwned,undefined)
  const reviewer=[...t.by('detailContent').querySelectorAll('.reviewers li')].find((li:any)=>li.textContent.includes('陳美玲')) as any
  assert.equal(reviewer.querySelector('.rtag.req')?.textContent,'必要')
  assert.equal(t.by('detailContent').textContent.includes('已核准'),true)
  assert.equal(t.by('detailContent').querySelector('textarea').value.endsWith(' 請審核'),true)
  assert.equal(t.by('rows').querySelector('article.selected')!==null,true)
  t.by('closeDetail').click();assert.equal(t.by('detail').hidden,true)
 }finally{t.close()}
})
test('DOM copy reports success only when the worker confirmed it, otherwise shows a selected manual box',async()=>{
 const t=await setup()
 try{
  await t.complete()
  let button=t.by('rows').querySelector('button[aria-label^="複製審核訊息"]')
  button.click();await t.tick(0)
  assert.equal(button.classList.contains('copied'),true);assert.equal(button.getAttribute('aria-label'),'已複製')
  assert.equal(t.by('copyStatus').textContent.startsWith('已複製：'),true)
  t.setClipboard({copied:false,reason:'系統剪貼簿寫入失敗'})
  button=[...t.by('rows').querySelectorAll('article')].find((a:any)=>a.textContent.includes('PR 標題 1')).querySelector('button.copybtn');button.click();await t.tick(0)
  const manual=t.by('rows').querySelector('.manual textarea')
  assert.equal(manual.value,t.state.rows[0].web+' 請審核')
  assert.equal(t.by('rows').textContent.includes('未複製'),true)
 }finally{t.close()}
})
test('DOM send to Bot: confirmation, Bot state apart from TFS state, delivered is not reviewed, new commit flagged',async()=>{
 const t=await setup()
 try{
  await t.complete()
  const key=t.state.rows[0].key
  t.sendReplies.push({state:'confirm',reasons:['Bot 已有 1 個「PR 1 Code Review」chat'],entry:null})
  t.sendReplies.push({state:'accepted',entry:{prKey:key,state:'accepted',botName:'PR 審核',at:'2026-12-04T10:00:00Z',messageId:'msg_1',chatId:'c1',sha:'b'.repeat(40),replies:[]}})
  t.buttons(t.by('rows'),'送審')[0].click();await t.tick(0)
  assert.equal(JSON.stringify(t.callsOf('dispatch.send')[0].input),JSON.stringify({key,botId:G(500),manual:false,confirm:false,settingsRev:1}))
  assert.equal(t.by('rows').textContent.includes('Bot 已有 1 個'),true)
  t.buttons(t.by('rows'),'仍要送出')[0].click();await t.tick(0)
  assert.equal(t.callsOf('dispatch.send')[1].input.confirm,true)
  const text=t.by('rows').textContent
  // The list shows the review summary: delivered, never a pass. The SHA sent is not the SHA reviewed, so an older send
  // SHA alone never claims "版本已更新" (stage 3: only reviewed SHAs decide the version).
  assert.equal(t.by('rows').querySelector('.badge.review.rv-delivered')?.textContent,'已送達');assert.equal(t.by('rows').querySelector('.sicon[role=img][aria-label="作用中"]')!==null,true)
  assert.equal(/審核通過/.test(text),false)
  assert.equal(/審核完成/.test(text),false)
  t.by('rows').querySelector('.title').click();await t.tick(0)
  assert.equal(t.by('detailContent').textContent.includes('不代表審核已完成'),true)
 }finally{t.close()}
})
test('DOM v0.9.0 send-time STATUS conflict: keep the first result and continue (primary) or a new chat; the choice is sent as chat',async()=>{
 const t=await setup()
 try{
  await t.complete()
  const key=t.state.rows[0].key,prev='00000000-0000-4000-8000-0000000000aa'
  const confirm=()=>({state:'confirm',reasons:['原審核 Chat 的前次審核（請求 '+prev+'）出現不一致的最終結果，需要確認；確認前不會接續派送。請到審核 Chat 查看後選擇「確認採用第一個結果並接續」（後續結果保留在歷程），或選擇建立新 Chat。'],entry:null,chat:{reuse:false,block:'previous_conflict',previousRequestId:prev},
   chatChoices:[{chat:'keep_first',label:'確認採用第一個結果並接續',hint:'採用第一個結果再接續'},{chat:'new',label:'建立新 Chat 審核',hint:'另外建立新的審核 Chat'}]})
  const ok={state:'accepted',keptFirst:prev,chat:{reuse:true,chatId:'c1',count:2,limit:5},entry:{prKey:key,state:'accepted',botName:'PR 審核',at:'2026-12-04T10:00:00Z',chatId:'c1',sha:'b'.repeat(40),replies:[]}}
  t.sendReplies.push(confirm(),ok)
  t.buttons(t.by('rows'),'送審')[0].click();await t.tick(0)
  assert.equal(t.by('rows').textContent.includes('確認採用第一個結果並接續'),true)
  const keep=t.buttons(t.by('rows'),'確認採用第一個結果並接續')[0],fresh=t.buttons(t.by('rows'),'建立新 Chat 審核')[0]
  assert.ok(keep&&fresh,'both choices offered');assert.equal(keep.classList.contains('primary'),true);assert.equal(fresh.classList.contains('primary'),false)
  assert.equal(t.buttons(t.by('rows'),'仍要送出').length,0,'no plain resend that would skip the decision')
  assert.equal(t.buttons(t.by('rows'),'取消').length>0,true)
  keep.click();await t.tick(0)
  const sent=t.callsOf('dispatch.send')[1].input
  assert.equal(sent.chat,'keep_first');assert.equal(sent.confirm,true)
  assert.equal(t.by('rows').textContent.includes('確認採用第一個結果並接續'),false,'the question is gone once sent')
  // The other choice: a new chat.
  t.sendReplies.push(confirm(),{...ok,keptFirst:undefined,chat:{reuse:false,reason:'user_new'}})
  t.buttons(t.by('rows'),'送審')[0].click();await t.tick(0)
  const again=t.buttons(t.by('rows'),'建立新 Chat 審核')[0]
  assert.ok(again,'new-chat choice offered again');again.click();await t.tick(0);assert.equal(t.callsOf('dispatch.send').at(-1).input.chat,'new')
 }finally{t.close()}
})
test('DOM Home progress keeps polling after acknowledgement and shows the later final reply',async()=>{
 const t=await setup({virtualTimers:true})
 try{
  await t.complete()
  const key=t.state.rows[0].key,requestId='home-request'
  const entry:any={prKey:key,requestId,botId:G(500),botName:'PR 審核',state:'accepted',chatMode:'home',chatId:'home1',at:new Date().toISOString(),sha:t.state.rows[0].sourceCommit,replies:[{id:'ack',requestId,phase:'accepted',body:'Home 已接單，準備交辦'}]}
  t.setDispatch({[key]:entry});t.sendReplies.push({state:'accepted',entry})
  t.buttons(t.by('rows'),'送審')[0].click();await t.tick(0)
  assert.equal(t.by('rows').querySelector('.badge.review')?.textContent,'已送達')
  const before=t.callsOf('dispatch.status').length
  t.setDispatch({[key]:{...entry,replies:[...entry.replies,{id:'done',requestId,phase:'completed',body:'子代理審核完成，結論已發布到 PR'}]}})
  await t.tick(20001)
  assert.equal(t.callsOf('dispatch.status').length>before,true)
  // A completed reply without the SOUL's conclusion line is not a pass: "結論未取得".
  assert.equal(t.by('rows').querySelector('.badge.review')?.textContent,'結論未取得');assert.equal(/審核通過/.test(t.by('rows').textContent),false)
  t.by('rows').querySelector('.title').click();await t.tick(0)
  assert.equal(t.by('detailContent').textContent.includes('子代理審核完成，結論已發布到 PR'),true)
  assert.equal(t.buttons(t.by('detailContent'),'開啟 Bot Home Chat').length,1)
  const after=t.callsOf('dispatch.status').length
  await t.tick(20001)
  assert.equal(t.callsOf('dispatch.status').length,after)
 }finally{t.close()}
})

test('DOM switching Bots clears pending confirmation and does not reuse another Bot delivery button',async()=>{
 const t=await setup({bots:{ok:true,bots:[{id:G(500),name:'原 Bot',paused:false},{id:G(501),name:'另一個 Bot',paused:false}],selected:G(500)}})
 try{
  await t.complete()
  const key=t.state.rows[0].key
  t.sendReplies.push({state:'accepted',entry:{prKey:key,botId:G(500),botName:'原 Bot',state:'accepted',at:'2026-12-04T10:00:00Z',sha:t.state.rows[0].sourceCommit,replies:[]}})
  t.buttons(t.by('rows'),'送審')[0].click();await t.tick(0)
  const first=()=>t.by('rows').querySelector('button[data-send="'+key+'"]')
  assert.equal(first().title.includes('已送達'),true)
  t.by('bot').value=G(501);t.by('bot').dispatchEvent(new t.win.Event('change'));await t.tick(0)
  assert.equal(first().textContent,'送審')
  t.sendReplies.push({state:'confirm',reasons:['另一個 Bot 已送過'],entry:null})
  first().click();await t.tick(0)
  assert.equal(first().textContent,'待確認')
  t.by('bot').value=G(500);t.by('bot').dispatchEvent(new t.win.Event('change'));await t.tick(0)
  assert.equal(first().title.includes('已送達'),true)
  assert.equal(t.by('rows').textContent.includes('另一個 Bot 已送過'),false)
 }finally{t.close()}
})

test('DOM send button: busy at once and disabled, then delivered or failed from the real result only',async()=>{
 const t=await setup()
 try{
  await t.complete()
  const key=t.state.rows[0].key,sendBtn=()=>t.by('rows').querySelector('[data-send="'+key+'"]')
  let finish:(v:any)=>void=()=>{}
  t.sendReplies.push(new Promise(r=>{finish=r}))
  sendBtn().click();await t.tick(0)
  // Immediate feedback: the same press cannot be repeated while the worker is still working.
  assert.equal(sendBtn().textContent,'送出中…');assert.equal(sendBtn().disabled,true);assert.equal(sendBtn().getAttribute('aria-busy'),'true')
  sendBtn().click();await t.tick(0)
  assert.equal(t.callsOf('dispatch.send').length,1)
  finish({state:'error',error:{code:'relay_timeout',message:'中繼 terminal 已建立，但 20 秒內沒有啟動訊號。未送出'}});await t.tick(0)
  assert.equal(sendBtn().textContent,'重送');assert.equal(sendBtn().disabled,false);assert.equal(sendBtn().classList.contains('is-bad'),true)
  assert.match(sendBtn().title,/20 秒內沒有啟動訊號/)
  t.sendReplies.push({state:'accepted',entry:{prKey:key,state:'accepted',botName:'PR 審核',at:'2026-12-04T10:00:00Z',messageId:'msg_1',chatId:'c1',sha:t.state.rows[0].sourceCommit,replies:[]}})
  sendBtn().click();await t.tick(0)
  // Delivered means Orca accepted it for the Bot; the button never claims the review is done.
  assert.equal(sendBtn().textContent,'已送達');assert.equal(sendBtn().classList.contains('is-ok'),true)
  assert.match(sendBtn().title,/不代表審核完成/)
 }finally{t.close()}
})
test('DOM combobox keyboard ticks exact identities (same names apart); IME does not issue intermediate searches',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete()
  const search=t.by('search'),initial=t.callsOf('view.query').length
  search.dispatchEvent(new t.win.CompositionEvent('compositionstart'))
  search.value='中文';search.dispatchEvent(new t.win.Event('input'));await t.tick(1000)
  assert.equal(t.callsOf('view.query').length,initial)
  search.dispatchEvent(new t.win.CompositionEvent('compositionend'));await t.tick(350)
  assert.equal(t.callsOf('view.query').length,initial+1)
  const p=t.by('person');p.dispatchEvent(new t.win.Event('focus'));await t.tick(0)
  // IME inside the picker: no tick while composing.
  p.dispatchEvent(new t.win.CompositionEvent('compositionstart'));p.value='同';p.dispatchEvent(new t.win.Event('input'))
  p.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Enter',bubbles:true,isComposing:true}));p.dispatchEvent(new t.win.CompositionEvent('compositionend'))
  assert.equal(t.by('people').querySelectorAll('[aria-selected=true]').length,0)
  p.value='domain';p.dispatchEvent(new t.win.Event('input'))
  p.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}))
  p.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Enter',bubbles:true}));await t.tick(0)
  assert.equal(t.callsOf('view.query').length,initial+1)
  p.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await t.tick(0)
  assert.deepEqual(lastQuery(t).creators,[G(102)])
  p.dispatchEvent(new t.win.Event('focus'))
  assert.equal(t.by('people').querySelectorAll('[role=option]').length,2)
  assert.equal(t.by('people').querySelector('.checked').textContent,'同名（DOMAIN\\two）')
  p.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true}));p.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Enter',bubbles:true}));p.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await t.tick(0)
  // Both people of a complete list ticked: every creator, i.e. no creator condition.
  assert.deepEqual(lastQuery(t).creators,[]);assert.equal(p.value,'全部建立者');assert.equal(t.by('personClear').hidden,true)
  await choose(t,'creator',[G(101)])
  assert.deepEqual(lastQuery(t).creators,[G(101)]);assert.equal(p.value,'同名（DOMAIN\\one）')
  assert.match(t.by('resultScope').textContent,/建立者：同名（DOMAIN\\one）/)
  t.by('personClear').click();await t.tick(0)
  assert.deepEqual(lastQuery(t).creators,[])
 }finally{t.close()}
})
test('DOM diagnostics, cache clearing and panel release',async()=>{
 const t=await setup()
 try{
  await t.complete()
  t.by('diagnostics').click();await t.tick(0)
  assert.equal(t.by('diagList').textContent.includes('3 / 500 筆'),true)
  assert.equal(t.by('diagList').textContent.includes('p95 20 ms'),true)
  t.by('clearCache').click();await t.tick(0)
  assert.equal(t.callsOf('cache.clear').length,1)
  t.by('cacheMode').value='low';t.by('cacheMode').dispatchEvent(new t.win.Event('change'));await new Promise(r=>setTimeout(r,350))
  assert.equal(t.storage.get('prefs').cacheMode,'low')
  t.win.dispatchEvent(new t.win.Event('pagehide'));await t.tick(0)
  assert.equal(t.callsOf('view.release').length,1)
 }finally{t.close()}
})
test('reconcile keeps elements of unchanged keys and skips identical signatures',()=>{
  const dom=new JSDOM('<div id=c></div>'),doc=dom.window.document,c=doc.getElementById('c')!
  let drawn=0
  const run=(items:any[])=>(helpers.reconcile as any)(c,items,(i:any)=>i.k,()=>doc.createElement('p'),(el:any,i:any)=>{drawn++;el.textContent=i.v},(i:any)=>i.v)
  run([{k:'a',v:'1'},{k:'b',v:'2'}]);const a=c.children[0]
  const r=run([{k:'b',v:'2'},{k:'a',v:'1'},{k:'c',v:'3'}])
  assert.equal(c.children[1],a);assert.deepEqual(r,{created:1,updated:0,removed:0});assert.equal(drawn,3)
  run([{k:'c',v:'x'}]);assert.equal(c.children.length,1);assert.equal(c.textContent,'x')
  dom.window.close()
})


test('DOM role shortcuts preserve every other query field and summarize the effective query', async () => {
 const t=await setup({introDismissed:true})
 try {
  await t.complete()
  await choose(t,'context',['project:'+G(1)])
  await choose(t,'repo',[G(1)+'/'+G(12)])
  t.by('person').focus();await t.tick(0)
  await choose(t,'creator',[G(102)])
  t.by('search').value='feature'
  for(const status of ['all','completed','abandoned','active']) {
   t.by('status').value=status;t.by('status').dispatchEvent(new t.win.Event('change'));await t.tick(0)
   const before=t.callsOf('view.query').at(-1)!.input.query
   for(const role of ['mine','review','all']) {
    t.win.document.querySelector('[data-scope='+role+']').click();await t.tick(0)
    const after=t.callsOf('view.query').at(-1)!.input.query
    assert.deepEqual({...after,scope:before.scope},{...before})
    assert.equal(after.scope,role)
    const text=t.by('resultScope').textContent
    assert.match(text,/Project：DEMO-001/);assert.match(text,/Repository：api/)
    assert.match(text,/建立者：同名/);assert.match(text,/角色：/);assert.match(text,/PR 狀態：/)
    assert.match(text,/上方統計：目前條件下各角色的筆數/)
   }
  }
  t.state.rows=[];t.win.document.querySelector('[data-scope=review]').click()
  t.by('status').value='completed';t.by('status').dispatchEvent(new t.win.Event('change'));await t.tick(0);await t.complete()
  assert.match(t.by('rows').textContent,/待我審核僅適用作用中且非草稿/)
 } finally {t.close()}
})

test('DOM late query replies and events cannot overwrite a newer role or status', async () => {
 const t=await setup({introDismissed:true})
 try {
  await t.complete();t.state.holdQuery=true
  t.by('status').value='all';t.by('status').dispatchEvent(new t.win.Event('change'));await t.tick(0)
  const old=t.callsOf('view.query').at(-1)!.input.requestId
  t.by('status').value='abandoned';t.by('status').dispatchEvent(new t.win.Event('change'))
  t.win.document.querySelector('[data-scope=mine]').click();await t.tick(0);await t.complete()
  const text=t.by('resultScope').textContent,count=t.by('count').textContent
  t.state.releaseQuery();await t.tick(0)
  await t.emit('view.changed',{requestId:old,state:'error',error:'old query'})
  await t.emit('view.progress',{requestId:old,done:1,total:9,read:1115})
  assert.equal(t.by('resultScope').textContent,text);assert.equal(t.by('count').textContent,count)
  assert.match(text,/已放棄/);assert.match(text,/我建立的/);assert.equal(t.by('syncText').textContent,'已同步')
 } finally {t.close()}
})


test('DOM a delayed initial response cannot roll back a completed page of the same query', async () => {
 const t=await setup({introDismissed:true})
 try {
  await t.complete();t.state.holdQuery=true
  t.by('status').value='all';t.by('status').dispatchEvent(new t.win.Event('change'));await t.tick(0)
  await t.complete();assert.equal(t.by('syncText').textContent,'已同步')
  t.state.releaseQuery();await t.tick(0)
  assert.equal(t.by('syncText').textContent,'已同步')
  assert.equal(t.by('rows').getAttribute('aria-busy'),'false')
 } finally {t.close()}
})


test('DOM: 30 PRs stay at 25/5 per page through project/repository collapse, expand-all and view changes',async()=>{
 const t=await setup({introDismissed:true})
 try {
  t.state.realPaging=true
  t.state.rows=Array.from({length:30},(_,i)=>t.row(i+1,i<20?{}:{repoId:G(12),repo:'api',key:'c|'+G(1)+'|'+G(12)+'|'+(i+1)}))
  await t.complete()
  const info=()=>t.win.document.querySelector('.pager.bottom .pageInfo').textContent
  const rowKeys=()=>[...t.by('rows').querySelectorAll('article.pr')].map((el:any)=>el.dataset.key)
  const queries=t.callsOf('view.query').length,firstKeys=rowKeys()
  assert.equal(firstKeys.length,25);assert.equal(info(),'第 1 / 2 頁 · 本頁 25 筆 · 共 30 筆')
  t.by('rows').querySelector('.group.lv-project').click();await t.tick(0)
  assert.equal(rowKeys().length,0)
  assert.equal(info(),'第 1 / 2 頁 · 本頁 25 筆 · 共 30 筆')
  assert.equal(t.win.document.querySelector('[data-page=next]').disabled,false)
  t.win.document.querySelector('[data-page=next]').click();await t.tick(0)
  assert.equal(info(),'第 2 / 2 頁 · 本頁 5 筆 · 共 30 筆')
  assert.equal(t.callsOf('view.page').at(-1)!.input.page.page,1)
  assert.match(t.by('rows').querySelector('.group').textContent,/續/)
  t.by('rows').querySelector('.group.lv-project').click();await t.tick(0)
  const secondKeys=rowKeys();assert.equal(secondKeys.length,5)
  assert.ok(secondKeys.every((k:string)=>!firstKeys.includes(k)))
  t.by('rows').querySelector('.group.lv-repo').click();await t.tick(0)
  assert.equal(rowKeys().length,0);assert.equal(info(),'第 2 / 2 頁 · 本頁 5 筆 · 共 30 筆')
  t.by('collapseAll').click();await t.tick(0)
  assert.equal(t.callsOf('view.page').at(-1)!.input.page.page,1)
  assert.equal(info(),'第 2 / 2 頁 · 本頁 5 筆 · 共 30 筆')
  t.by('expandAll').click();await t.tick(0)
  assert.deepEqual(rowKeys(),secondKeys)
  for(const view of ['table','detail','compact']) {
   t.win.document.querySelector('[data-view='+view+']').click();await t.tick(0)
   assert.equal(info(),'第 2 / 2 頁 · 本頁 5 筆 · 共 30 筆')
   assert.equal(t.callsOf('view.page').at(-1)!.input.page.page,1)
  }
  t.win.document.querySelector('[data-page=prev]').click();await t.tick(0)
  assert.deepEqual(rowKeys(),firstKeys)
  assert.equal(info(),'第 1 / 2 頁 · 本頁 25 筆 · 共 30 筆')
  assert.equal(t.callsOf('view.query').length,queries,'collapse, paging and views must not start a new TFS query')
 } finally {t.close()}
})
test('DOM review chat: reminder note, Bot 回報逾時, late real result and one list re-read after the single-PR refresh',async()=>{
 const t=await setup({virtualTimers:true})
 try{
  await t.complete()
  const key=t.state.rows[0].key,requestId='review-request',at=new Date().toISOString()
  const base:any={prKey:key,requestId,botId:G(500),botName:'PR 審核',state:'accepted',chatMode:'review',chatId:G(700),at,sha:t.state.rows[0].sourceCommit}
  const reviewing=[{id:'ack',requestId,phase:'accepted',body:'已接單'},{id:'rv',requestId,phase:'reviewing',chatId:G(700),body:'審核 chat 已建立'}]
  const entry:any={...base,replies:reviewing}
  t.setDispatch({[key]:entry});t.sendReplies.push({state:'accepted',entry})
  t.buttons(t.by('rows'),'送審')[0].click();await t.tick(0)
  assert.equal(t.by('rows').querySelector('.badge.review')?.textContent,'審核中')
  // The list badge links straight to the review chat without opening the PR detail.
  const link=t.by('rows').querySelector('button.badge.chatlink')
  assert.ok(link,'the review badge is a chat link once the record has a chat');assert.equal(link.getAttribute('aria-label').includes('開啟審核 chat'),true)
  const details=t.callsOf('pr.detail').length
  link.click();await t.tick(0)
  assert.equal(JSON.stringify(t.callsOf('dispatch.openChat').map(c=>c.input)),JSON.stringify([{key,botId:entry.botId}]))
  assert.equal(t.callsOf('pr.detail').length,details)
  t.setDispatch({[key]:{...entry,watch:{state:'ended',alerts:1,lastAlertAt:at,lastAlertKind:'ended',timedOutAt:null},replies:[...reviewing,{id:'system-timeout-'+requestId,requestId,phase:'failed',system:'timeout',body:'Bot 回報逾時：提醒後 60 分鐘仍沒有最終結果。'}]}})
  await t.tick(20001)
  const text=t.by('rows').textContent
  // The relay's timeout is "審核未完成" (not a code result); the list no longer shows reply counts.
  assert.equal(t.by('rows').querySelector('.badge.review')?.textContent,'審核未完成');assert.equal(text.includes('需要修正'),false)
  assert.equal(text.includes('回覆'),false)
  t.by('rows').querySelector('.title').click();await t.tick(0)
  assert.equal(t.by('detailContent').textContent.includes('提醒 Home Chat 追問'),true)
  assert.equal(t.buttons(t.by('detailContent'),'開啟審核 chat').length,1)
  // The late real result replaces the timeout; the worker re-read that one PR, so the panel re-reads its page once.
  const pages=t.callsOf('view.page').length
  t.setDispatch({[key]:{...entry,refreshedFor:requestId,replies:[...reviewing,{id:'system-timeout-'+requestId,requestId,phase:'failed',system:'timeout',body:'逾時'},{id:'late',requestId,phase:'completed',body:'審核未通過，結論已發布'}]}})
  await t.tick(20001)
  assert.equal(t.by('rows').querySelector('.badge.review')?.textContent,'需要修正') // the late real conclusion replaces the timeout; no reliable count, so no number
  assert.equal(t.callsOf('view.page').length>pages,true)
  const after=t.callsOf('dispatch.status').length
  await t.tick(20001)
  assert.equal(t.callsOf('dispatch.status').length,after) // final: polling stops
 }finally{t.close()}
})

test('DOM Orca too old: one popup, a note in the Bot settings and the Bot chip; TFS list still works',async()=>{
 const message='Orca 版本過低（目前 1.4.250），不支援審核 chat 狀態查詢（agent read），無法送 Bot 審核。請更新 Orca（建議 1.4.293 以上）；TFS 查詢不受影響。'
 const t=await setup({orca:{version:'1.4.250',ok:false,tested:false,min:'1.4.293',missing:['x'],message}})
 try{
  await t.complete();await t.tick(0)
  assert.equal(t.by('orcaAlert').hidden,false);assert.equal(t.by('orcaAlertText').textContent,message) // stays after the list loads
  t.by('orcaAlertClose').click();assert.equal(t.by('orcaAlert').hidden,true)
  assert.equal(t.by('orcaIssue').hidden,false);assert.equal(t.by('orcaIssueText').textContent,message)
  assert.equal(t.by('botChip').classList.contains('attention'),true)
  assert.equal(t.by('rows').querySelectorAll('article').length>0,true)
 }finally{t.close()}
})
test('DOM Orca capable but untested: a quiet note only, no popup',async()=>{
 const t=await setup({orca:{version:'1.4.280',ok:true,tested:false,min:'1.4.293',missing:[],message:''}})
 try{
  await t.complete();await t.tick(0)
  assert.equal(t.by('orcaIssue').hidden,false);assert.equal(t.by('orcaIssueText').textContent.includes('1.4.280'),true)
  assert.equal(t.by('orcaAlert').hidden,true)
 }finally{t.close()}
})

// v0.4.5 regression: Bot status queries. An older, slower answer must never replace newer data or re-arm polling
// for keys the list no longer shows, and a list that became empty must stop the pending poll.
test('DOM Bot status: a slower older answer never overwrites a newer entry or re-arms the old poll',async()=>{
 const t=await setup({virtualTimers:true})
 try{
  const key=t.state.rows[0].key,oldId='old-request',newId='new-request'
  const older:any={prKey:key,requestId:oldId,botId:G(500),botName:'PR 審核',state:'accepted',chatMode:'review',chatId:G(700),at:'2026-12-01T00:00:00.000Z',updatedAt:'2026-12-01T01:00:00.000Z',sha:t.state.rows[0].sourceCommit,replies:[{id:'d',requestId:oldId,phase:'completed',body:'舊審核完成'}]}
  const newer:any={prKey:key,requestId:newId,botId:G(500),botName:'PR 審核',state:'accepted',chatMode:'review',chatId:G(701),at:new Date().toISOString(),updatedAt:new Date().toISOString(),sha:t.state.rows[0].sourceCommit,replies:[{id:'rv',requestId:newId,phase:'reviewing',chatId:G(701),body:'審核中'}]}
  // The first status query of the page is slow and was read before the new send; the send's own query answers at once.
  // Later queries stay pending, so nothing hides a stale overwrite by immediately reading again.
  let release:(v:any)=>void=()=>{},n=0
  t.setStatusHook((_input:any)=>{n++;return n===1?new Promise(r=>{release=r}):n===2?{[key]:newer}:new Promise(()=>{})})
  await t.complete()
  t.sendReplies.push({state:'accepted',entry:newer})
  t.buttons(t.by('rows'),'送審')[0].click();await t.tick(0)
  assert.equal(t.by('rows').querySelector('.badge.review')?.textContent,'審核中')
  release({[key]:older});await t.tick(0)
  assert.equal(t.by('rows').querySelector('.badge.review')?.textContent,'審核中','the older answer must not replace the newer entry')
  // Polling continues for the newer, unfinished request only once per interval (the stale answer adds no second timer).
  const before=t.callsOf('dispatch.status').length
  await t.tick(20001)
  assert.equal(t.callsOf('dispatch.status').length,before+1)
 }finally{t.close()}
})
test('DOM Bot status: a list that becomes empty stops the pending poll; an answer that arrives afterwards is ignored',async()=>{
 const t=await setup({virtualTimers:true})
 try{
  const key=t.state.rows[0].key,requestId='review-request'
  const entry:any={prKey:key,requestId,botId:G(500),botName:'PR 審核',state:'accepted',chatMode:'review',chatId:G(700),at:new Date().toISOString(),updatedAt:new Date().toISOString(),sha:t.state.rows[0].sourceCommit,replies:[{id:'rv',requestId,phase:'reviewing',chatId:G(700),body:'審核中'}]}
  t.setDispatch({[key]:entry})
  await t.complete();await t.tick(0)
  assert.equal(t.by('rows').querySelector('.badge.review')?.textContent,'審核中')
  // The next poll is slow; meanwhile the search leaves no rows.
  let release:(v:any)=>void=()=>{}
  t.setStatusHook(()=>new Promise(r=>{release=r}))
  await t.tick(20001)
  const polls=t.callsOf('dispatch.status').length
  t.state.rows=[];await t.complete();await t.tick(0)
  release({[key]:entry});await t.tick(0)
  t.setStatusHook(null)
  for(let i=0;i<3;i++)await t.tick(20001)
  assert.equal(t.callsOf('dispatch.status').length,polls,'no Bot status polling for rows that are no longer listed')
 }finally{t.close()}
})

// v0.4.6 repository colours: eight colours dealt round robin per project in the order repositories first appear,
// stored in the plugin's Orca storage and never re-dealt; on a page, neighbouring repository headers never share one.
const colours=(t:any)=>Object.fromEntries([...t.by('rows').querySelectorAll('.group.lv-repo')].map((g:any)=>[g.querySelector('.glabel').textContent,Number(g.dataset.color)]))
test('v0.4.6 repository colours: dealt in list order, persisted, kept through collapse, search, new repositories and restart',async()=>{
 const t=await setup({introDismissed:true,virtualTimers:true})
 try{
  await t.complete();await t.tick(300)
  assert.deepEqual(colours(t),{web:0,api:1})
  assert.deepEqual(t.storage.get('repoColors.v3'),{[G(1)]:{[G(11)]:0,[G(12)]:1}})
  assert.equal(t.callsOf('meta.repos').filter(c=>!('project' in c.input)).length,0,'no extra repository list read')
  const head=t.by('rows').querySelector('.group.lv-repo'),pr=t.by('rows').querySelector('.pr.d2')
  assert.equal(pr.classList.contains('rc'),true);assert.equal(pr.dataset.color,head.dataset.color)
  for(const k of ['bg-d','fg-d','body-d','bg-l','fg-l','body-l'])assert.match(head.style.getPropertyValue('--rc-'+k),/^#[0-9a-f]{6}$/)
  assert.equal(head.style.getPropertyValue('--rc-bg-d'),'#233b34')
  head.click();await t.tick(0);assert.deepEqual(colours(t),{web:0,api:1});head.click();await t.tick(0);assert.deepEqual(colours(t),{web:0,api:1})
  t.state.rows.unshift(t.row(9,{repoId:G(13),repo:'aaa',key:'c|'+G(1)+'|'+G(13)+'|9'}))
  t.by('search').value='x';t.by('search').dispatchEvent(new t.win.Event('input'));await t.tick(400);t.by('search').value='';t.by('search').dispatchEvent(new t.win.Event('input'));await t.tick(400)
  t.by('refresh').click();await t.tick(0);await t.complete();await t.tick(300)
  assert.deepEqual(colours(t),{aaa:2,web:0,api:1})
  assert.equal(t.storage.get('repoColors.v3')[G(1)][G(13)],2)
 }finally{t.close()}
 const r=await setup({introDismissed:true,storedRepoColors:{[G(1)]:{[G(11)]:5,[G(12)]:3}}})
 try{await r.complete();assert.deepEqual(colours(r),{web:5,api:3})}finally{r.close()}
})

test('v0.4.6 neighbouring repositories never share a colour on screen; collapsing keeps what is shown',async()=>{
 // Stored colours 0 and 0 (a project's 1st and 9th repository) end up next to each other after filtering.
 const t=await setup({introDismissed:true,virtualTimers:true,storedRepoColors:{[G(1)]:{[G(11)]:0,[G(12)]:0}}})
 try{
  await t.complete();await t.tick(300)
  assert.deepEqual(colours(t),{web:0,api:1})
  assert.deepEqual(t.storage.get('repoColors.v3')[G(1)],{[G(11)]:0,[G(12)]:0},'the stored colour is kept; only what is shown differs')
  const api=[...t.by('rows').querySelectorAll('.group.lv-repo')][1]
  api.click();await t.tick(0);assert.deepEqual(colours(t),{web:0,api:1});api.click();await t.tick(0);assert.deepEqual(colours(t),{web:0,api:1})
  const pr=[...t.by('rows').querySelectorAll('.pr.rc')].find((p:any)=>p.textContent.includes('PR 標題 2'));assert.equal(pr.dataset.color,'1')
 }finally{t.close()}
})

test('v0.4.6 earlier colour records (24 colours, complete-list deal) are dropped once and dealt again',async()=>{
 const t=await setup({introDismissed:true,virtualTimers:true,legacyStorage:{'repoColors.v1':{[G(1)]:{[G(11)]:17,[G(12)]:17}},'repoColors.v2':{[G(1)]:{[G(11)]:4,[G(12)]:4}}}})
 try{
  await t.complete();await t.tick(300)
  assert.equal(t.storage.get('repoColors.v1'),null);assert.equal(t.storage.get('repoColors.v2'),null)
  assert.deepEqual(colours(t),{web:0,api:1});assert.deepEqual(t.storage.get('repoColors.v3'),{[G(1)]:{[G(11)]:0,[G(12)]:1}})
 }finally{t.close()}
})

test('v0.4.6 PRs outside a repository group keep the neutral background',async()=>{
 const t=await setup({introDismissed:true,storedPrefs:{groupMode:'project'}})
 try{await t.complete();assert.equal(t.by('rows').querySelectorAll('.pr').length>0,true);assert.equal(t.by('rows').querySelectorAll('.pr.rc').length,0)}finally{t.close()}
})

test('v0.4.6 colour dealing: eight colours in order, round robin per project, kept once given',()=>{
 // On screen: equal neighbours get another colour, differing from both sides; a project header resets the run.
 const H=(r:string,level='repo',p='p')=>({level,projectId:p,repoId:r}),st:any={p:{a:0,b:0,c:1,d:3,e:3}},get=(p:string,r:string)=>st[p]?.[r]??0
 const shown=helpers.displayRepoColors([H('a'),H('b'),H('c'),H('d'),H('e'),H('','project','q'),H('a','repo','p')],get)
 assert.deepEqual([...shown.values()],[0,2,1,3,4,0].slice(0,shown.size))
 assert.equal(shown.get('p/b'),2,'differs from a (0) and from c (1)')
 const list=Array.from({length:10},(_,i)=>({projectId:'p',id:'r'+i}))
 const m:any={};assert.equal(helpers.dealRepoColors(m,list),true)
 assert.deepEqual(list.map(r=>m.p[r.id]),[0,1,2,3,4,5,6,7,0,1])
 for(let i=1;i<8;i++)assert.notEqual(m.p['r'+i],m.p['r'+(i-1)])
 assert.deepEqual(helpers.REPO_PALETTE.map((c:any)=>c[0]),['灰綠','灰紫','暗金','青藍','灰玫瑰','橄欖綠','靛藍','暖棕'])
 // A new repository sorted into the middle of the list does not move anyone.
 assert.equal(helpers.dealRepoColors(m,[list[0],{projectId:'p',id:'new'},...list.slice(1)]),true)
 assert.deepEqual(list.map(r=>m.p[r.id]),[0,1,2,3,4,5,6,7,0,1]);assert.equal(m.p.new,2)
 assert.equal(helpers.dealRepoColors(m,list),false)
 helpers.dealRepoColors(m,[{projectId:'q',id:'x'}]);assert.equal(m.q.x,0)
 assert.equal(helpers.repoShades(8).bgD,helpers.repoShades(0).bgD)
 const merged:any=helpers.mergeRepoColors({p:{a:0}},{p:{a:5,b:1}})
 assert.equal(merged.map.p.a,0);assert.equal(merged.map.p.b,1);assert.equal(merged.changed,true)
 assert.deepEqual(helpers.normalizeRepoColors({p:{a:1,b:8,c:-1,d:'x'},q:[]}),{p:{a:1}})
})


// ---- Stage 3: review badge and hover card from the structured review history -------------------------------------
const SHA='a'.repeat(40),NEW_SHA='b'.repeat(40),TGT='c'.repeat(40),BOT=G(500),WEB='https://tfs.example.com/pr/1'
const ROW={sourceCommit:SHA,targetCommit:TGT,web:WEB}
const ISSUES=[{severity:'critical',title:'SQL 注入'},{severity:'high',title:'權限檢查缺漏'},{severity:'low',title:'缺少單元測試'}]
const view=(extra:any={})=>({requestId:'r1',botId:BOT,botName:'PR 審核',prUrl:WEB,sentAt:'2026-12-08T01:00:00Z',updatedAt:'2026-12-08T02:01:00Z',dispatchState:'accepted',botState:'completed',timedOutAt:null,structured:true,conclusion:'changes',completedAt:'2026-12-08T02:00:00Z',resultReceivedAt:'2026-12-08T02:01:00Z',sentSourceSha:SHA,sentTargetSha:TGT,reviewedSourceSha:SHA,reviewedTargetSha:TGT,issues:ISSUES,counts:{critical:1,high:1,medium:0,low:1},total:3,limitations:[],unverified:null,failureReason:null,failureDetail:null,structuredError:null,versionState:'current',...extra})
const PASS={conclusion:'passed',issues:[],counts:{critical:0,high:0,medium:0,low:0},total:0}
const digest=(current:any,lastValid:any=current&&['passed','changes'].includes(current.conclusion)?current:null,extra:any={})=>({botId:BOT,prUrl:WEB,latest:{sourceSha:SHA,targetSha:TGT},current,lastValid,reviewCount:lastValid?1:0,...extra})
const record=(phase:string,body='',extra:any={})=>({requestId:'r1',botId:BOT,prUrl:WEB,state:'accepted',chatMode:'review',sha:SHA,targetSha:TGT,at:new Date().toISOString(),replies:phase?[{id:'x',requestId:'r1',phase,body,at:'2026-12-08T02:00:00Z'}]:[],...extra})

test('stage 3 summary: the structured result decides; counts, issues and version come from the history',()=>{
 const S=(e:any,d:any=null,row:any=ROW):any=>helpers.reviewSummary(e,row,d)
 const fix=S(record('completed','🔴 審核未通過'),digest(view()))
 assert.equal(fix.key,'changes');assert.equal(fix.label,'需要修正 · 3 項');assert.equal(fix.version,'current');assert.equal(fix.legacy,false)
 assert.deepEqual(fix.issues.map((i:any)=>i.severity),['critical','high','low'])
 // The structured result wins over the reply text, whichever way the text reads.
 assert.equal(S(record('completed','🟢 審核通過'),digest(view())).key,'changes')
 const pass=S(record('completed'),digest(view(PASS)))
 assert.equal(pass.key,'passed');assert.deepEqual(pass.counts,{critical:0,high:0,medium:0,low:0});assert.equal(pass.total,0);assert.equal(pass.note,'')
 // A pass whose issues the Bot could not list: no zeros are made up.
 const unlisted=S(record('completed'),digest(view({...PASS,issues:null,counts:null,total:null})))
 assert.equal(unlisted.key,'passed');assert.equal(unlisted.counts,null);assert.equal(unlisted.total,null);assert.equal(unlisted.note.includes('問題數量未知'),true)
 // A pass that lists issues is neither a pass nor zero issues.
 const bad=S(record('completed'),digest(view({conclusion:'inconsistent'})))
 assert.equal(bad.label,'結論未取得');assert.equal(bad.result,null);assert.equal(bad.total,3)
 // changes with an unknown total: no number.
 assert.equal(S(record('completed'),digest(view({issues:null,counts:null,total:null}))).label,'需要修正')
 // A broken v2 report keeps the known state.
 assert.equal(S(record('completed','🟢 審核通過'),digest(view({conclusion:null,issues:null,counts:null,total:null,structuredError:'invalid_report'}))).label,'結論未取得')
})

test('stage 3 summary: version from the reviewed SHAs only; Source or Target change makes it outdated',()=>{
 const S=(e:any,d:any=null,row:any=ROW):any=>helpers.reviewSummary(e,row,d)
 const target=S(record('completed'),digest(view({versionState:'outdated'})),{...ROW,targetCommit:'d'.repeat(40)})
 assert.equal(target.key,'outdated');assert.equal(target.label,'版本已更新');assert.equal(target.prior.key,'changes');assert.deepEqual(target.changed,{source:false,target:true})
 assert.equal(target.total,3,'the earlier result and its counts are kept, marked as not for the latest version')
 const source=S(record('completed'),digest(view({...PASS,versionState:'outdated'})),{...ROW,sourceCommit:NEW_SHA})
 assert.equal(source.key,'outdated');assert.equal(source.prior.key,'passed');assert.deepEqual(source.changed,{source:true,target:false})
 // Reviewed SHA unknown: never outdated or current, whatever the SHA the plugin sent.
 const unknown=S(record('completed'),digest(view({reviewedSourceSha:null,versionState:'unknown'})),{...ROW,sourceCommit:NEW_SHA})
 assert.equal(unknown.key,'changes');assert.equal(unknown.version,'unknown')
 // Legacy text result with an older sent SHA: still unknown, never "版本已更新".
 const legacy=S(record('completed','🟢 審核通過'),null,{...ROW,sourceCommit:NEW_SHA})
 assert.equal(legacy.key,'passed');assert.equal(legacy.version,'unknown')
})

test('stage 3 summary: a new task is never hidden by an older result; Bots, PRs and requests never mix',()=>{
 const S=(e:any,d:any=null,row:any=ROW):any=>helpers.reviewSummary(e,row,d)
 const older=view({requestId:'r0',...PASS}),now=new Date().toISOString()
 const running={...record('reviewing'),requestId:'r2',at:now,replies:[{id:'y',requestId:'r2',phase:'reviewing',body:'審核中',at:now}]}
 const r=S(running,digest(view({requestId:'r2',botState:'reviewing',conclusion:null,issues:null,counts:null,total:null,completedAt:null}),older))
 assert.equal(r.key,'reviewing');assert.equal(r.result,null);assert.equal(r.previous.requestId,'r0');assert.equal(r.total,null)
 // Sending, delivered and waiting never show the older pass either.
 assert.equal(S({...running,state:'sending',replies:[]},digest(null,older)).label,'送出中')
 assert.equal(S({...running,replies:[]},digest(null,older)).label,'已送達')
 // The current task failed: the failure is this task's; the older result stays apart.
 const failed=S({...running,replies:[{id:'f',requestId:'r2',phase:'failed',body:'x',at:now}]},digest(view({requestId:'r2',botState:'failed',conclusion:null,issues:null,counts:null,total:null,failureDetail:'PR 為草稿，無法審核'}),older))
 assert.equal(failed.key,'incomplete');assert.equal(failed.reason,'PR 為草稿，無法審核');assert.equal(failed.previous.requestId,'r0');assert.equal(failed.counts,null)
 // The history already holds this request's result while the dispatch record still says reviewing.
 assert.equal(S(running,digest(view({requestId:'r2'}),older)).key,'changes')
 // Another Bot's digest, another PR's digest, or another request's record: ignored.
 assert.equal(S(running,{...digest(view({requestId:'r2'})),botId:G(501)}).key,'reviewing')
 assert.equal(S(running,{...digest(view({requestId:'r2'})),prUrl:WEB+'0'}).key,'reviewing')
 const other=S(running,digest(view({requestId:'r9'}),null));assert.equal(other.key,'reviewing');assert.equal(other.result,null)
 assert.equal(S(running,digest(view({requestId:'r2',botId:G(501)}))).key,'reviewing')
})

test('stage 3 summary: history-only after a reinstall, legacy text, and unknown counts never 0',()=>{
 const S=(e:any,d:any=null,row:any=ROW):any=>helpers.reviewSummary(e,row,d)
 assert.equal(S(undefined).key,'none')
 // No ledger entry (plugin storage cleared): the durable history restores the result.
 const restored=S(undefined,digest(view()));assert.equal(restored.key,'changes');assert.equal(restored.label,'需要修正 · 3 項')
 // A history-only task that never finished a day ago is not "審核中" forever.
 assert.equal(S(undefined,digest(view({botState:'reviewing',conclusion:null,sentAt:'2026-01-01T00:00:00Z'}),null)).key,'incomplete')
 // Legacy text: a pass says nothing about counts; unlisted levels stay unknown.
 const pass=S(record('completed','🟢 審核通過\n已完成驗證'));assert.equal(pass.key,'passed');assert.equal(pass.counts,null);assert.equal(pass.total,null);assert.equal(pass.legacy,true)
 const fix=S(record('completed','# 🔴 審核未通過\n🔴 嚴重：1、🟠 高：2\n- 說明'))
 assert.equal(fix.label,'需要修正');assert.deepEqual(fix.counts,{critical:1,high:2,medium:null,low:null});assert.equal(fix.total,null)
 const all=S(record('completed','🔴 審核未通過\n嚴重：0、高：1、中：0、低：2'));assert.equal(all.label,'需要修正 · 3 項')
 for(const body of ['🔴 審核未通過\n🔴 嚴重：SQL 注入','🔴 審核未通過\n請見留言','🔴 審核未通過\n🔴 嚴重：1\n🔴 嚴重：2']){const s=S(record('completed',body));assert.equal(s.label,'需要修正');assert.equal(s.total,null);assert.equal(s.counts,null)}
 assert.equal(S(record('completed','審核完成，結論已發布')).label,'結論未取得')
 assert.equal(S(record('completed','⚪ 無法完成審核\n缺少建置工具')).key,'incomplete')
 const failed=S(record('failed','PR 為草稿，無法審核'));assert.equal(failed.key,'incomplete');assert.equal(failed.reason,'PR 為草稿，無法審核')
 assert.equal(S({...record(''),state:'failed',reason:'Bot 已暫停'}).key,'incomplete')
 assert.equal(S({...record(''),state:'sending'}).label,'送出中')
 const chatty=record('reviewing');chatty.replies.push(...Array.from({length:5},(_,i)=>({id:'n'+i,requestId:'r1',phase:'reviewing',body:'進度 '+i,at:''})))
 assert.equal(S(chatty).key,'reviewing')
})

/** A list whose first PR has a structured result restored from the history (no ledger entry: the badge is not a chat link). */
async function cardSetup(current:any,extra:any={}){
 const t=await setup({introDismissed:true,virtualTimers:true})
 const rows=t.state.rows,k0=rows[0].key
 for(const r of rows){r.sourceCommit=SHA;r.targetCommit=TGT}
 const d=(row:any,c:any)=>({...digest({...c,prUrl:row.web}),prUrl:row.web,...extra})
 t.setReviews({[k0]:d(rows[0],current),[rows[1].key]:d(rows[1],view({...PASS,requestId:'r5'}))})
 await t.complete();await t.tick(0)
 const badge=(k=k0)=>t.by('rows').querySelector('[data-review="'+k+'"]') as any
 const over=(el:any,related:any=null)=>el.dispatchEvent(new t.win.MouseEvent('mouseover',{bubbles:true,relatedTarget:related}))
 const out=(el:any,related:any)=>el.dispatchEvent(new t.win.MouseEvent('mouseout',{bubbles:true,relatedTarget:related}))
 return {t,k0,k1:rows[1].key,badge,over,out,tip:t.by('reviewTip') as any}
}

test('stage 3 card: conclusion, counts, sorted issues, SHAs, Bot and count; expanding past five; no request on hover',async()=>{
 const many=[...ISSUES,...['中1','中2','中3','中4'].map(title=>({severity:'medium',title}))]
 const c=await cardSetup(view({issues:[...many].sort((a,b)=>['critical','high','medium','low'].indexOf(a.severity)-['critical','high','medium','low'].indexOf(b.severity)),counts:{critical:1,high:1,medium:4,low:1},total:7,limitations:['未執行整合測試']}))
 const {t,badge,over,tip}=c
 try{
  assert.equal(badge().textContent,'需要修正 · 7 項');assert.equal(badge().getAttribute('title'),null,'no native tooltip')
  const calls=t.remoteCalls()
  over(badge());await t.tick(299);assert.equal(tip.hidden,true,'waits about 300 ms');await t.tick(1);assert.equal(tip.hidden,false)
  assert.equal(tip.getAttribute('role'),'dialog');assert.equal(tip.getAttribute('aria-modal'),'false');assert.equal(badge().getAttribute('aria-describedby'),'reviewTip')
  assert.deepEqual([...tip.querySelectorAll('.rt-cell b')].map((b:any)=>b.textContent),['1','1','4','1'])
  assert.equal(tip.textContent.includes('問題總數：7 項'),true);assert.equal(tip.textContent.includes('審核結論：🔴 審核未通過'),true)
  const items=()=>[...tip.querySelectorAll('.rt-issue-list li')].map((li:any)=>li.querySelector('.rt-lv').textContent+' '+li.querySelector('.rt-issue').textContent)
  assert.deepEqual(items(),['嚴重 SQL 注入','高 權限檢查缺漏','中 中1','中 中2','中 中3'])
  const more=tip.querySelector('.rt-more');assert.equal(more.textContent,'顯示其餘 2 項問題');assert.equal(more.getAttribute('aria-expanded'),'false')
  more.click();assert.equal(items().length,7);assert.equal(items().at(-1),'低 缺少單元測試');assert.equal(tip.querySelector('.rt-more').textContent,'收合問題摘要')
  tip.querySelector('.rt-more').click();assert.equal(items().length,5);assert.equal(tip.hidden,false)
  const sha=tip.querySelector('.rt-sha');assert.equal(sha.textContent,SHA.slice(0,8));assert.equal(sha.title,SHA)
  sha.click();assert.equal(sha.textContent,SHA);assert.equal(sha.classList.contains('full'),true)
  for(const text of ['PR 審核','最新版本（Source 與 Target 皆與最新相同）','累計審核','未驗證事項及審核限制','未執行整合測試','審核完成'])assert.equal(tip.textContent.includes(text),true,text)
  assert.equal(t.remoteCalls(),calls,'hovering, expanding and showing a SHA call neither TFS nor Orca')
 }finally{t.close()}
})

test('stage 3 card: stays while the pointer moves to it, closes 200 ms after leaving both, ESC and list scroll close it',async()=>{
 const {t,k1,badge,over,out,tip}=await cardSetup(view())
 try{
  over(badge());await t.tick(300);assert.equal(tip.hidden,false)
  // Badge → card (crossing the gap): never closes on the way.
  out(badge(),t.by('rows'));await t.tick(120);over(tip);await t.tick(500);assert.equal(tip.hidden,false,'pointer on the card')
  // Text inside the card can be selected; its own scrolling keeps it open.
  assert.notEqual(t.win.getComputedStyle(tip).userSelect,'none')
  tip.dispatchEvent(new t.win.Event('scroll'));await t.tick(300);assert.equal(tip.hidden,false)
  // Clicks inside the card never reach the PR row.
  let reached=0;t.by('rows').addEventListener('click',()=>reached++);t.win.document.addEventListener('click',()=>reached++)
  tip.querySelector('.rt-sha').click();assert.equal(reached,0)
  // Leaving both: closes after about 200 ms; coming back in time cancels.
  out(tip,t.win.document.body);await t.tick(150);over(badge());await t.tick(300);assert.equal(tip.hidden,false,'re-entering cancels the close')
  out(badge(),t.win.document.body);await t.tick(199);assert.equal(tip.hidden,false);await t.tick(1);assert.equal(tip.hidden,true)
  // One card at a time: the next badge replaces the content.
  over(badge());await t.tick(300);out(badge(),t.by('rows'));over(badge(k1));await t.tick(300)
  assert.equal(t.win.document.querySelectorAll('.reviewtip').length,1);assert.equal(tip.hidden,false);assert.equal(tip.textContent.includes('未發現需修正的問題'),true)
  assert.deepEqual([...tip.querySelectorAll('.rt-cell.zero')].length,4)
  // ESC closes at once, before anything else handles it.
  t.win.document.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));assert.equal(tip.hidden,true)
  // Scrolling the list moves the badge: the card closes safely.
  over(badge());await t.tick(300);assert.equal(tip.hidden,false)
  t.by('rows').dispatchEvent(new t.win.Event('scroll'));assert.equal(tip.hidden,true)
 }finally{t.close()}
})

test('stage 3 card: keyboard focus opens it, Tab enters it, ESC returns to the badge',async()=>{
 const {t,badge,tip}=await cardSetup(view({issues:[...ISSUES,...ISSUES,...ISSUES],total:9,counts:{critical:3,high:3,medium:0,low:3}}))
 try{
  const b=badge();assert.equal(b.tabIndex,0)
  b.focus();b.dispatchEvent(new t.win.FocusEvent('focusin',{bubbles:true}));await t.tick(300);assert.equal(tip.hidden,false)
  b.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true}))
  assert.equal(t.win.document.activeElement,tip.querySelector('.rt-more'),'Tab moves into the card')
  t.win.document.activeElement.click();assert.equal(tip.querySelectorAll('.rt-issue-list li').length,9);assert.equal(t.win.document.activeElement,tip.querySelector('.rt-more'))
  tip.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))
  assert.equal(tip.hidden,true);assert.equal(t.win.document.activeElement,b,'focus returns to the badge')
  b.dispatchEvent(new t.win.FocusEvent('focusin',{bubbles:true}));await t.tick(400);assert.equal(tip.hidden,true,'returning focus does not reopen it')
  // ArrowDown on the badge opens the card at once.
  b.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}));assert.equal(tip.hidden,false)
 }finally{t.close()}
})

test('stage 3 card: Bot text is shown as text only (no HTML, no script); failure, outdated and in-flight states',async()=>{
 const evil='<img src=x onerror="window.pwned=1"><script>window.pwned=2</script>'
 const {t,k0,badge,over,tip}=await cardSetup(view({issues:[{severity:'high',title:evil}],total:1,counts:{critical:0,high:1,medium:0,low:0},limitations:[evil]}))
 try{
  over(badge());await t.tick(300)
  assert.equal(tip.querySelector('img,script'),null);assert.equal(tip.textContent.includes(evil),true);assert.equal(t.win.pwned,undefined)
  over(badge());
  // Outdated: the earlier result stays, marked as not for the latest version, with the changed side named.
  t.setReviews({[k0]:{...digest(view({versionState:'outdated'})),prUrl:t.state.rows[0].web,current:view({versionState:'outdated',prUrl:t.state.rows[0].web})}})
  t.state.rows[0].targetCommit='d'.repeat(40)
  await t.complete();await t.tick(0)
  assert.equal(badge().textContent,'版本已更新');assert.equal(tip.hidden,false,'a redraw keeps the open card on the new badge')
  assert.equal(tip.textContent.includes('不適用於最新版本'),true);assert.equal(tip.textContent.includes('Target 已變更'),true);assert.equal(tip.textContent.includes('問題總數：3 項'),true)
  // A failed task: reason and times, no conclusion, no counts; the earlier valid result apart.
  const failed=view({requestId:'r7',botState:'failed',conclusion:null,issues:null,counts:null,total:null,completedAt:null,failureDetail:'缺少建置工具，無法完成驗證',prUrl:t.state.rows[0].web})
  t.setReviews({[k0]:{...digest(failed,view({...PASS,requestId:'r6',prUrl:t.state.rows[0].web})),prUrl:t.state.rows[0].web}})
  t.state.rows[0].targetCommit='e'.repeat(40)
  await t.complete();await t.tick(0)
  assert.equal(badge().textContent,'審核未完成')
  for(const text of ['原因：缺少建置工具，無法完成驗證','送審時間','結果時間','前次有效結果（不是本次結果）'])assert.equal(tip.textContent.includes(text),true,text)
  assert.equal(tip.querySelector('.rt-sev'),null);assert.equal(tip.textContent.includes('審核結論'),false)
 }finally{t.close()}
})

// ---- Stage 4: PR detail as a review information hub ----------------------------------------------------------------
const SECTIONS=['head','info','scale','ai','replies','history','reviewers','checks','workitems','threads','desc','message']
const openFirst=async(t:any)=>{t.by('rows').querySelector('.title').click();await t.tick(0);await t.tick(0)}
const sec=(t:any,k:string)=>t.by('detailContent').querySelector('.ds-'+k) as any
const toggle=(el:any,open=true)=>{el.open=open;el.dispatchEvent(new (el.ownerDocument.defaultView.Event)('toggle'))}

test('stage 4 detail: sections in order; extra parts fail on their own (no permission, unsupported, error) and never show 0',async()=>{
 const c=await cardSetup(view())
 const {t,badge,over,tip}=c
 try{
  t.setExtras({changes:{part:'changes',state:'forbidden',error:'沒有讀取權限',data:null},commits:{part:'commits',state:'unsupported',error:'此 TFS 版本或設定不支援',data:null},policies:{part:'policies',state:'error',error:'TFS HTTP 500',data:null},
   workItems:{part:'workItems',state:'complete',data:{total:1,items:[{id:77,title:'<b>結帳錯誤</b>',type:'Bug',state:'Active',readable:true,web:'https://tfs.example.com/tfs/DefaultCollection/DEMO-001/_workitems/edit/77'}]}},threads:{part:'threads',state:'complete',data:{total:5,open:2,resolved:3,other:0,system:4,deleted:1}}})
  await openFirst(t)
  assert.deepEqual([...t.by('detailContent').children].map((el:any)=>el.dataset.key),SECTIONS)
  assert.equal(t.callsOf('pr.extra').length,5);assert.equal(t.callsOf('reviewHistory.detail').length,1)
  const scale=sec(t,'scale').textContent
  assert.equal(scale.includes('變更檔案：沒有讀取權限'),true);assert.equal(scale.includes('Commit：此 TFS 版本或設定不支援'),true);assert.equal(/\b0 個/.test(scale),false)
  assert.equal(sec(t,'checks').textContent.includes('分支原則讀取失敗：TFS HTTP 500'),true)
  t.buttons(sec(t,'checks'),'重試')[0].click();await t.tick(0)
  assert.deepEqual({...t.callsOf('pr.extra').at(-1)?.input},{key:t.state.rows[0].key,part:'policies',force:true})
  // Basic information and the AI result are there regardless.
  assert.equal(sec(t,'head').querySelector('.dnum').textContent,'#1');assert.equal(sec(t,'info').textContent.includes('王小明'),true)
  const ai=sec(t,'ai')
  assert.equal(ai.querySelector('.rt-title').textContent,'AI 審核 · 需要修正 · 3 項');assert.equal(ai.textContent.includes('審核結論：🔴 審核未通過'),true)
  assert.deepEqual([...ai.querySelectorAll('.rt-issue')].map((e:any)=>e.textContent),['SQL 注入','權限檢查缺漏','缺少單元測試'])
  // The same summary in the list badge, the hover card and the detail.
  over(badge());await t.tick(300)
  assert.equal(tip.querySelector('.rt-title').textContent,ai.querySelector('.rt-title').textContent);assert.equal('AI 審核 · '+badge().textContent,ai.querySelector('.rt-title').textContent)
  // Linked work item and discussion counts; TFS text only as text.
  const wi=sec(t,'workitems');assert.equal(wi.querySelector('b'),null);assert.equal(wi.textContent.includes('<b>結帳錯誤</b>'),true)
  t.buttons(wi,'#77')[0].click();await t.tick(0);assert.equal(t.callsOf('shell.openExternal').at(-1)?.input.url.endsWith('/_workitems/edit/77'),true)
  const th=sec(t,'threads').textContent;assert.deepEqual([...sec(t,'threads').querySelectorAll('.dstat')].map((e:any)=>e.querySelector('.dstat-n').textContent+'/'+e.querySelector('.dstat-l').textContent+'/'+e.className),['5/全部討論/dstat','2/待處理/dstat t-warn','3/已解決/dstat t-ok']);assert.equal(th.includes('不含系統事件 4 則與已刪除 1 則'),true);assert.equal(th.includes('不等於 AI 審核問題數量'),true)
 }finally{t.close()}
})

test('stage 4 detail: Markdown is rendered safely (no HTML, script, remote image or unsafe link); long and cut descriptions',async()=>{
 const t=await setup({introDismissed:true})
 try{
  const evil='<script>window.pwned=1</script>\n<img src=x onerror="window.pwned=2">\n<iframe src="https://evil.example"></iframe>\n[a](javascript:window.pwned=3) [b](data:text/html,x) [c](file:///c:/x) [安全連結](https://tfs.example.com/wiki)\n![追蹤](https://tracker.example/p.gif)\n\n# 大標題\n**粗體** *斜體* `inline`\n- 清單\n  - 巢狀\n1. 一\n2. 二\n\n> 引用\n\n| A | B |\n|---|:-:|\n| 1 | 2 |\n\n---\n```\n<b>code</b>\n```\n'+Array.from({length:40},(_,i)=>'第 '+i+' 行').join('\n')
  await t.complete()
  t.setDetail({row:t.state.rows[0],description:evil,descriptionTruncated:true,descriptionLength:70000,reviewers:[{name:'陳美玲',vote:10,required:true,group:false},{name:'前端組',vote:10,required:false,group:true}],reviewersTotal:240,mergeStatus:'succeeded',targetCommit:''})
  await openFirst(t)
  const md=sec(t,'desc').querySelector('.md')
  assert.equal(t.by('detailContent').querySelector('script,img,iframe,style,object,embed'),null);assert.equal(t.win.pwned,undefined)
  assert.equal([...md.querySelectorAll('a')].every((a:any)=>a.getAttribute('href').startsWith('https://')),true)
  assert.equal(md.querySelectorAll('.md-badlink').length,3);assert.equal(md.querySelector('.md-image').textContent,'圖片：追蹤（未自動載入）')
  for(const sel of ['h3.md-h1','strong','em','code','ul ul','ol','blockquote','table th','hr','pre code'])assert.notEqual(md.querySelector(sel),null,sel)
  assert.equal(md.querySelector('pre code').textContent,'<b>code</b>')
  const attrs=new Set([...md.querySelectorAll('*')].flatMap((e:any)=>[...e.attributes].map((a:any)=>a.name)));for(const a of attrs)assert.equal(['href','rel','title','class','start'].includes(a),true,a)
  const opens=t.callsOf('shell.openExternal').length
  md.querySelector('.md-badlink').click();assert.equal(t.callsOf('shell.openExternal').length,opens)
  ;[...md.querySelectorAll('a')].find((a:any)=>a.textContent==='安全連結').click();await t.tick(0)
  assert.equal(t.callsOf('shell.openExternal').at(-1)?.input.url,'https://tfs.example.com/wiki')
  // Long: clamped (no inner scrollbar) until expanded. Cut: said so, with the full text in TFS.
  assert.equal(md.classList.contains('clamped'),true)
  t.buttons(sec(t,'desc'),'展開全文')[0].click();assert.equal(sec(t,'desc').querySelector('.md').classList.contains('clamped'),false);assert.equal(t.buttons(sec(t,'desc'),'收合說明').length,1)
  assert.equal(sec(t,'desc').textContent.includes('未完整顯示'),true)
  t.buttons(sec(t,'desc'),'在 TFS 查看完整說明 ↗')[0].click();await t.tick(0);assert.equal(t.callsOf('shell.openExternal').at(-1)?.input.url,t.state.rows[0].web)
  // Reviewers: a group vote is not a personal approval; a cut list says so. Merge conflicts apart from policies.
  const rv=sec(t,'reviewers').textContent
  assert.equal(rv.includes('個人 1 位（已核准 1）；群組 1 個（群組投票不計為個人核准）'),true);assert.equal(rv.includes('只顯示前 2 位，共 240 位審核者'),true)
  assert.equal(sec(t,'checks').textContent.includes('沒有合併衝突'),true);assert.equal(sec(t,'checks').textContent.includes('不代表可完成合併'),true)
  assert.equal(sec(t,'checks').textContent.includes('沒有必要原則'),true)
  // Review message: collapsed, still readable and copyable.
  const msg=sec(t,'message').querySelector('details');assert.equal(msg.open,false);assert.equal(msg.querySelector('textarea').value.endsWith(' 請審核'),true)
 }finally{t.close()}
})

test('stage 4 history: collapsed by default; each task opens on its own; same commit twice; its own chat; trend; more pages',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete()
  const web=t.state.rows[0].web,h=(n:number,extra:any={})=>({...view({requestId:'00000000-0000-4000-8000-00000000000'+n,prUrl:web,sentAt:'2026-12-0'+n+'T01:00:00Z'}),ordinal:n,outcome:'completed',hasChat:true,...extra})
  const items=[h(3,{botState:'failed',conclusion:null,issues:null,counts:null,total:null,outcome:'incomplete',failureDetail:'缺少建置工具',hasChat:false}),h(2,{issues:[ISSUES[0]],counts:{critical:1,high:0,medium:0,low:0},total:1}),h(1)]
  t.setHistory({prUrl:web,total:12,completed:2,running:0,incomplete:10,offset:0,limit:10,items:[...items,...Array.from({length:7},(_,i)=>h(4,{requestId:'00000000-0000-4000-8000-0000000001'+String(i).padStart(2,'0'),ordinal:null,outcome:'incomplete'}))],trends:[{botId:BOT,botName:'PR 審核',points:[{requestId:'r',ordinal:1,total:3,at:'2026-12-01T02:00:00Z'},{requestId:'s',ordinal:2,total:1,at:'2026-12-02T02:00:00Z'}],omitted:0}]})
  await openFirst(t)
  const hist=()=>sec(t,'history').querySelector('details.dhist')
  assert.equal(hist().open,false);assert.equal(hist().querySelector('summary').textContent,'AI 審核歷程共 12 次完成 2未完成 10')
  toggle(hist());await t.tick(0)
  assert.equal(sec(t,'history').querySelector('.htrend').textContent,'PR 審核 問題數3→1')
  const entries=()=>[...sec(t,'history').querySelectorAll('.hentry>details')] as any[]
  assert.equal(entries().length,10);assert.deepEqual(entries().slice(0,3).map(e=>e.querySelector('.hord').textContent),['第 3 次','第 2 次','第 1 次'])
  assert.equal(entries()[0].querySelector('.badge').textContent,'審核未完成')
  toggle(entries()[1]);await t.tick(0)
  assert.equal(entries()[1].open,true);assert.equal(entries()[2].open,false,'entries open independently')
  assert.equal(entries()[1].textContent.includes('SQL 注入'),true)
  toggle(entries()[2]);await t.tick(0)
  assert.equal(entries()[2].querySelectorAll('.rt-issue').length,3,'the same commit reviewed twice: both results readable');assert.equal(entries()[1].open,true)
  t.buttons(entries()[1],'開啟此次審核 chat')[0].click();await t.tick(0)
  assert.equal(t.callsOf('reviewHistory.openChat').at(-1)?.input.requestId,'00000000-0000-4000-8000-000000000002')
  toggle(entries()[0]);await t.tick(0);assert.equal(t.buttons(entries()[0],'開啟此次審核 chat').length,0,'no chat without a reliable one');assert.equal(entries()[0].textContent.includes('原因：缺少建置工具'),true)
  t.buttons(sec(t,'history'),'顯示更多（剩 2 筆）')[0].click();await t.tick(0)
  assert.equal(t.callsOf('reviewHistory.detail').at(-1)?.input.offset,10)
  assert.equal(sec(t,'history').textContent.includes('本機紀錄'),true)
 }finally{t.close()}
})

test('stage 4 detail: switching PRs fast never shows an older answer; a refresh keeps expanded parts, Markdown and untouched sections',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete()
  const [r0,r1]=t.state.rows
  let release:any=null
  t.setDetailHook((input:any)=>input.key===r0.key?new Promise(res=>{release=()=>res({row:{...r0,title:'舊 PR 的晚到詳情'},description:'舊說明',reviewers:[],reviewersTotal:0,mergeStatus:'',targetCommit:''})}):{row:r1,description:'# 新說明\n內容',reviewers:[],reviewersTotal:0,mergeStatus:'succeeded',targetCommit:''})
  t.by('rows').querySelectorAll('.title')[0].click();await t.tick(0)
  ;[...t.by('rows').querySelectorAll('.title')].find((b:any)=>b.textContent===r1.title).click();await t.tick(0);await t.tick(0)
  release();await t.tick(0);await t.tick(0)
  assert.equal(t.by('detailContent').querySelector('h2').textContent,r1.title);assert.equal(t.by('detailContent').textContent.includes('舊 PR 的晚到詳情'),false)
  assert.equal(sec(t,'desc').querySelector('.md h3').textContent,'新說明')
  // Expand the history and the message, then refresh: they stay open; an unchanged section keeps its very element.
  toggle(sec(t,'history').querySelector('details.dhist'));toggle(sec(t,'message').querySelector('details'))
  const desc=sec(t,'desc'),md=desc.querySelector('.md')
  const before=t.callsOf('pr.extra').length
  t.by('detailRefresh').click();await t.tick(0);await t.tick(0)
  assert.equal(t.callsOf('pr.extra').length,before+5);assert.equal(t.callsOf('pr.extra').slice(-5).every(c=>c.input.force===true&&c.input.key===r1.key),true)
  assert.equal(sec(t,'history').querySelector('details.dhist').open,true);assert.equal(sec(t,'message').querySelector('details').open,true)
  assert.equal(sec(t,'desc'),desc);assert.equal(sec(t,'desc').querySelector('.md'),md,'unchanged Markdown is not redrawn')
 }finally{t.close()}
})

test('stage 4 detail: a new Bot report updates the AI section in place, reloads the local history, keeps what is open; no polling',async()=>{
 const t=await setup({introDismissed:true,virtualTimers:true})
 try{
  const row=t.state.rows[0];row.sourceCommit=SHA;row.targetCommit=TGT
  const d=(c:any)=>({...digest({...c,prUrl:row.web}),prUrl:row.web})
  t.setReviews({[row.key]:d(view({botState:'reviewing',conclusion:null,issues:null,counts:null,total:null,completedAt:null}))})
  const entry={requestId:'r1',botId:BOT,botName:'PR 審核',prKey:row.key,prUrl:row.web,state:'accepted',chatMode:'review',chatId:'c1',sha:SHA,targetSha:TGT,at:new Date().toISOString(),updatedAt:new Date().toISOString(),replies:[{id:'a',requestId:'r1',phase:'reviewing',body:'審核中'}]}
  t.setDispatch({[row.key]:entry})
  await t.complete();await t.tick(0)
  await openFirst(t)
  assert.equal(sec(t,'ai').querySelector('.rt-title').textContent,'AI 審核 · 審核中')
  assert.equal(t.buttons(sec(t,'ai'),'開啟審核 chat').length,1,'one chat button, not one per block')
  toggle(sec(t,'history').querySelector('details.dhist'))
  const extras=t.callsOf('pr.extra').length,hist=t.callsOf('reviewHistory.detail').length,desc=sec(t,'desc')
  // The Bot finishes: the 20-second status poll that already runs for an in-flight task brings the result.
  t.setDispatch({[row.key]:{...entry,replies:[...entry.replies,{id:'b',requestId:'r1',phase:'completed',body:'🔴 審核未通過'}],updatedAt:new Date(Date.now()+1000).toISOString()}})
  t.setReviews({[row.key]:d(view())})
  await t.tick(20001);await t.tick(0)
  assert.equal(sec(t,'ai').querySelector('.rt-title').textContent,'AI 審核 · 需要修正 · 3 項')
  assert.equal(t.callsOf('reviewHistory.detail').length>hist,true,'the open history is read again')
  assert.equal(sec(t,'history').querySelector('details.dhist').open,true);assert.equal(sec(t,'desc'),desc)
  assert.equal(t.callsOf('pr.extra').length,extras,'a Bot report never re-reads TFS extras')
  await t.tick(600000);assert.equal(t.callsOf('pr.extra').length,extras,'no background polling of the detail')
 }finally{t.close()}
})

test('stage 4 card: focus a mouse click left behind does not keep the card open; keyboard focus still does',async()=>{
 const many=[...ISSUES,...ISSUES,...ISSUES]
 const {t,badge,over,out,tip}=await cardSetup(view({issues:many,total:9,counts:{critical:3,high:3,medium:0,low:3}}))
 try{
  over(badge());await t.tick(300);assert.equal(tip.hidden,false)
  out(badge(),t.by('rows'));over(tip)
  // A mouse click on "顯示其餘問題": the button keeps focus, as in a browser.
  const more=tip.querySelector('.rt-more');more.dispatchEvent(new t.win.MouseEvent('mousedown',{bubbles:true}));more.focus();more.click()
  assert.equal(tip.querySelectorAll('.rt-issue-list li').length,9);const focused=tip.querySelector('.rt-more');focused.focus()
  out(tip,t.win.document.body);await t.tick(199);assert.equal(tip.hidden,false);await t.tick(1)
  assert.equal(tip.hidden,true,'closes after leaving both, despite the focus left by the click')
  // Keyboard: focus enters the card with Tab; the pointer drifting away does not close it.
  const b=badge();b.focus();b.dispatchEvent(new t.win.FocusEvent('focusin',{bubbles:true}));await t.tick(300);assert.equal(tip.hidden,false)
  b.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true}))
  assert.equal(tip.contains(t.win.document.activeElement),true)
  out(tip,t.win.document.body);await t.tick(400);assert.equal(tip.hidden,false,'keyboard users keep reading and operating the card')
  tip.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));assert.equal(tip.hidden,true);assert.equal(t.win.document.activeElement,b)
 }finally{t.close()}
})

test('release check: Markdown links never throw on malformed encoding, mailto is plain text, one rule with openUrl; big tables say so',async()=>{
 const doc=new JSDOM('<!doctype html><body></body>').window.document
 // Malformed percent-encoding, odd input: never an exception, and only absolute http(s) without credentials.
 for(const bad of ['mailto:%E0%A4%A','mailto:a@b.c','javascript:alert(1)','data:text/html,x','file:///c:/x','//x.example','https://u:p@x.example','http://%','',null,undefined,{}])assert.equal(helpers.safeLink(bad as any),'',String(bad))
 assert.equal(helpers.safeLink('https://tfs.example.com/a%E0%A4%A?q=%ZZ'),'https://tfs.example.com/a%E0%A4%A?q=%ZZ')
 assert.equal(helpers.safeLink(' HTTPS://TFS.example.com/x '),'https://tfs.example.com/x')
 const opened:string[]=[]
 const md=(text:string,ctx:any={onLink:(u:string)=>opened.push(u)})=>{const el=doc.createElement('div');el.append(helpers.renderMarkdown(text,doc,ctx));return el}
 const one=md('[壞](https://x.example/%E0%A4%A) [信](mailto:%E0%A4%A) [寄給我](mailto:a@b.c) <mailto:x@y.z> [好](https://x.example/ok)\n\n# 後面的段落仍然呈現')
 assert.equal(one.querySelector('h3')?.textContent,'後面的段落仍然呈現','one odd link never stops the rest')
 assert.deepEqual([...one.querySelectorAll('a')].map((a:any)=>a.textContent),['壞','好'])
 assert.equal(one.textContent.includes('寄給我'),true);assert.equal(one.textContent.includes('x@y.z'),true);assert.equal(one.textContent.includes('mailto:x@y.z'),false)
 assert.equal([...one.querySelectorAll('span')].some((e:any)=>/寄給我|x@y\.z/.test(e.textContent)&&e.className==='md-badlink'),false,'mailto is plain text, not a disabled link')
 ;(one.querySelector('a') as any).click();assert.deepEqual(opened,['https://x.example/%E0%A4%A'])
 // The panel opens links through the same rule (app.js openUrl uses safeLink).
 const app=await readFile(new URL('../src/app.js',import.meta.url),'utf8')
 assert.equal(app.includes('async function openUrl(url,what){const href=safeLink(url)'),true)
 // Tables over the limits: what is cut is said, with a way to the full text in TFS; no row falls through as a paragraph.
 const head='|'+Array.from({length:34},(_,i)=>'H'+i).join('|')+'|',delim='|'+Array.from({length:34},()=>'---').join('|')+'|'
 const rows=Array.from({length:503},(_,i)=>'| r'+i+' |'+Array.from({length:33},()=>'x').join('|')+'|')
 let full=0
 const big=md([head,delim,...rows,'','結尾段落'].join('\n'),{onFull:()=>full++})
 assert.equal(big.querySelectorAll('tbody tr').length,500);assert.equal(big.querySelectorAll('thead th').length,30)
 const note=big.querySelector('.md-note') as any
 assert.equal(note.textContent.includes('只顯示前 500 列、30 欄'),true);assert.equal(note.textContent.includes('其餘 3 列'),true);assert.equal(note.textContent.includes('4 欄'),true)
 note.querySelector('button').click();assert.equal(full,1)
 assert.equal(big.textContent.includes('r501'),false);assert.equal([...big.querySelectorAll('p')].at(-1)?.textContent,'結尾段落')
 const small=md('| A | B |\n|---|---|\n| 1 | 2 |');assert.equal(small.querySelector('.md-note'),null)
})
test('release check: an incomplete policy list never reads "all passed"; a failed Work Item title read is told apart and can be retried',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete()
  const ok={part:'policies',state:'partial',data:{items:[{name:'檢閱者數目下限',build:false,status:'approved',blocking:true}]}}
  t.setExtras({policies:ok,workItems:{part:'workItems',state:'complete',data:{total:1,titleError:true,items:[{id:5,title:'',type:'',state:'',readable:false,failed:true,web:'https://tfs.example.com/tfs/DefaultCollection/_workitems/edit/5'}]}}})
  await openFirst(t)
  const checks=sec(t,'checks').textContent
  assert.equal(checks.includes('全部 1 項已通過'),false);assert.equal(checks.includes('無法確認是否全部通過'),true);assert.equal(checks.includes('分支原則資料不完整'),true)
  const wi=sec(t,'workitems')
  assert.equal(wi.textContent.includes('標題讀取失敗'),true);assert.equal(wi.textContent.includes('可能沒有權限或已刪除'),false)
  t.buttons(wi,'重試')[0].click();await t.tick(0)
  assert.deepEqual({...t.callsOf('pr.extra').at(-1)?.input},{key:t.state.rows[0].key,part:'workItems',force:true})
 }finally{t.close()}
})

// ---- PR detail visual refinement: Bot raw replies, per-message heights, statistic tiles ------------------------------
test('detail visual: Bot raw replies are collapsed; each message resizes on its own; a new reply keeps what is read; no requests',async()=>{
 const t=await setup({introDismissed:true,virtualTimers:true})
 try{
  const row=t.state.rows[0];row.sourceCommit=SHA;row.targetCommit=TGT
  const long=Array.from({length:30},(_,i)=>'第 '+i+' 行').join('\n')
  const entry={requestId:'r1',botId:BOT,botName:'PR 審核',prKey:row.key,prUrl:row.web,state:'accepted',chatMode:'review',chatId:'c1',sha:SHA,targetSha:TGT,at:new Date().toISOString(),updatedAt:new Date().toISOString(),
   replies:[{id:'a',requestId:'r1',phase:'accepted',body:'已接單',at:'2026-12-08T01:00:00Z'},{id:'b',requestId:'r1',phase:'reviewing',body:long,at:'2026-12-08T01:05:00Z'},{id:'c',requestId:'r1',phase:'reviewing',body:long+'\n結尾',at:'2026-12-08T01:06:00Z'}]}
  t.setDispatch({[row.key]:entry})
  await t.complete();await t.tick(0)
  await openFirst(t)
  const box=()=>sec(t,'replies').querySelector('details.dreplies')
  const msgs=()=>[...sec(t,'replies').querySelectorAll('.rmsg')] as any[]
  assert.equal(box().open,false,'collapsed by default')
  assert.equal(box().querySelector('summary .dfold-title').textContent,'Bot 原始回覆');assert.equal(box().querySelector('summary .dfold-meta').textContent,'3 則')
  assert.equal(msgs().length,3);assert.equal(msgs()[1].querySelector('.rbody').textContent,long,'kept in full, never cut');assert.equal(msgs()[0].querySelector('.rphase').textContent,'已接單')
  assert.equal(sec(t,'ai').textContent.includes('第 3 行'),false,'the AI card shows the delivery, not the raw replies')
  assert.equal(sec(t,'ai').textContent.includes('不代表審核已完成'),true)
  // One action row: send / chat / copy / TFS.
  assert.deepEqual([...sec(t,'ai').querySelectorAll('.detailactions .btn')].map((b:any)=>b.textContent),['已送達 · 再送一次','開啟審核 chat','複製審核訊息','在 TFS 開啟'])
  const before=t.calls.length
  toggle(box());await t.tick(0)
  const fake=(li:any,content:number)=>{const b=li.querySelector('.rbody');Object.defineProperty(b,'scrollHeight',{configurable:true,get:()=>content});b.getBoundingClientRect=()=>({height:parseFloat(b.style.height)||100,top:0,left:0,right:0,bottom:0,width:200});return b}
  const drag=(li:any,dy:number)=>{const g=li.querySelector('.rgrip'),ev=(type:string,y:number)=>new t.win.MouseEvent(type,{bubbles:true,cancelable:true,button:0,clientY:y});g.dispatchEvent(ev('pointerdown',100));g.dispatchEvent(ev('pointermove',100+dy));g.dispatchEvent(ev('pointerup',100+dy))}
  const b1=fake(msgs()[1],450),b2=fake(msgs()[2],450)
  assert.equal(msgs()[1].querySelector('.rgrip').getAttribute('role'),'separator')
  drag(msgs()[1],120);drag(msgs()[2],-30)
  assert.equal(b1.style.height,'220px');assert.equal(b2.style.height,'70px','each message has its own height')
  assert.equal(msgs()[0].querySelector('.rbody').style.height,'','a short message is never stretched')
  drag(msgs()[2],-500);assert.equal(b2.style.height,'48px','minimum height');drag(msgs()[1],5000);assert.equal(b1.style.height,'450px','never taller than its content (and at most 600px)')
  assert.equal(t.win.document.documentElement.classList.contains('rdragging'),false,'the drag ends with the pointer')
  msgs()[2].querySelector('.rgrip').dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));assert.equal(b2.style.height,'72px','keyboard resizing')
  // Collapse and expand again: the same messages with the heights the user chose.
  toggle(box(),false);toggle(box(),true);await t.tick(0)
  assert.equal(msgs()[1].querySelector('.rbody'),b1);assert.equal(b1.style.height,'450px')
  assert.equal(t.calls.length,before,'expanding, collapsing and dragging never call the worker or TFS')
  // A new reply through the existing 20-second status poll: appended at the default height; the others are untouched.
  t.setDispatch({[row.key]:{...entry,replies:[...entry.replies,{id:'d',requestId:'r1',phase:'completed',body:'🔴 審核未通過',at:'2026-12-08T02:00:00Z'}],updatedAt:new Date(Date.now()+1000).toISOString()}})
  await t.tick(20001);await t.tick(0)
  assert.equal(msgs().length,4);assert.equal(box().open,true);assert.equal(box().querySelector('.dfold-meta').textContent,'4 則')
  assert.equal(msgs()[1].querySelector('.rbody'),b1,'the message being read is not redrawn (height and scroll stay)');assert.equal(b1.style.height,'450px');assert.equal(b2.style.height,'72px')
  assert.equal(msgs()[3].querySelector('.rbody').style.height,'','a new reply starts at the default height')
  // Another PR starts with its own default heights; nothing is stored.
  assert.equal([...t.storage.keys()].some(k=>/reply|height/i.test(k)),false)
 }finally{t.close()}
})

test('detail visual: title chips, branch block with commits, statistic tiles (unknown is never 0), checklist and empty states',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete()
  const row=t.state.rows[0];row.sourceCommit=SHA;row.source='refs/heads/feature/x';row.target='refs/heads/main'
  t.setDetail({row,description:'',reviewers:[],reviewersTotal:0,mergeStatus:'queued',targetCommit:TGT})
  t.setExtras({changes:{part:'changes',state:'partial',data:{files:5000,kinds:{add:4,edit:38,delete:1,rename:0,other:0},iterations:3}},commits:{part:'commits',state:'error',error:'TFS HTTP 500',data:null},
   policies:{part:'policies',state:'complete',data:{items:[{name:'Build: CI',build:true,status:'running',blocking:true}]}},workItems:{part:'workItems',state:'complete',data:{total:0,items:[]}},threads:{part:'threads',state:'complete',data:{total:0,open:0,resolved:0,other:0,system:1,deleted:0}}})
  await openFirst(t)
  const head=sec(t,'head')
  assert.deepEqual([...head.querySelectorAll('.dchips .badge')].map((b:any)=>b.textContent),['#1','作用中','不需我審核'])
  assert.equal(head.querySelector('h2.dtitle').textContent,row.title)
  const info=sec(t,'info')
  assert.deepEqual([...info.querySelectorAll('.dfact dt')].map((e:any)=>e.textContent),['建立者','建立時間','最後活動'])
  assert.equal(info.querySelector('.dwho-a').textContent,'EXAMPLE\\ming')
  const refs=[...info.querySelectorAll('.dbranch .bref')] as any[]
  assert.equal(refs[0].querySelector('.bname').textContent,'feature/x');assert.equal(refs[0].querySelector('.rt-sha').title,SHA,'the source commit sits beside its branch')
  assert.equal(refs[1].querySelector('.bname').textContent,'main');assert.equal(refs[1].querySelector('.rt-sha').title,TGT)
  refs[1].querySelector('.rt-sha').click();assert.equal(refs[1].querySelector('.rt-sha').textContent,TGT,'the full SHA can still be shown and selected')
  const tiles=(k:string)=>[...sec(t,k).querySelectorAll('.dstat')].map((e:any)=>e.querySelector('.dstat-n').textContent+' '+e.querySelector('.dstat-l').textContent)
  assert.deepEqual(tiles('scale'),['5,000+ 變更檔案','3 推送更新','— Commit'])
  assert.deepEqual([...sec(t,'scale').querySelectorAll('.dkind')].map((e:any)=>e.className+':'+e.textContent),['dkind k-add:新增4','dkind k-edit:修改38','dkind k-del:刪除1'])
  assert.equal(sec(t,'scale').textContent.includes('Commit讀取失敗：TFS HTTP 500'),true);assert.equal(sec(t,'scale').textContent.includes('資料不完整'),true)
  assert.deepEqual(tiles('threads'),['0 全部討論','0 待處理','0 已解決']);assert.equal(sec(t,'threads').querySelectorAll('.dstat.t-zero').length,2)
  const checks=[...sec(t,'checks').querySelectorAll('.ck')].map((e:any)=>e.querySelector('.ck-name').textContent+'|'+e.querySelector('.ck-val').className.replace('ck-val ',''))
  assert.deepEqual(checks,['合併衝突檢查|v-wait','必要原則|v-warn','建置驗證|v-wait','Build: CI（建置）|v-wait'])
  assert.equal(sec(t,'reviewers').textContent,'審核者沒有審核者');assert.equal(sec(t,'workitems').textContent,'關聯 Work Item此 PR 沒有關聯 Work Item')
  assert.equal(sec(t,'replies').children.length,0,'no task, no Bot reply block')
  assert.equal(sec(t,'desc').textContent.includes('（沒有說明）'),true)
 }finally{t.close()}
})

// ---- v0.5.1 multi-choice search fields ---------------------------------------------------------------------------
test('v0.5.1 prefs: a v2 single choice (project, remembered repository, status) is restored as one-item sets and saved as v3',async()=>{
 const t=await setup({introDismissed:true,storedPrefs:{version:2,project:G(1),repoByProject:{[G(1)]:G(12)},status:'completed',favorites:[G(1)],cacheMode:'low'}})
 try{
  await t.complete()
  const q=lastQuery(t)
  assert.deepEqual([q.projects,q.repos,q.statuses],[[G(1)],[G(12)],['completed']])
  assert.equal(t.by('contextSearch').value,'DEMO-001');assert.equal(t.by('repoSearch').value,'api');assert.equal(t.by('statusSearch').value,'已完成')
  await choose(t,'status',['completed','abandoned'])
  await new Promise(r=>setTimeout(r,350))
  const saved=t.storage.get('prefs')
  assert.equal(saved.version,3);assert.deepEqual(saved.statuses,['completed','abandoned']);assert.deepEqual(saved.projects,[G(1)]);assert.deepEqual(saved.repos,[G(1)+'/'+G(12)])
  // Unrelated settings and favourites survive; the v2 fields stay readable by 0.5.0.
  assert.equal(saved.cacheMode,'low');assert.deepEqual(saved.favorites,[G(1)]);assert.equal(saved.project,G(1));assert.equal(saved.repoByProject[G(1)],G(12));assert.equal(saved.status,'all')
 }finally{t.close()}
})

test('v0.5.1 prefs: v3 sets are restored on reopen; ids that no longer exist are dropped safely',async()=>{
 const t=await setup({introDismissed:true,projects:THREE,storedPrefs:{version:3,projects:[G(2),G(9),G(1)],repos:[G(1)+'/'+G(11),G(9)+'/'+G(99),G(2)+'/'+G(29)],statuses:['abandoned','active']}})
 try{
  // Before the lists arrive the restored choice is used as it is.
  assert.deepEqual(t.callsOf('view.query')[0].input.query.statuses,['active','abandoned'].sort((a,b)=>['active','completed','abandoned'].indexOf(a)-['active','completed','abandoned'].indexOf(b)))
  await t.complete();await t.tick(0)
  const q=lastQuery(t)
  assert.deepEqual([q.projects,q.repos,q.statuses],[[G(1),G(2)],[G(11)],['active','abandoned']])
  assert.equal(t.by('contextSearch').value,'DEMO-001 +1');assert.equal(t.by('statusSearch').value,'作用中 +1')
  await new Promise(r=>setTimeout(r,350))
  assert.deepEqual(t.storage.get('prefs').projects,[G(1),G(2)])
 }finally{t.close()}
})

test('v0.5.1 status: select all and clear both mean every status; restore default is 作用中; the × restores the default',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete();const input=t.by('statusSearch'),list=t.by('statusOptions'),button=(text:string)=>[...list.querySelectorAll('.picker-toolbar button')].find((b:any)=>b.textContent===text) as any
  input.focus();assert.equal(list.querySelector('.picker-count').textContent,'已選 1 項')
  button('全選').click();assert.deepEqual(chosen(t,'status'),['active','completed','abandoned']);assert.equal(list.querySelector('.picker-count').textContent,'已選 3 項')
  list.querySelector('.picker-done').click();await t.tick(0)
  assert.deepEqual(lastQuery(t).statuses,[]);assert.equal(input.value,'全部狀態');assert.deepEqual(chosen(t,'status'),['all'])
  input.dispatchEvent(new t.win.Event('click'));button('恢復預設').click();list.querySelector('.picker-done').click();await t.tick(0)
  assert.deepEqual(lastQuery(t).statuses,['active']);assert.equal(input.value,'作用中')
  input.dispatchEvent(new t.win.Event('click'));button('清除').click();assert.deepEqual(chosen(t,'status'),['all']);assert.equal(list.querySelector('.picker-count').textContent,'不限狀態（全部狀態）')
  input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await t.tick(0)
  assert.deepEqual(lastQuery(t).statuses,[])
  // 全部狀態 and individual statuses never combine: ticking one leaves "all", ticking "all" clears the others.
  input.dispatchEvent(new t.win.Event('click'))
  const opt=(text:string)=>[...t.by('statusListbox').querySelectorAll('[role=option]')].find((b:any)=>b.textContent===text) as any
  opt('已完成').click();assert.deepEqual(chosen(t,'status'),['completed'])
  opt('全部狀態').click();assert.deepEqual(chosen(t,'status'),['all'])
  opt('已放棄').click();input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await t.tick(0)
  assert.deepEqual(lastQuery(t).statuses,['abandoned'])
  const clear=input.parentElement.querySelector('.clearbtn');assert.equal(clear.getAttribute('aria-label'),'恢復預設 PR 狀態（作用中）')
  clear.click();await t.tick(0);assert.deepEqual(lastQuery(t).statuses,['active']);assert.equal(clear.hidden,true)
 }finally{t.close()}
})

test('v0.5.1 pickers: select all follows the search; clear unticks; Tab reaches the buttons; leaving commits once',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete();const input=t.by('repoSearch'),list=t.by('repoOptions'),count=t.callsOf('view.query').length
  input.focus();input.value='web';input.dispatchEvent(new t.win.Event('input'))
  const [all,none]=[...list.querySelectorAll('.picker-toolbar button')] as any[]
  all.click();assert.deepEqual(chosen(t,'repo'),[G(1)+'/'+G(11),G(2)+'/'+G(21)]);assert.equal(list.querySelector('.picker-count').textContent,'已選 2 項')
  none.click();assert.deepEqual(chosen(t,'repo'),[]);all.click()
  assert.equal(t.callsOf('view.query').length,count,'no query while the list is open')
  // Keyboard: Tab from the field goes into the list's buttons (the list stays open); focus leaving the picker closes it.
  const tab=new t.win.KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true});input.dispatchEvent(tab)
  assert.equal(input.getAttribute('aria-expanded'),'true')
  all.focus();all.dispatchEvent(new t.win.FocusEvent('focusout',{bubbles:true,relatedTarget:t.by('search')}));await t.tick(0)
  assert.equal(input.getAttribute('aria-expanded'),'false');assert.equal(t.callsOf('view.query').length,count+1)
  assert.deepEqual(lastQuery(t).repos,[G(11),G(21)]);assert.equal(input.value,'DEMO-001 / web +1')
  assert.equal(input.title,'存放庫：已選 2 項\nDEMO-001 · 範例一 / web\nDEMO-002 · 範例二 / web')
  // Escape from a toolbar button closes the list too.
  input.dispatchEvent(new t.win.Event('click'));none.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}))
  assert.equal(input.getAttribute('aria-expanded'),'false');assert.equal(t.callsOf('view.query').length,count+1)
 }finally{t.close()}
})

test('v0.5.1 pickers: a long list scrolls inside the panel and says how many match; the field keeps one line',async()=>{
 const many=Array.from({length:120},(_,i)=>({id:G(1000+i),name:'PJ'+String(2018000+i),description:'專案 '+i}))
 const t=await setup({introDismissed:true,projects:many})
 try{
  await t.complete();const input=t.by('contextSearch');input.focus()
  const list=t.by('contextOptions')
  assert.equal(list.classList.contains('multi'),true);assert.ok(list.querySelector('.picker-toolbar'));assert.ok(list.querySelector('.picker-footer .picker-done'))
  assert.equal(t.by('contextListbox').querySelectorAll('[role=option]').length,80);assert.match(list.textContent,/符合 123 個選項/)
  input.value='PJ20180';input.dispatchEvent(new t.win.Event('input'))
  ;(list.querySelector('.picker-toolbar button') as any).click()
  assert.equal(t.by('context').selectedOptions.length,100)
  input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await t.tick(0)
  assert.equal(lastQuery(t).projects.length,100);assert.equal(input.value,'PJ2018000 +99')
  assert.equal(t.win.document.querySelectorAll('.primaryfilters .tag').length,0,'no tag rows under the field')
  const fav=t.by('favorite');assert.equal(fav.getAttribute('aria-disabled'),'true')
  fav.click();await t.tick(0);assert.match(t.by('errorText').textContent,/單一專案/)
 }finally{t.close()}
})

test('v0.5.1 rapid commits: each closed picker is one query; the latest choice wins over a late reply',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete()
  t.by('person').focus();await t.tick(0);await choose(t,'creator',[G(102)]);t.by('search').focus();await t.complete()
  t.state.holdQuery=true
  await choose(t,'status',['completed'])
  const held=t.state.releaseQuery
  await choose(t,'status',['completed','abandoned'])
  held();await t.tick(0)
  const q=lastQuery(t);assert.deepEqual([q.statuses,q.creators],[['completed','abandoned'],[G(102)]])
  // A page answer of the newest request only.
  assert.equal(t.callsOf('view.page').every((c:any)=>Number(c.input.requestId)>=0),true)
  // The same set again (another order) is no new query.
  const n=t.callsOf('view.query').length
  await choose(t,'status',['abandoned','completed']);assert.equal(t.callsOf('view.query').length,n)
 }finally{t.close()}
})

// ---- v0.5.2 sort options and last activity --------------------------------------------------------------------------
const setSort=async(t:any,v:string)=>{t.by('sort').value=v;t.by('sort').dispatchEvent(new t.win.Event('change'));await t.tick(0)}
test('DOM v0.5.2: the sort menu offers four choices; a stored PR-number sort becomes creation time',async()=>{
 for(const [stored,want,desc] of [['id-desc','created-desc',true],['id-asc','created-asc',false]] as const){
  const t=await setup({introDismissed:true,storedPrefs:{sort:stored}})
  try{
   await t.complete()
   assert.deepEqual([...t.by('sort').options].map((o:any)=>o.value),['created-desc','created-asc','updated-desc','title-asc'])
   assert.deepEqual([...t.by('sort').options].map((o:any)=>o.textContent),['建立時間（新→舊）','建立時間（舊→新）','最後活動（新→舊）','標題'])
   assert.equal(t.by('sort').value,want)
   const sent=t.callsOf('view.query').at(-1)!.input.page;assert.deepEqual([sent.sort,sent.desc],['created',desc])
   assert.equal(t.win.document.body.innerHTML.includes('PR 編號（'),false)
  }finally{t.close()}
 }
})
test('DOM v0.5.2: last-activity sort shows real progress, reorders when the batch is done and keeps the sync state apart',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete()
  const keys=t.state.rows.map((r:any)=>r.key),release:(()=>void)[]=[]
  t.state.activityHook=async(input:any)=>{
   if(input.plan)return {keys,total:keys.length,known:0,missing:keys.length}
   await new Promise<void>(r=>release.push(r))
   return {items:input.keys.map((k:string)=>({key:k,updated:'2026-11-30T00:00:00Z',source:'comment-published',kind:'',error:''}))}
  }
  t.state.activityMissing=3
  await setSort(t,'updated-desc');await t.tick(0)
  const plan=t.callsOf('view.activity').find((c:any)=>c.input.plan);assert.ok(plan);assert.equal(plan!.input.requestId,t.state.lastRequest)
  assert.equal(t.by('activityHint').hidden,false);assert.match(t.by('activityText').textContent,/^正在更新最後活動時間 0 \/ 3/)
  assert.equal(t.by('estimate').hidden,false);assert.equal(t.by('activityRetry').hidden,true)
  assert.equal(t.by('syncText').textContent,'已同步','activity reading is not the list sync')
  const pages=t.callsOf('view.page').length
  t.state.activityMissing=0
  release.splice(0).forEach(r=>r());await t.tick(0)
  assert.equal(t.callsOf('view.page').length,pages+1,'one reorder when the reading is done, not one per PR')
  assert.equal(t.by('activityHint').hidden,true);assert.equal(t.by('estimate').hidden,true)
  const el=t.by('rows').querySelector('[data-activity]');assert.match(el.title,/來源：留言發布（publishedDate）/)
 }finally{t.close()}
})
test('DOM v0.5.2: a failed activity read is reported apart from the sync, keeps the list and can be retried',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete()
  const keys=t.state.rows.map((r:any)=>r.key);let fail=true
  t.state.activityHook=async(input:any)=>{
   if(input.plan)return {keys,total:keys.length,known:0,missing:keys.length}
   if(fail)throw new Error('逾時')
   return {items:input.keys.map((k:string,i:number)=>({key:k,updated:i?'2026-11-30T00:00:00Z':'',source:i?'thread-updated':'',kind:'',error:i?'':'最後活動時間無法讀取'}))}
  }
  t.state.activityMissing=3
  await setSort(t,'updated-desc');await t.tick(0)
  assert.match(t.by('activityText').textContent,/最後活動時間查詢失敗（逾時）/);assert.equal(t.by('activityHint').dataset.state,'failed')
  assert.equal(t.by('activityRetry').hidden,false);assert.equal(t.by('estimate').hidden,false)
  assert.equal(t.by('syncText').textContent,'已同步');assert.equal(t.by('error').hidden,true)
  assert.equal(t.by('rows').querySelectorAll('article').length,3,'the list stays')
  // Retry: one PR still fails (incomplete), the other two are read.
  fail=false;t.state.activityMissing=1
  t.by('activityRetry').click();await t.tick(0);await t.tick(0)
  assert.equal(t.by('activityHint').dataset.state,'partial');assert.match(t.by('activityText').textContent,/1 筆讀取失敗/)
  assert.equal(t.by('activityRetry').hidden,false)
 }finally{t.close()}
})
test('DOM v0.5.2: leaving the activity sort or starting a new search drops the answers of the old activity read',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete()
  const keys=t.state.rows.map((r:any)=>r.key),release:(()=>void)[]=[]
  t.state.activityHook=async(input:any)=>{
   if(input.plan)return {keys,total:keys.length,known:0,missing:keys.length}
   await new Promise<void>(r=>release.push(r))
   return {items:input.keys.map((k:string)=>({key:k,updated:'2026-11-30T00:00:00Z',source:'thread-updated',kind:'',error:''}))}
  }
  t.state.activityMissing=3
  await setSort(t,'updated-desc');await t.tick(0)
  await setSort(t,'created-desc')
  assert.equal(t.by('activityHint').hidden,true);assert.equal(t.by('estimate').hidden,true)
  let pages=t.callsOf('view.page').length
  release.splice(0).forEach(r=>r());await t.tick(0)
  assert.equal(t.callsOf('view.page').length,pages,'no reorder after leaving the sort')
  assert.equal(t.callsOf('view.page').at(-1)!.input.page.sort,'created')
  // Back to the activity sort, then a new search while the read runs.
  await setSort(t,'updated-desc');await t.tick(0)
  t.by('search').value='新條件';t.by('search').dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Enter'}));await t.tick(0)
  pages=t.callsOf('view.page').length
  release.splice(0).forEach(r=>r());await t.tick(0)
  assert.equal(t.callsOf('view.page').length,pages,'an answer for the previous search never reorders the new list')
 }finally{t.close()}
})

// ---- v0.5.3 project aliases and custom group order ------------------------------------------------------------------
const twoProjects=(t:any)=>[t.row(1),t.row(2,{repoId:G(12),repo:'api',key:'c|'+G(1)+'|'+G(12)+'|2'}),t.row(3,{projectId:G(2),project:'DEMO-002',projectName:'範例二',repoId:G(21),repo:'web',key:'c|'+G(2)+'|'+G(21)+'|3'})]
/** jsdom has no layout: each child of a list is 30px high, 100px below the top of the window. */
function fakeLayout(t:any){t.win.Element.prototype.getBoundingClientRect=function(){const p=this.parentElement,i=p?[...p.children].indexOf(this):0;return {top:100+i*30,bottom:130+i*30,height:30,left:0,right:600,width:600,x:0,y:100+i*30}}}
const pointer=(t:any,el:any,type:string,y:number)=>el.dispatchEvent(new t.win.PointerEvent(type,{bubbles:true,cancelable:true,button:0,clientX:8,clientY:y,pointerId:1}))
const projectHeads=(t:any)=>[...t.by('rows').querySelectorAll('.group.lv-project .glabel')].map((x:any)=>x.textContent)
async function openLayoutManager(t:any){t.by('settingsBtn').click();await t.tick(0);t.by('layoutSection').open=true;t.by('layoutSection').dispatchEvent(new t.win.Event('toggle'));await t.tick(0)}

test('DOM v0.5.3 alias: set in settings, shown in the list, pickers, summary, mixed list and detail; the TFS name stays in tooltips and search',async()=>{
 const t=await setup({introDismissed:true})
 try{
  t.state.realPaging=true;t.state.rows=twoProjects(t)
  await t.complete()
  await openLayoutManager(t)
  const lm=()=>[...t.by('layoutList').querySelectorAll(':scope>li')] as any[]
  assert.deepEqual(lm().map(li=>li.dataset.id),[G(1),G(2)],'every project TFS lists, from the project API')
  const alias=lm()[0].querySelector('.lm-alias');alias.value='  電商平台 ';alias.dispatchEvent(new t.win.Event('change'));await t.tick(0)
  assert.deepEqual(t.layoutStore.get(t.LBASE).aliases,{[G(1)]:'電商平台'})
  assert.equal(lm()[0].querySelector('.lm-title').textContent,'電商平台');assert.equal(lm()[0].querySelector('.lm-orig').textContent,'DEMO-001')
  t.by('pageBack').click();await t.tick(0)
  const head=t.by('rows').querySelector('.group.lv-project .glabel')
  assert.equal(head.textContent,'電商平台');assert.match(head.title,/原始名稱：DEMO-001/)
  assert.match(t.by('rows').querySelector('.group.lv-repo .gpath').textContent,/^電商平台 \//)
  const opt=[...t.by('context').options].find((o:any)=>o.value==='project:'+G(1)) as any
  assert.match(opt.textContent,/^電商平台/);assert.match(opt.title,/原始名稱：DEMO-001/)
  // The project picker finds the project by alias and by TFS name.
  const input=t.by('contextSearch');input.focus()
  for(const q of ['電商','DEMO-001']){input.value=q;input.dispatchEvent(new t.win.Event('input'));assert.equal(t.by('contextOptions').querySelectorAll('[role=option]').length,1,q)}
  input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Enter',bubbles:true}));input.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await t.tick(0)
  assert.deepEqual(lastQuery(t).projects,[G(1)],'the query keeps the project id');assert.equal(input.value,'電商平台')
  assert.match(t.by('resultScope').textContent,/Project：電商平台/)
  const repo=t.by('repoSearch');repo.focus();await t.tick(0)
  assert.equal(t.by('repoOptions').querySelector('.picker-code').textContent,'電商平台')
  repo.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await t.tick(0)
  // Mixed list: the location names the alias; its hover names the TFS project.
  t.by('groupMenu').querySelector('[data-group=none]').click();await t.tick(0)
  const loc=t.by('rows').querySelector('.loc');assert.equal(loc.textContent,'電商平台 / api');assert.match(loc.title,/原始名稱：DEMO-001/)
  t.by('rows').querySelector('.title').click();await t.tick(0)
  const code=t.by('detailContent').querySelector('.wcode');assert.equal(code.textContent,'電商平台');assert.match(code.title,/DEMO-001/)
  // Clearing the alias shows the TFS name everywhere again.
  await openLayoutManager(t)
  const again=lm()[0].querySelector('.lm-alias');again.value='';again.dispatchEvent(new t.win.Event('change'));await t.tick(0)
  t.by('pageBack').click();await t.tick(0)
  assert.equal(t.by('rows').querySelector('.loc').textContent,'DEMO-001 / api')
  assert.equal(t.by('detailContent').querySelector('.wcode').textContent,'DEMO-001')
  assert.match(([...t.by('context').options].find((o:any)=>o.value==='project:'+G(1)) as any).textContent,/^DEMO-001/)
  assert.ok(t.callsOf('view.query').every(c=>!JSON.stringify(c.input).includes('電商')),'the alias never becomes part of a query')
 }finally{t.close()}
})

test('DOM v0.5.3 drag: a project grip reorders projects for both group modes; a grip click never collapses; live updates wait for the drop',async()=>{
 const t=await setup({introDismissed:true})
 try{
  t.state.realPaging=true;t.state.rows=twoProjects(t);fakeLayout(t)
  await t.complete()
  assert.deepEqual(projectHeads(t),['DEMO-001','DEMO-002'])
  const grips=()=>[...t.by('rows').querySelectorAll('.group.lv-project>.grip')] as any[]
  assert.equal(grips().length,2);assert.equal(t.by('rows').querySelectorAll('.group.lv-repo>.grip').length,3)
  const pages=t.callsOf('view.page').length
  grips()[0].click();pointer(t,grips()[0],'pointerdown',105);pointer(t,grips()[0],'pointerup',105);await t.tick(0)
  assert.equal(t.callsOf('view.page').length,pages,'clicking the grip neither collapses nor drags')
  assert.equal(t.callsOf('layout.move').length,0)
  // Drag DEMO-002 above DEMO-001.
  const g2=grips()[1],src=g2.parentElement,y=src.getBoundingClientRect().top+5
  pointer(t,g2,'pointerdown',y);pointer(t,g2,'pointermove',y-20);pointer(t,g2,'pointermove',101)
  assert.ok(src.classList.contains('drag-src'));assert.match(src.style.transform,/translateY\(-/,'the block follows the pointer up')
  assert.match(grips()[0].parentElement.style.transform,/translateY\(\d/,'the passed project slides down out of the way')
  const before=t.by('rows').innerHTML
  await t.complete();assert.equal(t.by('rows').innerHTML,before,'a live update during the drag is held back')
  pointer(t,g2,'pointerup',101);await t.tick(0)
  assert.ok(!src.classList.contains('drag-src'));assert.equal(t.by('rows').querySelectorAll('.drag-shift,[style*=translate]').length,0,'no transform is left after the drop')
  assert.deepEqual(JSON.parse(JSON.stringify(t.callsOf('layout.move').at(-1)!.input)),{kind:'project',projectId:G(2),visible:[G(2),G(1)],pinned:[]})
  assert.deepEqual(t.layoutStore.get(t.LBASE).projects,[G(2),G(1)])
  assert.deepEqual(projectHeads(t),['DEMO-002','DEMO-001'])
  t.by('groupMenu').querySelector('[data-group=project]').click();await t.tick(0)
  assert.deepEqual(projectHeads(t),['DEMO-002','DEMO-001'],'project-only grouping shares the order')
  t.by('groupMenu').querySelector('[data-group=none]').click();await t.tick(0)
  assert.equal(t.by('rows').querySelectorAll('.grip').length,0,'the mixed list has no drag')
  assert.deepEqual([...t.by('rows').querySelectorAll('article.pr')].map((a:any)=>a.dataset.key.split('|').at(-1)),['3','2','1'],'mixed list: the PR sort only (equal times: newer PR first)')
 }finally{t.close()}
})

test('DOM v0.5.3 drag: repositories move only inside their project; Escape cancels; Alt+↓ moves one place',async()=>{
 const t=await setup({introDismissed:true})
 try{
  t.state.realPaging=true;t.state.rows=twoProjects(t);fakeLayout(t)
  await t.complete()
  const repos=()=>[...t.by('rows').querySelectorAll('.group.lv-repo .glabel')].map((x:any)=>x.textContent)
  assert.deepEqual(repos(),['api','web','web'])
  const grip=t.by('rows').querySelector('.group.lv-repo>.grip'),y=grip.parentElement.getBoundingClientRect().top+5
  pointer(t,grip,'pointerdown',y);pointer(t,grip,'pointermove',y+200)
  t.win.document.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await t.tick(0)
  assert.equal(t.callsOf('layout.move').length,0,'Escape cancels the drag')
  assert.equal(t.by('rows').querySelectorAll('.drag-src,.drag-shift,[style*=translate]').length,0,'Escape puts every block back')
  // Dragging the first repository far down only reorders the repositories of its own project.
  pointer(t,grip,'pointerdown',y);pointer(t,grip,'pointermove',y+400);pointer(t,grip,'pointerup',y+400);await t.tick(0)
  assert.deepEqual(JSON.parse(JSON.stringify(t.callsOf('layout.move').at(-1)!.input)),{kind:'repo',projectId:G(1),visible:[G(11),G(12)],pinned:[]})
  assert.deepEqual(t.layoutStore.get(t.LBASE).repos,{[G(1)]:[G(11),G(12)]})
  assert.deepEqual(repos(),['web','api','web']);assert.deepEqual(projectHeads(t),['DEMO-001','DEMO-002'])
  const head=t.by('rows').querySelector('.group.lv-project');head.focus()
  head.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'ArrowDown',altKey:true,bubbles:true}));await t.tick(0);await t.tick(0)
  assert.deepEqual(projectHeads(t),['DEMO-002','DEMO-001'])
 }finally{t.close()}
})

// ---- v0.8.2 group sort, drag lock, 待我審核 and the first-run Bot note ------------------------------------------------
const setGroupSort=async(t:any,v:string)=>{t.by('groupSort').value=v;t.by('groupSort').dispatchEvent(new t.win.Event('change'));await t.tick(0)}
const LOCK_TIP='自動排序中，請切換回自訂排序後再調整順序。'
test('DOM v0.8.2 group sort: apart from the PR sort; an automatic sort locks the drag, keeps the custom order, and 自訂排序 brings it back at once',async()=>{
 const t=await setup({introDismissed:true})
 try{
  t.state.realPaging=true;t.state.rows=twoProjects(t);fakeLayout(t)
  await t.complete()
  assert.deepEqual([...t.by('groupSort').options].map((o:any)=>o.textContent),['自訂排序','最後活動（新→舊）','最後活動（舊→新）','名稱（A→Z）','名稱（Z→A）'])
  assert.equal(t.by('groupSort').value,'custom');assert.equal(t.by('groupSortField').hidden,false);assert.equal(t.by('groupSortHint').hidden,true)
  assert.equal(t.callsOf('view.query').at(-1)!.input.page.groupSort,'custom')
  // A custom order first: DEMO-002 above DEMO-001.
  const head=t.by('rows').querySelector('.group.lv-project');head.focus()
  head.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'ArrowDown',altKey:true,bubbles:true}));await t.tick(0);await t.tick(0)
  assert.deepEqual(projectHeads(t),['DEMO-002','DEMO-001'])
  const custom=JSON.stringify(t.layoutStore.get(t.LBASE)),moves=t.callsOf('layout.move').length
  // Name A→Z: the group order changes, the PR sort does not.
  await setGroupSort(t,'name-asc')
  const sent=t.callsOf('view.page').at(-1)!.input.page;assert.deepEqual([sent.groupSort,sent.sort,sent.desc],['name-asc','created',true])
  assert.deepEqual(projectHeads(t),['DEMO-001','DEMO-002'])
  assert.equal(t.by('rows').querySelectorAll('.grip').length,0,'no drag grip while sorted automatically')
  const locks=[...t.by('rows').querySelectorAll('.group.locked>.glock')] as any[]
  assert.equal(locks.length,5,'a grey lock on every project and repository header');assert.ok(locks.every(l=>l.title===LOCK_TIP&&l.classList.contains('i-lock')))
  assert.equal(t.by('groupSortHint').hidden,false);assert.match(t.by('groupSortHint').textContent,/自動排序中，已暫停拖曳，原自訂順序將保留。/)
  assert.equal(t.by('groupSortCustom').textContent,'切換回自訂排序')
  // Neither the keyboard nor a pointer on the lock reorders anything; the saved custom order stays as it was.
  const h1=t.by('rows').querySelector('.group.lv-project');h1.focus()
  h1.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'ArrowDown',altKey:true,bubbles:true}));await t.tick(0);await t.tick(0)
  pointer(t,locks[0],'pointerdown',105);pointer(t,locks[0],'pointermove',300);pointer(t,locks[0],'pointerup',300);await t.tick(0)
  assert.equal(t.callsOf('layout.move').length,moves);assert.equal(JSON.stringify(t.layoutStore.get(t.LBASE)),custom)
  assert.deepEqual(projectHeads(t),['DEMO-001','DEMO-002'])
  await setGroupSort(t,'name-desc');assert.deepEqual(projectHeads(t),['DEMO-002','DEMO-001'])
  await new Promise(r=>setTimeout(r,350))
  assert.equal(t.storage.get('prefs').groupSort,'name-desc');assert.equal(t.storage.get('prefs').sort,'created-desc')
  // The quick action: custom order and drag at once, no dialog.
  await setGroupSort(t,'name-asc')
  t.by('groupSortCustom').click();await t.tick(0)
  assert.equal(t.by('groupSort').value,'custom');assert.equal(t.by('groupSortHint').hidden,true)
  assert.deepEqual(projectHeads(t),['DEMO-002','DEMO-001'],'the custom order is back as it was')
  assert.equal(t.by('rows').querySelectorAll('.glock').length,0);assert.equal(t.by('rows').querySelectorAll('.group.lv-project>.grip').length,2)
  assert.equal(t.win.document.querySelector('[role=dialog]:not([hidden]),[role=alertdialog]:not([hidden])'),null)
  await new Promise(r=>setTimeout(r,350));assert.equal(t.storage.get('prefs').groupSort,'custom')
  // Project-only grouping: projects only; the mixed list hides the group sort.
  await setGroupSort(t,'name-asc')
  t.by('groupMenu').querySelector('[data-group=project]').click();await t.tick(0)
  assert.deepEqual(projectHeads(t),['DEMO-001','DEMO-002']);assert.equal(t.by('groupSortField').hidden,false)
  t.by('groupMenu').querySelector('[data-group=none]').click();await t.tick(0)
  assert.equal(t.by('groupSortField').hidden,true,'no group sort without groups');assert.equal(t.by('groupSortHint').hidden,true)
  assert.equal(t.by('rows').querySelectorAll('.glock,.grip').length,0)
  t.by('groupMenu').querySelector('[data-group=tree]').click();await t.tick(0)
  assert.equal(t.by('groupSort').value,'name-asc','the choice is kept across grouping modes');assert.equal(t.by('groupSortHint').hidden,false)
 }finally{t.close()}
})
test('DOM v0.8.2 group sort survives a restart; last activity reads activity without changing the PR sort',async()=>{
 const t=await setup({introDismissed:true,storedPrefs:{groupSort:'activity-desc',sort:'title-asc',groupMode:'project'}})
 try{
  t.state.realPaging=true;t.state.rows=twoProjects(t)
  await t.complete();await t.tick(0)
  assert.equal(t.by('groupSort').value,'activity-desc');assert.equal(t.by('groupSortSearch').value,'最後活動（新→舊）')
  assert.equal(t.by('sort').value,'title-asc')
  const sent=t.callsOf('view.query').at(-1)!.input.page;assert.deepEqual([sent.groupSort,sent.sort,sent.groupMode],['activity-desc','title','project'])
  assert.ok(t.callsOf('view.activity').some((c:any)=>c.input.plan),'group activity sort asks for activity readings')
  assert.equal(t.by('groupSortHint').hidden,false)
 }finally{t.close()}
})
test('DOM v0.8.2 待我審核 is an icon with coloured text, not a button-like chip, in every view',async()=>{
 const t=await setup({introDismissed:true})
 try{
  t.state.rows[0].waitingMe=true
  await t.complete()
  const me=t.by('rows').querySelector('.badge.me')
  assert.ok(me&&me.tagName==='SPAN'&&me.classList.contains('i-eye'),'an eye icon on a plain span')
  assert.equal(me.textContent,'待我審核');assert.equal(me.getAttribute('role'),null);assert.equal(me.tabIndex,-1)
  const css=await readFile(new URL('../src/style.css',import.meta.url),'utf8'),block=css.slice(css.indexOf('/* ---- v0.8.2'))
  const rule=block.match(/\.badge\.me,\.dchips \.badge\.me\{([^}]*)\}/)![1]
  assert.match(rule,/background:none/);assert.match(rule,/border:0/);assert.match(rule,/color:var\(--me-fg\)/)
  assert.match(block,/:root\{--me-fg:var\(--t-teal\)\}/,'a tone colour defined for dark and light')
  assert.ok(!/overflow-x:\s*(auto|scroll)/.test(block),'no horizontal scrolling')
  t.by('viewMode').querySelector('[data-view=table]').click();await t.tick(0)
  assert.ok(t.by('rows').querySelector('td .badge.me.i-eye'))
 }finally{t.close()}
})
test('DOM v0.8.2 first-run step 3: the Bot note is a plain note, not a button, and says Bot and Soul are set up outside the dialog',async()=>{
 const t=await setup({introDismissed:true})
 try{
  const note=t.by('wzBotNote')
  assert.equal(note.tagName,'ASIDE');assert.equal(note.querySelectorAll('button,a,[role=button],[tabindex]').length,0)
  assert.deepEqual([...note.querySelectorAll('p')].map((p:any)=>p.textContent.trim()),['尚未建立審核 Bot？','你可以先完成首次設定，不需要立即建立 Bot。','完成後，請至 Orca 建立 Bot，並參考 TFS PR 外掛設定中的 Soul 範本進行配置。','Bot 建立及 Soul 設定不在此視窗內操作。'])
  assert.ok(note.closest('#wzPage3'))
 }finally{t.close()}
})

test('DOM v0.5.3 management: every project and repository, hidden ones marked, move buttons keep hidden places, reset keeps aliases, failures keep data',async()=>{
 const three=[{id:G(1),name:'DEMO-001',description:'範例一'},{id:G(2),name:'DEMO-002',description:'範例二'},{id:G(3),name:'DEMO-003',description:'範例三'}]
 const t=await setup({introDismissed:true,projects:three})
 try{
  t.state.realPaging=true;t.state.rows=twoProjects(t)
  await t.complete()
  await openLayoutManager(t)
  const lm=()=>[...t.by('layoutList').querySelectorAll(':scope>li')] as any[]
  assert.deepEqual(lm().map(li=>li.dataset.id),[G(1),G(2),G(3)],'DEMO-003 has no PR yet still listed')
  assert.equal(lm()[2].querySelector('.lm-hidden').textContent,'目前清單未顯示');assert.equal(lm()[0].querySelector('.lm-hidden'),null)
  // Move DEMO-003 (not in the list) up: the complete order changes, from the default order.
  lm()[2].querySelector('.lm-up').click();await t.tick(0)
  assert.deepEqual(t.layoutStore.get(t.LBASE).projects,[G(1),G(3),G(2)])
  assert.deepEqual(lm().map(li=>li.dataset.id),[G(1),G(3),G(2)])
  assert.deepEqual(projectHeads(t),['DEMO-001','DEMO-002'],'the list shows only what matches, in the shared order')
  // Repositories: expand, then move inside the project.
  lm()[0].querySelector('.lm-exp').click();await t.tick(0)
  const rl=()=>[...lm()[0].querySelectorAll('.lm-repo')] as any[]
  assert.deepEqual(rl().map(li=>li.dataset.label),['api','web'])
  rl()[1].querySelector('.lm-up').click();await t.tick(0)
  assert.deepEqual(t.layoutStore.get(t.LBASE).repos,{[G(1)]:[G(11),G(12)]})
  assert.deepEqual(rl().map(li=>li.dataset.label),['web','api'])
  // An alias, then reset the order: the alias stays.
  const a=lm()[1].querySelector('.lm-alias');a.value='報表';a.dispatchEvent(new t.win.Event('change'));await t.tick(0)
  t.by('layoutReset').click();await t.tick(0)
  assert.deepEqual(t.layoutStore.get(t.LBASE),{aliases:{[G(3)]:'報表'},projects:[],repos:{}})
  assert.deepEqual(lm().map(li=>li.dataset.id),[G(1),G(2),G(3)])
  assert.match(t.by('layoutStatus').textContent,/別名保留/)
  // A failed refresh keeps the list, the aliases and the order.
  t.state.inventoryFail=true;t.by('layoutRefresh').click();await t.tick(0)
  assert.deepEqual(lm().map(li=>li.dataset.id),[G(1),G(2),G(3)]);assert.match(t.by('layoutStatus').textContent,/保留既有別名與排序/)
  assert.deepEqual(t.layoutStore.get(t.LBASE).aliases,{[G(3)]:'報表'})
 }finally{t.close()}
})

test('DOM v0.5.3 layout survives a panel restart; another panel\'s change arrives as layout.changed',async()=>{
 const t=await setup({introDismissed:true})
 try{
  t.state.realPaging=true;t.state.rows=twoProjects(t)
  await t.layoutStore.load();await t.layoutStore.move(t.LBASE,'project','',[G(2),G(1)],[G(1),G(2)]);await t.layoutStore.setAlias(t.LBASE,G(2),'會員')
  await t.emit('layout.changed',t.layoutStore.dto(t.LBASE));await t.complete()
  assert.deepEqual(projectHeads(t),['會員','DEMO-001'])
 }finally{t.close()}
})

test('DOM v0.5.6 export to a file: Orca save dialog with a .json name, cancel and failure explained; hidden without files.saveAs',async()=>{
 const saved:any[]=[];let reply:any={status:'saved'}
 const t=await setup({introDismissed:true,files:{saveAs:async(o:any)=>{saved.push(o);if(reply instanceof Error)throw reply;return reply}}})
 try{
  assert.equal(t.by('exportFile').hidden,false)
  t.by('exportFile').click();await t.tick(0)
  assert.deepEqual(JSON.parse(JSON.stringify(t.callsOf('settings.export').at(-1)!.input)),{copy:false})
  assert.equal(saved.length,1);assert.match(saved[0].suggestedName,/^tfs-pr-settings-\d{8}\.json$/);assert.equal(saved[0].mimeType,'application/json');assert.equal(saved[0].data,'{"format":"orca-tfs-pr-settings"}')
  assert.match(t.by('exportStatus').textContent,/已存成 JSON 檔/)
  reply={status:'cancelled'};t.by('exportFile').click();await t.tick(0)
  assert.equal(t.by('exportStatus').textContent,'已取消，未儲存檔案。')
  reply=new Error('磁碟已滿');t.by('exportFile').click();await t.tick(0)
  assert.match(t.by('exportStatus').textContent,/另存失敗：磁碟已滿/);assert.equal(t.by('exportFile').disabled,false)
 }finally{t.close()}
 const plain=await setup({introDismissed:true})
 try{assert.equal(plain.by('exportFile').hidden,true)}finally{plain.close()}
})
test('DOM v0.5.6 import from a file: the file text fills the box and goes through the same preview',async()=>{
 const t=await setup({introDismissed:true})
 try{
  const input=t.by('importFileInput'),file=new t.win.File(['{"format":"orca-tfs-pr-settings","version":1}'],'tfs-pr-settings.json',{type:'application/json'})
  Object.defineProperty(input,'files',{configurable:true,get:()=>[file]})
  input.dispatchEvent(new t.win.Event('change'));await t.tick(0)
  assert.equal(t.by('importText').value,'{"format":"orca-tfs-pr-settings","version":1}')
  assert.equal(t.callsOf('settings.importPreview').at(-1)!.input.text,'{"format":"orca-tfs-pr-settings","version":1}')
  assert.match(t.by('importStatus').textContent,/無法匯入：測試用/)
  const big={name:'big.json',size:3*1024*1024,text:async()=>'x'}
  Object.defineProperty(input,'files',{configurable:true,get:()=>[big]})
  const before=t.callsOf('settings.importPreview').length
  input.dispatchEvent(new t.win.Event('change'));await t.tick(0)
  assert.match(t.by('importStatus').textContent,/檔案太大/);assert.equal(t.callsOf('settings.importPreview').length,before)
 }finally{t.close()}
})

// ---- v0.6.0 data storage (data center) ---------------------------------------------------------
test('v0.6.0 data storage: real status, the path in use apart from the one typed, size only on request',async()=>{
 const t=await setup()
 try{
  t.by('settingsBtn').click();await t.tick(0)
  t.by('storageSection').open=true;await t.tick(0)
  assert.equal(t.by('dcRoot').textContent,'C:\\Users\\demo\\AppData\\Local\\Orca-TFSPR')
  assert.match(t.by('dcState').textContent,/^正常 · 預設位置/)
  assert.match(t.by('dcSchema').textContent,/^1（資料中心識別碼 11111111…）/)
  assert.equal(t.by('dcSettings').textContent,'6 個檔案');assert.equal(t.by('dcRecords').textContent,'128 筆')
  assert.equal(t.by('dcBytes').textContent,'尚未計算');assert.equal(t.callsOf('dataCenter.measure').length,0,'no size scan when the page opens')
  t.by('dcMeasure').click();await t.tick(0)
  assert.match(t.by('dcBytes').textContent,/^12\.5 MB/)
  assert.equal(t.by('dataCenterAlert').hidden,true)
  assert.equal(t.by('dcPath').value,'C:\\Users\\demo\\AppData\\Local\\Orca-TFSPR','prefilled with the path in use')
  assert.equal(t.by('dcApply').disabled,true,'nothing to apply before a check')
  assert.equal(t.by('dcBrowse').textContent.trim(),'瀏覽…','v0.7.1: an in-panel folder browser (the host API has no folder picker)')
 }finally{t.close()}
})

test('v0.6.0 data storage: check → choose → apply; editing the path or a blocker disables apply; progress and result shown',async()=>{
 const t=await setup()
 try{
  const target='D:\\Orca\\TFS PR 資料'
  t.state.inspectHook=(input:any)=>({valid:true,path:input.path,state:'new',message:'資料夾不存在，套用時會建立新的資料中心。',modes:['migrate','fresh'],exists:false,current:false,isDefault:false,writable:true,writeError:'',reparse:false,storageId:null,schemaVersion:null,freeBytes:2*1073741824,incomplete:false,blocker:''})
  let applied:any=null
  t.state.applyHook=async(input:any)=>{applied=input;await t.emit('dataCenter.progress',{phase:'copy',done:5,total:10,message:'正在複製 5 / 10 個檔案…'});assert.equal(t.by('dcProgress').hidden,false);assert.equal(t.by('dcProgressText').textContent,'正在複製 5 / 10 個檔案…');assert.equal(t.by('dcApply').disabled,true,'no second apply while running');return {ok:true,status:{root:target},copied:{files:10,bytes:4096,records:3}}}
  t.by('settingsBtn').click();await t.tick(0);t.by('storageSection').open=true
  const path=t.by('dcPath');path.value=target;path.dispatchEvent(new t.win.Event('input'))
  t.by('dcCheck').click();await t.tick(0)
  assert.match(t.by('dcCheckResult').textContent,/套用時會建立新的資料中心/);assert.match(t.by('dcCheckResult').textContent,/讀寫及建立檔案：可/);assert.match(t.by('dcCheckResult').textContent,/可用空間：2\.00 GB/)
  const radios=[...t.by('dcModeList').querySelectorAll('input')] as any[]
  assert.deepEqual(radios.map(r=>r.value),['migrate','fresh']);assert.equal(radios.some(r=>r.checked),false,'the person chooses whether to move the data')
  assert.equal(t.by('dcApply').disabled,true)
  radios[0].checked=true;radios[0].dispatchEvent(new t.win.Event('change'));assert.equal(t.by('dcApply').disabled,false)
  path.value=target+'2';path.dispatchEvent(new t.win.Event('input'));assert.equal(t.by('dcApply').disabled,true,'a changed path needs a new check');assert.equal(t.by('dcResult').hidden,true)
  path.value=target;path.dispatchEvent(new t.win.Event('input'));t.by('dcCheck').click();await t.tick(0)
  const again=t.by('dcModeList').querySelector('input[value=migrate]');again.checked=true;again.dispatchEvent(new t.win.Event('change'))
  t.by('dcApply').click();await t.tick(0);await t.tick(0)
  assert.deepEqual(JSON.parse(JSON.stringify(applied)),{path:target,mode:'migrate'})
  assert.match(t.by('dcApplyStatus').textContent,/已切換到 D:\\Orca\\TFS PR 資料。已複製並驗證 10 個檔案（4\.0 KB，審核歷程 3 筆）；原位置的資料保留未刪除。/)
  assert.equal(t.by('dcProgress').hidden,true)
  // A writer running: the reason is shown and nothing can be applied.
  t.state.inspectHook=(input:any)=>({valid:true,path:input.path,state:'empty',message:'空資料夾，可建立新的資料中心。',modes:['migrate','fresh'],writable:true,freeBytes:null,blocker:'審核 Bot 中繼正在執行。'})
  path.value='E:\\x';path.dispatchEvent(new t.win.Event('input'));t.by('dcCheck').click();await t.tick(0)
  const r=t.by('dcModeList').querySelector('input');r.checked=true;r.dispatchEvent(new t.win.Event('change'))
  assert.match(t.by('dcCheckResult').textContent,/目前不能切換：審核 Bot 中繼正在執行/);assert.equal(t.by('dcApply').disabled,true)
  // An existing data center: one choice, already selected; a refused path offers nothing.
  t.state.inspectHook=(input:any)=>({valid:false,path:'',state:'invalid',message:'不可使用中繼的執行目錄。',modes:[],blocker:''})
  path.value='C:\\bad';path.dispatchEvent(new t.win.Event('input'));t.by('dcCheck').click();await t.tick(0)
  assert.equal(t.by('dcModes').hidden,true);assert.equal(t.by('dcApply').disabled,true);assert.match(t.by('dcCheckResult').textContent,/不可使用中繼的執行目錄/)
  t.by('dcCancel').click();assert.equal(path.value,'C:\\Users\\demo\\AppData\\Local\\Orca-TFSPR');assert.match(t.by('dcApplyStatus').textContent,/已取消/)
 }finally{t.close()}
})

test('v0.6.0 data storage: an unavailable data center is shown at the top with its reason and a way to the setting',async()=>{
 const t=await setup()
 try{
  t.state.dataCenter={state:'unavailable',root:'E:\\OrcaData\\TFS-PR-Browser',isDefault:false,defaultRoot:'C:\\Users\\demo\\AppData\\Local\\Orca-TFSPR',readOnly:false,error:{code:'drive_missing',message:'磁碟不存在或無法存取。外掛不會在別處另建資料中心。'},notice:'',busy:null,storageId:null,schemaVersion:null,stats:null,blocker:''}
  t.by('settingsBtn').click();await t.tick(0)
  assert.equal(t.by('dataCenterAlert').hidden,false);assert.match(t.by('dataCenterAlertText').textContent,/磁碟不存在.*TFS 查詢仍可使用/)
  assert.match(t.by('dcState').textContent,/^無法使用：磁碟不存在/);assert.equal(t.by('dcOpen').disabled,true);assert.equal(t.by('dcMeasure').disabled,true)
  t.by('dataCenterAlert').querySelector('[data-guide=storage]').click();await t.tick(0)
  assert.equal(t.by('storageSection').open,true);assert.equal(t.win.document.activeElement,t.by('dcPath'))
  t.by('dcDefault').click();assert.equal(t.by('dcPath').value,'C:\\Users\\demo\\AppData\\Local\\Orca-TFSPR')
 }finally{t.close()}
})

test('v0.6.0 data storage: after a switch the panel reads its preferences, colours and connection again from the new location',async()=>{
 const t=await setup({storedPrefs:{version:3,sort:'created-desc'},virtualTimers:true})
 try{
  t.storage.set('prefs',{version:3,sort:'title-asc',pageSize:50})
  const queries=t.callsOf('view.query').length
  await t.emit('dataCenter.changed',{state:'ready',root:'D:\\Orca\\TFS-PR-Browser',isDefault:false,defaultRoot:'C:\\x',readOnly:false,error:null,notice:'',storageId:'22222222-2222-4222-8222-222222222222',schemaVersion:1,stats:{settingsFiles:6,historyRecords:3,bytes:null,measuredAt:null},blocker:''})
  await t.tick(0)
  assert.equal(t.by('sort').value,'title-asc');assert.equal(t.by('pageSize').value,'50')
  assert.equal(t.by('dcRoot').textContent,'D:\\Orca\\TFS-PR-Browser')
  assert.ok(t.callsOf('view.query').length>queries,'the list is read again');assert.ok(t.callsOf('connection.get').length>=2)
  // The panel writes its settings through the worker (data center), never into Orca storage directly.
  t.by('sort').value='created-asc';t.by('sort').dispatchEvent(new t.win.Event('change'));await t.tick(350)
  assert.ok(t.callsOf('store.set').some(c=>c.input.key==='prefs'&&c.input.value.sort==='created-asc'))
 }finally{t.close()}
})

test('v0.6.0 data storage styles use the theme variables only (light and dark follow Orca)',async()=>{
 const css=await readFile(new URL('../src/style.css',import.meta.url),'utf8')
 const block=css.slice(css.indexOf('/* v0.6.0 data storage'),css.indexOf('/* ---- v0.7.1'))
 assert.ok(block.length>100)
 assert.ok(!/#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i.test(block),'no fixed colours: only var(--…)')
 assert.match(block,/var\(--line\)/);assert.match(block,/var\(--radius\)/)
})

// ---- v0.7.1 first-run setup (three steps) ------------------------------------------------------------------------
const FRESH={connection:{configured:false,base:''}}
const typeConn=(t:any,url:string)=>{t.by('introUrl').value=url;t.by('introUrl').dispatchEvent(new t.win.Event('input'))}
const wzStep=(t:any)=>[1,2,3].find(n=>!t.by('wzPage'+n).hidden)
const pickStore=(t:any,value:string)=>{const r=t.win.document.querySelector('input[name=wzStore][value='+value+']');r.checked=true;r.dispatchEvent(new t.win.Event('change'))}

test('首次設定：升級使用者（已有連線）不顯示設定，並明確記錄完成；說明可重新執行，關閉保存',async()=>{
 const t=await setup()
 try{
  assert.equal(t.by('onboarding').hidden,true,'a saved connection from an earlier version never shows the setup')
  assert.equal(t.storage.get('setup.v1')?.completed,true);assert.equal(t.storage.get('setup.v1')?.via,'upgrade')
  assert.equal(t.callsOf('view.query').length,1)
  const queries=t.callsOf('view.query').length
  t.by('helpBtn').click();await t.tick(0)
  t.by('replayIntro').click();await t.tick(0)
  assert.equal(t.by('onboarding').hidden,false);assert.equal(wzStep(t),1);assert.equal(t.by('helpPanel').open,false)
  assert.equal(t.by('introUrl').value,'https://tfs.example.com/tfs/DefaultCollection')
  assert.equal(t.by('dismissIntro').disabled,false)
  t.by('dismissIntro').click();await t.tick(0)
  assert.equal(t.by('onboarding').hidden,true);assert.equal(t.storage.get('setup.v1')?.via,'closed');assert.equal(t.storage.get('onboarding.v1.dismissed'),true)
  assert.equal(t.callsOf('view.query').length,queries,'replaying the setup sends no query')
  const again=await setup({introDismissed:true});try{assert.equal(again.by('onboarding').hidden,true);assert.equal(again.storage.has('setup.v1'),false,'a v0.4–v0.7.0 dismissal already counts as done')}finally{again.close()}
  const done=await setup({setup:{completed:true,at:'2026-12-01T00:00:00Z',via:'wizard'},connection:{configured:true,base:'https://tfs.example.com/tfs/DefaultCollection'}});try{assert.equal(done.by('onboarding').hidden,true)}finally{done.close()}
 }finally{t.close()}
})

test('首次設定：全新安裝必須先完成 TFS 連線；Escape、關閉與管理頁都無法略過，Tab 留在設定內',async()=>{
 const t=await setup({...FRESH,bots:{ok:true,bots:[],selected:'',relay:{running:false}}})
 try{
  assert.equal(t.by('onboarding').hidden,false);assert.equal(wzStep(t),1)
  assert.equal(t.by('connectionNotice').hidden,false);assert.equal(t.by('count').textContent,'尚未連線')
  assert.equal(t.callsOf('view.query').length,0,'no TFS query without a connection')
  assert.equal(t.by('dismissIntro').disabled,true);assert.equal(t.by('wzBack').hidden,true);assert.equal(t.by('wzLater').hidden,true)
  t.by('dismissIntro').click();await t.tick(0);assert.equal(t.by('onboarding').hidden,false)
  t.by('introUrl').dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));await t.tick(0)
  assert.equal(t.by('onboarding').hidden,false)
  t.by('settingsBtn').click();assert.equal(t.by('management').hidden,true)
  t.by('introUrl').focus();t.by('introUrl').dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Tab',shiftKey:true,bubbles:true,cancelable:true}))
  assert.equal(t.win.document.activeElement,t.by('wzNext'),'Shift+Tab from the first field wraps to the last action')
  t.by('wzNext').dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true}))
  assert.equal(t.win.document.activeElement,t.by('introUrl'))
  // Empty or invalid input is not saved and does not move on.
  t.by('wzNext').click();await t.tick(0)
  assert.match(t.by('introConnectionStatus').textContent,/請填入 TFS 網址（包含 Collection）/);assert.equal(wzStep(t),1);assert.equal(t.callsOf('connection.save').length,0)
  typeConn(t,'bad');t.by('wzNext').click();await t.tick(0)
  assert.match(t.by('introConnectionStatus').textContent,/未儲存/);assert.equal(wzStep(t),1);assert.equal(t.callsOf('view.query').length,0)
  // A valid URL is saved, the list starts and step 2 shows.
  typeConn(t,'https://tfs.example.com/tfs/DefaultCollection/')
  assert.equal(t.win.document.getElementById('introCollection'),null,'one TFS 網址 field, no separate Collection');assert.match(t.by('introUrlHint').textContent,/包含 Collection 的網址，例如 https:\/\/tfs\.example\.com\/tfs\/DefaultCollection/)
  t.by('introConnectionForm').dispatchEvent(new t.win.Event('submit',{cancelable:true}));await t.tick(0)
  assert.equal(t.callsOf('connection.save').at(-1)?.input.base,'https://tfs.example.com/tfs/DefaultCollection')
  assert.equal(wzStep(t),2);assert.equal(t.by('connectionNotice').hidden,true);assert.equal(t.callsOf('view.query').length,1)
  assert.equal(t.by('dismissIntro').disabled,false,'once connected the setup can be closed')
 }finally{t.close()}
})

test('首次設定：測試連線顯示 TFS 的實際結果與失敗原因，測試不會儲存',async()=>{
 const t=await setup(FRESH)
 try{
  t.by('introTest').click();await t.tick(0)
  assert.match(t.by('introConnectionStatus').textContent,/請先填入/);assert.equal(t.callsOf('connection.test').length,0)
  typeConn(t,'https://tfs.example.com/tfs/DefaultCollection')
  t.state.testHook=()=>({ok:true,user:'王小明',projects:1,base:'https://tfs.example.com/tfs/DefaultCollection'})
  t.by('introTest').click();await t.tick(0)
  assert.equal(t.callsOf('connection.test').at(-1)?.input.base,'https://tfs.example.com/tfs/DefaultCollection')
  assert.match(t.by('introConnectionStatus').textContent,/連線成功：TFS 以「王小明」身分登入，可讀取專案清單。（尚未儲存）/)
  assert.equal(t.by('introConnectionStatus').dataset.state,'ok')
  t.state.testHook=()=>({ok:true,user:'王小明',projects:0,base:'https://tfs.example.com/tfs/DefaultCollection'})
  t.by('introTest').click();await t.tick(0)
  assert.match(t.by('introConnectionStatus').textContent,/沒有可讀取的專案/);assert.equal(t.by('introConnectionStatus').dataset.state,'warn')
  t.state.testHook=()=>({ok:false,step:'connect',message:'HTTP 401：Windows 帳號沒有這個 TFS 的權限。',base:'https://tfs.example.com/tfs/DefaultCollection'})
  t.by('introTest').click();await t.tick(0)
  assert.equal(t.by('introConnectionStatus').textContent,'連線失敗：HTTP 401：Windows 帳號沒有這個 TFS 的權限。');assert.equal(t.by('introConnectionStatus').dataset.state,'bad')
  t.state.testHook=()=>{throw new Error('worker 無回應')}
  t.by('introTest').click();await t.tick(0)
  assert.match(t.by('introConnectionStatus').textContent,/無法測試：worker 無回應/);assert.equal(t.by('introTest').disabled,false)
  assert.equal(t.callsOf('connection.save').length,0,'testing never saves');assert.equal(t.callsOf('view.query').length,0)
 }finally{t.close()}
})

test('首次設定：預設位置直接沿用，不選 Bot 也能完成；完成狀態明確保存',async()=>{
 const t=await setup({...FRESH,bots:{ok:true,bots:[],selected:'',relay:{running:false}}})
 try{
  typeConn(t,'https://tfs.example.com/tfs/DefaultCollection');t.by('wzNext').click();await t.tick(0)
  assert.equal(wzStep(t),2)
  assert.equal(t.by('wzDefaultPath').textContent,'C:\\Users\\demo\\AppData\\Local\\Orca-TFSPR','the existing default location, shown in full')
  assert.equal(t.win.document.querySelector('input[name=wzStore]:checked')?.value,'default')
  assert.equal(t.by('wzPathBox').hidden,true)
  t.by('wzNext').click();await t.tick(0)
  assert.equal(wzStep(t),3);assert.equal(t.callsOf('dataCenter.apply').length,0,'the default in use is kept, nothing is switched')
  assert.equal(t.by('wzLater').hidden,false);assert.equal(t.by('wzNext').textContent,'完成設定')
  assert.match(t.by('wzBotStatus').textContent,/Orca 目前沒有可用的 Bot。可以先完成設定/);assert.equal(t.by('wzBot').disabled,true)
  t.by('wzBack').click();await t.tick(0);assert.equal(wzStep(t),2)
  t.by('wzNext').click();await t.tick(0);assert.equal(wzStep(t),3)
  t.by('wzLater').click();await t.tick(0)
  assert.equal(t.by('onboarding').hidden,true)
  assert.equal(t.storage.get('setup.v1')?.completed,true);assert.equal(t.storage.get('setup.v1')?.via,'wizard');assert.equal(t.storage.get('onboarding.v1.dismissed'),true)
  assert.equal(t.callsOf('bot.select').length,0,'no Bot was chosen');assert.equal(t.win.document.activeElement,t.by('search'))
  // Nothing about Bots was created or installed.
  assert.equal(t.calls.some(c=>/factory|soul|install/i.test(c.name)&&c.name!=='soul.templates'),false)
 }finally{t.close()}
})

test('首次設定：自訂位置可瀏覽 C／D／E 磁碟與資料夾，先檢查再複製設定並切換',async()=>{
 const t=await setup(FRESH)
 try{
  t.state.foldersHook=(input:any)=>{
   if(!input.path)return {ok:true,path:'',parent:'',drives:[{root:'C:\\',label:'系統',type:'Fixed',usable:true,freeBytes:5*1073741824},{root:'D:\\',label:'資料',type:'Fixed',usable:true,freeBytes:80*1073741824},{root:'E:\\',label:'',type:'Removable',usable:true,freeBytes:null},{root:'Z:\\',label:'',type:'Network',usable:false,freeBytes:null}],folders:[],truncated:false,dataCenter:null}
   if(input.path==='D:\\')return {ok:true,path:'D:\\',parent:'',drives:[],folders:[{name:'Orca',path:'D:\\Orca',dataCenter:false},{name:'舊資料',path:'D:\\舊資料',dataCenter:true}],truncated:false,dataCenter:null}
   if(input.path==='D:\\Orca')return {ok:true,path:'D:\\Orca',parent:'D:\\',drives:[],folders:[],truncated:false,dataCenter:null}
   return {ok:false,path:input.path,message:'找不到這個資料夾。'}
  }
  t.state.inspectHook=(input:any)=>({valid:true,path:input.path,state:'empty',message:'空資料夾，可建立新的資料中心。',modes:['migrate','fresh'],exists:true,current:false,isDefault:false,writable:true,writeError:'',reparse:false,storageId:null,schemaVersion:null,freeBytes:80*1073741824,incomplete:false,cloud:'',blocker:''})
  let applied:any=null
  t.state.applyHook=(input:any)=>{applied=input;return {ok:true,status:{state:'ready',root:input.path,isDefault:false,defaultRoot:'C:\\Users\\demo\\AppData\\Local\\Orca-TFSPR',readOnly:false,error:null,notice:'',busy:null,storageId:'11111111-2222-4333-8444-555555555555',schemaVersion:2,stats:null,blocker:''},copied:{files:7,bytes:4096,records:12}}}
  typeConn(t,'https://tfs.example.com/tfs/DefaultCollection');t.by('wzNext').click();await t.tick(0)
  pickStore(t,'custom');await t.tick(0)
  assert.equal(t.by('wzPathBox').hidden,false)
  t.by('wzBrowse').click();await t.tick(0)
  const browser=t.by('wzBrowser');assert.equal(browser.hidden,false);assert.equal(t.by('wzBrowse').getAttribute('aria-expanded'),'true')
  const drives=[...browser.querySelectorAll('.fbitem')] as any[]
  assert.deepEqual(drives.map(b=>b.querySelector('.fbname').textContent),['C:\\ 系統','D:\\ 資料','E:\\','Z:\\'])
  assert.equal(drives[3].disabled,true,'a network drive is listed but not usable')
  drives[1].click();await t.tick(0)
  assert.equal(browser.querySelector('.fbpath').textContent,'D:\\')
  assert.equal(t.buttons(browser,'選擇這個資料夾')[0].disabled,true,'a drive root cannot be the data center')
  assert.equal(browser.querySelector('.pill.dc')?.textContent,'資料中心','an existing data center is marked')
  ;([...browser.querySelectorAll('.fbitem')] as any[]).find(b=>b.title==='D:\\Orca').click();await t.tick(0)
  t.buttons(browser,'選擇這個資料夾')[0].click();await t.tick(0)
  assert.equal(t.by('wzPath').value,'D:\\Orca');assert.equal(browser.hidden,true)
  assert.equal(t.callsOf('dataCenter.inspect').at(-1)?.input.path,'D:\\Orca','choosing a folder checks it')
  assert.match(t.by('wzCheckResult').textContent,/完整路徑D:\\Orca/);assert.match(t.by('wzCheckResult').textContent,/可用空間80\.00 GB/)
  assert.equal(t.by('wzNext').textContent,'複製設定並切換')
  t.by('wzNext').click();await t.tick(0);await t.tick(0)
  assert.deepEqual(JSON.parse(JSON.stringify(applied)),{path:'D:\\Orca',mode:'migrate'})
  assert.match(t.by('wzStorageStatus').textContent,/已切換到 D:\\Orca。已複製並驗證 7 個檔案（審核歷程 12 筆）；原位置的資料保留未刪除。/)
  assert.equal(wzStep(t),3)
 }finally{t.close()}
})

test('首次設定：既有資料中心先驗證 Manifest 並預覽，再使用並恢復其 TFS 連線；不覆蓋任何資料',async()=>{
 const t=await setup(FRESH)
 try{
  const target='E:\\Backup\\TFS-PR-Browser'
  t.state.inspectHook=(input:any)=>input.path===target
   ?{valid:true,path:target,state:'center',message:'這是既有的資料中心，可以直接使用。',modes:['use'],exists:true,current:false,isDefault:false,writable:true,writeError:'',reparse:false,storageId:'99999999-2222-4333-8444-555555555555',schemaVersion:2,freeBytes:null,incomplete:false,cloud:'',blocker:'',preview:{createdAt:'2026-10-01T08:00:00Z',settings:['connection.json','preferences.json'],connection:'https://tfs.example.com/tfs/OtherCollection',engine:'sqlite',reviewHistory:'pr-logs',historyRecords:345}}
   :{valid:true,path:input.path,state:'empty',message:'空資料夾，可建立新的資料中心。',modes:['migrate','fresh'],exists:true,current:false,isDefault:false,writable:true,writeError:'',reparse:false,storageId:null,schemaVersion:null,freeBytes:null,incomplete:false,cloud:'',blocker:''}
  let applied:any=null
  t.state.applyHook=(input:any)=>{applied=input;t.state.connectionAfter={configured:true,base:'https://tfs.example.com/tfs/OtherCollection'};return {ok:true,status:{state:'ready',root:target,isDefault:false,defaultRoot:'C:\\x',readOnly:false,error:null,notice:'',busy:null,storageId:'99999999-2222-4333-8444-555555555555',schemaVersion:2,stats:null,blocker:''}}}
  typeConn(t,'https://tfs.example.com/tfs/DefaultCollection');t.by('wzNext').click();await t.tick(0)
  pickStore(t,'existing');await t.tick(0)
  // An empty folder is not a data center: nothing to use, and nothing is created here.
  t.by('wzPath').value='E:\\Empty';t.by('wzPath').dispatchEvent(new t.win.Event('input'));t.by('wzCheck').click();await t.tick(0)
  assert.match(t.by('wzCheckResult').textContent,/不是既有的資料中心（找不到 manifest\.json）/)
  t.by('wzNext').click();await t.tick(0);assert.equal(wzStep(t),2);assert.equal(t.callsOf('dataCenter.apply').length,0)
  t.by('wzPath').value=target;t.by('wzPath').dispatchEvent(new t.win.Event('input'));t.by('wzCheck').click();await t.tick(0)
  const text=t.by('wzCheckResult').textContent
  assert.match(text,/外掛設定2 個檔案（connection\.json、preferences\.json）/);assert.match(text,/TFS 連線https:\/\/tfs\.example\.com\/tfs\/OtherCollection/)
  assert.match(text,/PR 審核歷程345 筆（SQLite，pr-logs）/);assert.match(text,/資料格式版本2（識別碼 99999999…）/)
  assert.match(text,/目前位置的資料保留不刪除，也不會合併/)
  assert.equal(t.by('wzNext').textContent,'使用此資料中心並繼續')
  t.by('wzNext').click();await t.tick(0);await t.tick(0)
  assert.deepEqual(JSON.parse(JSON.stringify(applied)),{path:target,mode:'use'},'use, never fresh or migrate: nothing is overwritten')
  assert.match(t.by('wzStorageStatus').textContent,/已恢復這個資料中心的 TFS 連線：https:\/\/tfs\.example\.com\/tfs\/OtherCollection/)
  assert.equal(t.by('connUrl').value,'https://tfs.example.com/tfs/OtherCollection')
  assert.equal(wzStep(t),3)
 }finally{t.close()}
})

test('首次設定：可選擇 Orca 既有的 Bot，只寫入關聯；暫停的 Bot 不可選',async()=>{
 const t=await setup({...FRESH,bots:{ok:true,bots:[{id:G(500),name:'審核助手',paused:false},{id:G(501),name:'已停用',paused:true}],selected:'',relay:{running:false}}})
 try{
  typeConn(t,'https://tfs.example.com/tfs/DefaultCollection');t.by('wzNext').click();await t.tick(0)
  t.by('wzNext').click();await t.tick(0);assert.equal(wzStep(t),3)
  const options=[...t.by('wzBot').options] as any[]
  assert.deepEqual(options.map(o=>o.textContent),['（稍後設定，不選 Bot）','審核助手','已停用（已暫停）']);assert.equal(options[2].disabled,true)
  t.by('wzBot').value=G(500);t.by('wzBot').dispatchEvent(new t.win.Event('change'))
  assert.match(t.by('wzBotStatus').textContent,/送 Bot 審核會交給「審核助手」/)
  t.by('wzNext').click();await t.tick(0)
  assert.equal(t.callsOf('bot.select').at(-1)?.input.botId,G(500));assert.equal(t.by('onboarding').hidden,true)
  assert.equal(t.by('botSummary').textContent,'審核助手');assert.equal(t.storage.get('setup.v1')?.completed,true)
 }finally{t.close()}
})

// ---- v0.7.1 settings tabs and Soul reference templates ---------------------------------------------------------------
const SOUL_LIST=[
 {id:'comprehensive',name:'綜合 PR 審核',recommended:true,summary:'一般團隊的預設選擇。',focus:['正確性','資安','效能'],file:'comprehensive.md',markdown:'# 綜合 PR 審核\n\n你是資深審核者。\n\n## 嚴重度\n\n| 等級 | 說明 |\n|---|---|\n| 🔴 嚴重 | 會出事 |\n'},
 {id:'security',name:'資安審核',recommended:false,summary:'只看資安。',focus:['注入','授權'],file:'security.md',markdown:'# 資安審核\n\n專注資安。\n'},
 {id:'testing',name:'測試品質審核',recommended:false,summary:'只看測試。',focus:['覆蓋'],file:'testing.md',markdown:'# 測試品質審核\n\n專注測試。\n'}]
const openSettings=async(t:any,page:string)=>{t.by('settingsBtn').click();t.win.document.querySelector('[data-settings="'+page+'"]').click();await t.tick(0)}

test('設定分頁：一般設定、審核 Bot、專案關聯、Soul 範本與更新紀錄五頁，卡片可展開且有狀態',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete()
  t.by('settingsBtn').click();await t.tick(0)
  const tabs=[...t.win.document.querySelectorAll('#settingsNav [data-settings]')] as any[]
  assert.deepEqual(tabs.map(b=>b.dataset.settings),['settingsPanel','botPanel','linksPanel','soulPanel','whatsNewPanel'])
  assert.deepEqual(tabs.map(b=>b.textContent.trim()),['一般設定','審核 Bot','專案關聯','Soul 範本','更新紀錄'])
  const cards=[...t.by('settingsPanel').querySelectorAll('details.card')] as any[]
  assert.deepEqual(cards.map(c=>c.querySelector('summary strong').textContent),['TFS 連線','資料儲存','自動同步與通知','PR 核准','效能及快取','個人偏好','專案與存放庫管理','匯出及匯入設定','診斷資訊'])
  for(const c of cards)assert.ok(c.querySelector('summary small')?.textContent,'each card has a short description')
  assert.equal(t.by('connState').textContent,'已連線');assert.equal(t.by('connState').dataset.state,'ok')
  assert.equal(t.by('cacheState').textContent,'平衡')
  assert.equal(t.by('connUrl').value,'https://tfs.example.com/tfs/DefaultCollection');assert.equal(t.win.document.getElementById('connCollection'),null,'one field: no separate Collection')
  // The settings connection form has the same test and save as the setup.
  t.state.testHook=()=>({ok:false,step:'projects',message:'HTTP 403：這個帳號無法讀取專案清單。',base:'https://tfs.example.com/tfs/DefaultCollection'})
  t.by('connTest').click();await t.tick(0);assert.match(t.by('connectionStatus').textContent,/連線失敗：HTTP 403/)
  t.by('connUrl').value='https://tfs.example.com/tfs/Other/';t.by('connUrl').dispatchEvent(new t.win.Event('input'))
  t.by('connectionForm').dispatchEvent(new t.win.Event('submit',{cancelable:true}));await t.tick(0)
  assert.equal(t.callsOf('connection.save').at(-1)?.input.base,'https://tfs.example.com/tfs/Other')
  // Project links stay their own page: Orca workspace ↔ TFS repository, with no Bot choice there.
  t.win.document.querySelector('[data-settings="linksPanel"]').click();await t.tick(0)
  assert.equal(t.by('linksPanel').open,true);assert.equal(t.by('linksPanel').querySelector('select#bot'),null)
 }finally{t.close()}
})

test('Bot 頁：只關聯既有 Bot；沒有可用 Bot 時提示在 Orca 建立並連到 Soul 範本，不建立任何東西',async()=>{
 const t=await setup({introDismissed:true,bots:{ok:true,bots:[{id:G(501),name:'Paused',paused:true}],selected:'',relay:{running:false}}})
 try{
  await t.complete()
  assert.equal(t.by('botPanel').open,false);assert.equal(t.by('management').hidden,true)
  await openSettings(t,'botPanel')
  assert.equal(t.by('botPanel').open,true);assert.equal(t.by('botGuide').hidden,false);assert.equal(t.by('botGuide').classList.contains('attention'),true)
  assert.match(t.by('botGuideLead').textContent,/還沒有可用的審核 Bot/)
  assert.equal(t.by('botState').textContent,'未設定')
  const send=t.buttons(t.by('rows'),'送審')[0];assert.equal(send.disabled,true)
  assert.equal(t.win.document.querySelector('#botPanel textarea'),null,'no SOUL text to write into a Bot')
  t.by('openSoulTemplates').click();await t.tick(0)
  assert.equal(t.by('soulPanel').open,true);assert.equal(t.callsOf('soul.templates').length,1)
  await openSettings(t,'botPanel')
  t.setBots({ok:true,bots:[{id:G(500),name:'PR 審核',paused:false}],selected:G(500),relay:{running:true}})
  t.by('reloadBots').click();await t.tick(0)
  assert.equal(t.by('botGuide').classList.contains('attention'),false);assert.equal(t.buttons(t.by('rows'),'送審')[0].disabled,false)
  assert.equal(t.by('botSummary').textContent,'PR 審核');assert.equal(t.by('botState').textContent,'使用中：PR 審核')
  assert.equal(t.calls.some(c=>/factory|defaultSoul|writeSoul$/.test(c.name)),false)
 }finally{t.close()}
})

test('Soul 範本：列出範本、預設推薦、預覽與 Markdown 原文切換、方向鍵選擇',async()=>{
 const t=await setup({introDismissed:true,soul:{ok:true,templates:SOUL_LIST}})
 try{
  await openSettings(t,'soulPanel')
  const items=[...t.by('soulList').querySelectorAll('[role=radio]')] as any[]
  assert.equal(items.length,3);assert.equal(items[0].getAttribute('aria-checked'),'true');assert.equal(items[0].querySelector('.pill.rec')?.textContent,'推薦')
  assert.equal(t.by('soulName').textContent,'綜合 PR 審核');assert.equal(t.by('soulBadge').hidden,false);assert.equal(t.by('soulSummary').textContent,'一般團隊的預設選擇。')
  assert.deepEqual([...t.by('soulFocus').children].map((li:any)=>li.textContent),['正確性','資安','效能'])
  assert.equal(t.by('soulPreview').hidden,false);assert.equal(t.by('soulSource').hidden,true)
  assert.equal(t.by('soulPreview').querySelector('.md-h1')?.textContent,'綜合 PR 審核');assert.ok(t.by('soulPreview').querySelector('table'),'the severity table renders')
  t.by('soulModeSource').click()
  assert.equal(t.by('soulSource').hidden,false);assert.equal(t.by('soulSource').value,SOUL_LIST[0].markdown);assert.equal(t.by('soulModeSource').getAttribute('aria-pressed'),'true')
  t.by('soulModePreview').click();assert.equal(t.by('soulPreview').hidden,false)
  items[1].click();await t.tick(0)
  assert.equal(t.by('soulName').textContent,'資安審核');assert.equal(t.by('soulBadge').hidden,true)
  t.by('soulList').dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}))
  assert.equal(t.by('soulName').textContent,'測試品質審核');assert.equal(t.win.document.activeElement?.dataset.id,'testing')
  t.by('soulList').dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Home',bubbles:true,cancelable:true}))
  assert.equal(t.by('soulName').textContent,'綜合 PR 審核')
  // Read once per panel: reopening the page does not ask again.
  await openSettings(t,'botPanel');await openSettings(t,'soulPanel');assert.equal(t.callsOf('soul.templates').length,1)
 }finally{t.close()}
})

test('Soul 範本：一鍵複製只送範本 id；失敗時切到原文全選，提供手動複製；讀取失敗顯示原因',async()=>{
 const t=await setup({introDismissed:true,soul:{ok:true,templates:SOUL_LIST}})
 try{
  await openSettings(t,'soulPanel')
  t.setClipboard({copied:true,reason:''})
  t.by('soulCopy').click();await t.tick(0)
  assert.deepEqual(JSON.parse(JSON.stringify(t.callsOf('clipboard.writeSoulTemplate').at(-1)?.input)),{id:'comprehensive'})
  assert.equal(t.by('soulCopyStatus').textContent,'已複製「綜合 PR 審核」，請貼到 Orca Bot 的 SOUL.md。')
  t.setClipboard({copied:false,reason:'剪貼簿被其他程式占用'})
  t.by('soulCopy').click();await t.tick(0)
  assert.equal(t.by('soulSource').hidden,false,'the Markdown is shown for a manual copy')
  assert.match(t.by('soulSlot').textContent,/未自動複製（剪貼簿被其他程式占用）。下方原文已全選，請按 Ctrl\+C/)
  assert.equal(t.by('soulCopy').disabled,false)
  assert.equal(t.calls.some(c=>c.name==='bot.select'||c.name.startsWith('bots.')),false,'copying never touches a Bot')
 }finally{t.close()}
 const bad=await setup({introDismissed:true,soul:{ok:false,templates:[],error:'無法讀取 Soul 範本檔案（ENOENT）'}})
 try{
  await openSettings(bad,'soulPanel')
  assert.equal(bad.by('soulError').hidden,false);assert.match(bad.by('soulError').textContent,/無法讀取 Soul 範本：無法讀取 Soul 範本檔案（ENOENT）/)
  assert.equal(bad.by('soulView').hidden,true)
 }finally{bad.close()}
})

test('v0.7.1 styles: surfaces and text use Orca theme variables; fixed colours only in the dark/light tone palette',async()=>{
 const css=await readFile(new URL('../src/style.css',import.meta.url),'utf8')
 const block=css.slice(css.indexOf('/* ---- v0.7.1'))
 assert.ok(block.length>2000)
 const lines=block.split('\n').filter(l=>/#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i.test(l.replace(/url\("data:[^"]*"\)/g,'')))
 assert.ok(lines.length===2&&lines[0].startsWith(':root{--t-')&&lines[1].startsWith('html.light{--t-'),'only the tone palette, defined for both themes: '+lines.join(' | '))
 assert.match(block,/var\(--card\)/);assert.match(block,/var\(--line\)/);assert.match(block,/var\(--fg\)/)
 assert.ok(!/overflow-x:\s*(auto|scroll)/.test(block),'no horizontal scrolling in the settings')
})

// ---- v0.7.1 Bot routing in the list, the detail and the Bot page -------------------------------------------------
const TWO_BOTS={ok:true,bots:[{id:G(500),name:'PR 審核',paused:false},{id:G(501),name:'資安審核',paused:false},{id:G(502),name:'效能審核（名稱很長很長的審核 Bot）',paused:false}],selected:G(500),relay:{running:false}}
const rowEl=(t:any,id:number)=>[...t.by('rows').querySelectorAll('.pr')].find((el:any)=>el.querySelector('.meta .id')?.textContent==='#'+id) as any
const groupEl=(t:any,key:string)=>{const el=t.by('rows').querySelector('[data-key="g:'+key+'"]');return el?.classList.contains('group')?el:el?.querySelector('.group')}

test('Bot routing: single global Bot keeps every row sendable with a faint inherited mark and no header chips',async()=>{
 const t=await setup({introDismissed:true,bots:TWO_BOTS})
 try{
  await t.complete()
  for(const id of [1,2]){const m=rowEl(t,id).querySelector('.rbot');assert.ok(m.classList.contains('inherit'));assert.match(m.title,/預計審核 Bot：PR 審核（繼承全域預設）/)}
  assert.equal(t.by('rows').querySelectorAll('.gbot').length,0,'inherited levels show no header chip')
  assert.equal(t.buttons(rowEl(t,1),'送審')[0].disabled,false)
  assert.match(t.by('botChip').title,/全域預設審核 Bot：PR 審核/)
 }finally{t.close()}
})

test('Bot routing: project and repository Bots in headers, rows and detail; another Bot is never sent to',async()=>{
 const t=await setup({introDismissed:true,bots:TWO_BOTS})
 try{
  t.state.routing={projects:{[G(1)]:G(501)},repos:{[G(12)]:{projectId:G(1),botId:G(500)}}}
  await t.emit('botRouting.changed',{...t.state.routing,scope:'',loaded:true,error:''})
  t.by('reloadBots').click();await t.tick(0)  // the worker lists 資安審核 as associated (the routing names it)
  await t.complete()
  const pchip=groupEl(t,'p:'+G(1)).querySelector('.gbot');assert.equal(pchip.querySelector('.gbotname').textContent,'資安審核');assert.equal(pchip.classList.contains('bad'),false)
  const rchip=groupEl(t,'r:'+G(1)+'/'+G(12)).querySelector('.gbot');assert.equal(rchip.querySelector('.gbotname').textContent,'PR 審核','repository with its own Bot')
  assert.equal(groupEl(t,'r:'+G(1)+'/'+G(11)).querySelector('.gbot'),null,'a repository inheriting its project shows no chip')
  // web (G11) inherits the project: v0.8.0 it goes to 資安審核 (an associated Bot), with that Bot's own settings.
  const r1=rowEl(t,1),m1=r1.querySelector('.rbot');assert.ok(m1.classList.contains('own'));assert.match(m1.title,/資安審核（專案指定）/)
  const s1=t.buttons(r1,'送審')[0];assert.equal(s1.disabled,false);assert.match(s1.title,/送給「資安審核」審核/)
  // api (G12) names the global Bot itself: sendable.
  const r2=rowEl(t,2);assert.match(r2.querySelector('.rbot').title,/PR 審核（存放庫指定）/);assert.equal(t.buttons(r2,'送審')[0].disabled,false)
  // Detail says the same as the row, apart from the history's actual Bot.
  r1.querySelector('.title').click();await t.tick(0)
  const dr=t.by('detailContent').querySelector('.droute');assert.match(dr.textContent,/預設審核 Bot：資安審核（專案指定）/)
  assert.match(dr.title,/實際審核的 Bot/)
  const dsend=t.by('detailContent').querySelector('.detailactions button');assert.equal(dsend.textContent,'送 Bot 審核');assert.equal(dsend.disabled,false)
  assert.equal(t.callsOf('dispatch.send').length,0,'nothing was sent')
 }finally{t.close()}
})

test('Bot routing: changing the global Bot updates inheriting rows only; restore inheritance; Bot rename keeps the link; missing Bot is flagged',async()=>{
 const t=await setup({introDismissed:true,bots:TWO_BOTS})
 try{
  t.state.routing={projects:{},repos:{[G(12)]:{projectId:G(1),botId:G(502)}}}
  await t.emit('botRouting.changed',{...t.state.routing,scope:'',loaded:true,error:''});await t.complete()
  t.by('bot').value=G(501);t.by('bot').dispatchEvent(new t.win.Event('change'));await t.tick(0)
  assert.match(rowEl(t,1).querySelector('.rbot').title,/資安審核（繼承全域預設）/,'inherits the new global Bot')
  assert.match(rowEl(t,2).querySelector('.rbot').title,/效能審核/,'a repository with its own Bot is not affected')
  assert.equal(t.callsOf('bot.select').at(-1)?.input.botId,G(501))
  // Renamed in Orca: same ID, new name everywhere.
  t.setBots({...TWO_BOTS,selected:G(501),bots:TWO_BOTS.bots.map(b=>b.id===G(502)?{...b,name:'效能審核 v2'}:b)})
  t.by('reloadBots').click();await t.tick(0)
  assert.equal(groupEl(t,'r:'+G(1)+'/'+G(12)).querySelector('.gbotname').textContent,'效能審核 v2')
  // Deleted in Orca: flagged, not sendable.
  t.setBots({...TWO_BOTS,selected:G(501),bots:TWO_BOTS.bots.filter(b=>b.id!==G(502))})
  t.by('reloadBots').click();await t.tick(0)
  const chip=groupEl(t,'r:'+G(1)+'/'+G(12)).querySelector('.gbot');assert.ok(chip.classList.contains('bad'));assert.match(chip.title,/Bot 不存在/)
  assert.equal(t.buttons(rowEl(t,2),'送審')[0].disabled,true)
  // Restore inheritance from the worker side (another panel): back to the global Bot.
  t.state.routing={projects:{},repos:{}}
  await t.emit('botRouting.changed',{projects:{},repos:{},scope:'',loaded:true,error:''})
  assert.match(rowEl(t,2).querySelector('.rbot').title,/資安審核（繼承全域預設）/);assert.equal(t.buttons(rowEl(t,2),'送審')[0].disabled,false)
 }finally{t.close()}
})

test('Bot page: project → repository tree sets, shows and restores inheritance by IDs; separate from Orca project links',async()=>{
 const t=await setup({introDismissed:true,bots:TWO_BOTS})
 try{
  await t.complete()
  t.by('settingsBtn').click();t.win.document.querySelector('[data-settings="botPanel"]').click();await t.tick(0);await t.tick(0)
  assert.equal(t.by('botCardTitle').textContent,'審核 Bot')
  // v0.8.0: only associated Bots can be chosen for a project or repository.
  assert.deepEqual([...t.win.document.querySelector('#routingList select')?.options||[]].map((o:any)=>o.value).slice(1),[G(500)])
  t.linked.add(G(501));t.by('reloadBots').click();await t.tick(0)
  assert.equal(t.by('routingState').textContent,'全部繼承全域')
  const projects=()=>[...t.by('routingList').querySelectorAll(':scope>li.rtproj')] as any[]
  assert.deepEqual(projects().map(li=>li.querySelector('.rtlabel').textContent),['DEMO-001','DEMO-002'])
  const p1=()=>projects()[0]
  assert.match(p1().querySelector('select').options[0].textContent,/繼承全域預設（PR 審核）/)
  assert.match(p1().querySelector('.rtline').textContent,/繼承全域.*PR 審核/)
  // Project Bot.
  const sel=p1().querySelector('select');sel.value=G(501);sel.dispatchEvent(new t.win.Event('change'));await t.tick(0)
  assert.deepEqual(JSON.parse(JSON.stringify(t.callsOf('botRouting.set').at(-1)?.input)),{level:'project',projectId:G(1),repoId:'',botId:G(501)})
  assert.match(p1().querySelector('.rtline').textContent,/個別指定.*資安審核.*綜合/)
  assert.equal(p1().querySelector('.rtline .rtwarn'),null)
  assert.equal(t.by('routingState').textContent,'個別指定 1')
  // Expand: repositories inherit the project.
  p1().querySelector('.rttoggle').click();await t.tick(0)
  assert.equal(p1().querySelector('.rttoggle').getAttribute('aria-expanded'),'true')
  const repos=()=>[...p1().querySelectorAll('.rtrepo')] as any[]
  assert.deepEqual(repos().map(li=>li.querySelector('.rtlabel').textContent),['api','web'],'the same repository order as the list')
  const api=()=>repos()[0]
  assert.match(repos()[1].querySelector('select').options[0].textContent,/繼承專案（資安審核）/)
  assert.match(repos()[1].querySelector('.rtline').textContent,/繼承專案.*資安審核/)
  const rs=api().querySelector('select');rs.value=G(500);rs.dispatchEvent(new t.win.Event('change'));await t.tick(0)
  assert.deepEqual(JSON.parse(JSON.stringify(t.callsOf('botRouting.set').at(-1)?.input)),{level:'repo',projectId:G(1),repoId:G(12),botId:G(500)})
  assert.match(api().querySelector('.rtline').textContent,/個別指定.*PR 審核/)
  // The list follows at once.
  await t.complete();assert.equal(groupEl(t,'r:'+G(1)+'/'+G(12)).querySelector('.gbotname').textContent,'PR 審核')
  // Restore inheritance of the repository, then of the project.
  t.buttons(api(),'恢復繼承')[0].click();await t.tick(0)
  assert.equal(t.callsOf('botRouting.set').at(-1)?.input.botId,null);assert.match(api().querySelector('.rtline').textContent,/繼承專案/)
  t.buttons(p1().querySelector('.rthead'),'恢復繼承')[0].click();await t.tick(0)
  assert.equal(t.by('routingState').textContent,'全部繼承全域')
  // Filter by repository name opens the project.
  t.by('routingFilter').value='web';t.by('routingFilter').dispatchEvent(new t.win.Event('input'))
  assert.equal(projects().length,2);assert.equal(t.by('routingList').querySelectorAll('.rtrepo').length,2)
  // A failed save keeps the old choice and says why.
  t.by('routingFilter').value='';t.by('routingFilter').dispatchEvent(new t.win.Event('input'))
  t.state.routingFails=true;const s2=p1().querySelector('select');s2.value=G(502);s2.dispatchEvent(new t.win.Event('change'));await t.tick(0)
  assert.match(t.by('routingStatus').textContent,/未儲存：資料中心無法寫入/);assert.equal(p1().querySelector('select').value,'')
  // Orca project links stay on their own page and never write Bot routing.
  assert.equal(t.by('linksPanel').querySelector('.rtsel'),null);assert.equal(t.callsOf('links.set').length,0)
 }finally{t.close()}
})

test('v0.7.1 Bot routing styles use theme variables and the tone palette only',async()=>{
 const css=await readFile(new URL('../src/style.css',import.meta.url),'utf8')
 const block=css.slice(css.indexOf('/* v0.7.1 Bot routing'))
 assert.ok(block.length>1000)
 assert.ok(!/#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i.test(block),'no fixed colours')
 assert.match(block,/text-overflow:ellipsis/,'long Bot names are cut, with the full name in the tooltip')
})

test('v0.7.1 匯入預覽：Bot 關聯列出筆數、取代與這台電腦沒有的 Bot；找不到的全域 Bot 不可勾選；匯入後重新讀取 Bot 關聯',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete()
  t.state.importPreview={ok:true,plugin:'0.7.1',exportedAt:'2026-12-12T00:00:00Z',current:'https://tfs.example.com/tfs/DefaultCollection',parts:{
   dispatchBot:{found:false},botRouting:{collections:2,projects:3,repos:4,skipped:1,current:true,replaces:1,bots:2,unknownBots:1,readable:true}}}
  t.by('importText').value='{"format":"orca-tfs-pr-settings","version":1}';t.by('importPreview').click();await t.tick(0)
  const items=[...t.by('importParts').querySelectorAll('li')] as any[],byKey=(k:string)=>items.find(li=>li.querySelector('input').value===k)
  assert.equal(byKey('dispatchBot').querySelector('input').disabled,true,'a Bot this Orca does not have is never written')
  assert.match(byKey('dispatchBot').textContent,/這台電腦的 Orca 沒有這個 Bot，不會匯入；全域預設 Bot 維持不變/)
  const r=byKey('botRouting');assert.equal(r.querySelector('input').checked,true)
  assert.match(r.textContent,/專案與存放庫的預設 Bot2 個 Collection：專案指定 3 筆、存放庫指定 4 筆，1 筆格式不正確會略過；1 個 Collection 已有設定，會被取代。其中 1 個 Bot 這台電腦沒有/)
  t.state.importResult={done:{botRouting:2},failed:{},panel:{},base:'https://tfs.example.com/tfs/DefaultCollection'}
  t.state.routing={projects:{[G(1)]:G(501)},repos:{}}
  const before=t.callsOf('botRouting.get').length
  t.by('importApply').click();await t.tick(0);await t.tick(0)
  assert.deepEqual(JSON.parse(JSON.stringify(t.callsOf('settings.import').at(-1)?.input.parts)),['botRouting'])
  assert.match(t.by('importStatus').textContent,/已匯入：專案與存放庫的預設 Bot/)
  assert.ok(t.callsOf('botRouting.get').length>before,'the routing is read again after the import')
  // A routing document over the limits: kept and shown, with the reason.
  t.state.routingWarning='已儲存的 Bot 關聯：Collection 數（21）超過上限 20 個。既有設定全部保留並照常生效，但無法再新增；可先恢復繼承部分項目。'
  t.by('settingsBtn').click();t.win.document.querySelector('[data-settings="botPanel"]').click();await t.tick(0);await t.tick(0)
  assert.equal(t.by('routingLimit').hidden,false);assert.match(t.by('routingLimit').textContent,/超過上限 20 個.*全部保留/)
 }finally{t.close()}
})

// ---- v0.7.2: dispatch settings card, CLI task states in the list and the detail ----
test('v0.7.2 通訊與派送：派送方式、Agent、Model／Effort（可不選）、設定版本與過期提示',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete();await t.tick(0);t.by('botChip').click();await t.tick(0);await t.tick(0)
  const radio=(v:string)=>t.win.document.querySelector('input[name=dispatchMode][value='+v+']')
  assert.equal(radio('direct').checked,true);assert.equal(t.by('commModelRow').hidden,false)
  assert.equal(t.by('commModel').options[0].textContent,'Orca 預設');assert.equal(t.by('commModel').value,'')
  assert.equal([...t.by('commModel').options].some((o:any)=>o.value==='claude-opus-5-5'),true)
  assert.equal(t.by('commEffort').disabled,true,'Effort needs a Model first')
  assert.match(t.by('commAgent').textContent,/^claude（Bot「PR 審核」）/)
  assert.match(t.by('commCurrent').textContent,/直接派送 · Model Orca 預設 · 設定版本 1/)
  assert.equal(t.by('commSave').disabled,true)
  t.by('commModel').value='claude-sonnet-5-5';t.by('commModel').dispatchEvent(new t.win.Event('change'))
  assert.equal(t.by('commEffort').disabled,false);assert.deepEqual([...t.by('commEffort').options].map((o:any)=>o.value),['','low','medium'])
  t.by('commEffort').value='low';t.by('commEffort').dispatchEvent(new t.win.Event('change'))
  assert.equal(t.by('commSave').disabled,false)
  t.by('commSave').click();await t.tick(0);await t.tick(0)
  assert.equal(JSON.stringify(t.callsOf('bot.update')[0].input),JSON.stringify({botId:G(500),rev:1,mode:'direct',model:'claude-sonnet-5-5',effort:'low',reviewType:'comprehensive',customType:''}))
  assert.match(t.by('commSaveStatus').textContent,/已儲存/);assert.match(t.by('commCurrent').textContent,/Model claude-sonnet-5-5 · Effort low · 設定版本 2/)
  // The next send carries the revision the panel showed.
  t.sendReplies.push({state:'accepted',entry:null})
  t.by('pageBack').click();await t.tick(0)
  t.buttons(t.by('rows'),'送審')[0].click();await t.tick(0)
  assert.equal(t.callsOf('dispatch.send')[0].input.settingsRev,2)
  // Home Chat mode: Model / Effort are not used and hidden.
  t.by('botChip').click();await t.tick(0)
  radio('home').checked=true;radio('home').dispatchEvent(new t.win.Event('change'))
  assert.equal(t.by('commModelRow').hidden,true)
  t.by('commSave').click();await t.tick(0);await t.tick(0)
  assert.equal(JSON.stringify(t.callsOf('bot.update')[1].input),JSON.stringify({botId:G(500),rev:2,mode:'home',model:'',effort:'',reviewType:'comprehensive',customType:''}))
  assert.equal(t.by('commState').textContent,'Home Chat 主控')
  // Changed elsewhere meanwhile: refused, and the panel shows the stored settings again.
  t.setComm({settings:{...t.getComm().settings,mode:'direct',rev:7}})
  radio('direct').checked=true;radio('direct').dispatchEvent(new t.win.Event('change'))
  t.by('commSave').click();await t.tick(0);await t.tick(0)
  assert.match(t.by('commSaveStatus').textContent,/未儲存：Bot 設定已在其他地方變更/)
  assert.match(t.by('commCurrent').textContent,/設定版本 7/)
 }finally{t.close()}
})

test('v0.7.2 清單與詳情：CLI 任務八種狀態、接續追蹤／取消、ID 與錯誤收在診斷資訊',async()=>{
 const t=await setup({virtualTimers:true})
 const rows=t.state.rows,at=new Date().toISOString()
 const task=(i:number,state:string,extra:any={})=>({comm:2,prKey:rows[i].key,requestId:'0000000'+i+'-1111-4111-8111-111111111111',botId:G(500),botName:'PR 審核',mode:'direct',snapshot:{agent:'claude',model:'',effort:'',rev:1},reviewKind:'initial',chatMode:'review',at,updatedAt:at,sha:rows[i].sourceCommit,task:state,state:['queued'].includes(state)?'queued':['launching','sending'].includes(state)?'sending':'accepted',seq:3,attempts:{launch:1,send:1,errors:0,reads:2,sendChecks:0},...extra})
 try{
  t.setDispatch({[rows[0].key]:task(0,'queued',{attempts:{launch:0,send:0,errors:0,reads:0,sendChecks:0}}),[rows[1].key]:task(1,'reviewing',{chatId:'cccccccc-0000-4000-8000-000000000001',sendState:'sent'}),[rows[2].key]:task(2,'awaiting_result',{chatId:'cccccccc-0000-4000-8000-000000000002',sendState:'sent'})})
  await t.complete();await t.tick(0)
  const badges=()=>JSON.stringify(Object.fromEntries([...t.by('rows').querySelectorAll('article')].map((a:any)=>[a.querySelector('.title').textContent,a.querySelector('.badge.review')?.textContent])))
  assert.equal(badges(),JSON.stringify({'PR 標題 1':'排隊中','PR 標題 3':'等待結果','PR 標題 2':'審核中'}))
  assert.equal(/審核完成|審核通過/.test(t.by('rows').textContent),false)
  t.setDispatch({[rows[0].key]:task(0,'launching'),[rows[1].key]:task(1,'reviewing',{recovering:true,chatId:'cccccccc-0000-4000-8000-000000000001',sendState:'sent'}),[rows[2].key]:task(2,'failed',{taskCode:'bot_paused',taskNote:'Bot「PR 審核」已暫停，未送出。',state:'failed'})})
  await t.tick(20001);await t.tick(0)
  assert.equal(badges(),JSON.stringify({'PR 標題 1':'派送中','PR 標題 3':'執行失敗','PR 標題 2':'恢復追蹤中'}))
  // A completed task with a saved result, a task needing a person:
  const attention=task(1,'needs_attention',{taskCode:'tracking_expired',taskNote:'已追蹤超過 24 小時仍沒有最終結果；可按「接續追蹤」繼續等候同一個審核 Chat。',chatId:'cccccccc-0000-4000-8000-000000000001',orcaRequestId:'dddddddd-0000-4000-8000-000000000001',operationId:'1796378400000-'+'f'.repeat(32),homeWorktreeId:'folder:home',sendState:'sent',lastWait:{at,status:'timed_out'},lastError:{at,code:'timeout',message:'Orca CLI 逾時：agent wait'}})
  t.setDispatch({[rows[1].key]:attention,[rows[0].key]:task(0,'queued')})
  await t.tick(20001);await t.tick(0)
  const title=(n:number)=>[...t.by('rows').querySelectorAll('.title')].find((e:any)=>e.textContent==='PR 標題 '+n)
  title(2).click();await t.tick(0);await t.tick(0)
  const d=t.by('detailContent')
  assert.match(d.textContent,/需要確認（PR 審核）/);assert.match(d.textContent,/直接派送 · 審核 · Agent claude · Model Orca 預設/)
  assert.equal(d.textContent.includes('可按「接續追蹤」'),true)
  const diag=d.querySelector('.aitask-diag');assert.equal(diag.open,false)
  for(const v of [attention.requestId,attention.chatId,attention.orcaRequestId,attention.operationId,'timeout：Orca CLI 逾時：agent wait'])assert.equal(diag.textContent.includes(v),true,v)
  assert.equal(t.buttons(d,'取消').length,0)
  t.buttons(d,'接續追蹤')[0].click();await t.tick(0)
  assert.equal(JSON.stringify(t.callsOf('dispatch.resume')[0].input),JSON.stringify({key:rows[1].key}))
  title(1).click();await t.tick(0);await t.tick(0)
  assert.match(t.by('detailContent').textContent,/排隊中（PR 審核）/)
  t.buttons(t.by('detailContent'),'取消')[0].click();await t.tick(0)
  assert.equal(JSON.stringify(t.callsOf('dispatch.cancel')[0].input),JSON.stringify({key:rows[0].key}))
  // Completed (saved) before its history digest is read: 審核完成, never 已送達.
  t.setDispatch({[rows[2].key]:task(2,'completed',{chatId:'cccccccc-0000-4000-8000-000000000002',sendState:'sent'})})
  await t.tick(20001);await t.tick(0)
  assert.equal(JSON.parse(badges())['PR 標題 3'],'審核完成')
  // v0.7.2 acceptance: send_unknown is decided by a person — 已送達 (track by reading) or 確認未送出; no 接續追蹤, no 取消.
  const unsure=task(1,'needs_attention',{taskCode:'send_unknown',taskNote:'無法確認審核內容是否已送達（Orca 沒有明確回覆）；不會自動重送。',watch:true,state:'unknown',sendState:'unknown',chatId:'cccccccc-0000-4000-8000-000000000001',attempts:{launch:1,send:2,errors:1,reads:0,sendChecks:4},sends:[{n:1,at,outcome:'refused',code:'agent_busy'},{n:2,at,outcome:'lost',code:'timeout'}]})
  t.setDispatch({[rows[1].key]:unsure})
  await t.tick(20001);await t.tick(0)
  title(2).click();await t.tick(0);await t.tick(0)
  const u=t.by('detailContent')
  assert.match(u.textContent,/需要確認（PR 審核）/);assert.match(u.textContent,/不會自動重送/)
  assert.equal(t.buttons(u,'接續追蹤').length,0);assert.equal(t.buttons(u,'取消').length,0)
  assert.match(u.querySelector('.aitask-diag').textContent,/#1 refused（agent_busy）、#2 lost（timeout）/)
  assert.match(u.querySelector('.aitask-diag').textContent,/送達檢查 4/)
  t.buttons(u,'已送達，接續追蹤')[0].click();await t.tick(0)
  assert.equal(JSON.stringify(t.callsOf('dispatch.confirmSend')[0].input),JSON.stringify({key:rows[1].key,decision:'sent'}))
  title(2).click();await t.tick(0);await t.tick(0)
  t.buttons(t.by('detailContent'),'確認未送出')[0].click();await t.tick(0)
  assert.equal(JSON.stringify(t.callsOf('dispatch.confirmSend')[1].input),JSON.stringify({key:rows[1].key,decision:'not_sent'}))
 }finally{t.close()}
})

test('v0.7.3 共用審核 Skill：狀態與計數、搜尋、批次確認摘要、逐一結果、衝突要看差異並按兩次確認、SOUL 片段複製',async()=>{
 const SN='收到 TFS PR Browser 的正式審核任務時，必須遵循 tfspr-review Skill。'
 const STATES={not_installed:'未安裝',current:'已是最新版本',update_available:'可更新',newer_local:'本機版本較新',modified:'內容已被修改',corrupt:'安裝損毀',conflict:'同名 Skill 衝突',unknown:'無法確認',bot_unavailable:'Bot 不存在或不可用'}
 const long='效能與架構審核（夜間排程，只看 release 分支的大型 PR，名稱很長很長很長）'
 const bots=[{id:G(500),name:'PR 審核',agent:'claude',state:'current',installedVersion:'1.0.0',availableVersion:'1.0.0',message:'',access:{claude:{state:'available',via:'link',message:'.claude/skills 連結到 skills'},codex:{state:'missing',via:'',message:'.agents/skills 不存在'}}},{id:G(501),name:'資安審核',agent:'codex',state:'update_available',installedVersion:'0.9.0',availableVersion:'1.0.0',legacy:true,message:''},{id:G(502),name:long,agent:'claude',state:'not_installed',installedVersion:null,availableVersion:'1.0.0',message:''},{id:G(503),name:'邏輯審核',agent:'codex',state:'conflict',installedVersion:null,availableVersion:'1.0.0',message:'不是外掛安裝的'},{id:G(504),name:'已刪除',agent:'claude',state:'bot_unavailable',installedVersion:null,availableVersion:'1.0.0',message:'找不到資料夾'}]
 const calls:any[]=[]
 const t=await setup({introDismissed:true,skills:(name,input)=>{
  calls.push({name,input})
  if(name==='skills.list')return {ok:true,official:{name:'tfspr-review',version:'1.0.0',schemaVersion:2},states:STATES,bots:JSON.parse(JSON.stringify(bots)),soulSnippet:SN}
  if(name==='skills.diff')return {ok:true,botId:input.botId,files:[{path:'SKILL.md',state:'changed',diff:{added:1,removed:1,truncated:false,lines:[{op:'-',text:'舊'},{op:'+',text:'新'}]}}]}
  if(name==='skills.apply'){const results=input.items.map((it:any)=>it.botId===G(501)?{botId:it.botId,ok:false,code:'bot_busy',message:'有進行中的審核任務，已略過'}:{botId:it.botId,ok:true,code:'installed',message:'已安裝並驗證'});for(const r of results)if(r.ok){const b=bots.find(x=>x.id===r.botId)!;b.state='current';b.installedVersion='1.0.0'}return {ok:true,results,succeeded:results.filter((r:any)=>r.ok).length,unchanged:0,failed:results.filter((r:any)=>!r.ok).length}}
  if(name==='clipboard.writeSkillSnippet')return {copied:true,reason:''}
 }})
 try{
  await t.complete();await t.tick(0);t.by('botChip').click();await t.tick(0);await t.tick(0)
  // The dispatch card already reads the states (the global Bot's Skill), without opening the Skill card.
  // Acceptance fix: installed AND reachable by this Bot's agent (Claude through .claude/skills); never "loaded".
  assert.match(t.by('commSkill').textContent,/已安裝 1\.0\.0，Claude 可讀取/)
  assert.ok(!/已載入/.test(t.by('commSkill').textContent))
  assert.equal(t.by('skillCard').tagName,'DETAILS')
  assert.equal(t.by('skillVersion').textContent,'1.0.0');assert.match(t.by('skillProtocol').textContent,/schemaVersion 2/)
  const counts=t.by('skillCounts').textContent;assert.match(counts,/最新1/);assert.match(counts,/可更新1/);assert.match(counts,/未安裝1/);assert.match(counts,/需處理1/);assert.match(counts,/不可用1/)
  const rows=()=>[...t.by('skillList').querySelectorAll('.skrow')] as any[]
  assert.equal(rows().length,5)
  const rowOf=(n:string)=>rows().find(r=>r.querySelector('.skname').textContent===n)
  assert.equal(rowOf(long).querySelector('.skname').title,long,'long names keep a tooltip')
  assert.match(rowOf('資安審核').textContent,/舊版 tfspr-review-relay（保留）/)
  // Installed and per-agent availability are shown apart; Codex has no link here, and only new chats load the Skill.
  const acc=rowOf('PR 審核').querySelector('.skaccess');assert.ok(acc,'agent availability line')
  assert.match(acc.textContent,/Claude（本 Bot）：可讀取（連結）/);assert.match(acc.textContent,/Codex：缺少 skills 連結/);assert.match(acc.textContent,/新開的 Chat 才會載入/)
  assert.equal(acc.querySelector('.skagent').dataset.ok,'1')
  assert.match(t.by('skillCard').textContent,/兩者都不代表 AI 已載入/)
  // Only installable / updatable Bots can be selected.
  assert.equal(JSON.stringify(rows().map(r=>r.querySelector('input[type=checkbox]').disabled)),JSON.stringify([true,false,false,true,true]))
  // Search.
  t.by('skillFilter').value='codex';t.by('skillFilter').dispatchEvent(new t.win.Event('input'));assert.equal(rows().length,2)
  t.by('skillFilter').value='';t.by('skillFilter').dispatchEvent(new t.win.Event('input'))
  // Select all that need it → summary before running.
  t.by('skillSelectNeeded').click();assert.match(t.by('skillSelCount').textContent,/已選取 2 個/)
  t.by('skillBatch').click()
  assert.equal(t.by('skillConfirm').hidden,false);assert.match(t.by('skillConfirmTitle').textContent,/安裝 1 個、更新 1 個/)
  assert.equal(calls.filter(c=>c.name==='skills.apply').length,0,'nothing runs before the confirmation')
  t.by('skillConfirmGo').click();await t.tick(0);await t.tick(0);await t.tick(0)
  const apply=calls.filter(c=>c.name==='skills.apply');assert.equal(apply.length,1)
  assert.equal(JSON.stringify(apply[0].input.items.map((i:any)=>i.expect).sort()),JSON.stringify(['not_installed','update_available']))
  assert.equal(t.by('skillResults').hidden,false);assert.match(t.by('skillResultsTitle').textContent,/成功 1、未變更 0、失敗或略過 1/)
  const res=[...t.by('skillResultList').children] as any[]
  assert.equal(res.find(li=>/資安審核/.test(li.textContent)).className,'skip')
  assert.equal(res.find(li=>/已安裝並驗證/.test(li.textContent)).className,'ok')
  assert.equal(rowOf(long).dataset.state,'current','reloaded from the Bot homes after the run')
  // Conflict: show the differences first, then two presses to replace (with confirm:true).
  const view=[...rowOf('邏輯審核').querySelectorAll('button')].find((b:any)=>b.textContent==='檢視差異…') as any
  assert.ok(view);view.click();await t.tick(0);await t.tick(0)
  assert.ok(calls.some(c=>c.name==='skills.diff'&&c.input.botId===G(503)))
  assert.equal(rowOf('邏輯審核').querySelectorAll('.skdiff .del').length,1)
  const go=()=>[...rowOf('邏輯審核').querySelectorAll('button')].find((b:any)=>/取代/.test(b.textContent)) as any
  assert.match(go().textContent,/以官方 1\.0\.0 取代（先備份）/)
  go().click();await t.tick(0);assert.equal(calls.filter(c=>c.name==='skills.apply').length,1,'first press only arms')
  assert.equal(go().textContent,'確定取代？')
  go().click();await t.tick(0);await t.tick(0);await t.tick(0)
  const last=calls.filter(c=>c.name==='skills.apply').at(-1);assert.equal(JSON.stringify(last.input.items),JSON.stringify([{botId:G(503),expect:'conflict',confirm:true}]))
  // Soul snippet: preview and copy.
  assert.equal(t.by('skillSnippet').textContent,SN)
  t.by('skillCopySnippet').click();await t.tick(0);assert.match(t.by('skillCopyStatus').textContent,/已複製/)
 }finally{t.close()}
})

test('v0.7.3 共用審核 Skill：讀取失敗時不顯示假的成功；派送卡說明照常以完整內容送審',async()=>{
 const t=await setup({introDismissed:true,skills:name=>name==='skills.list'?{ok:false,bots:[],error:{message:'Orca CLI 沒有回應'}}:undefined})
 try{
  await t.complete();await t.tick(0);t.by('botChip').click();await t.tick(0);await t.tick(0)
  assert.match(t.by('skillStatus').textContent,/無法讀取 Skill 狀態：Orca CLI 沒有回應/)
  assert.equal(t.by('commSkill').textContent,'無法確認')
  assert.equal(t.by('skillBatch').disabled,true);assert.equal(t.by('skillSelectNeeded').disabled,true)
 }finally{t.close()}
})

test('v0.7.3 共用審核 Skill：收不到 skills.apply 的回應時不說「未執行」，改說結果不明並重新讀取實際狀態',async()=>{
 let state='not_installed',lists=0
 const t=await setup({introDismissed:true,skills:name=>{
  if(name==='skills.list'){lists++;return {ok:true,official:{name:'tfspr-review',version:'1.0.0',schemaVersion:2},states:{not_installed:'未安裝',current:'已是最新版本'},bots:[{id:G(500),name:'PR 審核',agent:'claude',state,installedVersion:state==='current'?'1.0.0':null,availableVersion:'1.0.0',message:''}],soulSnippet:'x'}}
  if(name==='skills.apply'){state='current';throw new Error('skills.apply answered with a non-JSON value')}
 }})
 try{
  await t.complete();await t.tick(0);t.by('botChip').click();await t.tick(0);await t.tick(0)
  const before=lists
  ;([...t.by('skillList').querySelectorAll('button')].find((b:any)=>b.textContent==='安裝') as any).click()
  await t.tick(0);await t.tick(0);await t.tick(0)
  assert.equal(t.by('skillResultsTitle').textContent,'執行結果不明')
  assert.match(t.by('skillResultList').textContent,/操作可能已完成/);assert.ok(!/未執行/.test(t.by('skillResultList').textContent))
  assert.ok(lists>before,'states read again');assert.equal(t.by('skillList').querySelector('.skrow').dataset.state,'current')
 }finally{t.close()}
})

test('v0.7.3 驗收補修：已安裝但本 Bot 的 Agent 讀不到（連結缺少或複本過期）時，通訊卡片說明會用完整審核內容，不宣稱可用',async()=>{
 const t=await setup({introDismissed:true,skills:name=>{
  if(name==='skills.list')return {ok:true,official:{name:'tfspr-review',version:'1.0.0',schemaVersion:2},states:{current:'已是最新版本'},bots:[{id:G(500),name:'PR 審核',agent:'claude',state:'current',installedVersion:'1.0.0',availableVersion:'1.0.0',message:'',access:{claude:{state:'stale',via:'copy',message:'.claude/skills 的複本與官方版本不同'},codex:{state:'available',via:'link',message:''}}}],soulSnippet:'x'}
 }})
 try{
  await t.complete();await t.tick(0);t.by('botChip').click();await t.tick(0);await t.tick(0)
  assert.match(t.by('commSkill').textContent,/已安裝 1\.0\.0，但本 Bot 的 Agent讀不到或無法確認（送審使用完整審核內容）/)
  t.by('skillCard').open=true
  const acc=t.by('skillList').querySelector('.skaccess') as any
  assert.match(acc.textContent,/Claude（本 Bot）：讀到的不是官方版本/);assert.equal(acc.querySelector('.skagent').dataset.ok,'0')
  assert.equal(acc.querySelector('.skagent').title,'.claude/skills 的複本與官方版本不同')
 }finally{t.close()}
})

test('v0.7.3 審核 Bot 頁：每張卡片可依標題收合；預設展開全域 Bot 與通訊，其餘收合；沒有 Bot 時自動展開建立說明',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete();await t.tick(0);t.by('botChip').click();await t.tick(0);await t.tick(0)
  const ids=['botCard','routingCard','commCard','skillCard','botGuide']
  for(const id of ids){assert.equal(t.by(id).tagName,'DETAILS',id);assert.equal(t.by(id).firstElementChild.tagName,'SUMMARY',id)}
  assert.equal(JSON.stringify(ids.map(id=>t.by(id).open)),JSON.stringify([true,false,true,false,false]))
  assert.equal(t.by('botCardTitle').closest('summary').parentElement.id,'botCard')
  t.by('botCard').querySelector('summary').click();await t.tick(0);assert.equal(t.by('botCard').open,false)
  t.by('routingCard').querySelector('summary').click();await t.tick(0);assert.equal(t.by('routingCard').open,true)
 }finally{t.close()}
 const n=await setup({introDismissed:true,bots:{ok:true,bots:[],selected:'',relay:{running:false}}})
 try{
  await n.complete();await n.tick(0);n.by('botChip').click();await n.tick(0);await n.tick(0)
  assert.equal(n.by('botGuide').open,true,'no usable Bot: the guide opens by itself')
  assert.ok(n.by('botGuide').classList.contains('attention'))
 }finally{n.close()}
})

// ---- v0.8.0 multi-Bot: split send button, one-off choice, confirm choices, history filters, Bot management ----
const twoLinked=async(t:any)=>{t.linked.add(G(501));t.profileEdits.set(G(501),{reviewType:'security',rev:1});t.by('reloadBots').click();await t.tick(0);await t.tick(0);await t.complete();await t.tick(0)}
const caretOf=(t:any,id:number)=>rowEl(t,id).querySelector('.sendcaret') as any
const menuItems=(t:any)=>[...t.win.document.querySelectorAll('.sendmenu .smitem')] as any[]

test('v0.8.0 split button: one Bot keeps the plain button; several Bots add a menu whose choice never sends',async()=>{
 const one=await setup({introDismissed:true})
 try{await one.complete();assert.equal(one.by('rows').querySelectorAll('.sendcaret').length,0,'a single Bot user sees no menu')}finally{one.close()}
 const t=await setup({introDismissed:true,bots:TWO_BOTS})
 try{
  await twoLinked(t)
  const caret=caretOf(t,1);assert.ok(caret,'several associated Bots: a menu next to the send button')
  assert.equal(caret.getAttribute('aria-haspopup'),'menu');assert.match(caret.title,/目前：PR 審核，預設/)
  caret.click();await t.tick(0)
  const menu=t.win.document.querySelector('.sendmenu');assert.equal(menu.hidden,false)
  const items=menuItems(t);assert.deepEqual(items.map(i=>i.querySelector('.smname').textContent),['PR 審核','資安審核'])
  assert.match(items[0].textContent,/全域預設/);assert.equal(items[1].querySelector('.smtype').textContent,'資安')
  assert.match(menu.textContent,/選擇後仍需按送審按鈕/)
  items[1].click();await t.tick(0);await t.tick(0)
  assert.equal(menu.hidden,true);assert.equal(t.callsOf('dispatch.send').length,0,'choosing a Bot sends nothing')
  assert.ok(caretOf(t,1).classList.contains('picked'));assert.match(caretOf(t,1).title,/資安審核，本次指定/)
  assert.equal(caretOf(t,2).classList.contains('picked'),false,'other PRs keep their default')
  assert.equal(t.callsOf('bot.select').length+t.callsOf('botRouting.set').length+t.callsOf('bot.update').length,0,'no default changed')
  // The menu offers 恢復預設 while a choice is made.
  caretOf(t,1).click();await t.tick(0)
  const reset=t.win.document.querySelector('.sendmenu .smitem.reset');assert.match(reset.textContent,/恢復預設（PR 審核）/)
  reset.click();await t.tick(0);await t.tick(0);assert.equal(caretOf(t,1).classList.contains('picked'),false)
  // Escape closes the menu without choosing.
  caretOf(t,1).click();await t.tick(0)
  t.win.document.querySelector('.sendmenu').dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await t.tick(0)
  assert.equal(t.win.document.querySelector('.sendmenu').hidden,true);assert.equal(caretOf(t,1).classList.contains('picked'),false)
 }finally{t.close()}
})

test('v0.8.0 one-off Bot: sent as a manual choice once; a failure keeps it (no automatic resend); success and switching PRs restore the default',async()=>{
 const t=await setup({introDismissed:true,bots:TWO_BOTS})
 try{
  await twoLinked(t)
  const key=t.state.rows[0].key,pick=async()=>{caretOf(t,1).click();await t.tick(0);menuItems(t)[1].click();await t.tick(0);await t.tick(0)}
  await pick()
  // The row shows the chosen Bot on the send button: its mark (same as in the menu and on results) and its name.
  const sb=()=>rowEl(t,1).querySelector('[data-send]') as any
  assert.ok(sb().classList.contains('picked'));assert.equal(sb().querySelector('.botmark').textContent,'資')
  assert.equal(sb().querySelector('.slong').textContent,'送「資安審核」');assert.equal(sb().querySelector('.sshort').textContent,'送審')
  assert.ok(rowEl(t,1).querySelector('.sendgroup').classList.contains('picked'))
  assert.equal(rowEl(t,2).querySelector('[data-send] .botmark'),null,'other PRs show their default')
  t.sendReplies.push({state:'error',error:{code:'bot_paused',message:'本次指定的 Bot「資安審核」已暫停，未送出。'}})
  sb().click();await t.tick(0);await t.tick(0)
  const first=t.callsOf('dispatch.send')[0].input
  assert.equal(first.botId,G(501));assert.equal(first.manual,true);assert.equal(first.key,key)
  assert.match(t.by('rows').textContent,/已暫停，未送出/)
  assert.ok(caretOf(t,1).classList.contains('picked'),'the choice stays after a failure, to check and retry')
  await t.tick(30000);assert.equal(t.callsOf('dispatch.send').length,1,'never resent by itself')
  t.sendReplies.push({state:'accepted',entry:{prKey:key,state:'accepted',botId:G(501),botName:'資安審核',at:'2026-12-12T10:00:00Z',chatId:'c1',sha:'a'.repeat(40),replies:[]}})
  assert.equal(sb().querySelector('.botmark').textContent,'資','still shown after a failure');assert.match(sb().textContent,/重送/)
  sb().click();await t.tick(0);await t.tick(0)
  assert.equal(t.callsOf('dispatch.send')[1].input.botId,G(501))
  assert.equal(caretOf(t,1).classList.contains('picked'),false,'sent: the next request uses the default again');assert.equal(sb().querySelector('.botmark'),null)
  // A choice on one PR is dropped when another PR is opened.
  caretOf(t,2).click();await t.tick(0);menuItems(t)[1].click();await t.tick(0);await t.tick(0)
  assert.ok(caretOf(t,2).classList.contains('picked'))
  rowEl(t,1).querySelector('.title').click();await t.tick(0);await t.tick(0)
  assert.equal(caretOf(t,2).classList.contains('picked'),false,'switching PRs clears the one-off choice')
  // The detail lists the default Bot with its source and type; a choice there shows 本次指定 with 恢復預設.
  const dc=t.by('detailContent').querySelector('.sendcaret');dc.click();await t.tick(0);menuItems(t)[1].click();await t.tick(0);await t.tick(0)
  const dr=t.by('detailContent').querySelector('.droute');assert.match(dr.textContent,/預設審核 Bot：PR 審核（繼承全域預設）/);assert.match(dr.textContent,/本次指定/)
  t.buttons(dr,'恢復預設')[0].click();await t.tick(0);await t.tick(0)
  assert.equal(/本次指定/.test(t.by('detailContent').querySelector('.droute').textContent),false)
 }finally{t.close()}
})

test('v0.8.0 another Bot reviewed this PR: the person chooses re-review or a new review; the choice goes with the request',async()=>{
 const t=await setup({introDismissed:true,bots:TWO_BOTS})
 try{
  await twoLinked(t)
  const key=t.state.rows[0].key,BASIS='00000000-0000-4000-8000-000000000777'
  t.sendReplies.push({state:'confirm',reasons:['「PR 審核」已審核過這個 PR（綜合 PR 審核）。'],choices:[{basis:BASIS,label:'接續複審',hint:'同類型'},{basis:'none',label:'建立新審核',hint:''}],bot:{id:G(501),name:'資安審核',label:'資安審核'},entry:null})
  t.sendReplies.push({state:'accepted',entry:{prKey:key,state:'accepted',botId:G(500),botName:'PR 審核',at:'2026-12-12T10:00:00Z',chatId:'c1',sha:'a'.repeat(40),replies:[]}})
  t.buttons(rowEl(t,1),'送審')[0].click();await t.tick(0);await t.tick(0)
  assert.match(t.by('rows').textContent,/已審核過這個 PR/)
  assert.equal(t.buttons(t.by('rows'),'仍要送出').length,0,'choices replace the plain confirmation')
  t.buttons(t.by('rows'),'接續複審')[0].click();await t.tick(0);await t.tick(0)
  const second=t.callsOf('dispatch.send')[1].input;assert.equal(second.confirm,true);assert.equal(second.basis,BASIS)
 }finally{t.close()}
})

test('v0.8.0 history: filters by Bot / type / round / outcome / version go to the worker; entries show Bot, type, round, commit and severity counts',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete()
  const web=t.state.rows[0].web
  const it=(n:number,extra:any={})=>({...view({requestId:'00000000-0000-4000-8000-00000000010'+n,prUrl:web,sentAt:'2026-12-0'+n+'T01:00:00Z'}),ordinal:n,outcome:'completed',botKnown:true,...extra})
  t.setHistory({prUrl:web,total:3,all:3,filtered:false,completed:3,running:0,incomplete:0,offset:0,limit:10,trends:[],
    facets:{bots:[{key:G(500),label:'PR 審核',count:2},{key:'unknown',label:'未知 Bot',count:1}],types:[{key:'comprehensive',label:'綜合 PR 審核',count:1},{key:'security',label:'資安審核',count:1},{key:'legacy',label:'未分類（舊版歷程）',count:1}],rounds:[{key:'review',label:'審核',count:2},{key:'rereview',label:'複審',count:1}]},
    items:[it(3,{botName:'資安',scopeLabel:'資安審核',scopeType:'security',round:'rereview',reviewKind:'rereview',reviewedSourceSha:'d'.repeat(40),counts:{critical:0,high:2,medium:1,low:0},total:3,comm:2,dispatchMode:'direct',agent:'codex',model:'',effort:'',routeSource:'manual',basisRequestId:'00000000-0000-4000-8000-000000000101'}),
      it(2,{scopeLabel:'綜合 PR 審核',scopeType:'comprehensive',round:'initial'}),it(1,{botId:'',botName:'',botKnown:false,legacy:true,scopeLabel:null,round:null})]})
  await openFirst(t)
  const hist=()=>sec(t,'history').querySelector('details.dhist');toggle(hist());await t.tick(0);await t.tick(0)
  const sels=[...sec(t,'history').querySelectorAll('.hfsel')] as any[]
  assert.deepEqual(sels.map(s=>s.getAttribute('aria-label')),['Bot','類型','審核／複審','結果','版本'])
  assert.deepEqual([...sels[0].options].map((o:any)=>o.textContent),['Bot：全部','PR 審核（2）','未知 Bot（1）'])
  const heads=[...sec(t,'history').querySelectorAll('.hentry summary')].map((s:any)=>s.textContent)
  assert.match(heads[0],/資安.*資安審核.*複審/);assert.match(heads[0],/dddddddd/);assert.match(heads[0],/嚴重 0.*高 2.*中 1.*低 0/)
  assert.match(heads[2],/未知 Bot.*舊版歷程/)
  const before=t.callsOf('reviewHistory.detail').length
  sels[1].value='security';sels[1].dispatchEvent(new t.win.Event('change'));await t.tick(0);await t.tick(0)
  const req=t.callsOf('reviewHistory.detail').slice(before)[0].input;assert.equal(JSON.stringify(req.filter),JSON.stringify({type:'security'}))
  assert.match(sec(t,'history').textContent,/符合篩選 3 筆，共 3 筆/);assert.equal(/符合篩選 (true|false)/.test(sec(t,'history').textContent),false)
  // An entry lists what was recorded: type, round, mode, Agent, Model (Orca 預設 when none), the basis.
  const d=sec(t,'history').querySelector('.hentry details');toggle(d);await t.tick(0)
  const facts=([...sec(t,'history').querySelectorAll('.hentry .rt-facts')].at(-1) as any).textContent
  assert.match(facts,/審核類型資安審核/);assert.match(facts,/審核／複審複審/);assert.match(facts,/Agentcodex/);assert.match(facts,/ModelOrca 預設/);assert.match(facts,/複審依據/)
 }finally{t.close()}
})

test('v0.8.0 Bot management: associated Bots listed with type, mode and Model; unlinking a used Bot lists where and asks (inherit / reassign / cancel)',async()=>{
 const t=await setup({introDismissed:true,bots:TWO_BOTS})
 try{
  await twoLinked(t)
  t.by('botChip').click();await t.tick(0);await t.tick(0)
  const items=()=>[...t.by('botProfiles').querySelectorAll('.bprof')] as any[]
  assert.equal(items().length,2)
  assert.match(items()[0].textContent,/PR 審核.*全域預設.*綜合 PR 審核/);assert.match(items()[0].textContent,/Model Orca 預設/)
  const sec2=items().find(li=>/資安審核/.test(li.querySelector('.bpname').textContent))
  t.setUnlinkHook((input:any)=>input.resolution?{ok:true,unlinked:true,moved:1,to:input.to||''}:{ok:false,count:1,refs:{global:false,scopes:[{scope:'x',projects:[G(1)],repos:[]}]},error:{code:'bot_in_use',message:'「資安審核」仍被 1 個地方使用。請選擇處理方式。'}})
  t.buttons(sec2,'解除關聯')[0].click();await t.tick(0)
  const armed=items().find(li=>/資安審核/.test(li.querySelector('.bpname').textContent))
  assert.equal(t.callsOf('bot.unlink').length,0,'the first press only arms');t.buttons(armed,'確認解除關聯')[0].click();await t.tick(0);await t.tick(0)
  const box=t.by('botProfiles').querySelector('.bpunlink');assert.ok(box,'the impact is listed')
  assert.match(box.textContent,/仍被 1 個地方使用/);assert.match(box.textContent,/專案：/);assert.match(box.textContent,/不會自動改送其他 Bot/)
  assert.ok(t.buttons(box,'改為繼承上一層')[0]);assert.ok(t.buttons(box,'改指定並解除')[0]);t.buttons(box,'取消')[0].click();await t.tick(0)
  assert.equal(t.by('botProfiles').querySelector('.bpunlink'),null);assert.equal(t.callsOf('bot.unlink').length,1)
  t.buttons(items().find(li=>/資安審核/.test(li.querySelector('.bpname').textContent)),'解除關聯')[0].click();await t.tick(0)
  t.buttons(items().find(li=>/資安審核/.test(li.querySelector('.bpname').textContent)),'確認解除關聯')[0].click();await t.tick(0);await t.tick(0)
  t.buttons(t.by('botProfiles').querySelector('.bpunlink'),'改指定並解除')[0].click();await t.tick(0);await t.tick(0)
  const last=t.callsOf('bot.unlink').at(-1)!.input;assert.deepEqual({r:last.resolution,to:last.to},{r:'reassign',to:G(500)})
 }finally{t.close()}
})

test('v0.8.0 chosen Bot: the badge, its card and the button show that Bot\'s own record and history (never 結論未取得 beside another Bot\'s result)',async()=>{
 const t=await setup({introDismissed:true,bots:TWO_BOTS})
 try{
  const r1=t.state.rows[0],key=r1.key,src='a'.repeat(40),tgt='b'.repeat(40)
  t.state.rows[0]={...r1,sourceCommit:src,targetCommit:tgt}
  const rid=(n:number)=>'00000000-0000-4000-8000-0000000009'+String(n).padStart(2,'0')
  const task=(bot:string,name:string,n:number,at:string)=>({comm:2,requestId:rid(n),prKey:key,prUrl:r1.web,botId:bot,botName:name,state:'accepted',task:'completed',at,updatedAt:at,savedAt:at,sha:src,targetSha:tgt,chatMode:'review',chatId:'c'+n,replies:[]})
  const dg=(bot:string,name:string,n:number,extra:any)=>({botId:bot,prUrl:r1.web,latest:{sourceSha:src,targetSha:tgt},current:view({requestId:rid(n),botId:bot,botName:name,prUrl:r1.web,reviewedSourceSha:src,reviewedTargetSha:tgt,sentSourceSha:src,sentTargetSha:tgt,...extra}),lastValid:null,reviewCount:1,others:[]})
  // The PR's newest request is the default Bot's (需要修正); the security Bot finished an earlier one (審核通過).
  t.setDispatch({[key]:task(G(500),'PR 審核',2,'2026-12-12T11:24:27Z')})
  t.setBotStatus({[key]:task(G(501),'資安審核',1,'2026-12-12T11:21:01Z')})
  let withSecurity=true
  t.setReviews((input:any)=>{const b=input.bots?.[key];return b===G(501)?(withSecurity?{[key]:dg(G(501),'資安審核',1,PASS)}:{}):{[key]:dg(G(500),'PR 審核',2,{})}})
  await twoLinked(t)
  const badge=()=>rowEl(t,1).querySelector('.badge.review') as any,sb=()=>rowEl(t,1).querySelector('[data-send]') as any
  assert.match(badge().textContent,/需要修正/);assert.equal(badge().querySelector('.botmark'),null,'the default Bot\'s own result')
  caretOf(t,1).click();await t.tick(0);menuItems(t)[1].click();await t.tick(0);await t.tick(0);await t.tick(0)
  const asked=t.callsOf('dispatch.botStatus').at(-1)!.input
  assert.equal(JSON.stringify(asked.items),JSON.stringify([{key,botId:G(501)}]))
  assert.equal(t.callsOf('reviewHistory.digests').at(-1)!.input.bots[key],G(501),'the digest of the chosen Bot')
  assert.match(badge().textContent,/審核通過/);assert.equal(/結論未取得/.test(badge().textContent),false)
  assert.equal(badge().querySelector('.botmark').textContent,'資')
  assert.equal(sb().querySelector('.botmark').textContent,'資');assert.match(sb().textContent,/審核完成/)
  // 開啟審核 chat from the badge opens the chosen Bot's chat.
  badge().click();await t.tick(0)
  assert.equal(t.callsOf('dispatch.openChat').at(-1)!.input.botId,G(501))
  // Its result not read yet (history still saving or on its way): 審核完成, never 結論未取得.
  withSecurity=false;caretOf(t,1).click();await t.tick(0);t.win.document.querySelector('.sendmenu .smitem.reset').click();await t.tick(0);await t.tick(0)
  caretOf(t,1).click();await t.tick(0);menuItems(t)[1].click();await t.tick(0);await t.tick(0);await t.tick(0)
  assert.match(badge().textContent,/審核完成/);assert.equal(/結論未取得/.test(badge().textContent),false)
  // Back to the default: the PR's newest request and its own result again.
  caretOf(t,1).click();await t.tick(0);t.win.document.querySelector('.sendmenu .smitem.reset').click();await t.tick(0);await t.tick(0);await t.tick(0)
  assert.match(badge().textContent,/需要修正/);assert.equal(badge().querySelector('.botmark'),null)
 }finally{t.close()}
})

test('v0.8.0 another Bot\'s result: one round mark (type initial, colour per Bot, ? when not associated) instead of a text prefix; the card names the Bot',async()=>{
 const t=await setup({introDismissed:true,bots:TWO_BOTS})
 try{
  const [r1,r2,r3]=t.state.rows
  const dg=(r:any,bot:string,name:string)=>({botId:bot,prUrl:r.web,latest:{sourceSha:'a'.repeat(40),targetSha:'b'.repeat(40)},current:view({requestId:'00000000-0000-4000-8000-0000000009'+r.id+'0',botId:bot,botName:name,prUrl:r.web,reviewedSourceSha:'a'.repeat(40),reviewedTargetSha:'b'.repeat(40),conclusion:'passed',issues:[],counts:{critical:0,high:0,medium:0,low:0},total:0}),lastValid:null,reviewCount:1})
  t.setReviews({[r1.key]:dg(r1,G(501),'資安審核'),[r2.key]:dg(r2,G(502),'效能審核（名稱很長很長的審核 Bot）'),[r3.key]:dg(r3,G(500),'PR 審核')})
  await twoLinked(t)
  const b1=rowEl(t,1).querySelector('.badge.review'),m1=b1.querySelector('.botmark')
  assert.ok(b1.classList.contains('foreign'));assert.equal(m1.textContent,'資');assert.notEqual(m1.dataset.tone,'slate')
  assert.equal(/資安·|其他 Bot/.test(b1.textContent),false,'no text prefix')
  assert.match(b1.getAttribute('aria-label'),/Bot「資安審核」（資安審核）的結果/)
  const m2=rowEl(t,2).querySelector('.badge.review .botmark');assert.equal(m2.textContent,'?');assert.equal(m2.dataset.tone,'slate','a Bot that is not associated')
  assert.equal(rowEl(t,3).querySelector('.badge.review .botmark'),null,'the default Bot\'s own result carries no mark')
 }finally{t.close()}
})

// ---- v0.8.0 shared Skill guide: first-run setup, linking a Bot, the first-send reminder --------------------------------
/** A fake worker for skills.status / skills.apply: one state per Bot; apply can be held to test what is locked meanwhile. */
function skillWorld(states:Record<string,string>,o:{agent?:string;hold?:boolean;fail?:string}={}){
 const applied:any[]=[];let release:(()=>void)|null=null
 const info=(id:string)=>{const st=states[id]||'not_installed',installed=st!=='not_installed';return {ok:true,botId:id,name:'',agent:o.agent||'claude',busy:0,installing:false,official:{version:'1.1.0'},status:{state:st,message:st==='modified'?'檔案內容與安裝時的版本清單不同（SKILL.md）。':'',installedVersion:installed?(st==='update_available'?'1.0.0':'1.1.0'):null,availableVersion:'1.1.0',access:installed?{claude:{state:'available',via:'link',message:''},codex:{state:'missing',via:'',message:''}}:{claude:{state:'missing',via:'',message:''},codex:{state:'missing',via:'',message:''}}}}}
 const handler=(name:string,input:any)=>{
  if(name==='skills.status')return info(String(input.botId).toLowerCase())
  if(name==='skills.apply')return (async()=>{applied.push(JSON.parse(JSON.stringify(input)));if(o.hold)await new Promise<void>(r=>{release=r});const it=input.items[0];if(o.fail)return {ok:true,results:[{botId:it.botId,ok:false,code:o.fail,message:'這個 Bot 還有 1 個進行中的審核任務；請在任務結束後再安裝。未變更。'}],succeeded:0,unchanged:0,failed:1};states[it.botId]='current';return {ok:true,results:[{botId:it.botId,ok:true,code:'installed',message:'已安裝 1.1.0。已開啟的 Chat 需要開新 Chat 才會載入新版。'}],succeeded:1,unchanged:0,failed:0}})()
  if(name==='skills.list')return {ok:true,official:{name:'tfspr-review',version:'1.1.0',schemaVersion:2},states:{},bots:[],soulSnippet:'x'}
  return undefined
 }
 return {handler,applied,release:()=>release?.()}
}

test('首次設定（v0.8.0）：選擇未安裝 Skill 的 Bot 會自動檢查並說明用途；一鍵安裝期間鎖住完成，安裝後重新檢查完整性與 Agent 可讀取',async()=>{
 const w=skillWorld({},{hold:true})
 const t=await setup({...FRESH,skills:w.handler,bots:{ok:true,bots:[{id:G(500),name:'審核助手',paused:false}],selected:'',relay:{running:false}}})
 try{
  typeConn(t,'https://tfs.example.com/tfs/DefaultCollection');t.by('wzNext').click();await t.tick(0)
  t.by('wzNext').click();await t.tick(0);assert.equal(wzStep(t),3)
  assert.equal(t.by('wzSkill').hidden,true,'no Bot chosen: nothing checked');assert.equal(t.callsOf('skills.status').length,0)
  assert.equal(t.by('wzSteps').children.length,3,'still three steps')
  t.by('wzBot').value=G(500);t.by('wzBot').dispatchEvent(new t.win.Event('change'));await t.tick(0)
  assert.equal(t.callsOf('skills.status').at(-1)?.input.botId,G(500))
  const box=t.by('wzSkill');assert.equal(box.hidden,false);assert.match(box.textContent,/尚未安裝共用審核 Skill/);assert.match(box.textContent,/送審協議與結構化回報格式/)
  assert.match(box.textContent,/也可以暫不安裝/)
  t.buttons(box,'安裝 Skill 1.1.0')[0].click();await t.tick(0)
  assert.deepEqual(w.applied[0],{items:[{botId:G(500),expect:'not_installed',confirm:false}]})
  for(const id of ['wzNext','wzBack','wzLater'])assert.equal(t.by(id).disabled,true,id+' locked while installing')
  assert.equal(t.by('dismissIntro').disabled,true);assert.ok(t.buttons(box,'安裝中…').length)
  t.buttons(box,'安裝中…')[0].click();await t.tick(0);assert.equal(w.applied.length,1,'no second install')
  w.release();await t.tick(0);await t.tick(0)
  assert.equal(t.callsOf('skills.status').at(-1)?.input.fresh,true,'checked again after installing')
  assert.match(box.textContent,/已安裝 1\.1\.0（最新版本，檔案完整）/);assert.match(box.textContent,/Claude 可讀取（連結）/);assert.match(box.textContent,/已安裝 1\.1\.0。已開啟的 Chat/)
  assert.equal(box.dataset.state,'ok');assert.equal(t.by('wzNext').disabled,false)
  t.by('wzNext').click();await t.tick(0)
  assert.equal(t.callsOf('bot.select').at(-1)?.input.botId,G(500));assert.equal(t.by('onboarding').hidden,true);assert.equal(t.storage.get('setup.v1')?.completed,true)
 }finally{t.close()}
})

test('首次設定（v0.8.0）：可略過 Skill 安裝直接完成，也可不設定 Bot；安裝失敗顯示實際原因',async()=>{
 const w=skillWorld({},{fail:'bot_busy'})
 const t=await setup({...FRESH,skills:w.handler,bots:{ok:true,bots:[{id:G(500),name:'審核助手',paused:false}],selected:'',relay:{running:false}}})
 try{
  typeConn(t,'https://tfs.example.com/tfs/DefaultCollection');t.by('wzNext').click();await t.tick(0)
  t.by('wzNext').click();await t.tick(0)
  t.by('wzBot').value=G(500);t.by('wzBot').dispatchEvent(new t.win.Event('change'));await t.tick(0)
  t.buttons(t.by('wzSkill'),'安裝 Skill 1.1.0')[0].click();await t.tick(0);await t.tick(0)
  assert.match(t.by('wzSkill').textContent,/安裝失敗：這個 Bot 還有 1 個進行中的審核任務/)
  // Back to "no Bot": the guide goes away; 稍後設定 finishes without a Bot and without installing anything.
  t.by('wzBot').value='';t.by('wzBot').dispatchEvent(new t.win.Event('change'));await t.tick(0)
  assert.equal(t.by('wzSkill').hidden,true)
  t.by('wzLater').click();await t.tick(0)
  assert.equal(t.by('onboarding').hidden,true);assert.equal(t.callsOf('bot.select').length,0);assert.equal(w.applied.length,1)
 }finally{t.close()}
 // Skipping the Skill: choose the Bot and finish; nothing is installed.
 const w2=skillWorld({})
 const t2=await setup({...FRESH,skills:w2.handler,bots:{ok:true,bots:[{id:G(500),name:'審核助手',paused:false}],selected:'',relay:{running:false}}})
 try{
  typeConn(t2,'https://tfs.example.com/tfs/DefaultCollection');t2.by('wzNext').click();await t2.tick(0)
  t2.by('wzNext').click();await t2.tick(0)
  t2.by('wzBot').value=G(500);t2.by('wzBot').dispatchEvent(new t2.win.Event('change'));await t2.tick(0)
  t2.by('wzNext').click();await t2.tick(0)
  assert.equal(t2.by('onboarding').hidden,true);assert.equal(t2.callsOf('bot.select').at(-1)?.input.botId,G(500));assert.equal(w2.applied.length,0,'skipped: nothing installed')
 }finally{t2.close()}
})

test('既有使用者升級（v0.8.0）：不重新顯示首次設定，也不在開啟時檢查或安裝 Skill',async()=>{
 const w=skillWorld({})
 const t=await setup({skills:w.handler})
 try{
  assert.equal(t.by('onboarding').hidden,true);assert.equal(t.storage.get('setup.v1')?.via,'upgrade')
  assert.equal(t.callsOf('skills.status').length,0);assert.equal(w.applied.length,0)
 }finally{t.close()}
})

test('新增 Bot 關聯（v0.8.0）：未安裝顯示安裝引導、有新版顯示更新、已安裝且正常不打擾；每個 Bot 各自檢查',async()=>{
 const w=skillWorld({[G(502)]:'update_available',[G(503)]:'current'})
 const t=await setup({introDismissed:true,skills:w.handler,bots:{ok:true,bots:[{id:G(500),name:'PR 審核',paused:false},{id:G(501),name:'資安審核',paused:false},{id:G(502),name:'效能審核',paused:false},{id:G(503),name:'測試審核',paused:false}],selected:G(500),relay:{running:false}}})
 try{
  await t.complete();await openSettings(t,'botPanel')
  const link=async(id:string)=>{t.by('linkBot').value=id;t.by('linkGo').click();await t.tick(0);await t.tick(0)}
  await link(G(501))
  assert.equal(t.callsOf('skills.status').at(-1)?.input.botId,G(501))
  assert.equal(t.by('linkSkill').hidden,false);assert.match(t.by('linkSkill').textContent,/尚未安裝共用審核 Skill/)
  t.buttons(t.by('linkSkill'),'安裝 Skill 1.1.0')[0].click();await t.tick(0);await t.tick(0)
  assert.equal(w.applied.at(-1).items[0].botId,G(501));assert.match(t.by('linkSkill').textContent,/已安裝 1\.1\.0（最新版本/)
  await link(G(502))
  assert.match(t.by('linkSkill').textContent,/已安裝 1\.0\.0，可更新到 1\.1\.0/);assert.ok(t.buttons(t.by('linkSkill'),'更新到 1.1.0').length)
  await link(G(503))
  assert.equal(t.by('linkSkill').hidden,true,'installed, current and readable: no extra step')
 }finally{t.close()}
})

const SKILL_ASK=(extra:any={})=>({state:'skill',bot:{id:G(500),name:'PR 審核',label:'綜合 PR 審核'},skill:{state:'not_installed',message:'未安裝',installedVersion:null,availableVersion:'1.1.0',access:null},busy:0,...extra})
test('首次送審提醒（v0.8.0）：三個選項；安裝並繼續只送一次，處理中不能重按，完成後關閉',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete()
  const key=t.state.rows[0].key
  let release:(v:any)=>void=()=>{}
  t.sendReplies.push(SKILL_ASK())
  t.sendReplies.push(new Promise(r=>{release=r}))
  t.buttons(t.by('rows'),'送審')[0].click();await t.tick(0)
  assert.equal(t.by('skillAsk').hidden,false);assert.match(t.by('skillAskTitle').textContent,/Bot「PR 審核」尚未安裝共用審核 Skill/)
  assert.match(t.by('skillAskLead').textContent,/第一次正式送審/)
  assert.equal(t.win.document.activeElement,t.by('skillAskTitle'))
  for(const [id,text] of [['skillAskInstall','安裝 Skill 並繼續審核（推薦）'],['skillAskSkip','暫不安裝，使用完整審核內容繼續'],['skillAskCancel','取消送審']])assert.equal(t.by(id).textContent,text)
  assert.ok([...t.by('app').children].filter((el:any)=>el.id!=='skillAsk'&&el.tagName!=='SCRIPT').every((el:any)=>el.inert===true),'everything behind the reminder is inert')
  t.by('skillAskInstall').click();await t.tick(0)
  assert.equal(t.callsOf('dispatch.send').length,2);assert.equal(t.callsOf('dispatch.send')[1].input.skill,'install');assert.equal(t.callsOf('dispatch.send')[1].input.key,key)
  for(const id of ['skillAskInstall','skillAskSkip','skillAskCancel'])assert.equal(t.by(id).disabled,true,id)
  assert.match(t.by('skillAskStatus').textContent,/正在安裝 Skill，完成並驗證後才會送出審核/)
  t.by('skillAskInstall').click();t.by('skillAskSkip').click();[...t.by('rows').querySelectorAll('button[data-send]')].find((x:any)=>x.dataset.send===key).click();await t.tick(0)
  assert.equal(t.callsOf('dispatch.send').length,2,'no second request while installing')
  release({state:'accepted',entry:{prKey:key,botId:G(500),state:'accepted',botName:'PR 審核',at:'2026-12-04T10:00:00Z',chatId:'c1',sha:'a'.repeat(40),replies:[]},skillNote:{state:'installed',message:'已安裝 1.1.0。'}});await t.tick(0);await t.tick(0)
  assert.equal(t.by('skillAsk').hidden,true);assert.ok([...t.by('app').children].every((el:any)=>el.inert!==true),'inert lifted')
  assert.match(t.by('copyStatus').textContent,/已為 Bot「PR 審核」安裝共用審核 Skill，審核已送出/)
 }finally{t.close()}
})

test('首次送審提醒（v0.8.0）：安裝失敗顯示原因、不自動派送，可改用完整審核內容繼續；取消送審不送出',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete()
  const key=t.state.rows[0].key
  t.sendReplies.push(SKILL_ASK(),SKILL_ASK({failed:{code:'install_failed',message:'安裝失敗（寫入被拒）。未留下任何檔案。'}}),{state:'accepted',entry:{prKey:key,botId:G(500),state:'accepted',botName:'PR 審核',at:'2026-12-04T10:00:00Z',sha:'a'.repeat(40),replies:[]},skillNote:{state:'skipped',message:''}})
  t.buttons(t.by('rows'),'送審')[0].click();await t.tick(0)
  t.by('skillAskInstall').click();await t.tick(0)
  assert.equal(t.by('skillAsk').hidden,false);assert.match(t.by('skillAskTitle').textContent,/Skill 安裝失敗，尚未送審/)
  assert.equal(t.by('skillAskStatus').textContent,'安裝失敗（寫入被拒）。未留下任何檔案。','the actual reason, not repeated');assert.equal(t.by('skillAskInstall').hidden,true)
  assert.equal(t.by('skillAskSkip').textContent,'使用完整審核內容繼續')
  assert.equal(t.callsOf('dispatch.send').length,2,'nothing sent automatically after the failure')
  t.by('skillAskSkip').click();await t.tick(0)
  assert.equal(t.callsOf('dispatch.send')[2].input.skill,'skip');assert.equal(t.by('skillAsk').hidden,true)
  // Cancel: the reminder closes, nothing is sent, the button gets focus back.
  t.sendReplies.push(SKILL_ASK())
  const send=t.buttons(t.by('rows'),'送審')[1],sendKey=send.dataset.send;send.focus();send.click();await t.tick(0)
  assert.equal(t.by('skillAsk').hidden,false)
  t.by('skillAskCancel').click();await t.tick(0)
  assert.equal(t.by('skillAsk').hidden,true);assert.equal(t.callsOf('dispatch.send').length,4);assert.equal(t.win.document.activeElement.dataset.send,sendKey,'focus back on the PR\'s send button')
  // Escape cancels too.
  t.sendReplies.push(SKILL_ASK());send.click();await t.tick(0)
  t.win.document.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await t.tick(0)
  assert.equal(t.by('skillAsk').hidden,true);assert.equal(t.callsOf('dispatch.send').length,5)
 }finally{t.close()}
})

test('首次送審提醒（v0.8.0）：Bot 正在審核時不提供安裝（不強制），可用完整審核內容送出；Skill 有新版只提示一次',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete()
  const key=t.state.rows[0].key
  const ok=(extra:any={})=>({state:'accepted',entry:{prKey:key,botId:G(500),state:'accepted',botName:'PR 審核',at:'2026-12-04T10:00:00Z',sha:'a'.repeat(40),replies:[]},...extra})
  t.sendReplies.push(SKILL_ASK({busy:2}))
  t.buttons(t.by('rows'),'送審')[0].click();await t.tick(0)
  assert.equal(t.by('skillAskInstall').disabled,true);assert.match(t.by('skillAskStatus').textContent,/還有 2 個進行中的審核，現在不能安裝 Skill（不會強制中斷）/)
  t.sendReplies.push(ok({skillNote:{state:'update_available',message:'已安裝 1.0.0，可更新到 1.1.0。'}}))
  t.by('skillAskSkip').click();await t.tick(0)
  assert.match(t.by('copyStatus').textContent,/Skill：已安裝 1\.0\.0，可更新到 1\.1\.0。 可到「設定 → 審核 Bot → 共用審核 Skill」處理；本次送審照常進行/)
  t.by('copyStatus').textContent=''
  t.sendReplies.push(ok({skillNote:{state:'update_available',message:'已安裝 1.0.0，可更新到 1.1.0。'}}))
  t.buttons(t.by('rows'),'送審')[1].click();await t.tick(0)
  assert.equal(t.by('copyStatus').textContent,'','the same hint once per Bot and session')
 }finally{t.close()}
})

// ---- v0.8.3 new PRs -------------------------------------------------------------------------------------------------
const rowTitles=(t:any)=>[...t.by('rows').querySelectorAll('.title')].map((b:any)=>b.textContent)
test('新 PR（v0.8.3）：標題旁綠色 NEW、左側細線、群組與清單上方顯示未讀數量；非按鈕、不改變排序；三種顯示模式',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete()
  const before=rowTitles(t)
  assert.equal(t.by('newBar').hidden,true,'no new PRs: no bar')
  t.state.rows[1].isNew=true;t.state.rows[2].isNew=true
  await t.emit('newPrs.changed',{added:2,read:0,retired:0});await new Promise(r=>setTimeout(r,300));await t.tick(0)
  assert.deepEqual(rowTitles(t),before,'NEW never reorders the list')
  const cards=[...t.by('rows').querySelectorAll('article.pr')] as any[]
  assert.deepEqual(cards.map(c=>c.classList.contains('isnew')),[false,true,true])
  const mark=cards[1].querySelector('.newmark')
  assert.equal(mark.textContent,'NEW');assert.equal(mark.tagName,'SPAN','a state, not a button');assert.equal(mark.hasAttribute('tabindex'),false);assert.equal(mark.getAttribute('aria-label'),'新 PR，尚未閱讀')
  assert.equal(mark.previousElementSibling.classList.contains('title'),true,'right after the title')
  assert.ok(cards[1].querySelector('.newrail'),'thin rail on the left');assert.equal(cards[0].querySelector('.newmark,.newrail'),null)
  // Group headers: project 2 (both repositories), repository web 1, api 1.
  const heads=[...t.by('rows').querySelectorAll('.group')] as any[]
  assert.deepEqual(heads.map(h=>h.querySelector('.gnew')?.textContent||''),['2 新','1 新','1 新'])
  assert.match(heads[0].title,/尚未閱讀的新 PR：2 筆/)
  // The bar above the list: count, filter and mark-all.
  assert.equal(t.by('newBar').hidden,false);assert.equal(t.by('newSummary').textContent,'新 PR 2 筆未讀');assert.equal(t.by('newSummary').tagName,'SPAN')
  assert.equal(t.by('newMarkAll').disabled,false);assert.equal(t.by('newOnly').getAttribute('aria-pressed'),'false')
  // A collapsed project still tells how many new PRs it holds.
  heads[0].click();await t.tick(0)
  const closed=t.by('rows').querySelector('.group.closed')
  assert.ok(closed);assert.equal(closed.querySelector('.gnew').textContent,'2 新')
  closed.click();await t.tick(0)
  // Detail and table views.
  t.win.document.querySelector('[data-view=detail]').click();await t.tick(0)
  assert.equal(t.by('rows').querySelectorAll('article.pr.isnew .newmark').length,2)
  t.win.document.querySelector('[data-view=table]').click();await t.tick(0)
  const trs=[...t.by('rows').querySelectorAll('tr.prrow')] as any[]
  assert.deepEqual(trs.map(r=>r.classList.contains('isnew')),[false,true,true]);assert.equal(trs[1].querySelector('td.c-title .newmark').textContent,'NEW')
  // Mixed list: no groups, the marks stay.
  t.win.document.querySelector('[data-view=compact]').click();t.by('groupBtn').click();t.by('groupMenu').querySelector('[data-group=none]').click();await t.tick(0)
  assert.equal(t.by('rows').querySelectorAll('.group').length,0);assert.equal(t.by('rows').querySelectorAll('.newmark').length,2)
 }finally{t.close()}
})

test('新 PR（v0.8.3）：「只看新 PR」只在本機篩選（不重新查詢 TFS），保留排序；沒有新 PR 時說明並可切回',async()=>{
 const t=await setup({introDismissed:true})
 try{
  t.state.rows[2].isNew=true
  await t.complete()
  const queries=t.callsOf('view.query').length
  t.by('newOnly').click();await t.tick(0)
  assert.equal(t.callsOf('view.page').at(-1)!.input.page.onlyNew,true);assert.equal(t.callsOf('view.query').length,queries,'no new TFS query')
  assert.equal(t.by('newOnly').getAttribute('aria-pressed'),'true')
  assert.deepEqual(rowTitles(t),['PR 標題 3']);assert.match(t.by('count').textContent,/^1 個新 PR/)
  // Searching or sorting keeps the filter (sent with every page request).
  t.by('sort').value='title-asc';t.by('sort').dispatchEvent(new t.win.Event('change'));await t.tick(0)
  assert.equal(t.callsOf('view.page').at(-1)!.input.page.onlyNew,true)
  // All read: an explanation, the bar stays so the filter can be turned off.
  t.state.rows[2].isNew=false
  await t.emit('newPrs.changed',{added:0,read:1,retired:0});await new Promise(r=>setTimeout(r,300));await t.tick(0)
  assert.match(t.by('rows').querySelector('.empty').textContent,/沒有尚未閱讀的新 PR/)
  assert.equal(t.by('newBar').hidden,false);assert.equal(t.by('newSummary').textContent,'沒有尚未閱讀的新 PR');assert.equal(t.by('newMarkAll').disabled,true)
  t.by('newOnly').click();await t.tick(0)
  assert.equal(t.callsOf('view.page').at(-1)!.input.page.onlyNew,false);assert.equal(rowTitles(t).length,3);assert.equal(t.by('newBar').hidden,true)
 }finally{t.close()}
})

test('新 PR（v0.8.3）：「全部標為已讀」先確認並說明範圍；取消與 Esc 不變更；可選目前清單或整個 Collection；失敗保留視窗',async()=>{
 const t=await setup({introDismissed:true})
 try{
  t.state.rows[0].isNew=true;t.state.rows[1].isNew=true;t.state.otherNew=3
  await t.complete()
  t.by('newMarkAll').focus();t.by('newMarkAll').click();await t.tick(0)
  assert.equal(t.by('newRead').hidden,false);assert.equal(t.callsOf('newPrs.markRead').length,0,'nothing is marked before confirming')
  assert.match(t.by('newReadLead').textContent,/目前清單有 2 筆尚未閱讀的新 PR（符合目前的搜尋、專案、存放庫、建立者與 PR 狀態條件，包含所有頁，不只本頁）/)
  assert.match(t.by('newReadAll').textContent,/目前條件以外還有 3 筆（整個 TFS Collection 共 5 筆）/)
  assert.equal(t.by('newReadList').textContent,'標為已讀（目前清單 2 筆）');assert.equal(t.by('newReadEvery').hidden,false);assert.equal(t.by('newReadEvery').textContent,'全部標為已讀（整個 Collection 5 筆）')
  assert.equal([...t.by('app').children].filter((el:any)=>el.id!=='newRead'&&el.tagName!=='SCRIPT').every((el:any)=>el.inert===true),true,'everything behind the dialog is inert')
  t.by('newReadCancel').click();await t.tick(0)
  assert.equal(t.by('newRead').hidden,true);assert.equal(t.callsOf('newPrs.markRead').length,0);assert.equal(t.win.document.activeElement,t.by('newMarkAll'),'focus back')
  t.by('newMarkAll').click();await t.tick(0)
  t.win.document.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));await t.tick(0)
  assert.equal(t.by('newRead').hidden,true);assert.equal(t.callsOf('newPrs.markRead').length,0)
  // A failure keeps the dialog and says nothing changed.
  t.state.markFails='資料中心正在切換'
  t.by('newMarkAll').click();await t.tick(0);t.by('newReadList').click();await t.tick(0)
  assert.equal(t.by('newRead').hidden,false);assert.match(t.by('newReadStatus').textContent,/未變更：資料中心正在切換/)
  t.state.markFails=''
  t.by('newReadList').click();await t.tick(0)
  assert.equal(t.callsOf('newPrs.markRead').at(-1)!.input.scope,'list');assert.equal(t.by('newRead').hidden,true)
  assert.equal(t.by('rows').querySelectorAll('.newmark').length,0,'marks gone after the list reloads');assert.equal(t.by('newBar').hidden,true)
  // Only when other ranges hold new PRs is the whole-collection choice offered.
  t.state.rows[2].isNew=true;await t.emit('newPrs.changed',{});await new Promise(r=>setTimeout(r,300));await t.tick(0)
  t.by('newMarkAll').click();await t.tick(0)
  assert.equal(t.by('newReadEvery').hidden,false);t.by('newReadEvery').click();await t.tick(0)
  assert.equal(t.callsOf('newPrs.markRead').at(-1)!.input.scope,'all');assert.equal(t.state.otherNew,0)
  t.state.rows[0].isNew=true;await t.emit('newPrs.changed',{});await new Promise(r=>setTimeout(r,300));await t.tick(0)
  t.by('newMarkAll').click();await t.tick(0)
  assert.equal(t.by('newReadEvery').hidden,true,'nothing outside the list: one choice only')
 }finally{t.close()}
})

test('新 PR（v0.8.3）：開啟 PR 詳情由 Worker 清除 NEW，清單隨即更新',async()=>{
 const t=await setup({introDismissed:true})
 try{
  t.state.rows[0].isNew=true
  await t.complete()
  assert.equal(t.by('rows').querySelectorAll('.newmark').length,1)
  // The worker marks the PR read when its detail is asked for, then tells every panel.
  t.setDetailHook(async(input:any)=>{const r=t.state.rows.find((x:any)=>x.key===input.key);r.isNew=false;setTimeout(()=>t.emit('newPrs.changed',{read:1}),0);return {row:{...r},description:'',reviewers:[],mergeStatus:'succeeded',targetCommit:''}})
  ;(t.by('rows').querySelector('article.pr .title') as any).click();await t.tick(0);await new Promise(r=>setTimeout(r,350));await t.tick(0)
  assert.equal(t.callsOf('pr.detail').length,1)
  assert.equal(t.by('rows').querySelectorAll('.newmark').length,0)
 }finally{t.close()}
})

test('v0.8.4 自動同步與通知：預設開啟／5 分鐘；切換間隔、自訂分秒驗證、關閉同步與通知立即存入偏好；狀態與測試通知',async()=>{
 const t=await setup()
 try{
  await t.complete()
  const card=t.by('autoSyncSection') as any
  assert.equal(card.querySelector('summary strong').textContent,'自動同步與通知')
  assert.equal(t.by('autoSyncEnabled').checked,true);assert.equal(t.by('autoSyncInterval').value,'300');assert.equal(t.by('notifyEnabled').checked,true);assert.equal(t.by('notifyScope').value,'all')
  assert.equal(t.by('autoSyncState').textContent,'每 5 分鐘 · 通知')
  assert.deepEqual([...t.by('autoSyncInterval').options].map((o:any)=>o.value),['60','180','300','600','custom'])
  const change=(id:string,v?:any)=>{const el=t.by(id) as any;if(v!==undefined){if(el.type==='checkbox')el.checked=v;else el.value=v}el.dispatchEvent(new t.win.Event('change'))}
  const saved=async()=>{await new Promise(r=>setTimeout(r,350));return t.storage.get('prefs').autoSync}
  change('autoSyncInterval','60');assert.deepEqual(await saved(),{enabled:true,intervalSec:60,notify:true,notifyScope:'all'})
  // Custom: shown only after choosing it; invalid values are refused with a reason and nothing is saved.
  assert.equal(t.by('autoSyncCustom').hidden,true)
  change('autoSyncInterval','custom');assert.equal(t.by('autoSyncCustom').hidden,false)
  for(const [m,s,why] of [['0','29','最短 30 秒'],['1','75','0～59'],['-1','0','整數'],['1.5','0','整數']]){
   (t.by('autoSyncMin') as any).value=m;(t.by('autoSyncSec') as any).value=s;t.by('autoSyncApply').click()
   assert.equal(t.by('autoSyncError').hidden,false);assert.ok(t.by('autoSyncError').textContent.includes(why),why)
  }
  assert.equal((await saved()).intervalSec,60,'nothing saved')
  ;(t.by('autoSyncMin') as any).value='1';(t.by('autoSyncSec') as any).value='30';t.by('autoSyncApply').click()
  assert.equal(t.by('autoSyncError').hidden,true);assert.equal((await saved()).intervalSec,90);assert.equal(t.by('autoSyncState').textContent,'每 1 分 30 秒 · 通知')
  assert.equal(t.by('autoSyncInterval').value,'custom');assert.equal((t.by('autoSyncMin') as any).value,'1')
  ;(t.by('autoSyncMin') as any).value='0';(t.by('autoSyncSec') as any).value='30';t.by('autoSyncApply').click();assert.equal((await saved()).intervalSec,30,'30 seconds is the minimum')
  change('notifyScope','review');assert.equal((await saved()).notifyScope,'review')
  change('notifyEnabled',false);assert.equal((await saved()).notify,false);assert.equal(t.by('notifyScope').disabled,true)
  change('autoSyncEnabled',false);assert.equal((await saved()).enabled,false);assert.equal(t.by('autoSyncState').textContent,'已關閉')
  assert.ok(t.by('prefsSummary').textContent.includes('背景自動同步已關閉'))
  // Status from the worker: interval, last success, state; repainted by autoSync.changed.
  card.open=true;card.dispatchEvent(new t.win.Event('toggle'));await t.tick(0);await new Promise(r=>setTimeout(r,10))
  const status=t.by('autoSyncStatus').textContent
  assert.ok(status.includes('目前同步間隔'));assert.ok(status.includes('最後成功同步'));assert.ok(status.includes('同步狀態'))
  await t.emit('autoSync.changed',{enabled:true,intervalSec:60,interval:'1 分鐘',state:'backoff',failures:2,lastSuccessAt:'',nextAt:'2026-12-01T02:00:00Z',lastResult:{ok:false,state:'error',error:'TFS HTTP 503'},stats:{runs:3,ok:0,failed:2,overlaps:0,resumes:0},notify:{stats:{notifications:0,sent:0,failed:1,skipped:0,tests:0},last:null,lastError:{at:'2026-12-01T01:00:00Z',code:'show:rate_limited'}},notifyUnavailable:''})
  const s2=t.by('autoSyncStatus').textContent
  assert.ok(s2.includes('同步失敗，延長間隔後重試'));assert.ok(s2.includes('連續失敗 2 次'));assert.ok(s2.includes('TFS HTTP 503'));assert.ok(s2.includes('show:rate_limited'));assert.ok(s2.includes('尚未成功同步'))
  // Test notification: one request, the worker's message shown.
  t.by('notifyTest').click();await t.tick(0);await new Promise(r=>setTimeout(r,5))
  assert.equal(t.callsOf('autoSync.testNotify').length,1);assert.equal(t.by('notifyTestStatus').textContent,'已送出測試通知。')
  // Restored after a restart from the saved preferences.
  const t2=await setup({storedPrefs:t.storage.get('prefs')})
  try{await t2.complete();assert.equal(t2.by('autoSyncEnabled').checked,false);assert.equal(t2.by('notifyEnabled').checked,false);assert.equal(t2.by('notifyScope').value,'review');assert.equal(t2.by('autoSyncInterval').value,'custom');assert.equal((t2.by('autoSyncSec') as any).value,'30')}finally{t2.close()}
 }finally{t.close()}
})


// ---- v0.8.7 update notice: setup first, every release of the range, acknowledged only when closed -----------------
const noticeVersions=(t:any)=>[...t.by('updateSummary').children].map((li:any)=>li.dataset.version)
const finishSetup=async(t:any)=>{typeConn(t,'https://tfs.example.com/tfs/DefaultCollection');t.by('wzNext').click();await t.tick(0);t.by('wzNext').click();await t.tick(0);t.by('wzLater').click();await t.tick(0);await t.tick(0)}
test('v0.8.7 單版本升級：更新前 → 目前版本、版本數、各版本卡片；查看完整更新紀錄即視為已讀',async()=>{
 const t=await setup({storedPrefs:{viewMode:'table',updates:{lastUsedVersion:'0.8.6',lastNotifiedVersion:'0.8.6'}}})
 try{
  await t.complete()
  const modal=t.by('updateBanner')
  assert.equal(modal.tagName,'DIALOG');assert.equal(modal.hidden,false);assert.equal(modal.open,true);assert.equal(modal.parentElement.id,'app')
  assert.equal(t.by('updateTitle').textContent,'已更新至 v0.8.7')
  assert.equal(t.by('updateFrom').textContent,'v0.8.6');assert.equal(t.by('updateTo').textContent,'v0.8.7')
  assert.equal(t.by('updateCount').textContent,'本次包含 1 個版本')
  assert.deepEqual(noticeVersions(t),['0.8.7'])
  const card=t.by('updateSummary').children[0]
  assert.ok(card.classList.contains('updrel'));assert.ok(card.querySelector('.updrelhead strong').textContent.startsWith('v0.8.7 · '))
  assert.equal(card.querySelectorAll('ul>li').length,5);assert.ok(card.querySelector('.release-notice').textContent.startsWith('注意：'))
  assert.equal(t.by('ackUpdate').textContent,'我知道了');assert.equal(t.by('viewUpdate').textContent,'查看完整更新紀錄')
  assert.equal(t.win.document.activeElement,t.by('updateTitle'))
  assert.equal(t.storage.get('prefs').updates.pendingFrom,'0.8.6','shown, not yet acknowledged')
  t.by('viewUpdate').click();await t.tick(0)
  assert.equal(modal.hidden,true);assert.equal(modal.open,false)
  assert.equal(t.storage.get('prefs').updates.acknowledgedVersion,'0.8.7');assert.equal(t.storage.get('prefs').updates.pendingFrom,undefined)
  assert.equal(t.storage.get('prefs').viewMode,'table')
  assert.equal(t.by('management').hidden,false);assert.equal(t.by('whatsNewPanel').hidden,false);assert.equal(t.by('whatsNewPanel').tagName,'SECTION')
  assert.equal(t.by('pageTitle').getAttribute('aria-label'),'設定：更新紀錄')
  assert.equal(t.by('installedVersion').textContent,'目前安裝版本：v0.8.7')
  // This panel runs as v0.8.7 (createWhatsNew above); the bundled list also has the newer v0.10.1, v0.10.0, v0.9.3, v0.9.2, v0.9.1 and v0.9.0 first.
  const all=[...t.by('releaseList').children] as any[],entries=all.slice(6)
  assert.equal(all.length,41);for(const [i,v] of ['v0.10.1','v0.10.0','v0.9.3','v0.9.2','v0.9.1','v0.9.0'].entries())assert.ok(all[i].textContent.includes(v),v);for(let i=0;i<6;i++)assert.equal(all[i].open,false)
  assert.equal(entries[0].open,true);assert.equal(entries.slice(1).every(e=>!e.open),true,'the versions of this update are open')
  assert.equal(entries[0].querySelector('.release-current').textContent,'目前安裝')
  entries[1].open=true;assert.equal(entries[0].open,true)
  assert.ok(entries[3].querySelector('.release-notice').textContent.includes('重新核准'))
  assert.ok(entries.at(-1).textContent.includes('發布日期未記載'))
  t.by('fullChangelog').click();await t.tick(0)
  assert.equal(t.callsOf('shell.openExternal').at(-1)?.input.url,'https://github.com/linkchain-corp/manmonths/blob/main/plugins/tfs-pr-browser/CHANGELOG.md')
  const next=await setup({storedPrefs:t.storage.get('prefs')})
  try{await next.complete();assert.equal(next.by('updateBanner').hidden,true,'acknowledged: same version restart is silent')}finally{next.close()}
 }finally{t.close()}
})
test('v0.8.7 跨多版本：由新到舊列出期間每一版、注意事項保留；「我知道了」失敗可重試',async()=>{
 const t=await setup({storedPrefs:{updates:{lastUsedVersion:'0.8.0',lastNotifiedVersion:'0.8.0'}}})
 try{
  await t.complete()
  assert.deepEqual(noticeVersions(t),['0.8.7','0.8.6','0.8.5','0.8.4','0.8.3','0.8.2','0.8.1'])
  assert.equal(t.by('updateFrom').textContent,'v0.8.0');assert.equal(t.by('updateCount').textContent,'本次包含 7 個版本')
  const card=(v:string)=>[...t.by('updateSummary').children].find((li:any)=>li.dataset.version===v) as any
  assert.ok(card('0.8.4').querySelector('.release-notice').textContent.includes('重新核准'))
  assert.ok(card('0.8.3').querySelector('.release-notice'));assert.equal(card('0.8.2').querySelector('.release-notice'),null)
  t.by('saveConnection').focus()
  t.state.updateWriteFails=true;t.by('ackUpdate').click();await t.tick(0)
  assert.equal(t.by('updateBanner').hidden,false);assert.ok(t.by('updateError').textContent.includes('請重試'))
  assert.equal(t.storage.get('prefs').updates.pendingFrom,'0.8.0')
  t.state.updateWriteFails=false;t.by('ackUpdate').click();await t.tick(0)
  assert.equal(t.by('updateBanner').hidden,true);assert.equal(t.by('updateError').textContent,'')
  assert.equal(t.storage.get('prefs').updates.acknowledgedVersion,'0.8.7')
 }finally{t.close()}
})
test('v0.8.7 全新安裝：只顯示首次設定，建立版本基準；之後重新開啟不誤判為升級',async()=>{
 const storage=new Map<string,any>()
 const t=await setup({...FRESH,storage})
 try{
  await t.tick(0)
  assert.equal(t.by('onboarding').hidden,false);assert.equal(t.by('updateBanner').hidden,true)
  assert.deepEqual(storage.get('prefs').updates,{lastUsedVersion:'0.8.7',acknowledgedVersion:'0.8.7'})
  await finishSetup(t)
  assert.equal(t.by('onboarding').hidden,true);assert.equal(storage.get('setup.v1')?.completed,true)
  assert.equal(t.by('updateBanner').hidden,true);assert.equal(t.callsOf('updates.present').length,0)
 }finally{t.close()}
 const again=await setup({storage})
 try{await again.complete();assert.equal(again.by('updateBanner').hidden,true);assert.equal(again.by('onboarding').hidden,true)}finally{again.close()}
})
test('v0.8.7 舊版升級需重新設定：更新提示等首次設定結束才出現；手動重跑首次設定不再觸發',async()=>{
 const t=await setup({...FRESH,storedPrefs:{viewMode:'table',updates:{lastUsedVersion:'0.8.5',lastNotifiedVersion:'0.8.5'}}})
 try{
  await t.tick(0)
  assert.equal(t.by('onboarding').hidden,false);assert.equal(t.by('updateBanner').hidden,true,'never two dialogs')
  assert.equal(t.callsOf('updates.present').length,0,'not claimed while the setup is open')
  assert.equal(t.storage.get('prefs').updates.pendingFrom,'0.8.5','recorded, not consumed')
  await finishSetup(t)
  assert.equal(t.by('onboarding').hidden,true)
  assert.equal(t.by('updateBanner').hidden,false);assert.deepEqual(noticeVersions(t),['0.8.7','0.8.6'])
  t.by('ackUpdate').click();await t.tick(0)
  assert.equal(t.by('updateBanner').hidden,true)
  t.by('settingsBtn').click();await t.tick(0);t.by('replayIntro').click();await t.tick(0)
  assert.equal(t.by('onboarding').hidden,false)
  t.by('dismissIntro').click();await t.tick(0);await t.tick(0)
  assert.equal(t.by('onboarding').hidden,true);assert.equal(t.by('updateBanner').hidden,true,'acknowledged notices do not return')
  assert.equal(t.callsOf('updates.present').length,1)
 }finally{t.close()}
})
test('v0.8.7 首次設定優先：更新提示顯示中開啟首次設定會先讓位，設定結束後再回來（仍未確認）',async()=>{
 const t=await setup({storedPrefs:{updates:{lastUsedVersion:'0.8.6'}}})
 try{
  await t.complete();assert.equal(t.by('updateBanner').open,true)
  t.win.eval("openWizard(1)");await t.tick(0)
  assert.equal(t.by('onboarding').hidden,false);assert.equal(t.by('updateBanner').hidden,true);assert.equal(t.by('updateBanner').open,false)
  assert.equal(t.storage.get('prefs').updates.pendingFrom,'0.8.6','hidden by the setup is not acknowledged')
  t.by('dismissIntro').click();await t.tick(0);await t.tick(0)
  assert.equal(t.by('updateBanner').hidden,false);assert.equal(t.by('updateBanner').open,true)
  assert.equal(t.callsOf('updates.present').length,1,'claimed once')
 }finally{t.close()}
})
test('v0.8.7 未確認即關閉：同一次 Orca 重新載入面板不重複，下次啟動 Orca 再顯示；確認後不再出現',async()=>{
 const storage=new Map<string,any>([['prefs',{updates:{lastUsedVersion:'0.8.6'}}]])
 let session:any=null
 const sameSession=(store:any)=>session??=createWhatsNew(store,'0.8.7')
 const t1=await setup({storage,updates:sameSession})
 try{await t1.complete();assert.equal(t1.by('updateBanner').hidden,false)}finally{t1.close()}
 const t2=await setup({storage,updates:sameSession})
 try{await t2.complete();assert.equal(t2.by('updateBanner').hidden,true,'panel reload / workspace switch in the same session')}finally{t2.close()}
 const t3=await setup({storage})
 try{
  await t3.complete();assert.equal(t3.by('updateBanner').hidden,false,'Orca restarted: still unacknowledged')
  assert.deepEqual(noticeVersions(t3),['0.8.7'])
  t3.by('dismissUpdate').click();await t3.tick(0);assert.equal(t3.by('updateBanner').hidden,true)
 }finally{t3.close()}
 const t4=await setup({storage})
 try{await t4.complete();assert.equal(t4.by('updateBanner').hidden,true)}finally{t4.close()}
})
test('v0.8.7 相同版本、降級與資料來自較新版本：不顯示',async()=>{
 for(const storedPrefs of [{updates:{lastUsedVersion:'0.9.1',acknowledgedVersion:'0.9.1'}},{updates:{lastUsedVersion:'0.10.0'}},{updates:{lastUsedVersion:'0.8.7',dismissedVersion:'0.8.7'}}]){
  const t=await setup({storedPrefs});try{await t.complete();assert.equal(t.by('updateBanner').hidden,true,JSON.stringify(storedPrefs))}finally{t.close()}
 }
})
test('v0.8.7 舊版缺少版本紀錄：不猜測原版本，只列目前版本（限制寫在該版注意事項）',async()=>{
 const t=await setup({storedPrefs:{viewMode:'table'},introDismissed:true})
 try{
  await t.complete()
  assert.equal(t.by('updateBanner').hidden,false)
  assert.equal(t.by('updateFrom').textContent,'較早版本');assert.equal(t.by('updateCount').textContent,'本次包含 1 個版本')
  assert.equal(t.by('updateBody').querySelector('.updlimit'),null,'no separate explanation above the list')
  assert.ok(t.by('updateSummary').children[0].querySelector('.release-notice').textContent.includes('無法得知原本版本'))
  assert.deepEqual(noticeVersions(t),['0.8.7'])
 }finally{t.close()}
})
test('v0.8.7 偏好無法讀寫時仍可查看內附更新紀錄，不消耗也不建立升級紀錄',async()=>{
 const t=await setup({storedPrefs:{updates:{lastUsedVersion:'0.8.4'}},updatesUnavailable:true})
 try{
  await t.complete();assert.equal(t.by('updateBanner').hidden,true)
  t.by('settingsBtn').click();t.win.document.querySelector('[data-settings="whatsNewPanel"]').click();await t.tick(0)
  assert.equal(t.by('releaseList').children.length,41)
  assert.deepEqual(t.storage.get('prefs').updates,{lastUsedVersion:'0.8.4'})
 }finally{t.close()}
})
test('v0.8.7 update dialog: Escape acknowledges, Tab stays inside, focus returns',async()=>{
 const t=await setup({storedPrefs:{updates:{lastUsedVersion:'0.8.4'}}})
 try{
  await t.complete()
  const modal=t.by('updateBanner')
  assert.equal(modal.open,true)
  for(const el of modal.querySelectorAll('button,[tabindex]'))Object.defineProperty(el,'offsetParent',{get:()=>modal})
  t.by('ackUpdate').focus()
  t.win.document.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true}))
  assert.equal(t.win.document.activeElement,t.by('dismissUpdate'))
  t.win.document.dispatchEvent(new t.win.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))
  await t.tick(0)
  assert.equal(modal.hidden,true);assert.equal(modal.open,false)
  assert.equal(t.storage.get('prefs').updates.acknowledgedVersion,'0.8.7');assert.equal(t.storage.get('prefs').updates.dismissedVersion,'0.8.7')
 }finally{t.close()}
})
test('v0.8.7 更新提示版面：標題與按鈕固定、只有內容捲動；版本卡片沿用雙色交替；窄側欄與高對比',async()=>{
 const css=await readFile(new URL('../src/style.css',import.meta.url),'utf8'),html=await readFile(new URL('../src/panel.html',import.meta.url),'utf8')
 const rule=(sel:string)=>{const i=css.indexOf(sel+'{');assert.ok(i>=0,sel);return css.slice(i,css.indexOf('}',i))}
 assert.match(rule('#updateBanner[open]'),/display:flex;flex-direction:column;overflow:hidden/)
 assert.match(rule('.updbody'),/flex:1 1 auto;min-height:0;max-height:var\(--upd-fit,340px\);overflow-y:auto;overflow-x:hidden/)
 assert.match(rule('#updateBanner .updhead'),/flex:none/);assert.match(rule('#updateBanner .updfoot'),/flex:none/)
 assert.match(css,/\.sec-a,[^{]*#updateSummary>\.updrel:nth-child\(odd\)/);assert.match(css,/\.sec-b,[^{]*#updateSummary>\.updrel:nth-child\(even\)/)
 assert.match(rule('.updrel'),/background:var\(--sec-bg\)/)
 assert.match(css,/@media \(max-width:420px\)\{\n  #updateBanner\{width:calc\(100% - 12px\)/)
 assert.match(css,/@media \(forced-colors:active\)\{\.updrel\{border-color:CanvasText\}\}/)
 assert.ok(!/#[0-9a-f]{3,6}\b/i.test(css.slice(css.indexOf('v0.8.7 update notice'))),'theme tokens only, no fixed colours')
 // Body, header and actions are siblings: the title and the buttons never scroll away with a long list.
 const dom=new JSDOM(html),d=dom.window.document
 assert.deepEqual([...d.getElementById('updateBanner')!.children].map(el=>el.id||el.className),['introhead updhead','updateBody','skillaskacts updfoot','updateError'])
 assert.equal(d.getElementById('updateSummary')!.parentElement!.id,'updateBody')
})
test('v0.8.7 大量更新內容：自 v0.2.0 升級列出全部 34 個版本於可捲動區域',async()=>{
 const t=await setup({storedPrefs:{updates:{lastUsedVersion:'0.2.0'}}})
 try{
  await t.complete()
  assert.equal(t.by('updateSummary').children.length,34);assert.equal(t.by('updateCount').textContent,'本次包含 34 個版本')
  assert.equal(noticeVersions(t)[0],'0.8.7');assert.equal(noticeVersions(t).at(-1),'0.3.0')
  assert.equal(t.by('updateBody').getAttribute('role'),'region');assert.equal(t.by('updateBody').tabIndex,0)
  assert.equal(t.by('updateBody').style.getPropertyValue('--upd-fit'),'320px','sized to one release (at least 320px), the rest scrolls')
 }finally{t.close()}
})

test('v0.8.7 逐版升級：v0.8.0～v0.8.6 升到 v0.8.7 各自列出正確版本；v0.8.7 重新啟動不顯示',async()=>{
 const all=['0.8.7','0.8.6','0.8.5','0.8.4','0.8.3','0.8.2','0.8.1']
 const report:any[]=[]
 for(const from of ['0.8.0','0.8.1','0.8.2','0.8.3','0.8.4','0.8.5','0.8.6','0.8.7']){
  const storage=new Map<string,any>([['prefs',{viewMode:'table',updates:{lastUsedVersion:from,lastNotifiedVersion:from}}]])
  const t=await setup({storage})
  try{
   await t.complete()
   const expected=all.slice(0,all.indexOf(from)<0?all.length:all.indexOf(from))
   const shown=!t.by('updateBanner').hidden
   report.push({from,shown,range:shown?t.by('updateFrom').textContent+' → '+t.by('updateTo').textContent:'',count:shown?t.by('updateCount').textContent:'',versions:shown?noticeVersions(t).join(','):''})
   if(!expected.length){assert.equal(shown,false,from);continue}
   assert.equal(shown,true,from);assert.equal(t.by('updateBanner').open,true)
   assert.equal(t.by('updateTitle').textContent,'已更新至 v0.8.7')
   assert.equal(t.by('updateFrom').textContent,'v'+from);assert.equal(t.by('updateTo').textContent,'v0.8.7')
   assert.equal(t.by('updateCount').textContent,'本次包含 '+expected.length+' 個版本')
   assert.deepEqual(noticeVersions(t),expected,from)
   for(const li of t.by('updateSummary').children as any){assert.ok(li.querySelector('ul>li'),from+' '+li.dataset.version+' has highlights')}
   assert.equal(t.by('onboarding').hidden,true,'never together with the setup')
   t.by('ackUpdate').click();await t.tick(0)
   assert.equal(t.by('updateBanner').hidden,true);assert.equal(storage.get('prefs').updates.acknowledgedVersion,'0.8.7')
  }finally{t.close()}
  const again=await setup({storage})
  try{await again.complete();assert.equal(again.by('updateBanner').hidden,true,from+' acknowledged, restart is silent')}finally{again.close()}
 }
 console.log(JSON.stringify(report))
})

// ---- v0.8.6 visual consistency ----------------------------------------------------------------------------------
test('v0.8.6 使用說明：區塊型收合、預設只展開基本操作、可同時展開，涵蓋近期功能並保留範例與首次設定',async()=>{
 const t=await setup({introDismissed:true})
 try{
  await t.complete();t.by('helpBtn').click();await t.tick(0)
  const secs=[...t.by('helpPanel').querySelectorAll('.drawerbody>details')] as any[]
  assert.ok(secs.length>=10)
  for(const s of secs){
   assert.ok(s.classList.contains('settingsection')&&s.classList.contains('card')&&s.classList.contains('helpsec'),s.id)
   const sum=s.querySelector(':scope>summary')
   assert.ok(sum.querySelector('.cardicon .ic'),'icon: '+s.id);assert.ok(sum.querySelector('.cardtext strong').textContent.trim());assert.ok(sum.querySelector('.cardtext small').textContent.trim(),'description: '+s.id)
   assert.ok(s.querySelector(':scope>.cardbody'),'body: '+s.id)
  }
  assert.deepEqual(secs.filter(s=>s.open).map(s=>s.querySelector('.cardtext strong').textContent),['基本操作與搜尋語法'])
  const titles=secs.map(s=>s.querySelector('.cardtext strong').textContent)
  for(const want of ['排序、分組與群組順序','NEW 標記與已讀','背景自動同步與 Windows 通知','更新紀錄與版本提示','Bot 設定與送審流程','常見問題與復原操作'])assert.ok(titles.includes(want),want)
  const text=t.by('helpPanel').textContent
  for(const want of ['群組排序','只看新 PR','全部標為已讀','開啟 PR 詳情即標為已讀','刷新間隔','僅待我審核的新 PR','目前安裝','勿打擾'])assert.ok(text.includes(want),want)
  t.by('helpSort').open=true;t.by('helpNew').open=true
  assert.equal(t.by('helpBasics').open,true,'several topics open at once');assert.equal(t.by('helpNew').open,true)
  assert.ok(t.by('helpPanel').querySelector('[data-search-example="#12345"]')&&t.by('replayIntro'))
  t.by('helpPanel').querySelector('[data-guide="autosync"]').click();await t.tick(0)
  assert.equal(t.by('settingsPanel').open,true);assert.equal(t.by('autoSyncSection').open,true)
  t.by('helpBtn').click();await t.tick(0)
  t.by('helpPanel').querySelector('[data-guide="releases"]').click();await t.tick(0)
  assert.equal(t.by('whatsNewPanel').hidden,false)
 }finally{t.close()}
})

test('v0.8.6 專案關聯：精簡列、文字狀態與來源標記，雙色依顯示中的列交替',async()=>{
 const t=await setup({introDismissed:true,links:[
  {id:'orca-1',name:'範例工作',hostId:'local',state:'linked',link:{tfsProjectId:G(1),repoId:G(11),source:'manual'},workspaces:[]},
  {id:'orca-2',name:'自動工作',hostId:'local',state:'linked',link:{tfsProjectId:G(1),repoId:G(12),source:'auto'},workspaces:[]},
  {id:'orca-3',name:'空白工作',hostId:'local',state:'unlinked',workspaces:[]},
  {id:'orca-4',name:'失效工作',hostId:'local',state:'invalid',link:{tfsProjectId:G(2),repoId:G(21),source:'manual'},workspaces:[]}]})
 try{
  await t.complete();await openSettings(t,'linksPanel')
  const rows=[...t.by('linksRows').children] as any[]
  assert.equal(rows.length,4)
  const tags=rows.map(r=>[r.querySelector('.linkname').textContent,r.querySelector('.linkstate').textContent,r.querySelector('.linksource')?.textContent??''])
  assert.deepEqual(tags,[['範例工作','已關聯','手動關聯'],['自動工作','已關聯','自動關聯'],['空白工作','未關聯',''],['失效工作','關聯失效','手動關聯']])
  assert.equal(rows[2].querySelector('.linksummary').textContent,'尚未關聯 TFS 存放庫');assert.ok(rows[2].querySelector('.linksummary').classList.contains('none'))
  assert.deepEqual(rows.map(r=>r.classList.contains('alt')),[false,true,false,true])
  t.by('linksSearch').value='手動';t.by('linksSearch').dispatchEvent(new t.win.Event('input'))
  assert.deepEqual(rows.map(r=>r.hidden),[false,true,true,false],'the source tag is searchable')
  assert.deepEqual(rows.filter(r=>!r.hidden).map(r=>r.classList.contains('alt')),[false,true])
  t.by('linksSearch').value='失效';t.by('linksSearch').dispatchEvent(new t.win.Event('input'))
  assert.deepEqual(rows.filter(r=>!r.hidden).map(r=>r.classList.contains('alt')),[false],'stripes restart from the first visible row')
 }finally{t.close()}
})

test('v0.8.6 styles: shared section tokens for both themes, mixed from the tone palette; semantic colours and the PR list untouched',async()=>{
 const css=await readFile(new URL('../src/style.css',import.meta.url),'utf8'),block=css.slice(css.indexOf('/* ---- v0.8.6'))
 assert.ok(block.length>2000)
 assert.ok(!/#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i.test(block.replace(/url\("data:[^"]*"\)/g,'')),'no fixed colours: tokens come from the palette')
 const root=block.match(/:root\{([^}]*)\}/)![1],light=block.match(/html\.light\{([^}]*)\}/)![1]
 for(const k of ['bg','hover','line','rail','icon','icon-bg'])for(const s of ['a','b']){
  assert.match(root,new RegExp('--sec-'+s+'-'+k+':'),'dark '+s+' '+k);assert.match(light,new RegExp('--sec-'+s+'-'+k+':'),'light '+s+' '+k)
 }
 assert.match(root,/--sec-a-hue:color-mix\(in srgb,var\(--t-slate\)[^;]*var\(--t-blue\)\)/);assert.match(root,/--sec-b-hue:color-mix\(in srgb,var\(--t-slate\)[^;]*var\(--t-green\)\)/)
 assert.ok(!/overflow-x:\s*(auto|scroll)/.test(block),'no horizontal scrolling')
 assert.ok(!/#rows|\.group\b|\.pr\b|--s-active|--ok:|--warn:|--bad:/.test(block),'the PR list and semantic colour tokens are not redefined')
})

// ---- v0.9.1 ------------------------------------------------------------------------------------------------------------
test('DOM v0.9.1 pre-send: a new chat is stated in the same confirm block with its reason; the button carries the plan token; 取消 sends nothing',async()=>{
 const t=await setup()
 try{
  await t.complete()
  const key=t.state.rows[0].key
  const confirm={state:'confirm',reasons:[],entry:null,chat:{action:'new',reason:'limit_reached',why:'此審核 Chat 已送審 6 次（首次 1 次＋接續 5 次），已達接續上限 5 次。',note:'',count:0,limit:5,chatId:'',confirmNew:true,token:'tok-new'}}
  const ok={state:'accepted',chat:{action:'new',reason:'limit_reached',confirmNew:true},entry:{prKey:key,state:'accepted',botName:'PR 審核',at:'2026-12-04T10:00:00Z',chatId:'c2',sha:'a'.repeat(40),replies:[]}}
  t.sendReplies.push(confirm)
  t.buttons(t.by('rows'),'送審')[0].click();await t.tick(0)
  const text=t.by('rows').textContent
  assert.ok(text.includes('⚠ 本次將建立新的審核 Chat'));assert.ok(text.includes('原因：此審核 Chat 已送審 6 次（首次 1 次＋接續 5 次），已達接續上限 5 次。'))
  assert.ok(text.includes('原審核 Chat 與歷程將保留，但本次不沿用原對話上下文。'))
  assert.equal(t.buttons(t.by('rows'),'仍要送出').length,0)
  t.buttons(t.by('rows'),'取消')[0].click();await t.tick(0)
  assert.equal(t.callsOf('dispatch.send').length,1,'取消: nothing more sent');assert.equal(t.by('rows').textContent.includes('本次將建立新的審核 Chat'),false)
  t.sendReplies.push(confirm,ok)
  t.buttons(t.by('rows'),'送審')[0].click();await t.tick(0)
  const go=t.buttons(t.by('rows'),'建立新 Chat 並送審')[0];assert.ok(go);go.click();await t.tick(0)
  const sent=t.callsOf('dispatch.send').at(-1).input
  assert.equal(sent.confirm,true);assert.equal(sent.chatToken,'tok-new')
  assert.equal(t.by('rows').textContent.includes('本次將建立新的審核 Chat'),false)
 }finally{t.close()}
})
test('DOM v0.9.1 pre-send: Model/Effort unknown → 接續原 Chat / 建立新 Chat, each with its token; a shown continuation names its count',async()=>{
 const t=await setup()
 try{
  await t.complete()
  const key=t.state.rows[0].key,ok={state:'accepted',chat:{action:'reuse',count:2},entry:{prKey:key,state:'accepted',botName:'PR 審核',at:'2026-12-04T10:00:00Z',chatId:'c1',sha:'a'.repeat(40),replies:[]}}
  t.sendReplies.push({state:'confirm',reasons:[],entry:null,chat:{action:'ask',reason:'compat_unknown',why:'外掛無法確認原 Chat 實際使用的 Model／Effort。',chatId:'c1',count:2,confirmNew:false,token:''},chatChoices:[{chat:'reuse',label:'接續原 Chat 並送審',hint:'h',token:'tok-r'},{chat:'new',label:'建立新 Chat 並送審',hint:'h',token:'tok-n'}]},ok)
  t.buttons(t.by('rows'),'送審')[0].click();await t.tick(0)
  assert.ok(t.by('rows').textContent.includes('⚠ 無法確認能否接續原審核 Chat'))
  t.buttons(t.by('rows'),'接續原 Chat 並送審')[0].click();await t.tick(0)
  let sent=t.callsOf('dispatch.send').at(-1).input
  assert.equal(sent.chat,'reuse');assert.equal(sent.chatToken,'tok-r')
  // The same-version question shows the block anyway: the continuation is named, the button says what happens.
  t.sendReplies.push({state:'confirm',reasons:['已完成此 PR 相同版本的審核。是否重新審核？'],entry:null,chat:{action:'reuse',reason:'',count:3,limit:0,chatId:'c1',confirmNew:false,token:'tok-r3'}},ok)
  t.buttons(t.by('rows'),'送審')[0].click();await t.tick(0)
  assert.ok(t.by('rows').textContent.includes('本次將接續原審核 Chat（第 3 次接續）'))
  t.buttons(t.by('rows'),'接續原 Chat 並送審')[0].click();await t.tick(0)
  sent=t.callsOf('dispatch.send').at(-1).input
  assert.equal(sent.confirm,true);assert.equal(sent.chatToken,'tok-r3')
 }finally{t.close()}
})
test('DOM v0.9.1 「有新版本」: hidden without an update; icon + text after the list tabs; tooltip; popover with versions; gone after update',async()=>{
 const t=await setup()
 try{
  await t.complete()
  const chip=t.by('updateChip')
  assert.equal(chip.hidden,true,'no update: nothing shown')
  assert.equal(chip.previousElementSibling.id,'stats','right after 全部 PR／待我審核／我建立的')
  const view={installed:'0.9.1',latest:'0.9.2',hasUpdate:true,status:'available',statusText:'有新版本',checking:false,lastFailed:false,lastSuccessAt:Date.parse('2026-12-17T10:00:00Z'),nextAt:Date.parse('2026-12-17T11:00:00Z'),prefs:{enabled:true,notify:true,intervalMin:60},notifyUnavailable:'',changelog:'https://github.com/linkchain-corp/manmonths/blob/main/plugins/tfs-pr-browser/CHANGELOG.md',pluginUrl:'https://github.com/linkchain-corp/manmonths/tree/main/plugins/tfs-pr-browser'}
  await t.emit('updateCheck.changed',view)
  assert.equal(chip.hidden,false);assert.ok(chip.textContent.includes('有新版本'));assert.ok(chip.querySelector('svg'))
  assert.equal(chip.title,'有新版本：v0.9.2（目前安裝 v0.9.1）')
  chip.click();await t.tick(0)
  assert.equal(t.by('updatePop').hidden,false);assert.equal(t.by('updatePopLatest').textContent,'v0.9.2');assert.equal(t.by('updatePopInstalled').textContent,'v0.9.1')
  t.by('updatePopInfo').click();await t.tick(0)
  assert.equal(t.callsOf('shell.openExternal').at(-1).input.url,view.changelog);assert.equal(t.by('updatePop').hidden,true)
  // Settings section shows the same state.
  assert.equal(t.by('verLatest').textContent,'v0.9.2');assert.equal(t.by('verState').dataset.state,'warn')
  // Updated: the hint goes away.
  await t.emit('updateCheck.changed',{...view,installed:'0.9.2',hasUpdate:false,status:'latest',statusText:'已是最新版'})
  assert.equal(chip.hidden,true);assert.equal(t.by('verStatusText').textContent,'已是最新版')
 }finally{t.close()}
})
test('DOM v0.9.1 外掛版本與更新: toggles and interval saved as preferences; 立即檢查; 前往 ORCA 外掛管理 explains (no API to open it)',async()=>{
 const t=await setup()
 try{
  await t.complete()
  t.state.updateView={installed:'0.9.1',latest:'0.9.1',hasUpdate:false,status:'latest',statusText:'已是最新版',checking:false,lastFailed:false,lastSuccessAt:1,nextAt:2,prefs:{enabled:true,notify:true,intervalMin:60},notifyUnavailable:''}
  t.by('settingsBtn').click();t.win.document.querySelector('[data-settings="whatsNewPanel"]').click();await t.tick(0)
  assert.equal(t.by('versionCheck').hidden,false)
  assert.equal(t.by('verEnabled').checked,true);assert.equal(t.by('verNotify').checked,true);assert.equal(t.by('verInterval').value,'60')
  t.by('verInterval').value='180';t.by('verInterval').dispatchEvent(new t.win.Event('change'))
  t.by('verNotify').checked=false;t.by('verNotify').dispatchEvent(new t.win.Event('change'))
  await t.tick(400);await new Promise(r=>setTimeout(r,400));await t.tick(0)
  const saved=t.callsOf('store.set').filter(c=>c.input.key==='prefs').at(-1)?.input.value
  assert.equal(JSON.stringify(saved?.updateCheck),JSON.stringify({enabled:true,notify:false,intervalMin:180}))
  t.by('verCheckNow').click();await t.tick(0)
  assert.equal(t.callsOf('updateCheck.now').length,1);assert.ok(t.by('verMsg').textContent.startsWith('檢查完成'))
  assert.equal(t.by('verManageHint').hidden,true);t.by('verManage').click();assert.equal(t.by('verManageHint').hidden,false)
 }finally{t.close()}
})
test('DOM v0.9.1 審核 Bot settings: reopen tab (default on) and Home Chat report (default off) are saved at once; limit hint says 不限制',async()=>{
 const t=await setup()
 try{
  t.state.reuse={ok:true,limit:0,limitSet:false,reopenTab:true,homeReport:false,max:100,defaultLimit:0}
  await t.complete()
  t.by('botChip').click();await t.tick(0);await t.tick(0)
  assert.equal(t.by('reuseReopen').checked,true);assert.equal(t.by('reuseHomeReport').checked,false)
  assert.ok(t.by('reuseHint').textContent.includes('0 代表不限制（預設）'))
  t.by('reuseHomeReport').checked=true;t.by('reuseHomeReport').dispatchEvent(new t.win.Event('change'))
  // v0.9.1 a save covers its section with a mask at once, and takes it away (after at least 350 ms) when the Worker answers.
  const card=t.by('commCard'),mask=()=>card.querySelector(':scope>.savemask')
  assert.ok(mask(),'mask shown while saving');assert.equal(mask().textContent,'儲存中…');assert.equal(card.getAttribute('aria-busy'),'true')
  await t.tick(0)
  assert.equal(JSON.stringify(t.callsOf('chatReuse.set').at(-1).input),'{"homeReport":true}')
  await new Promise(r=>setTimeout(r,400))
  assert.equal(mask(),null,'mask removed after the save');assert.equal(card.hasAttribute('aria-busy'),false);assert.equal(card.classList.contains('saving'),false)
  t.by('reuseReopen').checked=false;t.by('reuseReopen').dispatchEvent(new t.win.Event('change'));await t.tick(0)
  assert.equal(JSON.stringify(t.callsOf('chatReuse.set').at(-1).input),'{"reopenTab":false}')
  assert.ok(t.by('reuseToggleStatus').textContent.includes('已關閉'))
  // Home Chat report: marked 僅 Home Chat 主控, and the note says whether it applies to the Bot being edited.
  assert.ok(t.win.document.querySelector('label:has(#reuseHomeReport) .scopetag').textContent==='僅 Home Chat 主控')
  const scope=t.by('homeReportScope'),radio=(v:string)=>t.win.document.querySelector('input[name=dispatchMode][value='+v+']')
  assert.equal(scope.hidden,false);assert.equal(scope.classList.contains('warn'),true)
  assert.equal(scope.textContent,'「PR 審核」目前為直接派送，此設定對它不會作用；改為 Home Chat 主控並儲存後才會回報。')
  radio('home').checked=true;radio('home').dispatchEvent(new t.win.Event('change'))
  assert.equal(scope.classList.contains('warn'),false)
  assert.equal(scope.textContent,'「PR 審核」改為 Home Chat 主控尚未儲存；儲存後審核完成會回報它的 Home Chat。')
 }finally{t.close()}
})
test('DOM v0.9.1 normalizePrefs: updateCheck defaults (on, notify on, 1 hour); only offered intervals',()=>{
 const {normalizePrefs,updateCheckPrefsOf}=helpers
 assert.deepEqual(normalizePrefs(null).updateCheck,{enabled:true,notify:true,intervalMin:60})
 assert.deepEqual(updateCheckPrefsOf({enabled:false,notify:false,intervalMin:1440}),{enabled:false,notify:false,intervalMin:1440})
 assert.equal(updateCheckPrefsOf({intervalMin:5}).intervalMin,60)
})

// ---- v0.10.0 PR 快捷核准 (panel side; the worker's checks are in approval-v0100.test.ts) -------------------------------
const AP_VIEW=(o:any={})=>({state:'ready',me:{id:G(101),name:'王小明'},wasReviewer:true,myVote:0,ai:{passed:[{botName:'PR 審核',scope:'綜合 PR 審核',requestId:G(900)}]},blockers:[],notices:[],threads:{total:2,open:[],unknown:[],resolved:2,system:3,deleted:0},negatives:[],sourceSha:'a'.repeat(40),targetSha:'b'.repeat(40),token:'tok-1',expiresAt:'2026-12-17T02:03:00Z',busy:false,lastOp:null,...o})
async function approvalSetup(o:{items?:any;enabled?:boolean;check?:any;confirm?:any;recheck?:any;rows?:(t:any)=>void}={}){
 const replies:any={check:o.check??{result:'checked',view:AP_VIEW()},confirm:o.confirm,recheck:o.recheck}
 const t=await setup({introDismissed:true,approval:(name:string,input:any)=>{
  if(name==='approval.list'){const items:any={};for(const k of input.keys)if(o.items?.[k]!==undefined)items[k]=o.items[k];else if(!o.items)items[k]={ai:'passed',reasons:[],passed:1,op:null,busy:false};return {enabled:o.enabled!==false,items}}
  const r=replies[name.slice(9)];return typeof r==='function'?r(input):r
 }})
 o.rows?.(t)
 await t.complete();await t.tick(0);await t.tick(0)
 const btnOf=(id:number)=>t.by('rows').querySelector('[data-approve="'+t.state.rows.find((r:any)=>r.id===id).key+'"]') as any
 const box=()=>t.by('rows').querySelector('.approvalbox') as any
 return {...t,replies,btnOf,box}
}
test('DOM v0.10.0 PR 核准 button: shown only for an AI pass of an active non-draft PR; 我已核准 follows the TFS vote; auto-complete shows 未符合核准條件',async()=>{
 const t=await approvalSetup({rows:t=>{t.state.rows.push(t.row(4,{myVote:10}),t.row(5,{autoComplete:true}),t.row(6,{rejections:1}))},items:{
  ['c|'+G(1)+'|'+G(11)+'|1']:{ai:'passed',reasons:[],passed:1,op:null,busy:false},['c|'+G(1)+'|'+G(11)+'|4']:{ai:'passed',reasons:[],passed:1,op:null,busy:false},
  ['c|'+G(1)+'|'+G(11)+'|5']:{ai:'passed',reasons:[],passed:1,op:null,busy:false},['c|'+G(1)+'|'+G(11)+'|6']:{ai:'passed',reasons:[],passed:1,op:null,busy:false},
  ['c|'+G(1)+'|'+G(11)+'|3']:{ai:'passed',reasons:[],passed:1,op:null,busy:false},['c|'+G(1)+'|'+G(12)+'|2']:{ai:'none',reasons:[],passed:0,op:null,busy:false}}})
 try{
  assert.equal(t.btnOf(1).textContent,'PR 核准');assert.ok(t.btnOf(1).classList.contains('is-ready'))
  assert.equal(t.btnOf(2),null,'no AI pass: no button');assert.equal(t.btnOf(3),null,'a draft: no button')
  assert.equal(t.btnOf(4).textContent,'我已核准');assert.ok(t.btnOf(4).classList.contains('is-done'))
  assert.equal(t.btnOf(5).textContent,'未符合核准條件');assert.match(t.btnOf(5).title,/自動完成/)
  assert.equal(t.btnOf(6).textContent,'未符合核准條件');assert.match(t.btnOf(6).title,/等待作者修正或拒絕核准/)
  assert.equal(t.callsOf('approval.check').length+t.callsOf('approval.confirm').length,0,'listing never checks or writes')
 }finally{t.close()}
})
test('DOM v0.10.0 confirm block: 「PR 核准前確認」 with the checklist in the send-confirm style; 取消 sends nothing to TFS',async()=>{
 const t=await approvalSetup()
 try{
  t.btnOf(1).click();await t.tick(0)
  assert.equal(t.callsOf('approval.check').length,1);assert.deepEqual(JSON.parse(JSON.stringify(t.callsOf('approval.check')[0].input)),{key:t.state.rows[0].key})
  const box=t.box();assert.ok(box.classList.contains('dispatch'),'same block style as 送出前請確認');assert.equal(t.win.document.querySelector('dialog[open]'),null,'no modal')
  assert.equal(box.querySelector('.aphead').textContent,'PR 核准前確認')
  const checks=[...box.querySelectorAll('.apchecks li')].map((li:any)=>li.textContent)
  assert.equal(checks.length,5);assert.match(checks[0],/^AI 審核通過：「PR 審核」（綜合 PR 審核）/);assert.match(checks[1],/審核版本與目前 PR 版本一致/);assert.match(checks[2],/無未解決的有效討論/);assert.match(checks[3],/無其他審核者負面投票/);assert.match(checks[4],/核准帳號：王小明/)
  assert.match(box.textContent,/本次僅執行核准投票，不會由外掛合併或完成 PR。/)
  assert.equal(t.buttons(box,'確認核准').length,1);t.buttons(box,'取消')[0].click();await t.tick(0)
  assert.equal(t.box(),null);assert.equal(t.callsOf('approval.confirm').length,0,'cancel: no TFS write')
 }finally{t.close()}
})
test('DOM v0.10.0 not a reviewer: the add-self notice and 「加入自己並核准」; confirming sends only the key and the token; result 我已核准',async()=>{
 const t=await approvalSetup({check:{result:'checked',view:AP_VIEW({wasReviewer:false,myVote:null,notices:[{code:'add_self',text:'您目前不在此 PR 的審核者名單中，核准後 TFS 將新增您為審核者，並投下核准票。'}]})},
  confirm:(input:any)=>{t.state.rows[0].myVote=10;return {result:'approved',message:'已核准：TFS 已記錄您的核准票。',operation:{operationId:G(77),state:'approved',reviewerName:'王小明'},view:AP_VIEW({state:'approved',myVote:10,token:undefined})}}})
 try{
  t.btnOf(1).click();await t.tick(0)
  const box=t.box();assert.match(box.querySelector('.chatwarn').textContent,/您目前不在此 PR 的審核者名單中，核准後 TFS 將新增您為審核者，並投下核准票。/)
  assert.equal(t.buttons(box,'確認核准').length,0);t.buttons(box,'加入自己並核准')[0].click();await t.tick(0);await t.tick(0)
  assert.deepEqual(t.callsOf('approval.confirm').map(c=>JSON.parse(JSON.stringify(c.input))),[{key:t.state.rows[0].key,token:'tok-1'}])
  assert.match(t.box().textContent,/已核准：TFS 已記錄您的核准票/)
  await t.complete();await t.tick(0)
  assert.equal(t.btnOf(1).textContent,'我已核准')
 }finally{t.close()}
})
test('DOM v0.10.0 blocked: the reasons, the unresolved discussions with links to the original threads; no way to approve anyway',async()=>{
 const url='https://tfs.example.com/tfs/DefaultCollection/x/pullrequest/1?_a=overview&discussionId=5'
 const t=await approvalSetup({check:{result:'checked',view:AP_VIEW({state:'blocked',token:undefined,blockers:[{code:'negative_vote',text:'王工程師：等待作者修正。'},{code:'open_threads',text:'尚有 2 則未解決的討論。'},{code:'bot_changes',text:'「資安審核 Bot」（資安審核）需要修正（1 項）。'}],
  threads:{total:3,open:[{id:5,status:'active',statusText:'作用中',author:'王工程師',summary:'請確認這段',file:'/src/a.ts',url},{id:6,status:'pending',statusText:'暫止',author:'陳工程師',summary:'x',file:'',url}],unknown:[],resolved:1,system:0,deleted:0}})}})
 try{
  t.btnOf(1).click();await t.tick(0)
  const box=t.box();assert.match(box.querySelector('.aphead').textContent,/未符合核准條件/)
  assert.deepEqual([...box.querySelectorAll('ul:not(.apchecks) > li')].slice(0,3).map((li:any)=>li.textContent),['王工程師：等待作者修正。','尚有 2 則未解決的討論。','「資安審核 Bot」（資安審核）需要修正（1 項）。'])
  assert.match(box.querySelector('.apthreads summary').textContent,/未解決的討論（2 則）/)
  for(const label of ['確認核准','加入自己並核准','仍要核准'])assert.equal(t.buttons(box,label).length,0,label)
  t.buttons(box,'原始討論')[0].click();await t.tick(0)
  assert.equal(t.callsOf('shell.openExternal').at(-1)!.input.url,url)
  assert.equal(t.buttons(box,'查看 PR').length,1);assert.equal(t.callsOf('approval.confirm').length,0)
 }finally{t.close()}
})
test('DOM v0.10.0 a lost answer shows 核准結果待確認 with 重新確認結果, which only re-reads (never resends)',async()=>{
 const op={operationId:G(78),state:'unknown',reviewerName:'王小明'}
 const t=await approvalSetup({confirm:{result:'unknown',message:'核准結果待確認：無法確認 TFS 是否已記錄投票，不會自動重送。',operation:op},recheck:{result:'not_applied',message:'TFS 沒有您的核准票。',operation:{...op,state:'not_applied'}}})
 try{
  t.btnOf(1).click();await t.tick(0);t.buttons(t.box(),'確認核准')[0].click();await t.tick(0);await t.tick(0)
  assert.match(t.box().textContent,/核准結果待確認/)
  t.buttons(t.box(),'重新確認結果')[0].click();await t.tick(0);await t.tick(0)
  assert.deepEqual(t.callsOf('approval.recheck').map(c=>JSON.parse(JSON.stringify(c.input))),[{key:t.state.rows[0].key,operationId:G(78)}])
  assert.equal(t.callsOf('approval.confirm').length,1,'never resent');assert.match(t.box().textContent,/TFS 沒有您的核准票/)
 }finally{t.close()}
})
test('DOM v0.10.0 settings: 「PR 核准」 on by default, 要求確認 fixed on; turning it off hides every entry and is saved',async()=>{
 const t=await approvalSetup()
 try{
  assert.ok(t.btnOf(1))
  assert.equal(t.by('approvalEnabled').checked,true);assert.equal(t.by('approvalConfirm').checked,true);assert.equal(t.by('approvalConfirm').disabled,true)
  assert.match(t.by('approvalSection').textContent,/Windows/);assert.match(t.by('approvalSection').textContent,/不會合併或完成/)
  t.by('approvalEnabled').checked=false;t.by('approvalEnabled').dispatchEvent(new t.win.Event('change'));await t.tick(0)
  assert.equal(t.btnOf(1),null);await new Promise(r=>setTimeout(r,400));await t.tick(0)
  assert.deepEqual(t.storage.get('prefs').approval,{enabled:false})
 }finally{t.close()}
 const off=await approvalSetup({enabled:false})
 try{assert.equal(off.btnOf(1),null,'the worker reports the setting off: no entry')}finally{off.close()}
})

test('DOM v0.10.1 PR detail: a failed write shows 存檔失敗 with the reason; a cut reply says where its full text is',async()=>{
 const t=await setup({introDismissed:true,virtualTimers:true})
 try{
  const row=t.state.rows[0],at=new Date().toISOString();row.sourceCommit=SHA;row.targetCommit=TGT
  t.setDispatch({[row.key]:{comm:2,requestId:'r1',botId:BOT,botName:'PR 審核',prKey:row.key,prUrl:row.web,mode:'direct',snapshot:{agent:'claude',rev:1},reviewKind:'initial',state:'accepted',task:'awaiting_result',chatMode:'review',chatId:'c1',sha:SHA,targetSha:TGT,at,updatedAt:at,seq:3,attempts:{launch:1,send:1,errors:0,reads:2},
   saveError:{at,since:at,code:'storage_full',message:'外掛儲存空間不足，結果尚未保存。',count:4},
   replies:[{id:'a',requestId:'r1',phase:'completed',body:'🟢 審核通過',trimmed:true,at},{id:'b',requestId:'r1',phase:'completed',body:'完整回覆',at}]}})
  await t.complete();await t.tick(0);await openFirst(t)
  const ai=sec(t,'ai').textContent
  assert.ok(ai.includes('存檔失敗'));assert.ok(ai.includes('外掛儲存空間不足'));assert.ok(ai.includes('已失敗 4 次'));assert.equal(ai.includes('等待結果'),false)
  const msgs=[...sec(t,'replies').querySelectorAll('.rmsg')] as any[]
  assert.ok(msgs[0].querySelector('.rtrimmed').textContent.includes('只保留結論'));assert.equal(msgs[1].querySelector('.rtrimmed'),null)
 }finally{t.close()}
})

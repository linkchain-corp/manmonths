import {activityTitle,activityStatus,createQueryClock,manualCopy,normalizePrefs,groupSortOf,mirrorLegacy,normalizeStatuses,idSet,repoSet,choiceSummary,sameSet,sortOptions,reconcile,relTime,fullTime,prState,botState,shouldPollBot,taskLabel,taskActions,chatInfo,routeText,NEW_CHAT_REASONS,isCliTask,statText,MAX_COLLAPSED,popupPosition,repoShades,dealRepoColors,displayRepoColors,normalizeRepoColors,mergeRepoColors,reviewSummary,reviewLagging,SEVERITIES,renderMarkdown,safeLink,orderByLayout,moveItem,dropIndex,dropOrder,setupComplete,resolveRoute,routeInfo,REVIEW_TYPES,skillGuideOf,SKILL_PURPOSE,AUTO_SYNC_PRESETS,intervalLabel,customInterval,updateCheckPrefsOf} from './ui-helpers.js'
const $=id=>document.getElementById(id), bridge=orca.plugin
// v0.6.0: the panel's own settings (prefs, colours, onboarding) live in the data center; the worker reads and writes them.
const store={get:async key=>{const r=await bridge.request('store.get',{key});return r&&r.value!==undefined?r.value:null},set:(key,value)=>bridge.request('store.set',{key,value})}
const INTRO_KEY='onboarding.v1.dismissed',SETUP_KEY='setup.v1'
const introState={connection:'loading',botsLoaded:false,linksSupported:true,relay:null}
let connectionConfigured=true,introDismissed=false,connectionPending=false,botReadFailed=false,orcaLow=false,orcaWarned=false
const ALL={id:'',name:'全部建立者',account:''}
const SCOPE_LABEL={all:'全部 PR',review:'待我審核',mine:'我建立的'},STATUS_LABEL={active:'作用中',completed:'已完成',abandoned:'已放棄',all:'全部狀態'}
const GROUP_LABEL={tree:'專案 → 存放庫',project:'僅依專案',none:'混合清單'}
const node=(tag,text,cls)=>{const el=document.createElement(tag);if(text!==undefined&&text!==null)el.textContent=text;if(cls)el.className=cls;return el}

// v0.9.1 every save covers its own section with a "saving" mask until the Worker answers (and the section is read again):
// nothing in it can be pressed twice, and it stays at least 350 ms so a fast save does not just flicker. Saves in the same
// section share one mask.
const SAVE_MASK_MIN=350
async function withSaveMask(anchor,run,text='儲存中…'){
  const host=anchor&&anchor.closest?anchor.closest('[data-savehost],details,form,dialog,section')||anchor.parentElement:null
  if(!host)return run()
  let mask=host.querySelector(':scope>.savemask')
  if(!mask){mask=node('div',undefined,'savemask');mask.setAttribute('role','status');mask.append(node('span',undefined,'savespin'),node('span',text,'savetext'));host.append(mask)}
  mask.querySelector('.savetext').textContent=text
  host.dataset.saving=String((Number(host.dataset.saving)||0)+1);host.classList.add('saving');host.setAttribute('aria-busy','true')
  const t0=Date.now()
  try{return await run()}
  finally{
    setTimeout(()=>{
      const n=(Number(host.dataset.saving)||1)-1
      if(n>0){host.dataset.saving=String(n);return}
      delete host.dataset.saving;host.classList.remove('saving');host.removeAttribute('aria-busy');mask.remove()
    },Math.max(0,SAVE_MASK_MIN-(Date.now()-t0)))
  }
}
const btn=(text,cls,title)=>{const b=node('button',text,'btn '+(cls||''));b.type='button';if(title)b.title=title;return b}
const reviewText=row=>row.web+' 請審核'
const shortSha=sha=>sha?sha.slice(0,8):'—'

// ---- State --------------------------------------------------------------
const RANGE_LABEL={all:'全部 TFS',orca:'已關聯 Orca 專案',workspace:'目前 Workspace'}
let linkRows=[],linksSequence=0,linkRevision=0,linkStamp='',integrationWarning='',currentRangeWarning=''
let prefs=normalizePrefs(null),prefsTimer=0
/** v0.10.0 PR 快捷核准: per PR the worker's list answer, the open confirmation / result block, and the setting. */
const approvalInfo=new Map(),approvalNotes=new Map()
let approvalOn=true
let activeWorkspace=null
let scope='all',selectedCreators=[],people=[],peopleState='none',pickerSerial=0
/** Names of chosen creators (shown while the creator list is not loaded), by identity id. */
const creatorLabels=new Map()
let summary=null,lastPage=null,page=0,collapsed=new Set(),selectedKey='',selectedRow=null,projects=[],repos=[],reposLoaded=false,projectsReady=false,repoSeq=0,pageSeq=0,detailSeq=0
let det=null,forceNext=false,conflictRetry=0,projectsLoaded=false
/** v0.8.3: the list shows only NEW PRs (a local filter of this panel, not saved). */
let onlyNew=false
const activityTried=new Set(),manualCopies=new Map(),pickers=new Map()
const clock=createQueryClock(run)

// ---- v0.5.3 project aliases and custom group order --------------------------------------------------------------
// Kept by the worker per TFS collection (layout.v1) and shared by every panel: the list drag, the management page and
// the group order the worker applies before paging all read and write the same copy. Aliases are display text only:
// TFS calls, the Bot, review history and project links keep using project ids and TFS names.
let layout={aliases:{},projects:[],repos:{},custom:false,loaded:false},layoutStamp='',layoutRevision=0
const aliasOf=id=>layout.aliases[id]||''
/** Display name of a project: its alias, else the TFS name. */
const pname=(id,name)=>aliasOf(id)||name
/** Hover text of a project name: the alias with the TFS name it stands for. */
const ptitle=(id,name)=>aliasOf(id)?aliasOf(id)+'（原始名稱：'+name+'）':name
function applyLayout(dto){
  if(!dto||typeof dto!=='object')return
  const next={aliases:dto.aliases||{},projects:dto.projects||[],repos:dto.repos||{},custom:!!dto.custom,loaded:dto.loaded!==false}
  const stamp=JSON.stringify([next.aliases,next.projects,next.repos])
  if(stamp===layoutStamp){layout.loaded=next.loaded;return}
  const aliasesChanged=JSON.stringify(next.aliases)!==JSON.stringify(layout.aliases)
  layout=next;layoutStamp=stamp;layoutRevision++
  fillContext();fillRepos()
  if(det)renderDetail()
  renderLayoutManager()
  if(drag)return
  // A search may match by alias: an alias change runs the search again; an order change only redraws the page.
  if(aliasesChanged&&$('search').value.trim())schedule(true,prefs.cacheMode==='low')
  else if(lastPage)loadPage()
}
async function loadLayout(){try{applyLayout(await bridge.request('layout.get'))}catch{}}

// ---- Icons: CSS masks (style.css .i-*), no external assets and no extra DOM inside rows ---------------
/** A standalone icon element; `label` makes it an image with a name, otherwise it is decoration. */
function icon(name,cls,label){
  const el=document.createElement('span');el.className='ic i-'+name+(cls?' '+cls:'')
  if(label){el.setAttribute('role','img');el.setAttribute('aria-label',label)}else el.setAttribute('aria-hidden','true')
  return el
}
/** Draws the icon on an existing element (::before), so a button or badge needs no child for it. */
const withIcon=(el,name)=>{el.classList.add('ix');for(const c of [...el.classList])if(c.startsWith('i-'))el.classList.remove(c);el.classList.add('i-'+name);return el}
/** v0.8.2 待我審核: a state, not an action: an eye icon and its own text colour, no fill or frame. */
const waitingMeBadge=()=>{const me=withIcon(node('span','待我審核','badge me'),'eye');me.title='審核角色：待我審核（直接或群組指派）';return me}
const iconBtn=(name,label,cls)=>{const b=btn('', 'icon '+(cls||''),label);b.setAttribute('aria-label',label);return withIcon(b,name)}

function chevron(){const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path');svg.setAttribute('class','chevron');svg.setAttribute('viewBox','0 0 16 16');svg.setAttribute('aria-hidden','true');path.setAttribute('d','M4 6l4 4 4-4');path.setAttribute('fill','none');path.setAttribute('stroke','currentColor');path.setAttribute('stroke-width','1.5');path.setAttribute('stroke-linecap','round');path.setAttribute('stroke-linejoin','round');svg.append(path);return svg}

// ---- Preferences (Orca storage) ------------------------------------------
// v0.4.6 repository colours (classification only): { projectId: { repoId: colour index } } in this plugin's Orca
// storage. Eight colours dealt round robin per project in the order repositories first appear in the list (by name
// within the project), then kept through collapse, search, sort, refresh, rename, restart or theme switch. On a page,
// a repository whose stored colour equals the header right before it shows another one (displayRepoColors).
// repoColors.v1 (24 colours) and repoColors.v2 (dealt over the complete TFS list, which let neighbours share a colour)
// are dropped once and dealt again.
const REPO_COLORS_KEY='repoColors.v3',LEGACY_REPO_COLORS=['repoColors.v1','repoColors.v2']
let repoColors={},repoColorRevision=0,repoColorsTimer=0,repoShown=new Map()
function saveRepoColors(){clearTimeout(repoColorsTimer);repoColorsTimer=setTimeout(async()=>{repoColorsTimer=0;try{const r=mergeRepoColors(await store.get(REPO_COLORS_KEY),repoColors);repoColors=r.map;await store.set(REPO_COLORS_KEY,repoColors);if(r.changed){repoColorRevision++;if(lastPage)renderPage(lastPage)}}catch{}},300)}
async function loadRepoColors(){
  try{repoColors=normalizeRepoColors(await store.get(REPO_COLORS_KEY))}catch{repoColors={}}
  for(const key of LEGACY_REPO_COLORS){try{if(await orca.storage.get(key)!=null)await orca.storage.set(key,null)}catch{}}
}
const storedColour=(projectId,repoId)=>repoColors[projectId]?.[repoId]??0
/** Before a page is drawn: deal colours to repositories seen for the first time, then decide what each header shows. */
function prepareRepoColors(pg){
  const headers=pg.items.filter(it=>it.type==='group').map(it=>({level:it.group.level,projectId:it.group.projectId,repoId:it.group.repoId}))
  if(dealRepoColors(repoColors,headers.filter(h=>h.level==='repo'&&h.projectId&&h.repoId).map(h=>({projectId:h.projectId,id:h.repoId}))))saveRepoColors()
  repoShown=displayRepoColors(headers,storedColour)
}
const shownColour=(projectId,repoId)=>repoShown.get(projectId+'/'+repoId)??-1
/** Colour a repository header or PR group: the palette shades become CSS variables the stylesheet maps per theme. */
function paintRepo(el,projectId,repoId){
  const index=shownColour(projectId,repoId);if(index<0)return
  const c=repoShades(index);el.classList.add('rc');el.dataset.color=String(index)
  for(const [k,v] of [['bg-d',c.bgD],['fg-d',c.fgD],['hover-d',c.hoverD],['body-d',c.bodyD],['bg-l',c.bgL],['fg-l',c.fgL],['hover-l',c.hoverL],['body-l',c.bodyL]])el.style.setProperty('--rc-'+k,v)
}
function savePrefs(){mirrorLegacy(prefs);clearTimeout(prefsTimer);prefsTimer=setTimeout(()=>{store.set('prefs',prefs).catch(()=>{})},300)}
function saveCollapsed(){prefs.collapsed=[...collapsed].slice(-MAX_COLLAPSED);collapsed=new Set(prefs.collapsed);savePrefs()}
function applyPrefsToControls(){
  $('queryRange').value=prefs.range
  $('sort').value=prefs.sort;$('groupSort').value=prefs.groupSort;$('pageSize').value=String(prefs.pageSize);$('cacheMode').value=prefs.cacheMode
  collapsed=new Set(prefs.collapsed)
  for(const b of $('viewMode').querySelectorAll('button'))b.setAttribute('aria-pressed',String(b.dataset.view===prefs.viewMode))
  paintGroupMenu();paintGroupSort();paintAutoSync();paintVersionPrefs();paintApprovalPrefs()
  // Chosen projects and repositories not loaded yet show as "loading" items, so the restored choice is kept.
  fillStatus();fillContext();fillRepos();updateFavorite();updateFilterState()
}

// ---- Optional Orca project integration -----------------------------------
function updateLinks(rows){const stamp=JSON.stringify(rows);if(stamp!==linkStamp){linkRows=rows;linkStamp=stamp;linkRevision++}}
function workspaceSelect(workspaces,tfsProjectId,repoId){
  const sel=node('select');sel.className='workspace-open';sel.title='開啟對應 Workspace（不建立或切換 Git 分支）';sel.setAttribute('aria-label','開啟對應 Workspace');sel.append(new Option('開啟 Workspace…',''))
  sel.options[0].disabled=true
  for(const w of workspaces)sel.append(new Option(w.name,w.id))
  sel.onclick=e=>e.stopPropagation()
  sel.onchange=async e=>{e.stopPropagation();if(!sel.value)return;sel.disabled=true;try{await bridge.request('links.open',{workspaceId:sel.value,tfsProjectId,repoId})}catch(error){const status=managementPage?$('linksStatus'):$('rangeWarning');status.hidden=false;status.textContent='開啟 Workspace 失敗：'+error.message}finally{sel.value='';sel.disabled=false}}
  const wrap=node('span',undefined,'workspace-action'),toggle=iconBtn('open','開啟對應 Workspace','small'),popup=node('span',undefined,'workspace-popup')
  popup.hidden=true;popup.id='workspace-popup-'+(++pickerSerial);toggle.setAttribute('aria-expanded','false');toggle.setAttribute('aria-haspopup','dialog');toggle.setAttribute('aria-controls',popup.id)
  popup.setAttribute('role','dialog');popup.setAttribute('aria-label','選擇要開啟的 Workspace');popup.append(sel);wrap.append(toggle,popup)
  const picker=searchableSelect(sel,{clearable:false})
  const position=()=>{
    if(popup.hidden)return
    const list=picker.wrap.querySelector('.picker-options');popup.style.maxHeight='';list.style.maxHeight=''
    const box=popup.getBoundingClientRect(),place=popupPosition(toggle.getBoundingClientRect(),{width:box.width||280,height:box.height||160},{width:window.innerWidth,height:window.innerHeight})
    Object.assign(popup.style,{left:place.left+'px',top:place.top+'px',width:place.width+'px',maxHeight:place.maxHeight+'px'})
    list.style.maxHeight=Math.max(0,Math.min(240,place.maxHeight-52))+'px'
  }
  let portaled=false,closing=false
  const owns=target=>target instanceof Node&&(wrap.contains(target)||popup.contains(target))
  const outside=e=>{if(!owns(e.target))close()}
  const scrolled=e=>{if(!(e.target instanceof Node)||!popup.contains(e.target))close()}
  const close=()=>{
    if(closing)return
    closing=true;picker.close()
    popup.hidden=true
    if(portaled){wrap.append(popup);portaled=false}
    toggle.setAttribute('aria-expanded','false')
    document.removeEventListener('pointerdown',outside,true);document.removeEventListener('scroll',scrolled,true);window.removeEventListener('resize',position)
    if(activeWorkspace?.owner===wrap)activeWorkspace=null
    closing=false
  }
  const open=()=>{
    if(sel.disabled||!wrap.isConnected)return
    activeWorkspace?.close();activeWorkspace={owner:wrap,close}
    popup.style.width=Math.max(0,Math.min(280,window.innerWidth-16))+'px';popup.style.maxHeight='';popup.hidden=false
    const list=picker.wrap.querySelector('.picker-options');list.style.maxHeight=''
    // Outside sticky headers and list overflow: one opaque, viewport-positioned overlay.
    $('app').append(popup);portaled=true
    toggle.setAttribute('aria-expanded','true');picker.wrap.querySelector('input').focus();picker.open()
    position()
    document.addEventListener('pointerdown',outside,true);document.addEventListener('scroll',scrolled,true);window.addEventListener('resize',position)
  }
  toggle.onclick=e=>{e.stopPropagation();if(popup.hidden)open();else close()}
  const escape=e=>{if(e.key==='Escape'&&!e.isComposing){e.preventDefault();e.stopPropagation();close();toggle.focus()}}
  popup.addEventListener('keydown',escape,true);wrap.onkeydown=e=>{escape(e);e.stopPropagation()}
  sel.onkeydown=e=>{escape(e);e.stopPropagation()}
  const blur=e=>{if(!owns(e.relatedTarget))close()}
  wrap.addEventListener('focusout',blur);popup.addEventListener('focusout',blur)
  sel.addEventListener('change',()=>{close();toggle.focus()})
  return wrap
}
function rangeChanged(){
  activeWorkspace?.close()
  currentRangeWarning=''
  $('queryRange').value=prefs.range;savePrefs();$('queryRange').classList.toggle('set',prefs.range!=='all')
  bridge.request('view.release').catch(()=>{})
  projects=[];repos=[];reposLoaded=false;projectsLoaded=false;projectsReady=false;++repoSeq;people=[];peopleState='none';fillPeople()
  // A query range and chosen projects never combine across ranges: a new range starts without projects or repositories.
  prefs.projects=[];prefs.repos=[];savePrefs();summary=null;lastPage=null
  $('detail').hidden=true;selectedKey='';selectedRow=null;det=null;$('layout').classList.remove('hasDetail');$('rows').replaceChildren()
  fillProjects();schedule(true)
}
$('queryRange').onchange=()=>{prefs.range=$('queryRange').value;rangeChanged()}
$('browseAll').onclick=()=>{closeManagement();prefs.range='all';rangeChanged()}
$('linksToggle').onclick=()=>openDrawer('linksPanel')
$('redetect').onclick=()=>loadLinks(true)
async function loadLinks(force=false){
  activeWorkspace?.close()
  const seq=++linksSequence;$('linksStatus').textContent='正在讀取專案關聯…'
  try{
    const data=await bridge.request('links.list',{force});if(seq!==linksSequence)return
    updateLinks(data.rows||[]);if(lastPage)renderPage(lastPage);$('linksRows').replaceChildren()
    $('linksStatus').textContent=data.warning||(!linkRows.length?'Orca 尚未加入專案；仍可瀏覽全部 TFS。':linkRows.filter(r=>r.state==='linked').length+' / '+linkRows.length+' 個專案已關聯')
    if(!data.supported)return
    const [ps,rs]=await Promise.all([bridge.request('meta.projects',{}),bridge.request('meta.repos',{})]);if(seq!==linksSequence)return
    for(const row of linkRows){
      // v0.8.6: name plus separate state / source tags (text, not colour alone) on one compact line.
      const box=node('div',undefined,'linkrow'),header=node('div',undefined,'linkhead'),name=node('strong',row.name,'linkname')
      name.title=row.hostId||'未提供主機';header.append(name,node('span',row.state==='linked'?'已關聯':row.state==='invalid'?'關聯失效':'未關聯','linkstate'))
      if(row.state!=='unlinked'&&row.link)header.append(node('span',row.link.source==='manual'?'手動關聯':'自動關聯','linksource '+(row.link.source==='manual'?'manual':'auto')))
      box.append(header);box.classList.add('state-'+row.state)
      if(row.reason)box.append(node('p',row.reason,'hint'))
      const controls=node('div',undefined,'row'),project=node('select'),repo=node('select')
      project.setAttribute('aria-label',row.name+' 的 TFS 專案');repo.setAttribute('aria-label',row.name+' 的 TFS 存放庫')
      project.append(new Option('選擇 TFS Project',''));for(const p of ps.projects||[])project.append(new Option(projectLabel(p),p.id))
      const fill=()=>{repo.replaceChildren(new Option('選擇 Repository',''));for(const r of rs.repos||[]){if(r.projectId!==project.value)continue;const label=r.name+(row.candidates?.includes(r.id)?'（Remote 候選）':row.suggested?.includes(r.id)?'（同名建議）':'');repo.append(new Option(label,r.id))}}
      project.value=row.link?.tfsProjectId||'';fill();repo.value=row.link?.repoId||'';project.onchange=fill
      const save=btn('儲存關聯','small'),remove=btn('解除','small');remove.disabled=row.state==='unlinked'
      const change=async(unlink)=>{save.disabled=true;remove.disabled=true;try{await withSaveMask(save,async()=>{await bridge.request('links.set',{projectId:row.id,hostId:row.hostId,tfsProjectId:project.value,repoId:unlink?'':repo.value});await loadLinks()})}catch(e){$('linksStatus').textContent='關聯更新失敗：'+e.message}finally{save.disabled=false;remove.disabled=false}}
      save.onclick=()=>{if(!repo.value){$('linksStatus').textContent='請先選擇專案及存放庫。';return}change(false)};remove.onclick=()=>change(true)
      const p=ps.projects?.find(p=>p.id===row.link?.tfsProjectId),r=rs.repos?.find(r=>r.id===row.link?.repoId)
      box.append(node('p',row.link?(p?.name||row.link.tfsProjectId)+' / '+(r?.name||row.link.repoId):'尚未關聯 TFS 存放庫','linksummary ix i-repo'+(row.link?'':' none')))
      const actions=node('div',undefined,'linkactions'),edit=btn(row.state==='unlinked'?'建立關聯':'修改','small'),cancel=btn('取消','small')
      controls.hidden=true;controls.append(project,repo,save,cancel);searchableSelect(project,{clearable:false});searchableSelect(repo,{clearable:false})
      edit.onclick=()=>{controls.hidden=false;edit.hidden=true;project.focus()}
      cancel.onclick=()=>{project.value=row.link?.tfsProjectId||'';fill();repo.value=row.link?.repoId||'';controls.hidden=true;edit.hidden=false;edit.focus()}
      actions.append(edit)
      if(row.state!=='unlinked'||row.workspaces.length){const more=node('details',undefined,'linkmore'),label=node('summary','更多');more.append(label);if(row.state!=='unlinked')more.append(remove);if(row.state==='linked'&&row.workspaces.length)more.append(workspaceSelect(row.workspaces,row.link.tfsProjectId,row.link.repoId));actions.append(more)}
      box.append(actions,controls);$('linksRows').append(box)
    }
    $('linksSearch').oninput();if(force&&prefs.range!=='all')rangeChanged()
  }catch(e){if(seq===linksSequence)$('linksStatus').textContent='關聯偵測失敗（不代表沒有 PR）：'+e.message}
}
bridge.on('links.changed',data=>{if(data?.rows)updateLinks(data.rows);if(prefs.range!=='all')rangeChanged();else if(lastPage)renderPage(lastPage)})
bridge.on('links.workspaceChanged',()=>{if(prefs.range==='workspace')rangeChanged()})

// ---- v0.7.1 First-run setup (three steps) and local help ---------------------------------------------------
// The wizard only drives existing worker calls: connection.test/save, dataCenter.inspect/apply, bot.list/select. It is
// shown when no TFS connection is saved; an upgrade with a saved connection records the setup as done and never shows it.
function renderIntro(){
  const missing=!connectionConfigured,open=!$('onboarding').hidden
  for(const el of $('app').children)if(el.id!=='onboarding'&&el.tagName!=='SCRIPT')el.inert=open&&missing
  $('dismissIntro').disabled=missing
  if(open&&wzStep===3)fillWizardBots()
}
function openDrawer(id){showManagement(id)}
function guideTo(action){
  // Data storage first: when the data center cannot be read the connection is unknown too.
  if(action==='storage'){$('onboarding').hidden=true;renderIntro();openDrawer('settingsPanel');$('storageSection').open=true;loadDataCenter();$('dcPath').focus();return}
  if(!connectionConfigured){openWizard(1);return}
  if(!$('onboarding').hidden){$('onboarding').hidden=true;renderIntro()}
  if(action==='search'){closeManagement();$('search').focus();return}
  if(action==='links'){openDrawer('linksPanel');return}
  if(action==='soul'){openDrawer('soulPanel');return}
  if(action==='bot'){openDrawer('botPanel');$('botCard').open=true;$('bot').focus();return}
  if(action==='releases'){openDrawer('whatsNewPanel');return}
  if(action==='autosync'){openDrawer('settingsPanel');$('autoSyncSection').open=true;$('autoSyncSection').querySelector('summary').focus();return}
  openDrawer('settingsPanel');$(action==='performance'?'performanceSection':'connectionSection').open=true;$(action==='performance'?'cacheMode':'connUrl').focus()
}
for(const button of document.querySelectorAll('[data-guide]'))button.onclick=()=>guideTo(button.dataset.guide)
$('searchHelp').onclick=()=>{openDrawer('helpPanel');$('helpPanel').querySelector('summary:not([hidden])').focus()}
for(const button of document.querySelectorAll('[data-search-example]'))button.onclick=()=>{$('search').value=button.dataset.searchExample;guideTo('search');schedule(true)}
const CACHE_EXPLANATIONS={low:'低資源：同時開很多工具或記憶體吃緊時選用。少留快取，查詢可能較慢，仍會搜尋完整符合範圍。',balanced:'平衡（建議）：適合大多數人。保留少量快取，兼顧記憶體與搜尋速度。',performance:'效能：經常跨大量 PR 搜尋時選用。保留較多快取，切換條件更順暢，也會使用較多記憶體。'}
const CACHE_LABEL={low:'低資源',balanced:'平衡',performance:'效能'}
function explainCacheMode(){$('cacheModeHint').textContent=CACHE_EXPLANATIONS[$('cacheMode').value];setCardState('cacheState','none',CACHE_LABEL[$('cacheMode').value]||'—')}
function showConnectionNeeded(){
  $('connectionNotice').hidden=false;$('listPane').classList.remove('loading');$('rows').setAttribute('aria-busy','false')
  $('rows').replaceChildren(node('div','尚未設定 TFS 連線；請先完成首次設定的 TFS 連線。Bot 與專案關聯皆為選用。','empty'))
  $('count').textContent='尚未連線';setSync('idle','尚未設定 TFS');$('error').hidden=true
}
/** A status pill on a settings card: ok, warn, bad, busy or none (neutral). */
function setCardState(id,state,text){const el=$(id);if(!el)return;el.dataset.state=state;el.textContent=text}
function paintConnState(){
  const s=introState.connection
  if(!connectionConfigured)setCardState('connState','warn','未設定')
  else setCardState('connState',s==='ok'?'ok':s==='partial'?'warn':s==='error'?'bad':'busy',s==='ok'?'已連線':s==='partial'?'部分可用':s==='error'?'查詢失敗':'查詢中')
}

// One TFS 網址 field: the collection URL, the same in the wizard and in 一般設定.
const CONN_FORMS={intro:{url:'introUrl',status:'introConnectionStatus',test:'introTest'},conn:{url:'connUrl',status:'connectionStatus',test:'connTest'}}
const connValue=k=>$(CONN_FORMS[k].url).value.trim().replace(/\/+$/,'')
function fillConnection(k,base){const el=$(CONN_FORMS[k].url);if(document.activeElement===el)return;el.value=base||''}
function setConnStatus(k,state,text){const el=$(CONN_FORMS[k].status);el.dataset.state=state;el.textContent=text}
for(const k of Object.keys(CONN_FORMS))$(CONN_FORMS[k].url).addEventListener('input',()=>setConnStatus(k,'',''))
/** 測試連線: what TFS actually answered for the URL in the fields (not saved by testing). */
async function testConnection(k){
  const base=connValue(k),b=$(CONN_FORMS[k].test)
  if(!base){setConnStatus(k,'bad','請先填入 TFS 網址（包含 Collection）。');$(CONN_FORMS[k].url).focus();return}
  b.disabled=true;setConnStatus(k,'busy','正在連線 '+base+' …（使用 Windows 帳號驗證，最多約 45 秒）')
  try{
    const r=await bridge.request('connection.test',{base},{timeoutMs:60000})
    const unsaved=r.base&&r.base!==savedBase?'（尚未儲存）':''
    if(!r.ok)setConnStatus(k,'bad','連線失敗：'+(r.message||'未知原因'))
    else if(r.projects===0)setConnStatus(k,'warn','已連線'+(r.user?'，TFS 以「'+r.user+'」身分登入':'')+'，但這個帳號沒有可讀取的專案。'+unsaved)
    else setConnStatus(k,'ok','連線成功'+(r.user?'：TFS 以「'+r.user+'」身分登入':'')+'，可讀取專案清單。'+unsaved)
  }catch(e){setConnStatus(k,'bad','無法測試：'+(e.message||'未知錯誤'))}
  finally{b.disabled=false}
}
$('introTest').onclick=()=>testConnection('intro')
$('connTest').onclick=()=>testConnection('conn')
/** Saves the URL in the fields (the worker validates it); true when a connection is saved afterwards. */
async function saveConnectionFrom(k){
  const base=connValue(k)
  if(!base){setConnStatus(k,'bad','請填入 TFS 網址（包含 Collection）。');$(CONN_FORMS[k].url).focus();return false}
  if(connectionConfigured&&base===savedBase)return true
  setConnStatus(k,'busy','正在儲存…')
  try{
    const r=await withSaveMask($(CONN_FORMS[k].url),()=>bridge.request('connection.save',{base}))
    if(r.configured!==true)throw new Error('請填入有效的 TFS Collection 網址。')
    connectionConfigured=true;savedBase=r.base||base;connectionPending=true
    fillConnection('intro',savedBase);fillConnection('conn',savedBase);$('connectionNotice').hidden=true
    setConnStatus(k,'ok','已儲存，正在確認 TFS 存取權限。');paintConnState();renderIntro();schedule(true,true)
    return true
  }catch(e){setConnStatus(k,'bad','未儲存：'+(e.message||'請稍後重試。'));$(CONN_FORMS[k].url).focus();return false}
}
$('introConnectionForm').onsubmit=e=>{e.preventDefault();$('wzNext').click()}
$('connectionForm').onsubmit=async e=>{e.preventDefault();const b=$('saveConnection');b.disabled=true;try{await saveConnectionFrom('conn')}finally{b.disabled=false}}

// Wizard steps ------------------------------------------------------------------------------------------------
let wzStep=1,wzBusy=false,wzChecked=null,savedBase=''
function openWizard(step=1){
  if(updateFlow==='shown')closeUpdate(true)
  if(managementPage)closeManagement()
  fillConnection('intro',savedBase)
  $('onboarding').hidden=false;showStep(connectionConfigured?step:1);renderIntro();$('introTitle').focus()
}
function showStep(n){
  wzStep=n
  for(const li of $('wzSteps').children){const k=Number(li.dataset.step);li.dataset.state=k<n?'done':k===n?'current':'todo';if(k===n)li.setAttribute('aria-current','step');else li.removeAttribute('aria-current')}
  for(const k of [1,2,3])$('wzPage'+k).hidden=k!==n
  $('wzBack').hidden=n===1;$('wzLater').hidden=n!==3
  if(n===2)prepareStorageStep()
  if(n===3){fillWizardBots();if(!introState.botsLoaded)loadBots()}
  paintWizard()
}
function paintWizard(){
  let label=wzStep===3?'完成設定':'下一步'
  if(wzStep===2){const plan=wizardPlan();if(plan&&plan.kind==='apply')label=plan.label}
  $('wzNext').textContent=label
  const skillRunning=wzStep===3&&guideBusy($('wzBot').value)
  for(const id of ['wzNext','wzBack','wzLater','wzCheck','wzBrowse','introTest'])$(id).disabled=wzBusy||skillRunning
  $('wzBot').disabled=!bots.some(b=>!b.paused)||skillRunning
  $('dismissIntro').disabled=wzBusy||skillRunning||!connectionConfigured
}
$('wzBack').onclick=()=>{if(wzBusy||wzStep===1)return;showStep(wzStep-1);$('wzNext').focus()}
$('wzNext').onclick=async()=>{
  if(wzBusy)return
  wzBusy=true;paintWizard()
  let next=false
  try{
    if(wzStep===1)next=await saveConnectionFrom('intro')
    else if(wzStep===2)next=await wizardStorageNext()
    else{await finishWizard(true);return}
  }finally{wzBusy=false;paintWizard()}
  if(next){showStep(wzStep+1);$('wzNext').focus()}
}
$('wzLater').onclick=()=>{if(!wzBusy)finishWizard(false)}
$('dismissIntro').onclick=()=>{if(!connectionConfigured||wzBusy)return;completeSetup('closed');$('helpBtn').focus()}
$('replayIntro').onclick=()=>openWizard(1)

// Step 2: data storage. Every check and switch is the data center's own (inspect, apply); nothing is overwritten.
const storeChoice=()=>document.querySelector('input[name=wzStore]:checked')?.value||''
function prepareStorageStep(){
  const paint=()=>{
    $('wzDefaultPath').textContent=dc?.defaultRoot||'—';$('wzDefaultPath').title=dc?.defaultRoot||''
    $('wzCurrent').textContent=dc?(dc.root||'（未知）')+(dc.state==='unavailable'?'（無法使用：'+(dc.error?.message||'未知原因')+'）':dc.isDefault?'（預設位置）':''):'讀取中…'
    if(!storeChoice()&&dc){const r=document.querySelector('input[name=wzStore][value='+(dc.isDefault||dc.state!=='ready'?'default':'custom')+']');r.checked=true;if(!dc.isDefault&&dc.root)$('wzPath').value=dc.root;storeChanged(false)}
  }
  paint();loadDataCenter().then(paint)
}
function storeChanged(clear=true){
  const c=storeChoice();$('wzPathBox').hidden=c!=='custom'&&c!=='existing'
  if(clear){wzChecked=null;$('wzCheckResult').hidden=true;$('wzStorageStatus').textContent=''}
  if($('wzPathBox').hidden)closeFolderBrowser('wz')
  $('wzPath').placeholder=c==='existing'?'例如 D:\\Orca\\TFS-PR-Browser（含 manifest.json 的資料夾）':'例如 D:\\Orca\\TFS-PR-Browser'
  paintWizard()
}
for(const r of document.querySelectorAll('input[name=wzStore]'))r.onchange=()=>storeChanged()
$('wzPath').oninput=()=>{wzChecked=null;$('wzCheckResult').hidden=true;paintWizard()}
$('wzPath').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();$('wzCheck').click()}}
$('wzCheck').onclick=()=>checkStorage()
$('wzBrowse').onclick=()=>toggleFolderBrowser('wz')
const wzTarget=()=>storeChoice()==='default'?(dc?.defaultRoot||''):$('wzPath').value.trim()
/** What 下一步 does with the checked location: keep it, switch (use / migrate), or nothing until the person changes it. */
function wizardPlan(c=wzChecked){
  if(!c||c.choice!==storeChoice()||c.input!==wzTarget())return null
  if(c.state==='current')return {kind:'keep'}
  if(c.blocker&&c.modes.length)return {kind:'none',message:'目前不能切換：'+c.blocker}
  if(c.choice==='existing'){
    if(c.modes.includes('use'))return {kind:'apply',mode:'use',label:'使用此資料中心並繼續'}
    return {kind:'none',message:c.modes.length?'這個資料夾不是既有的資料中心（找不到 manifest.json）。要在這裡建立新的資料中心，請改選「自訂資料儲存位置」。':(c.message||c.error||'無法使用這個資料夾。')}
  }
  if(c.modes.includes('migrate'))return {kind:'apply',mode:'migrate',label:'複製設定並切換'}
  if(c.modes.includes('use'))return {kind:'none',message:'這個位置已經有資料中心。要恢復其中的設定與審核歷程，請改選「使用既有資料中心」；外掛不會覆蓋或合併既有資料。'}
  return {kind:'none',message:c.message||c.error||'無法使用這個資料夾。'}
}
async function checkStorage(){
  const choice=storeChoice(),input=wzTarget(),box=$('wzCheckResult')
  wzChecked=null;box.hidden=false;box.replaceChildren(node('p',input?'正在檢查 '+input+' …':'請輸入資料夾的完整路徑，或按「瀏覽…」選擇。'));box.dataset.state=input?'busy':'bad'
  if(!input){paintWizard();return null}
  try{
    const r=await bridge.request('dataCenter.inspect',{path:input},{timeoutMs:60000})
    if(wzTarget()!==input||storeChoice()!==choice)return null
    wzChecked={...r,input,choice};renderStorageCheck()
  }catch(e){box.dataset.state='bad';box.replaceChildren(node('p','無法檢查：'+(e.message||'未知錯誤')))}
  paintWizard()
  return wzChecked
}
function renderStorageCheck(){
  const c=wzChecked,box=$('wzCheckResult'),plan=wizardPlan()
  box.replaceChildren();box.hidden=false
  box.dataset.state=!plan?'':plan.kind==='none'?'bad':c.cloud?'warn':'ok'
  const facts=node('dl','', 'diag wzfacts'),add=(k,v)=>{if(v)facts.append(node('dt',k),node('dd',v))}
  add('完整路徑',c.path||c.input)
  if(plan?.kind==='keep')add('狀態','這就是目前使用的資料中心，不需要變更。')
  else add('狀態',c.message||c.error)
  if(c.preview){
    const p=c.preview
    add('建立時間',fullTime(p.createdAt));add('資料格式版本',c.schemaVersion+(c.storageId?'（識別碼 '+c.storageId.slice(0,8)+'…）':''))
    add('外掛設定',p.settings.length?p.settings.length+' 個檔案（'+p.settings.join('、')+'）':'沒有設定檔')
    add('TFS 連線',p.connection||'未設定')
    add('PR 審核歷程',(p.historyRecords==null?'筆數無法讀取':p.historyRecords.toLocaleString()+' 筆')+'（'+(p.engine==='sqlite'?'SQLite':'JSON，使用後會自動轉換為 SQLite')+'，'+p.reviewHistory+'）')
  }
  if(c.writable===false)add('寫入權限','不可（'+c.writeError+'）')
  if(c.freeBytes!=null)add('可用空間',sizeText(c.freeBytes))
  if(c.reparse)add('連結','此路徑經過 Junction 或符號連結，實際位置已一併檢查。')
  if(c.cloud)add('注意','位在 '+c.cloud+' 同步資料夾內，同步程式可能在寫入時鎖定資料庫，建議改用不同步的本機資料夾。')
  box.append(facts)
  if(plan?.kind==='none')box.append(node('p',plan.message,'wzwarn'))
  if(plan?.kind==='apply')box.append(node('p',plan.mode==='use'?'按「使用此資料中心並繼續」後，外掛改用這個資料中心的設定與審核歷程；目前位置的資料保留不刪除，也不會合併。':'按「複製設定並切換」後，目前的設定與審核歷程會複製到這裡並逐一驗證，成功才切換；原位置的資料保留不刪除。','hint'))
}
/** 下一步 on step 2: keep the location, or switch to the checked one with the data center's own switch. */
async function wizardStorageNext(){
  const choice=storeChoice()
  if(!choice){$('wzStorageStatus').textContent='請選擇資料儲存位置。';return false}
  if(choice==='default'&&dc?.state==='ready'&&dc.isDefault)return true
  let plan=wizardPlan()
  if(!plan){await checkStorage();plan=wizardPlan();if(plan?.kind!=='keep'){if(plan?.kind==='apply')$('wzNext').focus();return false}}
  if(plan.kind==='keep')return true
  if(plan.kind!=='apply')return false
  $('wzStorageStatus').textContent=plan.mode==='use'?'正在切換到既有資料中心…':'正在複製並驗證，完成後才會切換…'
  try{
    await flushPortable()
    const r=await bridge.request('dataCenter.apply',{path:wzChecked.path,mode:plan.mode},{timeoutMs:3600000})
    if(!r.ok){$('wzStorageStatus').textContent='未切換：'+r.message;return false}
    dc=r.status;wzChecked=null;$('wzCheckResult').hidden=true
    let note='已切換到 '+r.status.root+'。'+(r.copied?'已複製並驗證 '+r.copied.files+' 個檔案（審核歷程 '+r.copied.records+' 筆）；原位置的資料保留未刪除。':'')
    // The data center in use now decides the connection; the one saved in step 1 fills a data center that has none.
    const c=await bridge.request('connection.get').catch(()=>null)
    if(c&&!c.configured&&savedBase){const again=await bridge.request('connection.save',{base:savedBase}).catch(()=>null);if(again?.configured)note+='已把步驟一的 TFS 連線存入這個資料中心。'}
    else if(c&&c.configured&&c.base!==savedBase){savedBase=c.base;fillConnection('intro',c.base);fillConnection('conn',c.base);note+='已恢復這個資料中心的 TFS 連線：'+c.base+'。'}
    $('wzStorageStatus').textContent=note
    return true
  }catch(e){$('wzStorageStatus').textContent='未切換：'+(e.message||'未知錯誤')+'（若作業仍在背景進行，完成後狀態會自動更新）';return false}
}

// Step 3: an existing Orca Bot (optional). Only bot.select is written; nothing is created or installed.
function fillWizardBots(){
  const sel=$('wzBot'),usable=bots.filter(b=>!b.paused),keep=sel.value||botId
  const opts=[new Option(usable.length?'（稍後設定，不選 Bot）':botReadFailed?'無法讀取 Bot':!introState.botsLoaded?'讀取 Bot 中…':'沒有可用的 Bot',''),...bots.map(b=>{const o=new Option(b.name+(b.paused?'（已暫停）':''),b.id);o.disabled=!!b.paused;return o})]
  sel.replaceChildren(...opts);sel.value=usable.some(b=>b.id===keep)?keep:''
  sel.disabled=!usable.length
  $('wzBotStatus').dataset.state=botReadFailed?'bad':usable.length?(sel.value?'ok':''):'warn'
  $('wzBotStatus').textContent=botReadFailed?'暫時無法讀取 Orca 的 Bot 清單；可按「重新讀取 Bot」，或先按「稍後設定」。':!introState.botsLoaded?'正在讀取 Orca 的 Bot…':!usable.length?'Orca 目前沒有可用的 Bot。可以先完成設定，之後再到「設定 → 審核 Bot」選擇。':sel.value?'完成後，送 Bot 審核會交給「'+(bots.find(b=>b.id===sel.value)?.name||'')+'」。':'共 '+usable.length+' 個可用的 Bot；選擇一個，或先不選。'
  // v0.8.0: the chosen Bot's shared Skill, checked as soon as it is chosen (installing is optional; 稍後設定 skips the Bot).
  if(sel.value)mountSkillGuide($('wzSkill'),sel.value,'wizard');else unmountSkillGuide($('wzSkill'))
}
$('wzBot').onchange=()=>fillWizardBots()
$('wzReloadBots').onclick=async()=>{$('wzReloadBots').disabled=true;try{await loadBots()}finally{$('wzReloadBots').disabled=false}}
async function finishWizard(withBot){
  const id=withBot?$('wzBot').value:''
  if(id&&id!==botId){
    try{await withSaveMask($('wzBot'),()=>bridge.request('bot.select',{botId:id}));botId=id;$('bot').value=id;routeRevision++;const b=bots.find(x=>x.id===id);$('botSummary').textContent=b?b.name:'設定 Bot';paintBotState();paintSendButtons();loadComm()}
    catch(e){$('wzBotStatus').dataset.state='bad';$('wzBotStatus').textContent='未設定 Bot：'+(e.message||'未知錯誤')+'。可再試一次，或按「稍後設定」。';return}
  }
  await completeSetup('wizard');$('search').focus()
}
/** The explicit completion state (data center, setup.v1) plus the v0.4–v0.7.0 flag, so no version shows it again. */
async function completeSetup(via){
  introDismissed=true;$('onboarding').hidden=true;closeFolderBrowser('wz');renderIntro()
  try{await store.set(SETUP_KEY,{completed:true,at:new Date().toISOString(),via});await store.set(INTRO_KEY,true)}
  catch{toast('本次已完成首次設定，但無法儲存完成狀態；資料中心可寫入後不會再顯示。')}
}
$('botIssueHelp').onclick=()=>{if(botReadFailed){openDrawer('helpPanel');$('helpTroubleshooting').open=true;$('helpTroubleshooting').querySelector('summary').focus();return}if(!bots.some(b=>!b.paused)){$('botGuide').open=true;$('botGuide').querySelector('summary').focus()}else{$('botCard').open=true;$('bot').focus()}}
$('relayRecheck').onclick=()=>refreshRelay()
$('openSoulTemplates').onclick=()=>showManagement('soulPanel')

// ---- Queries (stale-while-revalidate) -------------------------------------
// v0.5.1: projects, repositories (ids; their projects stay in prefs), creators and statuses are sets; the worker sorts them.
const query=()=>({range:prefs.range,text:$('search').value,projects:prefs.projects,repos:prefs.repos.map(x=>x.split('/')[1]),creators:selectedCreators,scope,statuses:prefs.statuses})
const pageOpts=()=>({groupMode:prefs.groupMode,groupSort:prefs.groupSort,...sortOptions(prefs.sort),pageSize:prefs.pageSize,page,collapsed:[...collapsed],pinned:prefs.favorites,onlyNew})
function schedule(immediate=false,force=false){page=0;if(force)forceNext=true;clock.schedule(immediate);pending();updateFilterState()}
function pending(){setSync('loading',clock.composing?'中文組字中，尚未查詢':'等待查詢…');$('listPane').classList.add('loading');$('hiddenHint').hidden=true}
async function run(version){
  if(!connectionConfigured){showConnectionNeeded();return}
  const seq=++pageSeq
  const force=forceNext;forceNext=false
  // A new search, refresh or range: an activity read of the previous list never reorders this one.
  cancelActivity()
  setSync('loading','向 TFS 查詢中…')
  try{
    const r=await bridge.request('view.query',{requestId:String(version),query:query(),force,page:pageOpts()})
    if(!clock.current(version))return
    currentRangeWarning=r.rangeWarning||''
    if(r.links)updateLinks(r.links)
    $('rangeWarning').hidden=!(r.rangeWarning||integrationWarning);$('rangeWarning').textContent=r.rangeWarning||integrationWarning
    if(seq!==pageSeq)return
    summary=r;conflictRetry=0;activityTried.clear()
    applySummary(r);renderPage(r.page)
    if(r.progress&&r.state==='loading')showProgress(r.progress)
  }catch(e){if(clock.current(version)&&seq===pageSeq)failRequest(e)}
}
function showProgress(p){setSync('loading','同步中 · '+p.done+'/'+(p.total||'?')+' 專案 · 已讀 '+p.read.toLocaleString()+' 筆')}
async function loadPage(){
  const seq=++pageSeq,version=String(clock.version)
  try{
    const r=await bridge.request('view.page',{requestId:version,page:pageOpts()})
    if(seq!==pageSeq||version!==String(clock.version))return
    summary=r;applySummary(r);renderPage(r.page)
  }catch(e){if(seq===pageSeq&&version===String(clock.version))failRequest(e)}
}
function failRequest(e){
  // The worker restarted or forgot this list: ask again once instead of showing an empty list.
  if(e&&e.code==='conflict'&&conflictRetry++<1){schedule(true);return}
  setSync('error','同步失敗');$('listPane').classList.remove('loading')
  showError('同步失敗，顯示目前資料',e&&e.message||'未知錯誤',[])
}
function setSync(state,text){introState.connection=state;paintConnState();const el=$('sync');el.className='sync '+state;$('syncText').textContent=text}
function showError(title,text,errors){$('error').hidden=false;$('errorTitle').textContent=title;$('errorText').textContent=text;$('errorDetails').hidden=!errors.length;$('errorScopes').textContent=errors.map(e=>(e.projectId?pname(e.projectId,e.project):e.project)+'：'+e.message).join('\n')}
function applySummary(s){
  if(connectionPending&&['complete','partial','error'].includes(s.state)){connectionPending=false;$('connectionStatus').textContent=s.state==='complete'?'連線成功，可以開始搜尋 PR。':s.state==='partial'?'已連線，但部分專案無法讀取；請檢查同步錯誤與存取權限。':'設定已儲存，但 TFS 查詢失敗；請檢查網路、網址與 Windows 帳號權限。'}
  const loading=s.state==='loading'
  $('listPane').classList.toggle('loading',loading);$('rows').classList.toggle('cached',loading);$('rows').setAttribute('aria-busy',String(loading))
  if(s.state==='complete')setSync('ok','已同步')
  else if(s.state==='partial')setSync('partial','部分同步失敗')
  else if(s.state==='error')setSync('error','同步失敗')
  else if(loading)setSync('loading',$('syncText').textContent.startsWith('同步中')?$('syncText').textContent:'同步中…')
  // Only a read without failed projects counts as a successful sync.
  $('lastSync').textContent=s.syncedAt?'最後成功同步 '+fullTime(s.syncedAt).replace(/^\d+\/\d+\/\d+\s*/,''):s.lastSync?'上次完整同步 '+fullTime(s.lastSync):''
  $('lastSync').title=s.syncedAt?fullTime(s.syncedAt):s.lastSync?'這次同步未完整完成；上次完整同步 '+fullTime(s.lastSync):''
  if(s.state==='error')showError(s.error?'同步失敗，顯示快取資料':'同步失敗',s.error||'',[])
  else if(s.state==='partial')showError('部分專案同步失敗（'+s.errors.length+' 個）','這些專案顯示的是先前的快取資料，可能不是最新。',s.errors)
  else if(!loading)$('error').hidden=true
  if(s.me){$('account').textContent=s.me.name?'帳號：'+s.me.name:'';$('identityWarning').hidden=!s.me.warning;$('identityWarning').textContent=s.me.warning||''}
  renderStats(s.stats)
  if(s.state==='complete'||s.state==='partial'){
    if(!projectsLoaded)loadProjects()
    if(peopleState==='none'&&!$('people').hidden)loadPeople()
    if(activityWanted())sortByActivity()
  }
}
function renderStats(stats){
  for(const [id,field]of [['statAll','all'],['statReview','review'],['statMine','mine']]){
    const t=statText(stats,field),el=$(id);el.textContent=t.text;el.title=t.title+'；保留目前專案、存放庫、建立者、PR 狀態與搜尋條件，切換此角色後的筆數（所有頁）';el.classList.toggle('inexact',!t.exact)
  }
}

// ---- Rendering --------------------------------------------------------------
// TFS mergeStatus (PullRequestAsyncStatus); unknown values are shown as TFS sent them.
const MERGE_LABEL={succeeded:'可合併',conflicts:'有衝突',queued:'檢查中',notSet:'尚未檢查',rejectedByPolicy:'原則不允許',failure:'檢查失敗'}
function stateIcon(row){const st=prState(row),box=withIcon(node('span',undefined,'sicon s-'+st.key),st.key);box.title=st.label;box.setAttribute('role','img');box.setAttribute('aria-label',st.label);return box}
const timeSpan=(prefix,value)=>{const s=node('span',value?prefix+relTime(value):'');s.title=value?fullTime(value):'';return s}
function activityText(row){return row.updated?'活動 '+relTime(row.updated):''}
const activityTip=(row,error)=>row.updated?activityTitle(row):error||''
/** Badges: TFS state (only when not plain active), waiting-for-me, the AI review summary (kept apart from TFS), stale. */
function badges(row,withState){
  const box=node('span',undefined,'badges'),st=prState(row)
  if(withState||st.key!=='active')box.append(node('span',st.label,'badge st-'+st.key))
  if(row.waitingMe)box.append(waitingMeBadge())
  // The AI review summary (the PR detail shows the full result in its own section instead of a badge).
  if(!withState){const review=reviewBadge(row);if(review)box.append(review)}
  if(row.stale){const s=node('span','快取','badge stale');s.title='此專案本次同步失敗，顯示的是先前讀到的資料';box.append(s)}
  return box
}
// ---- AI review summary badge and its hover card -------------------------------------------------------------------
// One summary per PR (ui-helpers reviewSummary over the review history digest and the live dispatch record) feeds both.
// The card only reads what the list already holds: hovering, expanding or copying never calls TFS, Orca or a Bot.
// "尚未送審" shows only once a Bot is chosen.
const reviewTips=new Map()
const MARK_TONES=['blue','violet','teal','amber','green']
/** v0.8.0: a Bot's round mark: the first character of its review type (? for a Bot that is not associated). */
function botMark(id,p){
  const text=p?(p.reviewType==='custom'?(p.customType||p.short||'自'):(p.short||p.label||'?')):'?'
  let h=0;for(const c of String(id))h=(h*31+c.charCodeAt(0))>>>0
  const m=node('span',Array.from(text)[0]||'?','botmark');m.dataset.tone=p?MARK_TONES[h%MARK_TONES.length]:'slate';m.setAttribute('aria-hidden','true')
  return m
}
function reviewBadge(row){
  const entry=shownEntry(row),digest=shownDigest(row)
  if(!entry&&!botId&&!digest){reviewTips.delete(row.key);return null}
  const sum0=reviewSummary(entry,row,digest)
  // v0.8.0: a result of another Bot than the one this PR goes to is marked with that Bot's type (never shown as the
  // default Bot's result); the card lists every other Bot's result apart.
  const shownBot=String(digest?.botId||entry?.botId||'').toLowerCase(),expected=routeOfRow(row).botId,foreign=!!shownBot&&!!expected&&shownBot!==expected&&sum0.key!=='none'
  const prof=foreign?profileOf(shownBot):null,tag=foreign?(prof?prof.label:'未關聯的 Bot'):''
  const sum={...sum0,others:digest?.others||[],foreign,tag,expectedName:foreign?routeOfRow(row).name:''};reviewTips.set(row.key,sum)
  const chat=chatName(entry),b=withIcon(node(chat?'button':'span',sum.label,'badge review rv-'+sum.key+(chat?' chatlink':'')+(foreign?' foreign':'')),sum.icon)
  // A result of another Bot: one round mark (first character of its review type, a fixed colour per Bot); the card
  // that opens on hover / focus names the Bot and its type.
  if(foreign)b.prepend(botMark(shownBot,prof))
  b.dataset.review=row.key;b.setAttribute('aria-label','AI 審核：'+(foreign?'Bot「'+sum.botName+'」（'+tag+'）的結果，':'')+sum.label+(chat?'，點擊'+chat:''))
  if(chat){b.type='button';b.onclick=e=>{e.stopPropagation();hideReviewTip(true);openChat(row,b)};b.onkeydown=e=>{e.stopPropagation();reviewBadgeKey(e,b)}}
  else{b.tabIndex=0;b.onkeydown=e=>{if(e.key==='Tab'||e.key==='Escape'||e.key==='ArrowDown')reviewBadgeKey(e,b)}}
  return b
}
/* The card is one non-modal layer in <body> (position:fixed), so opening it never moves the rows. It stays open while
   the pointer is on the badge or on the card; the 200 ms close delay also covers the gap between the two. */
const reviewTip=node('div',undefined,'reviewtip rv-result');reviewTip.id='reviewTip';reviewTip.setAttribute('role','dialog');reviewTip.setAttribute('aria-modal','false');reviewTip.setAttribute('aria-label','AI 審核詳情');reviewTip.hidden=true;document.body.append(reviewTip)
const TIP_OPEN_MS=300,TIP_CLOSE_MS=200,TIP_ISSUES=5
let reviewTipMuted=null,reviewTipTimer=0,reviewTipCloseTimer=0,reviewTipFor=null,reviewTipKey='',reviewTipSig='',reviewTipExpanded=false,reviewTipSkipTab=false
const shaFull=v=>/^[0-9a-f]{40}$/i.test(String(v||''))?String(v).toLowerCase():''
/** A short SHA that shows (and selects, for Ctrl+C) the full value on click or Enter; the full value is also its title. */
function shaCode(sha,label,onToggle=placeReviewTip){
  const full=shaFull(sha);if(!full)return null
  const c=node('code',full.slice(0,8),'rt-sha');c.tabIndex=0;c.title=full;c.setAttribute('role','button');c.setAttribute('aria-label',label+' '+full+'（按 Enter 顯示完整值並選取）')
  const show=()=>{const open=c.classList.toggle('full');c.textContent=open?full:full.slice(0,8);if(open){const r=document.createRange();r.selectNodeContents(c);const sel=getSelection();sel?.removeAllRanges();sel?.addRange(r)}onToggle()}
  c.onclick=e=>{e.stopPropagation();if(!c.classList.contains('full')||getSelection()?.isCollapsed!==false)show()}
  c.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();show()}}
  return c
}
function sevGrid(counts,total){
  const grid=node('div',undefined,'rt-sev')
  for(const [k,label] of SEVERITIES){
    const n=counts?counts[k]:null,unknown=!Number.isInteger(n),cell=node('div',undefined,'rt-cell sev-'+k+(unknown?' unknown':n?'':' zero'))
    cell.append(node('b',unknown?'—':String(n)),node('span',label));cell.title=label+'：'+(unknown?'數量未知':n+' 項');grid.append(cell)
  }
  return grid
}
/** Issue list of the shared result view; `ui.limit` items until expanded (the container owns its own expanded state). */
function issueList(issues,ui){
  const box=node('div',undefined,'rt-issues'),list=node('ol',undefined,'rt-issue-list'),more=issues.length-ui.limit
  const shown=ui.expanded?issues:issues.slice(0,ui.limit)
  for(const it of shown){const li=node('li'),lv=SEVERITIES.find(([k])=>k===it.severity)
    li.append(node('span',lv?lv[1]:'—','rt-lv sev-'+it.severity),node('span',it.title,'rt-issue'));list.append(li)}
  box.append(list)
  if(more>0){
    const t=btn(ui.expanded?'收合問題摘要':'顯示其餘 '+more+' 項問題','rt-more');t.setAttribute('aria-expanded',String(ui.expanded))
    if(ui.focusKey)t.dataset.focus=ui.focusKey
    t.onclick=e=>{e.stopPropagation();ui.toggle()}
    box.append(t)
  }
  return box
}
const VERSION_TEXT={current:'最新版本（Source 與 Target 皆與最新相同）',outdated:'不是最新版本',unknown:'無法確認'}
/** The result block (conclusion, counts, issues) of one review record; `title` names whose result it is. */
function resultBlock(out,r,{title,counts,total,issues,verdict,legacy,passedClean},ui){
  if(title)out.push(node('p',title,'rt-section'))
  if(verdict)out.push(node('p','審核結論：'+verdict,'rt-line'))
  const totalKnown=Number.isInteger(total)
  if(r==='changes'||r==='passed'||r==='inconsistent'){
    out.push(node('p','問題總數：'+(totalKnown?total+' 項':'未知'),'rt-line'+(totalKnown?'':' rt-muted')))
    if(counts)out.push(sevGrid(counts,total))
    if(Array.isArray(issues)&&issues.length)out.push(issueList(issues,ui))
    else if(passedClean)out.push(node('p','未發現需修正的問題','rt-line rt-ok'))
    else if(totalKnown&&total>0&&!issues)out.push(node('p',legacy?'舊版紀錄只有問題數量，沒有問題摘要；請查看 TFS 審核留言。':'Bot 未列出問題摘要；請查看 TFS 審核留言。','rt-line rt-muted'))
  }
}
/**
 * The AI review result of one summary (ui-helpers reviewSummary): conclusion, counts, issues, SHAs, version, times,
 * limitations, reason and the earlier valid result. Shared by the list's hover card and the PR detail; each container
 * passes its own `ui` (expanded state and toggle, issue limit, SHA callback), never the card's globals.
 */
function reviewResultView(sum,ui){
  const out=[],head=node('div',undefined,'rt-head');head.append(withIcon(node('strong','AI 審核 · '+sum.label,'rt-title rv-'+sum.key),sum.icon));out.push(head)
  const res=sum.result,outdated=sum.key==='outdated'
  if(outdated)out.push(node('p',sum.note+(sum.prior?.label?'（前次結果：'+sum.prior.label+'）':''),'rt-warn'))
  if(res){
    const passedClean=res.conclusion==='passed'&&!sum.legacy&&Array.isArray(sum.issues)&&!sum.issues.length
    resultBlock(out,res.conclusion,{verdict:sum.verdict,counts:sum.counts,total:sum.total,issues:sum.issues,legacy:sum.legacy,passedClean},ui)
  }else if(sum.verdict==='結論與問題清單不一致'){
    out.push(node('p','結構化結果：'+sum.verdict,'rt-line'))
    resultBlock(out,'inconsistent',{counts:sum.counts,total:sum.total,issues:sum.issues},ui)
  }else if(sum.verdict)out.push(node('p','審核結論：'+sum.verdict,'rt-line'))
  const rows=node('dl',undefined,'rt-facts')
  const fact=(k,v)=>{if(v===null||v===undefined||v==='')return;const dd=node('dd');if(v instanceof Node)dd.append(v);else dd.textContent=String(v);rows.append(node('dt',k),dd)}
  fact('審核 Bot',sum.botName)
  if(res){
    const src=shaCode(res.reviewedSourceSha,'實際審核 Source SHA',ui.onSha),tgt=shaCode(res.reviewedTargetSha,'實際審核 Target SHA',ui.onSha)
    fact('審核 Source',src||(sum.legacy?'未提供（舊版紀錄）':'未提供'));fact('審核 Target',tgt||(sum.legacy?'未提供（舊版紀錄）':'未提供'))
    const v=sum.version||'unknown',changed=sum.changed?[sum.changed.source&&'Source',sum.changed.target&&'Target'].filter(Boolean).join('、'):''
    fact('最新版本',v==='outdated'?'否，'+(changed?changed+' 已變更':'版本已變更'):VERSION_TEXT[v])
    if(outdated){fact('最新 Source',shaCode(sum.latestSha,'最新 Source SHA',ui.onSha));fact('最新 Target',shaCode(sum.latestTarget,'最新 Target SHA',ui.onSha))}
    fact('審核完成',sum.completedAt?fullTime(sum.completedAt):'');fact('收到結果',!sum.completedAt&&sum.resultAt?fullTime(sum.resultAt):'')
  }else if(sum.key!=='none'){
    fact('送審時間',sum.sentAt?fullTime(sum.sentAt):'');fact('結果時間',sum.resultAt?fullTime(sum.resultAt):'')
  }
  if(ui.chatFact)fact('審核 Chat',ui.chatFact)
  if(Number.isInteger(sum.reviewCount)&&sum.reviewCount>0)fact('累計審核',sum.reviewCount+' 次（本機紀錄）')
  if(rows.children.length)out.push(rows)
  const list=(title,items)=>{if(!Array.isArray(items)||!items.length)return;out.push(node('p',title,'rt-section'));const ul=node('ul',undefined,'rt-notes');for(const t of items)ul.append(node('li',t));out.push(ul)}
  list('未驗證事項及審核限制',sum.limitations);list('未驗證事項',sum.unverified)
  if(sum.note&&!outdated)out.push(node('p',sum.note,'rt-note'))
  if(sum.reason)out.push(node('p','原因：'+sum.reason,'rt-note'))
  if(sum.foreign)out.push(node('p','這是 Bot「'+sum.botName+'」'+(sum.tag?'（'+sum.tag+'）':'')+'的結果，不是此 PR 預設 Bot「'+sum.expectedName+'」的結果。','rt-warn'))
  // v0.8.0 other Bots' results of the same PR, each its own (never merged, never counted for another Bot).
  const others=sum.others||[]
  if(others.length&&!ui.noOthers){
    out.push(node('p','其他 Bot 的結果（各自獨立）','rt-section'));const ul=node('ul',undefined,'rt-notes rt-others')
    for(const o of others.slice(0,5))ul.append(node('li',(o.botName||'未知 Bot')+(o.scopeLabel?' · '+o.scopeLabel:'')+'：'+(o.conclusion==='passed'?'審核通過':o.conclusion==='changes'?'需要修正'+(Number.isInteger(o.total)?' '+o.total+' 項':''):'結論未取得')+' · '+(o.versionState==='current'?'最新版本':o.versionState==='outdated'?'版本已更新':'版本無法確認')))
    out.push(ul)
  }
  // An earlier request's valid result, kept apart: it is not this task's result.
  const p=sum.previous
  if(p){
    const box=node('div',undefined,'rt-previous'),inner=[]
    const verdict=p.conclusion==='passed'?'🟢 審核通過':'🔴 審核未通過'
    inner.push(node('p','前次有效結果（不是本次結果）','rt-section'),node('p',verdict+(Number.isInteger(p.total)?' · 問題 '+p.total+' 項':'')+' · '+(p.versionState==='current'?'對應最新版本':p.versionState==='outdated'?'版本已更新':'版本無法確認'),'rt-line'))
    const when=p.completedAt||p.resultReceivedAt;if(when)inner.push(node('p','審核完成：'+fullTime(when),'rt-muted'))
    box.append(...inner);out.push(box)
  }
  return out
}
/** The hover card's own state for the shared result view. */
function tipUi(){return {expanded:reviewTipExpanded,limit:TIP_ISSUES,onSha:placeReviewTip,toggle(){reviewTipExpanded=!reviewTipExpanded;renderReviewTip(true);reviewTip.querySelector('.rt-more')?.focus()}}}
function placeReviewTip(){
  const anchor=reviewTipFor;if(!anchor||reviewTip.hidden)return
  if(!anchor.isConnected){hideReviewTip();return}
  const a=anchor.getBoundingClientRect(),vw=document.documentElement.clientWidth||window.innerWidth,vh=window.innerHeight
  const width=Math.max(0,Math.min(340,vw-16))
  Object.assign(reviewTip.style,{width:width+'px',maxHeight:'',left:'0px',top:'0px'})
  const box=reviewTip.getBoundingClientRect(),place=popupPosition(a,{width,height:box.height||200},{width:vw,height:vh})
  reviewTip.style.maxHeight=place.maxHeight+'px';reviewTip.style.left=Math.max(8,Math.min(a.left,vw-8-place.width))+'px';reviewTip.style.top=place.top+'px'
}
/** Draws the card for the current badge; with `keep`, the scroll position stays (expanding, a refreshed summary). */
function renderReviewTip(keep=false){
  const sum=reviewTips.get(reviewTipKey);if(!sum){hideReviewTip();return}
  const scroll=reviewTip.scrollTop
  reviewTip.replaceChildren(...reviewResultView(sum,tipUi()));reviewTipSig=JSON.stringify(sum)+reviewTipExpanded
  placeReviewTip();if(keep)reviewTip.scrollTop=scroll
}
function showReviewTip(el){
  if(!el.isConnected||!reviewTips.has(el.dataset.review))return
  clearTimeout(reviewTipCloseTimer);reviewTipCloseTimer=0
  if(reviewTipFor&&reviewTipFor!==el)reviewTipFor.removeAttribute('aria-describedby')
  if(reviewTipKey!==el.dataset.review)reviewTipExpanded=false
  reviewTipFor=el;reviewTipKey=el.dataset.review;reviewTip.hidden=false;renderReviewTip()
  el.setAttribute('aria-describedby','reviewTip')
}
/** Closes now; `focusBadge` returns focus to the badge when it was inside the card (ESC). */
function hideReviewTip(focusBadge=false){
  clearTimeout(reviewTipTimer);clearTimeout(reviewTipCloseTimer);reviewTipTimer=0;reviewTipCloseTimer=0
  const was=reviewTipFor,inside=reviewTip.contains(document.activeElement)
  if(was)was.removeAttribute('aria-describedby')
  reviewTipFor=null;reviewTipKey='';reviewTipSig='';reviewTipExpanded=false;reviewTip.hidden=true;reviewTip.replaceChildren()
  // Focus returning to the badge after ESC does not open the card again (until the badge is left or hovered).
  if(focusBadge&&inside&&was?.isConnected){reviewTipSkipTab=true;reviewTipMuted=was;was.focus()}
}
function queueReviewTip(el){
  clearTimeout(reviewTipCloseTimer);reviewTipCloseTimer=0
  if(reviewTipFor===el&&!reviewTip.hidden)return
  clearTimeout(reviewTipTimer);reviewTipTimer=setTimeout(()=>{reviewTipTimer=0;showReviewTip(el)},TIP_OPEN_MS)
}
/* Input modality: focus that a mouse click left on the badge or a card control ("顯示其餘問題", a SHA) must not keep
   the card open once the pointer has left both; focus reached by keyboard keeps it open for reading and operating. */
let tipKeyboard=false
addEventListener('pointerdown',()=>{tipKeyboard=false},true);addEventListener('mousedown',()=>{tipKeyboard=false},true)
addEventListener('keydown',e=>{if(!['Shift','Control','Alt','Meta'].includes(e.key))tipKeyboard=true},true)
function leaveReviewTip(){
  clearTimeout(reviewTipTimer);reviewTipTimer=0
  if(reviewTip.hidden||reviewTipCloseTimer)return
  reviewTipCloseTimer=setTimeout(()=>{reviewTipCloseTimer=0;const held=reviewTip.contains(document.activeElement)||document.activeElement===reviewTipFor;if(held&&tipKeyboard)return;const inside=reviewTip.contains(document.activeElement);hideReviewTip();if(inside)document.activeElement?.blur?.()},TIP_CLOSE_MS)
}
const stayReviewTip=()=>{clearTimeout(reviewTipCloseTimer);reviewTipCloseTimer=0}
/** After the list redraws: follow the badge's new element, refresh a changed summary, or close when the PR left the page. */
function syncReviewTip(){
  if(reviewTip.hidden)return
  const el=[...$('rows').querySelectorAll('[data-review]')].find(b=>b.dataset.review===reviewTipKey)
  if(!el){hideReviewTip();return}
  if(el!==reviewTipFor){const focused=reviewTipFor&&document.activeElement===reviewTipFor;reviewTipFor?.removeAttribute('aria-describedby');reviewTipFor=el;el.setAttribute('aria-describedby','reviewTip');if(focused)el.focus()}
  if(JSON.stringify(reviewTips.get(reviewTipKey))+reviewTipExpanded!==reviewTipSig)renderReviewTip(true);else placeReviewTip()
}
const tipFocusables=()=>[...reviewTip.querySelectorAll('button,[tabindex="0"]')]
/** Tab (or ArrowDown) from the badge enters the open card; ESC closes it. */
function reviewBadgeKey(e,b){
  if(e.key==='Escape'&&!reviewTip.hidden){e.preventDefault();hideReviewTip();return}
  if(e.key!=='Tab'&&e.key!=='ArrowDown'||e.shiftKey)return
  if(e.key==='Tab'&&reviewTipSkipTab){reviewTipSkipTab=false;return}
  if(reviewTip.hidden||reviewTipFor!==b){if(e.key==='ArrowDown'){e.preventDefault();showReviewTip(b)}else return}
  const first=tipFocusables()[0];if(!first)return
  e.preventDefault();first.focus()
}
reviewTip.addEventListener('keydown',e=>{
  e.stopPropagation()
  if(e.key==='Escape'){e.preventDefault();hideReviewTip(true);return}
  if(e.key!=='Tab')return
  const list=tipFocusables(),i=list.indexOf(document.activeElement)
  // Leaving the card by Tab returns to the badge; the next Tab then continues through the list as usual.
  if(e.shiftKey?i<=0:i===list.length-1){e.preventDefault();if(reviewTipFor?.isConnected){reviewTipSkipTab=!e.shiftKey;reviewTipFor.focus()}}
})
reviewTip.addEventListener('mouseover',stayReviewTip)
reviewTip.addEventListener('mouseout',e=>{if(!reviewTip.contains(e.relatedTarget)&&!(reviewTipFor&&reviewTipFor.contains(e.relatedTarget)))leaveReviewTip()})
reviewTip.addEventListener('focusin',stayReviewTip)
reviewTip.addEventListener('focusout',e=>{if(!reviewTip.contains(e.relatedTarget)&&e.relatedTarget!==reviewTipFor)leaveReviewTip()})
// Clicks and pointer presses inside the card never reach the PR rows or the panel underneath.
for(const type of ['click','dblclick','mousedown','pointerdown','contextmenu'])reviewTip.addEventListener(type,e=>e.stopPropagation())
$('rows').addEventListener('mouseover',e=>{const el=e.target.closest?.('[data-review]');if(el){if(!el.contains(e.relatedTarget))reviewTipMuted=null;queueReviewTip(el)}})
$('rows').addEventListener('mouseout',e=>{const el=e.target.closest?.('[data-review]');if(el&&!el.contains(e.relatedTarget)&&!reviewTip.contains(e.relatedTarget))leaveReviewTip()})
$('rows').addEventListener('focusin',e=>{const el=e.target.closest?.('[data-review]');if(el&&el!==reviewTipMuted)queueReviewTip(el)})
$('rows').addEventListener('focusout',e=>{const el=e.target.closest?.('[data-review]');if(el&&!reviewTip.contains(e.relatedTarget)){reviewTipSkipTab=false;if(el===reviewTipMuted)reviewTipMuted=null;leaveReviewTip()}})
// The card's own scrolling keeps it open; scrolling the list (the badge moves) closes it safely.
addEventListener('scroll',e=>{if(e.target instanceof Node&&reviewTip.contains(e.target))return;if(!reviewTip.hidden||reviewTipTimer)hideReviewTip()},true)
addEventListener('resize',()=>{if(!reviewTip.hidden)placeReviewTip()})
// ESC closes the card first (before the panel's own ESC closes the PR detail).
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!reviewTip.hidden){e.preventDefault();e.stopImmediatePropagation();hideReviewTip(true)}},true)
function chatLabel(entry){return isCliTask(entry)?'開啟審核 chat':entry.chatMode==='home'?'開啟 Bot Home Chat':entry.chatMode==='review'?'開啟審核 chat':'開啟 Bot chat'}
/** Only records that already point at a chat link from the list badge; others keep the detail button. */
function chatName(entry){return entry&&(entry.chatId||entry.chatMode==='home')?chatLabel(entry):''}
async function openChat(row,el,entry=shownEntry(row)){el.disabled=true;try{const r=await bridge.request('dispatch.openChat',{key:row.key,...(entry?.botId?{botId:entry.botId}:{})});if(!r.opened)toast(r.message||'未開啟 Bot chat')}catch(e){toast(e.message)}el.disabled=false}
async function openWeb(row){try{const r=await orca.shell.openExternal(row.web);if(!r.opened)toast('未開啟 TFS 網頁；可用「複製」取得網址。')}catch{toast('未開啟 TFS 網頁；可用「複製」取得網址。')}}
/**
 * v0.8.0 the Bot a send goes to: a one-off choice for this PR (never saved, never another PR's) or the PR's default
 * (repository > project > global). `ok` false with the reason when that Bot cannot be used; never another Bot instead.
 */
function sendTarget(row){
  const pick=sendPicks.get(row.key),route=routeOfRow(row)
  if(pick){
    const p=profileOf(pick),b=bots.find(x=>x.id.toLowerCase()===pick),name=p?.currentName||b?.name||p?.name||botName(pick)
    const problem=!p?'沒有關聯到外掛':!b?'不存在（可能已刪除）':b.paused?'已暫停':''
    return {botId:pick,manual:true,name,profile:p,ok:!problem,problem:problem?'本次指定的 Bot「'+name+'」'+problem+'；請改選其他 Bot。':'',route}
  }
  return {botId:route.botId,manual:false,name:route.name,profile:route.profile,ok:route.sendable,problem:route.reason,route}
}
/** A task that may still run (the worker refuses another review of the same PR while it does). */
const taskRunning=e=>!!e&&(isCliTask(e)?!['completed','failed','cancelled','needs_attention'].includes(e.task):e.state==='queued'||e.state==='sending')
/** Whether this PR's send button gets the Bot menu: several associated Bots, no default, or a choice already made. */
const sendMenuWanted=row=>profiles.length>1||profiles.length>0&&!routeOfRow(row).botId||sendPicks.has(row.key)
/**
 * What the send button says, from real results only: the request in flight, a pending confirmation, the last
 * failure, or the delivery record. "已送達" means Orca accepted the message for the Bot, never that it reviewed.
 */
function sendLook(row,full){
  const t=sendTarget(row),record=dispatchInfo.get(row.key),note=dispatchNotes.get(row.key)
  // The target Bot's own last request of this PR (a chosen Bot's from its own record); another Bot's task that may still
  // run is checked apart.
  const entry=t.manual?shownEntry(row):record&&(!record.botId||lowId(record.botId)===t.botId)?record:null
  const to=t.botId?'「'+t.name+'」':'Bot',pickNote=t.manual?'\n本次指定（只用於這一次，不改變預設 Bot）':''
  if(sending.has(row.key)||note&&note.kind==='busy'||entry&&(entry.state==='queued'||entry.state==='sending'))return {label:entry&&isCliTask(entry)&&!sending.has(row.key)?taskLabel(entry).label+'…':'送出中…',state:'busy',icon:'',disabled:true,title:'正在重新確認 PR 狀態並送給'+to+'，請稍候，不需要再按'}
  if(note&&note.kind==='confirm')return {label:'待確認',state:'ask',icon:'send',disabled:true,title:'請在下方確認是否仍要送出'}
  // Another Bot's task of this PR may still run: one PR has one review in progress at a time.
  if(record&&lowId(record.botId)!==t.botId&&taskRunning(record))return {label:full?'「'+record.botName+'」審核中':'審核中',state:'warn',icon:'clock',disabled:true,title:'這個 PR 正由 Bot「'+record.botName+'」審核（同一個 PR 一次只會有一個進行中的審核）；結束後才能再送給其他 Bot。'}
  if(!t.botId)return {label:full?'選擇 Bot 審核':'送審',state:'idle',icon:'send',disabled:true,title:profiles.length?'沒有預設審核 Bot；請從右側選單選擇本次要送的 Bot，或到設定 → 審核 Bot 設定全域預設':'請至設定 → 審核 Bot 關聯並選擇 Bot'}
  if(!t.ok)return {label:full?'無法派送':'送審',state:'blocked',icon:'send',disabled:true,title:t.problem+(sendMenuWanted(row)?'\n可從右側選單改選本次要送的 Bot。':'')}
  if(note&&note.kind==='error')return {label:full?'重新送審':'重送',state:'bad',icon:'send',disabled:false,title:'未送出：'+note.message+pickNote}
  if(entry){
    const b=botState(entry,row)
    // v0.7.2 CLI task: the button names the task state; a new press asks first (or sends a re-review for a new commit).
    if(b&&b.task&&entry.state!=='failed'){
      if(b.newCommit)return {label:full?'送複審（有新 Commit）':'送複審',state:'warn',icon:'send',disabled:false,title:'送出後 PR 有新的 Commit；再按直接送'+to+'複審'+pickNote}
      const look={ok:'ok',warn:'warn',bad:'bad',sending:'ok'}[b.task.tone]||'warn'
      return {label:full?b.task.label+' · 再送一次':b.task.label,state:look,icon:b.task.key==='completed'?'check':'send',disabled:false,title:'目前任務：'+b.task.label+'（'+entry.botName+'）'+(b.task.key==='unsaved'?'\n'+entry.saveError.message:entry.taskNote?'\n'+entry.taskNote:'')+'\n再按會先確認是否建立新的審核請求'+pickNote}
    }
    if(entry.state==='accepted')return b&&b.newCommit?{label:full?'送複審（有新 Commit）':'送複審',state:'warn',icon:'send',disabled:false,title:'送出後 PR 有新的 Commit；再按直接送出複審'+pickNote}
      :{label:full?'已送達 · 再送一次':'已送達',state:'ok',icon:'check',disabled:false,title:'已送達'+to+'（Orca 已接受）。只代表 Bot 已收到，不代表審核完成；再按會先確認是否重送'+pickNote}
    if(entry.state==='unknown')return {label:'結果不明',state:'warn',icon:'send',disabled:false,title:'無法確認 Bot 是否收到；請先到 Bot chat 確認，再決定是否重送'}
    return {label:full?'重新送審':'重送',state:'bad',icon:'send',disabled:false,title:'上次未送出：'+(entry.reason||entry.code||entry.state)+pickNote}
  }
  return {label:full?(t.manual?'送「'+t.name+'」審核':'送 Bot 審核'):'送審',state:'idle',icon:'send',disabled:false,title:'送給'+to+'審核'+(t.profile?.label?'（'+t.profile.label+'）':'')+pickNote}
}
function paintSend(el,row,full){
  const look=sendLook(row,full)
  el.className='btn send '+(full?'':'small ')+'is-'+look.state+(full&&look.state==='idle'?' primary':'')
  if(look.icon)withIcon(el,look.icon);else{el.classList.add('ix','spin')}
  el.textContent=look.label;el.title=look.title;el.disabled=look.disabled;el.dataset.send=row.key
  el.setAttribute('aria-busy',String(look.state==='busy'));el.hidden=row.status!=='active'
  // v0.8.0: a Bot chosen for this request shows on the button itself (its round mark in place of the send icon).
  const t=sendTarget(row)
  if(t.manual&&look.state!=='busy'){
    el.classList.remove('ix');for(const c of [...el.classList])if(c.startsWith('i-'))el.classList.remove(c)
    // In the list the name fits only a wider panel; a narrow one keeps 「送審」 beside the mark (the name is in the title).
    if(!full&&look.state==='idle'){const n=node('span','送「'+t.name+'」','slong');n.title=t.name;el.replaceChildren(n,node('span',look.label,'sshort'))}
    el.prepend(botMark(t.botId,t.profile));el.classList.add('picked')
  }
  return el
}
/** v0.8.0 split button: the send button, and (several Bots) a menu to choose the Bot for this one request. */
function sendGroup(row,full){
  const box=node('span',undefined,'sendgroup'+(full?' full':'')+(sendPicks.has(row.key)?' picked':'')),main=paintSend(btn(full?'送 Bot 審核':'','small'),row,full)
  main.onclick=e=>{e.stopPropagation();sendToBot(row)};box.append(main)
  if(sendMenuWanted(row)&&row.status==='active'){
    const t=sendTarget(row),caret=btn('',(full?'':'small ')+'sendcaret'+(t.manual?' picked':''))
    caret.append(chevron());caret.setAttribute('aria-haspopup','menu');caret.setAttribute('aria-expanded','false')
    caret.title='選擇本次要送的 Bot（目前：'+(t.botId?t.name+(t.manual?'，本次指定':'，預設'):'未選擇')+'）';caret.setAttribute('aria-label',caret.title)
    caret.disabled=sending.has(row.key);caret.onclick=e=>{e.stopPropagation();openSendMenu(row,caret)}
    box.append(caret)
    if(t.manual&&full)box.append(node('span','本次：'+t.name,'sendpick'))
  }
  return box
}
const sendMenu=node('div',undefined,'sendmenu');sendMenu.setAttribute('role','menu');sendMenu.setAttribute('aria-label','選擇本次要送的 Bot');sendMenu.hidden=true;document.body.append(sendMenu)
let sendMenuFor=null
function closeSendMenu(focus){if(sendMenu.hidden)return;sendMenu.hidden=true;const c=sendMenuFor;sendMenuFor=null;if(c){c.setAttribute('aria-expanded','false');if(focus&&c.isConnected)c.focus()}}
/** Lists the associated Bots; choosing one only changes this PR's next request (nothing is sent until confirmed). */
function openSendMenu(row,caret){
  if(sendMenuFor===caret){closeSendMenu(true);return}
  closeSendMenu(false);sendMenuFor=caret;caret.setAttribute('aria-expanded','true')
  const t=sendTarget(row),route=routeOfRow(row),items=[]
  sendMenu.replaceChildren(node('p','本次送給哪個 Bot？（不改變預設）','smhead'))
  for(const p of profiles){
    const b=bots.find(x=>x.id.toLowerCase()===p.botId),bad=!b?'不存在':b.paused?'已暫停':''
    const it=node('button',undefined,'smitem'+(t.botId===p.botId?' on':''));it.type='button';it.setAttribute('role','menuitemradio');it.setAttribute('aria-checked',String(t.botId===p.botId))
    it.append(node('span',t.botId===p.botId?'●':'','smmark'),botMark(p.botId,p),node('span',p.currentName||p.name||p.botId.slice(0,8),'smname'),node('span',p.short||'','smtype'))
    if(p.botId===route.botId)it.append(node('span',route.source==='global'?'全域預設':route.source==='repo'?'存放庫預設':'專案預設','smtag'))
    if(bad)it.append(node('span',bad,'smtag bad'))
    it.title=(p.currentName||p.name)+' · '+(p.label||'')+' · '+modeText(p.mode)+(bad?'（'+bad+'）':'')
    it.disabled=!!bad
    it.onclick=e=>{e.stopPropagation();closeSendMenu(false);setPick(row,p.botId===route.botId?'':p.botId);focusSend(row.key)}
    items.push(it)
  }
  if(sendPicks.has(row.key)){const it=node('button',route.botId?'恢復預設（'+route.name+'）':'取消本次選擇','smitem reset');it.type='button';it.setAttribute('role','menuitem');it.onclick=e=>{e.stopPropagation();closeSendMenu(false);setPick(row,'');focusSend(row.key)};items.push(it)}
  sendMenu.append(...items,node('p','選擇後仍需按送審按鈕；只影響這一次，送出成功後恢復預設。','smfoot'))
  sendMenu.hidden=false
  const r=caret.getBoundingClientRect(),w=Math.min(320,window.innerWidth-16)
  sendMenu.style.width=w+'px';sendMenu.style.left=Math.max(8,Math.min(r.right-w,window.innerWidth-w-8))+'px'
  const h=sendMenu.offsetHeight,below=r.bottom+4+h<=window.innerHeight
  sendMenu.style.top=(below?r.bottom+4:Math.max(8,r.top-4-h))+'px'
  ;(sendMenu.querySelector('.smitem.on:not(:disabled)')||sendMenu.querySelector('.smitem:not(:disabled)'))?.focus()
}
function focusSend(key){(window.requestAnimationFrame||(f=>setTimeout(f,0)))(()=>document.querySelector('[data-send="'+CSS.escape(key)+'"]')?.focus())}
sendMenu.addEventListener('keydown',e=>{
  const list=[...sendMenu.querySelectorAll('.smitem:not(:disabled)')],i=list.indexOf(document.activeElement)
  if(e.key==='Escape'){e.preventDefault();closeSendMenu(true)}
  else if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();list[(i+(e.key==='ArrowDown'?1:-1)+list.length)%list.length]?.focus()}
  else if(e.key==='Tab')closeSendMenu(false)
})
document.addEventListener('pointerdown',e=>{if(!sendMenu.hidden&&!sendMenu.contains(e.target)&&!sendMenuFor?.contains(e.target))closeSendMenu(false)},true)
window.addEventListener('resize',()=>closeSendMenu(false))
function rowActions(row,withDetail){
  const bar=node('div',undefined,'rowactions')
  const send=sendGroup(row,false)
  const copy=iconBtn('copy','複製審核訊息（PR 網址 請審核）','copybtn');copy.onclick=e=>{e.stopPropagation();copyReview(row,copy)}
  const web=iconBtn('open','在 TFS 開啟');web.onclick=e=>{e.stopPropagation();openWeb(row)}
  bar.append(send)
  const approve=approvalButton(row,false);if(approve)bar.append(approve)
  bar.append(copy,web)
  if(withDetail){const more=btn('詳情','small','查看 PR 詳情');more.onclick=e=>{e.stopPropagation();openDetail(row)};bar.append(more)}
  return bar
}
/** Where a row lives, when no group header says it (project mode shows the repository, mixed list both). */
const locationOf=row=>prefs.groupMode==='tree'?'':prefs.groupMode==='project'?row.repo:pname(row.projectId,row.project)+' / '+row.repo
const locationTitle=row=>ptitle(row.projectId,row.project)+' / '+row.repo
function rowSignature(row,depth){return JSON.stringify([prefs.viewMode,prefs.groupMode,repoColorRevision,layoutRevision,shownColour(row.projectId,row.repoId),depth,row,row.key===selectedKey,dispatchInfo.get(row.key)||null,pickInfo.get(row.key)||null,reviewInfo.get(row.key)||null,dispatchNotes.get(row.key)||null,manualCopies.get(row.key)||null,sending.has(row.key),botId,routeRevision,sendPicks.get(row.key)||'',profiles.length,approvalOn,approvalInfo.get(row.key)||null,approvalNotes.get(row.key)||null])}
function drawCard(el,row,depth){
  const detailMode=prefs.viewMode==='detail'
  el.className='pr d'+depth+(detailMode?' detailmode':'')+(row.key===selectedKey?' selected':'')+(row.stale?' stale':'')+(row.isNew?' isnew':'')
  // A PR under a repository header sits on that repository's faint group background.
  if(prefs.groupMode==='tree'&&depth>0&&row.projectId&&row.repoId)paintRepo(el,row.projectId,row.repoId)
  const main=node('div',undefined,'main'),tl=node('div',undefined,'tl'),title=node('button',row.title,'title');title.type='button';title.title=row.title;title.onclick=()=>openDetail(row)
  tl.append(title);if(row.isNew)tl.append(newMark());tl.append(badges(row,false));main.append(tl)
  const meta=node('div',undefined,'meta');meta.append(node('span','#'+row.id,'id'))
  const loc=locationOf(row);if(loc){const l=withIcon(node('span',loc,'loc'),'repo');l.title=locationTitle(row);meta.append(l)}
  const who=node('span',row.creator.name,'who');who.title=row.creator.account;meta.append(who,timeSpan('建立 ',row.created))
  const act=node('span',activityText(row));act.dataset.activity=row.key;act.title=activityTip(row);meta.append(act)
  const mark=rowBotMark(row);if(mark)meta.append(mark)
  main.append(meta)
  if(detailMode){
    const m2=node('div',undefined,'meta');m2.append(node('span',row.source.replace(/^refs\/heads\//,'')+' → '+row.target.replace(/^refs\/heads\//,''),'branch'))
    m2.append(node('span','審核者 '+row.reviewers+(row.approvals?' · 核准 '+row.approvals:'')+(row.rejections?' · 拒絕 '+row.rejections:'')))
    if(row.closed)m2.append(timeSpan('關閉 ',row.closed))
    main.append(m2)
  }
  el.replaceChildren(stateIcon(row),main,rowActions(row,detailMode))
  if(row.isNew)el.append(newRail())
  const box=dispatchBox(row,detailMode);if(box)el.append(box)
  const ab=approvalBox(row);if(ab)el.append(ab)
  const manual=manualCopies.get(row.key);if(manual)el.append(manualBox(row,manual))
}
function toggleGroup(key,open){
  const isCollapsed=collapsed.has(key)
  if(open===undefined?isCollapsed:open){if(!isCollapsed)return;collapsed.delete(key)}else{if(isCollapsed)return;collapsed.add(key)}
  saveCollapsed();loadPage()
}
/** One group header: project (level 1) or repository (level 2). Counts are the whole query, not this page. */
function fillGroup(el,g){
  const level=g.level==='repo'&&!g.combined?2:1
  el.className='group lv-'+g.level+(g.combined?' combined':'')+(g.collapsed?' closed':'')
  if(g.level==='repo'&&g.projectId&&g.repoId)paintRepo(el,g.projectId,g.repoId)
  el.tabIndex=0;el.setAttribute('role','button');el.setAttribute('aria-expanded',String(!g.collapsed));el.setAttribute('aria-level',String(level))
  const proj=pname(g.projectId,g.project),orig=aliasOf(g.projectId)?'\n原始名稱：'+g.project:''
  el.title=(g.collapsed?'展開':'收合')+(g.level==='repo'?'存放庫 ':'專案 ')+(g.level==='repo'?proj+' / '+g.label:proj+(g.sub?' '+g.sub:''))+orig
  if(g.latest)el.title+='\n群組最新活動：'+fullTime(g.latest)
  const movable=groupMovable(g),locked=groupLocked(g)
  el.classList.toggle('movable',movable);el.classList.toggle('locked',locked)
  if(movable)el.title+='\n拖拉左側握把可調整順序（或 Alt+↑／↓）'
  if(locked)el.title+='\n'+LOCK_TIP
  const parts=[node('span','▸','chev'),icon(g.level==='repo'?'repo':'project','gicon')]
  if(locked){const lock=withIcon(node('span',undefined,'glock'),'lock');lock.title=LOCK_TIP;lock.setAttribute('role','img');lock.setAttribute('aria-label',LOCK_TIP);lock.onclick=e=>e.stopPropagation();parts.unshift(lock)}
  if(movable){const grip=node('span',undefined,'grip');grip.setAttribute('aria-hidden','true');grip.title='拖拉調整'+(g.level==='repo'?'存放庫':'專案')+'順序';grip.onpointerdown=e=>startGroupDrag(e,el,g);grip.onclick=e=>e.stopPropagation();parts.unshift(grip)}
  // A repository header names its project too: shown only while the header is stuck at the top (or always, without support), so the current place is always readable.
  if(g.level==='repo'){const pp=node('span',proj+' /',g.combined?'gproj':'gpath');if(orig)pp.title=ptitle(g.projectId,g.project);parts.push(pp)}
  const right=node('span',undefined,'gright')
  if(g.level==='project'&&!g.combined){
    // Project: code (and "continued") on the first line; full name and repository count on a quieter second line.
    const text=node('span',undefined,'gtext'),l1=node('span',undefined,'gl1')
    const gl=node('span',g.label?proj:'全部','glabel');if(orig)gl.title=ptitle(g.projectId,g.project);l1.append(gl);if(g.continued)l1.append(node('span','（續）','gcont'))
    text.append(l1)
    if(g.sub||g.repos){const l2=node('span',undefined,'gl2');if(g.sub)l2.append(node('span',g.sub,'gsub'));if(g.repos)l2.append(node('span',g.repos+' 個存放庫','grepos'));text.append(l2)}
    parts.push(text)
  }else{
    parts.push(node('span',g.label||'全部','glabel'))
    if(g.sub)parts.push(node('span',g.sub,'gsub'))
    if(g.continued)parts.push(node('span','（續）','gcont'))
  }
  // "3 / 5": the group goes on over other pages; the number after the slash is always the whole query's count.
  const partial=g.shown<g.count
  const c=node('span',partial?g.shown+' / '+g.count:String(g.count),'gcount');c.title=partial?'本頁 '+g.shown+' 筆，共 '+g.count+' 筆符合（其餘在其他頁；收合不影響分頁）':'此分組符合條件的 PR：'+g.count+' 筆'
  if(g.level==='repo'){const linked=linkRows.filter(r=>r.state==='linked'&&r.link.repoId===g.repoId&&r.link.tfsProjectId===g.projectId);if(linked.length){const badge=node('span','🔗','linked');badge.title='已關聯 Orca 專案：'+linked.map(r=>r.name).join('、');badge.setAttribute('aria-label',badge.title);right.append(badge);const spaces=[...new Map(linked.flatMap(r=>r.workspaces).map(w=>[w.id,w])).values()];if(spaces.length)right.append(workspaceSelect(spaces,g.projectId,g.repoId))}}
  const gchip=groupBotChip(g);if(gchip)right.prepend(gchip)
  // v0.8.3: unread new PRs of the whole group (every page), shown on the header so a collapsed group still tells.
  if(g.fresh){const f=node('span',g.fresh+' 新','gnew');f.title='此'+(g.level==='repo'?'存放庫':'專案')+'有 '+g.fresh+' 筆尚未閱讀的新 PR（所有頁）';el.title+='\n尚未閱讀的新 PR：'+g.fresh+' 筆';right.append(f)}
  right.append(c);parts.push(right)
  el.replaceChildren(...parts)
  el.onclick=()=>toggleGroup(g.key)
  el.onkeydown=e=>{if(movable&&e.altKey&&(e.key==='ArrowUp'||e.key==='ArrowDown')){e.preventDefault();keyMoveGroup(el,g,e.key==='ArrowUp'?-1:1)}else if(e.key==='Enter'||e.key===' '){e.preventDefault();toggleGroup(g.key)}else if(e.key==='ArrowLeft'){e.preventDefault();toggleGroup(g.key,false)}else if(e.key==='ArrowRight'){e.preventDefault();toggleGroup(g.key,true)}}
  return el
}
const TABLE_COLS={state:['狀態','c-state'],id:['#','c-id'],title:['標題','c-title'],loc:['位置','c-loc'],who:['建立者','c-who'],created:['建立','c-created'],activity:['最後活動','c-act'],bot:['Bot','c-bot'],actions:['操作','c-actions']}
const tableCols=()=>['state','id','title',...(prefs.groupMode==='tree'?[]:['loc']),'who','created','activity','bot','actions']
function ensureContainer(){
  const mode=prefs.viewMode,rows=$('rows')
  if(mode==='table'){
    const cols=tableCols(),sig=cols.join(',')
    let t=rows.querySelector('table.prs')
    if(!t||t.dataset.cols!==sig){
      t=node('table',undefined,'prs');t.dataset.cols=sig
      const cg=node('colgroup');for(const c of cols)cg.append(node('col',undefined,TABLE_COLS[c][1]))
      const head=node('thead'),tr=node('tr');for(const c of cols){const th=node('th',TABLE_COLS[c][0],TABLE_COLS[c][1]);th.scope='col';tr.append(th)}
      head.append(tr);const body=node('tbody');body.id='tbody';t.append(cg,head,body);const wrap=node('div',undefined,'tablewrap');wrap.append(t);rows.replaceChildren(wrap)
    }
    return t.tBodies[0]
  }
  if(rows.querySelector('table.prs')||rows.querySelector('.empty'))rows.replaceChildren()
  return rows
}
function drawTableRow(tr,row,depth){
  tr.className='prrow d'+depth+(row.key===selectedKey?' selected':'')+(row.isNew?' isnew':'')
  const cells=[]
  for(const c of tableCols()){
    const td=node('td',undefined,TABLE_COLS[c][1])
    if(c==='state'){td.append(stateIcon(row));td.append(node('span',prState(row).label,'stlabel'))}
    else if(c==='id')td.textContent='#'+row.id
    else if(c==='title'){const title=node('button',row.title,'title');title.type='button';title.title=row.title;title.onclick=()=>openDetail(row);td.append(title);if(row.isNew)td.append(newMark());if(row.waitingMe)td.append(' ',waitingMeBadge());if(row.stale)td.append(' ',node('span','快取','badge stale'))}
    else if(c==='loc'){td.textContent=locationOf(row);td.title=locationTitle(row)}
    else if(c==='who'){td.textContent=row.creator.name;td.title=row.creator.account}
    else if(c==='created'){td.textContent=relTime(row.created);td.title=fullTime(row.created)}
    else if(c==='activity'){td.textContent=row.updated?relTime(row.updated):'';td.dataset.activity=row.key;td.title=activityTip(row)}
    else if(c==='bot'){const review=reviewBadge(row);if(review)td.append(review)}
    else if(c==='actions')td.append(rowActions(row,false))
    cells.push(td)
  }
  tr.replaceChildren(...cells)
}
function renderPage(pg){
  if(!pg)return
  // A live update during a drag waits: the dragged rows stay where they are until the drop.
  if(drag){lastPage=pg;drag.pending=pg;return}
  lastPage=pg;page=pg.page;prepareRepoColors(pg)
  const container=ensureContainer(),table=prefs.viewMode==='table',items=[],cols=table?tableCols().length:0
  for(const it of pg.items){
    if(it.type==='group')items.push({key:'g:'+it.group.key,kind:'group',g:it.group})
    else{
      items.push({key:'r:'+it.row.key,kind:'row',row:it.row,depth:it.depth||0})
      if(table&&(dispatchNotes.has(it.row.key)||manualCopies.has(it.row.key)||approvalNotes.has(it.row.key)))items.push({key:'n:'+it.row.key,kind:'note',row:it.row})
    }
  }
  reconcile(container,items,i=>i.key,i=>{
    if(table){const tr=node('tr');if(i.kind==='group')tr.className='grouprow';return tr}
    return i.kind==='group'?node('div'):node('article')
  },(el,i)=>{
    if(i.kind==='group'){if(table){el.className='grouprow lv-'+i.g.level;const td=node('td');td.colSpan=cols;td.append(fillGroup(node('div'),i.g));el.replaceChildren(td)}else fillGroup(el,i.g);el.dataset.glevel=i.g.combined?'combined':i.g.level;el.dataset.gpid=i.g.projectId;el.dataset.gid=i.g.level==='repo'?i.g.repoId:i.g.projectId;el.dataset.gname=i.g.level==='repo'?i.g.label:pname(i.g.projectId,i.g.label)}
    else if(i.kind==='note'){el.className='noterow';const td=node('td');td.colSpan=cols;const box=dispatchBox(i.row,true);if(box)td.append(box);const ab=approvalBox(i.row);if(ab)td.append(ab);const m=manualCopies.get(i.row.key);if(m)td.append(manualBox(i.row,m));el.replaceChildren(td)}
    else if(table)drawTableRow(el,i.row,i.depth);else drawCard(el,i.row,i.depth)
  },i=>i.kind==='group'?JSON.stringify([prefs.viewMode,prefs.groupMode,prefs.groupSort,cols,i.g,linkRevision,repoColorRevision,layoutRevision,routeRevision,shownColour(i.g.projectId,i.g.repoId)]):i.kind==='note'?'n'+rowSignature(i.row,0):rowSignature(i.row,i.depth))
  if(activeWorkspace&&!activeWorkspace.owner.isConnected)activeWorkspace.close()
  syncReviewTip()
  const rowsEl=$('rows')
  rowsEl.querySelector(':scope>.empty')?.remove()
  if(!pg.items.length){
    const iq=summary?.query||query(),incompatible=iq.scope==='review'&&!!iq.statuses?.length&&!iq.statuses.includes('active')
    const st=summary?.state,text=pg.onlyNew&&st!=='loading'?'目前的搜尋與篩選條件下沒有尚未閱讀的新 PR。按「只看新 PR」可回到全部 PR。':currentRangeWarning&&prefs.range!=='all'&&st==='complete'?'目前範圍沒有可顯示的 PR，請查看上方關聯提示。':st==='loading'?'快取中沒有符合條件的 PR，正在向 TFS 查詢完整資料…':st==='error'?'同步失敗，且沒有可用的快取資料。':st==='partial'?'已完成的專案中沒有符合條件的 PR；有專案查詢失敗，結果可能不完整。':incompatible?'待我審核僅適用作用中且非草稿的 PR；目前 PR 狀態下沒有相容結果。':'TFS 最新資料中沒有符合條件的 PR。'
    if(table)rowsEl.replaceChildren();rowsEl.append(node('div',text,'empty'))
  }
  const q=summary?.state==='loading'?'（快取，同步中）':''
  const where=pg.total&&pg.groupMode!=='none'?(pg.projects>1||prefs.groupMode!=='tree'?' · '+pg.projects+' 個專案':'')+(pg.groupMode==='tree'?' · '+pg.repos+' 個存放庫':''):''
  $('count').textContent=pg.total.toLocaleString()+(pg.onlyNew?' 個新 PR':' 個 PR')+where+q
  paintNewBar(pg)
  const qq=summary?.query||query()
  const sts=qq.statuses||[]
  const names=(ids,name)=>!ids?.length?'全部':ids.slice(0,3).map(name).join('、')+(ids.length>3?' 等 '+ids.length+' 個':'')
  const creatorName=id=>{const c=people.find(p=>p.id===id);return c?c.name+'（'+c.account+'）':creatorLabels.get(id)||id.slice(0,8)}
  $('resultScope').textContent=[RANGE_LABEL[prefs.range], 'Project：'+names(qq.projects,id=>{const p=projects.find(p=>p.id===id);return p?pname(p.id,p.name):aliasOf(id)||id.slice(0,8)}), 'Repository：'+names(qq.repos,id=>repos.find(r=>r.id===id)?.name||id.slice(0,8)), '建立者：'+names(qq.creators,creatorName), 'PR 狀態：'+(sts.length?sts.map(x=>STATUS_LABEL[x]).join('、'):STATUS_LABEL.all), '角色：'+SCOPE_LABEL[qq.scope], ...(qq.text.trim()?['搜尋「'+qq.text.trim()+'」']:[]), '上方統計：目前條件下各角色的筆數'].join(' · ')
  const rowsOnPage=pg.pageCount
  const info=pg.total?(pg.pages>1?pg.page+1+' / '+pg.pages+' 頁':'1 / 1 頁'):'—'
  for(const el of document.querySelectorAll('.pageInfo'))el.textContent=info
  for(const el of document.querySelectorAll('.pager.bottom .pageInfo'))el.textContent=pg.total?'第 '+(pg.page+1)+' / '+pg.pages+' 頁 · 本頁 '+rowsOnPage+' 筆 · 共 '+pg.total.toLocaleString()+' 筆':'共 0 筆'
  for(const b of document.querySelectorAll('[data-page=prev]'))b.disabled=pg.page<=0
  for(const b of document.querySelectorAll('[data-page=next]'))b.disabled=pg.page>=pg.pages-1
  $('expandAll').disabled=prefs.groupMode==='none'||!collapsed.size;$('collapseAll').disabled=prefs.groupMode==='none'||!pg.groupKeys.length
  const s=summary
  $('hiddenHint').hidden=!(s&&s.state==='complete'&&!pg.total&&sts.length&&qq.text.trim())
  if(!$('hiddenHint').hidden)$('hiddenText').textContent='「'+sts.map(x=>STATUS_LABEL[x]).join('、')+'」中沒有符合的 PR。'
  paintActivity(pg)
  const visible=pg.items.filter(i=>i.type==='row').map(i=>i.row)
  if(s&&s.state!=='loading'){loadActivity(visible);loadDispatch(visible.map(r=>r.key))}
  if(lmVisible())renderLayoutManager();else lmDirty=true
}
// ---- v0.8.3 new PRs -----------------------------------------------------------------------------------------------
// The worker decides which PRs are new (new-prs.ts); the panel only shows it: a green NEW after the title, a thin rail on
// the left, a count on group headers and above the list, a local "only new" filter (no TFS read, order unchanged) and
// 「全部標為已讀」 behind a confirmation that names its scope. Opening a PR's detail marks it read (in the worker).
let newRead=null,newReadFocus=null,newTimer=0
function newMark(){const m=node('span','NEW','newmark');m.title='新 PR：開始追蹤後才建立，尚未開啟詳情（開啟詳情後自動清除）';m.setAttribute('role','img');m.setAttribute('aria-label','新 PR，尚未閱讀');return m}
function newRail(){const r=node('span',undefined,'newrail');r.setAttribute('aria-hidden','true');return r}
function paintNewBar(pg){
  const n=pg?.newTotal||0,sum=$('newSummary')
  $('newBar').hidden=!n&&!onlyNew
  sum.textContent=n?'新 PR '+n.toLocaleString()+' 筆未讀':'沒有尚未閱讀的新 PR'
  sum.toggleAttribute('data-none',!n)
  sum.title='符合目前搜尋與篩選條件（所有頁）、尚未開啟詳情的新 PR'
  $('newOnly').setAttribute('aria-pressed',String(onlyNew))
  $('newMarkAll').disabled=!n
}
$('newOnly').onclick=()=>{onlyNew=!onlyNew;page=0;$('newOnly').setAttribute('aria-pressed',String(onlyNew));loadPage()}
// A sync (a panel's list or the status-bar count) found new PRs, or a PR was marked read: redraw the list as it is.
bridge.on('newPrs.changed',()=>{clearTimeout(newTimer);newTimer=setTimeout(()=>{newTimer=0;if(lastPage&&summary&&!drag)loadPage()},250)})
async function openNewRead(){
  if(newRead)return
  newRead={list:lastPage?.newTotal||0,all:0,busy:false}
  try{const st=await bridge.request('newPrs.status');newRead.list=st.list;newRead.all=st.all}catch{}
  if(!newRead)return
  newReadFocus=document.activeElement
  for(const el of $('app').children)if(el.id!=='newRead'&&el.tagName!=='SCRIPT'){el.dataset.newInert=el.inert?'1':'';el.inert=true}
  paintNewRead();$('newRead').hidden=false;$('newReadTitle').focus()
}
function paintNewRead(){
  const r=newRead;if(!r)return
  const others=Math.max(0,r.all-r.list)
  $('newReadLead').textContent=r.list?'目前清單有 '+r.list.toLocaleString()+' 筆尚未閱讀的新 PR（符合目前的搜尋、專案、存放庫、建立者與 PR 狀態條件，包含所有頁，不只本頁）。':'目前清單沒有尚未閱讀的新 PR。'
  $('newReadAll').hidden=!others
  $('newReadAll').textContent='目前條件以外還有 '+others.toLocaleString()+' 筆（整個 TFS Collection 共 '+r.all.toLocaleString()+' 筆）。'
  $('newReadList').textContent='標為已讀（目前清單 '+r.list.toLocaleString()+' 筆）';$('newReadList').hidden=!r.list
  $('newReadEvery').textContent='全部標為已讀（整個 Collection '+r.all.toLocaleString()+' 筆）';$('newReadEvery').hidden=!others
  for(const id of ['newReadList','newReadEvery','newReadCancel'])$(id).disabled=r.busy
  $('newReadStatus').textContent=r.busy?'正在標為已讀…':r.error||''
}
function closeNewRead(){
  if(!newRead)return
  newRead=null;$('newRead').hidden=true
  for(const el of $('app').children)if(el.id!=='newRead'&&el.tagName!=='SCRIPT'){el.inert=el.dataset.newInert==='1';delete el.dataset.newInert}
  const back=newReadFocus&&document.contains(newReadFocus)&&!newReadFocus.disabled?newReadFocus:$('newOnly')
  newReadFocus=null;back?.focus()
}
async function markNewRead(scope){
  const r=newRead;if(!r||r.busy)return
  r.busy=true;r.error='';paintNewRead()
  try{const x=await bridge.request('newPrs.markRead',{scope});toast('已將 '+x.marked+' 筆新 PR 標為已讀。');closeNewRead();loadPage()}
  catch(e){if(newRead!==r)return;r.busy=false;r.error='未變更：'+(e.message||'未知錯誤');paintNewRead()}
}
$('newMarkAll').onclick=()=>openNewRead()
$('newReadList').onclick=()=>markNewRead('list')
$('newReadEvery').onclick=()=>markNewRead('all')
$('newReadCancel').onclick=()=>{if(!newRead?.busy)closeNewRead()}

// ---- Last activity (v0.5.2) ------------------------------------------------------------------------------------
// The list shows at once with what the worker holds (fresh readings, older readings and creation/close estimates).
// Sorting by activity then reads the missing PRs in small batches (real counts as progress), reorders at most every
// few seconds and once at the end, and reports loading / done / incomplete / failed apart from the TFS list sync.
// A run belongs to one list version: a new search, refresh or leaving the sort drops its answers.
const ACTIVITY_BATCH=20,ACTIVITY_RESORT_MS=4000,ACTIVITY_RETRY_MS=60000
let actRun=null,actSeq=0,actResortAt=0,actResortTimer=0
/** v0.8.2: activity readings serve the PR sort by last activity and the group sort by last activity alike. */
const groupAuto=()=>prefs.groupMode!=='none'&&prefs.groupSort!=='custom'
const activityWanted=()=>prefs.sort==='updated-desc'||groupAuto()&&prefs.groupSort.startsWith('activity')
const activityLive=run=>actRun===run&&!run.cancelled&&activityWanted()&&run.version===String(clock.version)
function cancelActivity(){if(actRun)actRun.cancelled=true;actRun=null;clearTimeout(actResortTimer);actResortTimer=0;paintActivity()}
function paintActivity(pg=lastPage){
  const on=activityWanted()&&!!pg
  const st=on?activityStatus(actRun,pg.activityMissing||0,pg.total||0):{text:'',estimated:false,retry:false,state:'off'}
  $('estimate').hidden=!st.estimated
  $('activityHint').hidden=!st.text;$('activityHint').dataset.state=st.state
  $('activityText').textContent=st.text
  $('activityRetry').hidden=!st.retry
  // Estimated (over 200 or never read): the button reads the next batch; after a failure it retries.
  $('activityRetry').textContent=st.state==='estimated'?'繼續補齊':'重試'
}
/** Reorder with the readings so far: at most once per ACTIVITY_RESORT_MS while reading, so rows do not jump on every answer. */
function resortActivity(run,final){
  clearTimeout(actResortTimer);actResortTimer=0
  const go=()=>{actResortTimer=0;if(!run||activityLive(run)||!actRun&&activityWanted()){actResortAt=Date.now();loadPage()}}
  if(final){go();return}
  actResortTimer=setTimeout(go,Math.max(0,ACTIVITY_RESORT_MS-(Date.now()-actResortAt)))
}
async function sortByActivity(force=false){
  if(!activityWanted()||!summary||summary.state==='loading')return
  const version=String(clock.version)
  if(!force&&actRun&&actRun.version===version)return
  if(actRun)actRun.cancelled=true
  const run={id:++actSeq,version,phase:'loading',done:0,total:0,failed:0,error:'',cancelled:false};actRun=run
  paintActivity();actResortAt=Date.now()
  try{
    const plan=await bridge.request('view.activity',{plan:true,requestId:version},{timeoutMs:30000})
    if(!activityLive(run))return
    const keys=Array.isArray(plan.keys)?plan.keys:[]
    run.total=keys.length;paintActivity()
    for(let i=0;i<keys.length;i+=ACTIVITY_BATCH){
      const batch=keys.slice(i,i+ACTIVITY_BATCH)
      const r=await bridge.request('view.activity',{keys:batch},{timeoutMs:120000})
      if(!activityLive(run))return
      run.done+=batch.length
      for(const it of r.items||[])if(it.error){run.failed++;retryLater(it.key)}else activityTried.add(it.key)
      updateActivityText(r.items||[])
      paintActivity()
      if(run.done<run.total)resortActivity(run,false)
    }
    run.phase=run.total&&run.failed===run.total?'failed':'done'
    if(run.phase==='failed')run.error='全部 '+run.total+' 筆都無法讀取'
  }catch(e){
    if(!activityLive(run))return
    run.phase='failed';run.error=e&&e.message||'未知錯誤'
  }
  if(!activityLive(run))return
  paintActivity();resortActivity(run,true)
}
/** A PR whose reading failed may be asked again after a minute (or at once with 重試). */
function retryLater(key){activityTried.add(key);setTimeout(()=>activityTried.delete(key),ACTIVITY_RETRY_MS)}
/** Only the time text and its hover change in place; ordering is left to the sort run. */
function updateActivityText(items){
  const byKey=new Map(items.map(it=>[it.key,it]))
  for(const el of document.querySelectorAll('[data-activity]')){
    const it=byKey.get(el.dataset.activity);if(!it)continue
    const row={updated:it.updated,updatedSource:it.source,updatedKind:it.kind}
    if(it.updated)el.textContent=(el.tagName==='TD'?'':'活動 ')+relTime(it.updated)
    el.title=it.updated?activityTitle(row)+(it.error?'\n（這次讀取失敗，顯示先前取得的時間）':''):it.error
  }
}
/** Visible rows without a current reading (list sorted another way, or rows the sort run did not cover). */
async function loadActivity(rows){
  const keys=rows.filter(r=>(!r.updated||r.updatedFresh===false)&&!activityTried.has(r.key)).map(r=>r.key)
  if(!keys.length)return
  for(const k of keys)activityTried.add(k)
  let r
  try{r=await bridge.request('view.activity',{keys},{timeoutMs:120000})}
  catch{for(const k of keys)activityTried.delete(k);return}
  const items=r.items||[]
  for(const it of items)if(it.error)retryLater(it.key)
  updateActivityText(items)
  // Sorted by activity: new readings reorder the list (throttled), never on every answer.
  if(activityWanted()&&items.some(it=>it.updated&&!it.error))resortActivity(actRun,!actRun||actRun.phase!=='loading')
}

// ---- Detail ---------------------------------------------------------------------
/* PR detail: one information hub per PR, drawn as keyed sections (reconcile) so a section only redraws when its own data
   or state changed. A Bot report, an extra part arriving or a refresh never resets what the user expanded, the Markdown
   view or the scroll position. Every request carries the detail's sequence: an answer for an earlier PR, an earlier
   opening or another query range is dropped. Extra TFS parts load after the basic data, each on its own. */
const EXTRA_PARTS=['changes','commits','policies','workItems','threads']
const detailUi=()=>({hfilter:{},history:false,entries:new Set(),issues:new Set(),prev:false,desc:false,msg:false,replies:false,replyH:new Map()})
function closeDetail(){$('detail').hidden=true;$('layout').classList.remove('hasDetail');const k=selectedKey;selectedKey='';selectedRow=null;det=null;detailSeq++;bridge.request('pr.unpin').catch(()=>{});if(lastPage)renderPage(lastPage);if(k)[...document.querySelectorAll('[data-key]')].find(el=>el.dataset.key==='r:'+k)?.querySelector('.title')?.focus()}
async function openDetail(row,focus=true){
  const same=det&&det.key===row.key
  // v0.8.0: a one-off Bot choice belongs to its own PR only; opening another PR drops the others.
  for(const k of [...sendPicks.keys()])if(k!==row.key)sendPicks.delete(k)
  selectedKey=row.key;selectedRow=row
  det=same?{...det,row,seq:++detailSeq}:{key:row.key,seq:++detailSeq,row,data:null,error:'',loading:true,extra:{},history:null,historyError:'',historyLoading:false,ui:detailUi()}
  $('detail').hidden=false;$('layout').classList.add('hasDetail')
  if(!same)$('detailContent').replaceChildren()
  renderDetail();if(lastPage)renderPage(lastPage)
  if(focus){$('detail').scrollIntoView({block:'nearest'});$('closeDetail').focus()}
  loadDetail(false)
}
/** The current detail is still the one `d0` (same PR, same opening): otherwise an answer is dropped. */
const detailLive=(d0,seq)=>det===d0&&d0.seq===seq&&selectedKey===d0.key
async function loadDetail(force){
  const d0=det;if(!d0)return
  const seq=d0.seq;d0.loading=true;renderDetail()
  loadDetailHistory()
  try{const d=await bridge.request('pr.detail',{key:d0.key},{timeoutMs:60000});if(!detailLive(d0,seq))return;d0.row=d.row;selectedRow=d.row;d0.data=d;d0.error=''}
  catch(e){if(!detailLive(d0,seq))return;d0.error=e.message||'讀取失敗'}
  d0.loading=false;renderDetail()
  if(!d0.error)loadPage()
  // Extra parts: after the basic data (fresh Source/Target), each on its own; one failing never blocks the others.
  for(const part of EXTRA_PARTS)loadExtra(d0,seq,part,force)
}
async function loadExtra(d0,seq,part,force){
  d0.extra[part]={...(d0.extra[part]||{}),part,loading:true};renderDetail()
  let r
  try{r=await bridge.request('pr.extra',{key:d0.key,part,force},{timeoutMs:120000})}catch(e){r={part,state:'error',error:e.message||'讀取失敗',data:null}}
  if(!detailLive(d0,seq))return
  d0.extra[part]={...r,part,loading:false};renderDetail()
}
/** The open PR's local review history: the first page again (as many entries as are shown), or `more` for the next page. */
async function loadDetailHistory(more=false){
  const d0=det;if(!d0)return
  const seq=d0.seq,have=d0.history?.items||[],offset=more?have.length:0,limit=more?10:Math.min(50,Math.max(10,have.length))
  d0.historyLoading=true;renderDetail()
  try{
    const r=await bridge.request('reviewHistory.detail',{key:d0.key,botId,offset,limit,filter:d0.ui.hfilter||{}},{timeoutMs:30000})
    if(!detailLive(d0,seq))return
    if(more){const seen=new Set(have.map(x=>x.requestId));d0.history={...r,items:[...have,...(r.items||[]).filter(x=>!seen.has(x.requestId))]}}else d0.history=r
    d0.historyError=''
  }catch(e){if(!detailLive(d0,seq))return;d0.historyError=e.message||'讀取失敗'}
  d0.historyLoading=false;renderDetail()
}
/** Manual update of the open PR: basic data, extra parts (read again from TFS), review status and local history. */
function refreshDetail(){
  if(!det)return
  loadDetail(true)
  const keys=lastPage?lastPage.items.filter(it=>it.type==='row').map(it=>it.row.key):[]
  loadDispatch(keys,true)
}
// Display tones only (the states and their rules are unchanged): waiting is blue, never the muted grey of "not set".
const MERGE_TEXT={succeeded:['ok','沒有合併衝突'],conflicts:['bad','有合併衝突'],queued:['wait','合併檢查中'],notSet:['muted','尚未檢查合併衝突'],rejectedByPolicy:['warn','合併被原則拒絕'],failure:['bad','合併檢查失敗']}
const POLICY_TEXT={approved:['ok','已通過'],rejected:['bad','未通過'],queued:['wait','等待中'],running:['wait','執行中'],notApplicable:['muted','不適用'],broken:['bad','設定錯誤']}
const TONE_ICON={ok:'check',bad:'issue',warn:'warn',wait:'clock',muted:'dash'}
/** A reviewer's vote: [tone, icon, text]. Waiting for the author and rejected are kept apart from approvals. */
const VOTE={10:['ok','check','已核准'],5:['ok','check','核准（附建議）'],0:['muted','dash','尚未投票'],'-5':['warn','clock','等待作者'],'-10':['bad','issue','已拒絕']}
const voteOf=v=>VOTE[v>=10?10:v>=5?5:v<=-10?-10:v<=-5?-5:0]
/** Wording for an extra part that is not available: loading, no permission, unsupported or failed (never a zero). */
function extraStatus(x,what){
  if(!x||x.state===undefined)return {wait:true,text:what+'：讀取中…'}
  if(x.state==='forbidden')return {text:what+'：沒有讀取權限，無法取得'}
  if(x.state==='unsupported')return {text:what+'：此 TFS 版本或設定不支援，無法取得'}
  if(x.state==='error')return {text:what+'讀取失敗：'+(x.error||'未知錯誤'),retry:true}
  return null
}
const fact=(dl,k,v,cls)=>{if(v===null||v===undefined||v==='')return;const dd=node('dd',undefined,cls);if(v instanceof Node)dd.append(v);else dd.textContent=String(v);dl.append(node('dt',k),dd)}
const branchName=ref=>String(ref||'').replace(/^refs\/heads\//,'')
function sectionHead(el,title,extra,ic){const h=node('div',undefined,'dsec-head'),t=node('h3');if(ic)t.append(icon(ic,'dsec-ic'));t.append(title);h.append(t);if(extra)h.append(extra);el.append(h);return h}
function extraNote(el,x,what){
  const st=extraStatus(x,what);if(!st)return false
  const p=node('p',st.text,'dnote'+(st.wait?' wait':' warn'));el.append(p)
  if(st.retry){const b=btn('重試','small link');b.onclick=()=>{if(det)loadExtra(det,det.seq,x.part,true)};p.append(' ',b)}
  return true
}
const updating=x=>x&&x.loading&&x.state!==undefined?node('span','更新中…','dnote wait'):null
/** One label / value pair of the basic information (label small and quiet, value in the normal text colour). */
const factCell=(dl,k,v)=>{if(v===null||v===undefined||v==='')return;const c=node('div',undefined,'dfact'),dd=node('dd');if(v instanceof Node)dd.append(v);else dd.textContent=String(v);c.append(node('dt',k),dd);dl.append(c)}
/** A small statistic: the number large, the label small; '—' is unknown (never 0), '…' still loading. */
function statTile(ic,value,label,tone,title){
  const t=node('div',undefined,'dstat'+(tone?' t-'+tone:'')),l=node('span',undefined,'dstat-l')
  l.append(icon(ic),node('span',label));t.append(node('b',value,'dstat-n'),l);t.title=title||label+'：'+(value==='—'?'未知':value==='…'?'讀取中':value);return t
}
/** The value of a tile from an extra part: '…' loading, '—' not available, otherwise the number ('+' over the read limit). */
function tileValue(x,n,partial){const st=extraStatus(x,'');if(st)return st.wait?'…':'—';return Number.isInteger(n)?n.toLocaleString()+(partial&&x.state==='partial'?'+':''):'—'}
/** A collapsible block with the same look everywhere in the detail (Bot replies, history, review message). */
function fold(cls,open,onToggle,ic,title){
  const box=node('details',undefined,'dfold '+cls);box.open=open;box.ontoggle=()=>onToggle(box.open)
  const s=node('summary',undefined,'dfold-head'),meta=node('span',undefined,'dfold-meta')
  s.append(icon(ic,'dfold-ic'),node('span',title,'dfold-title'),meta,chevron());box.append(s)
  return {box,meta}
}
/** The current task's delivery (kept apart from any earlier result): what Orca accepted, when, and what it does not mean. */
function taskLine(row,entry){
  if(!entry)return null
  const box=node('div',undefined,'aitask'),head=node('p',undefined,'aitask-head'),bot=botState(entry,row),hint=t=>box.append(node('p',t,'aitask-hint'))
  if(isCliTask(entry))return cliTaskLine(row,entry,box,head,bot,hint)
  let tone,text
  if(entry.state==='queued'||entry.state==='sending'){tone='reviewing';text='送出中（'+entry.botName+'）'}
  else if(entry.state==='accepted'){tone='delivered';text='已送達「'+entry.botName+'」（Orca 已接受）'}
  else if(entry.state==='unknown'){tone='incomplete';text='結果不明：'+(entry.reason||'無法確認 Bot 是否收到')}
  else{tone='incomplete';text='上次未送出：'+(entry.reason||entry.code||entry.state)}
  head.append(node('span','目前任務','aitask-label'),node('span',text,'aitask-state rvt-'+tone),node('span',fullTime(entry.at),'aitask-time'))
  box.append(head)
  if(entry.state==='accepted'){
    hint('這只代表 Bot 已收到，不代表審核已完成。'+((entry.replies||[]).length?'':'等待 Bot 回覆…'))
    if(bot&&bot.newCommit)hint('送出之後 PR 有新的 Commit，需要時可再送一次複審。')
    const w=entry.watch;if(w&&w.alerts)hint('中繼於 '+fullTime(w.lastAlertAt)+' 提醒 Home Chat 追問審核狀態（共 '+w.alerts+' 次）；不會自動重新派發。')
  }else if(entry.state==='unknown')hint('請先到 Bot chat 確認，再決定是否重送。')
  else if(entry.state!=='queued'&&entry.state!=='sending')hint('可再按「送 Bot 審核」。')
  return box
}
const TASK_TONE={queued:'reviewing',dispatching:'reviewing',reviewing:'reviewing',recovering:'reviewing',waiting:'incomplete',attention:'incomplete',unsaved:'incomplete',completed:'delivered',failed:'incomplete'}
const TASK_HINT={queued:'等待派送；Worker 會在派送前再次確認 Bot 與設定。',dispatching:'正在建立審核 Chat 並送出審核內容。',reviewing:'Bot 正在審核。關閉面板或切換專案不影響追蹤。',recovering:'Worker 重新啟動後正在接續追蹤同一個審核 Chat，不會重新建立或重送。',waiting:'AI 回合已結束，正在等候並驗證結構化結果；回合結束不代表審核完成。',completed:'結果已驗證並保存到審核歷程。'}
const modeText=m=>m==='home'?'Home Chat 主控':'直接派送'
/** v0.7.2 CLI task: state, what it means, the actions it allows, and the IDs and errors in a collapsed diagnostics area. */
function cliTaskLine(row,entry,box,head,bot,hint){
  const t=bot.task
  head.append(node('span','目前任務','aitask-label'),node('span',t.label+'（'+entry.botName+'）','aitask-state rvt-'+TASK_TONE[t.key]),node('span',fullTime(entry.at),'aitask-time'))
  box.append(head)
  const snap=entry.snapshot||{}
  hint((routeText(entry)||modeText(entry.mode))+' · '+(entry.reviewKind==='initial'?'審核':'複審')+' · Agent '+(snap.agent||'—')+(entry.mode==='home'?'':' · Model '+(snap.model||'Orca 預設')+(snap.effort?' · Effort '+snap.effort:'')))
  // v0.9.0: continued or new review chat, and why a new one was made (compatibility, the limit, or the person's choice).
  const ci=chatInfo(entry);if(ci)box.append(node('p',ci,'aitask-hint aitask-chat'+(entry.chatReuse==='new'&&entry.newChatReason&&!['first','user_new'].includes(entry.newChatReason)?' warn':'')))
  if(entry.saveError){box.append(node('p',entry.saveError.message,'aitask-hint warn'));hint('從 '+fullTime(entry.saveError.since)+' 起已失敗 '+entry.saveError.count+' 次，最近一次 '+fullTime(entry.saveError.at)+'。')}
  if(entry.taskNote)hint(entry.taskNote)
  else if(TASK_HINT[t.key])hint(TASK_HINT[t.key])
  if(t.key==='failed'&&entry.sendState!=='sent')hint('審核內容沒有送出，可再按「送 Bot 審核」。')
  if(bot.newCommit)hint('送出之後 PR 有新的 Commit，需要時可再送一次複審。')
  const acts=taskActions(entry)
  if(acts.resume||acts.cancel||acts.confirmSend||acts.resolveConflict){
    const bar=node('div',undefined,'row aitask-acts')
    if(acts.confirmSend){
      const y=btn('已送達，接續追蹤','small','你已在 Bot chat 看到這次的審核內容：改以讀取該 Chat 追蹤結果；不會重送');y.onclick=()=>taskAction(row,'dispatch.confirmSend',y,{decision:'sent'})
      const n=btn('確認未送出','small','你已確認 Bot chat 沒有這次的審核內容：結束這個任務，之後可重新送審');n.onclick=()=>taskAction(row,'dispatch.confirmSend',n,{decision:'not_sent'})
      bar.append(y,n)
    }
    if(acts.resolveConflict){const b=btn(entry.taskCode==='previous_conflict'?'確認採用第一個結果並接續':'確認採用第一個結果','small',entry.taskCode==='previous_conflict'?'你已在審核 Chat 看過前次審核的不一致結果：採用前次的第一個結果（後續結果保留在歷程），再接續原 Chat 送出這次審核':'你已在審核 Chat 看過不一致的結果：採用第一個最終結果，後續結果保留在歷程，不覆蓋');b.onclick=()=>taskAction(row,'dispatch.resolveConflict',b);bar.append(b)}
    if(acts.resume){const b=btn('接續追蹤','small','繼續追蹤同一個審核 Chat 與請求；不會重新建立 Chat 或重送');b.onclick=()=>taskAction(row,'dispatch.resume',b);bar.append(b)}
    if(acts.cancel){const b=btn('取消','small','取消這個尚未送出的請求；之後可再送審（會使用目前設定）');b.onclick=()=>taskAction(row,'dispatch.cancel',b);bar.append(b)}
    box.append(bar)
  }
  const diag=node('details',undefined,'aitask-diag');diag.append(node('summary','診斷資訊'))
  const dl=node('dl',undefined,'diag'),add=(k,v)=>{if(v===undefined||v===null||v==='')return;dl.append(node('dt',k),node('dd',String(v)))}
  add('外掛請求 ID',entry.requestId);add('狀態',entry.task+(entry.taskCode?'（'+entry.taskCode+'）':''));add('派送方式',routeText(entry)||modeText(entry.mode))
  add('Bot ID',entry.botId);add('Home 工作區',entry.homeWorktreeId);add('建立 Chat 防重編號',entry.operationId);add('審核 Chat',entry.chatId);add('Orca 請求 ID',entry.orcaRequestId)
  add('Home Chat',entry.homeChatId);add('Home Chat 請求 ID',entry.homeRequestId);add('送出狀態',entry.sendState);add('設定版本',snap.rev)
  if(entry.chatReuse)add('審核 Chat 來源',entry.chatReuse==='reused'?'接續（第 '+(entry.reuseCount||1)+' 次）':'新建'+(entry.newChatReason?'（'+(NEW_CHAT_REASONS[entry.newChatReason]||entry.newChatReason)+'）':''))
  add('前次請求 ID',entry.previousRequestId);add('指定審核 Chat',entry.continueChatId)
  if(entry.statusConflict)add('結果衝突','後續不一致結果 '+entry.statusConflict.items.length+' 則'+(entry.statusConflict.resolvedAt?'（已確認採用第一個結果）':'（待確認）'))
  // v0.7.3: the shared Skill as found when the task left the queue (files present ≠ loaded by the AI), and what the Bot reported.
  if(entry.skill)add('共用 Skill',entry.skill.state==='installed'?'已安裝 '+(entry.skill.version||'')+'，Agent 可讀取'+(entry.skill.agents?'（'+entry.skill.agents+'）':'')+'；精簡審核內容（是否實際載入以 Bot 回報為準）':'完整審核內容（'+(entry.skill.reason||{agent_unreachable:'Agent 讀不到 Skill',agent_unknown:'Agent 未確認'}[entry.skill.status]||entry.skill.status||'無法確認')+'）')
  add('Bot 回報',[entry.skillReported,entry.reviewType&&'審核類型 '+entry.reviewType].filter(Boolean).join(' · '))
  if(entry.lastWait)add('最後等待結果',entry.lastWait.status+(entry.lastWait.outcome?' / '+entry.lastWait.outcome:'')+' · '+fullTime(entry.lastWait.at))
  if(entry.lastError)add('最後錯誤',entry.lastError.code+'：'+entry.lastError.message+' · '+fullTime(entry.lastError.at))
  if(entry.attempts)add('重試',`建立 ${entry.attempts.launch} · 送出 ${entry.attempts.send} · 送達檢查 ${entry.attempts.sendChecks||0} · 錯誤 ${entry.attempts.errors} · 讀取 ${entry.attempts.reads}`)
  if(entry.sends&&entry.sends.length)add('送出紀錄',entry.sends.map(s=>'#'+s.n+' '+s.outcome+(s.code?'（'+s.code+'）':'')).join('、'))
  if(entry.delegationCheck)add('交辦請求 ID 驗證',entry.delegationCheck==='linked'?'Orca 確認屬於審核 Chat':'Orca 無法確認（改以讀取 Chat 追蹤）')
  if(entry.shaCheck)add('SHA 驗證',{sent:'送出時版本',current:'TFS 目前版本',source_only:'僅 Source（舊版 TFS 無 Target）',missing:'Bot 未回報完整 SHA（未驗證）'}[entry.shaCheck]||entry.shaCheck)
  if(entry.duplicates)add('重複結果（已忽略）',entry.duplicates);if(entry.foreign)add('其他請求的結果（已忽略）',entry.foreign)
  diag.append(dl);box.append(diag)
  return box
}
async function taskAction(row,name,el,extra){
  el.disabled=true
  try{const r=await bridge.request(name,{key:row.key,...(extra||{})});if(!r||!r.ok)toast(r?.message||'無法執行');else toast(name==='dispatch.resolveConflict'?(r.task&&r.task.task==='queued'?'已確認前次結果，這次審核重新排隊並接續原 Chat。':'已確認採用第一個結果；後續結果保留在歷程。'):name==='dispatch.resume'?'已接續追蹤同一個審核 Chat。':name==='dispatch.confirmSend'?(extra&&extra.decision==='sent'?'已改以讀取 Chat 追蹤，不會重送。':'已結束這個任務，可重新送審。'):'已取消，未送出。')}
  catch(e){toast(e.message)}
  el.disabled=false;loadDispatch(lastPage?lastPage.items.filter(it=>it.type==='row').map(it=>it.row.key):[row.key],true)
}
// ---- Bot raw replies: collapsed by default; every message keeps its own height, dragged at its bottom edge -------------
// Heights live in the open detail's ui state only (kept while this detail is open, collapsed or not; never stored).
// The section is patched in place: a new reply is appended, so the messages being read keep their height and scroll.
const REPLY_MIN=48,REPLY_MAX=600
const PHASE_TEXT={accepted:['delivered','已接單'],reviewing:['reviewing','審核中'],needs_confirmation:['reviewing','等待確認'],completed:['none','審核結束'],failed:['incomplete','無法完成']}
function measureReplies(root){
  for(const li of root.querySelectorAll('.rmsg')){const b=li.querySelector('.rbody');if(!b||li.classList.contains('sized'))continue;li.classList.toggle('fits',b.scrollHeight<=b.clientHeight+1)}
}
function replyGrip(grip,body,li,hkey){
  const set=h=>{h=Math.round(Math.min(Math.min(REPLY_MAX,Math.max(body.scrollHeight,REPLY_MIN)),Math.max(REPLY_MIN,h)));body.style.height=h+'px';body.style.maxHeight='none';li.classList.add('sized');det?.ui.replyH.set(hkey,h)}
  grip.addEventListener('pointerdown',e=>{
    if(e.button!==0)return
    e.preventDefault();e.stopPropagation()
    const y0=e.clientY,h0=body.getBoundingClientRect().height
    try{grip.setPointerCapture(e.pointerId)}catch{}
    document.documentElement.classList.add('rdragging');grip.classList.add('active')
    const move=ev=>{ev.preventDefault();set(h0+ev.clientY-y0)}
    const up=()=>{removeEventListener('pointermove',move);removeEventListener('pointerup',up);removeEventListener('pointercancel',up);document.documentElement.classList.remove('rdragging');grip.classList.remove('active')}
    // On the window, so a fast drag that leaves the grip still follows (pointer capture also routes events here).
    addEventListener('pointermove',move);addEventListener('pointerup',up);addEventListener('pointercancel',up)
  })
  grip.onclick=e=>e.stopPropagation()
  grip.onkeydown=e=>{if(e.key!=='ArrowUp'&&e.key!=='ArrowDown')return;e.preventDefault();e.stopPropagation();set(body.getBoundingClientRect().height+(e.key==='ArrowDown'?24:-24))}
}
function fillReply(li,{r,hkey}){
  li.replaceChildren()
  const head=node('div',undefined,'rhead'),ph=r.system==='timeout'?['incomplete','中繼提醒']:PHASE_TEXT[r.phase]
  if(ph)head.append(node('span',ph[1],'rphase rvt-'+ph[0]))
  const at=Date.parse(r.at);head.append(node('span',Number.isFinite(at)?fullTime(r.at):'時間未提供','rtime'))
  const body=node('div',r.body||r.subject||'（空白回覆）','rbody'),grip=node('div',undefined,'rgrip')
  grip.tabIndex=0;grip.setAttribute('role','separator');grip.setAttribute('aria-orientation','horizontal');grip.setAttribute('aria-label','拖曳調整此則回覆的高度（↑／↓ 鍵也可調整）');grip.title='拖曳調整此則回覆的高度'
  const h=det?.ui.replyH.get(hkey);if(h){body.style.height=h+'px';body.style.maxHeight='none';li.classList.add('sized')}else li.classList.remove('sized')
  replyGrip(grip,body,li,hkey)
  li.append(head,body)
  // v0.10.1 the long text of an old reply was dropped to stay within Orca's storage limit (storage-fit.ts).
  if(r.trimmed)li.append(node('div','為節省空間，這則舊回覆只保留結論；全文請到審核 Chat 或 TFS 留言查看。','aitask-hint rtrimmed'))
  li.append(grip)
}
function drawReplies(el,entry){
  const ui=det.ui,list=entry&&Array.isArray(entry.replies)?entry.replies:[]
  if(!list.length){el.replaceChildren();return}
  let box=el.querySelector(':scope>details.dreplies')
  if(!box){
    const f=fold('dreplies',ui.replies,open=>{ui.replies=open;if(open)measureReplies(box)},'message','Bot 原始回覆')
    box=f.box;box.append(node('ol',undefined,'rmsgs'));el.replaceChildren(box)
  }
  box.querySelector('.dfold-meta').textContent=list.length+' 則'
  const items=list.map((r,i)=>({r,hkey:String(entry.requestId||'')+':'+String(r.id||'#'+i)}))
  reconcile(box.querySelector('.rmsgs'),items,x=>x.hkey,()=>node('li',undefined,'rmsg'),fillReply,x=>JSON.stringify([x.r.phase,x.r.at,x.r.body,x.r.subject,x.r.system,x.r.trimmed]))
  const later=window.requestAnimationFrame||(f=>setTimeout(f,0));later(()=>{if(box.isConnected&&box.open)measureReplies(box)})
}
/** The keyed sections of the open detail, in display order; `sig` decides whether a section is drawn again. A section
    marked `keep` patches its own content instead of being emptied first (the Bot replies keep height and scroll). */
function detailSections(){
  const row=det.row,d=det.data,ui=det.ui,x=det.extra,out=[]
  const add=(key,sig,build,keep=false)=>out.push({key,sig:JSON.stringify(sig),build,keep})
  const stored=repoColors[row.projectId]?.[row.repoId],colour=shownColour(row.projectId,row.repoId)
  // 1. Project / repository (the list's classification colours), the title, and one row of chips: number, state, role.
  add('head',[row.id,row.title,row.project,aliasOf(row.projectId),row.projectName,row.repo,row.status,row.draft,row.waitingMe,row.stale,colour,stored,repoColorRevision,det.loading,det.error,!!d],el=>{
    const where=node('p',undefined,'where'),sub=row.projectName&&row.projectName!==row.project?row.projectName:''
    const wproj=node('span',undefined,'wproj'),wcode=node('span',pname(row.projectId,row.project),'wcode');if(aliasOf(row.projectId))wcode.title=ptitle(row.projectId,row.project);wproj.append(icon('project'),wcode);if(sub){const s=node('span',sub,'wsub');s.title=sub;wproj.append(s)}
    const wrepo=node('span',undefined,'wrepo');wrepo.append(icon('repo'),node('span',row.repo,'wcode'))
    const index=colour>=0?colour:Number.isInteger(stored)?stored:-1
    if(index>=0){const c=repoShades(index);wrepo.classList.add('rc');for(const [k,v] of [['bg-d',c.bgD],['fg-d',c.fgD],['hover-d',c.hoverD],['body-d',c.bodyD],['bg-l',c.bgL],['fg-l',c.fgL],['hover-l',c.hoverL],['body-l',c.bodyL]])wrepo.style.setProperty('--rc-'+k,v)}
    where.title=ptitle(row.projectId,row.project)+(sub?' '+sub:'')+' / '+row.repo;where.append(wproj,node('span','/','sep'),wrepo)
    const st=prState(row),chips=node('div',undefined,'badges dchips')
    const num=node('span','#'+row.id,'badge dnum');num.title='PR #'+row.id;chips.append(num)
    const sb=withIcon(node('span',st.label,'badge st-'+st.key),st.key);sb.title='PR 狀態：'+st.label;chips.append(sb)
    if(row.waitingMe)chips.append(waitingMeBadge())
    else{const me=node('span','不需我審核','badge drole');me.title='審核角色：目前不需要我審核';chips.append(me)}
    if(row.stale){const s=node('span','快取','badge stale');s.title='此專案本次同步失敗，顯示的是先前讀到的資料';chips.append(s)}
    el.append(where,node('h2',row.title,'dtitle'),chips)
    if(det.error)el.append(node('p','最新詳情讀取失敗：'+det.error+'（以下為清單資料）','alert warn'))
    else if(det.loading&&!d)el.append(node('p','正在向 TFS 讀取最新詳情…','hint'))
  })
  // 2. Basic information (two columns when the detail is wide enough) and the branches with their commits.
  add('info',[row.creator,row.created,row.closed,row.updated,row.updatedSource,row.updatedKind,row.source,row.target,row.sourceCommit,d?.targetCommit||row.targetCommit,!!d],el=>{
    const dl=node('dl',undefined,'dfacts'),who=node('span',undefined,'dwho')
    who.append(node('span',row.creator.name,'dwho-n'));if(row.creator.account)who.append(node('span',row.creator.account,'dwho-a'))
    factCell(dl,'建立者',who)
    factCell(dl,'建立時間',fullTime(row.created));if(row.closed)factCell(dl,'關閉時間',fullTime(row.closed))
    if(row.updated){const a=node('span',fullTime(row.updated));a.title=activityTitle(row);factCell(dl,'最後活動',a)}else factCell(dl,'最後活動',d?'無法讀取':'讀取中…')
    el.append(dl)
    const br=node('div',undefined,'dbranch')
    const line=(label,ref,sha,what,missing)=>{
      const r=node('div',undefined,'bref'),main=node('span',undefined,'bmain'),side=node('span',undefined,'bsha')
      main.append(icon('branch','bic'),node('span',label,'blabel'),node('code',branchName(ref),'bname'))
      const c=shaCode(sha,what,()=>{});side.title=what;side.append(icon('commit'),c||node('span',missing,'bnone'))
      r.append(main,side);return r
    }
    const arrow=node('div',undefined,'barrow');arrow.append(icon('arrow-down'),node('span','合併到'))
    br.append(line('來源',row.source,row.sourceCommit,'Source Commit','未提供'),arrow,line('目標',row.target,d?.targetCommit||row.targetCommit,'Target Commit',d?'未提供':'讀取中…'))
    el.append(br)
  })
  // 3. Change size (files, pushes, commits). Line counts are not offered: TFS has no inexpensive, reliable source for them.
  add('scale',[x.changes,x.commits],el=>{
    sectionHead(el,'變更規模',updating(x.changes)||updating(x.commits),'files')
    const ch=x.changes,cm=x.commits,chOk=!extraStatus(ch,''),cmOk=!extraStatus(cm,'')
    const tiles=node('div',undefined,'dstats')
    tiles.append(statTile('files',tileValue(ch,chOk?ch.data.files:null,true),'變更檔案'),statTile('push',tileValue(ch,chOk&&ch.data.iterations?ch.data.iterations:null,false),'推送更新'),statTile('commit',tileValue(cm,cmOk?cm.data.count:null,true),'Commit'))
    el.append(tiles)
    if(chOk){
      const k=ch.data.kinds||{},parts=[['add','新增','k-add'],['edit','修改','k-edit'],['delete','刪除','k-del'],['rename','更名','k-other'],['other','其他','k-other']].filter(([key])=>k[key])
      if(parts.length){const p=node('p',undefined,'dkinds');for(const [key,label,cls] of parts){const s=node('span',undefined,'dkind '+cls);s.append(node('span',label),node('b',String(k[key])));p.append(s)}el.append(p)}
      if(ch.state==='partial')el.append(node('p','變更檔案超過讀取上限，只統計前 '+ch.data.files.toLocaleString()+' 個（資料不完整）。','dnote warn'))
    }
    if(cmOk&&cm.state==='partial')el.append(node('p','Commit 超過讀取上限，只統計前 '+cm.data.count.toLocaleString()+' 個（資料不完整）。','dnote warn'))
    extraNote(el,ch,'變更檔案');extraNote(el,cm,'Commit')
  })
  // 4. AI review: the same summary the list badge and its hover card use, shown in full; the current task's delivery;
  //    then all actions in one row. One neutral surface (never the repository colour); the state colours are the shared ones.
  const entry=shownEntry(row),digest=shownDigest(row),sum=reviewSummary(entry,row,digest),note=dispatchNotes.get(row.key)
  const hist=det.history?.items||[],own=hist.find(h=>h.requestId===sum.requestId),chat=chatName(entry)
  const prevSum=sum.previous?reviewSummary(null,row,{botId:sum.previous.botId,prUrl:row.web,current:sum.previous,lastValid:null,reviewCount:null}):null
  const {replies:_r,...entrySig}=entry||{}
  const route=routeOfRow(row)
  const target=sendTarget(row)
  add('ai',[route,target.botId,target.manual,newChatPicks.has(row.key),profiles.length,entry?entrySig:null,(entry?.replies||[]).length,note||null,sending.has(row.key),botId,bots.find(b=>b.id===botId)?.name||'',manualCopies.get(row.key)||null,!!own?.hasChat,ui.issues.has('current'),ui.issues.has('previous'),ui.prev,row.status,approvalOn,approvalInfo.get(row.key)||null,approvalNotes.get(row.key)||null,row.myVote,row.autoComplete,row.draft,row.rejections],el=>{
    const card=node('div',undefined,'aicard rv-result ai-'+sum.key)
    card.append(...reviewResultView(sum,{expanded:ui.issues.has('current'),limit:10,focusKey:'issues-current',onSha:()=>{},toggle:()=>toggleSet(ui.issues,'current','issues-current')}))
    if(prevSum){
      const box=node('details',undefined,'aiprev');box.open=ui.prev;box.ontoggle=()=>{ui.prev=box.open}
      box.append(node('summary','查看前次有效結果的完整內容'))
      box.append(...reviewResultView(prevSum,{expanded:ui.issues.has('previous'),limit:10,focusKey:'issues-previous',onSha:()=>{},toggle:()=>toggleSet(ui.issues,'previous','issues-previous')}).slice(1))
      card.append(box)
    }
    const task=taskLine(row,entry);if(task)card.append(task)
    // The Bot this PR is meant for now (setting), apart from the Bot that actually reviewed it before (history above)
    // and the Bot of a task still running. v0.8.0: its source, type and dispatch mode; a one-off choice is shown apart.
    const rl=node('div',undefined,'droute'+(route.state==='ok'||route.state==='unread'||route.state==='none'&&target.manual?'':' bad'))
    const l1=node('p',undefined,'drline');l1.append(icon('bot'),node('span','預設審核 Bot：','droutek'),node('strong',route.botId?route.name:'未設定','droutename'),node('span','（'+route.sourceText+'）','droutesrc'))
    if(route.type)l1.append(node('span',route.type,'bptag t'))
    if(route.profile)l1.append(node('span',modeText(route.profile.mode),'droutesrc'))
    if(route.problem)l1.append(node('span','⚠ '+route.problem,'rtwarn'))
    rl.append(l1)
    if(target.manual){
      const l2=node('p',undefined,'drline pick');l2.append(icon('send'),node('span','本次指定：','droutek'),node('strong',target.name,'droutename'))
      if(target.profile)l2.append(node('span',target.profile.label,'bptag t'),node('span',modeText(target.profile.mode),'droutesrc'))
      if(target.problem)l2.append(node('span','⚠ '+target.problem,'rtwarn'))
      const back=btn('恢復預設','small link');back.onclick=()=>setPick(row,'');l2.append(back)
      rl.append(l2)
    }
    // v0.9.0: by default a re-review continues the review chat this Bot used for this PR; this asks for a new one once.
    if(row.status==='active'&&target.botId){const l4=node('label',undefined,'drline newchat'),cb=document.createElement('input');cb.type='checkbox';cb.checked=newChatPicks.has(row.key);cb.onchange=()=>{if(cb.checked)newChatPicks.add(row.key);else newChatPicks.delete(row.key);renderDetail()};l4.title='預設接續這個 PR 由同一個 Bot 審核的原審核 Chat（保留前次脈絡）；勾選後，下一次送審改為建立新的審核 Chat。';l4.append(cb,node('span','下次送審建立新 Chat（不接續原審核 Chat）'));rl.append(l4)}
    if(entry&&taskRunning(entry)){const l3=node('p',undefined,'drline');l3.append(icon('clock'),node('span','執行中：','droutek'),node('strong',entry.botName||'Bot','droutename'));const sp=entry.snapshot;if(sp?.reviewLabel)l3.append(node('span',sp.reviewLabel,'bptag t'));if(entry.mode)l3.append(node('span',modeText(entry.mode)+(sp?.routeSource==='manual'?' · 本次指定':''),'droutesrc'));rl.append(l3)}
    rl.title=route.title+'\n「預設審核 Bot」來自目前設定；上方的審核結果與歷程顯示實際審核的 Bot。';card.append(rl)
    const box=dispatchBox(row,false,true,true);if(box)card.append(box)
    const ab=approvalBox(row);if(ab)card.append(ab)
    const bar=node('div',undefined,'detailactions')
    bar.append(sendGroup(row,true))
    const approve=approvalButton(row,true);if(approve)bar.append(approve)
    if(chat){const b=withIcon(btn(chatLabel(entry)),'message');b.onclick=()=>openChat(row,b);bar.append(b)}
    else if(own?.hasChat){const b=withIcon(btn('開啟審核 chat'),'message');b.onclick=()=>openHistoryChat(own.requestId,b);bar.append(b)}
    const copy=withIcon(btn('複製審核訊息'),'copy'),web=withIcon(btn('在 TFS 開啟'),'open');copy.onclick=()=>copyReview(row,copy);web.onclick=()=>openWeb(row);bar.append(copy,web)
    card.append(bar)
    if(row.status!=='active')card.append(node('p','PR 不是進行中狀態，無法送 Bot 審核。','dnote'))
    el.append(card)
    const manual=manualCopies.get(row.key);if(manual)el.append(manualBox(row,manual))
  })
  // 4b. The current task's Bot replies as they came (collapsed by default; patched in place, see drawReplies).
  add('replies',[entry?.requestId||'',(entry?.replies||[]).map(r=>[r.id,r.phase,r.at,r.body,r.subject,r.system,r.trimmed])],el=>drawReplies(el,entry),true)
  // 5. Review history and trend (this computer only).
  add('history',[det.history,det.historyError,det.historyLoading,ui.history,[...ui.entries],[...ui.issues].filter(k=>k.startsWith('h:')),row.sourceCommit,row.targetCommit],el=>drawHistory(el,row))
  // 6. Reviewers: name on the left, the vote on the right.
  add('reviewers',[d?.reviewers||null,d?.reviewersTotal,!!d,det.error],el=>{
    sectionHead(el,'審核者',null,'group')
    if(!d){el.append(node('p',det.error?'無法讀取審核者（詳情讀取失敗）':'讀取中…','dnote'+(det.error?' warn':' wait')));return}
    const list=d.reviewers||[]
    if(!list.length){el.append(node('p','沒有審核者','dnote dempty'));return}
    const people=list.filter(r=>!r.group),groups=list.filter(r=>r.group),count=v=>people.filter(r=>voteOf(r.vote)[2]===v).length
    const parts=[['已核准',count('已核准')+count('核准（附建議）')],['等待作者',count('等待作者')],['已拒絕',count('已拒絕')],['尚未投票',count('尚未投票')]].filter(([,n])=>n).map(([k,n])=>k+' '+n)
    el.append(node('p','個人 '+people.length+' 位'+(parts.length?'（'+parts.join('、')+'）':'')+(groups.length?'；群組 '+groups.length+' 個（群組投票不計為個人核准）':''),'dsummary'))
    const ul=node('ul',undefined,'reviewers dlist')
    for(const r of [...list].sort((a,b)=>Number(b.required)-Number(a.required)||Number(a.group)-Number(b.group))){
      const [tone,ic,text]=voteOf(r.vote),li=node('li'),who=node('span',undefined,'rname')
      who.append(icon(r.group?'group':'person','ricon'),node('span',r.name,'rn'));if(r.required)who.append(node('span','必要','rtag req'));if(r.group)who.append(node('span','群組','rtag grp'));if(r.declined)who.append(node('span','已拒絕審核','rtag'))
      li.append(who,withIcon(node('span',text,'rvote v-'+tone),ic));ul.append(li)
    }
    el.append(ul)
    if(d.reviewersTotal>list.length)el.append(node('p','只顯示前 '+list.length+' 位，共 '+d.reviewersTotal+' 位審核者（資料不完整，請到 TFS 查看全部）。','dnote warn'))
  })
  // 7. Build validation, branch policies and merge conflicts as one checklist (kept apart: no conflict does not mean
  //    ready to complete).
  add('checks',[x.policies,d?.mergeStatus,row.status,!!d],el=>{
    sectionHead(el,'建置與合併檢查',updating(x.policies),'checklist')
    const ul=node('ul',undefined,'dchecks dlist')
    const item=(tone,name,value,sub)=>{const li=node('li',undefined,'ck'+(sub?' sub':''));li.append(withIcon(node('span',undefined,'ck-ic v-'+tone),TONE_ICON[tone]||'dash'),node('span',name,'ck-name'),node('span',value,'ck-val v-'+tone));ul.append(li)}
    if(row.status==='active'){const m=d?MERGE_TEXT[d.mergeStatus]||['muted',d.mergeStatus||'未提供']:['muted','讀取中…'];item(m[0],'合併衝突檢查',m[1])}
    const pol=x.policies
    if(!extraStatus(pol,'分支原則')){
      const items=pol.data.items||[],blocking=items.filter(p=>p.blocking),pending=blocking.filter(p=>p.status!=='approved'&&p.status!=='notApplicable'),part=pol.state==='partial'
      // An incomplete list never reads as "none" or "all passed": what was read is shown, the rest is unknown.
      item(part?'warn':!blocking.length?'muted':pending.length?'warn':'ok','必要原則',part?(pending.length?'至少 '+pending.length+' 項尚未通過':'已讀取 '+blocking.length+' 項，無法確認是否全部通過')+'（資料不完整）':!blocking.length?'沒有必要原則':pending.length?pending.length+' 項尚未通過（共 '+blocking.length+' 項）':'全部 '+blocking.length+' 項已通過')
      const builds=items.filter(p=>p.build),bt=builds.map(p=>(POLICY_TEXT[p.status]||['muted'])[0])
      item(!builds.length?'muted':bt.includes('bad')?'bad':bt.includes('wait')?'wait':bt.every(t=>t==='ok')?'ok':'muted','建置驗證',builds.length?builds.map(p=>p.name+'：'+(POLICY_TEXT[p.status]?.[1]||p.status)).join('、'):'未設定建置驗證')
      for(const p of items){const [tone,text]=POLICY_TEXT[p.status]||['muted',p.status];item(tone,p.name+(p.build?'（建置）':'')+(p.blocking?'':'（選用）'),text,true)}
      el.append(ul)
      if(part){const p=node('p','分支原則資料不完整（超過讀取上限或 TFS 未完整回傳），請到 TFS 查看全部原則。','dnote warn'),b=btn('在 TFS 開啟 ↗','small link');b.onclick=()=>openWeb(row);p.append(' ',b);el.append(p)}
    }else{if(ul.children.length)el.append(ul);extraNote(el,pol,'分支原則')}
    if(row.status==='active')el.append(node('p','沒有合併衝突不代表可完成合併；仍須通過全部必要原則與審核。','dnote'))
  })
  // 8. Work items TFS has linked to the PR (never guessed from numbers in the title).
  add('workitems',[x.workItems],el=>{
    sectionHead(el,'關聯 Work Item',updating(x.workItems),'workitem')
    const w=x.workItems
    if(extraNote(el,w,'關聯 Work Item'))return
    const items=w.data.items||[]
    if(!items.length){el.append(node('p','此 PR 沒有關聯 Work Item','dnote dempty'));return}
    const ul=node('ul',undefined,'witems')
    for(const it of items){
      const li=node('li',undefined,'witem'),main=node('span',undefined,'wmain'),open=btn('#'+it.id,'small link wid');open.title='在 TFS 開啟 Work Item #'+it.id;open.onclick=()=>openUrl(it.web,'Work Item')
      main.append(open)
      const go=iconBtn('open','在 TFS 開啟 Work Item #'+it.id,'small wopen');go.onclick=()=>openUrl(it.web,'Work Item')
      if(it.readable){main.append(node('span',it.title||'（沒有標題）','wtitle'));li.append(icon('workitem','wic'),main,go);const meta=node('span',undefined,'wmeta');if(it.type)meta.append(node('span',it.type,'rtag'));if(it.state)meta.append(node('span',it.state,'rtag wstate'));if(meta.children.length)li.append(meta)}
      else{main.append(node('span',it.failed?'標題讀取失敗':'無法讀取標題（可能沒有權限或已刪除）','wtitle dnote'));li.append(icon('workitem','wic'),main,go)}
      ul.append(li)
    }
    el.append(ul)
    if(w.state==='partial')el.append(node('p','只顯示前 '+items.length+' 個，共 '+w.data.total+' 個關聯 Work Item（資料不完整）。','dnote warn'))
    if(w.data.titleError){const p=node('p','部分 Work Item 的標題讀取失敗。','dnote warn'),b=btn('重試','small link');b.onclick=()=>{if(det)loadExtra(det,det.seq,'workItems',true)};p.append(' ',b);el.append(p)}
  })
  // 9. Discussion threads (one thread is one discussion; not the AI review's issue count).
  add('threads',[x.threads],el=>{
    sectionHead(el,'PR 討論',updating(x.threads),'comment')
    const t=x.threads,ok=!extraStatus(t,''),c=ok?t.data:null
    const tone=(n,on)=>Number.isInteger(n)?n?on:'zero':''
    const tiles=node('div',undefined,'dstats')
    tiles.append(statTile('comment',tileValue(t,c?.total),'全部討論'),statTile('clock',tileValue(t,c?.open),'待處理',tone(c?.open,'warn')),statTile('check',tileValue(t,c?.resolved),'已解決',tone(c?.resolved,'ok')))
    el.append(tiles)
    if(extraNote(el,t,'PR 討論'))return
    el.append(node('p',(c.other?'其他狀態 '+c.other+' 個；':'')+'以討論串為單位，回覆不另計；不含系統事件 '+c.system+' 則'+(c.deleted?'與已刪除 '+c.deleted+' 則':'')+'。TFS 討論數量不等於 AI 審核問題數量。','dnote'))
  })
  // 10. Description (safe Markdown).
  add('desc',[d?.description??null,d?.descriptionTruncated,d?.descriptionLength,ui.desc,!!d,det.error],el=>drawDescription(el,row,d))
  // 11. Review message (collapsed) with its copy action.
  add('message',[row.web,ui.msg],el=>{
    const {box,meta}=fold('dmsg',ui.msg,open=>{ui.msg=open},'send','審核訊息')
    meta.textContent='PR 網址＋請審核'
    const field=node('textarea');field.readOnly=true;field.value=reviewText(row);field.setAttribute('aria-label','審核訊息');field.onfocus=()=>field.select()
    const copy=withIcon(btn('複製','small'),'copy');copy.onclick=()=>copyReview(row,copy)
    const body=node('div',undefined,'dfold-body');body.append(field,copy,node('p','只含 PR 網址與「請審核」；外掛專用的回報規格只在實際派送時附加在審核 Chat，不會寫入 TFS。','dnote'));box.append(body);el.append(box)
  })
  return out
}
/** Flip one entry of an expanded set, redraw, and keep the keyboard focus on the toggle that was used. */
function toggleSet(set,key,focus){if(set.has(key))set.delete(key);else set.add(key);renderDetail();if(focus)$('detailContent').querySelector('[data-focus="'+focus+'"]')?.focus()}
function renderDetail(){
  if(!det)return
  reconcile($('detailContent'),detailSections(),s=>s.key,s=>node('section',undefined,'dsec ds-'+s.key),(el,s)=>{if(!s.keep)el.replaceChildren();s.build(el)},s=>s.sig)
  $('detailRefresh').disabled=!!det.loading
}
const OUTCOME={completed:'完成',running:'進行中',incomplete:'未完成'}
function drawHistory(el,row){
  const h=det.history,ui=det.ui
  const {box,meta}=fold('dhist',ui.history,open=>{ui.history=open},'history','AI 審核歷程')
  if(h){
    meta.append(node('span','共 '+h.total+' 次','hcount'))
    if(h.total){meta.append(node('span','完成 '+h.completed,'hpill rvt-passed'));if(h.running)meta.append(node('span','進行中 '+h.running,'hpill rvt-reviewing'));meta.append(node('span','未完成 '+h.incomplete,'hpill '+(h.incomplete?'rvt-incomplete':'rvt-none')))}
  }else meta.append(node('span',det.historyError?'讀取失敗':'讀取中…','hcount'))
  const body=node('div',undefined,'dfold-body')
  if(h&&h.facets&&(h.all||h.total)){
    // v0.8.0 filters: all Bots by default; a Bot, a review type, review / re-review, the outcome, the version.
    const f=ui.hfilter,bar=node('div',undefined,'hfilters')
    const sel=(key,label,opts)=>{const s=document.createElement('select');s.className='hfsel'+(f[key]?' set':'');s.setAttribute('aria-label',label);s.append(new Option(label+'：全部',''));for(const [v,t] of opts)s.append(new Option(t,v));if(f[key]&&!opts.some(o=>o[0]===f[key]))s.append(new Option(f[key],f[key]));s.value=f[key]||'';s.onchange=()=>{if(s.value)f[key]=s.value;else delete f[key];loadDetailHistory()};bar.append(s)}
    sel('bot','Bot',h.facets.bots.map(b=>[b.key,b.label+'（'+b.count+'）']))
    sel('type','類型',h.facets.types.map(b=>[b.key,b.label+'（'+b.count+'）']))
    sel('round','審核／複審',h.facets.rounds.map(b=>[b.key,b.label+'（'+b.count+'）']))
    sel('outcome','結果',[['completed','完成'],['running','進行中'],['incomplete','未完成']])
    sel('version','版本',[['current','最新版本'],['outdated','版本已更新'],['unknown','無法確認']])
    if(Object.keys(f).length){const clr=btn('清除篩選','small link');clr.onclick=()=>{ui.hfilter={};loadDetailHistory()};bar.append(clr)}
    body.append(bar)
    if(Object.keys(f).length)body.append(node('p','符合篩選 '+h.total+' 筆，共 '+(h.all??h.total)+' 筆。','dnote'))
  }
  if(det.historyError){const p=node('p','審核歷程讀取失敗：'+det.historyError,'dnote warn'),b=btn('重試','small link');b.onclick=()=>loadDetailHistory();p.append(' ',b);body.append(p)}
  if(h){
    // Trends: completed tasks with a reliable issue total only, per Bot (Bots apply different review standards).
    for(const t of h.trends||[]){
      const line=node('div',undefined,'htrend'),label=node('span',(t.botName||'Bot')+' 問題數','tlabel')
      const pts=node('span',undefined,'tpoints');if(t.omitted)pts.append(node('span','…','tmore'))
      t.points.forEach((p,i)=>{if(i||t.omitted)pts.append(node('span','→','tarrow'));const n=node('b',String(p.total),p.total?'':'zero');n.title='第 '+p.ordinal+' 次 · '+fullTime(p.at);pts.append(n)})
      line.append(label,pts);body.append(line)
    }
    if(h.trends?.length)body.append(node('p','趨勢只含完成且有可靠問題總數的審核，依 Bot 分開；數量下降只代表審核發現的問題變少，不保證特定問題已修正。','dnote'))
    if(!h.total)body.append(node('p',Object.keys(ui.hfilter||{}).length&&h.all?'沒有符合篩選的審核紀錄。':'這台電腦沒有此 PR 的 AI 審核紀錄。','dnote'))
    const ol=node('ol',undefined,'htimeline')
    for(const v of h.items||[])ol.append(historyEntry(v,row))
    if(ol.children.length)body.append(ol)
    if((h.items||[]).length<h.total){const more=btn(det.historyLoading?'讀取中…':'顯示更多（剩 '+(h.total-h.items.length)+' 筆）','small');more.disabled=det.historyLoading;more.onclick=()=>loadDetailHistory(true);body.append(more)}
    body.append(node('p','審核歷程為這台電腦的本機紀錄，不含其他同事或其他電腦送出的審核。','dnote'))
  }
  box.append(body);el.append(box)
}
/** One task of the history, drawn with the same result view (and the same rules) as the list, card and current result. */
function historyEntry(v,row){
  const ui=det.ui,id=v.requestId,li=node('li',undefined,'hentry o-'+v.outcome)
  const sum=reviewSummary(null,row,{botId:v.botId,prUrl:row.web,current:v,lastValid:null,reviewCount:null})
  const box=node('details');box.open=ui.entries.has(id)
  box.ontoggle=()=>{const was=ui.entries.has(id);if(box.open)ui.entries.add(id);else ui.entries.delete(id);if(was!==box.open){const f=document.activeElement===s;renderDetail();if(f)$('detailContent').querySelector('[data-focus="h-'+id+'"]')?.focus()}}
  const s=node('summary'),title=node('span',undefined,'hhead');s.dataset.focus='h-'+id
  title.append(node('span',v.ordinal?'第 '+v.ordinal+' 次':'次序未知','hord'),withIcon(node('span',sum.label,'badge review rv-'+sum.key),sum.icon))
  // v0.8.0: the Bot (name at the time), its review type and review / re-review; records of older versions say so.
  const who=node('span',undefined,'hwho');who.append(node('span',v.botKnown?(v.botName||'（名稱未記錄）'):'未知 Bot','hbot'))
  who.append(node('span',v.scopeLabel||(v.legacy?'舊版歷程':'未分類'),'bptag t'+(v.scopeLabel?'':' legacy')))
  if(v.round)who.append(node('span',v.round==='rereview'?'複審':'審核','hround'))
  title.append(who,node('span',v.sentAt?fullTime(v.sentAt):'送審時間未知','hmeta'))
  if(v.reviewedSourceSha)title.append(node('code',String(v.reviewedSourceSha).slice(0,8),'hsha'))
  if(v.counts&&Object.values(v.counts).some(n=>Number.isInteger(n))){const sv=node('span',undefined,'hsev');for(const [k,t] of [['critical','嚴重'],['high','高'],['medium','中'],['low','低']]){const n=v.counts[k];sv.append(node('span',t+' '+(Number.isInteger(n)?n:'?'),'sv-'+k+(n?'':' zero')))}title.append(sv)}
  else if(Number.isInteger(v.total))title.append(node('span','問題 '+v.total+' 項','hmeta'))
  s.append(title);box.append(s)
  if(box.open){
    const body=node('div',undefined,'aicard rv-result')
    const chat=v.hasChat?(()=>{const b=btn('開啟此次審核 chat','small link');b.onclick=()=>openHistoryChat(id,b);return b})():null
    body.append(...reviewResultView(sum,{expanded:ui.issues.has('h:'+id),limit:10,focusKey:'issues-h-'+id,onSha:()=>{},toggle:()=>toggleSet(ui.issues,'h:'+id,'issues-h-'+id),chatFact:chat}).slice(1))
    const dl=node('dl',undefined,'rt-facts')
    fact(dl,'執行狀態',OUTCOME[v.outcome]);fact(dl,'送審時間',v.sentAt?fullTime(v.sentAt):'未知')
    // v0.8.0: what the worker recorded for the task (configured values); older records show what is known only.
    fact(dl,'審核 Bot',(v.botKnown?(v.botName||'（名稱未記錄）'):'未知 Bot')+(v.botId?'（'+String(v.botId).slice(0,8)+'…）':''))
    fact(dl,'審核類型',v.scopeLabel||(v.legacy?'舊版歷程（未分類）':'未分類'));fact(dl,'審核／複審',v.reviewKind?({initial:'首次審核',rereview:'複審',repeat:'重新審核相同版本'}[v.reviewKind]||v.reviewKind):'未記錄')
    if(v.comm===2){const kept=v.dispatchMode==='home'?(v.chatReuse==='reused'?'沿用原審核 Chat 的設定':'由 Home Chat 決定'):'';fact(dl,'派送方式',routeText(v)||modeText(v.dispatchMode));fact(dl,'Agent',v.agent||'未記錄');fact(dl,'Model',kept||v.model||'Orca 預設');fact(dl,'Effort',kept||v.effort||'Orca 預設');fact(dl,'Bot 來源',{manual:'本次指定',repo:'存放庫預設',project:'專案預設',global:'全域預設'}[v.routeSource]||'未記錄')}
    if(v.basisRequestId)fact(dl,'複審依據','請求 '+v.basisRequestId)
    // v0.9.0: every review keeps its own request, chat and the SHA it reviewed; whether the chat was new or continued.
    if(v.comm===2){fact(dl,'外掛請求 ID',v.requestId);if(v.chatId)fact(dl,'審核 Chat ID',v.chatId);if(v.chatReuse)fact(dl,'審核 Chat',v.chatReuse==='reused'?'接續原 Chat（第 '+(v.reuseCount||1)+' 次）'+(v.previousRequestId?'，前次請求 '+v.previousRequestId:''):'新建'+(v.newChatReason&&v.newChatReason!=='first'?'（'+(NEW_CHAT_REASONS[v.newChatReason]||v.newChatReason)+'）':''));fact(dl,'審核時 SHA',(v.reviewedSourceSha?'Source '+String(v.reviewedSourceSha).slice(0,10):'Source 未回報')+' · '+(v.reviewedTargetSha?'Target '+String(v.reviewedTargetSha).slice(0,10):'Target 未回報'))}
    if(v.statusConflict)fact(dl,'結果衝突','收到 '+v.statusConflict.items.length+' 則與第一個結果不一致的最終結果'+(v.statusConflict.resolvedAt?'；已確認採用第一個結果（'+fullTime(v.statusConflict.resolvedAt)+'）':'；需要確認')+'：'+v.statusConflict.items.map(x=>x.phase==='failed'?'無法完成':x.conclusion==='passed'?'通過':'需要修正'+(Number.isInteger(x.issueTotal)?' '+x.issueTotal+' 項':'')).join('、'))
    fact(dl,'完成時間',v.completedAt?fullTime(v.completedAt):v.resultReceivedAt?fullTime(v.resultReceivedAt)+'（收到結果）':'—')
    body.append(dl)
    box.append(body)
  }
  li.append(box);return li
}
async function openHistoryChat(requestId,b){if(!det)return;b.disabled=true;try{const r=await bridge.request('reviewHistory.openChat',{key:det.key,requestId});if(!r.opened)toast(r.message||'未開啟審核 chat')}catch(e){toast(e.message)}b.disabled=false}
/** Same rule as Markdown links (ui-helpers safeLink): absolute http(s) only. */
async function openUrl(url,what){const href=safeLink(url);if(!href){toast('網址無效，未開啟。');return}try{const r=await orca.shell.openExternal(href);if(!r.opened)toast('未開啟'+what+'。')}catch{toast('未開啟'+what+'。')}}
/** Description as safe Markdown; long text collapses (no inner scrollbar); a cut text says so and links to TFS. */
function drawDescription(el,row,d){
  const head=sectionHead(el,'變更說明',null,'doc')
  if(!d){el.append(node('p',det.error?'無法讀取說明（詳情讀取失敗）':'讀取中…','dnote'+(det.error?' warn':' wait')));return}
  const text=String(d.description||'')
  if(!text.trim()){el.append(node('p','（沒有說明）','dnote'));return}
  const copy=withIcon(btn('複製原文','small link'),'copy');copy.title='複製說明的 Markdown 原文';copy.onclick=async()=>{let r={copied:false};try{r=await bridge.request('clipboard.write',{text})}catch{}toast(r.copied?'已複製說明原文':'未複製說明原文')};head.append(copy)
  const body=node('div',undefined,'md');body.append(renderMarkdown(text,document,{onLink:url=>openUrl(url,'連結'),onFull:()=>openWeb(row)}))
  const long=text.length>1500||text.split('\n').length>30
  if(long&&!det.ui.desc)body.classList.add('clamped')
  el.append(body)
  if(long){const t=btn(det.ui.desc?'收合說明':'展開全文','small mdtoggle'+(det.ui.desc?' open':''));t.append(chevron());t.dataset.focus='desc';t.setAttribute('aria-expanded',String(det.ui.desc));t.onclick=()=>{det.ui.desc=!det.ui.desc;renderDetail();$('detailContent').querySelector('[data-focus="desc"]')?.focus()};el.append(t)}
  if(d.descriptionTruncated){const p=node('p','說明共 '+d.descriptionLength.toLocaleString()+' 字元，超過顯示上限，只顯示前 '+text.length.toLocaleString()+' 字元（未完整顯示）。','dnote warn'),b=btn('在 TFS 查看完整說明 ↗','small link');b.onclick=()=>openWeb(row);p.append(' ',b);el.append(p)}
}
function toast(text){$('copyStatus').textContent=text;showError('提示',text,[]);setTimeout(()=>{if($('errorTitle').textContent==='提示')$('error').hidden=true},5000)}

// ---- Copy ---------------------------------------------------------------------------
function manualBox(row,info){
  const box=node('div',undefined,'manual'),field=node('textarea'),again=btn('選取文字','small');field.readOnly=true;field.setAttribute('aria-label','審核訊息（手動複製）')
  const status=node('p',(info.reason?'未複製（'+info.reason+'）。':'')+'尚未複製，請按 Ctrl+C，再自行貼到 Bot 聊天。','hint');status.setAttribute('role','status')
  field.value=info.text;again.onclick=()=>{status.textContent=manualCopy(field,info.text)}
  box.append(field,again,status);setTimeout(()=>{if(document.contains(field)){field.focus();field.select()}},0);return box
}
async function copyReview(row,button){
  const text=reviewText(row),iconOnly=button.classList.contains('icon'),label=button.textContent,title=button.title;button.disabled=true
  let result={copied:false,reason:'剪貼簿寫入失敗'}
  try{result=await bridge.request('clipboard.write',{text})}catch{}
  button.disabled=false
  if(result.copied){
    manualCopies.delete(row.key);button.classList.add('copied');$('copyStatus').textContent='已複製：'+text
    if(iconOnly){withIcon(button,'check');button.title='已複製';button.setAttribute('aria-label','已複製')}else button.textContent='已複製 ✓'
    setTimeout(()=>{button.classList.remove('copied');if(iconOnly){withIcon(button,'copy');button.title=title;button.setAttribute('aria-label',title)}else button.textContent=label},2500)
  }else{manualCopies.set(row.key,{text,reason:result.reason});repaint(row.key)}
}

// ---- Projects and repositories ----------------------------------------------------------
async function loadProjects(force=false){
  projectsLoaded=true
  const requestedRange=prefs.range
  try{const r=await bridge.request('meta.projects',{force,range:requestedRange});if(requestedRange!==prefs.range)return;projects=r.projects||[];projectsReady=true;fillProjects()}catch{projectsLoaded=false}
}
const projectLabel=p=>pname(p.id,p.name)+(p.description&&p.description!==p.name?' · '+(p.description.length>18?p.description.slice(0,18)+'…':p.description):'')
const projectFullLabel=p=>pname(p.id,p.name)+(p.description&&p.description!==p.name?' · '+p.description:'')
/** Hover text of a project option: the full label, plus the TFS name under an alias (so a search finds either). */
const projectHover=p=>projectFullLabel(p)+(aliasOf(p.id)?'\n原始名稱：'+p.name:'')
/** Repository option: value `projectId/repositoryId` (stable ids, never names), labelled by its project. */
function repoOption(r,p){
  const o=new Option(r.name,p.id+'/'+r.id)
  o.dataset.projectId=p.id;o.dataset.repoId=r.id;o.dataset.projectCode=pname(p.id,p.name)
  o.dataset.projectDescription=p.description||'';o.title=projectFullLabel(p)+' / '+r.name+(aliasOf(p.id)?'\n原始名稱：'+p.name:'')
  return o
}
/** Favourite projects first, then by name (the same order the list uses for its groups). */
function orderedProjects(){const fav=new Set(prefs.favorites);return [...projects.filter(p=>fav.has(p.id)),...projects.filter(p=>!fav.has(p.id))]}
/** Projects of the range arrived: chosen ids that no longer exist (or left the range) are dropped safely. */
function fillProjects(){
  const gone=projectsReady?prefs.projects.filter(id=>!projects.some(p=>p.id===id)):[]
  if(gone.length){prefs.projects=prefs.projects.filter(id=>!gone.includes(id));if(prefs.projects.length)prefs.repos=prefs.repos.filter(x=>prefs.projects.includes(x.split('/')[0]));else prefs.repos=prefs.repos.filter(x=>!gone.includes(x.split('/')[0]));savePrefs();schedule(true)}
  fillContext();updateFavorite()
  if(!reposLoaded)loadRepos();else fillRepos()
}
const oneProject=()=>prefs.projects.length===1?prefs.projects[0]:''
function updateFavorite(){
  const p=oneProject(),many=prefs.projects.length>1,on=!!p&&prefs.favorites.includes(p),b=$('favorite')
  // Several projects: the star stays visible but inactive (aria-disabled keeps its hover hint and focus).
  b.disabled=!p&&!many;b.classList.toggle('is-disabled',many);if(many)b.setAttribute('aria-disabled','true');else b.removeAttribute('aria-disabled')
  b.textContent=on?'★':'☆';b.setAttribute('aria-pressed',String(on))
  b.title=many?'已選取 '+prefs.projects.length+' 個專案：收藏只適用於單一專案，請只選一個專案再收藏或取消收藏':on?'取消收藏此專案':'收藏此專案（排在最前）'
  b.setAttribute('aria-label',b.title)
}
/** Repositories of every project in one collection-level call (grouped by project); the chosen projects narrow the options. */
async function loadRepos(force=false){
  const seq=++repoSeq,range=prefs.range
  try{const r=await bridge.request('meta.repos',{project:'',force,range});if(seq!==repoSeq||range!==prefs.range)return;repos=r.repos||[];reposLoaded=true;fillRepos()}catch{}
}
function updateRepoTitle(){syncPickers()}
function fillRepos(){
  const sel=$('repo'),frag=document.createDocumentFragment(),chosen=prefs.projects
  const visible=chosen.length?repos.filter(r=>chosen.includes(r.projectId)):repos
  // One group per project, so same-named repositories are never confused.
  const by=new Map();for(const r of visible){if(!by.has(r.projectId))by.set(r.projectId,[]);by.get(r.projectId).push(r)}
  const known=orderedProjects().filter(p=>by.has(p.id)),unknown=[...by.keys()].filter(id=>!projects.some(p=>p.id===id))
  for(const p of [...known,...unknown.map(id=>({id,name:'（專案 '+id.slice(0,8)+'）',description:''}))]){
    const g=document.createElement('optgroup');g.label=(prefs.favorites.includes(p.id)?'★ ':'')+projectFullLabel(p)
    g.dataset.projectId=p.id;g.dataset.projectCode=pname(p.id,p.name);g.dataset.projectDescription=p.description||'';g.title=projectHover(p)
    for(const r of by.get(p.id))g.append(repoOption(r,p))
    frag.append(g)
  }
  const listed=new Set(visible.map(r=>r.projectId+'/'+r.id)),missing=prefs.repos.filter(x=>!listed.has(x))
  if(missing.length&&reposLoaded){prefs.repos=prefs.repos.filter(x=>listed.has(x));savePrefs();schedule(true)}
  else if(missing.length){const g=document.createElement('optgroup');g.label='讀取中';for(const x of missing){const o=new Option('（讀取中…）',x);o.dataset.projectId=x.split('/')[0];o.dataset.repoId=x.split('/')[1];g.append(o)}frag.append(g)}
  sel.replaceChildren(frag)
  for(const o of sel.options)o.selected=prefs.repos.includes(o.value)
  sel.disabled=false;sel.classList.toggle('set',!!prefs.repos.length);updateRepoTitle()
}
/** Chosen projects (an empty set: the whole query range). Repositories of projects no longer chosen are dropped. */
function setProjects(list){
  list=idSet(list)
  if(sameSet(list,prefs.projects)){fillContext();return}
  prefs.projects=list
  if(list.length)prefs.repos=prefs.repos.filter(x=>list.includes(x.split('/')[0]))
  savePrefs();fillContext();fillRepos();updateFavorite();schedule(true)
}
$('repo').onchange=()=>{
  let next=repoSet([...$('repo').selectedOptions].map(o=>o.value))
  // Every listed repository chosen means no repository condition (same result, one less filter).
  const listed=[...$('repo').options].filter(o=>o.dataset.repoId&&o.textContent!=='（讀取中…）')
  if(reposLoaded&&listed.length>1&&next.length===listed.length)next=[]
  if(sameSet(next,prefs.repos)){fillRepos();return}
  prefs.repos=next;savePrefs();fillRepos();schedule(true)
}
$('favorite').onclick=()=>{const b=$('favorite');if(prefs.projects.length>1){toast(b.title);return}const p=oneProject();if(!p)return;prefs.favorites=prefs.favorites.includes(p)?prefs.favorites.filter(x=>x!==p):[...prefs.favorites,p];savePrefs();fillProjects();loadPage()}

// ---- Creators: identity ids, never names (people with the same name stay apart). ------------------------
const personText=p=>!p.id?ALL.name:people.some(o=>o.id!==p.id&&o.name===p.name)?p.name+'（'+p.account+'）':p.name
function fillPeople(){
  const select=$('creator'),frag=document.createDocumentFragment()
  for(const p of people){const o=new Option(personText(p),p.id);o.title=p.account||p.name;frag.append(o)}
  for(const id of selectedCreators)if(!people.some(p=>p.id===id))frag.append(new Option(creatorLabels.get(id)||'目前選取的建立者',id))
  select.replaceChildren(frag)
  for(const o of select.options)o.selected=selectedCreators.includes(o.value)
  select.classList.toggle('set',!!selectedCreators.length);syncPickers()
}
async function loadPeople(){
  peopleState='loading';$('peopleStatus').textContent='正在讀取 PR 建立者（含歷史 PR）…'
  const requestedRange=prefs.range
  try{const r=await bridge.request('people.list',{range:requestedRange},{timeoutMs:120000});if(requestedRange!==prefs.range)return;people=r.people||[];peopleState=r.state==='complete'?'complete':'none';$('peopleStatus').textContent='建立者 '+people.length+' 位'+(r.state==='complete'?'':'（名單未完整）');fillPeople()}
  catch(e){peopleState='none';$('peopleStatus').textContent='建立者名單未更新：'+e.message}
}
function closePeople(){pickers.get('creator')?.close()}
$('creator').onchange=()=>{
  const chosen=[...$('creator').selectedOptions];for(const o of chosen)if(o.textContent!=='目前選取的建立者')creatorLabels.set(o.value,o.textContent)
  let next=idSet(chosen.map(o=>o.value))
  if(peopleState==='complete'&&people.length>1&&next.length===people.length)next=[]
  if(sameSet(next,selectedCreators)){fillPeople();return}
  selectedCreators=next;fillPeople();schedule(true)
}

// ---- PR status: a set; none (or every status) is "全部狀態", the default is 作用中. ---------------------------
const defaultStatus=()=>prefs.statuses.length===1&&prefs.statuses[0]==='active'
function fillStatus(){for(const o of $('status').options)o.selected=prefs.statuses.length?prefs.statuses.includes(o.value):o.value==='all';$('status').classList.toggle('set',!defaultStatus());syncPickers()}
function setStatuses(list){const next=normalizeStatuses(list);if(sameSet(next,prefs.statuses)){fillStatus();return}prefs.statuses=next;savePrefs();fillStatus();schedule(true)}
$('status').onchange=()=>{const v=[...$('status').selectedOptions].map(o=>o.value);setStatuses(v.includes('all')?[]:v)}

// ---- Filters and toolbar ---------------------------------------------------------------------
/** All four primary filters are visible; clear appears only for a non-default query. */
function updateFilterState(){
  const any=!!(prefs.range!=='all'||prefs.repos.length||$('search').value.trim()||prefs.projects.length||selectedCreators.length||scope!=='all'||!defaultStatus())
  $('clearFilters').hidden=!any
  // A field that narrows the list is marked, so an active filter is never mistaken for the default.
  $('search').classList.toggle('set',!!$('search').value.trim());$('context').classList.toggle('set',prefs.range!=='all'||!!prefs.projects.length)
  $('repo').classList.toggle('set',!!prefs.repos.length);$('status').classList.toggle('set',!defaultStatus())
  $('creator').classList.toggle('set',!!selectedCreators.length);syncPickers()
}
$('search').oninput=()=>{if(!clock.composing)schedule()}
$('search').addEventListener('compositionstart',()=>{clock.compositionStart();pending()})
$('search').addEventListener('compositionend',()=>{clock.compositionEnd();pending()})
$('search').onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing&&!clock.composing){e.preventDefault();schedule(true)}else if(e.key==='Escape'&&$('search').value){e.preventDefault();$('search').value='';schedule(true)}}
function setScope(next){scope=next;for(const x of $('stats').querySelectorAll('button'))x.setAttribute('aria-pressed',String(x.dataset.scope===next))}
$('stats').onclick=e=>{const b=e.target.closest('[data-scope]');if(!b)return;setScope(b.dataset.scope);schedule(true)}
$('refresh').onclick=()=>{schedule(true,true);loadProjects(true);loadRepos(true);loadBots()}
$('retry').onclick=()=>schedule(true,true)
$('allStates').onclick=()=>setStatuses([])
$('clearFilters').onclick=()=>{
  const resetRange=prefs.range!=='all'
  for(const picker of pickers.values())picker.close()
  $('search').value='';prefs.statuses=['active'];prefs.projects=[];prefs.repos=[];prefs.repoByProject={};selectedCreators=[];savePrefs()
  setScope('all');fillStatus();fillPeople();fillContext();updateFavorite()
  if(resetRange){prefs.range='all';rangeChanged();$('search').focus();return}
  if(!reposLoaded)loadRepos();else fillRepos()
  schedule(true);$('search').focus()
}
// Group menu: grouping mode, expand all, collapse all.
function paintGroupMenu(){for(const b of $('groupMenu').querySelectorAll('[data-group]'))b.setAttribute('aria-checked',String(b.dataset.group===prefs.groupMode));$('groupLabel').textContent=GROUP_LABEL[prefs.groupMode]}
function setMenu(open){$('groupMenu').hidden=!open;$('groupBtn').setAttribute('aria-expanded',String(open));if(open)($('groupMenu').querySelector('[aria-checked=true]')||$('groupMenu').querySelector('button')).focus()}
$('groupBtn').onclick=()=>setMenu($('groupMenu').hidden)
$('groupMenu').onkeydown=e=>{
  const items=[...$('groupMenu').querySelectorAll('button:not(:disabled)')],i=items.indexOf(document.activeElement)
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();items[(i+(e.key==='ArrowDown'?1:-1)+items.length)%items.length]?.focus()}
  else if(e.key==='Escape'||e.key==='Tab'){if(e.key==='Escape')e.preventDefault();setMenu(false);if(e.key==='Escape')$('groupBtn').focus()}
}
$('groupMenu').onclick=e=>{
  const b=e.target.closest('button');if(!b)return
  if(b.dataset.group){prefs.groupMode=b.dataset.group;savePrefs();paintGroupMenu();paintGroupSort();page=0;activityFollows();loadPage()}
  else if(b.id==='expandAll'){collapsed.clear();saveCollapsed();loadPage()}
  else if(b.id==='collapseAll'){if(!lastPage)return;for(const k of lastPage.groupKeys)collapsed.add(k);saveCollapsed();loadPage()}
  setMenu(false);$('groupBtn').focus()
}
document.addEventListener('pointerdown',e=>{
  if(!$('people').hidden&&!$('combo').contains(e.target))closePeople()
  if(!$('groupMenu').hidden&&!e.target.closest('.menuwrap'))setMenu(false)
})
$('sort').onchange=()=>{prefs.sort=$('sort').value;savePrefs();page=0;activityFollows();loadPage()}
/** Starts or stops the activity readings when a sort that needs them is chosen or left. */
function activityFollows(){if(activityWanted())sortByActivity(true);else cancelActivity()}
// v0.8.2 group sort: apart from the PR sort; hidden for the mixed list. An automatic group sort only pauses the drag:
// the saved custom order (layout) is never written here, so choosing 自訂排序 again brings it back as it was.
function paintGroupSort(){
  const grouped=prefs.groupMode!=='none',auto=groupAuto()
  $('groupSortField').hidden=!grouped
  $('groupSortHint').hidden=!auto
  if($('groupSort').value!==prefs.groupSort){$('groupSort').value=prefs.groupSort;pickers.get('groupSort')?.sync()}
}
function setGroupSort(value){
  const next=groupSortOf(value);if(next===prefs.groupSort)return
  prefs.groupSort=next;savePrefs();paintGroupSort();page=0;activityFollows();loadPage()
}
$('groupSort').onchange=()=>setGroupSort($('groupSort').value)
$('groupSortCustom').onclick=()=>{setGroupSort('custom');$('groupSortSearch')?.focus()}
$('activityRetry').onclick=()=>{activityTried.clear();sortByActivity(true)}
$('pageSize').onchange=()=>{prefs.pageSize=Number($('pageSize').value);savePrefs();page=0;loadPage()}
$('viewMode').onclick=e=>{const b=e.target.closest('[data-view]');if(!b)return;prefs.viewMode=b.dataset.view;savePrefs();for(const x of $('viewMode').querySelectorAll('button'))x.setAttribute('aria-pressed',String(x===b));$('rows').replaceChildren();if(lastPage)renderPage(lastPage)}
// Paging keeps the clicked pager where it was on screen, so the view does not jump.
function scrollerOf(el){for(let p=el.parentElement;p&&p!==document.body&&p!==document.documentElement;p=p.parentElement){const o=getComputedStyle(p).overflowY;if((o==='auto'||o==='scroll')&&p.scrollHeight>p.clientHeight)return p}return null}
function keepOnScreen(el){const top=el.getBoundingClientRect().top;return()=>{if(!el.isConnected)return;const d=el.getBoundingClientRect().top-top;if(Math.abs(d)<1)return;const s=scrollerOf(el);if(s)s.scrollTop+=d;else window.scrollBy(0,d)}}
$('listPane').addEventListener('click',e=>{const b=e.target.closest('[data-page]');if(!b||!lastPage)return;const restore=keepOnScreen(b.closest('.pager')||b);page=Math.max(0,page+(b.dataset.page==='next'?1:-1));loadPage().then(restore)})
$('closeDetail').onclick=closeDetail
/** Wide panels only (>=980px): PR details beside the list, or details alone. Narrow panels always show details alone. */
function applyDetailLayout(){const full=prefs.detailLayout==='full',b=$('detailLayoutBtn');$('layout').classList.toggle('detail-full',full);b.textContent=full?'並排顯示':'只看詳情';b.title=full?'寬度足夠時，清單與 PR 詳情左右並排':'寬度足夠時，隱藏清單、只顯示 PR 詳情（按「返回清單」回到清單）';b.setAttribute('aria-pressed',String(full))}
$('detailLayoutBtn').onclick=()=>{prefs.detailLayout=prefs.detailLayout==='full'?'split':'full';applyDetailLayout();savePrefs();$('detailLayoutBtn').focus()}
$('detailRefresh').onclick=refreshDetail
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'&&managementPage){closeManagement();return}
  if(managementPage||!$('onboarding').hidden)return
  const typing=/^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName||'')
  if(e.key==='/'&&!typing){e.preventDefault();$('search').focus();$('search').select()}
  else if(e.key==='Escape'&&!typing&&!$('detail').hidden&&$('groupMenu').hidden)closeDetail()
})
// Management pages keep the PR DOM and query state mounted.
const DRAWERS={botPanel:'botChip',settingsPanel:'settingsBtn',helpPanel:'helpBtn',linksPanel:'settingsBtn',soulPanel:'settingsBtn',whatsNewPanel:'settingsBtn'}
let managementPage='',returnFocus=null,returnScroll=0
const mainNodes=[...$('app').children].filter(el=>!['HEADER','SCRIPT'].includes(el.tagName)&&!['management','updateBanner','onboarding','skillAsk','botPanel','settingsPanel','helpPanel','linksPanel','soulPanel','whatsNewPanel'].includes(el.id))
for(const id of Object.keys(DRAWERS)){$('managementBody').append($(id));$(id).open=false}
function showManagement(id){
  if(!connectionConfigured&&id!=='whatsNewPanel'){openWizard(1);return}
  activeWorkspace?.close()
  if(!managementPage){returnFocus=document.activeElement;returnScroll=window.scrollY}
  managementPage=id;$('onboarding').hidden=true;$('management').hidden=false
  for(const el of mainNodes){el.classList.add('page-hidden')}
  for(const key of Object.keys(DRAWERS)){$(key).hidden=key!==id;$(key).open=key===id;$(DRAWERS[key]).setAttribute('aria-expanded',String(key===id))}
  $('settingsBtn').setAttribute('aria-expanded',String(id!=='helpPanel'))
  $('pageTitle').textContent=id==='helpPanel'?'使用說明':'設定';$('pageTitle').setAttribute('aria-label',{settingsPanel:'設定：一般設定',botPanel:'設定：審核 Bot',linksPanel:'設定：專案關聯',soulPanel:'設定：Soul 範本',helpPanel:'使用說明',whatsNewPanel:'設定：更新紀錄'}[id])
  $('settingsNav').hidden=id==='helpPanel'
  for(const b of $('settingsNav').querySelectorAll('button'))b.setAttribute('aria-current',String(b.dataset.settings===id))
  $('pageTitle').focus();window.scrollTo(0,0)
  if(id==='linksPanel')loadLinks()
  if(id==='soulPanel')loadSoul()
  if(id==='settingsPanel'){renderPrefsSummary();paintConnState()}
  if(id==='botPanel'){paintBotState();loadRouting();if(!inv.projects&&!inv.loading)loadInventory();renderRouting()}
}
function closeManagement(){
  for(const id of Object.keys(DRAWERS)){$(id).open=false;$(DRAWERS[id]).setAttribute('aria-expanded','false')}
  $('management').hidden=true;managementPage=''
  for(const el of mainNodes)el.classList.remove('page-hidden')
  if(returnFocus&&returnFocus!==document.body)returnFocus.focus();else $('helpBtn').focus();window.scrollTo(0,returnScroll)
}
$('pageBack').onclick=closeManagement
for(const b of document.querySelectorAll('[data-settings]'))b.onclick=()=>showManagement(b.dataset.settings)
for(const [id,toggle] of Object.entries(DRAWERS))if(id!=='linksPanel'&&id!=='soulPanel'&&id!=='whatsNewPanel')$(toggle).onclick=()=>{if(managementPage===id){closeManagement();return}const fresh=!managementPage;showManagement(id);if(fresh)returnFocus=$(toggle)}
for(const b of document.querySelectorAll('[data-close]'))b.onclick=closeManagement
document.addEventListener('keydown',e=>{
  if(!$('updateBanner').hidden){if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();$('dismissUpdate').click()}else if(e.key==='Tab')trapFocus(e,$('updateBanner'));return}
  if(!$('newRead').hidden){if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();if(!newRead?.busy)closeNewRead()}else if(e.key==='Tab')trapFocus(e,$('newRead'));return}
  if(!$('skillAsk').hidden){if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();if(!skillAsk?.busy)$('skillAskCancel').click()}else if(e.key==='Tab')trapFocus(e,$('skillAsk'));return}
  if(!$('onboarding').hidden){
    if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();if(!$('wzBrowser').hidden){closeFolderBrowser('wz');$('wzBrowse').focus();return}$('dismissIntro').click();return}
    if(e.key==='Tab'){const buttons=[...$('onboarding').querySelectorAll('button,input,select')].filter(b=>!b.hidden&&!b.disabled&&!b.closest('[hidden]')&&!(b.type==='radio'&&!b.checked&&document.querySelector('input[name='+b.name+']:checked'))),first=buttons[0],last=buttons.at(-1);if(e.shiftKey&&(!buttons.includes(document.activeElement)||document.activeElement===first)){e.preventDefault();last.focus()}else if(!e.shiftKey&&(!buttons.includes(document.activeElement)||document.activeElement===last)){e.preventDefault();first.focus()}}
    return
  }
  if(e.key==='Escape'&&managementPage){e.preventDefault();e.stopImmediatePropagation();closeManagement()}
},true)
/**
 * The context field: one query range (single choice) or TFS projects of that range (several). The two never combine
 * into a contradiction: choosing a range clears the projects; choosing projects leaves the range only as their source.
 */
function projectOption(p){const o=new Option(projectLabel(p),'project:'+p.id);o.title=projectHover(p);o.dataset.code=pname(p.id,p.name);return o}
function fillContext(){
  const sel=$('context'),fav=new Set(prefs.favorites),frag=document.createDocumentFragment()
  for(const [value,label] of Object.entries(RANGE_LABEL)){const o=new Option(label,'range:'+value);o.disabled=$('queryRange').querySelector('option[value="'+value+'"]')?.disabled||false;frag.append(o)}
  const favs=projects.filter(p=>fav.has(p.id))
  if(favs.length){const g=node('optgroup');g.label='★ 收藏';for(const p of favs)g.append(projectOption(p));frag.append(g)}
  const g=node('optgroup');g.label='所有專案';for(const p of projects)if(!fav.has(p.id))g.append(projectOption(p))
  for(const id of prefs.projects)if(!projects.some(p=>p.id===id)){const o=new Option('（讀取中…）','project:'+id);o.dataset.code='（讀取中…）';g.append(o)}
  frag.append(g)
  sel.replaceChildren(frag)
  const chosen=new Set(prefs.projects.map(id=>'project:'+id))
  for(const o of sel.options)o.selected=chosen.size?chosen.has(o.value):o.value==='range:'+prefs.range
  sel.classList.toggle('set',prefs.range!=='all'||!!prefs.projects.length);syncPickers()
}
$('context').onchange=()=>{
  const sel=[...$('context').selectedOptions].map(o=>o.value),range=sel.find(v=>v.startsWith('range:'))
  let chosen=sel.filter(v=>v.startsWith('project:')).map(v=>v.slice(8))
  if(!chosen.length&&range&&range.slice(6)!==prefs.range){prefs.range=range.slice(6);rangeChanged();return}
  // Every project of the range chosen is the range itself.
  if(projectsReady&&projects.length>1&&chosen.length===projects.length&&chosen.every(id=>projects.some(p=>p.id===id)))chosen=[]
  setProjects(chosen)
}
// v0.8.6: the two-tone stripes follow the visible rows, so filtering never puts two rows of one tone together.
$('linksSearch').oninput=()=>{const q=$('linksSearch').value.trim().toLocaleLowerCase();let shown=0;for(const row of $('linksRows').children){row.hidden=!row.textContent.toLocaleLowerCase().includes(q);if(!row.hidden)row.classList.toggle('alt',shown++%2===1)}}

// ---- Drag to reorder (v0.5.3) -------------------------------------------------------------------------------------
// A drag starts only from a header's grip and only after the pointer moves a few pixels, so clicking a header (or the
// grip) still just expands or collapses. While dragging, live list updates wait and are drawn at the drop. Only the
// order of the items shown changes: the worker refills the places they held in the complete order (layoutStore.move).
let drag=null
const groupOrderable=g=>prefs.groupMode!=='none'&&!g.combined&&(g.level==='project'||g.level==='repo'&&prefs.groupMode==='tree')
/** Only the custom group sort can be dragged; an automatic one shows a grey lock where the grip was. */
const groupMovable=g=>groupOrderable(g)&&prefs.groupSort==='custom'
const groupLocked=g=>groupOrderable(g)&&prefs.groupSort!=='custom'
const LOCK_TIP='自動排序中，請切換回自訂排序後再調整順序。'
/** The page's movable blocks of the same kind as `g` (a project, or a repository of the same project), each a header with the rows under it. */
function listBlocks(g){
  const container=prefs.viewMode==='table'?$('rows').querySelector('tbody'):$('rows')
  const blocks=[];let cur=null
  for(const el of container?.children||[]){
    const lv=el.dataset.glevel
    if(lv==='project'||lv==='combined'){cur=g.level==='project'&&lv==='project'?{id:el.dataset.gid,els:[el],label:el.dataset.gname}:null;if(cur)blocks.push(cur);continue}
    if(lv==='repo'&&g.level==='repo'){cur=el.dataset.gpid===g.projectId?{id:el.dataset.gid,els:[el],label:el.dataset.gname}:null;if(cur)blocks.push(cur);continue}
    if(cur)cur.els.push(el)
  }
  return blocks
}
/** Rows of a management list, one block per item. */
const itemBlocks=list=>[...list.children].filter(li=>li.dataset.id).map(li=>({id:li.dataset.id,els:[li],label:li.dataset.label||''}))
/**
 * Pointer drag from `e.currentTarget` (a grip). `o`: {id, label, blocks(), box(), drop(ids)}. v0.5.4 live reorder: the
 * block follows the pointer (lifted, with a shadow) and the other blocks slide out of its way as it passes them, so the
 * list always shows the order it will get. On release the block settles into its place; Escape slides everything back.
 * Positions are measured once at the start (transforms never change layout), so the target follows the pointer over
 * the blocks' original middles and the result is the same with or without motion.
 */
const reducedMotion=()=>typeof matchMedia!=='function'||matchMedia('(prefers-reduced-motion: reduce)').matches
const DRAG_MS=180
function beginDrag(e,o){
  if(e.button!==0||drag)return
  e.preventDefault();e.stopPropagation()
  const grip=e.currentTarget,x0=e.clientX,y0=e.clientY,st={pending:null,started:false,index:-1,from:-1,blocks:[]}
  drag=st
  try{grip.setPointerCapture(e.pointerId)}catch{}
  let raf=0,y=y0,done=false,rects=[],scroller=null,scroll0=0,span=0,target=-1,box0=null
  const scrollPos=()=>scroller?scroller.scrollTop:window.scrollY||0
  const rectOf=b=>{const first=b.els[0].getBoundingClientRect(),last=b.els[b.els.length-1].getBoundingClientRect(),next=b.els[1]?.getBoundingClientRect();return {top:next?Math.min(first.top,next.top-first.height):first.top,bottom:Math.max(first.bottom,last.bottom)}}
  const setShift=(b,px)=>{for(const el of b.els)el.style.transform=px?'translateY('+px+'px)':''}
  const start=()=>{
    st.blocks=o.blocks();st.from=st.blocks.findIndex(b=>b.id===o.id)
    if(st.from<0||st.blocks.length<2){finish(false);return false}
    st.started=true;document.body.classList.add('dragging')
    scroller=scrollerOf(st.blocks[0].els[0]);scroll0=scrollPos();rects=st.blocks.map(rectOf);box0=o.box()
    const f=st.from,r=rects[f],gap=f+1<rects.length?rects[f+1].top-r.bottom:f>0?r.top-rects[f-1].bottom:0
    span=r.bottom-r.top+Math.max(0,gap);target=f
    const motion=!reducedMotion()
    st.blocks[f].els[0].classList.add('drag-lead')
    st.blocks.forEach((b,i)=>{for(const el of b.els){el.classList.add(i===f?'drag-src':'drag-shift');if(i!==f&&motion)el.style.transition='transform '+DRAG_MS+'ms cubic-bezier(.2,.7,.3,1)'}})
    box0.classList.add('drag-box')
    return true
  }
  const place=()=>{
    const ds=scrollPos()-scroll0,f=st.from
    // The block under the pointer: compared with the others' original middles (in the current scroll position).
    let t=0;rects.forEach((r,i)=>{if(i!==f&&(r.top+r.bottom)/2-ds<y)t++})
    if(t!==target){target=t;st.blocks.forEach((b,i)=>{if(i===f)return;setShift(b,f<i&&i<=t?-span:t<=i&&i<f?span:0)})}
    st.index=t>f?t+1:t
    setShift(st.blocks[f],y-y0+ds)
  }
  const scroll=()=>{
    raf=0;if(!st.started||done)return
    const edge=40,h=window.innerHeight,d=y<edge?-Math.ceil((edge-y)/3):y>h-edge?Math.ceil((y-h+edge)/3):0
    if(d){if(scroller)scroller.scrollTop+=d;else window.scrollBy(0,d);place();raf=setTimeout(scroll,16)}
  }
  const onMove=ev=>{
    if(ev.pointerId!==e.pointerId)return
    y=ev.clientY
    if(!st.started){if(Math.hypot(ev.clientX-x0,y-y0)<4)return;if(!start())return}
    ev.preventDefault();place();if(!raf)raf=setTimeout(scroll,16)
  }
  const clean=()=>{for(const b of st.blocks)for(const el of b.els){el.classList.remove('drag-src','drag-shift','drag-settle','drag-lead');el.style.transform='';el.style.transition=''};box0?.classList.remove('drag-box')}
  const finish=commit=>{
    if(done)return
    done=true
    grip.removeEventListener('pointermove',onMove);grip.removeEventListener('pointerup',onUp);grip.removeEventListener('pointercancel',onCancel);grip.removeEventListener('lostpointercapture',onCancel);document.removeEventListener('keydown',onKey,true)
    try{grip.releasePointerCapture(e.pointerId)}catch{}
    clearTimeout(raf);document.body.classList.remove('dragging')
    if(drag===st)drag=null
    const ids=commit&&st.started?dropOrder(st.blocks.map(b=>b.id),st.from,st.index):null
    const motion=st.started&&!reducedMotion()
    const after=()=>{clean();if(st.pending){const pg=st.pending;st.pending=null;renderPage(pg)}if(ids)o.drop(ids)}
    if(!st.started){after();return}
    const src=st.blocks[st.from]
    if(!ids){
      // Cancelled or dropped in place: everything slides back.
      if(!motion){after();return}
      drag=st;for(const b of st.blocks)for(const el of b.els){el.style.transition='transform '+DRAG_MS+'ms cubic-bezier(.2,.7,.3,1)';el.style.transform=''}
      setTimeout(()=>{if(drag===st)drag=null;after()},DRAG_MS);return
    }
    // Settle: the others already stand where the new order puts them; move the DOM, then glide the dragged block in.
    const before=src.els[0].getBoundingClientRect().top
    for(const b of st.blocks)for(const el of b.els){el.style.transition='none';el.style.transform=''}
    const tgt=st.blocks[st.index]
    if(tgt)tgt.els[0].before(...src.els);else st.blocks[st.blocks.length-1].els.at(-1).after(...src.els)
    if(!motion){after();return}
    const delta=before-src.els[0].getBoundingClientRect().top
    if(Math.abs(delta)<1){after();return}
    drag=st;setShift(src,delta);src.els[0].getBoundingClientRect()
    for(const el of src.els){el.classList.add('drag-settle');el.style.transition='transform '+DRAG_MS+'ms cubic-bezier(.2,.7,.3,1)';el.style.transform=''}
    setTimeout(()=>{if(drag===st)drag=null;after()},DRAG_MS)
  }
  const onUp=ev=>{if(ev.pointerId===e.pointerId)finish(true)}
  const onCancel=()=>finish(false)
  const onKey=ev=>{if(ev.key==='Escape'){ev.preventDefault();ev.stopPropagation();finish(false)}}
  grip.addEventListener('pointermove',onMove);grip.addEventListener('pointerup',onUp);grip.addEventListener('pointercancel',onCancel);grip.addEventListener('lostpointercapture',onCancel);document.addEventListener('keydown',onKey,true)
}
/** Saves a new order of the shown items; on failure the list is drawn again from the saved order. */
async function saveOrder(kind,projectId,ids){
  lmNote=''
  try{applyLayout(await bridge.request('layout.move',{kind,projectId,visible:ids,pinned:prefs.favorites}))}
  catch(e){toast('順序未儲存：'+(e.message||'未知錯誤'));if(lastPage)loadPage();renderLayoutManager(true)}
}
const groupKind=g=>g.level==='repo'?'repo':'project',groupId=g=>g.level==='repo'?g.repoId:g.projectId
function startGroupDrag(e,el,g){if(!groupMovable(g))return;beginDrag(e,{id:groupId(g),label:el.dataset.gname||g.label,blocks:()=>listBlocks(g),box:()=>$('rows'),drop:ids=>saveOrder(groupKind(g),g.projectId,ids)})}
/** Alt+↑／↓ on a header: one place up or down among the shown headers of its kind. */
function keyMoveGroup(el,g,step){
  if(!groupMovable(g))return
  const ids=listBlocks(g).map(b=>b.id),from=ids.indexOf(groupId(g)),to=from+step
  if(from<0||to<0||to>=ids.length)return
  saveOrder(groupKind(g),g.projectId,moveItem(ids,from,to)).then(()=>loadPage()).then(()=>{const k='g:'+g.key,own=[...$('rows').querySelectorAll('[data-key]')].find(x=>x.dataset.key===k);(own?.classList.contains('group')?own:own?.querySelector('.group'))?.focus()})
}

// ---- Project and repository management (settings) ------------------------------------------------------------------
// Every project and repository the account can read (TFS project/repository APIs, not the PR list), with aliases and
// the complete order. A failed read keeps the last list and every stored alias and order.
const inv={projects:null,repos:null,error:'',loading:false,seq:0}
const lmOpen=new Set()
let lmDirty=false,lmNote=''
const lmVisible=()=>managementPage==='settingsPanel'&&$('layoutSection').open
async function loadInventory(force=false){
  const seq=++inv.seq;inv.loading=true;lmNote='';renderLayoutStatus()
  try{
    const r=await bridge.request('layout.inventory',{force},{timeoutMs:120000});if(seq!==inv.seq)return
    if(r.projects)inv.projects=r.projects;if(r.repos)inv.repos=r.repos
    inv.error=r.error||'';applyLayout(r.layout)
  }catch(e){if(seq===inv.seq)inv.error=e.message||'讀取失敗'}
  finally{if(seq===inv.seq){inv.loading=false;renderLayoutManager(true);renderRouting()}}
}
function renderLayoutStatus(){
  const n=inv.projects?.length
  $('layoutStatus').textContent=inv.loading?'正在讀取 TFS 專案與存放庫…':lmNote?lmNote:inv.error?(inv.projects?'無法更新清單（保留既有別名與排序）：':'無法讀取專案清單（既有別名與排序不受影響）：')+inv.error:n!=null?n+' 個專案 · '+(layout.projects.length||Object.keys(layout.repos).length?'自訂順序':'預設順序（收藏優先，再依名稱）'):''
  $('layoutReset').disabled=!(layout.projects.length||Object.keys(layout.repos).length)
}
/** Projects and repositories the current list result holds (any page); null while unknown. */
function presentSets(){
  const pg=lastPage;if(!pg?.present||!summary||summary.state==='loading')return null
  return {p:new Set(pg.present.projects),r:new Set(pg.present.repos)}
}
const lmProjects=()=>orderByLayout(inv.projects||[],layout.projects,{pinned:prefs.favorites})
const lmRepos=pid=>orderByLayout((inv.repos||[]).filter(r=>r.projectId===pid),layout.repos[pid]||[])
function moveButtons(ids,index,save,what){
  const up=iconBtn('arrow-down','上移'+what,'small lm-up'),down=iconBtn('arrow-down','下移'+what,'small')
  up.disabled=index<=0;down.disabled=index>=ids.length-1
  up.onclick=()=>save(moveItem(ids,index,index-1),up);down.onclick=()=>save(moveItem(ids,index,index+1),down)
  return [up,down]
}
function renderLayoutManager(force=false){
  if(!$('layoutList'))return
  renderLayoutStatus()
  if(!lmVisible()){lmDirty=true;return}
  // Typing an alias is never interrupted by a redraw; it is drawn when the field is left.
  if(!force&&$('layoutList').contains(document.activeElement)&&document.activeElement.tagName==='INPUT'){lmDirty=true;return}
  lmDirty=false
  const list=$('layoutList'),focusKey=document.activeElement?.dataset?.focus,present=presentSets()
  const ps=lmProjects(),ids=ps.map(p=>p.id)
  const saveProjects=(next,b)=>saveOrder('project','',next).then(()=>{if(b)list.querySelector('[data-focus="'+b.dataset.focus+'"]')?.focus()})
  const frag=document.createDocumentFragment()
  ps.forEach((p,i)=>{
    const li=node('li',undefined,'lm-item lm-proj');li.dataset.id=p.id;li.dataset.label=pname(p.id,p.name)
    const row=node('div',undefined,'lm-row'),open=lmOpen.has(p.id)
    const grip=node('span',undefined,'grip');grip.title='拖拉調整專案順序';grip.setAttribute('aria-hidden','true')
    grip.onpointerdown=e=>beginDrag(e,{id:p.id,label:li.dataset.label,blocks:()=>itemBlocks(list),box:()=>list,drop:next=>saveOrder('project','',next)})
    const exp=btn('','icon small lm-exp');exp.append(chevron());exp.setAttribute('aria-expanded',String(open));exp.setAttribute('aria-label',(open?'收合':'展開')+' '+li.dataset.label+' 的存放庫');exp.title=exp.getAttribute('aria-label');exp.dataset.focus='x:'+p.id
    exp.onclick=()=>{if(lmOpen.has(p.id))lmOpen.delete(p.id);else lmOpen.add(p.id);renderLayoutManager(true);list.querySelector('[data-focus="x:'+p.id+'"]')?.focus()}
    const name=node('span',undefined,'lm-name');name.title=ptitle(p.id,p.name)+(p.description&&p.description!==p.name?'\n'+p.description:'')
    // Line 1: name (alias), original name, visibility; line 2: description, so a long description never squeezes the name.
    const line=node('span',undefined,'lm-line');line.append(node('span',pname(p.id,p.name),'lm-title'))
    if(aliasOf(p.id))line.append(node('span',p.name,'lm-orig'))
    if(present&&!present.p.has(p.id))line.append(node('span','目前清單未顯示','lm-hidden'))
    name.append(line)
    if(p.description&&p.description!==p.name)name.append(node('span',p.description,'lm-desc'))
    const alias=node('input',undefined,'lm-alias');alias.type='text';alias.value=aliasOf(p.id);alias.placeholder='別名';alias.maxLength=60;alias.spellcheck=false;alias.autocomplete='off'
    alias.title='顯示名稱（只影響畫面）；留空顯示原始名稱 '+p.name;alias.setAttribute('aria-label',p.name+' 的別名（留空顯示原始名稱）');alias.dataset.focus='a:'+p.id
    alias.onkeydown=e=>{if(e.isComposing)return;if(e.key==='Enter'){e.preventDefault();alias.blur()}else if(e.key==='Escape'){e.preventDefault();e.stopPropagation();alias.value=aliasOf(p.id);alias.blur()}}
    alias.onchange=async()=>{const v=alias.value;try{applyLayout(await bridge.request('layout.alias',{projectId:p.id,alias:v}))}catch(err){toast('別名未儲存：'+(err.message||'未知錯誤'));alias.value=aliasOf(p.id)}}
    alias.onblur=()=>{if(lmDirty)setTimeout(()=>{if(!list.contains(document.activeElement)||document.activeElement.tagName!=='INPUT')renderLayoutManager()},0)}
    const [up,down]=moveButtons(ids,i,saveProjects,'專案');up.dataset.focus='u:'+p.id;down.dataset.focus='d:'+p.id
    row.append(grip,exp,icon('project','lm-ic'),name,alias,up,down);li.append(row)
    if(open){
      const ul=node('ul',undefined,'lm-repos'),rs=lmRepos(p.id),rids=rs.map(r=>r.id)
      ul.setAttribute('aria-label',li.dataset.label+' 的存放庫')
      const saveRepos=(next,b)=>saveOrder('repo',p.id,next).then(()=>{if(b)list.querySelector('[data-focus="'+b.dataset.focus+'"]')?.focus()})
      if(!inv.repos)ul.append(node('li',inv.loading?'讀取中…':'存放庫清單讀取失敗，請重新整理。','lm-empty'))
      else if(!rs.length)ul.append(node('li','沒有可存取的存放庫','lm-empty'))
      rs.forEach((r,j)=>{
        const rli=node('li',undefined,'lm-item lm-repo');rli.dataset.id=r.id;rli.dataset.label=r.name
        const rrow=node('div',undefined,'lm-row'),rg=node('span',undefined,'grip');rg.title='拖拉調整存放庫順序';rg.setAttribute('aria-hidden','true')
        rg.onpointerdown=e=>beginDrag(e,{id:r.id,label:r.name,blocks:()=>itemBlocks(ul),box:()=>ul,drop:next=>saveOrder('repo',p.id,next)})
        const rn=node('span',undefined,'lm-name');rn.title=ptitle(p.id,p.name)+' / '+r.name;rn.append(node('span',r.name,'lm-title'))
        if(present&&!present.r.has(p.id+'/'+r.id))rn.append(node('span','目前清單未顯示','lm-hidden'))
        const [ru,rd]=moveButtons(rids,j,saveRepos,'存放庫');ru.dataset.focus='u:'+r.id;rd.dataset.focus='d:'+r.id
        rrow.append(rg,icon('repo','lm-ic'),rn,ru,rd);rli.append(rrow);ul.append(rli)
      })
      li.append(ul)
    }
    frag.append(li)
  })
  if(!ps.length)frag.append(node('li',inv.loading?'讀取中…':inv.error?'目前無法取得專案清單。':'沒有可存取的專案。','lm-empty'))
  list.replaceChildren(frag)
  if(focusKey)list.querySelector('[data-focus="'+focusKey+'"]')?.focus()
}
$('layoutRefresh').onclick=()=>loadInventory(true)
$('layoutReset').onclick=async()=>{
  try{const r=await bridge.request('layout.reset');lmNote='已恢復預設排序（收藏優先，再依名稱）；別名保留。';applyLayout(r);renderLayoutStatus()}
  catch(e){toast('未恢復預設排序：'+(e.message||'未知錯誤'))}
}
$('layoutSection').addEventListener('toggle',()=>{if(lmVisible()){if(!inv.projects&&!inv.loading)loadInventory();else renderLayoutManager(true)}})

// ---- Settings and diagnostics ---------------------------------------------------------------
$('cacheMode').onchange=()=>{prefs.cacheMode=$('cacheMode').value;explainCacheMode();savePrefs();setTimeout(loadDiagnostics,400)}
$('clearCache').onclick=async()=>{let ok=false;try{await bridge.request('cache.clear');ok=true}catch{}$('clearCacheStatus').textContent=ok?'已清除快取（'+fullTime(new Date().toISOString())+'）。':'無法清除快取，請稍後再試。';loadDiagnostics()}
$('resetPrefs').onclick=async()=>{
  prefs=normalizePrefs(null);try{await store.set('prefs',prefs)}catch{}
  collapsed.clear();$('search').value='';setScope('all');selectedCreators=[];fillPeople()
  applyPrefsToControls();applyDetailLayout();explainCacheMode();renderPrefsSummary();fillProjects();$('rows').replaceChildren();schedule(true);loadDiagnostics()
}
// ---- v0.8.4 auto sync and Windows notifications ---------------------------------------------------------------
// Saved in the personal preferences (prefs.autoSync); the worker hears the write and applies it at once (new interval,
// on/off, notification choice). The status comes from the worker (autoSync.status / autoSync.changed).
let autoStatus=null,autoCustomOpen=false
const AUTO_STATE={waiting:'等待下次同步',running:'同步中',backoff:'同步失敗，延長間隔後重試',disabled:'已關閉',stopped:'尚未啟動'}
function paintAutoSync(){
  const a=prefs.autoSync,preset=AUTO_SYNC_PRESETS.includes(a.intervalSec)
  $('autoSyncEnabled').checked=a.enabled;$('notifyEnabled').checked=a.notify;$('notifyScope').value=a.notifyScope
  if(!autoCustomOpen){
    $('autoSyncInterval').value=preset?String(a.intervalSec):'custom';$('autoSyncCustom').hidden=preset
    if(!preset){$('autoSyncMin').value=String(Math.floor(a.intervalSec/60));$('autoSyncSec').value=String(a.intervalSec%60)}
  }
  $('notifyScope').disabled=!a.notify;$('autoSyncSub').classList.toggle('off',!a.enabled);$('notifySub').classList.toggle('off',!a.notify)
  setCardState('autoSyncState',a.enabled?'ok':'none',a.enabled?'每 '+intervalLabel(a.intervalSec)+(a.notify?' · 通知':''):'已關閉')
  syncPickers();renderAutoStatus()
}
function renderAutoStatus(){
  const dl=$('autoSyncStatus');if(!dl)return;dl.replaceChildren()
  const add=(k,v)=>dl.append(node('dt',k),node('dd',v)),a=prefs.autoSync,s=autoStatus
  add('目前同步間隔',a.enabled?intervalLabel(a.intervalSec):'已關閉（不定時查詢 TFS）')
  if(!s){add('同步狀態','讀取中…');return}
  add('同步狀態',(AUTO_STATE[s.state]||s.state)+(s.failures?'（連續失敗 '+s.failures+' 次）':''))
  add('最後成功同步',s.lastSuccessAt?fullTime(s.lastSuccessAt):'尚未成功同步')
  if(s.enabled&&s.nextAt)add('下次同步',fullTime(s.nextAt))
  if(s.lastResult&&!s.lastResult.ok&&!s.lastResult.skipped)add('最後一次結果','失敗：'+(s.lastResult.error||s.lastResult.state))
  const n=s.notify||{}
  add('桌面通知',!a.notify?'已關閉':s.notifyUnavailable?s.notifyUnavailable:(n.last?'最後通知 '+fullTime(n.last.at)+'（'+n.last.count+' 個 PR）':'尚未發送')+(n.stats?' · 累計 '+n.stats.notifications+' 則':''))
  if(n.lastError)add('最後通知錯誤',fullTime(n.lastError.at)+' '+n.lastError.code)
}
async function loadAutoStatus(){try{autoStatus=await bridge.request('autoSync.status')}catch{autoStatus=null}renderAutoStatus()}
bridge.on('autoSync.changed',s=>{autoStatus=s;renderAutoStatus()})
$('autoSyncSection').addEventListener('toggle',()=>{if($('autoSyncSection').open)loadAutoStatus()})
// v0.10.0 PR 核准 setting (prefs.approval): the worker reads it on every approval request and refuses when it is off.
function paintApprovalPrefs(){const on=prefs.approval?.enabled!==false;$('approvalEnabled').checked=on;setCardState('approvalState',on?'ok':'none',on?'已開啟':'已關閉')}
$('approvalEnabled').onchange=()=>{
  prefs.approval={enabled:$('approvalEnabled').checked};savePrefs();paintApprovalPrefs()
  $('approvalSaved').textContent=prefs.approval.enabled?'已開啟：AI 審核通過的 PR 會顯示「PR 核准」。':'已關閉：清單與詳情不再顯示核准入口，外掛也會拒絕核准操作。'
  approvalOn=prefs.approval.enabled;if(!approvalOn)approvalNotes.clear()
  if(lastPage){renderPage(lastPage);setTimeout(()=>loadApprovals(lastPage.items.filter(it=>it.type==='row').map(it=>it.row.key)),500)}
  if(det)renderDetail()
}
function saveAutoSync(message){$('autoSyncError').hidden=true;savePrefs();paintAutoSync();renderPrefsSummary();$('autoSyncSaved').textContent=message||'已儲存，立即生效。';setTimeout(loadAutoStatus,700)}
$('autoSyncEnabled').onchange=()=>{prefs.autoSync={...prefs.autoSync,enabled:$('autoSyncEnabled').checked};saveAutoSync(prefs.autoSync.enabled?'已開啟背景自動同步。':'已關閉背景自動同步；手動重新整理仍可使用。')}
$('autoSyncInterval').onchange=()=>{
  const v=$('autoSyncInterval').value
  if(v==='custom'){autoCustomOpen=true;$('autoSyncCustom').hidden=false;const sec=prefs.autoSync.intervalSec;$('autoSyncMin').value=String(Math.floor(sec/60));$('autoSyncSec').value=String(sec%60);$('autoSyncMin').focus();return}
  autoCustomOpen=false;prefs.autoSync={...prefs.autoSync,intervalSec:Number(v)};saveAutoSync()
}
function applyCustomInterval(){
  const r=customInterval($('autoSyncMin').value,$('autoSyncSec').value)
  if(!r.ok){$('autoSyncError').textContent=r.error;$('autoSyncError').hidden=false;$('autoSyncMin').focus();return}
  autoCustomOpen=false;prefs.autoSync={...prefs.autoSync,intervalSec:r.sec};saveAutoSync('已套用自訂間隔 '+intervalLabel(r.sec)+'，立即生效。')
}
$('autoSyncApply').onclick=applyCustomInterval
for(const id of ['autoSyncMin','autoSyncSec'])$(id).addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();applyCustomInterval()}})
$('notifyEnabled').onchange=()=>{prefs.autoSync={...prefs.autoSync,notify:$('notifyEnabled').checked};saveAutoSync(prefs.autoSync.notify?'已開啟 Windows 桌面通知。':'已關閉 Windows 桌面通知；關閉期間不累積，重新開啟後不補發。')}
$('notifyScope').onchange=()=>{prefs.autoSync={...prefs.autoSync,notifyScope:$('notifyScope').value==='review'?'review':'all'};saveAutoSync()}
$('notifyTest').onclick=async()=>{
  const b=$('notifyTest');b.disabled=true;$('notifyTestStatus').textContent='傳送中…'
  try{const r=await bridge.request('autoSync.testNotify');$('notifyTestStatus').textContent=r.message}
  catch(e){$('notifyTestStatus').textContent='測試通知失敗：'+(e.message||'未知錯誤')}
  finally{b.disabled=false}
}

// ---- v0.5.4 settings export / import ----------------------------------------------------------
// The worker builds the export from storage and checks a pasted one completely before anything is written.
const IMPORT_LABELS={connection:'TFS 連線',prefs:'檢視偏好、收藏與篩選',repoColors:'存放庫配色',layout:'專案別名與排序',dispatchBot:'全域預設 Bot',botRouting:'專案與存放庫的預設 Bot',repositoryLinks:'Orca 專案關聯',onboarding:'首次設定已完成'}
let importPending=''
$('exportSettings').onclick=async()=>{
  const b=$('exportSettings');b.disabled=true;$('exportStatus').textContent='正在匯出…'
  try{
    const r=await bridge.request('settings.export')
    $('exportText').value=r.text;$('exportBox').hidden=false
    const size=(new Blob([r.text]).size/1024).toFixed(1)+' KB'
    if(r.copied)$('exportStatus').textContent='已複製到剪貼簿（'+size+'）。到新安裝的外掛「匯入」貼上即可。'
    else{$('exportBox').open=true;const f=$('exportText');f.focus();f.select();$('exportStatus').textContent='未自動複製（'+r.reason+'）。內容已選取，請按 Ctrl+C 複製（'+size+'）。'}
  }catch(e){$('exportStatus').textContent='匯出失敗：'+(e.message||'未知錯誤')}
  finally{b.disabled=false}
}
// v0.5.6: save the export as a .json file wherever the person picks in Orca's save dialog (the plugin never sees the path).
$('exportFile').hidden=typeof orca.files?.saveAs!=='function'
$('exportFile').onclick=async()=>{
  const b=$('exportFile');b.disabled=true;$('exportStatus').textContent='正在匯出…'
  try{
    const r=await bridge.request('settings.export',{copy:false})
    const d=new Date(),pad=n=>String(n).padStart(2,'0')
    const name='tfs-pr-settings-'+d.getFullYear()+pad(d.getMonth()+1)+pad(d.getDate())+'.json'
    const size=(new Blob([r.text]).size/1024).toFixed(1)+' KB'
    const s=await orca.files.saveAs({suggestedName:name,mimeType:'application/json',data:r.text})
    $('exportStatus').textContent=s?.status==='saved'?'已存成 JSON 檔（'+size+'）。到新安裝的外掛按「從檔案讀入…」選這個檔即可。':'已取消，未儲存檔案。'
  }catch(e){$('exportStatus').textContent='另存失敗：'+(e.message||'未知錯誤')+'。可改用「匯出（複製 JSON）」。'}
  finally{b.disabled=false}
}
// v0.5.6: read a saved export file into the import box; the same preview and checks as pasted text follow.
$('importFile').onclick=()=>{const f=$('importFileInput');f.value='';f.click()}
$('importFileInput').onchange=async()=>{
  const file=$('importFileInput').files?.[0];if(!file)return
  if(file.size>2*1024*1024){$('importStatus').textContent='檔案太大（超過 2 MB），不是匯出的設定檔。現有設定未變更。';return}
  try{
    const text=await file.text()
    closeImportPlan();$('importText').value=text
    $('importStatus').textContent='已讀入「'+file.name+'」，正在檢查…'
    $('importPreview').click()
  }catch(e){$('importStatus').textContent='無法讀取檔案：'+(e.message||'未知錯誤')+'（現有設定未變更）'}
}
function closeImportPlan(){importPending='';$('importPlan').hidden=true;$('importParts').replaceChildren()}
$('importCancel').onclick=()=>{closeImportPlan();$('importStatus').textContent='已取消，未變更任何設定。'}
$('importText').oninput=()=>{if(importPending)closeImportPlan()}
$('importPreview').onclick=async()=>{
  closeImportPlan();const text=$('importText').value,b=$('importPreview');b.disabled=true;$('importStatus').textContent='正在檢查…'
  try{
    const r=await bridge.request('settings.importPreview',{text})
    if(!r.ok){$('importStatus').textContent='無法匯入：'+r.error+'（現有設定未變更）';return}
    const p=r.parts,items=[]
    const add=(key,detail,{checked=true,disabled=false}={})=>{if(!p[key])return;items.push({key,detail,checked:checked&&!disabled,disabled})}
    if(p.connection)add('connection',p.connection.same?'與目前相同：'+p.connection.url:p.connection.url+'（目前：'+(r.current||'未設定')+'）',{disabled:p.connection.same})
    add('prefs','檢視、排序、分頁、快取模式、分組、篩選條件、收合狀態'+(p.prefs?.favorites?'，收藏 '+p.prefs.favorites+' 個專案':'')+'；會取代目前偏好')
    add('repoColors',p.repoColors?p.repoColors.repos+' 個存放庫的配色；會取代目前配色':'')
    add('layout',p.layout?p.layout.collections+' 個 Collection，別名 '+p.layout.aliases+' 個、自訂排序 '+p.layout.ordered+' 組；同一 Collection 會被取代':'')
    if(p.dispatchBot)add('dispatchBot',p.dispatchBot.found===false?'這台電腦的 Orca 沒有這個 Bot，不會匯入；全域預設 Bot 維持不變':p.dispatchBot.found===null?'無法讀取 Orca 的 Bot 清單；匯入時再確認，找不到就不變更':'取代目前的全域預設 Bot',{checked:p.dispatchBot.found!==false,disabled:p.dispatchBot.found===false})
    if(p.botRouting){const b=p.botRouting;add('botRouting',b.readable===false?'無法讀取目前的 Bot 關聯設定，不能匯入':b.collections+' 個 Collection：專案指定 '+b.projects+' 筆、存放庫指定 '+b.repos+' 筆'+(b.skipped?'，'+b.skipped+' 筆格式不正確會略過':'')+(b.replaces?'；'+b.replaces+' 個 Collection 已有設定，會被取代':'；同一 Collection 會被取代')+(b.unknownBots?'。其中 '+b.unknownBots+' 個 Bot 這台電腦沒有，對應項目會標示「Bot 不存在」且不會送審':'')+(b.current?'':'（不含目前的 Collection）'),{disabled:b.readable===false})}
    if(p.repositoryLinks){const l=p.repositoryLinks;add('repositoryLinks',l.error?'無法比對：'+l.error:l.usable?l.usable+' 筆對應這台電腦的 Orca 專案'+(l.skipped?'，'+l.skipped+' 筆找不到對應專案會略過':''):'共 '+l.total+' 筆，但這台電腦沒有對應的 Orca 專案（換電腦時關聯需重新設定）',{disabled:!!l.error||!l.usable})}
    add('onboarding','不再顯示首次設定')
    const ul=$('importParts')
    for(const it of items){
      const li=node('li'),label=node('label'),cb=node('input');cb.type='checkbox';cb.value=it.key;cb.checked=it.checked;cb.disabled=it.disabled
      const text=node('span');text.append(node('strong',IMPORT_LABELS[it.key]),node('span',it.detail,'muted'))
      label.append(cb,text);li.append(label);ul.append(li)
    }
    $('importMeta').textContent='來源：TFS PR 清單 '+(r.plugin||'未知版本')+(r.exportedAt?'，匯出於 '+fullTime(r.exportedAt):'')+'。勾選要匯入的項目；未勾選的維持不變。'
    importPending=text;$('importPlan').hidden=false;$('importStatus').textContent='格式正確，請確認要匯入的項目。'
    ul.querySelector('input:not(:disabled)')?.focus()
  }catch(e){$('importStatus').textContent='無法檢查：'+(e.message||'未知錯誤')+'（現有設定未變更）'}
  finally{b.disabled=false}
}
$('importApply').onclick=async()=>{
  const parts=[...$('importParts').querySelectorAll('input:checked:not(:disabled)')].map(x=>x.value)
  if(!importPending||!parts.length){$('importStatus').textContent='沒有勾選任何項目。';return}
  const b=$('importApply');b.disabled=true;$('importStatus').textContent='正在匯入…'
  try{
    const r=await bridge.request('settings.import',{text:importPending,parts})
    const failed={...r.failed}
    // The panel owns these three keys: normalised here, then written once.
    if(r.panel.prefs){try{clearTimeout(prefsTimer);prefs=normalizePrefs(r.panel.prefs);await store.set('prefs',prefs);collapsed=new Set(prefs.collapsed);applyPrefsToControls();applyDetailLayout();explainCacheMode();fillProjects()}catch(e){failed.prefs=e.message||'寫入失敗'}}
    if(r.panel.repoColors){try{clearTimeout(repoColorsTimer);repoColorsTimer=0;repoColors=normalizeRepoColors(r.panel.repoColors);await store.set(REPO_COLORS_KEY,repoColors);repoColorRevision++}catch(e){failed.repoColors=e.message||'寫入失敗'}}
    if(r.panel.onboarding){try{introDismissed=true;$('onboarding').hidden=true;renderIntro();await store.set(INTRO_KEY,true)}catch(e){failed.onboarding=e.message||'寫入失敗'}}
    if(r.done.connection===true){savedBase=r.base||'';fillConnection('conn',savedBase);fillConnection('intro',savedBase);connectionConfigured=!!r.base;$('connectionNotice').hidden=connectionConfigured;paintConnState()}
    const ok=parts.filter(k=>!failed[k]).map(k=>{const v=r.done[k];return IMPORT_LABELS[k]+(k==='repositoryLinks'&&v&&typeof v==='object'?' '+v.imported+' 筆':'')})
    const bad=Object.entries(failed).map(([k,m])=>IMPORT_LABELS[k]+'（'+m+'）')
    $('importStatus').textContent=(ok.length?'已匯入：'+ok.join('、')+'。':'')+(bad.length?' 未完成：'+bad.join('、')+'；其他項目不受影響。':'')
    if(!bad.length){$('importText').value=''}
    closeImportPlan()
    await loadLayout();loadBots();loadRouting();if(lmVisible())loadInventory()
    $('rows').replaceChildren();schedule(true,r.done.connection===true)
  }catch(e){$('importStatus').textContent='匯入失敗：'+(e.message||'未知錯誤')}
  finally{b.disabled=false}
}
$('diagnostics').onclick=()=>loadDiagnostics()
$('settingsPanel').addEventListener('toggle',()=>{if($('settingsPanel').open){loadDiagnostics();loadDataCenter();if(lmVisible()){if(!inv.projects&&!inv.loading)loadInventory();else if(lmDirty)renderLayoutManager(true)}}})
const mib=b=>(b/1048576).toFixed(2)+' MiB'
async function loadDiagnostics(){
  try{
    const d=await bridge.request('diagnostics.get');explainCacheMode();const dl=$('diagList');dl.replaceChildren()
    const add=(k,v)=>{dl.append(node('dt',k),node('dd',v))}
    add('版本',d.version);add('TFS',d.base||'（未設定）');add('最後完整同步',d.lastSync?fullTime(d.lastSync):'尚無')
    add('API 呼叫',d.api.calls+' 次 · 失敗 '+d.api.failures+' · 進行中 '+d.api.inFlight+(d.cache.quickIdCalls?' · PR 編號直查 '+d.cache.quickIdCalls+' 次（命中 '+d.cache.quickIdHits+'）':''))
    add('API 耗時','平均 '+d.api.avgMs+' ms · p50 '+d.api.p50Ms+' ms · p95 '+d.api.p95Ms+' ms · 最長 '+d.api.maxMs+' ms')
    const mode={low:'低資源',balanced:'平衡',performance:'效能'}[d.mode]
    add('PR 快取',d.cache.entries+' / '+d.cache.maxEntries+' 筆 · 估算 '+mib(d.cache.bytes)+' / '+mib(d.cache.maxBytes)+'（'+mode+'）')
    if(d.profile)add('讀取方式','每頁 '+d.profile.pageSize+' 筆 · 同時 '+d.profile.concurrency+' 個專案 · 讀取中'+(d.profile.retainRange?'暫存整個範圍（可共用）':'只保留符合的 PR'))
    add('命中率','即時快取 '+(d.cache.swrHitRate??'—')+'%（'+d.cache.swrHits+'/'+(d.cache.swrHits+d.cache.swrMisses)+'）· 輔助資料 '+(d.cache.auxHitRate??'—')+'%')
    add('開啟中的清單',d.lists.open+' 個 · 持有 '+d.lists.rowsHeld.toLocaleString()+' 筆'+(d.lists.uniqueRows!==undefined&&d.lists.uniqueRows!==d.lists.rowsHeld?'（不重複 '+d.lists.uniqueRows.toLocaleString()+'）':'')+' · 讀取中 '+d.lists.readsInFlight+(d.lists.readRows?'（暫存 '+d.lists.readRows.toLocaleString()+' 筆）':''))
    add('Worker 記憶體','Heap '+d.memory.heapUsedMiB+' MiB · RSS '+d.memory.rssMiB+' MiB（整個 Worker 行程，不等於快取大小）')
    if(d.cliTasks){const t=d.cliTasks,by=t.byState||{};add('審核派送（Orca CLI）',t.tasks+' 筆任務'+(Object.keys(by).length?'（'+Object.entries(by).map(([k,n])=>k+' '+n).join('、')+'）':'')+' · CLI 呼叫 '+(t.cli?.calls??0)+' 次，失敗 '+(t.cli?.failures??0)+'、逾時 '+(t.cli?.timeouts??0)+(t.cli?.lastError?'，最後錯誤 '+t.cli.lastError.code+'（'+t.cli.lastError.command+'）':'')+(t.storage?' · 任務紀錄 '+Math.round(t.storage.bytes/1024)+'／'+Math.round(t.storage.limit/1024)+' KB'+(t.storage.unsaved?'，'+t.storage.unsaved+' 筆存檔失敗':''):''))}
    add('舊版中繼',(d.legacyRelay?.pending?'待接收 '+d.legacyRelay.pending+' 筆 · ':'沒有待接收的請求 · ')+(d.relay.running?'執行中':d.relay.pendingCreate?'建立結果不明':'未執行'))
    if(d.relayCleanup)add('中繼清理',d.relayCleanup.error?'失敗：'+d.relayCleanup.error:fullTime(d.relayCleanup.at)+' · 移除結果 '+d.relayCleanup.results+'、回覆 '+d.relayCleanup.replies)
    if(d.newPrs){const n=d.newPrs,st={ready:'運作中',idle:'待讀取',unavailable:'資料中心無法使用，暫停',error:'無法讀取追蹤資料'}[n.state]||n.state;add('新 PR 追蹤',st+' · 已建立基準 '+n.scopes+' 個專案／存放庫 · 未讀 '+n.unread+'、已讀 '+n.read+'、已結束 '+n.retired+(n.pendingReads?' · 待寫入已讀 '+n.pendingReads:'')+(n.lastError?' · 最後錯誤 '+n.lastError.code:''))}
    if(d.autoSync){const a=d.autoSync,n=a.notify||{};add('背景同步',(a.enabled?'每 '+a.interval:'已關閉')+' · '+(AUTO_STATE[a.state]||a.state)+' · 最後同步 '+(a.lastRunAt?fullTime(a.lastRunAt):'—')+'（'+(a.lastResult?(a.lastResult.ok?'成功':a.lastResult.skipped?'略過':'失敗：'+(a.lastResult.error||a.lastResult.state)):'—')+'）· 最後成功 '+(a.lastSuccessAt?fullTime(a.lastSuccessAt):'—')+' · 下次 '+(a.nextAt?fullTime(a.nextAt):'—')+' · 執行 '+a.stats.runs+' 次、失敗 '+a.stats.failed+'、重疊略過 '+a.stats.overlaps+'、睡眠恢復 '+a.stats.resumes)
      add('Windows 通知',(a.prefs?.notify?'開啟（'+(a.prefs.notifyScope==='review'?'僅待我審核':'全部新 PR')+'）':'關閉')+' · 已發 '+(n.stats?.notifications??0)+' 則（'+(n.stats?.sent??0)+' 個 PR）、失敗 '+(n.stats?.failed??0)+'、略過 '+(n.stats?.skipped??0)+(n.last?' · 最後 '+fullTime(n.last.at):'')+(n.lastError?' · 最後錯誤 '+n.lastError.code:' · 無錯誤')+(a.notifyUnavailable?' · '+a.notifyUnavailable:''))}
    add('最近錯誤',d.errors.length?d.errors.map(e=>fullTime(e.at)+' '+e.where+'：'+e.message).join('\n'):'無')
    $('diagnosticText').textContent=JSON.stringify(d,null,2)
  }catch(e){$('diagnosticText').textContent=e.message}
}

// ---- v0.6.0 Data storage (data center) ---------------------------------------------------------
// Status comes from one cheap worker call (directory counts, cached); the size only when the person asks for it.
// The path being typed is kept apart from the one in use; 套用 works only for the path just checked, unchanged.
let dc=null,dcChecked=null,dcApplying=false
const DC_MODES={migrate:['搬移目前資料到新位置','先複製全部設定與審核歷程，逐一驗證後才切換；原位置的資料保留，不會刪除。'],fresh:['不搬移，建立空的資料中心','之後的設定與審核歷程存在新位置；原位置的資料保留，可隨時切回。'],use:['使用此位置已有的資料','讀取該資料中心原本的設定與審核歷程，不覆蓋、不合併。']}
const sizeText=n=>n<1024?n+' B':n<1048576?(n/1024).toFixed(1)+' KB':n<1073741824?(n/1048576).toFixed(1)+' MB':(n/1073741824).toFixed(2)+' GB'
function renderDataCenter(){
  if(!dc)return
  const root=$('dcRoot');root.textContent=dc.root||'（未知）';root.title=dc.root||''
  const st=dc.state==='ready'?'正常'+(dc.readOnly?'（只能讀取，變更不會儲存）':'')+(dc.isDefault?' · 預設位置':'')+(dc.layout==='legacy'?' · 審核歷程沿用 v0.5.x 位置（review-history）':''):dc.state==='unavailable'?'無法使用：'+(dc.error?.message||'未知原因'):'讀取中…'
  $('dcState').textContent=st;$('dcState').classList.toggle('dc-bad',dc.state==='unavailable');$('dcState').classList.toggle('dc-warn',dc.state==='ready'&&dc.readOnly)
  $('dcSchema').textContent=dc.schemaVersion!=null?dc.schemaVersion+(dc.storageId?'（資料中心識別碼 '+dc.storageId.slice(0,8)+'…）':''):'—'
  $('dcSchema').title=dc.storageId||''
  const s=dc.stats
  $('dcSettings').textContent=s?s.settingsFiles+' 個檔案':'—'
  $('dcRecords').textContent=s&&s.historyRecords!=null?s.historyRecords.toLocaleString()+' 筆':dc.history?.error?'無法讀取（'+dc.history.error+'）':'—'
  $('dcBytes').textContent=s&&s.bytes!=null?sizeText(s.bytes)+'（'+fullTime(s.measuredAt)+' 計算）':'尚未計算'
  $('dcMeasure').disabled=dc.state!=='ready';$('dcOpen').disabled=dc.state!=='ready'
  $('dcNotice').hidden=!dc.notice;$('dcNotice').textContent=dc.notice||''
  $('dataCenterAlert').hidden=dc.state!=='unavailable';$('dataCenterAlertText').textContent=dc.state==='unavailable'?(dc.error?.message||'')+' 設定與審核歷程暫時無法讀取或儲存；TFS 查詢仍可使用。':''
  if(!$('dcPath').value&&document.activeElement!==$('dcPath'))$('dcPath').value=dc.root||''
  setCardState('storageState',dc.state==='unavailable'?'bad':dc.state!=='ready'?'busy':dc.readOnly||dc.cloud?'warn':'ok',dc.state==='unavailable'?'無法使用':dc.state!=='ready'?'讀取中':dc.readOnly?'唯讀':dc.isDefault?'正常 · 預設位置':'正常 · 自訂位置')
  renderHistoryStorage()
}
// v0.6.1: the review history in SQLite. Figures come from structured columns and file sizes (worker caches 15 s).
let dcHistoryBusy=false
const MIGRATION_TEXT={idle:'',waiting:'等待中',running:'轉換中…',confirm:'等待確認',done:'已完成',failed:'失敗'}
function renderHistoryStorage(){
  const h=dc.history,sqlite=dc.engine==='sqlite',ready=dc.state==='ready'
  $('dcEngine').textContent=!dc.engine?'—':sqlite?'SQLite（逐筆自適應 Gzip 壓縮）'+(dc.historyMigration?'；'+fullTime(dc.historyMigration.at)+' 由 JSON 轉換 '+Number(dc.historyMigration.records).toLocaleString()+' 筆':''):'JSON（v0.6.0 格式）'+(dc.readOnly?'':'，將自動轉換為 SQLite')
  $('dcSaving').textContent=h&&h.rawBytes!=null?(h.records?'原始 '+sizeText(h.rawBytes)+' → 儲存 '+sizeText(h.bodyBytes)+(h.saving!=null?'（節省 '+Math.round(h.saving*100)+'%）':'')+'；Gzip '+h.gzipRows.toLocaleString()+' 筆、未壓縮 '+h.plainRows.toLocaleString()+' 筆':'尚無紀錄'):sqlite?'—':'未壓縮（JSON）'
  $('dcDbSize').textContent=h&&h.dbBytes!=null?sizeText(h.dbBytes+h.walBytes)+'（主檔 '+sizeText(h.dbBytes)+' + WAL '+sizeText(h.walBytes)+'）':'—'
  const legacy=dc.stats?.legacyBytes
  $('dcLegacy').textContent=!sqlite?'—':legacy==null?'按「計算」後顯示':legacy?sizeText(legacy)+'（保留未刪除，可作為退回備份）':'無'
  const warn=[]
  if(h?.unsaved)warn.push(h.unsaved+' 筆審核歷程事件尚未保存：資料庫與待寫入區都無法寫入，外掛會持續重試，來源紀錄（中繼檔案、送出紀錄）保留未刪；請勿關閉 Orca，並確認資料中心磁碟可寫入。')
  if(h?.outbox)warn.push(h.outbox+' 筆審核歷程暫存在待寫入區（資料庫忙碌或無法寫入），會自動重試；完成前請勿刪除審核歷程資料夾內的 outbox。')
  if(h?.conflicts)warn.push(h.conflicts+' 筆回報與既有紀錄不一致，未寫入，已另存於審核歷程資料夾內的 conflicts。')
  if(h?.recoveredPartial)warn.push(h.recoveredPartial+' 筆損壞的紀錄只能部分復原（舊版 JSON／Journal 沒有完整資料）：原始內容已隔離保存於審核歷程資料夾內的 quarantine，未刪除；中繼檔案仍在時會自動補回。')
  if(h?.recoveredComplete)warn.push(h.recoveredComplete+' 筆損壞的紀錄已由舊版 JSON／Journal 完整復原，原始內容另存於 quarantine。')
  if(h?.outboxSetAside)warn.push(h.outboxSetAside+' 個無法辨識的待寫入檔案已移到 quarantine（未刪除）。')
  if(h?.isolateFailed)warn.push('有回報與既有紀錄不一致，但無法寫入 conflicts 資料夾；該事件仍保留在待寫入區，會再重試。')
  if(h?.error)warn.push('審核歷程資料庫無法開啟（'+h.error+'）；送出審核暫停，請重新整理狀態或聯絡維護者。')
  if(dc.cloud)warn.push('資料中心位在 '+dc.cloud+' 同步資料夾內：同步程式可能在寫入時鎖定或複製資料庫檔案，建議改用不同步的本機資料夾。')
  const m=dc.migration
  if(!sqlite&&m?.state==='confirm')warn.push(m.message+(m.unreadable?.length?'\n無法讀取的請求：'+m.unreadable.slice(0,10).map(u=>u.requestId.slice(0,8)+'…（'+u.code+'）').join('、')+(m.unreadable.length>10?' 等':''):''))
  if(!sqlite&&m?.state==='failed')warn.push('審核歷程轉換失敗：'+m.message+' 原有資料未變動，仍以 JSON 使用中；可按「立即轉換」重試。')
  $('dcHistoryNotice').hidden=!warn.length;$('dcHistoryNotice').textContent=warn.join('\n');$('dcHistoryNotice').style.whiteSpace='pre-line'
  $('dcHistory').hidden=!ready||!dc.engine
  $('dcMigrateBox').hidden=sqlite||dc.readOnly
  $('dcMigration').textContent=sqlite?'':'審核歷程仍是 v0.6.0 的 JSON 格式。沒有送出或回報寫入時會自動轉換（轉換期間暫停送出，完成並驗證後才切換；JSON 原檔保留）。'+(m&&m.state!=='idle'?'\n狀態：'+MIGRATION_TEXT[m.state]+(m.message&&m.state!=='running'?'——'+m.message:''):'')
  $('dcMigrateAccept').hidden=sqlite||m?.state!=='confirm'
  $('dcBackupBox').hidden=!sqlite
  if(!$('dcExportPath').value&&document.activeElement!==$('dcExportPath'))$('dcExportPath').value=dc.exportSuggestion||''
  paintHistoryButtons()
}
function paintHistoryButtons(){
  const busy=dcHistoryBusy||dcApplying||!!dc?.busy,ro=!!dc?.readOnly
  $('dcMigrate').disabled=busy||ro;$('dcMigrateAccept').disabled=busy||ro;$('dcBackup').disabled=busy||ro;$('dcExport').disabled=busy
  $('dcRestore').disabled=busy||ro||!$('dcBackupList').value
}
async function loadBackups(){
  if(dc?.engine!=='sqlite')return
  try{
    const r=await bridge.request('history.backups'),sel=$('dcBackupList'),keep=sel.value
    sel.replaceChildren(...(r.backups.length?r.backups.map(b=>{const o=node('option',fullTime(b.at)+'　'+(b.rows!=null?b.rows.toLocaleString()+' 筆':'無法讀取')+'　'+sizeText(b.bytes));o.value=b.name;o.title=b.name;return o}):[Object.assign(node('option','（沒有備份）'),{value:''})]))
    if(keep&&[...sel.options].some(o=>o.value===keep))sel.value=keep
  }catch{}
  paintHistoryButtons()
}
async function historyTask(label,fn){
  if(dcHistoryBusy)return
  dcHistoryBusy=true;paintHistoryButtons();$('dcHistoryStatus').textContent=label
  try{$('dcHistoryStatus').textContent=await fn()}
  catch(e){$('dcHistoryStatus').textContent='未完成：'+(e.message||'未知錯誤')}
  finally{dcHistoryBusy=false;showDcProgress(null);await loadDataCenter();await loadBackups()}
}
$('dcBackupList').onchange=()=>{restoreArmed=0;$('dcRestore').textContent='還原';paintHistoryButtons()}
$('dcMigrate').onclick=()=>historyTask('正在轉換審核歷程…',async()=>{const r=await bridge.request('history.migrate',{},{timeoutMs:3600000});return r.ok?'審核歷程已轉換為 SQLite。':'尚未轉換：'+(r.message||MIGRATION_TEXT[r.state]||'未知原因')})
$('dcBackup').onclick=()=>historyTask('正在建立備份…',async()=>{const r=await bridge.request('history.backup',{},{timeoutMs:600000});return '已建立備份 '+r.name+'（'+r.rows.toLocaleString()+' 筆，'+sizeText(r.bytes)+'，完整性檢查通過）。'})
let restoreArmed=0,acceptArmed=0
$('dcMigrateAccept').onclick=()=>{
  if(Date.now()-acceptArmed>8000){acceptArmed=Date.now();$('dcMigrateAccept').textContent='確定略過並轉換？';$('dcHistoryStatus').textContent='再按一次即轉換其餘紀錄；無法讀取的紀錄不會轉入資料庫，原始檔案保留在原處、不刪除。';setTimeout(()=>{if(Date.now()-acceptArmed>=8000)$('dcMigrateAccept').textContent='略過無法讀取的紀錄並轉換'},8100);return}
  acceptArmed=0;$('dcMigrateAccept').textContent='略過無法讀取的紀錄並轉換'
  historyTask('正在轉換審核歷程…',async()=>{const r=await bridge.request('history.migrate',{acceptUnreadable:true},{timeoutMs:3600000});return r.ok?'審核歷程已轉換為 SQLite（已略過無法讀取的紀錄，原始檔案保留）。':'尚未轉換：'+(r.message||MIGRATION_TEXT[r.state]||'未知原因')})
}
$('dcRestore').onclick=()=>{
  const name=$('dcBackupList').value;if(!name)return
  if(Date.now()-restoreArmed>8000){restoreArmed=Date.now();$('dcRestore').textContent='確定還原？';$('dcHistoryStatus').textContent='再按一次「確定還原？」即以這份備份取代目前的審核歷程（目前的資料庫會改名保留）。';setTimeout(()=>{if(Date.now()-restoreArmed>=8000)$('dcRestore').textContent='還原'},8100);return}
  restoreArmed=0;$('dcRestore').textContent='還原'
  historyTask('正在還原…',async()=>{const r=await bridge.request('history.restore',{name},{timeoutMs:600000});return r.ok?'已還原 '+r.value.rows.toLocaleString()+' 筆。'+(r.value.replaced?'原本的資料庫保留為 '+r.value.replaced+'。':''):'未還原：'+r.message})
}
$('dcExport').onclick=()=>{
  const path=$('dcExportPath').value.trim();if(!path)return
  historyTask('正在匯出…',async()=>{const r=await bridge.request('history.exportJson',{path},{timeoutMs:3600000});if(!r.ok)return '未匯出：'+r.message;$('dcExportPath').value='';return '已匯出到 '+r.value.path+'：審核歷程 '+r.value.records.toLocaleString()+' 筆，已用 v0.6.0 格式逐筆驗證。目前的資料未變更。'})
}
async function loadDataCenter(){try{dc=await bridge.request('dataCenter.status');renderDataCenter();if(!$('onboarding').hidden&&wzStep===2){$('wzCurrent').textContent=(dc.root||'（未知）')+(dc.isDefault?'（預設位置）':'');$('wzDefaultPath').textContent=dc.defaultRoot||'—'}if(String(dc.backups)!==$('dcBackupList').dataset.count){$('dcBackupList').dataset.count=String(dc.backups);loadBackups()}}catch(e){$('dcState').textContent='無法讀取資料中心狀態：'+(e.message||'未知錯誤')}}
function clearDcCheck(){dcChecked=null;$('dcResult').hidden=true;$('dcModes').hidden=true;$('dcModeList').replaceChildren();$('dcApply').disabled=true}
function paintDcApply(){$('dcApply').disabled=dcApplying||!dcChecked||!dcChecked.modes.length||!!dcChecked.blocker||!$('dcModeList').querySelector('input:checked')||$('dcPath').value.trim()!==dcChecked.input}
$('dcPath').oninput=()=>{if(dcChecked)clearDcCheck();$('dcApplyStatus').textContent=''}
bridge.on('dataCenter.progress',b=>{if(b&&wzBusy&&!$('onboarding').hidden&&wzStep===2)$('wzStorageStatus').textContent=b.message||'正在處理…'})
$('dcPath').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();$('dcCheck').click()}}
$('dcDefault').onclick=()=>{if(!dc)return;$('dcPath').value=dc.defaultRoot;clearDcCheck();$('dcPath').focus()}
$('dcRefresh').onclick=()=>loadDataCenter()
$('dcCancel').onclick=()=>{clearDcCheck();$('dcPath').value=dc?.root||'';$('dcApplyStatus').textContent='已取消，資料儲存位置未變更。'}
$('dcMeasure').onclick=async()=>{const b=$('dcMeasure');b.disabled=true;$('dcBytes').textContent='計算中…';try{const r=await bridge.request('dataCenter.measure',{},{timeoutMs:300000});if(dc&&r.stats)dc.stats=r.stats;renderDataCenter()}catch(e){$('dcBytes').textContent='無法計算：'+(e.message||'未知錯誤')}finally{b.disabled=dc?.state!=='ready'}}
$('dcOpen').onclick=async()=>{try{const r=await bridge.request('dataCenter.open');if(!r.opened)toast(r.message||'未開啟資料夾')}catch(e){toast('未開啟資料夾：'+(e.message||'未知錯誤'))}}
$('dcCheck').onclick=async()=>{
  const input=$('dcPath').value.trim(),b=$('dcCheck');clearDcCheck();$('dcApplyStatus').textContent=''
  b.disabled=true;$('dcResult').hidden=false;$('dcCheckResult').textContent='正在檢查…'
  try{
    const r=await bridge.request('dataCenter.inspect',{path:input},{timeoutMs:60000})
    if($('dcPath').value.trim()!==input)return
    dcChecked={...r,input}
    const facts=[]
    if(r.valid&&r.path&&r.path!==input)facts.push('實際路徑：'+r.path)
    if(r.reparse)facts.push('此路徑經過 Junction 或符號連結，實際位置已一併檢查。')
    if(r.writable===true)facts.push('讀寫及建立檔案：可')
    else if(r.writable===false)facts.push('讀寫及建立檔案：不可（'+r.writeError+'）')
    if(r.freeBytes!=null)facts.push('可用空間：'+sizeText(r.freeBytes))
    $('dcCheckResult').textContent=(r.message||r.error||'')+(facts.length?'\n'+facts.join('；'):'')+(r.blocker&&r.modes.length?'\n目前不能切換：'+r.blocker:'')
    $('dcCheckResult').style.whiteSpace='pre-line'
    if(r.modes.length){
      const list=$('dcModeList')
      for(const m of r.modes){const label=node('label'),radio=node('input'),text=node('span');radio.type='radio';radio.name='dcMode';radio.value=m;radio.checked=r.modes.length===1;radio.onchange=paintDcApply;text.append(node('strong',DC_MODES[m][0]),node('span',DC_MODES[m][1],'muted'));label.append(radio,text);list.append(label)}
      $('dcModes').hidden=false
    }
    paintDcApply()
  }catch(e){$('dcCheckResult').textContent='無法檢查：'+(e.message||'未知錯誤')}
  finally{b.disabled=false}
}
/** Saves what is waiting to be saved before the location changes (it belongs to the current data center). */
async function flushPortable(){
  if(prefsTimer){clearTimeout(prefsTimer);prefsTimer=0;try{await store.set('prefs',prefs)}catch{}}
  if(repoColorsTimer){clearTimeout(repoColorsTimer);repoColorsTimer=0;try{await store.set(REPO_COLORS_KEY,repoColors)}catch{}}
}
$('dcApply').onclick=async()=>{
  const mode=$('dcModeList').querySelector('input:checked')?.value
  if(dcApplying||!dcChecked||!mode||$('dcPath').value.trim()!==dcChecked.input)return
  dcApplying=true;paintDcApply();$('dcCheck').disabled=true;$('dcCancel').disabled=true;$('dcPath').readOnly=true
  $('dcApplyStatus').textContent='';showDcProgress({phase:'check',done:0,total:0,message:'正在準備…'})
  try{
    await flushPortable()
    const r=await bridge.request('dataCenter.apply',{path:dcChecked.path,mode},{timeoutMs:3600000})
    if(r.ok){
      clearDcCheck();$('dcPath').value=r.status.root
      $('dcApplyStatus').textContent='已切換到 '+r.status.root+'。'+(r.copied?'已複製並驗證 '+r.copied.files+' 個檔案（'+sizeText(r.copied.bytes)+'，審核歷程 '+r.copied.records+' 筆）；原位置的資料保留未刪除。':'')
    }else $('dcApplyStatus').textContent='未切換：'+r.message
  }catch(e){$('dcApplyStatus').textContent='未切換：'+(e.message||'未知錯誤')+'（若作業仍在背景進行，完成後狀態會自動更新）'}
  finally{dcApplying=false;$('dcCheck').disabled=false;$('dcCancel').disabled=false;$('dcPath').readOnly=false;showDcProgress(null);paintDcApply();loadDataCenter()}
}
function showDcProgress(b){
  $('dcProgress').hidden=!b;if(!b)return
  const bar=$('dcBar');if(b.total){bar.max=b.total;bar.value=b.done}else bar.removeAttribute('value')
  $('dcProgressText').textContent=b.message||''
}
bridge.on('dataCenter.progress',b=>{if(b||!dcApplying)showDcProgress(b);paintHistoryButtons()})
// Another location is in use now: everything portable is read again from it.
bridge.on('dataCenter.changed',async status=>{dc=status;renderDataCenter();await reloadPortable()})
async function reloadPortable(){
  // Another data center: its own update state decides; an unacknowledged notice here returns on the next start.
  closeUpdate();updateFlow=''
  await loadWhatsNew()
  try{prefs=normalizePrefs(await store.get('prefs'))}catch{prefs=normalizePrefs(null)}
  await loadRepoColors();repoColorRevision++
  try{introDismissed=setupComplete(await store.get(SETUP_KEY),await store.get(INTRO_KEY))||introDismissed}catch{}
  applyPrefsToControls();applyDetailLayout();explainCacheMode();renderPrefsSummary()
  try{const c=await bridge.request('connection.get');connectionConfigured=c.configured===true;savedBase=c.base||'';fillConnection('conn',savedBase);if(!wzBusy)fillConnection('intro',savedBase);$('connectionNotice').hidden=connectionConfigured;paintConnState()}catch{}
  await loadLayout();loadBots();loadRouting();fillProjects()
  $('rows').replaceChildren();schedule(true,true)
}

// ---- Send to the review Bot through the plugin's relay terminal ----------------------------------
let bots=[],botId='',dispatchInfo=new Map(),reviewInfo=new Map(),dispatchNotes=new Map(),sending=new Set(),dispatchTimer=0
const relayText=r=>!r?'中繼狀態未知':r.running?'中繼執行中':r.idle?'中繼閒置已結束':r.pendingCreate?'中繼建立結果不明，請檢查後重設':r.terminal?.handle?'中繼沒有有效心跳，請重新檢查':'中繼未啟動'
let relayInfo=null
/** v0.7.2: the old relay only matters while requests it sent still wait for answers (transition, never a fallback). */
function showRelay(r){
  relayInfo=r;introState.relay=r;renderIntro()
  const abnormal=!!(r&&(r.pendingCreate||!r.running&&!r.idle&&r.terminal?.handle));$('relayIssue').hidden=!abnormal;$('relayIssueText').textContent=r?.pendingCreate?'中繼建立結果不明，尚無法安全確認是否已建立分頁。':'已記錄的中繼沒有有效心跳，可能已停止或無法連線。'
  $('relayStatus').textContent=relayText(r);$('relayClose').hidden=!(r&&r.terminal&&r.terminal.handle);$('relayReset').hidden=!(r&&r.pendingCreate)
  setCardState('relayState',abnormal?'bad':r?.running?'ok':r?'none':'busy',abnormal?'需要檢查':r?.running?'執行中':r?'未執行':'未知')
  paintComm()
}
// ---- v0.7.2 dispatch settings and the Orca CLI channel --------------------------------------------------------------
let dispatchCfg=null,commCaps=null,commLegacy=null,commTasksInfo=null,commModels=null,commError='',commBusy=false
/** v0.8.0 the associated Bots (worker bot.list), the saved global choice, one-off Bot choices per PR, the Bot being edited. */
let profiles=[],savedGlobal='',commBotId=''
const sendPicks=new Map()
/** v0.9.0 PRs whose next send asks for a new review chat (detail checkbox; never saved, cleared after a send). */
const newChatPicks=new Set()
/** v0.8.0 the chosen Bot's own last request of its PR (key -> entry), read with the list records; none when it has none. */
const pickInfo=new Map()
const lowId=v=>String(v||'').toLowerCase()
/**
 * The record the list shows for a PR: the chosen Bot's own last request while a Bot is chosen for it (never another
 * Bot's), else the PR's last request. The badge, its card and the button all read this one record and its digest.
 */
function shownEntry(row){
  const pick=sendPicks.get(row.key),e=pick?pickInfo.get(row.key):dispatchInfo.get(row.key)
  return pick?(e&&lowId(e.botId)===pick?e:(lowId(dispatchInfo.get(row.key)?.botId)===pick?dispatchInfo.get(row.key):null)):e
}
/** The history digest of the Bot shown for the PR (a digest of another Bot, still on its way, is not used). */
function shownDigest(row){
  const d=reviewInfo.get(row.key),pick=sendPicks.get(row.key),e=shownEntry(row)
  const bot=pick||lowId(e?.botId)
  return d&&(!bot||lowId(d.botId)===bot)?d:null
}
/** A one-off choice changed: the PR's button and badge show that Bot's own record, read again now. */
function setPick(row,id){
  if(id)sendPicks.set(row.key,id);else sendPicks.delete(row.key)
  dispatchNotes.delete(row.key);repaint(row.key)
  const keys=lastPage?lastPage.items.filter(it=>it.type==='row').map(it=>it.row.key):[row.key]
  loadDispatch(keys.includes(row.key)?keys:[...keys,row.key],true)
}
const profileOf=id=>profiles.find(p=>p.botId===String(id||'').toLowerCase())||null
const FEATURE_LABELS={launch:'建立 Chat（agent launch）',surfaceChat:'Chat 介面（--surface chat）',retryLaunch:'建立 Chat 防重（--retry-launch）',send:'送出訊息（agent send）',retryRequest:'送出防重（--retry-request）',wait:'等待回合（agent wait）',read:'讀取 Chat（agent read）',show:'Chat 狀態（agent show）',models:'Model 清單（agent models）',rename:'Chat 命名（chat rename）',botList:'Bot 清單（bot list）',botChats:'Bot Chat 清單（bot chats）',worktreePs:'工作區清單（worktree ps）'}
async function loadComm(force=false){
  try{
    if(!profileOf(commBotId))commBotId=profileOf(botId)?.botId||profiles[0]?.botId||''
    const [s,c]=await Promise.all([commBotId?bridge.request('bot.settings',{botId:commBotId}):Promise.resolve(null),bridge.request('bot.cli',{force})])
    dispatchCfg=s&&s.ok?s:null;commError=s&&!s.ok?(s.error?.message||'無法讀取派送設定'):''
    commCaps=c?.caps||null;commLegacy=c?.legacy||null;commTasksInfo=c?.tasks||null
  }catch(e){commError='無法讀取派送設定或 Orca CLI 狀態：'+(e.message||'未知錯誤')}
  paintComm();loadModels();loadSkills();loadReuse();loadSoulCompat()
}
// ---- v0.9.0 chat continuation: the limit (all Bots) and the SOUL.md reminder of the Bot being edited --------------------
let reuseCfg=null
async function loadReuse(){try{reuseCfg=await bridge.request('chatReuse.get')}catch{reuseCfg=null}paintReuse()}
function paintReuse(){
  const el=$('reuseLimit');if(!el)return
  if(!el.dataset.touched)el.value=reuseCfg&&Number.isInteger(reuseCfg.limit)?String(reuseCfg.limit):''
  el.disabled=!reuseCfg||reuseCfg.ok===false
  const v=el.value.trim(),n=Number(v),valid=v!==''&&Number.isInteger(n)&&n>=0&&n<=(reuseCfg?.max||100)
  $('reuseSave').disabled=!reuseCfg||!valid||n===reuseCfg.limit
  if(!valid&&v!=='')$('reuseStatus').textContent='請填 0–'+(reuseCfg?.max||100)+' 的整數（0 代表不限制）'
  else if($('reuseStatus').dataset.kind!=='saved')$('reuseStatus').textContent=reuseCfg&&reuseCfg.ok===false?'無法讀取設定':reuseCfg?(reuseCfg.limit===0?'目前：不限制':'目前：'+reuseCfg.limit+' 次'):''
  // v0.9.1 reopen the tab of a continued chat (on by default) and the Home Chat completion report (off by default).
  const off=!reuseCfg||reuseCfg.ok===false
  $('reuseReopen').checked=reuseCfg?reuseCfg.reopenTab!==false:true;$('reuseReopen').disabled=off
  $('reuseHomeReport').checked=!!(reuseCfg&&reuseCfg.homeReport);$('reuseHomeReport').disabled=off
  paintHomeScope()
}
// v0.9.1 the Home Chat report works only for Bots dispatched through Home Chat: say whether it applies to the Bot being edited.
function paintHomeScope(){
  const el=$('homeReportScope');if(!el)return
  if(!commBotId||!dispatchCfg){el.hidden=true;el.textContent='';return}
  const name='「'+botName(commBotId)+'」',saved=dispatchCfg.mode==='home'?'home':'direct',picked=commChoice().mode,pending=picked!==saved
  const home=picked==='home',on=!!(reuseCfg&&reuseCfg.homeReport)
  el.hidden=false;el.classList.toggle('warn',!home)
  el.textContent=home
    ?(pending?name+'改為 Home Chat 主控尚未儲存；儲存後'+(on?'審核完成會回報它的 Home Chat。':'開啟此設定才會回報它的 Home Chat。'):name+'為 Home Chat 主控：'+(on?'審核完成後會回報它的 Home Chat。':'開啟此設定後，審核完成會回報它的 Home Chat。'))
    :(pending?name+'改為直接派送尚未儲存；儲存後此設定對它不會作用。':name+'目前為直接派送，此設定對它不會作用；改為 Home Chat 主控並儲存後才會回報。')
}
async function saveReuseToggle(field,el,on,offText){
  el.disabled=true
  try{const r=await withSaveMask(el,()=>bridge.request('chatReuse.set',{[field]:el.checked}));if(r&&r.ok){reuseCfg={...reuseCfg,...r,ok:true};$('reuseToggleStatus').textContent=el.checked?on:offText}else{el.checked=!el.checked;$('reuseToggleStatus').textContent=r?.error?.message||'未儲存'}}
  catch(e){el.checked=!el.checked;$('reuseToggleStatus').textContent='未儲存：'+e.message}
  paintReuse()
}
$('reuseReopen').onchange=()=>saveReuseToggle('reopenTab',$('reuseReopen'),'已開啟：接續審核時會重新顯示原審核 Chat 頁籤（不搶焦點）。','已關閉：接續審核在背景進行，不開啟頁籤。')
$('reuseHomeReport').onchange=()=>saveReuseToggle('homeReport',$('reuseHomeReport'),'已開啟：之後送出的 Home Chat 主控審核，完成後會回報原 Home Chat。','已關閉：不再回報 Home Chat。')
$('reuseLimit').oninput=()=>{$('reuseLimit').dataset.touched='1';delete $('reuseStatus').dataset.kind;paintReuse()}
$('reuseSave').onclick=async()=>{
  const n=Number($('reuseLimit').value.trim());$('reuseSave').disabled=true
  try{const r=await withSaveMask($('reuseSave'),()=>bridge.request('chatReuse.set',{limit:n}));if(r&&r.ok){reuseCfg={...reuseCfg,limit:r.limit,ok:true};delete $('reuseLimit').dataset.touched;$('reuseStatus').dataset.kind='saved';$('reuseStatus').textContent='已儲存：'+(r.limit===0?'不限制':r.limit+' 次')}else $('reuseStatus').textContent=r?.error?.message||'未儲存'}
  catch(e){$('reuseStatus').textContent='未儲存：'+e.message}
  paintReuse()
}
/** The reminder when the Bot's SOUL.md still asks for a new chat every time (the plugin never edits SOUL.md). */
async function loadSoulCompat(){
  const id=commBotId;if(!id){$('commSoul').hidden=true;return}
  let r=null;try{r=await bridge.request('bot.soul',{botId:id})}catch{}
  if(id!==commBotId)return
  $('commSoul').hidden=!(r&&r.warning);$('commSoulText').textContent=r&&r.warning?r.warning:''
}
async function loadModels(){
  if(!commBotId){commModels=null;paintComm();return}
  const id=commBotId
  try{commModels=await bridge.request('bot.models',{botId:id});if(id!==commBotId)return}catch(e){commModels={ok:false,models:[],error:{message:e.message}}}
  paintComm()
}
function commChoice(){
  const mode=document.querySelector('input[name=dispatchMode]:checked')?.value||dispatchCfg?.mode||'direct'
  const model=mode==='direct'?$('commModel').value:'',effort=model?$('commEffort').value:''
  const reviewType=$('commType').value||dispatchCfg?.reviewType||'comprehensive',customType=reviewType==='custom'?$('commCustom').value.trim():''
  return {mode,model,effort,reviewType,customType}
}
function fillModelSelects(){
  const list=commModels?.ok?commModels.models:[],keepM=$('commModel').dataset.touched?$('commModel').value:dispatchCfg?.model||'',keepE=$('commEffort').dataset.touched?$('commEffort').value:dispatchCfg?.effort||''
  const opts=[new Option('Orca 預設','')]
  for(const m of list)opts.push(new Option(m.label+(m.label!==m.id?'（'+m.id+'）':'')+(m.isDefault?'・預設':''),m.id))
  // A saved Model Orca no longer lists stays visible (marked) so the person sees why it may fail.
  if(keepM&&!list.some(m=>m.id===keepM))opts.push(new Option(keepM+'（目前清單沒有）',keepM))
  $('commModel').replaceChildren(...opts);$('commModel').value=keepM
  const m=list.find(x=>x.id===$('commModel').value),efforts=m?m.efforts:[]
  const eo=[new Option(m?'Orca 預設'+(m.defaultEffort?'（'+m.defaultEffort+'）':''):'Orca 預設','')]
  for(const e of efforts)eo.push(new Option(e,e))
  if(keepE&&m&&!efforts.includes(keepE))eo.push(new Option(keepE+'（不支援）',keepE))
  $('commEffort').replaceChildren(...eo);$('commEffort').value=m?keepE:'';$('commEffort').disabled=!m||!efforts.length
}
function paintComm(){
  const caps=commCaps,ok=!!caps?.ok,cfg=dispatchCfg
  if(!commBusy){for(const r of document.querySelectorAll('input[name=dispatchMode]'))r.checked=!!cfg&&r.value===(document.querySelector('input[name=dispatchMode]').dataset.touched?commChoice().mode:cfg.mode)}
  const mode=commChoice().mode;paintHomeScope()
  fillModelSelects()
  $('commModelRow').hidden=mode!=='direct';$('commModelHint').hidden=mode!=='direct'
  try{paintCommSkill()}catch{}  // the Skill part of the script may not be initialised yet on the first paint
  const prof=profileOf(commBotId),bot=bots.find(b=>b.id.toLowerCase()===commBotId)
  // v0.8.0: which associated Bot these settings belong to (each Bot has its own).
  const cb=$('commBot'),opts=profiles.map(p=>new Option((p.currentName||p.name||p.botId.slice(0,8))+(p.global?'（全域預設）':'')+(p.label?' · '+p.label:''),p.botId))
  if(!opts.length)opts.push(new Option('尚未關聯 Bot',''))
  cb.replaceChildren(...opts);cb.value=commBotId;cb.disabled=!profiles.length||commBusy
  if(!$('commType').dataset.touched&&cfg){$('commType').value=cfg.reviewType||'comprehensive';$('commCustom').value=cfg.customType||''}
  $('commCustomRow').hidden=$('commType').value!=='custom';$('commType').disabled=!cfg||commBusy
  $('commAgent').textContent=!commBotId?'尚未關聯 Bot':commModels?.ok?commModels.agent+'（Bot「'+(bot?.name||prof?.name||'')+'」）':commModels?.error?'無法讀取：'+commModels.error.message:'讀取中…'
  $('commCurrent').textContent=cfg?modeText(cfg.mode)+(cfg.mode==='direct'?' · Model '+(cfg.model||'Orca 預設')+(cfg.effort?' · Effort '+cfg.effort:''):'')+(cfg.label?' · '+cfg.label:'')+' · 設定版本 '+cfg.rev+(cfg.origin==='migrated'?'（自舊版設定移轉）':cfg.origin==='import'?'（匯入）':''):'—'
  const cur=commChoice(),changed=!!cfg&&JSON.stringify(cur)!==JSON.stringify({mode:cfg.mode,model:cfg.mode==='direct'?cfg.model:'',effort:cfg.mode==='direct'?cfg.effort:'',reviewType:cfg.reviewType||'comprehensive',customType:cfg.reviewType==='custom'?cfg.customType||'':''})
  $('commSave').disabled=commBusy||!cfg||!changed
  const issue=commError||(!caps?'':!caps.cli?caps.message:!ok?caps.message:caps.belowRecommended?caps.message:'')||(mode==='home'&&commModels?.ok&&commModels.homeChat===false?'找不到這個 Bot 的 Home Chat；Home Chat 主控模式需要 Bot 的 Home Chat 開啟中。':'')
  $('commIssue').hidden=!issue;$('commIssueText').textContent=issue
  setCardState('commState',commError?'bad':!caps?'busy':ok?(caps.belowRecommended?'warn':'ok'):'bad',commError?'設定無法讀取':!caps?'檢查中':ok?modeText(cfg?.mode)+(caps.belowRecommended?' · 建議更新 Orca':''):'無法派送')
  $('commCliSummary').textContent=caps?' · '+(caps.version?'Orca '+caps.version+' · ':'')+(ok?'功能檢查通過':'功能不足或無法使用'):''
  $('commFeatures').replaceChildren(...Object.entries(FEATURE_LABELS).map(([k,label])=>{const on=!!caps?.features?.[k];const li=node('li',undefined,on?'on':'off');li.append(node('span',on?'✓':'✕','fmark'),node('span',label));return li}),...(caps&&caps.operationIdVerified===false?[node('li','建立 Chat 防重編號未被 Orca 保留，已停用新版派送','off')]:[]))
  const dl=$('commTasks');dl.replaceChildren()
  const add=(k,v)=>dl.append(node('dt',k),node('dd',v))
  if(caps)add('Orca CLI',caps.cli?'已找到'+(caps.checkedAt?' · 檢查於 '+fullTime(caps.checkedAt):''):'找不到')
  if(commTasksInfo){const by=commTasksInfo.byState||{};add('審核任務',commTasksInfo.tasks+' 筆'+(Object.keys(by).length?'（'+Object.entries(by).map(([k,n])=>k+' '+n).join('、')+'）':''));const rt=commTasksInfo.byRoute||{};if(Object.keys(rt).length)add('派送路徑',Object.entries(rt).map(([k,n])=>(routeText({dispatchRoute:k,dispatchMode:k==='home'?'home':k==='direct'?'direct':''})||k)+' '+n).join('、'));add('CLI 呼叫',(commTasksInfo.cli?.calls??0)+' 次 · 失敗 '+(commTasksInfo.cli?.failures??0)+' · 逾時 '+(commTasksInfo.cli?.timeouts??0)+(commTasksInfo.cli?.lastError?' · 最後錯誤 '+commTasksInfo.cli.lastError.code:''))}
  // The old relay appears only while its own requests still wait.
  const legacy=commLegacy&&commLegacy.pending>0
  $('legacyRelay').hidden=!legacy
  if(legacy)$('legacyRelayText').textContent='還有 '+commLegacy.pending+' 筆舊版（中繼）送出的請求在等待結果；這些請求照舊由中繼接收與保存，不會轉換或重新派送。新的審核不使用中繼。'
  // The chip: global Bot · how it is sent.
  const abnormal=!!(relayInfo&&(relayInfo.pendingCreate||!relayInfo.running&&!relayInfo.idle&&relayInfo.terminal?.handle))
  const gp=profileOf(botId)
  $('botRelaySummary').textContent=botReadFailed?'讀取異常':commError?'⚠ 設定異常':!caps?'派送檢查中':!ok?'⚠ 無法派送':(gp?modeText(gp.mode):'未設定')+(profiles.length>1?' · '+profiles.length+' 個 Bot':'')+(legacy&&abnormal?' · ⚠ 舊中繼':'')
  $('relayDot').className='relaydot'+(ok&&!commError?' on':caps||commError?' warn':'')
  $('botChip').title='全域預設審核 Bot：'+$('botSummary').textContent+(gp?'（'+gp.label+' · '+modeText(gp.mode)+'）':'')+'\n已關聯 '+profiles.length+' 個 Bot；專案與存放庫可各自指定，送審時也可從選單改選本次的 Bot'+(caps&&!ok?'\n無法派送：'+caps.message:'')+'\n按一下開啟 Bot 設定'
  $('botChip').classList.toggle('attention',botReadFailed||!botId||orcaLow||!!commError||!!caps&&!ok||legacy&&abnormal)
}
for(const r of document.querySelectorAll('input[name=dispatchMode]'))r.onchange=()=>{document.querySelector('input[name=dispatchMode]').dataset.touched='1';$('commSaveStatus').textContent='';paintComm()}
$('commModel').onchange=()=>{$('commModel').dataset.touched='1';$('commEffort').dataset.touched='1';$('commEffort').value='';$('commSaveStatus').textContent='';paintComm()}
$('commEffort').onchange=()=>{$('commEffort').dataset.touched='1';$('commSaveStatus').textContent='';paintComm()}
$('commType').onchange=()=>{$('commType').dataset.touched='1';$('commSaveStatus').textContent='';paintComm()}
$('commCustom').oninput=()=>{$('commType').dataset.touched='1';$('commSaveStatus').textContent='';paintComm()}
$('commBot').onchange=()=>{commBotId=$('commBot').value;for(const el of [document.querySelector('input[name=dispatchMode]'),$('commModel'),$('commEffort'),$('commType')])delete el.dataset.touched;$('commSaveStatus').textContent='';dispatchCfg=null;commModels=null;paintComm();loadComm()}
$('commRecheck').onclick=async()=>{$('commRecheck').disabled=true;try{await loadComm(true);checkOrca()}finally{$('commRecheck').disabled=false}}
$('commSave').onclick=async()=>{
  if(!dispatchCfg)return
  commBusy=true;paintComm();$('commSaveStatus').textContent='儲存中…'
  const c=commChoice()
  try{
    const r=await withSaveMask($('commSave'),async()=>{const r=await bridge.request('bot.update',{botId:commBotId,rev:dispatchCfg.rev,...c});if(r&&r.ok)await loadBots();return r})
    if(r&&r.ok){$('commSaveStatus').textContent='已儲存。這個 Bot 之後的送審使用新設定；已送出的審核不受影響。'}
    else{$('commSaveStatus').textContent='未儲存：'+(r?.error?.message||'未知錯誤');if(r?.error?.code==='settings_stale')loadComm()}
  }catch(e){$('commSaveStatus').textContent='未儲存：'+(e.message||'未知錯誤')}
  for(const el of [document.querySelector('input[name=dispatchMode]'),$('commModel'),$('commEffort'),$('commType')])delete el.dataset.touched
  commBusy=false;paintComm()
}
// ---- v0.7.3 共用審核 Skill: the official tfspr-review, its state in every Bot home, install / update / export -----------
let skillData=null,skillBusy=false,skillLoading=null
const skillSel=new Set(),skillOpen=new Set(),skillDiffs=new Map(),skillArmed=new Map()
const SKILL_TONE={current:'ok',update_available:'warn',not_installed:'none',newer_local:'warn',modified:'bad',corrupt:'bad',conflict:'bad',unknown:'warn',bot_unavailable:'bad'}
const SKILL_NEED=['not_installed','update_available'],SKILL_CONFIRM=['modified','corrupt','conflict','newer_local']
const skillText=st=>skillData?.states?.[st]||st
const skillRows=()=>Array.isArray(skillData?.bots)?skillData.bots:[]
/** Reads the state of every Bot again from its home (never from a cache). */
function loadSkills(){
  if(skillLoading)return skillLoading
  $('skillStatus').textContent='正在讀取各 Bot 的 Skill…'
  skillLoading=(async()=>{
    try{skillData=await bridge.request('skills.list',{},{timeoutMs:120000})}catch(e){skillData={ok:false,bots:[],error:{message:e.message||'未知錯誤'}}}
    for(const id of [...skillSel]){const r=skillRows().find(b=>b.id===id);if(!r||!SKILL_NEED.includes(r.state))skillSel.delete(id)}
    skillDiffs.clear();$('skillStatus').textContent=skillData.ok?'':'無法讀取 Skill 狀態：'+(skillData.error?.message||'未知錯誤')
    paintSkills();renderProfiles()
  })().finally(()=>{skillLoading=null})
  return skillLoading
}
function paintSkills(){
  const d=skillData,o=d?.official,rows=skillRows()
  $('skillVersion').textContent=o?o.version:'—';$('skillProtocol').textContent=o?'schemaVersion '+o.schemaVersion+'（Skill 版本與協議版本分開）':'—'
  const n=st=>rows.filter(b=>b.state===st).length,attention=rows.filter(b=>SKILL_CONFIRM.includes(b.state)||b.state==='unknown').length
  const counts=[['最新',n('current'),'ok'],['可更新',n('update_available'),'warn'],['未安裝',n('not_installed'),''],['需處理',attention,attention?'bad':''],['不可用',n('bot_unavailable'),'']]
  $('skillCounts').replaceChildren(...counts.filter(([k,v])=>v||k!=='不可用').map(([k,v,t])=>{const li=node('li',k);li.append(node('b',String(v)));if(t&&v)li.dataset.state=t;return li}))
  setCardState('skillState',!d?'busy':!d.ok?'bad':attention?'bad':n('update_available')?'warn':rows.length&&n('current')===rows.filter(b=>b.state!=='bot_unavailable').length?'ok':'none',!d?'讀取中':!d.ok?'無法讀取':attention?attention+' 個需處理':n('update_available')?n('update_available')+' 個可更新':n('not_installed')?n('not_installed')+' 個未安裝':rows.length?'全部最新':'沒有 Bot')
  const snippet=d?.soulSnippet||'';$('skillSnippet').textContent=snippet;$('skillCopySnippet').disabled=!snippet
  paintCommSkill()
  const q=$('skillFilter').value.trim().toLowerCase()
  const shown=rows.filter(b=>!q||b.name.toLowerCase().includes(q)||String(b.agent||'').toLowerCase().includes(q))
  const list=$('skillList')
  list.replaceChildren(...shown.map(skillRow))
  if(!shown.length)list.append(node('li',rows.length?'沒有符合「'+$('skillFilter').value.trim()+'」的 Bot。':d?.ok?'Orca 沒有任何 Bot。':'—','muted'))
  paintSkillBatch()
}
/** Installed ≠ reachable by an agent ≠ loaded: what each agent finds through its own folder (only for installed copies). */
const SKILL_AGENTS=[['claude','Claude'],['codex','Codex']]
function skillAccessLine(b){
  if(!b.access||!['current','update_available','newer_local','modified'].includes(b.state))return null
  const own=String(b.agent||'').toLowerCase(),order=[...SKILL_AGENTS].sort((x,y)=>(y[0]===own)-(x[0]===own))
  const line=node('div',undefined,'skline skaccess')
  for(const [k,label] of order){const a=b.access[k];if(!a)continue
    const ok=a.state==='available'&&b.state==='current'
    const s=node('span',label+(k===own?'（本 Bot）':'')+'：'+(a.state==='available'?(b.state==='current'?'可讀取':'讀得到已安裝版本')+(a.via==='copy'?'（複本）':'（連結）'):(skillAccessText[a.state]||a.state)),'skagent')
    s.dataset.ok=ok?'1':'0';s.title=a.message||'';line.append(s)}
  line.append(node('span','新開的 Chat 才會載入','muted'))
  return line
}
const skillAccessText={missing:'缺少 skills 連結',not_synced:'複本尚未同步',stale:'讀到的不是官方版本',other:'連結指向其他位置',unknown:'無法確認'}
function skillRow(b){
  const li=node('li',undefined,'skrow');li.dataset.state=b.state;const tone=SKILL_TONE[b.state]||'none';if(tone==='warn'||tone==='bad')li.dataset.tone=tone
  const head=node('div',undefined,'skhead')
  const cb=document.createElement('input');cb.type='checkbox';cb.checked=skillSel.has(b.id);cb.disabled=skillBusy||!SKILL_NEED.includes(b.state);cb.setAttribute('aria-label','選取 '+b.name)
  cb.onchange=()=>{if(cb.checked)skillSel.add(b.id);else skillSel.delete(b.id);paintSkillBatch()}
  const main=node('div',undefined,'skmain'),name=node('span',b.name,'skname');name.title=b.name+(b.paused?'（已暫停）':'')
  const line=node('div',undefined,'skline'),chip=node('span',skillText(b.state),'skstate');chip.dataset.state=tone;chip.title=b.message||''
  line.append(chip,node('span',b.agent||'Agent 未知'),node('span','已安裝 '+(b.installedVersion||'—')+' · 可用 '+(b.availableVersion||'—')))
  if(b.paused)line.append(node('span','已暫停'))
  if(b.legacy)line.append(node('span','有舊版 tfspr-review-relay（保留）'))
  main.append(name,line)
  const acc=skillAccessLine(b);if(acc)main.append(acc)
  const ctl=node('div',undefined,'skctl')
  const act=SKILL_NEED.includes(b.state)?(b.state==='not_installed'?'安裝':'更新'):SKILL_CONFIRM.includes(b.state)?(skillOpen.has(b.id)?'收合':'檢視差異…'):b.state==='current'?'最新':''
  if(act){
    const bt=btn(act,'small'+(SKILL_NEED.includes(b.state)?' primary':''));bt.disabled=skillBusy||b.state==='current'
    bt.onclick=()=>{if(SKILL_NEED.includes(b.state))runSkillOps([{botId:b.id,expect:b.state}],(b.state==='not_installed'?'安裝 ':'更新 ')+b.name);else{if(skillOpen.has(b.id))skillOpen.delete(b.id);else{skillOpen.add(b.id);loadSkillDiff(b.id)}paintSkills()}}
    ctl.append(bt)
  }
  head.append(cb,main,ctl);li.append(head)
  const explain=(b.state==='bot_unavailable'||b.state==='unknown')&&b.message
  if(skillOpen.has(b.id)&&SKILL_CONFIRM.includes(b.state)||explain){
    const more=node('div',undefined,'skmore')
    more.append(node('p',b.message||''))
    if(SKILL_CONFIRM.includes(b.state)&&skillOpen.has(b.id)){
      const diff=skillDiffs.get(b.id)
      if(!diff)more.append(node('p','讀取差異中…','muted'))
      else if(!diff.ok)more.append(node('p','無法讀取差異：'+(diff.message||'未知錯誤'),'muted'))
      else for(const f of diff.files||[]){
        more.append(node('p',f.path+'：'+({same:'與官方相同',changed:'內容不同',missing:'缺少',extra:'外掛沒有安裝的檔案'}[f.state]||f.state)+(f.diff?'（+'+f.diff.added+' / −'+f.diff.removed+'）':'')))
        if(f.diff){const pre=node('div',undefined,'skdiff');for(const l of f.diff.lines)pre.append(node('div',(l.op===' '?'  ':l.op+' ')+l.text,l.op==='+'?'add':l.op==='-'?'del':'ctx'));if(f.diff.truncated)pre.append(node('div','…（只顯示前段差異）','ctx'));more.append(pre)}
      }
      const why=b.state==='newer_local'?'以外掛內的 '+b.availableVersion+' 取代（降級，先備份）':'以官方 '+b.availableVersion+' 取代（先備份）'
      const armed=Date.now()-(skillArmed.get(b.id)||0)<8000
      const go=btn(armed?'確定取代？':why,'small'+(armed?' danger':''));go.disabled=skillBusy
      go.onclick=()=>{if(Date.now()-(skillArmed.get(b.id)||0)>8000){skillArmed.set(b.id,Date.now());paintSkills();setTimeout(paintSkills,8100);return}skillArmed.delete(b.id);runSkillOps([{botId:b.id,expect:b.state,confirm:true}],'取代 '+b.name+' 的 Skill')}
      const row=node('div',undefined,'row');row.append(go,node('span','需要再按一次確認；原內容會備份到外掛的資料夾，可以還原。','muted'));more.append(row)
    }
    li.append(more)
  }
  return li
}
async function loadSkillDiff(id){try{skillDiffs.set(id,await bridge.request('skills.diff',{botId:id},{timeoutMs:60000}))}catch(e){skillDiffs.set(id,{ok:false,message:e.message})}paintSkills()}
function paintSkillBatch(){
  const sel=[...skillSel].map(id=>skillRows().find(b=>b.id===id)).filter(Boolean)
  $('skillSelCount').textContent=sel.length?'已選取 '+sel.length+' 個 Bot':'未選取'
  $('skillBatch').disabled=skillBusy||!sel.length;$('skillBatch').textContent=sel.length?'安裝／更新所選（'+sel.length+'）…':'安裝／更新所選…'
  $('skillSelectNeeded').disabled=skillBusy||!skillRows().some(b=>SKILL_NEED.includes(b.state))
  $('skillRefresh').disabled=skillBusy
}
/** The global Bot's Skill in the dispatch card: whether briefs rely on the Skill or carry the complete rules. */
function paintCommSkill(){
  const r=skillRows().find(b=>b.id.toLowerCase()===commBotId)
  // The saved dispatch mode decides the brief (not an unsaved choice on screen).
  const mode=dispatchCfg?.mode||'direct',own=String(r?.agent||'').toLowerCase()
  const need=mode==='home'?['claude','codex']:[own],reach=r?.access&&need.every(k=>r.access[k]?.state==='available')
  // Mirrors skillUseFor(): the short brief only when every agent that may read it in a new chat reaches the current files.
  $('commSkill').textContent=!commBotId?'—':!skillData?'讀取中…':!r?'無法確認':r.state!=='current'?skillText(r.state)+'（送審使用不依賴 Skill 的完整審核內容，照常運作）':reach?'已安裝 '+r.installedVersion+'，'+(mode==='home'?'Claude 與 Codex':own==='codex'?'Codex':'Claude')+' 可讀取（新開的審核 Chat 依 Skill 回報；Home Chat 交辦不依賴 Skill）':'已安裝 '+r.installedVersion+'，但'+(mode==='home'?'審核 Chat 可能使用的 Agent':'本 Bot 的 Agent')+'讀不到或無法確認（送審使用完整審核內容）'
}
$('skillCard').addEventListener('toggle',()=>{if($('skillCard').open&&!skillData)loadSkills()})
$('skillRefresh').onclick=()=>{$('skillResults').hidden=true;loadSkills()}
$('skillFilter').oninput=()=>paintSkills()
$('skillSelectNeeded').onclick=()=>{const q=$('skillFilter').value.trim().toLowerCase();for(const b of skillRows())if(SKILL_NEED.includes(b.state)&&(!q||b.name.toLowerCase().includes(q)))skillSel.add(b.id);paintSkills()}
$('skillBatch').onclick=()=>{
  const sel=[...skillSel].map(id=>skillRows().find(b=>b.id===id)).filter(Boolean);if(!sel.length)return
  const ins=sel.filter(b=>b.state==='not_installed'),upd=sel.filter(b=>b.state==='update_available')
  $('skillConfirmTitle').textContent='確認：安裝 '+ins.length+' 個、更新 '+upd.length+' 個 Bot（tfspr-review '+(skillData?.official?.version||'')+'）'
  $('skillConfirmList').replaceChildren(...sel.map(b=>{const li=node('li',(b.state==='not_installed'?'安裝：':'更新 '+(b.installedVersion||'')+' → '+b.availableVersion+'：')+b.name);li.title=b.name;return li}))
  $('skillConfirm').hidden=false;$('skillResults').hidden=true;$('skillConfirmGo').focus()
}
$('skillConfirmCancel').onclick=()=>{$('skillConfirm').hidden=true}
$('skillConfirmGo').onclick=()=>{const sel=[...skillSel].map(id=>skillRows().find(b=>b.id===id)).filter(Boolean);$('skillConfirm').hidden=true;runSkillOps(sel.map(b=>({botId:b.id,expect:b.state})),'批次安裝／更新')}
/** Runs the operations in the worker (one Bot after another) and lists every Bot's own result. */
async function runSkillOps(items,label){
  if(skillBusy)return
  skillBusy=true;paintSkills();$('skillStatus').textContent=label+'中…'
  let r=null
  try{r=await bridge.request('skills.apply',{items},{timeoutMs:600000})}catch(e){r={ok:false,results:[],error:{message:e.message}}}
  skillBusy=false
  const names=new Map(skillRows().map(b=>[b.id,b.name]))
  const list=(r.results||[]).map(x=>{const li=node('li',(names.get(x.botId)||x.botName||x.botId)+'：'+x.message,x.ok?'ok':['bot_busy','needs_confirmation','already_current','state_changed','busy_op','journal_exists'].includes(x.code)?'skip':'bad');return li})
  const unknown=!r.ok&&!list.length&&!r.error?.code
  if(!r.ok&&!list.length)list.push(node('li',unknown?'沒有收到執行結果（'+(r.error?.message||'未知錯誤')+'），操作可能已完成；下方已重新讀取各 Bot 的實際狀態，請以它為準。':'未執行：'+(r.error?.message||'未知錯誤'),unknown?'skip':'bad'))
  $('skillResultList').replaceChildren(...list);$('skillResultsTitle').textContent=unknown?'執行結果不明':'執行結果：成功 '+(r.succeeded||0)+'、未變更 '+(r.unchanged||0)+'、失敗或略過 '+(r.failed||0);$('skillResults').hidden=false
  for(const x of r.results||[])if(x.ok)skillSel.delete(x.botId)
  await loadSkills()
  $('skillStatus').textContent=''
}
$('skillExportToggle').onclick=()=>{const box=$('skillExportBox');box.hidden=!box.hidden;$('skillExportToggle').setAttribute('aria-expanded',String(!box.hidden));if(!box.hidden)$('skillExportPath').focus()}
$('skillExportPath').oninput=()=>{$('skillExport').disabled=!$('skillExportPath').value.trim();$('skillExportStatus').textContent=''}
$('skillExportPath').onkeydown=e=>{if(e.key==='Enter'&&!$('skillExport').disabled){e.preventDefault();$('skillExport').click()}}
$('skillExport').onclick=async()=>{
  const path=$('skillExportPath').value.trim();if(!path)return
  $('skillExport').disabled=true;$('skillExportStatus').textContent='匯出中…'
  try{const r=await bridge.request('skills.export',{path},{timeoutMs:60000});$('skillExportStatus').textContent=r.ok?'已匯出到 '+r.path+'（'+r.files+' 個檔案，已驗證）。':'未匯出：'+r.message}
  catch(e){$('skillExportStatus').textContent='未匯出：'+(e.message||'未知錯誤')}
  finally{$('skillExport').disabled=!$('skillExportPath').value.trim()}
}
$('skillCopySnippet').onclick=async()=>{let r={copied:false,reason:''};try{r=await bridge.request('clipboard.writeSkillSnippet')}catch{}$('skillCopyStatus').textContent=r.copied?'已複製，請貼到 Bot 的 SOUL.md。':'未能複製（'+(r.reason||'剪貼簿無法使用')+'），請手動選取上方文字。';if(!r.copied){const sel=getSelection(),range=document.createRange();range.selectNodeContents($('skillSnippet'));sel.removeAllRanges();sel.addRange(range)}}
/** Orca too old for the Bot review flow: say so once, keep TFS browsing usable, and mark the Bot chip. */
async function checkOrca(){
  let o=null;try{o=await bridge.request('bot.orca')}catch{return}
  if(!o)return
  orcaLow=o.ok===false
  $('orcaIssue').hidden=!(orcaLow||o.tested===false)
  $('orcaIssueText').textContent=orcaLow?o.message:o.tested===false?'目前 Orca '+o.version+' 尚未實測送 Bot 審核流程；若送審或審核 chat 狀態異常，請更新 Orca（建議 '+o.min+' 以上）。':''
  if(orcaLow){$('botChip').classList.add('attention');if(!orcaWarned){orcaWarned=true;showOrcaAlert(o.message)}}
}
function showOrcaAlert(text){$('orcaAlertText').textContent=text;$('orcaAlert').hidden=false}
$('orcaAlertClose').onclick=()=>{$('orcaAlert').hidden=true}
async function loadBots(){
  checkOrca()
  try{
    const r=await bridge.request('bot.list')||{};introState.botsLoaded=true;botReadFailed=!!r.error;$('botIssueHelp').textContent=r.error?'查看疑難排解':'查看 Bot 設定';bots=Array.isArray(r.bots)?r.bots:[];botId=String(r.selected||'').toLowerCase();savedGlobal=String(r.saved||'').toLowerCase();profiles=Array.isArray(r.profiles)?r.profiles:[];routeRevision++;renderRouting();renderProfiles()
    // A one-off choice of a Bot that is no longer associated is dropped (never sent to another Bot instead).
    for(const [k,id] of [...sendPicks])if(!profileOf(id))sendPicks.delete(k)
    const usable=bots.filter(b=>!b.paused),frag=document.createDocumentFragment()
    if(!usable.length)frag.append(new Option(r.error?'無法讀取 Bot':'沒有可用 Bot',''))
    else if(!botId)frag.append(new Option(savedGlobal?'（目前的全域預設 Bot 無法使用）':'未設定全域預設',''))
    $('bot').disabled=!usable.length
    const attention=!usable.length||!botId&&!profiles.length||!!r.error
    showGuide(r.ok===true&&!usable.length)
    // Associated Bots first; another Orca Bot chosen here is associated with default settings (one step, as before).
    const linked=bots.filter(b=>profileOf(b.id)),rest=bots.filter(b=>!profileOf(b.id))
    for(const b of linked){const p=profileOf(b.id),o=new Option(b.name+' · '+p.label+(b.paused?'（已暫停）':''),b.id.toLowerCase());o.disabled=!!b.paused;frag.append(o)}
    if(rest.length){const g=document.createElement('optgroup');g.label=linked.length?'其他 Orca Bot（選擇後關聯）':'Orca Bot（選擇後關聯）';for(const b of rest){const o=new Option(b.name+(b.paused?'（已暫停）':''),b.id.toLowerCase());o.disabled=!!b.paused;g.append(o)}frag.append(g)}
    $('bot').replaceChildren(frag);$('bot').value=botId
    const bot=bots.find(b=>b.id===botId)
    $('botSummary').textContent=r.error?'無法讀取 Bot':bot?bot.name:'設定 Bot'
    $('botChip').classList.toggle('attention',attention||orcaLow)
    $('botIssue').hidden=!attention&&!r.issue;$('botIssueText').textContent=r.error?'無法讀取 Bot，請確認 Orca 可正常使用 Bot 後重新讀取；TFS 查詢不受影響。':!usable.length?'尚未設定可用的 Bot（或 Bot 已暫停）。仍可查詢 TFS 與複製審核訊息。':(r.issue||'尚未選擇審核 Bot，請從上方選單選擇。')+(profiles.length&&!botId?'仍可在送審時從選單選擇已關聯的 Bot。':'')+'不影響 TFS 查詢。'
    paintSendButtons();showRelay(r.relay);loadComm()
    paintBotState();renderIntro()
    if(lastPage)renderPage(lastPage)
  }catch(e){introState.botsLoaded=true;botReadFailed=true;renderIntro();paintBotState();$('botIssueHelp').textContent='查看疑難排解';$('botSummary').textContent='設定 Bot';$('botRelaySummary').textContent='⚠ 讀取異常';$('botChip').classList.add('attention');$('botIssue').hidden=false;$('botIssueText').textContent='無法讀取 Bot，請按「重新讀取 Bot」；TFS 查詢不受影響。'}
}
async function refreshRelay(){try{showRelay(await bridge.request('relay.status'))}catch{$('relayIssue').hidden=false;$('relayIssueText').textContent='無法讀取中繼狀態，請稍後重新檢查；不影響 TFS 查詢。'}}
$('bot').onchange=()=>selectGlobal($('bot').value)
/** Saves the global default Bot (the worker associates an Orca Bot that is not associated yet), then reads everything again. */
async function selectGlobal(id){
  if(!id)return
  dispatchNotes.clear()
  await withSaveMask($('bot'),async()=>{
    try{const r=await bridge.request('bot.select',{botId:id});if(r&&r.ok===false)toast(r.error?.message||'未變更全域預設 Bot')}catch(e){toast('未變更全域預設 Bot：'+(e.message||'未知錯誤'))}
    await loadBots()
  })
  if(lastPage)loadDispatch(lastPage.items.filter(it=>it.type==='row').map(it=>it.row.key),true)
}
$('relayClose').onclick=async()=>{try{await bridge.request('relay.close')}catch(e){toast('關閉中繼失敗：'+e.message)}refreshRelay()}
$('relayReset').onclick=async()=>{try{const r=await bridge.request('relay.reset');if(r&&r.error)toast(r.error.message)}catch(e){toast(e.message)}refreshRelay()}
$('reloadBots').onclick=()=>loadBots()
/** `notesOnly`: only the pending note (sending, confirmation, error); the PR detail shows the delivery in its task line. */
function dispatchBox(row,full,noChat=false,notesOnly=false){
  const entry=shownEntry(row),note=dispatchNotes.get(row.key)
  if(!note&&!(full&&entry))return null
  const box=node('div',undefined,'dispatch'),line=(t,c)=>box.append(node('p',t,c))
  if(note&&note.kind==='busy'){line('正在重新確認 PR 狀態並送出，最多約 2 分鐘…');return box}
  if(note&&note.kind==='confirm'){
    box.classList.add('ask');line('送出前請確認'+(note.bot?'（Bot「'+note.bot.name+'」'+(note.bot.label?' · '+note.bot.label:'')+'）':'')+'：');const ul=node('ul');for(const r of note.reasons)ul.append(node('li',r));box.append(ul)
    const bar=node('div',undefined,'row'),no=btn('取消','small');no.onclick=()=>{dispatchNotes.delete(row.key);repaint(row.key)}
    // v0.8.0 re-review basis: continuing a review of another Bot or another scope is the person's choice (never for a different scope; a legacy record's scope is the person's call, a new review recommended).
    // v0.9.1 the review chat this send would use, in the same block (one confirmation for everything).
    const ch=note.chat,keep='原審核 Chat 與歷程將保留，但本次不沿用原對話上下文。'
    const warn=(head,lines)=>{const w=node('div',undefined,'chatwarn');w.setAttribute('role','note');w.append(node('p','⚠ '+head,'chatwarn-head'));for(const l of lines)if(l)w.append(node('p',l));box.append(w)}
    if(ch&&ch.action==='new'&&ch.confirmNew)warn('本次將建立新的審核 Chat',['原因：'+(ch.why||ch.note||NEW_CHAT_REASONS[ch.reason]||ch.reason),keep])
    else if(ch&&ch.action==='ask')warn('無法確認能否接續原審核 Chat',['原因：'+(ch.why||ch.note),'請選擇接續原 Chat（沿用原對話與其 Model／Effort），或建立新 Chat（'+keep.replace('。','')+'）。'])
    else if(ch&&ch.action==='block')warn('原審核 Chat 目前無法接續',[ch.note,'如選擇建立新 Chat：'+keep])
    else if(ch&&ch.action==='reuse')line('本次將接續原審核 Chat（第 '+(ch.count||1)+' 次接續'+(ch.limit?'，上限 '+ch.limit+' 次':'')+'）。','hint')
    else if(ch&&ch.action==='new'&&ch.reason&&ch.reason!=='first')line('本次將建立新的審核 Chat（'+(NEW_CHAT_REASONS[ch.reason]||ch.reason)+'）。','hint')
    const again=()=>sendToBot(row,true,note.basis,undefined,note.chatPick,ch&&ch.token?ch.token:undefined)
    if(note.choices&&note.choices.length){for(const c of note.choices){const b=btn(c.label,'small'+((c.primary!==undefined?c.primary:c.basis!=='none')?' primary':''),c.hint);b.onclick=()=>sendToBot(row,true,c.basis,undefined,note.chatPick);bar.append(b)}}
    // v0.9.0 the existing review chat cannot take this review now: a new chat, or wait (nothing is queued).
    // v0.9.1 also 接續原 Chat / 建立新 Chat when Model / Effort cannot be proven; each choice carries its plan's token.
    else if(note.chatChoices&&note.chatChoices.length){for(const [i,c] of note.chatChoices.entries()){const b=btn(c.label,'small'+(i===0?' primary':''),c.hint);b.onclick=()=>sendToBot(row,true,note.basis,undefined,c.chat,c.token);bar.append(b)}}
    else{const yes=btn(ch&&ch.action==='new'&&ch.confirmNew?'建立新 Chat 並送審':ch&&ch.action==='reuse'?'接續原 Chat 並送審':'仍要送出','small primary');yes.onclick=()=>again();bar.append(yes)}
    bar.append(no);box.append(bar);return box
  }
  if(note&&note.kind==='error'){box.classList.add('bad');line('未送出：'+note.message)}
  if(notesOnly)return note?box:null
  if(!entry)return box
  const chatBtn=()=>{if(noChat)return;const b=btn(chatLabel(entry),'small');b.onclick=()=>openChat(row,b);const bar=node('div',undefined,'row');bar.append(b);box.append(bar)}
  const at=' · '+fullTime(entry.at),bot=botState(entry,row)
  if(bot&&bot.task){const t=bot.task;if(t.tone==='ok')box.classList.add('ok');else if(t.tone!=='sending')box.classList.add('bad');line(t.label+'（'+entry.botName+'）'+at);line(t.key==='unsaved'?entry.saveError.message:entry.taskNote||TASK_HINT[t.key]||'',  'hint');if(entry.chatId)chatBtn();return box}
  if(entry.state==='queued'||entry.state==='sending')line('送出中（'+entry.botName+'）'+at)
  else if(entry.state==='accepted'){box.classList.add('ok');line('已送達「'+entry.botName+'」（Orca 已接受）'+at+'。這只代表 Bot 已收到，不代表審核已完成。');if(bot&&bot.newCommit)line('送出之後 PR 有新的 Commit，需要時可再送一次複審。','hint');const replies=entry.replies||[];if(replies.length){const last=replies[replies.length-1];line('Bot 回覆（'+bot.replies+'）：','hint');box.append(node('div',last.body||last.subject,'reply'))}else line('等待 Bot 回覆…','hint');const w=entry.watch;if(w&&w.alerts)line('中繼於 '+fullTime(w.lastAlertAt)+' 提醒 Home Chat 追問審核狀態（共 '+w.alerts+' 次）；不會自動重新派發。','hint');chatBtn()}
  else if(entry.state==='unknown'){box.classList.add('bad');line('結果不明'+at+'：'+(entry.reason||'無法確認 Bot 是否收到')+' 請先到 Bot chat 確認，再決定是否重送。');chatBtn()}
  else{if(!note)box.classList.add('bad');line('上次未送出'+at+'：'+(entry.reason||entry.code||entry.state)+'。可再按「送 Bot 審核」。')}
  return box
}
// ---- v0.10.0 PR 快捷核准 ----------------------------------------------------------------------------------------------
// The approval is the person's own TFS vote, apart from the AI review: the AI review result above never changes, and
// 「我已核准」comes from the TFS vote the list read (so a vote TFS resets disappears with it). The worker decides
// everything again from TFS and the history when asked (approval.check) and once more right before the one write
// (approval.confirm, with the single-use token it issued); this panel never sends an identity, a vote or a URL.
/** The approval entry of a row (list and detail alike), or null when none is offered. */
function approvalLook(row){
  if(!approvalOn||row.status!=='active')return null
  const note=approvalNotes.get(row.key),info=approvalInfo.get(row.key),op=info&&info.op
  if(note&&note.kind==='busy')return {label:note.label||'核准中…',state:'busy',disabled:true,title:note.label==='檢查中…'?'正在向 TFS 重新讀取最新狀態，請稍候':'正在送出核准並向 TFS 確認結果，請稍候，不需要再按'}
  if(info&&info.busy||op&&op.state==='writing')return {label:'核准中…',state:'busy',disabled:true,title:'核准正在進行中'}
  if(op&&op.state==='unknown')return {label:'核准結果待確認',state:'warn',disabled:false,title:'無法確認上次核准是否成功；按下可重新向 TFS 確認（不會重送）',action:'op'}
  if(row.myVote===10&&op&&op.state==='needs_review'&&op.sourceSha===row.sourceCommit)return {label:'需要人工確認',state:'warn',disabled:false,title:op.reason||'核准期間 PR 有變更，請到 TFS 確認',action:'op'}
  if(row.myVote===10)return {label:'我已核准',state:'done',disabled:false,title:'TFS 目前的投票：您已核准此 PR（與 AI 審核結果分開）',action:'check'}
  if(row.draft||!info||info.ai==='none')return null
  const why=[]
  if(row.autoComplete)why.push('PR 已啟用自動完成（Auto-complete）')
  if(row.rejections)why.push(row.rejections+' 位審核者等待作者修正或拒絕核准')
  for(const r of info.reasons||[])why.push(r)
  if(why.length)return {label:'未符合核准條件',state:'blocked',disabled:false,title:'AI 審核通過，但：\n'+why.join('\n')+'\n按下可向 TFS 重新檢查並查看原因',action:'check'}
  return {label:'PR 核准',state:'ready',disabled:false,title:'AI 審核通過：按下後重新向 TFS 讀取最新狀態，確認後才以您的帳號投下核准票（不會合併或完成 PR）',action:'check'}
}
function approvalButton(row,full){
  const look=approvalLook(row);if(!look)return null
  const b=btn(look.label,(full?'':'small ')+'approve is-'+look.state,look.title)
  if(look.state==='busy')b.classList.add('ix','spin');else withIcon(b,look.state==='ready'||look.state==='done'?'check':look.state==='warn'?'warn':'checklist')
  b.textContent=look.label;b.disabled=look.disabled;b.dataset.approve=row.key;b.setAttribute('aria-busy',String(look.state==='busy'))
  b.onclick=e=>{e.stopPropagation();if(look.action==='op')showApprovalOp(row);else checkApproval(row)}
  return b
}
function setApprovalNote(row,note){if(note)approvalNotes.set(row.key,note);else approvalNotes.delete(row.key);repaint(row.key)}
/** 「PR 核准」: the worker reads TFS and the history now; the answer opens the confirmation block (or the reasons). */
async function checkApproval(row){
  const cur=approvalNotes.get(row.key);if(cur&&cur.kind==='busy')return
  setApprovalNote(row,{kind:'busy',label:'檢查中…'})
  let r;try{r=await bridge.request('approval.check',{key:row.key})}catch(e){r={result:'error',message:e.message||'檢查失敗'}}
  if(r&&r.result==='checked')setApprovalNote(row,{kind:'view',view:r.view})
  else setApprovalNote(row,{kind:'error',message:(r&&r.message)||'無法檢查核准條件。'})
}
/** 「確認核准」/「加入自己並核准」: only the token goes back; the worker checks everything again before writing. */
async function confirmApproval(row,view){
  const cur=approvalNotes.get(row.key);if(cur&&cur.kind==='busy')return
  setApprovalNote(row,{kind:'busy',label:'核准中…'})
  let r;try{r=await bridge.request('approval.confirm',{key:row.key,token:view.token})}catch(e){r={result:'unknown',message:'與外掛的連線中斷，無法確認核准結果：'+(e.message||'')+' 請按「重新確認結果」。'}}
  setApprovalNote(row,{kind:'result',result:r&&r.result||'error',message:(r&&r.message)||'核准失敗。',view:r&&r.view,operation:r&&r.operation})
  loadApprovals([row.key]);loadPage()
}
async function recheckApproval(row,operation){
  setApprovalNote(row,{kind:'busy',label:'確認中…'})
  let r;try{r=await bridge.request('approval.recheck',{key:row.key,operationId:operation.operationId})}catch(e){r={result:'error',message:e.message||'確認失敗'}}
  setApprovalNote(row,{kind:'result',result:r&&r.result||'error',message:(r&&r.message)||'確認失敗。',view:r&&r.view,operation:r&&r.operation||operation})
  loadApprovals([row.key]);loadPage()
}
function showApprovalOp(row){const op=approvalInfo.get(row.key)?.op;if(op)setApprovalNote(row,{kind:'result',result:op.state,message:(op.text||'')+(op.reason?'：'+op.reason:''),operation:op})}
const APPROVAL_HEAD={approved:'已核准',already:'您已核准此 PR',needs_review:'需要人工確認',failed:'核准失敗',unknown:'核准結果待確認',not_applied:'未核准',changed:'狀態已變更，請重新確認',version_changed:'PR 版本已變更',blocked:'未符合核准條件',refused:'未核准',error:'無法完成'}
/** The confirmation / result block, in the same block style as 「送出前請確認」(no modal). */
function approvalBox(row){
  const note=approvalNotes.get(row.key);if(!note||!approvalOn)return null
  const box=node('div',undefined,'dispatch approvalbox'),line=(t,c)=>{const p=node('p',t,c);box.append(p);return p},bar=node('div',undefined,'row')
  const close=(label='關閉')=>{const b=btn(label,'small');b.onclick=()=>setApprovalNote(row,null);return b}
  const web=label=>{const b=withIcon(btn(label||'查看 PR','small'),'open');b.onclick=()=>openWeb(row);return b}
  box.setAttribute('role','group');box.setAttribute('aria-label','PR 核准')
  if(note.kind==='busy'){box.classList.add('busy');box.setAttribute('aria-busy','true');line(note.label==='核准中…'?'核准中…正在送出您的核准票，並向 TFS 重新讀取確認結果。':note.label==='確認中…'?'正在向 TFS 重新讀取您的投票…':'正在向 TFS 重新讀取最新的 PR、討論、審核者與 AI 審核狀態…');return box}
  if(note.kind==='error'){box.classList.add('bad');line('無法核准：'+note.message);bar.append(close());box.append(bar);return box}
  if(note.kind==='result'){
    const ok=note.result==='approved'||note.result==='already',warn=['needs_review','unknown','changed','version_changed'].includes(note.result)
    box.classList.add(ok?'ok':warn?'ask':'bad')
    line((APPROVAL_HEAD[note.result]||'核准')+'：'+note.message,'aphead')
    if(note.operation&&note.operation.operationId)line('操作編號 '+note.operation.operationId.slice(0,8)+(note.operation.reviewerName?' · 核准帳號 '+note.operation.reviewerName:'')+(note.operation.createdAt?' · '+fullTime(note.operation.createdAt):''),'hint')
    // A changed state shows the new confirmation (or the reasons) right under the message.
    if(note.view&&(note.result==='changed'||note.result==='version_changed'||note.result==='blocked')){drawApprovalView(box,row,note.view,true);return box}
    if(note.result==='unknown'&&note.operation){const b=btn('重新確認結果','small primary','向 TFS 重新讀取您的投票（不會重送核准）');b.onclick=()=>recheckApproval(row,note.operation);bar.append(b)}
    bar.append(web('在 TFS 開啟'),close());box.append(bar);return box
  }
  drawApprovalView(box,row,note.view,false);return box
}
function threadList(items,title){
  const d=node('details',undefined,'apthreads');d.append(node('summary',title))
  const ul=node('ul')
  for(const t of items){
    const li=node('li'),head=node('p',undefined,'apthead')
    head.append(node('strong',t.author||'未知'),node('span',' · '+t.statusText,'apst'+(t.status==='active'||t.status==='pending'?' open':' unk')))
    if(t.file)head.append(node('span',' · '+t.file,'apfile'))
    li.append(head);if(t.summary)li.append(node('p',t.summary,'apsum'))
    if(t.url){const b=withIcon(btn('原始討論','small link'),'open');b.onclick=async()=>{try{const r=await orca.shell.openExternal(t.url);if(!r.opened)toast('未開啟 TFS 網頁。')}catch{toast('未開啟 TFS 網頁。')}};li.append(b)}
    ul.append(li)
  }
  d.append(ul);return d
}
function drawApprovalView(box,row,v,nested){
  const bar=node('div',undefined,'row'),line=(t,c)=>{const p=node('p',t,c);box.append(p);return p}
  const close=(label='取消')=>{const b=btn(label,'small');b.onclick=()=>setApprovalNote(row,null);return b}
  const web=label=>{const b=withIcon(btn(label||'查看 PR','small'),'open');b.onclick=()=>openWeb(row);return b}
  if(v.state==='approved'){if(!nested)box.classList.add('ok');line('我已核准：TFS 目前的投票為「核准」（'+(v.me.name||'目前登入帳號')+'），不會重複投票。','aphead');line('「AI 審核通過」與「我已核准」是兩件事：AI 審核結果維持不變。','hint');bar.append(web('在 TFS 開啟'),close('關閉'));box.append(bar);return}
  if(v.state==='blocked'){
    if(!nested)box.classList.add('bad')
    line('未符合核准條件，不提供快捷核准：','aphead')
    const ul=node('ul');for(const b of v.blockers)ul.append(node('li',b.text));box.append(ul)
    if(v.threads.open.length)box.append(threadList(v.threads.open,'未解決的討論（'+v.threads.open.length+' 則）'))
    if(v.threads.unknown.length)box.append(threadList(v.threads.unknown,'狀態無法辨識的討論（'+v.threads.unknown.length+' 則）'))
    line('外掛不會略過這些條件；請在 TFS 處理後再按「PR 核准」重新檢查。','hint')
    const again=btn('重新檢查','small');again.onclick=()=>checkApproval(row)
    bar.append(web(),again,close('關閉'));box.append(bar);return
  }
  if(!nested)box.classList.add('ask')
  line('PR 核准前確認','aphead')
  const ul=node('ul',undefined,'apchecks'),ok=t=>{const li=node('li');li.append(icon('check','apok'),node('span',t));ul.append(li)}
  ok('AI 審核通過：'+v.ai.passed.map(b=>'「'+(b.botName||'Bot')+'」（'+b.scope+'）').join('、'))
  ok('審核版本與目前 PR 版本一致（Source '+shortSha(v.sourceSha)+'／Target '+shortSha(v.targetSha)+'）')
  ok('無未解決的有效討論'+(v.threads.resolved?'（已解決 '+v.threads.resolved+' 則）':''))
  ok('無其他審核者負面投票')
  ok('核准帳號：'+(v.me.name||'（未提供名稱）')+'（目前登入的 TFS 使用者，非 AI）')
  box.append(ul)
  for(const n of v.notices){const w=node('div',undefined,'chatwarn');w.setAttribute('role','note');w.append(node('p','⚠ '+n.text));box.append(w)}
  line('本次僅執行核准投票，不會由外掛合併或完成 PR。','hint');line('AI 審核結果維持不變。','hint')
  const yes=withIcon(btn(v.wasReviewer?'確認核准':'加入自己並核准','small approve is-ready'),'check');yes.onclick=()=>confirmApproval(row,v)
  bar.append(yes,close());box.append(bar)
}
/** The approval side of the listed PRs: local history and the last operation only (no TFS call). */
async function loadApprovals(keys){
  if(!keys||!keys.length)return
  // Answers are per PR and idempotent: a later single-PR read never discards a page read (no sequence gate).
  let r;try{r=await bridge.request('approval.list',{keys})}catch{return}
  if(!r)return
  const was=approvalOn;approvalOn=r.enabled!==false
  let changed=was!==approvalOn
  for(const k of keys){const next=r.items&&r.items[k]||null;if(JSON.stringify(next)!==JSON.stringify(approvalInfo.get(k)||null)){if(next)approvalInfo.set(k,next);else approvalInfo.delete(k);changed=true}}
  if(!approvalOn&&approvalNotes.size){approvalNotes.clear();changed=true}
  if(changed){if(lastPage)renderPage(lastPage);if(det&&keys.includes(det.key))renderDetail()}
}
bridge.on('approval.changed',d=>{if(d&&d.key)loadApprovals([d.key])})
function repaint(key){if(lastPage)renderPage(lastPage);if(det&&det.key===key)renderDetail()}
function paintSendButtons(){
  // Rows redraw only where their signature (which includes the Bot choice) changed.
  if(lastPage)renderPage(lastPage)
  if(det)renderDetail()
}
let dispatchKeys='',dispatchSeq=0
/** An answer older than what the panel holds: an earlier request of the PR, or an earlier save of the same request. */
const staleEntry=(next,cur)=>!!cur&&(next.requestId===cur.requestId?Date.parse(next.updatedAt)<Date.parse(cur.updatedAt):Date.parse(next.at)<Date.parse(cur.at))
/**
 * Dispatch records and the review history digest of the listed PRs, in one round of two batched calls (never one call
 * per PR, never on hover). The signature includes each row's Source/Target SHA, so a PR that moved gets its version
 * compared again; polling stays on the existing 20-second cycle and only while something is in flight.
 */
async function loadDispatch(keys,force=false){
  if(selectedKey&&!keys.includes(selectedKey))keys=[...keys,selectedKey]
  // Nothing listed: stop the pending poll and drop any answer still on its way.
  if(!keys.length){clearTimeout(dispatchTimer);dispatchTimer=0;dispatchKeys='';dispatchSeq++;return}
  const rowOf=k=>lastPage?.items.find(it=>it.type==='row'&&it.row.key===k)?.row||(selectedRow?.key===k?selectedRow:null)
  const sig=JSON.stringify([keys,botId,keys.map(k=>sendPicks.get(k)||''),keys.map(k=>{const r=rowOf(k);return r?[r.sourceCommit||'',r.targetCommit||'']:null})]);if(!force&&sig===dispatchKeys)return;dispatchKeys=sig
  const seq=++dispatchSeq
  let changed=false,reread=false;const moved=new Set()
  try{const r=await bridge.request('dispatch.status',{keys})||{};if(seq!==dispatchSeq)return;for(const k of keys){if(r[k]&&!staleEntry(r[k],dispatchInfo.get(k))&&JSON.stringify(r[k])!==JSON.stringify(dispatchInfo.get(k))){if(r[k].refreshedFor&&r[k].refreshedFor!==dispatchInfo.get(k)?.refreshedFor)reread=true;dispatchInfo.set(k,r[k]);changed=true;moved.add(k)}}}catch{}
  if(seq!==dispatchSeq)return
  // v0.8.0: a PR with a one-off Bot choice shows that Bot's own last request (read here with the others).
  const picked=keys.filter(k=>sendPicks.has(k))
  for(const k of [...pickInfo.keys()])if(!sendPicks.has(k)){pickInfo.delete(k);changed=true;moved.add(k)}
  if(picked.length)try{const r=await bridge.request('dispatch.botStatus',{items:picked.map(k=>({key:k,botId:sendPicks.get(k)}))})||{};if(seq!==dispatchSeq)return;for(const k of picked){const next=r[k]&&lowId(r[k].botId)===sendPicks.get(k)?r[k]:null,cur=pickInfo.get(k)||null;if(next&&cur&&staleEntry(next,cur))continue;if(JSON.stringify(next)!==JSON.stringify(cur)){if(next)pickInfo.set(k,next);else pickInfo.delete(k);changed=true;moved.add(k)}}}catch{}
  if(seq!==dispatchSeq)return
  // Each PR's digest is of the Bot whose record the list shows for it (never one Bot's record with another's history).
  const shownBots={};for(const k of keys){const b=sendPicks.get(k)||lowId(dispatchInfo.get(k)?.botId);if(b)shownBots[k]=b}
  try{const r=await bridge.request('reviewHistory.digests',{keys,botId,bots:shownBots})||{};if(seq!==dispatchSeq)return;for(const k of keys){const next=r[k]||null;if(JSON.stringify(next)!==JSON.stringify(reviewInfo.get(k)||null)){if(next)reviewInfo.set(k,next);else reviewInfo.delete(k);changed=true;moved.add(k)}}}catch{}
  if(seq!==dispatchSeq)return
  void loadApprovals(keys)
  if(reread)loadPage();else if(changed&&lastPage)renderPage(lastPage)
  // A new Bot report of the open PR: its AI section redraws in place and its local history is read again (expanded
  // entries, Markdown and scroll stay as they are).
  if(det&&moved.has(det.key)){renderDetail();loadDetailHistory()}
  // Only the latest query decides the next poll; an older one that finishes later changes nothing.
  clearTimeout(dispatchTimer)
  const waiting=[...dispatchInfo.values(),...pickInfo.values()].some(e=>keys.includes(e.prKey)&&(shouldPollBot(e)||reviewLagging(e,reviewInfo.get(e.prKey),rowOf(e.prKey))))
  if(waiting)dispatchTimer=setTimeout(()=>loadDispatch(keys,true),20000)
}
async function sendToBot(row,confirm=false,basis,skill,chat,chatToken){
  if(sending.has(row.key))return
  closeSendMenu(false)
  // v0.8.0: the one-off choice or the PR's default Bot; the worker checks it again (association, availability, settings).
  const t=sendTarget(row)
  if(!t.botId){dispatchNotes.set(row.key,{kind:'error',message:profiles.length?'沒有預設審核 Bot；請從送審按鈕旁的選單選擇本次要送的 Bot，或到「設定 → 審核 Bot」設定全域預設。':'請先到「設定 → 審核 Bot」關聯並選擇審核 Bot。'});repaint(row.key);return}
  if(!t.ok){dispatchNotes.set(row.key,{kind:'error',message:t.problem});repaint(row.key);return}
  sending.add(row.key);dispatchNotes.set(row.key,{kind:'busy'});repaint(row.key)
  let r
  // v0.9.0 `chat`: 'new' = a new review chat (otherwise the PR + Bot's last review chat is continued when it can be).
  if(!chat&&newChatPicks.has(row.key))chat='new'
  try{r=await bridge.request('dispatch.send',{key:row.key,botId:t.botId,manual:t.manual,confirm,...(basis?{basis}:{}),...(skill?{skill}:{}),...(chat?{chat}:{}),...(chatToken?{chatToken}:{}),...(t.profile?{settingsRev:t.profile.rev}:{})},{timeoutMs:skill==='install'?900000:240000})}
  catch(e){r={state:'error',error:{message:'沒有收到結果（'+e.message+'）；可能仍在送出，請稍後重新整理或到 Bot chat 確認，不要立即重送。'}}}
  sending.delete(row.key)
  // v0.8.0 the Bot's first send without the Skill: nothing was queued; the person chooses in the reminder (install and
  // continue, the complete brief, or cancel). The same request continues with that choice (one send, never two).
  if(r&&r.state==='skill'){dispatchNotes.delete(row.key);repaint(row.key);openSkillAsk({row,confirm,basis,chat,chatToken,bot:r.bot,skill:r.skill,busy:false,failed:r.failed||null,botBusy:r.busy||0});return}
  if(skillAsk&&skillAsk.row.key===row.key)closeSkillAsk(false)
  if(r&&r.skillNote)skillNoteToast(t.name,t.botId,r.skillNote)
  if(r&&r.entry)dispatchInfo.set(row.key,r.entry)
  const sent=!!r&&(r.state==='accepted'||r.state==='queued'||r.state==='sending')
  // Sent: the one-off choice ends here (the next request uses the default again). Not sent: kept, to check and retry.
  if(sent&&sendPicks.get(row.key)===t.botId)sendPicks.delete(row.key)
  if(sent)newChatPicks.delete(row.key)
  if(sent&&r.keptFirst)toast('已確認採用前次審核（請求 '+r.keptFirst+'）的第一個結果，這次審核接續原審核 Chat。')
  // v0.9.1 a new chat is confirmed before sending; only one that needed no confirmation (this environment cannot
  // continue chats at all: no SQLite history, an incomplete PR identity, an older Orca CLI) is still said at once.
  if(sent&&r.chat&&r.chat.action==='new'&&!r.chat.confirmNew&&r.chat.reason&&!['first','user_new'].includes(r.chat.reason))toast(r.chat.note||NEW_CHAT_REASONS[r.chat.reason]||r.chat.reason)
  // The confirmation keeps what this send asked for (the basis and the chat choice), so answering it sends the same request.
  if(r&&r.state==='confirm')dispatchNotes.set(row.key,{kind:'confirm',reasons:r.reasons||[],choices:Array.isArray(r.choices)?r.choices:null,chatChoices:Array.isArray(r.chatChoices)?r.chatChoices:null,bot:r.bot||null,chat:r.chat&&typeof r.chat==='object'?r.chat:null,basis:basis||undefined,chatPick:chat||undefined})
  else if(r&&(r.state==='error'||r.state==='busy'&&r.error))dispatchNotes.set(row.key,{kind:'error',message:(r.error&&r.error.message)||'未知錯誤'})
  else dispatchNotes.delete(row.key)
  repaint(row.key);refreshRelay()
  if(r&&r.state==='error'&&r.error&&r.error.code==='not_active')schedule(true)
  if(r&&r.state==='error'&&r.error&&r.error.code==='orca_too_old')showOrcaAlert(r.error.message)
  // The worker found the panel's Bot, settings or routing out of date: read them again, so what is shown is what it would send.
  if(r&&r.state==='error'&&r.error&&/^(bot_|settings_changed|target_unknown)/.test(r.error.code||'')){loadBots();loadRouting()}
  if(r&&r.state==='error'&&r.error&&r.error.code==='orca_too_old')loadComm()
  if(sent||r&&r.state==='busy')loadDispatch([row.key],true)
}
// ---- v0.8.0 shared Skill guide: one Bot's tfspr-review, the same in the first-run setup, when linking a Bot and in
// the send reminder. State always comes from the worker's skills.status (read from the Bot home); install / update /
// repair go through skills.apply (the v0.7.3 manager: Bot lock, backup, journal, refused while the Bot reviews).
const guideInfo=new Map(),guideOps=new Map(),guideMsg=new Map(),guideArmed=new Map(),guideMounts=new Map()
const guideBusy=id=>!!id&&guideOps.has(String(id).toLowerCase())
/** Shows the guide of `id` in `box` (context: wizard | link | send) and checks the Bot's Skill now. */
function mountSkillGuide(box,id,context){
  id=String(id||'').toLowerCase();if(!box||!id)return
  const prev=guideMounts.get(box)
  guideMounts.set(box,{id,context})
  if(!prev||prev.id!==id){guideMsg.delete(id);checkSkillGuide(id)}else drawSkillGuide(box)
}
function unmountSkillGuide(box){guideMounts.delete(box);box.hidden=true;box.replaceChildren()}
async function checkSkillGuide(id,fresh=false){
  id=String(id).toLowerCase()
  if(!fresh)guideInfo.delete(id)
  paintGuides(id)
  let r
  try{r=await bridge.request('skills.status',{botId:id,fresh},{timeoutMs:120000})}catch(e){r={ok:false,error:{message:e.message||'未知錯誤'}}}
  guideInfo.set(id,r);paintGuides(id)
  return r
}
function paintGuides(id){for(const [box,m] of guideMounts)if(m.id===id)drawSkillGuide(box);if(!$('onboarding').hidden&&wzStep===3)paintWizard()}
function drawSkillGuide(box){
  const m=guideMounts.get(box);if(!m)return
  const {id,context}=m,info=guideInfo.get(id),g=skillGuideOf(info),op=guideOps.get(id),msg=guideMsg.get(id)
  // Linking a Bot whose Skill is installed, current and readable: nothing to ask (no extra step for the person).
  if(context==='link'&&g.quiet&&!msg){box.hidden=true;box.replaceChildren();return}
  box.hidden=false;box.dataset.state=op?'busy':g.tone
  const wrap=node('div',undefined,'skguide')
  const head=node('p',undefined,'skghead'),chip=node('span',op?'處理中':{ok:'正常',warn:'需要注意',bad:'需要處理',busy:'檢查中',none:'—'}[g.tone]||'—','skgchip');chip.dataset.state=op?'busy':g.tone
  head.append(icon('checklist'),node('strong',g.title),chip);wrap.append(head)
  if(g.detail&&context!=='send')wrap.append(node('p',g.detail,'skgdetail'))
  if(g.reach)wrap.append(node('p',g.reach.text,'skgreach'+(g.reach.ok?' ok':'')))
  if(context==='wizard'&&info?.status?.state==='not_installed')wrap.append(node('p','也可以暫不安裝，直接按「完成設定」：送審照常進行並使用完整審核內容；之後可在「設定 → 審核 Bot → 共用審核 Skill」安裝，這個 Bot 第一次送審時也會再提醒一次。','hint'))
  if(context!=='send'){
    const bar=node('div',undefined,'row skgacts')
    const a=g.action
    if(a&&(a.kind!=='conflict'||context==='link')){
      const armed=a.confirm&&Date.now()-(guideArmed.get(id)||0)<8000
      const b=btn(op?(op==='install'?'安裝中…':op==='update'?'更新中…':'修復中…'):armed?'確定修復？':a.label,'small'+(a.kind==='conflict'?'':armed?' danger':' primary'),a.why||'')
      b.disabled=!!op||a.disabled
      b.onclick=()=>{
        if(a.kind==='conflict'){openSkillSettings(id);return}
        if(a.confirm&&!armed){guideArmed.set(id,Date.now());paintGuides(id);setTimeout(()=>paintGuides(id),8100);return}
        guideArmed.delete(id);runGuideOp(id,a.kind,info.status.state,a.confirm)
      }
      bar.append(b)
    }
    const again=btn('重新檢查','small ghost');again.disabled=!!op||!info;again.onclick=()=>{guideMsg.delete(id);checkSkillGuide(id,true)};bar.append(again)
    wrap.append(bar)
    if(a&&a.disabled&&a.why)wrap.append(node('p',a.why,'hint'))
    if(a&&a.kind==='conflict'&&context==='wizard')wrap.append(node('p','完成設定後，可到「設定 → 審核 Bot → 共用審核 Skill」檢視差異再決定；外掛不會直接覆蓋。','hint'))
  }
  if(msg){const p=node('p',msg.text,'wzstatus');p.dataset.state=msg.ok?'ok':'bad';p.setAttribute('role','status');wrap.append(p)}
  box.replaceChildren(wrap)
}
/** Install, update or (confirmed) repair one Bot's Skill, then read its integrity and agent access again. */
async function runGuideOp(id,kind,expect,confirm){
  if(guideOps.has(id))return
  guideOps.set(id,kind);guideMsg.delete(id);paintGuides(id)
  let r
  try{r=await bridge.request('skills.apply',{items:[{botId:id,expect,confirm:confirm===true}]},{timeoutMs:600000})}catch(e){r={ok:false,results:[],error:{message:e.message}}}
  const x=(r.results||[])[0]
  guideOps.delete(id)
  guideMsg.set(id,x?{ok:x.ok,text:(x.ok||/^安裝失敗/.test(x.message)?'':(kind==='install'?'安裝':kind==='update'?'更新':'修復')+'失敗：')+x.message}:{ok:false,text:'結果不明：'+(r.error?.message||'未收到回應')+'。請按「重新檢查」確認目前狀態。'})
  await checkSkillGuide(id,true)
  if(skillData)loadSkills()
}
/** The settings' Skill card filtered to this Bot (differences are reviewed and confirmed there). */
function openSkillSettings(id){
  const r=guideInfo.get(id),name=r?.name||bots.find(b=>b.id.toLowerCase()===id)?.name||''
  showManagement('botPanel');$('skillCard').open=true;$('skillFilter').value=name
  const go=()=>{const row=skillRows().find(b=>b.id.toLowerCase()===id);if(row&&SKILL_CONFIRM.includes(row.state)&&!skillOpen.has(row.id)){skillOpen.add(row.id);loadSkillDiff(row.id)}paintSkills();$('skillCard').scrollIntoView({block:'start'});$('skillFilter').focus()}
  if(skillData)go();else loadSkills().then(go)
}
const hintedSkill=new Set()
/** After a send: the install that just ran, or one hint per Bot and session (update, repair, a conflict). Never blocks. */
function skillNoteToast(name,id,note){
  if(note.state==='installed'){toast('已為 Bot「'+name+'」安裝共用審核 Skill，審核已送出。'+(note.message?' '+note.message:''));guideInfo.delete(id);return}
  if(note.state==='skipped'||hintedSkill.has(id))return
  hintedSkill.add(id)
  toast('Bot「'+name+'」的共用審核 Skill：'+note.message+' 可到「設定 → 審核 Bot → 共用審核 Skill」處理；本次送審照常進行。')
}

// The send reminder: once per Bot, the first formal send (or re-review) while its Skill is not installed.
let skillAsk=null,skillAskFocus=null
function openSkillAsk(o){
  const first=!skillAsk
  skillAsk=o
  if(first){skillAskFocus=document.activeElement;for(const el of $('app').children)if(el.id!=='skillAsk'&&el.tagName!=='SCRIPT'){el.dataset.askInert=el.inert?'1':'';el.inert=true}}
  const id=String(o.bot?.id||'').toLowerCase()
  guideInfo.set(id,{ok:true,botId:id,name:o.bot?.name||'',agent:'',status:o.skill||{state:'not_installed'},busy:o.botBusy||0,official:{version:o.skill?.availableVersion||''}})
  guideMounts.set($('skillAskGuide'),{id,context:'send'})
  paintSkillAsk()
  $('skillAsk').hidden=false
  if(first)$('skillAskTitle').focus()
}
function paintSkillAsk(){
  const a=skillAsk;if(!a)return
  const name=a.bot?.name||'這個 Bot'
  $('skillAskTitle').textContent=a.failed?'Skill 安裝失敗，尚未送審':'Bot「'+name+'」尚未安裝共用審核 Skill'
  $('skillAskLead').textContent=a.failed?'PR #'+a.row.id+' 沒有送出。可以改用包含完整協議的審核內容繼續，或取消送審。':'這是「'+name+'」'+(a.bot?.label?'（'+a.bot.label+'）':'')+'第一次正式送審。'+SKILL_PURPOSE
  drawSkillGuide($('skillAskGuide'))
  const st=$('skillAskStatus')
  if(a.busy){st.dataset.state='busy';st.textContent=a.busy==='install'?'正在安裝 Skill，完成並驗證後才會送出審核…':'正在送出審核…'}
  else if(a.failed){st.dataset.state='bad';st.textContent=/^安裝失敗/.test(a.failed.message)?a.failed.message:'安裝失敗：'+a.failed.message}
  else if(a.botBusy){st.dataset.state='warn';st.textContent='這個 Bot 還有 '+(a.botBusy>0?a.botBusy+' 個':'')+'進行中的審核，現在不能安裝 Skill（不會強制中斷）；可以先使用完整審核內容送出。'}
  else{st.dataset.state='';st.textContent=''}
  $('skillAskInstall').hidden=!!a.failed
  $('skillAskInstall').disabled=!!a.busy||!!a.botBusy
  $('skillAskSkip').textContent=a.failed?'使用完整審核內容繼續':'暫不安裝，使用完整審核內容繼續'
  $('skillAskSkip').disabled=!!a.busy
  $('skillAskCancel').disabled=!!a.busy
}
function closeSkillAsk(restore=true){
  if(!skillAsk)return
  const key=skillAsk.row.key
  skillAsk=null;$('skillAsk').hidden=true;guideMounts.delete($('skillAskGuide'))
  for(const el of $('app').children)if(el.id!=='skillAsk'&&el.tagName!=='SCRIPT'){el.inert=el.dataset.askInert==='1';delete el.dataset.askInert}
  // Back to where the person was; the PR's send button when that element was redrawn meanwhile.
  const back=skillAskFocus&&skillAskFocus!==document.body&&document.contains(skillAskFocus)?skillAskFocus:[...document.querySelectorAll('button[data-send]')].find(b=>b.dataset.send===key&&!b.hidden)
  if(restore&&back)back.focus()
  skillAskFocus=null
}
/** One choice, one request: the buttons stay disabled until the worker answers (no second send can start). */
async function answerSkillAsk(choice){
  const a=skillAsk;if(!a||a.busy)return
  a.busy=choice;paintSkillAsk()
  await sendToBot(a.row,a.confirm,a.basis,choice,a.chat,a.chatToken)
  // Still this reminder: the send stopped before reaching the worker (its reason is in the PR's note) → show it.
  if(skillAsk===a)closeSkillAsk()
}
$('skillAskInstall').onclick=()=>answerSkillAsk('install')
$('skillAskSkip').onclick=()=>answerSkillAsk('skip')
$('skillAskCancel').onclick=()=>{if(!skillAsk||skillAsk.busy)return;const key=skillAsk.row.key;dispatchNotes.delete(key);repaint(key);closeSkillAsk()}
/** Keeps Tab inside an open dialog. */
function trapFocus(e,dialog){
  const items=[...dialog.querySelectorAll('button,select,input,[tabindex]:not([tabindex="-1"])')].filter(el=>!el.disabled&&!el.hidden&&el.offsetParent!==null)
  if(!items.length){e.preventDefault();return}
  const first=items[0],last=items[items.length-1]
  if(e.shiftKey&&(document.activeElement===first||!dialog.contains(document.activeElement))){e.preventDefault();last.focus()}
  else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus()}
}

// ---- v0.8.0 associated Bots: list, link, edit, unlink (the Orca Bots, their chats, Souls and Skills are never changed) ----
const typeOptions=sel=>{if(sel.options.length)return;for(const [k,v] of Object.entries(REVIEW_TYPES))sel.append(new Option(v,k))}
function skillSummaryOf(id){const r=skillRows().find(b=>b.id.toLowerCase()===id);return !skillData?'Skill 讀取中':!r?'Skill 無法確認':'Skill：'+skillText(r.state)+(r.installedVersion&&r.state==='current'?' '+r.installedVersion:'')}
let unlinkArmed='',unlinkPlan=null
function renderProfiles(){
  const ul=$('botProfiles');if(!ul)return
  const items=profiles.map(p=>{
    const li=node('li',undefined,'bprof'+(p.global?' global':'')+(!p.listed||p.paused?' bad':''))
    const head=node('div',undefined,'bphead'),name=node('strong',p.currentName||p.name||'（名稱未知）','bpname')
    name.title=(p.currentName||p.name||'')+'\nBot ID：'+p.botId+(p.currentName&&p.name&&p.currentName!==p.name?'\n關聯時名稱：'+p.name:'')
    head.append(icon('bot'),name)
    if(p.global)head.append(node('span','全域預設','bptag g'))
    head.append(node('span',p.label,'bptag t'))
    if(!p.listed)head.append(node('span','Bot 不存在','bptag bad'));else if(p.paused)head.append(node('span','已暫停','bptag bad'))
    const facts=node('p',undefined,'bpfacts')
    facts.append(node('span','Agent '+(p.agent||'—')),node('span',modeText(p.mode)),node('span',p.mode==='direct'?'Model '+(p.model||'Orca 預設')+(p.effort?' · Effort '+p.effort:''):'Model 由 Home Chat 決定'),node('span',skillSummaryOf(p.botId)))
    const acts=node('div',undefined,'bpacts'),edit=btn('編輯設定','small');edit.onclick=()=>editProfile(p.botId);acts.append(edit)
    if(!p.global&&p.listed&&!p.paused){const g=btn('設為全域預設','small ghost');g.onclick=()=>selectGlobal(p.botId);acts.append(g)}
    const un=btn(unlinkArmed===p.botId?'確認解除關聯':'解除關聯','small ghost'+(unlinkArmed===p.botId?' danger':''),'只移除外掛的關聯與設定；Orca 的 Bot、Chat、Soul、Skills 與審核歷程都保留');un.onclick=()=>unlinkBot(p.botId);acts.append(un)
    li.append(head,facts,acts)
    if(unlinkPlan&&unlinkPlan.botId===p.botId)li.append(unlinkBox(p))
    return li
  })
  if(!items.length)items.push(node('li','尚未關聯任何 Bot。從上方「全域預設」選擇一個 Bot，或在下方關聯其他 Bot。','muted'))
  ul.replaceChildren(...items)
  $('botProfilesHead').textContent='已關聯的 Bot（'+profiles.length+'）'
  fillLinkForm()
}
function fillLinkForm(){
  typeOptions($('linkType'))
  const rest=bots.filter(b=>!profileOf(b.id)),keep=$('linkBot').value
  $('linkBot').replaceChildren(...(rest.length?rest.map(b=>{const o=new Option(b.name+(b.paused?'（已暫停）':''),b.id.toLowerCase());return o}):[new Option(bots.length?'Orca 的 Bot 都已關聯':'沒有可關聯的 Bot','')]))
  if(rest.some(b=>b.id.toLowerCase()===keep))$('linkBot').value=keep
  $('linkGo').disabled=!rest.length;$('linkCustomRow').hidden=$('linkType').value!=='custom'
}
$('linkType').onchange=()=>fillLinkForm()
$('linkGo').onclick=async()=>{
  const id=$('linkBot').value;if(!id)return
  $('linkGo').disabled=true;$('linkStatus').textContent='關聯中…'
  try{
    const r=await withSaveMask($('linkGo'),()=>bridge.request('bot.link',{botId:id,reviewType:$('linkType').value,customType:$('linkCustom').value.trim(),mode:$('linkMode').value}))
    $('linkStatus').textContent=r&&r.ok?'已關聯「'+(r.profile.currentName||r.profile.name)+'」'+(r.global?'，並設為全域預設（目前沒有全域預設）':'')+'。可在下方「派送設定」調整 Model 與 Effort。':'未關聯：'+(r?.error?.message||'未知錯誤')
    if(r&&r.ok){$('linkCustom').value='';await loadBots();mountSkillGuide($('linkSkill'),id,'link')}
  }catch(e){$('linkStatus').textContent='未關聯：'+(e.message||'未知錯誤')}
  fillLinkForm()
}
function editProfile(id){
  commBotId=id;for(const el of [document.querySelector('input[name=dispatchMode]'),$('commModel'),$('commEffort'),$('commType')])delete el.dataset.touched
  dispatchCfg=null;commModels=null;$('commSaveStatus').textContent='';$('commCard').open=true;paintComm();loadComm()
  $('commCard').scrollIntoView({block:'start',behavior:'smooth'});$('commBot').focus()
}
const projectName=id=>{const p=(inv.projects||projects||[]).find(x=>x.id.toLowerCase()===id);return p?pname(p.id,p.name):'專案（'+id.slice(0,8)+'…）'}
/** Unlinks after a second press; a Bot still used as a default asks what those places should do first. */
async function unlinkBot(id,o={}){
  if(!o.resolution&&unlinkArmed!==id){unlinkArmed=id;unlinkPlan=null;renderProfiles();setTimeout(()=>{if(unlinkArmed===id){unlinkArmed='';renderProfiles()}},6000);return}
  unlinkArmed=''
  try{
    const r=await withSaveMask($('linkGo'),()=>bridge.request('bot.unlink',{botId:id,...o}),'解除關聯中…')
    if(r&&r.ok){unlinkPlan=null;$('linkStatus').textContent='';toast('已解除關聯；Orca 的 Bot 與審核歷程都保留。'+(r.moved?'原本使用它的 '+r.moved+' 個地方已'+(r.to?'改指定其他 Bot。':'改為繼承上一層。'):''));await loadBots();loadRouting();return}
    if(r?.error?.code==='bot_in_use'){unlinkPlan={botId:id,refs:r.refs,count:r.count,message:r.error.message};renderProfiles();return}
    unlinkPlan=null;toast('未解除關聯：'+(r?.error?.message||'未知錯誤'))
  }catch(e){toast('未解除關聯：'+(e.message||'未知錯誤'))}
  renderProfiles()
}
function unlinkBox(p){
  const plan=unlinkPlan,box=node('div',undefined,'bpunlink'),refs=plan.refs||{scopes:[]}
  box.append(node('p',plan.message,'rt-warn'))
  const ul=node('ul',undefined,'rt-notes')
  if(refs.global)ul.append(node('li','全域預設 Bot'))
  for(const sc of refs.scopes||[]){for(const id of sc.projects)ul.append(node('li','專案：'+projectName(id)));for(const r of sc.repos)ul.append(node('li','存放庫：'+(projectName(r.projectId))+' / '+((inv.repos||[]).find(x=>x.id.toLowerCase()===r.repoId)?.name||r.repoId.slice(0,8)+'…')))}
  box.append(ul)
  const others=profiles.filter(x=>x.botId!==p.botId&&x.listed&&!x.paused)
  const bar=node('div',undefined,'row'),inherit=btn('改為繼承上一層','small',refs.global?'全域預設會改為「未設定」；專案與存放庫改為繼承上一層':'專案與存放庫改為繼承上一層');inherit.onclick=()=>unlinkBot(p.botId,{resolution:'inherit'})
  bar.append(inherit)
  if(others.length){const sel=document.createElement('select');sel.setAttribute('aria-label','改指定的 Bot');for(const x of others)sel.append(new Option((x.currentName||x.name)+' · '+x.short,x.botId));const go=btn('改指定並解除','small');go.onclick=()=>unlinkBot(p.botId,{resolution:'reassign',to:sel.value});bar.append(sel,go)}
  const no=btn('取消','small ghost');no.onclick=()=>{unlinkPlan=null;renderProfiles()};bar.append(no)
  box.append(bar,node('p','不會自動改送其他 Bot：請明確選擇。解除關聯不會刪除 Orca 的 Bot、Chat、Soul、Skills 或審核歷程。','hint'))
  return box
}
/** The guide card stays on the Bot page; it asks for attention only while no usable Bot exists. */
function showGuide(on){
  $('botGuide').classList.toggle('attention',on)
  // v0.7.3: the cards fold by their title; the guide opens by itself only while no usable Bot exists.
  if(on)$('botGuide').open=true
  $('botGuideLead').textContent=on?'還沒有可用的審核 Bot，暫時無法「送 Bot 審核」；仍可用「複製審核訊息」。':'要新增另一個審核 Bot 時，同樣在 Orca 建立後回到這裡選擇。'
}
function paintBotState(){
  const usable=bots.filter(b=>!b.paused),bot=bots.find(b=>b.id===botId&&!b.paused)
  if(botReadFailed)setCardState('botState','bad','讀取失敗')
  else if(!introState.botsLoaded)setCardState('botState','busy','讀取中')
  else if(!usable.length)setCardState('botState','none','未設定')
  else if(!bot)setCardState('botState','warn','未選擇')
  else setCardState('botState','ok','使用中：'+bot.name)
}

// ---- v0.7.1 Soul reference templates: choose, read (preview or Markdown), copy. Nothing is written to any Bot. ----
let soulTemplates=null,soulId='',soulSource=false
async function loadSoul(){
  if(!soulTemplates){
    try{const r=await bridge.request('soul.templates');if(!r||!r.ok||!Array.isArray(r.templates)||!r.templates.length)throw new Error(r?.error||'沒有可用的範本')
      soulTemplates=r.templates;$('soulError').hidden=true}
    catch(e){$('soulError').hidden=false;$('soulError').textContent='無法讀取 Soul 範本：'+(e.message||'未知錯誤');return}
  }
  if(!soulTemplates.some(t=>t.id===soulId))soulId=(soulTemplates.find(t=>t.recommended)||soulTemplates[0]).id
  renderSoulList();renderSoul()
}
function renderSoulList(){
  const list=$('soulList')
  list.replaceChildren(...soulTemplates.map(t=>{
    const b=node('button',undefined,'soulitem');b.type='button';b.dataset.id=t.id;b.setAttribute('role','radio');b.setAttribute('aria-checked',String(t.id===soulId));b.tabIndex=t.id===soulId?0:-1
    const head=node('span',undefined,'soulitemhead');head.append(node('strong',t.name));if(t.recommended)head.append(node('span','推薦','pill rec'))
    b.append(head,node('span',t.focus.join('・'),'soulitemfocus'))
    b.onclick=()=>{soulId=t.id;renderSoulList();renderSoul();list.querySelector('[aria-checked=true]')?.focus()}
    return b
  }))
}
$('soulList').onkeydown=e=>{
  if(!soulTemplates||!['ArrowDown','ArrowUp','ArrowRight','ArrowLeft','Home','End'].includes(e.key))return
  e.preventDefault();const i=soulTemplates.findIndex(t=>t.id===soulId),n=soulTemplates.length
  const next=e.key==='Home'?0:e.key==='End'?n-1:(i+(e.key==='ArrowDown'||e.key==='ArrowRight'?1:-1)+n)%n
  soulId=soulTemplates[next].id;renderSoulList();renderSoul();$('soulList').querySelector('[aria-checked=true]').focus()
}
function renderSoul(){
  const t=soulTemplates?.find(x=>x.id===soulId);if(!t)return
  $('soulView').hidden=false;$('soulName').textContent=t.name;$('soulBadge').hidden=!t.recommended;$('soulSummary').textContent=t.summary
  $('soulFocus').replaceChildren(...t.focus.map(f=>node('li',f)))
  $('soulPreview').replaceChildren(renderMarkdown(t.markdown,document,{onLink:()=>{}}))
  $('soulSource').value=t.markdown;$('soulSource').rows=Math.min(40,t.markdown.split('\n').length+1)
  $('soulCopyStatus').textContent='';$('soulSlot').replaceChildren()
  paintSoulMode()
}
function paintSoulMode(){$('soulPreview').hidden=soulSource;$('soulSource').hidden=!soulSource;$('soulModePreview').setAttribute('aria-pressed',String(!soulSource));$('soulModeSource').setAttribute('aria-pressed',String(soulSource))}
$('soulModePreview').onclick=()=>{soulSource=false;paintSoulMode()}
$('soulModeSource').onclick=()=>{soulSource=true;paintSoulMode()}
$('soulCopy').onclick=async()=>{
  const t=soulTemplates?.find(x=>x.id===soulId);if(!t)return
  const b=$('soulCopy');b.disabled=true;$('soulCopyStatus').textContent='正在複製…'
  let r={copied:false,reason:'剪貼簿寫入失敗'}
  try{r=await bridge.request('clipboard.writeSoulTemplate',{id:t.id})}catch(e){r={copied:false,reason:e.message||'剪貼簿寫入失敗'}}
  b.disabled=false
  if(r.copied){$('soulSlot').replaceChildren();$('soulCopyStatus').textContent='已複製「'+t.name+'」，請貼到 Orca Bot 的 SOUL.md。'}
  else{soulSource=true;paintSoulMode();const f=$('soulSource');$('soulCopyStatus').textContent='';f.value=t.markdown;$('soulSlot').replaceChildren(node('p','未自動複製（'+r.reason+'）。下方原文已全選，請按 Ctrl+C，再貼到 Bot 的 SOUL.md。','alert warn'));f.focus();f.select()}
}

// ---- v0.7.1 folder browser (data storage): this computer's drives and folders, read through the worker ---------
// Orca has no folder picker for plugins. Choosing only fills the path field; the data center checks it before use.
const FOLDER_UI={wz:{browser:'wzBrowser',button:'wzBrowse',input:'wzPath',picked:()=>{wzChecked=null;$('wzCheckResult').hidden=true;paintWizard();checkStorage()}},dc:{browser:'dcBrowser',button:'dcBrowse',input:'dcPath',picked:()=>{if(dcChecked)clearDcCheck();$('dcApplyStatus').textContent='';$('dcCheck').click()}}}
const folderSeq={wz:0,dc:0}
function closeFolderBrowser(k){const u=FOLDER_UI[k];$(u.browser).hidden=true;$(u.browser).replaceChildren();$(u.button).setAttribute('aria-expanded','false')}
function toggleFolderBrowser(k){
  const u=FOLDER_UI[k]
  if(!$(u.browser).hidden){closeFolderBrowser(k);return}
  $(u.browser).hidden=false;$(u.button).setAttribute('aria-expanded','true')
  // Start at the typed folder when it exists, else at its parent, else at the drives.
  const typed=$(u.input).value.trim()
  browseFolder(k,typed,true)
}
async function browseFolder(k,path,fallback=false){
  const u=FOLDER_UI[k],box=$(u.browser),seq=++folderSeq[k]
  box.replaceChildren(node('p','正在讀取…','muted'))
  let r
  try{r=await bridge.request('folders.list',{path},{timeoutMs:30000})}catch(e){r={ok:false,path,message:e.message||'讀取失敗'}}
  if(seq!==folderSeq[k]||box.hidden)return
  if(!r.ok&&fallback&&path){const up=path.replace(/[\\/]+$/,'').replace(/[\\/][^\\/]*$/,'');return browseFolder(k,/^[A-Za-z]:$/.test(up)?up+'\\':up===path?'':up,true)}
  renderFolders(k,r)
}
function renderFolders(k,r){
  const u=FOLDER_UI[k],box=$(u.browser)
  box.replaceChildren()
  const head=node('div',undefined,'fbhead'),crumb=node('code',r.path||'本機磁碟','fbpath')
  const up=btn('上一層','small','回到上一層資料夾');up.disabled=!r.path;up.onclick=()=>browseFolder(k,r.ok&&r.parent?r.parent:'')
  const close=btn('關閉','small ghost');close.onclick=()=>{closeFolderBrowser(k);$(u.button).focus()}
  head.append(up,crumb,close);box.append(head)
  if(!r.ok){box.append(node('p',r.message,'alert warn'));const drives=btn('回到磁碟清單','small');drives.onclick=()=>browseFolder(k,'');box.append(drives);return}
  const list=node('ul',undefined,'fblist');list.setAttribute('aria-label',r.path?'子資料夾':'磁碟')
  if(!r.path){
    for(const d of r.drives){
      const li=node('li'),b=btn('','fbitem');b.disabled=!d.usable
      b.append(icon('db'),node('span',d.root+(d.label?' '+d.label:''),'fbname'),node('span',d.usable?(d.freeBytes!=null?'可用 '+sizeText(d.freeBytes):''):d.type==='Network'?'網路磁碟機（不支援）':d.type==='CDRom'?'光碟機（不支援）':'無法使用','muted'))
      b.onclick=()=>browseFolder(k,d.root);li.append(b);list.append(li)
    }
    if(!r.drives.length)list.append(node('li','找不到本機磁碟。','muted'))
  }else{
    for(const f of r.folders){
      const li=node('li'),b=btn('','fbitem');b.title=f.path
      b.append(icon('folder'),node('span',f.name,'fbname'));if(f.dataCenter)b.append(node('span','資料中心','pill dc'))
      b.onclick=()=>browseFolder(k,f.path);li.append(b);list.append(li)
    }
    if(!r.folders.length)list.append(node('li','沒有子資料夾。','muted'))
    if(r.truncated)list.append(node('li','只列出前 500 個資料夾；其餘請直接輸入路徑。','muted'))
  }
  box.append(list)
  if(r.path){
    const foot=node('div',undefined,'fbfoot')
    if(r.dataCenter)foot.append(node('p','這個資料夾是既有的資料中心（建立於 '+fullTime(r.dataCenter.createdAt)+'）。','hint'))
    const pick=btn('選擇這個資料夾','small primary');pick.disabled=/^[A-Za-z]:\\?$/.test(r.path)
    if(pick.disabled)foot.append(node('p','不可直接使用磁碟根目錄，請進入其中的資料夾，或選好後在路徑後面補上新資料夾名稱。','hint'))
    pick.onclick=()=>{$(u.input).value=r.path;closeFolderBrowser(k);$(u.input).focus();u.picked()}
    foot.append(pick);box.append(foot)
  }
  box.querySelector('.fblist button:not(:disabled)')?.focus()
}
$('dcBrowse').onclick=()=>toggleFolderBrowser('dc')

// ---- v0.7.1 personal preferences: a read-only summary of what the list controls set ----------------------------
function renderPrefsSummary(){
  const dl=$('prefsSummary');dl.replaceChildren()
  const add=(k,v)=>dl.append(node('dt',k),node('dd',v))
  add('檢視模式',{compact:'精簡',detail:'詳細',table:'表格'}[prefs.viewMode]||prefs.viewMode)
  add('分組方式',GROUP_LABEL[prefs.groupMode]||prefs.groupMode)
  add('PR 排序',[...$('sort').options].find(o=>o.value===prefs.sort)?.textContent||prefs.sort)
  add('群組排序',prefs.groupMode==='none'?'（混合清單不分組）':[...$('groupSort').options].find(o=>o.value===prefs.groupSort)?.textContent||prefs.groupSort)
  add('每頁筆數',String(prefs.pageSize))
  add('PR 詳情',prefs.detailLayout==='full'?'只看詳情（寬面板）':'並排顯示')
  add('查詢範圍',RANGE_LABEL[prefs.range]||prefs.range)
  add('收藏專案',prefs.favorites.length?prefs.favorites.length+' 個':'無')
  const a=prefs.autoSync
  add('背景自動同步',a.enabled?'每 '+intervalLabel(a.intervalSec):'已關閉')
  add('桌面通知',a.notify?(a.notifyScope==='review'?'僅待我審核的新 PR':'全部新 PR'):'已關閉')
}

// Searchable controls adapt the existing select values and change handlers; queries stay unchanged.
function syncPickers(){for(const [id,picker]of pickers){if(!picker.select.isConnected){picker.dispose();pickers.delete(id)}else picker.sync()}}
/**
 * One picker for every select. `multiple`: checkboxes, search, select all, clear, a count and a done button; ticking keeps
 * the list open and only updates the select; closing (outside click, Escape, Tab out, done) fires one `change` if the
 * chosen set differs from the one at opening. `exclusive(value)` marks radio-like options (a query range, all
 * statuses) that replace every other choice; `fallback()` is chosen when nothing else is.
 */
function searchableSelect(target,config={}){
  const select=typeof target==='string'?$(target):target,id=select.id||('picker-'+(++pickerSerial))
  if(pickers.has(id))return pickers.get(id)
  select.id=id
  const multi=!!config.multiple;if(multi)select.multiple=true
  const label=config.label||$(select.getAttribute('aria-labelledby'))?.textContent||select.getAttribute('aria-label')||select.closest('label')?.querySelector('span')?.textContent||select.title||'選項'
  const wrap=node('div',undefined,'combo selectcombo'+(multi?' multicombo':'')),input=node('input',undefined,'control-input'),toggle=btn('','combobtn','展開'+label+'清單'),clear=btn('','combobtn clearbtn','清除'+label),list=node('div',undefined,'picker-options')
  const body=multi?node('div',undefined,'picker-body'):list
  const primary=!!select.closest('.primaryfilters'),defaultValue=config.defaultValue??(id==='context'?'range:all':id==='status'?'active':'')
  const clearable=config.clearable??primary,searchable=config.searchable!==false
  toggle.append(chevron());clear.append(icon('close'));clear.hidden=true
  clear.type='button';clear.tabIndex=-1;clear.classList.remove('btn');clear.setAttribute('aria-label',config.clearLabel||'清除'+label);if(config.clearLabel)clear.title=config.clearLabel
  if(config.wrapId)wrap.id=config.wrapId;if(config.toggleId)toggle.id=config.toggleId;if(config.clearId)clear.id=config.clearId
  input.readOnly=!searchable;wrap.classList.toggle('selectonly',!searchable)
  select.hidden=true;select.before(wrap);wrap.append(input,clear,toggle,list)
  input.id=config.inputId||id+'Search';input.autocomplete='off';input.setAttribute('role','combobox');input.setAttribute('aria-autocomplete',searchable?'list':'none');input.setAttribute('aria-expanded','false');input.setAttribute('aria-label',label);if(select.hasAttribute('aria-labelledby'))input.setAttribute('aria-labelledby',select.getAttribute('aria-labelledby'))
  list.id=config.listId||id+'Options';list.hidden=true
  if(multi){body.id=id+'Listbox';list.classList.add('multi');list.setAttribute('role','group');list.setAttribute('aria-label',label+'（可複選）');body.setAttribute('aria-multiselectable','true')}
  body.setAttribute('role','listbox');body.setAttribute('aria-label',label+'選項');input.setAttribute('aria-controls',body.id);toggle.setAttribute('aria-controls',list.id);toggle.setAttribute('aria-expanded','false')
  toggle.type='button';toggle.tabIndex=-1;toggle.setAttribute('aria-label','展開'+label+'清單');toggle.classList.remove('btn')
  let typed=false,composing=false,index=0,choices=[],snapshot=null,quiet=false,countEl=null
  const exclusive=o=>!!config.exclusive?.(o.value)
  const values=()=>[...select.selectedOptions].map(o=>o.value)
  const fallback=()=>{const v=config.fallback?.();const o=v==null?null:[...select.options].find(x=>x.value===v);if(o)o.selected=true}
  const summaryOf=()=>{
    if(config.summary)return config.summary()
    const sel=[...select.selectedOptions],own=sel.filter(o=>!exclusive(o))
    if(!own.length){const t=sel[0]?.textContent||config.emptyText||'全部';return {text:t,title:label+'：'+t}}
    const s=choiceSummary(own.map(o=>config.labelOf?config.labelOf(o):o.textContent),'')
    const titles=own.map(o=>config.titleOf?config.titleOf(o):(o.title&&o.title!==o.textContent?o.textContent+'（'+o.title+'）':o.textContent))
    return {text:s.text,title:label+(titles.length===1?'：'+titles[0]:'：已選 '+titles.length+' 項\n'+titles.join('\n'))}
  }
  const selectedText=()=>multi?summaryOf().text:select.selectedOptions[0]?.textContent||''
  const isDefault=()=>multi?(config.isDefault?config.isDefault(values()):!values().some(v=>!config.exclusive?.(v))):select.value===defaultValue
  const sync=()=>{input.disabled=select.disabled;toggle.disabled=select.disabled;clear.disabled=select.disabled;clear.hidden=!clearable||isDefault();wrap.classList.toggle('has-clear',!clear.hidden);wrap.classList.toggle('is-disabled',select.disabled);input.classList.toggle('set',select.classList.contains('set'));input.title=multi?summaryOf().title:select.title||select.selectedOptions[0]?.title||selectedText();if(select.disabled)close();if(list.hidden){input.value=selectedText();input.setAttribute('aria-expanded','false')}else render()}
  const close=()=>{
    list.hidden=true;typed=false;wrap.classList.remove('is-open');toggle.setAttribute('aria-expanded','false');input.setAttribute('aria-expanded','false');input.removeAttribute('aria-activedescendant');input.value=selectedText()
    // One change per opening, and only for a different set: no query for an unchanged choice.
    if(multi&&snapshot){const before=snapshot;snapshot=null;if(!sameSet(before,values()))select.dispatchEvent(new Event('change',{bubbles:true}));input.value=selectedText();input.title=summaryOf().title}
  }
  const refocus=()=>{quiet=true;input.focus();quiet=false}
  const choose=option=>{if(!option||option.disabled)return;const changed=select.value!==option.value;select.value=option.value;close();if(changed)select.dispatchEvent(new Event('change',{bubbles:true}));sync();input.focus();close()}
  /** Multiple choice: tick or untick; a radio-like option replaces the others, and nothing ticked falls back. */
  const tick=option=>{
    if(!option||option.disabled)return
    if(exclusive(option))for(const o of select.options)o.selected=o===option
    else{option.selected=!option.selected;for(const o of select.options)if(exclusive(o))o.selected=false;if(!select.selectedOptions.length)fallback()}
    render()
  }
  const matching=()=>{const q=searchable&&typed?input.value.trim().toLocaleLowerCase():'',terms=q.split(/\s+/).filter(Boolean);return [...select.options].filter(o=>{const text=(o.textContent+' '+(o.parentElement.label||'')+' '+o.title).toLocaleLowerCase();return terms.every(term=>text.includes(term))})}
  const selectAll=()=>{const m=matching().filter(o=>!o.disabled&&!exclusive(o));if(!m.length)return;for(const o of select.options)if(exclusive(o))o.selected=false;for(const o of m)o.selected=true;render()}
  const clearAll=()=>{for(const o of select.options)o.selected=false;fallback();render()}
  if(multi){
    const bar=node('div',undefined,'picker-toolbar'),acts=node('span',undefined,'picker-acts'),foot=node('div',undefined,'picker-footer')
    countEl=node('span','','picker-count');countEl.setAttribute('aria-live','polite')
    const all=btn('全選','small picker-act',config.allTitle||'勾選目前清單（含搜尋結果）中的所有項目'),none=btn('清除','small picker-act',config.clearTitle||'取消所有勾選（不限'+label+'）')
    all.onclick=selectAll;none.onclick=clearAll;acts.append(all,none)
    for(const a of config.actions||[]){const b=btn(a.label,'small picker-act',a.title);b.onclick=()=>{a.run(select);render()};acts.append(b)}
    const done=btn('完成','small primary picker-done','套用勾選並關閉選單');done.onclick=()=>{close();refocus()}
    bar.append(countEl,acts);foot.append(node('span',config.footHint||'可複選；關閉選單後才查詢','picker-foothint'),done);list.append(bar,body,foot)
    for(const b of list.querySelectorAll('button'))b.onmousedown=e=>e.preventDefault()
    list.addEventListener('keydown',e=>{if(e.key==='Escape'&&!e.isComposing){e.preventDefault();e.stopPropagation();close();refocus()}})
    wrap.addEventListener('focusout',e=>{if(!list.hidden&&!wrap.contains(e.relatedTarget))close()})
  }
  function render(){
    const matches=matching()
    choices=matches.slice(0,80);if(index<0||index>=choices.length)index=Math.max(0,choices.findIndex(o=>multi?o.selected:o.value===select.value));if(choices[index]?.disabled)index=choices.findIndex(o=>!o.disabled);body.replaceChildren()
    let group=null,container=body
    choices.forEach((o,i)=>{
      const parent=o.parentElement.tagName==='OPTGROUP'?o.parentElement:null
      if(parent!==group){
        group=parent;container=body
        if(parent){
          container=node('div',undefined,'picker-section');container.setAttribute('role','group')
          const heading=node('div',undefined,'picker-group'),headingId=id+'-heading-'+i
          heading.id=headingId;heading.title=parent.title||parent.label;heading.setAttribute('role','presentation');container.setAttribute('aria-labelledby',headingId)
          if(parent.dataset.projectId){
            container.dataset.projectId=parent.dataset.projectId;heading.classList.add('picker-project')
            const text=node('span',undefined,'picker-heading');text.append(node('span',parent.dataset.projectCode,'picker-code'))
            if(parent.dataset.projectDescription)text.append(node('span',parent.dataset.projectDescription,'picker-description'))
            heading.append(icon('project'),text)
          }else heading.textContent=parent.label
          container.append(heading);body.append(container)
        }
      }
      const on=multi?o.selected:o.value===select.value
      const b=btn();b.className='picker-option';b.disabled=o.disabled;b.tabIndex=-1;b.title=o.title||o.textContent;b.id=id+'-option-'+i;b.setAttribute('role','option');b.setAttribute('aria-selected',String(on));b.classList.toggle('highlighted',i===index)
      if(multi){const box=node('span',undefined,'picker-check'+(exclusive(o)?' radio':''));box.setAttribute('aria-hidden','true');b.append(box);b.classList.toggle('checked',on)}else b.classList.toggle('current',on)
      if(id==='repo'&&o.dataset.repoId){b.classList.add('picker-repo');b.append(icon('repo'));b.dataset.projectId=o.dataset.projectId||'';b.dataset.repoId=o.dataset.repoId||'';b.setAttribute('aria-label',(o.dataset.projectCode?o.dataset.projectCode+' / ':'')+o.textContent)}
      if(id==='context'&&o.value.startsWith('project:')){b.classList.add('picker-project-option');b.append(icon('project'))}
      b.append(node('span',o.textContent,'picker-text'));b.onclick=()=>multi?tick(o):choose(o);container.append(b)
    })
    if(!choices.length)body.append(node('p',id==='creator'&&peopleState==='loading'?'名單讀取中…':'沒有符合的選項','hint'))
    if(matches.length>80)body.append(node('p','符合 '+matches.length+' 個選項，請輸入更多文字縮小範圍'+(multi?'；「全選」會勾選全部 '+matches.filter(o=>!exclusive(o)).length+' 個。':'。'),'hint'))
    if(index>=0&&choices[index])input.setAttribute('aria-activedescendant',id+'-option-'+index);else input.removeAttribute('aria-activedescendant')
    if(countEl){const n=[...select.selectedOptions].filter(o=>!exclusive(o)).length;countEl.textContent=n?'已選 '+n+' 項':config.noneText||'未限制'}
  }
  const open=()=>{if(select.disabled)return;for(const [other,picker]of pickers)if(other!==id)picker.close();config.onOpen?.();if(multi&&!snapshot)snapshot=values();list.hidden=false;wrap.classList.add('is-open');input.setAttribute('aria-expanded','true');toggle.setAttribute('aria-expanded','true');render()}
  input.onfocus=()=>{if(quiet)return;typed=false;index=-1;open();input.select()}
  // A click on the field toggles: it closes a list that was already open before this click (not one the focus just
  // opened) unless the user is typing a search.
  let openAtPress=false;input.onmousedown=()=>{openAtPress=!list.hidden}
  input.onclick=()=>{if(list.hidden){typed=false;index=-1;open();input.select()}else if(openAtPress&&!typed){close();if(multi)refocus()}openAtPress=false}
  input.oninput=()=>{typed=true;index=0;if(!composing)open()}
  input.addEventListener('compositionstart',()=>{composing=true});input.addEventListener('compositionend',()=>{composing=false;typed=true;index=0;open()})
  input.onkeydown=e=>{
    if(e.isComposing||composing)return
    if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();if(list.hidden){open();return}for(let step=0;step<choices.length;step++){index=(index+(e.key==='ArrowDown'?1:-1)+choices.length)%choices.length;if(!choices[index].disabled)break}render();$(id+'-option-'+index)?.scrollIntoView({block:'nearest'})}
    else if(e.key==='Enter'){e.preventDefault();if(list.hidden)open();else if(multi)tick(choices[index]);else choose(choices[index])}
    else if(e.key==='Escape'){e.preventDefault();e.stopPropagation();close()}
    // Multiple choice: Tab moves into the list's buttons (select all, clear, done); leaving the picker closes it.
    else if(e.key==='Tab'&&!(multi&&!list.hidden&&!e.shiftKey))close()
  }
  input.onblur=e=>{if(!wrap.contains(e.relatedTarget))close()}
  list.onmousedown=e=>e.preventDefault();toggle.onmousedown=e=>e.preventDefault();toggle.onclick=()=>{if(list.hidden){input.focus();typed=false;open()}else close()}
  clear.onmousedown=e=>e.preventDefault()
  clear.onclick=()=>{
    if(select.disabled)return
    if(!multi){select.value=defaultValue;close();select.dispatchEvent(new Event('change',{bubbles:true}));sync();input.focus();close();return}
    // The × applies at once: the default set (status: 作用中) or nothing chosen.
    snapshot=null;close();const before=values()
    if(config.reset)config.reset(select);else{for(const o of select.options)o.selected=false;fallback()}
    if(!sameSet(before,values()))select.dispatchEvent(new Event('change',{bubbles:true}))
    sync();refocus()
  }
  const observer=new MutationObserver(sync),controller={sync,open,close,wrap,select,dispose:()=>observer.disconnect()};pickers.set(id,controller)
  observer.observe(select,{childList:true,subtree:true,attributes:true,attributeFilter:['disabled']});sync();return controller
}
const projectNameOf=o=>o.dataset.code||o.textContent
searchableSelect('context',{multiple:true,exclusive:v=>v.startsWith('range:'),fallback:()=>'range:'+prefs.range,noneText:'使用查詢範圍',
  clearTitle:'取消所有專案（回到目前查詢範圍）',allTitle:'勾選目前清單（含搜尋結果）中的所有專案',isDefault:v=>v.length===1&&v[0]==='range:all',
  reset:sel=>{for(const o of sel.options)o.selected=o.value==='range:all'},
  summary:()=>{const sel=[...$('context').selectedOptions],pj=sel.filter(o=>o.value.startsWith('project:'))
    if(!pj.length){const t=sel[0]?.textContent||RANGE_LABEL[prefs.range];return {text:t,title:'查詢範圍：'+t}}
    const s=choiceSummary(pj.map(projectNameOf),'')
    return {text:s.text,title:(prefs.range!=='all'?RANGE_LABEL[prefs.range]+' · ':'')+'TFS 專案'+(pj.length>1?' '+pj.length+' 個':'')+'：\n'+pj.map(o=>o.title||o.textContent).join('\n')}}})
searchableSelect('repo',{multiple:true,emptyText:'全部存放庫',onOpen:()=>{if(!reposLoaded)loadRepos()},
  labelOf:o=>prefs.projects.length===1||!o.dataset.projectCode?o.textContent:o.dataset.projectCode+' / '+o.textContent,titleOf:o=>o.title||o.textContent})
searchableSelect('status',{multiple:true,exclusive:v=>v==='all',fallback:()=>'all',noneText:'不限狀態（全部狀態）',clearLabel:'恢復預設 PR 狀態（作用中）',
  clearTitle:'清除狀態條件：不限狀態（等同全部狀態）',allTitle:'勾選全部狀態（等同不限狀態）',isDefault:v=>v.length===1&&v[0]==='active',
  reset:sel=>{for(const o of sel.options)o.selected=o.value==='active'},
  actions:[{label:'恢復預設',title:'恢復預設條件：只看作用中',run:sel=>{for(const o of sel.options)o.selected=o.value==='active'}}]})
searchableSelect('creator',{multiple:true,emptyText:'全部建立者',inputId:'person',wrapId:'combo',toggleId:'personToggle',clearId:'personClear',listId:'people',onOpen:()=>{if(peopleState==='none')loadPeople()}})
for(const [id,label]of [['sort','PR 排序'],['groupSort','群組排序'],['pageSize','每頁筆數'],['bot','審核 Bot'],['cacheMode','快取模式'],['autoSyncInterval','刷新間隔'],['notifyScope','通知範圍']])searchableSelect(id,{label,searchable:false,clearable:false})
$('groupBtn').append(chevron())
document.addEventListener('pointerdown',e=>{for(const picker of pickers.values())if(!picker.wrap.contains(e.target))picker.close()})

// ---- Start ------------------------------------------------------------------------------------
// view.changed also arrives while loading (a PR number found by id ahead of the full read).
bridge.on('view.changed',s=>{if(s.requestId!==String(clock.version))return;summary={...summary,...s};applySummary(s);loadPage()})
bridge.on('view.progress',p=>{if(p.requestId===String(clock.version))showProgress(p)})
bridge.on('layout.changed',dto=>applyLayout(dto))
bridge.on('collection.changed',()=>{loadRouting();inv.projects=null;inv.repos=null;inv.error='';lmOpen.clear();loadLayout();projects=[];repos=[];reposLoaded=false;projectsLoaded=false;projectsReady=false;people=[];peopleState='none';dispatchInfo.clear();reviewInfo.clear();dispatchNotes.clear();clearTimeout(dispatchTimer);dispatchTimer=0;dispatchKeys='';dispatchSeq++;selectedKey='';selectedRow=null;det=null;$('detail').hidden=true;$('layout').classList.remove('hasDetail');$('rows').replaceChildren();fillProjects();schedule(true,true)})
// Free this panel's list in the worker when the panel closes; the request may not finish, which is fine.
addEventListener('pagehide',()=>{if(repoColorsTimer){clearTimeout(repoColorsTimer);repoColorsTimer=0;store.set(REPO_COLORS_KEY,repoColors).catch(()=>{})}activeWorkspace?.close();clearTimeout(dispatchTimer);bridge.request('view.release').catch(()=>{})})

// ---- Bot routing: global default (the Bot choice above), project and repository defaults ----------------------------
// Stored by the worker per collection, by IDs only. The panel resolves repository > project > global with the same rule
// as the worker (v0.8.0: every level dispatches to its own associated Bot; a level whose Bot cannot be used says why).
let routing={projects:{},repos:{}},routingError='',routingWarning='',routeRevision=0
const rtOpen=new Set()
function setRouting(dto){
  routing={projects:{...(dto?.projects||{})},repos:{...(dto?.repos||{})}};routingError=dto?.error||'';routingWarning=dto?.warning||'';routeRevision++
  renderRouting();if(lastPage)renderPage(lastPage);if(det)renderDetail()
}
async function loadRouting(){try{setRouting(await bridge.request('botRouting.get'))}catch(e){routingError=e.message||'讀取失敗';renderRouting()}}
bridge.on('botRouting.changed',dto=>setRouting(dto))
const botsKnown=()=>introState.botsLoaded&&!botReadFailed
// The saved global choice (even when that Bot cannot be used now), as the worker resolves it.
const globalRef=()=>savedGlobal||botId
const routeFor=(projectId,repoId)=>routeInfo(resolveRoute(routing,projectId,repoId,globalRef()),bots,globalRef(),botsKnown(),profiles)
const routeOfRow=row=>routeFor(row.projectId,row.repoId)
const botName=id=>{const b=bots.find(x=>x.id.toLowerCase()===String(id).toLowerCase());return b?b.name:id?(botsKnown()?'找不到的 Bot':'Bot')+'（'+String(id).slice(0,8)+'…）':'未設定'}
/** A header chip: only where that project / repository has its own Bot (inherited levels stay quiet). */
function groupBotChip(g){
  const own=g.level==='repo'?routing.repos[String(g.repoId).toLowerCase()]?.botId:g.level==='project'?routing.projects[String(g.projectId).toLowerCase()]:''
  if(!own)return null
  const info=g.level==='repo'?routeFor(g.projectId,g.repoId):routeInfo({botId:String(own).toLowerCase(),source:'project',projectBotId:own,repoBotId:''},bots,globalRef(),botsKnown(),profiles)
  const chip=node('span',undefined,'gbot'+(info.state==='ok'||info.state==='unread'?'':' bad'))
  chip.append(icon('bot'),node('span',info.name,'gbotname'))
  if(info.short)chip.append(node('span',info.short,'gbottype'))
  chip.title=(g.level==='repo'?'存放庫':'專案')+'指定的預設 Bot：'+info.name+(info.type?'（'+info.type+'）':'')+(info.problem?'\n⚠ '+info.problem+'；不會改送其他 Bot':'');chip.setAttribute('aria-label',chip.title)
  return chip
}
/** The small Bot mark of a PR row: inherited → faint; own (project / repository) → accent; problems → warning. */
function rowBotMark(row){
  const info=routeOfRow(row);if(info.source==='none'&&!bots.length)return null
  const el=icon('bot','rbot '+(info.source==='global'||info.source==='none'?'inherit':'own')+(info.state==='ok'||info.state==='unread'?'':' bad'),info.title)
  el.title=info.title;return el
}

function routingCounts(){
  const p=Object.values(routing.projects),r=Object.values(routing.repos).map(x=>x.botId),all=[...p,...r]
  const bad=all.filter(id=>{const i=routeInfo({botId:String(id).toLowerCase(),source:'project'},bots,globalRef(),botsKnown(),profiles);return ['missing','paused','unlinked'].includes(i.state)}).length
  return {projects:p.length,repos:r.length,bad}
}
function routeSelect(level,projectId,repoId,current,inheritText,label){
  const sel=document.createElement('select');sel.className='rtsel';sel.setAttribute('aria-label',label)
  sel.append(new Option(inheritText,''))
  // v0.8.0: only associated Bots can be chosen (each has its own settings); a saved choice of another Bot stays visible.
  for(const p of profiles){const b=bots.find(x=>x.id.toLowerCase()===p.botId),o=new Option((b?.name||p.name||p.botId.slice(0,8))+' · '+p.short+(!b?'（不存在）':b.paused?'（已暫停）':''),p.botId);o.disabled=(!b||b.paused)&&p.botId!==current;sel.append(o)}
  if(current&&!profileOf(current)){const o=new Option('⚠ '+botName(current)+'（未關聯）',current);sel.append(o)}
  sel.value=current||''
  sel.disabled=!botsKnown()
  sel.onchange=()=>saveRoute(level,projectId,repoId,sel.value,sel,current)
  return sel
}
async function saveRoute(level,projectId,repoId,value,sel,previous){
  sel.disabled=true;$('routingStatus').textContent='正在儲存…'
  try{setRouting(await withSaveMask(sel,()=>bridge.request('botRouting.set',{level,projectId,repoId,botId:value||null})));$('routingStatus').textContent=value?'已儲存。':'已恢復繼承。'}
  catch(e){sel.value=previous||'';$('routingStatus').textContent='未儲存：'+(e.message||'未知錯誤')}
  finally{sel.disabled=!botsKnown()}
}
function routeLine(info,own,inheritFrom){
  const line=node('div',undefined,'rtline')
  line.append(node('span',own?'個別指定':inheritFrom,'rtmode'+(own?' own':'')))
  const res=node('span',undefined,'rtres'+(info.state==='ok'||info.state==='unread'?'':' bad'));res.append(icon('bot'),node('span',info.name,'rtname'));res.title='實際解析：'+info.name+'（'+info.sourceText+'）';line.append(res)
  if(info.short)line.append(node('span',info.short,'gbottype'))
  if(info.problem&&info.state!=='none')line.append(node('span','異常：'+info.problem+'（暫停派送）','rtwarn'))
  return line
}
function renderRouting(){
  const c=routingCounts()
  setCardState('routingState',c.bad?'bad':c.projects+c.repos?'ok':'none',c.bad?c.bad+' 個異常':c.projects+c.repos?'個別指定 '+(c.projects+c.repos):'全部繼承全域')
  if(managementPage!=='botPanel')return
  const list=$('routingList'),status=$('routingStatus')
  $('routingLimit').hidden=!routingWarning;$('routingLimit').textContent=routingWarning
  if(routingError){status.textContent=/^無法讀取 Bot 關聯設定/.test(routingError)?routingError:'無法讀取 Bot 關聯設定：'+routingError;list.replaceChildren();return}
  if(!inv.projects){status.textContent=inv.loading?'正在讀取 TFS 專案與存放庫…':inv.error?'無法讀取專案清單：'+inv.error:'';list.replaceChildren();return}
  const filter=$('routingFilter').value.trim().toLowerCase(),gName=globalRef()?botName(globalRef()):'未設定'
  const known=new Set(inv.projects.map(p=>p.id.toLowerCase()))
  // Choices for projects TFS no longer lists (removed, or no access now) stay visible so they can be cleared.
  const orphans=Object.keys(routing.projects).filter(id=>!known.has(id)).map(id=>({id,name:'（目前無法讀取的專案）',description:'ID '+id}))
  const items=[]
  for(const p of [...lmProjects(),...orphans]){
    const pid=p.id.toLowerCase(),own=routing.projects[pid]||''
    const repos=[...lmRepos(p.id)]
    const knownRepos=new Set(repos.map(r=>r.id.toLowerCase()))
    for(const [rid,v] of Object.entries(routing.repos))if(v.projectId===pid&&!knownRepos.has(rid))repos.push({id:rid,name:'（目前無法讀取的存放庫）',projectId:pid})
    const label=pname(p.id,p.name),hay=(label+' '+p.name+' '+(p.description||'')).toLowerCase()
    const repoHit=filter?repos.filter(r=>r.name.toLowerCase().includes(filter)):repos
    if(filter&&!hay.includes(filter)&&!repoHit.length)continue
    const open=rtOpen.has(pid)||!!filter&&!hay.includes(filter)
    const li=node('li',undefined,'rtproj'+(open?' open':'')),head=node('div',undefined,'rthead')
    const tog=node('button',undefined,'rttoggle');tog.type='button';tog.setAttribute('aria-expanded',String(open))
    const ownRepos=repos.filter(r=>routing.repos[r.id.toLowerCase()]).length
    tog.append(node('span','▸','chev'),icon('project'),node('span',label,'rtlabel'),node('span',repos.length+' 個存放庫'+(ownRepos?' · '+ownRepos+' 個個別指定':''),'rtsub'))
    tog.title=(open?'收合':'展開')+'「'+label+'」的存放庫'+(aliasOf(p.id)?'\n原始名稱：'+p.name:'')
    tog.onclick=()=>{if(rtOpen.has(pid))rtOpen.delete(pid);else rtOpen.add(pid);renderRouting()}
    const pinfo=routeInfo(resolveRoute({projects:routing.projects,repos:{}},pid,'',globalRef()),bots,globalRef(),botsKnown(),profiles)
    const ctl=node('div',undefined,'rtctl')
    ctl.append(routeSelect('project',pid,'',own,'繼承全域預設（'+gName+'）','「'+label+'」的預設 Bot'))
    if(own){const back=btn('恢復繼承','small ghost','改回繼承全域預設 Bot');back.onclick=()=>saveRoute('project',pid,'','',ctl.querySelector('select'),own);ctl.append(back)}
    head.append(tog,ctl,routeLine(pinfo,!!own,'繼承全域'))
    li.append(head)
    if(open){
      const ul=node('ul',undefined,'rtrepos')
      for(const r of repoHit){
        const rid=r.id.toLowerCase(),rown=routing.repos[rid]?.botId||'',info=routeFor(pid,rid)
        const rli=node('li',undefined,'rtrepo'),rhead=node('div',undefined,'rtrhead')
        const nm=node('span',undefined,'rtrname');nm.append(icon('repo'),node('span',r.name,'rtlabel'))
        const rctl=node('div',undefined,'rtctl')
        rctl.append(routeSelect('repo',pid,rid,rown,own?'繼承專案（'+botName(own)+'）':'繼承全域預設（'+gName+'）','「'+label+' / '+r.name+'」的預設 Bot'))
        if(rown){const back=btn('恢復繼承','small ghost','改回繼承'+(own?'專案':'全域預設')+'的 Bot');back.onclick=()=>saveRoute('repo',pid,rid,'',rctl.querySelector('select'),rown);rctl.append(back)}
        rhead.append(nm,rctl,routeLine(info,!!rown,own?'繼承專案':'繼承全域'));rli.append(rhead);ul.append(rli)
      }
      if(!repoHit.length)ul.append(node('li',repos.length?'沒有符合篩選的存放庫。':'這個專案沒有存放庫。','muted'))
      li.append(ul)
    }
    items.push(li)
  }
  list.replaceChildren(...items)
  status.textContent=(inv.loading?'正在更新專案清單… ':'')+(items.length?'':filter?'沒有符合「'+filter+'」的專案或存放庫。':'沒有可讀取的專案。')+(items.length?inv.projects.length+' 個專案 · 個別指定：專案 '+c.projects+'、存放庫 '+c.repos+(c.bad?' · ⚠ '+c.bad+' 個指定的 Bot 不存在、已暫停或未關聯':''):'')
}
$('routingFilter').oninput=()=>renderRouting()
$('routingReload').onclick=()=>{loadRouting();loadInventory(true)}
// ---- v0.8.7 update notice ---------------------------------------------------------------------------------------
// The worker records the baseline or the pending range on updates.open and never consumes it there. The notice waits
// while the first-run setup (or another dialog) is open, is claimed once per worker session (updates.present) and is
// stored as acknowledged only when the user closes it (我知道了, ×, Esc or 查看完整更新紀錄). So the setup wins, a fresh
// install sees only the setup, reloading the panel does not repeat it, and closing Orca unacknowledged shows it again.
// updateFlow: '' none · 'pending' known, not claimed · 'claimed' claimed, waiting or hidden by the setup · 'shown' · 'done'
let updateData=null,updateFocus=null,updateFlow='',updateLoading=null
const blockingDialog=()=>!$('onboarding').hidden||!$('skillAsk').hidden||!$('newRead').hidden
function versionCard(release){
  const li=node('li',undefined,'updrel');li.dataset.version=release.version
  const head=node('div',undefined,'updrelhead');head.append(node('strong','v'+release.version+' · '+release.title),node('span',release.date||'發布日期未記載','release-date'))
  const list=node('ul');for(const text of release.highlights)list.append(node('li',text))
  li.append(head,list)
  for(const text of release.notices)li.append(node('p','注意：'+text,'release-notice'))
  return li
}
function renderUpdate(notice){
  const known=!!notice.previous
  $('updateTitle').textContent='已更新至 v'+notice.version
  $('updateFrom').textContent=known?'v'+notice.previous:'較早版本'
  $('updateTo').textContent='v'+notice.version
  $('updateCount').textContent='本次包含 '+notice.count+' 個版本'
  $('updateSummary').replaceChildren(...(notice.releases||[]).map(versionCard))
  $('updateBody').scrollTop=0;$('updateError').textContent=''
}
async function showUpdate(){
  if(!updateData?.notice||updateFlow==='shown'||updateFlow==='done'||blockingDialog())return
  if(updateFlow==='pending'){
    updateFlow='claiming'
    let claim={show:true}
    try{claim=await bridge.request('updates.present')}catch{/* Unknown: showing beats losing an unacknowledged notice. */}
    if(!claim?.show){updateFlow='done';return}
    updateFlow='claimed'
    if(blockingDialog())return
  }
  if(updateFlow!=='claimed')return
  updateFlow='shown'
  updateFocus=document.activeElement
  $('updateBanner').hidden=false;$('updateBanner').showModal();fitUpdate();$('updateBody').scrollTop=0;$('updateTitle').focus()
}
/** The list is only as tall as the largest single release (at least UPDATE_MIN_BODY px); the rest scrolls inside. */
const UPDATE_MIN_BODY=320
function fitUpdate(){
  const body=$('updateBody'),cards=[...$('updateSummary').children],style=getComputedStyle(body)
  const pad=(parseFloat(style.paddingTop)||0)+(parseFloat(style.paddingBottom)||0)
  const tallest=Math.max(0,...cards.map(c=>c.offsetHeight))
  body.style.setProperty('--upd-fit',Math.ceil(Math.max(UPDATE_MIN_BODY,tallest+pad))+'px')
}
addEventListener('resize',()=>{if(updateFlow==='shown')fitUpdate()})
/** Hides the dialog. `held`: the setup takes over; the notice comes back when it closes (still unacknowledged). */
function closeUpdate(held=false){
  const modal=$('updateBanner');if(modal.hidden)return
  modal.close();modal.hidden=true
  if(updateFlow==='shown')updateFlow=held?'claimed':'done'
  if(!held&&updateFocus&&document.contains(updateFocus))updateFocus.focus()
  updateFocus=null
}
$('updateBanner').addEventListener('cancel',e=>{e.preventDefault();$('dismissUpdate').click()})
// Whenever the setup closes, by any path, a held notice gets its turn.
new MutationObserver(()=>{if($('onboarding').hidden&&(updateFlow==='pending'||updateFlow==='claimed'))showUpdate()}).observe($('onboarding'),{attributes:true,attributeFilter:['hidden']})
function loadWhatsNew(){
  // One load at a time: a data center switch during start-up must not draw (or claim) the notice twice.
  if(!updateLoading)updateLoading=readWhatsNew().finally(()=>{updateLoading=null})
  return updateLoading
}
async function readWhatsNew(){
  try{
    try{updateData=await bridge.request('updates.open')}catch{updateData=await bridge.request('updates.list')}
    if(!updateData?.releases)return
    $('installedVersion').textContent='目前安裝版本：v'+updateData.version
    const rows=updateData.releases.map((release,index)=>{
      const item=node('details',undefined,'release-entry');item.dataset.version=release.version;item.open=index===0
      const heading=node('summary');heading.append(node('strong','v'+release.version+' · '+release.title),node('span',release.date||'發布日期未記載','release-date'))
      if(release.version===updateData.version)heading.append(node('span','目前安裝','release-current'))
      item.append(heading)
      const list=node('ul');for(const text of release.highlights)list.append(node('li',text));item.append(list)
      for(const text of release.notices)item.append(node('p','注意：'+text,'release-notice'))
      return item
    })
    $('releaseList').replaceChildren(...rows)
    $('fullChangelog').href=updateData.changelogUrl
    if(updateData.notice&&updateFlow!=='shown'&&updateFlow!=='claimed'){renderUpdate(updateData.notice);updateFlow='pending';await showUpdate()}
  }catch{/* Data center unavailable: do not save defaults or interfere with the PR list. */}
}
/** Stores the acknowledgement; false (and the dialog stays) when it could not be saved. */
async function acknowledgeUpdate(button){
  button.disabled=true
  try{await bridge.request('updates.dismiss');$('updateError').textContent='';closeUpdate();return true}
  catch{$('updateError').textContent='尚未儲存已讀狀態，請重試。';return false}finally{button.disabled=false}
}
$('fullChangelog').onclick=e=>{e.preventDefault();openUrl($('fullChangelog').href,'完整變更紀錄')}
$('viewUpdate').onclick=async()=>{
  if(!await acknowledgeUpdate($('viewUpdate')))return
  showManagement('whatsNewPanel')
  const shown=new Set((updateData?.notice?.releases||[]).map(r=>r.version))
  for(const el of $('releaseList').children)el.open=shown.size?shown.has(el.dataset.version):el.dataset.version===updateData?.version
  const current=[...$('releaseList').children].find(el=>el.dataset.version===updateData?.version);if(current)current.scrollIntoView({block:'nearest'})
}
$('ackUpdate').onclick=()=>acknowledgeUpdate($('ackUpdate'))
$('dismissUpdate').onclick=()=>acknowledgeUpdate($('dismissUpdate'))
async function start(){
  try{prefs=normalizePrefs(await store.get('prefs'))}catch{prefs=normalizePrefs(null)}
  applyDetailLayout()
  await loadRepoColors()
  await loadLayout()
  applyPrefsToControls();explainCacheMode()
  let setup=null,dismissed=null,stored=true
  try{setup=await store.get(SETUP_KEY);dismissed=await store.get(INTRO_KEY)}catch{stored=false}
  introDismissed=introDismissed||setupComplete(setup,dismissed)
  loadDataCenter()
  try{const connection=await bridge.request('connection.get');connectionConfigured=connection.configured===true;savedBase=connection.base||''}catch{connectionConfigured=false}
  fillConnection('conn',savedBase);fillConnection('intro',savedBase);paintConnState()
  if(!connectionConfigured){showConnectionNeeded();openWizard(1)}
  else if(!introDismissed&&stored){
    // A saved connection from an earlier version: setup is done; record it once instead of showing the wizard.
    introDismissed=true;try{await store.set(SETUP_KEY,{completed:true,at:new Date().toISOString(),via:'upgrade'})}catch{}
  }
  try{const support=await bridge.request('links.support');if(support.supported===false){introState.linksSupported=false;prefs.range='all';integrationWarning='此 Orca 版本不支援專案整合，已回到全部 TFS。';$('rangeWarning').hidden=false;$('rangeWarning').textContent=integrationWarning;for(const o of $('queryRange').options)if(o.value!=='all')o.disabled=true}}catch{}
  $('queryRange').value=prefs.range
  renderIntro();renderPrefsSummary();if(!$('onboarding').hidden)$('introTitle').focus()
  await loadWhatsNew()
  loadBots();if(connectionConfigured)loadRouting()
  schedule(true)
  if(connectionConfigured&&(prefs.projects.length||prefs.repos.length))loadRepos()
}
// ---- v0.9.1 published-update check: the list's 「有新版本」 hint and 設定 → 更新紀錄 → 外掛版本與更新 --------------------
// The worker checks in the background (update-check.ts) and posts each change; the panel only shows it. Choices are
// personal preferences (prefs.updateCheck); what was found and notified stays in the worker's local storage.
var verView=null
const verTime=ms=>ms>0?fullTime(new Date(ms).toISOString()):'—'
function verStatusLine(v){
  if(!v)return '讀取中…'
  if(v.checking)return '檢查中…'
  if(v.hasUpdate)return '有新版本'+(v.lastFailed?'（最近一次檢查失敗：'+(v.lastError?.message||'')+'；顯示上次成功的結果）':'')
  if(v.needsOrca)return 'v'+v.latest+' 已發布，但需要 Orca '+v.minimumOrca+' 以上（目前 '+(v.orcaVersion||'未知')+'），請先更新 Orca'
  if(v.lastFailed)return '檢查失敗：'+(v.lastError?.message||'未知原因')+(v.latest?'（顯示上次成功的結果）':'')
  if(v.ahead)return '已是最新版（目前安裝版本比正式發布的 v'+v.latest+' 新）'
  return v.statusText||'—'
}
function paintVersion(){
  const v=verView,chip=$('updateChip')
  chip.hidden=!(v&&v.hasUpdate)
  if(v&&v.hasUpdate){const tip='有新版本：v'+v.latest+'（目前安裝 v'+v.installed+'）';chip.title=tip;chip.setAttribute('aria-label',tip);$('updatePopInstalled').textContent='v'+v.installed;$('updatePopLatest').textContent='v'+v.latest}
  else closeUpdatePop(false)
  $('verInstalled').textContent=v?'v'+v.installed:'—'
  $('verLatest').textContent=v&&v.latest?'v'+v.latest:'—'
  $('verStatusText').textContent=verStatusLine(v)
  $('verLastOk').textContent=v?verTime(v.lastSuccessAt):'—'
  $('verNext').textContent=!v?'—':!v.prefs?.enabled?'已關閉自動檢查':v.checking?'檢查中…':verTime(v.nextAt)
  const state=!v?'none':v.checking?'busy':v.hasUpdate?'warn':v.lastFailed?'bad':v.latest?'ok':'none'
  setCardState('verState',state,!v?'—':v.checking?'檢查中':v.hasUpdate?'有新版本':v.lastFailed?'檢查失敗':v.latest?'已是最新版':v.statusText||'尚未檢查')
  $('verCheckNow').disabled=!!(v&&v.checking)
  if(v&&v.notifyUnavailable&&prefs.updateCheck?.notify)$('verMsg').textContent='無法顯示 ORCA 通知（'+v.notifyUnavailable+'）；清單上的「有新版本」提示照常顯示。'
}
function paintVersionPrefs(){
  const u=updateCheckPrefsOf(prefs.updateCheck)
  $('verEnabled').checked=u.enabled;$('verNotify').checked=u.notify;$('verInterval').value=String(u.intervalMin)
  $('verInterval').disabled=!u.enabled;$('verSub').classList.toggle('off',!u.enabled)
}
function saveVersionPrefs(patch,msg){prefs.updateCheck={...updateCheckPrefsOf(prefs.updateCheck),...patch};savePrefs();paintVersionPrefs();$('verMsg').textContent=msg;setTimeout(loadVersion,900)}
async function loadVersion(){try{const v=await bridge.request('updateCheck.status');if(v&&v.installed)verView=v}catch{}paintVersion()}
bridge.on('updateCheck.changed',v=>{if(v&&v.installed){verView=v;paintVersion()}})
$('verEnabled').onchange=()=>saveVersionPrefs({enabled:$('verEnabled').checked},$('verEnabled').checked?'已開啟自動檢查新版本。':'已關閉自動檢查；仍可按「立即檢查」。')
$('verNotify').onchange=()=>saveVersionPrefs({notify:$('verNotify').checked},$('verNotify').checked?'已開啟新版本通知（每個版本只通知一次）。':'已關閉新版本通知；清單上的提示照常顯示。')
$('verInterval').onchange=()=>saveVersionPrefs({intervalMin:Number($('verInterval').value)},'已儲存檢查頻率。')
$('verCheckNow').onclick=async()=>{
  $('verCheckNow').disabled=true;$('verMsg').textContent='檢查中…';if(verView)verView={...verView,checking:true};paintVersion()
  try{const v=await bridge.request('updateCheck.now',undefined,{timeoutMs:60000});if(!v||!v.installed)throw new Error('沒有收到結果');verView=v;$('verMsg').textContent=verView.lastFailed&&verView.lastAttemptAt>=verView.lastSuccessAt?'檢查失敗：'+(verView.lastError?.message||'未知原因'):verView.hasUpdate?'有新版本 v'+verView.latest+'。':'檢查完成：'+verStatusLine(verView)}
  catch(e){$('verMsg').textContent='檢查失敗：'+e.message;loadVersion()}
  paintVersion()
}
const verChangelog=()=>openUrl(verView?.changelog||$('fullChangelog').href,'更新資訊')
$('verInfo').onclick=verChangelog
$('verManage').onclick=()=>{$('verManageHint').hidden=false;$('verManageHint').scrollIntoView({block:'nearest'})}
$('verRepo').onclick=e=>{e.preventDefault();openUrl(verView?.pluginUrl||$('verRepo').href,'外掛頁面')}
let updatePopFocus=null
function openUpdatePop(){
  const pop=$('updatePop'),chip=$('updateChip');if(chip.hidden)return
  updatePopFocus=document.activeElement;pop.hidden=false;chip.setAttribute('aria-expanded','true')
  const top=chip.closest('.top'),w=pop.offsetWidth,max=Math.max(0,top.clientWidth-w-4)
  pop.style.left=Math.min(Math.max(0,chip.offsetLeft+chip.offsetWidth-w),max)+'px';pop.style.top=(chip.offsetTop+chip.offsetHeight+4)+'px'
  $('updatePopInfo').focus()
}
function closeUpdatePop(restore=true){
  const pop=$('updatePop');if(pop.hidden)return
  pop.hidden=true;$('updateChip').setAttribute('aria-expanded','false')
  if(restore&&updatePopFocus&&document.contains(updatePopFocus))updatePopFocus.focus()
  updatePopFocus=null
}
$('updateChip').onclick=e=>{e.stopPropagation();if($('updatePop').hidden)openUpdatePop();else closeUpdatePop()}
$('updatePop').onclick=e=>e.stopPropagation()
$('updatePop').addEventListener('keydown',e=>{if(e.key==='Escape'){e.stopPropagation();closeUpdatePop()}})
document.addEventListener('click',()=>closeUpdatePop(false))
$('updatePopClose').onclick=()=>closeUpdatePop()
$('updatePopInfo').onclick=()=>{closeUpdatePop(false);verChangelog()}
$('updatePopSettings').onclick=()=>{closeUpdatePop(false);showManagement('whatsNewPanel');$('versionCheck').scrollIntoView({block:'nearest'})}
paintVersionPrefs();loadVersion()
start()

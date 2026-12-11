import { assert, test } from 'orca/testing'
import { setBase, normalize as norm, defaultQuery, creators, matches, pages, latestActivity, Gate, reviewText, queryOf } from '../src/core'
import { writeClipboard } from '../src/clipboard'
import { DEFAULT_SOUL } from '../src/soul'
import { readFile } from 'node:fs/promises'
import { createQueryClock, personOptions, manualCopy, normalizePrefs, DEFAULT_PREFS, statText, botState, reviewPhase, shouldPollBot, prState, relTime, popupPosition } from '../src/ui-helpers.js'
const normalize=(r:any,p:any)=>norm(r,p,'collection')
setBase('https://tfs.example.com/tfs/DefaultCollection')

test('發佈設定保留公司 TFS 預設值與既有外掛 ID',async()=>{
  const manifest=JSON.parse(await readFile(new URL('../orca-plugin.json',import.meta.url),'utf8'))
  assert.equal(manifest.id,'tfs-pr-browser')
  assert.equal(manifest.contributes.settings.find((s:any)=>s.key==='tfsCollectionUrl').default,'https://tfs.lingcheng.tw/tfs/DefaultCollection')
})
const project={id:'00000000-0000-4000-8000-000000000001',name:'DEMO-002',description:'範例平台'}
const raw=(id=1,creator='U1',name='同名')=>({repository:{id:'repo1',name:'Web'},pullRequestId:id,createdBy:{id:creator,displayName:name,uniqueName:'EXAMPLE\\'+creator},status:'active',title:'新增 A PR 中文',creationDate:'2026-01-01T00:00:00Z',reviewers:[{id:'G1',vote:0}],sourceRefName:'refs/heads/test',targetRefName:'refs/heads/main'})
test('cross-field AND search, stable key, precise identities and pending groups',()=>{
  const row=normalize(raw(),project)
  assert.equal(matches(row,{...defaultQuery,text:'demo-002 U1 新增'},'',[]),true)
  assert.equal(matches(row,{...defaultQuery,text:'DEMO-002 missing'},'',[]),false)
  assert.equal(matches(row,{...defaultQuery,creators:['u2']},'',[]),false)
  assert.equal(matches(row,{...defaultQuery,scope:'mine'},'U1',[]),true)
  assert.equal(matches(row,{...defaultQuery,scope:'review'},'other',['g1']),true)
  row.reviewers[0].vote=10
  assert.equal(matches(row,{...defaultQuery,scope:'review'},'other',['g1']),false)
  assert.notEqual(normalize({...raw(),repository:{id:'repo1',name:'Web',project:{id:'other'}}},project).key,row.key)
  assert.equal(reviewText(row).endsWith('/pullrequest/1 請審核'),true)
  assert.equal(row.web.includes('/_apis/'),false)
})
test('creators deduplicate by identity, never display name',()=>{
  const rows=[normalize(raw(1,'U1'),project),normalize(raw(2,'u1'),project),normalize(raw(3,'U2'),project)]
  const people=creators(rows);assert.equal(people.length,2)
  assert.equal(personOptions(people,'example U2').length,1)
})
test('pagination reads past server clamp and discovers new PR on the next fresh scan',async()=>{
  let values=[raw(1),raw(2),raw(3)];let calls=0
  const get=async(_path:any,params:any)=>{calls++;return {body:{value:values.slice(Number(params.$skip),Number(params.$skip)+2)},token:''}}
  const read=async()=>{const rows:any[]=[];await pages(get,'/test',{},new AbortController().signal,x=>rows.push(...x),'prs',200);return rows}
  assert.equal((await read()).length,3);assert.equal(calls,3)
  values=[raw(4),...values];assert.equal((await read())[0].pullRequestId,4);assert.equal(calls,6)
})
test('projects follow continuation tokens and repeated pages fail closed',async()=>{
  const tokens:string[]=[]
  const get=async(_p:any,p:any)=>{tokens.push(p.continuationToken||'');return tokens.length===1?{body:{value:[{id:'1'}]},token:'next'}:{body:{value:[{id:'2'}]},token:''}}
  const found:any[]=[];await pages(get,'/p',{},new AbortController().signal,r=>found.push(...r),'projects',100)
  assert.deepEqual(tokens,['','next']);assert.equal(found.length,2)
  await assert.rejects(()=>pages(async()=>({body:{value:[{id:'1'}]},token:''}),'/p',{},new AbortController().signal,()=>{},'prs'),/重複分頁/)
})
test('cancellation is checked before another page and failures never become an empty success',async()=>{
  const controller=new AbortController();let calls=0
  await assert.rejects(()=>pages(async()=>{calls++;return{body:{value:[raw()]},token:''}},'/p',{},controller.signal,()=>controller.abort(),'prs'))
  assert.equal(calls,1)
  await assert.rejects(()=>pages(async()=>{throw new Error('HTTP 403')},'/p',{},new AbortController().signal,()=>{},'prs'),/403/)
})
test('query clock debounces 350ms, Enter is immediate, IME suppresses and stale responses are invalid',()=>{
  let at=0;let next=0;const tasks=new Map<number,{at:number;fn:()=>void}>();const ran:number[]=[]
  const clock=createQueryClock((v:number)=>ran.push(v),{set:(fn:()=>void,ms:number)=>{tasks.set(++next,{at:at+ms,fn});return next},clear:(id:number)=>tasks.delete(id)})
  const tick=(ms:number)=>{at+=ms;for(const[id,t]of tasks)if(t.at<=at){tasks.delete(id);t.fn()}}
  const first=clock.schedule();tick(349);assert.equal(ran.length,0)
  clock.schedule();tick(349);assert.equal(ran.length,0);tick(1);assert.equal(ran.length,1);assert.equal(clock.current(first),false)
  clock.compositionStart();clock.schedule(true);tick(1000);assert.equal(ran.length,1)
  clock.compositionEnd();tick(350);assert.equal(ran.length,2)
  clock.schedule(true);tick(0);assert.equal(ran.length,3)
})
test('manual copy selects the exact text and never claims clipboard success',()=>{
  const field={value:'',focused:false,selected:false,focus(){this.focused=true},select(){this.selected=true}}
  const message=manualCopy(field,'https://example.invalid/pr/1 請審核')
  assert.equal(field.value,'https://example.invalid/pr/1 請審核');assert.equal(field.focused,true);assert.equal(field.selected,true);assert.equal(message.includes('尚未複製'),true)
})
test('preferences: defaults, legacy and invalid values, never ids that are not GUIDs',()=>{
  assert.deepEqual(normalizePrefs(null),{...DEFAULT_PREFS,repoByProject:{},favorites:[]})
  const p=normalizePrefs({viewMode:'table',pageSize:'100',sort:'bogus',project:'../x',favorites:['00000000-0000-4000-8000-000000000001','x'],repoByProject:{'00000000-0000-4000-8000-000000000001':'00000000-0000-4000-8000-000000000011',bad:'x'},cacheMode:'performance'})
  assert.equal(p.viewMode,'table');assert.equal(p.pageSize,100);assert.equal(p.sort,'created-desc');assert.equal(p.project,'');assert.deepEqual(p.favorites,['00000000-0000-4000-8000-000000000001']);assert.deepEqual(Object.keys(p.repoByProject).length,1);assert.equal(p.cacheMode,'performance')
})
test('stats never present partial data as complete; Bot and TFS states stay apart',()=>{
  assert.equal(statText({all:5,review:1,mine:2,reviewComplete:true,mineComplete:true,state:'complete'},'all').text,'5')
  assert.equal(statText({all:5,review:1,mine:2,reviewComplete:true,mineComplete:true,state:'partial'},'all').text,'≥5')
  assert.equal(statText({all:5,review:1,mine:2,reviewComplete:false,mineComplete:true,state:'complete'},'review').exact,false)
  assert.equal(statText({state:'loading'},'all').text,'—')
  assert.equal(prState({status:'active',draft:true}).label,'草稿')
  assert.equal(prState({status:'completed',draft:false}).key,'completed')
  const b:any=botState({state:'accepted',sha:'a'.repeat(40),replies:[]},{sourceCommit:'b'.repeat(40)})
  assert.equal(b.label,'已送達 Bot');assert.equal(b.newCommit,true);assert.equal(/完成/.test(b.label),false)
  assert.equal(relTime(new Date(Date.now()-5*60000).toISOString()),'5 分鐘前')
  assert.throws(()=>queryOf({scope:'x'}));assert.equal(queryOf({project:'00000000-0000-4000-8000-00000000000A'}).projects[0],'00000000-0000-4000-8000-00000000000a')
})
test('Home receipt keeps polling until the matching final result, including confirmation and failure',()=>{
  const at=Date.now(),e:any={requestId:'one',chatMode:'home',state:'accepted',at:new Date(at).toISOString(),replies:[{requestId:'one',phase:'accepted'}]}
  assert.equal(shouldPollBot(e,at),true)
  assert.equal(botState(e,{})!.label,'Home 已接單')
  e.replies.push({requestId:'two',phase:'completed'})
  assert.equal(reviewPhase(e),'accepted');assert.equal(shouldPollBot(e,at),true)
  e.replies.push({requestId:'one',phase:'reviewing'})
  assert.equal(botState(e,{})!.label,'子代理審核中')
  e.replies.push({requestId:'one',phase:'needs_confirmation'})
  assert.equal(botState(e,{})!.label,'等待重審確認');assert.equal(shouldPollBot(e,at),true)
  e.replies.push({requestId:'one',phase:'completed'})
  assert.equal(botState(e,{})!.label,'Bot 審核完成');assert.equal(shouldPollBot(e,at),false)
  e.replies.push({requestId:'one',phase:'reviewing'})
  assert.equal(reviewPhase(e),'completed')
  e.replies=[{requestId:'one',phase:'failed'}]
  assert.equal(botState(e,{})!.label,'Bot 無法完成審核');assert.equal(shouldPollBot(e,at),false)
  e.replies=[]
  assert.equal(shouldPollBot(e,at+23*3600000),true);assert.equal(shouldPollBot(e,at+25*3600000),false)
})

test('review chat mode: system timeout shows Bot 回報逾時, keeps polling, and a late real result replaces it',()=>{
  const at=Date.now(),e:any={requestId:'one',chatMode:'review',state:'accepted',at:new Date(at).toISOString(),replies:[{requestId:'one',phase:'accepted'},{requestId:'one',phase:'reviewing',chatId:'c'}]}
  assert.equal(botState(e,{},at)!.label,'Bot 審核中');assert.equal(shouldPollBot(e,at),true)
  e.replies.push({id:'system-timeout-one',requestId:'one',phase:'failed',system:'timeout',body:'Bot 回報逾時'})
  assert.equal(reviewPhase(e),'timeout')
  const timedOut=botState(e,{},at)!
  assert.equal(timedOut.label,'Bot 回報逾時');assert.equal(timedOut.tone,'warn');assert.equal(timedOut.replies,2) // the system note is not a Bot reply
  assert.equal(shouldPollBot(e,at+2*3600000),true) // a late result can still arrive within the day
  e.replies.push({requestId:'one',phase:'reviewing'})
  assert.equal(reviewPhase(e),'timeout') // progress alone does not undo the timeout
  e.replies.push({requestId:'two',phase:'completed'})
  assert.equal(reviewPhase(e),'timeout') // another (newer or older) request never counts
  e.replies.push({requestId:'one',phase:'completed'})
  assert.equal(botState(e,{},at)!.label,'Bot 審核完成');assert.equal(shouldPollBot(e,at),false)
  // A real failure stays a Bot failure, distinct from the reporting timeout.
  e.replies=[{requestId:'one',phase:'failed'}]
  assert.equal(botState(e,{},at)!.label,'Bot 無法完成審核')
  // No final answer a day after sending: reporting timeout even if the relay could not write one.
  e.replies=[{requestId:'one',phase:'reviewing'}]
  assert.equal(botState(e,{},at+25*3600000)!.label,'Bot 回報逾時');assert.equal(shouldPollBot(e,at+25*3600000),false)
})

test('last activity uses thread and iteration timestamps rather than silently showing creation time',()=>{
  const row=normalize(raw(),project)
  assert.equal(latestActivity(row,[{updatedDate:'2026-02-01T00:00:00Z'}],[{lastUpdatedDate:'2026-03-01T00:00:00Z'}]),'2026-03-01T00:00:00Z')
})
test('network gate bounds parallelism',async()=>{
  const gate=new Gate(2);let active=0,max=0
  await Promise.all(Array.from({length:10},()=>gate.run(async()=>{active++;max=Math.max(max,active);await new Promise(r=>setTimeout(r,1));active--})))
  assert.equal(max,2)
})

test('worker clipboard only accepts review text and reports copied only after an exact read-back',async()=>{
  if(process.platform!=='win32')return
  const text='https://tfs.example.com/tfs/DefaultCollection/p/_git/r/pullrequest/1 請審核'
  let written=''
  const ok=await writeClipboard(text,async(file,_args,input)=>{if(file.endsWith('clip.exe')){written=input!.toString('utf16le');return ''}return written})
  assert.equal(ok.copied,true);assert.equal(written,text)
  const mismatch=await writeClipboard(text,async(file)=>file.endsWith('clip.exe')?'':'﻿'+text)
  assert.equal(mismatch.copied,false)
  const failed=await writeClipboard(text,async()=>{throw new Error('denied')})
  assert.equal(failed.copied,false)
  const refused=await writeClipboard('rm -rf / 請審核',async()=>{throw new Error('must not run')})
  assert.equal(refused.copied,false)
})
test('clipboard accepts the exact default SOUL and nothing similar',async()=>{
  const calls:string[]=[]
  const exec=async(file:string,_args:string[],input:Buffer|null)=>{if(input)calls.push(input.toString('utf16le'));return calls.at(-1)??''}
  if(process.platform==='win32')assert.equal((await writeClipboard(DEFAULT_SOUL,exec)).copied,true)
  assert.equal((await writeClipboard(DEFAULT_SOUL+' ',exec)).copied,false)
  assert.equal(DEFAULT_SOUL.includes('LC-Orca-Agent'),false)
  assert.equal(DEFAULT_SOUL.includes('Code Review'),true)
})

test('v0.3.1: PR number search keeps substring semantics; #number is exact; refines only narrows', async () => {
  const { idSearchOf, textMatches, refines } = await import('../src/core')
  const pr = (id: number, title = 'x') => normalize({ ...raw(id), title }, project)
  assert.equal(idSearchOf('123'), 123); assert.equal(idSearchOf(' #45 '), 45); assert.equal(idSearchOf('12 a'), null); assert.equal(idSearchOf('abc'), null)
  // A bare number still matches other PR numbers and titles that contain it (v0.3.0 meaning).
  assert.equal(textMatches(pr(1234), '123'), true); assert.equal(textMatches(pr(9, 'issue 123 fix'), '123'), true)
  // #number matches only that PR.
  assert.equal(textMatches(pr(123), '#123'), true); assert.equal(textMatches(pr(1234), '#123'), false); assert.equal(textMatches(pr(9, 'issue #123'), '#123'), false)
  assert.equal(refines({ text: 'web', scope: 'all' }, { text: 'web api', scope: 'all' }), true)
  assert.equal(refines({ text: 'web api', scope: 'all' }, { text: 'web', scope: 'all' }), false)
  assert.equal(refines({ text: '', scope: 'all' }, { text: 'x', scope: 'review' }), true)
  assert.equal(refines({ text: '', scope: 'review' }, { text: '', scope: 'all' }), false)
  assert.equal(refines({ text: '#12', scope: 'all' }, { text: '#123', scope: 'all' }), false)
})

test('v0.3.1: preferences migrate from v1 (flat repo grouping) and keep only valid collapsed keys', () => {
  const g = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
  const v1 = normalizePrefs({ version: 1, groupMode: 'repo', collapsed: ['p:' + g(1), 'r:' + g(1) + '/' + g(2), 'repo:web', '<img>', 5] })
  assert.equal(v1.groupMode, 'tree')
  assert.equal(JSON.stringify(v1.collapsed), JSON.stringify(['p:' + g(1), 'r:' + g(1) + '/' + g(2)]))
  assert.equal(normalizePrefs({ groupMode: 'project' }).groupMode, 'project')
  assert.equal(normalizePrefs({ groupMode: 'none' }).groupMode, 'none')
  assert.equal(normalizePrefs({ groupMode: 'weird' }).groupMode, 'tree')
  assert.equal(DEFAULT_PREFS.groupMode, 'tree')
  const many = normalizePrefs({ collapsed: Array.from({ length: 1000 }, (_, i) => 'p:' + g(i)) })
  assert.equal(many.collapsed.length <= 400, true)
})


test('Workspace popup placement flips above, clamps narrow viewports and bounds long lists',()=>{
  const cases=[
    {anchor:{top:20,bottom:44,right:200},popup:{width:280,height:160},viewport:{width:560,height:800}},
    {anchor:{top:700,bottom:724,right:550},popup:{width:280,height:160},viewport:{width:560,height:800}},
    {anchor:{top:80,bottom:104,right:195},popup:{width:280,height:300},viewport:{width:200,height:160}},
    {anchor:{top:300,bottom:324,right:430},popup:{width:280,height:1200},viewport:{width:480,height:700}},
  ]
  for(const c of cases){
    const pos=popupPosition(c.anchor,c.popup,c.viewport)
    assert.ok(pos.left>=8);assert.ok(pos.left+pos.width<=c.viewport.width-8)
    assert.ok(pos.top>=8);assert.ok(pos.top+Math.min(c.popup.height,pos.maxHeight)<=c.viewport.height-8)
  }
  assert.equal(popupPosition(cases[0].anchor,cases[0].popup,cases[0].viewport).top,48)
  assert.equal(popupPosition(cases[1].anchor,cases[1].popup,cases[1].viewport).top,536)
  assert.equal(popupPosition(cases[2].anchor,cases[2].popup,cases[2].viewport).width,184)
})

test('v0.5.1 prefs helpers: v2 → v3 sets, legacy mirror, status normalization and collapsed summaries', async () => {
  const { normalizePrefs, mirrorLegacy, normalizeStatuses, choiceSummary, idSet, repoSet, sameSet } = await import('../src/ui-helpers.js')
  const G = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
  const v2 = normalizePrefs({ version: 2, project: G(1).toUpperCase(), repoByProject: { [G(1)]: G(11) }, status: 'all' })
  assert.deepEqual([v2.version, v2.projects, v2.repos, v2.statuses], [3, [G(1)], [G(1) + '/' + G(11)], []])
  assert.deepEqual(normalizePrefs({ status: 'abandoned' }).statuses, ['abandoned'])
  assert.deepEqual(normalizePrefs({ status: 'bogus' }).statuses, ['active'])
  const v3 = normalizePrefs({ projects: [G(2), 'x', G(1), G(2)], repos: [G(2) + '/' + G(21), 'bad', G(1) + '/x'], statuses: ['completed', 'active', 'all-ish'] })
  assert.deepEqual([v3.projects, v3.repos, v3.statuses], [[G(1), G(2)], [G(2) + '/' + G(21)], ['active', 'completed']])
  assert.equal(v3.project, ''); assert.equal(v3.status, 'all')
  const one = mirrorLegacy({ ...normalizePrefs(null), projects: [G(1)], repos: [G(1) + '/' + G(12)], statuses: ['completed'] })
  assert.deepEqual([one.project, one.status, one.repoByProject[G(1)]], [G(1), 'completed', G(12)])
  assert.deepEqual(normalizeStatuses(['abandoned', 'active', 'completed']), []); assert.deepEqual(normalizeStatuses([]), []); assert.deepEqual(normalizeStatuses(undefined, undefined), ['active'])
  assert.deepEqual(choiceSummary([], '全部建立者'), { text: '全部建立者', title: '全部建立者' })
  assert.deepEqual(choiceSummary(['PJ2018060'], ''), { text: 'PJ2018060', title: 'PJ2018060' })
  assert.deepEqual(choiceSummary(['PJ2018060', 'PJ2018061', 'PJ2018062'], ''), { text: 'PJ2018060 +2', title: '已選 3 項：\nPJ2018060\nPJ2018061\nPJ2018062' })
  assert.deepEqual(idSet([G(2), G(1).toUpperCase(), 'x']), [G(1), G(2)]); assert.deepEqual(repoSet([G(1) + '/' + G(2) + '/x']), [])
  assert.equal(sameSet([G(1), G(2)], [G(2), G(1)]), true); assert.equal(sameSet([G(1)], [G(1), G(2)]), false)
})

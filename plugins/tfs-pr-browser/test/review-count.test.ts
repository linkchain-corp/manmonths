import {assert,test} from 'orca/testing'
import {createReviewCounter,reviewCountStatus} from '../src/review-count'

test('review notification distinguishes exact zero, pending reviews, incomplete identities, partial reads and failures',()=>{
 const s={state:'complete',me:{known:true},stats:{review:4,reviewComplete:true}}
 assert.equal(reviewCountStatus(s).text,'待我審核 PR 4')
 assert.equal(reviewCountStatus({...s,stats:{review:0,reviewComplete:true}}).text,'待我審核 PR 0')
 assert.equal(reviewCountStatus({...s,state:'partial'}).text,'待我審核 PR 4+')
 assert.equal(reviewCountStatus({...s,stats:{review:0,reviewComplete:false}}).text,'待我審核 PR 0+')
 assert.equal(reviewCountStatus({...s,me:{known:false}}).text,'待我審核 PR —')
 assert.equal(reviewCountStatus({...s,state:'error'}).text,'待我審核 PR —')
 assert.equal(reviewCountStatus(null).tone,'neutral')
})

test('review notification queries all active PRs independently, suppresses overlapping reads, releases rows and ignores old Collection results',async()=>{
 let base='',finish!:(s:any)=>void
 const queries:any[]=[],updates:any[]=[],released:string[]=[]
 const engine={query:(panel:string,input:any)=>queries.push({panel,input}),wait:async()=>new Promise(r=>{finish=r}),release:(panel:string)=>released.push(panel)}
 const counter=createReviewCounter(engine,()=>base,async s=>{updates.push(s)})
 await counter.refresh();assert.equal(queries.length,0)
 base='https://tfs.example.com/tfs/One'
 const run=counter.refresh();assert.equal(counter.refresh(),run,'an overlapping refresh joins the running one');assert.equal(queries.length,1)
 assert.equal(queries[0].input.origin,'background','v0.8.4: the status-bar read is the background auto sync')
 assert.deepEqual(queries[0].input.query,{statuses:['active'],scope:'review'})
 finish({state:'complete',me:{known:true},stats:{review:7,reviewComplete:true}});await run
 assert.equal(updates.at(-1).text,'全部 PR —');assert.equal(released.at(-1),queries[0].panel)
 await counter.rotate();assert.equal(updates.at(-1).text,'待我審核 PR 7')
 const stale=counter.refresh();base='';counter.reset();finish({state:'complete',me:{known:true},stats:{review:99,reviewComplete:true}});await stale
 assert.equal(updates.at(-1).text,'全部 PR —')
 counter.stop();base='https://tfs.example.com/tfs/Two';await counter.refresh();assert.equal(queries.length,2)
})

test('status carousel cycles all/review/mine with theme colours, uses one snapshot and never queries TFS on rotation',async()=>{
 const updates:any[]=[],queries:any[]=[]
 const summary={state:'complete',me:{known:true},stats:{all:29,review:4,mine:5,reviewComplete:true,mineComplete:true}}
 const counter=createReviewCounter({query:(_panel,input)=>queries.push(input),wait:async()=>summary,release:()=>{}},()=> 'https://tfs.example.com/tfs/One',async s=>{updates.push(s)})
 await counter.rotate();assert.equal(updates.length,0)
 await counter.refresh();await counter.rotate();await counter.rotate();await counter.rotate()
 assert.deepEqual(updates.map(s=>s.text),['全部 PR 29','待我審核 PR 4','我建立的 PR 5','全部 PR 29'])
 assert.deepEqual(updates.map(s=>s.tone),['accent','warning','success','accent'])
 assert.equal(queries.length,1)
 assert.equal(updates.every(s=>s.tooltip.includes('全部 PR 29 · 待我審核 PR 4 · 我建立的 PR 5')),true)
 counter.reset();const n=updates.length;await counter.rotate();assert.equal(updates.length,n)
 counter.stop();await counter.rotate();assert.equal(updates.length,n)
})

test('all PR count remains available without identity; mine does not depend on group resolution and incomplete counts stay marked',()=>{
 const s={state:'complete',me:{known:false},stats:{all:29,review:4,mine:5,reviewComplete:false,mineComplete:true}}
 assert.equal(reviewCountStatus(s,'all').text,'全部 PR 29')
 assert.equal(reviewCountStatus(s,'mine').text,'我建立的 PR —')
 assert.equal(reviewCountStatus({...s,me:{known:true}},'review').text,'待我審核 PR 4+')
 assert.equal(reviewCountStatus({...s,me:{known:true}},'mine').text,'我建立的 PR 5')
 assert.equal(reviewCountStatus({...s,state:'partial'},'all').text,'全部 PR 29+')
 assert.equal(reviewCountStatus({...s,state:'error'},'all').text,'全部 PR —')
})

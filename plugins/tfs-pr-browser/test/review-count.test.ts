import {assert,test} from 'orca/testing'
import {createReviewCounter,reviewCountStatus} from '../src/review-count'

test('review notification distinguishes exact zero, pending reviews, incomplete identities, partial reads and failures',()=>{
 const s={state:'complete',me:{known:true},stats:{review:4,reviewComplete:true}}
 assert.equal(reviewCountStatus(s).text,'待我審核 4')
 assert.equal(reviewCountStatus({...s,stats:{review:0,reviewComplete:true}}).text,'待我審核 0')
 assert.equal(reviewCountStatus({...s,state:'partial'}).text,'待我審核 4+')
 assert.equal(reviewCountStatus({...s,stats:{review:0,reviewComplete:false}}).text,'待我審核 0+')
 assert.equal(reviewCountStatus({...s,me:{known:false}}).text,'待我審核 —')
 assert.equal(reviewCountStatus({...s,state:'error'}).text,'待我審核 —')
 assert.equal(reviewCountStatus(null).tone,'neutral')
})

test('review notification queries all active PRs independently, suppresses overlapping reads, releases rows and ignores old Collection results',async()=>{
 let base='',finish!:(s:any)=>void
 const queries:any[]=[],updates:any[]=[],released:string[]=[]
 const engine={query:(panel:string,input:any)=>queries.push({panel,input}),wait:async()=>new Promise(r=>{finish=r}),release:(panel:string)=>released.push(panel)}
 const counter=createReviewCounter(engine,()=>base,async s=>{updates.push(s)})
 await counter.refresh();assert.equal(queries.length,0)
 base='https://tfs.example.com/tfs/One'
 const run=counter.refresh();await counter.refresh();assert.equal(queries.length,1)
 assert.deepEqual(queries[0].input.query,{statuses:['active'],scope:'review'})
 finish({state:'complete',me:{known:true},stats:{review:7,reviewComplete:true}});await run
 assert.equal(updates.at(-1).text,'待我審核 7');assert.equal(released.at(-1),queries[0].panel)
 const stale=counter.refresh();base='';counter.reset();finish({state:'complete',me:{known:true},stats:{review:99,reviewComplete:true}});await stale
 assert.equal(updates.at(-1).text,'待我審核 —')
 counter.stop();base='https://tfs.example.com/tfs/Two';await counter.refresh();assert.equal(queries.length,2)
})

import { assert, test } from 'orca/testing'
import { readFile } from 'node:fs/promises'
import { releases, createWhatsNew, compareVersions, upgradeFrom, CHANGELOG_URL } from '../src/whats-new'

function fixture(initial: any = null) {
  let data = initial, fail = false
  const store = { get: async () => { if(fail) throw new Error('unavailable'); return structuredClone(data) }, set: async (_k: string, v: any) => { if(fail) throw new Error('unavailable'); data = structuredClone(v) } }
  return { store, value: () => structuredClone(data), fail: (v: boolean) => { fail=v } }
}
test('updates: first install is silent; next version shows once across panel and worker restarts', async () => {
  const f=fixture(), first=createWhatsNew(f.store,'0.8.4')
  assert.equal((await first.open()).notice,null)
  const upgrade=createWhatsNew(f.store,'0.8.5'), opened=await upgrade.open()
  assert.equal(opened.notice?.version,'0.8.5');assert.equal(opened.notice?.count,1)
  assert.equal((await upgrade.open()).notice,null)
  assert.equal((await createWhatsNew(f.store,'0.8.5').open()).notice,null)
})
test('updates: legacy preferences show only this release; downgrade is silent; numeric comparison',async()=>{
  assert.equal(upgradeFrom({viewMode:'table'},'0.8.5').notice?.count,1)
  const f=fixture({updates:{lastUsedVersion:'0.9.0'}})
  assert.equal((await createWhatsNew(f.store,'0.8.5').open()).notice,null)
  assert.equal(f.value().updates.lastUsedVersion,'0.8.5')
  assert.equal(compareVersions('0.10.0','0.9.9'),1)
  assert.equal(upgradeFrom(null,'0.8.5').notice,null)
})
test('updates: skipped releases are bounded, newest first and exclude previous or future versions',()=>{
  const result=upgradeFrom({updates:{lastUsedVersion:'0.4.0'}},'0.8.5')
  assert.equal(result.notice!.count,releases.filter(r=>compareVersions(r.version,'0.4.0')>0&&compareVersions(r.version,'0.8.5')<=0).length)
  assert.equal(result.notice!.summary.startsWith('更新內容一目了然、背景同步與桌面通知、新 PR 不再漏看'),true)
  assert.equal(result.notice!.summary.length<100,true)
  assert.equal(upgradeFrom({updates:{lastUsedVersion:'0.8.3'}},'0.8.4').notice?.count,1)
})
test('updates: dismiss persists, stale preference saves, resets and imports preserve local tracking',async()=>{
  const f=fixture({viewMode:'table',updates:{lastUsedVersion:'0.8.4'}}),service=createWhatsNew(f.store,'0.8.5')
  await service.open();await service.dismiss()
  assert.equal(f.value().viewMode,'table');assert.equal(f.value().updates.dismissedVersion,'0.8.5')
  await service.savePrefs({viewMode:'compact',updates:{lastUsedVersion:'0.1.0'}})
  assert.equal(f.value().updates.lastUsedVersion,'0.8.5')
  await service.savePrefs(null)
  assert.equal(f.value().updates.dismissedVersion,'0.8.5')
  assert.equal((await createWhatsNew(f.store,'0.8.5').open()).notice,null)
})
test('updates: simultaneous panels claim once; unavailable storage never consumes update',async()=>{
  const f=fixture({updates:{lastUsedVersion:'0.8.4'}}),service=createWhatsNew(f.store,'0.8.5')
  f.fail(true);let rejected=false;try{await service.open()}catch{rejected=true};assert.equal(rejected,true)
  f.fail(false)
  const results=await Promise.all([service.open(),service.open(),service.open()])
  assert.equal(results.filter(r=>r.notice).length,1)
})
test('updates: failed commit is retried without losing upgrade',async()=>{
  let prefs:any={updates:{lastUsedVersion:'0.8.4'}},fail=true
  const service=createWhatsNew({get:async()=>prefs,set:async(_k,v)=>{if(fail)throw new Error('locked');prefs=v}},'0.8.5')
  let rejected=false;try{await service.open()}catch{rejected=true};assert.equal(rejected,true)
  assert.equal(prefs.updates.lastUsedVersion,'0.8.4');fail=false
  assert.equal((await service.open()).notice?.count,1)
})
test('updates: downgrade then re-upgrade never repeats an already presented release',async()=>{
  const f=fixture({updates:{lastUsedVersion:'0.8.3'}})
  assert.equal((await createWhatsNew(f.store,'0.8.5').open()).notice?.count,2)
  assert.equal((await createWhatsNew(f.store,'0.8.4').open()).notice,null)
  assert.equal((await createWhatsNew(f.store,'0.8.5').open()).notice,null)
  assert.equal(f.value().updates.lastNotifiedVersion,'0.8.5')
})
test('updates: bundled history remains readable when preferences cannot be saved',()=>{
  const f=fixture();f.fail(true)
  const result=createWhatsNew(f.store,'0.8.5').list()
  assert.equal(result.version,'0.8.5');assert.equal(result.releases.length,releases.length);assert.equal(result.notice,null)
})
test('release summaries: all CHANGELOG versions and dates, ordered, concise and packaged consistently',async()=>{
  const log=await readFile(new URL('../CHANGELOG.md',import.meta.url),'utf8')
  const versions=[...log.matchAll(/^## (\d+\.\d+\.\d+)(?:（([^）]+)）)?/gm)]
  assert.deepEqual(releases.map(r=>[r.version,r.date]),versions.map(m=>[m[1],m[2]||null]))
  for(const [i,r] of releases.entries()){
    assert.equal(!!r.title,true);assert.equal(r.highlights.length>=1&&r.highlights.length<=5,true)
    for(const text of r.highlights)assert.equal([...text].length<=30,true)
    if(i)assert.equal(compareVersions(releases[i-1].version,r.version)>0,true)
  }
  const manifest=JSON.parse(await readFile(new URL('../orca-plugin.json',import.meta.url),'utf8'))
  const pkg=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'))
  assert.equal(releases[0].version,manifest.version);assert.equal(pkg.version,manifest.version)
  assert.equal(CHANGELOG_URL,'https://github.com/linkchain-corp/manmonths/blob/main/plugins/tfs-pr-browser/CHANGELOG.md')
  assert.equal(releases.find(r=>r.version==='0.8.4')!.notices.some(s=>s.includes('重新核准')),true)
})

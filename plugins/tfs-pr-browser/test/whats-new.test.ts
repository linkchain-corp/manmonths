import { assert, test } from 'orca/testing'
import { readFile } from 'node:fs/promises'
import { releases, createWhatsNew, compareVersions, upgradeFrom, releasesBetween, updateStateOf, acknowledge, CHANGELOG_URL } from '../src/whats-new'

/** A data center with every panel key (prefs, setup.v1, onboarding.v1.dismissed). */
function fixture(initial: Record<string, any> = {}) {
  const data = new Map<string, any>(Object.entries(initial)); let fail = false
  const store = {
    get: async (k: string) => { if (fail) throw new Error('unavailable'); return data.has(k) ? structuredClone(data.get(k)) : null },
    set: async (k: string, v: any) => { if (fail) throw new Error('unavailable'); data.set(k, structuredClone(v)) },
  }
  return { store, prefs: () => structuredClone(data.get('prefs')), updates: () => structuredClone(data.get('prefs')?.updates), fail: (v: boolean) => { fail = v } }
}
const versions = (n: any) => n?.releases.map((r: any) => r.version)
/** One Orca start: a new worker session opens the panel; `ack` closes the notice. */
async function launch(f: ReturnType<typeof fixture>, version: string, ack = false) {
  const s = createWhatsNew(f.store, version), opened = await s.open()
  if (opened.notice) assert.equal((await s.present()).show, true)
  if (ack) await s.dismiss()
  return opened.notice
}

test('v0.8.7 semver: numeric parts, never string order', () => {
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1)
  assert.equal(compareVersions('0.8.10', '0.8.9'), 1)
  assert.equal(compareVersions('1.0.0', '0.99.99'), 1)
  assert.equal(compareVersions('0.8.7', '0.8.7'), 0)
  assert.equal(compareVersions('0.8.6', '0.8.7'), -1)
})
test('v0.8.7 range: previous < version <= current, newest first', () => {
  assert.deepEqual(releasesBetween('0.8.4', '0.8.0').map(r => r.version), ['0.8.4', '0.8.3', '0.8.2', '0.8.1'])
  assert.deepEqual(releasesBetween('0.8.4', '0.8.3').map(r => r.version), ['0.8.4'])
  assert.deepEqual(releasesBetween('0.8.4', '0.8.4').map(r => r.version), [])
  assert.deepEqual(releasesBetween('0.8.3', '0.8.4').map(r => r.version), [])
  assert.deepEqual(releasesBetween('0.8.7', '', '0.8.7').map(r => r.version), ['0.8.7'])
  const n = upgradeFrom({ updates: { lastUsedVersion: '0.8.0' } }, '0.8.4').notice!
  assert.deepEqual(versions(n), ['0.8.4', '0.8.3', '0.8.2', '0.8.1']); assert.equal(n.count, 4); assert.equal(n.previous, '0.8.0'); assert.equal(n.version, '0.8.4')
})
test('v0.8.7 fresh install: no notice, baseline recorded, next start of the same version is silent', async () => {
  const f = fixture()
  assert.equal(await launch(f, '0.8.5'), null)
  assert.deepEqual(f.updates(), { lastUsedVersion: '0.8.5', acknowledgedVersion: '0.8.5' })
  assert.equal(await launch(f, '0.8.5'), null)
  // Completing the setup afterwards does not turn the next start into an "upgrade from unknown".
  await f.store.set('setup.v1', { completed: true })
  assert.equal(await launch(f, '0.8.5'), null)
  // The next real upgrade is measured from that baseline.
  assert.deepEqual(versions(await launch(f, '0.8.7')), ['0.8.7', '0.8.6'])
})
test('v0.8.7 single upgrade, acknowledged once, then silent across restarts', async () => {
  const f = fixture({ prefs: { viewMode: 'table', updates: { lastUsedVersion: '0.8.6', lastNotifiedVersion: '0.8.6' } } })
  const n = await launch(f, '0.8.7', true)
  assert.deepEqual(versions(n), ['0.8.7']); assert.equal(n!.previous, '0.8.6')
  assert.equal(f.prefs().viewMode, 'table')
  assert.equal(f.updates().acknowledgedVersion, '0.8.7'); assert.equal(f.updates().dismissedVersion, '0.8.7'); assert.equal(f.updates().pendingFrom, undefined)
  assert.equal(await launch(f, '0.8.7'), null)
})
test('v0.8.7 multi-version upgrade lists every release in between', async () => {
  const f = fixture({ prefs: { updates: { lastUsedVersion: '0.8.0', lastNotifiedVersion: '0.8.0' } } })
  assert.deepEqual(versions(await launch(f, '0.8.7')), ['0.8.7', '0.8.6', '0.8.5', '0.8.4', '0.8.3', '0.8.2', '0.8.1'])
})
test('v0.8.7 closing Orca without acknowledging: shown again next start; the old version is not overwritten first', async () => {
  const f = fixture({ prefs: { updates: { lastUsedVersion: '0.8.5' } } })
  assert.deepEqual(versions(await launch(f, '0.8.7')), ['0.8.7', '0.8.6'])
  assert.equal(f.updates().pendingFrom, '0.8.5', 'the range is kept before the last used version moves')
  assert.equal(f.updates().lastUsedVersion, '0.8.7')
  assert.deepEqual(versions(await launch(f, '0.8.7')), ['0.8.7', '0.8.6'], 'next Orca start')
  await launch(f, '0.8.7', true)
  assert.equal(await launch(f, '0.8.7'), null)
})
test('v0.8.7 consecutive upgrades without acknowledging keep the whole range', () => {
  let prefs: any = { updates: { lastUsedVersion: '0.8.3', acknowledgedVersion: '0.8.3' } }
  const a = upgradeFrom(prefs, '0.8.5'); prefs = { updates: a.state }
  assert.deepEqual(versions(a.notice), ['0.8.5', '0.8.4'])
  const b = upgradeFrom(prefs, '0.8.7')
  assert.deepEqual(versions(b.notice), ['0.8.7', '0.8.6', '0.8.5', '0.8.4']); assert.equal(b.notice!.previous, '0.8.3')
  const done = acknowledge(b.state, '0.8.7')
  assert.equal(upgradeFrom({ updates: done }, '0.8.7').notice, null)
})
test('v0.8.7 same version restart and downgrade are silent; re-upgrade does not repeat what was acknowledged', async () => {
  const f = fixture({ prefs: { updates: { lastUsedVersion: '0.8.7', acknowledgedVersion: '0.8.7' } } })
  assert.equal(await launch(f, '0.8.7'), null)
  assert.equal(await launch(f, '0.8.5'), null, 'downgrade')
  assert.equal(f.updates().lastUsedVersion, '0.8.5')
  assert.equal(await launch(f, '0.8.7'), null, 'back to an acknowledged version')
  // A data center last used by a newer version: nothing, and no pending range is invented.
  const g = fixture({ prefs: { updates: { lastUsedVersion: '0.9.0' } } })
  assert.equal(await launch(g, '0.8.7'), null); assert.equal(g.updates().pendingFrom, undefined)
})
test('v0.8.7 downgrade while a notice is pending keeps it for the re-upgrade', () => {
  const pending = upgradeFrom({ updates: { lastUsedVersion: '0.8.4', acknowledgedVersion: '0.8.4' } }, '0.8.7').state
  const down = upgradeFrom({ updates: pending }, '0.8.6')
  assert.equal(down.notice, null); assert.equal(down.state.pendingFrom, '0.8.4')
  assert.deepEqual(versions(upgradeFrom({ updates: down.state }, '0.8.7').notice), ['0.8.7', '0.8.6', '0.8.5'])
})
test('v0.8.7 v0.8.5/v0.8.6 state: what they presented counts as acknowledged', () => {
  assert.equal(updateStateOf({ lastUsedVersion: '0.8.6', lastNotifiedVersion: '0.8.6' }).acknowledgedVersion, '0.8.6')
  assert.equal(updateStateOf({ lastUsedVersion: '0.8.5', dismissedVersion: '0.8.5', lastNotifiedVersion: '0.8.4' }).acknowledgedVersion, '0.8.5')
  assert.deepEqual(versions(upgradeFrom({ updates: { lastUsedVersion: '0.8.6', lastNotifiedVersion: '0.8.6' } }, '0.8.7').notice), ['0.8.7'])
  // Garbage is ignored, never compared as text.
  assert.deepEqual(updateStateOf({ lastUsedVersion: 'v0.8', pendingFrom: 7 }), { lastUsedVersion: '', acknowledgedVersion: '', pendingFrom: '', pendingSince: '', dismissedVersion: '', lastNotifiedVersion: '' })
})
test('v0.8.7 no version record (before v0.8.5): only the current release, no guessed version; pending survives', async () => {
  for (const initial of [{ prefs: { viewMode: 'table' } }, { 'setup.v1': { completed: true } }, { 'onboarding.v1.dismissed': true }]) {
    const f = fixture(initial)
    const n = await launch(f, '0.8.6')
    assert.deepEqual(versions(n), ['0.8.6']); assert.equal(n!.previous, null)
    assert.equal(f.updates().pendingSince, '0.8.6'); assert.equal(f.updates().pendingFrom, undefined)
    // Upgraded again before acknowledging: from the first known release on, never the whole history.
    const again = await launch(f, '0.8.7')
    assert.deepEqual(versions(again), ['0.8.7', '0.8.6']); assert.equal(again!.previous, null)
  }
})
test('v0.8.7 worker session: a shown notice is not offered again on panel reload; only one panel claims it', async () => {
  const f = fixture({ prefs: { updates: { lastUsedVersion: '0.8.6' } } }), s = createWhatsNew(f.store, '0.8.7')
  const opened = await Promise.all([s.open(), s.open()])
  assert.equal(opened.every(o => o.notice?.count === 1), true, 'not consumed by opening (the setup may hold it)')
  const claims = await Promise.all([s.present(), s.present(), s.present()])
  assert.equal(claims.filter(c => c.show).length, 1)
  assert.equal((await s.open()).notice, null, 'panel reload in the same session')
  assert.equal(f.updates().pendingFrom, '0.8.6', 'still unacknowledged')
  assert.equal((await createWhatsNew(f.store, '0.8.7').open()).notice?.count, 1, 'next Orca start')
})
test('v0.8.7 preferences: stale panels, resets and imported files never carry update state', async () => {
  const f = fixture({ prefs: { viewMode: 'table', updates: { lastUsedVersion: '0.8.6' } } }), s = createWhatsNew(f.store, '0.8.7')
  await s.open()
  await s.savePrefs({ viewMode: 'compact', updates: { lastUsedVersion: '0.1.0', acknowledgedVersion: '0.9.9' } })
  assert.equal(f.prefs().viewMode, 'compact'); assert.equal(f.updates().pendingFrom, '0.8.6'); assert.equal(f.updates().acknowledgedVersion, undefined)
  await s.savePrefs(null)
  assert.equal(f.updates().lastUsedVersion, '0.8.7')
  // A fresh install importing settings from another computer does not inherit that computer's update record.
  const g = fixture(), t = createWhatsNew(g.store, '0.8.7'); await t.open()
  await t.savePrefs({ viewMode: 'table', updates: { lastUsedVersion: '0.2.0' } })
  assert.deepEqual(g.updates(), { lastUsedVersion: '0.8.7', acknowledgedVersion: '0.8.7' })
})
test('v0.8.7 unavailable storage never consumes or invents a notice; failed acknowledgement is retried', async () => {
  const f = fixture({ prefs: { updates: { lastUsedVersion: '0.8.6' } } }), s = createWhatsNew(f.store, '0.8.7')
  f.fail(true); let rejected = false; try { await s.open() } catch { rejected = true }; assert.equal(rejected, true)
  assert.equal(s.list().releases.length, releases.length)
  f.fail(false); assert.equal(f.updates().lastUsedVersion, '0.8.6')
  assert.equal((await s.open()).notice?.count, 1)
  f.fail(true); rejected = false; try { await s.dismiss() } catch { rejected = true }; assert.equal(rejected, true)
  f.fail(false); assert.equal(f.updates().pendingFrom, '0.8.6')
  await s.dismiss(); assert.equal(f.updates().acknowledgedVersion, '0.8.7')
})
test('v0.8.7 downgrade to v0.8.6 code keeps working: legacy fields agree with the acknowledgement', () => {
  const s = acknowledge({ lastUsedVersion: '0.8.7', pendingFrom: '0.8.5' }, '0.8.7')
  assert.equal(s.dismissedVersion, '0.8.7'); assert.equal(s.lastNotifiedVersion, '0.8.7')
  // Pending (not acknowledged) never sets the v0.8.6 "presented" field, so v0.8.6 stripping new fields cannot hide it.
  const pending = upgradeFrom({ updates: { lastUsedVersion: '0.8.5', lastNotifiedVersion: '0.8.5' } }, '0.8.7').state
  assert.equal(pending.lastNotifiedVersion, '0.8.5')
})
test('release summaries: all CHANGELOG versions and dates, ordered, concise and packaged consistently', async () => {
  const log = await readFile(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
  const found = [...log.matchAll(/^## (\d+\.\d+\.\d+)(?:（([^）]+)）)?/gm)]
  assert.deepEqual(releases.map(r => [r.version, r.date]), found.map(m => [m[1], m[2] || null]))
  for (const [i, r] of releases.entries()) {
    assert.equal(!!r.title, true); assert.equal(r.highlights.length >= 1 && r.highlights.length <= 5, true)
    for (const text of r.highlights) assert.equal([...text].length <= 30, true)
    if (i) assert.equal(compareVersions(releases[i - 1].version, r.version) > 0, true)
  }
  const manifest = JSON.parse(await readFile(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(releases[0].version, manifest.version); assert.equal(pkg.version, manifest.version)
  assert.equal(CHANGELOG_URL, 'https://github.com/linkchain-corp/manmonths/blob/main/plugins/tfs-pr-browser/CHANGELOG.md')
  assert.equal(releases.find(r => r.version === '0.8.4')!.notices.some(s => s.includes('重新核准')), true)
})

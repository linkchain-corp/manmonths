// v0.7.3: the official shared review Skill (tfspr-review), its install / update / recovery, the Skill-aware brief, the
// dispatch slot race and the SHA check for tasks sent without a Target SHA. Fictitious data only (temporary folders as
// Bot homes, example.com URLs, invented PR numbers and Bot names); never a real Orca Bot, SOUL.md or TFS.
import { assert, test } from 'orca/testing'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, symlinkSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { createSkillManager, loadOfficial, inspectHome, manifestProblem, skillUseFor, lineDiff, planFor, compareVersion, digestOf, fileHash, SKILL_NAME, LEGACY_SKILL, MANIFEST_FILE, SOUL_SNIPPET, type SkillBot, type SkillPackage } from '../src/skill-manager'
import { reviewBrief, homeBrief, briefState, type BriefTask } from '../src/review-protocol'
import { shaVerdict, TASKS_KEY } from '../src/review-tasks'
import { parseStatusReply } from '../src/relay'
import { loadSoulTemplates } from '../src/soul'
import { finalLine, BOT_A } from './fake-orca'
import { harness, sleep, reviewChats } from './task-harness'
import { removeTemp } from './temp-dir'

const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40), D = 'd'.repeat(40)
const official = loadOfficial()
const VERSION = official.manifest.version
const skillMd = () => readFileSync(join(official.dir, 'SKILL.md'), 'utf8')

/** A temporary Orca-like world: Bot homes with bot.json, a Bot list and the Home lookup the worker uses. */
function world(names = ['測試審核 Bot', 'Codex 測試 Bot']) {
  const root = mkdtempSync(join(tmpdir(), 'tfspr-skill-'))
  const bots: (SkillBot & { home: string })[] = names.map((name, i) => {
    const home = join(root, 'bots', 'b' + i)
    mkdirSync(home, { recursive: true })
    const id = randomUUID()
    writeFileSync(join(home, 'bot.json'), JSON.stringify({ id, name, agent: i % 2 ? 'codex' : 'claude' }))
    writeFileSync(join(home, 'SOUL.md'), '# ' + name + '\n自訂的 SOUL 內容\n')
    return { id, name, agent: i % 2 ? 'codex' : 'claude', paused: false, home }
  })
  const ctl = { busy: new Map<string, number>(), homes: new Map<string, string | null>(), botsThrow: false, fault: '' as string, faultOnce: true }
  const manager = createSkillManager({
    bots: async () => { if (ctl.botsThrow) throw new Error('bot list failed'); return bots.map(({ home, ...b }) => b) },
    homeOf: async bot => {
      const same = bots.filter(b => b.name.toLowerCase() === bot.name.toLowerCase())
      if (same.length !== 1) return { ok: false, code: 'home_ambiguous', message: '多個 Home' }
      const p = ctl.homes.has(bot.id) ? ctl.homes.get(bot.id) : same[0].home
      return p ? { ok: true, path: p } : { ok: false, code: 'home_missing', message: '沒有 Home' }
    },
    busy: async id => ctl.busy.get(id) ?? 0,
    workDir: join(root, 'work'),
    fault: step => { if (ctl.fault === step) { if (ctl.faultOnce) ctl.fault = ''; throw Object.assign(new Error('injected ' + step), { code: 'injected_' + step }) } },
  })
  const dirOf = (i: number) => join(bots[i].home, 'skills', SKILL_NAME)
  return { root, bots, ctl, manager, dirOf, done: () => removeTemp(root) }
}
/** Writes an installed copy by hand (other versions, edits, a manual install). */
function plant(dir: string, o: { version?: string; text?: string; manifest?: any; noManifest?: boolean } = {}) {
  mkdirSync(dir, { recursive: true })
  const text = o.text ?? skillMd()
  writeFileSync(join(dir, 'SKILL.md'), text)
  if (o.noManifest) return
  const files = [{ path: 'SKILL.md', sha256: createHash('sha256').update(text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')).digest('hex'), bytes: Buffer.byteLength(text) }]
  writeFileSync(join(dir, MANIFEST_FILE), typeof o.manifest === 'string' ? o.manifest : JSON.stringify(o.manifest ?? { ...official.manifest, version: o.version ?? VERSION, files }))
}
const filesIn = (dir: string) => existsSync(dir) ? readdirSync(dir).sort() : []

// ---- 1. The official package and its manifest -------------------------------------------------------------------

test('official Skill: manifest names tfspr-review, version and protocol kept apart, every file hashed and verified', () => {
  assert.equal(official.manifest.name, 'tfspr-review')
  assert.match(official.manifest.version, /^\d+\.\d+\.\d+$/)
  assert.equal(official.manifest.protocol.schemaVersion, 2)
  assert.deepEqual(official.manifest.files.map(f => f.path), ['SKILL.md'])
  assert.equal(official.files[0].sha256, fileHash(readFileSync(join(official.dir, 'SKILL.md'))))
  assert.equal(official.digest, digestOf(official.manifest.files))
  assert.equal(manifestProblem(official.manifest), '')
  const md = skillMd()
  assert.match(md, /^---\nname: tfspr-review\ndescription: .+\n---\n/)
  for (const s of ['[TFSPR-REQ:', '[TFSPR-HOME:', '[TFSPR-STATUS]', '[TFSPR-DELEGATED]', 'schemaVersion', 'needs_confirmation', 'critical', '嚴重', 'category', 'round']) assert.ok(md.includes(s), 'SKILL.md covers ' + s)
  // Soul and Skill stay apart: no Agent / Model / Effort forced, no SQLite / Outbox, no relay flow for new tasks.
  for (const banned of [/SQLite/i, /Outbox/i, /Gzip/i, /--model\s+\S+-\d/, /必須.*綜合審核/]) assert.ok(!banned.test(md), 'SKILL.md does not contain ' + banned)
  assert.ok(md.includes('一般聊天') && md.includes('不適用'), 'ordinary chats are out of scope')
  assert.ok(md.includes('tfspr-review-relay') && md.includes('一律不使用'), 'the old relay flow is excluded for new tasks')
})

test('manifest checks refuse unsafe paths, wrong names, missing SKILL.md and bad versions', () => {
  const ok = { ...official.manifest }
  for (const bad of [
    { ...ok, name: 'other' }, { ...ok, version: '1.0' }, { ...ok, format: 'x' }, { ...ok, files: [] },
    { ...ok, files: [{ path: '../SOUL.md', sha256: 'a'.repeat(64) }, ok.files[0]] }, { ...ok, files: [{ path: 'C:/x/SKILL.md', sha256: 'a'.repeat(64) }] },
    { ...ok, files: [{ path: 'README.md', sha256: 'a'.repeat(64) }] }, { ...ok, protocol: {} }, null, [],
  ]) assert.notEqual(manifestProblem(bad), '', JSON.stringify(bad)?.slice(0, 80))
  assert.equal(compareVersion('1.0.0', '1.0.1'), -1); assert.equal(compareVersion('1.10.0', '1.9.9'), 1); assert.equal(compareVersion('2.0.0', '2.0.0'), 0)
})

test('a damaged plugin copy of the Skill is never installed', async () => {
  const w = world(['損毀測試'])
  try {
    const dir = join(w.root, 'pkg'); mkdirSync(dir)
    writeFileSync(join(dir, 'SKILL.md'), skillMd() + '\n多一行')
    writeFileSync(join(dir, MANIFEST_FILE), JSON.stringify(official.manifest))
    assert.throws(() => loadOfficial(dir), /雜湊不符/)
    const m = createSkillManager({ bots: async () => w.bots, homeOf: async b => ({ ok: true, path: w.bots.find(x => x.id === b.id)!.home }), busy: async () => 0, workDir: join(w.root, 'work'), official: () => loadOfficial(dir) })
    const r = await m.apply(w.bots[0].id)
    assert.equal(r.ok, false); assert.equal(r.code, 'package_corrupt'); assert.equal(existsSync(w.dirOf(0)), false)
  } finally { w.done() }
})

// ---- 2. States read from the Bot home ---------------------------------------------------------------------------

test('states: not installed, current, update, newer local, modified, damaged, same-name conflict, unknown; CRLF is no edit', () => {
  const w = world(['狀態測試'])
  try {
    const home = w.bots[0].home, dir = w.dirOf(0)
    const st = () => inspectHome(home, official)
    assert.equal(st().state, 'not_installed')
    plant(dir); assert.equal(st().state, 'current'); assert.equal(st().installedVersion, VERSION)
    // A Git checkout that turns LF into CRLF (or adds a BOM) does not count as a change.
    writeFileSync(join(dir, 'SKILL.md'), '\uFEFF' + skillMd().replace(/\n/g, '\r\n')); assert.equal(st().state, 'current')
    rmSync(dir, { recursive: true }); plant(dir, { version: '0.9.0', text: skillMd().replace('版本 1.0.0', '版本 0.9.0') }); assert.equal(st().state, 'update_available'); assert.equal(st().installedVersion, '0.9.0')
    rmSync(dir, { recursive: true }); plant(dir, { version: '9.0.0', text: skillMd() + '\n未來版本\n' }); assert.equal(st().state, 'newer_local')
    // Edited after install: the manifest still names the old hash.
    rmSync(dir, { recursive: true }); plant(dir); writeFileSync(join(dir, 'SKILL.md'), skillMd().replace('嚴禁', '可以')); const m = st()
    assert.equal(m.state, 'modified'); assert.deepEqual(m.files, [{ path: 'SKILL.md', state: 'changed' }])
    // Same version number, different content (manifest rewritten to match the edit): still modified, never "current".
    rmSync(dir, { recursive: true }); plant(dir, { text: skillMd() + '\n自行加註\n' }); assert.equal(st().state, 'modified')
    // An extra file the plugin did not install.
    rmSync(dir, { recursive: true }); plant(dir); writeFileSync(join(dir, 'notes.md'), 'x'); assert.equal(st().state, 'modified')
    // Damaged: a listed file is gone; the manifest is not JSON.
    rmSync(dir, { recursive: true }); plant(dir); rmSync(join(dir, 'SKILL.md')); assert.equal(st().state, 'corrupt')
    rmSync(dir, { recursive: true }); plant(dir, { manifest: '{ not json' }); assert.equal(st().state, 'corrupt')
    // Same name, not the plugin's (no manifest).
    rmSync(dir, { recursive: true }); plant(dir, { noManifest: true }); assert.equal(st().state, 'conflict')
    rmSync(join(home, 'skills'), { recursive: true })
    // skills/ itself is a link: unknown, never written.
    const elsewhere = join(w.root, 'elsewhere'); mkdirSync(elsewhere)
    symlinkSync(elsewhere, join(home, 'skills'), 'junction')
    assert.equal(st().state, 'unknown')
  } finally { w.done() }
})

test('states also report the old relay Skill (never touched) and how Orca exposes skills to each agent', () => {
  const w = world(['舊 Skill 測試'])
  try {
    const home = w.bots[0].home
    mkdirSync(join(home, 'skills', LEGACY_SKILL), { recursive: true }); writeFileSync(join(home, 'skills', LEGACY_SKILL, 'SKILL.md'), '舊版')
    mkdirSync(join(home, '.claude'), { recursive: true }); symlinkSync(join(home, 'skills'), join(home, '.claude', 'skills'), 'junction')
    const s = inspectHome(home, official)
    assert.equal(s.legacy, true); assert.equal(s.exposure.claude, 'link'); assert.equal(s.exposure.agents, 'missing')
  } finally { w.done() }
})

// ---- 3. Install, update, idempotence, batch -----------------------------------------------------------------------

test('install into a Bot without the Skill, again (idempotent), and nothing else in the Bot home changes', async () => {
  const w = world(['安裝測試'])
  try {
    const home = w.bots[0].home
    mkdirSync(join(home, 'skills', 'my-own-skill'), { recursive: true }); writeFileSync(join(home, 'skills', 'my-own-skill', 'SKILL.md'), '我的')
    mkdirSync(join(home, 'skills', LEGACY_SKILL)); writeFileSync(join(home, 'skills', LEGACY_SKILL, 'SKILL.md'), '舊版中繼')
    const before = readFileSync(join(home, 'SOUL.md'), 'utf8')
    const r = await w.manager.apply(w.bots[0].id, { expect: 'not_installed' })
    assert.equal(r.ok, true, r.message); assert.equal(r.code, 'installed'); assert.equal(r.after, 'current'); assert.equal(r.backup, undefined)
    assert.deepEqual(filesIn(w.dirOf(0)), ['SKILL.md', MANIFEST_FILE])
    assert.equal(readFileSync(join(home, 'SOUL.md'), 'utf8'), before)
    assert.equal(readFileSync(join(home, 'skills', 'my-own-skill', 'SKILL.md'), 'utf8'), '我的')
    assert.equal(readFileSync(join(home, 'skills', LEGACY_SKILL, 'SKILL.md'), 'utf8'), '舊版中繼')
    assert.deepEqual(readdirSync(home).filter(n => n.startsWith('.tfspr')), [], 'no staging folders left')
    const again = await w.manager.apply(w.bots[0].id)
    assert.equal(again.ok, true); assert.equal(again.code, 'already_current')
    const s = await w.manager.status(w.bots[0].id)
    assert.equal(s.status.state, 'current'); assert.equal(s.status.legacy, true)
  } finally { w.done() }
})

test('update an older version: backed up outside the Bot home first, then replaced and verified', async () => {
  const w = world(['更新測試'])
  try {
    plant(w.dirOf(0), { version: '0.9.0', text: '舊版內容\n' })
    const r = await w.manager.apply(w.bots[0].id, { expect: 'update_available' })
    assert.equal(r.ok, true, r.message); assert.equal(r.code, 'updated'); assert.equal(r.before, 'update_available')
    assert.ok(r.backup && r.backup.startsWith(join(w.root, 'work', 'skill-backups')))
    assert.equal(readFileSync(join(r.backup!, SKILL_NAME, 'SKILL.md'), 'utf8'), '舊版內容\n')
    assert.ok(JSON.parse(readFileSync(join(r.backup!, 'backup.json'), 'utf8')).version === '0.9.0')
    assert.equal(inspectHome(w.bots[0].home, official).state, 'current')
    assert.ok(r.message.includes('新 Chat'))
  } finally { w.done() }
})

test('batch install and update: every Bot reports its own result; repeats and unknown IDs are skipped with a reason', async () => {
  const w = world(['批次一', '批次二', '批次三', '批次四'])
  try {
    plant(w.dirOf(1), { version: '0.9.0', text: '舊\n' })
    plant(w.dirOf(2), { noManifest: true })
    w.ctl.busy.set(w.bots[3].id, 1)
    const r = await w.manager.applyMany([
      { botId: w.bots[0].id, expect: 'not_installed' }, { botId: w.bots[1].id, expect: 'update_available' }, { botId: w.bots[2].id, expect: 'conflict' },
      { botId: w.bots[3].id }, { botId: w.bots[0].id }, { botId: randomUUID() }, { botId: '..' + '/../etc' },
    ])
    const by = Object.fromEntries(r.results.map(x => [x.botId, x]))
    assert.equal(r.results.length, 6, 'the duplicate is not run twice')
    assert.equal(by[w.bots[0].id].code, 'installed'); assert.equal(by[w.bots[1].id].code, 'updated')
    assert.equal(by[w.bots[2].id].code, 'needs_confirmation'); assert.equal(by[w.bots[3].id].code, 'bot_busy')
    assert.ok(r.results.some(x => x.code === 'bot_missing')); assert.ok(r.results.some(x => x.code === 'bot_invalid'))
    assert.equal(r.succeeded, 2); assert.equal(r.failed, 4)
    assert.equal(readFileSync(join(w.dirOf(2), 'SKILL.md'), 'utf8'), skillMd(), 'the conflicting copy is unchanged')
    assert.equal(existsSync(w.dirOf(3)), false)
  } finally { w.done() }
})

// ---- 4. Conflicts, modified copies, newer local versions ---------------------------------------------------------

test('same-name custom Skill, modified copy, damaged copy and newer local version: shown, never replaced without confirmation', async () => {
  const w = world(['衝突一', '修改二', '損毀三', '較新四'])
  try {
    plant(w.dirOf(0), { noManifest: true, text: '我自己寫的 tfspr-review\n' })
    plant(w.dirOf(1)); writeFileSync(join(w.dirOf(1), 'SKILL.md'), skillMd().replace('嚴禁', '盡量不要'))
    plant(w.dirOf(2)); rmSync(join(w.dirOf(2), 'SKILL.md'))
    plant(w.dirOf(3), { version: '9.0.0', text: '未來版本\n' })
    for (const [i, state] of [[0, 'conflict'], [1, 'modified'], [2, 'corrupt'], [3, 'newer_local']] as const) {
      assert.equal(planFor(state).confirm, true)
      const r = await w.manager.apply(w.bots[i].id)
      assert.equal(r.ok, false); assert.equal(r.code, 'needs_confirmation'); assert.equal(r.before, state)
    }
    assert.equal(readFileSync(join(w.dirOf(0), 'SKILL.md'), 'utf8'), '我自己寫的 tfspr-review\n')
    // Differences for the person to read before confirming.
    const d = await w.manager.diff(w.bots[1].id) as any
    assert.equal(d.ok, true); assert.equal(d.status.state, 'modified')
    const f = d.files.find((x: any) => x.path === 'SKILL.md')
    assert.equal(f.state, 'changed'); assert.ok(f.diff.lines.some((l: any) => l.op === '-' && l.text.includes('盡量不要'))); assert.ok(f.diff.lines.some((l: any) => l.op === '+' && l.text.includes('嚴禁')))
    // The state the person saw must still hold.
    const stale = await w.manager.apply(w.bots[1].id, { confirm: true, expect: 'conflict' })
    assert.equal(stale.code, 'state_changed')
    // Confirmed: replaced, the previous content kept as a backup.
    for (const i of [0, 1, 2, 3]) {
      const r = await w.manager.apply(w.bots[i].id, { confirm: true })
      assert.equal(r.ok, true, r.message); assert.equal(inspectHome(w.bots[i].home, official).state, 'current')
      if (i !== 2) assert.ok(r.backup && existsSync(join(r.backup, SKILL_NAME)))
    }
  } finally { w.done() }
})

test('lineDiff marks removed and added lines with context', () => {
  const d = lineDiff('a\nb\nc\nd\n', 'a\nB\nc\nd\ne\n')
  assert.deepEqual(d.lines.filter(l => l.op !== ' ').map(l => l.op + l.text), ['-b', '+B', '+e'])
  assert.equal(d.added, 2); assert.equal(d.removed, 1)
})

// ---- 5. Failures and recovery ------------------------------------------------------------------------------------

test('failure at every install step restores the previous Skill (or leaves nothing for a fresh install)', async () => {
  for (const step of ['staged', 'backed_up', 'before_swap', 'swapped']) {
    const w = world(['失敗 ' + step, '全新 ' + step])
    try {
      plant(w.dirOf(0), { version: '0.9.0', text: '原本的內容\n' })
      w.ctl.fault = step
      const r = await w.manager.apply(w.bots[0].id)
      assert.equal(r.ok, false, step); assert.ok(r.message.includes('已恢復原本的 Skill'), step + ': ' + r.message)
      assert.equal(readFileSync(join(w.dirOf(0), 'SKILL.md'), 'utf8'), '原本的內容\n', step)
      assert.equal(inspectHome(w.bots[0].home, official).state, 'update_available', step)
      assert.deepEqual(readdirSync(w.bots[0].home).filter(n => n.startsWith('.tfspr')), [], step + ': no staging left')
      if (step !== 'backed_up' && step !== 'staged') assert.ok(r.backup && existsSync(r.backup), step + ': backup kept')
      // A fresh install that fails leaves no folder.
      if (step === 'staged' || step === 'before_swap' || step === 'swapped') {
        w.ctl.fault = step
        const f = await w.manager.apply(w.bots[1].id)
        assert.equal(f.ok, false); assert.equal(existsSync(w.dirOf(1)), false, step + ': fresh install leaves nothing'); assert.ok(f.message.includes('未留下任何檔案'))
      }
      // The next try works.
      assert.equal((await w.manager.apply(w.bots[0].id)).ok, true)
    } finally { w.done() }
  }
})

test('an install interrupted mid-swap (worker gone) is rolled back the next time the Bot is read', async () => {
  const w = world(['中斷測試'])
  try {
    const home = w.bots[0].home, dir = w.dirOf(0)
    plant(dir, { version: '0.9.0', text: '原本\n' })
    // As the worker left it: the old copy moved aside, the new one half way in, the journal says "swapping".
    const old = join(home, '.tfspr-skill-old-1700000000000-0badc0de'), staging = join(home, '.tfspr-skill-new-1700000000000-0badc0de')
    renameSync(dir, old); mkdirSync(dir); writeFileSync(join(dir, 'SKILL.md'), '寫到一半')
    mkdirSync(staging)
    mkdirSync(join(w.root, 'work', 'skill-ops'), { recursive: true })
    writeFileSync(join(w.root, 'work', 'skill-ops', w.bots[0].id + '.json'), JSON.stringify({ botId: w.bots[0].id, home, staging, old, phase: 'swapping' }))
    const s = await w.manager.status(w.bots[0].id)
    assert.equal(s.status.state, 'update_available')
    assert.equal(readFileSync(join(dir, 'SKILL.md'), 'utf8'), '原本\n')
    assert.equal(existsSync(old), false); assert.equal(existsSync(staging), false)
    assert.equal(existsSync(join(w.root, 'work', 'skill-ops', w.bots[0].id + '.json')), false)
    // A journal pointing outside the Bot home is ignored (never deletes there).
    const outside = join(w.root, 'outside'); mkdirSync(outside)
    writeFileSync(join(w.root, 'work', 'skill-ops', w.bots[0].id + '.json'), JSON.stringify({ botId: w.bots[0].id, home, staging: outside, old: outside, phase: 'staging' }))
    // Acceptance fix: it is not silently ignored either — the Bot shows 無法確認 and the journal is kept for a person.
    const st = await w.manager.status(w.bots[0].id)
    assert.equal(existsSync(outside), true)
    assert.equal(st.status.state, 'unknown'); assert.equal(st.status.recovery?.code, 'journal_corrupt')
    assert.equal(existsSync(join(w.root, 'work', 'skill-ops', w.bots[0].id + '.json')), true)
  } finally { w.done() }
})

test('the same Bot never runs two Skill operations at once', async () => {
  const w = world(['並行測試'])
  try {
    const [a, b] = await Promise.all([w.manager.apply(w.bots[0].id), w.manager.apply(w.bots[0].id)])
    const codes = [a.code, b.code].sort()
    assert.deepEqual(codes, ['busy_op', 'installed'])
    assert.equal(inspectHome(w.bots[0].home, official).state, 'current')
  } finally { w.done() }
})

test('a Bot with review tasks still running is not updated (protocol version stays consistent)', async () => {
  const w = world(['忙碌測試'])
  try {
    plant(w.dirOf(0), { version: '0.9.0', text: '舊\n' })
    w.ctl.busy.set(w.bots[0].id, 2)
    const r = await w.manager.apply(w.bots[0].id)
    assert.equal(r.code, 'bot_busy'); assert.ok(r.message.includes('2 個進行中的審核任務'))
    assert.equal(readFileSync(join(w.dirOf(0), 'SKILL.md'), 'utf8'), '舊\n')
    w.ctl.busy.set(w.bots[0].id, 0)
    assert.equal((await w.manager.apply(w.bots[0].id)).ok, true)
  } finally { w.done() }
})

// ---- 6. Bot identity and path safety ----------------------------------------------------------------------------

test('Bot identity: deleted, renamed, same name, bot.json of another Bot, missing home; nothing is written', async () => {
  const w = world(['身分一', '身分二', '同名', '同名'])
  try {
    // Deleted (not listed any more).
    const ghost = randomUUID()
    assert.equal((await w.manager.apply(ghost)).code, 'bot_missing')
    assert.equal((await w.manager.status(ghost)).status.state, 'bot_unavailable')
    // Same name (case-insensitive): the home cannot be told apart.
    assert.equal((await w.manager.apply(w.bots[2].id)).code, 'bot_ambiguous')
    assert.equal(existsSync(w.dirOf(2)), false); assert.equal(existsSync(w.dirOf(3)), false)
    // Renamed in Orca: resolved by ID every time, the home still checked by bot.json.
    w.bots[0].name = '身分一（改名）'
    assert.equal((await w.manager.apply(w.bots[0].id)).ok, true)
    // The home Orca reports holds another Bot's bot.json.
    w.ctl.homes.set(w.bots[1].id, w.bots[0].home)
    const wrong = await w.manager.apply(w.bots[1].id)
    assert.equal(wrong.code, 'home_mismatch'); assert.equal(existsSync(w.dirOf(1)), false)
    // No home / a home that does not exist / a relative path.
    w.ctl.homes.set(w.bots[1].id, null); assert.equal((await w.manager.apply(w.bots[1].id)).code, 'home_missing')
    w.ctl.homes.set(w.bots[1].id, join(w.root, 'nowhere')); assert.equal((await w.manager.apply(w.bots[1].id)).code, 'home_missing')
    w.ctl.homes.set(w.bots[1].id, 'bots/b1'); assert.equal((await w.manager.apply(w.bots[1].id)).code, 'home_invalid')
    // Orca's list unreadable.
    w.ctl.botsThrow = true; assert.equal((await w.manager.apply(w.bots[1].id)).code, 'bots_unreadable')
  } finally { w.done() }
})

test('path safety: a linked skills folder or Skill folder is never written; bad IDs refused', async () => {
  const w = world(['路徑一', '路徑二'])
  try {
    const elsewhere = join(w.root, 'elsewhere'); mkdirSync(elsewhere)
    symlinkSync(elsewhere, join(w.bots[0].home, 'skills'), 'junction')
    const r = await w.manager.apply(w.bots[0].id)
    assert.equal(r.ok, false); assert.deepEqual(readdirSync(elsewhere), [])
    mkdirSync(join(w.bots[1].home, 'skills'))
    symlinkSync(elsewhere, w.dirOf(1), 'junction')
    const r2 = await w.manager.apply(w.bots[1].id)
    assert.equal(r2.code, 'needs_confirmation'); assert.equal(r2.before, 'conflict')
    const r3 = await w.manager.apply(w.bots[1].id, { confirm: true })
    assert.equal(r3.ok, false); assert.deepEqual(readdirSync(elsewhere), [], 'nothing written through the link')
    for (const id of ['', '..', '../x', 'C:\\Windows', randomUUID() + '/..']) assert.equal((await w.manager.apply(id)).code, 'bot_invalid')
  } finally { w.done() }
})

// ---- 7. Export and manual install ------------------------------------------------------------------------------

test('export writes the package with its manifest and notes, never overwrites; a manual copy of it is recognised', async () => {
  const w = world(['手動安裝'])
  try {
    const out = join(w.root, 'export'); mkdirSync(out)
    assert.equal(w.manager.exportPackage('relative/path').ok, false)
    assert.equal(w.manager.exportPackage(join(w.root, 'missing')).ok, false)
    const r = w.manager.exportPackage(out) as any
    assert.equal(r.ok, true, r.message)
    assert.deepEqual(filesIn(r.path), [SKILL_NAME, '安裝說明.md'])
    assert.deepEqual(filesIn(join(r.path, SKILL_NAME)), ['SKILL.md', MANIFEST_FILE])
    assert.ok(readFileSync(join(r.path, '安裝說明.md'), 'utf8').includes('skills'))
    assert.equal((w.manager.exportPackage(out) as any).ok, false, 'an existing export is not overwritten')
    // Manual install: copy the folder into <home>/skills/.
    mkdirSync(join(w.bots[0].home, 'skills'))
    for (const f of ['SKILL.md', MANIFEST_FILE]) { mkdirSync(w.dirOf(0), { recursive: true }); writeFileSync(join(w.dirOf(0), f), readFileSync(join(r.path, SKILL_NAME, f))) }
    assert.equal((await w.manager.status(w.bots[0].id)).status.state, 'current')
  } finally { w.done() }
})

test('list: every Bot with its state, the official version and the protocol version', async () => {
  const w = world(['清單一', '清單二'])
  try {
    plant(w.dirOf(1))
    const l = await w.manager.list()
    assert.equal(l.official.version, VERSION); assert.equal(l.official.schemaVersion, 2)
    assert.deepEqual(l.bots.map(b => b.state), ['not_installed', 'current'])
    assert.deepEqual(l.bots.map(b => b.agent), ['claude', 'codex'])
    assert.ok(SOUL_SNIPPET.includes('tfspr-review') && SOUL_SNIPPET.length < 200)
  } finally { w.done() }
})

// ---- 8. The brief follows the Skill; v0.7.2 tasks keep their text -------------------------------------------------

const brief = (skill?: BriefTask['skill']): BriefTask => ({ requestId: '11111111-2222-4333-8444-555555555555', prId: 990001, prUrl: 'https://tfs.example.com/tfs/DefaultCollection/p/_git/r/pullrequest/990001', sha: A, targetSha: B, botId: BOT_A, botName: '測試審核 Bot', reviewKind: 'initial', ...(skill ? { skill } : {}) })

test('brief: names tfspr-review in both modes, keeps every validated rule, and never asks for the relay flow', () => {
  const none = reviewBrief(brief()), installed = reviewBrief(brief({ state: 'installed', version: '1.0.0' })), fallback = reviewBrief(brief({ state: 'fallback', status: 'not_installed' }))
  assert.ok(!none.includes('tfspr-review'), 'a v0.7.2 task keeps its exact text')
  for (const b of [installed, fallback]) {
    assert.ok(b.includes('官方共用審核 Skill「tfspr-review」'))
    assert.ok(b.includes('不使用舊版 tfspr-review-relay'))
    for (const k of ['[TFSPR-REQ:', '外掛請求 ID：', 'PR 編號：', '送出時 Source：', 'Target：', '類型：', '工作目錄：', '限制：', '"phase":"completed"', '"phase":"failed"', '"phase":"needs_confirmation"', '"round":"review"', '"prId":990001', 'null']) assert.ok(b.includes(k), k)
    assert.ok(b.length < 12000)
  }
  assert.ok(installed.includes('本 Bot 已安裝 1.0.0') && installed.includes('其餘欄位與格式依 tfspr-review Skill'))
  assert.ok(fallback.includes('尚未安裝最新版、審核 chat 的 Agent 不一定讀得到，或無法確認') && fallback.includes('category 為簡短分類'), 'fallback keeps the full v0.7.2 rules')
  assert.ok(fallback.includes('reviewType'))
  // A brief is matched exactly against itself (Home Chat forwarding check), whatever the mode.
  for (const b of [none, installed, fallback]) assert.equal(briefState([{ kind: 'message', role: 'user', text: b }], brief().requestId, b), 'exact')
  const home = homeBrief(brief({ state: 'installed', version: '1.0.0' }), { briefFile: 'C:/x/brief.md', homeWorktreeId: 'folder:abc', agent: 'claude' })
  // Acceptance fix: Home Chat is already open and may not have loaded the Skill: its brief never depends on it.
  assert.ok(home.includes('不需要另外載入 Skill') && home.includes('[TFSPR-DELEGATED]') && home.includes('不使用舊版 tfspr-review-relay'))
  assert.ok(!home.includes('必須遵循'))
  assert.ok(!homeBrief(brief(), { briefFile: 'C:/x/brief.md', homeWorktreeId: 'folder:abc', agent: 'claude' }).includes('tfspr-review'))
})

test('skillUseFor: installed only with the current official files in a home whose bot.json names the Bot', () => {
  const w = world(['brief 測試'])
  try {
    const b = w.bots[0]
    assert.deepEqual(skillUseFor(b.id, b.home, official, { agent: 'claude', mode: 'direct' }), { state: 'fallback', status: 'not_installed' })
    plant(w.dirOf(0))
    // Installed is not enough: the agent must reach the files through its own folder (acceptance fix).
    assert.equal(skillUseFor(b.id, b.home, official, { agent: 'claude', mode: 'direct' }).status, 'agent_unreachable')
    mkdirSync(join(b.home, '.claude')); symlinkSync(join(b.home, 'skills'), join(b.home, '.claude', 'skills'), 'junction')
    assert.deepEqual(skillUseFor(b.id, b.home, official, { agent: 'claude', mode: 'direct' }), { state: 'installed', version: VERSION, status: 'current', agents: 'claude:link' })
    assert.equal(skillUseFor(randomUUID(), b.home, official).status, 'bot_unavailable')
    writeFileSync(join(w.dirOf(0), 'SKILL.md'), '改過')
    assert.equal(skillUseFor(b.id, b.home, official).state, 'fallback')
    assert.equal(skillUseFor(b.id, join(w.root, 'nowhere'), official).status, 'unknown')
  } finally { w.done() }
})

test('engine: the brief is chosen at preflight and kept; Skill state, reported skill and reviewType are recorded', async () => {
  let state: any = { state: 'installed', version: '1.0.0', status: 'current' }
  const h = harness({ skillOf: () => state })
  try {
    // Fake Orca homes carry a path the way `worktree ps` does.
    for (const x of h.orca.homes) (x as any).path = 'C:/fake/bots/' + x.worktreeId
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t1.requestId, 42).replace('"phase":"completed"', '"reviewType":"security","skill":"tfspr-review@1.0.0","phase":"completed"')), 5)
    const t1 = h.task(42); await h.engine.enqueue(t1)
    const done = await h.until(t1.requestId, x => x.task === 'completed')
    assert.deepEqual(done.skill, state); assert.equal(done.reviewType, 'security'); assert.equal(done.skillReported, 'tfspr-review@1.0.0')
    const chat = reviewChats(h).find(c => c.entries.some((e: any) => e.text.includes(t1.requestId)))!
    assert.ok(chat.entries.find((e: any) => e.role === 'user')!.text.includes('本 Bot 已安裝 1.0.0'))
    const rec = h.record(t1.requestId)
    assert.equal(rec.skillState, 'installed'); assert.equal(rec.skillVersion, '1.0.0'); assert.equal(rec.skillReported, 'tfspr-review@1.0.0'); assert.equal(rec.reviewType, 'security')
    // Not installed: the complete brief, and the review still completes (single-Bot flow never stops for the Skill).
    state = { state: 'fallback', status: 'not_installed' }
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t2.requestId, 43)), 5)
    const t2 = h.task(43); await h.engine.enqueue(t2)
    const d2 = await h.until(t2.requestId, x => x.task === 'completed')
    assert.equal(d2.skill!.state, 'fallback'); assert.equal(h.record(t2.requestId).skillState, 'fallback')
    // skillOf throws: fallback, never a failed send.
    state = null
    const h2 = harness({ skillOf: () => { throw new Error('disk') } })
    try {
      for (const x of h2.orca.homes) (x as any).path = 'C:/fake/' + x.worktreeId
      h2.orca.onBrief = (_c, req) => setTimeout(() => h2.orca.answer(req, finalLine(t3.requestId, 44)), 5)
      const t3 = h2.task(44); await h2.engine.enqueue(t3)
      assert.equal((await h2.until(t3.requestId, x => x.task === 'completed')).skill!.state, 'fallback')
    } finally { h2.done() }
  } finally { h.done() }
})

test('engine: without a Skill source the brief and the task are exactly as in v0.7.2', async () => {
  const h = harness()
  try {
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t.requestId, 42)), 5)
    const t = h.task(42); await h.engine.enqueue(t)
    const done = await h.until(t.requestId, x => x.task === 'completed')
    assert.equal(done.skill, undefined)
    const chat = reviewChats(h)[0]
    assert.ok(!chat.entries.find((e: any) => e.role === 'user')!.text.includes('tfspr-review'))
  } finally { h.done() }
})

test('status parser: optional reviewType and skill are kept when well-formed, ignored otherwise, never fail a result', () => {
  const id = randomUUID()
  const line = (extra: string) => '[TFSPR-STATUS] {"schemaVersion":2,"requestId":"' + id + '","prId":5,"round":"review","phase":"needs_confirmation"' + extra + '}'
  assert.deepEqual([parseStatusReply(line(',"reviewType":"security","skill":"tfspr-review@1.0.0"')).status.reviewType, parseStatusReply(line(',"skill":"tfspr-review@1.0.0"')).status.skill], ['security', 'tfspr-review@1.0.0'])
  const bad = parseStatusReply(line(',"reviewType":"' + 'x'.repeat(60) + '","skill":"other@1"'))
  assert.equal(bad.error, ''); assert.equal(bad.status.reviewType, undefined); assert.equal(bad.status.skill, undefined)
})

// ---- 9. Soul templates name the Skill without repeating the protocol ---------------------------------------------

test('Soul templates: six roles kept, each with one short shared-Skill rule and no protocol details', () => {
  const list = loadSoulTemplates()
  assert.equal(list.length, 6)
  for (const t of list) {
    assert.equal((t.markdown.match(/tfspr-review/g) || []).length, 1, t.id)
    for (const banned of [/\[TFSPR-/, /schemaVersion/, /requestId/, /JSON/i, /Relay/i, /中繼/, /SQLite/i]) assert.ok(!banned.test(t.markdown), t.id + ' ' + banned)
  }
})

// ---- 10. Dispatch slots under concurrency ------------------------------------------------------------------------

test('dispatch slots: many tasks arriving together never exceed the limit; slots come back after failures and exceptions', async () => {
  const h = harness({ targetDelay: 25, storageDelay: 4 })
  try {
    const all = new Map<string, number>()
    h.orca.onBrief = (_c, req) => setTimeout(() => { const id = /\[TFSPR-REQ:([0-9a-f-]{36})\]/.exec(req.text)![1]; if (all.has(id)) h.orca.answer(req, finalLine(id, all.get(id)!)) }, 5)
    const mk = (n: number) => { const t = h.task(n); all.set(t.requestId, n); return t }
    const ts = [51, 52, 53, 54, 55, 56, 57, 58].map(mk)
    // Every enqueue starts its own preflight at once (the race v0.7.2 had: all saw a free slot).
    await Promise.all(ts.map(t => h.engine.enqueue(t)))
    let peak = 0
    const watch = setInterval(async () => { const d = await h.engine.diagnostics(); peak = Math.max(peak, d.dispatching) }, 2)
    for (const t of ts) await h.until(t.requestId, x => x.task === 'completed', 8000)
    clearInterval(watch)
    assert.ok(h.ctl.maxInTarget <= 2, 'preflights at once: ' + h.ctl.maxInTarget)
    assert.ok(peak <= 2, 'slots in use at once: ' + peak)
    // Failures and exceptions in the preflight give the slot back.
    h.ctl.targetThrow = 3
    h.ctl.target = { ok: false, code: 'target_changed', message: '測試：目標已變更' }
    const bad = [61, 62, 63].map(mk)
    await Promise.all(bad.map(t => h.engine.enqueue(t)))
    for (const t of bad) await h.until(t.requestId, x => x.task === 'needs_attention')
    h.ctl.target = null
    const after = [71, 72, 73].map(mk)
    await Promise.all(after.map(t => h.engine.enqueue(t)))
    for (const t of after) await h.until(t.requestId, x => x.task === 'completed', 8000)
    const d = await h.engine.diagnostics()
    assert.equal(d.preflight, 0); assert.equal(d.dispatching, 0)
  } finally { h.done() }
})

test('dispatch slots: a cancelled queued task frees its turn; long reviews do not hold slots', async () => {
  const h = harness({ targetDelay: 10 })
  try {
    // Reviews that never answer: tracked separately, they hold no dispatch slot.
    const slow = [81, 82, 83].map(n => h.task(n))
    for (const t of slow) await h.engine.enqueue(t)
    for (const t of slow) await h.until(t.requestId, x => x.task === 'sent' || x.task === 'reviewing' || x.task === 'awaiting_result')
    const d = await h.engine.diagnostics()
    assert.equal(d.dispatching, 0)
    const c = h.task(84); await h.engine.enqueue(c)
    const r = await h.engine.cancel(c.requestId)
    const after = await h.get(c.requestId)
    assert.ok(r && (after!.task === 'failed' || after!.task === 'launching' || after!.task === 'sent' || after!.task === 'reviewing'))
    const free = h.task(85)
    h.orca.onBrief = (_c, req) => { if (req.text.includes(free.requestId)) setTimeout(() => h.orca.answer(req, finalLine(free.requestId, 85)), 5) }
    await h.engine.enqueue(free)
    await h.until(free.requestId, x => x.task === 'completed')
    assert.equal((await h.engine.diagnostics()).preflight, 0)
  } finally { h.done() }
})

// ---- 11. SHA: sent without a Target, TFS has one later ----------------------------------------------------------

test('SHA: sent without Target SHA, TFS gives a full pair later: only that pair is verified, mixes rejected, halves unverified', () => {
  const sent = { sha: A }
  // The Bot reports a full pair: TFS decides (it is no longer passed on its Source alone).
  assert.deepEqual(shaVerdict({ sourceSha: A, targetSha: B }, sent), { ok: 'tfs' })
  assert.deepEqual(shaVerdict({ sourceSha: A, targetSha: B }, sent, { sourceSha: A, targetSha: B }), { ok: true, check: 'current' })
  const mix = shaVerdict({ sourceSha: A, targetSha: D }, sent, { sourceSha: A, targetSha: B }) as any
  assert.equal(mix.code, 'sha_mismatch'); assert.ok(mix.detail.includes('混合'))
  assert.equal((shaVerdict({ sourceSha: C, targetSha: D }, sent, { sourceSha: A, targetSha: B }) as any).code, 'sha_mismatch')
  // The Bot leaves the Target out while TFS has one: saved, but only as unverified.
  assert.deepEqual(shaVerdict({ sourceSha: A, targetSha: null }, sent, { sourceSha: A, targetSha: B }), { ok: true, check: 'missing' })
  assert.deepEqual(shaVerdict({ sourceSha: C, targetSha: null }, sent, { sourceSha: C, targetSha: B }), { ok: true, check: 'missing' })
  assert.equal((shaVerdict({ sourceSha: D, targetSha: null }, sent, { sourceSha: C, targetSha: B }) as any).code, 'sha_mismatch')
  assert.deepEqual(shaVerdict({ sourceSha: null, targetSha: B }, sent, { sourceSha: A, targetSha: B }), { ok: true, check: 'missing' })
  assert.equal((shaVerdict({ sourceSha: null, targetSha: D }, sent, { sourceSha: A, targetSha: B }) as any).code, 'sha_mismatch')
  // TFS unreadable: unverified (watched), never passed.
  assert.equal((shaVerdict({ sourceSha: A, targetSha: null }, sent, null) as any).code, 'sha_unverified')
  // Nothing reported: missing without asking TFS. Older TFS without any Target: Source alone, as before.
  assert.deepEqual(shaVerdict({ sourceSha: null, targetSha: null }, sent), { ok: true, check: 'missing' })
  assert.deepEqual(shaVerdict({ sourceSha: A, targetSha: null }, sent, { sourceSha: A, targetSha: '' }), { ok: true, check: 'source_only' })
  assert.equal((shaVerdict({ sourceSha: D, targetSha: null }, sent, { sourceSha: A, targetSha: '' }) as any).code, 'sha_mismatch')
  // A task sent with the full pair is unchanged.
  assert.deepEqual(shaVerdict({ sourceSha: A, targetSha: B }, { sha: A, targetSha: B }), { ok: true, check: 'sent' })
})

test('SHA in the engine: sent without Target, TFS has it now — verified pair completes as current, a mix is not saved', async () => {
  const h = harness()
  try {
    h.ctl.version = { sourceSha: A, targetSha: B }
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t1.requestId, 42, { review: { conclusion: 'passed', sourceSha: A, targetSha: B, reviewedAt: null, issues: [], limitations: [] } })), 5)
    const t1 = h.task(42, { targetSha: undefined }); await h.engine.enqueue(t1)
    assert.equal((await h.until(t1.requestId, x => x.task === 'completed')).shaCheck, 'current')
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t2.requestId, 43, { review: { conclusion: 'passed', sourceSha: A, targetSha: D, reviewedAt: null, issues: [], limitations: [] } })), 5)
    const t2 = h.task(43, { targetSha: undefined }); await h.engine.enqueue(t2)
    const e2 = await h.until(t2.requestId, x => x.task === 'needs_attention')
    assert.equal(e2.taskCode, 'sha_mismatch'); assert.equal(h.record(t2.requestId).botState, 'unknown')
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t3.requestId, 44, { review: { conclusion: 'passed', sourceSha: A, targetSha: null, reviewedAt: null, issues: [], limitations: [] } })), 5)
    const t3 = h.task(44, { targetSha: undefined }); await h.engine.enqueue(t3)
    assert.equal((await h.until(t3.requestId, x => x.task === 'completed')).shaCheck, 'missing')
    const stored = (h.store.get(TASKS_KEY) as any)
    assert.ok(stored[t1.requestId] && stored[t3.requestId])
  } finally { h.done() }
})

// Real Orca 1.4.305 rejects a panel answer that is not strict JSON ("skills.apply answered with a non-JSON value"):
// an install without a backup carries `backup: undefined`. The worker must send every Skill answer as plain JSON.
const undefinedAt = (v: any, at = '$'): string | null => {
  if (v === undefined) return at
  if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { const r = undefinedAt(x, at + '.' + k); if (r) return r }
  return null
}
test('Skill answers reach Orca as strict JSON: the manager may leave undefined fields, the worker strips them', async () => {
  const w = world(['JSON 測試'])
  try {
    const r = await w.manager.applyMany([{ botId: w.bots[0].id, expect: 'not_installed' }])
    assert.equal(r.results[0].ok, true)
    assert.ok(undefinedAt(r), 'the raw manager answer has undefined fields (what Orca refused)')
    assert.equal(undefinedAt(JSON.parse(JSON.stringify(r))), null)
    const worker = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
    for (const name of ['skills.list', 'skills.apply', 'skills.diff', 'skills.export']) {
      const at = worker.indexOf("orca.panels.handle('" + name + "'"), end = worker.indexOf('})\n', at)
      const body = worker.slice(at, end)
      const returns = body.match(/return [^;]{0,8}/g) || []
      assert.ok(returns.length > 0, name)
      for (const r of returns) assert.match(r, /^return plain\(/, name + ' answers through plain(): ' + r)
    }
  } finally { w.done() }
})

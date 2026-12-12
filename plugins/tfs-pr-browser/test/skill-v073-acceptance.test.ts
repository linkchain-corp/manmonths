// v0.7.3 acceptance fixes: Skill installed ≠ reachable by the agent ≠ loaded (brief choice), the Skill operation ↔ review
// task race, and the install journal (atomic writes, strict recovery, failures that stop). Fictitious data only:
// temporary folders as Bot homes, invented Bot names and PR numbers; never a real Orca Bot, SOUL.md or TFS.
import { assert, test } from 'orca/testing'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, symlinkSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { createSkillManager, loadOfficial, inspectHome, agentAccess, skillUseFor, SKILL_NAME, type SkillBot } from '../src/skill-manager'
import { reviewBrief, homeBrief, type BriefTask } from '../src/review-protocol'
import { finalLine, BOT_A, BOT_B } from './fake-orca'
import { harness, sleep, reviewChats } from './task-harness'

const official = loadOfficial()
const VERSION = official.manifest.version
const OLD_TEXT = '---\nname: tfspr-review\ndescription: 舊版（測試）\n---\n舊版內容\n'

type Ctl = { busy: Map<string, number>; busyDelay: number; fault: (step: string) => void }
/** Orca-like Bot homes (bot.json, SOUL.md, another custom Skill) and a Skill manager over them. */
function world(names: string[], root = mkdtempSync(join(tmpdir(), 'tfspr-acc-'))) {
  const bots = names.map((name, i) => {
    const home = join(root, 'bots', 'b' + i)
    const id = randomUUID()
    if (!existsSync(home)) {
      mkdirSync(join(home, 'skills', 'my-own-skill'), { recursive: true })
      writeFileSync(join(home, 'bot.json'), JSON.stringify({ id, name, agent: 'claude' }))
      writeFileSync(join(home, 'SOUL.md'), '# ' + name + '\n自訂 SOUL\n')
      writeFileSync(join(home, 'skills', 'my-own-skill', 'SKILL.md'), '---\nname: my-own-skill\ndescription: 使用者自己的 Skill\n---\n')
    }
    const own = JSON.parse(readFileSync(join(home, 'bot.json'), 'utf8'))
    return { id: own.id as string, name, agent: 'claude', paused: false, home }
  })
  const ctl: Ctl = { busy: new Map(), busyDelay: 0, fault: () => {} }
  const make = () => createSkillManager({
    bots: async () => bots.map(({ home, ...b }) => b as SkillBot),
    homeOf: async bot => ({ ok: true, path: bots.find(b => b.id === bot.id)!.home }),
    busy: async id => { if (ctl.busyDelay) await sleep(ctl.busyDelay); return ctl.busy.get(id) ?? 0 },
    workDir: join(root, 'work'),
    fault: step => ctl.fault(step),
  })
  const dirOf = (i: number) => join(bots[i].home, 'skills', SKILL_NAME)
  const journalOf = (i: number) => join(root, 'work', 'skill-ops', bots[i].id + '.json')
  const untouched = (i: number) => {
    assert.equal(readFileSync(join(bots[i].home, 'SOUL.md'), 'utf8'), '# ' + names[i] + '\n自訂 SOUL\n', 'SOUL.md untouched')
    assert.ok(readFileSync(join(bots[i].home, 'skills', 'my-own-skill', 'SKILL.md'), 'utf8').includes('my-own-skill'), 'other Skill untouched')
  }
  const sideDirs = (i: number) => readdirSync(bots[i].home).filter(n => n.startsWith('.tfspr'))
  return { root, bots, ctl, manager: make(), make, dirOf, journalOf, untouched, sideDirs, done: () => rmSync(root, { recursive: true, force: true }) }
}
/** An older official-looking copy (manifest + SKILL.md), as an earlier plugin version would have installed. */
function plantOld(dir: string) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), OLD_TEXT)
  const m = loadOfficial().manifest
  writeFileSync(join(dir, 'tfspr-skill.json'), JSON.stringify({ ...m, version: '0.9.0', files: [{ path: 'SKILL.md', sha256: createHash('sha256').update(OLD_TEXT).digest('hex'), bytes: Buffer.byteLength(OLD_TEXT) }] }))
}
const link = (home: string, parts: string[]) => { mkdirSync(join(home, parts[0]), { recursive: true }); symlinkSync(join(home, 'skills'), join(home, ...parts), 'junction') }
const crash = (at: string) => (step: string) => { if (step === at) throw Object.assign(new Error('worker gone at ' + at), { simulatedCrash: true }) }

// ---- 1. Installed vs reachable by the agent vs loaded ---------------------------------------------------------------

test('agent access: link, missing link, link elsewhere, synced copy, copy not yet synced, stale copy', async () => {
  const w = world(['存取一'])
  try {
    const home = w.bots[0].home
    assert.equal((await w.manager.apply(w.bots[0].id)).ok, true)
    // Orca has not created the agents' folders yet.
    assert.equal(agentAccess(home, 'claude', official).state, 'missing')
    assert.equal(agentAccess(home, 'codex', official).state, 'missing')
    // Claude: a junction to skills → reads the official files through it.
    link(home, ['.claude', 'skills'])
    assert.deepEqual([agentAccess(home, 'claude', official).state, agentAccess(home, 'claude', official).via], ['available', 'link'])
    // Codex: a copy Orca made before the install (no tfspr-review yet), then synced, then outdated by an update.
    mkdirSync(join(home, '.agents', 'skills'), { recursive: true })
    assert.equal(agentAccess(home, 'codex', official).state, 'not_synced')
    cpSync(w.dirOf(0), join(home, '.agents', 'skills', SKILL_NAME), { recursive: true })
    assert.deepEqual([agentAccess(home, 'codex', official).state, agentAccess(home, 'codex', official).via], ['available', 'copy'])
    writeFileSync(join(home, '.agents', 'skills', SKILL_NAME, 'SKILL.md'), OLD_TEXT)
    assert.equal(agentAccess(home, 'codex', official).state, 'stale')
    // A link that points at another folder never counts.
    rmSync(join(home, '.claude', 'skills'), { recursive: true, force: true })
    const elsewhere = join(w.root, 'elsewhere'); mkdirSync(elsewhere)
    symlinkSync(elsewhere, join(home, '.claude', 'skills'), 'junction')
    assert.equal(agentAccess(home, 'claude', official).state, 'other')
    // inspectHome reports both, the installed state stays "current" (installed ≠ reachable).
    const s = inspectHome(home, official)
    assert.equal(s.state, 'current'); assert.equal(s.access!.claude.state, 'other'); assert.equal(s.access!.codex.state, 'stale')
  } finally { w.done() }
})

test('brief choice: direct needs the Bot agent to reach the files; home needs every agent; unknown agents get the full brief', async () => {
  const w = world(['選擇一'])
  try {
    const { id, home } = w.bots[0]
    const use = (agent: string | undefined, mode: 'direct' | 'home') => skillUseFor(id, home, official, { agent, mode })
    assert.equal(use('claude', 'direct').status, 'not_installed')
    await w.manager.apply(id)
    // Files installed, no link: never the short brief.
    for (const [a, m] of [['claude', 'direct'], ['codex', 'direct'], ['claude', 'home']] as const) { const u = use(a, m); assert.equal(u.state, 'fallback', a + m); assert.equal(u.status, 'agent_unreachable'); assert.ok(u.reason) }
    link(home, ['.claude', 'skills'])
    assert.equal(use('claude', 'direct').state, 'installed')
    assert.equal(use('codex', 'direct').state, 'fallback', 'a Codex Bot reads .agents/skills, which is still missing')
    // Home: Home Chat may open the review chat with another agent (SOUL.md decides) → both must reach the files.
    const h = use('claude', 'home'); assert.equal(h.state, 'fallback'); assert.ok(h.reason!.includes('Home Chat 可能改用其他 Agent'))
    link(home, ['.agents', 'skills'])
    assert.deepEqual(use('claude', 'home'), { state: 'installed', version: VERSION, status: 'current', agents: 'claude:link,codex:link' })
    assert.equal(use('codex', 'direct').state, 'installed')
    // Agent unknown or not supported: the full brief.
    assert.equal(use(undefined, 'direct').status, 'agent_unknown')
    assert.equal(use('gemini', 'direct').status, 'agent_unknown')
    // Updated Skill whose content no longer matches: the full brief again.
    writeFileSync(join(w.dirOf(0), 'SKILL.md'), OLD_TEXT)
    assert.equal(use('claude', 'direct').state, 'fallback')
  } finally { w.done() }
})

test('home brief never depends on the Skill (Home Chat is already open); the review brief tells the chat what to do without it', () => {
  const t: BriefTask = { requestId: randomUUID(), prId: 990002, prUrl: 'https://tfs.example.com/tfs/C/p/_git/r/pullrequest/990002', sha: 'a'.repeat(40), targetSha: 'b'.repeat(40), botId: randomUUID(), botName: '測試 Bot', reviewKind: 'initial' }
  for (const skill of [{ state: 'installed' as const, version: VERSION }, { state: 'fallback' as const, status: 'agent_unreachable' }]) {
    const home = homeBrief({ ...t, skill }, { briefFile: 'C:/x/b.md', homeWorktreeId: 'folder:x', agent: 'claude' })
    assert.ok(home.includes('不需要另外載入 Skill') && home.includes('已開啟的 Home Chat 可能尚未載入'))
    for (const step of ['orca agent launch', 'orca agent send', '[TFSPR-DELEGATED]']) assert.ok(home.includes(step), step)
  }
  const short = reviewBrief({ ...t, skill: { state: 'installed', version: VERSION } })
  assert.ok(short.includes('若本 chat 讀不到這個 Skill') && short.includes('未載入 tfspr-review'))
  const full = reviewBrief({ ...t, skill: { state: 'fallback', status: 'agent_unreachable' } })
  assert.ok(full.includes('Agent 不一定讀得到') && full.includes('category 為簡短分類'))
})

test('engine: the Skill check gets the Bot agent and the dispatch mode; home mode keeps the Home brief independent of it', async () => {
  const calls: any[] = []
  const h = harness({ skillOf: (bot, _home, mode) => { calls.push({ agent: (bot as any).agent, mode }); return { state: 'installed', version: VERSION, status: 'current', agents: 'claude:link' } } })
  try {
    for (const x of h.orca.homes) (x as any).path = 'C:/fake/bots/' + x.worktreeId
    h.orca.onBrief = (_c, req) => setTimeout(() => h.orca.answer(req, finalLine(t.requestId, 51)), 5)
    const t = h.task(51); await h.engine.enqueue(t)
    const done = await h.until(t.requestId, x => x.task === 'completed')
    assert.deepEqual(calls[0], { agent: 'claude', mode: 'direct' })
    assert.equal(done.skill!.agents, 'claude:link')
  } finally { h.done() }
})

// ---- 2. Skill operation ↔ review task race ----------------------------------------------------------------------------

test('engine: a task waits while its Bot Skill is installed or updated; another Bot is not held up', async () => {
  const busy = new Set<string>([BOT_A])
  const order: string[] = []
  const h = harness({ skillBusy: id => busy.has(id), skillOf: bot => { order.push('skill:' + bot.id); return { state: 'fallback', status: 'not_installed' } } })
  try {
    for (const x of h.orca.homes) (x as any).path = 'C:/fake/bots/' + x.worktreeId
    h.orca.onBrief = (_c, req) => setTimeout(() => { for (const t of [ta, tb]) if (req.text.includes(t.requestId)) h.orca.answer(req, finalLine(t.requestId, t.prId)) }, 5)
    const ta = h.task(61)
    const tb = h.task(62, { botId: BOT_B, botName: 'New bot', snapshot: { botId: BOT_B, botName: 'New bot', agent: 'codex', model: '', effort: '', mode: 'direct', rev: 1, routeSource: 'global' } })
    await h.engine.enqueue(ta); await h.engine.enqueue(tb)
    await h.until(tb.requestId, x => x.task === 'completed')
    const waiting = await h.get(ta.requestId)
    assert.equal(waiting!.task, 'queued', 'Bot A waits while its Skill operation runs')
    assert.equal(waiting!.attempts.launch, 0); assert.ok(!order.includes('skill:' + BOT_A), 'the Skill is not read during the operation')
    assert.equal(reviewChats(h).length, 1)
    busy.delete(BOT_A)
    await h.until(ta.requestId, x => x.task === 'completed')
    assert.ok(order.includes('skill:' + BOT_A), 'read after the operation ended')
  } finally { h.done() }
})

test('race: a task queued while an install checks for active reviews makes it refuse; the next install works and new tasks use it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tfspr-race-')), home = join(root, 'home')
  mkdirSync(join(home, 'skills'), { recursive: true })
  writeFileSync(join(home, 'bot.json'), JSON.stringify({ id: BOT_A, name: 'PR 審核', agent: 'claude' }))
  link(home, ['.claude', 'skills'])
  let engineRef: any
  const manager = createSkillManager({
    bots: async () => [{ id: BOT_A, name: 'PR 審核', agent: 'claude', paused: false }],
    homeOf: async () => ({ ok: true, path: home }),
    // As the worker counts it: every active task of this Bot, queued ones included (read after a slow moment).
    busy: async botId => { await sleep(40); return (await engineRef.active()).filter((t: any) => t.botId === botId).length },
    workDir: join(root, 'work'),
  })
  const h = harness({ skillBusy: botId => manager.isBusy(botId), skillOf: (bot, p, mode) => skillUseFor(bot.id, p, official, { agent: (bot as any).agent, mode }) })
  engineRef = h.engine
  try {
    for (const x of h.orca.homes) (x as any).path = home
    const t1 = h.task(71), t2 = h.task(72)
    h.orca.onBrief = (_c, req) => setTimeout(() => { for (const t of [t1, t2]) if (req.text.includes(t.requestId)) h.orca.answer(req, finalLine(t.requestId, t.prId)) }, 5)
    const op = manager.apply(BOT_A)
    await sleep(5)
    assert.equal(manager.isBusy(BOT_A), true)
    await h.engine.enqueue(t1)
    const r = await op
    assert.equal(r.code, 'bot_busy', 'a review queued meanwhile stops the install (one protocol version per review)')
    assert.equal(manager.isBusy(BOT_A), false, 'released after the refusal')
    assert.equal(existsSync(join(home, 'skills', SKILL_NAME)), false)
    const d1 = await h.until(t1.requestId, x => x.task === 'completed')
    assert.equal(d1.skill!.state, 'fallback'); assert.equal(d1.skill!.status, 'not_installed')
    // No review active now: the install runs, and the next task (Claude reaches it through the link) gets the short brief.
    assert.equal((await manager.apply(BOT_A)).ok, true)
    await h.engine.enqueue(t2)
    const d2 = await h.until(t2.requestId, x => x.task === 'completed')
    assert.equal(d2.skill!.state, 'installed'); assert.equal(d2.skill!.agents, 'claude:link')
  } finally { h.done(); rmSync(root, { recursive: true, force: true }) }
})

test('Skill operation lock is released after success, failure, an exception and a crash; never shared between Bots', async () => {
  const w = world(['鎖一', '鎖二'])
  try {
    const [a, b] = w.bots
    assert.equal((await w.manager.apply(a.id)).ok, true); assert.equal(w.manager.isBusy(a.id), false)
    plantOld(w.dirOf(1))
    w.ctl.fault = step => { if (step === 'swapped') throw Object.assign(new Error('boom'), { code: 'boom' }) }
    const f = await w.manager.apply(b.id)
    assert.equal(f.ok, false); assert.equal(w.manager.isBusy(b.id), false, 'released after failure')
    w.ctl.fault = crash('before_swap')
    await assert.rejects(() => w.manager.apply(b.id))
    assert.equal(w.manager.isBusy(b.id), false, 'released after a crash-like exception')
    // While Bot B is busy, Bot A is not.
    w.ctl.fault = () => {}; w.ctl.busyDelay = 30
    const p = w.manager.apply(b.id)
    await sleep(5)
    assert.equal(w.manager.isBusy(b.id), true); assert.equal(w.manager.isBusy(a.id), false)
    await p
    assert.equal(w.manager.isBusy(b.id), false)
  } finally { w.done() }
})

// ---- 3. Journal: atomic, strict recovery, failures stop -----------------------------------------------------------------

test('journal: written atomically at every step (always a complete record, no temporary file left)', async () => {
  const w = world(['日誌一'])
  try {
    plantOld(w.dirOf(0))
    const seen: any[] = []
    w.ctl.fault = step => { if (step !== 'recover') seen.push({ step, journal: JSON.parse(readFileSync(w.journalOf(0), 'utf8')) }) }
    const r = await w.manager.apply(w.bots[0].id)
    assert.equal(r.ok, true)
    assert.deepEqual(seen.map(s => s.journal.phase), ['staging', 'staging', 'swapping', 'swapping'])
    assert.ok(seen.every(s => s.journal.v === 2 && s.journal.hadTarget === true))
    assert.ok(seen[2].journal.backup && existsSync(seen[2].journal.backup), 'the journal names the backup once it exists')
    assert.equal(existsSync(w.journalOf(0)), false)
    assert.deepEqual(readdirSync(join(w.root, 'work', 'skill-ops')), [], 'no temporary journal file left')
    w.untouched(0)
  } finally { w.done() }
})

test('journal damaged: the Bot shows 無法確認, install and update stop, the journal stays byte for byte (repeated tries too)', async () => {
  const w = world(['損毀一'])
  try {
    plantOld(w.dirOf(0))
    mkdirSync(join(w.root, 'work', 'skill-ops'), { recursive: true })
    for (const bad of ['{"botId":', '[]', JSON.stringify({ botId: randomUUID(), home: w.bots[0].home, phase: 'swapping' }), JSON.stringify({ botId: w.bots[0].id, home: w.bots[0].home, phase: 'teleport' })]) {
      writeFileSync(w.journalOf(0), bad)
      const s = await w.manager.status(w.bots[0].id)
      assert.equal(s.status.state, 'unknown'); assert.equal(s.status.recovery!.code, 'journal_corrupt'); assert.ok(s.status.message.includes(w.journalOf(0)))
      for (let i = 0; i < 2; i++) {
        const r = await w.manager.apply(w.bots[0].id)
        assert.equal(r.ok, false); assert.equal(r.code, 'journal_corrupt')
        assert.equal(readFileSync(w.journalOf(0), 'utf8'), bad, 'never overwritten')
      }
      assert.equal(readFileSync(join(w.dirOf(0), 'SKILL.md'), 'utf8'), OLD_TEXT)
      assert.deepEqual(w.sideDirs(0), [])
    }
    w.untouched(0)
  } finally { w.done() }
})

test('worker gone during an update or a fresh install: the next worker re-verifies and recovers at every step', async () => {
  for (const step of ['staged', 'backed_up', 'before_swap', 'swapped']) {
    const w = world(['中斷更新 ' + step, '中斷安裝 ' + step])
    try {
      plantOld(w.dirOf(0))
      w.ctl.fault = crash(step)
      await assert.rejects(() => w.manager.apply(w.bots[0].id))
      // A fresh install has nothing to back up: no 'backed_up' step, it simply completes.
      if (step === 'backed_up') assert.equal((await w.manager.apply(w.bots[1].id)).ok, true)
      else await assert.rejects(() => w.manager.apply(w.bots[1].id))
      assert.ok(existsSync(w.journalOf(0)), step + ': journal left behind')
      // A new worker (new manager, same work folder).
      w.ctl.fault = () => {}
      const next = w.make()
      const s0 = await next.status(w.bots[0].id)
      assert.equal(s0.status.state, 'update_available', step + ': the old version is back')
      assert.equal(readFileSync(join(w.dirOf(0), 'SKILL.md'), 'utf8'), OLD_TEXT)
      const s1 = await next.status(w.bots[1].id)
      assert.equal(s1.status.state, step === 'swapped' || step === 'backed_up' ? 'current' : 'not_installed', step + ': a fresh install is finished only when verified')
      for (const i of [0, 1]) { assert.deepEqual(w.sideDirs(i), [], step + ': no side folder'); assert.equal(existsSync(w.journalOf(i)), false); w.untouched(i) }
      // And the operation works again.
      assert.equal((await next.apply(w.bots[0].id)).ok, true)
    } finally { w.done() }
  }
})

test('recovery that fails stops the Bot, keeps the journal and names the backup; it works once the cause is gone', async () => {
  const w = world(['復原失敗'])
  try {
    plantOld(w.dirOf(0))
    w.ctl.fault = crash('swapped')
    await assert.rejects(() => w.manager.apply(w.bots[0].id))
    const before = readFileSync(w.journalOf(0), 'utf8'), backup = JSON.parse(before).backup
    assert.ok(backup && existsSync(join(backup, SKILL_NAME, 'SKILL.md')))
    w.ctl.fault = step => { if (step === 'recover') throw Object.assign(new Error('locked'), { code: 'EBUSY' }) }
    const next = w.make()
    for (let i = 0; i < 2; i++) {
      const s = await next.status(w.bots[0].id)
      assert.equal(s.status.state, 'unknown'); assert.equal(s.status.recovery!.code, 'recovery_failed')
      assert.ok(s.status.message.includes(backup), 'backup location reported'); assert.ok(s.status.message.includes('已停止'))
      const r = await next.apply(w.bots[0].id, { confirm: true })
      assert.equal(r.code, 'recovery_failed'); assert.equal(r.backup, backup)
      assert.equal(readFileSync(w.journalOf(0), 'utf8'), before, 'journal never overwritten')
    }
    w.ctl.fault = () => {}
    assert.equal((await next.status(w.bots[0].id)).status.state, 'update_available')
    assert.equal(readFileSync(join(w.dirOf(0), 'SKILL.md'), 'utf8'), OLD_TEXT)
    w.untouched(0)
  } finally { w.done() }
})

test('recovery re-verifies the home and paths: another home, a linked side folder or a lost original stop without deleting', async () => {
  const w = world(['重新驗證'])
  try {
    const { id, home } = w.bots[0]
    plantOld(w.dirOf(0))
    mkdirSync(join(w.root, 'work', 'skill-ops'), { recursive: true })
    const tag = '1700000000000-0badc0de', staging = join(home, '.tfspr-skill-new-' + tag), old = join(home, '.tfspr-skill-old-' + tag)
    const j = (x: any) => writeFileSync(w.journalOf(0), JSON.stringify({ v: 2, botId: id, home, staging, old, hadTarget: true, phase: 'swapping', ...x }))
    // Journal written for another Bot home (e.g. the Bot was moved): not trusted.
    j({ home: join(w.root, 'other-home') })
    assert.equal((await w.manager.status(id)).status.recovery!.code, 'recovery_unsafe')
    // The "old" side folder is a link to somewhere else: never renamed into place, never deleted.
    const elsewhere = join(w.root, 'elsewhere'); mkdirSync(elsewhere); writeFileSync(join(elsewhere, 'keep.txt'), '別刪')
    symlinkSync(elsewhere, old, 'junction'); j({})
    assert.equal((await w.manager.status(id)).status.recovery!.code, 'recovery_unsafe')
    assert.equal(readFileSync(join(elsewhere, 'keep.txt'), 'utf8'), '別刪')
    assert.equal(readFileSync(join(w.dirOf(0), 'SKILL.md'), 'utf8'), OLD_TEXT)
    rmSync(old, { recursive: true, force: true })
    // The original is neither in place nor aside: never guessed, the person is told.
    rmSync(w.dirOf(0), { recursive: true, force: true }); j({ backup: join(w.root, 'work', 'skill-backups', id, tag + '-0.9.0') })
    const s = await w.manager.status(id)
    assert.equal(s.status.recovery!.code, 'recovery_failed'); assert.ok(s.status.message.includes('skill-backups'))
    assert.ok(existsSync(w.journalOf(0)))
    w.untouched(0)
  } finally { w.done() }
})

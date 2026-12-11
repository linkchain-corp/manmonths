// v0.7.0 Bot templates and creating a Bot from a template. Every test runs in its own temporary folder with a fake
// LOCALAPPDATA and a fake Orca (Bot list + Bot homes made the way Orca makes them): never the real Orca, never TFS.
// All names and data are fictional. B-numbers refer to the stage-3 acceptance list.
import { assert, test } from 'orca/testing'
import * as fs from 'node:fs'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, cpSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir, userInfo } from 'node:os'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { DataCenter, LOCATION_FILE } from '../src/data-center'
import { createBotFactory, suggestName, BINDING_FORMAT, RESERVATION_TTL_MS } from '../src/bot-factory'
import { loadTemplates, readTemplate, renderTemplate, botNameProblem, destinationOf } from '../src/bot-templates'
import { createDispatcher } from '../src/dispatch'

const TEMPLATES = fileURLToPath(new URL('../bot-templates/', import.meta.url))
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const G = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'))
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex')
/** Every file under a folder with its hash: "nothing changed" means this is equal before and after. */
function snapshot(dir: string, rel = ''): Record<string, string> {
  const out: Record<string, string> = {}
  if (!existsSync(join(dir, rel))) return out
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? rel + '/' + e.name : e.name
    if (e.isDirectory()) Object.assign(out, snapshot(dir, r)); else out[r] = sha(join(dir, r))
  }
  return out
}
const ORCA_SOUL = (name: string) => '# ' + name + '\n\n協助主人處理工作。\n'

/** A fake Orca: Bots and their homes, as Orca writes them (bot.json, AGENTS.md, CLAUDE.md, SOUL.md). */
function world(options: { botsFail?: boolean } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'tfspr-bots-')), env = { LOCALAPPDATA: join(tmp, 'Local') }
  const botsRoot = join(tmp, 'home', '.orca', 'bots')
  const bots: { id: string; name: string; paused: boolean; agent: string; home: string }[] = []
  let serial = 0
  const storage = new Map<string, any>()
  const store = { get: async (k: string) => storage.has(k) ? JSON.parse(JSON.stringify(storage.get(k))) : null, set: async (k: string, v: any) => { storage.set(k, JSON.parse(JSON.stringify(v))) } }
  const orca = {
    state: { botsFail: !!options.botsFail },
    /** The person presses Create bot in Orca. */
    create(name: string, agent = 'claude', soul: string | null = ORCA_SOUL(name)) {
      const id = G(700 + ++serial), home = join(botsRoot, 'bot-' + serial)
      mkdirSync(home, { recursive: true })
      writeFileSync(join(home, 'bot.json'), JSON.stringify({ id, name, agent, avatar: 'mascot:A1', members: [] }, null, 2))
      writeFileSync(join(home, 'AGENTS.md'), '# ' + name + '\n\nYou are ' + name + ', a bot that runs in Orca.\n')
      writeFileSync(join(home, 'CLAUDE.md'), '@AGENTS.md\n')
      if (soul !== null) writeFileSync(join(home, 'SOUL.md'), soul)
      bots.push({ id, name, paused: false, agent, home })
      return bots[bots.length - 1]
    },
    bots, botsRoot,
  }
  const makeDc = (s = store) => new DataCenter({ env, version: '0.7.0', storage: s })
  const selected: string[] = []
  const makeFactory = (dc: DataCenter, extra: any = {}) => createBotFactory({
    dataCenter: dc, version: '0.7.0', templatesRoot: TEMPLATES,
    bots: async () => { if (orca.state.botsFail) throw Object.assign(new Error('Orca 無法使用'), { code: 'cli_failed' }); return bots.map(b => ({ id: b.id, name: b.name, paused: b.paused, agent: b.agent })) },
    botHome: async bot => { const b = bots.find(x => x.id === bot.id); if (!b) throw new Error('找不到'); return b.home },
    selectBot: async id => { selected.push(id) },
    ...extra,
  })
  return { tmp, env, orca, storage, store, makeDc, makeFactory, selected, app: join(tmp, 'Local', 'Orca-TFSPR'), close: () => rmSync(tmp, { recursive: true, force: true }) }
}
async function ready(w: ReturnType<typeof world>, extra: any = {}) { const dc = w.makeDc(); await dc.init(); return { dc, f: w.makeFactory(dc, extra) } }
const err = async (p: Promise<any>) => { try { await p } catch (e: any) { return e } throw new Error('expected an error') }

test('B01 the PR review template validates as an Orca bot package and keeps the existing review rules', () => {
  const { templates, errors } = loadTemplates(TEMPLATES)
  assert.deepEqual(errors, [])
  const t = templates.find(x => x.id === 'pr-review')!
  assert.ok(t, 'pr-review template')
  assert.equal(t.version, '1.0.0'); assert.equal(t.defaults.botName, 'PR 審核'); assert.equal(t.defaults.agent, 'claude')
  assert.deepEqual(t.skills, ['tfspr-data-center', 'tfspr-review-relay'])
  assert.deepEqual(t.files.map(f => f.to).sort(), ['SOUL.md', 'skills/tfspr-data-center/SKILL.md', 'skills/tfspr-review-relay/SKILL.md'])
  const soul = t.files.find(f => f.to === 'SOUL.md')!.text
  // Kept as is: Traditional Chinese, Home Chat control, one review chat per review, the four levels, the result format.
  for (const must of ['台灣繁體中文', 'Home Chat 只負責接單、交辦、追蹤及回覆原始請求', '`--chat new`', '[TFSPR-STATUS]', '🔴 嚴重', '🟠 高', '🟡 中', '🔵 低', '🟢 **審核通過**', '🔴 **審核未通過**', '⚪ **無法完成審核**', '[AI-REVIEW-SUMMARY]', '[AI-REVIEW-DETAIL]', '不得修改原始碼、Commit、Push、投票或合併 PR'])
    assert.ok(soul.includes(must), 'SOUL keeps: ' + must)
  assert.ok(soul.startsWith('# {{botName}}\n\n你是資深 Code Reviewer'), 'the first paragraph is what Orca lists as the specialty')
  const relay = t.files.find(f => f.to === 'skills/tfspr-review-relay/SKILL.md')!.text
  for (const phase of ['accepted', 'reviewing', 'needs_confirmation', 'completed', 'failed', '"schemaVersion":2', 'changes_required', 'critical', 'high', 'medium', 'low']) assert.ok(relay.includes(phase), 'relay skill: ' + phase)
  const dcSkill = t.files.find(f => f.to === 'skills/tfspr-data-center/SKILL.md')!.text
  for (const must of ['data-center-location.json', 'manifest.json', 'storageId', 'directories.reviewHistory', 'storage.reviewHistory.file', 'bindings']) assert.ok(dcSkill.includes(must), 'data center skill: ' + must)
})

test('B02 templates hold no local path, account, token, intranet address or real project data', () => {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)])
  for (const file of walk(TEMPLATES)) {
    const text = readFileSync(file, 'utf8')
    assert.equal(/[A-Za-z]:\\(Users|AI|Orca|Program)|\/Users\/|https?:\/\/(tfs|devops|git)\.|tfs\.[a-z0-9-]+\.(tw|com|net)|ghp_[A-Za-z0-9]{10}|github[_]pat_|xox[bp]-|password\s*[:=]|token\s*[:=]\s*\S{8}/i.test(text), false, file)
    // The account running the tests must not appear either (checked at run time so no name is written here).
    for (const who of [userInfo().username, process.env.USERNAME, process.env.USER].filter((x): x is string => !!x && x.length > 2)) assert.equal(text.toLowerCase().includes(who.toLowerCase()), false, file)
    // Data center paths are resolved by the Bot at run time; the template never names pr-logs or C:.
    if (!file.endsWith('SKILL.md')) assert.equal(/pr-logs|review-history|%LOCALAPPDATA%/.test(text), false, file)
  }
})

test('B03 template validation: unknown variables, disallowed files, a skills list that does not match and broken metadata are refused', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'tfspr-tpl-'))
  try {
    const copy = (name: string, change: (dir: string) => void) => { const dir = join(tmp, name); cpSync(join(TEMPLATES, 'pr-review'), dir, { recursive: true }); const meta = read(join(dir, 'template.json')); meta.id = name; writeFileSync(join(dir, 'template.json'), JSON.stringify(meta)); change(dir); return dir }
    const refused = (dir: string, pattern: RegExp) => { try { readTemplate(dir); assert.fail('accepted ' + dir) } catch (e: any) { assert.match(String(e.message), pattern) } }
    refused(copy('bad-var', d => fs.appendFileSync(join(d, 'package', 'SOUL.md'), '\n{{storagePath}}\n')), /不支援的變數/)
    refused(copy('bad-file', d => writeFileSync(join(d, 'package', 'config.json'), '{}')), /不允許的檔案/)
    refused(copy('bad-skills', d => { const m = read(join(d, 'package', 'dev.orca.bot-sharing', 'bot.json')); m.skills = [{ name: 'tfspr-data-center' }]; writeFileSync(join(d, 'package', 'dev.orca.bot-sharing', 'bot.json'), JSON.stringify(m)) }), /skills 清單/)
    refused(copy('no-soul', d => rmSync(join(d, 'package', 'SOUL.md'))), /缺少 SOUL\.md/)
    refused(copy('bad-agent', d => { const m = read(join(d, 'template.json')); m.defaults.agent = 'other'; writeFileSync(join(d, 'template.json'), JSON.stringify(m)) }), /defaults\.agent/)
    refused(copy('bad-version', d => { const m = read(join(d, 'template.json')); m.version = 'latest'; writeFileSync(join(d, 'template.json'), JSON.stringify(m)) }), /版本/)
    refused(copy('tools', d => { const p = join(d, 'package', 'dev.orca.bot-sharing', 'bot.json'), m = read(p); m.tools = [{ id: 'x', name: 'x', url: 'https://example.com', headerNames: [] }]; writeFileSync(p, JSON.stringify(m)) }), /tools/)
    // A new template is only a new folder: loadTemplates offers it next to the others, the broken ones are reported.
    copy('second-bot', d => { const m = read(join(d, 'template.json')); m.name = '第二種 Bot'; writeFileSync(join(d, 'template.json'), JSON.stringify(m)) })
    const all = loadTemplates(tmp)
    assert.deepEqual(all.templates.map(t => t.id), ['second-bot'])
    assert.equal(all.errors.length, 7)
    assert.equal(destinationOf('skills/a/' + '../'.repeat(2) + 'x'), null); assert.equal(destinationOf('../SOUL.md'), null); assert.deepEqual(destinationOf('skills/a/b/c.md'), { to: 'skills/a/b/c.md', role: 'skill' })
    assert.equal(botNameProblem('a/b') !== '', true); assert.equal(botNameProblem('PR 審核'), ''); assert.equal(botNameProblem('  '), '請輸入 Bot 名稱。')
    const t = loadTemplates(TEMPLATES).templates[0], r = renderTemplate(t, { botName: '前端審核' })
    assert.ok(r.files.find(f => f.to === 'SOUL.md')!.text.startsWith('# 前端審核\n')); assert.equal(r.manifest.name, '前端審核')
    assert.equal(r.files.every(f => !f.text.includes('{{')), true)
  } finally { rmSync(tmp, { recursive: true, force: true }) }
})

test('B04 fresh Orca: reserve a name, the Bot is created in Orca, the template is applied and the binding is written to the data center', async () => {
  const w = world()
  try {
    const { dc, f } = await ready(w)
    const st0 = await f.status()
    assert.equal(st0.error, null); assert.equal(st0.dataCenter.ready, true); assert.equal(st0.dataCenter.storageId, dc.manifest!.storageId)
    assert.equal(st0.dataCenter.history!.file, join(dc.root, 'pr-logs', 'reviews.sqlite'), 'the review history is resolved from the manifest')
    assert.equal(st0.templates.length, 1); assert.deepEqual(st0.reservations, []); assert.deepEqual(st0.bindings, [])
    const p = await f.prepare({ templateId: 'pr-review', botName: 'PR 審核', agent: 'claude' })
    assert.match(p.reservation.id, UUID)
    const pending = join(dc.root, 'bots', 'pending', p.reservation.id + '.json'), res = read(pending)
    assert.equal(res.storageId, dc.manifest!.storageId); assert.deepEqual(res.knownBotIds, []); assert.equal(res.state, 'awaiting_bot')
    assert.equal((await f.check({ reservationId: p.reservation.id })).state, 'waiting', 'nothing new in Orca yet')
    const bot = w.orca.create('PR 審核')
    const before = { json: sha(join(bot.home, 'bot.json')), agents: sha(join(bot.home, 'AGENTS.md')), claude: sha(join(bot.home, 'CLAUDE.md')) }
    const c = await f.check({ reservationId: p.reservation.id })
    assert.equal(c.state, 'found'); assert.equal(c.bot.id, bot.id); assert.deepEqual(c.conflicts, []); assert.equal(c.plan.soul, 'replace')
    const done = await f.apply({ reservationId: p.reservation.id, botId: bot.id, select: true })
    assert.equal(done.ok, true); assert.equal(done.selected, true); assert.deepEqual(w.selected, [bot.id])
    const soul = readFileSync(join(bot.home, 'SOUL.md'), 'utf8')
    assert.ok(soul.startsWith('# PR 審核\n\n你是資深 Code Reviewer')); assert.equal(soul.includes('{{'), false)
    for (const s of ['tfspr-data-center', 'tfspr-review-relay']) assert.equal(existsSync(join(bot.home, 'skills', s, 'SKILL.md')), true, s)
    assert.deepEqual({ json: sha(join(bot.home, 'bot.json')), agents: sha(join(bot.home, 'AGENTS.md')), claude: sha(join(bot.home, 'CLAUDE.md')) }, before, 'Orca-owned files are never written')
    assert.equal(readdirSync(bot.home).some(n => n.startsWith('.tfspr-install-')), false, 'no staging left')
    const bindingFile = join(dc.root, 'bots', 'bindings', bot.id + '.json'), b = read(bindingFile), text = readFileSync(bindingFile, 'utf8')
    assert.equal(b.format, BINDING_FORMAT); assert.equal(b.storageId, dc.manifest!.storageId); assert.equal(b.botId, bot.id); assert.deepEqual(b.template, { id: 'pr-review', version: '1.0.0', name: 'PR 審核' })
    assert.equal(b.installed.length, 3); assert.equal(b.soulBackup, 'bindings/' + bot.id + '/SOUL.before-template.md')
    assert.equal(readFileSync(join(dc.root, 'bots', ...b.soulBackup.split('/')), 'utf8'), ORCA_SOUL('PR 審核'), 'the SOUL.md Orca wrote is kept')
    assert.equal(text.includes(w.tmp) || /[A-Za-z]:\\\\/.test(text), false, 'the binding holds no absolute path')
    assert.equal(existsSync(pending), false)
    const st = await f.status()
    assert.deepEqual(st.reservations, []); assert.equal(st.bindings.length, 1); assert.equal(st.bindings[0].state, 'ok')
    assert.deepEqual(Object.keys(f.boundBots()), [bot.id])
  } finally { w.close() }
})

test('B05 one template, several independent Bots; Bots that existed before are never touched', async () => {
  const w = world()
  try {
    const old = w.orca.create('既有 Bot', 'codex', '# 既有 Bot\n\n自訂內容\n')
    mkdirSync(join(old.home, 'skills', 'tfspr-data-center'), { recursive: true }); writeFileSync(join(old.home, 'skills', 'tfspr-data-center', 'SKILL.md'), '自訂 skill')
    const oldBefore = snapshot(old.home)
    const { dc, f } = await ready(w)
    const a = await f.prepare({ templateId: 'pr-review', botName: 'PR 審核', agent: 'claude' })
    const b = await f.prepare({ templateId: 'pr-review', botName: 'PR 審核 2', agent: 'codex' })
    const botA = w.orca.create('PR 審核'), botB = w.orca.create('PR 審核 2', 'codex')
    // The existing Bot can never be the target, even when named explicitly.
    assert.equal((await err(f.apply({ reservationId: a.reservation.id, botId: old.id }))).code, 'existing_bot')
    assert.equal((await f.check({ reservationId: a.reservation.id, botId: old.id })).state, 'choose')
    await f.apply({ reservationId: a.reservation.id, botId: botA.id })
    await f.apply({ reservationId: b.reservation.id, botId: botB.id })
    assert.ok(readFileSync(join(botA.home, 'SOUL.md'), 'utf8').startsWith('# PR 審核\n')); assert.ok(readFileSync(join(botB.home, 'SOUL.md'), 'utf8').startsWith('# PR 審核 2\n'))
    assert.deepEqual(snapshot(old.home), oldBefore, 'the existing Bot keeps its SOUL.md and its own skill')
    const st = await f.status()
    assert.deepEqual(st.bindings.map((x: any) => x.botName).sort(), ['PR 審核', 'PR 審核 2'])
    assert.equal(existsSync(join(dc.root, 'bots', 'bindings', old.id + '.json')), false)
    // Applying again to a bound Bot is refused (never overwritten twice).
    const c = await f.prepare({ templateId: 'pr-review', botName: 'PR 審核 3' })
    assert.equal((await err(f.apply({ reservationId: c.reservation.id, botId: botA.id }))).code, 'existing_bot')
  } finally { w.close() }
})

test('B06 a name that already exists (any case) or is being created is refused before anything is written', async () => {
  const w = world()
  try {
    w.orca.create('PR 審核')
    const { dc, f } = await ready(w)
    const e = await err(f.prepare({ templateId: 'pr-review', botName: 'pr 審核' }))
    assert.equal(e.code, 'name_taken'); assert.match(e.message, /「pr 審核 2」/, 'suggests a free name')
    assert.equal(existsSync(join(dc.root, 'bots', 'pending')) && readdirSync(join(dc.root, 'bots', 'pending')).length > 0, false)
    await f.prepare({ templateId: 'pr-review', botName: '前端審核' })
    assert.equal((await err(f.prepare({ templateId: 'pr-review', botName: '前端審核' }))).code, 'name_reserved')
    assert.equal((await err(f.prepare({ templateId: 'pr-review', botName: 'a:b' }))).code, 'bad_name')
    assert.equal((await err(f.prepare({ templateId: 'pr-review', botName: 'x', agent: 'unknown' }))).code, 'bad_agent')
    assert.equal((await err(f.prepare({ templateId: 'nope', botName: 'x' }))).code, 'template_missing')
    assert.equal(suggestName('PR 審核', ['PR 審核', 'pr 審核 2']), 'PR 審核 3')
    w.orca.state.botsFail = true
    assert.equal((await err(f.prepare({ templateId: 'pr-review', botName: '後端審核' }))).code, 'bots', 'without the Bot list nothing is reserved')
  } finally { w.close() }
})

test('B07 a skill folder already in the new Bot home is never replaced: apply refuses and changes nothing', async () => {
  const w = world()
  try {
    const { f } = await ready(w)
    const p = await f.prepare({ templateId: 'pr-review', botName: 'PR 審核' })
    const bot = w.orca.create('PR 審核')
    mkdirSync(join(bot.home, 'skills', 'tfspr-review-relay'), { recursive: true }); writeFileSync(join(bot.home, 'skills', 'tfspr-review-relay', 'SKILL.md'), '使用者自己的')
    const before = snapshot(bot.home)
    const c = await f.check({ reservationId: p.reservation.id })
    assert.deepEqual(c.conflicts, ['skills/tfspr-review-relay'])
    const e = await err(f.apply({ reservationId: p.reservation.id, botId: bot.id }))
    assert.equal(e.code, 'conflict'); assert.deepEqual(snapshot(bot.home), before)
  } finally { w.close() }
})

test('B08 a failure at any step rolls back: the Bot home is as before, no binding, no backup, and it can be applied again', async () => {
  for (const step of ['backup', 'stage', 'skill:tfspr-data-center', 'skill:tfspr-review-relay', 'soul', 'binding']) {
    const w = world()
    try {
      let armed = true
      const { dc, f } = await ready(w, { fault: (s: string) => { if (armed && s === step) throw Object.assign(new Error('模擬失敗 ' + s), { code: 'EIO' }) } })
      const p = await f.prepare({ templateId: 'pr-review', botName: 'PR 審核' })
      const bot = w.orca.create('PR 審核'), before = snapshot(bot.home)
      const e = await err(f.apply({ reservationId: p.reservation.id, botId: bot.id }))
      assert.match(e.message, /已復原/, step)
      assert.deepEqual(snapshot(bot.home), before, 'Bot home unchanged after ' + step)
      assert.equal(existsSync(join(dc.root, 'bots', 'bindings', bot.id + '.json')), false, step)
      assert.equal(existsSync(join(dc.root, 'bots', 'bindings', bot.id)), false, 'no backup left after ' + step)
      const res = read(join(dc.root, 'bots', 'pending', p.reservation.id + '.json'))
      assert.equal(res.state, 'awaiting_bot'); assert.equal(res.lastError.code, 'EIO'); assert.equal(res.installing, undefined)
      armed = false
      assert.equal((await f.apply({ reservationId: p.reservation.id, botId: bot.id })).ok, true, 'retry after ' + step)
    } finally { w.close() }
  }
})

test('B09 an apply interrupted half way (worker or Orca closed) is rolled back on the next read, or finished when its binding exists', async () => {
  for (const at of ['skill:tfspr-review-relay', 'soul', 'finish']) {
    const w = world()
    try {
      const side = join(w.tmp, 'crash')
      let dcRoot = '', home = ''
      const { dc, f } = await ready(w, { fault: (s: string) => { if (s === at) { cpSync(join(dcRoot, 'bots'), join(side, 'bots'), { recursive: true }); cpSync(home, join(side, 'home'), { recursive: true }) } } })
      dcRoot = dc.root
      const p = await f.prepare({ templateId: 'pr-review', botName: 'PR 審核' })
      const bot = w.orca.create('PR 審核'); home = bot.home
      const pristine = snapshot(bot.home)
      await f.apply({ reservationId: p.reservation.id, botId: bot.id })
      // Put the disk back to the moment of the crash, then start a new worker.
      rmSync(join(dc.root, 'bots'), { recursive: true, force: true }); cpSync(join(side, 'bots'), join(dc.root, 'bots'), { recursive: true })
      rmSync(bot.home, { recursive: true, force: true }); cpSync(join(side, 'home'), bot.home, { recursive: true })
      assert.equal(read(join(dc.root, 'bots', 'pending', p.reservation.id + '.json')).state, 'installing', 'the journal says installing')
      const again = w.makeFactory(dc), st = await again.status()
      if (at === 'finish') {
        assert.deepEqual(st.reservations, [], 'binding exists: the apply counts as done'); assert.equal(st.bindings.length, 1)
        assert.ok(readFileSync(join(bot.home, 'SOUL.md'), 'utf8').startsWith('# PR 審核'))
      } else {
        assert.deepEqual(snapshot(bot.home), pristine, 'rolled back after a crash at ' + at)
        assert.equal(st.reservations.length, 1); assert.equal(st.reservations[0].state, 'awaiting_bot'); assert.equal(st.reservations[0].lastError!.code, 'interrupted')
        assert.deepEqual(st.bindings, [])
        assert.equal((await again.apply({ reservationId: p.reservation.id, botId: bot.id })).ok, true)
      }
    } finally { w.close() }
  }
})

test('B10 Orca rewriting SOUL.md during the apply (its first-run turn) stops it; that SOUL.md is kept, the rest rolled back', async () => {
  const w = world()
  try {
    let home = ''
    const { f } = await ready(w, { fault: (s: string) => { if (s === 'skill:tfspr-review-relay') writeFileSync(join(home, 'SOUL.md'), '# PR 審核\n\nBot 第一次對話寫的內容\n') } })
    const p = await f.prepare({ templateId: 'pr-review', botName: 'PR 審核' })
    const bot = w.orca.create('PR 審核'); home = bot.home
    const e = await err(f.apply({ reservationId: p.reservation.id, botId: bot.id }))
    assert.equal(e.code, 'soul_changed')
    assert.equal(readFileSync(join(bot.home, 'SOUL.md'), 'utf8'), '# PR 審核\n\nBot 第一次對話寫的內容\n')
    assert.equal(existsSync(join(bot.home, 'skills')), false)
  } finally { w.close() }
})

test('B11 a Bot created under another name (or renamed in Orca) can be chosen; SOUL.md uses its real name; a Bot without SOUL.md works too', async () => {
  const w = world()
  try {
    const { dc, f } = await ready(w)
    const p = await f.prepare({ templateId: 'pr-review', botName: 'PR 審核' })
    const bot = w.orca.create('New bot', 'codex', null)
    const c = await f.check({ reservationId: p.reservation.id })
    assert.equal(c.state, 'choose'); assert.deepEqual(c.candidates.map((x: any) => x.name), ['New bot'])
    const chosen = await f.check({ reservationId: p.reservation.id, botId: bot.id })
    assert.equal(chosen.state, 'found'); assert.equal(chosen.plan.soul, 'create'); assert.equal(chosen.warnings.length, 2, 'name and agent differ')
    await f.apply({ reservationId: p.reservation.id, botId: bot.id })
    assert.ok(readFileSync(join(bot.home, 'SOUL.md'), 'utf8').startsWith('# New bot\n'))
    assert.equal(read(join(dc.root, 'bots', 'bindings', bot.id + '.json')).soulBackup, null)
  } finally { w.close() }
})

test('B12 a Bot home that is not this Bot (bot.json names another id) is refused', async () => {
  const w = world()
  try {
    const { f } = await ready(w)
    const p = await f.prepare({ templateId: 'pr-review', botName: 'PR 審核' })
    const bot = w.orca.create('PR 審核'), other = w.orca.create('別的 Bot')
    bot.home = other.home
    const before = snapshot(other.home)
    assert.equal((await err(f.apply({ reservationId: p.reservation.id, botId: bot.id }))).code, 'bot_home')
    assert.deepEqual(snapshot(other.home), before)
  } finally { w.close() }
})

test('B13 data center moved: the binding moves with it, the Bot resolves the new location through the location file, manifest and storageId', async () => {
  const w = world()
  try {
    const { dc, f } = await ready(w)
    const p = await f.prepare({ templateId: 'pr-review', botName: 'PR 審核' })
    const bot = w.orca.create('PR 審核')
    await f.apply({ reservationId: p.reservation.id, botId: bot.id })
    const storageId = dc.manifest!.storageId, target = join(w.tmp, 'D', 'TFSPR-資料')
    const moved = await dc.switchTo(target, 'migrate', () => '')
    assert.equal(moved.ok, true, JSON.stringify(moved))
    assert.equal(dc.manifest!.storageId, storageId, 'a move keeps the storageId')
    // What skill tfspr-data-center tells the Bot to do, step by step, from its own home only.
    const resolve = (home: string) => {
      const botId = read(join(home, 'bot.json')).id
      const loc = read(join(w.env.LOCALAPPDATA, 'Orca-TFSPR', LOCATION_FILE))
      const m = read(join(loc.path, 'manifest.json'))
      assert.equal(m.format, 'orca-tfs-pr-browser'); assert.equal(m.storageId, loc.storageId)
      const binding = read(join(loc.path, ...m.directories.bots.split('/'), 'bindings', botId + '.json'))
      assert.equal(binding.botId, botId); assert.equal(binding.storageId, m.storageId)
      return { root: loc.path, history: join(loc.path, ...m.directories.reviewHistory.split('/'), m.storage.reviewHistory.file) }
    }
    const r = resolve(bot.home)
    assert.equal(r.root, target); assert.equal(r.history, join(target, 'pr-logs', 'reviews.sqlite')); assert.equal(existsSync(join(target, 'pr-logs')), true)
    const st = await f.status()
    assert.equal(st.dataCenter.root, target); assert.equal(st.bindings[0].state, 'ok')
    assert.equal(readFileSync(join(bot.home, 'SOUL.md'), 'utf8').includes(target), false, 'nothing in the Bot home names the data center path')
  } finally { w.close() }
})

test('B14 reinstalling the plugin (Orca storage empty) finds the data center again and restores the Bot bindings', async () => {
  const w = world()
  try {
    const { dc, f } = await ready(w)
    const p = await f.prepare({ templateId: 'pr-review', botName: 'PR 審核' })
    const bot = w.orca.create('PR 審核')
    await f.apply({ reservationId: p.reservation.id, botId: bot.id })
    const target = join(w.tmp, 'E', 'Orca-TFSPR-data')
    assert.equal((await dc.switchTo(target, 'migrate', () => '')).ok, true)
    // A reinstall: a new install keeps nothing in Orca storage.
    const fresh = new Map<string, any>()
    const dc2 = w.makeDc({ get: async (k: string) => fresh.get(k) ?? null, set: async (k: string, v: any) => { fresh.set(k, v) } })
    await dc2.init()
    assert.equal(dc2.root, target, 'found through the location file')
    const f2 = w.makeFactory(dc2), st = await f2.status()
    assert.equal(st.bindings.length, 1); assert.equal(st.bindings[0].botId, bot.id); assert.equal(st.bindings[0].state, 'ok')
    assert.deepEqual(Object.keys(f2.boundBots()), [bot.id])
    // A Bot that was deleted in Orca is shown as such, not silently dropped.
    w.orca.bots.splice(0, 1)
    assert.equal((await f2.status()).bindings[0].state, 'bot_missing')
  } finally { w.close() }
})

test('B15 no data center, an unreadable Bot list, an expired reservation and cancelling are all handled without partial data', async () => {
  const w = world()
  try {
    const { dc, f } = await ready(w)
    const p = await f.prepare({ templateId: 'pr-review', botName: 'PR 審核' })
    w.orca.state.botsFail = true
    const st = await f.status()
    assert.equal(st.botsError!.code, 'cli_failed'); assert.equal(st.bindings.length, 0)
    assert.equal((await f.check({ reservationId: p.reservation.id })).state, 'error')
    w.orca.state.botsFail = false
    // Expired: a reservation older than a day is not trusted to tell new Bots from old ones.
    let clock = Date.now() + RESERVATION_TTL_MS + 1000
    const later = w.makeFactory(dc, { now: () => clock })
    const bot = w.orca.create('PR 審核')
    assert.equal((await later.check({ reservationId: p.reservation.id })).state, 'expired')
    assert.equal((await err(later.apply({ reservationId: p.reservation.id, botId: bot.id }))).code, 'expired')
    assert.equal((await later.status()).reservations[0].expired, true)
    await later.cancel({ reservationId: p.reservation.id })
    assert.deepEqual(readdirSync(join(dc.root, 'bots', 'pending')), [])
    assert.equal(existsSync(join(bot.home, 'skills')), false)
    clock = Date.now()
    // Data center unavailable: nothing is created anywhere.
    const broken = w.makeFactory({ ready: false, readOnly: false, changing: false, root: join(w.tmp, 'gone'), manifest: null, dir: () => '', defaultRoot: dc.defaultRoot, isDefault: false } as any)
    assert.equal((await err(broken.prepare({ templateId: 'pr-review', botName: 'x' }))).code, 'data_center')
    assert.equal((await broken.status()).error!.code, 'data_center')
  } finally { w.close() }
})

test('B16 a Bot created from the template goes through the existing relay path: the dispatcher resolves it and finds its home', async () => {
  const w = world()
  try {
    const { f } = await ready(w)
    const p = await f.prepare({ templateId: 'pr-review', botName: 'PR 審核' })
    const bot = w.orca.create('PR 審核')
    await f.apply({ reservationId: p.reservation.id, botId: bot.id })
    const calls: string[][] = []
    const d = createDispatcher({ dir: join(w.tmp, 'relay-v5'), env: { ORCA_CLI_COMMAND: process.execPath }, exec: async (_file, args) => {
      calls.push(args)
      if (args[0] === 'bot' && args[1] === 'list') return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { bots: w.orca.bots.map(b => ({ id: b.id, name: b.name, agent: b.agent, paused: false })) } }) }
      if (args[0] === 'worktree' && args[1] === 'ps') return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: { worktrees: w.orca.bots.map(b => ({ bot: b.name, botHome: true, hostId: 'local', isArchived: false, path: b.home })) } }) }
      return { code: 0, stderr: '', stdout: JSON.stringify({ ok: true, result: {} }) }
    } })
    const resolved = await d.resolveBot(bot.id)
    assert.equal(resolved.name, 'PR 審核'); assert.equal(resolved.agent, 'claude')
    assert.equal(await d.botHome(resolved), bot.home)
  } finally { w.close() }
})

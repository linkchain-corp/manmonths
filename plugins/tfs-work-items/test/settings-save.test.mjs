import './helpers/isolate-cache.mjs';
// v1.8.0-alpha.2：設定儲存順序與首次安裝回歸測試。
//   面板：settings-save.js 的儲存順序（連線 → Prompt → 專案名稱）、部分失敗保留資料、換 Collection 不寫舊別名
//   Worker：首次安裝一次完成所有設定；專案名稱與派送對應綁定 Collection，不會寫到其他 Collection
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import activate from '../worker/index.mjs';
import { startMockTfs, makeItems } from './mock-tfs.mjs';
import { ALIASES_KEY } from '../worker/project-aliases.mjs';

const closers = [];
after(async () => { for (const c of closers) await c(); });

const sandbox = {};
vm.runInNewContext(fs.readFileSync(new URL('../panel/settings-save.js', import.meta.url), 'utf8'), sandbox);
const { run, normUrl } = sandbox.TfsSettingsSave;

// ---------------------------------------------------------------- 面板：儲存順序
function recorder() {
  const order = [];
  const step = (name, fail = null) => async () => { order.push(name); if (fail) throw new Error(fail); };
  return { order, step };
}

test('儲存順序：先存連線設定，再存 Prompt，最後存依賴連線的專案名稱', async () => {
  const { order, step } = recorder();
  const res = await run({
    saveConnection: step('connection'),
    savePrompts: step('prompts'),
    aliases: { count: 2, draftUrl: 'https://tfs/tfs/A', savedUrl: () => 'https://TFS/tfs/A/', save: step('aliases'), discard: () => order.push('discard') }
  });
  assert.deepEqual(order, ['connection', 'prompts', 'aliases']);
  assert.equal(res.ok, true);
  assert.equal(res.connectionSaved, true);
  assert.equal(res.messages.length, 0);
});

test('首次安裝：沒有任何已儲存的設定時，一次完成連線、Prompt 與專案名稱', async () => {
  let saved = '';
  const order = [];
  const res = await run({
    saveConnection: async () => { saved = 'https://tfs.corp/tfs/DefaultCollection'; order.push('connection'); },
    savePrompts: async () => order.push('prompts'),
    // 首次安裝：專案清單是測試連線時以表單網址載入的；名稱寫入時需要已儲存的連線設定
    aliases: { count: 1, draftUrl: 'https://tfs.corp/tfs/DefaultCollection', savedUrl: () => saved, save: async () => { if (!saved) throw new Error('尚未儲存 TFS 連線設定'); order.push('aliases'); } }
  });
  assert.equal(res.ok, true);
  assert.deepEqual(order, ['connection', 'prompts', 'aliases']);
});

test('連線設定儲存失敗：其他設定都不寫入，全部保留', async () => {
  const { order, step } = recorder();
  let discarded = false;
  const res = await run({
    saveConnection: step('connection', '網址格式錯誤'),
    savePrompts: step('prompts'),
    aliases: { count: 3, draftUrl: 'a', savedUrl: () => 'a', save: step('aliases'), discard: () => { discarded = true; } }
  });
  assert.deepEqual(order, ['connection']);
  assert.equal(res.ok, false);
  assert.equal(res.connectionSaved, false);
  assert.equal(res.steps.prompts.status, 'pending');
  assert.equal(res.steps.aliases.status, 'pending');
  assert.equal(discarded, false);
  assert.match(res.messages[0], /網址格式錯誤.*已保留/);
});

test('部分儲存失敗：連線已儲存，失敗的部分保留未儲存資料並說明；其他部分照常儲存', async () => {
  const { order, step } = recorder();
  let res = await run({
    saveConnection: step('connection'),
    savePrompts: step('prompts', '儲存區無法寫入'),
    aliases: { count: 2, draftUrl: 'u', savedUrl: () => 'u', save: step('aliases') }
  });
  assert.deepEqual(order, ['connection', 'prompts', 'aliases'], 'Prompt 失敗不影響專案名稱');
  assert.equal(res.ok, false);
  assert.equal(res.connectionSaved, true);
  assert.equal(res.steps.prompts.status, 'error');
  assert.equal(res.steps.aliases.status, 'ok');
  assert.match(res.messages.join(' '), /連線設定已儲存.*Prompt 儲存失敗：儲存區無法寫入/);

  res = await run({
    saveConnection: async () => {},
    aliases: { count: 2, draftUrl: 'u', savedUrl: () => 'u', save: async () => { throw new Error('TFS 逾時'); }, discard: () => assert.fail('失敗時不可捨棄') }
  });
  assert.equal(res.steps.aliases.status, 'error');
  assert.equal(res.steps.prompts.status, 'skipped', '沒有變更就不儲存');
  assert.match(res.messages.join(' '), /專案名稱儲存失敗：TFS 逾時（尚未儲存的名稱已保留/);
});

test('修改 Collection：舊 Collection 的名稱編輯不寫入新的 Collection（捨棄並說明）', async () => {
  let wrote = false;
  let discarded = false;
  const res = await run({
    saveConnection: async () => {},
    aliases: { count: 4, draftUrl: 'https://tfs.corp/tfs/Old', savedUrl: () => 'https://tfs.corp/tfs/New', save: async () => { wrote = true; }, discard: () => { discarded = true; } }
  });
  assert.equal(wrote, false);
  assert.equal(discarded, true);
  assert.equal(res.steps.aliases.status, 'discarded');
  assert.equal(res.ok, true);
  assert.match(res.messages[0], /Collection 已變更，4 個專案名稱編輯/);
  assert.equal(normUrl(' HTTPS://x/Y// '), 'https://x/y');
});

// ---------------------------------------------------------------- Worker：首次安裝與 Collection 保護
function bootWorker(initial = {}) {
  const settings = { ...initial };
  const store = new Map();
  let pat = null;
  const handlers = new Map();
  activate({
    api: { major: 1, minor: 10 },
    log() {},
    settings: { get: async (k) => (k ? settings[k] : { ...settings }), set: async (k, v) => { settings[k] = v; } },
    secrets: { get: async () => pat, set: async (_k, v) => { pat = v; }, delete: async () => { pat = null; } },
    storage: { get: async (k) => (store.has(k) ? structuredClone(store.get(k)) : null), set: async (k, v) => { store.set(k, structuredClone(v)); } },
    host: { has: () => false, call: async () => { throw Object.assign(new Error('unknown'), { code: 'unknown_method' }); } },
    events: { on() {} },
    panels: { handle: (n, f) => handlers.set(n, f), post() {} }
  });
  return { call: (name, input) => handlers.get(name)(input || {}, {}), settings, store };
}

test('Worker 首次安裝：測試連線 → 儲存連線 → 儲存 Prompt → 儲存專案名稱，一次完成', async () => {
  const tfs = await startMockTfs({ items: makeItems({ perProject: { ProjA: 1, ProjB: 1 } }) });
  closers.push(tfs.close);
  const w = bootWorker();
  // 尚未儲存連線時寫入名稱會失敗（alpha.1 先存名稱再存連線，首次安裝因此失敗）
  await assert.rejects(w.call('aliases.set', { changes: [{ projectId: 'id-ProjA', alias: '甲' }], expectedTfsUrl: tfs.url }), (e) => e.code === 'not_configured');
  const t = await w.call('tfs.testConnection', { tfsUrl: tfs.url, authMode: 'pat', pat: 'pat-1' });
  assert.deepEqual(t.projects.map((p) => p.name).sort(), ['ProjA', 'ProjB']);
  // 依面板順序
  await w.call('tfs.saveConfig', { tfsUrl: `${tfs.url}/`, authMode: 'pat', pat: 'pat-1', project: '' });
  await w.call('chat.settings.set', { templates: { feature: '開發 {id}' }, defaultSendMode: 'mcp' });
  const res = await w.call('aliases.set', { changes: [{ projectId: 'id-ProjA', alias: '甲專案' }], expectedTfsUrl: tfs.url });
  assert.equal(res.changed, 1);
  assert.equal(res.projects.find((p) => p.name === 'ProjA').alias, '甲專案');
  assert.equal(w.settings.tfsUrl, tfs.url, '網址正規化（去掉結尾斜線）');
  const st = await w.call('chat.settings.get');
  assert.equal(st.defaultSendMode, 'mcp');
  assert.equal(st.tasks.find((x) => x.id === 'feature').template, '開發 {id}');
});

test('Worker：修改 Collection 後，舊 Collection 的名稱、匯入與派送對應都不會寫入新的 Collection', async () => {
  const a = await startMockTfs({ items: makeItems({ perProject: { ProjA: 1 } }), collectionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
  const b = await startMockTfs({ items: makeItems({ perProject: { ProjA: 1 } }), collectionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' });
  closers.push(a.close, b.close);
  const w = bootWorker({ tfsUrl: a.url, authMode: 'pat', apiVersion: '5.0' });
  await w.call('tfs.saveConfig', { pat: 'pat-1' });
  await w.call('aliases.set', { changes: [{ projectId: 'id-ProjA', alias: 'A 的名稱' }], expectedTfsUrl: a.url });
  // 使用者把 Collection 改成 B 並儲存，面板上仍有 A 的名稱編輯（兩個 Collection 的專案 ID 相同，最容易寫錯）
  await w.call('tfs.saveConfig', { tfsUrl: b.url });
  await assert.rejects(w.call('aliases.set', { changes: [{ projectId: 'id-ProjA', alias: '舊編輯' }], expectedTfsUrl: a.url }), (e) => e.code === 'collection_changed');
  await assert.rejects(w.call('aliases.previewImport', { data: '{"ProjA":"x"}', expectedTfsUrl: a.url }), (e) => e.code === 'collection_changed');
  await assert.rejects(w.call('aliases.applyImport', { data: '{"ProjA":"x"}', expectedTfsUrl: a.url }), (e) => e.code === 'collection_changed');
  const listB = await w.call('tfs.listProjects', {});
  assert.equal(listB.projects.find((p) => p.name === 'ProjA').alias, '', 'B 沒有被寫入 A 的名稱');
  const entries = w.store.get(ALIASES_KEY).entries;
  assert.deepEqual(entries.map((e) => [e.collectionId, e.alias]), [['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'A 的名稱']]);
  // 以 B 的清單編輯則正常寫入 B
  const ok = await w.call('aliases.set', { changes: [{ projectId: 'id-ProjA', alias: 'B 的名稱' }], expectedTfsUrl: `${b.url}/` });
  assert.equal(ok.changed, 1);
  // 切回 A：A 的名稱還在
  await w.call('tfs.saveConfig', { tfsUrl: a.url });
  assert.equal((await w.call('tfs.listProjects', {})).projects[0].alias, 'A 的名稱');
  // 派送對應：表單網址（尚未儲存）與已儲存的不同時拒絕
  await assert.rejects(w.call('chat.mapping.set', { tfsProject: 'ProjA', projectId: 'x', expectedTfsUrl: b.url }), (e) => e.code === 'collection_changed');
  await assert.rejects(w.call('chat.mapping.clear', { tfsProject: 'ProjA', expectedTfsUrl: b.url }), (e) => e.code === 'collection_changed');
  // 沒有帶 expectedTfsUrl（舊版面板）仍可使用
  const legacy = await w.call('aliases.set', { changes: [{ projectId: 'id-ProjA', alias: 'A2' }] });
  assert.equal(legacy.changed, 1);
});

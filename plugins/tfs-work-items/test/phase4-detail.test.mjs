import './helpers/isolate-cache.mjs';
// 第四階段：工項詳情、關聯、附件、留言、圖片暫存與快取資安補強（Worker ＋ 模擬 TFS）。
// 這些測試使用模擬 TFS（test/mock-tfs.mjs），不連線到真實的 TFS。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import activate from '../worker/index.mjs';
import * as Detail from '../worker/detail.mjs';
import { createBlobStore, CHUNK_BYTES } from '../worker/blob-store.mjs';
import { createCacheStore } from '../worker/cache-store.mjs';
import { parseIcacls } from '../worker/secure-store.mjs';
import { tfsRequestWindows } from '../worker/windows-auth.mjs';
import { startMockTfs, makeItems, attachmentUrl, ME, PEOPLE } from './mock-tfs.mjs';

const closers = [];
after(async () => { for (const c of closers) await c(); });
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tfs-wi-p4-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1×1 PNG 與 GIF（真實的圖片檔頭）
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const G = (n) => `0f1e2d3c-4b5a-6978-8796-${String(n).padStart(12, '0')}`;

async function boot({ items, mock = {}, settings: extra = {}, cacheDir = tmpDir(), pat = 'pat-token' } = {}) {
  const server = await startMockTfs({ items, ...mock });
  closers.push(server.close);
  const settings = { tfsUrl: server.url, project: '', apiVersion: '5.0', allowInsecureTls: false, authMode: 'pat', defaultAgent: 'claude', ...extra };
  const posts = [];
  const secret = { pat };
  let handlers;
  const start = () => {
    process.env.TFS_WORK_ITEMS_CACHE_DIR = cacheDir;
    handlers = new Map();
    activate({
      log() {},
      settings: { get: async (k) => (k ? settings[k] : { ...settings }), set: async (k, v) => { settings[k] = v; } },
      secrets: { get: async () => secret.pat, set: async (k, v) => { secret.pat = v; }, delete: async () => { secret.pat = null; } },
      storage: { get: async () => null, set: async () => {} },
      host: { call: async () => ({}), has: () => false },
      panels: { handle: (n, f) => handlers.set(n, f), post: (e, p) => posts.push([e, p]) }
    });
  };
  start();
  const call = (name, input) => handlers.get(name)(input || {}, {});
  return { tfs: server, call, settings, posts, secret, cacheDir, restart: async () => { await sleep(80); start(); } };
}

// 一組涵蓋各種工項類型的模擬資料（內容為模擬資料，不是真實工項）
function detailItems() {
  const items = makeItems({ perProject: { ProjA: 12 } });
  const [bug, task, feature, req, custom, child, related, secret, gone] = items;
  bug.type = 'Bug';
  bug.description = '<p>說明：<b>結帳</b>頁面錯誤</p>';
  bug.reproSteps = '<ol><li>登入</li><li>按下<strong>結帳</strong></li></ol><p><img src="{base}/_apis/wit/attachments/' + G(1) + '?fileName=screen.png"></p>';
  bug.systemInfo = '<p>Windows 11 / Edge 120</p>';
  bug.fields = { 'Microsoft.VSTS.Common.Severity': '2 - High', 'Custom.Customer': '模擬客戶', 'Custom.BusinessImpact': '<p>影響 <u>營收</u></p>', 'Microsoft.VSTS.Scheduling.RemainingWork': 3 };
  task.type = 'Task';
  task.description = '<p>只有說明</p>';
  feature.type = 'Feature';
  feature.description = '<table><tr><th>欄位</th><td>值</td></tr></table>';
  feature.acceptance = '<ul><li>可以匯出</li></ul>';
  req.type = 'Requirement';
  req.acceptance = '<p>驗收條件</p>';
  custom.type = '維運工單';
  custom.fields = { 'Custom.BusinessImpact': '<p>自訂 HTML 欄位</p>', 'Custom.Customer': '甲公司' };
  secret.forbidden = true;
  const rel = (relName, target, name) => ({ rel: relName, url: `{base}/_apis/wit/workItems/${target}`, attributes: { isLocked: false, ...(name ? { name } : {}) } });
  bug.relations = [
    rel('System.LinkTypes.Hierarchy-Reverse', feature.id, 'Parent'),
    rel('System.LinkTypes.Hierarchy-Forward', child.id, 'Child'),
    rel('System.LinkTypes.Related', related.id, 'Related'),
    rel('System.LinkTypes.Related', secret.id, 'Related'),
    rel('System.LinkTypes.Dependency-Reverse', task.id, 'Predecessor'),
    rel('System.LinkTypes.Dependency-Forward', req.id, 'Successor'),
    rel('System.LinkTypes.Duplicate-Forward', 999999, 'Duplicate'),
    rel('Custom.LinkTypes.Blocks-Forward', custom.id, 'Blocks'),
    { rel: 'AttachedFile', url: `{base}/_apis/wit/attachments/${G(1)}`, attributes: { name: 'screen.png', resourceSize: PNG.length, resourceCreatedDate: '2026-12-01T01:00:00Z' } },
    { rel: 'AttachedFile', url: `{base}/_apis/wit/attachments/${G(2)}`, attributes: { name: 'log.txt', resourceSize: 11 } },
    { rel: 'AttachedFile', url: `{base}/_apis/wit/attachments/${G(3)}`, attributes: { name: 'log.txt', resourceSize: 6 } },
    { rel: 'AttachedFile', url: `{base}/_apis/wit/attachments/${G(4)}`, attributes: { name: '..\\..\\evil.exe', resourceSize: 4 } },
    { rel: 'Hyperlink', url: 'https://example.com/spec', attributes: { comment: '規格' } },
    { rel: 'Hyperlink', url: 'javascript:alert(1)', attributes: {} },
    { rel: 'ArtifactLink', url: 'vstfs:///Git/Commit/abc', attributes: { name: 'Fixed in Commit' } }
  ];
  // 循環關聯：子工項的父項指回 Bug
  child.relations = [rel('System.LinkTypes.Hierarchy-Reverse', bug.id, 'Parent')];
  bug.comments = [
    { id: 1, text: '<p>第一則 <b>留言</b></p>', createdBy: { displayName: '王小明', uniqueName: 'CORP\\ming' }, createdDate: '2026-12-01T01:00:00Z', modifiedDate: '2026-12-01T01:00:00Z' },
    { id: 2, text: '<p>第二則（已編輯）</p>', createdBy: ME, createdDate: '2026-12-02T01:00:00Z', modifiedDate: '2026-12-03T05:00:00Z', modifiedBy: ME },
    { id: 3, text: '<p>第三則</p>', createdBy: PEOPLE[3], createdDate: '2026-12-04T01:00:00Z', modifiedDate: '2026-12-04T01:00:00Z' }
  ];
  const attachments = new Map([
    [G(1), { name: 'screen.png', data: PNG, contentType: 'application/octet-stream' }],
    [G(2), { name: 'log.txt', data: Buffer.from('hello world'), contentType: 'text/plain' }],
    [G(3), { name: 'log.txt', data: Buffer.from('second'), contentType: 'text/plain' }],
    [G(4), { name: 'evil.exe', data: Buffer.from('MZ..'), contentType: 'application/octet-stream' }],
    [G(5), { name: 'big.gif', data: Buffer.concat([GIF, Buffer.alloc(CHUNK_BYTES * 2 + 123, 7)]) }],
    [G(6), { name: 'secret.png', data: PNG, forbidden: true }]
  ]);
  return { items, bug, task, feature, req, custom, child, related, secret, gone, attachments };
}

// ---------------------------------------------------------------- 純邏輯
test('欄位分類：說明與重現步驟分開、依固定順序、空白欄位不列出、自訂 HTML 與其他欄位', () => {
  const meta = { 'Custom.Notes': { name: '備註', type: 'html' }, 'Custom.Customer': { name: '客戶', type: 'string' } };
  const { rich, extra } = Detail.splitFields({
    'System.Title': 't',
    'Microsoft.VSTS.TCM.ReproSteps': '<p>步驟</p>',
    'System.Description': '<p>說明</p>',
    'Microsoft.VSTS.Common.AcceptanceCriteria': '<p>&nbsp;</p>',
    'Microsoft.VSTS.TCM.SystemInfo': '<div><img src="x"></div>',
    'Custom.Notes': '<b>n</b>',
    'Custom.Customer': '甲',
    'Microsoft.VSTS.Common.Severity': '1 - Critical',
    'System.History': '<p>不應出現</p>',
    'Microsoft.VSTS.Common.StackRank': 1
  }, meta);
  assert.deepEqual(rich.map((r) => r.name), ['說明', '重現步驟', '系統資訊', '備註']);
  assert.deepEqual(extra.map((e) => e.name), ['嚴重性', '客戶']);
});

test('附件網址驗證：只接受同源 Collection 下的附件 API；拒絕其他主機、路徑穿越、帳密與非 GUID', () => {
  const base = 'https://tfs.example.com/tfs/DefaultCollection';
  const ok = Detail.parseAttachmentUrl(base, `${base}/_apis/wit/attachments/${G(1)}?fileName=a.png`);
  assert.deepEqual(ok, { id: G(1), fileName: 'a.png' });
  assert.ok(Detail.parseAttachmentUrl(base, `${base}/Proj%20A/_apis/wit/attachments/${G(1)}`));
  for (const bad of [
    `https://evil.example.com/tfs/DefaultCollection/_apis/wit/attachments/${G(1)}`,
    `http://tfs.example.com/tfs/DefaultCollection/_apis/wit/attachments/${G(1)}`,
    `https://tfs.example.com:8443/tfs/DefaultCollection/_apis/wit/attachments/${G(1)}`,
    `https://user:pw@tfs.example.com/tfs/DefaultCollection/_apis/wit/attachments/${G(1)}`,
    `${base}/../OtherCollection/_apis/wit/attachments/${G(1)}`,
    `${base}/%2e%2e/_apis/wit/attachments/${G(1)}`,
    `${base}/_apis/wit/attachments/not-a-guid`,
    `${base}/_apis/projects`,
    'javascript:alert(1)',
    `data:image/png;base64,${PNG.toString('base64')}`
  ]) assert.equal(Detail.parseAttachmentUrl(base, bad), null, bad);
  // 請求網址一律由 GUID 重新組出
  assert.match(Detail.attachmentRequestPath(G(1), 'a b.png', '5.0'), /^_apis\/wit\/attachments\/0f1e2d3c-[^?]+\?fileName=a\+b\.png&download=true&api-version=5\.0$/);
  assert.throws(() => Detail.attachmentRequestPath('../x'));
});

test('安全檔名與同名處理：去除路徑、控制字元、保留名稱；同名加編號不覆蓋', () => {
  assert.equal(Detail.safeFileName('..\\..\\Windows\\evil.exe'), 'evil.exe');
  assert.equal(Detail.safeFileName('../../etc/passwd'), 'passwd');
  assert.equal(Detail.safeFileName('CON.txt'), '_CON.txt');
  assert.equal(Detail.safeFileName('a<b>:c|d?.png'), 'a_b__c_d_.png');
  assert.equal(Detail.safeFileName('report\u202Egnp.exe'), 'report_gnp.exe');
  assert.equal(Detail.safeFileName('   '), 'attachment');
  assert.ok(Detail.safeFileName('x'.repeat(400) + '.txt').length <= 154);
  assert.deepEqual(Detail.dedupeNames(['log.txt', 'LOG.txt', 'log.txt', 'a']), ['log.txt', 'LOG (2).txt', 'log (3).txt', 'a']);
});

test('ZIP：標準格式、CRC 正確、UTF-8 檔名，可由系統工具列出', () => {
  const zip = Detail.buildZip([{ name: '中文.txt', data: Buffer.from('你好') }, { name: '中文.txt', data: Buffer.from('second') }]);
  assert.deepEqual(zip.names, ['中文.txt', '中文 (2).txt']);
  const b = zip.buffer;
  assert.equal(b.readUInt32LE(0), 0x04034b50);
  assert.equal(b.readUInt32LE(14), Detail.crc32(Buffer.from('你好')));
  const dir = tmpDir();
  const file = path.join(dir, 'a.zip');
  fs.writeFileSync(file, b);
  // 以 Windows 內建的 tar（bsdtar）驗證格式：列出 2 個檔案
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  if (process.platform === 'win32' && fs.existsSync(tar)) {
    const listing = execFileSync(tar, ['-tf', file]).toString('latin1').trim().split(/\r?\n/);
    assert.equal(listing.length, 2);
  }
});

test('圖片暫存：分段、綁定身分、過期與容量上限', () => {
  let now = 1000;
  const s = createBlobStore({ maxBytes: 3 * CHUNK_BYTES, ttlMs: 1000, now: () => now });
  const m = s.put('id-a', 'k1', Buffer.alloc(CHUNK_BYTES + 10, 1), { mime: 'image/png' });
  assert.equal(m.chunks, 2);
  assert.equal(Buffer.from(s.chunk('id-a', m.token, 1).data, 'base64').length, 10);
  assert.equal(s.chunk('id-b', m.token, 0), null, '其他身分讀不到');
  assert.equal(s.chunk('id-a', m.token, 2), null);
  s.put('id-a', 'k2', Buffer.alloc(CHUNK_BYTES * 2), {});
  assert.equal(s.find('id-a', 'k1'), null, '超過容量時刪除最舊的');
  now += 2000;
  assert.equal(s.find('id-a', 'k2'), null, '過期');
});

// ---------------------------------------------------------------- 詳情
test('工項詳情：Bug（說明＋重現步驟＋系統資訊）、Task、Feature、Requirement、自訂類型；關聯、附件、超連結', async () => {
  const d = detailItems();
  const w = await boot({ items: d.items, mock: { attachments: d.attachments } });
  const { item: bug } = await w.call('tfs.getWorkItemDetail', { id: d.bug.id });
  assert.deepEqual(bug.rich.map((r) => r.name), ['說明', '重現步驟', '系統資訊', '業務影響說明'], 'Bug 的說明與重現步驟分開顯示');
  assert.match(bug.rich[1].html, /<img src="http:\/\/127\.0\.0\.1:\d+\/tfs\/DefaultCollection\/_apis\/wit\/attachments\//);
  assert.deepEqual(bug.extra.map((e) => e.name).sort(), ['嚴重性', '剩餘工作', '客戶名稱'].sort());
  const groups = Object.fromEntries(bug.relations.map((g) => [g.key, g.ids]));
  assert.deepEqual(groups.parent, [d.feature.id]);
  assert.deepEqual(groups.child, [d.child.id]);
  assert.deepEqual(groups.related, [d.related.id, d.secret.id]);
  assert.deepEqual(groups.predecessor, [d.task.id]);
  assert.deepEqual(groups.successor, [d.req.id]);
  assert.deepEqual(groups.duplicate, [999999]);
  assert.ok(bug.relations.some((g) => g.label === 'Blocks'), '其他關聯類型以伺服器提供的名稱顯示');
  assert.equal(bug.attachments.length, 4);
  assert.equal(bug.attachments.find((a) => a.id === G(4)).name, 'evil.exe', '附件名稱去除路徑');
  assert.ok(bug.attachments.every((a) => a.valid && a.webUrl.startsWith(w.settings.tfsUrl)));
  assert.deepEqual(bug.links.map((l) => l.url), ['https://example.com/spec'], '只保留 http/https 超連結');
  assert.deepEqual(bug.artifacts, [{ label: '認可（Commit）', count: 1 }]);

  const { item: task } = await w.call('tfs.getWorkItemDetail', { id: d.task.id });
  assert.deepEqual(task.rich.map((r) => r.name), ['說明']);
  const { item: feature } = await w.call('tfs.getWorkItemDetail', { id: d.feature.id });
  assert.deepEqual(feature.rich.map((r) => r.name), ['說明', '驗收條件']);
  const { item: req } = await w.call('tfs.getWorkItemDetail', { id: d.req.id });
  assert.deepEqual(req.rich.map((r) => r.name), ['驗收條件']);
  const { item: custom } = await w.call('tfs.getWorkItemDetail', { id: d.custom.id });
  assert.equal(custom.type, '維運工單');
  assert.deepEqual(custom.rich.map((r) => r.name), ['業務影響說明']);
  assert.deepEqual(custom.extra.map((e) => e.value), ['甲公司']);
});

test('關聯工項：批次取得目前這一層、無權限與已刪除的工項標示為無法存取；舊版不支援 errorPolicy 時逐筆讀取', async () => {
  const d = detailItems();
  for (const errorPolicyApi of [true, false]) {
    const w = await boot({ items: d.items, mock: { attachments: d.attachments, errorPolicyApi } });
    const ids = [d.feature.id, d.child.id, d.related.id, d.secret.id, 999999];
    const before = w.tfs.log.length;
    const res = await w.call('tfs.getRelatedItems', { ids });
    assert.deepEqual(res.items.map((i) => i.id), [d.feature.id, d.child.id, d.related.id]);
    assert.deepEqual(res.missing, [d.secret.id, 999999]);
    assert.ok(res.items.every((i) => i.title && i.type && i.state !== undefined));
    const calls = w.tfs.log.slice(before).filter((r) => /_apis\/wit\/workitems/.test(r.path));
    if (errorPolicyApi) assert.equal(calls.length, 1, '一次批次請求');
    else assert.ok(calls.length > 1, '改為逐筆讀取');
  }
});

test('討論與留言：新版留言 API（分頁、編輯時間）；不使用 5.0-preview.2（實際伺服器回傳舊格式且為空）', async () => {
  const d = detailItems();
  const calls = [];
  const w = await boot({ items: d.items, mock: { onRequest: (req, url) => { if (/\/comments$/.test(url.pathname)) calls.push(url.searchParams.get('api-version')); } } });
  const p1 = await w.call('tfs.getComments', { id: d.bug.id, project: 'ProjA', top: 2 });
  assert.equal(p1.source, 'comments');
  assert.equal(p1.apiVersion, '7.1-preview.4');
  assert.equal(p1.totalCount, 3);
  assert.equal(p1.comments.length, 2);
  assert.equal(p1.comments[0].html, '<p>第三則</p>', '預設新到舊');
  assert.equal(p1.comments[0].author, PEOPLE[3].displayName);
  assert.ok(p1.comments[0].createdDate);
  assert.ok(p1.next?.continuationToken);
  const p2 = await w.call('tfs.getComments', { id: d.bug.id, project: 'ProjA', top: 2, source: 'comments', apiVersion: p1.apiVersion, continuationToken: p1.next.continuationToken });
  assert.equal(p2.comments.length, 1);
  assert.equal(p2.next, null);
  const edited = [...p1.comments, ...p2.comments].find((c) => c.html.includes('已編輯'));
  assert.ok(edited.modifiedDate, '有編輯時間');
  assert.equal([...p1.comments, ...p2.comments].find((c) => c.html.includes('第一則')).modifiedDate, '', '沒有編輯過就不顯示編輯時間');
  assert.ok(!calls.includes('5.0-preview.2'), `不應呼叫 5.0-preview.2：${calls}`);
  // 第二筆工項：沿用已確認可用的版本，不重新探測
  calls.length = 0;
  await w.call('tfs.getComments', { id: d.task.id, project: 'ProjA' });
  assert.deepEqual(calls, ['7.1-preview.4']);
});

test('討論與留言：v1.7.0 根因重現 — 5.0-preview.2 回傳 totalCount 但 comments 為空，新版格式判斷可辨識', async () => {
  const d = detailItems();
  const w = await boot({ items: d.items });
  const base = w.settings.tfsUrl;
  const raw = await (await fetch(`${base}/ProjA/_apis/wit/workItems/${d.bug.id}/comments?$top=50&order=desc&api-version=5.0-preview.2`)).json();
  assert.equal(raw.totalCount, 3);
  assert.equal(raw.comments.length, 0, '舊版本號：有數量但沒有留言（v1.7.0 顯示空白的原因）');
  assert.equal(Detail.isModernCommentList(raw), false, '舊版格式不可當作新版留言清單');
  const legacy = await (await fetch(`${base}/ProjA/_apis/wit/workItems/${d.bug.id}/comments?fromRevision=1&$top=50&api-version=5.0-preview.2`)).json();
  assert.equal(Detail.isLegacyCommentList(legacy), true);
  assert.equal(Detail.isModernCommentList(legacy), false);
  const norm = Detail.normalizeLegacyComments(legacy);
  assert.equal(norm.length, 3);
  assert.equal(norm[0].author, '王小明');
  assert.equal(norm[0].createdDate, '2026-12-01T01:00:00Z');
  assert.match(norm[0].html, /第一則/);
});

test('討論與留言：只有舊版留言 API 的伺服器（新版本號回 400）改用舊版格式，留言者與時間正確', async () => {
  const d = detailItems();
  const w = await boot({ items: d.items, mock: { commentsApi: 'legacy' } });
  const r = await w.call('tfs.getComments', { id: d.bug.id, project: 'ProjA' });
  assert.equal(r.source, 'legacy');
  assert.equal(r.apiVersion, '5.0-preview.2');
  assert.equal(r.comments.length, 3);
  assert.deepEqual(r.comments.map((c) => c.author), ['王小明', ME.displayName, PEOPLE[3].displayName]);
  assert.ok(r.comments.every((c) => c.createdDate && c.html));
  assert.equal(r.editTime, false);
  assert.match(r.note, /舊版留言 API/);
});

test('討論與留言：沒有留言 API 時改用更新紀錄並說明限制；權限、伺服器錯誤與網路錯誤不會變成「沒有討論」', async () => {
  const d = detailItems();
  const old = await boot({ items: d.items, mock: { commentsApi: false } });
  const r = await old.call('tfs.getComments', { id: d.bug.id, project: 'ProjA' });
  assert.equal(r.source, 'updates');
  assert.equal(r.comments.length, 3);
  assert.equal(r.editTime, false);
  assert.match(r.note, /沒有可用的留言 API/);
  await assert.rejects(old.call('tfs.getComments', { id: d.secret.id, project: 'ProjA' }), /403/);

  const control = { commentsFail: 500 };
  const w = await boot({ items: d.items, mock: { control } });
  await assert.rejects(w.call('tfs.getComments', { id: d.bug.id, project: 'ProjA' }), /HTTP 500/, '5xx 要回報錯誤，不可改用其他來源後顯示為空');
  control.commentsFail = 0;
  control.commentsOffline = true;
  await assert.rejects(w.call('tfs.getComments', { id: d.bug.id, project: 'ProjA' }));
  control.commentsOffline = false;
  const ok = await w.call('tfs.getComments', { id: d.bug.id, project: 'ProjA' });
  assert.equal(ok.comments.length, 3, '恢復後重試可正常取得');
  await assert.rejects(w.call('tfs.getComments', { id: d.secret.id, project: 'ProjA' }), /403/);
});

test('討論與留言：格式處理（HTML、Markdown 的 renderedText、只有 Markdown 原文、刪除的留言）', () => {
  const res = {
    totalCount: 4,
    comments: [
      { id: 1, format: 'html', text: '<p>HTML <a href="https://x.test">連結</a></p>', renderedText: '<p>處理過</p>', createdBy: { displayName: 'A' }, createdDate: '2026-01-01T00:00:00Z', modifiedDate: '2026-01-01T00:00:00Z', version: 1 },
      { id: 2, format: 'markdown', text: '**粗體**', renderedText: '<p><strong>粗體</strong></p>', createdBy: { displayName: 'B' }, createdDate: '2026-01-02T00:00:00Z', modifiedDate: '2026-01-03T00:00:00Z', modifiedBy: { displayName: 'B' }, version: 2 },
      { id: 3, format: 'markdown', text: '# 標題 <script>x</script>', createdBy: { displayName: 'C' }, createdDate: '2026-01-04T00:00:00Z' },
      { id: 4, text: '<p>已刪除</p>', isDeleted: true, createdBy: { displayName: 'D' }, createdDate: '2026-01-05T00:00:00Z' },
      { id: 5, format: 'html', text: '', renderedText: '<p>只有 rendered</p>', createdBy: { displayName: 'E' }, createdDate: '2026-01-06T00:00:00Z' }
    ]
  };
  assert.equal(Detail.isModernCommentList(res), true);
  const out = Detail.normalizeComments(res);
  assert.equal(out.length, 4, '已刪除的留言不顯示');
  assert.match(out[0].html, /HTML/);
  assert.equal(out[1].html, '<p><strong>粗體</strong></p>', 'Markdown 使用伺服器轉好的 HTML');
  assert.equal(out[1].modifiedDate, '2026-01-03T00:00:00Z');
  assert.equal(out[1].modifiedBy, 'B');
  assert.equal(out[1].version, 2);
  assert.equal(out[2].html, '', 'Markdown 沒有 renderedText 時不當 HTML 解析');
  assert.equal(out[2].plain, '# 標題 <script>x</script>');
  assert.equal(out[3].html, '<p>只有 rendered</p>');
  assert.equal(Detail.isModernCommentList({ comments: [{ revision: 2, text: 'x' }] }), false);
  assert.equal(Detail.isModernCommentList({ totalCount: 1, fromRevisionCount: 0, count: 0, comments: [] }), false);
  assert.equal(Detail.isModernCommentList(null), false);
});

// ---------------------------------------------------------------- 圖片與附件
test('圖片：同源附件以目前認證下載（分段傳輸），非圖片內容拒絕；其他主機的網址不會帶認證送出', async () => {
  const d = detailItems();
  const w = await boot({ items: d.items, mock: { attachments: d.attachments } });
  const base = w.settings.tfsUrl;
  const img = await w.call('tfs.blobStart', { url: attachmentUrl(base, G(1), 'screen.png'), purpose: 'image', wait: true });
  assert.equal(img.state, 'done');
  assert.equal(img.result.mime, 'image/png', '依檔頭判斷格式');
  assert.equal(Buffer.from(img.result.data, 'base64').compare(PNG), 0, '小圖片直接附在結果中');
  const big = await w.call('tfs.blobStart', { url: attachmentUrl(base, G(5), 'big.gif'), purpose: 'image', wait: true });
  assert.equal(big.result.chunks, 3);
  const parts = [];
  for (let i = 0; i < big.result.chunks; i++) parts.push(Buffer.from((await w.call('tfs.blobChunk', { token: big.result.token, index: i })).data, 'base64'));
  assert.equal(Buffer.concat(parts).compare(d.attachments.get(G(5)).data), 0);
  // 再次開啟：使用暫存，不再向 TFS 下載
  const n = w.tfs.log.length;
  await w.call('tfs.blobStart', { url: attachmentUrl(base, G(1)), purpose: 'image', wait: true });
  assert.equal(w.tfs.log.length, n);
  await assert.rejects(w.call('tfs.blobStart', { url: attachmentUrl(base, G(2), 'log.txt'), purpose: 'image', wait: true }), /不是可顯示的圖片/);

  // 其他主機：不送出任何請求
  let hits = 0;
  const evil = http.createServer((req, res) => { hits++; res.end('x'); });
  await new Promise((r) => evil.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise((r) => evil.close(r)));
  const evilBase = `http://127.0.0.1:${evil.address().port}/tfs/DefaultCollection`;
  await assert.rejects(w.call('tfs.blobStart', { url: attachmentUrl(evilBase, G(1)), purpose: 'image', wait: true }), /不是來自目前設定的 TFS Collection/);
  await assert.rejects(w.call('tfs.blobStart', { url: `${base}/../x/_apis/wit/attachments/${G(1)}`, purpose: 'image', wait: true }), /不是來自/);
  assert.equal(hits, 0, '不會連到其他主機');
  // 沒有權限的附件
  await assert.rejects(w.call('tfs.blobStart', { url: attachmentUrl(base, G(6)), purpose: 'image', wait: true }), /403/);
});

test('附件下載：進度查詢、失敗後重試成功；換身分後讀不到前一身分的暫存', async () => {
  const d = detailItems();
  const control = { attachFail: 1 };
  const w = await boot({ items: d.items, mock: { attachments: d.attachments, control } });
  const url = attachmentUrl(w.settings.tfsUrl, G(5), 'big.gif');
  const waitJob = async (job) => { for (let i = 0; i < 200; i++) { const s = await w.call('tfs.blobStatus', { job }); if (s.state !== 'loading') return s; await sleep(10); } throw new Error('timeout'); };
  const first = await w.call('tfs.blobStart', { url, name: 'big.gif' });
  const failed = await waitJob(first.job);
  assert.equal(failed.state, 'error', '第一次模擬失敗');
  const retry = await w.call('tfs.blobStart', { url, name: 'big.gif' });
  const done = await waitJob(retry.job);
  assert.equal(done.state, 'done');
  assert.equal(done.received, d.attachments.get(G(5)).data.length);
  // 換成另一個帳號（不同身分）：暫存無法讀取
  w.secret.pat = 'another-pat';
  control.userId = 'guid-other';
  await w.call('tfs.saveConfig', { pat: 'another-pat' });
  await assert.rejects(w.call('tfs.blobChunk', { token: done.result.token, index: 0 }), /已過期或屬於其他身分/);
});

test('批次下載：同名檔案自動編號、部分失敗會列出、ZIP 內容正確', async () => {
  const d = detailItems();
  const w = await boot({ items: d.items, mock: { attachments: d.attachments } });
  const base = w.settings.tfsUrl;
  const job = await w.call('tfs.zipStart', {
    files: [
      { url: attachmentUrl(base, G(2)), name: 'log.txt', size: 11 },
      { url: attachmentUrl(base, G(3)), name: 'log.txt', size: 6 },
      { url: attachmentUrl(base, G(6)), name: 'secret.png', size: PNG.length },
      { url: attachmentUrl(base, G(4)), name: '..\\..\\evil.exe', size: 4 }
    ]
  });
  let st;
  for (let i = 0; i < 200; i++) { st = await w.call('tfs.blobStatus', { job: job.job }); if (st.state !== 'loading') break; await sleep(10); }
  assert.equal(st.state, 'done');
  assert.deepEqual(st.files.map((f) => f.state), ['done', 'done', 'error', 'done']);
  assert.match(st.files[2].error, /403/);
  assert.deepEqual(st.result.names, ['log.txt', 'log (2).txt', 'evil.exe']);
  const zip = Buffer.from((await w.call('tfs.blobChunk', { token: st.result.token, index: 0 })).data, 'base64');
  assert.ok(zip.includes(Buffer.from('hello world')) && zip.includes(Buffer.from('second')));
  await assert.rejects(w.call('tfs.zipStart', { files: [{ url: 'https://evil.example.com/x', name: 'a' }] }), /不是來自/);
});

// ---------------------------------------------------------------- 快取資安補強
test('快取身分驗證：同一組認證但伺服器回報不同身分時，不顯示前一身分的快取（v1.6.0 問題）', async () => {
  const control = {};
  const w = await boot({ items: makeItems({ perProject: { ProjA: 20 } }), mock: { control } });
  const Q = { assignees: { me: false, none: false, people: [] }, stateMode: 'all' };
  await w.call('tfs.listWorkItems', Q);
  await w.call('tfs.getWorkItemDetail', { id: (await w.call('tfs.listWorkItems', Q)).items[0].id });
  await sleep(80);
  assert.equal((await w.call('cache.peekList', Q)).hit, true);
  // 模擬：PAT 不變，但伺服器上這組認證現在代表另一個人（例如 Windows 整合驗證的網域帳號不同）
  control.userId = 'guid-someone-else';
  await w.restart();
  const peek = await w.call('cache.peekList', Q);
  assert.equal(peek.hit, false, '重新確認身分不一致：不讀取前一身分的快取');
  assert.ok(w.posts.some(([e, p]) => e === 'tfs.cacheReset' && p.reason === 'identity-changed'));
  // 離線（無法確認身分）：不顯示任何快取
  control.userId = undefined;
  await w.restart();
  control.offline = true;
  assert.equal((await w.call('cache.peekList', Q)).hit, false, '無法確認身分時不顯示快取');
  const det = await w.call('tfs.getWorkItemDetail', { id: 1001, cacheOnly: true });
  assert.equal(det.item, null);
  control.offline = false;
  assert.equal((await w.call('cache.peekList', Q)).hit, true, '確認身分一致後才使用快取');
});

test('工項刪除或權限撤銷（404／403）：移除詳情、清單與暫存中的這筆工項，並通知面板', async () => {
  const items = makeItems({ perProject: { ProjA: 10 } });
  const w = await boot({ items });
  const Q = { assignees: { me: false, none: false, people: [] }, stateMode: 'all' };
  const list = await w.call('tfs.listWorkItems', Q);
  const [a, b] = list.items;
  await w.call('tfs.getWorkItemDetail', { id: a.id });
  await w.call('tfs.getWorkItemDetail', { id: b.id });
  await sleep(80);
  assert.ok((await w.call('tfs.getWorkItemDetail', { id: a.id, cacheOnly: true })).item);
  // a 失去權限、b 被刪除
  items.find((i) => i.id === a.id).forbidden = true;
  items.splice(items.findIndex((i) => i.id === b.id), 1);
  await assert.rejects(w.call('tfs.getWorkItemDetail', { id: a.id }), /沒有權限.*403/);
  await assert.rejects(w.call('tfs.getWorkItemDetail', { id: b.id }), /找不到.*404/);
  assert.equal((await w.call('tfs.getWorkItemDetail', { id: a.id, cacheOnly: true })).item, null);
  assert.equal((await w.call('tfs.getWorkItemDetail', { id: b.id, cacheOnly: true })).item, null);
  const peek = await w.call('cache.peekList', Q);
  assert.ok(!peek.items.some((i) => i.id === a.id || i.id === b.id), '清單快取也移除');
  assert.equal(peek.total, list.total - 2);
  assert.deepEqual(w.posts.filter(([e]) => e === 'tfs.itemRevoked').map(([, p]) => [p.id, p.reason]), [[a.id, 'forbidden'], [b.id, 'not-found']]);
});

test('401：停止使用快取並釋放圖片暫存；403 的清單查詢刪除該查詢的快取', async () => {
  const d = detailItems();
  const control = {};
  const w = await boot({ items: d.items, mock: { attachments: d.attachments, control } });
  const Q = { assignees: { me: false, none: false, people: [] }, stateMode: 'all' };
  await w.call('tfs.listWorkItems', Q);
  const img = await w.call('tfs.blobStart', { url: attachmentUrl(w.settings.tfsUrl, G(1)), purpose: 'image', wait: true });
  control.authFail = true;
  await assert.rejects(w.call('tfs.getWorkItemDetail', { id: d.bug.id }), /401/);
  assert.equal((await w.call('cache.peekList', Q)).hit, false);
  assert.equal((await w.call('tfs.getWorkItemDetail', { id: d.bug.id, cacheOnly: true })).item, null);
  control.authFail = false;
  await assert.rejects(w.call('tfs.blobChunk', { token: img.result.token, index: 0 }), /已過期/);
});

test('本機快取：內容加密（磁碟上沒有明文標題）、資料夾只有目前使用者與 SYSTEM 可存取', async () => {
  const items = makeItems({ perProject: { ProjA: 5 } });
  items[0].title = '機密標題-ABC123';
  items[0].description = '<p>機密說明-XYZ789</p>';
  const w = await boot({ items });
  await w.call('tfs.listWorkItems', { assignees: { me: false, none: false, people: [] }, stateMode: 'all' });
  await w.call('tfs.getWorkItemDetail', { id: items[0].id });
  await sleep(120);
  const files = [];
  const walk = (dir) => { for (const f of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, f.name); if (f.isDirectory()) walk(p); else files.push(p); } };
  walk(w.cacheDir);
  assert.ok(files.some((f) => /detail\./.test(f)), '有詳情快取檔');
  for (const f of files) {
    const raw = fs.readFileSync(f);
    assert.ok(!raw.includes(Buffer.from('機密標題-ABC123')) && !raw.includes(Buffer.from('XYZ789')) && !raw.includes(Buffer.from('pat-token')), `${path.basename(f)} 含有明文`);
  }
  const stats = await w.call('cache.stats', { checkAcl: true });
  if (process.platform === 'win32') {
    assert.equal(stats.encryption, 'dpapi', 'Windows 以 DPAPI 保護資料金鑰');
    assert.equal(stats.acl.restricted, true, `其他帳號：${stats.acl.others}`);
    const out = execFileSync('icacls', [w.cacheDir], { encoding: 'utf8' });
    assert.ok(!/BUILTIN\\Users|Authenticated Users|Everyone/i.test(out), out);
  }
  // 換一個金鑰（例如複製到其他帳號）就無法解開：快取重建，不會讀到內容。
  // 依目前的金鑰方式破壞「真正保存金鑰的地方」：DPAPI 是 meta.json 的 blob；金鑰檔模式（非 Windows 的預設）是 cache.key。
  // v1.7.1 的測試只改 blob，在金鑰檔模式下金鑰其實沒變，所以在非 Windows 平台會失敗（平台差異，不是快取沒清除）。
  const meta = JSON.parse(fs.readFileSync(path.join(w.cacheDir, 'meta.json'), 'utf8'));
  assert.ok(meta.key && meta.check && !JSON.stringify(meta).includes('機密'));
  if (meta.key.method === 'dpapi') {
    fs.writeFileSync(path.join(w.cacheDir, 'meta.json'), JSON.stringify({ ...meta, key: { method: 'dpapi', blob: Buffer.alloc(64, 1).toString('base64') } }));
  } else {
    fs.writeFileSync(path.join(w.cacheDir, 'cache.key'), crypto.randomBytes(32).toString('base64'));
  }
  const s2 = createCacheStore({ dir: w.cacheDir });
  assert.equal((await s2.stats()).entries, 0, `金鑰無法解開時清空快取（${meta.key.method}）`);
});

test('快取金鑰（金鑰檔模式，與平台無關）：金鑰被替換時開啟就清空；只改 meta 的 blob 不影響；舊版 meta 補上檢查值並保留快取', async () => {
  const NS = '0123456789abcdef0123456789abcdef';
  const open = (dir) => createCacheStore({ dir, encryption: 'file', protectDir: false });
  const seed = async () => {
    const dir = tmpDir();
    const s = open(dir);
    await s.set(NS, 'detail', 'k1', { title: '機密' });
    await s.set(NS, 'detail', 'k2', { title: '機密2' });
    return dir;
  };
  // 1. 金鑰檔被換成另一把（長度正確）：v1.7.1 不會發現，要逐筆讀取失敗才刪除；現在開啟時就清空
  let dir = await seed();
  fs.writeFileSync(path.join(dir, 'cache.key'), crypto.randomBytes(32).toString('base64'));
  let s = open(dir);
  assert.equal((await s.stats()).entries, 0, '金鑰不符：開啟時清空');
  assert.equal(await s.get(NS, 'detail', 'k1'), null);
  await s.set(NS, 'detail', 'k3', { ok: 1 });
  assert.deepEqual((await open(dir).get(NS, 'detail', 'k3')).data, { ok: 1 }, '換新金鑰後可正常使用');
  // 2. 金鑰檔遺失：清空並建立新金鑰
  dir = await seed();
  fs.rmSync(path.join(dir, 'cache.key'));
  assert.equal((await open(dir).stats()).entries, 0);
  // 3. 金鑰檔模式下 meta 的 blob 不是金鑰（只有 DPAPI 用）：改了也不影響，快取保留
  dir = await seed();
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ ...m, key: { method: 'file', blob: Buffer.alloc(64, 1).toString('base64') } }));
  s = open(dir);
  assert.equal((await s.stats()).entries, 2);
  assert.deepEqual((await s.get(NS, 'detail', 'k1')).data, { title: '機密' });
  // 4. v1.7.x 的 meta 沒有檢查值：補上，既有快取繼續使用；之後金鑰被換仍可偵測
  dir = await seed();
  const old = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  delete old.check;
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(old));
  s = open(dir);
  assert.equal((await s.stats()).entries, 2, '舊版快取保留');
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')).check, '補上檢查值');
  fs.writeFileSync(path.join(dir, 'cache.key'), crypto.randomBytes(32).toString('base64'));
  assert.equal((await open(dir).stats()).entries, 0);
});

test('icacls 輸出解析', () => {
  const dir = 'C:\\Users\\u\\AppData\\Local\\orca-tfs-work-items\\cache';
  const out = `${dir} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\n                                CORP\\u:(OI)(CI)(F)\n\nSuccessfully processed 1 files; Failed processing 0 files`;
  assert.deepEqual(parseIcacls(out, dir).map((e) => e.principal), ['NT AUTHORITY\\SYSTEM', 'CORP\\u']);
});

// ---------------------------------------------------------------- Windows 整合驗證：二進位
const native = process.platform === 'win32' ? {} : { skip: '只在 Windows 執行' };
test('Windows 原生驗證程式：可下載二進位附件，並拒絕 HTML 登入頁', native, async (t) => {
  const srv = http.createServer((req, res) => {
    if (req.url.startsWith('/html')) { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html>login</html>'); return; }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(Buffer.concat([PNG, Buffer.alloc(200000, 9)]));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => srv.close(r)));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const r = await tfsRequestWindows({ tfsUrl: url }, '_apis/wit/attachments/x', { responseType: 'binary', maxBytes: 1024 * 1024 });
  assert.equal(r.buffer.length, PNG.length + 200000);
  assert.equal(Detail.sniffImage(r.buffer), 'image/png');
  await assert.rejects(tfsRequestWindows({ tfsUrl: url }, 'html', { responseType: 'binary' }), /登入頁/);
  await assert.rejects(tfsRequestWindows({ tfsUrl: url }, 'big', { responseType: 'binary', maxBytes: 1000 }), /大小上限/);
});

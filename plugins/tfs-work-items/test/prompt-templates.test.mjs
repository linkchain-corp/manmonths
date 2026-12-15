// v1.8.0-alpha.2：AI 任務類型、Prompt 範本、變數替換與兩種傳送模式（純邏輯）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as P from '../worker/prompt-templates.mjs';

const ITEM = {
  id: 4321, type: 'Bug', title: '登入後  首頁空白', state: 'Active', assignedTo: '王小明 <DOMAIN\\ming>', priority: 2,
  projectName: 'PJ2015', projectLabel: '會員系統', webUrl: 'https://tfs.corp/tfs/DefaultCollection/PJ2015/_workitems/edit/4321'
};
const BRIEF = { cleanDesc: '步驟一\n步驟二\n\n\n\n結果：空白', projPart: '會員系統 (PJ2015)', ancestorText: 'Feature #100 會員 > User Story #200 登入' };

test('任務類型：六種，預設一般聊天，每種都有簡短的預設 Prompt', () => {
  assert.deepEqual(P.TASKS.map((t) => t.label), ['一般聊天', '功能開發', 'Bug 修正', '需求分析', '程式碼審查', '測試規劃']);
  assert.equal(P.DEFAULT_TASK, 'chat');
  assert.equal(P.DEFAULT_SEND_MODE, 'full', '不假設已安裝 TFS MCP：預設完整內容');
  for (const id of P.TASK_IDS) {
    const t = P.DEFAULT_TEMPLATES[id];
    assert.ok(t && Array.from(t).length <= 200, `${id} 預設 Prompt 要簡短`);
    assert.match(t, /\{id\}/, `${id} 預設 Prompt 帶工項編號`);
  }
  assert.equal(P.DEFAULT_TEMPLATES.feature, '讀取工項 {id} 並處理開發，如果需要開工作樹請開，主分支需要先提取後再開分支，有任何問題請先詢問我。');
});

test('變數替換：七個變數、別名未設定時用原始名稱、只替換一次、不認得的變數原樣保留', () => {
  const vars = P.variablesOf(ITEM, { description: BRIEF.cleanDesc });
  const out = P.renderTemplate('{id}|{title}|{project}|{projectAlias}|{url}|{type}|{description}|{unknown}|{ id }', vars);
  assert.equal(out, `4321|登入後 首頁空白|PJ2015|會員系統|${ITEM.webUrl}|Bug|步驟一\n步驟二\n\n結果：空白|{unknown}|{ id }`);
  assert.equal(P.variablesOf({ ...ITEM, projectLabel: '' }).projectAlias, 'PJ2015');
  assert.equal(P.variablesOf({ ...ITEM, projectAlias: '自訂名稱' }).projectAlias, '自訂名稱', '本外掛的自訂名稱優先');
  // 標題本身含有「{project}」：替換結果不再被掃描
  const tricky = P.renderTemplate('{title} / {project}', P.variablesOf({ ...ITEM, title: '修正 {project} 顯示' }));
  assert.equal(tricky, '修正 {project} 顯示 / PJ2015');
  assert.equal(P.variablesOf({ ...ITEM, webUrl: 'javascript:alert(1)' }).url, '', '只接受 http(s) 網址');
  assert.ok(P.variablesOf(ITEM, { description: 'x'.repeat(5000) }).description.length < 3100, '描述最多約 3000 字');
  assert.deepEqual(P.unknownVariables('{id} {foo} {bar} {foo} {title}'), ['foo', 'bar']);
});

test('完整內容模式：Prompt＋工項詳細資訊；聊天多行，終端機單行', () => {
  const m = P.composeMessage({ item: ITEM, brief: BRIEF, template: P.DEFAULT_TEMPLATES.bugfix, sendMode: 'full' });
  assert.ok(m.prompt.startsWith('讀取工項 4321 並修正這個 Bug'));
  assert.ok(m.chat.startsWith(m.prompt));
  for (const s of ['Azure DevOps Bug #4321：登入後 首頁空白', '- 專案：會員系統 (PJ2015)', '- 上層：Feature #100', '- 狀態：Active', '- 指派：', '- 優先順序：2', `- 連結：${ITEM.webUrl}`, '說明：\n步驟一']) {
    assert.ok(m.chat.includes(s), `聊天內容包含「${s}」`);
  }
  assert.ok(!m.terminal.includes('\n'), '終端機內容不含換行');
  assert.match(m.terminal, /^讀取工項 4321 並修正這個 Bug.*；Azure DevOps Bug #4321：登入後 首頁空白；專案：會員系統 \(PJ2015\)/);
  assert.match(m.terminal, /說明：步驟一 步驟二 結果：空白$/);
});

test('MCP 精簡模式：只有 Prompt、編號標題與連結，並請 Agent 讀不到時先回報（不假設已安裝 MCP）', () => {
  const m = P.composeMessage({ item: ITEM, brief: { cleanDesc: '', projPart: '', ancestorText: '' }, template: P.DEFAULT_TEMPLATES.feature, sendMode: 'mcp' });
  assert.equal(m.chat.split('\n')[0], '讀取工項 4321 並處理開發，如果需要開工作樹請開，主分支需要先提取後再開分支，有任何問題請先詢問我。');
  assert.ok(m.chat.includes('工項：#4321 登入後 首頁空白'));
  assert.ok(m.chat.includes(`連結：${ITEM.webUrl}`));
  assert.match(m.chat, /TFS MCP/);
  assert.match(m.chat, /若無法讀取，請先告訴我/);
  assert.ok(!m.chat.includes('狀態：') && !m.chat.includes('說明：') && !m.chat.includes('上層：'), '不附加詳細資訊');
  assert.ok(!m.terminal.includes('\n'));
  assert.ok(m.chat.length < 400, 'MCP 精簡內容很短');
  assert.equal(P.needsBrief(P.DEFAULT_TEMPLATES.feature, 'mcp'), false, 'MCP 精簡不需要向 TFS 讀描述');
  assert.equal(P.needsBrief('看 {description}', 'mcp'), true, '範本用到 {description} 時才讀');
  assert.equal(P.needsBrief('x', 'full'), true);
});

test('範本保存：只留合法任務、去掉與預設相同或空白的內容、限制長度與控制字元', () => {
  const s = P.sanitizeTemplates({ chat: P.DEFAULT_TEMPLATES.chat, feature: '  自訂\r\n開發 {id}\u0007 ', hack: 'x', review: '', testplan: 'y'.repeat(3000), bugfix: 5 });
  assert.deepEqual(Object.keys(s).sort(), ['feature', 'testplan']);
  assert.equal(s.feature, '自訂\n開發 {id}');
  assert.equal(Array.from(s.testplan).length, P.TEMPLATE_MAX);
  const eff = P.effectiveTasks(s);
  assert.equal(eff.find((t) => t.id === 'feature').isDefault, false);
  assert.equal(eff.find((t) => t.id === 'chat').isDefault, true);
  assert.equal(eff.find((t) => t.id === 'chat').template, P.DEFAULT_TEMPLATES.chat);
  assert.deepEqual(P.sanitizeTemplates(['x']), {});
});

// v1.8.0 修正：實機預覽發現 TFS 描述中的 emoji 以數字實體（&#128205;）保存，原本只解碼 5 種實體，原樣送進 Prompt
test('工項描述轉純文字：解碼數字與常見具名實體、不重複解碼，去掉 HTML 縮排與多餘空行', async () => {
  const { stripHtml } = await import('../worker/index.mjs');
  const html = '<div>【說明】</div>\n<div>&#128205; 首頁 &gt; 登入</div>\n<div>&#x1F517; 關聯工項：#147699</div>\n'
    + '<ul>\n    <li>\n      與密碼錯誤的訊息完全相同&nbsp; \n    </li>\n\n\n\n    <li>A&amp;B&nbsp;&mdash;&nbsp;&quot;x&quot; &#39;y&#39;</li>\n</ul>'
    + '<p>&amp;lt;script&amp;gt; 不可變成標籤</p><p>&bogus; &#0; &#xD800; &#27; &#x9B; 保持原樣</p><style>p{color:red}</style>';
  const text = stripHtml(html);
  assert.ok(text.includes('📍 首頁 > 登入'), text);
  assert.ok(text.includes('🔗 關聯工項：#147699'), text);
  assert.ok(text.includes('A&B — "x" \'y\''), text);
  assert.ok(text.includes('&lt;script&gt; 不可變成標籤'), '&amp;lt; 只解碼一次');
  assert.ok(text.includes('&bogus; &#0; &#xD800; &#27; &#x9B; 保持原樣'), '不認得、無效的實體與控制字元原樣保留');
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(text), '沒有控制字元');
  assert.ok(!/color:red/.test(text), 'style 內容不是文字');
  assert.ok(!/&#\d+;/.test(text.replace('&#0;', '').replace('&#27;', '')), '沒有殘留的數字實體');
  assert.ok(!/\n{3,}/.test(text), '連續空行只留一行');
  assert.ok(text.split('\n').every((l) => l === l.trim()), '每行沒有前後空白');
  assert.equal(stripHtml(''), '');
  assert.equal(stripHtml(null), '');
});

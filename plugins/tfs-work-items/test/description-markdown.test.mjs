import { test } from 'node:test';
import assert from 'node:assert/strict';
import { descriptionMarkdown, limitMarkdown } from '../worker/description-markdown.mjs';
import { composeMessage } from '../worker/prompt-templates.mjs';

const baseUrl = 'https://tfs.example.com/tfs/DefaultCollection/ProjA/_workitems/edit/1';
const convert = (html) => descriptionMarkdown(html, { baseUrl });

test('工項描述轉 Markdown：保留表格欄列、標題、粗體、清單與連結', () => {
  const { markdown } = convert('<h2>檢查結果</h2><p><strong>第三方套件</strong></p><ul><li>請確認授權</li></ul>'
    + '<table><thead><tr><th>套件</th><th>結果</th></tr></thead><tbody>'
    + '<tr><td>Spire.PDF</td><td>通過</td></tr><tr><td>Hangfire</td><td><a href="https://github.com">待審</a></td></tr></tbody></table>');
  assert.match(markdown, /## 檢查結果/);
  assert.match(markdown, /\*\*第三方套件\*\*/);
  assert.match(markdown, /- +請確認授權/);
  assert.ok(markdown.includes('| 套件 | 結果 |\n| --- | --- |\n| Spire.PDF | 通過 |\n| Hangfire | [待審](https://github.com/) |'));
});

test('無表頭、合併儲存格、空欄、換行與直線符號仍可形成有效 Markdown 表格', () => {
  const { markdown } = convert('<table><tr><td rowspan="2">A|B</td><td colspan="2">名稱<br>版本</td></tr>'
    + '<tr><td></td><td>1.0</td></tr></table>');
  assert.equal(markdown, '| 欄 1 | 欄 2 | 欄 3 |\n| --- | --- | --- |\n| A\\|B | 名稱<br>版本 |  |\n| A\\|B |  | 1.0 |');
});

test('圖片保留原位置、替代文字與絕對來源，不將 base64 或危險 URL 放入草稿', () => {
  const { markdown, images } = convert('<p>修正前：</p><img alt="登入畫面" src="/tfs/DefaultCollection/_apis/wit/attachments/123">'
    + '<table><tr><th>步驟</th><th>截圖</th></tr><tr><td>登入</td><td><img src="/image.png" alt="錯誤"></td></tr></table>'
    + '<img src="data:image/png;base64,AAAA" alt="內嵌圖片"><img src="javascript:alert(1)" alt="壞圖">');
  assert.ok(markdown.includes('![登入畫面](https://tfs.example.com/tfs/DefaultCollection/_apis/wit/attachments/123)'));
  assert.ok(markdown.includes('| 登入 | ![錯誤](https://tfs.example.com/image.png) |'));
  assert.ok(markdown.includes('[內嵌圖片：圖片內容請見原始工項]'));
  assert.ok(!/base64|AAAA|javascript/.test(markdown));
  assert.equal(images.length, 4, '表格圖片不重複列入');
});

test('HTML 不執行、不載入來源；解碼實體一次，去除腳本與樣式、拒絕帶帳密的連結', () => {
  const { markdown } = convert('<script>alert(1)</script><style>.secret{}</style><p>&amp;lt;script&amp;gt; &amp; &#128205;</p>'
    + '<a href="javascript:alert(1)">危險連結</a><a href="https://user:password@tfs.example.com">隱藏帳密</a><img alt="缺圖">');
  assert.match(markdown, /&lt;script&gt; & 📍/);
  assert.ok(!/alert|secret|password|user:/.test(markdown));
  assert.match(markdown, /缺圖：圖片內容請見原始工項/);
});

test('聊天內容使用 Markdown，CLI 維持純文字與單行；圖片未附加時明確標示', () => {
  const html = '<table><tr><th>套件</th><th>結果</th></tr><tr><td>Spire.PDF</td><td>通過</td></tr></table><img src="/image.png">';
  const { markdown, images } = convert(html);
  const brief = { markdownDesc: markdown, images, cleanDesc: '套件 結果 Spire.PDF 通過' };
  const message = composeMessage({ item: { id: 1, title: '授權審查' }, brief, template: '請檢查 {id}' });
  assert.ok(message.chat.includes('| Spire.PDF | 通過 |'));
  assert.match(message.chat, /尚未附加圖片檔/);
  assert.ok(!message.terminal.includes('\n'));
  assert.ok(!message.terminal.includes('| Spire.PDF'));
  const custom = composeMessage({ item: { id: 1 }, brief, template: '檢查 {description}', sendMode: 'mcp' });
  assert.ok(custom.chat.includes('| Spire.PDF | 通過 |'));
  assert.ok(custom.terminal.includes('檢查 套件 結果 Spire.PDF 通過'));
  const compact = composeMessage({ item: { id: 1 }, brief, template: '請檢查 {id}', sendMode: 'mcp' });
  assert.ok(!compact.chat.includes('圖片'));
});

test('長描述不再於 3000 字截斷表格；超出上限時保留完整區塊並顯示省略說明', () => {
  const table = '| 套件 | 結果 |\n| --- | --- |\n' + Array.from({ length: 180 }, (_, i) => `| package-${i} | 通過 |`).join('\n');
  assert.ok(table.length > 3000);
  const message = composeMessage({ item: { id: 1 }, brief: { markdownDesc: table }, template: '請檢查 {id}' });
  assert.ok(message.chat.includes('| package-179 | 通過 |'));
  const cut = limitMarkdown(`前言\n\n${table}\n\n尾段`, 250);
  assert.match(cut, /^前言\n\n/);
  assert.match(cut, /後續區塊已省略/);
  assert.ok(!cut.includes('|'), '整張表格放不下時不留下損壞的半張表');
  assert.ok(cut.length <= 250);
});

test('程式區塊內有空白行，省略時也不會切斷 fence', () => {
  const code = '```js\n第一段\n\n' + 'x'.repeat(300) + '\n```';
  const cut = limitMarkdown(`前言\n\n${code}`, 250);
  assert.ok(!cut.includes('```'));
});

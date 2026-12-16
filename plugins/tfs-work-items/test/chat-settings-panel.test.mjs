import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// 設定表單的最小 DOM，驗證使用者操作、未儲存內容與儲存失敗行為。
class Element {
  children = [];
  listeners = {};
  classList = { toggle() {} };
  set textContent(value) { this.text = value; this.children = []; }
  get textContent() { return this.text || ''; }
  append(...children) { this.children.push(...children); }
  appendChild(child) { this.append(child); return child; }
  setAttribute() {}
  addEventListener(event, fn) { this.listeners[event] = fn; }
  querySelector() { return null; }
}

test('聊天設定開關：預設關閉，重開設定保留編輯，儲存失敗可重試，取消恢復儲存值', async () => {
  const root = new Element();
  let saved = false;
  let fail = false;
  const writes = [];
  const data = () => ({
    autoSubmit: saved, defaultSendMode: 'full', sendModes: [], variables: [],
    tasks: [{ id: 'chat', template: '讀取 {id}', defaultTemplate: '讀取 {id}', isDefault: true }]
  });
  const sandbox = { window: {}, document: { createElement: () => new Element() } };
  vm.runInNewContext(fs.readFileSync(new URL('../panel/chat-dispatch.js', import.meta.url), 'utf8'), sandbox);
  const form = sandbox.window.TfsChatDispatch.createPromptSettings({ root, callWorker: async (name, input) => {
    if (name === 'chat.settings.set') {
      if (fail) throw new Error('無法儲存');
      writes.push(input);
      saved = input.autoSubmit;
    }
    return data();
  } });
  const checkbox = () => {
    const find = (node) => node.type === 'checkbox' ? node : node.children.map(find).find(Boolean);
    return find(root);
  };
  const toggle = (value) => { const box = checkbox(); box.checked = value; box.listeners.change(); };

  await form.load();
  assert.equal(checkbox().checked, false);
  assert.equal(form.isDirty(), false);
  toggle(true);
  assert.equal(form.isDirty(), true);
  await form.load();
  assert.equal(checkbox().checked, true, '重新開啟表單保留未儲存的勾選');
  fail = true;
  await assert.rejects(form.save(), /無法儲存/);
  assert.equal(form.isDirty(), true);
  assert.equal(checkbox().checked, true);
  fail = false;
  await form.save();
  assert.equal(writes[0].autoSubmit, true);
  assert.equal(form.isDirty(), false);
  toggle(false);
  form.discard();
  assert.equal(checkbox().checked, true);
  toggle(false);
  await form.save();
  assert.equal(writes[1].autoSubmit, false);
  assert.equal(form.isDirty(), false);
});

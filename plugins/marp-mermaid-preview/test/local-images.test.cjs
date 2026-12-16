const test = require('node:test');
const assert = require('node:assert/strict');
const { createStore, localReference, normalizePath } = require('../editor/local-images.js');

function file(path, contents = '<svg xmlns="http://www.w3.org/2000/svg"/>', type = '') {
  const entry = new File([contents], path.split('/').pop(), { type });
  Object.defineProperty(entry, 'webkitRelativePath', { value: path });
  return entry;
}
function store() {
  const created = [], revoked = [];
  const instance = createStore({ createURL: blob => { created.push(blob); return `blob:test/${created.length}`; }, revokeURL: url => revoked.push(url) });
  return { instance, created, revoked };
}
test('Chinese, spaces, URL encodings, query and SVG fragments resolve from the selected document directory', async () => {
  const { instance, created } = store();
  await instance.select([file('報告/稿件.md', '# 文件'), file('報告/架構圖/問題 空白.svg')], '# 文件');
  const result = instance.resolve('%E6%9E%B6%E6%A7%8B%E5%9C%96/問題%20空白.svg?v=2#view');
  assert.equal(result.url, 'blob:test/1#view'); assert.equal(created[0].type, 'image/svg+xml');
  assert.equal(instance.resolve('架構圖\\問題 空白.svg').url, 'blob:test/1');
  assert.equal(created.length, 1);
});
test('Selecting only the image folder is supported without guessing by filename', async () => {
  const { instance } = store();
  await instance.select([file('架構圖/問題.svg')], 'unsaved draft');
  assert.equal(instance.resolve('架構圖/問題.svg').url, 'blob:test/1');
  assert.equal(instance.resolve('問題.svg').url, 'blob:test/1');
  assert.ok(instance.resolve('別的資料夾/問題.svg').error);
});
test('Selecting a common parent identifies the Markdown and supports ../assets', async () => {
  const { instance } = store();
  await instance.select([file('專案/docs/report.md', '\uFEFF# 文件\r\n'), file('專案/assets/a.png', 'synthetic PNG')], '# 文件\n');
  assert.equal(instance.resolve('../assets/a.png').url, 'blob:test/1');
  assert.ok(instance.resolve('../../outside.png').error.includes('超出'));
});
test('Absolute paths and malformed encodings cannot read outside the selected folder', async () => {
  const { instance } = store();
  await instance.select([file('選取/a.svg')], '');
  for (const path of ['file:///C:/secret.svg', 'C:\\secret.svg', '/secret.svg', '%2fsecret.svg', '%00a.svg', '%ZZ', '../../secret.svg']) {
    assert.ok(instance.resolve(path).error, path);
  }
  assert.equal(normalizePath('a/../b.svg'), 'b.svg');
  assert.equal(normalizePath('../../b.svg'), null);
});
test('Embedded, remote and same-document URLs remain unchanged', () => {
  for (const path of ['data:image/svg+xml,a', 'blob:original', 'https://example.test/a.svg', 'http://example.test/a.png', '//example.test/a.png', '#symbol']) assert.equal(localReference(path), null);
});
test('Case-insensitive lookup requires an unambiguous selected path', async () => {
  const { instance } = store();
  await instance.select([file('folder/A.svg'), file('folder/a.svg')], '');
  assert.equal(instance.resolve('A.svg').url, 'blob:test/1');
  assert.ok(instance.resolve('a.SVG').error.includes('多個'));
});
test('Replacing/clearing the folder revokes blob URLs and forgets the old files', async () => {
  const { instance, revoked } = store();
  await instance.select([file('old/a.svg')], ''); instance.resolve('a.svg');
  await instance.select([file('new/b.svg')], '');
  assert.deepEqual(revoked, ['blob:test/1']); assert.ok(instance.resolve('a.svg').error);
  instance.resolve('b.svg'); instance.clear();
  assert.equal(revoked.length, 2); assert.equal(instance.folder, ''); assert.ok(instance.resolve('b.svg').error);
});
test('Unknown file formats are not exposed as image resources', async () => {
  const { instance, created } = store();
  await instance.select([file('folder/secret.txt', 'synthetic')], '');
  assert.ok(instance.resolve('secret.txt').error); assert.equal(created.length, 0);
});
test('Ambiguous duplicate documents are surfaced rather than silently selecting a nested base', async () => {
  const { instance } = store();
  await instance.select([file('root/a/doc.md', '# same'), file('root/b/doc.md', '# same'), file('root/a/a.svg')], '# same');
  assert.match(instance.baseWarning, /多份相同文件/);
});
test('Cancelled selection leaves no stale folder or URL permissions', async () => {
  const { instance } = store(); await instance.select([], '');
  assert.equal(instance.folder, ''); assert.ok(instance.resolve('a.svg').error);
});
test('A superseded folder read cannot reinstate files after clear', async () => {
  const { instance } = store();
  let release;
  const doc = file('old/doc.md', '# doc');
  Object.defineProperty(doc, 'text', { value: () => new Promise(resolve => { release = resolve; }) });
  const selecting = instance.select([doc, file('old/a.svg')], '# doc');
  instance.clear(); release('# doc'); await selecting;
  assert.equal(instance.folder, ''); assert.ok(instance.resolve('a.svg').error);
});

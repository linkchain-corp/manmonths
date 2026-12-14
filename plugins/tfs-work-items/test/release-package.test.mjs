// v1.8.0：安裝 ZIP 的內容。只出貨執行所需的檔案，不含測試資料與敏感內容；原始碼、dist、ZIP 逐檔一致。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PLUGIN_DIR, releaseFiles, scanSensitive, buildRelease, readZip, makeZip, ZIP_FOLDER } from './release/build-release.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tfs-wi-release-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'orca-plugin.json'), 'utf8'));

test('出貨檔案：manifest、README、CHANGELOG、assets、panel、worker；不含 test/', () => {
  const files = releaseFiles();
  for (const need of ['orca-plugin.json', 'README.md', 'CHANGELOG.md', manifest.main, manifest.icon, ...manifest.contributes.panels.map((p) => p.entry)]) {
    assert.ok(files.includes(need), `缺少 ${need}`);
  }
  assert.ok(!files.some((f) => f.startsWith('test/')), '不含 test/');
  assert.ok(files.every((f) => /^(orca-plugin\.json|README\.md|CHANGELOG\.md|(assets|panel|worker)\/)/.test(f)), '只有允許的路徑');
  // panel/index.html 引用的本機腳本與樣式都有出貨
  const html = fs.readFileSync(path.join(PLUGIN_DIR, 'panel', 'index.html'), 'utf8');
  for (const m of html.matchAll(/(?:src|href)="(?!https?:|#|data:)([^"]+\.(?:js|css))"/g)) {
    assert.ok(files.includes(path.posix.join('panel', m[1])), `index.html 引用的 ${m[1]} 有出貨`);
  }
  // Worker 匯入與執行的本機檔案都有出貨
  for (const f of files.filter((x) => x.startsWith('worker/') && x.endsWith('.mjs'))) {
    const src = fs.readFileSync(path.join(PLUGIN_DIR, f), 'utf8');
    for (const m of src.matchAll(/from '\.\/([^']+)'|'([\w-]+\.ps1)'/g)) {
      const dep = `worker/${m[1] || m[2]}`;
      assert.ok(files.includes(dep), `${f} 用到的 ${dep} 有出貨`);
    }
  }
});

test('出貨檔案沒有 PAT、Authorization 標頭、電子郵件或私人網址', () => {
  const files = releaseFiles();
  assert.deepEqual(scanSensitive(files, (f) => fs.readFileSync(path.join(PLUGIN_DIR, f))), []);
  // 檢查本身有效：這些內容會被擋下
  const bad = {
    'worker/a.mjs': `const pat = '${'a'.repeat(30)}${'b'.repeat(22)}';`,
    'panel/b.js': "headers: { 'Authorization: Basic dXNlcjpzZWNyZXRzZWNyZXQ=' }",
    'README.md': '聯絡 someone@corp-mail.com.tw 或 https://tfs.internal-corp.local/tfs',
    'test/x.mjs': '',
    'worker/cache.json': '{}'
  };
  const found = scanSensitive(Object.keys(bad), (f) => Buffer.from(bad[f]));
  for (const k of ['PAT', 'Authorization', '電子郵件', 'tfs.internal-corp.local', '測試檔案', '不應出貨的檔案類型']) {
    assert.ok(found.some((p) => p.includes(k)), `應擋下：${k}（${found.join('；')}）`);
  }
});

test('打包：dist 與 ZIP 與原始碼逐檔一致，ZIP 只有一層 tfs-work-items/ 資料夾', () => {
  const r = buildRelease({ outDir: tmp });
  assert.equal(r.version, manifest.version);
  assert.equal(path.basename(r.zipPath), `tfs-work-items-v${manifest.version}.zip`);
  const entries = readZip(fs.readFileSync(r.zipPath));
  const names = Object.keys(entries);
  assert.ok(names.every((n) => n.startsWith(`${ZIP_FOLDER}/`)));
  assert.equal(names.length, releaseFiles().length);
  assert.ok(!names.some((n) => n.includes('/test/')), 'ZIP 不含 test/');
  assert.deepEqual(entries[`${ZIP_FOLDER}/orca-plugin.json`], fs.readFileSync(path.join(PLUGIN_DIR, 'orca-plugin.json')), 'manifest 原始位元組相同');
  assert.ok(fs.existsSync(path.join(r.distDir, 'worker', 'index.mjs')));
  assert.ok(!fs.existsSync(path.join(r.distDir, 'test')));
});

test('ZIP 讀寫：中文檔名、空檔案、無法壓縮的內容都能還原', () => {
  const entries = [
    { name: 'tfs-work-items/說明.md', data: Buffer.from('中文內容'.repeat(50)) },
    { name: 'tfs-work-items/empty.txt', data: Buffer.alloc(0) },
    { name: 'tfs-work-items/rand.bin', data: Buffer.from(Array.from({ length: 257 }, (_, i) => (i * 7919) % 256)) }
  ];
  const back = readZip(makeZip(entries));
  for (const e of entries) assert.deepEqual(back[e.name], e.data, e.name);
});

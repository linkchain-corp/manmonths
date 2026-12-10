import './helpers/isolate-cache.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import http from 'node:http';
import https from 'node:https';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tfsRequestWindows } from '../worker/windows-auth.mjs';
import activate from '../worker/index.mjs';

const cfg = { tfsUrl: 'https://tfs.example.test/tfs/Collection', allowInsecureTls: false };
function mock(result, { exit = 0, raw, pending = false, launchError = false } = {}) {
  const state = {};
  const spawn = (command, args, options) => {
    Object.assign(state, { command, args, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { state.killed = true; };
    child.stdin = new Writable({
      write(chunk, encoding, done) { state.input = JSON.parse(chunk.toString()); done(); },
      final(done) {
        done();
        setImmediate(() => {
          if (launchError) return child.emit('error', new Error('secret diagnostic'));
          if (pending) return;
          child.stdout.write(raw ?? JSON.stringify(result));
          child.stderr.write('secret diagnostic');
          child.emit('close', exit);
        });
      }
    });
    return child;
  };
  return { state, dependencies: { platform: 'win32', spawn } };
}
const failed = (code, fallback = false) => err => err.code === code && err.fallbackToPat === fallback;

test('Windows requests use a fixed native helper; Unicode and metacharacters stay in stdin JSON', async () => {
  const { state, dependencies } = mock({ status: 200, text: '{"ok":true}' });
  const body = [{ op: 'add', path: '/fields/System.Title', value: '中文 $() ` "; & Write-Output injected' }];
  assert.deepEqual(await tfsRequestWindows(cfg, '_apis/wit/workitems/1', { method: 'PATCH', body, contentType: 'application/json-patch+json' }, dependencies), { ok: true });
  assert.match(state.command, /WindowsPowerShell\\v1\.0\\powershell\.exe$/);
  assert.ok(state.args.includes('-File')); assert.ok(!state.args.includes('-Command'));
  assert.ok(!state.args.some(s => /ExecutionPolicy|Bypass|injected|secret|https:/.test(s)));
  assert.equal(state.options.windowsHide, true);
  assert.equal(state.input.body, JSON.stringify(body));
  assert.equal(state.input.method, 'PATCH');
  assert.equal(state.input.contentType, 'application/json-patch+json');
  assert.equal(state.input.allowInsecureTls, false);
});
test('Only the explicit self-signed option requests a per-request TLS exception', async () => {
  const { state, dependencies } = mock({ status: 204, text: '' });
  assert.equal(await tfsRequestWindows({ ...cfg, allowInsecureTls: true }, '_apis/x', {}, dependencies), null);
  assert.equal(state.input.body, null); assert.equal(state.input.allowInsecureTls, true);
});
test('Windows-only and invalid or cross-origin URLs are rejected before starting a process', async () => {
  const neverSpawn = () => { throw new Error('should not spawn'); };
  await assert.rejects(tfsRequestWindows(cfg, '', {}, { platform: 'linux', spawn: neverSpawn }), failed('unavailable', true));
  for (const url of ['', 'file:///tmp/a', 'https://u:p@example.test/']) {
    await assert.rejects(tfsRequestWindows({ tfsUrl: url }, '', {}, { platform: 'win32', spawn: neverSpawn }), failed('invalid_params'));
  }
  await assert.rejects(tfsRequestWindows(cfg, 'https://other.test/', {}, { platform: 'win32', spawn: neverSpawn }), failed('invalid_params'));
});
for (const status of [401, 203]) test(`HTTP ${status} permits the existing PAT fallback`, async () => {
  const { dependencies } = mock({ status, text: '<html>login</html>' });
  await assert.rejects(tfsRequestWindows(cfg, '', {}, dependencies), failed('not_permitted', true));
});
for (const [status, code] of [[403, 'not_permitted'], [404, 'invalid_params'], [302, 'invalid_params']]) {
  test(`HTTP ${status} is reported without retrying a write via PAT`, async () => {
    const { dependencies } = mock({ status, text: '{}' });
    await assert.rejects(tfsRequestWindows(cfg, '', {}, dependencies), failed(code));
  });
}
test('HTML login pages cannot silently become an empty successful list', async () => {
  const { dependencies } = mock({ status: 200, text: '<html>login</html>' });
  await assert.rejects(tfsRequestWindows(cfg, '', {}, dependencies), failed('not_permitted', true));
});
test('A non-JSON successful write is not replayed through PAT', async () => {
  const { dependencies } = mock({ status: 200, text: '<html>unexpected response</html>' });
  await assert.rejects(tfsRequestWindows(cfg, '', { method: 'PATCH', body: [] }, dependencies), failed('not_permitted'));
});
test('Native network/TLS/timeout errors retain their distinct handling', async () => {
  for (const [kind, code, text] of [['tls', 'action_failed', /憑證/], ['timeout', 'timeout', /逾時/], ['connection', 'action_failed', /無法連線/]]) {
    const { dependencies } = mock({ kind, message: 'secret diagnostic' });
    await assert.rejects(tfsRequestWindows(cfg, '', {}, dependencies), e => failed(code)(e) && text.test(e.message) && !e.message.includes('secret'));
  }
});
test('Blocked/missing helper and malformed output permit PAT fallback without exposing stderr', async () => {
  for (const options of [{ launchError: true }, { raw: 'invalid JSON', exit: 1 }, { raw: 'null' }, { raw: '{}' }]) {
    const { dependencies } = mock({}, options);
    await assert.rejects(tfsRequestWindows(cfg, '', {}, dependencies), e => failed('unavailable', true)(e) && !e.message.includes('secret'));
  }
});
test('An unknown helper failure after a write is not replayed via PAT', async () => {
  const { dependencies } = mock({}, { raw: 'unexpected output', exit: 1 });
  await assert.rejects(tfsRequestWindows(cfg, '', { method: 'POST', body: [] }, dependencies), failed('unavailable'));
});
test('Process deadline terminates the helper and does not fall back/replay a timed out write', async () => {
  const { state, dependencies } = mock({}, { pending: true });
  await assert.rejects(tfsRequestWindows(cfg, '', {}, { ...dependencies, timeoutMs: 15 }), failed('timeout'));
  assert.equal(state.killed, true);
});
test('JSON error messages from TFS are retained', async () => {
  const { dependencies } = mock({ status: 400, text: '{"message":"Invalid WIQL field"}' });
  await assert.rejects(tfsRequestWindows(cfg, '', {}, dependencies), /HTTP 400.*Invalid WIQL field/);
});

const native = { skip: process.platform !== 'win32' };
async function server(t, handler) {
  const instance = http.createServer(handler);
  await new Promise(resolve => instance.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => instance.close(resolve)));
  return `http://127.0.0.1:${instance.address().port}`;
}
test('Real Windows helper handles GET with no body, UTF-8 POST and JSON Patch', native, async t => {
  const received = [];
  const url = await server(t, async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    received.push({ method: req.method, body, type: req.headers['content-type'] });
    res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify({ title: '作用中，中文', body }));
  });
  const get = await tfsRequestWindows({ tfsUrl: url }, '/_apis/projects');
  assert.equal(get.title, '作用中，中文'); assert.equal(received[0].body, '');
  const payload = [{ op: 'add', path: '/fields/System.Title', value: '中文 ; $() ` " & test' }];
  for (const method of ['POST', 'PATCH']) {
    const result = await tfsRequestWindows({ tfsUrl: url }, '_apis/wit/workitems/1', { method, body: payload, contentType: 'application/json-patch+json' });
    assert.deepEqual(JSON.parse(result.body), payload);
  }
  assert.deepEqual(received.map(r => r.method), ['GET', 'POST', 'PATCH']);
  assert.equal(received[2].type, 'application/json-patch+json');
});
test('Real Windows helper refuses redirects and preserves HTTP error categories', native, async t => {
  let followed = false;
  const destination = await server(t, (req, res) => { followed = true; res.end('{}'); });
  const url = await server(t, (req, res) => {
    const status = Number(req.url.slice(1));
    if (status === 302) res.setHeader('Location', destination);
    res.writeHead(status, { 'Content-Type': 'application/json' }); res.end('{}');
  });
  for (const [status, code, fallback] of [[302, 'invalid_params', false], [401, 'not_permitted', true], [403, 'not_permitted', false], [404, 'invalid_params', false]]) {
    await assert.rejects(tfsRequestWindows({ tfsUrl: url }, String(status)), failed(code, fallback));
  }
  assert.equal(followed, false);
});
test('Worker Windows mode still falls back to stored PAT after HTTP 401', native, async t => {
  const authorization = [];
  const url = await server(t, (req, res) => {
    authorization.push(Boolean(req.headers.authorization));
    if (!req.headers.authorization) { res.writeHead(401); res.end(); return; }
    res.setHeader('Content-Type', 'application/json'); res.end('{"value":[{"id":"p1","name":"Synthetic Project"}]}');
  });
  const handlers = new Map();
  const settings = { tfsUrl: url, project: '', apiVersion: '6.0', authMode: 'windows' };
  activate({ log() {}, settings: { get: async k => k ? settings[k] : settings }, secrets: { get: async () => 'synthetic-pat' }, host: { call: async () => ({}) }, panels: { handle: (name, handler) => handlers.set(name, handler), post() {} } });
  const result = await handlers.get('tfs.testConnection')({});
  assert.equal(result.ok, true); assert.equal(result.authUsed, 'pat');
  assert.equal(result.projects.length, 1);
  assert.ok(authorization.includes(false) && authorization.includes(true));
});

const openssl = process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe' : '';
test('Real Windows TLS: self-signed certificate is rejected unless explicitly allowed', {
  skip: process.platform !== 'win32' || !existsSync(openssl)
}, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'orca-tfs-tls-'));
  t.after(async () => {
    if (!path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep)) throw new Error('Unsafe test cleanup path');
    await rm(dir, { recursive: true, force: true });
  });
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-days', '1', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { windowsHide: true, stdio: 'ignore' });
  const instance = https.createServer({ key: await readFile(path.join(dir, 'key.pem')), cert: await readFile(path.join(dir, 'cert.pem')) }, (req, res) => {
    res.setHeader('Content-Type', 'application/json'); res.end('{"ok":true}');
  });
  await new Promise(resolve => instance.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => instance.close(resolve)));
  const config = { tfsUrl: `https://127.0.0.1:${instance.address().port}` };
  await assert.rejects(tfsRequestWindows(config, ''), e => e.message.includes('憑證') && !e.fallbackToPat);
  assert.deepEqual(await tfsRequestWindows({ ...config, allowInsecureTls: true }, ''), { ok: true });
  await assert.rejects(tfsRequestWindows(config, ''), e => e.message.includes('憑證') && !e.fallbackToPat);
});

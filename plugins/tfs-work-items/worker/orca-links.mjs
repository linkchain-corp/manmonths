// Orca 專案 ↔ TFS 專案關聯。
//
// 沿用 TFS PR 外掛已驗證的 Host API：project.list（host API 1.7）、workspace.list（1.3）、
// workspace.readContext（1.0）與 workspace.changed 事件；不使用其他未確認的 API。
//
// 關聯來源：
//   manual：使用者手動指定（可多個 TFS 專案），不會被自動偵測覆蓋
//   none  ：使用者明確取消關聯，自動偵測也不會再套用
//   auto  ：本機 Git 專案的 remote 完全符合設定的 Collection（主機＋Collection 路徑），
//           且 TFS 專案確實存在；只有名稱相似時只列為「建議」，不自動套用
// 關聯依 Collection 分開保存，切換 TFS 網址不會套用到別的 Collection。

import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { parseTfsRemote } from './workspace-target.mjs';

export const LINKS_KEY = 'orcaProjectLinks.v1';
const INVENTORY_TTL_MS = 5 * 60 * 1000;
const MAX_PROJECTS = 300;
const MAX_LINKED = 50;
const DETECT_BUDGET_MS = 10000;

// 本機 Git 的所有 remote 位址（只讀設定，不連網）；非本機或非 Git 專案不執行
export function readGitRemotes(project) {
  if (project.hostId !== 'local' || project.kind !== 'git' || !project.path || !isAbsolute(project.path) || /^(\\\\|\/\/)/.test(project.path)) {
    return Promise.resolve([]);
  }
  return new Promise((resolve) => {
    let out = '';
    let child;
    const done = (v) => { clearTimeout(timer); resolve(v); };
    try {
      child = spawn('git', ['--no-optional-locks', '-C', project.path, 'config', '--local', '--get-regexp', '^remote\\..*\\.url$'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
      });
    } catch {
      resolve([]);
      return;
    }
    const timer = setTimeout(() => { child.kill(); done([]); }, 3000);
    child.stdout.on('data', (c) => { out += c; });
    child.on('error', () => done([]));
    child.on('close', () => done(out.split(/\r?\n/).map((l) => l.replace(/^\S+\s+/, '').trim()).filter(Boolean).slice(0, 30)));
  });
}

function collectionOf(tfsUrl) {
  try {
    const u = new URL(tfsUrl);
    return {
      key: `${u.hostname.toLowerCase()}${u.port ? `:${u.port}` : ''}${decodeURIComponent(u.pathname).replace(/\/+$/, '').toLowerCase()}`,
      host: u.hostname.toLowerCase(),
      path: decodeURIComponent(u.pathname).replace(/\/+$/, '')
    };
  } catch {
    return null;
  }
}

/** remote 必須與 Collection 完全相同（主機 + Collection 路徑），才回傳 TFS 專案名稱（小寫） */
export function remoteProject(remote, collection) {
  if (!collection) return '';
  let u;
  try {
    u = new URL(String(remote || '').trim());
  } catch {
    return ''; // scp 形式（git@host:path）不比對，避免誤判
  }
  if (u.hostname.toLowerCase() !== collection.host) return '';
  let path = u.pathname;
  try { path = decodeURIComponent(path); } catch { /* keep */ }
  const coll = collection.path.toLowerCase();
  if (coll && !(path.toLowerCase().startsWith(`${coll}/`))) return '';
  const parsed = parseTfsRemote(remote, collection.path);
  return parsed ? parsed.project : '';
}

const keyOf = (p) => `${p.hostId || ''}|${p.id}`;

export function createOrcaLinks(orca, { getTfsUrl, listTfsProjects, readRemotes = readGitRemotes, now = () => Date.now() }) {
  let cache = null; // { at, collectionKey, rows }
  let pending = null;
  let writes = Promise.resolve();
  let lastWorkspaceId;

  const has = (m) => Boolean(orca.host?.has?.(m));
  const supported = () => has('project.list') && has('workspace.list') && has('workspace.readContext') && Boolean(orca.storage);

  async function readStore() {
    try {
      const v = await orca.storage.get(LINKS_KEY);
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  }

  function sanitizeLinks(raw) {
    const out = {};
    for (const [k, v] of Object.entries(raw || {}).slice(0, MAX_PROJECTS)) {
      if (!v || typeof v !== 'object') continue;
      if (v.source === 'none') out[k] = { source: 'none', tfsProjects: [] };
      else if (v.source === 'manual') {
        const list = [...new Set((Array.isArray(v.tfsProjects) ? v.tfsProjects : []).map((x) => String(x || '').trim()).filter(Boolean))].slice(0, MAX_LINKED);
        if (list.length) out[k] = { source: 'manual', tfsProjects: list };
      }
    }
    return out;
  }

  async function build() {
    const tfsUrl = await getTfsUrl();
    const collection = collectionOf(tfsUrl);
    if (!collection) throw Object.assign(new Error('尚未設定 TFS Collection 網址，無法建立 Orca 專案關聯。'), { code: 'invalid_params' });
    const [ps, ws, store, catalog] = await Promise.all([
      orca.host.call('project.list', {}).catch(() => { throw new Error('無法讀取 Orca 專案清單，請確認外掛的 Workspace 讀取權限。'); }),
      orca.host.call('workspace.list', {}).catch(() => { throw new Error('無法讀取 Orca Workspace 清單，請確認外掛的 Workspace 讀取權限。'); }),
      readStore(),
      listTfsProjects().catch(() => [])
    ]);
    const projects = (ps?.projects || []).slice(0, MAX_PROJECTS);
    const links = sanitizeLinks(store[collection.key]);
    const byLower = new Map(catalog.map((p) => [String(p.name).toLowerCase(), p.name]));
    const started = now();
    const rows = [];
    for (const p of projects) {
      const k = keyOf(p);
      const saved = links[k];
      let detected = [];
      let detectNote = '';
      if (!saved) {
        if (now() - started > DETECT_BUDGET_MS) detectNote = '偵測時間已達上限，請手動關聯或重新偵測。';
        else {
          const remotes = await readRemotes(p).catch(() => []);
          detected = [...new Set(remotes.map((r) => byLower.get(remoteProject(r, collection))).filter(Boolean))];
        }
      }
      // 名稱相同只當建議，不自動套用
      const nameHit = byLower.get(String(p.name || '').toLowerCase());
      const suggested = nameHit && !detected.includes(nameHit) ? [nameHit] : [];
      let link = null;
      if (saved?.source === 'manual') {
        const valid = catalog.length ? saved.tfsProjects.filter((n) => byLower.has(n.toLowerCase())).map((n) => byLower.get(n.toLowerCase())) : saved.tfsProjects;
        link = { source: 'manual', tfsProjects: valid, missing: saved.tfsProjects.filter((n) => !valid.includes(n)) };
      } else if (saved?.source === 'none') {
        link = { source: 'none', tfsProjects: [] };
      } else if (detected.length) {
        link = { source: 'auto', tfsProjects: detected };
      }
      rows.push({
        id: p.id,
        hostId: p.hostId ?? null,
        key: k,
        name: p.name,
        kind: p.kind,
        hidden: Boolean(p.hidden),
        local: p.hostId === 'local',
        link,
        suggested,
        note: detectNote || (p.hostId !== 'local' && !link ? '遠端專案無法自動偵測，可手動關聯。' : '')
      });
    }
    return {
      collectionKey: collection.key,
      rows,
      workspaces: (ws?.workspaces || []).map((w) => ({ id: w.id, projectId: w.projectId ?? null, hostId: w.hostId ?? null, name: w.name })),
      truncated: Boolean(ps?.truncated || ws?.truncated)
    };
  }

  async function inventory({ force = false } = {}) {
    if (!supported()) {
      return { supported: false, rows: [], warning: '此 Orca 版本不支援讀取專案清單（需要 host API 1.7 以上），無法使用 Orca 專案關聯。' };
    }
    const collectionKey = collectionOf(await getTfsUrl())?.key || '';
    if (!force && cache && cache.collectionKey === collectionKey && now() - cache.at < INVENTORY_TTL_MS) {
      return { supported: true, ...cache.data };
    }
    if (!pending) {
      pending = build()
        .then((data) => {
          cache = { at: now(), collectionKey: data.collectionKey, data };
          return data;
        })
        .finally(() => { pending = null; });
    }
    return { supported: true, ...(await pending) };
  }

  /** 目前聚焦的 Workspace 所屬 Orca 專案及其關聯的 TFS 專案 */
  async function current({ force = false } = {}) {
    if (!supported()) return { supported: false, tfsProjects: [], state: 'unsupported' };
    const ctx = await orca.host.call('workspace.readContext', {}).catch(() => null);
    const workspaceId = ctx?.workspaceId || '';
    if (!workspaceId) return { supported: true, workspaceId: '', orcaProject: null, tfsProjects: [], state: 'no-workspace' };
    let inv = await inventory({ force });
    let ws = inv.workspaces.find((w) => w.id === workspaceId);
    if (!ws && !force) {
      // 新建的 Workspace 可能不在 5 分鐘快取中：重新讀一次
      inv = await inventory({ force: true });
      ws = inv.workspaces.find((w) => w.id === workspaceId);
    }
    const row = ws ? inv.rows.find((r) => r.id === ws.projectId && (r.hostId ?? null) === (ws.hostId ?? null)) || inv.rows.find((r) => r.id === ws.projectId) : null;
    if (!row) {
      return { supported: true, workspaceId, workspaceName: ctx?.displayName || '', orcaProject: null, tfsProjects: [], state: 'no-project' };
    }
    const tfsProjects = row.link && row.link.source !== 'none' ? row.link.tfsProjects : [];
    return {
      supported: true,
      workspaceId,
      workspaceName: ctx?.displayName || ws?.name || '',
      orcaProject: { id: row.id, hostId: row.hostId, name: row.name, key: row.key },
      tfsProjects,
      source: row.link?.source || '',
      suggested: row.suggested,
      state: tfsProjects.length ? 'linked' : 'unlinked'
    };
  }

  /** mode：manual（指定 TFS 專案）／none（取消關聯）／auto（移除手動設定，恢復自動偵測） */
  function set(input = {}) {
    const task = writes.then(async () => {
      const inv = await inventory();
      if (!inv.supported) throw new Error(inv.warning);
      const row = inv.rows.find((r) => r.id === input.projectId && (r.hostId ?? null) === (input.hostId ?? null));
      if (!row) throw Object.assign(new Error('找不到這個 Orca 專案，請重新偵測。'), { code: 'invalid_params' });
      const mode = ['manual', 'none', 'auto'].includes(input.mode) ? input.mode : 'manual';
      const tfsProjects = [...new Set((Array.isArray(input.tfsProjects) ? input.tfsProjects : []).map((x) => String(x || '').trim()).filter(Boolean))].slice(0, MAX_LINKED);
      if (mode === 'manual' && tfsProjects.length === 0) throw Object.assign(new Error('請至少選擇一個 TFS 專案，或改用「取消關聯」。'), { code: 'invalid_params' });
      const store = await readStore();
      const links = sanitizeLinks(store[inv.collectionKey]);
      if (mode === 'auto') delete links[row.key];
      else links[row.key] = { source: mode, tfsProjects: mode === 'manual' ? tfsProjects : [] };
      await orca.storage.set(LINKS_KEY, { ...store, [inv.collectionKey]: links });
      cache = null;
      return inventory({ force: true });
    });
    writes = task.catch(() => {});
    return task;
  }

  /** workspace.changed 事件：只有聚焦的 Workspace 真的換了才回傳 true（終端機開關也會觸發事件） */
  function workspaceChanged(context) {
    const id = context?.workspaceId || '';
    if (id === lastWorkspaceId) return false;
    lastWorkspaceId = id;
    return true;
  }

  return {
    supported,
    inventory,
    current,
    set,
    workspaceChanged,
    invalidate() { cache = null; }
  };
}

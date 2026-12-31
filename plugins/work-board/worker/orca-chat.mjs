// Orca CLI 沒有提供的兩件事：切到一般聊天的分頁、讀取 Bot 在左側欄的分類。改為直接呼叫本機服務。
// 這不是公開介面，Orca 改版後可能失效，呼叫端要能接受失敗。連線憑證只用在這裡，不儲存、不寫進紀錄。
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MAX_REPLY = 16 * 1024 * 1024;

export function runtimeFile(env = process.env, platform = process.platform, home = homedir()) {
  const base = env.ORCA_USER_DATA_PATH
    || (platform === 'win32' ? join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'orca')
      : platform === 'darwin' ? join(home, 'Library', 'Application Support', 'orca')
        : join(env.XDG_CONFIG_HOME || join(home, '.config'), 'orca'));
  return join(base, 'orca-runtime.json');
}

async function connect(file, timeout) {
  let meta = null;
  try { meta = JSON.parse(await readFile(file, 'utf8')); } catch { /* 下面統一處理，不帶出檔案內容 */ }
  const endpoint = meta?.transports?.find((t) => t.kind === 'named-pipe' || t.kind === 'unix')?.endpoint;
  if (!endpoint || !meta.authToken) throw new Error('讀不到 Orca 的連線資訊。');
  return (method, params) => call(endpoint, meta.authToken, method, params, timeout);
}

async function call(endpoint, authToken, method, params, timeout) {
  const id = randomUUID();
  const reply = await new Promise((resolve, reject) => {
    const socket = createConnection(endpoint);
    const fail = (message) => { clearTimeout(timer); socket.destroy(); reject(new Error(message)); };
    const timer = setTimeout(() => fail('Orca 沒有在時間內回應。'), timeout);
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify({ id, authToken, method, params })}\n`));
    socket.on('error', (e) => fail(`無法連線到 Orca（${e.code || '未知錯誤'}）。`));
    socket.on('close', () => fail('Orca 中斷了連線。'));
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > MAX_REPLY) return fail('Orca 的回應太大。');
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        let json = null;
        try { json = JSON.parse(line); } catch { continue; }
        if (json?.id !== id) continue;
        clearTimeout(timer);
        resolve(json);
        socket.destroy();
        return;
      }
    });
  });
  if (!reply.ok) throw new Error(reply.error?.message || 'Orca 拒絕了這個操作。');
  return reply.result;
}

/** 讀取 Bot 的分類（Orca 內稱為 Bot 資料夾），回傳 Bot 工作區 ID 對應的分類名稱。只讀取，不修改。 */
export async function readBotFolders({ file = runtimeFile(), timeout = 2000 } = {}) {
  const request = await connect(file, timeout);
  const { bots, botSidebarFolders } = await request('bots.list') ?? {};
  const names = new Map();
  for (const f of botSidebarFolders?.folders ?? []) for (const key of f.keys ?? []) names.set(key, f.name);
  return new Map((bots ?? []).flatMap((b) => {
    const name = names.get(`${b.hostId || 'local'}/${b.id}`);
    return name ? [[`folder:${b.folderWorkspaceId}`, name]] : [];
  }));
}

/**
 * 切到聊天分頁。工作區必須先開啟：Orca 視窗切換工作區時會還原自己記得的分頁，先選分頁會被蓋掉。
 * 只呼叫 agentSession.reveal 也不夠，它只更新服務端的紀錄，不會通知視窗。
 */
export async function showChat(sessionId, worktreeId, { file = runtimeFile(), timeout = 5000 } = {}) {
  const request = await connect(file, timeout);
  const worktree = `id:${worktreeId}`;
  const find = async (id) => (await request('session.tabs.list', { worktree }))?.tabs?.find((t) => t.sessionId === id);
  let tab = await find(sessionId);
  if (!tab) {
    // 聊天還在執行但分頁已關閉，請 Orca 重新放回分頁
    const r = await request('agentSession.reveal', { sessionId });
    if (!r?.ok) throw new Error(r?.refusal?.message || 'Orca 無法開啟這個聊天。');
    tab = await find(r.sessionId || sessionId);
  }
  if (!tab) throw new Error('找不到這個聊天的分頁。');
  await request('session.tabs.activate', { worktree, tabId: tab.id, navigation: 'host' });
}

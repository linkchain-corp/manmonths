// 測試用的模擬 Orca CLI（不會打包進外掛）。以 TFS_WORK_ITEMS_FAKE_ORCA_CLI 指定本檔，Worker 會以 Node 執行它。
// 狀態檔（TFS_WI_FAKE_ORCA_STATE）：
//   { version, installed: [{id,name,default}], agents: [agent list 的列], log: [每次呼叫],
//     launchKind: 'structured'|'terminal', delayMs, fail: { launch, send, list }: 錯誤代碼或 'timeout'／'garbage',
//     noChatSurface: true（模擬舊版 Orca：agent launch 沒有 --surface） }
// 回傳格式依 Orca 1.4.308 實際的 --json 輸出（見 worker/orca-cli.mjs 的說明）。
import fs from 'node:fs';
import crypto from 'node:crypto';

const file = process.env.TFS_WI_FAKE_ORCA_STATE;
const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (s) => fs.writeFileSync(file, JSON.stringify(s, null, 1));
const args = process.argv.slice(2);
const json = args.includes('--json');
const rest = args.filter((a) => a !== '--json');
const flag = (name) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cmd = rest.slice(0, 2).join(' ');
const envelope = (result) => ({ id: crypto.randomUUID(), ok: true, result, _meta: { runtimeId: 'fake' } });
const failure = (code, message) => ({ id: crypto.randomUUID(), ok: false, error: { code, message } });

const HELP = (noChat) => ({
  'agent launch': `orca agent launch\n\nUsage: orca agent launch --agent <id> [--worktree <selector>] [--prompt <text>]${noChat ? '' : ' [--surface chat|terminal]'} [--focus] [--json]`,
  'agent send': 'orca agent send\n\nUsage: orca agent send <id> <text> [--now] [--retry-request <id>] [--json]',
  'agent list': 'orca agent list\n\nUsage: orca agent list [--worktree <selector>] [--state <state>] [--json]',
  'agent installed': 'orca agent installed\n\nUsage: orca agent installed [--worktree <selector>] [--json]',
  'chat rename': 'orca chat rename\n\nUsage: orca chat rename [--session <id>] --name <text> [--json]'
});

async function main() {
  const state = read();
  if (rest[0] === '--version') return { text: `${state.version || '1.4.308'}\n` };
  if (rest.includes('--help')) return { text: HELP(state.noChatSurface)[cmd] || `Unknown command ${cmd}` };
  state.log = [...(state.log || []), { cmd, args: rest, at: Date.now() }];
  write(state);
  if (!json) return { text: 'text mode not supported by fake\n', code: 1 };
  if (state.delayMs) await sleep(state.delayMs);
  const f = state.fail?.[{ 'agent launch': 'launch', 'agent send': 'send', 'agent list': 'list' }[cmd]];
  if (f === 'timeout') await sleep(600000);
  if (f === 'garbage') return { text: 'not json', code: 1 };
  if (f) return { json: failure(f, `fake failure: ${f}`) };

  if (cmd === 'agent installed') return { json: envelope({ agents: state.installed || [] }) };
  if (cmd === 'agent list') return { json: envelope({ agents: state.agents || [], truncated: false, hostScope: { covered: ['local'] } }) };
  if (cmd === 'agent launch') {
    const sel = flag('worktree') || '';
    const worktreeId = sel.startsWith('id:') ? sel.slice(3) : sel;
    const sessionId = crypto.randomUUID();
    const kind = state.launchKind || 'structured';
    const s = read();
    s.agents = [{ orcaSessionId: sessionId, kind: kind === 'structured' ? 'chat' : 'terminal', agent: flag('agent'), state: 'working', worktreeId, workspace: s.workspaceNames?.[worktreeId] || 'ws', hostId: 'local', title: null, updatedAt: Date.now() }, ...(s.agents || [])];
    s.launched = (s.launched || 0) + 1;
    s.prompts = [...(s.prompts || []), { sessionId, agent: flag('agent'), worktreeId, surface: flag('surface'), focus: rest.includes('--focus'), prompt: flag('prompt') || '' }];
    write(s);
    return {
      json: envelope({
        outcome: kind === 'structured' ? { kind, handle: `term_${sessionId.slice(0, 8)}`, sessionId } : { kind, handle: `term_${sessionId.slice(0, 8)}` },
        worktreeId,
        receipt: { detail: kind === 'structured' ? 'Started as a chat because --surface chat was requested.' : 'Chat is unavailable here; opened a terminal.' },
        ...(flag('prompt') ? { prompt: { outcome: state.promptOutcome || (kind === 'structured' ? 'journaled' : 'handed-to-terminal') } } : {})
      })
    };
  }
  if (cmd === 'agent send') {
    const id = String(rest[2] || '').replace(/^orca_session_id:/, '');
    const s = read();
    const a = (s.agents || []).find((x) => x.orcaSessionId === id);
    if (!a) return { json: failure('agent_not_found', 'No agent has that Orca session ID') };
    if (a.kind !== 'chat') return { json: failure('not_a_chat', 'Terminal agents are refused') };
    s.sent = [...(s.sent || []), { sessionId: id, text: rest[3] }];
    write(s);
    return { json: envelope({ status: 'accepted', receipt: { requestId: crypto.randomUUID(), orcaSessionId: id, delivery: a.state === 'working' ? 'admitted_queued' : 'admitted_submitted' } }) };
  }
  if (cmd === 'chat rename') {
    const s = read();
    const a = (s.agents || []).find((x) => x.orcaSessionId === flag('session'));
    if (a) a.title = flag('name');
    write(s);
    return { json: envelope({ applied: true }) };
  }
  return { json: failure('unknown_command', `fake does not know ${cmd}`) };
}

const r = await main();
const textOut = r.json ? `${JSON.stringify(r.json)}\n` : r.text;
const code = r.code ?? (r.json && r.json.ok === false ? 1 : 0);
// 寫完才結束（Windows 的管線輸出是非同步的）
process.stdout.write(textOut, () => process.exit(code));

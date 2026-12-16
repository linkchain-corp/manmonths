// v1.8.0：AI 任務類型、自訂 Prompt 範本與工項傳送模式。
import { limitMarkdown } from './description-markdown.mjs';
//
// 任務類型（預設一般聊天）：一般聊天、功能開發、Bug 修正、需求分析、程式碼審查、測試規劃。
// 每種任務有簡短的預設 Prompt，使用者可在設定頁修改或還原預設；派送前可臨時修改（不影響範本）。
//
// 傳送模式：
//   full  完整內容：Prompt ＋ 工項詳細資訊（未安裝 TFS MCP 的 Agent 也能處理）
//   mcp   MCP 精簡：Prompt ＋ 編號、標題與連結，由 Agent 透過 TFS MCP 讀取內容。
//         不假設 Agent 都裝了 TFS MCP：訊息會請 Agent 讀不到時先回報，不要自行猜測。
//
// 範本變數：{id} {title} {project} {projectAlias} {url} {description} {type}
// 只做一次替換（變數值中的「{title}」等文字不會再被替換）；不認得的 {xxx} 原樣保留。

export const TASKS = [
  { id: 'chat', label: '一般聊天' },
  { id: 'feature', label: '功能開發' },
  { id: 'bugfix', label: 'Bug 修正' },
  { id: 'analysis', label: '需求分析' },
  { id: 'review', label: '程式碼審查' },
  { id: 'testplan', label: '測試規劃' }
];
export const TASK_IDS = TASKS.map((t) => t.id);
export const DEFAULT_TASK = 'chat';

export const SEND_MODES = ['full', 'mcp'];
export const DEFAULT_SEND_MODE = 'full'; // 不假設已安裝 TFS MCP

export const DEFAULT_TEMPLATES = {
  chat: '請先閱讀並理解工項 #{id}「{title}」，有任何問題請先詢問我，等我確認後再開始動手。',
  feature: '讀取工項 {id} 並處理開發，如果需要開工作樹請開，主分支需要先提取後再開分支，有任何問題請先詢問我。',
  bugfix: '讀取工項 {id} 並修正這個 Bug：先重現問題、找出根本原因再修改，並補上防止再發生的測試。如果需要開工作樹請開，主分支需要先提取後再開分支，有任何問題請先詢問我。',
  analysis: '讀取工項 {id} 並進行需求分析：整理目標、範圍、驗收條件與待釐清的問題，評估影響的模組與風險。先不要修改程式碼，有任何問題請先詢問我。',
  review: '讀取工項 {id}，審查與這個工項相關的程式碼變更（分支或 PR），依嚴重程度列出正確性、資安、效能與可維護性的問題。先不要直接修改，有任何問題請先詢問我。',
  testplan: '讀取工項 {id} 並規劃測試：列出測試範圍、主要情境、邊界與異常案例，標示可自動化與需手動驗證的項目。先不要修改程式碼，有任何問題請先詢問我。'
};

export const VARIABLES = [
  { key: 'id', label: '工項編號' },
  { key: 'title', label: '工項標題' },
  { key: 'project', label: '原始專案名稱' },
  { key: 'projectAlias', label: '專案別名（未設定時用面板顯示的專案名稱）' },
  { key: 'url', label: '工項網址' },
  { key: 'description', label: '工項描述（聊天保留 Markdown 表格、連結與圖片來源）' },
  { key: 'type', label: '工項類型' }
];
const VAR_KEYS = VARIABLES.map((v) => v.key);
const VAR_RE = new RegExp(`\\{(${VAR_KEYS.join('|')})\\}`, 'g');

export const TEMPLATE_MAX = 2000;   // 設定頁保存的範本
export const OVERRIDE_MAX = 4000;   // 派送前臨時修改
const DESC_MAX = 3000;
const CHAT_MAX = 24000;
const TERMINAL_MAX = 4000;

export const isTask = (v) => TASK_IDS.includes(v);
export const isSendMode = (v) => SEND_MODES.includes(v);

/** 範本文字：去掉控制字元（保留換行與 Tab）、統一換行、最多 TEMPLATE_MAX 字 */
export function cleanTemplate(v, max = TEMPLATE_MAX) {
  const s = String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max).join('') : s;
}

/** 保存的範本：只留合法任務、且與預設不同的內容（空白＝使用預設） */
export function sanitizeTemplates(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const id of TASK_IDS) {
    if (typeof raw[id] !== 'string') continue;
    const t = cleanTemplate(raw[id]);
    if (t && t !== DEFAULT_TEMPLATES[id]) out[id] = t;
  }
  return out;
}

/** 每種任務實際使用的範本（含是否為預設） */
export function effectiveTasks(saved = {}) {
  return TASKS.map((t) => {
    const custom = typeof saved[t.id] === 'string' && saved[t.id] ? saved[t.id] : '';
    return { id: t.id, label: t.label, template: custom || DEFAULT_TEMPLATES[t.id], defaultTemplate: DEFAULT_TEMPLATES[t.id], isDefault: !custom };
  });
}

/** 範本中用到、但不支援的 {變數}（提示使用者，不會阻擋傳送） */
export function unknownVariables(template) {
  const out = new Set();
  for (const m of String(template || '').matchAll(/\{([A-Za-z_][A-Za-z0-9_]{0,30})\}/g)) if (!VAR_KEYS.includes(m[1])) out.add(m[1]);
  return [...out];
}

export const usesVariable = (template, key) => String(template || '').includes(`{${key}}`);

/** 工項 → 範本變數值 */
export function variablesOf(item = {}, { description = '', markdown = false } = {}) {
  const project = String(item.projectName || '').trim();
  // 專案別名：本外掛的自訂名稱 → 面板顯示的專案名稱（TFS 描述）→ 原始名稱
  const alias = String(item.projectAlias || item.projectLabel || '').trim();
  const url = /^https?:\/\//i.test(String(item.webUrl || '')) ? String(item.webUrl) : '';
  const desc = String(description || '').replace(/\n{3,}/g, '\n\n').trim();
  return {
    id: String(Number(item.id) || ''),
    title: String(item.title || '').replace(/\s+/g, ' ').trim(),
    project,
    projectAlias: alias || project,
    url,
    description: markdown ? limitMarkdown(desc, 20000) : desc.length > DESC_MAX ? `${desc.slice(0, DESC_MAX)}…（以下省略）` : desc,
    type: String(item.type || '').trim()
  };
}

/** 一次替換變數（替換結果不再掃描） */
export function renderTemplate(template, vars) {
  return String(template || '').replace(VAR_RE, (_, k) => String(vars?.[k] ?? ''));
}

const singleLine = (s) => String(s || '').replace(/\s*\n+\s*/g, ' ').replace(/[ \t]{2,}/g, ' ').trim();

function detailLines(item, brief, vars) {
  return [
    brief.projPart || vars.project ? `專案：${brief.projPart || vars.project}` : '',
    brief.ancestorText ? `上層：${brief.ancestorText}` : '',
    item.state ? `狀態：${item.state}` : '',
    item.assignedTo ? `指派：${String(item.assignedTo).slice(0, 80)}` : '',
    item.priority !== undefined && item.priority !== null && item.priority !== '' ? `優先順序：${item.priority}` : '',
    vars.url ? `連結：${vars.url}` : ''
  ].filter(Boolean);
}

/**
 * 組出要傳送的內容。
 * @param {object} p
 *   item       工項（面板 agentPayloadOf 的欄位）
 *   brief      { cleanDesc, projPart, ancestorText }（完整內容模式或範本用到 {description} 時才需要描述）
 *   template   這次使用的範本（已含臨時修改）
 *   sendMode   'full' | 'mcp'
 * @returns {{ prompt, chat, terminal, unknown }}
 *   prompt   替換變數後的 Prompt
 *   chat     聊天用（多行，由 Orca 直接送出）
 *   terminal 終端機用（單行，避免換行被當成 Enter 提前送出）
 */
export function composeMessage({ item = {}, brief = {}, template = '', sendMode = DEFAULT_SEND_MODE }) {
  const vars = variablesOf(item, { description: brief.markdownDesc ?? brief.cleanDesc ?? '', markdown: brief.markdownDesc !== undefined });
  const terminalDesc = variablesOf(item, { description: brief.cleanDesc || '' }).description;
  const prompt = renderTemplate(template, vars).trim();
  const terminalPrompt = renderTemplate(template, { ...vars, description: terminalDesc }).trim();
  const head = `Azure DevOps ${vars.type || 'Task'} #${vars.id}：${vars.title}`;
  let chat;
  let terminal;
  if (sendMode === 'mcp') {
    const tail = [
      `工項：#${vars.id} ${vars.title}`,
      vars.url ? `連結：${vars.url}` : '',
      `（請使用 TFS MCP 讀取工項 #${vars.id} 的內容；若無法讀取，請先告訴我，不要自行猜測工項內容。）`
    ].filter(Boolean);
    chat = [prompt, '', ...tail].join('\n');
    terminal = [singleLine(terminalPrompt), ...tail.map(singleLine)].filter(Boolean).join(' ');
  } else {
    const lines = detailLines(item, brief, vars);
    const desc = vars.description;
    chat = [prompt, '', '---', head, ...lines.map((l) => `- ${l}`)].join('\n');
    if (desc) chat += `\n\n說明：\n${desc}`;
    terminal = [singleLine(terminalPrompt), head, ...lines, terminalDesc ? `說明：${singleLine(terminalDesc).slice(0, 1500)}` : ''].filter(Boolean).join('；');
  }
  if (brief.images?.length && (sendMode === 'full' || usesVariable(template, 'description'))) {
    chat += '\n\n> 圖片保留來源與位置，尚未附加圖片檔。TFS 圖片通常需要登入；若無法讀取，請回報並由使用者補上圖片，勿猜測圖片內容。';
  }
  return {
    prompt,
    chat: limitMarkdown(chat, CHAT_MAX),
    terminal: terminal.slice(0, TERMINAL_MAX),
    unknown: unknownVariables(template)
  };
}

/** 是否需要向 TFS 讀取描述與上層路徑 */
export function needsBrief(template, sendMode) {
  return sendMode !== 'mcp' || usesVariable(template, 'description');
}

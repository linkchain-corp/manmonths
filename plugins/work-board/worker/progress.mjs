// 一行進度文字：執行中看目前使用的工具，其餘看最後回覆。
const oneLine = (v, max = 140) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
};
export const plain = (v) => String(v ?? '')
  .replace(/^\s*\|.*$/gm, '').replace(/^\s*(#{1,6}|[-*]|\d+\.)\s+/gm, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|`/g, '').trim();

const fileName = (v) => /^[^\n{}]{1,400}$/.test(v) ? v.split(/[\\/]/).pop().trim() : '';
const TOOLS = [
  [/^(bash|powershell|shell|exec|run_command|local_shell)/i, () => '執行指令'],
  [/^(multi)?edit|^write|apply_patch|replace|^notebookedit/i, (f) => `編輯 ${f || '檔案'}`],
  [/^read|view_file/i, (f) => `讀取 ${f || '檔案'}`],
  [/web|browser|fetch/i, () => '查網頁資料'],
  [/grep|glob|search|find/i, () => '搜尋程式碼'],
  [/^(agent|task)$/i, () => '指派子 Agent']
];
export function toolText(name, input) {
  if (!name) return '';
  const hit = TOOLS.find(([re]) => re.test(name));
  return hit ? hit[1](fileName(String(input ?? ''))) : `使用 ${oneLine(name, 40)}`;
}

export function progressOf(agent, status) {
  const reply = plain(agent.lastAssistantMessage);
  const prompt = oneLine(agent.prompt);
  if (status === 'run') {
    const tool = toolText(agent.toolName, agent.toolInput);
    return tool ? `正在${tool}` : prompt ? `正在處理：${prompt}` : '正在處理';
  }
  if (status === 'wait') {
    if (/ask|question|input/i.test(agent.toolName || '')) {
      const q = /"question"\s*:\s*"((?:[^"\\]|\\.)+)"/.exec(String(agent.toolInput || ''))?.[1];
      return q ? oneLine(q.replace(/\\n/g, ' ').replace(/\\(.)/g, '$1')) : '有問題要問你';
    }
    const tool = toolText(agent.toolName, agent.toolInput);
    return tool ? `等你核准：${tool}` : '等你回答或核准';
  }
  const first = reply.split('\n').find((l) => l.trim()) || '';
  return oneLine(/^.{4,}?[。！？!?]/.exec(first)?.[0].replace(/。$/, '') || first) || (prompt ? `已完成：${prompt}` : '');
}

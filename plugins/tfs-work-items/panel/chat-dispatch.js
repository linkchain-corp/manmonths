/* 工項詳情底部的「傳送至聊天」（v1.8.0）。
 *
 * 傳送對象依 Worker 回報的 Orca 能力顯示（chat.capabilities）；不支援的選項停用並說明原因。
 *   開新的聊天          預設保留草稿；設定開啟自動送出後才透過 Orca CLI 派送
 *   開新的 Claude／Codex CLI  Host API 開新終端機，內容只放進輸入框（沿用 v1.7）
 *   傳送至既有聊天      聊天預設保留草稿，啟用後才 agent send；終端機 Agent 只放進輸入框
 * 專案保護：
 *   - 開啟工項時重新解析對應（chat.resolveTarget），切換工項就清除上一筆的對象選擇
 *   - 送出時帶工項編號與預期的 Orca 專案；Worker 再確認一次，不同就拒絕
 *   - 結果回來時若已切換到其他工項，只以橫幅通知，不改動目前工項的派送區
 * 防重複：同一工項傳送中時停用按鈕；每次點擊帶唯一的 requestId，Worker 端另有防重複。
 *
 * v1.8.0：任務類型（一般聊天、功能開發…）、傳送模式（完整內容／MCP 精簡）與 Prompt。
 *   - 任務與傳送模式記在 Worker（chat.prefs.set），下次開啟沿用。
 *   - 「Prompt」可展開：臨時修改這次的範本（只對目前工項有效，切換工項或任務即還原），並預覽實際送出的內容。
 *     預覽由 Worker 的 chat.preview 產生，與送出時使用同一個組合函式。
 */
(function () {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MODE_HINT = {
    'new-chat': '建立聊天後由 Orca 直接送出工項內容',
    'new-cli': '開新的終端機；內容只放進輸入框，由你確認後按 Enter',
    chat: '聊天會直接收到內容；聊天忙碌時排在目前回合之後',
    terminal: '內容只放進輸入框，不會自動送出，由你確認後按 Enter'
  };
  const STATE_LABEL = { waiting: '等待輸入', done: '已完成', working: '執行中', blocked: '待確認' };
  const SOURCE_LABEL = { dispatch: '依派送對應', link: '依 Orca 專案關聯', manual: '手動選擇' };

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }
  function icon(name, cls) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', `ic${cls ? ` ${cls}` : ''}`);
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.appendChild(use);
    return svg;
  }
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`);
  const relTime = (ms) => {
    if (!ms) return '';
    const d = Math.max(0, Date.now() - ms) / 60000;
    if (d < 1) return '剛剛';
    if (d < 60) return `${Math.floor(d)} 分鐘前`;
    if (d < 1440) return `${Math.floor(d / 60)} 小時前`;
    return `${Math.floor(d / 1440)} 天前`;
  };

  function create(opts) {
    const { root, callWorker, payloadOf, showBanner, openSettings, getItem } = opts;
    // 送出時使用最新的工項內容（例如說明已載入），但只限同一筆工項
    const latest = (item) => { const cur = getItem?.(); return cur && cur.id === item.id ? cur : item; };
    const S = {
      item: null, seq: 0, caps: null, capsLoading: null,
      target: null, sel: null,         // 新聊天／新 CLI 的專案與工作區
      chats: null, chatsLoading: false, chatSel: null, scope: 'project', query: '',
      mode: '', agent: '', busy: new Set(), allowCross: false, popOpen: '',
      task: '', sendMode: '', promptDraft: null, promptOpen: false, preview: null, previewSeq: 0
    };

    // ---------------------------------------------------------------- DOM
    root.textContent = '';
    root.classList.add('cd');
    root.setAttribute('aria-label', '傳送至聊天');
    const head = el('div', 'cd-head');
    const title = el('h3', 'section-title');
    title.append(icon('send'), document.createTextNode('傳送至聊天'));
    const btnRefresh = el('button', 'btn btn-icon btn-sm btn-ghost cd-refresh');
    btnRefresh.type = 'button';
    btnRefresh.title = '重新偵測 Orca 的聊天功能、專案與聊天清單';
    btnRefresh.setAttribute('aria-label', '重新偵測');
    btnRefresh.appendChild(icon('refresh'));
    head.append(title, btnRefresh);

    const row = el('div', 'cd-row');
    const modeSel = el('select', 'control cd-mode');
    modeSel.setAttribute('aria-label', '傳送方式');
    const agentSel = el('select', 'control cd-agent');
    agentSel.setAttribute('aria-label', '聊天使用的 Agent');
    const btnSend = el('button', 'btn btn-primary cd-send');
    btnSend.type = 'button';
    const sendLabel = el('span', '', '傳送');
    btnSend.append(icon('send'), sendLabel);
    row.append(modeSel, agentSel, btnSend);

    const targetBtn = el('button', 'cd-target');
    targetBtn.type = 'button';
    targetBtn.setAttribute('aria-haspopup', 'dialog');
    targetBtn.setAttribute('aria-expanded', 'false');
    const targetIc = el('span', 'cd-target-ic');
    const targetMain = el('span', 'cd-target-main');
    const targetSrc = el('span', 'cd-target-src');
    targetBtn.append(targetIc, targetMain, targetSrc, icon('chevron-down', 'cd-chev'));

    const crossWrap = el('label', 'check cd-cross hidden');
    const crossBox = el('input');
    crossBox.type = 'checkbox';
    const crossText = el('span', '', '允許傳送到其他專案');
    crossWrap.append(crossBox, crossText);

    // 任務、傳送模式、Prompt（可展開）
    const taskRow = el('div', 'cd-row cd-task-row');
    const taskSel = el('select', 'control cd-task');
    taskSel.setAttribute('aria-label', 'AI 任務類型');
    taskSel.title = 'AI 任務類型（可在設定頁修改各任務的 Prompt）';
    const modeSeg = el('div', 'seg cd-sendmode');
    modeSeg.setAttribute('role', 'group');
    modeSeg.setAttribute('aria-label', '工項傳送模式');
    const btnPrompt = el('button', 'btn btn-sm btn-ghost cd-prompt-toggle');
    btnPrompt.type = 'button';
    btnPrompt.setAttribute('aria-expanded', 'false');
    btnPrompt.title = '預覽或臨時修改這次的 Prompt';
    const promptLabel = el('span', '', 'Prompt');
    const promptDot = el('span', 'cd-dot hidden');
    promptDot.title = '已臨時修改';
    btnPrompt.append(icon('chevron-right', 'cd-chev'), promptLabel, promptDot);
    taskRow.append(taskSel, modeSeg, btnPrompt);

    const promptBox = el('div', 'cd-prompt hidden');
    promptBox.id = `cd-prompt-${Math.random().toString(36).slice(2, 8)}`;
    btnPrompt.setAttribute('aria-controls', promptBox.id);
    const promptInput = el('textarea', 'control cd-prompt-input');
    promptInput.rows = 3;
    promptInput.spellcheck = false;
    promptInput.setAttribute('aria-label', '這次傳送的 Prompt（臨時修改，不影響範本）');
    const promptTools = el('div', 'cd-prompt-tools');
    const promptNote = el('span', 'cd-prompt-note hint');
    const btnPromptReset = el('button', 'btn btn-sm btn-ghost', '還原範本');
    btnPromptReset.type = 'button';
    btnPromptReset.title = '放棄臨時修改，改回設定頁的範本';
    promptTools.append(promptNote, el('span', 'cd-grow'), btnPromptReset);
    const previewHead = el('div', 'cd-preview-head');
    const previewTitle = el('span', 'cd-label', '實際傳送內容');
    const previewMeta = el('span', 'cd-preview-meta hint');
    previewHead.append(previewTitle, previewMeta);
    const previewBody = el('pre', 'cd-preview');
    previewBody.setAttribute('aria-live', 'polite');
    promptBox.append(promptInput, promptTools, previewHead, previewBody);

    const mcpNote = el('div', 'cd-mcp-note hidden');
    mcpNote.append(icon('info'), el('span', '', 'MCP 精簡模式需要 Agent 已安裝 TFS MCP；未安裝請改用「完整內容」。'));

    const status = el('div', 'cd-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');

    const pop = el('div', 'cd-pop hidden');
    pop.setAttribute('role', 'dialog');
    const draftBox = el('div', 'field hidden');
    const draftInput = el('textarea', 'control');
    draftInput.rows = 8;
    draftInput.spellcheck = false;
    draftInput.setAttribute('aria-label', '待確認的聊天草稿');
    const copyDraft = el('button', 'btn btn-sm', '複製草稿');
    copyDraft.type = 'button';
    copyDraft.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(draftInput.value);
        setStatus('ok', '草稿已複製，請貼到聊天輸入框，確認後再送出。');
      } catch {
        draftInput.focus();
        draftInput.select();
        setStatus('warn', '請按 Ctrl+C 複製草稿，再貼到聊天輸入框。');
      }
    });
    draftBox.append(el('span', 'label', '聊天草稿（Markdown，尚未送出）'), draftInput, copyDraft);
    root.append(head, row, targetBtn, taskRow, mcpNote, promptBox, crossWrap, draftBox, status, pop);

    // ---------------------------------------------------------------- 狀態顯示
    function setStatus(kind, text) {
      status.className = `cd-status${kind ? ` is-${kind}` : ''}`;
      status.textContent = '';
      if (kind === 'busy') status.appendChild(el('span', 'spinner cd-spin'));
      else if (kind === 'ok') status.appendChild(icon('success'));
      else if (kind === 'error') status.appendChild(icon('alert'));
      else if (kind === 'warn') status.appendChild(icon('alert'));
      status.appendChild(el('span', 'cd-status-text', text));
    }
    const modeKind = () => (S.mode === 'existing' ? (S.chatSel?.kind === 'terminal' ? 'terminal' : 'chat') : S.mode.startsWith('new-cli') ? 'new-cli' : S.mode);
    const draftOnly = () => S.caps?.autoSubmit !== true && ['new-chat', 'chat'].includes(modeKind());
    const modeHint = () => draftOnly() ? '產生草稿供你確認與複製；目前 Orca 尚不支援直接填入聊天輸入框。可在外掛設定開啟自動送出。' : MODE_HINT[modeKind()] || '';
    function idleStatus() {
      const opt = currentOption();
      if (!S.caps) setStatus('', '偵測 Orca 聊天功能中…');
      else if (!opt || !opt.available) setStatus('warn', opt?.reason || '目前沒有可用的傳送方式。');
      else setStatus('', modeHint());
    }

    function optionKey(o) { return o.kind === 'new-cli' ? `new-cli:${o.agent}` : o.kind; }
    function currentOption() { return (S.caps?.options || []).find((o) => optionKey(o) === S.mode) || null; }

    function renderModes() {
      modeSel.textContent = '';
      for (const o of S.caps?.options || []) {
        const op = el('option', '', o.available ? o.label : `${o.label}（無法使用）`);
        op.value = optionKey(o);
        op.disabled = !o.available;
        if (!o.available && o.reason) op.title = o.reason;
        modeSel.appendChild(op);
      }
      if (!S.caps) {
        const op = el('option', '', '偵測中…');
        op.value = '';
        modeSel.appendChild(op);
      }
      modeSel.value = S.mode;
      agentSel.textContent = '';
      for (const a of S.caps?.chatAgents || []) {
        const op = el('option', '', a.name || a.id);
        op.value = a.id;
        agentSel.appendChild(op);
      }
      if (S.agent) agentSel.value = S.agent;
    }

    function tasks() { return S.caps?.tasks || []; }
    function currentTask() { return tasks().find((t) => t.id === S.task) || null; }
    function chooseTaskAndMode() {
      const p = S.caps?.prefs || {};
      const ids = tasks().map((t) => t.id);
      S.task = ids.includes(S.task) ? S.task : ids.includes(p.task) ? p.task : (S.caps?.defaultTask && ids.includes(S.caps.defaultTask) ? S.caps.defaultTask : ids[0] || '');
      const modes = (S.caps?.sendModes || []).map((m) => m.id);
      S.sendMode = modes.includes(S.sendMode) ? S.sendMode : modes.includes(p.sendMode) ? p.sendMode : (S.caps?.defaultSendMode || modes[0] || '');
    }
    const promptText = () => (S.promptDraft !== null ? S.promptDraft : currentTask()?.template || '');
    const promptEdited = () => S.promptDraft !== null && S.promptDraft !== (currentTask()?.template || '');
    const isTerminalSurface = () => ['new-cli', 'terminal'].includes(modeKind());

    function renderTaskRow() {
      if (taskSel.options.length !== tasks().length || [...taskSel.options].some((o, i) => o.value !== tasks()[i].id)) {
        taskSel.textContent = '';
        for (const t of tasks()) {
          const op = el('option', '', t.label);
          op.value = t.id;
          taskSel.appendChild(op);
        }
      }
      taskSel.value = S.task;
      taskSel.disabled = !tasks().length;
      if (modeSeg.childElementCount !== (S.caps?.sendModes || []).length) {
        modeSeg.textContent = '';
        for (const m of S.caps?.sendModes || []) {
          const b = el('button', '', m.label);
          b.type = 'button';
          b.dataset.mode = m.id;
          b.title = m.hint || '';
          modeSeg.appendChild(b);
        }
      }
      for (const b of modeSeg.querySelectorAll('button')) {
        const on = b.dataset.mode === S.sendMode;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', String(on));
      }
      mcpNote.classList.toggle('hidden', S.sendMode !== 'mcp');
      const edited = promptEdited();
      promptDot.classList.toggle('hidden', !edited);
      btnPrompt.setAttribute('aria-expanded', String(S.promptOpen));
      btnPrompt.classList.toggle('is-open', S.promptOpen);
      btnPrompt.classList.toggle('is-edited', edited);
      promptBox.classList.toggle('hidden', !S.promptOpen);
      if (S.promptOpen) {
        if (document.activeElement !== promptInput && promptInput.value !== promptText()) promptInput.value = promptText();
        btnPromptReset.disabled = !edited;
        promptNote.textContent = edited ? '已臨時修改（只用於這次傳送，不影響範本）' : `使用「${currentTask()?.label || ''}」範本${currentTask() && !currentTask().isDefault ? '（已自訂）' : ''}`;
        promptNote.classList.toggle('is-edited', edited);
      }
    }

    // ---------------------------------------------------------------- 預覽
    let previewTimer = 0;
    function schedulePreview(delay = 250) {
      clearTimeout(previewTimer);
      if (!S.promptOpen || !S.item) return;
      previewTimer = setTimeout(loadPreview, delay);
    }
    async function loadPreview() {
      if (!S.promptOpen || !S.item || !S.caps?.tasks) return;
      const seq = ++S.previewSeq;
      const itemSeq = S.seq;
      const text = promptText();
      previewMeta.textContent = '更新中…';
      previewBody.classList.add('is-loading');
      if (!text.trim()) {
        previewBody.classList.remove('is-loading');
        previewBody.textContent = '';
        previewMeta.textContent = 'Prompt 不可空白';
        return;
      }
      try {
        const r = await callWorker('chat.preview', {
          item: payloadOf(latest(S.item)), task: S.task, sendMode: S.sendMode,
          ...(S.promptDraft !== null ? { promptTemplate: S.promptDraft } : {})
        });
        if (seq !== S.previewSeq || itemSeq !== S.seq) return;
        S.preview = r;
        const body = isTerminalSurface() ? r.terminal : r.chat;
        previewBody.textContent = body;
        const parts = [`${Array.from(body).length} 字`, isTerminalSurface() ? '終端機：單行、只放進輸入框' : '聊天：多行'];
        if (r.unknown?.length) parts.push(`不認得的變數：${r.unknown.map((k) => `{${k}}`).join('、')}（會原樣送出）`);
        previewMeta.textContent = parts.join(' · ');
        previewMeta.classList.toggle('is-warn', Boolean(r.unknown?.length));
      } catch (e) {
        if (seq !== S.previewSeq) return;
        previewBody.textContent = '';
        previewMeta.textContent = `無法產生預覽：${e.message || e}`;
        previewMeta.classList.add('is-warn');
      } finally {
        if (seq === S.previewSeq) previewBody.classList.remove('is-loading');
      }
    }

    function chooseInitialMode() {
      const p = S.caps?.prefs || {};
      const avail = (S.caps?.options || []).filter((o) => o.available).map(optionKey);
      const pref = p.kind === 'new-cli' ? `new-cli:${p.cliAgent || 'claude'}` : p.kind || '';
      S.mode = avail.includes(S.mode) ? S.mode : avail.includes(pref) ? pref : avail[0] || '';
      const agents = (S.caps?.chatAgents || []).map((a) => a.id);
      S.agent = agents.includes(S.agent) ? S.agent : agents.includes(p.chatAgent) ? p.chatAgent : (S.caps?.defaultAgent || agents[0] || '');
      chooseTaskAndMode();
    }

    function projectName(projectId) {
      return S.target?.projects?.find((p) => p.id === projectId)?.name || '';
    }
    function workspaceOf(id) { return S.target?.workspaces?.find((w) => w.id === id) || null; }
    function wsLabel(w) { return w ? `${w.name}${w.branch && w.branch !== w.name ? ` (${w.branch})` : ''}` : ''; }

    function crossNeeded() {
      if (S.mode !== 'existing' || !S.chatSel || !S.target?.mapping) return false;
      return S.chatSel.projectId !== S.target.mapping.projectId;
    }

    function render() {
      const opt = currentOption();
      renderModes();
      agentSel.classList.toggle('hidden', S.mode !== 'new-chat');
      root.classList.toggle('is-existing', S.mode === 'existing');
      // 對象
      targetIc.textContent = '';
      targetBtn.classList.remove('is-warn', 'is-empty');
      targetSrc.textContent = '';
      if (S.mode === 'existing') {
        targetIc.appendChild(icon('comment'));
        if (S.chatSel) {
          targetMain.textContent = S.chatSel.title;
          targetSrc.textContent = `${S.chatSel.typeLabel}${S.chatSel.projectName ? ` · ${S.chatSel.projectName}` : S.chatSel.folder ? ' · 資料夾工作區' : ''}`;
          targetBtn.title = `${S.chatSel.title}\n${S.chatSel.typeLabel} · ${S.chatSel.projectName || '資料夾工作區'} › ${S.chatSel.workspace}`;
        } else {
          targetMain.textContent = S.chatsLoading ? '讀取聊天清單中…' : '選擇聊天…';
          targetBtn.classList.add('is-empty');
          targetBtn.title = '搜尋並選擇要傳送的聊天';
        }
      } else {
        targetIc.appendChild(icon('folder'));
        const w = S.sel?.workspaceId ? workspaceOf(S.sel.workspaceId) : null;
        if (!S.target) {
          targetMain.textContent = '解析 Orca 專案中…';
          targetBtn.classList.add('is-empty');
        } else if (w) {
          targetMain.textContent = `${projectName(S.sel.projectId) || w.name} › ${wsLabel(w)}`;
          const differs = S.target.mapping && S.sel.projectId !== S.target.mapping.projectId;
          targetSrc.textContent = differs ? '與對應不同' : (SOURCE_LABEL[S.sel.source] || '');
          if (differs) targetBtn.classList.add('is-warn');
          targetBtn.title = `Orca 專案：${projectName(S.sel.projectId)}\n工作區：${wsLabel(w)}${S.target.tfsProject ? `\nTFS 專案：${S.target.tfsProject}` : ''}`;
        } else {
          targetBtn.classList.add('is-warn');
          targetMain.textContent = S.target.state === 'invalid' ? `對應的 Orca 專案「${S.target.saved?.name || ''}」已不存在，請重新選擇`
            : S.target.state === 'ambiguous' ? '有多個 Orca 專案關聯到這個 TFS 專案，請選擇'
              : S.sel?.projectId ? '這個 Orca 專案沒有工作區，請選擇其他專案' : '選擇 Orca 專案與工作區';
          targetBtn.title = S.target.tfsProject ? `TFS 專案「${S.target.tfsProject}」尚未對應 Orca 專案` : '';
        }
      }
      targetBtn.disabled = !opt?.available;
      // 跨專案
      const cross = crossNeeded();
      crossWrap.classList.toggle('hidden', !cross);
      if (cross) crossText.textContent = `允許傳送到其他專案（這個聊天屬於「${S.chatSel.projectName || '資料夾工作區'}」，工項對應「${S.target.mapping.name}」）`;
      if (!cross) { S.allowCross = false; crossBox.checked = false; }
      renderTaskRow();
      // 按鈕
      const busy = S.item && S.busy.has(S.item.id);
      const promptOk = !tasks().length || Boolean(promptText().trim());
      const ready = promptOk && Boolean(opt?.available) && (S.mode === 'existing' ? Boolean(S.chatSel) && (!cross || S.allowCross) : Boolean(S.sel?.workspaceId) && (S.mode !== 'new-chat' || Boolean(S.agent)));
      btnSend.disabled = !S.item || busy || !ready;
      btnSend.classList.toggle('is-loading', Boolean(busy));
      sendLabel.textContent = busy ? '傳送中…' : '傳送';
      btnSend.title = modeHint();
      if (!busy && draftOnly()) sendLabel.textContent = '準備草稿';
    }

    // ---------------------------------------------------------------- 資料載入
    async function loadCaps(force = false) {
      if (S.capsLoading && !force) return S.capsLoading;
      btnRefresh.classList.add('is-loading');
      const p = callWorker('chat.capabilities', { force }).then((caps) => {
        S.caps = caps;
        chooseInitialMode();
        S.scope = caps.prefs?.existingScope || S.scope;
      }).catch((e) => {
        S.caps = { options: [], chatAgents: [], prefs: {} };
        setStatus('error', `無法偵測 Orca 聊天功能：${e.message || e}`);
      }).finally(() => { btnRefresh.classList.remove('is-loading'); });
      S.capsLoading = p;
      await p;
      render();
      if (!status.classList.contains('is-error')) idleStatus();
      return p;
    }

    async function loadTarget(item, seq) {
      try {
        const t = await callWorker('chat.resolveTarget', { item: payloadOf(item) });
        if (seq !== S.seq) return; // 已切換到其他工項
        S.target = t;
        const ws = t.suggestedWorkspaceId ? t.workspaces.find((w) => w.id === t.suggestedWorkspaceId) : null;
        S.sel = t.mapping && ws
          ? { projectId: t.mapping.projectId, hostId: t.mapping.hostId, workspaceId: ws.id, source: t.mapping.source, remember: false }
          : { projectId: t.mapping?.projectId || '', hostId: t.mapping?.hostId ?? null, workspaceId: '', source: 'manual', remember: true };
      } catch (e) {
        if (seq !== S.seq) return;
        S.target = { state: 'none', projects: [], workspaces: [], mapping: null, tfsProject: item.projectName || '' };
        S.sel = { projectId: '', hostId: null, workspaceId: '', source: 'manual', remember: true };
        setStatus('error', `無法讀取 Orca 專案：${e.message || e}`);
      }
      if (S.mode === 'existing') autoPickChat();
      render();
    }

    async function loadChats(force = false) {
      S.chatsLoading = true;
      render();
      if (S.popOpen === 'chat') renderChatPop();
      try {
        const r = await callWorker('chat.listExisting', { force });
        S.chats = r;
        if (S.chatSel) S.chatSel = r.chats.find((c) => c.key === S.chatSel.key) || null;
        if (r.warnings?.length) setStatus('warn', r.warnings.join('；'));
      } catch (e) {
        S.chats = { chats: [], warnings: [String(e.message || e)] };
        setStatus('error', `無法讀取聊天清單：${e.message || e}`);
      } finally {
        S.chatsLoading = false;
      }
      autoPickChat();
      render();
      if (S.popOpen === 'chat') renderChatPop();
    }

    // 只在對應的 Orca 專案內自動選最近的聊天（不會自動選到其他專案）
    function autoPickChat() {
      if (S.chatSel || !S.chats || !S.target?.mapping) return;
      const same = S.chats.chats.filter((c) => c.projectId === S.target.mapping.projectId);
      S.chatSel = same.find((c) => c.kind === 'chat') || same[0] || null; // 優先選聊天，其次終端機 Agent
    }

    // ---------------------------------------------------------------- 浮動選單
    function closePop() {
      if (!S.popOpen) return;
      S.popOpen = '';
      pop.classList.add('hidden');
      pop.textContent = '';
      targetBtn.setAttribute('aria-expanded', 'false');
    }
    function openPop(kind) {
      S.popOpen = kind;
      pop.classList.remove('hidden');
      targetBtn.setAttribute('aria-expanded', 'true');
      if (kind === 'chat') renderChatPop(true);
      else renderWsPop();
    }

    function renderWsPop() {
      pop.textContent = '';
      pop.setAttribute('aria-label', '選擇 Orca 專案與工作區');
      const t = S.target || { projects: [], workspaces: [] };
      const draft = { ...S.sel };
      const head2 = el('div', 'cd-pop-head');
      head2.append(el('strong', '', '傳送到哪個 Orca 工作區'));
      if (t.tfsProject) head2.append(el('span', 'hint', `TFS 專案：${t.tfsProject}`));
      const f1 = el('label', 'cd-field');
      f1.append(el('span', 'cd-label', 'Orca 專案'));
      const pSel = el('select', 'control');
      const ph = el('option', '', '請選擇 Orca 專案');
      ph.value = '';
      pSel.appendChild(ph);
      const cands = new Set((t.candidates || []).map((c) => c.projectId));
      const ordered = t.projects.slice().sort((a, b) => (cands.has(b.id) - cands.has(a.id)) || a.name.localeCompare(b.name, 'zh-Hant'));
      for (const p of ordered) {
        const op = el('option', '', `${p.name}${cands.has(p.id) ? '（已關聯）' : ''}${t.mapping?.projectId === p.id ? '（目前對應）' : ''}`);
        op.value = `${p.hostId || ''}|${p.id}`;
        pSel.appendChild(op);
      }
      pSel.value = draft.projectId ? `${draft.hostId || ''}|${draft.projectId}` : '';
      f1.appendChild(pSel);
      const f2 = el('label', 'cd-field');
      f2.append(el('span', 'cd-label', '工作區'));
      const wSel = el('select', 'control');
      f2.appendChild(wSel);
      const rem = el('label', 'check cd-remember');
      const remBox = el('input');
      remBox.type = 'checkbox';
      const remText = el('span');
      rem.append(remBox, remText);
      const fillWs = () => {
        wSel.textContent = '';
        const list = t.workspaces.filter((w) => w.projectId === draft.projectId && (w.hostId ?? null) === (draft.hostId ?? null));
        const list2 = list.length ? list : t.workspaces.filter((w) => w.projectId === draft.projectId);
        list2.sort((a, b) => (b.id === t.focusedWorkspaceId) - (a.id === t.focusedWorkspaceId) || (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
        if (!list2.length) {
          const op = el('option', '', draft.projectId ? '這個專案沒有工作區' : '請先選擇 Orca 專案');
          op.value = '';
          wSel.appendChild(op);
          wSel.disabled = true;
        } else {
          wSel.disabled = false;
          for (const w of list2) {
            const op = el('option', '', `${wsLabel(w)}${w.id === t.focusedWorkspaceId ? '（目前）' : ''}`);
            op.value = w.id;
            wSel.appendChild(op);
          }
        }
        if (!list2.some((w) => w.id === draft.workspaceId)) draft.workspaceId = list2[0]?.id || '';
        wSel.value = draft.workspaceId;
        const same = t.mapping && t.mapping.projectId === draft.projectId && t.mapping.source === 'dispatch';
        rem.classList.toggle('hidden', !t.tfsProject || !draft.projectId || same);
        remText.textContent = `記住：TFS 專案「${t.tfsProject}」以後傳送到這個 Orca 專案`;
        remBox.checked = draft.remember !== false && !(t.mapping && t.mapping.projectId === draft.projectId);
        apply.disabled = !draft.workspaceId;
      };
      pSel.addEventListener('change', () => {
        const [hostId, ...rest] = pSel.value.split('|');
        draft.projectId = rest.join('|');
        draft.hostId = hostId || null;
        draft.workspaceId = '';
        draft.remember = true;
        fillWs();
      });
      wSel.addEventListener('change', () => { draft.workspaceId = wSel.value; apply.disabled = !draft.workspaceId; });
      remBox.addEventListener('change', () => { draft.remember = remBox.checked; });
      const acts = el('div', 'cd-pop-actions');
      const manage = el('button', 'btn btn-sm btn-ghost', '管理對應…');
      manage.type = 'button';
      manage.addEventListener('click', () => { closePop(); openSettings?.(); });
      const cancel = el('button', 'btn btn-sm', '取消');
      cancel.type = 'button';
      cancel.addEventListener('click', () => { closePop(); targetBtn.focus(); });
      const apply = el('button', 'btn btn-sm btn-primary', '套用');
      apply.type = 'button';
      apply.addEventListener('click', () => {
        const changed = draft.projectId !== S.sel?.projectId || draft.workspaceId !== S.sel?.workspaceId;
        S.sel = { ...draft, remember: !rem.classList.contains('hidden') && remBox.checked, source: t.mapping && t.mapping.projectId === draft.projectId && !changed ? S.sel.source : (t.mapping && t.mapping.projectId === draft.projectId ? t.mapping.source : 'manual') };
        closePop();
        render();
        targetBtn.focus();
      });
      acts.append(manage, el('span', 'cd-grow'), cancel, apply);
      pop.append(head2, f1, f2, rem, acts);
      fillWs();
      (draft.projectId ? wSel : pSel).focus();
    }

    function renderChatPop(focusSearch = false) {
      pop.textContent = '';
      pop.setAttribute('aria-label', '選擇既有聊天');
      const top = el('div', 'cd-pop-search');
      const box = el('input', 'control');
      box.type = 'search';
      box.placeholder = '搜尋聊天名稱、專案或工作區';
      box.setAttribute('aria-label', '搜尋聊天');
      box.value = S.query;
      const seg = el('div', 'seg cd-scope');
      seg.setAttribute('role', 'group');
      seg.setAttribute('aria-label', '範圍');
      const mapped = S.target?.mapping;
      for (const [v, label] of [['project', mapped ? `此專案（${mapped.name}）` : '此專案'], ['all', '全部專案']]) {
        const b = el('button', S.scope === v ? 'active' : '', label);
        b.type = 'button';
        b.setAttribute('aria-pressed', String(S.scope === v));
        b.disabled = v === 'project' && !mapped;
        b.addEventListener('click', () => {
          S.scope = v;
          callWorker('chat.prefs.set', { existingScope: v }).catch(() => {});
          renderChatPop();
        });
        seg.appendChild(b);
      }
      const reload = el('button', 'btn btn-icon btn-sm');
      reload.type = 'button';
      reload.title = '重新讀取聊天清單';
      reload.setAttribute('aria-label', '重新讀取聊天清單');
      reload.appendChild(icon('refresh'));
      if (S.chatsLoading) reload.classList.add('is-loading');
      reload.addEventListener('click', () => loadChats(true));
      const line1 = el('div', 'cd-pop-line');
      line1.append(box, reload);
      top.append(line1, seg);
      const list = el('div', 'cd-list');
      list.setAttribute('role', 'listbox');
      const fill = () => {
        list.textContent = '';
        if (!S.chats) { list.appendChild(el('div', 'cd-empty', '讀取聊天清單中…')); return; }
        const q = S.query.trim().toLowerCase();
        const scoped = S.chats.chats.filter((c) => S.scope === 'all' || !mapped || c.projectId === mapped.projectId);
        const rows = scoped.filter((c) => !q || `${c.title} ${c.projectName} ${c.workspace} ${c.typeLabel}`.toLowerCase().includes(q));
        if (!rows.length) {
          list.appendChild(el('div', 'cd-empty', q ? '沒有符合的聊天' : S.scope === 'project' && mapped ? `「${mapped.name}」沒有開啟中的聊天，可切換到「全部專案」或開新的聊天` : '沒有開啟中的聊天'));
          return;
        }
        for (const c of rows.slice(0, 200)) {
          const it = el('button', `cd-item${S.chatSel?.key === c.key ? ' is-selected' : ''}`);
          it.type = 'button';
          it.setAttribute('role', 'option');
          it.setAttribute('aria-selected', String(S.chatSel?.key === c.key));
          const l1 = el('div', 'cd-item-title');
          l1.append(icon(c.kind === 'chat' ? 'comment' : 'item'), el('span', 'cd-item-name', c.title));
          if (c.state) l1.append(el('span', `cd-state is-${c.state}`, STATE_LABEL[c.state] || c.state));
          const l2 = el('div', 'cd-item-meta');
          l2.append(el('span', `cd-type is-${c.kind}`, c.typeLabel));
          const where = `${c.projectName || (c.folder ? '資料夾工作區' : '')}${c.workspace ? ` › ${c.workspace}` : ''}`;
          l2.append(el('span', `cd-where${mapped && c.projectId !== mapped.projectId ? ' is-other' : ''}`, where));
          if (c.updatedAt) l2.append(el('span', 'cd-time', relTime(c.updatedAt)));
          it.title = `${c.title}\n${c.typeLabel} · ${where}`;
          it.append(l1, l2);
          it.addEventListener('click', () => { S.chatSel = c; closePop(); render(); idleStatus(); targetBtn.focus(); });
          list.appendChild(it);
        }
      };
      box.addEventListener('input', () => { S.query = box.value; fill(); });
      box.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown') { e.preventDefault(); list.querySelector('.cd-item')?.focus(); }
      });
      list.addEventListener('keydown', (e) => {
        const items = [...list.querySelectorAll('.cd-item')];
        const i = items.indexOf(document.activeElement);
        if (e.key === 'ArrowDown' && i >= 0) { e.preventDefault(); items[Math.min(items.length - 1, i + 1)].focus(); }
        if (e.key === 'ArrowUp' && i >= 0) { e.preventDefault(); (i === 0 ? box : items[i - 1]).focus(); }
      });
      const foot = el('div', 'cd-pop-foot hint');
      foot.textContent = S.caps?.options?.find((o) => o.kind === 'existing')?.chats === false
        ? '這個 Orca 版本無法列出聊天，只列出終端機 Agent。'
        : S.caps?.autoSubmit === true ? '聊天由 Orca 直接送出；終端機 Agent 只放進輸入框。' : '聊天先保留草稿供確認與複製；終端機 Agent 只放進輸入框。';
      pop.append(top, list, foot);
      fill();
      if (focusSearch) box.focus();
    }

    // ---------------------------------------------------------------- 傳送
    async function send() {
      const item = S.item;
      if (!item || S.busy.has(item.id) || btnSend.disabled) return;
      const opt = currentOption();
      if (!opt?.available) return;
      let target;
      let expected = null;
      if (S.mode === 'existing') {
        const c = S.chatSel;
        target = c.kind === 'chat' ? { kind: 'existing-chat', sessionId: c.sessionId } : { kind: 'existing-terminal', terminalId: c.terminalId };
        if (S.target?.mapping) expected = { projectId: S.target.mapping.projectId, hostId: S.target.mapping.hostId };
      } else {
        const w = workspaceOf(S.sel.workspaceId);
        target = S.mode === 'new-chat' ? { kind: 'new-chat', agent: S.agent, workspaceId: w.id } : { kind: 'new-cli', agent: opt.agent, workspaceId: w.id };
        if (S.target?.mapping) expected = { projectId: S.target.mapping.projectId, hostId: S.target.mapping.hostId };
      }
      // 使用者在選單中明確選了與對應不同的專案：視為刻意的跨專案傳送
      const manualOther = S.mode !== 'existing' && S.target?.mapping && S.sel.projectId !== S.target.mapping.projectId;
      const input = {
        requestId: uuid(),
        item: payloadOf(latest(item)),
        target,
        ...(S.task ? { task: S.task } : {}),
        ...(S.sendMode ? { sendMode: S.sendMode } : {}),
        ...(S.promptDraft !== null ? { promptTemplate: S.promptDraft } : {}),
        expectedProjectId: expected?.projectId || '',
        expectedHostId: expected?.hostId ?? null,
        allowCrossProject: Boolean(manualOther || (S.mode === 'existing' && S.allowCross)),
        remember: S.mode !== 'existing' && Boolean(S.sel?.remember)
      };
      const seq = S.seq;
      S.busy.add(item.id);
      closePop();
      render();
      setStatus('busy', draftOnly() ? '準備聊天草稿中…' : S.mode === 'new-chat' ? '建立聊天並送出內容中…' : S.mode.startsWith('new-cli') ? '開啟 CLI 中，就緒後放入內容…' : '傳送中…');
      try {
        const r = await callWorker('chat.dispatch', input, { timeoutMs: 120000 });
        // Orca 只把固定幾種錯誤碼傳給面板；派送失敗的原因由 Worker 以結果回傳（v1.8.0 修正）
        if (r && r.ok === false && r.dispatchError) throw Object.assign(new Error(r.dispatchError.message || '傳送失敗'), { code: r.dispatchError.code, data: r.dispatchError.data });
        const msg = resultText(item, r);
        if (seq === S.seq) {
          draftBox.classList.toggle('hidden', typeof r.draft !== 'string');
          draftInput.value = r.draft || '';
          setStatus(r.warning ? 'warn' : 'ok', r.warning ? `${msg}（${r.warning}）` : msg);
          if (r.remembered) refreshTargetSilently(item, seq);
          if (S.mode === 'existing' || r.mode === 'new-chat') S.chats = null; // 清單已改變，下次開啟時重新讀取
        } else {
          showBanner(msg, r.warning ? 'warning' : 'success');
        }
        if (r.mode === 'new-chat' && S.caps?.prefs) S.caps.prefs = { ...S.caps.prefs, kind: 'new-chat', chatAgent: r.agent };
        if (r.mode === 'new-cli' && S.caps?.prefs) S.caps.prefs = { ...S.caps.prefs, kind: 'new-cli', cliAgent: r.agent };
        if (r.mode?.startsWith('existing') && S.caps?.prefs) S.caps.prefs = { ...S.caps.prefs, kind: 'existing' };
        if (S.caps?.prefs && r.task) S.caps.prefs = { ...S.caps.prefs, task: r.task, sendMode: r.sendMode };
      } catch (e) {
        const text = errorText(e);
        if (seq === S.seq) {
          setStatus('error', text);
          if (e.code === 'chat_gone' || e.code === 'terminal_gone') { S.chatSel = null; loadChats(true); }
          if (e.code === 'workspace_gone' || e.code === 'mapping_changed') loadTarget(item, seq);
        } else {
          showBanner(`#${item.id}：${text}`, 'error');
        }
      } finally {
        S.busy.delete(item.id);
        if (seq === S.seq) render();
      }
    }

    async function refreshTargetSilently(item, seq) {
      try {
        const t = await callWorker('chat.resolveTarget', { item: payloadOf(item) });
        if (seq === S.seq) { S.target = t; S.sel = { ...S.sel, source: t.mapping?.projectId === S.sel.projectId ? t.mapping.source : S.sel.source, remember: false }; render(); }
      } catch { /* 不影響已完成的傳送 */ }
    }

    function resultText(item, r) {
      const base = resultBase(item, r);
      const t = tasks().find((x) => x.id === r.task);
      const tag = [t && t.id !== S.caps?.defaultTask ? t.label : '', r.sendMode === 'mcp' ? 'MCP 精簡' : '', r.edited ? '臨時 Prompt' : ''].filter(Boolean).join('、');
      return tag ? `${base}（${tag}）` : base;
    }
    function resultBase(item, r) {
      if (typeof r.draft === 'string') return `#${item.id} 草稿已準備，尚未送出。請複製後貼到聊天輸入框，確認後再送出。`;
      const where = `${r.projectName && r.projectName !== r.workspaceName ? `${r.projectName} › ` : ''}${r.workspaceName || ''}`;
      const name = (S.caps?.agents || []).find((a) => a.id === r.agent)?.name || r.agent || '';
      if (r.mode === 'new-chat') {
        return r.surface === 'chat'
          ? `已在「${where}」開新的 ${name} 聊天，#${item.id} 已送出`
          : `已在「${where}」開啟 ${name}（${r.note || 'Orca 改以終端機開啟'}），#${item.id} 已送出`;
      }
      if (r.mode === 'new-cli') return `已在「${where}」開新的 ${name} CLI，#${item.id} 已放入輸入框，確認後請按 Enter`;
      if (r.mode === 'existing-chat') return `#${item.id} 已傳送到聊天「${r.chatTitle}」${r.queued ? '（聊天忙碌中，排在目前回合之後）' : ''}`;
      return `#${item.id} 已放入「${where}」終端機 Agent 的輸入框，確認後請按 Enter`;
    }

    function errorText(e) {
      const m = String(e?.message || e);
      if (e?.code === 'timeout') return '等待 Orca 回覆逾時。內容可能已送出，請先到 Orca 確認，避免重複傳送。';
      if (e?.code === 'cross_project') { crossWrap.classList.toggle('hidden', S.mode !== 'existing'); return m; }
      return m;
    }

    // ---------------------------------------------------------------- 事件
    modeSel.addEventListener('change', () => {
      S.mode = modeSel.value;
      closePop();
      if (S.mode === 'existing' && !S.chats && !S.chatsLoading) loadChats(false);
      render();
      idleStatus();
      schedulePreview(0); // 聊天（多行）與終端機（單行）內容不同
    });
    taskSel.addEventListener('change', () => {
      S.task = taskSel.value;
      S.promptDraft = null; // 換任務就改用該任務的範本
      callWorker('chat.prefs.set', { task: S.task }).catch(() => {});
      if (S.caps?.prefs) S.caps.prefs = { ...S.caps.prefs, task: S.task };
      render();
      schedulePreview(0);
    });
    modeSeg.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-mode]');
      if (!b || b.dataset.mode === S.sendMode) return;
      S.sendMode = b.dataset.mode;
      callWorker('chat.prefs.set', { sendMode: S.sendMode }).catch(() => {});
      if (S.caps?.prefs) S.caps.prefs = { ...S.caps.prefs, sendMode: S.sendMode };
      render();
      schedulePreview(0);
    });
    btnPrompt.addEventListener('click', () => {
      S.promptOpen = !S.promptOpen;
      render();
      if (S.promptOpen) { promptInput.value = promptText(); schedulePreview(0); }
    });
    promptInput.addEventListener('input', () => {
      S.promptDraft = promptInput.value;
      if (S.promptDraft === (currentTask()?.template || '')) S.promptDraft = null;
      render();
      schedulePreview();
    });
    promptInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); send(); }
    });
    btnPromptReset.addEventListener('click', () => {
      S.promptDraft = null;
      promptInput.value = promptText();
      render();
      schedulePreview(0);
      promptInput.focus();
    });
    agentSel.addEventListener('change', () => { S.agent = agentSel.value; render(); });
    targetBtn.addEventListener('click', () => {
      if (S.popOpen) { closePop(); return; }
      if (S.mode === 'existing') { if (!S.chats && !S.chatsLoading) loadChats(false); openPop('chat'); } else openPop('ws');
    });
    crossBox.addEventListener('change', () => { S.allowCross = crossBox.checked; render(); });
    btnSend.addEventListener('click', send);
    btnRefresh.addEventListener('click', async () => {
      closePop();
      await loadCaps(true);
      if (S.item) loadTarget(S.item, S.seq);
      if (S.mode === 'existing') loadChats(true);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && S.popOpen) { e.stopPropagation(); closePop(); targetBtn.focus(); }
    }, true);
    document.addEventListener('pointerdown', (e) => {
      if (S.popOpen && !pop.contains(e.target) && !targetBtn.contains(e.target)) closePop();
    }, true);

    // ---------------------------------------------------------------- 對外
    function setItem(item) {
      S.seq++;
      S.item = item ? { ...item } : null;
      S.target = null;
      S.sel = null;
      S.chatSel = null;
      S.allowCross = false;
      S.query = '';
      S.promptDraft = null; // 臨時修改只對當次工項有效
      S.preview = null;
      draftInput.value = '';
      draftBox.classList.add('hidden');
      previewBody.textContent = '';
      closePop();
      if (!S.item) { render(); return; }
      if (!S.caps) loadCaps(false);
      render();
      idleStatus();
      loadTarget(S.item, S.seq);
      if (S.mode === 'existing') loadChats(false);
      schedulePreview(0);
    }
    /** 同一工項的內容更新（例如說明載入完成）：只更新內容，不重設對象 */
    function updateItem(item) {
      if (S.item && item && item.id === S.item.id) { S.item = { ...item }; schedulePreview(); }
    }
    /** 設定頁儲存 Prompt 範本或預設傳送模式後：套用新的範本；預設模式變更時改用新的預設 */
    async function reloadSettings() {
      try {
        const st = await callWorker('chat.settings.get');
        const prevDefault = S.caps?.defaultSendMode;
        S.caps = { ...(S.caps || { options: [], chatAgents: [], prefs: {} }), ...st };
        if (st.defaultSendMode !== prevDefault) {
          S.sendMode = st.defaultSendMode;
          if (S.caps.prefs) S.caps.prefs = { ...S.caps.prefs, sendMode: st.defaultSendMode };
        }
        chooseTaskAndMode();
        render();
        idleStatus();
        schedulePreview(0);
      } catch { /* 下次開啟工項時再讀取 */ }
    }

    loadCaps(false);
    render();
    return { setItem, updateItem, reloadSettings, reload: () => btnRefresh.click(), get state() { return S; } };
  }

  // ---------------------------------------------------------------- 設定頁：聊天派送對應
  function createMappingSettings({ root, callWorker, getTfsProjects, getExpectedTfsUrl }) {
    const guard = () => (getExpectedTfsUrl ? { expectedTfsUrl: getExpectedTfsUrl() } : {});
    let data = null;
    let loading = false;
    async function load() {
      loading = true;
      render();
      try { data = await callWorker('chat.mapping.list'); } catch (e) { data = { rows: [], projects: [], error: String(e.message || e) }; }
      loading = false;
      render();
    }
    function projectSelect(value, onChange, placeholder) {
      const s = el('select', 'control');
      const ph = el('option', '', placeholder);
      ph.value = '';
      s.appendChild(ph);
      for (const p of (data?.projects || []).slice().sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'))) {
        const op = el('option', '', p.name);
        op.value = `${p.hostId || ''}|${p.id}`;
        s.appendChild(op);
      }
      s.value = value;
      if (onChange) s.addEventListener('change', () => onChange(s.value));
      return s;
    }
    const split = (v) => { const [hostId, ...rest] = String(v).split('|'); return { hostId: hostId || null, projectId: rest.join('|') }; };
    async function save(fn, btn) {
      if (btn) btn.disabled = true;
      try { data = await fn(); } catch (e) { data = { ...(data || {}), error: String(e.message || e) }; }
      render();
    }
    function render() {
      root.textContent = '';
      if (loading && !data) { root.appendChild(el('div', 'hint', '讀取中…')); return; }
      if (data?.supported === false) { root.appendChild(el('div', 'hint', '此 Orca 版本不支援讀取專案清單，無法設定派送對應。')); return; }
      if (data?.error) root.appendChild(el('div', 'cd-map-error', data.error));
      const list = el('div', 'cd-map-list');
      if (!data?.rows?.length) list.appendChild(el('div', 'hint', '尚未設定。未設定時會依「Orca 專案關聯」反查；仍無法判斷時，派送前會請你手動選擇。'));
      for (const r of data?.rows || []) {
        const row = el('div', `cd-map-row${r.valid ? '' : ' is-invalid'}`);
        const name = el('span', 'cd-map-tfs', r.tfsProject);
        name.title = r.tfsProject;
        const arrow = el('span', 'cd-map-arrow', '→');
        const sel = projectSelect(r.valid ? `${r.hostId || ''}|${r.projectId}` : '', (v) => { if (v) save(() => callWorker('chat.mapping.set', { tfsProject: r.tfsProject, ...split(v), ...guard() })); }, r.valid ? '請選擇' : `（已不存在：${r.projectName}）`);
        sel.setAttribute('aria-label', `${r.tfsProject} 對應的 Orca 專案`);
        const clear = el('button', 'btn btn-sm btn-ghost', '清除');
        clear.type = 'button';
        clear.title = `清除「${r.tfsProject}」的派送對應`;
        clear.addEventListener('click', () => save(() => callWorker('chat.mapping.clear', { tfsProject: r.tfsProject, ...guard() }), clear));
        row.append(name, arrow, sel, clear);
        list.appendChild(row);
      }
      root.appendChild(list);
      // 新增
      const add = el('div', 'cd-map-row cd-map-add');
      const tSel = el('select', 'control');
      const ph = el('option', '', '選擇 TFS 專案');
      ph.value = '';
      tSel.appendChild(ph);
      const used = new Set((data?.rows || []).map((r) => r.tfsProject.toLowerCase()));
      for (const n of (getTfsProjects?.() || []).filter((x) => !used.has(String(x).toLowerCase()))) {
        const op = el('option', '', n);
        op.value = n;
        tSel.appendChild(op);
      }
      tSel.setAttribute('aria-label', '新增對應的 TFS 專案');
      const oSel = projectSelect('', null, '選擇 Orca 專案');
      oSel.setAttribute('aria-label', '新增對應的 Orca 專案');
      const btn = el('button', 'btn btn-sm', '新增');
      btn.type = 'button';
      const sync = () => { btn.disabled = !tSel.value || !oSel.value; };
      tSel.addEventListener('change', sync);
      oSel.addEventListener('change', sync);
      btn.addEventListener('click', () => save(() => callWorker('chat.mapping.set', { tfsProject: tSel.value, ...split(oSel.value), ...guard() }), btn));
      sync();
      add.append(tSel, el('span', 'cd-map-arrow', '→'), oSel, btn);
      root.appendChild(add);
    }
    return { load, render };
  }

  // ---------------------------------------------------------------- 設定頁：AI 任務與 Prompt（v1.8.0）
  // 修改後跟其他設定一起按「儲存設定」保存（儲存順序見 settings-save.js）；未儲存的編輯在重新開啟設定頁時保留。
  function createPromptSettings({ root, callWorker }) {
    let data = null;          // chat.settings.get
    let error = '';
    const drafts = new Map(); // task -> 未儲存的範本文字
    let modeDraft = null;     // 未儲存的預設傳送模式
    let autoSubmitDraft = null;
    let cur = 'chat';

    const savedOf = (id) => data?.tasks?.find((t) => t.id === id) || null;
    const textOf = (id) => (drafts.has(id) ? drafts.get(id) : savedOf(id)?.template || '');
    const isDirty = () => drafts.size > 0 || (modeDraft !== null && modeDraft !== data?.defaultSendMode) || (autoSubmitDraft !== null && autoSubmitDraft !== (data?.autoSubmit === true));

    async function load() {
      try {
        data = await callWorker('chat.settings.get');
        error = '';
        for (const [k, v] of [...drafts]) if (v === savedOf(k)?.template) drafts.delete(k);
      } catch (e) {
        error = String(e.message || e);
      }
      if (data && !data.tasks.some((t) => t.id === cur)) cur = data.tasks[0]?.id || 'chat';
      render();
    }

    async function save() {
      if (!isDirty()) return null;
      const templates = {};
      for (const [k, v] of drafts) templates[k] = v.trim() === savedOf(k)?.defaultTemplate ? '' : v;
      const res = await callWorker('chat.settings.set', {
        ...(drafts.size ? { templates } : {}),
        ...(modeDraft !== null ? { defaultSendMode: modeDraft } : {}),
        ...(autoSubmitDraft !== null ? { autoSubmit: autoSubmitDraft } : {})
      });
      data = { ...data, ...res };
      drafts.clear();
      modeDraft = null;
      autoSubmitDraft = null;
      render();
      return res;
    }

    function setDraft(id, v) {
      const saved = savedOf(id)?.template || '';
      if (v === saved) drafts.delete(id); else drafts.set(id, v);
    }

    function render() {
      root.textContent = '';
      if (error) root.appendChild(el('div', 'cd-map-error', `無法讀取 Prompt 設定：${error}`));
      if (!data) { if (!error) root.appendChild(el('div', 'hint', '讀取中…')); return; }

      // 預設傳送模式
      const modeField = el('div', 'field');
      const modeLabelId = 'ps-mode-label';
      const ml = el('span', 'label', '預設傳送模式');
      ml.id = modeLabelId;
      const seg = el('div', 'seg ps-mode');
      seg.setAttribute('role', 'radiogroup');
      seg.setAttribute('aria-labelledby', modeLabelId);
      const modeNow = modeDraft ?? data.defaultSendMode;
      const modeHint = el('div', 'hint');
      for (const m of data.sendModes || []) {
        const b = el('button', modeNow === m.id ? 'active' : '', m.label);
        b.type = 'button';
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', String(modeNow === m.id));
        b.dataset.mode = m.id;
        b.title = m.hint || '';
        b.addEventListener('click', () => { modeDraft = m.id === data.defaultSendMode ? null : m.id; render(); root.querySelector(`.ps-mode button[data-mode="${m.id}"]`)?.focus(); });
        seg.appendChild(b);
      }
      modeHint.textContent = `${(data.sendModes || []).find((m) => m.id === modeNow)?.hint || ''}。不會假設 Agent 已安裝 TFS MCP；派送區可隨時切換，並記住上次使用的模式。${modeDraft !== null ? '（尚未儲存）' : ''}`;
      modeField.append(ml, seg, modeHint);

      // 任務範本
      const taskField = el('div', 'field');
      const tl = el('label', '', '任務 Prompt 範本');
      tl.htmlFor = 'ps-task';
      const tSel = el('select', 'control');
      tSel.id = 'ps-task';
      for (const t of data.tasks) {
        const mark = drafts.has(t.id) ? '（未儲存）' : t.isDefault ? '' : '（已自訂）';
        const op = el('option', '', `${t.label}${mark}`);
        op.value = t.id;
        tSel.appendChild(op);
      }
      tSel.value = cur;
      tSel.addEventListener('change', () => { cur = tSel.value; render(); root.querySelector('#ps-task')?.focus(); });
      const ta = el('textarea', 'control ps-template');
      ta.rows = 4;
      ta.spellcheck = false;
      ta.maxLength = data.templateMax || 2000;
      ta.setAttribute('aria-label', `${savedOf(cur)?.label || ''} 的 Prompt 範本`);
      ta.value = textOf(cur);
      const tools = el('div', 'field-row ps-tools');
      const info = el('span', 'hint ps-info');
      const btnReset = el('button', 'btn btn-sm btn-ghost', '還原預設');
      btnReset.type = 'button';
      btnReset.title = '改回這個任務的預設 Prompt（按「儲存設定」後生效）';
      const sync = () => {
        const saved = savedOf(cur);
        const n = Array.from(ta.value).length;
        const isDefaultText = ta.value.trim() === saved?.defaultTemplate;
        info.textContent = `${n}／${data.templateMax || 2000} 字 · ${drafts.has(cur) ? '尚未儲存' : saved?.isDefault ? '預設' : '已自訂'}${!ta.value.trim() ? ' · 空白時使用預設' : ''}`;
        info.classList.toggle('is-dirty', drafts.has(cur));
        btnReset.disabled = isDefaultText;
        const op = tSel.querySelector(`option[value="${cur}"]`);
        if (op) op.textContent = `${saved?.label || ''}${drafts.has(cur) ? '（未儲存）' : saved?.isDefault ? '' : '（已自訂）'}`;
      };
      ta.addEventListener('input', () => { setDraft(cur, ta.value); sync(); });
      btnReset.addEventListener('click', () => { ta.value = savedOf(cur)?.defaultTemplate || ''; setDraft(cur, ta.value); sync(); ta.focus(); });
      tools.append(info, btnReset);
      // 變數：點一下插入到游標位置
      const vars = el('div', 'ps-vars');
      vars.appendChild(el('span', 'hint', '變數（點選插入）：'));
      for (const v of data.variables || []) {
        const chip = el('button', 'ps-var', `{${v.key}}`);
        chip.type = 'button';
        chip.title = v.label;
        chip.addEventListener('click', () => {
          const a = ta.selectionStart ?? ta.value.length;
          const b = ta.selectionEnd ?? a;
          ta.setRangeText(`{${v.key}}`, a, b, 'end');
          ta.dispatchEvent(new Event('input'));
          ta.focus();
        });
        vars.appendChild(chip);
      }
      taskField.append(tl, tSel, ta, tools, vars);
      const submitField = el('div', 'field');
      const submitLabel = el('label', 'check');
      const submitBox = el('input');
      submitBox.type = 'checkbox';
      submitBox.checked = autoSubmitDraft ?? data.autoSubmit === true;
      submitBox.addEventListener('change', () => { autoSubmitDraft = submitBox.checked; });
      submitLabel.append(submitBox, el('span', '', '傳送至聊天時自動送出'));
      submitField.append(submitLabel, el('div', 'hint', '預設關閉，先保留草稿供你檢查與複製。目前 Orca 尚不支援由外掛直接填入聊天輸入框；開啟後會直接送出並啟動 AI。CLI 終端機仍只填入輸入框。按「儲存設定」後生效。'));
      root.append(submitField, modeField, taskField);
      sync();
    }

    return { load, save, isDirty, render, discard: () => { drafts.clear(); modeDraft = null; autoSubmitDraft = null; render(); }, get state() { return { data, drafts, modeDraft, autoSubmitDraft, cur }; } };
  }

  window.TfsChatDispatch = { create, createMappingSettings, createPromptSettings };
})();

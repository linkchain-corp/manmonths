(() => {
  'use strict';

  const UI = window.TfsUi;

  // --- State ---
  const CLOSED_STATES = new Set([
    'Closed',
    'Done',
    'Removed',
    '已關閉',
    '已完成',
    '完成',
    '已移除'
  ]);

  let projectFilter = '__ALL__';
  let defaultProject = '';        // 設定頁的預設專案，用於「清除篩選」恢復預設查詢條件
  let scope = 'mine';
  let typeFilter = 'All';
  let selectedStates = new Set(); // 狀態複選；空集合 = 所有（未結案）狀態
  let knownStates = [];           // 目前看過的狀態，用來列出可勾選的選項
  let listMeta = { total: 0, loaded: 0, truncated: false }; // 伺服器回報的符合總數與載入數
  let stateRefreshTimer = null;
  let searchText = '';
  let createType = 'Task';
  let projects = []; // [{ name, description, label }]
  let catalogOpenStates = [];
  let allItems = [];
  let items = [];
  let selectedItem = null;
  let searchTimer = null;
  let listSeq = 0;              // 只採用最後一次查詢的結果
  let listState = 'idle';       // idle | loading | ready | error
  let listError = '';
  let listScrollTop = 0;        // 離開清單時的捲動位置
  let currentView = 'list';
  let currentGroupKeys = [];

  // 個人介面偏好：顯示模式、專案收合狀態、專案配色
  let prefs = UI.normalizePrefs(null);
  let prefsTimer = null;
  const PREFS_LOCAL_KEY = 'tfs-work-items.ui-prefs';
  const PREFS_SETTINGS_KEY = 'panelUiPrefs';

  // --- Elements ---
  const $ = (id) => document.getElementById(id);
  const statusDot = $('status-dot');
  const connStatus = $('conn-status');
  const connText = $('conn-text');
  const banner = $('banner');
  const bannerText = $('banner-text');
  const bannerClose = $('banner-close');
  const filtersBar = $('filters-bar');
  const listBar = $('list-bar');
  const listCount = $('list-count');
  const listScope = $('list-scope');
  const content = $('content');

  const viewList = $('view-list');
  const viewSettings = $('view-settings');
  const viewCreate = $('view-create');
  const viewDetail = $('view-detail');

  const btnNew = $('btn-new');
  const btnRefresh = $('btn-refresh');
  const btnSettings = $('btn-settings');
  const btnClearFilters = $('btn-clear-filters');
  const btnExpandAll = $('btn-expand-all');
  const btnCollapseAll = $('btn-collapse-all');
  const viewModeSeg = $('view-mode');

  // Filters
  const projectFilterInput = $('project-filter');
  const projectFilterClear = $('project-filter-clear');
  const projectFilterList = $('project-filter-list');
  let filterCombo = null;   // 首頁專案篩選（可搜尋）
  let settingsCombo = null; // 設定頁預設專案（可搜尋）
  const searchInput = $('search-input');
  const searchClear = $('search-clear');
  const stateBtn = $('state-filter-btn');
  const statePop = $('state-filter-pop');
  const scopePills = $('scope-pills');
  const typePills = $('type-pills');

  // Settings
  const cfgUrl = $('cfg-url');
  const cfgPat = $('cfg-pat');
  const cfgPatStatus = $('cfg-pat-status');
  const cfgAuthMode = $('cfg-auth-mode');
  const cfgAuthHint = $('cfg-auth-hint');
  const cfgPatLabel = $('cfg-pat-label');
  const btnClearPat = $('btn-clear-pat');
  const cfgApiVersion = $('cfg-api-version');
  const cfgInsecureTls = $('cfg-insecure-tls');
  const cfgMaxItems = $('cfg-max-items');
  const cfgProject = $('cfg-project');
  const projectComboList = $('project-combo-list');
  const cfgProjectClear = $('cfg-project-clear');
  const cfgAgent = $('cfg-agent');
  const btnTestConn = $('btn-test-conn');
  const btnSaveSettings = $('btn-save-settings');
  const btnCloseSettings = $('btn-close-settings');

  // Create
  const createProject = $('create-project');
  const createTitle = $('create-title');
  const createDesc = $('create-desc');
  const createDescLabel = $('create-desc-label');
  const createPriority = $('create-priority');
  const createAssignMe = $('create-assign-me');
  const createIteration = $('create-iteration');
  const btnSubmitCreate = $('btn-submit-create');
  const btnCancelCreate = $('btn-cancel-create');
  const btnCloseCreate = $('btn-close-create');

  // Detail
  const detailBadges = $('detail-badges');
  const detailTitle = $('detail-title');
  const detailProject = $('detail-project');
  const detailInfo = $('detail-info');
  const detailDesc = $('detail-desc');
  const detailDescTitle = $('detail-desc-title');
  const detailParents = $('detail-parents');
  const detailParentsWrap = $('detail-parents-wrap');
  const detailAgentTarget = $('detail-agent-target');
  const btnRefreshAgents = $('btn-refresh-agents');
  const btnLaunchAgent = $('btn-launch-agent');
  const launchAgentHint = $('launch-agent-hint');
  const btnDetailOpen = $('btn-detail-open');
  const btnDetailCopy = $('btn-detail-copy');
  const btnCloseDetail = $('btn-close-detail');

  // --- Helpers ---
  function callWorker(method, input) {
    if (!window.orca || !window.orca.plugin) {
      return Promise.reject(new Error('Orca Plugin Bridge 尚未就緒'));
    }
    return window.orca.plugin.request(method, input);
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  function icon(name, cls = '') {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', `ic${cls ? ` ${cls}` : ''}`);
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(SVG_NS, 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.appendChild(use);
    return svg;
  }

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function makeButton(label, cls, iconName, onClick) {
    const b = el('button', `btn ${cls || ''}`.trim());
    b.type = 'button';
    if (iconName) b.appendChild(icon(iconName));
    if (label) b.appendChild(el('span', '', label));
    if (onClick) b.addEventListener('click', onClick);
    return b;
  }

  const BANNER_ICONS = { info: 'info', success: 'success', error: 'alert', warn: 'alert' };
  function showBanner(msg, kind = 'info') {
    bannerText.textContent = msg;
    banner.className = `banner ${kind}`;
    banner.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    banner.querySelector('.banner-icon use').setAttribute('href', `#i-${BANNER_ICONS[kind] || 'info'}`);
    banner.classList.remove('hidden');
  }

  function hideBanner() {
    banner.classList.add('hidden');
  }

  const STATUS_TEXT = {
    idle: '準備中',
    loading: '載入中…',
    connected: '已連線',
    error: '連線失敗',
    unconfigured: '尚未設定'
  };
  function setStatus(state, title) {
    const dotClass = state === 'unconfigured' ? 'warn' : state;
    statusDot.className = `status-dot ${dotClass}`;
    connText.textContent = STATUS_TEXT[state] || '';
    connStatus.classList.toggle('is-error', state === 'error');
    connStatus.classList.toggle('is-warn', state === 'unconfigured');
    connStatus.title = title || `Azure DevOps 連線狀態：${STATUS_TEXT[state] || ''}`;
  }

  function stripHtml(html) {
    if (!html) return '';
    return String(html)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function showView(name) {
    if (currentView === 'list' && name !== 'list') listScrollTop = content.scrollTop;
    currentView = name;
    const isList = name === 'list';
    viewList.classList.toggle('hidden', !isList);
    filtersBar.classList.toggle('hidden', !isList);
    listBar.classList.toggle('hidden', !isList);
    content.classList.toggle('is-list', isList);
    viewSettings.classList.toggle('hidden', name !== 'settings');
    viewCreate.classList.toggle('hidden', name !== 'create');
    viewDetail.classList.toggle('hidden', name !== 'detail');
    if (!isList) content.scrollTop = 0;
  }

  // 回到清單：保留篩選條件、專案展開狀態與捲動位置
  function returnToList() {
    showView('list');
    applyStateFilter();
    const top = listScrollTop;
    content.scrollTop = top;
    requestAnimationFrame(() => { content.scrollTop = top; });
  }

  function applyTheme(colorScheme) {
    const isLight = colorScheme === 'light';
    document.body.classList.toggle('light', isLight);
    document.body.classList.toggle('dark', !isLight);
  }

  // --- 介面偏好（只存在本機；Host 不支援時退回 localStorage，都失敗則本次有效）---
  async function loadPrefs() {
    let raw = null;
    try {
      const s = window.localStorage.getItem(PREFS_LOCAL_KEY);
      if (s) raw = JSON.parse(s);
    } catch { /* 無法使用 localStorage */ }
    if (!raw) {
      try {
        const v = await window.orca?.settings?.get?.(PREFS_SETTINGS_KEY);
        if (v && typeof v === 'object') raw = v;
      } catch { /* Host 不允許未宣告的設定鍵 */ }
    }
    prefs = UI.normalizePrefs(raw);
  }

  function savePrefs() {
    clearTimeout(prefsTimer);
    prefsTimer = setTimeout(() => {
      try { window.localStorage.setItem(PREFS_LOCAL_KEY, JSON.stringify(prefs)); } catch { /* ignore */ }
      try {
        const p = window.orca?.settings?.set?.(PREFS_SETTINGS_KEY, prefs);
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch { /* ignore */ }
    }, 300);
  }

  // 依專案目錄順序分配顏色；已分配過的專案顏色不變
  function ensureProjectColors(orderedNames) {
    const next = UI.assignProjectColors(orderedNames, prefs.projectColors);
    const changed = Object.keys(next).length !== Object.keys(prefs.projectColors).length;
    prefs.projectColors = next;
    if (changed) savePrefs();
  }

  function projectColorClass(name) {
    const idx = prefs.projectColors[name || 'unknown'];
    return Number.isInteger(idx) ? `pc-${idx}` : 'pc-0';
  }

  // 複製文字：Clipboard API → execCommand 備援
  async function copyText(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* 改用備援 */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  async function copyWithFeedback(button, text, okTitle = '已複製') {
    const ok = await copyText(text);
    if (!ok) {
      showBanner('無法存取剪貼簿，請手動選取文字複製。', 'error');
      return;
    }
    const prevTitle = button.title;
    button.classList.add(button.classList.contains('btn') ? 'is-done' : 'is-copied');
    button.title = okTitle;
    const label = button.querySelector('.btn-label');
    const prevLabel = label ? label.textContent : null;
    if (label) label.textContent = '已複製';
    setTimeout(() => {
      button.classList.remove('is-done', 'is-copied');
      button.title = prevTitle;
      if (label) label.textContent = prevLabel;
    }, 1400);
  }

  function setSegValue(container, attr, value) {
    container.querySelectorAll(`button[${attr}]`).forEach((b) => {
      const on = b.getAttribute(attr) === value;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    });
  }

  function typeInfo(type) {
    if (type === 'Bug') return { icon: 'bug', cls: 'is-bug' };
    if (type === 'Task') return { icon: 'task', cls: 'is-task' };
    return { icon: 'item', cls: 'is-other' };
  }

  function makeStatePill(state) {
    const s = el('span', `state tone-${UI.stateTone(state)}`, state || '—');
    s.title = `狀態：${state || '未知'}`;
    return s;
  }

  function populateProjectsUI(list) {
    if (!Array.isArray(list) || list.length === 0) return;
    projects = list;
    ensureProjectColors(projects.map((p) => p.name));

    // 1. 首頁專案篩選：目前選的專案若不在清單中就回到「所有專案」
    if (projectFilter !== '__ALL__' && !projects.some((p) => p.name === projectFilter)) {
      projectFilter = '__ALL__';
    }
    if (filterCombo) filterCombo.setValue(projectFilter === '__ALL__' ? '' : projectFilter);
    updateFilterIndicators();

    // 2. Create form dropdown
    const prevCreate = createProject.value;
    createProject.innerHTML = '';
    for (const p of projects) {
      const opt = document.createElement('option');
      opt.value = p.name;
      opt.textContent = p.label && p.label !== p.name ? `${p.label} (${p.name})` : p.name;
      opt.title = p.description ? `${p.description} (${p.name})` : p.name;
      createProject.appendChild(opt);
    }
    if (prevCreate && Array.from(createProject.options).some((o) => o.value === prevCreate)) {
      createProject.value = prevCreate;
    } else if (projectFilter !== '__ALL__' && Array.from(createProject.options).some((o) => o.value === projectFilter)) {
      createProject.value = projectFilter;
    }

    // 3. 設定頁預設專案：專案清單更新後，重新顯示目前選擇（標籤可能從名稱變成描述）
    if (settingsCombo) settingsCombo.setValue(settingsCombo.getValue());
  }

  // --- Searchable project combobox（設定頁與首頁篩選共用）---
  const COMBO_MAX_ITEMS = 50;

  function truncateChars(text, max = 20) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    const chars = Array.from(clean);
    return chars.length > max ? `${chars.slice(0, max).join('')}…` : clean;
  }

  // 顯示文字：優先用描述（最多 20 字），沒有描述就用名稱
  function projectDisplayText(p) {
    return truncateChars((p && (p.description || p.name)) || '', 20);
  }

  function findProjectByName(name) {
    const key = String(name || '').trim().toLowerCase();
    if (!key) return null;
    return projects.find((p) => p.name.toLowerCase() === key) || null;
  }

  // 同時比對專案名稱與描述；開頭相符的排前面
  function filterProjects(query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return projects.slice();
    const hit = (p) => p.name.toLowerCase().includes(q) || (p.description || '').toLowerCase().includes(q);
    const starts = (p) => p.name.toLowerCase().startsWith(q) || (p.description || '').toLowerCase().startsWith(q);
    const matched = projects.filter(hit);
    return [...matched.filter(starts), ...matched.filter((p) => !starts(p))];
  }

  function highlightInto(el, text, query) {
    const q = String(query || '').trim();
    const idx = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
    if (idx < 0) {
      el.textContent = text;
      return;
    }
    el.appendChild(document.createTextNode(text.slice(0, idx)));
    const mark = document.createElement('mark');
    mark.textContent = text.slice(idx, idx + q.length);
    el.appendChild(mark);
    el.appendChild(document.createTextNode(text.slice(idx + q.length)));
  }

  /**
   * 可輸入搜尋的專案下拉。值為專案名稱，'' 代表「全部專案」。
   * onSelect 只在「使用者操作」造成值改變時觸發（程式呼叫 setValue 不觸發）。
   */
  function createProjectCombo({ input, clearBtn, listEl, allLabel, onSelect }) {
    const defaultTitle = input.title || '';
    let value = '';
    let dirty = false; // 使用者正在輸入搜尋字、尚未選定
    let matches = [];
    let active = -1;

    const isOpen = () => !listEl.classList.contains('hidden');
    const itemEls = () => Array.from(listEl.querySelectorAll('.combo-item'));

    function showValue() {
      dirty = false;
      const p = findProjectByName(value);
      if (p) {
        value = p.name;
        input.value = projectDisplayText(p);
        input.title = `${p.description ? `${p.description} ` : ''}(${p.name})`;
      } else {
        input.value = truncateChars(value, 20);
        input.title = value || defaultTitle;
      }
      clearBtn.classList.toggle('hidden', !input.value);
    }

    function setActive(idx, scroll = false) {
      const els = itemEls();
      els.forEach((el, i) => el.classList.toggle('active', i === idx));
      active = idx;
      if (scroll && els[idx]) els[idx].scrollIntoView({ block: 'nearest' });
    }

    function addNote(text) {
      const note = document.createElement('div');
      note.className = 'combo-note';
      note.textContent = text;
      listEl.appendChild(note);
    }

    function render() {
      const query = dirty ? input.value : '';
      matches = filterProjects(query);
      listEl.innerHTML = '';
      active = -1;

      if (projects.length === 0) {
        addNote('尚未載入專案，請先填入網址與 PAT 後按「測試連線並載入專案」。');
        return;
      }

      const rows = [];
      if (!query.trim()) rows.push({ all: true });
      matches.slice(0, COMBO_MAX_ITEMS).forEach((p) => rows.push({ p }));
      if (rows.length === 0) {
        addNote('找不到符合的專案（可搜尋專案名稱或描述）');
        return;
      }

      rows.forEach((row, idx) => {
        const el = document.createElement('div');
        el.className = 'combo-item';
        el.setAttribute('role', 'option');
        const main = document.createElement('div');
        main.className = 'ci-main';
        el.appendChild(main);

        if (row.all) {
          main.textContent = allLabel;
          el.dataset.name = '';
          if (!value) el.classList.add('selected');
        } else {
          const sub = document.createElement('div');
          sub.className = 'ci-sub';
          highlightInto(main, projectDisplayText(row.p), query);
          highlightInto(sub, truncateChars(row.p.name, 30), query);
          el.appendChild(sub);
          el.dataset.name = row.p.name;
          el.title = `${row.p.description ? `${row.p.description} ` : ''}(${row.p.name})`;
          if (row.p.name === value) el.classList.add('selected');
        }

        // 用 mousedown 而非 click，避免輸入框 blur 先關閉清單
        el.addEventListener('mousedown', (e) => {
          e.preventDefault();
          choose(el.dataset.name);
        });
        el.addEventListener('mousemove', () => setActive(idx));
        listEl.appendChild(el);
      });

      if (matches.length > COMBO_MAX_ITEMS) {
        addNote(`還有 ${matches.length - COMBO_MAX_ITEMS} 筆，請輸入更多關鍵字縮小範圍`);
      }

      const selectedIdx = itemEls().findIndex((el) => el.classList.contains('selected'));
      setActive(dirty ? 0 : selectedIdx, !dirty);
    }

    function open() {
      listEl.classList.remove('hidden');
      input.setAttribute('aria-expanded', 'true');
      render();
    }

    function close() {
      listEl.classList.add('hidden');
      input.setAttribute('aria-expanded', 'false');
      active = -1;
    }

    function change(next) {
      const changed = next !== value;
      value = next;
      showValue();
      if (changed && onSelect) onSelect(value);
    }

    function choose(name) {
      change(name);
      close();
    }

    // 失去焦點 / 儲存前：把輸入的文字確定成一個專案
    function commit() {
      if (!dirty) return value;
      const text = input.value.trim();
      let next = value; // 無法確定時還原成原本的選擇
      if (!text) {
        next = '';
      } else if (projects.length === 0) {
        next = text; // 尚未載入專案清單：保留使用者輸入的名稱
      } else {
        const exact = findProjectByName(text);
        if (exact) {
          next = exact.name;
        } else {
          const found = filterProjects(text);
          if (found.length === 1) next = found[0].name;
        }
      }
      change(next);
      return value;
    }

    input.addEventListener('focus', () => {
      dirty = false;
      input.select();
      open();
    });

    input.addEventListener('input', () => {
      dirty = true;
      clearBtn.classList.toggle('hidden', !input.value);
      open();
    });

    input.addEventListener('blur', () => {
      commit();
      close();
    });

    input.addEventListener('keydown', (e) => {
      const els = itemEls();
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!isOpen()) return open();
        if (els.length) setActive((active + 1) % els.length, true);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (!isOpen()) return open();
        if (els.length) setActive((active - 1 + els.length) % els.length, true);
      } else if (e.key === 'Enter') {
        if (isOpen() && els[active]) {
          e.preventDefault();
          choose(els[active].dataset.name);
        }
      } else if (e.key === 'Escape') {
        if (isOpen()) {
          e.preventDefault();
          showValue();
          close();
        }
      }
    });

    clearBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      change('');
      input.focus();
    });

    showValue();

    return {
      getValue: () => value,
      commit,
      // 程式端設定值（不觸發 onSelect）；使用者正在輸入時不覆蓋輸入框文字
      setValue(name) {
        value = String(name || '').trim();
        if (!dirty) showValue();
        if (isOpen()) render();
      }
    };
  }

  // --- Data & Rendering ---
  function updateAuthModeUI() {
    const isWindows = cfgAuthMode.value === 'windows';
    cfgAuthHint.textContent = isWindows
      ? '使用目前登入的網域帳號，依 Windows 原則選用 Kerberos 或 NTLM，免輸入帳密。僅限 Windows，請使用 TFS 網域名稱。驗證失敗時，若下方有填 PAT 會自動改用 PAT。'
      : '使用個人存取權杖（PAT）連線。';
    cfgPatLabel.textContent = isWindows
      ? 'PAT（選填，Windows 驗證失敗時的備用）'
      : 'PAT (Personal Access Token)';
  }

  async function loadConfigIntoForm() {
    const cfg = await callWorker('tfs.getConfig');
    cfgUrl.value = cfg.tfsUrl || '';
    cfgAuthMode.value = cfg.authMode === 'windows' ? 'windows' : 'pat';
    updateAuthModeUI();
    if (settingsCombo) settingsCombo.setValue(cfg.project || '');
    cfgApiVersion.value = cfg.apiVersion || '5.0';
    cfgInsecureTls.checked = Boolean(cfg.allowInsecureTls);
    cfgMaxItems.value = cfg.maxLoadedItems || 1000;
    cfgAgent.value = cfg.defaultAgent || 'claude';
    cfgPat.value = '';
    if (cfg.hasPat) {
      cfgPatStatus.textContent = '已安全儲存 PAT（位於系統金鑰圈）';
      btnClearPat.classList.remove('hidden');
    } else {
      cfgPatStatus.textContent = '尚未儲存 PAT';
      btnClearPat.classList.add('hidden');
    }
    defaultProject = cfg.project || '';
    if (cfg.project) {
      projectFilter = cfg.project;
      if (filterCombo) filterCombo.setValue(cfg.project);
    }
    updateFilterIndicators();
    return cfg;
  }

  function getOpenStatesList(list) {
    const merged = [];
    const add = (st) => {
      if (st && !CLOSED_STATES.has(st) && !merged.includes(st)) {
        merged.push(st);
      }
    };
    for (const st of catalogOpenStates) add(st);
    for (const item of list) add(item.state);
    // If TFS didn't return /states catalog, ensure standard open states are present
    if (catalogOpenStates.length === 0) {
      const hasZh = merged.some((s) => /[一-鿿]/.test(s));
      const fallback = hasZh
        ? ['新增', '使用中', '已解決']
        : ['New', 'Active', 'Resolved'];
      for (const st of fallback) add(st);
    }
    return merged;
  }

  // 狀態篩選改由伺服器端處理（才不會因為只載入部分工項而算錯數量），
  // 所以選項要自己累積：選了某些狀態後，清單裡只剩那些狀態，其他選項不能因此消失。
  function populateStateFilter(list) {
    for (const st of getOpenStatesList(list)) {
      if (!knownStates.includes(st)) knownStates.push(st);
    }
    for (const st of selectedStates) {
      if (!knownStates.includes(st)) knownStates.push(st);
    }
    renderStatePop();
    updateStateButton();
  }

  function updateStateButton() {
    const sel = knownStates.filter((s) => selectedStates.has(s));
    let label = '所有狀態';
    if (sel.length === 1) label = sel[0];
    else if (sel.length === 2) label = sel.join('、');
    else if (sel.length > 2) label = `${sel.slice(0, 2).join('、')} +${sel.length - 2}`;
    stateBtn.textContent = label;
    stateBtn.title = sel.length ? `狀態：${sel.join('、')}（可複選）` : '依工作狀態篩選（可複選）';
    stateBtn.classList.toggle('has-selection', sel.length > 0);
    updateFilterIndicators();
  }

  function renderStatePop() {
    statePop.textContent = '';
    const makeItem = (text, checked, attrs, cls = '') => {
      const label = document.createElement('label');
      label.className = `multi-item ${cls}`.trim();
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = checked;
      for (const [k, v] of Object.entries(attrs)) cb.setAttribute(k, v);
      const span = document.createElement('span');
      span.textContent = text;
      label.append(cb, span);
      return label;
    };
    statePop.appendChild(makeItem('所有狀態', selectedStates.size === 0, { 'data-all': '1' }, 'multi-all'));
    for (const st of knownStates) {
      statePop.appendChild(makeItem(st, selectedStates.has(st), { 'data-state': st }));
    }
  }

  function setStatePopOpen(open) {
    statePop.classList.toggle('hidden', !open);
    stateBtn.setAttribute('aria-expanded', String(open));
  }

  // 連續勾選多個狀態時只重新查詢一次
  function onStateSelectionChanged() {
    updateStateButton();
    renderStatePop();
    clearTimeout(stateRefreshTimer);
    stateRefreshTimer = setTimeout(() => refreshWorkItems(), 300);
  }

  // 目前條件與預設查詢條件的差異（用於清除篩選與已選條件提示）
  function currentFilterDiff() {
    return UI.changedFilters(
      { project: projectFilter, scope, type: typeFilter, states: [...selectedStates], search: searchText },
      { project: defaultProject || '__ALL__', scope: 'mine', type: 'All', states: [], search: '' }
    );
  }

  function updateFilterIndicators() {
    projectFilterInput.classList.toggle('is-set', projectFilter !== '__ALL__');
    scopePills.classList.toggle('is-set', scope !== 'mine');
    typePills.classList.toggle('is-set', typeFilter !== 'All');
    searchInput.classList.toggle('is-set', Boolean(searchText.trim()));
    searchClear.classList.toggle('hidden', !searchInput.value);
    const diff = currentFilterDiff();
    btnClearFilters.classList.toggle('hidden', diff.length === 0);
    btnClearFilters.title = diff.length
      ? `清除 ${diff.length} 項篩選，恢復預設查詢條件${defaultProject ? '（預設專案）' : ''}`
      : '清除搜尋與篩選';
  }

  // 清除篩選：恢復原本的預設查詢條件（預設專案、指派給我、全部類型、所有未結案狀態、無關鍵字）
  function clearFilters() {
    projectFilter = defaultProject || '__ALL__';
    if (filterCombo) filterCombo.setValue(defaultProject || '');
    scope = 'mine';
    setSegValue(scopePills, 'data-scope', scope);
    typeFilter = 'All';
    setSegValue(typePills, 'data-type', typeFilter);
    selectedStates.clear();
    renderStatePop();
    updateStateButton();
    searchText = '';
    searchInput.value = '';
    clearTimeout(searchTimer);
    clearTimeout(stateRefreshTimer);
    updateFilterIndicators();
    refreshWorkItems();
  }

  // 清單已由伺服器依狀態篩選過，這裡只負責重新繪製
  function applyStateFilter() {
    items = allItems;
    renderList();
  }

  function setRefreshing(on) {
    btnRefresh.classList.toggle('is-loading', on);
    btnRefresh.disabled = on;
    btnRefresh.title = on ? '正在重新整理…' : '重新整理工項清單';
  }

  async function refreshWorkItems({ preserveBanner = false, ensureItem = null } = {}) {
    if (!preserveBanner) hideBanner();
    const seq = ++listSeq;
    listState = 'loading';
    setStatus('loading');
    setRefreshing(true);
    // 已有清單時保留畫面（淡化），避免整個清單閃爍；沒有資料時顯示載入狀態
    if (viewList.querySelector('.wi, .group')) {
      viewList.classList.add('is-refreshing');
      viewList.setAttribute('aria-busy', 'true');
    } else {
      renderList();
    }
    try {
      const res = await callWorker('tfs.listWorkItems', {
        project: projectFilter,
        scope,
        type: typeFilter,
        states: [...selectedStates],
        search: searchText
      });
      if (seq !== listSeq) return; // 已有較新的查詢
      listMeta = {
        total: Number.isFinite(res.total) ? res.total : (res.items || []).length,
        loaded: Number.isFinite(res.loaded) ? res.loaded : (res.items || []).length,
        truncated: Boolean(res.truncated),
        queryLimitReached: Boolean(res.queryLimitReached),
        limit: Number.isFinite(res.limit) ? res.limit : null
      };
      if (res.projects) {
        populateProjectsUI(res.projects);
      }
      if (Array.isArray(res.openStates) && res.openStates.length > 0) {
        catalogOpenStates = res.openStates;
      }
      let list = (res.items || []).filter(
        (i) => !CLOSED_STATES.has(i.state)
      );
      if (ensureItem && !CLOSED_STATES.has(ensureItem.state)) {
        if (!list.some((i) => i.id === ensureItem.id)) {
          list = [ensureItem, ...list];
        }
      }
      allItems = list;
      listState = 'ready';
      populateStateFilter(allItems);
      setStatus('connected');
      applyStateFilter();
    } catch (err) {
      if (seq !== listSeq) return;
      listState = 'error';
      listError = err.message || String(err);
      allItems = [];
      setStatus('error', `連線失敗：${listError}`);
      applyStateFilter();
    } finally {
      if (seq === listSeq) {
        setRefreshing(false);
        viewList.classList.remove('is-refreshing');
        viewList.removeAttribute('aria-busy');
      }
    }
  }

  function createWorkItemCard(item, { grouped = false, detailed = false } = {}) {
    const card = document.createElement('div');
    const t = typeInfo(item.type);
    card.className = `wi ${detailed ? 'detailed' : 'compact'} ${projectColorClass(item.projectName)}${grouped ? ' in-group' : ''}`;
    if (selectedItem && selectedItem.id === item.id) card.classList.add('selected');
    card.tabIndex = 0;
    card.dataset.id = String(item.id);

    const typeIcon = el('span', `wi-type ${t.cls}`);
    typeIcon.title = item.type || '工項';
    typeIcon.setAttribute('role', 'img');
    typeIcon.setAttribute('aria-label', item.type || '工項');
    typeIcon.appendChild(icon(t.icon));

    const main = el('div', 'wi-main');
    const titleLine = el('div', 'wi-titleline');
    const idBtn = el('button', 'wi-id', `#${item.id}`);
    idBtn.type = 'button';
    idBtn.title = `複製工項編號 #${item.id}`;
    idBtn.setAttribute('aria-label', `複製工項編號 ${item.id}`);
    idBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      copyWithFeedback(idBtn, `#${item.id}`, `已複製 #${item.id}`);
    });
    idBtn.addEventListener('keydown', (e) => e.stopPropagation());
    const title = el('span', 'wi-title', item.title || '（無標題）');
    titleLine.append(idBtn, title);
    if (!detailed) titleLine.title = item.title || '';
    main.appendChild(titleLine);

    if (detailed) {
      const meta = el('div', 'wi-meta');
      const addMeta = (iconName, text, cls, tip) => {
        const span = el('span', cls || '');
        span.appendChild(icon(iconName));
        span.appendChild(el('span', '', text));
        if (tip) span.title = tip;
        meta.appendChild(span);
      };
      addMeta(t.icon, item.type || '工項', `m-type ${t.cls}`, '工項類型');
      if (item.assignedTo) addMeta('user', item.assignedTo, 'm-who', `指派給：${item.assignedTo}`);
      else addMeta('user', '未指派', 'm-who m-unassigned', '尚未指派');
      const iter = UI.shortIteration(item.iterationPath);
      if (iter) addMeta('iteration', iter, 'm-iter', `Iteration：${item.iterationPath}`);
      const rel = UI.relativeTime(item.changedDate);
      if (rel) addMeta('clock', rel, 'm-time', `最後更新：${UI.formatDateTime(item.changedDate)}`);
      main.appendChild(meta);
    }

    const side = el('div', 'wi-side');
    side.appendChild(makeStatePill(item.state));

    card.append(typeIcon, main, side);
    card.addEventListener('click', () => openDetail(item));
    card.addEventListener('keydown', (e) => {
      if (e.target !== card) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openDetail(item);
      }
    });
    return card;
  }

  function renderEmpty({ iconName, title, text, actions = [], cls = '', spinner = false }) {
    const box = el('div', `empty ${cls}`.trim());
    if (spinner) box.appendChild(el('div', 'spinner'));
    else if (iconName) box.appendChild(icon(iconName));
    if (title) box.appendChild(el('div', 'empty-title', title));
    if (text) box.appendChild(el('div', 'empty-text', text));
    if (actions.length) {
      const row = el('div', 'empty-actions');
      actions.forEach((a) => row.appendChild(a));
      box.appendChild(row);
    }
    return box;
  }

  // 結果列：沒有被截斷時就是目前顯示的筆數（含剛新增、尚未同步的項目）；
  // 被截斷時顯示伺服器回報的真實總數，並明確標示只載入了部分。
  function updateListBar() {
    const diff = currentFilterDiff();
    if (listState === 'loading' && !viewList.querySelector('.wi, .group')) {
      listCount.textContent = '載入中…';
      listScope.textContent = '';
    } else if (listState === 'error') {
      listCount.textContent = '無法載入';
      listScope.textContent = '';
    } else if (listState === 'idle') {
      listCount.textContent = '—';
      listScope.textContent = '';
    } else if (listMeta.truncated) {
      const total = Math.max(listMeta.total, items.length);
      listCount.textContent = `已載入 ${items.length} 筆`;
      listScope.textContent = `共 ${total}${listMeta.queryLimitReached ? '+' : ''} 筆符合`;
    } else {
      listCount.textContent = `共 ${items.length} 筆`;
      listScope.textContent = diff.length ? `已套用 ${diff.length} 項篩選` : '';
    }
    const grouped = currentGroupKeys.length > 0;
    btnExpandAll.classList.toggle('hidden', !grouped);
    btnCollapseAll.classList.toggle('hidden', !grouped);
    if (grouped) {
      const collapsed = new Set(prefs.collapsed);
      btnExpandAll.disabled = !currentGroupKeys.some((k) => collapsed.has(k));
      btnCollapseAll.disabled = currentGroupKeys.every((k) => collapsed.has(k));
    }
    setSegValue(viewModeSeg, 'data-view', prefs.viewMode);
  }

  function createTruncationNote() {
    const total = Math.max(listMeta.total, items.length);
    const note = el('div', 'list-note');
    note.setAttribute('role', 'note');
    note.appendChild(icon('alert'));
    note.appendChild(el('span', '',
      `共 ${total}${listMeta.queryLimitReached ? '+' : ''} 筆符合條件，僅載入最近更新的 ${items.length} 筆；專案旁的數字是已載入筆數。` +
      `請用專案、狀態或關鍵字縮小範圍，或到「設定」調高「清單最多載入的工項數」${listMeta.limit ? `（目前 ${listMeta.limit}）` : ''}。`));
    return note;
  }

  function toggleGroup(key, open) {
    const collapsed = new Set(prefs.collapsed);
    const isCollapsed = collapsed.has(key);
    const shouldCollapse = open === undefined ? !isCollapsed : !open;
    if (shouldCollapse === isCollapsed) return;
    if (shouldCollapse) collapsed.add(key);
    else collapsed.delete(key);
    prefs.collapsed = [...collapsed];
    savePrefs();
    const top = content.scrollTop;
    renderList();
    content.scrollTop = top;
    const header = viewList.querySelector(`.group[data-key="${CSS.escape(key)}"]`);
    if (header) {
      header.focus({ preventScroll: true });
      // 收合時若標題已捲出畫面，捲回標題位置
      const cTop = content.getBoundingClientRect().top;
      if (header.getBoundingClientRect().top < cTop) header.scrollIntoView({ block: 'start' });
    }
  }

  function setAllGroups(open) {
    const collapsed = new Set(prefs.collapsed);
    for (const k of currentGroupKeys) {
      if (open) collapsed.delete(k);
      else collapsed.add(k);
    }
    prefs.collapsed = [...collapsed];
    savePrefs();
    renderList();
    if (!open) content.scrollTop = 0;
  }

  function createGroupHeader(group, key, isCollapsed) {
    const header = el('button', `group ${projectColorClass(group.name || key)}${isCollapsed ? ' is-collapsed' : ''}`);
    header.type = 'button';
    header.dataset.key = key;
    header.setAttribute('aria-expanded', String(!isCollapsed));
    const loadedNote = listMeta.truncated ? `（已載入 ${group.items.length} 筆，清單已截斷，實際可能更多）` : `（${group.items.length} 筆）`;
    header.title = `${isCollapsed ? '展開' : '收合'}專案：${group.label}${group.name && group.name !== group.label ? `（${group.name}）` : ''}${loadedNote}`;
    header.appendChild(icon('chevron-right', 'chev'));
    const text = el('span', 'g-text');
    text.appendChild(el('span', 'g-label', group.label));
    if (group.name && group.name !== group.label) text.appendChild(el('span', 'g-code', group.name));
    header.appendChild(text);
    const count = el('span', 'g-count', `${group.items.length}${listMeta.truncated ? '+' : ''}`);
    count.setAttribute('aria-label', listMeta.truncated ? `已載入 ${group.items.length} 筆` : `${group.items.length} 筆`);
    header.appendChild(count);
    header.addEventListener('click', () => toggleGroup(key));
    return header;
  }

  function renderList() {
    viewList.innerHTML = '';
    currentGroupKeys = [];

    if (listState === 'loading' && items.length === 0) {
      viewList.appendChild(renderEmpty({ spinner: true, title: '正在載入工項…', text: '向 Azure DevOps 查詢符合條件的 Task / Bug。' }));
      updateListBar();
      return;
    }
    if (listState === 'error') {
      viewList.appendChild(renderEmpty({
        iconName: 'alert',
        cls: 'is-error',
        title: '無法連線到 Azure DevOps',
        text: listError,
        actions: [
          makeButton('重試', 'btn-sm btn-primary', 'refresh', () => refreshWorkItems()),
          makeButton('檢查設定', 'btn-sm', 'settings', () => btnSettings.click())
        ]
      }));
      updateListBar();
      return;
    }
    if (listState === 'idle') {
      updateListBar();
      return;
    }
    if (items.length === 0) {
      const hasFilters = currentFilterDiff().length > 0 || selectedStates.size > 0 || searchText.trim();
      viewList.appendChild(renderEmpty({
        iconName: 'inbox',
        title: '沒有符合條件的工項',
        text: hasFilters ? '試著調整搜尋或篩選條件。' : '目前沒有未結案的 Task / Bug。',
        actions: currentFilterDiff().length ? [makeButton('清除篩選', 'btn-sm', 'close', clearFilters)] : []
      }));
      updateListBar();
      return;
    }

    if (listMeta.truncated) viewList.appendChild(createTruncationNote());
    const detailed = prefs.viewMode === 'detailed';

    // 顯示所有專案時依專案分組
    if (projectFilter === '__ALL__') {
      const groups = new Map();
      for (const item of items) {
        const key = item.projectName || 'unknown';
        if (!groups.has(key)) {
          groups.set(key, {
            label: item.projectLabel || key,
            name: item.projectName || '',
            items: []
          });
        }
        groups.get(key).items.push(item);
      }

      const sorted = Array.from(groups.entries()).sort((a, b) =>
        a[1].label.localeCompare(b[1].label, 'zh-Hant')
      );
      // 不在專案目錄中的群組（例如未分類）也給顏色
      ensureProjectColors([...projects.map((p) => p.name), ...sorted.map(([k]) => k)]);
      const collapsed = new Set(prefs.collapsed);
      const frag = document.createDocumentFragment();
      for (const [key, group] of sorted) {
        currentGroupKeys.push(key);
        const isCollapsed = collapsed.has(key);
        frag.appendChild(createGroupHeader(group, key, isCollapsed));
        if (isCollapsed) continue;
        for (const item of group.items) {
          frag.appendChild(createWorkItemCard(item, { grouped: true, detailed }));
        }
      }
      viewList.appendChild(frag);
    } else {
      const frag = document.createDocumentFragment();
      for (const item of items) {
        frag.appendChild(createWorkItemCard(item, { grouped: true, detailed }));
      }
      viewList.appendChild(frag);
    }
    updateListBar();
  }

  function openExternalUrl(url) {
    if (!url || !/^https?:\/\//i.test(url)) return;
    if (window.orca?.shell?.openExternal) {
      window.orca.shell.openExternal(url);
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }

  // 上層路徑：由最上層（需求）往下排，最後一列是目前這筆工項
  async function loadAncestorsForItem(item) {
    detailParents.innerHTML = '';
    detailParentsWrap.classList.add('hidden');
    if (!item) return;
    try {
      const res = await callWorker('tfs.getWorkItemAncestors', { id: item.id });
      if (!selectedItem || selectedItem.id !== item.id) return;
      const list = (res?.ancestors || []).slice().reverse();
      if (list.length === 0) return;

      const addGlyph = (row) => row.appendChild(el('span', 'parent-glyph'));
      list.forEach((p, idx) => {
        const row = el('div', 'parent-row');
        row.style.paddingLeft = `${idx * 14}px`;
        if (idx > 0) addGlyph(row);
        row.appendChild(el('span', `lvl-badge${p.isRequirement ? ' is-req' : ''}`, p.type || '工項'));

        const link = el('button', 'parent-link', `#${p.id} ${p.title}`);
        link.type = 'button';
        link.title = `在瀏覽器開啟 #${p.id}`;
        link.addEventListener('click', () => openExternalUrl(p.webUrl));
        row.appendChild(link);
        if (p.state) row.appendChild(el('span', 'parent-state', p.state));
        detailParents.appendChild(row);
      });

      // 目前工項
      const cur = el('div', 'parent-row is-current');
      cur.style.paddingLeft = `${list.length * 14}px`;
      addGlyph(cur);
      cur.appendChild(el('span', 'lvl-badge is-current', '目前'));
      cur.appendChild(el('span', 'parent-text', `#${item.id} ${item.title}`));
      detailParents.appendChild(cur);

      detailParentsWrap.classList.remove('hidden');
    } catch {
      // 取得失敗時不顯示上層資訊，不影響其他操作
    }
  }

  // 偵測目前視窗的 Agent：有就預設送給它，沒有就開新的 CLI
  async function loadCurrentAgentsForDetail() {
    const newLabel = `開新的 ${cfgAgent.value || 'claude'} CLI`;
    const setNewOnly = () => {
      detailAgentTarget.innerHTML = '';
      const opt = document.createElement('option');
      opt.value = '__NEW__';
      opt.textContent = newLabel;
      detailAgentTarget.appendChild(opt);
      detailAgentTarget.value = '__NEW__';
    };
    setNewOnly();
    btnRefreshAgents.classList.add('is-loading');
    try {
      const res = await callWorker('tfs.listCurrentAgents');
      const agents = res?.agents || [];
      if (agents.length === 0) return;
      const stateLabelMap = { waiting: '等待輸入', done: '已完成', working: '執行中', blocked: '待確認' };
      detailAgentTarget.innerHTML = '';
      for (const a of agents) {
        const opt = document.createElement('option');
        opt.value = a.terminalId;
        const name = a.title || a.agent || 'Agent';
        const st = stateLabelMap[a.state] || a.state || '';
        opt.textContent = `目前視窗：${name}${st ? `（${st}）` : ''}`;
        detailAgentTarget.appendChild(opt);
      }
      const newOpt = document.createElement('option');
      newOpt.value = '__NEW__';
      newOpt.textContent = newLabel;
      detailAgentTarget.appendChild(newOpt);
      const preferred = agents.find((a) => a.state === 'waiting' || a.state === 'done') || agents[0];
      detailAgentTarget.value = preferred.terminalId;
    } catch {
      setNewOnly();
    } finally {
      btnRefreshAgents.classList.remove('is-loading');
    }
  }

  function addInfoItem(label, iconName, value, { tip, wide = false } = {}) {
    if (!value) return;
    const wrap = el('div', `info-item${wide ? ' is-wide' : ''}`);
    const dt = el('dt');
    dt.appendChild(icon(iconName));
    dt.appendChild(document.createTextNode(label));
    const dd = el('dd', '', value);
    if (tip) dd.title = tip;
    wrap.append(dt, dd);
    detailInfo.appendChild(wrap);
  }

  function openDetail(item) {
    selectedItem = item;
    hideBanner();
    const t = typeInfo(item.type);

    // 標題區：類型、編號、狀態
    detailBadges.innerHTML = '';
    const typeBadge = el('span', `type-badge ${t.cls}`);
    typeBadge.appendChild(icon(t.icon));
    typeBadge.appendChild(document.createTextNode(item.type || '工項'));
    const idBtn = el('button', 'detail-id', `#${item.id}`);
    idBtn.id = 'detail-header-id';
    idBtn.type = 'button';
    idBtn.title = `複製工項編號 #${item.id}`;
    idBtn.addEventListener('click', () => copyWithFeedback(idBtn, `#${item.id}`, `已複製 #${item.id}`));
    detailBadges.append(typeBadge, idBtn, makeStatePill(item.state));

    detailTitle.textContent = item.title;

    detailProject.innerHTML = '';
    detailProject.className = `detail-project ${projectColorClass(item.projectName)}`;
    if (item.projectLabel || item.projectName) {
      detailProject.appendChild(el('span', 'pdot'));
      detailProject.appendChild(el('span', 'plabel', item.projectLabel || item.projectName));
      if (item.projectName && item.projectName !== item.projectLabel) {
        detailProject.appendChild(el('span', 'pcode', item.projectName));
      }
      detailProject.title = `專案：${item.projectLabel || ''}${item.projectName ? `（${item.projectName}）` : ''}`;
    }

    // 基本資訊
    detailInfo.innerHTML = '';
    addInfoItem('指派給', 'user', item.assignedTo || '未指派');
    addInfoItem('優先權', 'alert', item.priority ? `P${item.priority}` : '');
    if (item.changedDate) {
      addInfoItem('最後更新', 'clock', UI.relativeTime(item.changedDate), { tip: UI.formatDateTime(item.changedDate) });
    }
    if (item.createdDate) {
      addInfoItem('建立時間', 'clock', UI.formatDateTime(item.createdDate));
    }
    addInfoItem('Iteration', 'iteration', item.iterationPath, { wide: true });
    addInfoItem('Area', 'folder', item.areaPath, { wide: true });

    const isBug = item.type === 'Bug';
    const bodyText = stripHtml(isBug ? (item.reproSteps || item.description) : (item.description || item.reproSteps));
    detailDescTitle.lastChild.textContent = isBug ? '重現步驟 / 說明' : '說明';
    detailDesc.textContent = bodyText || '（無詳細說明）';
    detailDesc.classList.toggle('is-empty', !bodyText);

    btnDetailOpen.disabled = !(item.webUrl && /^https?:\/\//i.test(item.webUrl));
    launchAgentHint.textContent = '內容只會放進輸入框，不會自動送出，由你確認後按 Enter';
    loadAncestorsForItem(item);
    loadCurrentAgentsForDetail();
    showView('detail');
  }

  // --- Event Setup ---
  function setupEvents() {
    settingsCombo = createProjectCombo({
      input: cfgProject,
      clearBtn: cfgProjectClear,
      listEl: projectComboList,
      allLabel: '全部專案（留空）'
    });
    filterCombo = createProjectCombo({
      input: projectFilterInput,
      clearBtn: projectFilterClear,
      listEl: projectFilterList,
      allLabel: '所有專案（依專案分組顯示）',
      onSelect: (name) => {
        projectFilter = name || '__ALL__';
        updateFilterIndicators();
        refreshWorkItems();
      }
    });

    bannerClose.addEventListener('click', hideBanner);

    btnRefresh.addEventListener('click', () => {
      if (currentView !== 'list') returnToList();
      refreshWorkItems();
    });

    btnSettings.addEventListener('click', async () => {
      hideBanner();
      try {
        await loadConfigIntoForm();
      } catch (err) {
        showBanner(err.message || String(err), 'error');
      }
      showView('settings');
    });

    btnCloseSettings.addEventListener('click', () => {
      hideBanner();
      returnToList();
    });

    cfgAuthMode.addEventListener('change', updateAuthModeUI);

    const testLabel = btnTestConn.querySelector('.btn-label');
    btnTestConn.addEventListener('click', async () => {
      hideBanner();
      btnTestConn.disabled = true;
      btnTestConn.classList.add('is-loading');
      testLabel.textContent = '連線測試中…';
      try {
        const res = await callWorker('tfs.testConnection', {
          tfsUrl: cfgUrl.value,
          apiVersion: cfgApiVersion.value,
          allowInsecureTls: cfgInsecureTls.checked,
          authMode: cfgAuthMode.value,
          ...(cfgPat.value.trim() ? { pat: cfgPat.value.trim() } : {})
        });
        populateProjectsUI(res.projects || []);
        setStatus('connected');
        const count = (res.projects || []).length;
        let authNote = '';
        if (res.authMode === 'windows') {
          authNote = res.authUsed === 'windows'
            ? '（使用 Windows 整合驗證）'
            : '（Windows 驗證未通過，已改用 PAT）';
        }
        showBanner(`連線成功，已載入 ${count} 個專案${authNote}。預設專案留空會顯示所有專案。`, 'success');
      } catch (err) {
        setStatus('error', `連線失敗：${err.message || err}`);
        showBanner(err.message || String(err), 'error');
      } finally {
        btnTestConn.disabled = false;
        btnTestConn.classList.remove('is-loading');
        testLabel.textContent = '測試連線並載入專案';
      }
    });

    btnClearPat.addEventListener('click', async () => {
      try {
        await callWorker('tfs.clearPat');
        cfgPatStatus.textContent = '已清除 PAT';
        btnClearPat.classList.add('hidden');
      } catch (err) {
        showBanner(err.message || String(err), 'error');
      }
    });

    btnSaveSettings.addEventListener('click', async () => {
      hideBanner();
      btnSaveSettings.disabled = true;
      btnSaveSettings.textContent = '儲存中…';
      try {
        const projectToSave = settingsCombo.commit();
        await callWorker('tfs.saveConfig', {
          tfsUrl: cfgUrl.value,
          project: projectToSave,
          apiVersion: cfgApiVersion.value,
          allowInsecureTls: cfgInsecureTls.checked,
          defaultAgent: cfgAgent.value,
          // 留空代表用預設值；超出 50–5000 的數字由 worker 夾回範圍
          ...(cfgMaxItems.value.trim() === '' ? {} : { maxLoadedItems: Number(cfgMaxItems.value) }),
          authMode: cfgAuthMode.value,
          ...(cfgPat.value.trim() ? { pat: cfgPat.value.trim() } : {})
        });
        defaultProject = projectToSave || '';
        projectFilter = projectToSave || '__ALL__';
        if (filterCombo) filterCombo.setValue(projectToSave || '');
        updateFilterIndicators();
        showView('list');
        await refreshWorkItems();
      } catch (err) {
        showBanner(err.message || String(err), 'error');
      } finally {
        btnSaveSettings.disabled = false;
        btnSaveSettings.textContent = '儲存設定';
      }
    });

    // Filters（專案篩選由 filterCombo 處理）
    scopePills.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-scope]');
      if (!btn || btn.dataset.scope === scope) return;
      scope = btn.dataset.scope;
      setSegValue(scopePills, 'data-scope', scope);
      updateFilterIndicators();
      refreshWorkItems();
    });

    typePills.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-type]');
      if (!btn || btn.dataset.type === typeFilter) return;
      typeFilter = btn.dataset.type;
      setSegValue(typePills, 'data-type', typeFilter);
      updateFilterIndicators();
      refreshWorkItems();
    });

    // 狀態複選下拉
    stateBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setStatePopOpen(statePop.classList.contains('hidden'));
    });
    statePop.addEventListener('click', (e) => e.stopPropagation());
    statePop.addEventListener('change', (e) => {
      const cb = e.target;
      if (cb.getAttribute('data-all')) {
        selectedStates.clear(); // 「所有狀態」＝清除所有勾選
      } else {
        const st = cb.getAttribute('data-state');
        if (!st) return;
        if (cb.checked) selectedStates.add(st);
        else selectedStates.delete(st);
      }
      onStateSelectionChanged();
    });
    document.addEventListener('click', () => setStatePopOpen(false));
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !statePop.classList.contains('hidden')) {
        setStatePopOpen(false);
        stateBtn.focus();
      }
    });

    searchInput.addEventListener('input', () => {
      searchText = searchInput.value;
      updateFilterIndicators();
      clearTimeout(searchTimer);
      searchTimer = setTimeout(refreshWorkItems, 350);
    });
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        clearTimeout(searchTimer);
        refreshWorkItems();
      } else if (e.key === 'Escape' && searchInput.value) {
        e.preventDefault();
        searchClear.click();
      }
    });
    searchClear.addEventListener('click', () => {
      searchInput.value = '';
      searchText = '';
      clearTimeout(searchTimer);
      updateFilterIndicators();
      searchInput.focus();
      refreshWorkItems();
    });

    btnClearFilters.addEventListener('click', clearFilters);
    btnExpandAll.addEventListener('click', () => setAllGroups(true));
    btnCollapseAll.addEventListener('click', () => setAllGroups(false));
    viewModeSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-view]');
      if (!btn || btn.dataset.view === prefs.viewMode) return;
      prefs.viewMode = btn.dataset.view;
      savePrefs();
      renderList();
    });

    // Create View
    btnNew.addEventListener('click', async () => {
      hideBanner();
      if (projects.length === 0) {
        btnNew.disabled = true;
        try {
          const res = await callWorker('tfs.listProjects', {});
          populateProjectsUI(res.projects || []);
        } catch (err) {
          showBanner(err.message || String(err), 'error');
          return;
        } finally {
          btnNew.disabled = false;
        }
      }
      if (projectFilter !== '__ALL__' && Array.from(createProject.options).some((o) => o.value === projectFilter)) {
        createProject.value = projectFilter;
      }
      createTitle.value = '';
      createDesc.value = '';
      showView('create');
      createTitle.focus();
    });

    const closeCreate = () => {
      hideBanner();
      returnToList();
    };
    btnCloseCreate.addEventListener('click', closeCreate);
    btnCancelCreate.addEventListener('click', closeCreate);

    $('create-type-pills').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-type]');
      if (!btn) return;
      createType = btn.dataset.type;
      setSegValue($('create-type-pills'), 'data-type', createType);
      createDescLabel.textContent = createType === 'Bug' ? '重現步驟 / 說明 (Repro Steps)' : '說明 (Description)';
    });

    btnSubmitCreate.addEventListener('click', async () => {
      hideBanner();
      const targetProj = createProject.value;
      if (!targetProj) {
        showBanner('請選擇所屬專案。', 'error');
        return;
      }
      const title = createTitle.value.trim();
      if (!title) {
        showBanner('請輸入工項標題。', 'error');
        createTitle.focus();
        return;
      }
      btnSubmitCreate.disabled = true;
      btnSubmitCreate.textContent = '建立中…';
      try {
        const res = await callWorker('tfs.createWorkItem', {
          project: targetProj,
          type: createType,
          title,
          description: createDesc.value,
          priority: createPriority.value,
          assignToMe: createAssignMe.checked,
          iterationPath: createIteration.value
        });
        const created = res.item;
        // Adjust active filters if needed so the newly created item is visible in the list
        if (projectFilter !== '__ALL__' && created.projectName && projectFilter !== created.projectName) {
          projectFilter = created.projectName;
          if (filterCombo) filterCombo.setValue(created.projectName);
        }
        if (typeFilter !== 'All' && typeFilter !== created.type) {
          typeFilter = 'All';
          setSegValue(typePills, 'data-type', 'All');
        }
        if (scope === 'mine' && !createAssignMe.checked) {
          scope = 'all';
          setSegValue(scopePills, 'data-scope', 'all');
        }
        // 新建工項的狀態不在目前勾選的狀態內時，清除狀態篩選，才看得到剛建立的項目
        if (selectedStates.size > 0 && !selectedStates.has(created.state)) {
          selectedStates.clear();
          updateStateButton();
          renderStatePop();
        }
        updateFilterIndicators();

        // Optimistically prepend immediately, then sync with server while keeping banner
        allItems = [created, ...allItems.filter((i) => i.id !== created.id)];
        listState = 'ready';
        selectedItem = created;
        populateStateFilter(allItems);
        showView('list');
        applyStateFilter();
        content.scrollTop = 0;
        showBanner(`已建立 ${created.type} #${created.id}（${created.projectLabel}）：${created.title}`, 'success');
        await refreshWorkItems({ preserveBanner: true, ensureItem: created });
      } catch (err) {
        showBanner(err.message || String(err), 'error');
      } finally {
        btnSubmitCreate.disabled = false;
        btnSubmitCreate.textContent = '建立工項';
      }
    });

    // Detail View
    btnCloseDetail.addEventListener('click', () => {
      hideBanner();
      returnToList();
    });

    btnDetailOpen.addEventListener('click', () => {
      if (!selectedItem?.webUrl || !/^https?:\/\//i.test(selectedItem.webUrl)) return;
      openExternalUrl(selectedItem.webUrl);
    });

    btnDetailCopy.addEventListener('click', () => {
      if (!selectedItem) return;
      copyWithFeedback(btnDetailCopy, `#${selectedItem.id} ${selectedItem.title}`, '已複製編號與標題');
    });

    btnRefreshAgents.addEventListener('click', loadCurrentAgentsForDetail);

    const launchLabel = btnLaunchAgent.querySelector('span');
    btnLaunchAgent.addEventListener('click', async () => {
      if (!selectedItem) return;
      hideBanner();
      btnLaunchAgent.disabled = true;
      launchLabel.textContent = '傳送中…';
      try {
        const targetVal = detailAgentTarget.value;
        const payload = { ...selectedItem };
        if (targetVal && targetVal !== '__NEW__') {
          payload.terminalId = targetVal;
        }
        const res = await callWorker('tfs.launchAgent', payload);
        if (res.mode === 'existing') {
          showBanner(`#${selectedItem.id} 的內容已放入「${res.agent}」的輸入框，確認後請自行按 Enter 送出`, 'success');
        } else {
          const why = res.matchReason ? `（${res.matchReason}）` : '';
          showBanner(`已在工作區「${res.workspaceName}」${why}開啟新的 ${res.agent} CLI，#${selectedItem.id} 的內容已放入輸入框，確認後請自行按 Enter 送出`, 'success');
        }
      } catch (err) {
        showBanner(err.message || String(err), 'error');
      } finally {
        btnLaunchAgent.disabled = false;
        launchLabel.textContent = '傳送到聊天視窗';
        // 傳送後 Agent 清單可能改變（新開或已關閉），重新載入避免下次選到不存在的 Agent
        loadCurrentAgentsForDetail();
      }
    });
  }

  // --- Bootstrap ---
  async function init() {
    applyTheme(document.documentElement.classList.contains('light') ? 'light' : 'dark');
    if (window.orca?.on) {
      window.orca.on('theme', (t) => {
        if (t?.colorScheme) applyTheme(t.colorScheme);
      });
    }

    setupEvents();
    await loadPrefs();
    setSegValue(viewModeSeg, 'data-view', prefs.viewMode);
    showView('list');
    updateListBar();

    try {
      const cfg = await loadConfigIntoForm();
      const needsPat = cfg.authMode !== 'windows' && !cfg.hasPat;
      if (!cfg.tfsUrl || needsPat) {
        setStatus('unconfigured', '尚未設定 Azure DevOps 連線');
        showView('settings');
        showBanner('尚未設定連線。請填入 TFS Collection 網址並選擇認證方式（PAT 或 Windows 整合驗證）；預設專案可留空以檢視所有專案。', 'info');
      } else {
        await refreshWorkItems();
      }
    } catch (err) {
      setStatus('error', `連線失敗：${err.message || err}`);
      showView('settings');
      showBanner(err.message || String(err), 'error');
    }
  }

  window.addEventListener('DOMContentLoaded', init);
})();

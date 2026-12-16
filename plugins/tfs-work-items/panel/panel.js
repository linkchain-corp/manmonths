(() => {
  'use strict';

  const UI = window.TfsUi;

  // --- State ---
  let defaultProject = '';        // 設定頁的預設專案，用於「清除篩選」與第一次開啟
  // 查詢條件：range（all / orca / favorites / manual）、projects、types、stateMode、states、assignee、person、sort
  let query = UI.normalizeQuery(null);
  let orcaCtx = null;             // 目前 Orca 專案與關聯（orca.links.current）
  let orcaSupported = false;      // Host 是否支援 Orca 專案關聯
  let orcaNote = '';              // 自動關聯的提示（例如目前 Orca 專案尚未關聯）
  let filterOptions = { types: [], states: [], projectCount: 0, partial: false, key: '' }; // types: [{ name, color, projects }]
  let meInfo = null;              // 目前登入者（tfs.getMe，只用於顯示）
  let filterOptionsSeq = 0;
  const knownPeople = new Map();  // 帳號（小寫）-> { name, account }（取自已載入工項的指派對象與建立者）
  let listMeta = { total: 0, loaded: 0, truncated: false, hasMore: false }; // 伺服器回報的符合總數、已載入數、是否還有下一頁
  let listToken = '';             // 目前清單在 Worker 的代號（載入更多用）
  let syncState = 'idle';         // idle | refreshing | ok | error | cached
  let syncError = '';
  let syncedAt = 0;               // 目前資料的取得時間
  let fromCache = false;          // 目前畫面是快取資料（尚未向 TFS 更新）
  let loadingMore = false;
  // 效能與快取設定（由 tfs.getConfig 取得）
  let perf = { cacheEnabled: true, backgroundRefresh: true, autoRefreshMinutes: 0, pageSize: 200 };
  let autoRefreshTimer = null;
  let queryTimer = null;
  let searchText = '';
  let createType = 'Task';
  let projects = []; // [{ name, description, label }]
  let allItems = [];
  let items = [];
  let selectedItem = null;
  let chatDispatch = null;   // 工項詳情底部的「傳送至聊天」（chat-dispatch.js）
  let dispatchMap = null;    // 設定頁「聊天派送對應」
  let promptSettings = null; // 設定頁「AI 任務與 Prompt」（v1.8.0）
  let listSeq = 0;              // 只採用最後一次查詢的結果
  let inflightKey = '';         // 進行中查詢的條件；條件相同時不重複送出
  let lastKey = '';             // 目前畫面上結果的查詢條件
  let listState = 'idle';       // idle | loading | ready | error | blocked
  let listError = '';
  let blockedReason = '';       // 查詢範圍無法執行的原因（no-link / no-favorites / unsupported）
  let exactInfo = null;         // { id, notFound } 精確查詢 #ID 的結果
  let listScrollTop = 0;        // 離開清單時的捲動位置
  let currentView = 'list';
  let currentGroupKeys = [];

  // v1.9.0 專案頁籤：只切換目前查詢結果的顯示範圍，不改變查詢條件、不呼叫 TFS
  let activeTab = '';           // 目前頁籤：'' 為「全部」，否則為專案名稱
  let preSearchTab = '';        // 開始搜尋前的頁籤（清除搜尋後恢復）
  let tabSearch = '';           // 目前頁籤選擇所依據的搜尋文字
  let tabCollKey = '';          // 目前 Collection（頁籤選擇依 Collection 分開保存）
  let currentTabs = [];         // 依目前已取得的工項產生的專案頁籤 [{ key, name, label, count }]
  const tabScroll = new Map();  // 檢視鍵（版面＋頁籤）-> 捲動位置；只在同一份查詢結果內有效
  let listScrollView = '';      // 離開清單時的檢視鍵

  // 個人偏好：顯示模式、專案收合狀態、配色（第一階段），收藏、最近使用、查詢條件、自動關聯（第二階段）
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
  const syncStatus = $('sync-status');
  const liveRegion = $('live-region');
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
  const listLayoutSeg = $('list-layout');
  const projectTabsBar = $('project-tabs');
  const ptFixed = projectTabsBar.querySelector('.pt-fixed');
  const ptTrack = projectTabsBar.querySelector('.pt-track');
  const ptPrev = projectTabsBar.querySelector('.pt-prev');
  const ptNext = projectTabsBar.querySelector('.pt-next');
  const ptMore = $('pt-more');

  // Filters
  let settingsCombo = null; // 設定頁預設專案（可搜尋）
  const searchInput = $('search-input');
  const searchClear = $('search-clear');
  const filterGrid = $('filter-grid');
  const pkProject = $('pk-project');
  const pkType = $('pk-type');
  const pkState = $('pk-state');
  const pkAssignee = $('pk-assignee');
  const pkCreator = $('pk-creator');
  const pkPriority = $('pk-priority');
  const pkIteration = $('pk-iteration');
  const pkArea = $('pk-area');
  const pkTags = $('pk-tags');
  const pkCreated = $('pk-created');
  const pkChanged = $('pk-changed');
  const btnAdv = $('btn-adv');
  const advCount = $('adv-count');
  const advSummary = $('adv-summary');
  const advGrid = $('adv-grid');
  const exactNote = $('exact-note');
  const btnSort = $('btn-sort');
  const sortLabel = $('sort-label');
  const btnSortDir = $('btn-sort-dir');
  const sortDirIcon = $('sort-dir-icon');
  const pkPop = $('pk-pop');

  // Orca 專案關聯（設定頁）
  const cfgAutoLink = $('cfg-autolink');
  const linksSection = $('links-section');
  const linksCurrent = $('links-current');
  const linksSearch = $('links-search');
  const linksList = $('links-list');
  const btnLinksRefresh = $('btn-links-refresh');

  // 專案名稱管理（設定頁）
  const aliasSection = $('alias-section');
  const aliasSearch = $('alias-search');
  const aliasFilter = $('alias-filter');
  const aliasSummary = $('alias-summary');
  const btnAliasImport = $('btn-alias-import');
  const btnAliasExport = $('btn-alias-export');
  const aliasIoPanel = $('alias-io-panel');
  const aliasList = $('alias-list');
  const aliasActions = $('alias-actions');
  const aliasDirty = $('alias-dirty');
  const btnAliasDiscard = $('btn-alias-discard');
  const btnAliasSave = $('btn-alias-save');

  // 專案顯示順序（設定頁）
  const btnOrderReset = $('btn-order-reset');
  const pcModeSeg = $('pc-mode');
  const pcHues = $('pc-hues');
  const pcHueHint = $('pc-hue-hint');
  const pcPreview = $('pc-preview');
  const btnPcReset = $('btn-pc-reset');

  // 效能與快取（設定頁）
  const cfgCacheEnabled = $('cfg-cache-enabled');
  const cfgCacheTtl = $('cfg-cache-ttl');
  const cfgCacheMax = $('cfg-cache-max');
  const cacheUsage = $('cache-usage');
  const btnClearCache = $('btn-clear-cache');
  const cfgBgRefresh = $('cfg-bg-refresh');
  const cfgAutoRefresh = $('cfg-auto-refresh');
  const cfgPageSize = $('cfg-page-size');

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
  const detailAssignee = $('detail-assignee');
  const detailTabs = $('detail-tabs');
  const detailBody = $('detail-body');
  const detailSync = $('detail-sync');
  const detailTrail = $('detail-trail');
  const btnDetailUp = $('btn-detail-up');
  const detailUpLabel = $('detail-up-label');
  const btnDetailRefresh = $('btn-detail-refresh');
  const detailParents = $('detail-parents');
  const detailParentsWrap = $('detail-parents-wrap');
  const chatDispatchRoot = $('chat-dispatch');
  const dispatchMapRoot = $('dispatch-map');
  const promptSettingsRoot = $('prompt-settings');
  const btnDetailOpen = $('btn-detail-open');
  const btnDetailCopy = $('btn-detail-copy');
  const btnCloseDetail = $('btn-close-detail');

  // --- Helpers ---
  function callWorker(method, input, options) {
    if (!window.orca || !window.orca.plugin) {
      return Promise.reject(new Error('Orca Plugin Bridge 尚未就緒'));
    }
    return options ? window.orca.plugin.request(method, input, options) : window.orca.plugin.request(method, input);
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

  const BANNER_ICONS = { info: 'info', success: 'success', error: 'alert', warn: 'alert', warning: 'alert' };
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
    Picker.close();
    if (currentView === 'list' && name !== 'list') {
      listScrollTop = content.scrollTop;
      listScrollView = viewKey();
    }
    if (currentView === 'detail' && name !== 'detail') leaveDetail(); // 釋放詳情的圖片與預覽
    currentView = name;
    const isList = name === 'list';
    viewList.classList.toggle('hidden', !isList);
    filtersBar.classList.toggle('hidden', !isList);
    listBar.classList.toggle('hidden', !isList);
    projectTabsBar.classList.toggle('hidden', !isList || !isTabsLayout());
    content.classList.toggle('is-list', isList);
    content.classList.toggle('is-detail', name === 'detail'); // 詳情：固定資訊區＋頁籤，內容區自己捲動
    viewSettings.classList.toggle('hidden', name !== 'settings');
    viewCreate.classList.toggle('hidden', name !== 'create');
    viewDetail.classList.toggle('hidden', name !== 'detail');
    if (!isList) content.scrollTop = 0;
  }

  // 回到清單：保留篩選條件、專案展開狀態與捲動位置
  function returnToList() {
    showView('list');
    applyStateFilter();
    // 離開期間背景更新使目前專案消失（回到「全部」）時，不套用另一個頁籤的捲動位置
    const top = viewKey() === listScrollView ? listScrollTop : (tabScroll.get(viewKey()) || 0);
    content.scrollTop = top;
    requestAnimationFrame(() => { content.scrollTop = top; });
  }

  function applyTheme(colorScheme) {
    const isLight = colorScheme === 'light';
    document.body.classList.toggle('light', isLight);
    document.body.classList.toggle('dark', !isLight);
  }

  // --- 個人偏好：保存在外掛自己的儲存區（storage:own，只在本機），並鏡像到 localStorage 加快開啟 ---
  // 讀取順序：外掛儲存區 → localStorage → 第一階段嘗試寫入的設定鍵（只讀，用於升級）
  async function loadPrefs() {
    let raw = null;
    try {
      const res = await withTimeout(callWorker('prefs.get'), 5000);
      if (res && res.prefs && typeof res.prefs === 'object') raw = res.prefs;
    } catch { /* Worker 尚未就緒或不支援 */ }
    if (!raw) {
      try {
        const s = window.localStorage.getItem(PREFS_LOCAL_KEY);
        if (s) raw = JSON.parse(s);
      } catch { /* 無法使用 localStorage */ }
    }
    if (!raw) {
      try {
        const v = await window.orca?.settings?.get?.(PREFS_SETTINGS_KEY);
        if (v && typeof v === 'object') raw = v;
      } catch { /* Host 不允許未宣告的設定鍵 */ }
    }
    prefs = UI.normalizePrefs(raw);
  }

  function flushPrefs() {
    clearTimeout(prefsTimer);
    prefsTimer = null;
    try { window.localStorage.setItem(PREFS_LOCAL_KEY, JSON.stringify(prefs)); } catch { /* ignore */ }
    callWorker('prefs.set', { prefs }).catch(() => { /* 保留 localStorage 的副本 */ });
  }

  function savePrefs() {
    clearTimeout(prefsTimer);
    prefsTimer = setTimeout(flushPrefs, 300);
  }

  window.addEventListener('pagehide', () => { if (prefsTimer) flushPrefs(); });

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

  // ---- 第三階段追加：個人化專案配色（只改 body 的 data 屬性，由 CSS 套用；不重繪清單、不呼叫 TFS） ----
  const COLOR_MODE_LABELS = { multi: '多色', tonal: '同色系', uniform: '統一' };
  const COLOR_HUE_LABELS = {
    blue: '藍色', teal: '青綠色', green: '綠色', amber: '琥珀色', orange: '橘色',
    rose: '玫瑰色', purple: '紫色', magenta: '洋紅色', gray: '灰色'
  };
  const HUE_VARS = { blue: '--p0', teal: '--p1', green: '--p2', amber: '--p3', orange: '--p4', rose: '--p5', purple: '--p6', magenta: '--p7', gray: '--p8' };

  function applyProjectColorPrefs() {
    document.body.dataset.pcMode = prefs.colorMode;
    document.body.dataset.pcHue = prefs.colorHue;
  }

  function setProjectColorPrefs(patch) {
    prefs = { ...prefs, ...patch };
    applyProjectColorPrefs();
    savePrefs();
    renderColorSettings();
  }

  function renderColorSettings() {
    if (!pcModeSeg) return;
    pcModeSeg.querySelectorAll('button[data-mode]').forEach((b) => {
      const on = b.dataset.mode === prefs.colorMode;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    });
    const hueOn = prefs.colorMode !== 'multi';
    if (!pcHues.childElementCount) {
      for (const h of UI.COLOR_HUES) {
        const b = el('button', 'pc-hue');
        b.type = 'button';
        b.dataset.hue = h;
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-label', COLOR_HUE_LABELS[h]);
        b.title = COLOR_HUE_LABELS[h];
        b.style.setProperty('--sw', `var(${HUE_VARS[h]})`);
        pcHues.appendChild(b);
      }
    }
    pcHues.querySelectorAll('button[data-hue]').forEach((b) => {
      const on = b.dataset.hue === prefs.colorHue;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on && hueOn ? 0 : -1;
      b.disabled = !hueOn;
    });
    pcHues.classList.toggle('is-disabled', !hueOn);
    pcHues.setAttribute('aria-disabled', String(!hueOn));
    pcHueHint.textContent = hueOn
      ? `目前：${COLOR_MODE_LABELS[prefs.colorMode]} · ${COLOR_HUE_LABELS[prefs.colorHue]}`
      : '多色模式依專案自動分配 8 種色系；改用「同色系」或「統一」時才使用主要色系。';
    btnPcReset.disabled = prefs.colorMode === 'multi' && prefs.colorHue === 'blue';
    renderColorPreview();
  }

  // 預覽：用目前順序的前 4 個專案（沒有專案時用範例名稱），呈現分組標題（展開／收合）與工項卡片
  function renderColorPreview() {
    pcPreview.textContent = '';
    const names = projects.length ? fullProjectOrder().slice(0, 4) : [];
    const rows = names.length
      ? names.map((n) => ({ label: projectLabelOf(n), cls: projectColorClass(n) }))
      : ['專案 A', '專案 B', '專案 C', '專案 D'].map((label, i) => ({ label, cls: `pc-${i}` }));
    rows.forEach((r, i) => {
      const collapsed = i > 0;
      const g = el('div', `pv-group ${r.cls}${collapsed ? ' is-collapsed' : ''}`);
      g.setAttribute('aria-expanded', String(!collapsed));
      g.setAttribute('aria-hidden', 'true');
      g.appendChild(icon('chevron-right', 'chev'));
      const text = el('span', 'g-text');
      text.appendChild(el('span', 'g-label', r.label));
      g.append(text, el('span', 'g-count', String(12 - i * 3)));
      pcPreview.appendChild(g);
      if (!collapsed) {
        const card = el('div', `pv-card ${r.cls}`);
        card.setAttribute('aria-hidden', 'true');
        card.append(el('span', 'pdot'), el('span', '', '#1234 工項卡片的專案識別色'));
        pcPreview.appendChild(card);
      }
    });
  }

  function onColorRadioKey(e, items, pick) {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const list = [...items];
    const cur = list.findIndex((b) => b.getAttribute('aria-checked') === 'true');
    const step = e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1;
    const next = list[(cur + step + list.length) % list.length];
    pick(next);
    next.focus();
  }

  // ---- 設定頁：區塊依標題展開／收合（記住狀態；預設全部展開） ----
  const settingsSections = new Map(); // id → { sec, btn, body }

  function setupSettingsSections() {
    document.querySelectorAll('#view-settings .form-section').forEach((sec) => {
      const title = sec.querySelector(':scope > .form-section-title');
      if (!sec.id || !title) return;
      const body = el('div', 'fs-body');
      body.id = `${sec.id}-body`;
      while (title.nextSibling) body.appendChild(title.nextSibling);
      sec.appendChild(body);
      const label = title.textContent.trim();
      const btn = el('button', 'fs-toggle');
      btn.type = 'button';
      btn.setAttribute('aria-controls', body.id);
      btn.append(icon('chevron-right', 'chev'), el('span', '', label));
      title.textContent = '';
      title.appendChild(btn);
      btn.addEventListener('click', () => setSectionCollapsed(sec.id, btn.getAttribute('aria-expanded') === 'true'));
      settingsSections.set(sec.id, { sec, btn, body, label });
    });
    applySettingsSections();
  }

  function applySettingsSections() {
    for (const [id, s] of settingsSections) {
      const collapsed = prefs.settingsCollapsed.includes(id);
      s.sec.classList.toggle('is-collapsed', collapsed);
      s.body.hidden = collapsed;
      s.btn.setAttribute('aria-expanded', String(!collapsed));
      s.btn.title = `${collapsed ? '展開' : '收合'}「${s.label}」`;
    }
  }

  function setSectionCollapsed(id, collapsed) {
    const has = prefs.settingsCollapsed.includes(id);
    if (has === collapsed) return;
    prefs.settingsCollapsed = collapsed ? [...prefs.settingsCollapsed, id] : prefs.settingsCollapsed.filter((x) => x !== id);
    applySettingsSections();
    savePrefs();
  }

  // 從其他地方跳到設定頁的某個區塊時，先展開它
  function expandSection(id) { setSectionCollapsed(id, false); }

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

  // 工項類型的圖示與顏色：常見類型（含中文名稱）有固定圖示；自訂類型用 TFS 回傳的類型顏色
  const TYPE_KINDS = [
    [/^(bug|錯誤|缺陷|臭蟲)$/i, 'bug', 'bug'],
    [/^(task|工作|任務)$/i, 'task', 'task'],
    [/^(epic|史詩)$/i, 'epic', 'epic'],
    [/^(feature|功能)$/i, 'feature', 'feature'],
    [/^(user story|product backlog item|requirement|backlog item|需求|使用者故事|產品待辦項目)$/i, 'story', 'story'],
    [/^(issue|impediment|問題|障礙|議題)$/i, 'issue', 'issue'],
    [/^(test case|測試案例)$/i, 'test', 'testcase']
  ];
  function typeInfo(type) {
    const name = String(type || '').trim();
    for (const [re, kind, ic] of TYPE_KINDS) if (re.test(name)) return { icon: ic, cls: `is-${kind}`, kind, color: '' };
    const meta = filterOptions.types.find((t) => t.name === name);
    return { icon: 'item', cls: 'is-custom', kind: 'custom', color: (meta && meta.color) || '' };
  }

  function applyTypeColor(node, t) {
    if (t.color) node.style.setProperty('--type-c', t.color);
  }

  function makeStatePill(state) {
    const s = el('span', `state tone-${UI.stateTone(state)}`, state || '—');
    s.title = `狀態：${state || '未知'}`;
    return s;
  }

  // sourceUrl：這份專案清單所屬的 Collection 網址（測試連線時是表單上尚未儲存的網址）
  function populateProjectsUI(list, sourceUrl = currentTfsUrl) {
    if (!Array.isArray(list) || list.length === 0) return;
    const nextUrl = window.TfsSettingsSave.normUrl(sourceUrl);
    // 換成另一個 Collection 的專案清單：舊 Collection 的名稱編輯不能套用到新清單，捨棄並說明
    if (aliasDrafts.size && aliasDraftsUrl !== null && aliasDraftsUrl !== nextUrl) {
      const n = aliasDrafts.size;
      aliasDrafts.clear();
      aliasDraftsUrl = null;
      showBanner(`專案清單已換成另一個 Collection，原本 ${n} 個尚未儲存的專案名稱編輯屬於舊的 Collection，已捨棄。`, 'warning');
    }
    projectsUrl = nextUrl;
    projects = list;
    ensureProjectColors(projects.map((p) => p.name));

    // 1. 手動選的專案若已不存在（刪除或改名）就移除，避免查詢不存在的專案
    if (query.range === 'manual') {
      const valid = query.projects.filter((n) => projects.some((p) => p.name === n));
      if (valid.length !== query.projects.length) {
        query.projects = valid;
        if (!valid.length) query.range = 'all';
        prefs.query = JSON.parse(JSON.stringify(UI.normalizeQuery(query)));
        savePrefs();
      }
    }
    updateFilterButtons();
    Picker.refresh();

    // 2. Create form dropdown：收藏的專案排在前面
    const prevCreate = createProject.value;
    createProject.innerHTML = '';
    const favSet = new Set(prefs.favorites);
    const ordered = [...projects.filter((p) => favSet.has(p.name)), ...projects.filter((p) => !favSet.has(p.name))];
    for (const p of ordered) {
      const opt = document.createElement('option');
      opt.value = p.name;
      const display = projectDisplayText(p);
      opt.textContent = `${favSet.has(p.name) ? '★ ' : ''}${display !== p.name ? `${display} (${p.name})` : p.name}`;
      opt.title = projectTitle(p);
      createProject.appendChild(opt);
    }
    const single = resolveRange().projects;
    if (prevCreate && Array.from(createProject.options).some((o) => o.value === prevCreate)) {
      createProject.value = prevCreate;
    } else if (single && single.length === 1 && Array.from(createProject.options).some((o) => o.value === single[0])) {
      createProject.value = single[0];
    }

    // 3. 設定頁預設專案：專案清單更新後，重新顯示目前選擇（標籤可能從名稱變成描述或自訂名稱）
    if (settingsCombo) settingsCombo.setValue(settingsCombo.getValue());
    if (currentView === 'settings') {
      renderAliases();
      renderColorPreview();
    }
  }

  // --- Searchable project combobox（設定頁與首頁篩選共用）---
  const COMBO_MAX_ITEMS = 50;

  function truncateChars(text, max = 20) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    const chars = Array.from(clean);
    return chars.length > max ? `${chars.slice(0, max).join('')}…` : clean;
  }

  // 顯示文字：自訂別名 → 描述（最多 20 字）→ 原始名稱。別名只用於顯示與搜尋，查詢一律用 p.name
  function projectDisplayText(p) {
    if (!p) return '';
    if (p.alias) return truncateChars(p.alias, 40);
    return truncateChars(p.description || p.name || '', 20);
  }

  // 次要文字：原始案號／專案名稱（與主要文字相同時不顯示）
  function projectSubText(p) {
    if (!p) return '';
    return p.name !== projectDisplayText(p) ? p.name : '';
  }

  function projectTitle(p) {
    if (!p) return '';
    const lines = [p.alias ? `${p.alias}（自訂名稱）` : '', `TFS 專案：${p.name}`, p.description ? `描述：${p.description}` : ''];
    return lines.filter(Boolean).join('\n');
  }

  // 依原始名稱找專案並取顯示文字；不在目錄中的就顯示原始名稱
  function projectLabelOf(name) {
    const p = findProjectByName(name);
    return p ? projectDisplayText(p) : String(name || '');
  }

  // 搜尋：原始案號／名稱、描述、自訂別名
  function projectHaystack(p) {
    return [p.name, p.description || '', p.alias || ''].map((t) => t.toLowerCase());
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
    const hit = (p) => projectHaystack(p).some((t) => t.includes(q));
    const starts = (p) => projectHaystack(p).some((t) => t.startsWith(q));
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
        input.title = projectTitle(p);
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
        addNote('找不到符合的專案（可搜尋專案名稱、描述或自訂名稱）');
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
          highlightInto(sub, truncateChars(projectSubText(row.p) || row.p.name, 30), query);
          el.appendChild(sub);
          el.dataset.name = row.p.name;
          el.title = projectTitle(row.p);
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
    currentTfsUrl = cfg.tfsUrl || '';
    onCollectionMaybeChanged();
    cfgAuthMode.value = cfg.authMode === 'windows' ? 'windows' : 'pat';
    updateAuthModeUI();
    if (settingsCombo) settingsCombo.setValue(cfg.project || '');
    cfgApiVersion.value = cfg.apiVersion || '5.0';
    cfgInsecureTls.checked = Boolean(cfg.allowInsecureTls);
    cfgMaxItems.value = cfg.maxLoadedItems || 1000;
    perf = {
      cacheEnabled: cfg.cacheEnabled !== false,
      backgroundRefresh: cfg.backgroundRefresh !== false,
      autoRefreshMinutes: Number(cfg.autoRefreshMinutes) || 0,
      pageSize: Number(cfg.pageSize) || 200
    };
    cfgCacheEnabled.checked = perf.cacheEnabled;
    cfgCacheTtl.value = cfg.cacheTtlDays || 7;
    cfgCacheMax.value = cfg.cacheMaxMB || 200;
    cfgBgRefresh.checked = perf.backgroundRefresh;
    // Orca 設定頁可輸入任意分鐘數：選單沒有的值就加入
    if (![...cfgAutoRefresh.options].some((o) => o.value === String(perf.autoRefreshMinutes))) {
      const opt = document.createElement('option');
      opt.value = String(perf.autoRefreshMinutes);
      opt.textContent = `每 ${perf.autoRefreshMinutes} 分鐘`;
      cfgAutoRefresh.appendChild(opt);
    }
    cfgAutoRefresh.value = String(perf.autoRefreshMinutes);
    cfgPageSize.value = perf.pageSize;
    scheduleAutoRefresh();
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
    orcaSupported = Boolean(cfg.orcaLinksSupported);
    cfgAutoLink.checked = prefs.autoLink;
    linksSection.classList.toggle('is-unsupported', !orcaSupported);
    return cfg;
  }

  // ---------------------------------------------------------------------------
  // 共用浮動選單：專案、類型、狀態、指派、排序、搜尋紀錄、關聯設定都用同一套操作方式
  //   - 可搜尋（searchable）、全選／清除（multi）、顯示已選數量
  //   - 選取後立即套用（由呼叫端排程查詢，不需要額外的搜尋按鈕）
  //   - position: fixed，依可視範圍決定往下或往上展開，不會超出畫面
  // ---------------------------------------------------------------------------
  const Picker = (() => {
    let cfg = null;
    let rows = [];
    let active = -1;
    let searchEl = null;
    let listEl = null;
    let countEl = null;
    let actionEls = [];
    let text = '';
    let composing = false;

    const isOpen = (anchor) => Boolean(cfg) && (!anchor || cfg.anchor === anchor);

    function close({ refocus = false } = {}) {
      if (!cfg) return;
      const c = cfg;
      cfg = null;
      rows = [];
      pkPop.classList.add('hidden');
      pkPop.textContent = '';
      c.anchor.setAttribute('aria-expanded', 'false');
      if (c.onClose) c.onClose();
      if (refocus && !c.keepFocus) c.anchor.focus({ preventScroll: true });
    }

    function open(config) {
      if (cfg && cfg.anchor === config.anchor) {
        close({ refocus: true });
        return;
      }
      close();
      cfg = config;
      text = '';
      active = -1;
      config.anchor.setAttribute('aria-expanded', 'true');
      pkPop.classList.remove('hidden');
      pkPop.setAttribute('aria-label', config.title || '選單');
      build();
      position();
      if (config.keepFocus) return;
      if (searchEl) searchEl.focus({ preventScroll: true });
      else pkPop.focus({ preventScroll: true });
    }

    function build() {
      pkPop.textContent = '';
      searchEl = null;
      countEl = null;
      actionEls = [];
      if (cfg.searchable) {
        const wrap = el('div', 'pk-search');
        searchEl = el('input', 'control');
        searchEl.type = 'search';
        searchEl.autocomplete = 'off';
        searchEl.spellcheck = false;
        searchEl.placeholder = cfg.placeholder || '搜尋…';
        searchEl.setAttribute('aria-label', cfg.placeholder || '搜尋選項');
        searchEl.addEventListener('compositionstart', () => { composing = true; });
        searchEl.addEventListener('compositionend', () => {
          composing = false;
          text = searchEl.value;
          active = 0;
          render();
          if (cfg && cfg.onSearch) cfg.onSearch(text.trim());
        });
        searchEl.addEventListener('input', (e) => {
          if (composing || e.isComposing) return; // 中文組字完成後才篩選
          text = searchEl.value;
          active = 0;
          render();
          if (cfg && cfg.onSearch) cfg.onSearch(text.trim());
        });
        wrap.appendChild(searchEl);
        pkPop.appendChild(wrap);
      }
      const makeActs = (container) => {
        for (const a of cfg.actions || []) {
          const b = el('button', 'pk-act', a.label);
          b.type = 'button';
          if (a.title) b.title = a.title;
          b.addEventListener('mousedown', (e) => e.preventDefault());
          b.addEventListener('click', () => {
            a.run(text.trim());
            if (!cfg) return;
            if (a.close) close({ refocus: true });
            else { render(); position(); }
          });
          actionEls.push({ b, a });
          container.appendChild(b);
        }
      };
      if (cfg.multi) {
        const bar = el('div', 'pk-bar');
        countEl = el('span', 'pk-count');
        countEl.setAttribute('aria-live', 'polite');
        bar.appendChild(countEl);
        makeActs(bar);
        pkPop.appendChild(bar);
      }
      listEl = el('div', 'pk-list');
      listEl.setAttribute('role', 'listbox');
      if (cfg.multi) listEl.setAttribute('aria-multiselectable', 'true');
      pkPop.appendChild(listEl);
      if (cfg.extra) {
        // 自訂內容（例如日期輸入、標籤比對方式）；只建立一次，避免輸入中被重繪
        const box = el('div', 'pk-extra');
        cfg.extra(box);
        pkPop.appendChild(box);
      }
      if (cfg.footer || (!cfg.multi && (cfg.actions || []).length)) {
        const foot = el('div', 'pk-foot');
        foot.appendChild(el('span', '', cfg.footer || ''));
        if (!cfg.multi) makeActs(foot);
        pkPop.appendChild(foot);
      }
      render();
    }

    function render() {
      if (!cfg) return;
      const q = text.trim();
      const sections = cfg.sections(q) || [];
      listEl.textContent = '';
      rows = [];
      for (const sec of sections) {
        if (!sec) continue;
        const list = sec.items || [];
        if (!list.length && !sec.note) continue;
        if (sec.title) listEl.appendChild(el('div', 'pk-sec', sec.title));
        if (!list.length) {
          listEl.appendChild(el('div', 'pk-note', sec.note));
          continue;
        }
        for (const it of list) rows.push(makeRow(it, q));
        if (sec.more) listEl.appendChild(el('div', 'pk-note', sec.more));
      }
      if (!rows.length && !listEl.childElementCount) listEl.appendChild(el('div', 'pk-note', cfg.emptyText || '沒有符合的項目'));
      if (countEl && cfg.count) {
        const c = cfg.count();
        countEl.textContent = c.text;
        countEl.classList.toggle('is-set', Boolean(c.set));
      }
      for (const { b, a } of actionEls) b.disabled = Boolean(a.disabled && a.disabled(q));
      if (active >= rows.length) active = rows.length - 1;
      if (active < 0) active = Math.max(0, rows.findIndex((r) => r.item.checked));
      setActive(active, false);
    }

    function makeRow(it, q) {
      const kind = it.kind === 'radio' ? 'is-radio' : it.kind === 'plain' ? 'is-plain' : 'is-check';
      const row = el('div', `pk-row ${kind}${it.checked ? ' checked' : ''}${it.disabled ? ' is-disabled' : ''}`);
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(Boolean(it.checked)));
      if (it.disabled) row.setAttribute('aria-disabled', 'true');
      row.id = `pk-opt-${rows.length}`;
      if (it.title) row.title = it.title;
      row.appendChild(el('span', 'pk-mark'));
      if (it.color) row.appendChild(el('span', `pk-dot ${it.color}`));
      if (it.icon) row.appendChild(icon(it.icon, it.iconCls || ''));
      if (it.iconColor) row.style.setProperty('--type-c', it.iconColor);
      const textEl = el('span', 'pk-text');
      const main = el('span', 'pk-main');
      highlightInto(main, it.label, q);
      textEl.appendChild(main);
      if (it.sub) {
        const sub = el('span', 'pk-sub');
        highlightInto(sub, it.sub, q);
        textEl.appendChild(sub);
      }
      row.appendChild(textEl);
      if (it.side) {
        const b = el('button', `pk-side${it.side.on ? ' is-on' : ''}`);
        b.type = 'button';
        b.tabIndex = -1;
        b.title = it.side.title;
        b.setAttribute('aria-label', it.side.title);
        if (it.side.on !== undefined) b.setAttribute('aria-pressed', String(Boolean(it.side.on)));
        b.appendChild(icon(it.side.icon));
        b.addEventListener('mousedown', (e) => e.preventDefault());
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          it.side.onClick();
          if (cfg) { render(); position(); }
        });
        row.appendChild(b);
      }
      row.addEventListener('mousedown', (e) => e.preventDefault()); // 保持輸入框焦點
      row.addEventListener('click', () => pick(it));
      const index = rows.length;
      row.addEventListener('mousemove', () => { if (active !== index) setActive(index, false); });
      listEl.appendChild(row);
      return { el: row, item: it };
    }

    function setActive(idx, scroll = true) {
      rows.forEach((r, i) => r.el.classList.toggle('active', i === idx));
      active = idx;
      const target = searchEl || (cfg && cfg.keepFocus ? cfg.anchor : pkPop);
      if (rows[idx]) {
        target.setAttribute('aria-activedescendant', rows[idx].el.id);
        if (scroll) rows[idx].el.scrollIntoView({ block: 'nearest' });
      } else target.removeAttribute('aria-activedescendant');
    }

    function move(step) {
      if (!rows.length) return;
      let i = active;
      for (let n = 0; n < rows.length; n++) {
        i = (i + step + rows.length) % rows.length;
        if (!rows[i].item.disabled) break;
      }
      setActive(i);
    }

    function pick(it) {
      if (!cfg || !it || it.disabled) return;
      const res = cfg.onPick(it);
      if (!cfg) return;
      if (res === 'keep') { render(); position(); return; }
      if (!cfg.multi || res === 'close') close({ refocus: true });
      else { render(); position(); }
    }

    // 鍵盤：↑↓ 移動、Enter／空白鍵選取、Esc 關閉；組字中不處理
    function handleKey(e) {
      if (!cfg || e.isComposing || composing) return false;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        move(e.key === 'ArrowDown' ? 1 : -1);
        return true;
      }
      if (e.key === 'Enter' || (e.key === ' ' && document.activeElement === pkPop)) {
        if (rows[active]) {
          e.preventDefault();
          pick(rows[active].item);
          return true;
        }
        return false;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close({ refocus: true });
        return true;
      }
      if (e.key === 'Tab') close();
      return false;
    }

    function position() {
      if (!cfg) return;
      const r = cfg.anchor.getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const vh = document.documentElement.clientHeight;
      const width = Math.min(Math.max(r.width, cfg.minWidth || 230), vw - 16);
      const left = Math.min(Math.max(8, cfg.alignRight ? r.right - width : r.left), Math.max(8, vw - width - 8));
      const below = vh - r.bottom - 8;
      const above = r.top - 8;
      const placeBelow = below >= 200 || below >= above;
      const maxH = Math.max(110, Math.min(cfg.maxHeight || 380, (placeBelow ? below : above) - 4));
      pkPop.style.width = `${width}px`;
      pkPop.style.left = `${left}px`;
      pkPop.style.maxHeight = `${maxH}px`;
      if (placeBelow) {
        pkPop.style.top = `${Math.round(r.bottom + 4)}px`;
        pkPop.style.bottom = 'auto';
      } else {
        pkPop.style.top = 'auto';
        pkPop.style.bottom = `${Math.round(vh - r.top + 4)}px`;
      }
    }

    pkPop.tabIndex = -1;
    pkPop.addEventListener('keydown', (e) => {
      // 自訂內容中的輸入框（日期等）自己處理方向鍵與 Enter
      if (e.target.closest && e.target.closest('.pk-extra') && e.key !== 'Escape') return;
      if (handleKey(e)) e.stopPropagation();
    });
    document.addEventListener('pointerdown', (e) => {
      if (!cfg) return;
      if (pkPop.contains(e.target) || cfg.anchor.contains(e.target)) return;
      close();
    }, true);
    window.addEventListener('resize', () => position());
    content.addEventListener('scroll', () => {
      if (cfg && content.contains(cfg.anchor)) position();
    });

    return {
      open,
      close,
      isOpen,
      handleKey,
      refresh() { if (cfg) { render(); position(); } },
      text: () => text.trim()
    };
  })();

  // ---------------------------------------------------------------------------
  // 查詢條件
  // ---------------------------------------------------------------------------
  const SORT_FIELDS = UI.SORT_FIELDS;
  const sortInfo = (field) => SORT_FIELDS.find((f) => f.value === field) || SORT_FIELDS[0];
  const STATE_MODE_LABEL = { open: '未結案', closed: '已結案', all: '全部狀態' };
  const PRIORITY_LABEL = { 1: '1（最高）', 2: '2', 3: '3', 4: '4（最低）' };

  function knownFavorites() {
    if (!projects.length) return prefs.favorites.slice();
    return prefs.favorites.filter((n) => projects.some((p) => p.name === n));
  }

  function orcaForResolve() {
    if (!orcaSupported) return { supported: false, tfsProjects: [] };
    return orcaCtx || { supported: true, tfsProjects: [] };
  }

  function resolveRange() {
    return UI.resolveProjects(query, { favorites: knownFavorites(), orca: orcaForResolve() });
  }

  function orcaProjectName() {
    return orcaCtx?.orcaProject?.name || orcaCtx?.workspaceName || '';
  }

  // 查詢範圍的簡短說明
  function rangeText() {
    if (query.range === 'manual') {
      if (query.projects.length === 1) {
        const p = findProjectByName(query.projects[0]);
        return p ? projectDisplayText(p) : query.projects[0];
      }
      return `${query.projects.length} 個專案`;
    }
    if (query.range === 'favorites') return `收藏專案（${knownFavorites().length}）`;
    if (query.range === 'orca') {
      const name = orcaProjectName();
      const n = orcaCtx?.tfsProjects?.length || 0;
      if (!orcaSupported) return 'Orca 專案（不支援）';
      if (!name) return 'Orca：沒有開啟的專案';
      return n ? `Orca：${name}（${n}）` : `Orca：${name}（未關聯）`;
    }
    return '所有專案';
  }

  function rangeTitle() {
    const names = (list) => list.map((n) => {
      const p = findProjectByName(n);
      const d = p ? projectDisplayText(p) : n;
      return d !== n ? `${d}（${n}）` : n;
    }).join('\n');
    if (query.range === 'manual') return `查詢的專案：\n${names(query.projects)}`;
    if (query.range === 'favorites') return `收藏專案：\n${names(knownFavorites()) || '（尚未收藏）'}`;
    if (query.range === 'orca') {
      const list = orcaCtx?.tfsProjects || [];
      return `目前 Orca 專案「${orcaProjectName() || '—'}」關聯的 TFS 專案：\n${list.length ? names(list) : '（尚未關聯）'}`;
    }
    return '查詢所有專案（依專案分組顯示）';
  }

  function typeSummary() {
    return UI.summarizeSelection(query.types, { total: filterOptions.types.length, emptyText: '全部類型', allText: '全部類型（已選 {n} 種）' });
  }

  function stateChoices() {
    // closed／open：在任一專案（的某個類型）是否為已結案／未結案；同名狀態在不同專案分類不同時兩者皆為 true
    const list = filterOptions.states.map((s) => ({
      name: s.name, closed: Boolean(s.closed), open: s.open === undefined ? !s.closed : Boolean(s.open), types: s.types || [], projects: s.projects || []
    }));
    const add = (name) => { if (name && !list.some((s) => s.name === name)) list.push({ name, closed: false, open: true, unknown: true }); };
    for (const it of allItems) add(it.state);
    for (const s of query.states) add(s);
    if (query.stateMode === 'all') return list;
    return list.filter((s) => (query.stateMode === 'closed' ? s.closed : s.open));
  }

  function stateSummary() {
    const mode = STATE_MODE_LABEL[query.stateMode];
    if (!query.states.length) return { text: mode, state: query.stateMode === 'open' ? 'none' : 'set' };
    const s = UI.summarizeSelection(query.states, { total: stateChoices().length, allText: `${mode}：全部 {n} 種` });
    return { text: s.text, state: 'set' };
  }

  function assigneeSummary() {
    const s = UI.summarizePeople(query.assignees, { meText: '指派給我' });
    if (s.state !== 'none' && query.assignees.me && s.count === 1) return { ...s, text: '指派給我' };
    return s;
  }

  function creatorSummary() {
    return UI.summarizePeople(query.creators, { meText: '我建立的', allText: '全部建立者' });
  }

  const peopleTitle = (sel, label) => {
    const names = [];
    if (sel.me) names.push(`目前登入者${meInfo && meInfo.name ? `（${meInfo.name}）` : ''}`);
    if (sel.none) names.push('未指派');
    for (const p of sel.people) names.push(p.account ? `${p.name}（${p.account}）` : p.name);
    return `${label}：${names.length ? `\n${names.join('\n')}` : '不限'}`;
  };

  function priorityText() {
    return query.priorities.length ? `優先權 ${query.priorities.join('、')}` : '全部優先權';
  }

  const lastSeg = (path) => String(path || '').split('\\').filter(Boolean).pop() || path;
  function pathsText(list, allText) {
    if (!list.length) return allText;
    if (list.length === 1) return lastSeg(list[0]);
    return `${lastSeg(list[0])} 等 ${list.length} 個`;
  }

  function tagsText() {
    if (!query.tags.length) return '全部標籤';
    const s = UI.summarizeSelection(query.tags, { maxNames: 2 });
    return query.tags.length > 1 ? `${s.text}（${query.tagMode === 'all' ? '全部符合' : '任一'}）` : s.text;
  }

  const dateText = (r, label) => (r ? `${label}：${UI.dateRangeText(r)}` : `${label}不限`);

  // 進階條件摘要（收合時也看得到生效的條件數）
  function advancedParts() {
    const parts = [];
    if (UI.advancedActive(query).includes('creator')) parts.push(`建立者：${creatorSummary().text}`);
    if (query.priorities.length) parts.push(priorityText());
    if (query.iterations.length) parts.push(`Iteration：${pathsText(query.iterations, '')}`);
    if (query.areas.length) parts.push(`Area：${pathsText(query.areas, '')}`);
    if (query.tags.length) parts.push(`標籤：${tagsText()}`);
    if (query.created) parts.push(dateText(query.created, '建立'));
    if (query.changed) parts.push(dateText(query.changed, '更新'));
    return parts;
  }

  function updateAdvanced() {
    const parts = advancedParts();
    const open = Boolean(prefs.advOpen);
    advGrid.classList.toggle('hidden', !open);
    btnAdv.setAttribute('aria-expanded', String(open));
    btnAdv.classList.toggle('is-set', parts.length > 0);
    advCount.classList.toggle('hidden', !parts.length);
    advCount.textContent = parts.length ? String(parts.length) : '';
    advCount.title = parts.length ? `${parts.length} 項進階條件生效中` : '';
    advSummary.textContent = !open && parts.length ? parts.join('；') : '';
    const state = open ? '點擊收合' : '點擊展開';
    btnAdv.title = parts.length
      ? `進階篩選：${parts.length} 項條件生效中（${state}）\n${parts.join('\n')}`
      : `進階篩選：建立者、優先權、Iteration、Area、標籤、建立與更新時間（${state}）`;
    btnAdv.setAttribute('aria-label', parts.length ? `進階篩選，${parts.length} 項條件生效中` : '進階篩選');
    advSummary.title = parts.join('\n');
  }


  function setPickerButton(btn, textValue, isSet, title) {
    btn.querySelector('.pk-label').textContent = textValue;
    btn.classList.toggle('is-set', Boolean(isSet));
    if (title) btn.title = title;
  }

  function updateFilterButtons() {
    const blocked = resolveRange().blocked;
    setPickerButton(pkProject, rangeText(), query.range !== 'all', `${rangeTitle()}\n（可複選、可搜尋，★ 收藏的專案會置頂）`);
    pkProject.classList.toggle('is-warn', Boolean(blocked));
    const t = typeSummary();
    setPickerButton(pkType, t.text, t.state !== 'none', `工項類型：${t.text}${t.state === 'none' ? '（預設）' : ''}（可複選）`);
    const st = stateSummary();
    setPickerButton(pkState, st.text, st.state !== 'none', `工項狀態：${st.text}（未結案／已結案依各 Process 的狀態分類判斷，可再複選特定狀態）`);
    const as = assigneeSummary();
    const asDefault = query.assignees.me && !query.assignees.none && !query.assignees.people.length;
    setPickerButton(pkAssignee, as.text, !asDefault, `${peopleTitle(query.assignees, '指派對象')}\n（可複選；可依姓名、帳號或 Email 搜尋人員）`);
    const cs = creatorSummary();
    setPickerButton(pkCreator, cs.text, cs.state !== 'none', `${peopleTitle(query.creators, '建立者')}\n（可複選；可依姓名、帳號或 Email 搜尋人員）`);
    setPickerButton(pkPriority, priorityText(), query.priorities.length > 0, `優先權：${query.priorities.join('、') || '不限'}（可複選）`);
    setPickerButton(pkIteration, pathsText(query.iterations, '全部 Iteration'), query.iterations.length > 0, `Iteration Path（含子路徑）：${query.iterations.length ? `\n${query.iterations.join('\n')}` : '不限'}`);
    setPickerButton(pkArea, pathsText(query.areas, '全部 Area'), query.areas.length > 0, `Area Path（含子路徑）：${query.areas.length ? `\n${query.areas.join('\n')}` : '不限'}`);
    setPickerButton(pkTags, tagsText(), query.tags.length > 0, `標籤：${query.tags.length ? `${query.tags.join('、')}（${query.tagMode === 'all' ? '全部符合' : '符合任一'}）` : '不限'}`);
    setPickerButton(pkCreated, dateText(query.created, '建立時間'), Boolean(query.created), `建立時間：${UI.dateRangeText(query.created)}`);
    setPickerButton(pkChanged, dateText(query.changed, '更新時間'), Boolean(query.changed), `最後更新時間：${UI.dateRangeText(query.changed)}`);
    updateAdvanced();

    const info = sortInfo(query.sort.field);
    sortLabel.textContent = info.label;
    btnSort.title = `排序方式：${info.label}（${query.sort.dir === 'asc' ? '升冪' : '降冪'}）；由 TFS 依全部符合的工項排序`;
    sortDirIcon.setAttribute('href', query.sort.dir === 'asc' ? '#i-arrow-up' : '#i-arrow-down');
    btnSortDir.title = query.sort.dir === 'asc' ? '升冪（點擊改為降冪）' : '降冪（點擊改為升冪）';
    btnSortDir.setAttribute('aria-label', btnSortDir.title);
    updateFilterIndicators();
  }

  // 預設查詢條件（清除篩選用）：自動關聯中且有關聯時是目前 Orca 專案，否則是設定頁的預設專案
  function defaultQuery() {
    const r = UI.startupRange({ autoLink: prefs.autoLink, orca: orcaForResolve(), saved: null, defaultProject });
    return { ...UI.normalizeQuery({ range: r.range, projects: r.projects }), sort: { ...query.sort } };
  }

  // 與預設條件不同的篩選；進階篩選依生效的條件逐項計算
  function currentFilterDiff() {
    const diff = UI.changedFilters({ ...query, search: searchText }, { ...defaultQuery(), search: '' }).filter((d) => d !== 'advanced');
    return diff.concat(UI.advancedActive(query).map((a) => `advanced:${a}`));
  }

  function updateFilterIndicators() {
    searchInput.classList.toggle('is-set', Boolean(searchText.trim()));
    searchClear.classList.toggle('hidden', !searchInput.value);
    const diff = currentFilterDiff();
    btnClearFilters.classList.toggle('hidden', diff.length === 0);
    btnClearFilters.title = diff.length
      ? `清除 ${diff.length} 項篩選，恢復預設查詢條件${defaultProject ? '（預設專案）' : ''}；排序方式保留`
      : '清除搜尋與篩選';
    const exactId = UI.parseExactId(searchText);
    filterGrid.classList.toggle('is-bypassed', Boolean(exactId));
    advGrid.classList.toggle('is-bypassed', Boolean(exactId));
    exactNote.classList.toggle('hidden', !exactId);
    if (exactId) {
      exactNote.textContent = '';
      exactNote.appendChild(icon('info'));
      exactNote.appendChild(el('span', '', `精確查詢 #${exactId}：暫時不套用專案、類型、狀態、指派與進階篩選（仍依你的 TFS 權限）。原本的篩選條件保留，清除搜尋即恢復。`));
    }
  }

  // 條件改變：保存偏好、更新按鈕，稍後自動查詢（連續操作只查一次）
  function queryChanged({ immediate = false } = {}) {
    query = UI.normalizeQuery(query);
    prefs.query = JSON.parse(JSON.stringify(query));
    savePrefs();
    updateFilterButtons();
    clearTimeout(queryTimer);
    queryTimer = setTimeout(() => refreshWorkItems(), immediate ? 0 : 300);
    // 選單連續操作會延遲 300ms 才查詢；畫面立即換成新條件的快取（沒有快取就顯示載入中），不留著舊條件的結果
    if (!immediate) previewQuery();
  }

  let previewSeq = 0;
  let cacheInvalidated = false;
  function previewQuery() {
    const plan = buildRequest();
    if (plan.blocked) return;
    const key = UI.queryKey(plan.req);
    if (key === lastKey && listState === 'ready') return;
    const seq = ++previewSeq;
    const ls = listSeq;
    const showLoading = () => {
      resetListForNewQuery();
      listState = 'loading';
      syncState = 'refreshing';
      content.scrollTop = 0;
      applyStateFilter();
    };
    if (!perf.cacheEnabled) return showLoading();
    callWorker('cache.peekList', plan.req).then((res) => {
      // 已有較新的條件，或查詢已經開始（由查詢自己讀取快取）
      if (seq !== previewSeq || ls !== listSeq) return;
      if (!res || !res.hit) return showLoading();
      content.scrollTop = 0;
      applyListResult(res, { key });
      fromCache = true;
      cacheInvalidated = Boolean(res.invalidated);
      syncedAt = res.cachedAt || 0;
      syncState = 'refreshing';
      applyStateFilter();
      updateFilterButtons();
    }).catch(() => {});
  }

  function setRange(range) {
    if (range === 'favorites' && !knownFavorites().length) return;
    query.range = range;
    query.projects = [];
    orcaNote = '';
    queryChanged();
  }

  function toggleFavoriteProject(name) {
    prefs.favorites = UI.toggleFavorite(prefs.favorites, name);
    savePrefs();
    if (query.range === 'favorites') {
      if (!knownFavorites().length) query.range = 'all';
      queryChanged();
    } else {
      updateFilterButtons();
      renderList();
    }
  }

  function projectItem(p, q, checked) {
    const fav = prefs.favorites.includes(p.name);
    const display = projectDisplayText(p);
    return {
      kind: 'check',
      value: `p:${p.name}`,
      name: p.name,
      label: display,
      sub: projectSubText(p),
      title: projectTitle(p),
      color: projectColorClass(p.name),
      checked,
      side: {
        icon: fav ? 'star-fill' : 'star',
        on: fav,
        title: fav ? `取消收藏 ${p.name}` : `收藏 ${p.name}（置頂顯示）`,
        onClick: () => toggleFavoriteProject(p.name)
      }
    };
  }

  const projectMatches = (q) => {
    const k = q.toLowerCase();
    return (p) => !k || projectHaystack(p).some((t) => t.includes(k));
  };

  // 依收藏 → 最近使用 → 其他排列的專案選項
  function projectSections(q, isChecked) {
    const match = projectMatches(q);
    const o = UI.orderProjects(projects, prefs.favorites, prefs.recentProjects);
    const fav = o.favorites.filter(match);
    const rec = o.recent.filter(match);
    const oth = o.others.filter(match);
    const LIMIT = 200;
    const mk = (p) => projectItem(p, q, isChecked(p.name));
    const secs = [];
    if (!projects.length) secs.push({ title: '專案', items: [], note: '尚未載入專案清單，請先完成連線設定。' });
    if (fav.length) secs.push({ title: '★ 收藏', items: fav.map(mk) });
    if (rec.length) secs.push({ title: '最近使用', items: rec.map(mk) });
    if (oth.length) {
      secs.push({
        title: q ? '符合的專案' : '所有專案',
        items: oth.slice(0, LIMIT).map(mk),
        more: oth.length > LIMIT ? `還有 ${oth.length - LIMIT} 個，請輸入關鍵字縮小範圍` : ''
      });
    }
    if (projects.length && !fav.length && !rec.length && !oth.length) secs.push({ items: [], note: '找不到符合的專案（可搜尋名稱、描述或自訂名稱）' });
    return secs;
  }

  function orcaRangeSub() {
    if (!orcaSupported) return '此 Orca 版本不支援';
    const name = orcaProjectName();
    if (!name) return '目前沒有開啟的 Orca 專案';
    const list = orcaCtx?.tfsProjects || [];
    return list.length ? `${name} → ${list.map(projectLabelOf).join('、')}` : `${name}（尚未關聯，可在設定建立）`;
  }

  function openProjectPicker() {
    Picker.open({
      anchor: pkProject,
      title: '查詢範圍與專案',
      multi: true,
      searchable: true,
      minWidth: 270,
      placeholder: '搜尋專案名稱、描述或自訂名稱',
      footer: '勾選後自動查詢；點 ☆ 收藏，收藏的專案在此選單置頂（清單順序請用「排序管理」或拖曳專案標題左側的把手）',
      sections: (q) => {
        const secs = [];
        if (!q) {
          const favCount = knownFavorites().length;
          secs.push({
            title: '查詢範圍',
            items: [
              { kind: 'radio', value: 'range:all', label: '全部專案', sub: '依專案分組顯示', checked: query.range === 'all' },
              { kind: 'radio', value: 'range:orca', label: '目前 Orca 專案', sub: orcaRangeSub(), checked: query.range === 'orca', disabled: !orcaSupported },
              {
                kind: 'radio', value: 'range:favorites', label: '收藏專案',
                sub: favCount ? `${favCount} 個收藏專案` : '尚未收藏，點專案右側的 ☆ 加入',
                checked: query.range === 'favorites', disabled: !favCount && query.range !== 'favorites'
              }
            ]
          });
          if (orcaSupported) secs[0].items[1].side = { icon: 'settings', title: '設定 Orca 專案關聯', onClick: () => { Picker.close(); openLinksSettings(); } };
        }
        return secs.concat(projectSections(q, (name) => query.range === 'manual' && query.projects.includes(name)));
      },
      onPick: (it) => {
        if (it.value.startsWith('range:')) {
          setRange(it.value.slice(6));
          return 'close';
        }
        let list = query.range === 'manual' ? query.projects.slice() : [];
        if (list.includes(it.name)) list = list.filter((n) => n !== it.name);
        else {
          list.push(it.name);
          prefs.recentProjects = UI.pushRecent(prefs.recentProjects, it.name);
        }
        orcaNote = '';
        if (list.length) {
          query.range = 'manual';
          query.projects = list;
        } else {
          query.range = 'all';
          query.projects = [];
        }
        queryChanged();
        return null;
      },
      count: () => (query.range === 'manual'
        ? { text: `已選 ${query.projects.length} 個專案`, set: true }
        : { text: `範圍：${rangeText()}`, set: query.range !== 'all' }),
      actions: [
        {
          label: '全選',
          title: '勾選目前清單（含搜尋結果）中的所有專案',
          disabled: () => !projects.length,
          run: (q) => {
            const names = projects.filter(projectMatches(q)).map((p) => p.name);
            if (!names.length) return;
            const set = new Set(query.range === 'manual' ? query.projects : []);
            names.forEach((n) => set.add(n));
            query.range = 'manual';
            query.projects = [...set];
            orcaNote = '';
            queryChanged();
          }
        },
        { label: '清除', title: '取消所有勾選，改為查詢全部專案', run: () => setRange('all') },
        { label: '名稱管理', title: '自訂專案顯示名稱（例如替案號取好認的名稱），可匯入／匯出對照', close: true, run: (q) => { openAliasSettings(q); } },
        { label: '排序管理', title: '調整清單中專案分組的顯示順序（含目前沒有工項的專案）', close: true, run: () => { openOrderSettings(); } }
      ]
    });
  }

  function openTypePicker() {
    Picker.open({
      anchor: pkType,
      title: '工項類型',
      multi: true,
      searchable: filterOptions.types.length > 8,
      placeholder: '搜尋類型',
      minWidth: 240,
      footer: filterOptions.partial
        ? `類型取自 ${filterOptions.typeProjects || 0}/${filterOptions.projectCount} 個專案${filterOptions.pending ? `，其餘 ${filterOptions.pending} 個背景載入中` : ''}；未勾選＝全部類型（不含測試計畫等隱藏類型）`
        : '依查詢的專案向 TFS 取得；未勾選＝全部類型（不含測試計畫等隱藏類型）',
      sections: (q) => {
        const k = q.toLowerCase();
        const list = filterOptions.types.slice();
        for (const n of query.types) if (!list.some((t) => t.name === n)) list.push({ name: n, color: '', projects: 0 });
        const multi = filterOptions.projectCount > 1;
        return [{
          items: list
            .filter((t) => !k || t.name.toLowerCase().includes(k))
            .map((t) => {
              const ti = typeInfo(t.name);
              return {
                kind: 'check', value: t.name, label: t.name, icon: ti.icon, iconCls: `t-${ti.kind}`, iconColor: ti.color,
                sub: !t.projects ? '目前查詢的專案沒有此類型' : multi ? `${t.projects} 個專案` : '',
                checked: query.types.includes(t.name)
              };
            }),
          note: filterOptions.key ? '沒有可選的類型' : '正在向 TFS 取得工項類型…'
        }];
      },
      onPick: (it) => {
        query.types = query.types.includes(it.value) ? query.types.filter((t) => t !== it.value) : [...query.types, it.value];
        queryChanged();
      },
      count: () => {
        const s = typeSummary();
        return { text: s.state === 'none' ? '未限制：全部類型' : `已選 ${query.types.length} 種`, set: s.state !== 'none' };
      },
      actions: [
        ...(filterOptions.partial ? [{ label: '繼續載入', title: '立即載入其餘專案的工項類型（選項尚未完整）', run: () => loadFilterOptions({ force: true, budget: 200 }) }] : []),
        { label: '全選', title: '勾選所有類型', disabled: () => !filterOptions.types.length, run: () => { query.types = filterOptions.types.map((t) => t.name); queryChanged(); } },
        { label: '清除', title: '取消勾選，查詢全部類型', disabled: () => !query.types.length, run: () => { query.types = []; queryChanged(); } }
      ]
    });
  }

  function openStatePicker() {
    Picker.open({
      anchor: pkState,
      title: '工項狀態',
      multi: true,
      searchable: false,
      minWidth: 250,
      footer: '已結案＝狀態分類為 Completed／Removed（依各專案的 Process 判斷）',
      sections: () => {
        const choices = stateChoices();
        return [
          {
            title: '狀態範圍',
            items: [
              { kind: 'radio', value: 'mode:open', label: '未結案', sub: '尚未關閉或移除的工項（含「已解決」）', checked: query.stateMode === 'open' && !query.states.length },
              { kind: 'radio', value: 'mode:closed', label: '已結案', sub: '只看已關閉、已移除等結案狀態', checked: query.stateMode === 'closed' && !query.states.length },
              { kind: 'radio', value: 'mode:all', label: '全部狀態', sub: '包含已結案的工項', checked: query.stateMode === 'all' && !query.states.length }
            ]
          },
          {
            title: `${STATE_MODE_LABEL[query.stateMode]}中的特定狀態（可複選）`,
            items: choices.map((s) => ({
              kind: 'check',
              value: `s:${s.name}`,
              name: s.name,
              label: s.name,
              // 列出適用的工項類型名稱（太多時列前 3 種＋總數），完整清單放在 Tooltip
              sub: [s.closed && s.open ? '依專案／類型而定' : s.closed ? '已結案' : '', s.types && s.types.length ? (s.types.length <= 3 ? s.types.join('、') : `${s.types.slice(0, 3).join('、')} 等 ${s.types.length} 種類型`) : ''].filter(Boolean).join(' · '),
              title: [s.closed && s.open ? `「${s.name}」在部分專案或類型是已結案、在其他是未結案；查詢時依各專案的實際分類判斷` : '', s.types && s.types.length > 3 ? `適用的工項類型（${s.types.length} 種）：\n${s.types.join('、')}` : ''].filter(Boolean).join('\n\n'),
              checked: query.states.includes(s.name)
            })),
            note: '查詢後會列出可選的狀態'
          },
          ...(filterOptions.statePending ? [{ items: [], note: `還有 ${filterOptions.statePending} 組專案類型的狀態背景載入中，完成後自動更新` }] : [])
        ];
      },
      onPick: (it) => {
        if (it.value.startsWith('mode:')) {
          query.stateMode = it.value.slice(5);
          query.states = [];
        } else {
          query.states = query.states.includes(it.name) ? query.states.filter((s) => s !== it.name) : [...query.states, it.name];
        }
        queryChanged();
      },
      count: () => {
        const s = stateSummary();
        return { text: query.states.length ? `已選 ${query.states.length} 種狀態` : `${s.text}（未指定狀態）`, set: s.state !== 'none' };
      },
      actions: [
        { label: '全選', title: '勾選目前範圍內的所有狀態', run: () => { query.states = stateChoices().map((s) => s.name); queryChanged(); } },
        { label: '清除', title: '取消勾選的狀態（保留未結案／已結案範圍）', disabled: () => !query.states.length, run: () => { query.states = []; queryChanged(); } }
      ]
    });
  }

  // ---- 人員（指派對象、建立者）：多選，輸入姓名／帳號／Email 直接搜尋 TFS ----
  const peopleSearch = { text: '', results: [], loading: false, error: '', source: '', seq: 0, timer: null };

  function resetPeopleSearch() {
    clearTimeout(peopleSearch.timer);
    peopleSearch.seq++;
    Object.assign(peopleSearch, { text: '', results: [], loading: false, error: '', source: '' });
  }

  // 搜尋字變更：250ms 後才查詢；只採用最後一次的結果
  function runPeopleSearch(q) {
    if (q === peopleSearch.text) return;
    clearTimeout(peopleSearch.timer);
    const seq = ++peopleSearch.seq;
    peopleSearch.text = q;
    peopleSearch.results = [];
    peopleSearch.error = '';
    peopleSearch.loading = q.length >= 2;
    Picker.refresh();
    if (q.length < 2) return;
    peopleSearch.timer = setTimeout(() => {
      callWorker('tfs.searchPeople', { text: q })
        .then((res) => {
          if (seq !== peopleSearch.seq) return;
          peopleSearch.results = Array.isArray(res?.people) ? res.people.map(UI.normalizePerson).filter(Boolean) : [];
          peopleSearch.source = res?.source || '';
        })
        .catch((err) => {
          if (seq !== peopleSearch.seq) return;
          peopleSearch.error = err.message || String(err);
        })
        .finally(() => {
          if (seq !== peopleSearch.seq) return;
          peopleSearch.loading = false;
          Picker.refresh();
        });
    }, 250);
  }

  function ensureMe() {
    if (meInfo) return;
    meInfo = { name: '', account: '' };
    callWorker('tfs.getMe', {})
      .then((res) => { if (res) meInfo = res; Picker.refresh(); })
      .catch(() => { /* 只影響顯示名稱 */ });
  }

  function personItem(p, checked) {
    const sub = [p.account, p.mail && p.mail.toLowerCase() !== String(p.account).toLowerCase() ? p.mail : ''].filter(Boolean).join(' · ');
    return { kind: 'check', value: `p:${UI.personKey(p)}`, person: p, label: p.name, sub, icon: 'user', checked, title: sub ? `${p.name}（${sub}）` : p.name };
  }

  const emptyPeople = () => ({ me: false, none: false, people: [] });

  function openPeoplePicker({ anchor, field, title, allowNone, meLabel, allLabel }) {
    ensureMe();
    resetPeopleSearch();
    const sel = () => query[field];
    Picker.open({
      anchor,
      title,
      multi: true,
      searchable: true,
      minWidth: 270,
      maxHeight: 420,
      placeholder: '搜尋姓名、帳號或 Email',
      footer: '依姓名、帳號或 Email 搜尋 TFS 人員；同名者以帳號區分',
      onSearch: runPeopleSearch,
      sections: (q) => {
        const k = q.toLowerCase();
        const match = (p) => !k || [p.name, p.account, p.mail].some((v) => String(v || '').toLowerCase().includes(k));
        const s = sel();
        const keys = new Set(s.people.map(UI.personKey));
        const secs = [];
        const quick = [];
        if (!q) quick.push({ kind: 'radio', value: 'all', label: allLabel, sub: '不限人員', checked: !s.me && !s.none && !s.people.length });
        const meSub = meInfo && meInfo.name ? `${meInfo.name}${meInfo.account ? `（${meInfo.account}）` : ''}` : '目前的 TFS 登入帳號';
        if (!k || meLabel.toLowerCase().includes(k) || '目前登入者'.includes(k) || (meInfo && match(meInfo))) {
          quick.push({ kind: 'check', value: 'me', label: meLabel, sub: meSub, icon: 'user', checked: s.me });
        }
        if (allowNone && (!k || '未指派'.includes(k))) quick.push({ kind: 'check', value: 'none', label: '未指派', sub: '沒有指派對象的工項', icon: 'inbox', checked: s.none });
        if (quick.length) secs.push({ items: quick });
        const chosen = s.people.filter(match);
        if (chosen.length) secs.push({ title: `已選取（${s.people.length} 位）`, items: chosen.map((p) => personItem(p, true)) });
        if (q.length >= 2) {
          const ready = peopleSearch.text === q && !peopleSearch.loading;
          const found = ready ? peopleSearch.results.filter((p) => !keys.has(UI.personKey(p))) : [];
          const note = !ready ? '正在搜尋 TFS 人員…'
            : peopleSearch.error ? `無法搜尋人員：${peopleSearch.error}`
              : peopleSearch.results.length ? '符合的人員都已選取' : '找不到符合的人員';
          secs.push({ title: '搜尋結果（TFS）', items: found, note });
          if (found.length) secs[secs.length - 1].items = found.map((p) => personItem(p, false));
        } else if (q) {
          secs.push({ items: [], note: '再輸入至少 2 個字，即可搜尋 TFS 人員' });
        }
        const shown = new Set([...keys, ...(q.length >= 2 ? peopleSearch.results.map(UI.personKey) : [])]);
        const recent = prefs.recentPeople.filter((p) => match(p) && !shown.has(UI.personKey(p)));
        recent.forEach((p) => shown.add(UI.personKey(p)));
        if (recent.length) secs.push({ title: '最近選過', items: recent.map((p) => personItem(p, false)) });
        if (meInfo && meInfo.account) shown.add(UI.personKey(meInfo)); // 目前登入者已在上方
        const inList = [...knownPeople.values()].filter((p) => match(p) && !shown.has(UI.personKey(p)))
          .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'));
        if (inList.length) {
          secs.push({ title: '目前清單中的人員', items: inList.slice(0, 40).map((p) => personItem(p, false)), more: inList.length > 40 ? `還有 ${inList.length - 40} 位，請輸入關鍵字` : '' });
        }
        if (!q) secs.push({ items: [], note: '輸入姓名、帳號或 Email 可搜尋其他人員' });
        return secs;
      },
      onPick: (it) => {
        const s = { ...sel(), people: sel().people.slice() };
        if (it.value === 'all') {
          query[field] = emptyPeople();
        } else if (it.value === 'me') {
          query[field] = { ...s, me: !s.me };
        } else if (it.value === 'none') {
          query[field] = { ...s, none: !s.none };
        } else {
          const k = UI.personKey(it.person);
          if (s.people.some((p) => UI.personKey(p) === k)) s.people = s.people.filter((p) => UI.personKey(p) !== k);
          else {
            s.people.push(it.person);
            prefs.recentPeople = UI.pushRecentPerson(prefs.recentPeople, it.person);
          }
          query[field] = s;
        }
        queryChanged();
      },
      count: () => {
        const s = sel();
        const n = (s.me ? 1 : 0) + (s.none ? 1 : 0) + s.people.length;
        return { text: n ? `已選 ${n} 項（其中人員 ${s.people.length} 位）` : `${allLabel}（不限）`, set: n > 0 };
      },
      actions: [
        {
          label: '清除',
          title: `取消所有選取，改為${allLabel}`,
          disabled: () => { const s = sel(); return !s.me && !s.none && !s.people.length; },
          run: () => { query[field] = emptyPeople(); queryChanged(); }
        }
      ]
    });
  }

  function openAssigneePicker() {
    openPeoplePicker({ anchor: pkAssignee, field: 'assignees', title: '指派對象', allowNone: true, meLabel: '指派給我', allLabel: '全部人員' });
  }

  function openCreatorPicker() {
    openPeoplePicker({ anchor: pkCreator, field: 'creators', title: '建立者', allowNone: false, meLabel: '我建立的', allLabel: '全部建立者' });
  }

  // ---- 進階：優先權 ----
  function openPriorityPicker() {
    Picker.open({
      anchor: pkPriority,
      title: '優先權',
      multi: true,
      minWidth: 200,
      footer: '未勾選＝不限優先權',
      sections: () => [{
        items: UI.PRIORITIES.map((n) => ({ kind: 'check', value: n, label: PRIORITY_LABEL[n], icon: 'flag', checked: query.priorities.includes(n) }))
      }],
      onPick: (it) => {
        query.priorities = query.priorities.includes(it.value) ? query.priorities.filter((n) => n !== it.value) : [...query.priorities, it.value];
        queryChanged();
      },
      count: () => ({ text: query.priorities.length ? `已選 ${query.priorities.length} 種` : '不限優先權', set: query.priorities.length > 0 }),
      actions: [{ label: '清除', title: '不限優先權', disabled: () => !query.priorities.length, run: () => { query.priorities = []; queryChanged(); } }]
    });
  }

  // ---- 進階：Iteration／Area 路徑、標籤選項（依查詢的專案向 TFS 讀取，開啟選單時才載入） ----
  const optionCache = new Map(); // key -> { state: loading|ready|error, data, error }

  function scopeProjects() {
    const r = resolveRange();
    return r.blocked ? [] : (r.projects || []);
  }

  function loadOption(method, input, key) {
    const hit = optionCache.get(key);
    if (hit && hit.state !== 'error') return hit;
    const entry = { state: 'loading', data: null, error: '', method, input, seq: 0 };
    optionCache.set(key, entry);
    reloadOption(entry);
    return entry;
  }

  // 重新讀取（背景載入完成或按「繼續載入」）；較舊的回應不覆蓋較新的
  function reloadOption(entry, extra = {}) {
    const seq = ++entry.seq;
    if (!entry.data) entry.state = 'loading';
    callWorker(entry.method, { ...entry.input, ...extra })
      .then((res) => { if (seq === entry.seq) { entry.state = 'ready'; entry.data = res; } })
      .catch((err) => { if (seq === entry.seq && !entry.data) { entry.state = 'error'; entry.error = err.message || String(err); } })
      .finally(() => Picker.refresh());
  }

  // 背景載入的篩選選項完成：更新尚未完整的選項
  function onMetaUpdated() {
    if (filterOptions.partial || filterOptions.statePending) loadFilterOptions({ force: true });
    for (const entry of optionCache.values()) if (entry.data && entry.data.partial) reloadOption(entry);
  }

  function fmtShortDate(v) {
    const d = v ? new Date(v) : null;
    return d && !Number.isNaN(d.getTime()) ? `${d.getUTCMonth() + 1}/${d.getUTCDate()}` : '';
  }

  function openPathPicker(kind) {
    const field = kind === 'areas' ? 'areas' : 'iterations';
    const anchor = kind === 'areas' ? pkArea : pkIteration;
    const label = kind === 'areas' ? 'Area' : 'Iteration';
    const projs = scopeProjects();
    const entry = loadOption('tfs.listPaths', { kind, projects: projs, priority: currentGroupKeys.slice(0, 50) }, `paths|${kind}|${projs.slice().sort().join('|')}`);
    const now = Date.now();
    Picker.open({
      anchor,
      title: `${label} Path`,
      multi: true,
      searchable: true,
      minWidth: 280,
      maxHeight: 420,
      placeholder: `搜尋 ${label} 路徑`,
      footer: '勾選的路徑包含其下所有子路徑',
      sections: (q) => {
        const k = q.toLowerCase();
        const secs = [];
        const selected = query[field];
        const known = new Set();
        if (entry.state === 'loading') secs.push({ items: [], note: `正在向 TFS 讀取 ${label} 路徑…` });
        if (entry.state === 'error') secs.push({ items: [], note: `無法讀取 ${label} 路徑：${entry.error}` });
        const data = entry.data;
        let shownRows = 0;
        for (const proj of (data && data.projects) || []) {
          proj.paths.forEach((pp) => known.add(pp.path));
          const rows = proj.paths.filter((pp) => !k || pp.path.toLowerCase().includes(k));
          if (!rows.length) continue;
          const room = Math.max(0, 400 - shownRows);
          const items = rows.slice(0, room).map((pp) => {
            const rel = pp.depth === 0 ? `整個專案（${pp.name}）` : pp.path.split('\\').slice(1).join(' \\ ');
            const st = Date.parse(pp.start);
            const fin = Date.parse(pp.finish);
            const current = Number.isFinite(st) && Number.isFinite(fin) && st <= now && now <= fin + 86400000;
            const dates = pp.start && pp.finish ? `${fmtShortDate(pp.start)}–${fmtShortDate(pp.finish)}${current ? ' · 目前' : ''}` : '';
            return { kind: 'check', value: pp.path, label: rel, sub: dates, title: pp.path, checked: selected.includes(pp.path) };
          });
          shownRows += items.length;
          const p = findProjectByName(proj.project);
          secs.push({ title: p ? projectDisplayText(p) : proj.project, items, more: rows.length > items.length ? `還有 ${rows.length - items.length} 個，請輸入關鍵字縮小範圍` : '' });
        }
        const orphan = selected.filter((x) => !known.has(x) && (!k || x.toLowerCase().includes(k)));
        if (orphan.length && entry.state !== 'loading') {
          secs.unshift({ title: '已選取（不在目前查詢的專案中）', items: orphan.map((x) => ({ kind: 'check', value: x, label: x, checked: true })) });
        }
        if (data && data.partial) secs.push({ items: [], note: `已列出 ${data.projects.length}／${data.projectCount || data.projects.length + (data.pending || 0)} 個專案的路徑，其餘 ${data.pending || 0} 個背景載入中（完成後自動更新，或按「繼續載入」）` });
        if (data && data.errors && data.errors.length) secs.push({ items: [], note: `${data.errors.length} 個專案讀取失敗：${data.errors[0].message}` });
        if (entry.state === 'ready' && !secs.length) secs.push({ items: [], note: q ? '找不到符合的路徑' : '沒有可選的路徑' });
        return secs;
      },
      onPick: (it) => {
        query[field] = query[field].includes(it.value) ? query[field].filter((x) => x !== it.value) : [...query[field], it.value];
        queryChanged();
      },
      count: () => ({ text: query[field].length ? `已選 ${query[field].length} 個路徑` : `不限 ${label}`, set: query[field].length > 0 }),
      actions: [
        { label: '繼續載入', title: '立即載入其餘專案的路徑', disabled: () => !(entry.data && entry.data.partial), run: () => reloadOption(entry, { budget: 100 }) },
        { label: '清除', title: `不限 ${label}`, disabled: () => !query[field].length, run: () => { query[field] = []; queryChanged(); } }
      ]
    });
  }

  // ---- 進階：標籤 ----
  function openTagsPicker() {
    const projs = scopeProjects();
    const entry = loadOption('tfs.listTags', { projects: projs, priority: currentGroupKeys.slice(0, 50) }, `tags|${projs.slice().sort().join('|')}`);
    const fromItems = () => {
      const m = new Map();
      for (const it of allItems) for (const t of it.tags || []) if (!m.has(t.toLowerCase())) m.set(t.toLowerCase(), t);
      return [...m.values()].sort((a, b) => a.localeCompare(b, 'zh-Hant'));
    };
    const has = (t) => query.tags.some((x) => x.toLowerCase() === String(t).toLowerCase());
    Picker.open({
      anchor: pkTags,
      title: '標籤',
      multi: true,
      searchable: true,
      minWidth: 250,
      maxHeight: 420,
      placeholder: '搜尋或輸入標籤',
      extra: (box) => {
        box.appendChild(el('span', 'pk-extra-title', '選了多個標籤時'));
        const seg = el('div', 'pk-seg');
        seg.setAttribute('role', 'group');
        seg.setAttribute('aria-label', '標籤比對方式');
        for (const [v, text] of [['any', '符合任一'], ['all', '全部符合']]) {
          const b = el('button', '', text);
          b.type = 'button';
          b.dataset.mode = v;
          b.setAttribute('aria-pressed', String(query.tagMode === v));
          b.addEventListener('click', () => {
            query.tagMode = v;
            seg.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.mode === v)));
            queryChanged();
          });
          seg.appendChild(b);
        }
        box.appendChild(seg);
      },
      sections: (q) => {
        const k = q.toLowerCase();
        const secs = [];
        const chosen = query.tags.filter((t) => !k || t.toLowerCase().includes(k));
        if (chosen.length) secs.push({ title: `已選取（${query.tags.length}）`, items: chosen.map((t) => ({ kind: 'check', value: t, label: t, icon: 'tag', checked: true })) });
        const data = entry.data;
        const supported = !data || data.supported !== false;
        const pool = supported && data ? data.tags : fromItems();
        if (q && !has(q) && !pool.some((t) => t.toLowerCase() === k)) {
          secs.push({ items: [{ kind: 'plain', value: q, label: `加入標籤「${q}」`, icon: 'plus' }] });
        }
        if (entry.state === 'loading') secs.push({ items: [], note: '正在向 TFS 讀取標籤…' });
        else if (entry.state === 'error') secs.push({ items: [], note: `無法讀取標籤：${entry.error}；可直接輸入標籤名稱` });
        const rest = pool.filter((t) => !has(t) && (!k || t.toLowerCase().includes(k)));
        if (rest.length) {
          secs.push({
            title: supported ? '標籤' : '目前清單中出現的標籤',
            items: rest.slice(0, 200).map((t) => ({ kind: 'check', value: t, label: t, icon: 'tag', checked: false })),
            more: rest.length > 200 ? `還有 ${rest.length - 200} 個，請輸入關鍵字` : ''
          });
        }
        if (data && data.partial) secs.push({ items: [], note: `還有 ${data.pending || 0} 個專案的標籤背景載入中（完成後自動更新）` });
        if (data && !supported) secs.push({ items: [], note: '此 TFS 版本沒有提供標籤清單 API；可直接輸入標籤名稱查詢' });
        else if (entry.state === 'ready' && !rest.length && !chosen.length && !q) secs.push({ items: [], note: '目前查詢的專案沒有標籤' });
        return secs;
      },
      onPick: (it) => {
        const v = String(it.value).trim();
        query.tags = has(v) ? query.tags.filter((t) => t.toLowerCase() !== v.toLowerCase()) : [...query.tags, v];
        queryChanged();
        return 'keep';
      },
      count: () => ({ text: query.tags.length ? `已選 ${query.tags.length} 個標籤` : '不限標籤', set: query.tags.length > 0 }),
      actions: [{ label: '清除', title: '不限標籤', disabled: () => !query.tags.length, run: () => { query.tags = []; queryChanged(); } }]
    });
  }

  // ---- 進階：建立時間／最後更新時間 ----
  function openDatePicker(field) {
    const anchor = field === 'created' ? pkCreated : pkChanged;
    const label = field === 'created' ? '建立時間' : '最後更新時間';
    let fromEl = null;
    let toEl = null;
    const applyCustom = () => {
      query[field] = UI.normalizeDateRange({ preset: 'custom', from: fromEl.value, to: toEl.value });
      queryChanged();
      Picker.refresh();
    };
    Picker.open({
      anchor,
      title: label,
      multi: false,
      minWidth: 250,
      footer: '日期依 TFS 伺服器時區判斷，含結束當天',
      extra: (box) => {
        box.appendChild(el('span', 'pk-extra-title', '自訂區間'));
        const row = el('div', 'pk-dates');
        fromEl = el('input', 'control');
        toEl = el('input', 'control');
        for (const [inp, name] of [[fromEl, '開始日期'], [toEl, '結束日期']]) {
          inp.type = 'date';
          inp.setAttribute('aria-label', `${label}${name}`);
          inp.addEventListener('change', applyCustom);
        }
        const cur = query[field];
        if (cur && cur.preset === 'custom') { fromEl.value = cur.from || ''; toEl.value = cur.to || ''; }
        row.append(fromEl, el('span', '', '至'), toEl);
        box.appendChild(row);
      },
      sections: () => {
        const cur = query[field];
        return [{
          items: [
            { kind: 'radio', value: '', label: '不限', checked: !cur },
            ...UI.DATE_PRESETS.map((d) => ({ kind: 'radio', value: d.value, label: d.label, checked: Boolean(cur && cur.preset === d.value) })),
            {
              kind: 'radio', value: 'custom', label: '自訂區間',
              sub: cur && cur.preset === 'custom' ? UI.dateRangeText(cur) : '在下方選擇開始或結束日期',
              checked: Boolean(cur && cur.preset === 'custom')
            }
          ]
        }];
      },
      onPick: (it) => {
        if (it.value === 'custom') {
          if (fromEl) fromEl.focus();
          return 'keep';
        }
        query[field] = it.value ? { preset: it.value } : null;
        if (fromEl) { fromEl.value = ''; toEl.value = ''; }
        queryChanged();
        return null;
      }
    });
  }

  function openSortPicker() {
    Picker.open({
      anchor: btnSort,
      title: '排序方式',
      multi: false,
      alignRight: true,
      minWidth: 210,
      footer: '由 TFS 依全部符合的工項排序；分組時只在各專案內排序，專案順序另外設定',
      sections: () => [{
        title: '工項排序',
        items: SORT_FIELDS.map((f) => ({
          kind: 'radio',
          value: f.value,
          label: f.label,
          sub: f.value === query.sort.field ? (query.sort.dir === 'asc' ? '目前：升冪' : '目前：降冪') : '',
          checked: f.value === query.sort.field
        }))
      }, {
        title: '多個專案時',
        items: [
          { kind: 'radio', value: 'group:project', label: '依專案分組', sub: '專案依自訂順序，組內依上方排序', checked: prefs.groupBy !== 'none' },
          { kind: 'radio', value: 'group:none', label: '不分組', sub: '所有工項一起依上方排序', checked: prefs.groupBy === 'none' }
        ]
      }],
      onPick: (it) => {
        if (it.value.startsWith('group:')) {
          const g = it.value.slice(6) === 'none' ? 'none' : 'project';
          if (g !== prefs.groupBy) {
            prefs.groupBy = g;
            savePrefs();
            renderedCount.clear();
            tabScroll.clear();
            content.scrollTop = 0;
            renderList();
          }
          return 'close';
        }
        if (it.value === query.sort.field) return;
        query.sort = { field: it.value, dir: sortInfo(it.value).defaultDir };
        queryChanged({ immediate: true });
      }
    });
  }

  // ---- 最近搜尋 ----
  function recordSearch(textValue) {
    const t = String(textValue || '').trim();
    if (!t) return;
    prefs.recentSearches = UI.pushRecent(prefs.recentSearches, t, { caseInsensitive: true });
    savePrefs();
  }

  function historyMatches() {
    const t = searchInput.value.trim().toLowerCase();
    return prefs.recentSearches.filter((s) => !t || (s.toLowerCase().includes(t) && s.toLowerCase() !== t));
  }

  function openSearchHistory() {
    if (Picker.isOpen(searchInput)) {
      Picker.refresh();
      if (!historyMatches().length) Picker.close();
      return;
    }
    if (!historyMatches().length) return;
    Picker.open({
      anchor: searchInput,
      title: '最近搜尋',
      keepFocus: true,
      multi: false,
      minWidth: 240,
      maxHeight: 320,
      footer: '只存在本機',
      sections: () => [{
        title: '最近搜尋',
        items: historyMatches().map((s) => ({
          kind: 'plain',
          value: s,
          label: s,
          icon: UI.parseExactId(s) ? 'item' : 'history',
          title: `搜尋「${s}」`,
          side: {
            icon: 'close',
            title: `刪除搜尋紀錄「${s}」`,
            onClick: () => {
              prefs.recentSearches = UI.removeRecent(prefs.recentSearches, s);
              savePrefs();
              if (!historyMatches().length) Picker.close();
            }
          }
        }))
      }],
      onPick: (it) => {
        searchInput.value = it.value;
        searchScheduler.flush(it.value);
        recordSearch(it.value);
      },
      actions: [{
        label: '清除全部',
        title: '清除所有搜尋紀錄',
        close: true,
        run: () => {
          prefs.recentSearches = [];
          savePrefs();
        }
      }]
    });
  }

  // 搜尋輸入：debounce，中文組字完成後才查詢
  const searchScheduler = UI.createSearchScheduler({
    delay: 350,
    run: (textValue) => {
      searchText = textValue;
      updateFilterIndicators();
      refreshWorkItems();
    }
  });

  // ---- 篩選選項（類型、狀態分類），依查詢的專案與類型取得 ----
  function loadFilterOptions({ force = false, budget = 0 } = {}) {
    const r = resolveRange();
    if (r.blocked) return;
    const projs = (r.projects || []).slice().sort();
    const key = JSON.stringify([projs, query.types.slice().sort()]);
    if (key === filterOptions.key && !force) return;
    const seq = ++filterOptionsSeq;
    // 目前清單中出現的專案優先載入
    const priority = [...new Set(allItems.slice(0, 500).map((i) => i.projectName).filter(Boolean))];
    callWorker('tfs.listFilterOptions', { projects: projs, types: query.types, priority, ...(budget ? { budget } : {}) })
      .then((res) => {
        if (seq !== filterOptionsSeq) return; // 已有較新的請求，舊回應不覆蓋
        filterOptions = {
          types: Array.isArray(res?.types) ? res.types.filter((t) => t && t.name) : [],
          states: Array.isArray(res?.states) ? res.states : [],
          projectCount: res?.projectCount || 0,
          typeProjects: res?.typeProjects || 0,
          partial: Boolean(res?.partial),
          pending: res?.pending || 0,
          statePending: res?.statePending || 0,
          errors: Array.isArray(res?.errors) ? res.errors : [],
          key
        };
        updateFilterButtons();
        Picker.refresh();
        if (currentView === 'list' && listState === 'ready') renderList(); // 自訂類型的顏色
      })
      .catch(() => { /* 取不到時沿用既有選項 */ });
  }

  // ---- Orca 專案關聯 ----
  function withTimeout(promise, ms) {
    return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('逾時')), ms))]);
  }

  // 只採用最後一次請求的結果：開啟設定頁（force，較慢）與切換工作區（用快取，較快）同時讀取時，
  // 較舊的回應晚到不可蓋掉較新的 Orca 專案（v1.8.0 修正）
  let orcaCtxSeq = 0;
  async function refreshOrcaContext(force = false) {
    if (!orcaSupported) {
      orcaCtx = { supported: false, tfsProjects: [] };
      return orcaCtx;
    }
    const seq = ++orcaCtxSeq;
    let next;
    try {
      next = await withTimeout(callWorker('orca.links.current', { force }), 8000);
    } catch (err) {
      next = { supported: true, tfsProjects: [], state: 'error', error: err.message || String(err) };
    }
    if (seq === orcaCtxSeq) orcaCtx = next;
    return orcaCtx;
  }

  // 切換 Orca 專案或 Workspace：只調整專案範圍，其他條件保留；沒有關聯時不切換、不猜測
  async function onWorkspaceChanged() {
    await refreshOrcaContext();
    const decision = UI.autoLinkDecision({ autoLink: prefs.autoLink, orca: orcaCtx, query });
    if (decision.apply && query.range !== 'orca') {
      query.range = 'orca';
      query.projects = [];
      prefs.query = JSON.parse(JSON.stringify(query));
      savePrefs();
    }
    const name = orcaProjectName();
    orcaNote = prefs.autoLink && query.range !== 'orca' && orcaCtx?.state === 'unlinked' && name
      ? `目前 Orca 專案「${name}」尚未關聯 TFS 專案，維持原本的查詢條件。`
      : '';
    updateFilterButtons();
    if (currentView === 'settings') renderLinks();
    if (query.range === 'orca' || decision.apply) refreshWorkItems(); // 條件沒變時不會重複查詢
    else if (currentView === 'list') renderList();
  }

  // 清除篩選：恢復預設查詢條件（預設專案或自動關聯、全部類型、未結案、指派給我、無進階條件與關鍵字）；排序保留
  function clearFilters() {
    query = defaultQuery();
    searchText = '';
    searchInput.value = '';
    searchScheduler.cancel();
    orcaNote = '';
    queryChanged({ immediate: true });
  }

  // 清單已由伺服器篩選與排序，這裡只負責重新繪製
  function applyStateFilter() {
    items = allItems;
    renderList();
  }

  function setRefreshing(on) {
    btnRefresh.classList.toggle('is-loading', on);
    btnRefresh.disabled = on;
    btnRefresh.title = on ? '正在重新整理…' : '重新整理工項清單';
  }

  // 本次要送出的查詢；查詢範圍無法執行（例如 Orca 專案未關聯）時回傳 blocked
  function buildRequest() {
    const exactId = UI.parseExactId(searchText);
    const r = resolveRange();
    if (r.blocked && !exactId) return { blocked: r.blocked };
    return {
      req: {
        projects: r.projects || [],
        types: query.types.slice(),
        stateMode: query.stateMode,
        states: query.states.slice(),
        assignees: JSON.parse(JSON.stringify(query.assignees)),
        creators: JSON.parse(JSON.stringify(query.creators)),
        priorities: query.priorities.slice(),
        iterations: query.iterations.slice(),
        areas: query.areas.slice(),
        tags: query.tags.slice(),
        tagMode: query.tagMode,
        created: query.created ? { ...query.created } : null,
        changed: query.changed ? { ...query.changed } : null,
        sort: { ...query.sort },
        search: searchText.trim()
      }
    };
  }

  // ---- 第三階段：快取優先（SWR）、分頁載入、增量繪製 ----
  const isAuthError = (msg) => /驗證失敗|HTTP 401|HTTP 203/.test(String(msg || ''));
  const emptyMeta = () => ({ total: 0, loaded: 0, truncated: false, hasMore: false, queryLimitReached: false, limit: null, sort: null, stateCoverage: null });

  function rememberPeople(list) {
    for (const it of list) {
      for (const [name, account] of [[it.assignedTo, it.assignedToId], [it.createdBy, it.createdById]]) {
        if (name && account) knownPeople.set(account.toLowerCase(), { name, account });
      }
    }
  }

  // 套用一份清單結果（來自快取或 TFS）
  function applyListResult(res, { key, ensureItem = null }) {
    const list0 = res.items || [];
    listMeta = {
      total: Number.isFinite(res.total) ? res.total : list0.length,
      loaded: Number.isFinite(res.loaded) ? res.loaded : list0.length,
      truncated: Boolean(res.truncated),
      hasMore: Boolean(res.hasMore),
      queryLimitReached: Boolean(res.queryLimitReached),
      limit: Number.isFinite(res.limit) ? res.limit : null,
      sort: res.sort || null,
      stateCoverage: res.stateCoverage || null
    };
    listToken = res.token || '';
    exactInfo = res.exactId ? { id: res.exactId, notFound: Boolean(res.notFound) } : null;
    if (res.projects) populateProjectsUI(res.projects);
    let list = list0;
    rememberPeople(list);
    if (ensureItem && !exactInfo && !list.some((i) => i.id === ensureItem.id)) list = [ensureItem, ...list];
    if (key !== lastKey) {
      renderedCount.clear(); // 換了查詢：重新計算每組已繪製的筆數
      tabScroll.clear();     // 舊條件的捲動位置不適用於新結果
    }
    allItems = list;
    listState = 'ready';
    lastKey = key;
  }

  function resetListForNewQuery() {
    allItems = [];
    items = [];
    exactInfo = null;
    listToken = '';
    lastKey = '';
    listMeta = emptyMeta();
    syncedAt = 0;
    fromCache = false;
    renderedCount.clear();
    tabScroll.clear();
  }

  /**
   * 查詢工項。
   *  - 換了查詢條件：先清掉畫面（不顯示其他條件的結果），有相同條件的快取就立即顯示，同時向 TFS 更新。
   *  - 相同條件重新整理：保留目前清單、捲動位置與展開狀態，背景更新完成後只更新有變動的部分。
   *  - 失敗時保留相同條件的快取並顯示失敗與重試；認證失敗時不再顯示任何資料。
   */
  async function refreshWorkItems({ force = false, preserveBanner = false, ensureItem = null, background = false, keep = false } = {}) {
    clearTimeout(queryTimer);
    const plan = buildRequest();
    if (plan.blocked) {
      listSeq++; // 讓進行中的舊查詢結果作廢
      inflightKey = '';
      resetListForNewQuery();
      listState = 'blocked';
      blockedReason = plan.blocked;
      syncState = 'idle';
      setRefreshing(false);
      applyStateFilter();
      return;
    }
    const key = UI.queryKey(plan.req);
    // 同樣條件的查詢正在進行或剛完成時不重複送出（手動重新整理會強制查詢）
    if (!force && (key === inflightKey || (!inflightKey && key === lastKey && listState === 'ready' && (syncState === 'ok' || syncState === 'cached')))) return;
    noteSearchForTabs(plan.req.search);
    if (!preserveBanner && !background) hideBanner();
    const seq = ++listSeq;
    previewSeq++; // 進行中的預覽作廢
    inflightKey = key;
    // keep：剛建立工項時保留目前畫面（含樂觀加入的新工項），直接以 TFS 結果更新
    const sameQuery = listState === 'ready' && (key === lastKey || keep);
    let networkOk = false;
    let peekPromise = null;
    syncError = '';

    if (!sameQuery) {
      resetListForNewQuery();
      listState = 'loading';
      syncState = 'refreshing';
      content.scrollTop = 0;
      setStatus('loading');
      applyStateFilter();
      if (perf.cacheEnabled) {
        const peek = callWorker('cache.peekList', plan.req).then((res) => {
          if (seq !== listSeq || networkOk || !res || !res.hit) return false;
          applyListResult(res, { key, ensureItem });
          fromCache = true;
          cacheInvalidated = Boolean(res.invalidated);
          syncedAt = res.cachedAt || 0;
          syncState = 'refreshing';
          applyStateFilter();
          updateFilterButtons();
          loadFilterOptions();
          return !res.invalidated;
        }).catch(() => false);
        peekPromise = peek;
        // 關閉「背景更新」時：有快取就只顯示快取，按重新整理才向 TFS 取得
        if (!perf.backgroundRefresh && !force) {
          const usable = await peek;
          if (seq !== listSeq) return;
          if (usable) {
            syncState = 'cached';
            inflightKey = '';
            setStatus('connected');
            updateListBar();
            return;
          }
        }
      }
    } else {
      // 預覽已顯示這個條件的快取，且關閉了背景更新：只顯示快取
      if (!perf.backgroundRefresh && !force && fromCache && !cacheInvalidated && syncState === 'refreshing') {
        syncState = 'cached';
        inflightKey = '';
        setStatus('connected');
        updateListBar();
        return;
      }
      syncState = 'refreshing';
    }
    setRefreshing(true);
    updateListBar();

    try {
      const res = await callWorker('tfs.listWorkItems', {
        ...plan.req,
        pageSize: perf.pageSize,
        keepLoaded: sameQuery && key === lastKey ? listMeta.loaded : 0,
        // 重新開啟時：保留快取中已載入的筆數（與快取讀取同時進行，由 Worker 判斷）
        keepCached: !sameQuery && perf.cacheEnabled
      });
      networkOk = true;
      if (seq !== listSeq) return; // 已有較新的查詢
      applyListResult(res, { key, ensureItem });
      fromCache = false;
      syncedAt = res.syncedAt || Date.now();
      syncState = 'ok';
      setStatus('connected');
      withScrollAnchor(() => applyStateFilter());
      updateFilterButtons();
      loadFilterOptions();
    } catch (err) {
      // 網路很快失敗時，等快取讀取完成再決定（離線時仍顯示快取）
      if (peekPromise) await peekPromise;
      if (seq !== listSeq) return;
      const msg = err.message || String(err);
      syncState = 'error';
      syncError = msg;
      if (!isAuthError(msg) && listState === 'ready' && lastKey === key) {
        // 保留相同條件的快取，標示更新失敗
        setStatus('error', `更新失敗：${msg}`);
        updateListBar();
      } else {
        resetListForNewQuery();
        listState = 'error';
        listError = msg;
        setStatus('error', `連線失敗：${msg}`);
        applyStateFilter();
      }
    } finally {
      if (seq === listSeq) {
        inflightKey = '';
        setRefreshing(false);
        updateListBar();
      }
    }
  }

  // 載入下一頁：依同一份排序結果繼續取得，新的工項加在各專案的後面，捲動位置不變
  async function loadMore() {
    if (loadingMore || !listMeta.hasMore || !listToken || listState !== 'ready') return;
    const seq = listSeq;
    const token = listToken;
    loadingMore = true;
    renderFooter();
    try {
      const res = await callWorker('tfs.loadMore', { token, offset: listMeta.loaded, count: perf.pageSize });
      if (seq !== listSeq || token !== listToken) return;
      const have = new Set(allItems.map((i) => i.id));
      const add = (res.items || []).filter((i) => !have.has(i.id));
      rememberPeople(add);
      allItems = allItems.concat(add);
      const total = Number.isFinite(res.total) ? res.total : listMeta.total;
      listMeta = { ...listMeta, total, loaded: res.loaded, hasMore: Boolean(res.hasMore), truncated: total > res.loaded || listMeta.queryLimitReached };
      withScrollAnchor(() => applyStateFilter());
    } catch (err) {
      if (seq !== listSeq) return;
      const msg = err.message || String(err);
      if (isAuthError(msg)) refreshWorkItems({ force: true });
      else showBanner(`無法載入更多工項：${msg}`, 'error');
    } finally {
      loadingMore = false;
      if (seq === listSeq) renderFooter();
    }
  }

  // 更新清單內容時保持畫面上第一筆工項的位置（背景更新、載入更多都不跳動）
  function withScrollAnchor(fn) {
    if (currentView !== 'list' || content.scrollTop < 1) return fn();
    const cTop = content.getBoundingClientRect().top;
    let anchor = null;
    let offset = 0;
    const cards = viewList.querySelectorAll('.wi');
    // 二分搜尋第一個可見的工項（卡片依畫面順序排列）
    let lo = 0;
    let hi = cards.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cards[mid].getBoundingClientRect().bottom <= cTop + 1) lo = mid + 1;
      else hi = mid - 1;
    }
    if (cards[lo]) {
      anchor = cards[lo].dataset.id;
      offset = cards[lo].getBoundingClientRect().top - cTop;
    }
    fn();
    if (!anchor) return;
    const n = viewList.querySelector(`.wi[data-id="${CSS.escape(anchor)}"]`);
    if (n) content.scrollTop += (n.getBoundingClientRect().top - cTop) - offset;
  }

  function createWorkItemCard(item, { grouped = false, detailed = false } = {}) {
    const card = document.createElement('div');
    const t = typeInfo(item.type);
    card.className = `wi ${detailed ? 'detailed' : 'compact'} ${projectColorClass(item.projectName)}${grouped ? ' in-group' : ''}`;
    if (selectedItem && selectedItem.id === item.id) card.classList.add('selected');
    card.tabIndex = 0;
    card.dataset.id = String(item.id);

    const typeIcon = el('span', `wi-type ${t.cls}`);
    applyTypeColor(typeIcon, t);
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
    // 卡片會被重複使用：開啟時以 id 取最新的資料
    const current = () => itemById.get(item.id) || item;
    card.addEventListener('click', () => openDetail(current()));
    card.addEventListener('keydown', (e) => {
      if (e.target !== card) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openDetail(current());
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

  function sortText() {
    const srt = listMeta.sort || query.sort;
    return `${sortInfo(srt.field).label}${srt.dir === 'asc' ? '↑' : '↓'}`;
  }

  // 總數文字：查詢達到 TFS 上限（20000）時不猜測總數
  function totalText() {
    return listMeta.queryLimitReached ? `超過 ${listMeta.total} 筆` : `共 ${Math.max(listMeta.total, items.length)} 筆`;
  }

  function fmtSyncTime(ts) {
    if (!ts) return '';
    const diff = Date.now() - ts;
    if (diff < 60000) return '剛剛';
    if (diff < 3600000) return `${Math.floor(diff / 60000)} 分鐘前`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小時前`;
    return UI.formatDateTime(new Date(ts).toISOString());
  }

  // 同步狀態：最後更新時間、背景更新中、更新失敗（可重試）
  function renderSyncStatus() {
    syncStatus.textContent = '';
    syncStatus.className = 'sync-status';
    const show = (cls, iconName, textValue, title) => {
      syncStatus.classList.add(cls);
      if (iconName) syncStatus.appendChild(icon(iconName));
      syncStatus.appendChild(el('span', 'sync-text', textValue));
      syncStatus.title = title || textValue;
    };
    if (listState !== 'ready') {
      syncStatus.classList.add('hidden');
      return;
    }
    if (syncState === 'refreshing') {
      show('is-busy', '', fromCache ? `快取 ${fmtSyncTime(syncedAt)} · 更新中` : '更新中', `${fromCache ? `目前顯示 ${fmtSyncTime(syncedAt)} 的快取資料，` : ''}正在向 Azure DevOps 取得最新資料`);
      syncStatus.prepend(el('span', 'mini-spinner'));
    } else if (syncState === 'error') {
      show('is-error', 'alert', `更新失敗${syncedAt ? ` · ${fmtSyncTime(syncedAt)}的資料` : ''}`, `無法向 Azure DevOps 更新：${syncError}\n目前顯示${fromCache ? '快取' : '上次'}的資料（${syncedAt ? UI.formatDateTime(new Date(syncedAt).toISOString()) : '時間不明'}）`);
      const retry = el('button', 'sync-retry', '重試');
      retry.type = 'button';
      retry.addEventListener('click', () => refreshWorkItems({ force: true }));
      syncStatus.appendChild(retry);
    } else if (syncState === 'cached') {
      show('is-cached', 'history', `快取 · ${fmtSyncTime(syncedAt)}`, `目前顯示快取資料（${UI.formatDateTime(new Date(syncedAt).toISOString())}）；已關閉自動背景更新，按重新整理取得最新資料`);
    } else if (syncedAt) {
      show('is-ok', '', `${fmtSyncTime(syncedAt)}更新`, `最後更新：${UI.formatDateTime(new Date(syncedAt).toISOString())}`);
    } else {
      syncStatus.classList.add('hidden');
    }
  }

  function updateListBar() {
    const diff = currentFilterDiff();
    const scopeParts = [];
    if (query.range !== 'all') scopeParts.push(rangeText());
    if (listState === 'loading') {
      listCount.textContent = '載入中…';
      listScope.textContent = '';
    } else if (listState === 'error') {
      listCount.textContent = '無法載入';
      listScope.textContent = '';
    } else if (listState === 'idle') {
      listCount.textContent = '—';
      listScope.textContent = '';
    } else if (listState === 'blocked') {
      listCount.textContent = '未查詢';
      listScope.textContent = rangeText();
    } else if (exactInfo) {
      listCount.textContent = exactInfo.notFound ? '找不到' : `#${exactInfo.id}`;
      listScope.textContent = '精確查詢';
    } else if (listMeta.truncated) {
      // 明確區分：總數（伺服器回報）、已載入、尚未載入
      listCount.textContent = `已載入 ${items.length}／${listMeta.queryLimitReached ? `${listMeta.total}+` : listMeta.total} 筆`;
      listScope.textContent = `${totalText()}符合，依${sortText()}${listMeta.hasMore ? `，尚有 ${Math.max(0, listMeta.total - listMeta.loaded)}${listMeta.queryLimitReached ? '+' : ''} 筆未載入` : ''}`;
    } else {
      listCount.textContent = `共 ${items.length} 筆`;
      if (diff.length) scopeParts.push(`${diff.length} 項篩選`);
      listScope.textContent = scopeParts.join(' · ');
    }
    listScope.title = listScope.textContent;
    const grouped = currentGroupKeys.length > 0;
    btnExpandAll.classList.toggle('hidden', !grouped);
    btnCollapseAll.classList.toggle('hidden', !grouped);
    if (grouped) {
      const collapsed = new Set(prefs.collapsed);
      btnExpandAll.disabled = !currentGroupKeys.some((k) => collapsed.has(k));
      btnCollapseAll.disabled = currentGroupKeys.every((k) => collapsed.has(k));
    }
    setSegValue(viewModeSeg, 'data-view', prefs.viewMode);
    setSegValue(listLayoutSeg, 'data-layout', prefs.listLayout);
    viewList.dataset.sync = syncState;
    renderSyncStatus();
  }

  function createTruncationNote() {
    const note = el('div', 'list-note');
    note.setAttribute('role', 'note');
    note.appendChild(icon('alert'));
    const notLoaded = Math.max(0, listMeta.total - listMeta.loaded);
    const atLimit = !listMeta.hasMore && notLoaded > 0;
    note.appendChild(el('span', '',
      `${totalText()}符合條件（由 TFS 對全部符合的工項篩選與排序），目前載入依「${sortText()}」的前 ${items.length} 筆；專案旁的數字是已載入筆數。` +
      (atLimit
        ? `已達「清單最多載入的工項數」${listMeta.limit ? `（${listMeta.limit}）` : ''}，請用專案、狀態或關鍵字縮小範圍，或到設定調高上限。`
        : '捲到清單最下方可載入更多。')));
    return note;
  }

  // 狀態分類資料不完整的專案：明確告知改用常見狀態名稱判斷，不默默排除
  function createCoverageNote() {
    const c = listMeta.stateCoverage;
    const names = (c.fallback || []).slice(0, 3).map(projectLabelOf).join('、');
    return createInfoNote(`${c.fallbackCount} 個專案的狀態分類尚未取得（${names}${c.fallbackCount > 3 ? ' 等' : ''}），暫以常見狀態名稱判斷未結案／已結案；資料載入後重新整理即會依實際分類查詢。`);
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
    const box = groupEls.get(key);
    if (box) {
      box.btn.focus({ preventScroll: true });
      // 收合時若標題已捲出畫面，捲回標題位置
      const cTop = content.getBoundingClientRect().top;
      if (box.root.getBoundingClientRect().top < cTop) box.root.scrollIntoView({ block: 'start' });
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

  function createInfoNote(textValue, actions = []) {
    const note = el('div', 'list-note is-info');
    note.setAttribute('role', 'note');
    note.appendChild(icon('info'));
    note.appendChild(el('span', '', textValue));
    actions.forEach((a) => note.appendChild(a));
    return note;
  }

  // 查詢範圍無法執行：不猜測、不自動切換，提供明確的下一步
  function renderBlocked() {
    const toAll = makeButton('查詢全部專案', 'btn-sm', 'folder', () => setRange('all'));
    if (blockedReason === 'no-favorites') {
      return renderEmpty({
        iconName: 'star',
        title: '尚未收藏專案',
        text: '在專案選單中點專案右側的 ☆ 即可收藏，收藏的專案會置頂顯示。',
        actions: [makeButton('選擇專案', 'btn-sm btn-primary', 'folder', openProjectPicker), toAll]
      });
    }
    if (blockedReason === 'unsupported') {
      return renderEmpty({
        iconName: 'alert',
        title: '此 Orca 版本不支援專案關聯',
        text: '需要可讀取 Orca 專案清單的版本（host API 1.7 以上）。請改用其他查詢範圍。',
        actions: [toAll]
      });
    }
    const name = orcaProjectName();
    const state = orcaCtx?.state;
    if (state === 'no-workspace' || (!name && state !== 'error')) {
      return renderEmpty({
        iconName: 'link',
        title: '目前沒有開啟的 Orca 專案',
        text: '切換到 Orca 左側的專案或 Workspace 後會自動帶入關聯的 TFS 專案。',
        actions: [toAll]
      });
    }
    if (state === 'error') {
      return renderEmpty({
        iconName: 'alert',
        cls: 'is-error',
        title: '無法讀取目前 Orca 專案',
        text: orcaCtx.error || '請確認外掛的 Workspace 讀取權限。',
        actions: [makeButton('重試', 'btn-sm btn-primary', 'refresh', async () => { await refreshOrcaContext(true); refreshWorkItems({ force: true }); }), toAll]
      });
    }
    const sug = (orcaCtx?.suggested || [])[0];
    return renderEmpty({
      iconName: 'link',
      title: `Orca 專案「${name}」尚未關聯 TFS 專案`,
      text: `未建立關聯時不會猜測或切換專案。${sug ? `可能的對應：${sug}（需你確認）。` : ''}`,
      actions: [makeButton('設定關聯', 'btn-sm btn-primary', 'link', openLinksSettings), toAll]
    });
  }

  // ---- 增量繪製 ----
  // 卡片依 id 快取並重複使用（內容沒變就不重建）；每個專案先繪製一部分，捲動到附近才加入其餘（收合的專案不繪製）
  const CHUNK = 80;
  const INITIAL_BUDGET = 160;
  const CARD_CACHE_MAX = 6000;
  const cardCache = new Map();   // id -> { sig, node }
  const groupEls = new Map();    // key -> { root, head, btn, body, spacer, sig }
  const renderedCount = new Map(); // key -> 目前已繪製的筆數
  let itemById = new Map();
  let rowHeight = { compact: 0, detailed: 0 };
  const FLAT_KEY = '\u0000all';
  const TAB_KEY_PREFIX = '\u0000tab:'; // 專案頁籤各自的已繪製筆數（與分組清單分開）
  let flatSpacer = null;
  const tabSpacers = new Map();

  const spacerObserver = typeof IntersectionObserver === 'function'
    ? new IntersectionObserver((entries) => {
      const keys = entries.filter((e) => e.isIntersecting).map((e) => e.target.dataset.key);
      if (!keys.length) return;
      for (const k of keys) renderedCount.set(k, (renderedCount.get(k) || 0) + CHUNK);
      withScrollAnchor(() => renderList()); // 上方的占位換成實際工項時，畫面不跳動
    }, { root: content, rootMargin: '600px 0px' })
    : null;

  function cardFor(item, detailed) {
    const t = typeInfo(item.type);
    const sig = [
      item.title, item.state, item.type, item.assignedTo, item.iterationPath, item.changedDate,
      detailed ? `d${UI.relativeTime(item.changedDate)}` : 'c', projectColorClass(item.projectName),
      selectedItem && selectedItem.id === item.id ? 's' : '', t.color
    ].join('\u0001');
    const hit = cardCache.get(item.id);
    if (hit && hit.sig === sig) return hit.node;
    const node = createWorkItemCard(item, { grouped: true, detailed });
    cardCache.set(item.id, { sig, node });
    return node;
  }

  // 讓 parent 的子節點依序等於 nodes：只移動、加入或移除有差異的節點
  function reconcile(parent, nodes) {
    let cur = parent.firstChild;
    for (const n of nodes) {
      if (cur === n) {
        cur = cur.nextSibling;
        continue;
      }
      parent.insertBefore(n, cur);
    }
    while (cur) {
      const next = cur.nextSibling;
      parent.removeChild(cur);
      cur = next;
    }
  }

  function estRow(detailed) {
    return rowHeight[detailed ? 'detailed' : 'compact'] || (detailed ? 54 : 34);
  }

  function makeSpacer(key) {
    const s = el('div', 'g-spacer');
    s.dataset.key = key;
    s.setAttribute('aria-hidden', 'true');
    return s;
  }

  // 一組工項的節點：已繪製的卡片＋尚未繪製部分的占位（高度相近，捲軸位置合理）
  function groupNodes(key, list, detailed, budgetRef, spacerOf) {
    let n = renderedCount.get(key);
    if (n === undefined) {
      n = Math.min(list.length, Math.max(0, budgetRef.left));
      if (n < list.length && n < 20) n = Math.min(list.length, 20); // 每個展開的專案至少先顯示一部分
      renderedCount.set(key, n);
    }
    n = Math.min(n, list.length);
    budgetRef.left -= n;
    const nodes = list.slice(0, n).map((it) => cardFor(it, detailed));
    const rest = list.length - n;
    if (rest > 0) {
      const sp = spacerOf();
      sp.style.height = `${Math.round(rest * estRow(detailed))}px`;
      sp.title = `還有 ${rest} 筆，捲動到這裡時顯示`;
      nodes.push(sp);
    }
    return nodes;
  }

  function groupLabelOf(key, g) {
    return g ? g.label : projectLabelOf(key);
  }

  function groupBox(key, g, isCollapsed) {
    let box = groupEls.get(key);
    if (!box) {
      const root = el('div', 'grp');
      root.dataset.key = key;
      const head = el('div', 'ghead');
      const handle = el('span', 'g-handle');
      handle.appendChild(icon('grip'));
      handle.title = '拖曳調整專案順序（也可選取專案標題後按 Alt+↑／↓）';
      handle.addEventListener('pointerdown', (e) => startGroupDrag(e, key));
      const btn = el('button', 'group');
      btn.type = 'button';
      btn.dataset.key = key;
      btn.addEventListener('click', () => toggleGroup(key));
      btn.addEventListener('keydown', (e) => {
        if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
          e.preventDefault();
          moveGroupBy(key, e.key === 'ArrowUp' ? -1 : 1);
        }
      });
      head.append(handle, btn);
      const body = el('div', 'gbody');
      root.append(head, body);
      box = { root, head, btn, body, spacer: null, sig: '' };
      groupEls.set(key, box);
    }
    const color = projectColorClass(g.name || key);
    const partial = listMeta.truncated;
    const fav = prefs.favorites.includes(g.name);
    const sig = [g.label, g.name, g.items.length, isCollapsed, partial, color, fav].join('\u0001');
    if (box.sig !== sig) {
      box.sig = sig;
      const btn = box.btn;
      btn.className = `group ${color}${isCollapsed ? ' is-collapsed' : ''}`;
      btn.setAttribute('aria-expanded', String(!isCollapsed));
      const loadedNote = partial ? `（已載入 ${g.items.length} 筆，清單尚未完整載入，實際可能更多）` : `（${g.items.length} 筆）`;
      btn.title = `${isCollapsed ? '展開' : '收合'}專案：${g.label}${g.name && g.name !== g.label ? `（${g.name}）` : ''}${loadedNote}\nAlt+↑／↓ 調整專案順序`;
      btn.textContent = '';
      btn.appendChild(icon('chevron-right', 'chev'));
      const text = el('span', 'g-text');
      if (fav) text.appendChild(icon('star-fill', 'g-star'));
      text.appendChild(el('span', 'g-label', g.label));
      if (g.name && g.name !== g.label) text.appendChild(el('span', 'g-code', g.name));
      btn.appendChild(text);
      const count = el('span', 'g-count', `${g.items.length}${partial ? '+' : ''}`);
      count.setAttribute('aria-label', partial ? `已載入 ${g.items.length} 筆` : `${g.items.length} 筆`);
      btn.appendChild(count);
      box.root.className = `grp ${color}${isCollapsed ? ' is-collapsed' : ''}`;
    }
    return box;
  }

  // 是否依專案分組：設定為分組，且查詢範圍不是單一專案、不是 #ID 精確查詢
  function isGrouped() {
    if (exactInfo || prefs.groupBy === 'none') return false;
    const scoped = resolveRange().projects;
    return !(scoped && scoped.length === 1);
  }

  // 完整的專案順序（含目前不在清單中的專案）
  function fullProjectOrder(extra = []) {
    return UI.effectiveProjectOrder(prefs.projectOrder, [...projects.map((p) => p.name), ...extra], projectLabelOf);
  }

  const listFooter = el('div', 'list-footer');
  function renderFooter() {
    listFooter.textContent = '';
    const notLoaded = Math.max(0, listMeta.total - listMeta.loaded);
    if (listState !== 'ready' || exactInfo || !listMeta.truncated || !notLoaded) {
      listFooter.classList.add('hidden');
      return;
    }
    listFooter.classList.remove('hidden');
    const info = el('span', 'lf-text', `已載入 ${listMeta.loaded}／${listMeta.queryLimitReached ? `${listMeta.total}+` : listMeta.total} 筆 · 尚有 ${notLoaded}${listMeta.queryLimitReached ? '+' : ''} 筆未載入`);
    listFooter.appendChild(info);
    if (listMeta.hasMore) {
      const n = Math.min(perf.pageSize, notLoaded, listMeta.limit ? listMeta.limit - listMeta.loaded : Infinity);
      const b = makeButton(loadingMore ? '載入中…' : `載入更多 ${n} 筆`, 'btn-sm', loadingMore ? '' : 'arrow-down', loadMore);
      b.id = 'btn-load-more';
      b.disabled = loadingMore;
      listFooter.appendChild(b);
    } else {
      listFooter.appendChild(el('span', 'lf-text muted', `已達最多載入數${listMeta.limit ? ` ${listMeta.limit}` : ''}，可在設定調整`));
    }
  }

  function measureRows() {
    const key = prefs.viewMode === 'detailed' ? 'detailed' : 'compact';
    if (rowHeight[key]) return;
    const c = viewList.querySelector(`.wi.${key}`);
    if (c && c.offsetHeight) rowHeight[key] = c.offsetHeight + 2;
  }

  // 依目前狀態繪製清單；資料或設定改變時重複呼叫，只更新有差異的節點
  function renderList() {
    updateProjectTabs();
    renderListBody();
    renderProjectTabs();
  }

  function renderListBody() {
    currentGroupKeys = [];
    itemById = new Map(allItems.map((i) => [i.id, i]));

    const special = (() => {
      if (listState === 'loading' && items.length === 0) {
        return renderEmpty({ spinner: true, title: '正在載入工項…', text: '向 Azure DevOps 查詢符合條件的工項。' });
      }
      if (listState === 'error') {
        return renderEmpty({
          iconName: 'alert',
          cls: 'is-error',
          title: isAuthError(listError) ? '驗證失敗，無法讀取 Azure DevOps' : '無法連線到 Azure DevOps',
          text: listError,
          actions: [
            makeButton('重試', 'btn-sm btn-primary', 'refresh', () => refreshWorkItems({ force: true })),
            makeButton('檢查設定', 'btn-sm', 'settings', () => btnSettings.click())
          ]
        });
      }
      if (listState === 'idle') return document.createComment('idle');
      if (listState === 'blocked') return renderBlocked();
      return null;
    })();
    if (special) {
      reconcile(viewList, [special]);
      updateListBar();
      return;
    }

    const top = [];
    if (orcaNote) top.push(createInfoNote(orcaNote, [makeButton('設定關聯', 'btn-sm btn-ghost', 'link', openLinksSettings)]));
    if (items.length === 0) {
      if (exactInfo) {
        top.push(renderEmpty({
          iconName: 'inbox',
          title: `找不到 #${exactInfo.id}`,
          text: '工項不存在，或你沒有讀取這筆工項的權限。精確查詢不套用其他篩選條件。',
          actions: [makeButton('清除搜尋', 'btn-sm', 'close', () => searchClear.click())]
        }));
      } else {
        const hasFilters = currentFilterDiff().length > 0 || searchText.trim();
        top.push(renderEmpty({
          iconName: 'inbox',
          title: '沒有符合條件的工項',
          text: hasFilters ? '試著調整搜尋或篩選條件。' : `目前沒有${STATE_MODE_LABEL[query.stateMode] === '全部狀態' ? '' : STATE_MODE_LABEL[query.stateMode]}的工項。`,
          actions: currentFilterDiff().length ? [makeButton('清除篩選', 'btn-sm', 'close', clearFilters)] : []
        }));
      }
      reconcile(viewList, top);
      updateListBar();
      return;
    }

    if (listMeta.stateCoverage && listMeta.stateCoverage.fallbackCount) top.push(createCoverageNote());
    if (listMeta.truncated && !exactInfo) top.push(createTruncationNote());
    const detailed = prefs.viewMode === 'detailed';
    const budget = { left: INITIAL_BUDGET };
    const blocks = [];

    if (isTabsLayout() && activeTab) {
      // 專案頁籤：只顯示這個專案的工項（不重複顯示專案標題），組內維持伺服器的排序結果
      const list = items.filter((i) => (i.projectName || 'unknown') === activeTab);
      const key = TAB_KEY_PREFIX + activeTab;
      blocks.push(...groupNodes(key, list, detailed, budget, () => {
        let sp = tabSpacers.get(key);
        if (!sp) { sp = makeSpacer(key); tabSpacers.set(key, sp); }
        return sp;
      }));
    } else if (isGrouped()) {
      // 依專案分組；組內維持伺服器的排序結果。專案順序使用自訂順序（與工項排序分開）
      const groups = new Map();
      for (const item of items) {
        const key = item.projectName || 'unknown';
        if (!groups.has(key)) {
          groups.set(key, {
            label: findProjectByName(key) ? projectLabelOf(key) : (item.projectLabel || key),
            name: item.projectName || '',
            items: []
          });
        }
        groups.get(key).items.push(item);
      }
      const keys = UI.sortByOrder([...groups.keys()], fullProjectOrder([...groups.keys()]), (k) => groupLabelOf(k, groups.get(k)));
      // 不在專案目錄中的群組（例如未分類）也給顏色
      ensureProjectColors([...projects.map((p) => p.name), ...keys]);
      const collapsed = new Set(prefs.collapsed);
      for (const key of keys) {
        currentGroupKeys.push(key);
        const g = groups.get(key);
        const isCollapsed = collapsed.has(key);
        const box = groupBox(key, g, isCollapsed);
        if (isCollapsed) reconcile(box.body, []);
        else {
          const nodes = groupNodes(key, g.items, detailed, budget, () => {
            if (!box.spacer) box.spacer = makeSpacer(key);
            return box.spacer;
          });
          reconcile(box.body, nodes);
        }
        blocks.push(box.root);
      }
    } else {
      blocks.push(...groupNodes(FLAT_KEY, items, detailed, budget, () => {
        if (!flatSpacer) flatSpacer = makeSpacer(FLAT_KEY);
        return flatSpacer;
      }));
    }
    renderFooter();
    reconcile(viewList, [...top, ...blocks, listFooter]);

    // 占位元素進入可視範圍附近時再繪製其餘工項
    if (spacerObserver) {
      spacerObserver.disconnect();
      viewList.querySelectorAll('.g-spacer').forEach((s) => spacerObserver.observe(s));
    } else {
      // 不支援 IntersectionObserver：全部繪製
      let more = false;
      viewList.querySelectorAll('.g-spacer').forEach((s) => { renderedCount.set(s.dataset.key, Infinity); more = true; });
      if (more) return renderList();
    }
    measureRows();
    if (cardCache.size > CARD_CACHE_MAX) {
      for (const id of cardCache.keys()) if (!itemById.has(id)) cardCache.delete(id);
    }
    updateListBar();
  }

  // ---- v1.9.0：專案頁籤 ----
  // 頁籤依「目前已取得、符合搜尋與篩選條件」的工項產生；只切換顯示範圍，不改變查詢、不呼叫 TFS。
  const isTabsLayout = () => prefs.listLayout === 'tabs';
  // 檢視鍵：各版面、各頁籤分別記憶捲動位置
  const viewKey = () => `${prefs.listLayout}\u0000${isTabsLayout() ? activeTab : ''}`;
  const tabNodes = new Map(); // 頁籤 key -> { btn, sig }
  let tabStripSig = '';
  let tabShownKey = null;     // 上次已捲動到可視範圍的頁籤

  function tabLabelOf(key, item) {
    return findProjectByName(key) ? projectLabelOf(key) : ((item && item.projectLabel) || key);
  }

  // 換了 Collection：改用該 Collection 記住的頁籤，舊的捲動位置不適用
  function onCollectionMaybeChanged() {
    const ck = UI.collectionKey(currentTfsUrl);
    if (ck === tabCollKey) return;
    tabCollKey = ck;
    activeTab = (ck && prefs.projectTabs[ck]) || '';
    preSearchTab = activeTab;
    tabSearch = '';
    tabScroll.clear();
    tabShownKey = null;
  }

  // 設定目前頁籤；搜尋中的選擇只是暫時的，不保存（重新開啟時沒有搜尋條件）
  function setActiveTab(tab) {
    if (tab === activeTab) return false;
    activeTab = tab;
    if (!tabSearch && tabCollKey) {
      prefs.projectTabs = UI.rememberProjectTab(prefs.projectTabs, tabCollKey, tab);
      savePrefs();
    }
    return true;
  }

  // 每次送出查詢前：換了關鍵字或編號搜尋就回到「全部」；清除搜尋後恢復搜尋前的頁籤
  function noteSearchForTabs(search) {
    const s = String(search || '').trim();
    if (s === tabSearch) return;
    if (!tabSearch) preSearchTab = activeTab;
    tabSearch = s;
    activeTab = s ? '' : preSearchTab;
  }

  // 依目前結果更新頁籤清單；目前專案已沒有符合的工項時回到「全部」（載入中不判斷）
  function updateProjectTabs() {
    if (listState !== 'ready' || !isTabsLayout()) {
      currentTabs = [];
      return;
    }
    const keys0 = [...new Set(items.map((i) => i.projectName || 'unknown'))];
    ensureProjectColors([...projects.map((p) => p.name), ...keys0]); // 與分組清單相同的專案配色
    currentTabs = UI.buildProjectTabs(items, fullProjectOrder(keys0), tabLabelOf);
    const next = UI.resolveActiveTab(activeTab, currentTabs, { ready: true });
    if (next !== activeTab) {
      const gone = activeTab;
      setActiveTab(next);
      if (gone && currentView === 'list') liveRegion.textContent = `專案「${projectLabelOf(gone)}」已沒有符合條件的工項，已切換到全部`;
    }
  }

  function tabCountText(count, partial) {
    return `${count}${partial ? '+' : ''}`;
  }

  function tabNode(key) {
    let n = tabNodes.get(key);
    if (n) return n;
    const btn = el('button', 'ptab');
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.dataset.key = key;
    btn.addEventListener('click', () => switchTab(key));
    btn.addEventListener('keydown', onTabKey);
    n = { btn, sig: '' };
    tabNodes.set(key, n);
    return n;
  }

  function paintTab(n, t, { partial, selected, loading }) {
    const isAll = t.key === '';
    const color = isAll ? '' : projectColorClass(t.key);
    const sig = [t.label, t.name, t.count, partial, loading, color, selected].join('\u0001');
    if (n.sig === sig) return n.btn;
    n.sig = sig;
    const b = n.btn;
    b.className = `ptab${isAll ? ' is-all' : ` ${color}`}${selected ? ' is-active' : ''}`;
    b.setAttribute('aria-selected', String(selected));
    b.tabIndex = selected ? 0 : -1;
    b.setAttribute('aria-controls', 'view-list');
    b.textContent = '';
    if (!isAll) b.appendChild(el('span', 'pt-dot'));
    b.appendChild(el('span', 'pt-label', t.label));
    const countText = loading ? '…' : tabCountText(t.count, partial);
    b.appendChild(el('span', 'pt-count', countText));
    const nText = loading ? '載入中' : partial ? `已載入 ${t.count} 筆（清單尚未完整載入，實際可能更多）` : `${t.count} 筆`;
    if (isAll) {
      b.title = loading ? '全部專案（載入中）'
        : partial ? `全部專案\n已載入 ${t.count}／${listMeta.queryLimitReached ? `${listMeta.total}+` : listMeta.total} 筆符合條件（清單尚未完整載入）`
          : `全部專案\n${t.count} 筆`;
    } else {
      b.title = `${t.label}\n原始專案名稱：${t.name || '（未分類）'}\n${nText}`;
    }
    b.setAttribute('aria-label', `${t.label}，${loading ? '載入中' : partial ? `已載入 ${t.count} 筆` : `${t.count} 筆`}`);
    return b;
  }

  function renderProjectTabs() {
    const show = isTabsLayout() && currentView === 'list' && listState !== 'blocked' && listState !== 'error' && listState !== 'idle';
    projectTabsBar.classList.toggle('hidden', !show);
    if (!show) { tabStripSig = ''; return; }
    const loading = listState !== 'ready';
    const partial = !loading && listMeta.truncated && !exactInfo;
    const allNode = tabNode('');
    if (ptFixed.firstChild !== allNode.btn) reconcile(ptFixed, [allNode.btn]);
    paintTab(allNode, { key: '', label: '全部', name: '', count: items.length }, { partial, selected: activeTab === '' || loading, loading });
    const nodes = currentTabs.map((t) => paintTab(tabNode(t.key), t, { partial, selected: activeTab === t.key && !loading, loading: false }));
    reconcile(ptTrack, nodes);
    // 不再出現的頁籤釋放節點（大量專案切換條件時不累積）
    if (tabNodes.size > currentTabs.length + 1 + 50) {
      const keep = new Set(['', ...currentTabs.map((t) => t.key)]);
      for (const k of tabNodes.keys()) if (!keep.has(k)) tabNodes.delete(k);
    }
    const sig = currentTabs.map((t) => `${t.key}\u0001${t.label}\u0001${t.count}`).join('\u0002') + `\u0003${partial}`;
    if (sig !== tabStripSig) {
      tabStripSig = sig;
      updateTabOverflow();
    }
    // 選中的頁籤捲動到可視範圍（重新開啟時頁籤要等結果出現才存在）
    if (tabShownKey !== activeTab && !loading && scrollTabIntoView(activeTab, false)) tabShownKey = activeTab;
    viewList.dataset.tab = activeTab;
  }

  // 頁籤超出可視範圍：顯示左右捲動與溢出選單
  function updateTabOverflow() {
    if (projectTabsBar.classList.contains('hidden')) return;
    // 不切換 class 來量測（避免中斷進行中的平滑捲動）：顯示按鈕時，頁籤列少了按鈕的寬度
    const has = projectTabsBar.classList.contains('is-overflow');
    const navW = has ? ptPrev.offsetWidth + ptNext.offsetWidth + ptMore.offsetWidth : 0;
    const over = ptTrack.scrollWidth > ptTrack.clientWidth + navW + 1;
    if (over !== has) projectTabsBar.classList.toggle('is-overflow', over);
    updateTabNav();
  }

  function updateTabNav() {
    const max = ptTrack.scrollWidth - ptTrack.clientWidth;
    ptPrev.disabled = ptTrack.scrollLeft <= 1;
    ptNext.disabled = ptTrack.scrollLeft >= max - 1;
    projectTabsBar.classList.toggle('at-start', ptPrev.disabled);
    projectTabsBar.classList.toggle('at-end', ptNext.disabled);
  }

  const reducedMotion = () => Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

  // 把選中的頁籤捲動到可視範圍（只捲動頁籤列，不影響清單）
  function scrollTabIntoView(key, smooth = true) {
    const n = tabNodes.get(key);
    if (!n || !ptTrack.contains(n.btn)) {
      if (key !== '') return false;
      if (ptTrack.scrollLeft) ptTrack.scrollTo({ left: 0, behavior: smooth && !reducedMotion() ? 'smooth' : 'auto' });
      return true;
    }
    const b = n.btn;
    const pad = 26; // 大於兩側淡出的寬度
    const left = b.offsetLeft;
    const right = left + b.offsetWidth;
    let to = null;
    if (left - pad < ptTrack.scrollLeft) to = Math.max(0, left - pad);
    else if (right + pad > ptTrack.scrollLeft + ptTrack.clientWidth) to = right + pad - ptTrack.clientWidth;
    // 距離遠（例如從溢出選單選到最後面的專案）直接跳過去；鄰近的頁籤才平滑捲動
    const near = to !== null && Math.abs(to - ptTrack.scrollLeft) <= ptTrack.clientWidth * 1.5;
    if (to !== null) ptTrack.scrollTo({ left: to, behavior: smooth && near && !reducedMotion() ? 'smooth' : 'auto' });
    return true;
  }

  // 切換頁籤：記住目前頁籤的捲動位置，恢復目標頁籤上次的位置；只重繪，不查詢
  function switchTab(key, { focus = false } = {}) {
    if (!isTabsLayout() || listState !== 'ready') return;
    if (key !== '' && !currentTabs.some((t) => t.key === key)) return;
    if (key !== activeTab) {
      tabScroll.set(viewKey(), content.scrollTop);
      setActiveTab(key);
      tabShownKey = key; // 下面以平滑捲動把頁籤帶到可視範圍
      renderList();
      const top = tabScroll.get(viewKey()) || 0;
      content.scrollTop = top;
      const t = currentTabs.find((x) => x.key === key);
      liveRegion.textContent = key ? `${t ? t.label : key}，${t ? t.count : 0} 筆` : `全部專案，${items.length} 筆`;
    }
    scrollTabIntoView(key, true);
    if (focus) tabNodes.get(key)?.btn.focus({ preventScroll: true });
  }

  // 頁籤鍵盤操作：←／→ 切換、Home／End 到第一個／最後一個
  function onTabKey(e) {
    const keys = ['', ...currentTabs.map((t) => t.key)];
    const i = keys.indexOf(e.currentTarget.dataset.key);
    let j = -1;
    if (e.key === 'ArrowRight') j = Math.min(keys.length - 1, i + 1);
    else if (e.key === 'ArrowLeft') j = Math.max(0, i - 1);
    else if (e.key === 'Home') j = 0;
    else if (e.key === 'End') j = keys.length - 1;
    if (j < 0) return;
    e.preventDefault();
    switchTab(keys[j], { focus: true });
  }

  // 溢出選單：列出全部頁籤，可搜尋專案名稱及別名
  function openTabMenu() {
    if (listState !== 'ready') return;
    const partial = listMeta.truncated && !exactInfo;
    const all = { key: '', label: '全部', name: '', count: items.length };
    Picker.open({
      anchor: ptMore,
      title: '專案頁籤',
      multi: false,
      searchable: true,
      alignRight: true,
      minWidth: 240,
      placeholder: '搜尋專案名稱或別名',
      emptyText: '沒有符合的專案',
      footer: partial ? '數字為已載入的筆數，清單尚未完整載入' : '',
      sections: (q) => [{
        items: [all, ...currentTabs].filter((t) => UI.matchProjectTab(t, q)).map((t) => ({
          kind: 'radio',
          value: t.key,
          label: t.label,
          sub: `${t.key && t.name && t.name !== t.label ? `${t.name} · ` : ''}${tabCountText(t.count, partial)} 筆`,
          color: t.key ? projectColorClass(t.key) : '',
          title: t.key ? `${t.label}\n原始專案名稱：${t.name || '（未分類）'}` : '全部專案',
          checked: t.key === activeTab
        }))
      }],
      onPick: (it) => {
        switchTab(it.value);
        return 'close';
      }
    });
  }

  // 切換版面（分組清單／專案頁籤）：保留搜尋、篩選與排序，各版面分別記憶捲動位置
  function setListLayout(layout) {
    if (!UI.LIST_LAYOUTS.includes(layout) || layout === prefs.listLayout) return;
    if (currentView === 'list') tabScroll.set(viewKey(), content.scrollTop);
    Picker.close();
    prefs.listLayout = layout;
    savePrefs();
    tabShownKey = null;
    tabStripSig = '';
    renderList();
    content.scrollTop = tabScroll.get(viewKey()) || 0;
    liveRegion.textContent = layout === 'tabs' ? '已切換為專案頁籤' : '已切換為分組清單';
  }

  // 以滑鼠按住頁籤列左右拖曳來捲動；移動超過門檻才算拖曳，放開後不觸發頁籤點擊
  const TAB_PAN_THRESHOLD = 5;
  function setupTabPan() {
    let pan = null;
    let suppressClick = false;
    const end = (e) => {
      if (!pan) return;
      const moved = pan.moved;
      if (pan.captured && ptTrack.hasPointerCapture?.(pan.id)) ptTrack.releasePointerCapture(pan.id);
      pan = null;
      ptTrack.classList.remove('is-panning');
      if (moved && e && e.type === 'pointerup') {
        suppressClick = true;
        setTimeout(() => { suppressClick = false; }, 0);
      }
    };
    ptTrack.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'mouse' || e.button !== 0) return;
      if (ptTrack.scrollWidth <= ptTrack.clientWidth + 1) return;
      pan = { id: e.pointerId, x: e.clientX, left: ptTrack.scrollLeft, moved: false, captured: false };
    });
    ptTrack.addEventListener('pointermove', (e) => {
      if (!pan || e.pointerId !== pan.id) return;
      if (!(e.buttons & 1)) { end(e); return; }
      const dx = e.clientX - pan.x;
      if (!pan.moved) {
        if (Math.abs(dx) < TAB_PAN_THRESHOLD) return;
        pan.moved = true;
        ptTrack.classList.add('is-panning');
        try { ptTrack.setPointerCapture(pan.id); pan.captured = true; } catch { /* 指標已離開 */ }
      }
      e.preventDefault();
      ptTrack.scrollLeft = pan.left - dx;
    });
    ptTrack.addEventListener('pointerup', end);
    ptTrack.addEventListener('pointercancel', end);
    ptTrack.addEventListener('lostpointercapture', () => { if (pan && pan.captured) end(null); });
    // 拖曳後放開不切換頁籤
    ptTrack.addEventListener('click', (e) => {
      if (!suppressClick) return;
      suppressClick = false;
      e.preventDefault();
      e.stopPropagation();
    }, true);
    // 避免拖曳時瀏覽器啟動原生拖放或選取文字
    ptTrack.addEventListener('dragstart', (e) => e.preventDefault());
  }

  function setupProjectTabs() {
    ptMore.addEventListener('click', openTabMenu);
    ptPrev.addEventListener('click', () => ptTrack.scrollBy({ left: -Math.max(80, ptTrack.clientWidth * 0.7), behavior: reducedMotion() ? 'auto' : 'smooth' }));
    ptNext.addEventListener('click', () => ptTrack.scrollBy({ left: Math.max(80, ptTrack.clientWidth * 0.7), behavior: reducedMotion() ? 'auto' : 'smooth' }));
    ptTrack.addEventListener('scroll', updateTabNav, { passive: true });
    // 滑鼠滾輪在頁籤列上改為水平捲動
    ptTrack.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      if (ptTrack.scrollWidth <= ptTrack.clientWidth) return;
      e.preventDefault();
      ptTrack.scrollLeft += e.deltaY;
    }, { passive: false });
    setupTabPan();
    if (typeof ResizeObserver === 'function') new ResizeObserver(() => updateTabOverflow()).observe(projectTabsBar);
    else window.addEventListener('resize', updateTabOverflow);
    listLayoutSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-layout]');
      if (btn) setListLayout(btn.dataset.layout);
    });
  }

  // ---- 專案自訂順序：拖曳（明確的拖曳把手）、鍵盤 Alt+↑／↓、設定頁的排序管理 ----
  function applyProjectOrder(visibleNew, { announce = true } = {}) {
    const full = fullProjectOrder(visibleNew);
    const next = UI.reorderVisible(full, visibleNew);
    if (next.join('\u0000') === full.join('\u0000') && prefs.projectOrder.length) return false;
    prefs.projectOrder = next;
    savePrefs();
    renderList();
    if (currentView === 'settings') { renderAliases(); renderColorPreview(); }
    if (announce) liveRegion.textContent = '已更新專案順序';
    return true;
  }

  function moveGroupBy(key, delta) {
    const keys = currentGroupKeys.slice();
    const i = keys.indexOf(key);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= keys.length) return;
    applyProjectOrder(UI.moveInOrder(keys, key, j));
    const box = groupEls.get(key);
    if (box) {
      box.btn.focus({ preventScroll: true });
      box.root.scrollIntoView({ block: 'nearest' });
    }
  }

  /**
   * 通用的垂直拖曳排序（指標事件），滑順版：
   *  拖曳中的項目「浮起」跟著指標移動，其他項目以動畫滑開讓出位置；放開時落到目標位置再套用新順序。
   *  keys：目前看得到的項目順序；elOf(key)：項目元素；headOf(key)：未使用（相容舊參數）
   *  container：項目所在容器；scroller：可捲動容器（靠近邊緣時自動捲動）
   */
  const SLIDE_MS = 180;
  const SLIDE_EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)';
  function beginDrag(e, { key, keys, elOf, container, scroller, onDrop }) {
    if (e.button !== 0 || keys.length < 2) return;
    e.preventDefault();
    e.stopPropagation();
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const ms = reduce ? 0 : SLIDE_MS;
    const from = keys.indexOf(key);
    const st = { moved: false, index: from, y0: e.clientY, raf: 0, lastY: e.clientY, scroll0: scroller.scrollTop, done: false };
    const target = e.currentTarget;
    try { target.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    let items = null; // [{ k, el, top, h }]（以拖曳開始時的位置為準，含捲動量）
    let dragH = 0;

    const measure = () => {
      const sTop = scroller.scrollTop;
      items = keys.map((k) => {
        const node = elOf(k);
        const r = node.getBoundingClientRect();
        return { k, el: node, top: r.top + sTop, h: r.height };
      });
      const me = items[from];
      // 拖曳項目佔用的空間＝本身高度＋與下一項（或上一項）的間距
      const next = items[from + 1];
      const prev = items[from - 1];
      const gap = next ? next.top - (me.top + me.h) : prev ? me.top - (prev.top + prev.h) : 0;
      dragH = me.h + Math.max(0, gap);
    };

    const offsetY = () => st.lastY - st.y0 + (scroller.scrollTop - st.scroll0);

    const layout = () => {
      const dy = offsetY();
      const me = items[from];
      me.el.style.transform = `translate3d(0, ${dy}px, 0) scale(1.015)`;
      const center = me.top + me.h / 2 + dy;
      // 目標位置：拖曳項目中心越過其他項目中心時交換
      let idx = from;
      for (let i = from + 1; i < items.length; i++) if (center > items[i].top + items[i].h / 2) idx = i;
      for (let i = from - 1; i >= 0; i--) if (center < items[i].top + items[i].h / 2) idx = i;
      st.index = idx;
      items.forEach((it, i) => {
        if (i === from) return;
        let shift = 0;
        if (from < idx && i > from && i <= idx) shift = -dragH;
        else if (idx < from && i >= idx && i < from) shift = dragH;
        it.el.style.transform = shift ? `translate3d(0, ${shift}px, 0)` : '';
      });
    };

    const autoScroll = () => {
      st.raf = 0;
      if (!st.moved || st.done) return;
      const r = scroller.getBoundingClientRect();
      const edge = 36;
      let dy = 0;
      if (st.lastY < r.top + edge) dy = -Math.ceil((r.top + edge - st.lastY) / 3);
      else if (st.lastY > r.bottom - edge) dy = Math.ceil((st.lastY - (r.bottom - edge)) / 3);
      if (dy) {
        scroller.scrollTop += dy;
        layout();
        st.raf = requestAnimationFrame(autoScroll);
      }
    };

    const start = () => {
      st.moved = true;
      measure();
      document.body.classList.add('is-sorting');
      container.classList.add('is-sorting-list');
      items.forEach((it, i) => {
        it.el.style.willChange = 'transform';
        it.el.style.transition = i === from ? 'box-shadow 120ms ease' : `transform ${ms}ms ${SLIDE_EASE}`;
      });
      items[from].el.classList.add('is-lifted');
    };

    const move = (ev) => {
      st.lastY = ev.clientY;
      if (!st.moved) {
        if (Math.abs(ev.clientY - st.y0) < 4) return;
        start();
      }
      layout();
      if (!st.raf) st.raf = requestAnimationFrame(autoScroll);
    };

    const cleanup = () => {
      if (!items) return;
      items.forEach((it) => {
        it.el.style.transition = 'none';
        it.el.style.transform = '';
        it.el.style.willChange = '';
      });
      items[from].el.classList.remove('is-lifted');
      container.classList.remove('is-sorting-list');
      // 下一個畫格再移除 transition 設定，避免清除位移時出現動畫
      requestAnimationFrame(() => items.forEach((it) => { it.el.style.transition = ''; }));
    };

    const end = (commit) => {
      if (st.done) return;
      st.done = true;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', esc, true);
      if (st.raf) cancelAnimationFrame(st.raf);
      document.body.classList.remove('is-sorting');
      if (!st.moved) return;
      const to = commit ? st.index : from;
      const me = items[from];
      // 落點：往下移時與目標項目的底部對齊，往上移時與目標項目的頂部對齊
      let land = 0;
      if (to > from) land = items[to].top + items[to].h - (me.top + me.h);
      else if (to < from) land = items[to].top - me.top;
      if (!commit) items.forEach((it, i) => { if (i !== from) it.el.style.transform = ''; });
      me.el.style.transition = `transform ${ms}ms ${SLIDE_EASE}, box-shadow ${ms}ms ease`;
      me.el.style.transform = `translate3d(0, ${land - (scroller.scrollTop - st.scroll0)}px, 0)`;
      me.el.classList.remove('is-lifted');
      setTimeout(() => {
        cleanup();
        if (commit && to !== from) onDrop(UI.moveInOrder(keys, key, to));
      }, ms + 10);
    };
    const up = () => end(true);
    const cancel = () => end(false);
    const esc = (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); end(false); } };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', esc, true);
  }

  function startGroupDrag(e, key) {
    beginDrag(e, {
      key,
      keys: currentGroupKeys.slice(),
      elOf: (k) => groupEls.get(k).root,
      container: viewList,
      scroller: content,
      onDrop: (keys) => applyProjectOrder(keys)
    });
  }

  async function openOrderSettings() {
    await openSettings();
    expandSection('alias-section');
    $('alias-order-head').scrollIntoView({ block: 'start' });
  }

  function openExternalUrl(url) {
    if (!url || !/^(https?:\/\/|mailto:)/i.test(url)) return;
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
        link.title = `在外掛內開啟 #${p.id}（可用「上一筆」返回）`;
        link.addEventListener('click', () => navigateToItem(p.id, { id: p.id, title: p.title, type: p.type, state: p.state, webUrl: p.webUrl }));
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

  // ---- 第四階段：工項詳情（內容區、瀏覽路徑、背景更新） ----
  // 瀏覽路徑：從清單開啟的工項是第一層；在關聯工項中點選會往下一層，「上一筆」回到前一層。
  // 點到路徑上已有的工項（循環關聯）時直接回到那一層，不會無限堆疊。
  let detailNav = [];          // [{ id, item, detail, cachedAt, fresh, scrollTop }]
  let detailSeq = 0;
  let currentTfsUrl = '';
  let media = null;
  let viewer = null;
  let detailView = null;
  const DETAIL_NAV_MAX = 30;

  function setupDetailModules() {
    if (!window.TfsRich || !window.TfsMedia || !window.TfsViewer || !window.TfsDetail) return;
    media = window.TfsMedia.create({ request: (name, input) => callWorker(name, input) });
    viewer = window.TfsViewer.create({
      icon,
      onDownload: (it) => {
        if (!it || !it.download) return;
        it.download().then((st) => { if (st === 'saved') showBanner(`已儲存「${it.name}」`, 'success'); })
          .catch((err) => showBanner(err.needsGesture ? '圖片已準備好，請再按一次「下載」開啟儲存對話框。' : (err.message || String(err)), err.needsGesture ? 'info' : 'error'));
      },
      onOpenExternal: (it) => { if (it && it.webUrl) openExternalUrl(it.webUrl); }
    });
    detailView = window.TfsDetail.create({
      icon,
      el,
      request: (name, input) => callWorker(name, input),
      media,
      viewer,
      scroller: detailBody,
      tabsEl: detailTabs,
      panels: { desc: $('dpanel-desc'), comments: $('dpanel-comments'), attachments: $('dpanel-attachments'), links: $('dpanel-links'), other: $('dpanel-other') },
      getPrefs: () => prefs,
      savePrefs,
      getBase: () => currentTfsUrl,
      getTheme: () => (document.body.classList.contains('light') ? 'light' : 'dark'),
      openExternal: openExternalUrl,
      openWorkItem: (id, summary) => navigateToItem(id, summary),
      saveBlob,
      showText: showTextPreview,
      showBanner,
      typeInfo,
      applyTypeColor,
      makeStatePill,
      formatBytes: UI.formatBytes,
      formatDateTime: UI.formatDateTime,
      relativeTime: (v) => UI.relativeTime(v)
    });
    detailView.attach(detailBody);
  }

  // 以 Orca 的儲存對話框存檔：路徑由使用者選擇，同名檔案由系統對話框詢問是否取代，不會無聲覆蓋
  async function saveBlob(blob, name) {
    const files = window.orca && window.orca.files;
    if (!files || typeof files.saveAs !== 'function') throw new Error('此 Orca 版本不支援由外掛儲存檔案，請在瀏覽器開啟原始工項下載。');
    if (blob.size > 64 * 1024 * 1024) throw new Error('檔案超過 Orca 可儲存的上限（64 MB），請在瀏覽器開啟原始工項下載。');
    const data = await blob.arrayBuffer();
    try {
      const res = await files.saveAs({ suggestedName: name, mimeType: blob.type || 'application/octet-stream', data });
      return res && res.status === 'cancelled' ? 'cancelled' : 'saved';
    } catch (err) {
      const msg = String((err && err.message) || err);
      if (/click or key press|gesture|user activation/i.test(msg)) throw Object.assign(new Error('需要再按一次才能開啟儲存對話框'), { needsGesture: true });
      const ext = /cannot save \.([\w-]+)/i.exec(msg);
      if (ext) throw new Error(`基於安全考量，Orca 不允許外掛儲存可執行的檔案類型（.${ext[1]}）；請在瀏覽器開啟原始工項下載。`);
      throw new Error(`無法儲存：${msg}`);
    }
  }

  // 文字附件預覽（以 textContent 顯示，不解析 HTML）
  let textOverlay = null;
  function showTextPreview(name, text, onSave) {
    if (!textOverlay) {
      textOverlay = el('div', 'tv hidden');
      textOverlay.setAttribute('role', 'dialog');
      textOverlay.setAttribute('aria-modal', 'true');
      const top = el('div', 'iv-top');
      const title = el('div', 'iv-name');
      const save = el('button', 'iv-btn');
      save.type = 'button';
      save.appendChild(icon('download'));
      save.title = '下載這個檔案';
      save.setAttribute('aria-label', save.title);
      const close = el('button', 'iv-btn');
      close.type = 'button';
      close.appendChild(icon('close'));
      close.title = '關閉預覽（Esc）';
      close.setAttribute('aria-label', close.title);
      top.append(title, save, close);
      const pre = el('pre', 'tv-pre');
      pre.tabIndex = 0;
      textOverlay.append(top, pre);
      document.body.appendChild(textOverlay);
      const hide = () => { textOverlay.classList.add('hidden'); pre.textContent = ''; if (textOverlay._back) textOverlay._back.focus(); };
      close.addEventListener('click', hide);
      save.addEventListener('click', () => textOverlay._save && textOverlay._save());
      textOverlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); hide(); } });
      textOverlay._parts = { title, pre, close, hide };
    }
    const p = textOverlay._parts;
    textOverlay._back = document.activeElement;
    textOverlay._save = onSave;
    p.title.textContent = name;
    p.title.title = name;
    p.pre.textContent = text;
    p.pre.scrollTop = 0;
    textOverlay.classList.remove('hidden');
    p.close.focus();
  }

  function closeDetailOverlays() {
    if (viewer) viewer.close();
    if (textOverlay && !textOverlay.classList.contains('hidden')) textOverlay._parts.hide();
  }

  // 標題區與基本資訊（資料存在才顯示）
  function renderDetailHeader(item) {
    const t = typeInfo(item.type);
    detailBadges.innerHTML = '';
    const typeBadge = el('span', `type-badge ${t.cls}`);
    applyTypeColor(typeBadge, t);
    typeBadge.appendChild(icon(t.icon));
    typeBadge.appendChild(document.createTextNode(item.type || '工項'));
    const idBtn = el('button', 'detail-id', `#${item.id}`);
    idBtn.id = 'detail-header-id';
    idBtn.type = 'button';
    idBtn.title = `複製工項編號 #${item.id}`;
    idBtn.addEventListener('click', () => copyWithFeedback(idBtn, `#${item.id}`, `已複製 #${item.id}`));
    detailBadges.append(typeBadge, idBtn);
    if (item.state) detailBadges.appendChild(makeStatePill(item.state));
    if (item.reason) {
      const r = el('span', 'detail-reason', item.reason);
      r.title = `原因：${item.reason}`;
      detailBadges.appendChild(r);
    }

    detailTitle.textContent = item.title || `#${item.id}`;

    detailProject.innerHTML = '';
    detailProject.className = `detail-project ${projectColorClass(item.projectName)}`;
    detailProject.removeAttribute('title');
    if (item.projectLabel || item.projectName) {
      // 顯示用別名；item.projectLabel／projectName 保持 TFS 原始資訊（Agent 派送也用原始資訊）
      const pInfo = findProjectByName(item.projectName);
      const label = pInfo ? projectDisplayText(pInfo) : (item.projectLabel || item.projectName);
      detailProject.appendChild(el('span', 'pdot'));
      detailProject.appendChild(el('span', 'plabel', label));
      if (item.projectName && item.projectName !== label) {
        detailProject.appendChild(el('span', 'pcode', item.projectName));
      }
      detailProject.title = pInfo ? projectTitle(pInfo) : `專案：${label}${item.projectName ? `（${item.projectName}）` : ''}`;
    }

    detailAssignee.textContent = '';
    if (item.type !== undefined || item.assignedTo) {
      detailAssignee.appendChild(icon('user'));
      const who = el('span', `detail-assignee-name${item.assignedTo ? '' : ' is-none'}`, item.assignedTo || '未指派');
      who.title = item.assignedTo ? `指派給 ${item.assignedTo}${item.assignedToId ? `（${item.assignedToId}）` : ''}` : '尚未指派';
      detailAssignee.appendChild(who);
    }

    // 「其他」頁籤的基本資訊
    detailInfo.innerHTML = '';
    addInfoItem('優先權', 'alert', item.priority ? `P${item.priority}` : '');
    if (item.changedDate) {
      addInfoItem('最後更新', 'clock', UI.relativeTime(item.changedDate), { tip: `${UI.formatDateTime(item.changedDate)}${item.changedBy ? `（${item.changedBy}）` : ''}` });
    }
    if (item.createdDate) addInfoItem('建立時間', 'clock', UI.formatDateTime(item.createdDate));
    addInfoItem('建立者', 'user', item.createdBy, { tip: item.createdById || '' });
    if (item.reason) addInfoItem('原因', 'info', item.reason);
    addInfoItem('Area', 'area', item.areaPath, { wide: true });
    addInfoItem('Iteration', 'iteration', item.iterationPath, { wide: true });
    if (item.tags && item.tags.length) {
      const wrap = el('div', 'info-item is-wide');
      const dt = el('dt');
      dt.appendChild(icon('tag'));
      dt.appendChild(document.createTextNode('標籤'));
      const dd = el('dd', 'tag-list');
      for (const tag of item.tags) {
        const chip = el('span', 'tag-chip', tag);
        chip.title = tag;
        dd.appendChild(chip);
      }
      wrap.append(dt, dd);
      detailInfo.appendChild(wrap);
    }
    btnDetailOpen.disabled = !(item.webUrl && /^https?:\/\//i.test(item.webUrl));
  }

  const HEADER_KEYS = ['id', 'type', 'title', 'state', 'reason', 'projectName', 'projectLabel', 'assignedTo', 'priority', 'changedDate', 'changedBy', 'createdDate', 'createdBy', 'iterationPath', 'areaPath', 'tags', 'webUrl'];
  const headerSig = (it) => JSON.stringify(HEADER_KEYS.map((k) => it[k]));

  // 瀏覽路徑（麵包屑）：只有一層時不顯示
  function renderTrail() {
    const top = detailNav[detailNav.length - 1];
    const prev = detailNav[detailNav.length - 2];
    btnDetailUp.classList.toggle('hidden', !prev);
    if (prev) {
      detailUpLabel.textContent = `#${prev.id}`;
      btnDetailUp.title = `回到上一筆：#${prev.id} ${prev.item.title || ''}`;
    }
    detailTrail.textContent = '';
    detailTrail.classList.toggle('hidden', detailNav.length < 2);
    if (detailNav.length < 2) return;
    detailNav.forEach((e, i) => {
      if (i > 0) detailTrail.appendChild(icon('chevron-right', 'trail-sep'));
      if (e === top) {
        const cur = el('span', 'trail-item is-current', `#${e.id}`);
        cur.setAttribute('aria-current', 'page');
        cur.title = e.item.title || '';
        detailTrail.appendChild(cur);
      } else {
        const b = el('button', 'trail-item', `#${e.id}`);
        b.type = 'button';
        b.title = `回到 #${e.id} ${e.item.title || ''}`;
        b.addEventListener('click', () => goToNavIndex(i));
        detailTrail.appendChild(b);
      }
    });
  }

  function setDetailSync(kind, text, retry) {
    detailSync.textContent = '';
    detailSync.className = `detail-sync${kind ? ` is-${kind}` : ''}`;
    if (!text) { detailSync.classList.add('hidden'); return; }
    if (kind === 'loading') detailSync.appendChild(el('span', 'spin'));
    else if (kind === 'error') detailSync.appendChild(icon('alert'));
    detailSync.appendChild(el('span', '', text));
    if (retry) {
      const b = el('button', 'btn btn-ghost btn-xs', '重試');
      b.type = 'button';
      b.addEventListener('click', retry);
      detailSync.appendChild(b);
    }
  }

  // 只保留清單／標題需要的欄位（傳給 Agent 時也用這些）
  function summaryOf(d) {
    const out = {};
    for (const k of [...HEADER_KEYS, 'assignedToId', 'createdById', 'rev', 'description', 'reproSteps', 'descriptionLoaded']) if (d[k] !== undefined) out[k] = d[k];
    return out;
  }

  function applyDetail(entry, d, { cachedAt = 0, fresh = false } = {}) {
    entry.detail = d;
    entry.cachedAt = cachedAt;
    entry.fresh = fresh;
    entry.item = { ...entry.item, ...summaryOf(d) };
    if (detailNav[detailNav.length - 1] !== entry || currentView !== 'detail') return;
    const before = selectedItem ? headerSig(selectedItem) : '';
    selectedItem = entry.item;
    if (headerSig(selectedItem) !== before) renderDetailHeader(selectedItem);
    renderTrail();
    // 背景更新：只重建內容有變的頁籤，保留目前頁籤、捲動位置與已載入的討論
    if (detailView) detailView.render(detailBody, d);
    // 清單上的同一筆工項一併更新標題與狀態
    const inList = allItems.find((i) => i.id === d.id);
    if (fresh && inList && (inList.title !== d.title || inList.state !== d.state)) {
      Object.assign(inList, { title: d.title, state: d.state, assignedTo: d.assignedTo, changedDate: d.changedDate });
      cardCache.delete(d.id);
    }
  }

  const isForbiddenMsg = (msg) => /HTTP 403|沒有權限讀取工項/.test(String(msg || ''));
  const isNotFoundMsg = (msg) => /HTTP 404|找不到工項/.test(String(msg || ''));

  // 先顯示目前身分可用的快取，再向 TFS 取得最新內容（失敗時保留快取並標示）
  async function loadDetail(entry, { userRefresh = false } = {}) {
    const seq = ++detailSeq;
    const id = entry.id;
    const alive = () => seq === detailSeq && currentView === 'detail' && detailNav[detailNav.length - 1] === entry;
    if (!detailView) {
      const p = $('dpanel-desc').querySelector('.dpanel-body');
      p.textContent = '';
      p.appendChild(el('div', 'dnote is-error', '詳情元件載入失敗，請重新開啟外掛面板。'));
      return;
    }
    if (!entry.detail) {
      detailView.renderMessage(detailBody, '載入工項內容中…', { kind: 'loading', id });
      setDetailSync('loading', '讀取中…');
      try {
        const c = await callWorker('tfs.getWorkItemDetail', { id, cacheOnly: true });
        if (!alive()) return;
        if (c && c.item) applyDetail(entry, c.item, { cachedAt: c.cachedAt || 0 });
      } catch { /* 沒有可用的快取 */ }
    }
    if (!alive()) return;
    setDetailSync('loading', entry.detail ? `顯示${entry.cachedAt ? ` ${UI.relativeTime(entry.cachedAt)}的` : '先前的'}資料，正在更新…` : '正在向 TFS 取得內容…');
    btnDetailRefresh.classList.add('is-loading');
    btnDetailRefresh.disabled = true;
    try {
      const res = await callWorker('tfs.getWorkItemDetail', { id });
      if (!alive()) return;
      applyDetail(entry, res.item, { fresh: true });
      setDetailSync('ok', `已更新 ${UI.formatDateTime(new Date().toISOString())}`);
      if (userRefresh) announce(`#${id} 已更新`);
    } catch (err) {
      if (!alive()) return;
      const msg = err.message || String(err);
      if (isForbiddenMsg(msg) || isNotFoundMsg(msg) || isAuthError(msg)) {
        // 權限或驗證問題：不再顯示這筆工項的快取內容
        entry.detail = null;
        detailView.renderMessage(detailBody, isAuthError(msg) ? `驗證失敗，無法讀取工項內容。請到設定頁確認連線後再試。（${msg}）` : msg, { id });
        setDetailSync('', '');
      } else if (entry.detail) {
        setDetailSync('error', `無法更新：${msg}（目前顯示${entry.cachedAt ? ` ${UI.relativeTime(entry.cachedAt)}的快取` : '先前取得的資料'}）`, () => loadDetail(entry, { userRefresh: true }));
      } else {
        setDetailSync('', '');
        detailView.renderMessage(detailBody, `無法載入工項內容：${msg}`, { id, retry: () => loadDetail(entry, { userRefresh: true }) });
      }
    } finally {
      if (seq === detailSeq) {
        btnDetailRefresh.classList.remove('is-loading');
        btnDetailRefresh.disabled = false;
      }
    }
  }

  function announce(text) {
    const live = $('live-region');
    if (live) live.textContent = text;
  }

  function showDetailEntry(entry, { restoreScroll = false } = {}) {
    closeDetailOverlays();
    selectedItem = entry.item;
    hideBanner();
    renderDetailHeader(entry.item);
    renderTrail();
    showView('detail');
    if (detailView) {
      // 不同工項：回到「描述」頁籤；同一工項的頁籤資料（討論、關聯）沿用記憶體中的結果
      if (entry.detail) detailView.render(detailBody, entry.detail, { force: true });
      else detailView.renderMessage(detailBody, '載入工項內容中…', { kind: 'loading', id: entry.id });
    }
    if (restoreScroll) {
      const top = entry.scrollTop || 0;
      detailBody.scrollTop = top;
      requestAnimationFrame(() => { detailBody.scrollTop = top; });
    }
    chatDispatch?.setItem(entry.item); // 切換工項：重新解析專案對應並清除上一筆的傳送對象
    loadAncestorsForItem(entry.item);
    loadDetail(entry);
  }

  // 從清單開啟：重新開始一條瀏覽路徑
  function openDetail(item) {
    detailNav = [{ id: item.id, item: { ...item }, detail: null, scrollTop: 0 }];
    showDetailEntry(detailNav[0]);
  }

  // 在詳情內開啟另一筆工項（關聯、上層、內文中的工項連結）
  function navigateToItem(id, summary) {
    id = Number(id);
    if (!Number.isInteger(id) || id <= 0) return;
    const cur = detailNav[detailNav.length - 1];
    if (cur && cur.id === id) return;
    if (cur) cur.scrollTop = detailScrollForNav();
    const at = detailNav.findIndex((e) => e.id === id);
    if (at >= 0) { goToNavIndex(at); return; }
    const known = allItems.find((i) => i.id === id);
    const item = { id, title: '', ...(known || {}), ...(summary || {}) };
    detailNav.push({ id, item, detail: null, scrollTop: 0 });
    if (detailNav.length > DETAIL_NAV_MAX) detailNav.splice(1, detailNav.length - DETAIL_NAV_MAX);
    showDetailEntry(detailNav[detailNav.length - 1]);
  }

  function goToNavIndex(i) {
    if (i < 0 || i >= detailNav.length) return;
    const cur = detailNav[detailNav.length - 1];
    if (cur) cur.scrollTop = detailScrollForNav();
    detailNav = detailNav.slice(0, i + 1);
    showDetailEntry(detailNav[i], { restoreScroll: true });
  }

  // 返回上一筆時回到「描述」頁籤，只保留描述頁籤的捲動位置
  function detailScrollForNav() {
    return detailView && detailView.activeTab() === 'desc' ? detailBody.scrollTop : 0;
  }

  function detailBack() {
    if (detailNav.length > 1) goToNavIndex(detailNav.length - 2);
  }

  // 離開詳情：釋放圖片、預覽與暫存
  function leaveDetail() {
    detailSeq++;
    detailNav = [];
    closeDetailOverlays();
    if (detailView) detailView.clear(); // 清空各頁籤內容（頁籤容器本身保留在 #detail-body 內）
    if (media) callWorker('tfs.blobRelease', { all: true }).catch(() => {});
    setDetailSync('', '');
  }

  // 工項被刪除或失去權限（Worker 通知）：從清單移除，正在檢視的話顯示訊息
  function onItemRevoked(payload) {
    const id = Number(payload && payload.id);
    if (!id) return;
    const before = allItems.length;
    allItems = allItems.filter((i) => i.id !== id);
    cardCache.delete(id);
    if (allItems.length !== before && currentView === 'list') applyStateFilter();
    for (const e of detailNav) if (e.id === id) e.detail = null;
  }

  // 認證失敗或身分改變：清除詳情中的所有內容與圖片（不顯示其他身分的資料）
  function resetDetailForIdentity(reason) {
    for (const e of detailNav) e.detail = null;
    if (detailView) detailView.forget(); // 不保留前一個身分的討論與關聯工項
    if (media) media.clear();
    closeDetailOverlays();
    if (currentView === 'detail' && detailView) {
      const msg = reason === 'auth-failed' ? '驗證失敗，已停止顯示這筆工項的快取內容。請到設定頁確認連線後重新整理。'
        : reason === 'logout' ? '已登出，已清除這筆工項的內容。' : '登入身分已變更，正在以新的身分重新讀取…';
      detailView.renderMessage(detailBody, msg, { kind: reason === 'identity-changed' ? 'loading' : 'error', id: detailNav.length ? detailNav[detailNav.length - 1].id : 0 });
      setDetailSync('', '');
      if (reason === 'identity-changed' && detailNav.length) loadDetail(detailNav[detailNav.length - 1]);
    }
  }

  // 主題切換：重新繪製內容（文字顏色依主題調整對比）
  function onDetailThemeChanged() {
    const entry = detailNav[detailNav.length - 1];
    if (currentView === 'detail' && entry && entry.detail && detailView) {
      detailView.render(detailBody, entry.detail, { force: true }); // 同一工項：保留頁籤與捲動位置
    }
  }

  // 傳給 Agent 的內容：只帶 Worker 需要的欄位，避免超過面板訊息大小上限
  function agentPayloadOf(item) {
    const keys = ['id', 'type', 'title', 'state', 'projectName', 'projectLabel', 'assignedTo', 'priority', 'iterationPath', 'areaPath', 'tags', 'webUrl'];
    const out = {};
    for (const k of keys) if (item[k] !== undefined) out[k] = item[k];
    // v1.8.0：本外掛的專案自訂名稱（Prompt 變數 {projectAlias}）；projectLabel 仍是 TFS 的顯示資訊
    const alias = findProjectByName(item.projectName)?.alias;
    if (alias) out.projectAlias = alias;
    const desc = String(item.description || '');
    const repro = String(item.reproSteps || '');
    if (item.descriptionLoaded && desc.length + repro.length <= 40000) {
      out.description = desc;
      out.reproSteps = repro;
      out.descriptionLoaded = true;
    } else if (item.descriptionLoaded && repro.length <= 40000 && repro) {
      out.reproSteps = repro; // 重現步驟優先；說明太長時由 Worker 讀取
    }
    return out;
  }

  // ---- 設定頁：Orca 專案關聯 ----
  let linksData = null;
  let linksSeq = 0;

  async function loadLinks(force = false) {
    renderLinksCurrent();
    if (!orcaSupported) {
      linksList.textContent = '';
      linksList.appendChild(el('div', 'lr-empty', '此 Orca 版本不支援讀取專案清單（需要 host API 1.7 以上），無法使用 Orca 專案關聯；其他功能不受影響。'));
      return;
    }
    const seq = ++linksSeq;
    btnLinksRefresh.classList.add('is-loading');
    if (!linksData) {
      linksList.textContent = '';
      linksList.appendChild(el('div', 'lr-empty', '讀取 Orca 專案中…'));
    }
    try {
      const [inv] = await Promise.all([callWorker('orca.links.list', { force }), refreshOrcaContext(force)]);
      if (seq !== linksSeq) return;
      linksData = inv;
      renderLinks();
    } catch (err) {
      if (seq !== linksSeq) return;
      linksList.textContent = '';
      linksList.appendChild(el('div', 'lr-empty', `無法讀取 Orca 專案：${err.message || err}`));
    } finally {
      if (seq === linksSeq) btnLinksRefresh.classList.remove('is-loading');
    }
  }

  function renderLinksCurrent() {
    linksCurrent.textContent = '';
    if (!orcaSupported) return;
    const name = orcaProjectName();
    if (!name) {
      linksCurrent.textContent = '目前沒有開啟的 Orca 專案。';
      return;
    }
    const list = orcaCtx?.tfsProjects || [];
    linksCurrent.append('目前 Orca 專案：', el('strong', '', name), list.length ? ` → ${list.map(projectLabelOf).join('、')}` : '（尚未關聯）');
  }

  function renderLinks() {
    renderLinksCurrent();
    if (!linksData) return;
    linksList.textContent = '';
    if (!linksData.supported) {
      linksList.appendChild(el('div', 'lr-empty', linksData.warning || '此 Orca 版本不支援專案關聯。'));
      return;
    }
    const q = linksSearch.value.trim().toLowerCase();
    const curKey = orcaCtx?.orcaProject?.key;
    const linked = (r) => Boolean(r.link && r.link.tfsProjects && r.link.tfsProjects.length);
    const rows = linksData.rows
      .filter((r) => !q || r.name.toLowerCase().includes(q) || (r.link?.tfsProjects || []).some((n) => {
        const p = findProjectByName(n);
        return p ? projectHaystack(p).some((t) => t.includes(q)) : n.toLowerCase().includes(q);
      }))
      .sort((a, b) => ((b.key === curKey) - (a.key === curKey)) || (linked(b) - linked(a)) || a.name.localeCompare(b.name, 'zh-Hant'));
    if (!rows.length) {
      linksList.appendChild(el('div', 'lr-empty', q ? '找不到符合的 Orca 專案' : 'Orca 裡還沒有專案。'));
      return;
    }
    const frag = document.createDocumentFragment();
    for (const r of rows) frag.appendChild(linkRow(r, r.key === curKey));
    linksList.appendChild(frag);
  }

  function linkRow(r, isCurrent) {
    const box = el('div', `link-row${isCurrent ? ' is-current' : ''}`);
    const head = el('div', 'lr-head');
    const name = el('span', 'lr-name', r.name);
    name.title = r.name;
    head.appendChild(name);
    if (isCurrent) head.appendChild(el('span', 'lr-badge is-current', '目前'));
    const src = r.link?.source || '';
    const [cls, label, tip] = src === 'auto'
      ? ['is-auto', '自動偵測', 'Git remote 與設定的 Collection 完全相符']
      : src === 'manual' ? ['is-manual', '手動', '你手動指定的關聯，不會被自動偵測覆蓋']
        : src === 'none' ? ['is-none', '已取消關聯', '你取消了關聯，自動偵測也不會再套用']
          : ['is-none', '未關聯', '沒有可確認的關聯；不會自動猜測'];
    const badge = el('span', `lr-badge ${cls}`, label);
    badge.title = tip;
    head.appendChild(badge);
    if (!r.local) head.appendChild(el('span', 'lr-badge', '遠端'));
    box.appendChild(head);

    const pj = el('div', 'lr-projects');
    const list = r.link?.tfsProjects || [];
    for (const n of list) {
      const p = findProjectByName(n);
      const chip = el('span', `lr-chip ${projectColorClass(n)}`, p ? projectDisplayText(p) : n);
      chip.title = p ? projectTitle(p) : n;
      pj.appendChild(chip);
    }
    for (const n of r.link?.missing || []) {
      const chip = el('span', 'lr-chip is-missing', n);
      chip.title = `${n}：TFS 專案已不存在或沒有權限，查詢時會略過`;
      pj.appendChild(chip);
    }
    if (!pj.childElementCount) pj.appendChild(el('span', 'lr-empty', src === 'none' ? '不會自動帶入任何 TFS 專案' : '尚未關聯 TFS 專案'));
    box.appendChild(pj);
    if (r.note) box.appendChild(el('div', 'lr-note', r.note));

    const acts = el('div', 'lr-actions');
    const edit = makeButton(list.length ? '編輯關聯' : '指定 TFS 專案', 'btn-sm', 'link');
    edit.setAttribute('aria-haspopup', 'listbox');
    edit.setAttribute('aria-expanded', 'false');
    edit.title = '選擇一個或多個 TFS 專案（關閉選單後儲存）';
    edit.addEventListener('click', () => openLinkEditor(r, edit));
    acts.appendChild(edit);
    for (const sug of r.suggested || []) {
      if (list.includes(sug)) continue;
      const b = makeButton(`套用建議：${projectLabelOf(sug)}`, 'btn-sm btn-ghost', 'plus', () => saveLink(r, 'manual', [...list, sug]));
      b.title = `Orca 專案名稱與 TFS 專案「${sug}」相同；確認後才會建立關聯`;
      acts.appendChild(b);
    }
    if (src === 'manual' || src === 'auto') acts.appendChild(makeButton('取消關聯', 'btn-sm btn-ghost', 'close', () => saveLink(r, 'none', [])));
    if (src === 'manual' || src === 'none') acts.appendChild(makeButton('恢復自動偵測', 'btn-sm btn-ghost', 'refresh', () => saveLink(r, 'auto', [])));
    box.appendChild(acts);
    return box;
  }

  function openLinkEditor(r, anchor) {
    let draft = (r.link && r.link.source !== 'none' ? r.link.tfsProjects : []).slice();
    const initial = JSON.stringify(draft.slice().sort());
    Picker.open({
      anchor,
      title: `${r.name} 的 TFS 專案`,
      multi: true,
      searchable: true,
      minWidth: 270,
      placeholder: '搜尋 TFS 專案',
      footer: '可複選；關閉選單後儲存',
      sections: (q) => projectSections(q, (n) => draft.includes(n)),
      onPick: (it) => {
        draft = draft.includes(it.name) ? draft.filter((n) => n !== it.name) : [...draft, it.name];
      },
      count: () => ({ text: draft.length ? `已選 ${draft.length} 個 TFS 專案` : '未選擇（關閉後不變更）', set: draft.length > 0 }),
      actions: [{ label: '清除', title: '取消所有勾選（要取消關聯請用「取消關聯」）', run: () => { draft = []; } }],
      onClose: () => {
        if (draft.length && JSON.stringify(draft.slice().sort()) !== initial) saveLink(r, 'manual', draft);
      }
    });
  }

  async function saveLink(r, mode, list) {
    hideBanner();
    try {
      linksData = await callWorker('orca.links.set', { projectId: r.id, hostId: r.hostId, mode, tfsProjects: list });
      await refreshOrcaContext(true);
      renderLinks();
      const msg = mode === 'manual'
        ? `已將 Orca 專案「${r.name}」關聯到 ${list.map(projectLabelOf).join('、')}`
        : mode === 'none' ? `已取消「${r.name}」的關聯，之後不會自動帶入` : `「${r.name}」已恢復自動偵測`;
      showBanner(msg, 'success');
      updateFilterButtons();
      if (query.range === 'orca') refreshWorkItems(); // 條件沒變時不會重複查詢
    } catch (err) {
      showBanner(err.message || String(err), 'error');
    }
  }

  async function openSettings() {
    hideBanner();
    Picker.close();
    closeAliasIo();
    try {
      await loadConfigIntoForm();
    } catch (err) {
      showBanner(err.message || String(err), 'error');
    }
    showView('settings');
    renderAliases();
    renderColorSettings();
    loadLinks();
    dispatchMap?.load();
    promptSettings?.load();
    loadCacheStats();
  }

  // ---- 設定頁：快取用量與清除 ----
  function fmtBytes(n) {
    if (!Number.isFinite(n)) return '—';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }

  async function loadCacheStats() {
    cacheUsage.textContent = '讀取快取用量…';
    try {
      const st = await callWorker('cache.stats', { checkAcl: true });
      let line;
      if (!st.enabled) line = '快取已停用（只在記憶體中暫存，不寫入磁碟）。';
      else if (st.broken) line = '快取資料夾無法使用，暫時只在記憶體中暫存。';
      else line = `目前使用 ${fmtBytes(st.bytes)}／上限 ${fmtBytes(st.maxBytes)}，共 ${st.entries} 筆快取。`;
      // 第四階段：加密方式、資料夾存取權限、圖片與附件暫存（只在記憶體）
      const enc = { dpapi: '已加密（AES-256-GCM，金鑰以 Windows DPAPI 保護，只有目前的 Windows 使用者能解開）', file: '已加密（AES-256-GCM，金鑰檔只允許目前使用者讀取）', none: '未加密' }[st.encryption] || '';
      const acl = st.acl && st.acl.checked ? (st.acl.restricted ? '資料夾只允許目前使用者與 SYSTEM 存取' : `資料夾權限過寬，請檢查（${(st.acl.others || []).join('、')}）`) : '';
      const temp = st.temp ? `圖片與附件暫存 ${fmtBytes(st.temp.bytes)}（只在記憶體，關閉詳情或外掛時釋放，不寫入磁碟）` : '';
      cacheUsage.textContent = [line, st.enabled && !st.broken ? enc : '', st.enabled && !st.broken ? acl : '', temp].filter(Boolean).join('\n');
      cacheUsage.style.whiteSpace = 'pre-line';
      cacheUsage.title = st.dir ? `快取位置：${st.dir}` : '';
    } catch (err) {
      cacheUsage.textContent = `無法讀取快取用量：${err.message || err}`;
    }
  }

  // 依設定定時在背景重新整理目前清單（只在清單頁且面板可見時）
  function scheduleAutoRefresh() {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
    const min = perf.autoRefreshMinutes;
    if (!min) return;
    autoRefreshTimer = setInterval(() => {
      if (document.hidden || currentView !== 'list' || listState !== 'ready' || inflightKey) return;
      refreshWorkItems({ force: true, background: true, preserveBanner: true });
    }, min * 60000);
  }

  async function openLinksSettings() {
    await openSettings();
    expandSection('links-section');
    linksSection.scrollIntoView({ block: 'start' });
  }

  // ---- 專案名稱管理（自訂別名）----
  // 別名存在 Worker（以 Collection ID＋Project ID 對應），面板只拿來顯示與搜尋；
  // 查詢、收藏、配色、Orca 關聯與 Agent 派送一律使用原始專案名稱 p.name
  const aliasDrafts = new Map(); // projectId -> 尚未儲存的別名（'' = 還原原始名稱）
  let aliasDraftsUrl = null;     // 名稱編輯所屬的 Collection 網址（正規化；沒有編輯時為 null）
  let projectsUrl = '';          // 目前專案清單所屬的 Collection 網址（正規化）
  let aliasFilterMode = 'all';
  let aliasImport = null;        // { data, preview, checked:Set }

  const pid = (p) => String(p.id || '').toLowerCase();
  const savedAlias = (p) => p.alias || '';
  const draftAlias = (p) => (aliasDrafts.has(pid(p)) ? aliasDrafts.get(pid(p)) : savedAlias(p));

  function updateAliasActions() {
    const n = aliasDrafts.size;
    aliasActions.classList.toggle('hidden', !n);
    aliasDirty.textContent = n ? `${n} 個專案的名稱尚未儲存` : '';
    const named = projects.filter((p) => savedAlias(p)).length;
    const custom = prefs.projectOrder.length > 0;
    aliasSummary.textContent = projects.length
      ? `${named}／${projects.length} 個專案已自訂名稱 · ${custom ? '自訂順序' : '預設順序（依名稱）'}`
      : '';
    btnOrderReset.disabled = !custom;
  }

  // 一列＝一個專案：拖曳把手（順序）、色點、原始名稱、自訂名稱。r = { name, p, present, pos }
  function projectRow(r, i, ctx) {
    const { p } = r;
    const row = el('div', `alias-row ${projectColorClass(r.name)}${r.present ? '' : ' is-absent'}`);
    row.setAttribute('role', 'listitem');
    row.dataset.name = r.name;
    if (p) row.dataset.id = pid(p);
    const label = p ? projectDisplayText(p) : r.name;
    const move = (delta, refocus) => {
      const j = i + delta;
      if (j < 0 || j >= ctx.keys.length) return;
      applyProjectOrder(UI.moveInOrder(ctx.keys, r.name, j));
      liveRegion.textContent = `${label} 移到第 ${j + 1} 位`;
      const again = aliasList.querySelector(`.alias-row[data-name="${CSS.escape(r.name)}"] ${refocus}`);
      if (again) again.focus();
    };
    const handle = el('button', 'g-handle ar-handle');
    handle.type = 'button';
    handle.title = '拖曳調整顯示順序（選取後可按 ↑／↓）';
    handle.setAttribute('aria-label', `${label}：第 ${r.pos} 位，按 ↑／↓ 調整順序`);
    handle.appendChild(icon('grip'));
    handle.addEventListener('pointerdown', (e) => beginDrag(e, {
      key: r.name,
      keys: ctx.keys,
      elOf: (k) => ctx.rowEls.get(k),
      container: aliasList,
      scroller: content,
      onDrop: (keys) => applyProjectOrder(keys)
    }));
    handle.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); move(e.key === 'ArrowUp' ? -1 : 1, '.ar-handle'); }
    });
    row.append(handle, el('span', 'ar-idx', String(r.pos)), el('span', 'pk-dot'));
    const orig = el('div', 'ar-orig');
    if (!p) {
      orig.appendChild(el('span', 'ar-desc', r.name));
      orig.appendChild(el('span', 'ar-code', '目前不在專案清單（保留位置）'));
      orig.title = r.name;
      row.appendChild(orig);
      return row;
    }
    orig.appendChild(el('span', 'ar-desc', p.description ? truncateChars(p.description, 40) : p.name));
    orig.appendChild(el('span', 'ar-code', p.name));
    orig.title = `TFS 專案：${p.name}${p.description ? `\n描述：${p.description}` : ''}`;
    row.appendChild(orig);
    const input = el('input', 'control ar-input');
    input.type = 'text';
    input.maxLength = 60;
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.placeholder = '自訂名稱';
    input.title = '未設定時顯示原始名稱；Enter 儲存；Alt+↑／↓ 調整順序';
    input.setAttribute('aria-label', `${p.name} 的自訂名稱`);
    input.value = draftAlias(p);
    const reset = el('button', 'btn btn-ghost btn-sm ar-reset');
    reset.type = 'button';
    reset.title = '還原原始名稱（儲存後生效）';
    reset.setAttribute('aria-label', `還原 ${p.name} 的原始名稱`);
    reset.appendChild(icon('undo'));
    const sync = () => {
      const v = input.value.replace(/\s+/g, ' ').trim();
      if (v === savedAlias(p)) aliasDrafts.delete(pid(p));
      else {
        if (!aliasDrafts.size) aliasDraftsUrl = projectsUrl;
        aliasDrafts.set(pid(p), v);
      }
      if (!aliasDrafts.size) aliasDraftsUrl = null;
      row.classList.toggle('is-dirty', aliasDrafts.has(pid(p)));
      reset.disabled = !input.value.trim();
      updateAliasActions();
    };
    input.addEventListener('input', sync);
    input.addEventListener('keydown', (e) => {
      if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) { e.preventDefault(); move(e.key === 'ArrowUp' ? -1 : 1, '.ar-input'); return; }
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); saveAliasDrafts(); }
      if (e.key === 'Escape' && aliasDrafts.has(pid(p))) { e.stopPropagation(); input.value = savedAlias(p); sync(); }
    });
    reset.addEventListener('click', () => { input.value = ''; sync(); input.focus(); });
    reset.disabled = !input.value.trim();
    row.classList.toggle('is-dirty', aliasDrafts.has(pid(p)));
    row.append(input, reset);
    return row;
  }

  // 專案清單依「顯示順序」排列（含暫時不在專案清單、保留位置的專案），全部列出、不另外捲動
  function renderAliases() {
    aliasList.textContent = '';
    updateAliasActions();
    if (!projects.length) {
      aliasList.appendChild(el('div', 'alias-empty', '尚未載入專案清單，請先完成連線設定並按「測試連線並載入專案」。'));
      return;
    }
    const k = aliasSearch.value.trim().toLowerCase();
    const known = new Set(projects.map((p) => p.name));
    const rows = fullProjectOrder()
      .map((name, n) => ({ name, p: findProjectByName(name), present: known.has(name), pos: n + 1 }))
      .filter((r) => {
        if (!r.p) return aliasFilterMode === 'all' && (!k || r.name.toLowerCase().includes(k));
        const a = draftAlias(r.p);
        if (aliasFilterMode === 'set' && !a) return false;
        if (aliasFilterMode === 'unset' && a) return false;
        return !k || [r.p.name, r.p.description || '', a, savedAlias(r.p)].some((t) => t.toLowerCase().includes(k));
      });
    if (!rows.length) {
      aliasList.appendChild(el('div', 'alias-empty', k ? '找不到符合的專案（可搜尋案號、專案名稱、描述或自訂名稱）' : '沒有符合的專案'));
      return;
    }
    const ctx = { keys: rows.map((r) => r.name), rowEls: new Map() };
    const frag = document.createDocumentFragment();
    rows.forEach((r, i) => {
      const row = projectRow(r, i, ctx);
      ctx.rowEls.set(r.name, row);
      frag.appendChild(row);
    });
    aliasList.appendChild(frag);
  }

  // 別名變更後：更新專案目錄並重繪用到專案名稱的地方（查詢條件不變，不需重新查詢）
  function applyAliasProjects(list) {
    if (Array.isArray(list) && list.length) populateProjectsUI(list);
    renderList();
    renderLinks();
  }

  // 名稱編輯綁定編輯當時的 Collection：Worker 會比對已儲存的連線設定，不同就拒絕（不會寫到其他 Collection）
  async function saveAliasDrafts({ quiet = false } = {}) {
    if (!aliasDrafts.size) return;
    const changes = [...aliasDrafts].map(([projectId, alias]) => ({ projectId, alias }));
    btnAliasSave.disabled = true;
    try {
      const res = await callWorker('aliases.set', { changes, expectedTfsUrl: aliasDraftsUrl ?? projectsUrl });
      aliasDrafts.clear();
      aliasDraftsUrl = null;
      applyAliasProjects(res.projects);
      renderAliases();
      const missed = Array.isArray(res.unknown) ? res.unknown.length : 0;
      if (missed) showBanner(`${missed} 個專案已不在目前的 Collection，名稱未儲存。`, 'warning');
      else if (!quiet) showBanner(res.changed ? `已更新 ${res.changed} 個專案的名稱` : '名稱沒有變更', 'success');
    } catch (err) {
      if (!quiet) showBanner(err.message || String(err), 'error');
      throw err;
    } finally {
      btnAliasSave.disabled = false;
    }
  }

  function closeAliasIo() {
    aliasImport = null;
    aliasIoPanel.textContent = '';
    aliasIoPanel.classList.add('hidden');
  }

  function aliasIoHead(title) {
    const head = el('div', 'aio-head', title);
    const x = makeButton('', 'btn-ghost btn-sm', 'close', closeAliasIo);
    x.title = '關閉';
    x.setAttribute('aria-label', '關閉');
    head.appendChild(x);
    return head;
  }

  async function openAliasExport() {
    hideBanner();
    try {
      const data = await callWorker('aliases.export', {});
      if (!data.aliases || !data.aliases.length) {
        showBanner('目前沒有自訂名稱可以匯出。', 'info');
        return;
      }
      const text = JSON.stringify(data, null, 2);
      aliasImport = null;
      aliasIoPanel.textContent = '';
      aliasIoPanel.appendChild(aliasIoHead(`匯出名稱對照（${data.aliases.length} 筆）`));
      aliasIoPanel.appendChild(el('div', 'hint', '內容包含 Collection 與專案 ID，同事匯入時只會套用到同一個 Collection 的專案。'));
      const ta = el('textarea', 'control');
      ta.readOnly = true;
      ta.value = text;
      ta.setAttribute('aria-label', '匯出的 JSON');
      const acts = el('div', 'aio-row');
      const copy = makeButton('複製', 'btn-sm', 'copy');
      copy.addEventListener('click', () => copyWithFeedback(copy, text, '已複製 JSON'));
      const dl = makeButton('下載 JSON 檔', 'btn-sm', 'export', () => {
        try {
          const a = document.createElement('a');
          a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
          a.download = `tfs-project-names-${new Date().toISOString().slice(0, 10)}.json`;
          document.body.appendChild(a);
          a.click();
          setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
        } catch {
          showBanner('無法下載檔案，請改用「複製」。', 'error');
        }
      });
      acts.append(copy, dl);
      aliasIoPanel.append(ta, acts);
      aliasIoPanel.classList.remove('hidden');
    } catch (err) {
      showBanner(err.message || String(err), 'error');
    }
  }

  function openAliasImport() {
    hideBanner();
    aliasImport = null;
    aliasIoPanel.textContent = '';
    aliasIoPanel.appendChild(aliasIoHead('匯入名稱對照'));
    aliasIoPanel.appendChild(el('div', 'hint', '選擇同事匯出的 JSON 檔，或直接貼上內容；也可貼上 {"案號": "名稱"} 的簡易對照。匯入前會先預覽，已有名稱的專案預設保留不覆蓋。'));
    const file = el('input');
    file.type = 'file';
    file.accept = '.json,application/json';
    file.className = 'hidden';
    const ta = el('textarea', 'control');
    ta.placeholder = '貼上 JSON 內容';
    ta.spellcheck = false;
    ta.setAttribute('aria-label', '要匯入的 JSON');
    file.addEventListener('change', async () => {
      const f = file.files && file.files[0];
      if (!f) return;
      if (f.size > 2 * 1024 * 1024) { showBanner('檔案太大（上限 2 MB）。', 'error'); return; }
      ta.value = await f.text();
      runAliasPreview(ta.value);
    });
    const acts = el('div', 'aio-row');
    const pick = makeButton('選擇 JSON 檔案', 'btn-sm', 'import', () => file.click());
    const pv = makeButton('預覽', 'btn-sm btn-primary', '', () => runAliasPreview(ta.value));
    acts.append(pick, pv, file);
    aliasIoPanel.append(acts, ta);
    aliasIoPanel.classList.remove('hidden');
    ta.focus();
  }

  const IMPORT_STATUS = {
    new: ['新增', 'is-new'],
    conflict: ['已有名稱', 'is-conflict'],
    same: ['相同，略過', 'is-same'],
    missing: ['找不到專案', 'is-missing'],
    duplicate: ['重複，略過', 'is-duplicate'],
    invalid: ['資料不完整', 'is-invalid']
  };

  async function runAliasPreview(text) {
    hideBanner();
    if (!String(text || '').trim()) { showBanner('請先選擇檔案或貼上 JSON 內容。', 'error'); return; }
    try {
      const preview = await callWorker('aliases.previewImport', { data: String(text), expectedTfsUrl: projectsUrl });
      // 預設勾選新增的項目；已有不同名稱的項目預設不勾（保留現有），不會直接覆蓋
      const checked = new Set(preview.rows.filter((r) => r.status === 'new').map((r) => r.projectId));
      aliasImport = { data: String(text), preview, checked };
      renderAliasPreview();
    } catch (err) {
      showBanner(err.message || String(err), 'error');
    }
  }

  function renderAliasPreview() {
    const { preview, checked } = aliasImport;
    const c = preview.counts || {};
    aliasIoPanel.textContent = '';
    aliasIoPanel.appendChild(aliasIoHead('匯入預覽'));
    if (preview.otherCollection) {
      aliasIoPanel.appendChild(el('div', 'aio-warn', '這份對照來自其他 Collection，只有專案 ID 相符的項目會被套用。'));
    }
    const parts = [
      c.new ? `新增 ${c.new}` : '', c.conflict ? `已有名稱 ${c.conflict}` : '', c.same ? `相同 ${c.same}` : '',
      c.missing ? `找不到專案 ${c.missing}` : '', c.duplicate ? `重複 ${c.duplicate}` : '', c.invalid ? `資料不完整 ${c.invalid}` : ''
    ].filter(Boolean);
    aliasIoPanel.appendChild(el('div', 'hint', `共 ${preview.rows.length} 筆：${parts.join('、')}`));

    const conflicts = preview.rows.filter((r) => r.status === 'conflict');
    if (conflicts.length) {
      const seg = el('div', 'aio-row');
      seg.appendChild(el('span', 'hint', '已有名稱的專案：'));
      const group = el('div', 'seg');
      const allOn = conflicts.every((r) => checked.has(r.projectId));
      for (const [mode, label] of [['keep', '保留現有'], ['replace', '使用匯入']]) {
        const b = el('button', (mode === 'replace') === allOn ? 'active' : '', label);
        b.type = 'button';
        b.addEventListener('click', () => {
          conflicts.forEach((r) => (mode === 'replace' ? checked.add(r.projectId) : checked.delete(r.projectId)));
          renderAliasPreview();
        });
        group.appendChild(b);
      }
      seg.appendChild(group);
      aliasIoPanel.appendChild(seg);
    }

    const list = el('div', 'aio-preview');
    for (const r of preview.rows) {
      const selectable = r.status === 'new' || r.status === 'conflict';
      const on = selectable && checked.has(r.projectId);
      const item = el('label', `aio-item${on ? '' : ' is-off'}`);
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = on;
      cb.disabled = !selectable;
      cb.addEventListener('change', () => {
        if (cb.checked) checked.add(r.projectId); else checked.delete(r.projectId);
        renderAliasPreview();
      });
      const p = findProjectByName(r.projectName);
      const name = el('span', 'aio-name', r.alias || '（空白）');
      name.appendChild(el('span', 'ar-code', r.projectName || r.projectId || '—'));
      if (p) name.title = projectTitle(p);
      const [label, cls] = IMPORT_STATUS[r.status] || [r.status, ''];
      const change = el('div', 'aio-change');
      if (r.status === 'conflict') {
        change.append('目前：', el('s', '', r.currentAlias), on ? ' → 改為匯入的名稱' : '（保留）');
      } else if (r.status === 'new') {
        change.textContent = p && p.description ? `目前顯示：${truncateChars(p.description, 30)}` : '目前沒有自訂名稱';
      }
      item.append(cb, name, el('span', `aio-badge ${cls}`, label));
      if (change.childNodes.length) item.appendChild(change);
      list.appendChild(item);
    }
    aliasIoPanel.appendChild(list);

    const count = preview.rows.filter((r) => (r.status === 'new' || r.status === 'conflict') && checked.has(r.projectId)).length;
    const acts = el('div', 'aio-row');
    const back = makeButton('重新選擇', 'btn-sm btn-ghost', '', openAliasImport);
    const go = makeButton(count ? `匯入 ${count} 筆` : '沒有要匯入的項目', 'btn-sm btn-primary', 'import', applyAliasImport);
    go.disabled = !count;
    acts.append(back, go);
    aliasIoPanel.appendChild(acts);
    aliasIoPanel.classList.remove('hidden');
  }

  async function applyAliasImport() {
    if (!aliasImport) return;
    const { data, preview, checked } = aliasImport;
    // 只套用勾選的項目；已有名稱但未勾選的項目保留現有名稱
    const exclude = preview.rows.filter((r) => !checked.has(r.projectId) && r.projectId).map((r) => r.projectId);
    try {
      const res = await callWorker('aliases.applyImport', { data, conflict: 'replace', exclude, expectedTfsUrl: projectsUrl });
      // 匯入的項目以匯入結果為準，捨棄這些專案尚未儲存的編輯
      for (const r of preview.rows) if (checked.has(r.projectId)) aliasDrafts.delete(r.projectId);
      closeAliasIo();
      applyAliasProjects(res.projects);
      renderAliases();
      showBanner(`匯入完成：新增 ${res.added} 筆、取代 ${res.replaced} 筆、略過 ${res.skipped} 筆`, 'success');
    } catch (err) {
      showBanner(err.message || String(err), 'error');
    }
  }

  async function openAliasSettings(focusName) {
    await openSettings();
    if (focusName) {
      aliasSearch.value = focusName;
      aliasFilterMode = 'all';
      syncAliasFilter();
    }
    renderAliases();
    expandSection('alias-section');
    aliasSection.scrollIntoView({ block: 'start' });
    const first = aliasList.querySelector('.ar-input');
    if (focusName && first) first.focus();
  }

  function syncAliasFilter() {
    aliasFilter.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.filter === aliasFilterMode));
  }

  function setupAliasEvents() {
    aliasSearch.addEventListener('input', renderAliases);
    aliasFilter.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-filter]');
      if (!b) return;
      aliasFilterMode = b.dataset.filter;
      syncAliasFilter();
      renderAliases();
    });
    btnAliasSave.addEventListener('click', () => saveAliasDrafts().catch(() => {}));
    btnAliasDiscard.addEventListener('click', () => { aliasDrafts.clear(); aliasDraftsUrl = null; renderAliases(); });
    btnAliasImport.addEventListener('click', openAliasImport);
    btnAliasExport.addEventListener('click', openAliasExport);
  }

  // Worker 轉送的 Orca 事件（沿用 TFS PR 外掛的作法：Worker 訂閱 workspace.changed，去重後 post 給面板）
  function subscribeHostEvents() {
    const bridge = window.orca?.plugin;
    if (!bridge || typeof bridge.on !== 'function') return;
    bridge.on('orca.workspaceChanged', () => {
      if (orcaSupported) onWorkspaceChanged();
    });
    // 篩選選項背景載入完成
    bridge.on('tfs.metaUpdated', () => onMetaUpdated());
    // 身分改變、登出或認證失敗：不再顯示前一個身分的資料
    bridge.on('tfs.itemRevoked', (payload) => onItemRevoked(payload));
    bridge.on('tfs.cacheReset', (payload) => {
      const reason = payload && payload.reason;
      resetDetailForIdentity(reason);
      filterOptions = { ...filterOptions, key: '' };
      optionCache.clear();
      if (reason === 'identity-changed' || reason === 'logout') {
        listSeq++;
        inflightKey = '';
        resetListForNewQuery();
        cardCache.clear();
        listState = 'idle';
        syncState = 'idle';
        renderList();
        if (reason === 'identity-changed') refreshWorkItems({ force: true });
      }
    });
    bridge.on('orca.linksChanged', async () => {
      if (!orcaSupported) return;
      await refreshOrcaContext(true);
      updateFilterButtons();
      if (query.range === 'orca') refreshWorkItems();
    });
  }

  // --- Event Setup ---
  function setupEvents() {
    settingsCombo = createProjectCombo({
      input: cfgProject,
      clearBtn: cfgProjectClear,
      listEl: projectComboList,
      allLabel: '全部專案（留空）'
    });
    bannerClose.addEventListener('click', hideBanner);

    btnRefresh.addEventListener('click', async () => {
      if (currentView !== 'list') returnToList();
      if (query.range === 'orca') await refreshOrcaContext(true);
      refreshWorkItems({ force: true });
    });

    btnSettings.addEventListener('click', openSettings);

    cfgAutoLink.addEventListener('change', () => {
      prefs.autoLink = cfgAutoLink.checked;
      savePrefs();
      // 開啟時立即套用目前 Orca 專案（有關聯才會切換）；關閉時不改動目前條件
      if (prefs.autoLink && orcaSupported) onWorkspaceChanged();
      else updateFilterButtons();
    });
    linksSearch.addEventListener('input', () => renderLinks());
    btnLinksRefresh.addEventListener('click', () => loadLinks(true));
    setupAliasEvents();
    pcModeSeg.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-mode]');
      if (b && b.dataset.mode !== prefs.colorMode) setProjectColorPrefs({ colorMode: b.dataset.mode });
    });
    pcModeSeg.addEventListener('keydown', (e) => onColorRadioKey(e, pcModeSeg.querySelectorAll('button[data-mode]'),
      (b) => setProjectColorPrefs({ colorMode: b.dataset.mode })));
    pcHues.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-hue]');
      if (b && !b.disabled && b.dataset.hue !== prefs.colorHue) setProjectColorPrefs({ colorHue: b.dataset.hue });
    });
    pcHues.addEventListener('keydown', (e) => onColorRadioKey(e, pcHues.querySelectorAll('button[data-hue]'),
      (b) => setProjectColorPrefs({ colorHue: b.dataset.hue })));
    btnPcReset.addEventListener('click', () => {
      setProjectColorPrefs({ colorMode: 'multi', colorHue: 'blue' });
      liveRegion.textContent = '已還原預設配色（多色）';
    });
    btnOrderReset.addEventListener('click', () => {
      prefs.projectOrder = [];
      savePrefs();
      renderAliases();
      renderColorPreview();
      renderList();
      liveRegion.textContent = '已恢復預設專案順序';
    });
    btnClearCache.addEventListener('click', async () => {
      btnClearCache.disabled = true;
      try {
        await callWorker('cache.clear');
        showBanner('已清除快取資料（專案別名、收藏、排序與其他偏好不受影響）。', 'success');
      } catch (err) {
        showBanner(err.message || String(err), 'error');
      } finally {
        btnClearCache.disabled = false;
        loadCacheStats();
      }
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
        populateProjectsUI(res.projects || [], cfgUrl.value);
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

    // 儲存順序見 settings-save.js：連線設定 → Prompt 範本 → 專案名稱（依賴連線）。部分失敗時保留未儲存的資料
    btnSaveSettings.addEventListener('click', async () => {
      hideBanner();
      btnSaveSettings.disabled = true;
      btnSaveSettings.textContent = '儲存中…';
      const prevUrl = window.TfsSettingsSave.normUrl(currentTfsUrl);
      const projectToSave = settingsCombo.commit();
      try {
        const res = await window.TfsSettingsSave.run({
          saveConnection: () => callWorker('tfs.saveConfig', {
            tfsUrl: cfgUrl.value,
            project: projectToSave,
            apiVersion: cfgApiVersion.value,
            allowInsecureTls: cfgInsecureTls.checked,
            defaultAgent: cfgAgent.value,
            // 留空代表用預設值；超出 50–5000 的數字由 worker 夾回範圍
            ...(cfgMaxItems.value.trim() === '' ? {} : { maxLoadedItems: Number(cfgMaxItems.value) }),
            // 效能與快取（留空用預設值，超出範圍由 worker 夾回）
            cacheEnabled: cfgCacheEnabled.checked,
            backgroundRefresh: cfgBgRefresh.checked,
            autoRefreshMinutes: Number(cfgAutoRefresh.value) || 0,
            ...(cfgCacheTtl.value.trim() === '' ? {} : { cacheTtlDays: Number(cfgCacheTtl.value) }),
            ...(cfgCacheMax.value.trim() === '' ? {} : { cacheMaxMB: Number(cfgCacheMax.value) }),
            ...(cfgPageSize.value.trim() === '' ? {} : { pageSize: Number(cfgPageSize.value) }),
            authMode: cfgAuthMode.value,
            ...(cfgPat.value.trim() ? { pat: cfgPat.value.trim() } : {})
          }),
          savePrompts: promptSettings?.isDirty() ? () => promptSettings.save() : null,
          aliases: aliasDrafts.size ? {
            count: aliasDrafts.size,
            draftUrl: aliasDraftsUrl ?? projectsUrl,
            savedUrl: () => cfgUrl.value,
            save: () => saveAliasDrafts({ quiet: true }),
            discard: () => { aliasDrafts.clear(); aliasDraftsUrl = null; renderAliases(); }
          } : null
        });
        if (!res.connectionSaved) {
          expandSection('conn-section'); // 儲存錯誤多半與連線設定有關
          showBanner(res.messages.join(' '), 'error');
          return;
        }
        const prevDefault = defaultProject;
        defaultProject = projectToSave || '';
        // 預設專案變更時，清單改查新的預設專案（與第一階段相同）；沒變更時保留目前條件
        if (defaultProject !== prevDefault) {
          query.range = defaultProject ? 'manual' : 'all';
          query.projects = defaultProject ? [defaultProject] : [];
          prefs.query = JSON.parse(JSON.stringify(UI.normalizeQuery(query)));
          savePrefs();
        }
        await loadConfigIntoForm().catch(() => {}); // 取得夾回範圍後的設定值
        updateFilterButtons();
        if (window.TfsSettingsSave.normUrl(currentTfsUrl) !== prevUrl) dispatchMap?.load(); // 派送對應依 Collection 分開
        if (res.steps.prompts.status === 'ok') chatDispatch?.reloadSettings?.();
        if (!res.ok) {
          // 部分失敗：留在設定頁，未儲存的資料保留在表單中
          if (res.steps.aliases.status === 'error') { expandSection('alias-section'); renderAliases(); }
          if (res.steps.prompts.status === 'error') expandSection('prompt-section');
          showBanner(res.messages.join(' '), 'error');
          return;
        }
        showView('list');
        await refreshWorkItems({ force: true });
        if (res.messages.length) showBanner(res.messages.join(' '), 'warning');
      } catch (err) {
        showBanner(err.message || String(err), 'error');
      } finally {
        btnSaveSettings.disabled = false;
        btnSaveSettings.textContent = '儲存設定';
      }
    });

    // 搜尋與篩選：所有選單用同一套操作，選取後自動查詢
    pkProject.addEventListener('click', openProjectPicker);
    pkType.addEventListener('click', openTypePicker);
    pkState.addEventListener('click', openStatePicker);
    pkAssignee.addEventListener('click', openAssigneePicker);
    pkCreator.addEventListener('click', openCreatorPicker);
    pkPriority.addEventListener('click', openPriorityPicker);
    pkIteration.addEventListener('click', () => openPathPicker('iterations'));
    pkArea.addEventListener('click', () => openPathPicker('areas'));
    pkTags.addEventListener('click', openTagsPicker);
    pkCreated.addEventListener('click', () => openDatePicker('created'));
    pkChanged.addEventListener('click', () => openDatePicker('changed'));
    btnAdv.addEventListener('click', () => {
      prefs.advOpen = !prefs.advOpen;
      savePrefs();
      if (!prefs.advOpen && advGrid.contains(document.activeElement)) btnAdv.focus();
      Picker.close();
      updateAdvanced();
    });
    btnSort.addEventListener('click', openSortPicker);
    btnSortDir.addEventListener('click', () => {
      query.sort = { ...query.sort, dir: query.sort.dir === 'asc' ? 'desc' : 'asc' };
      queryChanged({ immediate: true });
    });
    for (const b of [pkProject, pkType, pkState, pkAssignee, pkCreator, pkPriority, pkIteration, pkArea, pkTags, pkCreated, pkChanged, btnSort]) {
      b.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown' && !Picker.isOpen(b)) {
          e.preventDefault();
          b.click();
        }
      });
    }

    // 搜尋欄：debounce、中文 IME 組字完成後才查詢、最近搜尋紀錄
    searchInput.addEventListener('compositionstart', () => searchScheduler.compositionStart());
    searchInput.addEventListener('compositionend', () => {
      searchScheduler.compositionEnd(searchInput.value);
      openSearchHistory();
    });
    searchInput.addEventListener('input', (e) => {
      searchClear.classList.toggle('hidden', !searchInput.value);
      searchScheduler.input(searchInput.value, e.isComposing);
      if (!e.isComposing && !searchScheduler.composing) openSearchHistory();
    });
    searchInput.addEventListener('focus', openSearchHistory);
    searchInput.addEventListener('click', () => { if (!Picker.isOpen(searchInput)) openSearchHistory(); });
    searchInput.addEventListener('keydown', (e) => {
      if (e.isComposing || searchScheduler.composing || e.keyCode === 229) return; // 組字中的 Enter 是選字
      if (Picker.isOpen(searchInput) && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Escape' || (e.key === 'Enter' && document.querySelector('#pk-pop .pk-row.active')))) {
        if (Picker.handleKey(e)) return;
      }
      if (e.key === 'ArrowDown' && !Picker.isOpen(searchInput)) {
        openSearchHistory();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        Picker.close();
        searchScheduler.flush(searchInput.value);
        recordSearch(searchInput.value);
      } else if (e.key === 'Escape' && searchInput.value) {
        e.preventDefault();
        searchClear.click();
      }
    });
    searchInput.addEventListener('blur', () => {
      // 查詢已送出的關鍵字才記錄；還在組字或尚未查詢的不記錄
      if (!searchScheduler.composing && searchInput.value.trim() && searchInput.value.trim() === searchText.trim()) recordSearch(searchInput.value);
      if (Picker.isOpen(searchInput)) Picker.close();
    });
    searchClear.addEventListener('click', () => {
      searchInput.value = '';
      searchScheduler.cancel();
      searchText = '';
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
      const scoped = resolveRange().projects;
      if (scoped && scoped.length === 1 && Array.from(createProject.options).some((o) => o.value === scoped[0])) {
        createProject.value = scoped[0];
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
        // 調整條件讓剛建立的工項看得到（與第一階段相同的原則）；只改必要的條件
        const scopedProjects = resolveRange().projects;
        if (scopedProjects && created.projectName && !scopedProjects.includes(created.projectName)) {
          query.range = 'manual';
          query.projects = [created.projectName];
        }
        if (query.types.length && !query.types.includes(created.type)) query.types = [];
        const a = query.assignees;
        const visibleByAssignee = (!a.me && !a.none && !a.people.length) || (a.me && createAssignMe.checked) || (a.none && !createAssignMe.checked);
        if (!visibleByAssignee) query.assignees = { me: false, none: false, people: [] };
        // 進階條件可能讓新工項看不到：清除可能擋住它的條件（建立者是自己、時間是現在）
        if (query.creators.people.length) query.creators = { me: false, none: false, people: [] };
        if (query.priorities.length && !query.priorities.includes(Number(created.priority))) query.priorities = [];
        if (query.iterations.length || query.areas.length || query.tags.length) { query.iterations = []; query.areas = []; query.tags = []; }
        if (query.created && query.created.preset === 'custom' && query.created.to) query.created = null;
        if (query.changed && query.changed.preset === 'custom' && query.changed.to) query.changed = null;
        // 新建工項的狀態不在目前條件內時，回到「未結案」
        if (query.stateMode === 'closed' || (query.states.length && !query.states.includes(created.state))) {
          query.stateMode = 'open';
          query.states = [];
        }
        prefs.query = JSON.parse(JSON.stringify(UI.normalizeQuery(query)));
        savePrefs();
        updateFilterButtons();

        // Optimistically prepend immediately, then sync with server while keeping banner
        allItems = [created, ...allItems.filter((i) => i.id !== created.id)];
        listState = 'ready';
        selectedItem = created;
        exactInfo = null;
        showView('list');
        applyStateFilter();
        content.scrollTop = 0;
        showBanner(`已建立 ${created.type} #${created.id}（${projectLabelOf(created.projectName) || created.projectLabel}）：${created.title}`, 'success');
        await refreshWorkItems({ force: true, preserveBanner: true, ensureItem: created, keep: true });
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

    btnDetailUp.addEventListener('click', detailBack);
    btnDetailRefresh.addEventListener('click', () => {
      const entry = detailNav[detailNav.length - 1];
      if (!entry) return;
      if (detailView) detailView.invalidate(entry.id); // 討論與關聯工項一併更新（目前頁籤立即、其他頁籤開啟時）
      loadDetail(entry, { userRefresh: true });
    });
    // Alt+← 回到上一筆（預覽視窗開啟時由預覽處理按鍵）
    viewDetail.addEventListener('keydown', (e) => {
      if (e.altKey && e.key === 'ArrowLeft' && detailNav.length > 1) { e.preventDefault(); detailBack(); }
    });

    btnDetailOpen.addEventListener('click', () => {
      if (!selectedItem?.webUrl || !/^https?:\/\//i.test(selectedItem.webUrl)) return;
      openExternalUrl(selectedItem.webUrl);
    });

    btnDetailCopy.addEventListener('click', () => {
      if (!selectedItem) return;
      copyWithFeedback(btnDetailCopy, `#${selectedItem.id} ${selectedItem.title}`, '已複製編號與標題');
    });

  }

  // --- Bootstrap ---
  async function init() {
    applyTheme(document.documentElement.classList.contains('light') ? 'light' : 'dark');
    if (window.orca?.on) {
      window.orca.on('theme', (t) => {
        if (t?.colorScheme) { applyTheme(t.colorScheme); onDetailThemeChanged(); }
      });
    }
    setupDetailModules();
    if (window.TfsChatDispatch && chatDispatchRoot) {
      chatDispatch = window.TfsChatDispatch.create({
        root: chatDispatchRoot,
        callWorker,
        payloadOf: agentPayloadOf,
        getItem: () => selectedItem,
        showBanner,
        openSettings: async () => { await openSettings(); expandSection('dispatch-section'); $('dispatch-section')?.scrollIntoView({ block: 'start' }); }
      });
    }
    if (window.TfsChatDispatch && dispatchMapRoot) {
      // 設定頁改了 Collection 網址但尚未儲存時，Worker 會拒絕修改派送對應（避免寫到舊的 Collection）
      dispatchMap = window.TfsChatDispatch.createMappingSettings({ root: dispatchMapRoot, callWorker, getTfsProjects: () => projects.map((p) => p.name), getExpectedTfsUrl: () => cfgUrl.value });
    }
    if (window.TfsChatDispatch && promptSettingsRoot) {
      promptSettings = window.TfsChatDispatch.createPromptSettings({ root: promptSettingsRoot, callWorker });
      promptSettings.load(); // 首次安裝直接顯示設定頁（不經過 openSettings），範本也要能一起設定
    }

    setupEvents();
    setupProjectTabs();
    subscribeHostEvents();
    await loadPrefs();
    applyProjectColorPrefs();
    setupSettingsSections();
    setSegValue(viewModeSeg, 'data-view', prefs.viewMode);
    setSegValue(listLayoutSeg, 'data-layout', prefs.listLayout);
    showView('list');
    updateListBar();

    try {
      const cfg = await loadConfigIntoForm();
      const needsPat = cfg.authMode !== 'windows' && !cfg.hasPat;
      if (!cfg.tfsUrl || needsPat) {
        setStatus('unconfigured', '尚未設定 Azure DevOps 連線');
        expandSection('conn-section');
        showView('settings');
        showBanner('尚未設定連線。請填入 TFS Collection 網址並選擇認證方式（PAT 或 Windows 整合驗證）；預設專案可留空以檢視所有專案。', 'info');
      } else {
        // 恢復查詢條件。專案範圍的優先順序：自動關聯（目前 Orca 專案有關聯）> 上次使用 > 設定頁的預設專案
        if (orcaSupported && (prefs.autoLink || prefs.query?.range === 'orca')) await refreshOrcaContext();
        const r = UI.startupRange({ autoLink: prefs.autoLink, orca: orcaForResolve(), saved: prefs.query, defaultProject });
        query = UI.normalizeQuery({ ...(prefs.query || {}), range: r.range, projects: r.projects });
        updateFilterButtons();
        await refreshWorkItems(); // 有相同條件的快取時先顯示，同時背景更新
      }
    } catch (err) {
      setStatus('error', `連線失敗：${err.message || err}`);
      expandSection('conn-section');
      showView('settings');
      showBanner(err.message || String(err), 'error');
    }
  }

  window.addEventListener('DOMContentLoaded', init);
})();

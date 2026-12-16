// 面板的純邏輯工具（不碰 DOM），讓 panel.js 與 node 測試共用。
// 以一般 <script> 載入，掛在 window.TfsUi；測試時在 vm 中執行並讀取 globalThis.TfsUi。
(function (root) {
  'use strict';

  const PALETTE_SIZE = 8;
  const PREFS_VERSION = 2;
  const VIEW_MODES = ['compact', 'detailed'];
  // v1.9.0：清單版面：分組清單（預設，與 1.8 相同）／專案頁籤
  const LIST_LAYOUTS = ['groups', 'tabs'];
  const MAX_TAB_COLLECTIONS = 20;
  const MAX_COLLAPSED = 500;
  const MAX_COLORS = 1000;
  // 專案配色模式：多色（8 色輪循）、同色系（同一色系的深淺）、統一（所有專案同色）
  const COLOR_MODES = ['multi', 'tonal', 'uniform'];
  const COLOR_HUES = ['blue', 'teal', 'green', 'amber', 'orange', 'rose', 'purple', 'magenta', 'gray'];

  // 字串雜湊（FNV-1a），用來給新專案一個穩定的起始色系
  function hashString(text) {
    let h = 0x811c9dc5;
    const s = String(text || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  }

  const isColorIndex = (v) => Number.isInteger(v) && v >= 0 && v < PALETTE_SIZE;

  /**
   * 依專案順序分配 8 種色系。
   * - 已經分配過的專案沿用原色（重新整理、篩選後顏色不變）。
   * - 新專案避開清單中前後相鄰專案的顏色，並優先用目前最少用的色系；
   *   第一次載入整份專案清單時等同輪循分配，相鄰專案不會同色。
   * @param {string[]} orderedNames 依畫面顯示順序排列的專案名稱（建議傳完整專案目錄）
   * @param {Record<string, number>} existing 先前的分配結果
   * @returns {Record<string, number>} 新的分配結果（含既有的）
   */
  function assignProjectColors(orderedNames, existing) {
    const map = {};
    if (existing && typeof existing === 'object') {
      for (const [k, v] of Object.entries(existing)) if (isColorIndex(v)) map[k] = v;
    }
    const names = [];
    const seen = new Set();
    for (const n of orderedNames || []) {
      const name = String(n || '');
      if (!name || seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
    const usage = new Array(PALETTE_SIZE).fill(0);
    for (const n of names) if (isColorIndex(map[n])) usage[map[n]]++;

    names.forEach((name, i) => {
      if (isColorIndex(map[name])) return;
      const avoid = new Set();
      const prev = names[i - 1];
      const next = names[i + 1];
      if (prev !== undefined && isColorIndex(map[prev])) avoid.add(map[prev]);
      if (next !== undefined && isColorIndex(map[next])) avoid.add(map[next]);
      const start = hashString(name) % PALETTE_SIZE;
      let best = -1;
      for (let step = 0; step < PALETTE_SIZE; step++) {
        const idx = (start + step) % PALETTE_SIZE;
        if (avoid.has(idx)) continue;
        if (best < 0 || usage[idx] < usage[best]) best = idx;
      }
      if (best < 0) best = start;
      map[name] = best;
      usage[best]++;
    });
    return map;
  }

  // ---- 第二階段：查詢偏好 ----
  const RANGES = ['all', 'orca', 'favorites', 'manual'];
  const STATE_MODES = ['open', 'closed', 'all'];
  const ASSIGNEES = ['mine', 'all', 'unassigned', 'person'];
  const SORT_FIELDS = [
    { value: 'changed', label: '最後更新', defaultDir: 'desc' },
    { value: 'created', label: '建立時間', defaultDir: 'desc' },
    { value: 'id', label: '工項編號', defaultDir: 'desc' },
    { value: 'priority', label: '優先權', defaultDir: 'asc' },
    { value: 'title', label: '工項標題', defaultDir: 'asc' }
  ];
  const PRIORITIES = [1, 2, 3, 4];
  const MAX_RECENT = 10;
  const MAX_RECENT_PEOPLE = 15;
  const MAX_FAVORITES = 200;
  const MAX_SEARCH_CHARS = 100;

  const strList = (v, max) =>
    Array.isArray(v) ? [...new Set(v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))].slice(0, max) : [];

  function normalizeSort(raw) {
    const s = raw && typeof raw === 'object' ? raw : {};
    const field = SORT_FIELDS.find((f) => f.value === s.field) || SORT_FIELDS[0];
    const dir = s.dir === 'asc' || s.dir === 'desc' ? s.dir : field.defaultDir;
    return { field: field.value, dir };
  }

  const clip = (v, n = 200) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, '').trim().slice(0, n) : '');

  /** 人員：name 顯示名稱、account 網域帳號（WIQL 以「名稱 <帳號>」區分同名的人）、id、mail */
  function normalizePerson(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const name = clip(raw.name);
    const account = clip(raw.account);
    const id = clip(raw.id);
    const mail = clip(raw.mail);
    if (!name && !account) return null;
    return { name: name || account, account, id, mail };
  }

  const personKey = (p) => String((p && (p.account || p.id || p.name)) || '').toLowerCase();

  /** 人員選擇 { me, none, people }；全部都沒有 = 不限（全部人員） */
  function normalizePeople(raw, { allowNone = true } = {}) {
    const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const seen = new Set();
    const people = [];
    for (const x of Array.isArray(r.people) ? r.people : []) {
      const pp = normalizePerson(x);
      if (!pp || seen.has(personKey(pp))) continue;
      seen.add(personKey(pp));
      people.push(pp);
      if (people.length >= 50) break;
    }
    return { me: r.me === true, none: allowNone && r.none === true, people };
  }

  const peopleEmpty = (s) => !s || (!s.me && !s.none && !(s.people || []).length);

  const DATE_PRESETS = [
    { value: 'today', label: '今天' },
    { value: '7d', label: '近 7 天' },
    { value: '30d', label: '近 30 天' },
    { value: '90d', label: '近 90 天' }
  ];

  function validDate(v) {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return '';
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v ? v : '';
  }

  /** 時間區間：{ preset } 或 { preset:'custom', from, to }；沒有條件回傳 null */
  function normalizeDateRange(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (DATE_PRESETS.some((d) => d.value === raw.preset)) return { preset: raw.preset };
    let from = validDate(raw.from);
    let to = validDate(raw.to);
    if (!from && !to) return null;
    if (from && to && from > to) [from, to] = [to, from];
    return { preset: 'custom', from, to };
  }

  function dateRangeText(r) {
    if (!r) return '不限';
    const preset = DATE_PRESETS.find((d) => d.value === r.preset);
    if (preset) return preset.label;
    const fmt = (s) => s.replace(/-/g, '/');
    if (r.from && r.to) return r.from === r.to ? fmt(r.from) : `${fmt(r.from)}–${fmt(r.to)}`;
    return r.from ? `${fmt(r.from)} 起` : `${fmt(r.to)} 前`;
  }

  const paths = (v) => strList(v, 50).map((x) => x.slice(0, 400));

  /** 查詢條件（可持久化）；缺少或錯誤的欄位回到預設值。第二階段初版的單選指派（assignee / person）會轉成多選格式 */
  function normalizeQuery(raw) {
    const q = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const projects = strList(q.projects, 200);
    let range = RANGES.includes(q.range) ? q.range : projects.length ? 'manual' : 'all';
    if (range === 'manual' && projects.length === 0) range = 'all';
    let assignees;
    if (q.assignees && typeof q.assignees === 'object') assignees = normalizePeople(q.assignees);
    else {
      const a = ASSIGNEES.includes(q.assignee) ? q.assignee : 'mine';
      const legacy = q.person && typeof q.person === 'object'
        ? normalizePerson({ name: q.person.name, account: q.person.account || q.person.id })
        : null;
      assignees = a === 'person' && legacy
        ? { me: false, none: false, people: [legacy] }
        : { me: a === 'mine' || a === 'person', none: a === 'unassigned', people: [] };
    }
    const priorities = [...new Set((Array.isArray(q.priorities) ? q.priorities : []).map(Number))]
      .filter((n) => PRIORITIES.includes(n))
      .sort();
    return {
      range,
      projects: range === 'manual' ? projects : [],
      types: strList(q.types, 100),
      stateMode: STATE_MODES.includes(q.stateMode) ? q.stateMode : 'open',
      states: strList(q.states, 100),
      assignees,
      creators: normalizePeople(q.creators, { allowNone: false }),
      priorities,
      iterations: paths(q.iterations),
      areas: paths(q.areas),
      tags: strList(q.tags, 30).map((t) => t.slice(0, 100)),
      tagMode: q.tagMode === 'all' ? 'all' : 'any',
      created: normalizeDateRange(q.created),
      changed: normalizeDateRange(q.changed),
      sort: normalizeSort(q.sort)
    };
  }

  /** 生效中的進階條件（名稱），收合時也要能提示數量 */
  function advancedActive(q) {
    const x = q || {};
    const out = [];
    if (!peopleEmpty(x.creators)) out.push('creator');
    if ((x.priorities || []).length) out.push('priority');
    if ((x.iterations || []).length) out.push('iteration');
    if ((x.areas || []).length) out.push('area');
    if ((x.tags || []).length) out.push('tags');
    if (x.created) out.push('created');
    if (x.changed) out.push('changed');
    return out;
  }

  /** 人員選擇的摘要文字 */
  function summarizePeople(sel, { meText = '目前登入者', noneText = '未指派', allText = '全部人員', maxNames = 2 } = {}) {
    if (peopleEmpty(sel)) return { text: allText, state: 'none', count: 0 };
    const names = [];
    if (sel.me) names.push(meText);
    if (sel.none) names.push(noneText);
    for (const p of sel.people) names.push(p.name);
    const count = names.length;
    if (count <= maxNames) return { text: names.join('、'), state: 'some', count };
    return { text: `${names.slice(0, maxNames - 1).join('、')} 等 ${count} 項`, state: 'some', count };
  }

  const peopleSelKey = (s) => {
    const x = s || {};
    return `${x.me ? 'me|' : ''}${x.none ? 'none|' : ''}${(x.people || []).map(personKey).sort().join(',')}`;
  };

  /** 從儲存讀回的偏好設定：不認得或格式錯誤的欄位都回到預設值。v1（第一階段）的資料會保留。 */
  function normalizeSectionState(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [k, v] of Object.entries(raw).slice(0, 60)) {
      if (typeof k === 'string' && k.length <= 80 && typeof v === 'boolean') out[k] = v;
    }
    return out;
  }

  /** 檔案大小顯示（附件） */
  function formatBytes(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v < 0) return '';
    if (v < 1024) return `${v} B`;
    if (v < 1024 * 1024) return `${(v / 1024).toFixed(v < 10240 ? 1 : 0)} KB`;
    if (v < 1024 * 1024 * 1024) return `${(v / 1048576).toFixed(1)} MB`;
    return `${(v / 1073741824).toFixed(2)} GB`;
  }

  function normalizePrefs(raw) {
    const p = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const collapsed = Array.isArray(p.collapsed)
      ? [...new Set(p.collapsed.filter((x) => typeof x === 'string' && x))].slice(-MAX_COLLAPSED)
      : [];
    const projectColors = {};
    if (p.projectColors && typeof p.projectColors === 'object' && !Array.isArray(p.projectColors)) {
      for (const [k, v] of Object.entries(p.projectColors).slice(0, MAX_COLORS)) {
        if (k && isColorIndex(v)) projectColors[k] = v;
      }
    }
    return {
      version: PREFS_VERSION,
      viewMode: VIEW_MODES.includes(p.viewMode) ? p.viewMode : 'compact',
      collapsed,
      projectColors,
      favorites: strList(p.favorites, MAX_FAVORITES),
      recentProjects: strList(p.recentProjects, MAX_RECENT),
      recentSearches: strList(p.recentSearches, MAX_RECENT).map((s) => s.slice(0, MAX_SEARCH_CHARS)),
      // 沒有儲存過查詢條件（第一階段升級上來）時為 null，由面板依「預設專案」設定決定
      query: p.query && typeof p.query === 'object' ? normalizeQuery(p.query) : null,
      autoLink: p.autoLink !== false,
      advOpen: p.advOpen === true, // 進階篩選區預設收合
      // 最近選過的人員（只存名稱、帳號、Email，方便下次一鍵選取）
      recentPeople: (Array.isArray(p.recentPeople) ? p.recentPeople : []).map(normalizePerson).filter(Boolean).slice(0, MAX_RECENT_PEOPLE),
      // 第三階段：專案自訂順序（完整順序，含目前沒有顯示的專案；空陣列＝預設依名稱排序）與分組方式
      projectOrder: strList(p.projectOrder, MAX_ORDER),
      groupBy: p.groupBy === 'none' ? 'none' : 'project',
      // 第三階段追加：個人化專案配色（只影響畫面；預設維持多色，升級後畫面不變）
      colorMode: COLOR_MODES.includes(p.colorMode) ? p.colorMode : 'multi',
      colorHue: COLOR_HUES.includes(p.colorHue) ? p.colorHue : 'blue',
      // 設定頁收合的區塊（區塊 id）；預設全部展開
      settingsCollapsed: strList(p.settingsCollapsed, 30),
      // 第四階段：詳情頁各區塊的展開／收合（區塊種類 -> true 展開／false 收合；沒有記錄的區塊用預設值）
      detailSections: normalizeSectionState(p.detailSections),
      // 討論與留言的排列順序：desc 新到舊（預設）／asc 舊到新
      commentOrder: p.commentOrder === 'asc' ? 'asc' : 'desc',
      // v1.9.0：清單版面（新安裝與 1.8 升級都預設分組清單）與各 Collection 最後選擇的專案頁籤
      listLayout: LIST_LAYOUTS.includes(p.listLayout) ? p.listLayout : 'groups',
      projectTabs: normalizeProjectTabs(p.projectTabs)
    };
  }

  // ---- v1.9.0：專案頁籤 ----

  /** Collection 的識別鍵（不分大小寫、去掉結尾斜線與空白）；檢視狀態依此分開保存 */
  function collectionKey(url) {
    return String(url || '').trim().replace(/\/+$/, '').toLowerCase();
  }

  /** 各 Collection 最後選擇的專案頁籤：{ collectionKey: 專案名稱 }；空字串（全部）不保存，最多保留 20 個 Collection */
  function normalizeProjectTabs(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    const entries = Object.entries(raw).filter(([k, v]) => k && typeof k === 'string' && typeof v === 'string' && v && v.length <= 300);
    for (const [k, v] of entries.slice(-MAX_TAB_COLLECTIONS)) out[k] = v;
    return out;
  }

  /** 記住某個 Collection 的頁籤，回傳新物件（最近設定的放最後，超過上限時移除最舊的） */
  function rememberProjectTab(map, collKey, tab) {
    const next = { ...normalizeProjectTabs(map) };
    if (!collKey) return next;
    delete next[collKey];
    if (tab) next[collKey] = tab;
    return normalizeProjectTabs(next);
  }

  /**
   * 依目前已取得的工項產生專案頁籤：只包含有工項的專案，順序與分組清單相同（自訂順序，否則依顯示名稱），
   * 不依工項數量或最後活動時間重新排列。
   *  items：工項清單（已由伺服器篩選與排序）；order：完整的專案順序；labelOf(name, item)：顯示名稱
   *  回傳 [{ key, name, label, count }]，key 為專案名稱（沒有專案名稱的工項歸在 'unknown'）
   */
  function buildProjectTabs(items, order, labelOf = (n) => n) {
    const groups = new Map();
    for (const it of items || []) {
      const key = (it && it.projectName) || 'unknown';
      let g = groups.get(key);
      if (!g) {
        g = { key, name: (it && it.projectName) || '', label: String(labelOf(key, it) || key), count: 0 };
        groups.set(key, g);
      }
      g.count++;
    }
    const keys = sortByOrder([...groups.keys()], Array.isArray(order) ? order : [], (k) => groups.get(k).label);
    return keys.map((k) => groups.get(k));
  }

  /**
   * 決定目前的頁籤：
   *  - 換了關鍵字或編號搜尋：回到「全部」
   *  - 結果尚未就緒（載入中）：維持原本的選擇
   *  - 目前專案已沒有符合的工項：回到「全部」；否則維持（背景更新、篩選變更都不任意切換）
   */
  function resolveActiveTab(current, tabs, { ready = true, searchChanged = false } = {}) {
    if (searchChanged) return '';
    if (!current || !ready) return current || '';
    return (tabs || []).some((t) => t.key === current) ? current : '';
  }

  /** 溢出選單的搜尋：比對顯示名稱（別名）與原始專案名稱，不分大小寫 */
  function matchProjectTab(tab, q) {
    const s = String(q || '').trim().toLowerCase();
    if (!s) return true;
    return `${tab.label}\n${tab.name}`.toLowerCase().includes(s);
  }

  // ---- 專案自訂順序（與工項排序分開保存） ----
  const MAX_ORDER = 3000;

  /**
   * 完整的專案順序：已保存的順序（暫時不存在的專案仍保留位置）＋尚未排序的專案（依顯示名稱附加在最後）。
   * saved 為空時就是預設順序（依顯示名稱）。
   */
  function effectiveProjectOrder(saved, names, labelOf = (n) => n) {
    const out = [];
    const seen = new Set();
    for (const n of Array.isArray(saved) ? saved : []) {
      if (typeof n === 'string' && n && !seen.has(n)) { seen.add(n); out.push(n); }
    }
    const rest = [...new Set((names || []).filter((n) => typeof n === 'string' && n && !seen.has(n)))];
    rest.sort((a, b) => String(labelOf(a)).localeCompare(String(labelOf(b)), 'zh-Hant') || a.localeCompare(b));
    return out.concat(rest);
  }

  /**
   * 只調整目前看得到的專案：看得到的專案依新順序填回它們原本在完整順序中的位置，其他專案位置不變。
   * 例：完整 C,D,B,A；畫面 C,A；拖成 A,C → A,D,B,C
   */
  function reorderVisible(full, visibleNew) {
    const vis = new Set(visibleNew);
    const base = full.slice();
    for (const n of visibleNew) if (!base.includes(n)) base.push(n);
    const slots = [];
    base.forEach((n, i) => { if (vis.has(n)) slots.push(i); });
    const out = base.slice();
    slots.forEach((slot, i) => { out[slot] = visibleNew[i]; });
    return out;
  }

  /** 把 name 移到 list 的 index 位置（index 以移除後的清單計算），回傳新陣列 */
  function moveInOrder(list, name, index) {
    const arr = list.filter((n) => n !== name);
    const i = Math.max(0, Math.min(arr.length, Number(index) || 0));
    arr.splice(i, 0, name);
    return arr;
  }

  /** 依完整順序排列群組鍵；不在順序中的放最後（依顯示名稱） */
  function sortByOrder(keys, full, labelOf = (n) => n) {
    const pos = new Map(full.map((n, i) => [n, i]));
    return keys.slice().sort((a, b) => {
      const pa = pos.has(a) ? pos.get(a) : Infinity;
      const pb = pos.has(b) ? pos.get(b) : Infinity;
      if (pa !== pb) return pa - pb;
      return String(labelOf(a)).localeCompare(String(labelOf(b)), 'zh-Hant') || String(a).localeCompare(String(b));
    });
  }

  /** 收藏／取消收藏，回傳新陣列 */
  function toggleFavorite(list, name) {
    const arr = Array.isArray(list) ? list.slice() : [];
    const i = arr.indexOf(name);
    if (i >= 0) arr.splice(i, 1);
    else if (name) arr.push(name);
    return arr.slice(-MAX_FAVORITES);
  }

  /** 最近使用：新的放最前面、去重（搜尋字不分大小寫）、最多 10 筆 */
  function pushRecent(list, value, { max = MAX_RECENT, caseInsensitive = false } = {}) {
    const v = String(value || '').trim().slice(0, MAX_SEARCH_CHARS);
    const arr = Array.isArray(list) ? list.slice() : [];
    if (!v) return arr.slice(0, max);
    const key = (s) => (caseInsensitive ? s.toLowerCase() : s);
    return [v, ...arr.filter((x) => key(x) !== key(v))].slice(0, max);
  }

  function removeRecent(list, value) {
    return (Array.isArray(list) ? list : []).filter((x) => x !== value);
  }

  /**
   * 專案選單排序：收藏（依專案顯示順序）→ 最近使用（不含收藏）→ 其他。
   * @param {{name:string}[]} projects 依顯示順序排列的專案
   */
  function orderProjects(projects, favorites, recent) {
    const fav = new Set(favorites || []);
    const recentList = (recent || []).filter((n) => !fav.has(n));
    const recentSet = new Set(recentList);
    const byName = new Map((projects || []).map((p) => [p.name, p]));
    return {
      favorites: (projects || []).filter((p) => fav.has(p.name)),
      recent: recentList.map((n) => byName.get(n)).filter(Boolean),
      others: (projects || []).filter((p) => !fav.has(p.name) && !recentSet.has(p.name))
    };
  }

  /**
   * 依查詢範圍決定實際要查的 TFS 專案。
   * 回傳 { projects: string[] | null（null = 全部專案）, blocked?: 'no-link' | 'no-favorites' | 'unsupported' }
   * orca：{ supported, tfsProjects } 目前 Orca 專案的關聯
   */
  function resolveProjects(query, { favorites = [], orca = null } = {}) {
    const q = query || {};
    if (q.range === 'manual') return { projects: (q.projects || []).slice() };
    if (q.range === 'favorites') {
      return favorites.length ? { projects: favorites.slice() } : { projects: [], blocked: 'no-favorites' };
    }
    if (q.range === 'orca') {
      if (!orca || orca.supported === false) return { projects: [], blocked: 'unsupported' };
      const list = (orca.tfsProjects || []).slice();
      return list.length ? { projects: list } : { projects: [], blocked: 'no-link' };
    }
    return { projects: null };
  }

  /**
   * 開啟外掛時的查詢範圍優先順序：
   *   1) 已啟用自動關聯，而且目前 Orca 專案有關聯 → 目前 Orca 專案
   *   2) 上次保存的查詢條件（含上次手動選的專案）
   *   3) 設定頁的預設專案；沒有就全部專案
   * 只回傳專案範圍相關欄位，其餘條件由呼叫端沿用保存值。
   */
  function startupRange({ autoLink, orca, saved, defaultProject }) {
    if (autoLink && orca && orca.supported !== false && (orca.tfsProjects || []).length) {
      return { range: 'orca', projects: [], reason: 'auto-link' };
    }
    if (saved) return { range: saved.range, projects: (saved.projects || []).slice(), reason: 'saved' };
    if (defaultProject) return { range: 'manual', projects: [defaultProject], reason: 'default-project' };
    return { range: 'all', projects: [], reason: 'default' };
  }

  /**
   * 切換 Orca 專案時是否自動帶入：只在啟用自動關聯、而且新的 Orca 專案有關聯時才改範圍。
   * 沒有關聯時不猜測，維持目前條件。
   */
  function autoLinkDecision({ autoLink, orca, query }) {
    if (!autoLink || !orca || orca.supported === false) return { apply: false, reason: 'disabled' };
    if (!(orca.tfsProjects || []).length) return { apply: false, reason: 'no-link' };
    if (query && query.range === 'orca') return { apply: true, reason: 'follow' };
    return { apply: true, reason: 'switch-to-orca' };
  }

  /** 選取摘要：未選取／部分／全部要能清楚區分 */
  function summarizeSelection(selected, { total = 0, emptyText = '未限制', allText = '', maxNames = 2 } = {}) {
    const list = (selected || []).filter(Boolean);
    if (list.length === 0) return { text: emptyText, state: 'none' };
    if (total > 1 && list.length >= total && allText) return { text: allText.replace('{n}', String(total)), state: 'all' };
    if (list.length <= maxNames) return { text: list.join('、'), state: 'some' };
    return { text: `${list.slice(0, maxNames - 1).join('、')} 等 ${list.length} 項`, state: 'some' };
  }

  /** 搜尋字是否為精確工項編號（#123 或 123） */
  function parseExactId(text) {
    const m = String(text || '').trim().match(/^#\s*(\d{1,9})$|^(\d{1,9})$/);
    if (!m) return null;
    const n = Number(m[1] || m[2]);
    return Number.isInteger(n) && n > 0 ? n : null;
  }

  /** 查詢條件的比對鍵，用來避免條件沒變卻重複查詢 */
  function queryKey(input) {
    const q = input || {};
    const sorted = (a) => (a ? [...a].map(String).sort() : null);
    const range = (r) => (r ? `${r.preset}|${r.from || ''}|${r.to || ''}` : '');
    return JSON.stringify({
      p: q.projects === null || q.projects === undefined ? null : sorted(q.projects),
      t: sorted(q.types || []),
      m: q.stateMode || 'open',
      s: sorted(q.states || []),
      a: peopleSelKey(q.assignees),
      c: peopleSelKey(q.creators),
      pr: sorted(q.priorities || []),
      it: sorted(q.iterations || []),
      ar: sorted(q.areas || []),
      tg: sorted((q.tags || []).map((x) => String(x).toLowerCase())),
      tm: (q.tags || []).length ? q.tagMode || 'any' : '',
      cd: range(q.created),
      ch: range(q.changed),
      o: q.sort ? `${q.sort.field}:${q.sort.dir}` : '',
      q: String(q.search || '').trim()
    });
  }

  /** 最近選過的人員：新的放最前面、依帳號去重 */
  function pushRecentPerson(list, person) {
    const pp = normalizePerson(person);
    const arr = (Array.isArray(list) ? list : []).filter((x) => personKey(x) !== personKey(pp));
    return pp ? [pp, ...arr].slice(0, MAX_RECENT_PEOPLE) : arr.slice(0, MAX_RECENT_PEOPLE);
  }

  /**
   * 搜尋輸入排程：debounce，並在中文 IME 組字期間不送出查詢。
   * timers 可替換，方便測試。
   */
  function createSearchScheduler({ delay = 350, run, timers } = {}) {
    const t = timers || { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id) };
    let timer = null;
    let composing = false;
    let pendingText = null;
    const cancel = () => {
      if (timer !== null) t.clear(timer);
      timer = null;
    };
    const fire = () => {
      timer = null;
      if (composing || pendingText === null) return;
      const text = pendingText;
      pendingText = null;
      run(text);
    };
    return {
      get composing() { return composing; },
      input(text, isComposing = false) {
        pendingText = String(text ?? '');
        if (composing || isComposing) return; // 組字中：等 compositionend
        cancel();
        timer = t.set(fire, delay);
      },
      compositionStart() {
        composing = true;
        cancel();
      },
      compositionEnd(text) {
        composing = false;
        pendingText = String(text ?? '');
        cancel();
        timer = t.set(fire, delay);
      },
      // Enter：立即查詢（組字中按 Enter 是選字，不查詢）
      flush(text, isComposing = false) {
        if (composing || isComposing) return false;
        cancel();
        pendingText = null;
        run(String(text ?? ''));
        return true;
      },
      cancel() {
        cancel();
        pendingText = null;
      }
    };
  }

  /** 依排序欄位比較兩筆工項（相同值時以編號排序，結果穩定） */
  function compareItems(a, b, sort) {
    const s = normalizeSort(sort);
    const dir = s.dir === 'asc' ? 1 : -1;
    const val = (it) => {
      switch (s.field) {
        case 'created': return Date.parse(it.createdDate) || 0;
        case 'id': return Number(it.id) || 0;
        case 'priority': return it.priority === null || it.priority === undefined || it.priority === '' ? null : Number(it.priority);
        case 'title': return String(it.title || '');
        default: return Date.parse(it.changedDate) || 0;
      }
    };
    const va = val(a);
    const vb = val(b);
    let c = 0;
    if (va === null && vb !== null) return 1; // 沒有值的排最後
    if (vb === null && va !== null) return -1;
    if (va !== null && vb !== null) {
      c = typeof va === 'string' ? va.localeCompare(vb, 'zh-Hant') : va - vb;
    }
    if (c !== 0) return c * dir;
    return ((Number(a.id) || 0) - (Number(b.id) || 0)) * dir;
  }

  // 狀態分成幾種語意色調；只影響狀態圓點顏色，文字仍是 TFS 原本的狀態名稱
  const STATE_TONES = [
    ['new', /^(新增|new|已提議|proposed|to ?do|待辦|design|設計)$/i],
    ['active', /^(作用中|active|committed|已認可|in ?progress|進行中|doing|開發中|approved|已核准|open)$/i],
    ['resolved', /^(已解決|resolved|ready|待驗證|testing|測試中|review|審查中)$/i],
    ['blocked', /^(blocked|已封鎖|暫停|on ?hold|擱置)$/i]
  ];
  function stateTone(state) {
    const s = String(state || '').trim();
    for (const [tone, re] of STATE_TONES) if (re.test(s)) return tone;
    return 'other';
  }

  function toDate(value) {
    if (!value) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  const pad = (n) => String(n).padStart(2, '0');

  /** 例如 2026/12/10 14:05（本機時區） */
  function formatDateTime(value) {
    const d = toDate(value);
    if (!d) return '';
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /** 相對時間：剛剛、5 分鐘前、3 小時前、2 天前；超過 30 天顯示日期 */
  function relativeTime(value, now) {
    const d = toDate(value);
    if (!d) return '';
    const ref = now && typeof now.getTime === 'function' ? now.getTime() : Number.isFinite(now) ? now : Date.now();
    const diff = Math.max(0, ref - d.getTime());
    const min = Math.floor(diff / 60000);
    if (min < 1) return '剛剛';
    if (min < 60) return `${min} 分鐘前`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr} 小時前`;
    const day = Math.floor(hr / 24);
    if (day <= 30) return `${day} 天前`;
    return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  }

  /** Iteration 只取最後一段（例如 MyProject\Sprint 3 → Sprint 3） */
  function shortIteration(path) {
    const s = String(path || '').trim();
    if (!s) return '';
    const parts = s.split('\\').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : s;
  }

  /**
   * 目前條件和「預設查詢條件」不同的項目，用來顯示清除篩選。
   * @returns {string[]} 不同的條件名稱
   */
  function changedFilters(current, defaults) {
    const out = [];
    const c = current || {};
    const d = defaults || {};
    const set = (a) => [...(a || [])].sort().join('\u0000');
    // 專案範圍：第二階段以 range + projects 表示；也相容第一階段的單一 project
    const proj = (x) => (x.range ? `${x.range}|${x.range === 'manual' ? set(x.projects) : ''}` : (x.project || '__ALL__'));
    if (proj(c) !== proj(d)) out.push('project');
    // 指派對象：多選格式；也相容第一階段的 scope
    const who = (x) => (x.assignees ? peopleSelKey(x.assignees) : x.scope === 'all' ? '' : x.scope === 'unassigned' ? 'none|' : 'me|');
    if (who(c) !== who(d)) out.push('scope');
    if ((c.type || 'All') !== (d.type || 'All') || set(c.types) !== set(d.types)) out.push('type');
    if (set(c.states) !== set(d.states) || (c.stateMode || 'open') !== (d.stateMode || 'open')) out.push('states');
    const adv = (x) => JSON.stringify([peopleSelKey(x.creators), set((x.priorities || []).map(String)), set(x.iterations), set(x.areas),
      set(x.tags), (x.tags || []).length ? x.tagMode || 'any' : '', x.created || null, x.changed || null]);
    if (adv(c) !== adv(d)) out.push('advanced');
    if (String(c.search || '').trim() !== String(d.search || '').trim()) out.push('search');
    return out;
  }

  const api = {
    LIST_LAYOUTS,
    collectionKey,
    normalizeProjectTabs,
    rememberProjectTab,
    buildProjectTabs,
    resolveActiveTab,
    matchProjectTab,
    PALETTE_SIZE,
    PREFS_VERSION,
    hashString,
    assignProjectColors,
    COLOR_MODES,
    COLOR_HUES,
    normalizePrefs,
    stateTone,
    formatDateTime,
    relativeTime,
    shortIteration,
    changedFilters,
    SORT_FIELDS,
    normalizeSort,
    normalizeQuery,
    normalizePerson,
    normalizePeople,
    personKey,
    summarizePeople,
    pushRecentPerson,
    advancedActive,
    DATE_PRESETS,
    PRIORITIES,
    normalizeDateRange,
    dateRangeText,
    toggleFavorite,
    pushRecent,
    removeRecent,
    orderProjects,
    resolveProjects,
    startupRange,
    autoLinkDecision,
    summarizeSelection,
    parseExactId,
    queryKey,
    createSearchScheduler,
    compareItems,
    effectiveProjectOrder,
    reorderVisible,
    moveInOrder,
    sortByOrder,
    formatBytes,
    normalizeSectionState
  };
  root.TfsUi = api;
})(typeof window !== 'undefined' ? window : globalThis);

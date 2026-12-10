// 面板的純邏輯工具（不碰 DOM），讓 panel.js 與 node 測試共用。
// 以一般 <script> 載入，掛在 window.TfsUi；測試時在 vm 中執行並讀取 globalThis.TfsUi。
(function (root) {
  'use strict';

  const PALETTE_SIZE = 8;
  const PREFS_VERSION = 1;
  const VIEW_MODES = ['compact', 'detailed'];
  const MAX_COLLAPSED = 500;
  const MAX_COLORS = 1000;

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

  /** 從儲存讀回的偏好設定：不認得或格式錯誤的欄位都回到預設值。 */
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
      projectColors
    };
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
    if ((c.project || '__ALL__') !== (d.project || '__ALL__')) out.push('project');
    if ((c.scope || 'mine') !== (d.scope || 'mine')) out.push('scope');
    if ((c.type || 'All') !== (d.type || 'All')) out.push('type');
    const cs = [...(c.states || [])].sort().join('\u0000');
    const ds = [...(d.states || [])].sort().join('\u0000');
    if (cs !== ds) out.push('states');
    if (String(c.search || '').trim() !== String(d.search || '').trim()) out.push('search');
    return out;
  }

  const api = {
    PALETTE_SIZE,
    PREFS_VERSION,
    hashString,
    assignProjectColors,
    normalizePrefs,
    stateTone,
    formatDateTime,
    relativeTime,
    shortIteration,
    changedFilters
  };
  root.TfsUi = api;
})(typeof window !== 'undefined' ? window : globalThis);

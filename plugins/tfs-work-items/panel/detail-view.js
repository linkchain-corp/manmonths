// 工項詳情的內容區（掛在 window.TfsDetail）。v1.7.1 起改為頁籤式：描述／討論／附件／連結／其他。
//
// - 頁籤資料依工項分開保存（同一工項切換頁籤、或在瀏覽路徑中返回時重複使用，不重複呼叫 API）；
//   工項的 rev 或修改時間改變（背景更新、重新整理）時，討論與關聯工項標示為過期，在頁籤開啟時於背景重新取得。
// - 每個頁籤各自有載入中、錯誤與重試狀態；請求帶有序號，快速切換工項或頁籤時舊請求的結果不會覆蓋新資料。
// - 切換到不同工項時回到「描述」頁籤；同一工項重新繪製（背景更新、主題切換）時保留目前頁籤與各頁籤的捲動位置。
// - HTML 一律經 TfsRich（DOMPurify 白名單）清理後以 DOM 節點加入，不把原始 HTML 放進 innerHTML。
// - 圖片延遲載入（接近可視範圍才下載，同時最多 3 張），失敗可重試；外部圖片不自動載入；隱藏頁籤內的圖片不下載。
// - 附件只在使用者操作時下載；以 Orca 的儲存對話框存檔（同名檔案由系統對話框詢問是否取代，不會無聲覆蓋）。
(function (root) {
  'use strict';

  const TABS = [
    { key: 'desc', label: '描述', icon: 'item' },
    { key: 'comments', label: '討論', icon: 'comment' },
    { key: 'attachments', label: '附件', icon: 'attach' },
    { key: 'links', label: '連結', icon: 'link' },
    { key: 'other', label: '其他', icon: 'info' }
  ];
  const TAB_KEYS = TABS.map((t) => t.key);
  const TEXT_PREVIEW_MAX = 1024 * 1024;
  const STORE_MAX = 40;          // 記憶體中保留頁籤資料的工項數
  const LEGACY_MAX_PAGES = 10;   // 舊版留言 API／歷程：最多讀取的頁數
  const KIND_ICON = { image: 'image', pdf: 'pdf', text: 'file-text', archive: 'archive', doc: 'file-text', sheet: 'file', slide: 'file', media: 'file', file: 'file' };

  function create(d) {
    const { icon, el, request, media, viewer } = d;
    const scroller = d.scroller;   // 頁籤內容的捲動區（#detail-body）
    let state = null;              // 目前顯示的工項：{ id, item, mode, root, observer, sigs, built, scroll, sig }
    let imgQueue = [];
    let imgActive = 0;
    let activeTab = 'desc';
    const store = new Map();       // 工項編號 → { revKey, comments, related }（頁籤資料，依工項隔離）
    const tabs = {};

    // ------------------------------------------------------------ 頁籤列
    function setupTabs() {
      const list = d.tabsEl;
      list.setAttribute('role', 'tablist');
      list.setAttribute('aria-label', '工項內容');
      for (const t of TABS) {
        const panel = d.panels[t.key];
        const body = panel.querySelector('.dpanel-body') || panel;
        const btn = el('button', 'dtab');
        btn.type = 'button';
        btn.id = `dtab-${t.key}`;
        btn.dataset.tab = t.key;
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-controls', panel.id);
        btn.appendChild(icon(t.icon));
        btn.appendChild(el('span', 'dtab-label', t.label));
        const count = el('span', 'dtab-count hidden');
        btn.appendChild(count);
        btn.addEventListener('click', () => showTab(t.key));
        list.appendChild(btn);
        panel.setAttribute('role', 'tabpanel');
        panel.setAttribute('aria-labelledby', btn.id);
        panel.tabIndex = -1;
        tabs[t.key] = { btn, count, panel, body };
      }
      list.addEventListener('keydown', (e) => {
        const i = TAB_KEYS.indexOf(activeTab);
        let next = -1;
        if (e.key === 'ArrowRight') next = (i + 1) % TAB_KEYS.length;
        else if (e.key === 'ArrowLeft') next = (i - 1 + TAB_KEYS.length) % TAB_KEYS.length;
        else if (e.key === 'Home') next = 0;
        else if (e.key === 'End') next = TAB_KEYS.length - 1;
        if (next < 0) return;
        e.preventDefault();
        showTab(TAB_KEYS[next]);
        tabs[TAB_KEYS[next]].btn.focus();
      });
      applyTabUi();
    }

    function setCount(key, n, { title = '' } = {}) {
      const c = tabs[key].count;
      const known = Number.isFinite(n);
      c.textContent = known ? String(n) : '';
      c.classList.toggle('hidden', !known);
      c.classList.toggle('is-zero', known && n === 0);
      const t = TABS.find((x) => x.key === key);
      tabs[key].btn.title = known ? `${t.label}（${n}）${title ? `：${title}` : ''}` : t.label;
    }

    function updateCounts() {
      const item = state && state.mode === 'item' ? state.item : null;
      if (!item) { for (const k of ['comments', 'attachments', 'links']) setCount(k, NaN); return; }
      setCount('attachments', (item.attachments || []).length);
      setCount('links', linkTotal(item));
      setCount('comments', commentCountOf(item));
    }

    function linkTotal(item) {
      return (item.relations || []).reduce((n, g) => n + g.ids.length, 0) + (item.links || []).length + (item.artifacts || []).reduce((n, a) => n + a.count, 0);
    }

    /**
     * 討論數量：工項欄位 System.CommentCount 與留言 API 的 totalCount 取較大者（兩者不一致時不可顯示較少的數量，
     * 內容也會顯示「數量不一致」的警告而不是「沒有討論」）；兩者都還沒有時不顯示（不顯示錯誤的 0）。
     */
    function expectedComments(item) {
      const c = entryOf(item.id).comments;
      const known = [];
      if (Number.isFinite(item.commentCount)) known.push(item.commentCount);
      if (c.status === 'done' || c.items.length) {
        if ((c.source === 'comments' || c.source === 'legacy') && Number.isFinite(c.totalCount)) known.push(c.totalCount);
        else if (!c.next) known.push(c.items.length);
      }
      return known.length ? Math.max(...known) : NaN;
    }
    const commentCountOf = expectedComments;

    function applyTabUi() {
      for (const t of TABS) {
        const on = t.key === activeTab;
        const { btn, panel } = tabs[t.key];
        btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-selected', String(on));
        btn.tabIndex = on ? 0 : -1;
        panel.hidden = !on;
      }
    }

    /** 切換頁籤：不重新載入工項；只有該頁籤第一次開啟（或資料過期）時才載入它自己的資料 */
    function showTab(key, { keepScroll = false } = {}) {
      if (!tabs[key]) return;
      const prev = activeTab;
      if (state && prev !== key) state.scroll[prev] = scroller.scrollTop;
      activeTab = key;
      applyTabUi();
      ensurePanel(key);
      if (!keepScroll) scroller.scrollTop = state ? state.scroll[key] || 0 : 0;
      if (prev !== key) {
        const p = tabs[key].panel;
        p.classList.remove('is-entering');
        void p.offsetWidth; // 重新觸發淡入
        p.classList.add('is-entering');
        tabs[key].btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      if (d.onTabChange) d.onTabChange(key);
    }

    function ensurePanel(key) {
      if (!state || state.mode !== 'item') return;
      if (!state.built[key]) buildPanel(key);
      if (key === 'comments') {
        const c = entryOf(state.id).comments;
        if (c.status === 'idle' || (c.stale && c.status !== 'loading')) loadComments(state.item);
      }
      if (key === 'links') {
        const r = entryOf(state.id).related;
        if ((r.status === 'idle' || (r.stale && r.status !== 'loading')) && (state.item.relations || []).length) loadRelated(state.item);
      }
      observeImages(tabs[key].body);
    }

    function buildPanel(key, { keepScroll = true } = {}) {
      const { body } = tabs[key];
      const top = scroller.scrollTop;
      body.textContent = '';
      try {
        ({ desc: descPanel, comments: commentsPanel, attachments: attachmentsPanel, links: linksPanel, other: otherPanel })[key](body, state.item);
      } catch (e) {
        body.appendChild(note(`此頁籤無法顯示：${e.message || e}`, 'is-error'));
      }
      state.built[key] = true;
      if (key === activeTab) {
        observeImages(body);
        if (keepScroll) scroller.scrollTop = top;
      }
    }

    // ------------------------------------------------------------ 依工項隔離的頁籤資料
    function entryOf(id) {
      let e = store.get(id);
      if (e) { store.delete(id); store.set(id, e); return e; }
      e = {
        revKey: '',
        comments: { status: 'idle', stale: false, items: [], source: '', apiVersion: '', next: null, totalCount: null, note: '', error: '', token: 0, loadingMore: false, order: '' },
        related: { status: 'idle', stale: false, found: new Map(), missing: new Set(), error: '', token: 0 }
      };
      store.set(id, e);
      while (store.size > STORE_MAX) store.delete(store.keys().next().value);
      return e;
    }

    // ------------------------------------------------------------ 共用小元件
    function note(text, cls = '') {
      return el('div', `dnote${cls ? ` ${cls}` : ''}`, text);
    }

    function emptyState(iconName, text, sub = '') {
      const box = el('div', 'dempty');
      const ic = el('span', 'dempty-icon');
      ic.appendChild(icon(iconName));
      box.appendChild(ic);
      box.appendChild(el('div', 'dempty-text', text));
      if (sub) box.appendChild(el('div', 'dempty-sub', sub));
      return box;
    }

    function retryRow(msg, onRetry, { label = '重新載入', extra } = {}) {
      const box = el('div', 'dnote is-error dstate');
      box.setAttribute('role', 'alert');
      box.appendChild(icon('alert'));
      box.appendChild(el('span', 'dstate-text', msg));
      const actions = el('span', 'dstate-actions');
      const b = el('button', 'btn btn-sm', label);
      b.type = 'button';
      b.addEventListener('click', onRetry);
      actions.appendChild(b);
      if (extra) actions.appendChild(extra);
      box.appendChild(actions);
      return box;
    }

    function loadingRow(text) {
      const n = note(text, 'is-loading');
      n.setAttribute('role', 'status');
      return n;
    }

    /** 錯誤訊息分類（權限不足、網路、逾時、伺服器錯誤），讓使用者知道原因 */
    function errorText(prefix, e) {
      const msg = String((e && e.message) || e || '未知錯誤');
      let why = '';
      if (/HTTP 401|驗證失敗/.test(msg)) why = '驗證失敗';
      else if (/HTTP 403|權限/.test(msg)) why = '權限不足';
      else if (/逾時|timeout/i.test(msg)) why = '連線逾時';
      else if (/HTTP 5\d\d/.test(msg)) why = 'TFS 伺服器錯誤';
      else if (/無法連線|ECONN|網路|socket|network/i.test(msg)) why = '網路錯誤';
      return `${prefix}${why ? `（${why}）` : ''}：${msg}`;
    }

    // ------------------------------------------------------------ 圖片（延遲載入、重試、預覽）
    function pumpImages() {
      while (imgActive < 3 && imgQueue.length) {
        const job = imgQueue.shift();
        imgActive++;
        job().finally(() => { imgActive--; pumpImages(); });
      }
    }

    function loadBox(box, force = false) {
      const my = state;
      const img = box.querySelector('img.rt-img');
      const src = box.dataset.src;
      box.classList.remove('is-error');
      box.classList.add('is-loading');
      box.querySelector('.rt-imgerr')?.remove();
      return media.loadImage(src, { name: box.dataset.name || '', force }).then((entry) => {
        if (state !== my) return;
        img.onload = () => {
          box.classList.remove('is-loading');
          box.classList.add('is-loaded');
          if (!box.style.aspectRatio && img.naturalWidth) box.style.aspectRatio = `${img.naturalWidth} / ${img.naturalHeight}`;
        };
        img.onerror = () => failBox(box, '圖片格式無法顯示');
        img.src = entry.url;
      }).catch((e) => { if (state === my) failBox(box, e && e.message ? e.message : '無法載入圖片'); });
    }

    function failBox(box, msg) {
      box.classList.remove('is-loading', 'is-loaded');
      box.classList.add('is-error');
      box.querySelector('.rt-imgerr')?.remove();
      const err = el('span', 'rt-imgerr');
      err.appendChild(icon('alert'));
      const t = el('span', 'rt-imgerr-text', msg);
      t.title = msg;
      err.appendChild(t);
      const b = el('button', 'btn btn-sm', '重試');
      b.type = 'button';
      b.addEventListener('click', (e) => { e.stopPropagation(); imgQueue.push(() => loadBox(box, true)); pumpImages(); });
      err.appendChild(b);
      box.appendChild(err);
    }

    function prepareBoxes(container) {
      for (const box of container.querySelectorAll('.rt-imgbox')) {
        if (box.dataset.ready) continue;
        box.dataset.ready = '1';
        const kind = box.dataset.kind;
        const img = box.querySelector('img.rt-img');
        if (kind === 'data') {
          img.onload = () => { box.classList.add('is-loaded'); };
          img.onerror = () => failBox(box, '內嵌圖片無法顯示');
          img.src = box.dataset.src;
          box.dataset.state = 'done';
        } else if (kind === 'external') {
          // 外部圖片：不自動載入（避免追蹤與洩漏），改為提示與「在瀏覽器開啟」
          let host = '';
          try { host = new URL(box.dataset.src).host; } catch { /* ignore */ }
          const ph = el('span', 'rt-ext');
          ph.appendChild(icon('image'));
          ph.appendChild(el('span', 'rt-ext-text', `外部圖片未自動載入${host ? `（${host}）` : ''}`));
          const b = el('button', 'btn btn-sm', '在瀏覽器開啟');
          b.type = 'button';
          b.title = box.dataset.src;
          b.addEventListener('click', (e) => { e.stopPropagation(); d.openExternal(box.dataset.src); });
          ph.appendChild(b);
          img.remove();
          box.appendChild(ph);
          box.dataset.state = 'done';
        } else {
          box.tabIndex = 0;
          box.setAttribute('role', 'button');
          box.setAttribute('aria-label', `預覽圖片${box.dataset.name ? `：${box.dataset.name}` : ''}`);
        }
        if (kind !== 'external') {
          box.addEventListener('click', () => { if (box.classList.contains('is-loaded')) openViewerAt(box); });
          box.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && box.classList.contains('is-loaded')) { e.preventDefault(); openViewerAt(box); } });
        }
      }
    }

    function observeImages(container) {
      if (!state) return;
      prepareBoxes(container);
      for (const box of container.querySelectorAll('.rt-imgbox.is-tfs')) {
        if (box.dataset.state) continue;
        if (box.closest('[hidden]')) continue; // 收合區塊內的圖片：展開時才處理
        box.dataset.state = 'watch';
        state.observer.observe(box);
      }
    }

    function viewerItems() {
      const list = [];
      if (!state) return list;
      for (const box of state.root.querySelectorAll('.rt-imgbox.is-tfs, .rt-imgbox.is-data')) {
        if (box.closest('[hidden]')) continue;
        list.push(imageItemFromBox(box));
      }
      return list;
    }

    function imageItemFromBox(box) {
      const kind = box.dataset.kind;
      const src = box.dataset.src;
      const name = box.dataset.name || box.querySelector('img')?.alt || '圖片';
      if (kind === 'data') {
        return { box, name: name || '內嵌圖片', webUrl: '', load: async () => src, download: async () => d.saveBlob(await media.dataUrlToBlob(src), guessImageName(name, src)) };
      }
      return {
        box,
        name,
        webUrl: src,
        load: async () => (await media.loadImage(src, { name })).url,
        retry: () => media.loadImage(src, { name, force: true }).catch(() => {}),
        download: async () => { const e = await media.loadImage(src, { name }); return d.saveBlob(e.blob, e.name || name || 'image'); }
      };
    }

    function guessImageName(name, src) {
      if (name && /\.\w{2,5}$/.test(name)) return name;
      const m = /^data:image\/(\w+)/i.exec(src || '');
      const ext = m ? (m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase()) : 'png';
      return `${(name || 'image').replace(/[^\w一-鿿-]+/g, '_')}.${ext}`;
    }

    function openViewerAt(box) {
      const items = viewerItems();
      const idx = Math.max(0, items.findIndex((i) => i.box === box));
      viewer.open(items, idx);
    }

    // ------------------------------------------------------------ 安全的 HTML 欄位
    function richBlock(html, { truncated } = {}) {
      const wrap = el('div', 'rt');
      try {
        wrap.appendChild(root.TfsRich.render(html, { base: d.getBase(), theme: d.getTheme() }));
      } catch (e) {
        wrap.appendChild(note(`內容無法顯示：${e.message || e}`, 'is-error'));
      }
      if (truncated) wrap.appendChild(note('內容過長，只顯示前段；完整內容請在瀏覽器開啟原始工項。', 'is-warn'));
      return wrap;
    }

    function onRichActivate(e) {
      const a = e.target.closest && e.target.closest('.rt-link');
      if (!a || !state || !state.root.contains(a)) return;
      if (e.type === 'keydown' && e.key !== 'Enter') return;
      e.preventDefault();
      const wi = Number(a.getAttribute('data-rt-wi'));
      if (wi > 0) { d.openWorkItem(wi); return; }
      const href = a.getAttribute('data-rt-href');
      if (href) d.openExternal(href);
    }

    // ------------------------------------------------------------ 附件
    function attachmentsPanel(body, item) {
      const atts = item.attachments || [];
      if (!atts.length) { body.appendChild(emptyState('attach', '這筆工項沒有附件')); return; }
      const selected = new Set();
      const bar = el('div', 'dpanel-bar');
      const summary = el('span', 'dpanel-summary', `共 ${atts.length} 個附件`);
      const imgCount = atts.filter((a) => a.valid && a.kind === 'image').length;
      if (imgCount) summary.textContent += `（圖片 ${imgCount}）`;
      bar.appendChild(summary);
      const tools = el('span', 'att-tools');
      const selLabel = el('label', 'att-selall');
      const selAll = el('input');
      selAll.type = 'checkbox';
      selAll.className = 'att-check';
      selAll.setAttribute('aria-label', '全選附件');
      selLabel.append(selAll, el('span', '', '全選'));
      const batchBtn = el('button', 'btn btn-sm att-batch');
      batchBtn.type = 'button';
      batchBtn.appendChild(icon('download'));
      const batchLabel = el('span', '', '下載所選');
      batchBtn.appendChild(batchLabel);
      batchBtn.disabled = true;
      if (atts.filter((a) => a.valid).length > 1) tools.append(selLabel, batchBtn);
      bar.appendChild(tools);
      body.appendChild(bar);

      const list = el('ul', 'att-list');
      const rows = [];
      const refresh = () => {
        const n = selected.size;
        batchLabel.textContent = n > 1 ? `下載所選（${n}）為 ZIP` : n === 1 ? '下載所選（1）' : '下載所選';
        batchBtn.disabled = n === 0;
        const valid = rows.filter((r) => r.att.valid).length;
        selAll.checked = n > 0 && n === valid;
        selAll.indeterminate = n > 0 && n < valid;
      };
      atts.forEach((att, i) => {
        const r = attachmentRow(att, i, atts, (on) => { if (on) selected.add(i); else selected.delete(i); refresh(); });
        rows.push(r);
        list.appendChild(r.li);
      });
      selAll.addEventListener('change', () => {
        selected.clear();
        for (const r of rows) {
          if (!r.att.valid) continue;
          r.check.checked = selAll.checked;
          if (selAll.checked) selected.add(r.index);
        }
        refresh();
      });
      batchBtn.addEventListener('click', () => batchDownload(atts, [...selected].sort((a, b) => a - b), rows, batchBtn, item));
      body.appendChild(list);
    }

    function attachmentRow(att, index, all, onSelect) {
      const li = el('li', `att${att.valid ? '' : ' is-invalid'}`);
      const check = el('input');
      check.type = 'checkbox';
      check.className = 'att-check';
      check.setAttribute('aria-label', `選取 ${att.name}`);
      check.disabled = !att.valid;
      check.addEventListener('change', () => onSelect(check.checked));
      const ic = el('span', `att-icon k-${att.kind || 'file'}`);
      ic.appendChild(icon(KIND_ICON[att.kind] || 'file'));
      const main = el('div', 'att-main');
      const name = el('div', 'att-name', att.name);
      if (att.valid && att.kind === 'image') { name.classList.add('is-previewable'); name.addEventListener('click', () => previewImageAttachment(att, all)); }
      name.title = att.comment ? `${att.name}\n${att.comment}` : att.name;
      const meta = el('div', 'att-meta');
      const parts = [];
      if (att.size) parts.push(d.formatBytes(att.size));
      if (att.date) parts.push(d.formatDateTime(att.date));
      meta.textContent = parts.join(' · ');
      if (!att.valid) meta.textContent = '附件網址不在目前的 TFS Collection 下，已停用下載';
      const status = el('div', 'att-status hidden');
      main.append(name, meta, status);
      const actions = el('div', 'att-actions');
      const row = { li, check, att, index, status, setStatus };

      const preview = el('button', 'btn btn-icon btn-sm att-preview');
      preview.type = 'button';
      if (att.kind === 'image' || att.kind === 'text') {
        preview.appendChild(icon(att.kind === 'image' ? 'zoom-in' : 'eye'));
        preview.title = att.kind === 'image' ? '預覽圖片' : '預覽文字內容（1 MB 以內）';
        preview.addEventListener('click', () => (att.kind === 'image' ? previewImageAttachment(att, all) : previewText(att, row)));
      } else {
        preview.appendChild(icon('open'));
        preview.title = att.kind === 'pdf' ? 'Orca 外掛面板無法內嵌 PDF，改在瀏覽器開啟' : '在瀏覽器開啟（無法在外掛內預覽此類型）';
        preview.addEventListener('click', () => d.openExternal(att.webUrl));
      }
      preview.setAttribute('aria-label', preview.title);
      preview.disabled = !att.valid || (!att.webUrl && att.kind !== 'image' && att.kind !== 'text');
      const dl = el('button', 'btn btn-icon btn-sm att-dl');
      dl.type = 'button';
      dl.appendChild(icon('download'));
      dl.title = `下載 ${att.name}`;
      dl.setAttribute('aria-label', dl.title);
      dl.disabled = !att.valid;
      dl.addEventListener('click', () => downloadOne(att, row, dl));
      actions.append(preview, dl);
      li.append(check, ic, main, actions);

      function setStatus(text, kind = '', retry) {
        status.textContent = '';
        status.className = `att-status${kind ? ` is-${kind}` : ''}`;
        if (!text) { status.classList.add('hidden'); return; }
        status.appendChild(el('span', '', text));
        if (retry) {
          const b = el('button', 'btn btn-sm', retry.label || '重試');
          b.type = 'button';
          b.addEventListener('click', retry.onClick);
          status.appendChild(b);
        }
      }
      return row;
    }

    function progressText(p, total) {
      if (p.phase === 'transfer') return `傳送中 ${total ? Math.min(100, Math.round((p.received / total) * 100)) : 0}%`;
      if (p.total) return `下載中 ${Math.min(100, Math.round((p.received / p.total) * 100))}%（${d.formatBytes(p.received)} / ${d.formatBytes(p.total)}）`;
      return p.received ? `下載中（${d.formatBytes(p.received)}）` : '下載中…';
    }

    async function downloadOne(att, row, btn) {
      const my = state;
      btn.disabled = true;
      row.setStatus('準備下載…', 'busy');
      try {
        const blob = await media.downloadFile(att, { onProgress: (p) => { if (state === my) row.setStatus(progressText(p, att.size || p.total), 'busy'); } });
        if (state !== my) return;
        await saveWithRetry(blob, att.name, row);
      } catch (e) {
        if (state !== my) return;
        row.setStatus(`下載失敗：${e.message || e}`, 'error', { onClick: () => downloadOne(att, row, btn) });
      } finally {
        btn.disabled = !att.valid;
      }
    }

    // 下載完成後開啟儲存對話框。若 Orca 判定「使用者操作」已過期，改顯示「儲存」按鈕讓使用者再按一次
    async function saveWithRetry(blob, name, row) {
      try {
        const st = await d.saveBlob(blob, name);
        row.setStatus(st === 'cancelled' ? '已取消儲存' : '已儲存', st === 'cancelled' ? '' : 'ok');
        if (st !== 'cancelled') setTimeout(() => { if (row.status.classList.contains('is-ok')) row.setStatus(''); }, 4000);
      } catch (e) {
        if (e && e.needsGesture) {
          row.setStatus(`已下載 ${d.formatBytes(blob.size)}，請按「儲存」選擇存放位置`, 'busy', { label: '儲存', onClick: () => saveWithRetry(blob, name, row) });
          return;
        }
        row.setStatus(e.message || String(e), 'error');
      }
    }

    async function batchDownload(atts, indices, rows, btn, item) {
      if (!indices.length) return;
      if (indices.length === 1) { const r = rows[indices[0]]; downloadOne(r.att, r, r.li.querySelector('.att-dl')); return; }
      const my = state;
      btn.disabled = true;
      const files = indices.map((i) => atts[i]);
      const status = rows[indices[0]];
      const setAll = (text, kind, retry) => { for (const i of indices) rows[i].setStatus(text, kind, retry); };
      setAll('排入批次下載…', 'busy');
      const zipName = `${item.type || 'WorkItem'}-${item.id}-附件.zip`;
      try {
        const res = await media.downloadZip(files, zipName, {
          onProgress: (p) => {
            if (state !== my) return;
            (p.files || []).forEach((f, k) => {
              const r = rows[indices[k]];
              if (!r) return;
              if (f.state === 'done') r.setStatus('已取得', 'ok');
              else if (f.state === 'error') r.setStatus(`失敗：${f.error || ''}`, 'error');
              else r.setStatus(f.received ? `下載中（${d.formatBytes(f.received)}）` : '等待中…', 'busy');
            });
          }
        });
        if (state !== my) return;
        const failed = (res.files || []).filter((f) => f.state === 'error').length;
        (res.files || []).forEach((f, k) => {
          const r = rows[indices[k]];
          if (f.state === 'error') r.setStatus(`未包含在 ZIP：${f.error || '下載失敗'}`, 'error', { onClick: () => downloadOne(r.att, r, r.li.querySelector('.att-dl')) });
          else r.setStatus(res.names[k] && res.names[k] !== r.att.name ? `已加入 ZIP（檔名：${res.names[k]}）` : '已加入 ZIP', 'ok');
        });
        await saveWithRetry(res.blob, zipName, status);
        if (failed) d.showBanner(`${failed} 個附件下載失敗，ZIP 只包含成功的檔案；可在失敗的附件按「重試」個別下載。`, 'warn');
      } catch (e) {
        if (state !== my) return;
        setAll(`批次下載失敗：${e.message || e}`, 'error', { onClick: () => batchDownload(atts, indices, rows, btn, item) });
      } finally {
        btn.disabled = false;
      }
    }

    function previewImageAttachment(att, all) {
      const imgs = all.filter((a) => a.valid && a.kind === 'image');
      const items = imgs.map((a) => ({
        name: a.name,
        webUrl: a.webUrl,
        load: async () => (await media.loadImage(a.url, { name: a.name })).url,
        retry: () => media.loadImage(a.url, { name: a.name, force: true }).catch(() => {}),
        download: async () => { const e = await media.loadImage(a.url, { name: a.name }); return d.saveBlob(e.blob, a.name); }
      }));
      viewer.open(items, Math.max(0, imgs.indexOf(att)));
    }

    async function previewText(att, row) {
      if (att.size && att.size > TEXT_PREVIEW_MAX) { row.setStatus('檔案超過 1 MB，請下載後查看', 'error'); return; }
      const my = state;
      row.setStatus('讀取中…', 'busy');
      try {
        const blob = await media.downloadFile(att, { onProgress: (p) => { if (state === my) row.setStatus(progressText(p, att.size || p.total), 'busy'); } });
        if (state !== my) return;
        if (blob.size > TEXT_PREVIEW_MAX) { row.setStatus('檔案超過 1 MB，請下載後查看', 'error'); return; }
        const buf = new Uint8Array(await blob.arrayBuffer());
        let text;
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { text = new TextDecoder('big5').decode(buf); }
        row.setStatus('');
        d.showText(att.name, text, () => saveWithRetry(blob, att.name, row));
      } catch (e) {
        if (state !== my) return;
        row.setStatus(`無法預覽：${e.message || e}`, 'error', { onClick: () => previewText(att, row) });
      }
    }

    // ------------------------------------------------------------ 描述
    function descPanel(body, item) {
      const rich = item.rich || [];
      if (!rich.length) { body.appendChild(emptyState('item', '這筆工項沒有描述內容', '說明、驗收條件、重現步驟等欄位都是空白的。')); return; }
      for (const r of rich) {
        const block = el('section', 'dblock');
        block.dataset.ref = r.ref;
        const h = el('h3', 'dblock-title');
        h.appendChild(icon(r.ref === 'Microsoft.VSTS.TCM.ReproSteps' ? 'bug' : 'item'));
        h.appendChild(el('span', '', r.name));
        block.appendChild(h);
        block.appendChild(richBlock(r.html, { truncated: r.truncated }));
        body.appendChild(block);
      }
    }

    // ------------------------------------------------------------ 討論（唯讀）
    const commentOrder = () => (d.getPrefs().commentOrder === 'asc' ? 'asc' : 'desc');

    /** 載入討論：more＝載入下一頁；source='updates'＝改從工項歷程讀取（留言 API 結果與數量不一致時由使用者選擇） */
    async function loadComments(item, { more = false, source = '' } = {}) {
      const id = item.id;
      const c = entryOf(id).comments;
      if (c.status === 'loading' || (more && c.loadingMore)) return;
      const token = ++c.token;
      if (more) c.loadingMore = true; else c.status = 'loading';
      c.error = '';
      refreshComments(id);
      try {
        const order = commentOrder();
        const base = { id, project: item.projectName, top: 50, order };
        let input = { ...base, ...(source === 'updates' ? { source: 'updates' } : {}) };
        if (more && c.next) {
          if (c.next.continuationToken) input = { ...base, source: 'comments', apiVersion: c.apiVersion, continuationToken: c.next.continuationToken };
          else if (c.next.fromRevision) input = { ...base, source: 'legacy', apiVersion: c.apiVersion, fromRevision: c.next.fromRevision };
          else if (c.next.skip !== undefined) input = { ...base, source: 'updates', skip: c.next.skip };
        }
        let res = await request('tfs.getComments', input);
        if (c.token !== token) return;
        let items = more ? c.items.concat(res.comments || []) : (res.comments || []);
        let next = res.next || null;
        // 舊版留言 API 與歷程沒有伺服器端排序：一次讀完（最多 10 頁）後在面板排序
        for (let pages = 1; next && (res.source === 'legacy' || res.source === 'updates') && pages < LEGACY_MAX_PAGES; pages++) {
          const nin = res.source === 'legacy'
            ? { ...base, source: 'legacy', apiVersion: res.apiVersion, fromRevision: next.fromRevision }
            : { ...base, source: 'updates', skip: next.skip };
          const r2 = await request('tfs.getComments', nin);
          if (c.token !== token) return;
          items = items.concat(r2.comments || []);
          next = r2.next || null;
        }
        Object.assign(c, {
          status: 'done', stale: false, items, next, order,
          source: res.source || '', apiVersion: res.apiVersion || '', note: res.note || '',
          totalCount: Number.isFinite(res.totalCount) ? res.totalCount : (more ? c.totalCount : null)
        });
      } catch (e) {
        if (c.token !== token) return;
        c.error = errorText(more ? '無法載入更多討論' : '無法載入討論', e);
        c.status = more || c.items.length ? 'done' : 'error';
      } finally {
        if (c.token === token) { c.loadingMore = false; refreshComments(id); }
      }
    }

    /** 討論資料改變：只有目前顯示的是同一筆工項時才重繪（其他工項的結果保存在 store，切回時使用） */
    function refreshComments(id) {
      if (!state || state.id !== id || state.mode !== 'item') return;
      updateCounts();
      if (state.built.comments || activeTab === 'comments') buildPanel('comments');
    }

    function commentsPanel(body, item) {
      const c = entryOf(item.id).comments;
      const expected = Number.isFinite(expectedComments(item)) ? expectedComments(item) : null;

      const bar = el('div', 'dpanel-bar');
      const summary = el('span', 'dpanel-summary');
      if (c.status === 'loading' && !c.items.length) summary.textContent = expected ? `共 ${expected} 則，載入中…` : '載入中…';
      else if (c.items.length) summary.textContent = expected && expected > c.items.length ? `已載入 ${c.items.length} / ${expected} 則` : `共 ${c.items.length} 則`;
      else summary.textContent = expected ? `共 ${expected} 則` : '';
      bar.appendChild(summary);
      const tools = el('span', 'dpanel-tools');
      const sortBtn = el('button', 'btn btn-ghost btn-xs cm-sort', commentOrder() === 'asc' ? '舊→新' : '新→舊');
      sortBtn.type = 'button';
      sortBtn.title = `目前排序：${commentOrder() === 'asc' ? '由舊到新' : '由新到舊'}；按一下切換`;
      sortBtn.disabled = c.status === 'loading';
      sortBtn.addEventListener('click', () => {
        const prefs = d.getPrefs();
        prefs.commentOrder = commentOrder() === 'asc' ? 'desc' : 'asc';
        d.savePrefs();
        // 已全部載入：在面板重新排序，不再呼叫 API；新版留言 API 還有下一頁時才重新向 TFS 讀取
        if (c.status === 'done' && !c.next) buildPanel('comments', { keepScroll: false });
        else loadComments(item);
      });
      const reload = el('button', 'btn btn-ghost btn-xs btn-icon cm-reload');
      reload.type = 'button';
      reload.appendChild(icon('refresh'));
      reload.title = '重新載入討論';
      reload.setAttribute('aria-label', reload.title);
      reload.disabled = c.status === 'loading';
      if (c.status === 'loading') reload.classList.add('is-loading');
      reload.addEventListener('click', () => loadComments(item));
      tools.append(sortBtn, reload);
      bar.appendChild(tools);
      body.appendChild(bar);

      if (c.note && c.items.length) body.appendChild(note(c.note, 'is-info cm-note'));

      if (c.status === 'loading' && !c.items.length) { body.appendChild(loadingRow('載入討論中…')); return; }
      if (c.status === 'error') { body.appendChild(retryRow(c.error, () => loadComments(item))); return; }
      if (c.status === 'idle') return;
      if (c.error) body.appendChild(retryRow(`${c.error}（目前顯示先前載入的內容）`, () => loadComments(item)));

      if (!c.items.length) {
        if (expected) {
          // TFS 回報有討論，但沒有取得內容：不可顯示成「沒有討論」
          const fallback = el('button', 'btn btn-sm', '改從工項歷程讀取');
          fallback.type = 'button';
          fallback.addEventListener('click', () => loadComments(item, { source: 'updates' }));
          const box = retryRow(`TFS 回報這筆工項有 ${expected} 則討論，但${c.source === 'updates' ? '工項歷程中' : '留言 API'}沒有回傳內容。可能是 TFS 版本或權限設定不同，請重新載入${c.source === 'updates' ? '' : '，或改從工項歷程讀取'}。`,
            () => loadComments(item), { extra: c.source === 'updates' ? null : fallback });
          box.classList.remove('is-error');
          box.classList.add('is-warn');
          body.appendChild(box);
        } else {
          body.appendChild(emptyState('comment', '這筆工項目前沒有討論'));
        }
        return;
      }

      const list = el('ol', 'cm-list');
      let items = c.items.slice();
      // 新版留言 API 由伺服器排序；已全部載入或其他來源：依時間在面板排序
      if (!(c.source === 'comments' && c.next && c.order === commentOrder())) {
        items.sort((a, b) => String(a.createdDate).localeCompare(String(b.createdDate)));
        if (commentOrder() === 'desc') items.reverse();
      }
      for (const cm of items) list.appendChild(commentEl(cm));
      body.appendChild(list);

      const foot = el('div', 'cm-foot');
      if (c.loadingMore) foot.appendChild(loadingRow('載入更多討論中…'));
      else if (c.next && c.source === 'comments') {
        const b = el('button', 'btn btn-sm btn-block', expected ? `載入更多討論（還有 ${Math.max(0, expected - c.items.length)} 則）` : '載入更多討論');
        b.type = 'button';
        b.addEventListener('click', () => loadComments(item, { more: true }));
        foot.appendChild(b);
      } else if (c.next) {
        foot.appendChild(note('討論紀錄過多，只顯示前段；完整內容請在瀏覽器開啟原始工項。', 'is-warn'));
      }
      if (foot.childNodes.length) body.appendChild(foot);
    }

    function avatarColor(name) {
      let h = 0;
      for (const ch of String(name)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
      return h % 8;
    }

    function commentEl(c) {
      const li = el('li', 'cm');
      const head = el('div', 'cm-head');
      const who = String(c.author || '（未知）');
      const av = el('span', `cm-avatar av-${avatarColor(who)}`, Array.from(who.replace(/[（(].*$/, '').trim() || who)[0] || '?');
      av.setAttribute('aria-hidden', 'true');
      head.appendChild(av);
      const meta = el('div', 'cm-meta');
      const whoEl = el('span', 'cm-who', who);
      if (c.authorId) whoEl.title = c.authorId;
      meta.appendChild(whoEl);
      if (c.createdDate) {
        const t = el('time', 'cm-time', d.relativeTime(c.createdDate));
        t.dateTime = c.createdDate;
        t.title = d.formatDateTime(c.createdDate);
        meta.appendChild(t);
      }
      if (c.modifiedDate && c.createdDate && c.modifiedDate !== c.createdDate && new Date(c.modifiedDate) - new Date(c.createdDate) > 1000) {
        const e = el('span', 'cm-edited', '已編輯');
        e.title = `編輯時間：${d.formatDateTime(c.modifiedDate)}${c.modifiedBy ? `（${c.modifiedBy}）` : ''}${c.version > 1 ? `・第 ${c.version} 版` : ''}`;
        meta.appendChild(e);
      }
      head.appendChild(meta);
      li.appendChild(head);
      if (c.html) li.appendChild(richBlock(c.html));
      else if (c.plain) { const p = el('div', 'rt rt-plain', c.plain); li.appendChild(p); } // Markdown 原文：以純文字顯示，不解析
      else li.appendChild(note('（這則留言沒有文字內容）', 'is-empty'));
      return li;
    }

    // ------------------------------------------------------------ 連結（上層、下層、相關工項、超連結、其他成品連結）
    async function loadRelated(item) {
      const id = item.id;
      const r = entryOf(id).related;
      if (r.status === 'loading') return;
      const token = ++r.token;
      r.status = 'loading';
      r.error = '';
      refreshLinks(id);
      const ids = [...new Set((item.relations || []).flatMap((g) => g.ids))];
      const found = new Map();
      const missing = new Set();
      try {
        for (let i = 0; i < ids.length; i += 100) { // 分批（每批 100 筆），避免單次回應過大
          const res = await request('tfs.getRelatedItems', { ids: ids.slice(i, i + 100) });
          if (r.token !== token) return;
          for (const it of res.items || []) found.set(it.id, it);
          for (const m of res.missing || []) missing.add(m);
        }
        Object.assign(r, { status: 'done', stale: false, found, missing });
      } catch (e) {
        if (r.token !== token) return;
        r.error = errorText('無法載入關聯工項', e);
        r.status = r.found.size ? 'done' : 'error';
      } finally {
        if (r.token === token) refreshLinks(id);
      }
    }

    function refreshLinks(id) {
      if (!state || state.id !== id || state.mode !== 'item') return;
      if (state.built.links || activeTab === 'links') buildPanel('links');
    }

    function linksPanel(body, item) {
      const groups = item.relations || [];
      const links = item.links || [];
      const arts = item.artifacts || [];
      if (!groups.length && !links.length && !arts.length) {
        body.appendChild(emptyState('link', '這筆工項沒有連結', '沒有上層、下層、相關工項，也沒有超連結或其他連結。'));
        return;
      }
      const r = entryOf(item.id).related;
      if (groups.length) {
        if (r.status === 'error') body.appendChild(retryRow(r.error, () => loadRelated(item)));
        else if (r.error) body.appendChild(retryRow(`${r.error}（目前顯示先前載入的內容）`, () => loadRelated(item)));
        for (const g of groups) {
          const box = el('section', 'rel-group');
          box.dataset.key = g.key;
          box.appendChild(el('h3', 'dblock-title rel-label', `${g.label}（${g.ids.length}）`));
          const ul = el('ul', 'rel-list');
          for (const wid of g.ids) {
            if (r.found.has(wid) || r.missing.has(wid)) ul.appendChild(relationRow(wid, r.found.get(wid), r.missing.has(wid)));
            else {
              const li = el('li', `rel-row${r.status === 'error' ? ' is-missing' : ' is-loading'}`);
              li.appendChild(el('span', 'rel-id', `#${wid}`));
              li.appendChild(el('span', 'rel-title', r.status === 'error' ? '無法取得資料' : '載入中…'));
              if (r.status === 'error') {
                const b = el('button', 'btn btn-ghost btn-xs', '在外掛內開啟');
                b.type = 'button';
                b.addEventListener('click', () => d.openWorkItem(wid));
                li.appendChild(b);
              }
              ul.appendChild(li);
            }
          }
          box.appendChild(ul);
          body.appendChild(box);
        }
      }
      if (links.length) {
        const box = el('section', 'rel-group');
        box.appendChild(el('h3', 'dblock-title rel-label', `超連結（${links.length}）`));
        const ul = el('ul', 'lnk-list');
        for (const l of links) {
          const li = el('li');
          const b = el('button', 'lnk', l.comment || l.url);
          b.type = 'button';
          b.title = l.url;
          b.addEventListener('click', () => d.openExternal(l.url));
          li.appendChild(b);
          if (l.comment) li.appendChild(el('span', 'lnk-url', l.url));
          ul.appendChild(li);
        }
        box.appendChild(ul);
        body.appendChild(box);
      }
      if (arts.length) {
        const box = el('section', 'rel-group');
        box.appendChild(el('h3', 'dblock-title rel-label', `其他連結（${arts.reduce((n, a) => n + a.count, 0)}）`));
        const ul = el('ul', 'art-list');
        for (const a of arts) ul.appendChild(el('li', '', `${a.label}：${a.count}`));
        box.appendChild(ul);
        box.appendChild(note('Commit、Pull Request、組建等連結請在瀏覽器開啟原始工項查看。'));
        body.appendChild(box);
      }
    }

    function relationRow(id, it, missing) {
      const li = el('li', 'rel-row');
      if (!it) {
        li.classList.add('is-missing');
        li.appendChild(el('span', 'rel-id', `#${id}`));
        li.appendChild(el('span', 'rel-title', missing ? '無法存取（沒有權限或已刪除）' : '無法取得資料'));
        li.title = `工項 #${id} 無法讀取：可能已被刪除，或目前身分沒有讀取權限`;
        return li;
      }
      const t = d.typeInfo(it.type);
      const btn = el('button', 'rel-open');
      btn.type = 'button';
      btn.title = `在外掛內開啟 #${it.id} ${it.title}`;
      const ty = el('span', `rel-type ${t.cls}`);
      d.applyTypeColor(ty, t);
      ty.appendChild(icon(t.icon));
      ty.title = it.type || '';
      btn.appendChild(ty);
      btn.appendChild(el('span', 'rel-id', `#${it.id}`));
      btn.appendChild(el('span', 'rel-title', it.title || ''));
      btn.addEventListener('click', () => d.openWorkItem(it.id, it));
      li.appendChild(btn);
      const meta = el('div', 'rel-meta');
      if (it.state) meta.appendChild(d.makeStatePill(it.state));
      if (it.assignedTo) { const a = el('span', 'rel-who', it.assignedTo); a.title = `指派給 ${it.assignedTo}`; meta.appendChild(a); }
      const ext = el('button', 'btn btn-icon btn-xs rel-ext');
      ext.type = 'button';
      ext.appendChild(icon('open'));
      ext.title = `在瀏覽器開啟原始工項 #${it.id}`;
      ext.setAttribute('aria-label', ext.title);
      ext.disabled = !it.webUrl;
      ext.addEventListener('click', () => d.openExternal(it.webUrl));
      meta.appendChild(ext);
      li.appendChild(meta);
      return li;
    }

    // ------------------------------------------------------------ 其他（基本資訊由 panel.js 填入 #detail-info；這裡放其他欄位）
    function otherPanel(body, item) {
      const extra = item.extra || [];
      if (!extra.length) return;
      body.appendChild(el('h3', 'dblock-title', `其他欄位（${extra.length}）`));
      const dl = el('dl', 'dfields');
      for (const f of extra) {
        const row = el('div', 'dfield');
        const dt = el('dt', '', f.name);
        dt.title = f.ref || f.name;
        let text = f.value;
        if (f.kind === 'date' && text) text = d.formatDateTime(text);
        if (f.kind === 'bool') text = text === true || text === 'true' || text === '是' ? '是' : '否';
        const dd = el('dd', '', String(text ?? ''));
        dd.title = String(text ?? '');
        row.append(dt, dd);
        dl.appendChild(row);
      }
      body.appendChild(dl);
    }

    // ------------------------------------------------------------ 組合
    function panelSigs(item) {
      const rich = (item.rich || []).map((r) => [r.ref, r.html.length, r.html.slice(0, 200), r.html.slice(-200)]);
      return {
        desc: JSON.stringify([item.type, rich]),
        comments: JSON.stringify([item.projectName, item.commentCount]),
        attachments: JSON.stringify((item.attachments || []).map((a) => [a.url, a.name, a.size, a.valid])),
        links: JSON.stringify([item.relations, item.links, item.artifacts]),
        other: JSON.stringify([item.extra])
      };
    }

    function newState(id) {
      teardown();
      state = {
        id,
        item: null,
        mode: 'message',
        root: scroller,
        sigs: {},
        built: {},
        scroll: {},
        observer: new IntersectionObserver((entries) => {
          for (const en of entries) {
            if (!en.isIntersecting) continue;
            const box = en.target;
            state && state.observer.unobserve(box);
            box.dataset.state = 'queued';
            imgQueue.push(() => loadBox(box));
          }
          pumpImages();
        }, { root: scroller, rootMargin: '600px 0px' })
      };
      activeTab = 'desc';           // 切換到不同工項：回到「描述」
      scroller.scrollTop = 0;
      applyTabUi();
    }

    /**
     * 繪製工項內容；回傳是否有變動（內容相同時不動畫面，保留頁籤、捲動位置與已載入的討論）。
     * 同一工項的背景更新只重建內容有變的頁籤；rev 改變時討論與關聯工項標示為過期，開啟該頁籤時在背景重新取得。
     */
    function render(container, item, { force = false } = {}) {
      const switched = !state || state.id !== item.id;
      if (switched) newState(item.id);
      const sigs = panelSigs(item);
      const sig = JSON.stringify(sigs);
      if (!force && !switched && state.mode === 'item' && state.sig === sig) return false;
      const ent = entryOf(item.id);
      const revKey = `${item.rev ?? ''}|${item.changedDate || ''}|${item.commentCount ?? ''}`;
      if (ent.revKey && ent.revKey !== revKey) {
        if (ent.comments.status !== 'idle') ent.comments.stale = true;
        if (ent.related.status !== 'idle') ent.related.stale = true;
      }
      ent.revKey = revKey;
      const wasMessage = state.mode !== 'item';
      state.item = item;
      state.mode = 'item';
      state.sig = sig;
      for (const k of TAB_KEYS) {
        if (force || wasMessage || state.sigs[k] !== sigs[k]) { state.sigs[k] = sigs[k]; state.built[k] = false; }
      }
      updateCounts();
      // 非目前頁籤：清空，等切換時再建立（延遲載入）
      for (const k of TAB_KEYS) if (k !== activeTab && !state.built[k]) tabs[k].body.textContent = '';
      ensurePanel(activeTab);
      return true;
    }

    /** 只有錯誤或提示訊息（載入中、無權限、已刪除、驗證失敗）；opts.id 為另一筆工項時回到描述頁籤 */
    function renderMessage(container, text, { kind = 'error', retry, id } = {}) {
      if (id && (!state || state.id !== id)) newState(id);
      else if (!state) newState(0);
      state.mode = 'message';
      state.item = null;
      state.sig = '';
      state.built = {};
      state.sigs = {};
      imgQueue = [];
      for (const k of TAB_KEYS) {
        const body = tabs[k].body;
        body.textContent = '';
        if (retry) body.appendChild(retryRow(text, retry, { label: '重試' }));
        else body.appendChild(kind === 'loading' ? loadingRow(text) : note(text, `is-${kind}`));
      }
      updateCounts();
    }

    /** 重新整理：目前工項的討論與關聯工項標示為過期；正在看的頁籤立即重新取得（保留目前內容直到新資料回來） */
    function invalidate(id) {
      const e = store.get(id);
      if (!e) return;
      if (e.comments.status !== 'idle') e.comments.stale = true;
      if (e.related.status !== 'idle') e.related.stale = true;
      if (state && state.id === id && state.mode === 'item') ensurePanel(activeTab);
    }

    function teardown() {
      if (state && state.observer) state.observer.disconnect();
      state = null;
      imgQueue = [];
    }

    function attach(container) {
      container.addEventListener('click', onRichActivate);
      container.addEventListener('keydown', onRichActivate);
    }

    /** 離開詳情：釋放圖片與預覽；頁籤資料保留在記憶體（再次開啟同一工項時重複使用） */
    function clear() {
      teardown();
      viewer.close();
      media.clear();
      for (const k of TAB_KEYS) tabs[k].body.textContent = '';
    }

    /** 身分改變或登出：清除所有工項的頁籤資料 */
    function forget() {
      for (const e of store.values()) { e.comments.token++; e.related.token++; }
      store.clear();
    }

    setupTabs();

    return {
      render, renderMessage, attach, clear, teardown, forget, invalidate, showTab,
      current: () => (state ? state.id : 0),
      activeTab: () => activeTab,
      scrollState: () => (state ? { ...state.scroll, [activeTab]: scroller.scrollTop } : {})
    };
  }

  root.TfsDetail = { create, TABS };
})(typeof window !== 'undefined' ? window : globalThis);

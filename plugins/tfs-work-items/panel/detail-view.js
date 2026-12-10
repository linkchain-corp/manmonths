// 第四階段：工項詳情的內容區（掛在 window.TfsDetail）。
//
// 負責 #detail-body 內各區塊：說明／重現步驟／驗收條件／系統資訊等 HTML 欄位、其他欄位、附件、關聯、連結、討論與留言。
// - 每個區塊可依標題展開／收合，狀態記在個人偏好（prefs.detailSections）；各區塊獨立載入，一個失敗不影響其他。
// - HTML 一律經 TfsRich（DOMPurify 白名單）清理後以 DOM 節點加入，不把原始 HTML 放進 innerHTML。
// - 圖片延遲載入（接近可視範圍才下載，同時最多 3 張），失敗可重試；外部圖片不自動載入。
// - 附件只在使用者操作時下載；以 Orca 的儲存對話框存檔（同名檔案由系統對話框詢問是否取代，不會無聲覆蓋）。
(function (root) {
  'use strict';

  const SECTION_DEFAULTS = { rich: true, attachments: true, relations: true, links: false, fields: false, comments: false };
  const TEXT_PREVIEW_MAX = 1024 * 1024;
  const KIND_ICON = { image: 'image', pdf: 'pdf', text: 'file-text', archive: 'archive', doc: 'file-text', sheet: 'file', slide: 'file', media: 'file', file: 'file' };

  function create(d) {
    const { icon, el, request, media, viewer } = d;
    let state = null;          // 目前渲染的工項：{ id, item, root, imgs: [], observer, comments }
    let imgQueue = [];
    let imgActive = 0;

    // ------------------------------------------------------------ 區塊（可收合）
    function sectionOpen(key, defOpen) {
      const v = d.getPrefs().detailSections || {};
      return Object.prototype.hasOwnProperty.call(v, key) ? Boolean(v[key]) : defOpen;
    }
    function setSectionOpen(key, open) {
      const prefs = d.getPrefs();
      prefs.detailSections = { ...(prefs.detailSections || {}), [key]: Boolean(open) };
      d.savePrefs();
    }

    /** 建立區塊；onFirstOpen 只在第一次展開時呼叫（延遲載入） */
    function section(key, title, { iconName, count, defOpen = true, tools, onFirstOpen, cls = '' } = {}) {
      const sec = el('section', `dsec${cls ? ` ${cls}` : ''}`);
      sec.dataset.key = key;
      const head = el('h3', 'dsec-head');
      const btn = el('button', 'dsec-toggle');
      btn.type = 'button';
      const bodyId = `dsec-${key.replace(/[^\w-]/g, '_')}`;
      btn.setAttribute('aria-controls', bodyId);
      btn.appendChild(icon('chevron-right', 'chev'));
      if (iconName) btn.appendChild(icon(iconName));
      btn.appendChild(el('span', 'dsec-title', title));
      const countEl = el('span', 'dsec-count', count === undefined || count === null ? '' : String(count));
      if (count === undefined || count === null) countEl.classList.add('hidden');
      btn.appendChild(countEl);
      head.appendChild(btn);
      const toolsEl = el('span', 'dsec-tools');
      if (tools) toolsEl.appendChild(tools);
      head.appendChild(toolsEl);
      const body = el('div', 'dsec-body');
      body.id = bodyId;
      sec.append(head, body);
      let opened = false;
      const apply = (open) => {
        sec.classList.toggle('is-collapsed', !open);
        body.hidden = !open;
        btn.setAttribute('aria-expanded', String(open));
        btn.title = `${open ? '收合' : '展開'}「${title}」`;
        toolsEl.classList.toggle('hidden', !open);
        if (open && !opened) { opened = true; if (onFirstOpen) queueMicrotask(onFirstOpen); } // 等區塊建立完成後才載入
      };
      btn.addEventListener('click', () => {
        const open = btn.getAttribute('aria-expanded') !== 'true';
        setSectionOpen(key, open);
        apply(open);
        if (open) observeImages(body);
      });
      apply(sectionOpen(key, defOpen));
      return { sec, body, head, tools: toolsEl, setCount(n) { countEl.textContent = n === null || n === undefined ? '' : String(n); countEl.classList.toggle('hidden', n === null || n === undefined); }, isOpen: () => btn.getAttribute('aria-expanded') === 'true' };
    }

    function note(text, cls = '') {
      return el('div', `dnote${cls ? ` ${cls}` : ''}`, text);
    }

    function retryRow(msg, onRetry) {
      const box = el('div', 'dnote is-error');
      box.appendChild(icon('alert'));
      box.appendChild(el('span', '', msg));
      const b = el('button', 'btn btn-sm', '重試');
      b.type = 'button';
      b.addEventListener('click', onRetry);
      box.appendChild(b);
      return box;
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

    // ------------------------------------------------------------ 其他欄位
    function fieldsSection(item) {
      const extra = item.extra || [];
      if (!extra.length) return null;
      const s = section('fields', '其他欄位', { iconName: 'info', count: extra.length, defOpen: SECTION_DEFAULTS.fields });
      const dl = el('dl', 'dfields');
      for (const f of extra) {
        const row = el('div', 'dfield');
        const dt = el('dt', '', f.name);
        dt.title = f.ref || f.name;
        let text = f.value;
        if (f.kind === 'date' && text) text = d.formatDateTime(text);
        if (f.kind === 'bool') text = text === true || text === 'true' ? '是' : '否';
        const dd = el('dd', '', String(text ?? ''));
        dd.title = String(text ?? '');
        row.append(dt, dd);
        dl.appendChild(row);
      }
      s.body.appendChild(dl);
      return s.sec;
    }

    // ------------------------------------------------------------ 附件
    function attachmentsSection(item) {
      const atts = item.attachments || [];
      if (!atts.length) return null;
      const selected = new Set();
      const tools = el('span', 'att-tools');
      const selAll = el('input');
      selAll.type = 'checkbox';
      selAll.className = 'att-check';
      selAll.title = '全選';
      selAll.setAttribute('aria-label', '全選附件');
      const batchBtn = el('button', 'btn btn-sm att-batch');
      batchBtn.type = 'button';
      batchBtn.appendChild(icon('download'));
      const batchLabel = el('span', '', '下載所選');
      batchBtn.appendChild(batchLabel);
      batchBtn.disabled = true;
      if (atts.filter((a) => a.valid).length > 1) tools.append(selAll, batchBtn);

      const s = section('attachments', '附件', { iconName: 'attach', count: atts.length, defOpen: SECTION_DEFAULTS.attachments, tools });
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
      s.body.appendChild(list);
      return s.sec;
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

    // ------------------------------------------------------------ 關聯
    function relationsSection(item) {
      const groups = item.relations || [];
      if (!groups.length) return null;
      const total = groups.reduce((n, g) => n + g.ids.length, 0);
      const s = section('relations', '關聯工項', { iconName: 'tree', count: total, defOpen: SECTION_DEFAULTS.relations, onFirstOpen: () => load() });
      const body = s.body;
      async function load() {
        const my = state;
        body.textContent = '';
        const groupEls = groups.map((g) => {
          const box = el('div', 'rel-group');
          box.appendChild(el('div', 'rel-label', `${g.label}（${g.ids.length}）`));
          const ul = el('ul', 'rel-list');
          for (const id of g.ids) {
            const li = el('li', 'rel-row is-loading');
            li.appendChild(el('span', 'rel-id', `#${id}`));
            li.appendChild(el('span', 'rel-title', '載入中…'));
            ul.appendChild(li);
          }
          box.appendChild(ul);
          body.appendChild(box);
          return { g, ul };
        });
        const ids = [...new Set(groups.flatMap((g) => g.ids))];
        const found = new Map();
        let missing = new Set();
        try {
          // 分批（每批 100 筆），避免單次回應過大
          for (let i = 0; i < ids.length; i += 100) {
            const res = await request('tfs.getRelatedItems', { ids: ids.slice(i, i + 100) });
            if (state !== my) return;
            for (const it of res.items || []) found.set(it.id, it);
            for (const m of res.missing || []) missing.add(m);
          }
        } catch (e) {
          if (state !== my) return;
          body.textContent = '';
          body.appendChild(retryRow(`無法載入關聯工項：${e.message || e}`, load));
          return;
        }
        for (const { ul, g } of groupEls) {
          ul.textContent = '';
          g.ids.forEach((id) => ul.appendChild(relationRow(id, found.get(id), missing.has(id))));
        }
      }
      return s.sec;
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
      const title = el('span', 'rel-title', it.title || '');
      btn.appendChild(title);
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

    // ------------------------------------------------------------ 超連結與其他成品連結
    function linksSection(item) {
      const links = item.links || [];
      const arts = item.artifacts || [];
      if (!links.length && !arts.length) return null;
      const s = section('links', '超連結與其他連結', { iconName: 'link', count: links.length + arts.reduce((n, a) => n + a.count, 0), defOpen: SECTION_DEFAULTS.links });
      if (links.length) {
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
        s.body.appendChild(ul);
      }
      if (arts.length) {
        const p = el('div', 'dnote');
        p.textContent = `其他連結：${arts.map((a) => `${a.label} ${a.count}`).join('、')}（請在瀏覽器開啟原始工項查看）`;
        s.body.appendChild(p);
      }
      return s.sec;
    }

    // ------------------------------------------------------------ 討論與留言（唯讀）
    function commentsSection(item) {
      const order = () => (d.getPrefs().commentOrder === 'asc' ? 'asc' : 'desc');
      const sortBtn = el('button', 'btn btn-ghost btn-xs cm-sort');
      sortBtn.type = 'button';
      const sortLabel = () => { sortBtn.textContent = order() === 'asc' ? '舊→新' : '新→舊'; sortBtn.title = `目前排序：${order() === 'asc' ? '由舊到新' : '由新到舊'}；按一下切換`; };
      sortLabel();
      const s = section('comments', '討論', { iconName: 'comment', count: item.commentCount, defOpen: SECTION_DEFAULTS.comments, tools: sortBtn, onFirstOpen: () => reload() });
      const listEl = el('ol', 'cm-list');
      const foot = el('div', 'cm-foot');
      const noteEl = el('div', 'dnote hidden');
      s.body.append(noteEl, listEl, foot);
      let cs = null; // { source, items, next, loading }

      sortBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const prefs = d.getPrefs();
        prefs.commentOrder = order() === 'asc' ? 'desc' : 'asc';
        d.savePrefs();
        sortLabel();
        if (cs && cs.source === 'updates') renderList(); else reload();
      });

      async function reload() {
        cs = { source: null, items: [], next: null, loading: false };
        listEl.textContent = '';
        foot.textContent = '';
        await more();
      }

      async function more() {
        if (!cs || cs.loading) return;
        const my = state;
        cs.loading = true;
        foot.textContent = '';
        foot.appendChild(note('載入討論中…'));
        try {
          const input = { id: item.id, project: item.projectName, top: 50, order: order() };
          if (cs.next && cs.next.continuationToken) input.continuationToken = cs.next.continuationToken;
          if (cs.next && cs.next.skip !== undefined) { input.skip = cs.next.skip; input.source = 'updates'; }
          let res = await request('tfs.getComments', input);
          if (state !== my) return;
          cs.source = res.source;
          cs.items = cs.items.concat(res.comments || []);
          cs.next = res.next;
          // 歷程來源沒有排序參數：一次讀完（最多 10 頁）後在面板排序
          let pages = 1;
          while (res.source === 'updates' && cs.next && pages < 10) {
            res = await request('tfs.getComments', { id: item.id, source: 'updates', skip: cs.next.skip });
            if (state !== my) return;
            cs.items = cs.items.concat(res.comments || []);
            cs.next = res.next;
            pages++;
          }
          if (res.note) { noteEl.textContent = res.note; noteEl.classList.remove('hidden'); } else noteEl.classList.add('hidden');
          if (res.totalCount !== null && res.totalCount !== undefined) s.setCount(res.totalCount);
          else if (res.source === 'updates') s.setCount(cs.items.length);
          renderList();
        } catch (e) {
          if (state !== my) return;
          foot.textContent = '';
          foot.appendChild(retryRow(`無法載入討論：${e.message || e}`, () => { cs.loading = false; more(); }));
          return;
        } finally {
          if (cs) cs.loading = false;
        }
      }

      function renderList() {
        listEl.textContent = '';
        let list = cs.items.slice();
        if (cs.source === 'updates') {
          list.sort((a, b) => String(a.createdDate).localeCompare(String(b.createdDate)));
          if (order() === 'desc') list.reverse();
        }
        if (!list.length) listEl.appendChild(el('li', 'cm-empty', '尚無討論'));
        for (const c of list) listEl.appendChild(commentEl(c));
        foot.textContent = '';
        if (cs.next && cs.source === 'comments') {
          const b = el('button', 'btn btn-sm btn-block', '載入更多討論');
          b.type = 'button';
          b.addEventListener('click', more);
          foot.appendChild(b);
        } else if (cs.next) {
          foot.appendChild(note('歷程紀錄過多，只顯示前 2000 筆更新中的討論；完整內容請在瀏覽器查看。', 'is-warn'));
        }
        observeImages(listEl);
      }

      function commentEl(c) {
        const li = el('li', 'cm');
        const head = el('div', 'cm-head');
        const who = el('span', 'cm-who', c.author || '（未知）');
        if (c.authorId) who.title = c.authorId;
        head.appendChild(who);
        if (c.createdDate) {
          const t = el('time', 'cm-time', d.relativeTime(c.createdDate));
          t.dateTime = c.createdDate;
          t.title = d.formatDateTime(c.createdDate);
          head.appendChild(t);
        }
        if (c.modifiedDate && c.createdDate && c.modifiedDate !== c.createdDate && new Date(c.modifiedDate) - new Date(c.createdDate) > 1000) {
          const e = el('span', 'cm-edited', '已編輯');
          e.title = `編輯時間：${d.formatDateTime(c.modifiedDate)}${c.modifiedBy ? `（${c.modifiedBy}）` : ''}`;
          head.appendChild(e);
        }
        li.appendChild(head);
        li.appendChild(richBlock(c.html || ''));
        return li;
      }
      return s.sec;
    }

    // ------------------------------------------------------------ 組合
    function signature(item) {
      return JSON.stringify([item.rev, item.changedDate, (item.rich || []).map((r) => [r.ref, r.html.length, r.html.slice(0, 200), r.html.slice(-200)]),
        item.extra, item.relations, (item.attachments || []).map((a) => [a.url, a.name, a.size]), item.links, item.artifacts, item.commentCount]);
    }

    /** 繪製內容區；回傳是否重新繪製（內容相同時不動畫面，保留捲動與展開狀態） */
    function render(container, item, { force = false } = {}) {
      const sig = signature(item);
      if (!force && state && state.id === item.id && state.sig === sig && state.root === container) return false;
      const keepComments = state && state.id === item.id && state.root === container ? container.querySelector('.dsec[data-key="comments"]') : null;
      teardown();
      state = {
        id: item.id,
        sig,
        root: container,
        observer: new IntersectionObserver((entries) => {
          for (const en of entries) {
            if (!en.isIntersecting) continue;
            const box = en.target;
            state && state.observer.unobserve(box);
            box.dataset.state = 'queued';
            imgQueue.push(() => loadBox(box));
          }
          pumpImages();
        }, { root: d.scroller, rootMargin: '600px 0px' })
      };
      container.textContent = '';
      const rich = item.rich || [];
      if (!rich.length) {
        container.appendChild(note('（沒有說明或其他內容欄位）', 'is-empty'));
      }
      for (const r of rich) {
        const s = section(`rich:${r.ref}`, r.name, { iconName: r.ref === 'Microsoft.VSTS.TCM.ReproSteps' ? 'bug' : 'item', defOpen: SECTION_DEFAULTS.rich, cls: 'is-rich' });
        s.body.appendChild(richBlock(r.html, { truncated: r.truncated }));
        container.appendChild(s.sec);
      }
      for (const make of [attachmentsSection, relationsSection, linksSection, fieldsSection]) {
        try {
          const sec = make(item);
          if (sec) container.appendChild(sec);
        } catch (e) {
          container.appendChild(note(`此區塊無法顯示：${e.message || e}`, 'is-error'));
        }
      }
      // 背景更新時保留已讀取的討論（不重新載入、不跳動）
      if (keepComments && keepComments.querySelector('.cm')) container.appendChild(keepComments);
      else container.appendChild(commentsSection(item));
      observeImages(container);
      return true;
    }

    /** 只有錯誤或提示訊息（無權限、已刪除、驗證失敗） */
    function renderMessage(container, text, { kind = 'error', retry } = {}) {
      teardown();
      container.textContent = '';
      if (retry) container.appendChild(retryRow(text, retry));
      else container.appendChild(note(text, `is-${kind}`));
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

    function clear() {
      teardown();
      viewer.close();
      media.clear();
    }

    return { render, renderMessage, attach, clear, teardown, current: () => (state ? state.id : 0) };
  }

  root.TfsDetail = { create, SECTION_DEFAULTS };
})(typeof window !== 'undefined' ? window : globalThis);

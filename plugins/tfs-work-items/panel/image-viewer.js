// 第四階段：圖片預覽（掛在 window.TfsViewer）。
//
// Orca Host 沒有提供浮動視窗或跨越側邊欄的預覽 API，因此預覽使用「外掛面板內最大可用範圍」（覆蓋整個面板）。
// 縮放與拖曳只改變圖片的 CSS transform（requestAnimationFrame），不重新渲染詳情頁。
// 支援：放大、縮小、滑鼠滾輪（以游標為中心）、拖曳移動、適合視窗、原始尺寸 100%、縮放比例、上一張／下一張、下載、
//       在瀏覽器開啟原始圖片（由瀏覽器自行驗證身分，外掛不傳送認證）、Esc 關閉。
(function (root) {
  'use strict';

  const MIN = 0.05;
  const MAX = 16;
  const STEP = 1.25;

  function create({ icon, onDownload, onOpenExternal, onClose }) {
    let overlay = null;
    let els = {};
    let list = [];
    let index = 0;
    let state = { scale: 1, x: 0, y: 0, fit: 1, natW: 0, natH: 0, mode: 'fit' };
    let raf = 0;
    let drag = null;
    let lastFocus = null;
    let seq = 0;

    function btn(cls, iconName, label, onClick) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `iv-btn ${cls}`;
      b.title = label;
      b.setAttribute('aria-label', label);
      if (iconName) b.appendChild(icon(iconName));
      b.addEventListener('click', (e) => { e.stopPropagation(); onClick(e); });
      return b;
    }

    function build() {
      overlay = document.createElement('div');
      overlay.className = 'iv hidden';
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.setAttribute('aria-label', '圖片預覽');
      overlay.tabIndex = -1;
      const top = document.createElement('div');
      top.className = 'iv-top';
      els.name = document.createElement('div');
      els.name.className = 'iv-name';
      els.count = document.createElement('span');
      els.count.className = 'iv-count';
      els.close = btn('iv-close', 'close', '關閉預覽（Esc）', close);
      top.append(els.name, els.count, els.close);

      els.stage = document.createElement('div');
      els.stage.className = 'iv-stage';
      els.img = document.createElement('img');
      els.img.className = 'iv-img';
      els.img.alt = '';
      els.img.draggable = false;
      els.status = document.createElement('div');
      els.status.className = 'iv-status';
      els.stage.append(els.img, els.status);

      const bar = document.createElement('div');
      bar.className = 'iv-bar';
      els.prev = btn('iv-prev', 'chevron-left', '上一張（←）', () => go(-1));
      els.next = btn('iv-next', 'chevron-right', '下一張（→）', () => go(1));
      els.out = btn('', 'zoom-out', '縮小（-）', () => zoomBy(1 / STEP));
      els.zoom = document.createElement('button');
      els.zoom.type = 'button';
      els.zoom.className = 'iv-btn iv-zoom';
      els.zoom.title = '目前縮放比例；按一下切換「適合視窗」與「100%」';
      els.zoom.addEventListener('click', (e) => { e.stopPropagation(); state.mode === 'fit' ? actual() : fit(); });
      els.in = btn('', 'zoom-in', '放大（+）', () => zoomBy(STEP));
      els.fit = btn('', 'fit', '適合視窗（0）', fit);
      els.actual = btn('iv-one', '', '原始尺寸 100%（1）', actual);
      els.actual.textContent = '1:1';
      els.dl = btn('', 'download', '下載原始圖片', () => onDownload && onDownload(list[index]));
      els.ext = btn('', 'open', '在瀏覽器開啟原始圖片', () => onOpenExternal && onOpenExternal(list[index]));
      const sep = () => { const s = document.createElement('span'); s.className = 'iv-sep'; return s; };
      bar.append(els.prev, els.next, sep(), els.out, els.zoom, els.in, els.fit, els.actual, sep(), els.dl, els.ext);

      overlay.append(top, els.stage, bar);
      document.body.appendChild(overlay);

      els.stage.addEventListener('wheel', onWheel, { passive: false });
      els.stage.addEventListener('pointerdown', onDown);
      els.stage.addEventListener('pointermove', onMove);
      els.stage.addEventListener('pointerup', onUp);
      els.stage.addEventListener('pointercancel', onUp);
      els.stage.addEventListener('dblclick', (e) => { state.mode === 'fit' ? actual(e) : fit(); });
      overlay.addEventListener('keydown', onKey);
      new ResizeObserver(() => { if (!overlay.classList.contains('hidden') && state.mode === 'fit') fit(); }).observe(els.stage);
    }

    function apply() {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        els.img.style.transform = `translate(${state.x}px, ${state.y}px) scale(${state.scale})`;
        els.zoom.textContent = `${Math.round(state.scale * 100)}%`;
        els.stage.classList.toggle('is-pannable', state.natW * state.scale > els.stage.clientWidth || state.natH * state.scale > els.stage.clientHeight);
      });
    }

    // 圖片以左上角為原點放在舞台中央：x、y 是相對於「置中位置」的位移
    function center(scale) {
      const w = els.stage.clientWidth;
      const h = els.stage.clientHeight;
      return { x: (w - state.natW * scale) / 2, y: (h - state.natH * scale) / 2 };
    }

    function fit() {
      if (!state.natW) return;
      const w = els.stage.clientWidth - 16;
      const h = els.stage.clientHeight - 16;
      state.fit = Math.min(1, w / state.natW, h / state.natH);
      state.scale = state.fit;
      Object.assign(state, center(state.scale));
      state.mode = 'fit';
      apply();
    }

    function actual(e) {
      if (!state.natW) return;
      zoomTo(1, e && e.clientX !== undefined ? pointIn(e) : null);
    }

    function pointIn(e) {
      const r = els.stage.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    }

    function zoomTo(scale, at) {
      if (!state.natW) return;
      const s = Math.min(MAX, Math.max(MIN, scale));
      const p = at || { x: els.stage.clientWidth / 2, y: els.stage.clientHeight / 2 };
      // 以 p 為中心縮放：p 底下的圖片座標保持不變
      const ix = (p.x - state.x) / state.scale;
      const iy = (p.y - state.y) / state.scale;
      state.scale = s;
      state.x = p.x - ix * s;
      state.y = p.y - iy * s;
      state.mode = Math.abs(s - state.fit) < 0.001 ? 'fit' : 'free';
      clampPan();
      apply();
    }
    const zoomBy = (f, at) => zoomTo(state.scale * f, at);

    // 拖曳時不讓圖片完全移出可視範圍
    function clampPan() {
      const w = els.stage.clientWidth;
      const h = els.stage.clientHeight;
      const iw = state.natW * state.scale;
      const ih = state.natH * state.scale;
      if (iw <= w) state.x = (w - iw) / 2; else state.x = Math.min(0, Math.max(w - iw, state.x));
      if (ih <= h) state.y = (h - ih) / 2; else state.y = Math.min(0, Math.max(h - ih, state.y));
    }

    function onWheel(e) {
      if (!state.natW) return;
      e.preventDefault();
      const f = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0018));
      zoomBy(f, pointIn(e));
    }
    function onDown(e) {
      if (e.button !== 0 || !state.natW) return;
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, ox: state.x, oy: state.y };
      els.stage.setPointerCapture(e.pointerId);
      els.stage.classList.add('is-dragging');
    }
    function onMove(e) {
      if (!drag || drag.id !== e.pointerId) return;
      state.x = drag.ox + (e.clientX - drag.x);
      state.y = drag.oy + (e.clientY - drag.y);
      state.mode = 'free';
      clampPan();
      apply();
    }
    function onUp(e) {
      if (!drag || drag.id !== e.pointerId) return;
      drag = null;
      els.stage.classList.remove('is-dragging');
    }
    function onKey(e) {
      const k = e.key;
      if (k === 'Escape') { e.preventDefault(); close(); return; }
      if (k === 'ArrowLeft') { e.preventDefault(); go(-1); return; }
      if (k === 'ArrowRight') { e.preventDefault(); go(1); return; }
      if (k === '+' || k === '=') { e.preventDefault(); zoomBy(STEP); return; }
      if (k === '-' || k === '_') { e.preventDefault(); zoomBy(1 / STEP); return; }
      if (k === '0') { e.preventDefault(); fit(); return; }
      if (k === '1') { e.preventDefault(); actual(); return; }
      if (k === 'Tab') {
        // 焦點留在預覽視窗內
        const f = [...overlay.querySelectorAll('button:not([disabled])')];
        if (!f.length) return;
        const i = f.indexOf(document.activeElement);
        if (e.shiftKey && (i <= 0)) { e.preventDefault(); f[f.length - 1].focus(); } else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
      }
    }

    async function show() {
      const my = ++seq;
      const it = list[index];
      els.name.textContent = it.name || '圖片';
      els.name.title = it.name || '';
      els.count.textContent = list.length > 1 ? `${index + 1} / ${list.length}` : '';
      els.prev.disabled = list.length < 2;
      els.next.disabled = list.length < 2;
      els.ext.disabled = !it.webUrl;
      els.img.classList.add('hidden');
      els.status.className = 'iv-status is-loading';
      els.status.textContent = '載入圖片中…';
      state = { scale: 1, x: 0, y: 0, fit: 1, natW: 0, natH: 0, mode: 'fit' };
      els.zoom.textContent = '—';
      try {
        const src = await it.load();
        if (my !== seq) return;
        await new Promise((resolve, reject) => {
          els.img.onload = resolve;
          els.img.onerror = () => reject(new Error('圖片無法顯示'));
          els.img.src = src;
        });
        if (my !== seq) return;
        state.natW = els.img.naturalWidth;
        state.natH = els.img.naturalHeight;
        els.img.style.width = `${state.natW}px`;
        els.img.style.height = `${state.natH}px`;
        els.img.classList.remove('hidden');
        els.status.className = 'iv-status';
        els.status.textContent = '';
        fit();
      } catch (e) {
        if (my !== seq) return;
        els.status.className = 'iv-status is-error';
        els.status.textContent = '';
        const msg = document.createElement('div');
        msg.textContent = `無法載入圖片：${e.message || e}`;
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'btn btn-sm';
        retry.textContent = '重試';
        retry.addEventListener('click', () => { it.retry && it.retry(); show(); });
        els.status.append(msg, retry);
      }
    }

    function go(d) {
      if (list.length < 2) return;
      index = (index + d + list.length) % list.length;
      show();
    }

    /** items：[{ name, webUrl, load: () => Promise<objectUrl>, retry? }] */
    function open(items, start = 0) {
      if (!items || !items.length) return;
      if (!overlay) build();
      list = items;
      index = Math.max(0, Math.min(items.length - 1, start));
      lastFocus = document.activeElement;
      overlay.classList.remove('hidden');
      document.body.classList.add('iv-open');
      els.close.focus();
      show();
    }

    function close() {
      if (!overlay || overlay.classList.contains('hidden')) return;
      seq++;
      overlay.classList.add('hidden');
      document.body.classList.remove('iv-open');
      els.img.removeAttribute('src'); // 釋放預覽中的圖片（object URL 由圖片快取管理）
      list = [];
      if (lastFocus && lastFocus.focus) { try { lastFocus.focus(); } catch { /* ignore */ } }
      if (onClose) onClose();
    }

    return {
      open,
      close,
      isOpen: () => Boolean(overlay && !overlay.classList.contains('hidden')),
      state: () => ({ ...state, index, count: list.length })
    };
  }

  root.TfsViewer = { create };
})(typeof window !== 'undefined' ? window : globalThis);

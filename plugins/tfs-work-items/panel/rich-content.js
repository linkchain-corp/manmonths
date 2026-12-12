// 第四階段：工項 HTML 內容的安全呈現（掛在 window.TfsRich）。
//
// 流程：TFS 回傳的 HTML → DOMPurify（隨外掛部署的 vendor/purify.min.js，固定版本）在「不執行」的文件中解析與清理
//       → 我們的規則（允許的標籤、屬性、CSS 屬性；連結、圖片改寫）→ 回傳 DocumentFragment 再放進畫面。
// 原始 HTML 從不直接指定給 innerHTML。
//
// 規則重點：
// - 禁止 script、style、iframe、object、embed、form、svg、math 等可執行或嵌入內容；禁止所有事件屬性（on*）。
// - 連結只允許 http、https、mailto；href 移除，改存 data-rt-href，由面板以 Orca 的 shell.openExternal 開啟（不會在面板內導覽）。
//   指向同一個 TFS 工項的連結（/_workitems/edit/123）改為在外掛內開啟。
// - 圖片的 src 在清理階段就移除（不會自動載入任何網址）：
//     同源 TFS 附件 → 由 Worker 以目前認證下載後顯示；data:image（PNG／JPEG／GIF／WebP／BMP）→ 直接顯示；
//     其他網址（外部圖片、追蹤像素）→ 不載入，只顯示「外部圖片」提示，可由使用者選擇在瀏覽器開啟。
// - inline style 只保留排版與顏色相關的 CSS 屬性；含 url()、expression、var()、跳脫字元等的值整筆移除；
//   不允許 position、z-index、transform 等可能蓋住外掛其他區域的屬性。
(function (root) {
  'use strict';

  const ALLOWED_TAGS = [
    'p', 'br', 'div', 'span', 'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'ins', 'sub', 'sup', 'small', 'big', 'mark',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'blockquote', 'pre', 'code', 'kbd', 'samp', 'tt', 'var',
    'hr', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'colgroup', 'col', 'a', 'img', 'font', 'center', 'abbr', 'cite', 'q', 'wbr'
  ];
  const ALLOWED_ATTR = ['href', 'src', 'alt', 'title', 'style', 'colspan', 'rowspan', 'align', 'valign', 'width', 'height', 'start', 'reversed', 'type', 'color', 'face', 'span', 'scope', 'dir', 'border'];
  const FORBID_TAGS = ['script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'form', 'input', 'button', 'textarea', 'select', 'option',
    'svg', 'math', 'link', 'meta', 'base', 'video', 'audio', 'source', 'track', 'canvas', 'template', 'noscript', 'portal', 'dialog', 'slot', 'image', 'picture', 'map', 'area'];

  const STYLE_PROPS = new Set([
    'color', 'background-color', 'background', 'font-weight', 'font-style', 'font-size', 'font-family', 'text-decoration', 'text-decoration-line',
    'text-decoration-color', 'text-decoration-style', 'text-align', 'vertical-align', 'text-indent', 'line-height', 'white-space', 'letter-spacing',
    'border', 'border-top', 'border-right', 'border-bottom', 'border-left', 'border-color', 'border-style', 'border-width', 'border-collapse',
    'padding', 'padding-left', 'padding-right', 'padding-top', 'padding-bottom', 'margin-left', 'margin-right', 'margin-top', 'margin-bottom', 'margin',
    'width', 'height', 'min-width', 'list-style-type', 'text-transform'
  ]);
  const BAD_VALUE = /url\s*\(|expression|javascript:|vbscript:|@import|\\|\/\*|<|>|behavior|-moz-binding|var\s*\(|attr\s*\(|env\s*\(|image-set|element\s*\(/i;
  const LENGTH = /^-?\d*\.?\d+(px|pt|em|rem|%|ex|ch)?$/i;
  const COLOR = /^(#[0-9a-f]{3,8}|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%deg]+\)|[a-z]{3,20}|transparent|currentcolor)$/i;
  const IMG_DATA = /^data:image\/(png|jpe?g|gif|webp|bmp);base64,[a-z0-9+/=\s]+$/i;
  const MAX_DATA_IMG = 8 * 1024 * 1024;

  function clampFontSize(v) {
    const m = /^(\d*\.?\d+)(px|pt|em|rem|%)$/i.exec(v);
    if (!m) return /^(xx-small|x-small|small|medium|large|x-large|xx-large|smaller|larger)$/i.test(v) ? v : '';
    const n = Number(m[1]);
    const max = { px: 28, pt: 21, em: 1.8, rem: 1.8, '%': 180 }[m[2].toLowerCase()];
    const min = { px: 8, pt: 6, em: 0.6, rem: 0.6, '%': 60 }[m[2].toLowerCase()];
    return `${Math.min(max, Math.max(min, n))}${m[2]}`;
  }

  /** 只保留安全的 CSS 宣告；回傳新的 style 文字（可能是空字串） */
  function filterStyle(text) {
    const out = [];
    for (const decl of String(text || '').split(';')) {
      const i = decl.indexOf(':');
      if (i <= 0) continue;
      const prop = decl.slice(0, i).trim().toLowerCase();
      let value = decl.slice(i + 1).trim().replace(/\s*!important\s*$/i, '');
      if (!STYLE_PROPS.has(prop) || !value || value.length > 200 || BAD_VALUE.test(value)) continue;
      if (prop === 'background') {
        if (!COLOR.test(value)) continue; // 只接受單純的背景色
        out.push(`background-color: ${value}`);
        continue;
      }
      if ((prop === 'color' || prop === 'background-color' || prop === 'border-color' || prop === 'text-decoration-color') && !COLOR.test(value)) continue;
      if (prop === 'font-size') { value = clampFontSize(value); if (!value) continue; }
      if (prop === 'font-family' && !/^[\w\s,'"\-　-鿿＀-￯]+$/.test(value)) continue;
      if (/^(margin|padding|text-indent|letter-spacing)/.test(prop)) {
        const parts = value.split(/\s+/);
        if (parts.length > 4 || !parts.every((p) => p === 'auto' || (LENGTH.test(p) && !p.startsWith('-')))) continue;
      }
      if (/^(width|height|min-width)$/.test(prop) && !(value === 'auto' || (LENGTH.test(value) && !value.startsWith('-')))) continue;
      if (prop === 'line-height' && !/^(normal|\d*\.?\d+(px|em|%)?)$/i.test(value)) continue;
      if (prop === 'white-space' && !/^(normal|pre|pre-wrap|pre-line|nowrap)$/i.test(value)) continue;
      if (/^border/.test(prop) && !/^[\w\s#(),.%-]+$/.test(value)) continue;
      out.push(`${prop}: ${value}`);
    }
    return out.join('; ');
  }

  // ---------------------------------------------------------------- 網址分類
  const GUID = /\/_apis\/wit\/attachments\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:[/?#]|$)/i;

  function resolveUrl(raw, base) {
    try { return new URL(String(raw || '').trim(), base || undefined); } catch { return null; }
  }

  /** 連結：http/https/mailto；同一個 TFS 的工項連結回傳 workItemId */
  function classifyLink(raw, base) {
    const u = resolveUrl(raw, base);
    if (!u) return null;
    if (u.protocol === 'mailto:') return { href: u.href };
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    const out = { href: u.href };
    const b = resolveUrl(base);
    if (b && u.origin === b.origin) {
      const m = /\/_workitems\/(?:edit|view)\/(\d{1,10})(?:[/?#]|$)/i.exec(u.pathname) || /[?&]id=(\d{1,10})/.exec(u.search);
      if (m && /_workitems/i.test(u.pathname)) out.workItemId = Number(m[1]);
    }
    return out;
  }

  /** 圖片：tfs（同源附件，Worker 下載）／data（內嵌）／external（不載入）／null（移除） */
  function classifyImage(raw, base) {
    const s = String(raw || '').trim();
    if (/^data:/i.test(s)) return IMG_DATA.test(s) && s.length <= MAX_DATA_IMG ? { kind: 'data', src: s } : null;
    const u = resolveUrl(s, base);
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    const b = resolveUrl(base);
    if (b && u.origin === b.origin && GUID.test(u.pathname)) {
      return { kind: 'tfs', src: u.href, name: u.searchParams.get('fileName') || u.searchParams.get('filename') || '' };
    }
    return { kind: 'external', src: u.href };
  }

  // ---------------------------------------------------------------- 顏色（深淺主題可讀性）
  const NAMED = { black: [0, 0, 0], white: [255, 255, 255], red: [255, 0, 0], green: [0, 128, 0], blue: [0, 0, 255], yellow: [255, 255, 0], navy: [0, 0, 128], maroon: [128, 0, 0], gray: [128, 128, 128], grey: [128, 128, 128], silver: [192, 192, 192], purple: [128, 0, 128], teal: [0, 128, 128], olive: [128, 128, 0], darkblue: [0, 0, 139], darkred: [139, 0, 0], darkgreen: [0, 100, 0], windowtext: [0, 0, 0], window: [255, 255, 255], whitesmoke: [245, 245, 245], lightgray: [211, 211, 211], lightgrey: [211, 211, 211], gainsboro: [220, 220, 220], ivory: [255, 255, 240], beige: [245, 245, 220], lightyellow: [255, 255, 224], aliceblue: [240, 248, 255] };
  function parseColor(v) {
    const s = String(v || '').trim().toLowerCase();
    if (NAMED[s]) return NAMED[s];
    let m = /^#([0-9a-f]{3,8})$/.exec(s);
    if (m) {
      let h = m[1];
      if (h.length === 3 || h.length === 4) h = h.slice(0, 3).split('').map((c) => c + c).join('');
      if (h.length < 6) return null;
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
    }
    m = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(s);
    if (m) {
      if (m[4] !== undefined && parseFloat(m[4]) === 0) return null;
      return [Number(m[1]), Number(m[2]), Number(m[3])];
    }
    return null;
  }
  function luminance(rgb) {
    const c = rgb.map((x) => { const v = x / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }

  /**
   * 依主題調整顏色，避免「深色主題 + 黑色文字」或「淺色主題 + 白色文字」看不到：
   *   沒有背景色襯底時，過暗（深色主題）或過亮（淺色主題）的文字顏色改回主題文字色；
   *   有明顯背景色的區塊（例如 Word 貼上的淺色底），文字預設改用與底色對比的顏色。
   */
  function adaptColors(rootEl, theme) {
    const dark = theme !== 'light';
    const walk = (node, bgLum) => {
      for (const elx of node.children) {
        let lum = bgLum;
        const st = elx.style;
        const bg = st && st.backgroundColor ? parseColor(st.backgroundColor) : null;
        if (bg) {
          lum = luminance(bg);
          if (!st.color) st.color = lum > 0.45 ? '#1f2328' : '#e6edf3';
        }
        if (st && st.color) {
          const c = parseColor(st.color);
          if (c) {
            const cl = luminance(c);
            const ref = lum === null ? (dark ? 0.02 : 0.95) : lum;
            const contrast = (Math.max(cl, ref) + 0.05) / (Math.min(cl, ref) + 0.05);
            if (contrast < 2.2) {
              if (lum === null) st.removeProperty('color');
              else st.color = lum > 0.45 ? '#1f2328' : '#e6edf3';
            }
          }
        }
        walk(elx, lum);
      }
    };
    walk(rootEl, null);
  }

  // ---------------------------------------------------------------- DOMPurify
  let purifier = null;
  let current = { base: '' };
  let mentionNodes = new WeakSet();
  function getPurifier() {
    if (purifier) return purifier;
    const DP = root.DOMPurify;
    if (!DP || typeof DP.sanitize !== 'function' || !DP.isSupported) throw new Error('HTML 清理元件（DOMPurify）無法使用');
    purifier = DP(root);
    purifier.addHook('uponSanitizeAttribute', (node, data) => {
      const name = data.attrName;
      if (/^on/i.test(name)) { data.keepAttr = false; return; }
      // TFS 的 @提及：<a href="#" data-vss-mention="...">@名字</a>。記下來，稍後改為不可點的提及標記（屬性本身仍會被移除）
      if (name === 'data-vss-mention' && node.nodeName === 'A') { mentionNodes.add(node); return; }
      if (name === 'style') {
        const v = filterStyle(data.attrValue);
        if (v) data.attrValue = v; else data.keepAttr = false;
      }
      if (name === 'color' || name === 'face') {
        if (node.nodeName !== 'FONT') data.keepAttr = false;
      }
      if ((name === 'width' || name === 'height') && !/^\d{1,5}%?$/.test(String(data.attrValue).trim())) data.keepAttr = false;
    });
    purifier.addHook('afterSanitizeAttributes', (node) => {
      const tag = node.nodeName;
      if (tag === 'A') {
        const raw = node.getAttribute('href');
        node.removeAttribute('href');
        node.removeAttribute('target');
        if (mentionNodes.has(node)) { node.setAttribute('class', 'rt-mention'); return; }
        const link = raw ? classifyLink(raw, current.base) : null;
        if (link) {
          node.setAttribute('data-rt-href', link.href);
          if (link.workItemId) node.setAttribute('data-rt-wi', String(link.workItemId));
          node.setAttribute('role', 'link');
          node.setAttribute('tabindex', '0');
          node.setAttribute('class', 'rt-link');
          if (!node.getAttribute('title')) node.setAttribute('title', link.href);
        }
      } else if (tag === 'IMG') {
        const raw = node.getAttribute('src');
        node.removeAttribute('src'); // 清理階段就移除：不會自動載入任何網址
        const img = raw ? classifyImage(raw, current.base) : null;
        if (!img) { node.setAttribute('data-rt-kind', 'invalid'); return; }
        node.setAttribute('data-rt-kind', img.kind);
        node.setAttribute('data-rt-src', img.src);
        if (img.name) node.setAttribute('data-rt-name', img.name);
      } else if (tag === 'FONT') {
        const c = node.getAttribute('color');
        node.removeAttribute('color');
        if (c && COLOR.test(c.trim())) node.style.color = c.trim();
        const f = node.getAttribute('face');
        node.removeAttribute('face');
        if (f && /^[\w\s,'"-]+$/.test(f)) node.style.fontFamily = f;
      }
      if (node.hasAttribute && node.hasAttribute('border') && tag !== 'TABLE') node.removeAttribute('border');
    });
    return purifier;
  }

  const CONFIG = {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    FORBID_TAGS,
    FORBID_ATTR: ['id', 'name', 'class', 'srcset', 'action', 'formaction', 'xlink:href', 'background', 'ping'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
    KEEP_CONTENT: true,
    WHOLE_DOCUMENT: false,
    RETURN_DOM_FRAGMENT: true,
    SANITIZE_DOM: true,
    ADD_DATA_URI_TAGS: ['img']
  };

  /**
   * 清理並轉成可放進畫面的 DocumentFragment。
   * opts.base：TFS Collection 網址（判斷同源附件與工項連結）；opts.theme：'dark' | 'light'
   */
  function render(html, opts = {}) {
    const p = getPurifier();
    current = { base: opts.base || '' };
    let frag;
    try {
      // <base> 會在 DOMPurify 解析用的文件中改變網址基準（並觸發 CSP base-uri），解析前先移除；其餘交給白名單
      frag = p.sanitize(String(html || '').replace(/<base\b[^>]*>/gi, ''), CONFIG);
    } finally {
      current = { base: '' };
      mentionNodes = new WeakSet();
    }
    const wrap = document.createElement('div');
    wrap.appendChild(frag);
    // 表格外包一層，可獨立水平捲動，不撐開側邊欄
    for (const t of [...wrap.querySelectorAll('table')]) {
      const box = document.createElement('div');
      box.className = 'rt-table';
      t.parentNode.insertBefore(box, t);
      box.appendChild(t);
      t.removeAttribute('width');
      t.style.removeProperty('width');
    }
    for (const pre of wrap.querySelectorAll('pre')) pre.classList.add('rt-pre');
    // 圖片改為預留空間的容器，由面板延遲載入
    for (const img of [...wrap.querySelectorAll('img')]) {
      const kind = img.getAttribute('data-rt-kind');
      if (kind === 'invalid' || !kind) { img.replaceWith(document.createTextNode(img.getAttribute('alt') ? `[圖片：${img.getAttribute('alt')}]` : '[圖片]')); continue; }
      const box = document.createElement('span');
      box.className = `rt-imgbox is-${kind}`;
      box.setAttribute('data-kind', kind);
      box.setAttribute('data-src', img.getAttribute('data-rt-src'));
      if (img.getAttribute('data-rt-name')) box.setAttribute('data-name', img.getAttribute('data-rt-name'));
      const w = Number(img.getAttribute('width')) || 0;
      const h = Number(img.getAttribute('height')) || 0;
      if (w > 0 && h > 0) { box.style.aspectRatio = `${w} / ${h}`; box.style.width = `${Math.min(w, 2000)}px`; }
      const alt = img.getAttribute('alt') || '';
      const title = img.getAttribute('title') || '';
      const clean = document.createElement('img');
      clean.className = 'rt-img';
      clean.alt = alt;
      if (title) clean.title = title;
      clean.decoding = 'async';
      clean.loading = 'lazy';
      clean.draggable = false;
      box.appendChild(clean);
      img.replaceWith(box);
    }
    adaptColors(wrap, opts.theme || 'dark');
    const out = document.createDocumentFragment();
    while (wrap.firstChild) out.appendChild(wrap.firstChild);
    return out;
  }

  /** HTML 轉純文字（不經 innerHTML；用於搜尋或摘要） */
  function toText(html) {
    const frag = render(html, {});
    const div = document.createElement('div');
    div.appendChild(frag);
    return (div.textContent || '').replace(/\s+\n/g, '\n').trim();
  }

  root.TfsRich = { render, toText, filterStyle, classifyLink, classifyImage, parseColor, luminance, version: () => (root.DOMPurify && root.DOMPurify.version) || '' };
})(typeof window !== 'undefined' ? window : globalThis);

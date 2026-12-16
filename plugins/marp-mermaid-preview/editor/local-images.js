// A folder selected by the reader is the only source of local file access.
// No filesystem paths, network proxy or additional Orca permissions are used.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LocalImages = api;
})(globalThis, function () {
  'use strict';

  const MIME = { svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon' };
  const EMPTY = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const normalizeText = text => text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n$/, '');

  function normalizePath(path) {
    const parts = [];
    for (const part of path.replace(/\\/g, '/').split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') { if (!parts.length) return null; parts.pop(); }
      else parts.push(part.normalize('NFC'));
    }
    return parts.join('/');
  }

  function localReference(value) {
    const source = String(value || '').trim();
    if (!source || source.startsWith('#') || /^(?:data:|blob:|https?:|\/\/)/i.test(source)) return null;
    if (/^[a-z][a-z\d+.-]*:/i.test(source) || /^[\/\\]/.test(source)) return { source, error: '請改用相對路徑' };
    const cut = source.search(/[?#]/);
    const path = cut < 0 ? source : source.slice(0, cut);
    const hash = source.indexOf('#');
    try {
      const decoded = decodeURIComponent(path).replace(/\\/g, '/');
      if (/[\u0000-\u001f]/.test(decoded) || /^[a-z][a-z\d+.-]*:|^\//i.test(decoded)) throw new Error();
      return { source, path: decoded, fragment: hash < 0 ? '' : source.slice(hash) };
    } catch { return { source, error: '圖片路徑編碼不正確' }; }
  }

  function createStore({ createURL = file => URL.createObjectURL(file), revokeURL = url => URL.revokeObjectURL(url) } = {}) {
    let files = new Map();
    let folded = new Map();
    let urls = new Map();
    let sourceDirectory = '';
    let folder = '';
    let revision = 0;
    let baseWarning = '';
    function clear() {
      revision++;
      for (const url of urls.values()) revokeURL(url);
      urls = new Map(); files = new Map(); folded = new Map();
      folder = ''; sourceDirectory = ''; baseWarning = '';
    }
    function add(map, key, file) {
      if (map.has(key) && map.get(key) !== file) map.set(key, null);
      else if (!map.has(key)) map.set(key, file);
    }
    async function select(input, markdown) {
      clear();
      const current = revision;
      const selected = [...input];
      if (!selected.length) return;
      const first = selected[0].webkitRelativePath || selected[0].name;
      folder = first.includes('/') ? first.split('/')[0] : '所選資料夾';
      const documents = [];
      for (const file of selected) {
        const original = (file.webkitRelativePath || file.name).replace(/\\/g, '/');
        const path = normalizePath(file.webkitRelativePath ? original.split('/').slice(1).join('/') : original);
        if (!path) continue;
        const extension = file.name.split('.').pop().toLowerCase();
        if (MIME[extension]) {
          add(files, path, file); add(folded, path.toLowerCase(), file);
          // Also accept choosing just the image folder: 架構圖/a.svg then resolves.
          add(files, normalizePath(original), file); add(folded, normalizePath(original).toLowerCase(), file);
        } else if (/^(md|markdown|marp|mmd|mermaid)$/.test(extension) && file.size <= 4 * 1024 * 1024) {
          documents.push({ path, file });
        }
      }
      // Identifying the document within a selected parent supports ../assets as well.
      // Folder selection grants access; nothing is read outside that selection.
      const matches = [];
      if (documents.length <= 64) {
        for (const item of documents) {
          if (normalizeText(await item.file.text()) === normalizeText(markdown)) matches.push(item.path);
          if (revision !== current) return;
        }
      }
      const directories = new Set(matches.map(path => path.split('/').slice(0, -1).join('/')));
      if (directories.size === 1) sourceDirectory = [...directories][0];
      else if (directories.size > 1) baseWarning = '找到多份相同文件，請改選目前 Markdown 所在的資料夾。';
    }
    function resolve(value) {
      const ref = localReference(value);
      if (!ref) return null;
      if (ref.error) return { ...ref, error: ref.error };
      const path = normalizePath([sourceDirectory, ref.path].filter(Boolean).join('/'));
      if (!path) return { ...ref, error: '圖片超出所選資料夾範圍，請選擇文件與圖片的共同上層資料夾' };
      let file = files.has(path) ? files.get(path) : folded.get(path.toLowerCase());
      if (file === null) return { ...ref, error: '有多個同名路徑，無法確定圖片' };
      if (!file) return { ...ref, error: folder ? '所選資料夾內找不到圖片' : '請先載入圖片資料夾' };
      if (file.size > 32 * 1024 * 1024) return { ...ref, error: '單張圖片超過 32 MiB' };
      if (!urls.has(file)) {
        const mime = MIME[file.name.split('.').pop().toLowerCase()];
        urls.set(file, createURL(new Blob([file], { type: mime })));
      }
      return { ...ref, url: urls.get(file) + ref.fragment };
    }
    return { select, resolve, clear, get folder() { return folder; }, get baseWarning() { return baseWarning; } };
  }

  async function apply(container, store) {
    const stats = { total: 0, loaded: 0, missing: [] };
    const decoding = [];
    function resource(value, setter) {
      const result = store.resolve(value);
      if (!result) return false;
      stats.total++;
      if (result.error) {
        setter(EMPTY);
        stats.missing.push({ source: result.path || result.source, reason: result.error });
      } else {
        setter(result.url);
        // Images inside an inert <template> cannot decode until attached. Probe in the
        // active document, keeping the rendered fragment inert until all URLs are safe.
        const probe = new Image();
        probe.src = result.url;
        decoding.push(probe.decode().then(() => stats.loaded++, () => stats.missing.push({ source: result.path || result.source, reason: '圖片格式無法解碼或內容已損毀' })));
      }
      return true;
    }
    for (const image of container.querySelectorAll('img[src], image[href], image[xlink\\:href]')) {
      const attr = image.hasAttribute('src') ? 'src' : image.hasAttribute('href') ? 'href' : 'xlink:href';
      resource(image.getAttribute(attr), url => image.setAttribute(attr, url));
    }
    // Marp backgrounds are generated as CSS URLs; normal <img> handling alone misses them.
    const rewriteCSS = text => text.replace(/url\(\s*(?:"([^"\n]*)"|'([^'\n]*)'|([^\s)]+))\s*\)/gi, (match, double, single, bare) => {
      let replacement = match;
      resource(double ?? single ?? bare, url => { replacement = `url(${JSON.stringify(url)})`; });
      return replacement;
    });
    for (const element of container.querySelectorAll('[style]')) {
      const before = element.getAttribute('style');
      const after = rewriteCSS(before);
      if (before !== after) element.setAttribute('style', after);
    }
    for (const element of container.querySelectorAll('style')) element.textContent = rewriteCSS(element.textContent);
    await Promise.all(decoding);
    return stats;
  }
  return { localReference, normalizePath, createStore, apply };
});

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ReadingPosition = api;
})(globalThis, function () {
  'use strict';
  const blocks = 'h1,h2,h3,h4,h5,h6,p,pre,table,tr,ul,ol,blockquote,img,.mermaid-diagram-wrapper';
  const key = element => element.id ? `id:${element.id}` : `${element.tagName}:${element.getAttribute('alt') || element.textContent.replace(/\s+/g, ' ').trim().slice(0, 160)}`;
  const candidates = (container, mode) => [...container.querySelectorAll(mode === 'marp' ? '.marpit > svg' : blocks)];

  function capture(viewport, container, mode, currentSlide = 1) {
    const top = viewport.getBoundingClientRect().top;
    const nodes = candidates(container, mode);
    const single = mode === 'marp' && container.classList.contains('mode-single');
    let anchor = null, distance = Infinity;
    for (const node of nodes) {
      const rect = node.getBoundingClientRect();
      if (!rect.height || rect.bottom <= top || rect.top >= top + viewport.clientHeight) continue;
      if (Math.abs(rect.top - top) < distance) { anchor = node; distance = Math.abs(rect.top - top); }
    }
    const anchorKey = anchor ? key(anchor) : null;
    return {
      scrollTop: viewport.scrollTop, scrollLeft: viewport.scrollLeft, single,
      key: anchorKey,
      occurrence: anchor ? nodes.filter(node => key(node) === anchorKey).indexOf(anchor) : 0,
      offset: anchor ? anchor.getBoundingClientRect().top - top : 0,
      slide: mode === 'marp' && anchor ? nodes.indexOf(anchor) + 1 : currentSlide
    };
  }

  function slideNumber(container, state, fallback = 1) {
    const slides = candidates(container, 'marp');
    const matched = state?.key ? slides.findIndex(node => key(node) === state.key) : -1;
    return Math.max(1, Math.min(slides.length || 1, matched >= 0 ? matched + 1 : state?.slide || fallback));
  }

  function restore(viewport, container, mode, state) {
    if (!state) return;
    viewport.scrollLeft = state.scrollLeft;
    if (mode === 'marp' && container.classList.contains('mode-single')) {
      viewport.scrollTop = state.single ? state.scrollTop : 0;
      return;
    }
    const nodes = candidates(container, mode);
    let anchor = state.key ? nodes.filter(node => key(node) === state.key)[state.occurrence] : null;
    if (!anchor && mode === 'marp') anchor = nodes[Math.min(nodes.length, state.slide) - 1];
    if (anchor) {
      viewport.scrollTop += anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top - state.offset;
    } else viewport.scrollTop = state.scrollTop;
  }
  return { capture, restore, slideNumber };
});

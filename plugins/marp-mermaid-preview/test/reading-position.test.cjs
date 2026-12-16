const test = require('node:test');
const assert = require('node:assert/strict');
const { capture, restore, slideNumber } = require('../editor/reading-position.js');
function scene(definitions, scrollTop, single = false) {
  const viewport = { scrollTop, scrollLeft: 12, clientHeight: 400, getBoundingClientRect: () => ({ top: 100 }) };
  const nodes = definitions.map(([text, position, height = 90]) => ({
    tagName: 'H2', textContent: text, id: '', getAttribute: () => null,
    getBoundingClientRect: () => ({ top: 100 + position - viewport.scrollTop, bottom: 100 + position - viewport.scrollTop + height, height })
  }));
  const container = { querySelectorAll: () => nodes, classList: { contains: () => single } };
  return { viewport, container };
}
test('A stable paragraph anchor compensates for inserted content above it', () => {
  const old = scene([['above', 0], ['reading', 700], ['below', 900]], 650);
  const state = capture(old.viewport, old.container, 'doc');
  const next = scene([['new', 0], ['above', 250], ['reading', 950], ['below', 1150]], 0);
  restore(next.viewport, next.container, 'doc', state);
  assert.equal(next.viewport.scrollTop, 900);
  assert.equal(next.viewport.scrollLeft, 12);
});
test('Repeated headings retain their occurrence instead of jumping to the first match', () => {
  const old = scene([['same', 0], ['same', 800]], 750);
  const state = capture(old.viewport, old.container, 'doc');
  assert.equal(state.occurrence, 1);
  const next = scene([['same', 100], ['same', 900]], 0);
  restore(next.viewport, next.container, 'doc', state);
  assert.equal(next.viewport.scrollTop, 850);
});
test('If a paragraph was deleted, retain the old offset rather than forcing the top', () => {
  const old = scene([['deleted', 800]], 750);
  const state = capture(old.viewport, old.container, 'doc');
  const next = scene([['replacement', 800]], 0);
  restore(next.viewport, next.container, 'doc', state);
  assert.equal(next.viewport.scrollTop, 750);
});
test('Marp matches slide content after insertion and clamps a deleted slide number', () => {
  const old = scene([['one', 0], ['two', 600]], 600);
  const state = capture(old.viewport, old.container, 'marp');
  assert.equal(state.slide, 2);
  const next = scene([['intro', 0], ['one', 600], ['two', 1200]], 0);
  assert.equal(slideNumber(next.container, state), 3);
  assert.equal(slideNumber(scene([['only', 0]], 0).container, { slide: 99 }), 1);
});
test('Switching from continuous to single view starts at the selected slide, not an old large scroll offset', () => {
  const current = scene([['two', 0]], 0, true);
  restore(current.viewport, current.container, 'marp', { scrollTop: 1800, scrollLeft: 0, single: false });
  assert.equal(current.viewport.scrollTop, 0);
});

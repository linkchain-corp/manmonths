import test from 'node:test';
import assert from 'node:assert/strict';
import { resolvePart } from '../src/ppt/package.js';
import { pictureGeometry } from '../src/ppt/background.js';

test('OPC paths resolve relative to the referencing part, including nested and absolute paths', () => {
  assert.equal(resolvePart('ppt/slides/slide1.xml', '../media/Slide%201.png'), 'ppt/media/Slide 1.png');
  assert.equal(resolvePart('ppt/slides/nested/s.xml', '../../media/a.png'), 'ppt/media/a.png');
  assert.equal(resolvePart('ppt/slides/s.xml', '/ppt/media/a.png'), 'ppt/media/a.png');
  assert.equal(resolvePart('ppt/presentation.xml', './slides/slide1.xml'), 'ppt/slides/slide1.xml');
});
test('Invalid internal relationships cannot escape the package or become network URLs', () => {
  for (const path of ['../../../outside', 'https://example.com/a', '%5cfoo', '../%00a', '%ZZ']) {
    assert.throws(() => resolvePart('ppt/slides/s.xml', path));
  }
});
test('Background crop maps source image to the slide destination rectangle', () => {
  assert.deepEqual(pictureGeometry({ l: .25, r: .25 }, { l: .1, r: .1 }, 960, 540), {
    left: 96, top: 0, width: 768, height: 540, imageWidth: 200, imageHeight: 100, imageLeft: -50, imageTop: -0
  });
  assert.throws(() => pictureGeometry({ l: .6, r: .4 }, {}, 960, 540));
  assert.throws(() => pictureGeometry({}, { t: 1 }, 960, 540));
  assert.throws(() => pictureGeometry({ l: NaN }, {}, 960, 540));
});

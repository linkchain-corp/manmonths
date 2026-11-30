// Build with esbuild and open ppt-package.html; no document or Orca settings are written.
import JSZip from 'jszip';
import { preparePresentation } from '../src/ppt/package.js';
import { configurePresentation, pictureGeometry } from '../src/ppt/background.js';
import { init } from 'pptx-preview';

const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const CT = 'application/vnd.openxmlformats-officedocument.presentationml.';
const pns = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const ans = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const cases = [];
const test = (name, run) => cases.push({ name, run });
function assert(value, message = 'assertion failed') { if (!value) throw new Error(message); }
const eq = (a, b) => assert(JSON.stringify(a) === JSON.stringify(b), `${JSON.stringify(a)} != ${JSON.stringify(b)}`);
async function rejects(run, pattern) {
  try { await run(); } catch (err) { assert(pattern.test(err.message), err.message); return; }
  throw new Error('Expected a failure');
}
async function fixture(edit = () => {}) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/ppt/presentation.xml" ContentType="${CT}presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="${CT}slide+xml"/></Types>`);
  zip.file('ppt/presentation.xml', `<p:presentation xmlns:p="${pns}" xmlns:r="${REL}"><p:sldIdLst><p:sldId id="256" r:id="r1"/></p:sldIdLst></p:presentation>`);
  zip.file('ppt/_rels/presentation.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="${REL}/slide" Target="slides/slide1.xml"/></Relationships>`);
  zip.file('ppt/slides/slide1.xml', `<p:sld xmlns:p="${pns}" xmlns:a="${ans}" xmlns:r="${REL}"><p:cSld/></p:sld>`);
  await edit(zip);
  const bytes = await zip.generateAsync({ type: 'uint8array' });
  const before = bytes.slice();
  const prepared = await preparePresentation(await JSZip.loadAsync(bytes), bytes);
  eq([...bytes], [...before]);
  return { prepared, zip };
}
test('Normal package and original bytes stay intact', async () => {
  const { prepared } = await fixture(); eq(prepared.slidePaths, ['ppt/slides/slide1.xml']); eq(prepared.ignoredMasters, 0);
});
test('Unused missing master declarations are ignored', async () => {
  const { prepared } = await fixture(async z => z.file('[Content_Types].xml', (await z.file('[Content_Types].xml').async('string')).replace('</Types>', `<Override PartName="/ppt/slideMasters/unused.xml" ContentType="${CT}slideMaster+xml"/></Types>`)));
  eq(prepared.ignoredMasters, 1);
  assert(!(await (await JSZip.loadAsync(prepared.buffer)).file('[Content_Types].xml').async('string')).includes('unused.xml'));
});
test('Referenced missing masters are required', async () => {
  await rejects(() => fixture(z => z.file('ppt/slides/_rels/slide1.xml.rels', `<Relationships><Relationship Id="m" Type="${REL}/slideMaster" Target="../slideMasters/missing.xml"/></Relationships>`)), /必要資源.*missing.xml/);
});
test('Missing slide is not reported as an empty deck', async () => {
  await rejects(() => fixture(z => z.remove('ppt/slides/slide1.xml')), /必要資源.*slide1.xml/);
});
test('Missing background image has an actionable filename', async () => {
  await rejects(() => fixture(z => z.file('ppt/slides/_rels/slide1.xml.rels', `<Relationships><Relationship Id="im" Type="${REL}/image" Target="../media/missing.png"/></Relationships>`)), /必要資源.*missing.png/);
});
test('Empty slide list is identified separately', async () => {
  await rejects(() => fixture(z => z.file('ppt/presentation.xml', `<p:presentation xmlns:p="${pns}"><p:sldIdLst/></p:presentation>`)), /沒有投影片.*清單為空/);
});
test('Malformed presentation XML is not swallowed', async () => {
  await rejects(() => fixture(z => z.file('ppt/presentation.xml', '<broken>')), /XML 格式錯誤/);
});
test('Missing slide relationship is diagnosed', async () => {
  await rejects(() => fixture(z => z.remove('ppt/_rels/presentation.xml.rels')), /缺少有效關聯/);
});
test('Missing non-master declaration is never ignored', async () => {
  await rejects(() => fixture(async z => z.file('[Content_Types].xml', (await z.file('[Content_Types].xml').async('string')).replace('</Types>', `<Override PartName="/ppt/theme/missing.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/></Types>`))), /不存在的必要檔案/);
});
test('Nested and URI-encoded relationship targets are resolved', async () => {
  const { prepared } = await fixture(z => {
    z.file('ppt/media/nested/Slide 1.png', new Uint8Array([1, 2, 3]));
    z.file('ppt/slides/_rels/slide1.xml.rels', `<Relationships><Relationship Id="im" Type="${REL}/image" Target="../media/nested/./Slide%201.png"/></Relationships>`);
  });
  const z = await JSZip.loadAsync(prepared.buffer);
  assert((await z.file('ppt/slides/_rels/slide1.xml.rels').async('string')).includes('/ppt/media/nested/Slide 1.png'));
});
test('External background image is refused in offline preview', async () => {
  await rejects(() => fixture(z => {
    z.file('ppt/slides/slide1.xml', `<p:sld xmlns:p="${pns}" xmlns:a="${ans}" xmlns:r="${REL}"><p:cSld><p:bg><p:bgPr><a:blipFill><a:blip r:link="im"/><a:stretch/></a:blipFill></p:bgPr></p:bg></p:cSld></p:sld>`);
    z.file('ppt/slides/_rels/slide1.xml.rels', `<Relationships><Relationship Id="im" Type="${REL}/image" Target="https://example.invalid/a.png" TargetMode="External"/></Relationships>`);
  }), /外部連結/);
});
test('Source crop, destination rectangle and invalid ranges', () => {
  eq(pictureGeometry({ l: .25, r: .25, t: .1, b: .4 }, { l: .1, t: .2 }, 1000, 500), {
    left: 100, top: 100, width: 900, height: 400, imageWidth: 200, imageHeight: 200, imageLeft: -50, imageTop: -20
  });
  return rejects(() => Promise.resolve(pictureGeometry({ l: .5, r: .5 }, {}, 100, 100)), /裁切或縮放/);
});
test('Slide ordering follows presentation references, not filenames', () => {
  const slides = [{ name: 'two' }, { name: 'one' }];
  const previewer = { pptx: { slides }, htmlRender: { _renderBackground() {} } };
  configurePresentation(previewer, { slidePaths: ['one', 'two'], backgrounds: new Map() });
  eq(previewer.pptx.slides.map(s => s.name), ['one', 'two']);
});
test('Inherited background keeps crop, zero alpha and pixel units', () => {
  const master = { name: 'master', background: { type: 'blipFill', base64: 'data:image/png;base64,AA==', alpha: 0 } };
  const slide = { name: 'slide', background: { type: 'none' }, slideLayout: { background: { type: 'none' } }, slideMaster: master };
  const previewer = { pptx: { slides: [slide] }, htmlRender: { renderPort: { width: 960, height: 540 }, _renderBackground() { throw new Error('wrong renderer'); } } };
  configurePresentation(previewer, { slidePaths: ['slide'], backgrounds: new Map([['master', { crop: { l: .5 } }]]) });
  const div = document.createElement('div'); previewer.htmlRender._renderBackground(slide, div);
  eq(div.firstChild.style.width, '960px'); eq(div.firstChild.style.opacity, '0'); eq(div.querySelector('img').style.left, '-100%');
});

// Optional public/synthetic fixture URL exercises the same third-party renderer as the editor.
const fixtureUrl = new URLSearchParams(location.search).get('fixture');
if (fixtureUrl) test('Ordinary deck: text, regular image, crop, background and slide order', async () => {
  const bytes = new Uint8Array(await (await fetch(fixtureUrl)).arrayBuffer());
  const prepared = await preparePresentation(await JSZip.loadAsync(bytes), bytes);
  const stage = document.getElementById('stage');
  const previewer = init(stage, { width: 960, mode: 'list' });
  await previewer.load(prepared.buffer); configurePresentation(previewer, prepared);
  eq(previewer.slideCount, 3);
  for (let i = 0; i < 3; i++) previewer.htmlRender.renderSlide(i);
  assert(stage.textContent.includes('Ordinary text slide'));
  eq(stage.querySelectorAll('.slide-background img').length, 2);
  const images = [...stage.querySelectorAll('img')]; await Promise.all(images.map(im => im.decode()));
  assert(images.every(im => im.naturalWidth > 0));
  eq(stage.querySelector('.pptx-preview-slide-wrapper-1 .slide-background img').style.left, '-100%');
  previewer.destroy();
});
const results = [];
for (const item of cases) {
  try { await item.run(); results.push({ name: item.name, pass: true }); }
  catch (err) { results.push({ name: item.name, pass: false, error: err.stack }); }
}
window.pptTestResults = results;
document.getElementById('results').textContent = JSON.stringify(results, null, 2);
document.title = results.some(r => !r.pass) ? 'FAIL: PPT regression' : `PASS: ${results.length} PPT tests`;

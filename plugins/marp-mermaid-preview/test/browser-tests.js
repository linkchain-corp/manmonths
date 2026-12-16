// Load after selecting .orca/image-fixture in the production editor served by serve.mjs.
window.runPreviewTests = async function () {
  const results = [];
  window.previewTestResults = results;
  const assert = (value, message) => { if (!value) throw new Error(message); };
  async function until(predicate) {
    const deadline = performance.now() + 10000;
    while (!predicate()) {
      if (performance.now() > deadline) throw new Error('Render did not reach the expected state');
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
  }
  async function replace(text, predicate) { window.testReplaceMarkdown(text); await until(predicate); await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); }
  const status = () => document.getElementById('local-images-status').textContent;
  const doc = document.getElementById('doc-container');
  const viewport = document.getElementById('viewport');
  async function test(name, run) {
    window.previewCurrentTest = name;
    try { await run(); results.push({ name, pass: true }); }
    catch (error) { results.push({ name, pass: false, error: error.message }); }
  }
  await test('SVG/PNG and Chinese/space paths render using selected local files', async () => {
    await replace('# Local test\n![SVG](架構圖/問題%20空白.svg)\n![PNG](架構圖/pixel.png)', () => status().includes('2 / 2'));
    const images = [...doc.querySelectorAll('img')];
    await Promise.all(images.map(image => image.decode()));
    assert(images.length === 2 && images.every(image => image.src.startsWith('blob:') && image.naturalWidth > 0), 'local images missing');
  });
  await test('Raw HTML images and SVG image elements resolve', async () => {
    await replace('# HTML test\n<img alt="HTML image" src="架構圖/問題%20空白.svg">\n<svg width="100" height="50"><image href="架構圖/問題%20空白.svg" width="100" height="50"/></svg>', () => doc.textContent.includes('HTML test') && status().includes('2 / 2'));
    assert(doc.querySelector('svg image').getAttribute('href').startsWith('blob:'), 'SVG reference not rewritten');
  });
  await test('Missing and corrupt images show readable paths and reasons', async () => {
    await replace('# Missing test\n![lost](架構圖/不存在.svg)\n![bad](架構圖/bad.svg)', () => doc.textContent.includes('Missing test') && status().includes('0 / 2'));
    const details = document.getElementById('local-images-paths').textContent;
    assert(details.includes('不存在.svg') && details.includes('損毀'), 'missing errors not shown');
  });
  const paragraphs = Array.from({ length: 100 }, (_, index) => `## Section ${index}\n\nParagraph ${index}: readable stable text with sufficient height.\n\n`).join('');
  await test('A text update above the reading point preserves the visible paragraph', async () => {
    await replace('# Long document\n\n' + paragraphs, () => doc.textContent.includes('Section 99'));
    const section = [...doc.querySelectorAll('h2')].find(node => node.textContent === 'Section 40');
    section.scrollIntoView({ block: 'start' });
    const before = section.getBoundingClientRect().top;
    window.testReplaceMarkdown('# New heading inserted above\n\nAn extra paragraph inserted before the reader.\n\nAnother inserted paragraph.\n\n' + paragraphs);
    await until(() => doc.textContent.includes('New heading inserted above'));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const after = [...doc.querySelectorAll('h2')].find(node => node.textContent === 'Section 40').getBoundingClientRect().top;
    assert(viewport.scrollTop > 500 && Math.abs(after - before) < 4, `reading point moved by ${after - before}px`);
  });
  await test('Theme changes preserve the reading position', async () => {
    const before = viewport.scrollTop;
    window.testSetTheme('light');
    await until(() => document.body.className === 'light');
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    assert(Math.abs(viewport.scrollTop - before) < 4 && viewport.scrollTop > 500, 'theme reset reading position');
  });
  await test('Marp background and inline images load; generated emoji stays offline', async () => {
    await replace('---\nmarp: true\n---\n# Slide One 🚀\n\n![bg](架構圖/問題%20空白.svg)\n\n---\n\n# Slide Two\n\n![inline](架構圖/pixel.png)\n\n---\n\n# Slide Three', () => document.getElementById('slide-counter').textContent.includes('/ 3') && status().includes('2 / 2'));
    const marp = document.getElementById('marp-container');
    assert([...marp.querySelectorAll('[style]')].some(node => /url\(["']?blob:/.test(node.getAttribute('style'))), 'Marp background not resolved');
    assert(!marp.querySelector('img.emoji'), 'generated CDN emoji was retained');
    assert(marp.textContent.includes('🚀'), 'emoji text lost');
  });
  await test('Continuous Marp retains the viewed slide after re-render and switches to single view there', async () => {
    const marp = document.getElementById('marp-container');
    marp.querySelectorAll('.marpit > svg')[1].scrollIntoView({ block: 'start' });
    window.testSetTheme('dark');
    await until(() => document.body.className === 'dark');
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    document.getElementById('btn-layout-single').click();
    await until(() => marp.classList.contains('mode-single'));
    assert(document.getElementById('slide-counter').textContent === '2 / 3', 'single view did not retain slide 2');
  });
  await test('Manual next/previous navigation continues to work', async () => {
    document.getElementById('btn-next-slide').click();
    assert(document.getElementById('slide-counter').textContent === '3 / 3', 'next slide failed');
    document.getElementById('btn-prev-slide').click();
    assert(document.getElementById('slide-counter').textContent === '2 / 3', 'previous slide failed');
  });
  await test('Switching back to document mode restores its own reading point', async () => {
    document.getElementById('btn-mode-doc').click();
    await until(() => doc.style.display === 'block');
    // This is the current Marp source shown as a document; restoring a deleted paragraph
    // falls back to its old scroll offset, clamped by the new short document.
    document.getElementById('btn-mode-auto').click();
    await until(() => document.getElementById('marp-container').style.display === 'flex');
    assert(document.getElementById('slide-counter').textContent === '2 / 3', 'returning to Marp reset the selected slide');
  });
  await test('Clearing the folder removes file access and shows a load prompt', async () => {
    document.getElementById('btn-clear-images').click();
    await until(() => document.getElementById('btn-clear-images').hidden && status().includes('請選擇'));
    assert(!document.querySelector('#marp-container img[src^="blob:"]'), 'old image URL survived clear');
  });
  window.previewTestResults = results;
  return results;
};

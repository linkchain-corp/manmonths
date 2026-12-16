import TurndownService from './vendor/turndown.cjs';

const clean = (s) => String(s || '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').trim();
const label = (s) => clean(s).replace(/[\[\]\\]/g, '\\$&').replace(/\s+/g, ' ');

function safeUrl(raw, baseUrl) {
  if (!String(raw || '').trim()) return '';
  try {
    const url = new URL(raw, baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
    return url.href.replace(/[()<>]/g, (c) => encodeURIComponent(c));
  } catch { return ''; }
}

/** HTML is parsed locally; no scripts, styles, images or links are executed or fetched. */
export function descriptionMarkdown(html, { baseUrl = '' } = {}) {
  const images = [];
  const converter = new TurndownService({ headingStyle: 'atx', bulletListMarker: '-', codeBlockStyle: 'fenced' });
  converter.remove(['script', 'style', 'iframe', 'object', 'embed', 'svg', 'noscript']);
  converter.addRule('links', {
    filter: 'a',
    replacement: (content, node) => {
      const url = safeUrl(node.getAttribute('href') || '', baseUrl);
      return url ? `[${content || url}](${url})` : content;
    }
  });
  converter.addRule('images', {
    filter: 'img',
    replacement: (_, node) => {
      const alt = label(node.getAttribute('alt') || node.getAttribute('title') || '工項圖片');
      const url = safeUrl(node.getAttribute('src') || '', baseUrl);
      images.push({ alt, url });
      return url ? `![${alt}](${url})` : `[${alt}：圖片內容請見原始工項]`;
    }
  });
  converter.addRule('strikethrough', { filter: ['del', 's', 'strike'], replacement: (content) => `~~${content}~~` });
  converter.addRule('tables', {
    filter: 'table',
    replacement: (_, table) => {
      const rows = Array.from(table.querySelectorAll('tr')).filter((row) => {
        let parent = row.parentNode;
        while (parent && parent.nodeName !== 'TABLE') parent = parent.parentNode;
        return parent === table;
      });
      const grid = [];
      let header = false;
      rows.forEach((row, y) => {
        const cells = Array.from(row.childNodes).filter((n) => ['TD', 'TH'].includes(n.nodeName));
        if (y === 0) header = cells.length > 0 && cells.every((n) => n.nodeName === 'TH');
        grid[y] ||= [];
        let x = 0;
        for (const cell of cells) {
          while (grid[y][x] !== undefined) x++;
          // Convert each cell separately to retain links, emphasis, lists and images.
          const text = converter.turndown(cell.innerHTML).trim().replace(/\|/g, '\\|').replace(/[ \t]*\n+[ \t]*/g, '<br>');
          const width = Math.max(1, Math.min(100, Math.floor(Number(cell.getAttribute('colspan'))) || 1));
          const height = Math.max(1, Math.min(rows.length - y, Math.floor(Number(cell.getAttribute('rowspan'))) || 1));
          for (let dy = 0; dy < height; dy++) {
            grid[y + dy] ||= [];
            for (let dx = 0; dx < width; dx++) grid[y + dy][x + dx] = dx === 0 ? text : '';
          }
          x += width;
        }
      });
      const columns = grid.reduce((max, row) => Math.max(max, row.length), 0);
      if (!columns) return '';
      const line = (row) => `| ${Array.from({ length: columns }, (_, i) => row[i] || '').join(' | ')} |`;
      const headings = header ? grid.shift() : Array.from({ length: columns }, (_, i) => `欄 ${i + 1}`);
      return `\n\n${[line(headings), line(Array(columns).fill('---')), ...grid.map(line)].join('\n')}\n\n`;
    }
  });
  const markdown = clean(converter.turndown(String(html || ''))).replace(/\n{3,}/g, '\n\n');
  // Table conversion visits cells twice; report each image source once.
  const seen = new Set();
  return { markdown, images: images.filter((image) => {
    const key = `${image.url}|${image.alt}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }) };
}

/** Keep whole Markdown blocks, including a whole table or fenced code block. */
export function limitMarkdown(markdown, max) {
  const text = String(markdown || '').trim();
  if (text.length <= max) return text;
  const note = '（內容過長，後續區塊已省略；完整內容請見原始工項。）';
  const blocks = [];
  let block = [];
  let fence = '';
  for (const line of text.split('\n')) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && !fence) fence = marker;
    else if (marker && fence && marker[0] === fence[0] && marker.length >= fence.length) fence = '';
    if (!line.trim() && !fence) { if (block.length) blocks.push(block.join('\n')); block = []; }
    else block.push(line);
  }
  if (block.length) blocks.push(block.join('\n'));
  let result = '';
  for (const part of blocks) {
    const next = result ? `${result}\n\n${part}` : part;
    if (next.length + note.length + 2 > max) break;
    result = next;
  }
  return result ? `${result}\n\n${note}` : note;
}

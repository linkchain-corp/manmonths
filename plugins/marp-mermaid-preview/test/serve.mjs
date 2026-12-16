// Serve the production editor with the documented, text-only Orca document API.
// Optional --document PATH stays local and is never included in release artifacts.
import http from 'node:http';
import path from 'node:path';
import { readFile, realpath, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const argument = process.argv.indexOf('--document');
const source = argument >= 0 ? process.argv[argument + 1] : null;
const sample = '# 圖片回歸測試\n\n![中文 SVG](架構圖/問題%20空白.svg)\n\n![小圖](架構圖/pixel.png)\n';
http.createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    let data, type;
    if (pathname === '/document') {
      data = source ? await readFile(source) : sample; type = 'text/plain; charset=utf-8';
    } else if (pathname === '/test-host.js') {
      data = `window.testReady=false;let replace,theme;window.orca={document:{session:async()=>{const response=await fetch('/document');if(!response.ok)throw new Error('Test document unavailable');return{value:await response.text(),onReplace:fn=>{replace=fn;window.testReady=true;}}}},on:(event,fn)=>{if(event==='theme')theme=fn;return{dispose(){}}}};window.testReplaceMarkdown=text=>replace(text);window.testSetTheme=colorScheme=>theme({colorScheme});`;
      type = 'text/javascript';
    } else {
      const file = await realpath(path.join(root, decodeURIComponent(pathname)));
      if (!file.startsWith(root + path.sep) || !(await stat(file)).isFile()) throw new Error('Not found');
      data = await readFile(file);
      type = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.html') ? 'text/html' : 'text/css';
      if (file === path.join(root, 'editor', 'index.html')) data = data.toString().replace('<script src="vendor/marp-core.bundle.js">', '<script src="/test-host.js"></script><script src="vendor/marp-core.bundle.js">');
    }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self';" }); res.end(data);
  } catch { res.writeHead(404); res.end('Not found'); }
}).listen(18727, '127.0.0.1', () => console.log('Local editor: http://127.0.0.1:18727/editor/index.html'));

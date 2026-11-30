// Only the in-memory ZIP is normalized. Never write back to the document session.
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
const MASTER = 'application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';

export function resolvePart(source, target) {
  if (!target || /[?#\\]/.test(target) || /^[a-z][a-z\d+.-]*:/i.test(target)) {
    throw new Error(`無法解析簡報內部路徑：${target}`);
  }
  let decoded;
  try { decoded = decodeURIComponent(target); } catch { throw new Error(`無效的簡報內部路徑：${target}`); }
  if (/[\\\0?#]/.test(decoded)) throw new Error(`無效的簡報內部路徑：${target}`);
  const parts = decoded.startsWith('/') ? [] : source.split('/').slice(0, -1);
  for (const part of decoded.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) throw new Error(`簡報內部路徑超出封裝範圍：${target}`);
      parts.pop();
    } else parts.push(part);
  }
  return parts.join('/');
}

function xml(text, path) {
  if (/<!DOCTYPE/i.test(text)) throw new Error(`不支援含 DOCTYPE 的簡報 XML：${path}`);
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error(`簡報 XML 格式錯誤：${path}`);
  return doc;
}

const elements = (doc, name) => [...doc.getElementsByTagNameNS('*', name)];
const relPath = (part) => part.replace(/([^/]+)$/, '_rels/$1.rels');

/** Validate the reachable package graph, remove unused missing masters, normalize targets. */
export async function preparePresentation(zip, bytes) {
  async function read(path) {
    const file = zip.file(path);
    if (!file) throw new Error(`簡報缺少必要檔案：${path}`);
    return xml(await file.async('string'), path);
  }
  const presentation = await read('ppt/presentation.xml');
  const types = await read('[Content_Types].xml');
  const references = elements(presentation, 'sldId');
  if (!references.length) throw new Error('這份簡報沒有投影片（投影片清單為空）。');
  const queue = ['ppt/presentation.xml'];
  const visited = new Set();
  const relationships = new Map();
  const backgrounds = new Map();
  let changed = false;
  const serializer = new XMLSerializer();
  while (queue.length) {
    const source = queue.shift();
    if (visited.has(source)) continue;
    visited.add(source);
    const file = zip.file(relPath(source));
    const rels = new Map();
    if (file) {
      const doc = xml(await file.async('string'), relPath(source));
      let normalized = false;
      for (const rel of elements(doc, 'Relationship')) {
        const id = rel.getAttribute('Id');
        if (rel.getAttribute('TargetMode') === 'External') {
          rels.set(id, { external: true, type: rel.getAttribute('Type') });
          continue;
        }
        const target = resolvePart(source, rel.getAttribute('Target'));
        if (!zip.file(target)) throw new Error(`簡報缺少必要資源：${target}（由 ${source} 引用）`);
        rels.set(id, { target, type: rel.getAttribute('Type') });
        if (target.endsWith('.xml')) queue.push(target);
        // pptx-preview accepts absolute OPC paths and otherwise assumes exactly one ../.
        if (rel.getAttribute('Target') !== `/${target}`) {
          rel.setAttribute('Target', `/${target}`);
          normalized = true;
        }
      }
      if (normalized) {
        zip.file(relPath(source), serializer.serializeToString(doc));
        changed = true;
      }
    }
    relationships.set(source, rels);
    if (/^ppt\/(slides|slideLayouts|slideMasters)\//.test(source) && source.endsWith('.xml')) {
      const doc = await read(source);
      const bg = doc.getElementsByTagNameNS(P, 'bgPr')[0];
      const fill = bg && [...bg.children].find(el => el.namespaceURI === A && el.localName === 'blipFill');
      if (fill) {
        const blip = fill.getElementsByTagNameNS(A, 'blip')[0];
        const id = blip?.getAttributeNS(REL.slice(0, -1), 'embed');
        const link = blip?.getAttributeNS(REL.slice(0, -1), 'link');
        if (link || rels.get(id)?.external) throw new Error(`圖片背景使用外部連結，無法離線預覽：${source}`);
        if (!id || !rels.get(id)?.target) throw new Error(`圖片背景缺少圖片關聯：${source}`);
        const crop = fill.getElementsByTagNameNS(A, 'srcRect')[0];
        const stretch = fill.getElementsByTagNameNS(A, 'stretch')[0];
        if (!stretch) throw new Error(`尚不支援平鋪圖片背景：${source}`);
        backgrounds.set(source, {
          crop: Object.fromEntries(['l', 't', 'r', 'b'].map(k => [k, Number(crop?.getAttribute(k) || 0) / 100000]))
        });
      }
    }
  }
  const mainRels = relationships.get('ppt/presentation.xml');
  const slidePaths = references.map(ref => {
    const id = ref.getAttributeNS(REL.slice(0, -1), 'id');
    const rel = mainRels.get(id);
    if (!rel || rel.external || rel.type !== `${REL}slide`) throw new Error(`投影片清單缺少有效關聯：${id}`);
    return rel.target;
  });
  if (new Set(slidePaths).size !== slidePaths.length) throw new Error('投影片清單含有重複的投影片關聯。');
  let ignoredMasters = 0;
  for (const override of elements(types, 'Override')) {
    const path = resolvePart('', override.getAttribute('PartName'));
    if (zip.file(path)) continue;
    if (override.getAttribute('ContentType') !== MASTER || visited.has(path)) {
      throw new Error(`簡報內容清單列出不存在的必要檔案：${path}`);
    }
    override.remove();
    ignoredMasters++;
  }
  if (ignoredMasters) {
    zip.file('[Content_Types].xml', serializer.serializeToString(types));
    changed = true;
  }
  return {
    buffer: changed ? await zip.generateAsync({ type: 'arraybuffer' }) : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    slidePaths, backgrounds, ignoredMasters
  };
}

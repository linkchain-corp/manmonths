// 第四階段：工項詳情、關聯、附件、留言的純邏輯（不呼叫 TFS、不碰檔案系統，方便測試）。
//
// 安全原則：
// - TFS 回傳的 HTML 原樣交給面板，由面板以 DOMPurify 清理後才放進畫面（Worker 不組 HTML）。
// - 附件與內嵌圖片的網址一律先驗證「與 Collection 同源、且是工項附件 API」，再由 Worker 以
//   Collection 網址「重新組出」請求網址；不使用 TFS 內容中的網址直接發送帶認證的請求。
// - 下載檔名去除路徑、控制字元、Windows 保留名稱，避免路徑穿越與不安全的檔名。

// ---------------------------------------------------------------- 欄位
// 詳情頁「詳細內容」區塊：已知的 HTML 欄位依這個順序排列，其他 HTML 欄位（含自訂欄位）排在後面
export const RICH_FIELD_ORDER = [
  'System.Description',
  'Microsoft.VSTS.TCM.ReproSteps',
  'Microsoft.VSTS.Common.AcceptanceCriteria',
  'Microsoft.VSTS.TCM.SystemInfo',
  'Microsoft.VSTS.CMMI.Symptom',
  'Microsoft.VSTS.Common.Resolution',
  'Microsoft.VSTS.CMMI.ProposedFix',
  'Microsoft.VSTS.CMMI.Analysis',
  'Microsoft.VSTS.CMMI.Justification',
  'Microsoft.VSTS.Common.DescriptionHtml'
];

// 沒有欄位定義（_apis/wit/fields 取不到）時，已知為 HTML 的欄位與中文名稱
export const RICH_FIELD_LABELS = {
  'System.Description': '說明',
  'Microsoft.VSTS.TCM.ReproSteps': '重現步驟',
  'Microsoft.VSTS.Common.AcceptanceCriteria': '驗收條件',
  'Microsoft.VSTS.TCM.SystemInfo': '系統資訊',
  'Microsoft.VSTS.CMMI.Symptom': '徵狀',
  'Microsoft.VSTS.Common.Resolution': '解決方式',
  'Microsoft.VSTS.CMMI.ProposedFix': '建議修正',
  'Microsoft.VSTS.CMMI.Analysis': '分析',
  'Microsoft.VSTS.CMMI.Justification': '理由'
};

// 不在「詳細內容」或「其他欄位」重複顯示的欄位（已在基本資訊、或屬於系統內部欄位）
const BASIC_FIELDS = new Set([
  'System.Id', 'System.Rev', 'System.TeamProject', 'System.Title', 'System.WorkItemType', 'System.State', 'System.Reason',
  'System.AssignedTo', 'System.CreatedBy', 'System.CreatedDate', 'System.ChangedDate', 'System.ChangedBy',
  'System.IterationPath', 'System.AreaPath', 'System.IterationId', 'System.AreaId', 'System.Tags', 'System.Parent',
  'Microsoft.VSTS.Common.Priority', 'System.History', 'System.Watermark', 'System.AuthorizedDate', 'System.RevisedDate',
  'System.AuthorizedAs', 'System.PersonId', 'System.NodeName', 'System.TeamProject', 'System.BoardColumn',
  'System.BoardColumnDone', 'System.BoardLane', 'System.CommentCount', 'System.RelatedLinkCount', 'System.HyperLinkCount',
  'System.AttachedFileCount', 'System.ExternalLinkCount', 'System.AreaLevel1', 'System.AreaLevel2', 'System.AreaLevel3',
  'System.IterationLevel1', 'System.IterationLevel2', 'System.IterationLevel3', 'Microsoft.VSTS.Common.StateChangeDate',
  'Microsoft.VSTS.Common.ActivatedDate', 'Microsoft.VSTS.Common.ActivatedBy', 'Microsoft.VSTS.Common.ResolvedDate',
  'Microsoft.VSTS.Common.ResolvedBy', 'Microsoft.VSTS.Common.ClosedDate', 'Microsoft.VSTS.Common.ClosedBy',
  'Microsoft.VSTS.Common.StackRank', 'Microsoft.VSTS.Common.BacklogPriority', 'System.Description',
  'Microsoft.VSTS.TCM.Steps', 'Microsoft.VSTS.TCM.Parameters', 'Microsoft.VSTS.TCM.LocalDataSource', 'Microsoft.VSTS.TCM.AutomationStatus'
]);

// 「其他欄位」中顯示的常用 VSTS 欄位（數值、日期、選項）與中文名稱
export const EXTRA_FIELD_LABELS = {
  'Microsoft.VSTS.Common.Severity': '嚴重性',
  'Microsoft.VSTS.Common.ValueArea': '價值區域',
  'Microsoft.VSTS.Common.Risk': '風險',
  'Microsoft.VSTS.Common.Activity': '活動',
  'Microsoft.VSTS.Common.ResolvedReason': '解決原因',
  'Microsoft.VSTS.Common.BusinessValue': '業務價值',
  'Microsoft.VSTS.Common.TimeCriticality': '時效性',
  'Microsoft.VSTS.Scheduling.Effort': '工作量',
  'Microsoft.VSTS.Scheduling.StoryPoints': '故事點數',
  'Microsoft.VSTS.Scheduling.Size': '大小',
  'Microsoft.VSTS.Scheduling.OriginalEstimate': '原始估計',
  'Microsoft.VSTS.Scheduling.RemainingWork': '剩餘工作',
  'Microsoft.VSTS.Scheduling.CompletedWork': '完成工作',
  'Microsoft.VSTS.Scheduling.StartDate': '開始日期',
  'Microsoft.VSTS.Scheduling.FinishDate': '完成日期',
  'Microsoft.VSTS.Scheduling.TargetDate': '目標日期',
  'Microsoft.VSTS.Scheduling.DueDate': '到期日',
  'Microsoft.VSTS.Build.FoundIn': '發現於組建',
  'Microsoft.VSTS.Build.IntegrationBuild': '整合組建',
  'Microsoft.VSTS.CMMI.Blocked': '已封鎖',
  'Microsoft.VSTS.CMMI.Committed': '已認可',
  'Microsoft.VSTS.CMMI.RequirementType': '需求類型',
  'Microsoft.VSTS.CMMI.TaskType': '工作類型',
  'Microsoft.VSTS.CMMI.Triage': '分級',
  'Microsoft.VSTS.CMMI.SubjectMatterExpert1': '專家 1',
  'Microsoft.VSTS.CMMI.UserAcceptanceTest': '使用者接受度測試',
  'Microsoft.VSTS.Common.Triage': '分級',
  'Microsoft.VSTS.Common.Discipline': '專業領域'
};

const MAX_RICH_CHARS = 400000;   // 單一 HTML 欄位上限（超過就截斷，避免面板卡住）
const MAX_EXTRA = 40;

export function identityName(raw) {
  if (!raw) return '';
  if (typeof raw === 'string') return raw.replace(/\s*<[^<>]+>\s*$/, '') || raw;
  return String(raw.displayName || raw.uniqueName || '');
}

const looksHtml = (v) => typeof v === 'string' && /<\/?[a-z][\s\S]*>/i.test(v);

function fieldKind(ref, value, meta) {
  const type = String(meta?.type || '').toLowerCase();
  if (type === 'html') return 'html';
  if (!type && RICH_FIELD_LABELS[ref]) return 'html';
  if (type === 'identity' || (value && typeof value === 'object' && ('displayName' in value || 'uniqueName' in value))) return 'identity';
  if (type === 'datetime') return 'date';
  if (type === 'plaintext' || type === 'string') return looksHtml(value) && type === 'plaintext' ? 'text' : 'text';
  if (type === 'boolean') return 'bool';
  if (type === 'integer' || type === 'double') return 'number';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'bool';
  return 'text';
}

/**
 * 依欄位定義（fieldMeta：referenceName -> { name, type }）把工項欄位分成：
 *   rich：HTML 欄位（說明、重現步驟、驗收條件、系統資訊、其他 HTML 自訂欄位），依固定順序；空白的不列出
 *   extra：其他有值的欄位（常用 VSTS 欄位與自訂欄位），只放簡單值
 */
export function splitFields(fields = {}, fieldMeta = null) {
  const rich = [];
  const extra = [];
  const metaOf = (ref) => (fieldMeta && (fieldMeta.get ? fieldMeta.get(ref) : fieldMeta[ref])) || null;
  for (const [ref, value] of Object.entries(fields || {})) {
    if (value === null || value === undefined || value === '') continue;
    const meta = metaOf(ref);
    const kind = fieldKind(ref, value, meta);
    if (kind === 'html') {
      if (ref === 'System.History') continue;
      const html = String(value);
      if (!html.replace(/<[^>]*>|&nbsp;|\s/gi, '') && !/<img\b/i.test(html)) continue; // 只有空白或空標籤
      rich.push({
        ref,
        name: RICH_FIELD_LABELS[ref] || String(meta?.name || ref.split('.').pop()),
        html: html.length > MAX_RICH_CHARS ? html.slice(0, MAX_RICH_CHARS) : html,
        truncated: html.length > MAX_RICH_CHARS
      });
      continue;
    }
    if (BASIC_FIELDS.has(ref)) continue;
    const known = EXTRA_FIELD_LABELS[ref];
    const custom = !/^(System|Microsoft)\./.test(ref);
    if (!known && !custom) continue;
    let text;
    if (kind === 'identity') text = identityName(value);
    else if (kind === 'bool') text = value ? '是' : '否';
    else if (typeof value === 'object') continue;
    else text = String(value);
    if (!text) continue;
    extra.push({ ref, name: known || String(meta?.name || ref.split('.').pop()), value: text.slice(0, 2000), kind, custom });
  }
  const order = (r) => { const i = RICH_FIELD_ORDER.indexOf(r.ref); return i < 0 ? RICH_FIELD_ORDER.length : i; };
  rich.sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name, 'zh-Hant'));
  extra.sort((a, b) => Number(a.custom) - Number(b.custom) || a.name.localeCompare(b.name, 'zh-Hant'));
  return { rich, extra: extra.slice(0, MAX_EXTRA) };
}

// ---------------------------------------------------------------- 關聯
// 常見關聯類型的中文名稱與排列順序；其他 TFS 回傳的類型以 attributes.name（伺服器提供的名稱）顯示
export const RELATION_TYPES = {
  'System.LinkTypes.Hierarchy-Reverse': { label: '上層工項（Parent）', key: 'parent', order: 0 },
  'System.LinkTypes.Hierarchy-Forward': { label: '子工項（Child）', key: 'child', order: 1 },
  'System.LinkTypes.Related': { label: '相關工項（Related）', key: 'related', order: 2 },
  'System.LinkTypes.Dependency-Reverse': { label: '前置工項（Predecessor）', key: 'predecessor', order: 3 },
  'System.LinkTypes.Dependency-Forward': { label: '後續工項（Successor）', key: 'successor', order: 4 },
  'System.LinkTypes.Duplicate-Forward': { label: '重複工項（Duplicate）', key: 'duplicate', order: 5 },
  'System.LinkTypes.Duplicate-Reverse': { label: '重複於（Duplicate Of）', key: 'duplicate-of', order: 6 },
  'Microsoft.VSTS.Common.TestedBy-Forward': { label: '測試者（Tested By）', key: 'tested-by', order: 7 },
  'Microsoft.VSTS.Common.TestedBy-Reverse': { label: '測試（Tests）', key: 'tests', order: 8 },
  'Microsoft.VSTS.Common.Affects-Forward': { label: '影響（Affects）', key: 'affects', order: 9 },
  'Microsoft.VSTS.Common.Affects-Reverse': { label: '受影響（Affected By）', key: 'affected-by', order: 10 },
  'Microsoft.VSTS.TestCase.SharedStepReferencedBy-Reverse': { label: '共用步驟（Shared Steps）', key: 'shared-steps', order: 11 },
  'Microsoft.VSTS.TestCase.SharedParameterReferencedBy-Reverse': { label: '共用參數', key: 'shared-params', order: 12 }
};

const ARTIFACT_KINDS = [
  [/^vstfs:\/\/\/Git\/Commit\//i, '認可（Commit）'],
  [/^vstfs:\/\/\/Git\/PullRequestId\//i, '提取要求（Pull Request）'],
  [/^vstfs:\/\/\/Git\/Ref\//i, '分支（Branch）'],
  [/^vstfs:\/\/\/Build\/Build\//i, '組建（Build）'],
  [/^vstfs:\/\/\/VersionControl\/Changeset\//i, '變更集（Changeset）'],
  [/^vstfs:\/\/\/VersionControl\/VersionedItem\//i, '版本控制檔案'],
  [/^vstfs:\/\/\/Wiki\//i, 'Wiki 頁面']
];

/** 工項關聯網址 → 工項編號（.../_apis/wit/workItems/123） */
export function workItemIdFromUrl(url) {
  const m = /\/_apis\/wit\/workItems\/(\d{1,10})(?:[/?#]|$)/i.exec(String(url || ''));
  return m ? Number(m[1]) : 0;
}

/**
 * 整理關聯：
 *   groups：[{ rel, key, label, ids: [] }]（工項關聯，依類型分組、依常見順序）
 *   attachments：附件（AttachedFile）
 *   links：超連結（Hyperlink，只允許 http/https）
 *   artifacts：Git／組建等成品連結（只顯示類型與數量，不開啟 vstfs 網址）
 */
export function splitRelations(relations, tfsUrl) {
  const groups = new Map();
  const attachments = [];
  const links = [];
  const artifacts = new Map();
  for (const r of Array.isArray(relations) ? relations : []) {
    const rel = String(r?.rel || '');
    const attrs = r?.attributes || {};
    if (rel === 'AttachedFile') {
      const parsed = parseAttachmentUrl(tfsUrl, r.url);
      const name = safeFileName(attrs.name || parsed?.fileName || 'attachment');
      attachments.push({
        url: String(r.url || ''),
        id: parsed?.id || '',
        valid: Boolean(parsed),
        name,
        size: Number.isFinite(Number(attrs.resourceSize)) ? Number(attrs.resourceSize) : null,
        comment: String(attrs.comment || '').slice(0, 500),
        date: String(attrs.resourceCreatedDate || attrs.authorizedDate || ''),
        kind: fileKind(name),
        mime: mimeFromName(name)
      });
      continue;
    }
    if (rel === 'Hyperlink') {
      const url = String(r.url || '');
      if (/^https?:\/\//i.test(url)) links.push({ url, comment: String(attrs.comment || '').slice(0, 300) });
      continue;
    }
    if (rel === 'ArtifactLink') {
      const url = String(r.url || '');
      const kind = (ARTIFACT_KINDS.find(([re]) => re.test(url)) || [null, String(attrs.name || '其他連結')])[1];
      artifacts.set(kind, (artifacts.get(kind) || 0) + 1);
      continue;
    }
    const id = workItemIdFromUrl(r?.url);
    if (!id) continue;
    const known = RELATION_TYPES[rel];
    const key = known?.key || rel;
    if (!groups.has(rel)) {
      groups.set(rel, {
        rel,
        key,
        label: known?.label || String(attrs.name || rel.split('.').pop() || '其他關聯'),
        order: known ? known.order : 50,
        ids: []
      });
    }
    const g = groups.get(rel);
    if (!g.ids.includes(id)) g.ids.push(id);
  }
  return {
    groups: [...groups.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label)).map(({ order, ...g }) => g),
    attachments,
    links,
    artifacts: [...artifacts.entries()].map(([label, count]) => ({ label, count }))
  };
}

// ---------------------------------------------------------------- 附件網址驗證
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * 驗證附件（或內嵌圖片）網址：必須與 Collection 網址同源（協定、主機、連接埠），路徑在 Collection 底下，
 * 且是 `/_apis/wit/attachments/{GUID}`（可在專案路徑之下）。不符合就回傳 null（不會帶認證發出請求）。
 * 回傳 { id, fileName }。
 */
export function parseAttachmentUrl(tfsUrl, raw) {
  let base;
  let u;
  try {
    base = new URL(String(tfsUrl || '').replace(/\/+$/, '') + '/');
    u = new URL(String(raw || ''), base);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return null;
  if (u.origin.toLowerCase() !== base.origin.toLowerCase()) return null;
  const basePath = decodeURIComponentSafe(base.pathname).toLowerCase();
  const path = decodeURIComponentSafe(u.pathname);
  if (path === null || basePath === null) return null;
  if (!path.toLowerCase().startsWith(basePath)) return null;
  const rest = path.slice(basePath.length);
  // 選擇性的專案名稱一段（不可含 / 或 ..），接著是附件 API
  const m = /^(?:([^/]+)\/)?_apis\/wit\/attachments\/([^/]+)\/?$/i.exec(rest);
  if (!m || (m[1] && (m[1] === '..' || m[1] === '.'))) return null;
  if (!GUID_RE.test(m[2])) return null;
  const fileName = u.searchParams.get('fileName') || u.searchParams.get('filename') || '';
  return { id: m[2].toLowerCase(), fileName };
}

function decodeURIComponentSafe(s) {
  try { return decodeURIComponent(s); } catch { return null; }
}

/** 由已驗證的附件 ID 重新組出請求網址（不沿用內容中的網址） */
export function attachmentRequestPath(id, fileName, apiVersion = '5.0') {
  if (!GUID_RE.test(String(id || ''))) throw new Error('附件 ID 格式不正確');
  const q = new URLSearchParams();
  if (fileName) q.set('fileName', fileName);
  q.set('download', 'true');
  q.set('api-version', apiVersion);
  return `_apis/wit/attachments/${id}?${q.toString()}`;
}

/** 原始附件在瀏覽器開啟的網址（由瀏覽器自行驗證身分，外掛不傳送認證） */
export function attachmentWebUrl(tfsUrl, id, fileName) {
  if (!GUID_RE.test(String(id || ''))) return '';
  const q = new URLSearchParams();
  if (fileName) q.set('fileName', fileName);
  return `${String(tfsUrl || '').replace(/\/+$/, '')}/_apis/wit/attachments/${id}${q.toString() ? `?${q}` : ''}`;
}

// ---------------------------------------------------------------- 檔名與類型
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** 安全的檔名：只保留檔名本身（去除路徑）、移除控制字元與 Windows 不允許的字元、避開保留名稱，限制長度 */
export function safeFileName(raw, fallback = 'attachment') {
  let name = String(raw ?? '').normalize('NFC').split(/[\\/]/).pop() || '';
  // eslint-disable-next-line no-control-regex
  name = name.replace(/[\u0000-\u001f\u007f<>:"|?*\u202a-\u202e\u2066-\u2069]/g, '_');
  name = name.replace(/^[.\s]+/, '').replace(/[.\s]+$/, '');
  if (!name) name = fallback;
  const dot = name.lastIndexOf('.');
  let stem = dot > 0 ? name.slice(0, dot) : name;
  let ext = dot > 0 ? name.slice(dot) : '';
  if (ext.length > 20) { stem = name; ext = ''; }
  // Windows 保留名稱（CON、NUL、COM1…，含 CON.txt 這類只看第一段的情況）
  if (RESERVED.test(stem.split('.')[0])) stem = `_${stem}`;
  const chars = Array.from(stem);
  if (chars.length > 150) stem = chars.slice(0, 150).join('');
  return stem + ext;
}

/** 同名檔案加上 (2)、(3)…，不覆蓋（不分大小寫比對，符合 Windows 檔案系統） */
export function dedupeNames(names) {
  const used = new Set();
  return names.map((n) => {
    const name = safeFileName(n);
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    let out = name;
    for (let i = 2; used.has(out.toLowerCase()); i++) out = `${stem} (${i})${ext}`;
    used.add(out.toLowerCase());
    return out;
  });
}

const EXT_KIND = {
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'],
  pdf: ['pdf'],
  text: ['txt', 'log', 'md', 'csv', 'json', 'xml', 'yaml', 'yml', 'ini', 'cfg', 'conf', 'sql', 'js', 'ts', 'cs', 'java', 'py', 'html', 'htm', 'css', 'sh', 'ps1', 'bat', 'config', 'properties'],
  archive: ['zip', '7z', 'rar', 'gz', 'tar', 'tgz'],
  doc: ['doc', 'docx', 'rtf', 'odt'],
  sheet: ['xls', 'xlsx', 'ods'],
  slide: ['ppt', 'pptx', 'odp'],
  media: ['mp4', 'mov', 'avi', 'wmv', 'mp3', 'wav', 'webm', 'mkv']
};
export function fileKind(name) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  for (const [k, list] of Object.entries(EXT_KIND)) if (list.includes(ext)) return k;
  return 'file';
}

const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
  pdf: 'application/pdf', txt: 'text/plain', log: 'text/plain', md: 'text/plain', csv: 'text/csv', json: 'application/json', xml: 'text/xml',
  zip: 'application/zip'
};
export function mimeFromName(name) {
  return MIME[String(name || '').split('.').pop().toLowerCase()] || 'application/octet-stream';
}

/** 以檔頭判斷圖片格式（不信任副檔名或 Content-Type；SVG 不當作圖片顯示） */
export function sniffImage(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 6).toString('ascii') === 'GIF87a' || buf.slice(0, 6).toString('ascii') === 'GIF89a') return 'image/gif';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
  return '';
}

// ---------------------------------------------------------------- 留言
// 留言內容的選擇：
//   format=html（或沒有 format）：text 是原始 HTML；renderedText 是伺服器處理過的 HTML（提及等），text 空白時才用
//   format=markdown（Azure DevOps Server 2022 起可用 Markdown 留言）：text 是 Markdown 原文，renderedText 才是 HTML；
//     沒有 renderedText 時把 Markdown 原文以純文字交給面板（不當成 HTML 解析）
function commentBody(c) {
  const format = String(c?.format || '').toLowerCase() === 'markdown' ? 'markdown' : 'html';
  const text = typeof c?.text === 'string' ? c.text : '';
  const rendered = typeof c?.renderedText === 'string' ? c.renderedText : '';
  if (format === 'markdown') {
    if (rendered.trim()) return { format, html: rendered.slice(0, MAX_RICH_CHARS), plain: '' };
    return { format, html: '', plain: text.slice(0, MAX_RICH_CHARS) };
  }
  return { format, html: (text.trim() ? text : rendered).slice(0, MAX_RICH_CHARS), plain: '' };
}

/** 新版留言 API（5.1-preview.3 起）的回應：comments 為陣列，且每筆都有 id 與 createdDate（舊版格式是 revision／revisedDate） */
export function isModernCommentList(res) {
  if (!res || typeof res !== 'object' || !Array.isArray(res.comments)) return false;
  if ('fromRevisionCount' in res) return false; // 舊版「依修訂版號」格式
  return res.comments.every((c) => c && typeof c === 'object' && c.id !== undefined && ('createdDate' in c || 'createdBy' in c));
}

/** 舊版留言 API（4.x、5.0-preview.2）的回應：comments 每筆都有 revision */
export function isLegacyCommentList(res) {
  if (!res || typeof res !== 'object' || !Array.isArray(res.comments)) return false;
  return res.comments.every((c) => c && typeof c === 'object' && c.revision !== undefined);
}

/** 新版留言 API 回傳的留言（含編輯紀錄：modifiedDate、modifiedBy、version） */
export function normalizeComments(res) {
  const list = Array.isArray(res?.comments) ? res.comments : [];
  return list
    .filter((c) => c && !c.isDeleted)
    .map((c) => {
      const edited = Boolean(c.modifiedDate && c.createdDate && c.modifiedDate !== c.createdDate);
      return {
        id: String(c.id ?? ''),
        author: identityName(c.createdBy) || '（未知）',
        authorId: String(c.createdBy?.uniqueName || ''),
        createdDate: String(c.createdDate || ''),
        modifiedDate: edited ? String(c.modifiedDate) : '',
        modifiedBy: edited ? identityName(c.modifiedBy) : '',
        version: Number.isFinite(Number(c.version)) ? Number(c.version) : null,
        ...commentBody(c)
      };
    });
}

/** 舊版留言 API（依修訂版號）回傳的留言：沒有編輯紀錄 */
export function normalizeLegacyComments(res) {
  const list = Array.isArray(res?.comments) ? res.comments : [];
  return list
    .filter((c) => c && !c.isDeleted)
    .map((c) => ({
      id: `rev-${c.revision}`,
      author: identityName(c.revisedBy) || String(c.revisedBy?.name || '') || '（未知）',
      authorId: String(c.revisedBy?.uniqueName || ''),
      createdDate: String(c.revisedDate || ''),
      modifiedDate: '',
      modifiedBy: '',
      version: null,
      ...commentBody(c)
    }));
}

/** 舊版伺服器：由工項更新紀錄（updates）中的 System.History 取得討論內容 */
export function commentsFromUpdates(res) {
  const list = Array.isArray(res?.value) ? res.value : [];
  const out = [];
  for (const u of list) {
    const h = u?.fields?.['System.History'];
    const html = h && typeof h === 'object' ? h.newValue : null;
    if (!html || typeof html !== 'string') continue;
    out.push({
      id: `rev-${u.rev ?? u.id}`,
      author: identityName(u.revisedBy) || '（未知）',
      authorId: String(u.revisedBy?.uniqueName || ''),
      createdDate: String(u.fields?.['System.ChangedDate']?.newValue || u.revisedDate || ''),
      modifiedDate: '',
      modifiedBy: '',
      version: null,
      format: 'html',
      html: html.slice(0, MAX_RICH_CHARS),
      plain: ''
    });
  }
  return out;
}

// ---------------------------------------------------------------- ZIP（批次下載）
// 只用「儲存」（不壓縮）方式組成標準 ZIP，不需要第三方套件；檔名以 UTF-8 標記。
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosTime(d) {
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  };
}

/** files：[{ name, data: Buffer }]；檔名先經 dedupeNames（不會有路徑或重複） */
export function buildZip(files, now = new Date()) {
  const names = dedupeNames(files.map((f) => f.name));
  const { time, date } = dosTime(now);
  const locals = [];
  const centrals = [];
  let offset = 0;
  files.forEach((f, i) => {
    const name = Buffer.from(names[i], 'utf8');
    const data = f.data;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 檔名
    local.writeUInt16LE(0, 8);      // 不壓縮
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  });
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return { buffer: Buffer.concat([...locals, ...centrals, end]), names };
}

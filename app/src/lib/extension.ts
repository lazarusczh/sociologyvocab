// 延伸材料：共享的数据规则（教师端编辑器、学生端只读渲染、发布校验、Worker 都用这一份）。
//
// 存储格式是受约束的 Tiptap/ProseMirror JSON。这里**不**导入 Tiptap，
// 所以不会把编辑器运行时带进学生包或 Worker；只做与运行时无关的白名单清洗和统计。

export interface ExtensionMark {
  type: string;
  attrs?: Record<string, unknown>;
}

export interface ExtensionNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: ExtensionNode[];
  marks?: ExtensionMark[];
  text?: string;
}

export interface ExtensionDoc {
  type: 'doc';
  content?: ExtensionNode[];
}

export interface ExtensionStats {
  videos: number;
  images: number;
  tables: number;
  hasVideo: boolean;
  text: string;
}

export const EXTENSION_TITLE = '延伸材料';
export const EXTENSION_ASSET_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const BVID_RE = /^BV[0-9A-Za-z]{10}$/;

// 上传限制的唯一配置源（前后端共用）。改这里 = 同时改学生/教师端预检与服务端复核。
export const EXTENSION_MEDIA_LIMITS = {
  imageBytes: 5 * 1024 * 1024,
  videoBytes: 100 * 1024 * 1024,
} as const;

const NODE_TYPES = new Set([
  'doc', 'paragraph', 'text', 'heading', 'bulletList', 'orderedList', 'listItem',
  'blockquote', 'codeBlock', 'horizontalRule', 'hardBreak',
  'table', 'tableRow', 'tableHeader', 'tableCell',
  'image', 'video', 'bilibiliVideo',
]);
const MARK_TYPES = new Set(['bold', 'italic', 'underline', 'strike', 'code', 'link']);
const VOID_TYPES = new Set(['horizontalRule', 'hardBreak', 'image', 'video', 'bilibiliVideo']);
// 与编辑器使用的 Tiptap/ProseMirror schema 保持一致的父子关系。只过滤节点类型还不够：
// 例如把 text 直接塞进 doc、把 image 塞进 paragraph，交给编辑器 setContent 时会被丢弃或报错。
const BLOCK_TYPES = [
  'paragraph', 'heading', 'bulletList', 'orderedList', 'blockquote', 'codeBlock',
  'horizontalRule', 'table', 'image', 'video', 'bilibiliVideo',
] as const;
const ALLOWED_CHILDREN: Record<string, ReadonlySet<string>> = {
  doc: new Set(BLOCK_TYPES),
  paragraph: new Set(['text', 'hardBreak']),
  heading: new Set(['text', 'hardBreak']),
  codeBlock: new Set(['text']),
  blockquote: new Set(BLOCK_TYPES),
  bulletList: new Set(['listItem']),
  orderedList: new Set(['listItem']),
  listItem: new Set(BLOCK_TYPES),
  table: new Set(['tableRow']),
  tableRow: new Set(['tableHeader', 'tableCell']),
  tableCell: new Set(BLOCK_TYPES),
  tableHeader: new Set(BLOCK_TYPES),
};
const ALLOWED_ATTRS: Record<string, string[]> = {
  heading: ['level'],
  orderedList: ['start', 'type'],
  codeBlock: ['language'],
  table: ['colwidths'],
  tableRow: [],
  tableHeader: ['colspan', 'rowspan', 'colwidth', 'align', 'valign'],
  tableCell: ['colspan', 'rowspan', 'colwidth', 'align', 'valign'],
  image: ['assetId', 'src', 'alt', 'title', 'width', 'height'],
  video: ['assetId', 'posterAssetId', 'title', 'width', 'height'],
  bilibiliVideo: ['bvid', 'page', 'title'],
};

export function isSafeHttpUrl(value: unknown, httpsOnly = false): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const u = new URL(value.trim());
    if (httpsOnly) return u.protocol === 'https:';
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isAssetId(value: unknown): value is string {
  return typeof value === 'string' && EXTENSION_ASSET_ID_RE.test(value);
}

export function isBvid(value: unknown): value is string {
  return typeof value === 'string' && BVID_RE.test(value);
}

function str(v: unknown, max = 500): string | undefined {
  return typeof v === 'string' ? v.slice(0, max) : undefined;
}

function dim(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(20000, Math.round(v)) : undefined;
}

function cleanAttrs(type: string, attrs: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (type === 'image' || type === 'video' || type === 'bilibiliVideo') {
    if (type === 'image') {
      const assetId = isAssetId(attrs?.assetId) ? attrs!.assetId as string : undefined;
      const src = !assetId && isSafeHttpUrl(attrs?.src, true) ? String(attrs!.src).trim() : undefined;
      if (!assetId && !src) return undefined;
      const out: Record<string, unknown> = {};
      if (assetId) out.assetId = assetId; else out.src = src;
      const alt = str(attrs?.alt, 1000); if (alt !== undefined) out.alt = alt;
      const title = str(attrs?.title); if (title !== undefined) out.title = title;
      const width = dim(attrs?.width); if (width !== undefined) out.width = width;
      const height = dim(attrs?.height); if (height !== undefined) out.height = height;
      return out;
    }
    if (type === 'video') {
      if (!isAssetId(attrs?.assetId)) return undefined;
      const out: Record<string, unknown> = { assetId: attrs!.assetId };
      if (isAssetId(attrs?.posterAssetId)) out.posterAssetId = attrs!.posterAssetId;
      const title = str(attrs?.title); if (title !== undefined) out.title = title;
      const width = dim(attrs?.width); if (width !== undefined) out.width = width;
      const height = dim(attrs?.height); if (height !== undefined) out.height = height;
      return out;
    }
    if (!isBvid(attrs?.bvid)) return undefined;
    const out: Record<string, unknown> = { bvid: attrs!.bvid };
    const p = Number(attrs?.page);
    out.page = Number.isInteger(p) && p >= 1 && p <= 10000 ? p : 1;
    const title = str(attrs?.title, 300); if (title !== undefined) out.title = title;
    return out;
  }
  const allowed = ALLOWED_ATTRS[type];
  if (!allowed || !attrs) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of allowed) {
    const v = attrs[key];
    if (v === undefined || v === null) continue;
    if (typeof v === 'number' || typeof v === 'boolean') out[key] = v;
    else if (typeof v === 'string') out[key] = v.slice(0, 100);
    else if (Array.isArray(v) && v.every((x) => typeof x === 'number' || x === null)) out[key] = v.slice(0, 200);
  }
  return Object.keys(out).length ? out : undefined;
}

function cleanNode(raw: unknown, depth: number, parentType: string): ExtensionNode | null {
  if (!raw || typeof raw !== 'object' || depth > 30) return null;
  const n = raw as ExtensionNode;
  if (typeof n.type !== 'string' || !NODE_TYPES.has(n.type)) return null;
  if (!ALLOWED_CHILDREN[parentType]?.has(n.type)) return null;

  if (n.type === 'text') {
    if (typeof n.text !== 'string' || !n.text) return null;
    const marks: ExtensionMark[] = [];
    for (const m of n.marks ?? []) {
      if (!m || typeof m.type !== 'string' || !MARK_TYPES.has(m.type)) continue;
      if (m.type === 'link') {
        const href = m.attrs?.href;
        if (!isSafeHttpUrl(href)) continue;
        marks.push({ type: 'link', attrs: { href: href.trim() } });
      } else {
        marks.push({ type: m.type });
      }
    }
    return marks.length ? { type: 'text', text: n.text, marks } : { type: 'text', text: n.text };
  }

  const attrs = cleanAttrs(n.type, n.attrs);
  if ((n.type === 'image' || n.type === 'video' || n.type === 'bilibiliVideo') && !attrs) return null;
  if (VOID_TYPES.has(n.type)) {
    return attrs ? { type: n.type, attrs } : { type: n.type };
  }

  const allowedChildren = ALLOWED_CHILDREN[n.type];
  if (!allowedChildren) return null;
  const rawContent = Array.isArray(n.content) ? n.content : [];
  let content: ExtensionNode[] = [];
  for (const c of rawContent.slice(0, 5000)) {
    const cleaned = cleanNode(c, depth + 1, n.type);
    if (cleaned) content.push(cleaned);
  }
  const out: ExtensionNode = { type: n.type };
  if (attrs) out.attrs = attrs;
  if (n.type === 'orderedList') {
    out.attrs = { ...(attrs ?? {}) };
    if (out.attrs.start === undefined) out.attrs.start = 1;
  }
  if (n.type === 'heading') {
    const level = out.attrs?.level;
    out.attrs = { ...(out.attrs ?? {}), level: level === 3 ? 3 : 2 };
  }
  if (content.length || !VOID_TYPES.has(n.type)) out.content = content;
  // 必填子节点为空的容器不算合法内容（编辑器不会生成这些形状）。
  if ((n.type === 'table' || n.type === 'tableRow' || n.type === 'tableCell' || n.type === 'tableHeader'
    || n.type === 'blockquote' || n.type === 'bulletList' || n.type === 'orderedList') && !content.length) return null;
  // listItem 的 schema 是 paragraph block*：首个子节点必须是段落。
  if (n.type === 'listItem' && content[0]?.type !== 'paragraph') return null;
  return out;
}

/**
 * 白名单清洗：只留下本项目认识的节点/标记/属性。
 * 编辑器生成的内容经过它再保存；渲染器只吃清洗过的数据。
 * 返回 null 表示没有有效内容（空段落、空列表等都算空）。
 */
export function cleanExtensionDoc(doc: unknown): ExtensionDoc | null {
  if (!doc || typeof doc !== 'object') return null;
  const raw = doc as ExtensionDoc;
  if (raw.type !== 'doc') return null;
  const content: ExtensionNode[] = [];
  for (const c of Array.isArray(raw.content) ? raw.content.slice(0, 5000) : []) {
    const cleaned = cleanNode(c, 1, 'doc');
    if (cleaned) content.push(cleaned);
  }
  const out: ExtensionDoc = { type: 'doc', content };
  return hasMeaningfulContent(out) ? out : null;
}

function nodeHasContent(n: ExtensionNode): boolean {
  if (n.type === 'text') return !!n.text && n.text.trim().length > 0;
  if (n.type === 'image' || n.type === 'video' || n.type === 'bilibiliVideo' || n.type === 'horizontalRule') return true;
  return (n.content ?? []).some(nodeHasContent);
}

function hasMeaningfulContent(doc: ExtensionDoc): boolean {
  return (doc.content ?? []).some(nodeHasContent);
}

/** 空文档/无效文档返回 null；否则返回清洗后的文档。所有展示/保存入口统一用它。 */
export function normalizeExtension(doc: unknown): ExtensionDoc | null {
  return cleanExtensionDoc(doc);
}

/** 递归统计（任意深度，包含列表/引用里的媒体）。先清洗，忽略非法节点。 */
export function extensionStats(doc: unknown): ExtensionStats {
  const clean = cleanExtensionDoc(doc);
  const stats: ExtensionStats = { videos: 0, images: 0, tables: 0, hasVideo: false, text: '' };
  if (!clean) return stats;
  const chunks: string[] = [];
  const walk = (n: ExtensionNode) => {
    if (n.type === 'video' || n.type === 'bilibiliVideo') stats.videos++;
    else if (n.type === 'image') stats.images++;
    else if (n.type === 'table') stats.tables++;
    if (n.type === 'text' && n.text) chunks.push(n.text);
    if (n.type === 'hardBreak') chunks.push(' ');
    for (const c of n.content ?? []) walk(c);
    if (['paragraph', 'heading', 'blockquote', 'listItem', 'tableRow', 'codeBlock'].includes(n.type)) chunks.push(' ');
  };
  for (const n of clean.content ?? []) walk(n);
  stats.text = chunks.join('').replace(/\s+/g, ' ').trim();
  stats.hasVideo = stats.videos > 0;
  return stats;
}

/** 汇总页摘要：纯文本前约 140 字；纯媒体/表格给简短说明。 */
export function extensionSummary(doc: unknown, max = 140): string {
  const s = extensionStats(doc);
  if (s.text) return s.text.length > max ? `${s.text.slice(0, max)}…` : s.text;
  if (s.hasVideo) return '含视频的材料';
  if (s.images) return '图片材料';
  if (s.tables) return '表格材料';
  return '';
}

/** 文档引用的所有媒体 assetId（含视频封面）。用于发布前/上传后校验。 */
export function collectExtensionAssetIds(doc: unknown): string[] {
  const clean = cleanExtensionDoc(doc);
  const ids = new Set<string>();
  if (!clean) return [];
  const walk = (n: ExtensionNode) => {
    if (n.type === 'image') {
      if (isAssetId(n.attrs?.assetId)) ids.add(n.attrs!.assetId as string);
    } else if (n.type === 'video') {
      if (isAssetId(n.attrs?.assetId)) ids.add(n.attrs!.assetId as string);
      if (isAssetId(n.attrs?.posterAssetId)) ids.add(n.attrs!.posterAssetId as string);
    }
    for (const c of n.content ?? []) walk(c);
  };
  for (const n of clean.content ?? []) walk(n);
  return [...ids];
}

/** 解析教师粘贴的 B 站输入（完整链接或 BV 号）。不接受短链/其它平台。 */
export function parseBilibiliInput(input: string): { bvid: string; page: number } | null {
  const text = input.trim();
  if (BVID_RE.test(text)) return { bvid: text, page: 1 };
  if (/b23\.tv/i.test(text)) return null;
  if (!/^https?:\/\//i.test(text)) return null;
  try {
    const u = new URL(text);
    if (!/(?:^|\.)bilibili\.com$/i.test(u.hostname)) return null;
    const m = u.pathname.match(/\/video\/(BV[0-9A-Za-z]{10})(?:\/|$)/);
    if (!m) return null;
    const p = Number(u.searchParams.get('p') ?? '1');
    return { bvid: m[1], page: Number.isInteger(p) && p >= 1 && p <= 10000 ? p : 1 };
  } catch {
    return null;
  }
}

export function bilibiliEmbedUrl(bvid: string, page = 1): string | null {
  if (!isBvid(bvid)) return null;
  const p = Number.isInteger(page) && page >= 1 ? page : 1;
  return `https://player.bilibili.com/player.html?bvid=${encodeURIComponent(bvid)}&page=${p}&autoplay=0&danmaku=0`;
}

export function bilibiliWatchUrl(bvid: string, page = 1): string | null {
  if (!isBvid(bvid)) return null;
  const p = Number.isInteger(page) && page >= 1 ? page : 1;
  return `https://www.bilibili.com/video/${bvid}${p > 1 ? `?p=${p}` : ''}`;
}

/** 素材读取出口的唯一拼装点（R2 同源 Worker 路由；将来换 CDN 只改这里/Worker）。 */
export function mediaAssetPath(assetId: string): string {
  return `/skill-api/vocab-media/${encodeURIComponent(assetId)}`;
}

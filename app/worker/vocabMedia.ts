// 延伸材料媒体：教师上传（写入 R2 + vocab_media 元数据）、发布前校验、学生侧读取。
//
// 鉴权口径：
//   POST /app-api/vocab-media           上传 → 必须教师/开发者
//   POST /app-api/vocab-media/validate  核对资产 → 必须教师/开发者
//   GET/HEAD /skill-api/vocab-media/:id 读取 → 公开（随机 UUID，不可枚举）
//
// 读取出口集中在本文件的 mediaObjectKey / handleVocabMediaRead；将来切换 OSS/CDN 只动这里。

import {
  EXTENSION_ASSET_ID_RE, EXTENSION_MEDIA_LIMITS,
} from '../src/lib/extension';
import { probeMp4Buffer, type Mp4ProbeResult } from '../src/lib/mp4Probe';
import { videoProbeViolations, type MediaViolation } from '../src/lib/videoRules';
import { bearer, verifyUser, isTeacherOrDeveloper, type AuthEnv } from './ai/auth';

export interface VocabMediaEnv extends AuthEnv {
  /** R2 bucket binding（wrangler.toml [[r2_buckets]] binding = "VOCAB_MEDIA"） */
  VOCAB_MEDIA?: R2Bucket;
}

const json = (status: number, obj: unknown): Response =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });

const MAX_FILENAME_CHARS = 200;
const MAX_VALIDATE_IDS = 1000;
const READ_PREFIX = '/skill-api/vocab-media/';

export function mediaObjectKey(assetId: string): string {
  return `extensions/${assetId}`;
}

function safeOriginalName(input: string | null): string | null {
  if (!input) return null;
  const base = input.split(/[\\/]/).pop()?.trim() ?? '';
  if (!base) return null;
  return [...base].slice(0, MAX_FILENAME_CHARS).join('');
}

/** 根据文件头识别图片真实格式；不信任客户端给的 MIME / 后缀。 */
export function sniffImageMime(buf: ArrayBuffer): string | null {
  const b = new Uint8Array(buf);
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (
    b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
    && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a
  ) return 'image/png';
  if (b.length >= 6) {
    const gif = String.fromCharCode(b[0], b[1], b[2], b[3], b[4], b[5]);
    if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif';
  }
  if (
    b.length >= 12 && String.fromCharCode(b[0], b[1], b[2], b[3]) === 'RIFF'
    && String.fromCharCode(b[8], b[9], b[10], b[11]) === 'WEBP'
  ) return 'image/webp';
  return null;
}

/**
 * 只抽出 MP4 顶层的 ftyp + moov 盒，供 mp4box 读轨道信息。
 * 这样服务端不必把 100MB 的整个 mdat 再复制/解析一遍，降低 Worker 内存峰值。
 * 返回 null 表示盒结构不完整/损坏，或缺少 moov。
 */
export function extractMp4Header(buf: ArrayBuffer): Uint8Array | null {
  const view = new DataView(buf);
  const len = buf.byteLength;
  const parts: Uint8Array[] = [];
  let offset = 0;
  let hasMoov = false;
  let guard = 0;
  while (offset + 8 <= len && guard++ < 100000) {
    let size = view.getUint32(offset, false);
    const type = String.fromCharCode(
      view.getUint8(offset + 4), view.getUint8(offset + 5), view.getUint8(offset + 6), view.getUint8(offset + 7),
    );
    let header = 8;
    if (size === 1) {
      if (offset + 16 > len) return null;
      const hi = view.getUint32(offset + 8, false);
      const lo = view.getUint32(offset + 12, false);
      size = hi * 4294967296 + lo;
      header = 16;
    } else if (size === 0) {
      size = len - offset;
    }
    if (size < header || offset + size > len) return null;
    if (type === 'ftyp' || type === 'moov') {
      parts.push(new Uint8Array(buf, offset, size).slice());
      if (type === 'moov') hasMoov = true;
    }
    offset += size;
  }
  if (!hasMoov) return null;
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** 对完整 MP4 字节做服务端复核：提取 ftyp+moov → mp4box 读轨道 → 应用共享规则。 */
export async function probeVideoBytes(buf: ArrayBuffer): Promise<Mp4ProbeResult> {
  const header = extractMp4Header(buf);
  if (!header) {
    return { ok: false, error: '找不到 MP4 的 moov 轨道信息（文件损坏，或不是完整的 MP4）' };
  }
  if (header.length === 0) return { ok: false, error: '找不到 MP4 的轨道信息' };
  return probeMp4Buffer(header.buffer.slice(header.byteOffset, header.byteOffset + header.byteLength) as ArrayBuffer);
}

async function authorizeTeacher(request: Request, env: VocabMediaEnv): Promise<
  { ok: true; token: string; userId: string } | { ok: false; response: Response }
> {
  const token = bearer(request);
  if (!token) return { ok: false, response: json(401, { error: '请先登录教师账号。', code: 'UNAUTHORIZED' }) };
  const userId = await verifyUser(token, env);
  if (!userId) return { ok: false, response: json(401, { error: '登录状态无效或已过期，请重新登录。', code: 'INVALID_SESSION' }) };
  const allowed = await isTeacherOrDeveloper(userId, token, env);
  if (!allowed) return { ok: false, response: json(403, { error: '只有教师或开发者可以上传延伸材料。', code: 'FORBIDDEN' }) };
  return { ok: true, token, userId };
}

function imageFormatViolation(): MediaViolation {
  return {
    field: 'format', code: 'IMAGE_FORMAT', actual: '无法识别的文件内容',
    limit: 'JPEG / PNG / WebP / GIF（不支持 SVG）',
    message: '无法识别这个图片的格式。请上传 JPEG、PNG、WebP 或 GIF，不支持 SVG。',
  };
}

async function insertMediaRow(
  env: VocabMediaEnv, token: string, row: Record<string, unknown>,
): Promise<Response> {
  return fetch(`${env.SUPABASE_URL}/rest/v1/vocab_media`, {
    method: 'POST',
    headers: {
      apikey: env.SUPABASE_ANON_KEY,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
    },
    body: JSON.stringify(row),
  });
}

async function handleUpload(
  request: Request, env: VocabMediaEnv, url: URL, auth: { token: string; userId: string },
): Promise<Response> {
  if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
  if (!env.VOCAB_MEDIA) {
    return json(503, { error: '媒体存储尚未配置，请联系管理员（缺少 VOCAB_MEDIA 绑定）。', code: 'MEDIA_STORAGE_UNCONFIGURED' });
  }
  const kind = url.searchParams.get('kind');
  if (kind !== 'image' && kind !== 'video') {
    return json(400, { error: '上传类型必须是 image 或 video。', code: 'INVALID_KIND' });
  }
  const limitBytes = kind === 'image' ? EXTENSION_MEDIA_LIMITS.imageBytes : EXTENSION_MEDIA_LIMITS.videoBytes;
  const tooLarge = (actual: number) => {
    const actualLabel = `${(actual / (1024 * 1024)).toFixed(1)} MB`;
    const limitLabel = `${(limitBytes / (1024 * 1024)).toFixed(1)} MB`;
    const message = `文件大小 ${actualLabel}，超过${kind === 'image' ? '图片' : '视频'}上限 ${limitLabel}。`;
    return json(413, {
      code: 'MEDIA_TOO_LARGE',
      error: message,
      violations: [{
        field: 'size', code: kind === 'image' ? 'IMAGE_TOO_LARGE' : 'VIDEO_TOO_LARGE',
        actual, limit: String(limitBytes), message,
      }],
    });
  };

  const declared = Number(request.headers.get('Content-Length') ?? '');
  if (Number.isFinite(declared) && declared > limitBytes) {
    return tooLarge(declared);
  }
  if (!request.body) return json(400, { error: '没有收到文件内容。', code: 'EMPTY_FILE' });

  let buf: ArrayBuffer;
  try {
    buf = await request.arrayBuffer();
  } catch {
    return json(400, { error: '上传中断，请重试。', code: 'UPLOAD_INTERRUPTED' });
  }
  if (buf.byteLength === 0) return json(400, { error: '上传的文件是空的。', code: 'EMPTY_FILE' });
  if (buf.byteLength > limitBytes) {
    return tooLarge(buf.byteLength);
  }

  let mime: string;
  let width: number | null = null;
  let height: number | null = null;
  let durationMs: number | null = null;

  if (kind === 'image') {
    const detected = sniffImageMime(buf);
    if (!detected) {
      return json(400, {
        code: 'IMAGE_VALIDATION_FAILED', error: '图片格式不合规。', violations: [imageFormatViolation()],
      });
    }
    mime = detected;
  } else {
    let probe: Mp4ProbeResult;
    try {
      probe = await probeVideoBytes(buf);
    } catch (e) {
      probe = { ok: false, error: `无法解析 MP4 文件：${e instanceof Error ? e.message : String(e)}` };
    }
    const violations = videoProbeViolations(probe);
    if (violations.length) {
      return json(400, {
        code: 'VIDEO_VALIDATION_FAILED',
        error: `视频未通过检查：${violations.map((v) => v.message).join('；')}`,
        violations,
      });
    }
    mime = 'video/mp4';
    width = probe.width ?? null;
    height = probe.height ?? null;
    durationMs = probe.durationMs ?? null;
  }

  const assetId = crypto.randomUUID();
  const key = mediaObjectKey(assetId);
  const originalName = safeOriginalName(url.searchParams.get('filename'));
  try {
    await env.VOCAB_MEDIA.put(key, buf, {
      httpMetadata: { contentType: mime },
      customMetadata: { assetId, kind },
    });
  } catch (e) {
    console.error('[vocab-media] R2 put failed:', e instanceof Error ? e.message : String(e));
    return json(502, { error: '保存文件失败，请稍后重试。', code: 'MEDIA_STORAGE_FAILED' });
  }

  try {
    const row: Record<string, unknown> = {
      id: assetId, kind, object_key: key, mime, bytes: buf.byteLength,
      width, height, duration_ms: durationMs, original_name: originalName,
      status: 'ready', uploaded_by: auth.userId,
    };
    const res = await insertMediaRow(env, auth.token, row);
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 500);
      console.error('[vocab-media] metadata insert failed:', res.status, detail);
      try { await env.VOCAB_MEDIA.delete(key); } catch { /* best effort */ }
      return json(502, {
        error: res.status === 404 || res.status === 406 || detail.includes('vocab_media')
          ? '媒体库数据表尚未建立，请联系管理员执行数据库迁移。'
          : '媒体文件登记失败，请稍后重试。',
        code: 'MEDIA_DB_FAILED',
      });
    }
  } catch (e) {
    console.error('[vocab-media] metadata request failed:', e instanceof Error ? e.message : String(e));
    try { await env.VOCAB_MEDIA.delete(key); } catch { /* best effort */ }
    return json(502, { error: '媒体文件登记失败，请稍后重试。', code: 'MEDIA_DB_FAILED' });
  }

  return json(201, {
    asset: {
      assetId, kind, mime, bytes: buf.byteLength,
      width: kind === 'video' ? width : undefined,
      height: kind === 'video' ? height : undefined,
      durationMs: kind === 'video' ? durationMs : undefined,
      originalName: originalName ?? undefined,
    },
  });
}

async function handleValidate(
  request: Request, env: VocabMediaEnv, auth: { token: string },
): Promise<Response> {
  if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
  let body: { assetIds?: unknown };
  try {
    body = (await request.json()) as { assetIds?: unknown };
  } catch {
    return json(400, { error: 'bad json' });
  }
  if (!Array.isArray(body.assetIds) || body.assetIds.length > MAX_VALIDATE_IDS) {
    return json(400, { error: `assetIds 必须是数组，且不超过 ${MAX_VALIDATE_IDS} 个。` });
  }
  const unique = [...new Set(body.assetIds)];
  const valid = unique.filter((id): id is string => typeof id === 'string' && EXTENSION_ASSET_ID_RE.test(id));
  const ready = new Set<string>();
  for (let i = 0; i < valid.length; i += 80) {
    const chunk = valid.slice(i, i + 80);
    const filter = `id=in.(${chunk.join(',')})`;
    const res = await fetch(
      `${env.SUPABASE_URL}/rest/v1/vocab_media?select=id,status&${filter}`,
      { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${auth.token}` } },
    ).catch(() => null);
    if (!res || !res.ok) {
      return json(502, { error: '暂时无法核对媒体文件，请稍后重试。', code: 'MEDIA_VALIDATE_FAILED' });
    }
    try {
      const rows = (await res.json()) as { id?: string; status?: string }[];
      for (const row of rows) if (row.status === 'ready' && typeof row.id === 'string') ready.add(row.id);
    } catch {
      return json(502, { error: '媒体校验服务返回了无法识别的结果，请稍后重试。', code: 'MEDIA_VALIDATE_FAILED' });
    }
  }
  const missing = unique.filter((id) => typeof id !== 'string' || !ready.has(id));
  return json(200, { missing });
}

/**
 * 处理 /app-api/vocab-media*（上传与校验）。由 appApi.handleAppApi 在统一登录门禁之前分流，
 * 因为上传/校验必须校验教师/开发者角色，而普通 /app-api/* 只要求登录。
 * 返回 null 表示不是本模块的端点。
 */
export async function handleVocabMediaApi(
  request: Request, env: VocabMediaEnv, url: URL,
): Promise<Response | null> {
  const isUpload = url.pathname === '/app-api/vocab-media';
  const isValidate = url.pathname === '/app-api/vocab-media/validate';
  if (!isUpload && !isValidate) return null;
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });
  if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
  const auth = await authorizeTeacher(request, env);
  if (!auth.ok) return auth.response;
  try {
    return isUpload
      ? await handleUpload(request, env, url, auth)
      : await handleValidate(request, env, auth);
  } catch (e) {
    console.error('[vocab-media] unexpected error:', e instanceof Error ? e.message : String(e));
    return json(500, { error: '媒体服务出现内部错误，请稍后重试。', code: 'MEDIA_INTERNAL_ERROR' });
  }
}

/** 解析单段 Range。返回 null = 没带/不是单段 Range；'invalid' = 无法满足（416）。 */
function parseByteRange(
  header: string | null, size: number,
): { start: number; end: number } | 'invalid' | null {
  if (!header) return null;
  const m = header.trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!m) return null;
  const [, a, b] = m;
  if (a === '' && b === '') return null;
  let start: number;
  let end: number;
  if (a === '') {
    const suffix = Number(b);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(a);
    end = b === '' ? size - 1 : Number(b);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return 'invalid';
    if (start > end || start >= size) return 'invalid';
    end = Math.min(end, size - 1);
  }
  if (size <= 0) return 'invalid';
  return { start, end };
}

const MEDIA_READ_CORS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, ETag',
};

/**
 * 学生侧读取：GET/HEAD /skill-api/vocab-media/<assetId>。
 * 支持 Range（206、Content-Range、Accept-Ranges），视频才能拖动进度。
 * 由 worker.ts 在静态资源兜底之前调用。返回 null 表示不是媒体读取请求。
 */
export async function handleVocabMediaRead(
  request: Request, env: { VOCAB_MEDIA?: R2Bucket }, url: URL,
): Promise<Response | null> {
  if (!url.pathname.startsWith(READ_PREFIX)) return null;
  const baseHeaders: Record<string, string> = { ...MEDIA_READ_CORS, 'X-Content-Type-Options': 'nosniff' };
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: baseHeaders });
  const fail = (status: number, error: string) =>
    new Response(JSON.stringify({ error }), {
      status,
      headers: { ...baseHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { ...baseHeaders, Allow: 'GET, HEAD, OPTIONS' } });
  }
  let assetId: string;
  try {
    assetId = decodeURIComponent(url.pathname.slice(READ_PREFIX.length));
  } catch {
    return fail(404, 'not found');
  }
  if (!EXTENSION_ASSET_ID_RE.test(assetId)) return fail(404, 'not found');
  if (!env.VOCAB_MEDIA) return fail(503, 'media storage not configured');
  const key = mediaObjectKey(assetId);
  const bucket = env.VOCAB_MEDIA;
  try {
    if (request.method === 'HEAD') {
      const obj = await bucket.head(key);
      if (!obj) return fail(404, 'not found');
      const headers = new Headers({
        ...baseHeaders,
        'Content-Type': obj.httpMetadata?.contentType ?? 'application/octet-stream',
        'Content-Length': String(obj.size),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'public, max-age=31536000, immutable',
        ETag: obj.httpEtag,
      });
      return new Response(null, { status: 200, headers });
    }
    const head = await bucket.head(key);
    if (!head) return fail(404, 'not found');
    const size = head.size;
    const range = parseByteRange(request.headers.get('Range'), size);
    if (range === 'invalid') {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes' },
      });
    }
    const obj = await bucket.get(key, range ? { range: { offset: range.start, length: range.end - range.start + 1 } } : undefined);
    if (!obj) return fail(404, 'not found');
    const length = range ? range.end - range.start + 1 : size;
    const headers = new Headers({
      ...baseHeaders,
      'Content-Type': obj.httpMetadata?.contentType ?? 'application/octet-stream',
      'Content-Length': String(length),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=31536000, immutable',
      ETag: obj.httpEtag,
    });
    if (range) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    return new Response(obj.body, { status: range ? 206 : 200, headers });
  } catch (e) {
    console.error('[vocab-media] read failed:', e instanceof Error ? e.message : String(e));
    return fail(502, 'media read failed');
  }
}

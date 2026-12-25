// 延伸材料媒体：客户端预检、上传（带进度/取消）、以及发布前向服务端核对资产。
import { supabase } from './supabase';
import { apiUrl } from './apiBase';
import {
  EXTENSION_MEDIA_LIMITS, collectExtensionAssetIds, isSafeHttpUrl, mediaAssetPath,
  type ExtensionDoc, type ExtensionNode,
} from './extension';
import { probeMp4Buffer } from './mp4Probe';
import { videoProbeViolations } from './videoRules';
import type { MediaViolation } from './videoRules';
export type { MediaViolation } from './videoRules';
import type { VocabItem } from './types';

export interface MediaAsset {
  assetId: string;
  kind: 'image' | 'video';
  mime: string;
  bytes: number;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  originalName?: string;
}

export class MediaUploadError extends Error {
  code: string;
  violations: MediaViolation[];
  constructor(message: string, code = 'MEDIA_UPLOAD_FAILED', violations: MediaViolation[] = []) {
    super(message);
    this.name = 'MediaUploadError';
    this.code = code;
    this.violations = violations;
  }
}

export function mediaUrl(assetId: string): string {
  return apiUrl(mediaAssetPath(assetId));
}

const MB = 1024 * 1024;

export function formatBytes(bytes: number): string {
  if (bytes >= MB) return `${(bytes / MB).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

export function validateImageFile(file: File): MediaViolation[] {
  const violations: MediaViolation[] = [];
  if (!IMAGE_TYPES.includes(file.type)) {
    violations.push({
      field: 'format', code: 'IMAGE_FORMAT', actual: file.type || '未知格式',
      limit: 'JPEG / PNG / WebP / GIF（不支持 SVG）',
      message: `不支持的图片格式：${file.type || '未知格式'}。请换成 JPEG、PNG、WebP 或 GIF，不支持 SVG。`,
    });
  }
  if (file.size > EXTENSION_MEDIA_LIMITS.imageBytes) {
    violations.push({
      field: 'size', code: 'IMAGE_TOO_LARGE', actual: file.size, limit: String(EXTENSION_MEDIA_LIMITS.imageBytes),
      message: `文件大小 ${formatBytes(file.size)}，超过图片上限 ${formatBytes(EXTENSION_MEDIA_LIMITS.imageBytes)}。`,
    });
  }
  if (file.size === 0) {
    violations.push({ field: 'size', code: 'EMPTY_FILE', actual: 0, limit: '> 0', message: '文件是空的，请重新选择。' });
  }
  return violations;
}

/** 教师选择文件后的第一道预检（大小 + 容器/轨道/编码），失败时一次性列出所有问题。 */
export async function validateVideoFile(file: File): Promise<MediaViolation[]> {
  const violations: MediaViolation[] = [];
  if (file.size > EXTENSION_MEDIA_LIMITS.videoBytes) {
    violations.push({
      field: 'size', code: 'VIDEO_TOO_LARGE', actual: file.size, limit: String(EXTENSION_MEDIA_LIMITS.videoBytes),
      message: `文件大小 ${formatBytes(file.size)}，超过视频上限 ${formatBytes(EXTENSION_MEDIA_LIMITS.videoBytes)}。`,
    });
  }
  if (file.size === 0) {
    violations.push({ field: 'size', code: 'EMPTY_FILE', actual: 0, limit: '> 0', message: '文件是空的，请重新选择。' });
    return violations;
  }
  try {
    const buf = await file.arrayBuffer();
    const probe = await probeMp4Buffer(buf);
    violations.push(...videoProbeViolations(probe));
  } catch (e) {
    violations.push({
      field: 'container', code: 'VIDEO_UNREADABLE', actual: '读取失败', limit: '有效的 MP4 文件',
      message: `无法读取这个文件：${e instanceof Error ? e.message : String(e)}`,
    });
  }
  return violations;
}

async function getAccessToken(): Promise<string> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new MediaUploadError('登录状态已过期，请重新登录后再上传。', 'NOT_AUTHENTICATED');
  return token;
}

/** 上传一个素材到站内媒体库。先做完整预检，不合规不发起上传。 */
export async function uploadVocabMedia(
  file: File,
  kind: 'image' | 'video',
  opts: { signal?: AbortSignal; onProgress?: (ratio: number) => void } = {},
): Promise<MediaAsset> {
  const violations = kind === 'image' ? validateImageFile(file) : await validateVideoFile(file);
  if (violations.length) {
    throw new MediaUploadError('文件没有通过检查，请按列表修正后重试。', 'MEDIA_VALIDATION_FAILED', violations);
  }
  const token = await getAccessToken();
  if (opts.signal?.aborted) throw new DOMException('上传已取消', 'AbortError');
  const url = apiUrl(`/app-api/vocab-media?kind=${kind}&filename=${encodeURIComponent(file.name)}`);
  return new Promise<MediaAsset>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) opts.onProgress?.(Math.min(0.99, e.loaded / e.total));
    };
    const onAbort = () => xhr.abort();
    const cleanup = () => opts.signal?.removeEventListener('abort', onAbort);
    xhr.onabort = () => { cleanup(); reject(new DOMException('上传已取消', 'AbortError')); };
    xhr.onerror = () => { cleanup(); reject(new MediaUploadError('网络错误，上传没有完成。请检查网络后重试。', 'NETWORK_ERROR')); };
    xhr.ontimeout = () => { cleanup(); reject(new MediaUploadError('上传超时，请重试。', 'TIMEOUT')); };
    xhr.onload = () => {
      cleanup();
      let body: any = null;
      try { body = JSON.parse(xhr.responseText); } catch { /* 非 JSON */ }
      if (xhr.status >= 200 && xhr.status < 300 && body?.asset) {
        opts.onProgress?.(1);
        resolve(body.asset as MediaAsset);
        return;
      }
      const violations: MediaViolation[] = Array.isArray(body?.violations) ? body.violations : [];
      const message = typeof body?.error === 'string' && body.error
        ? body.error
        : `上传失败（HTTP ${xhr.status}）。请稍后重试。`;
      reject(new MediaUploadError(message, body?.code ?? 'MEDIA_UPLOAD_FAILED', violations));
    };
    if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });
    xhr.send(file);
  });
}

function walkNodes(nodes: ExtensionNode[] | undefined, visit: (n: ExtensionNode) => void) {
  for (const n of nodes ?? []) {
    visit(n);
    walkNodes(n.content, visit);
  }
}

/** 发布前本地结构/引用格式校验：损坏的图片/视频/B 站节点会让发布停下来并指出词条。 */
export function extensionReferenceProblems(doc: ExtensionDoc | null | undefined): string[] {
  if (!doc) return [];
  const problems = new Set<string>();
  walkNodes(doc.content, (n) => {
    const a = n.attrs ?? {};
    if (n.type === 'bilibiliVideo' && !(typeof a.bvid === 'string' && /^BV[0-9A-Za-z]{10}$/.test(a.bvid))) {
      problems.add('含无效的 B 站视频（BV 号格式不正确）');
    }
    if (n.type === 'video' && !(typeof a.assetId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(a.assetId))) {
      problems.add('含无效的视频（缺少本地视频资产编号）');
    }
    if (n.type === 'image') {
      const hasAsset = typeof a.assetId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(a.assetId);
      if (!hasAsset && !isSafeHttpUrl(a.src, true)) problems.add('含无效的图片（既不是本地图片也不是 HTTPS 外链）');
    }
  });
  return [...problems];
}

/** 向服务端核对资产：只认 status=ready 的 vocab_media 记录。返回仍不可用的 assetId。 */
export async function findUnreadyAssets(assetIds: string[]): Promise<string[]> {
  if (!assetIds.length) return [];
  const token = await getAccessToken();
  const res = await fetch(apiUrl('/app-api/vocab-media/validate'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ assetIds }),
  });
  let body: any = null;
  try { body = await res.json(); } catch { /* ignore */ }
  if (!res.ok) {
    throw new Error(body?.error ?? `检查媒体文件失败（HTTP ${res.status}）`);
  }
  return Array.isArray(body?.missing) ? body.missing : [];
}

/**
 * 发布前校验全部词条的延伸材料。抛出带词条名称的可读错误；
 * 没有引用任何本地素材时不会发网络请求。
 */
export async function assertExtensionsPublishable(items: VocabItem[]): Promise<void> {
  const idToTerms = new Map<string, Set<string>>();
  for (const item of items) {
    if (!item.extension) continue;
    const local = extensionReferenceProblems(item.extension);
    if (local.length) {
      throw new Error(`词条「${item.term}」的延伸材料：${[...new Set(local)].join('；')}`);
    }
    for (const id of collectExtensionAssetIds(item.extension)) {
      if (!idToTerms.has(id)) idToTerms.set(id, new Set());
      idToTerms.get(id)!.add(item.term);
    }
  }
  const ids = [...idToTerms.keys()];
  if (!ids.length) return;
  const missing = await findUnreadyAssets(ids);
  if (missing.length) {
    const detail = missing.map((id) => `「${[...(idToTerms.get(id) ?? [])].join('、')}」的素材 ${id}`).join('；');
    throw new Error(`以下延伸材料引用的媒体文件不存在或未就绪，请重新上传后再发布：${detail}`);
  }
}

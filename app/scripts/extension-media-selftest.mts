// 延伸材料媒体自测：图片/视频真实文件预检、Worker 上传与 Range 读取。
// 不访问网络、不连接 Supabase/R2；Worker 用 esbuild 打成临时 ESM 后 import，mock R2 与 fetch。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { probeMp4Buffer } from '../src/lib/mp4Probe.ts';
import { videoProbeViolations } from '../src/lib/videoRules.ts';
import { EXTENSION_MEDIA_LIMITS } from '../src/lib/extension.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(here, 'fixtures', 'extension');
// esbuild 的输出文件放在脚本目录下的临时目录（结束后删除）；系统临时目录在受限环境下不可写。
const tmpDir = fs.mkdtempSync(path.join(here, '.tmp-media-selftest-'));

let passed = 0;
let failed = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) passed++;
  else { failed++; failures.push(name); console.log(`  FAIL: ${name}${detail !== undefined ? ` — ${detail}` : ''}`); }
}
function eq(name, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  check(name, a === e, `actual=${a} expected=${e}`);
}
function includes(name, text, needle) {
  check(name, typeof text === 'string' && text.includes(needle), `expected substring ${JSON.stringify(needle)} in ${JSON.stringify(text)}`);
}
function section(title) { console.log(`\n## ${title}`); }
const ab = (buf) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
const fixture = (name) => fs.readFileSync(path.join(fixtureDir, name));

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]);

// 客户端 vocabMedia.ts 引用了 ./supabase（无扩展名），Node 不能直接执行；
// 用 esbuild 打包并把 supabase 客户端替换成不联网的 stub，只测其中纯预检函数。
const clientOut = path.join(tmpDir, 'vocab-media-client.mjs');
await build({
  entryPoints: [path.join(here, '..', 'src', 'lib', 'vocabMedia.ts')],
  bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile: clientOut, logLevel: 'silent',
  define: { 'import.meta.env.VITE_LOCAL_API': '"0"' },
  plugins: [{
    name: 'stub-supabase',
    setup(b) {
      b.onResolve({ filter: /^\.\/supabase$/ }, () => ({ path: 'stub-supabase', namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        loader: 'js',
        contents: "export const supabase = { auth: { getSession: async () => ({ data: { session: { access_token: 'test-token' } } }) } };",
      }));
    },
  }],
});
const clientMedia = await import(pathToFileURL(clientOut).href);
const { validateImageFile, validateVideoFile, MediaUploadError } = clientMedia;

// ============================================================
section('客户端图片预检 validateImageFile');
{
  const ok = new File([PNG], 'a.png', { type: 'image/png' });
  eq('合法 PNG 无违规', validateImageFile(ok), []);
  const svg = new File(['<svg xmlns="http://www.w3.org/2000/svg"></svg>'], 'a.svg', { type: 'image/svg+xml' });
  const sv = validateImageFile(svg);
  eq('SVG 类型被拒', sv.map((v) => v.code), ['IMAGE_FORMAT']);
  includes('SVG 报错明确说不支持 SVG', sv[0].message, '不支持 SVG');
  includes('SVG 违规 limit 列出支持格式', sv[0].limit, 'JPEG / PNG / WebP / GIF');
  const empty = new File([], 'empty.txt', { type: 'text/plain' });
  eq('同时列格式与空文件两项', validateImageFile(empty).map((v) => v.code), ['IMAGE_FORMAT', 'EMPTY_FILE']);
  const big = new File([new Uint8Array(EXTENSION_MEDIA_LIMITS.imageBytes + 1)], 'big.png', { type: 'image/png' });
  const bv = validateImageFile(big);
  eq('超 5MB 图片被拒', bv.map((v) => v.code), ['IMAGE_TOO_LARGE']);
  eq('超限违规 actual=真实字节数', bv[0].actual, EXTENSION_MEDIA_LIMITS.imageBytes + 1);
  eq('超限违规 limit=5MB 字节数', bv[0].limit, String(EXTENSION_MEDIA_LIMITS.imageBytes));
  includes('超限报错含实际大小', bv[0].message, '5.0 MB');
  includes('超限报错含上限', bv[0].message, '上限 5.0 MB');
}

// ============================================================
section('MP4 真实夹具：客户端探测与共享规则');
const fixtureExpect = {
  'valid-h264-aac.mp4': [],
  'valid-h264-silent.mp4': [],
  'valid-h264-aac-moov-end.mp4': [],
  'vp9-aac.mp4': ['VIDEO_CODEC'],
  'h264-mp3.mp4': ['AUDIO_CODEC'],
  'hevc-aac.mp4': ['VIDEO_CODEC'],
  'vp9-mp3.mp4': ['VIDEO_CODEC', 'AUDIO_CODEC'],
  'audio-only.m4a': ['VIDEO_TRACK_MISSING'],
  'quicktime-h264-aac.mov': ['VIDEO_NOT_MP4'],
};
for (const [name, codes] of Object.entries(fixtureExpect)) {
  const probe = await probeMp4Buffer(ab(fixture(name)));
  const violations = videoProbeViolations(probe);
  eq(`${name} 违规码`, violations.map((v) => v.code), codes);
  check(`${name} 每条违规都有字段/实际值/上限/可读原因`, violations.every((v) => v.field && v.actual !== undefined && v.limit && v.message));
  if (name.startsWith('valid')) {
    check(`${name} probe.ok`, probe.ok === true);
    includes(`${name} 视频为 H.264`, probe.videoCodec ?? '', 'avc1');
    check(`${name} 有视频尺寸`, Number(probe.width) > 0 && Number(probe.height) > 0);
    check(`${name} 有时长`, Number(probe.durationMs) > 0);
  }
  if (name === 'valid-h264-silent.mp4') eq('无音轨也通过', probe.audioCodecs, []);
  if (name === 'valid-h264-aac.mp4') {
    eq('有且仅有一条音轨', probe.audioCodecs?.length, 1);
    includes('音轨为 AAC', probe.audioCodecs?.[0] ?? '', 'mp4a.40');
  }
  if (name === 'vp9-aac.mp4') includes('VP9 违规说明编码', violations[0].actual, 'VP9');
  if (name === 'h264-mp3.mp4') includes('MP3 违规说明编码', violations[0].actual, 'MP3');
  if (name === 'hevc-aac.mp4') includes('HEVC 违规说明编码', violations[0].actual, 'H.265');
  if (name === 'quicktime-h264-aac.mov') includes('MOV 给出导出建议', violations[0].message, 'MP4');
  if (name === 'vp9-mp3.mp4') {
    includes('同时列出的视频错误', violations.find((v) => v.code === 'VIDEO_CODEC')?.message, 'H.264');
    includes('同时列出的音频错误', violations.find((v) => v.code === 'AUDIO_CODEC')?.message, 'AAC');
  }
}

// ============================================================
section('客户端视频预检 validateVideoFile');
{
  const valid = await validateVideoFile(new File([fixture('valid-h264-aac.mp4')], 'valid.mp4', { type: 'video/mp4' }));
  eq('合规视频无违规', valid, []);
  const dm = await validateVideoFile(new File([fixture('vp9-mp3.mp4')], 'both.mp4', { type: 'video/mp4' }));
  eq('不合规视频一次列全视频+音频两项', dm.map((v) => v.code), ['VIDEO_CODEC', 'AUDIO_CODEC']);
  const silent = await validateVideoFile(new File([fixture('valid-h264-silent.mp4')], 'silent.mp4', { type: 'video/mp4' }));
  eq('无音轨视频通过', silent, []);
  const empty = await validateVideoFile(new File([], 'empty.mp4', { type: 'video/mp4' }));
  eq('空视频报 EMPTY_FILE', empty.map((v) => v.code), ['EMPTY_FILE']);
  const trunc = await validateVideoFile(new File([fixture('valid-h264-aac.mp4').subarray(0, 400)], 'broken.mp4', { type: 'video/mp4' }));
  eq('截断视频报 VIDEO_UNREADABLE', trunc.map((v) => v.code), ['VIDEO_UNREADABLE']);
  check('MediaUploadError 可携带并保留违规列表', (() => {
    const err = new MediaUploadError('x', 'MEDIA_VALIDATION_FAILED', dm);
    return err instanceof Error && err.code === 'MEDIA_VALIDATION_FAILED' && err.violations.length === 2;
  })());
}

// ============================================================
section('加载 Worker（esbuild 临时打包）');
const outfile = path.join(tmpDir, 'vocab-media-worker.mjs');
await build({
  entryPoints: [path.join(here, '..', 'worker', 'vocabMedia.ts')],
  bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile, logLevel: 'silent',
});
const worker = await import(pathToFileURL(outfile).href);
check('Worker 导出所需函数', ['sniffImageMime', 'extractMp4Header', 'probeVideoBytes', 'handleVocabMediaRead', 'handleVocabMediaApi', 'mediaObjectKey'].every((k) => typeof worker[k] === 'function'));

// ============================================================
section('Worker 图片 magic 嗅探');
{
  const sniff = (bytes) => worker.sniffImageMime(ab(bytes));
  eq('JPEG', sniff(JPEG), 'image/jpeg');
  eq('PNG', sniff(PNG), 'image/png');
  eq('GIF87a', sniff(Buffer.from('GIF87a......')), 'image/gif');
  eq('GIF89a', sniff(Buffer.from('GIF89a......')), 'image/gif');
  eq('WebP', sniff(Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP'), Buffer.from('VP8 ')])), 'image/webp');
  eq('SVG 文本被拒', sniff(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
  eq('BMP 被拒', sniff(Buffer.from('BM1234567890')), null);
  eq('空文件被拒', sniff(Buffer.alloc(0)), null);
  eq('只有 PNG 前 7 字节被拒', sniff(PNG.subarray(0, 7)), null);
  eq('RIFF 但不是 WEBP 被拒', sniff(Buffer.from('RIFF\0\0\0\0WAVE')), null);
}

// ============================================================
section('Worker MP4：只提取 ftyp+moov，服务端复核与客户端一致');
{
  for (const [name, codes] of Object.entries(fixtureExpect)) {
    const bytes = fixture(name);
    const probe = await worker.probeVideoBytes(ab(bytes));
    const violations = videoProbeViolations(probe);
    eq(`Worker ${name} 违规码`, violations.map((v) => v.code), codes);
  }
  const valid = fixture('valid-h264-aac.mp4');
  const header = worker.extractMp4Header(ab(valid));
  check('有效视频能提取到头部', header instanceof Uint8Array && header.length > 0);
  check('只保留头部，远小于原文件', header.length < valid.length);
  check('提取的字节不含 mdat 媒体负载', !Buffer.from(header).includes(Buffer.from('mdat')));
  const end = fixture('valid-h264-aac-moov-end.mp4');
  const endHeader = worker.extractMp4Header(ab(end));
  check('moov 在文件末尾也能提取', endHeader instanceof Uint8Array && endHeader.length > 0 && endHeader.length < end.length);
  eq('随机字节无 moov 返回 null', worker.extractMp4Header(ab(Buffer.from('not an mp4 file at all, just some text................'))), null);
  eq('只有 ftyp 无 moov 返回 null', worker.extractMp4Header(ab(valid.subarray(0, 32))), null);
  eq('截断的视频无 moov 返回 null', worker.extractMp4Header(ab(valid.subarray(0, 400))), null);
  const bad = await worker.probeVideoBytes(ab(Buffer.from('random bytes not mp4')));
  eq('损坏文件 probe 失败', bad.ok, false);
  eq('损坏文件错误码 VIDEO_UNREADABLE', videoProbeViolations(bad).map((v) => v.code), ['VIDEO_UNREADABLE']);
  const p = await worker.probeVideoBytes(ab(valid));
  check('Worker 提取宽度/高度/时长', p.width > 0 && p.height > 0 && p.durationMs > 0);
  // 只有 ftyp + moov（无 mdat）也应可被 mp4box 解析为轨道信息
  const headerProbe = await probeMp4Buffer(ab(header));
  eq('抽出的头部单独可读轨道号', headerProbe.videoCodec, p.videoCodec);
  eq('抽出的头部单独可读时长', headerProbe.durationMs, p.durationMs);
}

// ============================================================
section('Mock R2 / Supabase fetch 与读接口 Range');
class MockBucket {
  constructor() { this.objects = new Map(); this.puts = []; this.deletes = []; this.heads = []; this.gets = []; this.putFail = false; this.headFail = false; }
  async put(key, bytes, opts = {}) {
    if (this.putFail) throw new Error('mock R2 put failure');
    const copy = new Uint8Array(bytes instanceof ArrayBuffer ? bytes : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    const contentType = opts.httpMetadata?.contentType ?? 'application/octet-stream';
    this.objects.set(key, { bytes: copy, contentType });
    this.puts.push({ key, bytes: copy.length, contentType, customMetadata: opts.customMetadata });
  }
  async delete(key) { this.deletes.push(key); this.objects.delete(key); }
  async head(key) {
    this.heads.push(key);
    if (this.headFail) throw new Error('mock R2 head failure');
    const o = this.objects.get(key);
    if (!o) return null;
    return { key, size: o.bytes.length, httpEtag: `"mock-${key}"`, httpMetadata: { contentType: o.contentType } };
  }
  async get(key, opts) {
    this.gets.push({ key, opts });
    const o = this.objects.get(key);
    if (!o) return null;
    let body = o.bytes;
    if (opts?.range) body = o.bytes.slice(opts.range.offset, opts.range.offset + opts.range.length);
    return { key, size: o.bytes.length, httpEtag: `"mock-${key}"`, httpMetadata: { contentType: o.contentType }, body: new Response(body).body };
  }
}

const bucket = new MockBucket();
const ASSET = 'asset1234';
const assetBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
await bucket.put(worker.mediaObjectKey(ASSET), ab(assetBytes), { httpMetadata: { contentType: 'video/mp4' } });
bucket.puts = [];
const readEnv = { VOCAB_MEDIA: bucket };
const readUrl = (p) => new URL(`https://vocab.test${p}`);
const getRead = async (p, init) => worker.handleVocabMediaRead(new Request(`https://vocab.test${p}`, init), readEnv, readUrl(p));
{
  const full = await getRead(`/skill-api/vocab-media/${ASSET}`);
  eq('全量 GET → 200', full.status, 200);
  eq('全量字节正确', Buffer.compare(Buffer.from(await full.arrayBuffer()), assetBytes), 0);
  eq('Content-Type 来自对象元数据', full.headers.get('content-type'), 'video/mp4');
  eq('Content-Length=全量', full.headers.get('content-length'), '256');
  eq('Accept-Ranges=bytes', full.headers.get('accept-ranges'), 'bytes');
  includes('长缓存 immutable', full.headers.get('cache-control'), 'immutable');
  eq('ETag 透传', full.headers.get('etag'), `"mock-extensions/${ASSET}"`);
  eq('X-Content-Type-Options=nosniff', full.headers.get('x-content-type-options'), 'nosniff');
  eq('读接口开放 CORS', full.headers.get('access-control-allow-origin'), '*');

  const cases = [
    ['bytes=0-9', 0, 9, 206], ['bytes=10-19', 10, 19, 206], ['bytes=100-', 100, 255, 206],
    ['bytes=250-9999', 250, 255, 206], ['bytes=-10', 246, 255, 206], ['bytes=-9999', 0, 255, 206],
    ['bytes=0-9999', 0, 255, 206], ['bytes=0-255', 0, 255, 206],
  ];
  for (const [h, start, end, status] of cases) {
    const r = await getRead(`/skill-api/vocab-media/${ASSET}`, { headers: { Range: h } });
    eq(`Range ${h} → ${status}`, r.status, status);
    eq(`Range ${h} Content-Range`, r.headers.get('content-range'), `bytes ${start}-${end}/256`);
    eq(`Range ${h} Content-Length`, r.headers.get('content-length'), String(end - start + 1));
    eq(`Range ${h} 字节区间`, Buffer.compare(Buffer.from(await r.arrayBuffer()), assetBytes.subarray(start, end + 1)), 0);
  }
  for (const h of ['bytes=256-', 'bytes=10-9', 'bytes=-0', 'bytes=999999999999999999999-']) {
    const r = await getRead(`/skill-api/vocab-media/${ASSET}`, { headers: { Range: h } });
    eq(`无法满足的 Range ${h} → 416`, r.status, 416);
    eq(`416 ${h} Content-Range 为 */size`, r.headers.get('content-range'), 'bytes */256');
    eq(`416 ${h} 空响应体`, (await r.arrayBuffer()).byteLength, 0);
  }
  const malformed = await getRead(`/skill-api/vocab-media/${ASSET}`, { headers: { Range: 'items=0-1' } });
  eq('非 bytes 的 Range 被忽略 → 200 全量', malformed.status, 200);
  eq('非 bytes 的 Range 全量字节', (await malformed.arrayBuffer()).byteLength, 256);
  const multi = await getRead(`/skill-api/vocab-media/${ASSET}`, { headers: { Range: 'bytes=0-1,4-5' } });
  eq('多段 Range 按规范可忽略 → 200 全量', multi.status, 200);
  await multi.arrayBuffer();

  const head = await getRead(`/skill-api/vocab-media/${ASSET}`, { method: 'HEAD' });
  eq('HEAD 无 Range → 200', head.status, 200);
  eq('HEAD 无 body', head.body, null);
  eq('HEAD 给出 Content-Length', head.headers.get('content-length'), '256');
  eq('HEAD 给出 Accept-Ranges', head.headers.get('accept-ranges'), 'bytes');
  eq('HEAD 给出 Content-Type', head.headers.get('content-type'), 'video/mp4');

  const missing = await getRead('/skill-api/vocab-media/assetmissing');
  eq('不存在的资产 → 404', missing.status, 404);
  const badId = await getRead('/skill-api/vocab-media/short');
  eq('非法 assetId → 404 不查询 R2', [badId.status, bucket.heads.includes('extensions/short')], [404, false]);
  const traversal = await getRead('/skill-api/vocab-media/..%2Fsecret');
  eq('编码路径穿越被拒 → 404', traversal.status, 404);
  const post = await getRead(`/skill-api/vocab-media/${ASSET}`, { method: 'POST' });
  eq('POST 读接口 → 405', post.status, 405);
  eq('405 带 Allow', post.headers.get('allow'), 'GET, HEAD, OPTIONS');
  const opt = await getRead(`/skill-api/vocab-media/${ASSET}`, { method: 'OPTIONS' });
  eq('读接口 OPTIONS → 204', opt.status, 204);
  eq('读预检带 Allow-Headers: Range', opt.headers.get('access-control-allow-headers'), 'Range');
  const unconfigured = await worker.handleVocabMediaRead(new Request(`https://vocab.test/skill-api/vocab-media/${ASSET}`), {}, readUrl(`/skill-api/vocab-media/${ASSET}`));
  eq('没有 R2 绑定 → 503', unconfigured.status, 503);
  eq('不归读接口管的路径返回 null', await worker.handleVocabMediaRead(new Request('https://vocab.test/skill-api/foo'), readEnv, readUrl('/skill-api/foo')), null);
  const throwing = { VOCAB_MEDIA: { async head() { throw new Error('boom'); }, async get() { throw new Error('boom'); } } };
  const err = await worker.handleVocabMediaRead(new Request(`https://vocab.test/skill-api/vocab-media/${ASSET}`), throwing, readUrl(`/skill-api/vocab-media/${ASSET}`));
  eq('R2 抛错 → 502', err.status, 502);
}

// ============================================================
section('Mock Supabase：上传/校验鉴权与真实写入路径');
const SUPABASE_URL = 'https://supabase.test';
const SUPABASE_ANON_KEY = 'anon-key';
const db = { rows: [], mode: 'ok', validateRows: [{ id: 'asset-good-1', status: 'ready' }, { id: 'asset-notready-1', status: 'failed' }], validateMode: 'ok', requests: [] };
const originalFetch = globalThis.fetch;
const originalError = console.error;
console.error = (...args) => { if (process.env.DEBUG_TESTS) originalError(...args); };
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input.url ?? String(input);
  const headers = new Headers(init.headers ?? {});
  db.requests.push({ url, method: init.method ?? 'GET', headers, body: init.body });
  if (url === `${SUPABASE_URL}/auth/v1/user`) {
    const token = (headers.get('authorization') ?? '').replace(/^Bearer /, '');
    if (token === 'teacher-token') return Response.json({ id: 'teacher-1' });
    if (token === 'dev-token') return Response.json({ id: 'dev-1' });
    if (token === 'student-token') return Response.json({ id: 'student-1' });
    return Response.json({ error: 'invalid' }, { status: 401 });
  }
  if (url.startsWith(`${SUPABASE_URL}/rest/v1/user_roles`)) {
    const token = (headers.get('authorization') ?? '').replace(/^Bearer /, '');
    const role = token === 'teacher-token' ? 'teacher' : token === 'dev-token' ? 'developer' : 'student';
    return Response.json([{ role }]);
  }
  if (url === `${SUPABASE_URL}/rest/v1/vocab_media` && init.method === 'POST') {
    if (db.mode === 'fail404') return new Response('PGRST205 relation "vocab_media" not found', { status: 404 });
    if (db.mode === 'fail500') return new Response('database unavailable', { status: 500 });
    db.rows.push(JSON.parse(init.body));
    return new Response(null, { status: 201 });
  }
  if (url.startsWith(`${SUPABASE_URL}/rest/v1/vocab_media?select=id,status`)) {
    if (db.validateMode === 'fail') return new Response('unavailable', { status: 503 });
    if (db.validateMode === 'empty') return Response.json([]);
    return Response.json(db.validateRows);
  }
  throw new Error(`Unexpected fetch in test: ${url}`);
};

const ENV = { SUPABASE_URL, SUPABASE_ANON_KEY, VOCAB_MEDIA: bucket };
const uploadReq = ({ bytes = PNG, kind = 'image', filename = 'photo.png', token = 'teacher-token', contentType = 'application/octet-stream', declaredLength, rawBody } = {}) => {
  const q = new URLSearchParams({ kind, filename });
  const headers = new Headers({ 'Content-Type': contentType });
  if (token !== null) headers.set('Authorization', `Bearer ${token}`);
  if (declaredLength !== undefined) headers.set('Content-Length', String(declaredLength));
  return new Request(`https://vocab.test/app-api/vocab-media?${q}`, { method: 'POST', headers, body: rawBody ?? bytes });
};
const call = (req, env = ENV) => worker.handleVocabMediaApi(req, env, new URL(req.url));
const resetUpload = () => { db.rows = []; db.requests = []; bucket.puts = []; bucket.deletes = []; bucket.objects.clear(); db.mode = 'ok'; };

resetUpload();
{
  const noToken = await call(uploadReq({ token: null }));
  eq('上传缺 token → 401 UNAUTHORIZED', [noToken.status, (await noToken.json()).code], [401, 'UNAUTHORIZED']);
  const badToken = await call(uploadReq({ token: 'bogus' }));
  eq('上传无效 token → 401 INVALID_SESSION', [badToken.status, (await badToken.json()).code], [401, 'INVALID_SESSION']);
  const student = await call(uploadReq({ token: 'student-token' }));
  eq('学生上传 → 403 FORBIDDEN', [student.status, (await student.json()).code], [403, 'FORBIDDEN']);
  eq('被拒的上传不写 R2/数据库', [bucket.puts.length, db.rows.length], [0, 0]);
  const dev = await call(uploadReq({ token: 'dev-token', bytes: PNG, filename: 'dev.png' }));
  eq('开发者可上传', dev.status, 201);
  const devBody = await dev.json();
  eq('开发者上传归类正确', [devBody.asset.kind, devBody.asset.mime], ['image', 'image/png']);
  check('返回的 assetId 是安全的 UUID 形态', /^[a-f0-9-]{36}$/.test(devBody.asset.assetId));
  resetUpload();

  const noBucket = await call(uploadReq(), { SUPABASE_URL, SUPABASE_ANON_KEY });
  eq('未绑定 R2 → 503 可操作错误', [noBucket.status, (await noBucket.json()).code], [503, 'MEDIA_STORAGE_UNCONFIGURED']);
  const badKind = await call(uploadReq({ kind: 'audio' }));
  eq('非法 kind → 400 INVALID_KIND', [badKind.status, (await badKind.json()).code], [400, 'INVALID_KIND']);
  const getUpload = await call(new Request('https://vocab.test/app-api/vocab-media?kind=image', { method: 'GET' }));
  eq('GET 上传端点 → 405（登录前）', getUpload.status, 405);
  const options = await call(new Request('https://vocab.test/app-api/vocab-media', { method: 'OPTIONS' }));
  eq('上传预检 OPTIONS → 204', options.status, 204);
  eq('非媒体 API 路径返回 null', await worker.handleVocabMediaApi(new Request('https://vocab.test/app-api/ai/complete'), ENV, new URL('https://vocab.test/app-api/ai/complete')), null);

  // 合法图片上传：完整检查 R2 与 vocab_media 行
  const ok = await call(uploadReq({ bytes: PNG, filename: '../../My Photo.png' }));
  eq('教师上传合法 PNG → 201', ok.status, 201);
  const body = await ok.json();
  const asset = body.asset;
  check('成功响应包含 assetId/kind/mime/bytes', !!asset.assetId && asset.kind === 'image' && asset.mime === 'image/png' && asset.bytes === PNG.length);
  eq('原始文件名去掉路径', asset.originalName, 'My Photo.png');
  check('图片响应不带视频尺寸字段', !('width' in asset) && !('height' in asset) && !('durationMs' in asset));
  eq('R2 key 为 extensions/<assetId>', bucket.puts[0].key, `extensions/${asset.assetId}`);
  eq('R2 对象 key 与返回一致', worker.mediaObjectKey(asset.assetId), `extensions/${asset.assetId}`);
  eq('R2 内容类型为 sniff 出的 image/png', bucket.puts[0].contentType, 'image/png');
  eq('R2 写入内容与上传字节一致', bucket.puts[0].bytes, PNG.length);
  eq('数据库插入一条 ready 记录', db.rows.length, 1);
  const row = db.rows[0];
  eq('vocab_media 行字段', [row.id, row.kind, row.object_key, row.mime, row.bytes, row.width, row.height, row.duration_ms, row.original_name, row.status, row.uploaded_by],
    [asset.assetId, 'image', `extensions/${asset.assetId}`, 'image/png', PNG.length, null, null, null, 'My Photo.png', 'ready', 'teacher-1']);
  const insertReq = db.requests.find((r) => r.url === `${SUPABASE_URL}/rest/v1/vocab_media` && r.method === 'POST');
  eq('插入用调用者 token', insertReq.headers.get('authorization'), 'Bearer teacher-token');
  eq('插入使用 anon apikey', insertReq.headers.get('apikey'), SUPABASE_ANON_KEY);
  eq('插入返回 minimal', insertReq.headers.get('prefer'), 'return=minimal');
  resetUpload();

  const longName = '名'.repeat(250) + '.png';
  const truncated = await call(uploadReq({ bytes: PNG, filename: longName }));
  eq('超长文件名仍可上传', truncated.status, 201);
  eq('原始文件名截到 200 字', (await truncated.json()).asset.originalName.length, 200);
  resetUpload();

  // SVG 伪装成 PNG 后缀：服务端必须看内容拒绝
  const svg = await call(uploadReq({ bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), filename: 'evil.png' }));
  const svgBody = await svg.json();
  eq('SVG 伪装后缀/Content-Type → 400 IMAGE_VALIDATION_FAILED', [svg.status, svgBody.code], [400, 'IMAGE_VALIDATION_FAILED']);
  eq('服务端图片违规项结构完整', svgBody.violations.map((v) => [v.field, v.code, v.actual]), [['format', 'IMAGE_FORMAT', '无法识别的文件内容']]);
  includes('服务端也说明不支持 SVG', svgBody.violations[0].limit, '不支持 SVG');
  eq('校验失败不写 R2/数据库', [bucket.puts.length, db.rows.length], [0, 0]);

  const tooBig = await call(uploadReq({ bytes: Buffer.alloc(EXTENSION_MEDIA_LIMITS.imageBytes + 1), filename: 'big.png' }));
  const tooBigBody = await tooBig.json();
  eq('超 5MB 图片 → 413 MEDIA_TOO_LARGE', [tooBig.status, tooBigBody.code], [413, 'MEDIA_TOO_LARGE']);
  includes('服务端超限说明含实际上限', tooBigBody.error, '5.0 MB');
  check('服务端超限附带结构化 violation', Array.isArray(tooBigBody.violations) && tooBigBody.violations[0]?.field === 'size' && tooBigBody.violations[0]?.actual === EXTENSION_MEDIA_LIMITS.imageBytes + 1);
  eq('超限不写 R2/数据库', [bucket.puts.length, db.rows.length], [0, 0]);

  // 视频：一次列全、合法入库、格式/尺寸
  const badVideo = await call(uploadReq({ bytes: fixture('vp9-mp3.mp4'), kind: 'video', filename: 'both.mp4' }));
  const badVideoBody = await badVideo.json();
  eq('不合规视频 → 400 VIDEO_VALIDATION_FAILED', [badVideo.status, badVideoBody.code], [400, 'VIDEO_VALIDATION_FAILED']);
  eq('服务端一次列全视频+音频违规', badVideoBody.violations.map((v) => v.code), ['VIDEO_CODEC', 'AUDIO_CODEC']);
  includes('服务端视频报错含可读错误信息', badVideoBody.error, '只支持 H.264');
  includes('服务端视频报错含音频错误信息', badVideoBody.error, '只支持 AAC');
  check('服务端违规有实际值', badVideoBody.violations.every((v) => v.actual && v.limit));
  eq('不合规视频不写 R2/数据库', [bucket.puts.length, db.rows.length], [0, 0]);

  const quick = await call(uploadReq({ bytes: fixture('quicktime-h264-aac.mov'), kind: 'video', filename: 'clip.mov' }));
  const quickBody = await quick.json();
  eq('MOV 虽后缀 mov 也按内容判 → VIDEO_NOT_MP4', [quick.status, quickBody.violations.map((v) => v.code)], [400, ['VIDEO_NOT_MP4']]);
  const clip = await call(uploadReq({ bytes: fixture('valid-h264-aac.mp4'), kind: 'video', filename: 'Clip.mp4' }));
  eq('合法 H.264/AAC MP4 → 201', clip.status, 201);
  const clipBody = await clip.json();
  const clipAsset = clipBody.asset;
  eq('视频返回 mime video/mp4/kind video/originalName', [clipAsset.mime, clipAsset.kind, clipAsset.originalName], ['video/mp4', 'video', 'Clip.mp4']);
  check('视频返回宽高与时长（>0）', clipAsset.width > 0 && clipAsset.height > 0 && clipAsset.durationMs > 0);
  eq('视频元数据落库宽高时长 bytes', [db.rows[0].width, db.rows[0].height, db.rows[0].duration_ms, db.rows[0].bytes], [clipAsset.width, clipAsset.height, clipAsset.durationMs, clipAsset.bytes]);
  eq('R2 视频 Content-Type=video/mp4', bucket.puts[0].contentType, 'video/mp4');
  eq('R2 视频落盘大小=上传字节', bucket.puts[0].bytes, fixture('valid-h264-aac.mp4').length);
  resetUpload();

  const noAudio = await call(uploadReq({ bytes: fixture('valid-h264-silent.mp4'), kind: 'video', filename: 'silent.mp4' }));
  eq('无音轨 MP4 也可上传', noAudio.status, 201);
  resetUpload();

  const declared = await call(uploadReq({ bytes: PNG, kind: 'video', filename: 'huge.mp4', declaredLength: EXTENSION_MEDIA_LIMITS.videoBytes + 1 }));
  const declaredBody = await declared.json();
  eq('声明超过 100MB → 立即 413', [declared.status, declaredBody.code], [413, 'MEDIA_TOO_LARGE']);
  includes('视频超限错误说明含实际上限 100.0 MB', declaredBody.error, '100.0 MB');
  check('视频超限 violation 记录 actual/limit', declaredBody.violations?.[0]?.actual === EXTENSION_MEDIA_LIMITS.videoBytes + 1 && declaredBody.violations?.[0]?.limit === String(EXTENSION_MEDIA_LIMITS.videoBytes));
  eq('超限不读/不写 R2', bucket.puts.length, 0);
  resetUpload();

  const empty = await call(uploadReq({ bytes: new Uint8Array(0), filename: 'empty.png' }));
  eq('空文件 → 400 EMPTY_FILE', [empty.status, (await empty.json()).code], [400, 'EMPTY_FILE']);

  // 写入失败与回滚
  bucket.putFail = true;
  const storageFail = await call(uploadReq());
  eq('R2 put 失败 → 502 MEDIA_STORAGE_FAILED', [storageFail.status, (await storageFail.json()).code], [502, 'MEDIA_STORAGE_FAILED']);
  eq('R2 put 失败不登记数据库', db.rows.length, 0);
  bucket.putFail = false;
  db.mode = 'fail404';
  const dbFail = await call(uploadReq());
  const dbFailBody = await dbFail.json();
  eq('元数据表缺失 → 502 MEDIA_DB_FAILED', [dbFail.status, dbFailBody.code], [502, 'MEDIA_DB_FAILED']);
  includes('缺表时给管理员可操作提示', dbFailBody.error, '数据表尚未建立');
  eq('登记失败会回滚删除刚写入的 R2 对象', bucket.deletes.length, 1);
  eq('回滚后的 R2 为空', bucket.objects.size, 0);
  eq('登记失败不留下数据库行', db.rows.length, 0);
  db.mode = 'fail500';
  const dbFail500 = await call(uploadReq());
  eq('其他数据库错误也 502 并回滚', [dbFail500.status, (await dbFail500.json()).code, bucket.deletes.length, bucket.objects.size], [502, 'MEDIA_DB_FAILED', 2, 0]);
  db.mode = 'ok';
  resetUpload();
}

// ============================================================
section('发布前校验端点 /app-api/vocab-media/validate');
{
  const valReq = (body, token = 'teacher-token', method = 'POST') => {
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (token !== null) headers.set('Authorization', `Bearer ${token}`);
    return new Request('https://vocab.test/app-api/vocab-media/validate', { method, headers, body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined });
  };
  resetUpload();
  db.requests = [];
  const unauth = await call(valReq({ assetIds: ['asset-good-1'] }, null));
  eq('校验端点同样要教师鉴权（缺 token 401）', unauth.status, 401);
  const stu = await call(valReq({ assetIds: ['asset-good-1'] }, 'student-token'));
  eq('学生不能调用校验端点（403）', stu.status, 403);
  const badJson = await call(valReq('{oops'));
  eq('校验端点坏 JSON → 400', badJson.status, 400);
  const notArray = await call(valReq({ assetIds: 'asset-good-1' }));
  eq('assetIds 非数组 → 400', notArray.status, 400);
  const tooMany = await call(valReq({ assetIds: Array.from({ length: 1001 }, (_, i) => `asset-${i}`) }));
  eq('assetIds 超过 1000 → 400', tooMany.status, 400);
  const vget = await call(valReq(undefined, 'teacher-token', 'GET'));
  eq('GET 校验端点 → 405', vget.status, 405);

  const empty = await call(valReq({ assetIds: [] }));
  eq('空数组直接返回 missing:[]', [empty.status, (await empty.json()).missing], [200, []]);

  db.requests = [];
  db.validateRows = [{ id: 'asset-good-1', status: 'ready' }, { id: 'asset-notready-1', status: 'failed' }];
  const mixed = await call(valReq({ assetIds: ['asset-good-1', 'asset-missing-1', 'asset-notready-1', 'bad id!', 'asset-good-1', 42] }));
  const mixedBody = await mixed.json();
  eq('只认 ready，其他计入 missing，去重并保留非法 id', [mixed.status, mixedBody.missing], [200, ['asset-missing-1', 'asset-notready-1', 'bad id!', 42]]);
  const queries = db.requests.filter((r) => r.url.includes('vocab_media?select=id,status'));
  eq('校验查询只查询合法 id（4→1 个 chunk）', [queries.length, queries[0].url.includes('id=in.(asset-good-1,asset-missing-1,asset-notready-1)')], [1, true]);
  eq('校验查询向学生不可信的 token 透传当前教师身份', queries[0].headers.get('authorization'), 'Bearer teacher-token');

  db.validateMode = 'empty';
  db.requests = [];
  const many = Array.from({ length: 85 }, (_, i) => `asset-${String(i).padStart(4, '0')}`);
  const manyRes = await call(valReq({ assetIds: many }));
  const manyBody = await manyRes.json();
  eq('85 个资产全部未查到 → missing 85 个', [manyRes.status, manyBody.missing.length], [200, 85]);
  eq('校验查询按 80 一批拆分', db.requests.filter((r) => r.url.includes('vocab_media?select=id,status')).length, 2);
  db.validateMode = 'fail';
  const fail = await call(valReq({ assetIds: ['asset-good-1'] }));
  eq('核对服务失败 → 502 MEDIA_VALIDATE_FAILED', [fail.status, (await fail.json()).code], [502, 'MEDIA_VALIDATE_FAILED']);
  db.validateMode = 'ok';
}

globalThis.fetch = originalFetch;
console.error = originalError;
fs.rmSync(tmpDir, { recursive: true, force: true });

console.log(`\n== 延伸材料媒体自测：${passed} passed, ${failed} failed ==`);
if (failed) { console.log('失败项：\n' + failures.map((f) => ' - ' + f).join('\n')); process.exit(1); }

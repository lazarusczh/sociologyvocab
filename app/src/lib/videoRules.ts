// 视频合规规则的纯函数部分：教师端预检与 Worker 端复核共用这一份，
// 不依赖 DOM / Supabase，可安全打进 Worker。
import type { Mp4ProbeResult } from './mp4Probe';

export interface MediaViolation {
  field: string;
  code: string;
  actual: string | number | boolean | null;
  limit: string;
  message: string;
}

function videoCodecLabel(codec: string): string {
  const c = codec.toLowerCase();
  if (c.startsWith('avc1') || c.startsWith('avc3')) return `H.264（${codec}）`;
  if (c.startsWith('hvc1') || c.startsWith('hev1')) return `H.265 / HEVC（${codec}）`;
  if (c.startsWith('vp09')) return `VP9（${codec}）`;
  if (c.startsWith('vp08')) return `VP8（${codec}）`;
  if (c.startsWith('av01')) return `AV1（${codec}）`;
  if (c.startsWith('mp4v')) return `MPEG-4 Visual（${codec}）`;
  if (c.includes('avc')) return `H.264（${codec}）`;
  return codec;
}

function audioCodecLabel(codec: string): string {
  const c = codec.toLowerCase();
  if (c.startsWith('mp4a.6b') || c === 'mp3' || c.startsWith('.mp3')) return `MP3（${codec}）`;
  if (c.startsWith('opus')) return `Opus（${codec}）`;
  if (c.startsWith('ac-3') || c.startsWith('ec-3')) return `Dolby（${codec}）`;
  if (c.startsWith('flac')) return `FLAC（${codec}）`;
  return codec;
}

const MP4_BRANDS = /^(isom|iso[2-9]|mp4[1-9]|avc1|m4v |dash|msnv|f4v |dby1)$/i;

/** 把 MP4 探测结果转成一条条可读的违规项；全部合格返回 []。 */
export function videoProbeViolations(probe: Mp4ProbeResult): MediaViolation[] {
  const out: MediaViolation[] = [];
  if (!probe.ok) {
    out.push({
      field: 'container', code: 'VIDEO_UNREADABLE', actual: probe.error ?? '无法解析', limit: '有效的 MP4 文件',
      message: `无法读取视频信息：${probe.error ?? '不是有效的 MP4 文件'}`,
    });
    return out;
  }
  const brands = probe.brands ?? [];
  if (brands.some((b) => b.toLowerCase() === 'qt  ') || brands.some((b) => b.toLowerCase() === 'qt')) {
    out.push({
      field: 'container', code: 'VIDEO_NOT_MP4', actual: 'MOV / QuickTime', limit: 'MP4 封装',
      message: '这个文件是 MOV / QuickTime 封装，需要先导出为 MP4。',
    });
  } else if (!brands.some((b) => MP4_BRANDS.test(b.trim()))) {
    const actual = brands.length ? brands.join(', ') : '未知容器';
    out.push({
      field: 'container', code: 'VIDEO_NOT_MP4', actual, limit: 'MP4 封装',
      message: `没有识别为 MP4 封装（文件标识：${actual}）。`,
    });
  }
  if (!probe.videoCodec) {
    out.push({
      field: 'videoCodec', code: 'VIDEO_TRACK_MISSING', actual: '未检测到视频轨道', limit: 'H.264（avc1）',
      message: '文件里没有视频轨道，请换一个包含画面的 MP4。',
    });
  } else if (!/^avc[13]/i.test(probe.videoCodec)) {
    const actual = videoCodecLabel(probe.videoCodec);
    out.push({
      field: 'videoCodec', code: 'VIDEO_CODEC', actual, limit: 'H.264（avc1）',
      message: `视频编码是 ${actual}，目前只支持 H.264 / AVC。`,
    });
  }
  for (const codec of probe.audioCodecs ?? []) {
    if (!/^mp4a\.40/i.test(codec)) {
      const actual = audioCodecLabel(codec);
      out.push({
        field: 'audioCodec', code: 'AUDIO_CODEC', actual, limit: 'AAC（没有音轨也可以）',
        message: `音频编码是 ${actual}，目前只支持 AAC（没有音轨也可以）。`,
      });
    }
  }
  return out;
}

export const ALLOWED_IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const;

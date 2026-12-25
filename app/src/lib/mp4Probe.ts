// 用 mp4box.js 读取 MP4 轨道信息（浏览器与 Worker 共用）。
// 这里不依赖 DOM；Worker 端传入的是已经单独提取出来的 ftyp+moov 小缓冲。
import { createFile } from 'mp4box';

export interface Mp4ProbeResult {
  ok: boolean;
  error?: string;
  brands?: string[];
  videoCodec?: string;
  audioCodecs?: string[];
  width?: number;
  height?: number;
  durationMs?: number;
}

/**
 * 解析一个包含 ftyp + moov 的完整 MP4 缓冲。
 * 整个文件也可以（moov 在尾部时）。失败或缺少 moov 时返回 ok=false。
 */
export async function probeMp4Buffer(buffer: ArrayBuffer): Promise<Mp4ProbeResult> {
  return new Promise((resolve) => {
    let settled = false;
    let movie: any = null;
    const done = (result: Mp4ProbeResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      const file: any = createFile(false);
      file.onReady = (info: any) => { movie = info; };
      file.onError = (e: unknown) => {
        done({ ok: false, error: `无法解析 MP4 文件：${e instanceof Error ? e.message : String(e)}` });
      };
      const ab: any = buffer.slice(0);
      ab.fileStart = 0;
      file.appendBuffer(ab);
      file.flush();
    } catch (e) {
      done({ ok: false, error: `无法解析 MP4 文件：${e instanceof Error ? e.message : String(e)}` });
      return;
    }
    if (!movie) {
      done({ ok: false, error: '找不到 MP4 的 moov 轨道信息（文件损坏，或不是完整的 MP4）' });
      return;
    }
    try {
      const video = movie.videoTracks?.[0];
      const audio = movie.audioTracks ?? [];
      const width = video?.video?.width ?? video?.track_width;
      const height = video?.video?.height ?? video?.track_height;
      const timescale = Number(movie.timescale);
      const duration = Number(movie.duration);
      done({
        ok: true,
        brands: Array.isArray(movie.brands) ? movie.brands.filter((b: unknown): b is string => typeof b === 'string') : [],
        videoCodec: typeof video?.codec === 'string' ? video.codec : undefined,
        audioCodecs: audio.map((t: any) => typeof t?.codec === 'string' ? t.codec : 'unknown').filter(Boolean),
        width: typeof width === 'number' && width > 0 ? Math.round(width) : undefined,
        height: typeof height === 'number' && height > 0 ? Math.round(height) : undefined,
        durationMs: timescale > 0 && duration > 0 ? Math.round((duration / timescale) * 1000) : undefined,
      });
    } catch (e) {
      done({ ok: false, error: `读取 MP4 轨道信息失败：${e instanceof Error ? e.message : String(e)}` });
    }
  });
}

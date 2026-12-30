// 首页作业通知：服务端 RPC 数据层 + 全站轮询 / 浏览器通知。
//
// 安全边界：目标班级、学生范围、有效期都由数据库决定，前端只展示服务端返回的数据。
import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from './supabase';

export type HomeworkAudience = 'A1' | 'A2';
export type BrowserNotifyPermission = NotificationPermission | 'unsupported';

export interface HomeworkNotice {
  id: string;
  quiz_id: string;
  title: string;
  code: string;
  audience: HomeworkAudience;
  syllabus: string;
  published_at: string;
  expires_at: string | null;
}

export interface HomeworkNoticeClass {
  id: string;
  name: string;
  student_count: number;
}

export interface HomeworkNoticePreview {
  quiz_id: string;
  title: string;
  code: string;
  kind: string;
  syllabus: string;
  papers: string[];
  eligible: boolean;
  reason: string;
  audience: HomeworkAudience | null;
  classes: HomeworkNoticeClass[];
  student_count: number;
  notice: (HomeworkNotice & { active: boolean }) | null;
}

function rpcError(error: { message?: string } | null, fallback: string): string {
  return error?.message || fallback;
}

function normalizeNotice(raw: unknown): HomeworkNotice | null {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;
  if (typeof v.id !== 'string' || typeof v.quiz_id !== 'string') return null;
  if (v.audience !== 'A1' && v.audience !== 'A2') return null;
  // code 保持服务端返回的字符串，绝不转数字：前导零是密码的一部分。
  const code = typeof v.code === 'string' ? v.code : String(v.code ?? '');
  return {
    id: v.id,
    quiz_id: v.quiz_id,
    title: typeof v.title === 'string' ? v.title : '',
    code,
    audience: v.audience,
    syllabus: typeof v.syllabus === 'string' ? v.syllabus : '',
    published_at: typeof v.published_at === 'string' ? v.published_at : '',
    expires_at: typeof v.expires_at === 'string' ? v.expires_at : null,
  };
}

function parseJson(data: unknown): unknown {
  if (typeof data !== 'string') return data;
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}

export async function fetchStudentHomeworkNotices(): Promise<HomeworkNotice[]> {
  const { data, error } = await supabase.rpc('student_homework_notices');
  if (error) throw new Error(rpcError(error, '读取作业通知失败'));
  const parsed = parseJson(data);
  if (!Array.isArray(parsed)) return [];
  return parsed.map(normalizeNotice).filter((n): n is HomeworkNotice => n !== null);
}

function normalizePreview(raw: unknown, quizId: string): HomeworkNoticePreview | null {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;
  const noticeRaw = v.notice;
  const notice = normalizeNotice(noticeRaw);
  const classes: HomeworkNoticeClass[] = Array.isArray(v.classes)
    ? v.classes.flatMap((c) => {
      if (!c || typeof c !== 'object') return [];
      const item = c as Record<string, unknown>;
      if (typeof item.id !== 'string' || typeof item.name !== 'string') return [];
      return [{
        id: item.id,
        name: item.name,
        student_count: Number.isFinite(Number(item.student_count)) ? Number(item.student_count) : 0,
      }];
    })
    : [];
  return {
    quiz_id: typeof v.quiz_id === 'string' ? v.quiz_id : quizId,
    title: typeof v.title === 'string' ? v.title : '',
    code: typeof v.code === 'string' ? v.code : String(v.code ?? ''),
    kind: typeof v.kind === 'string' ? v.kind : '',
    syllabus: typeof v.syllabus === 'string' ? v.syllabus : '',
    papers: Array.isArray(v.papers) ? v.papers.map(String) : [],
    eligible: v.eligible === true,
    reason: typeof v.reason === 'string' ? v.reason : '',
    audience: v.audience === 'A1' || v.audience === 'A2' ? v.audience : null,
    classes,
    student_count: Number.isFinite(Number(v.student_count)) ? Number(v.student_count) : 0,
    notice: notice && noticeRaw && typeof noticeRaw === 'object'
      ? { ...notice, active: (noticeRaw as Record<string, unknown>).active === true }
      : null,
  };
}

export async function fetchHomeworkNoticePreview(quizId: string): Promise<HomeworkNoticePreview> {
  const { data, error } = await supabase.rpc('preview_homework_notice', { p_quiz_id: quizId });
  if (error) throw new Error(rpcError(error, '读取通知预览失败'));
  const preview = normalizePreview(parseJson(data), quizId);
  if (!preview) throw new Error('通知预览格式异常');
  return preview;
}

export async function publishHomeworkNotice(quizId: string): Promise<HomeworkNoticePreview> {
  const { data, error } = await supabase.rpc('publish_homework_notice', { p_quiz_id: quizId });
  if (error) throw new Error(rpcError(error, '发布首页通知失败'));
  // RPC 直接返回最新 preview，不必再请求一次；只有返回格式异常时才回退读取。
  const preview = normalizePreview(parseJson(data), quizId);
  return preview ?? fetchHomeworkNoticePreview(quizId);
}

export async function revokeHomeworkNotice(quizId: string): Promise<boolean> {
  const { data, error } = await supabase.rpc('revoke_homework_notice', { p_quiz_id: quizId });
  if (error) throw new Error(rpcError(error, '撤下首页通知失败'));
  return data === true;
}

export function homeworkAudienceLabel(audience: HomeworkAudience | null | undefined): string {
  if (audience === 'A1') return 'A1（AS）';
  if (audience === 'A2') return 'A2';
  return '无法判定';
}

export function formatHomeworkDeadline(expiresAt: string | null | undefined): string {
  if (!expiresAt) return '未设置截止时间（老师撤下后消失）';
  const d = new Date(expiresAt);
  if (Number.isNaN(d.getTime())) return '截止时间未知';
  return `${d.toLocaleString('zh-CN', { hour12: false })} 截止`;
}

function notificationSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window;
}

function currentPermission(): BrowserNotifyPermission {
  return notificationSupported() ? Notification.permission : 'unsupported';
}

function noticeKey(n: HomeworkNotice): string {
  return `${n.id}:${n.published_at}`;
}

function seenStorageKey(userId: string): string {
  return `socio_homework_notice_seen_v1:${userId}`;
}

function readSeen(userId: string): string[] | null {
  try {
    const raw = localStorage.getItem(seenStorageKey(userId));
    if (raw === null) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return null;
  }
}

function writeSeen(userId: string, keys: string[]): void {
  try {
    localStorage.setItem(seenStorageKey(userId), JSON.stringify(keys.slice(-200)));
  } catch {
    // 无痕模式/配额满时，浏览器通知退化为仅站内横幅；不影响轮询读取。
  }
}

function markCurrentSeen(userId: string, notices: HomeworkNotice[]): void {
  const existing = readSeen(userId) ?? [];
  const merged = Array.from(new Set([...existing, ...notices.map(noticeKey)]));
  writeSeen(userId, merged);
}

/**
 * 全站学生通知轮询。仅传 enabled=true 的学生账号生效；30 秒轮询，切回前台/恢复联网立即复查。
 * 浏览器通知只对「本次轮询新出现的通知」弹出；首次加载/刚开启权限时把当前通知记为已见，不补弹。
 */
export function useStudentHomeworkNotices(
  enabled: boolean,
  userId: string | null,
  onOpenQuiz: () => void,
) {
  const [notices, setNotices] = useState<HomeworkNotice[]>([]);
  const [error, setError] = useState('');
  const [permission, setPermission] = useState<BrowserNotifyPermission>(() => currentPermission());
  const openRef = useRef(onOpenQuiz);
  const noticesRef = useRef<HomeworkNotice[]>([]);

  useEffect(() => {
    openRef.current = onOpenQuiz;
  }, [onOpenQuiz]);
  useEffect(() => {
    noticesRef.current = notices;
  }, [notices]);

  useEffect(() => {
    if (!enabled || !userId) {
      setNotices([]);
      setError('');
      return;
    }
    let cancelled = false;
    let fetching = false;
    setNotices([]);
    setError('');
    setPermission(currentPermission());

    const tick = async () => {
      if (fetching) return;
      fetching = true;
      try {
        const next = await fetchStudentHomeworkNotices();
        if (cancelled) return;
        setError('');
        setNotices(next);
        noticesRef.current = next;

        const keys = next.map(noticeKey);
        const seen = readSeen(userId);
        // 首次在这个浏览器登录：把当前通知作为基线，避免升级后一打开就连续弹窗。
        if (seen !== null) {
          const seenSet = new Set(seen);
          const fresh = next.filter((n) => !seenSet.has(noticeKey(n)));
          if (fresh.length > 0 && notificationSupported() && Notification.permission === 'granted') {
            for (const n of fresh) {
              try {
                const popup = new Notification(`作业通知：${n.title}`, {
                  body: `作业密码：${n.code}\n${formatHomeworkDeadline(n.expires_at)}\n点击回到网站完成作业。`,
                  tag: `socio-homework-${n.id}-${n.published_at}`,
                });
                popup.onclick = () => {
                  window.focus();
                  openRef.current();
                  popup.close();
                };
              } catch {
                // 某些移动浏览器 / WebView 不允许直接构造 Notification，站内横幅仍然有效。
              }
            }
          }
        }
        writeSeen(userId, Array.from(new Set([...(seen ?? []), ...keys])));
      } catch (e) {
        if (!cancelled) setError((e as Error).message || '读取作业通知失败');
      } finally {
        fetching = false;
      }
    };

    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        setPermission(currentPermission());
        void tick();
      }
    };
    const onOnline = () => void tick();

    void tick();
    const id = window.setInterval(() => void tick(), 30000);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
    };
  }, [enabled, userId]);

  const enableBrowserNotifications = useCallback(async () => {
    if (!notificationSupported()) {
      setPermission('unsupported');
      return;
    }
    // 用户开启之前已经存在的通知只保留站内横幅，不补弹桌面通知。
    if (userId) markCurrentSeen(userId, noticesRef.current);
    try {
      const p = await Notification.requestPermission();
      setPermission(p);
    } catch {
      setPermission(currentPermission());
    }
  }, [userId]);

  return {
    notices,
    error,
    permission,
    enableBrowserNotifications,
  };
}

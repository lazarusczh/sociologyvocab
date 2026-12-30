import { useEffect, useState } from 'react';
import type { Quiz } from '../lib/types';
import {
  fetchHomeworkNoticePreview,
  formatHomeworkDeadline,
  homeworkAudienceLabel,
  publishHomeworkNotice,
  revokeHomeworkNotice,
  type HomeworkNoticePreview,
} from '../lib/homeworkNotices';

interface Props {
  quiz: Quiz | null;
  onClose: () => void;
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('zh-CN', { hour12: false });
}

/**
 * 教师端首页通知弹窗：先看服务端资格预览与目标人数，再由教师确认发布或撤下。
 * 发布不是创建作业的副作用，只有这里的「确认发布」按钮会真正发送。
 */
export default function HomeworkNoticeDialog({ quiz, onClose }: Props) {
  const quizId = quiz?.id ?? null;
  const [preview, setPreview] = useState<HomeworkNoticePreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<'publish' | 'revoke' | null>(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');

  useEffect(() => {
    if (!quizId) {
      setPreview(null);
      setLoading(false);
      setBusy(null);
      setError('');
      setMsg('');
      return;
    }
    let alive = true;
    setLoading(true);
    setPreview(null);
    setError('');
    setMsg('');
    fetchHomeworkNoticePreview(quizId)
      .then((p) => { if (alive) setPreview(p); })
      .catch((e) => { if (alive) setError((e as Error).message || '读取通知预览失败'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [quizId]);

  useEffect(() => {
    if (!quizId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [quizId, busy, onClose]);

  if (!quiz) return null;

  const activeNotice = preview?.notice?.active ? preview.notice : null;
  const expiredNotice = preview?.notice && !preview.notice.active ? preview.notice : null;

  const publish = async () => {
    if (!preview || busy) return;
    setBusy('publish');
    setError('');
    setMsg('');
    try {
      const p = await publishHomeworkNotice(preview.quiz_id);
      setPreview(p);
      setMsg(p.notice?.active
        ? '已发布到学生首页；符合条件的学生下次打开或刷新网站即可看到。'
        : '发布请求已完成，但通知当前不是有效状态，请关闭后重新核对。');
    } catch (e) {
      setError((e as Error).message || '发布首页通知失败');
    } finally {
      setBusy(null);
    }
  };

  const revoke = async () => {
    if (!preview || busy) return;
    setBusy('revoke');
    setError('');
    setMsg('');
    try {
      const ok = await revokeHomeworkNotice(preview.quiz_id);
      setPreview((prev) => prev ? { ...prev, notice: null } : prev);
      setMsg(ok
        ? '已从学生首页撤下；已经发出的浏览器通知无法收回。'
        : '这条通知已经不在首页，无需重复撤下。');
    } catch (e) {
      setError((e as Error).message || '撤下首页通知失败');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      className="homework-modal__backdrop"
      role="presentation"
      onClick={() => { if (!busy) onClose(); }}
    >
      <div
        className="card homework-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="homework-notice-dialog-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="homework-modal__head">
          <div>
            <div className="homework-modal__eyebrow">教师端 · 手动推送</div>
            <h3 id="homework-notice-dialog-title">作业首页通知</h3>
          </div>
          <button className="ghost homework-modal__close" onClick={onClose} disabled={!!busy} aria-label="关闭">
            ×
          </button>
        </div>

        {loading && <p className="muted">正在核对作业和可发送的班级…</p>}
        {error && <div className="homework-modal__error" role="alert">{error}</div>}
        {msg && <div className="homework-modal__ok" role="status">{msg}</div>}

        {!loading && preview && (
          <>
            <div className="homework-modal__snapshot">
              <div className="homework-modal__snapshot-title">{preview.title}</div>
              <div className="homework-modal__snapshot-meta">
                {preview.papers.length > 0 ? preview.papers.join('、') : '未指定 Paper'}
                {' · '}
                {homeworkAudienceLabel(preview.audience)}
                {' · '}
                {preview.syllabus || '大纲未知'}
              </div>
              <div className="homework-modal__snapshot-code">
                <span>作业密码（原样显示）</span>
                <strong>{preview.code}</strong>
              </div>
            </div>

            {activeNotice ? (
              <div className="homework-modal__status is-active">
                <strong>当前状态：已发布到学生首页</strong>
                <span>发布时间：{formatTime(activeNotice.published_at)}</span>
                <span>{formatHomeworkDeadline(activeNotice.expires_at)}</span>
              </div>
            ) : expiredNotice ? (
              <div className="homework-modal__status is-muted">
                <strong>之前的通知已不在有效期</strong>
                <span>如果仍在截止时间内，可以重新发布；每次重新发布都需要教师再次确认。</span>
              </div>
            ) : (
              <div className="homework-modal__status is-idle">
                <strong>尚未发布</strong>
                <span>发布前不会向任何学生显示首页通知或浏览器通知。</span>
              </div>
            )}

            {preview.eligible ? (
              <>
                <div className="homework-modal__section">
                  <div className="homework-modal__section-title">
                    发送对象：{homeworkAudienceLabel(preview.audience)} · {preview.student_count} 名已分班学生
                  </div>
                  <div className="homework-modal__classes">
                    {preview.classes.map((c) => (
                      <span className="homework-modal__class-chip" key={c.id}>
                        {c.name} <b>{c.student_count} 人</b>
                      </span>
                    ))}
                  </div>
                  <p className="muted homework-modal__note">
                    仅包含你名下、同一 9699 大纲且年级匹配的班级；不包含其他教师的班级、教师/开发者账号或未分班账号。
                    学生看到的标题、密码、有效期以发布这一份快照为准。
                  </p>
                </div>
                <div className="homework-modal__section">
                  <div className="homework-modal__section-title">有效期</div>
                  <div>{formatHomeworkDeadline(quiz.due_at)}</div>
                  <p className="muted homework-modal__note">
                    到截止时间自动从首页消失；也可以随时在这里提前撤下。之后修改作业标题、密码、Paper、大纲或截止时间会自动撤下旧通知。
                  </p>
                </div>
              </>
            ) : (
              <div className="homework-modal__status is-blocked">
                <strong>这份作业目前不能发布</strong>
                <span>{preview.reason || '无法判断目标班级。'}</span>
                <span>请先回到作业列表修改作业，再重新打开本窗口预览。</span>
              </div>
            )}
          </>
        )}

        <div className="homework-modal__actions">
          {preview && !preview.eligible && <button onClick={onClose} disabled={!!busy}>知道了</button>}
          {preview && preview.eligible && !activeNotice && (
            <>
              <button onClick={onClose} disabled={!!busy}>先不发布</button>
              <button className="primary" onClick={publish} disabled={!!busy || loading}>
                {busy === 'publish' ? '发布中…' : expiredNotice ? '重新确认发布' : '确认发布到首页'}
              </button>
            </>
          )}
          {activeNotice && (
            <>
              <button onClick={onClose} disabled={!!busy}>关闭</button>
              <button className="danger" onClick={revoke} disabled={!!busy || loading}>
                {busy === 'revoke' ? '撤下中…' : '撤下首页通知'}
              </button>
            </>
          )}
          {!loading && !preview && (
            <button onClick={onClose}>关闭</button>
          )}
        </div>
      </div>
    </div>
  );
}

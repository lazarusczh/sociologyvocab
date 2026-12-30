import type { View } from '../App';
import {
  formatHomeworkDeadline,
  homeworkAudienceLabel,
  type BrowserNotifyPermission,
  type HomeworkNotice,
} from '../lib/homeworkNotices';

interface Props {
  notices: HomeworkNotice[];
  permission: BrowserNotifyPermission;
  error: string;
  onEnableBrowserNotifications: () => void;
  go: (v: View) => void;
}

/**
 * 学生首页的作业通知横幅。
 * 展示服务端已经按班级/年级/有效期筛过的全部通知；不在前端做推送对象判断。
 */
export default function StudentHomeworkBanners({
  notices,
  permission,
  error,
  onEnableBrowserNotifications,
  go,
}: Props) {
  const showPermissionHint = notices.length > 0;

  return (
    <section className="homework-notices" aria-label="作业通知">
      {notices.map((n) => (
        <div className="homework-notice" role="status" key={n.id}>
          <div className="homework-notice__eyebrow">
            <span className="homework-notice__dot" aria-hidden />
            作业通知
            <span className="homework-notice__audience">{homeworkAudienceLabel(n.audience)}</span>
          </div>
          <div className="homework-notice__main">
            <div className="homework-notice__info">
              <strong className="homework-notice__title">{n.title}</strong>
              <div className="homework-notice__deadline">{formatHomeworkDeadline(n.expires_at)}</div>
            </div>
            <div className="homework-notice__code-wrap">
              <span className="homework-notice__code-label">作业密码</span>
              <span className="homework-notice__code">{n.code}</span>
            </div>
            <button className="primary homework-notice__cta" onClick={() => go('quiz')}>
              去完成作业
            </button>
          </div>
        </div>
      ))}

      {error && showPermissionHint && (
        <div className="homework-notices__error" role="alert">作业通知暂时没刷新成功：{error}</div>
      )}

      {permission === 'default' && (
        <div className="homework-notices__optin">
          <span>想在网页挂到后台时收到新作业提醒？</span>
          <button className="ghost" onClick={onEnableBrowserNotifications}>开启浏览器通知</button>
          <span className="homework-notices__hint">需要保持本网站打开；只会在有新通知时提醒。</span>
        </div>
      )}
      {showPermissionHint && permission === 'granted' && (
        <div className="homework-notices__status">
          <span className="badge success">浏览器通知已开启</span>
          <span>网站保持打开时，会在后台检查新通知。</span>
        </div>
      )}
      {showPermissionHint && permission === 'denied' && (
        <div className="homework-notices__status">
          浏览器通知已被阻止；仍可查看本页横幅，如需桌面提醒请在浏览器的站点设置中重新允许。
        </div>
      )}
      {showPermissionHint && permission === 'unsupported' && (
        <div className="homework-notices__status">
          当前浏览器不支持桌面通知；本页横幅仍会正常提醒。
        </div>
      )}
    </section>
  );
}

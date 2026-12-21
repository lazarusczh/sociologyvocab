// 教师后台顶部横幅：本周还有几个班没设置「练习推荐」（2026-12-21）
//
// 与 ScoreAlertBanner 同位置（AdminPanel 外壳内，任意后台页可见）；点「去设置」跳到「每周推荐」页；
// 「本周不再提醒」按 用户+自然周 记在本地 localStorage（下周自然再出现）。
// 推荐发布 / 撤回后 RecommendPanel 会派发 PRACTICE_REC_EVENT 让这里即时刷新。

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useStore } from '../lib/store';
import { listRecsForWeek } from '../lib/cloud';
import { weekRangeLabel, weekStartKey } from '../lib/scope';
import { PRACTICE_REC_EVENT } from '../lib/practiceRecEvents';

export default function PracticeRecBanner({ onGoRecommend }: { onGoRecommend: () => void }) {
  const { myClasses, isTeacher, authUser } = useStore();
  const weekStart = weekStartKey();
  const [recClassIds, setRecClassIds] = useState<Set<string>>(new Set());
  const [loaded, setLoaded] = useState(false);
  const [muted, setMuted] = useState(false);

  const muteKey = `socio_vocab_rec_banner_muted:${authUser?.id ?? 'anon'}:${weekStart}`;
  useEffect(() => {
    try {
      setMuted(localStorage.getItem(muteKey) === '1');
    } catch {
      setMuted(false);
    }
  }, [muteKey]);

  const ids = useMemo(() => new Set(myClasses.map((c) => c.id)), [myClasses]);

  const load = useCallback(async () => {
    if (!isTeacher || ids.size === 0) {
      setLoaded(true);
      return;
    }
    try {
      const recs = await listRecsForWeek(weekStart);
      setRecClassIds(new Set(recs.filter((r) => ids.has(r.class_id)).map((r) => r.class_id)));
    } catch {
      // 网络失败：不显示横幅（不阻塞后台其它功能）
    } finally {
      setLoaded(true);
    }
  }, [isTeacher, ids, weekStart]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const onChanged = () => { void load(); };
    window.addEventListener(PRACTICE_REC_EVENT, onChanged);
    return () => window.removeEventListener(PRACTICE_REC_EVENT, onChanged);
  }, [load]);

  const unset = myClasses.filter((c) => !recClassIds.has(c.id));
  if (!isTeacher || !loaded || muted || unset.length === 0) return null;

  const mute = () => {
    try {
      localStorage.setItem(muteKey, '1');
    } catch {
      // 忽略存储失败：仅本次隐藏
    }
    setMuted(true);
  };

  return (
    <div className="card score-alert" style={{ marginBottom: '0.9rem' }}>
      <div className="score-alert__main">
        <div className="score-alert__body">
          <div className="score-alert__title">
            📅 本周练习推荐（{weekRangeLabel(weekStart)}）还有 {unset.length} 个班未设置
          </div>
          <div className="muted score-alert__names">{unset.map((c) => c.name).join('、')}</div>
        </div>
        <div className="row tight">
          <button
            type="button"
            className="primary"
            style={{ minHeight: '44px', height: '44px', padding: '0 1rem', fontSize: '0.85rem' }}
            onClick={onGoRecommend}
          >
            去设置
          </button>
          <button
            type="button"
            className="ghost"
            style={{ minHeight: '44px', height: '44px', padding: '0 1rem', fontSize: '0.85rem' }}
            onClick={mute}
          >
            本周不再提醒
          </button>
        </div>
      </div>
    </div>
  );
}

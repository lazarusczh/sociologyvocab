import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ackScoreAlerts,
  latestScoreEntries,
  listBonusCardUses,
  listQuizBriefs,
  listScoreAcks,
  listScoreAlertSubs,
  listStaffIds,
} from '../lib/cloud';
import { buildScoreAlerts, scoreAlertText, type ScoreAlertItem } from '../lib/scoreAlerts';

// 教师后台任意页顶部的「需更新分数」横幅。
//
// 起因（2026-12-02）：旧的「需重新登分」标记只出现在测验/作业列表的 ManageBac 列，
// 且必须存在 mb_write_log 快照才成立；教师一直用油猴 / 手动粘贴登分，那张表是空的
// ⇒ 标记永远显示「未记录登分」，等于没有提醒。这里改成看学生侧事件（订正 / 加分卡）
// + 教师手动确认，并放在后台外壳里，切到哪个页都看得见。
//
// 2026-12-08 增加第三类事件：**教师上次登分之后才交卷的**（迟交）。
// 水位线取 max(最近一次登分时间, 最近一次「我已更新」时间)；两者都单调前进，
// 所以登完分或确认之后，早于水位线的交卷就不再提醒。
//
// 多条提醒**不叠加**：只显示最新的一条；确认后自动显示下一条。

const POLL_MS = 60_000;

export default function ScoreAlertBanner() {
  const [items, setItems] = useState<ScoreAlertItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const loading = useRef(false);
  const mounted = useRef(true);

  const load = useCallback(async () => {
    if (loading.current) return;
    loading.current = true;
    try {
      const quizzes = await listQuizBriefs();
      if (quizzes.length === 0) {
        if (mounted.current) {
          setItems([]);
          setError('');
        }
        return;
      }
      const ids = quizzes.map((q) => q.id);
      const [subs, acks, cardUses, staff, entries] = await Promise.all([
        listScoreAlertSubs(ids),
        listScoreAcks(ids),
        listBonusCardUses(ids),
        listStaffIds(),
        latestScoreEntries(ids),
      ]);
      if (!mounted.current) return;
      setItems(buildScoreAlerts({
        quizzes,
        subs,
        acks,
        cardUses,
        entries,
        staffIds: new Set(staff),
      }));
      setError('');
    } catch (e) {
      if (mounted.current) setError((e as Error).message || String(e));
    } finally {
      loading.current = false;
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    // 延后一拍再查：避免在 effect 内同步触发 setState（react/set-state-in-effect）。
    const kick = window.setTimeout(() => { void load(); }, 0);
    // 教师可能长时间停在同一页：每分钟重算一次；标签页隐藏时不查。
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, POLL_MS);
    const onWake = () => {
      if (document.visibilityState === 'visible') void load();
    };
    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('focus', onWake);
    return () => {
      mounted.current = false;
      window.clearTimeout(kick);
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('focus', onWake);
    };
  }, [load]);

  const first = items[0];

  const confirm = async () => {
    if (!first || busy) return;
    setBusy(true);
    setError('');
    try {
      // 写的是**当前列表算出的事件快照**：确认期间新发生的订正不在快照里，
      // 刷新后会继续提醒，不会因为一次确认被吞掉。
      await ackScoreAlerts(first.quizId, first.events);
      setItems((prev) => prev.filter((x) => x.quizId !== first.quizId));
      void load();
    } catch (e) {
      setError('确认失败：' + ((e as Error).message || String(e)));
    } finally {
      setBusy(false);
    }
  };

  if (!first && !error) return null;

  // 标题已经把前两个名字列进去了（见 scoreAlertText），这里只在还有人没点名时补全名单，
  // 否则同一批名字会连着出现两遍。
  const nameText = first && first.names.length > 2
    ? first.names.slice(2, 7).join('、') + (first.names.length > 7 ? ` 等 ${first.names.length} 人` : '')
    : '';

  // 原因拆解：一次只给「哪几类」和「各几人」，不做交叉表格 —— 横幅是余光扫一眼的东西。
  const reasonText = first
    ? [
        first.lateCount > 0 ? `登分后才交卷 ${first.lateCount} 人` : '',
        first.correctionCount > 0 ? `完成订正 ${first.correctionCount} 人` : '',
        first.cardCount > 0 ? `使用加分卡 ${first.cardCount} 人` : '',
      ].filter(Boolean).join('；')
    : '';

  return (
    <div className="card score-alert" role="status" aria-live="polite" style={{ marginBottom: '0.9rem' }}>
      <div className="score-alert__main">
        <div className="score-alert__body">
          {first && <div className="score-alert__title">{scoreAlertText(first)}</div>}
          {first && reasonText && <div className="muted score-alert__names">{reasonText}</div>}
          {first && nameText && <div className="muted score-alert__names">另有：{nameText}</div>}
          {first && items.length > 1 && (
            <div className="muted score-alert__more">
              还有 {items.length - 1} 份作业待确认；确认这份后会显示下一份。
            </div>
          )}
          {error && <div className="score-alert__err">提醒检查失败：{error}（稍后自动重试）</div>}
        </div>
        {first && (
          <button
            className="primary"
            onClick={confirm}
            disabled={busy}
            title="已把最新分数填进 ManageBac 后点这里；只消除提醒、把此刻记为「已登分到这一刻」，不改成绩册"
          >
            {busy ? '记录中…' : '我已更新'}
          </button>
        )}
      </div>
    </div>
  );
}

import { useEffect, useMemo, useState } from 'react';
import { useStore } from '../lib/store';
import { masteryLevel } from '../lib/storage';
import { isInWrongBook, emptyCheckIn } from '../lib/checkin';
import {
  todayKey, isDayChecked, computeStreak,
  weekStartKey, addDays, parseKey, dateKeyOf,
  CHECKIN_DAY_GOAL_QUESTIONS, CHECKIN_DAY_GOAL_SECONDS,
} from '../lib/checkin';
import { useServerCheckIn } from '../lib/checkinServer';
import { isServerCheckinEnabled } from '../lib/checkinMode';
import StreakCard from './StreakCard';
import XpCard from './XpCard';
import type { View } from '../App';
import { fetchRunningSession, type LiveSession } from '../lib/live';
import type { BrowserNotifyPermission, HomeworkNotice } from '../lib/homeworkNotices';
import StudentHomeworkBanners from './StudentHomeworkBanners';

interface Props {
  go: (v: View) => void;
  homeworkNotices: HomeworkNotice[];
  homeworkNotifyPermission: BrowserNotifyPermission;
  homeworkNoticeError: string;
  onEnableHomeworkNotify: () => void;
}

const MODES: { key: View; title: string; desc: string }[] = [
  { key: 'quiz', title: '随堂测验 / 作业', desc: '输入老师给的密码进入限时测验' },
  { key: 'flashcards', title: '闪卡记忆', desc: '翻卡看释义，纯自学浏览' },
  { key: 'choice', title: '选择题测验', desc: '四选一，术语与释义配对' },
  { key: 'chain', title: '逻辑接龙 (Beta)', desc: '沿概念间的逻辑关系一步步接龙' },
  { key: 'cloze', title: '语境填空 (Beta)', desc: '结合上下文语境填入术语' },
  { key: 'definition', title: '定义题 (Beta)', desc: '看术语写定义，AI 按必踩要素判分' },
  { key: 'spelling', title: '拼写默写', desc: '看中文释义拼写英文术语' },
  { key: 'matching', title: '匹配题', desc: '术语与释义连线配对' },
  { key: 'crossword', title: '纵横填字', desc: '随机生成填字游戏' },
  { key: 'wordle', title: 'Wordle', desc: '猜术语的字母游戏' },
  { key: 'wrong', title: '错题练习', desc: '复习做错的题目' },
];

// 周历：周一到周日顺序（设计图），index 0=周一 … 6=周日
const WEEK_LABELS = ['一', '二', '三', '四', '五', '六', '日'];

export default function Home({
  go,
  homeworkNotices,
  homeworkNotifyPermission,
  homeworkNoticeError,
  onEnableHomeworkNotify,
}: Props) {
  // scopedVocab：首页「已掌握 / 总数」应按当前大纲可见范围统计（0495 不含 Paper 4 的词条）。
  // 注意 syncVocabFromCloud 仍用原始 vocab 全量同步，这里只影响展示口径。
  const { scopedVocab: vocab, progress, wrongBook, checkin: localCheckin, isTeacher, vocabUpdateBanner, syncVocabFromCloud, dismissVocabBanner } = useStore();

  useEffect(() => { syncVocabFromCloud(); }, [syncVocabFromCloud]);

  // 进行中的课堂活动 → 首页横幅提醒（老师发起后学生不必自己去找入口）
  // 每 15 秒复查一次：老师结束 / 重新开启上一场时，横幅会自己出现或消失（只查一行）
  const [liveSession, setLiveSession] = useState<LiveSession | null>(null);
  useEffect(() => {
    let alive = true;
    const check = async () => {
      try {
        const s = await fetchRunningSession();
        if (alive) setLiveSession(s);
      } catch {
        // 未登录 / 网络异常都不该影响首页
      }
    };
    void check();
    const id = window.setInterval(() => void check(), 15000);
    return () => { alive = false; window.clearInterval(id); };
  }, []);

  // 基础统计
  const validIds = useMemo(() => new Set(vocab.map((v) => v.id)), [vocab]);
  const total = vocab.length;
  const mastered = useMemo(
    () => Object.entries(progress).filter(([id, p]) => validIds.has(id) && masteryLevel(p.mastery) >= 3).length,
    [progress, validIds],
  );
  const wrongCount = useMemo(
    () => Object.keys(wrongBook).filter((id) => validIds.has(id) && isInWrongBook(wrongBook[id])).length,
    [wrongBook, validIds],
  );

  // ---- 打卡数据：**必须与服务端同口径**（2026-10-08 修）----
  // ⚠⚠ 这一块曾经直接读本地 `checkin` —— 于是首页会在**本地**秒数过线时显示「今日已达成」，
  //   而服务端按另一套口径（每题作答区间之和，不含题间空闲与离开页面）判**不达标**。
  //   假期实测：**12 个「学生-天」**因此被误报为成功，学生据此收工（差额 16~538 秒）。
  //   ⇒ 规则：**界面上一切与打卡有关的显示都不能与服务端矛盾。**
  //   （`checkinMode.ts` 的注释原本写「三个使用点必须共用本开关」，首页是第四个、当时漏了。）
  const usingServer = isServerCheckinEnabled();
  const server = useServerCheckIn(undefined, undefined, undefined, usingServer);
  const serverReady = usingServer && !!server.checkin;
  // ⚠ 服务端数据未到 / 取数失败时**绝不退回本地** —— 本地口径偏松，回退等于把那个矛盾原样搬回来。
  //   宁可先用空状态（不勾任何一天、不给达标结论）加一句"正在核对"，也不要一个相反的成功信号。
  //   代价：加载那几百毫秒里连签与累计会显示 0 ⇒ 用 `checklistNote` 说明原因，
  //   否则学生会以为记录丢了（那比口径不准更糟）。
  const checkin = !usingServer ? localCheckin : (server.checkin ?? emptyCheckIn());
  const checklistNote = usingServer && !serverReady
    ? (server.error ? `云端记录暂时读不到（${server.error}）` : '正在核对云端记录…')
    : '';

  const today = todayKey();
  const streak = useMemo(() => computeStreak(checkin), [checkin]);
  const todayStudy = checkin.study[today] || { seconds: 0, questions: 0, correct: 0 };
  const todayDone = Math.min(todayStudy.questions, CHECKIN_DAY_GOAL_QUESTIONS);
  const todayLeft = Math.max(0, CHECKIN_DAY_GOAL_QUESTIONS - todayDone);
  const GOAL_MINUTES = Math.round(CHECKIN_DAY_GOAL_SECONDS / 60);
  const todayMins = Math.floor(todayStudy.seconds / 60);
  const dayDone = todayStudy.seconds >= CHECKIN_DAY_GOAL_SECONDS && todayDone >= CHECKIN_DAY_GOAL_QUESTIONS;
  const needMins = Math.max(0, GOAL_MINUTES - todayMins);

  // 今日目标卡片：题数 / 学习时长 轮播，每 10s 自动切换；
  // 把 goalMetric 作为依赖，使「手动点击切换」后也重新计时，避免刚切完又被自动翻回
  const [goalMetric, setGoalMetric] = useState<'questions' | 'time'>('questions');
  const toggleGoalMetric = () => setGoalMetric((m) => (m === 'questions' ? 'time' : 'questions'));
  useEffect(() => {
    const id = setInterval(toggleGoalMetric, 10000);
    return () => clearInterval(id);
  }, [goalMetric]);

  // 4 项累计统计
  const totalCheckedDays = useMemo(
    () => Object.keys(checkin.study).filter((k) => isDayChecked(checkin, k)).length,
    [checkin],
  );
  const totalQuestions = useMemo(
    () => Object.values(progress).reduce((s, p) => s + p.seenCount, 0),
    [progress],
  );
  const totalCorrect = useMemo(
    () => Object.values(progress).reduce((s, p) => s + p.correctCount, 0),
    [progress],
  );
  const avgAccuracy = totalQuestions > 0 ? Math.round((totalCorrect / totalQuestions) * 100) : 0;

  // 周历：本周 7 天（周一→周日）
  const weekStrip = useMemo(() => {
    const start = parseKey(weekStartKey(new Date()));
    return WEEK_LABELS.map((label, i) => {
      const day = addDays(start, i);
      const key = dateKeyOf(day);
      return { key, label, checked: isDayChecked(checkin, key), isToday: key === today };
    });
  }, [checkin, today]);

  return (
    <div>
      {vocabUpdateBanner && (
        <div className="card" style={{ marginBottom: '0.8rem', borderColor: 'var(--c-primary)' }}>
          <div className="row" style={{ alignItems: 'center' }}>
            <span>{vocabUpdateBanner}</span>
            <span className="spacer" />
            <button className="ghost" onClick={dismissVocabBanner}>关闭</button>
          </div>
        </div>
      )}

      {liveSession && (
        <div className="card" style={{ marginBottom: '0.8rem', borderColor: 'var(--success, #16a34a)' }}>
          <div className="row" style={{ alignItems: 'center' }}>
            <span>
              {isTeacher
                ? `课堂活动进行中（${liveSession.title || '课堂活动'}），点击进入控制台。`
                : `老师正在发起「${liveSession.title || '课堂活动'}」，点击加入。`}
            </span>
            <span className="spacer" />
            <button className="primary" onClick={() => go('live')}>{isTeacher ? '进入' : '加入'}</button>
          </div>
        </div>
      )}

      {!isTeacher && (
        <StudentHomeworkBanners
          notices={homeworkNotices}
          permission={homeworkNotifyPermission}
          error={homeworkNoticeError}
          onEnableBrowserNotifications={onEnableHomeworkNotify}
          go={go}
        />
      )}

      {total === 0 ? (
        <div className="card">
          <div className="empty-state">
            <div className="big">📚</div>
            <h2>欢迎使用社会学词汇</h2>
            {isTeacher ? (
              <>
                <p className="muted">词库还是空的，请先导入 Excel 词汇表开始使用。</p>
                <button className="primary" onClick={() => go('import')} style={{ marginTop: '1rem' }}>
                  导入词汇表
                </button>
              </>
            ) : (
              <p className="muted">词库暂未导入，请等待老师导入词汇表后再来练习。</p>
            )}
          </div>
        </div>
      ) : (
        <>
          {/* ===== 主仪表盘：左（连续学习 + 周历）/ 右（今日目标蓝卡） ===== */}
          <div className="dashboard-hero">
            <div className="dashboard-hero__left">
              <div className="dashboard-streak">
                <span className="dashboard-streak__num">{streak}</span>
                <span className="dashboard-streak__unit">天</span>
                <span className="dashboard-streak__fire" aria-hidden>🔥</span>
              </div>
              <div className="dashboard-streak__sub">
                最长纪录 {checkin.bestStreak} 天
              </div>
              {/* 未就绪时说明「为什么是 0 / 为什么没有勾」——否则学生会以为记录丢了 */}
              {checklistNote && (
                <div className="dashboard-streak__sub">{checklistNote}</div>
              )}
              <div className="week-strip" role="list" aria-label="本周打卡">
                {weekStrip.map((d) => (
                  <div
                    key={d.key}
                    role="listitem"
                    className={`week-strip__cell${d.isToday ? ' is-today' : ''}${d.checked ? ' is-checked' : ''}`}
                    title={d.key}
                  >
                    <div className="week-strip__dot" aria-hidden>{d.checked ? '✓' : ''}</div>
                    <div className="week-strip__label">{d.label}</div>
                  </div>
                ))}
              </div>
            </div>
            <div className="dashboard-hero__right">
              <div
                className="goal-card"
                onClick={toggleGoalMetric}
                title="点击切换 题数 / 时长"
                style={{ cursor: 'pointer' }}
              >
                <div className="goal-card__title">
                  <span>今日目标</span>
                  <span className="goal-card__dots" aria-hidden>
                    <i className={goalMetric === 'questions' ? 'on' : ''} />
                    <i className={goalMetric === 'time' ? 'on' : ''} />
                  </span>
                </div>
                <div className="goal-card__metric" key={goalMetric}>
                  {goalMetric === 'questions' ? (
                    <div className="goal-card__target">
                      <span className="goal-card__num">{todayDone}</span>
                      <span className="goal-card__sub">/{CHECKIN_DAY_GOAL_QUESTIONS} 题</span>
                    </div>
                  ) : (
                    <div className="goal-card__target">
                      <span className="goal-card__num">{todayMins}</span>
                      <span className="goal-card__sub">/{GOAL_MINUTES} 分钟</span>
                    </div>
                  )}
                </div>
                <div className="goal-card__msg">
                  {/* ⚠ **未就绪时不给达标结论** —— 这正是本次要修的矛盾：
                      本地过线就报「今日已达成」，而服务端可能还差几十秒。 */}
                  {checklistNote
                    ? checklistNote
                    : dayDone
                      ? '今日已达成，继续保持！'
                      : `还差 ${needMins} 分钟、${todayLeft} 题完成打卡`}
                </div>
                <button
                  className="primary goal-card__cta"
                  onClick={(e) => { e.stopPropagation(); go('choice'); }}
                >
                  继续今日练习
                </button>
              </div>
            </div>
          </div>

          {/* ===== 4 项累计统计 ===== */}
          <div className="stats-row">
            <div className="stats-row__cell">
              <div className="stats-row__num">{totalCheckedDays}</div>
              <div className="stats-row__label">累计打卡（天）</div>
            </div>
            <div className="stats-row__cell">
              <div className="stats-row__num">{totalQuestions.toLocaleString()}</div>
              <div className="stats-row__label">累计题数</div>
            </div>
            <div className="stats-row__cell">
              <div className="stats-row__num">{avgAccuracy}<span className="stats-row__unit">%</span></div>
              <div className="stats-row__label">平均正确率</div>
            </div>
            <div className="stats-row__cell">
              <div className="stats-row__num">{mastered}<span className="stats-row__unit"> / {total}</span></div>
              <div className="stats-row__label">已掌握词条</div>
            </div>
          </div>

          {/* ===== 等级 / XP（方案 §3.3：今日目标卡下方）=====
              切换生效前不渲染（服务端 XP 恒为 0，显示只会困惑）*/}
          <XpCard />

          {/* ===== 学习打卡详情（保留 StreakCard：双进度条 + 补签） ===== */}
          <StreakCard />
        </>
      )}

      <h2 style={{ marginTop: '1.2rem' }}>选择练习模式</h2>
      <div className="grid cols-3">
        {MODES.map((m) => (
          <button
            key={m.key}
            className="mode-card card"
            onClick={() => go(m.key)}
            disabled={total === 0}
          >
            <img className="mode-card__icon" src={`/mode-icons/${m.key}.svg`} alt="" />
            <strong>{m.title}</strong>
            <span className="desc">
              {m.key === 'wrong' && wrongCount > 0 ? `待复习 ${wrongCount} 题` : m.desc}
            </span>
            {/* Step 5 接入「上次成绩/待复习数」持久化数据；当前为占位 */}
            <span className="mode-card__meta">—</span>
          </button>
        ))}
      </div>

      <div className="row" style={{ marginTop: '1rem' }}>
        <button onClick={() => go('progress')}>查看进度</button>
      </div>
    </div>
  );
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore, useStudySession, useCelebrateCheckIn, useElapsedTimer } from '../lib/store';
import { useRoundXp } from '../lib/xpSummary';
import XpGain from './XpGain';
import type { Quiz, QuizQuestion, QuizSubmission } from '../lib/types';
import { getQuizByCode, getMySubmission, upsertSubmission, submitQuizSubmission, listMySubmissions, useBonusCard, listAnswerEvents } from '../lib/cloud';
import { hasMalformedAnswers } from '../lib/regradeHints';
import { restoreQuizDetail, type RestoredRow } from '../lib/studentScoreExport';
import { gradeQuiz, shuffleQuestionsBySeed, randomOrderSeed, formatDuration, TYPE_LABELS, KIND_LABELS, isAnswerCorrect, answerText, correctAnswerText, matchingCorrectCount, totalPoints, extractWrongItemIds, crosswordClueResults, crosswordCellKey, quizTypeToPracticeMode, isStatType } from '../lib/quiz';
import { shuffle } from '../lib/shuffle';
import CorrectionPractice from './CorrectionPractice';
import CrosswordAnswer, { CrosswordClueResults } from './CrosswordAnswer';
import ConfirmModal from './ConfirmModal';
import { isServerCheckinEnabled } from '../lib/checkinMode';
import { useCardBalance } from '../lib/cards';

type Phase = 'enter' | 'confirm' | 'taking' | 'done';

/** `use_bonus_card()` 的失败原因 → 给学生看的说法（与 `db-migration-bonus-card.sql` 一一对应）。 */
const BONUS_REASON_TEXT: Record<string, string> = {
  no_cards: '没有加分卡了',
  already_used: '这份答卷已经用过加分卡了',
  not_submitted: '这份答卷还没交，不能加分',
  not_owner: '只能给自己的答卷加分',
  no_points: '这份作业没有可计分的题目',
  not_found: '找不到这份答卷',
};

// 把毫秒时长格式化成「X 天 X 小时」的可读文本
function formatLateDuration(ms: number): string {
  const days = Math.floor(ms / 86400000);
  const hours = Math.floor((ms % 86400000) / 3600000);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时`;
  const mins = Math.floor((ms % 3600000) / 60000);
  return `${Math.max(1, mins)} 分钟`;
}

/** 某题是否已作答：只用于交卷确认里的「还有 N 题未作答」提示，不参与判分。
 *  块型题（匹配 / 填字）按「是否填满」判定，与判分口径无关。 */
function isQuestionAnswered(q: QuizQuestion, answers: Record<string, string | number>): boolean {
  if (q.type === 'matching') {
    const pairs = q.pairs ?? [];
    if (pairs.length === 0) return false;
    return pairs.every((p) => answers[p.itemId] !== undefined && String(answers[p.itemId]) !== '');
  }
  if (q.type === 'crossword') {
    const cw = q.crossword;
    if (!cw) return false;
    for (let r = 0; r < cw.grid.length; r++) {
      for (let c = 0; c < cw.grid[r].length; c++) {
        if (!cw.grid[r][c].blocked && !answers[crosswordCellKey(q.id, r, c)]) return false;
      }
    }
    return true;
  }
  if (q.type === 'stat_fill') {
    const n = q.stat?.answers.length ?? 0;
    if (n === 0) return false;
    const parts = String(answers[q.itemId] ?? '').split('\u0001');
    return Array.from({ length: n }, (_, i) => parts[i] ?? '').every((v) => v.trim() !== '');
  }
  const v = answers[q.itemId];
  return v !== undefined && String(v).trim() !== '';
}

export default function QuizTaker() {
  const { authUser, setInQuiz, recordItem } = useStore();
  const [phase, setPhase] = useState<Phase>('enter');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const [quiz, setQuiz] = useState<Quiz | null>(null);
  const [questions, setQuestions] = useState<QuizQuestion[]>([]); // 已按 seed 乱序
  const [answers, setAnswers] = useState<Record<string, string | number>>({});
  const [qi, setQi] = useState(0);
  const [score, setScore] = useState<number | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [submitConfirm, setSubmitConfirm] = useState(false); // 交卷确认弹层（防误触：最后一题的按钮位置就是「下一题」的位置）
  const [confirmArmed, setConfirmArmed] = useState(false); // 弹层里的「确认交卷」延迟可点，防止连点两下直接穿过弹层
  const [grading, setGrading] = useState<QuizSubmission['grading']>(null); // 交卷后回读的评分结算（迟交罚分等）

  const [seed, setSeed] = useState(0);
  const [deadline, setDeadline] = useState<number | null>(null); // 截止时间戳（毫秒）
  const [now, setNow] = useState(Date.now());
  const [leaveCount, setLeaveCount] = useState(0);
  const [resumed, setResumed] = useState(false);

  // 历史结果
  const [historyView, setHistoryView] = useState(false);
  const [historyList, setHistoryList] = useState<{ sub: QuizSubmission; quiz: Quiz | null }[]>([]);
  const [historyDetail, setHistoryDetail] = useState<{ sub: QuizSubmission; quiz: Quiz } | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [correcting, setCorrecting] = useState<{ sub: QuizSubmission; quiz: Quiz } | null>(null); // 正在订正的答卷

  const leaveCountRef = useRef(0);
  const leaveSecondsRef = useRef(0);
  const leftAtRef = useRef<number | null>(null);
  const submittedRef = useRef(false);
  const startTimeRef = useRef(0); // 首次开始答题时间（毫秒），保存/交卷时保持不再被覆盖

  // 退出考试时清理锁导航
  useEffect(() => {
    return () => setInQuiz(false);
  }, [setInQuiz]);

  // 打开历史结果列表
  const openHistory = async () => {
    if (!authUser) { setError('请先登录后查看历史结果'); return; }
    setHistoryLoading(true);
    setError('');
    try {
      setHistoryList(await listMySubmissions(authUser.id));
      setHistoryDetail(null);
      setCorrecting(null);
      setHistoryView(true);
    } catch (e) {
      setError((e as Error).message);
    }
    setHistoryLoading(false);
  };

  // 判断某份记录的结果是否已公布（due_at 为空 = 立即可见；否则需过 due_at）
  const isResultPublished = (quiz: Quiz | null): boolean => {
    if (!quiz?.due_at) return true;
    return new Date(quiz.due_at).getTime() <= Date.now();
  };

  // 查密码
  const lookup = async () => {
    const c = code.trim();
    if (!c) { setError('请输入 4 位密码'); return; }
    setBusy(true);
    setError('');
    try {
      const q = await getQuizByCode(c);
      if (!q) { setError('密码无效，请检查后重试'); setBusy(false); return; }
      // 统一开考时间校验
      if (q.open_at && new Date(q.open_at).getTime() > Date.now()) {
        setError(`尚未到开考时间：${new Date(q.open_at).toLocaleString()}`);
        setBusy(false);
        return;
      }
      // 作业截止时间校验：allow_late=false 的作业过了截止仍拦截；allow_late=true 放行进入（交卷时按罚分规则结算）
      if (q.kind === 'homework' && q.due_at && new Date(q.due_at).getTime() < Date.now() && !q.allow_late) {
        setError('该作业已过截止时间');
        setBusy(false);
        return;
      }
      setQuiz(q);
      setPhase('confirm');
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };

  // 开始答题：拉取自己已有记录（判断是否已交卷/恢复草稿），确定乱序种子与截止时间
  const begin = async () => {
    if (!quiz || !authUser) return;
    setBusy(true);
    setError('');
    try {
      const existing = await getMySubmission(quiz.id, authUser.id);
      if (existing?.status === 'submitted') {
        setError('你已经交过卷了，不能重复作答');
        setBusy(false);
        return;
      }
      const mySeed = existing ? existing.order_seed : randomOrderSeed();
      setSeed(mySeed);
      setQuestions(shuffleQuestionsBySeed(quiz.questions, mySeed));
      if (existing) {
        setAnswers(existing.answers ?? {});
        setLeaveCount(existing.leave_count ?? 0);
        leaveCountRef.current = existing.leave_count ?? 0;
        leaveSecondsRef.current = existing.leave_seconds ?? 0;
        setResumed(true);
      }
      // 锁定首次开始时间；剩余答题秒数：首次 = 时长，恢复 = 冻结值（独立计时字段）
      const startTime = existing ? new Date(existing.started_at).getTime() : Date.now();
      startTimeRef.current = startTime;
      const remainingSec = existing?.remaining_seconds != null
        ? existing.remaining_seconds
        : quiz.duration_minutes * 60;
      setDeadline(Date.now() + remainingSec * 1000);
      setInQuiz(true);
      setPhase('taking');
      timer.reset(); // 整套的作答用时从进入 taking 起算（不含读说明、输码等准备时间）
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };

  // 答题阶段（taking，未交卷中）计入每日打卡学习时长：作业时间与正式练习同口径
  useStudySession(phase === 'taking' && !submitted);
  // 整套作业的作答用时（交卷时按题数均摊后随事件上报）。起点是进入 taking 那一刻。
  const timer = useElapsedTimer();
  // 交卷成功且当天已达标时触发「打卡成功」庆祝（与完成一组正式练习一致）
  const quizFinished = phase === 'done' && submitted;
  useCelebrateCheckIn(quizFinished);
  const xpGain = useRoundXp(quizFinished);

  // 倒计时
  useEffect(() => {
    if (phase !== 'taking' || !deadline) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [phase, deadline]);

  const remaining = deadline ? Math.max(0, Math.floor((deadline - now) / 1000)) : 0;

  // 作业提交截止是否已过（服务器交卷时仍会硬拦截，这里仅前端软提示/禁用）
  // 若教师勾选 allow_late，则截止后仍可交卷（服务器按迟交天数罚分），不拦截
  const dueAtMs = quiz?.due_at ? new Date(quiz.due_at).getTime() : null;
  const overdue = quiz?.kind === 'homework' && dueAtMs != null && now >= dueAtMs;
  const pastDue = overdue && !quiz?.allow_late;
  const isLate = overdue && !!quiz?.allow_late;

  // 预估迟交罚分（与服务器 RPC 算法一致）：返回 { lateDays, penaltyPercent, estimatedPenalty } 或 null
  const lateEstimate = useMemo(() => {
    if (!quiz || !isLate || dueAtMs == null) return null;
    const percents = quiz.grading_rules?.late_penalty?.daily_percents
      ? [...quiz.grading_rules.late_penalty.daily_percents]
      : [10, 20, 30, 40];
    const lateDays = Math.max(1, Math.ceil((now - dueAtMs) / 86400000));
    let pct = 0;
    for (let i = 0; i < lateDays; i++) {
      pct += percents[Math.min(i, percents.length - 1)] ?? 0;
    }
    pct = Math.min(pct, 100);
    const total = totalPoints(quiz.questions);
    const penalty = Math.round((total * pct) / 100);
    return { lateDays, penaltyPercent: pct, estimatedPenalty: penalty };
  }, [quiz, isLate, dueAtMs, now]);

  // 超时自动交卷
  useEffect(() => {
    if (phase === 'taking' && deadline && now >= deadline && !submitted) {
      doSubmit();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now, phase, deadline, submitted]);

  // 切屏/失焦记录
  useEffect(() => {
    if (phase !== 'taking') return;
    // 结算一次离开：不足 1 秒的瞬时失焦（如移动端软键盘收起触发的 window.blur）视为误报，撤销本次计数
    const settleLeave = () => {
      if (leftAtRef.current === null) return;
      const dur = Math.floor((Date.now() - leftAtRef.current) / 1000);
      leftAtRef.current = null;
      if (dur <= 0) {
        leaveCountRef.current = Math.max(0, leaveCountRef.current - 1);
        setLeaveCount(leaveCountRef.current);
      } else {
        leaveSecondsRef.current += dur;
      }
    };
    const onHide = () => {
      if (document.hidden || !document.hasFocus()) {
        if (leftAtRef.current === null) {
          leftAtRef.current = Date.now();
          leaveCountRef.current += 1;
          setLeaveCount(leaveCountRef.current);
        }
      } else {
        settleLeave();
      }
    };
    const onBlur = () => {
      if (leftAtRef.current === null) {
        leftAtRef.current = Date.now();
        leaveCountRef.current += 1;
        setLeaveCount(leaveCountRef.current);
      }
    };
    const onFocus = () => {
      settleLeave();
    };
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
    };
  }, [phase]);

  // 交卷成功后：把每道题结果写入本地错题本/掌握度/打卡（方案 B）
  // ⚠ 块型题（匹配 / 填字）必须**拆到最小计分单元**再 recordItem：
  //   一次 recordItem = 打卡题数 +1、错题本 +1 条。
  //   若整块只记 1 次，学生会「做了 6-8 个词却只算 1 题」，打卡题数与掌握度都会被低估。
  const recordQuizResults = useCallback(() => {
    if (!quiz) return;
    // 用时**均摊**到每个计分单元（匹配按对、填字按词）：交卷是统一动作，无法分辨各花多久。
    // 均摊保证整套的总时长不失真，代价是单项用时不准 —— 但「一次性交卷」本就无从精确。
    const n = Math.max(1, totalPoints(questions));
    const perMs = Math.max(0, Math.round(timer.lap() / n));
    for (const q of questions) {
      if (q.type === 'matching' && q.pairs) {
        // 匹配块：逐对记录（对错按该对 itemId 是否配对正确）
        for (const p of q.pairs) {
          recordItem(p.itemId, answers[p.itemId] === p.itemId, 'matching', { elapsedMs: perMs });
        }
      } else if (q.type === 'crossword' && q.crossword) {
        // 填字块：逐词记录（每个词条独立计入掌握度 / 打卡 / 错题本）
        for (const r of crosswordClueResults(q, answers)) {
          recordItem(r.clue.id, r.correct, 'crossword', { elapsedMs: perMs });
        }
      } else {
        recordItem(q.itemId, isAnswerCorrect(q, answers[q.itemId]), quizTypeToPracticeMode(q.type), { elapsedMs: perMs });
      }
    }
  }, [questions, answers, recordItem, timer]);

  // 交卷
  const doSubmit = useCallback(async () => {
    if (!quiz || !authUser || submittedRef.current) return;
    submittedRef.current = true;
    setSubmitted(true);
    setSubmitConfirm(false); // 超时自动交卷时若弹层正开着，一并关掉
    setBusy(true);
    setError('');
    const finalScore = gradeQuiz(questions, answers);
    setScore(finalScore);
    try {
      await submitQuizSubmission({
        quiz_id: quiz.id,
        user_id: authUser.id,
        email: authUser.email,
        name: authUser.name,
        answers,
        score: finalScore,
        started_at: new Date(startTimeRef.current).toISOString(),
        leave_count: leaveCountRef.current,
        leave_seconds: leaveSecondsRef.current,
        order_seed: seed,
        total_points: totalPoints(questions),
      });
      recordQuizResults();
      setInQuiz(false);
      // 回读评分结算（迟交罚分），用于交卷后界面展示
      try {
        const mine = await getMySubmission(quiz.id, authUser.id);
        setGrading(mine?.grading ?? null);
      } catch {
        setGrading(null);
      }
      setPhase('done');
    } catch (e) {
      // 交卷失败：解除锁定，允许重试并显示错误
      submittedRef.current = false;
      setSubmitted(false);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [quiz, authUser, questions, answers, seed, setInQuiz, recordQuizResults]);

  // 学生点「交卷」的入口（各题型的「下一题」在最后一题会变成「交卷」，且与全局交卷按钮相邻）：
  // 一律先弹确认，避免误触直接把作业交掉。超时自动交卷不走这里，直接 doSubmit。
  const requestSubmit = useCallback(() => {
    if (submittedRef.current) return;
    setSubmitConfirm(true);
  }, []);

  // 弹层里的「确认交卷」延迟 400ms 才可点：连点两下时第二次点击不会穿过弹层直接交卷
  useEffect(() => {
    if (!submitConfirm) {
      setConfirmArmed(false);
      return;
    }
    const t = setTimeout(() => setConfirmArmed(true), 400);
    return () => clearTimeout(t);
  }, [submitConfirm]);

  // 作业模式：保存并退出（不判分，记录草稿）
  const saveAndExit = async () => {
    if (!quiz || !authUser) return;
    setBusy(true);
    setError('');
    try {
      // 冻结当前剩余答题秒数
      const remainingSec = Math.max(0, Math.floor(((deadline ?? Date.now()) - Date.now()) / 1000));
      await upsertSubmission({
        quiz_id: quiz.id,
        user_id: authUser.id,
        email: authUser.email,
        name: authUser.name,
        answers,
        score: 0,
        status: 'in_progress',
        started_at: new Date(startTimeRef.current).toISOString(),
        submitted_at: null,
        leave_count: leaveCountRef.current,
        leave_seconds: leaveSecondsRef.current,
        order_seed: seed,
        remaining_seconds: remainingSec,
      });
      setInQuiz(false);
      setPhase('enter');
      setQuiz(null);
      setCode('');
      setAnswers({});
      setQi(0);
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };

  const mm = Math.floor(remaining / 60);
  const ss = remaining % 60;

  const setAnswer = (val: string | number) => {
    if (!quiz) return;
    const q = questions[qi];
    setAnswers((prev) => ({ ...prev, [q.itemId]: val }));
  };

  // ---- 渲染 ----
  if (phase === 'enter') {
    // 历史结果视图
    if (historyView) {
      return (
        <div>
          <h1>历史结果</h1>
          <div className="card" style={{ maxWidth: 640, margin: '0 auto' }}>
            <div className="row" style={{ alignItems: 'center', marginBottom: '0.6rem' }}>
              <button className="ghost" onClick={() => { setHistoryView(false); setHistoryDetail(null); setCorrecting(null); setCode(''); }}>← 返回</button>
              <span className="spacer" />
              <span className="muted" style={{ fontSize: '0.85rem' }}>已提交的测验与作业</span>
            </div>
            {error && <p className="gate-error" style={{ marginBottom: '0.6rem' }}>{error}</p>}
            {historyLoading ? (
              <p className="muted">加载中…</p>
            ) : correcting ? (
              <CorrectionPractice
                quiz={correcting.quiz}
                submission={correcting.sub}
                onDone={(updated) => {
                  // 订正完成：更新本地详情与列表（含 correction/grading），回到详情视图
                  setHistoryList((prev) => prev.map((it) => (it.sub.id === updated.id ? { ...it, sub: updated } : it)));
                  setHistoryDetail({ sub: updated, quiz: correcting.quiz });
                  setCorrecting(null);
                  setError('');
                }}
                onCancel={() => setCorrecting(null)}
              />
            ) : historyDetail ? (
              <HistoryDetail
                detail={historyDetail}
                onBack={() => setHistoryDetail(null)}
                onCorrect={(d) => setCorrecting(d)}
                // 用了加分卡之后：详情与列表都要跟着更新（列表上显示的是 final_score）——
                // 只改详情会让返回列表时看到旧分数，那种不一致最容易被当成"没生效"。
                onChanged={(updated) => {
                  setHistoryList((prev) => prev.map((it) => (it.sub.id === updated.id ? { ...it, sub: updated } : it)));
                  setHistoryDetail({ sub: updated, quiz: historyDetail.quiz });
                }}
              />
            ) : historyList.length === 0 ? (
              <div className="empty-state"><p className="muted">还没有已提交的测验或作业。</p></div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                {historyList.map(({ sub, quiz: q }) => {
                  const published = isResultPublished(q);
                  const finalScore = sub.grading?.final_score != null ? sub.grading.final_score : sub.score;
                  return (
                    <div key={sub.id} style={{ border: '1px solid var(--border)', borderRadius: '0.4rem', padding: '0.6rem 0.8rem' }}>
                      <div className="row" style={{ alignItems: 'center' }}>
                        <div style={{ flex: 1 }}>
                          <div style={{ fontWeight: 600 }}>{q?.title ?? '（已删除的测验）'}</div>
                          <div className="muted" style={{ fontSize: '0.8rem' }}>
                            {q ? `${KIND_LABELS[q.kind]} · ` : ''}交卷于 {sub.submitted_at ? new Date(sub.submitted_at).toLocaleString() : '—'}
                          </div>
                        </div>
                        {published ? (
                          <span style={{ fontWeight: 700 }}>
                            {finalScore !== sub.score ? `${sub.score} → ${finalScore}` : sub.score} / {q ? totalPoints(q.questions) : '?'}
                          </span>
                        ) : (
                          <span className="muted" style={{ fontSize: '0.8rem' }}>结果尚未公布</span>
                        )}
                      </div>
                      <div className="row" style={{ alignItems: 'center', marginTop: '0.4rem', gap: '0.4rem', flexWrap: 'wrap' }}>
                        {q?.kind === 'homework' && sub.correction && (
                          <span className="badge success" style={{ fontSize: '0.8rem' }}>
                            已订正{sub.correction.all_correct ? '（全对）' : ''}
                          </span>
                        )}
                        {sub.grading && 'card_bonus' in sub.grading && (
                          <span className="badge success" style={{ fontSize: '0.8rem' }}>
                            加分卡 +{sub.grading.card_bonus}
                          </span>
                        )}
                        {published && q && (
                          <button className="ghost" style={{ marginLeft: 'auto' }} onClick={() => { setCorrecting(null); setHistoryDetail({ sub, quiz: q! }); }}>查看答卷</button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      );
    }

    return (
      <div>
        <h1>随堂测验 / 作业</h1>
        <div className="card" style={{ maxWidth: 480, margin: '0 auto' }}>
          <p className="muted">输入老师给出的 4 位密码进入测验或作业。</p>
          <div className="row" style={{ marginTop: '0.8rem', gap: '0.5rem' }}>
            <input
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 4))}
              placeholder="4 位密码"
              inputMode="numeric"
              style={{ flex: 1, textAlign: 'center', fontSize: '1.4rem', letterSpacing: '0.3em' }}
              onKeyDown={(e) => { if (e.key === 'Enter') lookup(); }}
              autoFocus
            />
            <button className="primary" onClick={lookup} disabled={busy}>{busy ? '…' : '进入'}</button>
          </div>
          {error && <p className="gate-error" style={{ marginTop: '0.6rem' }}>{error}</p>}
          <div style={{ marginTop: '0.8rem', borderTop: '1px solid var(--border)', paddingTop: '0.6rem', textAlign: 'center' }}>
            <button className="ghost" onClick={openHistory} disabled={historyLoading}>{historyLoading ? '加载中…' : '查看历史结果'}</button>
          </div>
        </div>
      </div>
    );
  }

  if (phase === 'confirm' && quiz) {
    return (
      <div>
        <h1>{quiz.title}</h1>
        <div className="card" style={{ maxWidth: 480, margin: '0 auto' }}>
          <p className="muted" style={{ margin: 0 }}>{KIND_LABELS[quiz.kind]}</p>
          <div className="grid cols-2" style={{ marginTop: '0.6rem' }}>
            <div className="stat"><span className="num">{quiz.question_count}</span><span className="label">题数</span></div>
            <div className="stat"><span className="num">{formatDuration(quiz.duration_minutes)}</span><span className="label">限时</span></div>
          </div>
          <p className="muted" style={{ fontSize: '0.85rem', marginTop: '0.6rem' }}>
            题型：{quiz.question_types.map((t) => TYPE_LABELS[t as keyof typeof TYPE_LABELS]).join('、')}
          </p>
          <p className="muted" style={{ fontSize: '0.85rem', marginTop: '0.3rem' }}>
            进入后开始计时，交卷前请勿离开页面（切屏/失焦会被记录）。
          </p>
          {quiz.allow_resume && (
            <p className="muted" style={{ fontSize: '0.85rem', marginTop: '0.3rem' }}>
              作业模式：可随时「保存并退出」，之后凭密码回来继续。
            </p>
          )}
          {resumed && <p className="muted" style={{ fontSize: '0.85rem', marginTop: '0.3rem' }}>检测到上次未完成的作答，已为你恢复进度。</p>}
          {isLate && lateEstimate && (
            <div className="card" style={{ marginTop: '0.6rem', background: 'var(--warn-bg)', borderColor: 'var(--warn)' }}>
              <p style={{ fontSize: '0.9rem', margin: 0 }}>
                您已错过截止时间（超期 {formatLateDuration(now - dueAtMs!)}）。
              </p>
              <p style={{ fontSize: '0.9rem', margin: '0.3rem 0 0' }}>
                现在交卷将按规则罚分：约 <strong>{lateEstimate.estimatedPenalty} 分</strong>（罚 {lateEstimate.penaltyPercent}%）。最终以交卷时实际结算为准。
              </p>
            </div>
          )}
          {error && <p className="gate-error" style={{ marginTop: '0.6rem' }}>{error}</p>}
          {!authUser ? (
            <p className="gate-error" style={{ marginTop: '0.8rem' }}>请先登录后再参加随堂测验/作业（离线游客无法作答）。</p>
          ) : (
            <button className="primary" onClick={begin} disabled={busy} style={{ marginTop: '0.8rem' }}>
              {busy ? '请稍候…' : '开始答题'}
            </button>
          )}
        </div>
      </div>
    );
  }

  if (phase === 'done' && quiz) {
    return (
      <div className="card center" style={{ maxWidth: 480, margin: '0 auto' }}>
        <h2>交卷成功</h2>
        <p className="muted">{quiz.title}</p>
        <p className="big" style={{ fontSize: '2rem' }}>{score} / {totalPoints(quiz.questions)}</p>
        <XpGain gain={xpGain} />
        {grading?.penalty != null && grading.penalty > 0 && (
          <div className="card" style={{ marginTop: '0.5rem', background: 'var(--warn-bg)', borderColor: 'var(--warn)' }}>
            <p style={{ fontSize: '0.9rem' }}>
              迟交 {grading.late_days} 天，罚分 {grading.penalty} 分（罚 {grading.penalty_percent}%）
              {grading.final_score != null && <>，最终得分 <strong>{grading.final_score}</strong></>}
            </p>
          </div>
        )}
        <p className="muted" style={{ marginTop: '0.6rem' }}>老师可在后台查看你的成绩。</p>
        <button className="primary" onClick={() => { setPhase('enter'); setQuiz(null); setCode(''); setAnswers({}); setQi(0); setSubmitted(false); setScore(null); setGrading(null); }}>
          返回
        </button>
      </div>
    );
  }

  // taking
  const q = questions[qi];
  const unanswered = questions.filter((qq) => !isQuestionAnswered(qq, answers)).length;
  const armedLabel = confirmArmed ? '确认交卷' : '请稍候…';
  if (!q) {
    // 理论上不会到这里（超时/交卷会切走），兜底显示
    return <div className="card center"><p className="muted">加载中…</p></div>;
  }

  return (
    <div>
      <div className="row" style={{ marginBottom: '0.5rem', alignItems: 'center' }}>
        <span className="muted">第 {qi + 1} / {questions.length} 题</span>
        <span className="spacer" />
        {leaveCount > 0 && <span className="badge danger" title="切屏/失焦次数">离开 {leaveCount}</span>}
        <span className={`badge ${remaining < 60 || pastDue ? 'danger' : 'success'}`}>
          {String(mm).padStart(2, '0')}:{String(ss).padStart(2, '0')}
        </span>
      </div>

      {pastDue && (
        <div className="card" style={{ marginBottom: '0.5rem', background: 'var(--warn-bg)', borderColor: 'var(--warn)' }}>
          已过提交截止时间，无法交卷。本次作答不会计入成绩。
        </div>
      )}
      {isLate && (
        <div className="card" style={{ marginBottom: '0.5rem', background: 'var(--warn-bg)', borderColor: 'var(--warn)' }}>
          已过提交截止时间。本作业允许迟交，但会按迟交天数累积百分比罚分（每迟一天追加 10%，第 4 天起扣至 100%）。
        </div>
      )}

      <div className="card">
        <div className="muted" style={{ fontSize: '0.8rem', display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
          <span>{TYPE_LABELS[q.type]}</span>
          {q.type !== 'matching' && q.type !== 'crossword' && (
            <span className={`badge ${q.itemType === 'term' ? 'success' : 'warn'}`} style={{ fontSize: '0.85rem', height: '1.6rem', lineHeight: '1.6rem', padding: '0 0.7rem' }}>
              {q.type === 'spelling'
                ? (q.itemType === 'term' ? '请填写：术语' : '请填写：学者')
                : (q.itemType === 'term' ? '术语' : '学者')}
            </span>
          )}
          <span>根据{q.promptLabel}作答</span>
        </div>
        {isStatType(q.type) ? (
          <StatStem q={q} />
        ) : (
          <h2 style={{ margin: '0.5rem 0 1rem' }}>{q.prompt}</h2>
        )}

        {q.type === 'spelling' && (
          <SpellingAnswer key={q.id} q={q} value={answers[q.itemId]} onChange={setAnswer} onNext={() => setQi((i) => i + 1)} isLast={qi === questions.length - 1} onSubmit={requestSubmit} />
        )}

        {q.type === 'choice' && q.options && (
          <ChoiceAnswer key={q.id} q={q} value={answers[q.itemId]} onChange={setAnswer} onNext={() => setQi((i) => i + 1)} isLast={qi === questions.length - 1} onSubmit={requestSubmit} />
        )}

        {q.type === 'stat_fill' && (
          <StatFillAnswer key={q.id} q={q} value={answers[q.itemId]} onChange={setAnswer} onNext={() => setQi((i) => i + 1)} isLast={qi === questions.length - 1} onSubmit={requestSubmit} />
        )}

        {q.type === 'stat_choice' && q.options && (
          <ChoiceAnswer key={q.id} q={q} value={answers[q.itemId]} onChange={setAnswer} onNext={() => setQi((i) => i + 1)} isLast={qi === questions.length - 1} onSubmit={requestSubmit} />
        )}

        {q.type === 'matching' && (
          <MatchingAnswer
            key={q.id}
            q={q}
            answers={answers}
            onPair={(termId, defId) => setAnswers((prev) => ({ ...prev, [termId]: defId }))}
            onUnpair={(termId) => setAnswers((prev) => { const next = { ...prev }; delete next[termId]; return next; })}
            onNext={() => setQi((i) => i + 1)}
            isLast={qi === questions.length - 1}
            onSubmit={requestSubmit}
          />
        )}

        {q.type === 'crossword' && (
          <CrosswordAnswer
            key={q.id}
            q={q}
            answers={answers}
            onChange={(key, value) => setAnswers((prev) => {
              const next = { ...prev };
              if (value === null) delete next[key];
              else next[key] = value;
              return next;
            })}
            onNext={() => setQi((i) => i + 1)}
            isLast={qi === questions.length - 1}
            onSubmit={requestSubmit}
          />
        )}
      </div>

      {error && (
        <div className="card" style={{ marginTop: '0.8rem', background: 'var(--warn-bg)', borderColor: 'var(--warn)' }}>
          {error}
        </div>
      )}
      <div className="row" style={{ marginTop: '0.8rem', justifyContent: 'space-between' }}>
        <button className="ghost" onClick={() => setQi((i) => Math.max(0, i - 1))} disabled={qi === 0}>上一题</button>
        <div style={{ display: 'flex', gap: '0.5rem' }}>
          {quiz?.allow_resume && (
            <button className="ghost" onClick={saveAndExit} disabled={busy}>保存并退出</button>
          )}
          <button className="primary" onClick={requestSubmit} disabled={submitted || busy || pastDue}>{busy ? '交卷中…' : '交卷'}</button>
        </div>
      </div>

      {/* 交卷确认：最后一题的作答按钮会从「下一题 →」变成「交卷」，位置不变，容易误触 */}
      <ConfirmModal
        open={submitConfirm}
        title="确认交卷？"
        body={
          <>
            {unanswered > 0
              ? `还有 ${unanswered} 题未作答（共 ${questions.length} 题）。`
              : `已答完全部 ${questions.length} 题。`}
            {'\n'}交卷后不能再修改答案，也不能重新作答。
            {isLate ? '\n本次为迟交，将按迟交天数扣分。' : ''}
            {'\n'}要不要先检查一遍？点「继续作答」返回。
          </>
        }
        confirmText={armedLabel}
        cancelText="继续作答"
        confirmDisabled={!confirmArmed}
        dismissOnBackdrop={false}
        onCancel={() => setSubmitConfirm(false)}
        onConfirm={() => { setSubmitConfirm(false); doSubmit(); }}
      />
    </div>
  );
}

// ---- 各题型作答子组件 ----

// 数据题题干：把 {{n}} 渲染成空白横线（stat_choice 无占位）；长原文默认收起，可展开看完整原文
function StatStem({ q }: { q: QuizQuestion }) {
  const [open, setOpen] = useState(false);
  useEffect(() => { setOpen(false); }, [q.id]);
  const stat = q.stat;
  if (!stat) return <h2 style={{ margin: '0.5rem 0 1rem' }}>{q.prompt}</h2>;
  const render = (text: string) => text.split(/(\{\{\d+\}\})/g).map((seg, i) => {
    const m = /^\{\{(\d+)\}\}$/.exec(seg);
    if (!m) return <span key={i}>{seg}</span>;
    return (
      <span
        key={i}
        style={{
          display: 'inline-block',
          minWidth: 58,
          borderBottom: '1.5px solid currentColor',
          textAlign: 'center',
          margin: '0 3px',
          lineHeight: 1.2,
        }}
      >
        {q.type === 'stat_fill' ? ' ' : `(${m[1]})`}
      </span>
    );
  });
  return (
    <div>
      <div style={{ fontSize: '1.15rem', fontWeight: 700, margin: '0.5rem 0 0.8rem', lineHeight: 1.7 }}>
        {render(stat.stem)}
      </div>
      {stat.context && (
        <div style={{ marginBottom: '0.6rem' }}>
          <button
            className="ghost"
            style={{ fontSize: '0.8rem', padding: '0.2rem 0.5rem' }}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? '收起完整原文' : '显示完整原文'}
          </button>
          {open && (
            <div className="muted" style={{ fontSize: '0.9rem', marginTop: '0.4rem', lineHeight: 1.7 }}>
              {render(stat.context)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// 数据填空：每个空一个输入框（按空顺序）；存 answers[itemId] = 各空用 \u0001 连接
function StatFillAnswer({ q, value, onChange, onNext, isLast, onSubmit }: {
  q: QuizQuestion; value: string | number | undefined; onChange: (v: string | number) => void;
  onNext: () => void; isLast: boolean; onSubmit: () => void;
}) {
  const n = q.stat?.answers.length ?? 0;
  const raw = String(value ?? '');
  const parts = raw === '' ? [] : raw.split('\u0001');
  const vals = Array.from({ length: n }, (_, i) => parts[i] ?? '');
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => { inputRef.current?.focus(); }, []);
  const setPart = (i: number, v: string) => {
    const next = [...vals];
    next[i] = v;
    onChange(next.join('\u0001'));
  };
  const filled = n > 0 && vals.every((v) => v.trim() !== '');
  const commit = () => {
    if (!filled) return;
    if (isLast) onSubmit(); else onNext();
  };
  return (
    <div>
      <div className="muted" style={{ fontSize: '0.8rem', marginBottom: '0.4rem' }}>
        共 {n} 空；每空填一个数值（不写单位；比例/分数写成 a/b，如 3/10）
      </div>
      <div className="grid" style={{ gap: '0.5rem' }}>
        {vals.map((v, i) => (
          <div key={i} className="row" style={{ alignItems: 'center', gap: '0.5rem' }}>
            <span className="muted" style={{ fontSize: '0.8rem', minWidth: 44 }}>空 {i + 1}</span>
            <input
              ref={i === 0 ? inputRef : undefined}
              value={v}
              onChange={(e) => setPart(i, e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') commit(); }}
              placeholder={`第 ${i + 1} 空`}
              autoComplete="off"
              style={{ flex: 1 }}
            />
          </div>
        ))}
      </div>
      <div className="row" style={{ marginTop: '0.8rem', justifyContent: 'flex-end' }}>
        <button className="primary" onClick={commit} disabled={!filled}>{isLast ? '交卷' : '下一题 →'}</button>
      </div>
    </div>
  );
}

function SpellingAnswer({ q, value, onChange, onNext, isLast, onSubmit }: {
  q: QuizQuestion; value: string | number | undefined; onChange: (v: string | number) => void;
  onNext: () => void; isLast: boolean; onSubmit: () => void;
}) {
  const [input, setInput] = useState(String(value ?? ''));
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => { inputRef.current?.focus(); }, []);
  // 输入即实时同步到父组件 answers，避免「输入了答案却点全局交卷按钮」导致漏判为未作答
  const handleChange = (v: string) => {
    setInput(v);
    onChange(v);
  };
  const commit = () => {
    if (isLast) onSubmit(); else onNext();
  };
  const isTerm = q.itemType === 'term';
  return (
    <div>
      {/* 题干（q.prompt）已随机取「中文」或「脱敏英文释义」之一；此处不再把另一种也列出，
          否则等于双份提示、让题干随机失去意义（2026-09-22 改造，见《实时多人在线功能规划.md》第七节） */}
      {/* 常驻类型标签：placeholder 会被输入内容覆盖，此标签不消失；颜色与题面 badge 同通道 */}
      <div className="row tight" style={{ marginTop: '0.7rem', gap: '0.4rem', alignItems: 'center' }}>
        <span className={`badge ${isTerm ? 'success' : 'warn'}`} style={{ height: '1.5rem', lineHeight: '1.5rem' }}>
          {isTerm ? '术语' : '学者'}
        </span>
        <span className="muted" style={{ fontSize: '0.8rem' }}>请填写{isTerm ? '英文术语' : '学者姓名'}</span>
      </div>
      <div className="row" style={{ marginTop: '0.5rem', gap: '0.5rem' }}>
        <input
          ref={inputRef}
          value={input}
          onChange={(e) => handleChange(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') commit(); }}
          placeholder={isTerm ? '输入英文术语…' : '输入学者姓名…'}
          autoComplete="off"
          style={{ flex: 1, borderColor: isTerm ? 'var(--c-success)' : 'var(--c-warning)' }}
        />
        <button className="primary" onClick={commit}>{isLast ? '交卷' : '下一题 →'}</button>
      </div>
    </div>
  );
}

function ChoiceAnswer({ q, value, onChange, onNext, isLast, onSubmit }: {
  q: QuizQuestion; value: string | number | undefined; onChange: (v: string | number) => void;
  onNext: () => void; isLast: boolean; onSubmit: () => void;
}) {
  const picked = value === undefined ? null : Number(value);
  // 学生端对选项再做一次乱序（用当前已固定的选项集，但这里保持题库快照顺序即可，已足够防作弊）
  return (
    <div>
      <div className="grid" style={{ gap: '0.5rem' }}>
        {q.options!.map((opt, idx) => (
          <button
            key={idx}
            className={`option-btn ${picked === idx ? 'selected' : ''}`}
            onClick={() => onChange(idx)}
          >
            <span className="mark">{String.fromCharCode(65 + idx)}</span>
            <span>{opt}</span>
          </button>
        ))}
      </div>
      <div className="row" style={{ marginTop: '0.8rem', justifyContent: 'flex-end' }}>
        <button className="primary" onClick={() => { if (picked === null) return; if (isLast) onSubmit(); else onNext(); }} disabled={picked === null}>
          {isLast ? '交卷' : '下一题 →'}
        </button>
      </div>
    </div>
  );
}

function MatchingAnswer({ q, answers, onPair, onUnpair, onNext, isLast, onSubmit }: {
  q: QuizQuestion;
  answers: Record<string, string | number>;
  onPair: (termId: string, defId: string) => void;
  onUnpair: (termId: string) => void;
  onNext: () => void; isLast: boolean; onSubmit: () => void;
}) {
  const pairs = q.pairs ?? [];
  const [rightOrder] = useState<number[]>(() => shuffle(pairs.map((_, i) => i)));
  const [selLeft, setSelLeft] = useState<string | null>(null);
  const [selRight, setSelRight] = useState<string | null>(null);
  const onPairRef = useRef(onPair);
  useEffect(() => { onPairRef.current = onPair; }, [onPair]);

  // 已配对的术语（answers 里有记录的 key）
  const pairedTermIds = new Set(pairs.filter((p) => answers[p.itemId] !== undefined && answers[p.itemId] !== '').map((p) => p.itemId));
  // 已被配对到的释义（answers 的 value 里出现的 itemId）
  const answerValues = new Set(Object.values(answers).map(String));
  const pairedDefIds = new Set(pairs.filter((p) => answerValues.has(p.itemId)).map((p) => p.itemId));

  // 配对编号：术语与其配对的释义显示相同序号（体现配对关系，而非对错判定）
  const CIRCLED = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩'];
  const numberByTermId = new Map<string, number>();
  const numberByDefId = new Map<string, number>();
  {
    let n = 0;
    for (const p of pairs) {
      const defId = answers[p.itemId];
      if (defId !== undefined && defId !== '') {
        numberByTermId.set(p.itemId, n);
        numberByDefId.set(String(defId), n);
        n++;
      }
    }
  }

  // 两侧都选中后配对（无论对错都记录，允许提交错误答案）
  useEffect(() => {
    if (!selLeft || !selRight) return;
    onPairRef.current(selLeft, selRight);
    setSelLeft(null);
    setSelRight(null);
  }, [selLeft, selRight]);

  // 点击已配对的项 = 取消配对重新选；未配对的 = 选中待配
  const clickLeft = (termId: string) => {
    if (pairedTermIds.has(termId)) {
      onUnpair(termId);
      return;
    }
    setSelLeft((prev) => (prev === termId ? null : termId));
  };
  const clickRight = (defId: string) => {
    if (pairedDefIds.has(defId)) {
      const termId = pairs.find((p) => answers[p.itemId] === defId)?.itemId;
      if (termId) onUnpair(termId);
      return;
    }
    setSelRight((prev) => (prev === defId ? null : defId));
  };

  const allPaired = pairedTermIds.size === pairs.length;

  return (
    <div>
      <div className="grid cols-2" style={{ gap: '0.8rem' }}>
        <div>
          <h3 className="muted" style={{ fontSize: '0.85rem', margin: '0 0 0.4rem' }}>术语</h3>
          <div className="grid" style={{ gap: '0.4rem' }}>
            {pairs.map((p) => {
              const done = pairedTermIds.has(p.itemId);
              const selected = selLeft === p.itemId;
              const num = numberByTermId.get(p.itemId);
              return (
                <button
                  key={p.itemId}
                  className="option-btn"
                  onClick={() => clickLeft(p.itemId)}
                  style={{
                    background: selected ? 'var(--accent-bg)' : undefined,
                    borderColor: done ? 'var(--accent)' : selected ? 'var(--accent)' : undefined,
                  }}
                >
                  <span>{p.term}</span>
                  {done && num !== undefined && <span style={{ marginLeft: '0.4rem', color: 'var(--accent)' }}>{CIRCLED[num]}</span>}
                </button>
              );
            })}
          </div>
        </div>
        <div>
          <h3 className="muted" style={{ fontSize: '0.85rem', margin: '0 0 0.4rem' }}>释义</h3>
          <div className="grid" style={{ gap: '0.4rem' }}>
            {rightOrder.map((i) => {
              const p = pairs[i];
              const done = pairedDefIds.has(p.itemId);
              const selected = selRight === p.itemId;
              const num = numberByDefId.get(p.itemId);
              return (
                <button
                  key={p.itemId}
                  className="option-btn"
                  onClick={() => clickRight(p.itemId)}
                  style={{
                    background: selected ? 'var(--accent-bg)' : undefined,
                    borderColor: done ? 'var(--accent)' : selected ? 'var(--accent)' : undefined,
                    fontSize: '0.88rem',
                  }}
                >
                  <span>{p.definition}</span>
                  {done && num !== undefined && <span style={{ marginLeft: '0.4rem', color: 'var(--accent)' }}>{CIRCLED[num]}</span>}
                </button>
              );
            })}
          </div>
        </div>
      </div>
      <p className="muted" style={{ fontSize: '0.85rem', marginTop: '0.5rem' }}>
        {selLeft && !selRight
          ? '已选择左侧术语，请点击右侧对应释义'
          : selRight && !selLeft
          ? '已选择右侧释义，请点击左侧对应术语'
          : '点击术语与释义配对（相同序号即为一对），全部配完即可继续；点击已配对的项可取消重配'}
      </p>
      <div className="row" style={{ marginTop: '0.8rem', justifyContent: 'flex-end' }}>
        <button className="primary" onClick={() => { if (isLast) onSubmit(); else onNext(); }} disabled={!allPaired}>
          {allPaired ? (isLast ? '交卷' : '下一题 →') : `已配对 ${pairedTermIds.size}/${pairs.length}`}
        </button>
      </div>
    </div>
  );
}

// 历史结果 · 单份答卷详情（含作业订正入口）
function HistoryDetail({ detail, onBack, onCorrect, onChanged }: {
  detail: { sub: QuizSubmission; quiz: Quiz };
  onBack: () => void;
  onCorrect: (d: { sub: QuizSubmission; quiz: Quiz }) => void;
  /** 服务端改过这份答卷之后（目前只有加分卡）回调，让父级同步详情与列表 */
  onChanged: (updated: QuizSubmission) => void;
}) {
  const { sub, quiz } = detail;
  const maxPoints = totalPoints(quiz.questions);
  // 旧版答卷（题目快照在交卷后被重建过）：库里存的答案对不上当前题目，
  // 按交卷时的逐题事件还原，不能拿当前题目重判。
  const legacyAnswers = useMemo(
    () => hasMalformedAnswers(quiz.questions, sub.answers ?? {}),
    [quiz.questions, sub.answers],
  );
  const [restored, setRestored] = useState<RestoredRow[] | null>(null);
  const [restoreLoaded, setRestoreLoaded] = useState(!legacyAnswers);
  useEffect(() => {
    let cancelled = false;
    if (!legacyAnswers) {
      setRestored(null);
      setRestoreLoaded(true);
      return () => { cancelled = true; };
    }
    setRestored(null);
    setRestoreLoaded(false);
    const t = sub.submitted_at ? new Date(sub.submitted_at).getTime() : Number.NaN;
    if (Number.isNaN(t)) {
      setRestoreLoaded(true);
      return () => { cancelled = true; };
    }
    listAnswerEvents(sub.user_id, new Date(t - 180000).toISOString(), new Date(t + 15000).toISOString())
      .then((evs) => {
        if (cancelled) return;
        setRestored(restoreQuizDetail(quiz, sub, evs.map((e) => ({
          itemId: e.item_id,
          mode: e.mode,
          correct: e.correct,
          answeredAt: e.answered_at,
        }))));
      })
      .catch(() => {
        if (!cancelled) setRestored(null);
      })
      .finally(() => {
        if (!cancelled) setRestoreLoaded(true);
      });
    return () => { cancelled = true; };
  }, [legacyAnswers, quiz, sub]);
  // 错题数（订正入口只在 作业 & 教师允许订正 & 未订正 & 有错题 时出现）
  const wrongCount = useMemo(
    () => extractWrongItemIds(quiz.questions, sub.answers ?? {}).length,
    [quiz.questions, sub.answers],
  );
  // 旧版答卷的错题数取自还原结果：按当前题目算出来的是一堆假错题
  const wrongCountShown = legacyAnswers
    ? (restored ? restored.filter((r) => !r.correct).length : 0)
    : wrongCount;
  const canCorrect = quiz.kind === 'homework'
    && quiz.allow_correction !== false // 教师可对单份作业关闭订正（默认允许）
    && !sub.correction
    && wrongCountShown > 0;

  // ---- 加分卡（《练级与奖励体系方案》§4.2.1）----
  // 只在判定切换生效后出现：卡与等级是同一批上线的东西，切换前学生也没有来源获得它
  // （首发在等级里程碑 LV20），提前显示只会是一行 0。
  const bonusEnabled = isServerCheckinEnabled();
  const cards = useCardBalance(bonusEnabled);
  const [cardBusy, setCardBusy] = useState(false);
  const [cardMsg, setCardMsg] = useState('');
  // ⚠ 判据是「`grading` 里有没有 `card_bonus` 这个键」而**不是它的值** —— 与服务端同判据：
  //   满分很小的作业 round(M×10%) 会取整到 0，「值 > 0 才算用过」会判错并允许用第二次。
  const usedCard = !!sub.grading && 'card_bonus' in sub.grading;
  // 余额读不到时不给按钮：显示成"0 张"会把"读失败"伪装成"你没有卡"。
  const canUseCard = bonusEnabled
    && sub.status === 'submitted'
    && !usedCard
    && !cards.loading
    && !cards.error
    && cards.balance.bonus > 0;

  const applyCard = async () => {
    setCardBusy(true);
    setCardMsg('');
    try {
      const r = await useBonusCard(sub.id);
      if (!r.ok) {
        setCardMsg(`使用失败：${BONUS_REASON_TEXT[r.reason ?? ''] ?? r.reason ?? '未知原因'}`);
        return;
      }
      // 服务端已经改库 ⇒ 本地按返回值同步，不必为一个字段重拉整份答卷
      const updated: QuizSubmission = {
        ...sub,
        grading: {
          ...(sub.grading ?? {}),
          card_bonus: r.card_bonus ?? 0,
          final_score: r.final_score ?? sub.score,
        },
      };
      setCardMsg(`已用 1 张加分卡：+${r.card_bonus} 分，最终得分 ${r.final_score}（剩余 ${r.balance ?? 0} 张）`);
      cards.reload();
      onChanged(updated);
    } catch (e) {
      setCardMsg(`使用失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setCardBusy(false);
    }
  };

  const finalScore = sub.grading?.final_score != null ? sub.grading.final_score : sub.score;
  return (
    <div>
      <div className="row" style={{ alignItems: 'center', marginBottom: '0.6rem' }}>
        <button className="ghost" onClick={onBack}>← 返回列表</button>
        <span className="spacer" />
        <span className="muted" style={{ fontSize: '0.85rem' }}>
          {sub.score} / {maxPoints} 分
          {finalScore !== sub.score && (
            <>，最终得分 <strong>{finalScore}</strong> / {maxPoints}</>
          )}
        </span>
      </div>
      {sub.grading?.penalty != null && sub.grading.penalty > 0 && (
        <div className="card" style={{ marginBottom: '0.6rem', padding: '0.5rem 0.7rem', background: 'var(--warn-bg)', borderColor: 'var(--warn)' }}>
          <span style={{ fontSize: '0.9rem' }}>
            迟交 {sub.grading.late_days ?? 1} 天，罚分 {sub.grading.penalty} 分
          </span>
        </div>
      )}
      {sub.correction && (
        <div className="card" style={{ marginBottom: '0.6rem', padding: '0.5rem 0.7rem', background: 'var(--ok-bg)', borderColor: 'var(--success)' }}>
          <span style={{ fontSize: '0.9rem' }}>
            已订正（{new Date(sub.correction.submitted_at).toLocaleString()}）：答对 {sub.correction.score} / {sub.correction.total}
            {sub.correction.all_correct && (sub.grading?.bonus ?? 0) > 0 && (
              <>，订正全对加分 <strong>+{sub.grading!.bonus}</strong></>
            )}
            {sub.grading?.final_score != null && sub.grading.final_score !== sub.score && (
              <>，最终得分 <strong>{sub.grading.final_score}</strong></>
            )}
          </span>
        </div>
      )}
      {bonusEnabled && sub.status === 'submitted' && usedCard && (
        <div className="card" style={{ marginBottom: '0.6rem', padding: '0.5rem 0.7rem', background: 'var(--ok-bg)', borderColor: 'var(--success)' }}>
          <span style={{ fontSize: '0.9rem' }}>
            已使用加分卡 <strong>+{sub.grading!.card_bonus}</strong> 分（真实满分 {maxPoints} 的 10%），已计入最终得分。
          </span>
        </div>
      )}
      <h3 style={{ margin: '0 0 0.6rem' }}>{quiz.title}</h3>
      {canCorrect && (
        <div className="card" style={{ marginBottom: '0.6rem', padding: '0.5rem 0.7rem', background: 'var(--accent-bg)', borderColor: 'var(--accent)' }}>
          <div className="row" style={{ alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
            <span style={{ fontSize: '0.85rem' }}>
              本次作业有 <strong>{wrongCountShown}</strong> 道错题。订正错题：答对全部可在原始分上获得加分（作业专属）；无论对错都会重新计入掌握度与错题本。
            </span>
            <span className="spacer" />
            <button className="primary" onClick={() => onCorrect(detail)}>订正错题（{wrongCountShown} 题）</button>
          </div>
        </div>
      )}
      {bonusEnabled && sub.status === 'submitted' && !usedCard && (
        cards.error ? (
          <p className="muted" style={{ fontSize: '0.85rem', marginBottom: '0.6rem' }}>
            加分卡余额暂时读不到（{cards.error}），稍后重试。
          </p>
        ) : cards.loading ? null : canUseCard ? (
          <div className="card" style={{ marginBottom: '0.6rem', padding: '0.5rem 0.7rem', background: 'var(--accent-bg)', borderColor: 'var(--accent)' }}>
            <div className="row" style={{ alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '0.85rem' }}>
                用 1 张<strong>加分卡</strong>给这份答卷加分：加 <strong>{Math.round(maxPoints * 0.1)}</strong> 分
                （真实满分的 10%），可与订正加分叠加、最终满分封顶。每份限用 1 张。
                <span className="muted">仅限通过本站完成的作业与测验，线下纸质作业不适用。</span>
              </span>
              <span className="spacer" />
              <button className="primary" onClick={() => void applyCard()} disabled={cardBusy}>
                {cardBusy ? '使用中…' : `用加分卡（剩 ${cards.balance.bonus} 张）`}
              </button>
            </div>
          </div>
        ) : (
          <p className="muted" style={{ fontSize: '0.85rem', marginBottom: '0.6rem' }}>
            暂无加分卡。来源：等级里程碑 —— 每 10 级发 1 张（与补签卡交替）、每 25 级再发 1 张。
          </p>
        )
      )}
      {cardMsg && (
        <p style={{ fontSize: '0.85rem', marginBottom: '0.6rem', color: 'var(--accent)' }}>{cardMsg}</p>
      )}
      {legacyAnswers ? (
        !restoreLoaded ? (
          <p className="muted" style={{ fontSize: '0.9rem' }}>正在按交卷时的记录还原逐题结果…</p>
        ) : restored ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            <div className="card" style={{ padding: '0.5rem 0.7rem', fontSize: '0.85rem', background: 'var(--warn-bg)', borderColor: 'var(--warn)' }}>
              这份作业的题目在交卷之后被重新生成（题型与选项已变），下面按交卷时的逐题记录还原；
              选择题与匹配题的选项文本没有单独存档，只给出正确答案与对错。
            </div>
            {restored.map((row, idx) => (
              <div
                key={`${row.term}-${idx}`}
                style={{
                  border: `1px solid ${row.correct ? 'var(--success)' : 'var(--danger)'}`,
                  borderRadius: '0.4rem',
                  padding: '0.5rem 0.7rem',
                  background: row.correct ? 'var(--success-bg)' : 'var(--danger-bg)',
                }}
              >
                <div className="row" style={{ alignItems: 'center', gap: '0.5rem' }}>
                  <span className="muted" style={{ fontSize: '0.8rem' }}>#{idx + 1} · {row.modeLabel}（交卷时）</span>
                  <span className="spacer" />
                  <span style={{ fontWeight: 700, color: row.correct ? 'var(--success)' : 'var(--danger)' }}>
                    {row.correct ? '正确' : '错误'}
                  </span>
                </div>
                <div style={{ marginTop: '0.2rem', fontWeight: 600 }}>{row.term || row.prompt}</div>
                <div style={{ marginTop: '0.3rem', fontSize: '0.85rem' }}>
                  <div>我的作答：<span style={{ color: row.correct ? 'var(--success)' : 'var(--danger)' }}>{row.answer}</span></div>
                  <div>正确答案：<span style={{ color: 'var(--success)' }}>{row.correctText}</span></div>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <p className="muted" style={{ fontSize: '0.9rem' }}>
            这份答卷的交卷记录是旧版格式，逐题明细无法还原；分数以登记的结果为准。
          </p>
        )
      ) : (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
        {quiz.questions.map((q, idx) => {
          // 填字块：逐词展示结果（不整块算一题）
          if (q.type === 'crossword' && q.crossword) {
            const answers = sub.answers ?? {};
            const rows = crosswordClueResults(q, answers);
            const correct = rows.filter((r) => r.correct).length;
            const allOk = correct === rows.length;
            return (
              <div
                key={q.id}
                style={{
                  border: `1px solid ${allOk ? 'var(--success)' : 'var(--danger)'}`,
                  borderRadius: '0.4rem',
                  padding: '0.5rem 0.7rem',
                  background: allOk ? 'var(--success-bg)' : 'var(--danger-bg)',
                }}
              >
                <div className="row" style={{ alignItems: 'center', gap: '0.5rem' }}>
                  <span className="muted" style={{ fontSize: '0.8rem' }}>#{idx + 1} · 纵横填字</span>
                  <span className="spacer" />
                  <span style={{ fontWeight: 700, color: allOk ? 'var(--success)' : 'var(--danger)' }}>
                    {correct} / {rows.length} 词正确
                  </span>
                </div>
                <CrosswordClueResults q={q} answers={answers} />
              </div>
            );
          }
          // 匹配块：按对展示配对结果
          if (q.type === 'matching' && q.pairs) {
            const answers = sub.answers ?? {};
            const correct = matchingCorrectCount(q, answers);
            const total = q.pairs.length;
            const allOk = correct === total;
            return (
              <div
                key={q.id}
                style={{
                  border: `1px solid ${allOk ? 'var(--success)' : 'var(--danger)'}`,
                  borderRadius: '0.4rem',
                  padding: '0.5rem 0.7rem',
                  background: allOk ? 'var(--success-bg)' : 'var(--danger-bg)',
                }}
              >
                <div className="row" style={{ alignItems: 'center', gap: '0.5rem' }}>
                  <span className="muted" style={{ fontSize: '0.8rem' }}>#{idx + 1} · 匹配</span>
                  <span className="spacer" />
                  <span style={{ fontWeight: 700, color: allOk ? 'var(--success)' : 'var(--danger)' }}>
                    {correct} / {total} 对正确
                  </span>
                </div>
                <div style={{ marginTop: '0.2rem', fontWeight: 600 }}>{q.prompt}</div>
                <div style={{ marginTop: '0.3rem', fontSize: '0.85rem', display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
                  {q.pairs.map((p) => {
                    const pairedOk = answers[p.itemId] === p.itemId;
                    return (
                      <div key={p.itemId} style={{ color: pairedOk ? 'var(--success)' : 'var(--danger)' }}>
                        <span style={{ fontWeight: 600 }}>{p.term}</span>
                        <span style={{ color: 'inherit' }}> → {p.definition}</span>
                        <span>{pairedOk ? ' ✓' : ' ✗'}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          }
          const a = sub.answers?.[q.itemId];
          const ok = isAnswerCorrect(q, a);
          return (
            <div
              key={q.id}
              style={{
                border: `1px solid ${ok ? 'var(--success)' : 'var(--danger)'}`,
                borderRadius: '0.4rem',
                padding: '0.5rem 0.7rem',
                background: ok ? 'var(--success-bg)' : 'var(--danger-bg)',
              }}
            >
              <div className="row" style={{ alignItems: 'center', gap: '0.5rem' }}>
                <span className="muted" style={{ fontSize: '0.8rem' }}>#{idx + 1} · {TYPE_LABELS[q.type]}</span>
                <span className="spacer" />
                <span style={{ fontWeight: 700, color: ok ? 'var(--success)' : 'var(--danger)' }}>{ok ? '✓ 正确' : '✗ 错误'}</span>
              </div>
              <div style={{ marginTop: '0.2rem', fontWeight: 600 }}>{isStatType(q.type) && q.stat ? q.stat.stem.replace(/\{\{\d+\}\}/g, '______') : q.prompt}</div>
              {!ok && (
                <div style={{ marginTop: '0.3rem', fontSize: '0.85rem' }}>
                  <div>我的作答：<span style={{ color: 'var(--danger)' }}>{answerText(q, a) || '（未作答）'}</span></div>
                  <div>正确答案：<span style={{ color: 'var(--success)' }}>{correctAnswerText(q)}</span></div>
                </div>
              )}
              {ok && (
                <div style={{ marginTop: '0.3rem', fontSize: '0.85rem', color: 'var(--success)' }}>
                  作答：{answerText(q, a) || correctAnswerText(q)}
                </div>
              )}
            </div>
          );
        })}
      </div>
      )}
    </div>
  );
}

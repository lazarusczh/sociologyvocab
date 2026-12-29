// 同题竞速房（双人实时 PK）：大厅 → 等待 → 对局（揭晓）→ 结果
//
// 口径见《同题竞速房方案.md》第 7 节：
//   · 一切以服务端快照为准：倒计时用 server_now + 本地流逝做插值；揭晓结束不自行切题，
//     等下一次 sync 拿到新一题（round.round_no 变化）才切换。
//   · 提交是幂等的，第一次提交即最终；提交成功后用本地 myAnswerLocal 防重复点击。
//   · 网络异常不弹全局错误：顶部细条提示 → 1s→2s→5s 退避，回前台/online/收到 Realtime 信号立刻 sync。
//   · 刷新恢复：localStorage 记住当前进行中的 duel id（按 uid 区分，24h 过期），进页面自动 sync。
//   · XP 只展示服务端返回的 xp_award，前端不自己算。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import DuelScopePicker from './DuelScopePicker';
import { copyText } from '../lib/clipboard';
import {
  allScope,
  normalizeScope,
  rangeLabel,
  scopeUnitDetail,
  type Scope,
} from '../lib/scope';
import {
  papersFor,
  projectItems,
  SYLLABUS_IDS,
  SYLLABUS_LABELS,
  type SyllabusId,
} from '../lib/syllabus';
import { usePracticeScope } from '../lib/usePracticeScope';
import { useStore } from '../lib/store';
import {
  createDuel,
  duelErrorCode,
  duelErrorText,
  duelReasonText,
  fetchDuelState,
  fetchDuelStats,
  formatElapsed,
  joinDuel,
  leaveDuel,
  parseServerTime,
  previewDuelPool,
  setDuelReady,
  submitDuelAnswer,
  subscribeDuel,
  updateDuelScope,
  type DuelInfo,
  type DuelPoolPreview,
  type DuelRound,
  type DuelRoundPlayer,
  type DuelSnapshot,
  type DuelStats,
  type DuelSubmitResult,
} from '../lib/duel';

const TOTAL_ROUNDS = 5;
const POLL_MS = 1000;
const MAX_POLL_MS = 5000;
const TICK_MS = 150;
const SAVED_PREFIX = 'socio_duel_last_';
const SAVED_TTL_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// 「上一局」本地记录（按 uid 区分）
// ---------------------------------------------------------------------------

interface SavedDuel {
  id: string;
  ts: number;
}

function readSaved(uid: string): SavedDuel | null {
  if (!uid) return null;
  try {
    const raw = localStorage.getItem(SAVED_PREFIX + uid);
    if (!raw) return null;
    const v: unknown = JSON.parse(raw);
    if (!v || typeof v !== 'object') return null;
    const id = (v as { id?: unknown }).id;
    const ts = (v as { ts?: unknown }).ts;
    if (typeof id !== 'string' || !id) return null;
    return { id, ts: typeof ts === 'number' ? ts : Date.now() };
  } catch {
    return null;
  }
}

function writeSaved(uid: string, id: string): void {
  if (!uid) return;
  try {
    localStorage.setItem(SAVED_PREFIX + uid, JSON.stringify({ id, ts: Date.now() }));
  } catch {
    /* 本地存储不可用时忽略：只影响刷新恢复 */
  }
}

function clearSaved(uid: string): void {
  if (!uid) return;
  try {
    localStorage.removeItem(SAVED_PREFIX + uid);
  } catch {
    /* 忽略 */
  }
}

// ---------------------------------------------------------------------------
// 展示用小工具 / 纯展示组件
// ---------------------------------------------------------------------------

/** 把原始答案（选择题的选项 key 或默写的原文）转成可读答案 */
function answerDisplay(round: DuelRound, answer: string | null): string {
  if (answer === null || answer === '') return '未作答';
  if (round.kind === 'choice') {
    const opt = round.options?.find((o) => o.k === answer);
    return opt ? `${answer}. ${opt.t}` : answer;
  }
  return answer;
}

function PlayerLine({
  label,
  player,
  text,
}: {
  label: string;
  player: DuelRoundPlayer;
  text: string;
}) {
  const mark = player.is_correct === true ? 'correct' : player.is_correct === false ? 'wrong' : 'none';
  const markText = mark === 'correct' ? '答对 ✓' : mark === 'wrong' ? '答错 ✗' : '未作答';
  return (
    <div className={`duel-cmp duel-cmp-${mark}`}>
      <div className="duel-cmp-head">
        <span className="duel-cmp-who">{label}</span>
        <span className="duel-cmp-mark">{markText}</span>
      </div>
      <div className="duel-cmp-answer">{text}</div>
      <div className="duel-cmp-time muted">
        {player.elapsed_ms !== null && player.elapsed_ms !== undefined
          ? `用时 ${formatElapsed(player.elapsed_ms)}`
          : '用时 —'}
      </div>
    </div>
  );
}

/** 结果页的逐题回顾条目 */
function ReviewItem({ round }: { round: DuelRound }) {
  const res = round.result;
  const you = res?.players.you;
  const opp = res?.players.opponent;
  const kindLabel = round.kind === 'choice' ? '选择题' : '默写题';
  return (
    <li className="duel-reviewitem">
      <div className="duel-reviewitem-head">
        <span className="duel-reviewitem-no">第 {round.round_no} 题</span>
        <span className="duel-kindtag">{kindLabel}</span>
        {you && (
          <span className={`duel-reviewitem-result ${you.is_correct === true ? 'ok' : you.is_correct === false ? 'bad' : 'none'}`}>
            {you.is_correct === true ? '你答对了 ✓' : you.is_correct === false ? '你答错了 ✗' : '你未作答'}
          </span>
        )}
      </div>
      <div className="duel-reviewitem-prompt">
        <span className="muted">看{round.prompt.label}：</span>
        {round.prompt.text}
      </div>
      {res && (
        <>
          <div className="duel-reviewitem-answer">
            <span className="muted">正确答案：</span>
            {res.correct_text}
          </div>
          {round.kind === 'choice' && round.options && (
            <div className="duel-reviewitem-opts muted">
              {round.options.map((o) => (
                <span key={o.k} className={o.k === res.correct_option_key ? 'duel-optright' : undefined}>
                  {o.k}. {o.t}
                </span>
              ))}
            </div>
          )}
          <div className="duel-reviewitem-players">
            <span className={`duel-rv ${you?.is_correct === true ? 'ok' : you?.answer ? 'bad' : 'none'}`}>
              你：{you ? answerDisplay(round, you.answer) : '—'}
              {you?.elapsed_ms !== null && you?.elapsed_ms !== undefined ? `（${formatElapsed(you.elapsed_ms)}）` : ''}
            </span>
            <span className={`duel-rv ${opp?.is_correct === true ? 'ok' : opp?.answer ? 'bad' : 'none'}`}>
              对手：{opp ? answerDisplay(round, opp.answer) : '—'}
              {opp?.elapsed_ms !== null && opp?.elapsed_ms !== undefined ? `（${formatElapsed(opp.elapsed_ms)}）` : ''}
            </span>
          </div>
        </>
      )}
    </li>
  );
}

/** 大厅顶部的一条紧凑战绩：只占一行（窄屏自动折行），不抢建房/加入的主视觉 */
function DuelStatsStrip({ stats }: { stats: DuelStats | null }) {
  if (!stats) return null;
  if (stats.played <= 0) {
    return (
      <p className="duel-stats duel-stats-empty">
        <span className="duel-stats-title">我的战绩</span>
        <span>还没有已完成的对局，开一局就有记录</span>
      </p>
    );
  }
  return (
    <p className="duel-stats" aria-label="我的竞速战绩">
      <span className="duel-stats-title">我的战绩</span>
      <span>
        对局 <b>{stats.played}</b>
      </span>
      <span>
        胜 <b>{stats.wins}</b>
      </span>
      <span>
        平 <b>{stats.draws}</b>
      </span>
      <span>
        负 <b>{stats.losses}</b>
      </span>
      <span>
        胜率 <b>{stats.win_rate ?? 0}%</b>
      </span>
      {stats.best_streak > 0 && (
        <span>
          最长连胜 <b>{stats.best_streak}</b>
        </span>
      )}
    </p>
  );
}

// ---------------------------------------------------------------------------
// 主组件
// ---------------------------------------------------------------------------

export default function DuelRoom() {
  const { authUser, activeSyllabus, scopedVocab, vocab, exitSkip } = useStore();
  const { scope: dailyScope } = usePracticeScope();
  const uid = authUser?.id ?? '';

  // ---- 快照 / 同步 ----
  const [snap, setSnap] = useState<DuelSnapshot | null>(null);
  const [restoring, setRestoring] = useState<boolean>(() => (uid ? readSaved(uid) !== null : false));
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [netBad, setNetBad] = useState(false);
  const [syncTick, setSyncTick] = useState(0);
  const skewRef = useRef(0);

  // ---- 大厅 ----
  const [syl, setSyl] = useState<SyllabusId>(activeSyllabus);
  const [scope, setScope] = useState<Scope | null>(null);
  const [preview, setPreview] = useState<DuelPoolPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewErr, setPreviewErr] = useState('');
  const [busy, setBusy] = useState<'create' | 'join' | null>(null);
  const [actionErr, setActionErr] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [stats, setStats] = useState<DuelStats | null>(null);

  // ---- 房间（等待 / 对局） ----
  const [readyBusy, setReadyBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [copied, setCopied] = useState<'' | 'ok' | 'failed'>('');

  // 房主等待期改范围
  const [editOpen, setEditOpen] = useState(false);
  const [editScope, setEditScope] = useState<Scope | null>(null);
  const [editPreview, setEditPreview] = useState<DuelPoolPreview | null>(null);
  const [editPreviewing, setEditPreviewing] = useState(false);
  const [editErr, setEditErr] = useState('');
  const [editSaving, setEditSaving] = useState(false);

  // 答题
  const [pendingChoice, setPendingChoice] = useState<string | null>(null);
  const [spellText, setSpellText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitMsg, setSubmitMsg] = useState('');
  const [myAnswerLocal, setMyAnswerLocal] = useState<string | null>(null);
  const composingRef = useRef(false);
  const spellInputRef = useRef<HTMLInputElement | null>(null);

  const serverNowMs = nowMs + skewRef.current;

  // ---- 派生值 ----
  const snapDuel = snap?.duel ?? null;
  const status = snapDuel?.status ?? null;
  const round = snap?.round ?? null;
  const duelId = snapDuel?.id ?? null;
  const live = status === 'waiting' || status === 'playing';
  const roundKey = snapDuel && round ? `${snapDuel.id}:${round.round_no}` : '';
  const pickerSyl: SyllabusId = snapDuel ? snapDuel.syllabus : syl;
  const roomSylForEdit: SyllabusId | null = snapDuel ? snapDuel.syllabus : null;
  const lobbyMode = !!authUser && !snap && !restoring;

  const pickerItems = useMemo(
    () => (pickerSyl === activeSyllabus ? scopedVocab : projectItems(vocab, pickerSyl)),
    [pickerSyl, activeSyllabus, scopedVocab, vocab],
  );
  const pickerPapers = useMemo(
    () => papersFor(pickerSyl).filter((p) => pickerItems.some((i) => i.paper === p)),
    [pickerSyl, pickerItems],
  );

  const iSubmitted = !!round && (round.my_submitted || myAnswerLocal !== null);
  const remainingMs =
    status === 'playing' && round ? Math.max(0, parseServerTime(round.deadline_at) - serverNowMs) : 0;
  const remainingSec = Math.ceil(remainingMs / 1000);
  const revealLeftMs =
    status === 'playing' && round && round.result
      ? Math.max(0, parseServerTime(round.result.reveal_ends_at) - serverNowMs)
      : 0;
  const totalMs = round ? round.duration_ms : 0;
  const pct = totalMs > 0 ? Math.max(0, Math.min(100, (remainingMs / totalMs) * 100)) : 0;

  // ---- 核心工具 ----
  const applySnapshot = useCallback((s: DuelSnapshot) => {
    setNetBad(false);
    const st = parseServerTime(s.server_now);
    if (st > 0) {
      skewRef.current = st - Date.now();
      setNowMs(st);
    }
    setSnap((prev) => {
      if (prev && prev.duel.id === s.duel.id) {
        if (s.duel.rev < prev.duel.rev) return prev;
        if (
          s.duel.rev === prev.duel.rev &&
          prev.round &&
          s.round &&
          s.round.round_no < prev.round.round_no
        ) {
          return prev;
        }
      }
      return s;
    });
  }, []);

  const refreshNow = useCallback(() => {
    setSyncTick((n) => n + 1);
  }, []);

  const backHome = useCallback(() => {
    clearSaved(uid);
    setSnap(null);
    setSyl(activeSyllabus);
    setScope(null);
    setEditOpen(false);
    setEditScope(null);
    setEditPreview(null);
    setEditErr('');
    setConfirmLeave(false);
    setActionErr('');
    setNotice('');
    setNetBad(false);
    setJoinCode('');
    setPendingChoice(null);
    setSpellText('');
    setSubmitMsg('');
    setMyAnswerLocal(null);
    setCopied('');
  }, [uid, activeSyllabus]);

  const goLobbyFrom = useCallback(
    (room: DuelInfo) => {
      clearSaved(uid);
      setSnap(null);
      setSyl(room.syllabus);
      const items = room.syllabus === activeSyllabus ? scopedVocab : projectItems(vocab, room.syllabus);
      const ps = papersFor(room.syllabus).filter((p) => items.some((i) => i.paper === p));
      setScope(normalizeScope(room.scope, ps.length ? ps : papersFor(room.syllabus)));
      setEditOpen(false);
      setEditScope(null);
      setEditPreview(null);
      setEditErr('');
      setConfirmLeave(false);
      setActionErr('');
      setNotice('');
      setNetBad(false);
      setJoinCode('');
      setPendingChoice(null);
      setSpellText('');
      setSubmitMsg('');
      setMyAnswerLocal(null);
      setCopied('');
    },
    [uid, activeSyllabus, scopedVocab, vocab],
  );

  // ---- 副作用：刷新后恢复上一局 ----
  useEffect(() => {
    if (!uid) {
      setRestoring(false);
      return;
    }
    const saved = readSaved(uid);
    if (!saved) {
      setRestoring(false);
      return;
    }
    if (Date.now() - saved.ts > SAVED_TTL_MS) {
      clearSaved(uid);
      setRestoring(false);
      return;
    }
    let cancelled = false;
    setRestoring(true);
    void (async () => {
      try {
        const s = await fetchDuelState(saved.id);
        if (cancelled) return;
        if (!s) {
          clearSaved(uid);
          setActionErr('上一局房间已失效，已回到大厅。');
          return;
        }
        applySnapshot(s);
        if (s.duel.status === 'waiting' || s.duel.status === 'playing') {
          writeSaved(uid, s.duel.id);
        } else {
          clearSaved(uid);
        }
      } catch (e) {
        if (cancelled) return;
        const code = duelErrorCode(e);
        if (code === 'room_not_found' || code === 'not_participant' || code === 'not_authenticated') {
          clearSaved(uid);
          setActionErr(duelErrorText(e));
        } else {
          setActionErr('网络不稳定，没能恢复上一局。刷新页面可再试，或直接回大厅开新局。');
        }
      } finally {
        if (!cancelled) setRestoring(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // 只在挂载 / 账号切换时尝试恢复一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid]);

  // ---- 副作用：对局中本地时钟每 150ms 走一次 ----
  useEffect(() => {
    if (status !== 'playing') return;
    const timer = window.setInterval(() => setNowMs(Date.now()), TICK_MS);
    return () => window.clearInterval(timer);
  }, [status]);

  // ---- 副作用：房间结束后清掉「上一局」记录 ----
  useEffect(() => {
    if (!snap || !uid) return;
    if (snap.duel.status === 'finished' || snap.duel.status === 'cancelled') {
      clearSaved(uid);
    }
  }, [snap, uid]);

  // ---- 副作用：大厅战绩细条（进入 / 回到大厅时取一次；只读，失败不打扰） ----
  useEffect(() => {
    if (!uid || !lobbyMode) return;
    let cancelled = false;
    void (async () => {
      try {
        const s = await fetchDuelStats();
        if (!cancelled) setStats(s);
      } catch {
        /* 战绩条拉不到就不显示，不影响建房、加入 */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [uid, lobbyMode]);

  // ---- 副作用：首次进入大厅时，把范围初始化成「当前日常练习范围」（交叉大纲则全部考卷） ----
  useEffect(() => {
    if (scope || pickerPapers.length === 0) return;
    if (pickerSyl === activeSyllabus) {
      setScope(normalizeScope(dailyScope, pickerPapers));
    } else {
      setScope(allScope(pickerPapers));
    }
  }, [scope, pickerSyl, activeSyllabus, dailyScope, pickerPapers]);

  // ---- 副作用：大厅池预览（防抖 350ms） ----
  useEffect(() => {
    if (!lobbyMode || !scope || !uid) return;
    let cancelled = false;
    setPreview(null);
    setPreviewErr('');
    setPreviewing(true);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const p = await previewDuelPool(syl, scope);
          if (!cancelled) setPreview(p);
        } catch (e) {
          if (!cancelled) {
            setPreview(null);
            setPreviewErr(duelErrorText(e));
          }
        } finally {
          if (!cancelled) setPreviewing(false);
        }
      })();
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [lobbyMode, syl, scope, uid]);

  // ---- 副作用：房主等待期改范围的池预览 ----
  useEffect(() => {
    if (!editOpen || !editScope || !roomSylForEdit) return;
    let cancelled = false;
    setEditPreview(null);
    setEditErr('');
    setEditPreviewing(true);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const p = await previewDuelPool(roomSylForEdit, editScope);
          if (!cancelled) setEditPreview(p);
        } catch (e) {
          if (!cancelled) {
            setEditPreview(null);
            setEditErr(duelErrorText(e));
          }
        } finally {
          if (!cancelled) setEditPreviewing(false);
        }
      })();
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [editOpen, editScope, roomSylForEdit]);

  // ---- 副作用：轮询 + Realtime 信号 + 回前台/online 立刻同步 ----
  useEffect(() => {
    if (!duelId || !live) return;
    let cancelled = false;
    let timer = 0;
    let inFlight = false;
    let again = false;
    let delay = POLL_MS;

    const schedule = (ms: number) => {
      if (cancelled) return;
      timer = window.setTimeout(() => {
        void tick();
      }, ms);
    };

    const tick = async () => {
      if (cancelled) return;
      if (timer) {
        window.clearTimeout(timer);
        timer = 0;
      }
      if (inFlight) {
        again = true;
        return;
      }
      inFlight = true;
      try {
        const s = await fetchDuelState(duelId);
        if (cancelled) return;
        delay = POLL_MS;
        if (!s) {
          clearSaved(uid);
          setSnap(null);
          setActionErr('房间已失效，已返回大厅。');
          return;
        }
        applySnapshot(s);
      } catch (e) {
        if (cancelled) return;
        const code = duelErrorCode(e);
        if (code === 'room_not_found' || code === 'not_participant' || code === 'not_authenticated') {
          clearSaved(uid);
          setSnap(null);
          setActionErr(duelErrorText(e));
          return;
        }
        delay = Math.min(delay * 2, MAX_POLL_MS);
        setNetBad(true);
      } finally {
        inFlight = false;
        if (!cancelled) {
          if (again) {
            again = false;
            schedule(40);
          } else {
            schedule(delay);
          }
        }
      }
    };

    void tick();
    const off = subscribeDuel(duelId, () => {
      void tick();
    });
    const onVis = () => {
      if (document.visibilityState === 'visible') void tick();
    };
    const onOnline = () => {
      void tick();
    };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('online', onOnline);
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
      off();
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('online', onOnline);
    };
  }, [duelId, live, applySnapshot, syncTick, uid]);

  // ---- 副作用：题号变化时清空本题作答状态 ----
  useEffect(() => {
    setPendingChoice(null);
    setSpellText('');
    setSubmitMsg('');
    setMyAnswerLocal(null);
    composingRef.current = false;
  }, [roundKey]);

  // ---- 大厅动作 ----
  const handleSylChange = (next: SyllabusId) => {
    if (next === syl || busy) return;
    setSyl(next);
    setPreview(null);
    setPreviewErr('');
    setActionErr('');
    const items = next === activeSyllabus ? scopedVocab : projectItems(vocab, next);
    const ps = papersFor(next).filter((p) => items.some((i) => i.paper === p));
    if (ps.length === 0) {
      setScope(null);
      return;
    }
    const init = next === activeSyllabus ? dailyScope : allScope(ps);
    setScope(normalizeScope(init, ps));
  };

  const handleCreate = async () => {
    if (busy || !scope) return;
    setBusy('create');
    setActionErr('');
    try {
      const s = await createDuel(syl, scope);
      applySnapshot(s);
      writeSaved(uid, s.duel.id);
    } catch (e) {
      setActionErr(duelErrorText(e));
    } finally {
      setBusy(null);
    }
  };

  const handleJoin = async () => {
    if (busy) return;
    const code = joinCode.trim().toUpperCase();
    if (code.length !== 6) {
      setActionErr('请输入 6 位房间码。');
      return;
    }
    setBusy('join');
    setActionErr('');
    try {
      const s = await joinDuel(code);
      applySnapshot(s);
      writeSaved(uid, s.duel.id);
    } catch (e) {
      setActionErr(duelErrorText(e));
    } finally {
      setBusy(null);
    }
  };

  // ---- 房间动作 ----
  const myReady = snapDuel ? (snapDuel.my_seat === 'host' ? snapDuel.host_ready : snapDuel.guest_ready) : false;
  const oppReady = snapDuel ? (snapDuel.my_seat === 'host' ? snapDuel.guest_ready : snapDuel.host_ready) : false;

  const handleReady = async () => {
    if (!snapDuel || readyBusy) return;
    setReadyBusy(true);
    setNotice('');
    try {
      const s = await setDuelReady(snapDuel.id, !myReady);
      applySnapshot(s);
    } catch (e) {
      setNotice(duelErrorText(e));
      refreshNow();
    } finally {
      setReadyBusy(false);
    }
  };

  const handleCopy = async () => {
    if (!snapDuel) return;
    const r = await copyText(snapDuel.code);
    setCopied(r === 'failed' ? 'failed' : 'ok');
    window.setTimeout(() => setCopied(''), 2000);
  };

  const openEdit = () => {
    if (!snapDuel || snapDuel.opponent_joined) return;
    setEditScope(normalizeScope(snapDuel.scope, pickerPapers));
    setEditPreview(null);
    setEditErr('');
    setEditOpen(true);
  };

  const handleSaveEdit = async () => {
    if (!snapDuel || !editScope || editSaving) return;
    setEditSaving(true);
    setEditErr('');
    try {
      const s = await updateDuelScope(snapDuel.id, editScope);
      applySnapshot(s);
      setEditOpen(false);
    } catch (e) {
      setEditErr(duelErrorText(e));
      refreshNow();
    } finally {
      setEditSaving(false);
    }
  };

  const handleLeave = async () => {
    if (!snapDuel || leaving) return;
    setLeaving(true);
    setNotice('');
    const wasPlaying = snapDuel.status === 'playing';
    const id = snapDuel.id;
    try {
      await leaveDuel(id);
    } catch (e) {
      const code = duelErrorCode(e);
      if (
        code !== 'room_not_found' &&
        code !== 'room_cancelled' &&
        code !== 'room_finished' &&
        code !== 'not_participant'
      ) {
        setLeaving(false);
        setNotice(duelErrorText(e));
        return;
      }
    }
    setConfirmLeave(false);
    if (!wasPlaying) {
      setLeaving(false);
      backHome();
      return;
    }
    // 认输后取回终局快照（含对手视角的揭晓与回顾）
    try {
      const s = await fetchDuelState(id);
      setLeaving(false);
      if (s) applySnapshot(s);
      else backHome();
    } catch {
      setLeaving(false);
      backHome();
    }
  };

  // ---- 答题动作 ----
  const handleChoice = async (key: string) => {
    if (!snapDuel || !round || round.state !== 'open' || submitting || iSubmitted || pendingChoice) return;
    if (parseServerTime(round.deadline_at) - serverNowMs <= 0) {
      refreshNow();
      return;
    }
    setPendingChoice(key);
    setSubmitMsg('');
    setSubmitting(true);
    try {
      const res: DuelSubmitResult = await submitDuelAnswer(snapDuel.id, round.round_no, key);
      if (res.snapshot) applySnapshot(res.snapshot);
      if (res.accepted) {
        setMyAnswerLocal(key);
        setPendingChoice(null);
        if (!res.snapshot) refreshNow();
      } else {
        setPendingChoice(null);
        setSubmitMsg(duelReasonText(res.reason));
        if (res.reason !== 'invalid_answer') refreshNow();
      }
    } catch (e) {
      setPendingChoice(null);
      setSubmitMsg(duelErrorText(e));
      refreshNow();
    } finally {
      setSubmitting(false);
    }
  };

  const handleSpell = async () => {
    if (!snapDuel || !round || round.state !== 'open' || submitting || iSubmitted) return;
    const text = spellText.trim();
    if (!text) return;
    if (parseServerTime(round.deadline_at) - serverNowMs <= 0) {
      refreshNow();
      return;
    }
    setSubmitMsg('');
    setSubmitting(true);
    try {
      const res: DuelSubmitResult = await submitDuelAnswer(snapDuel.id, round.round_no, text);
      if (res.snapshot) applySnapshot(res.snapshot);
      if (res.accepted) {
        setMyAnswerLocal(text);
        if (!res.snapshot) refreshNow();
      } else {
        setSubmitMsg(duelReasonText(res.reason));
        if (res.reason !== 'invalid_answer') refreshNow();
      }
    } catch (e) {
      setSubmitMsg(duelErrorText(e));
      refreshNow();
    } finally {
      setSubmitting(false);
    }
  };

  // ---- 登录门控 ----
  if (!authUser) {
    return (
      <div className="duel-wrap">
        <div className="duel-hero">
          <h1>同题竞速</h1>
          <p className="duel-hero-sub">和同学同一套题，各自限时作答，比比谁又快又准。</p>
        </div>
        <div className="card duel-panel duel-gate">
          <h2>登录后才能开始同题竞速</h2>
          <p className="muted">同题竞速是双人在线比拼：需要登录后创建房间或输入房间码加入。</p>
          <div className="duel-actions">
            <button className="primary" onClick={exitSkip}>
              去登录 / 注册
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ---- 结算文案（仅 finished 用到） ----
  let outcome = 'draw';
  let outcomeTitle = '';
  let tieNote = '';
  let xpLine = '';
  if (snapDuel) {
    outcome =
      snapDuel.winner === 'draw' || snapDuel.winner === null
        ? 'draw'
        : snapDuel.winner === snapDuel.my_seat
          ? 'win'
          : 'lose';
    outcomeTitle = outcome === 'win' ? '你赢了！' : outcome === 'lose' ? '对手赢了' : '平局';
    if (snapDuel.finish_reason === 'forfeit') {
      outcomeTitle =
        outcome === 'win' ? '对手认输，你赢了！' : outcome === 'lose' ? '你认输了' : '对局结束';
    }
    if (snapDuel.finish_reason === 'rounds' && snapDuel.my_score === snapDuel.opp_score) {
      tieNote =
        snapDuel.my_time_ms === snapDuel.opp_time_ms
          ? `答对题总用时也相同（${formatElapsed(snapDuel.my_time_ms)}），判平局`
          : `同分时比较答对题总用时：你 ${formatElapsed(snapDuel.my_time_ms)} · 对手 ${formatElapsed(snapDuel.opp_time_ms)}，用时更少者胜`;
    }
    const xa = snap?.xp_award ?? null;
    if (snapDuel.finish_reason === 'forfeit') {
      xpLine = '认输局不发放 XP。';
    } else if (!xa) {
      xpLine = '本局没有可发放的 XP。';
    } else if (xa.raw <= 0) {
      if (snapDuel.finish_reason === 'rounds' && outcome === 'lose') {
        xpLine = '竞速 XP 只发给胜者（平局双方各得一半）。本局未获胜，没有 XP。';
      } else if (snapDuel.finish_reason === 'rounds') {
        xpLine = '本局没有答对题，未获得 XP。';
      } else {
        xpLine = '本局未发放 XP。';
      }
    } else if (xa.granted >= xa.raw) {
      xpLine = `本局 +${xa.granted} XP（${outcome === 'draw' ? '平局双方各得一半' : '整局胜者奖励'}）`;
    } else if (xa.granted > 0) {
      xpLine = `应得 +${xa.raw} XP，受每日上限影响实得 +${xa.granted} XP`;
    } else {
      xpLine = `应得 +${xa.raw} XP，受每日上限影响本局实得 0 XP`;
    }
  }

  const leaveConfirm = confirmLeave ? (
    <div className="duel-confirm" role="dialog" aria-label="确认离开">
      <p>
        {status === 'playing'
          ? '现在离开会被判认输：对手获胜，本局不发放 XP。确定要离开吗？'
          : snapDuel?.my_seat === 'host'
            ? snapDuel.opponent_joined
              ? '离开会取消房间，对手会被请回大厅。确定要取消房间吗？'
              : '离开会取消房间。确定吗？'
            : '离开会退出这个房间。确定吗？'}
      </p>
      <div className="duel-actions">
        <button className="danger" onClick={() => void handleLeave()} disabled={leaving}>
          {leaving ? '正在离开…' : status === 'playing' ? '确定认输并离开' : '确定离开'}
        </button>
        <button className="ghost" onClick={() => setConfirmLeave(false)} disabled={leaving}>
          再想想
        </button>
      </div>
    </div>
  ) : null;

  const renderReveal = (r: DuelRound) => {
    const res = r.result;
    if (!res) return null;
    const you = res.players.you;
    const opp = res.players.opponent;
    return (
      <div className="duel-reveal">
        <div className="duel-revealhead">
          <span className="muted">看{r.prompt.label}</span>
          <span className="duel-revealprompt">{r.prompt.text}</span>
        </div>
        <div className="duel-answerkey">
          <span className="duel-answerkey-label">正确答案</span>
          <span className="duel-answerkey-text">{res.correct_text}</span>
        </div>
        {r.kind === 'choice' && r.options && (
          <div className="duel-revealopts">
            {r.options.map((o) => (
              <span
                key={o.k}
                className={`duel-revealopt${o.k === res.correct_option_key ? ' correct' : ''}${
                  you.answer === o.k && o.k !== res.correct_option_key ? ' wrong' : ''
                }`}
              >
                {o.k}. {o.t}
              </span>
            ))}
          </div>
        )}
        <div className="duel-compare">
          <PlayerLine label="你" player={you} text={answerDisplay(r, you.answer)} />
          <PlayerLine label="对手" player={opp} text={answerDisplay(r, opp.answer)} />
        </div>
      </div>
    );
  };

  return (
    <div className="duel-wrap">
      {snap && snapDuel ? (
        <>
          {netBad && (
            <div className="duel-netbar" role="status">
              网络不稳定，重连中…
            </div>
          )}
          <div className="duel-roomhead">
            <h1>同题竞速</h1>
            <div className="duel-roommeta muted">
              房间码 <b>{snapDuel.code}</b> · {SYLLABUS_LABELS[snapDuel.syllabus] ?? snapDuel.syllabus}
            </div>
          </div>

          {/* ---------------- 等待对手 ---------------- */}
          {status === 'waiting' && (
            <section className="card duel-panel duel-waiting">
              <h2>等待对手加入</h2>
              <div className="duel-codebox">
                <div className="muted">把房间码发给同学</div>
                <div className="duel-bigcode" aria-label={`房间码 ${snapDuel.code}`}>
                  {snapDuel.code}
                </div>
                <button className="secondary" onClick={() => void handleCopy()}>
                  {copied === 'ok' ? '已复制 ✓' : copied === 'failed' ? '复制失败，请手动记下' : '复制房间码'}
                </button>
              </div>

              <div className="duel-waitscope">
                <div className="duel-waitscope-head">
                  <h3>出题范围</h3>
                  {!snapDuel.opponent_joined && snapDuel.my_seat === 'host' && !editOpen && (
                    <button className="ghost duel-linkbtn" onClick={openEdit}>
                      修改范围
                    </button>
                  )}
                </div>
                <p className="duel-scopeline">
                  {rangeLabel(snapDuel.scope.papers, pickerPapers)} · {scopeUnitDetail(snapDuel.scope)}
                </p>
                {snapDuel.my_seat !== 'host' && <p className="muted duel-note">出题范围由房主选择。</p>}
                {snapDuel.opponent_joined && (
                  <p className="muted duel-note">对手已进入房间，范围已锁定。</p>
                )}
                {editOpen && editScope && (
                  <div className="duel-editbox">
                    <DuelScopePicker
                      items={pickerItems}
                      papers={pickerPapers}
                      scope={editScope}
                      onChange={(next) => {
                        setEditScope(next);
                        setEditErr('');
                      }}
                      disabled={editSaving}
                    />
                    <div className="duel-preview">
                      {editPreviewing ? (
                        <span className="muted">正在统计可用术语…</span>
                      ) : editPreview ? (
                        editPreview.enough ? (
                          <span className="duel-ok">✓ 这个范围有 {editPreview.pool_size} 个可用术语</span>
                        ) : (
                          <span className="duel-err">
                            ✗{' '}
                            {editPreview.reason ??
                              `可用术语不足（选择题至少 ${editPreview.min_required} 个、默写至少 2 个），请换个范围。`}
                          </span>
                        )
                      ) : null}
                    </div>
                    {editErr && (
                      <p className="duel-err" role="alert">
                        {editErr}
                      </p>
                    )}
                    <div className="duel-actions">
                      <button
                        className="primary"
                        onClick={() => void handleSaveEdit()}
                        disabled={editSaving || !editPreview?.enough}
                      >
                        {editSaving ? '保存中…' : '保存范围'}
                      </button>
                      <button
                        className="ghost"
                        onClick={() => {
                          setEditOpen(false);
                          setEditErr('');
                        }}
                        disabled={editSaving}
                      >
                        取消
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="duel-readiness">
                <div className="duel-ready-row">
                  <span>你（{snapDuel.my_seat === 'host' ? '房主' : '访客'}）</span>
                  <span className={`duel-readybadge${myReady ? ' on' : ''}`}>
                    {myReady ? '已准备 ✓' : '未准备'}
                  </span>
                </div>
                <div className="duel-ready-row">
                  <span>对手（{snapDuel.my_seat === 'host' ? '访客' : '房主'}）</span>
                  <span className={`duel-readybadge${oppReady && snapDuel.opponent_joined ? ' on' : ''}`}>
                    {!snapDuel.opponent_joined ? '还没加入' : oppReady ? '已准备 ✓' : '未准备'}
                  </span>
                </div>
              </div>

              {notice && (
                <p className="duel-err" role="alert">
                  {notice}
                </p>
              )}

              <div className="duel-actions duel-actions-center">
                <button
                  className={myReady ? 'secondary' : 'primary'}
                  onClick={() => void handleReady()}
                  disabled={readyBusy || leaving}
                >
                  {readyBusy ? '处理中…' : myReady ? '取消准备' : '我准备好了'}
                </button>
                <button
                  className="ghost"
                  onClick={() => {
                    setNotice('');
                    setConfirmLeave(true);
                  }}
                  disabled={leaving}
                >
                  离开房间
                </button>
              </div>
              {!snapDuel.opponent_joined && (
                <p className="muted duel-note center">对手加入、双方都点「我准备好了」后，第 1 题会自动开始。</p>
              )}
              {snapDuel.opponent_joined && !myReady && (
                <p className="muted duel-note center">双方都准备好后，第 1 题会自动开始。</p>
              )}
              {leaveConfirm}
            </section>
          )}

          {/* ---------------- 对局中 ---------------- */}
          {status === 'playing' && (
            <>
              <div className="duel-score">
                <div className="duel-score-side">
                  <span className="duel-score-name">你</span>
                  <span className="duel-score-num">{snapDuel.my_score}</span>
                </div>
                <span className="duel-score-vs">VS</span>
                <div className="duel-score-side right">
                  <span className="duel-score-name">对手</span>
                  <span className="duel-score-num">{snapDuel.opp_score}</span>
                </div>
              </div>

              {round && round.state === 'open' ? (
                <section className="card duel-panel duel-playcard">
                  <div className="duel-roundhead">
                    <span className="duel-roundno">
                      第 {round.round_no} / {TOTAL_ROUNDS} 题
                    </span>
                    <span className={`duel-kindtag${round.kind === 'spell' ? ' spell' : ''}`}>
                      {round.kind === 'choice' ? '选择题' : '默写题'}
                    </span>
                    <span className={`duel-timer${remainingMs <= 5000 ? ' urgent' : ''}`}>
                      {remainingMs > 0 ? `${remainingSec} 秒` : '时间到'}
                    </span>
                  </div>
                  <div className="duel-timerbar" aria-hidden="true">
                    <div
                      className={`duel-timerfill${remainingMs <= 5000 ? ' urgent' : ''}`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>

                  <div className="duel-prompt">
                    <div className="duel-prompt-label">
                      看{round.prompt.label}
                      {round.kind === 'choice'
                        ? round.prompt.label === '术语'
                          ? '，选出它的中文意思'
                          : '，选出对应的英文术语'
                        : '，写出对应的英文术语'}
                    </div>
                    <div className="duel-prompt-text">{round.prompt.text}</div>
                  </div>

                  {iSubmitted ? (
                    <div className="duel-waitbox">
                      <div className="duel-waitbox-title">✓ 已提交，等待揭晓</div>
                      <p className="muted">
                        {round.opponent_submitted
                          ? '对手也已作答，时间到就会揭晓双方答案。'
                          : '对手还在作答…时间到后会揭晓双方答案。'}
                      </p>
                    </div>
                  ) : round.kind === 'choice' ? (
                    <div className="duel-options">
                      {(round.options ?? []).map((o) => (
                        <button
                          key={o.k}
                          type="button"
                          className={`duel-option${pendingChoice === o.k ? ' pending' : ''}`}
                          onClick={() => void handleChoice(o.k)}
                          disabled={submitting || remainingMs <= 0 || !!pendingChoice}
                        >
                          <span className="duel-option-key">{o.k}</span>
                          <span className="duel-option-text">{o.t}</span>
                          {pendingChoice === o.k && <span className="duel-option-spin">提交中…</span>}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <form
                      className="duel-spellform"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (composingRef.current) return;
                        void handleSpell();
                      }}
                    >
                      <input
                        key={`spell-${round.round_no}`}
                        ref={spellInputRef}
                        className="duel-spellinput"
                        value={spellText}
                        onChange={(e) => setSpellText(e.target.value)}
                        placeholder="在这里拼写英文术语…"
                        autoFocus
                        autoCapitalize="off"
                        autoCorrect="off"
                        autoComplete="off"
                        spellCheck={false}
                        maxLength={80}
                        aria-label="英文术语拼写"
                        disabled={submitting || remainingMs <= 0}
                        onCompositionStart={() => {
                          composingRef.current = true;
                        }}
                        onCompositionEnd={() => {
                          composingRef.current = false;
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && (composingRef.current || e.nativeEvent.isComposing)) {
                            e.preventDefault();
                          }
                        }}
                      />
                      <button
                        className="primary"
                        type="submit"
                        disabled={submitting || !spellText.trim() || remainingMs <= 0}
                      >
                        {submitting ? '提交中…' : '提交答案'}
                      </button>
                    </form>
                  )}

                  <div className="duel-playmeta">
                    {!iSubmitted && (
                      <span className={`duel-opptag${round.opponent_submitted ? ' done' : ''}`}>
                        {round.opponent_submitted ? '对手已作答' : '对手作答中'}
                      </span>
                    )}
                    {submitMsg && (
                      <span className="duel-err duel-submitmsg" role="alert">
                        {submitMsg}
                      </span>
                    )}
                  </div>
                </section>
              ) : round && round.state === 'revealed' && round.result ? (
                <section className="card duel-panel duel-playcard">
                  <div className="duel-roundhead">
                    <span className="duel-roundno">
                      第 {round.round_no} / {TOTAL_ROUNDS} 题
                    </span>
                    <span className={`duel-kindtag${round.kind === 'spell' ? ' spell' : ''}`}>
                      {round.kind === 'choice' ? '选择题' : '默写题'}
                    </span>
                    <span className="duel-revealtimer">
                      {round.round_no >= TOTAL_ROUNDS
                        ? '正在结算…'
                        : revealLeftMs > 0
                          ? `${Math.ceil(revealLeftMs / 1000)} 秒后开始下一题`
                          : '正在开启下一题…'}
                    </span>
                  </div>
                  {renderReveal(round)}
                </section>
              ) : (
                <section className="card duel-panel center">
                  <p className="muted">正在准备下一题…</p>
                  <p className="muted duel-note">倒计时结束后会自动出现下一题，请稍候。</p>
                </section>
              )}

              <div className="duel-foot">
                <button
                  className="ghost duel-surrender"
                  onClick={() => setConfirmLeave(true)}
                  disabled={leaving}
                >
                  认输并离开
                </button>
              </div>
              {leaveConfirm}
            </>
          )}

          {/* ---------------- 终局 ---------------- */}
          {status === 'finished' && (
            <section className="card duel-panel duel-result">
              <div className={`duel-outcome ${outcome}`}>
                <div className="duel-outcome-emoji">
                  {outcome === 'win' ? '🏆' : outcome === 'lose' ? '💪' : '🤝'}
                </div>
                <h2>{outcomeTitle}</h2>
                <div className="duel-finalscore">
                  <span className="duel-finalscore-who">你</span>
                  <b>{snapDuel.my_score}</b>
                  <span className="duel-finalscore-sep">:</span>
                  <b>{snapDuel.opp_score}</b>
                  <span className="duel-finalscore-who">对手</span>
                </div>
                {tieNote && <p className="muted center duel-tienote">{tieNote}</p>}
                <p className="duel-xpline">{xpLine}</p>
              </div>

              <div className="duel-review">
                <h3>逐题回顾</h3>
                {(snap.rounds ?? []).length === 0 ? (
                  <p className="muted">这一局没有已揭晓的题目。</p>
                ) : (
                  <ul className="duel-reviewlist">
                    {(snap.rounds ?? []).map((r) => (
                      <ReviewItem key={r.round_no} round={r} />
                    ))}
                  </ul>
                )}
              </div>

              <div className="duel-actions duel-actions-center">
                <button className="primary" onClick={() => goLobbyFrom(snapDuel)}>
                  再来一局
                </button>
                <button className="ghost" onClick={backHome}>
                  返回同题竞速首页
                </button>
              </div>
              <p className="muted duel-note center">
                「再来一局」会沿用本局的出题范围，回到大厅后把新房间码发给同学即可。
              </p>
            </section>
          )}

          {/* ---------------- 房间已取消 / 过期 ---------------- */}
          {status === 'cancelled' && (
            <section className="card duel-panel center">
              <h2>{snapDuel.expired ? '房间已过期' : '房间已取消'}</h2>
              <p className="muted">
                {snapDuel.expired
                  ? '房间超过 24 小时没有开始，已自动过期。回大厅重新开一局吧。'
                  : '房主离开了房间，这一局没有开始。回大厅重新开一局吧。'}
              </p>
              <div className="duel-actions duel-actions-center">
                <button className="primary" onClick={backHome}>
                  返回大厅
                </button>
              </div>
            </section>
          )}
        </>
      ) : restoring ? (
        <div className="card duel-panel duel-loading">
          <span className="boot-spinner" />
          <span className="muted">正在回到上一局…</span>
        </div>
      ) : (
        <>
          <div className="duel-hero">
            <h1>同题竞速</h1>
            <p className="duel-hero-sub">
              5 道快问快答，和同学同一套题、各自限时作答。答得又快又准才能赢；打满 5 题，胜者得 XP（每日有上限）。
            </p>
          </div>

          <DuelStatsStrip stats={stats} />

          {actionErr && (
            <p className="duel-err duel-err-banner" role="alert">
              {actionErr}
            </p>
          )}

          <div className="duel-lobby">
            <section className="card duel-panel">
              <h2>1. 选择出题范围，创建房间</h2>
              <div className="duel-syl">
                <span className="duel-scope-label">大纲：</span>
                <div className="duel-chips">
                  {SYLLABUS_IDS.map((s) => (
                    <button
                      key={s}
                      type="button"
                      className={`duel-chip${syl === s ? ' active' : ''}`}
                      onClick={() => handleSylChange(s)}
                      disabled={busy !== null}
                    >
                      {SYLLABUS_LABELS[s] ?? s}
                    </button>
                  ))}
                </div>
              </div>

              {scope ? (
                <DuelScopePicker
                  items={pickerItems}
                  papers={pickerPapers}
                  scope={scope}
                  onChange={(next) => {
                    setScope(next);
                    setActionErr('');
                  }}
                  disabled={busy !== null}
                />
              ) : (
                <p className="muted">正在加载可选范围…</p>
              )}

              <div className="duel-preview">
                {previewing ? (
                  <span className="muted">正在统计可用术语…</span>
                ) : previewErr ? (
                  <span className="duel-err">{previewErr}</span>
                ) : preview ? (
                  preview.enough ? (
                    <span className="duel-ok">✓ 这个范围有 {preview.pool_size} 个可用术语，可以开局</span>
                  ) : (
                    <span className="duel-err">
                      ✗{' '}
                      {preview.reason ??
                        `可用术语不足（选择题至少 ${preview.min_required} 个、默写至少 2 个），请换个范围。`}
                    </span>
                  )
                ) : null}
              </div>

              <div className="duel-actions">
                <button
                  className="primary"
                  onClick={() => void handleCreate()}
                  disabled={busy !== null || !preview?.enough}
                >
                  {busy === 'create' ? '正在建房…' : '创建房间，邀请同学'}
                </button>
                <span className="muted duel-note">创建后把 6 位房间码发给同学，对方输入房间码即可加入。</span>
              </div>
            </section>

            <section className="card duel-panel">
              <h2>2. 加入同学的房间</h2>
              <form
                className="duel-join"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleJoin();
                }}
              >
                <input
                  className="duel-code-input"
                  value={joinCode}
                  onChange={(e) =>
                    setJoinCode(
                      e.target.value
                        .replace(/[^A-Za-z0-9]/g, '')
                        .toUpperCase()
                        .slice(0, 6),
                    )
                  }
                  placeholder="输入 6 位房间码"
                  maxLength={6}
                  autoCapitalize="characters"
                  autoCorrect="off"
                  spellCheck={false}
                  autoComplete="off"
                  aria-label="6 位房间码"
                />
                <button className="secondary" type="submit" disabled={busy !== null || joinCode.length !== 6}>
                  {busy === 'join' ? '正在加入…' : '加入房间'}
                </button>
              </form>
              <p className="muted duel-note">房间码不区分大小写，由 6 位字母或数字组成。</p>

              <div className="duel-rules muted">
                <p>
                  <b>怎么玩：</b>5 道题（3 道选择题 + 2 道默写题），双方同题、同时倒计时，各自在本机作答，第一次提交即为最终答案。
                </p>
                <p>
                  <b>计分：</b>答对一题得 1 分；同分时比较答对题的总用时，用时更少者胜；仍相同则平局。
                </p>
                <p>
                  <b>XP：</b>打满 5 题后只给胜者发 XP：4 × 胜者答对题数；平局双方各得 2 × 自己答对题数；负者没有。每日竞速最多 200 XP、全部来源合计最多 400 XP；认输局不发放。
                </p>
                <p>
                  <b>提醒：</b>开始后刷新或短暂断网都能回到房间；对局中离开会被判认输。
                </p>
              </div>
            </section>
          </div>
        </>
      )}
    </div>
  );
}

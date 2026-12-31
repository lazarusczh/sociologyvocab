// 课堂同题竞速 · 学生端
//
// 一个学生看到的东西 = 课堂赛快照（轮次/排名/本轮对阵）+ 自己那一场普通 duel 的答题界面。
// 服务端已保证：只返回自己那一场的题目与正确答案；我没在打时只能看到对阵和排名。
import { useEffect, useRef, useState } from 'react';
import type { LiveSession } from '../lib/live';
import { parseServerTime, fetchDuelState, submitDuelAnswer, duelReasonText, duelErrorText, type DuelSnapshot, type DuelRound } from '../lib/duel';
import {
  cdErrorText,
  findClassDuelId,
  syncClassDuel,
  type ClassDuelSnapshot,
} from '../lib/classDuel';
import { classDuelFormatLine, ClassDuelMatches, ClassDuelStandings } from './ClassDuelParts';
import { useStore } from '../lib/store';

// ---------------------------------------------------------------------------
// 我那一场 duel 的答题区（轮询 duel_sync；与 DuelRoom 同一套接口）
// ---------------------------------------------------------------------------

function cmpClass(p: { is_correct: boolean | null; answer: string | null } | undefined | null): string {
  if (!p) return 'duel-cmp none';
  if (p.is_correct === true) return 'duel-cmp correct';
  if (p.is_correct === false) return 'duel-cmp wrong';
  if (p.answer) return 'duel-cmp wrong';
  return 'duel-cmp none';
}

function cmpMark(p: { is_correct: boolean | null; answer: string | null } | undefined | null): string {
  if (!p) return '未作答';
  if (p.is_correct === true) return '答对 ✓';
  if (p.is_correct === false) return '答错 ✗';
  return '未作答';
}

function answerText(round: DuelRound, answer: string | null): string {
  if (answer === null || answer === '') return '未作答';
  if (round.kind === 'choice') {
    const opt = round.options?.find((o) => o.k === answer);
    return opt ? `${answer}. ${opt.t}` : answer;
  }
  return answer;
}

export function ClassDuelDueler({ duelId, opponentName }: { duelId: string; opponentName?: string | null }) {
  const [ds, setDs] = useState<DuelSnapshot | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const skewRef = useRef(0);
  const revRef = useRef(-1);
  const [netErr, setNetErr] = useState(false);
  const [pendingChoice, setPendingChoice] = useState<string | null>(null);
  const [spellText, setSpellText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitMsg, setSubmitMsg] = useState('');
  const [myAnswerLocal, setMyAnswerLocal] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    revRef.current = -1;
    setDs(null);
    setNetErr(false);
    const refresh = async () => {
      try {
        const s = await fetchDuelState(duelId);
        if (!alive) return;
        if (!s) {
          setNetErr(true);
          return;
        }
        skewRef.current = parseServerTime(s.server_now) - Date.now();
        const rev = Number((s.duel as unknown as { rev?: number }).rev ?? 0);
        if (rev >= revRef.current) {
          revRef.current = rev;
          setDs(s);
        }
        setNetErr(false);
      } catch {
        if (alive) setNetErr(true);
      }
    };
    void refresh();
    const poll = window.setInterval(() => void refresh(), 800);
    const tick = window.setInterval(() => setNowMs(Date.now()), 200);
    return () => {
      alive = false;
      window.clearInterval(poll);
      window.clearInterval(tick);
    };
  }, [duelId]);

  const round = ds?.round ?? null;
  const roundNo = round?.round_no ?? 0;
  useEffect(() => {
    setMyAnswerLocal(null);
    setPendingChoice(null);
    setSubmitMsg('');
    setSpellText('');
  }, [roundNo, duelId]);

  if (!ds) {
    return (
      <div className="card duel-panel center">
        <p className="muted">正在进入你的对局…</p>
        {netErr && <p className="duel-err">网络不稳定，重连中…</p>}
      </div>
    );
  }

  const duel = ds.duel;
  const serverNow = nowMs + skewRef.current;

  if (duel.status === 'finished' || duel.status === 'cancelled') {
    const outcome =
      duel.status === 'cancelled'
        ? 'cancelled'
        : duel.winner === 'draw' || duel.winner === null
          ? 'draw'
          : duel.winner === duel.my_seat
            ? 'win'
            : 'lose';
    return (
      <section className="card duel-panel cd-mine-result">
        <div className="duel-outcome">
          <div className="duel-outcome-emoji">{outcome === 'win' ? '🏆' : outcome === 'draw' ? '🤝' : outcome === 'lose' ? '🥈' : '⏹'}</div>
          <h2>
            {outcome === 'win' ? '你赢了这场！' : outcome === 'draw' ? '平局' : outcome === 'lose' ? '对手赢了这场' : '这场对局已取消'}
          </h2>
          <div className="duel-finalscore">
            <span className="duel-finalscore-who">你</span>
            <b>{duel.my_score}</b>
            <span className="duel-finalscore-sep">:</span>
            <b>{duel.opp_score}</b>
            <span className="duel-finalscore-who">{opponentName || '对手'}</span>
          </div>
          <p className="muted duel-note">等待老师开始下一轮（或本轮结算）。</p>
        </div>
      </section>
    );
  }

  if (!round || round.state === 'pending' || duel.status === 'waiting') {
    return (
      <section className="card duel-panel center">
        <p className="muted">{duel.status === 'waiting' ? '正在准备对局…' : '本轮即将发题…'}</p>
      </section>
    );
  }

  const iSubmitted = round.my_submitted || myAnswerLocal !== null;
  const remainingMs = Math.max(0, parseServerTime(round.deadline_at) - serverNow);
  const remainingSec = Math.ceil(remainingMs / 1000);
  const pct = Math.max(0, Math.min(100, (remainingMs / Math.max(1, round.duration_ms)) * 100));

  const handleChoice = async (key: string) => {
    if (submitting || pendingChoice || iSubmitted || remainingMs <= 0) return;
    setPendingChoice(key);
    setSubmitMsg('');
    setSubmitting(true);
    try {
      const res = await submitDuelAnswer(duel.id, round.round_no, key);
      if (res.accepted) {
        setMyAnswerLocal(key);
        setPendingChoice(null);
      } else {
        setSubmitMsg(duelReasonText(res.reason));
      }
    } catch (e) {
      setSubmitMsg(duelErrorText(e));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSpell = async () => {
    const text = spellText.trim();
    if (!text || submitting || iSubmitted || remainingMs <= 0) return;
    setSubmitMsg('');
    setSubmitting(true);
    try {
      const res = await submitDuelAnswer(duel.id, round.round_no, text);
      if (res.accepted) {
        setMyAnswerLocal(text);
      } else {
        setSubmitMsg(duelReasonText(res.reason));
      }
    } catch (e) {
      setSubmitMsg(duelErrorText(e));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <div className="duel-score">
        <div className="duel-score-side">
          <span className="duel-score-name">你</span>
          <span className="duel-score-num">{duel.my_score}</span>
        </div>
        <span className="duel-score-vs">VS</span>
        <div className="duel-score-side right">
          <span className="duel-score-name">{opponentName || '对手'}</span>
          <span className="duel-score-num">{duel.opp_score}</span>
        </div>
      </div>

      {round.state === 'open' ? (
        <section className="card duel-panel duel-playcard">
          <div className="duel-roundhead">
            <span className="duel-roundno">第 {round.round_no} / 5 题</span>
            <span className={`duel-kindtag${round.kind === 'spell' ? ' spell' : ''}`}>
              {round.kind === 'choice' ? '选择题' : '默写题'}
            </span>
            <span className={`duel-timer${remainingMs <= 5000 ? ' urgent' : ''}`}>
              {remainingMs > 0 ? `${remainingSec} 秒` : '时间到'}
            </span>
          </div>
          <div className="duel-timerbar" aria-hidden="true">
            <div className={`duel-timerfill${remainingMs <= 5000 ? ' urgent' : ''}`} style={{ width: `${pct}%` }} />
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
                {round.opponent_submitted ? '对手也已作答，时间到就会揭晓双方答案。' : '对手还在作答…时间到后会揭晓双方答案。'}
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
                void handleSpell();
              }}
            >
              <input
                key={`cd-spell-${round.round_no}`}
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
              />
              <button className="primary" type="submit" disabled={submitting || !spellText.trim() || remainingMs <= 0}>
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
      ) : round.result ? (
        <section className="card duel-panel duel-playcard">
          <div className="duel-roundhead">
            <span className="duel-roundno">第 {round.round_no} / 5 题</span>
            <span className={`duel-kindtag${round.kind === 'spell' ? ' spell' : ''}`}>
              {round.kind === 'choice' ? '选择题' : '默写题'}
            </span>
            <span className="duel-revealtimer">{round.round_no >= 5 ? '正在结算这场对局…' : '答案揭晓'}</span>
          </div>

          <div className="duel-revealhead">
            <span className="muted">看{round.prompt.label}：</span>
            <span className="duel-revealprompt">{round.prompt.text}</span>
          </div>
          <div className="duel-answerkey">
            <span className="duel-answerkey-label">正确答案</span>
            <span className="duel-answerkey-text">{round.result.correct_text}</span>
          </div>
          {round.kind === 'choice' && round.options && (
            <div className="duel-revealopts">
              {round.options.map((o) => {
                const isKey = o.k === round.result?.correct_option_key;
                const mine = round.result?.players.you.answer === o.k;
                return (
                  <div key={o.k} className={`duel-revealopt${isKey ? ' correct' : mine ? ' wrong' : ''}`}>
                    {o.k}. {o.t}
                  </div>
                );
              })}
            </div>
          )}
          <div className="duel-compare">
            <div className={cmpClass(round.result.players.you)}>
              <div className="duel-cmp-head">
                <span className="duel-cmp-who">你</span>
                <span className="duel-cmp-mark">{cmpMark(round.result.players.you)}</span>
              </div>
              <div className="duel-cmp-answer">{answerText(round, round.result.players.you.answer)}</div>
              <div className="duel-cmp-time muted">
                {round.result.players.you.elapsed_ms !== null && round.result.players.you.elapsed_ms !== undefined
                  ? `用时 ${(round.result.players.you.elapsed_ms / 1000).toFixed(1)} 秒`
                  : '用时 —'}
              </div>
            </div>
            <div className={cmpClass(round.result.players.opponent)}>
              <div className="duel-cmp-head">
                <span className="duel-cmp-who">{opponentName || '对手'}</span>
                <span className="duel-cmp-mark">{cmpMark(round.result.players.opponent)}</span>
              </div>
              <div className="duel-cmp-answer">{answerText(round, round.result.players.opponent.answer)}</div>
              <div className="duel-cmp-time muted">
                {round.result.players.opponent.elapsed_ms !== null && round.result.players.opponent.elapsed_ms !== undefined
                  ? `用时 ${(round.result.players.opponent.elapsed_ms / 1000).toFixed(1)} 秒`
                  : '用时 —'}
              </div>
            </div>
          </div>
          {netErr && <p className="duel-err">网络不稳定，重连中…</p>}
        </section>
      ) : (
        <section className="card duel-panel center">
          <p className="muted">正在准备下一题…</p>
        </section>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// 学生端整页
// ---------------------------------------------------------------------------

export default function ClassDuelStudent({ session }: { session: LiveSession }) {
  const { authUser } = useStore();
  const [snap, setSnap] = useState<ClassDuelSnapshot | null>(null);
  const [err, setErr] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const skewRef = useRef(0);

  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    let id: string | null = null;
    let stopped = false;

    const tick = async () => {
      try {
        if (!id) {
          id = await findClassDuelId(session.id);
          if (!id) {
            if (alive) timer = window.setTimeout(() => void tick(), 1500);
            return;
          }
        }
        const s = await syncClassDuel(id);
        if (!alive) return;
        skewRef.current = parseServerTime(s.server_now) - Date.now();
        setSnap(s);
        setErr('');
        if (s.status === 'finished') {
          stopped = true;
          return;
        }
      } catch (e) {
        if (alive) setErr(cdErrorText(e));
      }
      if (alive && !stopped) timer = window.setTimeout(() => void tick(), 1200);
    };
    void tick();
    const clock = window.setInterval(() => setNowMs(Date.now()), 250);
    return () => {
      alive = false;
      if (timer) window.clearTimeout(timer);
      window.clearInterval(clock);
    };
  }, [session.id]);

  if (!snap) {
    return (
      <div className="duel-wrap cd-wrap">
        <div className="card cd-head">
          <h1>课堂同题竞速</h1>
          <p className="muted">{err || '正在进入课堂竞速…'}</p>
        </div>
      </div>
    );
  }

  const me = snap.me;
  const myId = authUser?.id ?? me.user_id;
  const iAmBye = !me.duel_id;
  const isEliminated = me.user_id ? snap.eliminated.includes(me.user_id) : false;
  const myMatch = snap.matches.find((m) => m.duel_id && (m.a === myId || m.b === myId));
  const oppName = myMatch ? (myMatch.a === myId ? myMatch.b_name : myMatch.a_name) : null;
  const serverNow = nowMs + skewRef.current;
  const opensInMs = snap.round_opens_at ? Math.max(0, parseServerTime(snap.round_opens_at) - serverNow) : 0;

  return (
    <div className="duel-wrap cd-wrap">
      <section className="card cd-head">
        <div className="cd-headrow">
          <h1>课堂同题竞速</h1>
          <span className="badge">{classDuelFormatLine(snap)}</span>
          {snap.status === 'running' && snap.current_round > 0 && (
            <span className="badge cd-roundbadge">
              第 {snap.current_round} / {snap.rounds_total} 轮
            </span>
          )}
          {snap.status === 'lobby' && <span className="badge">候场中</span>}
          {snap.status === 'round_over' && <span className="badge">本轮结束</span>}
          {snap.status === 'finished' && <span className="badge">已结束</span>}
        </div>
        {snap.status === 'lobby' && (
          <p className="muted cd-sub">
            等待老师开始 · 已加入 {snap.joined_count} 人
            {snap.roster.length > 0 && <>：{snap.roster.map((r) => r.name).join('、')}</>}
          </p>
        )}
        {err && <p className="duel-err">{err}</p>}
      </section>

      {snap.status === 'lobby' && (
        <section className="card duel-panel">
          <h2>候场中</h2>
          <p className="muted">
            共 {snap.joined_count} 名同学已加入。老师说「开始」后，会按所选形式（{classDuelFormatLine(snap)}）自动排好每轮对阵并发题。
          </p>
          <p className="muted cd-tip">请留在本页：发题时这里会自动出现你的题目。</p>
        </section>
      )}

      {snap.status !== 'lobby' && (
        <>
          {me.removed && (
            <section className="card duel-panel">
              <p className="muted">你已被老师移出本场竞速，可以继续查看排名。</p>
            </section>
          )}

          {snap.status === 'running' && me.duel_id && (
            <ClassDuelDueler duelId={me.duel_id} opponentName={oppName} />
          )}

          {snap.status === 'running' && !me.duel_id && !me.removed && (
            <section className="card duel-panel center cd-waitpanel">
              {isEliminated ? (
                <>
                  <h2>你已被淘汰</h2>
                  <p className="muted">可以围观其他同学的对阵，等待最终排名。</p>
                </>
              ) : iAmBye && !me.is_player ? (
                <>
                  <p className="muted">你还没有加入本场竞速，可以围观本轮的排名与对阵。</p>
                </>
              ) : iAmBye ? (
                <>
                  <h2>本轮你轮空</h2>
                  <p className="muted">
                    {opensInMs > 0 ? `发题倒计时 ${Math.ceil(opensInMs / 1000)} 秒，` : ''}
                    轮空直接得 1 分，等待其他场次结束。
                  </p>
                </>
              ) : (
                <>
                  <p className="muted">正在为你安排本轮对阵…</p>
                </>
              )}
            </section>
          )}

          {snap.status === 'round_over' && (
            <section className="card duel-panel center cd-waitpanel">
              <h2>第 {snap.current_round} 轮结束</h2>
              <p className="muted">
                {snap.format === 'knockout'
                  ? '等待老师公布结果 / 结束活动。'
                  : snap.current_round >= (snap.rounds_total ?? 0)
                    ? '全部轮次已答完，等待老师结束活动。'
                    : '等待老师开始下一轮…'}
              </p>
              {me.is_player && !me.removed && (
                <p className="cd-mesummary">
                  我的积分 <b>{me.points}</b>
                  {me.rank ? <> · 当前第 <b>{me.rank}</b> 名</> : null}
                </p>
              )}
            </section>
          )}

          {snap.status === 'finished' && (
            <section className="card duel-panel center cd-final">
              <h2>活动结束</h2>
              {me.is_player && !me.removed ? (
                <p className="cd-finalrank">
                  {me.rank === 1 ? '🥇' : me.rank === 2 ? '🥈' : me.rank === 3 ? '🥉' : '🎯'} 你最终获得第 <b>{me.rank ?? '—'}</b> 名 · 积分{' '}
                  <b>{me.points}</b> · 答对 <b>{me.correct_total}</b> 题
                  {me.correct_time_ms > 0 ? <> · 答对用时 {(me.correct_time_ms / 1000).toFixed(1)} 秒</> : null}
                </p>
              ) : (
                <p className="muted">本场竞速已结束，排名如下。</p>
              )}
            </section>
          )}

          {snap.current_round > 0 && !isEliminated && (
            <section className="card duel-panel cd-board">
              <h3>本轮对阵</h3>
              <ClassDuelMatches snap={snap} />
            </section>
          )}

          <section className="card duel-panel cd-board">
            <h3>{snap.status === 'finished' ? '最终排名' : '积分排行'}</h3>
            <ClassDuelStandings standings={snap.standings} meId={myId} format={snap.format} />
          </section>
        </>
      )}
    </div>
  );
}

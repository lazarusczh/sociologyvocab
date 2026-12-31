// 课堂同题竞速 · 共享展示件（教师端 / 学生端共用）：排名表、本轮对阵、讲评
import { formatElapsed } from '../lib/duel';
import {
  CLASS_DUEL_FORMAT_LABEL,
  matchStateLabel,
  type ClassDuelMatch,
  type ClassDuelReview,
  type ClassDuelSnapshot,
  type ClassDuelStanding,
} from '../lib/classDuel';

function matchResultLabel(m: ClassDuelMatch): string {
  if (m.result === 'bye') return '轮空';
  if (m.result === 'a') return `${m.a_name ?? '选手 A'} 胜`;
  if (m.result === 'b') return `${m.b_name ?? '选手 B'} 胜`;
  if (m.result === 'draw') return '平局（各得 0.5 分）';
  return '未分出结果';
}

function pointText(p: number | null): string {
  if (p === null || p === undefined) return '';
  return Number.isInteger(p) ? `+${p}` : `+${p.toFixed(1)}`;
}

/** 排名表（服务端 cd_standings 算好；这里只展示） */
export function ClassDuelStandings({
  standings,
  meId,
  format,
  compact,
}: {
  standings: ClassDuelStanding[];
  meId?: string | null;
  format?: string;
  compact?: boolean;
}) {
  if (!standings || standings.length === 0) {
    return <p className="muted cd-empty">还没有排名数据。</p>;
  }
  return (
    <div className="cd-tablewrap">
      <table className="cd-table">
        <thead>
          <tr>
            <th>名次</th>
            <th>选手</th>
            <th>积分</th>
            <th>答对</th>
            {!compact && <th>答对总用时</th>}
            {format === 'knockout' && <th>状态</th>}
          </tr>
        </thead>
        <tbody>
          {standings.map((s) => (
            <tr key={s.user_id} className={s.user_id === meId ? 'me' : undefined}>
              <td className="cd-rank">{s.rank}</td>
              <td className="cd-name">
                {s.name}
                {s.user_id === meId && <span className="cd-metag">（我）</span>}
                {s.removed && <span className="cd-muted"> 已移除</span>}
              </td>
              <td className="cd-num">{s.points}</td>
              <td className="cd-num">{s.correct_total}</td>
              {!compact && <td className="cd-num">{s.correct_time_ms > 0 ? formatElapsed(s.correct_time_ms) : '—'}</td>}
              {format === 'knockout' && (
                <td>
                  {s.removed ? '已移除' : s.alive ? (s.status === 'active' ? '晋级中' : '—') : '已淘汰'}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** 本轮对阵板（当前轮的各场：谁和谁、几比几、积分） */
export function ClassDuelMatches({ snap }: { snap: ClassDuelSnapshot }) {
  const round = snap.current_round;
  if (!round) return null;
  if (snap.matches.length === 0) return <p className="muted cd-empty">本轮还没有对阵。</p>;
  return (
    <ul className="cd-matches">
      {snap.matches.map((m) => {
        const aWon = m.result === 'a';
        const bWon = m.result === 'b';
        return (
          <li key={m.match_no} className={`cd-match${m.state === 'bye' ? ' bye' : ''}`}>
            <span className="cd-match-no">第 {m.match_no} 场</span>
            {m.state === 'bye' ? (
              <span className="cd-match-players">
                <span className="cd-match-player">{m.a_name ?? '选手'}</span>
                <span className="cd-match-bye">轮空 · 直接 +1 分</span>
              </span>
            ) : (
              <>
                <span className={`cd-match-player a${aWon ? ' win' : ''}`}>{m.a_name ?? '—'}</span>
                <span className="cd-match-score">
                  <b>{m.score_a}</b>
                  <span className="cd-muted">:</span>
                  <b>{m.score_b}</b>
                </span>
                <span className={`cd-match-player b${bWon ? ' win' : ''}`}>{m.b_name ?? '—'}</span>
              </>
            )}
            <span className="cd-match-meta">
              {m.state === 'bye' ? (
                pointText(m.points_a)
              ) : m.state === 'done' || m.finished ? (
                <>
                  <span className="cd-match-result">{matchResultLabel(m)}</span>
                  <span className="cd-muted">
                    {' '}
                    {m.a_name ?? 'A'} {pointText(m.points_a)} · {m.b_name ?? 'B'} {pointText(m.points_b)}
                  </span>
                </>
              ) : (
                <span className="cd-match-state">{matchStateLabel(m, snap.status)}</span>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** 教师端讲评：最近一轮每场每题的正确答案与两位选手的作答 */
export function ClassDuelReviewPanel({ review }: { review: ClassDuelReview | null }) {
  if (!review) return null;
  if (!review.sets || review.sets.length === 0) {
    return <p className="muted cd-empty">本轮没有可讲评的作答记录。</p>;
  }
  return (
    <div className="cd-review">
      {review.sets.map((set) => (
        <details key={set.match_no} className="cd-revalset" open={review.sets.length === 1}>
          <summary className="cd-revalset-head">
            第 {set.match_no} 场 · {set.a_name ?? '—'} vs {set.b_name ?? '—'}
            <span className="cd-muted">（{set.rounds.length} 题）</span>
          </summary>
          <ol className="cd-revlist">
            {set.rounds.map((r) => (
              <li key={r.round_no} className="cd-revitem">
                <div className="cd-revprompt">
                  <span className="duel-kindtag">{r.kind === 'choice' ? '选择题' : '默写题'}</span>
                  <span className="cd-muted">
                    {' '}
                    第 {r.round_no} 题 · 看{r.prompt_label}：
                  </span>{' '}
                  <b>{r.prompt_text}</b>
                </div>
                <div className="cd-revcorrect">
                  正确答案：<b>{r.correct_text}</b>
                  {r.kind === 'choice' && r.correct_key ? <span className="cd-muted">（{r.correct_key}）</span> : null}
                </div>
                <div className="cd-revactions">
                  <span className={r.a_correct ? 'cd-ok' : r.a_answer ? 'cd-bad' : 'cd-none'}>
                    {set.a_name ?? 'A'}：{r.a_answer ?? '未作答'} {r.a_correct ? '✓' : r.a_answer ? '✗' : ''}
                  </span>
                  <span className={r.b_correct ? 'cd-ok' : r.b_answer ? 'cd-bad' : 'cd-none'}>
                    {set.b_name ?? 'B'}：{r.b_answer ?? '未作答'} {r.b_correct ? '✓' : r.b_answer ? '✗' : ''}
                  </span>
                </div>
              </li>
            ))}
          </ol>
        </details>
      ))}
    </div>
  );
}

/** 「形式 + 轮数」一句话（候场/进行中头部展示） */
export function classDuelFormatLine(snap: ClassDuelSnapshot): string {
  const f = CLASS_DUEL_FORMAT_LABEL[snap.format] ?? snap.format;
  const r = snap.rounds_total && snap.rounds_total > 0 ? ` · 共 ${snap.rounds_total} 轮` : '';
  const s = snap.same_set ? '同题' : '不同题';
  return `${f}${r} · ${s}`;
}

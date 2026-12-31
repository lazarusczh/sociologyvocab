// 课堂同题竞速 · 教师端（课堂活动里的第三种实时活动）
//
// 流程：建房间（选形式 / 出题范围）→ 候场（学生点「加入课堂活动」）→ 开赛
//      → 每轮自动排对阵、5 秒后统一发题 → 到点自动结算 → 教师看讲评 → 下一轮 / 结束
// 所有排名、积分、晋级都由服务端 cd_* RPC 算好，本组件只负责显示与发指令；
// 轮询 cd_sync 每 1 秒一次，倒计时用服务端时钟插值。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../lib/store';
import { usePracticeScope } from '../lib/usePracticeScope';
import DuelScopePicker from './DuelScopePicker';
import { allScope, normalizeScope, type Scope } from '../lib/scope';
import { papersFor, projectItems, SYLLABUS_IDS, SYLLABUS_LABELS, type SyllabusId } from '../lib/syllabus';
import { parseServerTime, previewDuelPool, type DuelPoolPreview } from '../lib/duel';
import {
  CLASS_DUEL_FORMAT_HINT,
  CLASS_DUEL_FORMAT_LABEL,
  cdErrorText,
  configureClassDuel,
  createClassDuel,
  endClassDuel,
  estimateRounds,
  findClassDuelId,
  nextClassDuelRound,
  removeClassDuelPlayer,
  startClassDuel,
  syncClassDuel,
  type ClassDuelFormat,
  type ClassDuelSnapshot,
} from '../lib/classDuel';
import { ClassDuelMatches, ClassDuelReviewPanel, ClassDuelStandings } from './ClassDuelParts';
import type { LiveSession } from '../lib/live';

const FORMATS: ClassDuelFormat[] = ['swiss', 'roundrobin', 'knockout'];

export default function ClassDuelHost({
  session,
  onCreated,
  onExit,
}: {
  session: LiveSession | null;
  onCreated: (s: LiveSession) => void;
  onExit: () => void;
}) {
  if (!session) return <ClassDuelCreate onCreated={onCreated} />;
  return <ClassDuelRun session={session} onExit={onExit} />;
}

// ---------------------------------------------------------------------------
// 创建
// ---------------------------------------------------------------------------

function ClassDuelCreate({ onCreated }: { onCreated: (s: LiveSession) => void }) {
  const { authUser, activeSyllabus, scopedVocab, vocab } = useStore();
  const { scope: dailyScope } = usePracticeScope();
  const uid = authUser?.id ?? '';

  const [title, setTitle] = useState('课堂同题竞速');
  const [format, setFormat] = useState<ClassDuelFormat>('swiss');
  const [rounds, setRounds] = useState('3');
  const [sameSet, setSameSet] = useState(true);
  const [syl, setSyl] = useState<SyllabusId>(activeSyllabus);
  const [scope, setScope] = useState<Scope | null>(null);
  const [preview, setPreview] = useState<DuelPoolPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewErr, setPreviewErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const pickerItems = useMemo(
    () => (syl === activeSyllabus ? scopedVocab : projectItems(vocab, syl)),
    [syl, activeSyllabus, scopedVocab, vocab],
  );
  const pickerPapers = useMemo(
    () => papersFor(syl).filter((p) => pickerItems.some((i) => i.paper === p)),
    [syl, pickerItems],
  );

  // 范围初始化：当前大纲取日常练习范围，其它大纲取全部考卷
  useEffect(() => {
    if (scope || pickerPapers.length === 0) return;
    if (syl === activeSyllabus) setScope(normalizeScope(dailyScope, pickerPapers));
    else setScope(allScope(pickerPapers));
  }, [scope, syl, activeSyllabus, dailyScope, pickerPapers]);

  // 出题池预览（防抖 350ms）
  useEffect(() => {
    if (!scope || !uid) return;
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
            setPreviewErr(cdErrorText(e));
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
  }, [syl, scope, uid]);

  const handleSylChange = (next: SyllabusId) => {
    if (next === syl) return;
    const items = next === activeSyllabus ? scopedVocab : projectItems(vocab, next);
    const ps = papersFor(next).filter((p) => items.some((i) => i.paper === p));
    setSyl(next);
    setScope(ps.length ? normalizeScope(next === activeSyllabus ? dailyScope : allScope(ps), ps) : null);
  };

  const roundsNum = Math.max(1, Math.min(5, Number(rounds) || 3));

  const handleCreate = async () => {
    if (!scope) return;
    setBusy(true);
    setMsg('');
    try {
      const snap = await createClassDuel({
        title: title.trim() || '课堂同题竞速',
        format,
        syllabus: syl,
        scope,
        rounds: roundsNum,
        sameSet,
      });
      const s: LiveSession = {
        id: snap.live_session_id,
        kind: 'classduel',
        class_id: null,
        host_id: snap.host_id,
        title: title.trim() || '课堂同题竞速',
        state: 'running',
        config: {},
        join_code: null,
        created_at: new Date().toISOString(),
        closed_at: null,
      };
      onCreated(s);
    } catch (e) {
      setMsg(cdErrorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <h1>创建课堂活动</h1>
      <p className="muted" style={{ marginTop: 0, lineHeight: 1.7 }}>
        课堂同题竞速：全班在同一个课堂活动里两两对战。每轮每人一场 5 题快问快答；所有对阵同一时间开题。
        题目从所选范围现抽（范围和大纲在创建时固定）。学生端在「加入课堂活动」里点加入后就会出现在候场名单里。
      </p>

      <section className="card duel-panel">
        <h2>1. 基本面</h2>
        <div className="duel-scope-row">
          <label className="duel-scope-label" htmlFor="cd-title">活动标题</label>
          <input
            id="cd-title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={40}
            style={{ flex: '1 1 220px', maxWidth: '22rem' }}
            disabled={busy}
          />
        </div>

        <div className="duel-scope-row" style={{ marginTop: '0.5rem' }}>
          <span className="duel-scope-label">形式</span>
          <div className="duel-chips">
            {FORMATS.map((f) => (
              <button
                key={f}
                type="button"
                className={`duel-chip${format === f ? ' active' : ''}`}
                onClick={() => setFormat(f)}
                disabled={busy}
              >
                {CLASS_DUEL_FORMAT_LABEL[f]}
              </button>
            ))}
          </div>
        </div>
        <p className="muted duel-note">{CLASS_DUEL_FORMAT_HINT[format]}</p>

        {format === 'swiss' && (
          <div className="duel-scope-row" style={{ marginTop: '0.4rem' }}>
            <label className="duel-scope-label" htmlFor="cd-rounds">瑞士轮轮数</label>
            <input
              id="cd-rounds"
              type="number"
              min={1}
              max={5}
              step={1}
              value={rounds}
              onChange={(e) => setRounds(e.target.value)}
              style={{ maxWidth: '6rem' }}
              disabled={busy}
            />
            <span className="muted">1 ~ 5 轮（默认 3 轮）</span>
          </div>
        )}
        {format === 'knockout' && (
          <p className="muted duel-note">淘汰赛最多 8 人；轮数按实际人数自动计算（8 人 3 轮、4 人 2 轮…），需开赛时在候场名单确认。</p>
        )}
        {format === 'roundrobin' && (
          <p className="muted duel-note">单循环轮数按实际人数自动计算：偶数人 N−1 轮，奇数人 N 轮（每人每轮都会出场或轮空）。</p>
        )}

        <div className="duel-scope-row" style={{ marginTop: '0.4rem' }}>
          <span className="duel-scope-label">题目</span>
          <div className="duel-chips">
            <button
              type="button"
              className={`duel-chip${sameSet ? ' active' : ''}`}
              onClick={() => setSameSet(true)}
              disabled={busy}
            >
              同题：本轮所有对阵共用一套
            </button>
            <button
              type="button"
              className={`duel-chip${!sameSet ? ' active' : ''}`}
              onClick={() => setSameSet(false)}
              disabled={busy}
            >
              不同题：每场各自抽题
            </button>
          </div>
        </div>
        <p className="muted duel-note">
          同题适合讲评与公平比较（同一轮每场都是同样的 5 道题，选项顺序各场独立打乱）；
          不同题适合轮次多、防同场同学互相提示。开赛前可再改。
        </p>
      </section>

      <section className="card duel-panel">
        <h2>2. 出题范围</h2>
        <div className="duel-syl">
          <span className="duel-scope-label">大纲：</span>
          <div className="duel-chips">
            {SYLLABUS_IDS.map((s) => (
              <button
                key={s}
                type="button"
                className={`duel-chip${syl === s ? ' active' : ''}`}
                onClick={() => handleSylChange(s)}
                disabled={busy}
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
              setMsg('');
            }}
            disabled={busy}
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
              <span className="duel-ok">
                ✓ 这个范围单场可用 {preview.pool_size} 个术语（选择题池 {preview.spell_pool_size} 个）—— 够开单场；多轮开赛前服务端会再核对一次总题量。
              </span>
            ) : (
              <span className="duel-err">
                ✗ {preview.reason ?? `可用术语不足（选择题至少 ${preview.min_required} 个、默写至少 2 个），请换个范围。`}
              </span>
            )
          ) : null}
        </div>

        <div className="duel-actions">
          <button className="primary" onClick={() => void handleCreate()} disabled={busy || !preview?.enough || !scope}>
            {busy ? '正在创建…' : '创建并进入候场'}
          </button>
          <span className="muted duel-note">创建后学生端就会出现「加入课堂活动」入口。</span>
        </div>
        {msg && (
          <p className="duel-err" role="alert">
            {msg}
          </p>
        )}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 候场 / 进行中 / 轮次结算 / 终局
// ---------------------------------------------------------------------------

function ClassDuelRun({ session, onExit }: { session: LiveSession; onExit: () => void }) {
  const { authUser } = useStore();
  const uid = authUser?.id ?? '';
  const [snap, setSnap] = useState<ClassDuelSnapshot | null>(null);
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const skewRef = useRef(0);
  const stoppedRef = useRef(false);
  const idRef = useRef<string | null>(null);

  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    stoppedRef.current = false;
    idRef.current = null;
    const tick = async () => {
      try {
        if (!idRef.current) {
          idRef.current = await findClassDuelId(session.id);
          if (!idRef.current) {
            if (alive) timer = window.setTimeout(() => void tick(), 1500);
            return;
          }
        }
        const s = await syncClassDuel(idRef.current);
        if (!alive) return;
        skewRef.current = parseServerTime(s.server_now) - Date.now();
        setSnap(s);
        setErr('');
        if (s.status === 'finished') {
          stoppedRef.current = true;
          return;
        }
      } catch (e) {
        if (alive) setErr(cdErrorText(e));
      }
      if (alive && !stoppedRef.current) timer = window.setTimeout(() => void tick(), 1000);
    };
    void tick();
    const clock = window.setInterval(() => setNowMs(Date.now()), 250);
    return () => {
      alive = false;
      if (timer) window.clearTimeout(timer);
      window.clearInterval(clock);
    };
  }, [session.id]);

  const id = idRef.current;

  const run = useCallback(
    async (key: string, fn: (cdId: string) => Promise<ClassDuelSnapshot | void>) => {
      if (!id) return;
      setBusy(key);
      setMsg('');
      try {
        const s = await fn(id);
        if (s) setSnap(s);
        else {
          const fresh = await syncClassDuel(id);
          setSnap(fresh);
        }
        setErr('');
      } catch (e) {
        setMsg(cdErrorText(e));
      } finally {
        setBusy(null);
      }
    },
    [id],
  );

  if (!snap) {
    return (
      <div className="duel-wrap cd-wrap">
        <section className="card cd-head">
          <h1>课堂同题竞速</h1>
          <p className="muted">{err || '正在进入课堂竞速…'}</p>
        </section>
      </div>
    );
  }

  const serverNow = nowMs + skewRef.current;
  const opensInMs = snap.round_opens_at ? Math.max(0, parseServerTime(snap.round_opens_at) - serverNow) : 0;
  const roundName = snap.current_round > 0 ? `第 ${snap.current_round}${snap.rounds_total ? ` / ${snap.rounds_total}` : ''} 轮` : '';
  const canStart =
    snap.status === 'lobby' &&
    snap.joined_count >= 2 &&
    !(snap.format === 'knockout' && snap.joined_count > 8) &&
    snap.pool.ok;
  const est = snap.joined_count >= 2 ? estimateRounds(snap.format, snap.joined_count, snap.rounds_total ?? 3) : 0;

  const handleStart = () => void run('start', (cdId) => startClassDuel(cdId));
  const handleNext = () => void run('next', (cdId) => nextClassDuelRound(cdId));
  const handleEnd = () => {
    if (!window.confirm('结束本场竞速？结束后会按当前成绩生成最终排名，不能再开下一轮。')) return;
    void run('end', (cdId) => endClassDuel(cdId));
  };
  const handleRemove = (userId: string) => void run(`rm-${userId}`, (cdId) => removeClassDuelPlayer(cdId, userId));
  const handleConfig = (patch: { format?: ClassDuelFormat; rounds?: number; sameSet?: boolean }) =>
    void run('cfg', async (cdId) => {
      await configureClassDuel(cdId, patch);
      return syncClassDuel(cdId);
    });
  const handleClose = () => {
    if (!window.confirm('关闭课堂活动？关闭后学生端不再显示这一场，已结束的排名仍保留在数据里。')) return;
    onExit();
  };

  return (
    <div className="duel-wrap cd-wrap">
      <section className="card cd-head">
        <div className="cd-headrow">
          <h1>{session.title || '课堂同题竞速'}</h1>
          <span className="badge">{CLASS_DUEL_FORMAT_LABEL[snap.format]}</span>
          {snap.rounds_total ? <span className="badge">共 {snap.rounds_total} 轮</span> : null}
          <span className="badge">{snap.same_set ? '同题' : '不同题'}</span>
          {snap.status === 'lobby' && <span className="badge">候场中</span>}
          {snap.status === 'running' && <span className="badge success">{roundName} · 进行中</span>}
          {snap.status === 'round_over' && <span className="badge warn">{roundName} · 已结算</span>}
          {snap.status === 'finished' && <span className="badge">已结束</span>}
          <span className="spacer" />
          <button className="ghost" onClick={handleClose} disabled={busy !== null}>
            关闭课堂活动
          </button>
        </div>
        {err && (
          <p className="duel-err" role="alert">
            {err}
          </p>
        )}
        {msg && (
          <p className="duel-err" role="alert">
            {msg}
          </p>
        )}
      </section>

      {/* ------------------------------- 候场 ------------------------------- */}
      {snap.status === 'lobby' && (
        <>
          <section className="card duel-panel">
            <h2>候场名单 · {snap.joined_count} 人</h2>
            {snap.roster.length === 0 ? (
              <p className="muted">
                还没有同学加入。请让同学在「加入课堂活动」页面点「加入课堂活动」，加入后就会出现在这里（你也可以先替同学点到场）。
              </p>
            ) : (
              <div className="cd-roster">
                {snap.roster.map((r) => (
                  <span key={r.user_id} className="cd-rosterchip">
                    {r.name}
                    <button
                      type="button"
                      className="cd-rosterx"
                      title="移出候场名单"
                      aria-label={`把 ${r.name} 移出候场名单`}
                      onClick={() => handleRemove(r.user_id)}
                      disabled={busy !== null}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
            <p className="muted duel-note">
              开赛时把此刻已加入的同学排进对阵（之后新增的加入不会进入本场）。至少需要 2 名同学。
            </p>
            {snap.joined_count >= 2 && est > 0 && (
              <p className="cd-previewline">
                按当前 {snap.joined_count} 人：{CLASS_DUEL_FORMAT_LABEL[snap.format]} 共 <b>{est}</b> 轮。
              </p>
            )}
            {snap.format === 'knockout' && snap.joined_count > 8 && (
              <p className="duel-err">淘汰赛最多 8 人（当前 {snap.joined_count} 人）：请改形式，或移除部分同学。</p>
            )}
          </section>

          <section className="card duel-panel">
            <h2>本场设置（开赛前可改）</h2>
            <div className="duel-scope-row">
              <span className="duel-scope-label">形式</span>
              <div className="duel-chips">
                {FORMATS.map((f) => (
                  <button
                    key={f}
                    type="button"
                    className={`duel-chip${snap.format === f ? ' active' : ''}`}
                    onClick={() => handleConfig({ format: f })}
                    disabled={busy !== null}
                  >
                    {CLASS_DUEL_FORMAT_LABEL[f]}
                  </button>
                ))}
              </div>
            </div>
            <p className="muted duel-note">{CLASS_DUEL_FORMAT_HINT[snap.format]}</p>
            {snap.format === 'swiss' && (
              <div className="duel-scope-row" style={{ marginTop: '0.35rem' }}>
                <label className="duel-scope-label" htmlFor="cd-run-rounds">瑞士轮轮数</label>
                <input
                  id="cd-run-rounds"
                  type="number"
                  min={1}
                  max={5}
                  step={1}
                  defaultValue={snap.rounds_total ?? 3}
                  key={`rounds-${snap.rounds_total ?? 3}`}
                  onBlur={(e) => {
                    const n = Math.max(1, Math.min(5, Number(e.target.value) || 3));
                    if (n !== (snap.rounds_total ?? 3)) handleConfig({ rounds: n });
                  }}
                  disabled={busy !== null}
                  style={{ maxWidth: '6rem' }}
                />
                <span className="muted">1 ~ 5 轮</span>
              </div>
            )}
            <div className="duel-scope-row" style={{ marginTop: '0.35rem' }}>
              <span className="duel-scope-label">题目</span>
              <div className="duel-chips">
                <button
                  type="button"
                  className={`duel-chip${snap.same_set ? ' active' : ''}`}
                  onClick={() => handleConfig({ sameSet: true })}
                  disabled={busy !== null}
                >
                  同题：本轮所有对阵共用一套
                </button>
                <button
                  type="button"
                  className={`duel-chip${!snap.same_set ? ' active' : ''}`}
                  onClick={() => handleConfig({ sameSet: false })}
                  disabled={busy !== null}
                >
                  不同题：每场各自抽题
                </button>
              </div>
            </div>
            <p className="muted duel-note">
              出题范围已固定：{snap.syllabus}。题库状态：
              {snap.pool.ok ? (
                <span className="duel-ok">
                  ✓ 足够（选择题池 {snap.pool.have_choice}、默写题池 {snap.pool.have_dict}）
                </span>
              ) : (
                <span className="duel-err">
                  ✗ 不够（需选择题 {snap.pool.need_choice}、默写题 {snap.pool.need_dict}；现有 {snap.pool.have_choice} / {snap.pool.have_dict}）—— 请回学生端换范围重开，或减少轮数。
                </span>
              )}
            </p>
            <div className="duel-actions">
              <button className="primary" onClick={handleStart} disabled={busy !== null || !canStart}>
                {busy === 'start' ? '正在开赛…' : '开赛'}
              </button>
              <span className="muted duel-note">
                开赛后 5 秒发第 1 轮题目；每一轮的本轮对阵自动排好，不需要你手动分组。
              </span>
            </div>
          </section>
        </>
      )}

      {/* ------------------------------ 进行中 ------------------------------ */}
      {snap.status === 'running' && (
        <>
          <section className="card duel-panel cd-livehead">
            <div className="cd-livehead-row">
              <h2>{roundName}</h2>
              {opensInMs > 0 ? (
                <span className="badge warn">发题倒计时 {Math.ceil(opensInMs / 1000)} 秒</span>
              ) : (
                <span className="badge success">本轮进行中</span>
              )}
              <span className="spacer" />
              <span className="muted">已加入 {snap.total_players} 人 · 在场 {snap.active_players} 人</span>
            </div>
            {opensInMs > 0 ? (
              <p className="muted duel-note">倒计时结束后所有对阵会同时开题，每题约 20–30 秒；到点自动揭晓并结算。</p>
            ) : (
              <p className="muted duel-note">
                各位同学正在各自的场次作答；同一场 5 题答完（或时间到）后自动出结果。本轮全部场次结束后会自动进入「本轮结算」。
              </p>
            )}
          </section>

          {snap.matches.length > 0 && (
            <section className="card duel-panel cd-board">
              <h3>本轮对阵</h3>
              <ClassDuelMatches snap={snap} />
            </section>
          )}

          <section className="card duel-panel cd-board">
            <h3>积分排行</h3>
            <ClassDuelStandings standings={snap.standings} meId={uid} format={snap.format} />
          </section>

          <div className="duel-actions duel-actions-center">
            <button className="ghost" onClick={handleEnd} disabled={busy !== null}>
              {busy === 'end' ? '正在结束…' : '提前结束活动'}
            </button>
          </div>
        </>
      )}

      {/* ---------------------------- 轮次结算 / 终局 ---------------------------- */}
      {(snap.status === 'round_over' || snap.status === 'finished') && (
        <>
          <section className="card duel-panel cd-livehead">
            <div className="cd-livehead-row">
              <h2>
                {snap.status === 'round_over' ? `${roundName} 结束` : '本场竞速结束'}
              </h2>
              <span className="spacer" />
              {snap.status === 'round_over' && (
                <span className="muted">可以看讲评，再开始下一轮。</span>
              )}
            </div>
          </section>

          {snap.matches.length > 0 && (
            <section className="card duel-panel cd-board">
              <h3>{snap.status === 'round_over' ? '本轮对阵结果' : '最后一轮对阵'}</h3>
              <ClassDuelMatches snap={snap} />
            </section>
          )}

          <section className="card duel-panel cd-board">
            <h3>{snap.status === 'finished' ? '最终排名' : '当前排名'}</h3>
            <ClassDuelStandings standings={snap.standings} meId={uid} format={snap.format} />
          </section>

          {snap.review && (
            <section className="card duel-panel cd-board">
              <h3>
                讲评 · 第 {snap.review.round_no} 轮每场每题的正确答案与作答
              </h3>
              <ClassDuelReviewPanel review={snap.review} />
            </section>
          )}

          {snap.status === 'round_over' && (
            <div className="duel-actions duel-actions-center">
              <button className="primary" onClick={handleNext} disabled={busy !== null}>
                {busy === 'next' ? '正在排下一轮…' : `开始第 ${snap.current_round + 1} 轮`}
              </button>
              <button className="ghost" onClick={handleEnd} disabled={busy !== null}>
                {busy === 'end' ? '正在结束…' : '结束活动，按当前成绩定名次'}
              </button>
            </div>
          )}

          {snap.status === 'round_over' && (
            <p className="muted duel-note center cd-nextnote">
              开始下一轮后会重新排对阵（同分相遇 / 同积分对手不重复）；5 秒后发题。
            </p>
          )}

          {snap.status === 'finished' && (
            <>
              <div className="duel-actions duel-actions-center">
                <button className="primary" onClick={handleClose} disabled={busy !== null}>
                  关闭课堂活动
                </button>
              </div>
              <p className="muted duel-note center cd-nextnote">
                关闭后学生端不再显示这一场；本轮讲评（教师端）仍可在此页查看，直到关闭。
              </p>
            </>
          )}
        </>
      )}
    </div>
  );
}

import { useCallback, useEffect, useMemo, useState } from 'react';
import { supabase } from '../lib/supabase';
import {
  listClassesWithMb,
  listGrouperRuns,
  listQuizzes,
  listStaffIds,
  listSubmissionsByUser,
  listAnswerEvents,
  type ClassMbRow,
  type GrouperRunRow,
} from '../lib/cloud';
import type { Quiz, QuizSubmission } from '../lib/types';
import { totalPoints } from '../lib/quiz';
import { bandLinear, buildRows, gradeOf } from '../lib/score';
import { maskEmail } from '../lib/shuffle';
import { SYLLABUS_LABELS } from '../lib/syllabus';
import {
  exportStudentScoresXlsx,
  filterByScope,
  type AnswerEvent,
  type ExportDetail,
  type ExportRecord,
  type ExportScope,
} from '../lib/studentScoreExport';
import { printStudentScoresPdf } from '../lib/studentScorePdf';

// 学生成绩查询：按学生账户汇总「作业 / 测验 / 考试（组卷）」的历史分数。
//
// 数据来源（三处，口径各不相同，不能混算）：
//   · 作业 / 测验 —— `quizzes` + `quiz_submissions`，满分 = 试题快照的评分点数之和
//     （`totalPoints()`，与成绩页同源）；得分取 `grading.final_score`（含迟交罚分、
//     订正加分、加分卡加成），没有结算时才退回 `score`。
//   · 考试（组卷）—— `grouper_runs.scores` 内嵌数组，按 `account:<user_id>` 找本人那行；
//     折百分用该卷的分数线（`bandLinear`），没设分数线时按 原始分/满分 直算。
//
// 只列「已交卷 / 已录分」的记录：测验没有布置对象，无法区分「没交」与「没被布置」，
// 所以不生成「未交」行；试卷成绩里本人那行 raw 为空时也不列 —— 那既可能是缺考、
// 也可能只是这个人不在该次名单里（组卷会按当前名单补空行），无法区分。

type RecordKind = 'homework' | 'quiz' | 'paper';

interface StudentRow {
  user_id: string;
  email: string;
  name: string;
  classId: string | null;
}

interface ScoreRecord extends ExportRecord {
  score: number | null;     // 表格展示用：最终结算分（= final）
}

const KIND_LABEL: Record<RecordKind, string> = {
  homework: '作业',
  quiz: '测验',
  paper: '考试',
};

const KIND_FILTERS: { key: 'all' | RecordKind; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'homework', label: '作业' },
  { key: 'quiz', label: '测验' },
  { key: 'paper', label: '考试' },
];

const modeLabel = (r: Pick<GrouperRunRow, 'mode' | 'template_label'>) =>
  r.mode === 'template'
    ? (r.template_label ?? '真题模板')
    : (r.template_label ?? (r.mode === 'single' ? '单题布置' : '目标凑分'));

const dayOf = (iso: string | null): string => (iso ? iso.slice(0, 10) : '—');

export default function StudentScorePanel() {
  const [students, setStudents] = useState<StudentRow[]>([]);
  const [classes, setClasses] = useState<ClassMbRow[]>([]);
  const [quizzes, setQuizzes] = useState<Quiz[]>([]);
  const [runs, setRuns] = useState<GrouperRunRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string>('');
  const [subs, setSubs] = useState<QuizSubmission[]>([]);
  const [answerEvents, setAnswerEvents] = useState<Record<string, AnswerEvent[]>>({});
  const [subsLoading, setSubsLoading] = useState(false);
  const [subsError, setSubsError] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | RecordKind>('all');
  const [exportScope, setExportScope] = useState<ExportScope>('all');
  const [exportDetail, setExportDetail] = useState<ExportDetail>('score');
  const [exportOrientation, setExportOrientation] = useState<'portrait' | 'landscape'>('portrait');
  const [exportMsg, setExportMsg] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      // 名单：student_data 里排除教职工（teacher / developer），与打卡核验、分班同一口径
      const staffIds = new Set(await listStaffIds().catch(() => [] as string[]));
      const { data, error: stuErr } = await supabase
        .from('student_data')
        .select('user_id, email, data, class_id')
        .order('email', { ascending: true });
      if (stuErr) throw stuErr;
      const list = ((data ?? []) as { user_id: string; email: string; data: { name?: string } | null; class_id: string | null }[])
        .filter((r) => !staffIds.has(r.user_id))
        .map((r) => ({
          user_id: r.user_id,
          email: r.email,
          name: r.data?.name ?? '',
          classId: r.class_id ?? null,
        }))
        .sort((a, b) => (a.name || a.email).localeCompare(b.name || b.email, 'zh'));

      const [cls, quizList, runList] = await Promise.all([
        listClassesWithMb().catch(() => [] as ClassMbRow[]),
        listQuizzes(),
        listGrouperRuns(),
      ]);

      setStudents(list);
      setClasses(cls);
      setQuizzes(quizList);
      setRuns(runList);
    } catch (e) {
      setError((e as Error).message || '加载成绩数据失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // 换人时只拉这个人的交卷记录，避免把全校答卷都读到浏览器里
  useEffect(() => {
    let cancelled = false;
    if (!selectedId) {
      setSubs([]);
      setSubsError('');
      setAnswerEvents({});
      return;
    }
    setSubsLoading(true);
    setSubsError('');
    setSubs([]);
    setAnswerEvents({});
    listSubmissionsByUser(selectedId)
      .then(async (rows) => {
        if (cancelled) return;
        setSubs(rows);
        // 逐题事件只有「旧版格式的答卷」用得上（题目快照被重建过时靠它还原明细）。
        // 每份答卷单独取「交卷前后几分钟」的窗口：整段范围一次取会被 2000 条上限截断。
        const dated = rows
          .filter((s) => s.submitted_at)
          .map((s) => ({ submissionId: s.id, date: s.submitted_at }));
        if (dated.length === 0) return;
        try {
          const perRecord = await Promise.all(
            dated.map(async (d) => {
              const t = new Date(d.date as string).getTime();
              if (Number.isNaN(t)) return [];
              const evs = await listAnswerEvents(
                selectedId,
                new Date(t - 180000).toISOString(),
                new Date(t + 15000).toISOString(),
              );
              return evs.map((e) => ({
                itemId: e.item_id,
                mode: e.mode,
                correct: e.correct,
                answeredAt: e.answered_at,
                submissionId: d.submissionId,
                date: d.date,
              }));
            }),
          );
          if (cancelled) return;
          const flat = perRecord.flat();
          const bySub: Record<string, AnswerEvent[]> = {};
          for (const e of flat) {
            const { submissionId, itemId, mode, correct, answeredAt } = e;
            (bySub[submissionId] ??= []).push({ itemId, mode, correct, answeredAt });
          }
          setAnswerEvents(bySub);
        } catch {
          if (!cancelled) setAnswerEvents({});
        }
      })
      .catch((e: Error) => {
        if (!cancelled) setSubsError(e.message || '读取交卷记录失败');
      })
      .finally(() => {
        if (!cancelled) setSubsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  const filteredStudents = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return students;
    return students.filter(
      (s) => s.name.toLowerCase().includes(q) || s.email.toLowerCase().includes(q),
    );
  }, [students, query]);

  const selected = students.find((s) => s.user_id === selectedId) ?? null;
  const classNameById = useMemo(
    () => new Map(classes.map((c) => [c.id, c.name])),
    [classes],
  );

  const records = useMemo<ScoreRecord[]>(() => {
    if (!selected) return [];
    const out: ScoreRecord[] = [];
    const quizMap = new Map(quizzes.map((q) => [q.id, q]));

    for (const sub of subs) {
      const quiz = quizMap.get(sub.quiz_id);
      if (!quiz) continue; // 卷子已删（交卷会级联删，正常不会出现）
      const full = totalPoints(quiz.questions);
      const g = sub.grading;
      const original = sub.score;
      const final = g?.final_score ?? sub.score;
      const penalty = g?.penalty ?? 0;
      const bonus = g?.bonus ?? 0;
      const cardBonus = g && 'card_bonus' in g ? (g.card_bonus ?? 0) : 0;
      const notes: string[] = [];
      if (g?.late_days != null && g.late_days > 0) notes.push(`迟交 ${g.late_days} 天`);
      if (penalty) notes.push(`罚分 −${penalty}`);
      if (bonus) notes.push(`订正 +${bonus}`);
      if (g && 'card_bonus' in g) notes.push(`加分卡 +${cardBonus}`);
      if (sub.correction) notes.push('已订正');
      out.push({
        key: `quiz:${sub.id}`,
        kind: quiz.kind,
        title: quiz.title,
        date: sub.submitted_at ?? sub.started_at,
        score: final,
        original,
        penalty,
        bonus,
        cardBonus,
        final,
        full,
        percent: full > 0 ? Math.min(100, Math.round((final / full) * 100)) : null,
        grade: null,
        note: notes.join(' · '),
        syllabus: quiz.syllabus ?? null,
        submissionId: sub.id,
      });
    }

    const accountKey = `account:${selected.user_id}`;
    for (const run of runs) {
      const entry = (run.scores ?? []).find((s) => s.key === accountKey);
      // 只列已录分的那次：组卷的成绩数组会按「当前学生名单」补空行，
      // 未录分的行既可能是缺考、也可能只是这个学生不在该次名单里，无法区分。
      if (!entry || entry.raw == null) continue;
      const raw = entry.raw;
      let percent: number | null = null;
      let grade: string | null = null;
      if (run.full_raw > 0) {
        if (run.thresholds) {
          const conv = bandLinear(raw, run.full_raw, buildRows(run.thresholds, run.full_raw, run.a_star));
          percent = conv == null ? null : Math.round(conv);
          grade = gradeOf(raw, run.thresholds, run.a_star);
        } else {
          percent = Math.round((raw / run.full_raw) * 100);
        }
      }
      out.push({
        key: `run:${run.id}`,
        kind: 'paper',
        title: run.title,
        date: run.created_at,
        score: raw,
        original: raw,
        penalty: 0,
        bonus: 0,
        cardBonus: 0,
        final: raw,
        full: run.full_raw,
        percent,
        grade,
        note: `${modeLabel(run)} · P${run.paper}`,
        syllabus: run.syllabus,
      });
    }

    out.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
    return out;
  }, [selected, subs, quizzes, runs]);

  const shown = useMemo(
    () => (kindFilter === 'all' ? records : records.filter((r) => r.kind === kindFilter)),
    [records, kindFilter],
  );

  const counts = useMemo(() => {
    const c: Record<RecordKind, number> = { homework: 0, quiz: 0, paper: 0 };
    for (const r of records) c[r.kind] += 1;
    return c;
  }, [records]);

  const avgPercent = useMemo(() => {
    const list = records.filter((r) => r.percent != null);
    if (list.length === 0) return null;
    return Math.round(list.reduce((sum, r) => sum + (r.percent as number), 0) / list.length);
  }, [records]);

  const scopedCount = useMemo(() => filterByScope(records, exportScope).length, [records, exportScope]);

  const doExportPdf = () => {
    if (!selected) return;
    if (scopedCount === 0) {
      setExportMsg('所选范围内没有可导出的记录。');
      return;
    }
    try {
      const res = printStudentScoresPdf({
        studentName: selected.name,
        email: selected.email,
        className: selected.classId ? (classNameById.get(selected.classId) ?? '') : '',
        records,
        quizzes,
        subs,
        scope: exportScope,
        detail: exportDetail,
        orientation: exportOrientation,
        answerEvents,
      });
      setExportMsg(
        `已打开 PDF 打印视图（${res.records} 条记录${res.details ? `、${res.details} 条逐题明细` : ''}），请在打印窗口选择「另存为 PDF」。`,
      );
    } catch (e) {
      setExportMsg(`导出失败：${(e as Error).message || '未知错误'}`);
    }
  };

  const doExportXlsx = () => {
    if (!selected) return;
    if (scopedCount === 0) {
      setExportMsg('所选范围内没有可导出的记录。');
      return;
    }
    try {
      const res = exportStudentScoresXlsx({
        studentName: selected.name,
        email: selected.email,
        records,
        quizzes,
        subs,
        scope: exportScope,
        detail: exportDetail,
        answerEvents,
      });
      setExportMsg(
        `已导出 ${res.records} 条分数记录${res.details ? `、${res.details} 条逐题明细` : ''}。`,
      );
    } catch (e) {
      setExportMsg(`导出失败：${(e as Error).message || '未知错误'}`);
    }
  };

  return (
    <div>
      <div className="card" style={{ marginBottom: '0.8rem' }}>
        <div className="row" style={{ alignItems: 'center' }}>
          <h3 style={{ margin: 0 }}>学生成绩查询</h3>
          <span className="spacer" />
          <button className="ghost" onClick={load} disabled={loading}>
            {loading ? '加载中…' : '刷新'}
          </button>
        </div>
        <p className="muted" style={{ marginTop: '0.4rem' }}>
          按学生账户汇总已交卷的作业 / 测验与已录分的考试（组卷）成绩；只读，不影响任何分数。
        </p>
        <div className="row" style={{ marginTop: '0.4rem', alignItems: 'center' }}>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="输入姓名或邮箱筛选…"
            style={{ maxWidth: '22rem' }}
          />
          <span className="muted" style={{ fontSize: '0.8rem' }}>
            {filteredStudents.length} / {students.length} 个学生账号
          </span>
        </div>
        <div
          className="tag-filter"
          style={{ marginTop: '0.5rem', maxHeight: '9.5rem', overflowY: 'auto' }}
        >
          {filteredStudents.map((s) => (
            <button
              key={s.user_id}
              className={s.user_id === selectedId ? 'active' : ''}
              onClick={() => {
                setSelectedId(s.user_id);
                setKindFilter('all');
                setExportMsg('');
              }}
            >
              {s.name || '（未填姓名）'} · {maskEmail(s.email)}
            </button>
          ))}
          {filteredStudents.length === 0 && (
            <span className="muted" style={{ fontSize: '0.85rem' }}>没有匹配的学生账号。</span>
          )}
        </div>
      </div>

      {error && (
        <div className="card" style={{ marginBottom: '0.8rem', background: 'var(--warn-bg)', borderColor: 'var(--warn)' }}>
          读取成绩数据失败：{error}
        </div>
      )}

      {!selected && (
        <div className="card">
          <div className="empty-state">
            <p className="muted">
              {loading ? '正在加载学生名单…' : '在上方选择一个学生账号，查看其过往成绩记录。'}
            </p>
          </div>
        </div>
      )}

      {selected && (
        <>
          <div className="card" style={{ marginBottom: '0.8rem' }}>
            <div className="row" style={{ alignItems: 'baseline', flexWrap: 'wrap' }}>
              <h3 style={{ margin: 0 }}>{selected.name || '（未填姓名）'}</h3>
              <span className="muted">{maskEmail(selected.email)}</span>
              <span className="muted">·</span>
              <span className="muted">
                {selected.classId ? (classNameById.get(selected.classId) ?? '班级已不存在') : '未分班'}
              </span>
            </div>
            <div className="grid cols-4" style={{ marginTop: '0.6rem' }}>
              <div className="stat"><span className="num">{counts.homework}</span><span className="label">作业</span></div>
              <div className="stat"><span className="num">{counts.quiz}</span><span className="label">测验</span></div>
              <div className="stat"><span className="num">{counts.paper}</span><span className="label">考试</span></div>
              <div className="stat">
                <span className="num">{avgPercent == null ? '—' : `${avgPercent}%`}</span>
                <span className="label">平均折算分</span>
              </div>
            </div>
            <div className="tag-filter" style={{ marginTop: '0.6rem' }}>
              {KIND_FILTERS.map((f) => (
                <button
                  key={f.key}
                  className={kindFilter === f.key ? 'active' : ''}
                  onClick={() => setKindFilter(f.key)}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          <div className="card" style={{ marginBottom: '0.8rem' }}>
            <div className="row" style={{ alignItems: 'center' }}>
              <h3 style={{ margin: 0 }}>导出成绩单</h3>
              <span className="spacer" />
              {exportMsg && <span className="muted" style={{ fontSize: '0.8rem' }}>{exportMsg}</span>}
            </div>
            <div className="tag-filter" style={{ marginTop: '0.5rem' }}>
              <span className="muted" style={{ fontSize: '0.85rem', alignSelf: 'center' }}>范围：</span>
              {KIND_FILTERS.map((f) => (
                <button
                  key={f.key}
                  className={exportScope === f.key ? 'active' : ''}
                  onClick={() => {
                    setExportScope(f.key);
                    setExportMsg('');
                  }}
                >
                  {f.key === 'all' ? '全部' : `仅${f.label}`}
                </button>
              ))}
            </div>
            {exportScope !== 'paper' && (
              <div className="tag-filter" style={{ marginTop: '0.4rem' }}>
                <span className="muted" style={{ fontSize: '0.85rem', alignSelf: 'center' }}>内容：</span>
                <button
                  className={exportDetail === 'score' ? 'active' : ''}
                  onClick={() => {
                    setExportDetail('score');
                    setExportMsg('');
                  }}
                >
                  仅分数记录
                </button>
                <button
                  className={exportDetail === 'detail' ? 'active' : ''}
                  onClick={() => {
                    setExportDetail('detail');
                    setExportMsg('');
                  }}
                >
                  分数 + 逐题明细
                </button>
              </div>
            )}
            <div className="tag-filter" style={{ marginTop: '0.4rem' }}>
              <span className="muted" style={{ fontSize: '0.85rem', alignSelf: 'center' }}>PDF 纸张：</span>
              <button
                className={exportOrientation === 'portrait' ? 'active' : ''}
                onClick={() => {
                  setExportOrientation('portrait');
                  setExportMsg('');
                }}
              >
                纵向
              </button>
              <button
                className={exportOrientation === 'landscape' ? 'active' : ''}
                onClick={() => {
                  setExportOrientation('landscape');
                  setExportMsg('');
                }}
              >
                横向
              </button>
            </div>
            <div className="row" style={{ marginTop: '0.6rem', alignItems: 'center', flexWrap: 'wrap' }}>
              <button className="primary" onClick={doExportPdf} disabled={scopedCount === 0}>
                导出 PDF（{scopedCount} 条）
              </button>
              <button onClick={doExportXlsx} disabled={scopedCount === 0}>
                导出 Excel
              </button>
              <span className="muted" style={{ fontSize: '0.8rem' }}>
                {exportScope === 'paper'
                  ? '考试没有逐题作答数据，只能导出分数记录。'
                  : exportDetail === 'detail'
                    ? '每份作业 / 测验独立成页，并附逐题明细（题干、原始答案、正确答案、对错；不看订正）。'
                    : '分数记录含原始分、迟交罚分、订正加分、加分卡加分与最终结算分（不换页）。'}
              </span>
            </div>
            <p className="muted" style={{ fontSize: '0.8rem', margin: '0.45rem 0 0' }}>
              PDF 走浏览器打印：打开后把打印目标改成「另存为 PDF」即可。导出范围与表格当前筛选无关；
              等第一列中，考试按该次分数线，作业 / 测验按百分比换算（90/80/70/60/50/40 → A*/A/B/C/D/E，其余 U，导出时补算）。
              横向只影响 PDF；Excel 另附「说明」表写清各列口径。
            </p>
          </div>

          {subsError && (
            <div className="card" style={{ marginBottom: '0.8rem', background: 'var(--warn-bg)', borderColor: 'var(--warn)' }}>
              读取交卷记录失败：{subsError}
            </div>
          )}

          {subsLoading && (
            <div className="card"><div className="empty-state"><p className="muted">正在读取交卷记录…</p></div></div>
          )}

          {!subsLoading && !subsError && shown.length === 0 && (
            <div className="card">
              <div className="empty-state">
                <p className="muted">
                  {records.length === 0
                    ? '这个账号还没有已交卷的作业 / 测验，也没有已录分的考试。'
                    : '当前筛选下没有记录。'}
                </p>
              </div>
            </div>
          )}

          {!subsLoading && shown.length > 0 && (
            <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
              <table className="check-table">
                <thead>
                  <tr>
                    <th>日期</th>
                    <th>类型</th>
                    <th>标题</th>
                    <th>得分</th>
                    <th>满分</th>
                    <th>百分比</th>
                    <th>说明</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((r) => (
                    <tr key={r.key}>
                      <td className="muted" style={{ fontSize: '0.8rem' }}>{dayOf(r.date)}</td>
                      <td>
                        <span
                          className={
                            'badge ' +
                            (r.kind === 'paper' ? 'review' : r.kind === 'quiz' ? 'todo' : 'mastered')
                          }
                        >
                          {KIND_LABEL[r.kind]}
                        </span>
                      </td>
                      <td>
                        {r.title}
                        {r.syllabus && (
                          <span className="muted" style={{ fontSize: '0.75rem', marginLeft: '0.35rem' }}>
                            {SYLLABUS_LABELS[r.syllabus] ?? r.syllabus}
                          </span>
                        )}
                      </td>
                      <td>
                        {r.score ?? '—'}
                        {r.grade && (
                          <span className="muted" style={{ fontSize: '0.75rem', marginLeft: '0.3rem' }}>
                            {r.grade}
                          </span>
                        )}
                      </td>
                      <td className="muted">{r.full || '—'}</td>
                      <td>{r.percent == null ? '—' : `${r.percent}%`}</td>
                      <td className="muted" style={{ fontSize: '0.8rem' }}>{r.note || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <p className="muted" style={{ margin: '0.6rem 0 0', fontSize: '0.8rem' }}>
            作业 / 测验的百分比按试题评分点数折算；考试按当次分数线折算（未设分数线时按满分直算）。
            日期取交卷时间，考试取组卷创建日期（组卷没有单独的考试日期字段）。
            只列已交卷的作业 / 测验与已录分的考试；删除过的卷子不在记录里。
          </p>
        </>
      )}
    </div>
  );
}

// 教师后台「内容管理 → 数据题」：自动候选预览 / 定稿编辑（兜底 + 定稿）。
//
// 数据挂在词条 VocabItem.statQuestions 上，随「发布词库」同步给学生：
//   · undefined = 自动推导（deriveStatQuestions，白名单 unit 内的词条）
//   · 数组 = 教师定稿（空数组 = 该词条不出数据题）
// 9699 基础词条直接 replaceVocab；0495 继承词条写覆盖层（saveOverride）。
import { useMemo, useState } from 'react';
import { useStore } from '../lib/store';
import type { StatQuestion, VocabItem } from '../lib/types';
import { STAT_UNIT, resolveStatQuestions, deriveStatQuestions, ensureDistractors } from '../lib/statQuestions';
import { DEFAULT_SYLLABUS, SYLLABUS_LABELS } from '../lib/syllabus';

interface EditQ {
  id: string;
  stem: string;
  context: string;
  answers: string;      // 每空一行
  accepted: string;     // 每空一行，用 | 分隔可接受写法
  distractors: string;  // 每行一个干扰元组，各空用 ; 分隔
  explanation: string;
}

function toEdit(q: StatQuestion): EditQ {
  return {
    id: q.id,
    stem: q.stem,
    context: q.context ?? '',
    answers: (q.answers ?? []).join('\n'),
    accepted: (q.accepted ?? []).map((row) => (row ?? []).join(' | ')).join('\n'),
    distractors: (q.distractors ?? []).map((t) => t.join(' ; ')).join('\n'),
    explanation: q.explanation ?? '',
  };
}

function parseEdit(e: EditQ): StatQuestion | null {
  const answers = e.answers.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!e.stem.trim() || answers.length === 0) return null;
  const acceptedLines = e.accepted.split(/\r?\n/);
  const accepted: string[][] = [];
  for (let i = 0; i < answers.length; i++) {
    const row = (acceptedLines[i] ?? '').split(/[|｜]/).map((s) => s.trim()).filter(Boolean);
    accepted.push(row);
  }
  const hasAccepted = accepted.some((row) => row.length > 0);
  const distractors = e.distractors.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    .map((line) => line.split(/[;；]/).map((s) => s.trim()).filter(Boolean))
    .filter((t) => t.length === answers.length);
  return {
    id: e.id,
    stem: e.stem.trim(),
    context: e.context.trim() || undefined,
    answers,
    accepted: hasAccepted ? accepted : undefined,
    distractors: distractors.length ? distractors : undefined,
    explanation: e.explanation.trim() || undefined,
    auto: false,
  };
}

export default function StatQuestionEditor() {
  const { vocab, scopedVocab, replaceVocab, saveOverride, activeSyllabus } = useStore();
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editQs, setEditQs] = useState<EditQ[]>([]);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const isInherited = (item: VocabItem) =>
    activeSyllabus !== DEFAULT_SYLLABUS && item.syllabus !== activeSyllabus;

  const list = useMemo(() => {
    const q = search.trim().toLowerCase();
    return scopedVocab.filter((i) => {
      if (!q) return true;
      return i.term.toLowerCase().includes(q) || (i.chinese ?? '').toLowerCase().includes(q)
        || (i.definition ?? '').toLowerCase().includes(q);
    });
  }, [scopedVocab, search]);

  const selected = selectedId ? scopedVocab.find((i) => i.id === selectedId) ?? null : null;
  const autoQs = useMemo(() => (selected ? deriveStatQuestions(selected) : []), [selected]);
  const isAuto = selected ? selected.statQuestions === undefined : true;
  const resolved = selected ? resolveStatQuestions(selected) : [];

  // 只读清单：Statistics 里没有可用数据题的条目
  const missing = useMemo(
    () => scopedVocab.filter((i) => i.theory === 'Statistics' && resolveStatQuestions(i).length === 0),
    [scopedVocab],
  );

  const select = (item: VocabItem) => {
    setSelectedId(item.id);
    setMsg('');
    setErr('');
    setEditQs(resolveStatQuestions(item).map(toEdit));
  };

  const setQ = (idx: number, patch: Partial<EditQ>) => {
    setEditQs((prev) => prev.map((q, i) => (i === idx ? { ...q, ...patch } : q)));
  };

  const addQ = () => {
    if (!selected) return;
    setEditQs((prev) => [...prev, {
      id: `sq_${selected.id}_${Date.now().toString(36)}`,
      stem: `According to ${selected.term}: `,
      context: '',
      answers: '',
      accepted: '',
      distractors: '',
      explanation: '',
    }]);
  };

  const resetAuto = () => {
    if (!selected) return;
    setEditQs(deriveStatQuestions(selected).map(toEdit));
    setMsg('已载入自动候选（尚未保存）');
  };

  const persist = async (item: VocabItem, statQuestions: StatQuestion[] | undefined, note: string) => {
    if (isInherited(item)) {
      await saveOverride(item.id, 'edit', { statQuestions });
      setMsg(`${note}（已在「${SYLLABUS_LABELS[activeSyllabus]}」下单独保存，未改动 9699 原词条）`);
    } else {
      replaceVocab(vocab.map((i) => (i.id === item.id ? { ...i, statQuestions } : i)));
      setMsg(`${note}；发布词库后生效`);
    }
  };

  const save = async () => {
    if (!selected) return;
    setErr('');
    const out: StatQuestion[] = [];
    for (let i = 0; i < editQs.length; i++) {
      const q = parseEdit(editQs[i]);
      if (!q) {
        setErr(`第 ${i + 1} 条：题干和答案（至少一空）不能为空`);
        return;
      }
      if (q.answers.length > 0 && !/\{\{\d+\}\}/.test(q.stem)) {
        setErr(`第 ${i + 1} 条：题干缺少 {{1}} 这样的占位符`);
        return;
      }
      out.push(q);
    }
    try {
      await persist(selected, out, `已保存「${selected.term}」的 ${out.length} 条数据题`);
    } catch (e) {
      setErr(`保存失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const clearAll = async () => {
    if (!selected) return;
    if (!confirm(`「${selected.term}」将不再出数据题（拼写 / 选择等原题型不受影响）。确认？`)) return;
    setErr('');
    try {
      await persist(selected, [], '已设为不出数据题');
      setEditQs([]);
    } catch (e) {
      setErr(`保存失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const restoreAuto = async () => {
    if (!selected) return;
    setErr('');
    try {
      await persist(selected, undefined, '已恢复自动推导');
      setEditQs(deriveStatQuestions(selected).map(toEdit));
    } catch (e) {
      setErr(`保存失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return (
    <div>
      <div className="card" style={{ marginBottom: '0.8rem' }}>
        <h3 style={{ marginTop: 0 }}>数据题（统计例证挖空）</h3>
        <p className="muted" style={{ fontSize: '0.85rem', margin: 0 }}>
          数据题挂在词条上、随「发布词库」同步。属于「{STAT_UNIT}」unit 的词条自动推导候选；
          未编辑也能直接用自动候选；在这里改完保存即成为教师定稿。没有数据题的词条永远不会被分到数据题型。
        </p>
        {missing.length > 0 && (
          <p className="muted" style={{ fontSize: '0.82rem', marginTop: '0.5rem' }}>
            尚无可用数据题的 Statistics 词条：{missing.map((i) => i.term).join('、')}（可在下方搜索后手动新增）
          </p>
        )}
      </div>

      <div className="card" style={{ marginBottom: '0.8rem' }}>
        <input
          type="text"
          placeholder="搜索词条（术语 / 中文 / 释义）…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{ width: '100%', boxSizing: 'border-box' }}
        />
        <div style={{ maxHeight: '16rem', overflowY: 'auto', marginTop: '0.4rem', border: '1px solid var(--border)', borderRadius: '0.4rem', padding: '0.3rem' }}>
          {list.length === 0 ? (
            <p className="muted" style={{ fontSize: '0.85rem' }}>无匹配词条</p>
          ) : list.map((i) => {
            const n = resolveStatQuestions(i).length;
            return (
              <button
                key={i.id}
                className={selectedId === i.id ? 'active' : 'ghost'}
                onClick={() => select(i)}
                style={{ display: 'block', width: '100%', textAlign: 'left', margin: '0.15rem 0', fontSize: '0.85rem' }}
              >
                {i.term}
                <span className="muted" style={{ fontSize: '0.75rem', marginLeft: 8 }}>
                  {i.theory === 'Statistics' || (i.unit ?? []).includes(STAT_UNIT) ? '统计例证' : '普通词条'}
                  {i.statQuestions === undefined ? ` · 自动候选 ${n}` : ` · 教师定稿 ${n}`}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {selected && (
        <div className="card">
          <div className="row" style={{ alignItems: 'baseline', gap: '0.6rem', flexWrap: 'wrap' }}>
            <h3 style={{ margin: 0 }}>{selected.term}</h3>
            <span className={`badge ${isAuto ? '' : 'success'}`} style={{ fontSize: '0.75rem' }}>
              {isAuto ? '自动推导（未编辑）' : '教师定稿'}
            </span>
            <span className="muted" style={{ fontSize: '0.8rem' }}>
              可用 {resolved.length} 条{autoQs.length === 0 && resolved.length === 0 ? '（自动无法识别，可手动新增）' : ''}
            </span>
          </div>
          <p className="muted" style={{ fontSize: '0.8rem', margin: '0.4rem 0' }}>
            原始释义：{selected.definition}
          </p>

          {editQs.map((eq, idx) => (
            <div key={eq.id} style={{ border: '1px solid var(--border)', borderRadius: '0.4rem', padding: '0.6rem', marginTop: '0.6rem' }}>
              <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                <b style={{ fontSize: '0.85rem' }}>数据题 {idx + 1}</b>
                <button className="ghost" style={{ fontSize: '0.78rem' }} onClick={() => setEditQs((prev) => prev.filter((_, i) => i !== idx))}>删除这条</button>
              </div>
              <label style={{ display: 'block', marginTop: '0.4rem' }}>
                <span className="muted" style={{ fontSize: '0.78rem' }}>题干（空用 {'{{1}}'} {'{{2}}'} … 表示；单位留在题干里）</span>
                <textarea value={eq.stem} onChange={(e) => setQ(idx, { stem: e.target.value })} rows={2} style={{ width: '100%', boxSizing: 'border-box' }} />
              </label>
              <label style={{ display: 'block', marginTop: '0.4rem' }}>
                <span className="muted" style={{ fontSize: '0.78rem' }}>完整原文（可选；同样已挖空，用于学生端「显示完整原文」）</span>
                <textarea value={eq.context} onChange={(e) => setQ(idx, { context: e.target.value })} rows={2} style={{ width: '100%', boxSizing: 'border-box' }} />
              </label>
              <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                <label style={{ flex: 1, minWidth: 180 }}>
                  <span className="muted" style={{ fontSize: '0.78rem' }}>答案（每空一行；比例/分数写成 a/b）</span>
                  <textarea value={eq.answers} onChange={(e) => setQ(idx, { answers: e.target.value })} rows={3} style={{ width: '100%', boxSizing: 'border-box' }} />
                </label>
                <label style={{ flex: 1, minWidth: 180 }}>
                  <span className="muted" style={{ fontSize: '0.78rem' }}>其它可接受写法（每空一行，用 | 分隔）</span>
                  <textarea value={eq.accepted} onChange={(e) => setQ(idx, { accepted: e.target.value })} rows={3} style={{ width: '100%', boxSizing: 'border-box' }} />
                </label>
                <label style={{ flex: 1, minWidth: 180 }}>
                  <span className="muted" style={{ fontSize: '0.78rem' }}>选择题干扰项（每行一个元组，各空用 ; 分隔）</span>
                  <textarea value={eq.distractors} onChange={(e) => setQ(idx, { distractors: e.target.value })} rows={3} style={{ width: '100%', boxSizing: 'border-box' }} />
                </label>
              </div>
              <label style={{ display: 'block', marginTop: '0.4rem' }}>
                <span className="muted" style={{ fontSize: '0.78rem' }}>解析（可选）</span>
                <input value={eq.explanation} onChange={(e) => setQ(idx, { explanation: e.target.value })} style={{ width: '100%', boxSizing: 'border-box' }} />
              </label>
              {eq.distractors.trim() === '' && eq.answers.trim() !== '' && (
                <p className="muted" style={{ fontSize: '0.75rem', margin: '0.3rem 0 0' }}>
                  干扰项留空时自动生成；也可点「补全干扰项」查看自动值。
                  <button
                    className="ghost"
                    style={{ fontSize: '0.75rem', marginLeft: 6 }}
                    onClick={() => {
                      const parsed = parseEdit(eq);
                      if (!parsed) return;
                      const ds = ensureDistractors({ id: parsed.id, answers: parsed.answers, distractors: parsed.distractors });
                      setQ(idx, { distractors: ds.map((t) => t.join(' ; ')).join('\n') });
                    }}
                  >补全干扰项</button>
                </p>
              )}
            </div>
          ))}

          <div className="row" style={{ gap: '0.5rem', marginTop: '0.8rem', flexWrap: 'wrap' }}>
            <button className="ghost" onClick={addQ}>＋ 新增一条</button>
            {autoQs.length > 0 && <button className="ghost" onClick={resetAuto}>载入自动候选</button>}
            <button className="primary" onClick={save}>保存</button>
            {!isAuto && <button className="ghost" onClick={restoreAuto}>恢复自动推导</button>}
            <button className="ghost" onClick={clearAll}>设为不出数据题</button>
          </div>
          {msg && <p className="muted" style={{ fontSize: '0.82rem', marginBottom: 0 }}>{msg}</p>}
          {err && <p className="gate-error" style={{ marginTop: '0.4rem' }}>{err}</p>}
          <p className="muted" style={{ fontSize: '0.75rem', marginBottom: 0 }}>
            保存只改本地草稿并标脏；到「批量导入」页发布词库后学生端才拿到新版本。已有作业的快照不受影响。
          </p>
        </div>
      )}
    </div>
  );
}

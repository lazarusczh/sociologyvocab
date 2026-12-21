// 教师后台 · 每周推荐（2026-12-21）
//
// 每个班每周一条「本周推荐练习范围」（细到单元、可跨卷）；自然周（周一 00:00）生效、周日 24:00 过期，
// 不延续到下周。教师在这里设置 / 编辑 / 撤回 / 沿用上周；学生端在日常练习准备屏看到入口条或弹窗。
// 数据表 practice_recommendations（db-migration-practice-rec.sql）；云端读写见 lib/cloud.ts。

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useStore } from '../lib/store';
import {
  getClassRec, listRecsForWeek, publishClassRec, withdrawClassRec,
  type MyClassRow, type PracticeRecRow,
} from '../lib/cloud';
import { normalizeSyllabus, papersFor, projectItems } from '../lib/syllabus';
import { applyVocabOverrides } from '../lib/vocabOverrides';
import { subsForPaper, unitOrderFor } from '../lib/unitMapping';
import {
  dayKey, gradeTagFromClassName, parseDayKey, recToScope, weekRangeLabel, weekStartKey,
  type RecUnit,
} from '../lib/scope';
import type { VocabItem } from '../lib/types';
import { announceRecChanged } from '../lib/practiceRecEvents';

/** 班的默认范围徽标：认得出年级则显示「A1 · 默认 Paper 1–2」；认不出给警示（有意如此可忽略） */
function classBadge(c: MyClassRow): { text: string; warn: boolean; warnNote?: string } {
  const grade = gradeTagFromClassName(c.name);
  if (!grade) {
    return {
      text: '⚠ 未识别年级', warn: true,
      warnNote: '不应用卷级默认；若有意可忽略',
    };
  }
  const syl = normalizeSyllabus(c.syllabus);
  const all = papersFor(syl);
  if (syl === '0495' || grade === 'A1' || grade === 'G1' || grade === 'G2') {
    if (all.length <= 2) return { text: `${grade} · 默认 Paper 1–2`, warn: false };
    return { text: `${grade} · 默认 Paper 1–2`, warn: false };
  }
  return { text: `${grade} · 默认 Paper 3–4`, warn: false };
}

function lastWeekStart(weekStart: string): string {
  const d = parseDayKey(weekStart) ?? new Date();
  d.setDate(d.getDate() - 7);
  return dayKey(d);
}

interface EditorGroup {
  paper: string;
  sub: string;
  label: string;
  units: { name: string; count: number }[];
}

export default function RecommendPanel() {
  const { myClasses, vocab, overrides, unitOrder, authUser } = useStore();
  const weekStart = weekStartKey();
  const [recs, setRecs] = useState<PracticeRecRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [editor, setEditor] = useState<{ cls: MyClassRow; sel: Record<string, string[]>; carryNote: string } | null>(null);
  const [confirm, setConfirm] = useState<{ rec: PracticeRecRow; cls: MyClassRow } | null>(null);
  const [busy, setBusy] = useState(false);

  const myIds = useMemo(() => new Set(myClasses.map((c) => c.id)), [myClasses]);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const all = await listRecsForWeek(weekStart);
      const mine = all.filter((r) => myIds.has(r.class_id));
      // 同班同周理论上只有一行；防御性去重（保留最新 updated_at）
      const byClass: Record<string, PracticeRecRow> = {};
      for (const r of mine) {
        if (!byClass[r.class_id] || r.updated_at > byClass[r.class_id].updated_at) byClass[r.class_id] = r;
      }
      setRecs(Object.values(byClass));
    } catch (e) {
      setError((e as Error).message || '加载本周推荐失败');
    } finally {
      setLoading(false);
    }
  }, [weekStart, myIds]);

  useEffect(() => { void load(); }, [load]);

  const recOf = (classId: string) => recs.find((r) => r.class_id === classId) ?? null;

  // 某班（按其大纲投影）的词条：用于单元列表与条数
  const itemsOfClass = useCallback(
    (cls: MyClassRow): VocabItem[] => {
      const syl = normalizeSyllabus(cls.syllabus);
      return projectItems(applyVocabOverrides(vocab, overrides), syl);
    },
    [vocab, overrides],
  );

  const countUnits = (items: VocabItem[], sel: Record<string, string[]>): number => {
    let n = 0;
    for (const i of items) {
      const us = sel[i.paper] ?? [];
      if (us.length && us.some((u) => (i.unit ?? []).includes(u))) n++;
    }
    return n;
  };
  const unitCountOfSel = (sel: Record<string, string[]>) =>
    Object.values(sel).reduce((n, us) => n + us.length, 0);

  // 编辑弹窗的分组（按卷 + 次级标签，沿用单元大纲顺序；补上词条里实际出现的新单元）
  const groups = useMemo<EditorGroup[]>(() => {
    if (!editor) return [];
    const cls = editor.cls;
    const syl = normalizeSyllabus(cls.syllabus);
    const items = itemsOfClass(cls);
    const out: EditorGroup[] = [];
    for (const p of papersFor(syl)) {
      const subs = subsForPaper(p, unitOrder);
      for (const sub of subs) {
        const inGroup = items.filter((i) => i.paper === p && (i.category || '') === sub);
        if (inGroup.length === 0) continue;
        const names: string[] = [];
        for (const u of unitOrderFor(p, sub, unitOrder)) if (!names.includes(u)) names.push(u);
        for (const i of inGroup) for (const u of i.unit ?? []) if (u && !names.includes(u)) names.push(u);
        const units = names
          .map((name) => ({ name, count: inGroup.filter((i) => (i.unit ?? []).includes(name)).length }))
          .filter((u) => u.count > 0);
        if (units.length) out.push({ paper: p, sub, label: sub ? `${p} · ${sub}` : p, units });
      }
    }
    return out;
  }, [editor, itemsOfClass, unitOrder]);

  const editorItems = useMemo(() => (editor ? itemsOfClass(editor.cls) : []), [editor, itemsOfClass]);

  const openEditor = (cls: MyClassRow) => {
    setMsg('');
    setError('');
    const rec = recOf(cls.id);
    const sel = rec ? recToScope(rec.units).unitsByPaper : {};
    setEditor({ cls, sel, carryNote: '' });
  };

  const toggleUnit = (paper: string, unit: string) => {
    setEditor((ed) => {
      if (!ed) return ed;
      const cur = ed.sel[paper] ?? [];
      const next = cur.includes(unit) ? cur.filter((x) => x !== unit) : [...cur, unit];
      const sel = { ...ed.sel };
      if (next.length) sel[paper] = next; else delete sel[paper];
      return { ...ed, sel };
    });
  };

  const carryLastWeek = async () => {
    if (!editor) return;
    setError('');
    try {
      const last = await getClassRec(editor.cls.id, lastWeekStart(weekStart));
      if (!last || last.units.length === 0) {
        setEditor((ed) => (ed ? { ...ed, carryNote: '上周没有推荐记录，无法沿用。' } : ed));
        return;
      }
      const sel = recToScope(last.units).unitsByPaper;
      const n = unitCountOfSel(sel);
      const words = countUnits(itemsOfClass(editor.cls), sel);
      setEditor((ed) => (ed ? {
        ...ed, sel,
        carryNote: `已填入上周的 ${n} 个单元（${words} 条词）——仅预填，可继续修改；不会自动发布。`,
      } : ed));
    } catch (e) {
      setEditor((ed) => (ed ? { ...ed, carryNote: `读取上周推荐失败：${(e as Error).message || '网络错误'}` } : ed));
    }
  };

  const publish = async () => {
    if (!editor || busy) return;
    // 只发布弹窗里真实存在的单元（防止历史脏数据 / 旧单元名混进去）
    const valid = new Set<string>();
    for (const g of groups) for (const u of g.units) valid.add(`${g.paper}|${u.name}`);
    const flat: RecUnit[] = [];
    const papersOrder = papersFor(normalizeSyllabus(editor.cls.syllabus));
    for (const p of papersOrder) {
      for (const u of editor.sel[p] ?? []) if (valid.has(`${p}|${u}`)) flat.push({ paper: p, unit: u });
    }
    if (flat.length === 0) {
      setError('请至少选择一个单元');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const teacherName = authUser?.name?.trim() || authUser?.email?.split('@')[0] || '老师';
      await publishClassRec(editor.cls.id, weekStart, flat, authUser?.id ?? null, teacherName);
      setEditor(null);
      setMsg(`已发布本周推荐：${editor.cls.name} · ${flat.length} 个单元 · ${countUnits(itemsOfClass(editor.cls), editor.sel)} 条词（生效至周日 24:00）`);
      await load();
      announceRecChanged();
    } catch (e) {
      setError(`发布失败：${(e as Error).message || '网络错误'}`);
    } finally {
      setBusy(false);
    }
  };

  const doWithdraw = async () => {
    if (!confirm || busy) return;
    setBusy(true);
    setError('');
    try {
      await withdrawClassRec(confirm.rec.id);
      setMsg(`已撤回「${confirm.cls.name}」本周推荐`);
      setConfirm(null);
      await load();
      announceRecChanged();
    } catch (e) {
      setError(`撤回失败：${(e as Error).message || '网络错误'}`);
    } finally {
      setBusy(false);
    }
  };

  const sorted = [...myClasses].sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  const editCount = editor ? unitCountOfSel(editor.sel) : 0;

  return (
    <div>
      {error && (
        <div className="card" style={{ marginBottom: '0.8rem', background: 'var(--c-warning-bg)', borderColor: 'var(--c-warning)' }}>
          {error}
        </div>
      )}
      {msg && (
        <div className="card" style={{ marginBottom: '0.8rem', background: 'var(--ok-bg, var(--c-primary-bg))', borderColor: 'var(--c-primary)' }}>
          {msg}
        </div>
      )}

      <div className="card">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '0.4rem' }}>
          <div>
            <h2 style={{ margin: 0 }}>本周推荐 <span className="muted" style={{ fontWeight: 400, fontSize: '0.85rem' }}>{weekRangeLabel(weekStart)}</span></h2>
            <div className="muted" style={{ fontSize: '0.8rem', marginTop: '0.15rem' }}>周一 00:00 起生效 · 周日 24:00 过期，不延续到下周</div>
          </div>
          <button type="button" className="ghost" onClick={() => void load()} disabled={loading}>{loading ? '加载中…' : '刷新'}</button>
        </div>

        {sorted.length === 0 ? (
          <p className="muted" style={{ margin: '0.6rem 0 0' }}>还没有任教班级。请先在「班级管理」创建班级（并确保班级的任课教师是你）。</p>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="check-table sc-teacher-table">
              <thead>
                <tr><th>班级</th><th>本周推荐</th><th>操作</th></tr>
              </thead>
              <tbody>
                {sorted.map((c) => {
                  const rec = recOf(c.id);
                  const badge = classBadge(c);
                  return (
                    <tr key={c.id}>
                      <td>
                        <strong>{c.name}</strong><br />
                        <span className={'badge' + (badge.warn ? ' warn' : '')} title={badge.warn ? '未识别年级，不应用卷级默认范围；若是有意如此可忽略' : undefined}>
                          {badge.text}
                        </span>
                        {badge.warnNote && (
                          <><br /><span className="muted" style={{ fontSize: '0.75rem' }}>{badge.warnNote}</span></>
                        )}
                      </td>
                      <td>
                        {rec ? (
                          <>
                            <strong>{rec.units.length} 个单元 · {countUnits(itemsOfClass(c), recToScope(rec.units).unitsByPaper)} 条词</strong><br />
                            <span className="muted" style={{ fontSize: '0.78rem' }}>
                              {rec.units.map((u) => u.unit).filter((v, i, a) => a.indexOf(v) === i).join('、')}<br />
                              生效至周日 24:00
                            </span>
                          </>
                        ) : (
                          <span className="muted">{loading ? '加载中…' : '未设置'}</span>
                        )}
                      </td>
                      <td>
                        {rec ? (
                          <>
                            <button type="button" className="sc-mini-btn" onClick={() => openEditor(c)}>编辑</button>{' '}
                            <button type="button" className="sc-mini-btn danger" onClick={() => setConfirm({ rec, cls: c })}>撤回</button>
                          </>
                        ) : (
                          <button type="button" className="sc-mini-btn primary" onClick={() => openEditor(c)}>设置本周推荐</button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ===== 设置 / 编辑本周推荐 ===== */}
      {editor && (
        <div className="sc-overlay">
          <div className="sc-modal sc-modal-wide" role="dialog" aria-modal="true" aria-labelledby="tmTitle">
            <h2 className="sc-modal-title" id="tmTitle">
              {(recOf(editor.cls.id) ? '编辑本周推荐 · ' : '设置本周推荐 · ') + editor.cls.name}
            </h2>
            <div className="sc-modal-src">
              生效：{weekStart}（周一）00:00 – {weekRangeLabel(weekStart)}（周日）24:00 · 自然周，过期自动失效，不延续到下周
            </div>
            <div className="row" style={{ margin: '0.8rem 0 0.1rem', alignItems: 'center', gap: '0.5rem' }}>
              <button type="button" className="sc-linkbtn" onClick={() => void carryLastWeek()}>沿用上周</button>
              <span className="muted" style={{ fontSize: '0.78rem' }}>只预填上周的单元，不会自动发布</span>
            </div>
            {editor.carryNote && <div className="sc-tm-note">{editor.carryNote}</div>}

            {groups.length === 0 && (
              <p className="muted" style={{ marginTop: '0.8rem' }}>当前词库/大纲下没有可选的单元。</p>
            )}
            {groups.map((g) => {
              const sel = editor.sel[g.paper] ?? [];
              const onCount = g.units.filter((u) => sel.includes(u.name)).length;
              return (
                <details className="sc-tm-group" key={`${g.paper}|${g.sub}`} open>
                  <summary>
                    {g.label}{' '}
                    <span className="muted" style={{ fontWeight: 400, fontSize: '0.78rem' }}>· 已选 {onCount}/{g.units.length}</span>
                  </summary>
                  <div className="tag-filter sc-chips">
                    {g.units.map((u) => (
                      <button
                        key={u.name}
                        type="button"
                        className={'sc-chip' + (sel.includes(u.name) ? ' active' : '')}
                        onClick={() => toggleUnit(g.paper, u.name)}
                      >
                        {u.name} ({u.count})
                      </button>
                    ))}
                  </div>
                </details>
              );
            })}

            <div className="sc-tm-foot">
              <span className="sc-tm-total">已选 {editCount} 个单元 · {countUnits(editorItems, editor.sel)} 条词</span>
              <div className="row tight">
                <button type="button" className="ghost" onClick={() => setEditor(null)} disabled={busy}>取消</button>
                <button type="button" className="primary" onClick={() => void publish()} disabled={busy || editCount === 0}>
                  {busy ? '发布中…' : (recOf(editor.cls.id) ? '发布本周推荐（更新）' : '发布本周推荐')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ===== 撤回确认 ===== */}
      {confirm && (
        <div className="sc-overlay">
          <div className="sc-modal" role="dialog" aria-modal="true" aria-labelledby="cfTitle">
            <h2 className="sc-modal-title" id="cfTitle">撤回本周推荐？</h2>
            <p className="sc-modal-src" style={{ marginTop: '0.4rem' }}>
              撤回后，「{confirm.cls.name}」本周将不再向学生展示这份推荐；已采用旧推荐的学生下次进入练习页时，
              会回到之前的手动范围或本班默认。
            </p>
            <div className="row" style={{ justifyContent: 'flex-end', marginTop: '0.9rem', gap: '0.5rem' }}>
              <button type="button" className="ghost" onClick={() => setConfirm(null)} disabled={busy}>取消</button>
              <button type="button" className="sc-danger-btn" onClick={() => void doWithdraw()} disabled={busy}>
                {busy ? '撤回中…' : '确认撤回'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

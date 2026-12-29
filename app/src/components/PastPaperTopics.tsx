import { useEffect, useMemo, useState } from 'react';
import {
  collectKeys, filterTopicsByMarks, marksCounts, marksOptions, topicCount,
  type PptData, type PptItem, type PptTopic,
} from '../lib/pastpaperTopics';

// 数据由 app/scripts/generate-pastpaper-topics.mjs 从切题 md 生成（含 Specimen，作资料展示；与组卷器题库互相独立）
export type { PptData, PptItem, PptPaper, PptTopic } from '../lib/pastpaperTopics';

function ItemCard({ it }: { it: PptItem }) {
  return (
    <div className="ppt-item">
      <div className="ppt-item-meta">
        <span className="ppt-tag">{it.src}</span>
        {it.marks && <span className="ppt-tag ppt-tag-marks">{it.marks} 分</span>}
        {it.note && <span className="ppt-note">{it.note}</span>}
      </div>
      {it.statement && <p className="ppt-stmt">{it.statement}</p>}
      {it.instruction && (
        <p className={it.statement ? 'ppt-instr' : 'ppt-instr ppt-instr-primary'}>{it.instruction}</p>
      )}
    </div>
  );
}

export default function PastPaperTopics() {
  const [data, setData] = useState<PptData | null>(null);
  const [failed, setFailed] = useState(false);
  const [pi, setPi] = useState(0);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  // 分值筛选：多选取并集；空数组 = 全部（不筛）
  const [marksSel, setMarksSel] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    fetch('/pastpaper-topics.json', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: PptData | null) => {
        if (!cancelled) {
          if (d?.papers?.length) setData(d);
          else setFailed(true);
        }
      })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, []);

  const paper = data?.papers[pi];

  // 分值选项与各分值题数：只列当前卷真实出现过的分值（按总分升序）
  const marksOpts = useMemo(() => (paper ? marksOptions(paper.topics) : []), [paper]);
  const marksCnt = useMemo(() => (paper ? marksCounts(paper.topics) : {}), [paper]);

  // 当前卷按已选分值筛选后的考点树（只留命中题，空分支剪掉）
  const visibleTopics = useMemo(
    () => (paper ? filterTopicsByMarks(paper.topics, marksSel) : []),
    [paper, marksSel],
  );
  const visibleTotal = useMemo(
    () => visibleTopics.reduce((s, t) => s + topicCount(t), 0),
    [visibleTopics],
  );
  const allKeys = useMemo(() => collectKeys(visibleTopics), [visibleTopics]);

  const toggle = (k: string) => setOpen((o) => ({ ...o, [k]: !o[k] }));
  const expandAll = () => setOpen(Object.fromEntries(allKeys.map((k) => [k, true])));
  const collapseAll = () => setOpen({});

  // 切卷：重置为全部折叠、分值筛选回到「全部」（在事件里重置，不用 effect）
  const switchPaper = (i: number) => {
    if (i === pi) return;
    setPi(i);
    setOpen({});
    setMarksSel([]);
  };

  const clearMarks = () => { setMarksSel([]); setOpen({}); };
  const toggleMarks = (m: string) => {
    const next = marksSel.includes(m) ? marksSel.filter((x) => x !== m) : [...marksSel, m];
    setMarksSel(next);
    // 切换筛选后仍回到默认折叠：只更新命中分支与计数，不自动展开，按需手动展开
    setOpen({});
  };

  const fold = (t: PptTopic, k: string, depth: number) => {
    const isOpen = !!open[k];
    const head = depth === 0 ? 'ppt-root-head' : 'ppt-fold-head';
    return (
      <div className="ppt-fold" key={k}>
        <button
          type="button"
          className={head}
          style={{ paddingLeft: 12 + depth * 14 }}
          aria-expanded={isOpen}
          onClick={() => toggle(k)}
        >
          <span className={isOpen ? 'ppt-caret open' : 'ppt-caret'}>▸</span>
          <span className="ppt-fold-title">{t.title}</span>
          <span className="ppt-count">{topicCount(t)}</span>
        </button>
        {isOpen && (t.items.length > 0 || t.children.length > 0) && (
          <div className="ppt-fold-body">
            {t.items.map((it, i) => (
              <ItemCard key={`i${i}`} it={it} />
            ))}
            {t.children.map((c, i) => fold(c, `${k}.${i}`, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  if (failed) return <div className="ppt-state">历年真题数据未加载成功，请稍后重试。</div>;
  if (!data || !paper) return <div className="ppt-state">正在加载历年真题…</div>;

  return (
    <>
      <div className="ppt-tabs">
        {data.papers.map((p, i) => (
          <button
            key={p.file}
            type="button"
            className={i === pi ? 'ppt-tab active' : 'ppt-tab'}
            onClick={() => switchPaper(i)}
          >
            {p.label}
          </button>
        ))}
      </div>
      <div className="ppt-filter" role="group" aria-label="按分值筛选">
        <span className="ppt-filter-label">分值</span>
        <div className="ppt-filter-chips">
          <button
            type="button"
            className={marksSel.length === 0 ? 'ppt-chip active' : 'ppt-chip'}
            aria-pressed={marksSel.length === 0}
            onClick={clearMarks}
          >
            全部（{paper.total}）
          </button>
          {marksOpts.map((m) => {
            const on = marksSel.includes(m);
            return (
              <button
                key={m}
                type="button"
                className={on ? 'ppt-chip active' : 'ppt-chip'}
                aria-pressed={on}
                onClick={() => toggleMarks(m)}
              >
                {m} 分（{marksCnt[m] ?? 0}）
              </button>
            );
          })}
        </div>
      </div>
      <div className="ppt-toolbar">
        <span className="ppt-meta">
          {paper.title} · {marksSel.length > 0 ? `筛选后 ${visibleTotal} 题 / 共 ${paper.total} 题` : `共 ${paper.total} 题`}
        </span>
        <span className="ppt-actions">
          <button type="button" className="ppt-link" onClick={expandAll}>全部展开</button>
          <button type="button" className="ppt-link" onClick={collapseAll}>全部收起</button>
        </span>
      </div>
      <div className="ppt-list">
        {visibleTopics.length === 0 ? (
          <div className="ppt-state">该分值下暂无题目，可切换其它分值或点「全部」。</div>
        ) : (
          visibleTopics.map((t, i) => fold(t, String(i), 0))
        )}
      </div>
    </>
  );
}

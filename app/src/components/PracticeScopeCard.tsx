// 日常练习范围卡（2026-12-21）
//
// 与旧 CategoryFilter 的区别：试卷级选项常驻（多选，蓝底 = 已选），单元只在「选择单元」后展开；
// 折叠态多一行范围摘要（单元数 + 来源标签 + 摘要）与「恢复本班默认」；并承载教师「本周推荐」
// 的轻量入口条、更新条与首次进入的弹窗。样式见 index.css 的 .sc-* 段（沿用站点色板变量）。
// 旧 CategoryFilter 保留给 ProgressView / LiveHost（口径不变）。

import { useMemo, useState } from 'react';
import type { VocabItem } from '../lib/types';
import { useStore } from '../lib/store';
import {
  allScope, filterByScope, isAllScope, normalizeScope, rangeLabel, scopeUnitDetail, unitCountOf,
  unitGroups, weekRangeLabel, type Scope, type TypeFilter,
} from '../lib/scope';
import type { PracticeScopeApi } from '../lib/usePracticeScope';

interface Props {
  items: VocabItem[];
  categories: string[];
  /** 当前「主题」次级标签（'all' 或主题名）；仅在单选一张卷且该卷有多个主题时显示该行 */
  cat: string;
  onCatChange: (c: string) => void;
  typeFilter?: TypeFilter;
  onTypeChange?: (t: TypeFilter) => void;
  api: PracticeScopeApi;
}

function unitNamesOfScope(s: Scope): string {
  const out: string[] = [];
  for (const p of s.papers) for (const u of s.unitsByPaper[p] ?? []) if (!out.includes(u)) out.push(u);
  return out.join('、');
}

export default function PracticeScopeCard({
  items, categories, cat, onCatChange, typeFilter = 'all', onTypeChange, api,
}: Props) {
  const { unitOrder, studentClass } = useStore();
  const [expanded, setExpanded] = useState(false);

  const scope = api.scope;
  const allPapers = api.allPapers;
  const typeOk = (i: VocabItem) => typeFilter === 'all' || i.type === typeFilter;

  // 「学者」选项只在该视图里真有学者词条时才给（0495 整类屏蔽学者后不摆永远 0 条的按钮）
  const hasScholar = items.some((i) => i.type === 'scholar');
  const typeOptions = (['all', 'term', 'scholar'] as const).filter((t) => t !== 'scholar' || hasScholar);

  const typedItems = useMemo(() => items.filter((i) => typeFilter === 'all' || i.type === typeFilter), [items, typeFilter]);

  const count = useMemo(() => filterByScope(items, scope, cat, typeFilter).length, [items, scope, cat, typeFilter]);
  const paperCount = (p: string) => typedItems.filter((i) => i.paper === p).length;

  // 单选一张卷、且该卷有多个主题（Paper 4 的 Globalisation / Media）时给「主题」行（与旧筛选一致）
  const subLabels = useMemo(() => {
    if (scope.papers.length !== 1) return [];
    const p = scope.papers[0];
    const cats = categories.filter((c) => typedItems.some((i) => i.paper === p && i.category === c));
    return cats.length > 1 ? cats : [];
  }, [scope.papers, categories, typedItems]);

  const groups = useMemo(
    () => unitGroups(typedItems, scope.papers, unitOrder, cat),
    [typedItems, scope.papers, unitOrder, cat],
  );

  const tagClass =
    api.source === 'rec' ? 'sc-tag--rec' : api.isAll ? 'sc-tag--all' : api.source === 'default' ? 'sc-tag--default' : 'sc-tag--custom';

  const teacherLabel = api.rec?.teacher_name?.trim() || '老师';
  const recScopeShown = api.recScope ? normalizeScope(api.recScope, allPapers) : null;
  const recUnitCount = recScopeShown ? unitCountOf(recScopeShown) : 0;
  const recWords = recScopeShown ? filterByScope(items, recScopeShown, 'all', typeFilter).length : 0;
  const recUsable = !!(api.rec && recScopeShown && recUnitCount > 0);
  const showUpdate = recUsable && api.recUpdated;
  const showStrip = recUsable && !api.recUpdated && api.source !== 'rec';
  const modalReady = recUsable && api.modalOpen;

  const isAllNote = allPapers.length > 2 ? '含 Paper 3–4，选具体考卷后可细选单元' : '选具体考卷后可细选单元';
  let sub: string;
  if (api.source === 'rec') {
    sub = `· ${unitNamesOfScope(scope)} · 覆盖 ${rangeLabel(scope.papers, allPapers)} · ${count} 条词 · 来自 ${teacherLabel}`;
  } else if (api.isAll) {
    sub = `· ${isAllNote} · ${count} 条词`;
  } else if (api.isDefault && api.source === 'default') {
    sub = `· ${rangeLabel(scope.papers, allPapers)} · ${count} 条词`;
  } else {
    sub = `· ${scopeUnitDetail(scope)} · ${rangeLabel(scope.papers, allPapers)} · ${count} 条词`;
  }

  // ---- 操作 ----

  const handleAll = () => {
    api.setScopeManual(allScope(allPapers));
    onCatChange('all');
    setExpanded(false);
  };

  const handlePaper = (p: string) => {
    const has = scope.papers.includes(p);
    if (has && scope.papers.length <= 1) {
      api.notify('至少保留一张考卷');
      return;
    }
    const picked = has ? scope.papers.filter((x) => x !== p) : [...scope.papers, p];
    const papersNext = allPapers.filter((x) => picked.includes(x));
    const nextUnits: Record<string, string[]> = { ...scope.unitsByPaper };
    if (has) delete nextUnits[p];
    // 选满全部考卷 = 回到「全部考卷」（清掉各卷单元限制，不提供细选）
    if (isAllScope({ papers: papersNext, unitsByPaper: {} }, allPapers)) {
      for (const k of Object.keys(nextUnits)) delete nextUnits[k];
      setExpanded(false);
    }
    api.setScopeManual({ papers: papersNext, unitsByPaper: nextUnits });
    onCatChange('all');
  };

  const handleUnit = (p: string, u: string) => {
    const cur = scope.unitsByPaper[p] ?? [];
    const next = cur.includes(u) ? cur.filter((x) => x !== u) : [...cur, u];
    const unitsByPaper = { ...scope.unitsByPaper };
    if (next.length) unitsByPaper[p] = next;
    else delete unitsByPaper[p];
    api.setScopeManual({ ...scope, unitsByPaper });
  };

  const handleAllUnits = (p: string) => {
    const unitsByPaper = { ...scope.unitsByPaper };
    delete unitsByPaper[p];
    api.setScopeManual({ ...scope, unitsByPaper });
  };

  return (
    <>
      <div className="card sc-card" style={{ marginBottom: '0.8rem' }}>
        {/* 类型行（与旧筛选一致；无类型筛选的题型只显示条数） */}
        {onTypeChange ? (
          <div className="row tight" style={{ marginBottom: '0.5rem' }}>
            <span className="muted" style={{ fontSize: '0.85rem' }}>类型：</span>
            {typeOptions.map((t) => (
              <button
                key={t}
                type="button"
                className={typeFilter === t ? 'active' : ''}
                style={{ fontSize: '0.8rem', padding: '0.25rem 0.6rem' }}
                onClick={() => onTypeChange(t)}
              >
                {t === 'all' ? '全部' : t === 'term' ? '术语' : '学者'}
              </button>
            ))}
            <span className="spacer" />
            <span className="muted" style={{ fontSize: '0.85rem' }}>共 {count} 条</span>
          </div>
        ) : (
          <div className="row tight" style={{ marginBottom: '0.5rem', justifyContent: 'flex-end' }}>
            <span className="muted" style={{ fontSize: '0.85rem' }}>共 {count} 条</span>
          </div>
        )}

        {/* 试卷行：常驻，多选（蓝底即已选），至少保留一张 */}
        <div className="tag-filter sc-paper-row">
          <span className="muted sc-unit-label">试卷：</span>
          <button
            type="button"
            className={'sc-chip' + (api.isAll ? ' active' : '')}
            onClick={handleAll}
            title="放开到全部考卷（含尚未学到的卷）；选具体考卷后可细选单元"
          >
            全部考卷
          </button>
          {allPapers.map((p) => (
            <button
              key={p}
              type="button"
              className={'sc-chip' + (scope.papers.includes(p) ? ' active' : '')}
              onClick={() => handlePaper(p)}
            >
              {p} ({paperCount(p)})
            </button>
          ))}
        </div>

        {/* 主题行：仅单选一张卷且该卷有多个主题时出现 */}
        {subLabels.length > 0 && (
          <div className="tag-filter" style={{ marginTop: '0.4rem' }}>
            <span className="muted sc-unit-label">主题：</span>
            <button type="button" className={cat === 'all' ? 'active' : ''} onClick={() => onCatChange('all')}>
              全部主题
            </button>
            {subLabels.map((c) => (
              <button key={c} type="button" className={cat === c ? 'active' : ''} onClick={() => onCatChange(c)}>
                {c} ({typedItems.filter((i) => i.paper === scope.papers[0] && i.category === c).length})
              </button>
            ))}
          </div>
        )}

        {/* 单元行：折叠时是摘要；「选择单元」只展开单元级调整 */}
        <div className="sc-unit-row">
          <div className="sc-unit-main">
            <span className="muted sc-unit-label">单元：</span>
            <span className="sc-unit-title">{api.unitCount ? `${api.unitCount} 个单元` : '全部单元'}</span>
            <span className={'sc-tag ' + tagClass}>{api.tag}</span>
            <span className="sc-unit-meta">{sub}</span>
          </div>
          <div className="sc-unit-actions">
            {!api.isDefault && (
              <button type="button" className="sc-linkbtn" onClick={api.resetToDefault}>恢复本班默认</button>
            )}
            {!api.isAll && (
              <button
                type="button"
                className="sc-toggle"
                aria-expanded={expanded}
                onClick={() => setExpanded((v) => !v)}
              >
                {expanded ? '收起单元 ▴' : '选择单元 ▾'}
              </button>
            )}
          </div>
        </div>

        {/* 有未采用的本周推荐：轻量入口条（不弹窗，点了直接采用，不再开始一轮） */}
        {showStrip && api.rec && (
          <div className="sc-rec">
            <span className="sc-rec-icon">✦</span>
            <span className="sc-rec-text">
              <b>{teacherLabel}本周推荐</b>：{unitNamesOfScope(recScopeShown!)} · {recUnitCount} 个单元 · {recWords} 条词
            </span>
            <button type="button" className="sc-rec-btn" onClick={api.acceptRec}>使用推荐</button>
          </div>
        )}

        {/* 已采用旧版推荐、老师周中改了 → 更新提示条 */}
        {showUpdate && api.rec && (
          <div className="sc-update">
            <span className="sc-rec-icon">✦</span>
            <span className="sc-rec-text">
              <b>{teacherLabel}更新了本周推荐</b>：{unitNamesOfScope(recScopeShown!)} · {recUnitCount} 个单元 · {recWords} 条词
            </span>
            <button type="button" className="sc-rec-btn" onClick={api.applyRecUpdate}>应用更新</button>
          </div>
        )}

        {/* 展开：只展开单元级 chips（按已选考卷分组） */}
        {expanded && !api.isAll && (
          <div className="sc-editor">
            {groups.map((g) => {
              const sel = scope.unitsByPaper[g.paper] ?? [];
              return (
                <div className="sc-unit-block" key={g.paper}>
                  <div className="sc-unit-head">
                    <span className="sc-unit-paper">{g.paper}</span>
                    <span className="muted" style={{ fontSize: '0.78rem' }}>单元（可多选）</span>
                  </div>
                  <div className="tag-filter sc-chips">
                    <button
                      type="button"
                      className={'sc-chip' + (sel.length === 0 ? ' active' : '')}
                      onClick={() => handleAllUnits(g.paper)}
                    >
                      全部单元
                    </button>
                    {g.units.map((u) => (
                      <button
                        key={u.name}
                        type="button"
                        className={'sc-chip' + (sel.includes(u.name) ? ' active' : '')}
                        onClick={() => handleUnit(g.paper, u.name)}
                      >
                        {u.name} ({u.count})
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
            <div className="sc-editor-foot">
              <span className="muted">
                已选：{rangeLabel(scope.papers, allPapers)} · {api.unitCount ? `${api.unitCount} 个单元` : '全部单元'} · {count} 条词
              </span>
            </div>
          </div>
        )}
      </div>

      {/* 本周推荐弹窗：进入练习页时最多自动弹一次 */}
      {modalReady && api.rec && recScopeShown && (
        <div className="sc-overlay">
          <div className="sc-modal" role="dialog" aria-modal="true" aria-labelledby="practiceRecTitle">
            <div className="sc-modal-head">
              <span className="sc-spark">✦</span>
              <div>
                <h2 className="sc-modal-title" id="practiceRecTitle">本周推荐练习</h2>
                <div className="sc-modal-src">
                  来自 {teacherLabel}{studentClass ? ` · ${studentClass.name}` : ''}{api.rec ? ` · ${weekRangeLabel(api.rec.week_start)}` : ''}
                </div>
              </div>
            </div>
            {recScopeShown.papers.map((p) => {
              const us = recScopeShown.unitsByPaper[p] ?? [];
              if (!us.length) return null;
              return (
                <div key={p}>
                  <div className="sc-modal-paper">{p}</div>
                  <div className="sc-modal-units">
                    {us.map((u) => (
                      <span key={u} className="sc-modal-unit">
                        {u} <b>{items.filter((i) => i.paper === p && typeOk(i) && (i.unit ?? []).includes(u)).length}</b>
                      </span>
                    ))}
                  </div>
                </div>
              );
            })}
            <div className="sc-modal-total">共 {recUnitCount} 个单元 · {recWords} 条词</div>
            <button type="button" className="primary sc-modal-primary" onClick={api.acceptRecAndStart}>
              用推荐范围开始练习
            </button>
            <div className="sc-modal-decline">
              <span className="muted">暂不使用：</span>
              <button type="button" className="sc-textbtn" onClick={() => api.dismissRec('week')}>本周内不再提示</button>
              <span className="sc-sep">·</span>
              <button type="button" className="sc-textbtn" onClick={() => api.dismissRec('next')}>下次再提醒我</button>
            </div>
          </div>
        </div>
      )}

      {api.note && <div className="sc-toast show" role="status" aria-live="polite">{api.note}</div>}
    </>
  );
}

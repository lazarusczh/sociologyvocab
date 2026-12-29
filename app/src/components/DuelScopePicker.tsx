// 同题竞速 · 范围选择（受控组件）
//
// 与 PracticeScopeCard 共用同一套 scope.ts 语义，但不绑定「日常练习范围」的持久化：
//   · papers：选中的考卷（至少一张；选满 = 全部考卷）
//   · unitsByPaper[p]：缺省 / 空数组 = 该卷全部单元
// 这里的只是「提交给服务端的范围」；本题池够不够以服务端 duel_pool_preview 为准。

import { useMemo, useState } from 'react';
import type { VocabItem } from '../lib/types';
import {
  allScope,
  isAllScope,
  unitGroups,
  type Scope,
} from '../lib/scope';
import { useStore } from '../lib/store';

interface Props {
  items: VocabItem[];
  papers: string[];
  scope: Scope;
  onChange: (next: Scope) => void;
  disabled?: boolean;
}

export default function DuelScopePicker({ items, papers, scope, onChange, disabled }: Props) {
  const { unitOrder } = useStore();
  const [expanded, setExpanded] = useState(() => Object.keys(scope.unitsByPaper ?? {}).length > 0);

  const selected = papers.filter((p) => scope.papers.includes(p));
  const all = isAllScope(scope, papers);
  const groups = useMemo(
    () => unitGroups(items, selected, unitOrder),
    [items, selected, unitOrder],
  );
  const restricted = selected.some((p) => (scope.unitsByPaper[p] ?? []).length > 0);

  const pruneUnits = (units: Record<string, string[]>, keep: string[]) => {
    const out: Record<string, string[]> = {};
    for (const p of keep) if (units[p]?.length) out[p] = units[p];
    return out;
  };

  const handleAll = () => {
    if (disabled) return;
    onChange(allScope(papers));
  };

  const handlePaper = (p: string) => {
    if (disabled) return;
    if (all) {
      // 当前是「全部考卷」→ 只留这一张
      onChange({ papers: [p], unitsByPaper: {} });
      return;
    }
    const has = selected.includes(p);
    const next = has ? selected.filter((x) => x !== p) : papers.filter((x) => selected.includes(x) || x === p);
    if (next.length === 0) return; // 至少保留一张
    const nextAll = next.length >= papers.length;
    onChange({
      papers: next,
      unitsByPaper: nextAll ? {} : pruneUnits(scope.unitsByPaper ?? {}, next),
    });
  };

  const handleUnit = (p: string, name: string) => {
    if (disabled) return;
    const g = groups.find((x) => x.paper === p);
    const names = g ? g.units.map((u) => u.name) : [];
    const cur = scope.unitsByPaper?.[p] ?? [];
    let list = cur.length ? [...cur] : [...names];
    list = list.includes(name) ? list.filter((x) => x !== name) : [...list, name];
    const out: Record<string, string[]> = { ...(scope.unitsByPaper ?? {}) };
    if (list.length === 0 || names.every((n) => list.includes(n))) delete out[p];
    else out[p] = list;
    onChange({ papers: selected, unitsByPaper: out });
  };

  const handleAllUnits = (p: string) => {
    if (disabled) return;
    const out: Record<string, string[]> = { ...(scope.unitsByPaper ?? {}) };
    delete out[p];
    onChange({ papers: selected, unitsByPaper: out });
  };

  if (papers.length === 0) {
    return <p className="muted duel-scope-empty">当前大纲下没有可用词条。</p>;
  }

  return (
    <div className="duel-scope">
      <div className="duel-scope-row">
        <span className="duel-scope-label">考卷：</span>
        <div className="duel-chips">
          <button
            type="button"
            className={`duel-chip${all ? ' active' : ''}`}
            onClick={handleAll}
            disabled={disabled}
          >
            全部考卷
          </button>
          {papers.map((p) => (
            <button
              key={p}
              type="button"
              className={`duel-chip${selected.includes(p) ? ' active' : ''}`}
              onClick={() => handlePaper(p)}
              disabled={disabled}
            >
              {p}
            </button>
          ))}
        </div>
      </div>
      <div className="duel-scope-row">
        <span className="duel-scope-label">单元：</span>
        <div className="duel-scope-units">
          <button
            type="button"
            className="duel-linkbtn"
            onClick={() => setExpanded((v) => !v)}
            disabled={disabled}
            aria-expanded={expanded}
          >
            {expanded ? '收起单元 ▴' : '选择单元 ▾'}
          </button>
          <span className="muted duel-scope-hint">
            {restricted ? '只考选中的单元' : '全部单元'}
          </span>
        </div>
      </div>
      {expanded && (
        <div className="duel-scope-editor">
          {groups.map((g) => {
            const cur = scope.unitsByPaper?.[g.paper] ?? [];
            const allUnits = cur.length === 0;
            return (
              <div key={g.paper} className="duel-units-block">
                {selected.length > 1 && <div className="duel-units-paper">{g.paper}</div>}
                <div className="duel-chips">
                  <button
                    type="button"
                    className={`duel-chip${allUnits ? ' active' : ''}`}
                    onClick={() => handleAllUnits(g.paper)}
                    disabled={disabled}
                  >
                    全部单元
                  </button>
                  {g.units.map((u) => (
                    <button
                      key={u.name}
                      type="button"
                      className={`duel-chip${!allUnits && cur.includes(u.name) ? ' active' : ''}`}
                      onClick={() => handleUnit(g.paper, u.name)}
                      disabled={disabled}
                    >
                      {u.name} ({u.count})
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

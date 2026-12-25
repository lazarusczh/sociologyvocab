import { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { useStore } from '../lib/store';
import { shuffle } from '../lib/shuffle';
import PracticeScopeCard from './PracticeScopeCard';
import { filterByScope } from '../lib/scope';
import { usePracticeScope } from '../lib/usePracticeScope';
import type { VocabItem } from '../lib/types';
import { cleanExtensionDoc } from '../lib/extension';
import ExtensionMaterial from './ExtensionMaterial';

// 闪卡：纯自学浏览工具，不含掌握度评价
export default function Flashcards() {
  const { scopedVocab: vocab, categories } = useStore();
  const [typeFilter, setTypeFilter] = useState<'all' | 'term' | 'scholar'>('all');
  const [order, setOrder] = useState<VocabItem[]>([]);
  const [idx, setIdx] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const [everFlipped, setEverFlipped] = useState(false);

  const pscope = usePracticeScope();
  // 主题选择：考卷集合一变就回到「全部主题」（渲染期推导，不用 effect 重置）
  const papersKey = pscope.scope.papers.join('|');
  const [catState, setCatState] = useState<{ key: string; value: string }>({ key: papersKey, value: 'all' });
  const cat = catState.key === papersKey ? catState.value : 'all';
  const setCat = (c: string) => setCatState({ key: papersKey, value: c });
  const filtered = useMemo(
    () => filterByScope(vocab, pscope.scope, cat, typeFilter),
    [vocab, pscope.scope, cat, typeFilter],
  );

  const start = useCallback(() => {
    setOrder(shuffle(filtered));
    setIdx(0);
    setFlipped(false);
    setEverFlipped(false);
  }, [filtered]);

  // 弹窗主按钮「用推荐范围开始练习」：新范围生效后自动开始
  const startTickRef = useRef(0);
  useEffect(() => {
    if (pscope.startTick > startTickRef.current) {
      startTickRef.current = pscope.startTick;
      start();
    }
  }, [pscope.startTick, start]);

  const current = order[idx];
  const hasMaterial = !!cleanExtensionDoc(current?.extension);
  const materialOpen = everFlipped && hasMaterial;

  const next = () => {
    setFlipped(false);
    setEverFlipped(false);
    setIdx((i) => Math.min(i + 1, order.length - 1));
  };
  const prev = () => {
    setFlipped(false);
    setEverFlipped(false);
    setIdx((i) => Math.max(i - 1, 0));
  };
  const flip = () => {
    if (!flipped) setEverFlipped(true);
    setFlipped((f) => !f);
  };

  if (vocab.length === 0) {
    return <div className="empty-state"><div className="big">🂠</div><p>请先导入词汇表</p></div>;
  }

  if (order.length === 0) {
    return (
      <div>
        <h1>闪卡记忆</h1>
        <PracticeScopeCard
          items={vocab}
          categories={categories}
          cat={cat}
          onCatChange={setCat}
          typeFilter={typeFilter}
          onTypeChange={setTypeFilter}
          api={pscope}
        />
        <div className="card">
          <button className="primary" onClick={start} disabled={filtered.length === 0}>
            开始（{filtered.length} 张卡片）
          </button>
        </div>
      </div>
    );
  }

  return (
    <div>
      <div className="row" style={{ marginBottom: '0.5rem' }}>
        <button className="ghost" onClick={() => setOrder([])}>← 返回</button>
        <span className="spacer" />
        <span className="muted">{idx + 1} / {order.length}</span>
      </div>

      {current ? (
        <>
          <div
            className={`flashcard${flipped ? ' flipped' : ''}`}
            onClick={flip}
          >
            <div className="flashcard-inner">
              <div className="flashcard-face flashcard-front">
                <div className="term">{current.term}</div>
                {current.type === 'scholar' && current.theory && (
                  <div className="badge" style={{ marginTop: '0.5rem' }}>{current.theory}</div>
                )}
                <div className="hint">点击翻转查看释义</div>
              </div>
              <div className="flashcard-face flashcard-back">
                <div className="cn">{current.chinese || '（学者）'}</div>
                {current.chinese && (
                  <div className="term" style={{ fontSize: '1.1rem', marginTop: '0.3rem' }}>{current.term}</div>
                )}
                {current.theory && current.type === 'scholar' && (
                  <div className="badge" style={{ marginTop: '0.4rem' }}>{current.theory}</div>
                )}
                <div className="def">{current.definition}</div>
                {current.notes && (
                  <div className="muted" style={{ fontSize: '0.85rem', marginTop: '0.4rem' }}>备注：{current.notes}</div>
                )}
              </div>
            </div>
          </div>

          {hasMaterial && (
            <div
              key={current.id}
              className={`flashcard-extension${materialOpen ? ' is-open' : ''}`}
              aria-hidden={!materialOpen}
            >
              <div className="flashcard-extension-inner">
                {materialOpen ? <ExtensionMaterial doc={current.extension} /> : null}
              </div>
            </div>
          )}

          <div className="row" style={{ marginTop: '0.8rem', justifyContent: 'space-between' }}>
            <button onClick={prev} disabled={idx === 0}>← 上一张</button>
            <button onClick={next} disabled={idx >= order.length - 1}>下一张 →</button>
          </div>
        </>
      ) : (
        <div className="card center">
          <h2>本轮完成！</h2>
          <button className="primary" onClick={start}>再来一轮</button>
        </div>
      )}
    </div>
  );
}

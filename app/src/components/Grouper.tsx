import { useEffect, useMemo, useState } from 'react';
import { useStore } from '../lib/store';
import { listQuestionBank, createGrouperRun, listGrouperRuns, type QbRow } from '../lib/cloud';
import {
  assembleTemplate, assembleToTarget, pickSingle, TEMPLATES, p4UnitOf,
  searchBank, markBlocksOf, assembleByCombo, feasibleCombos,
  buildDupIndex, dupKindOf, EMPTY_DUP_INDEX,
  type AssembleSlot, type BankItem, type PaperId, type DupIndex, type DupKind, type MarkCombo,
} from '../lib/grouper';
import {
  bandLinear, buildRows, deriveRowsP1, scaleThresholds,
  type GtList, type ThresholdRows,
} from '../lib/score';
import { exportPaperToDocx } from '../lib/exportPaper';

const toItem = (r: QbRow): BankItem => ({
  qid: r.qid,
  source: { session: r.session, paper: r.paper, variant: r.variant, comp: r.comp, q: r.q },
  stem: r.stem,
  statement: r.statement,
  marks: r.marks,
  marksTotal: r.marks_total,
  kind: r.kind as BankItem['kind'],
  parts: r.parts as BankItem['parts'],
  topics: r.topics ?? [],
});

type Mode = 'template' | 'single' | 'free';

// 手动选择：备选搜索结果一次最多渲染这么多条（再多的靠继续键入关键词缩小范围）
const SEARCH_LIMIT = 80;
// 目标凑分：列出可行组合时，一题最多占多少道（防止「全用 4 分题」凑出上百题的长卷）
const COMBO_MAX_ITEMS = 20;

export default function Grouper({ onOpenResults }: { onOpenResults?: () => void }) {
  const { authUser, activeSyllabus } = useStore();
  const [mode, setMode] = useState<Mode>('template');
  const [paper, setPaper] = useState<PaperId>(1);
  const [templateIdx, setTemplateIdx] = useState(0);
  const [topicSel, setTopicSel] = useState<string[]>([]);
  const [target, setTarget] = useState('20');
  const [singleQ, setSingleQ] = useState('');
  const [bank, setBank] = useState<BankItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ slots: AssembleSlot[]; note: string } | null>(null);
  const [single, setSingle] = useState<BankItem | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveTitle, setSaveTitle] = useState('');
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState('');
  const [rawItems, setRawItems] = useState<BankItem[]>([]);
  const [fullRaw, setFullRaw] = useState(60);
  const [gt, setGt] = useState<GtList>([]);
  const [modeScore, setModeScore] = useState<'p1' | 'p0'>('p1');
  const [series, setSeries] = useState('');
  const [aStar, setAStar] = useState('');
  const [sampleRaw, setSampleRaw] = useState('20');
  // 历史组卷去重索引（已出过 / 近考点）
  const [dupIdx, setDupIdx] = useState<DupIndex>(EMPTY_DUP_INDEX);
  // 手动选择：正在手动替换的那道题的 qid + 搜索词；目标凑分：是否展示可行分值组合 + 当前选中的组合
  const [pickQid, setPickQid] = useState<string | null>(null);
  const [pickQuery, setPickQuery] = useState('');
  const [comboOpen, setComboOpen] = useState(false);
  const [comboSel, setComboSel] = useState('');

  useEffect(() => {
    let cancelled = false;
    fetch('/gt-templates.json', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : []))
      .then((d: GtList) => {
        if (cancelled || !d.length) return;
        setGt(d);
        setSeries((cur) => cur || d.find((e) => e.components[`${paper}3`])?.series || d[0].series);
      })
      .catch(() => {});
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 拉取历史组卷记录，构建去重索引（新组卷时标记已出过 / 近考点）
  const loadDupIndex = async () => {
    try {
      const runs = await listGrouperRuns();
      setDupIdx(buildDupIndex(runs));
    } catch {
      // 历史拉取失败不阻塞组卷（仅不显示重复标记）
    }
  };

  useEffect(() => { void loadDupIndex(); }, []);

  // 成卷结果一变（重抽 / 随机替换 / 换卷 / 改模式），打开着的手动选择面板就过期了，自动收起
  useEffect(() => { setPickQid(null); setPickQuery(''); }, [result]);

  const paperTemplates = TEMPLATES.filter((t) => t.paper === paper);
  const template = paperTemplates[Math.min(templateIdx, paperTemplates.length - 1)];

  const loadBank = async (p: PaperId) => {
    try {
      const rows = await listQuestionBank({ paper: p });
      setBank(rows.map(toItem));
      setError('');
    } catch (e) {
      setError((e as Error).message || '加载题库失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void loadBank(paper); }, [paper]);

  const switchPaper = (p: PaperId) => {
    if (p === paper) return;
    setTemplateIdx(0);
    setResult(null);
    setSingle(null);
    setSingleQ('');
    setTopicSel([]); // 换卷后考点选项变化，清空已选
    setComboOpen(false); // 换卷后可行组合变了，收起
    setComboSel('');
    setLoading(true);
    setError('');
    setPaper(p);
  };

  const topics = useMemo(() => {
    const s = new Set<string>();
    for (const it of bank) if (it.topics[0]) s.add(it.topics[0]);
    return [...s].sort();
  }, [bank]);
  const marksOptions = useMemo(() => {
    const s = [...new Set(bank.map((b) => b.marks))];
    const total = (m: string) => (m.match(/\d+/g) || []).reduce((a, b) => a + Number(b), 0);
    return s.sort((a, b) => total(a) - total(b));
  }, [bank]);

  // 手动选择：正在替换的那道题 → 它的候选池（约束与「随机替换」完全一致：
  // 同分值块 / 同题型 / P4 同语料 / 当前考点范围 / 排除卷内已占用的题）
  // 题库里同一道题会按不同 variant 各存一行（qid 不同、文字相同）：按题面文字去重，避免「换一道」换出同一道题
  const textKey = (it: BankItem) => `${(it.statement ?? '').trim()}\n${it.stem.trim()}`;
  const pickSpec = useMemo(() => (
    pickQid && result ? result.slots.find((s) => s.items.some((x) => x.qid === pickQid))?.spec : undefined
  ), [pickQid, result]);
  const pickPool = useMemo(() => {
    if (!pickQid) return [];
    const taken = new Set<string>();
    const takenTexts = new Set<string>();
    if (mode === 'single') {
      if (single) { taken.add(single.qid); takenTexts.add(textKey(single)); }
    } else if (result) {
      for (const s of result.slots) {
        for (const x of s.items) {
          takenTexts.add(textKey(x)); // 同文不同卷号（variant 重复收录）也算已用
          if (x.qid !== pickQid) taken.add(x.qid);
        }
      }
    }
    return bank.filter((it) => {
      if (taken.has(it.qid) || takenTexts.has(textKey(it))) return false;
      if (topicSel.length && !it.topics.some((t) => topicSel.includes(t))) return false;
      // 单题布置：与「原题」保持相同分值格式（而不是沿用「任意分值」筛选，免得换掉后满分跟着变）
      if (mode === 'single') return !!single && it.marks === single.marks;
      if (!pickSpec) return false;
      return (!pickSpec.kind || it.kind === pickSpec.kind)
        && it.marks === pickSpec.marks
        && (!pickSpec.unit || p4UnitOf(it) === pickSpec.unit)
        && (mode === 'template' ? it.source.paper === paper : true);
    });
  }, [pickQid, mode, single, result, bank, topicSel, pickSpec, paper]);
  // 空搜索词时直接浏览候选池；键入关键词后按词检索（空格分词须全部命中）
  const pickMatched = useMemo(
    () => (pickQid ? (pickQuery.trim() ? searchBank(pickPool, pickQuery) : pickPool) : []),
    [pickQid, pickPool, pickQuery],
  );
  const pickHits = pickMatched.slice(0, SEARCH_LIMIT);

  // 目标凑分：当前卷可用的分值块（按考点筛选后）；「查看分值组合」用 feasibleCombos 列出可行组合
  const blocks = useMemo(() => markBlocksOf(bank, topicSel.length ? topicSel : undefined), [bank, topicSel]);
  const targetNum = Number(target);
  const targetValid = Number.isInteger(targetNum) && targetNum > 0;
  const comboList = useMemo(
    () => (comboOpen && targetValid ? feasibleCombos(blocks, targetNum, COMBO_MAX_ITEMS) : []),
    [comboOpen, targetValid, blocks, targetNum],
  );

  const resetSaved = () => { setSaveOpen(false); setSavedMsg(''); };

  const doAssemble = () => {
    if (!template) return;
    resetSaved();
    const res = assembleTemplate(bank, template, topicSel.length ? topicSel : undefined);
    const ok = res.slots.every((s) => s.items.length >= s.spec.count);
    setRawItems(res.slots.flatMap((s) => s.items));
    setFullRaw(res.total);
    setResult({ slots: res.slots, note: ok ? `组卷完成 · 总分 ${res.total}` : '题库不足：部分槽位未凑满' });
  };

  const doFree = () => {
    resetSaved();
    setComboOpen(false);
    setComboSel('');
    const t = Number(target) || 0;
    if (!targetValid) {
      setRawItems([]);
      setFullRaw(0);
      setResult({ slots: [], note: '请输入正整数满分（如 30）' });
      return;
    }
    const slots = assembleToTarget(bank, t, topicSel.length ? topicSel : undefined);
    setRawItems(slots ? slots.flatMap((s) => s.items) : []);
    setFullRaw(t);
    // 自动凑分选出的题目必须带回 result.slots：下方的题目列表只渲染 result.slots。
    // 成功却给空数组时，界面就只剩「凑分成功」一行字，看不到也保存不了选出的题。
    setResult({
      slots: slots ?? [],
      note: slots ? `凑分成功 · 目标 ${t}` : `无法用现有分值块凑出 ${t}（可放宽考点筛选）`,
    });
  };

  // 目标凑分：填满分 → 查看可行分值组合 → 教师选一个组合 → 按该组合抽题
  const showCombos = () => {
    resetSaved();
    const clearStale = () => { setResult(null); setRawItems([]); setFullRaw(0); };
    if (!targetValid) {
      setComboOpen(false);
      setComboSel('');
      clearStale();
      setError('请输入正整数满分（如 30）');
      return;
    }
    setError('');
    setComboSel('');
    const list = feasibleCombos(blocks, targetNum, COMBO_MAX_ITEMS);
    if (list.length === 0) {
      setComboOpen(false);
      clearStale();
      setError(`该满分无法凑出：${targetNum} 分（当前卷可用分值块：${blocks.map((b) => b.marks).join(' / ') || '无'}；可换个分值或放宽考点筛选）`);
      return;
    }
    setComboOpen(true);
  };

  // 选中某个组合后按它抽题：块内随机、互不重复（与手动填份数等价，只是份数由组合给定）
  const doComboPick = (c: MarkCombo) => {
    resetSaved();
    const clearStale = () => { setResult(null); setRawItems([]); setFullRaw(0); };
    const slots = assembleByCombo(bank, c.picks, topicSel.length ? topicSel : undefined);
    if (!slots) {
      clearStale();
      setError(`无法按所选组合抽题（目标 ${c.total} 分 · 共 ${c.count} 题），请换个组合或放宽考点`);
      return;
    }
    setRawItems(slots.flatMap((s) => s.items));
    setFullRaw(c.total);
    setResult({ slots, note: `已按所选分值组合抽题 · 共 ${c.count} 题 · 总分 ${c.total}` });
    setError('');
  };

  // 组合的展示串：按分值块从大到小排，如「26 分 1 道 + 4 分 1 道」
  const comboLabel = (c: MarkCombo): string => {
    const order = (m: string) => blocks.find((b) => b.marks === m)?.marksTotal ?? 0;
    return [...c.picks]
      .sort((a, b) => order(b.marks) - order(a.marks))
      .map((p) => `${p.marks} 分 ${p.count} 道`)
      .join(' + ');
  };
  const comboKey = (c: MarkCombo): string => [...c.picks].map((p) => `${p.marks}:${p.count}`).sort().join('|');

  // 手动选择：用教师从候选池里挑定的题替换指定题（与「随机替换」同一套约束，只是把「随机抽一道」换成「教师自己挑」）
  const replaceWith = (oldQid: string, pick: BankItem) => {
    if (!result) return;
    resetSaved();
    if (mode === 'single') {
      setSingle(pick);
      setRawItems([pick]);
      setFullRaw(pick.marksTotal);
      setResult({ slots: [], note: `已手动选题 · ${pick.marks} 分（${srcLabelFor(pick)}）` });
    } else {
      const idx = result.slots.findIndex((s) => s.items.some((x) => x.qid === oldQid));
      if (idx < 0) return;
      const slots = result.slots.map((s, i) => (
        i === idx ? { ...s, items: s.items.map((x) => (x.qid === oldQid ? pick : x)) } : s
      ));
      setResult({ ...result, slots, note: `${result.note} · 已手动替换 ${pick.marks} 分题` });
      setRawItems(slots.flatMap((s) => s.items));
    }
    setPickQid(null);
    setPickQuery('');
    setError('');
  };

  const doSingle = () => {
    resetSaved();
    const it = pickSingle(bank, paper, {
      marks: singleQ || undefined,
      topics: topicSel.length ? topicSel : undefined,
    });
    setSingle(it ?? null);
    setRawItems(it ? [it] : []);
    setFullRaw(it?.marksTotal ?? 0);
    setResult(it
      ? { slots: [], note: `已抽一题 · ${it.marks} 分（${it.source.session} QP${it.source.comp}${it.source.q ? ' Q' + it.source.q : ''}）` }
      : { slots: [], note: '未抽到符合条件的题（可放宽分值 / 考点）' });
  };

  const srcLabelFor = (it: BankItem) => `${it.source.session} QP${it.source.comp}${it.source.q ? ' Q' + it.source.q : ''}`;

  // 随机替换：在槽位内按同分值/题型从「当前未被占用」的题库中另抽一题
  const swapInSlot = (slotKey: string, oldQid: string) => {
    if (!result) return;
    const idx = result.slots.findIndex((s) => s.spec.key === slotKey);
    if (idx < 0) return;
    const spec = result.slots[idx].spec;
    const used = new Set(result.slots.flatMap((s) => s.items.map((it) => it.qid)));
    used.delete(oldQid);
    const usedTexts = new Set(result.slots.flatMap((s) => s.items.map(textKey)));
    const pool = bank.filter((it) =>
      !used.has(it.qid) &&
      !usedTexts.has(textKey(it)) &&
      (!spec.kind || it.kind === spec.kind) &&
      it.marks === spec.marks &&
      (!spec.unit || p4UnitOf(it) === spec.unit) &&
      (mode === 'template' ? it.source.paper === paper : true) &&
      (topicSel.length ? it.topics.some((t) => topicSel.includes(t)) : true),
    );
    const pick = [...pool].sort(() => Math.random() - 0.5)[0];
    if (!pick) {
      setError(`没有可替换的「${spec.label}」备选题（当前筛选范围已无可抽的 ${spec.marks} 分题）`);
      return;
    }
    const slots = result.slots.map((s, i) => (
      i === idx ? { ...s, items: s.items.map((it) => (it.qid === oldQid ? pick : it)) } : s
    ));
    setResult({ ...result, slots, note: `${result.note} · 已随机替换 ${pick.marks} 分题` });
    setRawItems(slots.flatMap((s) => s.items));
    resetSaved();
    setError('');
  };

  // 单题布置：按当前筛选条件排除本题另抽
  const swapSingle = (oldQid: string) => {
    const oldText = single ? textKey(single) : '';
    const it = pickSingle(bank.filter((b) => b.qid !== oldQid && textKey(b) !== oldText), paper, {
      marks: singleQ || undefined,
      topics: topicSel.length ? topicSel : undefined,
    });
    if (!it) {
      setError('该分值/考点下题库已没有其它题可抽');
      return;
    }
    setSingle(it);
    setRawItems([it]);
    setFullRaw(it.marksTotal);
    setResult({ slots: [], note: `已抽一题 · ${it.marks} 分（${it.source.session} QP${it.source.comp}${it.source.q ? ' Q' + it.source.q : ''}）` });
    resetSaved();
    setError('');
  };

  const dupKind = (it: BankItem): DupKind | null => dupKindOf(it, dupIdx);

  // 备选范围说明：让教师知道「手动选择」的题池是怎么限定的（与「随机替换」同一套约束）
  const pickScopeText = (spec: AssembleSlot['spec'] | undefined): string => {
    const bits: string[] = [`P${paper}`];
    if (mode === 'single') bits.push(single ? `${single.marks} 分` : '任意分值');
    else if (spec) {
      bits.push(`${spec.marks} 分`);
      if (mode === 'template') bits.push(spec.label);
      if (spec.unit) bits.push(spec.unit === 'media' ? 'Media 语料' : 'Globalisation 语料');
    }
    bits.push(topicSel.length ? `考点「${topicSel.join('、')}」` : '全部考点');
    return bits.join(' · ');
  };

  const renderItem = (it: BankItem, onSwap?: () => void) => {
    const dup = dupKind(it);
    const isPicking = pickQid === it.qid;
    return (
      <div className="card" key={it.qid} style={{ padding: '0.6rem 0.8rem', margin: '0.4rem 0' }}>
        <div className="row" style={{ gap: '0.35rem', alignItems: 'center', flexWrap: 'wrap' }}>
          <span className="badge">{srcLabelFor(it)}</span>
          <span className="badge warn">{it.marks} 分</span>
          <span className="badge review">{it.kind}</span>
          {dup === 'exact' && <span className="badge danger" title="与历史组卷记录中的题目完全相同">已出过</span>}
          {dup === 'similar' && <span className="badge warn" title="与历史组卷记录中的题目考同一最细考点">近考点</span>}
        </div>
        {it.statement && <p className="ppt-stmt" style={{ margin: '0.3rem 0 0.1rem' }}>{it.statement}</p>}
        <p className={it.statement ? 'muted' : ''} style={{ margin: '0.2rem 0 0', fontSize: '0.9rem' }}>{it.stem}</p>
        <div className="row" style={{ gap: '0.3rem', flexWrap: 'wrap', marginTop: '0.35rem', alignItems: 'center' }}>
          {it.topics.slice(-2).map((t) => <span key={t} className="ppt-tag" style={{ color: 'var(--c-stone)' }}>{t}</span>)}
          <span className="muted" style={{ fontSize: '0.75rem' }}>ms 见「试卷成绩」</span>
          {onSwap && (
            <span className="grp-item-actions">
              <button
                type="button"
                className="grp-btn grp-item-btn"
                title="在符合条件、且未被本卷其它题占用的题里随机换一道"
                onClick={onSwap}
              >
                随机替换
              </button>
              <button
                type="button"
                className={`grp-btn grp-item-btn ${isPicking ? 'active' : ''}`}
                title="自己搜索题库，挑一道来替换本题"
                aria-expanded={isPicking}
                onClick={() => {
                  setError('');
                  if (isPicking) { setPickQid(null); setPickQuery(''); }
                  else { setPickQid(it.qid); setPickQuery(''); }
                }}
              >
                手动选择
              </button>
            </span>
          )}
        </div>
        {isPicking && (
          <div className="grp-pick-panel">
            <div className="row" style={{ gap: '0.4rem', flexWrap: 'wrap', alignItems: 'center' }}>
              <input
                className="grp-input grp-search"
                type="search"
                autoFocus
                value={pickQuery}
                onChange={(e) => setPickQuery(e.target.value)}
                placeholder="输入关键词搜索题库（题干 / 观点句 / 考点 / 年份卷号，如「family S25」）"
                aria-label="搜索备选题"
              />
              {pickQuery.trim() !== '' && (
                <button type="button" className="grp-btn" onClick={() => setPickQuery('')}>清空搜索</button>
              )}
              <button type="button" className="grp-btn" onClick={() => { setPickQid(null); setPickQuery(''); }}>收起</button>
            </div>
            <p className="muted" style={{ fontSize: '0.8rem', margin: '0.35rem 0 0' }}>
              备选范围：{pickScopeText(pickSpec)}，排除本卷已用的题 · 共 {pickPool.length} 道备选题。多个关键词用空格分开须同时命中；点「选这道」即替换本题。
            </p>
            {pickPool.length === 0 ? (
              <p className="muted" style={{ fontSize: '0.85rem', margin: '0.4rem 0 0' }}>
                当前范围内没有可替换的备选题（可放宽考点筛选，或换一道题再试）。
              </p>
            ) : (
              <div className="grp-search-results">
                <div className="muted" style={{ fontSize: '0.85rem', margin: '0.4rem 0' }}>
                  {pickQuery.trim() === ''
                    ? (pickMatched.length > SEARCH_LIMIT
                      ? `共 ${pickMatched.length} 道备选题，先显示前 ${SEARCH_LIMIT} 道（可键入关键词缩小范围）`
                      : `共 ${pickMatched.length} 道备选题（也可键入关键词缩小范围）`)
                    : (pickMatched.length === 0
                      ? `没有找到匹配「${pickQuery.trim()}」的题目（可换个词）`
                      : `找到 ${pickMatched.length} 题${pickMatched.length > SEARCH_LIMIT ? `，先显示前 ${SEARCH_LIMIT} 题（可继续键入缩小范围）` : ''}`)}
                </div>
                {pickHits.map((cand) => {
                  const d = dupKind(cand);
                  return (
                    <div key={cand.qid} className="grp-search-hit">
                      <div className="row" style={{ gap: '0.35rem', alignItems: 'center', flexWrap: 'wrap' }}>
                        <span className="badge">{srcLabelFor(cand)}</span>
                        <span className="badge warn">{cand.marks} 分</span>
                        <span className="badge review">{cand.kind}</span>
                        {d === 'exact' && <span className="badge danger" title="与历史组卷记录中的题目完全相同">已出过</span>}
                        {d === 'similar' && <span className="badge warn" title="与历史组卷记录中的题目考同一最细考点">近考点</span>}
                        <button
                          type="button"
                          className="grp-go grp-pick-btn"
                          onClick={() => replaceWith(it.qid, cand)}
                        >
                          选这道
                        </button>
                      </div>
                      {cand.statement && <p className="ppt-stmt" style={{ margin: '0.3rem 0 0.1rem' }}>{cand.statement}</p>}
                      <p className={cand.statement ? 'muted' : ''} style={{ margin: '0.2rem 0 0', fontSize: '0.9rem' }}>{cand.stem}</p>
                      <div className="row" style={{ gap: '0.3rem', flexWrap: 'wrap', marginTop: '0.35rem' }}>
                        {cand.topics.slice(-2).map((t) => <span key={t} className="ppt-tag" style={{ color: 'var(--c-stone)' }}>{t}</span>)}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  const score = useMemo(() => {
    if (!rawItems.length || gt.length === 0) return null;
    const srcs = rawItems.map((it) => ({ series: it.source.session, comp: it.source.comp, weight: 1 }));
    const p1 = deriveRowsP1(gt, srcs, fullRaw);
    const entry = gt.find((e) => e.series === series);
    const compRow = entry?.components?.[`${paper}3`];
    const t: ThresholdRows = modeScore === 'p0' && compRow ? scaleThresholds(compRow, fullRaw) : p1;
    const aStarVal = aStar.trim() === '' ? null : Math.max(0, Math.round(Number(aStar) || 0));
    const rows = buildRows(t, fullRaw, aStarVal);
    const sRaw = Math.max(0, Number(sampleRaw) || 0);
    const conv = bandLinear(sRaw, fullRaw, rows);
    return { t, rows, conv, p0ok: !!compRow, p1, fullRaw };
  }, [rawItems, gt, series, modeScore, fullRaw, aStar, sampleRaw, paper]);

  const defaultTitle = () => {
    const pad = (n: number) => String(n).padStart(2, '0');
    const d = new Date();
    const base = mode === 'template'
      ? (template?.label ?? `Paper ${paper} 全卷`)
      : mode === 'single'
        ? (single ? `单题布置 · ${single.source.session} QP${single.source.comp}${single.source.q ? ' Q' + single.source.q : ''}（${single.marks} 分）` : '单题布置')
        : (comboSel ? '目标凑分（自选分值组合）' : '目标凑分');
    return `${base} ${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  const openSave = () => {
    setError('');
    setSaveTitle(defaultTitle());
    setSaveOpen(true);
  };

  const doSave = async () => {
    if (!result || !score) return;
    setSaving(true);
    setError('');
    try {
      const title = saveTitle.trim() || defaultTitle();
      await createGrouperRun({
        title,
        mode,
        paper,
        template_label: mode === 'template'
          ? (template?.label ?? null)
          : mode === 'single'
            ? (single ? `${single.source.session} QP${single.source.comp}${single.source.q ? ' Q' + single.source.q : ''}（${single.marks} 分）` : '单题布置')
            : (comboSel ? '目标凑分（自选分值组合）' : '目标凑分'),
        topic: topicSel.length ? topicSel.join('、') : null,
        slots: mode === 'single'
          ? (single ? [{ spec: { key: 'single', label: '单题布置', marks: single.marks, marksTotal: single.marksTotal, count: 1 }, items: [single] }] : [])
          : result.slots,
        full_raw: score.fullRaw,
        thresholds: { A: score.t.A, B: score.t.B, C: score.t.C, D: score.t.D, E: score.t.E },
        a_star: aStar.trim() === '' ? null : Math.max(0, Math.round(Number(aStar) || 0)),
        // 归属大纲：0495 的组卷短码不能落成 A1（见 db-migration-run-syllabus.sql）
        syllabus: activeSyllabus,
        created_by: authUser?.id ?? null,
      });
      setSavedMsg(`已保存「${title}」`);
      setSaveOpen(false);
      void loadDupIndex(); // 本卷计入历史，后续组卷即可提示重复
    } catch (e) {
      setError((e as Error).message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const doExport = () => {
    if (!result) return;
    const slots = mode === 'single'
      ? (single ? [{ spec: { key: 'single', label: '单题布置', marks: single.marks, marksTotal: single.marksTotal, count: 1 }, items: [single] }] : [])
      : result.slots;
    void exportPaperToDocx({
      title: defaultTitle(),
      mode,
      paper,
      templateLabel: mode === 'template' ? (template?.label ?? null) : mode === 'single' ? '单题布置' : (comboSel ? '目标凑分（自选分值组合）' : '目标凑分'),
      topic: topicSel.length ? topicSel.join('、') : null,
      slots,
      extraNote: paper === 4 && mode === 'template' ? 'Answer two questions in total, each from a different section.' : null,
    }).catch((e) => setError((e as Error).message || '导出失败'));
  };

  return (
    <div>
      <div className="card" style={{ marginBottom: '0.8rem' }}>
        <div className="row" style={{ alignItems: 'center' }}>
          <h3 style={{ margin: 0 }}>组卷器</h3>
          <span className="spacer" />
          {loading && <span className="muted" style={{ fontSize: '0.85rem' }}>加载题库中…</span>}
        </div>
        <p className="muted" style={{ marginTop: '0.4rem', fontSize: '0.85rem' }}>
          从历年真题题库选题组卷（真题模板 / 单题布置 / 目标凑分）。每道抽出的题都可以「随机替换」，也可以「手动选择」——输入关键词从题库里搜索后自己挑一道换上（同分值、同题型，不破坏卷面结构）。出卷后按题目真实来源与当次满分换算等第。
          需要正式考试的卷可「保存本卷」——之后到「试卷成绩」回访卷面、对照 ms 阅卷并登记学生成绩。
        </p>
        {error && (
          <div className="card" style={{ marginTop: '0.6rem', padding: '0.5rem 0.7rem', background: 'var(--warn-bg)', borderColor: 'var(--warn)' }}>
            {error}
          </div>
        )}
        <div className="row" style={{ gap: '0.4rem', flexWrap: 'wrap', marginTop: '0.7rem' }}>
          {(['template', 'single', 'free'] as Mode[]).map((m) => (
            <button key={m} className={`grp-btn ${mode === m ? 'active' : ''}`} onClick={() => { setMode(m); setResult(null); setRawItems([]); setFullRaw(0); setError(''); if (m !== 'free') { setComboOpen(false); setComboSel(''); } }}>
              {m === 'template' ? '真题模板' : m === 'single' ? '单题布置' : '目标凑分'}
            </button>
          ))}
          <span style={{ marginLeft: '0.5rem' }} />
          {[1, 2, 3, 4].map((p) => (
            <button key={p} className={`grp-btn ${paper === p ? 'active' : ''}`} onClick={() => switchPaper(p as PaperId)}>P{p}</button>
          ))}
          <span style={{ marginLeft: '0.5rem' }} />
          <span className="muted" style={{ fontSize: '0.85rem' }}>考点（可多选）：</span>
        </div>
        <div className="tag-filter" style={{ marginTop: '0.4rem' }}>
          <button className={topicSel.length === 0 ? 'active' : ''} onClick={() => { setTopicSel([]); setComboOpen(false); setComboSel(''); }}>全部</button>
          {topics.map((t) => (
            <button
              key={t}
              className={topicSel.includes(t) ? 'active' : ''}
              title={t}
              onClick={() => {
                setTopicSel((sel) => sel.includes(t) ? sel.filter((x) => x !== t) : [...sel, t]);
                setComboOpen(false); // 考点变了，可行组合要重算
                setComboSel('');
              }}
            >
              {t}
            </button>
          ))}
        </div>
        {mode === 'template' && paperTemplates.length > 0 && (
          <div className="row" style={{ gap: '0.4rem', flexWrap: 'wrap', marginTop: '0.6rem' }}>
            {paperTemplates.map((t, i) => (
              <button key={t.id} className={`grp-btn ${i === templateIdx ? 'active' : ''}`} onClick={() => setTemplateIdx(i)}>{t.label}</button>
            ))}
            <button className="grp-go" onClick={doAssemble}>自动组卷</button>
          </div>
        )}
        {mode === 'single' && (
          <div className="row" style={{ gap: '0.4rem', flexWrap: 'wrap', marginTop: '0.6rem' }}>
            <span className="muted" style={{ fontSize: '0.85rem' }}>分值：</span>
            <select className="grp-input" value={singleQ} onChange={(e) => setSingleQ(e.target.value)}>
              <option value="">任意</option>
              {marksOptions.map((m) => <option key={m} value={m}>{m} 分</option>)}
            </select>
            <button className="grp-go" onClick={doSingle}>抽一题</button>
          </div>
        )}
        {mode === 'free' && (
          <div style={{ marginTop: '0.6rem' }}>
            <div className="row" style={{ gap: '0.4rem', flexWrap: 'wrap', alignItems: 'center' }}>
              <span className="muted" style={{ fontSize: '0.85rem' }}>目标原始分：</span>
              <input
                className="grp-input" style={{ width: '4.5rem' }} value={target}
                onChange={(e) => {
                  setTarget(e.target.value);
                  setError('');
                  // 满分一改，之前的组合列表与成卷结果都过期了
                  if (comboOpen) setComboOpen(false);
                  if (comboSel) setComboSel('');
                  if (result) { setResult(null); setRawItems([]); setFullRaw(0); }
                }}
              />
              <button className="grp-go" onClick={doFree}>自动凑分</button>
              <button className="grp-btn" onClick={showCombos}>查看分值组合</button>
            </div>
            {comboOpen && comboList.length > 0 && (
              <div className="grp-combo-panel">
                <div className="row" style={{ alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: '0.9rem' }}>{targetNum} 分可由 {comboList.length} 种分值组合凑出</strong>
                  <span className="muted" style={{ fontSize: '0.78rem' }}>
                    （每题按分值块随机抽、互不重复；同一满分只列最多 {COMBO_MAX_ITEMS} 题的组合；点一个组合即按它抽题）
                  </span>
                </div>
                <div className="grp-combo-list" role="radiogroup" aria-label="可行分值组合">
                  {comboList.map((c) => {
                    const key = comboKey(c);
                    const on = comboSel === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        role="radio"
                        aria-checked={on}
                        className={`grp-combo-opt ${on ? 'active' : ''}`}
                        onClick={() => { setComboSel(key); doComboPick(c); }}
                      >
                        <span className="grp-combo-opt-main">{comboLabel(c)}</span>
                        <span className="muted grp-combo-opt-sub">共 {c.count} 题 · {c.total} 分</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            {comboOpen && comboList.length === 0 && targetValid && (
              <p className="muted" style={{ fontSize: '0.85rem', margin: '0.5rem 0 0' }}>
                该满分无法凑出（当前卷可用分值块：{blocks.map((b) => b.marks).join(' / ') || '无'}）。
              </p>
            )}
          </div>
        )}
        {mode === 'template' && template && (
          <p className="muted" style={{ fontSize: '0.85rem', margin: '0.5rem 0 0' }}>
            {template.label} · 槽位：{template.slots.map((s) => `${s.label}(${s.marks}${s.eitherOr ? '×2选1' : ''})`).join(' / ')}
          </p>
        )}
      </div>
      {result && <p className="badge success">{result.note}</p>}
      {result && !score && <p className="muted" style={{ fontSize: '0.85rem' }}>（暂无分数线数据，暂不能保存为试卷）</p>}
      {result && score && (
        <div className="row" style={{ gap: '0.4rem', flexWrap: 'wrap', margin: '0.5rem 0 0.6rem', alignItems: 'center' }}>
          {!saveOpen && <button className="grp-go" onClick={openSave}>保存本卷</button>}
          {!saveOpen && <button className="grp-btn" onClick={doExport} title="按 Mock Exam draft 版式生成 Word 卷面">导出 Word</button>}
          {!saveOpen && savedMsg && <span className="badge success">{savedMsg}</span>}
          {!saveOpen && savedMsg && onOpenResults && (
            <button className="grp-btn" onClick={onOpenResults}>去「试卷成绩」登记成绩</button>
          )}
          {saveOpen && (
            <div className="card" style={{ padding: '0.6rem 0.8rem', margin: 0, width: '100%' }}>
              <div className="row" style={{ gap: '0.4rem', flexWrap: 'wrap', alignItems: 'center' }}>
                <span className="muted" style={{ fontSize: '0.85rem' }}>卷名：</span>
                <input
                  className="grp-input" style={{ flex: '1 1 12rem', minWidth: '10rem' }}
                  value={saveTitle} onChange={(e) => setSaveTitle(e.target.value)}
                />
                <button className="grp-go" onClick={() => void doSave()} disabled={saving}>
                  {saving ? '保存中…' : '确认保存'}
                </button>
                <button className="grp-btn" onClick={() => setSaveOpen(false)}>取消</button>
              </div>
              <p className="muted" style={{ margin: '0.4rem 0 0', fontSize: '0.8rem' }}>
                卷面快照 + 当前分数线（满分 {score.fullRaw}，按「{modeScore === 'p1' ? '来源 P1' : 'P0 基线'}」口径）将上云保存；
                保存后到「试卷成绩」回访阅卷、登记学生卷面分并自动换算百分制。
              </p>
            </div>
          )}
        </div>
      )}
      {mode === 'template' && result && result.slots.map((s) => (
        <div key={s.spec.key} style={{ marginTop: '0.6rem' }}>
          <div className="collapse-head" style={{ fontSize: '0.95rem' }}>
            <span>{s.spec.label}</span>
            <span className="ppt-count">{s.items.length}/{s.spec.count}</span>
          </div>
          {s.items.length === 0 && <div className="muted" style={{ fontSize: '0.85rem' }}>该槽没有可用题</div>}
          {s.items.map((it) => renderItem(it, () => swapInSlot(s.spec.key, it.qid)))}
        </div>
      ))}
      {mode === 'free' && result && result.slots.length === 0 && <div className="empty-state">{result.note}</div>}
      {mode === 'free' && result && result.slots.length > 0 && result.slots.map((s) => (
        <div key={s.spec.key} style={{ marginTop: '0.6rem' }}>
          <div className="collapse-head" style={{ fontSize: '0.95rem' }}>
            <span>{`${s.spec.label} ×${s.items.length}`}</span>
          </div>
          {s.items.map((it) => renderItem(it, () => swapInSlot(s.spec.key, it.qid)))}
        </div>
      ))}
      {mode === 'single' && single && renderItem(single, () => swapSingle(single.qid))}

      {score && (
        <div className="card" style={{ marginTop: '1rem', padding: '0.8rem' }}>
          <div className="row" style={{ alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.4rem', marginBottom: '0.4rem' }}>
            <strong>分数线换算 · 当次满分 {fullRaw}</strong>
            <span style={{ display: 'inline-flex', gap: '0.3rem' }}>
              <button className={`grp-btn ${modeScore === 'p1' ? 'active' : ''}`} onClick={() => setModeScore('p1')}>按来源 P1</button>
              <button className={`grp-btn ${modeScore === 'p0' ? 'active' : ''}`} onClick={() => setModeScore('p0')}>P0 基线</button>
            </span>
          </div>
          {modeScore === 'p0' && (
            <div className="row" style={{ gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap', marginBottom: '0.4rem' }}>
              <span className="muted">gt 系列</span>
              <select className="grp-input" value={series} onChange={(e) => setSeries(e.target.value)}>
                {gt.map((g) => <option key={g.series} value={g.series}>{g.series}</option>)}
              </select>
              {score.p0ok
                ? <span className="muted">用 {paper}3（variant3）按满分比缩放到 {fullRaw}</span>
                : <span className="badge danger">该系列无 {paper}3 行</span>}
            </div>
          )}
          {modeScore === 'p1' && (
            <p className="muted" style={{ fontSize: '0.8rem', margin: '0 0 0.4rem' }}>
              按被选题真实来源聚合（每题 1 票）→ 套用满分 {fullRaw}
            </p>
          )}
          <table className="grp-score-table">
            <thead><tr><th>等级</th><th>原始分下限</th><th>换算（100 分制）</th></tr></thead>
            <tbody>
              {score.rows.map((r) => (
                <tr key={r.grade}>
                  <td>{r.grade}</td>
                  <td>
                    {r.grade === 'A*'
                      ? <input className="grp-input" placeholder="教师定" value={aStar} onChange={(e) => setAStar(e.target.value)} />
                      : (r.cieRaw ?? '—')}
                  </td>
                  <td>{r.schoolPct}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="row" style={{ gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap', marginTop: '0.5rem' }}>
            <span className="muted">原始分</span>
            <input className="grp-input" style={{ width: '4rem' }} value={sampleRaw} onChange={(e) => setSampleRaw(e.target.value)} />
            <span>→ <strong>{score.conv == null ? '（待填 A*）' : score.conv.toFixed(1)}</strong> / 100</span>
          </div>
        </div>
      )}
    </div>
  );
}

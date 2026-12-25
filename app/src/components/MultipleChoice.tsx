import { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { useStore, useStudySession, useCelebrateCheckIn, useElapsedTimer } from '../lib/store';
import { useRoundXp } from '../lib/xpSummary';
import XpGain from './XpGain';
import { shuffle, sample } from '../lib/shuffle';
import { maskAnswer } from '../lib/answers';
import PracticeScopeCard from './PracticeScopeCard';
import { filterByScope } from '../lib/scope';
import { usePracticeScope } from '../lib/usePracticeScope';
import type { VocabItem } from '../lib/types';
import ExtensionMaterial from './ExtensionMaterial';

interface Question {
  item: VocabItem;
  prompt: string;      // 题干文本
  promptLabel: string; // 题干标签：术语/释义/中文
  answer: string;      // 正确答案文本
  options: string[];   // 4个选项（含正确答案）
}

const QUESTION_COUNT = 10;

function buildQuestion(item: VocabItem, pool: VocabItem[]): Question {
  // 随机决定方向：给术语选释义 / 给释义选术语 / 给中文选术语
  const dirs: ('term2def' | 'def2term' | 'cn2term')[] = ['term2def', 'def2term'];
  if (item.chinese) dirs.push('cn2term');
  const dir = dirs[Math.floor(Math.random() * dirs.length)];

  let prompt: string, answer: string, promptLabel: string, optionSource: 'term' | 'def';
  const maskedDef = (it: VocabItem) => maskAnswer(it, it.definition);
  if (dir === 'term2def') {
    prompt = item.term;
    answer = maskedDef(item);
    promptLabel = '术语';
    optionSource = 'def';
  } else if (dir === 'def2term') {
    prompt = maskedDef(item);
    answer = item.term;
    promptLabel = '释义';
    optionSource = 'term';
  } else {
    prompt = item.chinese;
    answer = item.term;
    promptLabel = '中文';
    optionSource = 'term';
  }

  // 取干扰项：同一类型（学者用名字作选项，术语视情况）
  const distractors = pool
    .filter((p) => p.id !== item.id && p.type === item.type) // 干扰项只取同类型
    .map((p) => (optionSource === 'term' ? p.term : maskedDef(p)))
    .filter((t) => t && t !== answer)
    .filter((t, i, arr) => arr.indexOf(t) === i);

  const wrong = sample(distractors, 3);
  const options = shuffle([answer, ...wrong]);
  return { item, prompt, promptLabel, answer, options };
}

export default function MultipleChoice() {
  const { scopedVocab: vocab, recordItem, categories } = useStore();
  const [typeFilter, setTypeFilter] = useState<'all' | 'term' | 'scholar'>('all');
  const [questions, setQuestions] = useState<Question[]>([]);
  const [qi, setQi] = useState(0);
  const [picked, setPicked] = useState<string | null>(null);
  const [score, setScore] = useState(0);
  // 开始做题后才计时（筛选/准备阶段不计）。⚠ 做完最后一题进入结算屏后**不再计时** ——
  //   否则「挂在完成页」也会白攒本地时长（与服务端口径差得更远，见 checkin-time-v2）。
  useStudySession(questions.length > 0 && qi < questions.length);
  // 每题用时（随 XP 事件上报）。起点在 start() 与每次 next()，结算在 pick()。
  const timer = useElapsedTimer();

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
    const pool = filtered.filter((i) => i.definition && i.term);
    if (pool.length < 4) return;
    const chosen = sample(pool, Math.min(QUESTION_COUNT, pool.length));
    setQuestions(chosen.map((item) => buildQuestion(item, pool)));
    setQi(0);
    setPicked(null);
    setScore(0);
    timer.reset(); // 第一题的用时从此刻起算，不含前面的筛选/准备
  }, [filtered, timer]);

  // 弹窗主按钮「用推荐范围开始练习」：新范围生效后自动开始一轮
  const startTickRef = useRef(0);
  useEffect(() => {
    if (pscope.startTick > startTickRef.current) {
      startTickRef.current = pscope.startTick;
      start();
    }
  }, [pscope.startTick, start]);

  const q = questions[qi];

  const pick = (opt: string) => {
    if (picked) return;
    setPicked(opt);
    const correct = opt === q.answer;
    if (correct) setScore((s) => s + 1);
    // lap() 结算并重置：本题用时 = 从上一题起点到此刻
    recordItem(q.item.id, correct, 'choice', { elapsedMs: timer.lap() });
  };

  const next = () => {
    setQi((i) => i + 1);
    setPicked(null);
    // 看正误与解析、再点按钮的这段时间不该算进下一题的作答用时
    timer.reset();
  };

  useCelebrateCheckIn(questions.length > 0 && !q);
  const xpGain = useRoundXp(questions.length > 0 && !q);

  if (vocab.length === 0) {
    return <div className="empty-state"><div className="big">☑</div><p>请先导入词汇表</p></div>;
  }

  if (questions.length === 0) {
    return (
      <div>
        <h1>选择题测验</h1>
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
          <p>每轮 {QUESTION_COUNT} 题，四选一。方向随机（术语↔释义↔中文）。</p>
          <button className="primary" onClick={start} disabled={filtered.length < 4}>
            {filtered.length < 4 ? '至少需要 4 条词汇' : '开始测验'}
          </button>
        </div>
      </div>
    );
  }

  if (!q) {
    return (
      <div className="card center">
        <h2>测验完成！</h2>
        <p className="muted">得分：{score} / {questions.length}</p>
        <XpGain gain={xpGain} />
        <div className="progress-bar" style={{ maxWidth: 300, margin: '1rem auto' }}>
          <div style={{ width: `${(score / questions.length) * 100}%` }} />
        </div>
        <button className="primary" onClick={start}>再来一轮</button>
      </div>
    );
  }

  return (
    <div>
      <div className="mc-topbar">
        <button className="mc-back" onClick={() => setQuestions([])}>← 返回</button>
        <span className="mc-progress" aria-hidden>
          <span className="mc-progress-fill" style={{ width: `${(qi / questions.length) * 100}%` }} />
        </span>
        <span className="mc-meta">第 {qi + 1} / {questions.length} 题 · 答对 {score}</span>
      </div>

      <div className="mc-prompt card">
        <div className="muted" style={{ fontSize: '0.85rem' }}>根据{q.promptLabel}选择正确答案</div>
        <h1 className="mc-term">{q.prompt}</h1>
        <div className="grid" style={{ gap: '0.5rem' }}>
          {q.options.map((opt) => {
            const isCorrect = opt === q.answer;
            const isPicked = opt === picked;
            let cls = 'option-btn';
            if (picked) {
              if (isCorrect) cls += ' correct';
              else if (isPicked) cls += ' wrong';
            }
            return (
              <button key={opt} className={cls} onClick={() => pick(opt)} disabled={!!picked}>
                <span className={`mark ${picked && isCorrect ? 'correct' : picked && isPicked ? 'wrong' : ''}`}>
                  {String.fromCharCode(65 + q.options.indexOf(opt))}
                </span>
                <span>{opt}</span>
              </button>
            );
          })}
        </div>
      </div>

      {picked && (() => {
        const correct = picked === q.answer;
        return (
          <div className="mc-explain">
            <div className={`mc-verdict ${correct ? 'ok' : 'no'}`}>
              {correct ? '✓ 答对了' : '✗ 答错了'}
            </div>
            <div className="mc-explain-term">
              <strong>{q.item.term}</strong>
              {q.item.chinese && <span className="mc-explain-cn"> · {q.item.chinese}</span>}
            </div>
            <div className="mc-explain-def">{q.item.definition}</div>
            <ExtensionMaterial doc={q.item.extension} />
            <div className="row" style={{ marginTop: '0.9rem', justifyContent: 'flex-end' }}>
              <button className="primary" onClick={next}>
                {qi >= questions.length - 1 ? '查看结果' : '下一题 →'}
              </button>
            </div>
          </div>
        );
      })()}
    </div>
  );
}

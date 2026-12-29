// 随堂测验 / 作业：抽题、题目快照生成、判分、密码生成、乱序
import type { VocabItem, Quiz, QuizSubmission, QuizQuestion, QuizQuestionType, QuizKind, QuizPair, PracticeMode, StatQuestion, QuizQuestionStat } from './types';
import { shuffle, sample } from './shuffle';
import { maskAnswer, isCorrectAnswer, pickSpellingPrompt } from './answers';
import { generateCrossword, type Clue as CrosswordClue } from './crossword';
import { resolveStatQuestions, resolveStatQuestionsExplicit, ensureDistractors, normalizeStatInput, acceptedForBlank } from './statQuestions';

// 数据题型（统计例证挖空）：数据填空 / 数据选择
export function isStatType(t: QuizQuestionType): t is 'stat_fill' | 'stat_choice' {
  return t === 'stat_fill' || t === 'stat_choice';
}

/** 题型 → 掌握度 / XP 记账用的练习模式（统计题复用现有模式，不新增 DB 枚举） */
export function quizTypeToPracticeMode(t: QuizQuestionType): PracticeMode {
  if (t === 'stat_fill') return 'cloze';
  if (t === 'stat_choice') return 'choice';
  return t as PracticeMode;
}

// 生成 4 位数字密码（0000–9999 全段可用；查重交由云端唯一约束兜底，冲突时由调用方重试）
// ⚠ 必须补前导零：若只取 `String(n)`，`0123` 会变成 `"123"`，而学生端输入框固定 4 位
//   （`replace(/\D/g,'').slice(0,4)`）→ 永远对不上。容量因此从 9000 提到 10000。
export function generateCode(): string {
  return String(Math.floor(Math.random() * 10000)).padStart(4, '0');
}

// 将词条按题型构造成一道「题目快照」
function buildQuestion(item: VocabItem, type: QuizQuestionType, pool: VocabItem[], idx: number): QuizQuestion {
  const maskedDef = maskAnswer(item, item.definition);
  const base = {
    id: `q${idx}`,
    type,
    itemId: item.id,
    itemType: item.type,
    term: item.term,
    aliases: item.aliases,
    chinese: item.chinese,
    definition: maskedDef,
  };
  // 干扰项只取同类型词条（术语题只出术语、学者题只出学者），
  // 否则学生按类型一眼排除选项；再优先同 paper，不够补其他 paper
  const samePaper = pool.filter((p) => p.id !== item.id && p.type === item.type && p.paper === item.paper);
  const restPaper = pool.filter((p) => p.id !== item.id && p.type === item.type && p.paper !== item.paper);

  if (type === 'spelling') {
    // 题干在「中文」与「脱敏英文释义」之间随机取一（不再中文优先）——
    // 见《实时多人在线功能规划.md》第七节「配套的存量改造」
    const { text, label } = pickSpellingPrompt(item);
    return {
      ...base,
      type: 'spelling',
      prompt: text,
      promptLabel: label,
    };
  }
  // choice（matching 由 buildMatchingBlock 单独处理）
  const dirs: ('term2def' | 'def2term' | 'cn2term')[] = ['term2def', 'def2term'];
  if (item.chinese) dirs.push('cn2term');
  const dir = dirs[Math.floor(Math.random() * dirs.length)];
  let prompt: string, answer: string, promptLabel: string, optionSource: 'term' | 'def';
  if (dir === 'term2def') {
    prompt = item.term;
    answer = maskedDef;
    promptLabel = '术语';
    optionSource = 'def';
  } else if (dir === 'def2term') {
    prompt = maskedDef;
    answer = item.term;
    promptLabel = '释义';
    optionSource = 'term';
  } else {
    prompt = item.chinese;
    answer = item.term;
    promptLabel = '中文';
    optionSource = 'term';
  }
  const pick = (src: VocabItem[]) => src
    .map((p) => (optionSource === 'term' ? p.term : maskAnswer(p, p.definition)))
    .filter((t) => t && t !== answer)
    .filter((t, i, arr) => arr.indexOf(t) === i);
  const wrong = [...pick(samePaper), ...pick(restPaper)].slice(0, 3);
  const options = shuffle([answer, ...wrong]);
  return {
    ...base,
    type: 'choice',
    prompt,
    promptLabel,
    options,
    answerIndex: options.indexOf(answer),
  };
}

// 生成匹配块：一组术语↔释义配对（pairs）
function buildMatchingBlock(items: VocabItem[], idx: number): QuizQuestion {
  const pairs = items.map((it) => ({
    itemId: it.id,
    term: it.term,
    definition: maskAnswer(it, it.definition),
  }));
  return {
    id: `q${idx}`,
    type: 'matching',
    itemId: pairs[0].itemId,
    itemType: 'term',
    term: '',
    chinese: '',
    definition: '',
    prompt: '将左侧术语与右侧释义一一配对',
    promptLabel: '匹配',
    pairs,
  };
}

// 生成填字块：把一个词条集合排成一盘网格。
// 生成器（crossword.ts）会自己从集合里挑「能交叉进网格」的词，排不进去的词会剩下 ——
// 这些词**不能悄悄丢掉**（教师按词数布置作业，丢词等于少考），
// 因此在 buildQuizQuestions 里把剩下的词降级为选择题（决策八：「仍失败则降级为其他题型」）。
function buildCrosswordBlock(
  items: VocabItem[],
  idx: number,
): { question: QuizQuestion; leftover: VocabItem[] } | null {
  // 网格排布带随机性：重试几次取「放进去最多」的那一盘（同一批词重试不会消耗额外代价）。
  // 实测 8 词一批单次排布常见只放进 6 个，多试几次能明显减少「降级为选择题」的词数。
  let best: ReturnType<typeof generateCrossword> = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const p = generateCrossword(items, CROSSWORD_WORDS_PER_BLOCK);
    if (!p) continue;
    if (!best || p.clues.length > best.clues.length) best = p;
    if (best.clues.length >= items.length) break;
  }
  if (!best || best.clues.length < CROSSWORD_MIN_CLUES) return null;

  const used = new Set(best.clues.map((c) => c.id));
  const firstItem = items.find((it) => it.id === best!.clues[0].id);
  const question: QuizQuestion = {
    id: `q${idx}`,
    type: 'crossword',
    // 块型题没有单一词条：itemId 取首个线索（与 matching 取首对同口径）
    itemId: best.clues[0].id,
    itemType: firstItem?.type ?? 'term',
    term: '',
    chinese: '',
    definition: '',
    prompt: `按横向 / 纵向线索填写英文答案（本盘 ${best.clues.length} 个词，每词 1 分）`,
    promptLabel: '线索',
    crossword: best,
  };
  return { question, leftover: items.filter((it) => !used.has(it.id)) };
}

// 生成数据题快照（stat_fill / stat_choice）
function buildStatQuestion(
  item: VocabItem,
  stat: StatQuestion,
  type: 'stat_fill' | 'stat_choice',
  idx: number,
): QuizQuestion {
  const answers = stat.answers;
  const distractors = ensureDistractors({ id: stat.id, answers, distractors: stat.distractors });
  const statSnap: QuizQuestionStat = {
    statId: stat.id,
    stem: stat.stem,
    context: stat.context,
    answers,
    accepted: stat.accepted,
    distractors,
    sourceLabel: item.term,
    explanation: stat.explanation,
  };
  const base: QuizQuestion = {
    id: `q${idx}`,
    type,
    itemId: item.id,
    itemType: item.type,
    term: item.term,
    aliases: item.aliases,
    chinese: item.chinese,
    definition: item.definition,
    prompt: stat.stem,
    promptLabel: type === 'stat_fill' ? '数据填空' : '数据选择',
    stat: statSnap,
  };
  if (type === 'stat_fill') return base;
  const correct = answers.join('; ');
  const wrong = [...new Set(distractors.map((d) => d.join('; ')).filter((t) => t !== correct))].slice(0, 3);
  const options = shuffle([correct, ...wrong]);
  return { ...base, options, answerIndex: options.indexOf(correct) };
}

// 按勾选题型均匀随机分配：把词条依次（洗牌后）分配到题型序列
function assignTypes(items: VocabItem[], types: QuizQuestionType[]): QuizQuestionType[] {
  if (types.length === 0) return [];
  const seq: QuizQuestionType[] = [];
  for (let i = 0; i < items.length; i++) {
    seq.push(types[i % types.length]);
  }
  return shuffle(seq); // 洗牌后仍保持题型数量均匀
}

// 每个匹配块的对数（与原 Matching.tsx 练习一致）
export const PAIRS_PER_BLOCK = 6;

// 每盘填字的目标词数（决策八：一次作业通常 ≥20 词，取其中 6-8 个词成一块）。
// 生成器排不下的词不会丢失，会降级为选择题（见 buildCrosswordBlock）。
export const CROSSWORD_WORDS_PER_BLOCK = 8;
// 一盘网格至少要有几个词才算成立；低于此值整批词降级为选择题，
// 避免出现「1-2 个词、根本没交叉」的残盘。
export const CROSSWORD_MIN_CLUES = 3;

export interface BuildQuizOptions {
  /** 逐条指定题型（教师编辑时选）；缺省 = 按勾选题型随机分配 */
  itemTypes?: Record<string, QuizQuestionType> | null;
}

// 生成整份题目的快照：items 为选中的词条，types 为勾选题型，pool 为干扰项来源（全库）
// matching 词条每 PAIRS_PER_BLOCK 个组成一个「配对块」；尾部不足 2 个的转为选择题
// crossword 同理每 CROSSWORD_WORDS_PER_BLOCK 个词成一盘；排不进网格的词降级为选择题
// 默认路径（无逐条指定、无数据题型）与原逻辑完全一致。
export function buildQuizQuestions(
  items: VocabItem[],
  types: QuizQuestionType[],
  pool: VocabItem[],
  opts: BuildQuizOptions = {},
): QuizQuestion[] {
  const overrides = opts.itemTypes ?? {};
  const hasOverrides = items.some((it) => overrides[it.id] !== undefined);
  const hasStatType = types.some(isStatType) || Object.values(overrides).some((t) => isStatType(t));
  if (hasOverrides || hasStatType) return buildQuizQuestionsCustom(items, types, pool, overrides);
  return buildQuizQuestionsDefault(items, types, pool);
}

// 默认路径（原逻辑）
function buildQuizQuestionsDefault(items: VocabItem[], types: QuizQuestionType[], pool: VocabItem[]): QuizQuestion[] {
  const typeSeq = assignTypes(items, types);
  const questions: QuizQuestion[] = [];
  let matchingBuffer: VocabItem[] = [];
  let crosswordBuffer: VocabItem[] = [];
  let idx = 0;

  const flushMatching = () => {
    while (matchingBuffer.length >= 2) {
      const chunk = matchingBuffer.splice(0, PAIRS_PER_BLOCK);
      questions.push(buildMatchingBlock(chunk, idx++));
    }
    if (matchingBuffer.length === 1) {
      questions.push(buildQuestion(matchingBuffer[0], 'choice', pool, idx++));
      matchingBuffer = [];
    }
  };

  const flushCrossword = () => {
    while (crosswordBuffer.length > 0) {
      const chunk = crosswordBuffer.splice(0, CROSSWORD_WORDS_PER_BLOCK);
      const built = buildCrosswordBlock(chunk, idx);
      if (!built) {
        // 排不出网格（词太少或无法交叉）：整批降级为选择题，保证这些词仍被考到
        for (const it of chunk) questions.push(buildQuestion(it, 'choice', pool, idx++));
        continue;
      }
      questions.push(built.question);
      idx++;
      for (const it of built.leftover) questions.push(buildQuestion(it, 'choice', pool, idx++));
    }
  };

  for (let i = 0; i < items.length; i++) {
    const t = typeSeq[i];
    if (t === 'matching') {
      matchingBuffer.push(items[i]);
      if (matchingBuffer.length >= PAIRS_PER_BLOCK) {
        questions.push(buildMatchingBlock(matchingBuffer.splice(0, PAIRS_PER_BLOCK), idx++));
      }
    } else if (t === 'crossword') {
      crosswordBuffer.push(items[i]);
      if (crosswordBuffer.length >= CROSSWORD_WORDS_PER_BLOCK) flushCrossword();
    } else {
      questions.push(buildQuestion(items[i], t, pool, idx++));
    }
  }
  flushMatching();
  flushCrossword();

  return questions;
}

// 自定义路径：逐条指定题型 + 数据题型（含匹配补齐、数据题不可用回退）
function buildQuizQuestionsCustom(
  items: VocabItem[],
  types: QuizQuestionType[],
  pool: VocabItem[],
  overrides: Record<string, QuizQuestionType>,
): QuizQuestion[] {
  // 自动分配的口径：词条本身有可用数据题（统计例证 unit 自动推导，或教师定稿）
  const statOk = (it: VocabItem) => resolveStatQuestions(it).length > 0;
  const nonStatChecked = types.filter((t) => !isStatType(t));
  const statChecked = types.filter(isStatType);
  /** 自动分配时被分到数据题型的词条（匹配补齐时尽量不动它们） */
  const autoStatIds = new Set<string>();

  const explicit = new Map<string, QuizQuestionType>();
  const autoItems: VocabItem[] = [];
  for (const it of items) {
    const ov = overrides[it.id];
    if (ov) {
      let t: QuizQuestionType = ov;
      // 逐条显式指定数据题型：只要原文检测得到可挖空数据（或教师定稿）就照做；
      // 教师定为「不出数据题」（空数组）或原文确实没有数据 → 回退选择题
      if (isStatType(t) && resolveStatQuestionsExplicit(it).length === 0) t = 'choice';
      explicit.set(it.id, t);
    } else {
      autoItems.push(it);
    }
  }

  // 未指定词条：有数据题的词条优先出数据题，只在教师勾选的数据题型间均匀分配，
  // 不再轮流分到常规题型；没有数据题的词条只在勾选的常规题型里均匀分配。
  // 教师没勾任何数据题型时保持原逻辑：所有词条按全部勾选题型轮转。
  const autoPool = shuffle(autoItems);
  const typeOf = new Map<string, QuizQuestionType>();
  if (autoPool.length > 0) {
    if (statChecked.length > 0) {
      const statItems = autoPool.filter(statOk);
      const normalItems = autoPool.filter((it) => !statOk(it));
      for (const it of statItems) autoStatIds.add(it.id);
      const statSeq = shuffle(statItems.map((_, i) => statChecked[i % statChecked.length]));
      statItems.forEach((it, i) => typeOf.set(it.id, statSeq[i]));
      if (normalItems.length > 0) {
        if (nonStatChecked.length === 0) {
          // 只勾了数据题型（或常规题型里没有能用于普通词条的）：没有数据题的词条回退选择题
          normalItems.forEach((it) => typeOf.set(it.id, 'choice'));
        } else {
          const normalSeq = shuffle(normalItems.map((_, i) => nonStatChecked[i % nonStatChecked.length]));
          normalItems.forEach((it, i) => typeOf.set(it.id, normalSeq[i]));
        }
      }
    } else if (types.length > 0) {
      autoPool.forEach((it, i) => typeOf.set(it.id, types[i % types.length]));
    } else {
      autoPool.forEach((it) => typeOf.set(it.id, 'choice'));
    }
  }
  for (const [id, t] of explicit) typeOf.set(id, t);

  // 指定匹配的词条进匹配组；不足 6 的倍数从未手动指定词条随机补齐（补入者移出自动池）
  const explicitMatching = [...explicit.values()].filter((t) => t === 'matching').length;
  let matchingCount = items.filter((it) => typeOf.get(it.id) === 'matching').length;
  if (explicitMatching > 0 && matchingCount > 0 && matchingCount % PAIRS_PER_BLOCK !== 0) {
    const need = PAIRS_PER_BLOCK - (matchingCount % PAIRS_PER_BLOCK);
    const candidates = autoItems.filter((it) => typeOf.get(it.id) !== 'matching');
    const ordered = [
      ...shuffle(candidates.filter((it) => typeOf.get(it.id) !== 'crossword' && !autoStatIds.has(it.id))),
      ...shuffle(candidates.filter((it) => typeOf.get(it.id) !== 'crossword' && autoStatIds.has(it.id))),
      ...shuffle(candidates.filter((it) => typeOf.get(it.id) === 'crossword' && !autoStatIds.has(it.id))),
      ...shuffle(candidates.filter((it) => typeOf.get(it.id) === 'crossword' && autoStatIds.has(it.id))),
    ];
    for (const f of ordered.slice(0, need)) typeOf.set(f.id, 'matching');
    matchingCount = items.filter((it) => typeOf.get(it.id) === 'matching').length;
  }

  const questions: QuizQuestion[] = [];
  let matchingBuffer: VocabItem[] = [];
  let crosswordBuffer: VocabItem[] = [];
  let idx = 0;

  const flushMatching = () => {
    while (matchingBuffer.length >= 2) {
      const chunk = matchingBuffer.splice(0, PAIRS_PER_BLOCK);
      questions.push(buildMatchingBlock(chunk, idx++));
    }
    if (matchingBuffer.length === 1) {
      questions.push(buildQuestion(matchingBuffer[0], 'choice', pool, idx++));
      matchingBuffer = [];
    }
  };

  const flushCrossword = () => {
    while (crosswordBuffer.length > 0) {
      const chunk = crosswordBuffer.splice(0, CROSSWORD_WORDS_PER_BLOCK);
      const built = buildCrosswordBlock(chunk, idx);
      if (!built) {
        for (const it of chunk) questions.push(buildQuestion(it, 'choice', pool, idx++));
        continue;
      }
      questions.push(built.question);
      idx++;
      for (const it of built.leftover) questions.push(buildQuestion(it, 'choice', pool, idx++));
    }
  };

  for (const it of items) {
    const t = typeOf.get(it.id) ?? 'choice';
    if (t === 'matching') {
      matchingBuffer.push(it);
      if (matchingBuffer.length >= PAIRS_PER_BLOCK) {
        questions.push(buildMatchingBlock(matchingBuffer.splice(0, PAIRS_PER_BLOCK), idx++));
      }
    } else if (t === 'crossword') {
      crosswordBuffer.push(it);
      if (crosswordBuffer.length >= CROSSWORD_WORDS_PER_BLOCK) flushCrossword();
    } else if (isStatType(t)) {
      const stats = resolveStatQuestionsExplicit(it);
      if (stats.length === 0) questions.push(buildQuestion(it, 'choice', pool, idx++));
      else questions.push(buildStatQuestion(it, stats[0], t, idx++));
    } else {
      questions.push(buildQuestion(it, t, pool, idx++));
    }
  }
  flushMatching();
  flushCrossword();
  return questions;
}

// 计算一份题目的总评分点数（拼写/选择每题 1 点；匹配块每对 1 点；填字每词 1 点）
export function totalPoints(questions: QuizQuestion[]): number {
  return questions.reduce((sum, q) => {
    if (q.type === 'matching' && q.pairs) return sum + q.pairs.length;
    if (q.type === 'crossword' && q.crossword) return sum + q.crossword.clues.length;
    return sum + 1;
  }, 0);
}

// 随机抽题：从池中抽 n 条（需含释义与术语）
export function sampleItems(pool: VocabItem[], n: number): VocabItem[] {
  const usable = pool.filter((i) => i.definition && i.term);
  return sample(usable, Math.min(n, usable.length));
}

// ===== 纵横填字（块型题，逐词判分） =====
//
// 作答存储用「逐格键」而不是「逐线索字符串」：
//   answers[`cw:${q.id}:${row},${col}`] = 'A'
// 理由：同一格可能同时属于横向与纵向两条线索，逐线索存会出现**交叉格两个值不一致**；
// 逐格存则天然一致，且恢复草稿时直接把格子铺回去即可。
// 键里带 q.id：不同填字块都有 (0,0) 格，不带题号会互相覆盖。
const CROSSWORD_CELL_PREFIX = 'cw';

export function crosswordCellKey(qid: string, row: number, col: number): string {
  return `${CROSSWORD_CELL_PREFIX}:${qid}:${row},${col}`;
}

/** 取某条线索当前填写的字母串（未填的格按空字符占位，长度恒等于答案长度） */
export function crosswordClueInput(
  q: QuizQuestion,
  clue: CrosswordClue,
  answers: Record<string, string | number>,
): string {
  let out = '';
  for (let i = 0; i < clue.answer.length; i++) {
    const r = clue.direction === 'across' ? clue.row : clue.row + i;
    const c = clue.direction === 'across' ? clue.col + i : clue.col;
    out += String(answers[crosswordCellKey(q.id, r, c)] ?? '').toUpperCase();
  }
  return out;
}

/** 逐词结果：供判分、入账、错题榜、答卷详情共用同一口径 */
export function crosswordClueResults(
  q: QuizQuestion,
  answers: Record<string, string | number>,
): { clue: CrosswordClue; input: string; correct: boolean }[] {
  if (q.type !== 'crossword' || !q.crossword) return [];
  return q.crossword.clues.map((clue) => {
    const input = crosswordClueInput(q, clue, answers);
    return { clue, input, correct: input === clue.answer.toUpperCase() };
  });
}

/** 填字块答对的词数（每个词 1 分，与 totalPoints 口径一致） */
export function crosswordCorrectCount(q: QuizQuestion, answers: Record<string, string | number>): number {
  return crosswordClueResults(q, answers).reduce((n, r) => n + (r.correct ? 1 : 0), 0);
}

// 判断单道题的作答是否正确（choice 传下标，spelling 传文本；matching/crossword 块不适用，走各自的逐项函数）
export function isAnswerCorrect(q: QuizQuestion, answer: string | number | undefined | null): boolean {
  if (q.type === 'choice') {
    const idx = Number(answer);
    return Number.isInteger(idx) && idx === q.answerIndex;
  }
  if (q.type === 'stat_choice') {
    const idx = Number(answer);
    return Number.isInteger(idx) && idx === q.answerIndex;
  }
  if (q.type === 'stat_fill') {
    // 整题全对才得 1 分：每一空都必须命中该空的可接受答案（answers + accepted）
    if (!q.stat || answer === undefined || answer === null || answer === '') return false;
    const parts = String(answer).split('\u0001');
    const ans = q.stat.answers ?? [];
    if (parts.length !== ans.length) return false;
    for (let i = 0; i < ans.length; i++) {
      const v = normalizeStatInput(parts[i]);
      if (!v) return false;
      if (!acceptedForBlank(q.stat, i).includes(v)) return false;
    }
    return true;
  }
  if (answer === undefined || answer === null || answer === '') return false;
  const asItem: VocabItem = {
    id: q.itemId,
    type: q.itemType,
    term: q.term,
    chinese: q.chinese,
    definition: q.definition,
    paper: '',
    category: '',
    aliases: q.aliases,
  };
  return isCorrectAnswer(asItem, String(answer));
}

// 匹配块：学生答对的对数（answers[术语itemId] === 自身 itemId 即配对正确）
export function matchingCorrectCount(q: QuizQuestion, answers: Record<string, string | number>): number {
  if (q.type !== 'matching' || !q.pairs) return 0;
  return q.pairs.reduce((n, p) => n + (answers[p.itemId] === p.itemId ? 1 : 0), 0);
}

// 学生作答的展示文本（choice 转成选项文本；spelling 原样）
export function answerText(q: QuizQuestion, answer: string | number | undefined | null): string {
  if (answer === undefined || answer === null || answer === '') return '';
  if (q.type === 'choice') {
    const idx = Number(answer);
    return Number.isInteger(idx) && q.options ? (q.options[idx] ?? '') : '';
  }
  if (q.type === 'stat_choice') {
    const idx = Number(answer);
    return Number.isInteger(idx) && q.options ? (q.options[idx] ?? '') : '';
  }
  if (q.type === 'stat_fill') {
    return String(answer).split('\u0001').join(' ; ');
  }
  return String(answer);
}

// 正确答案的展示文本
export function correctAnswerText(q: QuizQuestion): string {
  if (q.type === 'choice') {
    return q.options && q.answerIndex != null ? (q.options[q.answerIndex] ?? '') : q.term;
  }
  if (q.type === 'stat_choice') {
    return q.options && q.answerIndex != null ? (q.options[q.answerIndex] ?? '') : (q.stat?.answers ?? []).join('; ');
  }
  if (q.type === 'stat_fill') {
    return (q.stat?.answers ?? []).join(' ; ');
  }
  return q.term;
}

// 判分：answers 为 { itemId -> 作答 }；拼写作答是文本、选择是 options 下标、
// 匹配块按正确配对数计分、填字块按答对的词数计分（每词 1 分）
export function gradeQuiz(questions: QuizQuestion[], answers: Record<string, string | number>): number {
  let score = 0;
  for (const q of questions) {
    if (q.type === 'matching' && q.pairs) {
      score += matchingCorrectCount(q, answers);
    } else if (q.type === 'crossword' && q.crossword) {
      score += crosswordCorrectCount(q, answers);
    } else if (isAnswerCorrect(q, answers[q.itemId])) {
      score++;
    }
  }
  return score;
}

// 重判辅助：把拼写题的 aliases 用「当前词库」最新值覆盖（题目快照不会随词库发布自动更新）。
// 返回新数组；词条不在词库、或 aliases 未变化、或非拼写题时返回原对象（可用引用比较判断是否有变化）。
// 覆盖后若词库未配置 aliases 则置 undefined，判分时自然回退到内置静态别名（answer-aliases.json）。
export function refreshQuestionAliases(
  questions: QuizQuestion[],
  itemById: Map<string, VocabItem>,
): QuizQuestion[] {
  return questions.map((q) => {
    if (q.type !== 'spelling') return q;
    const it = itemById.get(q.itemId);
    if (!it) return q;
    const cur = it.aliases ?? [];
    const prev = q.aliases ?? [];
    if (cur.length === prev.length && cur.every((a, i) => a === prev[i])) return q;
    return { ...q, aliases: cur.length ? cur : undefined };
  });
}

// 生成题目乱序种子（学生端进入时用于打乱题目顺序与选择题选项）
export function randomOrderSeed(): number {
  return Math.floor(Math.random() * 0x7fffffff);
}

// 用种子乱序题目数组（确定性：同一种子同一次序）
export function shuffleQuestionsBySeed<T>(arr: T[], seed: number): T[] {
  const a = [...arr];
  let s = seed || 1;
  const rand = () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// 格式化限时显示（分钟 → "X 分钟" 或 "X 小时 Y 分钟"）
export function formatDuration(minutes: number): string {
  if (minutes < 60) return `${minutes} 分钟`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} 小时` : `${h} 小时 ${m} 分钟`;
}

// ===== 订正（错题重做 + 加分） =====

// 从一份已交卷的作答里提取「错题词条 id」（去重）：
// 拼写/选择答错 → 该词条；匹配块只取答错的那几对词条；填字块只取填错的那些词（都不整块重做）
export function extractWrongItemIds(questions: QuizQuestion[], answers: Record<string, string | number>): string[] {
  const wrong = new Set<string>();
  for (const q of questions) {
    if (q.type === 'matching' && q.pairs) {
      for (const p of q.pairs) {
        if (answers[p.itemId] !== p.itemId) wrong.add(p.itemId);
      }
    } else if (q.type === 'crossword' && q.crossword) {
      for (const r of crosswordClueResults(q, answers)) {
        if (!r.correct) wrong.add(r.clue.id);
      }
    } else if (!isAnswerCorrect(q, answers[q.itemId])) {
      wrong.add(q.itemId);
    }
  }
  return [...wrong];
}

// 为错题词条生成订正题目：每个词条随机分配 选择/拼写 题型，复用 buildQuestion（同 paper 干扰项）；
// 数据题错题（sourceQuestions 里有同 itemId 的 stat 题）按原题快照重建同形态数据题（同题干、同空、同选项）。
export function buildCorrectionQuestions(
  items: VocabItem[],
  pool: VocabItem[],
  sourceQuestions?: QuizQuestion[],
): QuizQuestion[] {
  const statByItem = new Map<string, QuizQuestion>();
  for (const q of sourceQuestions ?? []) {
    if (isStatType(q.type) && q.stat && !statByItem.has(q.itemId)) statByItem.set(q.itemId, q);
  }
  return items.map((item, i) => {
    const src = statByItem.get(item.id);
    if (src) return { ...src, id: `q${i}` };
    return buildQuestion(item, Math.random() < 0.5 ? 'choice' : 'spelling', pool, i);
  });
}

// 订正加分：仅「订正全对且作业（homework）」时结算。
// 算法取更高者：final1 = min(S + M×percent%, M)；final2 = √(S×M)；取 max 后四舍五入取整，再减去原始分
export function correctionBonus(S: number, M: number, percent = 10): number {
  if (M <= 0 || S >= M) return 0; // 已满分无加分空间
  const final1 = Math.min(S + (M * percent) / 100, M);
  const final2 = Math.sqrt(S * M);
  const finalScore = Math.round(Math.max(final1, final2));
  return Math.max(finalScore - S, 0);
}

// 订正后的统一评分结算：罚分先扣、加分后加、封底 0 / 封顶真实满分
// 返回新的 grading 对象（沿用原 penalty/late 字段，更新 bonus/final_score）
//
// ⚠ **必须把 `card_bonus` 一起算进去**：加分卡（§4.2.1）与订正加分类似但独立并存、可叠加，
//   而这个函数会**整体重写** `grading.final_score`。若漏掉它，一次订正就会把加分卡加的分抹掉
//   （`card_bonus` 字段本身因为下面展开 `...sub.grading` 还在，于是界面显示「加分卡 +2」
//    而最终分却按没加算 —— 这种"字段在、分不在"的不一致比直接报错更难发现）。
export function applyGradingRules(
  quiz: Quiz,
  sub: Pick<QuizSubmission, 'score' | 'grading'>,
  bonus: number,
): NonNullable<QuizSubmission['grading']> {
  const M = totalPoints(quiz.questions);
  const penalty = sub.grading?.penalty ?? 0;
  const cardBonus = sub.grading?.card_bonus ?? 0;
  const finalScore = Math.max(0, Math.min(sub.score - penalty + bonus + cardBonus, M));
  return {
    ...(sub.grading ?? {}),
    bonus,
    final_score: finalScore,
  };
}

// 题型中文名
export const TYPE_LABELS: Record<QuizQuestionType, string> = {
  spelling: '拼写',
  choice: '选择',
  matching: '匹配',
  crossword: '纵横填字',
  stat_fill: '数据填空',
  stat_choice: '数据选择',
};

// kind 中文名
export const KIND_LABELS: Record<QuizKind, string> = {
  quiz: '随堂测验',
  homework: '作业',
};

// ===== 错题分析（教师：跨卷全局错题榜） =====

// 单次「词条作答」的判定记录：聚合最小单元（拼写/选择每词条一条；匹配块每对各一条）。
// 收集时只负责按题目快照判对错并携带展示信息，切片过滤/排除测试账号由调用方处理。
export interface WrongAttempt {
  itemId: string;
  term: string;              // 词条展示文本（题目快照）
  chinese: string;           // 中文（快照，可空）
  itemType: 'term' | 'scholar';
  qtype: QuizQuestionType;
  quizId: string;
  quizTitle: string;
  quizKind: QuizKind;
  submittedAt: string | null;
  userId: string;
  name: string | null;
  email: string | null;
  correct: boolean;
  prompt: string;            // 题干（下钻展示）
  studentAnswer: string;     // 学生作答展示文本（答对时为空）
  correctAnswer: string;     // 正确答案展示文本（答对时为空）
}

// 匹配块下钻：把学生选中的释义 id 还原成释义文本（未配对返回空串）
function matchingChosenLabel(pairs: QuizPair[], chosen: string | number | undefined | null): string {
  if (chosen === undefined || chosen === null || chosen === '') return '';
  const pair = pairs.find((p) => p.itemId === chosen);
  return pair ? pair.definition : String(chosen);
}

// 遍历已交卷记录，逐题（匹配块逐对、填字块逐词）复用现有判分函数判定对错，产出词条级作答明细。
// 判分口径与现有成绩/订正完全一致：选择按下标、拼写走别名容错、匹配按 itemId 配对、填字按格子字母。
export function collectWrongAttempts(
  quizzes: Quiz[],
  submissions: QuizSubmission[],
): WrongAttempt[] {
  const quizById = new Map<string, Quiz>();
  for (const q of quizzes) quizById.set(q.id, q);
  const out: WrongAttempt[] = [];
  for (const s of submissions) {
    if (s.status !== 'submitted') continue;
    const quiz = quizById.get(s.quiz_id);
    if (!quiz) continue;
    const answers = s.answers ?? {};
    const base = {
      quizId: quiz.id,
      quizTitle: quiz.title,
      quizKind: quiz.kind,
      submittedAt: s.submitted_at,
      userId: s.user_id,
      name: s.name,
      email: s.email,
    };
    for (const q of quiz.questions) {
      if (q.type === 'crossword' && q.crossword) {
        // 填字块：逐词入账（词条级明细，不整块算一条）
        for (const r of crosswordClueResults(q, answers)) {
          out.push({
            ...base,
            itemId: r.clue.id,
            term: r.clue.term,
            chinese: r.clue.zh,
            itemType: q.itemType,
            qtype: 'crossword',
            correct: r.correct,
            prompt: r.clue.zh || r.clue.en || r.clue.term,
            studentAnswer: r.correct ? '' : (r.input || '（未作答）'),
            correctAnswer: r.correct ? '' : r.clue.answer,
          });
        }
      } else if (q.type === 'matching' && q.pairs) {
        for (const p of q.pairs) {
          const chosen = answers[p.itemId];
          const correct = chosen === p.itemId;
          out.push({
            ...base,
            itemId: p.itemId,
            term: p.term,
            chinese: '',
            itemType: q.itemType,
            qtype: 'matching',
            correct,
            prompt: q.prompt,
            studentAnswer: correct ? '' : (matchingChosenLabel(q.pairs, chosen) || '（未配对）'),
            correctAnswer: correct ? '' : p.definition,
          });
        }
      } else {
        const a = answers[q.itemId];
        const correct = isAnswerCorrect(q, a);
        out.push({
          ...base,
          itemId: q.itemId,
          term: q.term,
          chinese: q.chinese ?? '',
          itemType: q.itemType,
          qtype: q.type,
          correct,
          prompt: isStatType(q.type) ? q.prompt.replace(/\{\{\d+\}\}/g, '______') : q.prompt,
          studentAnswer: correct ? '' : (answerText(q, a) || '（未作答）'),
          correctAnswer: correct ? '' : correctAnswerText(q),
        });
      }
    }
  }
  return out;
}

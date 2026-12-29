// 数据题（统计例证挖空）：自动识别、题干按句截取、干扰项生成、判分归一化。
//
// 口径见《测验与作业改造方案.md》第三节：
//   · 自动化白名单 = unit 含「统计例证 Statistical Examples」的词条；
//   · 百分比 / 金额 / 时间单位只挖数字、单位留在题干；比例 / 分数整段挖空并统一写成 a/b；
//   · 同句多个数据同时挖空；题干默认带出处，长原文按句保留含数据的句子、其余隐藏进 context；
//   · 填空只认可接受答案（answers + accepted），不做数值等价推断。
import type { StatQuestion, VocabItem } from './types';

export const STAT_UNIT = '统计例证 Statistical Examples';

export type StatSpanKind = 'percent' | 'ratio' | 'fraction' | 'money' | 'time';

export interface StatSpan {
  start: number;       // 整段命中范围（用于判重叠）
  end: number;
  blankStart: number;  // 真正挖空的范围（百分比/金额/时间只挖数字）
  blankEnd: number;
  kind: StatSpanKind;
  answer: string;      // 标准答案（不含单位；比例/分数写成 a/b）
}

export function isStatWhitelisted(item: VocabItem): boolean {
  return Array.isArray(item.unit) && item.unit.includes(STAT_UNIT);
}

const NUM_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};
const WORD_ALT = Object.keys(NUM_WORDS).join('|');

// 匹配规则（全局正则，每次调用新建以免 lastIndex 污染）
function collectSpans(text: string): StatSpan[] {
  const out: StatSpan[] = [];

  // 比例 a in b / a out of b
  for (const m of text.matchAll(/\b(\d+)\s*(?:in|out of)\s*(\d+)\b/gi)) {
    const start = m.index ?? 0;
    out.push({ start, end: start + m[0].length, blankStart: start, blankEnd: start + m[0].length, kind: 'ratio', answer: `${m[1]}/${m[2]}` });
  }
  // 比例 英文数词 one in six
  for (const m of text.matchAll(new RegExp(`\\b(${WORD_ALT})\\s+in\\s+(${WORD_ALT})\\b`, 'gi'))) {
    const start = m.index ?? 0;
    const a = NUM_WORDS[m[1].toLowerCase()];
    const b = NUM_WORDS[m[2].toLowerCase()];
    if (a && b) out.push({ start, end: start + m[0].length, blankStart: start, blankEnd: start + m[0].length, kind: 'ratio', answer: `${a}/${b}` });
  }
  // 分数 a/b
  for (const m of text.matchAll(/\b(\d+)\s*\/\s*(\d+)\b/g)) {
    const start = m.index ?? 0;
    out.push({ start, end: start + m[0].length, blankStart: start, blankEnd: start + m[0].length, kind: 'fraction', answer: `${m[1]}/${m[2]}` });
  }
  // 百分比：数字 + % / percent / per cent（只挖数字）
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*(?:%|percent\b|per\s+cent\b)/gi)) {
    const start = m.index ?? 0;
    const num = m[1];
    const rel = m[0].indexOf(num);
    const bs = start + rel;
    out.push({ start, end: start + m[0].length, blankStart: bs, blankEnd: bs + num.length, kind: 'percent', answer: num });
  }
  // 金额：币种符号 + 数值（只挖数值；符号与 billion/million 留在题干）
  for (const m of text.matchAll(/[£$€¥₤]\s?(\d[\d.,]*(?:\.\d+)?)/g)) {
    const start = m.index ?? 0;
    const raw = m[1];
    const bs = start + m[0].indexOf(raw);
    out.push({ start, end: start + m[0].length, blankStart: bs, blankEnd: bs + raw.length, kind: 'money', answer: raw.replace(/,/g, '') });
  }
  // 数字 + 时间单位（只挖数字；单位留在题干）
  for (const m of text.matchAll(/\b(\d+(?:\.\d+)?)\s*(hours?|days?|weeks?|months?|years?)\b/gi)) {
    const start = m.index ?? 0;
    const num = m[1];
    const bs = start + m[0].indexOf(num);
    out.push({ start, end: start + m[0].length, blankStart: bs, blankEnd: bs + num.length, kind: 'time', answer: num });
  }

  // 排除年份（1900–2099 的 4 位数字整段）与页码（p. 220 / pp. 12-15）
  const isExcluded = (sp: StatSpan): boolean => {
    const seg = text.slice(sp.start, sp.end);
    if (/^\d{4}$/.test(seg)) {
      const y = Number(seg);
      if (y >= 1900 && y <= 2099) return true;
    }
    const before = text.slice(Math.max(0, sp.start - 6), sp.start);
    if (/\bp{1,2}\.\s*$/i.test(before)) return true;
    return false;
  };

  // 去重叠：按起点排序，起点相同取更长（更具体）的
  const sorted = out.filter((s) => !isExcluded(s)).sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const kept: StatSpan[] = [];
  for (const sp of sorted) {
    const last = kept[kept.length - 1];
    if (last && sp.start < last.end) continue; // 与已保留的重叠 → 丢弃
    kept.push(sp);
  }
  return kept;
}

/** 检测文本里的数据片段（按出现顺序）。纯函数。 */
export function detectStatSpans(text: string): StatSpan[] {
  return collectSpans(text);
}

// —— 切句（按方案 3.3：保留缩写、小数、首字母；编号项 1) 2) 也作边界；; 不切） ——

const ABBR = new Set([
  'p', 'pp', 'et al', 'e.g', 'i.e', 'vs', 'etc', 'no', 'fig', 'dr', 'mr', 'mrs', 'ms', 'st',
  'jr', 'sr', 'inc', 'ltd', 'co', 'vol', 'ch', 'ed', 'eds', 'cf', 'approx',
]);

export function splitStatSentences(text: string): string[] {
  const src = text.replace(/\s+/g, ' ').trim();
  if (!src) return [];
  const out: string[] = [];
  let start = 0;
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    let boundary = false;
    if (ch === '.' || ch === '!' || ch === '?') {
      let j = i + 1;
      while (j < n && '"\'”’)”'.includes(src[j])) j++;
      if (j >= n) {
        boundary = true;
      } else if (src[j] === ' ') {
        let k = j + 1;
        while (k < n && src[k] === ' ') k++;
        if (k < n && (/[A-Z0-9({$]/.test(src[k]))) {
          const pre = src.slice(start, i);
          const m = /([A-Za-z][A-Za-z.]*)$/.exec(pre);
          const word = m ? m[1].toLowerCase() : '';
          const isAbbr = ABBR.has(word);
          const isInitial = word.replace(/\./g, '').length === 1;
          const isDecimal = ch === '.' && i > 0 && /\d/.test(src[i - 1]) && i + 1 < n && /\d/.test(src[i + 1]);
          if (!isAbbr && !isInitial && !isDecimal) boundary = true;
        }
      }
    }
    if (!boundary && /\d/.test(ch)) {
      // 编号项起点：行首或空白之后、不是左括号之后的 "1) "
      const m = /^\d{1,2}\)\s/.exec(src.slice(i));
      if (m && (i === 0 || src[i - 1] === ' ') && (i === 0 || src[i - 1] !== '(')) boundary = true;
    }
    if (boundary) {
      // 编号项边界：数字归下一句
      if (/\d/.test(ch) && !/[.!?]/.test(ch)) {
        const seg = src.slice(start, i).trim();
        if (seg) out.push(seg);
        start = i;
        i++;
        continue;
      }
      const seg = src.slice(start, i + 1).trim();
      if (seg) out.push(seg);
      start = i + 1;
    }
    i++;
  }
  const last = src.slice(start).trim();
  if (last) out.push(last);
  return out;
}

// —— 干扰项 ——

function seededShuffle<T>(arr: T[], seed: number): T[] {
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

function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function formatNum(n: number, decimals: number): string {
  if (!Number.isFinite(n)) return '';
  if (decimals > 0) return (Math.round(n * 10 ** decimals) / 10 ** decimals).toFixed(decimals);
  return String(Math.round(n));
}

/** 为单个空生成同格式的候选错误值（按确定性顺序返回；不含标准答案） */
export function candidatesForBlank(kind: StatSpanKind, answer: string): string[] {
  const raw: string[] = [];
  if (kind === 'ratio' || kind === 'fraction' || answer.includes('/')) {
    const m = /^(\d+)\s*\/\s*(\d+)$/.exec(answer.trim());
    if (m) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      const cands: [number, number][] = [
        [a + 1, b], [a - 1, b], [a, b + 1], [a, b - 1], [b, a], [a + 2, b], [a, b + 2], [a * 2, b],
      ];
      for (const [x, y] of cands) {
        if (x > 0 && y > 0 && `${x}/${y}` !== `${a}/${b}`) raw.push(`${x}/${y}`);
      }
    }
  } else {
    const num = Number(answer);
    if (Number.isFinite(num)) {
      const decimals = (answer.split('.')[1] ?? '').length;
      const cands = kind === 'money'
        ? [num * 0.5, num * 1.5, num * 2, num * 0.75, num * 0.25, num * 3, num + 100, num - 50]
        : kind === 'time'
          ? [num * 0.5, num * 2, num + 1, num - 1, num + 2, num + 0.5, num * 3]
          : [100 - num, num / 2, num * 1.5, num + 10, num - 10, num + 20, num - 20, num + 5, num - 5, num * 2];
      for (const x of cands) {
        if (!Number.isFinite(x) || x <= 0) continue;
        const s = formatNum(x, decimals);
        if (s && s !== answer && !raw.includes(s)) raw.push(s);
      }
    }
  }
  // 去重
  return [...new Set(raw)];
}

/** 生成 3 个干扰元组（每个元组长度 = answers.length，与标准答案不同、彼此不同） */
export function buildDistractorTuples(answers: string[], kinds: StatSpanKind[], seed: number): string[][] {
  const n = answers.length;
  if (n === 0) return [];
  const lists = answers.map((a, i) => {
    const base = candidatesForBlank(kinds[i] ?? (a.includes('/') ? 'fraction' : 'percent'), a);
    return seededShuffle(base, seed + i * 7919 + 17);
  });
  if (n === 1) return lists[0].slice(0, 3).map((c) => [c]);
  const tuples: string[][] = [];
  const used = new Set([answers.join(' ; ')]);
  let round = 0;
  let guard = 0;
  while (tuples.length < 3 && guard < 200) {
    guard++;
    for (let j = 0; j < n && tuples.length < 3; j++) {
      const list = lists[j];
      if (list.length === 0) continue;
      const cand = list[round % list.length];
      const t = [...answers];
      t[j] = cand;
      const key = t.join(' ; ');
      if (!used.has(key)) {
        used.add(key);
        tuples.push(t);
      }
    }
    round++;
  }
  return tuples;
}

/** 教师手工录入的 stat 可能没写 distractors：按答案推断类型补齐 */
export function ensureDistractors(stat: Pick<StatQuestion, 'answers' | 'distractors' | 'id'>): string[][] {
  const answers = stat.answers ?? [];
  const valid = (stat.distractors ?? []).filter((t) => Array.isArray(t) && t.length === answers.length && t.join(' ; ') !== answers.join(' ; '));
  if (valid.length >= 3) return valid.slice(0, 3);
  const kinds: StatSpanKind[] = answers.map((a) => (a.includes('/') ? 'fraction' : 'percent'));
  const auto = buildDistractorTuples(answers, kinds, hashStr(stat.id || answers.join('|')));
  const merged = [...valid];
  for (const t of auto) {
    if (merged.length >= 3) break;
    if (!merged.some((x) => x.join(' ; ') === t.join(' ; '))) merged.push(t);
  }
  return merged.slice(0, 3);
}

// —— 自动推导 ——

/** 从词条正文自动推导数据题（不检查 unit 白名单；返回 0 或 1 条） */
function buildAutoStatQuestion(item: VocabItem): StatQuestion[] {
  const rawDef = (item.definition ?? '').trim();
  if (!rawDef) return [];

  // 原有 _____：用词条 alias 补上；没有 alias 可补则不出自动题（转人工）
  let text = rawDef;
  if (/_{2,}/.test(text)) {
    // alias 优先；没有 alias 时用词条名本身补（如 Robert Chester 的 "notably ______ (1985)"）
    const alias = item.aliases?.find((a) => a && a.trim()) ?? item.term;
    if (!alias) return [];
    text = text.replace(/_{2,}/g, alias.trim());
  }

  const spans = collectSpans(text);
  if (spans.length === 0) return [];

  // 挖空后的全文 + 答案
  let masked = '';
  let last = 0;
  const answers: string[] = [];
  spans.forEach((sp, i) => {
    masked += text.slice(last, sp.blankStart) + `{{${i + 1}}}`;
    last = sp.blankEnd;
    answers.push(sp.answer);
  });
  masked += text.slice(last);

  // 按句保留含数据空的句子，其余隐藏
  const sentences = splitStatSentences(masked);
  const kept = sentences.filter((s) => /\{\{\d+\}\}/.test(s));
  const useKept = kept.length > 0 && kept.length < sentences.length;
  const keptText = kept.length > 0 ? kept.join(' ') : masked;
  const context = useKept ? masked : undefined;

  const stem = `According to ${item.term}: ${keptText}`;
  const seed = hashStr(item.id + '|' + item.term);
  const distractors = buildDistractorTuples(answers, spans.map((s) => s.kind), seed);

  return [{
    id: `sq_${item.id}`,
    stem,
    context,
    answers,
    distractors,
    auto: true,
  }];
}

/** 自动推导数据题（只对白名单 unit 内的词条生效）；返回 0 或 1 条 */
export function deriveStatQuestions(item: VocabItem): StatQuestion[] {
  if (!isStatWhitelisted(item)) return [];
  return buildAutoStatQuestion(item);
}

/** 词条可用数据题：教师定稿优先；undefined → 自动推导；空数组 → 教师明确不出 */
export function resolveStatQuestions(item: VocabItem): StatQuestion[] {
  if (item.statQuestions !== undefined) {
    return (item.statQuestions ?? []).filter((q) => q && q.stem && Array.isArray(q.answers) && q.answers.length > 0);
  }
  return deriveStatQuestions(item);
}

/**
 * 教师逐条显式指定「数据填空 / 数据选择」时使用：
 * 不再要求词条属于统计例证 unit，只要原文里检测得到可挖空的数据就允许出题；
 * 教师定稿（含空数组 = 明确不出）仍然优先。
 */
export function resolveStatQuestionsExplicit(item: VocabItem): StatQuestion[] {
  if (item.statQuestions !== undefined) return resolveStatQuestions(item);
  return buildAutoStatQuestion(item);
}

/** 逐条题型下拉是否应给出数据题选项：原文检测到数据，或教师已手工录入；教师明确设为不出（[]）则不给 */
export function canOfferStatType(item: VocabItem): boolean {
  if (item.statQuestions !== undefined) return resolveStatQuestions(item).length > 0;
  return buildAutoStatQuestion(item).length > 0;
}

export function hasStatQuestions(item: VocabItem): boolean {
  return resolveStatQuestions(item).length > 0;
}

// —— 判分归一化（只认 accepted，不做数值等价推断） ——

export function normalizeStatInput(s: string): string {
  let out = '';
  for (const ch of String(s ?? '')) {
    const code = ch.charCodeAt(0);
    // 全角 ASCII（！–～）→ 半角
    out += code >= 0xff01 && code <= 0xff5e ? String.fromCharCode(code - 0xfee0) : ch;
  }
  return out
    .replace(/％/g, '%')
    .replace(/,/g, '')
    .replace(/\s+/g, ' ')
    // 「70 %」「3 / 10」与「70%」「3/10」等价
    .replace(/\s*([%/])\s*/g, '$1')
    .trim()
    .toLowerCase();
}

/** 某空的全部可接受答案（标准答案 + accepted） */
export function acceptedForBlank(stat: { answers: string[]; accepted?: string[][] }, i: number): string[] {
  const list = [stat.answers[i] ?? '', ...((stat.accepted?.[i] ?? []) as string[])];
  return [...new Set(list.filter((s) => s !== undefined && s !== null).map((s) => normalizeStatInput(String(s))).filter(Boolean))];
}

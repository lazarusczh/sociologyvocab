// 测验 / 作业导出：Word（docx）与 PDF（浏览器打印）。
//
// 口径（见《测验与作业改造方案.md》第二节）：
//   · 只读 quizzes.questions 快照，不重新抽题、不重新生成干扰项；
//   · 默认空白卷；含答案卷在卷末另起一页给「答案与评分标准」；
//   · 首页页眉照纸质作业模板：左组名 + 居中制表位姓名栏 + 0.75pt 底边框线；
//     后续页无姓名页眉；
//   · 覆盖现有 4 种题型 + 数据填空 / 数据选择。
import {
  AlignmentType,
  BorderStyle,
  Document,
  Header,
  HeightRule,
  Packer,
  Paragraph,
  Tab,
  Table,
  TableCell,
  TableRow,
  TabStopType,
  TextRun,
  WidthType,
  PageBreak,
} from 'docx';
import type { Quiz, QuizQuestion } from './types';
import { totalPoints, formatDuration, TYPE_LABELS, KIND_LABELS } from './quiz';

export interface QuizExportOptions {
  /** true（默认）= 空白卷；false = 含答案（卷末另起一页答案与评分标准） */
  blank?: boolean;
  /** 数据题是否附完整原文（默认 false：只印保留句） */
  includeContext?: boolean;
  /** 页眉左侧文字；默认按大纲 / 标题推断 */
  headerLeft?: string;
  /** 页眉右侧姓名栏；默认 `Name: (ENG) ______ (CHN) ______` */
  headerRight?: string;
}

export interface PaperOption {
  label: string;
  text: string;
}

export interface PaperMatching {
  left: { no: number; term: string }[];
  right: { letter: string; definition: string }[];
}

export interface PaperQuestion {
  no: number;
  q: QuizQuestion;
  typeLabel: string;
  points: number;
  promptLabel?: string;
  prompt: string;
  options?: PaperOption[];
  matching?: PaperMatching;
  answerLines?: number;
  answerKey: string;
}

export interface QuizPaper {
  title: string;
  kindLabel: string;
  metaLine: string;
  totalPoints: number;
  headerLeft: string;
  headerRight: string;
  questions: PaperQuestion[];
  /** 答案与评分标准（每题一条） */
  answerKey: { no: number; typeLabel: string; answer: string }[];
}

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

export function letterOf(i: number): string {
  return LETTERS[i] ?? `#${i + 1}`;
}

// 把 quiz id 派生成一个稳定的 32 位种子（匹配右列字母乱序：同一份卷每次导出同一套字母）
export function seedFromString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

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

export function inferHeaderLeft(quiz: Quiz): string {
  if ((quiz.syllabus ?? '') === '0495') return 'IGCSE Sociology Group';
  if (/\bA2\b/i.test(quiz.title)) return 'A2 Sociology Group';
  return 'AS Sociology Group';
}

const DEFAULT_HEADER_RIGHT = 'Name: (ENG) ____________    (CHN) ____________';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatDateTime(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

// 把数据题题干里的 {{n}} 换成空白横线（或答案）
export function renderStatStem(stem: string, answers?: string[]): string {
  return stem.replace(/\{\{(\d+)\}\}/g, (_m, n) => {
    if (answers) return answers[Number(n) - 1] ?? '______';
    return '______';
  });
}

// 数据题答案展示：多空用 " ; " 连接（与选项的 "; " 一致）
export function statAnswerText(q: QuizQuestion): string {
  return (q.stat?.answers ?? []).join(' ; ');
}

// 每题「答案与评分标准」文本
function buildAnswerKeyText(q: QuizQuestion): string {
  if (q.type === 'spelling') return q.term;
  if (q.type === 'choice') {
    const idx = q.answerIndex ?? 0;
    const opt = q.options?.[idx] ?? '';
    return `${letterOf(idx)}. ${opt}`;
  }
  if (q.type === 'matching' && q.pairs) {
    return q.pairs.map((_p, i) => `${i + 1}-${letterOf(i)}`).join('  ');
  }
  if (q.type === 'crossword' && q.crossword) {
    return q.crossword.clues
      .map((c) => `${c.number}${c.direction === 'across' ? '横' : '纵'}：${c.answer}`)
      .join('；');
  }
  if (q.type === 'stat_fill') {
    const ans = q.stat?.answers ?? [];
    return ans.map((a, i) => `${i + 1}) ${a}`).join('  ');
  }
  if (q.type === 'stat_choice') {
    const idx = q.answerIndex ?? 0;
    return `${letterOf(idx)}. ${q.options?.[idx] ?? ''}`;
  }
  return '';
}

function questionTypeLabel(q: QuizQuestion): string {
  return TYPE_LABELS[q.type] ?? q.type;
}

export function buildQuizPaper(quiz: Quiz, opts: QuizExportOptions = {}): QuizPaper {
  const seed = seedFromString(quiz.id || quiz.code || quiz.title);
  const questions: PaperQuestion[] = quiz.questions.map((q, idx) => {
    const no = idx + 1;
    const points = q.type === 'matching' && q.pairs
      ? q.pairs.length
      : q.type === 'crossword' && q.crossword
        ? q.crossword.clues.length
        : 1;
    const base: PaperQuestion = {
      no,
      q,
      typeLabel: questionTypeLabel(q),
      points,
      prompt: '',
      answerKey: buildAnswerKeyText(q),
    };

    if (q.type === 'spelling') {
      return {
        ...base,
        promptLabel: q.promptLabel,
        prompt: q.prompt || q.definition || q.term,
        answerLines: 1,
      };
    }
    if (q.type === 'choice') {
      return {
        ...base,
        promptLabel: q.promptLabel,
        prompt: q.prompt || q.definition || q.term,
        options: (q.options ?? []).map((text, i) => ({ label: letterOf(i), text })),
      };
    }
    if (q.type === 'matching' && q.pairs) {
      const pairs = q.pairs;
      const order = seededShuffle(pairs.map((_p, i) => i), seed + idx * 7919 + 13);
      const right = order.map((pairIdx, pos) => ({
        letter: letterOf(pos),
        definition: pairs[pairIdx].definition,
      }));
      const left = pairs.map((p, i) => ({ no: i + 1, term: p.term }));
      // 答案：左侧第 i 个术语在右列乱序后的字母
      const letterByPair = new Map<number, string>();
      order.forEach((pairIdx, pos) => letterByPair.set(pairIdx, letterOf(pos)));
      const key = pairs.map((_p2, i) => `${i + 1}-${letterByPair.get(i) ?? '?'}`).join('  ');
      return {
        ...base,
        prompt: q.prompt || '将左侧术语与右侧释义一一配对',
        matching: { left, right },
        answerKey: key,
      };
    }
    if (q.type === 'crossword' && q.crossword) {
      return {
        ...base,
        prompt: q.prompt || '按横向 / 纵向线索填写英文答案',
      };
    }
    if (q.type === 'stat_fill' || q.type === 'stat_choice') {
      const stat = q.stat;
      const stem = stat ? renderStatStem(stat.stem) : (q.prompt ?? '');
      const out: PaperQuestion = {
        ...base,
        prompt: stem,
      };
      if (q.type === 'stat_choice') {
        const opts2 = q.options ?? (() => {
          const correct = (stat?.answers ?? []).join('; ');
          const wrong = (stat?.distractors ?? []).map((d) => d.join('; '));
          return [correct, ...wrong];
        })();
        out.options = opts2.map((text, i) => ({ label: letterOf(i), text }));
      }
      return out;
    }
    return { ...base, prompt: q.prompt || q.definition || q.term };
  });

  const kindLabel = KIND_LABELS[quiz.kind] ?? quiz.kind;
  const metaParts: string[] = [
    kindLabel,
    `满分 ${totalPoints(quiz.questions)} 分`,
    `限时 ${formatDuration(quiz.duration_minutes)}`,
  ];
  const due = formatDateTime(quiz.due_at);
  if (due) metaParts.push(`截止 ${due}`);

  return {
    title: quiz.title,
    kindLabel,
    metaLine: metaParts.join('  ·  '),
    totalPoints: totalPoints(quiz.questions),
    headerLeft: opts.headerLeft?.trim() || inferHeaderLeft(quiz),
    headerRight: opts.headerRight?.trim() || DEFAULT_HEADER_RIGHT,
    questions,
    answerKey: questions.map((p) => ({ no: p.no, typeLabel: p.typeLabel, answer: p.answerKey })),
  };
}

export function quizExportFileName(quiz: Quiz, blank: boolean, ext: 'docx' | 'pdf'): string {
  const safe = quiz.title.replace(/[\\/:*?"<>|]/g, ' ').trim().slice(0, 80) || 'quiz';
  return `${safe}${blank ? '' : '（答案版）'}.${ext}`;
}

// ===== HTML（PDF 用，同一套 HTML 由浏览器打印） =====

function esc(v: unknown): string {
  return String(v ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>
  )[c]);
}

function statStemHtml(stem: string): string {
  return esc(stem).replace(/\{\{(\d+)\}\}/g, () => '<span class="blank">________</span>');
}

function crosswordHtml(q: QuizQuestion): string {
  const cw = q.crossword;
  if (!cw) return '';
  const rows: string[] = [];
  for (let r = 0; r < cw.height; r++) {
    const cells: string[] = [];
    for (let c = 0; c < cw.width; c++) {
      const cell = cw.grid[r]?.[c];
      if (!cell || cell.blocked || !cell.letter) {
        cells.push('<td class="cw-off"></td>');
      } else {
        const nums = (cell.numbers ?? []).join(',');
        cells.push(`<td class="cw-on">${nums ? `<span class="cw-num">${esc(nums)}</span>` : ''}</td>`);
      }
    }
    rows.push(`<tr>${cells.join('')}</tr>`);
  }
  const across = cw.clues.filter((c) => c.direction === 'across').sort((a, b) => a.number - b.number);
  const down = cw.clues.filter((c) => c.direction === 'down').sort((a, b) => a.number - b.number);
  const clueLine = (c: typeof across[number]) => {
    const text = c.zh && c.en ? `${c.zh} — ${c.en}` : (c.zh || c.en || c.term);
    return `<div class="cw-clue"><b>${c.number}.</b> ${esc(text)}</div>`;
  };
  return `<div class="cw-wrap">
    <table class="cw-grid">${rows.join('')}</table>
    <div class="cw-clues">
      <div class="cw-col"><div class="cw-head">Across 横向</div>${across.map(clueLine).join('')}</div>
      <div class="cw-col"><div class="cw-head">Down 纵向</div>${down.map(clueLine).join('')}</div>
    </div>
  </div>`;
}

export function buildQuizPaperHtml(quiz: Quiz, opts: QuizExportOptions = {}): string {
  const blank = opts.blank !== false;
  const paper = buildQuizPaper(quiz, opts);
  const includeContext = Boolean(opts.includeContext);

  const qHtml = paper.questions.map((p) => {
    const q = p.q;
    const label = p.promptLabel ? `<span class="plabel">${esc(p.promptLabel)}</span> ` : '';
    const score = `<span class="score">[${p.points} 分]</span>`;
    let body = '';

    if (q.type === 'spelling') {
      body = `<div class="stem">${label}${esc(p.prompt)}</div><div class="ans-line"></div>`;
    } else if (q.type === 'choice' || q.type === 'stat_choice') {
      const prompt = q.type === 'stat_choice' ? statStemHtml(q.stat?.stem ?? '') : esc(p.prompt);
      body = `<div class="stem">${label}${prompt}</div>
        <div class="options">${(p.options ?? []).map((o) => `<div class="opt"><b>${o.label}.</b> ${esc(o.text)}</div>`).join('')}</div>`;
    } else if (q.type === 'matching' && p.matching) {
      body = `<div class="stem">${esc(p.prompt)}</div>
        <table class="match">
          <thead><tr><th>术语 Term</th><th>释义 Definition</th></tr></thead>
          <tbody>${p.matching.left.map((l, i) => {
            const r = p.matching!.right[i];
            return `<tr><td class="mleft">${l.no}. ${esc(l.term)}</td><td class="mright"><b>${r ? r.letter : ''}.</b> ${esc(r ? r.definition : '')}</td></tr>`;
          }).join('')}</tbody>
        </table>`;
    } else if (q.type === 'crossword') {
      body = `<div class="stem">${esc(p.prompt)}</div>${crosswordHtml(q)}`;
    } else if (q.type === 'stat_fill') {
      body = `<div class="stem">${statStemHtml(q.stat?.stem ?? p.prompt)}</div>`;
      if (includeContext && q.stat?.context) {
        body += `<div class="context"><div class="ctx-title">完整原文（已挖空）</div>${statStemHtml(q.stat.context)}</div>`;
      }
    } else {
      body = `<div class="stem">${esc(p.prompt)}</div>`;
    }

    return `<div class="q">${score}<div class="qhead"><b>${p.no}.</b> <span class="qtype">${esc(p.typeLabel)}</span></div>${body}</div>`;
  }).join('');

  const keyHtml = blank ? '' : `<div class="page-break"></div>
    <h2 class="key-title">答案与评分标准 Answer Key</h2>
    <div class="key-meta">${esc(paper.title)} · 满分 ${paper.totalPoints} 分</div>
    ${paper.answerKey.map((k) => `<div class="key-row"><b>${k.no}.</b> <span class="qtype">${esc(k.typeLabel)}</span> ${esc(k.answer)}</div>`).join('')}`;

  const titleText = blank ? paper.title : `${paper.title}（答案版）`;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${esc(titleText)}</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body { font-family: Calibri, "Microsoft YaHei", "Noto Sans SC", Arial, sans-serif; font-size: 12pt; color: #000; line-height: 1.5; }
  .sheet { padding: 0; }
  .toolbar { position: fixed; right: 14px; top: 14px; z-index: 99; background: #fff; border: 1px solid #dee3e9; border-radius: 999px; padding: 6px 8px 6px 14px; font-size: 11px; color: #5d6c7b; box-shadow: 0 8px 24px rgba(16,24,40,.12); display: flex; gap: 8px; align-items: center; }
  .toolbar button { font: inherit; font-weight: 700; color: #fff; background: #0064e0; border: 0; border-radius: 999px; padding: 7px 14px; cursor: pointer; }
  .page-header { display: flex; align-items: baseline; border-bottom: 0.75pt solid #000; padding-bottom: 2px; margin-bottom: 16px; font-size: 12pt; }
  .page-header .hl { white-space: nowrap; }
  .page-header .hr { margin-left: 50%; white-space: nowrap; }
  h1 { text-align: center; font-size: 18pt; margin: 8px 0 4px; }
  .meta { text-align: center; font-size: 11pt; color: #333; margin-bottom: 18px; }
  .q { margin: 0 0 14px; break-inside: avoid; page-break-inside: avoid; }
  .qhead { font-size: 11pt; color: #444; }
  .score { float: right; font-size: 10.5pt; color: #444; }
  .qtype { font-size: 9.5pt; color: #777; margin-left: 4px; }
  .stem { margin: 2px 0 4px; white-space: pre-wrap; }
  .plabel { font-size: 10pt; color: #555; border: 0.5pt solid #999; border-radius: 3px; padding: 0 4px; }
  .blank { letter-spacing: 1px; }
  .ans-line { border-bottom: 0.75pt solid #000; width: 65%; height: 22px; margin: 4px 0 0 18px; }
  .options { margin: 2px 0 0 18px; display: grid; grid-template-columns: 1fr 1fr; gap: 2px 18px; }
  .opt { white-space: pre-wrap; }
  table.match { width: 100%; border-collapse: collapse; margin-top: 4px; font-size: 11pt; }
  table.match th { text-align: left; font-size: 10pt; color: #555; border-bottom: 0.75pt solid #999; padding: 2px 4px; }
  table.match td { vertical-align: top; padding: 4px 4px; border-bottom: 0.5pt solid #ddd; }
  table.match td.mleft { width: 34%; font-weight: 600; }
  .cw-wrap { margin: 6px 0 0 18px; display: flex; gap: 18px; align-items: flex-start; flex-wrap: wrap; }
  table.cw-grid { border-collapse: collapse; }
  table.cw-grid td { width: 26px; height: 26px; padding: 0; text-align: center; vertical-align: middle; position: relative; font-size: 12pt; font-weight: 700; }
  table.cw-grid td.cw-on { border: 1pt solid #000; }
  table.cw-grid td.cw-off { border: none; }
  .cw-num { position: absolute; left: 2px; top: 0; font-size: 7pt; font-weight: 400; }
  .cw-clues { flex: 1; min-width: 240px; font-size: 10.5pt; }
  .cw-col { margin-bottom: 6px; }
  .cw-head { font-weight: 700; margin-bottom: 2px; }
  .cw-clue { margin: 0 0 2px; }
  .context { margin: 4px 0 0 18px; font-size: 10.5pt; color: #333; border-left: 2pt solid #999; padding-left: 8px; }
  .ctx-title { font-size: 9.5pt; color: #666; }
  .page-break { break-before: page; page-break-before: always; }
  h2.key-title { font-size: 16pt; margin: 0 0 4px; }
  .key-meta { font-size: 11pt; color: #333; margin-bottom: 12px; }
  .key-row { margin: 0 0 8px; padding-bottom: 4px; border-bottom: 0.5pt solid #ddd; white-space: pre-wrap; break-inside: avoid; }
  @page { size: A4; margin: 16mm 18mm 18mm; }
  @media print {
    .toolbar { display: none !important; }
    body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  }
</style>
</head>
<body>
  <div class="toolbar">
    <span>在打印窗口里把目标改成「另存为 PDF」</span>
    <button onclick="window.print()">打印 / 另存为 PDF</button>
  </div>
  <div class="sheet">
    <div class="page-header"><span class="hl">${esc(paper.headerLeft)}</span><span class="hr">${esc(paper.headerRight)}</span></div>
    <h1>${esc(titleText)}</h1>
    <div class="meta">${esc(paper.metaLine)}</div>
    ${qHtml}
    ${keyHtml}
  </div>
  <script>
    window.addEventListener('load', function () {
      setTimeout(function () { try { window.print(); } catch (e) {} }, 400);
    });
  </script>
</body>
</html>`;
}

// 复用 print.html 的 window.name 传 HTML 方案（见 studentScorePdf.ts:425-443）
const PRINT_PAYLOAD_PREFIX = 'ss-print:';

export function printQuizPdf(quiz: Quiz, opts: QuizExportOptions = {}): void {
  const html = buildQuizPaperHtml(quiz, opts);
  const w = window.open('', '_blank');
  if (!w) throw new Error('浏览器拦截了新窗口，请允许本站弹窗后重试');
  try {
    w.name = PRINT_PAYLOAD_PREFIX + html;
    w.location.replace(new URL('print.html', document.baseURI).href);
  } catch {
    w.document.open();
    w.document.write(html);
    w.document.close();
    w.focus();
  }
}

// ===== Word（docx） =====

const CALIBRI = 'Calibri';
const BODY = 24; // 12pt

function p(text: string, opts: { bold?: boolean; size?: number; align?: (typeof AlignmentType)[keyof typeof AlignmentType]; before?: number; after?: number; indent?: number; color?: string } = {}): Paragraph {
  return new Paragraph({
    alignment: opts.align,
    spacing: { before: opts.before ?? 0, after: opts.after ?? 80 },
    indent: opts.indent ? { left: opts.indent } : undefined,
    children: [new TextRun({ text, bold: opts.bold, font: CALIBRI, size: opts.size ?? BODY, color: opts.color })],
  });
}

function crosswordDocx(q: QuizQuestion): (Paragraph | Table)[] {
  const cw = q.crossword;
  if (!cw) return [];
  const out: (Paragraph | Table)[] = [];
  const rows: TableRow[] = [];
  for (let r = 0; r < cw.height; r++) {
    const cells: TableCell[] = [];
    for (let c = 0; c < cw.width; c++) {
      const cell = cw.grid[r]?.[c];
      const on = Boolean(cell && !cell.blocked && cell.letter);
      const border = on
        ? { style: BorderStyle.SINGLE, size: 4, color: '000000' }
        : { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
      const nums = (cell?.numbers ?? []).join(',');
      cells.push(new TableCell({
        width: { size: 420, type: WidthType.DXA },
        borders: { top: border, bottom: border, left: border, right: border },
        children: [
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { before: 0, after: 0 },
            children: [new TextRun({ text: nums, font: CALIBRI, size: 14 })],
          }),
        ],
      }));
    }
    rows.push(new TableRow({ height: { value: 420, rule: HeightRule.ATLEAST }, children: cells }));
  }
  out.push(new Table({
    rows,
    width: { size: cw.width * 420, type: WidthType.DXA },
    borders: {
      top: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
      bottom: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
      left: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
      right: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
      insideHorizontal: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
      insideVertical: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
    },
  }));
  out.push(p('', { after: 40 }));
  const across = cw.clues.filter((c) => c.direction === 'across').sort((a, b) => a.number - b.number);
  const down = cw.clues.filter((c) => c.direction === 'down').sort((a, b) => a.number - b.number);
  const clueText = (c: typeof across[number]) => (c.zh && c.en ? `${c.zh} — ${c.en}` : (c.zh || c.en || c.term));
  out.push(p('Across 横向', { bold: true, size: 22, after: 20 }));
  for (const c of across) out.push(p(`${c.number}. ${clueText(c)}`, { size: 21, after: 20, indent: 180 }));
  out.push(p('Down 纵向', { bold: true, size: 22, after: 20, before: 60 }));
  for (const c of down) out.push(p(`${c.number}. ${clueText(c)}`, { size: 21, after: 20, indent: 180 }));
  return out;
}

function matchingDocx(pm: PaperMatching): Table {
  const rows: TableRow[] = [
    new TableRow({
      children: [
        new TableCell({ width: { size: 3000, type: WidthType.DXA }, children: [p('术语 Term', { bold: true, size: 20 })] }),
        new TableCell({ width: { size: 5300, type: WidthType.DXA }, children: [p('释义 Definition', { bold: true, size: 20 })] }),
      ],
    }),
  ];
  const n = Math.max(pm.left.length, pm.right.length);
  for (let i = 0; i < n; i++) {
    const l = pm.left[i];
    const r = pm.right[i];
    rows.push(new TableRow({
      children: [
        new TableCell({ width: { size: 3000, type: WidthType.DXA }, children: [p(l ? `${l.no}. ${l.term}` : '', { size: 21, after: 40 })] }),
        new TableCell({ width: { size: 5300, type: WidthType.DXA }, children: [p(r ? `${r.letter}. ${r.definition}` : '', { size: 21, after: 40 })] }),
      ],
    }));
  }
  return new Table({
    rows,
    width: { size: 8300, type: WidthType.DXA },
    borders: {
      top: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
      bottom: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
      left: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
      right: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
      insideHorizontal: { style: BorderStyle.SINGLE, size: 2, color: 'DDDDDD' },
      insideVertical: { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' },
    },
  });
}

export async function exportQuizDocx(quiz: Quiz, opts: QuizExportOptions = {}): Promise<void> {
  const blank = opts.blank !== false;
  const includeContext = Boolean(opts.includeContext);
  const paper = buildQuizPaper(quiz, opts);
  const children: (Paragraph | Table)[] = [];

  children.push(new Paragraph({
    alignment: AlignmentType.CENTER,
    spacing: { before: 0, after: 80 },
    children: [new TextRun({ text: blank ? paper.title : `${paper.title}（答案版）`, bold: true, font: CALIBRI, size: 36 })],
  }));
  children.push(new Paragraph({
    alignment: AlignmentType.CENTER,
    spacing: { before: 0, after: 220 },
    children: [new TextRun({ text: paper.metaLine, font: CALIBRI, size: 22, color: '333333' })],
  }));

  for (const pq of paper.questions) {
    const q = pq.q;
    const labelPrefix = pq.promptLabel ? `[${pq.promptLabel}] ` : '';
    children.push(new Paragraph({
      spacing: { before: 120, after: 40 },
      tabStops: [{ type: TabStopType.RIGHT, position: 8300 }],
      children: [
        new TextRun({ text: `${pq.no}. `, bold: true, font: CALIBRI, size: BODY }),
        new TextRun({ text: `${pq.typeLabel}`, font: CALIBRI, size: 19, color: '666666' }),
        new TextRun({ text: `\t[${pq.points} 分]`, font: CALIBRI, size: 20, color: '444444' }),
      ],
    }));

    if (q.type === 'spelling') {
      children.push(p(`${labelPrefix}${pq.prompt}`, { indent: 240 }));
      children.push(p('________________________________________________________', { indent: 240, after: 120 }));
    } else if (q.type === 'choice' || q.type === 'stat_choice') {
      const stem = q.type === 'stat_choice' ? renderStatStem(q.stat?.stem ?? '') : pq.prompt;
      children.push(p(stem, { indent: 240 }));
      for (const o of pq.options ?? []) children.push(p(`${o.label}. ${o.text}`, { indent: 420, after: 20 }));
    } else if (q.type === 'matching' && pq.matching) {
      children.push(p(pq.prompt, { indent: 240 }));
      children.push(matchingDocx(pq.matching));
    } else if (q.type === 'crossword') {
      children.push(p(pq.prompt, { indent: 240 }));
      children.push(...crosswordDocx(q));
    } else if (q.type === 'stat_fill') {
      children.push(p(renderStatStem(q.stat?.stem ?? pq.prompt), { indent: 240 }));
      if (includeContext && q.stat?.context) {
        children.push(p('完整原文（已挖空）', { indent: 240, size: 19, color: '666666', before: 60, after: 20 }));
        children.push(p(renderStatStem(q.stat.context), { indent: 240, size: 21, color: '333333' }));
      }
    } else {
      children.push(p(pq.prompt, { indent: 240 }));
    }
  }

  if (!blank) {
    children.push(new Paragraph({ children: [new PageBreak()] }));
    children.push(p('答案与评分标准 Answer Key', { bold: true, size: 32, after: 40 }));
    children.push(p(`${paper.title} · 满分 ${paper.totalPoints} 分`, { size: 21, color: '333333', after: 160 }));
    for (const k of paper.answerKey) {
      children.push(new Paragraph({
        spacing: { before: 0, after: 100 },
        children: [
          new TextRun({ text: `${k.no}. `, bold: true, font: CALIBRI, size: BODY }),
          new TextRun({ text: `${k.typeLabel} `, font: CALIBRI, size: 19, color: '666666' }),
          new TextRun({ text: k.answer, font: CALIBRI, size: BODY }),
        ],
      }));
    }
  }

  // 首页页眉（照参考纸质作业模板）：左组名 + 居中制表位姓名栏 + 0.75pt 底边框线
  const firstHeader = new Header({
    children: [new Paragraph({
      tabStops: [{ type: TabStopType.CENTER, position: 4153 }],
      border: { bottom: { style: BorderStyle.SINGLE, size: 6, space: 1, color: '000000' } },
      spacing: { before: 0, after: 0 },
      children: [
        new TextRun({ text: paper.headerLeft, font: CALIBRI, size: 22 }),
        new TextRun({ children: [new Tab()], font: CALIBRI, size: 22 }),
        new TextRun({ text: paper.headerRight, font: CALIBRI, size: 22 }),
      ],
    })],
  });
  const emptyHeader = new Header({ children: [new Paragraph({ children: [] })] });

  const doc = new Document({
    styles: { default: { document: { run: { font: CALIBRI, size: BODY } } } },
    sections: [{
      properties: {
        titlePage: true,
        page: {
          size: { width: 11906, height: 16838 }, // A4
          margin: { top: 993, bottom: 1276, left: 1800, right: 1800, header: 851 },
        },
      },
      headers: { first: firstHeader, default: emptyHeader },
      children,
    }],
  });

  const blob = await Packer.toBlob(doc);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = quizExportFileName(quiz, blank, 'docx');
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

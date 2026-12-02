// 学生成绩导出（Excel）：分数记录 + 可选逐题明细。
//
// 口径与成绩页 / 答卷详情一致，全部复用 `lib/quiz.ts` 的判分函数：
//   · 拼写走别名容错（`isAnswerCorrect`）、选择按下标、匹配按 itemId 配对、填字逐词；
//   · 逐题明细里的「原始答案」取 `quiz_submissions.answers`，**不使用订正后的答案**；
//   · 分数变化一律摊开为：原始分 − 迟交罚分 + 订正加分 + 加分卡加分 = 最终结算分。
//
// 为什么用 xlsx 而不是 CSV：中文与多工作表（分数 / 明细 / 说明）在 CSV 里要么乱码、
// 要么得拆成多个文件；项目已依赖 `xlsx`（名单导入用），直接复用。

import * as XLSX from 'xlsx';
import type { Quiz, QuizSubmission } from './types';
import {
  TYPE_LABELS,
  answerText,
  correctAnswerText,
  crosswordClueResults,
  isAnswerCorrect,
} from './quiz';
import { SYLLABUS_LABELS } from './syllabus';

export type ExportScope = 'all' | 'homework' | 'quiz' | 'paper';
export type ExportDetail = 'score' | 'detail';

export interface ExportRecord {
  key: string;
  kind: 'homework' | 'quiz' | 'paper';
  title: string;
  date: string | null;
  original: number | null;   // 结算前的原始分（测验/作业 = 判分得分；考试 = 卷面分）
  penalty: number;           // 迟交罚分（正数 = 扣掉的分）
  bonus: number;             // 订正加分
  cardBonus: number;         // 加分卡加成
  final: number | null;      // 最终结算分
  full: number;
  percent: number | null;
  grade: string | null;
  note: string;
  syllabus: string | null;
  submissionId?: string;     // 作业/测验才有，用于取逐题作答
}

export interface ExportInput {
  studentName: string;
  email: string;
  records: ExportRecord[];
  quizzes: Quiz[];
  subs: QuizSubmission[];
  scope: ExportScope;
  detail: ExportDetail;
}

const KIND_TEXT: Record<ExportRecord['kind'], string> = {
  homework: '作业',
  quiz: '测验',
  paper: '考试',
};

const SCOPE_TEXT: Record<ExportScope, string> = {
  all: '全部',
  homework: '仅作业',
  quiz: '仅测验',
  paper: '仅考试',
};

const dayOf = (iso: string | null): string => (iso ? iso.slice(0, 10) : '');

const timeOf = (iso: string | null): string => {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('zh-CN');
};

const orBlank = (v: number | null): number | string => (v == null ? '' : v);

/**
 * 百分比 → 字母等第，仅用于**导出时**给作业 / 测验补算：
 * 网站上作业与测验没有官方等第（等第由学校在 ManageBac 按登分结果算），
 * 而试卷本身有分数线等第 —— 调用方应优先用记录自带的 `grade`。
 * 分档与 `lib/score.ts` 的 `SCHOOL_PCT` 一致：90 / 80 / 70 / 60 / 50 / 40。
 */
export function letterFromPercent(percent: number | null): string | null {
  if (percent == null || !Number.isFinite(percent)) return null;
  if (percent >= 90) return 'A*';
  if (percent >= 80) return 'A';
  if (percent >= 70) return 'B';
  if (percent >= 60) return 'C';
  if (percent >= 50) return 'D';
  if (percent >= 40) return 'E';
  return 'U';
}

export function filterByScope(records: ExportRecord[], scope: ExportScope): ExportRecord[] {
  return scope === 'all' ? records : records.filter((r) => r.kind === scope);
}

/** 分数记录表：不论导出范围与内容，都摊开分数变化 */
export function buildScoreRows(records: ExportRecord[], studentName: string, email: string): Record<string, string | number>[] {
  return records.map((r) => ({
    姓名: studentName,
    邮箱: email,
    类型: KIND_TEXT[r.kind],
    标题: r.title,
    大纲: r.syllabus ? (SYLLABUS_LABELS[r.syllabus] ?? r.syllabus) : '',
    日期: dayOf(r.date),
    满分: r.full,
    原始分: orBlank(r.original),
    迟交罚分: r.penalty ? -r.penalty : 0,
    订正加分: r.bonus,
    加分卡加分: r.cardBonus,
    最终结算分: orBlank(r.final),
    '百分比(%)': orBlank(r.percent),
    等第: r.grade ?? letterFromPercent(r.percent) ?? '',
    说明: r.note,
  }));
}

/** 逐题明细：匹配块逐对、填字块逐词，一行一个得分点 */
export function buildDetailRows(
  records: ExportRecord[],
  quizzes: Quiz[],
  subs: QuizSubmission[],
  studentName: string,
  email: string,
): Record<string, string | number>[] {
  const quizById = new Map(quizzes.map((q) => [q.id, q]));
  const subById = new Map(subs.map((s) => [s.id, s]));
  const out: Record<string, string | number>[] = [];

  for (const r of records) {
    if (r.kind === 'paper' || !r.submissionId) continue;
    const sub = subById.get(r.submissionId);
    if (!sub) continue;
    const quiz = quizById.get(sub.quiz_id);
    if (!quiz) continue;
    const answers = sub.answers ?? {};

    quiz.questions.forEach((q, qi) => {
      const base = {
        姓名: studentName,
        邮箱: email,
        类型: KIND_TEXT[r.kind],
        标题: quiz.title,
        交卷时间: timeOf(sub.submitted_at),
      };

      if (q.type === 'crossword' && q.crossword) {
        crosswordClueResults(q, answers).forEach((row, i) => {
          out.push({
            ...base,
            题号: `${qi + 1}-${i + 1}`,
            题型: TYPE_LABELS.crossword,
            词条: row.clue.term,
            题干: row.clue.zh || row.clue.en || row.clue.term,
            原始答案: row.input || '（未作答）',
            正确答案: row.clue.answer,
            判定: row.correct ? '对' : '错',
            得分: row.correct ? 1 : 0,
            满分: 1,
          });
        });
        return;
      }

      if (q.type === 'matching' && q.pairs) {
        q.pairs.forEach((p, i) => {
          const chosen = answers[p.itemId];
          const chosenPair = q.pairs?.find((x) => x.itemId === chosen);
          const blank = chosen === undefined || chosen === null || chosen === '';
          out.push({
            ...base,
            题号: `${qi + 1}-${i + 1}`,
            题型: TYPE_LABELS.matching,
            词条: p.term,
            题干: p.term,
            原始答案: blank ? '（未配对）' : (chosenPair ? chosenPair.definition : '（无效作答）'),
            正确答案: p.definition,
            判定: chosen === p.itemId ? '对' : '错',
            得分: chosen === p.itemId ? 1 : 0,
            满分: 1,
          });
        });
        return;
      }

      const a = answers[q.itemId];
      const ok = isAnswerCorrect(q, a);
      const shown = answerText(q, a);
      // 历史异常答卷里选择题可能直接存了选项文本（旧交卷 bug），
      // answerText 只认下标会返回空串；原样显示，避免把「有作答」导成「未作答」。
      const studentAnswer = shown
        || (a === undefined || a === null || a === '' ? '（未作答）' : String(a));
      out.push({
        ...base,
        题号: String(qi + 1),
        题型: TYPE_LABELS[q.type],
        词条: q.term,
        题干: q.prompt,
        原始答案: studentAnswer,
        正确答案: correctAnswerText(q),
        判定: ok ? '对' : '错',
        得分: ok ? 1 : 0,
        满分: 1,
      });
    });
  }
  return out;
}

const sanitizeFileName = (s: string): string => s.replace(/[\\/:*?"<>|]/g, '_').trim();

function download(wb: XLSX.WorkBook, filename: string): void {
  const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  const blob = new Blob([buf], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 生成并下载该学生的成绩工作簿；返回导出的记录数与明细行数（供界面提示） */
export function exportStudentScoresXlsx(input: ExportInput): { records: number; details: number } {
  const { studentName, email, records, quizzes, subs, scope, detail } = input;
  const scoped = filterByScope(records, scope);

  const wb = XLSX.utils.book_new();

  const scoreWs = XLSX.utils.json_to_sheet(buildScoreRows(scoped, studentName, email));
  scoreWs['!cols'] = [
    { wch: 10 }, { wch: 24 }, { wch: 8 }, { wch: 38 }, { wch: 10 },
    { wch: 12 }, { wch: 8 }, { wch: 10 }, { wch: 10 }, { wch: 10 },
    { wch: 12 }, { wch: 10 }, { wch: 8 }, { wch: 28 },
  ];
  XLSX.utils.book_append_sheet(wb, scoreWs, '分数记录');

  const wantDetail = detail === 'detail' && scope !== 'paper';
  const detailRows = wantDetail
    ? buildDetailRows(scoped, quizzes, subs, studentName, email)
    : [];
  if (wantDetail) {
    const dws = XLSX.utils.json_to_sheet(detailRows);
    dws['!cols'] = [
      { wch: 10 }, { wch: 24 }, { wch: 8 }, { wch: 30 }, { wch: 20 },
      { wch: 8 }, { wch: 10 }, { wch: 22 }, { wch: 40 }, { wch: 24 },
      { wch: 24 }, { wch: 6 }, { wch: 6 }, { wch: 6 },
    ];
    XLSX.utils.book_append_sheet(wb, dws, '逐题明细');
  }

  const notes: (string | number)[][] = [
    ['学生', studentName || '（未填姓名）'],
    ['邮箱', email],
    ['导出时间', new Date().toLocaleString('zh-CN')],
    ['导出范围', SCOPE_TEXT[scope]],
    ['导出内容', scope === 'paper' ? '分数记录（考试没有逐题作答数据）' : (wantDetail ? '分数记录 + 逐题明细' : '仅分数记录')],
    [],
    ['口径说明', ''],
    ['分数变化', '最终结算分 = 原始分 − 迟交罚分 + 订正加分 + 加分卡加分（服务端结算，最低 0、最高满分）。'],
    ['迟交罚分', '表中为负数，表示从原始分中扣除。'],
    ['原始答案', '逐题明细取交卷当时提交的作答，不使用订正后的答案；对错按题目快照判定。'],
    ['考试', '考试只有分数记录，没有逐题作答数据；百分比按该次组卷的分数线折算。'],
    ['等第', '考试按该次分数线；作业 / 测验没有官方等第，按百分比 90/80/70/60/50/40 换算为 A*/A/B/C/D/E/U（导出时补算）。'],
    ['日期', '作业 / 测验取交卷时间；考试取组卷创建日期（组卷没有单独的考试日期字段）。'],
    ['范围', '导出按所选范围（全部 / 作业 / 测验 / 考试），与页面上表格的筛选无关。'],
  ];
  const nws = XLSX.utils.aoa_to_sheet(notes);
  nws['!cols'] = [{ wch: 12 }, { wch: 80 }];
  XLSX.utils.book_append_sheet(wb, nws, '说明');

  const stamp = new Date();
  const datePart = `${stamp.getFullYear()}-${String(stamp.getMonth() + 1).padStart(2, '0')}-${String(stamp.getDate()).padStart(2, '0')}`;
  const base = sanitizeFileName(studentName || email || '学生');
  download(wb, `${base}_成绩_${datePart}.xlsx`);

  return { records: scoped.length, details: detailRows.length };
}

// 学生成绩单 PDF：用浏览器打印生成（打印窗口选「另存为 PDF」）。
//
// 为什么不做"点击直接下载 .pdf"：
//   · 浏览器原生打印是**矢量文字**，中文不依赖额外字体文件，A4 分页也由浏览器处理；
//   · 版面可以直接复用站点配色（钴蓝 #0064E0 / 中性灰 / 语义色），与网页观感一致；
//   · 不引入 jsPDF/html2canvas 这类会把文字栅格化的依赖。
// 代价是多一步「在打印窗口里把目标改成另存为 PDF」，页面上已写明。
//
// 版式：封面 + 成绩总览（每次作业一行）→ 逐题模式时，每份作业独立成页，
// 页首是分数变化条（原始分 / 迟交罚分 / 订正加分 / 加分卡 / 最终结算分），
// 下面是逐题明细（原始答案取交卷时作答，不看订正）。考试没有逐题数据，只出现在总览里。

import type { ExportInput, ExportRecord } from './studentScoreExport';
import { buildDetailRows, countDetailRows, filterByScope, letterFromPercent } from './studentScoreExport';
import { SYLLABUS_LABELS } from './syllabus';

export interface PdfInput extends ExportInput {
  className: string;
  /** 纸张方向：纵向（默认）/ 横向。横向更适合成绩总览的宽表。 */
  orientation?: 'portrait' | 'landscape';
}

const KIND_TEXT: Record<ExportRecord['kind'], string> = {
  homework: '作业',
  quiz: '测验',
  paper: '考试',
};

const KIND_CLASS: Record<ExportRecord['kind'], string> = {
  homework: 'homework',
  quiz: 'quiz',
  paper: 'paper',
};

const SCOPE_TEXT = { all: '全部', homework: '仅作业', quiz: '仅测验', paper: '仅考试' } as const;

const esc = (v: unknown): string =>
  String(v ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string,
  );

const dayOf = (iso: string | null): string => (iso ? iso.slice(0, 10) : '—');
const num = (v: number | null): string => (v == null ? '—' : String(v));

const CSS = `
:root {
  --primary: #0064E0;
  --primary-deep: #0457CB;
  --primary-soft: #0091FF;
  --primary-bg: #EAF2FE;
  --success: #237A38;
  --success-bg: #E9F6EC;
  --warning: #A6741B;
  --warning-bg: #FFF7E4;
  --critical: #C01834;
  --critical-bg: #FDEDF0;
  --ink: #1C1E21;
  --steel: #5D6C7B;
  --stone: #8595A4;
  --line: #DEE3E9;
  --soft: #F1F4F7;
  --font: "Inter", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body {
  font-family: var(--font);
  color: var(--ink);
  background: #fff;
  font-size: 10.5pt;
  line-height: 1.55;
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
}

.toolbar {
  position: fixed; right: 14px; top: 14px; z-index: 99;
  display: flex; gap: 8px; align-items: center;
  background: #fff; border: 1px solid var(--line); border-radius: 999px;
  box-shadow: 0 8px 24px rgba(16,24,40,.12); padding: 6px 8px 6px 14px;
  font-size: 11px; color: var(--steel);
}
.toolbar button {
  font: inherit; font-weight: 700; color: #fff; background: var(--primary);
  border: 0; border-radius: 999px; padding: 7px 14px; cursor: pointer;
}

.cover {
  border-radius: 16px; padding: 20px 24px 18px; color: #fff;
  background: linear-gradient(135deg, var(--primary-deep), var(--primary) 60%, var(--primary-soft));
}
.cover .brand { font-size: 10pt; font-weight: 700; letter-spacing: .08em; opacity: .9; }
.cover h1 { margin: 6px 0 2px; font-size: 22pt; line-height: 1.25; }
.cover .meta { font-size: 9.5pt; opacity: .94; }
.cover .chips { margin-top: 10px; display: flex; flex-wrap: wrap; gap: 6px; }
.cover .chip {
  font-size: 8.5pt; font-weight: 600; padding: 2px 9px; border-radius: 999px;
  background: rgba(255,255,255,.18); border: 1px solid rgba(255,255,255,.35);
}

.summary { display: flex; gap: 8px; margin: 12px 0 0; }
.summary .tile {
  flex: 1; border: 1px solid var(--line); border-radius: 12px; padding: 8px 12px; background: #fff;
}
.summary .tile b { display: block; font-size: 15pt; color: var(--primary); line-height: 1.2; }
.summary .tile span { font-size: 8.5pt; color: var(--steel); }

h2 { font-size: 13pt; margin: 0; }
.section-title {
  display: flex; align-items: baseline; gap: 8px;
  margin: 18px 0 8px; padding-bottom: 6px; border-bottom: 2px solid var(--primary-bg);
}
.section-title .hint { font-size: 8.5pt; color: var(--stone); }

table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; vertical-align: top; word-break: break-word; }
.overview th {
  font-size: 8pt; color: var(--steel); font-weight: 700; background: var(--soft);
  padding: 6px 6px; border-bottom: 1px solid var(--line); white-space: nowrap;
}
.overview td { font-size: 8.5pt; padding: 6px 6px; border-bottom: 1px solid var(--line); }
.overview td.no { white-space: nowrap; }
.overview tr { break-inside: avoid; }
.overview thead { display: table-header-group; }
.overview tr:last-child td { border-bottom: 0; }
.overview .title { font-weight: 600; }
.overview .num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.overview .final { color: var(--primary-deep); font-weight: 700; }

.tag {
  display: inline-block; font-size: 8pt; font-weight: 700; padding: 1px 8px;
  border-radius: 999px; background: var(--soft); color: var(--steel); white-space: nowrap;
}
.tag.homework { background: var(--success-bg); color: var(--success); }
.tag.quiz { background: var(--primary-bg); color: var(--primary-deep); }
.tag.paper { background: var(--warning-bg); color: var(--warning); }

.record { break-before: page; }
.record-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.record-head h2 { font-size: 15pt; }
.record-head .sub { font-size: 8.5pt; color: var(--steel); margin-top: 2px; }
.record-index { margin-left: auto; font-size: 8pt; color: var(--stone); white-space: nowrap; }
.record-note { font-size: 8pt; color: var(--stone); margin: 4px 0 0; }

.score-hero {
  margin: 14px 0 4px; padding: 18px 20px; border: 1px solid var(--line);
  border-radius: 14px; background: linear-gradient(180deg, #fff, var(--primary-bg));
}
.score-hero .main { display: flex; align-items: baseline; gap: 10px; }
.score-hero .main strong { font-size: 30pt; line-height: 1.1; color: var(--primary-deep); }
.score-hero .main span { font-size: 12pt; color: var(--steel); }
.score-hero .side { margin-top: 6px; display: flex; gap: 8px; align-items: center; }
.score-hero .pct {
  font-size: 12pt; font-weight: 700; color: var(--primary-deep);
  background: #fff; border: 1px solid var(--line); border-radius: 999px; padding: 2px 12px;
}
.score-hero .grade {
  font-size: 10pt; font-weight: 700; color: var(--warning);
  background: var(--warning-bg); border-radius: 999px; padding: 2px 10px;
}
.score-hero .which { font-size: 9pt; color: var(--steel); }

.ledger {
  display: flex; flex-wrap: wrap; gap: 6px; margin: 10px 0 12px;
  padding: 10px; border: 1px solid var(--line); border-radius: 12px; background: var(--soft);
}
.ledger .cell { flex: 1 1 0; min-width: 76px; text-align: center; }
.ledger .cell span { display: block; font-size: 7.5pt; color: var(--steel); }
.ledger .cell strong { display: block; font-size: 13pt; line-height: 1.3; font-variant-numeric: tabular-nums; }
.ledger .cell.final {
  background: var(--primary-bg); border-radius: 8px; padding: 2px 6px;
}
.ledger .cell.final strong { color: var(--primary-deep); }
.ledger .neg { color: var(--critical); }
.ledger .pos { color: var(--success); }

.detail th {
  font-size: 7.5pt; color: var(--steel); font-weight: 700; background: var(--soft);
  padding: 5px 6px; border-bottom: 1px solid var(--line); white-space: nowrap;
}
.detail td { font-size: 8pt; padding: 4px 6px; border-bottom: 1px solid var(--line); }
.detail tr { break-inside: avoid; }
.detail tr.ok td { background: #F7FCF8; }
.detail tr.bad td { background: #FFF8F9; }
.detail tr.note td { background: var(--warning-bg); color: var(--warning); font-size: 9pt; }
.detail .no { color: var(--stone); white-space: nowrap; font-variant-numeric: tabular-nums; }
.detail .verdict { font-weight: 700; white-space: nowrap; }
.detail .verdict.ok { color: var(--success); }
.detail .verdict.bad { color: var(--critical); }
.detail .answer { font-family: var(--font); }
.detail .correct { color: var(--success); }
.detail thead { display: table-header-group; }

.empty {
  border: 1px dashed var(--line); border-radius: 12px; padding: 22px;
  text-align: center; color: var(--steel); font-size: 9.5pt;
}
.foot { margin-top: 16px; padding-top: 8px; border-top: 1px solid var(--line); font-size: 8pt; color: var(--stone); }
.foot-note { margin: 6px 0 0; font-size: 8pt; color: var(--stone); line-height: 1.5; }

@media print {
  .toolbar { display: none !important; }
  .cover { border-radius: 12px; }
  .record { break-before: page; }
}
`;

function overviewRow(r: ExportRecord): string {
  const penalty = r.penalty ? `−${r.penalty}` : '0';
  const bonus = r.bonus ? `+${r.bonus}` : '0';
  const card = r.cardBonus ? `+${r.cardBonus}` : '0';
  const syl = r.syllabus ? (SYLLABUS_LABELS[r.syllabus] ?? r.syllabus) : '';
  // 考试用试卷自带的分数线等第；作业 / 测验没有官方等第，导出时按百分比补算
  const grade = r.grade ?? letterFromPercent(r.percent);
  return `<tr>
    <td class="no">${esc(dayOf(r.date))}</td>
    <td><span class="tag ${KIND_CLASS[r.kind]}">${KIND_TEXT[r.kind]}</span></td>
    <td class="title">${esc(r.title)}${syl ? `<span style="color:var(--stone);font-size:7.5pt"> · ${esc(syl)}</span>` : ''}</td>
    <td class="num">${num(r.original)}</td>
    <td class="num">${penalty}</td>
    <td class="num">${bonus}</td>
    <td class="num">${card}</td>
    <td class="num final">${num(r.final)}</td>
    <td class="num">${r.full || '—'}</td>
    <td class="num">${r.percent == null ? '—' : `${r.percent}%`}</td>
    <td class="num">${grade ? esc(grade) : ''}</td>
  </tr>`;
}

function detailTable(rows: Record<string, string | number>[]): string {
  const body = rows.map((row) => {
    // 旧版交卷格式的答卷只给一行说明（见 studentScoreExport 的 LEGACY_DETAIL_NOTE）
    if (row['判定'] === '—') {
      return `<tr class="note"><td colspan="7">${esc(row['题干'])}</td></tr>`;
    }
    const ok = row['判定'] === '对';
    return `<tr class="${ok ? 'ok' : 'bad'}">
      <td class="no">${esc(row['题号'])}</td>
      <td>${esc(row['题型'])}</td>
      <td>${esc(row['词条'])}</td>
      <td>${esc(row['题干'])}</td>
      <td class="answer">${esc(row['原始答案'])}</td>
      <td class="answer correct">${esc(row['正确答案'])}</td>
      <td class="verdict ${ok ? 'ok' : 'bad'}">${ok ? '对' : '错'}</td>
    </tr>`;
  }).join('');
  return `<table class="detail" style="table-layout:fixed">
    <colgroup>
      <col style="width:32px"><col style="width:44px"><col style="width:122px">
      <col style="width:29%"><col style="width:120px"><col style="width:29%"><col style="width:34px">
    </colgroup>
    <thead><tr>
      <th>题号</th><th>题型</th><th>词条</th><th>题干</th>
      <th>原始答案</th><th>正确答案</th><th>判定</th>
    </tr></thead>
    <tbody>${body}</tbody>
  </table>`;
}

function recordPage(
  r: ExportRecord,
  rows: Record<string, string | number>[],
  index: number,
  total: number,
  withDetail: boolean,
): string {
  const syl = r.syllabus ? (SYLLABUS_LABELS[r.syllabus] ?? r.syllabus) : '';
  const penalty = r.penalty ? `−${r.penalty}` : '0';
  const bonus = r.bonus ? `+${r.bonus}` : '0';
  const card = r.cardBonus ? `+${r.cardBonus}` : '0';
  const grade = r.grade ?? letterFromPercent(r.percent);
  const noDetailNote = !withDetail
    ? '本次导出为仅分数记录，未包含逐题明细。'
    : (r.kind === 'paper' ? '考试只有分数记录，没有逐题作答数据。' : '这份卷子没有可展示的逐题数据。');
  return `<section class="record">
    <div class="record-head">
      <span class="tag ${KIND_CLASS[r.kind]}">${KIND_TEXT[r.kind]}</span>
      <h2>${esc(r.title)}</h2>
      <span class="record-index">第 ${index} / ${total} 份</span>
    </div>
    <div class="record-head"><div class="sub">
      ${esc(dayOf(r.date))}${syl ? ` · ${esc(syl)}` : ''}${r.note ? ` · ${esc(r.note)}` : ''}
    </div></div>
    <div class="ledger">
      <div class="cell"><span>原始分</span><strong>${num(r.original)}</strong></div>
      <div class="cell"><span>迟交罚分</span><strong class="${r.penalty ? 'neg' : ''}">${penalty}</strong></div>
      <div class="cell"><span>订正加分</span><strong class="${r.bonus ? 'pos' : ''}">${bonus}</strong></div>
      <div class="cell"><span>加分卡加分</span><strong class="${r.cardBonus ? 'pos' : ''}">${card}</strong></div>
      <div class="cell final"><span>最终结算分</span><strong>${num(r.final)} / ${r.full || '—'}</strong></div>
      <div class="cell"><span>百分比</span><strong>${r.percent == null ? '—' : `${r.percent}%`}</strong></div>
      ${grade ? `<div class="cell"><span>等第</span><strong>${esc(grade)}</strong></div>` : ''}
    </div>
    ${rows.length ? `<p class="record-note">原始答案取交卷时的作答，不使用订正后的答案；对错按题目快照判定。</p>${detailTable(rows)}` : `
      <div class="score-hero">
        <div class="main"><strong>${num(r.final)}</strong><span>/ ${r.full || '—'} 分</span></div>
        <div class="side">
          <span class="pct">${r.percent == null ? '—' : `${r.percent}%`}</span>
          ${grade ? `<span class="grade">${esc(grade)}</span>` : ''}
          <span class="which">${KIND_TEXT[r.kind]}</span>
        </div>
      </div>
      ${noDetailNote ? `<p class="record-note">${noDetailNote}</p>` : ''}
    `}
  </section>`;
}

export function buildStudentScoresPdfHtml(
  input: PdfInput,
  opts: { autoPrint?: boolean } = {},
): { html: string; records: number; details: number } {
  const { studentName, email, className, records, quizzes, subs, scope, detail, orientation = 'portrait' } = input;
  const scoped = filterByScope(records, scope);
  const wantDetail = detail === 'detail' && scope !== 'paper';
  const allDetailRows = wantDetail
    ? buildDetailRows(scoped, quizzes, subs, studentName, email, input.answerEvents)
    : [];

  // 仅「含逐题明细」时每份记录独立成页：页首是当期标题、分数变化，下面是逐题明细。
  // 仅分数记录时不换页，成绩总览表一张表看完。
  // 两种都走同一次 window.print()，最终仍是一个 PDF 文档。
  const detailRecords = wantDetail ? scoped.filter((r) => r.kind !== 'paper') : [];
  const recordBlocks = detailRecords
    .map((r, i) => {
      const rows = buildDetailRows([r], quizzes, subs, studentName, email, input.answerEvents);
      return recordPage(r, rows, i + 1, detailRecords.length, true);
    })
    .join('');

  const counts = { homework: 0, quiz: 0, paper: 0 };
  for (const r of scoped) counts[r.kind] += 1;
  const pct = scoped.filter((r) => r.percent != null);
  const avg = pct.length
    ? Math.round(pct.reduce((sum, r) => sum + (r.percent as number), 0) / pct.length)
    : null;

  const overview = scoped.length
    ? `<table class="overview">
        <thead><tr>
          <th>日期</th><th>类型</th><th>标题</th>
          <th style="text-align:right">原始分</th><th style="text-align:right">迟交罚分</th>
          <th style="text-align:right">订正加分</th><th style="text-align:right">加分卡</th>
          <th style="text-align:right">最终结算分</th><th style="text-align:right">满分</th>
          <th style="text-align:right">百分比</th><th style="text-align:right">等第</th>
        </tr></thead>
        <tbody>${scoped.map(overviewRow).join('')}</tbody>
      </table>`
    : `<div class="empty">所选范围内没有可导出的成绩记录。</div>`;

  const stamp = new Date();
  const datePart = `${stamp.getFullYear()}-${String(stamp.getMonth() + 1).padStart(2, '0')}-${String(stamp.getDate()).padStart(2, '0')}`;
  const title = `${studentName || email}_成绩单_${datePart}`;

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${esc(title)}</title>
<style>${CSS}
@page { size: A4 ${orientation}; margin: 12mm 12mm 14mm; }
</style>
</head>
<body>
  <div class="toolbar">
    <span>在打印窗口里把目标改成「另存为 PDF」</span>
    <button onclick="window.print()">打印 / 另存为 PDF</button>
  </div>

  <header class="cover">
    <div class="brand">社会学词汇 · 学生成绩单</div>
    <h1>${esc(studentName || '（未填姓名）')}</h1>
    <div class="meta">${esc(email)}${className ? ` · ${esc(className)}` : ''} · 导出于 ${esc(stamp.toLocaleString('zh-CN'))}</div>
    <div class="chips">
      <span class="chip">范围：${SCOPE_TEXT[scope]}</span>
      <span class="chip">${scope === 'paper' ? '仅分数记录' : (wantDetail ? '分数 + 逐题明细' : '仅分数记录')}</span>
      <span class="chip">${scoped.length} 条记录</span>
      <span class="chip">A4 ${orientation === 'landscape' ? '横向' : '纵向'}</span>
    </div>
  </header>

  <div class="summary">
    <div class="tile"><b>${counts.homework}</b><span>作业</span></div>
    <div class="tile"><b>${counts.quiz}</b><span>测验</span></div>
    <div class="tile"><b>${counts.paper}</b><span>考试</span></div>
    <div class="tile"><b>${avg == null ? '—' : `${avg}%`}</b><span>平均折算分</span></div>
  </div>

  <div class="section-title">
    <h2>成绩总览</h2>
    <span class="hint">最终结算分 = 原始分 − 迟交罚分 + 订正加分 + 加分卡加分（最低 0、最高满分）</span>
  </div>
  ${overview}
  <p class="foot-note">
    等第口径：考试按该次分数线；作业 / 测验没有官方等第，按百分比换算
    （90 / 80 / 70 / 60 / 50 / 40 → A* / A / B / C / D / E，其余 U）。
  </p>

  ${recordBlocks}

  <p class="foot">
    社会学词汇 · 学生成绩单 · ${esc(studentName || email)} · 导出于 ${esc(stamp.toLocaleString('zh-CN'))}
    ${wantDetail ? ` · 逐题明细 ${countDetailRows(allDetailRows)} 条` : ''}
  </p>

  <script>
    ${opts.autoPrint === false ? '' : `window.addEventListener('load', function () {
      setTimeout(function () { try { window.print(); } catch (e) {} }, 400);
    });`}
  </script>
</body>
</html>`;

  return { html, records: scoped.length, details: countDetailRows(allDetailRows) };
}

/**
 * 打印页的数据前缀：先把整份 HTML 写进新窗口的 `window.name`，再把它导航到
 * `print.html`，由那个页面把内容写回自己并打印。
 *
 * 为什么不直接 `window.open('')` 再 document.write（旧做法）：
 * 那个窗口的地址是 `about:blank`，Chrome 打印时页脚左下角显示的正是文档地址，
 * 于是导出的 PDF 页脚会印成 "about:blank"。导航到站点自己的静态页之后，
 * 页脚显示的就是站点地址；`print.html` 里再 `history.replaceState` 到站点根，
 * 连 `/print.html` 这段也去掉。
 */
const PRINT_PAYLOAD_PREFIX = 'ss-print:';

export function printStudentScoresPdf(input: PdfInput): { records: number; details: number } {
  const { html, records, details } = buildStudentScoresPdfHtml(input);
  const w = window.open('', '_blank');
  if (!w) throw new Error('浏览器拦截了新窗口，请允许本站弹窗后重试');
  try {
    // window.name 在同一标签页跨导航保留，且没有 sessionStorage 的 5MB 配额
    w.name = PRINT_PAYLOAD_PREFIX + html;
    w.location.replace(new URL('print.html', document.baseURI).href);
  } catch {
    // 兜底：与旧实现一致（页脚仍会显示 about:blank，但导出不受影响）
    w.document.open();
    w.document.write(html);
    w.document.close();
    w.focus();
  }
  return { records, details };
}

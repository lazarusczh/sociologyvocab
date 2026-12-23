// 「分数换算」独立页：学生名单识别（规则优先、AI 兜底）+ 姓名抽取 + AI 提示词构造。
// 纯函数、不依赖网络 / 存储 / React，便于自测（app/scripts/score-converter-selftest.mts）。
//
// 设计要点：
//   · Excel 只读取「学生姓名」；原始分一律由教师批卷后手输。
//   · 规则识别能覆盖大多数名单表（有「姓名」表头、或一列 2–6 字中文 / 英文姓名）；
//     只有规则拿不准（表头含糊、多个候选列等）才把「表结构」交给站内 AI 识别——
//     发送给 AI 的只有栏目类文字 + 每格类型形状，**不含真实姓名**。

export type Cell = string | number | boolean | null | undefined;
export type Matrix = Cell[][];

export type RosterSource = 'header' | 'values' | 'none';
export type RosterConfidence = 'high' | 'medium' | 'low';

export interface RosterGuess {
  headerRow: number | null; // 0-based；null = 没有表头行
  nameCol: number;          // 0-based；-1 = 没找到
  dataStartRow: number;     // 0-based
  source: RosterSource;
  confidence: RosterConfidence;
  score: number;
  note: string;             // 给界面展示的一句话
}

export interface AiRosterSpec {
  headerRow: number | null;
  nameCol: number;
  dataStartRow: number;
  confidence: RosterConfidence;
}

export const ROSTER_AI_SYSTEM = '你是表格结构识别助手：只输出一个 JSON 对象，不要解释、不要代码围栏。';

/** 单元格 → 干净文本（不换行、合并连续空白） */
export const cellText = (v: Cell): string => (v == null ? '' : String(v))
  .replace(/\u00a0/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

const NAME_HEADER_EXACT = /^(学生姓名|姓名|名字|学生名字|学生|同学姓名|同学|name|studentname|students?name|fullname|pupil)$/i;
const NAME_HEADER_HINT = /(姓名|名字|name)/i;
const NON_NAME_HEADER = /(学号|考号|序号|编号|班|性别|成绩|分数|备注|电话|手机|邮箱|家长|父亲|母亲|地址|住址|考勤|组别|座号|\bid\b|\bno\.?\b|\bnumber\b|score|mark|class|gender|sex|remark|phone|email|parent|address)/i;
const FOOTER_RE = /(合计|总计|小计|备注|说明|制表|签字|签名|日期|班主任|任课|教师|老师|平均分|最高分|最低分|备注栏)/;

/** 这一格像不像「姓名」列的表头 */
export function isNameHeader(text: string): boolean {
  const s = cellText(text);
  if (!s || s.length > 20) return false;
  const key = s.replace(/[\s:：*＊]/g, '').replace(/[(（【[].*?[)）】\]]/g, '');
  if (NAME_HEADER_EXACT.test(key)) return true;
  return NAME_HEADER_HINT.test(s) && !NON_NAME_HEADER.test(s);
}

/** 像不像一个学生的姓名：2–6 字中文（可带 ·）或 2–40 字符英文姓名；不含数字 */
export function looksLikePersonName(s: string): boolean {
  if (!s || /\d/.test(s)) return false;
  if (/^[\u4e00-\u9fa5·]{2,6}$/.test(s)) return true;
  if (/^[A-Za-z][A-Za-z .'-]{1,39}$/.test(s)) return true;
  return false;
}

function colStats(matrix: Matrix, col: number, startRow: number) {
  let nonEmpty = 0;
  let nameLike = 0;
  let numeric = 0;
  const seen = new Set<string>();
  for (let r = Math.max(0, startRow); r < matrix.length; r++) {
    const s = cellText(matrix[r]?.[col]);
    if (!s) continue;
    if (FOOTER_RE.test(s)) continue;
    nonEmpty++;
    seen.add(s);
    if (/^\d+(\.\d+)?$/.test(s)) numeric++;
    else if (looksLikePersonName(s)) nameLike++;
  }
  return {
    nonEmpty,
    nameLike,
    numeric,
    ratio: nonEmpty ? nameLike / nonEmpty : 0,
    uniqueRatio: nonEmpty ? seen.size / nonEmpty : 0,
  };
}

/** 规则识别：先找「姓名」表头（可跨过标题行），找不到再按整列内容形状推断 */
export function detectRoster(matrix: Matrix): RosterGuess {
  const nRows = matrix.length;
  const nCols = matrix.reduce((m, r) => Math.max(m, r?.length ?? 0), 0);
  if (nRows === 0 || nCols === 0) {
    return { headerRow: null, nameCol: -1, dataStartRow: 0, source: 'none', confidence: 'low', score: 0, note: '工作表是空的' };
  }
  interface Cand { headerRow: number | null; nameCol: number; dataStartRow: number; source: RosterSource; score: number; ratio: number; nonEmpty: number; }
  const headerCands: Cand[] = [];
  const maxScan = Math.min(nRows, 15);
  for (let r = 0; r < maxScan; r++) {
    const row = matrix[r] ?? [];
    for (let c = 0; c < row.length; c++) {
      if (!isNameHeader(cellText(row[c]))) continue;
      const st = colStats(matrix, c, r + 1);
      if (st.nonEmpty === 0) continue;
      const score = 100 + st.ratio * 50 + Math.min(st.nonEmpty, 20) * 0.5;
      headerCands.push({ headerRow: r, nameCol: c, dataStartRow: r + 1, source: 'header', score, ratio: st.ratio, nonEmpty: st.nonEmpty });
    }
  }
  headerCands.sort((a, b) => b.score - a.score);
  const top = headerCands[0];
  if (top && top.ratio >= 0.5) {
    const second = headerCands.find((c) => c.nameCol !== top.nameCol);
    const ambiguous = !!second && second.score > top.score - 15;
    const confidence: RosterConfidence = ambiguous || top.ratio < 0.8 ? 'medium' : 'high';
    return {
      headerRow: top.headerRow,
      nameCol: top.nameCol,
      dataStartRow: top.dataStartRow,
      source: 'header',
      confidence,
      score: top.score,
      note: `按表头「${cellText(matrix[top.headerRow as number]?.[top.nameCol])}」识别为第 ${top.nameCol + 1} 列`
        + (ambiguous ? `；另有相近候选（第 ${second.nameCol + 1} 列），建议核对` : ''),
    };
  }
  // 没有可用表头 → 按整列内容形状推断（跳过前面的标题/空行，从第一个像姓名的格子开始）
  let best: (Cand & { firstRow: number }) | null = null;
  for (let c = 0; c < nCols; c++) {
    const st = colStats(matrix, c, 0);
    if (st.nonEmpty < 3 || st.ratio < 0.6) continue;
    const firstRow = matrix.findIndex((row) => looksLikePersonName(cellText(row?.[c])));
    if (firstRow < 0) continue;
    const score = st.ratio * 60 + Math.min(st.nonEmpty, 20);
    if (!best || score > best.score) {
      best = { headerRow: null, nameCol: c, dataStartRow: firstRow, source: 'values', score, ratio: st.ratio, nonEmpty: st.nonEmpty, firstRow };
    }
  }
  if (best) {
    return {
      headerRow: null,
      nameCol: best.nameCol,
      dataStartRow: best.dataStartRow,
      source: 'values',
      confidence: 'medium',
      score: best.score,
      note: `没有找到规范表头，按内容形状推断为第 ${best.nameCol + 1} 列`,
    };
  }
  return { headerRow: null, nameCol: -1, dataStartRow: 0, source: 'none', confidence: 'low', score: 0, note: '未能自动确定姓名列' };
}

/** 含控制字符 / 替换符（损坏或乱码文件里常见的垃圾字节） */
function hasGarbageChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || c === 0xfffd) return true;
  }
  return false;
}

/** 从矩阵里抽取姓名（去掉空行、页脚/合计行、数字、重复表头、乱码） */
export function extractNames(matrix: Matrix, nameCol: number, dataStartRow: number): string[] {
  if (nameCol < 0) return [];
  const out: string[] = [];
  for (let r = Math.max(0, dataStartRow); r < matrix.length; r++) {
    const s = cellText(matrix[r]?.[nameCol]);
    if (!s) continue;
    if (isNameHeader(s)) continue;
    if (FOOTER_RE.test(s)) continue;
    if (/^\d+(\.\d+)?$/.test(s)) continue;
    if (s.length > 30) continue;
    if (hasGarbageChars(s)) continue; // 损坏/乱码文件里的控制字符不算姓名
    if (!looksLikePersonName(s) && (s.length > 20 || /[，。；;]/.test(s))) continue;
    out.push(s);
  }
  return out;
}

/** 类似表头/栏目文字（会原样发给 AI；其余格子只发类型形状，保护学生姓名隐私） */
const HEADERISH_RE = /(姓名|名字|学生|同学|名单|学号|考号|序号|编号|班级|班别|性别|成绩|分数|电话|手机|邮箱|家长|父亲|母亲|住址|地址|备注|说明|年级|组别|座号|name|student|class|gender|sex|\bid\b|\bno\b|number|score|mark|phone|email|parent|address|remark|grade)/i;

function shapeOf(s: string): string {
  if (!s) return '';
  if (/^\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}/.test(s)) return '日期';
  if (/^\d+(\.\d+)?$/.test(s)) return '数字';
  if (/^[\dA-Za-z\-_/]+$/.test(s) && /\d/.test(s)) return '编号';
  if (/^[\u4e00-\u9fa5]+$/.test(s)) return s.length <= 4 ? `中文${s.length}字` : '中文长文本';
  if (/^[A-Za-z][A-Za-z .'-]+$/.test(s)) return `英文${s.split(/\s+/).length}词`;
  return '混合文本';
}

/** 给 AI 的提示词：只含栏目文字 + 单元格类型形状，不含真实姓名 */
export function buildRosterAiPrompt(sheetName: string, matrix: Matrix): string {
  const MAX_R = 14;
  const MAX_C = 10;
  const nCols = matrix.reduce((m, r) => Math.max(m, r?.length ?? 0), 0);
  const lines: string[] = [];
  for (let r = 0; r < Math.min(matrix.length, MAX_R); r++) {
    const cells: string[] = [];
    for (let c = 0; c < Math.min(nCols, MAX_C); c++) {
      const s = cellText(matrix[r]?.[c]);
      if (!s) continue;
      const shown = HEADERISH_RE.test(s) && s.length <= 30 ? s : shapeOf(s);
      cells.push(`列${c + 1}=${shown}`);
    }
    if (cells.length) lines.push(`第${r + 1}行：${cells.join(' | ')}`);
  }
  return [
    '下面是一份学生名单工作表的局部结构。每个单元格：表头/栏目类文字原样给出，其余单元格只给出类型形状（不含真实姓名）。行列号从 1 开始。',
    `Sheet 名：「${sheetName.slice(0, 40)}」；共 ${matrix.length} 行、最多 ${nCols} 列（下面只列前 ${MAX_R} 行、前 ${MAX_C} 列）。`,
    ...lines,
    '',
    '任务：找出学生「姓名」所在的列（不是学号/考号/序号/班级/性别/成绩/电话/家长），以及表头所在行和第一条学生数据所在行。',
    '只输出一个 JSON 对象，不要解释、不要代码围栏，格式：',
    '{"headerRow": 表头所在行号(没有表头填 0), "nameCol": 姓名列号, "dataStartRow": 第一条学生数据所在行号, "confidence": "high|medium|low"}',
  ].join('\n');
}

/** 导出结果表（xlsx 第一个 sheet）的二维数组 */
export interface ExportRow { name: string; raw: number; pct: number; grade: string }
export function buildResultAoa(rows: ExportRow[]): (string | number)[][] {
  return [
    ['序号', '学生姓名', '原始分', '换算分（100分制）', '等第'],
    ...rows.map((r, i) => [i + 1, r.name, r.raw, r.pct, r.grade] as (string | number)[]),
  ];
}

/** 导出标准表（xlsx 第二个 sheet）的二维数组：满分 + 各等第分数线 + 百分制锚点 */
export function buildStandardAoa(
  fullRaw: number,
  t: { A: number; B: number; C: number; D: number; E: number },
  aStar: number,
): (string | number)[][] {
  return [
    ['满分', fullRaw],
    ['等第', '原始分下限', '换算（100分制）锚点'],
    ['A*', aStar, 90],
    ['A', t.A, 80],
    ['B', t.B, 70],
    ['C', t.C, 60],
    ['D', t.D, 50],
    ['E', t.E, 40],
    ['U', 0, 0],
  ];
}

/** 解析 AI 返回的 JSON（容忍代码围栏/前后说明/尾随逗号），并校验行列号范围；1-based → 0-based */
export function parseRosterSpec(text: string, nRows: number, nCols: number): AiRosterSpec | null {
  if (!text) return null;
  let t = text.trim().replace(/^```[a-zA-Z]*\s*/, '').replace(/```\s*$/, '');
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  t = t.slice(a, b + 1).replace(/,\s*([}\]])/g, '$1');
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(t) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;
  const num = (v: unknown): number => {
    if (typeof v === 'number' && Number.isInteger(v)) return v;
    if (typeof v === 'string' && /^\d+$/.test(v.trim())) return Number(v.trim());
    return NaN;
  };
  const headerRow = num(obj.headerRow ?? 0);
  const nameCol = num(obj.nameCol);
  let dataStartRow = num(obj.dataStartRow);
  if (!Number.isFinite(nameCol) || nameCol < 1 || nameCol > nCols) return null;
  if (!Number.isFinite(headerRow) || headerRow < 0 || headerRow >= nRows) return null;
  if (!Number.isFinite(dataStartRow) || dataStartRow < 1 || dataStartRow > nRows) {
    dataStartRow = headerRow > 0 ? headerRow + 1 : 1;
  }
  if (headerRow > 0 && dataStartRow <= headerRow) dataStartRow = headerRow + 1;
  if (dataStartRow > nRows) return null;
  const rawConf = obj.confidence;
  const confidence: RosterConfidence = rawConf === 'high' || rawConf === 'medium' || rawConf === 'low' ? rawConf : 'medium';
  return {
    headerRow: headerRow > 0 ? headerRow - 1 : null,
    nameCol: nameCol - 1,
    dataStartRow: dataStartRow - 1,
    confidence,
  };
}

/**
 * 「分数换算」独立页纯函数自测（无网络）：
 *   - score.ts 的 buildRows / bandLinear / gradeOf：手动阈值下的换算口径与组卷器一致
 *   - scoreRoster.ts：名单规则识别（表头 / 内容形状）、姓名抽取、AI 提示词隐私（不含真实姓名）、AI 返回解析
 *   - 导出结果表 / 标准表的二维数组
 * 跑法：cd app && node --experimental-strip-types scripts/score-converter-selftest.mts
 */
import { buildRows, bandLinear, gradeOf } from '../src/lib/score.ts';
import {
  detectRoster, extractNames, isNameHeader, looksLikePersonName,
  buildRosterAiPrompt, parseRosterSpec, buildResultAoa, buildStandardAoa,
  type Matrix,
} from '../src/lib/scoreRoster.ts';

let pass = 0;
let fail = 0;
function check(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) { pass += 1; console.log(`  ok  ${name}`); }
  else { fail += 1; console.log(`  FAIL ${name}\n     got ${a}\n     want ${e}`); }
}

console.log('— 换算口径（与组卷器同一套 buildRows + bandLinear） —');
{
  // 26 分制样例：raw 20（A 档）→ 85
  const t26 = { A: 18, B: 16, C: 14, D: 11, E: 8 };
  const r26 = buildRows(t26, 26, 22);
  check('26 分制 raw 20 → 85.0（A）', [bandLinear(20, 26, r26), gradeOf(20, t26, 22)], [85, 'A']);
  check('26 分制 raw 22（A* 下限）→ 90', [bandLinear(22, 26, r26), gradeOf(22, t26, 22)], [90, 'A*']);
  check('26 分制 raw 26（满分）→ 100', bandLinear(26, 26, r26), 100);
  check('26 分制 raw 0 → 0（U）', [bandLinear(0, 26, r26), gradeOf(0, t26, 22)], [0, 'U']);

  // 35 分制：各档锚点 = 90/80/70/60/50/40
  const t35 = { A: 28, B: 26, C: 24, D: 22, E: 19 };
  const r35 = buildRows(t35, 35, 30);
  check('35 分制 raw 28 → 80', bandLinear(28, 35, r35), 80);
  check('35 分制 raw 26 → 70', bandLinear(26, 35, r35), 70);
  check('35 分制 raw 24 → 60', bandLinear(24, 35, r35), 60);
  check('35 分制 raw 19 → 40', bandLinear(19, 35, r35), 40);
  check('35 分制 raw 31（A* 档内）→ 92', bandLinear(31, 35, r35), 92);
  check('35 分制 raw 35 → 100', bandLinear(35, 35, r35), 100);

  // 手动阈值样例：满分 60，A*52 / A48 / B42 / C36 / D30 / E24
  const tm = { A: 48, B: 42, C: 36, D: 30, E: 24 };
  const rm = buildRows(tm, 60, 52);
  check('手动 raw 45（B 档）→ 75.0', bandLinear(45, 60, rm)?.toFixed(1), '75.0');
  check('手动 raw 6（U 档）→ 10.0', bandLinear(6, 60, rm)?.toFixed(1), '10.0');
  check('手动 raw 52 → 90（A*）', [bandLinear(52, 60, rm), gradeOf(52, tm, 52)], [90, 'A*']);
  check('手动 raw 48 → 80（A）', [bandLinear(48, 60, rm), gradeOf(48, tm, 52)], [80, 'A']);
  check('手动 raw 24 → 40（E）', [bandLinear(24, 60, rm), gradeOf(24, tm, 52)], [40, 'E']);
  check('手动 raw 60 → 100（A*）', [bandLinear(60, 60, rm), gradeOf(60, tm, 52)], [100, 'A*']);
  // 与组卷器同口径：A* 必填，gradeOf 永远给得出等第
  check('等第随阈值变化：raw 47 → A*', gradeOf(47, tm, 47), 'A*');
}

console.log('— 规则识别：表头 —');
{
  const std: Matrix = [
    ['序号', '姓名', '学号', '成绩'],
    ['1', '张三', '202501', '88'],
    ['2', '李四', '202502', '92'],
    ['3', '王五', '202503', '75'],
  ];
  const g = detectRoster(std);
  check('标准表：表头行 0 / 姓名列 1 / 数据从 1 起', [g.headerRow, g.nameCol, g.dataStartRow], [0, 1, 1]);
  check('标准表：按表头识别且高置信', [g.source, g.confidence], ['header', 'high']);
  check('标准表：抽出 3 个姓名', extractNames(std, g.nameCol, g.dataStartRow), ['张三', '李四', '王五']);

  const withTitle: Matrix = [
    ['2025学年高一(3)班学生名单', '', '', ''],
    ['序号', '学生姓名', '性别', '班级'],
    ['1', '张三', '男', '高一(3)班'],
    ['2', '李四', '女', '高一(3)班'],
    ['3', '王五', '男', '高一(3)班'],
  ];
  const g2 = detectRoster(withTitle);
  check('标题行在上：表头行 1 / 姓名列 1 / 数据从 2 起', [g2.headerRow, g2.nameCol, g2.dataStartRow], [1, 1, 2]);
  check('标题行在上：高置信', g2.confidence, 'high');
  check('标题行在上：抽出 3 个姓名', extractNames(withTitle, g2.nameCol, g2.dataStartRow), ['张三', '李四', '王五']);

  const parent: Matrix = [
    ['序号', '姓名', '家长姓名', '联系电话'],
    ['1', '张三', '张建国', '13800000001'],
    ['2', '李四', '李秀英', '13800000002'],
    ['3', '王五', '王强', '13800000003'],
  ];
  const g3 = detectRoster(parent);
  check('「姓名」与「家长姓名」并存：不选家长列', g3.nameCol, 1);
  check('家长姓名不算姓名表头 → 唯一候选，高置信', g3.confidence, 'high');
  check('抽出的是学生姓名', extractNames(parent, g3.nameCol, g3.dataStartRow), ['张三', '李四', '王五']);

  const multi: Matrix = [
    ['序号', '姓名', '英文姓名', '联系电话'],
    ['1', '张三', 'Zhang San', '13800000001'],
    ['2', '李四', 'Li Si', '13800000002'],
    ['3', '王五', 'Wang Wu', '13800000003'],
  ];
  const g3b = detectRoster(multi);
  check('「姓名」与「英文姓名」并存：两个候选 → 置信降为 medium（交给 AI/教师确认）', [g3b.nameCol, g3b.confidence], [1, 'medium']);

  const eng: Matrix = [
    ['Name', 'Class'],
    ['John Smith', '1A'],
    ['Mary Jane', '1B'],
    ['Tom', '1A'],
  ];
  const g4 = detectRoster(eng);
  check('英文表头：姓名列 0 高置信', [g4.nameCol, g4.confidence], [0, 'high']);
  check('英文姓名抽出', extractNames(eng, g4.nameCol, g4.dataStartRow), ['John Smith', 'Mary Jane', 'Tom']);

  check('isNameHeader：姓名 / 学生姓名（必填） / Name 是', [isNameHeader('姓名'), isNameHeader('学生姓名（必填）'), isNameHeader('Name')], [true, true, true]);
  check('isNameHeader：学号 / 班级 / 家长姓名 / 成绩 不是', [isNameHeader('学号'), isNameHeader('班级'), isNameHeader('家长姓名'), isNameHeader('成绩')], [false, false, false, false]);
  check('looksLikePersonName：张三 / John Smith 是；数字 / 长句 不是', [looksLikePersonName('张三'), looksLikePersonName('John Smith'), looksLikePersonName('202501'), looksLikePersonName('这是一个很长的说明句子')], [true, true, false, false]);
}

console.log('— 规则识别：无表头 / 内容形状 —');
{
  const colOnly: Matrix = [['张三'], ['李四'], ['王五'], ['赵六']];
  const g = detectRoster(colOnly);
  check('单列无表头：按内容识别为第 0 列', [g.source, g.nameCol, g.dataStartRow, g.confidence], ['values', 0, 0, 'medium']);
  check('单列无表头：抽出 4 人', extractNames(colOnly, g.nameCol, g.dataStartRow), ['张三', '李四', '王五', '赵六']);

  const titleNoHeader: Matrix = [['高一(3)班名单'], ['张三'], ['李四'], ['王五']];
  const g2 = detectRoster(titleNoHeader);
  check('无表头但有标题行：从第一个姓名开始读', [g2.nameCol, g2.dataStartRow], [0, 1]);
  check('标题行不算姓名', extractNames(titleNoHeader, g2.nameCol, g2.dataStartRow), ['张三', '李四', '王五']);

  const numCol: Matrix = [['1', '张三'], ['2', '李四'], ['3', '王五']];
  const g3 = detectRoster(numCol);
  check('第一列是序号数字：选第 1 列姓名', [g3.nameCol, g3.source], [1, 'values']);
  check('序号不算姓名', extractNames(numCol, g3.nameCol, g3.dataStartRow), ['张三', '李四', '王五']);

  const messy: Matrix = [
    ['姓名'],
    ['张三'],
    [''],
    ['李四'],
    ['王五'],
    ['合计'],
    ['班主任签字'],
    ['123'],
    ['姓名'],
  ];
  check('脏表：空行 / 合计 / 签字 / 数字 / 重复表头都跳过', extractNames(messy, 0, 1), ['张三', '李四', '王五']);
  check('乱码控制字符不算姓名（坏文件兜底）', extractNames([['\u0001\u0002\u0003\u0004'], ['张三'], ['李四'], ['王五']], 0, 0), ['张三', '李四', '王五']);

  const empty: Matrix = [[''], [''], ['学号'], ['202501']];
  const g4 = detectRoster(empty);
  check('没有姓名列：nameCol=-1 / low', [g4.nameCol, g4.confidence, g4.source], [-1, 'low', 'none']);
  check('nameCol=-1 抽出空', extractNames(empty, -1, 0), []);
  check('空表不崩', detectRoster([]).nameCol, -1);
}

console.log('— AI 提示词：只发栏目文字 + 类型形状，不含真实姓名 —');
{
  const sheet: Matrix = [
    ['2025学年高一(3)班学生名单', '', '', '', ''],
    ['序号', '姓名', '学号', '班级', '联系电话'],
    ['1', '张三', '20250101', '高一(3)班', '13800000001'],
    ['2', '李四', '20250102', '高一(3)班', '13800000002'],
    ['3', '欧阳娜娜', '20250103', '高一(3)班', '13800000003'],
    ['4', 'John Smith', '20250104', '高一(3)班', '13800000004'],
  ];
  const prompt = buildRosterAiPrompt('高一3班', sheet);
  const leaks = ['张三', '李四', '欧阳娜娜', 'John Smith', '20250101', '13800000001'].filter((x) => prompt.includes(x));
  check('提示词不含任何学生姓名 / 学号 / 电话', leaks, []);
  check('提示词保留表头文字（姓名 / 班级）', [prompt.includes('姓名'), prompt.includes('班级')], [true, true]);
  check('提示词含类型形状（中文2字 / 中文4字 / 英文2词）', [prompt.includes('中文2字'), prompt.includes('中文4字'), prompt.includes('英文2词')], [true, true, true]);
  check('提示词含行列号说明（第2行）', prompt.includes('第2行'), true);
  check('提示词长度在上限内（< 24000 字符）', prompt.length < 24000, true);

  const big: Matrix = Array.from({ length: 40 }, (_, i) => ['姓名', '学号'].map((h, c) => (i === 0 ? h : `${c === 0 ? '学生' : ''}${i}`)));
  const bigPrompt = buildRosterAiPrompt('大表', big);
  check('大表只发前 14 行', [bigPrompt.includes('第14行'), bigPrompt.includes('第15行')], [true, false]);
}

console.log('— AI 返回解析 —');
{
  const spec = parseRosterSpec('{"headerRow": 2, "nameCol": 3, "dataStartRow": 3, "confidence": "high"}', 20, 6);
  check('标准 JSON → 0-based', spec, { headerRow: 1, nameCol: 2, dataStartRow: 2, confidence: 'high' });
  const fenced = parseRosterSpec('好的，识别结果如下：\n```json\n{"headerRow":"0","nameCol":"1","dataStartRow":"1","confidence":"medium",}\n```', 10, 4);
  check('围栏 + 说明文字 + 字符串数字 + 尾随逗号', fenced, { headerRow: null, nameCol: 0, dataStartRow: 0, confidence: 'medium' });
  const noHeader = parseRosterSpec('{"headerRow": 0, "nameCol": 2, "dataStartRow": 1}', 10, 4);
  check('无表头 headerRow=0 → null', [noHeader?.headerRow, noHeader?.nameCol, noHeader?.dataStartRow], [null, 1, 0]);
  const fixStart = parseRosterSpec('{"headerRow": 3, "nameCol": 2, "dataStartRow": 2}', 10, 4);
  check('dataStartRow ≤ headerRow 时自动改为表头下一行', [fixStart?.headerRow, fixStart?.dataStartRow], [2, 3]);
  const missingStart = parseRosterSpec('{"headerRow": 2, "nameCol": 1}', 10, 4);
  check('缺 dataStartRow 时取表头下一行', missingStart?.dataStartRow, 2);
  check('列号越界 → null', parseRosterSpec('{"headerRow": 1, "nameCol": 9, "dataStartRow": 2}', 10, 4), null);
  check('列号 0 → null', parseRosterSpec('{"headerRow": 1, "nameCol": 0, "dataStartRow": 2}', 10, 4), null);
  check('行号越界 → null', parseRosterSpec('{"headerRow": 99, "nameCol": 1, "dataStartRow": 2}', 10, 4), null);
  check('非 JSON → null', parseRosterSpec('无法识别', 10, 4), null);
  check('空文本 → null', parseRosterSpec('', 10, 4), null);
}

console.log('— 导出二维数组 —');
{
  const aoa = buildResultAoa([
    { name: '张三', raw: 45, pct: 75.0, grade: 'B' },
    { name: '李四', raw: 52, pct: 90.0, grade: 'A*' },
  ]);
  check('结果表表头', aoa[0], ['序号', '学生姓名', '原始分', '换算分（100分制）', '等第']);
  check('结果表第一行', aoa[1], [1, '张三', 45, 75, 'B']);
  check('结果表第二行', aoa[2], [2, '李四', 52, 90, 'A*']);
  const std = buildStandardAoa(60, { A: 48, B: 42, C: 36, D: 30, E: 24 }, 52);
  check('标准表：满分 60 / A* 52 / 锚点 90', [std[0], std[2]], [['满分', 60], ['A*', 52, 90]]);
  check('标准表：A 行 / U 行', [std[3], std[8]], [['A', 48, 80], ['U', 0, 0]]);
}

console.log(`\n${pass} passed / ${fail} failed`);
if (fail > 0) process.exit(1);

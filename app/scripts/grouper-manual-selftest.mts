/**
 * grouper.ts 新增能力自测（纯函数，无网络）：
 *   - searchBank：人工手选的关键词检索（多词 AND、大小写、题干/观点句/考点/卷号/qid/分值）
 *   - markBlocksOf：当前题池可用的分值块（含 10+6 成对块）
 *   - assembleByCombo：按教师指定分值组合抽题（互不重复、不足整体失败、可复现）
 * 跑法：cd app && node --experimental-strip-types scripts/grouper-manual-selftest.mts
 */
import { readFileSync } from 'node:fs';
import {
  searchBank, markBlocksOf, assembleByCombo, assembleToTarget, assembleTemplate, TEMPLATES, feasibleCombos,
  type BankItem,
} from '../src/lib/grouper.ts';

const bank: BankItem[] = JSON.parse(readFileSync(new URL('../../question-bank.json', import.meta.url), 'utf8'));

let pass = 0;
let fail = 0;
function check(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) { pass += 1; console.log(`  ok  ${name}`); }
  else { fail += 1; console.log(`  FAIL ${name}\n     got ${a}\n     want ${e}`); }
}

const p1 = bank.filter((x) => x.source.paper === 1);

console.log('— searchBank：人工手选检索 —');
check('空查询返回空数组', searchBank(bank, '').length, 0);
check('纯空格查询返回空数组', searchBank(bank, '   ').length, 0);
{
  const hits = searchBank(p1, 'socialisation');
  check('关键词命中题干/观点句（不区分大小写）', hits.length > 0 && hits.every((h) => {
    const hay = [h.stem, h.statement ?? '', ...h.topics].join(' ').toLowerCase();
    return hay.includes('socialisation');
  }), true);
  check('大小写不敏感', searchBank(p1, 'SOCIALISATION').length, hits.length);
}
{
  // 多词 AND：既要有 family 又要有 S25 的卷号
  const hits = searchBank(p1, 'family S25');
  check('多关键词 AND（family + S25）', hits.length > 0 && hits.every((h) => h.source.session === 'S25'), true);
  check('多关键词 AND 无命中返回空', searchBank(p1, 'family S25 zzzzznotexist').length, 0);
}
{
  const byTopic = searchBank(p1, 'family');
  check('按考点命中', byTopic.length > 0 && byTopic.every((h) => {
    const hay = [h.stem, h.statement ?? '', ...h.topics, h.source.session, `qp${h.source.comp}`, h.qid, h.marks].join(' ').toLowerCase();
    return hay.includes('family');
  }), true);
  const byQid = searchBank(p1, 'W22_11_q3');
  check('按 qid 精确命中 1 题', byQid.length === 1 && byQid[0].qid === 'W22_11_q3', true);
  const bySrc = searchBank(p1, 'QP11 Q3');
  check('按卷号 + 题号命中', bySrc.length > 0 && bySrc.every((h) => h.source.comp === '11' && h.source.q === '3'), true);
  const byMarks = searchBank(p1, '10+6');
  check('按分值串命中', byMarks.length > 0 && byMarks.every((h) => h.marks === '10+6'), true);
}
check('未命中的词返回空', searchBank(p1, 'qqq-not-in-bank').length, 0);
check('只搜当前卷（P1 不含 P2 的题）', searchBank(p1, 'family').every((h) => h.source.paper === 1), true);

console.log('— markBlocksOf：可用分值块 —');
{
  const blocks = markBlocksOf(p1);
  check('P1 分值块 = 4/6/8/10+6/26', blocks.map((b) => b.marks), ['4', '6', '8', '10+6', '26']);
  check('10+6 块总分 16、可用数 = 题库里 statement-pair 数', blocks.find((b) => b.marks === '10+6'), { marks: '10+6', marksTotal: 16, available: 39 });
  check('4 分块可用 40', blocks.find((b) => b.marks === '4')?.available, 40);
  const p4 = markBlocksOf(bank.filter((x) => x.source.paper === 4));
  check('P4 只有 35 分块', p4.map((b) => b.marks), ['35']);
  const filtered = markBlocksOf(p1, ['社会认同的形成与变化（Social identity）']);
  const inPool = p1.filter((x) => x.topics.includes('社会认同的形成与变化（Social identity）'));
  check('考点筛选后分值块只统计池内题', filtered.reduce((s, b) => s + b.available, 0), inPool.length);
}

console.log('— assembleByCombo：人工指定分值组合 —');
{
  // 教师例子：30 分 = 3 道 4 分 + 3 道 6 分
  const slots = assembleByCombo(p1, [{ marks: '4', count: 3 }, { marks: '6', count: 3 }]);
  check('3×4 + 3×6 能组出', !!slots, true);
  const items = slots!.flatMap((s) => s.items);
  check('共 6 题', items.length, 6);
  check('总分 = 30', items.reduce((s, it) => s + it.marksTotal, 0), 30);
  check('分值构成 = 4×3 + 6×3', { m4: items.filter((i) => i.marks === '4').length, m6: items.filter((i) => i.marks === '6').length }, { m4: 3, m6: 3 });
  check('题目互不重复', new Set(items.map((i) => i.qid)).size, items.length);
  check('槽位标签/份数正确', slots!.map((s) => [s.spec.marks, s.spec.count, s.spec.marksTotal]), [['4', 3, 4], ['6', 3, 6]]);
}
{
  // 另一组合：1 道 4 分 + 1 道 26 分 = 30（与上一种并存，由教师决定）
  const slots = assembleByCombo(p1, [{ marks: '4', count: 1 }, { marks: '26', count: 1 }]);
  const items = slots!.flatMap((s) => s.items);
  check('1×4 + 1×26 总分 30、2 题', [items.reduce((s, it) => s + it.marksTotal, 0), items.length], [30, 2]);
  check('26 分块 marksTotal = 26', slots!.find((s) => s.spec.marks === '26')?.spec.marksTotal, 26);
}
{
  // 10+6 成对：整体按 16 分入卷，不拆成 10 与 6
  const slots = assembleByCombo(p1, [{ marks: '10+6', count: 2 }]);
  const items = slots!.flatMap((s) => s.items);
  check('2×10+6 共 2 题、总分 32', [items.length, items.reduce((s, it) => s + it.marksTotal, 0)], [2, 32]);
  check('10+6 题保持 statement-pair 原样（带 statement 与 parts）', items.every((i) => i.kind === 'statement-pair' && !!i.statement && i.parts?.length === 2), true);
  check('10+6 槽 marksTotal = 16', slots![0].spec.marksTotal, 16);
}
{
  // 不足：P1 只有 37 道 6 分题；要求 38 道 → 整体失败
  check('数量超过可用题数 → 返回 null（不返回半成品）', assembleByCombo(p1, [{ marks: '6', count: 38 }]), null);
  check('其中一块不足 → 整体 null', assembleByCombo(p1, [{ marks: '4', count: 1 }, { marks: '6', count: 38 }]), null);
  check('空组合 → null', assembleByCombo(p1, []), null);
  check('count 为 0 的项被忽略；全 0 → null', assembleByCombo(p1, [{ marks: '4', count: 0 }]), null);
  check('不存在的分值块（P1 无 35 分）→ null', assembleByCombo(p1, [{ marks: '35', count: 1 }]), null);
}
{
  // 去重：同一 marks 重复出现时只取第一条；可用 0 计数；负数忽略
  const slots = assembleByCombo(p1, [{ marks: '4', count: 2 }, { marks: '4', count: 5 }]);
  check('重复 marks 只按第一条取 2 题', slots![0].items.length, 2);
  check('负数份数忽略', assembleByCombo(p1, [{ marks: '4', count: -2 }]), null);
}
{
  // 可复现：同 seed 两次结果一致；不同 seed 通常会换题
  const a = assembleByCombo(p1, [{ marks: '4', count: 3 }], undefined, 42)!;
  const b = assembleByCombo(p1, [{ marks: '4', count: 3 }], undefined, 42)!;
  const c = assembleByCombo(p1, [{ marks: '4', count: 3 }], undefined, 43)!;
  check('同 seed 结果完全一致', a[0].items.map((i) => i.qid), b[0].items.map((i) => i.qid));
  check('不同 seed 结果不同（换一组题）', a[0].items.map((i) => i.qid).join() !== c[0].items.map((i) => i.qid).join(), true);
}
{
  // 考点筛选：所有入卷题都命中筛选的考点（用 P1 真实主考点）
  const topic = '社会认同的形成与变化（Social identity）';
  const pool = p1.filter((x) => x.topics.includes(topic));
  const want4 = Math.min(2, pool.filter((x) => x.marks === '4').length);
  check('筛选后的题池里 4 分题足够（夹具前提）', want4, 2);
  const slots = assembleByCombo(p1, [{ marks: '4', count: want4 }], [topic], 7);
  check('考点筛选生效：能组出且入卷题全部属于该考点', !!slots && slots.flatMap((s) => s.items).length === want4 && slots.flatMap((s) => s.items).every((it) => it.topics.includes(topic)), true);
}
{
  // 回归：原有自动凑分与模板组卷未受影响
  const auto = assembleToTarget(p1, 30);
  check('自动凑分仍能凑出 30', !!auto && auto.flatMap((s) => s.items).reduce((s, it) => s + it.marksTotal, 0), 30);
  const tpl = assembleTemplate(p1, TEMPLATES[0]);
  check('模板组卷仍能凑满 60', tpl.total, 60);
  check('模板 Q3 槽仍是 statement-pair 成对', tpl.slots.find((s) => s.spec.key === 'q3')?.items[0]?.kind, 'statement-pair');
}

console.log('— feasibleCombos：按满分列出可行分值组合 —');
{
  const bl = markBlocksOf(p1);
  const list = feasibleCombos(bl, 30, 20);
  const label = (c: typeof list[number]) => c.picks.map((p) => `${p.marks}x${p.count}`).join('+');
  check('P1 满分 30 可行组合数 = 10', list.length, 10);
  check('每个组合总分都等于 30', list.every((c) => c.total === 30), true);
  check('每个组合题数 = 份数之和且 ≤20', list.every((c) => c.count === c.picks.reduce((s, p) => s + p.count, 0) && c.count <= 20), true);
  check('每个组合各块份数不超过可用数', list.every((c) => c.picks.every((p) => p.count <= (bl.find((b) => b.marks === p.marks)?.available ?? 0))), true);
  check('组合互不重复', new Set(list.map(label)).size, list.length);
  check('包含 3×4 + 3×6', list.some((c) => label(c) === '4x3+6x3'), true);
  check('包含 1×4 + 1×26', list.some((c) => label(c) === '4x1+26x1'), true);
  check('包含 2×10+6 + 1×6 + 2×4', list.some((c) => label(c) === '4x2+6x1+10+6x1'), true);
  check('题数少的组合排前面（第一项题数 = 最少题数 2）', list[0].count, 2);
  check('组合列表题数单调不降', list.every((c, i) => i === 0 || list[i - 1].count <= c.count), true);
  // 与「手工份数」路径同源：任意组合交给 assembleByCombo 都能成卷且总分等于目标
  const ok = list.every((c) => {
    const slots = assembleByCombo(p1, c.picks);
    return !!slots && slots.flatMap((s) => s.items).reduce((s, it) => s + it.marksTotal, 0) === 30;
  });
  check('10 个组合都能按各自份数抽成 30 分卷', ok, true);
  // 题数上限：P1 30 分限 ≤2 题只剩 26+4 一种
  check('maxItems=2 时 30 分只剩 1 种（26+4）', feasibleCombos(bl, 30, 2).map(label), ['4x1+26x1']);
  check('maxItems=1 时 30 分无解（没有 30 分题）', feasibleCombos(bl, 30, 1).length, 0);
  // 无解 / 非法输入
  check('P1 满分 1 无法凑出', feasibleCombos(bl, 1).length, 0);
  check('P1 满分 29（奇数且非 26+...）无法凑出', feasibleCombos(bl, 29).length, 0);
  check('P1 满分 2 无法凑出', feasibleCombos(bl, 2).length, 0);
  check('target=0 → 空', feasibleCombos(bl, 0).length, 0);
  check('target 负数 → 空', feasibleCombos(bl, -10).length, 0);
  check('target 小数 → 空', feasibleCombos(bl, 30.5).length, 0);
  check('target NaN → 空', feasibleCombos(bl, Number.NaN).length, 0);
  // 其他满分
  check('P1 满分 60 有解（67 种）', feasibleCombos(bl, 60, 20).length, 67);
  check('P1 满分 42 含 2×4+8+26 等', feasibleCombos(bl, 42, 20).length > 0, true);
  // 其他试卷
  const p3 = bank.filter((x) => x.source.paper === 3);
  const p3l = feasibleCombos(markBlocksOf(p3), 30, 20);
  check('P3 满分 30 只有 1 种（26+4）', p3l.map(label), ['4x1+26x1']);
  check('P3 满分 30 无解以外：26 分有解', feasibleCombos(markBlocksOf(p3), 26, 20).length > 0, true);
  const p4 = bank.filter((x) => x.source.paper === 4);
  check('P4 满分 70 只有 1 种（2×35）', feasibleCombos(markBlocksOf(p4), 70, 20).map(label), ['35x2']);
  check('P4 满分 30 无法凑出', feasibleCombos(markBlocksOf(p4), 30, 20).length, 0);
  // 考点筛选：只按筛选后的题池算可用数
  const topic = '社会认同的形成与变化（Social identity）';
  const tf = feasibleCombos(markBlocksOf(p1, [topic]), 30, 20);
  check('考点筛选后仍是 30 分的可行组合且每块份数不超该考点可用数', tf.every((c) => c.picks.every((p) => p.count <= (markBlocksOf(p1, [topic]).find((b) => b.marks === p.marks)?.available ?? 0))), true);
  // 数量受 available 约束：人为把 4 分块可用数压到 1，含 4 分超过 1 道的组合应消失
  const scarce = bl.map((b) => (b.marks === '4' ? { ...b, available: 1 } : b));
  const sc = feasibleCombos(scarce, 30, 20);
  check('可用数受限时 4 分份数超过 1 的组合被排除', sc.every((c) => (c.picks.find((p) => p.marks === '4')?.count ?? 0) <= 1) && sc.length < 10, true);
}

console.log(`\n${pass} passed / ${fail} failed`);
if (fail > 0) process.exit(1);

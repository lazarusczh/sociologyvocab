/**
 * pastpaperTopics.ts（历年真题分值筛选模型）自测：纯函数 + 真实数据对拍。
 * 跑法：cd app && node --experimental-strip-types scripts/pastpaper-filter-selftest.mts
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  collectKeys, filterTopicsByMarks, marksCounts, marksOptions, marksTotal, topicCount,
  type PptData, type PptItem, type PptTopic,
} from '../src/lib/pastpaperTopics.ts';

let pass = 0;
let fail = 0;
function check(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) { pass += 1; console.log(`  ok  ${name}`); }
  else { fail += 1; console.log(`  FAIL ${name}\n     got ${a}\n     want ${e}`); }
}

const item = (marks: string): PptItem => ({ src: 'S26 QP11 Q3', marks, statement: '', instruction: '', note: '' });

// ---------------- 分值串 / 选项 / 计数 ----------------
console.log('分值串与选项');
check("marksTotal('4') = 4", marksTotal('4'), 4);
check("marksTotal('10+6') = 16", marksTotal('10+6'), 16);
check("marksTotal('26') = 26", marksTotal('26'), 26);
check("marksTotal('') = 0", marksTotal(''), 0);

const A2: PptTopic = { title: 'A2', level: 3, count: 1, items: [item('6')], children: [] };
const A1: PptTopic = { title: 'A1', level: 3, count: 2, items: [item('10+6'), item('26')], children: [] };
const A: PptTopic = { title: 'A', level: 2, count: 5, items: [item('4'), item('26')], children: [A1, A2] };
const B: PptTopic = { title: 'B', level: 2, count: 1, items: [item('4')], children: [] };
const C: PptTopic = { title: 'C', level: 2, count: 1, items: [item('')], children: [] };
const tree = [A, B, C];

check('topicCount(A) = 5', topicCount(A), 5);
check('分值选项按总分升序、去重、不含未标注', marksOptions(tree), ['4', '6', '10+6', '26']);
check('各分值题数', marksCounts(tree), { '4': 2, '6': 1, '10+6': 1, '26': 2 });

// ---------------- 按分值筛选 ----------------
console.log('按分值筛选');
check('空选择原样返回（同一引用）', filterTopicsByMarks(tree, []) === tree, true);

const only26 = filterTopicsByMarks(tree, ['26']);
check('单筛 26：只剩 A 一支', only26.map((t) => t.title), ['A']);
check('单筛 26：A 自身只留 26 分题', only26[0].items.map((it) => it.marks), ['26']);
check('单筛 26：A 的子树只剩 A1（A2 被剪掉）', only26[0].children.map((t) => t.title), ['A1']);
check('单筛 26：A1 只留 26 分题', only26[0].children[0].items.map((it) => it.marks), ['26']);
check('单筛 26：命中节点 count 重算', [only26[0].count, only26[0].children[0].count], [2, 1]);
check('单筛 26：总题数 2', only26.reduce((s, t) => s + topicCount(t), 0), 2);

const multi = filterTopicsByMarks(tree, ['4', '6']);
check('多选 4 + 6：保留 A、B 两支', multi.map((t) => t.title), ['A', 'B']);
check('多选 4 + 6：A 只剩 4 分题与 A2', [multi[0].items.map((it) => it.marks), multi[0].children.map((t) => t.title)], [['4'], ['A2']]);
check('多选 4 + 6：A 的 count = 2', multi[0].count, 2);
check('多选 4 + 6：总题数 3', multi.reduce((s, t) => s + topicCount(t), 0), 3);
check('多选 4 + 6：筛选后展开键', collectKeys(multi), ['0', '0.0', '1']);

check('没有命中的分值返回空树', filterTopicsByMarks(tree, ['35']), []);
check('筛选不修改原树', [A.items.length, A.children.length, A.count, marksOptions(tree).length], [2, 2, 5, 4]);

// ---------------- 真实数据对拍 ----------------
console.log('真实数据（public/pastpaper-topics.json）');
const here = dirname(fileURLToPath(import.meta.url));
const data = JSON.parse(readFileSync(join(here, '..', 'public', 'pastpaper-topics.json'), 'utf-8')) as PptData;
check('共 5 张卷', data.papers.length, 5);
for (const p of data.papers) {
  const opts = marksOptions(p.topics);
  const cnt = marksCounts(p.topics);
  check(`${p.label} 有分值选项`, opts.length > 0, true);
  check(`${p.label} 各分值题数合计 = total（${p.total}）`, opts.reduce((s, m) => s + cnt[m], 0), p.total);
  for (const m of opts) {
    const filtered = filterTopicsByMarks(p.topics, [m]);
    check(`${p.label} 单筛 ${m} 分 = ${cnt[m]} 题`, filtered.reduce((s, t) => s + topicCount(t), 0), cnt[m]);
  }
  const all = filterTopicsByMarks(p.topics, opts);
  check(`${p.label} 全选分值 = 不筛（${p.total} 题）`, all.reduce((s, t) => s + topicCount(t), 0), p.total);
}
check('Paper 4 Globalisation 只有 35 分', marksOptions(data.papers[3].topics), ['35']);
check('Paper 4 Media 只有 35 分', marksOptions(data.papers[4].topics), ['35']);
check('Paper 1 分值选项', marksOptions(data.papers[0].topics), ['4', '6', '8', '10+6', '26']);
check('Paper 3 分值选项', marksOptions(data.papers[2].topics), ['4', '8', '12', '26']);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);

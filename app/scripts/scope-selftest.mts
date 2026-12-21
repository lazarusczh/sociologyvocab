/**
 * scope.ts（日常练习范围模型）自测：纯函数，无网络 / 无 React。
 * 跑法：cd app && npx tsx scripts/scope-selftest.mts
 *      或 node --experimental-strip-types scripts/scope-selftest.mts
 */
import {
  allScope, defaultPapersForClass, defaultScopeForClass, filterByScope, gradeTagFromClassName, isAllScope,
  itemInScope, normalizeRecUnits, normalizeScope, rangeLabel, recToScope, recUnitsText, resolvePracticeScope,
  sameScope, scopeUnitDetail, unitCountOf, unitGroups, weekEndKey, weekRangeLabel, weekStartKey,
  type PracticeScopePref, type Scope, type RecUnit,
} from '../src/lib/scope.ts';
import type { VocabItem } from '../src/lib/types.ts';

let pass = 0;
let fail = 0;
function check(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) { pass += 1; console.log(`  ok  ${name}`); }
  else { fail += 1; console.log(`  FAIL ${name}\n     got ${a}\n     want ${e}`); }
}

const item = (id: string, type: 'term' | 'scholar', paper: string, category: string, unit: string[]): VocabItem => ({
  id, type, term: id, definition: '', paper, category, unit,
} as VocabItem);

const ALL4 = ['Paper 1', 'Paper 2', 'Paper 3', 'Paper 4'];
const ALL2 = ['Paper 1', 'Paper 2'];

// ---------------- 班名 → 年级（词边界） ----------------
console.log('班名识别');
check('A1 社会学 → A1', gradeTagFromClassName('A1 社会学'), 'A1');
check('A1社会学（无空格）→ A1', gradeTagFromClassName('A1社会学'), 'A1');
check('AS Sociology → A1', gradeTagFromClassName('AS Sociology'), 'A1');
check('A2 社会学 → A2', gradeTagFromClassName('A2 社会学'), 'A2');
check('G1 Sociology → G1', gradeTagFromClassName('G1 Sociology'), 'G1');
check('G2社会学 → G2', gradeTagFromClassName('G2社会学'), 'G2');
check('A2 优先于 A1', gradeTagFromClassName('A2 班'), 'A2');
check('CLASS 不误判', gradeTagFromClassName('CLASS A'), null);
check('ASIA 不误判', gradeTagFromClassName('ASIA 社会学'), null);
check('A10 不误判为 A1', gradeTagFromClassName('A10 班'), null);
check('Year 12 不误判', gradeTagFromClassName('Year 12 社会学'), null);
check('小写 a1 也认', gradeTagFromClassName('a1 社会学'), 'A1');

// ---------------- 班名 → 默认考卷 ----------------
console.log('默认考卷（软默认）');
check('9699 A1 → P1–P2', defaultPapersForClass('A1 社会学', '9699', ALL4), ['Paper 1', 'Paper 2']);
check('9699 AS → P1–P2', defaultPapersForClass('AS Sociology', null, ALL4), ['Paper 1', 'Paper 2']);
check('9699 A2 → P3–P4', defaultPapersForClass('A2 社会学', '9699', ALL4), ['Paper 3', 'Paper 4']);
check('0495 G1 → 两卷', defaultPapersForClass('G1 Sociology', '0495', ALL2), ALL2);
check('0495 G2 → 两卷', defaultPapersForClass('G2 Sociology', '0495', ALL2), ALL2);
check('0495 A2 → 两卷（0495 无三、四卷）', defaultPapersForClass('A2 社会学', '0495', ALL2), ALL2);
check('认不出 → 全部考卷（不设约束）', defaultPapersForClass('Year 12 社会学', '9699', ALL4), ALL4);
check('交集为空回落到全部', defaultPapersForClass('A1 班', '9699', ['Paper 3', 'Paper 4']), ['Paper 3', 'Paper 4']);
check('defaultScopeForClass', defaultScopeForClass('A2 社会学', '9699', ALL4), { papers: ['Paper 3', 'Paper 4'], unitsByPaper: {} });

// ---------------- 范围结构 ----------------
console.log('范围结构');
check('allScope 无单元', allScope(ALL4), { papers: ALL4, unitsByPaper: {} });
check('isAllScope 真', isAllScope(allScope(ALL4), ALL4), true);
check('isAllScope 假（少一卷）', isAllScope({ papers: ['Paper 1', 'Paper 2', 'Paper 3'], unitsByPaper: {} }, ALL4), false);
check('normalizeScope 按 allPapers 排序并裁剪', normalizeScope({ papers: ['Paper 4', 'Paper 1', 'Paper 9'], unitsByPaper: { 'Paper 1': ['a'], 'Paper 9': ['z'] } }, ALL4),
  { papers: ['Paper 1', 'Paper 4'], unitsByPaper: { 'Paper 1': ['a'] } });
check('normalizeScope 空 → 全部', normalizeScope({ papers: [], unitsByPaper: {} }, ALL2), { papers: ALL2, unitsByPaper: {} });
check('normalizeScope null', normalizeScope(null, ALL2), { papers: ALL2, unitsByPaper: {} });
check('sameScope 顺序无关', sameScope({ papers: ['Paper 2', 'Paper 1'], unitsByPaper: { 'Paper 1': ['x', 'y'] } }, { papers: ['Paper 1', 'Paper 2'], unitsByPaper: { 'Paper 1': ['y', 'x'] } }), true);
check('sameScope 单元不同', sameScope({ papers: ['Paper 1'], unitsByPaper: { 'Paper 1': ['x'] } }, { papers: ['Paper 1'], unitsByPaper: {} }), false);
check('unitCountOf', unitCountOf({ papers: ['Paper 1', 'Paper 2'], unitsByPaper: { 'Paper 1': ['a', 'b'], 'Paper 2': ['c'] } }), 3);

// ---------------- 过滤 ----------------
console.log('filterByScope');
const vocab: VocabItem[] = [
  item('p1-u1-term', 'term', 'Paper 1', '', ['社会化']),
  item('p1-u2-term', 'term', 'Paper 1', '', ['社会理论']),
  item('p1-u3-scholar', 'scholar', 'Paper 1', '', ['社会化']),
  item('p2-u1-term', 'term', 'Paper 2', 'Family', ['家庭多样性']),
  item('p2-u2-term', 'term', 'Paper 2', 'Family', ['性别平等']),
  item('p4-g-term', 'term', 'Paper 4', 'Globalisation', ['全球犯罪与不平等']),
  item('p4-m-term', 'term', 'Paper 4', 'Media', ['媒体所有权与控制']),
];
const defA1: Scope = { papers: ['Paper 1', 'Paper 2'], unitsByPaper: {} };
const ids = (xs: VocabItem[]) => xs.map((x) => x.id);
check('默认 A1 范围（术语）', ids(filterByScope(vocab, defA1, 'all', 'term')), ['p1-u1-term', 'p1-u2-term', 'p2-u1-term', 'p2-u2-term']);
check('默认 A1 全部类型含学者', ids(filterByScope(vocab, defA1, 'all', 'all')), ['p1-u1-term', 'p1-u2-term', 'p1-u3-scholar', 'p2-u1-term', 'p2-u2-term']);
check('自定义 P1 社会化（含学者）', ids(filterByScope(vocab, { papers: ['Paper 1'], unitsByPaper: { 'Paper 1': ['社会化'] } }, 'all', 'all')), ['p1-u1-term', 'p1-u3-scholar']);
check('自定义跨卷 [P1 社会理论, P2 家庭多样性]', ids(filterByScope(vocab, { papers: ['Paper 1', 'Paper 2'], unitsByPaper: { 'Paper 1': ['社会理论'], 'Paper 2': ['家庭多样性'] } }, 'all', 'all')), ['p1-u2-term', 'p2-u1-term']);
check('主题过滤 Globalisation', ids(filterByScope(vocab, allScope(ALL4), 'Globalisation', 'all')), ['p4-g-term']);
check('空主题下全部', ids(filterByScope(vocab, allScope(ALL4), 'all', 'all')).length, 7);
check('itemInScope 含单元匹配', itemInScope(vocab[3], { papers: ['Paper 1', 'Paper 2'], unitsByPaper: { 'Paper 2': ['家庭多样性'] } }), true);
check('itemInScope 不在卷内', itemInScope(vocab[5], defA1), false);

// ---------------- 文案 ----------------
console.log('文案');
check('rangeLabel 连续两卷', rangeLabel(['Paper 1', 'Paper 2'], ALL4), 'Paper 1–2');
check('rangeLabel 连续三卷', rangeLabel(['Paper 1', 'Paper 2', 'Paper 3'], ALL4), 'Paper 1–3');
check('rangeLabel 不连续', rangeLabel(['Paper 1', 'Paper 3'], ALL4), 'Paper 1、Paper 3');
check('rangeLabel 全部', rangeLabel(ALL4, ALL4), '全部考卷');
check('rangeLabel 单卷', rangeLabel(['Paper 2'], ALL4), 'Paper 2');
check('rangeLabel 0495 全两卷', rangeLabel(ALL2, ALL2), '全部考卷');
check('scopeUnitDetail 多卷部分细分', scopeUnitDetail({ papers: ['Paper 1', 'Paper 2'], unitsByPaper: { 'Paper 1': ['社会理论'] } }), 'Paper 1：社会理论；Paper 2 全部单元');
check('scopeUnitDetail 单卷细分', scopeUnitDetail({ papers: ['Paper 1'], unitsByPaper: { 'Paper 1': ['社会理论', '社会化'] } }), '社会理论、社会化');
check('scopeUnitDetail 无单元', scopeUnitDetail(defA1), '全部单元');
check('scopeUnitDetail 多卷都有细分', scopeUnitDetail({ papers: ['Paper 1', 'Paper 2'], unitsByPaper: { 'Paper 1': ['社会理论'], 'Paper 2': ['家庭多样性', '性别平等'] } }), 'Paper 1：社会理论；Paper 2：家庭多样性、性别平等');

// ---------------- 推荐 → 范围 ----------------
console.log('推荐');
const recUnits: RecUnit[] = [
  { paper: 'Paper 1', unit: '社会化' },
  { paper: 'Paper 2', unit: '家庭多样性' },
  { paper: 'Paper 2', unit: '性别平等' },
];
check('recToScope 归组', recToScope(recUnits), { papers: ['Paper 1', 'Paper 2'], unitsByPaper: { 'Paper 1': ['社会化'], 'Paper 2': ['家庭多样性', '性别平等'] } });
check('recToScope 跨卷乱序按卷号排', recToScope([{ paper: 'Paper 4', unit: 'x' }, { paper: 'Paper 1', unit: 'y' }]).papers, ['Paper 1', 'Paper 4']);
check('recToScope 去重', recToScope([{ paper: 'Paper 1', unit: 'a' }, { paper: 'Paper 1', unit: 'a' }]), { papers: ['Paper 1'], unitsByPaper: { 'Paper 1': ['a'] } });
check('recToScope 空', recToScope([]), { papers: [], unitsByPaper: {} });
check('recToScope 忽略畸形', recToScope([{ paper: '', unit: 'a' }, { paper: 'Paper 1', unit: '' }, null as unknown as RecUnit]), { papers: [], unitsByPaper: {} });
check('recUnitsText 去重保序', recUnitsText([...recUnits, { paper: 'Paper 1', unit: '社会化' }]), '社会化、家庭多样性、性别平等');
check('normalizeRecUnits 过滤非数组', normalizeRecUnits('oops'), []);
check('normalizeRecUnits 过滤畸形', normalizeRecUnits([{ paper: 'Paper 1', unit: 'a' }, { paper: 1 }, null, 'x', { paper: ' P2 ', unit: ' u ' }]), [{ paper: 'Paper 1', unit: 'a' }, { paper: 'P2', unit: 'u' }]);

// ---------------- 单元分组（学生卡 / 教师编辑） ----------------
console.log('unitGroups');
const g1 = unitGroups(vocab, ['Paper 1', 'Paper 2', 'Paper 4']);
check('三卷分组', g1.map((g) => g.paper), ['Paper 1', 'Paper 2', 'Paper 4']);
const p1u = g1[0].units;
check('P1 单元顺序：大纲内单元在前、大纲外新单元追加', p1u.map((u) => u.name), ['社会理论', '社会化']);
check('P1 社会化计数含学者', p1u.find((u) => u.name === '社会化')?.count, 2);
check('P1 社会理论计数 1', p1u.find((u) => u.name === '社会理论')?.count, 1);
check('P4 新旧单元都在（Globalisation/Media 合并）', g1[2].units.map((u) => u.name), ['全球犯罪与不平等', '媒体所有权与控制']);
const g2 = unitGroups(vocab, ['Paper 4'], undefined, 'Globalisation');
check('按主题过滤单元（Globalisation）', g2[0].units.map((u) => u.name), ['全球犯罪与不平等']);
const g3 = unitGroups(vocab.filter((v) => v.type === 'term'), ['Paper 1']);
check('术语过滤后计数', g3[0].units.find((u) => u.name === '社会化')?.count, 1);

// ---------------- 自然周 ----------------
console.log('自然周');
check('周一 → 本周一', weekStartKey(new Date(2026, 11, 21)), '2026-12-21');
check('周日 → 本周一', weekStartKey(new Date(2026, 11, 27)), '2026-12-21');
check('下周一 → 下周一', weekStartKey(new Date(2026, 11, 28)), '2026-12-28');
check('周三 → 本周一', weekStartKey(new Date(2026, 5, 17)), '2026-06-15');
check('weekEndKey', weekEndKey('2026-12-21'), '2026-12-27');
check('weekRangeLabel', weekRangeLabel('2026-12-21'), '12/21–12/27');
check('weekRangeLabel 跨年', weekRangeLabel('2026-12-28'), '2026/12/28–2027/1/3');

// ---------------- 生效范围解析（已采用 / 更新 / 撤回 / 跨周 / 未拉回） ----------------
console.log('resolvePracticeScope');
const W0 = '2026-12-21';
const W1 = '2026-12-28';
const defScope: Scope = { papers: ['Paper 1', 'Paper 2'], unitsByPaper: {} };
const customManual: Scope = { papers: ['Paper 1'], unitsByPaper: { 'Paper 1': ['社会化'] } };
const oldRec = { units: [{ paper: 'Paper 1', unit: '社会理论' }, { paper: 'Paper 2', unit: '家庭功能' }, { paper: 'Paper 2', unit: '社会政策与家庭变迁' }] as RecUnit[], updated_at: 't1' };
const newRec = { units: recUnits, updated_at: 't2' };
const recScopeOld = recToScope(oldRec.units);
const recScopeNew = recToScope(newRec.units);
const baseOpts = { weekStart: W0, defaultScope: defScope, allPapers: ALL4, recSettled: true };

const r0 = resolvePracticeScope({ manual: false }, { ...baseOpts, rec: null });
check('无偏好无推荐 → 本班默认', [r0.scope, r0.source, r0.recUpdated, r0.needsCleanup], [defScope, 'default', false, false]);

const r1 = resolvePracticeScope({ manual: true, scope: customManual }, { ...baseOpts, rec: null });
check('手动范围跨天沿用', [r1.scope, r1.source, r1.needsCleanup], [customManual, 'manual', false]);

const prefAccT1: PracticeScopePref = {
  manual: false, scope: undefined, dismissedWeek: undefined,
  accepted: { weekStart: W0, updatedAt: 't1', scope: recScopeOld },
};
const r2 = resolvePracticeScope(prefAccT1, { ...baseOpts, rec: oldRec });
check('已采用且版本一致 → 本周推荐，无更新', [r2.scope, r2.source, r2.recUpdated, r2.needsCleanup], [recScopeOld, 'rec', false, false]);

const prefAccOld: PracticeScopePref = { ...prefAccT1, accepted: { weekStart: W0, updatedAt: 't0', scope: recScopeOld } };
const r3 = resolvePracticeScope(prefAccOld, { ...baseOpts, rec: newRec });
check('已采用旧版、老师更新 → 仍用旧范围、标 recUpdated', [r3.scope, r3.source, r3.recUpdated, r3.needsCleanup], [recScopeOld, 'rec', true, false]);

const r4 = resolvePracticeScope(prefAccT1, { ...baseOpts, weekStart: W1, rec: null });
check('跨周 → 不延续，回到默认，清掉快照', [r4.scope, r4.source, r4.needsCleanup, r4.pref.accepted], [defScope, 'default', true, undefined]);

const prefAccPending: PracticeScopePref = {
  manual: false, scope: undefined, dismissedWeek: undefined,
  accepted: { weekStart: W0, updatedAt: 't1', scope: recScopeOld, prev: { scope: undefined, manual: false } },
};
const r5 = resolvePracticeScope(prefAccPending, { ...baseOpts, rec: null, recSettled: false });
check('推荐尚未拉回（recSettled=false）→ 不清快照', [r5.needsCleanup, r5.pref.accepted?.updatedAt, r5.source], [false, 't1', 'default']);
const r5b = resolvePracticeScope(r5.pref, { ...baseOpts, rec: oldRec, recSettled: true });
check('拉回后 → 本周推荐生效', [r5b.scope, r5b.source, r5b.needsCleanup], [recScopeOld, 'rec', false]);

const r6 = resolvePracticeScope(prefAccT1, { ...baseOpts, rec: null, recSettled: true });
check('老师撤回（recSettled 且无 rec）→ 失效回到默认，清快照', [r6.scope, r6.source, r6.needsCleanup, r6.pref.accepted, r6.pref.manual], [defScope, 'default', true, undefined, false]);

const prefAccWithPrev: PracticeScopePref = {
  manual: false, scope: undefined,
  accepted: { weekStart: W0, updatedAt: 't1', scope: recScopeOld, prev: { manual: true, scope: customManual } },
};
const r7 = resolvePracticeScope(prefAccWithPrev, { ...baseOpts, rec: null, recSettled: true });
check('撤回且有过手动范围 → 回到之后的手动范围', [r7.scope, r7.source, r7.pref.manual, r7.pref.scope, r7.needsCleanup], [customManual, 'manual', true, customManual, true]);

const r8 = resolvePracticeScope(prefAccWithPrev, { ...baseOpts, rec: newRec, weekStart: W1 });
check('跨周且有过手动范围 → 回到手动', [r8.scope, r8.source, r8.needsCleanup], [customManual, 'manual', true]);

const prefManualPlusRec: PracticeScopePref = { manual: true, scope: customManual };
const r9 = resolvePracticeScope(prefManualPlusRec, { ...baseOpts, rec: newRec });
check('手动范围存在 → 不自动采用推荐（source manual）', [r9.scope, r9.source], [customManual, 'manual']);

console.log(`\nTOTAL ${pass + fail}  PASS ${pass}  FAIL ${fail}`);
process.exit(fail ? 1 : 0);

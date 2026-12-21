// 日常练习的「范围」模型（2026-12-21）
//
// 背景：学生反馈「直接点开始」会在日常练习里遇到大量远超进度的术语。现在把范围从
// 「单张考卷」升级为可多选考卷 + 按卷细分单元，并按学生班级给出默认范围：
//   · 默认范围（软约束，可随时手动改）由班名推出：A1/AS → Paper 1–2；A2 → Paper 3–4；
//     0495 只有两卷，任何年级都是全部；认不出的班名不设默认（= 全部考卷）。
//   · 教师每周给每个班发布「本周推荐」（细到单元，可跨卷），学生在日常练习页首次
//     进入时决定是否采用；自然周有效（周一 00:00 起、周日 24:00 过期），不延续到下周。
// 本文件只放纯函数（无 React / 无 IO），便于 selftest 直接 import 验证。

import type { VocabItem } from './types';
import { normalizeSyllabus } from './syllabus';
import { unitOrderFor } from './unitMapping';

export type TypeFilter = 'all' | 'term' | 'scholar';

/** 练习范围：papers = 已选考卷（顺序无关）；unitsByPaper[paper] 为空/缺省 = 该卷全部单元 */
export interface Scope {
  papers: string[];
  unitsByPaper: Record<string, string[]>;
}

/** 推荐里的一个单元（教师端存进 practice_recommendations.units 的元素形状） */
export interface RecUnit {
  paper: string;
  unit: string;
}

export type ScopeSource = 'default' | 'manual' | 'rec';

/** 范围卡上来源徽标文案 */
export type ScopeTag = '本班默认' | '本周推荐' | '自定义范围' | '全部考卷';

export type ScopeGrade = 'A1' | 'A2' | 'G1' | 'G2';

// ---------------------------------------------------------------------------
// 班名 → 年级 → 默认考卷
// ---------------------------------------------------------------------------

/**
 * 从班名认年级（A1 / AS → A1；A2；G1；G2）。认不出返回 null。
 *
 * ⚠ 不用 `includes`：`CLASS`、`ASIA` 含 AS，`A10` 含 A1，都会误命中。
 * 这里用词边界（`\b`）保证 A1 / AS / A2 / G1 / G2 是独立的「词」。
 * （中文班名如「A1 社会学」「A1社会学」：数字/字母与汉字之间天然是词边界。）
 */
export function gradeTagFromClassName(className: string): ScopeGrade | null {
  const raw = (className || '').toUpperCase();
  if (/\bG\s*2\b/.test(raw)) return 'G2';
  if (/\bG\s*1\b/.test(raw)) return 'G1';
  if (/\bA\s*2\b/.test(raw)) return 'A2';
  if (/\bA\s*1\b/.test(raw) || /\bAS\b/.test(raw)) return 'A1';
  return null;
}

/**
 * 班名推出的默认考卷（与 allPapers 求交集；交集为空时回落到全部）。
 *   · 9699：A1/AS → Paper 1–2；A2 → Paper 3–4
 *   · 0495：只有 Paper 1–2 两卷（G1/G2 都是全卷）
 *   · 认不出年级 → 全部考卷（不设默认约束）
 */
export function defaultPapersForClass(
  className: string,
  syllabus: string | null | undefined,
  allPapers: string[],
): string[] {
  const all = [...allPapers];
  if (all.length === 0) return all;
  const grade = gradeTagFromClassName(className);
  if (!grade) return all;
  const syl = normalizeSyllabus(syllabus);
  if (syl === '0495') return all;
  const wanted = grade === 'A2' ? ['Paper 3', 'Paper 4'] : ['Paper 1', 'Paper 2'];
  const hit = wanted.filter((p) => all.includes(p));
  return hit.length ? hit : all;
}

export function allScope(papers: string[]): Scope {
  return { papers: [...papers], unitsByPaper: {} };
}

export function defaultScopeForClass(
  className: string,
  syllabus: string | null | undefined,
  allPapers: string[],
): Scope {
  return allScope(defaultPapersForClass(className, syllabus, allPapers));
}

export function isAllScope(scope: Scope, allPapers: string[]): boolean {
  return allPapers.length > 0 && allPapers.every((p) => scope.papers.includes(p));
}

/** 归一化：考卷按 allPapers 顺序、去掉不可用的卷；无有效考卷时回落到全部；单元只保留有内容的卷 */
export function normalizeScope(scope: Scope | null | undefined, allPapers: string[]): Scope {
  const src = scope ?? { papers: [], unitsByPaper: {} };
  const papers = allPapers.filter((p) => src.papers?.includes(p));
  const list = papers.length ? papers : [...allPapers];
  const unitsByPaper: Record<string, string[]> = {};
  for (const p of list) {
    const us = src.unitsByPaper?.[p] ?? [];
    if (us.length) unitsByPaper[p] = [...us];
  }
  return { papers: list, unitsByPaper };
}

export function sameScope(a: Scope, b: Scope): boolean {
  const ka = [...a.papers].sort().join('|');
  const kb = [...b.papers].sort().join('|');
  if (ka !== kb) return false;
  for (const p of a.papers) {
    const ua = [...(a.unitsByPaper[p] ?? [])].sort().join('|');
    const ub = [...(b.unitsByPaper[p] ?? [])].sort().join('|');
    if (ua !== ub) return false;
  }
  return true;
}

export function unitCountOf(scope: Scope): number {
  return Object.values(scope.unitsByPaper ?? {}).reduce((n, us) => n + (us?.length ?? 0), 0);
}

/** 某条词是否落在当前范围内（不校验考卷是否属于 allPapers；调用方负责 normalize） */
export function itemInScope(item: VocabItem, scope: Scope): boolean {
  if (!scope.papers.includes(item.paper)) return false;
  const us = scope.unitsByPaper?.[item.paper] ?? [];
  if (us.length === 0) return true;
  return us.some((u) => (item.unit ?? []).includes(u));
}

/** 按范围 + 主题（次级标签）+ 类型筛选。cat='all' 时不过滤主题。 */
export function filterByScope(
  items: VocabItem[],
  scope: Scope,
  cat: string = 'all',
  type: TypeFilter = 'all',
): VocabItem[] {
  return items.filter(
    (i) =>
      itemInScope(i, scope) &&
      (cat === 'all' || i.category === cat) &&
      (type === 'all' || i.type === type),
  );
}

// ---------------------------------------------------------------------------
// 展示文案
// ---------------------------------------------------------------------------

/** 考卷范围短名：全部考卷 / Paper 1–2 / Paper 1、Paper 3 */
export function rangeLabel(papers: string[], allPapers: string[] = []): string {
  const nums = papers
    .map((p) => {
      const m = /(\d+)/.exec(p);
      return m ? Number(m[1]) : NaN;
    })
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
  if (nums.length === 0) return '未选考卷';
  if (allPapers.length && papers.length >= allPapers.length) return '全部考卷';
  const parts: string[] = [];
  let start = nums[0];
  let prev = nums[0];
  for (let i = 1; i <= nums.length; i++) {
    const cur = nums[i];
    if (i < nums.length && cur === prev + 1) {
      prev = cur;
      continue;
    }
    parts.push(start === prev ? `Paper ${start}` : `Paper ${start}–${prev}`);
    if (i < nums.length) {
      start = cur;
      prev = cur;
    }
  }
  return parts.join('、');
}

/**
 * 单元摘要（按 Paper 顺序）：
 *   · 无单元限制 → '全部单元'
 *   · 单卷有细分 → '社会理论、社会化'
 *   · 多卷 → 'Paper 1：社会理论；Paper 2 全部单元'
 */
export function scopeUnitDetail(scope: Scope): string {
  const any = scope.papers.some((p) => (scope.unitsByPaper?.[p] ?? []).length > 0);
  if (!any) return '全部单元';
  const multi = scope.papers.length > 1;
  const parts: string[] = [];
  for (const p of scope.papers) {
    const us = scope.unitsByPaper?.[p] ?? [];
    if (us.length) parts.push((multi ? p + '：' : '') + us.join('、'));
    else parts.push(multi ? p + ' 全部单元' : '全部单元');
  }
  return parts.join('；');
}

/** 推荐单元列表 → 去重后的文案 '社会化、家庭多样性、性别平等' */
export function recUnitsText(units: RecUnit[]): string {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const u of units) {
    if (!u || !u.unit || seen.has(u.unit)) continue;
    seen.add(u.unit);
    names.push(u.unit);
  }
  return names.join('、');
}

/** 推荐单元列表 → 范围（按卷归组；同一单元可挂在多张卷下，互不影响） */
export function recToScope(units: RecUnit[]): Scope {
  const papers: string[] = [];
  const unitsByPaper: Record<string, string[]> = {};
  for (const u of units) {
    if (!u || !u.paper || !u.unit) continue;
    if (!papers.includes(u.paper)) papers.push(u.paper);
    const list = (unitsByPaper[u.paper] ??= []);
    if (!list.includes(u.unit)) list.push(u.unit);
  }
  papers.sort((a, b) => {
    const na = Number(/(\d+)/.exec(a)?.[1] ?? 99);
    const nb = Number(/(\d+)/.exec(b)?.[1] ?? 99);
    return na - nb;
  });
  return { papers, unitsByPaper };
}

/** 把数据库/外部传来的 units 收窄成合法 RecUnit[]（丢弃畸形元素） */
export function normalizeRecUnits(raw: unknown): RecUnit[] {
  if (!Array.isArray(raw)) return [];
  const out: RecUnit[] = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const paper = String((r as { paper?: unknown }).paper ?? '').trim();
    const unit = String((r as { unit?: unknown }).unit ?? '').trim();
    if (!paper || !unit) continue;
    out.push({ paper, unit });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 单元选项（按卷分组）
// ---------------------------------------------------------------------------

export interface UnitOption {
  name: string;
  count: number;
}

export interface PaperUnitGroup {
  paper: string;
  units: UnitOption[];
}

/**
 * 列出若干考卷下可选的单元（按 UNIT_ORDER 排序；不在 order 里的新单元追加在后面）。
 * items 应当已经过调用方的范围之外过滤（例如当前 cat / type），本函数只按 paper 归组。
 */
export function unitGroups(
  items: VocabItem[],
  papers: string[],
  order?: Record<string, string[]>,
  cat: string = 'all',
): PaperUnitGroup[] {
  const out: PaperUnitGroup[] = [];
  for (const paper of papers) {
    const inPaper = items.filter((i) => i.paper === paper && (cat === 'all' || i.category === cat));
    // 该卷当前可见的次级标签（去重）
    const cats = [...new Set(inPaper.map((i) => i.category || ''))];
    const ordered: string[] = [];
    for (const c of cats) {
      for (const u of unitOrderFor(paper, c, order)) {
        if (!ordered.includes(u)) ordered.push(u);
      }
    }
    // 词条里实际出现、但不在 order 里的单元（教师新加的）追加在后面
    for (const i of inPaper) {
      for (const u of i.unit ?? []) {
        if (u && !ordered.includes(u)) ordered.push(u);
      }
    }
    const units: UnitOption[] = [];
    for (const name of ordered) {
      const count = inPaper.filter((i) => (i.unit ?? []).includes(name)).length;
      if (count > 0) units.push({ name, count });
    }
    out.push({ paper, units });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 自然周（本地时区，周一 00:00 起、周日 24:00 止）
// ---------------------------------------------------------------------------

function pad2(n: number): string {
  return n < 10 ? '0' + n : String(n);
}

/** 给定日期所在自然周的周一（本地日期 YYYY-MM-DD） */
export function weekStartKey(d: Date = new Date()): string {
  const day = d.getDay(); // 0=周日
  const diff = day === 0 ? -6 : 1 - day;
  const m = new Date(d.getFullYear(), d.getMonth(), d.getDate() + diff);
  return `${m.getFullYear()}-${pad2(m.getMonth() + 1)}-${pad2(m.getDate())}`;
}

/** YYYY-MM-DD → 本地 Date（0 点）；解析失败返回 null */
export function parseDayKey(key: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(key || '');
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export function dayKey(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 周一 key → 周日 key（+6 天） */
export function weekEndKey(weekStart: string): string {
  const d = parseDayKey(weekStart) ?? new Date();
  d.setDate(d.getDate() + 6);
  return dayKey(d);
}

/** '2026-12-21' → '12/21–12/27'（跨年时带上年份） */
export function weekRangeLabel(weekStart: string): string {
  const a = parseDayKey(weekStart);
  if (!a) return weekStart;
  const b = parseDayKey(weekEndKey(weekStart)) ?? a;
  const md = (d: Date) => `${d.getMonth() + 1}/${d.getDate()}`;
  if (a.getFullYear() !== b.getFullYear()) {
    return `${a.getFullYear()}/${md(a)}–${b.getFullYear()}/${md(b)}`;
  }
  return `${md(a)}–${md(b)}`;
}

// ---------------------------------------------------------------------------
// 本地持久化的学生范围偏好（存 storage.ts，按用户命名空间隔离）
// ---------------------------------------------------------------------------

export interface PracticeScopePref {
  /** 学生手动改过范围（且未恢复默认）→ 跨天沿用；false = 跟随班级默认 */
  manual: boolean;
  scope?: Scope;
  /** 已采用的本周推荐快照（含教师更新时的比对版本 updatedAt；prev 用于撤回/过期后回到之前的手动范围） */
  accepted?: {
    weekStart: string;
    updatedAt: string;
    scope: Scope;
    prev?: { manual: boolean; scope?: Scope };
  };
  /** 点了「本周内不再提示」的周（weekStart）；下周自然失效 */
  dismissedWeek?: string;
}

export interface ResolvedPracticeScope {
  /** 当前生效范围（软约束；学生随时可改） */
  scope: Scope;
  /** rec = 已采用本周推荐；manual = 手动范围（含撤回/过期后回到的旧手动）；default = 本班默认 */
  source: ScopeSource;
  /** 已采用的是旧版推荐，且教师周中更新了（显示「老师更新了」条，不是弹窗） */
  recUpdated: boolean;
  /** 清理后的偏好：过期 / 撤回时已去掉 accepted，恢复 prev 手动或默认 */
  pref: PracticeScopePref;
  /** 持久化层发现 accepted 被清掉 → 写回 storage */
  needsCleanup: boolean;
}

/**
 * 生效范围解析（纯函数）：已采用的推荐（本周且有推荐）> 之前的手动 > 本班默认。
 *   · 已采用快照只在本周有效；跨周即过期，不延续到下周
 *   · 教师撤回（recSettled 且 rec=null）→ 失效，回到「采用前的手动范围或本班默认」
 *   · rec 还没拉回来（recSettled=false）时不会把 accepted 清掉，也不会弹窗
 */
export function resolvePracticeScope(
  pref: PracticeScopePref,
  opts: {
    weekStart: string;
    rec: { units: RecUnit[]; updated_at: string } | null;
    defaultScope: Scope;
    allPapers: string[];
    /** 是否已确定「本周推荐有没有」（拉取完成 / 或未分班）；网络失败时为 false，保留 accepted */
    recSettled: boolean;
  },
): ResolvedPracticeScope {
  const { weekStart, rec, defaultScope, allPapers, recSettled } = opts;
  const acceptedNow = pref.accepted && pref.accepted.weekStart === weekStart ? pref.accepted : null;
  const acceptedActive = !!(acceptedNow && rec);
  const recUpdated = !!(acceptedActive && rec && acceptedNow!.updatedAt !== rec.updated_at);
  const expiredOrWithdrawn = !!(
    pref.accepted &&
    (pref.accepted.weekStart !== weekStart || (recSettled && !rec))
  );
  let cleaned = pref;
  if (expiredOrWithdrawn && pref.accepted) {
    const prev = pref.accepted.prev;
    cleaned = {
      ...pref,
      accepted: undefined,
      manual: pref.manual || !!prev?.manual,
      scope: pref.manual ? pref.scope : prev?.scope,
      dismissedWeek: pref.accepted.weekStart !== weekStart ? undefined : pref.dismissedWeek,
    };
  }
  const acc = cleaned.accepted && cleaned.accepted.weekStart === weekStart ? cleaned.accepted : null;
  const accActive = !!(acc && rec);
  let scope: Scope;
  let source: ScopeSource;
  if (accActive && acc) {
    scope = normalizeScope(acc.scope, allPapers);
    source = 'rec';
  } else if (cleaned.manual && cleaned.scope) {
    scope = normalizeScope(cleaned.scope, allPapers);
    source = 'manual';
  } else if (acc?.prev?.manual && acc.prev.scope) {
    scope = normalizeScope(acc.prev.scope, allPapers);
    source = 'manual';
  } else {
    scope = defaultScope;
    source = 'default';
  }
  return { scope, source, recUpdated, pref: cleaned, needsCleanup: !!pref.accepted && !cleaned.accepted };
}

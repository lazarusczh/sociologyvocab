// 历年真题展示页（PastPaperTopics）的数据类型与纯函数：考点计数、分值选项、按分值筛选后的考点树。
// 与页面组件分离，便于 scripts/pastpaper-filter-selftest.mts 在 node 下直接对拍。
export interface PptItem {
  src: string;          // 如 S26 QP11 Q3 / Specimen 2
  marks: string;        // '' 或 4 / 10+6 / 12 / 26 / 35
  statement: string;    // 观点陈述（引号内），'' 表示该行无 statement
  instruction: string;  // 题干的其余指令部分
  note: string;         // md 行尾备注（（media）/ ⚠… /（兼属…））
}
export interface PptTopic {
  title: string;
  level: number;
  count: number;
  items: PptItem[];
  children: PptTopic[];
}
export interface PptPaper {
  label: string;
  file: string;
  title: string;
  total: number;
  topics: PptTopic[];
}
export interface PptData {
  papers: PptPaper[];
}

export function topicCount(t: PptTopic): number {
  return t.items.length + t.children.reduce((s, c) => s + topicCount(c), 0);
}

export function collectKeys(topics: PptTopic[], prefix = ''): string[] {
  const out: string[] = [];
  topics.forEach((t, i) => {
    const k = prefix ? `${prefix}.${i}` : String(i);
    out.push(k, ...collectKeys(t.children, k));
  });
  return out;
}

/** 分值串的总分：'4' → 4、'10+6' → 16（用于选项按分值从小到大排序） */
export function marksTotal(marks: string): number {
  return (marks.match(/\d+/g) || []).reduce((s, n) => s + Number(n), 0);
}

function walkTopics(topics: PptTopic[], cb: (t: PptTopic) => void) {
  for (const t of topics) {
    cb(t);
    walkTopics(t.children, cb);
  }
}

/** 当前卷实际出现的分值（去重，按总分升序；未标注分值的题不产生选项） */
export function marksOptions(topics: PptTopic[]): string[] {
  const set = new Set<string>();
  walkTopics(topics, (t) => { for (const it of t.items) if (it.marks) set.add(it.marks); });
  return [...set].sort((a, b) => marksTotal(a) - marksTotal(b) || a.localeCompare(b, 'en', { numeric: true }));
}

/** 各分值题数（键与 marksOptions 一致；未标注分值的题不计入） */
export function marksCounts(topics: PptTopic[]): Record<string, number> {
  const out: Record<string, number> = {};
  walkTopics(topics, (t) => {
    for (const it of t.items) if (it.marks) out[it.marks] = (out[it.marks] || 0) + 1;
  });
  return out;
}

/**
 * 按分值筛选考点树：多选取并集；空集合表示不筛，原样返回。
 * 只保留命中分值的题目，一个题都没有的分支整支剪掉；命中节点的 count 重算为筛选后的题数。
 */
export function filterTopicsByMarks(topics: PptTopic[], selected: readonly string[]): PptTopic[] {
  if (selected.length === 0) return topics;
  const sel = new Set(selected);
  const out: PptTopic[] = [];
  for (const t of topics) {
    const items = t.items.filter((it) => sel.has(it.marks));
    const children = filterTopicsByMarks(t.children, selected);
    if (items.length === 0 && children.length === 0) continue;
    const kept: PptTopic = { ...t, items, children };
    kept.count = items.length + children.reduce((s, c) => s + c.count, 0);
    out.push(kept);
  }
  return out;
}

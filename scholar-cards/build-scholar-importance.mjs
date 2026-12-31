/**
 * 学者卡牌“重要度”草案生成脚本（v0.3，按 194 张卡口径：单人卡 + 合著团队卡）
 *
 * 输入：scholar-master.json、textbook-mentions.json
 * 输出：importance-draft.json / importance-draft.csv
 *
 * 思路：
 * - 教材核心度：三本 9699 教材正文 safe_pages 加权求和（旧版 0.5，避免与新版重复计权）；
 * - 学术引用：OpenAlex 作者总被引量（仅 standard 档案），取 log10(1+被引) 后计算百分位；
 * - 引用缺失/档案异常的单人卡与合著团队卡不剔除、不补零，引用百分位暂按 0.5 中性处理并明确标注；
 * - 综合分 = 0.6 * 教材百分位 + 0.4 * 引用百分位；
 * - 全池（单人卡 + 合著团队卡）按 5%/15%/25%/30%/25% 分成 UR/SR/R/N/C。
 *
 * 这是抽卡设计用的数据草案，不是学者等级，也不是学生认知稀有度。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const master = JSON.parse(fs.readFileSync(path.join(HERE, 'scholar-master.json'), 'utf8'));
const mentions = JSON.parse(fs.readFileSync(path.join(HERE, 'textbook-mentions.json'), 'utf8'));

const TEXTBOOK_WEIGHT = 0.6;
const CITATION_WEIGHT = 0.4;
const NEUTRAL_CITATION_PERCENTILE = 0.5;

const TIERS = [
  { key: 'UR', label: '传说', share: 0.05 },
  { key: 'SR', label: '史诗', share: 0.15 },
  { key: 'R', label: '稀有', share: 0.25 },
  { key: 'N', label: '普通', share: 0.3 },
  { key: 'C', label: '基础', share: 0.25 },
];
const HIGH_TIERS = new Set(['UR', 'SR']);
const BOOK_KEYS = ['coursebook_2019', 'haralambos_2019', 'livesey_old'];
const BOOK_WEIGHTS = Object.fromEntries(
  BOOK_KEYS.map((b) => [b, Number(mentions.meta?.books?.[b]?.weight ?? 0)]),
);

const mentionById = new Map(mentions.scholars.map((s) => [s.scholar_id, s]));
if (mentionById.size !== master.scholars.length) {
  throw new Error(
    `教材提及表与主表人数不一致：mentions=${mentionById.size}, master=${master.scholars.length}`,
  );
}

function round4(x) {
  return Math.round(x * 10000) / 10000;
}

function makePercentile(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return (v) => {
    const n = sorted.length;
    if (n <= 1) return 0.5;
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] < v) lo = mid + 1;
      else hi = mid;
    }
    const first = lo;
    hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] <= v) lo = mid + 1;
      else hi = mid;
    }
    const tieCount = lo - first;
    // 并列取组中位百分位，最低为 0、最高为 1。
    return (first + tieCount / 2 - 0.5) / (n - 1);
  };
}

const rows = master.scholars.map((p) => {
  const m = mentionById.get(p.id);
  if (!m) throw new Error(`缺少教材提及记录：${p.id} ${p.name}`);

  const bookPages = {};
  for (const b of BOOK_KEYS) bookPages[b] = Number(m.books?.[b]?.safe_pages ?? 0);
  const textbookRawPages = BOOK_KEYS.reduce((sum, b) => sum + bookPages[b], 0);
  const textbookWeightedPages = BOOK_KEYS.reduce(
    (sum, b) => sum + bookPages[b] * BOOK_WEIGHTS[b],
    0,
  );

  const oa = p.openalex || {};
  const citationEligible =
    oa.cited_by_count != null &&
    oa.citation_quality === 'standard' &&
    ['auto', 'confirmed'].includes(oa.match_status);
  const citedByCount = citationEligible ? Number(oa.cited_by_count) : null;
  const citationMetric = citationEligible ? Math.log10(1 + citedByCount) : null;

  let citationMissingReason = '';
  if (!citationEligible) {
    if (p.kind === 'group') citationMissingReason = '合著团队卡不对应单一 OpenAlex 作者档案，不把成员被引相加';
    else if (!p.openalex) citationMissingReason = '无 OpenAlex 档案';
    else if (oa.cited_by_count == null) {
      citationMissingReason =
        oa.match_status === 'not_found'
          ? 'OpenAlex 未找到'
          : '暂无可靠单一作者档案';
    } else {
      citationMissingReason = `OpenAlex 档案质量=${oa.citation_quality || '未知'}，不直接使用被引量`;
    }
  }

  return {
    scholar_id: p.id,
    name: p.name,
    kind: p.kind ?? 'person',
    group_members: p.group_members ?? [],
    categories: p.categories || [],
    papers: p.papers || [],
    entry_count: p.entry_count ?? null,
    book_pages: bookPages,
    textbook_raw_pages: textbookRawPages,
    textbook_weighted_pages: textbookWeightedPages,
    citation_eligible: citationEligible,
    cited_by_count: citedByCount,
    works_count: citationEligible ? oa.works_count ?? null : null,
    citation_metric: citationMetric,
    citation_quality: oa.citation_quality || null,
    match_status: oa.match_status || null,
    citation_note: oa.citation_note || oa.note || '',
    citation_missing_reason: citationMissingReason,
    openalex_url: citationEligible ? oa.url || null : null,
    textbook_percentile: null,
    citation_percentile: null,
  };
});

const textbookPercentile = makePercentile(rows.map((r) => r.textbook_weighted_pages));
const citationPool = rows.filter((r) => r.citation_eligible);
const citationPercentile = makePercentile(citationPool.map((r) => r.citation_metric));

for (const r of rows) {
  r.textbook_percentile = round4(textbookPercentile(r.textbook_weighted_pages));
  r.citation_percentile = r.citation_eligible
    ? round4(citationPercentile(r.citation_metric))
    : null;
  r.citation_percentile_used = r.citation_eligible
    ? r.citation_percentile
    : NEUTRAL_CITATION_PERCENTILE;
  r.citation_missing = !r.citation_eligible;
  r.score = round4(
    TEXTBOOK_WEIGHT * r.textbook_percentile +
      CITATION_WEIGHT * r.citation_percentile_used,
  );
}

rows.sort(
  (a, b) =>
    b.score - a.score ||
    b.textbook_weighted_pages - a.textbook_weighted_pages ||
    (b.cited_by_count ?? -1) - (a.cited_by_count ?? -1) ||
    a.name.localeCompare(b.name, 'en'),
);

// 最大余数法分配整数配额；余数并列时按 TIERS 顺序。
const rawCounts = TIERS.map((t) => t.share * rows.length);
const tierCounts = rawCounts.map((x) => Math.floor(x));
let remaining = rows.length - tierCounts.reduce((a, b) => a + b, 0);
while (remaining > 0) {
  let best = -1;
  let bestFrac = -Infinity;
  for (let i = 0; i < TIERS.length; i++) {
    const frac = rawCounts[i] - tierCounts[i];
    if (frac > bestFrac + 1e-12) {
      bestFrac = frac;
      best = i;
    }
  }
  tierCounts[best]++;
  remaining--;
}

const cards = [];
let cursor = 0;
for (let i = 0; i < TIERS.length; i++) {
  const tier = TIERS[i];
  for (let j = 0; j < tierCounts[i]; j++) {
    const r = rows[cursor++];
    cards.push({
      rank: cursor,
      scholar_id: r.scholar_id,
      name: r.name,
      kind: r.kind,
      group_members: r.group_members,
      tier: tier.key,
      tier_label: tier.label,
      score: r.score,
      score_raw: r.score,
      textbook_percentile: r.textbook_percentile,
      citation_percentile: r.citation_percentile,
      citation_percentile_used: r.citation_percentile_used,
      citation_missing: r.citation_missing,
      citation_missing_reason: r.citation_missing_reason,
      textbook_weighted_pages: r.textbook_weighted_pages,
      textbook_raw_pages: r.textbook_raw_pages,
      book_pages: r.book_pages,
      cited_by_count: r.cited_by_count,
      works_count: r.works_count,
      citation_quality: r.citation_quality,
      match_status: r.match_status,
      citation_note: r.citation_note,
      openalex_url: r.openalex_url,
      categories: r.categories,
      papers: r.papers,
      entry_count: r.entry_count,
    });
  }
}

const tiers = TIERS.map((t) => {
  const group = cards.filter((c) => c.tier === t.key);
  return {
    key: t.key,
    label: t.label,
    count: group.length,
    share_of_pool: round4(group.length / cards.length),
    score_max: group[0]?.score ?? null,
    score_min: group[group.length - 1]?.score ?? null,
    textbook_weighted_pages_min: Math.min(...group.map((c) => c.textbook_weighted_pages)),
    textbook_weighted_pages_max: Math.max(...group.map((c) => c.textbook_weighted_pages)),
    citation_missing_count: group.filter((c) => c.citation_missing).length,
  };
});

const highCount = tiers
  .filter((t) => HIGH_TIERS.has(t.key))
  .reduce((sum, t) => sum + t.count, 0);
const highShare = highCount / cards.length;
const noHighInFirstFour = Math.pow(1 - highShare, 4);
const expectedCountsPerPack = {};
for (const t of tiers) {
  const p = t.count / cards.length;
  expectedCountsPerPack[t.key] = round4(
    p * (5 - noHighInFirstFour) +
      (HIGH_TIERS.has(t.key) ? noHighInFirstFour * (t.count / highCount) : 0),
  );
}
const expectedHighPerPack = round4(
  tiers
    .filter((t) => HIGH_TIERS.has(t.key))
    .reduce((sum, t) => sum + expectedCountsPerPack[t.key], 0),
);
const expectedTotalPerPack = round4(
  Object.values(expectedCountsPerPack).reduce((a, b) => a + b, 0),
);

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const highCards = cards.filter((c) => HIGH_TIERS.has(c.tier));
const rng = mulberry32(20261229);
const samplePacks = [];
for (let i = 0; i < 3; i++) {
  const drawn = Array.from(
    { length: 4 },
    () => cards[Math.floor(rng() * cards.length)],
  );
  const firstFourHasHigh = drawn.some((c) => HIGH_TIERS.has(c.tier));
  const fifth = firstFourHasHigh
    ? cards[Math.floor(rng() * cards.length)]
    : highCards[Math.floor(rng() * highCards.length)];
  const pack = [...drawn, fifth];
  samplePacks.push({
    cards: pack.map((c) => ({ name: c.name, tier: c.tier })),
    high_count: pack.filter((c) => HIGH_TIERS.has(c.tier)).length,
    fifth_was_pity: !firstFourHasHigh,
  });
}

const packPreview = {
  rule:
    `每包 5 张：前 4 张在 ${cards.length} 张卡全池中均匀独立抽取（可重复）；若前 4 张没有 UR/SR，第 5 张从 ${highCount} 张 UR/SR 高重要度池均匀抽取，否则第 5 张也从 ${cards.length} 张卡全池均匀抽取。`,
  high_tiers: ['UR', 'SR'],
  all_pool_size: cards.length,
  high_pool_size: highCount,
  high_share_of_pool: round4(highShare),
  probability_guaranteed_at_least_one_high: 1,
  probability_first_four_have_no_high: round4(noHighInFirstFour),
  expected_count_per_pack: expectedCountsPerPack,
  expected_high_per_pack: expectedHighPerPack,
  expected_total_cards_per_pack: expectedTotalPerPack,
  sample_packs_note: '固定随机种子 20261229 生成的 3 包示意，仅用于展示保底规则，不代表真实概率。',
  sample_packs: samplePacks,
  caveat:
    '按上述独立均匀 + 前 4 张无高则第 5 张保底规则计算；若实际游戏采用不重复抽取、加权池或跨包保底，需重新计算概率。',
};

const output = {
  meta: {
    title: '9699 学者卡牌重要度草案 v0.3（合著按组）',
    generated_at: new Date().toISOString(),
    openalex_snapshot_date: master.meta?.openalex_snapshot_date || null,
    sources: ['scholar-master.json', 'textbook-mentions.json'],
    pool_size: cards.length,
    person_card_count: rows.filter((r) => r.kind !== 'group').length,
    group_card_count: rows.filter((r) => r.kind === 'group').length,
    et_al_card_count: master.scholars.filter(
      (p) => /et al\.?/i.test(p.name) || (p.source_terms || []).some((t) => /et al\.?/i.test(t)),
    ).length,
    unranked_count: 0,
    direction:
      '教材正文出现页数越多、作者总被引越高 → 档位越高。这是抽卡节奏的设计选择，不是学者等级或学生认知稀有度。',
    formula: 'score = 0.6 * textbook_percentile + 0.4 * citation_percentile_used',
    textbook: {
      metric: '三本教材正文 safe_pages 按书权相加（课程书 1.0、Haralambos 1.0、旧版 0.5）',
      book_labels: Object.fromEntries(
        BOOK_KEYS.map((b) => [b, mentions.meta?.books?.[b]?.label || b]),
      ),
      book_weights: BOOK_WEIGHTS,
      page_definition: '同一正文页出现多次只计 1 页；按 scholar-master 的姓名/同姓消歧规则自动匹配。',
      index_note: '书末索引不作为重要度得分来源（只统计正文页），索引解析仅作辅助核对。',
      percentile_pool: cards.length,
    },
    citation: {
      metric: 'OpenAlex 作者总被引 cited_by_count 快照；先取 log10(1+被引量) 再算百分位。',
      percentile_pool: citationPool.length,
      missing_or_flagged_count: cards.length - citationPool.length,
      missing_handling:
        '不剔除、不补零：教材百分位照常计算，引用百分位暂按 0.5 中性处理，cards 中 citation_missing=true 并附原因。',
    },
    percentile_rule: '并列取组中位百分位：从 0（最低）到 1（最高）。',
    tier_rule:
      `${cards.length} 张卡按 score 降序；并列依次按教材加权页数、被引量、姓名排序；按 5%/15%/25%/30%/25% 最大余数法分入 UR/SR/R/N/C；高重要度=UR+SR。合著团队卡在词库中本就是一个独立词条，不拆分成员。`,
    caveats: [
      '教材页数衡量的是“被教材正文提及的页数”，不是被引次数；自动匹配仍可能混入同名学者（如 Francis、Mead、Chambers、Katz、Murdock）或漏掉只写姓氏的人，属近似指标。',
      'OpenAlex cited_by_count 是作者全部可索引作品的总被引，包含专著/章节等，不等于“在教材中被引用次数”，也不等于学生认知稀有度。',
      `${cards.length - citationPool.length} 张卡（${cards.length - citationPool.length - rows.filter((r) => r.kind === 'group').length} 张单人卡 + ${rows.filter((r) => r.kind === 'group').length} 张合著团队卡）的引用缺失或档案异常，引用百分位按中性 0.5 处理；他们的综合分与位次依赖这一假设。合著团队卡的引用暂未按团队作品单独计量，引用数据补齐或采用其他团队引用策略后需要重算。`,
      '合著团队卡的教材页数按成员姓名分别匹配后取页并集，属近似估计；不区分合著者贡献，也不等同于该团队合著的单独引用页数。',
      '档位名称沿用抽卡草案，只表示本数据口径下的重要度梯度，不代表学者价值，也不宜作为教学必背顺序。',
    ],
    pack_preview: packPreview,
  },
  tiers,
  cards,
  unranked: [],
};

fs.writeFileSync(
  path.join(HERE, 'importance-draft.json'),
  JSON.stringify(output, null, 2) + '\n',
);

function csvCell(v) {
  return '"' + String(v ?? '').replace(/"/g, '""') + '"';
}
const header = [
  'rank',
  'scholar_id',
  'name',
  'tier',
  'tier_label',
  'score',
  'textbook_percentile',
  'citation_percentile',
  'citation_percentile_used',
  'citation_missing',
  'textbook_weighted_pages',
  'textbook_raw_pages',
  'coursebook_2019_pages',
  'haralambos_2019_pages',
  'livesey_old_pages',
  'cited_by_count',
  'works_count',
  'citation_quality',
  'match_status',
  'citation_missing_reason',
  'openalex_url',
  'categories',
  'papers',
  'entry_count',
];
const csvRows = cards.map((c) => [
  c.rank,
  c.scholar_id,
  c.name,
  c.tier,
  c.tier_label,
  c.score.toFixed(4),
  c.textbook_percentile.toFixed(4),
  c.citation_percentile == null ? '' : c.citation_percentile.toFixed(4),
  c.citation_percentile_used.toFixed(4),
  c.citation_missing ? 'true' : 'false',
  c.textbook_weighted_pages,
  c.textbook_raw_pages,
  c.book_pages.coursebook_2019,
  c.book_pages.haralambos_2019,
  c.book_pages.livesey_old,
  c.cited_by_count ?? '',
  c.works_count ?? '',
  c.citation_quality ?? '',
  c.match_status ?? '',
  c.citation_missing_reason,
  c.openalex_url ?? '',
  c.categories.join('; '),
  c.papers.join('; '),
  c.entry_count ?? '',
].map(csvCell).join(','));

fs.writeFileSync(
  path.join(HERE, 'importance-draft.csv'),
  '\ufeff' + header.join(',') + '\n' + csvRows.join('\n') + '\n',
);

console.log(
  JSON.stringify(
    {
      pool: cards.length,
      citationEligible: citationPool.length,
      citationMissing: cards.length - citationPool.length,
      tiers: tiers.map((t) => `${t.key}:${t.count}`),
      top15: cards.slice(0, 15).map((c) => `${c.rank}.${c.name}(${c.tier},${c.score.toFixed(3)})`),
      highCount,
      noHighInFirstFour: round4(noHighInFirstFour),
      expectedCountsPerPack,
      expectedHighPerPack,
      expectedTotalPerPack,
    },
    null,
    2,
  ),
);

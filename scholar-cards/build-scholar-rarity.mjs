/**
 * 稀有度草案生成脚本（v0.1，仅作数据试跑，不是游戏平衡定稿）
 *
 * 输入：scholar-master.json
 * 输出：rarity-draft.json / rarity-draft.csv
 *
 * 原则：
 * - 只用 citation_quality=standard 且有 OpenAlex 被引快照的学者进入候选池；
 * - 按作者总被引量降序，用分位配额分为 UR/SR/R/N/C；
 * - 缺失、混并、覆盖明显不足的档案不猜、不补零，单列 unranked；
 * - 这是“学术影响代理”分档，不是学者等级，也不等于学生在教材里遇见他的概率。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const master = JSON.parse(fs.readFileSync(path.join(HERE, 'scholar-master.json'), 'utf8'));

const TIERS = [
  { key: 'UR', label: '传说', share: 0.05 },
  { key: 'SR', label: '史诗', share: 0.15 },
  { key: 'R', label: '稀有', share: 0.25 },
  { key: 'N', label: '普通', share: 0.3 },
  { key: 'C', label: '基础', share: 0.25 },
];
const HIGH_TIERS = new Set(['UR', 'SR']);

const eligible = master.scholars
  .filter(
    (p) =>
      p.openalex?.cited_by_count != null &&
      p.openalex?.citation_quality === 'standard' &&
      ['auto', 'confirmed'].includes(p.openalex?.match_status),
  )
  .sort(
    (a, b) =>
      b.openalex.cited_by_count - a.openalex.cited_by_count ||
      a.name.localeCompare(b.name),
  );

// 最大余数法分配整数配额，避免人数变化时手工改表。
const rawCounts = TIERS.map((t) => t.share * eligible.length);
const counts = rawCounts.map((x) => Math.floor(x));
let remaining = eligible.length - counts.reduce((a, b) => a + b, 0);
while (remaining > 0) {
  let best = -1;
  let bestFrac = -Infinity;
  for (let i = 0; i < TIERS.length; i++) {
    const frac = rawCounts[i] - counts[i];
    if (frac > bestFrac) {
      bestFrac = frac;
      best = i;
    }
  }
  counts[best]++;
  remaining--;
}

const cards = [];
let cursor = 0;
for (let i = 0; i < TIERS.length; i++) {
  const tier = TIERS[i];
  for (let j = 0; j < counts[i]; j++) {
    const p = eligible[cursor++];
    cards.push({
      scholar_id: p.id,
      name: p.name,
      tier: tier.key,
      tier_label: tier.label,
      cited_by_count: p.openalex.cited_by_count,
      works_count: p.openalex.works_count,
      rank: cursor,
      source_url: p.openalex.url,
    });
  }
}

const tiers = TIERS.map((t, i) => {
  const group = cards.filter((c) => c.tier === t.key);
  return {
    key: t.key,
    label: t.label,
    count: group.length,
    share_of_pool: Number((group.length / eligible.length).toFixed(4)),
    citation_max: group[0]?.cited_by_count ?? null,
    citation_min: group[group.length - 1]?.cited_by_count ?? null,
  };
});

const highCount = tiers
  .filter((t) => HIGH_TIERS.has(t.key))
  .reduce((sum, t) => sum + t.count, 0);
const highShare = highCount / eligible.length;
const noHighInFirstFour = Math.pow(1 - highShare, 4);
const expectedCountsPerPack = {};
for (const t of tiers) {
  const p = t.count / eligible.length;
  expectedCountsPerPack[t.key] = Number(
    (
      p * (5 - noHighInFirstFour) +
      (HIGH_TIERS.has(t.key) ? noHighInFirstFour * (t.count / highCount) : 0)
    ).toFixed(4),
  );
}

const unranked = master.scholars
  .filter((p) => !cards.some((c) => c.scholar_id === p.id))
  .map((p) => ({
    scholar_id: p.id,
    name: p.name,
    reason:
      p.openalex?.cited_by_count == null
        ? p.openalex?.match_status === 'not_found'
          ? 'OpenAlex 未找到'
          : '暂无可靠单一人选'
        : `引用档案质量：${p.openalex.citation_quality}`,
    note: p.openalex?.citation_note || p.openalex?.note || '',
  }));

const output = {
  meta: {
    title: '9699 学者卡牌稀有度草案 v0.1',
    generated_at: new Date().toISOString(),
    openalex_snapshot_date: master.meta.openalex_snapshot_date,
    source: 'scholar-master.json',
    pool_size: eligible.length,
    all_people_count: master.scholars.length,
    unranked_count: unranked.length,
    ranking_rule:
      '仅入池 scholar-master.json 中 citation_quality=standard 的作者档案；按 OpenAlex cited_by_count 降序；配额 5%/15%/25%/30%/25% 分入 UR/SR/R/N/C。',
    direction_note:
      '当前草案把“被引越高”映射为“稀有度越高”。这只是抽卡设计选择，不是数据事实；若想反过来让冷门/低被引成为高稀有度，直接翻转档位即可。',
    meaning_note:
      'OpenAlex 是作者总被引量（含期刊/专著/章节等可索引作品），不是“教材提及次数”，也不等于“学生认知稀有度”。低被引不等于不重要，很多经典专著没有被充分索引。',
    pack_preview: {
      rule:
        '每包 5 张；前 4 张在入池学者中均匀抽取（可重复）；若前 4 张没有 SR/UR，第 5 张从 SR/UR 池中均匀抽取，否则第 5 张也从全池均匀抽取。',
      high_tiers: ['UR', 'SR'],
      expected_count_per_pack: expectedCountsPerPack,
      probability_first_four_have_no_high: Number(noHighInFirstFour.toFixed(4)),
      caveat: '仅为规则示意，实际游戏若按卡牌权重/不重复抽取/保底累积，需要重算概率。',
    },
  },
  tiers,
  cards,
  unranked,
};

fs.writeFileSync(
  path.join(HERE, 'rarity-draft.json'),
  JSON.stringify(output, null, 2) + '\n',
);

function csvCell(v) {
  return '"' + String(v ?? '').replace(/"/g, '""') + '"';
}
const header = [
  'rank',
  'name',
  'tier',
  'tier_label',
  'cited_by_count',
  'works_count',
  'openalex_url',
];
const rows = cards.map(
  (c) =>
    `"${c.rank}","${c.name}","${c.tier}","${c.tier_label}","${c.cited_by_count}","${c.works_count}","${c.source_url}"`,
);
fs.writeFileSync(
  path.join(HERE, 'rarity-draft.csv'),
  '\ufeff' + header.join(',') + '\n' + rows.join('\n') + '\n',
);

console.log(JSON.stringify({ pool: eligible.length, tiers: tiers.map((t) => `${t.key}:${t.count}`), unranked: unranked.length, expected: expectedCountsPerPack }, null, 2));

#!/usr/bin/env node
/**
 * Build the playable prototype's small, self-contained card snapshot.
 *
 * Source of truth for tier/rank stays importance-draft.json (v0.3).
 * This script joins display metadata from scholar-master.json and the
 * review material (own vocab entries + related terms) from vocab-data.json.
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const scholarCardsDir = path.resolve(here, '..');
const projectRoot = path.resolve(scholarCardsDir, '..');
const importancePath = path.join(scholarCardsDir, 'importance-draft.json');
const masterPath = path.join(scholarCardsDir, 'scholar-master.json');
const vocabPath = path.join(projectRoot, 'app', 'public', 'vocab-data.json');
const outputPath = path.join(here, 'cards.json');

const CATEGORY_ZH = {
  Family: '家庭',
  Education: '教育',
  Globalisation: '全球化',
  Media: '媒体',
};

const TIER_ORDER = ['UR', 'SR', 'R', 'N', 'C'];

const [importance, master, vocab] = await Promise.all([
  readFile(importancePath, 'utf8').then(JSON.parse),
  readFile(masterPath, 'utf8').then(JSON.parse),
  readFile(vocabPath, 'utf8').then(JSON.parse),
]);

if (!Array.isArray(importance?.cards) || !Array.isArray(importance?.tiers)) {
  throw new Error('importance-draft.json 缺少 cards 或 tiers');
}
if (!Array.isArray(master?.scholars)) {
  throw new Error('scholar-master.json 缺少 scholars');
}
if (!Array.isArray(vocab)) {
  throw new Error('vocab-data.json 格式不正确');
}

const masterById = new Map(master.scholars.map((scholar) => [scholar.id, scholar]));

/* ---------- review material: own entries + related vocab ---------- */

const MAX_RELATED = 4;
const MAX_MENTIONED = 2;
const vocabById = new Map(vocab.map((entry) => [entry.id, entry]));
const vocabularyTerms = vocab.filter((entry) => entry.type === 'term');
const termsById = new Map(vocabularyTerms.map((term) => [term.id, term]));

// Very common single-word terms show up in almost every definition; they make
// weak "related" suggestions, so mentioned-term matching skips them. Explicit
// relations and same-unit fill still have them available.
const GENERIC_RELATED = new Set([
  'education', 'family', 'media', 'culture', 'belief', 'power', 'gender', 'class',
  'value', 'values', 'nature', 'slavery', 'prejudice', 'assimilation', 'consumption',
  'marriage', 'custom', 'role', 'roles', 'elite', 'trends', 'patterns', 'objective',
  'tradition', 'law', 'identity', 'age', 'work', 'science', 'religion', 'poverty',
  'crime', 'deviance', 'globalisation', 'ideology', 'capitalism', 'bureaucracy',
  'authority', 'norms', 'socialisation', 'status', 'solidarity', 'equality',
  'employment', 'unemployment', 'household', 'privacy', 'conformity', 'lifestyle',
  'hegemonic', 'diversion', 'surveillance', 'emotional', 'intelligence', 'labelling',
  'stereotyping', 'discrimination', 'racism', 'sexism', 'modernisation', 'urbanisation',
]);

function normalizeText(text) {
  return String(text)
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hashString(text) {
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash, 31) + text.charCodeAt(index);
    hash |= 0;
  }
  return Math.abs(hash);
}

/** Fill the cloze blanks with the card's display name (or a term's name). */
function fillBlanks(text, name) {
  return String(text).replace(/_{2,}(?:\s*_{2,})*/g, name);
}

function relatedTermsFor(card, entries) {
  const picked = [];
  const pickedIds = new Set();
  const pickedNames = new Set();

  const add = (term, source) => {
    if (!term || pickedIds.has(term.id) || pickedNames.has(normalizeText(term.term))) return false;
    if (picked.length >= MAX_RELATED) return false;
    picked.push({ term, source });
    pickedIds.add(term.id);
    pickedNames.add(normalizeText(term.term));
    return true;
  };

  // 1) Explicit links from the vocabulary graph: specific concepts first
  //    (lower), then theories / perspectives (higher).
  for (const key of ['lower', 'peer', 'contrast', 'higher']) {
    for (const entry of entries) {
      const relations = vocabById.get(entry.id)?.relations;
      for (const id of relations?.[key] || []) add(termsById.get(id), 'direct');
    }
  }

  // 2) Terms the scholar's own definition actually mentions.
  if (picked.length < MAX_RELATED) {
    const haystack = ` ${normalizeText(entries.map((entry) => entry.definition).join(' '))} `;
    const mentioned = [];
    for (const term of vocabularyTerms) {
      const names = [term.term, ...(term.aliases || [])].map(normalizeText).filter(Boolean);
      const hit = names.some((name) => {
        const core = name.replace(/\([^)]*\)/g, '').trim();
        if (core.length < 6 || GENERIC_RELATED.has(core)) return false;
        const pattern = new RegExp(`(^|[^a-z0-9])${escapeRegExp(core)}([^a-z0-9]|$)`);
        return pattern.test(haystack);
      });
      if (hit) mentioned.push(term);
    }
    mentioned.sort((a, b) => b.term.length - a.term.length);
    let added = 0;
    for (const term of mentioned) {
      if (added >= MAX_MENTIONED || picked.length >= MAX_RELATED) break;
      if (add(term, 'mentioned')) added += 1;
    }
  }

  // 3) Fallback: vocabulary from the same unit, preferring the same paper.
  if (picked.length < MAX_RELATED) {
    const cardUnits = new Set(entries.flatMap((entry) => entry.unit || []));
    const cardPapers = new Set(entries.map((entry) => entry.paper).filter(Boolean));
    const candidates = vocabularyTerms.filter(
      (term) =>
        (term.unit || []).some((unit) => cardUnits.has(unit)) &&
        !pickedIds.has(term.id) &&
        !pickedNames.has(normalizeText(term.term)),
    );
    const samePaper = candidates.filter((term) => cardPapers.has(term.paper));
    const pool = samePaper.length ? samePaper : candidates;
    if (pool.length) {
      const offset = hashString(card.id) % pool.length;
      for (let step = 0; step < pool.length && picked.length < MAX_RELATED; step += 1) {
        add(pool[(offset + step) % pool.length], 'unit');
      }
    }
  }

  return picked.map(({ term, source }) => ({
    term: term.term,
    chinese: term.chinese || '',
    definition: fillBlanks(term.definition, term.term),
    units: term.unit || [],
    paper: term.paper || '',
    source,
  }));
}

const cards = importance.cards
  .slice()
  .sort((a, b) => a.rank - b.rank)
  .map((card) => {
    const masterScholar = masterById.get(card.scholar_id);
    if (!masterScholar) {
      throw new Error(`scholar-master.json 中找不到 ${card.scholar_id}`);
    }
    const entries = masterScholar.vocab_entries || [];
    const notes = entries.map((entry) => ({
      paper: entry.paper || '',
      units: entry.unit || [],
      definition: fillBlanks(entry.definition, card.name),
    }));
    const related = relatedTermsFor(
      { id: card.scholar_id },
      entries,
    );
    return {
      id: card.scholar_id,
      name: card.name,
      kind: card.kind ?? masterScholar.kind ?? 'person',
      groupMembers: card.group_members ?? masterScholar.group_members ?? [],
      tier: card.tier,
      tierLabel: card.tier_label,
      rank: card.rank,
      categories: (card.categories || [])
        .map((category) => CATEGORY_ZH[category] || category),
      papers: (card.papers || []).slice().sort(),
      units: masterScholar.units || [],
      entryCount: card.entry_count ?? masterScholar.entry_count ?? 0,
      notes,
      related,
    };
  });

if (new Set(cards.map((card) => card.id)).size !== cards.length) {
  throw new Error('卡片 ID 有重复');
}

const declaredTiers = Object.fromEntries(
  importance.tiers.map((tier) => [tier.key, { label: tier.label, count: tier.count }]),
);
const tiers = {};
for (const tierKey of TIER_ORDER) {
  const count = cards.filter((card) => card.tier === tierKey).length;
  const declared = declaredTiers[tierKey];
  if (!declared) throw new Error(`importance-draft.json 缺少档位 ${tierKey}`);
  if (count !== declared.count) {
    throw new Error(`档位 ${tierKey} 数量不一致：cards=${count}，声明=${declared.count}`);
  }
  tiers[tierKey] = { label: declared.label, count };
}

const highTierCount = cards.filter((card) => card.tier === 'UR' || card.tier === 'SR').length;
if (highTierCount === 0) throw new Error('高稀有度卡池为空');

const payload = {
  meta: {
    title: '9699 学者卡牌 · 抽卡原型',
    version: 'prototype-0.3',
    generatedAt: new Date().toISOString(),
    source: 'importance-draft.json (v0.3) + scholar-master.json + app/public/vocab-data.json',
    poolSize: cards.length,
    citationMissingCount: importance.cards.filter((card) => card.citation_missing).length,
    citationMissingGroupCount: importance.cards.filter(
      (card) => card.citation_missing && card.kind === 'group',
    ).length,
    tierOrder: TIER_ORDER,
    highTiers: ['UR', 'SR'],
    highTierCount,
    tiers,
    pack: { size: 5, standardDraws: 4 },
    disclaimer:
      '档位来自 importance-draft v0.3 的草案重要度，仅供试玩抽卡节奏；不代表学者价值、知名度或学生认知难度。',
  },
  cards,
};

await writeFile(outputPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

console.log(`写入 ${outputPath}`);
console.log(`共 ${cards.length} 张卡；高稀有度池 ${highTierCount} 张`);
console.log(
  '档位分布：' +
    TIER_ORDER.map((tierKey) => `${tierKey} ${tiers[tierKey].count}`).join(' / '),
);
console.log(
  `复习词条 ${cards.reduce((sum, card) => sum + card.notes.length, 0)} 条；` +
    `关联词汇 ${cards.reduce((sum, card) => sum + card.related.length, 0)} 条` +
    `（每位至少 ${Math.min(...cards.map((card) => card.related.length))} 条）`,
);

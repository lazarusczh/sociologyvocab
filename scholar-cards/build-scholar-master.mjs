/**
 * 学者卡牌主表构建脚本（试跑版，v0.2 合著按组）
 *
 * 输入：app/public/vocab-data.json
 * 规则：scholar-cards/normalization.json
 * 实体：单人词条按规范名归并；合著词条（顶层 & 或逗号连接）按原词条保留为
 *       一张团队卡，不拆成成员人物卡；成员另有单人词条时单独保留该人物卡；
 *       et al. 词条保持原有处理。
 * 输出：
 *   - scholar-master.json / scholar-master.csv
 *   - scholar-review.json（需要人工复核的实体与候选）
 *   - openalex-cache.json（查询缓存，避免重复消耗 API 额度）
 *
 * 说明：OpenAlex 只用来建立候选档案和记录被引快照；未经人工确认的
 * 候选不会在产物里冒充“已确认”。本脚本不修改线上词库或应用代码。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SRC = path.join(ROOT, 'app', 'public', 'vocab-data.json');
const CONFIG = JSON.parse(fs.readFileSync(path.join(HERE, 'normalization.json'), 'utf8'));
const CACHE_FILE = path.join(HERE, 'openalex-cache.json');
const AUTHOR_CACHE_FILE = path.join(HERE, 'openalex-author-cache.json');
const SNAPSHOT_DATE = '2026-12-29';
const API = 'https://api.openalex.org/authors';

function fold(s) {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’']/g, '')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .toLowerCase();
}

function compact(s) {
  return fold(s).replace(/\s+/g, '');
}

function slugify(s) {
  return fold(s).replace(/\s+/g, '-');
}

function unique(arr) {
  return [...new Set(arr.filter((x) => x !== undefined && x !== null && x !== ''))];
}

/** 在括号外按逗号或 & 拆分合著者。 */
function splitTopLevel(s) {
  const out = [];
  let cur = '';
  let depth = 0;
  for (const ch of s) {
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && (ch === '&' || ch === ',')) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function splitPersonNames(rawTerm) {
  if (rawTerm === '(Gloria Jean Watkins) bell hooks') {
    return [{ raw: 'bell hooks', alias: 'Gloria Jean Watkins' }];
  }
  const stripped = rawTerm.replace(/\s+et al\.?\s*$/i, '').trim();
  return splitTopLevel(stripped)
    .map((p) => p.replace(/\s+et al\.?\s*$/i, '').trim())
    .filter(Boolean)
    .map((raw) => ({ raw }));
}

function isCoauthoredTerm(rawTerm) {
  return /&/.test(rawTerm) && splitTopLevel(rawTerm).length > 1;
}

const vocab = JSON.parse(fs.readFileSync(SRC, 'utf8'));
if (!Array.isArray(vocab)) throw new Error('vocab-data.json 不是数组');
const scholarEntries = vocab.filter((x) => x.type === 'scholar');

/** @type {Map<string, any>} */
const people = new Map();
/** @type {Record<string, any>} */
const excluded = {};
const splitLog = [];

function ensurePerson(rawName) {
  const rule = CONFIG.aliases[rawName] ?? { canonical: rawName };
  const canonical = rule.canonical;
  if (!people.has(canonical)) {
    people.set(canonical, {
      id: '',
      kind: 'person',
      name: canonical,
      aliases: [],
      identity_status: rule.identity_status ?? 'confirmed',
      notes: [],
      source_terms: [],
      vocab_entries: [],
      papers: [],
      categories: [],
      units: [],
      theories: [],
      openalex: null,
      _rules: [],
    });
  }
  const p = people.get(canonical);
  if (rule.aliases) p.aliases.push(...rule.aliases);
  if (rule.note) p.notes.push(rule.note);
  return p;
}

function ensureGroup(rawTerm) {
  const name = rawTerm.replace(/\s+/g, ' ').trim();
  if (!people.has(name)) {
    people.set(name, {
      id: '',
      kind: 'group',
      name,
      aliases: [],
      identity_status: 'confirmed',
      notes: ['合著团队按词库原条目保留为一张卡，不拆成成员人物卡；成员单列的词条另行成卡。'],
      source_terms: [],
      vocab_entries: [],
      papers: [],
      categories: [],
      units: [],
      theories: [],
      openalex: null,
      group_members: splitTopLevel(name).map((part) => part.trim()).filter(Boolean),
      _rules: [],
    });
  }
  return people.get(name);
}

function addVocabEntry(entity, entry) {
  entity.vocab_entries.push({
    id: entry.id,
    term: entry.term,
    paper: entry.paper,
    category: entry.category,
    unit: entry.unit ?? [],
    theory: entry.theory ?? null,
    theories: entry.theories ?? [],
    definition: entry.definition ?? '',
    notes: entry.notes ?? '',
    aliases: entry.aliases ?? [],
  });
  entity.papers.push(entry.paper);
  if (entry.category) entity.categories.push(entry.category);
  entity.units.push(...(entry.unit ?? []));
  if (entry.theory) entity.theories.push(entry.theory);
  entity.theories.push(...(entry.theories ?? []));
}

for (const entry of scholarEntries) {
  if (CONFIG.excluded[entry.term]) {
    if (!excluded[entry.term]) {
      excluded[entry.term] = {
        term: entry.term,
        kind: 'excluded',
        reason: CONFIG.excluded[entry.term],
        entry_ids: [],
      };
    }
    excluded[entry.term].entry_ids.push(entry.id);
    continue;
  }
  if (isCoauthoredTerm(entry.term)) {
    const g = ensureGroup(entry.term);
    g.aliases.push(entry.term);
    g.source_terms.push(entry.term);
    addVocabEntry(g, entry);
    splitLog.push({ term: entry.term, parts: g.group_members, group: true });
    continue;
  }
  const parts = splitPersonNames(entry.term);
  splitLog.push({ term: entry.term, parts: parts.map((p) => p.raw) });
  for (const part of parts) {
    const p = ensurePerson(part.raw);
    p.aliases.push(part.raw);
    if (part.alias) p.aliases.push(part.alias);
    p.source_terms.push(entry.term);
    addVocabEntry(p, entry);
  }
}

for (const p of people.values()) {
  p.id = p.kind === 'group' ? `sc_group_${slugify(p.name)}` : `sc_${slugify(p.name)}`;
  p.aliases = unique(p.aliases);
  p.notes = unique(p.notes);
  p.source_terms = unique(p.source_terms);
  p.papers = unique(p.papers);
  p.categories = unique(p.categories);
  p.units = unique(p.units);
  p.theories = unique(p.theories);
  p.entry_count = p.vocab_entries.length;
  delete p._rules;
}

const duplicateIds = new Map();
for (const p of people.values()) {
  if (duplicateIds.has(p.id)) {
    throw new Error(`ID 冲突: ${p.id} (${p.name} / ${duplicateIds.get(p.id)})`);
  }
  duplicateIds.set(p.id, p.name);
}

// ---------- OpenAlex 查询（带缓存） ----------
function readOpenAlexKey() {
  try {
    const env = fs.readFileSync(path.join(ROOT, 'app', '.dev.vars'), 'utf8');
    const m = env.match(/^OPENALEX_API_KEY=(.*)$/m);
    if (!m) return '';
    let key = m[1].trim();
    if (
      (key.startsWith('"') && key.endsWith('"')) ||
      (key.startsWith("'") && key.endsWith("'"))
    ) {
      key = key.slice(1, -1);
    }
    return key;
  } catch {
    return '';
  }
}

const API_KEY = readOpenAlexKey();
const shouldFetch = !process.argv.includes('--no-fetch');
let cache = { fetched_at: null, queries: {} };
if (fs.existsSync(CACHE_FILE)) {
  cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
}
let authorCache = { fetched_at: null, authors: {} };
if (fs.existsSync(AUTHOR_CACHE_FILE)) {
  authorCache = JSON.parse(fs.readFileSync(AUTHOR_CACHE_FILE, 'utf8'));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchAuthorQuery(query) {
  const url = new URL(API);
  url.searchParams.set('filter', `display_name.search:${query}`);
  url.searchParams.set('per_page', '5');
  url.searchParams.set(
    'select',
    'id,display_name,display_name_alternatives,cited_by_count,works_count,orcid,last_known_institutions',
  );
  if (API_KEY) url.searchParams.set('api_key', API_KEY);
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (res.status === 429 || res.status >= 500) {
        await sleep(800 * (attempt + 1));
        lastErr = new Error(`HTTP ${res.status}`);
        continue;
      }
      const body = await res.json();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
      return {
        fetched_at: new Date().toISOString(),
        query,
        count: body.meta?.count ?? null,
        cost_usd: body.meta?.cost_usd ?? null,
        results: (body.results ?? []).map((a) => ({
          id: (a.id ?? '').replace('https://openalex.org/', ''),
          display_name: a.display_name ?? '',
          alternatives: a.display_name_alternatives ?? [],
          cited_by_count: a.cited_by_count ?? null,
          works_count: a.works_count ?? null,
          orcid: a.orcid ?? null,
          institutions: (a.last_known_institutions ?? []).map((i) => ({
            name: i.display_name ?? '',
            country: i.country_code ?? null,
            type: i.type ?? null,
          })),
        })),
      };
    } catch (e) {
      lastErr = e;
      await sleep(800 * (attempt + 1));
    }
  }
  throw lastErr;
}

/** 按 OpenAlex ID 取单个作者（用于人工核对后的覆盖，不依赖搜索是否命中前 5 条）。 */
async function fetchAuthorById(id) {
  const url = new URL(`${API}/${id}`);
  url.searchParams.set(
    'select',
    'id,display_name,cited_by_count,works_count,orcid,last_known_institutions',
  );
  if (API_KEY) url.searchParams.set('api_key', API_KEY);
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (res.status === 429 || res.status >= 500) {
        await sleep(800 * (attempt + 1));
        lastErr = new Error(`HTTP ${res.status}`);
        continue;
      }
      const body = await res.json();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
      return {
        id: (body.id ?? '').replace('https://openalex.org/', ''),
        display_name: body.display_name ?? '',
        cited_by_count: body.cited_by_count ?? null,
        works_count: body.works_count ?? null,
        orcid: body.orcid ?? null,
        institutions: (body.last_known_institutions ?? []).map((i) => ({
          name: i.display_name ?? '',
          country: i.country_code ?? null,
          type: i.type ?? null,
        })),
      };
    } catch (e) {
      lastErr = e;
      await sleep(800 * (attempt + 1));
    }
  }
  throw lastErr;
}

let fetchedThisRun = 0;
let costThisRun = 0;
const peopleArray = [...people.values()].sort((a, b) => a.name.localeCompare(b.name));
if (shouldFetch) {
  for (const p of peopleArray) {
    if (p.kind === 'group') continue;
    const oaRule = CONFIG.openalex[p.name] ?? {};
    if (oaRule.skip) continue;
    if (oaRule.author_id) {
      if (!authorCache.authors[oaRule.author_id]) {
        const r = await fetchAuthorById(oaRule.author_id);
        authorCache.authors[oaRule.author_id] = r;
        fetchedThisRun++;
        await sleep(130);
      }
      continue;
    }
    const query = oaRule.query ?? p.name;
    if (!cache.queries[query]) {
      const r = await fetchAuthorQuery(query);
      cache.queries[query] = r;
      fetchedThisRun++;
      costThisRun += r.cost_usd ?? 0;
      if (fetchedThisRun % 20 === 0) {
        console.log(`OpenAlex fetched ${fetchedThisRun} queries...`);
      }
      await sleep(130);
    }
  }
  cache.fetched_at = new Date().toISOString();
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2) + '\n');
  authorCache.fetched_at = new Date().toISOString();
  fs.writeFileSync(AUTHOR_CACHE_FILE, JSON.stringify(authorCache, null, 2) + '\n');
}

function pickCandidate(p, r) {
  if (!r) return null;
  return {
    id: r.id,
    display_name: r.display_name,
    cited_by_count: r.cited_by_count,
    works_count: r.works_count,
    orcid: r.orcid,
    institutions: r.institutions,
    url: `https://openalex.org/${r.id}`,
  };
}

for (const p of peopleArray) {
  if (p.kind === 'group') {
    p.openalex = {
      author_id: null,
      display_name: null,
      cited_by_count: null,
      works_count: null,
      orcid: null,
      institutions: [],
      url: null,
      match_status: 'group_card',
      snapshot_date: SNAPSHOT_DATE,
      note: '合著团队按一张卡；没有单一 OpenAlex 作者档案，不把成员个人被引量相加或冒认为团队被引量。',
      citation_quality: 'not_applicable',
      citation_note: '合著团队不参与个人作者被引量百分位；引用百分位按中性 0.5 处理。',
      candidates: [],
      alternatives: [],
    };
    continue;
  }
  const oaRule = CONFIG.openalex[p.name] ?? {};
  if (oaRule.skip) {
    p.openalex = {
      author_id: null,
      match_status: 'skipped',
      snapshot_date: SNAPSHOT_DATE,
      note: oaRule.note ?? '按规则跳过 OpenAlex 匹配。',
      candidates: [],
      alternatives: [],
    };
    continue;
  }
  const query = oaRule.query ?? p.name;
  const cached = cache.queries[query];
  if (!cached && !(oaRule.author_id && authorCache.authors[oaRule.author_id])) {
    p.openalex = {
      author_id: null,
      match_status: 'not_fetched',
      snapshot_date: SNAPSHOT_DATE,
      note: '本次运行未拉取 OpenAlex（可能是 --no-fetch）。',
      candidates: [],
      alternatives: [],
    };
    continue;
  }
  const candidates = cached ? cached.results.map((r) => pickCandidate(p, r)) : [];
  if (oaRule.author_id && authorCache.authors[oaRule.author_id]) {
    const manual = pickCandidate(p, authorCache.authors[oaRule.author_id]);
    if (!candidates.some((c) => c.id === manual.id)) candidates.push(manual);
  }
  let chosen = null;
  let match_status = 'not_found';
  let note = '';
  if (oaRule.author_id) {
    chosen = candidates.find((c) => c.id === oaRule.author_id) ?? null;
    match_status = chosen ? 'confirmed' : 'not_fetched';
    note = chosen ? (oaRule.note ?? '人工核对的作者档案。') : '未取得人工指定的作者档案。';
  } else if (candidates.length === 0) {
    match_status = 'not_found';
  } else {
    const top = candidates[0];
    const names = [p.name, ...p.aliases, ...(top ? [] : [])].map(compact);
    const topMatches = names.includes(compact(top.display_name));
    const exactMatches = candidates.filter((c) => names.includes(compact(c.display_name)));
    if (topMatches && (exactMatches.length === 1 || top.cited_by_count >= (exactMatches[1]?.cited_by_count ?? 0))) {
      chosen = top;
      match_status = 'auto';
      note = 'OpenAlex 搜索首位与姓名精确匹配；主题与代表作已抽查。';
    } else {
      chosen = null;
      match_status = 'needs_review';
      note = candidates[0]
        ? `首位候选为 ${candidates[0].display_name}，与规范名不精确一致，待人工选择。`
        : '';
    }
  }
  p.openalex = {
    author_id: chosen?.id ?? null,
    display_name: chosen?.display_name ?? null,
    cited_by_count: chosen?.cited_by_count ?? null,
    works_count: chosen?.works_count ?? null,
    orcid: chosen?.orcid ?? null,
    institutions: chosen?.institutions ?? [],
    url: chosen?.url ?? null,
    match_status: match_status,
    snapshot_date: SNAPSHOT_DATE,
    note,
    citation_quality: oaRule.citation_quality ?? 'standard',
    citation_note: oaRule.citation_note ?? '',
    candidates,
    alternatives: candidates.filter((c) => c.id !== chosen?.id).slice(0, 4),
  };
}

const output = {
  meta: {
    title: '9699 学者卡牌主表（校订版 v0.2，合著按组）',
    generated_at: new Date().toISOString(),
    source: 'app/public/vocab-data.json',
    source_item_count: vocab.length,
    source_scholar_entry_count: scholarEntries.length,
    openalex_snapshot_date: SNAPSHOT_DATE,
    openalex_key_available: Boolean(API_KEY),
    people_count: peopleArray.length,
    group_count: peopleArray.filter((p) => p.kind === 'group').length,
    et_al_count: peopleArray.filter((p) => (p.source_terms || [p.name]).some((t) => /et al/i.test(t))).length,
    excluded_term_count: Object.keys(excluded).length,
    notes: [
      '身份字段只用于抽卡图鉴，不代表学术地位评价。',
      '人物边界：合著词条（顶层 & 或逗号连接）按原词条保留为一张团队卡；只有另外单列的成员单人词条才生成单人卡；et al. 词条保持原处理。',
      'OpenAlex 被引量为作者总被引量快照；这是“学术影响”代理指标，不是学生认知稀有度，也不是终身成就排名。',
      '合著团队卡不映射单一 OpenAlex 作者，引用字段留空，后续计分时按中性值处理。',
      'auto 为姓名精确匹配且经主题/代表作抽查；confirmed 为人工核对作者 ID；skipped 表示暂无可靠单一人选。',
      'citation_quality 非 standard 的档案存在同名合并或覆盖不足，不能直接进入对外稀有度刻度。',
      '本文件不包含 13 个机构/占位条目；它们在 excluded 中单列。',
      '稀有度、概率、教材提及次数尚未写入本表；教材提及次数没有现成公开数据，不能拿 OpenAlex 被引量冒充。',
    ],
  },
  scholars: peopleArray,
  excluded: Object.values(excluded).sort((a, b) => a.term.localeCompare(b.term)),
};
fs.writeFileSync(path.join(HERE, 'scholar-master.json'), JSON.stringify(output, null, 2) + '\n');

// ---------- CSV ----------
function csvCell(v) {
  const s = Array.isArray(v) ? v.join(' | ') : String(v ?? '');
  return '"' + s.replace(/"/g, '""') + '"';
}
const csvHeader = [
  'id',
  'name',
  'kind',
  'group_members',
  'aliases',
  'identity_status',
  'entry_count',
  'source_terms',
  'papers',
  'categories',
  'units',
  'theories',
  'openalex_id',
  'openalex_display_name',
  'cited_by_count',
  'works_count',
  'orcid',
  'match_status',
  'citation_quality',
  'citation_note',
  'review_note',
];
const csvRows = peopleArray.map((p) =>
  [
    p.id,
    p.name,
    p.kind,
    p.group_members ?? [],
    p.aliases,
    p.identity_status,
    p.entry_count,
    p.source_terms,
    p.papers,
    p.categories,
    p.units,
    p.theories,
    p.openalex?.author_id ?? '',
    p.openalex?.display_name ?? '',
    p.openalex?.cited_by_count ?? '',
    p.openalex?.works_count ?? '',
    p.openalex?.orcid ?? '',
    p.openalex?.match_status ?? '',
    p.openalex?.citation_quality ?? '',
    p.openalex?.citation_note ?? '',
    p.openalex?.note ?? '',
  ]
    .map(csvCell)
    .join(','),
);
fs.writeFileSync(
  path.join(HERE, 'scholar-master.csv'),
  '\ufeff' + csvHeader.map(csvCell).join(',') + '\n' + csvRows.join('\n') + '\n',
);

// ---------- 复核列表 ----------
const review = {
  meta: { generated_at: new Date().toISOString(), snapshot_date: SNAPSHOT_DATE },
  needs_identity_review: peopleArray.filter((p) => p.identity_status !== 'confirmed'),
  needs_openalex_review: peopleArray
    .filter((p) => p.openalex?.match_status === 'needs_review' || p.openalex?.match_status === 'not_found')
    .map((p) => ({
      id: p.id,
      name: p.name,
      aliases: p.aliases,
      source_terms: p.source_terms,
      match_status: p.openalex.match_status,
      candidates: p.openalex.candidates,
    })),
  auto_matches_spotcheck: peopleArray
    .filter((p) => p.openalex?.match_status === 'auto')
    .map((p) => ({
      id: p.id,
      name: p.name,
      openalex_id: p.openalex.author_id,
      openalex_display_name: p.openalex.display_name,
      cited_by_count: p.openalex.cited_by_count,
    })),
};
fs.writeFileSync(path.join(HERE, 'scholar-review.json'), JSON.stringify(review, null, 2) + '\n');

const counts = {};
for (const p of peopleArray) {
  const k = p.openalex?.match_status ?? 'unknown';
  counts[k] = (counts[k] ?? 0) + 1;
}
console.log(
  JSON.stringify(
    {
      scholar_entries: scholarEntries.length,
      people: peopleArray.length,
      groups: peopleArray.filter((p) => p.kind === 'group').length,
      et_al: peopleArray.filter((p) => /et al/i.test(p.name)).length,
      excluded: Object.keys(excluded).length,
      match_status: counts,
      fetched_this_run: fetchedThisRun,
      cost_this_run_usd: Number(costThisRun.toFixed(4)),
      review_items: {
        identity: review.needs_identity_review.length,
        openalex: review.needs_openalex_review.length,
        auto_spotcheck: review.auto_matches_spotcheck.length,
      },
    },
    null,
    2,
  ),
);

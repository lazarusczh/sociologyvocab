/**
 * 从两本现行教材（Livesey/Blundell 课程书、Haralambos 2019）的书末人名索引里
 * 抽取每位学者的索引页码（主条目），得到“教材重要度”的精确信号。
 *
 * 输出：scholar-cards/textbook-index-mentions.json
 *   scholars[].index[book] = { found, flag, raw, pages[], page_count }
 *
 * 匹配规则（严格）：
 *  1) 先按 “姓, 名” 匹配：索引条目的 given 词与学者名字词有交集（≥4 字符允许前缀，如 Stan~Stanley），
 *     且优先选词集合完全一致者（区分 Michael Young 与 Michael F. D. Young）。
 *  2) 索引条目只有姓、没有名字（如 “Merton, 3,5,70”）时，仅当该姓在 222 人主表中唯一时才归属。
 *  3) 其余（同名多人、或索引给出的是主表之外的人）一律标为 ambiguous/unclaimed，不硬猜。
 *
 * 说明：
 * - livesey_old（旧版 Livesey）的索引是概念索引，没有人名条目，不参与此步，另用正文统计。
 * - 只取主条目行上的页码（以及紧接的纯数字换行）；子条目（缩进的议题）不计入。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const master = JSON.parse(fs.readFileSync(path.join(HERE, 'scholar-master.json'), 'utf8'));

const INDEX_RANGES = {
  coursebook_2019: [327, 333],
  haralambos_2019: [671, 679],
};

// 书末索引里写的是印刷页码；JSONL/PDF 的 page 是从 1 开始的 PDF 页序号。
// 三本书都是 PDF 页 = 印刷页 + 7（已用书眉页脚逐页核对，如课程书 PDF 327 = 印刷 320）。
const PAGE_OFFSET = 7;

function fold(s) {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’‘`]/g, "'")
    .toLowerCase()
    .replace(/\uFFFD/g, ' ');
}
function norm(s) {
  return fold(s).replace(/[^a-z0-9]+/g, ' ').trim();
}

function nameParts(p) {
  const name = p.name;
  if (/^Pearce et al/i.test(name)) return { surname: 'pearce', given: ['diane'] };
  if (/mac an ghaill/i.test(name)) return { surname: 'mac an ghaill', given: ['mairtin'] };
  if (/^bell hooks$/i.test(name)) return { surname: 'hooks', given: ['bell'] };
  const all = norm(name).split(' ');
  let surLen = 1;
  if (/rey[- ]?cao/i.test(name)) surLen = 2;
  if (/baron[- ]cohen/i.test(name)) surLen = 2;
  const surname = all.slice(-surLen).join(' ');
  const given = all.slice(0, -surLen);
  return { surname, given };
}

const texts = {};
for (const [book, [a, b]] of Object.entries(INDEX_RANGES)) {
  const rows = fs
    .readFileSync(path.join(HERE, 'textbooks', book + '.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  texts[book] = rows.filter((r) => r.page >= a && r.page <= b).map((r) => ({
    page: r.page,
    lines: r.text.split('\n').map((s) => s.trim()).filter(Boolean),
  }));
}

function extractEntries(book) {
  const entries = [];
  for (const { page, lines } of texts[book]) {
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      if (/^(Index|INDEX)/i.test(raw)) continue;
      if (/^Cambridge International/i.test(raw)) continue;
      if (/^\d+$/.test(raw)) continue;
      const digitIdx = raw.search(/\d/);
      if (digitIdx < 1) continue;
      const namePart = raw.slice(0, digitIdx).trim();
      let pagesText = raw.slice(digitIdx).trim();
      if (!/[A-Za-z]/.test(namePart)) continue;
      const commaIdx = namePart.indexOf(',');
      let surname = commaIdx >= 0 ? norm(namePart.slice(0, commaIdx)) : norm(namePart);
      let given = commaIdx >= 0 ? norm(namePart.slice(commaIdx + 1)) : '';
      if (!surname) continue;
      // 合并紧随的纯页码续行
      let j = i + 1;
      while (j < lines.length && /^[\d][\d\s,.\-–—]*$/.test(lines[j])) {
        pagesText += ' ' + lines[j];
        j++;
      }
      entries.push({ page, raw, surname, given, pagesText });
    }
  }
  return entries;
}

function parsePages(pagesText) {
  const out = new Set();
  for (const m of pagesText.matchAll(/(\d+)(?:\s*[-–—]\s*(\d+))?/g)) {
    const a = parseInt(m[1], 10);
    let b = m[2] ? parseInt(m[2], 10) : a;
    // 索引里常见的省略写法："146-52" = 146–152，"261-2" = 261–262，"95-6" = 95–96
    if (m[2] && b < a) {
      const span = Math.pow(10, String(b).length);
      b = Math.floor(a / span) * span + b;
      if (b < a) b += span;
    }
    if (Number.isFinite(a) && Number.isFinite(b) && b >= a && b - a <= 40) {
      for (let p = a; p <= b; p++) out.add(p);
    }
  }
  return out;
}

const scholars = master.scholars.map((p) => ({ p, parts: nameParts(p) }));
const bySurname = new Map();
for (const s of scholars) {
  if (!bySurname.has(s.parts.surname)) bySurname.set(s.parts.surname, []);
  bySurname.get(s.parts.surname).push(s);
}

function tokenHit(g, masterTokens) {
  return masterTokens.some((t) => {
    if (t === g) return true;
    if (g.length >= 4 && t.length >= 4 && (t.startsWith(g) || g.startsWith(t))) return true;
    return false;
  });
}

const out = [];
const used = {};
const entryInfo = {};
for (const book of Object.keys(INDEX_RANGES)) {
  used[book] = new Set();
  entryInfo[book] = extractEntries(book).map((e, idx) => {
    const cands = bySurname.get(e.surname) || [];
    const gToks = e.given.split(' ').filter(Boolean);
    let chosen = null;
    let type = '';
    if (cands.length > 0) {
      if (gToks.length > 0) {
        // 打分匹配：条目词与主表 given 词的重合数；并优先“主表 given 全部被条目覆盖”的人
        const scored = cands.map((c) => {
          const mg = c.parts.given;
          const entryHit = gToks.filter((g) => mg.some((t) => tokenHit(g, [t]))).length;
          const masterHit = mg.filter((t) => gToks.some((g) => tokenHit(g, [t]))).length;
          const full = mg.length > 0 && masterHit === mg.length;
          return { c, score: entryHit + masterHit, full };
        }).filter((s) => s.score > 0);
        if (scored.length > 0) {
          scored.sort((a, b) => (b.full - a.full) || (b.score - a.score));
          const top = scored[0];
          const ties = scored.filter((s) => s.full === top.full && s.score === top.score);
          if (ties.length === 1) {
            chosen = top.c;
            type = top.full ? 'given_match' : 'given_partial_match';
          } else {
            type = 'given_ambiguous:' + ties.map((t) => t.c.p.name).join('/');
          }
        } else {
          type = 'given_no_match';
        }
      } else {
        if (cands.length === 1) {
          chosen = cands[0];
          type = 'surname_unique';
        } else {
          type = 'surname_ambiguous:' + cands.map((c) => c.p.name).join('/');
        }
      }
    } else {
      type = 'surname_not_in_master';
    }
    return { e, idx, cands, chosen, type };
  });
}

for (const { p, parts } of scholars) {
  const rec = { scholar_id: p.id, name: p.name, index: {} };
  for (const book of Object.keys(INDEX_RANGES)) {
    const hits = entryInfo[book].filter((x) => x.chosen && x.chosen.p.id === p.id);
    if (hits.length === 0) {
      // 记录该学者同姓但没匹配上的条目（供复核）
      const related = entryInfo[book].filter((x) => x.cands.includes({ p, parts }) || x.cands.some((c) => c.p.id === p.id));
      rec.index[book] = {
        found: false,
        pages: [],
        pdf_pages: [],
        page_count: 0,
        flag: related.length ? 'entries_found_but_unassigned' : 'no_index_entry',
        related: related.map((x) => `${x.e.raw} [${x.type}]`),
      };
      continue;
    }
    // 取主条目（若有多条，主条目通常 page_count 最大/或合并所有命中）
    const pages = new Set();
    const raws = [];
    for (const h of hits) {
      for (const pg of parsePages(h.e.pagesText)) pages.add(pg);
      raws.push({ raw: h.e.raw, type: h.type, pagesText: h.e.pagesText });
      used[book].add(h.idx);
    }
    rec.index[book] = {
      found: true,
      pages: [...pages].sort((a, b) => a - b),
      page_count: pages.size,
      pdf_pages: [...pages].sort((a, b) => a - b).map((p) => p + PAGE_OFFSET),
      entries: raws,
      flag: hits.length > 1 ? 'multiple_entries' : 'ok',
    };
  }
  out.push(rec);
}

const unclaimed = {};
for (const book of Object.keys(INDEX_RANGES)) {
  unclaimed[book] = entryInfo[book].filter((x) => !used[book].has(x.idx)).map((x) => `${x.e.raw} [${x.type}]`);
}

const summary = {};
for (const book of Object.keys(INDEX_RANGES)) {
  const found = out.filter((r) => r.index[book].found);
  summary[book] = {
    entries_parsed: entryInfo[book].length,
    scholars_with_entry: found.length,
    scholars_missing: out.filter((r) => !r.index[book].found).map((r) => r.name),
    missing_but_related: out
      .filter((r) => r.index[book].flag === 'entries_found_but_unassigned')
      .map((r) => `${r.name} :: ${r.index[book].related.join(' || ')}`),
  };
}

fs.writeFileSync(
  path.join(HERE, 'textbook-index-mentions.json'),
  JSON.stringify({ meta: { generated_at: new Date().toISOString(), index_ranges: INDEX_RANGES, page_offset: PAGE_OFFSET, rules: 'given-match / surname-unique only; ambiguous left unclaimed; pages = printed page numbers, pdf_pages = pages + page_offset' }, summary, scholars: out, unclaimed }, null, 2) + '\n',
);

for (const book of Object.keys(INDEX_RANGES)) {
  console.log('=====', book);
  console.log('entries parsed:', entryInfo[book].length, '| scholars found:', summary[book].scholars_with_entry, '/', out.length);
  console.log('missing_but_related:'); console.log('  ' + (summary[book].missing_but_related.join('\n  ') || '(none)'));
  console.log('top by page_count:');
  const top = out.filter((r) => r.index[book].found).sort((a, b) => b.index[book].page_count - a.index[book].page_count).slice(0, 25);
  for (const r of top) console.log(String(r.index[book].page_count).padStart(3), r.index[book].pages.join(','), '|', r.name);
}

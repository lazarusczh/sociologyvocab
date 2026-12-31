/**
 * 教材正文提及分析（v2：只统计正文页，排除参考文献/索引/术语表）
 *
 * 输入：scholar-cards/scholar-master.json、scholar-cards/textbooks/*.jsonl
 * 输出：scholar-cards/textbook-mentions.json
 *
 * 每位学者每本书统计：
 *   - full：完整姓名（规范名/别名）出现次数与页数
 *   - surname：姓氏整词出现次数与页数
 *   - near_given_pages：姓氏出现且前后 100 字符内出现该学者名字词（用于同姓消歧）的页数
 *   - safe_pages：可归给该学者的正文页数
 *       = 姓为“独特姓”（主表内唯一、且非常见英文词）→ 姓氏出现页
 *       = 否则 → 完整姓名出现页 ∪ near_given 页
 *
 * 书末索引（两本现行教材有人名索引）的精确页码另见 parse-index.mjs 的输出，
 * 在 build-importance.mjs 中合并。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const master = JSON.parse(fs.readFileSync(path.join(HERE, 'scholar-master.json'), 'utf8'));

const BOOKS = {
  coursebook_2019: { label: 'Livesey & Blundell 课程书（2019）', content: [1, 296], weight: 1.0 },
  haralambos_2019: { label: 'Haralambos 等（Collins 2019）', content: [1, 628], weight: 1.0 },
  livesey_old: { label: 'Livesey 旧版', content: [1, 304], weight: 0.5 },
};

// 常见英文词/高频姓氏（即便主表内唯一也不单凭姓判定）
const COMMON_WORD_SURNAMES = new Set([
  'young', 'bell', 'hall', 'ball', 'banks', 'ward', 'king', 'wood', 'cohen', 'murray',
  'anderson', 'gordon', 'fox', 'tiger', 'wright', 'browne', 'brown', 'white', 'gray', 'green',
  'more', 'moore', 'goode', 'love', 'hunter', 'marshall', 'church', 'cross', 'page', 'march',
  'may', 'june', 'hope', 'rose', 'stone', 'hill', 'fields', 'ford', 'wells', 'brooks',
  'harvey', 'parks', 'ray', 'reed', 'savage', 'short', 'small', 'strong', 'south', 'west', 'east',
  'keen', 'wrong', 'martin', 'edwards', 'jones', 'williams', 'wilson', 'taylor', 'thomas',
  'islam', 'standing', 'hooks', 'whale',
  'robinson', 'clark', 'lewis', 'walker', 'allen', 'scott', 'mitchell', 'carter', 'cook',
  'martin', 'turner', 'phillips', 'parker', 'evans', 'collins', 'stewart', 'morris', 'rogers',
]);

function fold(s) {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[’‘`]/g, "'")
    .toLowerCase();
}
function norm(s) {
  return fold(s).replace(/\uFFFD/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
}

function surnameParts(p) {
  const name = p.name;
  if (/^Pearce et al/i.test(name)) return { surname: 'pearce', given: ['diane'] };
  if (/mac an ghaill/i.test(name)) return { surname: 'mac an ghaill', given: ['mairtin'] };
  if (/^bell hooks$/i.test(name)) return { surname: 'hooks', given: ['bell'] };
  const all = norm(name).split(' ');
  let surLen = 1;
  if (/rey[- ]?cao/i.test(name)) surLen = 2;
  if (/baron[- ]cohen/i.test(name)) surLen = 2;
  return { surname: all.slice(-surLen).join(' '), given: all.slice(0, -surLen) };
}

function esc(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function surnameRegex(surname) {
  const words = surname.split(' ').map(esc);
  return new RegExp('(^|[^a-z0-9])' + words.join('[^a-z0-9]+') + '($|[^a-z0-9])', 'g');
}

function fullRegexes(p, parts) {
  const variants = new Set([p.name, ...(p.aliases || [])]);
  const probes = new Set();
  for (const v0 of variants) {
    if (/et al/i.test(v0)) continue;
    const v = norm(v0);
    if (!v) continue;
    const toks = v.split(/\s+/);
    if (toks.length >= 2) probes.add(toks.map(esc).join('[^a-z0-9]+'));
  }
  return [...probes].map((f) => new RegExp('(^|[^a-z0-9])(' + f + ')($|[^a-z0-9])', 'g'));
}

// 主表内同姓统计：单人卡按本人姓名统计；团队卡按成员姓名参与同姓消歧。
const ownerPersons = [];
for (const p of master.scholars) {
  if (p.kind === 'group') {
    for (const member of p.group_members ?? []) {
      ownerPersons.push({ id: `${p.id}#${member}`, name: member, aliases: [member] });
    }
  } else {
    ownerPersons.push(p);
  }
}
const surnameOwnerCount = new Map();
for (const p of ownerPersons) {
  const s = surnameParts(p).surname;
  surnameOwnerCount.set(s, (surnameOwnerCount.get(s) ?? 0) + 1);
}

// 同姓者消歧：这些姓氏会被教材里其他作者/普通词触发，需要姓氏附近出现"指纹词"才计页。
const DISAMBIG_HINTS = {
  'sc_kingsley-davis': /(^| )(moore|kingsley)( |$)/,
  'sc_james-w-b-douglas': /(1964|home and the school|parental interest|j w b|material deprivation|douglas and his associates)/,
  'sc_paul-kennedy': /(^| )cohen( |$)/,
};

const texts = {};
for (const [key, meta] of Object.entries(BOOKS)) {
  const rows = fs
    .readFileSync(path.join(HERE, 'textbooks', key + '.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  texts[key] = rows
    .filter((r) => r.page >= meta.content[0] && r.page <= meta.content[1])
    .map((r) => ({ page: r.page, t: norm(r.text) }));
}

function computeMemberStats(p) {
  const parts = surnameParts(p);
  const sre = surnameRegex(parts.surname);
  const fre = fullRegexes(p, parts);
  const uniqueSurname = surnameOwnerCount.get(parts.surname) === 1;
  const safeBySurname = uniqueSurname && !COMMON_WORD_SURNAMES.has(parts.surname.split(' ')[0]);
  const hint = DISAMBIG_HINTS[p.id] || null;
  const givenProbes = parts.given.filter((g) => g.length >= 3);
  const givenRegexes = givenProbes.map(
    (g) => new RegExp('(^|[^a-z0-9])' + esc(g) + '($|[^a-z0-9])', 'g'),
  );
  const bookStats = {};
  for (const key of Object.keys(BOOKS)) {
    let fullCount = 0;
    let surCount = 0;
    const sets = {
      full: new Set(),
      surname: new Set(),
      near: new Set(),
      hint: new Set(),
      safe: new Set(),
    };
    for (const { page, t } of texts[key]) {
      let fc = 0;
      for (const re of fre) {
        re.lastIndex = 0;
        const m = t.match(re);
        if (m) fc += m.length;
      }
      let sc = 0;
      let near = false;
      let hintHit = false;
      sre.lastIndex = 0;
      let m;
      while ((m = sre.exec(t))) {
        sc++;
        const start = Math.max(0, m.index - 100);
        const end = Math.min(t.length, m.index + m[0].length + 100);
        const win = t.slice(start, end);
        if (hint && hint.test(win)) hintHit = true;
        if (!near && givenRegexes.length) {
          for (const gre of givenRegexes) {
            gre.lastIndex = 0;
            if (gre.test(win)) {
              near = true;
              break;
            }
          }
        }
        // 防止零宽循环
        if (m[0].length === 0) sre.lastIndex++;
      }
      if (fc > 0) {
        sets.full.add(page);
      }
      if (sc > 0) {
        sets.surname.add(page);
      }
      if (near) sets.near.add(page);
      if (hintHit) sets.hint.add(page);
      const identified = hint ? fc > 0 || hintHit : safeBySurname ? sc > 0 : fc > 0 || near;
      if (identified) sets.safe.add(page);
      fullCount += fc;
      surCount += sc;
    }
    bookStats[key] = { fullCount, surCount, sets };
  }
  return { parts, givenProbes, uniqueSurname, safeBySurname, bookStats };
}

function firstPageOf(sets, preferred = null) {
  const pool = preferred?.size ? preferred : new Set([...sets.full, ...sets.surname]);
  return pool.size ? Math.min(...pool) : null;
}

function statsForSolo(p) {
  const match = computeMemberStats(p);
  const row = {
    scholar_id: p.id,
    name: p.name,
    kind: p.kind ?? 'person',
    surname_probes: [match.parts.surname],
    given_probes: match.givenProbes,
    unique_surname_in_master: match.uniqueSurname,
    safe_by_surname: match.safeBySurname,
    matching_method: 'name_rule',
    books: {},
  };
  for (const key of Object.keys(BOOKS)) {
    const { fullCount, surCount, sets } = match.bookStats[key];
    const firstPage = firstPageOf(sets, sets.safe);
    row.books[key] = {
      full: fullCount,
      surname: surCount,
      full_pages: sets.full.size,
      surname_pages: sets.surname.size,
      near_given_pages: sets.near.size,
      near_hint_pages: sets.hint.size,
      safe_pages: sets.safe.size,
      first_page: firstPage,
      first_printed_page: firstPage == null ? null : firstPage - 7,
    };
  }
  return row;
}

function statsForGroup(p) {
  const members = (p.group_members ?? []).map((name) =>
    computeMemberStats({ id: `${p.id}#${name}`, name, aliases: [name] }),
  );
  const row = {
    scholar_id: p.id,
    name: p.name,
    kind: 'group',
    group_members: p.group_members ?? [],
    surname_probes: [...new Set(members.map((m) => m.parts.surname))],
    given_probes: [...new Set(members.flatMap((m) => m.givenProbes))],
    unique_surname_in_master: false,
    safe_by_surname: false,
    matching_method: 'group_union_of_member_pages',
    books: {},
  };
  for (const key of Object.keys(BOOKS)) {
    const memberStats = members.map((m) => m.bookStats[key]);
    const union = (field) => {
      const result = new Set();
      for (const m of memberStats) for (const page of m.sets[field]) result.add(page);
      return result;
    };
    const sets = {
      full: union('full'),
      surname: union('surname'),
      near: union('near'),
      hint: union('hint'),
      safe: union('safe'),
    };
    const firstPage = firstPageOf(sets, sets.safe);
    row.books[key] = {
      full: memberStats.reduce((sum, m) => sum + m.fullCount, 0),
      surname: memberStats.reduce((sum, m) => sum + m.surCount, 0),
      full_pages: sets.full.size,
      surname_pages: sets.surname.size,
      near_given_pages: sets.near.size,
      near_hint_pages: sets.hint.size,
      safe_pages: sets.safe.size,
      first_page: firstPage,
      first_printed_page: firstPage == null ? null : firstPage - 7,
    };
  }
  return row;
}

const stats = master.scholars.map((p) => (p.kind === 'group' ? statsForGroup(p) : statsForSolo(p)));

const output = {
  meta: {
    generated_at: new Date().toISOString(),
    method:
      '只统计教材正文页（排除参考文献、索引、术语表）。折叠重音+小写后正则匹配：full=规范名/别名完整姓名；surname=姓氏整词（多词姓允许任意非字母数字分隔）。' +
      'safe_pages：主表内唯一且非常见英文词的姓→姓氏出现页；否则→完整姓名页∪姓氏前后100字符内出现名字词的页；带消歧指纹的学者→完整姓名页∪姓氏前后100字符内出现指纹词的页。' +
      '团队卡（kind=group）按 group_members 逐人匹配后取正文页并集；这是近似估计，不是逐条追踪合著代表作，也不区分合著者各自的贡献。JSONL page 是 PDF 页序号，印刷页 = page - 7（书眉页脚已核对）。',
    books: Object.fromEntries(
      Object.entries(BOOKS).map(([k, v]) => [k, { label: v.label, content_range: v.content, weight: v.weight, page_offset: 7 }]),
    ),
    caveat: '仍是自动计数，个别 OCR 错字或同名混合可能造成偏差；教材重要度以“被提及的正文页数”计，不等同于被引量。',
  },
  scholars: stats,
};
fs.writeFileSync(path.join(HERE, 'textbook-mentions.json'), JSON.stringify(output, null, 2) + '\n');

const totals = stats.map((s) => {
  const c = s.books.coursebook_2019;
  const h = s.books.haralambos_2019;
  const o = s.books.livesey_old;
  return {
    name: s.name,
    safe: c.safe_pages + h.safe_pages + o.safe_pages,
    cur: c.safe_pages + h.safe_pages,
    old: o.safe_pages,
    fullAll: c.full_pages + h.full_pages + o.full_pages,
  };
});
console.log('=== top 45 by safe body pages (current + old) ===');
for (const t of totals.sort((a, b) => b.safe - a.safe).slice(0, 45)) {
  console.log(
    `${String(t.safe).padStart(3)} pages (cur ${String(t.cur).padStart(3)}, old ${String(t.old).padStart(3)}) | fullnamePages ${String(t.fullAll).padStart(3)} | ${t.name}`,
  );
}
console.log('\n=== bottom 25 ===');
for (const t of totals.sort((a, b) => a.safe - b.safe).slice(0, 25)) {
  console.log(`${String(t.safe).padStart(3)} | cur ${String(t.cur).padStart(3)} old ${String(t.old).padStart(3)} full ${String(t.fullAll).padStart(3)} | ${t.name}`);
}

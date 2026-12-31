// 学者缺漏审核清单生成器（只读分析；不改词库）
// 用法：node scholar-cards/gap-audit.mjs
// 数据来源：scholar-master.json、app/public/vocab-data.json、ms-data.json、textbooks/*.jsonl

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const roster = readJson(path.join(here, 'gap-candidates.json'));
const master = readJson(path.join(here, 'scholar-master.json'));
const vocab = readJson(path.join(root, 'app/public/vocab-data.json'));
const ms = readJson(path.join(root, 'ms-data.json'));

const norm = (s) => String(s)
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[’‘`]/g, "'").toLowerCase()
  .replace(/\s+/g, ' ').trim();

const masterKeys = new Map();
for (const p of master.scholars) {
  for (const v of [p.name, ...(p.aliases || [])]) masterKeys.set(norm(v), p.name);
  for (const e of p.vocab_entries || []) masterKeys.set(norm(e.term), p.name);
}

const escapeChar = (ch) => /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
function aliasPattern(alias) {
  return alias.trim().split(/\s+/).map((part) =>
    [...part].map((ch) => {
      if (ch === "'" || ch === '’') return "['’]";
      if (ch === '-' || ch === '‐' || ch === '–') return '[-‐–]';
      return escapeChar(ch);
    }).join('')
  ).join('\\s+');
}
function buildPatterns(aliases) {
  // 用 lookaround 只吃 ASCII 字母，避免 \b 在带重音字母处失效；保留大小写，降低普通词误命中。
  return aliases.map((a) => new RegExp(`(?<![A-Za-z])${aliasPattern(a)}(?![A-Za-z])`, 'g'));
}
function firstMatch(text, patterns) {
  let best = null;
  for (const re of patterns) {
    re.lastIndex = 0;
    const m = re.exec(text);
    if (m && (!best || m.index < best.index)) best = { index: m.index, text: m[0] };
  }
  return best;
}
const hasMatch = (text, patterns) => patterns.some((re) => { re.lastIndex = 0; return re.test(text); });
const clean = (s, n = 180) => String(s).replace(/\s+/g, ' ').replace(/\|/g, '／').trim().slice(0, n);
const snippet = (text, index, len, radius = 62) =>
  clean(text.slice(Math.max(0, index - radius), Math.min(text.length, index + len + radius + 30)), 190);

const BOOKS = {
  coursebook_2019: {
    label: '课程书',
    ranges: [[10, 252]], // 正文 Ch1–6；排除 Ch7 宗教(253–291)与评估(292+)
  },
  haralambos_2019: {
    label: 'Haralambos',
    ranges: [[32, 398], [470, 588]], // 排除导论、宗教(399–469)与考试章(589+)
  },
  livesey_old: {
    label: '旧版 Livesey',
    ranges: [[6, 296]], // 旧版正文；无宗教章
  },
};
const inRanges = (page, ranges) => ranges.some(([a, b]) => page >= a && page <= b);
const textBooks = {};
for (const key of Object.keys(BOOKS)) {
  const file = path.join(here, 'textbooks', `${key}.jsonl`);
  textBooks[key] = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

const isReligionSection = (paper, section) => {
  if (String(paper.comp).startsWith('4')) {
    const qn = parseInt(section.q, 10);
    if (qn === 5 || qn === 6) return true;
  }
  return false;
};
const inScopeSections = [];
for (const paper of ms) {
  for (const section of paper.sections || []) {
    if (!isReligionSection(paper, section)) {
      inScopeSections.push({
        paper,
        section,
        ref: `${paper.session.toUpperCase()} · Paper ${String(paper.comp)[0]} · Q${section.q}`,
        pid: `${paper.session}_${paper.comp}`,
      });
    }
  }
}

const rows = [];
const skipped = [];
for (const cand of roster.candidates) {
  const patterns = buildPatterns([cand.name, ...(cand.aliases || [])]);
  const masterHit = [cand.name, ...(cand.aliases || [])].map((a) => masterKeys.get(norm(a))).find(Boolean);
  if (masterHit) {
    skipped.push({ id: cand.id, name: cand.name, master: masterHit });
    continue;
  }

  // --- mark schemes ---
  const msBlocks = [];
  const msPapers = new Set();
  const msSamples = [];
  const excludeContext = cand.excludeContext ? new RegExp(cand.excludeContext, 'g') : null;
  const excludedContext = (text, hit) => {
    if (!excludeContext) return false;
    excludeContext.lastIndex = 0;
    const ctx = text.slice(Math.max(0, hit.index - 40), Math.min(text.length, hit.index + hit.text.length + 40));
    return excludeContext.test(ctx);
  };
  for (const item of inScopeSections) {
    const hit = firstMatch(item.section.text, patterns);
    if (!hit || excludedContext(item.section.text, hit)) continue;
    msBlocks.push(item.ref);
    msPapers.add(item.pid);
    if (msSamples.length < 4) {
      msSamples.push({ ref: item.ref, snippet: snippet(item.section.text, hit.index, hit.text.length) });
    }
  }

  // --- textbooks ---
  const bookStats = {};
  const textbookSamples = [];
  let weightedPages = 0;
  for (const [key, cfg] of Object.entries(BOOKS)) {
    const pages = new Set();
    const samples = [];
    for (const row of textBooks[key]) {
      if (!inRanges(row.page, cfg.ranges)) continue;
      const hit = firstMatch(row.text, patterns);
      if (!hit || excludedContext(row.text, hit)) continue;
      pages.add(row.page);
      if (samples.length < 2) {
        samples.push({
          ref: `${cfg.label} 印刷页 p${row.page - 7}（PDF ${row.page}）`,
          snippet: snippet(row.text, hit.index, hit.text.length),
        });
      }
    }
    const weight = roster.scope.textbookWeights[key] ?? 1;
    bookStats[key] = { pages: pages.size, weight, weighted: pages.size * weight };
    weightedPages += pages.size * weight;
    if (samples[0]) textbookSamples.push(samples[0]);
  }

  // --- vocab status (full-text on readable fields; relation ids are not names) ---
  const vocabText = (x) => [
    x.term, x.definition, x.notes, x.chinese, x.theory, x.category,
    ...(x.unit || []), ...(x.theories || []),
  ].filter(Boolean).join(' \n ');
  const vocabHits = vocab.filter((x) => hasMatch(vocabText(x), patterns));
  const scholarHits = vocabHits.filter((x) => x.type === 'scholar').map((x) => x.term);
  const termHits = vocabHits.filter((x) => x.type === 'term').map((x) => x.term);

  rows.push({
    id: cand.id,
    name: cand.name,
    area: cand.area,
    contribution: cand.contribution,
    caution: cand.caution || '',
    msPapers: msPapers.size,
    msBlocks: msBlocks.length,
    msSamples,
    textbookPages: Object.fromEntries(Object.entries(bookStats).map(([k, v]) => [k, v.pages])),
    weightedPages: Math.round(weightedPages * 10) / 10,
    textbookSamples,
    vocabStatus: vocabHits.length ? '仅在现有词条中被提及' : '词库未见',
    vocabScholarHits: scholarHits,
    vocabTermHits: termHits,
  });
}

// 优先等级只看证据量，规则在文档中明示；姓名歧义/合并决策放在「核验要点」列单独提示，不混进证据等级。
for (const r of rows) {
  const strong = r.weightedPages >= 4 || r.msPapers >= 6 || (r.weightedPages >= 2 && r.msPapers >= 4);
  r.priority = strong ? 'A' : 'B';
}
rows.sort((a, b) => (a.priority === b.priority ? 0 : a.priority === 'A' ? -1 : 1)
  || (b.weightedPages + b.msPapers * 1.5) - (a.weightedPages + a.msPapers * 1.5));

const stamp = new Date().toISOString().slice(0, 10);
const evidence = {
  generatedAt: stamp,
  scope: roster.scope,
  msScope: {
    papersTotal: ms.length,
    paperQuestionSectionsInScope: inScopeSections.length,
    excluded: 'Paper 4 Q5–Q6 宗教题不计入',
  },
  textbookScope: Object.fromEntries(Object.entries(BOOKS).map(([k, v]) => [k, { label: v.label, pdfPageRanges: v.ranges }])),
  candidates: rows,
  skippedAlreadyInMaster: skipped,
  rejectedExamples: roster.rejectedExamples,
};
fs.writeFileSync(path.join(here, 'gap-evidence.json'), JSON.stringify(evidence, null, 2), 'utf8');

// --- CSV (UTF-8 BOM, 便于 Excel 直接打开中文) ---
const csvCell = (x) => `"${String(x ?? '').replace(/"/g, '""')}"`;
const csvHeader = [
  '建议等级', '候选学者/组合', '领域', '贡献提示', '词库现状（提及条数）', '涉及词条',
  '课程书PDF页数', 'Haralambos PDF页数', '旧版Livesey PDF页数', '教材加权页', 'MS试卷数', 'MS题块数',
  'MS出处样例', '教材出处样例', '核验要点',
];
const csvRows = rows.map((r) => [
  r.priority,
  r.name,
  r.area,
  r.contribution,
  `${r.vocabStatus}${r.vocabTermHits.length || r.vocabScholarHits.length ? `（${r.vocabTermHits.length + r.vocabScholarHits.length}）` : ''}`,
  [...r.vocabScholarHits, ...r.vocabTermHits].join('、'),
  r.textbookPages.coursebook_2019,
  r.textbookPages.haralambos_2019,
  r.textbookPages.livesey_old,
  r.weightedPages,
  r.msPapers,
  r.msBlocks,
  r.msSamples.map((s) => `${s.ref}：${s.snippet}`).join(' || '),
  r.textbookSamples.map((s) => `${s.ref}：${s.snippet}`).join(' || '),
  r.caution,
].map(csvCell).join(','));
fs.writeFileSync(path.join(here, '学者缺漏审核清单.csv'), `\uFEFF${csvHeader.map(csvCell).join(',')}\n${csvRows.join('\n')}\n`, 'utf8');

// --- Markdown ---
const countA = rows.filter((r) => r.priority === 'A').length;
const esc = (s) => String(s).replace(/\|/g, '／').replace(/\n/g, ' ');
const pct = (r) => `${r.textbookPages.coursebook_2019} / ${r.textbookPages.haralambos_2019} / ${r.textbookPages.livesey_old}`;
const vocabLabel = (r) => {
  if (r.vocabStatus === '词库未见') return '未见';
  return `提及于 ${r.vocabTermHits.length + r.vocabScholarHits.length} 条`;
};
const md = [];
md.push('# 学者缺漏审核清单（初稿）');
md.push('');
md.push(`生成日期：${stamp} · 数据源：scholar-master v0.1（222 人）、vocab-data 1024 条、ms-data 137 份、三本教材 JSONL`);
md.push('');
md.push('> 用途：给人工审核「哪些在教范围内的高频学者还没有独立词条/卡牌」。本清单**不是自动改词库**，也不会写入游戏主表；请按「建议」列筛选后再决定是否补词、合并或排除。');
md.push('');
md.push('## 口径');
md.push('');
md.push('- **只统计在教范围**：教材排除课程书第 7 章宗教（PDF 253–291）、Haralambos 宗教章（PDF 399–469）与考试章；Paper 4 宗教选做题 Q5/Q6 不计入；旧版 Livesey 取全书正文。');
md.push('- **教材**：数字是命中的 PDF 页数（同页多次只算 1 页）；加权页 = 课程书 + Haralambos + 旧版 Livesey × 0.5（沿用重要度脚本的权重）。');
md.push('- **真题**：`MS试卷数` 是至少出现一次的试卷份数（去重），`MS题块数` 是出现的题号块数量；统计范围为 137 份试卷中去掉宗教题后的题块。');
md.push('- **词库现状**：`未见` = master 与 vocab-data 全部可读文本均未命中；`提及于 N 条` = 未成独立学者条，但出现在 N 个现有词条的 term/definition/notes 等文本中（具体词条见 CSV/JSON）。');
md.push('- **姓名匹配**：用姓名与常见署名变体做大小写敏感的整词匹配；同名/姓氏歧义已在「核验要点」标注，数字只是机器初筛，**每条都需按出处确认身份**。带合著组合的候选（如 Adorno & Horkheimer）按组合统计，是否拆卡由人工决定。');
md.push('- **等级**：`A` = 证据量较多，建议先人工核验（教材加权页 ≥4，或 MS ≥6 份，或教材加权页 ≥2 且 MS ≥4 份）；`B` = 其余有证据但相对较少的候选，可放第二批；**等级不是采纳决定**，姓名歧义/是否合并见「核验要点」。');
md.push('');
md.push(`## 汇总`);
md.push('');
md.push(`- 候选共 ${rows.length} 条：A 级 ${countA} 条、B 级 ${rows.length - countA} 条。`);
md.push(`- 已因在 master 中而跳过的候选：${skipped.length ? skipped.map((s) => `${s.name}（→ ${s.master}）`).join('；') : '无'}。`);
md.push(`- 词库未见候选：${rows.filter((r) => r.vocabStatus === '词库未见').length} 条；仅在现有词条中被提及：${rows.filter((r) => r.vocabStatus !== '词库未见').length} 条。`);
md.push('');
md.push('## 审核表');
md.push('');
md.push('| 等级 | 候选 | 领域 | 教材 PDF 页（课/哈/旧） | 加权页 | MS 卷/题块 | 词库现状 | 核验要点 |');
md.push('|---|---|---|---|---:|---:|---|---|');
for (const r of rows) {
  md.push(`| ${r.priority} | **${esc(r.name)}** | ${esc(r.area)} | ${pct(r)} | ${r.weightedPages} | ${r.msPapers}/${r.msBlocks} | ${vocabLabel(r)} | ${esc(r.caution || r.contribution)} |`);
}
md.push('');
md.push('## 出处样例（审核时优先看这里）');
md.push('');
for (const r of rows) {
  md.push(`### [${r.priority}] ${r.name} — ${r.area}`);
  md.push(`- 贡献提示：${r.contribution}`);
  if (r.caution) md.push(`- 核验要点：${r.caution}`);
  if (r.vocabTermHits.length || r.vocabScholarHits.length) {
    md.push(`- 词库提及（请确认不是只出现于术语释义）：${[...r.vocabScholarHits, ...r.vocabTermHits].slice(0, 12).join('、')}${r.vocabTermHits.length + r.vocabScholarHits.length > 12 ? ' 等' : ''}`);
  } else {
    md.push('- 词库提及：无（full-text 可读字段未见）。');
  }
  for (const s of r.msSamples.slice(0, 2)) md.push(`- 真题：${s.ref}：「…${s.snippet}…」`);
  for (const s of r.textbookSamples.slice(0, 3)) md.push(`- 教材：${s.ref}：「…${s.snippet}…」`);
  md.push('');
}
md.push('## 明确不纳入本清单的典型（防止误收）');
md.push('');
for (const x of roster.rejectedExamples) md.push(`- **${x.name}**：${x.reason}`);
md.push('');
md.push('## 使用建议');
md.push('');
md.push('1. 先从 **A 级** 中按领域过一遍；同一学者若已在其他词条里以别名出现（例如拼写变体），先合并别名再考虑新增。');
md.push('2. 对每个决定采纳的候选，再补：出生/生卒年、1–2 句课程相关贡献、与现有词条的关系（对比/上下位/因果），再进入 OpenAlex 匹配与稀有度流程。');
md.push('3. 对 B 级：先看「核验要点」与出处上下文；同名歧义未解决前不要写进主表。');
md.push('4. 宗教范围外的候选（例如 Grace Davie、Malinowski）一律不纳入；`Hawthorne effect` 应留在术语而非学者。');
md.push('');
md.push('> 机器产物：`gap-evidence.json`（完整证据与跳过名单）、`学者缺漏审核清单.csv`（可筛选/填审核结论）、`gap-candidates.json`（候选与姓名模式，可继续增删）、`gap-audit.mjs`（重跑入口）。');
fs.writeFileSync(path.join(here, '学者缺漏审核清单.md'), md.join('\n') + '\n', 'utf8');

console.log(`generated ${rows.length} rows (A=${countA}); skipped in master=${skipped.length}; in-scope sections=${inScopeSections.length}`);
for (const r of rows) {
  console.log(`${r.priority} | ${r.name} | w=${r.weightedPages} (${pct(r)}) | ms=${r.msPapers}/${r.msBlocks} | vocab=${r.vocabStatus}${r.vocabTermHits.length ? '(' + r.vocabTermHits.length + ')' : ''} | ${r.caution ? 'CAUTION' : ''}`);
}
if (skipped.length) console.log('skipped:', skipped.map((s) => `${s.name}->${s.master}`).join('; '));

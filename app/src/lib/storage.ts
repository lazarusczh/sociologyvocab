import type { VocabItem, Progress, ContextPassage, CheckInState, WrongBook, PracticeMode, SurnameOverrides } from './types';
import type { PracticeScopePref } from './scope';
import { emptyCheckIn } from './checkin';
import { stableId } from './shuffle';

// 掌握度四档标签（界面展示用）
export const MASTERY_LABELS = ['未学', '不熟', '熟悉', '掌握'] as const;

// 考卷大类顺序（对应 9699A Level 社会学大纲四张考卷）
export const PAPER_ORDER = ['Paper 1', 'Paper 2', 'Paper 3', 'Paper 4'] as const;

// 掌握度数值 → 四档（0=未学 1=不熟 2=熟悉 3=掌握）
export function masteryLevel(mastery: number): number {
  if (mastery <= 0) return 0;
  if (mastery <= 40) return 1;
  if (mastery <= 70) return 2;
  return 3;
}

// 不同练习模式的掌握度增减权重（拼写最高、配对居中、选择最低；扣分 > 加分，防止靠蒙虚高）
// crossword 看提示填空、且知道字母个数，难度介于配对与拼写之间。
const MASTERY_WEIGHTS: Record<PracticeMode, { gain: number; loss: number }> = {
  choice: { gain: 6, loss: 12 },
  matching: { gain: 8, loss: 16 },
  crossword: { gain: 10, loss: 20 },
  spelling: { gain: 12, loss: 24 },
  cloze: { gain: 10, loss: 20 }, // 语境题有语境线索，难度介于拼写与配对之间
  chain: { gain: 8, loss: 16 }, // 逻辑接龙：四选一选相邻概念，需理解概念关系网络
  definition: { gain: 15, loss: 20 }, // 定义题：输出型任务（自己写定义），难度最高
};

// 依据答对/答错动态调整掌握度（0-100 区间）。
// score 可传小数（0.5 = 部分正确）：半对时掌握度保持不变 —— 既不算已掌握，也不算答错。
export function adjustMastery(mastery: number, correct: boolean, mode: PracticeMode, score?: number): number {
  const s = score ?? (correct ? 1 : 0);
  if (s > 0 && s < 1) return Math.max(0, Math.min(100, mastery));
  const { gain, loss } = MASTERY_WEIGHTS[mode];
  const next = s >= 1 ? mastery + gain : mastery - loss;
  return Math.max(0, Math.min(100, next));
}

const VOCAB_KEY = 'socio_vocab_items';
const VOCAB_VERSION_KEY = 'socio_vocab_version';
const ACTIVE_SYLLABUS_KEY = 'socio_active_syllabus';
const PROGRESS_KEY = 'socio_vocab_progress';
const CONTEXT_KEY = 'socio_vocab_contexts';
const CONFIG_KEY = 'socio_vocab_configured';
const CHECKIN_KEY = 'socio_vocab_checkin';
const WRONG_KEY = 'socio_vocab_wrong';
const SURNAME_OVERRIDES_KEY = 'socio_vocab_surname_overrides';
const SURNAME_OVERRIDES_CLOUD_KEY = 'socio_vocab_surname_overrides_cloud';

// 学习数据（进度 / 打卡 / 错题本）按用户隔离存储：
// 未登录（guest）沿用原始 key，登录后切换为该用户的独立命名空间，
// 避免不同账号在同一设备上互相污染学习进度。
let dataScope = 'guest';

export function setDataScope(scope: string): void {
  dataScope = scope;
}

function scopedKey(base: string): string {
  return dataScope === 'guest' ? base : `${base}:${dataScope}`;
}

// ---- 词库 ----
export function loadVocab(): VocabItem[] {
  try {
    const raw = localStorage.getItem(VOCAB_KEY);
    return raw ? (JSON.parse(raw) as VocabItem[]) : [];
  } catch {
    return [];
  }
}

export function saveVocab(items: VocabItem[]): void {
  localStorage.setItem(VOCAB_KEY, JSON.stringify(items));
}

export function clearVocab(): void {
  localStorage.removeItem(VOCAB_KEY);
}

// ---- 词库版本号（用于「检查更新」对比）----
export function loadVocabVersion(): number {
  return Number(localStorage.getItem(VOCAB_VERSION_KEY) ?? 0) || 0;
}

export function saveVocabVersion(v: number): void {
  localStorage.setItem(VOCAB_VERSION_KEY, String(v));
}

// ---- 当前大纲（syllabus）----
// 词库版本号按 syllabus 各自计数，所以版本号也要分开存，否则 0495 发布 v101 会把
// 9699 的「本地已是 v100」判断搞乱（表现为反复提示更新 / 或该更新时不更新）。
export function loadVocabVersionFor(syllabus: string): number {
  return Number(localStorage.getItem(`${VOCAB_VERSION_KEY}:${syllabus}`) ?? 0) || 0;
}

export function saveVocabVersionFor(syllabus: string, v: number): void {
  localStorage.setItem(`${VOCAB_VERSION_KEY}:${syllabus}`, String(v));
}

// 本地记住的「当前大纲」偏好：学生所属班级解析优先，没班级时用它
export function loadActiveSyllabus(): string {
  return localStorage.getItem(ACTIVE_SYLLABUS_KEY) ?? '';
}

export function saveActiveSyllabus(syllabus: string): void {
  if (!syllabus) localStorage.removeItem(ACTIVE_SYLLABUS_KEY);
  else localStorage.setItem(ACTIVE_SYLLABUS_KEY, syllabus);
}

// ---- 稳定 id 迁移 ----
// 把词条旧 id（随机/递增）换成稳定 id，返回新词库 + 旧→新 id 映射
export function migrateVocabStableIds(vocab: VocabItem[]): { vocab: VocabItem[]; idMap: Record<string, string> } {
  const idMap: Record<string, string> = {};
  const next = vocab.map((i) => {
    const newId = stableId(i.type, i.term, i.paper, i.category, i.unit);
    if (newId !== i.id) idMap[i.id] = newId;
    return { ...i, id: newId };
  });
  return { vocab: next, idMap };
}

// 通用：把对象的旧 id key 换成新 id
function remapKeys<T>(obj: Record<string, T>, idMap: Record<string, string>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[idMap[k] ?? k] = v;
  }
  return out;
}

// 遍历 localStorage，迁移所有进度/错题本 scope 的旧 id key（一次性）
export function migrateAllProgressKeys(idMap: Record<string, string>): void {
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key) continue;
    if (key.startsWith(PROGRESS_KEY) || key.startsWith(WRONG_KEY)) {
      try {
        const raw = localStorage.getItem(key);
        if (raw) localStorage.setItem(key, JSON.stringify(remapKeys(JSON.parse(raw), idMap)));
      } catch {
        // 忽略解析错误
      }
    }
  }
}

// 是否已由用户配置过词库（导入或清空过），避免每次刷新都重新加载内置词库覆盖
export function isConfigured(): boolean {
  return localStorage.getItem(CONFIG_KEY) === '1';
}

export function setConfigured(): void {
  localStorage.setItem(CONFIG_KEY, '1');
}

// ---- 进度 ----
export function loadProgress(): Progress {
  try {
    const raw = localStorage.getItem(scopedKey(PROGRESS_KEY));
    return raw ? (JSON.parse(raw) as Progress) : {};
  } catch {
    return {};
  }
}

export function saveProgress(progress: Progress): void {
  localStorage.setItem(scopedKey(PROGRESS_KEY), JSON.stringify(progress));
}

// 记录一次练习结果（含按模式权重的掌握度动态调整）。score 支持小数（部分正确 = 0.5）
export function recordAnswer(
  itemId: string,
  correct: boolean,
  mode: PracticeMode,
  progress: Progress,
  score?: number,
): Progress {
  const cur = progress[itemId] || { mastery: 0, seenCount: 0, correctCount: 0, lastSeen: 0 };
  const s = score ?? (correct ? 1 : 0);
  const next = {
    ...cur,
    seenCount: cur.seenCount + 1,
    correctCount: cur.correctCount + s,
    lastSeen: Date.now(),
    mastery: adjustMastery(cur.mastery, correct, mode, s),
  };
  return { ...progress, [itemId]: next };
}

// 掌握度模型 v2 一次性迁移：旧版掌握度为离散档位（0-3），语义与新的 0-100 连续值不同，
// 直接重置为 0，保留练习次数等统计。
export function resetMastery(progress: Progress): Progress {
  const next: Progress = {};
  for (const [id, p] of Object.entries(progress)) {
    next[id] = { ...p, mastery: 0 };
  }
  return next;
}

// ---- 范文语境 ----
export function loadContexts(): ContextPassage[] {
  try {
    const raw = localStorage.getItem(CONTEXT_KEY);
    return raw ? (JSON.parse(raw) as ContextPassage[]) : [];
  } catch {
    return [];
  }
}

export function saveContexts(contexts: ContextPassage[]): void {
  localStorage.setItem(CONTEXT_KEY, JSON.stringify(contexts));
}

// ---- 打卡 ----
export function loadCheckIn(): CheckInState {
  try {
    const raw = localStorage.getItem(scopedKey(CHECKIN_KEY));
    if (!raw) return emptyCheckIn();
    const parsed = JSON.parse(raw) as CheckInState;
    // 兼容旧数据：确保必要字段存在
    return {
      study: parsed.study || {},
      makeup: parsed.makeup || {},
      earnedMakeupWeeks: parsed.earnedMakeupWeeks || [],
      bestStreak: parsed.bestStreak || 0,
    };
  } catch {
    return emptyCheckIn();
  }
}

export function saveCheckIn(state: CheckInState): void {
  localStorage.setItem(scopedKey(CHECKIN_KEY), JSON.stringify(state));
}

// ---- 错题 ----
export function loadWrongBook(): WrongBook {
  try {
    const raw = localStorage.getItem(scopedKey(WRONG_KEY));
    return raw ? (JSON.parse(raw) as WrongBook) : {};
  } catch {
    return {};
  }
}

export function saveWrongBook(book: WrongBook): void {
  localStorage.setItem(scopedKey(WRONG_KEY), JSON.stringify(book));
}

// ---- 特殊姓氏覆盖表（用户人工指定非常规学者名的「姓氏」处理方式）----
export function loadSurnameOverrides(): SurnameOverrides {
  try {
    const raw = localStorage.getItem(SURNAME_OVERRIDES_KEY);
    return raw ? (JSON.parse(raw) as SurnameOverrides) : {};
  } catch {
    return {};
  }
}

export function saveSurnameOverrides(overrides: SurnameOverrides): void {
  localStorage.setItem(SURNAME_OVERRIDES_KEY, JSON.stringify(overrides));
}

// ---- 云端下发的特殊姓氏覆盖（随词库发布一起同步；本机手工配置优先级更高）----
// 为什么需要它：判定逻辑（answers.ts）直接读本机存储，所以教师手工指定的覆盖
// 过去只在自己机器上生效，学生端完全拿不到。现在随发布下发，判定口径才能统一。
export function loadCloudSurnameOverrides(): SurnameOverrides {
  try {
    const raw = localStorage.getItem(SURNAME_OVERRIDES_CLOUD_KEY);
    return raw ? (JSON.parse(raw) as SurnameOverrides) : {};
  } catch {
    return {};
  }
}

export function saveCloudSurnameOverrides(overrides: SurnameOverrides): void {
  localStorage.setItem(SURNAME_OVERRIDES_CLOUD_KEY, JSON.stringify(overrides ?? {}));
}

// ---- 日常练习范围偏好（学生手动范围 / 已采用的本周推荐 / 「本周内不再提示」）----
// 与进度、打卡同用 scopedKey：未登录走 guest，登录后按账号隔离。
const PRACTICE_SCOPE_KEY = 'socio_vocab_practice_scope';

export function loadPracticeScopePref(): PracticeScopePref {
  try {
    const raw = localStorage.getItem(scopedKey(PRACTICE_SCOPE_KEY));
    if (!raw) return { manual: false };
    const p = JSON.parse(raw) as PracticeScopePref;
    if (!p || typeof p !== 'object') return { manual: false };
    return {
      manual: !!p.manual,
      scope: p.scope,
      accepted: p.accepted,
      dismissedWeek: p.dismissedWeek,
    };
  } catch {
    return { manual: false };
  }
}

export function savePracticeScopePref(pref: PracticeScopePref): void {
  try {
    localStorage.setItem(scopedKey(PRACTICE_SCOPE_KEY), JSON.stringify(pref));
  } catch {
    // 存储不可用（隐私模式/配额满）时只丢「记住的范围」，不影响本轮练习
  }
}

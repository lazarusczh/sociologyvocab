// 云同步层：登录后与 Supabase 的 student_data 表读写，及本地/云端数据合并
import { supabase } from './supabase';
import { apiUrl } from './apiBase';
import type { CheckInState, Progress, WrongBook, VocabItem, Quiz, QuizSubmission, CorrectionResult, SurnameOverrides } from './types';
import { classMatchesGrade, firstPaperNumber, gradeFromPapers, inferGrade, pickShortCode, shortCodeBase, type Grade, type RosterEntry } from './mbSync';
import { getAcceptableKeys } from './answers';
import { generateCode } from './quiz';
import { DEFAULT_SYLLABUS, normalizeSyllabus, type SyllabusId } from './syllabus';
import { normalizeRecUnits, type RecUnit } from './scope';
import type { OverrideOp, VocabOverride } from './vocabOverrides';

// 云端 student_data.data 里存储的 JSON 结构（checkin/progress/wrongBook 三块 + 姓名）
export interface CloudStudentData {
  name?: string;
  checkin: CheckInState;
  progress: Progress;
  wrongBook: WrongBook;
}

// 规范化云端返回的数据，确保字段完整（容错）
function normalizeCloudData(raw: unknown): CloudStudentData {
  const d = (raw ?? {}) as Partial<CloudStudentData>;
  return {
    name: d.name,
    checkin: {
      study: d.checkin?.study ?? {},
      makeup: d.checkin?.makeup ?? {},
      earnedMakeupWeeks: d.checkin?.earnedMakeupWeeks ?? [],
      bestStreak: d.checkin?.bestStreak ?? 0,
    },
    progress: d.progress ?? {},
    wrongBook: d.wrongBook ?? {},
  };
}

// 合并：本地优先，云端补充（用于登录时「拉取合并」）
// 原则：两边都有的数据取「更大/更新」的一方，避免换机后丢失或回退。
export function mergeStudentData(
  local: CloudStudentData,
  cloud: CloudStudentData,
): CloudStudentData {
  // 打卡：按日期合并，每日统计取最大值（两个设备累计不丢失）
  const study: CheckInState['study'] = { ...local.checkin.study };
  for (const [day, cd] of Object.entries(cloud.checkin.study)) {
    const ld = study[day];
    if (!ld) {
      study[day] = cd;
    } else {
      study[day] = {
        seconds: Math.max(ld.seconds, cd.seconds),
        questions: Math.max(ld.questions, cd.questions),
        correct: Math.max(ld.correct, cd.correct),
      };
    }
  }
  const makeup: CheckInState['makeup'] = { ...local.checkin.makeup, ...cloud.checkin.makeup };
  const earnedMakeupWeeks = Array.from(
    new Set([...(local.checkin.earnedMakeupWeeks ?? []), ...(cloud.checkin.earnedMakeupWeeks ?? [])]),
  );
  const bestStreak = Math.max(local.checkin.bestStreak ?? 0, cloud.checkin.bestStreak ?? 0);

  // 进度：按词条合并，取 lastSeen 更新的一方（最近练习结果胜出）
  const progress: Progress = { ...local.progress };
  for (const [id, cp] of Object.entries(cloud.progress)) {
    const lp = progress[id];
    if (!lp || (cp.lastSeen ?? 0) >= (lp.lastSeen ?? 0)) {
      progress[id] = cp;
    }
  }

  // 错题本：按词条合并，取累计错题数更大、连续答对更多的一方
  const wrongBook: WrongBook = { ...local.wrongBook };
  for (const [id, cw] of Object.entries(cloud.wrongBook)) {
    const lw = wrongBook[id];
    if (!lw) {
      wrongBook[id] = cw;
    } else {
      wrongBook[id] = {
        wrongCount: Math.max(lw.wrongCount, cw.wrongCount),
        consecutiveCorrect: Math.max(lw.consecutiveCorrect, cw.consecutiveCorrect),
      };
    }
  }

  return {
    name: local.name || cloud.name,
    checkin: { study, makeup, earnedMakeupWeeks, bestStreak },
    progress,
    wrongBook,
  };
}

// 拉取当前登录学生的云端数据（无记录返回 null）
export async function pullCloudData(userId: string): Promise<CloudStudentData | null> {
  const { data, error } = await supabase
    .from('student_data')
    .select('data')
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw error;
  return data ? normalizeCloudData((data as { data: unknown }).data) : null;
}

// 上传当前登录学生的数据（upsert：存在则覆盖，不存在则插入）
export async function pushCloudData(
  userId: string,
  email: string,
  payload: CloudStudentData,
): Promise<void> {
  const { error } = await supabase.from('student_data').upsert({
    user_id: userId,
    email,
    data: payload,
  });
  if (error) throw error;
}

// 查学生所属班级的大纲（学生端启动时用来决定看到哪套卷结构）。
// 返回 null 表示未分班或班级没设大纲 —— 调用方应回落到本地偏好/默认 9699。
//
// 走两步查询而不是 PostgREST 内联关联：student_data.class_id 没有指向 classes.id 的
// 外键约束，内联 embed 依赖外键自动推断，这里不可靠。
export async function pullStudentSyllabus(userId: string): Promise<SyllabusId | null> {
  try {
    const { data: row } = await supabase
      .from('student_data')
      .select('class_id')
      .eq('user_id', userId)
      .maybeSingle();
    const classId = (row as { class_id: string | null } | null)?.class_id ?? null;
    if (!classId) return null;
    const { data: cls } = await supabase
      .from('classes')
      .select('syllabus')
      .eq('id', classId)
      .maybeSingle();
    const syl = (cls as { syllabus: string | null } | null)?.syllabus;
    return syl ? normalizeSyllabus(syl) : null;
  } catch {
    // 查不到就当作未分班，不影响登录
    return null;
  }
}

// ---- 词库发布 / 拉取 ----
//
// 多 syllabus：vocab_releases 每行带 syllabus 列（'9699' / '0495'）。
// 版本号在各自 syllabus 内自增（(syllabus, version) 唯一）。
// 0495 若还没有自己的发布，pullLatestVocab('0495') 会回落取 9699 的最新版——
// 这就是「投影模式」：内容同源，只有视图不同；一旦 0495 教师发布了自己的版本，
// 同一个函数自动切成「独立模式」，调用方无需区分。

// 查某 syllabus 最新词库版本号（轻量，用于「检查更新」；无版本返回 0）
// allowFallback=true 时，该 syllabus 无发布则回落取 9699 的版本号
export async function getLatestVocabVersion(
  syllabus: SyllabusId = DEFAULT_SYLLABUS,
  allowFallback = true,
): Promise<number> {
  const { data } = await supabase
    .from('vocab_releases')
    .select('version')
    .eq('syllabus', syllabus)
    .order('version', { ascending: false })
    .limit(1)
    .maybeSingle();
  const v = (data as { version: number } | null)?.version;
  if (v != null) return v;
  if (allowFallback && syllabus !== DEFAULT_SYLLABUS) {
    return getLatestVocabVersion(DEFAULT_SYLLABUS, false);
  }
  return 0;
}

// 拉取某 syllabus 最新词库（含整份词条 + 单元列表 + 特殊姓氏覆盖 + 版本号；无版本返回 null）
// 注意 surname_overrides 是后加的列：历史发布该字段为 null，调用方需按「没有就用本机」降级。
export async function pullLatestVocab(syllabus: SyllabusId = DEFAULT_SYLLABUS): Promise<{
  version: number;
  data: VocabItem[];
  unitOrder: Record<string, string[]> | null;
  surnameOverrides: SurnameOverrides | null;
  /** 实际取到内容的那个 syllabus（可能与请求的不同，见回落规则） */
  syllabus: SyllabusId;
} | null> {
  const { data, error } = await supabase
    .from('vocab_releases')
    .select('version, data, unit_order, surname_overrides, syllabus')
    .eq('syllabus', syllabus)
    .order('version', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (!data) {
    // 回落：0495 尚无自己的发布 → 取 9699 最新版，按 0495 投影展示
    if (syllabus !== DEFAULT_SYLLABUS) return pullLatestVocab(DEFAULT_SYLLABUS);
    return null;
  }
  const row = data as {
    version: number;
    data: VocabItem[];
    unit_order: Record<string, string[]> | null;
    surname_overrides: SurnameOverrides | null;
    syllabus: string | null;
  };
  return {
    version: row.version,
    data: row.data ?? [],
    unitOrder: row.unit_order ?? null,
    surnameOverrides: row.surname_overrides ?? null,
    syllabus: normalizeSyllabus(row.syllabus ?? syllabus),
  };
}

// 教师发布词库：插入新版本（该 syllabus 内 version 自增），含词条、单元列表与特殊姓氏覆盖，返回新版本号
export async function publishVocab(
  items: VocabItem[],
  note?: string,
  unitOrder?: Record<string, string[]>,
  surnameOverrides?: SurnameOverrides,
  syllabus: SyllabusId = DEFAULT_SYLLABUS,
): Promise<number> {
  const nextVersion = (await getLatestVocabVersion(syllabus, false)) + 1;
  const { error } = await supabase.from('vocab_releases').insert({
    version: nextVersion,
    data: items,
    note: note ?? '',
    unit_order: unitOrder ?? null,
    surname_overrides: surnameOverrides ?? null,
    syllabus,
  });
  if (error) throw error;
  return nextVersion;
}

// ---- 词条覆盖层（vocab_overrides）----
//
// 0495 默认复用 9699 词库（运行时投影）。0495 教师改动某条词条时，改动存这里，
// 不动 9699 的原始行，也不复制整份词库 —— 详见 vocabOverrides.ts 与迁移文件第 5 节。

export async function pullVocabOverrides(syllabus: SyllabusId): Promise<VocabOverride[]> {
  try {
    const { data, error } = await supabase
      .from('vocab_overrides')
      .select('syllabus, item_id, op, patch')
      .eq('syllabus', syllabus);
    if (error) return []; // 表还没建 / 无权限时静默降级，不影响主流程
    return (data ?? []) as VocabOverride[];
  } catch {
    return [];
  }
}

/** 写入一条覆盖（upsert）。op='hide' 时 patch 传空对象即可。 */
export async function saveVocabOverride(
  syllabus: SyllabusId,
  itemId: string,
  op: OverrideOp,
  patch: Partial<VocabItem>,
): Promise<void> {
  const { error } = await supabase.from('vocab_overrides').upsert({
    syllabus,
    item_id: itemId,
    op,
    patch,
    updated_at: new Date().toISOString(),
  });
  if (error) throw error;
}

/** 撤销一条覆盖（回到复用 9699 的原始状态） */
export async function deleteVocabOverride(syllabus: SyllabusId, itemId: string): Promise<void> {
  const { error } = await supabase
    .from('vocab_overrides')
    .delete()
    .eq('syllabus', syllabus)
    .eq('item_id', itemId);
  if (error) throw error;
}

// ---- 服务端答案判定表（vocab_answer_forms）----
// 把「归一化后的可接受写法」物化到云端，供服务端 RPC 判分
// （流程见项目根《实时多人在线功能规划.md》第九节附）。
//
// 口径与前端判定同源：直接复用 answers.ts 的 getAcceptableKeys，
// 所以不会出现「平时练习判对、课堂竞赛判错」。
//
// 何时需要调用：
//   1) 每次发布词库之后（ImportPanel 的发布流程已自动调用）
//   2) 改过 answer-aliases.json（学者静态别名 / 姓氏覆盖）或判定规则之后 —— 用「重建判定表」按钮重跑
//
// 写入策略（先插新、再删旧，避免中途失败把表清空）：
//   给本批新行统一打上 updated_at = 批次时间戳，插入成功后再删掉时间戳更早的旧行。
//   这样即使插入失败，旧数据仍在（最多是过期数据，比空表安全）。
export async function replaceAnswerForms(items: VocabItem[]): Promise<number> {
  const rows: { term_id: string; form_normalized: string; updated_at: string }[] = [];
  const batchTs = new Date().toISOString();
  for (const it of items) {
    for (const key of getAcceptableKeys(it)) {
      rows.push({ term_id: it.id, form_normalized: key, updated_at: batchTs });
    }
  }
  if (rows.length === 0) return 0;

  const BATCH = 500;
  for (let i = 0; i < rows.length; i += BATCH) {
    const { error } = await supabase.from('vocab_answer_forms').insert(rows.slice(i, i + BATCH));
    if (error) throw error;
  }
  // 清掉上一批（时间戳早于本批的）。若客户端时钟偏慢，可能残留少量旧行，
  // 那也只是冗余数据（判定走 exists，不受影响），不会误判。
  const { error: delError } = await supabase
    .from('vocab_answer_forms')
    .delete()
    .lt('updated_at', batchTs);
  if (delError) throw delError;
  return rows.length;
}

// ---- 随堂测验 / 作业 ----

// 教师创建测验/作业：插入 quizzes 表，返回生成的密码（code）
export async function createQuiz(input: {
  title: string;
  kind: 'quiz' | 'homework';
  selection_mode: 'random' | 'manual';
  papers: string[];
  category: string | null;
  units: string[];
  type_filter: 'all' | 'term' | 'scholar';
  question_count: number;
  duration_minutes: number;
  question_types: string[];
  questions: Quiz['questions'];
  open_at: string | null;
  due_at: string | null;
  allow_resume: boolean;
  allow_late: boolean;
  allow_correction: boolean;
  grading_rules: unknown;
  item_types?: Record<string, string> | null;
  created_by: string | null;
  /** 归属大纲；不传落库默认 '9699'。短码的年级位靠它区分 A1 / IG。 */
  syllabus?: string;
}): Promise<string> {
  // 4 位码只有 1 万个，撞码是真会发生的（现存 21 份卷时约 0.2%/次，且只增不减）
  // ⇒ 撞到就换一个重试，不要把 `duplicate key` 原样抛给教师（那个报错完全看不懂）
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateCode();
    const { error } = await supabase.from('quizzes').insert({ ...input, code });
    if (!error) return code;
    if (error.code !== '23505') throw error;
  }
  throw new Error('短码连续冲突，请重试');
}

// 教师把某份卷「另存为补交卷」（给个别学生补做用）：全新短码、题目快照原样复制、时间窗口重置。
//
// ⚠ 必须复制 `questions` 快照，不能走「编辑后重新生成」：重新组题会得到另一份卷
//   （拼写题容错快照、匹配分组、填字网格都会变），学生做的就不是原来那份了。
//
// 三处刻意重置的字段：
//   open_at = null        立即开放（源卷的开考时间通常已经过去）
//   due_at  = now + N 小时 重新给窗口 —— 照抄源卷已过的 due_at 会把学生直接拦在门外
//   allow_late = true     补交本来就是例外，截止后仍要能交（否则交卷 RPC 硬拦）
// `mb_short_code` 刻意不复制：那是 ManageBac task 绑定的身份，复制会产生两条同码记录。
export async function duplicateQuiz(
  source: Quiz,
  opts: { title: string; dueInHours: number | null; createdBy: string | null },
): Promise<string> {
  const dueAt = opts.dueInHours == null || source.kind !== 'homework'
    ? null
    : new Date(Date.now() + opts.dueInHours * 3600_000).toISOString();
  const row = {
    title: opts.title,
    kind: source.kind,
    selection_mode: source.selection_mode,
    papers: source.papers ?? [],
    category: source.category,
    units: source.units ?? [],
    question_count: source.question_count,
    duration_minutes: source.duration_minutes,
    question_types: source.question_types,
    questions: source.questions,
    open_at: null,
    due_at: dueAt,
    allow_resume: source.allow_resume,
    allow_late: true,
    allow_correction: source.allow_correction ?? source.kind === 'homework',
    type_filter: source.type_filter ?? 'all',
    grading_rules: source.grading_rules ?? null,
    item_types: source.item_types ?? null,
    // 补交卷沿用源卷的归属：0495 的补交卷不能变成 9699 的短码
    syllabus: source.syllabus ?? null,
    created_by: opts.createdBy,
  };
  // 短码是 4 位随机数，撞码概率不高但存在（唯一约束）⇒ 换一个重试
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateCode();
    const { error } = await supabase.from('quizzes').insert({ ...row, code });
    if (!error) return code;
    if (error.code !== '23505') throw error;
  }
  throw new Error('短码连续冲突，请重试');
}

// 教师更新测验/作业（编辑后保存；code 保持不变）
export async function updateQuiz(
  quizId: string,
  input: {
    title: string;
    kind: 'quiz' | 'homework';
    selection_mode: 'random' | 'manual';
    papers: string[];
    category: string | null;
    units: string[];
    type_filter: 'all' | 'term' | 'scholar';
    question_count: number;
    duration_minutes: number;
    question_types: string[];
    questions: Quiz['questions'];
    open_at: string | null;
    due_at: string | null;
    allow_resume: boolean;
    allow_late: boolean;
    allow_correction: boolean;
    grading_rules: unknown;
    item_types?: Record<string, string> | null;
  },
): Promise<void> {
  const { error } = await supabase.from('quizzes').update(input).eq('id', quizId);
  if (error) throw error;
}

// 教师重判时刷新试卷快照的拼写题容错（aliases）：只更新 questions 字段，其余保持不变。
// 用于「教师在词库修改容错并发布后，对历史答卷重判」，让快照与当前词库的可接受答案一致。
export async function updateQuizQuestions(quizId: string, questions: Quiz['questions']): Promise<void> {
  const { error } = await supabase.from('quizzes').update({ questions }).eq('id', quizId);
  if (error) throw error;
}

// 学生凭密码拉取试卷（校验 open_at 由前端做）
export async function getQuizByCode(code: string): Promise<Quiz | null> {
  const { data, error } = await supabase
    .from('quizzes')
    .select('*')
    .eq('code', code)
    .maybeSingle();
  if (error) throw error;
  return (data as Quiz | null) ?? null;
}

// 学生拉取自己的交卷记录（判断是否已交卷/恢复草稿）
export async function getMySubmission(quizId: string, userId: string): Promise<QuizSubmission | null> {
  const { data, error } = await supabase
    .from('quiz_submissions')
    .select('*')
    .eq('quiz_id', quizId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw error;
  return (data as QuizSubmission | null) ?? null;
}

// 学生保存草稿 / 交卷（upsert：无则插入，有则更新）
export async function upsertSubmission(input: {
  quiz_id: string;
  user_id: string;
  email: string | null;
  name: string | null;
  answers: Record<string, string | number>;
  score: number;
  status: 'in_progress' | 'submitted';
  started_at: string;
  submitted_at: string | null;
  leave_count: number;
  leave_seconds: number;
  order_seed: number;
  remaining_seconds?: number | null; // 作业保存退出时冻结的剩余秒数
}): Promise<void> {
  const { error } = await supabase.from('quiz_submissions').upsert(input, { onConflict: 'quiz_id,user_id' });
  if (error) throw error;
}

// 学生交卷：走 RPC（security definer），服务器时间判断作业提交截止，硬拦截迟交
export async function submitQuizSubmission(input: {
  quiz_id: string;
  user_id: string;
  email: string | null;
  name: string | null;
  answers: Record<string, string | number>;
  score: number;
  started_at: string;
  leave_count: number;
  leave_seconds: number;
  order_seed: number;
  total_points: number; // 满分（用于迟交罚分计算）
}): Promise<void> {
  const { error } = await supabase.rpc('submit_quiz_submission', input);
  if (error) throw error;
}

// 学生保存订正结果：写入 correction 明细 + 更新 grading（加分/最终分）
// 用 correction IS NULL 作服务端兜底——已订正的记录会被 RLS/条件拦截，防止重复订正覆盖
export async function saveCorrection(
  submissionId: string,
  correction: CorrectionResult,
  grading: NonNullable<QuizSubmission['grading']>,
): Promise<void> {
  const { data, error } = await supabase
    .from('quiz_submissions')
    .update({ correction, grading })
    .eq('id', submissionId)
    .is('correction', null)
    .select('id');
  if (error) throw error;
  if (!data || data.length === 0) throw new Error('该答卷已完成过订正，不能重复订正');
}

// 加分卡使用结果（`use_bonus_card()` 的返回，见 `db-migration-bonus-card.sql`）。
export interface BonusCardResult {
  ok: boolean;
  /** 失败原因：`not_found` / `not_owner` / `not_submitted` / `already_used` / `no_cards` / `no_points` */
  reason?: string;
  /** 成功时：本次加的分（= 真实满分的 10%） */
  card_bonus?: number;
  /** 成功时：加成后的最终分 */
  final_score?: number;
  /** 成功时：真实满分 */
  max_points?: number;
  /** 成功时：扣卡后的加分卡余额 */
  balance?: number;
}

// 用一张加分卡给某份答卷加分（§4.2.1）。每份限用 1 张、可与订正加分叠加、满分封顶。
//
// ⚠ **这是 RPC 而不是像订正那样前端 UPDATE** —— 它要同时扣卡（写 `card_uses`）与回写
//   `grading`，而余额必须由服务端裁定；拆成两个前端请求会产生"扣了卡没加分"的中间态。
// ⚠ 失败是**业务性**的（返回 `ok:false`），不是网络错 —— 调用方要读 `reason` 给出提示，
//   而非一律当成异常。
export async function useBonusCard(submissionId: string): Promise<BonusCardResult> {
  const { data, error } = await supabase.rpc('use_bonus_card', { p_submission_id: submissionId });
  if (error) throw error;
  return (data ?? { ok: false, reason: 'unknown' }) as BonusCardResult;
}

// 重判的入参：每份答卷的新分数 **和** 重算后的订正加分。
//
// ⚠ 为什么 bonus 要前端算好再传（而不是让 SQL 自己算）：
//   `correctionBonus(S, M, percent)` 依赖原始分 S，重判改了 score 就得按新 S 重算
//   ——「跟着变」这个判断只有前端做得对，因为判分逻辑（别名 / 单复数 / 学者姓氏 /
//   拼写容错）全在 TS 里，SQL 侧复刻等于重写 `answers.ts`。
//   SQL 只做算术：final_score = clamp(score − penalty + bonus + card_bonus, 0, M)。
//   详见 db-migration-regrade-v2.sql 头部。
export interface RegradeEntry {
  score: number;
  bonus: number;
}

// 教师重判某试卷：批量更新分数与最终分（security definer，仅 teacher/developer 可调用）
export async function regradeQuizSubmissions(
  quizId: string,
  grades: Record<string, RegradeEntry>,
): Promise<number> {
  const { data, error } = await supabase.rpc('regrade_quiz_submissions', {
    p_quiz_id: quizId,
    p_scores: grades,
  });
  if (error) throw error;
  return Number(data ?? 0);
}

// 教师查看某试卷的全部交卷记录
export async function listQuizSubmissions(quizId: string): Promise<QuizSubmission[]> {
  const { data, error } = await supabase
    .from('quiz_submissions')
    .select('*')
    .eq('quiz_id', quizId)
    .order('submitted_at', { ascending: true });
  if (error) throw error;
  return (data ?? []) as QuizSubmission[];
}

// 教师查看多份试卷各自的「已提交人数」（仅统计 status = submitted 的记录）
export async function countSubmittedByQuizzes(quizIds: string[]): Promise<Record<string, number>> {
  if (quizIds.length === 0) return {};
  const { data, error } = await supabase
    .from('quiz_submissions')
    .select('quiz_id')
    .in('quiz_id', quizIds)
    .eq('status', 'submitted');
  if (error) throw error;
  const counts: Record<string, number> = {};
  for (const row of (data ?? []) as { quiz_id: string }[]) {
    counts[row.quiz_id] = (counts[row.quiz_id] ?? 0) + 1;
  }
  return counts;
}

// 教师查看多份试卷各自的「进行中人数」（仅统计 status = in_progress 的记录）。
// 用于「有学生正在作答就不重建题目快照」的保护。
export async function countInProgressByQuizzes(quizIds: string[]): Promise<Record<string, number>> {
  if (quizIds.length === 0) return {};
  const { data, error } = await supabase
    .from('quiz_submissions')
    .select('quiz_id')
    .in('quiz_id', quizIds)
    .eq('status', 'in_progress');
  if (error) throw error;
  const counts: Record<string, number> = {};
  for (const row of (data ?? []) as { quiz_id: string }[]) {
    counts[row.quiz_id] = (counts[row.quiz_id] ?? 0) + 1;
  }
  return counts;
}

// 教师跨卷分析：批量拉取多份试卷的「全部已交卷记录」（仅 status = submitted；RLS 与单卷查看一致）。
// quizIds 数量大时按 ~100 个一批分片，避免 PostgREST URL 过长；纯只读，不影响任何已布置作业。
export async function listSubmissionsByQuizzes(quizIds: string[]): Promise<QuizSubmission[]> {
  const out: QuizSubmission[] = [];
  const CHUNK = 100;
  for (let i = 0; i < quizIds.length; i += CHUNK) {
    const chunk = quizIds.slice(i, i + CHUNK);
    const { data, error } = await supabase
      .from('quiz_submissions')
      .select('*')
      .in('quiz_id', chunk)
      .eq('status', 'submitted')
      .order('submitted_at', { ascending: true });
    if (error) throw error;
    out.push(...((data ?? []) as QuizSubmission[]));
  }
  return out;
}

// 教师查看自己创建的全部试卷（按创建时间倒序）
export async function listQuizzes(): Promise<Quiz[]> {
  const { data, error } = await supabase
    .from('quizzes')
    .select('*')
    .order('created_at', { ascending: false });
  if (error) throw error;
  return (data ?? []) as Quiz[];
}

// 教师端横幅用：只要卷的标识与标题，不拉 questions 快照（每次轮询都拉整卷太重）。
//
// ⚠ 这里刻意**不取 due_at**：横幅的「登分后交卷」只比时间先后（submitted_at 是否晚于
//   教师上次登分），与作业的迟交判定（submit_quiz_submissions 的 late_days / penalty）
//   是两件事，别让两者共用一套口径。教师 2026-12-08：「这个不区分截止时间应该仅对
//   这个横幅提醒功能有效，对于作业的迟交判定不要去改」。
export async function listQuizBriefs(): Promise<{ id: string; title: string; created_at: string }[]> {
  const { data, error } = await supabase
    .from('quizzes')
    .select('id,title,created_at')
    .order('created_at', { ascending: false });
  if (error) throw error;
  return (data ?? []) as { id: string; title: string; created_at: string }[];
}

// 教师删除试卷（连带级联删除交卷记录）
export async function deleteQuiz(quizId: string): Promise<void> {
  const { error } = await supabase.from('quizzes').delete().eq('id', quizId);
  if (error) throw error;
}

// 查询所有 developer 账户的 user_id（教师端识别测试记录用）
export async function listDeveloperIds(): Promise<string[]> {
  const { data } = await supabase.from('user_roles').select('user_id').eq('role', 'developer');
  return ((data ?? []) as { user_id: string }[]).map((d) => d.user_id);
}

// 查询所有「教职工」账户（teacher + developer）的 user_id。
// 教师只要登录过一次就会在 student_data 里留一行，但它不是学生记录：
// 打卡核验、班级分班、成绩册、错题本这些「学生名单」都必须把教职工排除掉，
// 否则教师自己的空行会混进名单（零打卡、无班级），也会污染统计。
// 注意：仍要单独保留 listDeveloperIds() —— 删除答题记录的 RLS 只认 developer，
// 「能不能删这条记录」不能拿教职工集合来判断。
export async function listStaffIds(): Promise<string[]> {
  const { data } = await supabase.from('user_roles').select('user_id').in('role', ['teacher', 'developer']);
  return ((data ?? []) as { user_id: string }[]).map((d) => d.user_id);
}

// 教师删除某条答题记录（RLS 限制：仅 developer 账户的记录可删）
export async function deleteSubmission(submissionId: string): Promise<void> {
  const { error } = await supabase.from('quiz_submissions').delete().eq('id', submissionId);
  if (error) throw error;
}

// 学生查看自己已提交的全部测验/作业（含对应试卷信息，按交卷时间倒序）
export async function listMySubmissions(userId: string): Promise<{ sub: QuizSubmission; quiz: Quiz | null }[]> {
  const { data: subs, error } = await supabase
    .from('quiz_submissions')
    .select('*')
    .eq('user_id', userId)
    .eq('status', 'submitted')
    .order('submitted_at', { ascending: false });
  if (error) throw error;
  const list = (subs ?? []) as QuizSubmission[];
  if (list.length === 0) return [];
  const quizIds = [...new Set(list.map((s) => s.quiz_id))];
  const { data: quizzes } = await supabase.from('quizzes').select('*').in('id', quizIds);
  const quizMap = new Map(((quizzes ?? []) as Quiz[]).map((q) => [q.id, q]));
  return list.map((sub) => ({ sub, quiz: quizMap.get(sub.quiz_id) ?? null }));
}

// 教师按学生账户查看其全部已交卷记录（成绩查询页用）
// 与 listMySubmissions 同一口径（status = submitted），但 user_id 是教师指定的人，不依赖 RLS 的「本人」条件。
export async function listSubmissionsByUser(userId: string): Promise<QuizSubmission[]> {
  const { data, error } = await supabase
    .from('quiz_submissions')
    .select('*')
    .eq('user_id', userId)
    .eq('status', 'submitted')
    .order('submitted_at', { ascending: false });
  if (error) throw error;
  return (data ?? []) as QuizSubmission[];
}

// 某学生在一段时间内的逐题作答事件（交卷时由客户端写入 xp_events）。
// 用途：个别早期作业的题目快照在交卷后被重建，旧答案对不上新题目；
// 这些事件保留了交卷当时的题型与对错，是还原逐题明细的唯一可靠来源。
// 读取权限：xp_events 的 RLS 允许教师 / 开发者读全部（xp_events_read_staff）。
export async function listAnswerEvents(
  userId: string,
  fromIso: string,
  toIso: string,
): Promise<{ item_id: string; mode: string; correct: boolean; answered_at: string }[]> {
  const { data, error } = await supabase
    .from('xp_events')
    .select('item_id, mode, correct, answered_at')
    .eq('user_id', userId)
    .eq('kind', 'answer')
    .gte('answered_at', fromIso)
    .lte('answered_at', toIso)
    .order('answered_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(2000);
  if (error) throw error;
  return (data ?? []) as { item_id: string; mode: string; correct: boolean; answered_at: string }[];
}

// ---- 题库 / mark scheme（组卷器数据底座，2026-09-05）----
export interface QbRow {
  qid: string;
  session: string;
  paper: number;
  variant: number;
  comp: string;
  q: string | null;
  stem: string;
  statement: string | null;
  marks: string;
  marks_total: number;
  kind: string;
  parts: unknown;
  topics: string[];
  note?: string | null;
}
export interface QbFilter {
  paper?: number;
  session?: string;
  kind?: string;
  marks?: string;
  topic?: string;
}

export async function listQuestionBank(f?: QbFilter): Promise<QbRow[]> {
  let q = supabase.from('question_bank').select('*').order('paper').order('session').order('comp');
  if (f?.paper) q = q.eq('paper', f.paper);
  if (f?.session) q = q.eq('session', f.session);
  if (f?.kind) q = q.eq('kind', f.kind);
  if (f?.marks) q = q.eq('marks', f.marks);
  if (f?.topic) q = q.contains('topics', [f.topic]);
  const { data, error } = await q.limit(2000);
  if (error) throw error;
  return (data ?? []) as QbRow[];
}

export interface MsSectionRow { q: string; page?: number | null; pdf_url?: string | null }

export async function listMsSections(session: string, comp: string): Promise<MsSectionRow[]> {
  const { data, error } = await supabase
    .from('ms_sections')
    .select('q,page,pdf_url')
    .eq('session', session.toLowerCase())
    .eq('comp', comp)
    .order('q');
  if (error) throw error;
  return (data ?? []) as MsSectionRow[];
}

// ---- 组卷成绩（grouper_runs，2026-09-05）----

// 单条成绩登记（registered=true 为已注册账号，key=`account:${user_id}`；false 为手动添加，key=`manual:<ts>`）
export interface GrouperRunScore {
  key: string;
  name: string;
  classId: string | null;  // '' / null = 未分班
  registered: boolean;
  raw: number | null;      // 卷面原始分，null = 未录入
}

// 已折算到当次满分的各等级原始分下限（A* 单独存 a_star）
export interface GrouperThreshold { A: number; B: number; C: number; D: number; E: number }

export interface GrouperRunRow {
  id: string;
  title: string;
  mode: 'template' | 'single' | 'free';
  paper: number;
  template_label: string | null;
  topic: string | null;
  slots: unknown;                     // 解析为 AssembleSlot[]
  full_raw: number;
  thresholds: GrouperThreshold | null;
  a_star: number | null;
  scores: GrouperRunScore[];
  mb_short_code: string | null;        // ManageBac 短码（形如 A1-0712）：创建时生成、之后固定不变
  /** 归属大纲（'9699' / '0495'）：短码的年级位靠它区分 A1 / IG，见 db-migration-run-syllabus.sql */
  syllabus: string | null;
  created_by: string | null;
  created_at: string;
}

export async function createGrouperRun(input: {
  title: string;
  mode: GrouperRunRow['mode'];
  paper: number;
  template_label: string | null;
  topic: string | null;
  slots: unknown;
  full_raw: number;
  thresholds: GrouperThreshold;
  a_star: number | null;
  created_by: string | null;
  /** 归属大纲；不传落库默认 '9699'。短码的年级位靠它区分 A1 / IG。 */
  syllabus?: string;
}): Promise<string> {
  const { data, error } = await supabase
    .from('grouper_runs')
    .insert({ ...input, scores: [] })
    .select('id')
    .single();
  if (error) throw error;
  const id = (data as { id: string }).id;
  // 自动生成 ManageBac 短码（形如 A1-0712）。失败不阻塞创建 —— 详情页还有「生成短码」按钮可补。
  try {
    await ensureRunShortCode(id, input.title, input.paper);
  } catch {
    /* 忽略：短码可事后补生成 */
  }
  return id;
}

// 教师更新某次组卷：标题 / A* 门槛 / 成绩登记数组
export async function updateGrouperRun(
  runId: string,
  patch: { title?: string; a_star?: number | null; scores?: GrouperRunScore[] },
): Promise<void> {
  const { error } = await supabase.from('grouper_runs').update(patch).eq('id', runId);
  if (error) throw error;
}

// 教师查看自己创建的全部组卷记录（倒序）
export async function listGrouperRuns(): Promise<GrouperRunRow[]> {
  const { data, error } = await supabase
    .from('grouper_runs')
    .select('*')
    .order('created_at', { ascending: false });
  if (error) throw error;
  return (data ?? []) as GrouperRunRow[];
}

export async function deleteGrouperRun(runId: string): Promise<void> {
  const { error } = await supabase.from('grouper_runs').delete().eq('id', runId);
  if (error) throw error;
}

// ---- ManageBac 分数同步（2026-09-15）----
// 设计见《分数同步到ManageBac方案.md》；表结构见 db-migration-mb-sync.sql
// 唯一性由应用层保证（迁移注释里说明了原因：本库对唯一/部分/表达式索引支持不确定）

/** 班级 + ManageBac 绑定信息（班级管理页用） */
export interface ClassMbRow {
  id: string;
  name: string;
  papers: string[] | null;
  mb_class_url: string | null;
  mb_class_id: string | null;
  syllabus: string | null;
  teacher_id: string | null;
}

export async function listClassesWithMb(): Promise<ClassMbRow[]> {
  const { data, error } = await supabase
    .from('classes')
    .select('id, name, papers, mb_class_url, mb_class_id, syllabus, teacher_id')
    .order('name');
  if (error) throw error;
  return (data ?? []) as ClassMbRow[];
}

/** 我任教的班（classes.teacher_id = 我）。开发者未任教任何班时返回空数组 */
export interface MyClassRow { id: string; name: string; syllabus: string | null; }

export async function listMyClasses(teacherId: string): Promise<MyClassRow[]> {
  if (!teacherId) return [];
  const { data, error } = await supabase
    .from('classes')
    .select('id, name, syllabus')
    .eq('teacher_id', teacherId)
    .order('name');
  if (error) throw error;
  return (data ?? []) as MyClassRow[];
}

/** 绑定 / 解除某班的 ManageBac 成绩册（url 传 null 即解除） */
export async function setClassMbBinding(
  classId: string,
  url: string | null,
  mbClassId: string | null,
): Promise<void> {
  const { error } = await supabase
    .from('classes')
    .update({ mb_class_url: url, mb_class_id: mbClassId })
    .eq('id', classId);
  if (error) throw error;
}

/** 已占用的短码（生成时查重；同一次查重覆盖试卷成绩与测验两侧，避免撞码） */
export async function listShortCodes(): Promise<string[]> {
  const [a, b] = await Promise.all([
    supabase.from('grouper_runs').select('mb_short_code').not('mb_short_code', 'is', null),
    supabase.from('quizzes').select('mb_short_code').not('mb_short_code', 'is', null),
  ]);
  if (a.error) throw a.error;
  if (b.error) throw b.error;
  const pick = (rows: unknown[]) =>
    (rows as { mb_short_code: string | null }[]).map((r) => r.mb_short_code ?? '');
  return [...pick(a.data ?? []), ...pick(b.data ?? [])].filter(Boolean);
}

export async function setRunShortCode(runId: string, code: string): Promise<void> {
  const { error } = await supabase.from('grouper_runs').update({ mb_short_code: code }).eq('id', runId);
  if (error) throw error;
}

/**
 * 年级位：优先用同名班级的 papers（P1/P2 → A1、P3/P4 → A2），否则按卷名/paper。
 *
 * `syllabus` 是从记录行上读出来的归属（db-migration-run-syllabus.sql），
 * 不是界面当前状态 —— 换个人打开同一条记录也必须推成同一个年级位。
 *
 * 0495 返回 `null`：G1/G2 是教学年级，卷号与卷名都推不出来，必须教师手选
 * （见 `needsManualGrade`）。调用方据此要求先选年级，而不是硬塞一个 A1。
 */
async function gradeForRun(title: string, paper: number, syllabus?: string | null): Promise<Grade | null> {
  const guess = inferGrade(title, paper, syllabus);
  if (!guess) return null; // 0495：不猜
  try {
    const { data } = await supabase.from('classes').select('name, papers, syllabus');
    const rows = (data ?? []) as { name: string; papers: string[] | null; syllabus: string | null }[];
    // 只在同一 syllabus 的班里找同名班：0495 的 "IGCSE" 班和 9699 的 "AS" 班不是一回事
    const sameSyllabus = rows.filter((c) => (c.syllabus || '9699') === (syllabus || '9699'));
    const hit = sameSyllabus.find((c) => classMatchesGrade(c.name, guess));
    return (hit ? gradeFromPapers(hit.papers, syllabus) : null) ?? guess;
  } catch {
    return guess;
  }
}

/**
 * 生成并落库短码（幂等：已有则原样返回）。
 * 返回 `null` 表示年级位推不出（0495 的 G1/G2）—— 需要教师在界面上手选后重试。
 */
export async function ensureRunShortCode(
  runId: string,
  title: string,
  paper: number,
  force = false,
  gradeOverride: Grade | null = null,
): Promise<string | null> {
  const { data: cur } = await supabase
    .from('grouper_runs')
    .select('mb_short_code, syllabus')
    .eq('id', runId)
    .single();
  const row = cur as { mb_short_code: string | null; syllabus: string | null } | null;
  const existing = row?.mb_short_code ?? null;
  if (existing && !force) return existing;
  const grade = gradeOverride ?? await gradeForRun(title, paper, row?.syllabus);
  // 0495：G1/G2 无法推断，交给教师手选。这里不写任何码，也不占号。
  if (!grade) return null;
  const taken = await listShortCodes();
  // force 时排除自己现用的码，避免查重把旧码算成冲突
  const code = pickShortCode(shortCodeBase(grade), taken.filter((c) => c !== existing));
  await setRunShortCode(runId, code);
  return code;
}

/** 已绑定的 ManageBac task（一条作业可绑多个班 → 多行；run_id 与 quiz_id 二选一） */
export interface MbTaskLinkRow {
  id: string;
  run_id: string | null;    // 试卷成绩侧
  quiz_id: string | null;   // 随堂测验 / 作业侧
  class_id: string;
  mb_class_id: string | null;
  mb_task_id: string;
  mb_task_name: string | null;
  bound_at: string | null;
}

export async function listMbTaskLinks(runId: string): Promise<MbTaskLinkRow[]> {
  const { data, error } = await supabase
    .from('mb_task_links')
    .select('*')
    .eq('run_id', runId)
    .order('bound_at');
  if (error) throw error;
  return (data ?? []) as MbTaskLinkRow[];
}

/** 某个测验 / 作业已绑定的 ManageBac task */
export async function listMbTaskLinksForQuiz(quizId: string): Promise<MbTaskLinkRow[]> {
  const { data, error } = await supabase
    .from('mb_task_links')
    .select('*')
    .eq('quiz_id', quizId)
    .order('bound_at');
  if (error) throw error;
  return (data ?? []) as MbTaskLinkRow[];
}

/**
 * 调 Worker 抓该班 task 列表并按短码精确匹配（**只读**，Worker 侧不写任何数据）。
 * 拿到唯一命中的 task 后，由前端再调 replaceMbTaskLink 落库。
 */
export interface MbTaskMatchResult {
  ok: boolean;
  target?: string;
  term?: string;
  taskCount?: number;
  tasks?: { id: string; name: string }[];
  match: { id: string; name: string } | null;
  matchCount?: number;
  reason?: string | null;
  error?: string;
  hint?: string;
  elapsedMs?: number;
}

export async function matchMbTask(mbClassId: string, code: string): Promise<MbTaskMatchResult> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token ?? '';
  if (!token) throw new Error('未登录');
  const res = await fetch(apiUrl('/app-api/mb/tasks'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ classId: mbClassId, code }),
  });
  const body = (await res.json()) as MbTaskMatchResult;
  if (!res.ok) {
    throw new Error([body.error, body.hint].filter(Boolean).join(' —— ') || `HTTP ${res.status}`);
  }
  return body;
}

/**
 * 读某个 task 的成绩册行（**只读**：学生名与当前分数），供差异预览用。
 * 一个字段都不会写；写分在后续步骤单独做。
 */
export interface MbMarksRow {
  name: string;    // ManageBac 显示名（取自学生链接 title 里管道符后的部分）
  alt: string;     // 该行学生列的完整文本（便于人工核对）
  score: string;   // 分数框当前值（空串表示没分）
  scoreBox: boolean;
}

export interface MbMarksResult {
  ok: boolean;
  target?: string;
  count?: number;
  rows?: MbMarksRow[];
  error?: string;
  hint?: string;
  elapsedMs?: number;
}

export async function fetchMbMarks(mbClassId: string, taskId: string): Promise<MbMarksResult> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token ?? '';
  if (!token) throw new Error('未登录');
  const res = await fetch(apiUrl('/app-api/mb/marks'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ classId: mbClassId, taskId }),
  });
  const body = (await res.json()) as MbMarksResult;
  if (!res.ok) {
    throw new Error([body.error, body.hint].filter(Boolean).join(' —— ') || `HTTP ${res.status}`);
  }
  return body;
}

/**
 * 写入分数到 ManageBac（**破坏性操作**）。
 * 只写分数框本身；写什么值由调用方决定——试卷成绩传折算分，测验/作业传原始分（教师 2026-09-16 定）。
 * 云端写完会回读校验，返回每行的 before → after 与是否确实落库（saved）。
 */
export interface MbWriteResult {
  ok: boolean;
  classId?: string;
  taskId?: string;
  rowCount?: number;
  verified?: {
      row: string;
      ok: boolean;
      reason?: string;
      before?: string;
      after?: string;
      want: string;
      actual: string;
      saved: boolean;
      /** 写入时每一步的实况：点击拿焦点 → 清空 → 逐字符键入 → Tab 失焦。失败时用于定位卡在哪一环 */
      steps?: string[];
    }[];
    error?: string;
    hint?: string;
    elapsedMs?: number;
    /** 写入时所在页面 —— 确认是「单 task 页」还是「学期综合成绩册」 */
    pageUrl?: string;
    /** 改完 DOM 时的值向量（诊断用，不代表已保存） */
    domVector?: string;
    /** 重载页面后读到的服务端值向量 —— 这才是真相 */
    serverVector?: string;
    /** 写入期间发往 ManageBac 的非 GET 请求（没发 ⇒ 提交机制不是失焦自动保存） */
    saveRequests?: string[];
    /** 上述请求的响应状态（4xx/5xx ⇒ 服务端拒绝） */
    saveResponses?: string[];
    /** 写入前 dump 的表单/按钮信息（判断该靠什么提交） */
    formInfo?: string;
    /** 写入后页面上可见的按钮（若有"保存"按钮 ⇒ 需要显式点击） */
    postWriteUi?: string[];
    /**
     * 云端**补写**过的行（空数组 = 第 1 遍就全部落库）。
     * 第 1 遍里"值进了 DOM、服务端却没存"的行（第一行最容易命中：页面脚本尚未就绪），
     * 在同一页重写无效（框架基线已被我们的值污染），所以重载后（基线=服务端值）再补写一遍。
     */
    secondPassRows?: string[];
    /** 写入期间往 ManageBac 发的写请求总数（0 = 页面一条都没发，异常信号） */
    saveRequestCount?: number;
  }

export async function writeMbMarks(
  mbClassId: string,
  taskId: string,
  updates: { row: string; score: string }[],
): Promise<MbWriteResult> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token ?? '';
  if (!token) throw new Error('未登录');
  const res = await fetch(apiUrl('/app-api/mb/write'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ classId: mbClassId, taskId, updates }),
  });
  const body = (await res.json()) as MbWriteResult;
  if (!res.ok) {
    throw new Error([body.error, body.hint].filter(Boolean).join(' —— ') || `HTTP ${res.status}`);
  }
  return body;
}

/**
 * 绑定：同一作业在同一班级只保留一条（先按 run|quiz + class_id 清旧行，再写新行）。
 * runId 与 quizId 二选一 —— 试卷成绩用 runId，随堂测验/作业用 quizId。
 */
export async function replaceMbTaskLink(input: {
  runId?: string;
  quizId?: string;
  classId: string;
  mbClassId: string | null;
  mbTaskId: string;
  mbTaskName: string;
}): Promise<void> {
  let del = supabase.from('mb_task_links').delete().eq('class_id', input.classId);
  del = input.runId ? del.eq('run_id', input.runId) : del.eq('quiz_id', input.quizId ?? '');
  const { error: delErr } = await del;
  if (delErr) throw delErr;

  const { data: auth } = await supabase.auth.getUser();
  const { error } = await supabase.from('mb_task_links').insert({
    run_id: input.runId ?? null,
    quiz_id: input.quizId ?? null,
    class_id: input.classId,
    mb_class_id: input.mbClassId,
    mb_task_id: input.mbTaskId,
    mb_task_name: input.mbTaskName,
    bound_by: auth?.user?.id ?? null,
  });
  if (error) throw error;
}

/** 解绑 */
export async function deleteMbTaskLink(id: string): Promise<void> {
  const { error } = await supabase.from('mb_task_links').delete().eq('id', id);
  if (error) throw error;
}

export interface MbRosterRow {
  email: string;
  mb_name: string;
}

export async function listMbRoster(classId: string): Promise<MbRosterRow[]> {
  const { data, error } = await supabase
    .from('mb_rosters')
    .select('email, mb_name')
    .eq('class_id', classId)
    .order('mb_name');
  if (error) throw error;
  return (data ?? []) as MbRosterRow[];
}

/** 各班名单条数（班级管理页一次拿全，避免 N 次查询） */
export async function countMbRosterByClass(): Promise<Record<string, number>> {
  const { data, error } = await supabase.from('mb_rosters').select('class_id');
  if (error) throw error;
  const out: Record<string, number> = {};
  for (const r of (data ?? []) as { class_id: string }[]) out[r.class_id] = (out[r.class_id] ?? 0) + 1;
  return out;
}

/** 整班替换名单（应用层保证唯一：先清空该班再整批写入） */
export async function replaceMbRoster(
  classId: string,
  rows: RosterEntry[],
  importedBy: string | null,
): Promise<number> {
  const { error: delErr } = await supabase.from('mb_rosters').delete().eq('class_id', classId);
  if (delErr) throw delErr;
  if (rows.length === 0) return 0;
  const payload = rows.map((r) => ({
    class_id: classId,
    email: r.email.toLowerCase(),
    mb_name: r.mbName,
    imported_by: importedBy,
  }));
  const { error } = await supabase.from('mb_rosters').insert(payload);
  if (error) throw error;
  return payload.length;
}

/**
 * 生成并落库测验 / 作业的短码（幂等：已有则原样返回）。
 * 年级位由 quizzes.syllabus + papers 推；推不出时用 gradeOverride（教师在界面上选）。
 * 返回 `null` 表示年级位推不出（0495 的 G1/G2）—— 必须由教师手选后重试。
 */
export async function ensureQuizShortCode(
  quizId: string,
  title: string,
  papers: string[] | null | undefined,
  gradeOverride?: Grade | null,
  force = false,
): Promise<string | null> {
  const { data: cur } = await supabase
    .from('quizzes')
    .select('mb_short_code, syllabus')
    .eq('id', quizId)
    .single();
  const row = cur as { mb_short_code: string | null; syllabus: string | null } | null;
  const existing = row?.mb_short_code ?? null;
  if (existing && !force) return existing;
  // 年级位：**优先读作业名**（教师会在名字里写 AS / A2，2026-09-15 明确），
  // 其次按记录上的 syllabus 与 papers 推；0495 一律推不出，等教师手选。
  const grade = gradeOverride ?? inferGrade(title, firstPaperNumber(papers), row?.syllabus);
  if (!grade) return null;
  const taken = await listShortCodes();
  // force 时排除自己现用的码，避免查重把旧码算成冲突
  const code = pickShortCode(shortCodeBase(grade), taken.filter((c) => c !== existing));
  const { error } = await supabase.from('quizzes').update({ mb_short_code: code }).eq('id', quizId);
  if (error) throw error;
  return code;
}

/**
 * 「不登 ManageBac 分」标记。
 * 用途：学生不在 ManageBac 名单里（如自学学生），置 true 后名单缺口提示与同步预览都会跳过她，
 * 不再当作"名单缺人"反复报警。
 */
export async function setStudentMbExempt(userId: string, exempt: boolean): Promise<void> {
  const { error } = await supabase.from('student_data').update({ mb_exempt: exempt }).eq('user_id', userId);
  if (error) throw error;
}

// ============================================================================
// ManageBac 登分快照（db-migration-mb-write-log.sql）
//
// 用途：判断「站内最终分变了之后，有没有重新登过分」。
// 没有这张表就只能每次实时抓 ManageBac 才知道，而抓一次消耗 CF 浏览器额度。
// ============================================================================

export interface MbWriteLogRow {
  id: number;
  quiz_id: string;
  class_id: string | null;
  mb_task_id: string;
  /** { "<user_id>": "<写入的分数>" }，只含实际写进去的行 */
  scores: Record<string, string>;
  source: 'auto' | 'manual';
  written_by: string | null;
  written_at: string;
}

/**
 * 记一行登分快照。
 *
 * ⚠ `scores` 必须**只含真正写成功的行** —— 调用方要自己过滤。
 *   把「写了但回读未确认」的行也记进来，会让「需重新登分」永远不出现。
 * ⚠ 键用 `user_id` 而非 ManageBac 显示名：显示名会因改名而错位。
 */
export async function logMbWrite(input: {
  quizId: string;
  classId: string | null;
  mbTaskId: string;
  scores: Record<string, string>;
  source: 'auto' | 'manual';
}): Promise<void> {
  const { data: auth } = await supabase.auth.getUser();
  const { error } = await supabase.from('mb_write_log').insert({
    quiz_id: input.quizId,
    class_id: input.classId,
    mb_task_id: input.mbTaskId,
    scores: input.scores,
    source: input.source,
    written_by: auth?.user?.id ?? null,
  });
  if (error) throw error;
}

/**
 * 取多份卷各自的**最新**登分快照（每卷一行，没有记录的卷不出现在结果里）。
 *
 * ⚠ 按 `written_at desc` 拉回后在前端取每卷第一条，而不是用 SQL 的 distinct on ——
 *   本库为 AnalyticDB / Greenplum 内核，对 DISTINCT ON 的支持不确定。
 */
export async function latestMbWriteLogs(quizIds: string[]): Promise<Record<string, MbWriteLogRow>> {
  if (quizIds.length === 0) return {};
  const out: Record<string, MbWriteLogRow> = {};
  const CHUNK = 100;
  for (let i = 0; i < quizIds.length; i += CHUNK) {
    const chunk = quizIds.slice(i, i + CHUNK);
    const { data, error } = await supabase
      .from('mb_write_log')
      .select('*')
      .in('quiz_id', chunk)
      .order('written_at', { ascending: false });
    if (error) throw error;
    for (const row of (data ?? []) as MbWriteLogRow[]) {
      // 已按 written_at 倒序 ⇒ 第一次见到的就是该卷最新的一条
      if (!out[row.quiz_id]) out[row.quiz_id] = row;
    }
  }
  return out;
}

// ============================================================================
// 「订正 / 加分卡 → 需重新登分」横幅（db-migration-score-alerts.sql）
//
// 与 mb_write_log 的区别：那张表要求教师先用过站内登分；教师用油猴手动粘贴时
// 永远是空的（2026-12-02 实测 0 行）。这里改成看学生侧事件 + 教师手动确认。
// ============================================================================

export interface ScoreAckRow {
  quiz_id: string;
  /** { "<user_id>": "c" | "b" | "cb" } */
  events: Record<string, string>;
  acked_by: string | null;
  acked_at: string;
}

/** 横幅判定只需这几个字段，不拉 answers（交卷记录会一年年增长）。 */
export interface ScoreAlertSubRow {
  quiz_id: string;
  user_id: string;
  name: string | null;
  status: string;
  score: number;
  grading: { bonus?: number; card_bonus?: number } | null;
  correction: { submitted_at?: string | null } | null;
  /** 「登分后交卷」判定要用：与本卷的登分水位线比先后。 */
  submitted_at: string | null;
}

/** 按卷取所有已交卷记录的精简字段（仅教师可读，RLS 与单卷查看一致）。 */
export async function listScoreAlertSubs(quizIds: string[]): Promise<ScoreAlertSubRow[]> {
  if (quizIds.length === 0) return [];
  const out: ScoreAlertSubRow[] = [];
  const CHUNK = 100;
  const PAGE = 500; // 服务端默认单次最多 1000 行；分页防止卷多时被静默截断
  for (let i = 0; i < quizIds.length; i += CHUNK) {
    const chunk = quizIds.slice(i, i + CHUNK);
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from('quiz_submissions')
        .select('quiz_id,user_id,name,status,score,grading,correction,submitted_at')
        .in('quiz_id', chunk)
        .eq('status', 'submitted')
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) throw error;
      const rows = (data ?? []) as ScoreAlertSubRow[];
      out.push(...rows);
      if (rows.length < PAGE) break;
    }
  }
  return out;
}

/** 加分卡使用流水（kind = bonus，ref = quiz id）；用于排序与首次上线的时间回看。 */
export async function listBonusCardUses(
  quizIds: string[],
): Promise<{ user_id: string; ref: string; created_at: string }[]> {
  if (quizIds.length === 0) return [];
  const out: { user_id: string; ref: string; created_at: string }[] = [];
  const CHUNK = 100;
  const PAGE = 500;
  for (let i = 0; i < quizIds.length; i += CHUNK) {
    const chunk = quizIds.slice(i, i + CHUNK);
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from('card_uses')
        .select('user_id,ref,created_at')
        .eq('kind', 'bonus')
        .in('ref', chunk)
        .order('id', { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) throw error;
      const rows = (data ?? []) as { user_id: string; ref: string; created_at: string }[];
      out.push(...rows);
      if (rows.length < PAGE) break;
    }
  }
  return out;
}

/** 每卷的「我已更新」确认记录（没有记录的卷不出现在结果里）。 */
export async function listScoreAcks(quizIds: string[]): Promise<Record<string, ScoreAckRow>> {
  if (quizIds.length === 0) return {};
  const out: Record<string, ScoreAckRow> = {};
  const CHUNK = 100;
  for (let i = 0; i < quizIds.length; i += CHUNK) {
    const chunk = quizIds.slice(i, i + CHUNK);
    const { data, error } = await supabase
      .from('mb_score_ack')
      .select('*')
      .in('quiz_id', chunk);
    if (error) throw error;
    for (const row of (data ?? []) as ScoreAckRow[]) out[row.quiz_id] = row;
  }
  return out;
}

/**
 * 教师点「我已更新」：把当下的签名快照写进确认表。
 *
 * ⚠ 语义是「ManageBac 现在与站内一致了」，所以 events 要覆盖该卷**所有**已发生事件
 *   的答卷（含加分为 0 的），否则日后重判抬高 bonus 时会误报。
 * ⚠ 若确认期间又有学生完成订正，它的签名不在这次快照里 ⇒ 刷新后仍会提醒，不会漏。
 */
export async function ackScoreAlerts(quizId: string, events: Record<string, string>): Promise<void> {
  const { data: auth } = await supabase.auth.getUser();
  const { error } = await supabase.from('mb_score_ack').upsert(
    {
      quiz_id: quizId,
      events,
      acked_by: auth?.user?.id ?? null,
      acked_at: new Date().toISOString(),
    },
    { onConflict: 'quiz_id' },
  );
  if (error) throw error;
}

// ============================================================================
// 「上次登分」时间戳（db-migration-score-entry-log.sql）
//
// 横幅要提醒「上次登分之后又有学生交卷」。判定只需要一个时间点，
// 但这三种登分路径原先都不留时间：
//   · 「本地脚本同步」= 纯复制到剪贴板（不写任何东西）；
//   · 站内「写入 ManageBac」= 写 mb_write_log，但那张表是分数快照，
//     不适用于复制路径，也不该被复制路径污染；
//   · 「我已手动登分」= 也写 mb_write_log。
// 所以单独一张极小的表，只记「谁、哪份卷、什么时候、用哪条路」。
// ============================================================================

export type ScoreEntrySource = 'copy' | 'online' | 'manual';

/**
 * 记一次「已把这份卷的分数拿去登分」。
 *
 * ⚠ 这是**时间水位线**，不是分数快照 —— 复制路径不保证教师随后真的粘进了
 *   ManageBac，所以这里只承诺「从这一刻起算的迟交值得提醒」。
 * ⚠ 失败不要阻断主流程：调用方应 try/catch 后仅提示，不能让登分本身失败。
 */
export async function logScoreEntry(
  quizId: string,
  source: ScoreEntrySource,
): Promise<void> {
  const { data: auth } = await supabase.auth.getUser();
  const { error } = await supabase.from('mb_score_entry').insert({
    quiz_id: quizId,
    source,
    entered_by: auth?.user?.id ?? null,
  });
  if (error) throw error;
}

/**
 * 取多份卷各自的**最新**登分时间（每卷一条，没有记录的卷不出现在结果里）。
 *
 * ⚠ 按 `entered_at desc` 拉回后在前端取每卷第一条，而不是 SQL 的 distinct on ——
 *   本库为 AnalyticDB / Greenplum 内核，对 DISTINCT ON 的支持不确定。
 */
export async function latestScoreEntries(
  quizIds: string[],
): Promise<Record<string, { entered_at: string | null }>> {
  if (quizIds.length === 0) return {};
  const out: Record<string, { entered_at: string | null }> = {};
  const CHUNK = 100;
  for (let i = 0; i < quizIds.length; i += CHUNK) {
    const chunk = quizIds.slice(i, i + CHUNK);
    const { data, error } = await supabase
      .from('mb_score_entry')
      .select('quiz_id,entered_at')
      .in('quiz_id', chunk)
      .order('entered_at', { ascending: false });
    if (error) throw error;
    for (const row of (data ?? []) as { quiz_id: string; entered_at: string | null }[]) {
      if (!out[row.quiz_id]) out[row.quiz_id] = { entered_at: row.entered_at };
    }
  }
  return out;
}

// ============================================================================
// 每周练习推荐（practice_recommendations，见 db-migration-practice-rec.sql）
// ============================================================================

/** 学生所属班级（决定「默认练习范围」与「本周推荐」按哪个班查） */
export interface StudentClassRow {
  id: string;
  name: string;
  syllabus: string | null;
}

/** 查学生所属班级；未分班 / 班级已被删返回 null。走两步查询（同 pullStudentSyllabus，不用内联关联） */
export async function pullStudentClass(userId: string): Promise<StudentClassRow | null> {
  try {
    const { data: row } = await supabase
      .from('student_data')
      .select('class_id')
      .eq('user_id', userId)
      .maybeSingle();
    const classId = (row as { class_id: string | null } | null)?.class_id ?? null;
    if (!classId) return null;
    const { data: cls } = await supabase
      .from('classes')
      .select('id, name, syllabus')
      .eq('id', classId)
      .maybeSingle();
    return (cls as StudentClassRow | null) ?? null;
  } catch {
    return null;
  }
}

export interface PracticeRecRow {
  id: string;
  class_id: string;
  week_start: string;
  units: RecUnit[];
  teacher_name: string | null;
  created_by: string | null;
  updated_at: string;
}

const REC_COLS = 'id, class_id, week_start, units, teacher_name, created_by, updated_at';

function toRecRow(raw: unknown): PracticeRecRow | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!r.id || !r.class_id) return null;
  return {
    id: String(r.id),
    class_id: String(r.class_id),
    week_start: String(r.week_start ?? '').slice(0, 10),
    units: normalizeRecUnits(r.units),
    teacher_name: (r.teacher_name as string | null) ?? null,
    created_by: (r.created_by as string | null) ?? null,
    updated_at: String(r.updated_at ?? ''),
  };
}

/** 某班某周的推荐（没有返回 null）。同班同周理论上只有一行；多行时取最近更新的一行。 */
export async function getClassRec(classId: string, weekStart: string): Promise<PracticeRecRow | null> {
  if (!classId) return null;
  const { data, error } = await supabase
    .from('practice_recommendations')
    .select(REC_COLS)
    .eq('class_id', classId)
    .eq('week_start', weekStart)
    .order('updated_at', { ascending: false })
    .limit(1);
  if (error) throw error;
  return toRecRow(((data ?? []) as unknown[])[0]);
}

/** 某周全部推荐（教师端：按自己任教的班在本地过滤） */
export async function listRecsForWeek(weekStart: string): Promise<PracticeRecRow[]> {
  const { data, error } = await supabase
    .from('practice_recommendations')
    .select(REC_COLS)
    .eq('week_start', weekStart)
    .order('updated_at', { ascending: false });
  if (error) throw error;
  return ((data ?? []) as unknown[]).map(toRecRow).filter((r): r is PracticeRecRow => !!r);
}

/**
 * 发布 / 更新某班某周的推荐。
 * 唯一性由应用层保证（本库不做 on conflict upsert）：先查该班该周是否已有行，有则 update、无则 insert。
 */
export async function publishClassRec(
  classId: string,
  weekStart: string,
  units: RecUnit[],
  teacherId: string | null,
  teacherName: string,
): Promise<PracticeRecRow> {
  const now = new Date().toISOString();
  const existing = await getClassRec(classId, weekStart);
  if (existing) {
    const { data, error } = await supabase
      .from('practice_recommendations')
      .update({ units, teacher_name: teacherName, updated_at: now })
      .eq('id', existing.id)
      .select(REC_COLS);
    if (error) throw error;
    const row = toRecRow(((data ?? []) as unknown[])[0]);
    if (!row) throw new Error('保存推荐失败：未返回记录');
    return row;
  }
  const { data, error } = await supabase
    .from('practice_recommendations')
    .insert({
      class_id: classId,
      week_start: weekStart,
      units,
      teacher_name: teacherName,
      created_by: teacherId,
      updated_at: now,
    })
    .select(REC_COLS);
  if (error) throw error;
  const row = toRecRow(((data ?? []) as unknown[])[0]);
  if (!row) throw new Error('发布推荐失败：未返回记录');
  return row;
}

/** 撤回（删除）某条推荐 */
export async function withdrawClassRec(id: string): Promise<void> {
  const { error } = await supabase.from('practice_recommendations').delete().eq('id', id);
  if (error) throw error;
}

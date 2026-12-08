/**
 * 「学生订正 / 用加分卡 / 登分后又交卷（迟交）之后，教师需要重新登分」的判定
 * —— **纯计算，不依赖网络**。
 *
 * 与 `mbStale.ts` 的分工：
 *   · `mbStale.ts` 需要一份「上次登分快照」（`mb_write_log`）才成立；教师若一直用
 *     油猴 / 手动粘贴登分，那张表是空的 ⇒ 那个提示永远不会出现（2026-12-02 实测：0 行）。
 *   · 本模块不看分数快照，只看**学生侧发生的事件**：
 *       ① 订正完成（`correction`）
 *       ② 加分卡使用（`grading.card_bonus` 键存在）
 *       ③ 在教师上一次登分之后才交卷（2026-12-08 新增，教师明确提出）
 *
 * 为什么① ② 用「签名」而不是「分数是否变了」：
 *   · 重判会改 `score` / `bonus`，教师明确说重判不用提醒。签名只看
 *     「有没有订正」「有没有用过卡」，重判不改变这两件事 ⇒ 不会误报。
 *   · 签名变化是**追加式**的（'c' → 'cb'），天然对应「又发生了一件需要登分的事」。
 *
 * 为什么③ 用「水位线」而不是签名：
 *   · 交卷这件事没有可追加的签名可记（答卷行本来就存在了）。
 *   · 教师关心的是「我上次登分之后，有没有人补上来」。所以只需要一个时间点：
 *     水位线 = max(该卷最近一次登分时间, 该卷「我已更新」的确认时间)。
 *     学生的 `submitted_at` 晚于水位线 ⇒ 教师当时登的分里不可能有他 ⇒ 必须提醒。
 *   · 之所以把「我已更新」也算进水位线：教师点它就是宣称「ManageBac 到这一刻是对的」，
 *     两个来源都单调前进，任一处前进都会消掉旧的提醒，不会出现「刚登完又被提醒」。
 *   · 没有水位线（从未登分过）时**不提醒**：没有基线就无从判断「谁是新补的」，
 *     否则一上线就把历史上所有迟交都堆出来。
 *
 * 首版没有 ack 记录（功能刚上线）时，只回看 `SCORE_ALERT_EPOCH` 之后的事件，
 * 更早的订正视为当时已处理 —— 否则一上线就会把 9 月的十来份作业全堆出来。
 */

/** 没有 ack 记录时的回溯起点。只影响「从未确认过」的卷；一旦确认过就只看签名。 */
export const SCORE_ALERT_EPOCH = '2026-11-01T00:00:00.000Z';

export interface ScoreAlertSub {
  quiz_id: string;
  user_id: string;
  name: string | null;
  /** 缺省视为已交卷（调用方通常已按 submitted 过滤） */
  status?: string;
  grading?: { bonus?: number; card_bonus?: number } | null;
  correction?: { submitted_at?: string | null } | null;
  /** 交卷时间。用于判定「是否在教师上次登分之后才交」。 */
  submitted_at?: string | null;
}

export interface ScoreAlertAck {
  quiz_id: string;
  /** { "<user_id>": "c" | "b" | "cb" } —— 教师点「我已更新」时的签名快照 */
  events?: Record<string, string> | null;
  acked_at?: string | null;
}

/** 教师上一次为某卷登分的时间（`mb_score_entry` 表；每卷取最新一条）。 */
export interface ScoreAlertEntry {
  entered_at?: string | null;
}

export interface ScoreAlertCardUse {
  user_id: string;
  /** 加分卡的 ref = 答卷所属 quiz id */
  ref: string;
  created_at: string;
}

export interface ScoreAlertQuiz {
  id: string;
  title: string;
  created_at: string;
}

export interface ScoreAlertsInput {
  quizzes: ScoreAlertQuiz[];
  subs: ScoreAlertSub[];
  /** quiz_id -> ack 行 */
  acks: Record<string, ScoreAlertAck>;
  cardUses: ScoreAlertCardUse[];
  /** quiz_id -> 最近一次登分时间（`mb_score_entry`） */
  entries?: Record<string, ScoreAlertEntry | undefined>;
  staffIds?: Set<string>;
  epoch?: string;
}

export interface ScoreAlertItem {
  quizId: string;
  title: string;
  /** 需要重新登分的学生数（订正 / 用卡 / 登分后交卷，按人去重） */
  count: number;
  /** 其中「完成了订正」的人数（同一人可能多类都占） */
  correctionCount: number;
  /** 其中「使用了加分卡」的人数 */
  cardCount: number;
  /** 其中「在你上次登分之后才交卷（迟交）」的人数 */
  lateCount: number;
  names: string[];
  /** 这些待确认事件里最晚的一次（排序用）；null = 无法确定 */
  lastEventAt: string | null;
  /** 该卷全部「已发生事件」的签名快照 —— 点「我已更新」时原样写入 ack */
  events: Record<string, string>;
  /** 待确认学生的 user_id（排查用） */
  userIds: string[];
}

/** 该答卷的「事件签名」：c = 完成过订正，b = 用过加分卡；都没发生返回 null。 */
export function eventSignature(sub: Pick<ScoreAlertSub, 'grading' | 'correction'>): string | null {
  const corr = sub.correction != null ? 'c' : '';
  // ⚠ 加分卡的判据是**键存在**（可能为 0），与 use_bonus_card() 一致
  const card = sub.grading != null && 'card_bonus' in sub.grading ? 'b' : '';
  return corr + card || null;
}

/** 这次事件是否真的抬高了最终分（加分额为 0 时不必重新登分）。 */
export function hasScoreGain(sub: Pick<ScoreAlertSub, 'grading'>): boolean {
  const bonus = Number(sub.grading?.bonus ?? 0);
  const card = Number(sub.grading?.card_bonus ?? 0);
  return bonus > 0 || card > 0;
}

function parseMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : null;
}

/** 事件发生时间（毫秒）：订正完成时间与用卡时间取较晚的一个；都不可用返回 null。 */
function eventTimeMs(
  sub: ScoreAlertSub,
  cardAt: Map<string, string>,
  lateAt: number | null,
): number | null {
  let best = 0;
  const correctionAt = sub.correction?.submitted_at;
  if (correctionAt) {
    const t = Date.parse(correctionAt);
    if (Number.isFinite(t)) best = Math.max(best, t);
  }
  const cardAtRaw = cardAt.get(`${sub.quiz_id}|${sub.user_id}`);
  if (cardAtRaw) {
    const t = Date.parse(cardAtRaw);
    if (Number.isFinite(t)) best = Math.max(best, t);
  }
  if (lateAt != null) best = Math.max(best, lateAt);
  return best > 0 ? best : null;
}

/**
 * 「登分水位线」：该卷最近一次登分时间（`mb_score_entry`）与「我已更新」确认时间的较晚者。
 * null = 从未登分 / 从未确认 ⇒ 没有基线，不做「登分后交卷」的提醒。
 */
export function scoreEntryWatermarkMs(input: {
  ack?: ScoreAlertAck | null;
  entry?: ScoreAlertEntry | null;
}): number | null {
  const a = parseMs(input.entry?.entered_at);
  const b = parseMs(input.ack?.acked_at);
  if (a == null && b == null) return null;
  return Math.max(a ?? 0, b ?? 0);
}

/**
 * 按卷汇总「需要教师更新分数」的提醒，最新事件在前。
 *
 * 规则：
 *   · 只统计已交卷、非教职工的答卷；
 *   · 订正 / 加分卡：有 ack 行时签名与 ack 记录不同 ⇒ 待确认（重判不改签名，不会误报）；
 *     无 ack 行时只算 `epoch` 之后发生的；
 *   · 登分后交卷：`submitted_at` 晚于水位线 ⇒ 待确认（不看 ack 签名，水位线统一处理）。
 */
export function buildScoreAlerts(input: ScoreAlertsInput): ScoreAlertItem[] {
  const staff = input.staffIds ?? new Set<string>();
  const epochMs = Date.parse(input.epoch ?? SCORE_ALERT_EPOCH);
  const entries = input.entries ?? {};

  // ref (quiz id) + user_id -> 最近一次用卡时间
  const cardAt = new Map<string, string>();
  for (const use of input.cardUses) {
    const key = `${use.ref}|${use.user_id}`;
    const prev = cardAt.get(key);
    if (!prev || use.created_at > prev) cardAt.set(key, use.created_at);
  }

  const subsByQuiz = new Map<string, ScoreAlertSub[]>();
  for (const sub of input.subs) {
    if (sub.status && sub.status !== 'submitted') continue;
    if (staff.has(sub.user_id)) continue;
    const arr = subsByQuiz.get(sub.quiz_id);
    if (arr) arr.push(sub); else subsByQuiz.set(sub.quiz_id, [sub]);
  }

  const out: ScoreAlertItem[] = [];
  for (const quiz of input.quizzes) {
    const subs = subsByQuiz.get(quiz.id);
    if (!subs || subs.length === 0) continue;
    const ack = input.acks[quiz.id];
    const watermark = scoreEntryWatermarkMs({ ack, entry: entries[quiz.id] });

    const events: Record<string, string> = {};
    // 按人去重：同一个学生可能既订正过、又在登分后才交卷（重交一份），只算一次
    const pendingByUser = new Map<string, { sub: ScoreAlertSub; corr: boolean; card: boolean; late: boolean; timeMs: number }>();

    for (const sub of subs) {
      const sig = eventSignature(sub);
      // 所有发生过事件的人都记进快照（包括加分为 0 的），
      // 这样日后重判把 bonus 从 0 抬起来时不会误报。
      if (sig) events[sub.user_id] = sig;

      const corr = (sig ?? '').includes('c');
      const card = (sig ?? '').includes('b');
      const subMs = parseMs(sub.submitted_at);
      // 晚于水位线即视为迟交。教师 2026-12-08：「晚于登分时间 99.99% 是迟交，
      // 因为我不会早于 deadline 去登分」⇒ 不必再比对 due_at。
      const late = subMs != null && watermark != null && subMs > watermark;

      // 订正 / 用卡：必须真的抬高了分数，且尚未被确认
      let pendingChange = false;
      if (sig && hasScoreGain(sub)) {
        if (ack) pendingChange = ((ack.events ?? {})[sub.user_id] ?? null) !== sig;
        else {
          const t = eventTimeMs(sub, cardAt, null);
          pendingChange = t != null && t >= epochMs;
        }
      }
      if (!pendingChange && !late) continue;

      const prev = pendingByUser.get(sub.user_id);
      const timeMs = eventTimeMs(sub, cardAt, late ? subMs : null) ?? 0;
      if (prev) {
        prev.corr = prev.corr || (pendingChange && corr);
        prev.card = prev.card || (pendingChange && card);
        prev.late = prev.late || late;
        prev.timeMs = Math.max(prev.timeMs, timeMs);
        // 保留较晚提交的那份，名字/时间都以它为准
        if ((parseMs(prev.sub.submitted_at) ?? 0) < (subMs ?? 0)) prev.sub = sub;
      } else {
        pendingByUser.set(sub.user_id, {
          sub,
          corr: pendingChange && corr,
          card: pendingChange && card,
          late,
          timeMs,
        });
      }
    }

    if (pendingByUser.size === 0) continue;

    const rows = [...pendingByUser.values()];
    const names: string[] = [];
    for (const r of rows) {
      const n = r.sub.name?.trim();
      if (n && !names.includes(n)) names.push(n);
    }
    const maxMs = rows.reduce((acc, r) => Math.max(acc, r.timeMs), 0);

    out.push({
      quizId: quiz.id,
      title: quiz.title,
      count: rows.length,
      correctionCount: rows.filter((r) => r.corr).length,
      cardCount: rows.filter((r) => r.card).length,
      lateCount: rows.filter((r) => r.late).length,
      names,
      lastEventAt: maxMs > 0
        ? new Date(maxMs).toISOString()
        : (ack?.acked_at ?? entries[quiz.id]?.entered_at ?? null),
      events,
      userIds: rows.map((r) => r.sub.user_id),
    });
  }

  // 最新事件在前：教师今天刚发生的订正应当先看到；没有时间的用卷的创建时间兜底。
  const createdById = new Map(input.quizzes.map((q) => [q.id, q.created_at]));
  out.sort((a, b) => {
    const ta = a.lastEventAt ? Date.parse(a.lastEventAt) : NaN;
    const tb = b.lastEventAt ? Date.parse(b.lastEventAt) : NaN;
    const va = Number.isFinite(ta) ? ta : Date.parse(createdById.get(a.quizId) ?? '') || 0;
    const vb = Number.isFinite(tb) ? tb : Date.parse(createdById.get(b.quizId) ?? '') || 0;
    return vb - va;
  });
  return out;
}

/** 横幅主文案（一次只说一卷）。 */
export function scoreAlertText(item: ScoreAlertItem): string {
  const head = `「${item.title}」有 ${item.count} 名学生`;
  // 按人去重后 count 已经包含两类人，所以文案只描述**原因**，不再叠加两个数字。
  const hasChange = item.correctionCount > 0 || item.cardCount > 0;
  const hasLate = item.lateCount > 0;

  if (hasLate && hasChange) {
    return `${head}在你上次登分后交卷，或完成了订正 / 使用加分卡，需更新分数`;
  }
  if (hasLate) {
    return `${head}在你上次登分后才交卷（迟交），需更新分数`;
  }
  if (item.correctionCount > 0 && item.cardCount > 0) {
    return `${head}完成了订正或使用了加分卡，需更新分数`;
  }
  if (item.cardCount > 0 && item.correctionCount === 0) {
    return `${head}使用了加分卡，需更新分数`;
  }
  return `${head}完成了订正，需更新分数`;
}

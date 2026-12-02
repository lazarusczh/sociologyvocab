/**
 * 「学生订正 / 用加分卡之后，教师需要重新登分」的判定 —— **纯计算，不依赖网络**。
 *
 * 与 `mbStale.ts` 的分工：
 *   · `mbStale.ts` 需要一份「上次登分快照」（`mb_write_log`）才成立；教师若一直用
 *     油猴 / 手动粘贴登分，这张表是空的 ⇒ 那个提示永远不会出现（2026-12-02 实测：0 行）。
 *   · 本模块不看登分快照，只看**学生侧发生的事件**：订正完成（`correction`）与
 *     加分卡使用（`grading.card_bonus` 键存在）。教师点「我已更新」后把当时的
 *     事件签名存进 `mb_score_ack`，之后只有**签名变化**的答卷才再次提醒。
 *
 * 为什么用「签名」而不是「分数是否变了」：
 *   · 重判会改 `score` / `bonus`，教师明确说重判不用提醒。签名只看
 *     「有没有订正」「有没有用过卡」，重判不改变这两件事 ⇒ 不会误报。
 *   · 签名变化是**追加式**的（'c' → 'cb'），天然对应「又发生了一件需要登分的事」。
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
}

export interface ScoreAlertAck {
  quiz_id: string;
  /** { "<user_id>": "c" | "b" | "cb" } —— 教师点「我已更新」时的签名快照 */
  events?: Record<string, string> | null;
  acked_at?: string | null;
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
  staffIds?: Set<string>;
  epoch?: string;
}

export interface ScoreAlertItem {
  quizId: string;
  title: string;
  /** 需要重新登分的学生数 */
  count: number;
  /** 其中「完成了订正」的人数（同一人可能两类都占） */
  correctionCount: number;
  /** 其中「使用了加分卡」的人数 */
  cardCount: number;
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

/** 事件发生时间（毫秒）：订正完成时间与用卡时间取较晚的一个；都不可用返回 null。 */
function eventTimeMs(
  sub: ScoreAlertSub,
  cardAt: Map<string, string>,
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
  return best > 0 ? best : null;
}

/**
 * 按卷汇总「需要教师更新分数」的提醒，最新事件在前。
 *
 * 规则：
 *   · 只统计已交卷、非教职工、且 `hasScoreGain` 的答卷；
 *   · 有 ack 行：签名与 ack 里记录的不同 ⇒ 待确认（重判不改签名，所以不会因重判出现）；
 *   · 无 ack 行（功能刚上线）：只统计 `epoch` 之后发生的事件，更早的视为已处理。
 */
export function buildScoreAlerts(input: ScoreAlertsInput): ScoreAlertItem[] {
  const staff = input.staffIds ?? new Set<string>();
  const epochMs = Date.parse(input.epoch ?? SCORE_ALERT_EPOCH);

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
    const events: Record<string, string> = {};
    const pending: ScoreAlertSub[] = [];
    const pendingTimes: number[] = [];

    for (const sub of subs) {
      const sig = eventSignature(sub);
      if (!sig) continue;
      // 所有发生过事件的人都记进快照（包括加分为 0 的），
      // 这样日后重判把 bonus 从 0 抬起来时不会误报。
      events[sub.user_id] = sig;
      if (!hasScoreGain(sub)) continue;

      if (ack) {
        if ((ack.events ?? {})[sub.user_id] === sig) continue;
      } else {
        const t = eventTimeMs(sub, cardAt);
        if (t == null || !(t >= epochMs)) continue;
      }
      pending.push(sub);
      const t = eventTimeMs(sub, cardAt);
      if (t != null && !pendingTimes.includes(t)) pendingTimes.push(t);
    }

    if (pending.length === 0) continue;

    const names: string[] = [];
    for (const sub of pending) {
      const n = sub.name?.trim();
      if (n && !names.includes(n)) names.push(n);
    }
    const correctionCount = pending.filter((s) => (eventSignature(s) ?? '').includes('c')).length;
    const cardCount = pending.filter((s) => (eventSignature(s) ?? '').includes('b')).length;
    const lastMs = pendingTimes.length > 0 ? Math.max(...pendingTimes) : null;

    out.push({
      quizId: quiz.id,
      title: quiz.title,
      count: pending.length,
      correctionCount,
      cardCount,
      names,
      lastEventAt: lastMs != null ? new Date(lastMs).toISOString() : (ack?.acked_at ?? null),
      events,
      userIds: pending.map((s) => s.user_id),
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
  if (item.correctionCount > 0 && item.cardCount > 0) {
    return `${head}完成了订正或使用了加分卡，需更新分数`;
  }
  if (item.cardCount > 0 && item.correctionCount === 0) {
    return `${head}使用了加分卡，需更新分数`;
  }
  return `${head}完成了订正，需更新分数`;
}

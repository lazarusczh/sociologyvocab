// 课堂同题竞速（属于「课堂活动」里的第三种实时活动）：类型 + CD RPC 包装 + 错误文案
//
// 服务端（db-migration-class-duel.sql）：
//   · 一个课堂活动 = 一条 live_sessions(kind = 'classduel') + 一条 class_duels
//   · 每轮每场对阵各生成一场普通 duel（复用 duel_* 的答题/计时/揭晓）
//   · 快照永远是服务端按调用者视角算好的；客户端不做排名/晋级计算
//   · 推进靠轮询 cd_sync（懒推进：到点开题 → 各场 duel_tick → 结算本轮）

import { supabase } from './supabase';
import type { Scope } from './scope';
import type { DuelKind, DuelOption } from './duel';
import type { SyllabusId } from './syllabus';

export type ClassDuelFormat = 'swiss' | 'roundrobin' | 'knockout';
export type ClassDuelStatus = 'lobby' | 'running' | 'round_over' | 'finished';
export type ClassDuelMatchState = 'bye' | 'done' | 'tiebreak' | 'playing' | 'pending';

export const CLASS_DUEL_FORMAT_LABEL: Record<ClassDuelFormat, string> = {
  swiss: '瑞士轮',
  roundrobin: '单循环',
  knockout: '淘汰赛',
};

export const CLASS_DUEL_FORMAT_HINT: Record<ClassDuelFormat, string> = {
  swiss: '每人每轮一场，同分相遇；轮数自定（1–5 轮），适合大多数班级。',
  roundrobin: '每两人都交手一次，人人有得玩、场次最多；最终积分定名次。',
  knockout: '一对一淘汰，输一场即出局，最多 8 人；轮空直接晋级。',
};

export interface ClassDuelRosterEntry {
  user_id: string;
  name: string;
}

export interface ClassDuelStanding {
  rank: number;
  user_id: string;
  name: string;
  points: number;
  correct_total: number;
  correct_time_ms: number;
  alive: boolean;
  bye_count: number;
  seed: number;
  status: string;
  removed: boolean;
}

export interface ClassDuelMatch {
  round_no: number;
  match_no: number;
  a: string | null;
  b: string | null;
  a_name: string | null;
  b_name: string | null;
  state: ClassDuelMatchState;
  duel_id: string | null;
  score_a: number;
  score_b: number;
  result: 'a' | 'b' | 'draw' | 'bye' | null;
  points_a: number | null;
  points_b: number | null;
  finished: boolean;
}

export interface ClassDuelPool {
  ok: boolean;
  need_choice: number;
  need_dict: number;
  have_choice: number;
  have_dict: number;
  enough_summary: boolean;
}

export interface ClassDuelReviewRound {
  round_no: number;
  kind: DuelKind;
  prompt_label: string;
  prompt_text: string;
  options: DuelOption[] | null;
  correct_key: string | null;
  correct_text: string;
  a_correct: boolean;
  b_correct: boolean;
  a_answer: string | null;
  b_answer: string | null;
}

export interface ClassDuelReviewSet {
  match_no: number;
  a_name: string | null;
  b_name: string | null;
  rounds: ClassDuelReviewRound[];
}

export interface ClassDuelReview {
  round_no: number;
  sets: ClassDuelReviewSet[];
}

export interface ClassDuelMe {
  user_id: string | null;
  is_player: boolean;
  name: string | null;
  alive: boolean;
  removed: boolean;
  points: number;
  correct_total: number;
  correct_time_ms: number;
  rank: number | null;
  duel_id: string | null;
}

export interface ClassDuelSnapshot {
  server_now: string;
  id: string;
  live_session_id: string;
  host_id: string;
  is_host: boolean;
  status: ClassDuelStatus;
  format: ClassDuelFormat;
  same_set: boolean;
  syllabus: SyllabusId | string;
  scope: Scope;
  rounds_total: number | null;
  current_round: number;
  round_opens_at: string | null;
  joined_count: number;
  total_players: number;
  active_players: number;
  rev: number;
  roster: ClassDuelRosterEntry[];
  pool: ClassDuelPool;
  matches: ClassDuelMatch[];
  standings: ClassDuelStanding[];
  me: ClassDuelMe;
  advanced: string[];
  eliminated: string[];
  review: ClassDuelReview | null;
}

// ---------------------------------------------------------------------------
// RPC 包装
// ---------------------------------------------------------------------------

async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.rpc(fn, args);
  if (error) throw error;
  return data as T;
}

export async function createClassDuel(params: {
  title: string;
  format: ClassDuelFormat;
  syllabus: SyllabusId;
  scope: Scope;
  rounds: number;
  sameSet: boolean;
}): Promise<ClassDuelSnapshot> {
  return rpc<ClassDuelSnapshot>('cd_create', {
    p_title: params.title,
    p_format: params.format,
    p_syllabus: params.syllabus,
    p_scope: params.scope,
    p_rounds: params.rounds,
    p_same_set: params.sameSet,
  });
}

export async function configureClassDuel(
  id: string,
  patch: { format?: ClassDuelFormat; rounds?: number; sameSet?: boolean },
): Promise<{ format: ClassDuelFormat; rounds_total: number; same_set: boolean }> {
  const args: Record<string, unknown> = { p_class_duel_id: id };
  if (patch.format !== undefined) args.p_format = patch.format;
  if (patch.rounds !== undefined) args.p_rounds = patch.rounds;
  if (patch.sameSet !== undefined) args.p_same_set = patch.sameSet;
  return rpc('cd_configure', args);
}

export async function startClassDuel(id: string): Promise<ClassDuelSnapshot> {
  return rpc<ClassDuelSnapshot>('cd_start', { p_class_duel_id: id });
}

export async function nextClassDuelRound(id: string): Promise<ClassDuelSnapshot> {
  return rpc<ClassDuelSnapshot>('cd_next_round', { p_class_duel_id: id });
}

export async function syncClassDuel(id: string): Promise<ClassDuelSnapshot> {
  return rpc<ClassDuelSnapshot>('cd_sync', { p_class_duel_id: id });
}

export async function removeClassDuelPlayer(id: string, userId: string): Promise<ClassDuelSnapshot> {
  return rpc<ClassDuelSnapshot>('cd_remove_player', { p_class_duel_id: id, p_user_id: userId });
}

export async function endClassDuel(id: string): Promise<ClassDuelSnapshot> {
  return rpc<ClassDuelSnapshot>('cd_end', { p_class_duel_id: id });
}

/** 按直播间找课堂赛 id（RLS 允许已登录用户读 class_duels） */
export async function findClassDuelId(liveSessionId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('class_duels')
    .select('id')
    .eq('live_session_id', liveSessionId)
    .maybeSingle();
  if (error) throw error;
  return (data as { id: string } | null)?.id ?? null;
}

// ---------------------------------------------------------------------------
// 文案 / 小工具
// ---------------------------------------------------------------------------

export function cdErrorCode(e: unknown): string {
  const err = e as { message?: string; code?: string } | null;
  return String(err?.message ?? err?.code ?? e ?? '');
}

const CD_ERROR_TEXT: Record<string, string> = {
  not_authenticated: '请先登录。',
  not_teacher: '只有教师可以创建/管理课堂竞速。',
  bad_format: '形式不支持，请刷新后重试。',
  bad_rounds: '轮数不合法（瑞士轮 1–5 轮）。',
  bad_syllabus: '大纲不支持。',
  cd_not_found: '课堂竞速不存在（可能已结束）。',
  not_host: '只有发起教师可以操作。',
  cd_bad_state: '当前状态不能执行这个操作（可能已被其他操作改变）。',
  live_closed: '课堂活动已关闭。',
  need_more_players: '至少需要 2 名已加入的学生才能开赛。',
  too_many_players: '淘汰赛最多 8 人：请改用瑞士轮或单循环，或减少参与人数。',
  pool_insufficient: '当前出题范围可用术语不足，请扩大范围或减少轮数。',
};

export function cdErrorText(e: unknown): string {
  const raw = cdErrorCode(e);
  if (CD_ERROR_TEXT[raw]) return CD_ERROR_TEXT[raw];
  for (const key of Object.keys(CD_ERROR_TEXT)) {
    if (raw.includes(key)) return CD_ERROR_TEXT[key];
  }
  return raw || '操作失败，请重试。';
}

/** 与服务端 cd_rounds_for 同口径的「预计轮数」（仅用于候场提示；以服务端快照为准） */
export function estimateRounds(format: ClassDuelFormat, n: number, swissRounds: number): number {
  if (n < 2) return 0;
  if (format === 'swiss') return Math.max(1, Math.min(5, swissRounds || 3));
  if (format === 'knockout') return Math.ceil(Math.log(n) / Math.log(2));
  return n % 2 === 0 ? n - 1 : n;
}

export function matchStateLabel(m: ClassDuelMatch, status: ClassDuelStatus): string {
  if (m.state === 'bye') return '轮空（本轮直接得 1 分）';
  if (m.state === 'done') return '已结束';
  if (m.state === 'tiebreak') return '同分加赛';
  if (m.state === 'playing') {
    if (status === 'running') return '进行中';
    return '本场已答完';
  }
  return '待开始';
}

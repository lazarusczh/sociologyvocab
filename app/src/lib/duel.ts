// 同题竞速房（双人实时 PK）：类型 + Supabase RPC 包装 + Realtime 信号 + 错误文案
//
// 口径见《同题竞速房方案.md》第 6/7 节。
//   · 快照永远是服务端按「调用者视角」算好的（my_* / opp_* / you / opponent），客户端不做分数计算。
//   · 正确答案、对手答案、对错只在 `result` 里出现，且只有 `state = 'revealed'` 后服务端才会给。
//   · 正确性不依赖 Realtime：调用方每秒 `duel_sync`；Realtime 只当作「有人动了，立刻 sync 一次」的信号。
//   · 所有 RPC 都在数据库里校验身份与状态；这里只做数据搬运，不重复业务判断。

import { supabase } from './supabase';
import type { Scope } from './scope';
import type { SyllabusId } from './syllabus';

// ---------------------------------------------------------------------------
// 类型（与服务端 duel_build_snapshot / duel_round_view / duel_pool_preview 对应）
// ---------------------------------------------------------------------------

export interface DuelOption {
  k: string; // 'A'..'D'
  t: string;
}

export interface DuelPrompt {
  /** '中文' | '释义' | '术语' —— 直接展示，前面加「看」之类由 UI 决定 */
  label: string;
  text: string;
}

export interface DuelRoundPlayer {
  answer: string | null;
  is_correct: boolean | null;
  elapsed_ms: number | null;
  answered_at: string | null;
}

export interface DuelRoundResult {
  correct_option_key: string | null;
  correct_text: string;
  players: { you: DuelRoundPlayer; opponent: DuelRoundPlayer };
  reveal_ends_at: string | null;
}

export type DuelRoundState = 'pending' | 'open' | 'revealed';
export type DuelKind = 'choice' | 'spell';

export interface DuelRound {
  round_no: number;
  kind: DuelKind;
  state: DuelRoundState;
  prompt: DuelPrompt;
  options: DuelOption[] | null;
  duration_ms: number;
  started_at: string;
  deadline_at: string;
  my_submitted: boolean;
  opponent_submitted: boolean;
  result: DuelRoundResult | null;
}

export type DuelSeat = 'host' | 'guest';
export type DuelStatus = 'waiting' | 'playing' | 'finished' | 'cancelled';
export type DuelWinner = 'host' | 'guest' | 'draw' | null;
export type DuelFinishReason = 'rounds' | 'forfeit' | null;

export interface DuelInfo {
  id: string;
  code: string;
  status: DuelStatus;
  syllabus: SyllabusId;
  scope: Scope;
  my_seat: DuelSeat;
  opponent_joined: boolean;
  host_ready: boolean;
  guest_ready: boolean;
  my_score: number;
  opp_score: number;
  my_time_ms: number;
  opp_time_ms: number;
  current_round: number;
  winner: DuelWinner;
  finish_reason: DuelFinishReason;
  expired: boolean;
  rev: number;
  expires_at: string;
}

export interface DuelXpAward {
  /** 按本局答对数应得的 XP（未受每日上限影响） */
  raw: number;
  /** 实际写入 xp_events 的 XP（受每日上限影响） */
  granted: number;
}

export interface DuelSnapshot {
  server_now: string;
  duel: DuelInfo;
  round: DuelRound | null;
  /** 只有 finished 才给：逐题回顾用，按 round_no 排序 */
  rounds: DuelRound[] | null;
  /** 只有 finished 且 finish_reason = 'rounds' 才给 */
  xp_award: DuelXpAward | null;
}

export interface DuelPoolPreview {
  pool_size: number;
  spell_pool_size: number;
  min_required: number;
  enough: boolean;
  reason: string | null;
}

/** 我的竞速战绩（duel_my_stats）：只统计已结束对局，认输局计入胜负 */
export interface DuelStats {
  played: number;
  wins: number;
  losses: number;
  draws: number;
  /** 胜场 / 已结束对局（平局计入分母），四舍五入百分比；没打过则为 null */
  win_rate: number | null;
  /** 最长连胜（按结束时间升序的连续胜场） */
  best_streak: number;
}

export interface DuelSubmitResult {
  accepted: boolean;
  already?: boolean;
  reason?: DuelSubmitReason;
  snapshot?: DuelSnapshot;
}

export type DuelSubmitReason = 'invalid_round' | 'round_closed' | 'deadline_passed' | 'invalid_answer';

// ---------------------------------------------------------------------------
// 业务错误码 → 可读文案
// ---------------------------------------------------------------------------

const DUEL_ERROR_TEXT: Record<string, string> = {
  not_authenticated: '登录状态已失效，请重新登录后再试。',
  bad_syllabus: '这个大纲暂不支持同题竞速。',
  pool_insufficient: '当前范围可用术语不足（选择题至少 8 个、默写至少 2 个），请换个范围再试。',
  room_not_found: '房间不存在，请检查 6 位房间码。',
  room_expired: '房间已过期（超过 24 小时未开始），请让房主重新建房。',
  room_full: '房间已满，已经有两位玩家了。',
  room_started: '对局已经开始，不能再加入了。',
  room_finished: '这一局已经结束，不能加入了。',
  room_cancelled: '房间已取消，可以重新建房。',
  not_participant: '你不在这局房间里。',
  not_waiting: '对局已经开始，不能再修改范围了。',
  scope_locked: '对手已进入房间，范围已锁定。',
  duel_code_failed: '房间码生成失败，请再试一次。',
  duel_secret_missing: '这局题目数据异常，请重新建房。',
  draw_retry: '抽题时遇到异常，请重新建房再试。',
};

/** 从 supabase 抛出的错误里认出业务错误码（没有则为空串） */
export function duelErrorCode(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e ?? '');
  for (const code of Object.keys(DUEL_ERROR_TEXT)) {
    if (raw.includes(code)) return code;
  }
  return '';
}

/** 任意错误 → 给用户看的一句话 */
export function duelErrorText(e: unknown): string {
  const code = duelErrorCode(e);
  if (code) return DUEL_ERROR_TEXT[code];
  const raw = e instanceof Error ? e.message : String(e ?? '');
  if (/failed to fetch|network|timeout|abort|load failed/i.test(raw)) {
    return '网络不稳定，请检查网络后重试。';
  }
  return '操作失败，请稍后再试。';
}

/** duel_submit 返回 accepted:false 时的原因文案 */
export function duelReasonText(reason: string | undefined): string {
  switch (reason) {
    case 'round_closed':
      return '本题已经结束了。';
    case 'deadline_passed':
      return '时间到，本题没赶上提交。';
    case 'invalid_answer':
      return '答案格式不对，请重新作答。';
    case 'invalid_round':
      return '题号对不上，已同步到最新进度。';
    default:
      return '这次提交没被接受，请再试一次。';
  }
}

// ---------------------------------------------------------------------------
// RPC 包装
// ---------------------------------------------------------------------------

/** 池预览（只读）：范围是否有足够可用术语 */
export async function previewDuelPool(syllabus: SyllabusId, scope: Scope): Promise<DuelPoolPreview> {
  const { data, error } = await supabase.rpc('duel_pool_preview', {
    p_syllabus: syllabus,
    p_scope: scope,
  });
  if (error) throw error;
  return data as DuelPoolPreview;
}

/** 建房：成功后返回房主视角快照 */
export async function createDuel(syllabus: SyllabusId, scope: Scope): Promise<DuelSnapshot> {
  const { data, error } = await supabase.rpc('duel_create', {
    p_syllabus: syllabus,
    p_scope: scope,
  });
  if (error) throw error;
  return data as DuelSnapshot;
}

/** 等待期（仅房主、仅对手未进房）修改范围 */
export async function updateDuelScope(duelId: string, scope: Scope): Promise<DuelSnapshot> {
  const { data, error } = await supabase.rpc('duel_update_scope', {
    p_duel_id: duelId,
    p_scope: scope,
  });
  if (error) throw error;
  return data as DuelSnapshot;
}

/** 凭 6 位房间码加入（对已在房内的人幂等） */
export async function joinDuel(code: string): Promise<DuelSnapshot> {
  const { data, error } = await supabase.rpc('duel_join', { p_code: code });
  if (error) throw error;
  return data as DuelSnapshot;
}

/** 准备 / 取消准备；双方都准备好时服务端直接开第 1 题 */
export async function setDuelReady(duelId: string, ready: boolean): Promise<DuelSnapshot> {
  const { data, error } = await supabase.rpc('duel_ready', {
    p_duel_id: duelId,
    p_ready: ready,
  });
  if (error) throw error;
  return data as DuelSnapshot;
}

/** 每秒轮询 / Realtime 信号 / 回前台时同步（服务端懒推进状态机） */
export async function fetchDuelState(duelId: string): Promise<DuelSnapshot | null> {
  const { data, error } = await supabase.rpc('duel_sync', { p_duel_id: duelId });
  if (error) throw error;
  return (data as DuelSnapshot | null) ?? null;
}

/** 提交答案（第一次提交即最终，重复提交幂等） */
export async function submitDuelAnswer(
  duelId: string,
  roundNo: number,
  answer: string,
): Promise<DuelSubmitResult> {
  const { data, error } = await supabase.rpc('duel_submit', {
    p_duel_id: duelId,
    p_round_no: roundNo,
    p_answer: answer,
  });
  if (error) throw error;
  return data as DuelSubmitResult;
}

/** 离开 / 认输：等待中房主=取消房间、访客=让出空位；对局中=认输（对手胜，不发 XP） */
export async function leaveDuel(duelId: string): Promise<void> {
  const { error } = await supabase.rpc('duel_leave', { p_duel_id: duelId });
  if (error) throw error;
}

/** 我的竞速战绩（大厅顶部细条用；只读聚合，服务端按 auth.uid() 算） */
export async function fetchDuelStats(): Promise<DuelStats> {
  const { data, error } = await supabase.rpc('duel_my_stats');
  if (error) throw error;
  return data as DuelStats;
}

/**
 * 只订阅 duels 表的变更当信号；不读事件行里的数据，收到后由调用方立刻 `fetchDuelState`。
 * 与 live.ts 同样的坑：channel 名带随机后缀，避免复用同名实例后 `.on()` 抛错。
 */
export function subscribeDuel(duelId: string, onSignal: () => void): () => void {
  const channel = supabase
    .channel(`duel:${duelId}:${Math.random().toString(36).slice(2, 8)}`)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'duels', filter: `id=eq.${duelId}` },
      () => onSignal(),
    )
    .subscribe();
  return () => {
    void supabase.removeChannel(channel);
  };
}

// ---------------------------------------------------------------------------
// 时间小工具（倒计时统一用「服务端时间」，避免本机时钟偏差）
// ---------------------------------------------------------------------------

/** 解析服务端返回的时间戳为毫秒；解析失败返回 0 */
export function parseServerTime(iso: string | null | undefined): number {
  if (!iso) return 0;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : 0;
}

/** 毫秒 → 「12.3 秒」；null/无效 → '—' */
export function formatElapsed(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  return `${(ms / 1000).toFixed(1)} 秒`;
}

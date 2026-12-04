-- ============================================================================
-- 回滚件：`daily_study_of()` 的 **v1 定义**（2026-12-04 之前线上正在运行的那一版）
--
-- 正文由 `pg_get_functiondef('public.daily_study_of(uuid,date,date)')` 从生产库原样导出，
-- 未做任何改写。用途只有一个：**一条命令退回旧口径**。
--
--   用法（PowerShell，仓库根）：
--     $env:PGPASSFILE = 'C:\Users\rebir\.pgpass'
--     拼好连接串后：psql $conn -w -v ON_ERROR_STOP=1 -f db-migration-checkin-time-v2-rollback.sql
--
-- ⚠ 这个迁移**不写任何数据**：`xp_events` / `student_data` / `checkin_baselines` /
--   `checkin_makeups` / `card_grants` / `award_records` 一行都不会被改动。
--   新旧两版只是「怎么算」不同，所以回滚也只是把函数体换回去，无需恢复数据。
--
-- ⚠ 回滚后学生端 / 教师端看到的时长会立刻退回「只算逐题作答时间」的口径（2026-11-30 之前的样子）。
--   不会影响已发的奖、已发的补签卡、已做的补签记录。
-- ============================================================================

CREATE OR REPLACE FUNCTION public.daily_study_of(p_user_id uuid, p_from date DEFAULT NULL::date, p_to date DEFAULT NULL::date)
 RETURNS TABLE(day_key date, questions integer, ms integer, correct numeric, correct_full integer, makeup boolean)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  return query
  with ev as (
    select e.day_key,
           -- ⚠ count(*) / sum(integer) 在 PG 里返回 bigint，而本函数的输出列声明为 integer
           --   ⇒ **必须显式转型**，否则运行时报 "Returned type bigint does not match
           --   expected type integer"（这不是编译期错误，只在真正调用时才暴露）。
           (count(*) filter (where e.kind = 'answer'))::integer            as questions,
           (coalesce(sum(e.elapsed_ms) filter (where e.kind = 'answer'), 0))::integer as ms,
           -- ⚠ correct 取 sum(score)：与本地 DayStudy.correct 同口径。
           --   若用 count(*) filter (where correct)（布尔版），一周 10 题全 partial 会
           --   从本地的 50% 变成 0%，补签门槛被无声抬高。
           coalesce(sum(e.score) filter (where e.kind = 'answer'), 0)::numeric as correct,
           (count(*) filter (where e.kind = 'answer' and e.correct))::integer  as correct_full
      from public.xp_events e
     where e.user_id = p_user_id
       and (p_from is null or e.day_key >= p_from)
       and (p_to   is null or e.day_key <= p_to)
     group by e.day_key
  ),
  bl as (
    select b.day_key,
           b.questions,
           -- ⚠ 基线存的是「秒」，事件侧是「毫秒」⇒ 必须 ×1000。
           --   漏了会让历史时长趋于 0，把已达标的历史日误判为未达标 ——
           --   而历史日正是这张表唯一的用途。
           (b.seconds::bigint * 1000) as ms,
           b.correct,
           null::integer              as correct_full   -- 基线没有布尔全对计数，如实记 NULL
      from public.checkin_baselines b
     where b.user_id = p_user_id
       and (p_from is null or b.day_key >= p_from)
       and (p_to   is null or b.day_key <= p_to)
  ),
  mk as (
    select m.day_key
      from public.checkin_makeups m
     where m.user_id = p_user_id
       and (p_from is null or m.day_key >= p_from)
       and (p_to   is null or m.day_key <= p_to)
  ),
  all_days as (
    select ev.day_key from ev
    union
    select bl.day_key from bl
    union
    select mk.day_key from mk
  )
  select d.day_key,
         (coalesce(e.questions, 0) + coalesce(b.questions, 0))::integer        as questions,
         (coalesce(e.ms, 0)        + coalesce(b.ms, 0))::integer               as ms,
         (coalesce(e.correct, 0)   + coalesce(b.correct, 0))::numeric          as correct,
         case
           when e.correct_full is null and b.correct_full is null then null
           else coalesce(e.correct_full, 0) + coalesce(b.correct_full, 0)
         end                                                                   as correct_full,
         (m.day_key is not null)                                               as makeup
    from all_days d
    left join ev e on e.day_key = d.day_key
    left join bl b on b.day_key = d.day_key
    left join mk m on m.day_key = d.day_key
   order by d.day_key;
end $function$

comment on function public.daily_study_of(uuid, date, date) is
  '内部：每日打卡三源合并（基线 ∪ 事件 ∪ 补签），学生端与教师端共用。⚠ correct = sum(score)（与本地同口径）；correct_full 仅事件侧可得，基线部分为 NULL；基线 seconds 已 ×1000 转毫秒。


  ⚠ 缺时长的题按 0 毫秒计（elapsed_ms 允许为 NULL，见 submit_xp_events 防线 #4）。';

revoke all on function public.daily_study_of(uuid, date, date) from public;
revoke all on function public.daily_study_of(uuid, date, date) from anon;
revoke all on function public.daily_study_of(uuid, date, date) from authenticated;

\echo '== 已回滚到 v1：函数体不应再包含 c_gap_cap =='
select (pg_get_functiondef(p.oid) like '%c_gap_cap%') as still_v2
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public' and p.proname = 'daily_study_of';

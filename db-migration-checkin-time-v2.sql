-- ============================================================================
-- 打卡时长口径 v2：把「题间停留（看解析 / 点下一题）」计入学习时间，并给它设上限
--
-- 起因（2026-12-04）：学生反馈「本地 8 分钟、云端 21 秒」。核查 Fiona Hu 当日：
--   本地 680 秒 / 60 题，云端 177 秒 / 60 条事件 —— 题数完全对齐，**没有任何事件被拒收**。
--   差异全部来自口径：本地是练习页停留（含看解析与「测验完成」屏），
--   云端此前只算每题「题目出现 → 点选」的用时。
--   数据同时证明她没有「停在一道题上刷时间」：60 题里 21 题在 0.5 秒内点掉，
--   单题最长 20 秒，30 分钟上限 / 同题冷却 / suspicious 三条防线都没触发。
--
-- 教师裁定：看解析也是学习 ⇒ 把这段计入。但必须**有界**，否则等于把刷时长的口子重新打开。
--
-- ---------------------------------------------------------------------------
-- 新口径（只改 ms，其余字段不动）
--
--   extra = Σ_i  [ 0 < gap_i <= 600 秒 时  least( greatest(gap_i - elapsed_i, 0), 60 ) ]
--   ms    = Σ elapsed_i  +  ( day_key >= 2026-11-30 时 extra × 1000，否则 0 )
--   （上面的公式按**秒**表述；`ms` 是毫秒列，所以入账前 ×1000。）
--
--   · gap_i     = 第 i 题 answered_at − 第 i−1 题 answered_at（同一 user、同一 day_key）
--   · elapsed_i = 该题自己上报的用时（NULL 记 0）
--   · 减去 elapsed_i 是为了**不重复计**已经算过的作答时间：gap 里已经包含「读题干 + 作答」，
--     只补「答完到点下一题之间」的那一截（看解析、发呆、翻页）。
--   · > 600 秒的整段视为人已离开（走开 / 锁屏 / 切 App），**记 0**，防止「挂一小时回来点一下」。
--   · 每段封顶 60 秒：停 9 分钟也只给 60 秒。
--
-- 为什么是「叠加」而不是「替换成间隔求和」：实测替换会让近 30 天达标学生日
--   从 63 掉到 31 —— 作业/测验是批量交卷，多条事件同一时刻、间隔为 0。
--   叠加单调不减，不伤任何现有达标记录（2026-12-04 实测：63 → 65 个达标日）。
--
-- 防刷收益上限（给将来调参的人看）：
--   · 单日最多 60 秒 × (题数 − 1)；20 题封顶 20 分钟，且必须真的跨 20 分钟做满 20 题；
--   · 题数 ≥ 20、单事件 30 分钟上限（submit_xp_events）、同题 60 秒冷却、每日 400 XP 上限
--     **一条都没动**；
--   · 客户端改写 answered_at 仍可伪造间隔，但每段封顶 60 秒，收益与伪造 elapsed_ms 同级，
--     没有新增攻击面。
--
-- ---------------------------------------------------------------------------
-- ⚠⚠ 本文件是 `daily_study_of()` 的**当前版本**（以后改这个函数只改这里）。
--   `db-migration-makeup.sql` 里仍保留着**旧定义 v1**（仅供查阅与对照）——
--   **不要重跑那个文件**：它会把这里装上去的新口径悄悄覆盖回旧版
--   （2026-10-08 出过一次同类事故）。
--   要回到旧口径请用专用回滚件：`db-migration-checkin-time-v2-rollback.sql`
--   （正文是从生产库导出的 v1 函数体，一条命令即可，且不需要恢复任何数据）。
--
-- ⚠ 本迁移**不写任何数据**：只 `create or replace` 一个函数。
--   xp_events / student_data / checkin_baselines / checkin_makeups / card_grants /
--   award_records 一行都不会被改动，出问题换回函数即可。
--
-- ⚠ 影响面（同一条 ms 口径被四处读取，改一处即全覆盖）：
--   get_daily_study / get_daily_study_all（学生端与教师端核验）、
--   apply_makeup（already_checked 判定）、grant_pending_cards（累计达标 / 连续天数 → 补签卡）。
--
-- ⚠ 生效日 2026-11-30：**切换日之前的 day_key 一律不加 extra**，历史数值逐字节不变
--   （已发的全勤奖、补签记录、卡发放都不会被追认或推翻）。
--   实测 11-30 当天 6 → 6 无变化，12-01~12-03 无变化，12-04 由 2 人达标变 3 人。
--
-- 幂等：create or replace，可重复执行（重跑不会回退任何东西）。
-- ============================================================================

create or replace function public.daily_study_of(
  p_user_id uuid,
  p_from    date default null,
  p_to      date default null
) returns table (
  day_key      date,
  questions    integer,
  ms           integer,
  correct      numeric,
  correct_full integer,   -- ⚠ 基线部分为 NULL（当时没存过布尔计数，不能用 floor 近似）
  makeup       boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  -- 三个可调常量：改这里即可，不必发前端版本（客户端不参与计算）
  c_cutover      constant date    := date '2026-11-30';  -- 新口径生效日（含当天）
  c_gap_window_s constant numeric := 600;                -- 段超过它 ⇒ 视为离开，整段不计（秒）
  c_gap_cap_ms   constant numeric := 60000;              -- 每段最多折算多少**毫秒**（60 秒）
begin
  return query
  with ev_rows as (
    select e.day_key,
           e.elapsed_ms,
           e.score,
           e.correct,
           e.answered_at,
           -- 只在 answer 事件之间求间隔：chain_complete 的 item_id 是起点，混进来会错位
           lag(e.answered_at) over (partition by e.day_key order by e.answered_at) as prev_at
      from public.xp_events e
     where e.user_id = p_user_id
       and e.kind = 'answer'
       and (p_from is null or e.day_key >= p_from)
       and (p_to   is null or e.day_key <= p_to)
  ),
  ev as (
    select r.day_key,
           -- ⚠ count(*) / sum(integer) 在 PG 里返回 bigint，而本函数的输出列声明为 integer
           --   ⇒ **必须显式转型**，否则运行时报 "Returned type bigint does not match
           --   expected type integer"（这不是编译期错误，只在真正调用时才暴露）。
           count(*)::integer as questions,
           (coalesce(sum(r.elapsed_ms), 0)
            + coalesce(sum(
                case
                  when r.day_key >= c_cutover
                       and r.prev_at is not null
                       and extract(epoch from (r.answered_at - r.prev_at)) <= c_gap_window_s
                  then least(greatest(
                         -- ⚠ extract(epoch …) 是**秒**，本列是**毫秒** ⇒ 必须先 ×1000 再相减。
                         --   2026-12-04 试装时漏了这一步（秒直接加进毫秒），
                         --   结果 60 题的额外时长只加了 479 而不是 479308，白查了一轮。
                         extract(epoch from (r.answered_at - r.prev_at)) * 1000
                           - coalesce(r.elapsed_ms, 0),
                         0), c_gap_cap_ms)
                  else 0
                end), 0))::integer as ms,
           -- ⚠ correct 取 sum(score)：与本地 DayStudy.correct 同口径。
           --   若用 count(*) filter (where correct)（布尔版），一周 10 题全 partial 会
           --   从本地的 50% 变成 0%，补签门槛被无声抬高。
           coalesce(sum(r.score), 0)::numeric as correct,
           (count(*) filter (where r.correct))::integer as correct_full
      from ev_rows r
     group by r.day_key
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
end $$;

comment on function public.daily_study_of(uuid, date, date) is
  '内部：每日打卡三源合并（基线 ∪ 事件 ∪ 补签），学生端与教师端共用。ms = Σelapsed + Σ题间停留（0<gap<=600s，每段封顶 60s，扣掉该题用时），仅 2026-11-30 起生效。⚠ correct = sum(score)；correct_full 仅事件侧可得，基线部分为 NULL。';

-- ============================================================================
-- 权限收口：daily_study_of 是**内部**聚合器，不做归属校验 ⇒ 客户端角色一律不可调。
-- （Postgres 新函数默认对 PUBLIC 可执行，必须显式收回。）
-- 本段随函数定义一起搬到这里（原来在 makeup.sql 末尾）。
-- ============================================================================
revoke all on function public.daily_study_of(uuid, date, date) from public;
revoke all on function public.daily_study_of(uuid, date, date) from anon;
revoke all on function public.daily_study_of(uuid, date, date) from authenticated;

-- ============================================================================
-- 复核（只读；应用后应当全部符合预期）
-- ============================================================================

\echo '== 1) 函数体是否已换成新口径（两列都应为 t）=='
select (pg_get_functiondef(p.oid) like '%c_gap_cap%')  as has_new_rule,
       (pg_get_functiondef(p.oid) like '%c_cutover%')  as has_cutover
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public' and p.proname = 'daily_study_of';

\echo ''
\echo '== 2) 近 30 天「>=20 题」的学生-日与达标数（达标数应比改前多 1~2 个；改前 63）=='
with u as (select distinct user_id from public.xp_events where day_key >= date '2026-11-04')
select count(*)                                                          as days_20q,
       count(*) filter (where d.questions >= 20 and d.ms >= 600000)      as passing
  from u cross join lateral public.daily_study_of(u.user_id, date '2026-11-04', current_date) d
 where d.questions >= 20;

\echo ''
\echo '== 3) 切换日之前不应被改动：抽查 2026-11-01 至 2026-11-29 的最长一天 =='
with u as (select distinct user_id from public.xp_events where day_key between date '2026-11-01' and date '2026-11-29')
select max(d.ms) as max_ms_before_cutover
  from u cross join lateral public.daily_study_of(u.user_id, date '2026-11-01', date '2026-11-29') d;

-- ============================================
-- 组卷器新增「人工手选」模式（2026-12-18）
--
-- 背景：组卷器新增 mode='manual'（教师搜题库、勾选题目组卷）。
--       grouper_runs.mode 原 CHECK 只允许 template / single / free，需放宽以容纳 manual。
-- 口径：只放宽 mode 的取值约束，不动任何列、数据、索引、RLS 策略；
--       旧值 template / single / free 全部保留，历史记录照常可读。
--       目标凑分下的「人工指定分值组合」仍落 mode='free'，仅 template_label 不同，
--       因此不涉及本次约束。
--
-- 幂等：可重复执行；约束名沿用原表 grouper_runs_mode_check。
-- 依赖：db-migration-grouper-runs.sql（表已存在）。
-- ============================================

do $$
begin
  if exists (
    select 1 from pg_constraint
    where conrelid = 'public.grouper_runs'::regclass and conname = 'grouper_runs_mode_check'
  ) then
    alter table public.grouper_runs drop constraint grouper_runs_mode_check;
  end if;
  alter table public.grouper_runs
    add constraint grouper_runs_mode_check
    check (mode in ('template', 'single', 'free', 'manual'));
end $$;

-- 自查（期望：约束定义里含 'manual'）
-- select conname, pg_get_constraintdef(oid) from pg_constraint
--   where conrelid = 'public.grouper_runs'::regclass and conname = 'grouper_runs_mode_check';

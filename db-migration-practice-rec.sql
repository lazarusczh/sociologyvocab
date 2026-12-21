-- ============================================================================
-- practice_recommendations：「本周推荐练习范围」（2026-12-21）
--
-- 教师每周给每个班发布一份「细到单元」的推荐练习范围（可跨卷），学生在日常练习页
-- 首次进入时决定是否采用；只在当前自然周有效（周一 00:00 起、周日 24:00 过期），
-- 不延续到下周。设计见仓库根 ui-preview/README.md 与进行中.md。
--
-- 用法（本机 psql 免交互）：
--   $env:PGPASSFILE="$env:USERPROFILE\.pgpass"
--   psql $conn -w -v ON_ERROR_STOP=1 -f db-migration-practice-rec.sql
--
-- 幂等，可重复执行。
--
-- 表结构：
--   id           主键
--   class_id     班级（classes.id；删班级联删除）
--   week_start   该自然周的周一（本地日期，YYYY-MM-DD）
--   units        推荐单元列表，jsonb 数组：[{ "paper": "Paper 1", "unit": "社会化" }, ...]
--   teacher_name 发布时的教师名（学生弹窗「来自 王老师」用；可为空）
--   created_by   发布者 user_id
--   created_at / updated_at
--
-- ⚠ 本库为 AnalyticDB / Greenplum 内核：不做唯一索引 / on conflict upsert，
--   唯一性（一个班一周只有一行）由应用层保证：先查后 insert / update。
-- ============================================================================

create table if not exists public.practice_recommendations (
  id           uuid primary key default gen_random_uuid(),
  class_id     uuid not null references public.classes(id) on delete cascade,
  week_start   date not null,
  units        jsonb not null default '[]'::jsonb,
  teacher_name text,
  created_by   uuid,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

-- 普通索引（非唯一）：本库对唯一/表达式索引支持不确定，见文件头。
create index if not exists practice_rec_class_week_idx
  on public.practice_recommendations (class_id, week_start);

create index if not exists practice_rec_week_idx
  on public.practice_recommendations (week_start);

-- ============================================================================
-- 行级安全：
--   · 学生要能读到本班的本周推荐 → select 对所有已登录账号开放（同 classes_read 口径）
--   · 只有 teacher 能增删改（同 classes_write 口径）
-- ============================================================================
alter table public.practice_recommendations enable row level security;

drop policy if exists "practice_rec_read" on public.practice_recommendations;
create policy "practice_rec_read" on public.practice_recommendations
  for select using (auth.role() = 'authenticated');

drop policy if exists "practice_rec_write" on public.practice_recommendations;
create policy "practice_rec_write" on public.practice_recommendations
  for all
  using (exists (
    select 1 from public.user_roles r
    where r.user_id = auth.uid() and r.role = 'teacher'
  ))
  with check (exists (
    select 1 from public.user_roles r
    where r.user_id = auth.uid() and r.role = 'teacher'
  ));

comment on table public.practice_recommendations is
  '教师每周给每个班发布的推荐练习范围（细到单元，可跨卷）；自然周有效，不延续到下周一。';

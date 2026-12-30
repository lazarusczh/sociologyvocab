-- ============================================================
-- 首页作业通知（2026-12-30）
--
-- 设计口径：
--   * 只有教师本人创建、已保存的 9699 作业可以发布。
--   * 只接受单一 Paper：Paper 1/2 → A1（AS），Paper 3/4 → A2。
--   * 收件人完全由服务端决定：发布教师名下、同 syllabus、同年级的学生。
--   * 标题和四位码在发布时快照；作业标题/密码/paper/大纲/截止时间等被修改时自动撤下。
--   * 学生不能直接读表，只能通过 student_homework_notices() 读取自己班级的有效通知。
--   * 幂等：重复执行不会破坏已有通知。
-- ============================================================

create table if not exists public.homework_notices (
  id uuid primary key default gen_random_uuid(),
  quiz_id uuid not null unique references public.quizzes(id) on delete cascade,
  title text not null check (btrim(title) <> ''),
  code text not null check (code ~ '^[0-9]{4}$'),
  papers text[] not null check (coalesce(cardinality(papers), 0) = 1),
  syllabus text not null,
  audience text not null check (audience in ('A1', 'A2')),
  published_by uuid not null,
  published_at timestamptz not null default now(),
  expires_at timestamptz
);

create index if not exists homework_notices_published_by_idx
  on public.homework_notices (published_by);

alter table public.homework_notices enable row level security;

-- 仅通过下面的 security definer RPC 访问；不给 authenticated/anon 任何直接表权限或 RLS 策略。
revoke all on table public.homework_notices from public, anon, authenticated;

-- 班级名 → A1/A2（A1 与 AS 同义）。按独立词匹配，和站内 scope.ts 的班级识别口径一致，
-- 同时避免 "CLASS" / "ASIA" / "A10" 这类包含子串的班名被误判。
create or replace function public.homework_notice_class_level(p_name text)
returns text
language sql
immutable
as $$
  select case
    when upper(coalesce(p_name, '')) ~ '(^|[^A-Z0-9])(AS|A1)([^A-Z0-9]|$)' then 'A1'
    when upper(coalesce(p_name, '')) ~ '(^|[^A-Z0-9])A2([^A-Z0-9]|$)' then 'A2'
    else null
  end;
$$;

-- 由作业的 syllabus + papers 判定目标年级。不能判定时返回 null。
create or replace function public.homework_notice_audience(p_syllabus text, p_papers text[])
returns text
language sql
immutable
as $$
  select case
    when p_syllabus = '9699' and coalesce(cardinality(p_papers), 0) = 1 then
      case p_papers[1]
        when 'Paper 1' then 'A1'
        when 'Paper 2' then 'A1'
        when 'Paper 3' then 'A2'
        when 'Paper 4' then 'A2'
        else null
      end
    else null
  end;
$$;

revoke all on function public.homework_notice_class_level(text) from public, anon, authenticated;
revoke all on function public.homework_notice_audience(text, text[]) from public, anon, authenticated;

-- 教师预览：只返回自己创建的作业；资格不满足时给出具体原因，而不是抛错。
create or replace function public.preview_homework_notice(p_quiz_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_quiz public.quizzes%rowtype;
  v_audience text;
  v_eligible boolean := false;
  v_reason text := '';
  v_classes jsonb := '[]'::jsonb;
  v_student_count integer := 0;
  v_notice jsonb;
begin
  if auth.uid() is null then
    raise exception '请先登录' using errcode = '28000';
  end if;
  if not exists (
    select 1 from public.user_roles
    where user_id = auth.uid() and role = 'teacher'
  ) then
    raise exception '只有教师可以管理首页通知' using errcode = '42501';
  end if;

  select * into v_quiz
  from public.quizzes
  where id = p_quiz_id and created_by = auth.uid();
  if not found then
    raise exception '未找到由你创建的作业' using errcode = 'P0002';
  end if;

  v_audience := public.homework_notice_audience(v_quiz.syllabus, v_quiz.papers);

  if v_quiz.kind <> 'homework' then
    v_reason := '只有已保存的作业可以发布首页通知，随堂测验不推送。';
  elsif v_quiz.syllabus is distinct from '9699' then
    v_reason := '首页通知目前仅适用于 9699 的 A1 / A2 班级。';
  elsif coalesce(cardinality(v_quiz.papers), 0) = 0 then
    v_reason := '这份作业没有指定 Paper，无法判断应发给 A1 还是 A2。';
  elsif cardinality(v_quiz.papers) <> 1 then
    v_reason := '这份作业选了多份 Paper，请只保留一个 Paper 后再发布。';
  elsif v_audience is null then
    v_reason := '无法根据当前的 Paper / 大纲判断目标班级。';
  elsif v_quiz.due_at is not null and v_quiz.due_at <= now() then
    v_reason := '这份作业已过截止时间，请先调整截止时间后再发布。';
  else
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'id', c.id,
          'name', c.name,
          'student_count', coalesce(sc.student_count, 0)
        )
        order by c.name
      ),
      '[]'::jsonb
    )
    into v_classes
    from public.classes c
    left join (
      select sd.class_id, count(distinct sd.user_id)::integer as student_count
      from public.student_data sd
      where not exists (
        select 1 from public.user_roles r
        where r.user_id::text = sd.user_id
          and r.role in ('teacher', 'developer')
      )
      group by sd.class_id
    ) sc on sc.class_id = c.id
    where c.teacher_id = auth.uid()
      and c.syllabus = v_quiz.syllabus
      and public.homework_notice_class_level(c.name) = v_audience;

    select count(distinct sd.user_id)::integer
    into v_student_count
    from public.student_data sd
    join public.classes c on c.id = sd.class_id
    where c.teacher_id = auth.uid()
      and c.syllabus = v_quiz.syllabus
      and public.homework_notice_class_level(c.name) = v_audience
      and not exists (
        select 1 from public.user_roles r
        where r.user_id::text = sd.user_id
          and r.role in ('teacher', 'developer')
      );

    if jsonb_array_length(v_classes) = 0 then
      v_reason := '你名下没有与这个年级对应的班级。';
    elsif v_student_count = 0 then
      v_reason := '目标班级还没有已分班的学生。';
    else
      v_eligible := true;
    end if;
  end if;

  select to_jsonb(n)
  into v_notice
  from public.homework_notices n
  where n.quiz_id = p_quiz_id;

  if v_notice is not null then
    v_notice := v_notice || jsonb_build_object(
      'active',
      coalesce((v_notice->>'expires_at') is null
        or (v_notice->>'expires_at')::timestamptz > now(), false)
    );
  end if;

  return jsonb_build_object(
    'quiz_id', v_quiz.id,
    'title', v_quiz.title,
    'code', v_quiz.code,
    'kind', v_quiz.kind,
    'syllabus', v_quiz.syllabus,
    'papers', to_jsonb(v_quiz.papers),
    'eligible', v_eligible,
    'reason', v_reason,
    'audience', v_audience,
    'classes', v_classes,
    'student_count', v_student_count,
    'notice', v_notice
  );
end;
$$;

create or replace function public.publish_homework_notice(p_quiz_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_quiz public.quizzes%rowtype;
  v_pv jsonb;
  v_existing public.homework_notices%rowtype;
begin
  if auth.uid() is null then
    raise exception '请先登录' using errcode = '28000';
  end if;
  if not exists (
    select 1 from public.user_roles
    where user_id = auth.uid() and role = 'teacher'
  ) then
    raise exception '只有教师可以管理首页通知' using errcode = '42501';
  end if;

  select * into v_quiz
  from public.quizzes
  where id = p_quiz_id and created_by = auth.uid()
  for update;
  if not found then
    raise exception '未找到由你创建的作业' using errcode = 'P0002';
  end if;

  v_pv := public.preview_homework_notice(p_quiz_id);
  if not coalesce((v_pv->>'eligible')::boolean, false) then
    raise exception '%', coalesce(nullif(v_pv->>'reason', ''), '这份作业目前不能发布首页通知');
  end if;

  select * into v_existing
  from public.homework_notices
  where quiz_id = p_quiz_id;

  -- 已发布且仍有效：幂等返回，不刷新发布时间，避免重复弹浏览器通知。
  if found and (
    v_existing.expires_at is null or v_existing.expires_at > now()
  ) then
    return v_pv;
  end if;

  -- 自然过期后重新发布视为一次新通知：删旧插新，生成新 id。
  delete from public.homework_notices where quiz_id = p_quiz_id;
  insert into public.homework_notices (
    quiz_id, title, code, papers, syllabus, audience,
    published_by, published_at, expires_at
  ) values (
    v_quiz.id, v_quiz.title, v_quiz.code, v_quiz.papers, v_quiz.syllabus,
    v_pv->>'audience', auth.uid(), now(), v_quiz.due_at
  );

  return public.preview_homework_notice(p_quiz_id);
end;
$$;

create or replace function public.revoke_homework_notice(p_quiz_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_deleted integer := 0;
begin
  if auth.uid() is null then
    raise exception '请先登录' using errcode = '28000';
  end if;
  if not exists (
    select 1 from public.user_roles
    where user_id = auth.uid() and role = 'teacher'
  ) then
    raise exception '只有教师可以管理首页通知' using errcode = '42501';
  end if;

  perform 1 from public.quizzes
  where id = p_quiz_id and created_by = auth.uid()
  for update;
  if not found then
    raise exception '未找到由你创建的作业' using errcode = 'P0002';
  end if;

  delete from public.homework_notices where quiz_id = p_quiz_id;
  get diagnostics v_deleted = row_count;
  return v_deleted > 0;
end;
$$;

-- 学生读取：由当前登录用户的分班 + 班级教师/年级关系决定；绝不接受前端传入的班级或日期。
create or replace function public.student_homework_notices()
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with my_class as (
    select sd.class_id
    from public.student_data sd
    where sd.user_id = auth.uid()::text
      and sd.class_id is not null
    limit 1
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', n.id,
        'quiz_id', n.quiz_id,
        'title', n.title,
        'code', n.code,
        'audience', n.audience,
        'syllabus', n.syllabus,
        'published_at', n.published_at,
        'expires_at', n.expires_at
      )
      order by n.published_at desc, n.id
    ),
    '[]'::jsonb
  )
  from public.homework_notices n
  join public.quizzes q on q.id = n.quiz_id
  join my_class mc on true
  join public.classes c on c.id = mc.class_id
  where auth.uid() is not null
    and not exists (
      select 1 from public.user_roles r
      where r.user_id = auth.uid()
        and r.role in ('teacher', 'developer')
    )
    and c.teacher_id = n.published_by
    and c.syllabus = n.syllabus
    and public.homework_notice_class_level(c.name) = n.audience
    and (n.expires_at is null or n.expires_at > now())
    -- 冗余一致性校验：即便触发器意外失效，也绝不把过期快照发给学生。
    and q.kind = 'homework'
    and q.created_by = n.published_by
    and q.syllabus = n.syllabus
    and q.papers = n.papers
    and q.title = n.title
    and q.code = n.code
    and q.due_at is not distinct from n.expires_at;
$$;

revoke all on function public.preview_homework_notice(uuid) from public, anon, authenticated;
revoke all on function public.publish_homework_notice(uuid) from public, anon, authenticated;
revoke all on function public.revoke_homework_notice(uuid) from public, anon, authenticated;
revoke all on function public.student_homework_notices() from public, anon, authenticated;

grant execute on function public.preview_homework_notice(uuid) to authenticated;
grant execute on function public.publish_homework_notice(uuid) to authenticated;
grant execute on function public.revoke_homework_notice(uuid) to authenticated;
grant execute on function public.student_homework_notices() to authenticated;

-- 作业的关键展示/路由字段一旦改变，旧通知自动撤下。
create or replace function public.homework_notices_quiz_guard()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.title is distinct from old.title
     or new.code is distinct from old.code
     or new.kind is distinct from old.kind
     or new.papers is distinct from old.papers
     or new.syllabus is distinct from old.syllabus
     or new.due_at is distinct from old.due_at
     or new.created_by is distinct from old.created_by then
    delete from public.homework_notices where quiz_id = old.id;
  end if;
  return new;
end;
$$;

revoke all on function public.homework_notices_quiz_guard() from public, anon, authenticated;

drop trigger if exists homework_notices_quiz_guard on public.quizzes;
create trigger homework_notices_quiz_guard
after update of title, code, kind, papers, syllabus, due_at, created_by
on public.quizzes
for each row
execute function public.homework_notices_quiz_guard();

comment on table public.homework_notices is
  '首页作业通知快照。仅经教师/学生 RPC 访问；作业关键字段修改时自动撤下。';

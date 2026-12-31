-- ============================================================
-- 课堂同题竞速（classduel）迁移
-- 方案：课堂同题竞速方案.md（v3.2）
--   · live_sessions.kind 增加 'classduel'
--   · 新表 class_duels / class_duel_players / class_duel_matches
--   · duels 增加 class_duel_id / rounds_total，放宽轮次上限到 8 供加赛使用
--   · 新函数：duel_generate_set_for / duel_generate_tiebreak / duel_tick ...
--   · 修改旧函数（本文件为其新拥有者）：duel_award_xp / duel_build_snapshot /
--     duel_sync / duel_leave —— 上面的旧定义已从 db-migration-duel.sql 删除
-- 幂等：可重复执行。
-- ============================================================

-- ============================================================
-- 1. 表结构
-- ============================================================

alter table public.live_sessions drop constraint if exists live_sessions_kind_check;
alter table public.live_sessions add constraint live_sessions_kind_check
  check (kind in ('spell', 'guess', 'oral', 'sim', 'classduel'));

create table if not exists public.class_duels (
  id uuid primary key default gen_random_uuid(),
  live_session_id uuid not null unique references public.live_sessions(id) on delete cascade,
  host_id uuid not null,
  format text not null default 'swiss' check (format in ('knockout', 'swiss', 'roundrobin')),
  syllabus text not null,
  scope jsonb not null,
  rounds_total smallint,
  seed bigint not null,
  same_set boolean not null default true,
  schedule jsonb,
  status text not null default 'lobby' check (status in ('lobby', 'running', 'round_over', 'finished', 'cancelled')),
  current_round smallint not null default 0,
  round_opens_at timestamptz,
  rev bigint not null default 0,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);

create table if not exists public.class_duel_players (
  class_duel_id uuid not null references public.class_duels(id) on delete cascade,
  user_id uuid not null,
  name text not null,
  seed int not null default 0,
  status text not null default 'active' check (status in ('active', 'removed')),
  points numeric(4,1) not null default 0,
  correct_total int not null default 0,
  correct_time_ms bigint not null default 0,
  bye_count smallint not null default 0,
  primary key (class_duel_id, user_id)
);

create table if not exists public.class_duel_matches (
  id uuid primary key default gen_random_uuid(),
  class_duel_id uuid not null references public.class_duels(id) on delete cascade,
  round_no smallint not null check (round_no between 1 and 8),
  match_no smallint not null,
  player_a uuid,
  player_b uuid,
  duel_id uuid unique references public.duels(id) on delete set null,
  result text check (result in ('a', 'b', 'draw', 'bye')),
  points_a numeric(3,1),
  points_b numeric(3,1),
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  unique (class_duel_id, round_no, match_no)
);

create index if not exists class_duel_matches_cd_idx on public.class_duel_matches (class_duel_id, round_no);
create index if not exists class_duel_matches_duel_idx on public.class_duel_matches (duel_id);
create index if not exists class_duel_players_cd_idx on public.class_duel_players (class_duel_id);

alter table public.duels add column if not exists class_duel_id uuid references public.class_duels(id) on delete set null;
alter table public.duels add column if not exists rounds_total smallint not null default 5;

-- 放宽硬编码的 5（供加赛使用）
alter table public.duels drop constraint if exists duels_current_round_chk;
alter table public.duels add constraint duels_current_round_chk check (current_round between 0 and 8);
alter table public.duels drop constraint if exists duels_rounds_total_chk;
alter table public.duels add constraint duels_rounds_total_chk check (rounds_total between 5 and 8);
alter table public.duel_rounds drop constraint if exists duel_rounds_no_chk;
alter table public.duel_rounds add constraint duel_rounds_no_chk check (round_no between 1 and 8);
alter table public.duels drop constraint if exists duels_finish_reason_chk;
alter table public.duels add constraint duels_finish_reason_chk
  check (finish_reason is null or finish_reason in ('rounds', 'forfeit', 'tiebreak'));

-- RLS：三张新表只读给已登录用户（不含题面/答案），写入只走 SECURITY DEFINER 函数
alter table public.class_duels enable row level security;
alter table public.class_duel_players enable row level security;
alter table public.class_duel_matches enable row level security;

grant select on public.class_duels, public.class_duel_players, public.class_duel_matches to authenticated;
drop policy if exists class_duels_read on public.class_duels;
create policy class_duels_read on public.class_duels for select to authenticated using (true);
drop policy if exists class_duel_players_read on public.class_duel_players;
create policy class_duel_players_read on public.class_duel_players for select to authenticated using (true);
drop policy if exists class_duel_matches_read on public.class_duel_matches;
create policy class_duel_matches_read on public.class_duel_matches for select to authenticated using (true);


-- ============================================================
-- 2. 出题 / 工具函数
-- ============================================================

-- 2.1 预计轮数
create or replace function public.cd_rounds_for(p_format text, p_n int, p_swiss_rounds int)
returns integer
language sql immutable
set search_path = ''
as $$
  select case
    when coalesce(p_n, 0) < 2 then 0
    when p_format = 'swiss' then coalesce(p_swiss_rounds, 3)
    when p_format = 'knockout' then ceil(ln(p_n::numeric) / ln(2::numeric))::int
    when p_format = 'roundrobin' then case when p_n % 2 = 0 then p_n - 1 else p_n end
    else 0
  end
$$;

-- 2.2 按范围出一套 5 题（可排除已用过的目标词）
--     与 duel_generate_set 同口径；返回的 5 条 json 不含正确答案给客户端，仅供服务端落库
create or replace function public.duel_generate_set_for(
  p_syllabus text,
  p_scope jsonb,
  p_exclude text[] default '{}'::text[]
)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_pool jsonb;
  v_spell_sel jsonb;
  v_choice_sel jsonb;
  v_spell_ids text[];
  v_choice_ids text[];
  v_all_ids text[];
  v_ex text[] := coalesce(p_exclude, '{}'::text[]);
  v_kinds_src text[] := array['spell', 'spell', 'choice', 'choice', 'choice'];
  v_kinds text[];
  v_specs jsonb := '[]'::jsonb;
  v_spec jsonb;
  v_item jsonb;
  v_sp_seen int := 0;
  v_ch_seen int := 0;
  v_kind text;
  v_out jsonb := '[]'::jsonb;
  v_round jsonb;
  v_idx int;
  v_ch text;
  v_term text;
  v_prompt_label text;
  v_prompt_text text;
  v_masked text;
  v_form text;
  v_cn_key text;
  v_cn_count int;
  v_target_forms text[];
  v_correct_text text;
  v_used_keys text[];
  v_distractors text[];
  v_cand jsonb;
  v_opt_text text;
  v_opt_key text;
  v_shuffled text[];
  v_opts jsonb;
  v_i int;
  v_correct_pos int;
  v_correct_key text;
begin
  v_pool := public.duel_pool(p_syllabus, p_scope);
  if jsonb_array_length(coalesce(v_pool -> 'choice', '[]'::jsonb)) < 8
     or jsonb_array_length(coalesce(v_pool -> 'spell', '[]'::jsonb)) < 2 then
    raise exception 'pool_insufficient';
  end if;

  -- 默写候选随机抽 2 个（排除已用目标词）
  select coalesce(jsonb_agg(x.e), '[]'::jsonb) into v_spell_sel
  from (
    select a.e from jsonb_array_elements(v_pool -> 'spell') as a(e)
    where not ((a.e ->> 'id') = any(v_ex))
    order by random() limit 2
  ) x;
  select coalesce(array_agg(x.e ->> 'id'), '{}'::text[]) into v_spell_ids
  from jsonb_array_elements(v_spell_sel) as x(e);

  -- 选择题池排除已抽中的默写目标和已用目标词后，随机抽 3 个不同术语
  select coalesce(jsonb_agg(x.e), '[]'::jsonb) into v_choice_sel
  from (
    select c.e from jsonb_array_elements(v_pool -> 'choice') as c(e)
    where not ((c.e ->> 'id') = any(v_spell_ids))
      and not ((c.e ->> 'id') = any(v_ex))
    order by random() limit 3
  ) x;
  if jsonb_array_length(v_choice_sel) < 3 or jsonb_array_length(v_spell_sel) < 2 then
    raise exception 'draw_retry';
  end if;
  select coalesce(array_agg(x.e ->> 'id'), '{}'::text[]) into v_choice_ids
  from jsonb_array_elements(v_choice_sel) as x(e);
  v_all_ids := v_spell_ids || v_choice_ids;

  select array_agg(x.k order by random()) into v_kinds
  from unnest(v_kinds_src) as x(k);

  foreach v_kind in array v_kinds loop
    if v_kind = 'spell' then
      v_item := v_spell_sel -> v_sp_seen;
      v_sp_seen := v_sp_seen + 1;
    else
      v_item := v_choice_sel -> v_ch_seen;
      v_ch_seen := v_ch_seen + 1;
    end if;
    v_specs := v_specs || jsonb_build_array(jsonb_build_object('kind', v_kind, 'item', v_item));
  end loop;

  for v_idx in 0..4 loop
    v_spec := v_specs -> v_idx;
    v_kind := v_spec ->> 'kind';
    v_item := v_spec -> 'item';

    if v_kind = 'spell' then
      v_ch := btrim(coalesce(v_item ->> 'chinese', ''));
      v_masked := coalesce(v_item ->> 'def_masked', '');
      if v_ch <> '' and (btrim(v_masked) = '' or random() < 0.5) then
        v_prompt_label := '中文';
        v_prompt_text := v_ch;
      elsif btrim(v_masked) <> '' then
        v_prompt_label := '释义';
        v_prompt_text := v_masked;
      else
        v_prompt_label := '中文';
        v_prompt_text := v_ch;
      end if;
      if v_prompt_text = '' then
        raise exception 'draw_retry';
      end if;
      v_round := jsonb_build_object(
        'round_no', v_idx + 1, 'kind', 'spell',
        'prompt_label', v_prompt_label, 'prompt_text', v_prompt_text,
        'options', null, 'duration_ms', 30000,
        'term_id', v_item ->> 'id', 'correct_key', null,
        'correct_text', v_item ->> 'term'
      );
    else
      v_ch := coalesce(v_item ->> 'chinese', '');
      v_term := v_item ->> 'term';
      v_cn_key := public.duel_opt_key(v_ch);
      select count(*) into v_cn_count
      from jsonb_array_elements(v_pool -> 'choice') as c(e)
      where public.duel_opt_key(c.e ->> 'chinese') = v_cn_key;

      if v_cn_count = 1 and random() < 0.5 then
        v_form := 'c2t';
      else
        v_form := 't2c';
      end if;

      if v_form = 't2c' then
        v_prompt_label := '术语';
        v_prompt_text := v_term;
        v_correct_text := v_ch;
        v_target_forms := '{}'::text[];
      else
        v_prompt_label := '中文';
        v_prompt_text := v_ch;
        v_correct_text := v_term;
        select coalesce(array_agg(distinct f.form_normalized), '{}'::text[]) into v_target_forms
        from public.vocab_answer_forms f where f.term_id = v_item ->> 'id';
      end if;

      v_used_keys := array[public.duel_opt_key(v_correct_text)];
      v_distractors := '{}'::text[];

      for v_cand in
        select q.cand from (
          select c.e as cand,
            case
              when (c.e ->> 'paper') = (v_item ->> 'paper') and exists (
                select 1
                from jsonb_array_elements_text(coalesce(c.e -> 'units', '[]'::jsonb)) as cu(u)
                where cu.u = any (
                  select jsonb_array_elements_text(coalesce(v_item -> 'units', '[]'::jsonb))
                )
              ) then 1
              when (c.e ->> 'paper') = (v_item ->> 'paper') then 2
              else 3
            end as tier
          from jsonb_array_elements(v_pool -> 'choice') as c(e)
          where not ((c.e ->> 'id') = any(v_all_ids))
        ) q
        order by q.tier, random()
      loop
        if v_form = 't2c' then
          v_opt_text := v_cand ->> 'chinese';
        else
          v_opt_text := v_cand ->> 'term';
          if public.normalize_answer(v_opt_text) = any(v_target_forms) then
            continue;
          end if;
        end if;
        v_opt_key := public.duel_opt_key(v_opt_text);
        if v_opt_key = '' or v_opt_key = any(v_used_keys) then
          continue;
        end if;
        v_used_keys := array_append(v_used_keys, v_opt_key);
        v_distractors := array_append(v_distractors, v_opt_text);
        exit when coalesce(array_length(v_distractors, 1), 0) >= 3;
      end loop;
      if coalesce(array_length(v_distractors, 1), 0) < 3 then
        raise exception 'draw_retry';
      end if;

      select array_agg(t.x order by random()) into v_shuffled
      from (select x as x from unnest(array[v_correct_text] || v_distractors) as x) t;
      v_opts := '[]'::jsonb;
      for v_i in 1..4 loop
        v_opts := v_opts || jsonb_build_array(jsonb_build_object('k', chr(64 + v_i), 't', v_shuffled[v_i]));
      end loop;
      v_correct_pos := array_position(v_shuffled, v_correct_text);
      v_correct_key := chr(64 + v_correct_pos);

      v_round := jsonb_build_object(
        'round_no', v_idx + 1, 'kind', 'choice',
        'prompt_label', v_prompt_label, 'prompt_text', v_prompt_text,
        'options', v_opts, 'duration_ms', 20000,
        'term_id', v_item ->> 'id', 'correct_key', v_correct_key,
        'correct_text', v_correct_text
      );
    end if;
    v_out := v_out || jsonb_build_array(v_round);
  end loop;

  return v_out;
end $$;

-- 2.3 加赛题：优先默写（30s），可默写的目标词用尽则选择题（20s）；排除本场已用目标词
--     返回单题 json（不含 round_no）；无题可出返回 null（调用方走抽签兜底）
create or replace function public.duel_generate_tiebreak(
  p_syllabus text,
  p_scope jsonb,
  p_exclude text[]
)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_pool jsonb;
  v_ex text[] := coalesce(p_exclude, '{}'::text[]);
  v_item jsonb;
  v_ch text;
  v_masked text;
  v_label text;
  v_text text;
  v_term text;
  v_cn_key text;
  v_cn_count int;
  v_form text;
  v_target_forms text[];
  v_used_keys text[];
  v_distractors text[];
  v_cand jsonb;
  v_opt_text text;
  v_opt_key text;
  v_shuffled text[];
  v_opts jsonb;
  v_i int;
  v_correct_text text;
  v_correct_pos int;
  v_correct_key text;
begin
  v_pool := public.duel_pool(p_syllabus, p_scope);
  if v_pool is null then
    return null;
  end if;

  -- 1) 优先默写
  select a.e into v_item
  from jsonb_array_elements(coalesce(v_pool -> 'spell', '[]'::jsonb)) as a(e)
  where not ((a.e ->> 'id') = any(v_ex))
    and (btrim(coalesce(a.e ->> 'chinese', '')) <> '' or btrim(coalesce(a.e ->> 'def_masked', '')) <> '')
  order by random() limit 1;
  if v_item is not null then
    v_ch := btrim(coalesce(v_item ->> 'chinese', ''));
    v_masked := coalesce(v_item ->> 'def_masked', '');
    if v_ch <> '' and (btrim(v_masked) = '' or random() < 0.5) then
      v_label := '中文';
      v_text := v_ch;
    else
      v_label := '释义';
      v_text := v_masked;
    end if;
    return jsonb_build_object(
      'kind', 'spell', 'prompt_label', v_label, 'prompt_text', v_text,
      'options', null, 'duration_ms', 30000,
      'term_id', v_item ->> 'id', 'correct_key', null,
      'correct_text', v_item ->> 'term'
    );
  end if;

  -- 2) 默写词用尽 → 选择题（干扰项不要求未用过）
  select c.e into v_item
  from jsonb_array_elements(coalesce(v_pool -> 'choice', '[]'::jsonb)) as c(e)
  where not ((c.e ->> 'id') = any(v_ex))
    and btrim(coalesce(c.e ->> 'term', '')) <> ''
    and btrim(coalesce(c.e ->> 'chinese', '')) <> ''
  order by random() limit 1;
  if v_item is null then
    return null;
  end if;

  v_ch := v_item ->> 'chinese';
  v_term := v_item ->> 'term';
  v_cn_key := public.duel_opt_key(v_ch);
  select count(*) into v_cn_count
  from jsonb_array_elements(v_pool -> 'choice') as c(e)
  where public.duel_opt_key(c.e ->> 'chinese') = v_cn_key;

  if v_cn_count = 1 and random() < 0.5 then
    v_form := 'c2t';
  else
    v_form := 't2c';
  end if;

  if v_form = 't2c' then
    v_label := '术语';
    v_text := v_term;
    v_correct_text := v_ch;
    v_target_forms := '{}'::text[];
  else
    v_label := '中文';
    v_text := v_ch;
    v_correct_text := v_term;
    select coalesce(array_agg(distinct f.form_normalized), '{}'::text[]) into v_target_forms
    from public.vocab_answer_forms f where f.term_id = v_item ->> 'id';
  end if;

  v_used_keys := array[public.duel_opt_key(v_correct_text)];
  v_distractors := '{}'::text[];

  for v_cand in
    select q.cand from (
      select c.e as cand,
        case
          when (c.e ->> 'paper') = (v_item ->> 'paper') and exists (
            select 1
            from jsonb_array_elements_text(coalesce(c.e -> 'units', '[]'::jsonb)) as cu(u)
            where cu.u = any (
              select jsonb_array_elements_text(coalesce(v_item -> 'units', '[]'::jsonb))
            )
          ) then 1
          when (c.e ->> 'paper') = (v_item ->> 'paper') then 2
          else 3
        end as tier
      from jsonb_array_elements(v_pool -> 'choice') as c(e)
      where not ((c.e ->> 'id') = (v_item ->> 'id'))
    ) q
    order by q.tier, random()
  loop
    if v_form = 't2c' then
      v_opt_text := v_cand ->> 'chinese';
    else
      v_opt_text := v_cand ->> 'term';
      if public.normalize_answer(v_opt_text) = any(v_target_forms) then
        continue;
      end if;
    end if;
    v_opt_key := public.duel_opt_key(v_opt_text);
    if v_opt_key = '' or v_opt_key = any(v_used_keys) then
      continue;
    end if;
    v_used_keys := array_append(v_used_keys, v_opt_key);
    v_distractors := array_append(v_distractors, v_opt_text);
    exit when coalesce(array_length(v_distractors, 1), 0) >= 3;
  end loop;
  if coalesce(array_length(v_distractors, 1), 0) < 3 then
    return null;
  end if;

  select array_agg(t.x order by random()) into v_shuffled
  from (select x as x from unnest(array[v_correct_text] || v_distractors) as x) t;
  v_opts := '[]'::jsonb;
  for v_i in 1..4 loop
    v_opts := v_opts || jsonb_build_array(jsonb_build_object('k', chr(64 + v_i), 't', v_shuffled[v_i]));
  end loop;
  v_correct_pos := array_position(v_shuffled, v_correct_text);
  v_correct_key := chr(64 + v_correct_pos);

  return jsonb_build_object(
    'kind', 'choice', 'prompt_label', v_label, 'prompt_text', v_text,
    'options', v_opts, 'duration_ms', 20000,
    'term_id', v_item ->> 'id', 'correct_key', v_correct_key,
    'correct_text', v_correct_text
  );
end $$;

-- 2.4 同一套题按 salt 重排选择题选项（A-D 重排、correct_key 同步）
create or replace function public.cd_shuffle_round(p_round jsonb, p_salt text)
returns jsonb
language plpgsql immutable
set search_path = ''
as $$
declare
  v_opts jsonb;
  v_sorted jsonb;
  v_new jsonb := '[]'::jsonb;
  v_correct_text text;
  v_correct_key text;
  v_i int := 0;
  v_ent jsonb;
begin
  if coalesce(p_round ->> 'kind', '') <> 'choice' or p_round -> 'options' is null then
    return p_round;
  end if;
  v_opts := p_round -> 'options';
  select jsonb_agg(x.e order by md5(p_salt || ':' || (x.e ->> 't'))) into v_sorted
  from jsonb_array_elements(v_opts) x(e);
  select x.e ->> 't' into v_correct_text
  from jsonb_array_elements(v_opts) x(e)
  where x.e ->> 'k' = p_round ->> 'correct_key' limit 1;
  if v_correct_text is null then
    return p_round;
  end if;
  for v_ent in select x.e from jsonb_array_elements(v_sorted) x(e) loop
    v_i := v_i + 1;
    v_new := v_new || jsonb_build_array(jsonb_build_object('k', chr(64 + v_i), 't', v_ent ->> 't'));
    if v_ent ->> 't' = v_correct_text then
      v_correct_key := chr(64 + v_i);
    end if;
  end loop;
  return p_round || jsonb_build_object('options', v_new, 'correct_key', v_correct_key);
end $$;


-- ============================================================
-- 3. 修改后的既有函数（新拥有者：本文件）
-- ============================================================

-- 3.1 对局推进核心（从 duel_sync 抽出；调用方无需持锁，本函数自己加行锁）
create or replace function public.duel_tick(p_duel_id uuid)
returns void
language plpgsql security definer
set search_path = ''
as $$
declare
  v_duel public.duels;
  v_round public.duel_rounds;
  v_next public.duel_rounds;
  v_winner text;
  v_cd_format text;
  v_is_ko boolean := false;
  v_seed bigint;
  v_h public.duel_answers;
  v_g public.duel_answers;
  v_used int;
  v_exclude text[];
  v_tb jsonb;
  v_new_no smallint;
  v_rid uuid;
  v_seed_txt text;
  v_bit int;
begin
  select * into v_duel from public.duels d where d.id = p_duel_id for update;
  if not found or v_duel.status <> 'playing' then
    return;
  end if;
  select * into v_round from public.duel_rounds r
   where r.duel_id = p_duel_id and r.round_no = v_duel.current_round for update;
  if not found then
    return;
  end if;

  if v_round.state = 'open' and now() > v_round.deadline_at + interval '1 second' then
    perform public.duel_settle_p(p_duel_id, v_round.id);
    return;
  end if;
  if v_round.state <> 'revealed' or v_round.reveal_ends_at is null or now() < v_round.reveal_ends_at then
    return;
  end if;

  if v_duel.class_duel_id is not null then
    select cd.format into v_cd_format from public.class_duels cd where cd.id = v_duel.class_duel_id;
    v_is_ko := (v_cd_format = 'knockout');
  end if;

  -- 还有下一道常规题（或已排好的题）→ 开下一题
  if v_round.round_no < v_duel.rounds_total then
    select * into v_next from public.duel_rounds r
     where r.duel_id = p_duel_id and r.round_no = v_duel.current_round + 1 for update;
    if found and v_next.state = 'pending' then
      update public.duel_rounds r set state = 'open', started_at = now(),
        deadline_at = now() + r.duration_ms * interval '1 millisecond'
      where r.id = v_next.id;
      update public.duels d set current_round = v_next.round_no, rev = d.rev + 1, updated_at = now()
      where d.id = p_duel_id;
    end if;
    return;
  end if;

  -- 常规 5 题走完
  if v_round.round_no <= 5 then
    if v_duel.host_score > v_duel.guest_score then
      v_winner := 'host';
    elsif v_duel.guest_score > v_duel.host_score then
      v_winner := 'guest';
    elsif v_duel.host_time_ms < v_duel.guest_time_ms then
      v_winner := 'host';
    elsif v_duel.guest_time_ms < v_duel.host_time_ms then
      v_winner := 'guest';
    else
      v_winner := 'draw';
    end if;

    if v_winner = 'draw' and v_is_ko then
      -- 淘汰赛平局 → 追加加赛题（首个加赛题之前 rounds_total 仍为 5）
      select coalesce(array_agg(s.term_id), '{}'::text[]) into v_exclude
      from public.duel_round_secrets s join public.duel_rounds r on r.id = s.round_id
      where r.duel_id = p_duel_id;
      v_tb := public.duel_generate_tiebreak(v_duel.syllabus, v_duel.scope, v_exclude);
      if v_tb is null then
        -- 题池不足 → 抽签
        select cd.seed into v_seed from public.class_duels cd where cd.id = v_duel.class_duel_id;
        v_seed_txt := md5(coalesce(v_seed, 0)::text || ':' || p_duel_id::text);
        v_bit := (get_byte(decode(substr(v_seed_txt, 1, 2), 'hex'), 0) % 2);
        v_winner := case when v_bit = 0 then 'host' else 'guest' end;
        update public.duels d set status = 'finished', winner = v_winner, finish_reason = 'tiebreak',
          finished_at = now(), rev = d.rev + 1, updated_at = now() where d.id = p_duel_id;
        perform public.duel_award_xp(p_duel_id);
        return;
      end if;
      v_new_no := (v_duel.rounds_total + 1)::smallint;
      insert into public.duel_rounds (duel_id, round_no, kind, prompt_label, prompt_text, options, state, duration_ms)
      values (
        p_duel_id, v_new_no, v_tb ->> 'kind', v_tb ->> 'prompt_label', v_tb ->> 'prompt_text',
        case when jsonb_typeof(v_tb -> 'options') = 'array' then v_tb -> 'options' else null end,
        'open', (v_tb ->> 'duration_ms')::int
      ) returning id into v_rid;
      insert into public.duel_round_secrets (round_id, term_id, correct_key, correct_text)
      values (v_rid, v_tb ->> 'term_id', v_tb ->> 'correct_key', v_tb ->> 'correct_text');
      update public.duel_rounds r set started_at = now(),
        deadline_at = now() + r.duration_ms * interval '1 millisecond' where r.id = v_rid;
      update public.duels d set current_round = v_new_no, rounds_total = v_new_no,
        rev = d.rev + 1, updated_at = now() where d.id = p_duel_id;
      return;
    end if;

    update public.duels d set status = 'finished', winner = v_winner, finish_reason = 'rounds',
      finished_at = now(), rev = d.rev + 1, updated_at = now() where d.id = p_duel_id;
    perform public.duel_award_xp(p_duel_id);
    return;
  end if;

  -- 加赛题（round_no > 5）揭晓到点：按本题判定胜负
  select * into v_h from public.duel_answers a where a.round_id = v_round.id and a.user_id = v_duel.host_id;
  select * into v_g from public.duel_answers a where a.round_id = v_round.id and a.user_id = v_duel.guest_id;
  v_winner := null;
  if coalesce(v_h.is_correct, false) and coalesce(v_g.is_correct, false) then
    if v_h.elapsed_ms < v_g.elapsed_ms then
      v_winner := 'host';
    elsif v_g.elapsed_ms < v_h.elapsed_ms then
      v_winner := 'guest';
    end if;
  elsif coalesce(v_h.is_correct, false) then
    v_winner := 'host';
  elsif coalesce(v_g.is_correct, false) then
    v_winner := 'guest';
  end if;

  if v_winner is null then
    v_used := v_round.round_no - 5;
    if v_used < 3 then
      select coalesce(array_agg(s.term_id), '{}'::text[]) into v_exclude
      from public.duel_round_secrets s join public.duel_rounds r on r.id = s.round_id
      where r.duel_id = p_duel_id;
      v_tb := public.duel_generate_tiebreak(v_duel.syllabus, v_duel.scope, v_exclude);
      if v_tb is not null then
        v_new_no := (v_duel.rounds_total + 1)::smallint;
        insert into public.duel_rounds (duel_id, round_no, kind, prompt_label, prompt_text, options, state, duration_ms)
        values (
          p_duel_id, v_new_no, v_tb ->> 'kind', v_tb ->> 'prompt_label', v_tb ->> 'prompt_text',
          case when jsonb_typeof(v_tb -> 'options') = 'array' then v_tb -> 'options' else null end,
          'open', (v_tb ->> 'duration_ms')::int
        ) returning id into v_rid;
        insert into public.duel_round_secrets (round_id, term_id, correct_key, correct_text)
        values (v_rid, v_tb ->> 'term_id', v_tb ->> 'correct_key', v_tb ->> 'correct_text');
        update public.duel_rounds r set started_at = now(),
          deadline_at = now() + r.duration_ms * interval '1 millisecond' where r.id = v_rid;
        update public.duels d set current_round = v_new_no, rounds_total = v_new_no,
          rev = d.rev + 1, updated_at = now() where d.id = p_duel_id;
        return;
      end if;
    end if;
    -- 3 题仍未分（或题池不足）→ 抽签
    select cd.seed into v_seed from public.class_duels cd where cd.id = v_duel.class_duel_id;
    v_seed_txt := md5(coalesce(v_seed, 0)::text || ':' || p_duel_id::text);
    v_bit := (get_byte(decode(substr(v_seed_txt, 1, 2), 'hex'), 0) % 2);
    v_winner := case when v_bit = 0 then 'host' else 'guest' end;
  end if;

  update public.duels d set status = 'finished', winner = v_winner, finish_reason = 'tiebreak',
    finished_at = now(), rev = d.rev + 1, updated_at = now() where d.id = p_duel_id;
  perform public.duel_award_xp(p_duel_id);
end $$;

-- 3.2 发放对局 XP（改：支持 tiebreak；答对数只统计常规 5 题）
create or replace function public.duel_award_xp(p_duel_id uuid)
returns void
language plpgsql security definer
set search_path = ''
as $$
declare
  v_duel public.duels;
  v_day date;
  v_rec record;
  v_corr int;
  v_raw int;
  v_used_duel int;
  v_used_total int;
  v_grant int;
  v_is_win boolean;
begin
  select * into v_duel from public.duels d where d.id = p_duel_id;
  if not found or v_duel.status <> 'finished' or v_duel.finish_reason not in ('rounds', 'tiebreak') then
    return;
  end if;
  v_day := (v_duel.finished_at at time zone 'Asia/Shanghai')::date;

  for v_rec in
    select t.ord, t.uid from (
      values
        (1, v_duel.host_id::uuid),
        (2, v_duel.guest_id::uuid)
    ) as t(ord, uid)
    order by t.ord
  loop
    if v_rec.uid is null then
      continue;
    end if;
    select count(*)::int into v_corr
    from public.duel_answers a join public.duel_rounds r on r.id = a.round_id
    where a.duel_id = p_duel_id and a.user_id = v_rec.uid and a.is_correct and r.round_no <= 5;
    if v_corr <= 0 then
      continue;
    end if;
    if v_duel.winner = 'draw' then
      v_raw := public.duel_xp_of(v_corr, true);
      v_is_win := false;
    elsif (v_duel.winner = 'host' and v_rec.uid = v_duel.host_id)
       or (v_duel.winner = 'guest' and v_rec.uid = v_duel.guest_id) then
      v_raw := public.duel_xp_of(v_corr, false);
      v_is_win := true;
    else
      continue;
    end if;
    if v_raw <= 0 then
      continue;
    end if;

    -- 幂等：同一局同一人只发一次
    if exists (
      select 1 from public.xp_events x
      where x.user_id = v_rec.uid and x.kind = 'duel_complete' and x.session_id = p_duel_id
    ) then
      continue;
    end if;

    select coalesce(sum(x.xp), 0)::int into v_used_duel
    from public.xp_events x
    where x.user_id = v_rec.uid and x.day_key = v_day and x.kind = 'duel_complete';
    select coalesce(sum(x.xp), 0)::int into v_used_total
    from public.xp_events x
    where x.user_id = v_rec.uid and x.day_key = v_day;

    v_grant := least(greatest(v_raw, 0), greatest(0, 200 - v_used_duel), greatest(0, 400 - v_used_total));

    insert into public.xp_events (user_id, event_id, kind, item_id, mode, correct, score, elapsed_ms, answered_at, day_key, session_id, xp)
    values (
      v_rec.uid, gen_random_uuid(), 'duel_complete', 'duel:' || p_duel_id::text, 'duel',
      v_is_win, 1, null, v_duel.finished_at, v_day, p_duel_id, v_grant
    );
  end loop;
end $$;

-- 3.3 快照（改：duel json 加 rounds_total / class_duel_id；XP 提示含加赛决胜）
create or replace function public.duel_build_snapshot(p_duel_id uuid, p_uid uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_duel public.duels;
  v_seat text;
  v_round public.duel_rounds;
  v_round_json jsonb := null;
  v_rounds_json jsonb := null;
  v_xp jsonb := null;
  v_my_score int;
  v_opp_score int;
  v_my_time bigint;
  v_opp_time bigint;
  v_regular_score int := 0;
  v_raw int := 0;
  v_granted int := 0;
begin
  select * into v_duel from public.duels d where d.id = p_duel_id;
  if not found then
    return null;
  end if;
  if v_duel.host_id = p_uid then
    v_seat := 'host';
  elsif v_duel.guest_id = p_uid then
    v_seat := 'guest';
  else
    return null;
  end if;

  if v_seat = 'host' then
    v_my_score := v_duel.host_score;
    v_opp_score := coalesce(v_duel.guest_score, 0);
    v_my_time := v_duel.host_time_ms;
    v_opp_time := coalesce(v_duel.guest_time_ms, 0);
  else
    v_my_score := v_duel.guest_score;
    v_opp_score := v_duel.host_score;
    v_my_time := v_duel.guest_time_ms;
    v_opp_time := v_duel.host_time_ms;
  end if;

  if v_duel.current_round > 0 then
    select * into v_round from public.duel_rounds r
    where r.duel_id = p_duel_id and r.round_no = v_duel.current_round;
    if found then
      v_round_json := public.duel_round_view(v_round, v_duel, p_uid);
    end if;
  end if;

  if v_duel.status = 'finished' then
    select coalesce(jsonb_agg(public.duel_round_view(r, v_duel, p_uid) order by r.round_no), '[]'::jsonb)
    into v_rounds_json
    from public.duel_rounds r
    where r.duel_id = p_duel_id and r.state = 'revealed';
  end if;

  if v_duel.status = 'finished' and v_duel.finish_reason in ('rounds', 'tiebreak') then
    select count(*)::int into v_regular_score
    from public.duel_answers a join public.duel_rounds r on r.id = a.round_id
    where a.duel_id = p_duel_id and a.user_id = p_uid and a.is_correct and r.round_no <= 5;
    if v_duel.winner = 'draw' then
      v_raw := public.duel_xp_of(v_regular_score, true);
    elsif v_duel.winner = v_seat then
      v_raw := public.duel_xp_of(v_regular_score, false);
    end if;
    select coalesce(max(x.xp), 0) into v_granted
    from public.xp_events x
    where x.user_id = p_uid and x.kind = 'duel_complete' and x.session_id = p_duel_id;
    v_xp := jsonb_build_object('raw', v_raw, 'granted', v_granted);
  end if;

  return jsonb_build_object(
    'server_now', now(),
    'duel', jsonb_build_object(
      'id', v_duel.id, 'code', v_duel.code, 'status', v_duel.status,
      'syllabus', v_duel.syllabus, 'scope', v_duel.scope,
      'my_seat', v_seat,
      'opponent_joined', v_duel.guest_id is not null,
      'host_ready', v_duel.host_ready_at is not null,
      'guest_ready', v_duel.guest_ready_at is not null,
      'my_score', v_my_score, 'opp_score', v_opp_score,
      'my_time_ms', v_my_time, 'opp_time_ms', v_opp_time,
      'current_round', v_duel.current_round,
      'rounds_total', v_duel.rounds_total,
      'class_duel_id', v_duel.class_duel_id,
      'winner', v_duel.winner, 'finish_reason', v_duel.finish_reason,
      'expired', (v_duel.status = 'cancelled' and now() > v_duel.expires_at),
      'rev', v_duel.rev,
      'expires_at', v_duel.expires_at
    ),
    'round', v_round_json,
    'rounds', v_rounds_json,
    'xp_award', v_xp
  );
end $$;

-- 3.4 对局同步（改：内部改调 duel_tick，支持加赛）
create or replace function public.duel_sync(p_duel_id uuid)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_duel public.duels;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;
  select * into v_duel from public.duels d where d.id = p_duel_id;
  if not found then
    raise exception 'room_not_found';
  end if;
  if v_duel.host_id <> v_uid and v_duel.guest_id is distinct from v_uid then
    raise exception 'not_participant';
  end if;

  if v_duel.status = 'waiting' then
    if now() > v_duel.expires_at then
      update public.duels d set status = 'cancelled', rev = d.rev + 1, updated_at = now()
      where d.id = p_duel_id and d.status = 'waiting';
    end if;
    return public.duel_build_snapshot(p_duel_id, v_uid);
  end if;

  perform public.duel_tick(p_duel_id);
  return public.duel_build_snapshot(p_duel_id, v_uid);
end $$;

-- 3.5 离开 / 认输（改：课堂赛禁止认输）
create or replace function public.duel_leave(p_duel_id uuid)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_duel public.duels;
  v_round public.duel_rounds;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;
  select * into v_duel from public.duels d where d.id = p_duel_id for update;
  if not found then
    raise exception 'room_not_found';
  end if;
  if v_duel.host_id <> v_uid and v_duel.guest_id is distinct from v_uid then
    raise exception 'not_participant';
  end if;
  if v_duel.class_duel_id is not null then
    raise exception 'class_duel_no_forfeit';
  end if;

  if v_duel.status in ('finished', 'cancelled') then
    return jsonb_build_object('ok', true);
  end if;

  if v_duel.status = 'waiting' then
    if v_uid = v_duel.host_id then
      update public.duels d set status = 'cancelled', rev = d.rev + 1, updated_at = now() where d.id = p_duel_id;
    else
      update public.duels d set guest_id = null, guest_ready_at = null, rev = d.rev + 1, updated_at = now() where d.id = p_duel_id;
    end if;
    return jsonb_build_object('ok', true);
  end if;

  select * into v_round from public.duel_rounds r
  where r.duel_id = p_duel_id and r.round_no = v_duel.current_round for update;
  if found then
    perform public.duel_settle_p(p_duel_id, v_round.id);
  end if;
  update public.duels d set
    status = 'finished', finish_reason = 'forfeit',
    winner = case when v_uid = d.host_id then 'guest' else 'host' end,
    finished_at = now(), rev = d.rev + 1, updated_at = now()
  where d.id = p_duel_id;
  return jsonb_build_object('ok', true);
end $$;


-- ============================================================
-- 4. 课堂赛内部函数
-- ============================================================

-- 4.1 圆桌轮转法排单循环赛程：返回 [[{a,b},...], ...]（b 为 null 表示 a 轮空）
create or replace function public.cd_round_robin_schedule(p_seed bigint, p_players uuid[])
returns jsonb
language plpgsql immutable
set search_path = ''
as $$
declare
  v_n int := coalesce(array_length(p_players, 1), 0);
  v_arr uuid[];
  v_tmp uuid[];
  v_tot int;
  v_rounds jsonb := '[]'::jsonb;
  v_r int; v_i int; v_m int;
  v_pairs jsonb;
  v_a uuid; v_b uuid;
begin
  if v_n < 2 then
    return '[]'::jsonb;
  end if;
  select array_agg(x.uid order by md5(p_seed::text || ':' || x.uid::text))
  into v_arr from unnest(p_players) as x(uid);
  if v_n % 2 = 1 then
    v_arr := array_append(v_arr, null::uuid);
  end if;
  v_m := array_length(v_arr, 1);
  v_tot := case when v_n % 2 = 0 then v_n - 1 else v_n end;

  for v_r in 1 .. v_tot loop
    v_pairs := '[]'::jsonb;
    for v_i in 1 .. v_m / 2 loop
      v_a := v_arr[v_i];
      v_b := v_arr[v_m + 1 - v_i];
      if v_a is null then
        v_a := v_b; v_b := null;
      end if;
      v_pairs := v_pairs || jsonb_build_array(jsonb_build_object('a', v_a, 'b', v_b));
    end loop;
    v_rounds := v_rounds || jsonb_build_array(v_pairs);
    -- 固定第 1 位，其余顺时针转一格
    v_tmp := array[v_arr[1], v_arr[v_m]];
    for v_i in 2 .. v_m - 1 loop
      v_tmp := array_append(v_tmp, v_arr[v_i]);
    end loop;
    v_arr := v_tmp;
  end loop;
  return v_rounds;
end $$;

-- 4.2 当堂排名（返回按名次排好的数组；积分小数一位）
create or replace function public.cd_standings(p_cd uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_cd public.class_duels;
  v_res jsonb;
begin
  select * into v_cd from public.class_duels c where c.id = p_cd;
  if not found then
    return '[]'::jsonb;
  end if;

  if v_cd.format = 'knockout' then
    with base as (
      select p.user_id, p.name, p.status, p.seed, p.points, p.correct_total, p.correct_time_ms, p.bye_count,
        (p.status = 'active' and not exists (
          select 1 from public.class_duel_matches m
          where m.class_duel_id = p_cd and m.result in ('a', 'b')
            and ((m.result = 'a' and m.player_b = p.user_id) or (m.result = 'b' and m.player_a = p.user_id))
        )) as alive,
        coalesce((select min(m.round_no) from public.class_duel_matches m
          where m.class_duel_id = p_cd and m.result in ('a', 'b')
            and ((m.result = 'a' and m.player_b = p.user_id) or (m.result = 'b' and m.player_a = p.user_id))), 99) as lost_round
      from public.class_duel_players p where p.class_duel_id = p_cd
    ), ranked as (
      select b.*,
        row_number() over (order by (b.status = 'removed') asc, b.lost_round desc, b.seed asc, b.user_id asc) as rn,
        rank() over (order by (b.status = 'removed') asc, b.lost_round desc) as rk
      from base b
    )
    select jsonb_agg(jsonb_build_object(
      'rank', r.rk, 'user_id', r.user_id, 'name', r.name, 'points', r.points,
      'correct_total', r.correct_total, 'correct_time_ms', r.correct_time_ms,
      'alive', r.alive, 'bye_count', r.bye_count, 'seed', r.seed,
      'status', r.status, 'removed', (r.status = 'removed')
    ) order by r.rn)
    into v_res from ranked r;

  elsif v_cd.format = 'roundrobin' then
    with base as (
      select p.user_id, p.name, p.status, p.seed, p.points, p.correct_total, p.correct_time_ms, p.bye_count,
        coalesce((
          select sum(case when m.player_a = p.user_id then m.points_a else m.points_b end)
          from public.class_duel_matches m
          where m.class_duel_id = p_cd and m.player_b is not null and m.result is not null
            and (m.player_a = p.user_id or m.player_b = p.user_id)
            and exists (select 1 from public.class_duel_players q where q.class_duel_id = p_cd
              and q.user_id = case when m.player_a = p.user_id then m.player_b else m.player_a end
              and q.points = p.points)
        ), 0) as mini
      from public.class_duel_players p where p.class_duel_id = p_cd
    ), ranked as (
      select b.*,
        row_number() over (order by b.points desc, b.mini desc,
          case when v_cd.same_set then b.correct_total else 0 end desc,
          case when v_cd.same_set then b.correct_time_ms else 0 end asc,
          b.seed asc, b.user_id asc) as rn,
        rank() over (order by b.points desc, b.mini desc,
          case when v_cd.same_set then b.correct_total else 0 end desc,
          case when v_cd.same_set then b.correct_time_ms else 0 end asc) as rk
      from base b
    )
    select jsonb_agg(jsonb_build_object(
      'rank', r.rk, 'user_id', r.user_id, 'name', r.name, 'points', r.points,
      'correct_total', r.correct_total, 'correct_time_ms', r.correct_time_ms,
      'alive', (r.status = 'active'), 'bye_count', r.bye_count, 'seed', r.seed,
      'status', r.status, 'removed', (r.status = 'removed')
    ) order by r.rn)
    into v_res from ranked r;

  else
    with base as (
      select p.user_id, p.name, p.status, p.seed, p.points, p.correct_total, p.correct_time_ms, p.bye_count,
        coalesce((
          select sum(op.points)
          from public.class_duel_matches m
          join public.class_duel_players op
            on op.class_duel_id = m.class_duel_id
           and op.user_id = case when m.player_a = p.user_id then m.player_b else m.player_a end
          where m.class_duel_id = p_cd and m.result in ('a', 'b', 'draw') and m.player_b is not null
            and (m.player_a = p.user_id or m.player_b = p.user_id)
        ), 0) as buchholz
      from public.class_duel_players p where p.class_duel_id = p_cd
    ), ranked as (
      select b.*,
        row_number() over (order by b.points desc, b.buchholz desc,
          case when v_cd.same_set then b.correct_total else 0 end desc,
          case when v_cd.same_set then b.correct_time_ms else 0 end asc,
          b.seed asc, b.user_id asc) as rn,
        rank() over (order by b.points desc, b.buchholz desc,
          case when v_cd.same_set then b.correct_total else 0 end desc,
          case when v_cd.same_set then b.correct_time_ms else 0 end asc) as rk
      from base b
    )
    select jsonb_agg(jsonb_build_object(
      'rank', r.rk, 'user_id', r.user_id, 'name', r.name, 'points', r.points,
      'correct_total', r.correct_total, 'correct_time_ms', r.correct_time_ms,
      'alive', (r.status = 'active'), 'bye_count', r.bye_count, 'seed', r.seed,
      'status', r.status, 'removed', (r.status = 'removed')
    ) order by r.rn)
    into v_res from ranked r;
  end if;
  return coalesce(v_res, '[]'::jsonb);
end $$;

-- 4.3 生成某一轮的对阵（含轮空；单循环从 schedule 取）
create or replace function public.cd_make_matches(p_cd uuid, p_round int)
returns void
language plpgsql security definer
set search_path = ''
as $$
declare
  v_cd public.class_duels;
  v_ids uuid[];
  v_bye uuid;
  v_i int; v_n int;
  v_a uuid; v_b uuid;
  v_e jsonb;
  v_mno int := 0;
  v_played boolean;
  v_found boolean;
begin
  select * into v_cd from public.class_duels c where c.id = p_cd;

  if v_cd.format = 'roundrobin' then
    for v_e in select x.e from jsonb_array_elements(coalesce(v_cd.schedule -> (p_round - 1), '[]'::jsonb)) as x(e) loop
      v_a := (v_e ->> 'a')::uuid;
      v_b := (v_e ->> 'b')::uuid;
      if v_a is not null and not exists (select 1 from public.class_duel_players p where p.class_duel_id = p_cd and p.user_id = v_a and p.status = 'active') then
        v_a := null;
      end if;
      if v_b is not null and not exists (select 1 from public.class_duel_players p where p.class_duel_id = p_cd and p.user_id = v_b and p.status = 'active') then
        v_b := null;
      end if;
      if v_a is null and v_b is null then
        continue;
      end if;
      v_mno := v_mno + 1;
      if v_a is null or v_b is null then
        v_a := coalesce(v_a, v_b);
        insert into public.class_duel_matches (class_duel_id, round_no, match_no, player_a, player_b, result, points_a, points_b, finished_at)
        values (p_cd, p_round, v_mno, v_a, null, 'bye', 1, 0, now());
        update public.class_duel_players p set points = p.points + 1, bye_count = p.bye_count + 1
        where p.class_duel_id = p_cd and p.user_id = v_a;
      else
        insert into public.class_duel_matches (class_duel_id, round_no, match_no, player_a, player_b)
        values (p_cd, p_round, v_mno, v_a, v_b);
      end if;
    end loop;
    return;
  end if;

  if v_cd.format = 'knockout' then
    -- 存活者（还没输过）按 seed+round_no 重洗
    select array_agg(x.uid order by md5(v_cd.seed::text || ':' || p_round::text || ':' || x.uid::text))
    into v_ids from (
      select p.user_id as uid from public.class_duel_players p
      where p.class_duel_id = p_cd and p.status = 'active'
        and not exists (
          select 1 from public.class_duel_matches m
          where m.class_duel_id = p_cd and m.result in ('a', 'b')
            and ((m.result = 'a' and m.player_b = p.user_id) or (m.result = 'b' and m.player_a = p.user_id))
        )
    ) x;
  else
    -- 瑞士轮：积分 → 布赫兹 →（同题）答对/用时 → seed
    select array_agg(s.user_id) into v_ids from (
      select p.user_id, p.points,
        coalesce((select sum(op.points) from public.class_duel_matches m
          join public.class_duel_players op on op.class_duel_id = m.class_duel_id
           and op.user_id = case when m.player_a = p.user_id then m.player_b else m.player_a end
          where m.class_duel_id = p_cd and m.result in ('a', 'b', 'draw') and m.player_b is not null
            and (m.player_a = p.user_id or m.player_b = p.user_id)), 0) as buchholz,
        p.correct_total, p.correct_time_ms, p.seed, p.bye_count
      from public.class_duel_players p where p.class_duel_id = p_cd and p.status = 'active'
      order by p.points desc, buchholz desc,
        case when v_cd.same_set then p.correct_total else 0 end desc,
        case when v_cd.same_set then p.correct_time_ms else 0 end asc,
        p.seed asc, p.user_id asc
    ) s;
  end if;

  v_n := coalesce(array_length(v_ids, 1), 0);
  if v_n < 2 then
    return;
  end if;

  if v_n % 2 = 1 then
    v_bye := null;
    if v_cd.format = 'swiss' then
      -- 最低分且没轮空过的人轮空；都轮空过则给最低分者
      for v_i in reverse v_n .. 1 loop
        if (select p.bye_count from public.class_duel_players p where p.class_duel_id = p_cd and p.user_id = v_ids[v_i]) = 0 then
          v_bye := v_ids[v_i];
          exit;
        end if;
        v_bye := v_ids[v_i];
      end loop;
    else
      v_bye := v_ids[v_n];
    end if;
    v_ids := array_remove(v_ids, v_bye);
    v_mno := v_mno + 1;
    insert into public.class_duel_matches (class_duel_id, round_no, match_no, player_a, player_b, result, points_a, points_b, finished_at)
    values (p_cd, p_round, v_mno, v_bye, null, 'bye', 1, 0, now());
    update public.class_duel_players p set points = p.points + 1, bye_count = p.bye_count + 1
    where p.class_duel_id = p_cd and p.user_id = v_bye;
  end if;

  -- 贪心配对：按排序取最靠前未配对的 P，按顺序找没交过手的对手；全交过手则重赛
  v_n := coalesce(array_length(v_ids, 1), 0);
  while v_n >= 2 loop
    v_a := v_ids[1];
    v_b := v_ids[2];
    for v_i in 2 .. v_n loop
      v_played := exists (
        select 1 from public.class_duel_matches m
        where m.class_duel_id = p_cd and m.player_b is not null
          and ((m.player_a = v_a and m.player_b = v_ids[v_i]) or (m.player_a = v_ids[v_i] and m.player_b = v_a))
      );
      if not v_played then
        v_b := v_ids[v_i];
        exit;
      end if;
    end loop;
    v_mno := v_mno + 1;
    insert into public.class_duel_matches (class_duel_id, round_no, match_no, player_a, player_b)
    values (p_cd, p_round, v_mno, v_a, v_b);
    v_ids := array_remove(v_ids, v_a);
    v_ids := array_remove(v_ids, v_b);
    v_n := coalesce(array_length(v_ids, 1), 0);
  end loop;
end $$;

-- 4.4 课堂赛快照（教师端 / 学生端共用；me 部分按视角）
create or replace function public.cd_build_snapshot(p_cd uuid, p_uid uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_cd public.class_duels;
  v_live public.live_sessions;
  v_joined int; v_n int; v_active int; v_est int; v_r int;
  v_pool jsonb; v_have_c int; v_have_s int; v_need_c int; v_need_s int; v_ok boolean;
  v_matches jsonb := '[]'::jsonb;
  v_standings jsonb;
  v_roster jsonb;
  v_me jsonb;
  v_me_row public.class_duel_players;
  v_my_duel uuid;
  v_review jsonb := null;
  v_sets jsonb;
  v_adv jsonb := '[]'::jsonb;
  v_elim jsonb := '[]'::jsonb;
  v_my_rank int;
begin
  select * into v_cd from public.class_duels c where c.id = p_cd;
  if not found then
    return null;
  end if;
  select * into v_live from public.live_sessions s where s.id = v_cd.live_session_id;
  select count(*)::int into v_joined from public.live_participants lp where lp.session_id = v_cd.live_session_id;
  select count(*) filter (where p.status = 'active')::int, count(*)::int into v_active, v_n
  from public.class_duel_players p where p.class_duel_id = p_cd;

  v_est := case when v_cd.status = 'lobby' then greatest(v_joined, 2) else greatest(v_active, 2) end;
  v_r := public.cd_rounds_for(v_cd.format, v_est, coalesce(v_cd.rounds_total, 3));
  if v_r is null or v_r < 1 then v_r := 1; end if;
  v_need_c := case when v_cd.same_set then 3 * v_r else 3 end;
  v_need_s := case when v_cd.same_set then 2 * v_r else 2 end;
  v_pool := public.duel_pool(v_cd.syllabus, v_cd.scope);
  v_have_c := jsonb_array_length(coalesce(v_pool -> 'choice', '[]'::jsonb));
  v_have_s := jsonb_array_length(coalesce(v_pool -> 'spell', '[]'::jsonb));
  v_ok := (v_have_c >= greatest(v_need_c, 8)) and (v_have_s >= greatest(v_need_s, 2)) and (v_est >= 2);

  select coalesce(jsonb_agg(jsonb_build_object(
      'round_no', m.round_no, 'match_no', m.match_no,
      'a', m.player_a, 'b', m.player_b,
      'a_name', pa.name, 'b_name', pb.name,
      'state', case
         when m.result = 'bye' then 'bye'
         when d.id is not null and d.status in ('finished', 'cancelled') then 'done'
         when d.id is not null and d.current_round > 5 then 'tiebreak'
         when d.id is not null then 'playing'
         else 'pending' end,
      'duel_id', m.duel_id,
      'score_a', coalesce(d.host_score, 0), 'score_b', coalesce(d.guest_score, 0),
      'result', m.result, 'points_a', m.points_a, 'points_b', m.points_b,
      'finished', m.result is not null
    ) order by m.match_no), '[]'::jsonb)
  into v_matches
  from public.class_duel_matches m
  left join public.class_duel_players pa on pa.class_duel_id = m.class_duel_id and pa.user_id = m.player_a
  left join public.class_duel_players pb on pb.class_duel_id = m.class_duel_id and pb.user_id = m.player_b
  left join public.duels d on d.id = m.duel_id
  where m.class_duel_id = p_cd and m.round_no = v_cd.current_round;

  v_standings := public.cd_standings(p_cd);

  select coalesce(jsonb_agg(jsonb_build_object('user_id', lp.user_id, 'name', lp.name) order by lp.joined_at, lp.user_id), '[]'::jsonb)
  into v_roster
  from public.live_participants lp where lp.session_id = v_cd.live_session_id;

  -- 淘汰赛：本轮已晋级的（含轮空）/已淘汰的
  if v_cd.format = 'knockout' and v_cd.current_round > 0 then
    select coalesce(jsonb_agg(x.uid::text), '[]'::jsonb) into v_adv from (
      select case when m.result = 'a' then m.player_a when m.result = 'b' then m.player_b when m.result = 'bye' then m.player_a end as uid
      from public.class_duel_matches m where m.class_duel_id = p_cd and m.round_no = v_cd.current_round and m.result in ('a', 'b', 'bye')
    ) x where x.uid is not null;
    select coalesce(jsonb_agg(x.uid::text), '[]'::jsonb) into v_elim from (
      select case when m.result = 'a' then m.player_b when m.result = 'b' then m.player_a end as uid
      from public.class_duel_matches m where m.class_duel_id = p_cd and m.round_no = v_cd.current_round and m.result in ('a', 'b')
    ) x where x.uid is not null;
  end if;

  -- 讲评：仅教师端、且最近一轮已结束（round_over / finished）
  if v_cd.host_id = p_uid and v_cd.status in ('round_over', 'finished') and v_cd.current_round > 0 then
    select coalesce(jsonb_agg(jsonb_build_object(
        'match_no', m.match_no, 'a_name', pa.name, 'b_name', pb.name,
        'rounds', coalesce((
          select jsonb_agg(jsonb_build_object(
              'round_no', r.round_no, 'kind', r.kind, 'prompt_label', r.prompt_label, 'prompt_text', r.prompt_text,
              'options', r.options, 'correct_key', s.correct_key, 'correct_text', s.correct_text,
              'a_correct', coalesce((select a.is_correct from public.duel_answers a where a.round_id = r.id and a.user_id = m.player_a), false),
              'b_correct', coalesce((select a.is_correct from public.duel_answers a where a.round_id = r.id and a.user_id = m.player_b), false),
              'a_answer', (select a.answer from public.duel_answers a where a.round_id = r.id and a.user_id = m.player_a),
              'b_answer', (select a.answer from public.duel_answers a where a.round_id = r.id and a.user_id = m.player_b)
            ) order by r.round_no)
          from public.duel_rounds r
          join public.duel_round_secrets s on s.round_id = r.id
          where r.duel_id = m.duel_id and r.round_no <= 5 and r.state = 'revealed'), '[]'::jsonb)
      ) order by m.match_no), '[]'::jsonb)
    into v_sets
    from public.class_duel_matches m
    left join public.class_duel_players pa on pa.class_duel_id = m.class_duel_id and pa.user_id = m.player_a
    left join public.class_duel_players pb on pb.class_duel_id = m.class_duel_id and pb.user_id = m.player_b
    where m.class_duel_id = p_cd and m.round_no = v_cd.current_round and m.duel_id is not null;
    v_review := jsonb_build_object('round_no', v_cd.current_round, 'sets', coalesce(v_sets, '[]'::jsonb));
  end if;

  -- 我的视角
  select * into v_me_row from public.class_duel_players p where p.class_duel_id = p_cd and p.user_id = p_uid;
  select m.duel_id into v_my_duel from public.class_duel_matches m
  where m.class_duel_id = p_cd and m.round_no = v_cd.current_round and (m.player_a = p_uid or m.player_b = p_uid)
  limit 1;
  select (s ->> 'rank')::int into v_my_rank from jsonb_array_elements(v_standings) s
  where s ->> 'user_id' = p_uid::text limit 1;
  v_me := jsonb_build_object(
    'user_id', p_uid,
    'is_player', (v_me_row.user_id is not null),
    'name', v_me_row.name,
    'alive', coalesce((select (s ->> 'alive')::boolean from jsonb_array_elements(v_standings) s where s ->> 'user_id' = p_uid::text limit 1), false),
    'removed', coalesce(v_me_row.status = 'removed', false),
    'points', coalesce(v_me_row.points, 0),
    'correct_total', coalesce(v_me_row.correct_total, 0),
    'correct_time_ms', coalesce(v_me_row.correct_time_ms, 0),
    'rank', v_my_rank,
    'duel_id', v_my_duel
  );

  return jsonb_build_object(
    'server_now', now(),
    'id', v_cd.id,
    'live_session_id', v_cd.live_session_id,
    'host_id', v_cd.host_id,
    'is_host', (v_cd.host_id = p_uid),
    'status', v_cd.status,
    'format', v_cd.format,
    'same_set', v_cd.same_set,
    'syllabus', v_cd.syllabus,
    'scope', v_cd.scope,
    'rounds_total', v_cd.rounds_total,
    'current_round', v_cd.current_round,
    'round_opens_at', v_cd.round_opens_at,
    'joined_count', v_joined,
    'total_players', v_n,
    'active_players', v_active,
    'rev', v_cd.rev,
    'roster', v_roster,
    'pool', jsonb_build_object('ok', v_ok, 'need_choice', v_need_c, 'need_dict', v_need_s,
                               'have_choice', v_have_c, 'have_dict', v_have_s,
                               'enough_summary', v_ok and (v_have_c >= greatest(v_need_c, 8)) and (v_have_s >= greatest(v_need_s, 2))),
    'matches', v_matches,
    'standings', v_standings,
    'me', v_me,
    'advanced', v_adv,
    'eliminated', v_elim,
    'review', v_review
  );
end $$;

-- 4.5 给某一轮的各场生成对局与题目（调用方须已持有 class_duels 行锁）
create or replace function public.cd_begin_round(p_cd uuid)
returns void
language plpgsql security definer
set search_path = ''
as $$
declare
  v_cd public.class_duels;
  v_used text[];
  v_tpl jsonb;
  v_set jsonb;
  v_item jsonb;
  v_m record;
  v_did uuid;
  v_rid uuid;
  v_code text;
  v_try int; v_i int; v_attempt int;
  v_alpha text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
begin
  select * into v_cd from public.class_duels c where c.id = p_cd;
  if v_cd.status <> 'running' or v_cd.current_round = 0 then
    return;
  end if;
  if not exists (
    select 1 from public.class_duel_matches m
    where m.class_duel_id = p_cd and m.round_no = v_cd.current_round and m.player_b is not null and m.duel_id is null
  ) then
    return;
  end if;

  -- 本场已用过的目标词（之前各轮）
  select coalesce(array_agg(distinct s.term_id), '{}'::text[]) into v_used
  from public.duel_round_secrets s
  join public.duel_rounds r on r.id = s.round_id
  join public.duels d on d.id = r.duel_id
  where d.class_duel_id = p_cd;

  -- 同题：本轮只出一套
  if v_cd.same_set then
    for v_attempt in 1 .. 3 loop
      begin
        v_tpl := public.duel_generate_set_for(v_cd.syllabus, v_cd.scope, v_used);
        exit;
      exception when raise_exception then
        if sqlerrm not in ('draw_retry', 'pool_insufficient') then raise; end if;
        v_tpl := null;
      end;
    end loop;
    if v_tpl is null then
      raise exception 'cd_draw_failed';
    end if;
  end if;

  for v_m in
    select m.* from public.class_duel_matches m
    where m.class_duel_id = p_cd and m.round_no = v_cd.current_round and m.player_b is not null and m.duel_id is null
    order by m.match_no
  loop
    if v_cd.same_set then
      v_set := v_tpl;
    else
      v_set := null;
      for v_attempt in 1 .. 3 loop
        begin
          v_set := public.duel_generate_set_for(v_cd.syllabus, v_cd.scope, v_used);
          exit;
        exception when raise_exception then
          if sqlerrm not in ('draw_retry', 'pool_insufficient') then raise; end if;
          v_set := null;
        end;
      end loop;
      if v_set is null then
        raise exception 'cd_draw_failed';
      end if;
    end if;

    -- 建对局（房码 6 位，冲突重试）
    v_did := null;
    for v_try in 1 .. 20 loop
      v_code := '';
      for v_i in 1 .. 6 loop
        v_code := v_code || substr(v_alpha, 1 + floor(random() * length(v_alpha))::int, 1);
      end loop;
      begin
        insert into public.duels (code, syllabus, scope, host_id, guest_id, status, class_duel_id, rounds_total, expires_at)
        values (v_code, v_cd.syllabus, v_cd.scope, v_m.player_a, v_m.player_b, 'waiting', p_cd, 5, now() + interval '2 hours')
        returning id into v_did;
        exit;
      exception when unique_violation then
        v_did := null;
      end;
    end loop;
    if v_did is null then
      raise exception 'duel_code_failed';
    end if;

    -- 写 5 题 + 答案
    for v_i in 0 .. 4 loop
      v_item := v_set -> v_i;
      if v_cd.same_set then
        v_item := public.cd_shuffle_round(v_item, v_cd.seed::text || ':' || v_cd.current_round::text || ':' || v_m.match_no::text);
      end if;
      insert into public.duel_rounds (duel_id, round_no, kind, prompt_label, prompt_text, options, state, duration_ms)
      values (
        v_did, (v_item ->> 'round_no')::smallint, v_item ->> 'kind', v_item ->> 'prompt_label', v_item ->> 'prompt_text',
        case when jsonb_typeof(v_item -> 'options') = 'array' then v_item -> 'options' else null end,
        'pending', (v_item ->> 'duration_ms')::int
      ) returning id into v_rid;
      insert into public.duel_round_secrets (round_id, term_id, correct_key, correct_text)
      values (v_rid, v_item ->> 'term_id', v_item ->> 'correct_key', v_item ->> 'correct_text');
    end loop;

    update public.duel_rounds r set state = 'open', started_at = now(),
      deadline_at = now() + r.duration_ms * interval '1 millisecond'
    where r.duel_id = v_did and r.round_no = 1;
    update public.duels d set status = 'playing', started_at = now(), current_round = 1,
      host_ready_at = now(), guest_ready_at = now(), rev = d.rev + 1, updated_at = now()
    where d.id = v_did;
    update public.class_duel_matches m set duel_id = v_did where m.id = v_m.id;
  end loop;
end $$;

-- 4.6 一轮结束后的结算（幂等：只处理 result is null 的场次；全部打完后改状态）
create or replace function public.cd_settle_round(p_cd uuid)
returns void
language plpgsql security definer
set search_path = ''
as $$
declare
  v_cd public.class_duels;
  v_m record;
  v_d public.duels;
  v_res text;
  v_pa numeric(4, 1);
  v_pb numeric(4, 1);
  v_c int;
  v_t bigint;
  v_alive int;
begin
  select * into v_cd from public.class_duels c where c.id = p_cd for update;
  if not found or v_cd.status <> 'running' or v_cd.current_round = 0 then
    return;
  end if;

  for v_m in
    select m.id, m.player_a, m.player_b, m.duel_id, m.match_no
    from public.class_duel_matches m
    where m.class_duel_id = p_cd and m.round_no = v_cd.current_round
      and m.result is null and m.player_b is not null and m.duel_id is not null
    order by m.match_no
  loop
    select * into v_d from public.duels d where d.id = v_m.duel_id;
    if not found or v_d.status not in ('finished', 'cancelled') then
      continue;
    end if;
    if v_d.status = 'cancelled' then
      v_res := 'draw'; v_pa := 0.5; v_pb := 0.5;
    elsif v_d.winner = 'host' then
      v_res := 'a'; v_pa := 1; v_pb := 0;
    elsif v_d.winner = 'guest' then
      v_res := 'b'; v_pa := 0; v_pb := 1;
    else
      v_res := 'draw'; v_pa := 0.5; v_pb := 0.5;
    end if;

    update public.class_duel_matches m
    set result = v_res, points_a = v_pa, points_b = v_pb, finished_at = coalesce(v_d.finished_at, now())
    where m.id = v_m.id and m.result is null;

    -- 答对数 / 答对用时（只统计常规 5 题）
    select count(*)::int, coalesce(sum(a.elapsed_ms), 0)::bigint into v_c, v_t
    from public.duel_answers a join public.duel_rounds r on r.id = a.round_id
    where a.duel_id = v_m.duel_id and a.user_id = v_m.player_a and a.is_correct and r.round_no <= 5;
    update public.class_duel_players p
    set points = p.points + v_pa, correct_total = p.correct_total + v_c, correct_time_ms = p.correct_time_ms + v_t
    where p.class_duel_id = p_cd and p.user_id = v_m.player_a;

    select count(*)::int, coalesce(sum(a.elapsed_ms), 0)::bigint into v_c, v_t
    from public.duel_answers a join public.duel_rounds r on r.id = a.round_id
    where a.duel_id = v_m.duel_id and a.user_id = v_m.player_b and a.is_correct and r.round_no <= 5;
    update public.class_duel_players p
    set points = p.points + v_pb, correct_total = p.correct_total + v_c, correct_time_ms = p.correct_time_ms + v_t
    where p.class_duel_id = p_cd and p.user_id = v_m.player_b;
  end loop;

  -- 本轮是否全部有结果
  if exists (
    select 1 from public.class_duel_matches m
    where m.class_duel_id = p_cd and m.round_no = v_cd.current_round and m.result is null
  ) then
    return;
  end if;

  if v_cd.format = 'knockout' then
    select count(*)::int into v_alive
    from public.class_duel_players p
    where p.class_duel_id = p_cd and p.status = 'active'
      and not exists (
        select 1 from public.class_duel_matches m
        where m.class_duel_id = p_cd and m.result in ('a', 'b')
          and ((m.result = 'a' and m.player_b = p.user_id) or (m.result = 'b' and m.player_a = p.user_id))
      );
    if v_alive <= 1 or v_cd.current_round >= v_cd.rounds_total then
      update public.class_duels c set status = 'finished', finished_at = now(), rev = c.rev + 1 where c.id = p_cd;
    else
      update public.class_duels c set status = 'round_over', rev = c.rev + 1 where c.id = p_cd;
    end if;
  else
    if v_cd.current_round >= v_cd.rounds_total then
      update public.class_duels c set status = 'finished', finished_at = now(), rev = c.rev + 1 where c.id = p_cd;
    else
      update public.class_duels c set status = 'round_over', rev = c.rev + 1 where c.id = p_cd;
    end if;
  end if;
end $$;


-- ============================================================
-- 5. 课堂赛 RPC（客户端只能调这些）
-- ============================================================

-- 5.1 新建课堂活动（返回初始快照）
create or replace function public.cd_create(
  p_title text,
  p_format text,
  p_syllabus text,
  p_scope jsonb,
  p_rounds int default 3,
  p_same_set boolean default true
)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_scope jsonb;
  v_live uuid;
  v_id uuid;
  v_rounds smallint := null;
  v_seed bigint;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  if not exists (select 1 from public.user_roles r where r.user_id = v_uid and r.role = 'teacher') then
    raise exception 'not_teacher';
  end if;
  if coalesce(p_format, '') not in ('knockout', 'swiss', 'roundrobin') then
    raise exception 'bad_format';
  end if;
  if p_format = 'swiss' then
    if coalesce(p_rounds, 3) < 1 or coalesce(p_rounds, 3) > 5 then raise exception 'bad_rounds'; end if;
    v_rounds := coalesce(p_rounds, 3)::smallint;
  end if;
  if p_syllabus is null or p_syllabus not in ('9699', '0495') then
    raise exception 'bad_syllabus';
  end if;
  v_scope := public.duel_clean_scope(p_scope);
  v_seed := floor(random() * 2147483647)::bigint;

  insert into public.live_sessions (kind, title, host_id, state, config)
  values ('classduel', coalesce(nullif(btrim(coalesce(p_title, '')), ''), '课堂竞速'), v_uid, 'running', '{}'::jsonb)
  returning id into v_live;

  insert into public.class_duels (live_session_id, host_id, format, syllabus, scope, seed, same_set, status, rounds_total)
  values (v_live, v_uid, p_format, p_syllabus, v_scope, v_seed, coalesce(p_same_set, true), 'lobby', v_rounds)
  returning id into v_id;

  return public.cd_build_snapshot(v_id, v_uid);
end $$;

-- 5.2 候场时改配置（形式 / 瑞士轮轮数 / 是否同题）
create or replace function public.cd_configure(
  p_class_duel_id uuid,
  p_format text default null,
  p_rounds int default null,
  p_same_set boolean default null
)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_cd public.class_duels;
  v_format text;
  v_rounds smallint;
  v_same boolean;
  v_n int;
  v_r int;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  select * into v_cd from public.class_duels c where c.id = p_class_duel_id for update;
  if not found then raise exception 'cd_not_found'; end if;
  if v_cd.host_id <> v_uid then raise exception 'not_host'; end if;
  if v_cd.status <> 'lobby' then raise exception 'cd_bad_state'; end if;
  v_format := coalesce(nullif(p_format, ''), v_cd.format);
  if v_format not in ('knockout', 'swiss', 'roundrobin') then raise exception 'bad_format'; end if;
  v_same := coalesce(p_same_set, v_cd.same_set);
  if v_format = 'swiss' then
    v_rounds := coalesce(p_rounds, v_cd.rounds_total, 3)::smallint;
    if v_rounds < 1 or v_rounds > 5 then raise exception 'bad_rounds'; end if;
  else
    v_rounds := null;
  end if;

  update public.class_duels c
  set format = v_format, same_set = v_same, rounds_total = v_rounds, rev = c.rev + 1
  where c.id = p_class_duel_id;

  select count(*)::int into v_n from public.live_participants lp where lp.session_id = v_cd.live_session_id;
  v_r := public.cd_rounds_for(v_format, greatest(v_n, 2), coalesce(v_rounds, 3));

  return jsonb_build_object('format', v_format, 'rounds_total', v_r, 'same_set', v_same);
end $$;

-- 5.3 开赛：复制选手、排 R1、5 秒后放题
create or replace function public.cd_start(p_class_duel_id uuid)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_cd public.class_duels;
  v_live public.live_sessions;
  v_n int;
  v_r int;
  v_pool jsonb;
  v_have_c int;
  v_have_s int;
  v_sched jsonb := null;
  v_ids uuid[];
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  select * into v_cd from public.class_duels c where c.id = p_class_duel_id for update;
  if not found then raise exception 'cd_not_found'; end if;
  if v_cd.host_id <> v_uid then raise exception 'not_host'; end if;
  if v_cd.status <> 'lobby' then raise exception 'cd_bad_state'; end if;
  select * into v_live from public.live_sessions s where s.id = v_cd.live_session_id;
  if v_live.state <> 'running' then raise exception 'live_closed'; end if;

  delete from public.class_duel_players p where p.class_duel_id = p_class_duel_id;
  insert into public.class_duel_players (class_duel_id, user_id, name, seed, status)
  select p_class_duel_id, lp.user_id, coalesce(nullif(btrim(coalesce(lp.name, '')), ''), '同学'), 0, 'active'
  from public.live_participants lp where lp.session_id = v_cd.live_session_id
  on conflict (class_duel_id, user_id) do nothing;
  select count(*)::int into v_n from public.class_duel_players p where p.class_duel_id = p_class_duel_id and p.status = 'active';
  if v_n < 2 then
    delete from public.class_duel_players p where p.class_duel_id = p_class_duel_id;
    raise exception 'need_more_players';
  end if;
  if v_cd.format = 'knockout' and v_n > 8 then
    delete from public.class_duel_players p where p.class_duel_id = p_class_duel_id;
    raise exception 'too_many_players';
  end if;
  -- 随机种子（按 seed 哈希排号）
  update public.class_duel_players p set seed = x.rn
  from (
    select user_id, row_number() over (order by md5(v_cd.seed::text || ':' || user_id::text)) as rn
    from public.class_duel_players where class_duel_id = p_class_duel_id
  ) x
  where p.class_duel_id = p_class_duel_id and p.user_id = x.user_id;

  v_r := public.cd_rounds_for(v_cd.format, v_n, coalesce(v_cd.rounds_total, 3));
  if v_r is null or v_r < 1 then raise exception 'bad_rounds'; end if;
  v_pool := public.duel_pool(v_cd.syllabus, v_cd.scope);
  v_have_c := jsonb_array_length(coalesce(v_pool -> 'choice', '[]'::jsonb));
  v_have_s := jsonb_array_length(coalesce(v_pool -> 'spell', '[]'::jsonb));
  if v_have_c < 8 or v_have_s < 2
     or (v_cd.same_set and (v_have_c < 3 * v_r or v_have_s < 2 * v_r)) then
    delete from public.class_duel_players p where p.class_duel_id = p_class_duel_id;
    raise exception 'pool_insufficient';
  end if;

  if v_cd.format = 'roundrobin' then
    select array_agg(p.user_id order by p.seed) into v_ids
    from public.class_duel_players p where p.class_duel_id = p_class_duel_id and p.status = 'active';
    v_sched := public.cd_round_robin_schedule(v_cd.seed, v_ids);
  end if;

  update public.class_duels c
  set status = 'running', current_round = 1, rounds_total = v_r, schedule = v_sched,
      started_at = now(), round_opens_at = now() + interval '5 seconds', rev = c.rev + 1
  where c.id = p_class_duel_id;
  perform public.cd_make_matches(p_class_duel_id, 1);
  return public.cd_build_snapshot(p_class_duel_id, v_uid);
end $$;

-- 5.4 下一轮（仅 round_over；瑞士轮 / 单循环 / 淘汰赛都由教师点「进入下一轮」）
create or replace function public.cd_next_round(p_class_duel_id uuid)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_cd public.class_duels;
  v_live public.live_sessions;
  v_next int;
  v_act int;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  select * into v_cd from public.class_duels c where c.id = p_class_duel_id for update;
  if not found then raise exception 'cd_not_found'; end if;
  if v_cd.host_id <> v_uid then raise exception 'not_host'; end if;
  if v_cd.status <> 'round_over' then raise exception 'cd_bad_state'; end if;
  select * into v_live from public.live_sessions s where s.id = v_cd.live_session_id;
  if v_live.state <> 'running' then raise exception 'live_closed'; end if;
  v_next := v_cd.current_round + 1;
  if v_next > v_cd.rounds_total then raise exception 'cd_bad_state'; end if;

  select count(*)::int into v_act from public.class_duel_players p where p.class_duel_id = p_class_duel_id and p.status = 'active';
  if v_act < 2 then
    update public.class_duels c set status = 'finished', finished_at = now(), rev = c.rev + 1 where c.id = p_class_duel_id;
    return public.cd_build_snapshot(p_class_duel_id, v_uid);
  end if;

  update public.class_duels c
  set status = 'running', current_round = v_next, round_opens_at = now() + interval '5 seconds', rev = c.rev + 1
  where c.id = p_class_duel_id;
  perform public.cd_make_matches(p_class_duel_id, v_next);
  return public.cd_build_snapshot(p_class_duel_id, v_uid);
end $$;

-- 5.5 同步：懒推进（到点开题 → 各场 duel_tick → 结算）
create or replace function public.cd_sync(p_class_duel_id uuid)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_cd public.class_duels;
  v_live public.live_sessions;
  v_m record;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  select * into v_cd from public.class_duels c where c.id = p_class_duel_id;
  if not found then raise exception 'cd_not_found'; end if;
  select * into v_live from public.live_sessions s where s.id = v_cd.live_session_id;

  if v_live.state is distinct from 'running' and v_cd.status in ('lobby', 'running', 'round_over') then
    update public.class_duels c set status = 'finished', finished_at = coalesce(c.finished_at, now()), rev = c.rev + 1
    where c.id = p_class_duel_id and c.status in ('lobby', 'running', 'round_over');
    return public.cd_build_snapshot(p_class_duel_id, v_uid);
  end if;

  if v_cd.status = 'running' then
    -- 持锁后再读一遍，避免并发重复开题
    select * into v_cd from public.class_duels c where c.id = p_class_duel_id for update;
    if v_cd.status = 'running' then
      if v_cd.round_opens_at is not null and now() >= v_cd.round_opens_at then
        perform public.cd_begin_round(p_class_duel_id);
      end if;
      for v_m in
        select m.duel_id from public.class_duel_matches m
        where m.class_duel_id = p_class_duel_id and m.round_no = v_cd.current_round and m.duel_id is not null
        order by m.match_no
      loop
        perform public.duel_tick(v_m.duel_id);
      end loop;
      perform public.cd_settle_round(p_class_duel_id);
    end if;
  end if;

  return public.cd_build_snapshot(p_class_duel_id, v_uid);
end $$;

-- 5.6 移除选手（仅 lobby 或 round_over）
create or replace function public.cd_remove_player(p_class_duel_id uuid, p_user_id uuid)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_cd public.class_duels;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  select * into v_cd from public.class_duels c where c.id = p_class_duel_id for update;
  if not found then raise exception 'cd_not_found'; end if;
  if v_cd.host_id <> v_uid then raise exception 'not_host'; end if;
  if v_cd.status not in ('lobby', 'round_over') then raise exception 'cd_bad_state'; end if;

  if v_cd.status = 'lobby' then
    delete from public.live_participants lp where lp.session_id = v_cd.live_session_id and lp.user_id = p_user_id;
  else
    update public.class_duel_players p set status = 'removed'
    where p.class_duel_id = p_class_duel_id and p.user_id = p_user_id and p.status = 'active';
  end if;
  update public.class_duels c set rev = c.rev + 1 where c.id = p_class_duel_id;
  return public.cd_build_snapshot(p_class_duel_id, v_uid);
end $$;

-- 5.7 结束活动（保留直播间，教师可继续查看排名/讲评；关闭直播间后自动结束）
create or replace function public.cd_end(p_class_duel_id uuid)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_cd public.class_duels;
begin
  if v_uid is null then raise exception 'not_authenticated'; end if;
  select * into v_cd from public.class_duels c where c.id = p_class_duel_id for update;
  if not found then raise exception 'cd_not_found'; end if;
  if v_cd.host_id <> v_uid then raise exception 'not_host'; end if;
  update public.class_duels c
  set status = 'finished', finished_at = coalesce(c.finished_at, now()), rev = c.rev + 1
  where c.id = p_class_duel_id and c.status in ('lobby', 'running', 'round_over');
  return public.cd_build_snapshot(p_class_duel_id, v_uid);
end $$;

-- ============================================================
-- 6. 权限
-- ============================================================
grant execute on function public.cd_rounds_for(text, int, int) to authenticated;
grant execute on function public.cd_shuffle_round(jsonb, text) to authenticated;
grant execute on function public.cd_round_robin_schedule(bigint, uuid[]) to authenticated;
grant execute on function public.cd_standings(uuid) to authenticated;
grant execute on function public.cd_build_snapshot(uuid, uuid) to authenticated;
grant execute on function public.cd_create(text, text, text, jsonb, int, boolean) to authenticated;
grant execute on function public.cd_configure(uuid, text, int, boolean) to authenticated;
grant execute on function public.cd_start(uuid) to authenticated;
grant execute on function public.cd_next_round(uuid) to authenticated;
grant execute on function public.cd_sync(uuid) to authenticated;
grant execute on function public.cd_remove_player(uuid, uuid) to authenticated;
grant execute on function public.cd_end(uuid) to authenticated;

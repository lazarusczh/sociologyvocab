-- ============================================
-- 同题竞速房（双人实时 PK） Duel
-- ============================================
-- 详细设计见《同题竞速房方案.md》。
--   第 1 节：与前端口径对齐的内部 helper（词库可见性 / 脱敏 / 出题）
--   第 2 节：4 张新表 + RLS + Realtime publication
--   第 3 节：8 个客户端 RPC
--   第 4 节：xp_events 最小扩展（duel_complete / duel + 每日上限）
--
-- 幂等，可重复执行：
--   psql <conn> -w -v ON_ERROR_STOP=1 -f db-migration-duel.sql
-- ============================================


-- ============================================================
-- 1. 内部 helper：与前端答案/范围口径严格对齐
--    （改 app/src/lib/answers.ts、scope.ts、syllabus.ts、
--      vocabOverrides.ts 的规则时，这里必须同步改并重跑对拍）
-- ============================================================

-- ---- 1.1 脱敏（对应 answers.ts 的 maskAnswer） ----

-- trim：去掉首尾的非 [A-Za-z0-9] 字符（与 JS 的
-- s.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '').trim() 等价）
create or replace function public.duel_trim_form(p text)
returns text
language sql immutable
set search_path = ''
as $$
  select regexp_replace(coalesce(p, ''), '^[^A-Za-z0-9]+|[^A-Za-z0-9]+$', '', 'g')
$$;

-- 与 answers.ts 的 toPlural 等价（输入为小写末尾单词）
create or replace function public.duel_plural_of(p_word text)
returns text
language sql immutable
set search_path = ''
as $$
  select case
    when p_word = 'child' then 'children'
    when p_word = 'person' then 'people'
    when p_word = 'man' then 'men'
    when p_word = 'woman' then 'women'
    when p_word = 'foot' then 'feet'
    when p_word = 'tooth' then 'teeth'
    when p_word = 'mouse' then 'mice'
    when p_word = 'leaf' then 'leaves'
    when p_word = 'life' then 'lives'
    when p_word = 'wife' then 'wives'
    when p_word = 'analysis' then 'analyses'
    when p_word = 'criterion' then 'criteria'
    when p_word = 'phenomenon' then 'phenomena'
    when p_word = 'hypothesis' then 'hypotheses'
    when p_word = 'thesis' then 'theses'
    when p_word = 'index' then 'indices'
    when p_word = 'matrix' then 'matrices'
    when p_word ~ '(ss|us|is)$' then null
    when p_word ~ 's$' then null
    when p_word ~ '[^aeiou]y$' then left(p_word, length(p_word) - 1) || 'ies'
    when p_word ~ '(x|z|ch|sh)$' then p_word || 'es'
    else p_word || 's'
  end
$$;

-- 与 answers.ts 的 toSingular 等价
create or replace function public.duel_singular_of(p_word text)
returns text
language sql immutable
set search_path = ''
as $$
  select case
    when p_word = 'children' then 'child'
    when p_word = 'people' then 'person'
    when p_word = 'men' then 'man'
    when p_word = 'women' then 'woman'
    when p_word = 'feet' then 'foot'
    when p_word = 'teeth' then 'tooth'
    when p_word = 'mice' then 'mouse'
    when p_word = 'leaves' then 'leaf'
    when p_word = 'lives' then 'life'
    when p_word = 'wives' then 'wife'
    when p_word = 'analyses' then 'analysis'
    when p_word = 'criteria' then 'criterion'
    when p_word = 'phenomena' then 'phenomenon'
    when p_word = 'hypotheses' then 'hypothesis'
    when p_word = 'theses' then 'thesis'
    when p_word = 'indices' then 'index'
    when p_word = 'matrices' then 'matrix'
    when p_word = 'millenials' then 'millennial'
    when p_word ~ 'ies$' and length(p_word) > 3 then left(p_word, length(p_word) - 3) || 'y'
    when p_word ~ '(ss|us|is)$' then null
    when p_word ~ '(ches|shes|xes|zes|sses)$' then left(p_word, length(p_word) - 2)
    when p_word ~ 'es$' then left(p_word, length(p_word) - 1)
    when p_word ~ 's$' then left(p_word, length(p_word) - 1)
    else null
  end
$$;

-- 与 answers.ts 的 singularPluralVariants 等价：
-- 只变最后一个单词，返回「原句 head + 复数/单数」的候选（未 trim）
create or replace function public.duel_last_word_variants(p_phrase text)
returns text[]
language plpgsql immutable
set search_path = ''
as $$
declare
  v_p text := coalesce(p_phrase, '');
  v_m text[];
  v_head text := '';
  v_last text;
  v_lower text;
  v_out text[] := '{}';
  v_pl text;
  v_sg text;
begin
  if btrim(v_p) = '' then
    return v_out;
  end if;
  v_m := regexp_match(btrim(v_p), '^(.*) ([^ ]+)$');
  if v_m is null then
    v_last := btrim(v_p);
  else
    v_head := v_m[1] || ' ';
    v_last := v_m[2];
  end if;
  v_lower := lower(v_last);
  v_pl := public.duel_plural_of(v_lower);
  if v_pl is not null then
    v_out := array_append(v_out, v_head || v_pl);
  end if;
  v_sg := public.duel_singular_of(v_lower);
  if v_sg is not null then
    v_out := array_append(v_out, v_head || v_sg);
  end if;
  return v_out;
end $$;

-- 静态别名参照（app/src/lib/answer-aliases.json 的 termAliases，原样固化）
create or replace function public.duel_static_term_alias(p_term text)
returns jsonb
language sql immutable
set search_path = ''
as $$
  select '{"Hawthorne effect (observer effect)":["Hawthorne effect","observer effect"],"Primary (first-hand) research":["primary research","first-hand research"],"Aristocrat (landed aristocrat)":["Aristocrat","landed aristocrat"],"Multiculturalism (= Cultural diversity)":["Multiculturalism","Cultural diversity"],"Marxist (socialist) feminism":["Marxist feminism","socialist feminism"],"Deferred (delayed) gratification":["Deferred gratification","delayed gratification"],"Intelligence Quotient (IQ)":["Intelligence Quotient","IQ"],"Anti-Globalisation Movement (AGM)":["Anti-Globalisation Movement","AGM"],"Preferred (dominant) reading":["Preferred reading","dominant reading"],"Conversion (of capitals)":["Conversion","Conversion of capitals"],"Cultural factor (deprivation)":["Cultural factor","cultural deprivation"],"Deferred / Delayed gratification":["Deferred gratification","Delayed gratification"],"Commune / shared households / Friends as family":["Commune","shared households","Friends as family"],"Ethnic / Cultural diversity":["Ethnic diversity","Cultural diversity"],"Life course / cycle diversity":["Life course diversity","Life cycle diversity"],"‘New Man’ / ‘New Father’":["New Man","New Father"],"Single-parent / Lone-parent family":["Single-parent family","Lone-parent family"],"Dark web / Dark net":["Dark web","Dark net"],"Editorial freedom / independence":["Editorial freedom","Editorial independence"],"News values / newsworthiness":["News values","News value","newsworthiness"],"Borderline cases":["Borderline cases","Borderline case"],"Educational migrants":["Educational migrants","Educational migrant"],"Helicopter parents":["Helicopter parents","Helicopter parent"],"Hidden rules":["Hidden rules","Hidden rule"],"Hopeless cases":["Hopeless cases","Hopeless case"],"Mixed methods":["Mixed methods","Mixed method"],"Moral panics":["Moral panics","Moral panic"],"Prenups":["Prenups","Prenup"],"Joint conjugal roles":["Joint conjugal roles","Joint conjugal role"],"Segregated conjugal roles":["Segregated conjugal roles","Segregated conjugal role"],"Qualitative research methods":["Qualitative research methods","Qualitative research method"],"Quantitative research methods":["Quantitative research methods","Quantitative research method"],"Feral children":["Feral children","Feral child"],"Folk devils":["Folk devils","Folk devil"],"Millenials":["Millenials","Millennial"]}'::jsonb -> p_term
$$;

-- 与 answers.ts 的 collectMaskForms(item)（术语分支）等价：
-- 返回已 trim、去重、按长度降序排列的待脱敏词形
create or replace function public.duel_term_mask_forms(p_item jsonb)
returns text[]
language plpgsql immutable
set search_path = ''
as $$
declare
  v_bases text[] := '{}';
  v_alias jsonb := p_item -> 'aliases';
  v_val jsonb;
  v_base text;
  v_trimmed text;
  v_form text;
  v_var text;
  v_forms text[] := '{}';
begin
  if coalesce(p_item ->> 'term', '') = '' then
    return v_forms;
  end if;
  v_bases := array_append(v_bases, p_item ->> 'term');
  if v_alias is not null and jsonb_typeof(v_alias) = 'array' and jsonb_array_length(v_alias) > 0 then
    for v_val in select x.e from jsonb_array_elements(v_alias) as x(e) loop
      if jsonb_typeof(v_val) = 'string' then
        v_bases := array_append(v_bases, v_val #>> '{}');
      end if;
    end loop;
  else
    for v_val in
      select x.e from jsonb_array_elements(coalesce(public.duel_static_term_alias(p_item ->> 'term'), '[]'::jsonb)) as x(e)
    loop
      if jsonb_typeof(v_val) = 'string' then
        v_bases := array_append(v_bases, v_val #>> '{}');
      end if;
    end loop;
  end if;

  foreach v_base in array v_bases loop
    v_trimmed := btrim(coalesce(v_base, ''));
    v_form := public.duel_trim_form(v_trimmed);
    if length(v_form) >= 2 then
      v_forms := array_append(v_forms, v_form);
    end if;
    if v_trimmed <> '' then
      for v_var in select x.v from unnest(public.duel_last_word_variants(v_trimmed)) as x(v) loop
        v_form := public.duel_trim_form(v_var);
        if length(v_form) >= 2 then
          v_forms := array_append(v_forms, v_form);
        end if;
      end loop;
    end if;
  end loop;

  return coalesce(
    (select array_agg(s.f order by length(s.f) desc, s.f)
     from (select distinct x.f from unnest(v_forms) as x(f)) s),
    '{}'::text[]);
end $$;

-- 与 answers.ts 的 maskAnswer(item, item.definition) 等价。
-- 注意：PostgreSQL 的词边界是 \y（不是 \b，\b 在 ARE 里是退格符）。
create or replace function public.duel_mask_definition(p_item jsonb)
returns text
language plpgsql immutable
set search_path = ''
as $$
declare
  v_text text := coalesce(p_item ->> 'definition', '');
  v_res text := v_text;
  v_form text;
  v_pat text;
  v_rep text;
begin
  if v_res = '' then
    return '';
  end if;
  for v_form in select x.f from unnest(public.duel_term_mask_forms(p_item)) as x(f) loop
    -- 把 form 里的非字母数字/空格字符逐个反斜杠转义，再按整词替换
    v_pat := regexp_replace(v_form, '([^A-Za-z0-9 ])', '\\\1', 'g');
    v_rep := regexp_replace(v_form, '[A-Za-z0-9]', '_', 'g');
    v_res := regexp_replace(v_res, '\y' || v_pat || '\y', v_rep, 'gi');
  end loop;
  return v_res;
end $$;

-- ---- 1.2 选项文本归一化（去空白/标点、忽略大小写；中文原样保留） ----
create or replace function public.duel_opt_key(p_text text)
returns text
language sql immutable
set search_path = ''
as $$
  select regexp_replace(lower(coalesce(p_text, '')), '[^A-Za-z0-9一-龥]', '', 'g')
$$;

-- ---- 1.3 词库可见性 / 范围过滤（对应 applyVocabOverrides + projectItems + itemInScope） ----
--
-- 顺序与前端一致：
--   该 syllabus 最新 vocab_releases（无独立发布时回落 9699）
--   → 套 vocab_overrides（edit / hide / add，add 与基础同 id 视为替换）
--   → syllabus 归属 / 类型屏蔽 / paper 投影
--   → scope：papers 包含；unitsByPaper[paper] 非空时 item.unit 与之有交集
create or replace function public.duel_visible_terms(p_syllabus text, p_scope jsonb)
returns setof jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_data jsonb;
  v_item jsonb;
  v_ov record;
  v_tag text;
  v_units jsonb;
  v_sel jsonb;
  v_ok boolean;
begin
  if p_syllabus is null or p_syllabus not in ('9699', '0495') then
    raise exception 'bad_syllabus';
  end if;
  if p_scope is null or jsonb_typeof(p_scope) <> 'object'
     or jsonb_typeof(p_scope -> 'papers') is distinct from 'array'
     or jsonb_typeof(p_scope -> 'unitsByPaper') is distinct from 'object' then
    raise exception 'bad_scope';
  end if;

  select r.data into v_data
  from public.vocab_releases r
  where r.syllabus = p_syllabus
  order by r.version desc
  limit 1;
  if v_data is null and p_syllabus <> '9699' then
    select r.data into v_data
    from public.vocab_releases r
    where r.syllabus = '9699'
    order by r.version desc
    limit 1;
  end if;
  if v_data is null or jsonb_typeof(v_data) <> 'array' then
    return;
  end if;

  for v_item in select x.e from jsonb_array_elements(v_data) as x(e) loop
    -- 套覆盖层（先处理基础词条上的 edit / hide / 同 id 的 add）
    select o.op, o.patch into v_ov
    from public.vocab_overrides o
    where o.syllabus = p_syllabus and o.item_id = v_item ->> 'id';
    if found then
      if v_ov.op = 'hide' then
        continue;
      end if;
      v_item := v_item || coalesce(v_ov.patch, '{}'::jsonb) || jsonb_build_object('id', v_item ->> 'id');
    end if;

    -- 大纲归属
    if coalesce(v_item ->> 'syllabus', '') <> '' and v_item ->> 'syllabus' <> p_syllabus then
      continue;
    end if;
    -- 0495 整类屏蔽学者（hideTypes: ['scholar']）
    if p_syllabus = '0495' and coalesce(v_item ->> 'type', '') = 'scholar' then
      continue;
    end if;
    -- paper 投影（0495：Paper 3 → Paper 2；Paper 4 不展示）
    if p_syllabus = '0495' then
      v_tag := case v_item ->> 'paper'
        when 'Paper 1' then 'Paper 1'
        when 'Paper 2' then 'Paper 2'
        when 'Paper 3' then 'Paper 2'
        else null
      end;
    else
      v_tag := v_item ->> 'paper';
    end if;
    if v_tag is null then
      continue;
    end if;
    v_item := v_item || jsonb_build_object('paper', v_tag);

    -- scope：papers 包含
    if not exists (
      select 1 from jsonb_array_elements_text(p_scope -> 'papers') as p(e)
      where p.e = v_tag
    ) then
      continue;
    end if;
    -- scope：unitsByPaper[paper] 非空时要求 item.unit 有交集
    v_sel := p_scope -> 'unitsByPaper' -> v_tag;
    if v_sel is not null and jsonb_typeof(v_sel) = 'array' and jsonb_array_length(v_sel) > 0 then
      v_units := case jsonb_typeof(v_item -> 'unit')
        when 'array' then v_item -> 'unit'
        when 'string' then jsonb_build_array(v_item -> 'unit')
        else '[]'::jsonb
      end;
      if not exists (
        select 1
        from jsonb_array_elements_text(v_units) as u(e)
        where u.e in (select s.e from jsonb_array_elements_text(v_sel) as s(e))
      ) then
        continue;
      end if;
    end if;

    return next v_item;
  end loop;

  -- 追加 add 的覆盖词条（基础词库里没有同 id 的）
  for v_ov in
    select o.item_id, o.patch
    from public.vocab_overrides o
    where o.syllabus = p_syllabus and o.op = 'add'
      and not exists (
        select 1 from jsonb_array_elements(v_data) as b(e)
        where b.e ->> 'id' = o.item_id
      )
  loop
    v_item := coalesce(v_ov.patch, '{}'::jsonb);
    if coalesce(v_item ->> 'term', '') = '' or coalesce(v_item ->> 'definition', '') = '' then
      continue;  -- 与 applyVocabOverrides 一致：数据不完整不展示
    end if;
    -- 与 applyVocabOverrides 的 add 分支一致：补齐默认字段
    v_item := jsonb_build_object(
      'id', v_ov.item_id,
      'type', coalesce(v_item ->> 'type', 'term'),
      'term', v_item ->> 'term',
      'chinese', coalesce(v_item ->> 'chinese', ''),
      'definition', v_item ->> 'definition',
      'paper', coalesce(v_item ->> 'paper', 'Paper 1'),
      'category', coalesce(v_item ->> 'category', '')
    ) || (
      select coalesce(jsonb_object_agg(k, v_item -> k), '{}'::jsonb)
      from unnest(array['unit', 'aliases', 'theories', 'statQuestions', 'extension']) as k(k)
      where v_item ? k
    );
    -- 特别说明：applyVocabOverrides 的 add 不拷贝 syllabus，所以新增条目在该 syllabus 下可见

    if p_syllabus = '0495' then
      if v_item ->> 'type' = 'scholar' then
        continue;
      end if;
      v_tag := case v_item ->> 'paper'
        when 'Paper 1' then 'Paper 1'
        when 'Paper 2' then 'Paper 2'
        when 'Paper 3' then 'Paper 2'
        else null
      end;
      if v_tag is null then
        continue;
      end if;
      v_item := v_item || jsonb_build_object('paper', v_tag);
    end if;

    if not exists (
      select 1 from jsonb_array_elements_text(p_scope -> 'papers') as p(e)
      where p.e = v_item ->> 'paper'
    ) then
      continue;
    end if;
    v_sel := p_scope -> 'unitsByPaper' -> (v_item ->> 'paper');
    if v_sel is not null and jsonb_typeof(v_sel) = 'array' and jsonb_array_length(v_sel) > 0 then
      v_units := case jsonb_typeof(v_item -> 'unit')
        when 'array' then v_item -> 'unit'
        when 'string' then jsonb_build_array(v_item -> 'unit')
        else '[]'::jsonb
      end;
      v_ok := exists (
        select 1
        from jsonb_array_elements_text(v_units) as u(e)
        where u.e in (select s.e from jsonb_array_elements_text(v_sel) as s(e))
      );
      if not v_ok then
        continue;
      end if;
    end if;

    return next v_item;
  end loop;
end $$;

-- ---- 1.4 scope 入参清洗与校验 ----
create or replace function public.duel_clean_scope(p_scope jsonb)
returns jsonb
language plpgsql immutable
set search_path = ''
as $$
declare
  v_papers text[] := '{}';
  v_units jsonb := '{}'::jsonb;
  v_e text;
  v_key text;
  v_raw jsonb;
  v_us text[] := '{}';
  v_u text;
begin
  if p_scope is null or jsonb_typeof(p_scope) <> 'object' then
    raise exception 'bad_scope';
  end if;
  if jsonb_typeof(p_scope -> 'papers') is distinct from 'array' then
    raise exception 'bad_scope';
  end if;
  if p_scope ? 'unitsByPaper' and jsonb_typeof(p_scope -> 'unitsByPaper') is distinct from 'object' then
    raise exception 'bad_scope';
  end if;
  if jsonb_array_length(p_scope -> 'papers') < 1 or jsonb_array_length(p_scope -> 'papers') > 8 then
    raise exception 'bad_scope';
  end if;

  for v_e in select x.e from jsonb_array_elements_text(p_scope -> 'papers') as x(e) loop
    v_e := btrim(coalesce(v_e, ''));
    if v_e = '' or length(v_e) > 40 then
      raise exception 'bad_scope';
    end if;
    if not (v_e = any(v_papers)) then
      v_papers := array_append(v_papers, v_e);
    end if;
  end loop;
  if array_length(v_papers, 1) is null then
    raise exception 'bad_scope';
  end if;

  if p_scope ? 'unitsByPaper' then
    for v_key in select x.k from jsonb_object_keys(p_scope -> 'unitsByPaper') as x(k) loop
      if not (v_key = any(v_papers)) then
        continue;
      end if;
      v_raw := p_scope -> 'unitsByPaper' -> v_key;
      if jsonb_typeof(v_raw) is distinct from 'array' then
        raise exception 'bad_scope';
      end if;
      if jsonb_array_length(v_raw) > 200 then
        raise exception 'bad_scope';
      end if;
      v_us := '{}';
      for v_u in select x.e from jsonb_array_elements_text(v_raw) as x(e) loop
        v_u := btrim(coalesce(v_u, ''));
        if length(v_u) > 120 then
          raise exception 'bad_scope';
        end if;
        if v_u <> '' and not (v_u = any(v_us)) then
          v_us := array_append(v_us, v_u);
        end if;
      end loop;
      if array_length(v_us, 1) is not null then
        v_units := v_units || jsonb_build_object(v_key, to_jsonb(v_us));
      end if;
    end loop;
  end if;

  return jsonb_build_object('papers', to_jsonb(v_papers), 'unitsByPaper', v_units);
end $$;

-- ---- 1.5 合格池（对应方案 4.1） ----
-- 返回 { choice: [{id,term,chinese,paper,units}],
--        spell:  [{id,term,chinese,def_masked,paper,units}] }
-- 仅内部使用，不直接暴露原始 definition。
create or replace function public.duel_pool(p_syllabus text, p_scope jsonb)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_choice jsonb := '[]'::jsonb;
  v_spell jsonb := '[]'::jsonb;
  v_item jsonb;
  v_id text;
  v_term text;
  v_ch text;
  v_def text;
  v_masked text;
  v_units jsonb;
  v_has_forms boolean;
begin
  for v_item in select x.e from public.duel_visible_terms(p_syllabus, p_scope) as x(e) loop
    if coalesce(v_item ->> 'type', '') <> 'term' then
      continue;
    end if;
    v_id := coalesce(v_item ->> 'id', '');
    v_term := btrim(coalesce(v_item ->> 'term', ''));
    if v_id = '' or v_term = '' then
      continue;
    end if;
    v_units := case jsonb_typeof(v_item -> 'unit')
      when 'array' then v_item -> 'unit'
      when 'string' then jsonb_build_array(v_item -> 'unit')
      else '[]'::jsonb
    end;
    v_ch := coalesce(v_item ->> 'chinese', '');

    -- 选择题池：chinese 非空
    if btrim(v_ch) <> '' then
      v_choice := v_choice || jsonb_build_array(jsonb_build_object(
        'id', v_id, 'term', v_term, 'chinese', v_ch,
        'paper', v_item ->> 'paper', 'units', v_units));
    end if;

    -- 默写候选：有可接受写法，且中文或脱敏释义至少一项可用
    select exists(select 1 from public.vocab_answer_forms f where f.term_id = v_id) into v_has_forms;
    if v_has_forms then
      v_def := coalesce(v_item ->> 'definition', '');
      if v_def = '' then
        v_masked := '';
      else
        v_masked := public.duel_mask_definition(v_item);
      end if;
      if btrim(v_ch) <> '' or btrim(v_masked) <> '' then
        v_spell := v_spell || jsonb_build_array(jsonb_build_object(
          'id', v_id, 'term', v_term, 'chinese', v_ch, 'def_masked', v_masked,
          'paper', v_item ->> 'paper', 'units', v_units));
      end if;
    end if;
  end loop;

  return jsonb_build_object('choice', v_choice, 'spell', v_spell);
end $$;

-- ============================================================
-- 2. 新表（4 张）+ RLS + Realtime
-- ============================================================

create table if not exists public.duels (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  syllabus text not null,
  scope jsonb not null,
  host_id uuid not null,
  guest_id uuid,
  status text not null default 'waiting',
  host_ready_at timestamptz,
  guest_ready_at timestamptz,
  current_round smallint not null default 0,
  host_score smallint not null default 0,
  guest_score smallint not null default 0,
  host_time_ms bigint not null default 0,
  guest_time_ms bigint not null default 0,
  winner text,
  finish_reason text,
  rev bigint not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  expires_at timestamptz not null default now() + interval '24 hours'
);

alter table public.duels drop constraint if exists duels_status_chk;
alter table public.duels add constraint duels_status_chk
  check (status in ('waiting', 'playing', 'finished', 'cancelled'));
alter table public.duels drop constraint if exists duels_winner_chk;
alter table public.duels add constraint duels_winner_chk
  check (winner is null or winner in ('host', 'guest', 'draw'));
alter table public.duels drop constraint if exists duels_finish_reason_chk;
alter table public.duels add constraint duels_finish_reason_chk
  check (finish_reason is null or finish_reason in ('rounds', 'forfeit'));
alter table public.duels drop constraint if exists duels_code_chk;
alter table public.duels add constraint duels_code_chk
  check (code ~ '^[A-HJ-KM-NP-Z2-9]{6}$');
alter table public.duels drop constraint if exists duels_current_round_chk;
alter table public.duels add constraint duels_current_round_chk
  check (current_round between 0 and 5);
alter table public.duels drop constraint if exists duels_not_self_chk;
alter table public.duels add constraint duels_not_self_chk
  check (guest_id is null or guest_id <> host_id);

create index if not exists duels_host_idx on public.duels (host_id);
create index if not exists duels_guest_idx on public.duels (guest_id);
create index if not exists duels_status_idx on public.duels (status);

create table if not exists public.duel_rounds (
  id uuid primary key default gen_random_uuid(),
  duel_id uuid not null references public.duels(id) on delete cascade,
  round_no smallint not null,
  kind text not null,
  prompt_label text not null,
  prompt_text text not null,
  options jsonb,
  state text not null default 'pending',
  duration_ms integer not null,
  started_at timestamptz,
  deadline_at timestamptz,
  settled_at timestamptz,
  reveal_ends_at timestamptz,
  unique (duel_id, round_no)
);

alter table public.duel_rounds drop constraint if exists duel_rounds_kind_chk;
alter table public.duel_rounds add constraint duel_rounds_kind_chk
  check (kind in ('choice', 'spell'));
alter table public.duel_rounds drop constraint if exists duel_rounds_state_chk;
alter table public.duel_rounds add constraint duel_rounds_state_chk
  check (state in ('pending', 'open', 'revealed'));
alter table public.duel_rounds drop constraint if exists duel_rounds_label_chk;
alter table public.duel_rounds add constraint duel_rounds_label_chk
  check (prompt_label in ('术语', '中文', '释义'));
alter table public.duel_rounds drop constraint if exists duel_rounds_no_chk;
alter table public.duel_rounds add constraint duel_rounds_no_chk
  check (round_no between 1 and 5);

create table if not exists public.duel_round_secrets (
  round_id uuid primary key references public.duel_rounds(id) on delete cascade,
  term_id text not null,
  correct_key text,
  correct_text text not null
);

create table if not exists public.duel_answers (
  round_id uuid not null references public.duel_rounds(id) on delete cascade,
  user_id uuid not null,
  duel_id uuid not null references public.duels(id) on delete cascade,
  answer text not null,
  is_correct boolean not null,
  elapsed_ms integer not null,
  submitted_at timestamptz not null default now(),
  primary key (round_id, user_id)
);

create index if not exists duel_answers_duel_idx on public.duel_answers (duel_id);

alter table public.duels enable row level security;
alter table public.duel_rounds enable row level security;
alter table public.duel_round_secrets enable row level security;
alter table public.duel_answers enable row level security;

-- 只有参与者能直接 select 房间行（Realtime postgres_changes 的 RLS 校验也靠它）；
-- 其余三张表不给任何客户端策略。
drop policy if exists "duels_participant_read" on public.duels;
create policy "duels_participant_read" on public.duels
  for select to authenticated
  using (host_id = auth.uid() or guest_id = auth.uid());

revoke all on public.duels from anon;
grant select on public.duels to authenticated;
revoke all on public.duel_rounds from anon, authenticated;
revoke all on public.duel_round_secrets from anon, authenticated;
revoke all on public.duel_answers from anon, authenticated;

-- Realtime publication（幂等）
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'duels'
     ) then
    alter publication supabase_realtime add table public.duels;
  end if;
end $$;


-- ---- 1.6 抽题（不改表；返回 5 道题的完整生成结果） ----
-- 凑不齐四个不同有效选项时 raise 'draw_retry'，由 duel_start 重抽整批（最多 3 次）。
create or replace function public.duel_generate_set(p_duel public.duels)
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
  v_pool := public.duel_pool(p_duel.syllabus, p_duel.scope);
  if jsonb_array_length(coalesce(v_pool -> 'choice', '[]'::jsonb)) < 8
     or jsonb_array_length(coalesce(v_pool -> 'spell', '[]'::jsonb)) < 2 then
    raise exception 'pool_insufficient';
  end if;

  -- 默写候选随机抽 2 个
  select coalesce(jsonb_agg(x.e), '[]'::jsonb) into v_spell_sel
  from (
    select a.e from jsonb_array_elements(v_pool -> 'spell') as a(e)
    order by random() limit 2
  ) x;
  select coalesce(array_agg(x.e ->> 'id'), '{}'::text[]) into v_spell_ids
  from jsonb_array_elements(v_spell_sel) as x(e);

  -- 选择题池排除已抽中的默写目标后，随机抽 3 个不同术语
  select coalesce(jsonb_agg(x.e), '[]'::jsonb) into v_choice_sel
  from (
    select c.e from jsonb_array_elements(v_pool -> 'choice') as c(e)
    where not ((c.e ->> 'id') = any(v_spell_ids))
    order by random() limit 3
  ) x;
  if jsonb_array_length(v_choice_sel) < 3 or jsonb_array_length(v_spell_sel) < 2 then
    raise exception 'draw_retry';
  end if;
  select coalesce(array_agg(x.e ->> 'id'), '{}'::text[]) into v_choice_ids
  from jsonb_array_elements(v_choice_sel) as x(e);
  v_all_ids := v_spell_ids || v_choice_ids;

  -- 2 默写 + 3 选择打乱次序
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
      -- 默写题干：沿用 pickSpellingPrompt 口径（中文 / 已脱敏释义）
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
        v_form := 'c2t';  -- 中文 → 选英文术语
      else
        v_form := 't2c';  -- 英文术语 → 选中文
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

      -- 干扰项：只在选择题池内、排除本局 5 个目标；
      -- 优先级 同卷同单元(1) → 同卷其他单元(2) → 其他卷(3)，同级随机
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
            continue;  -- 干扰项不能是目标词的可接受写法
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

      -- 四个选项（正确项 + 3 干扰项）随机打乱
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


-- ============================================================
-- 3. 状态机内部函数
-- ============================================================

-- 3.1 结算 helper（调用方必须已持有 duels 行锁）
create or replace function public.duel_settle_p(p_duel_id uuid, p_round_id uuid)
returns void
language plpgsql security definer
set search_path = ''
as $$
declare
  v_round public.duel_rounds;
begin
  select * into v_round from public.duel_rounds r
  where r.id = p_round_id and r.duel_id = p_duel_id for update;
  if not found or v_round.state <> 'open' then
    return;
  end if;

  update public.duels d set
    host_score = d.host_score + (select count(*)::int from public.duel_answers a where a.round_id = p_round_id and a.user_id = d.host_id and a.is_correct),
    guest_score = d.guest_score + (select count(*)::int from public.duel_answers a where a.round_id = p_round_id and a.user_id = d.guest_id and a.is_correct),
    host_time_ms = d.host_time_ms + coalesce((select sum(a.elapsed_ms) from public.duel_answers a where a.round_id = p_round_id and a.user_id = d.host_id and a.is_correct), 0),
    guest_time_ms = d.guest_time_ms + coalesce((select sum(a.elapsed_ms) from public.duel_answers a where a.round_id = p_round_id and a.user_id = d.guest_id and a.is_correct), 0),
    rev = d.rev + 1,
    updated_at = now()
  where d.id = p_duel_id;

  update public.duel_rounds set
    state = 'revealed', settled_at = now(), reveal_ends_at = now() + interval '4 seconds'
  where id = p_round_id and state = 'open';
end $$;

-- 3.2 开题：抽题 + 写入 5 道题（pending）+ 打开第 1 题（调用方已锁 duels 行）
create or replace function public.duel_start(p_duel_id uuid)
returns void
language plpgsql security definer
set search_path = ''
as $$
declare
  v_duel public.duels;
  v_rounds jsonb := null;
  v_attempt int;
  v_obj jsonb;
  v_rid uuid;
begin
  select * into v_duel from public.duels d where d.id = p_duel_id for update;
  if not found then
    raise exception 'room_not_found';
  end if;

  for v_attempt in 1..3 loop
    begin
      v_rounds := public.duel_generate_set(v_duel);
      exit;
    exception when raise_exception then
      if sqlerrm <> 'draw_retry' then
        raise;
      end if;
      v_rounds := null;
    end;
  end loop;
  if v_rounds is null then
    raise exception 'duel_draw_failed';
  end if;

  for v_obj in select x.e from jsonb_array_elements(v_rounds) as x(e) loop
    insert into public.duel_rounds (duel_id, round_no, kind, prompt_label, prompt_text, options, state, duration_ms)
    values (
      p_duel_id, (v_obj ->> 'round_no')::smallint, v_obj ->> 'kind',
      v_obj ->> 'prompt_label', v_obj ->> 'prompt_text',
      case when jsonb_typeof(v_obj -> 'options') = 'array' then v_obj -> 'options' else null end,
      'pending', (v_obj ->> 'duration_ms')::int
    )
    returning id into v_rid;
    insert into public.duel_round_secrets (round_id, term_id, correct_key, correct_text)
    values (v_rid, v_obj ->> 'term_id', v_obj ->> 'correct_key', v_obj ->> 'correct_text');
  end loop;

  update public.duel_rounds r set
    state = 'open', started_at = now(), deadline_at = now() + r.duration_ms * interval '1 millisecond'
  where r.duel_id = p_duel_id and r.round_no = 1;

  update public.duels d set
    status = 'playing', started_at = now(), current_round = 1, rev = d.rev + 1, updated_at = now()
  where d.id = p_duel_id;
end $$;

-- 3.3 XP 发奖（内部，不授权客户端；幂等）
create or replace function public.duel_xp_of(p_correct int, p_is_draw boolean)
returns integer
language sql immutable
set search_path = ''
as $$
  select case
    when coalesce(p_correct, 0) <= 0 then 0
    when coalesce(p_is_draw, false) then 2 * least(p_correct, 5)
    else 4 * least(p_correct, 5)
  end
$$;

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
  if not found or v_duel.status <> 'finished' or v_duel.finish_reason <> 'rounds' then
    return;
  end if;
  v_day := (v_duel.finished_at at time zone 'Asia/Shanghai')::date;

  for v_rec in
    select t.ord, t.uid, t.corr from (
      values
        (1, v_duel.host_id::uuid, v_duel.host_score::int),
        (2, v_duel.guest_id::uuid, v_duel.guest_score::int)
    ) as t(ord, uid, corr)
    order by t.ord
  loop
    if v_rec.uid is null then
      continue;
    end if;
    if v_duel.winner = 'draw' then
      v_corr := v_rec.corr;
      if v_corr <= 0 then
        continue;
      end if;
      v_raw := public.duel_xp_of(v_corr, true);
      v_is_win := false;
    elsif (v_duel.winner = 'host' and v_rec.uid = v_duel.host_id)
       or (v_duel.winner = 'guest' and v_rec.uid = v_duel.guest_id) then
      v_corr := v_rec.corr;
      if v_corr <= 0 then
        continue;
      end if;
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


-- ============================================================
-- 4. 快照构造
-- ============================================================

-- 4.1 单题视图（未揭晓前不含正确答案 / 他人答案 / 对错）
create or replace function public.duel_round_view(p_round public.duel_rounds, p_duel public.duels, p_uid uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_opp uuid;
  v_me public.duel_answers;
  v_opp_ans public.duel_answers;
  v_my_submitted bool := false;
  v_opp_submitted bool := false;
  v_secret public.duel_round_secrets;
  v_result jsonb := null;
  v_json jsonb;
begin
  if p_round.id is null then
    return null;
  end if;
  v_opp := case when p_duel.host_id = p_uid then p_duel.guest_id else p_duel.host_id end;

  select * into v_me from public.duel_answers a where a.round_id = p_round.id and a.user_id = p_uid;
  v_my_submitted := found;
  if v_opp is not null then
    select * into v_opp_ans from public.duel_answers a where a.round_id = p_round.id and a.user_id = v_opp;
    v_opp_submitted := found;
  end if;

  v_json := jsonb_build_object(
    'round_no', p_round.round_no,
    'kind', p_round.kind,
    'state', p_round.state,
    'prompt', jsonb_build_object('label', p_round.prompt_label, 'text', p_round.prompt_text),
    'options', coalesce(p_round.options, 'null'::jsonb),
    'duration_ms', p_round.duration_ms,
    'started_at', p_round.started_at,
    'deadline_at', p_round.deadline_at,
    'my_submitted', v_my_submitted,
    'opponent_submitted', v_opp_submitted,
    'result', null
  );

  if p_round.state = 'revealed' then
    select * into v_secret from public.duel_round_secrets s where s.round_id = p_round.id;
    v_result := jsonb_build_object(
      'correct_option_key', v_secret.correct_key,
      'correct_text', v_secret.correct_text,
      'players', jsonb_build_object(
        'you', case when v_me.user_id is not null then jsonb_build_object(
                 'answer', v_me.answer, 'is_correct', v_me.is_correct,
                 'elapsed_ms', v_me.elapsed_ms, 'answered_at', v_me.submitted_at)
               else jsonb_build_object('answer', null, 'is_correct', null, 'elapsed_ms', null, 'answered_at', null) end,
        'opponent', case when v_opp_ans.user_id is not null then jsonb_build_object(
                 'answer', v_opp_ans.answer, 'is_correct', v_opp_ans.is_correct,
                 'elapsed_ms', v_opp_ans.elapsed_ms, 'answered_at', v_opp_ans.submitted_at)
               else jsonb_build_object('answer', null, 'is_correct', null, 'elapsed_ms', null, 'answered_at', null) end
      ),
      'reveal_ends_at', p_round.reveal_ends_at
    );
    v_json := v_json || jsonb_build_object('result', v_result);
  end if;
  return v_json;
end $$;

-- 4.2 房间快照（按调用者视角算 my/opp）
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

  if v_duel.status = 'finished' and v_duel.finish_reason = 'rounds' then
    if v_duel.winner = 'draw' then
      v_raw := public.duel_xp_of(v_my_score, true);
    elsif v_duel.winner = v_seat then
      v_raw := public.duel_xp_of(v_my_score, false);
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


-- ============================================================
-- 5. 客户端 RPC（8 个）
-- ============================================================

-- 5.1 池预览（只读）
create or replace function public.duel_pool_preview(p_syllabus text, p_scope jsonb)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_scope jsonb;
  v_pool jsonb;
  v_c int;
  v_s int;
  v_enough boolean;
  v_reason text := null;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;
  if p_syllabus is null or p_syllabus not in ('9699', '0495') then
    raise exception 'bad_syllabus';
  end if;
  v_scope := public.duel_clean_scope(p_scope);
  v_pool := public.duel_pool(p_syllabus, v_scope);
  v_c := jsonb_array_length(v_pool -> 'choice');
  v_s := jsonb_array_length(v_pool -> 'spell');
  v_enough := v_c >= 8 and v_s >= 2;
  if not v_enough then
    v_reason := '当前范围可用术语不足：选择题池 ' || v_c || ' 个（至少 8 个），默写候选 ' || v_s || ' 个（至少 2 个）。';
  end if;
  return jsonb_build_object(
    'pool_size', v_c, 'spell_pool_size', v_s,
    'min_required', 8, 'enough', v_enough, 'reason', v_reason
  );
end $$;

-- 5.2 建房
create or replace function public.duel_create(p_syllabus text, p_scope jsonb)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_scope jsonb;
  v_pool jsonb;
  v_code text;
  v_try int;
  v_i int;
  v_alpha constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  v_rowid uuid;
  v_inserted boolean := false;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;
  if p_syllabus is null or p_syllabus not in ('9699', '0495') then
    raise exception 'bad_syllabus';
  end if;
  v_scope := public.duel_clean_scope(p_scope);
  v_pool := public.duel_pool(p_syllabus, v_scope);
  if jsonb_array_length(v_pool -> 'choice') < 8 or jsonb_array_length(v_pool -> 'spell') < 2 then
    raise exception 'pool_insufficient';
  end if;

  for v_try in 1..20 loop
    v_code := '';
    for v_i in 1..6 loop
      v_code := v_code || substr(v_alpha, 1 + floor(random() * length(v_alpha))::int, 1);
    end loop;
    begin
      insert into public.duels (code, syllabus, scope, host_id, expires_at)
      values (v_code, p_syllabus, v_scope, v_uid, now() + interval '24 hours')
      returning id into v_rowid;
      v_inserted := true;
      exit;
    exception when unique_violation then
      -- 房码撞车：重试
    end;
  end loop;
  if not v_inserted then
    raise exception 'duel_code_failed';
  end if;
  return public.duel_build_snapshot(v_rowid, v_uid);
end $$;

-- 5.3 等待期改范围（仅房主、仅对手未进房）
create or replace function public.duel_update_scope(p_duel_id uuid, p_scope jsonb)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_duel public.duels;
  v_scope jsonb;
  v_pool jsonb;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;
  select * into v_duel from public.duels d where d.id = p_duel_id for update;
  if not found then
    raise exception 'room_not_found';
  end if;
  if v_duel.host_id <> v_uid then
    raise exception 'not_participant';
  end if;
  if v_duel.status <> 'waiting' then
    raise exception 'not_waiting';
  end if;
  if v_duel.guest_id is not null then
    raise exception 'scope_locked';
  end if;
  v_scope := public.duel_clean_scope(p_scope);
  v_pool := public.duel_pool(v_duel.syllabus, v_scope);
  if jsonb_array_length(v_pool -> 'choice') < 8 or jsonb_array_length(v_pool -> 'spell') < 2 then
    raise exception 'pool_insufficient';
  end if;
  update public.duels d set scope = v_scope, host_ready_at = null, rev = d.rev + 1, updated_at = now()
  where d.id = p_duel_id;
  return public.duel_build_snapshot(p_duel_id, v_uid);
end $$;

-- 5.4 凭房码加入
create or replace function public.duel_join(p_code text)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_code text := upper(btrim(coalesce(p_code, '')));
  v_duel public.duels;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;
  if v_code !~ '^[A-Z0-9]{6}$' then
    raise exception 'room_not_found';
  end if;
  select * into v_duel from public.duels d where d.code = v_code for update;
  if not found then
    raise exception 'room_not_found';
  end if;

  if v_duel.status = 'waiting' then
    if now() > v_duel.expires_at then
      raise exception 'room_expired';
    end if;
    if v_duel.host_id = v_uid or v_duel.guest_id = v_uid then
      return public.duel_build_snapshot(v_duel.id, v_uid);
    end if;
    if v_duel.guest_id is not null then
      raise exception 'room_full';
    end if;
    update public.duels d set guest_id = v_uid, guest_ready_at = null, rev = d.rev + 1, updated_at = now()
    where d.id = v_duel.id;
    return public.duel_build_snapshot(v_duel.id, v_uid);
  end if;

  if v_duel.status = 'playing' then
    if v_duel.host_id = v_uid or v_duel.guest_id = v_uid then
      return public.duel_build_snapshot(v_duel.id, v_uid);
    end if;
    raise exception 'room_started';
  end if;

  if v_duel.status = 'finished' then
    if v_duel.host_id = v_uid or v_duel.guest_id = v_uid then
      return public.duel_build_snapshot(v_duel.id, v_uid);
    end if;
    raise exception 'room_finished';
  end if;

  -- cancelled
  if now() > v_duel.expires_at then
    raise exception 'room_expired';
  end if;
  raise exception 'room_cancelled';
end $$;

-- 5.5 准备 / 取消准备；双方都准备好 → 抽题开第 1 题
create or replace function public.duel_ready(p_duel_id uuid, p_ready boolean)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_duel public.duels;
  v_ready boolean := coalesce(p_ready, false);
  v_changed boolean := false;
  v_both boolean;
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

  if v_duel.status = 'waiting' then
    if now() > v_duel.expires_at then
      update public.duels d set status = 'cancelled', rev = d.rev + 1, updated_at = now() where d.id = p_duel_id;
      return public.duel_build_snapshot(p_duel_id, v_uid);
    end if;

    if v_uid = v_duel.host_id then
      if v_ready and v_duel.host_ready_at is null then
        update public.duels d set host_ready_at = now() where d.id = p_duel_id;
        v_changed := true;
      elsif not v_ready and v_duel.host_ready_at is not null then
        update public.duels d set host_ready_at = null where d.id = p_duel_id;
        v_changed := true;
      end if;
    else
      if v_ready and v_duel.guest_ready_at is null then
        update public.duels d set guest_ready_at = now() where d.id = p_duel_id;
        v_changed := true;
      elsif not v_ready and v_duel.guest_ready_at is not null then
        update public.duels d set guest_ready_at = null where d.id = p_duel_id;
        v_changed := true;
      end if;
    end if;

    if v_changed then
      update public.duels d set rev = d.rev + 1, updated_at = now() where d.id = p_duel_id;
    end if;

    select d.host_ready_at is not null and d.guest_ready_at is not null and d.guest_id is not null
    into v_both from public.duels d where d.id = p_duel_id;
    if v_both then
      perform public.duel_start(p_duel_id);
    end if;
    return public.duel_build_snapshot(p_duel_id, v_uid);
  end if;

  return public.duel_build_snapshot(p_duel_id, v_uid);
end $$;

-- 5.6 提交答案（第一次提交即最终；幂等）
create or replace function public.duel_submit(p_duel_id uuid, p_round_no smallint, p_answer text)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_duel public.duels;
  v_round public.duel_rounds;
  v_secret public.duel_round_secrets;
  v_ans text;
  v_correct boolean;
  v_elapsed int;
  v_settled boolean := false;
  v_answers int;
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
  if p_round_no is null then
    return jsonb_build_object('accepted', false, 'reason', 'invalid_round');
  end if;

  select * into v_round from public.duel_rounds r
  where r.duel_id = p_duel_id and r.round_no = p_round_no for update;
  if not found then
    return jsonb_build_object('accepted', false, 'reason', 'invalid_round');
  end if;

  -- 已答过：幂等返回（即使该题已揭晓）
  if exists (select 1 from public.duel_answers a where a.round_id = v_round.id and a.user_id = v_uid) then
    return jsonb_build_object('accepted', true, 'already', true, 'snapshot', public.duel_build_snapshot(p_duel_id, v_uid));
  end if;

  if v_duel.status <> 'playing' or v_round.round_no <> v_duel.current_round then
    return jsonb_build_object('accepted', false, 'reason', 'round_closed', 'snapshot', public.duel_build_snapshot(p_duel_id, v_uid));
  end if;

  if v_round.state = 'open' and now() > v_round.deadline_at + interval '1 second' then
    perform public.duel_settle_p(p_duel_id, v_round.id);
    return jsonb_build_object('accepted', false, 'reason', 'deadline_passed', 'snapshot', public.duel_build_snapshot(p_duel_id, v_uid));
  end if;

  if v_round.state <> 'open' then
    return jsonb_build_object('accepted', false, 'reason', 'round_closed', 'snapshot', public.duel_build_snapshot(p_duel_id, v_uid));
  end if;

  v_ans := btrim(coalesce(p_answer, ''));
  if v_ans = '' or length(v_ans) > 120 then
    return jsonb_build_object('accepted', false, 'reason', 'invalid_answer');
  end if;
  if v_round.kind = 'choice' then
    v_ans := upper(v_ans);
    if v_ans not in ('A', 'B', 'C', 'D') then
      return jsonb_build_object('accepted', false, 'reason', 'invalid_answer');
    end if;
    if v_round.options is not null and not exists (
      select 1 from jsonb_array_elements(v_round.options) as o(e) where o.e ->> 'k' = v_ans
    ) then
      return jsonb_build_object('accepted', false, 'reason', 'invalid_answer');
    end if;
  end if;

  select * into v_secret from public.duel_round_secrets s where s.round_id = v_round.id;
  if not found then
    raise exception 'duel_secret_missing';
  end if;

  if v_round.kind = 'choice' then
    v_correct := (v_ans = v_secret.correct_key);
  else
    v_correct := exists (
      select 1 from public.vocab_answer_forms f
      where f.term_id = v_secret.term_id and f.form_normalized = public.normalize_answer(v_ans)
    );
  end if;

  v_elapsed := greatest(0, least(v_round.duration_ms,
    floor(extract(epoch from (now() - v_round.started_at)) * 1000)::int));

  insert into public.duel_answers (round_id, user_id, duel_id, answer, is_correct, elapsed_ms, submitted_at)
  values (v_round.id, v_uid, p_duel_id, v_ans, v_correct, v_elapsed, now());

  -- 计分统一在 duel_settle_p 里按本回合答案一次性累加（提交时只存答案，不改分数），
  -- 避免「提交 +1」和「结算再按正确数累加」重复计分。
  select count(*)::int into v_answers from public.duel_answers a where a.round_id = v_round.id;
  if v_answers >= 2 then
    perform public.duel_settle_p(p_duel_id, v_round.id);
    v_settled := true;
  else
    update public.duels d set rev = d.rev + 1, updated_at = now() where d.id = p_duel_id;
  end if;

  return jsonb_build_object('accepted', true, 'snapshot', public.duel_build_snapshot(p_duel_id, v_uid));
end $$;

-- 5.7 轮询 / 实时信号 / 回前台时同步（懒推进状态机）
create or replace function public.duel_sync(p_duel_id uuid)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_duel public.duels;
  v_round public.duel_rounds;
  v_next public.duel_rounds;
  v_winner text;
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

  if v_duel.status = 'waiting' then
    if now() > v_duel.expires_at then
      update public.duels d set status = 'cancelled', rev = d.rev + 1, updated_at = now() where d.id = p_duel_id;
    end if;
    return public.duel_build_snapshot(p_duel_id, v_uid);
  end if;

  if v_duel.status = 'playing' then
    select * into v_round from public.duel_rounds r
    where r.duel_id = p_duel_id and r.round_no = v_duel.current_round for update;
    if found then
      if v_round.state = 'open' and now() > v_round.deadline_at + interval '1 second' then
        perform public.duel_settle_p(p_duel_id, v_round.id);
      elsif v_round.state = 'revealed' and v_round.reveal_ends_at is not null and now() >= v_round.reveal_ends_at then
        if v_duel.current_round >= 5 then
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
          update public.duels d set
            status = 'finished', winner = v_winner, finish_reason = 'rounds',
            finished_at = now(), rev = d.rev + 1, updated_at = now()
          where d.id = p_duel_id;
          perform public.duel_award_xp(p_duel_id);
        else
          select * into v_next from public.duel_rounds r
          where r.duel_id = p_duel_id and r.round_no = v_duel.current_round + 1 for update;
          if found and v_next.state = 'pending' then
            update public.duel_rounds r set
              state = 'open', started_at = now(), deadline_at = now() + r.duration_ms * interval '1 millisecond'
            where r.id = v_next.id;
            update public.duels d set current_round = v_next.round_no, rev = d.rev + 1, updated_at = now()
            where d.id = p_duel_id;
          end if;
        end if;
      end if;
    end if;
  end if;

  return public.duel_build_snapshot(p_duel_id, v_uid);
end $$;

-- 5.8 离开 / 认输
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

  -- playing：认输 → 对手胜（不发 XP）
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
-- 6. xp_events 最小扩展
-- ============================================================

alter table public.xp_events drop constraint if exists xp_events_kind_chk;
alter table public.xp_events add constraint xp_events_kind_chk
  check (kind in ('answer', 'chain_complete', 'duel_complete'));

alter table public.xp_events drop constraint if exists xp_events_mode_chk;
alter table public.xp_events add constraint xp_events_mode_chk
  check (mode in ('choice', 'spelling', 'matching', 'crossword', 'cloze', 'chain', 'definition', 'duel'));

create unique index if not exists xp_events_duel_uniq
  on public.xp_events (user_id, session_id)
  where kind = 'duel_complete' and session_id is not null;


-- ============================================================
-- 7. 权限：内部 helper 全部收回；只授权对外 RPC 给 authenticated（5.1–5.8；另见第 8 节 duel_my_stats）
-- ============================================================

revoke all on function public.duel_trim_form(text) from public, anon, authenticated;
revoke all on function public.duel_plural_of(text) from public, anon, authenticated;
revoke all on function public.duel_singular_of(text) from public, anon, authenticated;
revoke all on function public.duel_last_word_variants(text) from public, anon, authenticated;
revoke all on function public.duel_static_term_alias(text) from public, anon, authenticated;
revoke all on function public.duel_term_mask_forms(jsonb) from public, anon, authenticated;
revoke all on function public.duel_mask_definition(jsonb) from public, anon, authenticated;
revoke all on function public.duel_opt_key(text) from public, anon, authenticated;
revoke all on function public.duel_visible_terms(text, jsonb) from public, anon, authenticated;
revoke all on function public.duel_clean_scope(jsonb) from public, anon, authenticated;
revoke all on function public.duel_pool(text, jsonb) from public, anon, authenticated;
revoke all on function public.duel_generate_set(public.duels) from public, anon, authenticated;
revoke all on function public.duel_settle_p(uuid, uuid) from public, anon, authenticated;
revoke all on function public.duel_start(uuid) from public, anon, authenticated;
revoke all on function public.duel_xp_of(int, boolean) from public, anon, authenticated;
revoke all on function public.duel_award_xp(uuid) from public, anon, authenticated;
revoke all on function public.duel_round_view(public.duel_rounds, public.duels, uuid) from public, anon, authenticated;
revoke all on function public.duel_build_snapshot(uuid, uuid) from public, anon, authenticated;

revoke all on function public.duel_pool_preview(text, jsonb) from public, anon;
grant execute on function public.duel_pool_preview(text, jsonb) to authenticated;
revoke all on function public.duel_create(text, jsonb) from public, anon;
grant execute on function public.duel_create(text, jsonb) to authenticated;
revoke all on function public.duel_update_scope(uuid, jsonb) from public, anon;
grant execute on function public.duel_update_scope(uuid, jsonb) to authenticated;
revoke all on function public.duel_join(text) from public, anon;
grant execute on function public.duel_join(text) to authenticated;
revoke all on function public.duel_ready(uuid, boolean) from public, anon;
grant execute on function public.duel_ready(uuid, boolean) to authenticated;
revoke all on function public.duel_submit(uuid, smallint, text) from public, anon;
grant execute on function public.duel_submit(uuid, smallint, text) to authenticated;
revoke all on function public.duel_sync(uuid) from public, anon;
grant execute on function public.duel_sync(uuid) to authenticated;
revoke all on function public.duel_leave(uuid) from public, anon;
grant execute on function public.duel_leave(uuid) to authenticated;

-- 说明：xp_events 的读写仍然只走安全定义者函数；不改动既有的 submit_xp_events 白名单，
-- 客户端不能自己上报 duel_complete / duel。


-- ============================================================
-- 8. 大厅战绩细条：我的竞速统计（只读聚合，不暴露对局明细）
--    口径：只统计 status = 'finished' 的对局（含认输局：认输方记负、对手记胜）；
--         平局计入对局总数，也计入胜率分母；最长连胜 = 按 finished_at 升序的连续胜场。
-- ============================================================

create or replace function public.duel_my_stats()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_played int := 0;
  v_wins int := 0;
  v_losses int := 0;
  v_draws int := 0;
  v_best int := 0;
begin
  if v_uid is null then
    raise exception 'not_authenticated';
  end if;

  with flagged as (
    select
      d.id,
      d.finished_at,
      case
        when d.winner = 'draw' then 'draw'
        when (d.winner = 'host' and d.host_id = v_uid)
          or (d.winner = 'guest' and d.guest_id = v_uid) then 'win'
        else 'loss'
      end as outcome
    from public.duels d
    where d.status = 'finished'
      and (d.host_id = v_uid or d.guest_id = v_uid)
  ),
  ranked as (
    select
      outcome,
      row_number() over (order by finished_at asc nulls last, id)
        - row_number() over (partition by outcome order by finished_at asc nulls last, id) as grp
    from flagged
  ),
  runs as (
    select count(*)::int as len from ranked where outcome = 'win' group by grp
  )
  select
    count(*)::int,
    count(*) filter (where outcome = 'win')::int,
    count(*) filter (where outcome = 'loss')::int,
    count(*) filter (where outcome = 'draw')::int,
    coalesce((select max(len) from runs), 0)
  into v_played, v_wins, v_losses, v_draws, v_best
  from flagged;

  return jsonb_build_object(
    'played', v_played,
    'wins', v_wins,
    'losses', v_losses,
    'draws', v_draws,
    'win_rate', case when v_played > 0 then round(v_wins::numeric * 100 / v_played)::int else null end,
    'best_streak', v_best
  );
end $$;

revoke all on function public.duel_my_stats() from public, anon;
grant execute on function public.duel_my_stats() to authenticated;

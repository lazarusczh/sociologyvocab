-- ============================================================
-- 同题竞速房（duel）冒烟测试
-- 全程在一个事务里，最后 ROLLBACK —— 不留任何测试数据。
--
-- 用法：psql <conn> -w -v ON_ERROR_STOP=1 -f app/scripts/duel-smoke-test.sql
-- 断言失败会 RAISE EXCEPTION 并中止；全部通过最后打印
--   NOTICE:  ALL DUEL SMOKE TESTS PASSED
-- ============================================================
\set ON_ERROR_STOP on
\pset pager off
\set QUIET on

begin;

do $do$
declare
  u1 uuid := '00000000-0000-0000-0000-0000000000a1';
  u2 uuid := '00000000-0000-0000-0000-0000000000a2';
  u3 uuid := '00000000-0000-0000-0000-0000000000a3';
  u5 uuid := '00000000-0000-0000-0000-0000000000a5';
  u6 uuid := '00000000-0000-0000-0000-0000000000a6';
  v jsonb;
  v2 jsonb;
  v_id uuid;
  v_code text;
  v_round record;
  v_kind text;
  v_ans text;
  v_wrong text;
  v_ck text;
  v_txt text;
  v_state text;
  v_round_no int;
  v_cnt int;
  v_other uuid;
  v_day date;
  v_raw int;
  v_xp int;
  v_fake uuid;
  rec record;
begin
  ------------------------------------------------------------------
  -- 0) 结构 / 权限 / 发布
  ------------------------------------------------------------------
  if (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname in ('duels','duel_rounds','duel_round_secrets','duel_answers')
        and c.relrowsecurity) <> 4 then
    raise exception 'FAIL: 4 duel tables must have RLS enabled';
  end if;
  if (select count(*) from pg_policies where schemaname = 'public' and tablename like 'duel%') <> 1 then
    raise exception 'FAIL: expected exactly 1 policy on duels';
  end if;
  if exists (select 1 from pg_policies where schemaname='public' and tablename in ('duel_rounds','duel_round_secrets','duel_answers')) then
    raise exception 'FAIL: secret tables must not have client policies';
  end if;
  if not exists (select 1 from pg_publication_tables where pubname='supabase_realtime' and schemaname='public' and tablename='duels') then
    raise exception 'FAIL: duels not in supabase_realtime publication';
  end if;

  if not has_table_privilege('authenticated','public.duels','select') then
    raise exception 'FAIL: authenticated must be able to select duels (realtime RLS check)';
  end if;
  if has_table_privilege('authenticated','public.duel_rounds','select')
     or has_table_privilege('authenticated','public.duel_round_secrets','select')
     or has_table_privilege('authenticated','public.duel_answers','select') then
    raise exception 'FAIL: round/secret/answer tables must not be client-selectable';
  end if;
  if has_table_privilege('anon','public.duels','select') then
    raise exception 'FAIL: anon must not select duels';
  end if;
  if has_function_privilege('authenticated','public.duel_pool(text,jsonb)','execute')
     or has_function_privilege('authenticated','public.duel_award_xp(uuid)','execute')
     or has_function_privilege('authenticated','public.duel_build_snapshot(uuid,uuid)','execute')
     or has_function_privilege('authenticated','public.duel_generate_set(public.duels)','execute')
     or has_function_privilege('authenticated','public.duel_xp_of(int,boolean)','execute') then
    raise exception 'FAIL: internal duel helpers must not be executable by authenticated';
  end if;
  if not (has_function_privilege('authenticated','public.duel_create(text,jsonb)','execute')
      and has_function_privilege('authenticated','public.duel_join(text)','execute')
      and has_function_privilege('authenticated','public.duel_ready(uuid,boolean)','execute')
      and has_function_privilege('authenticated','public.duel_submit(uuid,smallint,text)','execute')
      and has_function_privilege('authenticated','public.duel_sync(uuid)','execute')
      and has_function_privilege('authenticated','public.duel_leave(uuid)','execute')
      and has_function_privilege('authenticated','public.duel_pool_preview(text,jsonb)','execute')
      and has_function_privilege('authenticated','public.duel_update_scope(uuid,jsonb)','execute')) then
    raise exception 'FAIL: 8 public RPCs must be executable by authenticated';
  end if;
  if has_function_privilege('anon','public.duel_create(text,jsonb)','execute') then
    raise exception 'FAIL: anon must not execute duel_create';
  end if;

  if public.duel_xp_of(3,false) <> 12 or public.duel_xp_of(3,true) <> 6
     or public.duel_xp_of(0,false) <> 0 or public.duel_xp_of(0,true) <> 0
     or public.duel_xp_of(5,true) <> 10 or public.duel_xp_of(5,false) <> 20 then
    raise exception 'FAIL: duel_xp_of formula wrong';
  end if;

  raise notice 'PASS 0: schema / privileges / xp formula';

  ------------------------------------------------------------------
  -- 1) 池预览 & 参数校验
  ------------------------------------------------------------------
  perform set_config('request.jwt.claims', json_build_object('sub', u1)::text, true);

  v := public.duel_pool_preview('9699', '{"papers":["Paper 1","Paper 2","Paper 3","Paper 4"],"unitsByPaper":{}}'::jsonb);
  raise notice 'preview 9699 all: %', v;
  if (v->>'enough')::boolean is not true then
    raise exception 'FAIL: 9699 all-papers preview not enough: %', v;
  end if;
  v2 := public.duel_pool_preview('0495', '{"papers":["Paper 1","Paper 2"],"unitsByPaper":{}}'::jsonb);
  raise notice 'preview 0495 all: %', v2;
  if (v2->>'enough')::boolean is not true then
    raise exception 'FAIL: 0495 all-papers preview not enough: %', v2;
  end if;
  if (v2->>'spell_pool_size')::int >= (v->>'spell_pool_size')::int then
    raise exception 'FAIL: 0495 spell pool should be smaller than 9699 (scholars hidden)';
  end if;
  -- 只选一个空单元分组仍能出池（unitsByPaper 为空数组=不限）
  v := public.duel_pool_preview('9699', '{"papers":["Paper 1"],"unitsByPaper":{"Paper 1":[]}}'::jsonb);
  if (v->>'enough')::boolean is not true then
    raise exception 'FAIL: single-paper preview not enough: %', v;
  end if;

  begin
    perform public.duel_create('9699', '{"papers":[],"unitsByPaper":{}}'::jsonb);
    raise exception 'expected_bad_scope';
  exception when raise_exception then
    if sqlerrm <> 'bad_scope' then raise; end if;
  end;
  begin
    perform public.duel_create('9999', '{"papers":["Paper 1"],"unitsByPaper":{}}'::jsonb);
    raise exception 'expected_bad_syllabus';
  exception when raise_exception then
    if sqlerrm <> 'bad_syllabus' then raise; end if;
  end;
  raise notice 'PASS 1: pool preview + bad scope rejected';

  ------------------------------------------------------------------
  -- 2) 建房 / 改范围 / 加入 / 准备
  ------------------------------------------------------------------
  v := public.duel_create('9699', '{"papers":["Paper 1"],"unitsByPaper":{}}'::jsonb);
  v_id := (v #>> '{duel,id}')::uuid;
  v_code := v #>> '{duel,code}';
  if v #>> '{duel,status}' is distinct from 'waiting' then raise exception 'FAIL: create status %', v; end if;
  if v #>> '{duel,my_seat}' is distinct from 'host' then raise exception 'FAIL: create seat'; end if;
  if length(v_code) <> 6 then raise exception 'FAIL: code length'; end if;
  if v #>> '{duel,my_score}' is distinct from '0' or v #>> '{duel,my_time_ms}' is distinct from '0' then
    raise exception 'FAIL: initial score/time not 0';
  end if;
  if (v #>> '{duel,opponent_joined}')::boolean then raise exception 'FAIL: opponent should not have joined'; end if;

  -- 房主在无人入座时可改范围（改成 P1+P2），并清掉 ready
  v := public.duel_ready(v_id, true);
  if not (v #>> '{duel,host_ready}')::boolean then raise exception 'FAIL: host_ready should be true'; end if;
  v = public.duel_update_scope(v_id, '{"papers":["Paper 1","Paper 2"],"unitsByPaper":{}}'::jsonb);
  if jsonb_array_length(v #> '{duel,scope,papers}') <> 2 then raise exception 'FAIL: scope not updated'; end if;
  if (v #>> '{duel,host_ready}')::boolean then raise exception 'FAIL: update_scope should clear host_ready'; end if;
  -- 取消准备
  v := public.duel_ready(v_id, false);
  if (v #>> '{duel,host_ready}')::boolean then raise exception 'FAIL: host_ready should be false after unready'; end if;

  -- u2 加入
  perform set_config('request.jwt.claims', json_build_object('sub', u2)::text, true);
  v2 := public.duel_join(lower(v_code));  -- 小写也应可加入
  if v2 #>> '{duel,my_seat}' is distinct from 'guest' then raise exception 'FAIL: join seat %', v2->'duel'; end if;
  if not (v2 #>> '{duel,opponent_joined}')::boolean then raise exception 'FAIL: guest should see opponent_joined'; end if;
  if (v2 #>> '{duel,host_ready}')::boolean then raise exception 'FAIL: guest should see host not ready'; end if;
  -- 重复 join 幂等
  v2 := public.duel_join(v_code);
  if (v2 #>> '{duel,my_seat}') is distinct from 'guest' then raise exception 'FAIL: re-join seat'; end if;
  -- 入座后房主不能再改范围
  perform set_config('request.jwt.claims', json_build_object('sub', u1)::text, true);
  begin
    perform public.duel_update_scope(v_id, '{"papers":["Paper 1"],"unitsByPaper":{}}'::jsonb);
    raise exception 'expected_scope_locked';
  exception when raise_exception then
    if sqlerrm <> 'scope_locked' then raise; end if;
  end;
  v = public.duel_sync(v_id);
  if not (v #>> '{duel,opponent_joined}')::boolean then raise exception 'FAIL: host should see opponent joined'; end if;
  -- 第三人不能加入
  perform set_config('request.jwt.claims', json_build_object('sub', u3)::text, true);
  begin
    perform public.duel_join(v_code);
    raise exception 'expected_room_full';
  exception when raise_exception then
    if sqlerrm <> 'room_full' then raise; end if;
  end;
  begin
    perform public.duel_sync(v_id);
    raise exception 'expected_not_participant';
  exception when raise_exception then
    if sqlerrm <> 'not_participant' then raise; end if;
  end;
  -- 非房主（guest）不能改范围
  perform set_config('request.jwt.claims', json_build_object('sub', u2)::text, true);
  begin
    perform public.duel_update_scope(v_id, '{"papers":["Paper 1"],"unitsByPaper":{}}'::jsonb);
    raise exception 'expected_not_participant';
  exception when raise_exception then
    if sqlerrm <> 'not_participant' then raise; end if;
  end;
  -- guest 未 ready 时 sync 仍 waiting
  v2 := public.duel_sync(v_id);
  if v2 #>> '{duel,status}' is distinct from 'waiting' then raise exception 'FAIL: should still be waiting'; end if;
  if v2 #>> '{duel,guest_ready}' is distinct from 'false' then raise exception 'FAIL: guest should not be ready'; end if;
  raise notice 'PASS 2: create / update_scope / join / ready toggle / guards';

  ------------------------------------------------------------------
  -- 3) 双方准备 → 开局
  ------------------------------------------------------------------
  perform set_config('request.jwt.claims', json_build_object('sub', u1)::text, true);
  v = public.duel_ready(v_id, true);
  if v #>> '{duel,status}' is distinct from 'waiting' then raise exception 'FAIL: should stay waiting with one ready'; end if;
  if not (v #>> '{duel,host_ready}')::boolean then raise exception 'FAIL: host_ready lost'; end if;

  perform set_config('request.jwt.claims', json_build_object('sub', u2)::text, true);
  v2 = public.duel_ready(v_id, true);
  if v2 #>> '{duel,status}' is distinct from 'playing' then raise exception 'FAIL: both ready should start: %', v2->'duel'; end if;
  if v2 #>> '{duel,current_round}' is distinct from '1' then raise exception 'FAIL: current_round should be 1'; end if;
  if v2 #>> '{round,state}' is distinct from 'open' then raise exception 'FAIL: round 1 should be open'; end if;
  if v2 #>> '{round,round_no}' is distinct from '1' then raise exception 'FAIL: round_no should be 1'; end if;
  if v2->'round' ? 'correct_key' then raise exception 'FAIL: correct_key leaked in open round'; end if;
  if v2::text like '%correct_key%' or v2::text like '%is_correct%' or v2::text like '%correct_text%' then
    raise exception 'FAIL: secret fields leaked in open snapshot: %', v2;
  end if;
  if (v2 #>> '{round,duration_ms}')::int not in (20000, 30000) then raise exception 'FAIL: bad duration'; end if;
  begin
    v2 := public.duel_submit(v_id, 2::smallint, 'A');
    if (v2->>'accepted')::boolean or v2->>'reason' <> 'round_closed' then
      raise exception 'FAIL: answering a non-current round should be round_closed: %', v2;
    end if;
  end;
  -- 开始后第三人仍无法 sync
  perform set_config('request.jwt.claims', json_build_object('sub', u3)::text, true);
  begin
    perform public.duel_sync(v_id);
    raise exception 'expected_not_participant';
  exception when raise_exception then
    if sqlerrm <> 'not_participant' then raise; end if;
  end;

  raise notice 'PASS 3: both-ready starts game; open snapshot has no secrets';

  ------------------------------------------------------------------
  -- 4) 打满 5 题：逐题作答 / 重复提交 / 超时结算 / 揭晓 / 推进
  ------------------------------------------------------------------
  for v_round_no in 1..5 loop
    select r.kind, r.state, s.correct_key, s.correct_text
      into v_round
      from public.duel_rounds r
      join public.duel_round_secrets s on s.round_id = r.id
     where r.duel_id = v_id and r.round_no = v_round_no;
    if v_round.state is distinct from 'open' then
      raise exception 'FAIL: round % state=%', v_round_no, v_round.state;
    end if;
    if (select count(*) from public.duel_rounds r where r.duel_id = v_id and r.state = 'open') <> 1 then
      raise exception 'FAIL: exactly one open round expected at round %', v_round_no;
    end if;
    v_kind := v_round.kind;
    v_ck := v_round.correct_key;
    v_txt := v_round.correct_text;

    if v_kind = 'choice' then
      v_ans := v_ck;
      select o.e->>'k' into v_wrong
        from public.duel_rounds r, jsonb_array_elements(r.options) as o(e)
       where r.duel_id = v_id and r.round_no = v_round_no and o.e->>'k' <> v_ck
       limit 1;
      if (select count(distinct o.e->>'k') from public.duel_rounds r, jsonb_array_elements(r.options) as o(e)
           where r.duel_id = v_id and r.round_no = v_round_no) <> 4 then
        raise exception 'FAIL: choice round % must offer 4 distinct keys', v_round_no;
      end if;
      if (select count(distinct upper(o.e->>'t')) from public.duel_rounds r, jsonb_array_elements(r.options) as o(e)
           where r.duel_id = v_id and r.round_no = v_round_no) <> 4 then
        raise exception 'FAIL: choice round % has duplicate option texts', v_round_no;
      end if;
    else
      v_ans := v_txt;
      v_wrong := 'zzzzquantumzzzz';
    end if;

    -- u1 先答对
    perform set_config('request.jwt.claims', json_build_object('sub', u1)::text, true);
    v := public.duel_submit(v_id, v_round_no::smallint, v_ans);
    if not coalesce((v->>'accepted')::boolean, false) then
      raise exception 'FAIL: u1 submit rejected round %: %', v_round_no, v;
    end if;
    if v #>> '{snapshot,round,state}' is distinct from 'open' then
      raise exception 'FAIL: round % settled after only one answer', v_round_no;
    end if;
    if (v #>> '{snapshot,round,my_submitted}')::boolean is not true
       or (v #>> '{snapshot,round,opponent_submitted}')::boolean is not false then
      raise exception 'FAIL: submit flags wrong after u1 answer';
    end if;
    if v::text like '%correct_key%' or v::text like '%is_correct%' or v::text like '%correct_text%' then
      raise exception 'FAIL: leak after u1 answered before reveal: %', v;
    end if;
    -- 同人重复提交（同一答案）幂等：不重复加分
    v2 := public.duel_submit(v_id, v_round_no::smallint, v_ans);
    if coalesce((v2->>'already')::boolean, false) is not true then
      raise exception 'FAIL: duplicate submit should return already=true: %', v2;
    end if;
    if (v2 #>> '{snapshot,round,state}') is distinct from 'open' then
      raise exception 'FAIL: duplicate submit changed round state';
    end if;

    if v_round_no = 2 then
      -- 第 2 题：只答了 u1；把时限拨到过去，u2 迟到提交 → 结算但判迟到
      update public.duel_rounds
         set started_at = now() - interval '40 seconds', deadline_at = now() - interval '2 seconds'
       where duel_id = v_id and round_no = 2;
      perform set_config('request.jwt.claims', json_build_object('sub', u2)::text, true);
      v2 := public.duel_submit(v_id, 2::smallint, 'anything');
      if (v2->>'accepted')::boolean or v2->>'reason' <> 'deadline_passed' then
        raise exception 'FAIL: late submit after deadline should be deadline_passed: %', v2;
      end if;
      if v2 #>> '{snapshot,round,state}' is distinct from 'revealed' then
        raise exception 'FAIL: late submit should trigger settlement: %', v2;
      end if;
      -- u2 视角：自己没答案，得分 0；对手 u1 对 1 题
      if v2 #>> '{snapshot,round,result,players,you,is_correct}' is not null then
        raise exception 'FAIL: u2 (no answer) should have null is_correct';
      end if;
      if v2 #>> '{snapshot,round,result,players,opponent,is_correct}' is distinct from 'true' then
        raise exception 'FAIL: u2 view of opponent correctness wrong';
      end if;
      if (v2 #>> '{snapshot,duel,my_score}')::int <> 0 or (v2 #>> '{snapshot,duel,opp_score}')::int <> 2 then
        raise exception 'FAIL: timeout-round scores wrong u2 view: %', v2->'snapshot'->'duel';
      end if;
      raise notice '  round 2 settled by deadline (u2 late submit -> deadline_passed)';
    else
      -- u2 答错 → 立即揭晓
      perform set_config('request.jwt.claims', json_build_object('sub', u2)::text, true);
      v2 := public.duel_submit(v_id, v_round_no::smallint, v_wrong);
      if not coalesce((v2->>'accepted')::boolean, false) then
        raise exception 'FAIL: u2 submit rejected round %: %', v_round_no, v2;
      end if;
      if v2 #>> '{snapshot,round,state}' is distinct from 'revealed' then
        raise exception 'FAIL: round % not revealed after both answered', v_round_no;
      end if;
      if v2 #>> '{snapshot,round,result,players,you,is_correct}' is distinct from 'false' then
        raise exception 'FAIL: u2 should be marked wrong in round %', v_round_no;
      end if;
      if v2 #>> '{snapshot,round,result,players,opponent,is_correct}' is distinct from 'true' then
        raise exception 'FAIL: u2 view of u1 should be correct in round %', v_round_no;
      end if;
      if (v2 #>> '{snapshot,duel,my_score}')::int <> 0 or (v2 #>> '{snapshot,duel,opp_score}')::int <> v_round_no then
        raise exception 'FAIL: u2 scores after round %: %', v_round_no, v2->'snapshot'->'duel';
      end if;
      if (v2 #>> '{snapshot,round,my_submitted}')::boolean is not true then
        raise exception 'FAIL: u2 my_submitted should be true';
      end if;
    end if;

    -- u1 视角再确认：揭晓中，分数 = 答对题数，正确答案文本正确
    perform set_config('request.jwt.claims', json_build_object('sub', u1)::text, true);
    v := public.duel_sync(v_id);
    if v #>> '{duel,status}' is distinct from 'playing' then raise exception 'FAIL: status should be playing in reveal of round %', v_round_no; end if;
    if v #>> '{round,round_no}' is distinct from v_round_no::text then raise exception 'FAIL: reveal round_no mismatch at %', v_round_no; end if;
    if v #>> '{round,state}' is distinct from 'revealed' then raise exception 'FAIL: u1 sync should still be revealed at round %', v_round_no; end if;
    if v #>> '{round,result,correct_text}' is distinct from v_txt then raise exception 'FAIL: revealed correct_text mismatch at round %', v_round_no; end if;
    if v_kind = 'choice' and (v #>> '{round,result,correct_option_key}') is distinct from v_ck then
      raise exception 'FAIL: revealed correct_option_key mismatch at round %', v_round_no;
    end if;
    if v #>> '{round,result,players,you,is_correct}' is distinct from 'true' then
      raise exception 'FAIL: u1 should be correct at round %', v_round_no;
    end if;
    if v #>> '{round,result,players,you,answer}' is distinct from v_ans then
      raise exception 'FAIL: u1 answer not echoed at round %', v_round_no;
    end if;
    if (v #>> '{duel,my_score}')::int <> v_round_no then
      raise exception 'FAIL: u1 score should be % after round %: %', v_round_no, v_round_no, v->'duel';
    end if;
    if (v #>> '{duel,my_time_ms}')::int < 0 then raise exception 'FAIL: negative time'; end if;

    -- 把揭晓停留拨到过去，u1 的 sync 推进
    update public.duel_rounds set reveal_ends_at = now() - interval '1 second'
     where duel_id = v_id and round_no = v_round_no and state = 'revealed';
    v := public.duel_sync(v_id);
    if v_round_no < 5 then
      if v #>> '{duel,status}' is distinct from 'playing' then raise exception 'FAIL: should stay playing after round %', v_round_no; end if;
      if (v #>> '{duel,current_round}')::int <> v_round_no + 1 then raise exception 'FAIL: current_round should advance to %; got %', v_round_no + 1, v->'duel'; end if;
      if v #>> '{round,round_no}' is distinct from (v_round_no + 1)::text then raise exception 'FAIL: next round not exposed'; end if;
      if v #>> '{round,state}' is distinct from 'open' then raise exception 'FAIL: next round should be open'; end if;
      -- 立刻再 sync 不应继续推进（下一题刚开始）
      v2 := public.duel_sync(v_id);
      if v2 #>> '{duel,current_round}' is distinct from (v_round_no + 1)::text or v2 #>> '{round,state}' is distinct from 'open' then
        raise exception 'FAIL: immediate second sync must not skip the new round';
      end if;
    else
      if v #>> '{duel,status}' is distinct from 'finished' then raise exception 'FAIL: should be finished after round 5: %', v->'duel'; end if;
      if v #>> '{duel,winner}' is distinct from 'host' or v #>> '{duel,finish_reason}' is distinct from 'rounds' then
        raise exception 'FAIL: final result wrong: %', v->'duel';
      end if;
      if jsonb_array_length(v->'rounds') <> 5 then raise exception 'FAIL: final rounds length'; end if;
      if v #>> '{xp_award,raw}' is distinct from '20' or v #>> '{xp_award,granted}' is distinct from '20' then
        raise exception 'FAIL: xp_award wrong: %', v->'xp_award';
      end if;
      if (v #>> '{round,round_no}') <> '5' then raise exception 'FAIL: final round snapshot should be round 5'; end if;
      raise notice '  final snapshot xp_award = %', v->'xp_award';
    end if;
  end loop;

  ------------------------------------------------------------------
  -- 5) 终局发 XP：仅胜者一条；重放幂等
  ------------------------------------------------------------------
  v := public.duel_sync(v_id);
  v2 := public.duel_sync(v_id);
  perform public.duel_award_xp(v_id);
  select count(*) into v_cnt from public.xp_events where kind = 'duel_complete' and session_id = v_id;
  if v_cnt <> 1 then raise exception 'FAIL: expected exactly 1 duel_complete event, got %', v_cnt; end if;
  select xp, user_id, mode, item_id, correct, score, session_id into rec
    from public.xp_events where kind = 'duel_complete' and session_id = v_id;
  if rec.xp <> 20 or rec.user_id <> u1 or rec.mode <> 'duel' or rec.item_id <> 'duel:' || v_id::text
     or rec.correct is not true or rec.score <> 1 then
    raise exception 'FAIL: xp event fields wrong: %', rec;
  end if;
  select coalesce(sum(xp), 0)::int into v_cnt from public.xp_events where user_id = u2 and kind = 'duel_complete';
  if v_cnt <> 0 then raise exception 'FAIL: loser must not get duel XP'; end if;
  if (v #>> '{xp_award,granted}') is distinct from '20' then raise exception 'FAIL: finished snapshot granted'; end if;

  -- 客户端伪造 duel_complete / duel：走 submit_xp_events 应被拒
  perform set_config('request.jwt.claims', json_build_object('sub', u1)::text, true);
  v2 := public.submit_xp_events(jsonb_build_array(jsonb_build_object(
    'event_id', gen_random_uuid()::text, 'kind', 'duel_complete', 'item_id', 'duel:forged',
    'mode', 'duel', 'correct', true, 'score', 1,
    'answered_at', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))));
  select count(*) into v_cnt from public.xp_events where user_id = u1 and kind = 'duel_complete';
  if v_cnt <> 1 then raise exception 'FAIL: forged duel_complete was accepted (count=%)', v_cnt; end if;
  raise notice 'PASS 4+5: 5-round state machine, scoring, reveal, idempotent XP award (submit_xp_events forged -> %)', v2;

  ------------------------------------------------------------------
  -- 6) 发奖上限 / 平局 / 取消与认输（直接造终局行，只调 duel_award_xp 验规则）
  ------------------------------------------------------------------
  v_day := (now() at time zone 'Asia/Shanghai')::date;
  -- 给 u1 造一个已用 374 XP 的普适 answer 事件（全天 400，余 6）
  insert into public.xp_events (user_id, event_id, kind, item_id, mode, correct, score, elapsed_ms, answered_at, day_key, xp)
  values (u1, gen_random_uuid(), 'answer', 'synthetic-cap', 'choice', true, 1, 1000, now(), v_day, 374);

  -- 6a) 全局帽：raw=20，但全局只剩 6 → 发 6
  insert into public.duels (code, syllabus, scope, host_id, guest_id, status, winner, finish_reason, host_score, guest_score, finished_at, host_time_ms, guest_time_ms)
  values ('ABCDEF', '9699', '{"papers":["Paper 1"],"unitsByPaper":{}}'::jsonb, u1, u2, 'finished', 'host', 'rounds', 5, 0, now(), 1000, 0)
  returning id into v_fake;
  perform public.duel_award_xp(v_fake);
  select xp into v_xp from public.xp_events where session_id = v_fake and kind = 'duel_complete';
  if v_xp is distinct from 6 then raise exception 'FAIL: global cap should truncate award to 6, got %', v_xp; end if;
  -- 重放不重复
  perform public.duel_award_xp(v_fake);
  select count(*) into v_cnt from public.xp_events where session_id = v_fake;
  if v_cnt <> 1 then raise exception 'FAIL: award replay duplicated row'; end if;

  -- 6b) 已到全局 400：仍写 xp=0 占位
  insert into public.duels (code, syllabus, scope, host_id, guest_id, status, winner, finish_reason, host_score, guest_score, finished_at, host_time_ms, guest_time_ms)
  values ('GHJKMN', '9699', '{"papers":["Paper 1"],"unitsByPaper":{}}'::jsonb, u1, u2, 'finished', 'host', 'rounds', 2, 0, now(), 500, 0)
  returning id into v_fake;
  perform public.duel_award_xp(v_fake);
  select xp into v_xp from public.xp_events where session_id = v_fake and kind = 'duel_complete';
  if v_xp is distinct from 0 then raise exception 'FAIL: global cap 0 should still write placeholder xp=0, got %', v_xp; end if;

  -- 6c) 竞速日帽 200：新用户 u3 已有 198 竞速 XP，本局 raw=20 → 发 2
  insert into public.xp_events (user_id, event_id, kind, item_id, mode, correct, score, elapsed_ms, answered_at, day_key, session_id, xp)
  values (u3, gen_random_uuid(), 'duel_complete', 'synthetic-198', 'duel', true, 1, null, now(), v_day, gen_random_uuid(), 198);
  insert into public.duels (code, syllabus, scope, host_id, guest_id, status, winner, finish_reason, host_score, guest_score, finished_at, host_time_ms, guest_time_ms)
  values ('PQRSTU', '9699', '{"papers":["Paper 1"],"unitsByPaper":{}}'::jsonb, u3, u2, 'finished', 'host', 'rounds', 5, 0, now(), 800, 0)
  returning id into v_fake;
  perform public.duel_award_xp(v_fake);
  select xp into v_xp from public.xp_events where session_id = v_fake and kind = 'duel_complete';
  if v_xp is distinct from 2 then raise exception 'FAIL: duel daily cap should truncate award to 2, got %', v_xp; end if;

  -- 6d) 有得分平局：双方各得 2×c（u2 首次，得 6；u3 仍受竞速帽限制）
  insert into public.duels (code, syllabus, scope, host_id, guest_id, status, winner, finish_reason, host_score, guest_score, finished_at, host_time_ms, guest_time_ms)
  values ('VWXYZ2', '9699', '{"papers":["Paper 1"],"unitsByPaper":{}}'::jsonb, u2, u3, 'finished', 'draw', 'rounds', 3, 3, now(), 1234, 1234)
  returning id into v_fake;
  perform public.duel_award_xp(v_fake);
  select count(*) into v_cnt from public.xp_events where session_id = v_fake and kind = 'duel_complete';
  if v_cnt <> 2 then raise exception 'FAIL: scored draw should write 2 events, got %', v_cnt; end if;
  select xp into v_xp from public.xp_events where session_id = v_fake and user_id = u2;
  if v_xp is distinct from 6 then raise exception 'FAIL: draw u2 xp should be 6, got %', v_xp; end if;
  -- 注：u3 duel cap = 198+2=200，剩余 0 → 平局 raw=6 截成 0，仍必须有占位行
  select xp into v_xp from public.xp_events where session_id = v_fake and user_id = u3;
  if v_xp is distinct from 0 then raise exception 'FAIL: u3 draw placeholder xp should be 0'; end if;

  -- 6e) 0:0 平局：不写任何事件
  insert into public.duels (code, syllabus, scope, host_id, guest_id, status, winner, finish_reason, host_score, guest_score, finished_at, host_time_ms, guest_time_ms)
  values ('345678', '9699', '{"papers":["Paper 1"],"unitsByPaper":{}}'::jsonb, u1, u2, 'finished', 'draw', 'rounds', 0, 0, now(), 0, 0)
  returning id into v_fake;
  perform public.duel_award_xp(v_fake);
  select count(*) into v_cnt from public.xp_events where session_id = v_fake and kind = 'duel_complete';
  if v_cnt <> 0 then raise exception 'FAIL: 0:0 draw must not write any event'; end if;

  -- 6f) 认输（forfeit）：不发 XP
  insert into public.duels (code, syllabus, scope, host_id, guest_id, status, winner, finish_reason, host_score, guest_score, finished_at, host_time_ms, guest_time_ms)
  values ('9ABCDE', '9699', '{"papers":["Paper 1"],"unitsByPaper":{}}'::jsonb, u2, u1, 'finished', 'guest', 'forfeit', 1, 0, now(), 0, 0)
  returning id into v_fake;
  perform public.duel_award_xp(v_fake);
  select count(*) into v_cnt from public.xp_events where session_id = v_fake and kind = 'duel_complete';
  if v_cnt <> 0 then raise exception 'FAIL: forfeit must not award XP'; end if;

  raise notice 'PASS 6: daily caps (200 duel / 400 global), zero placeholder, scored draw, 0:0 draw, forfeit';

  ------------------------------------------------------------------
  -- 7) 等待期离开 / 过期 / 取消；对局中离开 = 认输
  ------------------------------------------------------------------
  perform set_config('request.jwt.claims', json_build_object('sub', u1)::text, true);
  v := public.duel_create('9699', '{"papers":["Paper 1"],"unitsByPaper":{}}'::jsonb);
  v_id := (v #>> '{duel,id}')::uuid;
  v_code := v #>> '{duel,code}';
  perform set_config('request.jwt.claims', json_build_object('sub', u2)::text, true);
  perform public.duel_join(v_code);
  -- guest 离开等待房：清座位
  v2 := public.duel_leave(v_id);
  perform set_config('request.jwt.claims', json_build_object('sub', u1)::text, true);
  v := public.duel_sync(v_id);
  if (v #>> '{duel,opponent_joined}')::boolean or v #>> '{duel,status}' <> 'waiting' then
    raise exception 'FAIL: guest leaving waiting room should clear seat: %', v->'duel';
  end if;
  if has_table_privilege('authenticated', 'public.duel_round_secrets', 'select') then
    raise exception 'FAIL: secrets readable';
  end if;
  -- guest 可重新加入
  perform set_config('request.jwt.claims', json_build_object('sub', u2)::text, true);
  v2 := public.duel_join(v_code);
  if not (v2 #>> '{duel,opponent_joined}')::boolean then raise exception 'FAIL: re-join after leaving'; end if;
  -- 房主离开等待房 → cancelled
  perform set_config('request.jwt.claims', json_build_object('sub', u1)::text, true);
  perform public.duel_leave(v_id);
  v := public.duel_sync(v_id);
  if v #>> '{duel,status}' is distinct from 'cancelled' then raise exception 'FAIL: host leaving waiting should cancel: %', v->'duel'; end if;
  if (v #>> '{duel,expired}')::boolean then raise exception 'FAIL: host-cancelled must not be flagged expired'; end if;
  -- 取消后 guest 凭房码 join 应被拒（未过期 → room_cancelled）
  perform set_config('request.jwt.claims', json_build_object('sub', u2)::text, true);
  begin
    perform public.duel_join(v_code);
    raise exception 'expected_room_cancelled';
  exception when raise_exception then
    if sqlerrm <> 'room_cancelled' then raise; end if;
  end;

  -- 过期：新建等待房把 expires_at 拨到过去 → sync 变 cancelled + expired；join 拒绝 room_expired
  perform set_config('request.jwt.claims', json_build_object('sub', u1)::text, true);
  v := public.duel_create('9699', '{"papers":["Paper 1"],"unitsByPaper":{}}'::jsonb);
  v_id := (v #>> '{duel,id}')::uuid;
  v_code := v #>> '{duel,code}';
  update public.duels set expires_at = now() - interval '1 minute' where id = v_id;
  perform set_config('request.jwt.claims', json_build_object('sub', u2)::text, true);
  begin
    perform public.duel_join(v_code);
    raise exception 'expected_room_expired';
  exception when raise_exception then
    if sqlerrm <> 'room_expired' then raise; end if;
  end;
  perform set_config('request.jwt.claims', json_build_object('sub', u1)::text, true);
  v := public.duel_sync(v_id);
  if v #>> '{duel,status}' is distinct from 'cancelled' or not (v #>> '{duel,expired}')::boolean then
    raise exception 'FAIL: expired waiting room should be cancelled+expired: %', v->'duel';
  end if;

  -- 对局中离开（认输）：对手胜、finish_reason=forfeit、不发 XP
  v := public.duel_create('9699', '{"papers":["Paper 2"],"unitsByPaper":{}}'::jsonb);
  v_id := (v #>> '{duel,id}')::uuid;
  v_code := v #>> '{duel,code}';
  perform set_config('request.jwt.claims', json_build_object('sub', u2)::text, true);
  perform public.duel_join(v_code);
  perform public.duel_ready(v_id, true);
  perform set_config('request.jwt.claims', json_build_object('sub', u1)::text, true);
  v := public.duel_ready(v_id, true);
  if v #>> '{duel,status}' is distinct from 'playing' then raise exception 'FAIL: forfeit-room did not start'; end if;
  -- 房主答对第 1 题后自己认输
  select r.kind, s.correct_key, s.correct_text into v_round
    from public.duel_rounds r join public.duel_round_secrets s on s.round_id = r.id
   where r.duel_id = v_id and r.round_no = 1;
  if v_round.kind = 'choice' then v_ans := v_round.correct_key; else v_ans := v_round.correct_text; end if;
  v := public.duel_submit(v_id, 1::smallint, v_ans);
  v := public.duel_leave(v_id);
  if (v->>'ok')::boolean is not true then raise exception 'FAIL: leave should return ok'; end if;
  perform set_config('request.jwt.claims', json_build_object('sub', u2)::text, true);
  v2 := public.duel_sync(v_id);
  if v2 #>> '{duel,status}' is distinct from 'finished' or v2 #>> '{duel,finish_reason}' is distinct from 'forfeit' or v2 #>> '{duel,winner}' is distinct from 'guest' then
    raise exception 'FAIL: forfeit final state wrong: %', v2->'duel';
  end if;
  if (v2 -> 'xp_award') is distinct from 'null'::jsonb then raise exception 'FAIL: forfeit must not expose xp_award: %', v2 -> 'xp_award'; end if;
  if exists (select 1 from public.xp_events where kind = 'duel_complete' and session_id = v_id) then
    raise exception 'FAIL: forfeit wrote duel_complete XP';
  end if;
  -- 已结束房间再 leave 幂等 ok
  v := public.duel_leave(v_id);
  if (v->>'ok')::boolean is not true then raise exception 'FAIL: leave after finish not ok'; end if;

  raise notice 'PASS 7: waiting leave / cancel / expiry / forfeit (no XP)';

  ------------------------------------------------------------------
  -- 8) 大厅战绩细条：duel_my_stats
  ------------------------------------------------------------------
  if not has_function_privilege('authenticated','public.duel_my_stats()','execute')
     or has_function_privilege('anon','public.duel_my_stats()','execute') then
    raise exception 'FAIL: duel_my_stats grants wrong';
  end if;

  -- 全新用户：0 场时 win_rate 为 null，不除零
  perform set_config('request.jwt.claims', json_build_object('sub', u5)::text, true);
  v := public.duel_my_stats();
  if (v->>'played')::int <> 0 or (v->>'wins')::int <> 0 or v->'win_rate' is distinct from 'null'::jsonb
     or (v->>'best_streak')::int <> 0 then
    raise exception 'FAIL: fresh user stats wrong: %', v;
  end if;

  -- 自造一批对局（事务内，最后 rollback）：u5 是房主、u6 是访客
  -- 已结束 8 场：u5 胜 5（含对手认输）、负 2（含自己认输）、平 1；另有 3 场未结束不计。
  insert into public.duels (code, syllabus, scope, host_id, guest_id, status, winner, finish_reason, finished_at) values
    ('ZZZZZ2','9699','{"papers":["Paper 1"],"unitsByPaper":{}}', u5, u6, 'finished', 'host',  'rounds',  now() - interval '10 min'),
    ('ZZZZZ3','9699','{"papers":["Paper 1"],"unitsByPaper":{}}', u5, u6, 'finished', 'host',  'rounds',  now() - interval '9 min'),
    ('ZZZZZ4','9699','{"papers":["Paper 1"],"unitsByPaper":{}}', u5, u6, 'finished', 'guest', 'rounds',  now() - interval '8 min'),
    ('ZZZZZ5','9699','{"papers":["Paper 1"],"unitsByPaper":{}}', u5, u6, 'finished', 'host',  'rounds',  now() - interval '7 min'),
    ('ZZZZZ6','9699','{"papers":["Paper 1"],"unitsByPaper":{}}', u5, u6, 'finished', 'host',  'rounds',  now() - interval '6 min'),
    ('ZZZZZ7','9699','{"papers":["Paper 1"],"unitsByPaper":{}}', u5, u6, 'finished', 'draw',  'rounds',  now() - interval '5 min'),
    ('ZZZZZ8','9699','{"papers":["Paper 1"],"unitsByPaper":{}}', u5, u6, 'finished', 'host',  'rounds',  now() - interval '4 min'),
    ('ZZZZZ9','9699','{"papers":["Paper 1"],"unitsByPaper":{}}', u5, u6, 'finished', 'guest', 'forfeit', now() - interval '3 min'),
    ('ZZZZY2','9699','{"papers":["Paper 1"],"unitsByPaper":{}}', u5, u6, 'cancelled', null,  null,      null),
    ('ZZZZY3','9699','{"papers":["Paper 1"],"unitsByPaper":{}}', u5, u6, 'waiting',   null,  null,      null),
    ('ZZZZY4','9699','{"papers":["Paper 1"],"unitsByPaper":{}}', u5, u6, 'playing',   null,  null,      null),
    ('ZZZZY5','9699','{"papers":["Paper 1"],"unitsByPaper":{}}', u2, u3, 'finished',  'host', 'rounds',  now());

  perform set_config('request.jwt.claims', json_build_object('sub', u5)::text, true);
  v := public.duel_my_stats();
  if (v->>'played')::int <> 8 or (v->>'wins')::int <> 5 or (v->>'losses')::int <> 2
     or (v->>'draws')::int <> 1 or (v->>'win_rate')::int <> 63 or (v->>'best_streak')::int <> 2 then
    raise exception 'FAIL: host stats wrong: %', v;
  end if;

  perform set_config('request.jwt.claims', json_build_object('sub', u6)::text, true);
  v := public.duel_my_stats();
  if (v->>'played')::int <> 8 or (v->>'wins')::int <> 2 or (v->>'losses')::int <> 5
     or (v->>'draws')::int <> 1 or (v->>'win_rate')::int <> 25 or (v->>'best_streak')::int <> 1 then
    raise exception 'FAIL: guest stats wrong: %', v;
  end if;

  raise notice 'PASS 8: duel_my_stats (fresh / wins-losses-draws / streak / forfeit / isolation)';

  raise notice 'ALL DUEL SMOKE TESTS PASSED';
end $do$;

rollback;

-- 课堂同题竞速 冒烟脚本（整段事务内执行，最后 rollback，不留脏数据）
\set ON_ERROR_STOP 1
begin;

-- 1) 老师建赛：瑞士轮 3 轮、不同题
select set_config('request.jwt.claim.sub', '4ee6adff-8a0e-432b-b088-d452bc066154', true);
select (public.cd_create('冒烟-瑞士轮', 'swiss', '9699', '{"papers":["Paper 1","Paper 2","Paper 3"]}'::jsonb, 3, false)) as snap \gset
select (:'snap'::jsonb) ->> 'id' as cd_id \gset
select (:'snap'::jsonb) ->> 'live_session_id' as live_id \gset
select (:'snap'::jsonb) ->> 'status' as status_after_create, (:'snap'::jsonb) -> 'pool' as pool_info;

-- 2) 另外 3 个账号进直播间
select set_config('request.jwt.claim.sub', 'bb983f40-3ce7-487e-9a44-de195df7f17e', true);
select public.live_join_session(:'live_id'::uuid, null) is not null as joined_clara;
select set_config('request.jwt.claim.sub', '440f8d7a-32e3-4166-8c6b-fa2c5e1028d4', true);
select public.live_join_session(:'live_id'::uuid, null) is not null as joined_abc;
select set_config('request.jwt.claim.sub', '1025760f-42a3-419f-af0a-8b14e1e5a1ab', true);
select public.live_join_session(:'live_id'::uuid, null) is not null as joined_test;

-- 3) 老师 lobby 视图 → 配置 → 开始
select set_config('request.jwt.claim.sub', '4ee6adff-8a0e-432b-b088-d452bc066154', true);
select (public.cd_sync(:'cd_id'::uuid)) ->> 'status' as status_lobby, jsonb_array_length((public.cd_sync(:'cd_id'::uuid)) -> 'roster') as roster_n;
select public.cd_configure(:'cd_id'::uuid, 'swiss', 2, true) as configured;
select (public.cd_start(:'cd_id'::uuid)) ->> 'status' as status_after_start, jsonb_array_length((public.cd_sync(:'cd_id'::uuid)) -> 'matches') as matches_n;

-- 4) 自动跑完两轮：每场双方都答对 → 立刻结算；改时间戳推进 → 进入下一题 / 下一轮
do $$
declare
  v_cd uuid;
  v_round int;
  m record;
  a record;
  p uuid;
  v_ans text;
  v_status text;
begin
  select id into v_cd from public.class_duels where host_id = '4ee6adff-8a0e-432b-b088-d452bc066154' order by created_at desc limit 1;
  for v_round in 1..2 loop
    perform set_config('request.jwt.claim.sub', '4ee6adff-8a0e-432b-b088-d452bc066154', true);
    perform public.cd_sync(v_cd);
    select status into v_status from public.class_duels where id = v_cd;
    if v_status = 'round_over' then
      perform public.cd_next_round(v_cd);
    end if;
    update public.class_duels set round_opens_at = now() - interval '1 second' where id = v_cd;
    perform public.cd_sync(v_cd);
    for m in select * from public.class_duel_matches where class_duel_id = v_cd and round_no = v_round and duel_id is not null and result is null loop
      for a in select dr.id, dr.round_no, s.correct_key, s.correct_text, dr.kind, dr.duel_id
                 from public.duel_rounds dr join public.duel_round_secrets s on s.round_id = dr.id
                where dr.duel_id = m.duel_id order by dr.round_no loop
        for p in select m.player_a union all select m.player_b loop
          perform set_config('request.jwt.claim.sub', p::text, true);
          v_ans := case when a.kind = 'choice' then a.correct_key else a.correct_text end;
          perform public.duel_submit(a.duel_id, a.round_no, v_ans);
        end loop;
        update public.duel_rounds set reveal_ends_at = now() - interval '1 second' where id = a.id and state = 'revealed';
        perform set_config('request.jwt.claim.sub', '4ee6adff-8a0e-432b-b088-d452bc066154', true);
        perform public.duel_tick(a.duel_id);
      end loop;
      update public.duel_rounds set deadline_at = now() - interval '1 second' where duel_id = m.duel_id and state = 'open';
      perform set_config('request.jwt.claim.sub', '4ee6adff-8a0e-432b-b088-d452bc066154', true);
      perform public.duel_tick(m.duel_id);
    end loop;
  end loop;
  perform set_config('request.jwt.claim.sub', '4ee6adff-8a0e-432b-b088-d452bc066154', true);
  perform public.cd_sync(v_cd);
end $$;

-- 5) 看最终快照
select (public.cd_sync(:'cd_id'::uuid)) ->> 'status' as final_status,
       (public.cd_sync(:'cd_id'::uuid)) -> 'standings' as standings,
       (public.cd_sync(:'cd_id'::uuid)) -> 'matches' as matches;
select count(*) as review_sets from jsonb_array_elements((public.cd_sync(:'cd_id'::uuid)) -> 'review' -> 'sets');

rollback;

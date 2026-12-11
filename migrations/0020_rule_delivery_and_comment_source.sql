-- Existing work keeps its original snapshot. Only a new, explicit activation
-- starts reading Instagram. The range stays anchored to enabled_since.
alter table hypeup_rule_backfill add column source_state jsonb,
  add column source_failures integer not null default 0;
create table hypeup_rule_backfill_result (
  rule_id text primary key references hypeup_rule(id) on delete cascade,
  user_id text not null references hypeup_user(id) on delete cascade,
  activated_at timestamptz not null,
  state text not null check (state in ('checking','waiting','complete','failed','cancelled')),
  matched integer not null default 0
);
alter table hypeup_rule_backfill_result enable row level security;
revoke all on table hypeup_rule_backfill_result from public;
do $$ declare role_name text; begin
  for role_name in select rolname from pg_roles where rolname in ('anon','authenticated','service_role') loop
    execute format('revoke all on table public.hypeup_rule_backfill_result from %I',role_name);
  end loop;
end $$;

create or replace function snapshot_hypeup_rule_backfill() returns trigger
language plpgsql security invoker set search_path = pg_catalog as $$
declare ids text[] := '{}'; source jsonb;
begin
  if new.include_recent_comments then
    update public.hypeup_rule set include_recent_comments=false where id=new.id;
  end if;
  if tg_op='UPDATE' then
    if new.enabled=old.enabled and
       (to_jsonb(new)-array['name','updated_at','include_recent_comments']) =
       (to_jsonb(old)-array['name','updated_at','include_recent_comments']) then return new; end if;
    delete from public.hypeup_rule_backfill where rule_id=new.id;
    update public.hypeup_rule_backfill_result set state='cancelled'
      where rule_id=new.id and state in ('checking','waiting');
    if new.enabled=old.enabled then return new; end if;
  end if;
  if not new.enabled or not new.include_recent_comments then return new; end if;

  if new.user_id='demo-user' then
    select coalesce(array_agg(c.id order by c.timestamp,c.id),'{}') into ids
      from public.hypeup_comment c where c.user_id=new.user_id and c.parent_id is null
      and (new.scope='ALL' or c.media_id=new.media_id)
      and c.timestamp between new.enabled_since-interval '24 hours' and new.enabled_since
      and c.automation_processed_at is null and not c.replied_public and not c.replied_private;
  else
    source := case when new.scope='MEDIA' then
      jsonb_build_array(jsonb_build_object('kind','post','mediaId',new.media_id))
      else '[{"kind":"feed"}]'::jsonb end;
  end if;
  insert into public.hypeup_rule_backfill_result(rule_id,user_id,activated_at,state)
    values(new.id,new.user_id,new.enabled_since,case when source is null and cardinality(ids)=0 then 'complete' else 'checking' end)
    on conflict (rule_id) do update set activated_at=excluded.activated_at,state=excluded.state,matched=0;
  if source is not null or cardinality(ids)>0 then
    insert into public.hypeup_rule_backfill(rule_id,user_id,activated_at,comment_ids,source_state)
      values(new.id,new.user_id,new.enabled_since,ids,source);
    perform public.wake_hypeup_rule_backfill(new.id);
  end if;
  return new;
end;
$$;

create index hypeup_log_rule_sends on hypeup_event_log(user_id,rule_id,type)
  where success and rule_id is not null and type in ('PUBLIC_REPLY','PRIVATE_REPLY');

-- The opening-button message was recorded exclusively by the follower gate.
-- Generic historical inbox replies can be manual, so leave those unassigned.
update hypeup_event_log e set rule_id=g.rule_id, meta=coalesce(e.meta,'{}'::jsonb)||'{"ruleAttribution":"follower_opening"}'
from hypeup_follow_gate g join hypeup_rule r on r.id=g.rule_id and r.user_id=g.user_id
where e.user_id=g.user_id and e.comment_id=g.comment_id and e.rule_id is null and e.success
  and e.type='PRIVATE_REPLY' and e.message='팔로우 확인 버튼을 보냈습니다.'
  and g.created_at<=e.created_at
  and exists (select 1 from hypeup_event_log m where m.user_id=e.user_id and m.comment_id=e.comment_id
    and m.type='MATCH' and m.success and m.rule_id=g.rule_id and m.created_at<=e.created_at)
  and not exists (select 1 from hypeup_event_log m where m.user_id=e.user_id and m.comment_id=e.comment_id
    and m.type='MATCH' and m.success and m.rule_id<>g.rule_id);

-- Recover the paired public reply only if a completed gate, its explicitly
-- tagged final DM and an owner echo of the configured text all agree.
update hypeup_event_log e set rule_id=r.id, meta=coalesce(e.meta,'{}'::jsonb)||'{"ruleAttribution":"paired_owner_echo"}'
from hypeup_event_log d join hypeup_rule r on r.id=d.rule_id and r.user_id=d.user_id
  join hypeup_user u on u.id=d.user_id
  join hypeup_follow_gate g on g.rule_id=r.id and g.user_id=r.user_id and g.comment_id=d.comment_id
where e.rule_id is null and e.user_id=d.user_id and e.comment_id=d.comment_id and e.media_id=d.media_id
  and e.type='PUBLIC_REPLY' and e.success and d.type='PRIVATE_REPLY' and d.success
  and d.message='팔로워 확인 후 DM을 보냈습니다.' and g.status='sent'
  and e.created_at between d.created_at-interval '10 seconds' and d.created_at
  and exists(select 1 from hypeup_comment child where child.user_id=e.user_id and child.parent_id=e.comment_id
    and child.media_id=e.media_id and (child.ig_from_id=u.ig_user_id or lower(child.ig_from_username)=lower(u.username))
    and child.text=any(r.public_replies)
    and coalesce(child.timestamp,child.created_at) between e.created_at-interval '15 seconds' and e.created_at+interval '15 seconds')
  and not exists(select 1 from hypeup_event_log x where x.user_id=e.user_id and x.comment_id=e.comment_id
    and x.type='PUBLIC_REPLY' and x.success and x.id<>e.id)
  and not exists(select 1 from hypeup_event_log x where x.user_id=e.user_id and x.comment_id=e.comment_id
    and x.type='MATCH' and x.success and x.rule_id<>r.id);

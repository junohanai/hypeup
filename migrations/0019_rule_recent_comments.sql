-- This input belongs to an activation request. No existing rule is opted in.
alter table hypeup_rule add column include_recent_comments boolean not null default false;
alter table hypeup_follow_gate add column from_recent_comments boolean not null default false;

create table hypeup_rule_backfill (
  rule_id text primary key references hypeup_rule(id) on delete cascade,
  user_id text not null references hypeup_user(id) on delete cascade,
  activated_at timestamptz not null,
  comment_ids text[] not null,
  position integer not null default 0,
  available_at timestamptz not null default now(),
  wake_ticket uuid unique,
  lease uuid
);
alter table hypeup_rule_backfill enable row level security;
create index hypeup_comment_backfill_window on hypeup_comment(user_id, timestamp)
  where parent_id is null and automation_processed_at is null;

-- pg_net delivers after commit. A one-use ticket can only resume a confirmed run.
create function wake_hypeup_rule_backfill(wanted_rule text default null) returns void
language plpgsql security invoker set search_path = pg_catalog as $$
declare ticket uuid;
begin
  if to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is null then return; end if;
  for ticket in
    update public.hypeup_rule_backfill b
      set wake_ticket = gen_random_uuid(), lease = null, available_at = now() + interval '2 minutes'
      where rule_id in (select q.rule_id from public.hypeup_rule_backfill q
        where q.available_at <= now() and (wanted_rule is null or q.rule_id = wanted_rule)
        order by q.available_at limit 10 for update skip locked)
      returning b.wake_ticket
  loop
    execute 'select net.http_post($1, ''{}''::jsonb, ''{}''::jsonb, $2, 115000)'
      using 'https://www.lens4u.here/api/cron/comment-backfill'::text,
        jsonb_build_object('Authorization', 'Bearer ' || ticket::text, 'Content-Type', 'application/json');
  end loop;
end;
$$;

create function snapshot_hypeup_rule_backfill() returns trigger
language plpgsql security invoker set search_path = pg_catalog as $$
begin
  if new.include_recent_comments then
    -- Consume the input even on a stale client retry; it is never a saved preference.
    update public.hypeup_rule set include_recent_comments=false where id=new.id;
  end if;
  if tg_op = 'UPDATE' then
    if new.enabled = old.enabled then
      -- Editing the audience or messages cannot expand a previously confirmed run.
      if (to_jsonb(new) - array['name','updated_at','include_recent_comments']) is distinct from
         (to_jsonb(old) - array['name','updated_at','include_recent_comments']) then
        delete from public.hypeup_rule_backfill where rule_id = new.id;
      end if;
      return new;
    end if;
    delete from public.hypeup_rule_backfill where rule_id = new.id;
  end if;
  if not new.enabled or not new.include_recent_comments then return new; end if;
  insert into public.hypeup_rule_backfill(rule_id, user_id, activated_at, comment_ids)
    select new.id, new.user_id, new.enabled_since, array_agg(c.id order by c.timestamp, c.id)
    from public.hypeup_comment c join public.hypeup_user u on u.id = c.user_id
    where c.user_id = new.user_id and (new.scope = 'ALL' or c.media_id = new.media_id)
      and c.timestamp between new.enabled_since - interval '24 hours' and new.enabled_since
      and c.parent_id is null and c.automation_processed_at is null
      and not c.replied_public and not c.replied_private
      and (c.ig_from_id is not null or c.ig_from_username is not null)
      and c.ig_from_id is distinct from u.ig_user_id
      and lower(c.ig_from_username) is distinct from lower(u.username)
    having count(*) > 0;
  if found then perform public.wake_hypeup_rule_backfill(new.id); end if;
  return new;
end;
$$;
create trigger hypeup_rule_snapshot_recent after insert or update on hypeup_rule
  for each row execute function snapshot_hypeup_rule_backfill();

-- Hosted recovery only looks for pending work. It never creates a run.
do $$
begin
  if to_regprocedure('cron.schedule(text,text,text)') is not null
    and to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is not null then
    execute 'select cron.schedule($1,$2,$3)' using 'lens-rule-recent-comments',
      '* * * * *', 'select public.wake_hypeup_rule_backfill()';
  end if;
end;
$$;
revoke all on table hypeup_rule_backfill from public;
revoke all on function wake_hypeup_rule_backfill(text), snapshot_hypeup_rule_backfill() from public;
do $$
declare role_name text;
begin
  for role_name in select rolname from pg_roles where rolname in ('anon', 'authenticated', 'service_role') loop
    execute format('revoke all on table public.hypeup_rule_backfill from %I', role_name);
    execute format('revoke all on function public.wake_hypeup_rule_backfill(text), public.snapshot_hypeup_rule_backfill() from %I', role_name);
  end loop;
end;
$$;

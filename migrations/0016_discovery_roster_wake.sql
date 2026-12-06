create table if not exists public.hypeup_discovery_roster_wake (
  singleton boolean primary key default true check (singleton),
  primary_seen_at timestamptz,
  ticket text,
  ticket_expires_at timestamptz,
  check ((ticket is null) = (ticket_expires_at is null))
);

alter table public.hypeup_discovery_roster_wake enable row level security;

insert into public.hypeup_discovery_roster_wake (singleton, primary_seen_at)
values (true, (select last_tick_at from public.hypeup_discovery_roster_scheduler where singleton))
on conflict (singleton) do nothing;

-- Return a short-lived ticket only for an already running, actionable queue.
-- Updating the singleton serializes reservations with each other and with
-- primary scheduler heartbeats. It never claims a run or changes a job.
create or replace function public.reserve_hypeup_discovery_roster_wake()
returns text
language sql
volatile
security invoker
set search_path = pg_catalog
as $$
  update public.hypeup_discovery_roster_wake wake
  set ticket = gen_random_uuid()::text,
    ticket_expires_at = clock_timestamp() + interval '60 seconds'
  where wake.singleton
    and (wake.primary_seen_at is null or wake.primary_seen_at < clock_timestamp() - interval '120 seconds')
    and (wake.ticket is null or wake.ticket_expires_at <= clock_timestamp())
    and exists (
      select 1
      from public.hypeup_discovery_roster_run run
      join public.hypeup_discovery_roster_job job on job.run_id = run.id
      where run.state = 'running'
        and (run.lease_expires_at is null or run.lease_expires_at <= clock_timestamp())
        and job.available_at <= clock_timestamp()
        and (job.state = 'queued' or (job.state = 'running' and job.id = run.current_job_id))
        and (job.kind = 'following' or not exists (
          select 1 from public.hypeup_discovery_roster_job source
          where source.run_id = run.id and source.kind = 'following'
            and source.state in ('queued', 'running')
        ))
    )
  returning wake.ticket;
$$;

-- Optional transport: the app and the watchdog can both enqueue a wake without
-- a long-lived bearer. pg_net sends the request only after the transaction commits.
create or replace function public.enqueue_hypeup_discovery_roster_wake()
returns bigint
language plpgsql
volatile
security invoker
set search_path = pg_catalog
as $$
declare
  wake_ticket text;
  request_id bigint;
begin
  if to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is null then
    return null;
  end if;

  wake_ticket := public.reserve_hypeup_discovery_roster_wake();
  if wake_ticket is null then
    return null;
  end if;

  execute 'select net.http_post($1, ''{}''::jsonb, ''{}''::jsonb, $2, 115000)'
    into request_id
    using 'https://www.lens4u.here/api/cron/discovery-roster-wake'::text,
      jsonb_build_object('Authorization', 'Bearer ' || wake_ticket, 'Content-Type', 'application/json');
  return request_id;
end;
$$;

revoke all on table public.hypeup_discovery_roster_wake from public;
revoke all on function public.reserve_hypeup_discovery_roster_wake() from public;
revoke all on function public.enqueue_hypeup_discovery_roster_wake() from public;

-- Supabase can also grant direct access to API roles via default privileges.
do $$
declare client_role text;
begin
  for client_role in select rolname from pg_roles where rolname in ('anon', 'authenticated', 'service_role') loop
    execute format('revoke all on table public.hypeup_discovery_roster_wake from %I', client_role);
    execute format('revoke all on function public.reserve_hypeup_discovery_roster_wake() from %I', client_role);
    execute format('revoke all on function public.enqueue_hypeup_discovery_roster_wake() from %I', client_role);
  end loop;
end $$;

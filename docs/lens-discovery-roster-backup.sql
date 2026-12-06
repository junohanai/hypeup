-- Operator-only, after the matching app migration and production deployment.
-- Enable the standby without starting, resuming, or modifying any roster run.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

select cron.schedule(
  'lens-discovery-roster-wake',
  '30 seconds',
  'select public.enqueue_hypeup_discovery_roster_wake()'
);

-- Keep the standby's own health history from accumulating indefinitely.
select cron.schedule(
  'lens-discovery-roster-wake-trim',
  '17 3 * * *',
  $$delete from cron.job_run_details
    where end_time < now() - interval '7 days' and jobid in (
      select jobid from cron.job where jobname in ('lens-discovery-roster-wake', 'lens-discovery-roster-wake-trim')
    )$$
);

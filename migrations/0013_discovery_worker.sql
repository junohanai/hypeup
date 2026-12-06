create table if not exists hypeup_discovery_worker (
  worker_key text primary key,
  state text not null default 'waiting' check (state in (
    'waiting', 'ready', 'needs_login', 'restricted', 'account_not_eligible', 'offline'
  )),
  lease_id text,
  lease_expires_at timestamptz,
  next_start_at timestamptz not null default now(),
  last_checked_at timestamptz,
  last_success_at timestamptz,
  last_duration_ms integer check (last_duration_ms >= 0),
  check ((lease_id is null) = (lease_expires_at is null))
);

alter table hypeup_discovery_worker enable row level security;

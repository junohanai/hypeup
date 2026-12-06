create table if not exists hypeup_discovery_roster_run (
  id text primary key,
  state text not null default 'running' check (state in ('running', 'paused', 'completed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz,
  message text check (length(message) <= 240),
  lease_id text,
  lease_expires_at timestamptz,
  lease_version bigint not null default 0,
  current_job_id bigint,
  check ((state = 'completed') = (finished_at is not null)),
  check ((lease_id is null) = (lease_expires_at is null)),
  check ((lease_id is null) = (current_job_id is null)),
  check (state <> 'completed' or lease_id is null)
);

create unique index if not exists hypeup_discovery_roster_one_open_run_idx
  on hypeup_discovery_roster_run ((1)) where state in ('running', 'paused');

create index if not exists hypeup_discovery_roster_run_created_idx
  on hypeup_discovery_roster_run (created_at desc, id desc);

create table if not exists hypeup_discovery_roster_job (
  id bigint generated always as identity primary key,
  run_id text not null references hypeup_discovery_roster_run (id) on delete cascade,
  kind text not null check (kind in ('following', 'lookup')),
  username text not null check (username ~ '^[a-z0-9_](?:[a-z0-9_.]{0,28}[a-z0-9_])?$' and position('..' in username) = 0),
  state text not null default 'queued' check (state in ('queued', 'running', 'done', 'partial', 'skipped', 'failed')),
  available_at timestamptz not null default now(),
  attempts integer not null default 0 check (attempts >= 0),
  found integer check (found >= 0),
  expected bigint check (expected >= 0),
  message text check (length(message) <= 240),
  updated_at timestamptz not null default now(),
  unique (run_id, kind, username),
  check (kind = 'following' or (found is null and expected is null and state <> 'partial'))
);

create index if not exists hypeup_discovery_roster_job_due_idx
  on hypeup_discovery_roster_job (run_id, kind, id, available_at)
  where state in ('queued', 'running');

create table if not exists hypeup_discovery_roster_account (
  username text primary key check (username ~ '^[a-z0-9_](?:[a-z0-9_.]{0,28}[a-z0-9_])?$' and position('..' in username) = 0),
  state text not null default 'queued' check (state in ('queued', 'done', 'skipped', 'failed')),
  followers bigint check (followers >= 0),
  posts bigint check (posts >= 0),
  collected bigint check (collected >= 0),
  likes bigint check (likes >= 0),
  comments bigint check (comments >= 0),
  views bigint check (views >= 0),
  analysis_coverage double precision check (analysis_coverage between 0 and 1),
  analyzed_at timestamptz,
  last_attempt_at timestamptz,
  message text check (length(message) <= 240),
  check ((collected is null) = (analyzed_at is null)),
  check (analyzed_at is not null or (
    followers is null and posts is null and likes is null and comments is null
    and views is null and analysis_coverage is null
  ))
);

create table if not exists hypeup_discovery_roster_provenance (
  username text not null references hypeup_discovery_roster_account (username) on delete cascade,
  source_username text not null check (source_username ~ '^[a-z0-9_](?:[a-z0-9_.]{0,28}[a-z0-9_])?$' and position('..' in source_username) = 0),
  primary key (username, source_username)
);

create table if not exists hypeup_discovery_roster_scheduler (
  singleton boolean primary key default true check (singleton),
  last_tick_at timestamptz not null
);

alter table hypeup_discovery_roster_run enable row level security;
alter table hypeup_discovery_roster_job enable row level security;
alter table hypeup_discovery_roster_account enable row level security;
alter table hypeup_discovery_roster_provenance enable row level security;
alter table hypeup_discovery_roster_scheduler enable row level security;

-- Supabase can grant privileges by default for new public-schema tables.
revoke all on hypeup_discovery_roster_run, hypeup_discovery_roster_job,
  hypeup_discovery_roster_account, hypeup_discovery_roster_provenance,
  hypeup_discovery_roster_scheduler from public;
revoke all on sequence hypeup_discovery_roster_job_id_seq from public;

do $$
declare client_role text;
begin
  for client_role in select rolname from pg_roles where rolname in ('anon', 'authenticated') loop
    execute format('revoke all on hypeup_discovery_roster_run, hypeup_discovery_roster_job, hypeup_discovery_roster_account, hypeup_discovery_roster_provenance, hypeup_discovery_roster_scheduler from %I', client_role);
    execute format('revoke all on sequence hypeup_discovery_roster_job_id_seq from %I', client_role);
  end loop;
end $$;

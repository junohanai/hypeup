create table if not exists hypeup_discovery_analysis (
  username text primary key check (username ~ '^[a-z0-9_](?:[a-z0-9_.]{0,28}[a-z0-9_])?$' and position('..' in username) = 0),
  result jsonb,
  analyzed_at timestamptz,
  lease_id text,
  lease_expires_at timestamptz,
  check ((result is null) = (analyzed_at is null)),
  check ((lease_id is null) = (lease_expires_at is null)),
  check (result is not null or lease_id is not null),
  check (result is null or (
    jsonb_typeof(result) = 'object'
    and result ->> 'username' is not distinct from username
    and octet_length(result::text) <= 1048576
  ))
);

alter table hypeup_discovery_analysis enable row level security;

create index if not exists hypeup_discovery_analysis_age_idx
  on hypeup_discovery_analysis (analyzed_at asc nulls first);

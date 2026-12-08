-- Keep only the distributions needed for peer comparisons when the 24h display cache expires.
create table hypeup_discovery_benchmark (
  username text not null,
  kind text not null check (kind in ('post','reel')),
  followers bigint not null,
  analyzed_at timestamptz not null,
  comments double precision[],
  likes double precision,
  views double precision,
  density double precision,
  primary key(username, kind)
);
create index hypeup_discovery_benchmark_size on hypeup_discovery_benchmark(kind, followers);
alter table hypeup_discovery_benchmark enable row level security;
revoke all on hypeup_discovery_benchmark from public;

create function hypeup_discovery_benchmark_sample(snapshot jsonb)
returns table(kind text, comments double precision[], likes double precision, views double precision, density double precision)
language sql immutable as $$
  with media as (
    select item->>'kind' as kind,
      (item->'comments' @? '$ ? (@.type() == "number" && @ >= 0 && @ <= 9007199254740991 && @ == @.floor())') as has_comments,
      (item->'likes' @? '$ ? (@.type() == "number" && @ >= 0 && @ <= 9007199254740991 && @ == @.floor())') as has_likes,
      (item->'views' @? '$ ? (@.type() == "number" && @ >= 0 && @ <= 9007199254740991 && @ == @.floor())') as has_views,
      item
    from jsonb_array_elements(case when jsonb_typeof(snapshot->'items') = 'array' then snapshot->'items' else '[]'::jsonb end) item
    where item->>'kind' in ('post','reel')
  ), counts as (
    select kind, case when has_comments then (item->>'comments')::float8 end as c,
      case when has_likes then (item->>'likes')::float8 end as l,
      case when has_views and kind = 'reel' then (item->>'views')::float8 end as v
    from media
  )
  select kind,
    case when count(c) >= greatest(12, count(*) * 0.6) then array_agg(c order by c) filter(where c is not null) end,
    case when count(l) >= greatest(12, count(*) * 0.6) then percentile_cont(0.5) within group(order by l) end,
    case when count(v) >= greatest(12, count(*) * 0.6) then percentile_cont(0.5) within group(order by v) end,
    case when count(*) filter(where c is not null and v > 0) >= greatest(12, count(*) * 0.6)
      then percentile_cont(0.5) within group(order by c * 1000 / nullif(v, 0)) end
  from counts group by kind
$$;

create function hypeup_sync_discovery_benchmark() returns trigger language plpgsql as $$
begin
  delete from hypeup_discovery_benchmark where username = new.username;
  if new.result->>'source' in ('browser','api') and
    new.result->'followers' @? '$ ? (@.type() == "number" && @ >= 5000 && @ <= 9007199254740991 && @ == @.floor())' then
    insert into hypeup_discovery_benchmark
    select new.username, s.kind, (new.result->>'followers')::numeric::bigint, new.analyzed_at,
      s.comments, s.likes, s.views, s.density from hypeup_discovery_benchmark_sample(new.result) s
    where coalesce(cardinality(s.comments), s.likes, s.views, s.density) is not null;
  end if;
  return new;
end $$;

create trigger hypeup_discovery_benchmark_save after insert or update of result on hypeup_discovery_analysis
for each row when (new.result is not null) execute function hypeup_sync_discovery_benchmark();

insert into hypeup_discovery_benchmark
select a.username, s.kind, (a.result->>'followers')::numeric::bigint, a.analyzed_at, s.comments, s.likes, s.views, s.density
from hypeup_discovery_analysis a cross join lateral hypeup_discovery_benchmark_sample(a.result) s
where a.result->>'source' in ('browser','api') and a.result->'followers' @? '$ ? (@.type() == "number" && @ >= 5000 && @ <= 9007199254740991 && @ == @.floor())'
  and coalesce(cardinality(s.comments), s.likes, s.views, s.density) is not null;

revoke all on function hypeup_sync_discovery_benchmark() from public;
revoke all on function hypeup_discovery_benchmark_sample(jsonb) from public;
do $$
declare client_role text;
begin
  for client_role in select rolname from pg_roles where rolname in ('anon','authenticated') loop
    execute format('revoke all on hypeup_discovery_benchmark from %I', client_role);
    execute format('revoke all on function hypeup_discovery_benchmark_sample(jsonb) from %I', client_role);
    execute format('revoke all on function hypeup_sync_discovery_benchmark() from %I', client_role);
  end loop;
end $$;

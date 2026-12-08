import { randomUUID } from "node:crypto";
import { getSql } from "@/lib/db";
import { normalizeInstagramHandle } from "./discovery";
import {
  serializeRosterDiscoveryAnalysis,
  type DiscoveryAnalysisPublication,
} from "./discovery-cache.server";
import {
  DISCOVERY_ROSTER_FOLLOWING_LIMIT,
  DISCOVERY_ROSTER_PAGE_SIZE,
  DISCOVERY_ROSTER_SOURCES,
  type RosterAccount,
  type RosterAccountPage,
  type RosterAction,
  type RosterClaim,
  type RosterFinish,
  type RosterMetrics,
  type RosterProgress,
  type RosterResultQuery,
  type RosterRun,
  type RosterSource,
  type RosterTaskState,
} from "./discovery-roster-types";

const LEASE_SECONDS = 150;

type Timestamp = Date | string;

function timestamp(value?: Timestamp | null): string | null {
  return value == null ? null : new Date(value).toISOString();
}

function count(value?: number | null): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function safeMessage(message?: string): string | null {
  const value = message
    ?.replace(/[\r\n\t]+/g, " ")
    .replace(/https?:\/\/\S+/gi, "[주소 생략]")
    .replace(
      /\b(?:bearer\s+|(?:access[_ -]?token|password|secret)\s*[:=]\s*)\S+/gi,
      "[값 생략]",
    )
    .replace(/\s+/g, " ")
    .trim();
  return value ? Array.from(value).slice(0, 240).join("") : null;
}

function normalizeFollowing(handles: string[]): string[] {
  const matching = new Set<string>();
  for (const input of handles) {
    const handle = normalizeInstagramHandle(input);
    if (handle) matching.add(handle);
    if (matching.size === DISCOVERY_ROSTER_FOLLOWING_LIMIT) break;
  }
  return [...matching];
}

export async function controlDiscoveryRosterRun(
  action: RosterAction,
): Promise<void> {
  const sql = await getSql();
  if (action === "start") {
    await sql.query(
      `with started as (
        insert into hypeup_discovery_roster_run (id)
        values ($1) on conflict do nothing
        returning id
      )
      insert into hypeup_discovery_roster_job (run_id, kind, username)
      select started.id, 'following', source.username
      from started cross join jsonb_array_elements_text($2::jsonb)
        with ordinality as source(username, position)
      order by source.position`,
      [randomUUID(), JSON.stringify(DISCOVERY_ROSTER_SOURCES)],
    );
  } else if (action === "pause" || action === "resume") {
    const pause = action === "pause";
    const [transition] = await sql<{ resumed: boolean }>`
      update hypeup_discovery_roster_run
      set state = ${pause ? "paused" : "running"}, message = null, updated_at = now()
      where state = ${pause ? "running" : "paused"}
      returning true as resumed
    `;
    if (!pause && transition?.resumed) {
      // This schedules a request, not browser work in the admin invocation.
      // The standby clock retries if dispatch is temporarily unavailable.
      await sql`select public.enqueue_hypeup_discovery_roster_wake()`.catch(
        () => {
          console.warn(
            "Explorer roster wake could not be enqueued after resume",
          );
        },
      );
    }
  }
}

export async function claimDiscoveryRosterTask(
  allowWork = true,
  source: "primary" | "backup" = "primary",
): Promise<RosterClaim | null> {
  const sql = await getSql();
  const leaseId = randomUUID();
  const [row] = await sql.query<Omit<RosterClaim, "leaseId">>(
    `with heartbeat as (
      insert into hypeup_discovery_roster_scheduler (singleton, last_tick_at)
      values (true, clock_timestamp())
      on conflict (singleton) do update set
        last_tick_at = greatest(hypeup_discovery_roster_scheduler.last_tick_at, excluded.last_tick_at)
    ), primary_heartbeat as (
      update hypeup_discovery_roster_wake
      set primary_seen_at = clock_timestamp()
      where singleton and $1::boolean and $4::boolean and exists (
        select 1 from hypeup_discovery_roster_run run
        join hypeup_discovery_roster_job job on job.run_id = run.id
        where run.state = 'running' and job.state in ('queued', 'running')
      )
    ), candidate as materialized (
      select run.id as run_id, run.lease_version, job.id as job_id
      from hypeup_discovery_roster_run run
      join hypeup_discovery_roster_job job on job.run_id = run.id
      where $1::boolean and run.state = 'running'
        and (run.lease_expires_at is null or run.lease_expires_at <= clock_timestamp())
        and job.available_at <= clock_timestamp()
        and (job.state = 'queued' or (job.state = 'running' and job.id = run.current_job_id))
        and (job.kind = 'following' or not exists (
          select 1 from hypeup_discovery_roster_job first_job
          where first_job.run_id = run.id and first_job.kind = 'following'
            and first_job.state in ('queued', 'running')
        ))
      order by (job.state = 'running') desc, job.id
      limit 1
    ), leased as (
      update hypeup_discovery_roster_run run
      set lease_id = $2, lease_expires_at = clock_timestamp() + $3::int * interval '1 second',
        lease_version = run.lease_version + 1, current_job_id = candidate.job_id,
        updated_at = clock_timestamp()
      from candidate
      where run.id = candidate.run_id and run.state = 'running'
        and run.lease_version = candidate.lease_version
        and (run.lease_expires_at is null or run.lease_expires_at <= clock_timestamp())
      returning run.id, run.current_job_id
    )
    update hypeup_discovery_roster_job job
    set state = 'running', attempts = job.attempts + 1, updated_at = clock_timestamp()
    from leased where job.run_id = leased.id and job.id = leased.current_job_id
    returning leased.id as "runId", job.kind, job.username, job.attempts`,
    [allowWork, leaseId, LEASE_SECONDS, source === "primary"],
  );
  return row ? { ...row, leaseId } : null;
}

export async function hasPendingDiscoveryRosterWork(): Promise<boolean> {
  const sql = await getSql();
  const [row] = await sql<{ pending: boolean }>`
    select exists (
      select 1 from hypeup_discovery_roster_run run
      join hypeup_discovery_roster_job job on job.run_id = run.id
      where run.state = 'running' and job.state in ('queued', 'running')
    ) as pending
  `;
  return row?.pending === true;
}

export async function consumeDiscoveryRosterWakeTicket(
  ticket: string,
): Promise<boolean> {
  const sql = await getSql();
  const [row] = await sql<{ accepted: boolean }>`
    update hypeup_discovery_roster_wake
    set ticket = null, ticket_expires_at = null
    where singleton and ticket = ${ticket} and ticket_expires_at > clock_timestamp()
      and (primary_seen_at is null or primary_seen_at <= clock_timestamp() - interval '120 seconds')
      and exists (
        select 1 from hypeup_discovery_roster_run run
        where run.state = 'running' and coalesce(run.lease_expires_at <= clock_timestamp(), true)
      )
    returning true as accepted
  `;
  return row?.accepted === true;
}

type FinishData = {
  state: RosterTaskState;
  handles: string[];
  expected: number | null;
  found: number | null;
  message: string | null;
  retry: boolean;
  pause: boolean;
  retryAfter: number;
  clearsMetrics: boolean;
  snapshot: (RosterMetrics & { analyzedAt: string }) | null;
};

function finishData(
  kind: RosterClaim["kind"],
  outcome: RosterFinish,
): FinishData | null {
  const data: FinishData = {
    state: outcome.state === "retry" ? "queued" : outcome.state,
    handles: [],
    expected: null,
    found: null,
    message: safeMessage(outcome.message),
    retry: false,
    pause: false,
    retryAfter: 0,
    clearsMetrics: false,
    snapshot: null,
  };
  if (outcome.state === "retry") {
    data.retry = true;
    data.pause = outcome.pause === true;
    data.retryAfter = Number.isFinite(outcome.retryAfterSeconds)
      ? Math.max(1, Math.min(86_400, Math.ceil(outcome.retryAfterSeconds)))
      : 60;
  } else if (outcome.state === "skipped" || outcome.state === "failed") {
    data.clearsMetrics = outcome.clearMetrics === true;
  } else if ("handles" in outcome && kind === "following") {
    data.handles = normalizeFollowing(outcome.handles);
    data.found = data.handles.length;
    data.expected = count(outcome.total);
    if (data.expected != null && data.found < data.expected)
      data.state = "partial";
  } else if ("metrics" in outcome && kind === "lookup") {
    const analyzedAt = Date.parse(outcome.analyzedAt);
    const collected = count(outcome.metrics.collected);
    if (!Number.isFinite(analyzedAt) || collected == null) return null;
    const share = outcome.metrics.analysisCoverage;
    data.snapshot = {
      analyzedAt: new Date(Math.min(analyzedAt, Date.now())).toISOString(),
      followers: count(outcome.metrics.followers),
      posts: count(outcome.metrics.posts),
      collected,
      likes: count(outcome.metrics.likes),
      comments: count(outcome.metrics.comments),
      views: count(outcome.metrics.views),
      analysisCoverage:
        typeof share === "number" && share >= 0 && share <= 1 ? share : null,
    };
  } else {
    return null;
  }
  return data;
}

export async function finishDiscoveryRosterTask(
  claim: RosterClaim,
  outcome: RosterFinish,
  publication?: DiscoveryAnalysisPublication,
): Promise<boolean> {
  const data = finishData(claim.kind, outcome);
  if (!data) return false;
  const shared =
    publication?.kind === "public"
      ? serializeRosterDiscoveryAnalysis(claim.username, publication.result)
      : null;
  const privateAccount = publication?.kind === "private";
  if (
    publication &&
    (claim.kind !== "lookup" ||
      (publication.kind === "public"
        ? !shared || !data.snapshot
        : !data.clearsMetrics))
  )
    return false;
  const sql = await getSql();
  const [row] = await sql.query<{ id: string }>(
    `with payload as materialized (
      select * from jsonb_to_record($5::jsonb) as input(
        state text, handles jsonb, expected bigint, found int, message text,
        retry boolean, pause boolean, "retryAfter" int, "clearsMetrics" boolean, snapshot jsonb
      )
    ), next_handles as materialized (
      select handles.username, handles.position from payload
      cross join jsonb_array_elements_text(payload.handles) with ordinality as handles(username, position)
    ), locked_analysis as materialized (
      -- Hold the shared row until the roster fence and publication both finish.
      -- A waiting lock rechecks lease ownership after a concurrent replacement.
      select analysis.lease_expires_at
      from hypeup_discovery_analysis analysis
      where ($6::jsonb is not null or $7::boolean) and analysis.username = $4
        and analysis.lease_id = $2 and analysis.lease_expires_at > statement_timestamp()
      for update of analysis
    ), fenced as (
      update hypeup_discovery_roster_run run
      set lease_id = null, lease_expires_at = null, current_job_id = null,
        state = case when payload.retry and payload.pause then 'paused'
          when plan.completed then 'completed' else run.state end,
        finished_at = case when plan.completed then clock_timestamp() else null end,
        updated_at = clock_timestamp(),
        message = case when payload.retry then payload.message
          when run.state = 'paused' and not plan.completed then run.message else null end
      from payload, lateral (
        select current_job.id as job_id,
          not payload.retry and not exists (
            select 1 from hypeup_discovery_roster_job other
            where other.run_id = $1 and other.id <> current_job.id
              and other.state in ('queued', 'running')
          ) and not exists (
            select 1 from next_handles discovered
            where not exists (
              select 1 from hypeup_discovery_roster_job existing
              where existing.run_id = $1 and existing.kind = 'lookup'
                and existing.username = discovered.username
            )
          ) as completed
        from hypeup_discovery_roster_job current_job
        where current_job.run_id = $1 and current_job.kind = $3 and current_job.username = $4
          and current_job.state = 'running'
      ) plan
      where run.id = $1 and run.lease_id = $2 and run.lease_expires_at > clock_timestamp()
        and run.current_job_id = plan.job_id and run.state in ('running', 'paused')
        and (($6::jsonb is null and not $7::boolean) or exists (
          select 1 from locked_analysis where lease_expires_at > clock_timestamp()
        ))
      returning run.id, plan.job_id
    ), finished as (
      update hypeup_discovery_roster_job job
      set state = payload.state, found = payload.found, expected = payload.expected,
        message = payload.message, available_at = clock_timestamp() + payload."retryAfter" * interval '1 second',
        updated_at = clock_timestamp()
      from fenced, payload where job.id = fenced.job_id and job.run_id = fenced.id
      returning job.run_id, job.kind, job.username, job.state, job.updated_at, job.message
    ), cache_saved as (
      update hypeup_discovery_analysis analysis
      set result = $6::jsonb,
        analyzed_at = least((payload.snapshot->>'analyzedAt')::timestamptz, statement_timestamp()),
        lease_id = null, lease_expires_at = null
      from finished cross join payload
      where $6::jsonb is not null and finished.kind = 'lookup' and finished.state = 'done'
        and analysis.username = finished.username and analysis.lease_id = $2
        and analysis.lease_expires_at > statement_timestamp()
    ), cache_private as (
      delete from hypeup_discovery_analysis analysis using finished
      where $7::boolean and finished.kind = 'lookup' and analysis.username = finished.username
        and analysis.lease_id = $2 and analysis.lease_expires_at > statement_timestamp()
      returning analysis.username
    ), removed_benchmark as (
      delete from hypeup_discovery_benchmark b using cache_private where b.username = cache_private.username
    ), enqueued as (
      insert into hypeup_discovery_roster_job (run_id, kind, username)
      select finished.run_id, 'lookup', next_handles.username
      from finished cross join next_handles where finished.kind = 'following'
      order by next_handles.position
      on conflict (run_id, kind, username) do nothing
    ), discovered as (
      insert into hypeup_discovery_roster_account (username)
      select next_handles.username from finished cross join next_handles
      where finished.kind = 'following' on conflict (username) do nothing
    ), provenance as (
      insert into hypeup_discovery_roster_provenance (username, source_username)
      select next_handles.username, finished.username
      from finished cross join next_handles where finished.kind = 'following'
      on conflict (username, source_username) do nothing
    ), snapshots as (
      insert into hypeup_discovery_roster_account as account (
        username, state, last_attempt_at, message, followers, posts, collected,
        likes, comments, views, analysis_coverage, analyzed_at
      )
      select finished.username, finished.state, finished.updated_at, finished.message,
        snapshot.followers, snapshot.posts, snapshot.collected, snapshot.likes,
        snapshot.comments, snapshot.views, snapshot."analysisCoverage", snapshot."analyzedAt"
      from finished cross join payload
      left join lateral jsonb_to_record(payload.snapshot) as snapshot(
        followers bigint, posts bigint, collected bigint, likes bigint, comments bigint,
        views bigint, "analysisCoverage" double precision, "analyzedAt" timestamptz
      ) on true where finished.kind = 'lookup'
      on conflict (username) do update set
        state = excluded.state,
        last_attempt_at = excluded.last_attempt_at,
        message = excluded.message,
        followers = case when (select "clearsMetrics" from payload) then null
          when excluded.analyzed_at >= coalesce(account.analyzed_at, '-infinity') then excluded.followers else account.followers end,
        posts = case when (select "clearsMetrics" from payload) then null
          when excluded.analyzed_at >= coalesce(account.analyzed_at, '-infinity') then excluded.posts else account.posts end,
        collected = case when (select "clearsMetrics" from payload) then null
          when excluded.analyzed_at >= coalesce(account.analyzed_at, '-infinity') then excluded.collected else account.collected end,
        likes = case when (select "clearsMetrics" from payload) then null
          when excluded.analyzed_at >= coalesce(account.analyzed_at, '-infinity') then excluded.likes else account.likes end,
        comments = case when (select "clearsMetrics" from payload) then null
          when excluded.analyzed_at >= coalesce(account.analyzed_at, '-infinity') then excluded.comments else account.comments end,
        views = case when (select "clearsMetrics" from payload) then null
          when excluded.analyzed_at >= coalesce(account.analyzed_at, '-infinity') then excluded.views else account.views end,
        analysis_coverage = case when (select "clearsMetrics" from payload) then null
          when excluded.analyzed_at >= coalesce(account.analyzed_at, '-infinity') then excluded.analysis_coverage else account.analysis_coverage end,
        analyzed_at = case when (select "clearsMetrics" from payload) then null
          else greatest(excluded.analyzed_at, account.analyzed_at) end
    ) select id from fenced`,
    [
      claim.runId,
      claim.leaseId,
      claim.kind,
      claim.username,
      JSON.stringify({ ...data, snapshot: data.snapshot ?? undefined }),
      shared,
      privateAccount,
    ],
  );
  return row != null;
}

type MetricsRow = {
  followers: number | null;
  posts: number | null;
  collected: number | null;
  likes: number | null;
  comments: number | null;
  views: number | null;
  analysis_coverage: number | null;
  analyzed_at: Timestamp | null;
};

function metricsFromRow(row: MetricsRow): RosterMetrics | null {
  return row.collected == null
    ? null
    : {
        followers: row.followers,
        posts: row.posts,
        collected: row.collected,
        likes: row.likes,
        comments: row.comments,
        views: row.views,
        analysisCoverage: row.analysis_coverage,
      };
}

export async function getFreshDiscoveryRosterMetrics(
  username: string,
): Promise<{ metrics: RosterMetrics; analyzedAt: string } | null> {
  const handle = normalizeInstagramHandle(username);
  if (!handle) return null;
  const sql = await getSql();
  const [row] = await sql<MetricsRow>`
    select followers, posts, collected, likes, comments, views, analysis_coverage, analyzed_at
    from hypeup_discovery_roster_account
    where username = ${handle} and analyzed_at >= now() - interval '24 hours'
  `;
  if (!row) return null;
  const metrics = metricsFromRow(row);
  return metrics && row.analyzed_at
    ? { metrics, analyzedAt: timestamp(row.analyzed_at)! }
    : null;
}

export async function getDiscoveryRosterState(): Promise<{
  run: RosterRun | null;
  lastTickAt: string | null;
}> {
  const sql = await getSql();
  const [row] = await sql<{
    id: string | null;
    state: RosterRun["state"];
    created_at: Timestamp;
    updated_at: Timestamp;
    finished_at: Timestamp | null;
    last_tick_at: Timestamp | null;
    message: string | null;
    sources: (Omit<RosterSource, "updatedAt"> & { updatedAt: string })[];
    progress: RosterProgress;
    current: RosterRun["current"];
  }>`
    with latest as (
      select * from hypeup_discovery_roster_run
      order by (state in ('running', 'paused')) desc, created_at desc, id desc limit 1
    ), jobs as (
      select job.*, case when job.state = 'running' and not coalesce(latest.lease_expires_at > now(), false)
        then 'queued' else job.state end as visible_state
      from latest join hypeup_discovery_roster_job job on job.run_id = latest.id
    )
    select latest.id, latest.state, latest.created_at, latest.updated_at, latest.finished_at, latest.message,
      (select last_tick_at from hypeup_discovery_roster_scheduler where singleton) as last_tick_at,
      (select coalesce(jsonb_agg(jsonb_build_object(
        'username', jobs.username, 'state', jobs.visible_state, 'found', jobs.found,
        'expected', jobs.expected, 'message', jobs.message, 'updatedAt', jobs.updated_at
      ) order by jobs.id), '[]'::jsonb) from jobs where kind = 'following') as sources,
      (select jsonb_build_object(
        'total', count(*), 'queued', count(*) filter (where visible_state = 'queued'),
        'running', count(*) filter (where visible_state = 'running'),
        'done', count(*) filter (where visible_state = 'done'),
        'skipped', count(*) filter (where visible_state = 'skipped'),
        'failed', count(*) filter (where visible_state = 'failed')
      ) from jobs where kind = 'lookup') as progress,
      (select jsonb_build_object('kind', jobs.kind, 'username', jobs.username)
      from jobs where jobs.id = latest.current_job_id and jobs.visible_state = 'running') as current
    from (values (true)) as heartbeat(dummy) left join latest on true
  `;
  return {
    lastTickAt: timestamp(row?.last_tick_at),
    run: !row?.id
      ? null
      : {
          id: row.id,
          state: row.state,
          createdAt: timestamp(row.created_at)!,
          updatedAt: timestamp(row.updated_at)!,
          finishedAt: timestamp(row.finished_at),
          message: row.message,
          sources: row.sources.map((source) => ({
            ...source,
            updatedAt: timestamp(source.updatedAt),
          })),
          progress: row.progress,
          current: row.current,
        },
  };
}

const SORT_COLUMNS: Record<RosterResultQuery["sort"], string> = {
  updatedAt: "analyzed_at",
  username: "username",
  followers: "followers",
  posts: "posts",
  likes: "likes",
  comments: "comments",
  views: "views",
};

type AccountRow = MetricsRow & {
  username: string;
  sources: string[];
  visible_state: RosterTaskState;
  visible_message: string | null;
  visible_attempt_at: Timestamp | null;
};

export async function listDiscoveryRosterAccounts(
  query: RosterResultQuery,
): Promise<RosterAccountPage> {
  const sql = await getSql();
  const search =
    normalizeInstagramHandle(query.query) ??
    query.query.trim().replace(/^@/, "").toLowerCase().slice(0, 30);
  const page = Math.max(
    1,
    Math.min(2_147_483_647, Math.floor(count(query.page) ?? 1)),
  );
  const column = Object.hasOwn(SORT_COLUMNS, query.sort)
    ? SORT_COLUMNS[query.sort]
    : SORT_COLUMNS.updatedAt;
  const direction = query.direction === "asc" ? "asc" : "desc";
  const order = `${column} ${direction} nulls last${column === "username" ? "" : ", username asc"}`;
  const [row] = await sql.query<{
    total: number;
    page: number;
    accounts: AccountRow[];
  }>(
    `with active as (
      select id, lease_expires_at from hypeup_discovery_roster_run where state in ('running', 'paused')
    ), matches as materialized (
      select * from hypeup_discovery_roster_account where $1 = '' or strpos(username, $1) > 0
    ), bounds as (
      select count(*) as total, greatest(1, least($2::int, (count(*) + $3::int - 1) / $3::int)) as page
      from matches
    ), selected as (
      select * from matches order by ${order}
      limit $3::int offset (select (page - 1) * $3::int from bounds)
    ), details as (
      select selected.*,
        (select coalesce(jsonb_agg(source_username order by source_username), '[]'::jsonb)
          from hypeup_discovery_roster_provenance where username = selected.username) as sources,
        case when job.state = 'running' and active.lease_expires_at <= now() then 'queued'
          when job.state in ('queued', 'running') then job.state else selected.state end as visible_state,
        case when job.state in ('queued', 'running') then job.message else selected.message end as visible_message,
        case when job.state = 'running' then job.updated_at else selected.last_attempt_at end as visible_attempt_at
      from selected left join active on true left join hypeup_discovery_roster_job job
        on job.run_id = active.id and job.kind = 'lookup' and job.username = selected.username
    ) select bounds.total, bounds.page,
      (select coalesce(jsonb_agg(details order by ${order}), '[]'::jsonb) from details) as accounts
    from bounds`,
    [search, page, DISCOVERY_ROSTER_PAGE_SIZE],
  );
  return {
    rows: (row?.accounts ?? []).map((account): RosterAccount => ({
      username: account.username,
      sources: account.sources,
      state: account.visible_state,
      metrics: metricsFromRow(account),
      updatedAt: timestamp(account.analyzed_at),
      lastAttemptAt: timestamp(account.visible_attempt_at),
      message: account.visible_message,
    })),
    total: row?.total ?? 0,
    page: row?.page ?? 1,
    pageSize: DISCOVERY_ROSTER_PAGE_SIZE,
  };
}

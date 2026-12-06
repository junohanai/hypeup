import { getSql } from "@/lib/db";
import {
  DISCOVERY_BATCH_LIMIT,
  DISCOVERY_COMPARISON_LIMIT,
  instagramImageUrl,
  type DiscoveryResult,
} from "./discovery";
import type { DiscoveryRecentCreator } from "./discovery-gallery";

const MAX_RESULT_BYTES = 1_048_576;
const MAX_ITEMS = 1_500;
const GALLERY_CDN_URL =
  "^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])*(cdninstagram[.]com|fbcdn[.]net)/[^[:space:][:cntrl:]]+$";
const MAX_GALLERY_IMAGE_URL_LENGTH = 4_096;
type AnalysisRow = { result: DiscoveryResult; analyzed_at: Date | string };

function snapshot(row: AnalysisRow) {
  return {
    result: row.result,
    analyzedAt: new Date(row.analyzed_at).toISOString(),
  };
}

export async function readDiscoveryAnalysis(username: string) {
  const sql = await getSql();
  const [row] = await sql<AnalysisRow>`
    select result, analyzed_at from hypeup_discovery_analysis
    where username = ${username} and analyzed_at > now() - interval '24 hours'
      and result->>'source' in ('api', 'browser')
  `;
  return row ? snapshot(row) : null;
}

async function readDiscoveryAnalysesWithinLimit(
  usernames: string[],
  limit: number,
) {
  if (!usernames.length || usernames.length > limit) return [];
  const sql = await getSql();
  const rows = await sql.query<AnalysisRow>(
    `select result, analyzed_at from hypeup_discovery_analysis
     where username = any($1::text[])
       and analyzed_at > now() - interval '24 hours'
       and result->>'source' in ('api', 'browser')
     order by array_position($1::text[], username)
     limit $2`,
    [usernames, limit],
  );
  return rows.map(snapshot);
}

export function readDiscoveryAnalyses(usernames: string[]) {
  return readDiscoveryAnalysesWithinLimit(
    usernames,
    DISCOVERY_COMPARISON_LIMIT,
  );
}

export function readBatchDiscoveryAnalyses(usernames: string[]) {
  return readDiscoveryAnalysesWithinLimit(usernames, DISCOVERY_BATCH_LIMIT);
}

export async function readDiscoveryAnalysisConflict(
  username: string,
  refresh: boolean,
) {
  const sql = await getSql();
  const [row] = await sql<{
    running: boolean | null;
    result: DiscoveryResult | null;
    analyzed_at: Date | string | null;
  }>`
    select lease_expires_at > now() as running,
      case when reusable then result end as result,
      case when reusable then analyzed_at end as analyzed_at
    from (
      select lease_expires_at, result, analyzed_at,
        not ${refresh}::boolean and analyzed_at > now() - interval '24 hours'
          and result->>'source' in ('api', 'browser') as reusable
      from hypeup_discovery_analysis where username = ${username}
    ) as analysis
  `;
  return {
    running: row?.running === true,
    cached:
      row?.result && row.analyzed_at
        ? snapshot({ result: row.result, analyzed_at: row.analyzed_at })
        : null,
  };
}

export async function listRecentDiscoveryCreators(): Promise<
  DiscoveryRecentCreator[]
> {
  const sql = await getSql();
  const rows = await sql.query<DiscoveryRecentCreator>(
    `select recent.username,
       case when jsonb_typeof(recent.result->'name') = 'string' then
         left(nullif(btrim(recent.result->>'name'), ''), 120)
       end as name,
       case when length(recent.result->>'avatarUrl') <= $2
         and recent.result->>'avatarUrl' ~* $1
         and position(chr(92) in (recent.result->>'avatarUrl')) = 0
         then recent.result->>'avatarUrl'
       end as "avatarUrl",
       thumbnail.url as "coverUrl",
       case when jsonb_typeof(recent.result->'followers') = 'number' then
         case when (recent.result->>'followers')::numeric between 0 and 9007199254740991
           and mod((recent.result->>'followers')::numeric, 1) = 0
           then (recent.result->>'followers')::bigint
         end
       end as followers
     from (
       select username, result, analyzed_at
       from hypeup_discovery_analysis
       where analyzed_at > now() - interval '24 hours' and result->>'source' in ('api', 'browser')
       order by analyzed_at desc nulls last, username
       limit 12
     ) as recent
     left join lateral (
       select item->>'imageUrl' as url
       from jsonb_array_elements(case when jsonb_typeof(recent.result->'items') = 'array'
         then recent.result->'items' else '[]'::jsonb end) with ordinality as media(item, index)
       where length(item->>'imageUrl') <= $2 and item->>'imageUrl' ~* $1
         and position(chr(92) in (item->>'imageUrl')) = 0
       order by media.index
       limit 1
     ) as thumbnail on true
     order by recent.analyzed_at desc, recent.username`,
    [GALLERY_CDN_URL, MAX_GALLERY_IMAGE_URL_LENGTH],
  );
  return rows.map(({ username, name, avatarUrl, coverUrl, followers }) => ({
    username,
    name: name?.trim() || null,
    avatarUrl: instagramImageUrl(avatarUrl),
    coverUrl: instagramImageUrl(coverUrl),
    followers,
  }));
}

export async function claimDiscoveryAnalysis(
  username: string,
  leaseId: string,
  refresh: boolean,
) {
  const sql = await getSql();
  const [lease] = await sql.query<{ lease_id: string }>(
    `with expired as (
       delete from hypeup_discovery_analysis where username in (
         select username from hypeup_discovery_analysis
         where username <> $1 and (lease_expires_at is null or lease_expires_at <= now())
           and (analyzed_at is null or analyzed_at <= now() - interval '24 hours')
         order by analyzed_at asc nulls first limit 32 for update skip locked
       )
     )
     insert into hypeup_discovery_analysis as analysis (username, lease_id, lease_expires_at)
     values ($1, $2, clock_timestamp() + interval '180 seconds')
     on conflict (username) do update
       set lease_id = excluded.lease_id, lease_expires_at = excluded.lease_expires_at
     where (analysis.lease_expires_at is null or analysis.lease_expires_at <= now())
       and ($3::boolean or analysis.analyzed_at is null or analysis.analyzed_at <= now() - interval '24 hours')
     returning lease_id`,
    [username, leaseId, refresh],
  );
  return Boolean(lease);
}

export async function saveDiscoveryAnalysis(
  username: string,
  leaseId: string,
  result: DiscoveryResult,
): Promise<string | null> {
  if (
    result.source === "lens" ||
    result.username !== username ||
    result.items.length > MAX_ITEMS
  )
    return null;
  const json = JSON.stringify(result);
  if (Buffer.byteLength(json, "utf8") > MAX_RESULT_BYTES) return null;
  const sql = await getSql();
  const [saved] = await sql<{ analyzed_at: Date | string }>`
    update hypeup_discovery_analysis
    set result = ${json}::jsonb, analyzed_at = now(), lease_id = null, lease_expires_at = null
    where username = ${username} and lease_id = ${leaseId} and lease_expires_at > now()
    returning analyzed_at
  `;
  return saved ? new Date(saved.analyzed_at).toISOString() : null;
}

export async function releaseDiscoveryAnalysis(
  username: string,
  leaseId: string,
  knownPrivate = false,
) {
  const sql = await getSql();
  await sql.query(
    `with kept as (
       update hypeup_discovery_analysis set lease_id = null, lease_expires_at = null
       where username = $1 and lease_id = $2 and lease_expires_at > now()
         and not $3::boolean and analyzed_at > now() - interval '24 hours'
     )
     delete from hypeup_discovery_analysis
     where username = $1 and lease_id = $2 and lease_expires_at > now()
       and ($3 or analyzed_at is null or analyzed_at <= now() - interval '24 hours')`,
    [username, leaseId, knownPrivate],
  );
}

import { getSql } from "@/lib/db";
import {
  DISCOVERY_BATCH_LIMIT,
  DISCOVERY_COMPARISON_LIMIT,
  instagramImageUrl,
  normalizeInstagramHandle,
  type DiscoveryResult,
} from "./discovery";
import type {
  DiscoveryGallery,
  DiscoveryRecentCreator,
} from "./discovery-gallery";
import { DISCOVERY_ROSTER_MIN_FOLLOWERS } from "./discovery-roster-types";

const MAX_RESULT_BYTES = 1_048_576;
const MAX_ITEMS = 1_500;
// Postgres serializes JSONB with extra separators when checking the byte cap.
const ROSTER_RESULT_BYTES = MAX_RESULT_BYTES - 65_536;
const GALLERY_CDN_URL =
  "^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])*(cdninstagram[.]com|fbcdn[.]net)/[^[:space:][:cntrl:]]+$";
const MAX_GALLERY_IMAGE_URL_LENGTH = 4_096;
const GALLERY_PAGE_SIZE = 12;
type AnalysisRow = { result: DiscoveryResult; analyzed_at: Date | string };
type GalleryCursor = { time: string; username: string };

export type DiscoveryAnalysisPublication =
  { kind: "public"; result: DiscoveryResult } | { kind: "private" };

/** Project only confirmed public Instagram observations, never roster metadata. */
export function serializeRosterDiscoveryAnalysis(
  username: string,
  result: DiscoveryResult,
): string | null {
  if (
    (result.source !== "browser" && result.source !== "api") ||
    result.username !== username ||
    result.items.length > MAX_ITEMS
  )
    return null;
  const { profileSample } = result;
  const safe: DiscoveryResult = {
    username,
    source: result.source,
    name: result.name?.slice(0, 120),
    avatarUrl: instagramImageUrl(result.avatarUrl),
    followers: result.followers,
    following: result.following,
    mediaCount: result.mediaCount,
    profileSample: profileSample
      ? {
          collected: profileSample.collected,
          analyzed: profileSample.analyzed,
          totalApproximate: profileSample.totalApproximate,
        }
      : undefined,
    items: [],
    reelsUnavailable: result.reelsUnavailable,
    coverage:
      result.coverage === "complete" || result.coverage === "partial"
        ? result.coverage
        : undefined,
  };
  for (const item of result.items) {
    if (
      !/^[a-z0-9_-]{1,80}$/i.test(item.id) ||
      (item.kind !== "post" && item.kind !== "reel")
    )
      return null;
    const path = item.kind === "reel" ? "reel" : "p";
    const url = `https://www.instagram.com/${path}/${item.id}/`;
    if (item.url !== url) return null;
    safe.items.push({
      id: item.id,
      kind: item.kind,
      url,
      imageUrl: instagramImageUrl(item.imageUrl),
      title: item.title?.slice(0, 120),
      likes: item.likes,
      comments: item.comments,
      views: item.views,
    });
  }
  const json = JSON.stringify(safe);
  if (Buffer.byteLength(json, "utf8") <= ROSTER_RESULT_BYTES) return json;
  // Keep every measured item; only expendable image URLs are omitted for size.
  const cover = safe.items.find((item) => item.imageUrl !== null);
  for (const item of safe.items) if (item !== cover) item.imageUrl = null;
  const compact = JSON.stringify(safe);
  return Buffer.byteLength(compact, "utf8") <= ROSTER_RESULT_BYTES
    ? compact
    : null;
}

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

function parseGalleryCursor(value: string | undefined): GalleryCursor | null {
  if (value === undefined) return null;
  const invalidCursor = () =>
    new Error(
      "목록을 이어서 불러올 수 없어요. 탐색 페이지를 다시 열어 주세요.",
    );
  if (value.length > 160 || !/^[A-Za-z0-9_-]+$/.test(value))
    throw invalidCursor();
  let cursor: unknown;
  try {
    cursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }
  if (
    !cursor ||
    typeof cursor !== "object" ||
    !("time" in cursor) ||
    !("username" in cursor) ||
    typeof cursor.time !== "string" ||
    typeof cursor.username !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(cursor.time) ||
    !Number.isFinite(Date.parse(cursor.time)) ||
    normalizeInstagramHandle(cursor.username) !== cursor.username
  )
    throw invalidCursor();
  return { time: cursor.time, username: cursor.username };
}

export async function listRecentDiscoveryCreators(
  cursorValue?: string,
): Promise<Pick<DiscoveryGallery, "recent" | "nextCursor">> {
  const cursor = parseGalleryCursor(cursorValue);
  const sql = await getSql();
  const rows = await sql.query<
    DiscoveryRecentCreator & { cursor_time: string }
  >(
    `select recent.username,
       to_char(recent.analyzed_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_time,
       case when jsonb_typeof(recent.result->'name') = 'string' then
         left(nullif(btrim(recent.result->>'name'), ''), 120)
       end as name,
       case when length(recent.result->>'avatarUrl') <= $2
         and recent.result->>'avatarUrl' ~* $1
         and position(chr(92) in (recent.result->>'avatarUrl')) = 0
         then recent.result->>'avatarUrl'
       end as "avatarUrl",
       thumbnail.url as "coverUrl",
       recent.followers::bigint as followers
     from (
       select username, result, analyzed_at, counts.followers
       from hypeup_discovery_analysis as analysis
       cross join lateral (
         select case when jsonb_typeof(analysis.result->'followers') = 'number'
           then (analysis.result->>'followers')::numeric
         end as followers
       ) as counts
       where analyzed_at > now() - interval '24 hours' and result->>'source' in ('api', 'browser')
         and counts.followers between $6::numeric and 9007199254740991
         and mod(counts.followers, 1) = 0
         and ($3::timestamptz is null or analyzed_at < $3::timestamptz
           or (analyzed_at = $3::timestamptz and username > $4::text))
       order by analyzed_at desc nulls last, username
       limit $5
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
    [
      GALLERY_CDN_URL,
      MAX_GALLERY_IMAGE_URL_LENGTH,
      cursor?.time ?? null,
      cursor?.username ?? null,
      GALLERY_PAGE_SIZE + 1,
      DISCOVERY_ROSTER_MIN_FOLLOWERS,
    ],
  );
  const tail =
    rows.length > GALLERY_PAGE_SIZE ? rows[GALLERY_PAGE_SIZE - 1] : null;
  const recent = rows
    .slice(0, GALLERY_PAGE_SIZE)
    .map(({ username, name, avatarUrl, coverUrl, followers }) => ({
      username,
      name: name?.trim() || null,
      avatarUrl: instagramImageUrl(avatarUrl),
      coverUrl: instagramImageUrl(coverUrl),
      followers,
    }));
  return {
    recent,
    nextCursor: tail
      ? Buffer.from(
          JSON.stringify({
            time: tail.cursor_time,
            username: tail.username,
          } satisfies GalleryCursor),
        ).toString("base64url")
      : null,
  };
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
     ), removed as (
       delete from hypeup_discovery_analysis
       where username = $1 and lease_id = $2 and lease_expires_at > now()
         and ($3 or analyzed_at is null or analyzed_at <= now() - interval '24 hours')
       returning username
     )
     delete from hypeup_discovery_benchmark b using removed
     where $3 and b.username = removed.username`,
    [username, leaseId, knownPrivate],
  );
}

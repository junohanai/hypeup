import { getSql } from "@/lib/db";
import type { DiscoveryResult } from "./discovery";

const MAX_RESULT_BYTES = 1_048_576;
const MAX_ITEMS = 1_500;

export async function readDiscoveryAnalysis(username: string) {
  const sql = await getSql();
  const [row] = await sql<{
    result: DiscoveryResult;
    analyzed_at: Date | string;
  }>`
    select result, analyzed_at from hypeup_discovery_analysis
    where username = ${username} and analyzed_at > now() - interval '24 hours'
  `;
  return row
    ? {
        result: row.result,
        analyzedAt: new Date(row.analyzed_at).toISOString(),
      }
    : null;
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

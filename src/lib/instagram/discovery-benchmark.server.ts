import { getSql } from "@/lib/db";
import type { DiscoveryResponse } from "./discovery";
import {
  buildDiscoveryBenchmark,
  MAX_BENCHMARK_PEERS,
  type BenchmarkPeer,
} from "./discovery-benchmark";

export async function withDiscoveryBenchmark(
  response: Extract<DiscoveryResponse, { ok: true }>,
) {
  const { result } = response;
  if (result.source === "lens" || !result.items.length) return response;
  let peers: BenchmarkPeer[] | null = null;
  if (result.followers && result.followers > 0) {
    try {
      const sql = await getSql();
      // Select the nearest eligible accounts independently for each available metric.
      peers = await sql.query<BenchmarkPeer>(
        `
        with candidates as materialized (
          select *, abs(ln(followers::float8 / $2::float8)) as distance
          from hypeup_discovery_benchmark
          where username <> $1 and followers between $2::float8 / 2 and $2::float8 * 2
            and analyzed_at >= now() - interval '30 days'
        ), chosen as (
          select distinct pick.username, pick.kind from
            (values ('post'),('reel')) as formats(kind)
            cross join (values ('comments'),('likes'),('views'),('density')) as metrics(field)
            cross join lateral (
              select c.username, c.kind from candidates c where c.kind = formats.kind and
                case metrics.field when 'comments' then c.comments is not null when 'likes' then c.likes is not null
                  when 'views' then c.views is not null else c.density is not null end
              order by c.distance, c.username limit $3
            ) pick
        )
        select kind, followers::float8, comments, likes, views, density
        from candidates join chosen using(username,kind) order by distance, username`,
        [result.username, result.followers, MAX_BENCHMARK_PEERS],
      );
    } catch {
      console.warn("Explorer peer benchmark unavailable");
    }
  }
  return { ...response, benchmark: buildDiscoveryBenchmark(result, peers) };
}

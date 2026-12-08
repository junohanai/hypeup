import type { DiscoveryItem, DiscoveryResult } from "./discovery";

type Kind = DiscoveryItem["kind"];
export const MIN_BENCHMARK_PEERS = 30;
export const MAX_BENCHMARK_PEERS = 50;
export type BenchmarkPeer = {
  kind: Kind;
  followers: number;
  comments: number[] | null;
  likes: number | null;
  views: number | null;
  density: number | null;
};

function count(value: number | null): value is number {
  return value !== null && Number.isSafeInteger(value) && value >= 0;
}
function sorted(values: number[]) {
  return values.sort((a, b) => a - b);
}
// Linear interpolation, identical to percentile_cont on ordered observations.
function quantile(values: number[], p: number) {
  const offset = (values.length - 1) * p;
  const lower = Math.floor(offset);
  return (
    values[lower] +
    (values[Math.ceil(offset)] - values[lower]) * (offset - lower)
  );
}
function median(values: number[]) {
  return values.length ? quantile(sorted(values), 0.5) : null;
}
export function requiredBenchmarkSample(total: number) {
  return Math.max(12, Math.ceil(total * 0.6));
}
function enough(known: number, total: number) {
  return known >= requiredBenchmarkSample(total);
}
function percentile(value: number, peers: number[]) {
  return (
    (100 *
      peers.reduce(
        (rank, other) =>
          rank + Number(other < value) + 0.5 * Number(other === value),
        0,
      )) /
    peers.length
  );
}
function position(value: number, peers: number[]) {
  const tied = peers.filter((other) => other === value).length;
  const rank = 1 + peers.filter((other) => other > value).length;
  return {
    rank,
    tied,
    total: peers.length + 1,
    top: Math.round((100 * (rank + tied / 2)) / (peers.length + 1)),
  };
}

// Every account contributes total weight one, however many posts it has.
function breakoutThreshold(rates: number[][]) {
  const observations = rates.flatMap((values) =>
    values.map((value) => ({ value, weight: 1 / values.length })),
  );
  observations.sort((a, b) => a.value - b.value);
  let weight = 0;
  for (const entry of observations) {
    weight += entry.weight;
    if (weight >= rates.length * 0.8 - 1e-10) return entry.value;
  }
  return observations[observations.length - 1].value;
}
function axes(rates: number[], threshold: number) {
  return [
    quantile(rates, 0.5),
    rates.filter((rate) => rate > threshold).length / rates.length,
    quantile(rates, 0.85),
  ];
}
function scoreComments(
  raw: number[],
  followers: number,
  refs: BenchmarkPeer[],
) {
  const rates = raw.map((c) => (c * 1000) / followers);
  const others = refs.map((r) =>
    r.comments!.map((c) => (c * 1000) / r.followers),
  );
  const threshold = breakoutThreshold(others);
  const columns = [0, 1, 2].map(() => [] as number[]);
  const peerAxes = others.map((values) => axes(values, threshold));
  for (const row of peerAxes) row.forEach((v, i) => columns[i].push(v));
  const score = (row: number[]) =>
    (50 * percentile(row[0], columns[0]) +
      30 * percentile(row[1], columns[1]) +
      20 * percentile(row[2], columns[2])) /
    100;
  const peerScores = peerAxes.map(score);
  const value = score(axes(rates, threshold));
  const withoutPeak = score(axes(rates.slice(0, -1), threshold));
  return {
    score: Math.round(value * 10) / 10,
    position: position(value, peerScores),
    rankWithoutPeak: position(withoutPeak, peerScores).rank,
    hits: rates.filter((rate) => rate > threshold).length,
    threshold: Math.floor((threshold * followers) / 1000 + 1e-10) + 1,
    usual: (median(columns[0])! * followers) / 1000,
    hitShare: median(columns[1])!,
    strong: (median(columns[2])! * followers) / 1000,
    followerRange: [
      Math.min(...refs.map((r) => r.followers)),
      Math.max(...refs.map((r) => r.followers)),
    ],
  };
}

function comparison(
  values: number[],
  total: number,
  field: "likes" | "views" | "density",
  peers: BenchmarkPeer[] | null,
  followers: number | null,
) {
  const refs = peers
    ?.filter((p) => p[field] !== null)
    .slice(0, MAX_BENCHMARK_PEERS);
  const usual = median(values);
  let benchmark = null;
  if (
    usual !== null &&
    followers &&
    enough(values.length, total) &&
    refs &&
    refs.length >= MIN_BENCHMARK_PEERS
  ) {
    const normalized = refs.map((p) =>
      field === "density" ? p[field]! : (p[field]! / p.followers) * followers,
    );
    benchmark = {
      usual: median(normalized)!,
      position: position(usual, normalized),
    };
  }
  return { usual, sample: values.length, benchmark };
}
function example(item: DiscoveryItem) {
  return {
    url: /^[\w-]{1,80}$/.test(item.id)
      ? `https://www.instagram.com/${item.kind === "reel" ? "reel" : "p"}/${item.id}/`
      : null,
    comments: item.comments!,
    likes: count(item.likes) ? item.likes : null,
    views: count(item.views) ? item.views : null,
  };
}
function formatReport(
  result: DiscoveryResult,
  kind: Kind,
  peers: BenchmarkPeer[] | null,
) {
  const items = result.items.filter((item) => item.kind === kind);
  const measured = items
    .filter((i) => count(i.comments))
    .sort((a, b) => a.comments! - b.comments! || a.id.localeCompare(b.id));
  const raw = measured.map((i) => i.comments!);
  const usual = raw.length ? quantile(raw, 0.5) : null;
  const leaders = measured
    .slice(-3)
    .reverse()
    .filter((i) => i.comments! > 0);
  const totalComments = raw.reduce((a, b) => a + b, 0);
  const followers =
    count(result.followers) && result.followers > 0 ? result.followers : null;
  const group = peers?.filter((p) => p.kind === kind) ?? null;
  const refs = group
    ?.filter((p) => p.comments !== null)
    .slice(0, MAX_BENCHMARK_PEERS);
  const ranking =
    followers &&
    enough(raw.length, items.length) &&
    refs &&
    refs.length >= MIN_BENCHMARK_PEERS
      ? scoreComments(raw, followers, refs)
      : null;
  return {
    total: items.length,
    known: raw.length,
    usual,
    strong: raw.length >= 12 ? quantile(raw, 0.85) : null,
    eligible: enough(raw.length, items.length),
    peerCount: refs?.length ?? null,
    ranking,
    usualExample: measured.length
      ? example(measured[Math.floor((measured.length - 1) / 2)])
      : null,
    leaders: leaders.map(example),
    leaderShare: totalComments
      ? leaders.reduce((sum, i) => sum + i.comments!, 0) / totalComments
      : null,
    likes: comparison(
      items.map((i) => i.likes).filter(count),
      items.length,
      "likes",
      group,
      followers,
    ),
    views: comparison(
      items.map((i) => i.views).filter(count),
      items.length,
      "views",
      group,
      followers,
    ),
    density: comparison(
      items.flatMap((i) =>
        count(i.comments) && count(i.views) && i.views > 0
          ? [(i.comments * 1000) / i.views]
          : [],
      ),
      items.length,
      "density",
      group,
      followers,
    ),
  };
}
// Peers are already restricted to the follower window and ordered by log-distance in SQL.
export function buildDiscoveryBenchmark(
  result: DiscoveryResult,
  peers: BenchmarkPeer[] | null,
) {
  return {
    post: formatReport(result, "post", peers),
    reel: formatReport(result, "reel", peers),
  };
}
export type DiscoveryBenchmark = ReturnType<typeof buildDiscoveryBenchmark>;

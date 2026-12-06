import type { DiscoveryItem, DiscoveryResult } from "./discovery";

export type DiscoveryPerformanceKind = "all" | "post" | "reel";

export type DiscoveryDistribution = {
  sample: number;
  mean: number | null;
  q1: number | null;
  median: number | null;
  q3: number | null;
  adjustedMean: number | null;
  excluded: number;
};

export type DiscoveryPerformance = {
  metrics: Record<"likes" | "comments" | "views", DiscoveryDistribution>;
  audience: {
    likesPerThousand: number | null;
    commentsPerThousand: number | null;
  };
  rop: number | null;
  ropSample: number;
};

export const MIN_OUTLIER_SAMPLE = 8;
export const MIN_ACTIVE_CONTENT_SAMPLE = 10;

function knownCount(value: number | null): value is number {
  return value !== null && Number.isSafeInteger(value) && value >= 0;
}

function divide(total: bigint, divisor: bigint): number {
  return Number(total / divisor) + Number(total % divisor) / Number(divisor);
}

// Type 7 ranks (n − 1) × p. Quarter steps let us classify fence edges exactly.
function quartileTimesFour(sorted: number[], quarter: 1 | 2 | 3): bigint {
  const rankTimesFour = (sorted.length - 1) * quarter;
  const index = Math.floor(rankTimesFour / 4);
  const weight = BigInt(rankTimesFour % 4);
  const lower = BigInt(sorted[index]);
  const upper = BigInt(sorted[index + 1] ?? sorted[index]);
  return lower * 4n + (upper - lower) * weight;
}

function describe(values: number[]): DiscoveryDistribution {
  const sample = values.length;
  if (!sample) {
    return {
      sample,
      mean: null,
      q1: null,
      median: null,
      q3: null,
      adjustedMean: null,
      excluded: 0,
    };
  }

  values.sort((a, b) => a - b);
  const lowerQuartile = quartileTimesFour(values, 1);
  const upperQuartile = quartileTimesFour(values, 3);
  const range = upperQuartile - lowerQuartile;
  // Both fences and observations are expressed in eighths. An IQR of zero
  // gives one shared fence, so only observations equal to it are retained.
  const lowerFence = 2n * lowerQuartile - 3n * range;
  const upperFence = 2n * upperQuartile + 3n * range;
  const canAdjust = sample >= MIN_OUTLIER_SAMPLE;
  let total = 0n;
  let adjustedTotal = 0n;
  let kept = 0;
  for (const value of values) {
    const count = BigInt(value);
    total += count;
    if (canAdjust && count * 8n >= lowerFence && count * 8n <= upperFence) {
      adjustedTotal += count;
      kept++;
    }
  }
  return {
    sample,
    mean: divide(total, BigInt(sample)),
    q1: divide(lowerQuartile, 4n),
    median: divide(quartileTimesFour(values, 2), 4n),
    q3: divide(upperQuartile, 4n),
    adjustedMean: kept ? divide(adjustedTotal, BigInt(kept)) : null,
    excluded: canAdjust ? sample - kept : 0,
  };
}

export function summarizeDiscoveryPerformance(
  result: DiscoveryResult,
  kind: DiscoveryPerformanceKind = "all",
): DiscoveryPerformance {
  const likes: number[] = [];
  const comments: number[] = [];
  const views: number[] = [];
  let reactionTotal = 0n;
  let ropSample = 0;
  for (const item of result.items) {
    if (kind !== "all" && item.kind !== kind) continue;
    const {
      likes: likesCount,
      comments: commentsCount,
      views: viewsCount,
    } = item;
    const likesKnown = knownCount(likesCount);
    const commentsKnown = knownCount(commentsCount);
    if (likesKnown) likes.push(likesCount);
    if (commentsKnown) comments.push(commentsCount);
    if (knownCount(viewsCount)) views.push(viewsCount);
    if (likesKnown && commentsKnown) {
      reactionTotal += BigInt(likesCount) + BigInt(commentsCount);
      ropSample++;
    }
  }

  const metrics = {
    likes: describe(likes),
    comments: describe(comments),
    views: describe(views),
  };
  const followers =
    knownCount(result.followers) && result.followers > 0
      ? result.followers
      : null;
  function perThousand(median: number | null): number | null {
    return followers === null || median === null
      ? null
      : (median / followers) * 1000;
  }
  return {
    metrics,
    audience: {
      likesPerThousand: perThousand(metrics.likes.median),
      commentsPerThousand: perThousand(metrics.comments.median),
    },
    rop:
      followers === null || !ropSample
        ? null
        : divide(reactionTotal, BigInt(ropSample) * BigInt(followers)),
    ropSample,
  };
}

type ActiveRates = {
  commentsPerThousandViews: number | null;
  commentsPerHundredLikes: number | null;
};

type ActiveContent = ActiveRates & { item: DiscoveryItem; score: number };

function commentRate(
  comments: number | null,
  base: number | null,
  scale: number,
) {
  return knownCount(comments) && knownCount(base) && base > 0
    ? (comments / base) * scale
    : null;
}

function activeRates(item: DiscoveryItem): ActiveRates {
  return {
    commentsPerThousandViews:
      item.kind === "reel"
        ? commentRate(item.comments, item.views, 1_000)
        : null,
    commentsPerHundredLikes: commentRate(item.comments, item.likes, 100),
  };
}

function median(values: number[]) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  return (
    (values[Math.floor((values.length - 1) / 2)] +
      values[Math.floor(values.length / 2)]) /
    2
  );
}

export function summarizeDiscoveryActiveRates(items: readonly DiscoveryItem[]) {
  const views: number[] = [];
  const likes: number[] = [];
  for (const item of items) {
    const rates = activeRates(item);
    if (rates.commentsPerThousandViews !== null)
      views.push(rates.commentsPerThousandViews);
    if (rates.commentsPerHundredLikes !== null)
      likes.push(rates.commentsPerHundredLikes);
  }
  return {
    commentsPerThousandViews: median(views),
    commentsPerHundredLikes: median(likes),
    viewSample: views.length,
    likeSample: likes.length,
  };
}

// Twice the zero-based rank. Ties share the midpoint of their rank positions.
function midranks(values: number[]) {
  const order = values
    .map((_, index) => index)
    .sort((a, b) => values[a] - values[b]);
  const ranks = Array<number>(values.length);
  for (let start = 0; start < order.length;) {
    let end = start + 1;
    while (end < order.length && values[order[end]] === values[order[start]])
      end++;
    for (let index = start; index < end; index++)
      ranks[order[index]] = start + end - 1;
    start = end;
  }
  return ranks;
}

export function rankDiscoveryActiveContent(
  result: DiscoveryResult,
  kind: DiscoveryPerformanceKind = "all",
): { collected: number; rankedCount: number; top: ActiveContent[] } {
  const items = result.items.filter(
    (item) => kind === "all" || item.kind === kind,
  );
  const collected = items.length;
  if (result.source === "lens") return { collected, rankedCount: 0, top: [] };

  const ranked = (["post", "reel"] as const).flatMap((cohort) => {
    const rows = items.flatMap((item) => {
      if (item.kind !== cohort) return [];
      const { comments } = item;
      const base = cohort === "reel" ? item.views : item.likes;
      return knownCount(comments) && knownCount(base) && base > 0
        ? [{ item, comments, base }]
        : [];
    });
    if (
      rows.length < MIN_ACTIVE_CONTENT_SAMPLE ||
      !rows.some(({ comments }) => comments > 0)
    )
      return [];
    if (
      rows.every(
        ({ comments, base }) =>
          comments === rows[0].comments && base === rows[0].base,
      )
    )
      return [];

    const exposures = rows.map(({ base }) => base);
    const damping = Math.max(1, (median([...exposures]) ?? 0) * 0.25);
    const rateRank = midranks(
      rows.map(({ comments, base }) => comments / (base + damping)),
    );
    const commentRank = midranks(rows.map(({ comments }) => comments));
    const exposureRank = midranks(exposures);
    const span = 2 * (rows.length - 1);

    return rows.map(({ item, comments }, index) => ({
      item,
      comments,
      intensity: rateRank[index] / span,
      score:
        (60 * rateRank[index] +
          30 * commentRank[index] +
          10 * exposureRank[index]) /
        span,
    }));
  });

  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      b.intensity - a.intensity ||
      b.comments - a.comments ||
      (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0),
  );
  return {
    collected,
    rankedCount: ranked.length,
    top: ranked
      .slice(0, Math.floor(ranked.length / 10))
      .map(({ item, score }) => ({ item, score, ...activeRates(item) })),
  };
}

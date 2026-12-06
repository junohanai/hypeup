import type { DiscoveryResult } from "./discovery";

function validCount(value: number | null): value is number {
  return value !== null && Number.isSafeInteger(value) && value >= 0;
}

function measure(values: (number | null)[]) {
  let total = 0;
  let measured = 0;
  for (const value of values) {
    if (!validCount(value)) continue;
    total += value;
    measured++;
  }
  return { total: measured ? total : null, measured };
}

function analysisCoverage(result: DiscoveryResult) {
  if (result.source === "lens") return null;

  const found = new Set(result.items.map(({ id }) => id));
  const measured = new Set(
    result.items
      .filter(({ likes, comments, views }) =>
        [likes, comments, views].some(validCount),
      )
      .map(({ id }) => id),
  );
  const snapshot = result.profileSample;
  const sample =
    snapshot &&
    validCount(snapshot.collected) &&
    validCount(snapshot.analyzed) &&
    snapshot.collected <= found.size &&
    snapshot.analyzed <= Math.min(snapshot.collected, measured.size)
      ? snapshot
      : null;
  const needsRefresh = result.source === "browser" && sample === null;
  const profileTotal = validCount(result.mediaCount) ? result.mediaCount : null;
  const collected = sample?.collected ?? found.size;
  const analyzed = sample?.analyzed ?? measured.size;
  const share =
    !needsRefresh &&
    profileTotal !== null &&
    profileTotal > 0 &&
    collected <= profileTotal
      ? analyzed / profileTotal
      : null;
  return {
    profileTotal,
    collected,
    analyzed,
    share,
    approximate: sample?.totalApproximate === true,
    needsRefresh,
  };
}

export function summarizeDiscovery(result: DiscoveryResult) {
  const posts = result.items;
  const likes = measure(posts.map((post) => post.likes));
  const comments = measure(posts.map((post) => post.comments));
  const views = measure(posts.map((post) => post.views));
  const reels = posts.filter((post) => post.kind === "reel");
  const reactions = measure(
    posts.map(({ likes, comments }) =>
      validCount(likes) && validCount(comments) ? likes + comments : null,
    ),
  );
  const followers = result.followers;
  const reactionsPerFollower =
    validCount(followers) && followers > 0 && reactions.total !== null
      ? reactions.total / reactions.measured / followers
      : null;
  return {
    collected: posts.length,
    likes,
    comments,
    views,
    reelViews: {
      collected: reels.length,
      measured: reels.filter(({ views }) => validCount(views)).length,
    },
    likesPerPost: likes.total === null ? null : likes.total / likes.measured,
    commentsPerPost:
      comments.total === null ? null : comments.total / comments.measured,
    reactionsPerFollower,
    reactionSample: reactions.measured,
    totalReactions: reactions.total,
    coverage:
      result.coverage ?? (result.source === "lens" ? "portfolio" : "partial"),
    analysisCoverage: analysisCoverage(result),
  };
}

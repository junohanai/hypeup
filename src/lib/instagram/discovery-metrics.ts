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

function unmeasuredStatus(collected: number, measured: number) {
  const unmeasured = collected - measured;
  return { unmeasured, share: collected ? unmeasured / collected : null };
}

export function summarizeDiscovery(result: DiscoveryResult) {
  const posts = result.items;
  const likes = measure(posts.map((post) => post.likes));
  const comments = measure(posts.map((post) => post.comments));
  const views = measure(posts.map((post) => post.views));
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
    likesPerPost: likes.total === null ? null : likes.total / likes.measured,
    commentsPerPost:
      comments.total === null ? null : comments.total / comments.measured,
    reactionsPerFollower,
    reactionSample: reactions.measured,
    totalReactions: reactions.total,
    coverage:
      result.coverage ?? (result.source === "lens" ? "portfolio" : "partial"),
    transparency:
      result.source === "lens"
        ? null
        : {
            profilePosts: validCount(result.mediaCount)
              ? result.mediaCount
              : null,
            likes: unmeasuredStatus(posts.length, likes.measured),
            comments: unmeasuredStatus(posts.length, comments.measured),
          },
  };
}

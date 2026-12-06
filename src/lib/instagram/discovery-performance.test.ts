import assert from "node:assert/strict";
import test from "node:test";
import {
  rankDiscoveryActiveContent,
  summarizeDiscoveryActiveRates,
  summarizeDiscoveryPerformance,
} from "./discovery-performance.ts";
import type { DiscoveryItem, DiscoveryResult } from "./discovery.ts";

function result(
  items: Partial<DiscoveryItem>[],
  followers: number | null = 2_000,
): DiscoveryResult {
  return {
    source: "api",
    username: "performance_fixture",
    avatarUrl: null,
    followers,
    following: null,
    mediaCount: items.length,
    reelsUnavailable: false,
    items: items.map((item, index) => ({
      id: String(index),
      url: `https://www.instagram.com/p/${index}/`,
      imageUrl: null,
      kind: "post",
      likes: null,
      comments: null,
      views: null,
      ...item,
    })),
  };
}

test("comment rates distinguish missing values and zero denominators from zero comments", () => {
  const { items } = result([
    { kind: "reel", views: 1_000, likes: 25, comments: 2 },
    { kind: "reel", views: 2_000, likes: null, comments: 0 },
    { kind: "reel", views: 0, likes: 0, comments: 1 },
    { kind: "reel", views: 900, likes: 200, comments: null },
    { kind: "post", views: 50, likes: 200, comments: 6 },
  ]);
  assert.deepEqual(summarizeDiscoveryActiveRates(items), {
    commentsPerThousandViews: 1,
    commentsPerHundredLikes: 5.5,
    viewSample: 2,
    likeSample: 2,
  });
  assert.deepEqual(summarizeDiscoveryActiveRates([]), {
    commentsPerThousandViews: null,
    commentsPerHundredLikes: null,
    viewSample: 0,
    likeSample: 0,
  });
});

test("top 10% rewards sustained comment intensity over high reach or tiny samples", () => {
  const reel = "reel" as const;
  const data = result([
    ...Array.from({ length: 8 }, (_, i) => ({
      kind: reel,
      views: 110_000 + i * 6_000,
      likes: 1_000 + 25 * i,
      comments: 17 + 2 * i,
    })),
    {
      id: "CommentReel",
      kind: reel,
      views: 84_000,
      likes: 2_000,
      comments: 470,
    },
    {
      id: "ViralReel",
      kind: reel,
      views: 1_300_000,
      likes: 30_000,
      comments: 90,
    },
    { id: "TinyReel", kind: reel, views: 2, likes: 1, comments: 1 },
    {
      id: "MissingViews",
      kind: reel,
      views: null,
      likes: 3_000,
      comments: 1_200,
    },
    ...Array.from({ length: 8 }, (_, i) => ({
      likes: 2_200 + i * 110,
      comments: 12 + 2 * i,
    })),
    { id: "CommentPost", likes: 3_700, comments: 290 },
    { id: "ViralPost", likes: 48_000, comments: 70 },
  ]);
  const all = rankDiscoveryActiveContent(data);
  assert.equal(all.collected, 22);
  assert.equal(all.rankedCount, 21);
  assert.deepEqual(all.top.map(({ item }) => item.id).sort(), [
    "CommentPost",
    "CommentReel",
  ]);

  const reels = rankDiscoveryActiveContent(data, "reel");
  assert.equal(reels.collected, 12);
  assert.equal(reels.rankedCount, 11);
  assert.equal(reels.top.length, 1);
  assert.equal(reels.top[0].item.id, "CommentReel");
  assert.equal(reels.top[0].commentsPerThousandViews, (470 / 84_000) * 1_000);
  assert.equal(reels.top[0].commentsPerHundredLikes, 23.5);

  const posts = rankDiscoveryActiveContent(data, "post");
  assert.equal(posts.rankedCount, 10);
  assert.equal(posts.top[0].item.id, "CommentPost");
  assert.equal(posts.top[0].commentsPerThousandViews, null);
  assert.deepEqual(
    rankDiscoveryActiveContent({ ...data, items: [...data.items].reverse() })
      .top,
    all.top,
  );
});

test("do not rank portfolios, tiny format cohorts, zero-comment-only samples or identical rows", () => {
  const examples = [
    result(
      Array.from({ length: 9 }, (_, i) => ({ likes: 12 + i, comments: 1 })),
    ),
    result(
      Array.from({ length: 12 }, (_, i) => ({ likes: 12 + i, comments: 0 })),
    ),
    result(Array.from({ length: 12 }, () => ({ likes: 100, comments: 5 }))),
    result(
      Array.from({ length: 18 }, (_, i) =>
        i < 9
          ? { kind: "reel", views: 50 + i, comments: 2 }
          : { kind: "post", likes: 10 + i, comments: 5 },
      ),
    ),
    {
      ...result(
        Array.from({ length: 20 }, (_, i) => ({ likes: 12 + i, comments: 1 })),
      ),
      source: "lens" as const,
    },
  ];
  for (const data of examples) {
    assert.deepEqual(rankDiscoveryActiveContent(data), {
      collected: data.items.length,
      rankedCount: 0,
      top: [],
    });
  }
});

test("calculate R7 distributions per field and count only complete pairs for ROP", () => {
  const report = summarizeDiscoveryPerformance(
    result([
      { likes: 0, comments: 0 },
      { comments: 8, views: 100, kind: "reel" },
      { likes: 4, views: 0, kind: "reel" },
      { likes: 12, comments: 2 },
      { likes: Number.NaN, comments: -4, views: Number.POSITIVE_INFINITY },
    ]),
  );

  assert.deepEqual(report.metrics.likes, {
    sample: 3,
    mean: 16 / 3,
    q1: 2,
    median: 4,
    q3: 8,
    adjustedMean: null,
    excluded: 0,
  });
  assert.deepEqual(report.metrics.comments, {
    sample: 3,
    mean: 10 / 3,
    q1: 1,
    median: 2,
    q3: 5,
    adjustedMean: null,
    excluded: 0,
  });
  assert.deepEqual(report.metrics.views, {
    sample: 2,
    mean: 50,
    q1: 25,
    median: 50,
    q3: 75,
    adjustedMean: null,
    excluded: 0,
  });
  assert.deepEqual(report.audience, {
    likesPerThousand: 2,
    commentsPerThousand: 1,
  });
  assert.equal(report.rop, 0.0035);
  assert.equal(report.ropSample, 2);
});

test("retain observations exactly on the Tukey fences and reject strictly outside them", () => {
  const values = [0, 2, 5, 5, 7, 7, 7, 10, 12];
  const direct = summarizeDiscoveryPerformance(
    result(values.map((likes) => ({ likes }))),
  ).metrics.likes;
  assert.equal(direct.q1, 5);
  assert.equal(direct.q3, 7);
  assert.equal(direct.excluded, 2);
  assert.equal(direct.adjustedMean, 43 / 7);

  const offset = Number.MAX_SAFE_INTEGER - 12;
  const large = summarizeDiscoveryPerformance(
    result(values.map((likes) => ({ likes: likes + offset }))),
  ).metrics.likes;
  assert.equal(large.excluded, 2);
  assert.equal(large.adjustedMean, offset + 43 / 7);
  assert.equal(Number.isFinite(large.mean), true);
});

test("a zero IQR retains the common value only when there are eight available observations", () => {
  const withOutlier = [0, 0, 0, 0, 0, 0, 0, 800];
  const afterMinimum = summarizeDiscoveryPerformance(
    result(withOutlier.map((likes) => ({ likes }))),
  ).metrics.likes;
  assert.equal(afterMinimum.sample, 8);
  assert.equal(afterMinimum.q1, 0);
  assert.equal(afterMinimum.q3, 0);
  assert.equal(afterMinimum.mean, 100);
  assert.equal(afterMinimum.adjustedMean, 0);
  assert.equal(afterMinimum.excluded, 1);

  const beforeMinimum = summarizeDiscoveryPerformance(
    result(withOutlier.slice(1).map((likes) => ({ likes }))),
  ).metrics.likes;
  assert.equal(beforeMinimum.sample, 7);
  assert.equal(beforeMinimum.adjustedMean, null);
  assert.equal(beforeMinimum.excluded, 0);
});

test("format filters apply to distributions and audience without treating absence as zero", () => {
  const data = result(
    [
      { likes: 2, comments: 0 },
      { likes: 0, views: 42, kind: "reel" },
    ],
    0,
  );
  const reel = summarizeDiscoveryPerformance(data, "reel");
  assert.equal(reel.metrics.likes.median, 0);
  assert.equal(reel.metrics.views.median, 42);
  assert.deepEqual(reel.metrics.comments, {
    sample: 0,
    mean: null,
    q1: null,
    median: null,
    q3: null,
    adjustedMean: null,
    excluded: 0,
  });
  assert.equal(reel.ropSample, 0);
  assert.equal(reel.rop, null);
  assert.deepEqual(reel.audience, {
    likesPerThousand: null,
    commentsPerThousand: null,
  });

  const post = summarizeDiscoveryPerformance(data, "post");
  assert.equal(post.metrics.views.median, null);
  assert.equal(post.ropSample, 1);
  assert.equal(post.rop, null);

  const maximum = Number.MAX_SAFE_INTEGER;
  const large = summarizeDiscoveryPerformance(
    result([{ likes: maximum, comments: maximum }], maximum),
  );
  assert.equal(large.rop, 2);
  assert.equal(large.audience.likesPerThousand, 1000);
});

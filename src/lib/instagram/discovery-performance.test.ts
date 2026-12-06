import assert from "node:assert/strict";
import test from "node:test";
import { summarizeDiscoveryPerformance } from "./discovery-performance.ts";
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

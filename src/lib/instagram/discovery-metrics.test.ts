import assert from "node:assert/strict";
import test from "node:test";
import { summarizeDiscovery } from "./discovery-metrics.ts";
import {
  normalizeInstagramHandle,
  readLabeledCountSample,
  type DiscoveryResult,
} from "./discovery.ts";

const base: DiscoveryResult = {
  source: "api",
  username: "example",
  avatarUrl: null,
  followers: 200,
  following: null,
  mediaCount: 10,
  items: [],
  reelsUnavailable: false,
};

function post(
  id: number,
  likes: number | null,
  comments: number | null,
  views: number | null = null,
) {
  return {
    id: String(id),
    kind: views === null ? ("post" as const) : ("reel" as const),
    url: `https://www.instagram.com/p/${id}/`,
    imageUrl: null,
    likes,
    comments,
    views,
  };
}

test("count actual zeroes, exclude unconfirmed counts from averages, and use only pairs for ROP", () => {
  const report = summarizeDiscovery({
    ...base,
    items: [
      post(1, 20, 0),
      post(2, null, 4, 150),
      post(3, 10, null),
      post(4, 0, 0, 0),
    ],
  });
  assert.deepEqual(report, {
    collected: 4,
    likes: { total: 30, measured: 3 },
    comments: { total: 4, measured: 3 },
    views: { total: 150, measured: 2 },
    reelViews: { collected: 2, measured: 2 },
    likesPerPost: 10,
    commentsPerPost: 4 / 3,
    reactionsPerFollower: 0.05,
    reactionSample: 2,
    totalReactions: 20,
    coverage: "partial",
    analysisCoverage: {
      profileTotal: 10,
      collected: 4,
      analyzed: 4,
      share: 0.4,
      approximate: false,
      needsRefresh: false,
    },
  });
});

test("unavailable data stays unavailable and zero followers does not produce a rate", () => {
  const report = summarizeDiscovery({
    ...base,
    source: "lens",
    followers: 0,
    items: [post(1, null, null), post(2, -3, Number.NaN)],
  });
  assert.equal(report.reactionsPerFollower, null);
  assert.equal(report.likesPerPost, null);
  assert.equal(report.commentsPerPost, null);
  assert.deepEqual(report.likes, { total: null, measured: 0 });
  assert.deepEqual(report.views, { total: null, measured: 0 });
  assert.equal(report.coverage, "portfolio");
  assert.equal(report.analysisCoverage, null);
  assert.equal(
    summarizeDiscovery({ ...base, followers: 0, items: [post(1, 2, 0)] })
      .reactionsPerFollower,
    null,
  );
  assert.equal(
    summarizeDiscovery({ ...base, items: [post(1, 0, 0)] })
      .reactionsPerFollower,
    0,
  );
});

test("browser coverage uses only analyzed primary-grid posts, not reel-only tiles", () => {
  const report = summarizeDiscovery({
    ...base,
    source: "browser",
    mediaCount: 20,
    profileSample: { collected: 3, analyzed: 2 },
    items: [
      post(1, 20, 2),
      post(2, null, null),
      { ...post(3, null, null, 0), kind: "reel" },
      { ...post(4, 120, 30, 1500), kind: "reel" },
      { ...post(5, 80, 5), kind: "reel" },
    ],
  });
  assert.equal(report.collected, 5);
  assert.deepEqual(report.reelViews, { collected: 3, measured: 2 });
  assert.deepEqual(report.views, { measured: 2, total: 1_500 });
  assert.deepEqual(report.analysisCoverage, {
    profileTotal: 20,
    collected: 3,
    analyzed: 2,
    share: 0.1,
    approximate: false,
    needsRefresh: false,
  });
});

test("withhold unreliable, empty and legacy ratios, and mark estimates", () => {
  const data: DiscoveryResult = {
    ...base,
    source: "browser",
    mediaCount: 20,
    items: [post(1, 1, null), post(2, null, null)],
    profileSample: { collected: 2, analyzed: 1 },
  };
  for (const mediaCount of [null, 0, 1]) {
    const coverage = summarizeDiscovery({
      ...data,
      mediaCount,
    }).analysisCoverage;
    assert.equal(coverage?.share, null);
    assert.equal(coverage?.needsRefresh, false);
  }
  for (const profileSample of [
    undefined,
    { collected: 0, analyzed: 1 },
    { collected: 2, analyzed: 2 },
    { collected: 3, analyzed: 1 },
  ]) {
    const coverage = summarizeDiscovery({
      ...data,
      profileSample,
    }).analysisCoverage;
    assert.equal(coverage?.share, null);
    assert.equal(coverage?.needsRefresh, true);
  }
  assert.deepEqual(
    summarizeDiscovery({
      ...data,
      items: [],
      mediaCount: 0,
      profileSample: { collected: 0, analyzed: 0 },
    }).analysisCoverage,
    {
      profileTotal: 0,
      collected: 0,
      analyzed: 0,
      share: null,
      approximate: false,
      needsRefresh: false,
    },
  );
  const estimate = summarizeDiscovery({
    ...data,
    profileSample: { collected: 2, analyzed: 1, totalApproximate: true },
  }).analysisCoverage;
  assert.equal(estimate?.share, 0.05);
  assert.equal(estimate?.approximate, true);
});

test("count distinct measured API posts and show zero when positive total is known", () => {
  const duplicateSamples = [
    post(1, 0, null),
    post(1, null, 8),
    post(2, null, null),
  ];
  const coverage = summarizeDiscovery({
    ...base,
    items: duplicateSamples,
  }).analysisCoverage;
  assert.equal(coverage?.collected, 2);
  assert.equal(coverage?.analyzed, 1);
  assert.equal(coverage?.share, 0.1);
  assert.equal(summarizeDiscovery(base).analysisCoverage?.share, 0);
});

test("track when an Instagram profile count is abbreviated", () => {
  assert.deepEqual(readLabeledCountSample("1,234 posts", /posts?/), {
    count: 1_234,
    approximate: false,
  });
  assert.deepEqual(readLabeledCountSample("게시물 1.2만", /게시물/), {
    count: 12_000,
    approximate: true,
  });
  assert.deepEqual(readLabeledCountSample("1.5K posts", /posts?/), {
    count: 1_500,
    approximate: true,
  });
  assert.deepEqual(readLabeledCountSample("0 posts", /posts?/), {
    count: 0,
    approximate: false,
  });
  assert.equal(readLabeledCountSample("4K followers", /posts?/), null);
});

test("the report aggregates all delivered posts beyond the old 24-post cap", () => {
  const items = Array.from({ length: 62 }, (_, index) => post(index, 10, 2));
  const report = summarizeDiscovery({
    ...base,
    mediaCount: items.length,
    coverage: "complete",
    items,
  });
  assert.equal(report.coverage, "complete");
  assert.equal(report.collected, 62);
  assert.deepEqual(report.likes, { total: 620, measured: 62 });
  assert.deepEqual(report.comments, { total: 124, measured: 62 });
});

test("accept handles and canonical Instagram profile/reels URLs, not external or post URLs", () => {
  assert.equal(normalizeInstagramHandle(" @Seen.Account_ "), "seen.account_");
  assert.equal(
    normalizeInstagramHandle("https://www.instagram.com/_aneehi/?igsh=a"),
    "_aneehi",
  );
  assert.equal(
    normalizeInstagramHandle("https://instagram.com/_aneehi/reels/#id"),
    "_aneehi",
  );
  assert.equal(
    normalizeInstagramHandle("https://www.instagram.com/p/123/"),
    null,
  );
  assert.equal(
    normalizeInstagramHandle("https://www.instagram.com.example.net/_aneehi/"),
    null,
  );
  assert.equal(
    normalizeInstagramHandle("https://www.instagram.com/@example.net"),
    null,
  );
  assert.equal(normalizeInstagramHandle("contains..double"), null);
});

import assert from "node:assert/strict";
import test from "node:test";
import { summarizeDiscovery } from "./discovery-metrics.ts";
import { normalizeInstagramHandle, type DiscoveryResult } from "./discovery.ts";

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
    likesPerPost: 10,
    commentsPerPost: 4 / 3,
    reactionsPerFollower: 0.05,
    reactionSample: 2,
    totalReactions: 20,
    coverage: "partial",
    transparency: {
      profilePosts: 10,
      likes: { unmeasured: 1, share: 1 / 4 },
      comments: { unmeasured: 1, share: 1 / 4 },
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
  assert.equal(report.transparency, null);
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

test("transparency uses collected posts and reels, not the profile total", () => {
  const report = summarizeDiscovery({
    ...base,
    source: "browser",
    mediaCount: 20,
    coverage: "partial",
    items: [
      post(1, 0, 0),
      post(2, null, 3),
      post(3, 100, null, 400),
      post(4, null, 1, 1),
    ],
  });
  assert.deepEqual(report.transparency, {
    profilePosts: 20,
    likes: { unmeasured: 2, share: 0.5 },
    comments: { unmeasured: 1, share: 0.25 },
  });
});

test("transparency distinguishes no sample, unavailable metrics and confirmed zeroes", () => {
  assert.deepEqual(
    summarizeDiscovery({ ...base, mediaCount: 0 }).transparency,
    {
      profilePosts: 0,
      likes: { unmeasured: 0, share: null },
      comments: { unmeasured: 0, share: null },
    },
  );
  assert.deepEqual(
    summarizeDiscovery({ ...base, mediaCount: null, items: [post(1, null, 0)] })
      .transparency,
    {
      profilePosts: null,
      likes: { unmeasured: 1, share: 1 },
      comments: { unmeasured: 0, share: 0 },
    },
  );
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

import assert from "node:assert/strict";
import test from "node:test";
import {
  budgetAtSliderPosition,
  DEFAULT_DISCOVERY_BUDGET,
  DEFAULT_DISCOVERY_UNIT_COST,
  DISCOVERY_BUDGET_ANCHORS,
  DISCOVERY_BUDGET_MAX,
  DISCOVERY_BUDGET_SLIDER_MAX,
  estimateDiscoveryBudget,
  sliderPositionAtBudget,
} from "./discovery-budget.ts";
import { summarizeDiscovery } from "./discovery-metrics.ts";
import type { DiscoveryResult } from "./discovery.ts";

const fixture: DiscoveryResult = {
  source: "browser",
  username: "budget_demo",
  avatarUrl: null,
  followers: 1000,
  following: 123,
  mediaCount: 3,
  reelsUnavailable: false,
  items: [
    {
      id: "post-a",
      url: "https://www.instagram.com/p/post-a/",
      imageUrl: null,
      kind: "post",
      views: null,
      likes: 30,
      comments: 0,
    },
    {
      id: "reel-b",
      url: "https://www.instagram.com/reel/reel-b/",
      imageUrl: null,
      kind: "reel",
      views: 300,
      likes: null,
      comments: 4,
    },
    {
      id: "reel-c",
      url: "https://www.instagram.com/reel/reel-c/",
      imageUrl: null,
      kind: "reel",
      views: 0,
      likes: 0,
      comments: null,
    },
  ],
};

test("use separate measured denominators and keep observed zeroes", () => {
  const summary = summarizeDiscovery(fixture);
  assert.deepEqual(
    estimateDiscoveryBudget(
      summary,
      DEFAULT_DISCOVERY_BUDGET,
      DEFAULT_DISCOVERY_UNIT_COST,
    ),
    {
      views: { count: 150, sample: 2 },
      likes: { count: 15, sample: 2 },
      comments: { count: 2, sample: 2 },
    },
  );
  assert.deepEqual(estimateDiscoveryBudget(summary, 50_000, 200_000), {
    views: { count: 37.5, sample: 2 },
    likes: { count: 3.75, sample: 2 },
    comments: { count: 0.5, sample: 2 },
  });
});

test("missing values stay unavailable while a real zero budget or metric stays zero", () => {
  const summary = summarizeDiscovery({
    ...fixture,
    items: [fixture.items[0]],
  });
  assert.deepEqual(
    estimateDiscoveryBudget(summary, 0, DEFAULT_DISCOVERY_UNIT_COST),
    {
      views: { count: null, sample: 0 },
      likes: { count: 0, sample: 1 },
      comments: { count: 0, sample: 1 },
    },
  );
  assert.deepEqual(estimateDiscoveryBudget(summary, 100_000, 0), {
    views: { count: null, sample: 0 },
    likes: { count: null, sample: 1 },
    comments: { count: null, sample: 1 },
  });
  assert.equal(
    estimateDiscoveryBudget(summary, null, 100_000).likes.count,
    null,
  );
});

test("slider preserves all marked budgets and gives finer low-budget control", () => {
  for (const budget of DISCOVERY_BUDGET_ANCHORS) {
    assert.equal(
      budgetAtSliderPosition(sliderPositionAtBudget(budget)),
      budget,
    );
  }
  assert.equal(sliderPositionAtBudget(100_000), 100);
  assert.equal(budgetAtSliderPosition(101), 104_000);
  assert.equal(budgetAtSliderPosition(-1), 0);
  assert.equal(
    budgetAtSliderPosition(DISCOVERY_BUDGET_SLIDER_MAX + 1),
    DISCOVERY_BUDGET_MAX,
  );
});

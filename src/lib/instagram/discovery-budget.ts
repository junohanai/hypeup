import type { summarizeDiscovery } from "./discovery-metrics";

export const DEFAULT_DISCOVERY_BUDGET = 100_000;
export const DEFAULT_DISCOVERY_UNIT_COST = 100_000;
export const DISCOVERY_BUDGET_MAX = 10_000_000;
export const DISCOVERY_BUDGET_ANCHORS = [
  0,
  100_000,
  500_000,
  1_000_000,
  5_000_000,
  DISCOVERY_BUDGET_MAX,
] as const;

const stepsPerInterval = 100;
export const DISCOVERY_BUDGET_SLIDER_MAX =
  (DISCOVERY_BUDGET_ANCHORS.length - 1) * stepsPerInterval;

export function budgetAtSliderPosition(position: number): number {
  const bounded = Math.max(0, Math.min(DISCOVERY_BUDGET_SLIDER_MAX, position));
  const index = Math.min(
    Math.floor(bounded / stepsPerInterval),
    DISCOVERY_BUDGET_ANCHORS.length - 2,
  );
  const start = DISCOVERY_BUDGET_ANCHORS[index];
  const end = DISCOVERY_BUDGET_ANCHORS[index + 1];
  const fraction = bounded / stepsPerInterval - index;
  return Math.round(start + fraction * (end - start));
}

export function sliderPositionAtBudget(budget: number): number {
  const bounded = Math.max(0, Math.min(DISCOVERY_BUDGET_MAX, budget));
  const upper = DISCOVERY_BUDGET_ANCHORS.findIndex(
    (anchor) => anchor >= bounded,
  );
  if (upper <= 0) return 0;
  const start = DISCOVERY_BUDGET_ANCHORS[upper - 1];
  const end = DISCOVERY_BUDGET_ANCHORS[upper];
  return Math.round(
    (upper - 1 + (bounded - start) / (end - start)) * stepsPerInterval,
  );
}

type Summary = ReturnType<typeof summarizeDiscovery>;

export function estimateDiscoveryBudget(
  summary: Summary,
  budget: number | null,
  unitCost: number | null,
) {
  const contents =
    budget !== null &&
    Number.isSafeInteger(budget) &&
    budget >= 0 &&
    unitCost !== null &&
    Number.isSafeInteger(unitCost) &&
    unitCost > 0
      ? budget / unitCost
      : null;

  function estimate({ total, measured }: Summary["views"]) {
    return {
      count:
        contents === null || total === null || !measured
          ? null
          : (total / measured) * contents,
      sample: measured,
    };
  }

  return {
    views: estimate(summary.views),
    likes: estimate(summary.likes),
    comments: estimate(summary.comments),
  };
}

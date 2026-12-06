import { timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env.server";
import type { DiscoveryResult } from "./discovery";
import { normalizeInstagramHandle } from "./discovery";
import { summarizeDiscovery } from "./discovery-metrics";
import {
  DISCOVERY_ROSTER_FOLLOWING_LIMIT,
  type RosterClaim,
  type RosterFinish,
  type RosterMetrics,
} from "./discovery-roster-types";

const workerMessages = {
  restricted:
    "Instagram이 조회를 제한했어요. 기다린 뒤 배치 브라우저 연결을 다시 확인하세요.",
  needs_login: "배치 브라우저에서 Instagram에 다시 로그인하세요.",
  account_not_eligible: "배치 브라우저에 설정한 조회 계정이 맞는지 확인하세요.",
  offline: "배치 브라우저에 연결하지 못했어요. 연결을 확인하세요.",
  waiting: "배치 브라우저 연결을 먼저 확인하세요.",
  busy: "배치 브라우저가 다른 작업을 처리하고 있어요.",
} as const;

export type BatchBrowserOutcome =
  | { state: "ready"; outcome: "found"; result: DiscoveryResult }
  | {
      state: "ready";
      outcome: "following";
      following: { handles: string[]; total: number | null; complete: boolean };
    }
  | { state: "ready"; outcome?: "private" | "unavailable" }
  | {
      state:
        | "restricted"
        | "needs_login"
        | "account_not_eligible"
        | "offline"
        | "busy";
    }
  | null;

export type RosterTickState = {
  state:
    | "idle"
    | "unconfigured"
    | "deferred"
    | "paused"
    | "processed"
    | "lease_lost";
  kind?: "following" | "lookup";
};

type StoredMetrics = { metrics: RosterMetrics; analyzedAt: string };
type RosterTickDeps = {
  configured: boolean;
  claim: (allowWork: boolean) => Promise<RosterClaim | null>;
  finish: (claim: RosterClaim, outcome: RosterFinish) => Promise<boolean>;
  cachedMetrics: (username: string) => Promise<StoredMetrics | null>;
  browser: (
    kind: RosterClaim["kind"],
    username: string,
  ) => Promise<BatchBrowserOutcome>;
  mainRestricted: () => Promise<boolean>;
  now?: () => string;
};

function schedulerSecrets() {
  return [env("IG_DISCOVERY_BATCH_TICK_SECRET"), env("CRON_SECRET")].filter(
    (secret): secret is string => Boolean(secret),
  );
}

export function discoveryRosterSchedulerConfigured() {
  return schedulerSecrets().length > 0;
}

export function authorizedDiscoveryRosterTick(
  header: string | null,
  secrets = schedulerSecrets(),
) {
  if (!header?.startsWith("Bearer ")) return false;
  const incoming = Buffer.from(header.slice(7), "utf8");
  if (incoming.length === 0 || incoming.length > 2_048) return false;
  return secrets.some((secret) => {
    const expected = Buffer.from(secret, "utf8");
    return (
      expected.length === incoming.length && timingSafeEqual(expected, incoming)
    );
  });
}

export function toDiscoveryRosterMetrics(
  result: DiscoveryResult,
): RosterMetrics {
  const summary = summarizeDiscovery(result);
  const countOrNull = (count: number | null) =>
    count !== null && Number.isSafeInteger(count) && count >= 0 ? count : null;
  return {
    followers: countOrNull(result.followers),
    posts: countOrNull(result.mediaCount),
    collected: summary.collected,
    likes: countOrNull(summary.likes.total),
    comments: countOrNull(summary.comments.total),
    views: countOrNull(summary.views.total),
    analysisCoverage: summary.analysisCoverage?.share ?? null,
  };
}

function followingOutcome(
  following: Extract<
    BatchBrowserOutcome,
    { outcome: "following" }
  >["following"],
): RosterFinish {
  const handles = [
    ...new Set(
      following.handles.flatMap(
        (value) => normalizeInstagramHandle(value) ?? [],
      ),
    ),
  ];
  const total =
    following.total !== null &&
    Number.isSafeInteger(following.total) &&
    following.total >= 0
      ? following.total
      : null;
  const complete =
    following.complete &&
    handles.length <= DISCOVERY_ROSTER_FOLLOWING_LIMIT &&
    (total === null || total === handles.length);
  return {
    state: complete ? "done" : "partial",
    handles: handles.slice(0, DISCOVERY_ROSTER_FOLLOWING_LIMIT),
    total,
    ...(complete
      ? {}
      : { message: "화면에서 확인할 수 있었던 범위만 목록에 담았어요." }),
  };
}

export async function executeDiscoveryRosterTick(
  deps: RosterTickDeps,
): Promise<RosterTickState> {
  const task = await deps.claim(deps.configured);
  if (!deps.configured) return { state: "unconfigured" };
  if (!task) return { state: "idle" };
  const claimed = task;

  async function settle(outcome: RosterFinish): Promise<RosterTickState> {
    const accepted = await deps.finish(claimed, outcome);
    return {
      kind: claimed.kind,
      state: !accepted
        ? "lease_lost"
        : outcome.state !== "retry"
          ? "processed"
          : outcome.pause
            ? "paused"
            : "deferred",
    };
  }

  let outcome: RosterFinish;
  try {
    const cached =
      task.kind === "lookup" ? await deps.cachedMetrics(task.username) : null;
    if (cached) {
      outcome = {
        state: "done",
        ...cached,
        message: "24시간 이내 분석을 재사용했어요.",
      };
    } else if (await deps.mainRestricted()) {
      outcome = {
        state: "retry",
        pause: true,
        retryAfterSeconds: 300,
        message:
          "운영 브라우저가 Instagram의 제한을 받아 배치도 일시 정지했어요.",
      };
    } else {
      const read = await deps.browser(task.kind, task.username);
      if (read?.state === "ready") {
        if (task.kind === "following" && read.outcome === "following") {
          outcome = followingOutcome(read.following);
        } else if (
          task.kind === "lookup" &&
          read.outcome === "found" &&
          read.result.username === task.username &&
          read.result.source !== "lens"
        ) {
          outcome = {
            state: "done",
            metrics: toDiscoveryRosterMetrics(read.result),
            analyzedAt: deps.now?.() ?? new Date().toISOString(),
          };
        } else if (read.outcome === "private") {
          outcome = {
            state: "skipped",
            clearMetrics: true,
            message: "비공개 계정이라 건너뛰었어요.",
          };
        } else {
          outcome = {
            state: "skipped",
            message: "Instagram에서 이 계정을 확인하지 못했어요.",
          };
        }
      } else {
        const state = read?.state ?? "waiting";
        outcome = {
          state: "retry",
          message: workerMessages[state],
          pause: state !== "busy",
          retryAfterSeconds: state === "restricted" ? 300 : 60,
        };
      }
    }
  } catch {
    outcome = {
      state: "retry",
      message: "배치 작업을 처리하지 못했어요. 브라우저 상태를 확인하세요.",
      pause: task.attempts >= 3,
      retryAfterSeconds: 60,
    };
  }
  return settle(outcome);
}

export async function runDiscoveryRosterTick() {
  const [store, browser] = await Promise.all([
    import("./discovery-roster.server"),
    import("./discovery-sandbox.server"),
  ]);
  const status = await browser.getBatchDiscoveryBrowserStatus();
  return executeDiscoveryRosterTick({
    configured: status.mode === "signed_in_browser",
    claim: store.claimDiscoveryRosterTask,
    finish: store.finishDiscoveryRosterTask,
    cachedMetrics: store.getFreshDiscoveryRosterMetrics,
    browser: browser.runBatchDiscoveryBrowser,
    async mainRestricted() {
      return (
        (await browser.getSignedInDiscoveryStatus()).state === "restricted"
      );
    },
  });
}

import { timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env.server";
import type { DiscoveryResult } from "./discovery";
import { normalizeInstagramHandle } from "./discovery";
import type { DiscoveryAnalysisPublication } from "./discovery-cache.server";
import { summarizeDiscovery } from "./discovery-metrics";
import {
  DISCOVERY_ROSTER_FOLLOWING_LIMIT,
  DISCOVERY_ROSTER_MIN_FOLLOWERS,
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
  session_rollover:
    "브라우저 세션을 저장하는 중이에요. 잠시 뒤 작업을 이어갑니다.",
} as const;

export type BatchBrowserOutcome =
  | { state: "ready"; outcome: "found"; result: DiscoveryResult }
  | { state: "ready"; outcome: "below_follower_minimum"; followers: number }
  | { state: "ready"; outcome: "followers_unverified" }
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
        | "busy"
        | "session_rollover";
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
  hasPendingWork: () => Promise<boolean>;
  finish: (
    claim: RosterClaim,
    outcome: RosterFinish,
    publication?: DiscoveryAnalysisPublication,
  ) => Promise<boolean>;
  cachedMetrics: (username: string) => Promise<StoredMetrics | null>;
  claimAnalysis: (
    username: string,
    leaseId: string,
    refresh: boolean,
  ) => Promise<boolean>;
  releaseAnalysis: (
    username: string,
    leaseId: string,
    knownPrivate?: boolean,
  ) => Promise<void>;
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

function countOrNull(count: number | null) {
  return count !== null && Number.isSafeInteger(count) && count >= 0
    ? count
    : null;
}

export function toDiscoveryRosterMetrics(
  result: DiscoveryResult,
): RosterMetrics {
  const summary = summarizeDiscovery(result);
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

function unverifiedFollowers(): RosterFinish {
  return {
    state: "skipped",
    message: "팔로워 수를 확인하지 못해 건너뛰었어요.",
  };
}

function followerGate(count: number | null): RosterFinish | null {
  const followers = countOrNull(count);
  if (followers === null) return unverifiedFollowers();
  if (followers >= DISCOVERY_ROSTER_MIN_FOLLOWERS) return null;
  return {
    state: "skipped",
    message: `팔로워 ${DISCOVERY_ROSTER_MIN_FOLLOWERS.toLocaleString("ko-KR")}명 미만이라 건너뛰었어요.`,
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
  if (!task)
    return { state: (await deps.hasPendingWork()) ? "deferred" : "idle" };
  const claimed = task;
  let analysisClaimed = false;
  let publication: DiscoveryAnalysisPublication | undefined;

  async function settle(outcome: RosterFinish): Promise<RosterTickState> {
    const accepted = await deps.finish(claimed, outcome, publication);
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

  const reuse = (cached: StoredMetrics): RosterFinish =>
    followerGate(cached.metrics.followers) ?? {
      state: "done",
      ...cached,
      message: "24시간 이내 분석을 재사용했어요.",
    };

  const busy = (): RosterFinish => ({
    state: "retry",
    pause: false,
    retryAfterSeconds: 60,
    message: workerMessages.busy,
  });

  async function resolveLive(): Promise<RosterFinish> {
    const read = await deps.browser(claimed.kind, claimed.username);
    if (read?.state !== "ready") {
      const state = read?.state ?? "waiting";
      if (state === "session_rollover") {
        // Lease attempts include ordinary cooldowns and earlier contention.
        // A known engine handoff is not a user or Instagram pause. Back off
        // without changing the run state; a manual pause still stops claims.
        const exponent = Math.min(4, Math.max(0, claimed.attempts - 1));
        return {
          state: "retry",
          message: workerMessages.session_rollover,
          pause: false,
          retryAfterSeconds: Math.min(60, 5 * 2 ** exponent),
        };
      }
      return {
        state: "retry",
        message: workerMessages[state],
        pause: state !== "busy",
        retryAfterSeconds: state === "restricted" ? 300 : 60,
      };
    }
    if (claimed.kind === "following" && read.outcome === "following")
      return followingOutcome(read.following);
    if (claimed.kind === "lookup") {
      if (read.outcome === "followers_unverified") return unverifiedFollowers();
      if (read.outcome === "below_follower_minimum")
        return followerGate(read.followers) ?? unverifiedFollowers();
    }
    if (
      claimed.kind === "lookup" &&
      read.outcome === "found" &&
      read.result.username === claimed.username &&
      (read.result.source === "browser" || read.result.source === "api")
    ) {
      const skip = followerGate(read.result.followers);
      if (skip) return skip;
      const result = {
        state: "done" as const,
        metrics: toDiscoveryRosterMetrics(read.result),
        analyzedAt: deps.now?.() ?? new Date().toISOString(),
      };
      publication = { kind: "public", result: read.result };
      return result;
    }
    if (read.outcome === "private") {
      if (claimed.kind === "lookup") publication = { kind: "private" };
      return {
        state: "skipped",
        clearMetrics: true,
        message: "비공개 계정이라 건너뛰었어요.",
      };
    }
    return {
      state: "skipped",
      message: "Instagram에서 이 계정을 확인하지 못했어요.",
    };
  }

  let outcome: RosterFinish;
  try {
    const cached =
      task.kind === "lookup" ? await deps.cachedMetrics(task.username) : null;
    if (cached) {
      outcome = reuse(cached);
    } else if (await deps.mainRestricted()) {
      outcome = {
        state: "retry",
        pause: true,
        retryAfterSeconds: 300,
        message:
          "운영 브라우저가 Instagram의 제한을 받아 배치도 일시 정지했어요.",
      };
    } else if (task.kind === "lookup") {
      analysisClaimed = await deps.claimAnalysis(
        task.username,
        task.leaseId,
        false,
      );
      if (analysisClaimed) outcome = await resolveLive();
      else {
        const shared = await deps.cachedMetrics(task.username);
        outcome = shared ? reuse(shared) : busy();
      }
    } else {
      outcome = await resolveLive();
    }
  } catch {
    publication = undefined;
    outcome = {
      state: "retry",
      message: "배치 작업을 처리하지 못했어요. 브라우저 상태를 확인하세요.",
      pause: task.attempts >= 3,
      retryAfterSeconds: 60,
    };
  }
  try {
    return await settle(outcome);
  } finally {
    if (analysisClaimed) {
      await deps
        .releaseAnalysis(
          task.username,
          task.leaseId,
          publication?.kind === "private",
        )
        .catch(() => undefined);
    }
  }
}

export async function runDiscoveryRosterTick(
  source: "primary" | "backup" = "primary",
) {
  const [store, browser, cache] = await Promise.all([
    import("./discovery-roster.server"),
    import("./discovery-sandbox.server"),
    import("./discovery-cache.server"),
  ]);
  const status = await browser.getBatchDiscoveryBrowserStatus();
  return executeDiscoveryRosterTick({
    configured: status.mode === "signed_in_browser",
    claim: (allowWork) => store.claimDiscoveryRosterTask(allowWork, source),
    hasPendingWork: store.hasPendingDiscoveryRosterWork,
    finish: store.finishDiscoveryRosterTask,
    async cachedMetrics(username) {
      const cached = await cache.readDiscoveryAnalysis(username);
      return cached
        ? {
            metrics: toDiscoveryRosterMetrics(cached.result),
            analyzedAt: cached.analyzedAt,
          }
        : null;
    },
    claimAnalysis: cache.claimDiscoveryAnalysis,
    releaseAnalysis: cache.releaseDiscoveryAnalysis,
    browser: browser.runBatchDiscoveryBrowser,
    async mainRestricted() {
      return (
        (await browser.getSignedInDiscoveryStatus()).state === "restricted"
      );
    },
  });
}

import { randomUUID } from "node:crypto";
import type { Session } from "@vercel/sandbox";
import workerSources from "virtual:lens-discovery-worker";
import { z } from "zod";
import { env } from "@/lib/env.server";
import {
  instagramImageUrl,
  normalizeInstagramHandle,
  type DiscoveryProgressListener,
} from "./discovery";
import {
  discoveryProgressSink,
  parseDiscoveryWorkerResult,
} from "./discovery-progress.server";
import {
  acquireDiscoveryWorker,
  finishDiscoveryWorker,
  getDiscoveryWorkerSnapshot,
  releaseDiscoveryWorker,
} from "./discovery-worker-state.server";
import type { DiscoveryAdminStatus } from "./discovery-admin-types";
import {
  didDiscoveryBatchSessionRollover,
  prepareDiscoveryBatchSession,
} from "./discovery-batch-session.server";
import {
  DISCOVERY_ROSTER_FOLLOWING_LIMIT,
  DISCOVERY_ROSTER_MIN_FOLLOWERS,
} from "./discovery-roster-types";

type DiscoveryBrowserConfig = { name: string; viewer: string };
type BatchDiscoveryJob = "probe" | "lookup" | "following";

const base = "/vercel/sandbox/lens-worker";
const files = workerSources.map(({ name, content }) => ({
  path: `${base}/${name}`,
  content,
}));
const count = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER)
  .nullable();
const image = z.string().max(2_500).nullable().transform(instagramImageUrl);
const resultSchema = z.object({
  source: z.literal("browser"),
  username: z.string(),
  avatarUrl: image,
  followers: count,
  following: count,
  mediaCount: count,
  profileSample: z
    .object({
      collected: z.number().int().nonnegative().max(1_500),
      analyzed: z.number().int().nonnegative().max(1_500),
      totalApproximate: z.boolean().optional(),
    })
    .refine(({ collected, analyzed }) => analyzed <= collected)
    .optional(),
  items: z
    .array(
      z.object({
        id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
        url: z
          .string()
          .regex(
            /^https:\/\/www\.instagram\.com\/(?:p|reel)\/[a-zA-Z0-9_-]{1,80}\/$/,
          ),
        imageUrl: image,
        kind: z.enum(["post", "reel"]),
        likes: count,
        comments: count,
        views: count,
      }),
    )
    .max(1_500),
  reelsUnavailable: z.boolean(),
  coverage: z.enum(["complete", "partial"]),
});
const responseSchema = z.union([
  z.object({
    state: z.literal("ready"),
    outcome: z.literal("found"),
    result: resultSchema,
  }),
  z.object({
    state: z.literal("ready"),
    outcome: z.literal("following"),
    following: z
      .object({
        handles: z
          .array(
            z
              .string()
              .max(30)
              .refine((handle) => normalizeInstagramHandle(handle) === handle),
          )
          .max(DISCOVERY_ROSTER_FOLLOWING_LIMIT),
        total: count,
        complete: z.boolean(),
      })
      .refine(
        ({ handles, total, complete }) =>
          new Set(handles).size === handles.length &&
          (!complete || total === handles.length),
      ),
  }),
  z.object({
    state: z.literal("ready"),
    outcome: z.enum(["private", "unavailable"]).optional(),
  }),
  z.object({
    state: z.literal("ready"),
    outcome: z.literal("below_follower_minimum"),
    followers: z
      .number()
      .int()
      .min(0)
      .max(DISCOVERY_ROSTER_MIN_FOLLOWERS - 1),
  }),
  z.object({
    state: z.literal("ready"),
    outcome: z.literal("followers_unverified"),
  }),
  z.object({
    state: z.enum([
      "needs_login",
      "restricted",
      "account_not_eligible",
      "offline",
    ]),
    retryAfterMs: z.number().int().positive().max(604_800_000).optional(),
    diagnostic: z
      .object({
        step: z.enum([
          "launch",
          "verify",
          "connecting",
          "profile",
          "collecting",
          "summarizing",
        ]),
        category: z.enum(["timeout", "closed", "unexpected"]),
      })
      .optional(),
  }),
]);
type WorkerResponse = z.infer<typeof responseSchema>;
type BatchWorkerResponse = WorkerResponse | { state: "session_rollover" };
const previewResponseSchema = z.object({
  outcome: z.literal("browser_preview"),
  state: z.enum([
    "ready",
    "needs_login",
    "restricted",
    "account_not_eligible",
    "offline",
  ]),
  image: z
    .string()
    .max(350_000)
    .regex(/^[a-z0-9+/]+={0,2}$/i)
    .refine((image) => {
      if (image.length % 4) return false;
      const bytes = Buffer.from(image, "base64");
      return (
        bytes.length > 4 &&
        bytes.readUInt16BE(0) === 0xffd8 &&
        bytes.readUInt16BE(bytes.length - 2) === 0xffd9
      );
    })
    .nullable(),
});
type PreviewResponse = z.infer<typeof previewResponseSchema>;
type BrowserResult<T> = Promise<T | { state: "busy" } | null>;
const unavailablePreview: PreviewResponse = {
  outcome: "browser_preview",
  state: "offline",
  image: null,
};

export function getSignedInDiscoveryConfig() {
  const name = env("IG_DISCOVERY_SANDBOX_NAME");
  const viewer = normalizeInstagramHandle(
    env("IG_DISCOVERY_VIEWER_HANDLE") ?? "",
  );
  if (
    env("IG_DISCOVERY_BROWSER_ENABLED") === "false" ||
    !name ||
    !/^[a-z0-9-]{1,63}$/.test(name) ||
    !viewer
  ) {
    return null;
  }
  return { name, viewer };
}

function getBatchDiscoveryConfig(): DiscoveryBrowserConfig | null {
  const name = env("IG_DISCOVERY_BATCH_SANDBOX_NAME");
  const viewer = normalizeInstagramHandle(
    env("IG_DISCOVERY_BATCH_VIEWER_HANDLE") ?? "",
  );
  if (
    env("IG_DISCOVERY_BROWSER_ENABLED") === "false" ||
    !name ||
    !/^[a-z0-9-]{1,63}$/.test(name) ||
    !viewer ||
    name === env("IG_DISCOVERY_SANDBOX_NAME") ||
    viewer === normalizeInstagramHandle(env("IG_DISCOVERY_VIEWER_HANDLE") ?? "")
  )
    return null;
  return { name, viewer };
}

async function getDiscoveryBrowserStatus(
  configured: DiscoveryBrowserConfig | null,
): Promise<DiscoveryAdminStatus> {
  const empty = {
    lastCheckedAt: null,
    lastSuccessAt: null,
    lastDurationMs: null,
  };
  if (!configured)
    return { mode: "not_configured", state: "unconfigured", ...empty };
  try {
    return {
      mode: "signed_in_browser",
      ...(await getDiscoveryWorkerSnapshot(configured.name)),
    };
  } catch {
    return { mode: "signed_in_browser", state: "offline", ...empty };
  }
}

export function getSignedInDiscoveryStatus(): Promise<DiscoveryAdminStatus> {
  return getDiscoveryBrowserStatus(getSignedInDiscoveryConfig());
}

export function getBatchDiscoveryBrowserStatus(): Promise<DiscoveryAdminStatus> {
  return getDiscoveryBrowserStatus(getBatchDiscoveryConfig());
}

export function runSignedInDiscovery(
  job: "probe" | "lookup",
  username?: string,
  onProgress?: DiscoveryProgressListener,
) {
  return runDiscoveryBrowser(
    getSignedInDiscoveryConfig(),
    job,
    username,
    onProgress,
  );
}

export function runBatchDiscoveryBrowser(
  job: BatchDiscoveryJob,
  username?: string,
) {
  const target =
    typeof username === "string" ? normalizeInstagramHandle(username) : null;
  return runDiscoveryBrowser(
    getBatchDiscoveryConfig(),
    job,
    target ?? undefined,
    undefined,
    true,
  );
}

export function runBatchDiscoveryBrowserPreview() {
  return runDiscoveryBrowser(
    getBatchDiscoveryConfig(),
    "inspect",
    undefined,
    undefined,
    true,
  );
}

function runDiscoveryBrowser(
  config: DiscoveryBrowserConfig | null,
  job: BatchDiscoveryJob,
  username?: string,
  onProgress?: DiscoveryProgressListener,
  batch?: false,
): BrowserResult<WorkerResponse>;
function runDiscoveryBrowser(
  config: DiscoveryBrowserConfig | null,
  job: BatchDiscoveryJob,
  username: string | undefined,
  onProgress: DiscoveryProgressListener | undefined,
  batch: true,
): BrowserResult<BatchWorkerResponse>;
function runDiscoveryBrowser(
  config: DiscoveryBrowserConfig | null,
  job: "inspect",
  username: undefined,
  onProgress: undefined,
  batch: true,
): BrowserResult<PreviewResponse>;

async function runDiscoveryBrowser(
  config: DiscoveryBrowserConfig | null,
  job: BatchDiscoveryJob | "inspect",
  username?: string,
  onProgress?: DiscoveryProgressListener,
  batch = false,
): BrowserResult<BatchWorkerResponse | PreviewResponse> {
  const inspect = job === "inspect";
  if (
    !config ||
    (inspect && !batch) ||
    ((job === "lookup" || job === "following") &&
      (!username || username === config.viewer))
  )
    return null;
  const leaseId = randomUUID();
  const started = Date.now();
  const streaming = job === "lookup" && Boolean(onProgress);
  const gatedBatchLookup = batch && job === "lookup";
  const scheduledBatch = batch && (job === "lookup" || job === "following");
  // Only source lists get a longer window for Instagram's lazy pages. Keep
  // it below the browser lease, scheduler request and Vercel function limits.
  const totalBudgetMs = streaming
    ? 81_000
    : job === "following"
      ? 95_000
      : 37_000;
  const commandBudgetMs = streaming
    ? 72_000
    : job === "following"
      ? 88_000
      : 34_000;
  let acquired = false;
  let sessionRollover = false;
  let checkRollover: (() => Promise<boolean>) | undefined;
  async function deferRollover() {
    if (!(await checkRollover?.().catch(() => false))) return null;
    sessionRollover = true;
    return { state: "session_rollover" } as const;
  }
  let step = "lease";
  let response: WorkerResponse | PreviewResponse = inspect
    ? unavailablePreview
    : { state: "offline" };
  try {
    const lease = await acquireDiscoveryWorker(
      config.name,
      leaseId,
      job,
      streaming,
      scheduledBatch,
    );
    if (lease === "busy") return { state: "busy" } as const;
    if (lease === "blocked") {
      if (inspect) {
        const { state } = await getDiscoveryWorkerSnapshot(config.name);
        return state === "restricted" ? { ...unavailablePreview, state } : null;
      }
      if (batch || job === "lookup") {
        const { state } = await getDiscoveryWorkerSnapshot(config.name);
        if (state === "ready" || state === "searching")
          return { state: "busy" } as const;
        if (state === "restricted") return { state } as const;
        if (
          batch &&
          (state === "needs_login" ||
            state === "account_not_eligible" ||
            state === "offline")
        )
          return { state } as const;
      }
      return null;
    }
    acquired = true;
    const signal = AbortSignal.timeout(totalBudgetMs);
    step = "connect";
    const { Sandbox, Snapshot } = await import("@vercel/sandbox");
    const openSandbox = (resume: boolean, signal: AbortSignal) =>
      Sandbox.get({ name: config.name, resume, signal });
    let worker: Pick<Session, "writeFiles" | "runCommand">;
    if (scheduledBatch) {
      const prepared = await prepareDiscoveryBatchSession<Session, InstanceType<typeof Sandbox>>(
        openSandbox,
        signal,
        lease === "offline_recovery",
        {
          async verifyOfflineSession(sandbox, session, signal) {
            // A previous tick can defer while our restored session is booting.
            // Adopt it only if the snapshot belongs to the preceding timed-out
            // VM, not just because some browser is already running.
            const snapshotId = session.sourceSnapshotId;
            if (!snapshotId || snapshotId !== sandbox.currentSnapshotId)
              return false;
            const [snapshot, history] = await Promise.all([
              Snapshot.get({ snapshotId, signal }),
              sandbox.listSessions({ limit: 2, sortOrder: "desc", signal }),
            ]);
            const [current, previous] = history.sessions;
            return (
              snapshot.status === "created" &&
              current?.id === session.sessionId &&
              previous?.id === snapshot.sourceSessionId &&
              previous?.status === "stopped" &&
              previous.stopReason === "timeout" &&
              !previous.requestedStopAt
            );
          },
        },
      );
      if (prepared.state === "rollover") {
        sessionRollover = true;
        return { state: "session_rollover" };
      }
      if (prepared.state !== "ready") return response;
      // Pin both operations to the approved session. The parent Sandbox
      // would silently switch sessions on engine errors without a port check.
      worker = prepared.session;
      checkRollover = () =>
        didDiscoveryBatchSessionRollover(
          openSandbox,
          // The analysis may have spent its own deadline as the VM stopped.
          // This bounded metadata check still fits inside the worker lease.
          AbortSignal.timeout(2_500),
          prepared.session.sessionId,
        );
    } else {
      const sandbox = await openSandbox(false, signal);
      if (!sandbox.persistent || sandbox.routes.length > 0) return response;
      worker = sandbox;
    }
    step = "upload";
    await worker.writeFiles(files, { signal });
    step = "execute";
    const command = await worker.runCommand({
      cmd: "xvfb-run",
      args: [
        "-a",
        "node",
        `${base}/discovery-sandbox-runner.mjs`,
        job,
        config.viewer,
        username ?? "",
        ...(gatedBatchLookup || inspect
          ? ["batch"]
          : streaming
            ? ["stream"]
            : []),
      ],
      cwd: base,
      stdout:
        streaming && onProgress ? discoveryProgressSink(onProgress) : undefined,
      timeoutMs: Math.max(
        1,
        Math.min(
          commandBudgetMs,
          totalBudgetMs - 1_000 - (Date.now() - started),
        ),
      ),
      signal,
    });
    if (command.exitCode !== 0) {
      const deferred = await deferRollover();
      if (deferred) return deferred;
      console.warn(
        "Explorer worker command did not complete",
        command.exitCode,
      );
      return response;
    }
    step = "decode";
    const data = parseDiscoveryWorkerResult(await command.stdout({ signal }));
    if (inspect) return previewResponseSchema.parse(data);
    const outcome = responseSchema.parse(data);
    if (outcome.state === "offline") {
      const deferred = await deferRollover();
      if (deferred) return deferred;
    }
    if (
      ("result" in outcome &&
        (job !== "lookup" || outcome.result.username !== username)) ||
      ("following" in outcome && job !== "following") ||
      ("outcome" in outcome &&
        (outcome.outcome === "below_follower_minimum" ||
          outcome.outcome === "followers_unverified") &&
        !gatedBatchLookup)
    )
      return response;
    response = outcome;
    if ("diagnostic" in outcome && outcome.diagnostic) {
      console.warn("Explorer worker browser error", outcome.diagnostic);
    }
  } catch {
    const deferred = await deferRollover();
    if (deferred) return deferred;
    // Do not log raw SDK/Chromium errors, URLs, cookies, or account names.
    console.warn("Explorer worker step failed", step);
  } finally {
    if (acquired && (inspect || sessionRollover)) {
      await releaseDiscoveryWorker(config.name, leaseId).catch(() => undefined);
    } else if (acquired) {
      await finishDiscoveryWorker(config.name, leaseId, {
        state: response.state,
        durationMs: Date.now() - started,
        recordSuccess:
          response.state === "ready" &&
          ((job === "lookup" && "result" in response) ||
            (job === "following" &&
              "following" in response &&
              (response.following.complete ||
                response.following.handles.length > 0))),
        cooldownMs:
          "retryAfterMs" in response ? response.retryAfterMs : undefined,
      }).catch(() => undefined);
    }
  }
  return response;
}

import { randomUUID } from "node:crypto";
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
} from "./discovery-worker-state.server";
import type { DiscoveryAdminStatus } from "./discovery-admin-types";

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
    outcome: z.enum(["private", "unavailable"]).optional(),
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

export async function getSignedInDiscoveryStatus(): Promise<DiscoveryAdminStatus> {
  const configured = getSignedInDiscoveryConfig();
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

export async function runSignedInDiscovery(
  job: "probe" | "lookup",
  username?: string,
  onProgress?: DiscoveryProgressListener,
) {
  const config = getSignedInDiscoveryConfig();
  if (
    !config ||
    (job === "lookup" && (!username || username === config.viewer))
  )
    return null;
  const leaseId = randomUUID();
  const started = Date.now();
  const streaming = job === "lookup" && Boolean(onProgress);
  const totalBudgetMs = streaming ? 81_000 : 37_000;
  const commandBudgetMs = streaming ? 72_000 : 34_000;
  let acquired = false;
  let step = "lease";
  let response: WorkerResponse = { state: "offline" };
  try {
    const lease = await acquireDiscoveryWorker(
      config.name,
      leaseId,
      job,
      streaming,
    );
    if (lease === "busy") return { state: "busy" } as const;
    if (lease === "blocked") {
      if (
        job === "lookup" &&
        (await getDiscoveryWorkerSnapshot(config.name)).state === "restricted"
      ) {
        return { state: "restricted" } as const;
      }
      return null;
    }
    acquired = true;
    const signal = AbortSignal.timeout(totalBudgetMs);
    step = "connect";
    const { Sandbox } = await import("@vercel/sandbox");
    const worker = await Sandbox.get({
      name: config.name,
      resume: false,
      signal,
    });
    // Refuse to run while the temporary manual login viewer is published.
    if (!worker.persistent || worker.routes.length > 0) return response;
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
        ...(streaming ? ["stream"] : []),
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
      console.warn(
        "Explorer worker command did not complete",
        command.exitCode,
      );
      return response;
    }
    step = "decode";
    const outcome = responseSchema.parse(
      parseDiscoveryWorkerResult(await command.stdout({ signal })),
    );
    if ("result" in outcome && outcome.result.username !== username)
      return response;
    response = outcome;
    if ("diagnostic" in outcome && outcome.diagnostic) {
      console.warn("Explorer worker browser error", outcome.diagnostic);
    }
  } catch {
    // Do not log raw SDK/Chromium errors, URLs, cookies, or account names.
    console.warn("Explorer worker step failed", step);
  } finally {
    if (acquired) {
      await finishDiscoveryWorker(config.name, leaseId, {
        state: response.state,
        durationMs: Date.now() - started,
        recordSuccess:
          job === "lookup" &&
          response.state === "ready" &&
          "result" in response,
        cooldownMs:
          "retryAfterMs" in response ? response.retryAfterMs : undefined,
      }).catch(() => undefined);
    }
  }
  return response;
}

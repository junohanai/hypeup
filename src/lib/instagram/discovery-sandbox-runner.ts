// Copied into the private Vercel Sandbox, where its own Playwright installation
// controls the persisted browser profile. No Lens credentials are sent here.
import { chromium, type BrowserContext } from "playwright-core";
import {
  normalizeInstagramHandle,
  type DiscoveryProgress,
} from "./discovery.ts";
import {
  configureDiscoveryNetwork,
  inspectDiscoveryAccount,
  InstagramFollowerGate,
  InstagramPageUnavailable,
  readPublicInstagramPages,
  verifyDiscoveryAccount,
} from "./discovery-page.ts";
import { readDiscoveryFollowing } from "./discovery-following.ts";
import {
  DISCOVERY_CHROME_PROFILE,
  prepareDiscoveryChromeProfile,
} from "./discovery-profile-lock.ts";
import {
  DISCOVERY_ROSTER_FOLLOWING_SCAN_MS,
  DISCOVERY_ROSTER_MIN_FOLLOWERS,
} from "./discovery-roster-types.ts";

const [, , operation, account, target, mode] = process.argv;
const viewer = normalizeInstagramHandle(account ?? "");
const username = normalizeInstagramHandle(target ?? "");
const streaming = operation === "lookup" && mode === "stream";
const batchLookup = operation === "lookup" && mode === "batch";
const inspecting = operation === "inspect";
const unavailablePreview = {
  state: "offline",
  outcome: "browser_preview",
  image: null,
} as const;
let lastStage: DiscoveryProgress["stage"] | undefined;
let lastRetrying: boolean | undefined;
let lastProgressAt = 0;

function publishProgress(progress: DiscoveryProgress) {
  const now = Date.now();
  if (
    lastStage === progress.stage &&
    lastRetrying === progress.retrying &&
    now - lastProgressAt < 350
  )
    return;
  lastStage = progress.stage;
  lastRetrying = progress.retrying;
  lastProgressAt = now;
  process.stdout.write(`${JSON.stringify({ type: "progress", progress })}\n`);
}

async function run() {
  if (inspecting && (!viewer || mode !== "batch" || target?.trim()))
    return unavailablePreview;
  if (
    !viewer ||
    (operation !== "probe" &&
      operation !== "lookup" &&
      operation !== "following" &&
      operation !== "inspect")
  )
    return { state: "offline" };
  if (
    operation !== "probe" &&
    !inspecting &&
    (!username || username === viewer)
  ) {
    return { state: "ready", outcome: "unavailable" };
  }

  let context: BrowserContext | undefined;
  let step = "launch";
  try {
    if (streaming) publishProgress({ stage: "connecting" });
    if (!(await prepareDiscoveryChromeProfile()))
      throw new Error("Browser profile lock is not safely recoverable");
    context = await chromium.launchPersistentContext(DISCOVERY_CHROME_PROFILE, {
      headless: false,
      timeout: 6_000,
      acceptDownloads: false,
      locale: "en-US",
      serviceWorkers: "block",
      args: ["--disable-sync", "--no-first-run", "--no-default-browser-check"],
    });
    // A resumed profile may have open tabs from the manual sign-in. Only
    // the worker's own public profile and the requested public target are read.
    await configureDiscoveryNetwork(context);
    step = "verify";
    if (inspecting) return await inspectDiscoveryAccount(context, viewer);
    const accountState = await verifyDiscoveryAccount(context, viewer);
    if (accountState !== "ready" || operation === "probe")
      return { state: accountState };
    step = "profile";
    if (operation === "following") {
      const following = await readDiscoveryFollowing(
        context,
        username!,
        DISCOVERY_ROSTER_FOLLOWING_SCAN_MS,
      );
      return { state: "ready", outcome: "following", following };
    }
    const result = await readPublicInstagramPages(context, username!, {
      stopOnRestriction: true,
      ...(batchLookup
        ? { minimumFollowers: DISCOVERY_ROSTER_MIN_FOLLOWERS }
        : {}),
      ...(streaming
        ? {
            onProgress(progress: DiscoveryProgress) {
              step = progress.stage;
              publishProgress(progress);
            },
            scanBudgetMs: 50_000,
          }
        : {}),
    });
    return { state: "ready", outcome: "found", result };
  } catch (error) {
    if (inspecting) return unavailablePreview;
    if (batchLookup && error instanceof InstagramFollowerGate) {
      return { state: "ready", ...error.result };
    }
    if (error instanceof InstagramPageUnavailable) {
      if (error.status === "restricted") {
        return { state: "restricted", retryAfterMs: error.retryAfterMs };
      }
      if (operation !== "probe")
        return { state: "ready", outcome: error.status };
      return { state: "account_not_eligible" };
    }
    const category =
      error instanceof Error && error.name === "TimeoutError"
        ? "timeout"
        : error instanceof Error && error.name === "TargetClosedError"
          ? "closed"
          : "unexpected";
    return { state: "offline", diagnostic: { step, category } };
  } finally {
    await context?.close().catch(() => undefined);
  }
}

const response = JSON.stringify(await run());
process.stdout.write(streaming ? `${response}\n` : response);

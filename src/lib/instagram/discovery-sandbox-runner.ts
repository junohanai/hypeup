// Copied into the private Vercel Sandbox, where its own Playwright installation
// controls the persisted browser profile. No Lens credentials are sent here.
import { chromium, type BrowserContext } from "playwright-core";
import {
  normalizeInstagramHandle,
  type DiscoveryProgress,
} from "./discovery.ts";
import {
  configureDiscoveryNetwork,
  InstagramPageUnavailable,
  readPublicInstagramPages,
  verifyDiscoveryAccount,
} from "./discovery-page.ts";

const [, , operation, account, target, mode] = process.argv;
const viewer = normalizeInstagramHandle(account ?? "");
const username = normalizeInstagramHandle(target ?? "");
const streaming = operation === "lookup" && mode === "stream";
let lastStage: DiscoveryProgress["stage"] | undefined;
let lastProgressAt = 0;

function publishProgress(progress: DiscoveryProgress) {
  const now = Date.now();
  if (lastStage === progress.stage && now - lastProgressAt < 350) return;
  lastStage = progress.stage;
  lastProgressAt = now;
  process.stdout.write(`${JSON.stringify({ type: "progress", progress })}\n`);
}

async function run() {
  if (!viewer || (operation !== "probe" && operation !== "lookup"))
    return { state: "offline" };
  if (operation === "lookup" && (!username || username === viewer)) {
    return { state: "ready", outcome: "unavailable" };
  }

  let context: BrowserContext | undefined;
  try {
    if (streaming) publishProgress({ stage: "connecting" });
    context = await chromium.launchPersistentContext(
      "/vercel/sandbox/lens-chrome-profile",
      {
        headless: false,
        timeout: 6_000,
        acceptDownloads: false,
        locale: "en-US",
        serviceWorkers: "block",
        args: [
          "--disable-sync",
          "--no-first-run",
          "--no-default-browser-check",
        ],
      },
    );
    // A resumed profile may have open tabs from the manual sign-in. Only
    // the worker's own public profile and the requested public target are read.
    await configureDiscoveryNetwork(context);
    const accountState = await verifyDiscoveryAccount(context, viewer);
    if (accountState !== "ready" || operation === "probe")
      return { state: accountState };
    const result = await readPublicInstagramPages(context, username!, {
      stopOnRestriction: true,
      ...(streaming
        ? { onProgress: publishProgress, scanBudgetMs: 50_000 }
        : {}),
    });
    return { state: "ready", outcome: "found", result };
  } catch (error) {
    if (error instanceof InstagramPageUnavailable) {
      if (error.status === "restricted") {
        return { state: "restricted", retryAfterMs: error.retryAfterMs };
      }
      if (operation === "lookup")
        return { state: "ready", outcome: error.status };
      return { state: "account_not_eligible" };
    }
    return { state: "offline" };
  } finally {
    await context?.close().catch(() => undefined);
  }
}

const response = JSON.stringify(await run());
process.stdout.write(streaming ? `${response}\n` : response);

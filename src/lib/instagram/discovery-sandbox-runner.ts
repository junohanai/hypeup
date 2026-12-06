// Copied into the private Vercel Sandbox, where its own Playwright installation
// controls the persisted browser profile. No Lens credentials are sent here.
import { chromium, type BrowserContext } from "playwright-core";
import { normalizeInstagramHandle } from "./discovery.ts";
import {
  configureDiscoveryNetwork,
  InstagramPageUnavailable,
  readPublicInstagramPages,
  verifyDiscoveryAccount,
} from "./discovery-page.ts";

const [, , operation, account, target] = process.argv;
const viewer = normalizeInstagramHandle(account ?? "");
const username = normalizeInstagramHandle(target ?? "");

async function run() {
  if (!viewer || (operation !== "probe" && operation !== "lookup"))
    return { state: "offline" };
  if (operation === "lookup" && (!username || username === viewer)) {
    return { state: "ready", outcome: "unavailable" };
  }

  let context: BrowserContext | undefined;
  try {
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

process.stdout.write(JSON.stringify(await run()));

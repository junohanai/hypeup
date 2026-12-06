import { chromium, type Browser } from "playwright-core";
import { env } from "@/lib/env.server";
import type { DiscoveryProgressListener, DiscoveryResult } from "./discovery";
import {
  configureDiscoveryNetwork,
  readPublicInstagramPages,
} from "./discovery-page";

export {
  InstagramPageUnavailable,
  readPublicInstagramPages,
} from "./discovery-page";

let bundledPath: Promise<string> | undefined;

async function openBrowser(): Promise<Browser> {
  const endpoint = env("IG_DISCOVERY_BROWSER_CDP_URL");
  if (endpoint) return chromium.connectOverCDP(endpoint, { timeout: 5_000 });
  const executablePath = env("IG_DISCOVERY_CHROMIUM_PATH");
  if (executablePath || process.platform !== "linux") {
    return chromium.launch({ timeout: 5_000, executablePath });
  }
  const { default: bundled } = await import("@sparticuz/chromium");
  bundled.setGraphicsMode = false;
  bundledPath ??= bundled.executablePath().catch((error) => {
    bundledPath = undefined;
    throw error;
  });
  return chromium.launch({
    args: bundled.args,
    executablePath: await bundledPath,
    timeout: 5_000,
  });
}

export async function discoverThroughBrowser(
  username: string,
  onProgress?: DiscoveryProgressListener,
): Promise<DiscoveryResult> {
  const browser = await openBrowser();
  try {
    const context = await browser.newContext({
      locale: "en-US",
      serviceWorkers: "block",
    });
    await configureDiscoveryNetwork(context);
    try {
      return await readPublicInstagramPages(context, username, {
        stopOnRestriction: false,
        onProgress,
      });
    } finally {
      await context.close();
    }
  } finally {
    await browser.close();
  }
}

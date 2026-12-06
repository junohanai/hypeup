import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const knownStates = new Set([
  "idle",
  "unconfigured",
  "deferred",
  "paused",
  "processed",
  "lease_lost",
]);

export function createRosterTickClient({ baseUrl, secret, request = fetch }) {
  if (!secret?.trim()) throw new Error("배치 스케줄러 연결 정보가 필요해요.");
  const base = new URL(baseUrl);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);
  if (
    base.username ||
    base.password ||
    (base.protocol !== "https:" && !(loopback && base.protocol === "http:"))
  ) {
    throw new Error("Lens의 HTTPS 주소를 사용하세요.");
  }
  const endpoint = new URL("/api/cron/discovery-roster", base.origin);
  return async (signal) => {
    const response = await request(endpoint, {
      method: "GET",
      headers: { Authorization: `Bearer ${secret.trim()}` },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(110_000)]),
    });
    if (response.status === 401 || response.status === 403)
      return "unauthorized";
    if (!response.ok) return "unavailable";
    const { state } = await response.json();
    return knownStates.has(state) ? state : "unavailable";
  };
}

export async function runRosterScheduler({
  tick,
  once,
  signal,
  log = console.info,
  wait = delay,
}) {
  let previous = null;
  let failures = 0;
  while (!signal.aborted) {
    const state = await tick(signal).catch(() => "unavailable");
    if (signal.aborted) return 0;
    if (previous !== state || state === "processed")
      log(`Lens 배치 · ${state}`);
    previous = state;
    if (state === "unauthorized") return 1;
    if (once) return state === "unavailable" ? 1 : 0;
    failures = state === "unavailable" ? Math.min(failures + 1, 4) : 0;
    const interval = failures
      ? 15_000 * 2 ** failures
      : state === "processed"
        ? 5_000
        : 60_000;
    await wait(interval, undefined, { signal }).catch((error) => {
      if (error?.name !== "AbortError") throw error;
    });
  }
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--once")) {
    console.error(
      "사용법  node scripts/run-lens-discovery-roster.mjs [--once]",
    );
    process.exitCode = 2;
  } else {
    const stop = new AbortController();
    process.once("SIGTERM", () => stop.abort());
    process.once("SIGINT", () => stop.abort());
    try {
      const tick = createRosterTickClient({
        baseUrl:
          process.env.LENS_DISCOVERY_ROSTER_ORIGIN || "https://www.lens4u.here",
        secret:
          process.env.IG_DISCOVERY_BATCH_TICK_SECRET || process.env.CRON_SECRET,
      });
      process.exitCode = await runRosterScheduler({
        tick,
        once: args[0] === "--once",
        signal: stop.signal,
      });
    } catch {
      console.error("Lens 배치 스케줄러 설정을 확인하세요.");
      process.exitCode = 1;
    }
  }
}

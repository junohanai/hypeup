import {
  DISCOVERY_COMPARISON_GAP_MS,
  type DiscoveryProgress,
  type DiscoveryResponse,
} from "@/lib/instagram/discovery";
import { streamDiscoverySearch } from "@/lib/instagram/discovery-stream-client";

export type ComparisonResult = Extract<DiscoveryResponse, { ok: true }>;
export type ComparisonFailure = Extract<DiscoveryResponse, { ok: false }>;
export type ComparisonRowEvent =
  | { state: "looking"; progress?: DiscoveryProgress }
  | { state: "retrying" }
  | { state: "done"; response: DiscoveryResponse };

function waitForNextAttempt(signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const settle = (active: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      resolve(active);
    };
    const abort = () => settle(false);
    const timer = setTimeout(() => settle(true), DISCOVERY_COMPARISON_GAP_MS);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export function stopsComparisonQueue(reason: string | undefined) {
  return reason === "restricted" || reason === "rate_limited";
}

export async function runComparisonQueue(
  usernames: readonly string[],
  signal: AbortSignal,
  notify: (username: string, event: ComparisonRowEvent) => void,
  lookup = streamDiscoverySearch,
  wait = waitForNextAttempt,
) {
  for (const [index, username] of usernames.entries()) {
    if (signal.aborted) return;
    let response: DiscoveryResponse;
    for (let attempt = 0; ; attempt += 1) {
      notify(username, { state: "looking" });
      try {
        response = await lookup(
          username,
          (progress) => {
            if (!signal.aborted)
              notify(username, { state: "looking", progress });
          },
          signal,
          { refresh: false },
        );
      } catch {
        response = {
          ok: false,
          error: "조회가 지연되고 있어요. 잠시 후 다시 시도해 주세요.",
          username,
        };
      }
      if (signal.aborted) return;
      const reason: string | undefined = response.ok
        ? undefined
        : response.reason;
      if (reason !== "busy" || attempt > 0) break;
      notify(username, { state: "retrying" });
      if (!(await wait(signal))) return;
    }
    if (response.ok && response.result.username !== username) {
      response = {
        ok: false,
        username,
        error: "이 계정의 분석 결과를 확인하지 못했어요.",
      };
    }
    notify(username, { state: "done", response });
    if (!response.ok && stopsComparisonQueue(response.reason)) return;
    if (index + 1 < usernames.length && !(await wait(signal))) return;
  }
}

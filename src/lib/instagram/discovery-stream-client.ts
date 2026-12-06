import type {
  DiscoveryProgressListener,
  DiscoveryResponse,
  DiscoveryStreamEvent,
} from "./discovery";

function hasResult(
  response: DiscoveryResponse | undefined,
): response is DiscoveryResponse {
  if (response?.ok === false) return typeof response.error === "string";
  return (
    response?.ok === true &&
    typeof response.result?.username === "string" &&
    Array.isArray(response.result.items)
  );
}

export async function streamDiscoverySearch(
  username: string,
  onProgress: DiscoveryProgressListener,
  signal: AbortSignal,
  options?: { refresh?: boolean },
): Promise<DiscoveryResponse> {
  const response = await fetch("/api/explore/search", {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "content-type": "application/json",
      accept: "application/x-ndjson",
    },
    body: JSON.stringify(
      options?.refresh ? { username, refresh: true } : { username },
    ),
    signal,
  });
  const contentType = response.headers
    .get("content-type")
    ?.split(";", 1)[0]
    .trim()
    .toLowerCase();
  if (!response.body || contentType !== "application/x-ndjson") {
    throw new Error("Invalid Explorer response");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split("\n");
      pending = done ? "" : (lines.pop() ?? "");
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line) as DiscoveryStreamEvent;
        if (event.type === "result" && hasResult(event.response)) {
          if (!response.ok && event.response.ok) {
            throw new Error("Invalid Explorer result");
          }
          return event.response;
        }
        if (
          event.type === "progress" &&
          ["connecting", "profile", "collecting", "summarizing"].includes(
            event.progress?.stage,
          )
        ) {
          onProgress(event.progress);
        } else {
          throw new Error("Invalid Explorer event");
        }
      }
      if (done) throw new Error("Incomplete Explorer stream");
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

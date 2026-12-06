import { createFileRoute } from "@tanstack/react-router";
import type {
  DiscoveryResponse,
  DiscoveryStreamEvent,
} from "@/lib/instagram/discovery";
import { prepareDiscoverySearch } from "@/lib/instagram/discovery-api";

const MAX_BODY_BYTES = 2_048;
const headers = {
  "Content-Type": "application/x-ndjson; charset=utf-8",
  "Cache-Control": "no-store, no-transform",
  "X-Content-Type-Options": "nosniff",
};

class DiscoveryBodyTooLarge extends Error {}

function eventLine(event: DiscoveryStreamEvent) {
  return `${JSON.stringify(event)}\n`;
}

function errorResponse(status: number, error: string) {
  return finalResponse(status, { ok: false, error });
}

function finalResponse(status: number, response: DiscoveryResponse) {
  return new Response(eventLine({ type: "result", response }), {
    status,
    headers,
  });
}

async function readSearchInput(request: Request): Promise<unknown> {
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES)
    throw new DiscoveryBodyTooLarge();
  if (!request.body) return null;
  const reader = request.body.getReader();
  const cancel = () => void reader.cancel().catch(() => undefined);
  request.signal.addEventListener("abort", cancel, { once: true });
  let bytes = 0;
  let json = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    if (request.signal.aborted) return null;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) throw new DiscoveryBodyTooLarge();
      json += decoder.decode(value, { stream: true });
    }
    return JSON.parse(json + decoder.decode());
  } catch (error) {
    cancel();
    throw error;
  } finally {
    request.signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export const Route = createFileRoute("/api/explore/search")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (request.signal.aborted)
          return new Response(null, { status: 499, headers });
        if (
          !/^application\/json(?:\s*;|$)/i.test(
            request.headers.get("content-type") ?? "",
          )
        )
          return errorResponse(415, "Instagram 아이디를 입력해 주세요.");
        let input: unknown;
        try {
          input = await readSearchInput(request);
        } catch (error) {
          if (!request.signal.aborted) {
            return error instanceof DiscoveryBodyTooLarge
              ? errorResponse(
                  413,
                  "Instagram 아이디 또는 프로필 링크가 너무 길어요.",
                )
              : errorResponse(400, "Instagram 아이디를 입력해 주세요.");
          }
        }
        if (request.signal.aborted)
          return new Response(null, { status: 499, headers });

        const entry = prepareDiscoverySearch(request, input);
        if (!entry.ok) return finalResponse(entry.status, entry.response);

        const encoder = new TextEncoder();
        let closed = false;
        let removeAbortListener = () => {};
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            function close() {
              if (closed) return;
              closed = true;
              removeAbortListener();
              controller.close();
            }

            function publish(event: DiscoveryStreamEvent) {
              if (!closed) controller.enqueue(encoder.encode(eventLine(event)));
            }

            request.signal.addEventListener("abort", close, { once: true });
            removeAbortListener = () =>
              request.signal.removeEventListener("abort", close);
            if (request.signal.aborted) {
              close();
              return;
            }

            void (async () => {
              try {
                const { discoverInstagram } =
                  await import("@/lib/instagram/discovery.server");
                if (closed) return;
                const response = await discoverInstagram(
                  entry.username,
                  (progress) => publish({ type: "progress", progress }),
                  { refresh: entry.refresh },
                );
                publish({ type: "result", response });
              } catch {
                publish({
                  type: "result",
                  response: {
                    ok: false,
                    username: entry.username,
                    error:
                      "프로필을 불러오지 못했어요. 잠시 후 다시 시도해 주세요.",
                  },
                });
              } finally {
                close();
              }
            })();
          },
          cancel() {
            closed = true;
            removeAbortListener();
          },
        });
        return new Response(stream, { headers });
      },
    },
  },
});

import { createServerFn } from "@tanstack/react-start";
import { setResponseHeader } from "@tanstack/react-start/server";
import {
  DISCOVERY_BATCH_LIMIT,
  DISCOVERY_QUERY_LENGTH,
  normalizeInstagramHandle,
  type DiscoveryResponse,
} from "./discovery";

type CachedResponse = Extract<DiscoveryResponse, { ok: true }>;

export const getExplorerBatchCache = createServerFn({ method: "GET" })
  .validator((input: { usernames: string[] }) => {
    const usernames = input?.usernames;
    if (!Array.isArray(usernames) || usernames.length > DISCOVERY_BATCH_LIMIT)
      return [];
    const canonical = new Set<string>();
    for (const entry of usernames) {
      const handle =
        typeof entry === "string" && entry.length <= DISCOVERY_QUERY_LENGTH
          ? normalizeInstagramHandle(entry)
          : null;
      if (!handle || canonical.has(handle)) return [];
      canonical.add(handle);
    }
    return [...canonical];
  })
  .handler(async ({ data }): Promise<CachedResponse[]> => {
    setResponseHeader("Cache-Control", "no-store");
    if (!data.length) return [];
    try {
      const { readBatchDiscoveryAnalyses } =
        await import("./discovery-cache.server");
      return (await readBatchDiscoveryAnalyses(data)).map(
        ({ result, analyzedAt }) => ({
          ok: true,
          result: {
            ...result,
            items: result.items.map(({ id, kind, likes, comments, views }) => ({
              id,
              kind,
              likes,
              comments,
              views,
              url: "",
              imageUrl: null,
            })),
          },
          analysis: { analyzedAt, cached: true },
        }),
      );
    } catch {
      return [];
    }
  });

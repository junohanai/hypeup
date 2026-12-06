import { createServerFn } from "@tanstack/react-start";
import { setResponseHeader } from "@tanstack/react-start/server";
import {
  DISCOVERY_COMPARISON_LIMIT,
  DISCOVERY_QUERY_LENGTH,
  normalizeInstagramHandle,
  type DiscoveryResponse,
} from "./discovery";

export const getExplorerComparisonCache = createServerFn({ method: "GET" })
  .validator((input: { usernames: string[] }) => {
    const usernames = input?.usernames;
    if (
      !Array.isArray(usernames) ||
      usernames.length > DISCOVERY_COMPARISON_LIMIT
    )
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
  .handler(
    async ({ data }): Promise<Extract<DiscoveryResponse, { ok: true }>[]> => {
      setResponseHeader("Cache-Control", "no-store");
      if (!data.length) return [];
      try {
        const { readDiscoveryAnalyses } =
          await import("./discovery-cache.server");
        return (await readDiscoveryAnalyses(data)).map(
          ({ result, analyzedAt }) => ({
            ok: true,
            result: {
              ...result,
              items: result.items.map(
                ({ id, kind, likes, comments, views }) => ({
                  id,
                  kind,
                  likes,
                  comments,
                  views,
                  url: "",
                  imageUrl: null,
                }),
              ),
            },
            analysis: { analyzedAt, cached: true },
          }),
        );
      } catch {
        return [];
      }
    },
  );

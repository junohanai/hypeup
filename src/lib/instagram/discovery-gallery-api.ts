import { createServerFn } from "@tanstack/react-start";
import { setResponseHeader } from "@tanstack/react-start/server";
import { DISCOVERY_QUERY_LENGTH, normalizeInstagramHandle } from "./discovery";
import type { DiscoveryGallery } from "./discovery-gallery";

export const getExplorerGallery = createServerFn({ method: "GET" })
  .validator((input: { creator?: string; cursor?: string }) => ({
    username:
      typeof input?.creator === "string" &&
      input.creator.length <= DISCOVERY_QUERY_LENGTH
        ? normalizeInstagramHandle(input.creator)
        : null,
    cursor:
      input?.cursor === undefined
        ? null
        : typeof input.cursor === "string" && input.cursor.length <= 160
          ? input.cursor
          : "",
  }))
  .handler(async ({ data }): Promise<DiscoveryGallery> => {
    setResponseHeader("Cache-Control", "no-store");
    if (data.cursor !== null) {
      const { listRecentDiscoveryCreators } =
        await import("./discovery-cache.server");
      return {
        ...(await listRecentDiscoveryCreators(data.cursor)),
        analysis: null,
      };
    }
    try {
      const { listRecentDiscoveryCreators, readDiscoveryAnalysis } =
        await import("./discovery-cache.server");
      if (data.username) {
        const saved = await readDiscoveryAnalysis(data.username);
        if (saved) {
          const { withDiscoveryBenchmark } =
            await import("./discovery-benchmark.server");
          return {
            recent: [],
            nextCursor: null,
            analysis: await withDiscoveryBenchmark({
              ok: true,
              result: saved.result,
              analysis: { analyzedAt: saved.analyzedAt, cached: true },
            }),
          };
        }
      }
      return { ...(await listRecentDiscoveryCreators()), analysis: null };
    } catch {
      return { recent: [], nextCursor: null, analysis: null };
    }
  });

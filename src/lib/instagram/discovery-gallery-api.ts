import { createServerFn } from "@tanstack/react-start";
import { setResponseHeader } from "@tanstack/react-start/server";
import { DISCOVERY_QUERY_LENGTH, normalizeInstagramHandle } from "./discovery";
import type { DiscoveryGallery } from "./discovery-gallery";

export const getExplorerGallery = createServerFn({ method: "GET" })
  .validator((input: { creator?: string }) => ({
    username:
      typeof input?.creator === "string" &&
      input.creator.length <= DISCOVERY_QUERY_LENGTH
        ? normalizeInstagramHandle(input.creator)
        : null,
  }))
  .handler(async ({ data }): Promise<DiscoveryGallery> => {
    setResponseHeader("Cache-Control", "no-store");
    try {
      const { listRecentDiscoveryCreators, readDiscoveryAnalysis } =
        await import("./discovery-cache.server");
      if (data.username) {
        const saved = await readDiscoveryAnalysis(data.username);
        if (saved) {
          return {
            recent: [],
            analysis: {
              ok: true,
              result: saved.result,
              analysis: { analyzedAt: saved.analyzedAt, cached: true },
            },
          };
        }
      }
      return { recent: await listRecentDiscoveryCreators(), analysis: null };
    } catch {
      return { recent: [], analysis: null };
    }
  });

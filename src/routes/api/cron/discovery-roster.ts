import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/api/cron/discovery-roster")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const { authorizedDiscoveryRosterTick, runDiscoveryRosterTick } =
          await import("@/lib/instagram/discovery-roster-tick.server");
        const headers = { "Cache-Control": "private, no-store" };
        if (
          !authorizedDiscoveryRosterTick(request.headers.get("authorization"))
        ) {
          return Response.json(
            { state: "unauthorized" },
            { status: 401, headers },
          );
        }
        try {
          return Response.json(await runDiscoveryRosterTick(), { headers });
        } catch {
          console.warn("Explorer roster tick did not complete");
          return Response.json(
            { state: "unavailable" },
            { status: 503, headers },
          );
        }
      },
    },
  },
});

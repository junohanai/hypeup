import { createFileRoute } from "@tanstack/react-router";

const headers = { "Cache-Control": "private, no-store" };
const bearerTicket =
  /^Bearer ([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;

function unauthorized() {
  return Response.json({ state: "unauthorized" }, { status: 401, headers });
}

export const Route = createFileRoute("/api/cron/discovery-roster-wake")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const ticket = bearerTicket.exec(
          request.headers.get("authorization") ?? "",
        )?.[1];
        if (!ticket) return unauthorized();
        try {
          const { consumeDiscoveryRosterWakeTicket } =
            await import("@/lib/instagram/discovery-roster.server");
          if (!(await consumeDiscoveryRosterWakeTicket(ticket.toLowerCase())))
            return unauthorized();
          const { runDiscoveryRosterTick } =
            await import("@/lib/instagram/discovery-roster-tick.server");
          return Response.json(await runDiscoveryRosterTick("backup"), {
            headers,
          });
        } catch {
          console.warn("Explorer roster backup tick did not complete");
          return Response.json(
            { state: "unavailable" },
            { status: 503, headers },
          );
        }
      },
    },
  },
});

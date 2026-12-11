import { createFileRoute } from "@tanstack/react-router";
import { processRecentComments } from "@/lib/hypeup/recent-comments.server";

export const Route = createFileRoute("/api/cron/comment-backfill")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const ticket = /^Bearer ([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.exec(
          request.headers.get("authorization") ?? "",
        )?.[1];
        if (!ticket || !(await processRecentComments(ticket))) {
          return new Response(null, { status: 401 });
        }
        return new Response(null, { status: 204 });
      },
    },
  },
});

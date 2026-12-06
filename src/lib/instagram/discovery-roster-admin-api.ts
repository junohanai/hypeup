import { createServerFn } from "@tanstack/react-start";
import {
  setResponseHeader,
  setResponseStatus,
} from "@tanstack/react-start/server";
import { z } from "zod";
import { canManageDiscovery } from "./discovery-admin-access.server";
import {
  ROSTER_SORT_KEYS,
  type DiscoveryRosterAdminStatus,
  type RosterAccountPage,
} from "./discovery-roster-types";

async function requireRosterAdmin() {
  setResponseHeader("Cache-Control", "private, no-store");
  const { optionalUser } = await import("@/lib/hypeup/actions.server");
  const user = await optionalUser();
  if (!user || !canManageDiscovery(user)) {
    setResponseStatus(404);
    throw new Error("페이지를 찾을 수 없어요.");
  }
}

async function loadRosterAdminStatus(): Promise<DiscoveryRosterAdminStatus> {
  const [browser, store, tick] = await Promise.all([
    import("./discovery-sandbox.server"),
    import("./discovery-roster.server"),
    import("./discovery-roster-tick.server"),
  ]);
  const [worker, queue] = await Promise.all([
    browser.getBatchDiscoveryBrowserStatus(),
    store.getDiscoveryRosterState(),
  ]);
  return {
    worker,
    scheduler: {
      configured: tick.discoveryRosterSchedulerConfigured(),
      lastTickAt: queue.lastTickAt,
    },
    run: queue.run,
  };
}

export const getDiscoveryRosterAdminStatus = createServerFn({
  method: "GET",
}).handler(async (): Promise<DiscoveryRosterAdminStatus> => {
  await requireRosterAdmin();
  return loadRosterAdminStatus();
});

const rosterQuery = z.object({
  query: z.string().trim().max(80),
  page: z.number().int().positive().max(10_000),
  sort: z.enum(ROSTER_SORT_KEYS),
  direction: z.enum(["asc", "desc"]),
});

export const listDiscoveryRosterAdminResults = createServerFn({ method: "GET" })
  .validator((input: z.input<typeof rosterQuery>) => rosterQuery.parse(input))
  .handler(async ({ data }): Promise<RosterAccountPage> => {
    await requireRosterAdmin();
    const { listDiscoveryRosterAccounts } =
      await import("./discovery-roster.server");
    return listDiscoveryRosterAccounts(data);
  });

export const checkDiscoveryRosterAdminBrowser = createServerFn({
  method: "POST",
}).handler(async (): Promise<DiscoveryRosterAdminStatus> => {
  await requireRosterAdmin();
  const { runBatchDiscoveryBrowser } =
    await import("./discovery-sandbox.server");
  await runBatchDiscoveryBrowser("probe");
  return loadRosterAdminStatus();
});

const rosterControl = z.object({
  action: z.enum(["start", "pause", "resume"]),
});

export const controlDiscoveryRoster = createServerFn({ method: "POST" })
  .validator((input: z.input<typeof rosterControl>) =>
    rosterControl.parse(input),
  )
  .handler(async ({ data }): Promise<DiscoveryRosterAdminStatus> => {
    await requireRosterAdmin();
    if (data.action !== "pause") {
      const status = await loadRosterAdminStatus();
      if (status.worker.state !== "ready" || !status.scheduler.configured) {
        setResponseStatus(409);
        throw new Error("배치 브라우저와 스케줄러 연결을 확인하세요.");
      }
    }
    const { controlDiscoveryRosterRun } =
      await import("./discovery-roster.server");
    await controlDiscoveryRosterRun(data.action);
    return loadRosterAdminStatus();
  });

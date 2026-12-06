import { createServerFn } from "@tanstack/react-start";
import {
  getRequest,
  setResponseHeader,
  setResponseStatus,
} from "@tanstack/react-start/server";
import { z } from "zod";
import { requestOrigin } from "@/lib/hypeup/env.server";
import { canManageDiscovery } from "./discovery-admin-access.server";
import {
  ROSTER_SORT_KEYS,
  type DiscoveryRosterAdminStatus,
  type DiscoveryRosterBrowserPreview,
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

export const inspectDiscoveryRosterAdminBrowser = createServerFn({
  method: "POST",
}).handler(
  async (): Promise<{
    status: DiscoveryRosterAdminStatus;
    preview: DiscoveryRosterBrowserPreview;
  }> => {
    await requireRosterAdmin();
    const request = getRequest();
    const site = request.headers.get("sec-fetch-site");
    const origin = request.headers.get("origin");
    if (
      (site && site !== "same-origin" && site !== "none") ||
      (origin &&
        origin !== new URL(request.url).origin &&
        origin !== requestOrigin(request))
    ) {
      setResponseStatus(403);
      throw new Error("이곳에서 브라우저 화면을 열 수 없어요.");
    }
    const status = await loadRosterAdminStatus();
    if (
      status.worker.mode !== "signed_in_browser" ||
      status.worker.state === "searching" ||
      status.run?.state === "running" ||
      status.run?.current
    ) {
      setResponseStatus(409);
      throw new Error(
        "수집을 일시 중지하고 진행 중인 작업이 끝난 뒤 화면을 열어 주세요.",
      );
    }
    const { runBatchDiscoveryBrowserPreview } =
      await import("./discovery-sandbox.server");
    const result = await runBatchDiscoveryBrowserPreview();
    if (!result || result.state === "busy") {
      setResponseStatus(409);
      throw new Error("브라우저를 확인할 준비가 되면 다시 열어 주세요.");
    }
    return {
      status: await loadRosterAdminStatus(),
      preview: { state: result.state, image: result.image },
    };
  },
);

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

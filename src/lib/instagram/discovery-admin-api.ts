import { createServerFn } from "@tanstack/react-start";
import {
  setResponseHeader,
  setResponseStatus,
} from "@tanstack/react-start/server";
import { canManageDiscovery } from "./discovery-admin-access.server";
import type { DiscoveryAdminStatus } from "./discovery-admin-types";

async function requireDiscoveryAdmin() {
  setResponseHeader("Cache-Control", "private, no-store");
  const { optionalUser } = await import("@/lib/hypeup/actions.server");
  const user = await optionalUser();
  if (!user || !canManageDiscovery(user)) {
    setResponseStatus(404);
    throw new Error("페이지를 찾을 수 없어요.");
  }
}

export const getDiscoveryAdminStatus = createServerFn({
  method: "GET",
}).handler(async (): Promise<DiscoveryAdminStatus> => {
  await requireDiscoveryAdmin();
  const { getSignedInDiscoveryStatus } =
    await import("./discovery-sandbox.server");
  return getSignedInDiscoveryStatus();
});

export const checkDiscoveryAdminBrowser = createServerFn({
  method: "POST",
}).handler(async (): Promise<DiscoveryAdminStatus> => {
  await requireDiscoveryAdmin();
  const { getSignedInDiscoveryStatus, runSignedInDiscovery } =
    await import("./discovery-sandbox.server");
  await runSignedInDiscovery("probe");
  return getSignedInDiscoveryStatus();
});

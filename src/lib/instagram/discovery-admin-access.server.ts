import { env } from "@/lib/env.server";

export function canManageDiscovery(user: {
  igUserId: string;
  isDemo: boolean;
}) {
  return (
    !user.isDemo &&
    /^\d+$/.test(user.igUserId) &&
    (env("IG_DISCOVERY_ADMIN_IG_IDS") ?? "")
      .split(",")
      .some((id) => id.trim() === user.igUserId)
  );
}

export type DiscoveryAdminStatus = {
  mode: "not_configured" | "signed_in_browser";
  state:
    | "unconfigured"
    | "waiting"
    | "ready"
    | "searching"
    | "needs_login"
    | "restricted"
    | "account_not_eligible"
    | "offline";
  lastCheckedAt: string | null;
  lastSuccessAt: string | null;
  lastDurationMs: number | null;
};

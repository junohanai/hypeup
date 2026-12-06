import type { DiscoveryAdminStatus } from "./discovery-admin-types";

export const DISCOVERY_ROSTER_SOURCES = [
  "hseoww",
  "navi_gate_",
  "hxe_rini",
] as const;
export const DISCOVERY_ROSTER_PAGE_SIZE = 25;
export const DISCOVERY_ROSTER_MIN_FOLLOWERS = 5_000;
export const DISCOVERY_ROSTER_FOLLOWING_LIMIT = 2_000;
export const DISCOVERY_ROSTER_FOLLOWING_SCAN_MS = 68_000;

export type RosterRunState = "running" | "paused" | "completed";
export type RosterTaskState =
  "queued" | "running" | "done" | "partial" | "skipped" | "failed";
export type RosterAction = "start" | "pause" | "resume";

export type RosterMetrics = {
  followers: number | null;
  posts: number | null;
  collected: number;
  likes: number | null;
  comments: number | null;
  views: number | null;
  analysisCoverage: number | null;
};

export type RosterSource = {
  username: string;
  state: RosterTaskState;
  found: number | null;
  expected: number | null;
  message: string | null;
  updatedAt: string | null;
};

export type RosterProgress = {
  total: number;
  queued: number;
  running: number;
  done: number;
  skipped: number;
  failed: number;
};

export type RosterRun = {
  id: string;
  state: RosterRunState;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  message: string | null;
  sources: RosterSource[];
  progress: RosterProgress;
  current: { kind: "following" | "lookup"; username: string } | null;
};

export type DiscoveryRosterAdminStatus = {
  worker: DiscoveryAdminStatus;
  scheduler: { configured: boolean; lastTickAt: string | null };
  run: RosterRun | null;
};

export type DiscoveryRosterBrowserPreview = {
  state:
    "ready" | "needs_login" | "restricted" | "account_not_eligible" | "offline";
  image: string | null;
};

export const ROSTER_SORT_KEYS = [
  "updatedAt",
  "username",
  "followers",
  "posts",
  "likes",
  "comments",
  "views",
] as const;

export type RosterResultQuery = {
  query: string;
  page: number;
  sort: (typeof ROSTER_SORT_KEYS)[number];
  direction: "asc" | "desc";
};

export type RosterAccount = {
  username: string;
  sources: string[];
  state: RosterTaskState;
  metrics: RosterMetrics | null;
  updatedAt: string | null;
  lastAttemptAt: string | null;
  message: string | null;
};

export type RosterAccountPage = {
  rows: RosterAccount[];
  total: number;
  page: number;
  pageSize: number;
};

export type RosterClaim = {
  runId: string;
  kind: "following" | "lookup";
  username: string;
  leaseId: string;
  attempts: number;
};

export type RosterFinish =
  | {
      state: "done" | "partial";
      handles: string[];
      total: number | null;
      message?: string;
    }
  | {
      state: "done";
      metrics: RosterMetrics;
      analyzedAt: string;
      message?: string;
    }
  | { state: "skipped" | "failed"; message: string; clearMetrics?: boolean }
  | {
      state: "retry";
      message: string;
      retryAfterSeconds: number;
      pause?: boolean;
    };

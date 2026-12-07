import { APIError } from "@vercel/sandbox";

type SessionInfo = {
  sessionId: string;
  status: string;
  stopReason?: string;
  timeout: number;
  startedAt?: Date;
  createdAt: Date;
  requestedStopAt?: Date;
  sourceSnapshotId?: string;
  routes: readonly unknown[];
};

type BatchSandbox<T extends SessionInfo> = {
  persistent: boolean;
  currentSnapshotId?: string;
  currentSession(): T;
};

export type GetBatchSandbox<T extends SessionInfo> = (
  resume: boolean,
  signal: AbortSignal,
) => Promise<BatchSandbox<T>>;

type SessionDecision = "running" | "restorable" | "rollover" | "unavailable";

function sessionDecision(
  sandbox: BatchSandbox<SessionInfo>,
  session: SessionInfo,
  now: number,
): SessionDecision {
  // Never open or use the temporary public viewer as a batch browser.
  if (!sandbox.persistent || session.routes.length) return "unavailable";
  if (session.requestedStopAt) return "unavailable";
  if (session.status === "stopped") {
    return session.stopReason === "timeout" && sandbox.currentSnapshotId
      ? "restorable"
      : "unavailable";
  }
  const atDeadline =
    session.timeout > 0 &&
    now >= (session.startedAt ?? session.createdAt).getTime() + session.timeout;
  if (session.status === "running") {
    return atDeadline ? "rollover" : "running";
  }
  // A timed-out VM may still be saving its snapshot. Wait for a confirmed
  // timeout and a stopped session before opening anything.
  if (session.status === "stopping" || session.status === "snapshotting") {
    return session.stopReason === "timeout" || atDeadline
      ? "rollover"
      : "unavailable";
  }
  return "unavailable";
}

type PrepareResult<T> =
  | { state: "ready"; session: T }
  | { state: "rollover" | "unavailable" };

function isSavingSession(error: unknown) {
  const code = error instanceof APIError ? error.json?.error?.code : undefined;
  return code === "sandbox_stopping" || code === "sandbox_snapshotting";
}

export async function prepareDiscoveryBatchSession<T extends SessionInfo>(
  get: GetBatchSandbox<T>,
  signal: AbortSignal,
  offlineRecovery = false,
): Promise<PrepareResult<T>> {
  let sandbox: BatchSandbox<T>;
  try {
    sandbox = await get(false, signal);
  } catch (error) {
    // This response only defers the job. The next attempt still needs proof
    // of timeout and a private snapshot before starting a new session.
    if (isSavingSession(error)) return { state: "rollover" };
    throw error;
  }
  const session = sandbox.currentSession();
  const decision = sessionDecision(sandbox, session, Date.now());
  if (decision === "running") {
    return offlineRecovery
      ? { state: "unavailable" }
      : { state: "ready", session };
  }
  if (decision !== "restorable") return { state: decision };
  const snapshotId = sandbox.currentSnapshotId;
  let restored: BatchSandbox<T>;
  try {
    restored = await get(true, signal);
  } catch (error) {
    if (isSavingSession(error)) return { state: "rollover" };
    throw error;
  }
  const fresh = restored.currentSession();
  // Do not use a VM reopened with a different snapshot or a public viewer.
  return sessionDecision(restored, fresh, Date.now()) === "running" &&
    fresh.sessionId !== session.sessionId &&
    fresh.sourceSnapshotId === snapshotId
    ? { state: "ready", session: fresh }
    : { state: "unavailable" };
}

export async function didDiscoveryBatchSessionRollover<T extends SessionInfo>(
  get: GetBatchSandbox<T>,
  signal: AbortSignal,
  sessionId: string,
): Promise<boolean> {
  let sandbox: BatchSandbox<T>;
  try {
    sandbox = await get(false, signal);
  } catch (error) {
    if (isSavingSession(error)) return true;
    throw error;
  }
  const current = sandbox.currentSession();
  if (current.sessionId !== sessionId) return false;
  const decision = sessionDecision(sandbox, current, Date.now());
  return decision === "rollover" || decision === "restorable";
}

import { APIError } from "@vercel/sandbox";
import { setTimeout as waitFor } from "node:timers/promises";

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

type PreparationOptions<T extends SessionInfo, S extends BatchSandbox<T>> = {
  wait?: (signal: AbortSignal) => Promise<void>;
  verifyOfflineSession?: (
    sandbox: S,
    session: T,
    signal: AbortSignal,
  ) => Promise<boolean>;
};

const MAX_READY_CHECKS = 5;

function isSavingSession(error: unknown) {
  const code = error instanceof APIError ? error.json?.error?.code : undefined;
  return code === "sandbox_stopping" || code === "sandbox_snapshotting";
}

export async function prepareDiscoveryBatchSession<
  T extends SessionInfo,
  S extends BatchSandbox<T>,
>(
  get: (resume: boolean, signal: AbortSignal) => Promise<S>,
  signal: AbortSignal,
  offlineRecovery = false,
  options: PreparationOptions<T, S> = {},
): Promise<PrepareResult<T>> {
  let sandbox: S;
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
    if (
      offlineRecovery &&
      !(await options.verifyOfflineSession?.(sandbox, session, signal))
    )
      return { state: "unavailable" };
    return { state: "ready", session };
  }
  if (
    session.status === "pending" &&
    sandbox.persistent &&
    !session.requestedStopAt &&
    !session.routes.length
  ) {
    return { state: "rollover" };
  }
  if (decision !== "restorable") return { state: decision };
  const snapshotId = sandbox.currentSnapshotId;
  let expectedSession: string | undefined;
  try {
    const resumed = (await get(true, signal)).currentSession();
    if (resumed.sessionId !== session.sessionId)
      expectedSession = resumed.sessionId;
  } catch (error) {
    if (isSavingSession(error)) return { state: "rollover" };
    throw error;
  }

  // Vercel's resume response can report a bootstrap route absent from the
  // independent read-only session response. Never act on those first routes,
  // nor touch the session until its actual configuration is confirmed private.
  for (let attempt = 0; attempt < MAX_READY_CHECKS; attempt++) {
    if (attempt > 0) {
      await (options.wait
        ? options.wait(signal)
        : waitFor(850, undefined, { signal }));
    }
    let checked: S;
    try {
      checked = await get(false, signal);
    } catch (error) {
      if (isSavingSession(error)) continue;
      throw error;
    }
    const fresh = checked.currentSession();
    if (!checked.persistent || fresh.routes.length || fresh.requestedStopAt)
      return { state: "unavailable" };
    if (fresh.sessionId === session.sessionId) continue;
    if (expectedSession && fresh.sessionId !== expectedSession)
      return { state: "unavailable" };
    expectedSession = fresh.sessionId;
    if (fresh.sourceSnapshotId && fresh.sourceSnapshotId !== snapshotId)
      return { state: "unavailable" };
    if (fresh.status !== "running" && fresh.status !== "pending")
      return { state: "unavailable" };
    if (
      fresh.sourceSnapshotId === snapshotId &&
      sessionDecision(checked, fresh, Date.now()) === "running"
    )
      return { state: "ready", session: fresh };
  }
  return { state: "rollover" };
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

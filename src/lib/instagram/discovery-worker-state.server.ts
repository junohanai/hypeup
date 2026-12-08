import { getSql } from "@/lib/db";

type WorkerOutcomeState =
  "ready" | "needs_login" | "restricted" | "account_not_eligible" | "offline";

export type DiscoveryWorkerSnapshot = {
  state: "waiting" | "searching" | WorkerOutcomeState;
  lastCheckedAt: string | null;
  lastSuccessAt: string | null;
  lastDurationMs: number | null;
};

type WorkerOutcome = {
  state: WorkerOutcomeState;
  durationMs: number;
  recordSuccess: boolean;
  cooldownMs?: number;
};

const MIN_LOOKUP_GAP_MS = 2_000;
const RESTRICTION_COOLDOWN_MS = 5 * 60_000;

function timestamp(value?: Date | string | null): string | null {
  return value == null ? null : new Date(value).toISOString();
}

export async function getDiscoveryWorkerSnapshot(
  workerKey: string,
): Promise<DiscoveryWorkerSnapshot> {
  const sql = await getSql();
  const [row] = await sql<{
    state: DiscoveryWorkerSnapshot["state"];
    last_checked_at: Date | string | null;
    last_success_at: Date | string | null;
    last_duration_ms: number | null;
  }>`
    select case when lease_expires_at > now() then 'searching' else state end as state,
      last_checked_at, last_success_at, last_duration_ms
    from hypeup_discovery_worker where worker_key = ${workerKey}
  `;
  return {
    state: row?.state ?? "waiting",
    lastCheckedAt: timestamp(row?.last_checked_at),
    lastSuccessAt: timestamp(row?.last_success_at),
    lastDurationMs: row?.last_duration_ms ?? null,
  };
}

export async function acquireDiscoveryWorker(
  workerKey: string,
  leaseId: string,
  job: "lookup" | "probe" | "following" | "inspect",
  streaming = false,
  recoverExpiredBatch = false,
): Promise<"acquired" | "offline_recovery" | "busy" | "blocked"> {
  const sql = await getSql();
  const inspect = job === "inspect";
  const probe = job === "probe" || inspect;
  const leaseSeconds =
    job === "following" || (job === "lookup" && streaming) ? 110 : 65;
  const [acquired] = await sql.query<{ state: WorkerOutcomeState | "waiting" }>(
    `insert into hypeup_discovery_worker as worker (worker_key, lease_id, lease_expires_at)
     select $1, $2, clock_timestamp() + $4::int * interval '1 second'
     where ($3::boolean or exists (select 1 from hypeup_discovery_worker where worker_key = $1))
       and (not $5::boolean or not exists (
         select 1 from hypeup_discovery_roster_run
         where state = 'running' or lease_expires_at > now()
       ))
     on conflict (worker_key) do update
       set lease_id = excluded.lease_id, lease_expires_at = excluded.lease_expires_at
     where (worker.lease_expires_at is null or worker.lease_expires_at <= now())
       and (case when $3 then worker.state <> 'restricted' or worker.next_start_at <= now()
            else (worker.state = 'ready' or ($6::boolean and worker.state = 'offline'))
                 and worker.next_start_at <= now() end)
     returning worker.state`,
    [workerKey, leaseId, probe, leaseSeconds, inspect, recoverExpiredBatch],
  );
  if (acquired) {
    return recoverExpiredBatch && !probe && acquired.state === "offline"
      ? "offline_recovery"
      : "acquired";
  }

  // The cooldown (or another caller's lease) may expire between the failed
  // claim and this read. A healthy worker that we didn't claim is still
  // retryable, even when its clock says a fresh claim could now succeed.
  const [row] = await sql<{ busy: boolean }>`
    select coalesce(lease_expires_at > now(), false)
      or state = 'ready'
      or (${recoverExpiredBatch} and state = 'offline' and next_start_at > now()) as busy
    from hypeup_discovery_worker where worker_key = ${workerKey}
  `;
  return row?.busy ? "busy" : "blocked";
}

// An operator watching the screen doesn't change browser health, cooldown, or
// the last successful collection. Only the lease owned by this view is cleared.
export async function releaseDiscoveryWorker(
  workerKey: string,
  leaseId: string,
) {
  const sql = await getSql();
  await sql`
    update hypeup_discovery_worker set lease_id = null, lease_expires_at = null
    where worker_key = ${workerKey} and lease_id = ${leaseId}
  `;
}

export async function finishDiscoveryWorker(
  workerKey: string,
  leaseId: string,
  outcome: WorkerOutcome,
): Promise<void> {
  const duration = Number.isFinite(outcome.durationMs)
    ? Math.min(2_147_483_647, Math.max(0, Math.round(outcome.durationMs)))
    : 0;
  const requestedDelay = outcome.cooldownMs ?? 0;
  const cooldown = Number.isFinite(requestedDelay)
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(requestedDelay))
    : 0;
  const delay = Math.max(
    cooldown,
    outcome.state === "restricted"
      ? RESTRICTION_COOLDOWN_MS
      : MIN_LOOKUP_GAP_MS,
  );
  const recordSuccess = outcome.state === "ready" && outcome.recordSuccess;
  const sql = await getSql();
  await sql`
    update hypeup_discovery_worker
    set state = ${outcome.state}, lease_id = null, lease_expires_at = null,
      next_start_at = now() + ${delay}::double precision * interval '1 millisecond',
      last_checked_at = now(), last_duration_ms = ${duration},
      last_success_at = case when ${recordSuccess} then now() else last_success_at end
    where worker_key = ${workerKey} and lease_id = ${leaseId} and lease_expires_at > now()
  `;
}

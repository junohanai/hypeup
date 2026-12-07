import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { APIError } from "@vercel/sandbox";
import { createServer } from "vite";

const tenMinutes = 10 * 60_000;
const savedSnapshot = "snap_saved_fixture";

function session(overrides = {}) {
  const startedAt = new Date(Date.now() - 60_000);
  return {
    sessionId: "session_fixture",
    status: "running",
    timeout: tenMinutes,
    createdAt: startedAt,
    startedAt,
    routes: [],
    ...overrides,
  };
}

function timedOutSession(overrides = {}) {
  const startedAt = new Date(Date.now() - tenMinutes - 30_000);
  return session({
    status: "stopped",
    stopReason: "timeout",
    createdAt: startedAt,
    startedAt,
    ...overrides,
  });
}

function sandbox(value, overrides = {}) {
  return { persistent: true, currentSession: () => value, ...overrides };
}

function provider(before, after) {
  const calls = [];
  const signal = new AbortController().signal;
  return {
    calls,
    signal,
    async get(resume, passedSignal) {
      assert.equal(passedSignal, signal);
      calls.push(resume);
      assert.ok(resume ? after : before, "unexpected session resume");
      return resume ? after : before;
    },
  };
}

test("batch session rollover reuses only its private timeout snapshot", async (t) => {
  const vite = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    envDir: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, watch: null },
  });

  try {
    const { prepareDiscoveryBatchSession, didDiscoveryBatchSessionRollover } =
      await vite.ssrLoadModule(
        "/src/lib/instagram/discovery-batch-session.server.ts",
      );

    await t.test("uses the existing running session without resuming", async () => {
      const current = session();
      const { calls, get, signal } = provider(sandbox(current));
      assert.deepEqual(await prepareDiscoveryBatchSession(get, signal), {
        state: "ready",
        session: current,
      });
      assert.deepEqual(calls, [false]);
    });

    await t.test("reopens the most recent timeout snapshot and returns the new session", async () => {
      const restored = session({
        sessionId: "session_restored_fixture",
        sourceSnapshotId: savedSnapshot,
      });
      for (const offlineRecovery of [false, true]) {
        const { calls, get, signal } = provider(
          sandbox(timedOutSession(), { currentSnapshotId: savedSnapshot }),
          sandbox(restored),
        );
        assert.deepEqual(
          await prepareDiscoveryBatchSession(get, signal, offlineRecovery),
          { state: "ready", session: restored },
        );
        assert.deepEqual(calls, [false, true]);
      }
    });

    await t.test("a missing snapshot, a manual stop, a published viewer, and an ephemeral sandbox never resume", async () => {
      const noSnapshot = sandbox(timedOutSession());
      const manual = sandbox(timedOutSession({ stopReason: "user" }), {
        currentSnapshotId: savedSnapshot,
      });
      const published = sandbox(timedOutSession({ routes: [{}] }), {
        currentSnapshotId: savedSnapshot,
      });
      const ephemeral = sandbox(timedOutSession(), {
        persistent: false,
        currentSnapshotId: savedSnapshot,
      });
      for (const before of [noSnapshot, manual, published, ephemeral]) {
        const { calls, get, signal } = provider(before);
        assert.notEqual(
          (await prepareDiscoveryBatchSession(get, signal)).state,
          "ready",
        );
        assert.deepEqual(calls, [false]);
      }
    });

    await t.test("refuses a viewer that appeared during the resume", async () => {
      const published = session({
        sessionId: "session_reconfigured_fixture",
        sourceSnapshotId: savedSnapshot,
        routes: [{}],
      });
      const { calls, get, signal } = provider(
        sandbox(timedOutSession(), { currentSnapshotId: savedSnapshot }),
        sandbox(published),
      );
      assert.deepEqual(await prepareDiscoveryBatchSession(get, signal), {
        state: "unavailable",
      });
      assert.deepEqual(calls, [false, true]);
    });

    await t.test("rejects resume without a new session using the selected snapshot", async () => {
      for (const restored of [
        session({
          sessionId: "session_wrong_snapshot_fixture",
          sourceSnapshotId: "snap_other_fixture",
        }),
        session({ sessionId: "session_no_snapshot_fixture" }),
        session({ sourceSnapshotId: savedSnapshot }),
      ]) {
        const { calls, get, signal } = provider(
          sandbox(timedOutSession(), { currentSnapshotId: savedSnapshot }),
          sandbox(restored),
        );
        assert.deepEqual(await prepareDiscoveryBatchSession(get, signal), {
          state: "unavailable",
        });
        assert.deepEqual(calls, [false, true]);
      }
    });

    await t.test("a timeout in progress defers but an early manual stop is unavailable", async () => {
      const shuttingDown = timedOutSession({
        status: "snapshotting",
        stopReason: undefined,
      });
      const earlyStop = session({
        status: "stopping",
        requestedStopAt: new Date(),
      });
      for (const [value, state] of [
        [shuttingDown, "rollover"],
        [earlyStop, "unavailable"],
      ]) {
        const { calls, get, signal } = provider(sandbox(value));
        assert.deepEqual(await prepareDiscoveryBatchSession(get, signal), {
          state,
        });
        assert.deepEqual(calls, [false]);
      }
    });

    await t.test("only the SDK's stopping and snapshotting errors defer a confirmed restore", async () => {
      for (const [code, status, defers] of [
        ["sandbox_stopping", 422, true],
        ["sandbox_snapshotting", 422, true],
        ["forbidden", 403, false],
      ]) {
        const signal = new AbortController().signal;
        const calls = [];
        const error = new APIError(new Response(null, { status }), {
          json: { error: { code } },
        });
        const get = async (resume, passedSignal) => {
          assert.equal(passedSignal, signal);
          calls.push(resume);
          if (resume) throw error;
          return sandbox(timedOutSession(), { currentSnapshotId: savedSnapshot });
        };
        const operation = prepareDiscoveryBatchSession(get, signal);
        if (defers) {
          assert.deepEqual(await operation, { state: "rollover" });
        } else {
          await assert.rejects(operation, (actual) => actual === error);
        }
        assert.deepEqual(calls, [false, true]);
      }
    });

    await t.test("an offline worker cannot adopt an arbitrary running session", async () => {
      const { calls, get, signal } = provider(sandbox(session()));
      assert.deepEqual(await prepareDiscoveryBatchSession(get, signal, true), {
        state: "unavailable",
      });
      assert.deepEqual(calls, [false]);
    });

    await t.test("only the same expiring session classifies an interrupted operation as rollover", async () => {
      const timedOut = sandbox(timedOutSession(), {
        currentSnapshotId: savedSnapshot,
      });
      const deadlineReached = sandbox(
        timedOutSession({ status: "running", stopReason: undefined }),
      );
      const differentSession = sandbox(
        timedOutSession({ sessionId: "another_session_fixture" }),
        { currentSnapshotId: savedSnapshot },
      );
      const manualStop = sandbox(timedOutSession({ stopReason: "user" }), {
        currentSnapshotId: savedSnapshot,
      });
      for (const [before, shouldRollover] of [
        [timedOut, true],
        [deadlineReached, true],
        [differentSession, false],
        [manualStop, false],
        [sandbox(session()), false],
      ]) {
        const { calls, get, signal } = provider(before);
        assert.equal(
          await didDiscoveryBatchSessionRollover(get, signal, "session_fixture"),
          shouldRollover,
        );
        assert.deepEqual(calls, [false]);
      }
    });
  } finally {
    await vite.close();
  }
});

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

function provider(before, after, readinessReads = []) {
  const calls = [];
  const signal = new AbortController().signal;
  let readIndex = 0;
  return {
    calls,
    signal,
    async get(resume, passedSignal) {
      assert.equal(passedSignal, signal);
      calls.push(resume);
      assert.ok(resume ? after : before, "unexpected session resume");
      if (!resume && calls.includes(true)) {
        return readinessReads.length
          ? readinessReads[Math.min(readIndex++, readinessReads.length - 1)]
          : after;
      }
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
        assert.deepEqual(calls, [false, true, false]);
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

    await t.test("ignores a bootstrap route only when an independent read confirms the resumed VM is private", async () => {
      const details = {
        sessionId: "session_restored_fixture",
        sourceSnapshotId: savedSnapshot,
      };
      const restored = session(details);
      const { calls, get, signal } = provider(
        sandbox(timedOutSession(), { currentSnapshotId: savedSnapshot }),
        sandbox(session({ ...details, routes: [{ port: 8080 }] })),
        [sandbox(restored)],
      );
      assert.deepEqual(
        await prepareDiscoveryBatchSession(get, signal, false, {
          wait: async () => {},
        }),
        { state: "ready", session: restored },
      );
      assert.deepEqual(calls, [false, true, false]);
    });

    await t.test("refuses a viewer confirmed by an independent read after resume", async () => {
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
      assert.deepEqual(calls, [false, true, false]);
    });

    await t.test("rejects a restored session with a mismatched snapshot", async () => {
      const restored = session({
        sessionId: "session_wrong_snapshot_fixture",
        sourceSnapshotId: "snap_other_fixture",
      });
      const { calls, get, signal } = provider(
        sandbox(timedOutSession(), { currentSnapshotId: savedSnapshot }),
        sandbox(restored),
      );
      assert.deepEqual(await prepareDiscoveryBatchSession(get, signal), {
        state: "unavailable",
      });
      assert.deepEqual(calls, [false, true, false]);
    });

    await t.test("never uses the old session even if metadata still points to it after resume", async () => {
      const old = sandbox(timedOutSession(), {
        currentSnapshotId: savedSnapshot,
      });
      const { calls, get, signal } = provider(old, old);
      assert.deepEqual(
        await prepareDiscoveryBatchSession(get, signal, false, {
          wait: async () => {},
        }),
        { state: "rollover" },
      );
      assert.deepEqual(calls.slice(0, 2), [false, true]);
      assert.ok(calls.length > 2 && calls.length < 20);
      assert.ok(calls.slice(2).every((resume) => !resume));
    });

    await t.test("waits for the same restore to report ready and confirm its snapshot", async () => {
      const initial = sandbox(timedOutSession(), {
        currentSnapshotId: savedSnapshot,
      });
      const details = {
        sessionId: "session_booting_fixture",
        sourceSnapshotId: savedSnapshot,
      };
      const restored = session(details);
      for (const firstRead of [
        session({ ...details, status: "pending" }),
        session({ ...details, sourceSnapshotId: undefined }),
      ]) {
        const { calls, get, signal } = provider(initial, sandbox(firstRead), [
          sandbox(firstRead),
          sandbox(restored),
        ]);
        const waits = [];
        assert.deepEqual(
          await prepareDiscoveryBatchSession(get, signal, false, {
            wait: async (passedSignal) => waits.push(passedSignal),
          }),
          { state: "ready", session: restored },
        );
        assert.deepEqual(waits, [signal]);
        assert.deepEqual(calls, [false, true, false, false]);
      }
    });

    await t.test("bounds the readiness checks and defers instead of marking offline", async () => {
      const initial = sandbox(timedOutSession(), {
        currentSnapshotId: savedSnapshot,
      });
      const pending = sandbox(
        session({
          sessionId: "session_still_booting_fixture",
          status: "pending",
        }),
      );
      const { calls, get, signal } = provider(initial, pending, [pending]);
      assert.deepEqual(
        await prepareDiscoveryBatchSession(get, signal, true, {
          wait: async () => {},
        }),
        { state: "rollover" },
      );
      assert.deepEqual(calls.slice(0, 2), [false, true]);
      assert.ok(calls.length > 2 && calls.length < 20);
      assert.ok(calls.slice(2).every((resume) => !resume));
    });

    await t.test("fails closed when a readiness check shows new public ports or the wrong snapshot", async () => {
      const details = {
        sessionId: "session_booting_fixture",
        sourceSnapshotId: savedSnapshot,
      };
      const initial = sandbox(timedOutSession(), {
        currentSnapshotId: savedSnapshot,
      });
      const pending = sandbox(session({ ...details, status: "pending" }));
      for (const invalid of [
        session({ ...details, routes: [{}] }),
        session({ ...details, sourceSnapshotId: "snap_other_fixture" }),
      ]) {
        const { calls, get, signal } = provider(initial, pending, [
          sandbox(invalid),
        ]);
        assert.deepEqual(
          await prepareDiscoveryBatchSession(get, signal, false, {
            wait: async () => {},
          }),
          { state: "unavailable" },
        );
        assert.deepEqual(calls, [false, true, false]);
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

    await t.test("an offline worker can reattach only after the opted-in timeout verifier approves", async () => {
      const running = session({ sourceSnapshotId: savedSnapshot });
      const current = sandbox(running, { currentSnapshotId: savedSnapshot });
      for (const verified of [false, true]) {
        const { calls, signal, get } = provider(current);
        const verificationCalls = [];
        assert.deepEqual(
          await prepareDiscoveryBatchSession(get, signal, true, {
            verifyOfflineSession: async (...args) => {
              verificationCalls.push(args);
              return verified;
            },
          }),
          verified
            ? { state: "ready", session: running }
            : { state: "unavailable" },
        );
        assert.deepEqual(verificationCalls, [[current, running, signal]]);
        assert.deepEqual(calls, [false]);
      }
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

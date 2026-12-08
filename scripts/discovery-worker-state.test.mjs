import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServer } from "vite";

test("the discovery worker shares one expiring lease and resumes only after a probe", async () => {
  for (const key of [
    "DATABASE_URL",
    "SUPABASE_DB_URL",
    "POSTGRES_URL",
    "POSTGRES_PRISMA_URL",
    "IG_DISCOVERY_ACCESS_TOKEN",
    "IG_DISCOVERY_ACCOUNT_ID",
  ]) {
    delete process.env[key];
  }
  const key = "test-worker";
  process.env.IG_DISCOVERY_BROWSER_ENABLED = "true";
  process.env.IG_DISCOVERY_SANDBOX_NAME = key;
  process.env.IG_DISCOVERY_VIEWER_HANDLE = "worker_viewer";
  const server = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    envDir: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    resolve: {
      alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) },
    },
    ssr: { noExternal: ["@vercel/sandbox"] },
    server: { middlewareMode: true, ws: false, watch: null },
    plugins: [
      {
        name: "discovery-worker-test-sdk",
        enforce: "pre",
        resolveId(path) {
          if (path === "virtual:lens-discovery-worker")
            return "\0discovery-worker-test-files";
          if (path === "@vercel/sandbox") return "\0discovery-worker-test-sdk";
          return null;
        },
        load(path) {
          if (path === "\0discovery-worker-test-files")
            return "export default [];";
          if (path === "\0discovery-worker-test-sdk")
            return `export const Sandbox = {
          get: async (options) => {
            if (globalThis.__testDiscoveryWorkerSandbox)
              return globalThis.__testDiscoveryWorkerSandbox(options);
            const { name } = options;
            const now = new Date();
            const session = {
              sessionId: name, status: "running", timeout: 600_000,
              startedAt: now, createdAt: now, routes: [], writeFiles: async () => {},
              runCommand: (options) => globalThis.__testDiscoveryWorkerCommand(options, name),
            };
            return { persistent: true, ...session, currentSession: () => session };
          },
        };
        export const Snapshot = {
          get: (options) => globalThis.__testDiscoveryWorkerSnapshot(options),
        };`;
          return null;
        },
      },
    ],
  });
  let db;
  try {
    const { dbSource, getSql, getPglite } =
      await server.ssrLoadModule("/src/lib/db.ts");
    assert.equal(dbSource, "pglite");
    db = await getPglite();
    const sql = await getSql();
    const {
      acquireDiscoveryWorker,
      finishDiscoveryWorker,
      getDiscoveryWorkerSnapshot,
      releaseDiscoveryWorker,
    } = await server.ssrLoadModule(
      "/src/lib/instagram/discovery-worker-state.server.ts",
    );
    const snapshot = () => getDiscoveryWorkerSnapshot(key);
    const acquire = (id, job = "lookup", recoverExpiredBatch = false) =>
      acquireDiscoveryWorker(key, id, job, false, recoverExpiredBatch);
    const finish = (id, state, options = {}) =>
      finishDiscoveryWorker(key, id, {
        state,
        durationMs: 100,
        recordSuccess: false,
        ...options,
      });
    const expireGap = () =>
      sql`update hypeup_discovery_worker set next_start_at = now() - interval '1 second' where worker_key = ${key}`;

    assert.deepEqual(await snapshot(), {
      state: "waiting",
      lastCheckedAt: null,
      lastSuccessAt: null,
      lastDurationMs: null,
    });
    assert.equal(await acquire("no-probe"), "blocked");
    assert.equal(await acquire("no-worker-recovery", "lookup", true), "blocked");
    assert.equal(await acquire("initial-probe", "probe"), "acquired");
    assert.equal(await acquire("other-probe", "probe"), "busy");
    assert.equal((await snapshot()).state, "searching");
    await finish("initial-probe", "ready");
    const checked = await snapshot();
    assert.equal(checked.state, "ready");
    assert.equal(checked.lastSuccessAt, null);
    assert.equal(checked.lastDurationMs, 100);
    assert.ok(Number.isFinite(Date.parse(checked.lastCheckedAt)));
    assert.equal(await acquire("spaced-lookup"), "busy");
    await expireGap();

    // Expire the blocker after the real lease write has already returned
    // nothing but before the fallback read. This is a clock-boundary race,
    // not a lost browser connection, even when the row now looks available.
    for (const blocker of ["spacing", "lease"]) {
      const caller = `lookup-at-${blocker}-boundary`;
      const sqlQuery = sql.query;
      let crossed = false;
      if (blocker === "spacing") {
        await sql`update hypeup_discovery_worker
          set next_start_at = now() + interval '10 minutes'
          where worker_key = ${key}`;
      } else {
        assert.equal(await acquire("clock-boundary-holder"), "acquired");
      }
      try {
        sql.query = async (statement, values) => {
          const result = await sqlQuery(statement, values);
          if (values?.[1] === caller && !crossed) {
            assert.deepEqual(result, []);
            crossed = true;
            if (blocker === "spacing") {
              await expireGap();
            } else {
              await sql`update hypeup_discovery_worker
                set lease_expires_at = now() - interval '1 second'
                where worker_key = ${key} and lease_id = 'clock-boundary-holder'`;
            }
          }
          return result;
        };
        assert.equal(await acquire(caller), "busy", blocker);
        assert.equal(crossed, true, blocker);
      } finally {
        sql.query = sqlQuery;
      }
      assert.equal(await acquire(`next-after-${blocker}`), "acquired");
      await releaseDiscoveryWorker(key, `next-after-${blocker}`);
    }

    const ids = ["lookup-a", "lookup-b", "lookup-c"];
    const attempts = await Promise.all(ids.map((id) => acquire(id)));
    assert.deepEqual(attempts.toSorted(), ["acquired", "busy", "busy"]);
    const winner = ids[attempts.indexOf("acquired")];
    await finish("wrong-owner", "offline");
    assert.equal((await snapshot()).state, "searching");
    await finish(winner, "ready", { recordSuccess: true });
    const lastSuccessAt = (await snapshot()).lastSuccessAt;
    assert.ok(Number.isFinite(Date.parse(lastSuccessAt)));

    for (const failedState of [
      "needs_login",
      "account_not_eligible",
      "offline",
      "restricted",
    ]) {
      assert.equal(await acquire("health-check", "probe"), "acquired");
      await finish("health-check", failedState, { cooldownMs: 360_000 });
      const unhealthy = await snapshot();
      assert.equal(unhealthy.state, failedState);
      assert.equal(await acquire("blocked-lookup"), "blocked");
      if (failedState === "offline") {
        assert.equal(await acquire("early-timeout-recovery", "lookup", true), "busy");
        await expireGap();
        assert.equal(await acquire("regular-offline-lookup"), "blocked");
        assert.equal(await acquire("timeout-recovery", "lookup", true), "offline_recovery");
        await releaseDiscoveryWorker(key, "different-owner");
        assert.equal((await snapshot()).state, "searching");
        assert.equal(await acquire("parallel-timeout-recovery", "following", true), "busy");
        const [recoveryLease] =
          await sql`select next_start_at, state from hypeup_discovery_worker where worker_key = ${key}`;
        assert.equal(recoveryLease.state, "offline");
        await releaseDiscoveryWorker(key, "timeout-recovery");
        assert.deepEqual(await snapshot(), unhealthy);
        const [released] =
          await sql`select lease_id, next_start_at from hypeup_discovery_worker where worker_key = ${key}`;
        assert.equal(released.lease_id, null);
        assert.deepEqual(released.next_start_at, recoveryLease.next_start_at);
        assert.equal(await acquire("regular-offline-lookup-after-release"), "blocked");
      } else {
        assert.equal(await acquire("non-offline-recovery", "lookup", true), "blocked");
      }
      if (failedState === "restricted") {
        assert.equal(await acquire("early-probe", "probe"), "blocked");
        const [cooldown] =
          await sql`select next_start_at > now() + interval '5 minutes' as honors_larger_delay
          from hypeup_discovery_worker where worker_key = ${key}`;
        assert.equal(cooldown.honors_larger_delay, true);
        await expireGap();
        assert.equal(await acquire("expired-cooldown-lookup"), "blocked");
        assert.equal(await acquire("expired-cooldown-recovery", "following", true), "blocked");
      }
      assert.equal(await acquire("recovery-probe", "probe"), "acquired");
      await finish("recovery-probe", "ready");
      assert.equal((await snapshot()).state, "ready");
      assert.equal((await snapshot()).lastSuccessAt, lastSuccessAt);
    }

    assert.equal(await acquire("expired-probe", "probe"), "acquired");
    const [lease] =
      await sql`select extract(epoch from lease_expires_at - now())::int as remaining
      from hypeup_discovery_worker where worker_key = ${key}`;
    assert.ok(lease.remaining >= 64 && lease.remaining <= 65);
    await sql`update hypeup_discovery_worker set lease_expires_at = now() - interval '1 second' where worker_key = ${key}`;
    await finish("expired-probe", "offline");
    assert.equal((await snapshot()).state, "ready");
    assert.equal(await acquire("replacement", "probe"), "acquired");
    await finish("expired-probe", "offline");
    assert.equal((await snapshot()).state, "searching");
    await finish("replacement", "ready");

    const {
      runSignedInDiscovery,
      runBatchDiscoveryBrowser,
      runBatchDiscoveryBrowserPreview,
      getBatchDiscoveryBrowserStatus,
    } = await server.ssrLoadModule(
      "/src/lib/instagram/discovery-sandbox.server.ts",
    );
    const { discoverInstagram } = await server.ssrLoadModule(
      "/src/lib/instagram/discovery.server.ts",
    );
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const commands = [];
    globalThis.__testDiscoveryWorkerCommand = async ({ args }) => {
      const target = args[5];
      assert.equal(args[6], "stream");
      commands.push(target);
      entered.resolve();
      await resume.promise;
      return {
        exitCode: 0,
        stdout: async () =>
          JSON.stringify({ state: "ready", outcome: "unavailable" }),
      };
    };
    // Seed a fresh, exactly bounded ready gap so module loading above cannot use it up.
    assert.equal(await acquire("gap-probe", "probe"), "acquired");
    await finish("gap-probe", "ready");
    assert.equal((await discoverInstagram("gap_target")).reason, "busy");
    assert.deepEqual(commands, []);
    await expireGap();
    const externalLookup = runSignedInDiscovery(
      "lookup",
      "external_target",
      () => {},
    );
    await entered.promise;
    try {
      // Simulates another server instance holding the shared worker lease for a
      // different handle, with no local pending-work entry for that first lookup.
      assert.equal((await discoverInstagram("second_target")).reason, "busy");
      assert.deepEqual(commands, ["external_target"]);
      const [streamingLease] =
        await sql`select extract(epoch from lease_expires_at - now())::int as remaining
        from hypeup_discovery_worker where worker_key = ${key}`;
      assert.ok(
        streamingLease.remaining > 100 && streamingLease.remaining <= 110,
      );
    } finally {
      resume.resolve();
    }
    assert.deepEqual(await externalLookup, {
      state: "ready",
      outcome: "unavailable",
    });
    assert.equal(await acquire("restriction-probe", "probe"), "acquired");
    await finish("restriction-probe", "restricted");
    const blocked = await discoverInstagram("restricted_target");
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, "restricted");
    await expireGap();
    assert.equal(await acquire("login-probe", "probe"), "acquired");
    await finish("login-probe", "needs_login");
    const signedOut = await discoverInstagram("blocked_target");
    assert.equal(signedOut.ok, false);
    assert.equal(signedOut.reason, undefined);
    assert.deepEqual(commands, ["external_target"]);

    const batchKey = "test-batch-worker";
    process.env.IG_DISCOVERY_BATCH_SANDBOX_NAME = key;
    process.env.IG_DISCOVERY_BATCH_VIEWER_HANDLE = "batch_viewer";
    assert.equal(
      (await getBatchDiscoveryBrowserStatus()).state,
      "unconfigured",
    );
    assert.equal(await runBatchDiscoveryBrowser("probe"), null);
    process.env.IG_DISCOVERY_BATCH_SANDBOX_NAME = batchKey;
    process.env.IG_DISCOVERY_BATCH_VIEWER_HANDLE = "@WORKER_VIEWER";
    assert.equal(
      (await getBatchDiscoveryBrowserStatus()).state,
      "unconfigured",
    );
    process.env.IG_DISCOVERY_BATCH_VIEWER_HANDLE = "batch_viewer";
    assert.equal((await getBatchDiscoveryBrowserStatus()).state, "waiting");
    assert.equal(
      await runBatchDiscoveryBrowser("following", "source_fixture"),
      null,
    );
    assert.equal(
      await runBatchDiscoveryBrowser("lookup", "@BATCH_VIEWER"),
      null,
    );
    const batchCommands = [];
    const batchStarted = Promise.withResolvers();
    const finishBatch = Promise.withResolvers();
    const followed = {
      state: "ready",
      outcome: "following",
      following: { handles: ["example_a"], total: 3, complete: false },
    };
    const reply = (payload) => ({
      exitCode: 0,
      stdout: async () => JSON.stringify(payload),
    });
    globalThis.__testDiscoveryWorkerCommand = async (
      { args, timeoutMs },
      name,
    ) => {
      batchCommands.push({
        name,
        operation: args[3],
        viewer: args[4],
        target: args[5],
        mode: args[6],
      });
      if (args[3] === "probe") return reply({ state: "ready" });
      if (args[3] === "following") {
        assert.ok(timeoutMs > 70_000 && timeoutMs <= 88_000);
        batchStarted.resolve();
        await finishBatch.promise;
        return reply(followed);
      }
      if (args[5] === "below_minimum")
        return reply({
          state: "ready",
          outcome: "below_follower_minimum",
          followers: 4_999,
        });
      if (args[5] === "unverified")
        return reply({ state: "ready", outcome: "followers_unverified" });
      return reply({ state: "restricted", retryAfterMs: 400_000 });
    };
    assert.deepEqual(await runBatchDiscoveryBrowser("probe"), {
      state: "ready",
    });
    assert.equal((await getBatchDiscoveryBrowserStatus()).lastSuccessAt, null);
    const batchGapExpired = () =>
      sql`update hypeup_discovery_worker set next_start_at = now() - interval '1 second' where worker_key = ${batchKey}`;
    await batchGapExpired();
    const working = runBatchDiscoveryBrowser("following", "@SOURCE_FIXTURE");
    await batchStarted.promise;
    try {
      const [followingLease] =
        await sql`select extract(epoch from lease_expires_at - now())::int as remaining
        from hypeup_discovery_worker where worker_key = ${batchKey}`;
      assert.ok(
        followingLease.remaining > 95 && followingLease.remaining <= 110,
      );
      assert.deepEqual(
        await runBatchDiscoveryBrowser("lookup", "other_target"),
        { state: "busy" },
      );
      assert.equal((await snapshot()).state, "needs_login");
      assert.equal((await getBatchDiscoveryBrowserStatus()).state, "searching");
    } finally {
      finishBatch.resolve();
    }
    assert.deepEqual(await working, followed);
    const lastScanned = (await getBatchDiscoveryBrowserStatus()).lastSuccessAt;
    assert.ok(lastScanned);
    await batchGapExpired();
    assert.deepEqual(
      await runBatchDiscoveryBrowser("lookup", "below_minimum"),
      {
        state: "ready",
        outcome: "below_follower_minimum",
        followers: 4_999,
      },
    );
    await batchGapExpired();
    assert.deepEqual(await runBatchDiscoveryBrowser("lookup", "unverified"), {
      state: "ready",
      outcome: "followers_unverified",
    });
    assert.equal(
      (await getBatchDiscoveryBrowserStatus()).lastSuccessAt,
      lastScanned,
    );
    await batchGapExpired();
    assert.equal(
      (await runBatchDiscoveryBrowser("lookup", "other_target")).state,
      "restricted",
    );
    assert.deepEqual(
      await runBatchDiscoveryBrowser("following", "source_fixture"),
      { state: "restricted" },
    );
    assert.deepEqual(batchCommands, [
      {
        name: batchKey,
        operation: "probe",
        viewer: "batch_viewer",
        target: "",
        mode: undefined,
      },
      {
        name: batchKey,
        operation: "following",
        viewer: "batch_viewer",
        target: "source_fixture",
        mode: undefined,
      },
      {
        name: batchKey,
        operation: "lookup",
        viewer: "batch_viewer",
        target: "below_minimum",
        mode: "batch",
      },
      {
        name: batchKey,
        operation: "lookup",
        viewer: "batch_viewer",
        target: "unverified",
        mode: "batch",
      },
      {
        name: batchKey,
        operation: "lookup",
        viewer: "batch_viewer",
        target: "other_target",
        mode: "batch",
      },
    ]);
    assert.equal((await snapshot()).state, "needs_login");

    const beforePreview = await getBatchDiscoveryBrowserStatus();
    assert.deepEqual(await runBatchDiscoveryBrowserPreview(), {
      state: "restricted",
      outcome: "browser_preview",
      image: null,
    });
    assert.deepEqual(await getBatchDiscoveryBrowserStatus(), beforePreview);
    await batchGapExpired();
    const image = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]).toString(
      "base64",
    );
    const captured = { state: "ready", outcome: "browser_preview", image };
    let previewCommands = 0;
    globalThis.__testDiscoveryWorkerCommand = async ({ args }, name) => {
      previewCommands++;
      assert.equal(name, batchKey);
      assert.deepEqual(args.slice(3), ["inspect", "batch_viewer", "", "batch"]);
      assert.equal((await getBatchDiscoveryBrowserStatus()).state, "searching");
      return reply(captured);
    };
    await sql`insert into hypeup_discovery_roster_run (id, state) values ('preview-race', 'running')`;
    await runBatchDiscoveryBrowserPreview();
    assert.equal(previewCommands, 0);
    await sql`update hypeup_discovery_roster_run set state = 'paused' where id = 'preview-race'`;
    assert.deepEqual(await runBatchDiscoveryBrowserPreview(), captured);
    assert.equal(previewCommands, 1);
    assert.deepEqual(await getBatchDiscoveryBrowserStatus(), beforePreview);

    async function recordBatchHealth(id, state) {
      assert.equal(await acquireDiscoveryWorker(batchKey, id, "probe"), "acquired");
      await finishDiscoveryWorker(batchKey, id, {
        state,
        durationMs: 100,
        recordSuccess: false,
      });
    }
    await recordBatchHealth("offline-before-rollover", "offline");
    await batchGapExpired();
    const offline = await getBatchDiscoveryBrowserStatus();
    assert.equal(offline.state, "offline");

    const savedSnapshot = "test-persistent-snapshot";
    const restoredResult = {
      state: "ready",
      outcome: "found",
      result: {
        source: "browser",
        username: "restored_target",
        avatarUrl: null,
        followers: 5_500,
        following: 20,
        mediaCount: 1,
        items: [],
        reelsUnavailable: false,
        coverage: "partial",
      },
    };
    const rollover = [];
    let rolloverSignal;
    let reopened = false;
    let previousStopReason = "timeout";
    let previousRequestedStopAt;
    let sourceSessionId = "expired-batch-session";
    globalThis.__testDiscoveryWorkerSnapshot = async ({ snapshotId, signal }) => {
      assert.equal(snapshotId, savedSnapshot);
      assert.equal(signal, rolloverSignal);
      rollover.push("snapshot-proof");
      return { status: "created", sourceSessionId };
    };
    globalThis.__testDiscoveryWorkerSandbox = async ({ name, resume, signal }) => {
      assert.equal(name, batchKey);
      rollover.push(resume ? "resume" : reopened ? "verify-private" : "inspect");
      if (rolloverSignal) assert.equal(signal, rolloverSignal);
      rolloverSignal = signal;
      if (resume) {
        assert.equal(reopened, false, "the job may only request one resume");
        reopened = true;
      }
      const isFresh = reopened;
      const startedAt = new Date(Date.now() - (isFresh ? 100 : 660_000));
      const session = {
        sessionId: isFresh ? "fresh-batch-session" : "expired-batch-session",
        status: isFresh ? "running" : "stopped",
        stopReason: isFresh ? undefined : "timeout",
        sourceSnapshotId: isFresh ? savedSnapshot : undefined,
        timeout: 600_000,
        startedAt,
        createdAt: startedAt,
        routes: resume ? [{ port: 31337 }] : [],
        writeFiles: async (files, options) => {
          assert.ok(isFresh);
          assert.equal(resume, false, "the upload must use the independently verified session");
          assert.equal(options.signal, rolloverSignal);
          assert.deepEqual(files, []);
          rollover.push("fixed-session-write");
        },
        runCommand: async (options) => {
          assert.ok(isFresh);
          assert.equal(resume, false, "the command must use the independently verified session");
          assert.equal(options.signal, rolloverSignal);
          assert.deepEqual(options.args.slice(3), ["lookup", "batch_viewer", "restored_target", "batch"]);
          assert.equal((await getBatchDiscoveryBrowserStatus()).state, "searching");
          rollover.push("fixed-session-command");
          return reply(restoredResult);
        },
      };
      return {
        persistent: true,
        currentSnapshotId: savedSnapshot,
        currentSession: () => session,
        async listSessions(options) {
          assert.ok(isFresh);
          assert.equal(resume, false);
          assert.deepEqual(options, {
            limit: 2,
            sortOrder: "desc",
            signal: rolloverSignal,
          });
          rollover.push("session-history");
          return {
            sessions: [
              { id: "fresh-batch-session", status: "running" },
              {
                id: "expired-batch-session",
                status: "stopped",
                stopReason: previousStopReason,
                requestedStopAt: previousRequestedStopAt,
              },
            ],
          };
        },
        writeFiles: async () => assert.fail("the sandbox can silently move sessions"),
        runCommand: async () => assert.fail("the sandbox can silently move sessions"),
      };
    };
    assert.deepEqual(await runBatchDiscoveryBrowser("lookup", "restored_target"), restoredResult);
    assert.deepEqual(rollover, ["inspect", "resume", "verify-private", "fixed-session-write", "fixed-session-command"]);
    const restoredWorker = await getBatchDiscoveryBrowserStatus();
    assert.equal(restoredWorker.state, "ready");
    assert.ok(Date.parse(restoredWorker.lastSuccessAt) > Date.parse(offline.lastSuccessAt));
    for (const state of ["needs_login", "restricted"]) {
      await recordBatchHealth(`health-${state}`, state);
      assert.deepEqual(await runBatchDiscoveryBrowser("lookup", "still_blocked"), { state });
    }
    assert.equal(rollover.length, 5);

    for (const proof of [
      { label: "prior timeout", reason: "timeout", accepts: true },
      { label: "manual stop", reason: "user", accepts: false },
      {
        label: "requested stop",
        reason: "timeout",
        requestedStopAt: Date.now(),
        accepts: false,
      },
      {
        label: "mismatched snapshot source",
        reason: "timeout",
        source: "other-session",
        accepts: false,
      },
    ]) {
      await batchGapExpired();
      await recordBatchHealth("offline-with-open-session-" + proof.label, "offline");
      await batchGapExpired();
      const beforeReattach = await getBatchDiscoveryBrowserStatus();
      rollover.length = 0;
      rolloverSignal = undefined;
      previousStopReason = proof.reason;
      previousRequestedStopAt = proof.requestedStopAt;
      sourceSessionId = proof.source ?? "expired-batch-session";
      assert.deepEqual(
        await runBatchDiscoveryBrowser("lookup", "restored_target"),
        proof.accepts ? restoredResult : { state: "offline" },
        proof.label,
      );
      assert.deepEqual(
        rollover,
        [
          "verify-private",
          "snapshot-proof",
          "session-history",
          ...(proof.accepts ? ["fixed-session-write", "fixed-session-command"] : []),
        ],
        proof.label,
      );
      const afterReattach = await getBatchDiscoveryBrowserStatus();
      assert.equal(afterReattach.state, proof.accepts ? "ready" : "offline", proof.label);
      if (!proof.accepts) {
        assert.equal(afterReattach.lastSuccessAt, beforeReattach.lastSuccessAt, proof.label);
      }
    }

    await db.transaction(async (tx) => {
      await tx.exec(
        "create role discovery_public_reader; grant select on hypeup_discovery_worker to discovery_public_reader; set local role discovery_public_reader",
      );
      assert.deepEqual(
        (await tx.query("select worker_key from hypeup_discovery_worker")).rows,
        [],
      );
    });
  } finally {
    delete globalThis.__testDiscoveryWorkerCommand;
    delete globalThis.__testDiscoveryWorkerSandbox;
    delete globalThis.__testDiscoveryWorkerSnapshot;
    await Promise.all([server.close(), db?.close()]);
  }
});

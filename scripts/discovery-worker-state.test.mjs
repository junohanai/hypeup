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
  ]) {
    delete process.env[key];
  }
  const server = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    envDir: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    resolve: {
      alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) },
    },
    server: { middlewareMode: true, ws: false, watch: null },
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
    } = await server.ssrLoadModule(
      "/src/lib/instagram/discovery-worker-state.server.ts",
    );
    const key = "test-worker";
    const snapshot = () => getDiscoveryWorkerSnapshot(key);
    const acquire = (id, job = "lookup") =>
      acquireDiscoveryWorker(key, id, job);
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
      assert.equal((await snapshot()).state, failedState);
      assert.equal(await acquire("blocked-lookup"), "blocked");
      if (failedState === "restricted") {
        assert.equal(await acquire("early-probe", "probe"), "blocked");
        const [cooldown] =
          await sql`select next_start_at > now() + interval '5 minutes' as honors_larger_delay
          from hypeup_discovery_worker where worker_key = ${key}`;
        assert.equal(cooldown.honors_larger_delay, true);
        await expireGap();
        assert.equal(await acquire("expired-cooldown-lookup"), "blocked");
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
    await Promise.all([server.close(), db?.close()]);
  }
});

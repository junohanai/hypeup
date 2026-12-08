import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { createServer } from "vite";

test("the roster migration removes inherited public-schema grants from client roles", async () => {
  const db = new PGlite();
  try {
    await db.exec(`create role anon;
      create role authenticated;
      alter default privileges in schema public grant all on tables to anon, authenticated;
      alter default privileges in schema public grant all on sequences to anon, authenticated;`);
    await db.exec(
      await readFile(
        new URL("../migrations/0015_discovery_batch.sql", import.meta.url),
        "utf8",
      ),
    );
    const { rows } = await db.query(`
      select relname, relrowsecurity,
        has_table_privilege('anon', oid, 'select,insert,update,delete') as anon_access,
        has_table_privilege('authenticated', oid, 'select,insert,update,delete') as authenticated_access
      from pg_class where starts_with(relname, 'hypeup_discovery_roster_') and relkind = 'r'`);
    assert.equal(rows.length, 5);
    assert.ok(
      rows.every(
        (row) =>
          row.relrowsecurity && !row.anon_access && !row.authenticated_access,
      ),
    );
    const { rows: sequences } = await db.query(`select
      has_sequence_privilege('anon', 'hypeup_discovery_roster_job_id_seq', 'usage,select,update') as anon_access,
      has_sequence_privilege('authenticated', 'hypeup_discovery_roster_job_id_seq', 'usage,select,update') as authenticated_access`);
    assert.deepEqual(sequences, [
      { anon_access: false, authenticated_access: false },
    ]);
  } finally {
    await db.close();
  }
});

test("the discovery roster fences leases, deduplicates sources, and protects its metrics catalog", async () => {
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
      claimDiscoveryRosterTask: claim,
      controlDiscoveryRosterRun: control,
      finishDiscoveryRosterTask: finish,
      getDiscoveryRosterState: status,
      getFreshDiscoveryRosterMetrics: cached,
      consumeDiscoveryRosterWakeTicket: useWake,
      listDiscoveryRosterAccounts: list,
    } = await server.ssrLoadModule(
      "/src/lib/instagram/discovery-roster.server.ts",
    );
    const {
      claimDiscoveryAnalysis: claimPublic,
      readDiscoveryAnalysis: readPublic,
      releaseDiscoveryAnalysis: releasePublic,
      saveDiscoveryAnalysis: savePublic,
      listRecentDiscoveryCreators: publicGallery,
    } = await server.ssrLoadModule(
      "/src/lib/instagram/discovery-cache.server.ts",
    );
    await db.exec("create role roster_test_client");
    const [security] = await sql`
      select count(*) as protected_tables from pg_class
      where starts_with(relname, 'hypeup_discovery_roster_') and relkind = 'r'
        and relrowsecurity and not has_table_privilege('roster_test_client', oid, 'select')
    `;
    assert.equal(security.protected_tables, 6);

    const page = (options = {}) =>
      list({
        query: "",
        page: 1,
        sort: "username",
        direction: "asc",
        ...options,
      });
    assert.deepEqual(await status(), { run: null, lastTickAt: null });
    assert.equal(await claim(false), null);
    assert.ok((await status()).lastTickAt);
    assert.deepEqual(await page(), {
      rows: [],
      total: 0,
      page: 1,
      pageSize: 25,
    });

    await Promise.all(Array.from({ length: 5 }, () => control("start")));
    const initial = (await status()).run;
    assert.equal(initial.state, "running");
    assert.deepEqual(
      initial.sources.map(({ username }) => username),
      ["hseoww", "navi_gate_", "hxe_rini"],
    );
    assert.equal(await claim(false), null);
    const [wake] =
      await sql`select public.reserve_hypeup_discovery_roster_wake() as ticket`;
    assert.match(wake.ticket, /^[0-9a-f-]{36}$/);
    assert.deepEqual(
      (
        await Promise.all([useWake(wake.ticket), useWake(wake.ticket)])
      ).toSorted(),
      [false, true],
    );
    assert.equal((await status()).run.current, null);
    assert.equal(await claim(false, "backup"), null);
    const [beforePrimary] =
      await sql`select primary_seen_at from hypeup_discovery_roster_wake`;
    assert.equal(beforePrimary.primary_seen_at, null);
    const owners = (
      await Promise.all(Array.from({ length: 5 }, () => claim()))
    ).filter(Boolean);
    assert.equal(owners.length, 1);
    const [first] = owners;
    const [afterPrimary] =
      await sql`select primary_seen_at from hypeup_discovery_roster_wake`;
    assert.ok(afterPrimary.primary_seen_at);
    assert.equal(first.kind, "following");
    assert.equal(first.username, "hseoww");
    assert.equal(first.attempts, 1);
    assert.deepEqual((await status()).run.current, {
      kind: "following",
      username: "hseoww",
    });

    await control("pause");
    await control("start");
    assert.equal(await claim(), null);
    assert.equal((await status()).run.id, initial.id);
    assert.equal(
      await finish(
        { ...first, leaseId: "invalid" },
        { state: "failed", message: "실패" },
      ),
      false,
    );
    assert.equal(
      await finish(first, {
        state: "done",
        handles: ["Alpha", "alpha", "@Beta", "invalid..name", "shared"],
        total: 4,
      }),
      true,
    );
    const paused = (await status()).run;
    assert.equal(paused.state, "paused");
    assert.equal(paused.current, null);
    assert.deepEqual(
      paused.sources.map(({ state, found, expected }) => ({
        state,
        found,
        expected,
      })),
      [
        { state: "partial", found: 3, expected: 4 },
        { state: "queued", found: null, expected: null },
        { state: "queued", found: null, expected: null },
      ],
    );
    assert.equal(paused.progress.queued, 3);

    await control("resume");
    const second = await claim();
    assert.equal(second.username, "navi_gate_");
    assert.equal(
      await finish(second, {
        state: "skipped",
        message: "공개 목록을 볼 수 없어요.",
      }),
      true,
    );
    const third = await claim();
    assert.equal(third.username, "hxe_rini");
    assert.equal(
      await finish(third, {
        state: "done",
        metrics: {},
        analyzedAt: new Date().toISOString(),
      }),
      false,
    );
    await sql`update hypeup_discovery_roster_run set lease_expires_at = now() - interval '1 second' where id = ${initial.id}`;
    assert.equal((await status()).run.current, null);
    assert.equal(
      await finish(third, { state: "done", handles: ["stale"], total: 1 }),
      false,
    );
    const replacement = await claim();
    assert.equal(replacement.username, "hxe_rini");
    assert.equal(replacement.attempts, 2);
    assert.notEqual(replacement.leaseId, third.leaseId);
    assert.equal(
      await finish(
        { ...replacement, username: "hseoww" },
        { state: "failed", message: "실패" },
      ),
      false,
    );
    assert.equal(
      await finish(replacement, {
        state: "done",
        handles: ["SHARED", "gamma"],
        total: 2,
      }),
      true,
    );
    assert.equal((await page({ query: "stale" })).total, 0);
    assert.equal((await status()).run.progress.total, 4);
    assert.deepEqual((await page({ query: "SHA" })).rows[0].sources, [
      "hseoww",
      "hxe_rini",
    ]);

    const alpha = await claim();
    assert.equal(alpha.username, "alpha");
    assert.equal(
      (await page({ query: "https://www.instagram.com/alpha/" })).rows[0].state,
      "running",
    );
    const analyzedAt = new Date().toISOString();
    const metrics = {
      followers: 0,
      posts: 23,
      collected: 8,
      likes: 0,
      comments: 4,
      views: null,
      analysisCoverage: 0.259,
    };
    assert.equal(
      await finish(alpha, { state: "done", metrics, analyzedAt }),
      true,
    );
    assert.deepEqual(await cached("@ALPHA"), { metrics, analyzedAt });
    assert.equal(await readPublic("alpha"), null);
    assert.deepEqual(await publicGallery(), { recent: [], nextCursor: null });
    assert.equal(
      await finish(alpha, {
        state: "failed",
        clearMetrics: true,
        message: "늦은 결과",
      }),
      false,
    );

    const beta = await claim();
    assert.equal(beta.username, "beta");
    const retry = "로그인 확인이 필요해요.";
    assert.equal(
      await finish(beta, {
        state: "retry",
        message: retry,
        retryAfterSeconds: 60,
        pause: true,
      }),
      true,
    );
    assert.equal((await status()).run.message, retry);
    assert.equal((await status()).run.state, "paused");
    assert.equal(await claim(), null);
    await control("resume");
    const shared = await claim();
    assert.equal(shared.username, "shared");
    assert.equal(
      await finish(shared, {
        state: "skipped",
        message: "비공개 계정이에요.",
        clearMetrics: true,
      }),
      true,
    );
    const gamma = await claim();
    assert.equal(gamma.username, "gamma");
    assert.equal(
      await finish(gamma, {
        state: "failed",
        message:
          "일시 오류\n https://example.invalid/?key=hidden access_token=private-value",
      }),
      true,
    );
    assert.equal(await claim(), null);
    assert.equal((await status()).run.state, "running");
    await sql`update hypeup_discovery_roster_job set available_at = now() - interval '1 second' where run_id = ${initial.id} and username = 'beta'`;
    const retrying = await claim();
    assert.equal(retrying.username, "beta");
    assert.equal(retrying.attempts, 2);
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    assert.equal(
      await finish(retrying, {
        state: "done",
        metrics: { ...metrics, followers: 9_000 },
        analyzedAt: old,
      }),
      true,
    );
    const complete = (await status()).run;
    assert.ok(complete.finishedAt);
    assert.equal(complete.state, "completed");
    assert.deepEqual(complete.progress, {
      total: 4,
      queued: 0,
      running: 0,
      done: 2,
      skipped: 1,
      failed: 1,
    });
    assert.equal(await claim(), null);
    assert.equal(await cached("beta"), null);
    assert.equal(
      (await page({ query: "gamma" })).rows[0].message,
      "일시 오류 [주소 생략] [값 생략]",
    );
    assert.deepEqual(
      (await page({ sort: "followers", direction: "desc" })).rows.map(
        ({ username }) => username,
      ),
      ["beta", "alpha", "gamma", "shared"],
    );

    await control("start");
    const next = (await status()).run;
    assert.notEqual(next.id, initial.id);
    assert.equal(
      await finish(await claim(), {
        state: "done",
        handles: ["alpha", "beta"],
        total: 2,
      }),
      true,
    );
    const fillers = Array.from(
      { length: 26 },
      (_, i) => `z${String(i).padStart(2, "0")}`,
    );
    assert.equal(
      await finish(await claim(), {
        state: "done",
        handles: ["beta", ...fillers],
        total: 27,
      }),
      true,
    );
    assert.equal(
      await finish(await claim(), { state: "done", handles: [], total: 0 }),
      true,
    );
    const emptySource = (await status()).run.sources[2];
    assert.equal(emptySource.found, 0);
    assert.equal(emptySource.expected, 0);
    assert.deepEqual(await cached("alpha"), { metrics, analyzedAt });
    assert.equal(
      await finish(await claim(), {
        state: "skipped",
        message: "비공개 계정이에요.",
        clearMetrics: true,
      }),
      true,
    );
    assert.equal(await cached("alpha"), null);
    assert.equal((await page({ query: "alpha" })).rows[0].updatedAt, null);
    assert.equal(
      await finish(await claim(), { state: "failed", message: "일시 오류" }),
      true,
    );
    const [betaResult] = (await page({ query: "beta" })).rows;
    assert.equal(betaResult.state, "failed");
    assert.equal(betaResult.metrics.followers, 9_000);
    assert.equal(betaResult.updatedAt, old);
    assert.ok(betaResult.lastAttemptAt > old);
    assert.deepEqual(betaResult.sources, ["hseoww", "navi_gate_"]);

    const candidate = await claim();
    assert.equal(candidate.username, "z00");
    const item = {
      id: "sample_reel",
      kind: "reel",
      url: "https://www.instagram.com/reel/sample_reel/",
      imageUrl: "https://cdninstagram.com/reel.webp",
      likes: 0,
      comments: 4,
      views: 701,
      discoveredBy: "private-source",
    };
    const scrape = {
      source: "browser",
      username: candidate.username,
      name: "Fixture profile",
      avatarUrl: null,
      followers: 5_000,
      following: 5,
      mediaCount: 1,
      items: [item],
      reelsUnavailable: false,
      coverage: "complete",
      sources: ["hseoww"],
      followingHandles: ["hidden-following-list"],
    };
    const result = {
      state: "done",
      metrics,
      analyzedAt: new Date().toISOString(),
    };
    const publication = { kind: "public", result: scrape };
    assert.equal(
      await claimPublic(candidate.username, "interactive-lease", false),
      true,
    );
    assert.equal(await finish(candidate, result, publication), false);
    assert.equal(await readPublic(candidate.username), null);
    await releasePublic(candidate.username, "interactive-lease");
    assert.equal(
      await claimPublic(candidate.username, candidate.leaseId, false),
      true,
    );
    // A shared lease that expires and is replaced while the independently
    // valid roster lease remains must never mark the roster job completed.
    await sql`update hypeup_discovery_analysis set lease_expires_at = now() - interval '1 second'
      where username = ${candidate.username}`;
    assert.equal(
      await claimPublic(candidate.username, "replacement-owner", false),
      true,
    );
    assert.equal(await finish(candidate, result, publication), false);
    assert.equal(
      (await page({ query: candidate.username })).rows[0].state,
      "running",
    );
    assert.equal(await readPublic(candidate.username), null);
    await releasePublic(candidate.username, "replacement-owner");
    assert.equal(
      await claimPublic(candidate.username, candidate.leaseId, false),
      true,
    );
    assert.equal(
      await finish({ ...candidate, leaseId: "replaced" }, result, publication),
      false,
    );
    // PGlite is single-connection, so additionally verify that Postgres plans
    // an actual cache-row lock, rather than testing only a serial take-over.
    const query = db.query;
    let finishPlan;
    db.query = async function (statement, params, options) {
      if (statement.includes("cache_saved as (")) {
        const plan = await query.call(
          this,
          `explain (format json) ${statement}`,
          params,
        );
        finishPlan = plan.rows[0]["QUERY PLAN"][0].Plan;
      }
      return query.call(this, statement, params, options);
    };
    try {
      assert.equal(await finish(candidate, result, publication), true);
    } finally {
      db.query = query;
    }
    const locksCacheLease = (node) =>
      Boolean(
        node &&
        ((node["Node Type"] === "LockRows" &&
          node["Subplan Name"] === "CTE locked_analysis") ||
          node.Plans?.some(locksCacheLease)),
      );
    assert.ok(locksCacheLease(finishPlan));
    const published = await readPublic(candidate.username);
    assert.equal(published.analyzedAt, result.analyzedAt);
    assert.equal(published.result.items[0].views, 701);
    assert.equal(published.result.items[0].likes, 0);
    assert.equal(published.result.items[0].discoveredBy, undefined);
    assert.equal(published.result.sources, undefined);
    assert.equal(published.result.followingHandles, undefined);
    assert.equal(
      await savePublic(candidate.username, "interactive-lease", scrape),
      null,
    );
    assert.deepEqual((await publicGallery()).recent, [
      {
        username: candidate.username,
        name: "Fixture profile",
        avatarUrl: null,
        coverUrl: item.imageUrl,
        followers: 5_000,
      },
    ]);

    const laterPrivate = await claim();
    assert.equal(laterPrivate.username, "z01");
    await sql`insert into hypeup_discovery_analysis (username, result, analyzed_at)
      values (${laterPrivate.username}, ${JSON.stringify({ ...scrape, username: laterPrivate.username })}::jsonb,
        now() - interval '25 hours')`;
    assert.equal(
      await claimPublic(laterPrivate.username, laterPrivate.leaseId, false),
      true,
    );
    assert.equal(
      await finish(
        laterPrivate,
        { state: "skipped", message: "비공개", clearMetrics: true },
        { kind: "private" },
      ),
      true,
    );
    assert.deepEqual(
      await sql`select username from hypeup_discovery_analysis where username = ${laterPrivate.username}`,
      [],
    );

    assert.equal((await page()).rows.length, 25);
    const last = await page({ page: 999 });
    assert.equal(last.page, 2);
    assert.equal(last.total, 30);
    assert.deepEqual(
      last.rows.map(({ username }) => username),
      ["z21", "z22", "z23", "z24", "z25"],
    );

    const interrupted = await claim();
    assert.equal(interrupted.username, "z02");
    await control("pause");
    assert.equal(
      await finish(interrupted, {
        state: "retry",
        message: "브라우저 세션을 저장하는 중이에요.",
        retryAfterSeconds: 5,
        pause: false,
      }),
      true,
    );
    assert.equal((await status()).run.state, "paused");
    assert.equal((await status()).run.current, null);
    await sql`update hypeup_discovery_roster_job set available_at = now() - interval '1 second'
      where run_id = ${next.id} and username = ${interrupted.username}`;
    await sql`update hypeup_discovery_roster_wake set primary_seen_at = null`;
    assert.equal(await claim(), null);
    const [pausedWake] =
      await sql`select public.reserve_hypeup_discovery_roster_wake() as ticket`;
    assert.equal(pausedWake.ticket, null);
    await control("resume");
    const recovered = await claim();
    assert.equal(recovered.username, interrupted.username);
    assert.equal(recovered.attempts, interrupted.attempts + 1);
  } finally {
    await server.close();
    await db?.close();
  }
});

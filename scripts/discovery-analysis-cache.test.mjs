import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServer } from "vite";

test("Explorer shares successful analyses and invalidates known private profiles", async () => {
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
  process.env.IG_DISCOVERY_BROWSER_ENABLED = "true";
  const browser = "\0cache-browser";
  const sandbox = "\0cache-sandbox";
  const server = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    envDir: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    resolve: {
      alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) },
    },
    server: { middlewareMode: true, ws: false, watch: null },
    plugins: [
      {
        name: "cache-upstream-fixture",
        enforce: "pre",
        resolveId(path) {
          if (path.endsWith("/discovery-browser.server")) return browser;
          if (path.endsWith("/discovery-sandbox.server")) return sandbox;
          return null;
        },
        load(path) {
          if (path === browser)
            return `
          export class InstagramPageUnavailable extends Error {
            constructor(status) { super(status); this.status = status; }
          }
          export async function discoverThroughBrowser(...args) {
            const result = await globalThis.__testDiscoveryAnalysis(...args);
            if (typeof result === 'string') throw new InstagramPageUnavailable(result);
            return result;
          }
        `;
          if (path === sandbox)
            return `
          export const getSignedInDiscoveryConfig = () => null;
          export const runSignedInDiscovery = () => null;
        `;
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
    const { discoverInstagram } = await server.ssrLoadModule(
      "/src/lib/instagram/discovery.server.ts",
    );
    const {
      claimDiscoveryAnalysis,
      readDiscoveryAnalysis,
      releaseDiscoveryAnalysis,
      saveDiscoveryAnalysis,
    } = await server.ssrLoadModule(
      "/src/lib/instagram/discovery-cache.server.ts",
    );
    const resultFor = (username, followers) => ({
      username,
      followers,
      source: "browser",
      avatarUrl: null,
      following: null,
      mediaCount: 0,
      items: [],
      reelsUnavailable: false,
      coverage: "complete",
    });
    const handle = "cache.creator";
    let behavior = 12;
    let calls = 0;
    globalThis.__testDiscoveryAnalysis = async (username, progress) => {
      ++calls;
      progress({ stage: "profile" });
      return typeof behavior === "number"
        ? resultFor(username, behavior)
        : behavior;
    };
    const progress = [];
    const run = (refresh = false) =>
      discoverInstagram(handle, (event) => progress.push(event), { refresh });

    const fresh = await run();
    assert.equal(fresh.result.followers, 12);
    assert.equal(fresh.analysis.cached, false);
    assert.ok(Number.isFinite(Date.parse(fresh.analysis.analyzedAt)));
    assert.ok(progress.length > 0);
    progress.length = 0;
    assert.deepEqual(await run(), {
      ...fresh,
      analysis: { ...fresh.analysis, cached: true },
    });
    assert.equal(calls, 1);
    assert.deepEqual(progress, []);

    behavior = 42;
    const [firstRefresh, secondRefresh] = await Promise.all([
      run(true),
      run(true),
    ]);
    assert.equal(calls, 2);
    assert.equal(firstRefresh.result.followers, 42);
    assert.equal(firstRefresh.analysis.cached, false);
    assert.deepEqual(firstRefresh, secondRefresh);
    assert.equal((await run()).result.followers, 42);

    behavior = "unavailable";
    assert.equal((await run(true)).ok, false);
    assert.equal((await run()).result.followers, 42);
    behavior = "restricted";
    assert.equal((await run(true)).reason, "restricted");
    assert.equal((await run()).result.followers, 42);
    behavior = "unavailable";
    await sql`insert into hypeup_user (id, ig_user_id, username) values ('creator', 'ig-creator', ${handle})`;
    await sql`insert into hypeup_page (user_id, username, instagram_handle, is_public)
      values ('creator', 'cache-creator', ${handle}, true)`;
    const fallback = await run(true);
    assert.equal(fallback.result.source, "lens");
    assert.equal(fallback.analysis.cached, false);
    assert.deepEqual(await run(), {
      ...firstRefresh,
      analysis: { ...firstRefresh.analysis, cached: true },
    });
    await sql`update hypeup_page set is_public = false where user_id = 'creator'`;
    await sql`update hypeup_discovery_analysis set analyzed_at = now() - interval '24 hours 1 second' where username = ${handle}`;
    assert.equal(await readDiscoveryAnalysis(handle), null);
    behavior = 53;
    const expired = await run();
    assert.equal(expired.analysis.cached, false);
    assert.equal(expired.result.followers, 53);

    behavior = "private";
    const privateResult = await run(true);
    assert.equal(privateResult.ok, false);
    assert.equal(privateResult.reason, "private");
    assert.equal(await readDiscoveryAnalysis(handle), null);
    assert.deepEqual(
      await sql`select username from hypeup_discovery_analysis`,
      [],
    );

    assert.equal(
      await claimDiscoveryAnalysis(handle, "other-process", false),
      true,
    );
    const lookupsBefore = calls;
    assert.equal((await run(true)).reason, "busy");
    assert.equal(calls, lookupsBefore);
    await sql`update hypeup_discovery_analysis set lease_expires_at = now() - interval '1 second' where username = ${handle}`;
    assert.equal(
      await claimDiscoveryAnalysis(handle, "replacement", false),
      true,
    );
    await releaseDiscoveryAnalysis(handle, "replacement", true);
    assert.equal(
      await saveDiscoveryAnalysis(
        handle,
        "other-process",
        resultFor(handle, 55),
      ),
      null,
    );
    assert.equal(await readDiscoveryAnalysis(handle), null);

    assert.equal(
      await claimDiscoveryAnalysis(handle, "oversized", false),
      true,
    );
    assert.equal(
      await saveDiscoveryAnalysis(handle, "oversized", {
        ...resultFor(handle, 55),
        name: "a".repeat(1_048_577),
      }),
      null,
    );
    await releaseDiscoveryAnalysis(handle, "oversized");
    assert.deepEqual(
      await sql`select username from hypeup_discovery_analysis`,
      [],
    );

    behavior = 55;
    assert.equal((await run()).ok, true);
    const began = Promise.withResolvers();
    const resume = Promise.withResolvers();
    globalThis.__testDiscoveryAnalysis = async (username, publish) => {
      ++calls;
      publish({ stage: "profile" });
      began.resolve();
      await resume.promise;
      return resultFor(username, 58);
    };
    const active = run(true);
    await began.promise;
    const joining = run(true);
    const activeCalls = calls;
    try {
      assert.equal((await discoverInstagram("parallel.other")).reason, "busy");
    } finally {
      resume.resolve();
    }
    assert.deepEqual(await active, await joining);
    assert.equal(calls, activeCalls);
    await db.transaction(async (tx) => {
      await tx.exec(
        "create role explorer_reader; grant select on hypeup_discovery_analysis to explorer_reader; set local role explorer_reader",
      );
      assert.deepEqual(
        (await tx.query("select result from hypeup_discovery_analysis")).rows,
        [],
      );
    });
  } finally {
    delete globalThis.__testDiscoveryAnalysis;
    await Promise.all([server.close(), db?.close()]);
  }
});

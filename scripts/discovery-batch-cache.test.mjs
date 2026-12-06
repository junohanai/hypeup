import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

test("batch preflight is lean, ordered, and cache-only for up to five accounts", async () => {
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
    ssr: { noExternal: ["@tanstack/react-start"] },
    server: { middlewareMode: true, ws: false, watch: null },
    plugins: [
      {
        name: "batch-start-fixture",
        enforce: "pre",
        resolveId(path) {
          if (path === "@tanstack/react-start") return "\0batch-start";
          if (path === "@tanstack/react-start/server")
            return "\0batch-start-server";
          if (/\/discovery(?:-(?:browser|sandbox|lens))?\.server$/.test(path))
            return "\0batch-not-a-crawler";
          return null;
        },
        load(path) {
          if (path === "\0batch-start")
            return `
          export const createServerFn = ({ method }) => ({
            validator: (validate) => ({ handler: (run) => Object.assign(
              ({ data }) => run({ data: validate(data) }), { method },
            ) }),
          });`;
          if (path === "\0batch-start-server")
            return `
          export const setResponseHeader = (name, value) =>
            globalThis.__testBatchCache.headers.set(name, value);`;
          if (path === "\0batch-not-a-crawler")
            return `
          globalThis.__testBatchCache.crawls++;
          throw new Error("Batch cache must not crawl");`;
          return null;
        },
      },
    ],
  });
  const state = { headers: new Headers(), crawls: 0, fetchCalls: 0 };
  const originalFetch = globalThis.fetch;
  globalThis.__testBatchCache = state;
  let db;
  try {
    const { dbSource, getSql, getPglite } =
      await server.ssrLoadModule("/src/lib/db.ts");
    assert.equal(dbSource, "pglite");
    db = await getPglite();
    const sql = await getSql();
    const { getExplorerBatchCache } = await server.ssrLoadModule(
      "/src/lib/instagram/discovery-batch-api.ts",
    );
    const { getExplorerComparisonCache } = await server.ssrLoadModule(
      "/src/lib/instagram/discovery-comparison-api.ts",
    );
    const accounts = ["alpha", "beta", "gamma", "delta", "epsilon"];
    const times = new Map();
    const item = {
      id: "sample_item",
      kind: "reel",
      likes: 18,
      comments: null,
      views: 151,
      title: "Excluded post caption",
      url: "https://www.instagram.com/reel/sample_item/",
      imageUrl: "https://cdninstagram.com/thumb.jpg?full_signed_value=fixture",
    };
    const seed = async (username, source, hours) => {
      const result = {
        username,
        source,
        avatarUrl: null,
        followers: 500,
        following: null,
        mediaCount: 1,
        items: [item],
        reelsUnavailable: false,
      };
      const [row] =
        await sql`insert into hypeup_discovery_analysis (username, result, analyzed_at)
        values (${username}, ${JSON.stringify(result)}::jsonb, now() - make_interval(hours => ${hours}))
        returning analyzed_at`;
      times.set(username, new Date(row.analyzed_at).toISOString());
    };
    for (const [index, account] of accounts.entries()) {
      await seed(account, index % 2 ? "browser" : "api", index);
    }
    await seed("stale", "browser", 25);
    await seed("lens_only", "lens", 0);
    await sql`insert into hypeup_discovery_analysis (username, lease_id, lease_expires_at)
      values ('lease_only', 'not-returned', now() + interval '1 minute')`;
    const cacheState =
      () => sql`select username, result, analyzed_at, lease_id, lease_expires_at
      from hypeup_discovery_analysis order by username`;
    const before = await cacheState();

    globalThis.fetch = () => {
      state.fetchCalls++;
      throw new Error("Batch cache must not fetch");
    };
    assert.equal(getExplorerBatchCache.method, "GET");
    const batch = (usernames) => getExplorerBatchCache({ data: { usernames } });
    const hits = await batch([
      "@EPSILON",
      "https://www.instagram.com/DELTA/",
      "gamma",
      "beta",
      "alpha",
    ]);
    assert.deepEqual(
      hits.map(({ result }) => result.username),
      accounts.toReversed(),
    );
    for (const hit of hits) {
      assert.equal(hit.ok, true);
      assert.deepEqual(hit.analysis, {
        analyzedAt: times.get(hit.result.username),
        cached: true,
      });
      assert.deepEqual(hit.result.items, [
        {
          id: "sample_item",
          kind: "reel",
          likes: 18,
          comments: null,
          views: 151,
          url: "",
          imageUrl: null,
        },
      ]);
    }
    assert.deepEqual(
      (
        await batch(["beta", "stale", "lens_only", "lease_only", "unknown"])
      ).map(({ result }) => result.username),
      ["beta"],
    );
    for (const input of [
      [...accounts, "sixth"],
      ["alpha", "@ALPHA"],
      ["alpha", "bad..handle"],
      ["alpha", 1],
      ["alpha", "a".repeat(241)],
      null,
      [],
    ]) {
      assert.deepEqual(await batch(input), []);
    }
    assert.deepEqual(
      await getExplorerComparisonCache({ data: { usernames: accounts } }),
      [],
    );
    assert.deepEqual(await cacheState(), before);
    assert.equal(state.headers.get("Cache-Control"), "no-store");
    assert.equal(state.crawls, 0);
    assert.equal(state.fetchCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    delete globalThis.__testBatchCache;
    await Promise.all([server.close(), db?.close()]);
  }
});

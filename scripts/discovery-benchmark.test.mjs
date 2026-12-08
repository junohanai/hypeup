import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

test("public observations survive cache eviction, rank by format, and disappear on confirmed privacy", async () => {
  for (const key of [
    "DATABASE_URL",
    "SUPABASE_DB_URL",
    "POSTGRES_URL",
    "POSTGRES_PRISMA_URL",
  ])
    delete process.env[key];
  const server = await createServer({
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
    const { getPglite, getSql } = await server.ssrLoadModule("/src/lib/db.ts");
    db = await getPglite();
    const sql = await getSql();
    const { withDiscoveryBenchmark } = await server.ssrLoadModule(
      "/src/lib/instagram/discovery-benchmark.server.ts",
    );
    const { claimDiscoveryAnalysis, releaseDiscoveryAnalysis } =
      await server.ssrLoadModule(
        "/src/lib/instagram/discovery-cache.server.ts",
      );
    const make = (username, c, kind = "post") => ({
      username,
      followers: 10000,
      source: "browser",
      items: Array.from({ length: 12 }, (_, i) => ({
        id: "item" + i,
        kind,
        likes: 10,
        comments: c,
        views: null,
      })),
    });
    const save = (r, age = 2) =>
      sql`insert into hypeup_discovery_analysis (username,result,analyzed_at) values (${r.username},${JSON.stringify(r)}::jsonb,now()-make_interval(days=>${age}))`;
    for (let i = 1; i <= 30; i++) await save(make("peer" + i, i));
    await save(make("old", 100), 31);
    await save(make("otherformat", 100, "reel"));
    await save({ ...make("large", 200), followers: 40000 });
    const subject = make("subject", 40);
    await save(subject, 0);
    const report = async (r = subject) =>
      (await withDiscoveryBenchmark({ ok: true, result: r })).benchmark;
    const { post, reel } = await report();
    assert.equal(post.peerCount, 30);
    assert.equal(post.ranking.position.rank, 1);
    assert.equal(post.ranking.hits, 12);
    assert.equal(post.ranking.threshold, 25);
    assert.equal(
      post.ranking.score,
      100 * (0.5 + 0.2) + ((0.3 * (24 + 3)) / 30) * 100,
    );
    assert.equal(post.ranking.usual, 15.5);
    assert.equal(reel.ranking, null);
    assert.equal(post.likes.benchmark.position.tied, 30);
    const sparse = make("subject", 0);
    sparse.items[0].comments = null;
    assert.equal((await report(sparse)).post.ranking, null);
    assert.equal((await report(sparse)).post.usual, 0);
    const missingViews = make("subject", 1, "reel");
    missingViews.items[0].views = 0;
    assert.equal((await report(missingViews)).reel.density.sample, 0);
    await claimDiscoveryAnalysis("newhandle", "lease", false);
    assert.equal((await report()).post.peerCount, 30);
    assert.equal(await claimDiscoveryAnalysis("peer1", "private", true), true);
    await releaseDiscoveryAnalysis("peer1", "stale", true);
    assert.equal((await report()).post.peerCount, 30);
    await releaseDiscoveryAnalysis("peer1", "private", true);
    assert.equal((await report()).post.peerCount, 29);
    assert.equal((await report()).post.ranking, null);
    assert.equal(
      (
        await withDiscoveryBenchmark({
          ok: true,
          result: { ...subject, source: "lens" },
        })
      ).benchmark,
      undefined,
    );
  } finally {
    await Promise.all([server.close(), db?.close()]);
  }
});

test("migration backfills previous snapshots and replaces ineligible observations on refresh", async () => {
  const db = new PGlite();
  try {
    const migrate = async (name) =>
      db.exec(
        await readFile(
          new URL("../migrations/" + name, import.meta.url),
          "utf8",
        ),
      );
    await migrate("0014_discovery_analysis_cache.sql");
    const dense = {
      username: "legacy",
      source: "api",
      followers: 10000,
      items: Array.from({ length: 20 }, (_, i) => ({
        kind: "reel",
        comments: i < 12 ? 0 : null,
        likes: i,
        views: 100,
      })),
    };
    const save = (obj) =>
      db.query(
        "insert into hypeup_discovery_analysis(username,result,analyzed_at) values($1,$2::jsonb,now())",
        [obj.username, JSON.stringify(obj)],
      );
    await save(dense);
    await save({ ...dense, username: "fractional", followers: 5500.5 });
    await save({ ...dense, username: "portfolio", source: "lens" });
    await migrate("0017_discovery_benchmarks.sql");
    let rows = (
      await db.query(
        "select username,comments,likes,views,density from hypeup_discovery_benchmark",
      )
    ).rows;
    assert.deepEqual(rows, [
      {
        username: "legacy",
        comments: Array(12).fill(0),
        likes: 9.5,
        views: 100,
        density: 0,
      },
    ]);
    // Losing eligibility on refresh removes the previous distribution.
    await db.query(
      "update hypeup_discovery_analysis set result = result || $1::jsonb where username='legacy'",
      [JSON.stringify({ followers: 3000 })],
    );
    rows = (await db.query("select username from hypeup_discovery_benchmark"))
      .rows;
    assert.deepEqual(rows, []);
  } finally {
    await db.close();
  }
});

test("NFI opens the scored format automatically and explains missing scores", async () => {
  const server = await createServer({
    configFile: false,
    envDir: false,
    resolve: {
      alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) },
    },
    server: { middlewareMode: true, ws: false, watch: null },
  });
  try {
    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { ExplorerBenchmark } = await server.ssrLoadModule(
      "/src/components/explorer-benchmark.tsx",
    );
    const { buildDiscoveryBenchmark } = await server.ssrLoadModule(
      "/src/lib/instagram/discovery-benchmark.ts",
    );
    const makeItems = (kind, counts) =>
      counts.map((comments, i) => ({
        kind,
        id: kind + i,
        likes: null,
        views: null,
        comments,
      }));
    const postItems = makeItems("post", [5]);
    const reelItems = makeItems("reel", Array(12).fill(0));
    const peers = Array.from({ length: 30 }, () => ({
      kind: "reel",
      followers: 10000,
      comments: Array(12).fill(10),
      likes: null,
      views: null,
      density: null,
    }));
    const render = (items, references = peers, source = "browser") => {
      const result = { username: "test", followers: 10000, source, items };
      const report =
        items.length && source !== "lens"
          ? buildDiscoveryBenchmark(result, references)
          : undefined;
      return renderToStaticMarkup(
        createElement(ExplorerBenchmark, { report, result }),
      );
    };
    const html = render([...postItems, ...reelItems]);
    assert.match(html, /Net Follower Interaction/);
    assert.match(html, /aria-pressed="true"[^>]*>릴스/);
    assert.match(html, /explorer-benchmark-score/);
    const limited = render(reelItems, peers.slice(0, 29));
    assert.match(limited, /비교 계정 부족/);
    assert.match(limited, /29곳/);
    assert.doesNotMatch(limited, /class="explorer-benchmark-score"/);
    const sparse = render(
      makeItems("post", [...Array(12).fill(10), ...Array(13).fill(null)]),
    );
    assert.match(sparse, /댓글 표본 부족/);
    assert.match(sparse, /15편/);
    assert.match(sparse, /12편/);
    assert.match(render([], []), /분석할 게시물을 찾지 못했어요/);
    assert.match(render(postItems, [], "lens"), /포트폴리오만 확인/);
    const both = render(
      [...makeItems("post", Array(12).fill(12)), ...reelItems],
      [...peers, ...peers.map((p) => ({ ...p, kind: "post" }))],
    );
    assert.match(both, /aria-pressed="true"[^>]*>일반 게시물/);
  } finally {
    await server.close();
  }
});

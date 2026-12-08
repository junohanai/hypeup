import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

test("Explorer pages through 5K+ recent cards without changing cache-only creator and comparison reads", async () => {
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
        name: "gallery-server-function-test",
        enforce: "pre",
        resolveId(path) {
          if (path === "@tanstack/react-start") return "\0gallery-start";
          if (path === "@tanstack/react-start/server") {
            return "\0gallery-start-server";
          }
          if (/\/discovery(?:-(?:browser|sandbox|lens))?\.server$/.test(path)) {
            return "\0gallery-unexpected-discovery";
          }
          return null;
        },
        load(path) {
          if (path === "\0gallery-start") {
            return `export const createServerFn = ({ method }) => ({
              validator: (validate) => ({ handler: (handle) => Object.assign(
                ({ data }) => handle({ data: validate(data) }), { method },
              ) }),
            });`;
          }
          if (path === "\0gallery-start-server") {
            return `export const setResponseHeader = (name, value) =>
              globalThis.__galleryHeaders.set(name, value);`;
          }
          if (path === "\0gallery-unexpected-discovery") {
            return `globalThis.__galleryDiscoveryImports += 1;
              throw new Error("Gallery cannot invoke a crawl");`;
          }
          return null;
        },
      },
    ],
  });
  let db;
  const fetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.__galleryHeaders = new Headers();
  globalThis.__galleryDiscoveryImports = 0;
  try {
    const { dbSource, getSql, getPglite } =
      await server.ssrLoadModule("/src/lib/db.ts");
    assert.equal(dbSource, "pglite");
    db = await getPglite();
    const sql = await getSql();
    const { getExplorerGallery } = await server.ssrLoadModule(
      "/src/lib/instagram/discovery-gallery-api.ts",
    );
    const { getExplorerComparisonCache } = await server.ssrLoadModule(
      "/src/lib/instagram/discovery-comparison-api.ts",
    );
    assert.equal(getExplorerGallery.method, "GET");
    assert.equal(getExplorerComparisonCache.method, "GET");
    const avatar = "https://scontent.fbcdn.net/avatar.jpg";
    const cover = "https://scontent.cdninstagram.com/first-good.jpg?key=cover";
    const handles = Array.from({ length: 13 }, (_, i) => `fixture_${i}`);
    const resultFor = (username, extra = {}) => ({
      username,
      source: "browser",
      name: "Gallery fixture",
      avatarUrl: avatar,
      followers: 8_040,
      following: null,
      mediaCount: 0,
      items: [],
      reelsUnavailable: false,
      coverage: "complete",
      ...extra,
    });
    const eligible = resultFor(handles[0], {
      source: "api",
      name: "  First creator  ",
      followers: 5_000,
      mediaCount: 7,
      items: [
        "https://x.cdninstagram.com.evil.invalid/not-a-cover.jpg",
        "https://name@scontent.fbcdn.net/not-a-cover.jpg",
        "http://scontent.fbcdn.net/not-a-cover.jpg",
        "https://scontent.fbcdn.net/\\@evil.invalid/not-a-cover.jpg",
        `https://scontent.fbcdn.net/${"x".repeat(4_096)}`,
        cover,
        "https://scontent.fbcdn.net/second-good.jpg",
      ].map((imageUrl, i) => ({
        id: `fixture-${i}`,
        imageUrl,
        kind: "post",
        url: `https://www.instagram.com/p/fixture-${i}/`,
        likes: 10,
        comments: 2,
        views: null,
      })),
    });
    const withoutPortrait = resultFor(handles[1], {
      name: "   ",
      avatarUrl: "https://example.invalid/not-a-portrait.jpg",
    });
    const belowThreshold = resultFor("below_threshold", { followers: 4_999 });
    const hiddenAtCursor = "fixture_11_hidden";
    const insert = (result, minuteAge, lease = null) => sql`
      insert into hypeup_discovery_analysis (username, result, analyzed_at, lease_id, lease_expires_at)
      values (${result.username}, ${JSON.stringify(result)}::jsonb,
        now() - make_interval(mins => ${minuteAge}), ${lease}::text,
        case when ${lease}::text is null then null else now() + interval '1 minute' end)
      returning analyzed_at`;
    const [saved] = await insert(eligible, 0, "fixture-private-lease-id");
    const [second] = await insert(withoutPortrait, 1);
    const [savedBelow] = await insert(belowThreshold, 0);
    for (const [index, handle] of handles.entries()) {
      if (index < 2) continue;
      await insert(
        resultFor(handle, index === 11 ? { followers: 5_000 } : {}),
        index,
      );
    }
    // Ineligible rows must not consume slots, including rows more recent than
    // the visible page and a tied key between the anchor and the next card.
    for (const [username, followers, minuteAge] of [
      ["unknown_count", null, 1],
      ["missing_count", undefined, 2],
      ["zero_count", 0, 3],
      ["negative_count", -1, 4],
      ["fractional_count", 5_000.25, 5],
      ["string_count", "6200", 6],
      ["malformed_count", "not a count", 7],
      ["oversize_count", Number.MAX_SAFE_INTEGER + 1, 8],
      [hiddenAtCursor, 3_000, 11],
    ])
      await insert(resultFor(username, { followers }), minuteAge);
    await sql`update hypeup_discovery_analysis
      set analyzed_at = date_trunc('second', now()) - interval '11 minutes' + interval '123456 microseconds'
      where username in (${handles[11]}, ${hiddenAtCursor}, ${handles[12]})`;
    await insert(resultFor("expired_creator"), 1_441);
    await insert(resultFor("lens_fallback", { source: "lens" }), 0);
    await sql`insert into hypeup_discovery_analysis (username, lease_id, lease_expires_at)
      values ('lease_only', 'do-not-disclose', now() + interval '1 minute')`;

    globalThis.fetch = () => {
      fetchCalls += 1;
      throw new Error("Gallery cannot fetch an external resource");
    };

    const gallery = await getExplorerGallery({ data: {} });
    assert.equal(gallery.analysis, null);
    assert.deepEqual(
      gallery.recent.map(({ username }) => username),
      handles.slice(0, 12),
    );
    assert.equal(gallery.recent.at(-1).followers, 5_000);
    assert.equal(typeof gallery.nextCursor, "string");
    const nextPage = await getExplorerGallery({
      data: { cursor: gallery.nextCursor },
    });
    assert.deepEqual(
      nextPage.recent.map(({ username }) => username),
      handles.slice(12),
    );
    assert.deepEqual(
      { ...nextPage, recent: [] },
      { recent: [], nextCursor: null, analysis: null },
    );
    await assert.rejects(
      getExplorerGallery({ data: { cursor: "not a cursor" } }),
    );
    assert.deepEqual(gallery.recent[0], {
      username: handles[0],
      name: "First creator",
      avatarUrl: avatar,
      coverUrl: cover,
      followers: 5_000,
    });
    assert.deepEqual(gallery.recent[1], {
      username: handles[1],
      name: null,
      avatarUrl: null,
      coverUrl: null,
      followers: 8_040,
    });
    const creatorReport = await getExplorerGallery({
      data: { creator: " https://www.instagram.com/FIXTURE_0/ " },
    });
    assert.equal(creatorReport.analysis.benchmark.post.known, 7);
    assert.equal(creatorReport.analysis.benchmark.post.ranking, null);
    const { benchmark, ...cachedResult } = creatorReport.analysis;
    assert.equal(benchmark.post.usual, 2);
    assert.deepEqual(
      { ...creatorReport, analysis: cachedResult },
      {
        recent: [],
        nextCursor: null,
        analysis: {
          ok: true,
          result: eligible,
          analysis: {
            analyzedAt: new Date(saved.analyzed_at).toISOString(),
            cached: true,
          },
        },
      },
    );
    const belowReport = {
      ok: true,
      result: belowThreshold,
      analysis: {
        analyzedAt: new Date(savedBelow.analyzed_at).toISOString(),
        cached: true,
      },
    };
    assert.deepEqual(
      await getExplorerGallery({ data: { creator: "@BELOW_THRESHOLD" } }),
      { recent: [], nextCursor: null, analysis: belowReport },
    );
    for (const creator of [
      "expired_creator",
      "lens_fallback",
      "lease_only",
      "not_found",
      "fixture_0/other",
      "a".repeat(241),
    ]) {
      assert.deepEqual(
        await getExplorerGallery({ data: { creator } }),
        gallery,
      );
    }
    const compare = (usernames) =>
      getExplorerComparisonCache({ data: { usernames } });
    assert.deepEqual(
      await compare([
        "@FIXTURE_1",
        "expired_creator",
        "fixture_0",
        "below_threshold",
      ]),
      [
        {
          ok: true,
          result: withoutPortrait,
          analysis: {
            analyzedAt: new Date(second.analyzed_at).toISOString(),
            cached: true,
          },
        },
        {
          ok: true,
          result: {
            ...eligible,
            items: eligible.items.map(
              ({ id, kind, likes, comments, views }) => ({
                id,
                kind,
                likes,
                comments,
                views,
                url: "",
                imageUrl: null,
              }),
            ),
          },
          analysis: {
            analyzedAt: new Date(saved.analyzed_at).toISOString(),
            cached: true,
          },
        },
        belowReport,
      ],
    );
    for (const invalid of [
      handles.slice(0, 5),
      ["fixture_0", "https://www.instagram.com/FIXTURE_0/"],
      ["fixture_0", "fixture_0/other"],
      ["fixture_0", "a".repeat(241)],
      ["lens_fallback", "lease_only", "absent_creator"],
      [],
    ]) {
      assert.deepEqual(await compare(invalid), []);
    }
    // The token includes the true microsecond key, not the anchor's current row.
    await sql`update hypeup_discovery_analysis set analyzed_at = now() where username = ${handles[11]}`;
    assert.deepEqual(
      await getExplorerGallery({ data: { cursor: gallery.nextCursor } }),
      nextPage,
    );
    assert.equal(globalThis.__galleryDiscoveryImports, 0);
    assert.equal(fetchCalls, 0);
    assert.equal(globalThis.__galleryHeaders.get("cache-control"), "no-store");
  } finally {
    globalThis.fetch = fetch;
    delete globalThis.__galleryHeaders;
    delete globalThis.__galleryDiscoveryImports;
    await Promise.all([server.close(), db?.close()]);
  }
});

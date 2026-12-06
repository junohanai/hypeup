import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServer } from "vite";

test("the Explorer route bounds input and streams only active discovery events", async (t) => {
  const engine = "\0discovery-engine-fixture";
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
        name: "fixture-discovery-engine",
        enforce: "pre",
        resolveId(path) {
          return path.endsWith("/discovery.server") ? engine : null;
        },
        load(path) {
          return path === engine
            ? "export const discoverInstagram = (...args) => globalThis.__testDiscoveryStream(...args)"
            : null;
        },
      },
    ],
  });
  const calls = [];
  globalThis.__testDiscoveryStream = (username, publish, { refresh }) => {
    if (username === "cached" && !refresh) {
      return {
        ok: true,
        result: { username },
        analysis: { analyzedAt: "2026-12-06T00:00:00.000Z", cached: true },
      };
    }
    publish({ stage: "profile" });
    return new Promise((resolve, reject) =>
      calls.push({ username, publish, resolve, reject, refresh }),
    );
  };
  try {
    const { Route } = await server.ssrLoadModule(
      "/src/routes/api/explore/search.ts",
    );
    const post = Route.options.server.handlers.POST;
    const makeRequest = ({
      body,
      signal,
      ip = "198.51.100.1",
      type = "application/json",
    }) =>
      new Request("https://lens.example.test/api/explore/search", {
        method: "POST",
        headers: { "content-type": type, "x-vercel-forwarded-for": ip },
        body,
        signal,
        duplex: "half",
      });
    const search = (input) => post({ request: makeRequest(input) });
    const body = JSON.stringify({
      username: "https://www.instagram.com/PublicCreator/reels/",
    });
    const readLine = async (reader) =>
      JSON.parse(new TextDecoder().decode((await reader.read()).value));

    const response = await search({ body });
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get("content-type"),
      "application/x-ndjson; charset=utf-8",
    );
    assert.equal(
      response.headers.get("cache-control"),
      "no-store, no-transform",
    );
    const reader = response.body.getReader();
    assert.deepEqual(await readLine(reader), {
      type: "progress",
      progress: { stage: "profile" },
    });
    const first = calls.shift();
    assert.equal(first.username, "publiccreator");
    assert.equal(first.refresh, false);
    first.publish({ stage: "collecting", found: 4 });
    assert.deepEqual(await readLine(reader), {
      type: "progress",
      progress: { stage: "collecting", found: 4 },
    });
    const result = { ok: false, error: "공개 게시물이 없어요." };
    first.resolve(result);
    assert.deepEqual(await readLine(reader), {
      type: "result",
      response: result,
    });
    assert.equal((await reader.read()).done, true);
    first.publish({ stage: "summarizing" });

    const aborted = new AbortController();
    const active = (
      await search({ body, signal: aborted.signal })
    ).body.getReader();
    await readLine(active);
    const disconnected = calls.shift();
    aborted.abort();
    disconnected.publish({ stage: "collecting", found: 8 });
    disconnected.resolve(result);
    assert.equal((await active.read()).done, true);
    assert.equal((await search({ body, signal: aborted.signal })).status, 499);

    const canceled = (await search({ body })).body.getReader();
    await readLine(canceled);
    const canceledCall = calls.shift();
    await canceled.cancel();
    canceledCall.publish({ stage: "collecting", found: 9 });
    canceledCall.reject(new Error("internal error"));
    await setImmediate();

    const failed = (await search({ body })).body.getReader();
    await readLine(failed);
    calls.shift().reject(new Error("internal error"));
    const failure = await readLine(failed);
    assert.equal(failure.type, "result");
    assert.equal(failure.response.ok, false);
    assert.doesNotMatch(failure.response.error, /internal error/);
    assert.equal((await failed.read()).done, true);

    const cached = await search({
      body: JSON.stringify({ username: "cached" }),
    });
    const cachedEvent = JSON.parse(await cached.text());
    assert.equal(cachedEvent.type, "result");
    assert.equal(cachedEvent.response.analysis.cached, true);
    const refreshed = await search({
      body: JSON.stringify({ username: "cached", refresh: true }),
    });
    const freshReader = refreshed.body.getReader();
    assert.equal((await readLine(freshReader)).type, "progress");
    const freshCall = calls.shift();
    assert.equal(freshCall.refresh, true);
    freshCall.resolve(result);
    assert.deepEqual(await readLine(freshReader), {
      type: "result",
      response: result,
    });

    for (const [input, status] of [
      [{ body, type: "text/plain" }, 415],
      [{ body: '{"username":' }, 400],
      [{ body: '{"username":[[["creator"]]]}' }, 400],
      [{ body: '{"username":"creator","other":{"x":true}}' }, 400],
      [{ body: '{"username":"creator","refresh":"true"}' }, 400],
      [{ body: '{"username":"creator","refresh":null}' }, 400],
      [{ body: JSON.stringify({ username: "a".repeat(241) }) }, 400],
      [{ body: " ".repeat(2049) + body }, 413],
    ]) {
      const denied = await search(input);
      assert.equal(denied.status, status);
      const event = JSON.parse(await denied.text());
      assert.equal(event.type, "result");
      assert.equal(event.response.ok, false);
    }

    const { prepareDiscoverySearch } = await server.ssrLoadModule(
      "/src/lib/instagram/discovery-api.ts",
    );
    t.mock.method(Date, "now", () => 1_800_000_000_000);
    const ip = "198.51.100.2";
    for (let index = 0; index < 12; index++) {
      assert.equal(
        prepareDiscoverySearch(makeRequest({ body, ip }), JSON.parse(body)).ok,
        true,
      );
    }
    const limited = await search({ body, ip });
    assert.equal(limited.status, 429);
    assert.equal(JSON.parse(await limited.text()).response.ok, false);
    assert.equal(calls.length, 0);
  } finally {
    delete globalThis.__testDiscoveryStream;
    await server.close();
  }
});

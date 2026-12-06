import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import {
  createRosterTickClient,
  runRosterScheduler,
} from "./run-lens-discovery-roster.mjs";

test("roster tick claims one task, reuses known metrics, and pauses on lost access", async () => {
  const server = await createServer({
    configFile: false,
    envDir: false,
    resolve: {
      alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) },
    },
    server: { middlewareMode: true, ws: false, watch: null },
  });
  try {
    const { executeDiscoveryRosterTick, authorizedDiscoveryRosterTick } =
      await server.ssrLoadModule(
        "/src/lib/instagram/discovery-roster-tick.server.ts",
      );
    assert.equal(authorizedDiscoveryRosterTick(null, ["clock-token"]), false);
    assert.equal(
      authorizedDiscoveryRosterTick("Bearer clock-token", []),
      false,
    );
    assert.equal(
      authorizedDiscoveryRosterTick("Bearer wrong-token", ["clock-token"]),
      false,
    );
    assert.equal(
      authorizedDiscoveryRosterTick("Bearer clock-token", [
        "clock-token",
        "other-token",
      ]),
      true,
    );
    const source = {
      runId: "one",
      kind: "following",
      username: "hseoww",
      leaseId: "lease",
      attempts: 1,
    };
    const target = { ...source, kind: "lookup", username: "example" };
    const metrics = {
      followers: 100,
      posts: 4,
      collected: 1,
      likes: 3,
      comments: 0,
      views: null,
      analysisCoverage: 0.25,
    };
    const outcomes = [];
    const calls = [];
    const deps = {
      configured: true,
      async claim(allowed) {
        calls.push(["claim", allowed]);
        return source;
      },
      async finish(job, result, publication) {
        outcomes.push([job, result, publication]);
        return true;
      },
      async cachedMetrics() {
        return null;
      },
      async claimAnalysis() {
        return true;
      },
      async releaseAnalysis() {},
      async mainRestricted() {
        return false;
      },
      async browser(kind, username) {
        calls.push([kind, username]);
        return {
          state: "ready",
          outcome: "following",
          following: {
            handles: [
              "@EXAMPLE",
              "example",
              "not valid",
              "https://instagram.com/other",
            ],
            total: 9,
            complete: false,
          },
        };
      },
    };
    assert.deepEqual(await executeDiscoveryRosterTick(deps), {
      state: "processed",
      kind: "following",
    });
    assert.equal(outcomes.at(-1)[1].state, "partial");
    assert.deepEqual(outcomes.at(-1)[1].handles, ["example", "other"]);
    assert.deepEqual(calls, [
      ["claim", true],
      ["following", "hseoww"],
    ]);

    const targetDeps = { ...deps, claim: async () => target };
    const noBrowser = () => assert.fail("No browser call is expected");
    assert.deepEqual(
      await executeDiscoveryRosterTick({
        ...targetDeps,
        claimAnalysis: async () => false,
        browser: noBrowser,
      }),
      { state: "deferred", kind: "lookup" },
    );
    let sharedReads = 0;
    assert.deepEqual(
      await executeDiscoveryRosterTick({
        ...targetDeps,
        claimAnalysis: async () => false,
        browser: noBrowser,
        cachedMetrics: async () =>
          ++sharedReads === 1
            ? null
            : { metrics, analyzedAt: "2026-12-06T12:00:00.000Z" },
      }),
      { state: "processed", kind: "lookup" },
    );
    assert.deepEqual(
      await executeDiscoveryRosterTick({
        ...targetDeps,
        cachedMetrics: async () => ({
          metrics,
          analyzedAt: "2026-12-06T12:00:00.000Z",
        }),
        browser: noBrowser,
      }),
      { state: "processed", kind: "lookup" },
    );
    assert.equal(outcomes.at(-1)[1].metrics.views, null);
    assert.deepEqual(
      await executeDiscoveryRosterTick({
        ...targetDeps,
        mainRestricted: async () => true,
        browser: noBrowser,
      }),
      { state: "paused", kind: "lookup" },
    );
    assert.equal(outcomes.at(-1)[1].pause, true);
    assert.deepEqual(
      await executeDiscoveryRosterTick({
        ...targetDeps,
        browser: async () => ({ state: "busy" }),
      }),
      { state: "deferred", kind: "lookup" },
    );
    assert.equal(outcomes.at(-1)[1].pause, false);
    assert.deepEqual(
      await executeDiscoveryRosterTick({
        ...targetDeps,
        browser: async () => ({ state: "restricted" }),
      }),
      { state: "paused", kind: "lookup" },
    );
    assert.equal(outcomes.at(-1)[1].retryAfterSeconds, 300);
    assert.deepEqual(
      await executeDiscoveryRosterTick({
        ...targetDeps,
        browser: async () => ({ state: "ready", outcome: "private" }),
      }),
      { state: "processed", kind: "lookup" },
    );
    assert.equal(outcomes.at(-1)[1].clearMetrics, true);
    assert.deepEqual(outcomes.at(-1)[2], { kind: "private" });
    const fresh = {
      source: "browser",
      username: "example",
      avatarUrl: null,
      followers: 100,
      following: null,
      mediaCount: 4,
      items: [],
      reelsUnavailable: false,
    };
    const permits = [];
    assert.deepEqual(
      await executeDiscoveryRosterTick({
        ...targetDeps,
        claimAnalysis: async (...args) => {
          permits.push(args);
          return true;
        },
        releaseAnalysis: async (...args) => {
          permits.push(args);
        },
        browser: async () => ({
          state: "ready",
          outcome: "found",
          result: fresh,
        }),
      }),
      { state: "processed", kind: "lookup" },
    );
    assert.deepEqual(permits, [
      ["example", "lease", false],
      ["example", "lease", false],
    ]);
    assert.deepEqual(outcomes.at(-1)[2], { kind: "public", result: fresh });
    assert.deepEqual(
      await executeDiscoveryRosterTick({
        ...deps,
        configured: false,
        browser: noBrowser,
      }),
      { state: "unconfigured" },
    );
    assert.deepEqual(calls.at(-1), ["claim", false]);
  } finally {
    await server.close();
  }
});

test("background clock sends its secret only to the chosen HTTPS endpoint and never follows redirects", async () => {
  const calls = [];
  const secret = "sample-fixture-token";
  const client = createRosterTickClient({
    baseUrl: "https://www.lens4u.here/admin",
    secret,
    async request(url, options) {
      calls.push([url.href, options]);
      return Response.json({ state: "processed" });
    },
  });
  const signal = new AbortController().signal;
  const logs = [];
  assert.equal(
    await runRosterScheduler({
      tick: client,
      once: true,
      signal,
      log: (line) => logs.push(line),
    }),
    0,
  );
  assert.equal(
    calls[0][0],
    "https://www.lens4u.here/api/cron/discovery-roster",
  );
  assert.equal(calls[0][1].headers.Authorization, `Bearer ${secret}`);
  assert.equal(calls[0][1].redirect, "error");
  assert.ok(logs.every((line) => !line.includes(secret)));
  assert.throws(
    () => createRosterTickClient({ baseUrl: "http://www.lens4u.here", secret }),
    /HTTPS/,
  );
  assert.throws(
    () =>
      createRosterTickClient({
        baseUrl: "https://username@example.com",
        secret,
      }),
    /HTTPS/,
  );
  assert.equal(
    await runRosterScheduler({
      tick: async () => "unauthorized",
      once: false,
      signal,
      log() {},
    }),
    1,
  );
});

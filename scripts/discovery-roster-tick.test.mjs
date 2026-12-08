import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import {
  createRosterTickClient,
  runRosterScheduler,
} from "./run-lens-discovery-roster.mjs";

function createTickTestServer() {
  return createServer({
    configFile: false,
    envDir: false,
    resolve: {
      alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) },
    },
    server: { middlewareMode: true, ws: false, watch: null },
  });
}

test("roster tick claims one task, reuses known metrics, and pauses on lost access", async () => {
  const server = await createTickTestServer();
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
      followers: 5_000,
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
      async hasPendingWork() {
        return false;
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
    assert.deepEqual(
      await executeDiscoveryRosterTick({
        ...deps,
        claim: async () => null,
        hasPendingWork: async () => true,
      }),
      { state: "deferred" },
    );
    assert.deepEqual(
      await executeDiscoveryRosterTick({ ...deps, claim: async () => null }),
      { state: "idle" },
    );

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
    for (const [attempts, retryAfterSeconds] of [
      [1, 5],
      [2, 10],
      [3, 20],
      [4, 40],
      [5, 60],
      [10_000, 60],
    ]) {
      const claim = { ...target, attempts };
      assert.deepEqual(
        await executeDiscoveryRosterTick({
          ...targetDeps,
          claim: async () => claim,
          browser: async () => ({ state: "session_rollover" }),
        }),
        { state: "deferred", kind: "lookup" },
        `Session rollover attempt ${attempts} should stay queued, not pause the run`,
      );
      const [finishedClaim, outcome, publication] = outcomes.at(-1);
      assert.equal(finishedClaim, claim);
      assert.equal(outcome.state, "retry");
      assert.equal(outcome.pause, false);
      assert.equal(outcome.retryAfterSeconds, retryAfterSeconds);
      assert.equal(publication, undefined);
    }
    for (const [state, retryAfterSeconds] of [
      ["needs_login", 60],
      ["restricted", 300],
      ["offline", 60],
      ["account_not_eligible", 60],
    ]) {
      assert.deepEqual(
        await executeDiscoveryRosterTick({
          ...targetDeps,
          browser: async () => ({ state }),
        }),
        { state: "paused", kind: "lookup" },
        `${state} should still require an operator to resume`,
      );
      assert.equal(outcomes.at(-1)[1].pause, true);
      assert.equal(outcomes.at(-1)[1].retryAfterSeconds, retryAfterSeconds);
    }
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
      followers: 5_000,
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

test("roster batch gates cached and live lookups at 5,000 without publishing or clearing skipped analyses", async (t) => {
  const server = await createTickTestServer();
  try {
    const { executeDiscoveryRosterTick } = await server.ssrLoadModule(
      "/src/lib/instagram/discovery-roster-tick.server.ts",
    );
    const { DISCOVERY_ROSTER_MIN_FOLLOWERS } = await server.ssrLoadModule(
      "/src/lib/instagram/discovery-roster-types.ts",
    );
    assert.equal(DISCOVERY_ROSTER_MIN_FOLLOWERS, 5_000);
    const target = {
      runId: "one",
      kind: "lookup",
      username: "example",
      leaseId: "lease",
      attempts: 1,
    };
    const analyzedAt = "2026-12-06T12:00:00.000Z";
    const minimumMessage = "팔로워 5,000명 미만이라 건너뛰었어요.";
    const unverifiedMessage = "팔로워 수를 확인하지 못해 건너뛰었어요.";
    const saved = (followers) => ({
      metrics: {
        followers,
        posts: 4,
        collected: 2,
        likes: 3,
        comments: 0,
        views: null,
        analysisCoverage: 0.5,
      },
      analyzedAt,
    });
    const result = (followers) => ({
      source: "browser",
      username: target.username,
      followers,
      avatarUrl: null,
      following: null,
      mediaCount: 4,
      items: [],
      reelsUnavailable: false,
    });

    async function check({ cache = [], browserOutcome, permit = true }) {
      let reads = 0;
      const calls = [];
      let finished;
      const tick = await executeDiscoveryRosterTick({
        configured: true,
        claim: async () => target,
        hasPendingWork: async () => false,
        async cachedMetrics(username) {
          calls.push(["cache", username]);
          return cache[reads++] ?? null;
        },
        async claimAnalysis(...args) {
          calls.push(["claim", ...args]);
          return permit;
        },
        async releaseAnalysis(...args) {
          calls.push(["release", ...args]);
        },
        async mainRestricted() {
          calls.push(["main-restriction"]);
          return false;
        },
        async browser(...args) {
          calls.push(["browser", ...args]);
          return browserOutcome;
        },
        async finish(claimed, outcome, publication) {
          finished = [claimed, outcome, publication];
          return true;
        },
        now: () => analyzedAt,
      });
      assert.deepEqual(tick, { state: "processed", kind: "lookup" });
      return { calls, finished };
    }

    await t.test(
      "cached below-minimum, zero, and missing counts stop before taking a browser lease",
      async () => {
        for (const [followers, message] of [
          [4_999, minimumMessage],
          [0, minimumMessage],
          [null, unverifiedMessage],
          [-1, unverifiedMessage],
          [4_999.5, unverifiedMessage],
        ]) {
          assert.deepEqual(await check({ cache: [saved(followers)] }), {
            calls: [["cache", "example"]],
            finished: [target, { state: "skipped", message }, undefined],
          });
        }
        // A concurrent manual lookup can finish between the first cache read
        // and the failed refresh-lease attempt. Apply the same gate to its data.
        const independentlyCached = await check({
          cache: [null, saved(4_999)],
          permit: false,
        });
        assert.deepEqual(independentlyCached, {
          calls: [
            ["cache", "example"],
            ["main-restriction"],
            ["claim", "example", "lease", false],
            ["cache", "example"],
          ],
          finished: [
            target,
            { state: "skipped", message: minimumMessage },
            undefined,
          ],
        });
      },
    );

    await t.test(
      "worker early skips and stale found results cannot publish or clear previous metrics",
      async () => {
        for (const [browserOutcome, message] of [
          [
            { state: "ready", outcome: "below_follower_minimum", followers: 0 },
            minimumMessage,
          ],
          [
            {
              state: "ready",
              outcome: "below_follower_minimum",
              followers: 4_999,
            },
            minimumMessage,
          ],
          [
            { state: "ready", outcome: "followers_unverified" },
            unverifiedMessage,
          ],
          [
            { state: "ready", outcome: "found", result: result(4_999) },
            minimumMessage,
          ],
          [
            { state: "ready", outcome: "found", result: result(null) },
            unverifiedMessage,
          ],
        ]) {
          assert.deepEqual(await check({ browserOutcome }), {
            calls: [
              ["cache", "example"],
              ["main-restriction"],
              ["claim", "example", "lease", false],
              ["browser", "lookup", "example"],
              ["release", "example", "lease", false],
            ],
            finished: [target, { state: "skipped", message }, undefined],
          });
        }
      },
    );

    await t.test(
      "an exact 5,000 can reuse or publish the ordinary analysis",
      async () => {
        const cached = saved(5_000);
        assert.deepEqual(await check({ cache: [cached] }), {
          calls: [["cache", "example"]],
          finished: [
            target,
            {
              state: "done",
              ...cached,
              message: "24시간 이내 분석을 재사용했어요.",
            },
            undefined,
          ],
        });
        const fresh = result(5_000);
        const { finished, calls } = await check({
          browserOutcome: { state: "ready", outcome: "found", result: fresh },
        });
        assert.equal(finished[1].state, "done");
        assert.equal(finished[1].metrics.followers, 5_000);
        assert.deepEqual(finished[2], { kind: "public", result: fresh });
        assert.deepEqual(calls.at(-1), ["release", "example", "lease", false]);
      },
    );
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

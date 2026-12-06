import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const cacheDir = mkdtempSync(join(tmpdir(), "lens-compare-queue-"));
const vite = await createServer({
  configFile: false,
  envDir: false,
  cacheDir,
  optimizeDeps: { noDiscovery: true, include: [] },
  resolve: {
    alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) },
  },
  server: { middlewareMode: true, ws: false, watch: null },
});
const { runComparisonQueue } = await vite.ssrLoadModule(
  "/src/components/explorer-comparison-queue.ts",
);
const { DISCOVERY_COMPARISON_GAP_MS } = await vite.ssrLoadModule(
  "/src/lib/instagram/discovery.ts",
);

after(async () => {
  await vite.close();
  rmSync(cacheDir, { recursive: true, force: true });
});

const failure = (username, reason) => ({
  ok: false,
  username,
  reason,
  error: "Fixture lookup not available.",
});
const success = (username) => ({
  ok: true,
  result: { username, items: [] },
});

test("one busy retry and one later account stay serial with a full completion-to-start gap", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const controller = new AbortController();
  const states = [];
  const calls = [];
  let concurrent = 0;
  let maxConcurrent = 0;
  const lookup = async (username, publish, signal, options) => {
    assert.equal(signal, controller.signal);
    assert.deepEqual(options, { refresh: false });
    calls.push(username);
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    publish({ stage: "profile" });
    await setImmediate();
    concurrent -= 1;
    return calls.length === 1 ? failure(username, "busy") : success(username);
  };
  const pending = runComparisonQueue(
    ["alpha", "beta"],
    controller.signal,
    (username, event) => states.push([username, event.state]),
    lookup,
  );

  await setImmediate();
  assert.deepEqual(calls, ["alpha"]);
  assert.ok(states.some(([, state]) => state === "retrying"));
  assert.ok(DISCOVERY_COMPARISON_GAP_MS >= 2_200);
  t.mock.timers.tick(DISCOVERY_COMPARISON_GAP_MS - 1);
  await setImmediate();
  assert.deepEqual(calls, ["alpha"]);
  t.mock.timers.tick(1);
  await setImmediate();
  await setImmediate();
  assert.deepEqual(calls, ["alpha", "alpha"]);

  t.mock.timers.tick(DISCOVERY_COMPARISON_GAP_MS - 1);
  await setImmediate();
  assert.deepEqual(calls, ["alpha", "alpha"]);
  t.mock.timers.tick(1);
  await pending;
  assert.deepEqual(calls, ["alpha", "alpha", "beta"]);
  assert.equal(maxConcurrent, 1);
  assert.deepEqual(
    states.filter(([, state]) => state === "retrying" || state === "done"),
    [
      ["alpha", "retrying"],
      ["alpha", "done"],
      ["beta", "done"],
    ],
  );
});

test("a second busy result is final for that row", async () => {
  const calls = [];
  const results = [];
  let pauses = 0;
  await runComparisonQueue(
    ["alpha", "beta"],
    new AbortController().signal,
    (username, event) => {
      if (event.state === "done") results.push([username, event.response]);
    },
    async (username) => {
      calls.push(username);
      return username === "alpha"
        ? failure(username, "busy")
        : success(username);
    },
    async () => {
      pauses += 1;
      return true;
    },
  );
  assert.deepEqual(calls, ["alpha", "alpha", "beta"]);
  assert.equal(pauses, 2);
  assert.equal(results[0][1].reason, "busy");
  assert.equal(results[1][1].ok, true);
});

test("access restriction and rate limit halt the queue without retries", async () => {
  for (const reason of ["restricted", "rate_limited"]) {
    const calls = [];
    const states = [];
    await runComparisonQueue(
      ["alpha", "beta"],
      new AbortController().signal,
      (_, event) => states.push(event.state),
      async (username) => {
        calls.push(username);
        return failure(username, reason);
      },
      async () =>
        assert.fail("Terminal outcomes must not schedule another attempt"),
    );
    assert.deepEqual(calls, ["alpha"]);
    assert.deepEqual(states, ["looking", "done"]);
  }
});

test("a private or failed account is not retried and does not block another account", async () => {
  for (const reason of ["private", "transport error"]) {
    const calls = [];
    let pauses = 0;
    const states = [];
    await runComparisonQueue(
      ["alpha", "beta"],
      new AbortController().signal,
      (_, event) => states.push(event.state),
      async (username) => {
        calls.push(username);
        if (username === "beta") return success(username);
        if (reason === "transport error") throw new Error(reason);
        return failure(username, reason);
      },
      async () => {
        pauses += 1;
        return true;
      },
    );
    assert.deepEqual(calls, ["alpha", "beta"]);
    assert.equal(pauses, 1);
    assert.deepEqual(states, ["looking", "done", "looking", "done"]);
  }
});

test("abort stops a scheduled retry and ignores a late result", async () => {
  const controller = new AbortController();
  const calls = [];
  await runComparisonQueue(
    ["alpha", "beta"],
    controller.signal,
    (_, event) => {
      if (event.state === "retrying") controller.abort();
    },
    async (username) => {
      calls.push(username);
      return failure(username, "busy");
    },
  );
  assert.deepEqual(calls, ["alpha"]);

  const active = new AbortController();
  const events = [];
  await runComparisonQueue(
    ["alpha", "beta"],
    active.signal,
    (_, event) => events.push(event.state),
    async (username, progress) => {
      active.abort();
      progress({ stage: "summarizing" });
      return success(username);
    },
    async () => assert.fail("An aborted queue must not continue"),
  );
  assert.deepEqual(events, ["looking"]);
});

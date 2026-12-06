import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const path = "/api/cron/discovery-roster-wake";
const origin = "https://lens-wake-fixture.invalid";
const current = "cf100000-1821-4012-8a91-100000000001";
const expired = "cf100000-1821-4012-8a91-100000000002";
const unknown = "cf100000-1821-4012-8a91-100000000003";
const racing = "cf100000-1821-4012-8a91-100000000004";
const failed = "cf100000-1821-4012-8a91-100000000005";
const fixtureKey = "__lensRosterWakeRouteFixture";

test("backup roster wake accepts one-use tickets and never runs work for denied requests", async (t) => {
  const server = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    envDir: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, watch: null },
    plugins: [
      {
        name: "isolated-roster-wake-route",
        enforce: "pre",
        resolveId(id) {
          if (id.includes("discovery-roster-tick.server"))
            return "\0wake-fixture-tick";
          if (id.includes("discovery-roster.server"))
            return "\0wake-fixture-store";
          return null;
        },
        load(id) {
          if (id === "\0wake-fixture-tick")
            return `export const runDiscoveryRosterTick =
              (...args) => globalThis.${fixtureKey}.run(...args);`;
          if (id === "\0wake-fixture-store")
            return `export const consumeDiscoveryRosterWakeTicket =
              (...args) => globalThis.${fixtureKey}.consume(...args);`;
          return null;
        },
      },
    ],
  });
  const timestamp = 1_800_000_000_000;
  const tickets = new Map([
    [current, timestamp + 60_000],
    [expired, timestamp - 1],
    [racing, timestamp + 60_000],
    [failed, timestamp + 60_000],
  ]);
  const calls = [];
  let tickFails = false;
  const processed = { state: "processed", kind: "lookup" };
  globalThis[fixtureKey] = {
    async consume(ticket) {
      const key = ticket.toLowerCase();
      calls.push(["consume", key]);
      const expiry = tickets.get(key);
      if (expiry === undefined || expiry <= timestamp) return false;
      tickets.delete(key);
      return true;
    },
    async run(source) {
      calls.push(["run", source]);
      if (tickFails) throw new Error(`internal fixture error ${failed}`);
      return processed;
    },
  };
  const fetch = globalThis.fetch;
  const warn = console.warn;
  const diagnostics = [];
  globalThis.fetch = () => assert.fail("Wake route cannot contact the network");
  console.warn = (...args) => diagnostics.push(args);
  try {
    const { Route } = await server.ssrLoadModule(
      "/src/routes/api/cron/discovery-roster-wake.ts",
    );
    assert.deepEqual(Object.keys(Route.options.server.handlers), ["POST"]);
    const post = Route.options.server.handlers.POST;
    const request = (authorization, options = {}) =>
      post({
        request: new Request(`${origin}${path}${options.query ?? ""}`, {
          method: "POST",
          headers: authorization == null ? undefined : { authorization },
          body: options.body,
        }),
      });
    const wake = (ticket) => request(`Bearer ${ticket}`);
    async function expectResponse(response, status, body) {
      assert.equal(response.status, status);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.match(
        response.headers.get("content-type") ?? "",
        /^application\/json\b/i,
      );
      assert.deepEqual(await response.json(), body);
    }

    await t.test(
      "missing, malformed and misplaced credentials are rejected before ticket access",
      async () => {
        for (const authorization of [
          null,
          `Basic ${current}`,
          "Bearer nope",
          "Bearer cf100000-1821-1012-8a91-100000000001",
          "Bearer cf100000-1821-4012-7a91-100000000001",
          `Bearer ${current},${current}`,
        ]) {
          await expectResponse(await request(authorization), 401, {
            state: "unauthorized",
          });
        }
        await expectResponse(
          await request(null, {
            query: `?ticket=${current}`,
            body: JSON.stringify({ ticket: current }),
          }),
          401,
          { state: "unauthorized" },
        );
        assert.deepEqual(calls, []);
      },
    );

    await t.test(
      "expired and unknown tickets cannot run the backup queue",
      async () => {
        calls.length = 0;
        for (const ticket of [expired, unknown]) {
          await expectResponse(await wake(ticket), 401, {
            state: "unauthorized",
          });
        }
        assert.deepEqual(calls, [
          ["consume", expired],
          ["consume", unknown],
        ]);
      },
    );

    await t.test(
      "one current ticket calls backup once and denies replay",
      async () => {
        calls.length = 0;
        await expectResponse(await wake(current.toUpperCase()), 200, processed);
        await expectResponse(await wake(current), 401, {
          state: "unauthorized",
        });
        assert.deepEqual(calls, [
          ["consume", current],
          ["run", "backup"],
          ["consume", current],
        ]);
      },
    );

    await t.test(
      "simultaneous replays cannot dispatch two backup ticks",
      async () => {
        calls.length = 0;
        const responses = await Promise.all([wake(racing), wake(racing)]);
        responses.sort((a, b) => a.status - b.status);
        await expectResponse(responses[0], 200, processed);
        await expectResponse(responses[1], 401, { state: "unauthorized" });
        assert.equal(calls.filter(([step]) => step === "consume").length, 2);
        assert.deepEqual(
          calls.filter(([step]) => step === "run"),
          [["run", "backup"]],
        );
      },
    );

    await t.test(
      "an internal error is sanitized and does not make a ticket reusable",
      async () => {
        calls.length = 0;
        tickFails = true;
        await expectResponse(await wake(failed), 503, { state: "unavailable" });
        await expectResponse(await wake(failed), 401, {
          state: "unauthorized",
        });
        assert.deepEqual(calls, [
          ["consume", failed],
          ["run", "backup"],
          ["consume", failed],
        ]);
        assert.ok(
          diagnostics.every((args) =>
            args.every((argument) => !String(argument).includes(failed)),
          ),
        );
      },
    );
  } finally {
    globalThis.fetch = fetch;
    console.warn = warn;
    delete globalThis[fixtureKey];
    await server.close();
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const origin = "https://lens-fixture.example.invalid";
const image =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AL+AD//Z";
const admin = { igUserId: "10001", isDemo: false };
const probeState = {
  mode: "signed_in_browser",
  state: "offline",
  lastCheckedAt: "2026-12-06T14:47:00.000Z",
  lastSuccessAt: null,
  lastDurationMs: 1200,
};
const pausedRun = {
  id: "roster-preview-fixture",
  state: "paused",
  createdAt: "2026-12-06T14:30:00.000Z",
  updatedAt: "2026-12-06T14:47:00.000Z",
  finishedAt: null,
  message: null,
  sources: [],
  progress: { total: 1, queued: 1, running: 0, done: 0, skipped: 0, failed: 0 },
  current: null,
};

const moduleSources = {
  start: `export const createServerFn = ({ method }) => {
    const withValidator = (validate) => ({
      validator: withValidator,
      handler: (handle) => Object.assign(
        ({ data } = {}) => handle({ data: validate(data) }), { method },
      ),
    });
    return withValidator((input) => input);
  };`,
  "start-server": `
    export const getRequest = () => globalThis.__rosterPreviewMock.request;
    export const getRequestHeader = (key) => getRequest().headers.get(key) ?? undefined;
    export const getRequestHeaders = () => Object.fromEntries(getRequest().headers);
    export const getRequestUrl = () => new URL(getRequest().url);
    export const setResponseHeader = (key, value) => globalThis.__rosterPreviewMock.headers.set(key, value);
    export const setResponseStatus = (value) => { globalThis.__rosterPreviewMock.code = value; };
  `,
  auth: `export const optionalUser = async () => globalThis.__rosterPreviewMock.user;`,
  browser: `
    export const getBatchDiscoveryBrowserStatus = async () => globalThis.__rosterPreviewMock.worker;
    export const runBatchDiscoveryBrowserPreview = async () => {
      globalThis.__rosterPreviewMock.launches += 1;
      return globalThis.__rosterPreviewMock.browserResult;
    };
    export const runBatchDiscoveryBrowser = () => { throw Error("preview must not do a worker probe or lookup"); };
  `,
  roster: `
    export const getDiscoveryRosterState = async () => ({
      run: globalThis.__rosterPreviewMock.run,
      lastTickAt: "2026-12-06T14:45:00.000Z",
    });
    export const controlDiscoveryRosterRun = () => { throw Error("preview must not control the queue"); };
  `,
  clock: `export const discoveryRosterSchedulerConfigured = () => true;`,
};

const replacement = {
  "@tanstack/react-start": "start",
  "@tanstack/react-start/server": "start-server",
  "@/lib/hypeup/actions.server": "auth",
  "./discovery-sandbox.server": "browser",
  "./discovery-roster.server": "roster",
  "./discovery-roster-tick.server": "clock",
};

test("roster browser preview is authenticated, isolated from work, and never cached", async (t) => {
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
        name: "roster-preview-server-function-fixture",
        enforce: "pre",
        resolveId(id) {
          const key = Object.hasOwn(replacement, id) ? replacement[id] : null;
          if (key) return `\0roster-preview-fixture:${key}`;
          if (id.endsWith("/lib/hypeup/actions.server"))
            return "\0roster-preview-fixture:auth";
          return null;
        },
        load(id) {
          const prefix = "\0roster-preview-fixture:";
          return id.startsWith(prefix)
            ? (moduleSources[id.slice(prefix.length)] ?? null)
            : null;
        },
      },
    ],
  });
  const state = {};
  const previousAllowlist = process.env.IG_DISCOVERY_ADMIN_IG_IDS;
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  process.env.IG_DISCOVERY_ADMIN_IG_IDS = `invalid, ${admin.igUserId}`;
  globalThis.__rosterPreviewMock = state;
  globalThis.fetch = () => {
    fetches += 1;
    throw new Error("Roster preview fixture must not send requests");
  };
  try {
    const { inspectDiscoveryRosterAdminBrowser: preview } =
      await server.ssrLoadModule(
        "/src/lib/instagram/discovery-roster-admin-api.ts",
      );
    assert.equal(preview.method, "POST");

    function setup(overrides = {}, headers = {}) {
      Object.assign(state, {
        headers: new Headers(),
        code: 200,
        user: admin,
        worker: { ...probeState },
        run: { ...pausedRun },
        launches: 0,
        browserResult: { state: "ready", outcome: "browser_preview", image },
        request: new Request(`${origin}/_serverFn/fixture`, {
          method: "POST",
          headers: { origin, "sec-fetch-site": "same-origin", ...headers },
        }),
        ...overrides,
      });
    }

    async function expectRejected(code, launches = 0) {
      await assert.rejects(preview());
      assert.equal(state.code, code);
      assert.equal(state.headers.get("cache-control"), "private, no-store");
      assert.equal(state.launches, launches);
    }

    await t.test(
      "rejects anonymous, unlisted, and demo accounts before launch",
      async () => {
        for (const user of [
          null,
          { igUserId: "10002", isDemo: false },
          { ...admin, isDemo: true },
        ]) {
          setup({ user });
          await expectRejected(404);
        }
      },
    );

    await t.test(
      "rejects sibling or foreign origins before launch",
      async () => {
        setup({}, { "sec-fetch-site": "same-site" });
        await expectRejected(403);
        setup({}, { "sec-fetch-site": "cross-site" });
        await expectRejected(403);
        setup({}, { origin: "https://sibling.example.invalid" });
        await expectRejected(403);
      },
    );

    await t.test(
      "refuses running work, an in-flight paused job, and an unavailable worker",
      async () => {
        setup({ run: { ...pausedRun, state: "running" } });
        await expectRejected(409);
        setup({
          run: {
            ...pausedRun,
            current: { kind: "lookup", username: "example" },
          },
        });
        await expectRejected(409);
        setup({
          worker: {
            ...probeState,
            mode: "not_configured",
            state: "unconfigured",
          },
        });
        await expectRejected(409);
        setup({ worker: { ...probeState, state: "searching" } });
        await expectRejected(409);
      },
    );

    await t.test(
      "surfaces a concurrently acquired browser lock without an image",
      async () => {
        setup({ browserResult: { state: "busy" } });
        await expectRejected(409, 1);
      },
    );

    await t.test("reports a failed capture without an image", async () => {
      for (const browserState of [
        "needs_login",
        "restricted",
        "account_not_eligible",
        "offline",
      ]) {
        setup({
          browserResult: {
            state: browserState,
            outcome: "browser_preview",
            image: null,
          },
        });
        const result = await preview();
        assert.deepEqual(result.preview, { state: browserState, image: null });
        assert.equal(state.headers.get("cache-control"), "private, no-store");
      }
    });

    await t.test(
      "returns a preview to an allowlisted admin without changing the paused queue",
      async () => {
        setup();
        const result = await preview();
        assert.equal(state.code, 200);
        assert.equal(state.headers.get("cache-control"), "private, no-store");
        assert.equal(state.launches, 1);
        assert.deepEqual(result.preview, { state: "ready", image });
        assert.deepEqual(result.status, {
          worker: probeState,
          scheduler: {
            configured: true,
            lastTickAt: "2026-12-06T14:45:00.000Z",
          },
          run: pausedRun,
        });
      },
    );
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = originalFetch;
    delete globalThis.__rosterPreviewMock;
    if (previousAllowlist === undefined)
      delete process.env.IG_DISCOVERY_ADMIN_IG_IDS;
    else process.env.IG_DISCOVERY_ADMIN_IG_IDS = previousAllowlist;
    await server.close();
  }
});

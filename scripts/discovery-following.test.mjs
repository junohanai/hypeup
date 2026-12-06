import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";
import { compileDiscoveryWorkerSources } from "./discovery-worker-source.mjs";

test("sandbox bundle includes the following collector and bounded configuration", () => {
  const files = Object.fromEntries(
    compileDiscoveryWorkerSources().map(({ name, content }) => [name, content]),
  );
  assert.match(
    files["discovery-sandbox-runner.mjs"],
    /from "\.\/discovery-following\.mjs"/,
  );
  assert.match(
    files["discovery-following.mjs"],
    /from "\.\/discovery-roster-types\.mjs"/,
  );
  assert.match(
    files["discovery-roster-types.mjs"],
    /DISCOVERY_ROSTER_FOLLOWING_LIMIT = 2_000/,
  );
});

const origin = "https://www.instagram.com";
const row = (name, content = name) =>
  `<li><a href="/${name}/">${content}</a></li>`;
const styles = `<style>
  body{font:16px Arial} [role=dialog]{width:300px;margin-top:12px}
  ul{height:96px;overflow:auto;padding:0} li{height:40px;list-style:none}
  li a{display:block;line-height:35px} h3{height:42px}
</style>`;
const fixture = (
  handle,
  count,
  rows,
  { wall = false, title = "", verifyChoice = false } = {},
) => `<!doctype html><meta charset="utf-8">
  ${styles}
  <header>
    ${verifyChoice ? '<button id="other-count" type="button">99 following</button>' : ""}
    <a id="following" href="/${handle}/following/" ${title ? `title="${title}"` : ""}>${count} following</a>
  </header>
  <main><a href="/outside_fixture/">outside_fixture</a></main>
  <div id="following-dialog" role="dialog" aria-labelledby="following-title" hidden>
    <h2 id="following-title">Following</h2><ul>${rows}</ul>
  </div>
  <script>
    document.querySelector('#other-count')?.addEventListener('click', () => {
      window.recordFollowingFixtureEvent('other-count', location.pathname);
    });
    document.querySelector('#following').addEventListener('click', (event) => {
      event.preventDefault(); history.pushState({}, '', event.currentTarget.href);
      document.querySelector('#following-dialog').hidden = false;
      ${verifyChoice ? "window.recordFollowingFixtureEvent('native-dialog', location.pathname);" : ""}
    });
    ${wall ? "document.querySelector('ul').addEventListener('scroll', () => { document.body.innerHTML = '<div>Try again later</div>' }, {once:true});" : ""}
  </script>`;

const relationshipControls = `
  <button type="button" data-relationship-action aria-haspopup="dialog">Following</button>
  <button type="button" data-relationship-action>Unfollow</button>
`;
const observeRelationshipControls = `
  document.querySelectorAll('[data-relationship-action]').forEach((button) => {
    button.addEventListener('click', () => {
      window.recordFollowingFixtureEvent('relationship-action', location.pathname);
    });
  });
`;

// Current profile UI may use a fragment to open the actual list in place.
const fragmentFixture = (rows) => `<!doctype html><meta charset="utf-8">
  ${styles}
  <header>${relationshipControls}</header>
  <main>
    <section aria-label="Profile counts">
      <a id="following" href="#" aria-label="5 following"><span title="5">5</span> following</a>
    </section>
  </main>
  <div id="following-dialog" role="dialog" aria-labelledby="following-title" hidden>
    <h2 id="following-title">Following</h2>
    <p id="loading" role="status">Loading</p>
    <ul id="accounts" aria-busy="true"></ul>
  </div>
  <script>
    ${observeRelationshipControls}
    const accounts = document.querySelector('#accounts');
    document.querySelector('#following').addEventListener('click', (event) => {
      event.preventDefault();
      document.querySelector('#following-dialog').hidden = false;
      window.recordFollowingFixtureEvent('fragment-dialog', location.pathname);
      setTimeout(() => {
        accounts.innerHTML = ${JSON.stringify(rows)};
        accounts.removeAttribute('aria-busy');
        document.querySelector('#loading').hidden = true;
        window.recordFollowingFixtureEvent('fragment-rows', location.pathname);
      }, 1100);
    });
    accounts.addEventListener('scroll', () => {
      if (accounts.scrollTop > 0)
        window.recordFollowingFixtureEvent('fragment-scroll', location.pathname);
    }, {once:true});
  </script>`;

const relationshipOnlyFixture = `<!doctype html><meta charset="utf-8">
  <header>
    <p>1,234 followers</p>
    ${relationshipControls}
  </header>
  <script>${observeRelationshipControls}</script>`;

function scrollerFixture(
  handles,
  { nested = false, append = [], outsideRecommendations = false } = {},
) {
  const rows = handles
    .map((handle) =>
      nested
        ? `<li><div class="row-wrapper"><a href="/${handle}/">${handle}</a></div></li>`
        : row(handle),
    )
    .join("");
  return `<!doctype html><meta charset="utf-8">
    ${styles}
    <style>
      #outer{height:112px;overflow-y:auto}
      #outer ul{height:auto;overflow:visible;margin:0}
      #inner,.row-wrapper{overflow-y:auto}
      .row-wrapper{height:40px}
    </style>
    <header><a id="following" href="#">${handles.length + append.length} following</a></header>
    <div id="following-dialog" role="dialog" aria-labelledby="following-title" hidden>
      <h2 id="following-title">Following</h2>
      ${outsideRecommendations ? '<section><h3>Suggested for you</h3><a href="/outside_suggestion/">outside_suggestion</a></section>' : ""}
      <div id="outer">
        ${nested ? '<div id="inner">' : ""}
        <ul id="accounts">${rows}</ul>
        ${nested ? "</div>" : ""}
      </div>
      <p id="loading" role="status" hidden>Loading accounts…</p>
    </div>
    <script>
      const outer = document.querySelector('#outer');
      const accounts = document.querySelector('#accounts');
      const inner = document.querySelector('#inner');
      const rowWrapper = document.querySelector('.row-wrapper');
      const delayed = ${JSON.stringify(append.map((handle) => row(handle)).join(""))};
      const emit = (name, detail) =>
        window.recordFollowingFixtureEvent(name, location.pathname, detail);
      document.querySelector('#following').addEventListener('click', (event) => {
        event.preventDefault();
        document.querySelector('#following-dialog').hidden = false;
        if (inner && rowWrapper) emit('scroller-geometry', {
          outerHeight: outer.clientHeight, outerScrollHeight: outer.scrollHeight,
          innerHeight: inner.clientHeight, innerScrollHeight: inner.scrollHeight,
          rowHeight: rowWrapper.clientHeight, rowScrollHeight: rowWrapper.scrollHeight,
        });
      });
      let reported = false;
      let waiting = false;
      outer.addEventListener('scroll', () => {
        if (!reported && outer.scrollTop > 0) {
          reported = true;
          emit('outer-scroll', { outer: outer.scrollTop, inner: inner?.scrollTop ?? 0, row: rowWrapper?.scrollTop ?? 0 });
        }
        if (!delayed || waiting || outer.scrollTop + outer.clientHeight < outer.scrollHeight - 2) return;
        waiting = true;
        const loading = document.querySelector('#loading');
        outer.setAttribute('aria-busy', 'true');
        loading.hidden = false;
        const startedAt = performance.now();
        emit('bottom-loading');
        setTimeout(() => {
          accounts.insertAdjacentHTML('beforeend', delayed);
          outer.removeAttribute('aria-busy');
          loading.hidden = true;
          emit('bottom-appended', performance.now() - startedAt);
        }, 1750);
      });
    </script>`;
}

test(
  "following handles native and delayed in-place dialogs without touching relationship controls or access walls",
  {
    skip:
      process.env.LENS_TEST_BROWSER !== "1" &&
      "Set LENS_TEST_BROWSER=1 to run the network-blocked Chromium fixture",
  },
  async (t) => {
    const all = [
      "fixture_alpha",
      "fixture_beta",
      "fixture_gamma",
      "fixture_delta",
      "fixture_epsilon",
    ];
    const completeRows = [
      row(all[0], `@${all[0].toUpperCase()}`),
      row(all[0]),
      row(all[1]),
      `<li><a href="https://unrelated.invalid/not_a_handle/">not_a_handle</a></li>`,
      `<li><a href="/p/test_slug/">test_slug</a></li>`,
      ...all.slice(2).map((name) => row(name)),
    ].join("");
    const partialRows = [
      row(all[0]),
      '<li hidden><a href="/hidden_row/">hidden_row</a></li>',
      '<li><span aria-label="Private account">Restricted row</span><a href="/private_row/">private_row</a></li>',
      row(all[1]),
      "<h3>Suggested for you</h3>",
      row("suggested_row"),
    ].join("");
    const nestedHandles = Array.from(
      { length: 16 },
      (_, index) => `nested_fixture_${index + 1}`,
    );
    const delayedHandles = Array.from(
      { length: 9 },
      (_, index) => `delayed_fixture_${index + 1}`,
    );
    const fixtures = new Map([
      [
        "/fixture_complete/",
        {
          body: fixture("fixture_complete", "5", completeRows, {
            title: "5",
            verifyChoice: true,
          }),
        },
      ],
      ["/fixture_fragment/", { body: fragmentFixture(completeRows) }],
      ["/fixture_relationship_only/", { body: relationshipOnlyFixture }],
      [
        "/fixture_partial/",
        { body: fixture("fixture_partial", "1.2K", partialRows) },
      ],
      [
        "/fixture_lock/",
        { body: fixture("fixture_lock", "9", completeRows, { wall: true }) },
      ],
      [
        "/fixture_private/",
        {
          body: `${fixture("fixture_private", "5", completeRows)}<p>This account is private</p>`,
        },
      ],
      [
        "/fixture_429/",
        { body: "Rate limited", status: 429, headers: { "retry-after": "21" } },
      ],
      [
        "/fixture_nested_overflow/",
        { body: scrollerFixture(nestedHandles, { nested: true }) },
      ],
      [
        "/fixture_delayed_bottom/",
        {
          body: scrollerFixture(delayedHandles.slice(0, 5), {
            append: delayedHandles.slice(5),
          }),
        },
      ],
      [
        "/fixture_outside_recs/",
        { body: scrollerFixture(all, { outsideRecommendations: true }) },
      ],
    ]);
    const server = await createServer({
      root: fileURLToPath(new URL("../", import.meta.url)),
      configFile: false,
      envDir: false,
      optimizeDeps: { noDiscovery: true, include: [] },
      server: { middlewareMode: true, ws: false, watch: null },
    });
    let browser;
    try {
      const { readDiscoveryFollowing } = await server.ssrLoadModule(
        "/src/lib/instagram/discovery-following.ts",
      );
      browser = await chromium.launch({
        args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
      });
      const context = await browser.newContext({
        viewport: { width: 620, height: 480 },
        serviceWorkers: "block",
      });
      const events = [];
      await context.exposeFunction(
        "recordFollowingFixtureEvent",
        (name, path, detail) =>
          events.push(
            detail === undefined ? [name, path] : [name, path, detail],
          ),
      );
      const visited = [];
      const rejected = [];
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        const reply = fixtures.get(url.pathname);
        if (
          !reply ||
          url.origin !== origin ||
          !route.request().isNavigationRequest()
        ) {
          rejected.push(url.pathname);
          return route.abort();
        }
        visited.push(url.pathname);
        await route.fulfill({
          status: 200,
          contentType: "text/html",
          ...reply,
        });
      });
      assert.deepEqual(
        await readDiscoveryFollowing(context, "fixture_complete", 5_000),
        { handles: all, total: 5, complete: true },
      );
      assert.deepEqual(
        await readDiscoveryFollowing(context, "fixture_fragment", 6_000),
        { handles: all, total: 5, complete: true },
      );
      await assert.rejects(
        readDiscoveryFollowing(context, "fixture_relationship_only", 6_000),
        { status: "unavailable" },
      );
      assert.deepEqual(
        await readDiscoveryFollowing(context, "fixture_partial", 5_000),
        { handles: all.slice(0, 2), total: null, complete: false },
      );
      await assert.rejects(
        readDiscoveryFollowing(context, "fixture_lock", 5_000),
        { status: "restricted" },
      );
      assert.deepEqual(events, [
        ["native-dialog", "/fixture_complete/following/"],
        ["fragment-dialog", "/fixture_fragment/"],
        ["fragment-rows", "/fixture_fragment/"],
        ["fragment-scroll", "/fixture_fragment/"],
      ]);
      await assert.rejects(
        readDiscoveryFollowing(context, "fixture_private", 5_000),
        { status: "private" },
      );
      await assert.rejects(
        readDiscoveryFollowing(context, "fixture_429", 5_000),
        { status: "restricted", retryAfterMs: 21_000 },
      );
      await t.test("scrolls past non-scrolling overflow wrappers", async () => {
        const actual = await readDiscoveryFollowing(
          context,
          "fixture_nested_overflow",
          8_000,
        );
        const path = "/fixture_nested_overflow/";
        const geometry = events.find(
          ([name, at]) => name === "scroller-geometry" && at === path,
        )?.[2];
        const scroll = events.find(
          ([name, at]) => name === "outer-scroll" && at === path,
        )?.[2];
        assert.ok(geometry);
        assert.equal(geometry.innerHeight, geometry.innerScrollHeight);
        assert.equal(geometry.rowHeight, geometry.rowScrollHeight);
        assert.ok(geometry.outerScrollHeight > geometry.outerHeight);
        assert.ok(scroll?.outer > 0, "Only the real outer viewport can scroll");
        assert.equal(scroll.inner, 0);
        assert.equal(scroll.row, 0);
        assert.deepEqual(actual, {
          handles: nestedHandles,
          total: nestedHandles.length,
          complete: true,
        });
      });
      await t.test(
        "keeps reading while the next bottom page loads",
        async () => {
          const actual = await readDiscoveryFollowing(
            context,
            "fixture_delayed_bottom",
            8_000,
          );
          const path = "/fixture_delayed_bottom/";
          assert.ok(
            events.some(
              ([name, at]) => name === "bottom-loading" && at === path,
            ),
          );
          const appended = events.find(
            ([name, at]) => name === "bottom-appended" && at === path,
          )?.[2];
          assert.ok(
            appended >= 1_650,
            "The next rows really appeared after the old idle cutoff",
          );
          assert.deepEqual(actual, {
            handles: delayedHandles,
            total: delayedHandles.length,
            complete: true,
          });
        },
      );
      await t.test(
        "ignores recommendations outside the account scroller",
        async () => {
          assert.deepEqual(
            await readDiscoveryFollowing(
              context,
              "fixture_outside_recs",
              8_000,
            ),
            { handles: all, total: all.length, complete: true },
          );
        },
      );
      assert.deepEqual(visited, [...fixtures.keys()]);
      assert.deepEqual(rejected, []);
    } finally {
      await Promise.all([browser?.close(), server.close()]);
    }
  },
);

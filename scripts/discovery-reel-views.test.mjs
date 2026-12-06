import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";

const origin = "https://www.instagram.com";
const profileUrl = `${origin}/collector_fixture/`;
const reelsUrl = `${profileUrl}reels/`;
const icon = (label = "View Count Icon") =>
  `<svg width="11" height="11"><title>${label}</title><circle cx="5" cy="5" r="4"/></svg>`;
const badge = (value, attributes = "") =>
  `<div class="badge" ${attributes}><span>${value}</span><i>${icon()}</i></div>`;
const evidence = (like = 12, comment = 3, hover = false) =>
  `<span class="engagement${hover ? " hover-only" : ""}"><b aria-label="${like} likes">${like}</b> <b aria-label="${comment} comments">${comment}</b></span>`;
const tile = (id, deepBadge = "", labels = "", kind = "reel") =>
  `<div class="tile" id="${id}"><div><div><div><a href="/${kind}/${id}/">${labels}</a></div></div></div>${deepBadge}</div>`;
const page = (contents, script = "") => `<!doctype html><meta charset="utf-8">
  <style>
    body{margin:0;padding:20px;font:16px Arial}
    main{display:grid;grid-template-columns:repeat(3,145px);gap:12px}
    header{grid-column:1/-1} a{position:relative;display:block;width:145px;height:95px;background:#ddd}
    .tile{position:relative}.engagement{position:absolute;top:8px;left:8px}
    .badge{position:absolute;left:8px;bottom:7px;pointer-events:none}
    .badge i{display:inline-block;margin-left:3px}.hover-only{display:none}
    a:hover .hover-only{display:block}.tile:has(a:hover) .resting{visibility:hidden}
    .inside-badge{position:absolute;left:8px;bottom:7px}
  </style><main>${contents}</main><script>${script}</script>`;

test(
  "visible Reel views survive nested layout, delayed and resting badges, and grid merge",
  {
    skip:
      process.env.LENS_TEST_BROWSER !== "1" &&
      "Set LENS_TEST_BROWSER=1 to run the isolated Chromium DOM fixture",
  },
  async () => {
    const profile = page(`<header>1.2K posts</header>
    ${tile("matched")}
    ${tile("profile_zero", badge("0"), evidence(4, 1))}
    ${tile("profile_empty", "", "", "p")}`);
    const reels = page(
      `<header>Reels</header>
    ${tile("matched", badge("12.4K"))}
    ${tile("profile_zero", "", evidence(4, 1))}
    ${tile("late", badge("1,456", 'id="late-badge" hidden'), evidence(30, 5, true))}
    ${tile("noise", `<div class="badge"><span>666</span>${icon("Play")}</div>${badge("7654321", "hidden")}`, evidence(9, 2))}
    ${tile("labeled", '<div class="badge" aria-label="조회수 321">321</div>', evidence(2, 1))}
    ${tile("singular", "", `<span class="inside-badge">${icon("Play")} <span>654</span></span>${evidence(7, 1)}`)}
    ${tile("rest", badge("789", 'id="rest-badge" hidden'), evidence(20, 6, true))}
    ${tile("view_first", badge("2,104", 'id="view-first-badge"'), evidence(30, 6))}`,
      `
    document.querySelector('#late a').addEventListener('mouseenter', () => {
      setTimeout(() => document.querySelector('#late-badge').hidden = false, 130);
    }, { once: true });
    const rest = document.querySelector('#rest-badge');
    rest.classList.add('resting');
    document.querySelector('#rest a').addEventListener('mouseleave', () => {
      setTimeout(() => rest.hidden = false, 40);
    }, { once: true });
    document.querySelectorAll('a').forEach(link => link.addEventListener('mouseenter', () => {
      document.querySelector('#view-first-badge').hidden = true;
    }, { once: true }));`,
    );

    const server = await createServer({
      root: fileURLToPath(new URL("../", import.meta.url)),
      configFile: false,
      envDir: false,
      optimizeDeps: { noDiscovery: true, include: [] },
      server: { middlewareMode: true, ws: false, watch: null },
    });
    let browser;
    try {
      const { readPublicInstagramPages } = await server.ssrLoadModule(
        "/src/lib/instagram/discovery-page.ts",
      );
      browser = await chromium.launch({
        args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
      });
      const context = await browser.newContext({
        viewport: { width: 620, height: 480 },
        serviceWorkers: "block",
      });
      const intercepted = [];
      await context.route("**/*", async (route) => {
        const url = route.request().url();
        const body =
          url === profileUrl ? profile : url === reelsUrl ? reels : null;
        if (body === null || !route.request().isNavigationRequest())
          return route.abort();
        intercepted.push(url);
        await route.fulfill({ contentType: "text/html", status: 200, body });
      });

      const actual = await readPublicInstagramPages(
        context,
        "collector_fixture",
        { scanBudgetMs: 9_000 },
      );
      const items = Object.fromEntries(
        actual.items.map((item) => [
          item.id,
          [item.likes, item.comments, item.views],
        ]),
      );
      assert.deepEqual(items, {
        matched: [null, null, 12400],
        profile_zero: [4, 1, 0],
        profile_empty: [null, null, null],
        late: [30, 5, 1456],
        noise: [9, 2, null],
        labeled: [2, 1, 321],
        singular: [7, 1, 654],
        rest: [20, 6, 789],
        view_first: [30, 6, 2104],
      });
      assert.equal(actual.mediaCount, 1200);
      assert.deepEqual(actual.profileSample, {
        collected: 3,
        analyzed: 2,
        totalApproximate: true,
      });
      assert.deepEqual(intercepted, [profileUrl, reelsUrl]);
    } finally {
      await Promise.all([browser?.close(), server.close()]);
    }
  },
);

test(
  "the batch follower gate stops before any grid work and preserves ordinary lookup",
  {
    skip:
      process.env.LENS_TEST_BROWSER !== "1" &&
      "Set LENS_TEST_BROWSER=1 to run the isolated Chromium DOM fixture",
  },
  async () => {
    const cases = {
      threshold: {
        markup:
          '<a href="#" aria-label="5K followers"><span title="5,000">5K</span> followers</a>',
        outside: true,
      },
      below: {
        markup:
          '<button type="button" aria-label="4,999 followers">4,999 followers</button>',
      },
      zero: { markup: '<button type="button">0 followers</button>' },
      ambiguous: {
        markup:
          '<button type="button">5.0K followers<span hidden title="6,000"></span></button>',
      },
      low_bucket: { markup: '<button type="button">4.9K followers</button>' },
      high_bucket: { markup: '<button type="button">5.1K followers</button>' },
      late_title: {
        markup:
          '<button id="late-followers" type="button">5K followers</button>',
        delay:
          "setTimeout(() => document.querySelector('#late-followers').title = '4,999', 275);",
      },
    };
    const server = await createServer({
      root: fileURLToPath(new URL("../", import.meta.url)),
      configFile: false,
      envDir: false,
      optimizeDeps: { noDiscovery: true, include: [] },
      server: { middlewareMode: true, ws: false, watch: null },
    });
    let browser;
    try {
      const { readPublicInstagramPages } = await server.ssrLoadModule(
        "/src/lib/instagram/discovery-page.ts",
      );
      browser = await chromium.launch({
        args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
      });
      const context = await browser.newContext({
        viewport: { width: 620, height: 480 },
        serviceWorkers: "block",
      });
      const visited = [];
      const watchedPost = tile("gate_post", "", evidence(3, 1), "p");
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        const match = /^\/([\w]+)\/(reels\/)?$/.exec(url.pathname);
        const fixture = cases[match?.[1]];
        if (
          url.origin !== origin ||
          !fixture ||
          !route.request().isNavigationRequest()
        )
          return route.abort();
        visited.push(url.pathname);
        const body = match[2]
          ? page("<header>Reels</header><p>No reels yet</p>")
          : page(
              `<header>${fixture.outside ? "Profile" : fixture.markup}</header>${fixture.outside ? fixture.markup : ""}${watchedPost}`,
              `window.gridWork = 0;
          const media = document.querySelector('a[href="/p/gate_post/"]');
          const original = media.getBoundingClientRect.bind(media);
          media.getBoundingClientRect = () => { window.gridWork++; return original(); };
          window.scrollBy = () => { window.gridWork++; };
          ${fixture.delay ?? ""}`,
            );
        await route.fulfill({ status: 200, contentType: "text/html", body });
      });
      const collect = (handle, gate = true) =>
        readPublicInstagramPages(context, handle, {
          scanBudgetMs: 3_300,
          ...(gate ? { minimumFollowers: 5_000 } : {}),
        });
      for (const [handle, followers] of [
        ["below", 4_999],
        ["zero", 0],
        ["ambiguous", null],
        ["low_bucket", 4_900],
        ["late_title", 4_999],
      ]) {
        await assert.rejects(collect(handle), (error) => {
          assert.deepEqual(
            error.result,
            followers === null
              ? { outcome: "followers_unverified" }
              : { outcome: "below_follower_minimum", followers },
          );
          return true;
        });
        const profile = context
          .pages()
          .find((page) => page.url() === `${origin}/${handle}/`);
        assert.equal(await profile.evaluate(() => window.gridWork), 0);
        assert.ok(!visited.includes(`/${handle}/reels/`));
      }
      for (const [handle, followers] of [
        ["threshold", 5_000],
        ["high_bucket", 5_100],
      ]) {
        const result = await collect(handle);
        assert.equal(result.followers, followers);
        assert.equal(result.items[0].id, "gate_post");
        assert.ok(visited.includes(`/${handle}/reels/`));
      }
      assert.equal((await collect("below", false)).followers, 4_999);
      assert.ok(visited.includes("/below/reels/"));
    } finally {
      await Promise.all([browser?.close(), server.close()]);
    }
  },
);

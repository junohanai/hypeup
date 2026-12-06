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

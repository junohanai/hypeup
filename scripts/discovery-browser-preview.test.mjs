import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { createServer } from "vite";

const origin = "https://www.instagram.com";
const document = (content) => `<!doctype html><meta charset="utf-8"><style>
  body{margin:0;background:#fff;color:#111;font:16px sans-serif}
  input{position:fixed;top:40px;left:40px;width:200px;height:55px;background:#ed3020;color:white}
</style>${content}`;
const form = '<input aria-label="Fixture secret" value="synthetic input only">';
const sameDocument = (path, content) =>
  document(
    `<script>history.replaceState(null, "", ${JSON.stringify(path)})</script>${content}`,
  );
const loggedOut =
  '<h1>Log in</h1><form><input type="password" value="synthetic password"></form>';
const ownedProfile = (handle, follows) =>
  document(`<header>
  <a href="/accounts/edit/">Edit Profile</a>
  <a href="/${handle}/following/">${follows} following</a>
</header>${form}`);

test(
  "worker inspection captures only a masked, bounded Instagram health viewport",
  {
    skip:
      process.env.LENS_TEST_BROWSER !== "1" &&
      "Set LENS_TEST_BROWSER=1 to run the isolated Chromium preview fixture",
  },
  async () => {
    const server = await createServer({
      root: fileURLToPath(new URL("../", import.meta.url)),
      configFile: false,
      envDir: false,
      optimizeDeps: { noDiscovery: true, include: [] },
      server: { middlewareMode: true, ws: false, watch: null },
    });
    let browser;
    try {
      const { inspectDiscoveryAccount } = await server.ssrLoadModule(
        "/src/lib/instagram/discovery-page.ts",
      );
      browser = await chromium.launch({
        args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
      });
      const context = await browser.newContext({
        viewport: { width: 620, height: 400 },
        serviceWorkers: "block",
      });
      const visited = [];
      const fixtures = new Map([
        ["/owned_fixture/", { body: ownedProfile("owned_fixture", 0) }],
        [
          "/ineligible_fixture/",
          { body: ownedProfile("ineligible_fixture", 2) },
        ],
        [
          "/restricted_fixture/",
          { status: 429, body: document(`<h1>Try again later</h1>${form}`) },
        ],
        [
          "/login_fixture/",
          { body: sameDocument("/accounts/login/", loggedOut) },
        ],
        [
          "/token_fixture/",
          {
            body: sameDocument(
              "/accounts/login/?access_token=synthetic",
              loggedOut,
            ),
          },
        ],
        [
          "/unrelated_fixture/",
          {
            body: sameDocument(
              "/direct/inbox/",
              "<header>Unrelated synthetic content</header>",
            ),
          },
        ],
      ]);
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        const reply = fixtures.get(url.pathname);
        if (
          !reply ||
          url.origin !== origin ||
          !route.request().isNavigationRequest()
        )
          return route.abort();
        visited.push(url.pathname);
        await route.fulfill({
          status: 200,
          contentType: "text/html",
          ...reply,
        });
      });

      const assertImage = (preview, state) => {
        assert.deepEqual(Object.keys(preview).sort(), [
          "image",
          "outcome",
          "state",
        ]);
        assert.equal(preview.state, state);
        assert.equal(preview.outcome, "browser_preview");
        assert.match(preview.image, /^[A-Za-z0-9+/]+={0,2}$/);
        assert.ok(preview.image.length <= 350_000);
        const jpeg = Buffer.from(preview.image, "base64");
        assert.equal(jpeg.readUInt16BE(0), 0xffd8);
        assert.equal(jpeg.readUInt16BE(jpeg.length - 2), 0xffd9);
      };
      assert.deepEqual(
        await inspectDiscoveryAccount(context, "owned_fixture"),
        { state: "needs_login", outcome: "browser_preview", image: null },
      );
      assert.deepEqual(visited, []);
      await context.addCookies([
        { name: "sessionid", value: "local-fixture-session", url: origin },
      ]);
      const ready = await inspectDiscoveryAccount(context, "owned_fixture");
      assertImage(ready, "ready");
      assertImage(
        await inspectDiscoveryAccount(context, "ineligible_fixture"),
        "account_not_eligible",
      );
      assertImage(
        await inspectDiscoveryAccount(context, "restricted_fixture"),
        "restricted",
      );
      assertImage(
        await inspectDiscoveryAccount(context, "login_fixture"),
        "needs_login",
      );
      for (const [username, state] of [
        ["token_fixture", "needs_login"],
        ["unrelated_fixture", "account_not_eligible"],
      ]) {
        assert.deepEqual(await inspectDiscoveryAccount(context, username), {
          state,
          outcome: "browser_preview",
          image: null,
        });
      }
      assert.deepEqual(visited, [
        "/owned_fixture/",
        "/ineligible_fixture/",
        "/restricted_fixture/",
        "/login_fixture/",
        "/token_fixture/",
        "/unrelated_fixture/",
      ]);
      assert.equal(context.pages().length, 0);

      const decoder = await context.newPage();
      const pixels = await decoder.evaluate(async (image) => {
        const photo = new Image();
        photo.src = `data:image/jpeg;base64,${image}`;
        await photo.decode();
        const canvas = document.createElement("canvas");
        canvas.width = photo.width;
        canvas.height = photo.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(photo, 0, 0);
        return [
          photo.width,
          photo.height,
          ...ctx.getImageData(120, 68, 1, 1).data,
        ];
      }, ready.image);
      assert.deepEqual(pixels.slice(0, 2), [620, 400]);
      assert.ok(
        pixels.slice(2, 5).every((channel) => Math.abs(channel - 23) <= 3),
      );
    } finally {
      await Promise.all([browser?.close(), server.close()]);
    }
  },
);

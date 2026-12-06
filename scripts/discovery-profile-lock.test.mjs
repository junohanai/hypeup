import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const notFound = () =>
  Object.assign(new Error("fixture missing"), { code: "ENOENT" });

test("browser profile recovery removes only proven stale symlinks and refuses ambiguity", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    envDir: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, ws: false, watch: null },
  });
  try {
    const { DISCOVERY_CHROME_PROFILE: profile, prepareDiscoveryChromeProfile } =
      await server.ssrLoadModule(
        "/src/lib/instagram/discovery-profile-lock.ts",
      );
    const fixture = (options = {}) => {
      const {
        owner = "old-sandbox-123",
        processes = { 123: "/bin/sleep\0" },
        denied,
        replaced,
        regularSocket,
      } = options;
      const path = (name) => `${profile}/${name}`;
      const links = new Map([
        [path("SingletonLock"), { ino: 1, target: owner, symlink: true }],
        [
          path("SingletonCookie"),
          { ino: 2, target: "cookie-link", symlink: true },
        ],
        [
          path("SingletonSocket"),
          {
            ino: 3,
            target: "/tmp/fixture/SingletonSocket",
            symlink: !regularSocket,
          },
        ],
      ]);
      const files = [];
      const operations = [];
      const stats = (ino, kind) => ({
        dev: 1,
        ino,
        isDirectory: () => kind === "directory",
        isSymbolicLink: () => kind === "link",
      });
      const fs = {
        async lstat(file) {
          operations.push(["stat", file]);
          if (file === profile) return stats(4, "directory");
          if (
            file.startsWith("/proc/") &&
            Object.hasOwn(processes, file.slice(6))
          )
            return stats(5, "directory");
          const link = links.get(file);
          if (!link) throw notFound();
          return stats(link.ino, link.symlink ? "link" : "file");
        },
        async readlink(file) {
          operations.push(["readlink", file]);
          if (file.endsWith("/cwd")) return "/vercel/sandbox";
          const link = links.get(file);
          if (!link) throw notFound();
          return link.target;
        },
        async realpath(file) {
          return file === "/fixture/alias" ? profile : file;
        },
        async readdir(file) {
          return file === "/proc" ? Object.keys(processes) : [];
        },
        async readFile(file) {
          operations.push(["read", file]);
          if (denied)
            throw Object.assign(new Error("fixture ambiguous"), {
              code: "EACCES",
            });
          if (replaced)
            links.set(path("SingletonLock"), {
              ino: 77,
              target: "current-sandbox-456",
              symlink: true,
            });
          return processes[file.split("/")[2]];
        },
        async unlink(file) {
          assert.equal(links.get(file)?.symlink, true);
          files.push(file);
          links.delete(file);
        },
      };
      return { fs, files, operations, links, path };
    };
    const prepare = (fs) =>
      prepareDiscoveryChromeProfile({
        fs,
        platform: "linux",
        host: "current-sandbox",
      });

    const stale = fixture();
    assert.equal(await prepare(stale.fs), true);
    assert.deepEqual(stale.files.map((file) => file.split("/").at(-1)).sort(), [
      "SingletonCookie",
      "SingletonLock",
      "SingletonSocket",
    ]);
    assert.equal(stale.files.at(-1), stale.path("SingletonLock"));
    assert.ok(
      stale.operations.every(
        ([, path]) => !/Default|Cookies|Storage|History/.test(path),
      ),
    );

    const localStale = fixture({
      owner: "current-sandbox-896",
      processes: { 123: "/bin/sleep\0" },
    });
    assert.equal(await prepare(localStale.fs), true);
    assert.equal(localStale.files.length, 3);

    for (const options of [
      { owner: "current-sandbox.local-123" },
      { processes: { 456: `/usr/bin/chromium\0--user-data-dir=${profile}\0` } },
      {
        processes: {
          456: "/usr/bin/chromium\0--user-data-dir\0/fixture/alias\0",
        },
      },
      {
        processes: {
          456: "/usr/bin/chromium\0--user-data-dir=lens-chrome-profile\0",
        },
      },
      { owner: "/unknown/lock/format" },
      { regularSocket: true },
      { denied: true },
      { replaced: true },
    ]) {
      const blocked = fixture(options);
      assert.equal(await prepare(blocked.fs), false);
      assert.deepEqual(blocked.files, []);
    }
    const noOwner = fixture();
    noOwner.links.delete(noOwner.path("SingletonLock"));
    assert.equal(await prepare(noOwner.fs), true);
    assert.deepEqual(noOwner.files, []);
  } finally {
    await server.close();
  }
});

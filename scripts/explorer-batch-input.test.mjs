import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const cacheDir = mkdtempSync(join(tmpdir(), "lens-batch-input-"));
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
const { EXPLORER_BATCH_PASTE_LIMIT, parseBatchInput } =
  await vite.ssrLoadModule("/src/components/explorer-batch-input.ts");

after(async () => {
  await vite.close();
  rmSync(cacheDir, { recursive: true, force: true });
});

test("mixed profile links and handles normalize across newline, whitespace, and commas", () => {
  assert.deepEqual(
    parseBatchInput(
      " \r\n @Frame, https://www.instagram.com/Second/reels/?igsh=demo\tThird\n @frame ",
    ),
    {
      usernames: ["frame", "second", "third"],
      invalid: [],
      overflow: [],
      added: ["frame", "second", "third"],
      duplicates: 1,
      tooLong: false,
    },
  );
});

test("invalid URLs or handles are reported without consuming list capacity", () => {
  const parsed = parseBatchInput(
    "https://example.com/example https://instagram.com/p/abcde third..sample 한글 _ok",
  );
  assert.deepEqual(parsed.usernames, ["_ok"]);
  assert.deepEqual(parsed.invalid, [
    "https://example.com/example",
    "https://instagram.com/p/abcde",
    "third..sample",
    "한글",
  ]);
});

test("first five distinct accounts are retained and overflow stays visible", () => {
  const parsed = parseBatchInput(
    "newone NewOne,newtwo newthree,newfour newfive NEWFIVE newsix",
    ["first", "second"],
  );
  assert.deepEqual(parsed.usernames, [
    "first",
    "second",
    "newone",
    "newtwo",
    "newthree",
  ]);
  assert.deepEqual(parsed.added, ["newone", "newtwo", "newthree"]);
  assert.deepEqual(parsed.overflow, ["newfour", "newfive", "newsix"]);
  assert.equal(parsed.duplicates, 2);
});

test("a full queue reports extra accounts and keeps the existing order", () => {
  const current = ["one", "two", "three", "four", "five"];
  const parsed = parseBatchInput(
    "https://instagram.com/One/ @six @six seven",
    current,
  );
  assert.deepEqual(parsed.usernames, current);
  assert.deepEqual(parsed.added, []);
  assert.deepEqual(parsed.overflow, ["six", "seven"]);
  assert.equal(parsed.duplicates, 2);
});

test("oversized paste is explicitly rejected rather than silently truncated", () => {
  const parsed = parseBatchInput(
    `valid ${"x".repeat(EXPLORER_BATCH_PASTE_LIMIT)}`,
    ["existing"],
  );
  assert.equal(parsed.tooLong, true);
  assert.deepEqual(parsed.usernames, ["existing"]);
  assert.deepEqual(parsed.added, []);
});

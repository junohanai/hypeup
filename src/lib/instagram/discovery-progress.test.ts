import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import {
  discoveryProgressSink,
  parseDiscoveryWorkerResult,
} from "./discovery-progress.server.ts";
import type { DiscoveryProgress } from "./discovery.ts";

test("only valid worker progress is emitted, across split and oversized lines", async () => {
  const seen: DiscoveryProgress[] = [];
  const sink = discoveryProgressSink((progress) => seen.push(progress));
  sink.write('not a frame\n{"type":"progress","pro');
  sink.write('gress":{"stage":"profile","total":219}}\n');
  sink.write(
    '{"type":"progress","progress":{"stage":"collecting","found":-1}}\n',
  );
  sink.write("x".repeat(5_000));
  sink.write(
    '\n{"type":"progress","progress":{"stage":"collecting","found":67,"measured":41,"retrying":true}}\r\n',
  );
  sink.end('{"state":"ready","outcome":"found","result":{}}');
  await once(sink, "finish");
  assert.deepEqual(seen, [
    { stage: "profile", total: 219 },
    { stage: "collecting", found: 67, measured: 41, retrying: true },
  ]);
});

test("final worker result works with progress frames and with legacy one-object stdout", () => {
  const result = {
    state: "ready",
    outcome: "found",
    result: { name: "Line\nbreak" },
  };
  assert.deepEqual(parseDiscoveryWorkerResult(JSON.stringify(result)), result);
  assert.deepEqual(
    parseDiscoveryWorkerResult(
      '{"type":"progress","progress":{"stage":"connecting"}}\n' +
        JSON.stringify(result) +
        "\n",
    ),
    result,
  );
});

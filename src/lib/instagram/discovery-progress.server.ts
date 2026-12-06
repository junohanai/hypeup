import { Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import type { DiscoveryProgressListener } from "./discovery";

const progressCount = z.number().int().min(0).max(100_000_000);
const progressFrame = z.object({
  type: z.literal("progress"),
  progress: z.object({
    stage: z.enum(["connecting", "profile", "collecting", "summarizing"]),
    found: progressCount.optional(),
    measured: progressCount.optional(),
    total: progressCount.nullable().optional(),
    retrying: z.boolean().optional(),
  }),
});
const maxProgressLine = 2_048;

// The Sandbox SDK invokes this Writable as stdout chunks arrive, before the
// command completes. Keep the much larger final result out of this buffer.
export function discoveryProgressSink(onProgress: DiscoveryProgressListener) {
  const decoder = new StringDecoder("utf8");
  let line = "";
  let skip = false;
  return new Writable({
    write(chunk, _encoding, done) {
      const fragments = decoder.write(chunk).split("\n");
      for (let index = 0; index < fragments.length; index++) {
        if (!skip && line.length + fragments[index].length <= maxProgressLine) {
          line += fragments[index];
        } else {
          skip = true;
          line = "";
        }
        if (index === fragments.length - 1) break;
        if (!skip && line) {
          try {
            const frame = progressFrame.safeParse(JSON.parse(line));
            if (frame.success) onProgress(frame.data.progress);
          } catch {
            // Ignore non-protocol stdout and ended listeners.
          }
        }
        skip = false;
        line = "";
      }
      done();
    },
  });
}

export function parseDiscoveryWorkerResult(stdout: string): unknown {
  const trimmed = stdout.trim();
  return JSON.parse(trimmed.slice(trimmed.lastIndexOf("\n") + 1));
}

import {
  DISCOVERY_BATCH_LIMIT,
  DISCOVERY_QUERY_LENGTH,
  normalizeInstagramHandle,
} from "@/lib/instagram/discovery";

export const EXPLORER_BATCH_PASTE_LIMIT = 2_400;

export function parseBatchInput(raw: string, current: readonly string[] = []) {
  const usernames = [...current];
  const invalid: string[] = [];
  const overflow: string[] = [];
  const added: string[] = [];
  const tooLong = raw.length > EXPLORER_BATCH_PASTE_LIMIT;
  let duplicates = 0;

  if (!tooLong) {
    const seen = new Set(current);
    for (const entry of raw.split(/[\s,]+/u).filter(Boolean)) {
      const handle =
        entry.length <= DISCOVERY_QUERY_LENGTH
          ? normalizeInstagramHandle(entry)
          : null;
      if (!handle) {
        invalid.push(entry);
        continue;
      }
      if (seen.has(handle)) {
        duplicates += 1;
        continue;
      }
      seen.add(handle);
      if (usernames.length < DISCOVERY_BATCH_LIMIT) {
        usernames.push(handle);
        added.push(handle);
      } else {
        overflow.push(handle);
      }
    }
  }

  return { usernames, invalid, overflow, added, duplicates, tooLong };
}

export type BatchInput = ReturnType<typeof parseBatchInput>;

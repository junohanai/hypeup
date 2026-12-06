import { createServerFn } from "@tanstack/react-start";
import { getRequest, setResponseHeader } from "@tanstack/react-start/server";
import { z } from "zod";
import {
  DISCOVERY_QUERY_LENGTH,
  normalizeInstagramHandle,
  type DiscoveryResponse,
} from "./discovery";

const budget = new Map<string, number>();
let lastMinute = 0;
const inputSchema = z.object({
  username: z.string().max(DISCOVERY_QUERY_LENGTH),
  refresh: z.boolean().optional(),
});
const requestSchema = inputSchema.strict();

function allowSearch(request: Request): boolean {
  const minute = Math.floor(Date.now() / 60_000);
  if (minute !== lastMinute) {
    lastMinute = minute;
    budget.clear();
  }
  const address =
    request.headers.get("x-vercel-forwarded-for")?.split(",", 1)[0].trim() ||
    "local";
  const key = budget.size >= 512 && !budget.has(address) ? "other" : address;
  const used = budget.get(key) ?? 0;
  if (used >= 12) return false;
  budget.set(key, used + 1);
  return true;
}

export function prepareDiscoverySearch(
  request: Request,
  input: unknown,
):
  | { ok: true; username: string; refresh: boolean }
  | {
      ok: false;
      status: 400 | 429;
      response: Extract<DiscoveryResponse, { ok: false }>;
    } {
  const parsed = requestSchema.safeParse(input);
  const username = parsed.success
    ? normalizeInstagramHandle(parsed.data.username)
    : null;
  if (!username) {
    return {
      ok: false,
      status: 400,
      response: { ok: false, error: "Instagram 아이디를 입력해 주세요." },
    };
  }
  if (!allowSearch(request)) {
    return {
      ok: false,
      status: 429,
      response: {
        ok: false,
        username,
        error: "조회 요청이 많아요. 잠시 후 다시 시도해 주세요.",
        reason: "rate_limited",
      },
    };
  }
  return { ok: true, username, refresh: parsed.data?.refresh ?? false };
}

export const searchInstagram = createServerFn({ method: "POST" })
  .validator(inputSchema)
  .handler(async ({ data }): Promise<DiscoveryResponse> => {
    setResponseHeader("Cache-Control", "no-store");
    const entry = prepareDiscoverySearch(getRequest(), data);
    if (!entry.ok) return entry.response;
    const { discoverInstagram } = await import("./discovery.server");
    return discoverInstagram(entry.username, undefined, {
      refresh: entry.refresh,
    });
  });

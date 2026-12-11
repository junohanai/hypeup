import { createHmac, timingSafeEqual } from "node:crypto";

export type NormalizedMessageEvent = {
  igUserId: string;
  senderId: string;
  text: string;
  mid: string | null;
  payload: string | null;
};

export type NormalizedCommentEvent = {
  igUserId: string;
  commentId: string;
  fromId: string | null;
  fromUsername: string | null;
  text: string;
  mediaId: string | null;
  parentId: string | null;
  timestamp: string | null;
  notifiedAt: string | null;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function signatureMatches(rawBody: string, header: string | null, secret: string): boolean {
  if (!header) return false;
  const expected = "sha256=" + createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function verifyWebhookSignature(rawBody: string, header: string | null, secret: string): boolean {
  try {
    return signatureMatches(rawBody, header, secret);
  } catch {
    return false;
  }
}

export function instagramTimestamp(value: unknown): string | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const epoch = typeof value === "number" || /^\d+$/.test(value) ? Number(value) : null;
  const ms = epoch === null ? Date.parse(String(value)) : epoch < 1e12 ? epoch * 1000 : epoch;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) && ms > 0 ? date.toISOString() : null;
}

function fromValue(value: Record<string, unknown>, igUserId: string, entryTime: unknown): NormalizedCommentEvent | null {
  const id = typeof value.id === "string" ? value.id : typeof value.comment_id === "string" ? value.comment_id : null;
  if (!id) return null;
  const from = asRecord(value.from);
  const media = asRecord(value.media);
  return {
    igUserId,
    commentId: id,
    fromId: typeof from?.id === "string" ? from.id : null,
    fromUsername: typeof from?.username === "string" ? from.username : null,
    text: typeof value.text === "string" ? value.text : "",
    mediaId: typeof media?.id === "string" ? media.id : typeof value.media_id === "string" ? value.media_id : null,
    parentId: typeof value.parent_id === "string" ? value.parent_id : null,
    timestamp: instagramTimestamp(value.timestamp),
    // A notification can be delayed or replayed. This time can rule a comment out, never rule it in.
    notifiedAt: instagramTimestamp(entryTime) ?? instagramTimestamp(value.time),
  };
}

export function parseWebhookPayload(payload: unknown): NormalizedCommentEvent[] {
  const root = asRecord(payload);
  if (!root) return [];
  const entries = Array.isArray(root.entry) ? root.entry : [];
  const events: NormalizedCommentEvent[] = [];

  for (const entry of entries) {
    const record = asRecord(entry);
    if (!record) continue;
    const igUserId = typeof record.id === "string" ? record.id : "";
    if (!igUserId) continue;

    if (record.field === "comments" && asRecord(record.value)) {
      const event = fromValue(asRecord(record.value)!, igUserId, record.time);
      if (event) events.push(event);
    }

    const changes = Array.isArray(record.changes) ? record.changes : [];
    for (const change of changes) {
      const changeRecord = asRecord(change);
      if (!changeRecord) continue;
      if (changeRecord.field !== "comments") continue;
      const value = asRecord(changeRecord.value);
      if (!value) continue;
      const event = fromValue(value, igUserId, record.time);
      if (event) events.push(event);
    }
  }

  return events;
}

export function parseMessageEvents(payload: unknown): NormalizedMessageEvent[] {
  const root = asRecord(payload);
  if (!root) return [];
  const entries = Array.isArray(root.entry) ? root.entry : [];
  const events: NormalizedMessageEvent[] = [];

  for (const entry of entries) {
    const record = asRecord(entry);
    if (!record) continue;
    const igUserId = typeof record.id === "string" ? record.id : "";
    if (!igUserId) continue;
    const messaging = Array.isArray(record.messaging) ? record.messaging : [];
    for (const item of messaging) {
      const messageRecord = asRecord(item);
      const message = asRecord(messageRecord?.message);
      const postback = asRecord(messageRecord?.postback);
      if (!messageRecord || (!message && !postback)) continue;
      if (message?.is_echo === true || message?.is_deleted === true) continue;
      const sender = asRecord(messageRecord.sender);
      const senderId = typeof sender?.id === "string" ? sender.id : "";
      if (!senderId || senderId === igUserId) continue;
      const quickReply = asRecord(message?.quick_reply);
      const payload =
        typeof quickReply?.payload === "string"
          ? quickReply.payload
          : typeof postback?.payload === "string"
            ? postback.payload
            : null;
      events.push({
        igUserId,
        senderId,
        text: typeof message?.text === "string" ? message.text : typeof postback?.title === "string" ? postback.title : "",
        mid: typeof message?.mid === "string" ? message.mid : null,
        payload,
      });
    }
  }

  return events;
}

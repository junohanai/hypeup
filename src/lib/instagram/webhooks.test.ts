import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { parseMessageEvents, parseWebhookPayload, verifyWebhookSignature } from "./webhooks.ts";

test("rejects a bad webhook signature", () => {
  const body = "{\"object\":\"instagram\"}";
  assert.equal(verifyWebhookSignature(body, "sha256=deadbeef", "secret"), false);
});

test("accepts a valid HMAC signature", () => {
  const body = "{\"object\":\"instagram\"}";
  const header = "sha256=" + createHmac("sha256", "secret").update(body).digest("hex");
  assert.equal(verifyWebhookSignature(body, header, "secret"), true);
});

test("parses Instagram Login comment payloads", () => {
  const events = parseWebhookPayload({
    object: "instagram",
    entry: [
      {
        id: "ig-user",
        field: "comments",
        value: {
          id: "c1",
          from: { id: "u1", username: "someone" },
          text: "가격 알려주세요",
          media: { id: "m1" },
        },
      },
    ],
  });
  assert.equal(events.length, 1);
  assert.equal(events[0]?.commentId, "c1");
  assert.equal(events[0]?.mediaId, "m1");
});

test("parses a follower reply and skips echoes", () => {
  const events = parseMessageEvents({
    object: "instagram",
    entry: [
      {
        id: "ig-user",
        messaging: [
          { sender: { id: "ig-user" }, message: { text: "echo", is_echo: true } },
          { sender: { id: "person" }, message: { mid: "m1", text: "팔로우했어요" } },
        ],
      },
    ],
  });
  assert.equal(events.length, 1);
  assert.equal(events[0]?.senderId, "person");
  assert.equal(events[0]?.text, "팔로우했어요");
  assert.equal(events[0]?.payload, null);
});

test("reads the follow button payload", () => {
  const events = parseMessageEvents({
    object: "instagram",
    entry: [
      {
        id: "ig-user",
        messaging: [
          {
            sender: { id: "person" },
            message: {
              mid: "m2",
              text: "안내 받기",
              quick_reply: { payload: "hypeup_follow:gate-1" },
            },
          },
        ],
      },
    ],
  });
  assert.equal(events[0]?.payload, "hypeup_follow:gate-1");
});

test("parses Facebook-style changes[] payloads", () => {
  const events = parseWebhookPayload({
    object: "instagram",
    entry: [
      {
        id: "ig-user",
        changes: [
          {
            field: "comments",
            value: { id: "c2", text: "링크", media: { id: "m2" } },
          },
        ],
      },
    ],
  });
  assert.equal(events[0]?.commentId, "c2");
});

test("keeps comment creation, parent and notification times distinct in both webhook shapes", () => {
  const value = { id: "reply", parent_id: "original", timestamp: "2026-12-10T07:51:20+0000" };
  for (const entry of [{ field: "comments", value }, { changes: [{ field: "comments", value }] }]) {
    const [e] = parseWebhookPayload({ entry: [{ ...entry, id: "ig", time: 1796960000 }] });
    assert.equal(e.timestamp, "2026-12-10T07:51:20.000Z");
    assert.equal(e.parentId, "original");
    assert.equal(e.notifiedAt, new Date(1796960000000).toISOString());
  }
  const [missing] = parseWebhookPayload({ entry: [{
    id: "ig", time: 1796960000, field: "comments", value: { id: "c", timestamp: "invalid" },
  }] });
  assert.equal(missing.timestamp, null);
  assert.equal(missing.parentId, null);
});

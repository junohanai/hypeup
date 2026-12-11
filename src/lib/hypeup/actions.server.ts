import { copy } from "./copy";
import { decryptToken, encryptToken } from "./crypto.server";
import { DEMO_USER_ID, isDemoMode } from "./env.server";
import {
  addLog,
  claimNewComment,
  clearUserToken,
  deleteCommentRow,
  deleteRule,
  findKnownFollower,
  findUserById,
  findUserByIgId,
  forgetKnownFollower,
  getComment,
  getMedia,
  listComments,
  listLogs,
  listMedia,
  listRules,
  overviewStats,
  claimFollowGate,
  claimFollowReminder,
  finishFollowGate,
  listPendingFollowGates,
  rememberFollower,
  saveRule,
  setWebhookSubscribed,
  updateCommentFlags,
  upsertFollowGate,
  updateUserToken,
  upsertComment,
  upsertCommentBatch,
  upsertMedia,
  upsertMediaBatch,
  type UserRecord,
} from "./repo";
import { ensureDemoData } from "./seed";
import { getSession } from "./session.server";
import { getFollowerMessages } from "./rule-messages";
import type { InstagramSyncEvent, InstagramSyncInput, SyncReport } from "./sync-contract";
import type { CommentItem, MediaItem, RuleItem } from "./types";
import { deleteComment, hideComment, listMediaComments, readCommentOrigin, replyToComment } from "@/lib/instagram/comments";
import { graphErrorPayload, InstagramApiError, koreanError } from "@/lib/instagram/errors";
import { canPrivateReply, matchRule, pickPublicReply } from "@/lib/instagram/engine";
import { lookupFollower } from "@/lib/instagram/follow";
import { followGatePayload, parseFollowGatePayload, sameInstagramUsername } from "@/lib/instagram/follow-parse";
import { sendDirectMessage, sendPrivateReply, subscribeApps } from "@/lib/instagram/messages";
import { listMyMedia } from "@/lib/instagram/media";
import type { IgComment } from "@/lib/instagram/types";
import { instagramTimestamp, type NormalizedCommentEvent } from "@/lib/instagram/webhooks";

export class AuthRequiredError extends Error {
  readonly status = 401;
  constructor() {
    super("Unauthorized");
    this.name = "AuthRequiredError";
  }
}

export async function requireUser(): Promise<UserRecord> {
  const session = await getSession();
  if (!session) throw new AuthRequiredError();
  const user = await findUserById(session.userId);
  if (!user) throw new AuthRequiredError();
  return user;
}

export async function optionalUser(): Promise<UserRecord | null> {
  const session = await getSession();
  if (!session) return null;
  return findUserById(session.userId);
}

function plainToken(user: UserRecord): string | null {
  if (!user.tokenCipher) return null;
  return decryptToken(user.tokenCipher);
}

type ImportedComment = Omit<CommentItem, "media" | "automationProcessedAt">;
type SyncComplete = Extract<InstagramSyncEvent, { type: "done" }>;
type PublishSync = (event: InstagramSyncEvent) => void;

export function flattenComments(
  mediaId: string,
  comments: IgComment[],
  parentId: string | null,
  rows: ImportedComment[],
) {
  for (const comment of comments) {
    rows.push({
      id: comment.id,
      mediaId,
      parentId,
      igFromId: comment.from?.id ?? null,
      igFromUsername: comment.from?.username ?? comment.username ?? null,
      text: comment.text ?? "",
      timestamp: comment.timestamp ?? null,
      hidden: false,
      repliedPublic: false,
      repliedPrivate: false,
    });
    const replies = comment.replies?.data ?? [];
    flattenComments(mediaId, replies, comment.id, rows);
  }
}

async function mapPool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, Math.max(items.length, 1)) }, async () => {
    while (index < items.length) {
      const current = items[index++];
      if (current !== undefined) await fn(current);
    }
  });
  await Promise.all(workers);
}

async function importComments(userId: string, token: string, mediaId: string): Promise<number> {
  const response = await listMediaComments(token, mediaId);
  const comments = response.data ?? [];
  const rows: ImportedComment[] = [];
  flattenComments(mediaId, comments, null, rows);
  await upsertCommentBatch(userId, rows);
  return comments.length;
}

async function readMediaPage(token: string, after?: string) {
  const page = await listMyMedia(token, after);
  const media: MediaItem[] = (page.data ?? []).map((item) => {
    const mediaType = item.media_type ?? "IMAGE";
    const isVideo = mediaType === "REELS" || mediaType === "VIDEO";
    return {
      id: item.id,
      caption: item.caption ?? null,
      mediaType,
      mediaUrl: item.media_url ?? null,
      thumbnailUrl: item.thumbnail_url ?? (isVideo ? null : (item.media_url ?? null)),
      permalink: item.permalink ?? null,
      timestamp: item.timestamp ?? null,
      likeCount: item.like_count ?? null,
      commentsCount: item.comments_count ?? null,
    };
  });
  const cursor = page.paging?.next ? page.paging.cursors?.after : undefined;
  return { media, nextAfter: cursor && cursor !== after ? cursor : null };
}

export async function syncPortfolioMedia(user: UserRecord, after?: string) {
  if (user.isDemo || isDemoMode()) return { media: await listMedia(user.id), nextAfter: null };
  const token = plainToken(user);
  if (!token) throw new Error("token_expired");
  const page = await readMediaPage(token, after);
  await upsertMediaBatch(user.id, page.media);
  return page;
}

export async function syncFromInstagram(
  user: UserRecord,
  input: InstagramSyncInput,
  publish: PublishSync,
): Promise<SyncComplete> {
  const report: SyncReport = { media: 0, comments: 0, commentErrors: [], rulesRan: 0 };
  const mediaId = input.scope === "post" ? input.mediaId : undefined;
  if (user.isDemo || isDemoMode()) {
    await ensureDemoData();
    if (mediaId && !(await getMedia(user.id, mediaId))) throw new Error("not_found");
    if (input.scope === "posts") {
      const media = await listMedia(user.id);
      publish({ type: "media", media });
      return { type: "done", report: { ...report, media: media.length } };
    }
    const comments = await listComments(user.id, { mediaId });
    return {
      type: "done",
      report: { ...report, comments: comments.length },
      comments,
    };
  }

  const token = plainToken(user);
  if (!token) throw new Error("token_expired");

  if (mediaId) {
    if (!(await getMedia(user.id, mediaId))) throw new Error("not_found");
    publish({ type: "progress", label: "Instagram 댓글 가져오는 중" });
    report.comments = await importComments(user.id, token, mediaId);
    report.media = 1;
    publish({
      type: "progress",
      label: "댓글 목록 정리 중",
      detail: `댓글 ${report.comments}개 확인`,
      value: 75,
    });
    return {
      type: "done",
      report,
      comments: await listComments(user.id, { mediaId }),
    };
  }

  publish({ type: "progress", label: "Instagram 게시물 확인 중" });
  const { media } = await readMediaPage(token);
  publish({
    type: "progress",
    label: "게시물 목록 정리 중",
    detail: `게시물 ${media.length}개 확인`,
    value: input.scope === "posts" ? 50 : 15,
  });
  await upsertMediaBatch(user.id, media);
  report.media = media.length;

  if (input.scope === "posts") {
    publish({ type: "progress", label: "게시물 화면에 반영 중", value: 75 });
    publish({ type: "media", media: await listMedia(user.id) });
    return { type: "done", report };
  }

  const postsWithComments = media.filter((item) => item.commentsCount !== 0);
  const postCount = postsWithComments.length;
  let checked = 0;
  if (postCount) {
    publish({
      type: "progress",
      label: "Instagram 댓글 가져오는 중",
      detail: `게시물 0 / ${postCount}`,
      value: 25,
    });
  }
  await mapPool(postsWithComments, 4, async (item) => {
    try {
      const imported = await importComments(user.id, token, item.id);
      report.comments += imported;
    } catch (error) {
      const message = koreanError(error);
      report.commentErrors.push(message);
      await addLog({
        userId: user.id,
        type: "ERROR",
        success: false,
        mediaId: item.id,
        message: `댓글을 불러오지 못했습니다. ${message}`,
        meta: graphErrorPayload(error),
      });
    }
    checked += 1;
    publish({
      type: "progress",
      label: "Instagram 댓글 가져오는 중",
      detail: `게시물 ${checked} / ${postCount}`,
      value: 25 + Math.floor((50 * checked) / postCount),
    });
  });

  publish({ type: "progress", label: "댓글 목록 정리 중", value: 95 });
  return { type: "done", report, comments: await listComments(user.id) };
}

export async function loadDeskHome(user: UserRecord) {
  const [stats, comments, logs, media] = await Promise.all([
    overviewStats(user.id),
    listComments(user.id),
    listLogs(user.id, { limit: 5 }),
    listMedia(user.id),
  ]);
  return {
    stats,
    recentComments: comments.slice(0, 5),
    recentLogs: logs,
    mediaCount: media.length,
  };
}

export async function publicReply(user: UserRecord, commentId: string, message: string, ruleId?: string) {
  const comment = await getComment(user.id, commentId);
  if (!comment) throw new Error("not_found");
  if (ruleId && comment.repliedPublic) return false;
  if (!user.isDemo && !isDemoMode()) {
    const token = plainToken(user);
    if (!token) throw new Error("token_expired");
    await replyToComment(token, commentId, message);
  } else {
    await upsertComment(user.id, {
      id: `demo-reply-${Date.now()}`,
      mediaId: comment.mediaId,
      parentId: comment.id,
      igFromId: user.igUserId,
      igFromUsername: user.username,
      text: message,
      timestamp: new Date().toISOString(),
      hidden: false,
      repliedPublic: false,
      repliedPrivate: false,
    });
  }
  await updateCommentFlags(user.id, commentId, { repliedPublic: true });
  await addLog({
    userId: user.id,
    type: "PUBLIC_REPLY",
    success: true,
    ruleId,
    commentId,
    mediaId: comment.mediaId,
    message: "공개 대댓글을 보냈습니다.",
  });
  return true;
}

export async function privateReply(
  user: UserRecord,
  commentId: string,
  message: string,
  options?: { quickReply?: { title: string; payload: string }; logMessage?: string; skipIfOwnerAnswered?: boolean; ruleId?: string },
) {
  const comment = await getComment(user.id, commentId);
  if (!comment) throw new Error("not_found");
  if (options?.skipIfOwnerAnswered && comment.repliedPublic) return false;
  const gate = canPrivateReply(comment);
  if (!gate.ok) throw new Error(gate.reason);
  if (!user.isDemo && !isDemoMode()) {
    const token = plainToken(user);
    if (!token) throw new Error("token_expired");
    try {
      await sendPrivateReply(token, user.igUserId, commentId, message, options?.quickReply);
    } catch (error) {
      if (error instanceof InstagramApiError && error.subcode === 2534023) {
        await updateCommentFlags(user.id, commentId, { repliedPrivate: true });
      }
      throw error;
    }
  }
  await updateCommentFlags(user.id, commentId, { repliedPrivate: true });
  await addLog({
    userId: user.id,
    type: "PRIVATE_REPLY",
    success: true,
    ruleId: options?.ruleId,
    commentId,
    mediaId: comment.mediaId,
    message: options?.logMessage ?? "댓글 DM을 보냈습니다.",
  });
  return true;
}

export async function setHidden(user: UserRecord, commentId: string, hidden: boolean) {
  const comment = await getComment(user.id, commentId);
  if (!comment) throw new Error("not_found");
  if (!user.isDemo && !isDemoMode()) {
    const token = plainToken(user);
    if (!token) throw new Error("token_expired");
    await hideComment(token, commentId, hidden);
  }
  await updateCommentFlags(user.id, commentId, { hidden });
  await addLog({
    userId: user.id,
    type: "HIDE",
    success: true,
    commentId,
    mediaId: comment.mediaId,
    message: hidden ? "댓글을 숨겼습니다." : "댓글 숨김을 해제했습니다.",
  });
}

export async function removeComment(user: UserRecord, commentId: string) {
  const comment = await getComment(user.id, commentId);
  if (!comment) throw new Error("not_found");
  if (!user.isDemo && !isDemoMode()) {
    const token = plainToken(user);
    if (!token) throw new Error("token_expired");
    await deleteComment(token, commentId);
  }
  await deleteCommentRow(user.id, commentId);
  await addLog({
    userId: user.id,
    type: "DELETE",
    success: true,
    commentId,
    mediaId: comment.mediaId,
    message: "댓글을 삭제했습니다.",
  });
}

export async function executeRuleOnComment(
  user: UserRecord,
  comment: CommentItem,
  force = false,
  notifiedAt: string | null = null,
) {
  if (comment.automationProcessedAt && !force) return { skipped: "already" as const };
  if (comment.parentId && !force) return { skipped: "reply" as const };
  const rules = await listRules(user.id);
  const eligibleAt = (time: string | null) =>
    time ? rules.filter((rule) => Date.parse(time) > Date.parse(rule.enabledSince)) : [];
  if (!force && !comment.timestamp) {
    // Only look up the creation time if this event could actually trigger an enabled rule.
    if (!matchRule(notifiedAt ? eligibleAt(notifiedAt) : rules, comment, user).rule) {
      return { skipped: "no_match" as const };
    }
    const token = plainToken(user);
    if (!token) return { skipped: "unknown_time" as const };
    try {
      const origin = await readCommentOrigin(token, comment.id);
      const timestamp = instagramTimestamp(origin.timestamp);
      if (origin.id !== comment.id || !timestamp) throw new Error("missing_comment_timestamp");
      await upsertComment(user.id, { ...comment, timestamp, parentId: origin.parent_id ?? null });
      const verified = await getComment(user.id, comment.id);
      if (!verified?.timestamp) return { skipped: "unknown_time" as const };
      if (verified.parentId) return { skipped: "reply" as const };
      comment = verified;
    } catch (error) {
      await addLog({ userId: user.id, type: "ERROR", success: false, commentId: comment.id,
        mediaId: comment.mediaId, message: "댓글 작성 시각을 확인할 수 없어 자동 응답을 건너뛰었어요.",
        meta: graphErrorPayload(error) });
      return { skipped: "unknown_time" as const };
    }
  }
  const preview = matchRule(force ? rules : eligibleAt(comment.timestamp), comment, user);
  if (preview.skippedSelf) return { skipped: "self" as const };
  if (!preview.rule) {
    await addLog({
      userId: user.id,
      type: "MATCH",
      success: false,
      commentId: comment.id,
      mediaId: comment.mediaId,
      message: "매칭된 룰이 없습니다.",
    });
    return { skipped: "no_match" as const };
  }

  const rule = preview.rule;
  if (!force && !(await claimNewComment(user.id, comment.id, rule.id))) {
    return { skipped: "already" as const };
  }
  if (force) await updateCommentFlags(user.id, comment.id, { automationProcessedAt: new Date().toISOString() });
  return deliverMatchedRule(user, comment, rule);
}

/** The caller has already matched the rule and claimed this comment. */
export async function deliverMatchedRule(
  user: UserRecord, comment: CommentItem, rule: RuleItem, fromRecentComments = false,
) {
  await addLog({
    userId: user.id,
    type: "MATCH",
    success: true,
    commentId: comment.id,
    mediaId: comment.mediaId,
    ruleId: rule.id,
    message: `${rule.name} 룰이 매칭되었습니다.`,
  });

  if (rule.hideComment) {
    try {
      await setHidden(user, comment.id, true);
    } catch (error) {
      await addLog({
        userId: user.id,
        type: "ERROR",
        success: false,
        commentId: comment.id,
        ruleId: rule.id,
        message: koreanError(error),
        meta: graphErrorPayload(error),
      });
    }
  }

  const publicText = comment.repliedPublic ? null : pickPublicReply(rule);
  if (rule.followersOnly && (publicText || rule.dmMessage)) {
    const known = await findKnownFollower(user.id, comment.igFromUsername);
    let deliverNow = false;
    if (known) {
      deliverNow = true;
      const token = !user.isDemo && !isDemoMode() ? plainToken(user) : null;
      if (known.senderIgsid && token) {
        const profile = await lookupFollower(token, known.senderIgsid);
        if (profile.status === "not_follower") {
          deliverNow = false;
          await forgetKnownFollower(user.id, known.igUsername);
        }
      }
    }
    if (deliverNow) {
      await addLog({
        userId: user.id,
        type: "MATCH",
        success: true,
        commentId: comment.id,
        mediaId: comment.mediaId,
        ruleId: rule.id,
        message: "확인된 팔로워라 바로 보냅니다.",
      });
    } else {
      const gateId = await upsertFollowGate({
        userId: user.id,
        commentId: comment.id,
        ruleId: rule.id,
        igFromUsername: comment.igFromUsername,
        fromRecentComments,
      });
      if (!comment.repliedPrivate) {
        try {
          const { openingMessage, buttonLabel } = getFollowerMessages(rule);
          const sent = await privateReply(user, comment.id, openingMessage, {
            ruleId: rule.id,
            quickReply: { title: buttonLabel, payload: followGatePayload(gateId) },
            logMessage: "팔로우 확인 버튼을 보냈습니다.",
            skipIfOwnerAnswered: fromRecentComments,
          });
          if (!sent && fromRecentComments) await finishFollowGate(gateId, "skipped");
        } catch (error) {
          if (fromRecentComments) await finishFollowGate(gateId, "skipped");
          await addLog({
            userId: user.id,
            type: "ERROR",
            success: false,
            commentId: comment.id,
            ruleId: rule.id,
            message: koreanError(error),
            meta: graphErrorPayload(error),
          });
        }
      } else {
        await addLog({
          userId: user.id,
          type: "ERROR",
          success: false,
          commentId: comment.id,
          mediaId: comment.mediaId,
          ruleId: rule.id,
          message: "이미 DM을 보낸 댓글이라 안내 받기 버튼을 보내지 못했습니다.",
        });
      }
      return { skipped: "follower_gate" as const, ruleId: rule.id };
    }
  }

  let sentPublic = false;
  if (publicText) {
    try {
      sentPublic = await publicReply(user, comment.id, publicText, rule.id);
      if (!sentPublic && fromRecentComments) return { skipped: "answered" as const };
    } catch (error) {
      await addLog({
        userId: user.id,
        type: "ERROR",
        success: false,
        commentId: comment.id,
        ruleId: rule.id,
        message: koreanError(error),
        meta: graphErrorPayload(error),
      });
      if (fromRecentComments) return { skipped: "public_failed" as const };
    }
  }

  if (rule.dmMessage) {
    try {
      await privateReply(user, comment.id, rule.dmMessage, {
        ruleId: rule.id,
        skipIfOwnerAnswered: fromRecentComments && !sentPublic,
      });
    } catch (error) {
      await addLog({
        userId: user.id,
        type: "ERROR",
        success: false,
        commentId: comment.id,
        ruleId: rule.id,
        message: koreanError(error),
        meta: graphErrorPayload(error),
      });
    }
  }

  return { skipped: null, ruleId: rule.id };
}

export async function ingestWebhookComment(event: NormalizedCommentEvent) {
  const user = await findUserByIgId(event.igUserId);
  if (!user) return;
  if (!event.mediaId) return;
  const media = await getMedia(user.id, event.mediaId);
  if (!media) {
    await upsertMedia(user.id, {
      id: event.mediaId,
      caption: null,
      mediaType: "IMAGE",
      mediaUrl: null,
      thumbnailUrl: null,
      permalink: null,
      timestamp: new Date().toISOString(),
      likeCount: null,
      commentsCount: null,
    });
  }
  await upsertComment(user.id, {
    id: event.commentId,
    mediaId: event.mediaId,
    parentId: event.parentId,
    igFromId: event.fromId,
    igFromUsername: event.fromUsername,
    text: event.text,
    timestamp: event.timestamp,
    hidden: false,
    repliedPublic: false,
    repliedPrivate: false,
  });
  const comment = await getComment(user.id, event.commentId);
  if (!comment || comment.automationProcessedAt) return;
  await addLog({
    userId: user.id,
    type: "WEBHOOK",
    success: true,
    commentId: comment.id,
    mediaId: comment.mediaId,
    message: "댓글 webhook을 수신했습니다.",
  });
  await executeRuleOnComment(user, comment, false, event.notifiedAt);
}

export async function ingestWebhookMessage(event: {
  igUserId: string;
  senderId: string;
  payload?: string | null;
}) {
  const user = await findUserByIgId(event.igUserId);
  if (!user || user.isDemo || isDemoMode()) return;
  const token = plainToken(user);
  if (!token) return;
  const gates = await listPendingFollowGates(user.id);
  if (gates.length === 0) return;

  const gateId = parseFollowGatePayload(event.payload);
  const fromButton = gateId ? gates.filter((gate) => gate.id === gateId) : [];
  if (gateId && !fromButton.length) return;
  const profile = await lookupFollower(token, event.senderId);
  const named = profile.username
    ? gates.filter((gate) => sameInstagramUsername(gate.igFromUsername, profile.username))
    : [];
  const targets =
    fromButton.length > 0 ? fromButton : named.length > 0 ? named : !profile.username && gates.length === 1 ? gates : [];
  if (targets.length === 0) return;

  if (profile.status === "unknown") {
    await addLog({
      userId: user.id,
      type: "ERROR",
      success: false,
      message: "팔로워 여부를 확인하지 못했습니다.",
    });
    return;
  }

  const rules = new Map((await listRules(user.id)).map((rule) => [rule.id, rule]));
  for (const gate of targets) {
    const rule = rules.get(gate.ruleId);
    if (!rule?.enabled) {
      if (await claimFollowGate(gate.id, user.id)) await finishFollowGate(gate.id, "skipped");
      continue;
    }
    if (gate.fromRecentComments) {
      const original = await getComment(user.id, gate.commentId);
      if (!original || original.repliedPublic) {
        if (await claimFollowGate(gate.id, user.id)) await finishFollowGate(gate.id, "skipped");
        continue;
      }
    }
    if (profile.status === "not_follower") {
      const reminded = await claimFollowReminder(gate.id);
      if (!reminded) continue;
      try {
        const { reminderMessage, buttonLabel } = getFollowerMessages(rule);
        await sendDirectMessage(token, user.igUserId, event.senderId, reminderMessage, {
          title: buttonLabel,
          payload: followGatePayload(gate.id),
        });
        await addLog({ userId: user.id, ruleId: rule.id, commentId: gate.commentId, type: "PRIVATE_REPLY",
          success: true, message: "팔로우 확인 안내를 다시 보냈습니다." });
      } catch (error) {
        await addLog({
          userId: user.id,
          type: "ERROR",
          success: false,
          commentId: gate.commentId,
          ruleId: gate.ruleId,
          message: koreanError(error),
          meta: graphErrorPayload(error),
        });
      }
      await addLog({
        userId: user.id,
        type: "MATCH",
        success: false,
        commentId: gate.commentId,
        ruleId: gate.ruleId,
        message: "팔로워가 아니라 공개 대댓글과 DM을 보류했습니다.",
      });
      continue;
    }

    const claimed = await claimFollowGate(gate.id, user.id);
    if (!claimed) continue;
    const comment = await getComment(user.id, gate.commentId);
    if (gate.fromRecentComments && (!comment || comment.repliedPublic)) {
      await finishFollowGate(gate.id, "skipped");
      continue;
    }
    let delivered = false;
    const publicText = pickPublicReply(rule);
    if (publicText && comment && !comment.repliedPublic) {
      try {
        delivered = await publicReply(user, comment.id, publicText, rule.id);
        if (!delivered && gate.fromRecentComments) {
          await finishFollowGate(gate.id, "skipped");
          continue;
        }
      } catch (error) {
        await addLog({
          userId: user.id,
          type: "ERROR",
          success: false,
          commentId: gate.commentId,
          ruleId: gate.ruleId,
          message: koreanError(error),
          meta: graphErrorPayload(error),
        });
      }
    }
    if (rule.dmMessage) {
      try {
        await sendDirectMessage(token, user.igUserId, event.senderId, rule.dmMessage);
        delivered = true;
        await addLog({
          userId: user.id,
          type: "PRIVATE_REPLY",
          success: true,
          commentId: gate.commentId,
          mediaId: comment?.mediaId,
          ruleId: gate.ruleId,
          message: "팔로워 확인 후 DM을 보냈습니다.",
        });
      } catch (error) {
        await addLog({
          userId: user.id,
          type: "ERROR",
          success: false,
          commentId: gate.commentId,
          ruleId: gate.ruleId,
          message: koreanError(error),
          meta: graphErrorPayload(error),
        });
      }
    } else if (delivered) {
      try {
        await sendDirectMessage(token, user.igUserId, event.senderId, copy.followerPublicOnly);
        await addLog({ userId: user.id, ruleId: rule.id, commentId: gate.commentId, mediaId: comment?.mediaId,
          type: "PRIVATE_REPLY", success: true, message: "팔로워 확인 완료 DM을 보냈습니다." });
      } catch (error) {
        await addLog({
          userId: user.id,
          type: "ERROR",
          success: false,
          commentId: gate.commentId,
          ruleId: gate.ruleId,
          message: koreanError(error),
          meta: graphErrorPayload(error),
        });
      }
    }
    if (delivered) {
      await rememberFollower({
        userId: user.id,
        username: profile.username ?? gate.igFromUsername,
        senderIgsid: event.senderId,
      });
    }
    await finishFollowGate(gate.id, delivered ? "sent" : "pending");
  }
}

export async function resubscribe(user: UserRecord) {
  if (user.isDemo || isDemoMode()) {
    await setWebhookSubscribed(user.id, new Date());
    return { ok: true };
  }
  const token = plainToken(user);
  if (!token) throw new Error("token_expired");
  try {
    await subscribeApps(token, user.igUserId);
    await setWebhookSubscribed(user.id, new Date());
    return { ok: true };
  } catch (error) {
    await addLog({
      userId: user.id,
      type: "ERROR",
      success: false,
      message: copy.webhookOff,
      meta: graphErrorPayload(error),
    });
    return { ok: false };
  }
}

export async function disconnectUser(user: UserRecord) {
  await clearUserToken(user.id);
  await addLog({
    userId: user.id,
    type: "AUTH",
    success: true,
    message: "Instagram 연결을 해제했습니다.",
  });
}

export async function persistRefreshedToken(user: UserRecord, accessToken: string, expiresIn: number) {
  const expires = new Date(Date.now() + expiresIn * 1000).toISOString();
  await updateUserToken(user.id, encryptToken(accessToken), expires);
}

export { listComments, listLogs, listMedia, listRules, getMedia, getComment, saveRule, deleteRule };

import { graphGet } from "@/lib/instagram/client";
import { matchRule } from "@/lib/instagram/engine";
import { InstagramApiError, isGraphFieldError } from "@/lib/instagram/errors";
import { listMyMedia } from "@/lib/instagram/media";
import type { GraphList, IgComment, IgMedia } from "@/lib/instagram/types";
import { instagramTimestamp } from "@/lib/instagram/webhooks";
import { flattenComments } from "./actions.server";
import type { CommentItem, MediaItem, RuleItem } from "./types";

type Cursor = { after?: string; previous?: string };
type Task = ({ kind: "feed"; simple?: boolean } | { kind: "post"; mediaId: string }) & Cursor;
export type CommentSource = Task[];
type Imported = Omit<CommentItem, "media" | "automationProcessedAt">;
type Post = IgMedia & { comments?: GraphList<IgComment> };
const commentFields = "id,text,username,timestamp,from,replies.limit(25){id,text,timestamp,from,username}";
const mediaFields = "id,caption,media_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count";
const day = 86_400_000;

function nextTask<T extends Task>(page: GraphList<unknown>, task: T): T | null {
  if (!page.paging?.next) return null;
  // Never store or follow a paging URL (it may include credentials). Rebuild
  // the same edge with the opaque cursor and the account's own token.
  const after = page.paging.cursors?.after || new URL(page.paging.next).searchParams.get("after");
  if (!after || after === task.after || after === task.previous) throw new Error("invalid_comment_cursor");
  return { ...task, after, ...(task.after ? { previous: task.after } : {}) };
}

/** One read-only source page. Only original creation times qualify, even for
 * comments delivered or synced late. No standalone request per reply thread. */
export async function readRecentCommentPage(token: string, tasks: CommentSource, activatedAt: string,
  rule: RuleItem, owner: { igUserId: string; username: string }) {
  const [task, ...rest] = tasks;
  if (!task) throw new Error("missing_comment_source");
  const high = Date.parse(activatedAt), low = high - day;
  const rows: Imported[] = [], media: MediaItem[] = [], candidates = new Set<string>();
  const follow: Task[] = [];

  function collect(mediaId: string, page: GraphList<IgComment>, cursor: Task) {
    if (!Array.isArray(page.data)) throw new Error("invalid_comment_page");
    let reachedOld = false;
    for (const root of page.data) {
      const time = instagramTimestamp(root.timestamp);
      if (!time || !root.id) continue;
      const ms = Date.parse(time);
      if (ms < low) { reachedOld = true; continue; }
      if (ms > high) continue;
      const group: Imported[] = [];
      flattenComments(mediaId, [{ ...root, timestamp: time }], null, group);
      rows.push(...group);
      const first = group[0];
      const uncertain = root.replies && (!Array.isArray(root.replies.data) || root.replies.paging?.next);
      const answered = group.slice(1).some(r =>
        (!r.igFromId && !r.igFromUsername) || r.igFromId === owner.igUserId ||
        r.igFromUsername?.toLowerCase() === owner.username.toLowerCase());
      if (!first || (!first.igFromId && !first.igFromUsername) || uncertain || answered) continue;
      if (matchRule([rule], first, owner).rule) candidates.add(root.id);
    }
    // The /comments edge is newest first. Continue past post-activation comments;
    // stop only when the lower edge of the fixed window has been reached.
    if (!reachedOld) {
      const next = nextTask(page, cursor);
      if (next) follow.push(next);
    }
  }

  if (task.kind === "post") {
    if (!task.mediaId || (rule.scope === "MEDIA" && rule.mediaId !== task.mediaId)) throw new Error("invalid_comment_media");
    const page = await graphGet<GraphList<IgComment>>(token, `/${encodeURIComponent(task.mediaId)}/comments`,
      { fields: commentFields, limit: "50", ...(task.after ? { after: task.after } : {}) }, false);
    collect(task.mediaId, page, task);
  } else {
    if (rule.scope !== "ALL") throw new Error("invalid_comment_scope");
    let simple = task.simple ?? false;
    let posts: GraphList<Post>;
    try {
      posts = simple ? await listMyMedia(token, task.after) : await graphGet<GraphList<Post>>(token, "/me/media", {
        fields: `${mediaFields},comments.limit(10){${commentFields}}`, limit: "8", ...(task.after ? { after: task.after } : {}),
      }, false);
    } catch (e) {
      if (simple || !(isGraphFieldError(e) || (e instanceof InstagramApiError && e.code === 1))) throw e;
      simple = true;
      posts = await listMyMedia(token, task.after);
    }
    if (!Array.isArray(posts.data)) throw new Error("invalid_media_page");
    for (const post of posts.data) {
      if (!post.id) continue;
      const taskForPost: Task = { kind: "post", mediaId: post.id };
      const before = rows.length;
      if (!simple && post.comments) collect(post.id, post.comments, taskForPost);
      else if (post.comments_count !== 0) follow.push(taskForPost);
      if (rows.length === before && !follow.some(t => t.kind === "post" && t.mediaId === post.id)) continue;
      media.push({
        id: post.id, caption: post.caption ?? null, mediaType: post.media_type ?? "IMAGE",
        mediaUrl: post.media_url ?? null, thumbnailUrl: post.thumbnail_url ?? post.media_url ?? null,
        permalink: post.permalink ?? null, timestamp: post.timestamp ?? null,
        commentsCount: post.comments_count ?? null, likeCount: post.like_count ?? null,
      });
    }
    const next = nextTask(posts, { ...task, simple });
    if (next) follow.push(next);
  }
  const remaining = [...follow, ...rest];
  return { rows, media, ids: [...candidates], remaining: remaining.length ? remaining : null };
}

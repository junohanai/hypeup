import { graphDelete, graphGet, graphPost } from "./client";
import { isGraphFieldError } from "./errors";
import type { GraphList, IgComment } from "./types";

export async function listMediaComments(token: string, mediaId: string): Promise<GraphList<IgComment>> {
  try {
    return await graphGet<GraphList<IgComment>>(token, `/${mediaId}/comments`, {
      fields: "id,text,username,timestamp,from,replies{id,text,username,timestamp,from}",
    });
  } catch (error) {
    if (!isGraphFieldError(error)) throw error;
    return graphGet<GraphList<IgComment>>(token, `/${mediaId}/comments`, {
      fields: "id,text,timestamp",
    });
  }
}

export function readCommentOrigin(token: string, commentId: string) {
  return graphGet<{ id: string; timestamp?: string; parent_id?: string }>(
    token, `/${encodeURIComponent(commentId)}`, { fields: "id,timestamp,parent_id" }, false,
  );
}

export function replyToComment(token: string, commentId: string, message: string): Promise<{ id: string }> {
  // The first write may have succeeded even when its response is lost.
  return graphPost<{ id: string }>(token, `/${commentId}/replies`, { message }, undefined, false);
}

export async function hideComment(token: string, commentId: string, hidden: boolean): Promise<unknown> {
  return graphPost(token, `/${commentId}`, undefined, { hide: hidden ? "true" : "false" });
}

export async function deleteComment(token: string, commentId: string): Promise<unknown> {
  return graphDelete(token, `/${commentId}`);
}

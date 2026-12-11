import { getSql } from "@/lib/db";
import { matchRule } from "@/lib/instagram/engine";
import { deliverMatchedRule } from "./actions.server";
import { decryptToken } from "./crypto.server";
import { InstagramApiError, koreanError } from "@/lib/instagram/errors";
import { readRecentCommentPage, type CommentSource } from "./recent-comment-source.server";
import { addLog, findUserById, getComment, getRule, upsertMediaBatch, upsertCommentBatch } from "./repo";

const batchSize = 12;
type Batch = { lease: string; rule_id: string; user_id: string; ids: string[]; activated_at: Date | string;
  source_state: CommentSource | null; source_failures: number };

// The same processed flag arbitrates between a new-comment webhook, a repeated
// worker request and overlapping rules. A closed/replaced run cannot claim.
async function claimUnanswered(batch: Batch, commentId: string) {
  const sql = await getSql();
  const rows = await sql.query(
    `with claimed as (update hypeup_comment c set automation_processed_at = now()
     from hypeup_rule_backfill b join hypeup_rule r on r.id=b.rule_id and r.user_id=b.user_id
       join hypeup_user u on u.id=b.user_id
     where b.lease=$1 and b.rule_id=$2 and b.user_id=$3 and c.id=$4 and c.user_id=b.user_id
       and b.available_at > now() and r.enabled and r.enabled_since=b.activated_at
       and c.id=any(b.comment_ids[b.position+1:b.position+$5])
       and c.timestamp between b.activated_at - interval '24 hours' and b.activated_at
       and (r.scope='ALL' or c.media_id=r.media_id) and c.parent_id is null
       and (c.ig_from_id is not null or c.ig_from_username is not null)
       and c.ig_from_id is distinct from u.ig_user_id
       and lower(c.ig_from_username) is distinct from lower(u.username)
       and c.automation_processed_at is null and not c.replied_public and not c.replied_private
       and not exists (select 1 from hypeup_comment child where child.user_id=c.user_id
         and child.media_id=c.media_id and child.parent_id=c.id
         and (child.ig_from_id=u.ig_user_id or lower(child.ig_from_username)=lower(u.username)
              or (child.ig_from_id is null and child.ig_from_username is null)))
     returning c.id), counted as (
       update hypeup_rule_backfill_result set matched=matched+1
       where rule_id=$2 and user_id=$3 and exists(select 1 from claimed)
     ) select id from claimed`,
    [batch.lease, batch.rule_id, batch.user_id, commentId, batchSize],
  );
  return rows.length === 1;
}

async function sourceFailed(batch: Batch, error: unknown) {
  const sql = await getSql();
  const rate = error instanceof InstagramApiError && (error.status === 429 ||
    [4,17,32,613,80002].includes(error.code ?? 0));
  const transient = rate || (error instanceof InstagramApiError && error.status >= 500) ||
    error instanceof TypeError || (error instanceof Error && ["AbortError","TimeoutError"].includes(error.name));
  const retry = transient && batch.source_failures < 2;
  const rows = await sql.query(retry
    ? `with changed as (update hypeup_rule_backfill set source_failures=source_failures+1,lease=null,wake_ticket=null,
        available_at=now()+($3::int * interval '1 second') where rule_id=$1 and lease=$2 returning rule_id,activated_at)
       update hypeup_rule_backfill_result s set state='waiting' from changed c
       where s.rule_id=c.rule_id and s.activated_at=c.activated_at returning s.rule_id`
    : `with changed as (delete from hypeup_rule_backfill where rule_id=$1 and lease=$2 returning rule_id,activated_at)
       update hypeup_rule_backfill_result s set state='failed' from changed c
       where s.rule_id=c.rule_id and s.activated_at=c.activated_at returning s.rule_id`,
  retry ? [batch.rule_id,batch.lease,rate ? 900 : 60*(batch.source_failures+1)] : [batch.rule_id,batch.lease]);
  if (rows.length) await addLog({userId:batch.user_id,ruleId:batch.rule_id,type:"ERROR",success:false,
    message: retry ? "Instagram 댓글 조회를 잠시 뒤 다시 시도해요." : "최근 24시간 댓글을 끝까지 확인하지 못했어요. " + koreanError(error)});
}

export async function processRecentComments(ticket: string) {
  const sql = await getSql();
  const [batch] = await sql.query<Batch>(
    `update hypeup_rule_backfill set wake_ticket=null, lease=gen_random_uuid(),
       available_at=clock_timestamp()+interval '3 minutes'
     where wake_ticket=$1 and available_at > clock_timestamp()
     returning lease, rule_id, user_id, activated_at, source_state, source_failures,
       comment_ids[position+1:position+$2] as ids`,
    [ticket, batchSize],
  );
  if (!batch) return false;
  const [rule, user] = await Promise.all([
    getRule(batch.user_id, batch.rule_id), findUserById(batch.user_id),
  ]);
  let scanned = 0;
  const deadline = Date.now() + 25_000;
  if (rule?.enabled && user && !batch.ids.length && batch.source_state) {
    let page: Awaited<ReturnType<typeof readRecentCommentPage>>;
    try {
      if (!user.tokenCipher) throw new Error("token_expired");
      page = await readRecentCommentPage(decryptToken(user.tokenCipher), batch.source_state,
        new Date(batch.activated_at).toISOString(), rule, user);
    } catch (error) {
      await sourceFailed(batch, error);
      return true;
    }
    await upsertMediaBatch(user.id, page.media, true);
    await upsertCommentBatch(user.id, page.rows);
    const [updated] = await sql.query<{ids: string[]}>(
      `with changed as (update hypeup_rule_backfill set comment_ids=$3::text[],position=0,source_state=$4::jsonb,
          source_failures=0 where rule_id=$1 and lease=$2 returning rule_id,activated_at,comment_ids[1:$5] as ids),
        progress as (update hypeup_rule_backfill_result s set state='checking' from changed c
          where s.rule_id=c.rule_id and s.activated_at=c.activated_at)
       select ids from changed`,
      [batch.rule_id,batch.lease,page.ids,page.remaining ? JSON.stringify(page.remaining) : null,batchSize],
    );
    if (!updated) return true; // Rule stopped or changed while Instagram was being read.
    batch.ids = updated.ids;
  }
  if (rule?.enabled && user) {
    for (const id of batch.ids) {
      if (scanned && Date.now() >= deadline) break;
      const comment = await getComment(user.id, id);
      if (comment && !comment.automationProcessedAt && !comment.repliedPublic && !comment.repliedPrivate &&
          matchRule([rule], comment, user).rule && await claimUnanswered(batch, id)) {
        await deliverMatchedRule(user, comment, rule, true);
      }
      scanned++;
    }
  } else {
    scanned = batch.ids.length;
  }
  const done = await sql.query(
    `with finished as (delete from hypeup_rule_backfill where rule_id=$1 and lease=$2 and source_state is null
         and position+$3 >= cardinality(comment_ids) returning rule_id,activated_at),
       marked as (update hypeup_rule_backfill_result s set state='complete' from finished f
         where s.rule_id=f.rule_id and s.activated_at=f.activated_at)
     select rule_id from finished`,
    [batch.rule_id, batch.lease, scanned],
  );
  if (!done.length) {
    const advanced = await sql.query(
      `update hypeup_rule_backfill set position=position+$3, lease=null, available_at=now()
       where rule_id=$1 and lease=$2 returning rule_id`, [batch.rule_id, batch.lease, scanned],
    );
    if (advanced.length) await sql`select wake_hypeup_rule_backfill(${batch.rule_id})`;
  }
  return true;
}

// Local/demo installations without pg_net can finish the same durable queue inline.
// Production uses the post-commit wake and remains independent of the open page.
export async function finishRecentCommentsWithoutTransport(userId: string, ruleId: string) {
  const sql = await getSql();
  for (;;) {
    const [row] = await sql.query<{ wake_ticket: string }>(
      `update hypeup_rule_backfill set wake_ticket=gen_random_uuid(), available_at=now()+interval '2 minutes'
       where user_id=$1 and rule_id=$2 and available_at<=now()
         and to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is null
       returning wake_ticket`, [userId, ruleId],
    );
    if (!row || !(await processRecentComments(row.wake_ticket))) return;
  }
}

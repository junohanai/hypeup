import { getSql } from "@/lib/db";
import { matchRule } from "@/lib/instagram/engine";
import { deliverMatchedRule } from "./actions.server";
import { findUserById, getComment, getRule } from "./repo";

const batchSize = 12;
type Batch = { lease: string; rule_id: string; user_id: string; ids: string[] };

// The same processed flag arbitrates between a new-comment webhook, a repeated
// worker request and overlapping rules. A closed/replaced run cannot claim.
async function claimUnanswered(batch: Batch, commentId: string) {
  const sql = await getSql();
  const rows = await sql.query(
    `update hypeup_comment c set automation_processed_at = now()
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
     returning c.id`,
    [batch.lease, batch.rule_id, batch.user_id, commentId, batchSize],
  );
  return rows.length === 1;
}

export async function processRecentComments(ticket: string) {
  const sql = await getSql();
  const [batch] = await sql.query<Batch>(
    `update hypeup_rule_backfill set wake_ticket=null, lease=gen_random_uuid(),
       available_at=clock_timestamp()+interval '3 minutes'
     where wake_ticket=$1 and available_at > clock_timestamp()
     returning lease, rule_id, user_id, comment_ids[position+1:position+$2] as ids`,
    [ticket, batchSize],
  );
  if (!batch) return false;
  const [rule, user] = await Promise.all([
    getRule(batch.user_id, batch.rule_id), findUserById(batch.user_id),
  ]);
  let scanned = 0;
  const deadline = Date.now() + 25_000;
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
    "delete from hypeup_rule_backfill where rule_id=$1 and lease=$2 and position+$3 >= cardinality(comment_ids) returning rule_id",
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

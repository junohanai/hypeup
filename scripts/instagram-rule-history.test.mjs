import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

test("upgrade preserves live rules and only attributes identifiable historical deliveries", async () => {
  const db = new PGlite();
  const migration = name => readFile(new URL("../migrations/" + name, import.meta.url), "utf8");
  try {
    for (const name of ["0002_hypeup.sql","0004_followers_only.sql","0018_comment_automation_activation.sql","0019_rule_recent_comments.sql"])
      await db.exec(await migration(name));
    await db.exec(`
      insert into hypeup_user(id,ig_user_id,username) values ('owner','biz','shop');
      insert into hypeup_media(id,user_id,media_type) values ('m','owner','IMAGE');
      insert into hypeup_rule(id,user_id,name,enabled,scope,match_mode,public_replies)
        values ('r','owner','Links',true,'MEDIA','ANY',array['룰 문구']);
      insert into hypeup_comment(id,user_id,media_id,parent_id,ig_from_id,text,timestamp)
        values ('echo','owner','m','c','biz','룰 문구',now()-interval '4 seconds');
      insert into hypeup_follow_gate(id,user_id,comment_id,rule_id,status,created_at)
        values ('g','owner','c','r','sent',now()-interval '40 seconds');
      insert into hypeup_event_log(id,user_id,comment_id,media_id,rule_id,type,success,message,created_at) values
        ('match','owner','c','m','r','MATCH',true,'matched',now()-interval '60 seconds'),
        ('button','owner','c','m',null,'PRIVATE_REPLY',true,'팔로우 확인 버튼을 보냈습니다.',now()-interval '35 seconds'),
        ('public','owner','c','m',null,'PUBLIC_REPLY',true,'공개 대댓글을 보냈습니다.',now()-interval '3 seconds'),
        ('final','owner','c','m','r','PRIVATE_REPLY',true,'팔로워 확인 후 DM을 보냈습니다.',now()-interval '2 seconds'),
        ('manual','owner','c2','m',null,'PUBLIC_REPLY',true,'공개 대댓글을 보냈습니다.',now()),
        ('fail','owner','c','m',null,'PRIVATE_REPLY',false,'팔로우 확인 버튼을 보냈습니다.',now());
    `);
    await db.exec(await migration("0020_rule_delivery_and_comment_source.sql"));
    const events=(await db.query("select id,rule_id from hypeup_event_log order by id")).rows;
    assert.deepEqual(Object.fromEntries(events.map(e=>[e.id,e.rule_id])),{
      button:"r",fail:null,final:"r",manual:null,match:"r",public:"r",
    });
    assert.equal((await db.query("select enabled from hypeup_rule where id='r'")).rows[0].enabled,true);
    assert.deepEqual((await db.query("select rule_id from hypeup_rule_backfill")).rows,[]);
    assert.deepEqual((await db.query("select rule_id from hypeup_rule_backfill_result")).rows,[]);
  } finally { await db.close(); }
});

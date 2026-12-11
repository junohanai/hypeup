import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createServer } from "vite";

test("new-comment automation on an isolated database and stub Instagram transport", async (t) => {
  for (const [k, v] of Object.entries({
    DATABASE_URL: "",
    SUPABASE_DB_URL: "",
    POSTGRES_URL: "",
    POSTGRES_PRISMA_URL: "",
    INSTAGRAM_APP_ID: "fixture",
    APP_ENCRYPTION_KEY: "12".repeat(32),
  })) {
    const old = process.env[k];
    process.env[k] = v;
    t.after(() => {
      if (old === undefined) delete process.env[k];
      else process.env[k] = old;
    });
  }
  const server = await createServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    envDir: false,
    optimizeDeps: { noDiscovery: true, include: [] },
    resolve: {
      alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) },
    },
    server: { middlewareMode: true, ws: false, watch: null },
  });
  let db;
  try {
    const { dbSource, getPglite, getSql } =
      await server.ssrLoadModule("/src/lib/db.ts");
    assert.equal(dbSource, "pglite");
    db = await getPglite();
    const sql = await getSql();
    const { encryptToken } = await server.ssrLoadModule(
      "/src/lib/hypeup/crypto.server.ts",
    );
    const {
      ingestWebhookComment: ingest,
      executeRuleOnComment,
      ingestWebhookMessage,
      publicReply, privateReply,
    } = await server.ssrLoadModule("/src/lib/hypeup/actions.server.ts");
    const {
      saveRule,
      listRules,
      listRuleActivity,
      getComment,
      findUserById,
      upsertCommentBatch,
    } = await server.ssrLoadModule("/src/lib/hypeup/repo.ts");
    const { processRecentComments, finishRecentCommentsWithoutTransport } =
      await server.ssrLoadModule("/src/lib/hypeup/recent-comments.server.ts");
    await sql`insert into hypeup_user (id,ig_user_id,username,token_cipher)
      values ('operator','biz','owner',${encryptToken("fixture-token")})`;
    const owner = await findUserById("operator");
    const rule = {
      id: "rule",
      name: "안내",
      enabled: true,
      scope: "ALL",
      mediaId: null,
      matchMode: "CONTAINS",
      keywords: ["링크"],
      excludeKeywords: [],
      publicReplies: ["확인해 주세요"],
      dmMessage: "안내",
      hideComment: false,
      followersOnly: false,
      sortOrder: 0,
    };
    const time = (delta) => new Date(Date.now() + delta).toISOString();
    const event = (id, patch = {}) => ({
      igUserId: "biz",
      commentId: id,
      fromId: "reader",
      fromUsername: "reader",
      text: "링크",
      mediaId: "post",
      parentId: null,
      timestamp: time(1000),
      notifiedAt: time(1000),
      ...patch,
    });
    const calls = [];
    const responses = new Map();
    t.mock.method(globalThis, "fetch", async (input, init) => {
      const url = new URL(input);
      assert.equal(url.hostname, "graph.instagram.com");
      const path = url.pathname.replace(/^\/v\d+\.\d+/, "");
      const body = init.body ? JSON.parse(init.body) : null;
      const key = path.endsWith("/messages")
        ? (body.recipient.comment_id ?? body.recipient.id)
        : path;
      calls.push({
        method: init.method,
        path,
        key,
        fields: url.searchParams.get("fields"),
      });
      if (responses.has(key)) return responses.get(key)(url);
      if (init.method === "GET")
        throw new Error("unexpected Instagram read " + path);
      return Response.json({ id: "sent" });
    });

    await t.test(
      "saving has no backlog, stale deliveries cannot send, and a duplicate webhook sends once",
      async () => {
        await ingest(event("already-here", { timestamp: time(-60000) }));
        await saveRule(owner.id, rule);
        assert.equal(
          (await getComment(owner.id, "already-here")).automationProcessedAt,
          null,
        );
        await ingest(event("already-here")); // a later delivery must not replace the original timestamp
        await ingest(event("delayed-old", { timestamp: time(-35000) }));
        assert.equal(calls.length, 0);
        const fresh = event("fresh");
        await Promise.all([ingest(fresh), ingest(fresh)]);
        await ingest(fresh);
        assert.deepEqual(
          calls.map((c) => c.key),
          ["/fresh/replies", "fresh"],
        );
      },
    );
    await t.test(
      "edits preserve the activation boundary and turning a rule back on resets it",
      async () => {
        const [initial] = await listRules(owner.id);
        await saveRule(owner.id, { ...rule, name: "이름 변경" });
        assert.equal(
          (await listRules(owner.id))[0].enabledSince,
          initial.enabledSince,
        );
        await saveRule(owner.id, { ...rule, enabled: false });
        const pausedAt = new Date().toISOString();
        calls.length = 0;
        await ingest(event("while-off", { timestamp: pausedAt }));
        await saveRule(owner.id, rule);
        const [resumed] = await listRules(owner.id);
        assert.ok(
          Date.parse(resumed.enabledSince) > Date.parse(initial.enabledSince),
        );
        await ingest(event("while-off", { timestamp: pausedAt }));
        await ingest(event("at-boundary", { timestamp: resumed.enabledSince }));
        assert.deepEqual(calls, []);
        await ingest(event("after-resume"));
        assert.deepEqual(
          calls.map((c) => c.key),
          ["/after-resume/replies", "after-resume"],
        );
      },
    );
    await t.test(
      "uses a matching older rule when the higher priority rule was enabled too late",
      async () => {
        await sql`update hypeup_rule set enabled_since=now()-interval '2 minutes' where id='rule'`;
        await saveRule(owner.id, {
          ...rule,
          id: "newer",
          sortOrder: -1,
          dmMessage: null,
          publicReplies: ["newer"],
        });
        calls.length = 0;
        await ingest(event("between", { timestamp: time(-60000) }));
        assert.deepEqual(
          calls.map((c) => c.key),
          ["/between/replies", "between"],
        );
        await saveRule(owner.id, {
          ...rule,
          id: "newer",
          enabled: false,
          sortOrder: -1,
        });
      },
    );
    await t.test(
      "unknown creation time is checked only for matching events, a notification time alone cannot authorize sending",
      async () => {
        const noTime = { timestamp: null, notifiedAt: time(1000) };
        calls.length = 0;
        await ingest(event("unmatched", { ...noTime, text: "hi" }));
        await ingest(
          event("old-notification", { ...noTime, notifiedAt: time(-300000) }),
        );
        assert.deepEqual(calls, []);
        responses.set("/old-origin", () =>
          Response.json({ id: "old-origin", timestamp: time(-300000) }),
        );
        responses.set("/no-origin", () => Response.json({ id: "no-origin" }));
        responses.set("/child-origin", () =>
          Response.json({
            id: "child-origin",
            timestamp: time(1000),
            parent_id: "parent",
          }),
        );
        responses.set("/new-origin", () =>
          Response.json({ id: "new-origin", timestamp: time(1000) }),
        );
        for (const id of [
          "old-origin",
          "no-origin",
          "child-origin",
          "new-origin",
        ])
          await ingest(event(id, noTime));
        assert.deepEqual(
          calls.map((c) => c.key),
          [
            "/old-origin",
            "/no-origin",
            "/child-origin",
            "/new-origin",
            "/new-origin/replies",
            "new-origin",
          ],
        );
        assert.ok(
          calls
            .filter((c) => c.method === "GET")
            .every((c) => c.fields === "id,timestamp,parent_id"),
        );
      },
    );
    await t.test(
      "an observed owner reply skips only the public response, without an Instagram lookup",
      async () => {
        calls.length = 0;
        await ingest(
          event("owner-reply", {
            fromId: "biz",
            fromUsername: "owner",
            parentId: "answered",
          }),
        );
        await ingest(event("answered"));
        assert.deepEqual(
          calls.map((c) => c.key),
          ["answered"],
        );
        assert.ok((await getComment(owner.id, "answered")).repliedPublic);

        await ingest(
          event("known-owner", { fromId: "biz", fromUsername: "owner" }),
        );
        // The sync supplies the parent ID while only the earlier webhook supplied the author.
        await upsertCommentBatch(owner.id, [
          {
            id: "known-owner",
            mediaId: "post",
            parentId: "imported-parent",
            igFromId: null,
            igFromUsername: null,
            text: "",
            timestamp: time(1000),
            hidden: false,
            repliedPublic: false,
            repliedPrivate: false,
          },
        ]);
        await ingest(event("imported-parent"));
        await ingest(event("other-reply", { parentId: "unanswered" }));
        await ingest(event("unanswered"));
        assert.deepEqual(
          calls.map((c) => c.key),
          ["answered", "imported-parent", "/unanswered/replies", "unanswered"],
        );
      },
    );
    await t.test(
      "duplicate private reply is scoped to the comment and recipient-unavailable is separate",
      async () => {
        const failure = (subcode) =>
          Response.json(
            {
              error: { code: 100, error_subcode: subcode, message: "fixture" },
            },
            { status: 400 },
          );
        responses.set("used", () => failure(2534023));
        responses.set("missing-reader", () => failure(2534014));
        calls.length = 0;
        await ingest(event("used"));
        assert.equal((await getComment(owner.id, "used")).repliedPrivate, true);
        await executeRuleOnComment(
          owner,
          await getComment(owner.id, "used"),
          true,
        );
        await ingest(event("second-post-comment", { mediaId: "second-post" }));
        await ingest(event("missing-reader"));
        assert.equal(
          (await getComment(owner.id, "missing-reader")).repliedPrivate,
          false,
        );
        const { message } = (
          await sql`select message from hypeup_event_log where comment_id='missing-reader' and type='ERROR'`
        )[0];
        assert.match(message, /수신자/);
        assert.deepEqual(
          calls.map((c) => c.key),
          [
            "/used/replies",
            "used",
            "/second-post-comment/replies",
            "second-post-comment",
            "/missing-reader/replies",
            "missing-reader",
          ],
        );
      },
    );
    await t.test("a failed public write is never blindly retried", async () => {
      calls.length = 0;
      responses.set("/uncertain/replies", () => {
        throw new Error("response lost");
      });
      await ingest(event("uncertain"));
      assert.deepEqual(
        calls.map((c) => c.key),
        ["/uncertain/replies", "uncertain"],
      );
    });
    await t.test(
      "a follower button from before a pause does not revive after re-enable",
      async () => {
        calls.length = 0;
        await saveRule(owner.id, { ...rule, followersOnly: true });
        await ingest(event("gate"));
        const [gate] =
          await sql`select id from hypeup_follow_gate where comment_id='gate' and status='pending'`;
        assert.ok(gate);
        await saveRule(owner.id, {
          ...rule,
          enabled: false,
          followersOnly: true,
        });
        await saveRule(owner.id, { ...rule, followersOnly: true });
        await ingestWebhookMessage({
          igUserId: "biz",
          senderId: "reader",
          payload: "hypeup_follow:" + gate.id,
        });
        assert.deepEqual(
          calls.map((c) => c.key),
          ["gate"],
        );
      },
    );
    const recentRule = { ...rule, id: "retro", scope: "MEDIA", mediaId: "retro-post",
      name: "최근 댓글", excludeKeywords: ["제외"], publicReplies: ["확인했어요"], followersOnly: false };
    await sql`insert into hypeup_media (id,user_id,media_type) values
      ('retro-post','operator','IMAGE'), ('elsewhere','operator','IMAGE')`;
    const recent = (id, patch = {}) => ({
      id, mediaId: "retro-post", parentId: null, igFromId: "visitor", igFromUsername: "visitor",
      text: "링크", timestamp: time(-60000), hidden: false, repliedPublic: false, repliedPrivate: false, ...patch,
    });
    async function ticketFor(ruleId) {
      const [row] = await sql.query(`update hypeup_rule_backfill
        set wake_ticket=gen_random_uuid(), available_at=now()+interval '2 minutes' where rule_id=$1 returning wake_ticket`, [ruleId]);
      return row?.wake_ticket;
    }
    const jobs = (id) => sql.query("select rule_id,position from hypeup_rule_backfill where rule_id=$1", [id]);
    // Simulate the official per-post edge with nested replies. This fake is
    // only for the existing fixtures; the missing-data regression below uses
    // an independent Instagram response.
    async function fixturePost(mediaId) {
      const all = await sql.query("select * from hypeup_comment where media_id=$1 and id<>'retro-imported-later'", [mediaId]);
      const fields = c => ({id:c.id,text:c.text,timestamp:c.timestamp,from:{id:c.ig_from_id,username:c.ig_from_username}});
      return Response.json({data:all.filter(c=>!c.parent_id).map(c=>({...fields(c),
        replies:{data:all.filter(child=>child.parent_id===c.id).map(fields)}}))});
    }
    responses.set("/retro-post/comments", () => fixturePost("retro-post"));
    responses.set("/wake-post/comments", () => fixturePost("wake-post"));

    await t.test("24h is opt-in on activation only; save, refresh, stale retry and later re-enable do not opt in", async () => {
      await upsertCommentBatch(owner.id, [recent("retro-no-default")]);
      calls.length = 0;
      await saveRule(owner.id, { ...recentRule, enabled: false }, true);
      await saveRule(owner.id, recentRule);
      await saveRule(owner.id, { ...recentRule, name: "edit" }, true);
      assert.deepEqual(await jobs(recentRule.id), []);
      await saveRule(owner.id, { ...recentRule, enabled: false });
      await saveRule(owner.id, recentRule, true);
      const ticket = await ticketFor(recentRule.id);
      assert.ok(ticket);
      const [persisted] = await sql`select include_recent_comments from hypeup_rule where id='retro'`;
      assert.equal(persisted.include_recent_comments, false);
      await saveRule(owner.id, { ...recentRule, enabled: false });
      await saveRule(owner.id, recentRule);
      assert.equal(await processRecentComments(ticket), false);
      await finishRecentCommentsWithoutTransport(owner.id, recentRule.id);
      assert.deepEqual(calls, []);
      await saveRule(owner.id, { ...recentRule, enabled: false });
    });

    await t.test("checked creation freezes the 24h window and finishes several batches once with one bundled read", async () => {
      const id = "retro-window";
      const batchRule = { ...recentRule, id };
      const expected = ["retro-no-default", "retro-boundary", "retro-at-start", "retro-plain", "retro-other-child",
        ...Array.from({ length: 18 }, (_, i) => "retro-bulk-" + i)];
      const blocked = [
        recent("retro-too-old"), recent("retro-future"), recent("retro-unknown-time", { timestamp: null }),
        recent("retro-unknown-author", { igFromId: null, igFromUsername: null }),
        recent("retro-self", { igFromId: "biz" }), recent("retro-self-name", { igFromUsername: "OWNER" }),
        recent("retro-has-owner"), recent("retro-owner-child", { parentId: "retro-has-owner", igFromUsername: "OwNeR" }),
        recent("retro-has-unknown-child"), recent("retro-unidentified", { parentId: "retro-has-unknown-child", igFromId: null, igFromUsername: null }),
        recent("retro-public-flag", { repliedPublic: true }), recent("retro-private-flag", { repliedPrivate: true }),
        recent("retro-processed", { automationProcessedAt: time(-25000) }),
        recent("retro-nested", { parentId: "retro-plain" }), recent("retro-excluded", { text: "링크 제외" }),
        recent("retro-unmatched", { text: "옷" }), recent("retro-other-post", { mediaId: "elsewhere" }),
        recent("retro-reply-arrives"), recent("retro-not-owner", { parentId: "retro-other-child" }),
      ];
      await sql`begin`;
      try {
        await upsertCommentBatch(owner.id, [...expected.map((x) => recent(x)), ...blocked]);
        await sql`update hypeup_comment set timestamp=now()-interval '24 hours' where id='retro-boundary'`;
        await sql`update hypeup_comment set timestamp=now()-interval '24 hours 0.001 seconds' where id='retro-too-old'`;
        await sql`update hypeup_comment set timestamp=now() where id='retro-at-start'`;
        await sql`update hypeup_comment set timestamp=now()+interval '0.001 seconds' where id='retro-future'`;
        await saveRule(owner.id, batchRule, true);
        await sql`commit`;
      } catch (e) { await sql`rollback`; throw e; }
      await upsertCommentBatch(owner.id, [
        recent("retro-late-child", { parentId: "retro-reply-arrives", igFromId: "biz" }),
        recent("retro-imported-later"),
      ]);
      calls.length = 0;
      await finishRecentCommentsWithoutTransport("someone-else", id);
      assert.deepEqual(calls, []);
      await saveRule(owner.id, batchRule, true); // Retry of confirmation cannot replace the snapshot.
      const ticket = await ticketFor(id);
      const results = await Promise.all([processRecentComments(ticket), processRecentComments(ticket)]);
      assert.deepEqual(results.sort(), [false, true]);
      assert.ok((await jobs(id))[0].position > 0);
      await finishRecentCommentsWithoutTransport(owner.id, id);
      await finishRecentCommentsWithoutTransport(owner.id, id);
      assert.deepEqual(await jobs(id), []);
      assert.deepEqual(calls.filter((c) => c.method === "GET").map(c=>c.path), ["/retro-post/comments"]);
      assert.deepEqual(calls.filter((c) => c.path.endsWith("/messages")).map((c) => c.key).sort(), [...expected].sort());
      assert.deepEqual(calls.filter((c) => c.path.endsWith("/replies")).map((c) => c.path).sort(),
        expected.map((x) => "/" + x + "/replies").sort());
      assert.equal((await getComment(owner.id, "retro-reply-arrives")).automationProcessedAt, null);
      await saveRule(owner.id, { ...batchRule, enabled: false });
    });

    await t.test("editing the audience cancels outstanding work and a new unchecked activation cannot replay it", async () => {
      const id = "retro-edited", draft = { ...recentRule, id };
      await saveRule(owner.id, draft, true);
      const ticket = await ticketFor(id);
      await saveRule(owner.id, { ...draft, matchMode: "ANY" }, true);
      assert.deepEqual(await jobs(id), []);
      assert.equal(await processRecentComments(ticket), false);
      await saveRule(owner.id, { ...draft, enabled: false });
      await saveRule(owner.id, draft);
      assert.deepEqual(await jobs(id), []);
    });

    await t.test("an owner reply while a retrospective comment waits for a follower button stops the remaining actions", async () => {
      const id = "retro-follow", draft = { ...recentRule, id, followersOnly: true, keywords: ["팔로우 확인"] };
      await upsertCommentBatch(owner.id, [recent("retro-wait", { text: "팔로우 확인" })]);
      calls.length = 0;
      await saveRule(owner.id, draft, true);
      await finishRecentCommentsWithoutTransport(owner.id, id);
      assert.deepEqual(calls.filter(c=>c.method==="POST").map((c) => c.key), ["retro-wait"]);
      const [g] = await sql`select id from hypeup_follow_gate where comment_id='retro-wait' and from_recent_comments`;
      assert.ok(g);
      await upsertCommentBatch(owner.id, [recent("retro-wait-child", { parentId: "retro-wait", igFromUsername: "OWNER" })]);
      responses.set("/retro-reader", () => Response.json({ username: "visitor", is_user_follow_business: true }));
      await ingestWebhookMessage({ igUserId: "biz", senderId: "retro-reader", payload: "hypeup_follow:" + g.id });
      assert.deepEqual(calls.filter((c) => c.method === "POST").map((c) => c.key), ["retro-wait"]);
      assert.equal((await sql.query("select status from hypeup_follow_gate where id=$1", [g.id]))[0].status, "skipped");
    });

    await t.test("actual Instagram time rescues an undated webhook and missing root; local receipt time alone never qualifies", async () => {
      const id="origin-repair", mediaId="repair-post", draft={...recentRule,id,mediaId};
      await sql`insert into hypeup_media (id,user_id,media_type) values ('repair-post','operator','IMAGE')`;
      await upsertCommentBatch(owner.id, [recent("lost-time",{mediaId,timestamp:null}),recent("repair-old",{mediaId,timestamp:null}),
        recent("owner-echo",{mediaId,parentId:"remote-owner-done",igFromId:"biz",text:"기존 답글"})]);
      const ig = (id, more={})=>({id,text:"링크",timestamp:time(-60000),username:"visitor",...more});
      responses.set("/repair-post/comments", () => Response.json({data:[
        ig("lost-time"),ig("remote-only"),ig("repair-old",{timestamp:time(-90000000)}),
        ig("remote-owner-done",{replies:{data:[{id:"owner-echo",username:"OwNeR"}]}}),
        ig("unknown-children",{replies:{data:[{id:"no-identity"}]}}),
        ig("more-children",{replies:{data:[],paging:{next:"next"}}}),ig("still-no-time",{timestamp:null}),
      ]}));
      calls.length=0;
      await saveRule(owner.id,draft,true);
      await finishRecentCommentsWithoutTransport(owner.id,id);
      assert.deepEqual(calls.map(c=>c.key),["/repair-post/comments","/lost-time/replies","lost-time","/remote-only/replies","remote-only"]);
      assert.match(calls[0].fields,/replies\.limit\(25\)\{[^}]*\btext\b/);
      assert.equal((await getComment(owner.id,"owner-echo")).text,"기존 답글");
      assert.ok((await getComment(owner.id,"lost-time")).timestamp);
      assert.deepEqual((await listRuleActivity(owner.id))[id],{replies:2,dms:2,catchup:{state:"complete",matched:2}});
      // Manual inbox sends and different/failed rules cannot inflate the total.
      await upsertCommentBatch(owner.id,[recent("manual-only",{mediaId})]);
      await publicReply(owner,"manual-only","수동 안내"); await privateReply(owner,"manual-only","수동 DM");
      await sql`insert into hypeup_event_log(id,user_id,rule_id,type,success,message) values
        ('failed-send','operator','origin-repair','PRIVATE_REPLY',false,'fixture')`;
      assert.equal((await listRuleActivity(owner.id))[id].dms,2);
      assert.equal((await listRuleActivity(owner.id))[id].replies,2);
      assert.deepEqual(await listRuleActivity("not-the-owner"),{});
    });

    await t.test("ALL follows both media and comment cursors and finds recent comments on old posts, without per-comment reads",async()=>{
      const id="all-remote", draft={...recentRule,id,scope:"ALL",mediaId:null};
      const cg = id=>({id,text:"링크",timestamp:time(-3600000),from:{id:"reader"}});
      const older = {id:"long-ago-post",media_type:"IMAGE",timestamp:time(-300*86400000)};
      responses.set("/me/media", url=> Response.json(url.searchParams.get("after")?{data:[
        {...older,id:"other-archive",comments:{data:[cg("feed-second")]}}
      ]}:{data:[{...older,comments:{data:[cg("feed-first")],paging:{next:"https://graph.instagram.com/?after=more-comments",cursors:{after:"more-comments"}}}}],
        paging:{next:"https://graph.instagram.com/?after=more-media",cursors:{after:"more-media"}}}));
      responses.set("/long-ago-post/comments", u=>{
        assert.equal(u.searchParams.get("after"),"more-comments");
        return Response.json({data:[cg("feed-first"),cg("post-second"),{...cg("ancient"),timestamp:time(-36*3600000)}],
          paging:{next:"older",cursors:{after:"never-needed"}}});
      });
      calls.length=0;
      await saveRule(owner.id,draft,true);await finishRecentCommentsWithoutTransport(owner.id,id);
      assert.deepEqual(calls.filter(c=>c.method==="GET").map(c=>c.key),["/me/media","/long-ago-post/comments","/me/media"]);
      assert.deepEqual(calls.filter(c=>c.path.endsWith("/messages")).map(c=>c.key),["feed-first","post-second","feed-second"]);
      assert.deepEqual((await listRuleActivity(owner.id))[id],{replies:3,dms:3,catchup:{state:"complete",matched:3}});
    });

    await t.test("read limits wait without sending from stale data and a stop during a read cancels delivery",async()=>{
      const id="read-blocked",mediaId="blocked-post",draft={...recentRule,id,mediaId};
      await sql`insert into hypeup_media(id,user_id,media_type) values('blocked-post','operator','IMAGE')`;
      await upsertCommentBatch(owner.id,[recent("cached-risk",{mediaId})]);
      calls.length=0;
      responses.set("/blocked-post/comments",()=>Response.json({error:{code:4,message:"limited"}},{status:429}));
      await saveRule(owner.id,draft,true);await finishRecentCommentsWithoutTransport(owner.id,id);
      assert.equal((await listRuleActivity(owner.id))[id].catchup.state,"waiting");
      assert.deepEqual(calls.map(c=>c.key),["/blocked-post/comments"]);
      responses.set("/blocked-post/comments",()=>Response.json({error:{code:190,message:"expired"}},{status:401}));
      await processRecentComments(await ticketFor(id));
      assert.equal((await listRuleActivity(owner.id))[id].catchup.state,"failed");
      await saveRule(owner.id,{...draft,enabled:false}); await saveRule(owner.id,draft,true);
      responses.set("/blocked-post/comments",async()=>{
        await saveRule(owner.id,{...draft,enabled:false});
        return Response.json({data:[{id:"cached-risk",text:"링크",username:"reader",timestamp:time(-5000)}]});
      });
      await finishRecentCommentsWithoutTransport(owner.id,id);
      assert.equal((await listRuleActivity(owner.id))[id].catchup.state,"cancelled");
      assert.equal(calls.filter(c=>c.method==="POST").length,0);
    });

    await t.test("hosted delivery uses a one-use ticket, recovers a lost wake and finishes after the page is closed", async () => {
      await sql`create schema net`;
      await sql`create table test_outbox (id bigserial primary key, target text, ticket uuid)`;
      await sql.query(`create function net.http_post(text,jsonb,jsonb,jsonb,integer) returns bigint language sql as $$
        insert into public.test_outbox(target,ticket) values ($1,substring($4->>'Authorization' from 8)::uuid) returning id $$`);
      await sql`insert into hypeup_media (id,user_id,media_type) values ('wake-post','operator','IMAGE')`;
      const id = "retro-hosted", draft = { ...recentRule, id, mediaId: "wake-post", followersOnly: false };
      const originals = Array.from({ length: 15 }, (_, i) => recent("hosted-" + i, { mediaId: "wake-post" }));
      await upsertCommentBatch(owner.id, originals);
      await saveRule(owner.id, { ...draft, enabled: false });
      await sql`select wake_hypeup_rule_backfill()`;
      assert.deepEqual(await sql`select id from test_outbox`, []);
      calls.length = 0;
      await saveRule(owner.id, draft, true);
      const [first] = await sql`select target,ticket from test_outbox`;
      assert.equal(first.target, "https://www.lens4u.here/api/cron/comment-backfill");
      await finishRecentCommentsWithoutTransport(owner.id, id);
      await saveRule(owner.id, draft, true);
      await sql`select wake_hypeup_rule_backfill()`;
      assert.equal((await sql`select id from test_outbox`).length, 1);
      assert.deepEqual(calls, []);
      await sql`update hypeup_rule_backfill set available_at=now()-interval '1 second' where rule_id='retro-hosted'`;
      await sql`select wake_hypeup_rule_backfill()`;
      const [retry] = await sql`select ticket from test_outbox order by id desc limit 1`;
      assert.equal(await processRecentComments(first.ticket), false);
      assert.equal(await processRecentComments(retry.ticket), true);
      const [next] = await sql`select ticket from test_outbox order by id desc limit 1`;
      assert.notEqual(next.ticket, retry.ticket);
      assert.equal(await processRecentComments(retry.ticket), false);
      assert.equal(await processRecentComments(next.ticket), true);
      assert.deepEqual(await jobs(id), []);
      assert.equal(calls.filter((c) => c.path.endsWith("/messages")).length, 15);
      assert.equal(calls.filter((c) => c.path.endsWith("/replies")).length, 15);
      assert.equal((await sql`select id from test_outbox`).length, 3);
    });
  } finally {
    await Promise.all([server.close(), db?.close()]);
  }
});

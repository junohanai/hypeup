import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

const batchMigration = new URL(
  "../migrations/0015_discovery_batch.sql",
  import.meta.url,
);
const wakeMigration = new URL(
  "../migrations/0016_discovery_roster_wake.sql",
  import.meta.url,
);

async function fixture() {
  const db = new PGlite();
  try {
    await db.exec(`create role anon;
      create role authenticated;
      create role service_role bypassrls;
      alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
      alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;`);
    await db.exec(await readFile(batchMigration, "utf8"));
    await db.exec(`insert into hypeup_discovery_roster_scheduler (last_tick_at)
      values ('2020-01-01T00:00:00Z');`);
    await db.exec(await readFile(wakeMigration, "utf8"));
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}

test("roster wake migration preserves the previous heartbeat and denies API roles", async () => {
  const db = await fixture();
  try {
    const {
      rows: [row],
    } = await db.query(`
      select primary_seen_at, ticket, ticket_expires_at, relrowsecurity, prosecdef
      from public.hypeup_discovery_roster_wake, pg_class, pg_proc
      where pg_class.oid = 'public.hypeup_discovery_roster_wake'::regclass
        and pg_proc.oid = 'public.reserve_hypeup_discovery_roster_wake()'::regprocedure`);
    assert.equal(
      new Date(row.primary_seen_at).toISOString(),
      "2020-01-01T00:00:00.000Z",
    );
    assert.equal(row.ticket, null);
    assert.equal(row.ticket_expires_at, null);
    assert.equal(row.relrowsecurity, true);
    assert.equal(row.prosecdef, false);

    await db.exec("create role later_client");
    for (const role of [
      "anon",
      "authenticated",
      "service_role",
      "later_client",
    ]) {
      const {
        rows: [access],
      } = await db.query(
        `select
        has_table_privilege($1, 'public.hypeup_discovery_roster_wake', 'select,insert,update,delete') as table_access,
        has_function_privilege($1, 'public.reserve_hypeup_discovery_roster_wake()', 'execute') as reserve_access,
        has_function_privilege($1, 'public.enqueue_hypeup_discovery_roster_wake()', 'execute') as enqueue_access`,
        [role],
      );
      assert.deepEqual(
        access,
        { table_access: false, reserve_access: false, enqueue_access: false },
        role,
      );
    }
  } finally {
    await db.close();
  }
});

test("wake transport is portable and sends a single short-lived authorization header", async () => {
  const db = await fixture();
  const enqueue = async () =>
    (
      await db.query(
        "select public.enqueue_hypeup_discovery_roster_wake() as request_id",
      )
    ).rows[0].request_id;
  try {
    await db.exec(`insert into hypeup_discovery_roster_run (id) values ('run');
      insert into hypeup_discovery_roster_job (run_id, kind, username) values ('run', 'following', 'source');`);
    assert.equal(await enqueue(), null, "pg_net is optional");
    assert.equal(
      (await db.query(`select ticket from hypeup_discovery_roster_wake`))
        .rows[0].ticket,
      null,
    );

    // A local function of the exact extension signature records arguments without performing I/O.
    await db.exec(`create schema net;
      create table net.recorded_wake (arguments jsonb);
      create function net.http_post(text, jsonb, jsonb, jsonb, integer) returns bigint language sql as $$
        insert into net.recorded_wake (arguments)
        values (jsonb_build_object('url', $1, 'body', $2, 'params', $3, 'headers', $4, 'timeout', $5))
        returning 42::bigint;
      $$;`);
    assert.equal(Number(await enqueue()), 42);
    assert.equal(await enqueue(), null);
    const {
      rows: [wake],
    } = await db.query(`select ticket from hypeup_discovery_roster_wake`);
    assert.ok(wake.ticket);
    assert.deepEqual(
      (await db.query(`select arguments from net.recorded_wake`)).rows,
      [
        {
          arguments: {
            url: "https://www.lens4u.here/api/cron/discovery-roster-wake",
            body: {},
            params: {},
            headers: {
              Authorization: `Bearer ${wake.ticket}`,
              "Content-Type": "application/json",
            },
            timeout: 115000,
          },
        },
      ],
    );
  } finally {
    await db.close();
  }
});

test("wake reservation is limited to stalled, eligible work and never claims jobs", async () => {
  const db = await fixture();
  const reserve = async () =>
    (
      await db.query(
        "select public.reserve_hypeup_discovery_roster_wake() as ticket",
      )
    ).rows[0].ticket;
  try {
    assert.equal(await reserve(), null, "no run");
    await db.exec(
      `insert into hypeup_discovery_roster_run (id) values ('run');`,
    );
    assert.equal(await reserve(), null, "no jobs");
    await db.exec(`insert into hypeup_discovery_roster_job (run_id, kind, username, available_at)
      values ('run', 'following', 'source', now() + interval '5 minutes'), ('run', 'lookup', 'candidate', now());`);
    assert.equal(
      await reserve(),
      null,
      "a due lookup cannot overtake a deferred following job",
    );
    await db.exec(`update hypeup_discovery_roster_job set available_at = now() where kind = 'following';
      update hypeup_discovery_roster_run set state = 'paused';`);
    assert.equal(await reserve(), null, "paused run");

    await db.exec(`update hypeup_discovery_roster_run set state = 'running';
      update hypeup_discovery_roster_wake set primary_seen_at = now() - interval '110 seconds';`);
    assert.equal(await reserve(), null, "healthy primary heartbeat");
    await db.exec(`update hypeup_discovery_roster_wake set primary_seen_at = null;
      update hypeup_discovery_roster_run set lease_id = 'primary', lease_expires_at = now() + interval '2 minutes',
        current_job_id = (select id from hypeup_discovery_roster_job where kind = 'following');
      update hypeup_discovery_roster_job set state = 'running', attempts = 1 where kind = 'following';`);
    assert.equal(
      await reserve(),
      null,
      "live lease even without a primary heartbeat",
    );

    await db.exec(
      `update hypeup_discovery_roster_run set lease_expires_at = now() - interval '1 second';`,
    );
    const originalRun = await db.query(
      `select * from hypeup_discovery_roster_run`,
    );
    const originalJobs = await db.query(
      `select * from hypeup_discovery_roster_job order by id`,
    );
    const tickets = (
      await Promise.all(Array.from({ length: 5 }, reserve))
    ).filter(Boolean);
    assert.equal(
      tickets.length,
      1,
      "an outstanding wake ticket is not replaced",
    );
    assert.match(
      tickets[0],
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    const {
      rows: [wake],
    } = await db.query(`select ticket, primary_seen_at,
      extract(epoch from (ticket_expires_at - clock_timestamp()))::float as seconds_left
      from hypeup_discovery_roster_wake`);
    assert.equal(wake.ticket, tickets[0]);
    assert.equal(wake.primary_seen_at, null);
    assert.ok(wake.seconds_left > 50 && wake.seconds_left <= 60);
    assert.deepEqual(
      (await db.query(`select * from hypeup_discovery_roster_run`)).rows,
      originalRun.rows,
    );
    assert.deepEqual(
      (await db.query(`select * from hypeup_discovery_roster_job order by id`))
        .rows,
      originalJobs.rows,
    );

    await db.exec(`update hypeup_discovery_roster_wake set ticket_expires_at = now() - interval '1 second',
      primary_seen_at = now() - interval '121 seconds';`);
    const next = await reserve();
    assert.ok(
      next && next !== tickets[0],
      "an expired ticket can be replaced when the primary is stale",
    );
  } finally {
    await db.close();
  }
});

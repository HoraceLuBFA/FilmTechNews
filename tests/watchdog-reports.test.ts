import "./setup.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { getBoss, stopBoss } from "@aihot/backend/jobs/queue";

// Execute the monitor's real query on PostgreSQL; rule-only snapshots cannot catch SQL ordering bugs.
const source = readFileSync(new URL("../scripts/filmtech-watchdog.py", import.meta.url), "utf8");
const query = source.match(/\nSQL = """([\s\S]*?)"""/)?.[1];
assert.ok(query, "watchdog SQL is available for the database regression");
const parameterized = query.replace(":'expected_reports'", "$1::text");
type Snapshot = { reports: Array<{ kind: string; key: string; items: number }> | null; report_presence: Record<string, boolean>;
  usage: { failed_hour: number; unknown_hour: number; pending_calls: number; hour: number; content_hour: number;
    unresolved_failed_hour: number; last_failure_at: string | null; last_success_at: string | null;
    hour_release_at: string | null; content_release_at: string | null } };

before(async () => { await getBoss(); });
after(async () => { await stopBoss(); await closeDb(); });

test('watchdog excludes only explicit admission deferrals from failed calls and retains unknown and pending attempts', async () => {
  await sql.begin(async (tx) => {
    await tx`CREATE TEMP TABLE receipts (LIKE public.receipts INCLUDING ALL) ON COMMIT DROP`;
    await tx`CREATE TEMP TABLE receipt_attempts (LIKE public.receipt_attempts INCLUDING ALL) ON COMMIT DROP`;
    const snapshot = async () => (await tx.unsafe<{ jsonb_build_object: Snapshot }[]>(parameterized, ['{}']))[0]!.jsonb_build_object;
    let id = 0;
    const attempt = async (status: 'failed' | 'unknown' | 'pending', error: string | null) => {
      id++;
      await tx`INSERT INTO receipts (id,logical_key,service,model,purpose,status) VALUES
        (${id},${'watchdog-admission-' + id},'llm','gpt-test','summarize',${status})`;
      await tx`INSERT INTO receipt_attempts (id,receipt_id,attempt,service,model,status,error) VALUES
        (${id},${id},1,'llm','gpt-test',${status},${error})`;
    };
    for (const error of ['upstream admission deferred', 'upstream admission deferred until a safe retry time', 'upstream admission deferred: waiting']) {
      await attempt('failed', error);
    }
    assert.equal((await snapshot()).usage.failed_hour, 0, 'known unsent deferrals do not create model-failure alerts');
    for (const error of ['provider request failed', null, 'request failed after upstream admission deferred']) await attempt('failed', error);
    assert.equal((await snapshot()).usage.failed_hour, 3, 'ordinary failures and non-prefix matches remain visible');
    await attempt('unknown', 'upstream admission deferred');
    await attempt('pending', null);
    const current = await snapshot();
    assert.equal(current.usage.failed_hour, 3);
    assert.equal(current.usage.unknown_hour, 1, 'admission text never changes an actual unknown outcome');
    assert.equal(current.usage.pending_calls, 1, 'the original in-flight request remains pending');
  });
});

test('watchdog retains released unknown work slots and their release times until the hourly window expires', async () => {
  await sql.begin(async (tx) => {
    await tx`CREATE TEMP TABLE receipts (LIKE public.receipts INCLUDING ALL) ON COMMIT DROP`;
    await tx`CREATE TEMP TABLE receipt_attempts (LIKE public.receipt_attempts INCLUDING ALL) ON COMMIT DROP`;
    const snapshot = async () => (await tx.unsafe<{ jsonb_build_object: Snapshot }[]>(parameterized, ['{}']))[0]!.jsonb_build_object;
    for (const [id, status, purpose, age, error] of [
      [1, 'unknown', 'summarize', 30, 'original unknown'],
      [2, 'unknown', 'report_daily', 20, 'original unknown'],
      [3, 'unknown', 'summarize', 10, 'original unknown'],
      [4, 'received', 'summarize', 5, null],
      [5, 'failed', 'summarize', 40, 'ordinary provider rejection'],
      [6, 'failed', 'summarize', 50, 'upstream admission deferred until a safe retry time'],
    ] as const) {
      await tx`INSERT INTO receipts (id,logical_key,service,model,purpose,status) VALUES
        (${id},${'watchdog-release-' + id},'llm','gpt-test',${purpose},${status})`;
      await tx`INSERT INTO receipt_attempts (id,receipt_id,attempt,service,model,status,error,started_at) VALUES
        (${id},${id},1,'llm','gpt-test',${status},${error},now()-${age}::int*interval '1 minute')`;
    }
    const before = (await snapshot()).usage;
    assert.equal(before.hour, 4); assert.equal(before.content_hour, 3); assert.equal(before.unknown_hour, 3);
    for (const [index, prefix] of ['自动放行：', '延迟自动放行：', '人工核对：供应商已计费'].entries()) {
      await tx`UPDATE receipt_attempts SET status='failed',error=${prefix + ' original unknown'} WHERE id=${index + 1}`;
      const current = (await snapshot()).usage;
      assert.equal(current.hour, before.hour, prefix); assert.equal(current.content_hour, before.content_hour, prefix);
      assert.equal(current.hour_release_at, before.hour_release_at, prefix);
      assert.equal(current.content_release_at, before.content_release_at, prefix);
      assert.equal(current.unknown_hour, 2 - index, 'released attempts remain failed records rather than unknown');
    }
    assert.equal((await snapshot()).usage.failed_hour, 4, 'only explicit unsent deferrals are excluded from historical failures');
    await tx`UPDATE receipt_attempts SET started_at=now()-interval '61 minutes' WHERE id=1`;
    const expired = (await snapshot()).usage;
    assert.equal(expired.hour, 3); assert.equal(expired.content_hour, 2);
    assert.notEqual(expired.hour_release_at, before.hour_release_at);
    assert.notEqual(expired.content_release_at, before.content_release_at);
    assert.ok(Date.parse(expired.hour_release_at!) < Date.parse(expired.content_release_at!), 'reserved report calls keep a separate content release time');
  });
});

test('watchdog requires a new successful request on each failed model before clearing its current failure summary', async () => {
  await sql.begin(async (tx) => {
    await tx`CREATE TEMP TABLE receipts (LIKE public.receipts INCLUDING ALL) ON COMMIT DROP`;
    await tx`CREATE TEMP TABLE receipt_attempts (LIKE public.receipt_attempts INCLUDING ALL) ON COMMIT DROP`;
    const snapshot = async () => (await tx.unsafe<{ jsonb_build_object: Snapshot }[]>(parameterized, ['{}']))[0]!.jsonb_build_object;
    let id = 0;
    const attempt = async (model: string, status: 'failed' | 'received', startedAgo: number, finishedAgo: number | null, error: string | null = null) => {
      id++;
      await tx`INSERT INTO receipts (id,logical_key,service,model,purpose,status) VALUES
        (${id},${'watchdog-model-health-' + id},'llm',${model},'summarize',${status})`;
      await tx`INSERT INTO receipt_attempts (id,receipt_id,attempt,service,model,status,error,started_at,finished_at) VALUES
        (${id},${id},1,'llm',${model},${status},${error},now()-${startedAgo}::int*interval '1 second',
          CASE WHEN ${finishedAgo}::int IS NULL THEN NULL ELSE now()-${finishedAgo}::int*interval '1 second' END)`;
    };
    for (const age of [600, 580, 560]) await attempt('news-model', 'failed', age, age - 10, 'actual provider failure');
    await attempt('diagnosis-model', 'received', 500, 450);
    let current = (await snapshot()).usage;
    assert.equal(current.failed_hour, 3); assert.equal(current.unresolved_failed_hour, 3, 'a different model cannot prove publication recovery');
    assert.ok(Date.parse(current.last_success_at!) > Date.parse(current.last_failure_at!));
    await attempt('news-model', 'received', 600, 400);
    assert.equal((await snapshot()).usage.unresolved_failed_hour, 3, 'an old in-flight success started before the new failure cannot clear it');
    await attempt('news-model', 'received', 390, 380);
    current = (await snapshot()).usage;
    assert.equal(current.failed_hour, 3); assert.equal(current.unresolved_failed_hour, 0, 'new same-model success clears only the current summary');
    await attempt('news-model', 'failed', 370, 360, 'new actual failure');
    current = (await snapshot()).usage;
    assert.equal(current.failed_hour, 4); assert.equal(current.unresolved_failed_hour, 4, 'a later failure makes the model unresolved again');
    await attempt('news-model', 'received', 350, null);
    assert.equal((await snapshot()).usage.unresolved_failed_hour, 4, 'an incomplete received record is not health evidence');
    await attempt('news-model', 'received', 350, 500);
    assert.equal((await snapshot()).usage.unresolved_failed_hour, 4, 'a contradictory finish time is not health evidence');
    await attempt('news-model', 'received', 340, 330);
    await attempt('news-model', 'failed', 320, 310, 'upstream admission deferred');
    current = (await snapshot()).usage;
    assert.equal(current.failed_hour, 4); assert.equal(current.unresolved_failed_hour, 0, 'a known unsent deferral does not invalidate later health evidence');
  });
});

for (const [kind, older, due, future] of [
  ["daily", "2026-10-16", "2026-10-17", "2026-10-18"],
  ["weekly", "2026-W41", "2026-W42", "2026-W43"],
  ["monthly", "2026-09", "2026-10", "2026-11"],
] as const) {
  test(`watchdog ${kind}: late old revisions preserve the latest edition and exact missing-issue alerts`, async () => {
    await sql.begin(async (tx) => {
      // Shadow only reports in this transaction; other test files' editions remain untouched.
      await tx`CREATE TEMP TABLE reports (LIKE public.reports INCLUDING ALL) ON COMMIT DROP`;
      const snapshot = async (expected: Record<string, string> = { [kind]: due }) => {
        const [row] = await tx.unsafe<{ jsonb_build_object: Snapshot }[]>(parameterized, [JSON.stringify(expected)]);
        return row!.jsonb_build_object;
      };
      assert.equal((await snapshot()).report_presence[kind], false, "no issue is a real omission");
      assert.deepEqual((await snapshot({})).report_presence, {}, "nothing is due during the grace period");
      for (const [key, generated] of [[older, "2026-10-17T09:16:05Z"], [due, "2026-10-17T08:16:24Z"]]) {
        await tx`INSERT INTO reports (kind,key,window_start,window_end,generated_at,content)
                 VALUES (${kind},${key},'2026-10-16T00:00:00Z','2026-10-17T00:00:00Z',${generated!},'{"metrics":{"totalEvents":0,"totalStories":0}}')`;
      }
      const current = await snapshot();
      assert.equal(current.reports![0]!.key, due, "old issue revised later must not replace the latest card");
      assert.equal(current.reports![0]!.items, 0, "zero-item editions are valid");
      assert.equal(current.report_presence[kind], true);
      await tx`INSERT INTO reports (kind,key,window_start,window_end,generated_at,content)
               VALUES (${kind},${future},'2026-10-16T00:00:00Z','2026-10-17T00:00:00Z','2026-10-17T07:00:00Z','{}')`;
      const ahead = await snapshot();
      assert.equal(ahead.reports![0]!.key, future);
      assert.equal(ahead.report_presence[kind], true, "a later edition does not hide an existing due issue");
      await tx`DELETE FROM reports WHERE key=${due}`;
      assert.equal((await snapshot()).report_presence[kind], false, "old and future issues cannot hide a missing due issue");
    });
  });
}

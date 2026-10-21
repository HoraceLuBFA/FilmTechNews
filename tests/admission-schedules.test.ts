import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BudgetExceededError } from "@aihot/backend/providers/receipts";
import { getBoss, stopBoss } from "@aihot/backend/jobs/queue";
import { closeDb, sql } from "@aihot/backend/db";
import { registerSchedules, SCHEDULES } from "../apps/worker/src/schedules.ts";

after(async () => { await stopBoss(); await closeDb(); });

test("a real scheduled job records admission waiting and resumes without a failed run", async () => {
  const name = `test.admission-${tag()}`, queue = `cron.${name}`;
  const original = SCHEDULES.splice(0);
  let calls = 0;
  SCHEDULES.push({ name, cron: "0 0 1 1 *", run: async () => {
    if (++calls === 1) throw new BudgetExceededError("llm", "upstream admission", 1);
    return { state: "resumed" };
  } });
  const boss = await getBoss();
  try {
    await registerSchedules(boss);
    await boss.send(queue, {});
    const deadline = Date.now() + 50_000;
    let runs: Array<{ status: string; detail: { state: string; retryAt?: string } }> = [];
    while (Date.now() < deadline) {
      runs = await sql`SELECT status,detail FROM job_runs WHERE job=${name} AND finished_at IS NOT NULL ORDER BY id`;
      if (runs.length >= 2) break;
      await delay(100);
    }
    assert.equal(calls, 2);
    assert.deepEqual(runs.map(r => r.status), ["ok", "ok"]);
    assert.deepEqual(runs.map(r => r.detail.state), ["waiting", "resumed"]);
    assert.ok(Number.isFinite(Date.parse(runs[0]!.detail.retryAt!)));
    const jobs = await sql`SELECT state,start_after FROM pgboss.job WHERE name=${queue} ORDER BY created_on`;
    assert.equal(jobs.length, 2);
    assert.ok(jobs[1]!.start_after > jobs[0]!.start_after, "the follow-up is actually deferred");
  } finally {
    SCHEDULES.splice(0, SCHEDULES.length, ...original);
    await boss.unschedule(queue);
    await boss.offWork(queue);
    await stopBoss();
    await sql`DELETE FROM pgboss.job WHERE name=${queue}`;
    await sql`DELETE FROM job_runs WHERE job=${name}`;
  }
});

test("multiple cron arrivals share one continuation through repeated admission waits", async () => {
  const name = `test.admission-coalesce-${tag()}`, queue = `cron.${name}`;
  const original = SCHEDULES.splice(0);
  let calls = 0, releaseFirst!: () => void;
  const first = new Promise<void>(resolve => { releaseFirst = resolve; });
  SCHEDULES.push({ name, cron: "0 0 1 1 *", run: async () => {
    calls++;
    if (calls === 1) await first;
    if (calls <= 4) throw new BudgetExceededError("llm", "upstream admission", 1);
    return { state: "resumed" };
  } });
  const boss = await getBoss();
  try {
    await registerSchedules(boss);
    for (let n = 0; n < 3; n++) await boss.send(queue, {});
    releaseFirst();
    const deadline = Date.now() + 105_000;
    let runs: Array<{ status: string; detail: { state: string } }> = [];
    while (Date.now() < deadline) {
      const [pending] = await sql`SELECT count(*)::int AS n FROM pgboss.job WHERE name=${queue}
        AND state IN ('created','retry') AND data='{"waiting":true}'::jsonb`;
      assert.ok(pending!.n <= 1, "only one future continuation may survive new cron arrivals");
      runs = await sql`SELECT status,detail FROM job_runs WHERE job=${name} AND finished_at IS NOT NULL ORDER BY id`;
      if (runs.length >= 5 && !(await sql`SELECT id FROM pgboss.job WHERE name=${queue} AND state<>'completed'`).length) break;
      await delay(100);
    }
    assert.equal(calls, 5);
    assert.deepEqual(runs.map(r => r.status), ["ok", "ok", "ok", "ok", "ok"]);
    assert.deepEqual(runs.map(r => r.detail.state), ["waiting", "waiting", "waiting", "waiting", "resumed"]);
    const jobs = await sql`SELECT state,data FROM pgboss.job WHERE name=${queue}`;
    assert.equal(jobs.length, 5, "three cron jobs and two serial continuations suffice for four waits");
    assert.equal(jobs.filter(job => job.data.waiting === true).length, 2, "ordinary queued cron jobs do not replace the marked continuation");
    assert.ok(jobs.every(job => job.state === 'completed'));
  } finally {
    releaseFirst();
    SCHEDULES.splice(0, SCHEDULES.length, ...original);
    await boss.unschedule(queue);
    await boss.offWork(queue);
    await stopBoss();
    await sql`DELETE FROM pgboss.job WHERE name=${queue}`;
    await sql`DELETE FROM job_runs WHERE job=${name}`;
  }
});

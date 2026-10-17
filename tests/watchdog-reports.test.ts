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
type Snapshot = { reports: Array<{ kind: string; key: string; items: number }> | null; report_presence: Record<string, boolean> };

before(async () => { await getBoss(); });
after(async () => { await stopBoss(); await closeDb(); });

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

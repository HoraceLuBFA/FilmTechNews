import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { publishArticle } from "@aihot/backend/publication/publish";
import { refreshSelection } from "@aihot/backend/editorial/selection-refresh";
import { normalizeAnalysis, tierThreshold } from "@aihot/backend/editorial/analyze";
import { stopBoss, QUEUES } from "@aihot/backend/jobs/queue";

const T = tag();
const source = `selection-refresh-${T}`;
const heldSource = `selection-held-${T}`;
const ids: Record<string, string> = {};
const original: Record<string, number> = {};
const runId = `selection60-${T}`;

before(async () => {
  await sql`INSERT INTO sources (id,name,kind,tier,participation_mode,config) VALUES
    (${source},'selection refresh test','rss','T2','editorial','{}'),
    (${heldSource},'corroboration test','rss','T2','editorial','{"requiresCorroboration":true}')`;
  for (const [name, scores, selected] of [
    ["boundary", [59,61], false], ["below", [59,60], false], ["existing", [80,80], true],
    ["held", [70,70], false], ["manual", [65,65], false],
  ] as const) {
    const r = await upsertMaterial({ sourceId: name === "held" ? heldSource : source,
      url: `https://example.com/selection-refresh/${T}/${name}`, title: `原始标题 ${name}`, bodyText: "technical workflow",
      bodyStatus: "ok", via: "fetch", publishedAt: new Date("2020-01-01T00:00:00Z") });
    ids[name] = r.articleId;
    const [j] = await sql<{ id: number }[]>`INSERT INTO analyses
      (article_id,input_revision,origin,relevance,title_zh,summary_zh,reason_zh,score,selected,tags,output)
      VALUES (${r.articleId},1,'model','pass',${`中文标题 ${name}`},${`完整摘要 ${name}`},'原推荐理由',
        ${Math.floor((scores[0]+scores[1])/2)},${selected},ARRAY['摄影'],${sql.json({ scores, threshold: 76 } as never)}) RETURNING id`;
    original[name] = j!.id;
    if (name === "manual") await sql`INSERT INTO editorial_overrides (article_id,fields,reason)
      VALUES (${r.articleId},'{"selected":false,"summary":"人工摘要"}','人工保留不入选')`;
    await publishArticle(r.articleId, { releasedAt: new Date("2020-01-01T00:00:00Z") });
  }
});
after(async () => { await stopBoss(); await closeDb(); });

test("future scoring uses an inclusive 60 threshold for every participating tier", () => {
  for (const tier of ["T1", "T1_5", "T2"]) assert.equal(tierThreshold(tier),60);
  assert.equal(tierThreshold("EXCLUDE_MP"),null);
  const make = (values: number[]) => normalizeAnalysis({ prefilter: { label: "PASS", reason: "", model: "stub", receiptId: 1, reused: true },
    scores: { model: "stub", threshold: tierThreshold("T2")!, values, receiptIds: [], reused: true },
    writing: { titleZh: "标题", summaryZh: "摘要", reasonZh: null, tags: [], model: "stub", kind: "understand", receiptIds: [], reused: true }, structure: null });
  assert.equal(make([59,61]).selected,true);
  assert.equal(make([59,60]).selected,false);
});

test("dry run and a changed plan do not write analyses or publication state", async () => {
  const [before] = await sql`SELECT count(*)::int AS n FROM analyses`;
  const preview = await refreshSelection({ runId });
  assert.equal(preview.applied,false);
  assert.equal(preview.baseline.find((r) => r.articleId===ids.boundary)?.after,true);
  assert.equal(preview.baseline.find((r) => r.articleId===ids.held)?.after,false);
  assert.equal(preview.baseline.find((r) => r.articleId===ids.manual)?.after,false);
  await assert.rejects(refreshSelection({ runId, apply: true, expectedPlan: "stale-plan" }),/plan changed/);
  const [after] = await sql`SELECT count(*)::int AS n FROM analyses`;
  assert.equal(after.n,before.n);
  const [p] = await sql`SELECT selected FROM publications WHERE article_id=${ids.boundary!}`;
  assert.equal(p.selected,false);
});

test("refresh reuses scores, preserves old evidence and copy, publishes atomically, and repeats safely", async () => {
  const [beforeCalls] = await sql`SELECT count(*)::int AS n FROM receipt_attempts`;
  const [beforePushes] = await sql`SELECT count(*)::int AS n FROM pgboss.job WHERE name=${QUEUES.notifySelected}`;
  const preview = await refreshSelection({ runId });
  const applied = await refreshSelection({ runId, apply: true, expectedPlan: preview.planHash });
  assert.equal(applied.applied,true);
  const [old] = await sql`SELECT selected,output FROM analyses WHERE id=${original.boundary!}`;
  assert.equal(old.selected,false);
  assert.equal(old.output.threshold,76);
  for (const [name, selected] of [["boundary",true],["below",false],["existing",true],["held",false],["manual",false]] as const) {
    const [p] = await sql`SELECT p.*,j.origin,j.output FROM publications p JOIN analyses j ON j.id=p.analysis_id WHERE p.article_id=${ids[name]!}`;
    assert.equal(p.selected,selected,name);
    assert.equal(p.title,`中文标题 ${name}`);
    assert.equal(p.summary,name==="manual"?"人工摘要":`完整摘要 ${name}`);
    assert.equal(p.origin,"rule");
    assert.equal(p.output.threshold,60);
    assert.equal(p.output.selectionRefresh.previousAnalysisId,original[name]);
    if (name==="boundary") {
      assert.deepEqual(p.output.scores,[59,61]);
      assert.ok(p.visible_after<=new Date());
      const [ledger] = await sql`SELECT in_set FROM selected_state WHERE article_id=${ids[name]!}`;
      assert.equal(ledger.in_set,true);
    }
  }
  const [afterCalls] = await sql`SELECT count(*)::int AS n FROM receipt_attempts`;
  const [afterPushes] = await sql`SELECT count(*)::int AS n FROM pgboss.job WHERE name=${QUEUES.notifySelected}`;
  assert.equal(afterCalls.n,beforeCalls.n,"no model requests");
  assert.equal(afterPushes.n,beforePushes.n,"no historical notifications");
  const second = await refreshSelection({ runId });
  const repeat = await refreshSelection({ runId, apply: true, expectedPlan: second.planHash });
  assert.equal("analysesAdded" in repeat ? repeat.analysesAdded : null,0);
  assert.equal("publicationsChanged" in repeat ? repeat.publicationsChanged : null,0);
});

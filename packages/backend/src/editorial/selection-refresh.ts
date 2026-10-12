// Reapply a changed threshold to stored scores. Original model judgements stay immutable.
import { createHash } from "node:crypto";
import { SELECTION } from "@aihot/industry/selection";
import { sql, type Tx } from "../db.ts";
import { publishArticleTx } from "../publication/publish.ts";

interface Row {
  article_id: string;
  title: string;
  revision: number;
  analysis_id: number;
  input_revision: number;
  tier: string;
  corroboration: boolean;
  relevance: string;
  analysis_selected: boolean;
  selected: boolean;
  output: Record<string, any> | null;
  fields: Record<string, any> | null;
  publication: Record<string, unknown>;
}

function decision(row: Row) {
  const threshold = SELECTION.thresholds[row.tier];
  const values = row.output?.scores;
  if (threshold === undefined || row.input_revision !== row.revision || row.output?.scoreRefused ||
      !Array.isArray(values) || values.length !== 2 || !values.every((v) => Number.isInteger(v) && v >= 0 && v <= 100)) return null;
  const selected = row.relevance === "pass" && !row.corroboration && values[0] + values[1] >= 2 * threshold;
  const publishedSelected = typeof row.fields?.selected === "boolean" ? row.fields.selected : selected;
  return { threshold, selected, publishedSelected, mean: (values[0] + values[1]) / 2 };
}

async function plan(tx: Tx, lock: boolean) {
  const rows = await tx<Row[]>`
    SELECT a.id AS article_id, p.title, a.revision, j.id AS analysis_id, j.input_revision,
      s.tier, coalesce(s.config->>'requiresCorroboration'='true', false) AS corroboration,
      j.relevance, j.selected AS analysis_selected, p.selected, j.output, o.fields, to_jsonb(p) AS publication
    FROM publications p JOIN articles a ON a.id=p.article_id JOIN sources s ON s.id=a.source_id
    JOIN LATERAL (SELECT * FROM analyses x WHERE x.article_id=a.id ORDER BY input_revision DESC,id DESC LIMIT 1) j ON true
    LEFT JOIN editorial_overrides o ON o.article_id=a.id
    WHERE p.eligible AND p.visibility='public' AND s.participation_mode='editorial'
    ORDER BY a.id ${lock ? tx`FOR UPDATE OF a,p` : tx``}`;
  const items = rows.map((row) => ({ row, decision: decision(row) }));
  const summary = {
    scanned: rows.length,
    scored: items.filter((i) => i.decision !== null).length,
    skipped: items.filter((i) => i.decision === null).length,
    selectedBefore: rows.filter((r) => r.selected).length,
    selectedAfter: items.filter((i) => i.decision?.publishedSelected ?? i.row.selected).length,
    promoted: items.filter((i) => !i.row.selected && i.decision?.publishedSelected).length,
    demoted: items.filter((i) => i.row.selected && i.decision?.publishedSelected === false).length,
    corroborationHeld: items.filter((i) => i.row.corroboration && i.decision && i.decision.mean >= i.decision.threshold && !i.decision.publishedSelected).length,
  };
  const hash = createHash("sha256").update(JSON.stringify({ thresholds: SELECTION.thresholds, rows })).digest("hex");
  return { items, summary, hash };
}

export async function refreshSelection(options: { apply?: boolean; expectedPlan?: string; runId: string }) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(options.runId)) throw new Error("a stable runId is required");
  if (options.apply && !options.expectedPlan) throw new Error("apply requires the dry-run plan hash");
  return sql.begin(options.apply ? "" : "isolation level repeatable read read only", async (tx) => {
    const preview = await plan(tx, options.apply === true);
    if (options.apply && preview.hash !== options.expectedPlan) throw new Error("selection plan changed; read the new dry run before applying");
    const baseline = preview.items.map(({ row, decision }) => ({
      articleId: row.article_id, title: row.title, previousAnalysisId: row.analysis_id,
      publication: row.publication, before: row.selected, after: decision?.publishedSelected ?? row.selected,
      scores: row.output?.scores ?? null, threshold: decision?.threshold ?? null,
    }));
    if (!options.apply) return { applied: false, runId: options.runId, planHash: preview.hash, ...preview.summary, baseline };
    let analysesAdded = 0;
    let publicationsChanged = 0;
    const created: Array<{ articleId: string; analysisId: number; previousAnalysisId: number }> = [];
    const [stamp] = await tx<{ at: Date }[]>`SELECT clock_timestamp() AS at`;
    const at = stamp!.at;
    for (const { row, decision: next } of preview.items) {
      if (!next) continue;
      if (row.output?.threshold !== next.threshold || row.analysis_selected !== next.selected) {
        const output = { ...(row.output ?? {}), threshold: next.threshold, selectionRefresh: {
          runId: options.runId, previousAnalysisId: row.analysis_id, previousThreshold: row.output?.threshold ?? null,
          at: at.toISOString(), sourceTier: row.tier, reusedScores: true,
        } };
        const [inserted] = await tx<{ id: number }[]>`
          INSERT INTO analyses (article_id,input_revision,origin,model,prompt_version,receipt_ids,relevance,category,tags,
            subjects,title_zh,summary_zh,reason_zh,score,selected,output)
          SELECT article_id,input_revision,'rule',model,prompt_version,receipt_ids,relevance,category,tags,
            subjects,title_zh,summary_zh,reason_zh,score,${next.selected},${tx.json(output as never)}
          FROM analyses WHERE id=${row.analysis_id} RETURNING id`;
        if (!inserted) throw new Error("base analysis disappeared");
        created.push({ articleId: row.article_id, analysisId: inserted.id, previousAnalysisId: row.analysis_id });
        analysesAdded++;
      }
      // The operator refresh releases existing material now; it must not send historical pushes.
      const result = await publishArticleTx(tx, row.article_id, { now: at, releasedAt: at });
      if (!result || result.selected !== next.publishedSelected) throw new Error("publication did not match the planned selection");
      if (result.changed) publicationsChanged++;
    }
    await tx`INSERT INTO audit_log (actor,action,subject,reason,before,after)
      VALUES ('selection.refresh','selection.refresh',${options.runId},'按既有两次评分更新门槛，不调用模型',
        ${tx.json({ selected: preview.summary.selectedBefore } as never)},
        ${tx.json({ ...preview.summary, analysesAdded, publicationsChanged, planHash: preview.hash } as never)})`;
    return { applied: true, runId: options.runId, at: at.toISOString(), planHash: preview.hash,
      ...preview.summary, analysesAdded, publicationsChanged, baseline, created };
  });
}

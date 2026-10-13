// Private reading workbench. Labels, queues and reports never invoke models or publishing.
import { createHash } from "node:crypto";
import { sql, type Tx } from "../db.ts";
import { Conflict } from "./sources.ts";
import { importSelectBenchRun } from "./selectbench.ts";
import { publishArticleTx } from "../publication/publish.ts";

export type Decision = "select" | "reject" | "either";
type Basis = "full" | "summary" | "original";
interface Label { decision: Decision | null; reason: string; basis: Basis }
interface Snapshot {
  articleId: string; revision: number; contentHash: string | null; title: string; summary: string | null;
  category: string | null; group: string; url: string; bodyStatus: string;
  material: { title: string; originalTitle: string; publishedAt: string | null; sourceName: string; bodyOriginal: string | null; bodyZh: null };
  sourceFacts: { sourceKind: string; sourceTier: string; firstParty: boolean; language: string | null };
  ai: { analysisId: number | null; scores: number[] | null; score: number | null; threshold: number | null; relevance: string | null; model: string | null; promptVersion: string | null; receiptIds: number[] };
}
interface Sample extends Label { id: string; article_id: string; article_revision: number; snapshot: Snapshot; version: number; created_at: Date; updated_at: Date }
export class ReadingError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
const missing = () => new ReadingError(404, "没有找到这条阅读记录。");
const sampleId = (id: string, revision: number) => `rs-${createHash("sha256").update(`${id}@${revision}`).digest("hex").slice(0, 24)}`;
const labelOf = (s: Label): Label => ({ decision: s.decision, reason: s.reason, basis: s.basis });

const candidateFrom = sql`
  FROM articles a JOIN sources s ON s.id=a.source_id JOIN publications p ON p.article_id=a.id
  LEFT JOIN LATERAL (SELECT * FROM analyses n WHERE n.article_id=a.id AND n.input_revision=a.revision ORDER BY n.id DESC LIMIT 1) j ON true
  WHERE p.eligible AND p.visibility='public' AND s.participation_mode='editorial'
    AND s.tier IN ('T1','T1_5','T2')`;

async function capture(ids: string[], tx: Tx) {
  if (!ids.length) return [];
  const rows = await tx<{ id: string; revision: number; snapshot: Snapshot }[]>`
    SELECT a.id,a.revision,jsonb_build_object(
      'articleId',a.id,'revision',a.revision,'contentHash',a.content_hash,'title',p.title,'summary',p.summary,'category',p.category,
      'group',CASE WHEN p.story_id IS NOT NULL THEN 'story:'||p.story_id ELSE coalesce('fact:'||p.fact_id,a.id) END,'url',a.url,'bodyStatus',a.body_status,
      'material',jsonb_build_object('title',a.title,'originalTitle',a.title,'publishedAt',a.published_at,'sourceName',s.name,
        'bodyOriginal',coalesce(nullif(a.body_text,''),nullif(a.x_post->>'text',''),a.excerpt),'bodyZh',null),
      'sourceFacts',jsonb_build_object('sourceKind',s.kind,'sourceTier',s.tier,'firstParty',s.first_party,'language',a.language),
      'ai',jsonb_build_object('analysisId',j.id,'scores',j.output->'scores','score',j.score,'threshold',j.output->'threshold',
        'relevance',j.relevance,'model',(SELECT r.model FROM receipts r WHERE r.id=ANY(j.receipt_ids) AND r.purpose='score_article' ORDER BY r.id LIMIT 1),
        'promptVersion',j.prompt_version,'receiptIds',j.receipt_ids)
    ) AS snapshot ${candidateFrom} AND a.id IN ${tx(ids)} ORDER BY array_position(${ids}::text[],a.id)`;
  const entries = rows.map(row => ({ id: sampleId(row.id,row.revision), article_id: row.id, article_revision: row.revision, snapshot: row.snapshot }));
  if (entries.length) await tx`INSERT INTO reading_samples(id,article_id,article_revision,snapshot)
    SELECT id,article_id,article_revision,snapshot FROM jsonb_to_recordset(${tx.json(entries as never)})
      AS x(id text,article_id text,article_revision integer,snapshot jsonb)
    ON CONFLICT(article_id,article_revision) DO NOTHING`;
  return entries.map(e => e.id);
}

export async function openReadingArticle(target: string, revision?: number) {
  const urlId = target.match(/\/items\/([\w-]+)(?:[/?#]|$)/)?.[1];
  return sql.begin(async tx => {
    if (revision !== undefined) {
      const [s] = await tx<{id:string}[]>`SELECT rs.id FROM reading_samples rs JOIN articles a ON a.id=rs.article_id
        WHERE rs.article_revision=${revision} AND (a.id=${urlId ?? target} OR a.url=${target}) LIMIT 1`;
      if (!s) throw missing();
      return {sampleId:s.id};
    }
    const rows = await tx<{ id: string }[]>`SELECT a.id ${candidateFrom} AND (a.id=${urlId ?? target} OR a.url=${target}) LIMIT 1`;
    if (!rows[0]) throw missing();
    const ids = await capture([rows[0].id], tx);
    return { sampleId: ids[0] };
  });
}

export async function readingSample(id: string) {
  const [s] = await sql<Sample[]>`SELECT * FROM reading_samples WHERE id=${id}`;
  if (!s) throw missing();
  const [a] = await sql<{ revision: number }[]>`SELECT revision FROM articles WHERE id=${s.article_id}`;
  const [override] = await sql<{ fields: Record<string, unknown>; version: number }[]>`SELECT fields,version FROM editorial_overrides WHERE article_id=${s.article_id}`;
  const [publicState] = await sql`SELECT score,selected,visibility FROM publications WHERE article_id=${s.article_id}`;
  const history = await sql`SELECT id,version,operation,before_value,after_value,created_at FROM reading_label_events WHERE sample_id=${id} ORDER BY version DESC LIMIT 12`;
  return { ...s, currentRevision: a?.revision ?? null, override: override ?? { fields: {}, version: 0 }, publicState: publicState ?? null, history };
}

export async function saveReadingLabel(id: string, version: number, value: Label, actor: string, undo = false) {
  return sql.begin(async tx => {
    const [s] = await tx<Sample[]>`SELECT * FROM reading_samples WHERE id=${id} FOR UPDATE`;
    if (!s) throw missing();
    if (s.version !== version) throw new Conflict("这条标注已在其他页面修改，请重新读取后再操作。");
    let next = value;
    if (undo) {
      const [event] = await tx<{ before_value: Label }[]>`SELECT before_value FROM reading_label_events WHERE sample_id=${id} AND version=${version} AND operation='label'`;
      if (!event) throw new Conflict("没有可以撤销的标注。");
      next = event.before_value;
    }
    const before = labelOf(s);
    if (JSON.stringify(before) === JSON.stringify(next)) return { ...s, undoAvailable: s.version > 0 };
    const [saved] = await tx<Sample[]>`UPDATE reading_samples SET decision=${next.decision},reason=${next.reason},basis=${next.basis},
      version=version+1,updated_at=clock_timestamp() WHERE id=${id} RETURNING *`;
    await tx`INSERT INTO reading_label_events(sample_id,version,operation,before_value,after_value,actor)
      VALUES (${id},${saved!.version},${undo ? 'undo' : 'label'},${tx.json(before as never)},${tx.json(next as never)},${actor})`;
    return saved!;
  });
}

export async function createReadingQueue(id: string, input: { size: number; category?: string; mode: "mixed" | "boundary"; title?: string }) {
  return sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`reading-queue:${id}`},0))`;
    const [old] = await tx`SELECT id FROM reading_queues WHERE id=${id}`;
    if (old) return { id };
    const rows = await tx<{ id: string }[]>`
      SELECT id FROM (
        SELECT a.id,row_number() OVER(PARTITION BY p.category,floor(coalesce(j.score,0)/20) ORDER BY random()) AS r
        ${candidateFrom}
          AND (${input.category ?? null}::text IS NULL OR p.category=${input.category ?? null})
          AND (${input.mode !== "boundary"} OR j.score BETWEEN 45 AND 75)
          AND NOT EXISTS(SELECT 1 FROM reading_samples rs WHERE rs.article_id=a.id AND rs.article_revision=a.revision AND rs.decision IS NOT NULL)
      ) candidates ORDER BY r,random() LIMIT ${input.size}`;
    if (!rows.length) throw new ReadingError(409, "当前范围没有未标注文章，请调整筛选或从我的标注继续复核。");
    await tx`INSERT INTO reading_queues(id,title,filters) VALUES (${id},${input.title ?? `阅读批次 · ${rows.length} 篇`},${tx.json(input as never)})`;
    const samples = await capture(rows.map(r => r.id), tx);
    // Shuffle has already selected a balanced pool; retain a stable captured order thereafter.
    await tx`INSERT INTO reading_queue_items(queue_id,sample_id,ordinal)
      SELECT ${id},sample_id,ordinal FROM jsonb_to_recordset(${tx.json(samples.map((sample_id,ordinal)=>({sample_id,ordinal})) as never)})
        AS x(sample_id text,ordinal integer)`;
    return { id };
  });
}

export async function readingQueues() {
  return sql`SELECT q.id,q.title,q.position,q.created_at,count(i.sample_id)::int AS total,
    count(*) FILTER(WHERE s.decision IS NOT NULL)::int AS labelled,
    count(*) FILTER(WHERE s.decision='either')::int AS either,
    count(*) FILTER(WHERE i.skipped AND s.decision IS NULL)::int AS skipped
    FROM reading_queues q JOIN reading_queue_items i ON i.queue_id=q.id JOIN reading_samples s ON s.id=i.sample_id
    GROUP BY q.id ORDER BY q.created_at DESC LIMIT 50`;
}

export async function readingQueue(id: string) {
  const [queue] = await sql`SELECT * FROM reading_queues WHERE id=${id}`;
  if (!queue) throw missing();
  const items = await sql`SELECT i.sample_id,i.ordinal,i.skipped,s.decision,s.version,s.snapshot->>'title' AS title,
    s.article_revision,a.revision AS current_revision FROM reading_queue_items i JOIN reading_samples s ON s.id=i.sample_id
    JOIN articles a ON a.id=s.article_id WHERE i.queue_id=${id} ORDER BY i.ordinal`;
  return { ...queue, items };
}

export async function moveReadingQueue(id: string, position: number, skipId?: string) {
  return sql.begin(async tx => {
    const [q] = await tx`SELECT id FROM reading_queues WHERE id=${id} FOR UPDATE`;
    if (!q) throw missing();
    if (skipId) {
      const r = await tx`UPDATE reading_queue_items SET skipped=true WHERE queue_id=${id} AND sample_id=${skipId}`;
      if (!r.count) throw missing();
    }
    const [n] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM reading_queue_items WHERE queue_id=${id}`;
    if (position >= n!.n) throw new ReadingError(400, "阅读位置超出批次范围。");
    await tx`UPDATE reading_queues SET position=${position} WHERE id=${id}`;
    return { id, position };
  });
}

export async function readingLabels(filters: { decision?: string; q?: string; page: number }) {
  const offset = (filters.page - 1) * 40;
  const rows = await sql`SELECT s.id,s.article_id,s.article_revision,s.decision,s.reason,s.basis,s.version,s.updated_at,
    s.snapshot->>'title' AS title,s.snapshot->'material'->>'sourceName' AS source,
    s.snapshot->>'category' AS category,a.revision AS current_revision
    FROM reading_samples s JOIN articles a ON a.id=s.article_id
    WHERE s.decision IS NOT NULL AND (${filters.decision ?? null}::text IS NULL OR s.decision=${filters.decision ?? null})
      AND (${filters.q ?? ''}='' OR position(lower(${filters.q ?? ''}) in lower(concat(s.snapshot->>'title',' ',s.reason)))>0)
    ORDER BY s.updated_at DESC,s.id LIMIT 41 OFFSET ${offset}`;
  const counts = await sql`SELECT decision,count(*)::int AS n FROM reading_samples WHERE decision IS NOT NULL GROUP BY decision`;
  const categories = await sql`SELECT snapshot->>'category' AS category,count(*)::int AS n FROM reading_samples WHERE decision IS NOT NULL GROUP BY 1 ORDER BY n DESC`;
  return { rows: rows.slice(0,40), hasMore: rows.length > 40, counts, categories, page: filters.page };
}

interface BatchSample { caseId: string; snapshot: Snapshot; gold: { decision: Decision }; reason: string; basis: Basis; sampleVersion: number }
export async function createReadingBatch(id: string, title: string, queueId?: string) {
  return sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`reading-batch:${id}`},0))`;
    const [old] = await tx`SELECT id FROM reading_batches WHERE id=${id}`;
    if (old) return { id };
    const rows = await tx<Sample[]>`SELECT s.* FROM reading_samples s WHERE s.decision IS NOT NULL
      AND (${queueId ?? null}::text IS NULL OR EXISTS(SELECT 1 FROM reading_queue_items i WHERE i.queue_id=${queueId ?? null} AND i.sample_id=s.id))
      ORDER BY s.id LIMIT 1001`;
    if (!rows.length) throw new ReadingError(409, "请先积累标注，再准备校准批次。");
    if (rows.length > 1000) throw new ReadingError(400, "单批最多 1000 条，请按阅读队列准备批次。");
    const samples = rows.map(s => ({ caseId: `${s.article_id}-r${s.article_revision}`, snapshot: s.snapshot,
      gold: { decision: s.decision! }, reason: s.reason, basis: s.basis, sampleVersion: s.version }));
    await tx`INSERT INTO reading_batches(id,title,samples) VALUES (${id},${title},${tx.json(samples as never)})`;
    return { id };
  });
}
export async function readingBatches() {
  return sql`SELECT id,title,jsonb_array_length(samples) AS n,selectbench_run_id,created_at FROM reading_batches ORDER BY created_at DESC LIMIT 100`;
}
export async function readingBatch(id: string) {
  const [b] = await sql<{ id: string; title: string; samples: BatchSample[]; selectbench_run_id: string | null }[]>`SELECT * FROM reading_batches WHERE id=${id}`;
  if (!b) throw missing();
  return b;
}
export async function exportReadingBatch(id: string) {
  const batch = await readingBatch(id);
  // Related reports always share a split, including reports annotated in different queues.
  return batch.samples.map(s => ({ caseId: s.caseId, material: s.snapshot.material, sourceFacts: s.snapshot.sourceFacts,
    samplingContext: { benchmarkSplit: parseInt(createHash('sha256').update(s.snapshot.group).digest('hex').slice(0,8),16)%5===0 ? 'holdout' : 'development', samplingStratum: s.snapshot.category ?? 'uncategorized' },
    gold: s.gold, annotation: { reason: s.reason, basis: s.basis, sampleVersion: s.sampleVersion, contentHash: s.snapshot.contentHash } }));
}

export function readingMetrics(cases: Array<{ gold: string; decision: string | null }>) {
  let tp=0,fp=0,fn=0,tn=0,errors=0,either=0;
  for (const c of cases) {
    if (c.gold==='either') { either++; continue; }
    if (!c.decision) { errors++; continue; }
    if (c.gold==='select' && c.decision==='select') tp++;
    else if(c.gold==='select') fn++;
    else if(c.decision==='select') fp++;
    else tn++;
  }
  const decisive=tp+fp+fn+tn, precision=tp/Math.max(1,tp+fp),recall=tp/Math.max(1,tp+fn);
  return { n:cases.length,decisive,either,errors,tp,fp,fn,tn,precision,recall,f1:2*precision*recall/Math.max(1e-9,precision+recall),
    accuracy:(tp+tn)/Math.max(1,decisive),coverage:decisive/Math.max(1,decisive+errors),completeAccuracy:(tp+tn)/Math.max(1,decisive+errors),
    selectedRate:(tp+fp)/Math.max(1,decisive),goldSelectRate:cases.filter(c=>c.gold==='select').length/Math.max(1,decisive+errors) };
}

export async function readingReport(id: string, actor: string) {
  return sql.begin(async tx => {
    const [b] = await tx<{ title: string; samples: BatchSample[]; selectbench_run_id: string | null }[]>`SELECT * FROM reading_batches WHERE id=${id} FOR UPDATE`;
    if (!b) throw missing();
    if (b.selectbench_run_id) return { runId:b.selectbench_run_id };
    const toCase = (s: BatchSample, threshold?: number) => {
      const a=s.snapshot.ai, values=a.scores;
      const valid=Array.isArray(values) && values.length===2 && values.every(v=>Number.isInteger(v)&&v>=0&&v<=100) && a.threshold!==null;
      const mean=valid ? (values![0]!+values![1]!)/2 : null;
      const decision=!valid ? null : a.relevance==='pass' && mean! >= (threshold ?? a.threshold!) ? 'select' : 'reject';
      return { caseId:s.caseId,title:s.snapshot.title,stratum:s.snapshot.category,gold:s.gold.decision,decision,score:mean,
        relevance:a.relevance,category:s.snapshot.category,reason:s.reason ? `人工标注：${s.reason}` : null,receiptId:a.receiptIds?.[0]??null,
        error:valid ? null : '没有当前材料版本的完整双评分' };
    };
    const cases=b.samples.map(s=>toCase(s));
    const sweep=Array.from({length:26},(_,i)=>({threshold:40+i*2,...readingMetrics(b.samples.map(s=>toCase(s,40+i*2)))}));
    const report={meta:{n:cases.length,split:'stored',promptVersion:'stored-production',readingBatchId:id},models:{'历史评分对照':{summary:readingMetrics(cases),cases,sweep}}};
    const result=await importSelectBenchRun(report,`${b.title} · 历史评分对照`,actor,tx);
    await tx`UPDATE reading_batches SET selectbench_run_id=${result.id} WHERE id=${id}`;
    return {runId:result.id};
  });
}

export async function correctReadingArticle(id: string, input: { revision: number; version: number; score: number | null; selected: boolean | null; reason: string }, actor: string) {
  return sql.begin(async tx => {
    const [a]=await tx<{revision:number}[]>`SELECT revision FROM articles WHERE id=${id} FOR UPDATE`;
    if (!a) throw missing();
    if(a.revision!==input.revision) throw new Conflict('正文已更新，请读取新版本后再修正。');
    const [old]=await tx<{fields:Record<string,unknown>;version:number}[]>`SELECT fields,version FROM editorial_overrides WHERE article_id=${id} FOR UPDATE`;
    if((old?.version??0)!==input.version) throw new Conflict('人工设置已变化，请重新读取后再操作。');
    const fields={...(old?.fields??{})};
    for(const key of ['score','selected'] as const) { if(input[key]===null) delete fields[key]; else fields[key]=input[key]; }
    await tx`INSERT INTO editorial_overrides(article_id,fields,reason,version,updated_by) VALUES (${id},${tx.json(fields as never)},${input.reason},1,${actor})
      ON CONFLICT(article_id) DO UPDATE SET fields=EXCLUDED.fields,reason=EXCLUDED.reason,version=editorial_overrides.version+1,updated_by=EXCLUDED.updated_by,updated_at=clock_timestamp()`;
    const published=await publishArticleTx(tx,id,{releasedAt:new Date(),refreshMedia:false});
    await tx`INSERT INTO audit_log(actor,action,subject,reason,before,after) VALUES (${actor},'content.reading-correction',${`content:${id}`},${input.reason},
      ${tx.json((old?.fields ?? {}) as never)},${tx.json(fields as never)})`;
    return { published, version:(old?.version??0)+1 };
  });
}

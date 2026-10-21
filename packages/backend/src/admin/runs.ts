// Runs view: task timeline, queue backlog, source lag, error classes, process
// heartbeats, and the receipts and deliveries whose outcome needs an operator.
import { sql, type Db } from "../db.ts";
import { audit } from "./auth.ts";
import { Conflict } from "./sources.ts";
import { failureGroupSql, queueProcessing, requeueFailed } from "../jobs/content.ts";
import { imageHealthOverview } from "../media/health.ts";

const STALE_HEARTBEAT_MS = 3 * 60_000;

export async function runsOverview() {
  const [heartbeats, latest, timeline, queues, failedJobs, lagging, receipts, receiptIssues, deliveries, errors, ingest, leaderboard] = await Promise.all([
    sql<{ key: string; value: Record<string, unknown>; updated_at: Date }[]>`SELECT key, value, updated_at FROM settings WHERE key LIKE 'heartbeat.%' ORDER BY key`,
    sql`
      WITH latest AS (
        SELECT DISTINCT ON (job) job, started_at, finished_at, status, left(error, 400) AS error
        FROM job_runs ORDER BY job, started_at DESC
      ), counts AS (
        SELECT job, count(*) FILTER (WHERE status = 'failed')::int AS failed_24h, count(*)::int AS runs_24h
        FROM job_runs WHERE started_at > now() - interval '24 hours' GROUP BY job
      )
      SELECT latest.*, coalesce(counts.failed_24h, 0) AS failed_24h, coalesce(counts.runs_24h, 0) AS runs_24h
      FROM latest LEFT JOIN counts USING (job) ORDER BY job`,
    sql`SELECT id, job, started_at, finished_at, status, left(error, 300) AS error FROM job_runs ORDER BY started_at DESC LIMIT 80`,
    sql<{ name: string; state: string; n: number; oldest: Date }[]>`
      SELECT name, state, count(*)::int AS n, min(created_on) AS oldest FROM pgboss.job
      WHERE state IN ('created', 'retry', 'active') GROUP BY 1, 2 ORDER BY 1, 2`,
    sql`
      SELECT name, count(*)::int AS failed, max(completed_on) AS last, left((array_agg(output::text ORDER BY completed_on DESC))[1], 300) AS last_output
      FROM pgboss.job WHERE state = 'failed' AND completed_on > now() - interval '24 hours' GROUP BY 1 ORDER BY 2 DESC`,
    sql`
      SELECT id, name, kind, health, fail_count, last_ok_at, last_fetch_at, next_fetch_at, interval_minutes, left(last_error, 200) AS last_error
      FROM sources
      WHERE enabled AND kind NOT IN ('mp_account', 'external')
        AND (health = 'failing' OR next_fetch_at < now() - interval '30 minutes' OR last_ok_at < now() - make_interval(mins => greatest(interval_minutes * 6, 360)))
      ORDER BY health = 'failing' DESC, next_fetch_at LIMIT 60`,
    sql<{ status: string; n: number }[]>`SELECT status, count(*)::int AS n FROM receipts WHERE created_at > now() - interval '7 days' GROUP BY 1`,
    sql`
      SELECT id, service, model, purpose, subject, status, attempts, left(error, 240) AS error, created_at, updated_at FROM receipts
      WHERE status = 'unknown' OR (status = 'failed' AND updated_at > now() - interval '3 days') OR (status = 'pending' AND updated_at < now() - interval '15 minutes')
      ORDER BY status = 'unknown' DESC, updated_at DESC LIMIT 40`,
    sql`
      SELECT id, target_key, subject_kind, subject_id, status, attempts, left(response, 240) AS response, created_at, updated_at FROM deliveries
      WHERE status IN ('unknown', 'failed') OR (status = 'sending' AND updated_at < now() - interval '15 minutes')
      ORDER BY status = 'unknown' DESC, updated_at DESC LIMIT 40`,
    sql`
      SELECT ${failureGroupSql()} AS error, count(*)::int AS n, max(discovered_at) AS last,
             (array_agg(id ORDER BY discovered_at DESC))[1] AS example
      FROM articles WHERE processing_state = 'failed' AND discovered_at > now() - interval '30 days' GROUP BY 1 ORDER BY 2 DESC LIMIT 20`,
    sql`SELECT client, kind, status, left(error, 200) AS error, summary, created_at FROM ingest_events ORDER BY created_at DESC LIMIT 20`,
    sql<{ value: { at: string; sources: Record<string, { ok: boolean; at: string; lastOkAt: string | null; changed?: boolean; rows?: number; error?: string }> } }[]>`
      SELECT value FROM settings WHERE key = 'leaderboard.fetch'`,
  ]);
  // Articles waiting to retry after a passing provider problem (they are not failed).
  const [retrying] = await sql<{ n: number; next: Date | null }[]>`
    SELECT count(*)::int AS n, min(processing_retry_at) AS next FROM articles WHERE processing_state = 'new' AND processing_attempts > 0`;
  const now = Date.now();
  return {
    checkedAt: new Date(now).toISOString(),
    processes: heartbeats.map((h) => ({
      role: h.key.slice("heartbeat.".length),
      ...h.value,
      at: h.updated_at,
      alive: now - h.updated_at.getTime() < STALE_HEARTBEAT_MS,
    })),
    jobs: latest,
    timeline,
    queues,
    failedJobs,
    lagging,
    receipts: { counts: Object.fromEntries(receipts.map((r) => [r.status, r.n])), issues: receiptIssues },
    deliveries,
    errors,
    retrying: { count: retrying?.n ?? 0, next: retrying?.next ?? null },
    ingest,
    images: await imageHealthOverview(),
    leaderboard: leaderboard[0]
      ? { at: leaderboard[0].value.at, sources: Object.entries(leaderboard[0].value.sources).map(([key, v]) => ({ key, ...v })).sort((a, b) => Number(a.ok) - Number(b.ok) || a.key.localeCompare(b.key)) }
      : null,
  };
}

/**
 * A receipt whose outcome is unknown is not re-sent by the request that lost it. Releasing it marks it
 * failed, so the next attempt calls again; an article that stopped on it goes straight back to
 * processing (one action, not two). Only an unknown receipt is released.
 */
const ARTICLE_ANALYSIS_PURPOSES = new Set([
  "analyze_article", "prefilter_article", "score_article", "structure_article", "understand_article", "summarize_article",
]);

async function release(id: number, error: string, actor: string, note: string, billed: boolean | null,
  expected?: { updated_at: string; attempts: number; delayed: boolean }) {
  // Releasing the receipt and handing its stopped article back to processing commit together.
  // An old revision or an unrelated failure must not be reset by this recovery.
  const done = await sql.begin(async (tx) => {
    const [before] = await tx<{ subject: string | null; purpose: string }[]>`
      SELECT subject,purpose FROM receipts WHERE id=${id} AND status='unknown'
        AND (${expected?.updated_at ?? null}::text::timestamptz IS NULL
          OR (updated_at=${expected?.updated_at ?? null}::text::timestamptz AND attempts=${expected?.attempts ?? null}))
      FOR UPDATE`;
    if (!before) return null;
    if (expected?.delayed) {
      const [article] = await tx`SELECT a.id FROM articles a JOIN receipts r ON r.subject='article:' || a.id || '@' || a.revision
        WHERE r.id=${id} AND a.processing_state='failed' AND a.processing_error=${`receipt ${id} outcome unknown`}
        FOR UPDATE OF a`;
      if (!article) return null;
    }
    await tx`UPDATE receipts SET status='failed',error=${error},updated_at=now() WHERE id=${id}`;
    // Keep the initial failure as evidence; the release prefix remains compatible with recovery gates.
    await tx`UPDATE receipt_attempts SET status = 'failed',
      error = ${error} || CASE WHEN error IS NULL THEN '' ELSE E'\n原始错误：' || error END
      WHERE receipt_id = ${id} AND status = 'unknown'`;
    const article = ARTICLE_ANALYSIS_PURPOSES.has(before.purpose) ? /^article:([^@]+)@(\d+)$/.exec(before.subject ?? "") : null;
    let requeued = false;
    if (article) {
      const [a] = await tx`UPDATE articles SET processing_state = 'new', processing_attempts = 0, processing_retry_at = NULL, processing_error = NULL
                            WHERE id = ${article[1]!} AND revision = ${Number(article[2])} AND processing_state = 'failed'
                              AND processing_error = ${`receipt ${id} outcome unknown`} RETURNING id`;
      if (a) {
        requeued = !!(await queueProcessing(article[1]!, { step: "analyze", db: tx }));
        // pg-boss's short policy returns null when this article already has a waiting job.
        // Lock the exact untagged analysis job so it cannot leave the queue before commit.
        if (!requeued) {
          const [waiting] = await tx`SELECT id FROM pgboss.job
            WHERE name='content.analyze' AND singleton_key=${article[1]!} AND state IN ('created','retry')
              AND data->>'articleId'=${article[1]!} AND NOT (data ? 'attemptTag')
            LIMIT 1 FOR SHARE`;
          requeued = !!waiting;
        }
        if (!requeued) throw new Error("receipt recovery did not enqueue");
      }
    }
    return { id, status: "failed", subject: before.subject, purpose: before.purpose, requeued };
  });
  if (done) await audit(actor, "receipt.release", `receipt:${id}`, note, { status: "unknown" }, { status: "failed", billed, requeued: done.requeued });
  return done;
}

/** Admin, after checking the provider's console: records whether it was billed and releases it. */
export async function releaseReceipt(id: number, input: { billed: boolean; note: string }, actor: string) {
  if (!input.note?.trim()) throw new Error("note is required");
  const [row] = await sql<{ status: string }[]>`SELECT status FROM receipts WHERE id = ${id}`;
  if (!row) return null;
  if (row.status !== "unknown") throw new Conflict("只有结果未知的回执需要人工核对");
  const error = `人工核对：${input.billed ? "供应商已计费但结果未取回" : "供应商未计费"}。${input.note}`;
  return release(id, error, actor, input.note, input.billed);
}

const AUTO_RELEASE_AFTER_MS = 30 * 60_000;
const AUTO_RELEASE_NOTE = "自动放行：结果未知超过 30 分钟，未核对是否计费";
const DELAYED_RELEASE_AFTER_MS = 2 * 60 * 60_000;
const HEALTHY_CALL_WINDOW_MS = 30 * 60_000;
const DELAYED_RELEASE_NOTE = "延迟自动放行：第二次未知超过 2 小时，同服务模型已有近期成功请求，未核对是否计费";

// One classification owns both the read-only assessment and the automatic release gates. The first
// release still applies to every service/purpose; only the delayed release requires a current article.
function receiptRecoveryRows(now: number) {
  return sql`
    WITH facts AS (
      SELECT r.id,r.updated_at,r.attempts,
        EXISTS (SELECT 1 FROM receipt_attempts a WHERE a.receipt_id=r.id AND a.error LIKE ${AUTO_RELEASE_NOTE + "%"}) AS delayed,
        EXISTS (SELECT 1 FROM receipt_attempts a WHERE a.receipt_id=r.id AND a.error LIKE ${DELAYED_RELEASE_NOTE + "%"}) AS exhausted,
        (r.service='llm' AND r.origin='live' AND r.purpose IN ${sql([...ARTICLE_ANALYSIS_PURPOSES])}) AS supported_article,
        EXISTS (SELECT 1 FROM articles a WHERE r.subject='article:' || a.id || '@' || a.revision
          AND a.processing_state='failed' AND a.processing_error='receipt ' || r.id || ' outcome unknown') AS linked,
        EXISTS (SELECT 1 FROM articles a WHERE a.processing_state='failed'
          AND a.processing_error='receipt ' || r.id || ' outcome unknown') AS referenced,
        EXISTS (SELECT 1 FROM articles a WHERE split_part(r.subject,'@',1)='article:' || a.id
          AND r.subject<>'article:' || a.id || '@' || a.revision) AS revision_mismatch,
        EXISTS (SELECT 1 FROM receipt_attempts healthy WHERE healthy.service=r.service AND healthy.model IS NOT DISTINCT FROM r.model
          AND healthy.origin='live' AND healthy.status='received' AND healthy.started_at>r.updated_at
          AND healthy.finished_at>${new Date(now - HEALTHY_CALL_WINDOW_MS)}) AS healthy,
        EXISTS (SELECT 1 FROM receipt_attempts a WHERE a.receipt_id=r.id AND a.service='llm' AND a.origin='live'
          AND a.status='unknown' AND a.started_at>${new Date(now - 60 * 60_000)}) AS recent_unknown
      FROM receipts r WHERE r.status='unknown'
    )
    SELECT *,CASE
      WHEN exhausted THEN 'retryExhausted'
      WHEN NOT delayed THEN CASE WHEN updated_at<${new Date(now - AUTO_RELEASE_AFTER_MS)} THEN 'eligible' ELSE 'waitingCooldown' END
      WHEN attempts<>2 THEN 'retryExhausted'
      WHEN NOT supported_article THEN 'unsupported'
      WHEN NOT linked THEN CASE WHEN revision_mismatch THEN 'revisionMismatch' ELSE 'unsupported' END
      WHEN updated_at>=${new Date(now - DELAYED_RELEASE_AFTER_MS)} THEN 'waitingCooldown'
      WHEN NOT healthy THEN 'awaitingHealthyModel'
      ELSE 'eligible' END AS recovery_state,
      updated_at + CASE WHEN delayed THEN interval '2 hours' ELSE interval '30 minutes' END
        + interval '1 millisecond' AS eligible_at
    FROM facts`;
}

/**
 * Aggregate only: no subjects, article ids, provider errors or model/account details leave this view.
 * Current failed articles are checked without an age limit; the one-hour attempt window matches the
 * watchdog. Historical, unlinked unknowns remain in totalUnknown but cannot explain a current alert.
 */
export async function receiptRecoveryStatus(now = Date.now(), db: Db = sql) {
  const [row] = await db<{
    total_unknown: number; pending: number; eligible: number; waiting_cooldown: number;
    awaiting_healthy_model: number; retry_exhausted: number; revision_mismatch: number; unsupported: number;
    linked_failed: number; unrelated_failed: number; linked_eligible: number; linked_waiting_cooldown: number;
    linked_awaiting_healthy_model: number; linked_retry_exhausted: number; linked_unsupported: number;
    next_eligible_at: Date | null; recent_unknown: number; recent_failed: number; recent_released: number;
  }[]>`
    WITH unknowns AS (${receiptRecoveryRows(now)}),
    relevant AS (SELECT * FROM unknowns WHERE referenced OR recent_unknown),
    recent AS (
      SELECT count(*) FILTER (WHERE status='unknown')::int AS unknown,
        count(*) FILTER (WHERE status='failed')::int AS failed,
        count(*) FILTER (WHERE status='failed' AND (error LIKE ${AUTO_RELEASE_NOTE + "%"}
          OR error LIKE ${DELAYED_RELEASE_NOTE + "%"}))::int AS released
      FROM receipt_attempts WHERE service='llm' AND origin='live' AND started_at>${new Date(now - 60 * 60_000)}
    )
    SELECT (SELECT count(*)::int FROM unknowns) AS total_unknown,count(*)::int AS pending,
      count(*) FILTER (WHERE recovery_state='eligible')::int AS eligible,
      count(*) FILTER (WHERE recovery_state='waitingCooldown')::int AS waiting_cooldown,
      count(*) FILTER (WHERE recovery_state='awaitingHealthyModel')::int AS awaiting_healthy_model,
      count(*) FILTER (WHERE recovery_state='retryExhausted')::int AS retry_exhausted,
      count(*) FILTER (WHERE recovery_state='revisionMismatch')::int AS revision_mismatch,
      count(*) FILTER (WHERE recovery_state='unsupported')::int AS unsupported,
      count(*) FILTER (WHERE linked AND supported_article)::int AS linked_failed,
      (SELECT count(*)::int FROM articles WHERE processing_state='failed')
        - count(*) FILTER (WHERE linked AND supported_article)::int AS unrelated_failed,
      count(*) FILTER (WHERE linked AND supported_article AND recovery_state='eligible')::int AS linked_eligible,
      count(*) FILTER (WHERE linked AND supported_article AND recovery_state='waitingCooldown')::int AS linked_waiting_cooldown,
      count(*) FILTER (WHERE linked AND supported_article AND recovery_state='awaitingHealthyModel')::int AS linked_awaiting_healthy_model,
      count(*) FILTER (WHERE linked AND supported_article AND recovery_state='retryExhausted')::int AS linked_retry_exhausted,
      count(*) FILTER (WHERE linked AND supported_article AND recovery_state='unsupported')::int AS linked_unsupported,
      min(eligible_at) FILTER (WHERE recovery_state='waitingCooldown') AS next_eligible_at,
      (SELECT unknown FROM recent) AS recent_unknown,(SELECT failed FROM recent) AS recent_failed,
      (SELECT released FROM recent) AS recent_released
    FROM relevant`;
  if (!row) throw new Error("receipt recovery assessment unavailable");
  const manual = row.awaiting_healthy_model + row.retry_exhausted + row.revision_mismatch + row.unsupported;
  return {
    pending: row.pending, currentUnknown: row.pending, pendingUnknown: row.pending, totalUnknown: row.total_unknown,
    eligible: row.eligible, cooling: row.waiting_cooldown, manual, waitingCooldown: row.waiting_cooldown,
    awaitingHealthyModel: row.awaiting_healthy_model, retryExhausted: row.retry_exhausted,
    revisionMismatch: row.revision_mismatch, unsupported: row.unsupported,
    linkedFailed: row.linked_failed, unrelatedFailed: row.unrelated_failed,
    linkedEligible: row.linked_eligible, linkedWaitingCooldown: row.linked_waiting_cooldown,
    linkedAwaitingHealthyModel: row.linked_awaiting_healthy_model, linkedRetryExhausted: row.linked_retry_exhausted,
    linkedUnsupported: row.linked_unsupported,
    nextEligibleAt: row.eligible ? new Date(now).toISOString() : row.next_eligible_at?.toISOString() ?? null,
    recentUnknown: row.recent_unknown, recentFailed: row.recent_failed, recentReleased: row.recent_released,
    recentUnmanagedFailed: row.recent_failed - row.recent_released,
    controlled: (row.pending > 0 || row.recent_released > 0) && !manual && !row.unrelated_failed
      && row.recent_failed === row.recent_released,
  };
}

/**
 * Every 10 minutes (ops.recover): unknown receipts older than half an hour are released
 * without checking the provider's bill. A current article's second unknown LLM answer gets one final
 * recovery after two hours, only with recent successful traffic on the same service/model. A third
 * unknown answer and all other second unknown requests stay for the admin. Settled steps are reused.
 */
export async function autoReleaseUnknownReceipts(now = Date.now()) {
  const rows = await sql<{ id: number; updated_at: string; attempts: number; delayed: boolean }[]>`
    SELECT id,updated_at::text AS updated_at,attempts,delayed FROM (${receiptRecoveryRows(now)}) recovery
    WHERE recovery_state='eligible' ORDER BY id LIMIT 200`;
  let released = 0;
  let requeued = 0;
  for (const r of rows) {
    const done = await release(r.id, r.delayed ? DELAYED_RELEASE_NOTE : AUTO_RELEASE_NOTE, "ops.recover",
      r.delayed ? "服务已有成功请求，延迟恢复最后一次" : "结果未知，自动放行一次", null, r);
    if (done) released += 1;
    if (done?.requeued) requeued += 1;
  }
  return { released, requeued };
}

/** Failed articles (one failure group, or all of the last 30 days) back into processing. */
export async function requeueFailedArticles(input: { group: string | null; reason: string }, actor: string) {
  if (!input.reason?.trim()) throw new Error("reason is required");
  const result = await requeueFailed(input.group);
  await audit(actor, "processing.requeue", input.group ? `failure:${input.group.slice(0, 80)}` : "failure:all", input.reason, null, result);
  return result;
}

/** An in-doubt delivery: confirmed as arrived, given up, or sent again after checking the group. */
export async function resolveDelivery(id: number, input: { outcome: "sent" | "drop" | "resend"; note: string }, actor: string) {
  if (!input.note?.trim()) throw new Error("note is required");
  const [before] = await sql<{ status: string }[]>`SELECT status FROM deliveries WHERE id = ${id}`;
  if (!before) return null;
  if (before.status !== "unknown" && before.status !== "failed") throw new Conflict("这条投递不需要处理");
  let status: string;
  if (input.outcome === "sent") {
    await sql`UPDATE deliveries SET status = 'sent', sent_at = coalesce(sent_at, now()), response = ${`人工确认已送达：${input.note}`}, updated_at = now() WHERE id = ${id}`;
    status = "sent";
  } else if (input.outcome === "drop") {
    await sql`UPDATE deliveries SET status = 'failed', response = ${`人工放弃：${input.note}`}, updated_at = now() WHERE id = ${id}`;
    status = "failed";
  } else {
    const { resendDelivery } = await import("../notify/deliver.ts");
    status = (await resendDelivery(id)).status;
  }
  await audit(actor, `delivery.${input.outcome}`, `delivery:${id}`, input.note, { status: before.status }, { status });
  return { id, status };
}

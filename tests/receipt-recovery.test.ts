// Lost article answers resume the existing revision and reuse settled requests.
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { sql, closeDb, type Tx } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { autoReleaseUnknownReceipts, receiptRecoveryStatus, releaseReceipt } from "@aihot/backend/admin/runs";
import { paidRequest, ReceiptUnknownError } from "@aihot/backend/providers/receipts";
import { getBoss, stopBoss } from "@aihot/backend/jobs/queue";

const SOURCE = `test-recovery-${tag()}`;
before(async () => {
  await sql`INSERT INTO sources (id, name, kind, participation_mode, next_fetch_at)
    VALUES (${SOURCE}, 'Recovery tests', 'rss', 'editorial', '2100-01-01')`;
});
after(async () => { await stopBoss(); await closeDb(); });

async function lostArticle(purpose: string) {
  const { articleId } = await upsertMaterial({ sourceId: SOURCE, url: `https://example.com/${tag()}`,
    title: 'A lens release', bodyText: 'Public technical specifications.', bodyStatus: 'ok', via: 'fetch' });
  const request = { service: 'recovery-test', purpose, subject: `article:${articleId}@1`, identity: { key: tag() } };
  await assert.rejects(paidRequest(request, async () => { throw new Error('socket hang up'); }));
  const [receipt] = await sql<{ id: number }[]>`SELECT id FROM receipts WHERE subject = ${request.subject}`;
  const id = receipt!.id;
  await sql`UPDATE receipts SET updated_at = now() - interval '31 minutes' WHERE id = ${id}`;
  await sql`UPDATE articles SET processing_state = 'failed', processing_attempts = 1,
    processing_error = ${`receipt ${id} outcome unknown`}, processing_retry_at = now() WHERE id = ${articleId}`;
  return { articleId, id, request };
}

test('every article analysis step and the legacy purpose resume after automatic release', async () => {
  for (const purpose of ['prefilter_article', 'score_article', 'structure_article', 'understand_article', 'summarize_article', 'analyze_article']) {
    const { articleId, id, request } = await lostArticle(purpose);
    const settled = { ...request, purpose: 'previous-step', identity: { settled: tag() } };
    let sent = 0;
    const first = await paidRequest(settled, async () => { sent++; return { response: { ok: true } }; });
    const result = await autoReleaseUnknownReceipts();
    assert.equal(result.requeued, 1, purpose);
    const [attempt] = await sql`SELECT error FROM receipt_attempts WHERE receipt_id=${id} AND attempt=1`;
    assert.match(attempt!.error, /^自动放行：/);
    assert.match(attempt!.error, /原始错误：Error: socket hang up$/);
    const [article] = await sql`SELECT processing_state, processing_attempts, processing_error, processing_retry_at FROM articles WHERE id = ${articleId}`;
    assert.deepEqual(article, { processing_state: 'new', processing_attempts: 0, processing_error: null, processing_retry_at: null });
    const jobs = await sql`SELECT data FROM pgboss.job WHERE name = 'content.analyze' AND data->>'articleId' = ${articleId}`;
    assert.deepEqual(jobs.map(j => j.data), [{ articleId }], 'same revision and no new paid re-evaluation tag');
    const again = await paidRequest(settled, async () => { throw new Error('must reuse'); });
    assert.equal(again.receiptId, first.receiptId);
    assert.equal(again.reused, true);
    assert.equal(sent, 1);
    await assert.rejects(paidRequest(request, async () => { throw new Error('second socket hang up'); }));
    await sql`UPDATE receipts SET updated_at = now() - interval '31 minutes' WHERE id = ${id}`;
    assert.equal((await autoReleaseUnknownReceipts()).released, 0, 'a second lost answer requires review');
    await assert.rejects(paidRequest(request, async () => { throw new Error('must not send'); }), ReceiptUnknownError);
  }
});

test('releasing old revisions, unrelated failures and non-analysis requests does not reset an article', async () => {
  for (const variant of ['old-revision', 'other-failure', 'other-purpose']) {
    const { articleId, id } = await lostArticle(variant === 'other-purpose' ? 'x_article' : 'score_article');
    if (variant === 'old-revision') await sql`UPDATE articles SET revision = 2 WHERE id = ${articleId}`;
    if (variant === 'other-failure') await sql`UPDATE articles SET processing_error = 'permanent refusal' WHERE id = ${articleId}`;
    assert.equal((await autoReleaseUnknownReceipts()).requeued, 0, variant);
    const [article] = await sql`SELECT processing_state FROM articles WHERE id = ${articleId}`;
    assert.equal(article!.processing_state, 'failed');
    const [receipt] = await sql`SELECT status FROM receipts WHERE id = ${id}`;
    assert.equal(receipt!.status, 'failed');
    assert.equal((await sql`SELECT id FROM pgboss.job WHERE data->>'articleId' = ${articleId}`).length, 0);
  }
});

test('manual release resumes the matching split-step article and records the operator decision', async () => {
  const { articleId, id } = await lostArticle('structure_article');
  const result = await releaseReceipt(id, { billed: false, note: 'Provider billing checked in test' }, 'test-admin');
  assert.equal(result!.requeued, true);
  const [record] = await sql`SELECT actor, after FROM audit_log WHERE subject = ${`receipt:${id}`} ORDER BY id DESC LIMIT 1`;
  assert.equal(record!.actor, 'test-admin');
  assert.deepEqual(record!.after, { status: 'failed', billed: false, requeued: true });
  assert.equal((await sql`SELECT id FROM pgboss.job WHERE data->>'articleId' = ${articleId}`).length, 1);
});

test('automatic recovery reuses an existing waiting analysis job instead of rolling back on deduplication', async () => {
  const {articleId,id}=await lostArticle('structure_article');
  const boss=await getBoss();
  const job=await boss.send('content.analyze',{articleId},{singletonKey:articleId});
  assert.ok(job);
  assert.deepEqual(await autoReleaseUnknownReceipts(),{released:1,requeued:1});
  const [article]=await sql`SELECT processing_state,processing_error FROM articles WHERE id=${articleId}`;
  assert.deepEqual(article,{processing_state:'new',processing_error:null});
  const [receipt]=await sql`SELECT status FROM receipts WHERE id=${id}`;assert.equal(receipt!.status,'failed');
  const jobs=await sql`SELECT id FROM pgboss.job WHERE name='content.analyze' AND data->>'articleId'=${articleId}`;
  assert.deepEqual(jobs.map(j=>j.id),[job]);
});

test('a completed or tagged analysis job cannot stand in for the missing recovery job', async () => {
  for(const variant of ['completed','tagged']) {
    const {articleId,id}=await lostArticle('score_article');const boss=await getBoss();
    const data=variant==='tagged'?{articleId,attemptTag:'manual'}:{articleId};
    const job=await boss.send('content.analyze',data,{singletonKey:articleId});assert.ok(job);
    if(variant==='completed')await sql`UPDATE pgboss.job SET state='completed',completed_on=now() WHERE id=${job}`;
    const send=boss.send;boss.send=async()=>null;
    try{await assert.rejects(autoReleaseUnknownReceipts(),/receipt recovery did not enqueue/);}
    finally{boss.send=send;}
    const [receipt]=await sql`SELECT status FROM receipts WHERE id=${id}`;assert.equal(receipt!.status,'unknown');
    await sql`UPDATE receipts SET status='failed' WHERE id=${id}`;
  }
});

test('a queue write failure rolls back the receipt release and article reset together', async () => {
  const { articleId, id } = await lostArticle('score_article');
  const boss = await getBoss();
  const send = boss.send;
  boss.send = async () => { throw new Error('queue write unavailable'); };
  try {
    await assert.rejects(releaseReceipt(id, { billed: false, note: 'Test rollback' }, 'test-admin'), /queue write unavailable/);
  } finally { boss.send = send; }
  const [receipt] = await sql`SELECT status FROM receipts WHERE id = ${id}`;
  const [attempt] = await sql`SELECT status FROM receipt_attempts WHERE receipt_id = ${id}`;
  const [article] = await sql`SELECT processing_state, processing_error FROM articles WHERE id = ${articleId}`;
  assert.equal(receipt!.status, 'unknown');
  assert.equal(attempt!.status, 'unknown');
  assert.deepEqual(article, { processing_state: 'failed', processing_error: `receipt ${id} outcome unknown` });
  assert.equal((await sql`SELECT id FROM audit_log WHERE subject = ${`receipt:${id}`}`).length, 0);
  assert.equal((await releaseReceipt(id, { billed: false, note: 'Queue restored' }, 'test-admin'))!.requeued, true);
});

// Seed lost responses and healthy traffic without calling a model or consuming a live budget.
async function secondUnknown(ageMinutes = 121, purpose = 'score_article') {
  const { articleId } = await upsertMaterial({ sourceId: SOURCE, url: `https://example.com/${tag()}`,
    title: 'A lighting kit release', bodyText: 'Public technical specifications.', bodyStatus: 'ok', via: 'fetch' });
  const model = `recovery-model-${tag()}`;
  const [r] = await sql<{ id: number }[]>`INSERT INTO receipts(logical_key,service,model,purpose,subject,status,attempts,updated_at)
    VALUES(${tag()},'llm',${model},${purpose},${`article:${articleId}@1`},'unknown',2,${new Date(Date.now()-ageMinutes*60_000)}) RETURNING id`;
  const id = r!.id;
  await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,model,status,error)
    VALUES(${id},1,'llm',${model},'failed','自动放行：结果未知超过 30 分钟，未核对是否计费'),
      (${id},2,'llm',${model},'unknown','response lost')`;
  await sql`UPDATE articles SET processing_state='failed',processing_error=${`receipt ${id} outcome unknown`} WHERE id=${articleId}`;
  return { articleId, id, model };
}

async function healthyCall(model: string, ageMinutes = 1, service = 'llm', origin = 'live') {
  const [r] = await sql<{ id: number }[]>`INSERT INTO receipts(logical_key,service,model,purpose,status,origin,attempts)
    VALUES(${tag()},${service},${model},'score_article','received',${origin},1) RETURNING id`;
  await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,model,status,origin,started_at,finished_at)
    VALUES(${r!.id},1,${service},${model},'received',${origin},
      ${new Date(Date.now()-ageMinutes*60_000-1000)},${new Date(Date.now()-ageMinutes*60_000)})`;
}

test('healthy service allows one delayed recovery of the current article, with no fourth automatic attempt', async () => {
  const { articleId, id, model } = await secondUnknown();
  await healthyCall(model);
  assert.deepEqual(await autoReleaseUnknownReceipts(), { released: 1, requeued: 1 });
  const [a] = await sql`SELECT processing_state,processing_error FROM articles WHERE id=${articleId}`;
  assert.deepEqual(a, { processing_state: 'new', processing_error: null });
  const jobs = await sql`SELECT data FROM pgboss.job WHERE data->>'articleId'=${articleId}`;
  assert.deepEqual(jobs.map(j => j.data), [{ articleId }]);
  const [record] = await sql`SELECT after FROM audit_log WHERE subject=${`receipt:${id}`} ORDER BY id DESC LIMIT 1`;
  assert.deepEqual(record!.after, { status: 'failed', billed: null, requeued: true });
  const attempts = await sql`SELECT attempt,error FROM receipt_attempts WHERE receipt_id=${id} ORDER BY attempt`;
  assert.match(attempts[0]!.error, /^自动放行/);
  assert.match(attempts[1]!.error, /^延迟自动放行/);
  assert.match(attempts[1]!.error, /原始错误：response lost$/);
  await sql`UPDATE receipts SET status='unknown',attempts=3,updated_at=now()-interval '3 hours' WHERE id=${id}`;
  await sql`INSERT INTO receipt_attempts(receipt_id,attempt,service,model,status) VALUES(${id},3,'llm',${model},'unknown')`;
  await sql`UPDATE articles SET processing_state='failed',processing_error=${`receipt ${id} outcome unknown`} WHERE id=${articleId}`;
  assert.equal((await autoReleaseUnknownReceipts()).released, 0);
});

test('delayed recovery requires sufficient wait and recent live success on the same service and model', async () => {
  for (const variant of ['too-soon', 'no-success', 'wrong-model', 'wrong-service', 'old-success', 'imported-success', 'success-before-failure']) {
    const { articleId, id, model } = await secondUnknown(variant === 'too-soon' ? 119 : 121);
    if (variant !== 'no-success') await healthyCall(variant === 'wrong-model' ? `${model}-other` : model,
      variant === 'old-success' ? 31 : 1, variant === 'wrong-service' ? 'other-service' : 'llm',
      variant === 'imported-success' ? 'imported' : 'live');
    if (variant === 'success-before-failure') await sql`UPDATE receipt_attempts SET started_at=now()-interval '3 hours'
      WHERE model=${model} AND status='received'`;
    assert.equal((await autoReleaseUnknownReceipts()).released, 0, variant);
    // These negative fixtures should not be reconsidered by later test cases.
    await sql`UPDATE articles SET processing_state='analyzed',processing_error=NULL WHERE id=${articleId}`;
    await sql`UPDATE receipts SET status='failed' WHERE id=${id}`;
  }
});

test('delayed recovery leaves new revisions, unrelated failures, paused articles and non-article calls untouched', async () => {
  for (const variant of ['old-revision', 'other-failure', 'paused', 'other-purpose', 'too-many-attempts']) {
    const { articleId, id, model } = await secondUnknown(121, variant === 'other-purpose' ? 'report_daily' : 'score_article');
    await healthyCall(model);
    if (variant === 'old-revision') await sql`UPDATE articles SET revision=2 WHERE id=${articleId}`;
    if (variant === 'other-failure') await sql`UPDATE articles SET processing_error='permanent refusal' WHERE id=${articleId}`;
    if (variant === 'paused') await sql`UPDATE articles SET processing_state='paused' WHERE id=${articleId}`;
    if (variant === 'too-many-attempts') await sql`UPDATE receipts SET attempts=3 WHERE id=${id}`;
    const [before] = await sql`SELECT processing_state,processing_error FROM articles WHERE id=${articleId}`;
    assert.equal((await autoReleaseUnknownReceipts()).released, 0, variant);
    const [after] = await sql`SELECT processing_state,processing_error FROM articles WHERE id=${articleId}`;
    assert.deepEqual(after, before, variant);
    assert.equal((await sql`SELECT id FROM pgboss.job WHERE data->>'articleId'=${articleId}`).length, 0);
    await sql`UPDATE receipts SET status='failed' WHERE id=${id}`;
  }
});

test('delayed recovery is atomic when the queue silently refuses the job, and concurrent scans enqueue once', async () => {
  const { articleId, id, model } = await secondUnknown();
  await healthyCall(model);
  const boss = await getBoss();
  const send = boss.send;
  boss.send = async () => null;
  try { await assert.rejects(autoReleaseUnknownReceipts(), /receipt recovery did not enqueue/); }
  finally { boss.send = send; }
  const [r] = await sql`SELECT status FROM receipts WHERE id=${id}`;
  const [a] = await sql`SELECT processing_state FROM articles WHERE id=${articleId}`;
  assert.equal(r!.status, 'unknown');
  assert.equal(a!.processing_state, 'failed');
  const [attempt] = await sql`SELECT status,error FROM receipt_attempts WHERE receipt_id=${id} AND attempt=2`;
  assert.deepEqual(attempt, { status: 'unknown', error: 'response lost' });
  assert.equal((await sql`SELECT id FROM audit_log WHERE subject=${`receipt:${id}`}`).length, 0);
  const results = await Promise.all([autoReleaseUnknownReceipts(), autoReleaseUnknownReceipts()]);
  assert.equal(results.reduce((n, r) => n+r.requeued, 0), 1);
  assert.equal((await sql`SELECT id FROM pgboss.job WHERE data->>'articleId'=${articleId}`).length, 1);
});

// Assess a clean view inside a rollback-only transaction, without disturbing fixtures from other files.
async function assessment(run: (tx: Tx, now: number) => Promise<void>) {
  const rolledBack = new Error('assessment fixture rollback');
  try {
    await sql.begin(async tx => {
      await tx`UPDATE articles SET processing_state='analyzed' WHERE processing_state='failed'`;
      await tx`UPDATE receipts SET status='completed' WHERE status='unknown'`;
      await tx`UPDATE receipt_attempts SET status='received' WHERE status IN ('unknown','failed')`;
      await run(tx, Date.now());
      throw rolledBack;
    });
  } catch (error) { if (error !== rolledBack) throw error; }
}

async function assessmentUnknown(tx: Tx, now: number, options: {
  ageMinutes?: number; delayed?: boolean; exhausted?: boolean; articleRevision?: number;
  purpose?: string; model?: string; article?: boolean;
} = {}) {
  const model = options.model ?? `assessment-model-${tag()}`;
  const articleId = options.article === false ? null : `assessment-${tag()}`;
  const updatedAt = new Date(now - (options.ageMinutes ?? 1) * 60_000);
  const attempts = options.exhausted ? 3 : options.delayed ? 2 : 1;
  const [r] = await tx<{ id: number }[]>`INSERT INTO receipts(logical_key,service,model,purpose,subject,status,attempts,updated_at)
    VALUES(${tag()},'llm',${model},${options.purpose ?? 'score_article'},
      ${articleId ? `article:${articleId}@1` : `repair:${tag()}`},'unknown',${attempts},${updatedAt}) RETURNING id`;
  const id = r!.id;
  if (articleId) await tx`INSERT INTO articles(id,source_id,identity_key,url,title,discovered_at,timeline_at,revision,processing_state,processing_error)
    VALUES(${articleId},${SOURCE},${tag()},${`https://example.com/${tag()}`},'Status fixture',${new Date(now)},${new Date(now)},
      ${options.articleRevision ?? 1},'failed',${`receipt ${id} outcome unknown`})`;
  if (options.delayed || options.exhausted) await tx`INSERT INTO receipt_attempts(receipt_id,attempt,service,model,status,error,started_at)
    VALUES(${id},1,'llm',${model},'failed','自动放行：结果未知超过 30 分钟，未核对是否计费',${new Date(now - 4 * 60 * 60_000)})`;
  if (options.exhausted) await tx`INSERT INTO receipt_attempts(receipt_id,attempt,service,model,status,error,started_at)
    VALUES(${id},2,'llm',${model},'failed','延迟自动放行：第二次未知超过 2 小时，同服务模型已有近期成功请求，未核对是否计费',
      ${new Date(now - 3 * 60 * 60_000)})`;
  await tx`INSERT INTO receipt_attempts(receipt_id,attempt,service,model,status,error,started_at)
    VALUES(${id},${attempts},'llm',${model},'unknown','response lost',${updatedAt})`;
  return { id, articleId, model, updatedAt };
}

test('recovery assessment waits at the exact first cooldown boundary and never mutates receipts or articles', async () => {
  await assessment(async (tx, now) => {
    const fixture = await assessmentUnknown(tx, now, { ageMinutes: 30 });
    const before = await tx`SELECT status,attempts,error,updated_at FROM receipts WHERE id=${fixture.id}`;
    const cooling = await receiptRecoveryStatus(now, tx);
    assert.equal(cooling.pending, 1);
    assert.equal(cooling.linkedFailed, 1);
    assert.equal(cooling.unrelatedFailed, 0);
    assert.equal(cooling.waitingCooldown, 1);
    assert.equal(cooling.eligible, 0);
    assert.equal(cooling.controlled, true);
    assert.equal(cooling.nextEligibleAt, new Date(now + 1).toISOString());
    const ready = await receiptRecoveryStatus(now + 1, tx);
    assert.equal(ready.eligible, 1);
    assert.equal(ready.cooling, 0);
    assert.equal(ready.nextEligibleAt, new Date(now + 1).toISOString());
    assert.deepEqual(await tx`SELECT status,attempts,error,updated_at FROM receipts WHERE id=${fixture.id}`, before);
    const [article] = await tx`SELECT processing_state,processing_error FROM articles WHERE id=${fixture.articleId}`;
    assert.deepEqual(article, { processing_state: 'failed', processing_error: `receipt ${fixture.id} outcome unknown` });
    assert.equal((await tx`SELECT id FROM audit_log WHERE subject=${`receipt:${fixture.id}`}`).length, 0);
    for (const value of Object.values(ready)) assert.ok(value === null || ['number', 'boolean', 'string'].includes(typeof value));
    assert.ok(!JSON.stringify(ready).includes(fixture.model), 'aggregate view never exposes model or subject details');
  });
});

test('recovery assessment covers old current failures and requires same-model healthy traffic after the delayed cooldown', async () => {
  await assessment(async (tx, now) => {
    const fixture = await assessmentUnknown(tx, now, { ageMinutes: 120, delayed: true });
    const boundary = await receiptRecoveryStatus(now, tx);
    assert.equal(boundary.pending, 1, 'current failed articles remain relevant beyond the one-hour attempt window');
    assert.equal(boundary.recentUnknown, 0);
    assert.equal(boundary.linkedWaitingCooldown, 1);
    assert.equal(boundary.controlled, true);
    assert.equal(boundary.nextEligibleAt, new Date(now + 1).toISOString());
    const needsHealth = await receiptRecoveryStatus(now + 1, tx);
    assert.equal(needsHealth.awaitingHealthyModel, 1);
    assert.equal(needsHealth.manual, 1);
    assert.equal(needsHealth.controlled, false);
    assert.equal(needsHealth.nextEligibleAt, null);
    const other = await assessmentUnknown(tx, now, { article: false, model: `${fixture.model}-other` });
    await tx`UPDATE receipts SET status='received' WHERE id=${other.id}`;
    await tx`UPDATE receipt_attempts SET status='received',finished_at=${new Date(now)} WHERE receipt_id=${other.id}`;
    assert.equal((await receiptRecoveryStatus(now + 1, tx)).awaitingHealthyModel, 1, 'other model success is insufficient');
    await tx`UPDATE receipts SET model=${fixture.model} WHERE id=${other.id}`;
    await tx`UPDATE receipt_attempts SET model=${fixture.model} WHERE receipt_id=${other.id}`;
    const ready = await receiptRecoveryStatus(now + 1, tx);
    assert.equal(ready.linkedEligible, 1);
    assert.equal(ready.eligible, 1);
    assert.equal(ready.controlled, true);
  });
});

test('recovery assessment cannot explain away unrelated failures, obsolete revisions or exhausted requests', async () => {
  await assessment(async (tx, now) => {
    const mismatch = await assessmentUnknown(tx, now, { ageMinutes: 121, delayed: true, articleRevision: 2 });
    await assessmentUnknown(tx, now, { ageMinutes: 121, exhausted: true });
    await assessmentUnknown(tx, now, { ageMinutes: 121, delayed: true, purpose: 'report_daily' });
    const unrelated = await assessmentUnknown(tx, now);
    await tx`UPDATE articles SET processing_error='permanent refusal' WHERE id=${unrelated.articleId}`;
    const result = await receiptRecoveryStatus(now, tx);
    assert.equal(result.revisionMismatch, 1);
    assert.equal(result.retryExhausted, 1);
    assert.equal(result.unsupported, 1);
    assert.equal(result.linkedFailed, 1);
    assert.equal(result.unrelatedFailed, 3, 'only the exact current supported article failure is linked');
    assert.equal(result.manual, 3);
    assert.equal(result.controlled, false);
    assert.equal((await tx`SELECT processing_state FROM articles WHERE id=${mismatch.articleId}`)[0]!.processing_state, 'failed');
  });
});

test('recent released attempts are separated from current unknowns and generic failures', async () => {
  await assessment(async (tx, now) => {
    const historical = await assessmentUnknown(tx, now, { ageMinutes: 180, article: false });
    const settled = await assessmentUnknown(tx, now, { ageMinutes: 5, article: false });
    await tx`UPDATE receipts SET status='completed' WHERE id=${settled.id}`;
    await tx`UPDATE receipt_attempts SET status='failed',error='自动放行：结果未知超过 30 分钟，未核对是否计费'
      WHERE receipt_id=${settled.id}`;
    const recovered = await receiptRecoveryStatus(now, tx);
    assert.equal(recovered.totalUnknown, 1);
    assert.equal(recovered.pending, 0, 'old unlinked unknowns cannot explain a current alert');
    assert.equal(recovered.recentUnknown, 0);
    assert.equal(recovered.recentReleased, 1);
    assert.equal(recovered.recentFailed, 1);
    assert.equal(recovered.recentUnmanagedFailed, 0);
    assert.equal(recovered.controlled, true);
    await tx`UPDATE receipt_attempts SET error='model returned invalid JSON' WHERE receipt_id=${settled.id}`;
    const generic = await receiptRecoveryStatus(now, tx);
    assert.equal(generic.recentReleased, 0);
    assert.equal(generic.recentUnmanagedFailed, 1);
    assert.equal(generic.controlled, false, 'even a settled receipt cannot erase a generic recent failure');
    await tx`UPDATE receipt_attempts SET origin='imported' WHERE receipt_id=${settled.id}`;
    assert.equal((await receiptRecoveryStatus(now, tx)).recentFailed, 0, 'imported traffic is outside the live watchdog window');
    await tx`UPDATE receipt_attempts SET started_at=${new Date(now - 60 * 60_000)} WHERE receipt_id=${historical.id}`;
    assert.equal((await receiptRecoveryStatus(now, tx)).recentUnknown, 0, 'the one-hour boundary is strict');
  });
});

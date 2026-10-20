// Container-side receipt broker. The host executes Codex only after receiving "claimed".
// JSON lines on stdin/stdout avoid exposing a listener or passing credentials to the model.
import { createInterface } from "node:readline";
import { paidRequest, completeReceipt } from "@aihot/backend/providers/receipts";
import { closeDb, sql } from "@aihot/backend/db";
import { enqueue, ensureQueue, stopBoss } from "@aihot/backend/jobs/queue";
import { autoReleaseUnknownReceipts, receiptRecoveryStatus } from "@aihot/backend/admin/runs";
import { sweepUnprocessed } from "@aihot/backend/jobs/content";

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })[Symbol.asyncIterator]();
const send = (v: unknown) => process.stdout.write(JSON.stringify(v) + "\n");
async function read() {
  const next = await input.next();
  if (next.done || next.value.length > 2_100_000) throw new Error("repair broker input unavailable");
  return JSON.parse(next.value);
}
try {
  if (process.env.FILMTECH_REPAIR_ENABLED !== "true") throw new Error("repair gate disabled");
  const req = await read();
  if (req.operation === "model") {
    if (!/^[a-zA-Z0-9_-]{8,100}$/.test(req.incidentId) || !/^[a-f0-9]{64}$/.test(req.inputHash)
      || !Number.isInteger(req.round) || req.round < 1 || req.round > 3) throw new Error("invalid repair identity");
    const result = await paidRequest({ service: "llm", model: "gpt-6.1-sol", purpose: "ops_repair",
      subject: `repair:${req.incidentId}`, identity: { incidentId: req.incidentId, round: req.round, inputHash: req.inputHash, reasoningEffort: "high", version: 1 },
      requestSummary: { incidentId: req.incidentId, round: req.round, reasoningEffort: "high" },
    }, async () => {
      send({ event: "claimed" });
      const result = await read();
      if (result.event !== "result" || typeof result.content !== "string" || result.content.length > 1_000_000) {
        throw new Error("repair model outcome unknown");
      }
      return { response: { content: result.content }, usage: result.usage ?? null };
    });
    send({ event: "recorded", ...result });
    // An unusable result remains received and cannot silently cause another paid call.
    const ack = await read();
    if (ack.event === "accepted") await completeReceipt(sql, result.receiptId);
    send({ event: "finished", receiptId: result.receiptId });
  } else if (req.operation === "recovery_status") {
    send({ event: "finished", result: await receiptRecoveryStatus() });
  } else if (req.operation === "action") {
    let result: unknown;
    if (req.type === "recover_receipts") result = await autoReleaseUnknownReceipts();
    else if (req.type === "sweep_content") result = await sweepUnprocessed();
    else if (req.type === "retry_source") {
      const [source] = await sql`SELECT id,last_error FROM sources WHERE id=${String(req.target)} AND enabled AND fail_count>=3`;
      if (!source || /\b(401|403|429)\b|captcha|challenge|unauthori[sz]ed/i.test(source.last_error ?? "")) throw new Error("source retry precondition failed");
      result = await enqueue("sources.fetch", { sourceId: source.id }, { singletonKey: source.id });
    } else if (req.type === "generate_report") {
      const [kind, key] = String(req.target).split(":");
      if (!['daily','weekly','monthly'].includes(kind!) || !/^(\d{4}-\d{2}(-\d{2})?|\d{4}-W\d{2})$/.test(key!)) throw new Error("invalid report target");
      const [due] = await sql`SELECT EXISTS(SELECT 1 FROM reports WHERE kind=${kind!} AND key=${key!}) AS present,
        EXISTS(SELECT 1 FROM receipts WHERE subject=${`report:${kind}:${key}`} AND status IN ('pending','unknown')) AS unresolved`;
      if (due!.present || due!.unresolved) throw new Error("report exists or has an unresolved request");
      const queue = `cron.reports.${kind}`;
      await ensureQueue(queue, { policy: "singleton", retryLimit: 1, expireInSeconds: 3600 });
      result = await enqueue(queue, {}, { singletonKey: `repair:${kind}:${key}` });
    } else throw new Error("unsupported repair action");
    send({ event: "finished", result });
  } else throw new Error("unsupported repair operation");
} catch (error) {
  send({ event: "error", kind: error instanceof Error ? error.constructor.name : "Error" });
  process.exitCode = 1;
} finally { await stopBoss(); await closeDb(); process.stdin.destroy(); }

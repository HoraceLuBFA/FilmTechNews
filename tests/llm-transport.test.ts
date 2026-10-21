import "./setup.ts";
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import { after, test } from "node:test";
import { z } from "zod";
import { config } from "@aihot/backend/config";
import { closeDb, sql } from "@aihot/backend/db";
import { chatJson } from "@aihot/backend/providers/llm";
import { BudgetExceededError, ProviderRejectedError, ReceiptUnknownError } from "@aihot/backend/providers/receipts";

// Exercise the backend's existing Undici version, rather than a transitive root dependency.
const { Agent, fetch: transportFetch, getGlobalDispatcher, setGlobalDispatcher } =
  createRequire(new URL("../packages/backend/package.json", import.meta.url))("undici") as typeof import("undici");
const previousGate = config.modelCallsEnabled;
const previousTimeout = config.llmTimeoutMs;
const previousEnv = Object.fromEntries(["LLM_BASE_URL", "LLM_API_KEY", "LLM_MODEL"].map((key) => [key, process.env[key]]));
config.modelCallsEnabled = true;
config.llmTimeoutMs = 0;
process.env.LLM_API_KEY = "transport-test-key";
process.env.LLM_MODEL = "transport-test-model";
after(async () => {
  config.modelCallsEnabled = previousGate;
  config.llmTimeoutMs = previousTimeout;
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await sql`DELETE FROM settings WHERE key='provider.admission:llm:transport-test-model'`;
  await closeDb();
});

const response = JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] });
const unique = () => `transport-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const ask = (subject: string, timeoutMs = 3_500) => chatJson({ model: "default", purpose: "transport_test", subject,
  promptVersion: "v1", system: "s", user: subject, schema: z.object({ ok: z.boolean() }), timeoutMs });

async function provider(phase: "headers" | "body" | "socket", delay = 1_500) {
  let hits = 0;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      hits++;
      if (phase !== "headers") {
        res.writeHead(200, { "content-type": "application/json" });
        res.write(response.slice(0, 10));
      }
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (phase === "socket") res.destroy();
        else res.end(phase === "body" ? response.slice(10) : response);
      }, delay);
      timers.add(timer);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const agent = new Agent({ headersTimeout: 10, bodyTimeout: 10 });
  const seen: Array<{ headersTimeout?: number | null; bodyTimeout?: number | null }> = [];
  const dispatcher = agent.compose((dispatch) => (options, handler) => {
    seen.push({ headersTimeout: options.headersTimeout, bodyTimeout: options.bodyTimeout });
    return dispatch(options, handler);
  });
  const previousDispatcher = getGlobalDispatcher();
  setGlobalDispatcher(dispatcher);
  process.env.LLM_BASE_URL = `${url}/v1`;
  return { url, agent, dispatcher, seen, hits: () => hits, close: async () => {
    setGlobalDispatcher(previousDispatcher);
    for (const timer of timers) clearTimeout(timer);
    server.closeAllConnections();
    await agent.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  } };
}

for (const phase of ["headers", "body"] as const) {
  test(`the model request survives an earlier Undici ${phase} timeout and reuses its one receipt`, async () => {
    const p = await provider(phase);
    try {
      await assert.rejects(async () => {
        const result = await transportFetch(p.url, { dispatcher: p.agent, signal: AbortSignal.timeout(3_500) });
        await result.text();
      }, (error: unknown) => {
        assert.equal((error as { cause?: { code?: string } }).cause?.code,
          phase === "headers" ? "UND_ERR_HEADERS_TIMEOUT" : "UND_ERR_BODY_TIMEOUT");
        return true;
      });
      const subject = unique();
      const result = await ask(subject);
      assert.deepEqual(result.data, { ok: true });
      assert.equal(result.reused, false);
      assert.equal((await ask(subject)).reused, true);
      assert.equal(p.hits(), 2, "one direct reproduction plus one paidRequest; reuse sends nothing");
      assert.equal(getGlobalDispatcher(), p.dispatcher, "only this call's dispatch options changed");
      assert.deepEqual(p.seen, [{ headersTimeout: 0, bodyTimeout: 0 }]);
      const [receipt] = await sql`SELECT status, attempts FROM receipts WHERE id = ${result.receiptId}`;
      assert.deepEqual(receipt, { status: "received", attempts: 1 });
      const attempts = await sql`SELECT status FROM receipt_attempts WHERE receipt_id = ${result.receiptId}`;
      assert.deepEqual([...attempts], [{ status: "received" }]);
    } finally { await p.close(); }
  });

  test(`the configured total deadline still makes a slow ${phase} response unknown without an immediate repeat`, async () => {
    const p = await provider(phase);
    const subject = unique();
    try {
      const started = Date.now();
      await assert.rejects(ask(subject, 80), (error: unknown) => {
        assert.match(String(error), /TimeoutError|AbortError/);
        return true;
      });
      assert.ok(Date.now() - started < 1_000, "the original 80ms request deadline still applies");
      await assert.rejects(ask(subject, 80), ReceiptUnknownError);
      assert.equal(p.hits(), 1);
      const [receipt] = await sql`SELECT id, status, attempts FROM receipts WHERE subject = ${subject}`;
      assert.equal(receipt!.status, "unknown");
      assert.equal(receipt!.attempts, 1);
      assert.deepEqual([...(await sql`SELECT status FROM receipt_attempts WHERE receipt_id = ${receipt!.id}`)], [{ status: "unknown" }]);
    } finally { await p.close(); }
  });
}

test("the configured LLM timeout still takes precedence over a shorter call deadline", async () => {
  const p = await provider("headers", 150);
  config.llmTimeoutMs = 1_000;
  try {
    const result = await ask(unique(), 80);
    assert.deepEqual(result.data, { ok: true });
    assert.equal(p.hits(), 1);
  } finally {
    config.llmTimeoutMs = 0;
    await p.close();
  }
});

test("a response socket loss preserves its fixed transport code and stays unknown", async () => {
  const p = await provider("socket", 30);
  const subject = unique();
  try {
    await assert.rejects(ask(subject), /UND_ERR_SOCKET/);
    const [receipt] = await sql`SELECT status, error FROM receipts WHERE subject = ${subject}`;
    assert.equal(receipt!.status, "unknown");
    assert.match(receipt!.error, /\[UND_ERR_SOCKET\]$/);
    assert.equal(receipt!.error.includes("127.0.0.1"), false);
    await assert.rejects(ask(subject), ReceiptUnknownError);
    assert.equal(p.hits(), 1);
  } finally { await p.close(); }
});

test("a refused connection keeps the existing safe rejection classification", async () => {
  const p = await provider("headers", 0);
  await p.close();
  const subject = unique();
  await assert.rejects(ask(subject), ProviderRejectedError);
  const [receipt] = await sql`SELECT status, attempts FROM receipts WHERE subject = ${subject}`;
  assert.deepEqual(receipt, { status: "failed", attempts: 1 });
});

test("the budget valve refuses the request before the transport and receipt attempt", async () => {
  const p = await provider("headers", 0);
  const subject = unique();
  const [budget] = await sql`SELECT per_minute FROM budgets WHERE service = 'llm'`;
  try {
    await sql`UPDATE budgets SET per_minute = 0 WHERE service = 'llm'`;
    await assert.rejects(ask(subject), BudgetExceededError);
    assert.equal(p.hits(), 0);
    assert.deepEqual(p.seen, []);
    assert.equal((await sql`SELECT id FROM receipts WHERE subject = ${subject}`).length, 0);
  } finally {
    await sql`UPDATE budgets SET per_minute = ${budget!.per_minute} WHERE service = 'llm'`;
    await p.close();
  }
});

test("an explicit unsent bridge deferral persists only fixed metadata and resumes the same receipt after expiry", async () => {
  let hits = 0, deferred = true;
  const server = http.createServer((req, res) => {
    req.resume(); req.on("end", () => {
      hits++;
      if (deferred) {
        res.writeHead(429, { "x-provider-outcome": "deferred", "retry-after": "60" });
        res.end(JSON.stringify({ code: "provider_admission", error: "raw-provider-detail-must-not-be-stored" }));
      } else res.end(response);
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  process.env.LLM_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  const subject = unique(), key = "provider.admission:llm:transport-test-model";
  try {
    await assert.rejects(ask(subject), BudgetExceededError);
    const [receipt] = await sql`SELECT id,status,error,attempts FROM receipts WHERE subject=${subject}`;
    assert.equal(receipt!.status, "failed");
    assert.equal(receipt!.error, "upstream admission deferred");
    const [state] = await sql`SELECT value FROM settings WHERE key=${key}`;
    assert.deepEqual(Object.keys(state!.value), ["retryAt"]);
    assert.ok(Date.parse(state!.value.retryAt) > Date.now());
    await assert.rejects(ask(subject), BudgetExceededError);
    const fresh = unique();
    await assert.rejects(ask(fresh), BudgetExceededError);
    assert.equal((await sql`SELECT id FROM receipts WHERE subject=${fresh}`).length, 0);
    assert.equal(hits, 1);
    await sql`UPDATE settings SET value='{"retryAt":"2000-01-01T00:00:00Z"}' WHERE key=${key}`;
    deferred = false;
    const result = await ask(subject);
    assert.equal(result.receiptId, receipt!.id);
    assert.deepEqual(result.data, { ok: true });
    assert.equal(hits, 2);
    assert.deepEqual((await sql`SELECT status FROM receipt_attempts WHERE receipt_id=${receipt!.id} ORDER BY attempt`).map(r => r.status), ["failed", "received"]);
  } finally {
    await sql`DELETE FROM settings WHERE key=${key}`;
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

for (const variant of ["unknown", "invalid-delay", "invalid-code"] as const) {
  test(`admission response ${variant} never grants a retry or shared cooldown`, async () => {
    const server = http.createServer((req, res) => {
      req.resume(); req.on("end", () => {
        res.writeHead(429, { "x-provider-outcome": variant === "unknown" ? "unknown" : "deferred",
          "retry-after": variant === "invalid-delay" ? "invalid" : "60" });
        res.end(JSON.stringify({ code: variant === "invalid-code" ? "wrong" : "provider_admission" }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    process.env.LLM_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const subject = unique();
    try {
      await assert.rejects(ask(subject), /unknown|requires review/);
      assert.equal((await sql`SELECT status FROM receipts WHERE subject=${subject}`)[0]!.status, "unknown");
      assert.equal((await sql`SELECT key FROM settings WHERE key='provider.admission:llm:transport-test-model'`).length, 0);
      await assert.rejects(ask(subject), ReceiptUnknownError);
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });
}

import "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";

const dir = await mkdtemp(path.join(tmpdir(), "filmtech-image-health-"));
process.env.AIHOT_DATA_DIR = dir;
process.env.ALLOW_PRIVATE_NETWORK_FETCH = "true";
process.env.MODEL_CALLS_ENABLED = "false";
const { sql, closeDb } = await import("@aihot/backend/db");
const { validateLeadImage, verifiedLeadImage, imageHealth, imageHash, retryPendingImages, imageHealthOverview } = await import("@aihot/backend/media/health");
const { stopBoss } = await import("@aihot/backend/jobs/queue");
const good = await sharp({ create: { width: 1000, height: 600, channels: 3, background: "#176b75" } }).png().toBuffer();
const tiny = await sharp({ create: { width: 72, height: 72, channels: 3, background: "#176b75" } }).png().toBuffer();
const hits = new Map<string, number>();
const server = createServer((req, res) => {
  const url = req.url!; hits.set(url, (hits.get(url) ?? 0) + 1);
  if (url.includes("denied")) { res.writeHead(403); return res.end(); }
  if (url.includes("transient")) { res.writeHead(503); return res.end(); }
  if (url.includes("html")) { res.writeHead(200, { "content-type": "text/html" }); return res.end("<html>Challenge</html>"); }
  res.writeHead(200, { "content-type": "image/png" });
  res.end(url.includes("tiny") ? tiny : good);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
after(async () => {
  await stopBoss(); await closeDb();
  server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

test("actual dimensions reject a tiny unknown-size candidate and a verified later photograph is displayed", async () => {
  const small = `${base}/tiny`, valid = `${base}/photo`;
  assert.equal((await verifiedLeadImage([{ kind: "image", url: valid }])).image, null);
  assert.equal((await validateLeadImage(small, null))?.state, "rejected");
  assert.equal((await validateLeadImage(valid, null))?.state, "ready");
  const result = await verifiedLeadImage([{ kind: "image", url: small }, { kind: "image", url: valid }]);
  assert.equal(result.image?.url, valid);
  assert.deepEqual([result.image?.width, result.image?.height], [1000, 600]);
  assert.equal(result.needsPrepare, false);
  await validateLeadImage(small, null);
  assert.equal(hits.get("/tiny"), 1);
});

test("403 and HTML challenge results are durable, hidden and never automatically retried", async () => {
  for (const path of ["/denied", "/html"]) {
    const url = base + path;
    const row = await validateLeadImage(url, null);
    assert.equal(row?.state, "unavailable"); assert.equal(row?.next_retry_at, null);
    assert.equal((await verifiedLeadImage([{ kind: "image", url }])).image, null);
    await validateLeadImage(url, null);
    assert.equal(hits.get(path), 1);
  }
  assert.equal((await imageHealth(base + "/denied"))?.error_code, "http-403");
  assert.equal((await imageHealth(base + "/html"))?.error_code, "not-image");
});

test("transient failures stop after three attempts and recovery ticks enqueue due assets only", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const url = `${base}/transient`;
  let result = await validateLeadImage(url, null);
  assert.equal(result?.attempts, 1); assert.ok(result?.next_retry_at);
  assert.equal((await retryPendingImages()).scheduled, 0);
  await sql`UPDATE image_health SET next_retry_at = now() - interval '1 second' WHERE url_hash = ${imageHash(url)}`;
  assert.equal((await retryPendingImages()).scheduled, 1);
  assert.equal((await retryPendingImages()).scheduled, 0);
  for (let attempt = 2; attempt <= 3; attempt++) {
    t.mock.timers.tick(601_000);
    await sql`UPDATE image_health SET next_retry_at = now() - interval '1 second' WHERE url_hash = ${imageHash(url)}`;
    result = await validateLeadImage(url, null);
    assert.equal(result?.attempts, attempt);
  }
  assert.equal(result?.next_retry_at, null);
  await validateLeadImage(url, null); assert.equal(hits.get("/transient"), 3);
});

test("concurrent validators use a single original and the admin overview retains failure reasons", async () => {
  const url = `${base}/concurrent`;
  await Promise.all([validateLeadImage(url, null), validateLeadImage(url, null)]);
  assert.equal(hits.get("/concurrent"), 1);
  assert.equal((await imageHealth(url))?.state, "ready");
  const overview = await imageHealthOverview();
  assert.ok(overview.counts.ready >= 2);
  assert.ok(overview.sources.some((row) => row.error_code === "http-403"));
});

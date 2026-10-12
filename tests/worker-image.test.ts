import "./setup.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";

const dir = await mkdtemp(path.join(tmpdir(), "filmtech-worker-image-"));
process.env.AIHOT_DATA_DIR = dir;
process.env.ALLOW_PRIVATE_NETWORK_FETCH = "true";
process.env.IMG_PROXY_WORKER_FETCH = "true";
process.env.MODEL_CALLS_ENABLED = "false";
const { getBoss, stopBoss, QUEUES } = await import("@aihot/backend/jobs/queue");
const { registerNotifyJobs } = await import("@aihot/backend/jobs/notify");
const { sql, closeDb } = await import("@aihot/backend/db");
const { proxiedImage } = await import("@aihot/backend/media/imgproxy");
const { registerMedia } = await import("../apps/api/src/routes/media.ts");
const { default: Fastify } = await import("fastify");
const app = Fastify();
registerMedia(app);
const png = await sharp({ create: { width: 1000, height: 600, channels: 3, background: "#176b75" } }).png().toBuffer();
let hits = 0;
const server = createServer((_req, res) => {
  hits++;
  res.writeHead(200, { "content-type": "image/png" });
  res.end(png);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/photo.png`;
after(async () => {
  await app.close();
  await stopBoss();
  await closeDb();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

test("invalid image signatures cannot enqueue worker downloads", async () => {
  const result = await app.inject(`/api/img-proxy?u=${encodeURIComponent(url)}&mode=image-720&exp=9999999999&sig=invalid`);
  assert.equal(result.statusCode, 403);
  assert.equal(hits, 0);
});

test("a cold signed image waits for a worker job, coalesces readers and then serves shared cache", async () => {
  const signed = proxiedImage(url, "image-720")!;
  // No handler yet: the API must enqueue instead of making the external request itself.
  const readers = Promise.all(Array.from({ length: 3 }, () => app.inject(signed)));
  let queued = 0;
  for (let attempt = 0; attempt < 40; attempt++) {
    const [row] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pgboss.job WHERE name = ${QUEUES.fetchImage} AND data->>'url' = ${url}`;
    queued = row!.n;
    if (queued) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(queued, 1);
  assert.equal(hits, 0);
  await registerNotifyJobs(await getBoss());
  for (const result of await readers) {
    assert.equal(result.statusCode, 200);
    assert.equal(result.headers["content-type"], "image/webp");
    assert.equal((await sharp(result.rawPayload).metadata()).width, 720);
  }
  assert.equal(hits, 1);
  assert.equal((await app.inject(signed)).statusCode, 200);
  assert.equal(hits, 1);
  const [row] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pgboss.job WHERE name = ${QUEUES.fetchImage} AND data->>'url' = ${url}`;
  assert.equal(row!.n, 1);
});

// The API can read shared image files without needing access to the worker's egress proxy.
import { createHash } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { enqueue, QUEUES } from "../jobs/queue.ts";
import { cachedImage } from "./images.ts";

const inflight = new Map<string, Promise<{ body: Buffer; type: string }>>();

/** Called only after the public proxy has checked the URL, mode and signature. */
export function workerImage(url: string, mode: string): Promise<{ body: Buffer; type: string }> {
  const key = createHash("sha256").update(`${mode}|${url}`).digest("hex");
  let job = inflight.get(key);
  if (!job) {
    job = load(url, mode, key).finally(() => inflight.delete(key));
    inflight.set(key, job);
  }
  return job;
}

async function load(url: string, mode: string, key: string): Promise<{ body: Buffer; type: string }> {
  const cached = await cachedImage(url, mode);
  if (cached) return cached;
  // Coalesce across API replicas and limit failed sources to one attempt per minute per rendition.
  await enqueue(QUEUES.fetchImage, { url, mode }, { singletonKey: `image:${key}`, singletonSeconds: 60 });
  const deadline = Date.now() + 25_000;
  do {
    await setTimeout(250);
    const image = await cachedImage(url, mode);
    if (image) return image;
  } while (Date.now() < deadline);
  throw new Error("Worker image unavailable");
}

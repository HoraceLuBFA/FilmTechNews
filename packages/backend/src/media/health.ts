// Only downloaded, suitable and fully cached source illustrations reach the summary projection.
import { createHash } from "node:crypto";
import sharp from "sharp";
import { sql } from "../db.ts";
import type { MediaItem } from "../content/materials.ts";
import { suitableImageDimensions } from "../content/images.ts";
import { enqueue, QUEUES } from "../jobs/queue.ts";
import { hasCachedImage, ImageFetchError, produceImage } from "./images.ts";

export const LEAD_MODES = ["image-720", "image-1200", "image-1600", "full"] as const;
export const imageHash = (url: string) => createHash("sha256").update(url).digest("hex");

export interface ImageHealth {
  url_hash: string;
  url: string;
  source_id: string | null;
  state: "pending" | "ready" | "unavailable" | "rejected";
  width: number | null;
  height: number | null;
  error_code: string | null;
  attempts: number;
  checked_at: Date | null;
  last_success_at: Date | null;
  next_retry_at: Date | null;
  checking_until: Date | null;
}

export async function imageHealth(url: string): Promise<ImageHealth | null> {
  const [row] = await sql<ImageHealth[]>`SELECT * FROM image_health WHERE url_hash = ${imageHash(url)}`;
  return row ?? null;
}

export async function rejectPageImage(url: string, sourceId: string): Promise<void> {
  await sql`INSERT INTO image_health (url_hash, url, source_id, state, error_code, checked_at)
    VALUES (${imageHash(url)}, ${url}, ${sourceId}, 'rejected', 'excluded-page-image', now())
    ON CONFLICT (url_hash) DO UPDATE SET state = 'rejected', error_code = 'excluded-page-image', checked_at = now(),
      checking_until = NULL, next_retry_at = NULL`;
}

async function fullyCached(url: string): Promise<boolean> {
  return (await Promise.all(LEAD_MODES.map((mode) => hasCachedImage(url, mode)))).every(Boolean);
}

export async function verifiedLeadImage(candidates: MediaItem[]): Promise<{ image: MediaItem | null; needsPrepare: boolean }> {
  if (!candidates.length) return { image: null, needsPrepare: false };
  const rows = await sql<ImageHealth[]>`SELECT * FROM image_health WHERE url_hash = ANY(${candidates.map((c) => imageHash(c.url))})`;
  const byHash = new Map(rows.map((r) => [r.url_hash, r]));
  let needsPrepare = false;
  for (const candidate of candidates) {
    const row = byHash.get(imageHash(candidate.url));
    if (!row) { needsPrepare = true; continue; }
    if (row.state !== "ready" || !row.width || !row.height || !suitableImageDimensions(row.width, row.height)) continue;
    if (!await fullyCached(candidate.url)) { needsPrepare = true; continue; }
    return { image: { ...candidate, width: row.width, height: row.height }, needsPrepare };
  }
  return { image: null, needsPrepare };
}

function failure(error: unknown): { code: string; retryable: boolean; delay: number; rejected?: boolean } {
  if (error instanceof ImageFetchError) {
    if (error.status) {
      const retryable = error.status === 429 || error.status >= 500;
      return { code: `http-${error.status}`, retryable, delay: Math.max(error.status === 429 ? 900_000 : 120_000, (error.retryAfterSeconds ?? 0) * 1000) };
    }
    return { code: error.code, retryable: false, delay: 0 };
  }
  const message = String(error);
  if (/Timeout|AbortError/.test(message)) return { code: "timeout", retryable: true, delay: 120_000 };
  if (/fetch failed|ECONN|ETIMEDOUT|EAI_AGAIN/.test(message)) return { code: "network", retryable: true, delay: 120_000 };
  if (/Blocked|private address|protocol|host/.test(message)) return { code: "blocked-url", retryable: false, delay: 0 };
  if (/Response too large/.test(message)) return { code: "too-large", retryable: false, delay: 0 };
  return { code: "invalid-image", retryable: false, delay: 0 };
}

/** Cross-process lease prevents prewarming and a reader repair from downloading the same asset twice. */
export async function validateLeadImage(url: string, sourceId: string | null, force = false): Promise<ImageHealth | null> {
  const prior = await imageHealth(url);
  const now = new Date();
  if (prior?.checking_until && prior.checking_until > now) return prior;
  if (!force) {
    if (prior?.state === "ready" && await fullyCached(url)) return prior;
    if (prior?.state === "rejected") return prior;
    if (prior?.state === "unavailable" && (!prior.next_retry_at || prior.next_retry_at > now)) return prior;
  }
  const lease = new Date(now.getTime() + 90_000);
  const [claimed] = await sql<ImageHealth[]>`
    INSERT INTO image_health (url_hash, url, source_id, state, checking_until, next_retry_at)
    VALUES (${imageHash(url)}, ${url}, ${sourceId}, 'pending', ${lease}, ${lease})
    ON CONFLICT (url_hash) DO UPDATE SET state = 'pending', source_id = coalesce(EXCLUDED.source_id, image_health.source_id),
      checking_until = EXCLUDED.checking_until, next_retry_at = EXCLUDED.next_retry_at
    WHERE image_health.checking_until IS NULL OR image_health.checking_until <= ${now}
    RETURNING *`;
  if (!claimed) return imageHealth(url);
  try {
    const full = await produceImage(url, "full");
    const meta = await sharp(full.body).metadata();
    const width = meta.width ?? 0, height = meta.pageHeight ?? meta.height ?? 0;
    if (!width || !height) throw new ImageFetchError("invalid-image");
    if (!suitableImageDimensions(width, height)) {
      await sql`UPDATE image_health SET state = 'rejected', width = ${width}, height = ${height}, error_code = 'unsuitable-dimensions',
        checked_at = now(), next_retry_at = NULL, checking_until = NULL WHERE url_hash = ${claimed.url_hash} AND checking_until = ${lease}`;
    } else {
      for (const mode of LEAD_MODES) await produceImage(url, mode);
      await sql`UPDATE image_health SET state = 'ready', width = ${width}, height = ${height}, error_code = NULL, attempts = 0,
        checked_at = now(), last_success_at = now(), next_retry_at = NULL, checking_until = NULL WHERE url_hash = ${claimed.url_hash} AND checking_until = ${lease}`;
    }
  } catch (error) {
    const problem = failure(error), attempts = claimed.attempts + 1;
    const retry = problem.retryable && attempts < 3
      ? new Date(Date.now() + Math.max(problem.delay, attempts === 1 ? 120_000 : 600_000)) : null;
    await sql`UPDATE image_health SET state = 'unavailable', error_code = ${problem.code}, attempts = ${attempts},
      checked_at = now(), next_retry_at = ${retry}, checking_until = NULL WHERE url_hash = ${claimed.url_hash} AND checking_until = ${lease}`;
  }
  return imageHealth(url);
}

/** Ten assets per recovery tick; permanent denials and exhausted retries never enter this set. */
export async function retryPendingImages(): Promise<{ scheduled: number }> {
  const rows = await sql<ImageHealth[]>`
    SELECT h.* FROM image_health h LEFT JOIN sources s ON s.id = h.source_id
    WHERE h.state IN ('pending', 'unavailable') AND h.next_retry_at <= now() AND h.attempts < 3
      AND (h.checking_until IS NULL OR h.checking_until <= now())
      AND (h.source_id IS NULL OR s.participation_mode = 'editorial')
    ORDER BY h.next_retry_at LIMIT 10`;
  let scheduled = 0;
  for (const row of rows) {
    if (await enqueue(QUEUES.fetchImage, { url: row.url, mode: "full", validateLead: true, sourceId: row.source_id },
      { singletonKey: `validate:${row.url_hash}`, singletonSeconds: 600 })) scheduled++;
  }
  return { scheduled };
}

export async function imageHealthOverview() {
  const [counts, sources] = await Promise.all([
    sql<{ state: string; n: number }[]>`SELECT state, count(*)::int AS n FROM image_health GROUP BY state`,
    sql`SELECT coalesce(s.name, '其他') AS source, h.state, h.error_code, count(*)::int AS n,
      max(h.checked_at) AS checked_at, max(h.last_success_at) AS last_success_at, min(h.next_retry_at) AS next_retry_at
      FROM image_health h LEFT JOIN sources s ON s.id = h.source_id
      WHERE h.state <> 'ready' GROUP BY s.name, h.state, h.error_code ORDER BY n DESC LIMIT 40`,
  ]);
  return { counts: Object.fromEntries(counts.map((r) => [r.state, r.n])), sources };
}

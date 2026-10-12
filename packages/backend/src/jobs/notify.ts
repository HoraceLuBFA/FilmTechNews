// Content pushes: selected items after their release gate, and the images they need prepared first.
import type { PgBoss } from "pg-boss";
import { pushSelected } from "../notify/selected.ts";
import { prepareArticleMedia, warmShareImage } from "../media/prepare.ts";
import { produceImage } from "../media/images.ts";
import { validateLeadImage } from "../media/health.ts";
import { enqueue, ensureQueue, QUEUES } from "./queue.ts";

const MAX_RETRIES = 6;

export async function registerNotifyJobs(boss: PgBoss) {
  await ensureQueue(QUEUES.notifySelected);
  await boss.work<{ articleId: string; attempt?: number }>(QUEUES.notifySelected, { localConcurrency: 1, pollingIntervalSeconds: 5 }, async ([job]) => {
    if (!job) return;
    // The push makes chat apps unfurl the link: have its share image ready (first attempt only).
    if (!job.data.attempt) await warmShareImage(job.data.articleId);
    const outcome = await pushSelected(job.data.articleId);
    const attempt = job.data.attempt ?? 0;
    if (outcome.status === "retry" && attempt < MAX_RETRIES) {
      await enqueue(QUEUES.notifySelected, { articleId: job.data.articleId, attempt: attempt + 1 }, { startAfter: outcome.after });
    }
    return outcome;
  });

  await ensureQueue(QUEUES.prepareMedia);
  await boss.work<{ articleId: string }>(QUEUES.prepareMedia, { localConcurrency: 1, pollingIntervalSeconds: 5 }, async ([job]) => {
    if (!job) return;
    return prepareArticleMedia(job.data.articleId);
  });

  // Reader requests must not wait behind a backlog of article prewarming jobs.
  await ensureQueue(QUEUES.fetchImage);
  await boss.work<{ url: string; mode: string; validateLead?: boolean; sourceId?: string | null }>(QUEUES.fetchImage, { localConcurrency: 2, pollingIntervalSeconds: 1 }, async ([job]) => {
    if (!job) return;
    if (job.data.validateLead) {
      const health = await validateLeadImage(job.data.url, job.data.sourceId ?? null);
      return { state: health?.state, error: health?.error_code, retryAt: health?.next_retry_at };
    }
    const image = await produceImage(job.data.url, job.data.mode);
    return { bytes: image.body.length, type: image.type };
  });
}

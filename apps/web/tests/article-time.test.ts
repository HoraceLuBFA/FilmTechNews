import assert from "node:assert/strict";
import { test } from "node:test";
import { articleTime } from "../app/lib/article-time.ts";

test("source publication time remains the same when event and collection times differ", () => {
  const publishedAt = "2026-10-12T15:04:33.000Z";
  for (const timelineAt of ["2026-10-12T12:42:22.865Z", "2026-10-12T16:04:24.645Z"]) {
    assert.deepEqual(articleTime({ publishedAt, timelineAt }), { at: publishedAt, label: "原文发布" });
  }
});

test("unknown publication dates are explicitly labelled as collection times in feeds and details", () => {
  const discoveredAt = "2026-10-12T16:04:24.645Z";
  const feed = articleTime({ publishedAt: null, timelineAt: discoveredAt });
  const detail = articleTime({ publishedAt: null, timelineAt: "2025-12-31T16:30:00.000Z", discoveredAt });
  assert.deepEqual(feed, { at: discoveredAt, label: "本站收录" });
  assert.deepEqual(detail, feed);
});

test("historical source dates take precedence over later discovery", () => {
  const publishedAt = "2025-12-31T16:30:00.000Z";
  assert.deepEqual(articleTime({ publishedAt, timelineAt: publishedAt, discoveredAt: "2026-10-12T16:04:24.645Z" }), { at: publishedAt, label: "原文发布" });
});

/** A source publication time stays distinct from the site's reading order. */
export function articleTime(item: { publishedAt: string | null; timelineAt: string; discoveredAt?: string }) {
  return item.publishedAt
    ? { at: item.publishedAt, label: "原文发布" }
    : { at: item.discoveredAt ?? item.timelineAt, label: "本站收录" };
}

// One reading of the saved edition for the public API, feeds, Markdown and MCP.
import { PERIOD_REPORTS, type PeriodKind } from "@aihot/contracts/periods";
import { beijingDate } from "@aihot/contracts/time";
import { SITE } from "@aihot/industry/site";
import { sql } from "../db.ts";
import { itemUrl, siteUrl } from "./links.ts";
import { unavailableIds } from "./reports.ts";

interface SavedItem {
  itemId?: string | null;
  title: string;
  summary?: string | null;
  sourceName?: string;
  sourceUrl?: string;
  source?: { name?: string };
  links?: { original?: string };
}

interface SavedPeriod {
  key: string;
  revision: number;
  generated_at: Date;
  window_start: Date;
  window_end: Date;
  content: {
    title?: string;
    headline?: string;
    overview?: string;
    periodStart?: string;
    periodEnd?: string;
    themes?: Array<{ heading: string; summary?: string | null; storyRefs?: SavedItem[] }>;
  };
}

export async function readPeriods(kind: PeriodKind, limit: number, key?: string) {
  const rows = await sql<SavedPeriod[]>`
    SELECT key, revision, generated_at, window_start, window_end, content
    FROM reports WHERE kind = ${kind} ${key ? sql`AND key = ${key}` : sql``}
    ORDER BY key DESC LIMIT ${limit}`;
  const ids = rows.flatMap((r) => (r.content.themes ?? []).flatMap((s) => (s.storyRefs ?? []).flatMap((i) => i.itemId ? [i.itemId] : [])));
  const gone = await unavailableIds(ids);
  return rows.map((r) => {
    const c = r.content;
    const label = PERIOD_REPORTS[kind].label;
    const url = siteUrl(`/${kind}/${r.key}`);
    let redacted = false;
    const sections = (c.themes ?? []).flatMap((s) => {
      const saved = s.storyRefs ?? [];
      const visible = saved.filter((i) => !i.itemId || !gone.has(i.itemId));
      const complete = visible.length === saved.length;
      if (!complete) redacted = true;
      if (!complete && !visible.length) return [];
      return [{
        label: complete ? s.heading : label + "条目",
        summary: complete ? s.summary ?? null : null,
        items: visible.map((i) => ({
          title: i.title, summary: i.summary ?? "", source: { name: i.sourceName ?? i.source?.name ?? "" },
          links: { aihot: i.itemId ? itemUrl(i.itemId) : null, original: i.sourceUrl ?? i.links?.original ?? "" },
        })),
      }];
    });
    const fallback = `${SITE.name} ${label} · ${r.key}`;
    return {
      kind, key: r.key, title: redacted ? fallback : c.headline || c.title || fallback,
      periodStart: c.periodStart ?? beijingDate(r.window_start),
      periodEnd: c.periodEnd ?? beijingDate(r.window_end.getTime() - 1),
      windowStart: r.window_start.toISOString(), windowEnd: r.window_end.toISOString(),
      generatedAt: r.generated_at.toISOString(), revision: r.revision,
      overview: redacted ? null : c.overview ?? null, sections,
      links: { aihot: url }, attribution: { name: SITE.name, url },
    };
  });
}

export async function v1Periods(kind: PeriodKind, limit: number) {
  const reports = await readPeriods(kind, limit);
  const items = reports.map(({ sections, ...meta }) => ({
    ...meta, itemCount: sections.reduce((count, s) => count + s.items.length, 0),
  }));
  return { schemaVersion: 1, count: items.length, items };
}

export async function v1Period(kind: PeriodKind, key?: string) {
  const [report] = await readPeriods(kind, 1, key);
  return report ? { schemaVersion: 1, report } : null;
}

export function periodMarkdown(r: Awaited<ReturnType<typeof readPeriods>>[number]): string {
  const lines = [`# ${r.title}`, "", `${r.key} · ${r.periodStart} 至 ${r.periodEnd} · 第 ${r.revision} 版`, "", r.links.aihot];
  if (r.overview) lines.push("", r.overview);
  for (const s of r.sections) {
    lines.push("", `## ${s.label}`);
    if (s.summary) lines.push("", s.summary);
    for (const i of s.items) {
      lines.push("", `### ${i.title}`, "", i.summary);
      if (i.source.name) lines.push("", i.source.name);
      if (i.links.aihot) lines.push(i.links.aihot);
      if (i.links.original) lines.push(i.links.original);
    }
  }
  return lines.join("\n") + "\n";
}

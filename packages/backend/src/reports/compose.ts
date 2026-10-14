// Daily, weekly and monthly reports. Windows are Beijing calendar based and written into the report;
// missed schedule points are caught up; regeneration creates a revision. The editors' prompts are in
// the industry pack (industry/prompts/report-*.md), the sections follow its categories.
import { z } from "zod";
import { createHash } from "node:crypto";
import { SITE } from "@aihot/industry/site";
import { dailyReportHour, periodReportHour } from "@aihot/industry/reports";
import { CATEGORIES } from "@aihot/industry/taxonomy";
import { promptText, promptVersion } from "../editorial/prompts.ts";
import { modelFor } from "../editorial/models.ts";
import { addDays, beijingDate, beijingMidnight, isoWeekLabel, isoWeekRange } from "@aihot/contracts/time";
import { sql } from "../db.ts";
import { chatJson } from "../providers/llm.ts";
import { completeReceipt } from "../providers/receipts.ts";
import { shutdownSignal } from "../jobs/queue.ts";

export const REPORT_VERSION = `${promptVersion("report-daily-lead", "report-period")}:source-date-09-v1`;

function inputHash(input: unknown): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

// Serialize one edition across the scheduler and maintenance processes, without holding a
// transaction open during a model request. A second caller rechecks the saved input hash.
async function withEditionLock<T>(kind: string, key: string, run: () => Promise<T>): Promise<T> {
  const connection = await sql.reserve();
  try {
    await connection`SELECT pg_advisory_lock(hashtextextended(${`report:${kind}:${key}`}, 0))`;
    return await run();
  } finally {
    try { await connection`SELECT pg_advisory_unlock(hashtextextended(${`report:${kind}:${key}`}, 0))`; }
    finally { connection.release(); }
  }
}

async function unchanged(kind: string, key: string, hash: string): Promise<boolean> {
  const [row] = await sql`SELECT 1 FROM reports WHERE kind=${kind} AND key=${key}
                         AND content->'generator'->>'inputHash'=${hash}`;
  return !!row;
}

// The deployment snapshot protects existing editions, including explicit regeneration calls.
async function frozenReport(kind: string, key: string) {
  const [row] = await sql`SELECT r.content FROM reports r JOIN settings s ON s.key='reports.frozen'
    WHERE r.kind=${kind} AND r.key=${key} AND r.id <= (s.value->>'throughId')::bigint`;
  return row;
}

export function dailyWindow(date: string): { start: Date; end: Date } {
  const end = new Date(+beijingMidnight(date) + dailyReportHour(date) * 3600000);
  return { start: new Date(+end - 86400000), end };
}

const SECTION_OF: Record<string, string> = Object.fromEntries(CATEGORIES.map((c) => [c.key, c.section]));
const SECTION_ORDER = [...new Set(CATEGORIES.map((c) => c.section))];
/** Where an item without a category goes. */
const DEFAULT_SECTION = SECTION_OF.industry ?? SECTION_ORDER.at(-1)!;

export interface ReportEntry {
  itemId: string;
  factId: string | null;
  storyPublicId: string | null;
  title: string;
  summary: string;
  sourceName: string;
  sourceUrl: string;
  sourceId: string;
  firstParty: boolean;
  role: string;
  score: number | null;
  publishedAt: string;
}

export interface Candidate extends ReportEntry {
  category: string | null;
  factKey: string;
}

function roleOf(kind: string, firstParty: boolean): string {
  if (firstParty) return kind === "x_search" ? "X·官方" : "官方";
  if (kind === "x_search") return "X·KOL";
  if (kind === "mp_account") return "公众号";
  return "媒体";
}

export async function candidates(start: Date, end: Date, _historical = false): Promise<Candidate[]> {
  const rows = await sql.begin("isolation level read committed", async (tx) => {
    // Wait for in-flight releases and keep later ones outside this snapshot. The following SELECT
    // gets a fresh READ COMMITTED snapshot; model calls and report writes happen after the lock ends.
    await tx`SELECT pg_advisory_xact_lock(hashtext('report_candidates'))`;
    return tx<{
      id: string; title: string; summary: string | null; url: string; category: string | null; score: number | null; first_party: boolean;
      source_id: string; source_name: string; source_kind: string; fact_public_id: string | null; story_public_id: string | null; at: Date; backfill: boolean;
    }[]>`
      SELECT p.article_id AS id, p.title, p.summary, p.url, p.category, p.score, p.first_party, s.id AS source_id, s.name AS source_name,
             s.kind AS source_kind, f.public_id AS fact_public_id, st.public_id::text AS story_public_id,
             p.published_at AS at, p.backfill
      FROM publications p JOIN sources s ON s.id = p.source_id
      LEFT JOIN facts f ON f.id = p.fact_id LEFT JOIN stories st ON st.id = f.story_id
      -- Release gates availability only. Collection, release and backfill never change its issue.
      WHERE p.visibility = 'public' AND p.eligible AND p.selected
        AND p.published_at >= ${start} AND p.published_at < ${end} AND p.published_at <= now() AND p.visible_after <= now()
      ORDER BY p.first_party DESC, p.score DESC NULLS LAST, p.published_at DESC, p.article_id`;
  });
  // One entry per fact: first-party first, then score.
  const byFact = new Map<string, Candidate>();
  for (const r of rows) {
    const key = r.fact_public_id ?? `a:${r.id}`;
    const c: Candidate = {
      itemId: r.id, factId: r.fact_public_id, storyPublicId: r.story_public_id, title: r.title, summary: r.summary ?? "",
      sourceName: r.source_name, sourceUrl: r.url, sourceId: r.source_id, firstParty: r.first_party, role: roleOf(r.source_kind, r.first_party),
      score: r.score === null ? null : Number(r.score), publishedAt: r.at.toISOString(), category: r.category, factKey: key,
    };
    const prev = byFact.get(key);
    if (!prev || Number(c.firstParty) - Number(prev.firstParty) > 0 || (c.firstParty === prev.firstParty && (c.score ?? 0) > (prev.score ?? 0))) byFact.set(key, c);
  }
  return [...byFact.values()].sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || b.publishedAt.localeCompare(a.publishedAt) || a.itemId.localeCompare(b.itemId));
}

const LeadSchema = z.object({
  title: z.string().max(120),
  leadParagraph: z.string().max(600),
  highlights: z.array(z.union([z.number(), z.string()])).max(6).catch([]),
});

async function writeLead(kind: string, key: string, entries: ReportEntry[], model: string, historical = false) {
  if (entries.length === 0 && !historical) return null;
  const list = entries.slice(0, 30).map((e, i) => `${i + 1}. ${e.title}｜${e.summary.slice(0, historical ? 1800 : 120)}`).join("\n");
  const res = await chatJson({
    model, purpose: "report_lead", subject: `report:${kind}:${key}`, promptVersion: historical ? `${REPORT_VERSION}:historical-v1` : REPORT_VERSION,
    system: promptText("report-daily-lead"),
    user: `本期：${key}，按原文发布时间归档，覆盖前一天北京时间${String(dailyReportHour(key)).padStart(2, "0")}:00至本日同一时刻的24小时（含起点，不含终点）。仅使用本期材料，不把晚录入的旧报道描述为当天发布。${historical ? "这是历史补刊，导语不得暗示实时发布；没有条目时说明当前来源与窗口内暂无入选材料，这不代表全行业没有新闻，highlights返回空数组。" : ""}\n${list || "本期入选条目：0。"}`,
    schema: LeadSchema, temperature: 0.3, maxTokens: 800,
  });
  const highlights = res.data.highlights
    .map((h) => entries[Number(h) - 1])
    .filter((e): e is ReportEntry => !!e)
    .map((e) => e.itemId);
  return { lead: { title: res.data.title, leadParagraph: res.data.leadParagraph }, highlights, receiptId: res.receiptId };
}

async function saveReport(kind: "daily" | "weekly" | "monthly", key: string, start: Date, end: Date, content: Record<string, unknown>, reason: string, model: string) {
  await sql.begin(async (tx) => {
    const [existing] = await tx<{ id: number; revision: number; content: unknown; generated_at: Date }[]>`
      SELECT id, revision, content, generated_at FROM reports WHERE kind = ${kind} AND key = ${key} FOR UPDATE`;
    if (existing) {
      await tx`INSERT INTO report_revisions (report_id, revision, content, generated_at, reason)
               VALUES (${existing.id}, ${existing.revision}, ${tx.json(existing.content as never)}, ${existing.generated_at}, ${reason}) ON CONFLICT DO NOTHING`;
      await tx`UPDATE reports SET content = ${tx.json(content as never)}, window_start = ${start}, window_end = ${end}, generated_at = now(),
                 model = ${model}, revision = revision + 1, origin = 'model', updated_at = now() WHERE id = ${existing.id}`;
    } else {
      await tx`INSERT INTO reports (kind, key, window_start, window_end, content, generated_at, model, origin)
               VALUES (${kind}, ${key}, ${start}, ${end}, ${tx.json(content as never)}, now(), ${model}, 'model')`;
    }
  });
}

/** Daily source-publication window: exactly 24 hours, with the cutoff effective on the issue date. */
export async function composeDaily(date: string, reason = "scheduled", options: { historical?: boolean; duplicateItemIds?: string[] } = {}) {
  return withEditionLock("daily", date, () => composeDailyLocked(date, reason, options));
}

async function composeDailyLocked(date: string, reason: string, options: { historical?: boolean; duplicateItemIds?: string[] }) {
  const frozen = await frozenReport("daily", date);
  if (frozen) return { key: date, entries: Number(frozen.content.metrics?.totalEvents ?? 0), changed: false };
  if (options.duplicateItemIds?.length && !options.historical) throw new Error("Duplicate overrides are only supported for explicit historical editions");
  const { start, end } = dailyWindow(date);
  const all = await candidates(start, end, options.historical);
  // Historical imports have no event groups. An operator may omit confirmed duplicate coverage
  // from this edition without changing its publication, score or selected status.
  const [existing] = await sql`SELECT content->'generator'->'duplicateItemIds' AS duplicates FROM reports WHERE kind='daily' AND key=${date}`;
  const retained = Array.isArray(existing?.duplicates) ? existing.duplicates.filter((id: string) => all.some(c => c.itemId === id)) : [];
  const duplicates = new Set<string>(options.duplicateItemIds ?? retained);
  if ([...duplicates].some((id) => !all.some((c) => c.itemId === id))) throw new Error("A duplicate override is not a candidate of this historical edition");
  const fresh = all.filter((c) => !duplicates.has(c.itemId));
  const perSection = new Map<string, Candidate[]>();
  const flashes: Array<{ itemId: string; title: string; sourceName: string; sourceUrl: string; publishedAt: string }> = [];
  for (const c of fresh) {
    const label = SECTION_OF[c.category ?? ""] ?? DEFAULT_SECTION;
    const list = perSection.get(label) ?? [];
    if (list.length < 8) list.push(c);
    else if (flashes.length < 12) flashes.push({ itemId: c.itemId, title: c.title, sourceName: c.sourceName, sourceUrl: c.sourceUrl, publishedAt: c.publishedAt });
    perSection.set(label, list);
  }
  const sections = SECTION_ORDER.filter((l) => perSection.get(l)?.length).map((label) => ({
    label,
    items: perSection.get(label)!.map(({ category: _c, factKey: _f, ...entry }) => entry),
  }));
  const ordered = sections.flatMap((s) => s.items).sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  const model = await modelFor("report");
  const hash = inputHash({ version: REPORT_VERSION, model, start, end, sections, flashes, historical: !!options.historical, duplicates: [...duplicates] });
  if (await unchanged("daily", date, hash)) return { key: date, entries: ordered.length, changed: false };
  const lead = ordered.length || options.historical ? await writeLead("daily", date, ordered, model, options.historical) : null;
  const content = {
    date,
    lead: lead?.lead ?? null,
    highlights: lead?.highlights ?? [],
    sections,
    flashes,
    metrics: {
      totalEvents: ordered.length,
      sourcesCount: new Set(ordered.map((e) => e.sourceId)).size,
      modelsReleased: perSection.get("模型发布/更新")?.length ?? 0,
      firstPartyEvents: ordered.filter((e) => e.firstParty).length,
    },
    windowStart: start.toISOString(),
    windowEnd: end.toISOString(),
    generator: { version: REPORT_VERSION, model, inputHash: hash, attribution: "source-published-at", repeatsSuppressed: all.length - fresh.length,
      ...(duplicates.size ? { duplicateItemIds: [...duplicates] } : {}), ...(options.historical ? { mode: "historical" } : {}) },
  };
  await saveReport("daily", date, start, end, content, reason, model);
  if (lead) await completeReceipt(sql, lead.receiptId);
  return { key: date, entries: ordered.length, changed: true };
}

export const PeriodSchema = z.object({
  // A headline is asked for, but a missing or unusable one leaves the issue on its generic name.
  headline: z.string().max(60).catch(""),
  overview: z.string().max(1500),
  themes: z
    // A theme cites at most eight entries; a model that lists more keeps its first eight rather than failing the issue.
    .array(z.object({ heading: z.string().max(60), summary: z.string().max(800), refs: z.array(z.union([z.number(), z.string()])).transform((refs) => refs.slice(0, 8)) }))
    .min(1)
    .transform((themes) => themes.slice(0, 6)),
});

/** The editor's brief for a week or month: its top entries as a numbered list, each with its section. */
export function periodPrompt(kind: "weekly" | "monthly", startDate: string, endDateInclusive: string, top: Candidate[]) {
  const list = top.map((e, i) => `${i + 1}. [${SECTION_OF[e.category ?? ""] ?? DEFAULT_SECTION}] ${e.title}｜${e.summary.slice(0, 140)}`).join("\n");
  return {
    system: promptText("report-period", { kindName: kind === "weekly" ? "周报" : "月报", overviewLength: kind === "weekly" ? "150–300" : "200–400" }),
    user: `本期：北京时间 ${startDate} 00:00 至 ${addDays(endDateInclusive, 1)} 00:00（含起点，不含终点）。按原文发布时间归档，晚录入不改变归属；仅使用以下材料，不把采集日期描述为原文发布日期。\n${list}`,
  };
}

export interface PeriodOptions { historical?: boolean; asOf?: Date }

async function composePeriod(kind: "weekly" | "monthly", key: string, startDate: string, endDateInclusive: string, reason: string, options: PeriodOptions = {}) {
  return withEditionLock(kind, key, () => composePeriodLocked(kind, key, startDate, endDateInclusive, reason, options));
}

async function composePeriodLocked(kind: "weekly" | "monthly", key: string, startDate: string, endDateInclusive: string, reason: string, options: PeriodOptions) {
  const frozen = await frozenReport(kind, key);
  if (frozen) return { key, entries: frozen.content.storyOrder?.length ?? 0, changed: false };
  const start = beijingMidnight(startDate);
  let end = beijingMidnight(addDays(endDateInclusive, 1));
  if (options.asOf) {
    if (!options.historical || !Number.isFinite(+options.asOf) || options.asOf > new Date() || options.asOf <= start) throw new Error("An as-of cutoff requires a valid historical period");
    if (options.asOf < end) { end = options.asOf; endDateInclusive = beijingDate(new Date(+end - 1)); }
  }
  const all = await candidates(start, end, options.historical);
  const top = all.slice(0, kind === "weekly" ? 40 : 60);
  const dailyCount = (await sql<{ n: number }[]>`SELECT count(*) AS n FROM reports WHERE kind = 'daily' AND key >= ${startDate} AND key <= ${endDateInclusive}`)[0]?.n ?? 0;
  let themes: Array<{ heading: string; summary: string; storyRefs: ReportEntry[] }> = [];
  let headline = "";
  let overview = "";
  let receiptId: number | null = null;
  const model = await modelFor("report");
  const hash = inputHash({ version: REPORT_VERSION, model, start, end, top, selectedCount: all.length, dailyCount, historical: !!options.historical });
  if (await unchanged(kind, key, hash)) return { key, entries: top.length, changed: false };
  if (top.length) {
    const prompt = periodPrompt(kind, startDate, endDateInclusive, top);
    const res = await chatJson({
      model, purpose: `report_${kind}`, subject: `report:${kind}:${key}`, promptVersion: options.historical ? `${REPORT_VERSION}:historical-v1` : REPORT_VERSION,
      ...prompt, user: options.historical ? `${prompt.user}\n这是按原文发布时间补录的历史汇编，当前可用入选材料最早为 ${top.map(e => e.publishedAt).filter(Boolean).sort()[0]}，资料截至 ${end.toISOString()}。请在总述说明实际材料覆盖范围；尚未结束的周期写为截至该时间的阶段汇总，不暗示整周或整月已完整采集。` : prompt.user,
      schema: PeriodSchema, temperature: 0.3, maxTokens: 2500,
    });
    receiptId = res.receiptId;
    headline = res.data.headline.trim();
    overview = res.data.overview;
    themes = res.data.themes.map((t) => ({
      heading: t.heading,
      summary: t.summary,
      storyRefs: t.refs.map((r) => top[Number(r) - 1]).filter((e): e is Candidate => !!e).map(({ category: _c, factKey: _f, ...e }) => e),
    }));
  }
  const content = {
    kind,
    title: kind === "weekly" ? `${SITE.name} 周报 · ${key}` : `${SITE.name} 月报 · ${key}`,
    ...(kind === "weekly" ? { isoLabel: key } : { monthLabel: key }),
    periodStart: startDate,
    periodEnd: endDateInclusive,
    ...(headline ? { headline } : {}),
    overview,
    themes,
    storyOrder: top.map((e) => e.itemId),
    metrics: { totalStories: themes.reduce((n, t) => n + t.storyRefs.length, 0), selectedCount: all.length, reportsCovered: Number(dailyCount) },
    generator: { version: REPORT_VERSION, model, inputHash: hash, attribution: "source-published-at",
      ...(options.historical ? { mode: "historical", asOf: end.toISOString() } : {}) },
  };
  await saveReport(kind, key, start, end, content, reason, model);
  if (receiptId) await completeReceipt(sql, receiptId);
  return { key, entries: top.length, changed: true };
}

export async function composeWeekly(label: string, reason = "scheduled", options: PeriodOptions = {}) {
  const range = isoWeekRange(label);
  if (!range) throw new Error(`bad week label ${label}`);
  return composePeriod("weekly", label, range.start, range.end, reason, options);
}

export async function composeMonthly(label: string, reason = "scheduled", options: PeriodOptions = {}) {
  const m = /^(\d{4})-(\d{2})$/.exec(label);
  if (!m) throw new Error(`bad month label ${label}`);
  const start = `${label}-01`;
  const next = Number(m[2]) === 12 ? `${Number(m[1]) + 1}-01-01` : `${m[1]}-${String(Number(m[2]) + 1).padStart(2, "0")}-01`;
  return composePeriod("monthly", label, start, addDays(next, -1), reason, options);
}

/** Recheck closed editions for late arrivals, corrections and withdrawals. Unchanged inputs are free. */
export async function refreshReports(now = new Date()): Promise<{ generated: string[] }> {
  const generated: string[] = [];
  const today = beijingDate(now);
  const latestDaily = now >= dailyWindow(today).end ? today : addDays(today, -1);
  const existing = await sql<{ kind: "daily" | "weekly" | "monthly"; key: string }[]>`
    SELECT kind, key FROM reports WHERE window_end <= ${now}
      AND NOT EXISTS (SELECT 1 FROM settings s WHERE s.key='reports.frozen' AND reports.id <= (s.value->>'throughId')::bigint)
    ORDER BY CASE kind WHEN 'daily' THEN 0 WHEN 'weekly' THEN 1 ELSE 2 END, key`;
  for (const r of existing) {
    if (shutdownSignal.signal.aborted) break;
    // An old staged edition may have an as-of window even though its calendar period is still open.
    if ((r.kind === "daily" && r.key > latestDaily) || (r.kind === "weekly" && r.key >= isoWeekLabel(today))
      || (r.kind === "monthly" && r.key >= today.slice(0, 7))) continue;
    const result = r.kind === "daily" ? await composeDaily(r.key, "source-date refresh")
      : r.kind === "weekly" ? await composeWeekly(r.key, "source-date refresh") : await composeMonthly(r.key, "source-date refresh");
    if (result.changed) generated.push(`${r.kind}:${r.key}`);
  }
  return { generated };
}

/**
 * Catch-up: generates any missing daily report for the last `days` days (never the future and never
 * before the first report in the database), the last complete week and the last complete month.
 */
export async function catchUpReports(now = new Date(), days = 7): Promise<{ generated: string[] }> {
  const generated: string[] = [];
  const today = beijingDate(now);
  const bjHour = Number(new Date(now.getTime() + 8 * 3600000).toISOString().slice(11, 13));
  const [first] = await sql<{ key: string | null }[]>`SELECT min(key) AS key FROM reports WHERE kind = 'daily'`;
  const latestDue = now >= dailyWindow(today).end ? today : addDays(today, -1);
  for (let i = days - 1; i >= 0; i--) {
    if (shutdownSignal.signal.aborted) return { generated }; // the next hourly run continues
    const d = addDays(latestDue, -i);
    if (first?.key && d < first.key) continue;
    const [exists] = await sql`SELECT 1 FROM reports WHERE kind = 'daily' AND key = ${d}`;
    if (!exists) {
      await composeDaily(d, "catch-up");
      generated.push(`daily:${d}`);
    }
  }
  // Last complete ISO week, after its issue's publication hour on Monday.
  const dow = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
  const lastWeek = isoWeekLabel(addDays(today, -dow - 7));
  const weekDue = dow > 0 || bjHour >= periodReportHour("weekly", lastWeek);
  if (weekDue) {
    const [w] = await sql`SELECT 1 FROM reports WHERE kind = 'weekly' AND key = ${lastWeek}`;
    if (!w) {
      await composeWeekly(lastWeek, "catch-up");
      generated.push(`weekly:${lastWeek}`);
    }
  }
  // Last complete month, after its issue's publication hour on the 1st.
  const [y, mo, dd] = today.split("-").map(Number) as [number, number, number];
  const prevMonth = mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, "0")}`;
  const bjMinute = Number(new Date(now.getTime() + 8 * 3600000).toISOString().slice(14, 16));
  const monthDue = dd > 1 || bjHour + bjMinute / 60 >= periodReportHour("monthly", prevMonth);
  if (monthDue) {
    const [m] = await sql`SELECT 1 FROM reports WHERE kind = 'monthly' AND key = ${prevMonth}`;
    if (!m) {
      await composeMonthly(prevMonth, "catch-up");
      generated.push(`monthly:${prevMonth}`);
    }
  }
  const refreshed = await refreshReports(now);
  generated.push(...refreshed.generated);
  return { generated };
}

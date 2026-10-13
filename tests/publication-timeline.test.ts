// Publication chronology, latest selected representatives and their earlier-report expansion.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { tag } from "./setup.ts";
import { sql, closeDb } from "@aihot/backend/db";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { publishArticle } from "@aihot/backend/publication/publish";
import { loadTimeline } from "@aihot/backend/publication/timeline";
import { loadPool } from "@aihot/backend/publication/pool";
import { loadGroupReports } from "@aihot/backend/publication/groups";
import { stopBoss } from "@aihot/backend/jobs/queue";
import { buildApp } from "../apps/api/src/app.ts";
import { beijingDate } from "@aihot/contracts/time";

const T = tag(), SOURCE = `test-chronology-${T}`, TAG = `Chronology-${T}`, SUBTAG = `Earlier-${T}`;
const NOW = new Date();
const scope = { channel: "all" as const, category: null, tag: TAG, now: NOW };
const ids: string[] = [];
const app = await buildApp();
let story: { id: number; public_id: string }, firstFact: { id: number; public_id: string }, nextFact: { id: number; public_id: string };
let old: string, sameFact: string, newest: string, ordinary: string, withheld: string, withdrawn: string, ineligible: string, unknown: string;
const times = { old: "2026-10-12T12:34:47.000Z", same: "2026-10-12T15:04:33.000Z", newest: "2026-10-12T16:15:00.000Z", collected: "2026-10-12T19:00:00.000Z" };
async function article(label: string, at: string | null, fact?: number, selected = true) {
  const { articleId } = await upsertMaterial({ sourceId: SOURCE, url: `https://example.com/chronology-${T}-${label}`, title: label,
    publishedAt: at ? new Date(at) : null, discoveredAt: new Date(times.collected), bodyText: "Local chronology test body", bodyStatus: "ok", via: "import" });
  ids.push(articleId);
  await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,category,title_zh,summary_zh,reason_zh,tags,score,selected)
    VALUES(${articleId},1,'rule','pass','post-color',${`Chronology ${label}`},'Publication-time test summary','Test reason',${[TAG]},70,${selected})`;
  if (fact) await sql`INSERT INTO fact_articles(fact_id,article_id,role) VALUES(${fact},${articleId},'report')`;
  await publishArticle(articleId, { releasedAt: new Date("2026-10-12T00:00:00Z") });
  return articleId;
}

before(async () => {
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,next_fetch_at) VALUES(${SOURCE},'Chronology test','rss','T1','editorial','2100-01-01')`;
  [story] = await sql<typeof story[]>`INSERT INTO stories(public_id,title,first_report_at,latest_at) VALUES(${randomUUID()},'Chronology story',${times.old},${times.newest}) RETURNING id,public_id::text`;
  [firstFact] = await sql<typeof firstFact[]>`INSERT INTO facts(public_id,story_id,title) VALUES(${`first-${T}`},${story.id},'Initial announcement') RETURNING id,public_id`;
  [nextFact] = await sql<typeof nextFact[]>`INSERT INTO facts(public_id,story_id,title) VALUES(${`next-${T}`},${story.id},'Later development') RETURNING id,public_id`;
  old = await article('old', times.old, firstFact.id);
  sameFact = await article('same', times.same, firstFact.id);
  newest = await article('newest', times.newest, nextFact.id);
  ordinary = await article('ordinary', "2026-10-12T18:00:00Z", nextFact.id, false);
  withheld = await article('withheld', "2026-10-12T18:10:00Z", nextFact.id);
  withdrawn = await article('withdrawn', "2026-10-12T18:20:00Z", nextFact.id);
  ineligible = await article('ineligible', "2026-10-12T18:30:00Z", nextFact.id);
  unknown = await article('unknown', null);
  await sql`UPDATE publications SET first_party=true,score=99,tags=${[TAG,SUBTAG]} WHERE article_id=${old}`;
  await sql`UPDATE publications SET category='ai-film',score=60 WHERE article_id=${newest}`;
  await sql`UPDATE publications SET visible_after=${new Date(NOW.getTime()+86400000)} WHERE article_id=${withheld}`;
  await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id=${withdrawn}`;
  await sql`UPDATE publications SET eligible=false WHERE article_id=${ineligible}`;
  // Collection fallback must not inherit an old event/archive timestamp.
  await sql`UPDATE publications SET timeline_at='2025-12-31',sort_at='2025-12-31' WHERE article_id=${unknown}`;
  for (let i = 0; i < 43; i++) await article(`page-${i}`, new Date(Date.parse("2026-10-11T00:00:00Z") + i*60000).toISOString());
});

after(async () => {
  await app.close();
  await sql`DELETE FROM articles WHERE id=ANY(${ids}::text[])`;
  await sql`DELETE FROM facts WHERE story_id=${story.id}`;
  await sql`DELETE FROM stories WHERE id=${story.id}`;
  await sql`DELETE FROM sources WHERE id=${SOURCE}`;
  await stopBoss(); await closeDb();
});

const groupQuery = (extra = {}) => ({ factPublicId: nextFact.public_id, channel: "all" as const, category: null, tag: TAG, topicTags: null, cursor: null, revision: null, take: 20, view: "selected" as const, scope: "story" as const, exclude: newest, ...extra });

test("latest visible selected article supplies both the card and its publication-day anchor", async () => {
  const feed = await loadTimeline(scope);
  const card = feed.cards.find(c => c.group?.story?.publicId === story.public_id)!;
  assert.equal(card.item.id, newest, "latest wins even though the earliest report is first-party and higher-scored");
  assert.equal(card.anchorAt, times.newest);
  assert.equal(card.item.publishedAt, card.anchorAt);
  assert.equal(card.group?.factId, nextFact.public_id);
  assert.equal(card.group?.selectedReportCount, 3);
  assert.equal(card.group?.developmentCount, 2);
  assert.equal(card.group?.latestDevelopment, null);
  assert.equal(feed.dayCounts[beijingDate(times.newest)], 2, "group and undated standalone are counted on their displayed day");
});

test("representative and earlier selected reports obey category, tag, channel and topic filters", async () => {
  for (const filter of [{ category: "post-color" as const }, { tag: SUBTAG }, { channel: "firstParty" as const }, { topic: 'test-topic', topicTags: [SUBTAG] }]) {
    const feed = await loadTimeline({ ...scope, ...filter });
    const expected = filter.category ? sameFact : old;
    const card = feed.cards.find(c => c.item.id === expected)!;
    assert.ok(card, JSON.stringify(filter));
    assert.equal(card.item.id, expected);
    assert.equal(card.anchorAt, card.item.publishedAt);
  }
  const result = await loadGroupReports(groupQuery({ topicTags: [SUBTAG] }), NOW);
  assert.equal(result.kind, "ok");
  if (result.kind === "ok") assert.deepEqual(result.body.reports.map(r => r.id), [old]);
});

test("earlier selected history spans facts and excludes ordinary, pending, withdrawn and ineligible reports", async () => {
  const result = await loadGroupReports(groupQuery(), NOW);
  assert.equal(result.kind, "ok");
  if (result.kind !== "ok") return;
  assert.deepEqual(result.body.reports.map(r => r.id), [sameFact, old]);
  assert.deepEqual(result.body.reports.map(r => r.publishedAt), [times.same, times.old]);
  assert.ok(result.body.reports.every(r => r.selected && r.discoveredAt === times.collected));
  const legacy = await loadGroupReports(groupQuery({ view: "all", scope: "fact", exclude: null }), NOW);
  assert.equal(legacy.kind, "ok");
  if (legacy.kind === "ok") assert.deepEqual(legacy.body.reports.map(r => r.id), [ordinary, newest]);
});

test("pool pagination and search use source dates across midnight with an explicit collection fallback", async () => {
  const first = await loadPool(scope), second = await loadPool({ ...scope, page: 2 });
  assert.deepEqual(first.items.slice(0, 5).map(r => r.id), [unknown, ordinary, newest, sameFact, old]);
  assert.equal(first.items[3]!.publishedAt, times.same);
  assert.notEqual(beijingDate(first.items[3]!.timelineAt), beijingDate(first.items[3]!.publishedAt!));
  assert.equal(first.items[0]!.discoveredAt, times.collected);
  assert.equal(first.total, 48);
  assert.equal(new Set([...first.items, ...second.items].map(i => i.id)).size, 48);
  assert.equal(first.todayCount, ({ "2026-10-13": 3, "2026-10-12": 2, "2026-10-11": 43 } as Record<string, number>)[beijingDate(NOW)] ?? 0);
  for (const tab of ["time", "relevance"] as const) {
    const search = await loadPool({ ...scope, q: "Chronology", tab });
    assert.deepEqual(search.items.slice(0, 5).map(r => r.id), [unknown, ordinary, newest, sameFact, old]);
  }
});

test("timeline cursors traverse groups once, handle equal timestamps and reject other filter scopes", async () => {
  const tied = [ids[10]!, ids[11]!];
  await sql`UPDATE publications SET published_at=${times.old} WHERE article_id IN ${sql(tied)}`;
  let cursor: string | null = null;
  const keys: string[] = [], at: string[] = [];
  do {
    const page = await loadTimeline({ ...scope, limit: 2, cursor });
    keys.push(...page.cards.map(c => c.key)); at.push(...page.cards.map(c => c.anchorAt)); cursor = page.nextCursor;
  } while (cursor);
  assert.equal(keys.length, 45);
  assert.equal(new Set(keys).size, keys.length);
  assert.deepEqual(at, [...at].sort().reverse());
  const first = await loadTimeline({ ...scope, limit: 2 });
  await assert.rejects(loadTimeline({ ...scope, tag: SUBTAG, cursor: first.nextCursor }), /cursor does not match/);
});

test("history pagination rejects stale membership and mismatched scopes", async () => {
  const first = await loadGroupReports(groupQuery({ take: 1 }), NOW);
  assert.equal(first.kind, "ok"); if (first.kind !== "ok") return;
  assert.ok(first.body.nextCursor);
  const second = await loadGroupReports(groupQuery({ take: 1, cursor: first.body.nextCursor }), NOW);
  assert.equal(second.kind, "ok"); if (second.kind === "ok") assert.equal(second.body.reports[0]!.id, old);
  await assert.rejects(loadGroupReports(groupQuery({ cursor: first.body.nextCursor, scope: "fact", exclude: null }), NOW), /cursor does not match/);
  await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id=${old}`;
  assert.equal((await loadGroupReports(groupQuery({ cursor: first.body.nextCursor }), NOW)).kind, "changed");
  await sql`UPDATE publications SET visibility='public' WHERE article_id=${old}`;
});

test("editing summaries or scores does not move or replace the latest selected card", async () => {
  const before = (await loadTimeline(scope)).cards.find(c => c.item.id === newest)!;
  await sql`UPDATE publications SET summary='Edited',score=100,updated_at=now() WHERE article_id=${old}`;
  const after = (await loadTimeline(scope)).cards.find(c => c.key === before.key)!;
  assert.equal(after.item.id, newest); assert.equal(after.anchorAt, before.anchorAt);
});

test("real HTTP report route supports selected story history while preserving the default fact scope", async () => {
  const res = await app.inject({ method: "GET", url: `/api/site/groups/${nextFact.public_id}/reports?tag=${TAG}&view=selected&scope=story&exclude=${newest}` });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().reports.map((r: { id: string }) => r.id), [sameFact, old]);
  assert.equal((await app.inject({ method: "GET", url: `/api/site/groups/${nextFact.public_id}/reports?view=invalid` })).statusCode, 400);
});

test("a new selected report moves the group to its source date and retains every earlier selected article", async () => {
  const middle = ids[12]!;
  await sql`UPDATE publications SET published_at='2026-10-12T17:00:00Z' WHERE article_id=${middle}`;
  const before = await loadTimeline(scope);
  assert.ok(before.cards.findIndex(c => c.item.id === middle) < before.cards.findIndex(c => c.item.id === newest));
  await sql`UPDATE publications SET selected=true,visible_after='2026-10-12',updated_at=now() WHERE article_id=${ordinary}`;
  const after = await loadTimeline(scope);
  const card = after.cards.find(c => c.item.id === ordinary)!;
  assert.equal(card.anchorAt, '2026-10-12T18:00:00.000Z');
  assert.equal(card.group?.selectedReportCount, 4);
  assert.ok(after.cards.findIndex(c => c.item.id === ordinary) < after.cards.findIndex(c => c.item.id === middle));
  assert.equal(after.cards.filter(c => c.key === card.key).length, 1);
  const history = await loadGroupReports(groupQuery({ exclude: ordinary }), NOW);
  assert.equal(history.kind, 'ok');
  if (history.kind === 'ok') assert.deepEqual(history.body.reports.map(r => r.id), [newest, sameFact, old]);
  await sql`UPDATE publications SET selected=false WHERE article_id=${ordinary}`;
});

test("a fact outside a story keeps only its own selected history, excluding another group's mentions", async () => {
  const [fact] = await sql<{ id: number; public_id: string }[]>`INSERT INTO facts(public_id,title) VALUES(${`standalone-${T}`},'Standalone fact') RETURNING id,public_id`;
  const earlier = await article('outside-earlier', times.old, fact!.id);
  const latest = await article('outside-latest', times.same, fact!.id);
  await sql`INSERT INTO fact_articles(fact_id,article_id,role) VALUES(${fact!.id},${newest},'mention')`;
  const result = await loadGroupReports(groupQuery({ factPublicId: fact!.public_id, exclude: latest }), NOW);
  assert.equal(result.kind, 'ok');
  if (result.kind === 'ok') assert.deepEqual(result.body.reports.map(r => r.id), [earlier]);
  await sql`DELETE FROM articles WHERE id IN ${sql([earlier,latest])}`;
  await sql`DELETE FROM facts WHERE id=${fact!.id}`;
});

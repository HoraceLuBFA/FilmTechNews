// Public scope and sync through the real api routes: a licence revocation or a withdrawal reaches
// every exit, reports stop quoting withdrawn items, the hot board drops a withdrawn item at once, item
// pages follow the site's rule, an early release keeps the selected ledger in order, a withdrawal
// waiting behind an unreleased item leaves new snapshots at once, and snapshots answer conditional requests.
import { config } from "@aihot/backend/config";
import { CATEGORY_LABELS } from "@aihot/contracts/taxonomy";
import { beijingDate } from "@aihot/contracts/time";
import { ogEtag } from "../apps/api/src/og/render.ts";
import { posterEtag } from "../apps/api/src/og/poster.ts";
import { tag } from "./setup.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";
import { setVisibility } from "@aihot/backend/admin/content";
import { updateSource } from "@aihot/backend/admin/sources";
import { upsertMaterial } from "@aihot/backend/content/materials";
import { stopBoss, QUEUES } from "@aihot/backend/jobs/queue";
import { publishArticle, republishSource } from "@aihot/backend/publication/publish";
import { computeHotRanking } from "@aihot/backend/events/hot";
import { latestHotRanking } from "@aihot/backend/events/hot-read";
import { effectiveWatermark } from "@aihot/backend/publication/v1";
import { searchTerms } from "@aihot/backend/publication/pool";
import { buildApp } from "../apps/api/src/app.ts";
import { createHash } from "node:crypto";
import { mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { prepareArticleMedia } from "@aihot/backend/media/prepare";

const T = tag();
const SOURCE = `test-publication-${T}`;
const BODY = `FULLTEXT-${T} `.repeat(40);
const REPORT_KEY = `2099-12-${String(10 + Math.floor(Math.random() * 19))}`;
const app = await buildApp();
const imageFiles: string[] = [];

before(async () => {
  // An interrupted earlier run may have left entries behind the release gate, holding the watermark.
  await sql`UPDATE selected_ledger SET visible_at = now() WHERE visible_at > now()`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, site_fulltext, syndicate_fulltext, next_fetch_at)
            VALUES (${SOURCE}, 'Test publication', 'rss', 'T1', 'editorial', true, true, '2100-01-01')`;
});
after(async () => {
  for (const file of imageFiles) await rm(file, { force: true });
  await sql`DELETE FROM reports WHERE kind = 'daily' AND key = ${REPORT_KEY}`;
  await app.close();
  await stopBoss();
  await closeDb();
});

let n = 0;
/** A selected article with full text and a summary. */
async function article(): Promise<string> {
  n += 1;
  const { articleId } = await upsertMaterial({
    sourceId: SOURCE, url: `https://example.com/${T}-${n}`, title: `Test ${n}`, bodyText: BODY, bodyHtml: `<p>${BODY}</p>`, bodyStatus: "ok", via: "fetch", publishedAt: new Date(),
  });
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, reason_zh, score, selected)
            VALUES (${articleId}, 1, 'rule', 'pass', 'ai-film', ${`标题${n}-${T}`}, ${`SUMMARY-${n}-${T}`}, '理由', 90, true)`;
  return articleId;
}

test("ordinary summaries and historical imports prewarm images once, while withdrawn content does not", async () => {
  for (const historical of [false, true]) {
    const id = await article();
    await sql`UPDATE analyses SET selected = false, score = 15 WHERE article_id = ${id}`;
    if (historical) await sql`UPDATE articles SET backfill = true WHERE id = ${id}`;
    const options = historical ? { releasedAt: new Date() } : {};
    await publishArticle(id, options);
    await publishArticle(id, options);
    const [row] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pgboss.job WHERE name = ${QUEUES.prepareMedia} AND data->>'articleId' = ${id}`;
    assert.equal(row!.n, 1);
    const [push] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pgboss.job WHERE name = ${QUEUES.notifySelected} AND data->>'articleId' = ${id}`;
    assert.equal(push!.n, 0);
  }
  const hidden = await article();
  await setVisibility(hidden, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
  const [row] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pgboss.job WHERE name = ${QUEUES.prepareMedia} AND data->>'articleId' = ${hidden}`;
  assert.equal(row!.n, 0);
});

async function storyFor(id: string, role: "report" | "mention" = "report"): Promise<string> {
  const publicId = randomUUID();
  const [story] = await sql<{ id: number }[]>`
    INSERT INTO stories (public_id, title, first_report_at, latest_at) VALUES (${publicId}, ${`STORY-${T}`}, now(), now()) RETURNING id`;
  const [fact] = await sql<{ id: number }[]>`
    INSERT INTO facts (public_id, story_id, title) VALUES (${`fact-${publicId}`}, ${story!.id}, ${`FACT-${T}`}) RETURNING id`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${id}, ${role})`;
  return publicId;
}

const released = () => ({ releasedAt: new Date(Date.now() - 60_000) });

test("mixed technical terms keep model numbers, punctuation and escaped search literals", () => {
  for (const [joined, spaced] of [
    ["ACES色彩", "ACES 色彩"], ["监看HDR", "监看 HDR"], ["色彩ACES2.0工作流", "色彩 ACES2.0 工作流"],
    ["摄影4K监看", "摄影 4K 监看"], ["H.265编码", "H.265 编码"], ["参考HDR10+监看", "参考 HDR10+ 监看"],
  ] as const) assert.deepEqual(searchTerms(joined), searchTerms(spaced));
  assert.deepEqual(searchTerms("第2代 100% log_c"), ["第2代", "100\\%", "log\\_c"]);
});

test("period APIs, Markdown and RSS follow the published edition, revisions and withdrawals", async () => {
  const id = await article();
  await publishArticle(id, released());
  for (const [kind, collection, key, invalid] of [
    ["weekly", "weeklies", "2099-W50", "2025-W53"], ["monthly", "monthlies", "2099-12", "2099-13"],
  ] as const) {
    const title = `Cited & ${T}`;
    const content = { title, overview: `OVERVIEW-${T}`, themes: [{ heading: title, summary: title, storyRefs: [{ itemId: id, title, summary: title }] }] };
    await sql`INSERT INTO reports (kind,key,window_start,window_end,content,generated_at,origin)
      VALUES (${kind},${key},'2099-12-01','2099-12-08',${sql.json(content)},now(),'model')`;
    const index = `/api/v1/${collection}`, detail = `${index}/${key}`, md = `/api/v1/agent/${kind}`;
    try {
      assert.equal(JSON.parse((await get(index + "?limit=1")).body).items[0].key, key);
      const res = await get(detail);
      assert.equal(JSON.parse(res.body).report.sections[0].items[0].title, title);
      assert.equal((await get(index + "/latest")).body, res.body);
      assert.equal((await get(detail, { "if-none-match": res.etag! })).status, 304);
      assert.equal((await get(md)).body, (await get(md + "/" + key)).body);
      assert.ok((await get(md)).body.includes(title));
      const rss = `/feed/${kind}.xml`;
      assert.ok((await get(rss)).body.includes("Cited &amp;"));
      assert.equal((await get(index + "/" + invalid)).status, 400);
      assert.equal((await get(md + "/" + invalid)).status, 400);
      assert.equal((await get(index + "?limit=61")).status, 400);
      assert.equal((await get(index + "/2001-" + (kind === "weekly" ? "W01" : "01"))).status, 404);
      await sql`UPDATE reports SET revision=2 WHERE kind=${kind} AND key=${key}`;
      assert.equal(JSON.parse((await get(detail, { "if-none-match": res.etag! })).body).report.revision, 2);
      await sql`UPDATE publications SET visibility='withdrawn' WHERE article_id=${id}`;
      for (const url of [detail, index, md, rss]) {
        const body = (await get(url)).body;
        assert.ok(!body.includes("Cited") && !body.includes(`OVERVIEW-${T}`), url);
      }
    } finally {
      await sql`DELETE FROM reports WHERE kind=${kind} AND key=${key}`;
      await sql`UPDATE publications SET visibility='public' WHERE article_id=${id}`;
    }
  }
});
async function get(url: string, headers: Record<string, string> = {}) {
  const res = await app.inject({ method: "GET", url, headers });
  return { status: res.statusCode, body: res.body, etag: res.headers.etag as string | undefined };
}

test("site reading sends one language while exports retain both, including after withdrawal", async () => {
  const id = await article();
  await sql`UPDATE articles SET language = 'en', body_html = '<h2>Original heading</h2><p>Original full body</p>' WHERE id = ${id}`;
  await sql`INSERT INTO translations (article_id, revision, body_html, body_text, origin) VALUES (${id}, 1, '<h2>译文标题</h2><p>中文完整正文</p>', '中文完整正文', 'source')`;
  await publishArticle(id, released());
  const normal = JSON.parse((await get(`/api/site/items/${id}`)).body);
  const original = JSON.parse((await get(`/api/site/items/${id}/original`)).body);
  assert.equal(normal.bodyLanguage, 'zh');
  assert.equal(normal.hasTranslation, true);
  assert.equal(normal.body.original, null);
  assert.ok(normal.body.zh.includes('中文完整正文'));
  assert.equal(normal.outline[0].text, '译文标题');
  assert.equal(original.bodyLanguage, 'original');
  assert.equal(original.body.zh, null);
  assert.ok(original.body.original.includes('Original full body'));
  assert.equal(original.outline[0].text, 'Original heading');
  const md = (await get(`/items/${id}/markdown`)).body;
  assert.ok(md.includes('Original full body') && md.includes('中文完整正文'));
  await setVisibility(id, { visibility: 'withdrawn', reason: 'test', version: 0 }, 'test');
  assert.equal((await get(`/api/site/items/${id}/original`)).status, 404);
});

test("summary illustrations use signed source pictures without revealing full text or excluded material", async () => {
  const id = await article();
  const imageUrl = `https://example.org/workflow-${T}.jpg`;
  for (const [mode, width] of [["image-720", 720], ["image-1200", 1200], ["image-1600", 1200], ["full", 1200]] as const) {
    const digest = createHash("sha256").update(`${mode}|${imageUrl}`).digest("hex");
    const file = path.join(config.dataDir, "imgcache", digest.slice(0, 2), digest);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, await sharp({ create: { width, height: width * 2 / 3, channels: 3, background: "#176b75" } }).jpeg().toBuffer());
    await writeFile(`${file}.type`, "image/jpeg");
    imageFiles.push(file, `${file}.type`);
  }
  await sql`UPDATE sources SET site_fulltext=false, syndicate_fulltext=false WHERE id=${SOURCE}`;
  await sql`UPDATE articles SET body_html=${`<p>PRIVATE BODY</p><img src="${imageUrl}" width="1200" height="800" alt="Workflow diagram">`} WHERE id=${id}`;
  await publishArticle(id, released());
  assert.equal(JSON.parse((await get(`/api/site/items/${id}`)).body).leadImage, null);
  await prepareArticleMedia(id);
  const detail = JSON.parse((await get(`/api/site/items/${id}`)).body);
  assert.equal(detail.body, null);
  assert.equal(detail.leadImage.alt, 'Workflow diagram');
  assert.match(detail.leadImage.url, /^\/api\/img-proxy\?/);
  assert.match(detail.leadImage.srcSet, /mode=image-720.*720w.*mode=image-1200.*1200w/);
  assert.equal(detail.leadImage.width, 1200);
  assert.ok(!JSON.stringify(detail).includes('PRIVATE BODY'));
  await sql`UPDATE articles SET body_html='<p>PRIVATE BODY</p>', media='[]'::jsonb WHERE id=${id}`;
  assert.equal(JSON.parse((await get(`/api/site/items/${id}`)).body).leadImage, null);
  await sql`UPDATE publications SET visibility='summary-only' WHERE article_id=${id}`;
  assert.equal(JSON.parse((await get(`/api/site/items/${id}`)).body).leadImage, null);
  await setVisibility(id, { visibility: 'withdrawn', reason: 'test', version: 0 }, 'test');
  assert.equal((await get(`/api/site/items/${id}`)).status, 404);
  await sql`UPDATE sources SET site_fulltext=true, syndicate_fulltext=true WHERE id=${SOURCE}`;
});

test("empty detail pages expose a safe availability state while keeping links and full-text permissions", async () => {
  const { articleId: id } = await upsertMaterial({ sourceId: SOURCE, url: `https://example.com/${T}-empty`,
    title: 'An unsummarised article', bodyText: BODY, bodyHtml: `<p>${BODY}</p>`, bodyStatus: 'ok', via: 'fetch' });
  await sql`UPDATE sources SET site_fulltext=false WHERE id=${SOURCE}`;
  await publishArticle(id);
  const read = async () => {
    const res = await get(`/api/site/items/${id}`);
    assert.equal(res.status, 200, 'the original detail URL remains valid');
    assert.ok(!res.body.includes(BODY) && !res.body.includes('PRIVATE FAILURE'));
    return JSON.parse(res.body);
  };
  assert.equal((await read()).contentState, 'processing');
  await sql`UPDATE articles SET processing_state='blocked' WHERE id=${id}`;
  const blocked = await read();
  assert.equal(blocked.contentState, 'not-included');
  assert.equal(blocked.summary, null);
  assert.equal(blocked.body, null);
  assert.equal(blocked.indexable, false);
  assert.equal(blocked.markdownAvailable, false);
  assert.ok(blocked.links.original.endsWith('-empty'));
  const original = JSON.parse((await get(`/api/site/items/${id}/original`)).body);
  assert.equal(original.contentState, 'not-included');
  assert.equal(original.body, null);
  await sql`UPDATE articles SET processing_state='failed', processing_error='PRIVATE FAILURE' WHERE id=${id}`;
  assert.equal((await read()).contentState, 'unavailable');
  await sql`UPDATE publications SET visibility='summary-only' WHERE article_id=${id}`;
  assert.equal((await read()).contentState, 'unavailable');
  await sql`UPDATE publications SET summary='已有中文摘要' WHERE article_id=${id}`;
  assert.equal((await read()).contentState, 'ready');
  await sql`UPDATE sources SET site_fulltext=true WHERE id=${SOURCE}`;
  await publishArticle(id);
  const full = JSON.parse((await get(`/api/site/items/${id}`)).body);
  assert.equal(full.summary, null);
  assert.equal(full.contentState, 'ready', 'a permitted readable body needs no empty-state notice');
  assert.ok(full.body.original.includes(BODY));
});

test("revoking a source's licence takes its articles off every exit", async () => {
  const id = await article();
  await publishArticle(id, released());
  const story = await storyFor(id);
  assert.equal((await get(`/api/site/items/${id}`)).status, 200);
  assert.equal((await get(`/api/site/stories/${story}`)).status, 200);
  assert.ok((await get("/feed/full.xml")).body.includes(`FULLTEXT-${T}`), "full feed carries the body before");
  assert.ok((await get("/api/v1/items?mode=selected")).body.includes(id), "v1 lists the item before");

  const [source] = await sql<{ updated_at: Date }[]>`SELECT updated_at FROM sources WHERE id = ${SOURCE}`;
  const patch = { participation_mode: "isolated", site_fulltext: false, syndicate_fulltext: false };
  await updateSource(SOURCE, { patch, version: source!.updated_at.toISOString(), reason: "test" }, "test");
  const [queued] = await sql<{ value: { status: string } }[]>`SELECT value FROM settings WHERE key = ${`republish.source:${SOURCE}`}`;
  assert.equal(queued?.value.status, "queued", "the admin change queues a background republish");

  const result = await republishSource(SOURCE); // what the queued job runs
  assert.ok(result.reduced >= 1);
  assert.equal((await get(`/api/site/items/${id}`)).status, 404);
  assert.equal((await get(`/items/${id}/markdown`)).status, 404);
  assert.equal((await get(`/api/site/stories/${story}`)).status, 404, "the story drops an isolated source's last report");
  assert.equal((await get(`/api/v1/stories/${story}`)).status, 404);
  assert.ok(!(await get("/feed/full.xml")).body.includes(`FULLTEXT-${T}`), "full feed drops the body");
  assert.ok(!(await get("/api/v1/items?mode=selected")).body.includes(id), "v1 drops the item");

  await sql`UPDATE sources SET participation_mode = 'editorial', site_fulltext = true, syndicate_fulltext = true WHERE id = ${SOURCE}`;
});

test("a withdrawn item leaves every report exit", async () => {
  const id = await article();
  await publishArticle(id, released());
  const content = {
    sections: [{ label: "模型", items: [{ itemId: id, title: `LEAD-${T}`, summary: `QUOTED-${T}`, sourceUrl: `https://example.com/original-${T}`, sourceName: "Test" }] }],
    flashes: [],
  };
  await sql`INSERT INTO reports (kind, key, window_start, window_end, content, generated_at, origin)
            VALUES ('daily', ${REPORT_KEY}, now() - interval '1 day', now(), ${sql.json(content as never)}, now(), 'manual')
            ON CONFLICT (kind, key) DO UPDATE SET content = EXCLUDED.content`;
  assert.ok((await get(`/api/v1/dailies/${REPORT_KEY}`)).body.includes(`QUOTED-${T}`), "the report quotes the item before");

  await setVisibility(id, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
  for (const url of [`/api/v1/dailies/${REPORT_KEY}`, `/api/site/reports/daily/${REPORT_KEY}`]) {
    const res = await get(url);
    assert.equal(res.status, 200, url);
    assert.ok(!res.body.includes(`QUOTED-${T}`) && !res.body.includes(`original-${T}`), `${url} still quotes the withdrawn item`);
  }
  for (const url of ["/api/v1/dailies"]) {
    const res = await get(url);
    assert.ok(res.body.includes(REPORT_KEY), `${url} lists the report`);
    assert.ok(!res.body.includes(`LEAD-${T}`), `${url} headlines the withdrawn title`);
  }
});

test("a withdrawal takes down only the stories citing it, including secondary memberships", async () => {
  const id = await article();
  await publishArticle(id, released());
  const stories = [await storyFor(id), await storyFor(id, "mention")];
  const other = await article();
  await publishArticle(other, released());
  const unrelated = await storyFor(other);
  for (const story of stories) {
    assert.ok((await get(`/api/site/stories/${story}`)).body.includes(id));
    assert.ok((await get(`/api/v1/stories/${story}`)).body.includes(id));
  }

  await setVisibility(id, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
  for (const story of stories) {
    assert.equal((await get(`/api/site/stories/${story}`)).status, 404);
    assert.equal((await get(`/api/v1/stories/${story}`)).status, 404);
  }
  assert.equal((await get(`/api/site/stories/${unrelated}`)).status, 200);
});

test("a withdrawn item leaves the hot board and the hot APIs at once, not at the next ranking", async () => {
  const [story] = await sql<{ id: number }[]>`
    INSERT INTO stories (public_id, title, first_report_at, latest_at) VALUES (${randomUUID()}, ${`HOT-${T}`}, now() - interval '2 hours', now()) RETURNING id`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`fact-${T}`}, ${story!.id}, ${`HOT-${T}`}) RETURNING id`;
  for (const id of [await article(), await article()]) {
    await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${id}, 'report')`;
    await sql`INSERT INTO story_signals (story_id, article_id, participant_key, source_id, kind, observed_at)
              VALUES (${story!.id}, ${id}, ${`participant-${id}`}, ${SOURCE}, 'editorial', now() - interval '1 hour')`;
    await publishArticle(id, released());
  }
  await computeHotRanking();
  const rep = (await latestHotRanking())!.entries.find((e) => e.storyId === story!.id)?.representativeItemId;
  assert.ok(rep, "the story is on the board with a representative item");
  const exits = ["/api/v1/hot-topics", "/api/site/hot"];
  for (const url of exits) assert.ok((await get(url)).body.includes(rep!), `${url} shows the item before`);

  await setVisibility(rep!, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
  for (const url of exits) assert.ok(!(await get(url)).body.includes(rep!), `${url} still shows the withdrawn item`);
});

test("blocked editorial evidence no longer inflates heat or participant counts", async () => {
  const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id,title,first_report_at,latest_at)
    VALUES (${randomUUID()},${`FILTER-HOT-${T}`},now()-interval '2 hours',now()) RETURNING id`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id,story_id,title)
    VALUES (${`filter-fact-${T}`},${story!.id},${`FILTER-HOT-${T}`}) RETURNING id`;
  const ids = [await article(),await article(),await article()];
  for (const id of ids) {
    await sql`INSERT INTO fact_articles (fact_id,article_id,role) VALUES (${fact!.id},${id},'report')`;
    await sql`INSERT INTO story_signals (story_id,article_id,participant_key,source_id,kind,observed_at)
      VALUES (${story!.id},${id},${`participant-${id}`},${SOURCE},'editorial',now()-interval '1 hour')`;
    await publishArticle(id,released());
  }
  await computeHotRanking();
  const before = (await latestHotRanking())!.entries.find(e => e.storyId === story!.id)!;
  assert.equal(before.participantCount,3);
  async function block(id: string) {
    await sql`INSERT INTO analyses (article_id,input_revision,origin,relevance,selected)
      VALUES (${id},1,'replay','block',false)`;
    await publishArticle(id);
  }
  await block(ids[0]!);
  await computeHotRanking();
  const after = (await latestHotRanking())!.entries.find(e => e.storyId === story!.id)!;
  assert.equal(after.participantCount,2);
  assert.equal(after.sourceCount,2);
  assert.equal(after.reportCount,2);
  assert.ok(after.heat < before.heat);
  assert.equal((await sql`SELECT article_id FROM story_signals WHERE story_id=${story!.id}`).length,3,"raw evidence stays intact");
  await block(ids[1]!);
  await computeHotRanking();
  assert.ok(!(await latestHotRanking())!.entries.some(e => e.storyId === story!.id),"one public participant is insufficient");
});

test("item pages follow the live rule: unsummarised editorial items keep one, hot_signal items have none", async () => {
  const SIGNAL = `${SOURCE}-signal`;
  await sql`INSERT INTO sources (id, name, kind, tier, participation_mode, site_fulltext, syndicate_fulltext, next_fetch_at)
            VALUES (${SIGNAL}, 'Test signal', 'rss', 'T1', 'hot_signal', true, false, '2100-01-01')`;
  const material = (sourceId: string, name: string) =>
    upsertMaterial({ sourceId, url: `https://example.com/${T}-${name}`, title: `${name} ${T}`, bodyText: BODY, bodyHtml: `<p>${BODY}</p>`, bodyStatus: "ok", via: "fetch", publishedAt: new Date() });
  // An editorial item the model never summarised, and a hot_signal item carrying an imported summary.
  const { articleId: plain } = await material(SOURCE, "plain");
  await publishArticle(plain);
  const { articleId: signal } = await material(SIGNAL, "signal");
  await sql`INSERT INTO analyses (article_id, input_revision, origin, relevance, category, title_zh, summary_zh, score, selected)
            VALUES (${signal}, 1, 'replay', 'pass', 'industry', ${`信号-${T}`}, ${`SIGNAL-SUMMARY-${T}`}, 80, false)`;
  await publishArticle(signal);

  const page = await get(`/api/site/items/${plain}`);
  assert.equal(page.status, 200, "an unsummarised editorial item keeps its page");
  const detail = JSON.parse(page.body) as { summary: string | null; indexable: boolean; markdownAvailable: boolean };
  assert.deepEqual([detail.summary, detail.indexable, detail.markdownAvailable], [null, false, true], "noindex, with its body for export");
  assert.equal((await get(`/items/${plain}/markdown`)).status, 200);
  assert.equal((await get(`/api/site/items/${signal}`)).status, 404, "hot_signal material has no page");
  assert.equal((await get(`/items/${signal}/markdown`)).status, 404);

  const publicId = randomUUID();
  const [story] = await sql<{ id: number }[]>`INSERT INTO stories (public_id, title, first_report_at, latest_at) VALUES (${publicId}, ${`事件-${T}`}, now(), now()) RETURNING id`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title) VALUES (${`f-${T}`}, ${story!.id}, ${`事实-${T}`}) RETURNING id`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${plain}, 'report'), (${fact!.id}, ${signal}, 'report')`;
  const storyPage = await get(`/api/site/stories/${publicId}`);
  assert.equal(storyPage.status, 200, "a story whose only page is unsummarised still has a page");
  assert.ok(storyPage.body.includes(plain), "it lists the unsummarised editorial report");
  assert.ok(!storyPage.body.includes(signal) && !storyPage.body.includes(`SIGNAL-SUMMARY-${T}`), "and not the hot_signal one");
});

test("an early release keeps the selected ledger in order", async () => {
  const x = await article();
  await publishArticle(x, released());
  const y = await article();
  await publishArticle(y); // still behind the release gate
  await setVisibility(x, { visibility: "withdrawn", reason: "test", version: 0 }, "test");
  await sql`UPDATE articles SET grouped_at = now() WHERE id = ${y}`;
  await publishArticle(y); // grouped: released now

  const [entry] = await sql<{ seq: number }[]>`SELECT max(seq)::int AS seq FROM selected_ledger WHERE article_id = ${y}`;
  assert.ok((await effectiveWatermark()) >= entry!.seq, "the sync watermark covers the released item");
  const snapshot = await get("/api/v1/selected/snapshot?fields=minimal&limit=1000");
  assert.ok(snapshot.body.includes(y), "released item is in the snapshot");
  assert.ok(!snapshot.body.includes(x), "withdrawn item is not");
});

test("a withdrawal waiting behind an unreleased item leaves new snapshots at once, and changes still carry both", async () => {
  const x = await article();
  await publishArticle(x, released());
  const y = await article();
  await publishArticle(y); // behind the release gate: the watermark stays before it
  await setVisibility(x, { visibility: "withdrawn", reason: "test", version: 0 }, "test");

  for (const url of ["/api/v1/selected/snapshot?fields=minimal&limit=1000"]) {
    const body = (await get(url)).body;
    assert.ok(!body.includes(x), `${url} still lists the withdrawn item`);
    assert.ok(!body.includes(y), `${url} lists an item before its release`);
  }
  // A client that saved this snapshot's watermark receives y and x's removal once y is released.
  const snapshot = JSON.parse((await get("/api/v1/selected/snapshot?fields=minimal&limit=1000")).body) as { cursor: string };
  await sql`UPDATE articles SET grouped_at = now() WHERE id = ${y}`;
  await publishArticle(y);
  const changes = JSON.parse((await get(`/api/v1/selected/changes?cursor=${encodeURIComponent(snapshot.cursor)}&limit=100`)).body) as {
    changes: Array<{ op: string; id?: string; item?: { id: string } }>;
  };
  const ours = changes.changes.map((c) => `${c.op}:${c.id ?? c.item?.id}`).filter((c) => c.endsWith(x) || c.endsWith(y));
  assert.deepEqual(ours, [`upsert:${y}`, `remove:${x}`]);
});

test("snapshots answer 304 to their own ETag", async () => {
  for (const url of ["/api/v1/selected/snapshot?fields=minimal&limit=1000"]) {
    const first = await get(url);
    assert.ok(first.etag, `${url} has an ETag`);
    assert.equal((await get(url, { "if-none-match": first.etag! })).status, 304, url);
  }
});

test("v1 story retains website content and fallback ordering without the website-only heat reads", async () => {
  const first = await article();
  const second = await article();
  await publishArticle(first, released());
  await publishArticle(second, released());
  const publicId = await storyFor(first);
  const [story] = await sql<{ id: number }[]>`SELECT id FROM stories WHERE public_id = ${publicId}`;
  const [fact] = await sql<{ id: number }[]>`INSERT INTO facts (public_id, story_id, title)
    VALUES (${`v1-development-${T}`}, ${story!.id}, 'Latest development fallback') RETURNING id`;
  await sql`INSERT INTO fact_articles (fact_id, article_id, role) VALUES (${fact!.id}, ${second}, 'report')`;
  await sql`UPDATE publications SET published_at = now() - interval '1 hour' WHERE article_id = ${first}`;
  await sql`UPDATE stories SET first_report_at = NULL, latest_at = NULL WHERE id = ${story!.id}`;
  const site = JSON.parse((await get(`/api/site/stories/${publicId}`)).body);
  const v1 = JSON.parse((await get(`/api/v1/stories/${publicId}`)).body).story;
  assert.deepEqual({ publicId: v1.publicId, title: v1.title, sourceCount: v1.sourceCount, reportCount: v1.reportCount,
    firstReportAt: v1.firstReportAt, latestAt: v1.latestAt, digest: v1.digest, digestUpdatedAt: v1.digestUpdatedAt },
  { publicId: site.publicId, title: site.title, sourceCount: site.sourceCount, reportCount: site.reportCount,
    firstReportAt: site.firstReportAt, latestAt: site.latestAt, digest: site.digest, digestUpdatedAt: site.digestUpdatedAt });
  assert.equal(v1.latest, 'Latest development fallback');
  assert.deepEqual(v1.reports, site.timeline.slice(0, 50).map((r: any) => ({ id: r.id, title: r.title, summary: r.summary,
    source: { name: r.source.name, firstParty: r.source.firstParty }, publishedAt: r.publishedAt,
    links: { aihot: `${config.siteUrl}/items/${r.id}`, original: r.originalUrl } })));
  await sql`UPDATE publications SET visible_after = now() + interval '1 day' WHERE article_id = ${second}`;
  const gated = JSON.parse((await get(`/api/v1/stories/${publicId}`)).body).story;
  assert.deepEqual(gated.reports.map((r: any) => r.id), [first]);
  assert.equal(gated.latest, `FACT-${T}`);
});


test("unchanged republishing preserves freshness, while URL-only changes still reach the projection and ledger", async () => {
  const id = await article();
  await publishArticle(id, released());
  const state = async () => (await sql`SELECT xmin::text AS row_version, updated_at, revision, url FROM publications WHERE article_id = ${id}`)[0]!;
  const before = await state();
  const [ledger] = await sql`SELECT max(seq) AS seq FROM selected_ledger WHERE article_id = ${id}`;
  const unchanged = await publishArticle(id);
  assert.equal(unchanged!.changed, false);
  assert.equal(unchanged!.ledger, null);
  assert.deepEqual({ ...await state() }, { ...before }, "no new tuple or freshness timestamp for identical content");
  assert.equal((await sql`SELECT max(seq) AS seq FROM selected_ledger WHERE article_id = ${id}`)[0]!.seq, ledger!.seq);

  const url = `https://example.com/${T}-corrected`;
  await sql`UPDATE articles SET url = ${url} WHERE id = ${id}`;
  const result = await publishArticle(id);
  assert.equal(result!.changed, false, "URL is deliberately outside the presentation fingerprint");
  assert.equal(result!.ledger, "upsert", "the public URL change is still recorded for sync clients");
  const changed = await state();
  assert.equal(changed.url, url);
  assert.notEqual(changed.row_version, before.row_version);
  assert.ok(changed.updated_at >= before.updated_at);
  assert.equal(changed.revision, before.revision);
});

test("share images keep detail metadata and access rules while conditional reads avoid body hydration", async () => {
  const id = await article();
  await publishArticle(id, released());
  const d = JSON.parse((await get(`/api/site/items/${id}`)).body);
  const kicker = d.category ? CATEGORY_LABELS[d.category as keyof typeof CATEGORY_LABELS] : "AI 动态";
  const source = d.source.name.replace(/（[^）]*）\s*$/, "");
  const date = beijingDate(d.timelineAt);
  const card = { kicker, title: d.title, subtitle: d.summary, meta: `${source} · ${date}`,
    badge: d.selected && d.score !== null ? { value: String(Math.round(d.score)), label: "精选评分" } : null };
  const poster = { url: `${config.siteUrl}/items/${id}`, kicker, title: d.title, summary: d.summary, source, date, score: d.selected ? d.score : null };
  const paths = [[`/og/items/${id}.png`, `"og-${ogEtag(card)}"`], [`/og/posters/${id}.png`, `"poster-${posterEtag(poster)}"`]];
  const queries: string[] = [];
  const previous = sql.options.debug;
  sql.options.debug = (_connection, query) => { queries.push(query); };
  try {
    for (const [path, etag] of paths) {
      const response = await get(path!, { "if-none-match": etag! });
      assert.equal(response.status, 304);
      assert.equal(response.etag, etag);
    }
    assert.equal(queries.length, 2);
    assert.ok(queries.every((q) => !/body_html|body_text|translations|fact_articles/.test(q)), "cards only load their public metadata");
  } finally { sql.options.debug = previous; }
  await sql`UPDATE publications SET visibility = 'summary-only' WHERE article_id = ${id}`;
  assert.equal((await get(paths[0]![0]!, { "if-none-match": paths[0]![1]! })).status, 304, "summary-only pages keep the same allowed share summary");
  await sql`UPDATE publications SET visibility = 'withdrawn' WHERE article_id = ${id}`;
  for (const [path, etag] of paths) assert.equal((await get(path!, { "if-none-match": etag! })).status, 404, "cached ETags never bypass current visibility");
});

test("minimal sync projection preserves snapshot fields, pagination bindings and ordered changes", async () => {
  const id = await article();
  await publishArticle(id, released());
  await publishArticle(await article(), released());
  const full = JSON.parse((await get('/api/v1/selected/snapshot?fields=default&limit=1000')).body);
  const minimal = JSON.parse((await get('/api/v1/selected/snapshot?fields=minimal&limit=1000')).body);
  const project = (i: any) => ({ id: i.id, title: i.title, source: i.source, publishedAt: i.publishedAt,
    discoveredAt: i.discoveredAt, category: i.category, score: i.score, selected: i.selected, links: { aihot: i.links.aihot } });
  assert.deepEqual(minimal.items, full.items.map(project));
  assert.ok(minimal.items.some((i: any) => i.id === id));
  for (const fields of ['default', 'minimal']) {
    const first = JSON.parse((await get(`/api/v1/selected/snapshot?limit=1${fields === 'minimal' ? '&fields=minimal' : ''}`)).body);
    assert.ok(first.nextPage);
    const response = await get(`/api/v1/selected/snapshot?limit=1000&page=${encodeURIComponent(first.nextPage)}`);
    assert.equal(response.status, 200, 'continuations inherit the projection from the page token');
    const next = JSON.parse(response.body);
    assert.equal(next.fields, fields);
    assert.equal(next.cursor, first.cursor);
    assert.equal(next.asOf, first.asOf);
    assert.equal(next.hasMore, false);
    assert.deepEqual([...first.items, ...next.items], fields === 'minimal' ? minimal.items : full.items);
  }
  const firstPage = JSON.parse((await get('/api/v1/selected/snapshot?fields=minimal&limit=1')).body);
  assert.ok(firstPage.nextPage);
  assert.equal((await get(`/api/v1/selected/snapshot?fields=default&page=${encodeURIComponent(firstPage.nextPage)}`)).status, 400, 'page tokens stay bound to the requested projection');
  await sql`UPDATE analyses SET title_zh = 'Updated sync title', summary_zh = ${'large summary '.repeat(200)} WHERE article_id = ${id}`;
  await publishArticle(id, released());
  const getChanges = async (cursor: string) => {
    const response = await get(`/api/v1/selected/changes?cursor=${encodeURIComponent(cursor)}&limit=100`);
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body);
  };
  const fullChanges = await getChanges(full.cursor);
  const minimalChanges = await getChanges(minimal.cursor);
  assert.deepEqual(minimalChanges.changes, fullChanges.changes.map((c: any) => c.op === 'upsert' ? { ...c, item: project(c.item) } : c));
  assert.equal(minimalChanges.changes.find((c: any) => c.item?.id === id)?.item.title, 'Updated sync title');
  await setVisibility(id, { visibility: 'withdrawn', reason: 'sync test', version: 0 }, 'test');
  const removed = await getChanges(minimalChanges.cursor);
  assert.ok(removed.changes.some((c: any) => c.op === 'remove' && c.id === id));
});

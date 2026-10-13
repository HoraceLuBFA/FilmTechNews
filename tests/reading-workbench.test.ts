import { tag } from './setup.ts';
import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { closeDb, sql } from '@aihot/backend/db';
import { upsertMaterial } from '@aihot/backend/content/materials';
import { publishArticle } from '@aihot/backend/publication/publish';
import { fetchItemsByIds, toItemSummary } from '@aihot/backend/publication/items';
import { stopBoss } from '@aihot/backend/jobs/queue';
import { config } from '@aihot/backend/config';
import { readingMetrics } from '@aihot/backend/admin/reading';
import { registerPrivateLog } from '../apps/api/src/routes/private-log.ts';

const T=tag(), source=`reading-${T}`, token='reading-test-token-0123456789abcdef';
process.env.PRIVATE_LOG_API_TOKEN=token;
const app=Fastify({logger:false});registerPrivateLog(app);
const auth={'x-filmtech-log-token':token,'x-filmtech-log-user':'admin'};
const write={...auth,origin:new URL(config.siteUrl).origin,'sec-fetch-site':'same-origin'};
const articles:string[]=[];
const prefix='/api/private-log/reading/';
let sample:string,queue:string,batch:string;
const get=async(path:string)=>app.inject({url:prefix+path,headers:auth});
const patch=async(path:string,payload:object,headers:Record<string,string>=write)=>app.inject({method:'PATCH',url:prefix+path,headers,payload});
async function state() {
  const [r]=await sql`SELECT (SELECT count(*) FROM receipts)::int AS receipts,(SELECT count(*) FROM analyses)::int AS analyses,
    (SELECT count(*) FROM pgboss.job)::int AS jobs,(SELECT jsonb_agg(to_jsonb(p) ORDER BY p.article_id) FROM publications p WHERE p.source_id=${source}) AS publications`;
  return r;
}
before(async()=>{
  await sql`INSERT INTO sources(id,name,kind,tier,participation_mode,site_fulltext) VALUES (${source},'阅读测试','rss','T2','editorial',false)`;
  for(let i=0;i<24;i++) {
    const {articleId}=await upsertMaterial({sourceId:source,url:`https://example.invalid/reading/${T}/${i}`,title:`reading ${i}`,
      bodyText:`<script>danger()</script> Full technical workflow ${i}`,bodyStatus:'ok',via:'fetch',publishedAt:new Date('2020-01-01')});
    articles.push(articleId);
    const scores=i===0?[29,28]:[65,66];
    await sql`INSERT INTO analyses(article_id,input_revision,origin,relevance,category,title_zh,summary_zh,score,selected,output)
      VALUES (${articleId},1,'model','pass','post-color',${`专业材料 ${i}`},'具有制作经验的摘要',${Math.floor((scores[0]!+scores[1]!)/2)},${i!==0},
        ${sql.json({scores,threshold:60} as never)})`;
    await publishArticle(articleId,{releasedAt:new Date('2020-01-01')});
  }
  const response=await patch('open',{target:articles[0]});assert.equal(response.statusCode,200);sample=response.json().sampleId;
});
after(async()=>{await app.close();await stopBoss();await closeDb();delete process.env.PRIVATE_LOG_API_TOKEN;});

test('private material, labels, reports and corrections require the gateway and same-origin writes',async()=>{
  for(const path of ['overview',`samples/${sample}`,'labels','bench']) {
    assert.equal((await app.inject({url:prefix+path})).statusCode,403);
    assert.equal((await get(path)).statusCode,200);
  }
  const payload={version:0,decision:'select',reason:'专业价值',basis:'full'};
  for(const headers of [auth,{...write,origin:'https://other.invalid'},{...write,'sec-fetch-site':'cross-site'}]) assert.equal((await patch(`samples/${sample}`,payload,headers as typeof write)).statusCode,403);
  assert.equal((await patch(`samples/${sample}`,{...payload,selected:true})).statusCode,400);
  const response=await get(`samples/${sample}`);
  assert.match(String(response.headers['cache-control']),/no-store/);
  assert.equal(response.json().snapshot.material.bodyOriginal,'<script>danger()</script> Full technical workflow 0');
  assert.ok(!response.body.includes(token));
});

test('labels, reason edits, conflicts and undo preserve every public result and request queue',async()=>{
  const before=await state();
  let response=await patch(`samples/${sample}`,{version:0,decision:'select',reason:'跨部门制作经验；教学价值',basis:'original'});
  assert.equal(response.statusCode,200);assert.equal(response.json().version,1);
  assert.equal((await patch(`samples/${sample}`,{version:0,decision:'reject',reason:'过期',basis:'summary'})).statusCode,409);
  response=await patch(`samples/${sample}`,{version:1,decision:'select',reason:'修订理由',basis:'full'});
  assert.equal(response.statusCode,200);assert.equal(response.json().version,2);
  response=await patch(`samples/${sample}/undo`,{version:2});assert.equal(response.statusCode,200);
  assert.equal(response.json().reason,'跨部门制作经验；教学价值');assert.equal(response.json().basis,'original');
  assert.equal((await patch(`samples/${sample}/undo`,{version:3})).statusCode,409,'undo is not silently a redo');
  assert.deepEqual(await state(),before);
  assert.equal((await get(`samples/${sample}`)).json().history.length,3);
});

test('sampling requests are idempotent, queue order persists, skips are not labels',async()=>{
  queue=randomUUID();const before=await state();
  const results=await Promise.all([patch('queues/'+queue,{size:20,mode:'mixed'}),patch('queues/'+queue,{size:20,mode:'mixed'})]);
  for(const r of results) assert.equal(r.statusCode,200,r.body);
  const first=(await get('queues/'+queue)).json();assert.equal(first.items.length,20);
  const skipped=first.items[0].sample_id;
  assert.equal((await patch(`queues/${queue}/position`,{position:1,skipId:skipped})).statusCode,200);
  const second=(await get('queues/'+queue)).json();assert.equal(second.position,1);assert.equal(second.items[0].skipped,true);
  assert.equal(second.items[0].decision,null);assert.deepEqual(second.items.map((i:any)=>i.sample_id),first.items.map((i:any)=>i.sample_id));
  assert.equal((await patch(`queues/${queue}/position`,{position:100})).statusCode,400);
  assert.deepEqual(await state(),before);
});

test('frozen batches and SelectBench history comparison are immutable and atomic without model or publication changes',async()=>{
  const other=(await patch('open',{target:articles[1]})).json().sampleId;
  assert.equal((await patch(`samples/${other}`,{version:0,decision:'either',reason:'两种选择均合理',basis:'summary'})).statusCode,200);
  batch=randomUUID();const before=await state();
  assert.equal((await patch('batches/'+batch,{title:'第一批校准'})).statusCode,200);
  const exported=(await get(`batches/${batch}/export`)).body.trim().split('\n').map(x=>JSON.parse(x));
  assert.equal(exported.length,2);assert.ok(exported.some(x=>x.gold.decision==='either'));
  const current=(await get(`samples/${sample}`)).json();
  await patch(`samples/${sample}`,{version:current.version,decision:'reject',reason:'之后修改',basis:'full'});
  assert.deepEqual((await get(`batches/${batch}/export`)).body.trim().split('\n').map(x=>JSON.parse(x)),exported);
  const reports=await Promise.all([patch(`batches/${batch}/report`,{}),patch(`batches/${batch}/report`,{})]);
  for(const r of reports) assert.equal(r.statusCode,200,r.body);
  assert.equal(reports[0]!.json().runId,reports[1]!.json().runId);
  const run=(await get('bench/'+reports[0]!.json().runId)).json();
  assert.equal(run.rows.length,2);assert.equal(run.run.split,'stored');
  const summary=run.run.summary['历史评分对照'];assert.equal(summary.fn,1);assert.equal(summary.either,1);assert.equal(summary.decisive,1);
  assert.equal(summary.sweep.length,26);assert.equal(run.rows.find((x:any)=>x.gold==='select').by_model['历史评分对照'].score,28.5);
  assert.deepEqual(await state(),before);
});

test('manual correction affects only the explicit article, retains AI scores, labels manual provenance and restores automatically',async()=>{
  const before=await state();
  const response=await patch(`articles/${articles[0]}/correction`,{revision:1,version:0,score:75,selected:true,reason:'制作组织经验值得精选'});
  assert.equal(response.statusCode,200,response.body);
  const after=await state();assert.equal(after.receipts,before.receipts);assert.equal(after.analyses,before.analyses);assert.equal(after.jobs,before.jobs);
  const map=await fetchItemsByIds([articles[0]!]);const item=toItemSummary(map.get(articles[0]!)!);
  assert.equal(item.score,75);assert.equal(item.selected,true);assert.equal(item.scoreOrigin,'manual');
  const [j]=await sql`SELECT score,output FROM analyses WHERE article_id=${articles[0]!}`;
  assert.equal(j.score,28);assert.deepEqual(j.output.scores,[29,28]);
  assert.deepEqual(after.publications.filter((x:any)=>x.article_id!==articles[0]),before.publications.filter((x:any)=>x.article_id!==articles[0]));
  assert.equal((await patch(`articles/${articles[0]}/correction`,{revision:1,version:0,score:20,selected:false,reason:'过期设置'})).statusCode,409);
  assert.equal((await patch(`articles/${articles[0]}/correction`,{revision:1,version:1,score:null,selected:null,reason:'恢复 AI 判断'})).statusCode,200);
  const restored=toItemSummary((await fetchItemsByIds([articles[0]!])).get(articles[0]!)!);assert.equal(restored.score,28);assert.equal(restored.selected,false);assert.equal(restored.scoreOrigin,undefined);
  assert.equal((await patch(`articles/${articles[0]}/correction`,{revision:1,version:2,score:null,selected:null,reason:'中文'.repeat(500)})).statusCode,200,'1000 Chinese characters fit the form and the byte limit');
});

test('new article revisions never rewrite old material snapshots and stale correction is refused',async()=>{
  const old=(await get(`samples/${sample}`)).json();
  await upsertMaterial({sourceId:source,url:`https://example.invalid/reading/${T}/0`,title:'new title',bodyText:'new technical details',bodyStatus:'ok',via:'fetch',publishedAt:new Date('2020-01-01')});
  const reread=(await get(`samples/${sample}`)).json();assert.equal(reread.currentRevision,2);assert.deepEqual(reread.snapshot,old.snapshot);
  assert.equal((await patch(`articles/${articles[0]}/correction`,{revision:1,version:2,score:80,selected:true,reason:'旧材料'})).statusCode,409);
  const fresh=(await patch('open',{target:articles[0]})).json();assert.notEqual(fresh.sampleId,sample);
  assert.equal((await get(`samples/${fresh.sampleId}`)).json().snapshot.material.bodyOriginal,'new technical details');
  const historical=await patch('open',{target:articles[0],revision:1});assert.equal(historical.statusCode,200);assert.equal(historical.json().sampleId,sample);
});

test('either and missing AI outputs cannot inflate calibration accuracy',()=>{
  const m=readingMetrics([{gold:'select',decision:'select'},{gold:'select',decision:null},{gold:'reject',decision:'reject'},{gold:'either',decision:null}]);
  assert.equal(m.accuracy,1);assert.equal(m.completeAccuracy,2/3);assert.equal(m.coverage,2/3);assert.equal(m.either,1);assert.equal(m.goldSelectRate,2/3);
});

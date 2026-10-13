import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { ARTICLE_ID_PATTERN } from "@aihot/contracts/taxonomy";
import { CATEGORIES } from "@aihot/industry/taxonomy";
import {
  ReadingError, openReadingArticle, readingSample, saveReadingLabel, createReadingQueue, readingQueues, readingQueue,
  moveReadingQueue, readingLabels, createReadingBatch, readingBatches, exportReadingBatch, readingReport, correctReadingArticle,
} from "@aihot/backend/admin/reading";
import { listSelectBenchRuns, selectBenchRun } from "@aihot/backend/admin/selectbench";
import { Conflict } from "@aihot/backend/admin/sources";
import { sendProblem } from "../http/respond.ts";

const id = z.string().regex(/^[a-zA-Z0-9_-]{8,80}$/);
const version = z.number().int().nonnegative();
const actor = "private-log:admin";
const params = (req: FastifyRequest) => z.object({ id }).parse(req.params).id;
const handle = (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => async (req: FastifyRequest, reply: FastifyReply) => {
  try { return await fn(req, reply); }
  catch (error) {
    if (error instanceof z.ZodError) return sendProblem(req,reply,{status:400,code:"invalid_request",detail:"请检查输入内容、版本或筛选范围。"});
    if (error instanceof Conflict || error instanceof ReadingError) return sendProblem(req,reply,{status:error instanceof Conflict ? 409 : error.status,code:"reading_error",detail:error.message});
    throw error;
  }
};

/** Registered inside the existing private-log authentication scope; writes use its same-origin PATCH guard. */
export function registerPrivateReading(app: FastifyInstance) {
  app.get("/reading/overview",handle(async () => {
    const [queues,batches]=await Promise.all([readingQueues(),readingBatches()]);
    return {queues,categories:CATEGORIES,batches};
  }));
  app.patch("/reading/open",{bodyLimit:4096},handle(async req => {
    const b=z.object({target:z.string().trim().min(1).max(1000),revision:z.number().int().min(1).max(2147483647).optional()}).strict().parse(req.body);
    return openReadingArticle(b.target,b.revision);
  }));
  app.get("/reading/samples/:id",handle(async req => readingSample(params(req))));
  app.patch("/reading/samples/:id",{bodyLimit:4096},handle(async req => {
    const b=z.object({version,decision:z.enum(['select','reject','either']).nullable(),reason:z.string().trim().max(1000),basis:z.enum(['full','summary','original'])}).strict().parse(req.body);
    return saveReadingLabel(params(req),b.version,{decision:b.decision,reason:b.reason,basis:b.basis},actor);
  }));
  app.patch("/reading/samples/:id/undo",{bodyLimit:512},handle(async req => {
    const b=z.object({version}).strict().parse(req.body);
    return saveReadingLabel(params(req),b.version,{decision:null,reason:'',basis:'full'},actor,true);
  }));
  app.patch("/reading/queues/:id",{bodyLimit:2048},handle(async req => {
    const b=z.object({size:z.union([z.literal(20),z.literal(50),z.literal(100)]),mode:z.enum(['mixed','boundary']),
      category:z.enum(CATEGORIES.map(c=>c.key) as [string,...string[]]).optional(),title:z.string().trim().min(1).max(100).optional()}).strict().parse(req.body);
    return createReadingQueue(params(req),b);
  }));
  app.get("/reading/queues/:id",handle(async req => readingQueue(params(req))));
  app.patch("/reading/queues/:id/position",{bodyLimit:512},handle(async req => {
    const b=z.object({position:z.number().int().nonnegative(),skipId:id.optional()}).strict().parse(req.body);
    return moveReadingQueue(params(req),b.position,b.skipId);
  }));
  app.get("/reading/labels",handle(async req => {
    const q=z.object({decision:z.enum(['select','reject','either']).optional(),q:z.string().max(200).optional(),page:z.coerce.number().int().min(1).max(10000).default(1)}).strict().parse(req.query);
    return readingLabels(q);
  }));
  app.patch("/reading/batches/:id",{bodyLimit:1024},handle(async req => {
    const b=z.object({title:z.string().trim().min(1).max(100),queueId:id.optional()}).strict().parse(req.body);
    return createReadingBatch(params(req),b.title,b.queueId);
  }));
  app.get("/reading/batches/:id/export",handle(async (req,reply) => {
    const batchId=params(req),rows=await exportReadingBatch(batchId);
    return reply.header('Content-Disposition',`attachment; filename="${batchId}.jsonl"`).type('application/x-ndjson; charset=utf-8').send(rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
  }));
  app.patch("/reading/batches/:id/report",{bodyLimit:512},handle(async req => {
    z.object({}).strict().parse(req.body??{});
    return readingReport(params(req),actor);
  }));
  app.get("/reading/bench",handle(async () => ({runs:await listSelectBenchRuns()})));
  app.get("/reading/bench/:id",handle(async req => {
    const q=z.object({model:z.string().max(100).optional(),outcome:z.enum(['fp','fn','tp','tn','either','error']).optional(),stratum:z.string().max(100).optional(),disagree:z.enum(['0','1']).optional()}).strict().parse(req.query);
    const data=await selectBenchRun(params(req),{...q,disagree:q.disagree==='1'});
    if (!data) throw new ReadingError(404,'没有找到这次评测。');
    return data;
  }));
  app.patch("/reading/articles/:id/correction",{bodyLimit:4096},handle(async req => {
    const articleId=(req.params as {id:string}).id;
    if(!ARTICLE_ID_PATTERN.test(articleId)) throw new ReadingError(400,'文章编号无效。');
    const b=z.object({revision:z.number().int().positive(),version,score:z.number().int().min(0).max(100).nullable(),selected:z.boolean().nullable(),reason:z.string().trim().min(1).max(1000)}).strict().parse(req.body);
    return correctReadingArticle(articleId,b,actor);
  }));
}

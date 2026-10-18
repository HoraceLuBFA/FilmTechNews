import { tag } from "./setup.ts";
import type * as RepairBroker from "../scripts/filmtech-repair-receipt.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { closeDb, sql } from "@aihot/backend/db";

const T=tag(), incidentId=`repair-test-${T}`, inputHash="a".repeat(64);
let originalBudget: {per_minute:number;per_hour:number;per_day:number}|undefined;
before(async()=>{
  [originalBudget]=await sql`SELECT per_minute,per_hour,per_day FROM budgets WHERE service='llm'`;
  await sql`INSERT INTO budgets(service,per_minute,per_hour,per_day) VALUES('llm',100000,100000,100000)
    ON CONFLICT(service) DO UPDATE SET per_minute=100000,per_hour=100000,per_day=100000`;
});
after(async()=>{
  await sql`DELETE FROM receipts WHERE subject LIKE ${`repair:${incidentId}%`}`;
  await sql`DELETE FROM sources WHERE id=${`repair-source-${T}`}`;
  if(originalBudget)await sql`UPDATE budgets SET per_minute=${originalBudget.per_minute},per_hour=${originalBudget.per_hour},per_day=${originalBudget.per_day} WHERE service='llm'`;
  else await sql`DELETE FROM budgets WHERE service='llm'`;
  await closeDb();
});

async function broker(request: object, outcome: "valid"|"unknown"="valid", enabled=true) {
  const child=spawn(process.execPath,["scripts/filmtech-repair-receipt.ts"],{env:{...process.env,FILMTECH_REPAIR_ENABLED:enabled?"true":"false",MODEL_CALLS_ENABLED:"false",COLLECT_ENABLED:"false",LLM_HOURLY_CALL_LIMIT:"0",LLM_MAX_CONCURRENT_CALLS:"0"},stdio:["pipe","pipe","pipe"]});
  let claims=0,recorded:any,error:any;
  const ended=new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
  const timer=setTimeout(()=>child.kill('SIGKILL'),15000);
  const frames=createInterface({input:child.stdout,crlfDelay:Infinity});child.stderr.on('data',()=>{});child.stdin.on('error',()=>{});
  child.stdin.write(JSON.stringify(request)+'\n');
  for await(const line of frames){
    const frame=JSON.parse(line);
    if(frame.event==='claimed'){
      claims++;
      child.stdin.write(JSON.stringify(outcome==='unknown'?{event:'failed'}:{event:'result',content:JSON.stringify({decision:'inspect',diagnosis:'回执测试',actions:[],files:[],readFiles:[]}),usage:{input_tokens:3,output_tokens:2}})+'\n');
    }else if(frame.event==='recorded'){recorded=frame;child.stdin.write('{"event":"accepted"}\n');}
    else if(frame.event==='error'){error=frame;child.stdin.end();}
    else if(frame.event==='finished')child.stdin.end();
  }
  const code=await ended;clearTimeout(timer);return{claims,recorded,error,code};
}
test('repair model is claimed through a budgeted receipt before the host sends it, then reused',async()=>{
  const request={operation:'model',incidentId,round:1,inputHash};
  const first=await broker(request);assert.equal(first.code,0);assert.equal(first.claims,1);
  const second=await broker(request);assert.equal(second.code,0);assert.equal(second.claims,0);assert.equal(second.recorded.reused,true);
  const [receipt]=await sql`SELECT id,status,model,purpose,request FROM receipts WHERE id=${first.recorded.receiptId}`;
  assert.equal(receipt.status,'completed');assert.equal(receipt.model,'gpt-6.1-sol');assert.equal(receipt.purpose,'ops_repair');assert.equal(receipt.request.reasoningEffort,'high');
  const [usage]=await sql`SELECT count(*)::int AS n FROM receipt_attempts WHERE receipt_id=${receipt.id}`;assert.equal(usage.n,1);
});
test('unknown maintenance outcome remains unknown and cannot make another model call',async()=>{
  const request={operation:'model',incidentId:incidentId+'-unknown',round:1,inputHash};
  const first=await broker(request,'unknown');assert.equal(first.code,1);assert.equal(first.claims,1);
  const again=await broker(request);assert.equal(again.claims,0);assert.equal(again.error.kind,'ReceiptUnknownError');
  const [receipt]=await sql`SELECT status,attempts FROM receipts WHERE subject=${`repair:${incidentId}-unknown`}`;
  assert.equal(receipt.status,'unknown');assert.equal(receipt.attempts,1);
});
test('closed maintenance gate and exhausted budget do not claim a request',async()=>{
  const request={operation:'model',incidentId:incidentId+'-blocked',round:1,inputHash};
  assert.equal((await broker(request,'valid',false)).claims,0);
  await sql`UPDATE budgets SET per_minute=0 WHERE service='llm'`;
  try{const result=await broker(request);assert.equal(result.claims,0);assert.equal(result.error.kind,'BudgetExceededError');}
  finally{await sql`UPDATE budgets SET per_minute=100000 WHERE service='llm'`;}
});
test('a permission-denied source cannot be retried by the repair broker',async()=>{
  const id=`repair-source-${T}`;
  await sql`INSERT INTO sources(id,name,kind,tier,fail_count,last_error,next_fetch_at) VALUES(${id},'Repair source test','rss','T1',3,'HTTP 403','2100-01-01')`;
  const result=await broker({operation:'action',type:'retry_source',target:id});assert.equal(result.code,1);assert.equal(result.claims,0);
});

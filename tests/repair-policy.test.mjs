import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,writeFile,mkdir,symlink,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RepairController } from '../scripts/filmtech-repair.mjs';
import { validatePlan,editableFile,readableFile,redact,mailFor,repaired,currentIssues,sha256,publicRepairSummary,diagnosisBlocked } from '../scripts/lib/repair-policy.mjs';
import { sourceFile,atomicJson,readJson,command } from '../scripts/lib/repair-host.mjs';
import { fingerprint } from '../scripts/lib/repair-deploy.mjs';

test('deployment compares environment values independently of Docker entry ordering',()=>{
  const c={Config:{Env:['A=one','B=two'],Cmd:['node','main.ts'],Entrypoint:['node'],User:'node',WorkingDir:'/app'},HostConfig:{ReadonlyRootfs:false}};
  const reordered=structuredClone(c);reordered.Config.Env.reverse();
  assert.equal(fingerprint(c),fingerprint(reordered));
  reordered.Config.Env[0]='B=changed';assert.notEqual(fingerprint(c),fingerprint(reordered));
  const changed=structuredClone(c);changed.HostConfig.ReadonlyRootfs=true;assert.notEqual(fingerprint(c),fingerprint(changed));
});

const plan=(overrides={})=>({decision:'repair',diagnosis:'具体故障及证据',actions:[{type:'generate_report',target:'daily:2026-10-18'}],files:[],readFiles:[],...overrides});
test('host output preserves UTF-8 characters split across stream chunks',async()=>{
  const script=`const b=Buffer.from(JSON.stringify({text:'日报修复完成'}));let n=0;const step=()=>{if(n<b.length){process.stdout.write(b.subarray(n,n+1));n++;setTimeout(step,1);}};step();`;
  assert.equal(JSON.parse((await command([process.execPath,'-e',script])).stdout).text,'日报修复完成');
});
function harness(options={}) {
  let now=Date.now(),healthy=options.healthy??false;
  const seen={plans:0,operations:0,rollbacks:0,smokes:0,mails:[],states:[],codes:0};
  const snapshot=()=>({guard:{at:new Date(now).toISOString(),services:{api:true,worker:true,db:true,codex:true},db_ok:true,http_ok:true,log_protected:true,
    expected_reports:{daily:'2026-10-18'},report_presence:{daily:healthy},problems:healthy?[]:['日报未按期生成']},
    latest:{at:new Date(now).toISOString(),problems:healthy?[]:['日报未按期生成']}});
  const io={now:()=>now,sleep:async ms=>{now+=ms;},doctor:async()=>snapshot(),diagnostics:async()=>({}),source:async file=>({path:file,sha256:'a'.repeat(64),content:'source'}),
    editions:async()=>healthy,smoke:async()=>{seen.smokes++;if(options.smokeFails)throw Error('public check failed');},
    save:async state=>{seen.states.push(structuredClone(state));},accept:async()=>{},rollback:async()=>{seen.rollbacks++;},
    plan:async()=>{seen.plans++;if(options.modelFails)throw Error('outcome unknown');return validatePlan(options.plan??plan());},
    operation:async()=>{seen.operations++;if(!options.neverRecovers)healthy=true;},code:async()=>{seen.codes++;if(!options.neverRecovers)healthy=true;},
    mail:async message=>{seen.mails.push(message);if(options.mailFails&&seen.mails.length===1)throw Error('SMTP unavailable');return true;}};
  const controller=new RepairController({notifySuccess:true,logUrl:'https://example.invalid/log/'},io);
  return {controller,seen,io,advance:ms=>{now+=ms;},setHealthy:v=>{healthy=v;},snapshot};
}
async function confirmed(h) { await h.controller.tick();h.advance(120_000);await h.controller.tick(); }

function receiptHarness(overrides={}) {
  const h=harness(),base=h.io.doctor;
  let status={pending:1,totalUnknown:1,eligible:0,cooling:1,manual:0,linkedFailed:1,unrelatedFailed:0,
    recentUnknown:1,recentReleased:0,recentFailed:0,controlled:true,nextEligibleAt:new Date(h.io.now()+1800_000).toISOString(),...overrides};
  h.io.doctor=async()=>{const s=await base();if(s.guard.problems.length){
    s.guard.problems=s.latest.problems=['本小时模型调用连续失败或存在未知结果','有失败材料尚未恢复，请检查处理队列'];
    s.guard.queue={failed:1};s.guard.usage={unknown_hour:1};s.guard.report_presence={daily:true};
  }return s;};
  h.io.recoveryStatus=async()=>status;
  h.io.recover=async()=>{h.seen.recoveries=(h.seen.recoveries??0)+1;h.setHealthy(true);status={...status,pending:0,eligible:0,cooling:0,linkedFailed:0,recentUnknown:0,recentReleased:1};return {released:1,requeued:1};};
  return {...h,setStatus:v=>{status={...status,...v};}};
}
test('known receipt cooldown waits beyond the code-repair deadline with zero model requests',async()=>{
  const h=receiptHarness();await confirmed(h);
  assert.equal(h.controller.state.active.stage,'waiting_recovery');assert.equal(h.seen.plans,0);assert.equal(h.seen.recoveries??0,0);
  h.advance(2*3600_000);await h.controller.tick();
  assert.equal(h.controller.state.active.stage,'waiting_recovery');assert.equal(h.seen.plans,0);
  h.setStatus({eligible:1,cooling:0});await h.controller.tick();
  assert.equal(h.seen.recoveries,1);assert.equal(h.seen.smokes,0);
  h.advance(60_000);await h.controller.tick();
  assert.equal(h.controller.state.active.stage,'recovered');assert.equal(h.seen.smokes,1);assert.equal(h.seen.plans,0);
});
test('legacy escalated receipt incidents migrate to waiting without resetting history or diagnosis breaker',async()=>{
  const h=receiptHarness();await h.controller.tick();h.advance(120_000);
  const date=new Date(h.io.now()-86400_000).toISOString();
  h.controller.state.history=Array.from({length:3},(_,n)=>({id:`old-${n}`,attemptedAt:date,stage:'recovered',autoFailed:true}));
  Object.assign(h.controller.state.active,{stage:'escalated',autoFailed:true,finishedAt:date,attemptedAt:date});
  await h.controller.tick();assert.equal(h.controller.state.active.stage,'waiting_recovery');
  assert.equal(h.controller.state.active.autoFailed,true);assert.equal(h.controller.state.active.attemptedAt,date);
  assert.equal(publicRepairSummary(h.controller.state,h.io.now()).diagnosis.state,'stopped');
  h.setStatus({eligible:1,cooling:0});await h.controller.tick();h.advance(60_000);await h.controller.tick();
  assert.equal(h.controller.state.active.stage,'recovered');assert.equal(h.controller.state.active.autoFailed,true);
  assert.match(diagnosisBlocked(h.controller.state,h.io.now()),/熔断/);assert.equal(h.seen.plans,0);
});
test('new non-receipt faults leave waiting and confirm afresh without resending an old diagnosis',async()=>{
  const h=receiptHarness();await confirmed(h);const base=h.io.doctor;
  Object.assign(h.controller.state.active,{attemptedAt:new Date(h.io.now()).toISOString(),autoFailed:true});
  h.io.doctor=async()=>{const s=await base();s.guard.problems=[...s.guard.problems,'来源调度超过十五分钟未成功'];return s;};
  await h.controller.tick();assert.equal(h.controller.state.active.stage,'observing');assert.equal(h.seen.plans,0);
  h.advance(120_000);await h.controller.tick();assert.equal(h.controller.state.active.stage,'escalated');
  assert.equal(h.seen.plans,0);assert.match(h.controller.state.active.result,/不重发/);
});
test('a transient new fault after a long receipt wait closes through fresh independent checks',async()=>{
  const h=receiptHarness();await confirmed(h);h.advance(2*3600_000);
  h.controller.state.active.recoveryRequeued=1;
  const base=h.io.doctor;let additional=true;
  h.io.doctor=async()=>{const s=await base();if(additional)s.guard.problems=[...s.guard.problems,'来源调度超过十五分钟未成功'];return s;};
  await h.controller.tick();assert.equal(h.controller.state.active.stage,'observing');
  additional=false;h.setHealthy(true);h.advance(120_000);await h.controller.tick();
  assert.equal(h.seen.smokes,0);assert.equal(h.controller.state.active.stage,'waiting_recovery');
  h.advance(60_000);await h.controller.tick();assert.equal(h.controller.state.active.stage,'recovered');
  assert.equal(h.seen.smokes,1);assert.equal(h.seen.plans,0);
});
test('unrelated failures and unavailable independent checks cannot be hidden by receipt waiting',async()=>{
  for(const mode of ['unrelated','checker','service']){
    const h=receiptHarness(mode==='unrelated'?{unrelatedFailed:1,linkedFailed:0,controlled:false}:{});
    if(mode!=='unrelated'){const base=h.io.doctor;h.io.doctor=async()=>{const s=await base();if(mode==='checker')s.latest.at='2000-01-01';else{s.guard.services.worker=false;s.guard.problems.push('worker 服务不可用');}return s;};}
    await confirmed(h);assert.notEqual(h.controller.state.active.stage,'waiting_recovery',mode);
  }
});
test('known manual receipt limits do not spend a diagnosis or grant recovery permission',async()=>{
  const h=receiptHarness({manual:1,cooling:0,controlled:false});await confirmed(h);
  assert.equal(h.controller.state.active.stage,'escalated');assert.equal(h.seen.plans,0);assert.equal(h.seen.recoveries??0,0);
  assert.match(h.controller.state.active.result,/超出当前自动恢复条件/);
});
test('current diagnosis readiness follows the breaker and the live incident after a recovered incident',()=>{
  const now=Date.now(), attemptedAt=new Date(now-86400_000).toISOString();
  const old={stage:'recovered',attemptedAt,autoFailed:true,issues:[],diagnostic:{state:'stopped',reason:'old failure'}};
  const state={history:[old,old,{...old,failureKind:'budget'}],active:null,outbox:[]};
  assert.deepEqual(publicRepairSummary(state,now).diagnosis,{state:'idle',reason:null});
  state.active=old;
  assert.deepEqual(publicRepairSummary(state,now).diagnosis,{state:'idle',reason:null});
  state.active={...old,stage:'escalated'};
  assert.deepEqual(publicRepairSummary(state,now).diagnosis,old.diagnostic);
  state.active=null;
  state.history=[old,old,old];
  assert.equal(publicRepairSummary(state,now).diagnosis.state,'stopped');
});
test('budget rejection is distinguished while the daily event limit and other failures remain bounded',async()=>{
  const h=harness();h.io.plan=async()=>{throw Object.assign(Error('repair broker: BudgetExceededError'),{code:'BudgetExceededError'});};
  await confirmed(h);assert.equal(h.controller.state.active.failureKind,'budget');
  const yesterday=new Date(h.io.now()-86400_000).toISOString();
  const history=Array.from({length:3},()=>({...h.controller.state.active,attemptedAt:yesterday}));
  assert.equal(diagnosisBlocked({history},h.io.now()),null);
  for(const x of history)x.attemptedAt=new Date(h.io.now()).toISOString();
  assert.match(diagnosisBlocked({history},h.io.now()),/每日/);
});
test('public repair status whitelists recovery fields and does not publish diagnosis evidence',async()=>{
  const h=receiptHarness();await confirmed(h);h.controller.state.recovery.secret='private';h.controller.state.active.diagnosis='raw model evidence';
  const s=publicRepairSummary(h.controller.state,h.io.now());
  assert.equal(s.stage,'waiting_recovery');assert.equal(s.recovery.cooling,1);assert.equal(s.fixedRecovery.state,'waiting');
  assert.ok(s.issues.includes('有失败材料尚未恢复，请检查处理队列'));assert.equal(s.events.at(-1).id,s.incidentId);
  assert.equal(s.recovery.secret,undefined);assert.ok(!JSON.stringify(s).includes('raw model evidence'));
});

test('completed incidents do not publish stale recovery counters or scan errors as current waiting',()=>{
  const event={id:'completed',stage:'recovered',startedAt:'2026-10-21T08:00:00Z',finishedAt:'2026-10-21T09:00:00Z',issues:['原异常']};
  for(const active of [event,null]){
    const state={active,history:active?[]:[event],outbox:[],recovery:{pending:1,eligible:1,cooling:1,manual:1},
      receiptRecovery:{running:true,error:'old scan failure',attemptedAt:Date.parse(event.startedAt)}};
    const original=JSON.stringify(state),summary=publicRepairSummary(state,Date.parse(event.finishedAt));
    assert.equal(summary.stage,'recovered');assert.equal(summary.recovery,null);assert.equal(summary.degradation,null);
    assert.deepEqual(summary.fixedRecovery,{state:'idle',checkedAt:null,nextCheckAt:null});
    assert.deepEqual(summary.issues,['原异常']);assert.equal(summary.events.at(-1).stage,'recovered');
    assert.equal(JSON.stringify(state),original,'historical recovery evidence is retained');
  }
});

test('verified receipt recovery refreshes the display once after saving success without repeating notification or diagnosis',async()=>{
  const h=receiptHarness();let refreshes=0;
  h.io.refresh=async()=>{refreshes++;assert.equal(h.seen.states.at(-1).active.stage,'recovered');};
  await confirmed(h);assert.equal(refreshes,0);
  h.setStatus({eligible:1,cooling:0});await h.controller.tick();assert.equal(refreshes,0);
  h.advance(60_000);await h.controller.tick();assert.equal(refreshes,1);
  assert.equal(h.seen.plans,0);assert.equal(h.seen.smokes,1);assert.equal(h.seen.mails.length,1);
  await h.controller.tick();await h.controller.tick();assert.equal(refreshes,1);assert.equal(h.seen.mails.length,1);
});

test('later independently observed recovery refreshes the archived event without making another repair attempt',async()=>{
  const h=harness({modelFails:true});await confirmed(h);let refreshes=0;
  h.io.refresh=async()=>{refreshes++;const saved=h.seen.states.at(-1);assert.equal(saved.active,null);assert.equal(saved.history.at(-1).stage,'recovered');};
  h.setHealthy(true);await h.controller.tick();assert.equal(refreshes,0);
  h.advance(60_000);await h.controller.tick();assert.equal(refreshes,1);
  assert.equal(h.seen.plans,1);assert.equal(h.seen.mails.length,2);
  await h.controller.tick();assert.equal(refreshes,1);assert.equal(h.seen.mails.length,2);
});

test('display refresh failure retains verified recovery and uses periodic sampling without a new diagnosis',async()=>{
  const h=receiptHarness();let refreshes=0;h.io.refresh=async()=>{refreshes++;throw Error('sample service unavailable');};
  await confirmed(h);h.setStatus({eligible:1,cooling:0});await h.controller.tick();h.advance(60_000);await h.controller.tick();
  assert.equal(refreshes,1);assert.equal(h.controller.state.active.stage,'recovered');
  assert.match(h.controller.state.active.checks.at(-1),/展示采样刷新失败/);
  assert.equal(h.seen.plans,0);assert.equal(h.seen.mails.length,1);assert.match(h.seen.mails[0].subject,/已自动恢复/);
  await h.controller.tick();assert.equal(refreshes,1);assert.equal(h.seen.plans,0);
});

test('persistent model degradation starts at 135 minutes and keeps released recent failures visible',()=>{
  const now=Date.parse('2026-10-21T08:00:00Z'),since=new Date(now-135*60_000).toISOString();
  const state={active:{stage:'waiting_recovery',waitingSince:since},history:[],outbox:[],
    recovery:{controlled:true,manual:0,unrelatedFailed:0,recentUnknown:1,recentReleased:0,secret:'private'}};
  const original=JSON.stringify(state);
  for(const elapsed of [30*60_000,120*60_000,135*60_000-1]){
    const shorter={...state,active:{...state.active,waitingSince:new Date(now-elapsed).toISOString()}};
    assert.equal(publicRepairSummary(shorter,now).degradation,null);
  }
  assert.deepEqual(publicRepairSummary(state,now).degradation,{state:'persistent_model_failures',since,
    elapsedMinutes:135,recentUnknown:1,recentReleased:0});
  assert.equal(JSON.stringify(state),original,'public status is observational');
  state.recovery.recentUnknown=0;state.recovery.recentReleased=1;
  const released=publicRepairSummary(state,now).degradation;
  assert.equal(released.state,'persistent_model_failures');
  assert.equal(released.recentUnknown+released.recentReleased,1);
  assert.deepEqual(Object.keys(released).sort(),['elapsedMinutes','recentReleased','recentUnknown','since','state']);
});

test('degradation clears after recovery and is absent for missing or unrelated evidence',()=>{
  const now=Date.parse('2026-10-21T08:00:00Z');
  const base={active:{stage:'waiting_recovery',waitingSince:new Date(now-3*3600_000).toISOString()},history:[],outbox:[],
    recovery:{controlled:true,manual:0,unrelatedFailed:0,recentUnknown:1,recentReleased:0}};
  for(const stage of ['observing','escalated','recovered'])assert.equal(publicRepairSummary({...base,active:{...base.active,stage}},now).degradation,null);
  for(const waitingSince of [undefined,null,'invalid',new Date(now+60_000).toISOString()])
    assert.equal(publicRepairSummary({...base,active:{...base.active,waitingSince}},now).degradation,null);
  for(const recovery of [{...base.recovery,controlled:false},{...base.recovery,manual:1},{...base.recovery,unrelatedFailed:1},
    {...base.recovery,recentUnknown:0,recentReleased:0},{...base.recovery,recentUnknown:undefined},
    {...base.recovery,recentUnknown:-1},{...base.recovery,recentReleased:'1'},null])
    assert.equal(publicRepairSummary({...base,recovery},now).degradation,null);
  assert.equal(publicRepairSummary({...base,active:null,history:[{...base.active,stage:'recovered'}]},now).degradation,null);
});

test('persistent waiting status adds no diagnosis, recovery permission, notification or controller stage',async()=>{
  const h=receiptHarness();await confirmed(h);h.advance(135*60_000);await h.controller.tick();
  const before=JSON.stringify(h.controller.state),summary=publicRepairSummary(h.controller.state,h.io.now());
  assert.equal(summary.degradation.state,'persistent_model_failures');
  assert.equal(summary.stage,'waiting_recovery');assert.equal(summary.fixedRecovery.state,'waiting');
  assert.equal(h.seen.plans,0);assert.equal(h.seen.operations,0);assert.equal(h.seen.mails.length,0);
  assert.equal(h.seen.recoveries??0,0);assert.equal(JSON.stringify(h.controller.state),before);
});

test('healthy site and short transient faults do not invoke a model or send mail',async()=>{
  const h=harness({healthy:true});await h.controller.tick();assert.equal(h.seen.plans,0);
  h.setHealthy(false);await h.controller.tick();h.advance(120_000);h.setHealthy(true);await h.controller.tick();
  assert.equal(h.seen.plans,0);assert.equal(h.seen.mails.length,0);
});
test('persistent incident gets one receipt-backed proposal, action, independent checks and one result mail',async()=>{
  const h=harness();await confirmed(h);
  assert.equal(h.controller.state.active.stage,'recovered');assert.equal(h.seen.plans,1);assert.equal(h.seen.operations,1);
  assert.equal(h.seen.smokes,1);assert.equal(h.seen.mails.length,1);assert.match(h.seen.mails[0].text,/具体异常/);
  await h.controller.tick();await h.controller.tick();assert.equal(h.seen.plans,1);assert.equal(h.seen.mails.length,1);
});
test('unknown model outcome escalates and is not resent by future timer ticks',async()=>{
  const h=harness({modelFails:true});await confirmed(h);h.advance(3600_000);await h.controller.tick();
  assert.equal(h.controller.state.active.stage,'escalated');assert.equal(h.seen.plans,1);assert.equal(h.seen.operations,0);assert.equal(h.seen.mails.length,1);
});
test('existing receipt recovery continues after an unknown diagnosis without another model call',async()=>{
  const h=harness({modelFails:true});await confirmed(h);let scans=0;
  const base=h.io.doctor;
  h.io.doctor=async()=>{const s=await base();s.guard.queue={failed:s.guard.problems.length?1:0};return s;};
  h.io.recover=async()=>{scans++;if(scans===1)return {released:0,requeued:0};h.setHealthy(true);return {released:1,requeued:1};};
  await h.controller.tick();assert.equal(scans,1);assert.equal(h.seen.plans,1);
  await h.controller.tick();assert.equal(scans,1,'cooldown prevents repeated scans');
  h.advance(600_000);await h.controller.tick();assert.equal(scans,2);assert.equal(h.seen.plans,1);
  h.advance(60_000);await h.controller.tick();
  assert.equal(h.controller.state.active,null);assert.equal(h.controller.state.history.at(-1).automatic,true);
  assert.equal(h.seen.smokes,1);assert.match(h.controller.state.history.at(-1).actions[0],/重新入队 1 篇/);
});
test('a deterministic receipt recovery before diagnosis still requires sustained and public verification',async()=>{
  const h=harness();const base=h.io.doctor;
  h.io.doctor=async()=>{const s=await base();s.guard.queue={failed:s.guard.problems.length?1:0};return s;};
  h.io.recover=async()=>{h.setHealthy(true);return {released:1,requeued:1};};
  await confirmed(h);
  assert.equal(h.seen.plans,0);assert.equal(h.seen.smokes,1);assert.equal(h.controller.state.active.stage,'recovered');
  assert.equal(h.controller.state.active.automatic,true);assert.equal(h.seen.mails.length,1);
});
test('receipt recovery requires protected healthy database access and retains cooldown on failure',async()=>{
  for (const field of ['db_ok','log_protected',null]) {
    const h=harness({modelFails:true});await confirmed(h);let scans=0;const base=h.io.doctor;
    h.io.doctor=async()=>{const s=await base();s.guard.queue={failed:1};if(field)s.guard[field]=false;return s;};
    h.io.recover=async()=>{scans++;throw Error('broker unavailable');};
    await h.controller.tick();await h.controller.tick();assert.equal(scans,field?0:1);assert.equal(h.seen.plans,1);
    assert.equal(h.controller.state.active.stage,'escalated');
  }
});
test('new faults and six-hour reminders remain visible while an older incident is escalated',async()=>{
  const h=harness({modelFails:true});await confirmed(h);const base=h.io.doctor;
  h.io.doctor=async()=>{const s=await base();s.guard.problems.push('来源调度超过十五分钟未成功');return s;};
  await h.controller.tick();assert.equal(h.seen.mails.length,2);assert.match(h.seen.mails[1].text,/新增监工异常/);
  await h.controller.tick();assert.equal(h.seen.mails.length,2);
  h.advance(21600_000);await h.controller.tick();assert.equal(h.seen.mails.length,3);assert.equal(h.seen.plans,1);
});
test('failed remediation stops after two rounds and reports actual attempts',async()=>{
  const h=harness({neverRecovers:true});await confirmed(h);
  assert.equal(h.seen.plans,2);assert.equal(h.seen.operations,2);assert.equal(h.controller.state.active.stage,'escalated');
  assert.equal(h.seen.mails.length,1);assert.match(h.seen.mails[0].text,/上限/);
});
test('later recovery closes an escalated incident without falsely claiming that automation repaired it',async()=>{
  const h=harness({neverRecovers:true});await confirmed(h);h.setHealthy(true);await h.controller.tick();h.advance(60_000);await h.controller.tick();
  assert.equal(h.controller.state.active,null);assert.equal(h.controller.state.history.at(-1).stage,'recovered');
  assert.equal(h.controller.state.history.at(-1).autoFailed,true);
  assert.equal(h.seen.mails.length,2);assert.match(h.seen.mails[1].subject,/运行已恢复/);assert.match(h.seen.mails[1].text,/未归因/);
});
test('a claimed code fix is rolled back if public verification fails',async()=>{
  const h=harness({smokeFails:true,plan:plan({actions:[],files:[{path:'scripts/filmtech-watchdog.py',sha256:'a'.repeat(64),content:'fixed'}]})});
  await confirmed(h);assert.equal(h.seen.codes,1);assert.equal(h.seen.rollbacks,1);assert.equal(h.controller.state.active.stage,'escalated');
  assert.match(h.seen.mails[0].text,/回退/);
});
test('unfinished repair after process restart escalates without another model call',async()=>{
  const h=harness();await h.controller.tick();Object.assign(h.controller.state.active,{stage:'deploying',mutated:true,calls:1});
  await h.controller.tick();assert.equal(h.seen.plans,0);assert.equal(h.seen.rollbacks,1);assert.equal(h.controller.state.active.stage,'escalated');
});
test('SMTP failure retries the same result and does not repeat a repair',async()=>{
  const h=harness({modelFails:true,mailFails:true});await confirmed(h);assert.equal(h.seen.mails.length,1);
  h.advance(301_000);await h.controller.tick();assert.equal(h.seen.mails.length,2);assert.equal(h.seen.mails[0].id,h.seen.mails[1].id);
  await h.controller.tick();assert.equal(h.seen.mails.length,2);assert.equal(h.seen.plans,1);
});
test('daily incident cap and consecutive-failure breaker prevent new model requests',async()=>{
  for(const yesterday of [false,true]){
    const h=harness();await h.controller.tick();h.advance(120_000);
    const date=new Date(h.io.now()-(yesterday?86400_000:0)).toISOString();
    h.controller.state.history=Array.from({length:3},()=>({startedAt:new Date(Date.parse(date)-86400_000).toISOString(),attemptedAt:date,stage:yesterday?'recovered':'escalated',autoFailed:yesterday}));
    await h.controller.tick();assert.equal(h.seen.plans,0);assert.equal(h.controller.state.active.stage,'escalated');
    assert.match(h.controller.state.active.result,yesterday?/熔断/:/每日/);
  }
});
test('data-protection or unavailable receipt database escalates without a paid call',async()=>{
  for(const field of ['db_ok','log_protected']){
    const h=harness(),base=h.io.doctor;h.io.doctor=async()=>{const s=await base();s.guard[field]=false;return s;};
    await confirmed(h);assert.equal(h.seen.plans,0);assert.equal(h.controller.state.active.stage,'escalated');
  }
});
test('an unavailable independent checker cannot refresh a heartbeat forever without raising an incident',async()=>{
  const h=harness();h.io.doctor=async()=>{throw Error('checker unavailable');};
  await confirmed(h);assert.equal(h.seen.plans,0);assert.equal(h.controller.state.active.stage,'escalated');
  assert.match(h.seen.mails[0].text,/独立监工检查执行失败/);
});
test('code and action proposals cannot cross protected boundaries or mix mutation modes',()=>{
  for(const file of ['../.env','/etc/passwd','apps/api/src/../../.env','scripts/filmtech-repair.mjs','packages/backend/src/providers/receipts.ts','industry/selection.ts','tests/report-candidates.test.ts','deploy/tencent.compose.yml']){
    assert.equal(editableFile(file),false,file);
    assert.throws(()=>validatePlan(plan({actions:[],files:[{path:file,sha256:'a'.repeat(64),content:'x'}]})));
  }
  assert.equal(readableFile('scripts/../.env'),false);assert.equal(editableFile('packages/backend/src/reports/compose.ts'),true);
  assert.throws(()=>validatePlan(plan({actions:[{type:'shell',target:'rm -rf /'}]})));
  assert.throws(()=>validatePlan(plan({actions:[{type:'start_service',target:'other-project'}]})));
  assert.throws(()=>validatePlan(plan({files:[{path:'scripts/filmtech-watchdog.py',sha256:'a'.repeat(64),content:'x'}]})));
  assert.throws(()=>validatePlan(plan({decision:'inspect'})));
});
test('a calendar rollover cannot hide an unresolved original edition',()=>{
  const h=harness({healthy:true}),s=h.snapshot();
  assert.equal(repaired(s.guard,s.latest,{expected_reports:{daily:'2026-10-17'}}),false);
  assert.equal(repaired(s.guard,s.latest,{expected_reports:{daily:'2026-10-17'},originalEditionsPresent:true}),true);
  s.guard.problems=['真实故障'];s.latest.problems=[];assert.deepEqual(currentIssues(s.guard,s.latest),['真实故障']);
});
test('source inspection rejects symlink leaves and ancestors; concurrent state writes remain valid',async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'filmtech-repair-policy-'));
  try{
    await mkdir(path.join(root,'scripts'));await writeFile(path.join(root,'scripts','fixture.mjs'),'export const v=1;');
    assert.equal((await sourceFile(root,'scripts/fixture.mjs')).sha256,sha256('export const v=1;'));
    await symlink('/etc/passwd',path.join(root,'scripts','linked.mjs'));await assert.rejects(sourceFile(root,'scripts/linked.mjs'),/unsafe/);
    await mkdir(path.join(root,'outside'));await writeFile(path.join(root,'outside/linked.mjs'),'fixture');
    await symlink(path.join(root,'outside'),path.join(root,'apps'));await assert.rejects(sourceFile(root,'apps/linked.mjs'),/symlinked/);
    const state=path.join(root,'state.json');await Promise.all(Array.from({length:25},(_,n)=>atomicJson(state,{n})));
    assert.equal((await readJson(state)).n,24);
  }finally{await rm(root,{recursive:true,force:true});}
});
test('notification names the real issue and redacts sensitive error fragments',()=>{
  const text=redact('Bearer abcdefg password=secret123 https://user:pass@example.invalid/ 10.2.3.4 reader@example.invalid');
  for(const value of ['abcdefg','secret123','user:pass','10.2.3.4','reader@example.invalid'])assert.ok(!text.includes(value));
  const mail=mailFor({id:'fixture',stage:'escalated',issues:['日报未按期生成'],startedAt:'test',actions:['generate_report:daily:2026-10-18'],checks:['报刊仍不存在']},'https://example.invalid/log/');
  assert.match(mail.text,/日报未按期生成/);assert.match(mail.text,/报刊仍不存在/);assert.match(mail.subject,/需人工处理/);
});

#!/usr/bin/env node
// Model proposals are data. This fixed controller owns execution, verification and notification.
import { mkdir, rm, rename, lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { MODEL, EFFORT, LIMITS, currentIssues, repaired, mailFor, redact, sha256, canWaitForReceipts, receiptIssuesOnly, diagnosisBlocked, publicRepairSummary } from './lib/repair-policy.mjs';
import * as host from './lib/repair-host.mjs';
import { applyCode, rollback, acceptDeployment } from './lib/repair-deploy.mjs';

export class RepairController {
  constructor(config, io) { this.config=config; this.io=io; this.state={active:null,history:[],outbox:[]}; }
  async persist() {
    this.state.checkedAt=new Date(this.io.now()).toISOString();
    await this.io.save(this.state);
  }
  async stage(stage, detail) {
    Object.assign(this.state.active,{stage,detail}); await this.persist();
  }
  queueNotice(i) {
    const key=sha256(JSON.stringify([i.id,i.stage,i.issues,i.noticeNo??0])).slice(0,12);
    if(!this.state.outbox.some(j=>j.key===key))this.state.outbox.push({key,incident:structuredClone(i)});
  }
  async notify() {
    for (const job of this.state.outbox) {
      if (job.sentAt || (job.retryAt ?? 0)>this.io.now()) continue;
      job.attempts=(job.attempts??0)+1; job.retryAt=this.io.now()+Math.min(3600,300*job.attempts)*1000;
      await this.persist();
      try {
        if (await this.io.mail({...mailFor(job.incident,this.config.logUrl),id:`${job.incident.id}-${job.incident.stage}-${job.key??'initial'}`})) job.sentAt=new Date(this.io.now()).toISOString();
      } catch {}
      await this.persist();
    }
    this.state.outbox=this.state.outbox.filter(j=>!j.sentAt || this.io.now()-Date.parse(j.sentAt)<7*86400_000).slice(-40);
  }
  async finish(success, result) {
    const i=this.state.active;
    Object.assign(i,{stage:success?'recovered':'escalated',finishedAt:new Date(this.io.now()).toISOString(),result});
    if(!success)i.autoFailed=true;
    if(!success)i.diagnostic={state:'stopped',reason:result};
    if(success)i.automatic=!!(i.actions.length||i.mutated);
    if (success || i.mutated) {
      if (success) await this.io.accept(i);
      else {
        try { await this.io.rollback(i); i.rollback='已检查并回退本次未通过验收的代码与镜像'; }
        catch { i.rollback='回退未完整完成，可能存在并发修改，需人工核查'; }
      }
    }
    if (!success || this.config.notifySuccess) {
      if(!success)i.lastEscalationNoticeAt=this.io.now();
      this.queueNotice(i);
    }
    await this.persist();
    if(success)await this.refreshRecovered(i);
    await this.notify();
  }
  async refreshRecovered(i) {
    try { await this.io.refresh?.(); }
    catch {
      i.checks.push('恢复已通过独立验收，展示采样刷新失败，等待定时采样更新');
      await this.persist();
    }
  }
  async verify(before) {
    await this.stage('verifying','独立检查原异常、应出刊期和公开网站');
    let goodAt=null;
    while (this.io.now()<this.state.active.deadline) {
      const {guard,latest}=await this.io.doctor();
      const originalEditionsPresent=await this.io.editions(before.expected_reports??{});
      if (repaired(guard,latest,{...before,originalEditionsPresent},this.io.now())) {
        if (goodAt!==null && this.io.now()-goodAt>=60_000) {
          await this.io.smoke();
          this.state.active.checks.push('两次相隔至少一分钟的独立检查通过；原应出刊期存在；公开网站检查通过');
          return true;
        }
        goodAt??=this.io.now();
      } else goodAt=null;
      await this.persist(); await this.io.sleep(30_000);
    }
    this.state.active.checks.push('在二十分钟事件期限内，未取得持续恢复与完整验收证据');
    return false;
  }
  async repair(before) {
    const i=this.state.active;
    i.expectedReports=before.expected_reports??{};
    try {
      this.io.deadline?.(i.deadline);
      if (!before.db_ok && this.io.bootstrap) {
        const action=await this.io.bootstrap();
        if (action) { i.actions.push(action); before=(await this.io.doctor()).guard; await this.persist(); }
      }
      if (!before.db_ok) throw new Error('数据库不可用，无法取得模型回执；保留人工接管');
      if (before.log_protected===false) throw new Error('日志访问保护异常，需要人工核查访问控制');
      const evidence={snapshot:before,diagnostics:await this.io.diagnostics()};
      await this.io.record?.(i,'evidence',evidence);
      let wanted=['scripts/filmtech-watchdog.py','apps/worker/src/schedules.ts','packages/backend/src/reports/compose.ts'];
      while (i.calls<LIMITS.calls && i.rounds<LIMITS.rounds && this.io.now()<i.deadline) {
        await this.stage('diagnosing',`调用 ${MODEL} / ${EFFORT} 分析证据与代码`);
        const files=[];
        for (const f of wanted) { try { files.push(await this.io.source(f)); } catch {} }
        i.calls++; await this.persist();
        const plan=await this.io.plan(i,evidence,files);
        i.diagnosis=redact(plan.diagnosis); await this.persist();
        if (plan.decision==='inspect') { wanted=plan.readFiles; if (!wanted.length) throw new Error('模型未指定可继续核查的文件'); continue; }
        if (plan.decision==='escalate') return this.finish(false,'模型建议转人工，未超出授权继续尝试');
        if (plan.decision==='wait') { const ok=await this.verify(before); return this.finish(ok,ok?'等待后已通过独立验收':'等待至事件期限仍未恢复，停止自动尝试'); }
        if (!plan.files.length && !plan.actions.length) throw new Error('模型没有提出有效修复动作');
        i.rounds++; await this.stage('repairing','按固定执行策略检查并执行本轮修复');
        if (plan.files.length) {
          i.mutated=true; await this.persist();
          await this.io.code(i,plan.files,(...args)=>this.stage(...args));
        } else {
          for (const action of plan.actions) {
            const live=(await this.io.doctor()).guard;
            await this.io.operation(action,live);
            i.actions.push(`${action.type}${action.target?': '+action.target:''}：执行入口已完成，结果待独立检查`);
            await this.persist();
          }
        }
        await this.io.refresh?.();
        // A bounded observation window leaves time for a second diagnosis instead of blindly retrying.
        const observationEnd=Math.min(i.deadline,this.io.now()+180_000);
        let goodAt=null;
        while (this.io.now()<observationEnd) {
          const {guard,latest}=await this.io.doctor();
          const originalEditionsPresent=await this.io.editions(before.expected_reports??{});
          if (repaired(guard,latest,{...before,originalEditionsPresent},this.io.now())) {
            goodAt??=this.io.now();
            if (this.io.now()-goodAt>=60_000) {
              await this.io.smoke(); i.checks.push('原异常消失、原应出刊期存在；两次独立检查相隔至少一分钟；公开网站检查通过');
              return this.finish(true,'自动修复通过程序验收');
            }
          } else goodAt=null;
          await this.persist(); await this.io.sleep(30_000);
        }
        if (plan.files.length) throw new Error('代码部署未取得持续恢复证据，停止并回退本次变更');
        evidence.after=await this.io.doctor(); evidence.diagnostics=await this.io.diagnostics(); wanted=plan.readFiles.length?plan.readFiles:wanted;
      }
      await this.finish(false,'已达到模型调用、修复轮数或事件时间上限，停止自动尝试');
    } catch (e) {
      i.failureKind=e.code==='BudgetExceededError' || /BudgetExceededError/.test(e.message)?'budget':i.stage==='diagnosing'?'diagnosis':'repair';
      i.checks.push(redact(e.message)); await this.finish(false,i.failureKind==='budget'?'诊断受到现有预算限制；未增加预算，固定回执恢复继续检查':'自动修复入口或验收失败，已停止模型诊断；固定回执恢复继续检查');
    } finally { this.io.deadline?.(null); }
  }
  async tick(state) {
    if (state) this.state=state;
    await this.persist(); await this.notify();
    let snapshot;
    try { snapshot=await this.io.doctor(); }
    catch { snapshot={guard:{problems:['独立监工检查执行失败，需核查环境或服务'],db_ok:false,http_ok:false,services:{}},latest:null}; }
    const issues=currentIssues(snapshot.guard,snapshot.latest,this.io.now());
    let i=this.state.active;
    if (i && !['observing','waiting_recovery','escalated','recovered'].includes(i.stage)) {
      // An earlier process died. Never repeat a possibly paid call or resume an unverified deployment blindly.
      return this.finish(false,'上一次修复进程中断，已检查回退；模型未知结果不自动重发');
    }
    if (i?.stage==='recovered') { this.state.history.push(i); this.state.active=null; i=null; }
    // This read-only plan shares the recovery operation's predicates. Failure never grants permission.
    let recovery=null;
    if(this.io.recoveryStatus && snapshot.guard.db_ok && snapshot.guard.log_protected===true && (issues.length || i?.stage==='waiting_recovery')) {
      try { recovery=await this.io.recoveryStatus(); }
      catch { /* Keep independent faults visible and fall back to the original bounded path. */ }
    }
    this.state.recovery=recovery;
    if(!i && issues.length) {
      const stamp=new Date(this.io.now()).toISOString();
      i=this.state.active={id:stamp.replace(/[-:.TZ]/g,'').slice(0,14)+'-'+randomUUID().slice(0,8),stage:'observing',startedAt:stamp,
        firstSeen:this.io.now(),deadline:this.io.now()+LIMITS.minutes*60_000,issues,calls:0,rounds:0,receipts:[],actions:[],checks:[]};
      await this.persist(); return;
    }
    // Receipt recovery already owns cooldown, revision, healthy-traffic and retry gates.
    // Keep that fixed path available even when the diagnosis model itself failed.
    if (this.io.recover && i && ['observing','escalated','waiting_recovery'].includes(i.stage)
        && this.io.now()-i.firstSeen>=120_000 && snapshot.guard.db_ok && snapshot.guard.log_protected===true
        && (recovery?recovery.eligible>0:snapshot.guard.queue?.failed>0) && this.io.now()-(this.state.receiptRecovery?.attemptedAt??0)>=600_000) {
      this.state.receiptRecovery={attemptedAt:this.io.now(),running:true}; await this.persist();
      i.expectedReports??=snapshot.guard.expected_reports??{};
      if(i.stage==='escalated')i.detail='模型诊断已停止；既有回执恢复规则继续按冷却期受限检查';
      try {
        const result=await this.io.recover();
        this.state.receiptRecovery.result=result;
        if (result.released>0) {
          i.recoveryReleased=(i.recoveryReleased??0)+result.released;
          i.recoveryRequeued=(i.recoveryRequeued??0)+result.requeued;
          i.actions.push(`既有回执恢复规则：释放 ${result.released} 个回执，重新入队 ${result.requeued} 篇；结果待独立检查`);
        }
      } catch (e) { this.state.receiptRecovery.error=`既有回执恢复入口失败，保留原事件与冷却期：${redact(e.message)}`; }
      this.state.receiptRecovery.running=false;
      await this.persist();
      try {
        snapshot=await this.io.doctor();
        issues.splice(0,issues.length,...currentIssues(snapshot.guard,snapshot.latest,this.io.now()));
        if(this.io.recoveryStatus) {
          recovery=await this.io.recoveryStatus(); this.state.recovery=recovery;
        }
      } catch { issues.push('回执恢复后独立监工检查失败，不能确认恢复'); }
    }
    if(i && (i.stage==='waiting_recovery' || i.stage==='observing' && i.waitingSince) && !issues.length) {
      i.stage='waiting_recovery';
      if(!await this.io.editions(i.expectedReports??{})) return this.finish(false,'原应出刊期仍不存在，不能将回执恢复视为完成');
      i.clearSince??=this.io.now();
      if(this.io.now()-i.clearSince>=60_000) {
        try {
          await this.io.smoke();
          i.checks.push('两次相隔至少一分钟的独立检查正常，原应出刊期存在，公开网站检查通过');
          return this.finish(true,'回执恢复等待结束，已通过独立检查与公开网站验收');
        } catch(e) { i.checks.push(redact(e.message)); return this.finish(false,'回执恢复后公开网站检查未通过，保留人工核查'); }
      }
      i.detail='当前异常已消失，等待第二次独立检查和公开网站验收';await this.persist();return;
    }
    if(i && this.io.now()-i.firstSeen>=120_000 && !i.mutated && canWaitForReceipts(snapshot,recovery,this.io.now())) {
      if(i.stage==='escalated')i.escalatedAt??=i.finishedAt;
      i.stage='waiting_recovery';i.finishedAt=null;i.waitingSince??=new Date(this.io.now()).toISOString();i.clearSince=null;
      i.expectedReports??=snapshot.guard.expected_reports??{};
      i.issues=[...new Set([...i.issues,...issues])];
      i.detail=recovery.pending?'已知回执等待既有冷却和恢复规则，采集与其他任务继续运行':'当前材料已恢复，近期失败仍在监控窗口内，继续独立检查';
      i.diagnostic={state:diagnosisBlocked(this.state,this.io.now())||i.autoFailed?'stopped':'idle',
        reason:diagnosisBlocked(this.state,this.io.now())??(i.autoFailed?'此前诊断未完成，固定恢复继续执行':'已知回执无需模型诊断')};
      await this.persist();return;
    }
    if(i?.stage==='waiting_recovery') {
      i.stage='observing';i.firstSeen=this.io.now();i.clearSince=null;
      i.detail='出现既有回执等待无法覆盖的问题，重新确认并按诊断限制处理';
      i.issues=[...new Set([...i.issues,...issues])];await this.persist();return;
    }
    if(i && i.stage==='observing' && this.io.now()-i.firstSeen>=120_000 && receiptIssuesOnly(issues)
        && recovery?.manual>0 && recovery.unrelatedFailed===0) {
      i.detail=`有 ${recovery.manual} 个相关回执超出当前自动恢复条件，需核查健康证据、版本或尝试次数；不扩大放行规则`;
      return this.finish(false,i.detail);
    }
    if(i?.stage==='observing' && i.recoveryRequeued && !issues.length) {
      const ok=await this.verify({...snapshot.guard,expected_reports:i.expectedReports});
      return this.finish(ok,ok?'既有回执规则恢复队列后已通过独立验收':'回执恢复后未取得持续正常证据，保留人工接管');
    }
    if (i?.stage==='escalated') {
      let recovered=null;
      if (!issues.length && await this.io.editions(i.expectedReports??{})) {
        i.clearSince??=this.io.now();
        if (this.io.now()-i.clearSince>=60_000) {
          if(i.recoveryRequeued)await this.io.smoke();
          recovered={...i,stage:'recovered',automatic:!!i.recoveryRequeued,escalatedAt:i.finishedAt,finishedAt:new Date(this.io.now()).toISOString(),clearedAt:new Date(this.io.now()).toISOString(),
            detail:'独立监工已观察到恢复',result:i.recoveryRequeued?'模型诊断未完成；既有回执规则恢复队列后已通过独立检查与公开网站验收':'先前自动尝试未完成；此后已观察到持续恢复，未归因于本自动任务',checks:[...i.checks,'两次相隔一分钟的独立检查正常，原应出刊期存在',...(i.recoveryRequeued?['公开网站检查通过']:[])]};
          this.state.history.push(recovered); this.state.active=null;
          if(this.config.notifySuccess)this.queueNotice(recovered);
        }
      } else i.clearSince=null;
      const added=issues.filter(x=>!i.issues.includes(x));
      if(added.length || issues.length && this.io.now()-(i.lastEscalationNoticeAt??0)>=21600_000) {
        i.issues=[...new Set([...i.issues,...issues])];i.noticeNo=(i.noticeNo??0)+1;i.lastEscalationNoticeAt=this.io.now();
        if(added.length)i.result='已有事件仍未恢复，出现新增监工异常；模型诊断已停止，固定回执恢复仍受限检查，请一并核查';
        this.queueNotice(i);
      }
      await this.persist();
      if(recovered)await this.refreshRecovered(recovered);
      await this.notify(); return;
    }
    if (!issues.length) { this.state.active=null; await this.persist(); return; }
    if(!issues.some(x=>i.issues.includes(x)))i.firstSeen=this.io.now();
    i.issues=issues;
    if (this.io.now()-i.firstSeen<120_000) { await this.persist(); return; }
    if(i.attemptedAt && i.autoFailed) return this.finish(false,'此前诊断未完成，不重发可能已计费的请求；新增问题需人工核查，固定恢复继续检查');
    const blocked=diagnosisBlocked(this.state,this.io.now());
    if(blocked)return this.finish(false,blocked+'；固定回执恢复继续受限检查');
    i.attemptedAt=new Date(this.io.now()).toISOString(); i.deadline=this.io.now()+LIMITS.minutes*60_000; await this.persist();
    await this.repair(snapshot.guard);
    this.state.history=this.state.history.slice(-40); await this.persist();
  }
}

export async function main() {
  const config=await host.readJson('/etc/filmtech-repair.json');
  if (!config?.enabled) return;
  if (config.root!=='/opt/filmtechnews' || config.directory!==config.root+'/.data/repair' || config.guard!==config.directory+'/guard-watchdog.py') throw new Error('invalid repair installation paths');
  if (sha256(await readFile(config.guard))!==config.guardSha256) throw new Error('protected validator hash changed');
  await mkdir(config.directory,{recursive:true});
  const lock=path.join(config.directory,'run.lock'),token=randomUUID();
  try { await mkdir(lock); }
  catch (e) {
    if (e.code!=='EEXIST') throw e;
    const owner=await host.readJson(path.join(lock,'owner.json'));
    if (!owner && Date.now()-(await lstat(lock)).mtimeMs<30_000) return;
    let alive=false; if (owner?.pid) { try { process.kill(owner.pid,0); alive=true; } catch {} }
    if (alive) return;
    // Rename first so concurrent stale-lock recovery cannot remove another process's new lock.
    const stale=lock+'.stale-'+token; try { await rename(lock,stale); } catch { return; }
    if(Number.isSafeInteger(owner?.pid)&&owner.pid>1){
      await host.command(['docker','rm','-f',`filmtech-repair-broker-${owner.pid}`],{allowFailure:true,cleanup:true}).catch(()=>{});
      await rm(path.join(config.directory,`broker-${owner.pid}.env`),{force:true});
    }
    await rm(stale,{recursive:true,force:true}); try { await mkdir(lock); } catch { return; }
  }
  await host.atomicJson(path.join(lock,'owner.json'),{pid:process.pid,token});
  const file=path.join(config.directory,'state.json');
  let controller,heartbeat;
  try {
    const apiMeta=await host.inspect('filmtechnews-api-1');
    const io={now:Date.now,sleep:delay,doctor:()=>host.doctor(config),diagnostics:host.diagnostics,source:f=>host.sourceFile(config.root,f),
      deadline:host.setDeadline,refresh:()=>host.command(['systemctl','start','filmtech-watchdog@sample.service']),
      bootstrap:async()=>{
        const db=await host.inspect('filmtechnews-db-1');
        if (db && !db.State.Running) { await host.command(['docker','start','filmtechnews-db-1']); await delay(3000); return '启动本项目已停止的数据库容器：待后续健康检查确认'; }
        return null;
      },
      plan:(...a)=>host.modelPlan(config,...a),operation:(...a)=>host.operation(config,...a),recover:async()=>{
        const frame=await host.operation(config,{type:'recover_receipts',target:''});
        return frame.result;
      },recoveryStatus:()=>host.recoveryStatus(config),mail:m=>host.sendMail(config,m),
      record:(i,name,value)=>host.atomicJson(path.join(config.directory,'incidents',i.id,name+'.json'),value),
      code:(...a)=>applyCode(config,...a),rollback:i=>rollback(config,path.join(config.directory,'incidents',i.id)),
      accept:i=>acceptDeployment(path.join(config.directory,'incidents',i.id)),
      editions:async expected=>{
        const values=Object.entries(expected);
        if (!values.length) return true;
        if (values.some(([k,v])=>!['daily','weekly','monthly'].includes(k)||!/^[0-9W-]+$/.test(v))) throw new Error('invalid original edition');
        return await host.sqlJson(`SELECT to_jsonb(bool_and(EXISTS(SELECT 1 FROM reports r WHERE r.kind=e.kind AND r.key=e.key))) FROM (VALUES ${values.map(([k,v])=>`('${k}','${v}')`).join(',')})e(kind,key)`);
      },
      smoke:()=>host.command(['docker','run','--rm','--network','host','-v',config.root+'/scripts/smoke.ts:/app/scripts/smoke.ts:ro','--entrypoint','node',apiMeta.Image,'scripts/smoke.ts','--base','http://127.0.0.1:3310'],{timeout:120_000,log:path.join(config.directory,'last-public-check.log')}),
      save:async state=>{
        await host.atomicJson(file,state);
        const i=state.active??state.history.at(-1);
        const summary=publicRepairSummary(state);
        await host.atomicJson(path.join(config.watchdogDirectory,'repair-public.json'),summary,0o600);
        if (i) await host.atomicJson(path.join(config.directory,'incidents',i.id,'incident.json'),i);
      }};
    controller=new RepairController(config,io);
    controller.state=await host.readJson(file,controller.state);
    heartbeat=setInterval(()=>controller.persist().catch(()=>{}),30_000);
    await controller.tick();
  } finally {
    clearInterval(heartbeat);
    if ((await host.readJson(path.join(lock,'owner.json')))?.token===token) await rm(lock,{recursive:true,force:true});
  }
}
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) main().catch(e=>{process.stderr.write(JSON.stringify({event:'filmtech-repair-failed',kind:e.constructor.name})+'\n');process.exitCode=1;});

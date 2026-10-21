import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import { codexCompletion, failureDiagnostic } from '../scripts/lib/codex-client.mjs';

test('CLI failures expose only a fixed diagnostic label and preserve unknown-outcome handling', async () => {
  const dir=await mkdtemp(join(tmpdir(),'filmtech-failure-')),binary=join(dir,'fake-codex');
  try {
    for (const [message,label] of [['stream disconnected before completion: error sending request','transport'],['401 Unauthorized bearer private-account-value','authentication'],['429 Too many requests','rate-limit']]) {
      await writeFile(binary,`#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>{console.log(JSON.stringify({type:'turn.failed',error:{message:${JSON.stringify(message)}}}));process.exitCode=1;});`,{mode:0o700});
      await assert.rejects(codexCompletion([{role:'user',content:'test'}],{model:'test-model',binary}),error=>{
        assert.equal(error.reason,'exit');assert.equal(error.exitCode,1);assert.equal(error.diagnostic,label);
        assert.doesNotMatch(JSON.stringify(error),/private-account-value|Bearer/i);return true;
      });
    }
    await writeFile(binary,`#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>{console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'source article mentions 429 and quota'}}));process.exitCode=1;});`,{mode:0o700});
    await assert.rejects(codexCompletion([{role:'user',content:'test'}],{model:'test-model',binary}),error=>error.diagnostic==='unclassified');
    assert.equal(failureDiagnostic('unexpected status 503 Service Unavailable'),'upstream-server');
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('CLI adapter preserves model usage and only the final message; disables host tools', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'filmtech-adapter-test-'));
  const binary = join(dir, 'fake-codex');
  try {
    await writeFile(binary, `#!/usr/bin/env node\nconst a=process.argv.slice(2); if(!a.includes('--ignore-user-config')||!a.includes('features.shell_tool=false')||!a.includes('model_reasoning_effort=\"medium\"')||!a.includes('test-model')||process.env.FILMTECH_TEST_SECRET)process.exit(3); process.stdin.resume(); process.stdin.on('end',()=>{ console.log(JSON.stringify({type:'error',message:'transient reconnect'})); console.log(JSON.stringify({type:'item.completed',item:{type:'error',message:'non-fatal config warning'}})); console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'{"ok":true}'}}));console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:5,output_tokens:3}}));});`, { mode: 0o700 });
    process.env.FILMTECH_TEST_SECRET='must-not-be-forwarded';
    const out=await codexCompletion([{role:'system',content:'Output JSON'},{role:'user',content:'test'}],{model:'test-model',binary});
    assert.equal(out.content,'{"ok":true}');
    assert.deepEqual(out.usage,{input_tokens:5,output_tokens:3});
    await writeFile(binary, `#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>{console.log(JSON.stringify({type:'item.completed',item:{type:'command_execution'}}));console.log(JSON.stringify({type:'turn.completed'}));});`, {mode:0o700});
    await assert.rejects(codexCompletion([{role:'user',content:'test'}],{model:'test-model',binary}),/unknown/);
    await writeFile(binary,'#!/usr/bin/env node\nsetInterval(()=>{},1000);',{mode:0o700});
    await assert.rejects(codexCompletion([{role:'user',content:'test'}],{model:'test-model',binary,timeoutMs:100}),/timeout/);
  } finally {delete process.env.FILMTECH_TEST_SECRET;await rm(dir,{recursive:true,force:true});}
});

test('maintenance may request high reasoning while default publication calls remain medium', async () => {
  const dir=await mkdtemp(join(tmpdir(),'filmtech-repair-effort-')),binary=join(dir,'fake-codex');
  try {
    await writeFile(binary,`#!/usr/bin/env node\nconst a=process.argv.slice(2);if(!a.includes('model_reasoning_effort="high"')||!a.includes('gpt-6.1-sol')||!a.includes('features.shell_tool=false'))process.exit(3);process.stdin.resume();process.stdin.on('end',()=>{console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'{}'}}));console.log(JSON.stringify({type:'turn.completed'}));});`,{mode:0o700});
    assert.equal((await codexCompletion([{role:'user',content:'diagnose'}],{model:'gpt-6.1-sol',reasoningEffort:'high',binary})).content,'{}');
    await writeFile(binary,`#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>{const b=Buffer.from(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'中文修复'}})+'\\n'+JSON.stringify({type:'turn.completed'})+'\\n');const k=b.indexOf(Buffer.from('中'))+1;process.stdout.write(b.subarray(0,k));setTimeout(()=>process.stdout.write(b.subarray(k)),20);});`,{mode:0o700});
    assert.equal((await codexCompletion([{role:'user',content:'unicode'}],{model:'gpt-6.1-sol',binary})).content,'中文修复');
    await assert.rejects(codexCompletion([{role:'user',content:'test'}],{model:'test-model',reasoningEffort:'invalid',binary}),/Unsupported/);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('timeout observations distinguish a completed turn from a turn that never finished', async () => {
  const dir=await mkdtemp(join(tmpdir(),'filmtech-progress-timeout-')),binary=join(dir,'fake-codex');
  try {
    for (const completed of [false,true]) {
      await writeFile(binary,`#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>{console.log(JSON.stringify({type:'turn.started'}));if(${completed}){console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'PRIVATE_ARTICLE'}}));console.log(JSON.stringify({type:'turn.completed'}));}setInterval(()=>{},1000);});`,{mode:0o700});
      await assert.rejects(codexCompletion([{role:'user',content:'test'}],{model:'test-model',binary,timeoutMs:1000}),error=>{
        assert.equal(error.reason,'timeout');assert.equal(error.progress.turnCompleted,completed);
        assert.equal(error.progress.exitGraceUsed,completed);
        assert.equal(error.progress.turnFailed,false);assert.equal(error.progress.eventCount,completed?3:1);
        assert.equal(error.progress.lastEventType,completed?'turn.completed':'turn.started');
        assert.ok(error.progress.turnStartedMs>=0);assert.equal(error.progress.turnCompletedMs===null,!completed);
        assert.equal(error.progress.agentMessageMs===null,!completed);assert.ok(error.progress.stdoutBytes>0);
        assert.ok(!JSON.stringify(error.progress).includes('PRIVATE_ARTICLE'));return true;
      });
    }
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('stream observations handle split JSON and UTF-8 and expose only fixed metadata', async () => {
  const dir=await mkdtemp(join(tmpdir(),'filmtech-progress-stream-')),binary=join(dir,'fake-codex');
  const events=[{type:'thread.started',thread_id:'PRIVATE_PROVIDER_ID'},{type:'turn.started'},
    {type:'error',message:'Reconnecting... PRIVATE_ERROR'},
    {type:'item.completed',item:{type:'agent_message',text:'中文 PRIVATE_ARTICLE'}},
    {type:'turn.completed',usage:{input_tokens:7,output_tokens:3}},
    {type:'PRIVATE_EVENT_TYPE',private:'PRIVATE_ACCOUNT'}];
  const output=events.map(e=>JSON.stringify(e)).join('\n');
  const stderr='retrying request: PRIVATE_STDERR\n';
  try {
    await writeFile(binary,`#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>{const b=Buffer.from(${JSON.stringify(output)}),cut=b.indexOf(Buffer.from('中'))+1;process.stdout.write(b.subarray(0,cut));process.stderr.write('ret');setTimeout(()=>{process.stdout.write(b.subarray(cut,cut+2));process.stderr.write('rying request: PRIVATE_STDERR\\n');setTimeout(()=>process.stdout.write(b.subarray(cut+2)),10);},10);});`,{mode:0o700});
    const result=await codexCompletion([{role:'user',content:'test'}],{model:'test-model',binary});
    assert.equal(result.content,'中文 PRIVATE_ARTICLE');assert.deepEqual(result.usage,{input_tokens:7,output_tokens:3});
    const p=result.progress;assert.equal(p.eventCount,events.length);assert.equal(p.lastEventType,'unknown');assert.equal(p.exitGraceUsed,false);
    assert.equal(p.turnCompleted,true);assert.equal(p.turnFailed,false);assert.equal(p.unexpectedToolActivity,false);
    assert.ok(p.firstEventMs<=p.turnStartedMs);assert.ok(p.turnStartedMs<=p.agentMessageMs);assert.ok(p.agentMessageMs<=p.turnCompletedMs);
    assert.equal(p.stdoutBytes,Buffer.byteLength(output));assert.equal(p.stderrBytes,Buffer.byteLength(stderr));
    assert.equal(p.transportRecoveryCount,2);assert.ok(!JSON.stringify(p).includes('PRIVATE'));
    await writeFile(binary,`#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>{console.log(JSON.stringify({type:'item.completed',item:{type:'command_execution',command:'PRIVATE_COMMAND'}}));console.log(JSON.stringify({type:'turn.failed',error:{message:'PRIVATE_FAILURE'}}));process.exitCode=1;});`,{mode:0o700});
    await assert.rejects(codexCompletion([{role:'user',content:'test'}],{model:'test-model',binary}),error=>{
      assert.equal(error.progress.turnFailed,true);assert.equal(error.progress.unexpectedToolActivity,true);
      assert.ok(!JSON.stringify(error.progress).includes('PRIVATE'));return true;
    });
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('a null JSON event remains an invalid event stream with safe observations', async () => {
  const dir=await mkdtemp(join(tmpdir(),'filmtech-progress-null-')),binary=join(dir,'fake-codex');
  try {
    await writeFile(binary,`#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>process.stdout.write('null\\n'));`,{mode:0o700});
    await assert.rejects(codexCompletion([{role:'user',content:'PRIVATE_INPUT'}],{model:'test-model',binary}),error=>{
      assert.equal(error.reason,'invalid-event-stream');assert.equal(error.progress.eventCount,1);
      assert.equal(error.progress.lastEventType,'unknown');assert.equal(error.progress.turnCompleted,false);
      assert.equal(error.progress.stdoutBytes,5);assert.ok(!JSON.stringify(error.progress).includes('PRIVATE_INPUT'));return true;
    });
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('stdout without a newline still respects the output limit and exposes only safe observations', async () => {
  const dir=await mkdtemp(join(tmpdir(),'filmtech-progress-limit-')),binary=join(dir,'fake-codex');
  try {
    await writeFile(binary,`#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>{process.stdout.write('PRIVATE_OUTPUT_BLOCK'.repeat(120000));setInterval(()=>{},1000);});`,{mode:0o700});
    await assert.rejects(codexCompletion([{role:'user',content:'PRIVATE_INPUT'}],{model:'test-model',binary,timeoutMs:5000}),error=>{
      assert.equal(error.reason,'output-limit');assert.ok(error.progress.stdoutBytes>2_000_000);
      assert.equal(error.progress.exitGraceUsed,false);
      assert.equal(error.progress.eventCount,0);assert.equal(error.progress.lastEventType,null);
      assert.equal(error.progress.turnCompleted,false);assert.equal(error.progress.turnFailed,false);
      assert.ok(!JSON.stringify(error.progress).includes('PRIVATE'));return true;
    });
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('a valid answer completed before the deadline can finish a delayed zero exit within the fixed grace', async () => {
  const dir=await mkdtemp(join(tmpdir(),'filmtech-exit-grace-')),binary=join(dir,'fake-codex');
  try {
    await writeFile(binary,`#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>{console.log(JSON.stringify({type:'turn.started'}));setTimeout(()=>{console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'{"ok":true}'}}));console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:5,output_tokens:3}}));setTimeout(()=>{process.stdout.write(' \\n\\t');process.exit(0);},900);},900);});`,{mode:0o700});
    const started=Date.now(),result=await codexCompletion([{role:'user',content:'test'}],{model:'test-model',binary,timeoutMs:1500});
    assert.ok(Date.now()-started>=1500);assert.equal(result.content,'{"ok":true}');
    assert.deepEqual(result.usage,{input_tokens:5,output_tokens:3});assert.equal(result.progress.exitGraceUsed,true);
    assert.ok(result.progress.turnCompletedMs<1500);assert.equal(result.progress.lastEventType,'turn.completed');
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('invalid, tool, and nonterminal streams do not receive an exit grace', async () => {
  const dir=await mkdtemp(join(tmpdir(),'filmtech-exit-no-grace-')),binary=join(dir,'fake-codex');
  const answer=JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'PRIVATE_ARTICLE'}})+'\n'+JSON.stringify({type:'turn.completed'})+'\n';
  const streams=['not-json\n'+answer,
    JSON.stringify({type:'item.completed',item:{type:'command_execution',command:'PRIVATE_COMMAND'}})+'\n'+answer,
    answer+JSON.stringify({type:'PRIVATE_TRAILING_EVENT'}),
    answer+JSON.stringify({type:'turn.started'})+'\n',answer+'{"type":'];
  try {
    for(const output of streams){
      await writeFile(binary,`#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>{process.stdout.write(${JSON.stringify(output)});setInterval(()=>{},1000);});`,{mode:0o700});
      const started=Date.now();
      await assert.rejects(codexCompletion([{role:'user',content:'test'}],{model:'test-model',binary,timeoutMs:1000}),error=>{
        assert.equal(error.reason,'timeout');assert.equal(error.progress.exitGraceUsed,false);
        assert.ok(!JSON.stringify(error.progress).includes('PRIVATE'));return true;
      });
      assert.ok(Date.now()-started<4000,'invalid work must not receive the extra five seconds');
    }
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('a nonzero exit during a granted grace remains an unknown outcome', async () => {
  const dir=await mkdtemp(join(tmpdir(),'filmtech-exit-grace-failed-')),binary=join(dir,'fake-codex');
  try {
    await writeFile(binary,`#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>{console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'{}'}}));console.log(JSON.stringify({type:'turn.completed'}));setTimeout(()=>process.exit(2),1400);});`,{mode:0o700});
    await assert.rejects(codexCompletion([{role:'user',content:'test'}],{model:'test-model',binary,timeoutMs:1000}),error=>{
      assert.equal(error.reason,'exit');assert.equal(error.exitCode,2);assert.equal(error.progress.exitGraceUsed,true);
      assert.equal(error.progress.turnCompleted,true);return true;
    });
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('activity after a granted exit grace cannot reuse an earlier completed turn as success', async () => {
  const dir=await mkdtemp(join(tmpdir(),'filmtech-exit-grace-tail-')),binary=join(dir,'fake-codex');
  const tails=[[{type:'turn.started'}],[{type:'PRIVATE_TAIL_EVENT'}],
    [{type:'item.started',item:{type:'command_execution',command:'PRIVATE_COMMAND'}}],
    [{type:'turn.started'},{type:'item.completed',item:{type:'agent_message',text:'PRIVATE_LATE_RESULT'}},{type:'turn.completed'}]];
  try {
    for(const tail of tails){
      await writeFile(binary,`#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>{console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'{}'}}));console.log(JSON.stringify({type:'turn.completed'}));setTimeout(()=>{for(const event of ${JSON.stringify(tail)})console.log(JSON.stringify(event));process.exit(0);},1200);});`,{mode:0o700});
      await assert.rejects(codexCompletion([{role:'user',content:'test'}],{model:'test-model',binary,timeoutMs:1000}),error=>{
        assert.equal(error.reason,'invalid-event-stream');assert.equal(error.progress.exitGraceUsed,true);
        assert.equal(error.progress.turnCompleted,true);assert.ok(!JSON.stringify(error.progress).includes('PRIVATE'));return true;
      });
    }
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('bridge journals safe progress for successful and failed requests without response or account text', async () => {
  const dir=await mkdtemp(join(tmpdir(),'filmtech-bridge-progress-')),binary=join(dir,'fake-codex');
  const listener=createServer();await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));
  const port=listener.address().port;await new Promise(resolve=>listener.close(resolve));
  let child,logs='';
  try {
    await writeFile(binary,`#!/usr/bin/env node\nlet s='';process.stdin.setEncoding('utf8');process.stdin.on('data',v=>s+=v);process.stdin.on('end',()=>{console.log(JSON.stringify({type:'turn.started'}));if(s.includes('fail-fixture')){process.stderr.write('PRIVATE_ACCOUNT_STDERR');console.log(JSON.stringify({type:'turn.failed',error:{message:'PRIVATE_FAILURE'}}));process.exitCode=1;}else{console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'PRIVATE_ARTICLE'}}));console.log(JSON.stringify({type:'turn.completed'}));if(s.includes('late-exit-fixture'))setTimeout(()=>process.exit(0),1400);}});`,{mode:0o700});
    const token='private-fixture-token-01234567890123456789',base=`http://127.0.0.1:${port}`;
    child=spawn(process.execPath,['scripts/codex-bridge.mjs'],{env:{PATH:process.env.PATH,HOME:process.env.HOME,CODEX_BRIDGE_TOKEN:token,CODEX_BRIDGE_MODEL:'test-model',CODEX_BRIDGE_HOST:'127.0.0.1',CODEX_BRIDGE_PORT:String(port),CODEX_BRIDGE_TIMEOUT_MS:'1000',CODEX_BINARY:binary,CODEX_BRIDGE_ADMISSION_FILE:join(dir,'admission.json')},stdio:['ignore','pipe','pipe']});
    child.stderr.setEncoding('utf8');child.stderr.on('data',text=>{logs+=text;});
    await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('fixture bridge not ready')),5000);child.once('error',reject);child.once('exit',()=>reject(Error('fixture bridge exited')));child.stdout.once('data',()=>{clearTimeout(timer);resolve();});});
    for(const fixture of ['success-fixture','fail-fixture','late-exit-fixture']){
      const response=await fetch(base+'/v1/chat/completions',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({model:'test-model',messages:[{role:'user',content:fixture}]})});
      assert.equal(response.status,fixture==='fail-fixture'?502:200);await response.text();
    }
    const entries=logs.trim().split('\n').map(line=>JSON.parse(line));assert.equal(entries.length,3);
    assert.equal(entries[0].event,'codex-observation');assert.equal(entries[0].outcome,'received');assert.equal(entries[0].progress.turnCompleted,true);
    assert.equal(entries[1].event,'codex-outcome-unknown');assert.equal(entries[1].progress.turnFailed,true);
    assert.equal(entries[2].event,'codex-observation');assert.equal(entries[2].outcome,'received');assert.equal(entries[2].progress.exitGraceUsed,true);
    assert.doesNotMatch(logs,/PRIVATE|Bearer|private-fixture-token/);
  } finally {
    if(child&&child.exitCode===null){child.kill('SIGTERM');await new Promise(resolve=>child.once('exit',resolve));}
    await rm(dir,{recursive:true,force:true});
  }
});

const retryWarning = (delay = '2s', extra = '') => `2026-10-21T12:01:40.702760Z  WARN codex_core::responses_retry: stream disconnected - retrying sampling request (1/5 in ${delay})... turn_id=PRIVATE_ACCOUNT retries=1 max_retries=5 sampling_error=rate limit exceeded: PRIVATE_PROVIDER ${extra}\n`;

test('only complete engine rate-limit retry warnings notify admission immediately and retain safe metadata', async () => {
  const dir=await mkdtemp(join(tmpdir(),'filmtech-admission-parser-')),binary=join(dir,'fake-codex');
  const valid=retryWarning('2001.25ms'), callbacks=[];
  const rejected=[valid.replace(' WARN ',' INFO '),valid.replace('codex_core::responses_retry:','other_module:'),
    valid.replace('sampling_error=rate limit exceeded:','sampling_error=connection failed:'),retryWarning('3601s'),retryWarning('0s'),
    retryWarning('-1s'),'PRIVATE_ARTICLE '+valid,valid.replace('(1/5','(9/5'),retryWarning('1s','x'.repeat(9000))];
  try {
    await writeFile(binary,`#!/usr/bin/env node\nif(process.env.RUST_LOG!=='codex_core::responses_retry=warn'||process.env.NO_COLOR!=='1')process.exit(3);process.stdin.resume();process.stdin.on('end',()=>{for(const line of ${JSON.stringify(rejected)})process.stderr.write(line);const line=${JSON.stringify(valid)};process.stderr.write(line.slice(0,100));setTimeout(()=>{process.stderr.write(line.slice(100));setTimeout(()=>{console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'{}'}}));console.log(JSON.stringify({type:'turn.completed'}));},100);},10);});`,{mode:0o700});
    const result=await codexCompletion([{role:'user',content:'PRIVATE_INPUT'}],{model:'test-model',binary,onAdmission:value=>{callbacks.push(value);throw Error('PRIVATE_CALLBACK_FAILURE');}});
    assert.equal(result.content,'{}');assert.equal(callbacks.length,1);
    assert.deepEqual(Object.keys(callbacks[0]),['retryAt','observedAt']);
    assert.equal(Date.parse(callbacks[0].retryAt)-Date.parse(callbacks[0].observedAt),2002);
    assert.ok(Date.now()-Date.parse(callbacks[0].observedAt)>=75,'notification preceded CLI completion');
    assert.doesNotMatch(JSON.stringify({callbacks,progress:result.progress}),/PRIVATE/);
    callbacks.length=0;
    await writeFile(binary,`#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>{process.stderr.write(${JSON.stringify(valid.trimEnd())});process.exitCode=1;});`,{mode:0o700});
    await assert.rejects(codexCompletion([{role:'user',content:'test'}],{model:'test-model',binary,onAdmission:value=>callbacks.push(value)}),error=>{
      assert.equal(error.reason,'exit');assert.equal(error.diagnostic,'rate-limit');assert.doesNotMatch(JSON.stringify(error),/PRIVATE/);return true;
    });
    assert.equal(callbacks.length,0,'a truncated stderr record cannot become scheduling advice');
  } finally {await rm(dir,{recursive:true,force:true});}
});

async function until(check) {
  const end=Date.now()+5000;
  while(Date.now()<end){const result=await check();if(result)return result;await new Promise(resolve=>setTimeout(resolve,15));}
  throw Error('fixture condition not reached');
}

async function admissionBridge({state}={}) {
  const dir=await mkdtemp(join(tmpdir(),'filmtech-admission-bridge-')),binary=join(dir,'fake-codex'),statePath=join(dir,'admission.json'),hitsPath=join(dir,'hits');
  const listener=createServer();await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));const port=listener.address().port;await new Promise(resolve=>listener.close(resolve));
  const token='private-admission-token-01234567890123456789',base=`http://127.0.0.1:${port}`;
  if(state)await writeFile(statePath,JSON.stringify(state));
  await writeFile(binary,`#!/usr/bin/env node\nconst fs=require('node:fs');fs.appendFileSync(${JSON.stringify(hitsPath)},'call\\n');let s='';process.stdin.setEncoding('utf8');process.stdin.on('data',v=>s+=v);process.stdin.on('end',()=>{console.log(JSON.stringify({type:'turn.started'}));const wait=s.includes('wait-fixture');if(wait)process.stderr.write(${JSON.stringify(retryWarning('450ms'))});setTimeout(()=>{if(s.includes('failed-wait-fixture')){console.log(JSON.stringify({type:'turn.failed',error:{message:'PRIVATE_FAILURE'}}));process.exitCode=1;}else{console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'PRIVATE_ARTICLE'}}));console.log(JSON.stringify({type:'turn.completed'}));}},wait?1100:180);});`,{mode:0o700});
  const child=spawn(process.execPath,['scripts/codex-bridge.mjs'],{env:{PATH:process.env.PATH,HOME:process.env.HOME,CODEX_BRIDGE_TOKEN:token,CODEX_BRIDGE_MODEL:'test-model',CODEX_BRIDGE_HOST:'127.0.0.1',CODEX_BRIDGE_PORT:String(port),CODEX_BRIDGE_TIMEOUT_MS:'4000',CODEX_BINARY:binary,CODEX_BRIDGE_ADMISSION_FILE:statePath},stdio:['ignore','pipe','pipe']});
  let logs='';child.stderr.setEncoding('utf8');child.stderr.on('data',text=>logs+=text);
  await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('admission bridge not ready')),5000);child.once('error',reject);child.once('exit',()=>reject(Error('admission bridge exited')));child.stdout.once('data',()=>{clearTimeout(timer);resolve();});});
  const headers={authorization:`Bearer ${token}`,'content-type':'application/json'};
  return {base,headers,statePath,logs:()=>logs,
    request:content=>fetch(base+'/v1/chat/completions',{method:'POST',headers,body:JSON.stringify({model:'test-model',messages:[{role:'user',content}]})}),
    health:()=>fetch(base+'/health',{headers}).then(r=>r.json()),
    hits:async()=>{try{return(await readFile(hitsPath,'utf8')).trim().split('\n').filter(Boolean).length;}catch(error){if(error.code==='ENOENT')return 0;throw error;}},
    close:async()=>{if(child.exitCode===null){child.kill('SIGTERM');await new Promise(resolve=>child.once('exit',resolve));}await rm(dir,{recursive:true,force:true});},
  };
}

async function expectDeferred(response) {
  assert.equal(response.status,429);assert.equal(response.headers.get('x-provider-outcome'),'deferred');
  assert.ok(Number(response.headers.get('retry-after'))>=1);
  assert.deepEqual(await response.json(),{error:'Private model admission is waiting',code:'provider_admission'});
}

test('bridge persists admission, keeps the original request, and admits only one recovery after old activity drains', async () => {
  const b=await admissionBridge();
  try {
    const original=b.request('wait-fixture');
    const health=await until(async()=>{const h=await b.health();return h.admission&&h;});
    assert.equal(health.active,1);assert.deepEqual(Object.keys(health.admission),['model','retryAt','observedAt','active']);
    const stored=await until(async()=>{try{return JSON.parse(await readFile(b.statePath,'utf8'));}catch{return null;}});
    assert.deepEqual(Object.keys(stored),['model','retryAt','observedAt']);assert.doesNotMatch(JSON.stringify(stored),/PRIVATE|token|Bearer/);
    await expectDeferred(await b.request('blocked-fixture'));assert.equal(await b.hits(),1);
    await until(async()=>Date.now()>Date.parse(health.admission.retryAt));
    const stillActive=await b.request('still-active-fixture');await expectDeferred(stillActive);
    assert.ok(Number(stillActive.headers.get('retry-after'))>=5);assert.equal(await b.hits(),1);
    assert.equal((await original).status,200);
    assert.ok((await b.health()).admission,'old in-flight success must not clear the newer admission observation');
    const recovery=b.request('recovery-fixture');
    await until(async()=>(await b.health()).active===1);
    const parallel=await b.request('parallel-recovery-fixture');await expectDeferred(parallel);
    assert.ok(Number(parallel.headers.get('retry-after'))>=5);
    assert.equal((await recovery).status,200);assert.equal(await b.hits(),2);
    assert.equal((await b.health()).admission,null);
    await until(async()=>{try{await readFile(b.statePath);return false;}catch(error){return error.code==='ENOENT';}});
    assert.equal((await b.request('normal-fixture')).status,200);assert.equal(await b.hits(),3);
    assert.equal((b.logs().match(/"event":"codex-admission-wait"/g)||[]).length,1);
    assert.equal((b.logs().match(/"event":"codex-admission-cleared"/g)||[]).length,1);
    assert.doesNotMatch(b.logs(),/PRIVATE|Bearer|private-admission-token/);
  }finally{await b.close();}
});

test('bridge loads only persisted whitelist fields and failed in-flight requests remain unknown', async () => {
  const observedAt=new Date().toISOString(),retryAt=new Date(Date.now()+400).toISOString();
  const b=await admissionBridge({state:{model:'test-model',retryAt,observedAt,private:'PRIVATE_ACCOUNT'}});
  try {
    const h=await b.health();assert.deepEqual(h.admission,{model:'test-model',retryAt,observedAt,active:0});
    await expectDeferred(await b.request('blocked-fixture'));assert.equal(await b.hits(),0);
    await until(async()=>Date.now()>Date.parse(retryAt));
    const failed=await b.request('failed-wait-fixture');
    assert.equal(failed.status,502);assert.equal(failed.headers.get('x-provider-outcome'),'unknown');
    assert.ok((await b.health()).admission,'new wait during a recovery request must survive its failure');
    // The failed fixture outlives its short wait, but persisted state still serializes the next task.
    const retry=b.request('wait-fixture');await until(async()=>(await b.health()).active===1);
    await expectDeferred(await b.request('parallel-fixture'));
    assert.equal((await retry).status,200);assert.ok((await b.health()).admission,'a request observing another wait cannot clear it on success');
    assert.doesNotMatch(b.logs(),/PRIVATE|Bearer/);
  }finally{await b.close();}
});

test('a request whose body began before cooling cannot pass the final pre-spawn gate', async () => {
  const b=await admissionBridge();let partial;
  try {
    const body=JSON.stringify({model:'test-model',messages:[{role:'user',content:'partial-fixture'}]});
    const response=new Promise((resolve,reject)=>{
      partial=httpRequest(b.base+'/v1/chat/completions',{method:'POST',headers:b.headers},res=>{
        let text='';res.setEncoding('utf8');res.on('data',v=>text+=v);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text}));
      });partial.on('error',reject);partial.write(body.slice(0,-1));
    });
    const original=b.request('wait-fixture');await until(async()=>(await b.health()).admission);
    partial.end('}');const rejected=await response;
    assert.equal(rejected.status,429);assert.equal(rejected.headers['x-provider-outcome'],'deferred');
    assert.equal(JSON.parse(rejected.text).code,'provider_admission');assert.equal(await b.hits(),1);
    assert.equal((await original).status,200);
  }finally{partial?.destroy();await b.close();}
});

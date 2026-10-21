import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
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
    child=spawn(process.execPath,['scripts/codex-bridge.mjs'],{env:{PATH:process.env.PATH,HOME:process.env.HOME,CODEX_BRIDGE_TOKEN:token,CODEX_BRIDGE_MODEL:'test-model',CODEX_BRIDGE_HOST:'127.0.0.1',CODEX_BRIDGE_PORT:String(port),CODEX_BRIDGE_TIMEOUT_MS:'1000',CODEX_BINARY:binary},stdio:['ignore','pipe','pipe']});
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

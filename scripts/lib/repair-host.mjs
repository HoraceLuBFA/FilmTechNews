import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFile, writeFile, rename, mkdir, rm, lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { codexCompletion } from './codex-client.mjs';
import { MODEL, EFFORT, PLAN_PROMPT, redact, readableFile, sha256, validatePlan } from './repair-policy.mjs';

export async function readJson(file, fallback = null) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
const writes = new Map();
let deadline = Infinity;
export const setDeadline = value => { deadline = value ?? Infinity; };
export async function atomicJson(file, value, mode = 0o600) {
  const text = JSON.stringify(value, null, 2) + '\n';
  const previous = writes.get(file) ?? Promise.resolve();
  const next = previous.catch(()=>{}).then(async()=>{
    const temp = file + '.' + process.pid + '.tmp';
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(temp, text, { mode }); await rename(temp, file);
  });
  writes.set(file,next);
  try { await next; } finally { if(writes.get(file)===next) writes.delete(file); }
}
export async function command(args, { input, timeout = 60_000, allowFailure = false, env = process.env, cwd, log, cleanup = false } = {}) {
  if (!cleanup) timeout=Math.min(timeout,deadline-Date.now());
  if (timeout<=0) throw new Error('repair event time limit reached');
  return new Promise((resolve, reject) => {
    const child = spawn(args[0], args.slice(1), { env, cwd, detached: true, stdio: ['pipe','pipe','pipe'] });
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    let stdout = '', stderr = '', killed = false;
    const kill = () => { killed = true; try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
    const timer = setTimeout(kill, timeout);
    child.stdout.on('data', b => { stdout += b; if (stdout.length > 8_000_000) kill(); });
    child.stderr.on('data', b => { stderr += b; if (stderr.length > 2_000_000) kill(); });
    child.stdin.on('error', () => {}); child.stdin.end(input);
    child.once('error', e => { clearTimeout(timer); reject(e); });
    child.once('close', async code => {
      clearTimeout(timer);
      try {
        if (log) await writeFile(log, redact(stdout + '\n' + stderr), { mode: 0o600 });
        if (killed || code !== 0 && !allowFailure) throw new Error(`${path.basename(args[0])} ${killed ? 'timeout/output limit' : `exit ${code}`}${log?`; evidence: ${path.basename(log)}`:''}`);
        resolve({ stdout, stderr, code });
      } catch (e) { reject(e); }
    });
  });
}
export async function inspect(name) {
  const r = await command(['docker','inspect',name], { allowFailure: true });
  return r.code === 0 ? JSON.parse(r.stdout)[0] : null;
}
export async function sqlJson(sql) {
  const r = await command(['docker','exec','filmtechnews-db-1','psql','-X','-qAt','-v','ON_ERROR_STOP=1','-U','aihot','-d','aihot','-c',sql]);
  return JSON.parse(r.stdout);
}
export async function doctor(config) {
  const code = 'import datetime as d,importlib.util,json,sys; s=importlib.util.spec_from_file_location("guard",sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); print(json.dumps(m.snapshot(d.datetime.now(d.timezone(d.timedelta(hours=8))))))';
  const r = await command(['python3','-c',code,config.guard], { timeout: 45_000 });
  const guard = JSON.parse(r.stdout);
  const status = await readJson('/var/lib/filmtech-watchdog-public/status.json', {});
  return { guard, latest: status.latest };
}
export async function diagnostics() {
  const data = await sqlJson(`SELECT jsonb_build_object(
    'sources',(SELECT coalesce(jsonb_agg(t),'[]'::jsonb) FROM (SELECT id,name,fail_count,last_error,last_ok_at FROM sources WHERE enabled AND fail_count>=3 ORDER BY id LIMIT 15)t),
    'receipts',(SELECT coalesce(jsonb_agg(t),'[]'::jsonb) FROM (SELECT id,model,purpose,subject,status,attempts,error,updated_at FROM receipts WHERE status IN ('unknown','pending') ORDER BY id DESC LIMIT 12)t),
    'failed_jobs',(SELECT coalesce(jsonb_agg(t),'[]'::jsonb) FROM (SELECT job,error,started_at FROM job_runs WHERE status='failed' AND started_at>now()-interval '1 day' ORDER BY started_at DESC LIMIT 10)t))`);
  return JSON.parse(redact(JSON.stringify(data)));
}
export async function sourceFile(root, file) {
  if (!readableFile(file)) throw new Error('source read outside policy');
  const target = path.join(root, file);
  if ((await lstat(target)).isSymbolicLink() || await readFile(target).then(b => b.length) > 160_000) throw new Error('unsafe/oversized source');
  // Reject symlinked ancestors as well as the leaf.
  for (let p = path.dirname(target); p !== root; p = path.dirname(p)) if ((await lstat(p)).isSymbolicLink()) throw new Error('symlinked source directory');
  const content = await readFile(target, 'utf8');
  return { path: file, sha256: sha256(content), content: redact(content) };
}
export async function sourceIndex(root) {
  const out = [];
  async function walk(dir) {
    for (const entry of await readdir(path.join(root, dir), { withFileTypes: true })) {
      if (entry.isSymbolicLink() || ['node_modules','build','.react-router','.data'].includes(entry.name)) continue;
      const name = dir + '/' + entry.name;
      if (entry.isDirectory()) await walk(name); else if (readableFile(name)) out.push(name);
    }
  }
  for (const dir of ['apps','packages','scripts','tests','industry']) await walk(dir);
  return out.slice(0, 600);
}
async function broker(config, request, onClaim, onRecorded) {
  const meta = await inspect('filmtechnews-api-1');
  if (!meta) throw new Error('receipt broker image unavailable');
  const vars = Object.fromEntries(meta.Config.Env.map(v => [v.slice(0,v.indexOf('=')),v.slice(v.indexOf('=')+1)]));
  const allowed = ['DATABASE_URL','LLM_HOURLY_CALL_LIMIT','LLM_REPORT_HOURLY_RESERVE','LLM_MAX_CONCURRENT_CALLS','LLM_REPORT_CONCURRENT_RESERVE'];
  const envFile = path.join(config.directory, `broker-${process.pid}.env`);
  const values = allowed.filter(k => vars[k]).map(k => `${k}=${vars[k]}`);
  values.push('FILMTECH_REPAIR_ENABLED=true','MODEL_CALLS_ENABLED=false','COLLECT_ENABLED=false','FEISHU_CONTENT_PUSH_ENABLED=false','FEISHU_INTERNAL_ENABLED=false','INDEXNOW_SUBMIT_ENABLED=false','AIHOT_CREDENTIALS_DIR=/nonexistent-repair-credentials','NODE_DISABLE_COMPILE_CACHE=1');
  await writeFile(envFile, values.join('\n') + '\n', { mode: 0o600 });
  const network = Object.keys(meta.NetworkSettings.Networks)[0];
  if (!network || !vars.DATABASE_URL) { await rm(envFile, { force: true }); throw new Error('receipt broker database/network unavailable'); }
  const name = `filmtech-repair-broker-${process.pid}`;
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn('docker', ['run','--rm','-i','--name',name,'--network',network,'--read-only','--tmpfs','/tmp:rw,noexec,size=16m','--security-opt','no-new-privileges','--env-file',envFile,'-v',`${config.root}/scripts/filmtech-repair-receipt.ts:/app/scripts/filmtech-repair-receipt.ts:ro`,'--entrypoint','node',meta.Image,'/app/scripts/filmtech-repair-receipt.ts'], { stdio: ['pipe','pipe','pipe'] });
      let result, error, claimed = false;
      const timer = setTimeout(() => { error = new Error('repair receipt broker timeout'); child.kill('SIGKILL'); }, Math.max(1000,Math.min(450_000,deadline-Date.now())));
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      child.stderr.on('data', () => {});
      child.stdin.on('error', () => {});
      child.stdin.write(JSON.stringify(request) + '\n');
      lines.on('line', async line => {
        try {
          const frame = JSON.parse(line);
          if (frame.event === 'claimed') {
            if (claimed || !onClaim) throw new Error('unexpected receipt claim');
            claimed = true;
            try { child.stdin.write(JSON.stringify({ event: 'result', ...await onClaim() }) + '\n'); }
            catch (e) { child.stdin.write('{"event":"failed"}\n'); error = new Error(`repair model outcome unknown; no automatic resend; ${redact(e.message)}; diagnostic=${e.diagnostic??'unclassified'}`); }
          } else if (frame.event === 'recorded') {
            result = frame;
            onRecorded?.(frame.receiptId);
            try { validatePlan(frame.response.content); child.stdin.write('{"event":"accepted"}\n'); }
            catch { child.stdin.write('{"event":"rejected"}\n'); error = new Error('repair model returned an invalid plan'); }
          } else if (frame.event === 'finished') { result ??= frame; child.stdin.end(); }
          else if (frame.event === 'error') { error ??= Object.assign(new Error(`repair broker: ${frame.kind}`),{code:frame.kind}); child.stdin.end(); }
        } catch { error ??= new Error('invalid receipt broker frame'); child.stdin.end(); }
      });
      child.once('error', e => { clearTimeout(timer); reject(e); });
      child.once('close', code => { clearTimeout(timer); lines.close(); if (error || code || !result) reject(error ?? new Error('repair receipt broker failed')); else resolve(result); });
    });
  } finally {
    await command(['docker','rm','-f',name], { allowFailure: true, cleanup: true }).catch(() => {});
    await rm(envFile, { force: true });
  }
}
export async function modelPlan(config, incident, evidence, files) {
  const prompt = JSON.stringify({ incident: { id: incident.id, issues: incident.issues, actions: incident.actions }, evidence, sources: files, sourceIndex: await sourceIndex(config.root) });
  const reply = await broker(config, { operation: 'model', incidentId: incident.id, round: incident.calls, inputHash: sha256(prompt) }, () => {
    incident.modelRequests=(incident.modelRequests??0)+1;
    return codexCompletion([
    { role: 'system', content: PLAN_PROMPT }, { role: 'user', content: prompt },
  ], { model: MODEL, reasoningEffort: EFFORT, timeoutMs: Math.max(1000,Math.min(360_000,incident.deadline-Date.now())), binary: process.env.CODEX_BINARY || '/usr/local/bin/codex' });
  }, id=>incident.receipts.push(id));
  return validatePlan(reply.response.content);
}
export async function recoveryStatus(config) {
  return (await broker(config,{operation:'recovery_status'})).result;
}
export async function operation(config, action, snapshot) {
  if (action.type === 'start_service') {
    if (snapshot.services?.[action.target]) throw new Error('service is already running');
    return command(action.target === 'codex' ? ['systemctl','start','filmtech-codex.service'] : ['docker','start',`filmtechnews-${action.target}-1`], { timeout: 90_000 });
  }
  if (action.type === 'restart_worker' || action.type === 'restart_bridge') {
    if (snapshot.usage?.pending_calls || snapshot.usage?.stale_calls) throw new Error('in-flight requests prevent restart');
    if (action.type==='restart_worker' && snapshot.services?.worker && snapshot.heartbeat_age<=180 && snapshot.scheduling_age<=900
        && !(snapshot.problems??[]).some(p=>/未推进/.test(p))) throw new Error('no worker fault justifies a restart');
    if (action.type==='restart_bridge' && snapshot.services?.codex && !snapshot.usage?.unknown_hour) throw new Error('no bridge fault justifies a restart');
    const worker = await inspect('filmtechnews-worker-1');
    const running = worker?.State.Running;
    if (running) await command(['docker','stop','--time','450','filmtechnews-worker-1'], { timeout: 465_000 });
    try {
      if (action.type === 'restart_bridge') await command(['systemctl','restart','filmtech-codex.service'], { timeout: 405_000 });
    } finally { if (running) await command(['docker','start','filmtechnews-worker-1'],{cleanup:true}); }
    return;
  }
  if (action.type === 'generate_report') {
    const [kind, key] = action.target.split(':');
    if (snapshot.expected_reports?.[kind] !== key || snapshot.report_presence?.[kind]) throw new Error('edition is not missing and due');
  }
  return broker(config, { operation: 'action', ...action });
}
export async function sendMail(config, message) {
  const mail = await readJson('/etc/filmtech-watchdog.json');
  const script = await readFile(path.join(config.root, 'scripts/watchdog-mail.cjs'), 'utf8');
  const r = await command(['docker','exec','-i','uptime-kuma','node','-e',script], { input: JSON.stringify({ to: mail.recipient, ...message }), timeout: 40_000,cleanup:true });
  return JSON.parse(r.stdout).ok === true;
}

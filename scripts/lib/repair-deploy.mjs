import { cp, mkdir, readFile, writeFile, rename, chmod, lstat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { command, inspect, sqlJson, atomicJson, readJson, sourceFile } from './repair-host.mjs';
import { sha256, editableFile } from './repair-policy.mjs';

const rolesFor = files => [...new Set(files.flatMap(f => f.path.startsWith('apps/web/') ? ['web']
  : f.path.startsWith('apps/api/') ? ['api'] : f.path.startsWith('apps/worker/') ? ['worker']
  : f.path.startsWith('packages/contracts/') ? ['api','worker','web']
  : f.path.startsWith('packages/backend/') ? ['api','worker'] : []))];
export const dependencyFiles = ['package.json','package-lock.json','apps/api/package.json','apps/web/package.json','apps/worker/package.json','packages/backend/package.json','packages/contracts/package.json','industry/package.json'];
export async function dependencyHash(root) {
  return sha256((await Promise.all(dependencyFiles.map(async f=>f+'\n'+await readFile(path.join(root,f),'utf8')))).join('\n'));
}
export const fingerprint = c => sha256(JSON.stringify({ env: [...c.Config.Env].sort(), cmd: c.Config.Cmd, entry: c.Config.Entrypoint,
  user: c.Config.User, workdir: c.Config.WorkingDir, host: c.HostConfig }));
async function frozenHash() {
  return sha256(JSON.stringify(await sqlJson(`WITH frozen AS (SELECT coalesce((value->>'throughId')::bigint,0) AS n FROM settings WHERE key='reports.frozen')
    SELECT jsonb_build_object('reports',(SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM reports r WHERE id<=coalesce((SELECT n FROM frozen),0)),
      'revisions',(SELECT jsonb_agg(to_jsonb(r) ORDER BY report_id,revision) FROM report_revisions r WHERE report_id<=coalesce((SELECT n FROM frozen),0)),
      'frozen',(SELECT value FROM settings WHERE key='reports.frozen'))`)));
}
function composeArgs(tx, overlay, roles) {
  const args = ['docker','compose','-p','filmtechnews'];
  for (const file of [...tx.configFiles, overlay]) args.push('-f', file);
  return [...args,'up','-d','--no-deps','--no-build','--pull','never',...roles];
}
async function replaceFile(target, content, mode) {
  const temp = target + '.repair-' + process.pid + '.tmp';
  await writeFile(temp, content, { mode }); await chmod(temp, mode); await rename(temp, target);
}
export async function rollback(config, directory) {
  const file = path.join(directory, 'deployment.json'), tx = await readJson(file);
  const id=path.basename(directory);
  if(/^[a-zA-Z0-9_-]{8,100}$/.test(id))for(const round of [1,2]){
    const prefix=`filmtech-repair-${id}-${round}`;
    await command(['docker','rm','-f',...['db','http','webcheck','checks'].map(s=>prefix+'-'+s)],{allowFailure:true,cleanup:true}).catch(()=>{});
    await command(['docker','network','rm',prefix],{allowFailure:true,cleanup:true}).catch(()=>{});
  }
  if (!tx || ['rolled_back','accepted'].includes(tx.stage)) return;
  if (tx.stage==='prepared') {
    if (tx.roles.length && tx.workerWasRunning) await command(['docker','start','filmtechnews-worker-1'],{cleanup:true});
    tx.stage='rolled_back'; await atomicJson(file,tx); return;
  }
  const conflicts = [];
  for (const f of tx.files) {
    const current = sha256(await readFile(f.target));
    if (current === f.after) await replaceFile(f.target, await readFile(f.backup), f.mode);
    else if (current !== f.before) conflicts.push(f.path);
  }
  if (tx.roles.length) {
    if (tx.roles.some(r=>r!=='worker')) await command(composeArgs(tx, tx.rollbackOverlay, tx.roles.filter(r => r !== 'worker')), { timeout: 180_000, cwd: config.root,cleanup:true });
    if (tx.workerWasRunning) await command(composeArgs(tx, tx.rollbackOverlay, ['worker']), { timeout: 180_000, cwd: config.root,cleanup:true });
  }
  tx.stage = conflicts.length ? 'rollback_conflict' : 'rolled_back'; tx.conflicts = conflicts;
  await atomicJson(file, tx);
  if (conflicts.length) throw new Error('concurrent source changes prevented a full rollback');
}
export async function acceptDeployment(directory) {
  const file = path.join(directory, 'deployment.json'), tx = await readJson(file);
  if (tx) { tx.stage = 'accepted'; await atomicJson(file, tx); }
}
export async function applyCode(config, incident, files, updateStage) {
  const directory = path.join(config.directory, 'incidents', incident.id), context = path.join(directory, `candidate-${incident.rounds}`);
  await mkdir(context, { recursive: true });
  const overlays = path.join(context, 'patch'); await mkdir(overlays);
  for (const f of files) {
    if (!editableFile(f.path)) throw new Error('protected source edit');
    const current = await sourceFile(config.root, f.path);
    if (current.sha256 !== f.sha256) throw new Error('source changed since diagnosis');
    const dest = path.join(overlays, f.path); await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, f.content, { mode: 0o644 });
  }
  const trusted=path.join(context,'trusted');await mkdir(trusted);
  await mkdir(path.join(trusted,'apps/web'),{recursive:true});
  await cp(path.join(config.root,'apps/web/tests'),path.join(trusted,'apps/web/tests'),{recursive:true});
  await mkdir(path.join(trusted,'deploy'),{recursive:true});
  await cp(path.join(config.root,'deploy/watchdog'),path.join(trusted,'deploy/watchdog'),{recursive:true});
  // Trusted current tests cannot be weakened by the model's edit list.
  await cp(path.join(config.root,'tests'), path.join(trusted,'tests'), { recursive: true });
  await mkdir(path.join(trusted,'scripts'), { recursive: true });
  await cp(path.join(config.root,'scripts/smoke.ts'), path.join(trusted,'scripts/smoke.ts'));
  for (const name of ['scripts/filmtech-repair.mjs','scripts/filmtech-repair-receipt.ts','scripts/lib/repair-policy.mjs','scripts/lib/repair-host.mjs','scripts/lib/repair-deploy.mjs','scripts/lib/codex-client.mjs']) {
    const target=path.join(trusted,name); await mkdir(path.dirname(target),{recursive:true}); await cp(path.join(config.root,name),target);
  }
  if (!/^sha256:[a-f0-9]{64}$/.test(config.validationImage??'') || await dependencyHash(config.root)!==config.dependencyHash) throw new Error('trusted validation dependencies changed or unavailable');
  if (!await inspect(config.validationImage)) throw new Error('validation image unavailable');
  for (const name of dependencyFiles) {
    const target=path.join(trusted,name);await mkdir(path.dirname(target),{recursive:true});await cp(path.join(config.root,name),target);
  }
  const production = Object.fromEntries(await Promise.all(['api','web','worker'].map(async role => [role, await inspect(`filmtechnews-${role}-1`)])));
  if (Object.values(production).some(x => !x)) throw new Error('production baseline unavailable');
  const roles = rolesFor(files), images = {}, prefix = `filmtech-repair-${incident.id}-${incident.rounds}`;
  const validation = prefix + '-validation';
  await updateStage('testing', '在隔离容器与测试库验证候选修改');
  const run = (args, label, timeout = 120_000) => command(args, { timeout, log: path.join(context,label + '.log'), cwd: config.root });
  const build = async role => {
    const tag = prefix + '-' + role;
    const baseTag='filmtech-repair-base:'+production[role].Image.replace('sha256:','').slice(0,20);
    await run(['docker','tag',production[role].Image,baseTag],'pin-base-'+role);
    const dockerfile = path.join(context, 'Dockerfile.' + role);
    let recipe=`FROM ${baseTag}\nUSER root\nCOPY --chown=node:node patch/ /app/\nUSER node\n`;
    if(role==='web') {
      await run(['docker','tag',config.validationImage,'filmtech-repair-dependencies:current'],'pin-dependencies');
      recipe=`FROM filmtech-repair-dependencies:current AS deps\nFROM ${baseTag} AS built\nUSER root\nCOPY --from=deps --chown=node:node /app/ /app/\nCOPY --chown=node:node patch/ /app/\nUSER node\nRUN npm run build -w @aihot/web\nFROM ${baseTag}\nUSER root\nCOPY --chown=node:node patch/ /app/\nCOPY --from=built --chown=node:node /app/apps/web/build/ /app/apps/web/build/\nUSER node\nRUN node apps/web/static-assets.ts\n`;
    }
    await writeFile(dockerfile,recipe);
    await run(['docker','build','--network','none','--pull=false','-f',dockerfile,'-t',tag,context], 'build-' + role, 360_000);
    return tag;
  };
  images.api=await build('api');
  for(const role of ['web','worker'])await run(['docker','tag',production[role].Image,prefix+'-baseline-'+role],'pin-test-'+role);
  await run(['docker','tag',config.validationImage,'filmtech-repair-dependencies:current'],'pin-test-dependencies');
  const validationDockerfile=path.join(context,'Dockerfile.validation');
  await writeFile(validationDockerfile,`FROM filmtech-repair-dependencies:current AS deps\nFROM ${prefix}-baseline-web AS web\nFROM ${prefix}-baseline-worker AS worker\nFROM ${images.api}\nUSER root\nCOPY --from=web --chown=node:node /app/apps/web/ /app/apps/web/\nCOPY --from=worker --chown=node:node /app/apps/worker/ /app/apps/worker/\nCOPY --from=deps --chown=node:node /app/ /app/\nCOPY --chown=node:node trusted/ /app/\nCOPY --chown=node:node patch/ /app/\nUSER node\nRUN npm run build -w @aihot/web && node apps/web/static-assets.ts\n`);
  await run(['docker','build','--network','none','--pull=false','-f',validationDockerfile,'-t',validation,context],'build-validation',360_000);
  const network = prefix, db = prefix + '-db', api = prefix + '-http', web = prefix + '-webcheck',checks=prefix+'-checks';
  const envFile = path.join(context,'test.env');
  await writeFile(envFile, [`DATABASE_URL=postgres://aihot:repair-test-only@${db}:5432/filmtech_repair_test`,
    'COLLECT_ENABLED=false','MODEL_CALLS_ENABLED=false','FEISHU_INTERNAL_ENABLED=false','FEISHU_CONTENT_PUSH_ENABLED=false','INDEXNOW_SUBMIT_ENABLED=false',
    'AIHOT_CREDENTIALS_DIR=/nonexistent-repair-credentials','AIHOT_DATA_DIR=/tmp/repair-data','AIHOT_ENVIRONMENT=test','LOG_LEVEL=error',
    'SESSION_SECRET=repair-test-session-0123456789abcdef','IMG_PROXY_SIGN_SECRET=repair-test-image-0123456789abcdef','ADMIN_PASSWORD=repair-test-admin-0123456789',
    'API_HOST=0.0.0.0','API_PORT=3001','WEB_HOST=0.0.0.0','WEB_PORT=3000',`API_BASE_URL=http://${api}:3001`,`SITE_URL=http://${web}:3000`,`MCP_ALLOWED_HOSTS=${web}`].join('\n')+'\n',{mode:0o600});
  try {
    await run(['docker','network','create','--internal',network], 'test-network');
    await run(['docker','run','-d','--name',db,'--network',network,'--cpus','0.5','--memory','384m','-e','POSTGRES_USER=aihot','-e','POSTGRES_PASSWORD=repair-test-only','-e','POSTGRES_DB=filmtech_repair_test','postgres:17-bookworm'], 'test-database');
    let ready = false;
    for (let i=0;i<40;i++) {
      if ((await command(['docker','exec',db,'pg_isready','-U','aihot','-d','filmtech_repair_test'], {allowFailure:true})).code===0) {ready=true;break;}
      await delay(500);
    }
    if (!ready) throw new Error('isolated test database unavailable');
    await run(['docker','run','--rm','--name',checks,'--network',network,'--cpus','1','--memory','1536m','--env-file',envFile,'--entrypoint','/bin/sh',validation,'-c','node scripts/migrate.ts && node scripts/seed.ts --topics-only && npm run typecheck && npm run build -w @aihot/web && node --test apps/web/tests/*.test.ts && npm test'], 'project-checks', 600_000);
    // Python tests run against a staged monitor, with all I/O mocked by their trusted fixtures.
    const pyDir = path.join(context,'python');
    await mkdir(path.join(pyDir,'scripts'), {recursive:true}); await mkdir(path.join(pyDir,'tests'));
    const monitor = files.find(f=>f.path==='scripts/filmtech-watchdog.py');
    await writeFile(path.join(pyDir,'scripts/filmtech-watchdog.py'),monitor?.content ?? await readFile(path.join(config.root,'scripts/filmtech-watchdog.py'),'utf8'));
    await cp(path.join(config.root,'tests/watchdog_test.py'),path.join(pyDir,'tests/watchdog_test.py'));
    await run(['python3','-m','unittest','discover','-s',path.join(pyDir,'tests'),'-p','watchdog_test.py'],'monitor-checks');
    for (const [name,cmd] of [[api,['node','apps/api/src/main.ts']],[web,['node','apps/web/server.ts']]]) {
      await run(['docker','run','-d','--name',name,'--network',network,'--cpus','0.5','--memory','384m','--env-file',envFile,validation,...cmd], 'start-' + name);
    }
    let serving=false;
    for(let attempt=0;attempt<30;attempt++){
      const check=await command(['docker','exec',web,'node','-e','fetch("http://127.0.0.1:3000/api/health",{signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))'],{allowFailure:true,timeout:5000});
      if(check.code===0){serving=true;break;}
      await delay(1000);
    }
    if(!serving)throw new Error('candidate API/web did not become ready');
    await run(['docker','exec',web,'node','scripts/smoke.ts','--base',`http://${web}:3000`],'candidate-smoke',120_000);
  } finally {
    for(const name of [api,web])await command(['docker','logs',name],{log:path.join(context,name===api?'candidate-api-runtime.log':'candidate-web-runtime.log'),allowFailure:true,cleanup:true}).catch(()=>{});
    await command(['docker','rm','-f',db,api,web,checks],{allowFailure:true,cleanup:true}).catch(()=>{});
    await command(['docker','network','rm',network],{allowFailure:true,cleanup:true}).catch(()=>{});
  }
  for (const role of roles.filter(r=>r!=='api')) images[role] = await build(role);
  const configFiles = production.api.Config.Labels['com.docker.compose.project.config_files'].split(',');
  if (!configFiles.length || configFiles.some(f=>!path.resolve(f).startsWith(config.root+'/'))) throw new Error('untrusted Compose baseline');
  const overlay = path.join(context,'candidate.compose.json'), rollbackOverlay=path.join(context,'rollback.compose.json');
  await atomicJson(overlay,{services:Object.fromEntries(roles.map(r=>[r,{image:images[r]}]))});
  const originalTags={};
  for(const role of roles){originalTags[role]=prefix+'-rollback-'+role;await run(['docker','tag',production[role].Image,originalTags[role]],'pin-rollback-'+role);}
  await atomicJson(rollbackOverlay,{services:Object.fromEntries(roles.map(r=>[r,{image:originalTags[r]}]))});
  const tx={stage:'prepared',files:[],roles,configFiles,overlay,rollbackOverlay,workerWasRunning:production.worker.State.Running,
    fingerprints:Object.fromEntries(roles.map(r=>[r,fingerprint(production[r])])),frozenHash:await frozenHash()};
  for (const f of files) {
    const targets=[path.join(config.root,f.path)];
    if (f.path==='deploy/watchdog/index.html') targets.push('/var/lib/filmtech-watchdog-public/index.html');
    for (const target of targets) {
      const bytes=await readFile(target), backup=path.join(context,'backup',sha256(target)); await mkdir(path.dirname(backup),{recursive:true}); await writeFile(backup,bytes,{mode:0o600});
      if (target===path.join(config.root,f.path) && sha256(bytes)!==f.sha256) throw new Error('concurrent source change before deployment');
      tx.files.push({path:f.path,target,backup,before:sha256(bytes),after:sha256(f.content),mode:(await lstat(target)).mode&0o777});
    }
  }
  const transactionFile=path.join(directory,'deployment.json'); await atomicJson(transactionFile,tx);
  try {
    await updateStage('deploying','候选测试通过，备份并部署本次修改');
    for (const role of roles) if ((await inspect(`filmtechnews-${role}-1`)).Id!==production[role].Id) throw new Error('production container changed during candidate tests');
    if (roles.length && tx.workerWasRunning) await run(['docker','stop','--time','450','filmtechnews-worker-1'],'drain-worker',465_000);
    tx.stage='deploying'; await atomicJson(transactionFile,tx);
    for (const f of tx.files) {
      if (sha256(await readFile(f.target))!==f.before) throw new Error('concurrent source change at commit');
      await replaceFile(f.target, files.find(x=>x.path===f.path).content,f.mode);
    }
    if (roles.some(r=>r!=='worker')) await run(composeArgs(tx,overlay,roles.filter(r=>r!=='worker')),'deploy-services',180_000);
    if (await frozenHash()!==tx.frozenHash) throw new Error('frozen reports changed');
    if (roles.includes('worker') || roles.length && tx.workerWasRunning) {
      if (roles.includes('worker')) await run(composeArgs(tx,overlay,['worker']),'deploy-worker',180_000);
      else await run(['docker','start','filmtechnews-worker-1'],'resume-worker');
    }
    for (const role of roles) if (fingerprint(await inspect(`filmtechnews-${role}-1`))!==tx.fingerprints[role]) throw new Error('runtime configuration changed');
    await run(['systemctl','start','filmtech-watchdog@sample.service'],'refresh-watchdog');
    tx.stage='verifying'; await atomicJson(transactionFile,tx);
    incident.actions.push(`代码部署：${files.map(f=>f.path).join('、')}；隔离测试、构建及候选站点检查通过`);
  } catch (e) { await rollback(config,directory); incident.rollback='已回退本次代码和镜像'; throw e; }
}

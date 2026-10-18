#!/usr/bin/env node
// Run explicitly after a reviewed dependency change; the incident controller cannot edit this file.
import { mkdir,cp,writeFile } from 'node:fs/promises';
import path from 'node:path';
import { dependencyFiles,dependencyHash } from './lib/repair-deploy.mjs';
import { readJson,atomicJson,command } from './lib/repair-host.mjs';

const file='/etc/filmtech-repair.json',config=await readJson(file);
if(config?.root!=='/opt/filmtechnews'||config.enabled)throw new Error('disable automatic repair before preparing dependencies');
const hash=await dependencyHash(config.root),context=path.join(config.directory,'dependencies',hash);
await mkdir(context,{recursive:true});
for(const name of dependencyFiles){const target=path.join(context,name);await mkdir(path.dirname(target),{recursive:true});await cp(path.join(config.root,name),target);}
await writeFile(path.join(context,'Dockerfile'),'FROM node:24-trixie-slim\nWORKDIR /app\nCOPY . .\nRUN npm ci --include=dev --no-audit --no-fund\n');
const tag='filmtech-repair-dependencies:'+hash.slice(0,20);
await command(['docker','build','--pull=false','-t',tag,context],{timeout:600_000,log:path.join(context,'build.log')});
const image=JSON.parse((await command(['docker','image','inspect',tag])).stdout)[0].Id;
await atomicJson(file,{...config,dependencyHash:hash,validationImage:image});
console.log(JSON.stringify({prepared:true,dependencyHash:hash,validationImage:image}));

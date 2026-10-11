// Real production server and filesystem permissions; no database or external requests.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmod, copyFile, cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

let web: ChildProcess;
let candidate: ChildProcess;
let origin: string;
let fixture: string;
let assetDir: string;
let prefix: string;
let logs = "";
const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>logo</text></svg>';

before(async () => {
  fixture = await mkdtemp(fileURLToPath(new URL("../.static-test-", import.meta.url)));
  await mkdir(path.join(fixture, "build"));
  await cp(fileURLToPath(new URL("../build/client", import.meta.url)), path.join(fixture, "build/client"), { recursive: true });
  await symlink(fileURLToPath(new URL("../build/server", import.meta.url)), path.join(fixture, "build/server"));
  for (const file of ["server.ts", "static-assets.ts"]) await copyFile(fileURLToPath(new URL(`../${file}`, import.meta.url)), path.join(fixture, file));
  prefix = "/static-fixture";
  assetDir = path.join(fixture, "build/client", prefix);
  await mkdir(assetDir);
  await writeFile(path.join(assetDir, "good.svg"), svg);
  await writeFile(path.join(assetDir, "unreadable.svg"), svg);
  await writeFile(path.join(assetDir, "large.bin"), Buffer.alloc(8 * 1024 * 1024, 1));
  web = spawn(process.execPath, [path.join(fixture, "server.ts")], {
    env: { ...process.env, WEB_HOST: "127.0.0.1", WEB_PORT: "0", COLLECT_ENABLED: "false", MODEL_CALLS_ENABLED: "false" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`web did not start: ${logs}`)), 15_000);
    web.on("exit", () => { clearTimeout(timeout); reject(new Error(`web exited: ${logs}`)); });
    web.stderr!.on("data", (chunk) => { logs += String(chunk); });
    web.stdout!.on("data", (chunk) => {
      logs += String(chunk);
      const match = logs.match(/"msg":"web started","port":(\d+)/);
      if (match) { origin = `http://127.0.0.1:${match[1]}`; clearTimeout(timeout); resolve(); }
    });
  });
  await chmod(path.join(assetDir, "unreadable.svg"), 0);
});

after(async () => {
  if (candidate && candidate.exitCode === null) { candidate.kill("SIGTERM"); await once(candidate, "exit"); }
  if (web && web.exitCode === null) { web.kill("SIGTERM"); await once(web, "exit"); }
  if (fixture) {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("static GET and HEAD preserve content, type and cache headers", async () => {
  const res = await fetch(`${origin}${prefix}/good.svg`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "image/svg+xml");
  assert.equal(res.headers.get("Content-Length"), String(Buffer.byteLength(svg)));
  assert.equal(res.headers.get("Cache-Control"), "public, max-age=3600");
  assert.equal(await res.text(), svg);
  const head = await fetch(`${origin}${prefix}/good.svg`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("Content-Length"), String(Buffer.byteLength(svg)));
  assert.equal(await head.text(), "");
});

test("unreadable static files return uncached 500 while the same process keeps serving", async () => {
  for (let i = 0; i < 4; i++) {
    const res = await fetch(`${origin}${prefix}/unreadable.svg`);
    assert.equal(res.status, 500);
    assert.equal(res.headers.get("Cache-Control"), "no-store");
    assert.equal(await res.text(), "Internal error");
    const good = await fetch(`${origin}${prefix}/good.svg`);
    assert.equal(good.status, 200);
    assert.equal(await good.text(), svg);
    assert.equal(web.exitCode, null);
  }
  assert.match(logs, /EACCES/);
  assert.doesNotMatch(logs, /Unhandled 'error' event/);
});

test("a disconnected static download does not stop subsequent requests", async () => {
  await new Promise<void>((resolve, reject) => {
    const req = request(`${origin}${prefix}/large.bin`, (res) => {
      assert.equal(res.statusCode, 200);
      res.once("data", () => { res.destroy(); resolve(); });
      res.once("error", reject);
    });
    req.once("error", reject);
    req.end();
  });
  const good = await fetch(`${origin}${prefix}/good.svg`);
  assert.equal(good.status, 200);
  assert.equal(await good.text(), svg);
  assert.equal(web.exitCode, null);
  assert.doesNotMatch(logs, /ERR_STREAM_PREMATURE_CLOSE/);
});

async function rejectedCandidate(expected: RegExp) {
  let candidateLogs = "";
  candidate = spawn(process.execPath, [path.join(fixture, "server.ts")], {
    env: { ...process.env, WEB_HOST: "127.0.0.1", WEB_PORT: "0", COLLECT_ENABLED: "false", MODEL_CALLS_ENABLED: "false" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  candidate.stdout!.on("data", (chunk) => { candidateLogs += String(chunk); });
  candidate.stderr!.on("data", (chunk) => { candidateLogs += String(chunk); });
  const [code] = await once(candidate, "exit");
  assert.notEqual(code, 0);
  assert.match(candidateLogs, expected);
  assert.doesNotMatch(candidateLogs, /web started/);
  const good = await fetch(`${origin}${prefix}/good.svg`);
  assert.equal(good.status, 200);
  assert.equal(await good.text(), svg);
}

test("a candidate with unreadable assets exits before accepting traffic", { timeout: 10_000 }, async () => {
  await rejectedCandidate(/EACCES/);
});

test("a candidate with a missing configured logo exits before accepting traffic", { timeout: 10_000 }, async () => {
  await chmod(path.join(assetDir, "unreadable.svg"), 0o644);
  await rm(path.join(fixture, "build/client/source-logos/mixonline.svg"));
  await rejectedCandidate(/ENOENT.*mixonline\.svg/);
});

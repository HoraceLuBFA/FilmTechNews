// Private worker-side adapter. Never publish this listener through the site reverse proxy.
import { createServer } from 'node:http';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { codexCompletion, CodexOutcomeError } from './lib/codex-client.mjs';
const token = process.env.CODEX_BRIDGE_TOKEN;
const model = process.env.CODEX_BRIDGE_MODEL || 'gpt-5.6-sol';
const host = process.env.CODEX_BRIDGE_HOST || '127.0.0.1';
const port = Number(process.env.CODEX_BRIDGE_PORT || 3320);
const timeoutMs = Number(process.env.CODEX_BRIDGE_TIMEOUT_MS || 110_000);
const maxConcurrent = Number(process.env.CODEX_BRIDGE_CONCURRENCY || 4);
if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 16) throw new Error('CODEX_BRIDGE_CONCURRENCY must be between 1 and 16');
if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 900_000) throw new Error('CODEX_BRIDGE_TIMEOUT_MS must be between 1000 and 900000');
if (!token || token.length < 32) throw new Error('Set a private CODEX_BRIDGE_TOKEN of at least 32 characters');
let active = 0;
const admissionPath = resolve(process.env.CODEX_BRIDGE_ADMISSION_FILE || '.data/codex-admission.json');
let admission = null, admissionVersion = 0, persistence = Promise.resolve();
function safeAdmission(value) {
  if (!value || value.model !== model || typeof value.retryAt !== 'string' || typeof value.observedAt !== 'string') return null;
  const retryAt = Date.parse(value.retryAt), observedAt = Date.parse(value.observedAt);
  if (!Number.isFinite(retryAt) || !Number.isFinite(observedAt) || observedAt > Date.now() + 60_000 || retryAt < observedAt || retryAt - observedAt > 3_600_000) return null;
  return { model, retryAt: new Date(retryAt).toISOString(), observedAt: new Date(observedAt).toISOString() };
}
try {
  const stored = JSON.parse(await readFile(admissionPath, 'utf8'));
  if (stored?.model === model) {
    admission = safeAdmission(stored);
    if (!admission) throw new Error('Invalid persisted admission state');
  }
} catch (error) {
  if (error.code !== 'ENOENT') throw new Error('Cannot load private admission state');
}
function persistAdmission() {
  const value = admission;
  persistence = persistence.then(async () => {
    if (!value) return rm(admissionPath, { force: true });
    await mkdir(dirname(admissionPath), { recursive: true, mode: 0o700 });
    const temporary = `${admissionPath}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(value) + '\n', { mode: 0o600 });
    await rename(temporary, admissionPath);
  }).catch(() => console.error(JSON.stringify({ event: 'codex-admission-persist-failed' })));
}
function observeAdmission(value) {
  const next = safeAdmission({ model, ...value });
  if (!next) return;
  if (admission && Date.parse(admission.retryAt) > Date.parse(next.retryAt)) next.retryAt = admission.retryAt;
  admission = next; admissionVersion++; persistAdmission();
  console.error(JSON.stringify({ event: 'codex-admission-wait', ...admission }));
}
const server = createServer(async (req, res) => {
  const reply = (status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
  const supplied = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from(`Bearer ${token}`);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return reply(401, { error: 'Unauthorized' });
  if (req.method === 'GET' && req.url === '/health') return reply(200, { ok: true, model, reasoningEffort: 'medium', timeoutMs, maxConcurrent, active, admission: admission ? { ...admission, active } : null });
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return reply(404, { error: 'Not found' });
  const deferAdmission = () => {
    if (!admission) return false;
    const remaining = Date.parse(admission.retryAt) - Date.now();
    if (remaining <= 0 && active === 0) return false;
    reply(429, { error: 'Private model admission is waiting', code: 'provider_admission' }, {
      'x-provider-outcome': 'deferred', 'Retry-After': String(remaining > 0 ? Math.max(1, Math.ceil(remaining / 1000)) : 5),
    });
    return true;
  };
  if (deferAdmission()) return;
  let body = '';
  try {
    for await (const chunk of req) { body += chunk; if (body.length > 160_000) return reply(413, { error: 'Input too large' }); }
    body = JSON.parse(body);
  } catch { return reply(400, { error: 'Invalid JSON' }); }
  if (body.model !== model || !Array.isArray(body.messages) || !body.messages.length || body.messages.some(m => !['system', 'user'].includes(m.role) || typeof m.content !== 'string')) return reply(400, { error: 'Configured model and system/user text messages required' });
  // Body reads yield to other requests and CLI observations; check both gates immediately before
  // incrementing active so concurrent arrivals cannot bypass cooling or its single recovery task.
  if (deferAdmission()) return;
  if (active >= maxConcurrent) return reply(429, { error: 'Private model worker is busy' });
  active++;
  const started = Date.now(), admittedVersion = admissionVersion;
  try {
    const result = await codexCompletion(body.messages, { model, timeoutMs, binary: process.env.CODEX_BINARY || 'codex', onAdmission: observeAdmission });
    if (admission && started >= Date.parse(admission.observedAt) && admissionVersion === admittedVersion) {
      console.error(JSON.stringify({ event: 'codex-admission-cleared', ...admission }));
      admission = null; admissionVersion++; persistAdmission();
    }
    console.error(JSON.stringify({ event: 'codex-observation', outcome: 'received', elapsedMs: Date.now() - started, progress: result.progress }));
    reply(200, { id: `codex-${randomUUID()}`, model, choices: [{ message: { role: 'assistant', content: result.content }, finish_reason: 'stop' }], usage: result.usage, provider: 'codex-chatgpt', cost: null });
  } catch (error) {
    console.error(JSON.stringify({ event: 'codex-outcome-unknown', reason: error instanceof CodexOutcomeError ? error.reason : 'spawn', exitCode: error instanceof CodexOutcomeError ? error.exitCode : null, diagnostic: error instanceof CodexOutcomeError ? error.diagnostic : 'spawn', elapsedMs: Date.now() - started, progress: error.progress ?? null }));
    // A killed or failed CLI may already have consumed quota. Receipts must not auto-retry it.
    reply(502, { error: 'Codex result unavailable; inspect the receipt before retrying' }, { 'x-provider-outcome': 'unknown' });
  } finally { active--; }
});
server.requestTimeout = timeoutMs + 10_000;
server.listen(port, host, () => console.log(`Private Codex bridge listening on ${host}:${port}`));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close());

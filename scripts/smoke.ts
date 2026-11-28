// Opens the site's main pages and machine exits and checks each answers: the whole-site check after a
// deploy, and CI's check of the built site on an empty database.
//   node scripts/smoke.ts [--base http://localhost:3000]
import { SITE } from "@aihot/industry/site";
import { FEATURES } from "@aihot/industry/features";
import { MCP_TOOL_NAMES } from "@aihot/contracts/mcp";
import { SOURCE_DIRECTORY } from "@aihot/industry/source-directory";

const at = process.argv.indexOf("--base");
const base = (at > 0 ? process.argv[at + 1] : process.env.SITE_URL) ?? "http://localhost:3000";

const PAGES = ["/", "/all", "/hot", "/daily", "/weekly", "/monthly", "/daily/archive", "/topics", "/source-directory", "/starred", "/agent", "/about", "/support", "/changelog", "/feedback", "/terms", "/privacy", "/more", "/admin/login"];
const MACHINE: Array<[path: string, type: RegExp]> = [
  ["/api/health", /json/],
  ["/api/v1/items", /json/],
  ["/api/v1/hot-topics", /json/],
  ["/api/v1/selected/snapshot", /json/],
  ["/feed.xml", /xml/],
  ["/feed/all.xml", /xml/],
  ["/feed/weekly.xml", /xml/],
  ["/feed/monthly.xml", /xml/],
  ["/api/v1/weeklies", /json/],
  ["/api/v1/monthlies", /json/],
  ["/api/v1/agent", /text\/markdown/],
  ["/llms.txt", /text\/plain/],
  ["/robots.txt", /text\/plain/],
  ["/sitemap.xml", /xml/],
  ["/manifest.webmanifest", /manifest/],
  ["/openapi-v1.json", /json/],
  ["/og/site.png", /image\/png/],
  ["/icon.png", /image\/png/],
  ["/favicon.ico", /icon/],
];
// The leaderboard pages answer 503 until the first round is published (a fresh site computes it when
// the worker starts; with collection off there is nothing to compute).
const LEADERBOARD = FEATURES.leaderboard ? ["/leaderboard", "/leaderboard/rules", "/leaderboard/sources"] : [];
PAGES.push(...LEADERBOARD);
if (FEATURES.codexResetMonitor) PAGES.push("/codex-reset");

let failed = 0;
async function check(path: string, expect: (res: Response, body: string) => string | null, init?: RequestInit, expectedStatus = 200, label = path) {
  try {
    const res = await fetch(base + path, { redirect: "manual", signal: AbortSignal.timeout(30_000), ...init });
    const body = res.headers.get("content-type")?.startsWith("image/") ? "" : await res.text();
    if (res.headers.get("content-type")?.startsWith("image/")) await res.arrayBuffer();
    if (res.status === 503 && LEADERBOARD.includes(path)) {
      console.log(`– ${path}  no leaderboard round published yet`);
      return;
    }
    const problem = res.status !== expectedStatus ? `HTTP ${res.status}` : expect(res, body);
    console.log(`${problem ? "✗" : "✓"} ${label}${problem ? `  ${problem}` : ""}`);
    if (problem) failed += 1;
  } catch (error) {
    console.log(`✗ ${label}  ${String(error)}`);
    failed += 1;
  }
}

for (const path of PAGES) await check(path, (_res, body) => (body.includes(SITE.name) ? null : `the page does not name ${SITE.name}`));
for (const [path, type] of MACHINE) await check(path, (res) => (type.test(res.headers.get("content-type") ?? "") ? null : `content-type ${res.headers.get("content-type")}`));
for (const source of SOURCE_DIRECTORY) await check(source.logo, (res) => (/^image\//.test(res.headers.get("content-type") ?? "") ? null : "logo did not return an image"));
await check("/", (_res, body) => (body.includes(SITE.name) ? null : `the page does not name ${SITE.name}`), undefined, 200, "/ after all source logos");
// MCP: the handshake answers with the site's server name.
const mcp = await fetch(`${base}/api/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } } }),
}).then((r) => r.text()).catch((e) => String(e));
const mcpOk = mcp.includes(`"name":"${SITE.mcpPrefix}"`);
console.log(`${mcpOk ? "✓" : "✗"} /api/mcp initialize${mcpOk ? "" : `  ${mcp.slice(0, 200)}`}`);
if (!mcpOk) failed += 1;

// One successful handshake misses proxy bugs on the subsequent connection reuse.
for (const method of ["notifications/initialized", "tools/list", "ping"]) {
  await check("/api/mcp", (res, body) => {
    if (method === "notifications/initialized") return res.status === 202 && !body ? null : `notification status ${res.status}`;
    if (res.status !== 200) return `${method} status ${res.status}`;
    if (method === "tools/list" && !Object.values(MCP_TOOL_NAMES).every((name) => body.includes(`"${name}"`))) return "missing MCP tools";
    return body.includes('"result"') ? null : "missing MCP result";
  }, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", method, ...(method === "notifications/initialized" ? {} : { id: 2 }) }),
  }, method === "notifications/initialized" ? 202 : 200, `/api/mcp ${method}`);
}

console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);

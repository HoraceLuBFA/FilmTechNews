// Verifies MCP with the official SDK client: handshake, discover the configured public tools and exercise their inputs.
// node scripts/mcp-check.ts [url]
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { MCP_TOOL_NAMES as T } from "@aihot/contracts/mcp";
import assert from "node:assert/strict";
const url = new URL(process.argv[2] ?? "http://127.0.0.1:3001/api/mcp");
const client = new Client({ name: "filmtechnews-mcp-check", version: "1.0.0" });
await client.connect(new StreamableHTTPClientTransport(url));
const info = client.getServerVersion?.();
console.log("server:", JSON.stringify(info));
const tools = await client.listTools();
console.log("tools:", tools.tools.map((t) => t.name).join(", "));
assert.deepEqual(tools.tools.map((t) => t.name).sort(), Object.values(T).sort());
const calls: Array<[string, Record<string, unknown>]> = [
  [T.latest, { limit: 2 }],
  [T.search, { q: "HDR监看", limit: 2 }],
  [T.hot, { limit: 3 }],
  [T.daily, {}],
  [T.weekly, {}],
  [T.monthly, {}],
  [T.latest, { limit: 99 }],
];
const hot = await client.callTool({ name: T.hot, arguments: { limit: 1 } });
const storyId = ((hot.structuredContent as any)?.items?.[0]?.links?.story ?? "").split("/").pop();
if (storyId) calls.push([T.story, { public_id: storyId, report_limit: 3 }]);
for (const [name, args] of calls) {
  const r = await client.callTool({ name, arguments: args });
  const text = (r.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
  console.log(`${name} ${JSON.stringify(args)} → ${r.isError ? "ERROR" : "ok"} | ${text.replace(/\n/g, " ").slice(0, 140)}`);
}
await client.close();

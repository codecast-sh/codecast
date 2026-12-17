// Shared setup for the shared MCP server suites: the Vault's seeded team with
// an admin in it, and a fake internet. DNS-over-HTTPS answers and the MCP
// server both come from one replaced `fetch`, so the guard, the client and the
// refresh run as they do in production with nothing leaving the process.
import { afterEach } from "bun:test";
import { api as vaultApi, seed as seedVault, useVaultTestEnv, ANA_TOKEN, BEN_TOKEN, CAT_TOKEN } from "./secrets.testkit";

export { ANA_TOKEN, BEN_TOKEN, CAT_TOKEN } from "./secrets.testkit";
export const api = vaultApi;

/** Made at runtime, fresh each run: a literal key-shaped string in the source would trip secret scanners. */
const fakeKey = () => `mcp-key-${crypto.randomUUID().replaceAll("-", "")}`;
export const KEY = fakeKey();
export const OTHER_KEY = fakeKey();
export const URL_ = "https://mcp.example.com/azure";

/** Ana administers Acme, Ben is a member of it, Cat belongs to Beta only. */
export async function seed() {
  const world = await seedVault();
  await world.t.run(async (ctx: any) => {
    const membership = await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", world.ana).eq("team_id", world.acme)).first();
    await ctx.db.patch(membership._id, { role: "admin" });
  });
  return world;
}

export const TOOLS = [
  { name: "list_groups", description: "List resource groups", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "delete_group", description: "Delete a resource group", inputSchema: { type: "object", properties: { name: { type: "string" } } } },
];

export type FakeServer = {
  /** What tools/list answers with. */
  tools: any[];
  /** Answer every MCP request with this HTTP status. */
  status?: number;
  /** Answer initialize with a JSON-RPC error that echoes this text. */
  echo?: string;
  /** Every request an MCP server got: its url, header names (lowercased) and body. */
  seen: { url: string; headers: Record<string, string>; body?: any }[];
  /** Hosts whose DNS answer is a private address. */
  privateHosts: Set<string>;
  /** What tools/call answers with: a JSON-RPC payload (`{ result }` or `{ error }`). Default: one text part naming the tool. */
  onCall?: (params: any, headers: Record<string, string>) => any | Promise<any>;
};

const realFetch = globalThis.fetch;

/** The Vault's test environment, and fetch put back after each test. Call once per test file. */
export function useMcpTestEnv() {
  useVaultTestEnv();
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
}

/** Replace fetch with a world of one MCP server and a public DNS. Restored after each test. */
export function installFakeInternet(initial: Partial<FakeServer> = {}): FakeServer {
  const world: FakeServer = { tools: TOOLS, seen: [], privateHosts: new Set(), ...initial };
  globalThis.fetch = (async (input: any, init: RequestInit = {}) => {
    const url = String(input);
    if (url.startsWith("https://cloudflare-dns.com/") || url.startsWith("https://dns.google/")) {
      const params = new URL(url).searchParams;
      const host = params.get("name") ?? "";
      const data = world.privateHosts.has(host) ? "10.0.0.9" : "93.184.216.34";
      const answer = params.get("type") === "A" ? [{ type: 1, data, TTL: 0 }] : [];
      return new Response(JSON.stringify({ Status: 0, Answer: answer }), { status: 200, headers: { "content-type": "application/dns-json" } });
    }
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    world.seen.push({ url, headers, body });
    if (world.status) return new Response("no", { status: world.status });
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    if (body && body.id === undefined) return new Response(null, { status: 202 });
    const reply = (payload: any) => new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...payload }), { status: 200, headers: { "content-type": "application/json" } });
    if (world.echo) return reply({ error: { code: -32000, message: `rejected: ${world.echo}` } });
    if (body.method === "tools/call") return reply(world.onCall ? await world.onCall(body.params, headers) : { result: { content: [{ type: "text", text: `ran ${body.params.name}` }] } });
    if (body.method === "initialize") return reply({ result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "azure", version: "1" } } });
    return reply({ result: { tools: world.tools } });
  }) as typeof fetch;
  return world;
}

export { BEN_TOKEN as MEMBER_TOKEN, CAT_TOKEN as OUTSIDER_TOKEN, ANA_TOKEN as ADMIN_TOKEN };

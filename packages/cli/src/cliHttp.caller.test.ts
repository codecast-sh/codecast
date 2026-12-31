import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cliFetch, cliFetchRead } from "./cliHttp.js";
import { buildStableContext } from "./stableContext.js";
import { CALLER_CONVERSATION_HEADER, CALLER_SESSION_HEADER } from "@codecast/shared/contracts/memoryCaller";

// Every call an agent's shell makes names its session, in one place (cliHttp),
// so the server can apply the session's no-memory setting. A person's shell
// names nothing.

const realFetch = globalThis.fetch;
const KEYS = ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "GROK_SESSION_ID", "ANTIGRAVITY_CONVERSATION_ID", "CODECAST_SESSION_ID", "CODECAST_MANAGED_SESSION", "CODECAST_CONVERSATION_ID"];
let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
});

function capture() {
  const seen: Headers[] = [];
  globalThis.fetch = (async (_url, init) => {
    seen.push(new Headers(init?.headers));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  return seen;
}

describe("the caller headers", () => {
  test("an agent's call carries its session uuid and conversation id, read or write", async () => {
    process.env.CLAUDE_CODE_SESSION_ID = "uuid-1";
    process.env.CODECAST_CONVERSATION_ID = "conv-1";
    const seen = capture();
    await cliFetch("https://x/cli/read", { method: "POST", headers: { "Content-Type": "application/json" } });
    await cliFetchRead("https://x/cli/search", { method: "POST" });
    expect(seen).toHaveLength(2);
    for (const h of seen) {
      expect(h.get(CALLER_SESSION_HEADER)).toBe("uuid-1");
      expect(h.get(CALLER_CONVERSATION_HEADER)).toBe("conv-1");
    }
    expect(seen[0].get("content-type")).toBe("application/json");
  });

  test("a call to another host or another path carries no session, however it is made", async () => {
    process.env.CLAUDE_CODE_SESSION_ID = "uuid-3";
    process.env.CODECAST_CONVERSATION_ID = "conv-3";
    const seen = capture();
    await cliFetchRead("https://registry.modelcontextprotocol.io/v0/servers?limit=1", { headers: { Accept: "application/json" } });
    await cliFetch("https://example.com/not-cli", { method: "POST" });
    await cliFetch("not a url", { method: "POST" }).catch(() => {});
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const h of seen) {
      expect(h.has(CALLER_SESSION_HEADER)).toBe(false);
      expect(h.has(CALLER_CONVERSATION_HEADER)).toBe(false);
    }
  });

  test("a person's own shell sends neither", async () => {
    const seen = capture();
    await cliFetch("https://x/cli/read", { method: "POST" });
    expect(seen[0].has(CALLER_SESSION_HEADER)).toBe(false);
    expect(seen[0].has(CALLER_CONVERSATION_HEADER)).toBe(false);
  });

  test("a retried attempt names the session again", async () => {
    process.env.CODECAST_SESSION_ID = "uuid-2";
    const seen: Headers[] = [];
    let calls = 0;
    globalThis.fetch = (async (_url, init) => {
      seen.push(new Headers(init?.headers));
      return ++calls < 2 ? new Response("{}", { status: 503 }) : new Response("{}", { status: 200 });
    }) as typeof fetch;
    await cliFetchRead("https://x/cli/feed", { method: "POST" }, { retries: 1 });
    expect(seen.map((h) => h.get(CALLER_SESSION_HEADER))).toEqual(["uuid-2", "uuid-2"]);
  }, 30_000);

  test("the recent sessions list the SessionStart hook reads names the session it is for", async () => {
    const seen: Record<string, Headers> = {};
    globalThis.fetch = (async (input, init) => {
      seen[String(input)] = new Headers(init?.headers);
      return new Response(JSON.stringify({ conversations: [] }), { status: 200 });
    }) as typeof fetch;
    await buildStableContext({ auth_token: "secret", convex_url: "https://example.cloud" }, { mode: "team", global: false, cwd: "/repo", session: "conversations123" });
    expect(seen["https://example.site/cli/feed"].get(CALLER_CONVERSATION_HEADER)).toBe("conversations123");
  });
});

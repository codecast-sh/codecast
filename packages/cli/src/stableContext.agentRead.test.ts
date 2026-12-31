import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { prepareLaunchStableContext, refreshStableCache, warmStableCaches } from "./stableContext";
import { codecastDirFollowsHome } from "./test-helpers/codecastDir.js";

// The recent sessions list is for an agent whether or not a session is named:
// the daemon's warmer names none, and the next session starts from what it
// cached. So every read of /cli/feed says so in its body (`agent_read`), and
// the server leaves out a session started without memory.

codecastDirFollowsHome();
const originalFetch = globalThis.fetch;
let scratch: string | undefined;
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

const config = { auth_token: "secret", convex_url: "https://example.cloud" };

function feedReads() {
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/cli/feed")) {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ conversations: [] }), { status: 200 });
    }
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  return bodies;
}

describe("every stable-context read of the feed is for an agent", () => {
  test("a refresh and a launch, whether or not they name a session", async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "stable-agent-read-"));
    const bodies = feedReads();
    await refreshStableCache(config, { mode: "team", global: false, cwd: "/repo", cacheDir: scratch });
    await prepareLaunchStableContext(config, { mode: "team", global: false, cwd: "/repo", session: "jx7example", cacheDir: scratch });
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) expect(body.agent_read).toBe(true);
  });

  test("the daemon's warmer, which names no session", async () => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "stable-agent-read-"));
    feedReads();
    setSystemTime(Date.now() - 11 * 60_000);
    try { await refreshStableCache(config, { mode: "team", global: false, cwd: scratch, cacheDir: scratch }); } finally { setSystemTime(); }
    const bodies = feedReads();
    expect(await warmStableCaches(config, scratch, Date.now(), () => 0)).toBe(1);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].agent_read).toBe(true);
  });
});

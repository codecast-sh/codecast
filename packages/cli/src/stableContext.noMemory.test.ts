// The start block of a session without memory: the project's goal and
// instructions stay, its pinned docs and the recent sessions go, and one line
// says why. The cache it renders from was built without any session.
import { afterEach, describe, expect, test } from "bun:test";
import { NO_MEMORY_LINE } from "@codecast/shared/contracts/noMemoryLaunch";
import fs from "fs";
import os from "os";
import path from "path";
import { buildStableContext, noMemoryLineOnly, recordStableContext } from "./stableContext";
import { codecastDirFollowsHome } from "./test-helpers/codecastDir.js";

codecastDirFollowsHome();
const originalFetch = globalThis.fetch;
let scratchDir: string | undefined;
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (scratchDir) fs.rmSync(scratchDir, { recursive: true, force: true });
  scratchDir = undefined;
});

const config = { auth_token: "secret", convex_url: "https://example.cloud" };
const projectContext = {
  id: "k1", short_id: "pj-t1", title: "Checkout", goal: "Ship checkout", success_metrics: [], instructions: "Use bun.",
  memory: [{ id: "d1", title: "Fact A", gist: "Alpha." }], memory_more: 2, main_session: { short_id: "jx7eeee", title: "Main" }, is_main: true,
};
const where = {
  workspace: { kind: "team" as const, id: "t1", name: "Acme" },
  session: null, work: { task: null, plan: null, project: null }, seat: { how: "none" as const, handles: [] },
  card: null, chain: [], roles: [], people: [], project_context: projectContext,
};
const conversations = [{ id: "conversation1", title: "Prior work on billing", updated_at: Date.now(), message_count: 3, preview: [] }];
const serve = (async (input: unknown) => {
  const url = String(input);
  if (url.endsWith("/cli/org/where")) return new Response(JSON.stringify(where), { status: 200 });
  if (url.endsWith("/cli/mods/guide")) return new Response("{}", { status: 200 });
  if (url.endsWith("/cli/teams/projects")) return new Response(JSON.stringify({ projects: [] }), { status: 200 });
  if (url.endsWith("/cli/workflows/pool")) return new Response(JSON.stringify({ flows: [] }), { status: 200 });
  return new Response(JSON.stringify({ conversations }), { status: 200 });
}) as typeof fetch;

async function block(noMemory: boolean, source: "startup" | "resume" = "startup") {
  scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "stable-no-memory-"));
  globalThis.fetch = serve;
  return buildStableContext(config, {
    mode: "team", global: false, cwd: "/repo", session: "jx7eeeeeeeeeeeeeeee", cacheDir: scratchDir,
    start: { budgetMs: 1500, source }, ...(noMemory ? { noMemory: true } : {}),
  });
}

describe("start block without memory", () => {
  test("keeps the project goal and instructions, and loses pinned docs and recent sessions", async () => {
    const text = (await block(true))!.text;
    expect(text).toContain("Ship checkout");
    expect(text).toContain("Use bun.");
    expect(text).not.toContain("Fact A");
    expect(text).not.toContain("Prior work on billing");
    expect(text).not.toContain("cast project remember");
    expect(text.split(NO_MEMORY_LINE).length - 1).toBe(1);
  });

  test("the same start for a session with memory has all of it", async () => {
    const text = (await block(false))!.text;
    expect(text).toContain("Fact A");
    expect(text).toContain("Prior work on billing");
    expect(text).not.toContain(NO_MEMORY_LINE);
  });

  test("the record of what was injected holds no session either", async () => {
    const data = JSON.stringify((await block(true))!.data);
    expect(data).not.toContain("Prior work on billing");
    expect(data).not.toContain("Fact A");
  });
});

describe("the line alone, for a launch with stable mode off", () => {
  test("is the one line and no card, and nothing of a person's feed, project or org", () => {
    const built = noMemoryLineOnly();
    expect(built.text).toBe(NO_MEMORY_LINE);
    expect(built.data.items).toEqual([]);
  });

  test("writes no stable-context card, where a built block does", async () => {
    const posts: string[] = [];
    globalThis.fetch = (async (url: string) => { posts.push(String(url)); return new Response("{}"); }) as any;
    await recordStableContext(config, { conversation_id: "c1", data: noMemoryLineOnly().data });
    expect(posts).toEqual([]);
    await recordStableContext(config, { conversation_id: "c1", data: { mode: "solo", injected_at: 1, items: [] } });
    expect(posts).toHaveLength(1);
  });
});

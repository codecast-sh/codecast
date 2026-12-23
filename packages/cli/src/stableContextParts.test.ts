// Claude's session start in two hook outputs: Claude Code shows the agent a 2KB
// preview of any one output past 10,000 characters, so the org block and the
// rest each go out through a hook of their own. These tests run the installed
// scripts, both at once, the way Claude Code does.

import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { orgContextBlock, type OrgWhere } from "@codecast/shared/contracts/orgWhere";
import {
  buildStableContext, CLAUDE_HOOK_OUTPUT_MAX, installStableHook, prepareLaunchStableContext, refreshStableCache, removeStableHook,
} from "./stableContext.js";
import { isStableContextFastPath, stableContextPart } from "./fastPath.js";
import { codecastDirFollowsHome } from "./test-helpers/codecastDir.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { stableHooks } from "./test-helpers/stableHooks.js";

codecastDirFollowsHome();
const originalHome = process.env.HOME;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  process.env.HOME = originalHome;
  for (const c of cleanups.splice(0).reverse()) await c();
});

const SID = "0b7e2f3c-1111-2222-3333-444455556666";
const LAUNCHED = "jx7dddddddddddddddd";
const ONE_PART_HOOK = fs.readFileSync(path.join(import.meta.dir, "__fixtures__", "stable-feed-one-part.sh"), "utf8");

/** The org block at the largest size a workspace has today (8.3KB), and priorities at theirs (3.3KB). */
function where(orgBytes = 8_300): OrgWhere {
  const w: OrgWhere = {
    workspace: { kind: "team", id: "t1", name: "Acme" },
    session: null, work: { task: null, plan: null, project: null }, seat: { how: "none", handles: [] }, card: null, chain: [],
    roles: [{ handle: "growth", name: "Growth", reports_to: "Dev", scope: ["Growth"], whole_workspace: false, seat: false }],
    people: [],
    priorities: true,
    priorities_context: `<priorities>\n${"- pri-7: Ship the beta\n".repeat(140)}</priorities>`,
  };
  const room = orgBytes - Buffer.byteLength(orgContextBlock(w));
  w.roles[0]!.name += "x".repeat(room);
  return w;
}

const conversations = Array.from({ length: 10 }, (_, i) => ({
  id: `conversation${i}`, title: `Prior work ${i}`, updated_at: Date.now(), message_count: 3,
  preview: [{ role: "user", content: "A message that takes up room. ".repeat(20), line: 1 }],
}));

/** A server that answers the session-start reads and keeps what was recorded. */
async function start(w = where()) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "stable-parts-"));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  process.env.HOME = home;
  const recorded: any[] = [];
  const asked: string[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const url = req.url ?? "";
    asked.push(url);
    if (url === "/cli/stable-context") { const body = JSON.parse(Buffer.concat(chunks).toString()); recorded.push({ ...body, data: JSON.parse(body.data) }); }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(url === "/cli/org/where" ? w : url === "/cli/feed" ? { conversations } : url === "/cli/workflows/pool" ? { flows: [] } : url === "/cli/teams/projects" ? { projects: [] } : {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const config = { auth_token: "test-token", convex_url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, stable_mode: "solo" as const };
  const hooks = stableHooks(home);
  fs.mkdirSync(hooks.ccDir, { recursive: true });
  fs.writeFileSync(path.join(hooks.ccDir, "config.json"), JSON.stringify({ ...config, auto_update: false }));
  const cwd = path.join(home, "project");
  fs.mkdirSync(cwd);
  return { home, config, recorded, asked, cwd, ...hooks, payload: { session_id: SID, cwd, source: "startup" } };
}

const THIS_CLI = `#!/bin/bash\nexec ${process.execPath} ${path.join(import.meta.dir, "main.ts")} "$@"\n`;
/** A CLI from before the split: it knows neither the variable nor the option. */
const ONE_PART_CLI = `#!/bin/bash
[ "$1" = stable-context ] || exit 0
[ $# -eq 1 ] || { echo "error: unknown option '$2'" >&2; exit 1; }
cat >/dev/null; echo '<org-context workspace="Acme">whole</org-context>'; echo '<stable-context mode="solo">whole</stable-context>'
`;

const count = (text: string, needle: string) => text.split(needle).length - 1;
function once(out: { all: string }) {
  expect(count(out.all, "<org-context")).toBe(1);
  expect(count(out.all, "<stable-context")).toBe(1);
}
/** Both parts arrived as Claude Code will show them: whole, each in its own output. */
function whole(out: { org: string; rest: string }, w: OrgWhere) {
  for (const output of [out.org, out.rest]) expect(output.length).toBeLessThanOrEqual(CLAUDE_HOOK_OUTPUT_MAX);
  expect(out.org.trim()).toBe(orgContextBlock(w));
  expect(out.rest).toStartWith(w.priorities_context!);
  expect(out.rest).toContain("</flows>");
  expect(out.rest.trim()).toEndWith("</stable-context>");
}

describe("org and priorities at today's largest sizes arrive whole", () => {
  test("a terminal start, from its folder's block, recorded once by the hook that prints the rest", async () => {
    const w = where();
    const s = await start(w);
    await refreshStableCache(s.config, { mode: "solo", global: false, cwd: s.cwd, cacheDir: s.cacheDir });
    const calls = path.join(s.home, "calls");
    s.codecast(`#!/bin/bash\necho "$1" >> ${calls}\n`);
    whole(await s.run(s.payload), w);
    await pollUntil(() => fs.existsSync(calls), "the served call");
    expect(fs.readFileSync(calls, "utf8")).toBe("_stable-context-served\n");
  }, 30_000);

  test("a daemon launch, from its rendered block, recorded once by the daemon", async () => {
    const w = where();
    const s = await start(w);
    await prepareLaunchStableContext(s.config, { mode: "solo", global: false, cwd: s.cwd, session: LAUNCHED, cacheDir: s.cacheDir });
    whole(await s.run(s.payload, { CODECAST_CONVERSATION_ID: LAUNCHED }), w);
    expect(s.recorded).toHaveLength(1);
    expect(s.recorded[0].data).toMatchObject({ org: true, parts: [{ name: "org", bytes: 8_300 }, { name: "rest" }] });
    expect(s.recorded[0].data.parts.some((p: any) => p.over)).toBe(false);
  }, 30_000);

  test("the full command with no cache: one record, one refresh of the folder's block", async () => {
    const w = where();
    const s = await start(w);
    s.codecast(THIS_CLI);
    whole(await s.run(s.payload), w);
    await pollUntil(() => s.recorded.length > 0 && fs.readdirSync(s.cacheDir).some((n) => n.startsWith("rendered-dir-rest-")), "the record and the folder's block");
    expect(s.recorded).toHaveLength(1);
    expect(s.recorded[0]).toMatchObject({ session_id: SID, data: { org: true } });
    // The start's own read and the refresh after it.
    expect(count(s.asked.join(" "), "/cli/feed")).toBeLessThanOrEqual(2);
    // The next start needs no process.
    s.codecast("#!/bin/bash\nexit 0\n");
    whole(await s.run(s.payload), w);
  }, 60_000);
});

describe("mixed versions give the context exactly once", () => {
  test("an older stable-feed.sh beside the new hook, with the new CLI", async () => {
    const s = await start();
    s.codecast(THIS_CLI);
    await refreshStableCache(s.config, { mode: "solo", global: false, cwd: s.cwd, cacheDir: s.cacheDir });
    // An older daemon puts its own script back at every launch and leaves the settings alone.
    fs.writeFileSync(s.file("stable-feed.sh"), ONE_PART_HOOK);
    const terminal = await s.run(s.payload);
    once(terminal);
    expect(terminal.rest).toBe("");
    await pollUntil(() => s.recorded.length > 0, "the record");
    // One output past the limit: the org block was in it and the agent saw a preview.
    expect(s.recorded).toHaveLength(1);
    expect(s.recorded[0].data).toMatchObject({ org: false, parts: [{ name: "whole", over: true }] });
    await prepareLaunchStableContext(s.config, { mode: "solo", global: false, cwd: s.cwd, session: LAUNCHED, cacheDir: s.cacheDir });
    once(await s.run(s.payload, { CODECAST_CONVERSATION_ID: LAUNCHED }));
  }, 60_000);

  test("the new hooks with an older CLI, which prints everything for the first and refuses the second", async () => {
    const s = await start();
    s.codecast(ONE_PART_CLI);
    // An older CLI's own block for the folder is not the new hooks' to print.
    fs.mkdirSync(s.cacheDir, { recursive: true });
    for (const env of [{}, { CODECAST_CONVERSATION_ID: LAUNCHED }] as Record<string, string>[]) {
      const out = await s.run(s.payload, env);
      once(out);
      expect(out.rest).toBe("");
    }
  }, 30_000);

  test("a settings.json that lost the second hook: the first prints everything", async () => {
    const s = await start();
    s.codecast(THIS_CLI);
    await refreshStableCache(s.config, { mode: "solo", global: false, cwd: s.cwd, cacheDir: s.cacheDir });
    const file = path.join(s.home, ".claude", "settings.json");
    const settings = JSON.parse(fs.readFileSync(file, "utf8"));
    settings.hooks.SessionStart[0].hooks = settings.hooks.SessionStart[0].hooks.filter((h: any) => !h.command.includes("rest"));
    fs.writeFileSync(file, JSON.stringify(settings));
    const out = await s.run(s.payload);
    once(out);
    expect(out.rest).toBe("");
  }, 60_000);
});

test("installing over a machine that has only the first hook adds the second beside it; removal takes both", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "stable-parts-"));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  process.env.HOME = home;
  const file = (n: string) => path.join(home, ".claude", "hooks", n);
  const settings = path.join(home, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(file("x")), { recursive: true });
  fs.writeFileSync(file("stable-feed.sh"), ONE_PART_HOOK, { mode: 0o755 });
  const [mine, after] = ["/tmp/mine.sh", "/tmp/after.sh"].map((command) => ({ type: "command", command }));
  const feed = { type: "command", command: file("stable-feed.sh"), timeout: 30 };
  fs.writeFileSync(settings, JSON.stringify({ hooks: { SessionStart: [{ matcher: "", hooks: [mine, feed, after] }] } }));
  installStableHook();
  const first = fs.readFileSync(settings, "utf8");
  expect(JSON.parse(first).hooks.SessionStart).toEqual([{ matcher: "", hooks: [mine, feed, { ...feed, command: file("stable-feed-rest.sh") }, after] }]);
  installStableHook();
  expect(fs.readFileSync(settings, "utf8")).toBe(first);
  removeStableHook();
  expect(JSON.parse(fs.readFileSync(settings, "utf8")).hooks.SessionStart).toEqual([{ matcher: "", hooks: [mine, after] }]);
  expect(fs.readdirSync(path.dirname(file("x")))).toEqual([]);
});

test("an org block past the limit by itself is recorded as cut, and keeps its text", async () => {
  const w = where(10_500);
  const s = await start(w);
  const built = await buildStableContext(s.config, { mode: "solo", global: false, cwd: s.cwd, claude: "split", cacheDir: s.cacheDir });
  expect(built!.org).toBe(orgContextBlock(w));
  expect(built!.data).toMatchObject({ org: false, parts: [{ name: "org", bytes: 10_500, over: true }, { name: "rest" }] });
}, 30_000);

test("the two hooks ask the CLI for their part in ways only this CLI understands", () => {
  const argv = (...a: string[]) => ["bun", "main.ts", "stable-context", ...a];
  expect(stableContextPart(argv(), {})).toBeUndefined();
  expect(stableContextPart(argv(), { CODECAST_STABLE_PART: "org" })).toBe("org");
  expect(stableContextPart(argv("--client", "codex"), { CODECAST_STABLE_PART: "org" })).toBeUndefined();
  expect(stableContextPart(argv("--part", "rest"), {})).toBe("rest");
  expect(isStableContextFastPath(argv("--part", "rest"))).toBe(true);
  expect(isStableContextFastPath(argv("--part", "other"))).toBe(false);
});

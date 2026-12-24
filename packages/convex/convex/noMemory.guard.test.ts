import { afterAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import http from "./http";
import { MEMORY_ROUTES } from "./lib/noMemory";
import { OPEN_CLI_ROUTES } from "./lib/noMemoryRouteList";
import { ANA_TOKEN, finishBackends, seed } from "./originator.testkit";
import { CALLER_SESSION_HEADER } from "@codecast/shared/contracts/memoryCaller";

// Source-level guards for "no memory" (lib/noMemory.ts): every /cli/ route
// says whether it reads other sessions, every user of the rule is on a list,
// and every place that makes a conversation says whether it hands the flag down.

const DIR = import.meta.dir;
const sources = (readdirSync(DIR, { recursive: true }) as string[])
  .filter((f) => f.endsWith(".ts") && !f.startsWith("_generated") && !/\.(test|testkit|d)\.ts$/.test(f) && !/\.test\./.test(f))
  .map((f) => ({ file: f, text: readFileSync(join(DIR, f), "utf8") }));
const countIn = (re: RegExp) => Object.fromEntries(sources.map(({ file, text }) => [file, (text.match(re) ?? []).length]).filter(([, n]) => n > 0)) as Record<string, number>;

describe("every /cli/ route chooses", () => {
  const registered = http.getRoutes().map(([path, method]: any) => `${method} ${path}`).filter((r: string) => r.includes(" /cli/") && !r.startsWith("OPTIONS "));
  const open = new Set(OPEN_CLI_ROUTES.split(/\s+/).filter(Boolean).map((t) => (t.startsWith("GET:") ? `GET ${t.slice(4)}` : `POST ${t}`)));
  const gated = new Set(Object.keys(MEMORY_ROUTES).map((p) => `POST ${p}`));

  test("each is on exactly one side: reads other sessions or writes memory (MEMORY_ROUTES), or does neither (noMemoryRouteList.ts)", () => {
    const neither = registered.filter((r: string) => !open.has(r) && !gated.has(r));
    expect(neither, "a route in neither list: say which side it is on, in lib/noMemory.ts or lib/noMemoryRouteList.ts").toEqual([]);
    expect([...open].filter((r) => gated.has(r)), "a route on both sides").toEqual([]);
  });

  test("no list names a route that is not registered", () => {
    const all = new Set(registered);
    expect([...open, ...gated].filter((r) => !all.has(r))).toEqual([]);
  });
});

describe("every gated route is behind the gate", () => {
  afterAll(finishBackends);
  test("a session without memory is refused by each, before its handler runs", async () => {
    const w = await seed();
    await w.conv({ no_memory: true, session_id: "sess-quiet" });
    await w.conv({ session_id: "sess-other" });
    const refused: string[] = [];
    const ok: string[] = [];
    for (const [path, rule] of Object.entries(MEMORY_ROUTES)) {
      const body: Record<string, unknown> =
        "writes" in rule ? { pinned: true } : rule.reads === "listing" ? { query: "x" } : Object.fromEntries(rule.fields.map((f) => [f, f.endsWith("s") ? ["sess-other"] : "sess-other"]));
      const res = await w.t.fetch(path, { method: "POST", headers: { "Content-Type": "application/json", [CALLER_SESSION_HEADER]: "sess-quiet" }, body: JSON.stringify({ api_token: ANA_TOKEN, ...body }) });
      (res.status === 403 && (await res.json()).no_memory === true ? refused : ok).push(path);
    }
    expect(ok, "a gated route that answered a session without memory").toEqual([]);
    expect(refused.length).toBe(Object.keys(MEMORY_ROUTES).length);
  });
});

describe("the rule for staying out of memory has a list of users", () => {
  // Each file here asks leavesNoMemory (or inheritNoMemory) for a reason named beside it; a new user adds its line.
  const USERS: Record<string, string> = {
    "conversations.ts": "search and the feed: an agent's reads leave a session without memory out",
    "fileTouches.ts": "similar sessions and blame by file",
    "lib/sessionCard.ts": "the MCP session cards an outside agent reads",
    "lib/noMemoryDecide.ts": "the gate: the target of a read, and the sessions a caller runs under",
    "lib/searchSelf.ts": "the definition, and the hand-down a new session takes from its parent",
    "lib/agentTaskRows.ts": "a trigger run takes the flag of the session that armed it",
  };
  test("exactly these files use it", () => {
    expect(Object.keys(countIn(/\b(leavesNoMemory|inheritNoMemory)\b/g)).sort()).toEqual(Object.keys(USERS).sort());
  });
  test("the project's memory is told to no session without it", () => {
    expect(readFileSync(join(DIR, "projectContext.ts"), "utf8")).toContain("no_memory === true");
  });
});

describe("every place that makes a conversation says whether it hands the flag down", () => {
  // inserts: `insert("conversations"` in the file; inherits: calls of noMemoryFor (a birth, or a parent learned later).
  // The rest are sessions born from nothing: a person's own start, a registered session, a standing seat's, a workflow's own primary.
  const SITES: Record<string, { inserts: number; inherits: number }> = {
    "dispatch.ts": { inserts: 1, inherits: 1 },
    "spawn.ts": { inserts: 1, inherits: 1 },
    "tasks.ts": { inserts: 1, inherits: 1 },
    "workflow_runs.ts": { inserts: 2, inherits: 1 },
    "conversations.ts": { inserts: 5, inherits: 4 },
    "anchors.ts": { inserts: 1, inherits: 0 },
    "registeredSessions.ts": { inserts: 1, inherits: 0 },
    "users.ts": { inserts: 1, inherits: 0 },
    "testDecisions.ts": { inserts: 1, inherits: 0 },
  };
  test("the inserts and the hand-downs are the ones listed", () => {
    const inserts = countIn(/insert\("conversations"/g);
    const inherits = countIn(/\bnoMemoryFor\(/g);
    delete inherits["lib/searchSelf.ts"];
    expect(inserts).toEqual(Object.fromEntries(Object.entries(SITES).map(([f, s]) => [f, s.inserts])));
    expect(inherits).toEqual(Object.fromEntries(Object.entries(SITES).filter(([, s]) => s.inherits).map(([f, s]) => [f, s.inherits])));
  });
});

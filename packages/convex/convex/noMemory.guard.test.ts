import { afterAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import http from "./http";
import { HANDLER, MEMORY_ROUTES, takesAgentRead } from "./lib/noMemory";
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

describe("every listing says how it leaves them out", () => {
  const listings = Object.entries(MEMORY_ROUTES).filter(([, rule]) => !("writes" in rule) && (rule.reads === "listing" || (rule.reads === "targets" && rule.listing)));

  test("a listing carries `leaves`: the handler applies the rule, or the reason the route holds no such rows", () => {
    for (const [path, rule] of listings) {
      const leaves = "leaves" in rule ? rule.leaves : undefined;
      expect(typeof leaves === "string" && leaves.length > 0, `${path} says nothing about how it leaves sessions without memory out`).toBe(true);
      if (leaves !== HANDLER) expect(leaves!.length, `${path}: a reason is a sentence`).toBeGreaterThan(30);
    }
  });

  test("a route that applies the rule in its handler is one the gate sets `agent_read` for", () => {
    for (const [path, rule] of listings) expect(takesAgentRead(rule), path).toBe((rule as any).leaves === HANDLER);
  });

  test("the files behind those routes apply the rule", () => {
    // Each function that takes `agent_read` reads it somewhere in its own file: a route that declared the arg and dropped the rule fails here.
    const files = ["conversations.ts", "fileTouches.ts", "userSends.ts", "sessionViews.ts", "decisions.ts", "patterns.ts", "bookmarks.ts", "org.ts"];
    for (const f of files) {
      const text = readFileSync(join(DIR, f), "utf8");
      expect(/agent_read/.test(text), `${f} takes agent_read`).toBe(true);
      expect(/leavesNoMemory|withoutNoMemorySources|leaveOutNoMemory/.test(text), `${f} applies it`).toBe(true);
    }
  });
});

describe("every gated route is behind the gate", () => {
  afterAll(finishBackends);
  test("a session without memory is refused by each, before its handler runs, and the one that is never refused is the one that answers less", async () => {
    const w = await seed();
    await w.conv({ no_memory: true, session_id: "sess-quiet" });
    await w.conv({ session_id: "sess-other" });
    const refused: string[] = [];
    const ok: string[] = [];
    for (const [path, rule] of Object.entries(MEMORY_ROUTES)) {
      const body: Record<string, unknown> =
        "writes" in rule ? { pinned: true }
        : rule.reads === "listing" || rule.reads === "withheld" ? { query: "x" }
        : Object.fromEntries(rule.fields.map((f) => [f, f.endsWith("s") ? ["sess-other"] : "sess-other"]));
      const res = await w.t.fetch(path, { method: "POST", headers: { "Content-Type": "application/json", [CALLER_SESSION_HEADER]: "sess-quiet" }, body: JSON.stringify({ api_token: ANA_TOKEN, ...body }) });
      (res.status === 403 && (await res.json()).no_memory === true ? refused : ok).push(path);
    }
    expect(ok, "a gated route that answered a session without memory").toEqual(["/cli/projects/context"]);
    expect(refused.length).toBe(Object.keys(MEMORY_ROUTES).length - 1);
  });
});

describe("an ordinary agent is still answered", () => {
  afterAll(finishBackends);
  test("every route the gate adds `agent_read` for has a function that accepts it", async () => {
    const w = await seed();
    await w.conv({ session_id: "sess-other" });
    const refused: string[] = [];
    for (const path of Object.keys(MEMORY_ROUTES).filter((p) => takesAgentRead(MEMORY_ROUTES[p]))) {
      const res = await w.t.fetch(path, { method: "POST", headers: { "Content-Type": "application/json", [CALLER_SESSION_HEADER]: "sess-other" }, body: JSON.stringify({ api_token: ANA_TOKEN }) }).catch((e: unknown) => new Response(String(e)));
      if (/agent_read/.test(await res.text())) refused.push(path);
    }
    expect(refused).toEqual([]);
  });
});

describe("the rule for staying out of memory has a list of users", () => {
  // Each file here asks leavesNoMemory, inheritNoMemory or withoutNoMemorySources for a reason named beside it; a new user adds its line.
  const USERS: Record<string, string> = {
    "conversations.ts": "search, the feed and the inbox: an agent's reads leave a session without memory out",
    "fileTouches.ts": "similar sessions and blame by file",
    "userSends.ts": "what the person typed, by session",
    "sessionViews.ts": "what the person viewed, by session",
    "decisions.ts": "a decision from a session without memory",
    "patterns.ts": "a pattern from a session without memory",
    "bookmarks.ts": "a bookmark in a session without memory",
    "org.ts": "the org scan behind sessions-under, the scope feed and the scope summary",
    "lib/sessionCard.ts": "the MCP session cards an outside agent reads",
    "lib/noMemoryDecide.ts": "the gate: the target of a read, and the sessions a caller runs under",
    "lib/noMemory.ts": "the table of routes, which names the rule",
    "lib/searchSelf.ts": "the definition, and the hand-down a new session takes from its parent",
    "lib/agentTaskRows.ts": "a trigger run takes the flag of the session that armed it",
  };
  test("exactly these files use it", () => {
    expect(Object.keys(countIn(/\b(leavesNoMemory|inheritNoMemory|withoutNoMemorySources)\b/g)).sort()).toEqual(Object.keys(USERS).sort());
  });
  test("the project's memory is told to no session without it", () => {
    expect(readFileSync(join(DIR, "projectContext.ts"), "utf8")).toContain("no_memory === true");
  });
});

describe("every place that makes a conversation says whether it hands the flag down", () => {
  // inserts: `insert("conversations"` in the file. The ones with none below are sessions born from nothing: a person's own start, a registered session, a standing seat's, a workflow's own primary started by a person.
  const INSERTS: Record<string, number> = {
    "dispatch.ts": 1, "spawn.ts": 1, "tasks.ts": 1, "workflow_runs.ts": 2, "conversations.ts": 5,
    "anchors.ts": 1, "registeredSessions.ts": 1, "users.ts": 1, "testDecisions.ts": 1,
  };
  // hand-downs: calls of noMemoryFor (a birth, or a parent learned later: a link, a station joining its run, a run stamped under its parent).
  const HAND_DOWNS: Record<string, number> = {
    "dispatch.ts": 1, "spawn.ts": 1, "tasks.ts": 1, "workflow_runs.ts": 2, "conversations.ts": 5, "lib/agentTaskRows.ts": 1,
  };
  test("the inserts and the hand-downs are the ones listed", () => {
    expect(countIn(/insert\("conversations"/g)).toEqual(INSERTS);
    const handDowns = countIn(/\bnoMemoryFor\(/g);
    delete handDowns["lib/searchSelf.ts"];
    expect(handDowns).toEqual(HAND_DOWNS);
  });
});

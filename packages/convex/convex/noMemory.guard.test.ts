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

  // That each such route really leaves them out is checked by behaviour, one case per route, in noMemory.listing.test.ts (it fails on a route with no case).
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
        : rule.reads === "listing" || rule.reads === "withheld" || rule.reads === "hides" ? { query: "x" }
        : Object.fromEntries(rule.fields.map((f) => [f, f.endsWith("s") ? ["sess-other"] : "sess-other"]));
      const res = await w.t.fetch(path, { method: "POST", headers: { "Content-Type": "application/json", [CALLER_SESSION_HEADER]: "sess-quiet" }, body: JSON.stringify({ api_token: ANA_TOKEN, ...body }) });
      (res.status === 403 && (await res.json()).no_memory === true ? refused : ok).push(path);
    }
    // Only a route that is never refused answers it: the project's context (less), and the work objects (a task, a pull request, a doc list or search, a priority and its writes), whose sessions and docs the function leaves out.
    const never = Object.entries(MEMORY_ROUTES).filter(([, rule]) => !("writes" in rule) && (rule.reads === "withheld" || rule.reads === "hides" || (rule.reads === "targets" && !rule.fields.length))).map(([path]) => path);
    expect(ok.sort(), "a gated route that answered a session without memory").toEqual(never.sort());
    expect(never.length).toBeGreaterThanOrEqual(25);
    expect(refused.length).toBe(Object.keys(MEMORY_ROUTES).length - never.length);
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
    "org.ts": "the org scan behind the org tree, sessions-under, the scope feed and the scope summary",
    "lib/sessionCard.ts": "the MCP session cards an outside agent reads",
    "lib/noMemoryDecide.ts": "the gate: the target of a read, and the sessions a caller runs under",
    "lib/noMemory.ts": "the table of routes, which names the rule",
    "lib/searchSelf.ts": "hands the rule on to the reads that search",
    "lib/sessionStarts.ts": "the definition, and the hand-down a new session takes from its parent",
    "codeChanges.ts": "a change's page hands the rule to its reader",
    "lib/codeChangeDetail.ts": "a change names its sessions, their stations and their card only where an agent may be told of them",
    "lib/agentTaskRows.ts": "a trigger run takes the flag of the session that armed it",
    "composerSuggestions.ts": "the profile of typed lines an agent can read back is mined without them",
    "priorityPassInputs.ts": "the daily priorities pass does not read them, and agents read what it writes",
    "lib/commitSessions.ts": "blame/resolve does not name them to an agent",
    "lib/commentSessionInfo.ts": "a task comment from one loses the session behind it for an agent",
    "lib/taskRelatedDocs.ts": "a task's context leaves out the docs they wrote",
    "docs.ts": "the doc list and search leave out the docs they wrote",
    "prCli.ts": "a pull request names the sessions linked to it",
    "chat.ts": "a chat line a session wrote carries no title of it",
    "chatSessionReplies.ts": "a chat reply a session wrote carries no title of it",
    "tasks.ts": "a task's sessions, comments and context for an agent",
    "originator.ts": "a task read without a session leaves out the sessions without memory that filed or worked it",
    "agentTasks.ts": "the trigger list names the session behind a run only to those told of it",
    "lib/priorityAccess.ts": "the priorities reader lists a session only where the caller may be told of it",
    "orgProposals.ts": "a proposal's author and thread leave out the title of a session without memory",
    "pageState.ts": "a page's watch session and the writer of a row",
    "deployTargets.ts": "the targets of a team name the session behind a commit only where an agent may be told of it",
    "deployTargetsState.ts": "the queue reader treats a session an agent is not told of as one it may not open",
    "orgRoute.ts": "the roster the router reads holds a role's sessions by title only where an agent may be told of them",
    "priorities.ts": "the priority list, show, history and every write that answers with the priority hand the rule to the reader",
    "projectOutputs.ts": "a project's outputs leave out the sessions, and the docs they wrote",
    "secrets.ts": "the trail of a secret hands the rule to its reader",
    "lib/vaultTrail.ts": "the trail of a secret names a session by its title only where an agent may be told of it",
    "sessionOwnership.ts": "the owners of a session name the session it came from only where an agent may be told of it",
    "priorityRead.ts": "the priority reader takes the rule from its callers",
  };
  test("exactly these files use it", () => {
    expect(Object.keys(countIn(/\b(leavesNoMemory|inheritNoMemory|withoutNoMemorySources|sessionLeftOut)\b/g)).sort()).toEqual(Object.keys(USERS).sort());
  });
  test("the folder listing, which has no room for the import, writes the rule out", () => {
    expect(readFileSync(join(DIR, "users.ts"), "utf8")).toContain("leaveOutNoMemory && conv.no_memory === true");
  });
  test("the project's memory is told to no session without it", () => {
    expect(readFileSync(join(DIR, "projectContext.ts"), "utf8")).toContain("no_memory === true");
  });
});

describe("every place that makes a conversation says whether it hands the flag down", () => {
  // inserts: `insert("conversations"` in the file. The ones with none below are sessions born from nothing: a person's own start, a registered session, a standing seat's, a workflow's own primary started by a person.
  const INSERTS: Record<string, number> = {
    "dispatch.ts": 1, "spawn.ts": 1, "tasks.ts": 1, "workflow_runs.ts": 1, "conversations.ts": 5,
    "anchors.ts": 1, "registeredSessions.ts": 1, "users.ts": 1, "testDecisions.ts": 1,
  };
  // hand-downs: calls of noMemoryFor (a birth, or a parent learned later: a link, a station joining its run, a run stamped under its parent).
  const HAND_DOWNS: Record<string, number> = {
    "dispatch.ts": 1, "spawn.ts": 1, "tasks.ts": 1, "workflow_runs.ts": 2, "conversations.ts": 6, "lib/agentTaskRows.ts": 1,
  };
  test("the inserts and the hand-downs are the ones listed", () => {
    expect(countIn(/insert\("conversations"/g)).toEqual(INSERTS);
    const handDowns = countIn(/\bnoMemoryFor\(/g);
    delete handDowns["lib/sessionStarts.ts"];
    expect(handDowns).toEqual(HAND_DOWNS);
  });
});

describe("every place that links a session to a parent, a spawner or a fork says whether it hands the flag down", () => {
  // Writes of parent_conversation_id, spawned_by_conversation_id, forked_from or spawner_conversation_id into a patch, other than the insert of a new row (INSERTS, above).
  // conversations.ts: createConversation's late parent, setParentConversation, linkSessions, linkSpawnedBy, linkPlanHandoff and adminLinkChildrenBySessionId, each takes the parent's flag (noMemory.review.test.ts).
  // comments.ts: a comment thread's fork, made by forkFromMessage, which hands the flag down. agentTaskRows.ts: a run stamped under its parent.
  // lib/ownersChange.ts: a person drags a session under another (adoptParent): the session keeps its own history and its own row flag, and the gate counts it as running under that parent (treeTop of the target).
  // Whichever of these turns the flag on for a session that already has children hands it down to them: the db wrapper of lib/sessionStarts.ts does it for every patch that sets the flag on a row without it (noMemory.late.test.ts).
  // lib/seatWorkers.ts: a role's seat moved and its running workers nest under the new one: each keeps its own history and its own row flag, as in a drag.
  const LINKS: Record<string, number> = { "conversations.ts": 6, "comments.ts": 1, "lib/agentTaskRows.ts": 1, "lib/ownersChange.ts": 1, "lib/seatWorkers.ts": 1 };
  test("the links are the ones listed", () => {
    const re = /(?:patch\([^;]*?\{[^}]*?|patch\.)\b(?:parent_conversation_id|spawned_by_conversation_id|forked_from|spawner_conversation_id)\b\s*[:=]\s*(?!\s|undefined)/gs;
    expect(countIn(re)).toEqual(LINKS);
  });
  test("a patch that turns the flag on hands it down, with a follow-up the scheduler can reach", () => {
    expect(readFileSync(join(DIR, "lib/sessionStarts.ts"), "utf8")).toContain("if (turnsOn) await handDownNoMemory(db, scheduler, handDownItems(id));");
    expect(readFileSync(join(DIR, "functions.ts"), "utf8")).toContain("makeSessionStartsDb(tracked, ctx.db, ctx.scheduler)");
    expect(readFileSync(join(DIR, "registeredSessions.ts"), "utf8")).toContain("export const handDownNoMemoryPage");
  });
  test("the late links of conversations.ts take the parent's flag", () => {
    const text = sources.find((s) => s.file === "conversations.ts")!.text;
    expect((text.match(/\.\.\.inheritNoMemory\(parent\)/g) ?? []).length).toBe(5);
    expect(text).toContain("noMemoryFor(ctx, undefined, parentConversationId, forkOrigin)");
  });
});

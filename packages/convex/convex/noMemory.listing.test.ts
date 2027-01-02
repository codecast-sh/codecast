import { afterEach, describe, expect, test } from "bun:test";
import { ANA_TOKEN, finishBackends, seed } from "./originator.testkit";
import { CALLER_SESSION_HEADER } from "@codecast/shared/contracts/memoryCaller";
import { collectOrgSessions } from "./org";
import { MEMORY_ROUTES, takesAgentRead } from "./lib/noMemory";
import { NOT_SHOWN, TITLE_ROWS } from "./noMemory.openRoutes.testkit";

afterEach(finishBackends);

// An ordinary agent that lists sessions is not shown one started without
// memory, on every route that lists (lib/noMemory.ts MEMORY_ROUTES: `leaves`).
// A person at a terminal, which names no session, still sees everything.

const HIDDEN = "Hidden quiet work";
const OPEN = "Open ordinary work";

async function world() {
  const w = await seed();
  const hidden = await w.conv({ no_memory: true, title: HIDDEN, session_id: "sess-quiet", cli_flags: "--interactive" });
  const open = await w.conv({ title: OPEN, session_id: "sess-open", cli_flags: "--interactive" });
  const agent = await w.conv({ title: "The asking agent", session_id: "sess-agent", cli_flags: "--interactive" });
  const call = async (path: string, body: Record<string, unknown>, session?: string) => {
    const res = await w.t.fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(session ? { [CALLER_SESSION_HEADER]: session } : {}) },
      body: JSON.stringify({ api_token: ANA_TOKEN, ...body }),
    });
    return { status: res.status, text: await res.text() };
  };
  /** A route answers an agent without the hidden session and a person with it. */
  const leavesOut = async (path: string, body: Record<string, unknown>, needle: { hidden: string; open: string }) => {
    const agentRead = await call(path, body, "sess-agent");
    expect(agentRead.status, `${path} (agent)`).toBe(200);
    expect(agentRead.text, `${path} shows the agent the hidden session`).not.toContain(needle.hidden);
    expect(agentRead.text, `${path} shows the agent nothing`).toContain(needle.open);
    const person = await call(path, body);
    expect(person.status, `${path} (person)`).toBe(200);
    expect(person.text, `${path} hides it from the person`).toContain(needle.hidden);
  };
  const message = async (conversation: any, content: string) => {
    await w.echo(conversation, content);
    return w.t.run(async (ctx: any) => (await ctx.db.query("messages").collect()).find((m: any) => m.conversation_id === conversation && m.content === content)._id);
  };
  return { ...w, hidden, open, agent, call, leavesOut, message };
}

type World = Awaited<ReturnType<typeof world>>;

/** What each route that leaves them out through its handler lists: seeds what that route reads, then asks as an ordinary agent and as a person. */
const inTeam = async (w: World) =>
  w.t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: Date.now(), features: { org: true } });
    await ctx.db.insert("team_memberships", { user_id: w.ana, team_id: team, role: "member", joined_at: Date.now() });
    for (const c of [w.hidden, w.open, w.agent]) await ctx.db.patch(c, { team_id: team, is_private: false, team_visibility: "full" });
    return team;
  });
const shortIdOf = (w: World, c: any) => w.t.run(async (ctx: any) => (await ctx.db.get(c)).short_id);
const inProject = async (w: World) => w.t.run(async (ctx: any) => {
  const project = await ctx.db.insert("projects", { user_id: w.ana, title: "Atlas", project_path: "/repo", created_at: Date.now(), updated_at: Date.now(), workspace: `user:${w.ana}` });
  for (const c of [w.hidden, w.open]) await ctx.db.patch(c, { project_id: project });
  return project;
});
const touch = (w: World) => w.t.run(async (ctx: any) => {
  for (const c of [w.hidden, w.open]) await ctx.db.insert("file_touches", { user_id: w.ana, conversation_id: c, file_path: "src/zebra.ts", operation: "edit", timestamp: Date.now() - 1500, message_index: 0 });
});

const CASES: Record<string, (w: World) => Promise<void>> = {
  "/cli/search": async (w) => {
    await w.t.run(async (ctx: any) => {
      for (const c of [w.hidden, w.open]) await ctx.db.insert("messages", { conversation_id: c, role: "assistant", content: "the zebra migration plan", timestamp: Date.now() - 2000 });
    });
    await w.leavesOut("/cli/search", { query: "zebra" }, { hidden: HIDDEN, open: OPEN });
  },
  "/cli/feed": async (w) => w.leavesOut("/cli/feed", { limit: 30, offset: 0 }, { hidden: HIDDEN, open: OPEN }),
  "/cli/similar": async (w) => {
    await touch(w);
    await w.leavesOut("/cli/similar", { file_path: "src/zebra.ts" }, { hidden: HIDDEN, open: OPEN });
  },
  "/cli/blame": async (w) => {
    await touch(w);
    await w.leavesOut("/cli/blame", { file_path: "src/zebra.ts" }, { hidden: HIDDEN, open: OPEN });
  },
  "/cli/inbox": async (w) => w.leavesOut("/cli/inbox", { show_all: true }, { hidden: HIDDEN, open: OPEN }),
  "/cli/typed": async (w) => {
    for (const [conv, text] of [[w.hidden, "typed in hidden"], [w.open, "typed in open"]] as const) {
      const messageId = await w.message(conv, text);
      await w.t.run((ctx: any) => ctx.db.insert("user_sends", { user_id: w.ana, conversation_id: conv, message_id: messageId, timestamp: Date.now(), words: 3, text, clipped: false }));
    }
    await w.leavesOut("/cli/typed", { since: 0 }, { hidden: await shortIdOf(w, w.hidden), open: await shortIdOf(w, w.open) });
  },
  "/cli/viewed": async (w) => {
    for (const conv of [w.hidden, w.open]) {
      await w.t.run((ctx: any) => ctx.db.insert("session_views", { user_id: w.ana, surface: "web", client_id: "c1", conversation_id: conv, since: Date.now(), seen_at: Date.now() }));
    }
    await w.leavesOut("/cli/viewed", { since: 0 }, { hidden: await shortIdOf(w, w.hidden), open: await shortIdOf(w, w.open) });
  },
  "/cli/bookmark/list": async (w) => {
    for (const conv of [w.hidden, w.open]) {
      const messageId = await w.message(conv, "bookmarked line");
      await w.t.run((ctx: any) => ctx.db.insert("bookmarks", { user_id: w.ana, conversation_id: conv, message_id: messageId, created_at: Date.now() }));
    }
    await w.leavesOut("/cli/bookmark/list", {}, { hidden: HIDDEN, open: OPEN });
  },
  "/cli/decisions": async (w) => {
    await decisionsAndPatterns(w);
    await w.leavesOut("/cli/decisions", {}, { hidden: "hiddenrule", open: "openrule" });
    // The decisions that bear on a change, and one decision by its id.
    await w.leavesOut("/cli/decisions", { touching: { files: [], conversation_ids: [String(w.hidden), String(w.open)] } }, { hidden: "hiddenrule", open: "openrule" });
    const ids = await w.t.run(async (ctx: any) => (await ctx.db.query("decisions").collect()).filter((d: any) => d.title.includes("hiddenrule")).map((d: any) => String(d._id)));
    expect((await w.call("/cli/decisions", { id: ids[0] }, "sess-agent")).text).not.toContain("hiddenrule");
    expect((await w.call("/cli/decisions", { id: ids[0] })).text).toContain("hiddenrule");
  },
  "/cli/patterns": async (w) => {
    await decisionsAndPatterns(w);
    await w.leavesOut("/cli/patterns", {}, { hidden: "hiddenrule", open: "openrule" });
  },
  "/cli/patterns/show": async (w) => {
    await decisionsAndPatterns(w);
    // One pattern by name: the agent is told there is none.
    expect((await w.call("/cli/patterns/show", { name: "hiddenrule" }, "sess-agent")).text).toContain("not found");
    expect((await w.call("/cli/patterns/show", { name: "openrule" }, "sess-agent")).text).toContain("openrule");
    expect((await w.call("/cli/patterns/show", { name: "hiddenrule" })).text).toContain("hiddenrule");
  },
  "/cli/org/sessions-under": async (w) => {
    const team = await inTeam(w);
    await w.leavesOut("/cli/org/sessions-under", { parent: { kind: "user", user_id: w.ana }, team_id: team }, { hidden: HIDDEN, open: OPEN });
  },
  "/cli/org/scope-feed": async (w) => {
    const project = await inProject(w);
    await w.leavesOut("/cli/org/scope-feed", { scope: { project_ids: [project], plan_ids: [] } }, { hidden: HIDDEN, open: OPEN });
  },
  "/cli/org/scope-summary": async (w) => {
    const project = await inProject(w);
    const sessions = async (session?: string) => JSON.parse((await w.call("/cli/org/scope-summary", { scope: { project_ids: [project], plan_ids: [] } }, session)).text).sessions.total;
    // The count leaves it out too.
    expect(await sessions("sess-agent")).toBe(1);
    expect(await sessions()).toBe(2);
  },
  "/cli/org/tree": async (w) => {
    const team = await inTeam(w);
    await w.leavesOut("/cli/org/tree", { team_id: team }, { hidden: HIDDEN, open: OPEN });
  },
  "/cli/org/loose": async (w) => {
    const team = await inTeam(w);
    await w.leavesOut("/cli/org/loose", { team_id: team }, { hidden: HIDDEN, open: OPEN });
  },
  "/cli/org/health": async (w) => {
    const team = await inTeam(w);
    // The sessions a role's seat answers for are the ones its area lists.
    await w.t.run(async (ctx: any) => {
      const role = await ctx.db.insert("org_roles", { name: "Release", handle: "release", host_user_id: w.ana, team_id: team, scope: { project_ids: [], plan_ids: [] }, status: "active", created_at: Date.now(), updated_at: Date.now() });
      for (const c of [w.hidden, w.open]) await ctx.db.patch(c, { org_role_id: role });
    });
    await w.leavesOut("/cli/org/health", { team_id: team }, { hidden: HIDDEN, open: OPEN });
  },
  "/cli/sharing/sessions": async (w) => {
    await w.leavesOut("/cli/sharing/sessions", { path_prefixes: ["/repo"] }, { hidden: HIDDEN, open: OPEN });
  },
  "/cli/blame/resolve": async (w) => {
    const [a, b] = ["a".repeat(40), "b".repeat(40)];
    await w.t.run(async (ctx: any) => {
      for (const [sha, conversation_id] of [[a, w.hidden], [b, w.open]] as const) {
        await ctx.db.insert("commits", { sha, message: "m", author_name: "A", author_email: "a@x", timestamp: 1, files_changed: 1, insertions: 1, deletions: 0, conversation_id, user_id: w.ana, repository: "o/r" });
      }
    });
    await w.leavesOut("/cli/blame/resolve", { shas: [a, b] }, { hidden: HIDDEN, open: OPEN });
  },
  "/cli/docs/list": async (w) => {
    await docsOf(w);
    await w.leavesOut("/cli/docs/list", {}, { hidden: HIDDEN, open: OPEN });
  },
  "/cli/docs/search": async (w) => {
    await docsOf(w);
    await w.leavesOut("/cli/docs/search", { query: "work" }, { hidden: HIDDEN, open: OPEN });
  },
  "/cli/pr/show": async (w) => {
    const team = await inTeam(w);
    await w.t.run((ctx: any) => ctx.db.insert("pull_requests", { team_id: team, github_pr_id: 1, repository: "o/r", number: 7, title: "A pull request", body: "b", state: "open", linked_session_ids: [w.hidden, w.open], created_at: 1, updated_at: 1 }));
    await w.leavesOut("/cli/pr/show", { repository: "o/r", number: 7 }, { hidden: HIDDEN, open: OPEN });
  },
  "/cli/pr/watch": async (w) => {
    // A pull request the person's own machine watches: its row names the session that shepherds it, by short id.
    await w.t.run(async (ctx: any) => {
      for (const [number, c] of [[7, w.hidden], [8, w.open]] as const) await ctx.db.insert("watched_pull_requests", { user_id: w.ana, workspace: `user:${w.ana}`, repository: "o/r", number, title: `Watched ${number}`, state: "open", created_at: 1, updated_at: 1, read_at: 1, looked_at: 1, shepherd_enabled: true, shepherd_conversation_id: c });
    });
    const [hidden, open] = [await shortIdOf(w, w.hidden), await shortIdOf(w, w.open)];
    const status = (number: number, session?: string) => w.call("/cli/pr/watch", { action: "status", repository: "o/r", number }, session);
    expect((await status(7, "sess-agent")).text).not.toContain(hidden);
    expect((await status(8, "sess-agent")).text).toContain(open);
    expect((await status(7)).text).toContain(hidden);
    // A session without memory is told of none.
    expect((await status(8, "sess-quiet")).text).not.toContain(open);
  },
  "/cli/work/context": async (w) => {
    await linkedTask(w);
    await w.leavesOut("/cli/work/context", { short_id: "ct-9" }, { hidden: HIDDEN, open: OPEN });
  },
  "/cli/sessions/originator": async (w) => {
    // A task named without a session reads the sessions tied to it: the one that filed it and those bound to it.
    const task = await linkedTask(w);
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(task, { created_from_conversation: w.hidden });
      await ctx.db.patch(w.open, { active_task_id: task });
    });
    await w.leavesOut("/cli/sessions/originator", { task: "ct-9" }, { hidden: HIDDEN, open: OPEN });
  },
  "/cli/work/get": async (w) => {
    await linkedTask(w);
    await w.leavesOut("/cli/work/get", { short_id: "ct-9" }, { hidden: HIDDEN, open: OPEN });
  },
};

/** A doc each session wrote, titled with the session's own title. */
const docsOf = (w: World) => w.t.run(async (ctx: any) => {
  for (const [conv, title] of [[w.hidden, HIDDEN], [w.open, OPEN]] as const) {
    await ctx.db.insert("docs", { user_id: w.ana, workspace: `user:${w.ana}`, conversation_id: conv, title: `${title} doc`, content: "body", doc_type: "note", source: "agent", created_at: 1, updated_at: 1 });
  }
});

/** A task both sessions work on: it stays readable, and an agent is told of the one with memory only. */
const linkedTask = (w: World) => w.t.run((ctx: any) => ctx.db.insert("tasks", {
  short_id: "ct-9", title: "Shared task", status: "open", task_type: "task", priority: "medium", source: "human", user_id: w.ana,
  workspace: `user:${w.ana}`, created_at: 1, updated_at: 1, conversation_ids: [w.hidden, w.open],
}));

async function decisionsAndPatterns(w: World) {
  for (const [conv, name] of [[w.hidden, "hiddenrule"], [w.open, "openrule"]] as const) {
    const now = Date.now();
    await w.t.run((ctx: any) => ctx.db.insert("decisions", { user_id: w.ana, workspace: `user:${w.ana}`, title: `decision ${name}`, rationale: "why", conversation_id: conv, created_at: now, updated_at: now }));
    await w.t.run((ctx: any) => ctx.db.insert("patterns", { user_id: w.ana, name, description: `pattern ${name}`, content: "c", source_conversation_id: conv, usage_count: 0, created_at: now, updated_at: now }));
  }
}

describe("a listing for an agent leaves out a session without memory", () => {
  for (const [route, run] of Object.entries(CASES)) {
    test(route, async () => run(await world()));
  }

  test("every route that leaves them out through its handler has a case here", () => {
    const handled = Object.entries(MEMORY_ROUTES).filter(([, rule]) => takesAgentRead(rule)).map(([route]) => route).sort();
    // The work objects that stay open and name a session only by its title are checked route by route in noMemory.titles.test.ts.
    expect([...Object.keys(CASES), ...Object.keys(TITLE_ROWS), ...Object.keys(NOT_SHOWN)].sort()).toEqual(handled);
  });

  test("a task leaves out a session a person moved under one without memory, and that one above it", async () => {
    const w = await world();
    const task = await linkedTask(w);
    const moved = await w.conv({ title: "Moved under it", session_id: "sess-moved" });
    // The move writes the parent and no flag: the session keeps its own history.
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(moved, { parent_conversation_id: w.hidden });
      await ctx.db.patch(task, { created_from_conversation: moved });
      await ctx.db.patch(w.open, { active_task_id: task });
    });
    for (const hidden of ["Moved under it", HIDDEN]) await w.leavesOut("/cli/sessions/originator", { task: "ct-9" }, { hidden, open: OPEN });
  });

  test("the org scan every scope read goes through", async () => {
    const w = await world();
    const titles = async (leaveOut: boolean) => w.t.run(async (ctx: any) => {
      const scan = await collectOrgSessions(ctx, w.ana, undefined, Date.now(), leaveOut);
      return [...scan.sessions.values()].map((s) => s.session.title);
    });
    expect(await titles(false)).toContain(HIDDEN);
    const left = await titles(true);
    expect(left).not.toContain(HIDDEN);
    expect(left).toContain(OPEN);
  });

  test("a stable-context read says it is for an agent in its body, naming no session", async () => {
    const w = await world();
    const res = await w.t.fetch("/cli/feed", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_token: ANA_TOKEN, agent_read: true, limit: 30, offset: 0 }) });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain(HIDDEN);
    expect(text).toContain(OPEN);
    // The same read without the word shows both.
    const person = await w.call("/cli/feed", { limit: 30, offset: 0 });
    expect(person.text).toContain(HIDDEN);
  });
});

describe("routes that name no sessions in their rows", () => {
  test("the project's context, for a session without memory, has no pinned docs even when it names a project", async () => {
    const w = await world();
    const { project, docTitle } = await w.t.run(async (ctx: any) => {
      const project = await ctx.db.insert("projects", { user_id: w.ana, title: "Atlas", project_path: "/repo", created_at: Date.now(), updated_at: Date.now(), workspace: `user:${w.ana}` });
      const now = Date.now();
      await ctx.db.insert("docs", { user_id: w.ana, project_id: project, pinned: true, title: "Pinned memory note", content: "remember this", doc_type: "note", created_at: now, updated_at: now, workspace: `user:${w.ana}` });
      return { project, docTitle: "Pinned memory note" };
    });
    const body = { project_id: String(project) };
    expect((await w.call("/cli/projects/context", body, "sess-agent")).text).toContain(docTitle);
    expect((await w.call("/cli/projects/context", body, "sess-quiet")).text).not.toContain(docTitle);
    expect((await w.call("/cli/projects/context", body)).text).toContain(docTitle);
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { ANA_TOKEN, api, finishBackends, seed } from "./originator.testkit";
import { CALLER_SESSION_HEADER } from "@codecast/shared/contracts/memoryCaller";
import { NO_MEMORY_CALLER_REFUSAL, NO_MEMORY_TARGET_REFUSAL } from "./lib/noMemory";

afterEach(finishBackends);

// What the first review of "no memory" found around the gate: links made after a
// session started, the routes that named sessions while listed as open, a task's
// linked sessions, the profile of typed lines and a batch with one refused id.

async function world() {
  const w = await seed();
  const quiet = await w.conv({ no_memory: true, title: "Quiet one", session_id: "sess-quiet" });
  const other = await w.conv({ title: "Ordinary one", session_id: "sess-other" });
  const flag = async (id: unknown) => !!(await w.t.run((ctx: any) => ctx.db.get(id)))?.no_memory;
  const call = async (path: string, body: Record<string, unknown>, session?: string) => {
    const res = await w.t.fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(session ? { [CALLER_SESSION_HEADER]: session } : {}) },
      body: JSON.stringify({ api_token: ANA_TOKEN, ...body }),
    });
    return { status: res.status, body: await res.json().catch(() => null) } as { status: number; body: any };
  };
  return { ...w, quiet, other, flag, call };
}

describe("a child linked to its parent after it started takes the flag", () => {
  test("by linkSessions, linkSpawnedBy, linkPlanHandoff, setParentConversation and adminLinkChildrenBySessionId", async () => {
    const w = await world();
    const plainParent = await w.conv({ title: "Plain parent", session_id: "sess-plain" });
    const link = async (fn: string, extra: Record<string, unknown>) => {
      const child = await w.conv({ title: `late ${fn}`, session_id: `late-${fn}` });
      const sibling = await w.conv({ title: `late plain ${fn}`, session_id: `late-plain-${fn}` });
      await w.t.mutation(api.conversations[fn], { ...(extra.admin ? { parent_session_id: "sess-quiet", child_session_ids: [`late-${fn}`] } : fn === "setParentConversation" ? { conversation_id: child, parent_conversation_id: w.quiet } : { parent_conversation_id: w.quiet, child_conversation_id: child }), api_token: ANA_TOKEN });
      // The same link under a parent with memory leaves the child as it was.
      await w.t.mutation(api.conversations[fn], { ...(extra.admin ? { parent_session_id: "sess-plain", child_session_ids: [`late-plain-${fn}`] } : fn === "setParentConversation" ? { conversation_id: sibling, parent_conversation_id: plainParent } : { parent_conversation_id: plainParent, child_conversation_id: sibling }), api_token: ANA_TOKEN });
      return { quiet: await w.flag(child), plain: await w.flag(sibling) };
    };
    for (const [fn, extra] of [["linkSessions", {}], ["linkSpawnedBy", {}], ["linkPlanHandoff", {}], ["setParentConversation", {}], ["adminLinkChildrenBySessionId", { admin: true }]] as const) {
      expect(await link(fn, extra), fn).toEqual({ quiet: true, plain: false });
    }
  });

  test("a fork the daemon syncs from a session without memory has it", async () => {
    const w = await world();
    const sync = (session_id: string, from: unknown) => w.t.mutation(api.conversations.createConversation, {
      user_id: w.ana, agent_type: "claude_code", session_id, project_path: "/repo", api_token: ANA_TOKEN, fork: { from, at_uuid: "m-1", copied: 0 },
    });
    expect(await w.flag(await sync("fork-quiet", w.quiet))).toBe(true);
    expect(await w.flag(await sync("fork-plain", w.other))).toBe(false);
  });
});

describe("queue, goals and advise are routes that name a session", () => {
  test("another agent is refused a session without memory, a session without memory is refused the others, and the person's shell reads both", async () => {
    const w = await world();
    await w.t.run(async (ctx: any) => {
      await ctx.db.insert("pending_messages", { conversation_id: w.quiet, from_user_id: w.ana, content: "QUIETQUEUE secret words", status: "pending", created_at: 1, retry_count: 0 });
      await ctx.db.insert("pending_messages", { conversation_id: w.other, from_user_id: w.ana, content: "plain queued words", status: "pending", created_at: 2, retry_count: 0 });
    });
    for (const path of ["/cli/sessions/queue", "/cli/goals/show", "/cli/sessions/advise"]) {
      const hidden = await w.call(path, { session: "sess-quiet" }, "sess-other");
      expect(hidden.status, path).toBe(403);
      expect(hidden.body.error, path).toBe(NO_MEMORY_TARGET_REFUSAL);
      const outside = await w.call(path, { session: "sess-other" }, "sess-quiet");
      expect(outside.status, path).toBe(403);
      expect(outside.body.error, path).toBe(NO_MEMORY_CALLER_REFUSAL);
    }
    const mine = await w.call("/cli/sessions/queue", { session: "sess-quiet" }, "sess-quiet");
    expect(mine.status).toBe(200);
    expect(JSON.stringify(mine.body)).toContain("QUIETQUEUE");
    const person = await w.call("/cli/sessions/queue", { session: "sess-quiet" });
    expect(JSON.stringify(person.body)).toContain("QUIETQUEUE");
    expect(JSON.stringify((await w.call("/cli/sessions/queue", { session: "sess-other" }, "sess-quiet")).body)).not.toContain("plain queued");
  });
});

describe("blame/resolve names the session behind a commit", () => {
  test("an agent is not told of a session without memory, a session without memory is refused, and the person is told", async () => {
    const w = await world();
    const sha = "a".repeat(40);
    const other = "b".repeat(40);
    await w.t.run(async (ctx: any) => {
      for (const [s, conversation_id] of [[sha, w.quiet], [other, w.other]] as const) {
        await ctx.db.insert("commits", { sha: s, message: "m", author_name: "A", author_email: "a@x", timestamp: 1, files_changed: 1, insertions: 1, deletions: 0, conversation_id, user_id: w.ana, repository: "o/r" });
      }
    });
    const resolve = (session?: string) => w.call("/cli/blame/resolve", { shas: [sha, other] }, session);
    const person = await resolve();
    expect(Object.keys(person.body.resolved).sort()).toEqual([sha, other].sort());
    const agent = await resolve("sess-other");
    expect(Object.keys(agent.body.resolved)).toEqual([other]);
    expect(JSON.stringify(agent.body)).not.toContain("Quiet one");
    const quiet = await resolve("sess-quiet");
    expect(quiet.status).toBe(403);
    expect(quiet.body.error).toBe(NO_MEMORY_CALLER_REFUSAL);
  });
});

describe("a task stays readable, and the sessions without memory behind it are left out", () => {
  async function taskWorld() {
    const w = await world();
    const now = Date.now();
    const task = await w.t.run(async (ctx: any) => {
      const id = await ctx.db.insert("tasks", {
        short_id: "ct-501", title: "Fix the grader", status: "open", task_type: "task", priority: "medium", source: "human", user_id: w.ana,
        workspace: `user:${w.ana}`, created_at: now - 10_000, updated_at: now, conversation_ids: [w.quiet, w.other],
      });
      for (const [conv, text, marker] of [[w.quiet, "quiet comment", "QUIETSUMMARY"], [w.other, "plain comment", "PLAINSUMMARY"]] as const) {
        await ctx.db.insert("task_comments", { task_id: id, author: "agent", text, comment_type: "note", created_at: now, conversation_id: conv });
        await ctx.db.insert("session_insights", { conversation_id: conv, actor_user_id: w.ana, source: "idle", generated_at: now, summary: marker, timeline: [], outcome_type: "progress", themes: [] });
        await ctx.db.insert("docs", { user_id: w.ana, workspace: `user:${w.ana}`, conversation_id: conv, title: `${marker} doc`, content: `${marker} body`, doc_type: "note", source: "agent", created_at: now, updated_at: now });
      }
      return id;
    });
    const read = async (route: "context" | "get", session?: string) => JSON.stringify((await w.call(`/cli/work/${route}`, { short_id: "ct-501" }, session)).body);
    return { ...w, task, read };
  }

  test("the person reads every session, the docs and the comments", async () => {
    const w = await taskWorld();
    const context = await w.read("context");
    for (const s of ["QUIETSUMMARY", "PLAINSUMMARY", "QUIETSUMMARY doc", "Quiet one", "Ordinary one", "quiet comment", "plain comment"]) expect(context, s).toContain(s);
    const get = await w.read("get");
    for (const s of ["Quiet one", "Ordinary one", "quiet comment"]) expect(get, s).toContain(s);
  });

  test("another agent reads the task and the session behind it that has memory, and nothing of the other", async () => {
    const w = await taskWorld();
    const context = await w.read("context", "sess-other");
    for (const s of ["Fix the grader", "PLAINSUMMARY", "PLAINSUMMARY doc", "Ordinary one", "quiet comment", "plain comment"]) expect(context, s).toContain(s);
    for (const s of ["QUIETSUMMARY", "Quiet one"]) expect(context, s).not.toContain(s);
    const get = await w.read("get", "sess-other");
    expect(get).toContain("Fix the grader");
    expect(get).toContain("Ordinary one");
    expect(get).not.toContain("Quiet one");
  });

  test("a session without memory reads the task and no session behind it", async () => {
    const w = await taskWorld();
    for (const route of ["context", "get"] as const) {
      const text = await w.read(route, "sess-quiet");
      expect(text, route).toContain("Fix the grader");
      expect(text, route).toContain("plain comment");
      for (const s of ["PLAINSUMMARY", "Ordinary one", "QUIETSUMMARY", "Quiet one"]) expect(text, `${route} ${s}`).not.toContain(s);
    }
  });
});

describe("the profile of typed lines", () => {
  test("is mined without a session without memory, and is gated as a listing", async () => {
    const w = await world();
    await w.t.run(async (ctx: any) => {
      for (const [conv, text] of [[w.quiet, "QUIETTYPED words nobody should mine"], [w.other, "plain typed words people reuse"]] as const) {
        await ctx.db.insert("messages", { conversation_id: conv, role: "user", content: text, timestamp: Date.now(), message_uuid: `u-${text.length}` });
      }
    });
    const inputs: Array<{ text: string }> = await w.t.query(api.composerSuggestions.getRecentUserInputs, { user_id: w.ana });
    expect(inputs.map((i) => i.text)).toEqual(["plain typed words people reuse"]);
    const refused = await w.call("/cli/suggestion-profile", {}, "sess-quiet");
    expect(refused.status).toBe(403);
    expect((await w.call("/cli/suggestion-profile", {}, "sess-other")).status).toBe(200);
  });
});

describe("a batch with one id the caller may not open", () => {
  test("loses that id, says how many it left out, and is refused only when none is left", async () => {
    const w = await world();
    const ids = (r: { body: any }) => (r.body.conversations as Array<{ session_id: string }>).map((c) => c.session_id).sort();
    const mixed = await w.call("/cli/sessions", { session_ids: ["sess-other", "sess-quiet"] }, "sess-other");
    expect(mixed.status).toBe(200);
    expect(ids(mixed)).toEqual(["sess-other"]);
    expect(mixed.body.left_out).toBe(1);
    // A quiet session asking for itself and an outside session: the outside one goes.
    const own = await w.call("/cli/sessions", { session_ids: ["sess-quiet", "sess-other"] }, "sess-quiet");
    expect(ids(own)).toEqual(["sess-quiet"]);
    expect(own.body.left_out).toBe(1);
    // Nothing allowed: the refusal.
    const none = await w.call("/cli/sessions", { session_ids: ["sess-quiet"] }, "sess-other");
    expect(none.status).toBe(403);
    expect(none.body.error).toBe(NO_MEMORY_TARGET_REFUSAL);
    // A person's shell, and a call with nothing left out, carry no count.
    expect((await w.call("/cli/sessions", { session_ids: ["sess-other", "sess-quiet"] })).body.left_out).toBeUndefined();
    expect((await w.call("/cli/sessions", { session_ids: ["sess-other"] }, "sess-other")).body.left_out).toBeUndefined();
    // The inbox lists the rows it is asked for, with the same rule.
    const inbox = await w.call("/cli/inbox", { session_ids: ["sess-other", "sess-quiet"] }, "sess-other");
    expect(inbox.status).toBe(200);
    expect(inbox.body.left_out).toBe(1);
  });

  test("checks the first 100 ids, the ones the route answers", async () => {
    const w = await world();
    const filler = Array.from({ length: 100 }, (_, i) => `nobody-${i}`);
    const r = await w.call("/cli/sessions", { session_ids: [...filler, "sess-quiet"] }, "sess-other");
    expect(r.status).toBe(200);
    expect(r.body.conversations).toEqual([]);
    expect(r.body.left_out).toBeUndefined();
  });
});

describe("a chat line a session wrote", () => {
  test("names the session's title to the room unless it ran without memory", async () => {
    const w = await world();
    const channel = await w.t.run(async (ctx: any) => {
      const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "A1", created_at: 1, features: { chat: true, org: true } });
      await ctx.db.insert("team_memberships", { user_id: w.ana, team_id: team, role: "admin", joined_at: 1 });
      await ctx.db.patch(w.ana, { active_team_id: team });
      return team;
    });
    const created = await w.call("/cli/chat/create-channel", { name: "general", team_id: String(channel) });
    for (const session of ["sess-quiet", "sess-other"]) {
      await w.call("/cli/chat/send", { channel_id: created.body.channel_id, content: `hello from ${session}`, origin: "agent", origin_session_id: session }, session);
    }
    const read = await w.call("/cli/chat/read", { channel_id: created.body.channel_id }, "sess-other");
    const lines: Array<{ content: string; origin_session_title?: string }> = read.body.messages;
    expect(lines.map((l) => [l.content, l.origin_session_title])).toEqual([["hello from sess-quiet", undefined], ["hello from sess-other", "Ordinary one"]]);
  });
});

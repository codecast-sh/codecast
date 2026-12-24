import { afterEach, describe, expect, test } from "bun:test";
import { ANA_TOKEN, finishBackends, seed } from "./originator.testkit";
import { CALLER_SESSION_HEADER } from "@codecast/shared/contracts/memoryCaller";
import { collectOrgSessions } from "./org";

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

describe("a listing for an agent leaves out a session without memory", () => {
  test("the inbox", async () => {
    const w = await world();
    await w.leavesOut("/cli/inbox", { show_all: true }, { hidden: HIDDEN, open: OPEN });
  });

  test("what the person typed (typed)", async () => {
    const w = await world();
    for (const [conv, text] of [[w.hidden, "typed in hidden"], [w.open, "typed in open"]] as const) {
      const messageId = await w.message(conv, text);
      await w.t.run((ctx: any) => ctx.db.insert("user_sends", { user_id: w.ana, conversation_id: conv, message_id: messageId, timestamp: Date.now(), words: 3, text, clipped: false }));
    }
    const sessionOf = async (c: any) => (await w.t.run((ctx: any) => ctx.db.get(c))).short_id;
    await w.leavesOut("/cli/typed", { since: 0 }, { hidden: await sessionOf(w.hidden), open: await sessionOf(w.open) });
  });

  test("what the person viewed (viewed)", async () => {
    const w = await world();
    for (const conv of [w.hidden, w.open]) {
      await w.t.run((ctx: any) => ctx.db.insert("session_views", { user_id: w.ana, surface: "web", client_id: "c1", conversation_id: conv, since: Date.now(), seen_at: Date.now() }));
    }
    const sessionOf = async (c: any) => (await w.t.run((ctx: any) => ctx.db.get(c))).short_id;
    await w.leavesOut("/cli/viewed", { since: 0 }, { hidden: await sessionOf(w.hidden), open: await sessionOf(w.open) });
  });

  test("bookmarks", async () => {
    const w = await world();
    for (const conv of [w.hidden, w.open]) {
      const messageId = await w.message(conv, "bookmarked line");
      await w.t.run((ctx: any) => ctx.db.insert("bookmarks", { user_id: w.ana, conversation_id: conv, message_id: messageId, created_at: Date.now() }));
    }
    await w.leavesOut("/cli/bookmark/list", {}, { hidden: HIDDEN, open: OPEN });
  });

  test("decisions and patterns taken from a session", async () => {
    const w = await world();
    for (const [conv, name] of [[w.hidden, "hiddenrule"], [w.open, "openrule"]] as const) {
      const now = Date.now();
      await w.t.run((ctx: any) => ctx.db.insert("decisions", { user_id: w.ana, workspace: `user:${w.ana}`, title: `decision ${name}`, rationale: "why", conversation_id: conv, created_at: now, updated_at: now }));
      await w.t.run((ctx: any) => ctx.db.insert("patterns", { user_id: w.ana, name, description: `pattern ${name}`, content: "c", source_conversation_id: conv, usage_count: 0, created_at: now, updated_at: now }));
    }
    await w.leavesOut("/cli/decisions", {}, { hidden: "hiddenrule", open: "openrule" });
    await w.leavesOut("/cli/patterns", {}, { hidden: "hiddenrule", open: "openrule" });
    // The decisions that bear on a change, and one decision by its id.
    await w.leavesOut("/cli/decisions", { touching: { files: [], conversation_ids: [String(w.hidden), String(w.open)] } }, { hidden: "hiddenrule", open: "openrule" });
    const ids = await w.t.run(async (ctx: any) => (await ctx.db.query("decisions").collect()).filter((d: any) => d.title.includes("hiddenrule")).map((d: any) => String(d._id)));
    expect((await w.call("/cli/decisions", { id: ids[0] }, "sess-agent")).text).not.toContain("hiddenrule");
    expect((await w.call("/cli/decisions", { id: ids[0] })).text).toContain("hiddenrule");
    // One pattern by name: the agent is told there is none.
    expect((await w.call("/cli/patterns/show", { name: "hiddenrule" }, "sess-agent")).text).toContain("not found");
    expect((await w.call("/cli/patterns/show", { name: "hiddenrule" })).text).toContain("hiddenrule");
  });

  test("the sessions under a person in the org", async () => {
    const w = await world();
    // The org is a team feature: the sessions are the team's, shared with its members.
    const team = await w.t.run(async (ctx: any) => {
      const team = await ctx.db.insert("teams", { name: "Acme", created_at: Date.now(), features: { org: true } });
      await ctx.db.insert("team_memberships", { user_id: w.ana, team_id: team, role: "member", joined_at: Date.now() });
      for (const c of [w.hidden, w.open, w.agent]) await ctx.db.patch(c, { team_id: team, is_private: false, team_visibility: "full" });
      return team;
    });
    await w.leavesOut("/cli/org/sessions-under", { parent: { kind: "user", user_id: w.ana }, team_id: team }, { hidden: HIDDEN, open: OPEN });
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

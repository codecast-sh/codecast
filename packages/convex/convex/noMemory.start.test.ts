import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { stampRunConversation } from "./lib/agentTaskRows";
import { insertStartedConversation } from "./conversations";

// No memory is set once, where a session is born, and every session born from
// it has it too. It never moves who can see the session.

const TOKEN = "no-memory-start-token";
const PATH = "/Users/me/app";
// The fields that say who can see a session (and where it is routed): the flag touches none of them.
const WHO_SEES = ["workspace", "team_id", "is_private", "team_visibility", "auto_shared", "active_team_id", "author_user_id", "user_id"] as const;

async function setup() {
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U" });
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
    await ctx.db.insert("devices", { user_id: user, device_id: "laptop", label: "laptop", platform: "darwin", last_seen: now, local_project_roots: [PATH], settings: { no_memory_launch: true } });
    return user;
  });
  const authed = t.withIdentity({ subject: `${user}|session` });
  let n = 0;
  const create = (opts: Record<string, unknown> = {}) => authed.mutation(api.dispatch.dispatch, {
    action: "createSession",
    args: [{ session_id: `stub-${++n}`, agent_type: "claude_code", project_path: PATH, git_root: PATH, target_device_id: "laptop", ...opts }],
  });
  const row = (id: unknown) => t.run((ctx) => ctx.db.get(id as any)) as Promise<any>;
  const spawn = async (body: Record<string, unknown>) => {
    const res = await t.fetch("/cli/spawn", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_token: TOKEN, project_path: PATH, prompt: "go", ...body }) });
    expect(res.status).toBe(200);
    return (await res.json()) as { conversation_id: string };
  };
  const others = (than: unknown) => t.run(async (ctx) => (await ctx.db.query("conversations").collect()).filter((c) => c._id !== than)) as Promise<any[]>;
  return { t, user, authed, create, row, spawn, others };
}

describe("where a session is born", () => {
  test("the web's start takes the flag, and a start without it has none", async () => {
    const s = await setup();
    expect((await s.row(await s.create({ no_memory: true }))).no_memory).toBe(true);
    expect((await s.row(await s.create({}))).no_memory).toBeUndefined();
  });

  test("cast spawn takes it, and a session it spawns from one without memory has it whatever is asked", async () => {
    const s = await setup();
    const quiet = await s.spawn({ no_memory: true });
    expect((await s.row(quiet.conversation_id)).no_memory).toBe(true);
    const plain = await s.spawn({});
    expect((await s.row(plain.conversation_id)).no_memory).toBeUndefined();
    const spawned = await s.spawn({ spawner_session: quiet.conversation_id, no_memory: false });
    expect((await s.row(spawned.conversation_id)).no_memory).toBe(true);
  });

  test("a subagent and a handoff carry it from their parent or source", async () => {
    const s = await setup();
    const quiet = await s.spawn({ no_memory: true });
    const sub = await s.spawn({ parent_session: quiet.conversation_id });
    expect((await s.row(sub.conversation_id)).no_memory).toBe(true);
    const handed = await s.spawn({ handoff_from_session: quiet.conversation_id });
    expect((await s.row(handed.conversation_id)).no_memory).toBe(true);
  });

  test("a fork keeps it", async () => {
    const s = await setup();
    const quiet = await s.create({ no_memory: true });
    const plain = await s.create({});
    await s.authed.mutation(api.conversations.forkFromMessage, { conversation_id: quiet as any, api_token: TOKEN });
    await s.authed.mutation(api.conversations.forkFromMessage, { conversation_id: plain as any, api_token: TOKEN });
    const forks = await s.t.run(async (ctx) => (await ctx.db.query("conversations").collect()).filter((c: any) => c.forked_from || c.parent_message_uuid));
    expect(forks.map((f: any) => [String(f.forked_from ?? f.parent_conversation_id), f.no_memory ?? false])).toEqual(
      expect.arrayContaining([[String(quiet), true], [String(plain), false]]),
    );
  });
});

describe("a session the daemon syncs", () => {
  const sync = (s: Awaited<ReturnType<typeof setup>>, session_id: string, parent?: unknown) =>
    s.t.mutation(api.conversations.createConversation, { user_id: s.user, agent_type: "claude_code", session_id, project_path: PATH, api_token: TOKEN, ...(parent ? { parent_conversation_id: String(parent) } : {}) } as any);

  test("a subagent is born with its parent's flag", async () => {
    const s = await setup();
    const quiet = await s.create({ no_memory: true });
    const plain = await s.create({});
    const underQuiet = await sync(s, "sub-quiet", quiet);
    const underPlain = await sync(s, "sub-plain", plain);
    expect((await s.row(underQuiet)).no_memory).toBe(true);
    expect((await s.row(underPlain)).no_memory).toBeUndefined();
  });

  test("a child whose parent is learned only later gets the flag then", async () => {
    const s = await setup();
    const quiet = await s.create({ no_memory: true });
    const early = await sync(s, "late-child");
    expect((await s.row(early)).no_memory).toBeUndefined();
    await sync(s, "late-child", quiet);
    expect((await s.row(early)).no_memory).toBe(true);
  });

  test("it is never turned off by a later sync", async () => {
    const s = await setup();
    const quiet = await sync(s, "top-quiet");
    await s.t.run((ctx) => ctx.db.patch(quiet, { no_memory: true }));
    await sync(s, "top-quiet");
    expect((await s.row(quiet)).no_memory).toBe(true);
  });
});

describe("a trigger run", () => {
  test("nested under the session that armed it takes that session's flag", async () => {
    const s = await setup();
    const quiet = await s.create({ no_memory: true });
    const plain = await s.create({});
    const run = async (parent: unknown, uuid: string) => {
      const out = await s.t.run(async (ctx) => {
        const now = Date.now();
        await ctx.db.insert("conversations", { user_id: s.user, session_id: uuid, agent_type: "claude_code", started_at: now, updated_at: now, message_count: 0, status: "active" } as any);
        const task = await ctx.db.insert("agent_tasks", { user_id: s.user, created_by_conversation_id: parent, schedule_type: "once", status: "active", created_at: now, updated_at: now } as any);
        return stampRunConversation(ctx as any, s.user, (await ctx.db.get(task))!, uuid);
      });
      return out as any;
    };
    expect(await run(quiet, "run-quiet")).toMatchObject({ is_subagent: true, no_memory: true });
    expect((await run(plain, "run-plain")).no_memory).toBeUndefined();
  });
});

describe("the other ways a session starts", () => {
  test("a workflow station takes the flag of its run when it joins it", async () => {
    const s = await setup();
    const spawner = await s.create({ no_memory: true });
    const session = (session_id: string) => s.t.run((ctx) => ctx.db.insert("conversations", { user_id: s.user, agent_type: "claude_code", session_id, started_at: 1, updated_at: 1, message_count: 0, status: "active" } as any));
    const run = await s.t.run((ctx) => ctx.db.insert("workflow_runs", { user_id: s.user, status: "running", node_statuses: [], started_at: 1, updated_at: 1, spawner_conversation_id: spawner as any } as any));
    const report = (session_id: string) => s.t.mutation(api.workflow_runs.updateProgress, { api_token: TOKEN, run_id: run, current_node_id: "n1", node_id: "n1", node_status: "running", session_id });
    // The first session to report is the run's primary, the next is a station; each takes the run's flag from the session that started it.
    const primary = await session("station-1");
    await report("station-1");
    expect(await s.row(primary)).toMatchObject({ no_memory: true, is_workflow_sub: false });
    await s.t.run((ctx) => ctx.db.patch(run, { primary_conversation_id: primary } as any));
    const station = await session("station-2");
    await report("station-2");
    expect(await s.row(station)).toMatchObject({ no_memory: true, is_workflow_sub: true });
  });

  test("a run of a plain session's work stays without the flag", async () => {
    const s = await setup();
    const spawner = await s.create({});
    const run = await s.t.run((ctx) => ctx.db.insert("workflow_runs", { user_id: s.user, status: "running", node_statuses: [], started_at: 1, updated_at: 1, spawner_conversation_id: spawner as any } as any));
    const station = await s.t.run((ctx) => ctx.db.insert("conversations", { user_id: s.user, agent_type: "claude_code", session_id: "station-p", started_at: 1, updated_at: 1, message_count: 0, status: "active" } as any));
    await s.t.mutation(api.workflow_runs.updateProgress, { api_token: TOKEN, run_id: run, current_node_id: "n1", node_id: "n1", node_status: "running", session_id: "station-p" });
    expect((await s.row(station)).no_memory).toBeUndefined();
  });

  test("a started conversation and a quick session accept the flag", async () => {
    const s = await setup();
    const started = await s.t.run((ctx) => insertStartedConversation(ctx as any, s.user, { agent_type: "claude_code", session_id: "started-1", started_at: Date.now(), no_memory: true }));
    expect((await s.row(started)).no_memory).toBe(true);
    const plain = await s.t.run((ctx) => insertStartedConversation(ctx as any, s.user, { agent_type: "claude_code", session_id: "started-2", started_at: Date.now() }));
    expect((await s.row(plain)).no_memory).toBeUndefined();
    const quick = await s.authed.mutation(api.conversations.createQuickSession, { project_path: PATH, session_id: "quick-1", no_memory: true });
    expect((await s.row(quick)).no_memory).toBe(true);
  });

  test("a trigger run already linked to its parent takes the parent's flag when it is first stamped", async () => {
    const s = await setup();
    const quiet = await s.create({ no_memory: true });
    const out = await s.t.run(async (ctx) => {
      const now = Date.now();
      const base = { user_id: s.user, agent_type: "claude_code", started_at: now, updated_at: now, message_count: 0, status: "active" } as const;
      await ctx.db.insert("conversations", { ...base, session_id: "run-linked", parent_conversation_id: quiet as any, is_subagent: true } as any);
      const task = await ctx.db.insert("agent_tasks", { user_id: s.user, created_by_conversation_id: quiet, schedule_type: "once", status: "active", created_at: now, updated_at: now } as any);
      return stampRunConversation(ctx as any, s.user, (await ctx.db.get(task))!, "run-linked");
    });
    expect(out).toMatchObject({ no_memory: true });
  });
});

describe("who can see the session", () => {
  test("is the same with the flag and without it", async () => {
    const s = await setup();
    const quiet = await s.row(await s.create({ no_memory: true }));
    const plain = await s.row(await s.create({}));
    for (const key of WHO_SEES) expect(quiet[key], key).toEqual(plain[key]);
    const q = await s.spawn({ no_memory: true });
    const p = await s.spawn({});
    for (const key of WHO_SEES) expect((await s.row(q.conversation_id))[key], key).toEqual((await s.row(p.conversation_id))[key]);
  });

  test("a private session stays private, a shared one stays shared", async () => {
    const s = await setup();
    const priv = await s.row(await s.create({ no_memory: true, private: true }));
    expect(priv).toMatchObject({ is_private: true, team_visibility: "private", no_memory: true });
  });
});

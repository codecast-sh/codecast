// A trigger's pin goes only to the conversation of the run a claim spawned. The session a trigger was armed from, a
// session that existed before the claim, and one a hand-typed `cast trigger complete` names are never pinned.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { TOKEN, pinWorld, taskOf } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const pinned = (r: any) => ({ account: r?.cc_account, fixed: r?.cc_pin_fixed, task: r?.agent_task_id });
const later = () => Date.now() + 60_000;

describe("which conversation takes a trigger's pin", () => {
  test("completing by hand from the arming session leaves it unpinned", async () => {
    const w = await pinWorld([{ session_id: "home", cc_account: "fleet", cc_account_auto: true }]);
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { cc_account: "work", created_by_conversation_id: w.ids.convs[0], firing_claimed_at: Date.now() - 1000 })));
    await w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: id, summary: "done by hand", run_session_uuid: "home" });
    expect(pinned(await w.row(w.ids.convs[0]))).toMatchObject({ account: "fleet", fixed: undefined });
  });

  test("the daemon's link pins the run it spawned, and not the arming session or one from before the claim", async () => {
    const w = await pinWorld([{ session_id: "home" }, { session_id: "old" }, { session_id: "run" }]);
    const mk = (extra: Record<string, unknown>) => w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { cc_account: "work", ...extra })));
    // The claim came after "old" and "home" existed, and "run" was born with it (convex-test's creation times only rise).
    const run = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.ids.user, agent_type: "claude_code", status: "active", owner_device_id: "dev", started_at: Date.now(), updated_at: Date.now(), message_count: 1, session_id: "born", project_path: "/r" }));
    const claimedAt = (await w.row(run))._creationTime;
    const id = await mk({ created_by_conversation_id: w.ids.convs[0], firing_claimed_at: claimedAt });
    for (const session of ["home", "old", "born"]) await w.t.mutation(api.agentTasks.linkRunConversation, { api_token: TOKEN, task_id: id, run_session_uuid: session });
    expect(pinned(await w.row(w.ids.convs[0]))).toMatchObject({ fixed: undefined });
    expect(pinned(await w.row(w.ids.convs[1]))).toMatchObject({ fixed: undefined });
    expect(pinned(await w.row(run))).toEqual({ account: "work", fixed: true, task: id });
  });

  test("a hand-typed complete naming a session born after the claim does not pin it either, only the daemon's link does", async () => {
    const w = await pinWorld([{ session_id: "born" }]);
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { cc_account: "work", firing_claimed_at: 1 })));
    await w.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: id, summary: "by hand", run_session_uuid: "born" });
    expect(pinned(await w.row(w.ids.convs[0]))).toMatchObject({ account: undefined, fixed: undefined });
    const next = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { short_id: "tr-2", cc_account: "work", firing_claimed_at: 1 })));
    await w.t.mutation(api.agentTasks.linkRunConversation, { api_token: TOKEN, task_id: next, run_session_uuid: "born" });
    expect(pinned(await w.row(w.ids.convs[0]))).toMatchObject({ account: "work", fixed: true });
  });

  test("a trigger armed from a session that still holds a pin does not pin that session when it links its run", async () => {
    // A trigger armed before pins were refused inside a session: the arming session is its own conversation, not its run.
    const w = await pinWorld([{ session_id: "home" }]);
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { cc_account: "work", originating_conversation_id: w.ids.convs[0], firing_claimed_at: Date.now() - 1000 })));
    await w.t.mutation(api.agentTasks.linkRunConversation, { api_token: TOKEN, task_id: id, run_session_uuid: "home" });
    expect(pinned(await w.row(w.ids.convs[0]))).toMatchObject({ account: undefined, fixed: undefined });
  });

  test("the session that armed the trigger is never pinned, even when it was born after the claim", async () => {
    const w = await pinWorld([{ session_id: "armer" }, { session_id: "run" }]);
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { cc_account: "work", firing_claimed_at: 1, created_by_conversation_id: w.ids.convs[0] })));
    await w.t.mutation(api.agentTasks.linkRunConversation, { api_token: TOKEN, task_id: id, run_session_uuid: "armer" });
    expect(pinned(await w.row(w.ids.convs[0]))).toMatchObject({ account: undefined, fixed: undefined });
    await w.t.mutation(api.agentTasks.linkRunConversation, { api_token: TOKEN, task_id: id, run_session_uuid: "run" });
    expect(pinned(await w.row(w.ids.convs[1]))).toMatchObject({ account: "work", fixed: true });
  });

  test("a run being resumed is never pinned: it keeps the account it began on, even if the trigger holds a pin now", async () => {
    const w = await pinWorld([{ session_id: "u1" }]);
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { schedule_type: "recurring", interval_ms: 86400000, cc_account: "work", last_run_session_uuid: "u1", firing_claimed_at: later() })));
    await w.t.mutation(api.agentTasks.linkRunConversation, { api_token: TOKEN, task_id: id, run_session_uuid: "u1" });
    const run = await w.row(w.ids.convs[0]);
    expect(run.cc_account).toBeUndefined();
    expect(run.cc_pin_fixed).toBeFalsy();
  });

  test("a pin taken off the trigger leaves the live run on the pin it started with", async () => {
    const w = await pinWorld([{ session_id: "u1", cc_account: "work", cc_pin_fixed: true }]);
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { schedule_type: "recurring", interval_ms: 86400000, last_run_session_uuid: "u1", firing_claimed_at: Date.now() - 1000 })));
    await w.t.mutation(api.agentTasks.linkRunConversation, { api_token: TOKEN, task_id: id, run_session_uuid: "u1" });
    expect(pinned(await w.row(w.ids.convs[0]))).toMatchObject({ account: "work", fixed: true });
    const other = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { short_id: "tr-2", cc_account: "spare", last_run_session_uuid: "u1", firing_claimed_at: Date.now() - 1000 })));
    await w.t.mutation(api.agentTasks.linkRunConversation, { api_token: TOKEN, task_id: other, run_session_uuid: "u1" });
    expect((await w.row(w.ids.convs[0])).cc_account).toBe("work");
  });
});

describe("who sees a trigger's pin", () => {
  async function shared() {
    const w = await pinWorld([{ session_id: "home" }]);
    const id = await w.t.run(async (ctx: any) => {
      const team = await ctx.db.insert("teams", { name: "T", created_at: 1, invite_code: "x" } as any);
      for (const u of [w.ids.user, w.ids.mate]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
      await ctx.db.patch(w.ids.convs[0], { team_id: team, is_private: false, team_visibility: "full" });
      return ctx.db.insert("agent_tasks", taskOf(w.ids.user, { claude_profile: "claude-go", created_by_conversation_id: w.ids.convs[0] }));
    });
    return { w, id };
  }

  test("the owner reads the profile and a teammate reads that there is one, not which", async () => {
    const { w, id } = await shared();
    const own: any = await w.as.query(api.agentTasks.webGet, { id });
    expect(own).toMatchObject({ is_own: true, claude_profile: "claude-go" });
    expect(own.pinned).toBeUndefined();
    const mate: any = await w.asMate.query(api.agentTasks.webGet, { id });
    expect(mate.is_own).toBe(false);
    expect(mate.claude_profile).toBeUndefined();
    expect(mate.cc_account).toBeUndefined();
    expect(mate.pinned).toBe(true);
  });

  test("a teammate's copy of a pinned trigger carries no pin", async () => {
    const { w, id } = await shared();
    const made: any = await w.asMate.mutation(api.agentTasks.webCreate, { prompt: "p", schedule_type: "once", agent_type: "claude", copy_of: { task_id: id } });
    const row = await w.row(made.id);
    expect({ a: row.cc_account, p: row.claude_profile }).toEqual({ a: undefined, p: undefined });
    // Not even by naming it: the pin is the owner's.
    await expect(w.asMate.mutation(api.agentTasks.webCreate, { prompt: "p", schedule_type: "once", agent_type: "claude", copy_of: { task_id: id, claude_profile: "claude-go" } })).rejects.toThrow(/changed after you reviewed/);
  });
});

describe("a copy of one's own trigger", () => {
  const world = async (extra: Record<string, unknown> = { cc_account: "work" }) => {
    const w = await pinWorld([]);
    const id = await w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, extra)));
    const count = async () => ((await w.t.run((ctx: any) => ctx.db.query("agent_tasks").collect())) as any[]).length;
    const copy = (who: any, args: Record<string, unknown>) => who.mutation(api.agentTasks.webCreate, { prompt: "p", schedule_type: "once", ...args });
    return { w, id, count, copy };
  };

  test("takes the pin the person reviewed, and runs unpinned when they took it off", async () => {
    const { w, id, copy } = await world();
    const same: any = await copy(w.as, { agent_type: "claude", copy_of: { task_id: id, cc_account: "work" } });
    expect((await w.row(same.id)).cc_account).toBe("work");
    const bare: any = await copy(w.as, { agent_type: "claude", copy_of: { task_id: id } });
    expect((await w.row(bare.id)).cc_account).toBeUndefined();
  });

  test("makes nothing when the original was pinned elsewhere, unpinned or deleted after the review", async () => {
    const changes: Array<(ctx: any, id: any) => Promise<unknown>> = [
      (ctx, id) => ctx.db.patch(id, { cc_account: "spare" }),
      (ctx, id) => ctx.db.patch(id, { cc_account: undefined }),
      (ctx, id) => ctx.db.patch(id, { cc_account: undefined, claude_profile: "work" }),
      (ctx, id) => ctx.db.delete(id),
    ];
    for (const change of changes) {
      const { w, id, count, copy } = await world();
      await w.t.run((ctx: any) => change(ctx, id));
      const before = await count();
      await expect(copy(w.as, { agent_type: "claude", copy_of: { task_id: id, cc_account: "work" } })).rejects.toThrow(/changed after you reviewed this copy/);
      expect(await count()).toBe(before);
    }
  });

  test("keeps the definition and leaves the agent to it, and is refused to a person who does not have that definition", async () => {
    const { w, id, count, copy } = await world({ agent_type: undefined, agent_definition: "scout" });
    const define = (user: any, mode: string) => w.t.run((ctx: any) => ctx.db.insert("agent_definitions", { user_id: user, workspace: `user:${user}`, short_id: `ad-${mode}`, name: "scout", description: "d", mode, created_at: 1 }));
    await define(w.ids.user, "propose");
    const made: any = await copy(w.as, { agent_definition: "scout", copy_of: { task_id: id } });
    const row = await w.row(made.id);
    expect([row.agent_definition, row.agent_type]).toEqual(["scout", undefined]);
    const before = await count();
    await expect(copy(w.asMate, { agent_definition: "scout", copy_of: { task_id: id } })).rejects.toThrow(/not one you have/);
    // One of the same name that lets a run write is not the definition the original runs as.
    await define(w.ids.mate, "apply");
    await expect(copy(w.asMate, { agent_definition: "scout", copy_of: { task_id: id } })).rejects.toThrow(/not one you have/);
    expect(await count()).toBe(before);
  });
});

describe("the raw read a daemon falls back on", () => {
  test("says a trigger's pin is fixed, so a resume reads it as the trigger's and not a person's", async () => {
    const w = await pinWorld([{ session_id: "run", cc_account: "work", cc_pin_fixed: true }, { session_id: "plain", cc_account: "work" }]);
    const fixed: any = await w.t.query(api.conversations.getProjectInfo, { conversation_id: w.ids.convs[0], api_token: TOKEN });
    const plain: any = await w.t.query(api.conversations.getProjectInfo, { conversation_id: w.ids.convs[1], api_token: TOKEN });
    expect(fixed).toMatchObject({ cc_account: "work", cc_pin_fixed: true });
    expect(plain.cc_pin_fixed).toBe(false);
  });
});

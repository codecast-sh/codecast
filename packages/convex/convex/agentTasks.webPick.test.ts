// A trigger's agent and pin picked in the web form: what webCreate takes and refuses, what a copy that
// takes another pin gets, and that only the trigger's owner sets a pin from the web, though a teammate may manage it.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { T0, pinWorld, taskOf } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const MATE_TOKEN = "n".repeat(64);
const create = (c: any, extra: Record<string, unknown>) => c.mutation(api.agentTasks.webCreate, { prompt: "p", schedule_type: "once", run_at: Date.now() + 60_000, agent_type: "claude", ...extra });
const refused = async (promise: Promise<unknown>) => ((await promise.catch((e: Error) => e)) as Error).message ?? "";

describe("webCreate takes the pin a person picked", () => {
  test("an account, and a profile, are stored on the new trigger", async () => {
    const w = await pinWorld([]);
    const a: any = await create(w.as, { cc_account: "work" });
    const b: any = await create(w.as, { claude_profile: "claude-go" });
    expect(await w.row(a.id)).toMatchObject({ agent_type: "claude", cc_account: "work" });
    expect((await w.row(a.id)).claude_profile).toBeUndefined();
    expect(await w.row(b.id)).toMatchObject({ claude_profile: "claude-go" });
    expect((await w.row(b.id)).cc_account).toBeUndefined();
  });

  test("an empty pin is no pin", async () => {
    const w = await pinWorld([]);
    const a: any = await create(w.as, { cc_account: "", claude_profile: "" });
    const row = await w.row(a.id);
    expect([row.cc_account, row.claude_profile]).toEqual([undefined, undefined]);
  });

  test("two pins, a pin on an agent that takes none and a name that is not one are refused in plain words", async () => {
    const w = await pinWorld([]);
    const two = await refused(create(w.as, { cc_account: "work", claude_profile: "claude-go" }));
    expect(two).toContain("A Claude account and a provider profile are two ways to pick who runs it. Keep one");
    const codex = await refused(create(w.as, { agent_type: "codex", cc_account: "work" }));
    expect(codex).toContain("codex runs take no Claude account. Remove the account, or run it as claude");
    const profile = await refused(create(w.as, { agent_type: "opencode", claude_profile: "claude-go" }));
    expect(profile).toContain("opencode runs take no Claude provider profile");
    const name = await refused(create(w.as, { cc_account: "not an account" }));
    expect(name).toContain('"not an account" is not an account name');
    for (const text of [two, codex, profile, name]) expect(text).not.toMatch(/--|cast /);
    expect(await w.t.run((ctx: any) => ctx.db.query("agent_tasks").collect())).toHaveLength(0);
  });
});

describe("a pin picked for a copy", () => {
  const original = (w: any, over: Record<string, unknown> = {}) => w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { cc_account: "work", ...over })));

  test("is the one the copy gets, whatever the original has, and one the copy leaves out is none", async () => {
    const w = await pinWorld([]);
    const id = await original(w);
    const picked: any = await create(w.as, { copy_of: { task_id: id }, claude_profile: "claude-go" });
    expect(await w.row(picked.id)).toMatchObject({ claude_profile: "claude-go" });
    expect((await w.row(picked.id)).cc_account).toBeUndefined();
    const none: any = await create(w.as, { copy_of: { task_id: id } });
    expect((await w.row(none.id)).cc_account).toBeUndefined();
  });

  test("and the original's kept pin in one request are refused, and nothing is set", async () => {
    const w = await pinWorld([]);
    const id = await original(w);
    const both = await refused(create(w.as, { copy_of: { task_id: id, cc_account: "work" }, cc_account: "home" }));
    expect(both).toContain("not both. Nothing was set");
    expect(await w.t.run((ctx: any) => ctx.db.query("agent_tasks").collect())).toHaveLength(1);
  });
});

describe("who sets a pin from the web", () => {
  /** A recurring trigger of the owner's, in a project of a team the other person is on, so they may manage it. */
  async function shared() {
    const w = await pinWorld([{ session_id: "home" }]);
    const id = await w.t.run(async (ctx: any) => {
      const team = await ctx.db.insert("teams", { name: "T", created_at: 1, invite_code: "x" } as any);
      for (const u of [w.ids.user, w.ids.mate]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
      await ctx.db.insert("api_tokens", { user_id: w.ids.mate, token_hash: await hashToken(MATE_TOKEN), name: "cli", created_at: T0, last_used_at: T0 });
      await ctx.db.patch(w.ids.convs[0], { team_id: team, is_private: false, team_visibility: "full" });
      const project = await ctx.db.insert("projects", { user_id: w.ids.user, team_id: team, workspace: `team:${team}`, title: "P", status: "active", created_at: 1, updated_at: 1 } as any);
      return ctx.db.insert("agent_tasks", taskOf(w.ids.user, {
        schedule_type: "recurring", interval_ms: 86_400_000, run_at: Date.now() + 60_000, created_by_conversation_id: w.ids.convs[0], project_id: project, project_spawn: true, cc_account: "work",
      }));
    });
    return { w, id };
  }

  test("a teammate who may manage it can neither pick, change nor clear its account or profile, and the owner can", async () => {
    const { w, id } = await shared();
    expect(await refused(w.asMate.mutation(api.agentTasks.webUpdate, { task_id: id, cc_account: "", claude_profile: "claude-go" }))).toMatch(/Only the trigger's owner can change its/);
    expect(await refused(w.asMate.mutation(api.agentTasks.webUpdate, { task_id: id, cc_account: "home" }))).toMatch(/Only the trigger's owner can change its account/);
    expect(await refused(w.asMate.mutation(api.agentTasks.webUpdate, { task_id: id, cc_account: "" }))).toMatch(/Only the trigger's owner/);
    expect(await refused(w.asMate.mutation(api.agentTasks.webUpdate, { task_id: id, agent_type: "codex", cc_account: "" }))).toMatch(/Only the trigger's owner can change its/);
    expect(await w.row(id)).toMatchObject({ cc_account: "work", agent_type: "claude" });
    expect(await w.asMate.mutation(api.agentTasks.webUpdate, { task_id: id, title: "Renamed" })).toBe(true);
    expect(await w.as.mutation(api.agentTasks.webUpdate, { task_id: id, cc_account: "", claude_profile: "claude-go" })).toBe(true);
    const row = await w.row(id);
    expect(row.claude_profile).toBe("claude-go");
    expect(row.cc_account).toBeUndefined();
  });

  test("an edit that leaves the pin out keeps it, and one that names both is refused", async () => {
    const { w, id } = await shared();
    expect(await w.as.mutation(api.agentTasks.webUpdate, { task_id: id, prompt: "Another prompt" })).toBe(true);
    expect((await w.row(id)).cc_account).toBe("work");
    expect(await refused(w.as.mutation(api.agentTasks.webUpdate, { task_id: id, claude_profile: "claude-go" }))).toContain("Keep one");
    expect((await w.row(id)).claude_profile).toBeUndefined();
  });

  test("a teammate reads that the trigger is pinned and no name", async () => {
    const { w, id } = await shared();
    const list: any[] = await w.asMate.query(api.agentTasks.webListForConversation, { conversation_id: w.ids.convs[0] });
    expect(JSON.stringify(list)).not.toContain("work");
    expect(list[0]?.pinned ?? (await w.asMate.query(api.agentTasks.webGet, { id }) as any).pinned).toBe(true);
  });
});

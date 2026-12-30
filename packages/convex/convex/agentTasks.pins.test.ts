// A trigger's agent and account pins: any local client, an optional saved account or provider profile, and the
// refusals that keep a pin from ever meaning anything but who pays (contracts/triggerAgent).
import { describe, expect, test } from "bun:test";
import { claimTask, createTask, updateTask, webCreate } from "./agentTasks";
import { hashToken } from "./apiTokens";
import { makeFakeDb } from "./testDb";

const ME = "users_me" as any;

async function seed(tasks: any[] = []) {
  const tables: Record<string, any[]> = {
    users: [{ _id: ME, name: "Me" }],
    api_tokens: [{ _id: "api_tokens_me", user_id: ME, token_hash: await hashToken("me-token") }],
    team_memberships: [],
    teams: [],
    conversations: [],
    agent_tasks: tasks,
    agent_task_revisions: [],
    counters: [],
  };
  const ctx = { db: makeFakeDb(tables), scheduler: { runAfter: async () => null } } as any;
  return { ctx, tables };
}

const base = { api_token: "me-token", title: "Nightly review", prompt: "review", schedule_type: "once" as const, run_at: Date.now() + 60_000 };
const scheduled = (overrides: Record<string, any> = {}) => ({
  _id: "agent_tasks_check", _creationTime: 1, user_id: ME, short_id: "tr-1", title: "Nightly review", prompt: "review",
  schedule_type: "once", status: "scheduled", run_at: Date.now() - 1_000, run_count: 0, retry_count: 0, max_retries: 3, mode: "apply", created_at: 1,
  agent_type: "claude",
  ...overrides,
});

describe("trigger agent on create", () => {
  test("every local client is armed, and none of them carries a pin by default", async () => {
    for (const agent of ["claude", "codex", "cursor", "gemini", "opencode", "pi", "grok", "muse", "antigravity"]) {
      const { ctx, tables } = await seed();
      await (createTask as any)._handler(ctx, { ...base, agent_type: agent });
      expect(tables.agent_tasks[0].agent_type).toBe(agent);
      expect(tables.agent_tasks[0].cc_account).toBeUndefined();
      expect(tables.agent_tasks[0].claude_profile).toBeUndefined();
    }
  });

  test("a definition may name the client: no agent is stored beside it, and without one the agent is claude", async () => {
    const { ctx, tables } = await seed();
    await (createTask as any)._handler(ctx, { ...base, agent_definition: "scout" });
    await (createTask as any)._handler(ctx, { ...base });
    await (createTask as any)._handler(ctx, { ...base, agent_definition: "scout", agent_type: "gemini" });
    expect(tables.agent_tasks.map((t) => t.agent_type)).toEqual([undefined, "claude", "gemini"]);
  });

  test("an unknown agent is refused and nothing is stored", async () => {
    const { ctx, tables } = await seed();
    await expect((createTask as any)._handler(ctx, { ...base, agent_type: "nope" })).rejects.toThrow(/Unknown agent "nope"/);
    expect(tables.agent_tasks).toHaveLength(0);
  });

  test("an account or a profile is stored on a claude trigger", async () => {
    const { ctx, tables } = await seed();
    await (createTask as any)._handler(ctx, { ...base, agent_type: "claude", cc_account: "work" });
    await (createTask as any)._handler(ctx, { ...base, agent_type: "claude", claude_profile: "claude-go" });
    expect(tables.agent_tasks.map((t) => [t.cc_account, t.claude_profile])).toEqual([["work", undefined], [undefined, "claude-go"]]);
  });

  test("an account on an agent that cannot take one is refused", async () => {
    const { ctx, tables } = await seed();
    await expect((createTask as any)._handler(ctx, { ...base, agent_type: "codex", cc_account: "work" })).rejects.toThrow(/codex runs take no Claude account/);
    await expect((createTask as any)._handler(ctx, { ...base, agent_type: "opencode", claude_profile: "claude-go" })).rejects.toThrow(/take no Claude provider profile/);
    expect(tables.agent_tasks).toHaveLength(0);
  });

  test("a read-only run on a client with no fence is refused", async () => {
    const { ctx } = await seed();
    await expect((createTask as any)._handler(ctx, { ...base, agent_type: "gemini", mode: "propose" })).rejects.toThrow(/cannot be fenced read-only/);
    await (createTask as any)._handler(ctx, { ...base, agent_type: "claude", mode: "propose" });
  });
});

describe("trigger agent on update", () => {
  test("a pin is set, recorded in the history and cleared with an empty value", async () => {
    const { ctx, tables } = await seed([scheduled()]);
    const set = await (updateTask as any)._handler(ctx, { api_token: "me-token", task_id: "agent_tasks_check", cc_account: "work" });
    expect(set.changed).toEqual(["cc_account"]);
    expect(tables.agent_tasks[0].cc_account).toBe("work");
    expect(tables.agent_task_revisions[0].before.cc_account).toBeUndefined();
    const cleared = await (updateTask as any)._handler(ctx, { api_token: "me-token", task_id: "agent_tasks_check", cc_account: "" });
    expect(cleared.changed).toEqual(["cc_account"]);
    expect(tables.agent_tasks[0].cc_account).toBeUndefined();
    expect(tables.agent_task_revisions[1].before.cc_account).toBe("work");
  });

  test("moving a pinned trigger to an agent that cannot take the pin is refused until the pin goes", async () => {
    const { ctx, tables } = await seed([scheduled({ cc_account: "work" })]);
    await expect((updateTask as any)._handler(ctx, { api_token: "me-token", task_id: "agent_tasks_check", agent_type: "codex" })).rejects.toThrow(/codex runs take no Claude account/);
    expect(tables.agent_tasks[0].agent_type).toBe("claude");
    await (updateTask as any)._handler(ctx, { api_token: "me-token", task_id: "agent_tasks_check", agent_type: "codex", cc_account: "" });
    expect(tables.agent_tasks[0].agent_type).toBe("codex");
  });

  test("an edit that touches neither agent, mode nor a pin leaves an old codex read-only trigger alone", async () => {
    const { ctx, tables } = await seed([scheduled({ agent_type: "codex", mode: "propose" })]);
    await (updateTask as any)._handler(ctx, { api_token: "me-token", task_id: "agent_tasks_check", title: "Renamed" });
    expect(tables.agent_tasks[0].title).toBe("Renamed");
  });
});

describe("a daemon older than the pins", () => {
  const claim = (ctx: any, extra: Record<string, unknown> = {}) =>
    (claimTask as any)._handler(ctx, { api_token: "me-token", task_id: "agent_tasks_check", daemon_id: "d1", ...extra });

  test("is refused a pinned trigger with the reason on the trigger, and the run does not start", async () => {
    const { ctx, tables } = await seed([scheduled({ cc_account: "work" })]);
    expect(await claim(ctx)).toBeNull();
    expect(tables.agent_tasks[0].status).toBe("scheduled");
    expect(tables.agent_tasks[0].last_run_failed).toBe(true);
    expect(tables.agent_tasks[0].last_run_summary).toContain("older than this trigger");
  });

  test("is refused a trigger for a client it cannot launch", async () => {
    const { ctx, tables } = await seed([scheduled({ agent_type: "opencode" })]);
    expect(await claim(ctx)).toBeNull();
    expect(tables.agent_tasks[0].status).toBe("scheduled");
  });

  test("is refused a trigger whose definition names a client it cannot launch, and follows the definition when it is edited", async () => {
    const { ctx, tables } = await seed([scheduled({ agent_type: undefined, agent_definition: "scout" })]);
    tables.agent_definitions = [{ _id: "ad1", user_id: ME, workspace: `user:${ME}`, name: "scout", description: "d", agent: "opencode" }];
    expect(await claim(ctx)).toBeNull();
    expect(tables.agent_tasks[0].last_run_summary).toContain("older than this trigger");
    // The definition now names claude: the same trigger runs on the old daemon.
    tables.agent_definitions[0].agent = "claude";
    tables.agent_tasks[0].run_at = Date.now() - 1000;
    expect(await claim(ctx)).not.toBeNull();
    expect(tables.agent_tasks[0].status).toBe("running");
  });

  test("still claims a definition that names no client, and one a client was typed over", async () => {
    for (const task of [scheduled({ agent_type: undefined, agent_definition: "scout" }), scheduled({ agent_type: "claude", agent_definition: "scout" })]) {
      const { ctx, tables } = await seed([task]);
      tables.agent_definitions = [{ _id: "ad1", user_id: ME, workspace: `user:${ME}`, name: "scout", description: "d", agent: task.agent_type ? "opencode" : undefined }];
      expect(await claim(ctx)).not.toBeNull();
    }
  });

  test("is refused without holding the trigger back from a machine on a newer build, and says so once", async () => {
    const { ctx, tables } = await seed([scheduled({ cc_account: "work", schedule_type: "recurring", interval_ms: 60_000, cadence_slot_at: 5 })]);
    const dueAt = tables.agent_tasks[0].run_at;
    expect(await claim(ctx)).toBeNull();
    expect(await claim(ctx)).toBeNull();
    expect(tables.agent_tasks[0]).toMatchObject({ run_at: dueAt, cadence_slot_at: 5, status: "scheduled", last_run_failed: true });
    expect(tables.agent_tasks[0].last_run_summary).toContain("older than this trigger");
    // Another machine of the same person, on a build that honors pins, takes the firing on its next poll.
    expect((await claim(ctx, { run_pins: true }))?.cc_account).toBe("work");
  });

  test("writes the note on the trigger once, and a poll that finds it already there writes nothing", async () => {
    const { ctx } = await seed([scheduled({ cc_account: "work" })]);
    const written: string[] = [];
    const patch = ctx.db.patch.bind(ctx.db);
    ctx.db.patch = async (id: any, fields: any) => { if ("last_run_summary" in fields) written.push(fields.last_run_summary); return patch(id, fields); };
    for (let i = 0; i < 3; i++) expect(await claim(ctx)).toBeNull();
    expect(written).toHaveLength(1);
  });

  test("a daemon that honors pins claims it", async () => {
    const { ctx, tables } = await seed([scheduled({ cc_account: "work" })]);
    const claimed = await claim(ctx, { run_pins: true });
    expect(claimed?.cc_account).toBe("work");
    expect(tables.agent_tasks[0].status).toBe("running");
  });

  test("still claims what it always ran: an unpinned claude or codex trigger", async () => {
    for (const agent_type of ["claude", "codex", undefined]) {
      const { ctx, tables } = await seed([scheduled({ agent_type })]);
      expect(await claim(ctx)).not.toBeNull();
      expect(tables.agent_tasks[0].status).toBe("running");
    }
  });
});

describe("a pin on a trigger that runs inside a session", () => {
  const home = { _id: "conversations_home", user_id: ME, session_id: "home-uuid", agent_type: "claude_code" };
  const inSession = /runs inside a session keeps the account.*add --spawn/;

  test("is refused at create, whether the session is named by id or by ref", async () => {
    const { ctx, tables } = await seed();
    tables.conversations.push(home);
    await expect((createTask as any)._handler(ctx, { ...base, cc_account: "work", originating_conversation_id: "conversations_home" })).rejects.toThrow(inSession);
    await expect((createTask as any)._handler(ctx, { ...base, claude_profile: "claude-go", originating_session_ref: "home-uuid" })).rejects.toThrow(inSession);
    expect(tables.agent_tasks).toHaveLength(0);
    // The same trigger spawning its own sessions takes the pin, and an inject trigger without one is as before.
    await (createTask as any)._handler(ctx, { ...base, cc_account: "work" });
    await (createTask as any)._handler(ctx, { ...base, originating_conversation_id: "conversations_home" });
    expect(tables.agent_tasks.map((t) => t.cc_account)).toEqual(["work", undefined]);
  });

  test("is refused on update, when the pin is set on one and when a pinned one is bound to a session", async () => {
    const { ctx, tables } = await seed([scheduled({ originating_conversation_id: "conversations_home" }), scheduled({ _id: "agent_tasks_pinned", short_id: "tr-2", cc_account: "work" })]);
    tables.conversations.push(home);
    await expect((updateTask as any)._handler(ctx, { api_token: "me-token", task_id: "agent_tasks_check", cc_account: "work" })).rejects.toThrow(inSession);
    await expect((updateTask as any)._handler(ctx, { api_token: "me-token", task_id: "agent_tasks_pinned", originating_conversation_id: "conversations_home" })).rejects.toThrow(inSession);
    expect(tables.agent_tasks[0].cc_account).toBeUndefined();
    expect(tables.agent_tasks[1].originating_conversation_id).toBeUndefined();
    // Dropping the pin while binding it is one edit that leaves nothing stored and ignored.
    await (updateTask as any)._handler(ctx, { api_token: "me-token", task_id: "agent_tasks_pinned", originating_conversation_id: "conversations_home", cc_account: "" });
    expect(tables.agent_tasks[1].cc_account).toBeUndefined();
  });
});

describe("a copy made on the web", () => {
  const as = (ctx: any, userId: string) => ({ ...ctx, auth: { getUserIdentity: async () => ({ subject: `${userId}|sess`, tokenIdentifier: "x" }) } });
  const copy = (ctx: any, extra: Record<string, unknown> = {}) =>
    (webCreate as any)._handler(as(ctx, ME), { prompt: "review", schedule_type: "once", run_at: Date.now() + 60_000, agent_type: "claude", ...extra });

  test("takes the pin from the original it is a copy of", async () => {
    const { ctx, tables } = await seed([scheduled({ cc_account: "work" }), scheduled({ _id: "agent_tasks_prof", short_id: "tr-2", claude_profile: "claude-go" })]);
    await copy(ctx, { copy_of: { task_id: "agent_tasks_check", cc_account: "work" } });
    await copy(ctx, { copy_of: { task_id: "agent_tasks_prof", claude_profile: "claude-go" } });
    expect(tables.agent_tasks.slice(2).map((t) => [t.cc_account, t.claude_profile])).toEqual([["work", undefined], [undefined, "claude-go"]]);
  });

  test("never takes one from somebody else's trigger, and a copy on another agent is refused with the pin it would carry", async () => {
    const { ctx, tables } = await seed([scheduled({ cc_account: "work", user_id: "users_other" })]);
    await expect(copy(ctx, { copy_of: { task_id: "agent_tasks_check", cc_account: "work" } })).rejects.toThrow(/changed after you reviewed/);
    await copy(ctx, { copy_of: { task_id: "agent_tasks_check" } });
    expect(tables.agent_tasks[1].cc_account).toBeUndefined();
    const mine = await seed([scheduled({ cc_account: "work" })]);
    await expect(copy(mine.ctx, { copy_of: { task_id: "agent_tasks_check", cc_account: "work" }, agent_type: "codex" })).rejects.toThrow(/codex runs take no Claude account/);
  });
});

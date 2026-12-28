// What a teammate who may see a trigger reads of its pin: that there is one, never the account or profile it names.
// One test per way a trigger or its history leaves the backend.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { PIN_NEVER_FALLS_BACK, runSummaryForOthers } from "@codecast/shared/contracts/triggerAgent";
import { projectAction } from "./syncLog";
import { T0, TOKEN, pinWorld, taskOf } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const MATE_TOKEN = "n".repeat(64);
const NAMES = ["work-account", "claude-go"];
const leaks = (value: unknown) => NAMES.filter((n) => JSON.stringify(value ?? null).includes(n));
const FAILED = `Failed: no saved account named "work-account" on this machine (saved: work-account, home). ${PIN_NEVER_FALLS_BACK}`;

/** A pinned trigger and a session in a team, read by its owner and by a teammate who holds the team's grant. */
async function world() {
  const w = await pinWorld([{ session_id: "home" }]);
  const { id, project } = await w.t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "T", created_at: 1, invite_code: "x" } as any);
    for (const u of [w.ids.user, w.ids.mate]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
    await ctx.db.insert("api_tokens", { user_id: w.ids.mate, token_hash: await hashToken(MATE_TOKEN), name: "cli", created_at: T0, last_used_at: T0 });
    await ctx.db.patch(w.ids.convs[0], { team_id: team, is_private: false, team_visibility: "full" });
    const project = await ctx.db.insert("projects", { user_id: w.ids.user, team_id: team, workspace: `team:${team}`, title: "P", status: "active", created_at: 1, updated_at: 1 } as any);
    const id = await ctx.db.insert("agent_tasks", taskOf(w.ids.user, {
      cc_account: "work-account", short_id: "tr-9", created_by_conversation_id: w.ids.convs[0], originating_conversation_id: undefined, project_id: project, project_spawn: true,
      last_run_failed: true, last_run_summary: FAILED, share_token: "sharetoken1",
    }));
    return { id, project };
  });
  return { w, id, project };
}

describe("a teammate reads no account or profile name of a trigger", () => {
  test("listTasks by ref and by project, and listRevisions, hide them and the owner's own reads keep them", async () => {
    const { w, id, project } = await world();
    const byRef: any[] = await w.t.query(api.agentTasks.listTasks, { api_token: MATE_TOKEN, refs: [String(id)] });
    expect(byRef).toHaveLength(1);
    expect(leaks(byRef)).toEqual([]);
    expect(byRef[0].pinned).toBe(true);
    const byProject: any[] = await w.t.query(api.agentTasks.listTasks, { api_token: MATE_TOKEN, project_id: project });
    expect(byProject).toHaveLength(1);
    expect(leaks(byProject)).toEqual([]);
    // The owner's reads: the default list and the refs list.
    const own: any[] = await w.t.query(api.agentTasks.listTasks, { api_token: TOKEN });
    expect(own[0].cc_account).toBe("work-account");
    expect(((await w.t.query(api.agentTasks.listTasks, { api_token: TOKEN, refs: [String(id)] })) as any[])[0].cc_account).toBe("work-account");
  });

  test("listTasks by the session a trigger is anchored on", async () => {
    const { w, id } = await world();
    await w.t.run((ctx: any) => ctx.db.patch(id, { originating_conversation_id: w.ids.convs[0], project_id: undefined, project_spawn: undefined }));
    const rows: any[] = await w.t.query(api.agentTasks.listTasks, { api_token: MATE_TOKEN, originating_conversation_id: String(w.ids.convs[0]) });
    expect(rows).toHaveLength(1);
    expect(leaks(rows)).toEqual([]);
  });

  test("the history of a trigger, every snapshot of it: one pin taken off and one still set", async () => {
    const { w, id } = await world();
    await w.t.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: id, cc_account: "" });
    await w.t.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: id, claude_profile: "claude-go" });
    const cli: any = await w.t.query(api.agentTasks.listRevisions, { api_token: MATE_TOKEN, task_id: id });
    expect(cli.revisions.length).toBeGreaterThan(0);
    expect(leaks(cli)).toEqual([]);
    const web: any = await w.asMate.query(api.agentTasks.webListRevisions, { task_id: id });
    expect(web.revisions.length).toBeGreaterThan(0);
    expect(leaks(web)).toEqual([]);
    const own: any = await w.t.query(api.agentTasks.listRevisions, { api_token: TOKEN, task_id: id });
    expect(JSON.stringify(own)).toContain("work-account");
    expect(JSON.stringify(own)).toContain("claude-go");
  });

  test("the conversation's trigger list, one and many", async () => {
    const { w } = await world();
    const one: any[] = await w.asMate.query(api.agentTasks.webListForConversation, { conversation_id: w.ids.convs[0] });
    expect(one).toHaveLength(1);
    expect(leaks(one)).toEqual([]);
    const many: any[] = await w.asMate.query(api.agentTasks.webListForConversations, { conversation_ids: [w.ids.convs[0]] });
    expect(many).toHaveLength(1);
    expect(leaks(many)).toEqual([]);
    expect(JSON.stringify(await w.as.query(api.agentTasks.webListForConversation, { conversation_id: w.ids.convs[0] }))).toContain("work-account");
  });

  test("a run that failed on the pin says so without the account's name or the accounts saved beside it", async () => {
    const { w, id } = await world();
    const mate: any = await w.asMate.query(api.agentTasks.webGet, { id });
    expect(mate.last_run_failed).toBe(true);
    expect(mate.last_run_summary).toContain("pinned to was not available");
    expect(leaks(mate)).toEqual([]);
    expect(JSON.stringify(mate)).not.toContain("home");
    const own: any = await w.as.query(api.agentTasks.webGet, { id });
    expect(own.last_run_summary).toBe(FAILED);
    // A summary of anything else is the same for everyone, and a link's reader gets the same words as a teammate.
    expect(runSummaryForOthers("Failed: tmux is not installed", { cc_account: "work-account" })).toBe("Failed: tmux is not installed");
    const shared: any = await w.t.query(api.publicShare.getSharedTrigger, { share_token: "sharetoken1" });
    expect(shared.last_run_summary).toContain("pinned to was not available");
    expect(leaks(shared)).toEqual([]);
  });

  test("the run's conversation drops the account name for a teammate and keeps it for its owner", async () => {
    const { w } = await world();
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.convs[0], { cc_account: "work-account", cc_pin_fixed: true }));
    const mate: any = await w.asMate.query(api.conversations.getConversation, { conversation_id: w.ids.convs[0] } as any);
    expect(leaks(mate)).toEqual([]);
    const own: any = await w.as.query(api.conversations.getConversation, { conversation_id: w.ids.convs[0] } as any);
    expect(own?.cc_account).toBe("work-account");
  });
});

describe("the inbox rows of a session another person runs", () => {
  test("a teammate who owns the session reads no Claude or Codex account on its row, and the runner reads both", async () => {
    const { w } = await world();
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.ids.convs[0], { cc_account: "work-account", cc_pin_fixed: true, codex_account: "work-account" });
      await ctx.db.insert("session_owners", { conversation_id: w.ids.convs[0], user_id: w.ids.mate, added_by: w.ids.user, added_at: Date.now() });
    });
    const mate: any = await w.asMate.query(api.conversations.getInboxSessionsByIds, { ids: [String(w.ids.convs[0])] });
    expect(mate.sessions).toHaveLength(1);
    expect([mate.sessions[0].cc_account, mate.sessions[0].codex_account]).toEqual([null, null]);
    const own: any = await w.as.query(api.conversations.getInboxSessionsByIds, { ids: [String(w.ids.convs[0])] });
    expect([own.sessions[0].cc_account, own.sessions[0].codex_account]).toEqual(["work-account", "work-account"]);
  });
});

describe("a co-owner of a pinned run's session", () => {
  const coOwner = async (pin: Record<string, unknown>) => {
    const { w } = await world();
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.ids.convs[0], { cc_account: "work-account", claude_profile: "claude-go", ...pin });
      await ctx.db.insert("session_owners", { conversation_id: w.ids.convs[0], user_id: w.ids.mate, added_by: w.ids.user, added_at: Date.now() });
    });
    return w;
  };
  const reads = (w: any, as: "as" | "asMate") => [
    w[as].query(api.conversations.getConversation, { conversation_id: w.ids.convs[0] } as any),
    w[as].query(api.conversations.getConversationWithMeta, { conversation_id: w.ids.convs[0] } as any),
    w[as].query(api.conversations.getConversationPublic, { conversation_id: w.ids.convs[0] } as any).then((r: any) => r.conversation),
  ];

  for (const [held, pin] of [["held by the trigger", { cc_pin_fixed: true }], ["moved off the pin by a person", { cc_pin_fixed: false }]] as const) {
    test(`reads neither the account nor the profile of a pin ${held}, through every read of the conversation, and its owner reads both`, async () => {
      const w = await coOwner(pin);
      for (const read of await Promise.all(reads(w, "asMate"))) {
        expect(read).not.toBeNull();
        expect(leaks(read)).toEqual([]);
      }
      for (const read of await Promise.all(reads(w, "as"))) expect(leaks(read)).toEqual(NAMES);
    });
  }

  test("reads a session nobody pinned as it was: the account and the profile of a person's own session are as on main", async () => {
    const w = await coOwner({});
    const [one] = await Promise.all(reads(w, "asMate"));
    expect(one.cc_account).toBe("work-account");
  });

  test("a teammate with the team's grant, who owns nothing, reads no account of a pin a person moved, and the daemon read gives none either", async () => {
    const { w } = await world();
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.convs[0], { cc_account: "work-account", cc_pin_fixed: false }));
    const mate: any = await w.asMate.query(api.conversations.getConversation, { conversation_id: w.ids.convs[0] } as any);
    expect(mate).not.toBeNull();
    expect(leaks(mate)).toEqual([]);
    const info: any = await w.t.query(api.conversations.getProjectInfo, { conversation_id: w.ids.convs[0], api_token: MATE_TOKEN });
    expect(info.cc_account).toBeNull();
  });

  test("the sync log hides the account from a teammate once a person has moved the pin too", () => {
    const row = { position: 1, entity_type: "conversations", entity_id: "c1", op: "upsert", access_owner: "owner", access_grants: ["team:t1"], patch: { title: "x", cc_account: "spare", cc_pin_fixed: false } } as any;
    expect(projectAction(row, { userId: "mate", heldKeys: new Set(["user:mate", "team:t1"]) }, true, {}).patch).toEqual({ title: "x", cc_pin_fixed: false });
  });
});

describe("the raw reads a pinned run's conversation has", () => {
  test("getProjectInfo gives a teammate no account for a fixed pin, and the owner gets it", async () => {
    const { w } = await world();
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.convs[0], { cc_account: "work-account", cc_pin_fixed: true }));
    const mate: any = await w.t.query(api.conversations.getProjectInfo, { conversation_id: w.ids.convs[0], api_token: MATE_TOKEN });
    expect(mate).not.toBeNull();
    expect(mate.cc_account).toBeNull();
    expect(((await w.t.query(api.conversations.getProjectInfo, { conversation_id: w.ids.convs[0], api_token: TOKEN })) as any).cc_account).toBe("work-account");
  });

  test("the sync log's cargo for a pinned run carries the account to its owner only", () => {
    const row = { position: 1, entity_type: "conversations", entity_id: "c1", op: "upsert", access_owner: "owner", access_grants: ["team:t1"], patch: { title: "x", cc_account: "work-account", cc_pin_fixed: true } } as any;
    const mate = { userId: "mate", heldKeys: new Set(["user:mate", "team:t1"]) };
    const mine = { userId: "owner", heldKeys: new Set(["user:owner"]) };
    expect(projectAction(row, mate, true, {}).patch).toEqual({ title: "x", cc_pin_fixed: true });
    expect(projectAction(row, mine).patch).toMatchObject({ cc_account: "work-account" });
    // A conversation nobody pinned is shown as before.
    expect(projectAction({ ...row, patch: { title: "x", cc_account: "fleet" } }, mate, true, {}).patch).toEqual({ title: "x", cc_account: "fleet" });
  });
});

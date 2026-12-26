// A trigger run's pin holds through a restart (project, agent, reconfigure, handoff): enqueueStartSession is the one
// place a conversation starts again, and it starts a fixed run on its own account or profile, required, or refuses.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { enqueueStartSession } from "./lib/startQueue";
import { fixedParked, pinWorld } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

describe("a restart of a pinned trigger run", () => {
  test("switching the folder starts it on the pinned account, required, and leaves the row alone", async () => {
    const w = await pinWorld([{ session_id: "run", cc_account: "work", cc_pin_fixed: true }]);
    await w.as.mutation(api.conversations.switchSessionProject, { conversation_id: w.ids.convs[0], project_path: "/other" });
    const starts = await w.starts();
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ cc_account: "work", cc_account_required: true, cc_pin_fixed: true });
    expect(starts[0].cc_account_auto).toBeUndefined();
    const row = await w.row(w.ids.convs[0]);
    expect({ a: row.cc_account, auto: row.cc_account_auto, fixed: row.cc_pin_fixed }).toEqual({ a: "work", auto: undefined, fixed: true });
  });

  test("a profile pin goes with the restart, and a machine that lost the profile refuses it", async () => {
    const claude_profiles = { hash: "h", collected_at: 1, can_launch: true, profiles: [{ id: "claude-go", models: [] }], live_profile: true };
    const w = await pinWorld([{ session_id: "run", claude_profile: "claude-go", cc_pin_fixed: true }], { device: { claude_profiles } });
    await w.as.mutation(api.conversations.switchSessionProject, { conversation_id: w.ids.convs[0], project_path: "/other" });
    expect(await w.starts()).toMatchObject([{ claude_profile: "claude-go", cc_pin_fixed: true }]); // the daemon words a refusal without the profile id
    const gone = await pinWorld([{ session_id: "run", claude_profile: "claude-go", cc_pin_fixed: true }], { device: { claude_profiles: { ...claude_profiles, profiles: [] } } });
    await gone.as.mutation(api.conversations.switchSessionProject, { conversation_id: gone.ids.convs[0], project_path: "/other" }).catch(() => {});
    expect(await gone.starts()).toEqual([]);
    // The refusal is written on the run, which whoever may open it reads: it names no profile. A person's own profile session still does.
    expect((await gone.row(gone.ids.convs[0])).session_error).toMatch(/profile this trigger is pinned to/);
    expect((await gone.row(gone.ids.convs[0])).session_error).not.toContain("claude-go");
    const own = await pinWorld([{ session_id: "own", claude_profile: "claude-go" }], { device: { claude_profiles: { ...claude_profiles, profiles: [] } } });
    await own.as.mutation(api.conversations.switchSessionProject, { conversation_id: own.ids.convs[0], project_path: "/other" }).catch(() => {});
    expect((await own.row(own.ids.convs[0])).session_error ?? "").toContain("claude-go");
  });

  test("a blank run restarted by reconfigure starts on the pinned account", async () => {
    const w = await pinWorld([{ session_id: "run", cc_account: "work", cc_pin_fixed: true, message_count: 0 }]);
    await w.as.mutation(api.conversations.reconfigureSession, { conversation_id: w.ids.convs[0], project_path: "/other" });
    const starts = await w.starts();
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ cc_account: "work", cc_account_required: true, cc_pin_fixed: true });
    expect((await w.row(w.ids.convs[0])).cc_account).toBe("work");
  });

  test("a plain restart of an unpinned row still takes the machine's login, as before", async () => {
    const w = await pinWorld([{ session_id: "free", message_count: 0 }]);
    await w.as.mutation(api.conversations.reconfigureSession, { conversation_id: w.ids.convs[0], project_path: "/other" });
    const starts = await w.starts();
    expect(starts[0].cc_account_required).toBeUndefined();
    expect(starts[0].cc_account).toBe("fleet");
  });

  test("an agent that cannot hold the pin is refused, with the reason", async () => {
    const w = await pinWorld([{ session_id: "run", cc_account: "work", cc_pin_fixed: true, message_count: 0 }, { session_id: "used", claude_profile: "claude-go", cc_pin_fixed: true }]);
    await expect(w.as.mutation(api.conversations.reconfigureSession, { conversation_id: w.ids.convs[0], agent_type: "codex" })).rejects.toThrow(/pinned to the account or profile its trigger names/);
    await expect(w.as.mutation(api.conversations.switchSessionAgent, { conversation_id: w.ids.convs[1], agent_type: "codex" })).rejects.toThrow(/pinned to the account or profile its trigger names/);
    expect((await w.cmds()).length).toBe(0);
    expect((await w.row(w.ids.convs[0])).agent_type).toBe("claude_code");
    // The error is read by whoever may see the session: it names neither the account nor the profile.
    for (const [mutation, args] of [[api.conversations.reconfigureSession, { conversation_id: w.ids.convs[0] }], [api.conversations.switchSessionAgent, { conversation_id: w.ids.convs[1] }]] as const) {
      const err = await w.as.mutation(mutation as any, { ...args, agent_type: "codex" }).catch((e: Error) => e.message);
      expect(err).not.toMatch(/work|claude-go/);
    }
  });

  test("a context recovery restart keeps the pin", async () => {
    const parkedAt = Date.now() - 60_000;
    const w = await pinWorld([{ ...fixedParked, cc_account_auto: true, pending_api_error_kind: "context", pending_api_error_at: parkedAt, context_recovered_at: Date.now() - 60_000, context_recovery_mode: "rebuild" }]);
    await w.t.mutation(internal.handoff.applyContextRecovery, { conversation_id: w.ids.convs[0], prompt: "recover", mode: "brief", parked_at: parkedAt });
    const starts = await w.starts();
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ cc_account: "work", cc_account_required: true, cc_pin_fixed: true });
    expect(starts[0].cc_account_auto).toBeUndefined();
  });
});

// The mutations that restart a session refuse an agent that cannot hold the pin before they queue anything, so the
// queue's own refusal is for every other producer of a start (a handoff, a recovery, a task assign).
describe("the start queue", () => {
  const start = (w: any, agentType: string, conversationId: any) =>
    w.t.run((ctx: any) => enqueueStartSession(ctx, w.ids.user, { conversationId, agentType, projectPath: "/r" } as any));

  test("refuses a run held to its trigger's pin on an agent that cannot take it, and says why on the run", async () => {
    const w = await pinWorld([{ session_id: "run", cc_account: "work", cc_pin_fixed: true }, { session_id: "free", cc_account: "work" }]);
    expect(await start(w, "codex", w.ids.convs[0])).toBeNull();
    expect(await w.cmds()).toEqual([]);
    expect((await w.row(w.ids.convs[0])).session_error).toMatch(/pinned to the account or profile its trigger names/);
    expect((await w.row(w.ids.convs[0])).session_error).not.toContain("work");
    // A pin a person chose is not held that way, and claude takes the held one.
    expect(await start(w, "codex", w.ids.convs[1])).not.toBeNull();
    expect(await start(w, "claude", w.ids.convs[0])).not.toBeNull();
    expect((await w.starts()).find((s: any) => s.cc_account === "work" && s.cc_account_required)).toBeTruthy();
  });
});

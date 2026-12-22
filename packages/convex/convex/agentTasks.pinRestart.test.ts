// A trigger run's pin holds through a restart (project, agent, reconfigure, handoff): enqueueStartSession is the one
// place a conversation starts again, and it starts a fixed run on its own account or profile, required, or refuses.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { fixedParked, pinWorld } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

describe("a restart of a pinned trigger run", () => {
  test("switching the folder starts it on the pinned account, required, and leaves the row alone", async () => {
    const w = await pinWorld([{ session_id: "run", cc_account: "work", cc_pin_fixed: true }]);
    await w.as.mutation(api.conversations.switchSessionProject, { conversation_id: w.ids.convs[0], project_path: "/other" });
    const starts = await w.starts();
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ cc_account: "work", cc_account_required: true });
    expect(starts[0].cc_account_auto).toBeUndefined();
    const row = await w.row(w.ids.convs[0]);
    expect({ a: row.cc_account, auto: row.cc_account_auto, fixed: row.cc_pin_fixed }).toEqual({ a: "work", auto: undefined, fixed: true });
  });

  test("a profile pin goes with the restart, and a machine that lost the profile refuses it", async () => {
    const claude_profiles = { hash: "h", collected_at: 1, can_launch: true, profiles: [{ id: "claude-go", models: [] }], live_profile: true };
    const w = await pinWorld([{ session_id: "run", claude_profile: "claude-go", cc_pin_fixed: true }], { device: { claude_profiles } });
    await w.as.mutation(api.conversations.switchSessionProject, { conversation_id: w.ids.convs[0], project_path: "/other" });
    expect(await w.starts()).toMatchObject([{ claude_profile: "claude-go" }]);
    const gone = await pinWorld([{ session_id: "run", claude_profile: "claude-go", cc_pin_fixed: true }], { device: { claude_profiles: { ...claude_profiles, profiles: [] } } });
    await gone.as.mutation(api.conversations.switchSessionProject, { conversation_id: gone.ids.convs[0], project_path: "/other" }).catch(() => {});
    expect(await gone.starts()).toEqual([]);
  });

  test("a blank run restarted by reconfigure starts on the pinned account", async () => {
    const w = await pinWorld([{ session_id: "run", cc_account: "work", cc_pin_fixed: true, message_count: 0 }]);
    await w.as.mutation(api.conversations.reconfigureSession, { conversation_id: w.ids.convs[0], project_path: "/other" });
    const starts = await w.starts();
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ cc_account: "work", cc_account_required: true });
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
    await expect(w.as.mutation(api.conversations.reconfigureSession, { conversation_id: w.ids.convs[0], agent_type: "codex" })).rejects.toThrow(/pinned to its trigger's account work/);
    await expect(w.as.mutation(api.conversations.switchSessionAgent, { conversation_id: w.ids.convs[1], agent_type: "codex" })).rejects.toThrow(/pinned to its trigger's profile claude-go/);
    expect((await w.cmds()).length).toBe(0);
    expect((await w.row(w.ids.convs[0])).agent_type).toBe("claude_code");
  });

  test("a context recovery restart keeps the pin", async () => {
    const parkedAt = Date.now() - 60_000;
    const w = await pinWorld([{ ...fixedParked, cc_account_auto: true, pending_api_error_kind: "context", pending_api_error_at: parkedAt, context_recovered_at: Date.now() - 60_000, context_recovery_mode: "rebuild" }]);
    await w.t.mutation(internal.handoff.applyContextRecovery, { conversation_id: w.ids.convs[0], prompt: "recover", mode: "brief", parked_at: parkedAt });
    const starts = await w.starts();
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ cc_account: "work", cc_account_required: true });
    expect(starts[0].cc_account_auto).toBeUndefined();
  });
});

// A person moves a trigger's parked run to another account or profile, then it resumes. The conversation's own
// `cc_pin_fixed` says whose pin it holds: true is the trigger's, false is a person's move, undefined never had one.
// The run resumes on what its own conversation holds, and the owner's later edit of the trigger still wins.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { runPinsOf } from "./lib/agentTaskRows";
import { TOKEN, atLimit, fixedParked, pinWorld, taskOf } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const PARKED = "11111111-2222-3333-4444-555555555555";
const run = { ...fixedParked, session_id: PARKED };
const claim = (w: any, id: any) => w.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: id, daemon_id: "d1", run_pins: true });
const parkedTask = (w: any, extra: Record<string, unknown> = {}) =>
  w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { parked_run_session_uuid: PARKED, cc_account: "work", ...extra })));
// The restart a person's move queued has long run: while it is on its way the trigger waits for it (lib/roleRouteUp.ts parkedRunLook).
const commandsRan = (w: any) => w.t.run(async (ctx: any) => { for (const c of await ctx.db.query("daemon_commands").collect()) await ctx.db.patch(c._id, { executed_at: Date.now() - 20 * 60_000 }); });
const profiles = { hash: "h", collected_at: 1, can_launch: true, profiles: [{ id: "claude-go", models: [] }, { id: "claude-two", models: [] }], live_profile: true };

describe("a parked run a person moved with the account switch", () => {
  test("is kept and resumes on the account its conversation now holds, not the trigger's and not the fleet login", async () => {
    const w = await pinWorld([run]);
    await w.as.mutation(api.accountSwitch.requestAccountSwitch, { profile: "spare", conversation_ids: [w.ids.convs[0]] });
    const moved = await w.row(w.ids.convs[0]);
    expect(moved).toMatchObject({ cc_pin_fixed: false, cc_account: "spare" });
    await commandsRan(w);
    const claimed = await claim(w, await parkedTask(w));
    expect(claimed).toMatchObject({ parked_run_session_uuid: PARKED, cc_account: "spare" });
  });

  test("moving it to the account it is already on releases it just the same", async () => {
    const w = await pinWorld([run]);
    await w.as.mutation(api.accountSwitch.requestAccountSwitch, { profile: "work", conversation_ids: [w.ids.convs[0]] });
    const moved = await w.row(w.ids.convs[0]);
    expect(moved.cc_pin_fixed).toBe(false);
    await commandsRan(w);
    const claimed = await claim(w, await parkedTask(w));
    expect(claimed).toMatchObject({ parked_run_session_uuid: PARKED, cc_account: moved.cc_account });
  });

  test("a machine that switches the fleet does not release it: the pin stays true and the account stays the trigger's", async () => {
    const w = await pinWorld([run]);
    await w.t.mutation(api.accountSwitch.continueAllBlocked, { api_token: TOKEN });
    expect(await w.row(w.ids.convs[0])).toMatchObject({ cc_pin_fixed: true, cc_account: "work" });
    expect(await claim(w, await parkedTask(w))).toMatchObject({ parked_run_session_uuid: PARKED, cc_account: "work" });
  });

  test("the owner's edit of the trigger after the move still wins: the parked session is dropped and the run starts fresh", async () => {
    const w = await pinWorld([run]);
    await w.as.mutation(api.accountSwitch.requestAccountSwitch, { profile: "spare", conversation_ids: [w.ids.convs[0]] });
    const id = await parkedTask(w);
    await w.t.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: id, cc_account: "fleet" });
    const claimed = await claim(w, id);
    expect(claimed.parked_run_session_uuid).toBeUndefined();
    expect(claimed.cc_account).toBe("fleet");
  });

  test("a moved run is not pinned again by a stamp of its conversation, which only a run that never held a pin takes", () => {
    const task = { cc_account: "work", claude_profile: undefined, originating_conversation_id: undefined };
    expect(runPinsOf(task, { cc_account: "spare", claude_profile: undefined, cc_pin_fixed: false, cc_account_auto: true })).toEqual({});
    expect(runPinsOf(task, { cc_account: undefined, claude_profile: undefined, cc_pin_fixed: undefined, cc_account_auto: undefined })).toMatchObject({ cc_account: "work", cc_pin_fixed: true });
  });
});

describe("a parked run a person moved to another provider profile", () => {
  const pinned = { session_id: PARKED, claude_profile: "claude-go", cc_pin_fixed: true, message_count: 0, ...atLimit };

  test("is kept and resumes on the profile its conversation now holds", async () => {
    const w = await pinWorld([pinned], { device: { claude_profiles: profiles } });
    await w.as.mutation(api.conversations.reconfigureSession, { conversation_id: w.ids.convs[0], claude_profile: "claude-two" });
    expect(await w.row(w.ids.convs[0])).toMatchObject({ cc_pin_fixed: false, claude_profile: "claude-two" });
    await commandsRan(w);
    const claimed = await claim(w, await parkedTask(w, { cc_account: undefined, claude_profile: "claude-go" }));
    expect(claimed).toMatchObject({ parked_run_session_uuid: PARKED, claude_profile: "claude-two" });
  });

  test("picking the profile it already holds moves nothing, and the pin stays the trigger's", async () => {
    const w = await pinWorld([pinned], { device: { claude_profiles: profiles } });
    await w.as.mutation(api.conversations.reconfigureSession, { conversation_id: w.ids.convs[0], claude_profile: "claude-go" });
    expect((await w.row(w.ids.convs[0])).cc_pin_fixed).toBe(true);
  });

  test("a restart that moves nothing a person chose (the folder) leaves the pin the trigger's", async () => {
    const w = await pinWorld([pinned], { device: { claude_profiles: profiles } });
    await w.as.mutation(api.conversations.reconfigureSession, { conversation_id: w.ids.convs[0], project_path: "/other" });
    expect((await w.row(w.ids.convs[0])).cc_pin_fixed).toBe(true);
  });
});

describe("a parked run that never had a pin", () => {
  test("the trigger's own pin is not applied to it, and it is dropped as before when the trigger holds one now", async () => {
    const w = await pinWorld([{ session_id: PARKED, ...atLimit }]);
    const claimed = await claim(w, await parkedTask(w, { cc_account: "added-later" }));
    expect(claimed.parked_run_session_uuid).toBeUndefined();
  });
});

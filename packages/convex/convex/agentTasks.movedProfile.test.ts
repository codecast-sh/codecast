// A trigger's run is held to an account or to a provider profile, never both: the daemon refuses a claim that carries
// both ("pins both an account and a profile") and a one-time trigger fails after its retries. A person moving a parked
// run must therefore never leave its conversation with both, whichever way they move it.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { TOKEN, fixedParked, pinWorld, taskOf } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const PARKED = "11111111-2222-3333-4444-555555555555";
const profiles = { hash: "h", collected_at: 1, can_launch: true, profiles: [{ id: "claude-go", models: [] }, { id: "claude-two", models: [] }], live_profile: true };
const claim = (w: any, id: any) => w.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: id, daemon_id: "d1", run_pins: true });
const parkedTask = (w: any, extra: Record<string, unknown>) =>
  w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { parked_run_session_uuid: PARKED, ...extra })));
const parkedOnProfile = { ...fixedParked, session_id: PARKED, cc_account: undefined, claude_profile: "claude-go" };

// What the daemon does with a claim, and what a trigger does with its refusal: three rounds, then it fails for good.
async function runRounds(w: any, id: any) {
  const claims: any[] = [];
  for (let round = 0; round < 4; round++) {
    const claimed = await claim(w, id);
    if (!claimed) break;
    claims.push(claimed);
    if (!(claimed.cc_account && claimed.claude_profile)) break;
    await w.t.mutation(api.agentTasks.failTaskRun, { api_token: TOKEN, task_id: id, daemon_id: "d1", error: "This trigger pins both an account and a profile" });
    await w.t.run((ctx: any) => ctx.db.patch(id, { status: "scheduled", run_at: 1 }));
  }
  return claims;
}

describe("a person asks for another account for a parked run on a provider profile", () => {
  test("is refused in plain words and moves nothing, so the run is not left to resume on the old profile", async () => {
    const w = await pinWorld([parkedOnProfile], { device: { claude_profiles: profiles } });
    await expect(w.as.mutation(api.accountSwitch.requestAccountSwitch, { profile: "spare", conversation_ids: [w.ids.convs[0]] })).rejects.toThrow("can't move to another account");
    expect(await w.row(w.ids.convs[0])).toMatchObject({ cc_pin_fixed: true, claude_profile: "claude-go" });
    expect((await w.row(w.ids.convs[0])).cc_account).toBeUndefined();
    expect(await w.cmds()).toEqual([]);
  });

  // The web's blocked banner names its ticked sessions, whatever each runs on: one on a profile must not stop the rest.
  test("beside sessions that can move it stops nothing: all restart, it keeps its profile and its pin, and it is counted apart", async () => {
    const free = (session_id: string) => ({ ...fixedParked, session_id, cc_account: "fleet", cc_account_auto: true, cc_pin_fixed: undefined });
    const w = await pinWorld([free("one"), parkedOnProfile, free("two")], { device: { claude_profiles: profiles } });
    const res: any = await w.as.mutation(api.accountSwitch.requestAccountSwitch, { profile: "spare", conversation_ids: w.ids.convs });
    expect(res).toMatchObject({ conversations: 3, restarted: 3, on_profile: 1, unreachable: 0 });
    expect(new Set((await w.cmds()).flatMap((c: any) => JSON.parse(c.args).conversation_ids))).toEqual(new Set(w.ids.convs));
    expect([(await w.row(w.ids.convs[0])).cc_account, (await w.row(w.ids.convs[2])).cc_account]).toEqual(["spare", "spare"]);
    expect(await w.row(w.ids.convs[1])).toMatchObject({ claude_profile: "claude-go", cc_pin_fixed: true });
    expect((await w.row(w.ids.convs[1])).cc_account).toBeUndefined();
  });

  test("continuing it on its own profile is not a switch, so nothing refuses it and nothing is counted as left on a profile", async () => {
    const w = await pinWorld([{ ...parkedOnProfile, cc_pin_fixed: undefined }], { device: { claude_profiles: profiles } });
    expect(await w.as.mutation(api.accountSwitch.requestAccountSwitch, { conversation_ids: [w.ids.convs[0]] })).toMatchObject({ conversations: 1, on_profile: 0 });
  });

  test("and a fleet-wide switch that restarts it never writes an account beside the profile", async () => {
    const w = await pinWorld([{ ...parkedOnProfile, cc_pin_fixed: undefined }], { device: { claude_profiles: profiles } });
    await w.as.mutation(api.accountSwitch.requestAccountSwitch, { profile: "spare" });
    expect(await w.row(w.ids.convs[0])).toMatchObject({ claude_profile: "claude-go" });
    expect((await w.row(w.ids.convs[0])).cc_account).toBeUndefined();
  });
});

describe("a person moves a run held to an account onto a provider profile", () => {
  test("the profile wins: the claim carries the profile alone, and no round of the trigger fails", async () => {
    const w = await pinWorld([{ ...fixedParked, session_id: PARKED, message_count: 0 }], { device: { claude_profiles: profiles } });
    await w.as.mutation(api.conversations.reconfigureSession, { conversation_id: w.ids.convs[0], claude_profile: "claude-two" });
    expect(await w.row(w.ids.convs[0])).toMatchObject({ cc_pin_fixed: false, claude_profile: "claude-two", cc_account: "work" });
    const id = await parkedTask(w, { cc_account: "work" });
    const claims = await runRounds(w, id);
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({ parked_run_session_uuid: PARKED, claude_profile: "claude-two" });
    expect(claims[0].cc_account).toBeUndefined();
    expect((await w.t.run((ctx: any) => ctx.db.get(id))).status).not.toBe("failed");
  });
});

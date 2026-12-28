// A trigger's pinned run (cc_pin_fixed) under the account paths: a fleet-wide switch, continue, auto-switch and limit
// probe leave it alone and count it apart. One person acting on that one run moves it (switch) or continues it on its
// own account, and that is their choice, not a fallback.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { H, T0, TOKEN, fixedParked, pinWorld, profile } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const pick = (r: any) => ({ account: r?.cc_account, auto: r?.cc_account_auto, fixed: r?.cc_pin_fixed });
const switches = async (w: Awaited<ReturnType<typeof pinWorld>>) => (await w.cmds()).filter((c: any) => c.command === "switch_account").map((c: any) => JSON.parse(c.args));

describe("a fleet-wide switch or continue", () => {
  test("counts a pinned run apart: the dry run and the real run agree, and nothing is thrown", async () => {
    const w = await pinWorld([fixedParked]);
    const dry: any = await w.as.mutation(api.accountSwitch.requestAccountSwitch, { profile: "spare", dry_run: true });
    expect(dry).toMatchObject({ conversations: 0, left_pinned: 1, total_blocked: 0 });
    const real: any = await w.as.mutation(api.accountSwitch.requestAccountSwitch, { profile: "spare" });
    expect(real.left_pinned).toBe(1);
    expect(real.conversations).toBe(0);
    expect((await switches(w)).flatMap((a: any) => a.conversation_ids)).toEqual([]);
    expect(pick(await w.row(w.ids.convs[0]))).toEqual({ account: "work", auto: false, fixed: true });
  });

  test("a switch beside free runs moves those and says how many it left", async () => {
    const free = { session_id: "free", cc_account: "fleet", cc_account_auto: true, pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: T0 - 60_000 };
    const w = await pinWorld([fixedParked, free]);
    const real: any = await w.as.mutation(api.accountSwitch.requestAccountSwitch, { profile: "spare" });
    expect(real).toMatchObject({ conversations: 1, left_pinned: 1 });
    expect((await switches(w)).flatMap((a: any) => a.conversation_ids)).toEqual([w.ids.convs[1]]);
  });

  test("the banner names what it lists and still leaves a pinned run, in one request or in one for each account", async () => {
    const free = { session_id: "free", cc_account: "fleet", cc_account_auto: true, pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: T0 - 60_000 };
    for (const scoped of [false, true]) {
      const w = await pinWorld([fixedParked, free]);
      const [pinned, other] = w.ids.convs;
      const res: any = await w.as.mutation(api.accountSwitch.requestAccountSwitch, {
        profile: "spare", continue_client_ids: { [pinned]: "a", [other]: "b" }, ...(scoped ? { conversation_ids: [pinned, other], leave_pinned: true } : {}),
      });
      expect(res).toMatchObject({ conversations: 1, left_pinned: 1, left_pinned_ids: [pinned] });
      expect((await switches(w)).flatMap((a: any) => a.conversation_ids)).toEqual([other]);
      expect(pick(await w.row(pinned))).toEqual({ account: "work", auto: false, fixed: true });
    }
  });

  test("a banner press that lists only pinned runs moves nothing, swaps no account and names them", async () => {
    const w = await pinWorld([fixedParked]);
    const res: any = await w.as.mutation(api.accountSwitch.requestAccountSwitch, { profile: "spare", conversation_ids: [w.ids.convs[0]], leave_pinned: true });
    expect(res).toMatchObject({ devices: 0, conversations: 0, left_pinned: 1, left_pinned_ids: [w.ids.convs[0]] });
    expect(await switches(w)).toEqual([]);
  });

  test("continue-all leaves a pinned run and counts it", async () => {
    const w = await pinWorld([fixedParked]);
    expect(await w.t.mutation(api.accountSwitch.continueAllBlocked, { api_token: TOKEN, dry_run: true })).toMatchObject({ would_continue: 0, left_pinned: 1 });
    expect(await w.t.mutation(api.accountSwitch.continueAllBlocked, { api_token: TOKEN })).toMatchObject({ continued: 0, left_pinned: 1 });
    expect((await w.cmds()).length).toBe(0);
  });
});

describe("a person acting on that one run", () => {
  test("switching it moves it and clears the pin", async () => {
    const w = await pinWorld([fixedParked]);
    const res: any = await w.as.mutation(api.accountSwitch.requestAccountSwitch, { profile: "spare", conversation_ids: [w.ids.convs[0]] });
    expect(res.conversations).toBe(1);
    expect((await switches(w)).flatMap((a: any) => a.conversation_ids)).toEqual([w.ids.convs[0]]);
    expect((await w.row(w.ids.convs[0])).cc_pin_fixed).toBe(false);
  });

  test("continuing it sends on the same account, with no restart", async () => {
    const w = await pinWorld([fixedParked]);
    const res: any = await w.as.mutation(api.accountSwitch.requestAccountSwitch, { conversation_ids: [w.ids.convs[0]] });
    expect(res.messaged).toBe(1);
    expect(res.unreachable).toBe(0);
    expect(await switches(w)).toEqual([]);
    const msgs = await w.t.run((ctx: any) => ctx.db.query("pending_messages").collect());
    expect(msgs.map((m: any) => m.content)).toEqual(["continue"]);
    expect(pick(await w.row(w.ids.convs[0]))).toEqual({ account: "work", auto: false, fixed: true });
  });
});

describe("the automatic account loop", () => {
  test("a pinned park alone makes no decision, spends no attempt and moves nothing", async () => {
    for (const fleet of [10, 100]) {
      const w = await pinWorld([fixedParked], { profiles: [profile("fleet", fleet), profile("work", 100), profile("spare", 1)] });
      await w.t.mutation(internal.accountSwitch.autoSwitchCheck, { user_id: w.ids.user });
      const state = (await w.dev()).cc_auto_switch_state;
      expect(await w.cmds()).toEqual([]);
      expect(state?.attempts ?? []).toEqual([]);
      expect(state?.last_action).toBeUndefined();
      expect(pick(await w.row(w.ids.convs[0]))).toEqual({ account: "work", auto: false, fixed: true });
    }
  });

  test("the limit probe is never the pinned run while others wait", async () => {
    const other = (i: number) => ({ session_id: "s" + i, cc_account: "fleet", cc_account_auto: true, pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: T0 - 3 * H });
    const w = await pinWorld([fixedParked, other(1), other(2)], { profiles: [profile("fleet", 10), profile("work", 100)], mode: { cc_auto_continue: true } });
    await w.t.mutation(internal.accountSwitch.autoSwitchCheck, { user_id: w.ids.user });
    const probe = (await w.dev()).cc_auto_switch_state?.limit_probe;
    if (probe) expect(String(probe.conversation_id)).not.toBe(String(w.ids.convs[0]));
    const msgs = await w.t.run((ctx: any) => ctx.db.query("pending_messages").collect());
    expect(msgs.every((m: any) => String(m.conversation_id) !== String(w.ids.convs[0]))).toBe(true);
  });
});

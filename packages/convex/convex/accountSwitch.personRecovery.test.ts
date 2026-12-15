import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";

// The recovery mode belongs to the person, not a machine. It used to live on
// each laptop's device row and was read from whichever laptop beat last, so a
// person with two laptops online got one machine's choice or the other's
// depending on heartbeat timing.

test("a person's recovery mode applies to every machine they run", async () => {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const userId = await t.run(async (ctx) => {
    const id = await ctx.db.insert("users", { name: "Ada", email: "ada@example.com" } as any);
    // Two laptops online that disagree: the fresher one says "off".
    await ctx.db.insert("devices", { user_id: id, device_id: "mac-a", last_seen: now - 10_000, cc_auto_continue: true, cc_accounts: { profiles: [] } } as any);
    await ctx.db.insert("devices", { user_id: id, device_id: "mac-b", last_seen: now - 1_000, cc_accounts: { profiles: [] } } as any);
    return id;
  });
  const as = t.withIdentity({ subject: `${userId}|session` });

  // Before the person chooses, each machine keeps its own legacy flags.
  expect((await as.query(api.accountSwitch.recoveryStatus, {}))?.mode).toBe("off");

  await as.mutation(api.accountSwitch.setRecoveryMode, { mode: "resume" });

  expect((await as.query(api.accountSwitch.recoveryStatus, {}))?.mode).toBe("resume");
  const roster = await as.query(api.accountSwitch.listAccountProfiles, {});
  expect(roster?.devices.map((d) => [d.device_id, d.auto_continue]).sort()).toEqual([
    ["mac-a", true],
    ["mac-b", true],
  ]);
});

// Changing the mode starts a fresh incident history, but "every account is
// spent" is a fact about the accounts, not the mode. Dropping it left the park
// card free to promise a move to an account with room right after the person
// picked auto-switch, before the next check stamped it again (ct-111991).
test("changing the recovery mode keeps a current exhaustion stamp and drops the rest", async () => {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const exhaustedAt = now - 10 * 60_000;
  const { userId, deviceRow } = await t.run(async (ctx) => {
    const id = await ctx.db.insert("users", { name: "Ada", email: "ada@example.com" } as any);
    const row = await ctx.db.insert("devices", {
      user_id: id,
      device_id: "mac-a",
      last_seen: now - 1_000,
      cc_accounts: { profiles: [] },
      cc_auto_switch_state: {
        exhausted_at: exhaustedAt,
        last_action: "switch:b",
        last_action_at: now - 20 * 60_000,
        attempts: [{ profile: "b", at: now - 20 * 60_000 }],
      },
    } as any);
    return { userId: id, deviceRow: row };
  });
  const as = t.withIdentity({ subject: `${userId}|session` });

  for (const mode of ["auto", "ask"] as const) {
    await as.mutation(api.accountSwitch.setRecoveryMode, { mode });
    const state = await t.run(async (ctx) => (await ctx.db.get(deviceRow))?.cc_auto_switch_state);
    expect(state?.exhausted_at).toBe(exhaustedAt);
    expect(state?.attempts).toBeUndefined();
    expect(state?.last_action).toBeUndefined();
  }
});

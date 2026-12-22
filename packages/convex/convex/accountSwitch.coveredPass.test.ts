import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { internal } from "./_generated/api";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { PASS_COVER_MARGIN_MS } from "./lib/recoveryPass";

// 2026-12-21: 29 sessions parked in a minute, each check fanned out to 15
// hosts, and the pile held every scheduled job 11 minutes behind.
const HOUR = 3_600_000;

async function world(hosts: number, parkedHosts: number[], hostState: Record<number, any> = {}) {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const user = await t.run(async (ctx) => {
    const user_id = await ctx.db.insert("users", { name: "Owner", email: "own@x.com" } as any);
    const device = (device_id: string, extra: any) => ctx.db.insert("devices", {
      user_id, device_id, label: device_id, platform: "linux", last_seen: now, created_at: now,
      cc_accounts: { fleet_store: true, active_email: "own@x.com", profiles: [{ name: "own", email: "own@x.com" }], reported_at: now }, ...extra,
    } as any);
    await device("mac", { cc_auto_switch: true });
    for (let i = 0; i < hosts; i++) await device(`host-${i}`, { is_remote: true, cc_auto_switch_state: hostState[i] });
    for (const i of parkedHosts) await ctx.db.insert("conversations", {
      user_id, agent_type: "claude_code", session_id: `s-${i}`, started_at: now, updated_at: now, message_count: 1, status: "active",
      owner_device_id: `host-${i}`, pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: now - 1_000,
    } as any);
    return user_id;
  });
  const check = (args: any = {}) => t.mutation(internal.accountSwitch.autoSwitchCheck, { user_id: user, ...args }) as Promise<any>;
  const hostChecks = () => t.run(async (ctx) =>
    (await ctx.db.system.query("_scheduled_functions").collect())
      .filter((j) => j.name.includes("autoSwitchCheck") && (j.args[0] as any).device_id)
      .map((j) => (j.args[0] as any).device_id as string).sort());
  return { t, now, user, check, hostChecks };
}

describe("a burst of parks", () => {
  test("checks only the hosts that hold a park or an incident to clear", async () => {
    const w = await world(6, [2], { 4: { exhausted_at: Date.now() - HOUR } });
    await w.check();
    expect(await w.hostChecks()).toEqual(["host-2", "host-4"]);
  });

  test("late checks that came due before a pass are covered by it", async () => {
    const w = await world(6, [2]);
    const due_at = w.now - HOUR;
    expect((await w.check({ due_at })).acted).not.toBe("covered");
    for (let i = 0; i < 28; i++) expect(await w.check({ due_at: due_at + i })).toEqual({ acted: "covered" });
    expect(await w.hostChecks()).toEqual(["host-2"]);
  });

  test("a check due after the pass, or booked for a set moment, still runs", async () => {
    const w = await world(1, []);
    await w.check({ due_at: w.now - HOUR });
    // Within the margin the booking write may not have been visible to the pass.
    expect((await w.check({ due_at: Date.now() - PASS_COVER_MARGIN_MS + 2_000 })).acted).not.toBe("covered");
    expect((await w.check()).acted).not.toBe("covered");
  });

  test("the person's pass does not cover a host's", async () => {
    const w = await world(1, [0]);
    const due_at = w.now - HOUR;
    await w.check({ due_at });
    expect((await w.check({ device_id: "host-0", due_at })).acted).not.toBe("covered");
    expect(await w.check({ device_id: "host-0", due_at })).toEqual({ acted: "covered" });
  });
});

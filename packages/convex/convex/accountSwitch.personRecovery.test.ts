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
    for (const fleet_store of [true, false]) {
      await ctx.db.insert("devices", {
        user_id: id, device_id: fleet_store ? "cloud" : "pushed", is_remote: true,
        last_seen: now, cc_accounts: { profiles: [], fleet_store },
      } as any);
    }
    return id;
  });
  const as = t.withIdentity({ subject: `${userId}|session` });

  // Before the person chooses, each machine keeps its own legacy flags.
  expect((await as.query(api.accountSwitch.recoveryStatus, {}))?.mode).toBe("off");

  await as.mutation(api.accountSwitch.setRecoveryMode, { mode: "resume" });

  expect((await as.query(api.accountSwitch.recoveryStatus, {}))?.mode).toBe("resume");
  const roster = await as.query(api.accountSwitch.listAccountProfiles, {});
  expect(roster?.devices.map((d) => [d.device_id, d.auto_continue]).sort()).toEqual([
    ["cloud", true],
    ["mac-a", true],
    ["mac-b", true],
    ["pushed", true],
  ]);
});

test("each machine goes by its name on the Devices page", async () => {
  const t = convexTest(schema, allModules);
  const userId = await t.run(async (ctx) => {
    const id = await ctx.db.insert("users", { name: "Ada", email: "ada@example.com" } as any);
    const add = (device_id: string, row: object) => ctx.db.insert("devices", { user_id: id, device_id, last_seen: Date.now(), cc_accounts: { profiles: [] }, ...row } as any);
    await add("named", { label: "macOS - MacBook-Pro-9", platform: "darwin", display_name: "Main Mac" });
    await add("plain", { label: "macOS - MacBook-Pro-9.local", platform: "darwin" });
    await add("cloud", { label: "Linux - ip-10-0-0-1", platform: "linux", is_remote: true, cloud_host: { managed_by: "named", instance_id: "i-1", provider: "aws", state: "running", at: 1, name: "codecast-worker-9" } });
    return id;
  });
  const roster = await t.withIdentity({ subject: `${userId}|session` }).query(api.accountSwitch.listAccountProfiles, {});
  expect(Object.fromEntries(roster!.devices.map((d) => [d.device_id, d.label]))).toEqual({ named: "Main Mac", plain: "MacBook-Pro-9", cloud: "Codecast Worker 9" });
});

test("the inbox sees a machine's waiting sessions until the queue drains", async () => {
  const t = convexTest(schema, allModules);
  const { userId, device } = await t.run(async ctx => {
    const userId = await ctx.db.insert("users", { name: "Ada", email: "ada@example.com" } as any);
    const device = await ctx.db.insert("devices", {
      user_id: userId, device_id: "mac", last_seen: Date.now(),
      cc_accounts: { profiles: [], waiting_for_restart: ["a", "b"] },
    } as any);
    return { userId, device };
  });
  const viewer = t.withIdentity({ subject: `${userId}|session` });
  const seenAt = async () => (await viewer.query(api.accountSwitch.listAccountProfiles, {}))?.devices[0]?.waiting_seen_at;
  const read = async () => (await viewer.query(api.accountSwitch.listAccountProfiles, {}))?.devices[0]?.waiting_for_restart;
  expect(await read()).toEqual(["a", "b"]);
  // The client judges by its own clock whether the machine is still there to work through it.
  expect(await seenAt()).toBe((await t.run(ctx => ctx.db.get(device)))!.last_seen);
  // Saving or switching an account publishes from a process that has no queue.
  await viewer.mutation(api.accountSwitch.publishDeviceAccounts, { device_id: "mac", cc_accounts: { profiles: [] } });
  expect(await read()).toEqual(["a", "b"]);
  await t.run(ctx => ctx.db.patch(device, { cc_accounts: { profiles: [] } }));
  expect(await read()).toBeUndefined();
  expect(await seenAt()).toBeUndefined();
});

test("the inbox sees which stopped sessions a machine is waking, until the last has gone", async () => {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const { userId, device, ids } = await t.run(async ctx => {
    const userId = await ctx.db.insert("users", { name: "Ada", email: "ada@example.com" } as any);
    const conv = () => ctx.db.insert("conversations", { user_id: userId, agent_type: "claude_code", session_id: crypto.randomUUID(), started_at: now, updated_at: now, message_count: 1, is_private: true, status: "active" } as any);
    const ids = [await conv(), await conv()];
    const device = await ctx.db.insert("devices", {
      user_id: userId, device_id: "mac", last_seen: now, cc_accounts: { profiles: [] },
      cc_auto_switch_state: { throttle_check_at: now + 120_000, limit_probe: { conversation_id: ids[0], at: now, kind: "limit", bucket: 1, staged: ids } },
    } as any);
    return { userId, device, ids };
  });
  const viewer = t.withIdentity({ subject: `${userId}|session` });
  const read = async () => (await viewer.query(api.accountSwitch.listAccountProfiles, {}))?.devices[0]?.auto_switch_state?.releasing;
  expect(await read()).toEqual({ ids, since: now, next_at: now + 120_000 });
  await t.run(ctx => ctx.db.patch(device, { cc_auto_switch_state: { last_action: "continue" } }));
  expect(await read()).toBeUndefined();
});

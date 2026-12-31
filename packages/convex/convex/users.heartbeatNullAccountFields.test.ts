// Claude Code writes `"subscriptionType": null` (and sometimes a null
// rateLimitTier) in some accounts' credentials, and daemons copy those into the
// account inventory they send. The heartbeat used to refuse the whole beat on
// that null, every 30s, so the machine read offline (prod, 2026-12-03). It
// accepts the null now and stores the field as absent.
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

const TOKEN = "laptop-token";

async function setup() {
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U" });
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
    return user;
  });
  return { t, user };
}

const inventory = {
  active_email: "a@example.com",
  profiles: [
    { name: "work", email: "a@example.com", tier: "default_claude_max_20x", subscription: "max" },
    { name: "org", email: "b@example.com", tier: null, subscription: null },
  ],
};

test("a heartbeat whose account inventory holds null subscription and tier is accepted and stored without them", async () => {
  const { t, user } = await setup();
  await t.mutation(api.users.daemonHeartbeat, {
    api_token: TOKEN, version: "1.0.0", platform: "darwin", pid: 1, device_id: "laptop",
    cc_accounts: inventory, codex_accounts: inventory,
  } as any);
  const device = await t.run((ctx) => ctx.db.query("devices").withIndex("by_user_device", (q) => q.eq("user_id", user).eq("device_id", "laptop")).first());
  for (const accounts of [device?.cc_accounts, device?.codex_accounts]) {
    expect(accounts?.profiles[0]).toMatchObject({ name: "work", tier: "default_claude_max_20x", subscription: "max" });
    expect(accounts?.profiles[1]).toEqual({ name: "org", email: "b@example.com" });
  }
});

test("publishDeviceAccounts takes the same nulls", async () => {
  const { t, user } = await setup();
  await t.mutation(api.users.daemonHeartbeat, { api_token: TOKEN, version: "1.0.0", platform: "darwin", pid: 1, device_id: "laptop" });
  const out = await t.mutation(api.accountSwitch.publishDeviceAccounts, { api_token: TOKEN, device_id: "laptop", cc_accounts: inventory } as any);
  expect(out).toEqual({ published: true });
  const device = await t.run((ctx) => ctx.db.query("devices").withIndex("by_user_device", (q) => q.eq("user_id", user).eq("device_id", "laptop")).first());
  expect(device?.cc_accounts?.profiles[1]).toEqual({ name: "org", email: "b@example.com" });
});

test("the heartbeat route accepts restart queues separately from the account inventory", async () => {
  const { t, user } = await setup();
  const viewer = t.withIdentity({ subject: `${user}|session` });
  const beat = async (extra: Record<string, unknown>) => {
    const response = await t.fetch("/cli/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_token: TOKEN, version: "1.0.0", platform: "darwin", pid: 1,
        device_id: "laptop", cc_accounts: inventory, ...extra,
      }),
    });
    expect(response.status).toBe(200);
    const roster = await viewer.query(api.accountSwitch.listAccountProfiles, {});
    const device = roster?.devices.find(d => d.device_id === "laptop");
    expect(device?.online).toBe(true);
    expect(device?.active_email).toBe(inventory.active_email);
    return device?.waiting_for_restart;
  };
  expect(await beat({ waiting_for_restart: ["first", "second"] })).toEqual(["first", "second"]);
  expect(await beat({ waiting_for_restart: [] })).toBeUndefined();
  expect(await beat({})).toBeUndefined();
  expect(await beat({ waiting_for_restart: [42] })).toBeUndefined();
  expect(await beat({ cc_accounts: { ...inventory, waiting_for_restart: ["legacy"] } })).toEqual(["legacy"]);
});

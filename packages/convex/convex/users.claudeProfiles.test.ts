import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

const TOKEN = "claude-profile-inventory-token";
const DEVICE = "laptop";
const HASH = "0123456789abcdef";

function report() {
  return {
    hash: HASH,
    collected_at: 1,
    profiles: [{
      id: "claude-go",
      models: [
        { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", aliases: ["default", "opus"] },
        { id: "glm-5.4", aliases: [] },
      ],
    }],
  };
}

async function setup() {
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U" });
    await ctx.db.insert("api_tokens", {
      user_id: user,
      token_hash: await hashToken(TOKEN),
      name: "cli",
      created_at: now,
      last_used_at: now,
    });
    return user;
  });
  return { t, user };
}

async function beat(t: ReturnType<typeof convexTest>, fields: Record<string, unknown> = {}) {
  return await t.fetch("/cli/heartbeat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_token: TOKEN,
      version: "1.0.0",
      platform: "darwin",
      pid: 1,
      device_id: DEVICE,
      ...fields,
    }),
  });
}

async function stored(t: ReturnType<typeof convexTest>, user: any) {
  return await t.run((ctx) => ctx.db.query("devices")
    .withIndex("by_user_device", (q) => q.eq("user_id", user).eq("device_id", DEVICE))
    .first());
}

describe("Claude provider profiles on the device heartbeat", () => {
  test("stores the report and returns it from listDevices", async () => {
    const { t, user } = await setup();
    const claude_profiles = report();
    const response = await beat(t, { claude_profiles });
    expect(response.status).toBe(200);
    expect((await response.json()).error).toBeUndefined();
    expect((await stored(t, user))?.claude_profiles).toEqual(claude_profiles);
    const listed = await t.query(api.devices.listDevices, { api_token: TOKEN });
    expect(listed.find((device) => device.device_id === DEVICE)?.claude_profiles).toEqual(claude_profiles);
  });

  test("a heartbeat without profiles keeps working and leaves an existing report alone", async () => {
    const { t, user } = await setup();
    await beat(t, { claude_profiles: report() });
    // Unknown top-level fields are ignored by the route's named-field forwarding.
    // This is the same shape an older route sees when claude_profiles is new to it.
    const response = await beat(t, { future_daemon_field: { ignored: true } });
    expect(response.status).toBe(200);
    expect((await response.json()).error).toBeUndefined();
    expect((await stored(t, user))?.claude_profiles).toEqual(report());
  });

  test("rewrites only when the profile hash changes, including an empty report", async () => {
    const { t, user } = await setup();
    await beat(t, { claude_profiles: report() });
    await beat(t, { claude_profiles: { ...report(), collected_at: 999, profiles: [] } });
    expect((await stored(t, user))?.claude_profiles).toEqual(report());
    const cleared = { ...report(), hash: "fedcba9876543210", collected_at: 1000, profiles: [] };
    await beat(t, { claude_profiles: cleared });
    expect((await stored(t, user))?.claude_profiles).toEqual(cleared);
  });

  test("legacy model inventory and provider profiles keep independent hash gates", async () => {
    const { t, user } = await setup();
    const model_inventory = {
      hash: "aaaaaaaaaaaaaaaa",
      collected_at: 1,
      clients: { opencode: ["provider/model-one"] },
    };
    await beat(t, { model_inventory, claude_profiles: report() });
    await beat(t, {
      model_inventory: { ...model_inventory, clients: { opencode: ["provider/model-two"] } },
      claude_profiles: { ...report(), profiles: [] },
    });
    expect((await stored(t, user))?.model_inventory).toEqual(model_inventory);
    expect((await stored(t, user))?.claude_profiles).toEqual(report());
    const nextModels = { ...model_inventory, hash: "bbbbbbbbbbbbbbbb", clients: { opencode: ["provider/model-two"] } };
    await beat(t, { model_inventory: nextModels });
    expect((await stored(t, user))?.model_inventory).toEqual(nextModels);
    expect((await stored(t, user))?.claude_profiles).toEqual(report());
  });

  test("rejects unknown keys inside the report", async () => {
    const { t } = await setup();
    await expect(t.mutation(api.users.daemonHeartbeat, {
      api_token: TOKEN,
      version: "1.0.0",
      platform: "darwin",
      pid: 1,
      device_id: DEVICE,
      claude_profiles: { ...report(), unexpected: true },
    } as any)).rejects.toThrow(/Unexpected field/);
  });

  test("rejects oversize values and collections", async () => {
    const { t } = await setup();
    const cases = [
      { ...report(), profiles: [{ id: "a".repeat(65), models: [] }] },
      { ...report(), profiles: [{ id: "claude-go", models: [{ id: "a".repeat(121), aliases: [] }] }] },
      { ...report(), profiles: [{ id: "claude-go", models: [{ id: "model-one", name: "A".repeat(81), aliases: [] }] }] },
      { ...report(), profiles: Array.from({ length: 17 }, (_, index) => ({ id: `claude-${index}`, models: [] })) },
      { ...report(), profiles: [{ id: "claude-go", models: Array.from({ length: 65 }, (_, index) => ({ id: `model-${index}`, aliases: [] })) }] },
      { ...report(), profiles: [{ id: "claude-go", models: [{ id: "bad model", aliases: [] }] }] },
    ];
    for (const claude_profiles of cases) {
      await expect(t.mutation(api.users.daemonHeartbeat, {
        api_token: TOKEN,
        version: "1.0.0",
        platform: "darwin",
        pid: 1,
        device_id: DEVICE,
        claude_profiles,
      } as any)).rejects.toThrow("Invalid Claude profile inventory");
    }
  });
});

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { MAX_OPENCODE_MODELS_PER_PROFILE, MAX_OPENCODE_PROFILES } from "@codecast/shared/contracts/opencodeProfile";

const TOKEN = "opencode-profile-inventory-token";
const DEVICE = "laptop";
const storedReport = (from = report()) => ({ ...from, hash: expect.stringMatching(/^[a-f0-9]{16}$/) });

function report() {
  return {
    hash: "0123456789abcdef",
    collected_at: 1,
    can_launch: true,
    live_profile: true,
    profiles: [{ id: "go", models: [{ id: "opencode-go/kimi-k2.6", name: "Kimi K2.6" }] }, { id: "kimi", models: [] }],
  };
}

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

async function beat(t: ReturnType<typeof convexTest>, fields: Record<string, unknown> = {}) {
  return await t.fetch("/cli/heartbeat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: TOKEN, version: "1.0.0", platform: "darwin", pid: 1, device_id: DEVICE, ...fields }),
  });
}

async function stored(t: ReturnType<typeof convexTest>, user: any) {
  return await t.run((ctx) => ctx.db.query("devices").withIndex("by_user_device", (q) => q.eq("user_id", user).eq("device_id", DEVICE)).first());
}

describe("OpenCode profiles on the device heartbeat", () => {
  test("a beat stores the report and the device list returns it", async () => {
    const { t, user } = await setup();
    const response = await beat(t, { opencode_profiles: report() });
    expect(response.status).toBe(200);
    const row = await stored(t, user);
    expect(row?.opencode_profiles).toEqual(storedReport());
    const listed = await t.query(api.devices.listDevices, { api_token: TOKEN });
    expect(listed.find((device) => device.device_id === DEVICE)?.opencode_profiles).toEqual(row?.opencode_profiles);
  });

  test("an older daemon that sends no field changes nothing", async () => {
    const { t, user } = await setup();
    expect((await beat(t, {})).status).toBe(200);
    const bare = await stored(t, user);
    expect(bare).not.toBeNull();
    expect(bare?.opencode_profiles).toBeUndefined();
    await beat(t, { opencode_profiles: report() });
    await beat(t, {});
    expect((await stored(t, user))?.opencode_profiles).toEqual(storedReport());
  });

  test("it is stored apart from the Claude and Codex reports", async () => {
    const { t, user } = await setup();
    await beat(t, {
      opencode_profiles: report(),
      codex_profiles: { hash: "x", collected_at: 1, profiles: [{ id: "work", models: [] }] },
      claude_profiles: { hash: "x", collected_at: 1, profiles: [{ id: "claude-go", models: [] }] },
    });
    const row = await stored(t, user);
    expect(row?.opencode_profiles).toEqual(storedReport());
    expect(row?.codex_profiles?.profiles.map((p) => p.id)).toEqual(["work"]);
    expect(row?.claude_profiles?.profiles.map((p) => p.id)).toEqual(["claude-go"]);
    await beat(t, { opencode_profiles: { ...report(), profiles: [] }, codex_profiles: undefined });
    const after = await stored(t, user);
    expect(after?.opencode_profiles?.profiles).toEqual([]);
    expect(after?.codex_profiles?.profiles.map((p) => p.id)).toEqual(["work"]);
  });

  test("an empty report clears the stored profiles and a daemon's own hash is not trusted", async () => {
    const { t, user } = await setup();
    await beat(t, { opencode_profiles: report() });
    await beat(t, { opencode_profiles: { ...report(), hash: "fedcba9876543210", collected_at: 5 } });
    expect((await stored(t, user))?.opencode_profiles).toEqual(storedReport());
    await beat(t, { opencode_profiles: { ...report(), collected_at: 6, profiles: [] } });
    expect((await stored(t, user))?.opencode_profiles?.profiles).toEqual([]);
  });

  test("only ids and model ids are kept, whatever else a daemon sends", async () => {
    const { t, user } = await setup();
    const [profile] = report().profiles;
    await beat(t, { opencode_profiles: { ...report(), unexpected: "sentinel-top", profiles: [{ ...profile, home: "sentinel-path", baseURL: "sentinel-url", apiKey: "sentinel-key", models: [{ id: "opencode-go/kimi-k2.6", extra: "sentinel-model" }] }] } });
    const row = await stored(t, user);
    expect(row?.opencode_profiles?.profiles).toEqual([{ id: "go", models: [{ id: "opencode-go/kimi-k2.6" }] }]);
    expect(JSON.stringify(row)).not.toContain("sentinel");
  });

  test("an invalid profile or model is dropped alone and the counts are capped", async () => {
    const { t, user } = await setup();
    const many = (count: number, of: (index: number) => unknown) => Array.from({ length: count }, (_, index) => of(index));
    const url = ["https:", "", "gateway.invalid", "v1"].join("/");
    await beat(t, { opencode_profiles: { hash: "bad", collected_at: "yesterday", profiles: [
      null, "go", { id: "a".repeat(42), models: [] }, { id: "no models" }, { id: "-lead", models: [] },
      { id: "../etc", models: [] }, { id: "/abs/path", models: [] }, { id: "a/b", models: [] },
      { id: "work", models: [null, { id: "bad model" }, { id: url }, { id: "../x" }, { id: "p/m-1", name: "A".repeat(81) }, { id: "p/m-1" }, { id: "p/m-2", name: "Model Two" }] },
      { id: "work", models: [] },
      { id: "Work", models: [{ id: "p/upper" }] },
      { id: "many", models: many(250, (i) => ({ id: `p/m-${i}` })) },
      ...many(20, (i) => ({ id: `p${i}`, models: [] })),
    ] } });
    const kept = (await stored(t, user))!.opencode_profiles!;
    expect(kept.profiles).toHaveLength(MAX_OPENCODE_PROFILES);
    expect(kept.profiles[0]).toEqual({ id: "work", models: [{ id: "p/m-1" }, { id: "p/m-2", name: "Model Two" }] });
    expect(kept.profiles[1].models).toHaveLength(MAX_OPENCODE_MODELS_PER_PROFILE);
  });

  test("a bad report never fails a beat and keeps the stored one", async () => {
    const { t, user } = await setup();
    await beat(t, { opencode_profiles: report() });
    for (const opencode_profiles of ["nonsense", 7, true, [], {}, { profiles: "go" }, { profiles: {} }]) {
      expect((await beat(t, { opencode_profiles })).status).toBe(200);
    }
    expect((await stored(t, user))?.opencode_profiles).toEqual(storedReport());
  });

  test("a bad report does not cost the Codex report on the same beat", async () => {
    const { t, user } = await setup();
    const codex = { hash: "x", collected_at: 1, profiles: [{ id: "work", models: [] }] };
    expect((await beat(t, { opencode_profiles: "nonsense", codex_profiles: codex })).status).toBe(200);
    const row = await stored(t, user);
    expect(row?.codex_profiles?.profiles.map((p) => p.id)).toEqual(["work"]);
    expect(row?.opencode_profiles).toBeUndefined();
  });
});

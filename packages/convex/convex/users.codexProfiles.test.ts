import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { MAX_CODEX_MODELS_PER_PROFILE, MAX_CODEX_PROFILES } from "@codecast/shared/contracts/codexProfile";

const TOKEN = "codex-profile-inventory-token";
const DEVICE = "laptop";
const storedReport = (from = report()) => ({ ...from, hash: expect.stringMatching(/^[a-f0-9]{16}$/) });

function report() {
  return {
    hash: "0123456789abcdef",
    collected_at: 1,
    can_launch: true,
    live_profile: true,
    profiles: [{ id: "work", models: [{ id: "gpt-5.5-codex" }] }, { id: "home", models: [] }],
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

describe("Codex profiles on the device heartbeat", () => {
  test("a beat stores the report and the device list returns it", async () => {
    const { t, user } = await setup();
    const response = await beat(t, { codex_profiles: report() });
    expect(response.status).toBe(200);
    const row = await stored(t, user);
    expect(row?.codex_profiles).toEqual(storedReport());
    const listed = await t.query(api.devices.listDevices, { api_token: TOKEN });
    expect(listed.find((device) => device.device_id === DEVICE)?.codex_profiles).toEqual(row?.codex_profiles);
  });

  test("it is stored apart from the Claude report and a beat without it keeps it", async () => {
    const { t, user } = await setup();
    await beat(t, { codex_profiles: report(), claude_profiles: { hash: "x", collected_at: 1, profiles: [{ id: "claude-go", models: [] }] } });
    await beat(t, {});
    const row = await stored(t, user);
    expect(row?.codex_profiles).toEqual(storedReport());
    expect(row?.claude_profiles?.profiles.map((p) => p.id)).toEqual(["claude-go"]);
  });

  test("an empty report clears the stored profiles and a daemon's own hash is not trusted", async () => {
    const { t, user } = await setup();
    await beat(t, { codex_profiles: report() });
    await beat(t, { codex_profiles: { ...report(), hash: "fedcba9876543210", collected_at: 5 } });
    expect((await stored(t, user))?.codex_profiles).toEqual(storedReport());
    await beat(t, { codex_profiles: { ...report(), collected_at: 6, profiles: [] } });
    expect((await stored(t, user))?.codex_profiles?.profiles).toEqual([]);
  });

  test("only ids and model ids are kept, whatever else a daemon sends", async () => {
    const { t, user } = await setup();
    const [profile] = report().profiles;
    await beat(t, { codex_profiles: { ...report(), unexpected: "sentinel-top", profiles: [{ ...profile, email: "sentinel-email", home: "sentinel-path", models: [{ id: "gpt-5.5-codex", extra: "sentinel-model" }] }] } });
    const row = await stored(t, user);
    expect(row?.codex_profiles?.profiles).toEqual([{ id: "work", models: [{ id: "gpt-5.5-codex" }] }]);
    expect(JSON.stringify(row)).not.toContain("sentinel");
  });

  test("an invalid profile or model is dropped alone and the counts are capped", async () => {
    const { t, user } = await setup();
    const many = (count: number, of: (index: number) => unknown) => Array.from({ length: count }, (_, index) => of(index));
    const url = ["https:", "", "gateway.invalid", "v1"].join("/");
    await beat(t, { codex_profiles: { hash: "bad", collected_at: "yesterday", profiles: [
      null, "work", { id: "a".repeat(42), models: [] }, { id: "no models" }, { id: "-lead", models: [] },
      { id: "Work", models: [null, { id: "bad model" }, { id: url }, { id: "m-1", name: "A".repeat(81) }, { id: "m-1" }, { id: "m-2", name: "Model Two" }] },
      { id: "Work", models: [] },
      { id: "many", models: many(70, (i) => ({ id: `m-${i}` })) },
      ...many(20, (i) => ({ id: `p${i}`, models: [] })),
    ] } });
    const kept = (await stored(t, user))!.codex_profiles!;
    expect(kept.profiles).toHaveLength(MAX_CODEX_PROFILES);
    expect(kept.profiles[0]).toEqual({ id: "Work", models: [{ id: "m-1" }, { id: "m-2", name: "Model Two" }] });
    expect(kept.profiles[1].models).toHaveLength(MAX_CODEX_MODELS_PER_PROFILE);
  });

  test("a report with no readable profile list keeps the stored one and the beat still answers", async () => {
    const { t, user } = await setup();
    await beat(t, { codex_profiles: report() });
    for (const codex_profiles of ["nonsense", 7, true, [], {}, { profiles: "work" }]) {
      expect((await beat(t, { codex_profiles })).status).toBe(200);
    }
    expect((await stored(t, user))?.codex_profiles).toEqual(storedReport());
  });
});

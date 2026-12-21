import { describe, expect, spyOn, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { MAX_CLAUDE_PROVIDER_MODELS_PER_PROFILE, MAX_CLAUDE_PROVIDER_PROFILES } from "@codecast/shared/contracts/modelOptions";

const TOKEN = "claude-profile-inventory-token";
const DEVICE = "laptop";
const HASH = "0123456789abcdef";
// What the server stores: its own hash of the profiles it kept.
const storedReport = (from = report()) => ({ ...from, hash: expect.stringMatching(/^[a-f0-9]{16}$/) });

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

async function queueCommand(t: ReturnType<typeof convexTest>, user: any) {
  await t.run((ctx) => ctx.db.insert("daemon_commands", { user_id: user, command: "status", created_at: Date.now() }));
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
    const row = await stored(t, user);
    expect(row?.claude_profiles).toEqual(storedReport());
    const listed = await t.query(api.devices.listDevices, { api_token: TOKEN });
    expect(listed.find((device) => device.device_id === DEVICE)?.claude_profiles).toEqual(row?.claude_profiles);
  });

  test("a heartbeat without profiles keeps working and leaves an existing report alone", async () => {
    const { t, user } = await setup();
    await beat(t, { claude_profiles: report() });
    // Unknown top-level fields are ignored by the route's named-field forwarding.
    // This is the same shape an older route sees when claude_profiles is new to it.
    const response = await beat(t, { future_daemon_field: { ignored: true } });
    expect(response.status).toBe(200);
    expect((await response.json()).error).toBeUndefined();
    expect((await stored(t, user))?.claude_profiles).toEqual(storedReport());
  });

  test("rewrites only when the stored profiles change, including an empty report", async () => {
    const { t, user } = await setup();
    await beat(t, { claude_profiles: report() });
    await beat(t, { claude_profiles: { ...report(), hash: "fedcba9876543210", collected_at: 999 } });
    expect((await stored(t, user))?.claude_profiles).toEqual(storedReport());
    await beat(t, { claude_profiles: { ...report(), collected_at: 1000, profiles: [] } });
    expect((await stored(t, user))?.claude_profiles).toEqual(storedReport({ ...report(), collected_at: 1000, profiles: [] }));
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
    });
    expect((await stored(t, user))?.model_inventory).toEqual(model_inventory);
    expect((await stored(t, user))?.claude_profiles).toEqual(storedReport());
    const nextModels = { ...model_inventory, hash: "bbbbbbbbbbbbbbbb", clients: { opencode: ["provider/model-two"] } };
    await beat(t, { model_inventory: nextModels });
    expect((await stored(t, user))?.model_inventory).toEqual(nextModels);
    expect((await stored(t, user))?.claude_profiles).toEqual(storedReport());
  });

  test("unknown keys from a newer daemon are left behind and the known parts stored", async () => {
    const { t, user } = await setup();
    const [profile] = report().profiles;
    const response = await beat(t, {
      claude_profiles: {
        ...report(),
        unexpected: "sentinel-top",
        profiles: [{
          ...profile,
          name: "sentinel-profile",
          icon: "sentinel-icon",
          color: "sentinel-color",
          models: profile.models.map((model) => ({ ...model, extra: "sentinel-model" })),
        }],
      },
    });
    expect(response.status).toBe(200);
    const row = await stored(t, user);
    expect(row?.claude_profiles).toEqual(storedReport());
    expect(JSON.stringify(row)).not.toContain("sentinel");
  });

  test("an invalid profile, model, name or alias is dropped alone", async () => {
    const { t, user } = await setup();
    const many = (count: number, of: (index: number) => unknown) => Array.from({ length: count }, (_, index) => of(index));
    const response = await beat(t, {
      claude_profiles: {
        hash: "not a hash",
        collected_at: "yesterday",
        profiles: [
          null,
          "claude-string",
          { id: "a".repeat(65), models: [] },
          { id: "claude-no-models" },
          { id: "claude-go", models: [
            null,
            { id: "a".repeat(121), aliases: [] },
            { id: "bad model", aliases: [] },
            { id: "model-one", name: "A".repeat(81), aliases: ["opus", "fable", "opus"] },
            { id: "model-one", name: "Second copy", aliases: [] },
            { id: "model-two", name: 7, aliases: "default" },
          ] },
          { id: "claude-go", models: [] },
          { id: "claude-many", models: many(70, (index) => ({ id: `model-${index}`, aliases: [] })) },
          ...many(20, (index) => ({ id: `claude-${index}`, models: [] })),
        ],
      },
    });
    expect(response.status).toBe(200);
    const kept = (await stored(t, user))!.claude_profiles!;
    expect(kept.collected_at).toBeGreaterThan(0);
    expect(kept.profiles).toHaveLength(MAX_CLAUDE_PROVIDER_PROFILES);
    expect(kept.profiles[0]).toEqual({ id: "claude-go", models: [
      { id: "model-one", aliases: ["opus"] },
      { id: "model-two", aliases: [] },
    ] });
    expect(kept.profiles[1].id).toBe("claude-many");
    expect(kept.profiles[1].models).toHaveLength(MAX_CLAUDE_PROVIDER_MODELS_PER_PROFILE);
  });

  test("URL-, credential- and ARN-shaped model ids and names are not stored", async () => {
    const { t, user } = await setup();
    // Built from parts so no credential-shaped literal is committed.
    const unsafe = [
      ["https:", "", "api.example.invalid", "v1"].join("/"),
      ["user:pass", "host.invalid"].join("@"),
      ["model", "20250514"].join("@"),
      ["a", "", "b"].join("/"),
      ["arn", "aws", "bedrock", "us-east-1", "123456789012", "model-one"].join(":"),
    ];
    const response = await beat(t, {
      claude_profiles: { ...report(), profiles: [{ id: "claude-go", models: [
        ...unsafe.map((id) => ({ id, aliases: [] })),
        ...unsafe.map((name, index) => ({ id: `model-${index}`, name, aliases: [] })),
      ] }] },
    });
    expect(response.status).toBe(200);
    expect((await stored(t, user))?.claude_profiles?.profiles).toEqual([
      { id: "claude-go", models: unsafe.map((_, index) => ({ id: `model-${index}`, aliases: [] })) },
    ]);
  });

  test("a report with no readable profile list still beats, delivers commands and keeps the stored one", async () => {
    const { t, user } = await setup();
    await beat(t, { claude_profiles: report() });
    await queueCommand(t, user);
    for (const claude_profiles of ["nonsense", 7, true, [], {}, { profiles: "claude-go" }]) {
      const response = await beat(t, { claude_profiles });
      expect(response.status).toBe(200);
      expect((await response.json()).commands.map((command: any) => command.command)).toEqual(["status"]);
    }
    expect((await stored(t, user))?.claude_profiles).toEqual(storedReport());
  });

  test("an ingest that throws never fails the heartbeat and logs no value", async () => {
    const { t, user } = await setup();
    await queueCommand(t, user);
    const logged: string[] = [];
    const spies = [spyOn(console, "log"), spyOn(console, "warn"), spyOn(console, "error")];
    for (const spy of spies) spy.mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
    let response: Response;
    try {
      // Convex refuses a "$" key in any argument, so the ingest call itself throws.
      response = await beat(t, { claude_profiles: { ...report(), $sentinel: "sentinel-value" } });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(response.status).toBe(200);
    expect((await response.json()).commands).toHaveLength(1);
    expect((await stored(t, user))?.platform).toBe("darwin");
    expect((await stored(t, user))?.claude_profiles).toBeUndefined();
    expect(logged.join("\n")).toContain("claude profiles from");
    expect(logged.join("\n")).not.toContain("sentinel");
  });
});

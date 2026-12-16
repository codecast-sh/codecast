// A person's name, icon and color for a Claude provider profile on one machine:
// stored on the device row, validated by the shared contract, owner-only, and
// never disturbed by the daemon's own report.

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import {
  applyClaudeProfileLookChange,
  claudeProfileModelLabel,
  launchClaudeProfilePick,
  launchableClaudeProfileFor,
  resolveClaudeProfileLook,
} from "@codecast/shared/contracts/claudeProfileLook";

const PROFILES = [{ id: "claude-go", models: [{ id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", aliases: ["opus" as const] }] }, { id: "work", models: [] }];

async function setup() {
  const t = convexTest(schema, allModules);
  const [mine, other] = await t.run(async (ctx) => {
    const mine = await ctx.db.insert("users", { name: "Me" });
    const other = await ctx.db.insert("users", { name: "Other" });
    const now = Date.now();
    await ctx.db.insert("devices", {
      user_id: mine, device_id: "laptop", label: "laptop", platform: "darwin", last_seen: now, local_project_roots: [],
      claude_profiles: { hash: "a", collected_at: 1, can_launch: true, profiles: PROFILES },
    });
    return [mine, other];
  });
  const as = (u: typeof mine) => t.withIdentity({ subject: `${u}|session` });
  const set = (u: typeof mine, change: Record<string, string>, profile = "claude-go", device = "laptop") =>
    as(u).mutation(api.dispatch.dispatch, { action: "setClaudeProfileLook", args: [device, profile, change] });
  const looks = async () => (await t.run(async (ctx) => (await ctx.db.query("devices").first())!.claude_profile_looks ?? null)) ?? undefined;
  return { t, mine, other, as, set, looks };
}

describe("setClaudeProfileLook", () => {
  test("stores a name, icon and color on the device row, and clears them again", async () => {
    const { set, looks, mine } = await setup();
    await set(mine, { name: "  Kimi   via Go ", icon: "opencode", color: "Orange" });
    expect(await looks()).toEqual({ "claude-go": { name: "Kimi via Go", icon: "opencode", color: "orange" } });
    await set(mine, { icon: "" });
    expect(await looks()).toEqual({ "claude-go": { name: "Kimi via Go", color: "orange" } });
    await set(mine, { name: "", color: "" });
    expect(await looks()).toBeUndefined();
  });

  test("an unknown icon or color is refused and nothing is stored", async () => {
    const { set, looks, mine } = await setup();
    await expect(set(mine, { icon: "rocket-ship" })).rejects.toThrow("Pick an icon");
    await expect(set(mine, { color: "#ff0000" })).rejects.toThrow("Pick a color");
    expect(await looks()).toBeUndefined();
  });

  test("a name is capped and stripped of control characters", async () => {
    const { set, looks, mine } = await setup();
    await set(mine, { name: `a\u0000b${"x".repeat(80)}` });
    const name = (await looks())!["claude-go"].name!;
    expect(name.length).toBeLessThanOrEqual(40);
    expect(name.startsWith("a b")).toBe(true);
  });

  test("only the device's owner can set it, and only for a profile the machine has", async () => {
    const { set, looks, mine, other } = await setup();
    await expect(set(other, { name: "Mine now" })).rejects.toThrow("Unknown device");
    await expect(set(mine, { name: "Ghost" }, "no-such")).rejects.toThrow("no Claude provider profile");
    await expect(set(mine, { name: "Bad" }, "Bad/../id")).rejects.toThrow("Unknown Claude provider profile");
    await expect(set(mine, { name: "x" }, "claude-go", "tablet")).rejects.toThrow("Unknown device");
    expect(await looks()).toBeUndefined();
  });

  test("a look survives the daemon's next profile report and is served with the roster", async () => {
    const { t, set, mine, as } = await setup();
    await set(mine, { name: "Go", color: "cyan" });
    await t.run(async (ctx) => {
      const d = (await ctx.db.query("devices").first())!;
      await ctx.db.patch(d._id, { claude_profiles: { hash: "b", collected_at: 2, can_launch: true, profiles: PROFILES.slice(0, 1) } });
    });
    const roster = await as(mine).query(api.devices.listDevices, {});
    expect(roster.find((d: any) => d.device_id === "laptop")?.claude_profile_looks).toEqual({ "claude-go": { name: "Go", color: "cyan" } });
  });
});

describe("looks for profiles the machine no longer reports", () => {
  const report = (t: any, profiles: Array<{ id: string; models: any[] }>) => t.run(async (ctx: any) => {
    const d = (await ctx.db.query("devices").first())!;
    await ctx.db.patch(d._id, { claude_profiles: { hash: "next", collected_at: 9, can_launch: true, profiles } });
  });

  test("are dropped on the next change, so they never crowd out a new look", async () => {
    const { t, set, looks, mine } = await setup();
    await set(mine, { name: "Work" }, "work");
    await set(mine, { name: "Go" }, "claude-go");
    await report(t, PROFILES.slice(0, 1));
    await set(mine, { color: "blue" }, "claude-go");
    expect(await looks()).toEqual({ "claude-go": { name: "Go", color: "blue" } });
  });

  test("do not count toward the cap of 16", async () => {
    const { t, set, looks, mine } = await setup();
    await t.run(async (ctx) => {
      const d = (await ctx.db.query("devices").first())!;
      const stale = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`old-${i}`, { name: `Old ${i}` }]));
      await ctx.db.patch(d._id, { claude_profile_looks: stale });
    });
    await set(mine, { name: "Fresh" });
    expect(await looks()).toEqual({ "claude-go": { name: "Fresh" } });
  });

  test("a profile id that names an Object property is not taken for a stored look", async () => {
    const { t, set, looks, mine } = await setup();
    await expect(set(mine, { name: "Ghost" }, "constructor")).rejects.toThrow("no Claude provider profile");
    await report(t, [{ id: "constructor", models: [] }]);
    await set(mine, { name: "Ctor" }, "constructor");
    expect(await looks()).toEqual({ constructor: { name: "Ctor" } });
  });
});

describe("the look contract", () => {
  test("defaults derive from the profile id", () => {
    expect(resolveClaudeProfileLook("claude-go")).toEqual({ id: "claude-go", name: "claude-go", icon: "plug", color: null });
    expect(resolveClaudeProfileLook("claude-go", { name: "Go", icon: "cloud", color: "blue" })).toEqual({ id: "claude-go", name: "Go", icon: "cloud", color: "blue" });
  });

  test("a stored look read back keeps only keys it knows", () => {
    expect(resolveClaudeProfileLook("p", { name: "ok", icon: "nope", color: "red" } as any)).toEqual({ id: "p", name: "ok", icon: "plug", color: null });
  });

  test("a change that empties the look drops the entry", () => {
    expect(applyClaudeProfileLookChange({ name: "A" }, { name: "" })).toBeNull();
  });

  test("a model shows its id, with the name beside it only when it differs", () => {
    expect(claudeProfileModelLabel({ id: "glm-5.4" })).toEqual({ id: "glm-5.4", name: null });
    expect(claudeProfileModelLabel({ id: "glm-5.4", name: "glm-5.4" })).toEqual({ id: "glm-5.4", name: null });
    expect(claudeProfileModelLabel({ id: "k", name: "Kimi" })).toEqual({ id: "k", name: "Kimi" });
  });

  test("a profile counts only on a machine that can launch it", () => {
    const device = { claude_profiles: { hash: "a", collected_at: 1, can_launch: true, profiles: PROFILES } };
    expect(launchableClaudeProfileFor(device, "work")?.id).toBe("work");
    expect(launchableClaudeProfileFor(device, "gone")).toBeUndefined();
    expect(launchableClaudeProfileFor({ claude_profiles: { ...device.claude_profiles, can_launch: undefined } }, "work")).toBeUndefined();
    expect(launchableClaudeProfileFor(device, null)).toBeUndefined();
  });

  test("the pick a machine can start: the profile it has, a model its profile lists, else the defaults", () => {
    const device = { claude_profiles: { hash: "a", collected_at: 1, can_launch: true, profiles: PROFILES } };
    expect(launchClaudeProfilePick(device, "claude-go", "kimi-k3.1-pro")).toEqual({ profile: "claude-go", model: "kimi-k3.1-pro" });
    expect(launchClaudeProfilePick(device, "claude-go", "gpt-9")).toEqual({ profile: "claude-go", model: null });
    expect(launchClaudeProfilePick(device, "claude-go", null)).toEqual({ profile: "claude-go", model: null });
    expect(launchClaudeProfilePick(device, "gone", "kimi-k3.1-pro")).toEqual({ profile: null, model: null });
    expect(launchClaudeProfilePick(null, "claude-go", "kimi-k3.1-pro")).toEqual({ profile: null, model: null });
  });
});

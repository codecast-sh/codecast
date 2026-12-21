// A person's name, icon and color for a Codex (or OpenCode) profile on one machine:
// one field on the device row keyed by agent then profile id, validated against that
// agent's own report, owner-only, and never disturbed by the daemon's reports.

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { agentProfilesWithLooks, launchAgentProfilePick, agentProfileRowsOffered } from "@codecast/shared/contracts/agentProfile";

const CODEX = [{ id: "work", models: [{ id: "gpt-6-astra", name: "Astra" }] }, { id: "Home", models: [] }];
const OPENCODE = [{ id: "go", models: [] }];

async function setup() {
  const t = convexTest(schema, allModules);
  const [mine, other] = await t.run(async (ctx) => {
    const mine = await ctx.db.insert("users", { name: "Me" });
    const other = await ctx.db.insert("users", { name: "Other" });
    await ctx.db.insert("devices", {
      user_id: mine, device_id: "laptop", label: "laptop", platform: "darwin", last_seen: Date.now(), local_project_roots: [],
      codex_profiles: { hash: "a", collected_at: 1, can_launch: true, profiles: CODEX },
      opencode_profiles: { hash: "b", collected_at: 1, can_launch: true, profiles: OPENCODE },
      claude_profile_looks: { "claude-go": { name: "Go" } },
    });
    return [mine, other];
  });
  const as = (u: typeof mine) => t.withIdentity({ subject: `${u}|session` });
  const set = (u: typeof mine, change: Record<string, string>, profile = "work", agent = "codex", device = "laptop") =>
    as(u).mutation(api.dispatch.dispatch, { action: "setAgentProfileLook", args: [device, agent, profile, change] });
  const row = () => t.run(async (ctx) => (await ctx.db.query("devices").first())!);
  const looks = async () => (await row()).agent_profile_looks ?? undefined;
  return { t, mine, other, as, set, row, looks };
}

describe("setAgentProfileLook", () => {
  test("stores a look under its agent and clears it again, down to no field at all", async () => {
    const { set, looks, mine } = await setup();
    await set(mine, { name: "  Work   login ", icon: "cloud", color: "Blue" });
    expect(await looks()).toEqual({ codex: { work: { name: "Work login", icon: "cloud", color: "blue" } } });
    await set(mine, { icon: "" });
    expect(await looks()).toEqual({ codex: { work: { name: "Work login", color: "blue" } } });
    await set(mine, { name: "", color: "" });
    expect(await looks()).toBeUndefined();
  });

  test("an agent's looks and Claude's are separate fields that do not disturb each other", async () => {
    const { set, looks, row, mine } = await setup();
    await set(mine, { color: "cyan" }, "work", "codex");
    await set(mine, { color: "orange" }, "go", "opencode");
    expect(await looks()).toEqual({ codex: { work: { color: "cyan" } }, opencode: { go: { color: "orange" } } });
    await set(mine, { color: "" }, "work", "codex");
    expect(await looks()).toEqual({ opencode: { go: { color: "orange" } } });
    expect((await row()).claude_profile_looks).toEqual({ "claude-go": { name: "Go" } });
  });

  test("an unknown icon or color is refused and nothing is stored", async () => {
    const { set, looks, mine } = await setup();
    await expect(set(mine, { icon: "rocket-ship" })).rejects.toThrow("Pick an icon");
    await expect(set(mine, { color: "#ff0000" })).rejects.toThrow("Pick a color");
    expect(await looks()).toBeUndefined();
  });

  test("only the owner, only for a profile that agent's daemon reports on that machine", async () => {
    const { set, looks, mine, other } = await setup();
    await expect(set(other, { name: "Mine now" })).rejects.toThrow("Unknown device");
    await expect(set(mine, { name: "x" }, "work", "codex", "tablet")).rejects.toThrow("Unknown device");
    await expect(set(mine, { name: "Ghost" }, "ghost")).rejects.toThrow('no codex profile "ghost"');
    await expect(set(mine, { name: "Wrong agent" }, "go", "codex")).rejects.toThrow("no codex profile");
    await expect(set(mine, { name: "Bad" }, "../x")).rejects.toThrow("Unknown codex profile");
    await expect(set(mine, { name: "Claude" }, "work", "claude")).rejects.toThrow("Unknown agent");
    await expect(set(mine, { name: "Ctor" }, "constructor")).rejects.toThrow("no codex profile");
    expect(await looks()).toBeUndefined();
  });

  test("a look survives the daemon's next report and is served with the roster", async () => {
    const { t, set, mine, as } = await setup();
    await set(mine, { name: "Work", color: "green" });
    await t.run(async (ctx) => {
      const d = (await ctx.db.query("devices").first())!;
      await ctx.db.patch(d._id, { codex_profiles: { hash: "c", collected_at: 2, can_launch: true, profiles: CODEX } });
    });
    const roster = await as(mine).query(api.devices.listDevices, {});
    expect(roster.find((d: any) => d.device_id === "laptop")?.agent_profile_looks).toEqual({ codex: { work: { name: "Work", color: "green" } } });
  });

  test("a look for a profile the machine stopped reporting goes on the next change", async () => {
    const { t, set, looks, mine } = await setup();
    await set(mine, { name: "Work" }, "work");
    await set(mine, { name: "Home" }, "Home");
    await t.run(async (ctx) => {
      const d = (await ctx.db.query("devices").first())!;
      await ctx.db.patch(d._id, { codex_profiles: { hash: "d", collected_at: 3, can_launch: true, profiles: CODEX.slice(0, 1) } });
    });
    await set(mine, { color: "blue" }, "work");
    expect(await looks()).toEqual({ codex: { work: { name: "Work", color: "blue" } } });
  });
});

describe("the agent profile contract", () => {
  const device = { codex_profiles: { hash: "a", collected_at: 1, can_launch: true, profiles: CODEX }, agent_profile_looks: { codex: { work: { name: "Work", icon: "cloud" as const } } } };

  test("profiles come with their looks resolved, in the machine's order", () => {
    expect(agentProfilesWithLooks(device, "codex").map((p) => [p.id, p.name, p.icon, p.color])).toEqual([["work", "Work", "cloud", null], ["Home", "Home", "plug", null]]);
    expect(agentProfilesWithLooks(device, "opencode")).toEqual([]);
    expect(agentProfilesWithLooks(null, "codex")).toEqual([]);
  });

  test("the pick a machine can start: the profile it has, a model that profile lists, else the default account", () => {
    expect(launchAgentProfilePick(device, "codex", "work", "gpt-6-astra")).toEqual({ profile: "work", model: "gpt-6-astra" });
    expect(launchAgentProfilePick(device, "codex", "work", "gpt-9")).toEqual({ profile: "work", model: null });
    expect(launchAgentProfilePick(device, "codex", "gone", "gpt-6-astra")).toEqual({ profile: null, model: null });
    expect(launchAgentProfilePick(device, "opencode", "work", null)).toEqual({ profile: null, model: null });
    expect(launchAgentProfilePick({ codex_profiles: { ...device.codex_profiles, can_launch: undefined } }, "codex", "work", null)).toEqual({ profile: null, model: null });
  });

  test("rows are offered on a new session only, on a machine that can launch a profile", () => {
    expect(agentProfileRowsOffered(device, "codex", false)).toBe(true);
    expect(agentProfileRowsOffered(device, "codex", true)).toBe(false);
    expect(agentProfileRowsOffered(device, "opencode", false)).toBe(false);
    expect(agentProfileRowsOffered(null, "codex", false)).toBe(false);
  });
});

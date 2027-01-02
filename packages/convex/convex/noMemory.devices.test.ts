import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { deviceSettingsValidator } from "./deviceSettingsShared";
import { noMemoryRefusal } from "./sessionLaunch";
import { isNoMemoryRefusal } from "@codecast/shared/contracts/noMemoryLaunch";

setDefaultTimeout(120_000);

// A session without memory goes only to a machine whose daemon says it can start one. An older daemon has no code that
// reads the flag, so it would start the session with memory and answer with a plain success.

const TOKEN = "no-memory-device-token";
const ROOT = "/Users/me/app";

async function setup() {
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx) => {
    const now = Date.now();
    const user = await ctx.db.insert("users", { name: "U" });
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
    const device = (device_id: string, label: string, settings?: Record<string, unknown>) => ctx.db.insert("devices", { user_id: user, device_id, label, platform: "darwin", last_seen: now, local_project_roots: [ROOT], ...(settings ? { settings } : {}) } as any);
    await device("new-mac", "new mac", { no_memory_launch: true });
    await device("old-mac", "old mac");
    await device("old-settings", "older settings", { stable_mode: "off" });
    return user;
  });
  const spawn = (device: string, more: Record<string, unknown> = {}) => t.mutation((api as any).spawn.createSessionFromCli, { api_token: TOKEN, agent_type: "claude_code", project_path: ROOT, git_root: ROOT, device, prompt: "go", ...more });
  const written = () => t.run(async (ctx) => (await ctx.db.query("conversations").collect()).length + (await ctx.db.query("daemon_commands").collect()).length);
  const commands = () => t.run(async (ctx) => ctx.db.query("daemon_commands").collect()) as Promise<any[]>;
  return { t, user, spawn, written, commands };
}

describe("cast spawn --no-memory", () => {
  test("refuses a machine that does not say it can, names it, and queues nothing", async () => {
    const s = await setup();
    await expect(s.spawn("old-mac", { no_memory: true })).rejects.toThrow("old mac cannot start a session without memory yet. If its Codecast is older, update it there and try again. If that machine uses this server as an extra server, no version can do it yet.");
    expect(await s.written()).toBe(0);
  });

  test("refuses a machine whose settings say nothing about it", async () => {
    const s = await setup();
    await expect(s.spawn("old-settings", { no_memory: true })).rejects.toThrow("older settings cannot start");
    expect(await s.written()).toBe(0);
  });

  test("starts on a machine that says it can, and an ordinary spawn goes anywhere", async () => {
    const s = await setup();
    await s.spawn("new-mac", { no_memory: true });
    await s.spawn("old-mac");
    const starts = (await s.commands()).filter((c) => c.command === "start_session");
    expect(starts.map((c) => c.target_device_id).sort()).toEqual(["new-mac", "old-mac"]);
    expect(JSON.parse(starts.find((c) => c.target_device_id === "new-mac")!.args).no_memory).toBe(true);
    expect("no_memory" in JSON.parse(starts.find((c) => c.target_device_id === "old-mac")!.args)).toBe(false);
  });

  test("a session that is without memory only by its spawner is refused the same way", async () => {
    const s = await setup();
    const quiet = await s.spawn("new-mac", { no_memory: true });
    await expect(s.spawn("old-mac", { spawner_session: quiet.conversation_id })).rejects.toThrow("old mac cannot start");
  });
});

describe("moving or relaunching a session that is without memory", () => {
  async function quietSession() {
    const s = await setup();
    const made = await s.spawn("new-mac", { no_memory: true });
    const id = made.conversation_id;
    await s.t.run(async (ctx) => { await ctx.db.patch(id, { session_id: "sess-q", owner_device_id: "new-mac", status: "active" } as any); });
    return { ...s, id };
  }
  const updateText = "cannot start a session without memory yet";

  test("a move onto an older machine is refused and leaves the session where it is", async () => {
    const s = await quietSession();
    await expect(s.t.mutation((api as any).devices.moveSessionToDevice, { api_token: TOKEN, conversation_id: s.id, owner_device_id: "old-mac", project_path: ROOT })).rejects.toThrow(updateText);
    expect((await s.t.run(async (ctx) => ctx.db.get(s.id)) as any).owner_device_id).toBe("new-mac");
  });

  test("a reassign onto an older machine is refused", async () => {
    const s = await quietSession();
    await expect(s.t.mutation((api as any).devices.reassignToDevice, { api_token: TOKEN, conversation_id: s.id, device_id: "old-mac" })).rejects.toThrow(updateText);
  });

  test("a fork of it, which lands on its machine, is refused there and writes nothing", async () => {
    const s = await quietSession();
    await s.t.run(async (ctx) => { await ctx.db.patch(s.id, { owner_device_id: "old-mac", project_path: ROOT } as any); });
    const before = await s.written();
    await expect(s.t.mutation((api as any).conversations.forkFromMessage, { api_token: TOKEN, conversation_id: s.id })).rejects.toThrow(updateText);
    expect(await s.written()).toBe(before);
  });

  test("a relaunch aimed at an older machine and a handoff from one are refused, an ordinary session is not", async () => {
    const s = await quietSession();
    const out = await s.t.run(async (ctx) => {
      const { requireClaudeProfileRestart, claudeProfileRestartRefusal } = await import("./sessionLaunch");
      const conv = (await ctx.db.get(s.id)) as any;
      const plain = await ctx.db.insert("conversations", { user_id: s.user, agent_type: "claude_code", status: "active", owner_device_id: "old-mac" } as any);
      const plainConv = (await ctx.db.get(plain)) as any;
      const restart = await requireClaudeProfileRestart(ctx, conv, "old-mac").then(() => "ok", (e: Error) => e.message);
      const restartPlain = await requireClaudeProfileRestart(ctx, plainConv, "old-mac").then(() => "ok", (e: Error) => e.message);
      const handoff = await claudeProfileRestartRefusal(ctx, { ...conv, owner_device_id: "old-mac" });
      const handoffNew = await claudeProfileRestartRefusal(ctx, conv);
      return { restart, restartPlain, handoff, handoffNew };
    });
    expect(out.restart).toContain(updateText);
    expect(out.restartPlain).toBe("ok");
    expect(out.handoff).toContain(updateText);
    expect(out.handoffNew).toBeNull();
  });
});

describe("what a daemon reports", () => {
  test("no_memory_launch is a setting the heartbeat accepts", () => {
    expect(Object.keys((deviceSettingsValidator as any).fields)).toContain("no_memory_launch");
  });
});

// A machine the server holds no row for is "That machine" in the refusal, never its raw device id, and the phone's one test for the
// refusal (isNoMemoryRefusal, offering "Start with memory") recognises what the server writes.
describe("the refusal's own words", () => {
  test("a machine with no row, or a row with no name, is \"That machine\", never the raw id", () => {
    for (const device of [null, undefined, { device_id: "dev-9f3a-raw", settings: {} }]) {
      const text = noMemoryRefusal(device, true, "dev-9f3a-raw")!;
      expect(text).toStartWith("That machine cannot start a session without memory yet.");
      expect(text).not.toContain("dev-9f3a-raw");
    }
  });
  test("a named machine is named, and the phone's test recognises the sentence", () => {
    const text = noMemoryRefusal({ display_name: "Studio", settings: {} }, true, "d1")!;
    expect(text).toStartWith("Studio cannot start");
    expect(isNoMemoryRefusal(text)).toBe(true);
    expect(noMemoryRefusal({ display_name: "Studio", settings: { no_memory_launch: true } }, true, "d1")).toBeNull();
    expect(noMemoryRefusal(null, false, "d1")).toBeNull();
  });
});

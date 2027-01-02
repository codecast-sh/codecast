import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { getMyPendingCommands } from "./users";
import { api } from "./_generated/api";
import { listOnlineDevices } from "./ccAccountsShared";

setDefaultTimeout(30_000);

// A machine reserved for one job (devices.reserved_for) takes work only by
// name: it never claims a broadcast start, never adopts an offline owner's
// session, and never sees untargeted work in its command poll.
const TOKEN = "reserved-devices-test-token";

async function seed() {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "me" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: 1, last_used_at: 1 } as any);
    await ctx.db.insert("devices", { user_id: user, device_id: "line-4", label: "Linux - line-4", platform: "linux", last_seen: now, reserved_for: "Union line" } as any);
    await ctx.db.insert("devices", { user_id: user, device_id: "laptop", label: "macOS - laptop", platform: "darwin", last_seen: now - 10 * 60_000 } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: user, session_id: "s-1", agent_type: "claude_code", project_path: "/home/ubuntu/work/union-mobile",
      started_at: now, updated_at: now, message_count: 0, status: "active", owner_device_id: "laptop",
    } as any);
    const fresh = await ctx.db.insert("conversations", {
      user_id: user, session_id: "s-2", agent_type: "claude_code", started_at: now, updated_at: now, message_count: 0, status: "active",
    } as any);
    for (const target of [undefined, "line-4"]) {
      await ctx.db.insert("daemon_commands", { user_id: user, command: "start_session", args: "{}", created_at: now, ...(target ? { target_device_id: target } : {}) } as any);
    }
    await ctx.db.insert("daemon_commands", { user_id: user, command: "status", created_at: now } as any);
    return { user, conv, fresh };
  });
  return { t, ...ids };
}

describe("a reserved machine takes work only by name", () => {
  test("it never adopts an offline owner's session or an unowned one", async () => {
    const { t, conv, fresh } = await seed();
    const takeover = await t.mutation(api.devices.claimConversationForStart, { api_token: TOKEN, conversation_id: conv, device_id: "line-4" });
    expect(takeover.won).toBe(false);
    const broadcast = await t.mutation(api.devices.claimConversationForStart, { api_token: TOKEN, conversation_id: fresh, device_id: "line-4" });
    expect(broadcast.won).toBe(false);
    const owners = await t.run(async (ctx) => [(await ctx.db.get(conv))?.owner_device_id ?? null, (await ctx.db.get(fresh))?.owner_device_id ?? null]);
    expect(owners).toEqual(["laptop", null]);
  });

  test("its poll holds targeted work and device-wide commands, never untargeted starts", async () => {
    const { t } = await seed();
    const seen = await t.query(api.users.getMyPendingCommands, { api_token: TOKEN, device_id: "line-4" });
    expect(seen.map((c: any) => c.command).sort()).toEqual(["start_session", "status"]);
    const unreserved = await t.query(api.users.getMyPendingCommands, { api_token: TOKEN, device_id: "laptop" });
    expect(unreserved.filter((c: any) => c.command === "start_session")).toHaveLength(1);
  });

  // A machine's row moves with every beat, so a poll that read it ran again for each one.
  test("its poll reads the machine's row only while an untargeted start is pending", async () => {
    const { t, user } = await seed();
    const tablesRead = () => t.run(async (ctx) => {
      const read = new Set<string>();
      const db = new Proxy(ctx.db, { get: (of: any, key) => key === "query" ? (table: string) => { read.add(table); return of.query(table); } : typeof of[key] === "function" ? of[key].bind(of) : of[key] });
      await (getMyPendingCommands as any)._handler({ ...ctx, db }, { api_token: TOKEN, device_id: "line-4" });
      return [...read];
    });
    expect(await tablesRead()).toContain("devices");
    await t.run(async (ctx) => {
      for (const c of await ctx.db.query("daemon_commands").withIndex("by_user_pending", (q) => q.eq("user_id", user)).collect()) {
        if (c.command === "start_session" && !c.target_device_id) await ctx.db.patch(c._id, { executed_at: 1 });
      }
    });
    expect(await tablesRead()).not.toContain("devices");
  });

  // A command for one machine re-ran the poll of every machine on the account, because each read them all.
  test("a poll reads its own machine's commands and the untargeted ones, oldest first", async () => {
    const { t, user } = await seed();
    await t.run(async (ctx) => {
      for (const target of ["laptop", undefined, "laptop", "line-4"]) {
        await ctx.db.insert("daemon_commands", { user_id: user, command: "status", args: JSON.stringify(target ?? "any"), created_at: Date.now(), ...(target ? { target_device_id: target } : {}) } as any);
      }
    });
    const { read, seen } = await t.run(async (ctx) => {
      const read: any[] = [];
      const noting = (query: any): any => new Proxy(query, { get: (of, key) => key === "collect" ? async () => { const rows = await of.collect(); read.push(...rows); return rows; } : typeof of[key] === "function" ? (...a: any[]) => noting(of[key](...a)) : of[key] });
      const db = new Proxy(ctx.db, { get: (of: any, key) => key === "query" ? (table: string) => table === "daemon_commands" ? noting(of.query(table)) : of.query(table) : typeof of[key] === "function" ? of[key].bind(of) : of[key] });
      const seen = await (getMyPendingCommands as any)._handler({ ...ctx, db }, { api_token: TOKEN, device_id: "laptop" });
      return { read: read.map((c) => c.target_device_id ?? "any"), seen: seen.map((c: any) => c.args ?? "none") };
    });
    expect(read).not.toContain("line-4");
    expect(seen).toEqual(["{}", "none", '"laptop"', '"any"', '"laptop"']);
    // A daemon that does not name its machine still sees everything.
    expect(await t.query(api.users.getMyPendingCommands, { api_token: TOKEN })).toHaveLength(7);
  });

  test("opening it again lets it claim like any machine", async () => {
    const { t, fresh } = await seed();
    expect(await t.mutation(api.deviceReservation.setDeviceReservation, { api_token: TOKEN, device_id: "line-4", purpose: "  " })).toEqual({ reserved_for: null });
    const claim = await t.mutation(api.devices.claimConversationForStart, { api_token: TOKEN, conversation_id: fresh, device_id: "line-4" });
    expect(claim.won).toBe(true);
    expect(await t.mutation(api.deviceReservation.setDeviceReservation, { api_token: TOKEN, device_id: "line-4", purpose: "  Union   line " })).toEqual({ reserved_for: "Union line" });
  });
});

describe("the machine that runs an account switch", () => {
  async function primaryAmong(devices: Array<Record<string, unknown>>) {
    const t = convexTest(schema, allModules);
    const now = Date.now();
    return t.run(async (ctx) => {
      const user = await ctx.db.insert("users", { name: "me" } as any);
      for (const d of devices) await ctx.db.insert("devices", { user_id: user, platform: "darwin", last_seen: now, ...d } as any);
      return (await listOnlineDevices(ctx, user, now)).primary?.device_id ?? null;
    });
  }

  test("prefers an unreserved local machine", async () => {
    expect(await primaryAmong([
      { device_id: "own", reserved_for: "my own work", cc_accounts: { active_email: "a@x.com", profiles: [] } },
      { device_id: "open", last_seen: Date.now() - 30_000 },
    ])).toBe("open");
  });

  test("falls back to a reserved one with a signed-in account when every local is reserved", async () => {
    expect(await primaryAmong([
      { device_id: "intern", reserved_for: "needs-claude-login", cc_accounts: { profiles: [] } },
      { device_id: "own", reserved_for: "my own work", last_seen: Date.now() - 30_000, cc_accounts: { active_email: "a@x.com", profiles: [] } },
      { device_id: "ci", reserved_for: "ci: pool", cc_accounts: { active_email: "a@x.com", profiles: [] } },
      { device_id: "cloud", is_remote: true },
    ])).toBe("own");
  });

  test("never a CI machine", async () => {
    expect(await primaryAmong([{ device_id: "ci", reserved_for: "ci: pool" }])).toBeNull();
  });
});

describe("an account switch with every local machine reserved", () => {
  test("runs on the signed-in reserved Mac and leaves an offline machine's sessions where they are", async () => {
    const t = convexTest(schema, allModules);
    const now = Date.now();
    const profiles = [{ name: "work", email: "work@x.com" }, { name: "spare", email: "spare@x.com" }];
    const conv = await t.run(async (ctx) => {
      const user = await ctx.db.insert("users", { name: "me" } as any);
      await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: 1, last_used_at: 1 } as any);
      await ctx.db.insert("devices", { user_id: user, device_id: "own", platform: "darwin", last_seen: now, reserved_for: "my own work", cc_accounts: { active_email: "work@x.com", profiles } } as any);
      await ctx.db.insert("devices", { user_id: user, device_id: "intern", platform: "darwin", last_seen: now, reserved_for: "needs-claude-login", cc_accounts: { profiles } } as any);
      await ctx.db.insert("devices", { user_id: user, device_id: "gone", platform: "darwin", last_seen: now - 60 * 60_000, cc_accounts: { active_email: "work@x.com", profiles } } as any);
      return ctx.db.insert("conversations", {
        user_id: user, session_id: "s-gone", agent_type: "claude_code", status: "active", started_at: now, updated_at: now, message_count: 2,
        owner_device_id: "gone", pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: now - 60_000,
      } as any);
    });
    const res = await t.mutation(api.accountSwitch.requestAccountSwitch, { api_token: TOKEN, email: "spare@x.com" });
    const commands = await t.run((ctx) => ctx.db.query("daemon_commands").collect()) as any[];
    const switches = commands.filter((c) => c.command === "switch_account");
    expect(switches.map((c) => c.target_device_id)).toEqual(["own"]);
    expect(JSON.stringify(switches.map((c) => c.args))).not.toContain(conv);
    expect(res.devices).toBe(1);
  });
});

test("the list of sessions a kept machine lets go on is read back with the machine", async () => {
  const { t, conv } = await seed();
  const set = (args: Record<string, unknown>) => t.mutation(api.deviceReservation.setDeviceReservation, { api_token: TOKEN, device_id: "line-4", ...args } as any);
  const row = async () => (await t.query(api.devices.listDevices, { api_token: TOKEN })).find((d: any) => d.device_id === "line-4");
  await t.run(async (ctx) => { await ctx.db.patch(conv, { owner_device_id: "line-4" }); });
  await set({ purpose: "records, for a test" });
  expect((await row())?.records_allow).toBeUndefined();
  await set({ allow: [{ conversation_id: conv, move: true }] });
  expect(await row()).toMatchObject({ reserved_for: "records, for a test", records_allow: [{ conversation_id: conv, move: true }] });
  // The same session with and without `move`, in either order, is refused and the list before it stands.
  const [plain, move] = [{ conversation_id: conv }, { conversation_id: conv, move: true }];
  for (const allow of [[plain, move], [move, plain]]) {
    await expect(set({ allow })).rejects.toThrow("on that list twice");
    expect((await row())?.records_allow).toEqual([move]);
  }
});

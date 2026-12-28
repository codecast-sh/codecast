// Every switch_account command says where it came from (switchOriginOf, ct-120690). Two switches on one machine on
// Dec 28 2026 could not be told apart without the server's log. The machine prints the command's `cause` on its own
// log lines, so that is where the origin goes.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Glob } from "bun";
import { join } from "node:path";
import { convexTest } from "convex-test";
import { hashToken } from "@platform/auth/convex";
import { anyApi } from "convex/server";
import schema from "./schema";
import { autoSwitchCheck } from "./accountSwitch";
import { makeFakeDb } from "./testDb";
import { allModules } from "./testModules.testkit";

const TOKEN = "r".repeat(64);

async function setup() {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Ana" } as any);
    const other = await ctx.db.insert("users", { name: "Bo" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    await ctx.db.insert("devices", {
      user_id: user, device_id: "dev-1", last_seen: now, first_seen: now, label: "Mac", platform: "darwin", hostname: "mac",
      cc_accounts: { active_email: "a@example.com", profiles: [{ name: "pool-a", email: "a@example.com" }, { name: "pool-b", email: "b@example.com" }] },
    } as any);
    const conv = (user_id: any, session_id: string) => ctx.db.insert("conversations", {
      user_id, session_id, agent_type: "claude_code", status: "active", started_at: now, updated_at: now, message_count: 2, is_private: true, owner_device_id: "dev-1",
    } as any);
    return { user, mine: await conv(user, "s-mine"), foreign: await conv(other, "s-foreign") };
  });
  const commands = async () => (await t.run((ctx) => ctx.db.query("daemon_commands").collect()) as any[]).filter((c) => c.command === "switch_account");
  const cause = async () => JSON.parse((await commands()).at(-1).args).cause;
  return { t, now, ids, cause, commands };
}

const swap = { profile: "pool-b", continue_blocked: false };

describe("where a switch came from", () => {
  test("a person in the app, whatever the call claims", async () => {
    const s = await setup();
    await s.t.withIdentity({ subject: `${s.ids.user}|session` }).mutation(anyApi.accountSwitch.requestAccountSwitch, { ...swap, from_session: "s-mine" });
    expect(await s.cause()).toBe("app");
  });

  test("cast in a session names that session", async () => {
    const s = await setup();
    for (const ref of ["s-mine", String(s.ids.mine)]) {
      await s.t.mutation(anyApi.accountSwitch.requestAccountSwitch, { api_token: TOKEN, ...swap, from_session: ref });
      expect(await s.cause()).toBe(`cast in ${String(s.ids.mine).slice(0, 7)}`);
    }
  });

  test("cast without a session, with an unknown one or with somebody else's says only cast", async () => {
    const s = await setup();
    for (const from_session of [undefined, "nobody", "s-foreign", String(s.ids.foreign)]) {
      await s.t.mutation(anyApi.accountSwitch.requestAccountSwitch, { api_token: TOKEN, ...swap, ...(from_session ? { from_session } : {}) });
      expect(await s.cause()).toBe("cast");
    }
    expect(await s.commands()).toHaveLength(4);
  });

  test("the other account commands carry it too", async () => {
    const s = await setup();
    await s.t.mutation(anyApi.accountSwitch.requestUsageRefresh, { api_token: TOKEN });
    expect(await s.cause()).toBe("cast");
    await s.t.withIdentity({ subject: `${s.ids.user}|session` }).mutation(anyApi.accountSwitch.saveAccountProfile, { name: "pool-c" });
    expect(await s.cause()).toBe("app");
  });

  test("nobody can write the origin themselves", async () => {
    const s = await setup();
    for (const field of ["cause", "origin"]) {
      await expect(s.t.mutation(anyApi.accountSwitch.requestAccountSwitch, { api_token: TOKEN, ...swap, [field]: "app" })).rejects.toThrow();
    }
    expect(await s.commands()).toHaveLength(0);
  });

  test("the automatic limit check names itself", async () => {
    const now = Date.now();
    const profile = (name: string, percent: number) => ({
      name, email: `${name}@example.com`, token: { expires_at: now + 86_400_000 },
      usage: { fetched_at: now - 10_000, session: { percent, resets_at: now + 3_600_000 }, week: { percent: 5, resets_at: now + 86_400_000 } },
    });
    const tables: Record<string, any[]> = {
      devices: [{
        _id: "devices_primary", user_id: "users_owner", device_id: "mac", last_seen: now, cc_auto_switch: true, cc_recovery_ask: false, cc_auto_switch_state: {},
        cc_accounts: { active_email: "pool-a@example.com", active_since: now - 7_200_000, profiles: [profile("pool-a", 100), profile("pool-b", 5)] },
      }],
      conversations: [{
        _id: "conversations_parked", user_id: "users_owner", session_id: "session-parked", owner_device_id: "mac", agent_type: "claude_code",
        cc_account: "pool-a", pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: now - 60_000, updated_at: now - 60_000,
      }],
      daemon_commands: [], pending_messages: [],
    };
    const ctx = { db: makeFakeDb(tables), scheduler: { async runAt() {}, async runAfter() {} } };
    expect(await (autoSwitchCheck as any)._handler(ctx, { user_id: "users_owner" })).toMatchObject({ acted: "switch" });
    expect(tables.daemon_commands.map((c) => JSON.parse(c.args).cause)).toEqual(["automatic: limit check"]);
  });
});

// The helper is the only writer, so a new kind of switch cannot be queued without an origin.
test("nothing queues a switch_account command around insertSwitchCommand", () => {
  const writers: string[] = [];
  for (const file of new Glob("**/*.ts").scanSync(import.meta.dir)) {
    if (/\.test\.ts$|testkit|_generated/.test(file)) continue;
    const text = readFileSync(join(import.meta.dir, file), "utf8");
    if (/command: "switch_account"/.test(text)) writers.push(file);
  }
  expect(writers).toEqual(["lib/switchCommands.ts"]);
});

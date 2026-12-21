import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { requestAccountSwitch } from "./accountSwitch";
import { makeFakeDb } from "./testDb";

afterEach(() => setSystemTime());

// 2026-12-16: agents picking switch targets from a view that showed pool
// accounts as unmeasured moved one host's fleet onto three spent accounts in
// 25 minutes. A named target the server's meter shows as full is refused, and
// the refusal names the accounts that have room.
function fixture() {
  const now = Date.parse("2026-12-16T22:01:00.000Z");
  setSystemTime(new Date(now));
  const week = (percent: number) => ({ fetched_at: now - 60_000, weekly: { percent, resets_at: now + 20 * 3_600_000 } });
  const device = {
    _id: "devices_primary", user_id: "users_owner", device_id: "mac", last_seen: now,
    cc_accounts: {
      active_email: "peter@example.com",
      profiles: [
        { name: "peter", email: "peter@example.com", usage: week(52) },
        { name: "claude7", email: "claude7@example.com", usage: week(100) },
        { name: "james", email: "james@example.com", usage: week(1) },
      ],
    },
  };
  const conversation = {
    _id: "conversations_parked", user_id: "users_owner", session_id: "s1", owner_device_id: "mac",
    agent_type: "claude_code", pending_api_error: true, pending_api_error_kind: "limit",
    pending_api_error_at: now - 30_000, updated_at: now - 30_000,
  };
  const tables: Record<string, any[]> = { devices: [device], conversations: [conversation], daemon_commands: [], pending_messages: [] };
  const ctx = {
    db: makeFakeDb(tables),
    scheduler: { async runAt() {}, async runAfter() {} },
    auth: { async getUserIdentity() { return { subject: "users_owner|session" }; } },
  };
  const request = (args: Record<string, unknown>) => (requestAccountSwitch as any)._handler(ctx, args);
  return { tables, request };
}

describe("a manual switch onto a spent account", () => {
  test("is refused when the caller asks for it, naming the accounts with room", async () => {
    const f = fixture();
    await expect(f.request({ profile: "claude7", refuse_spent: true })).rejects.toThrow(/claude7@example\.com has no room.*Accounts with room: james \(1% used\)/);
    expect(f.tables.daemon_commands).toHaveLength(0);
  });

  test("the CLI's dry-run probe reports the refusal before it asks to confirm", async () => {
    const f = fixture();
    await expect(f.request({ profile: "claude7", refuse_spent: true, dry_run: true })).rejects.toThrow(/has no room/);
  });

  test("a caller that does not ask (the app's pickers, host setup) switches as before", async () => {
    const f = fixture();
    await f.request({ profile: "claude7" });
    expect(f.tables.daemon_commands.length).toBeGreaterThan(0);
  });

  test("an account with room switches with the refusal on", async () => {
    const f = fixture();
    await f.request({ profile: "james", refuse_spent: true });
    expect(f.tables.daemon_commands.length).toBeGreaterThan(0);
  });
});

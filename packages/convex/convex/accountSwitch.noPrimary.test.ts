import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { requestAccountSwitch } from "./accountSwitch";
import { makeFakeDb } from "./testDb";

afterEach(() => setSystemTime());

// 2026-12-20: Ashot's Main Mac went offline at about 06:30Z and every
// `cast accounts use <profile> --continue` failed with "No online daemon on a
// primary (non-remote) device" for the rest of the day. The second Mac was
// online but reserved, and the line hosts that owned the parked sessions keep
// their own fleet store and could have switched themselves. A reserved Mac
// signed in to an account now runs the switch as the primary without
// reclaiming the laptop's sessions; with no local Mac online at all, each
// online owner switches its own sessions.
function fixture() {
  const now = Date.parse("2026-12-20T13:00:00.000Z");
  setSystemTime(new Date(now));
  const week = (percent: number) => ({ fetched_at: now - 60_000, weekly: { percent, resets_at: now + 5 * 86_400_000 } });
  const mainMac = {
    _id: "devices_main", user_id: "users_owner", device_id: "main-mac", label: "Ashot Main Mac", last_seen: now - 6 * 3_600_000,
    cc_accounts: { active_email: "ashot@example.com", profiles: [{ name: "ashot", email: "ashot@example.com", usage: week(10) }] },
  };
  const secondMac = {
    _id: "devices_second", user_id: "users_owner", device_id: "second-mac", label: "Ashot Second Mac", last_seen: now,
    reserved_for: "No Union line work while its Wi-Fi is lossy",
    cc_accounts: { active_email: "ashot@example.com", profiles: [{ name: "ashot", email: "ashot@example.com", usage: week(10) }] },
  };
  const lineHost = {
    _id: "devices_line", user_id: "users_owner", device_id: "union-line-1", label: "union-line-1", last_seen: now,
    is_remote: true, line_slots: [{ id: "slot-1" }], reserved_for: "Union line",
    cc_accounts: {
      fleet_store: true,
      active_email: "claude2@example.com",
      profiles: [
        { name: "pool-claude2", email: "claude2@example.com", usage: week(100) },
        { name: "pool-claude8", email: "claude8@example.com", usage: week(5) },
      ],
    },
  };
  const parked = (id: string, owner: string) => ({
    _id: id, user_id: "users_owner", session_id: `s-${id}`, owner_device_id: owner,
    agent_type: "claude_code", pending_api_error: true, pending_api_error_kind: "limit",
    pending_api_error_at: now - 60_000, updated_at: now - 60_000,
  });
  const tables: Record<string, any[]> = {
    devices: [mainMac, secondMac, lineHost],
    conversations: [parked("conversations_line", "union-line-1"), parked("conversations_laptop", "main-mac")],
    daemon_commands: [],
    pending_messages: [],
  };
  const ctx = {
    db: makeFakeDb(tables),
    scheduler: { async runAt() {}, async runAfter() {} },
    auth: { async getUserIdentity() { return { subject: "users_owner|session" }; } },
  };
  const request = (args: Record<string, unknown>) => (requestAccountSwitch as any)._handler(ctx, args);
  const commands = () => tables.daemon_commands.map((c) => ({ device: c.target_device_id, ...JSON.parse(c.args) }));
  return { tables, request, commands };
}

describe("a switch while no primary daemon is online", () => {
  test("runs on the line host that owns the parked session, under its own name for the account", async () => {
    const f = fixture();
    const res = await f.request({ profile: "pool-claude8", refuse_spent: true });
    expect(res.devices).toBe(1);
    expect(f.commands()).toEqual([
      expect.objectContaining({ device: "union-line-1", profile: "pool-claude8", conversation_ids: ["conversations_line"] }),
    ]);
  });

  test("leaves the offline laptop's parked session where it is", async () => {
    const f = fixture();
    await f.request({ profile: "pool-claude8" });
    expect(f.commands().flatMap((c) => c.conversation_ids)).not.toContain("conversations_laptop");
    const laptopRow = f.tables.conversations.find((c) => c._id === "conversations_laptop");
    expect(laptopRow.cc_account).toBeUndefined();
  });

  test("never moves a line host onto a personal account it does not hold", async () => {
    const f = fixture();
    f.tables.devices.find((d) => d.device_id === "second-mac").last_seen = Date.now() - 6 * 3_600_000;
    await expect(f.request({ email: "ashot@example.com" })).rejects.toThrow(/No online device has the account.*missing on union-line-1.*Ashot Main Mac stay parked/);
    expect(f.tables.daemon_commands).toHaveLength(0);
  });

  test("when only the offline laptop owns parked sessions, the error names it rather than an unsaved account", async () => {
    const f = fixture();
    f.tables.devices.find((d) => d.device_id === "second-mac").last_seen = Date.now() - 6 * 3_600_000;
    f.tables.conversations.splice(0, 1);
    await expect(f.request({ email: "ashot@example.com" })).rejects.toThrow(
      /No online machine can run this switch: parked sessions on Ashot Main Mac stay parked while it is offline\. No primary machine is online.*run the switch again once one is back/,
    );
    expect(f.tables.daemon_commands).toHaveLength(0);
  });

  test("a host on the laptop's pushed login is named as waiting for the primary, not as missing the account", async () => {
    const f = fixture();
    f.tables.devices.find((d) => d.device_id === "second-mac").last_seen = Date.now() - 6 * 3_600_000;
    f.tables.conversations.splice(0, 2, {
      ...f.tables.conversations[0], _id: "conversations_cloud", owner_device_id: "cloud-1",
    });
    f.tables.devices.push({
      _id: "devices_cloud", user_id: "users_owner", device_id: "cloud-1", label: "cloud-1", last_seen: Date.now(), is_remote: true,
    });
    const err = await f.request({ email: "ashot@example.com" }).catch((e: Error) => e);
    expect(err.message).toMatch(/No online machine can run this switch: cloud-1 runs on the primary's pushed login/);
    expect(err.message).not.toMatch(/cast accounts save/);
    expect(f.tables.daemon_commands).toHaveLength(0);
  });

  test("the reserved second Mac runs the switch and the offline laptop's sessions stay parked", async () => {
    const f = fixture();
    const res = await f.request({ email: "ashot@example.com" });
    expect(res.devices).toBe(1);
    const commands = f.commands();
    expect(commands.map((c) => c.device)).toEqual(["second-mac"]);
    expect(commands[0].conversation_ids).toEqual([]);
  });

  test("a switch pinned to an offline device is still refused", async () => {
    const f = fixture();
    await expect(f.request({ profile: "pool-claude8", device_id: "main-mac" })).rejects.toThrow(/That device's daemon is offline/);
  });
});

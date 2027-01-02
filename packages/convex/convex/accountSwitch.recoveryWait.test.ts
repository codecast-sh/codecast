import { describe, expect, test } from "bun:test";
import { fixture } from "./accountSwitch.recovery.testkit";
import { FRESH_STOP_GRACE_MS, graceFreshStop } from "./lib/apiErrorPark";
import { RECOVERY_WAIT_SLACK_MS } from "./lib/recoveryWait";

// Which stops the pass vouches for: placement files those dormant and leaves the rest to the person.
describe("the recovery pass says which stops it continues", () => {
  test("a limit stop waits until the pass looks again", async () => {
    const f = fixture();
    f.tables.conversations.push(f.conversation("a", "limit", { cc_account: undefined }));
    const res: any = await f.run();
    expect(res.next_check_at).toBeGreaterThan(f.now);
    expect(f.tables.conversations[0].recovery_until).toBe(res.next_check_at + RECOVERY_WAIT_SLACK_MS);
  });

  test("recovery off gives a stop back to the person", async () => {
    const f = fixture();
    Object.assign(f.device, { cc_auto_continue: false, cc_auto_switch: false, cc_recovery_ask: false });
    f.tables.conversations.push(f.conversation("a", "limit", { recovery_until: f.now + 9e6 }));
    expect(((await f.run()) as any).acted).toBe("off");
    expect(f.tables.conversations[0].recovery_until).toBeUndefined();
  });

  test("a dead login is the person's to sign in, unless a switch can leave it soon", async () => {
    const dead = async (other?: Record<string, unknown>) => {
      const f = fixture();
      const { profiles } = f.device.cc_accounts;
      Object.assign(f.device, { cc_auto_switch: true });
      Object.assign(profiles[0]!, { login_expired_at: f.now - 60_000, token: undefined });
      if (other) profiles.push({ name: "spare", email: "spare@example.com", token: { expires_at: f.now + 86_400_000 }, usage: { fetched_at: f.now - 1_000, session: { percent: 10, resets_at: f.now + 3_600_000 } }, ...other } as any);
      f.tables.conversations.push(f.conversation("a", "auth", { recovery_until: f.now + 9e6 }), f.conversation("b", "limit", { cc_account: undefined }));
      const res: any = await f.run();
      return { acted: res.acted, vouched: f.tables.conversations.map((c) => c.recovery_until !== undefined) };
    };
    const spent = (hours: number) => ({ usage: { fetched_at: Date.now() - 1_000, session: { percent: 100, resets_at: Date.now() + hours * 3_600_000 } } });
    expect(await dead()).toEqual({ acted: "exhausted", vouched: [false, false] });
    expect(await dead({ login_expired_at: Date.now() - 60_000 })).toEqual({ acted: "exhausted", vouched: [false, false] });
    expect(await dead(spent(90))).toEqual({ acted: "exhausted", vouched: [false, false] });
    expect(await dead(spent(9))).toEqual({ acted: "exhausted", vouched: [true, true] });
    expect(await dead(spent(1))).toEqual({ acted: "exhausted", vouched: [true, true] });
    expect(await dead({})).toEqual({ acted: "switch", vouched: [true, true] });
  });

  test("a stop on a machine that is offline is not vouched for", async () => {
    const f = fixture();
    f.tables.conversations.push(f.conversation("here", "limit", { cc_account: undefined }), f.conversation("gone", "limit", { cc_account: undefined, owner_device_id: "asleep" }));
    await f.run();
    expect(f.tables.conversations[0].recovery_until).toBeGreaterThan(f.now);
    expect(f.tables.conversations[1].recovery_until).toBeUndefined();
  });

  test("a Codex session signed out by a login change goes on once the account answers", async () => {
    const run = async (fetched_at: number, minutes = 40) => {
      const f = fixture();
      Object.assign(f.device, { codex_accounts: { active_email: "a@example.com", active_since: f.now - 5 * 3_600_000,
        profiles: [{ name: "a", email: "a@example.com", usage: { fetched_at, session: { percent: 20, resets_at: f.now + 3_600_000 } } }] } });
      const at = f.now - minutes * 60_000;
      f.tables.conversations.push(f.conversation("a", "auth", { agent_type: "codex", cc_account: undefined, pending_api_error_at: at, updated_at: at }));
      return { acted: ((await f.run()) as any).acted, sent: f.tables.pending_messages.length, vouched: f.tables.conversations[0].recovery_until !== undefined };
    };
    expect(await run(Date.now() - 1_000)).toEqual({ acted: "codex_continue", sent: 1, vouched: true });
    // Not read since: it may still be on its way, and after half an hour the person signs in.
    expect(await run(Date.now() - 3_600_000, 5)).toMatchObject({ sent: 0, vouched: true });
    expect(await run(Date.now() - 3_600_000)).toMatchObject({ sent: 0, vouched: false });
  });

  test("a Codex stop is vouched for only while the pass can act on it without the person", async () => {
    const run = async (device: Record<string, unknown>, host?: Record<string, unknown>) => {
      const f = fixture();
      const meter = (percent: number) => ({ fetched_at: f.now - 1_000, session: { percent, resets_at: f.now + 3_600_000 } });
      Object.assign(f.device, {
        codex_accounts: { can_switch: true, active_email: "a@example.com", active_since: f.now - 600_000,
          profiles: [{ name: "a", email: "a@example.com", usage: meter(100) }, { name: "b", email: "b@example.com", usage: meter(5) }] },
        ...device,
      });
      if (host) f.tables.devices.push({ _id: "devices_host", device_id: "host", is_remote: true, user_id: "users_owner", last_seen: f.now, ...host });
      f.tables.conversations.push(f.conversation("a", "limit", { agent_type: "codex", cc_account: undefined, recovery_until: f.now + 9e6, ...(host ? { owner_device_id: "host" } : {}) }));
      const res: any = await f.run();
      return [res.acted, f.tables.conversations[0].recovery_until !== undefined];
    };
    expect(await run({ cc_auto_switch: true, cc_recovery_ask: false })).toEqual(["codex_switch", true]);
    // The switch waits for a yes.
    expect(await run({ cc_auto_switch: false, cc_recovery_ask: true })).toEqual(["codex_proposed", false]);
    // One kept for its records is vouched for like any other; one with no meter that has had its one try is not.
    expect((await run({}, { reserved_for: "records, until further notice" }))[1]).toBe(true);
    expect((await run({}))[1]).toBe(true);
    expect((await run({}, {}))[1]).toBe(true);
    expect((await run({ cc_auto_switch_state: { codex_unmetered_hosts: ["host"] } }, {}))[1]).toBe(false);
  });

  test("a stop that just landed waits for the first pass, only with recovery on", async () => {
    const f = fixture();
    f.tables.users = [{ _id: "users_owner", cc_recovery_mode: "auto" }];
    f.tables.conversations.push(f.conversation("a", "limit"));
    await graceFreshStop({ db: f.db }, "users_owner" as any, "a" as any, f.now);
    expect(f.tables.conversations[0].recovery_until).toBe(f.now + FRESH_STOP_GRACE_MS);
    f.tables.users[0].cc_recovery_mode = "off";
    f.tables.conversations.push(f.conversation("b", "limit"));
    await graceFreshStop({ db: f.db }, "users_owner" as any, "b" as any, f.now);
    expect(f.tables.conversations[1].recovery_until).toBeUndefined();
  });
});

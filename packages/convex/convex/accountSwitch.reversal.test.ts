import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { autoSwitchCheck, continueAllBlocked, requestAccountSwitch } from "./accountSwitch";
import { enqueuePendingMessage } from "./pendingMessages";
import { AUTO_CONTINUE_WINDOW_MS, AUTO_SWITCH_CONTINUE_KEY } from "./ccAccountsShared";
import { MANUAL_SWITCH_FLIGHT_MS } from "./ccSwitchAhead";
import { makeFakeDb } from "./testDb";

afterEach(() => setSystemTime());

function fixture() {
  const now = Date.parse("2026-09-19T15:04:37.390Z");
  setSystemTime(new Date(now));
  const activation = Date.parse("2026-09-19T15:01:34.705Z");
  const device = {
    _id: "devices_primary", user_id: "users_owner", device_id: "mac", last_seen: now,
    cc_auto_switch: true, cc_recovery_ask: false,
    cc_accounts: {
      active_email: "claude3@example.com", active_since: activation,
      profiles: [
        { name: "claude3", email: "claude3@example.com", token: { expires_at: now + 86_400_000 },
          usage: { fetched_at: activation + 2_000, session: { percent: 7, resets_at: now + 3_600_000 } } },
        { name: "claude2", email: "claude2@example.com", token: { expires_at: now + 86_400_000 },
          usage: { fetched_at: now - 10_000, session: { percent: 96, resets_at: now + 3_600_000 } } },
      ],
    },
    cc_auto_switch_state: {
      last_action_at: activation - 2_320,
      attempts: [{ profile: "claude3", at: activation - 2_320 }],
    } as any,
  };
  const conversation = {
    _id: "conversations_parked", user_id: "users_owner", session_id: "session-parked", owner_device_id: "mac",
    agent_type: "claude_code", cc_account: "claude3", pending_api_error: true, pending_api_error_kind: "limit",
    pending_api_error_at: Date.parse("2026-09-19T15:00:38.430Z"), updated_at: now - 240_000,
  };
  const tables: Record<string, any[]> = { devices: [device], conversations: [conversation], daemon_commands: [], pending_messages: [] };
  const db = makeFakeDb(tables);
  const scheduled: number[] = [];
  const ctx = { db, scheduler: { async runAt(at: number) { scheduled.push(at); }, async runAfter() {} } };
  const run = () => (autoSwitchCheck as any)._handler(ctx, { user_id: "users_owner" });
  return { now, activation, device, conversation, tables, ctx, run, scheduled };
}

describe("account recovery keeps limit evidence separate from activity", () => {
  test("a failed continue on the previous login cannot displace a freshly selected account", async () => {
    const f = fixture();
    f.device.cc_auto_switch_state = {
      last_action_at: f.now - 185_000,
      attempts: [{ profile: AUTO_SWITCH_CONTINUE_KEY, at: f.now - 185_000 }],
    };
    f.device.cc_accounts.active_since = f.now - 38_000;
    f.device.cc_accounts.profiles[0].usage.fetched_at = f.now - 35_000;
    f.conversation.pending_api_error_at = f.now - 70_000;
    expect(await f.run()).toMatchObject({ acted: "continue" });
    expect(f.tables.daemon_commands).toHaveLength(0);
    expect(f.tables.pending_messages).toHaveLength(1);
  });

  for (const revive of [requestAccountSwitch, continueAllBlocked]) test(`${revive === requestAccountSwitch ? "account revive" : "continue all"} records the manual attempt so automatic recovery waits`, async () => {
    const f = fixture();
    f.device.cc_auto_switch_state = { attempts: [] };
    f.conversation.pending_api_error_at = f.now - 10_000;
    f.conversation.cc_account = "claude2";
    const auth = { async getUserIdentity() { return { subject: "users_owner|session" }; } };
    await (revive as any)._handler({ ...f.ctx, auth }, {});
    expect(f.tables.daemon_commands).toHaveLength(1);
    expect(await f.run()).toMatchObject({ acted: "cooldown" });
    setSystemTime(new Date(f.now + 185_000));
    f.device.last_seen = Date.now();
    expect(await f.run()).toMatchObject({ acted: "wait" });
    expect(f.tables.daemon_commands).toHaveLength(1);
    expect(f.device.cc_accounts.active_email).toBe("claude3@example.com");

    f.conversation.pending_api_error_at = Date.now();
    f.device.cc_accounts.profiles[0].usage.session.percent = 100;
    expect(await f.run()).toMatchObject({ acted: "switch", profile: "claude2" });
  });

  test("a manual account selection holds recovery while the new login is being confirmed", async () => {
    const f = fixture();
    f.device.cc_auto_switch_state = { attempts: [] };
    f.device.cc_accounts.profiles[0].usage.session.percent = 100;
    const auth = { async getUserIdentity() { return { subject: "users_owner|session" }; } };
    await (requestAccountSwitch as any)._handler({ ...f.ctx, auth }, {
      profile: "claude2", device_id: "mac", continue_blocked: false,
    });
    // The fleet has not moved to claude2 yet (awaitsManualTarget): recovery stays put.
    expect(await f.run()).toMatchObject({ acted: "stay" });
    expect(f.tables.daemon_commands).toHaveLength(1);
    expect(f.tables.pending_messages).toHaveLength(0);
    expect(f.device.cc_auto_switch_state.attempts).toEqual([]);
    // The parks are stamped already and book no check, so this one does.
    expect(f.scheduled).toEqual([f.now + MANUAL_SWITCH_FLIGHT_MS + 5_000]);
  });

  test("a machine moved off the account a person picked recovers its parks once that switch is no longer on its way", async () => {
    const f = fixture();
    f.device.cc_accounts.active_since = f.now - 30 * 60_000;
    f.device.cc_auto_switch_state = {
      last_action: "manual", last_action_at: f.now - 80 * 60_000, attempts: [],
      last_decision: { kind: "switch", at: f.now - 80 * 60_000, target_email: "claude2@example.com" },
    };
    f.conversation.pending_api_error_at = f.now - 60 * 60_000;
    expect(await f.run()).toMatchObject({ acted: "continue" });
    expect(f.tables.pending_messages).toHaveLength(1);
  });

  test("while the fleet stays on the picked account, only a session that parked after the switch is continued", async () => {
    const f = fixture();
    const pressed = f.now - 20 * 60_000;
    f.device.cc_accounts.active_since = pressed + 60_000;
    f.device.cc_auto_switch_state = {
      last_action: "manual", last_action_at: pressed, attempts: [],
      last_decision: { kind: "switch", at: pressed, target_email: "claude3@example.com" },
    };
    // Parked before the press: the switch's own paced continue is bringing it back.
    f.conversation.pending_api_error_at = pressed - 60_000;
    expect(await f.run()).toMatchObject({ acted: "stay" });
    expect(f.tables.pending_messages).toHaveLength(0);
    // It was still running on the account left behind when that one ran out.
    f.tables.conversations.push({ ...f.conversation, _id: "conversations_late", session_id: "session-late", pending_api_error_at: pressed + 30_000 });
    expect(await f.run()).toMatchObject({ acted: "continue" });
    expect(f.tables.pending_messages.map((m) => m.conversation_id)).toEqual(["conversations_late"]);

    // That continue is not the person's choice: the fleet still stays where they put it when the next one parks.
    expect(f.device.cc_auto_switch_state).toMatchObject({ last_action: "manual", last_action_at: pressed, last_decision: { target_email: "claude3@example.com" } });
    Object.assign(f.tables.conversations[1], { pending_api_error: false });
    f.tables.conversations.push({ ...f.conversation, _id: "conversations_next", session_id: "session-next", pending_api_error_at: f.now + 1_000 });
    setSystemTime(new Date(f.now + 60_000));
    f.device.last_seen = Date.now();
    expect(await f.run()).toMatchObject({ acted: "cooldown" });
    setSystemTime(new Date(f.now + 6 * 60_000));
    f.device.last_seen = Date.now();
    expect(await f.run()).toMatchObject({ acted: "continue" });
    expect(f.tables.daemon_commands).toHaveLength(0);
    expect(f.tables.pending_messages.map((m) => m.conversation_id)).toEqual(["conversations_late", "conversations_next"]);
  });

  // Reviewed at 34 continues in 100 minutes: the hold turned every refusal into one more.
  for (const meter of ["old", "missing"] as const) test(`under the hold a session the picked account refuses gets one continue, then waits for evidence (${meter} meter)`, async () => {
    const f = fixture();
    const pressed = f.now - 20 * 60_000;
    f.device.cc_accounts.active_since = pressed;
    const picked = f.device.cc_accounts.profiles[0] as any;
    if (meter === "missing") delete picked.usage;
    else picked.usage = { fetched_at: pressed + 1_000, session: { percent: 7, resets_at: f.now + 5 * 3_600_000 } };
    f.device.cc_auto_switch_state = {
      last_action: "manual", last_action_at: pressed, attempts: [],
      last_decision: { kind: "switch", at: pressed, target_email: "claude3@example.com" },
    };
    const [a] = f.tables.conversations;
    const b = { ...a, _id: "conversations_b", session_id: "session-b", pending_api_error: false };
    f.tables.conversations.push(b);
    a.pending_api_error_at = pressed + 60_000;
    const sent = () => f.tables.pending_messages.map((m) => m.conversation_id);
    const acted: string[] = [];
    const at = async (minute: number) => {
      setSystemTime(new Date(f.now + minute * 60_000));
      f.device.last_seen = Date.now();
      const before = sent().length;
      acted.push((await f.run()).acted);
      // What a session does with a continue the account refuses: runs, then parks again.
      for (const id of sent().slice(before)) Object.assign(f.tables.conversations.find((c) => c._id === id)!, { pending_api_error: true, pending_api_error_at: Date.now() + 20_000 });
    };
    for (let minute = 0; minute < 40; minute++) {
      // B parks while A runs again, so A's turn has to outlive its park.
      if (minute === 10) Object.assign(a, { pending_api_error: false }), Object.assign(b, { pending_api_error: true, pending_api_error_at: Date.now() });
      if (minute === 20) Object.assign(a, { pending_api_error: true, pending_api_error_at: Date.now() });
      await at(minute);
    }
    expect(sent()).toEqual([a._id, b._id]);
    expect(acted.at(-1)).toBe("wait");
    expect(f.scheduled.at(-1)).toBeGreaterThan(Date.now());
    expect(f.tables.daemon_commands).toHaveLength(0);
    expect(f.device.cc_auto_switch_state.last_action).toBe("manual");
    // A reading taken since shows room there: that is evidence.
    picked.usage = { fetched_at: Date.now() + 60_000, session: { percent: 9, resets_at: f.now + 5 * 3_600_000 } };
    setSystemTime(new Date(f.now + 41 * 60_000));
    f.device.last_seen = Date.now();
    expect(await f.run()).toMatchObject({ acted: "continue" });
  });

  test("a dry run does not suppress automatic recovery", async () => {
    const f = fixture();
    const before = structuredClone(f.device.cc_auto_switch_state);
    const auth = { async getUserIdentity() { return { subject: "users_owner|session" }; } };
    await (requestAccountSwitch as any)._handler({ ...f.ctx, auth }, { profile: "claude2", dry_run: true });
    expect(f.device.cc_auto_switch_state).toEqual(before);
    expect(f.tables.daemon_commands).toHaveLength(0);
  });

  test("a paced continue cannot turn an old park into a limit on the new account", async () => {
    const f = fixture();
    setSystemTime(new Date(f.now - 3_725));
    await enqueuePendingMessage(f.ctx as any, f.conversation as any, "users_owner" as any, {
      content: "continue", client_id: "first-switch-continue",
    });
    expect(f.conversation.updated_at).toBe(f.now - 3_725);
    expect(f.conversation.pending_api_error_at).toBeLessThan(f.activation);
    setSystemTime(new Date(f.now));
    expect(await f.run()).toMatchObject({ acted: "continue" });
    expect(f.tables.daemon_commands).toHaveLength(0);
    expect(f.tables.pending_messages).toHaveLength(1);
    expect(f.conversation.cc_account).toBe("claude3");

    setSystemTime(new Date(f.now + 185_000));
    f.device.last_seen = Date.now();
    expect(await f.run()).toMatchObject({ acted: "wait" });
    expect(f.tables.daemon_commands).toHaveLength(0);
    expect(f.tables.pending_messages).toHaveLength(1);
    expect(f.scheduled.at(-1)).toBeGreaterThan(Date.now());
  });

  test("a new limit after recovery still switches and remembers the exhausted outgoing account", async () => {
    const f = fixture();
    f.device.cc_auto_switch_state.attempts.push({ profile: AUTO_SWITCH_CONTINUE_KEY, at: f.now - 185_000 });
    f.conversation.pending_api_error_at = f.now - 1_000;
    f.conversation.updated_at = f.now;
    f.device.cc_accounts.profiles[0].usage.session.percent = 100;
    expect(await f.run()).toMatchObject({ acted: "switch", profile: "claude2" });
    expect(f.device.cc_auto_switch_state.attempts).toContainEqual({ profile: "claude3", at: f.now });
    expect(f.device.cc_auto_switch_state.attempts).toContainEqual({ profile: "claude2", at: f.now });
    expect(JSON.parse(f.tables.daemon_commands[0].args).profile).toBe("claude2");
  });

  test("the Codex pass also uses the original park when later activity changes updated_at", async () => {
    const f = fixture();
    f.conversation.agent_type = "codex";
    f.conversation.updated_at = f.now;
    Object.assign(f.device, { codex_accounts: f.device.cc_accounts });
    expect(await f.run()).toMatchObject({ acted: "codex_continue" });
    expect(f.tables.pending_messages).toHaveLength(1);
    expect(f.tables.daemon_commands).toHaveLength(0);
  });

  test("recent activity does not revive an expired incident in resume-only mode", async () => {
    const f = fixture();
    f.device.cc_auto_switch = false;
    (f.device as any).cc_auto_continue = true;
    f.conversation.pending_api_error_at = f.now - AUTO_CONTINUE_WINDOW_MS - 1;
    f.conversation.updated_at = f.now;
    expect(await f.run()).toMatchObject({ acted: "nothing_blocked" });
    expect(f.tables.pending_messages).toHaveLength(0);
    expect(f.tables.daemon_commands).toHaveLength(0);
  });

  test("a legacy park without a dedicated timestamp still uses its activity timestamp", async () => {
    const f = fixture();
    delete (f.conversation as any).pending_api_error_at;
    f.conversation.updated_at = f.activation - 10_000;
    expect(await f.run()).toMatchObject({ acted: "continue" });
  });
});

import { describe, expect, test } from "bun:test";
import { autoSwitchCheck, reclassifyParkedApiErrorFlags, requestAccountSwitch, reviveAuthBlockedOnRemotes, throttleContinueCheck } from "./accountSwitch";
import { onFreshApiErrorPark } from "./lib/apiErrorPark";
import { AUTO_SWITCH_CODEX_CONTINUE_KEY, AUTO_SWITCH_CONTINUE_KEY, authRestartAttemptKey, resetCreditAttemptKey } from "./ccAccountsShared";
import { blockedKindsForAgent } from "@codecast/shared/contracts";
import { classifyApiErrorBanner } from "./inboxFilters";
import { fixture } from "./accountSwitch.recovery.testkit";
import { makeFakeDb } from "./testDb";

describe("burst-throttle recovery through the backend handler", () => {
  test("a throttle park books one paced continue check and never the switch loop", async () => {
    const f = fixture();
    const kind = classifyApiErrorBanner("Rate limited · the request burst exceeded the account's per-minute rate limit · retried automatically · Claude Code showed: You've reached your Fable limit.");
    expect(kind).toBe("throttle");
    await onFreshApiErrorPark({ db: f.db, scheduler: f.scheduler }, "users_owner" as any, kind!);
    expect(f.scheduled).toEqual([{ delay: 60_000 }, { delay: 60_000 }]); // the check + the blocked-notify debounce
    expect(f.device.cc_auto_switch_state.throttle_check_at).toBeGreaterThan(f.now);
    // A second park while the check is booked adds nothing.
    await onFreshApiErrorPark({ db: f.db, scheduler: f.scheduler }, "users_owner" as any, kind!);
    expect(f.scheduled.filter((s) => s.delay === 60_000)).toHaveLength(3);
    expect(f.scheduled.some((s) => s.delay === 45_000)).toBe(false);
  });

  test("the check continues due parks a few at a time and books the next tick for the rest", async () => {
    const f = fixture();
    const parked = (id: string, agoMs: number) =>
      f.conversation(id, "throttle", { pending_api_error_at: f.now - agoMs, updated_at: f.now - agoMs, cc_account: undefined });
    f.tables.conversations.push(
      parked("conversations_t1", 5 * 60_000), parked("conversations_t2", 4 * 60_000), parked("conversations_t3", 3 * 60_000),
      parked("conversations_t4", 2 * 60_000), parked("conversations_fresh", 10_000),
      f.conversation("conversations_limit", "limit"),
    );
    const res = await (throttleContinueCheck as any)._handler({ db: f.db, scheduler: f.scheduler }, { user_id: "users_owner" });
    expect(res).toMatchObject({ acted: "continued", continued: 3, remaining: 1, waiting: 1 });
    // Plain continues (the processes are alive at the prompt), oldest parks first, no switch command.
    const sent = f.db._inserted.filter((i: any) => i.table === "pending_messages");
    expect(sent.map((i: any) => i.doc.conversation_id)).toEqual(["conversations_t1", "conversations_t2", "conversations_t3"]);
    expect(sent.every((i: any) => i.doc.content === "continue")).toBe(true);
    expect(f.tables.daemon_commands).toHaveLength(0);
    expect(f.scheduled.some((s) => s.at === f.now + 20_000 || (s.at! >= f.now + 19_000 && s.at! <= f.now + 21_000))).toBe(true);
    expect(f.device.cc_auto_switch_state.throttle_check_at).toBeGreaterThan(f.now);
  });
});

describe("auth recovery through the backend handler", () => {
  test("login banner queues a restart on the current account despite another session's usage limit", async () => {
    const f = fixture();
    const kind = classifyApiErrorBanner("Not logged in · Please run /login");
    expect(kind).toBe("auth");
    await onFreshApiErrorPark({ scheduler: f.scheduler }, "users_owner" as any, kind!);
    expect(f.scheduled.some((s) => s.delay === 45_000)).toBe(true);
    const auth = f.conversation("conversations_auth", kind!);
    f.tables.conversations.push(auth, f.conversation("conversations_limit", "limit"));
    expect(await f.run()).toEqual({ acted: "auth_restart", conversations: 1 });
    const command = f.tables.daemon_commands[0];
    expect(command.command).toBe("switch_account");
    expect(command.target_device_id).toBe("mac");
    expect(JSON.parse(command.args)).toMatchObject({
      conversation_ids: [auth._id], session_ids: { [auth._id]: auth.session_id }, continue_blocked: true,
    });
    expect(JSON.parse(command.args).profile).toBeUndefined();
    expect(auth.cc_account).toBe("current");
    expect(f.device.cc_auto_switch_state.attempts).toContainEqual({ profile: authRestartAttemptKey(auth._id), at: expect.any(Number) });
    expect(f.scheduled.some((s) => s.at! > f.now)).toBe(true);
    expect(await f.run()).toEqual({ acted: "cooldown" });
    expect(f.tables.daemon_commands).toHaveLength(1);
  });

  test("an unrelated session parking after an earlier retry gets its own restart", async () => {
    const f = fixture();
    f.device.cc_auto_switch_state = { attempts: [{ profile: authRestartAttemptKey("conversations_old"), at: f.now - 300_000 }] };
    f.tables.conversations.push(f.conversation("conversations_new"));
    expect(await f.run()).toEqual({ acted: "auth_restart", conversations: 1 });
    expect(JSON.parse(f.tables.daemon_commands[0].args).profile).toBeUndefined();
  });

  test("a remote or another local machine cannot invalidate this machine's login", async () => {
    const f = fixture();
    f.device.cc_auto_switch = true;
    f.tables.devices.push({ _id: "devices_other", user_id: "users_owner", device_id: "other", last_seen: f.now - 1 });
    f.tables.conversations.push(f.conversation("conversations_other", "auth", { owner_device_id: "other" }),
      f.conversation("conversations_remote", "auth", { owner_device_id: "remote" }));
    expect(await f.run()).toEqual({ acted: "nothing_blocked", dismissed: 0 });
    expect(f.tables.daemon_commands).toHaveLength(0);
  });

  test("waits for a fresh login probe and retries when it arrives", async () => {
    const f = fixture();
    f.device.cc_accounts.profiles[0].usage.fetched_at = f.device.cc_accounts.active_since - 1;
    f.tables.conversations.push(f.conversation("conversations_auth"));
    expect(await f.run()).toMatchObject({ acted: "wait" });
    expect(f.tables.daemon_commands).toHaveLength(0);
    f.device.cc_accounts.profiles[0].usage.fetched_at = f.now;
    expect(await f.run()).toEqual({ acted: "auth_restart", conversations: 1 });
  });

  test("respects opt-out, dismissed work, in-process subagents, and other backends", async () => {
    const f = fixture();
    f.device.cc_auto_continue = false;
    f.tables.conversations.push(f.conversation("conversations_auth"));
    expect(await f.run()).toEqual({ acted: "off" });
    f.device.cc_auto_continue = true;
    f.tables.conversations.splice(0, 1,
      f.conversation("conversations_dismissed", "auth", { inbox_dismissed_at: f.now }),
      f.conversation("conversations_sub", "auth", { is_subagent: true, runs_in_parent: true }),
      f.conversation("conversations_codex", "auth", { agent_type: "codex" }));
    expect(await f.run()).toEqual({ acted: "nothing_blocked", dismissed: 1 });
    expect(f.tables.daemon_commands).toHaveLength(0);
  });

  test("remote credential recovery handles a fleet without remote devices", async () => {
    const f = fixture();
    f.tables.conversations.push(f.conversation("conversations_auth"));
    const auth = { async getUserIdentity() { return { subject: "users_owner|session" }; } };
    expect(await (reviveAuthBlockedOnRemotes as any)._handler({ db: f.db, auth }, {})).toEqual({ continued: 0 });
    expect(f.tables.daemon_commands).toHaveLength(0);
  });

  test("a credential push restarts only auth parks on online remotes, on the remote itself", async () => {
    const f = fixture();
    f.tables.devices.push(
      { _id: "devices_remote", user_id: "users_owner", device_id: "remote", is_remote: true, last_seen: f.now },
      { _id: "devices_asleep", user_id: "users_owner", device_id: "asleep", is_remote: true, last_seen: f.now - 86_400_000 },
    );
    f.tables.conversations.push(f.conversation("conversations_local"),
      f.conversation("conversations_remote", "auth", { owner_device_id: "remote" }),
      f.conversation("conversations_asleep", "auth", { owner_device_id: "asleep" }),
      f.conversation("conversations_limit", "limit", { owner_device_id: "remote" }));
    const auth = { async getUserIdentity() { return { subject: "users_owner|session" }; } };
    expect(await (reviveAuthBlockedOnRemotes as any)._handler({ db: f.db, auth }, {})).toEqual({ continued: 1 });
    // A process that read a signed-out login answers a bare continue with
    // "Not logged in" again, so the session is restarted, not messaged.
    expect(f.tables.pending_messages).toHaveLength(0);
    expect(f.tables.daemon_commands).toHaveLength(1);
    expect(f.tables.daemon_commands[0]).toMatchObject({ command: "switch_account", target_device_id: "remote" });
    expect(JSON.parse(f.tables.daemon_commands[0].args)).toMatchObject({ conversation_ids: ["conversations_remote"], continue_blocked: true });
  });
});

// ct-49676. Before this, isBlockedConversation admitted a codex row only for a
// safety banner, so a Codex session parked on its plan limit never reached
// autoSwitchCheck at all: no continue, no reset-credit redeem, nothing. These
// drive the real handler to prove the park now arrives AND that it is decided
// against Codex's own account rather than the Claude one sitting next to it.
describe("Codex limit parks through the backend handler", () => {
  function codexFixture(opts: { credit?: number; optIn?: boolean; codexResetsIn?: number } = {}) {
    const f = fixture();
    (f.device as any).codex_accounts = {
      active_email: "codex@example.com",
      active_since: f.now - 600_000,
      profiles: [{
        name: "codex-a",
        email: "codex@example.com",
        usage: {
          fetched_at: f.now - 1_000,
          // Read off the fixture's own clock: a time taken apart from it can land a millisecond later.
          session: { percent: 100, resets_at: f.now + (opts.codexResetsIn ?? 3_600_000) },
          ...(opts.credit ? { reset_credits: { available: opts.credit } } : {}),
        },
      }],
    } as any;
    if (opts.optIn) (f.device as any).settings = { codex_reset_credit_auto: true };
    // A codex session never carries `cc_account`: the daemon gates that pin on
    // agentType "claude", so a plain continue always reaches it.
    const park = (id = "conversations_codex") =>
      f.conversation(id, "limit", { agent_type: "codex", cc_account: undefined });
    return { ...f, park };
  }
  const commandArgs = (f: any) => f.tables.daemon_commands.map((c: any) => JSON.parse(c.args));

  for (const remote of [true, false]) {
    test("resumes from the independent " + (remote ? "host" : "laptop") + " meter", async () => {
      const f = codexFixture();
      const account = { active_email: "local@example.org", profiles: [{ name: "local", email: "local@example.org",
        usage: { fetched_at: f.now, weekly: { percent: 5, resets_at: f.now + 600_000 } } }] };
      f.tables.devices.push({ _id: "devices_other", device_id: "other", is_remote: remote, user_id: "users_owner",
        last_seen: f.now - 1, codex_accounts: account });
      f.tables.conversations.push({ ...f.park(), pending_api_error_at: f.now - 1200000, owner_device_id: "other" });
      expect(await f.run()).toMatchObject({ acted: "codex_continue" });
      expect(f.tables.pending_messages).toHaveLength(1);
    });
  }

  for (const records of [true, false]) test("an unmetered host probes once per incident unless reserved for records, records=" + records, async () => {
    const f = codexFixture();
    f.tables.devices.push({ _id: "devices_host", device_id: "host", is_remote: true, user_id: "users_owner",
      last_seen: f.now, reserved_for: records ? "records, until further notice" : undefined });
    const park = { ...f.park(), owner_device_id: "host", pending_api_error_at: f.now - 1800000 };
    f.tables.conversations.push(park);
    const original = Date.now;
    let clock = f.now;
    try {
      Date.now = () => clock;
      for (let attempt = 0; attempt < 4; attempt++) {
        await f.run();
        expect(f.tables.pending_messages).toHaveLength(!records && attempt === 0 ? 1 : 0);
        f.tables.pending_messages.length = 0;
        park.pending_api_error_at = clock + 1000;
        clock += 20 * 60_000;
        for (const device of f.tables.devices) device.last_seen = clock;
      }
      if (!records) {
        f.tables.conversations.length = 0;
        await f.run();
        f.tables.conversations.push({ ...park, _id: "newpark" });
        await f.run();
        expect(f.tables.pending_messages).toHaveLength(1);
      }
    } finally {
      Date.now = original;
    }
  });

  test("a host without inventory shares one recheck and gets a paced probe", async () => {
    const f = codexFixture();
    f.tables.devices.push({ _id: "devices_host", device_id: "host", is_remote: true, user_id: "users_owner", last_seen: f.now });
    const park = { ...f.park(), owner_device_id: "host" };
    f.tables.conversations.push(park);
    await f.run();
    await f.run();
    expect(f.scheduled).toHaveLength(1);
    park.pending_api_error_at = f.now - 1200000;
    expect(await f.run()).toMatchObject({ acted: "codex_continue" });
  });

  for (const remote of [false, true]) test("a manual switch with recovery off waits for the selected " + (remote ? "host" : "laptop") + " login", async () => {
    const f = codexFixture();
    Object.assign(f.device, { cc_auto_switch: false, cc_auto_continue: false, cc_recovery_ask: false });
    const accounts = (f.device as any).codex_accounts;
    accounts.can_switch = true;
    accounts.profiles.push({ name: "next", email: "next@example.org", usage: { fetched_at: f.now, weekly: { percent: 5 } } });
    const host = { _id: "devices_host", device_id: "host", is_remote: true, user_id: "users_owner",
      last_seen: f.now, codex_accounts: { active_email: accounts.active_email, profiles: [] } };
    if (remote) f.tables.devices.push(host);
    const park = { ...f.park(), owner_device_id: remote ? "host" : "mac" };
    f.tables.conversations.push(park, f.park("another"));
    const polls: any[] = [];
    const schedule = async (_time: number, _fn: unknown, args: unknown) => { polls.push(args); };
    const ctx = { db: f.db, scheduler: { runAt: schedule, runAfter: schedule } };
    const poll = () => (autoSwitchCheck as any)._handler(ctx, polls.shift());
    const auth = { async getUserIdentity() { return { subject: "users_owner|session" }; } };
    await (requestAccountSwitch as any)._handler({ ...ctx, auth }, {
      device_id: "mac", continue_blocked: false, conversation_ids: [park._id],
      continue_client_ids: { [park._id]: "manual" },
      codex_switch: { profile: "next", from: accounts.active_email, to: "next@example.org" },
    });
    // A different laptop wins the heartbeat tie before the receipt arrives.
    f.tables.devices.push({ ...f.device, device_id: "other", _id: "devices_other",
      last_seen: f.now + 1, cc_auto_switch_state: {}, codex_accounts: undefined });
    f.tables.daemon_commands[0].executed_at = f.now;
    expect(await poll()).toMatchObject({ acted: "wait" });
    expect(f.tables.pending_messages).toHaveLength(0);
    accounts.active_email = "next@example.org";
    if (remote) {
      expect(await poll()).toMatchObject({ acted: "wait" });
      expect(f.tables.pending_messages).toHaveLength(0);
      host.codex_accounts.active_email = accounts.active_email;
    }
    await poll();
    await f.run();
    expect(f.tables.pending_messages).toMatchObject([{ conversation_id: park._id, client_id: "manual" }]);
    expect(f.tables.daemon_commands).toHaveLength(1);
  });

  test("ask mode offers a Codex switch and approval queues only the named login", async () => {
    const f = codexFixture();
    Object.assign(f.device, { cc_recovery_ask: true });
    const accounts = (f.device as any).codex_accounts;
    accounts.can_switch = true;
    accounts.profiles.push({ name: "next", email: "next@example.org", usage: { fetched_at: f.now, weekly: { percent: 5 } } });
    f.tables.conversations.push(f.park());
    expect(await f.run()).toMatchObject({ acted: "codex_proposed" });
    expect(f.tables.daemon_commands).toHaveLength(0);
    const { profile, from, to } = f.device.cc_auto_switch_state.codex_proposal;
    const auth = { async getUserIdentity() { return { subject: "users_owner|session" }; } };
    const approve = () => (requestAccountSwitch as any)._handler({ db: f.db, auth, scheduler: f.scheduler }, {
      device_id: "mac", continue_blocked: false, codex_switch: { profile, from, to }, request_id: "switch-id",
    });
    accounts.profiles[1].reserved_for = "review";
    await expect(approve()).rejects.toThrow("unavailable");
    delete accounts.profiles[1].reserved_for;
    const hold = {
      last_action: "manual", last_action_at: f.now - 60_000,
      last_decision: { kind: "switch", at: f.now - 60_000, target_email: f.device.cc_accounts.active_email },
    };
    Object.assign(f.device.cc_auto_switch_state, hold);
    await approve();
    await approve();
    expect(commandArgs(f)).toEqual([{ codex_switch: { profile: "next", from: "codex@example.com", to: "next@example.org" }, continue_blocked: false }]);
    expect(f.device.cc_auto_switch_state.codex_proposal).toBeUndefined();
    expect(f.device.cc_auto_switch_state).toMatchObject(hold);
  });

  test("a refused switch leaves the target eligible after cooldown", async () => {
    const f = codexFixture();
    Object.assign(f.device, { cc_auto_switch: true, cc_recovery_ask: false });
    const accounts = (f.device as any).codex_accounts;
    accounts.can_switch = true;
    accounts.profiles.push({ name: "next", email: "next@example.org", usage: { fetched_at: f.now, weekly: { percent: 5 } } });
    f.tables.conversations.push(f.park());
    expect(await f.run()).toMatchObject({ acted: "codex_switch" });
    Object.assign(f.tables.daemon_commands[0], { error: "busy", executed_at: f.now });
    f.device.cc_auto_switch_state.last_action_at = f.now - 600_000;
    expect(await f.run()).toMatchObject({ acted: "codex_switch" });
  });

  test("auto switches first, then resumes unpinned Codex parks on fresh evidence", async () => {
    const f = codexFixture();
    Object.assign(f.device, { cc_auto_switch: true, cc_recovery_ask: false });
    const host = { ...f.device, _id: "devices_remote", device_id: "remote", is_remote: true,
      codex_accounts: { active_email: "codex@example.com", profiles: [] } };
    f.tables.devices.push(host);
    const accounts = (f.device as any).codex_accounts;
    accounts.can_switch = true;
    for (const [name, percent] of [["next", 5], ["busy", 80]] as const) {
      accounts.profiles.push({ name, email: name + "@example.com", usage: {
        fetched_at: f.now, session: { percent, resets_at: f.now + 600_000 },
      } });
    }
    f.tables.conversations.push(f.park(), { ...f.park("pinned"), codex_profile: "busy" },
      { ...f.park("remote"), owner_device_id: "remote" });
    expect(await f.run()).toMatchObject({ acted: "codex_switch", profile: "next" });
    expect(commandArgs(f)).toEqual([expect.objectContaining({
      codex_switch: { profile: "next", from: "codex@example.com", to: "next@example.com" },
      continue_blocked: false,
    })]);
    expect(f.device.cc_auto_switch_state.codex_decision).toBeUndefined();
    expect(f.device.cc_auto_switch_state.codex_pending.keys).toContain("codex:next");
    expect(f.scheduled.length).toBeGreaterThan(0);
    // Simulate the scheduled check after the daemon reports its new login.
    f.device.cc_auto_switch_state.last_action_at = f.now - 600_000;
    accounts.active_email = "next@example.com";
    accounts.active_since = f.now - 5_000;
    // A host still reporting the old grant must not get a continue.
    expect(await f.run()).toMatchObject({ acted: "codex_continue", conversations: 1 });
    expect(f.tables.pending_messages[0].conversation_id).toBe("conversations_codex");
    expect(f.device.cc_auto_switch_state.codex_decision).toMatchObject({
      kind: "switch", target_name: "next", parked_count: 2, target_percent: 5,
    });
    expect(f.device.cc_auto_switch_state.attempts.map((a: any) => a.profile)).toContain("codex:next");
    expect(f.tables.pending_messages).toHaveLength(1);
  });

  test("a parked Codex row reaches the loop instead of falling out as 'nothing blocked'", async () => {
    const f = codexFixture();
    f.tables.conversations.push(f.park());
    const res = await f.run();
    // The park is SEEN: the loop decided about it (its window is pegged and
    // there is nothing else to try) rather than reporting nothing blocked.
    expect(res).toMatchObject({ acted: "exhausted" });
    expect((res as any).next_check_at).toBe(f.now + 3_600_000 + 2 * 60_000); // Codex's reset, not Claude's
    expect(f.tables.daemon_commands).toHaveLength(0);
  });

  test("the reset credit is offered only with the opt-in on", async () => {
    const off = codexFixture({ credit: 2 });
    off.tables.conversations.push(off.park());
    expect(await off.run()).toMatchObject({ acted: "exhausted" });
    expect(off.tables.daemon_commands).toHaveLength(0);

    const on = codexFixture({ credit: 2, optIn: true });
    const park = on.park();
    on.tables.conversations.push(park);
    expect(await on.run()).toMatchObject({ acted: "redeem_reset_credit", profile: "codex-a", conversations: 1 });
    expect(commandArgs(on)[0]).toMatchObject({
      codex_reset_credit: { profile: "codex-a" },
      conversation_ids: [park._id],
      continue_blocked: true,
    });
    expect(on.device.cc_auto_switch_state.attempts).toContainEqual({ profile: resetCreditAttemptKey("codex-a"), at: expect.any(Number) });
    // Once per park: a redeem still settling must not trigger a second one.
    expect(await on.run()).toEqual({ acted: "cooldown" });
    expect(on.tables.daemon_commands).toHaveLength(1);
  });

  test("a Codex park never spends a Claude account — a Claude swap cannot reach it", async () => {
    const f = codexFixture();
    f.device.cc_auto_switch = true;
    f.device.cc_accounts.profiles.push({
      name: "spare", email: "spare@example.com", token: { expires_at: f.now + 86_400_000 },
      usage: { fetched_at: f.now, session: { percent: 4, resets_at: f.now + 3_600_000 } },
    } as any);
    f.tables.conversations.push(f.park());
    expect(await f.run()).toMatchObject({ acted: "exhausted" });
    // The idle Claude account with 4% used is right there and must stay put.
    expect(commandArgs(f).some((a: any) => a.profile === "spare")).toBe(false);
    expect(f.tables.daemon_commands).toHaveLength(0);
  });

  test("the free continue reads CODEX's window, not the healthy Claude one beside it", async () => {
    // Claude's account has headroom the whole time; only the codex window
    // moving is allowed to un-park a codex session. Continuing on Claude's
    // meter would send it straight back into its own spent window.
    const pegged = codexFixture();
    pegged.device.cc_accounts.profiles[0].usage = { fetched_at: pegged.now, session: { percent: 5, resets_at: pegged.now + 3_600_000 } } as any;
    pegged.tables.conversations.push(pegged.park());
    expect(await pegged.run()).toMatchObject({ acted: "exhausted" });
    expect(pegged.db._inserted.filter((i: any) => i.table === "pending_messages")).toHaveLength(0);

    // Same machine, codex's own window has now rolled: continue for free.
    const rolled = codexFixture({ codexResetsIn: -10_000 });
    const park = rolled.park();
    rolled.tables.conversations.push(park);
    expect(await rolled.run()).toMatchObject({ acted: "codex_continue", conversations: 1 });
    const sent = rolled.db._inserted.filter((i: any) => i.table === "pending_messages");
    expect(sent.map((i: any) => i.doc.conversation_id)).toEqual([park._id]);
    expect(sent[0].doc.content).toBe("continue");
    expect(rolled.tables.daemon_commands).toHaveLength(0); // a message, not a restart: codex carries no pin
  });

  test("the two providers' free continues are independent", async () => {
    // A Claude continue moments ago must not consume Codex's one free continue.
    const f = codexFixture({ codexResetsIn: -10_000 });
    f.device.cc_auto_switch_state = { attempts: [{ profile: AUTO_SWITCH_CONTINUE_KEY, at: f.now }] } as any;
    f.tables.conversations.push(f.park());
    expect(await f.run()).toMatchObject({ acted: "codex_continue" });
    expect(f.device.cc_auto_switch_state.attempts).toContainEqual({ profile: AUTO_SWITCH_CODEX_CONTINUE_KEY, at: expect.any(Number) });

    // And its own key does hold it back, so the codex continue is once per park.
    const already = codexFixture({ codexResetsIn: -10_000 });
    already.device.cc_auto_switch_state = { attempts: [{ profile: AUTO_SWITCH_CODEX_CONTINUE_KEY, at: already.now }] } as any;
    already.tables.conversations.push(already.park());
    expect(await already.run()).toMatchObject({ acted: "wait" });
  });

  test("with both parked, the next look is booked on whichever window rolls first", async () => {
    // Codex resets in 30 minutes, Claude in three hours, and neither can act
    // yet. Sleeping the Codex park on Claude's clock is the 2026-09-03 "booked
    // at the wrong account's reset" gap one provider over.
    const f = codexFixture({ codexResetsIn: 30 * 60_000 });
    f.device.cc_accounts.profiles[0].usage = { fetched_at: f.now, session: { percent: 100, resets_at: f.now + 3 * 3_600_000 } } as any;
    f.tables.conversations.push(f.park(), f.conversation("conversations_claude", "limit", { cc_account: undefined }));
    const res = await f.run();
    expect(res).toMatchObject({ acted: "exhausted" });
    expect((res as any).next_check_at).toBe(f.now + 30 * 60_000 + 2 * 60_000);
    expect(f.tables.daemon_commands).toHaveLength(0);
  });

  test("a Claude action books the follow-up that comes back for the Codex park", async () => {
    // Both parked, Claude's window rolled: Claude recovers first (one action
    // per cooldown), and the Codex rows are already stamped, so nothing else
    // would ever wake the loop for them.
    const f = codexFixture();
    f.device.cc_accounts.profiles[0].usage = { fetched_at: f.now, session: { percent: 100, resets_at: f.now - 5_000 } } as any;
    f.tables.conversations.push(f.park(), f.conversation("conversations_claude", "limit", { cc_account: undefined }));
    expect(await f.run()).toMatchObject({ acted: "continue", conversations: 1 });
    // Only the Claude row was continued.
    const sent = f.db._inserted.filter((i: any) => i.table === "pending_messages");
    expect(sent.map((i: any) => i.doc.conversation_id)).toEqual(["conversations_claude"]);
    expect(f.device.cc_auto_switch_state.last_action_at).toBeGreaterThanOrEqual(f.now);
    const followUp = f.device.cc_auto_switch_state.last_action_at + 3 * 60_000 + 5_000;
    expect(f.device.cc_auto_switch_state.next_check_at).toBe(followUp);
    expect(f.scheduled.some((s) => s.at === followUp)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ct-49793 — codex plan-window parks stamped before the classifier could read
// codex's structured code. They hold only the provider's prose, so they never
// heal on their own; reclassifyParkedApiErrorFlags is the one-off that frees
// them, and it must do so without disturbing anything else.
// ─────────────────────────────────────────────────────────────────────────────

// Verbatim from the four stranded production rows (ct-49676 found them live).
const STRANDED_CODEX_LIMIT_BANNER =
  "⚠ Turn stopped: You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Sep 12th, 2026 9:10 PM.";

describe("classifying a stranded codex plan-window park", () => {
  test("the production banner reads as a limit park", () => {
    expect(classifyApiErrorBanner(STRANDED_CODEX_LIMIT_BANNER)).toBe("limit");
  });

  test("the per-minute cap is NOT swept up with it", () => {
    // Codex sends the identical opening sentence for rate_limit_exceeded. Only
    // the purchase-credits remedy means the plan window is spent, so the bare
    // sentence must stay out of "limit" — reading a burst as a quota park is
    // what sent the fleet rotating accounts on 2026-09-04.
    expect(classifyApiErrorBanner("⚠ Turn stopped: You've hit your usage limit.")).toBe("error");
    expect(classifyApiErrorBanner("⚠ Turn stopped: You've hit your usage limit. Try again in 3 minutes.")).toBe("error");
    expect(
      classifyApiErrorBanner("⚠ Turn stopped: You've hit your usage limit. Upgrade to Pro (https://openai.com/chatgpt/pricing) or try again later."),
    ).toBe("error");
  });

  test("the marker is what makes matching the prose safe", () => {
    // The same words in an ordinary assistant turn are not a banner at all.
    expect(
      classifyApiErrorBanner("You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits."),
    ).toBe(null);
  });

  test("the other marked client-error kinds are unchanged", () => {
    expect(classifyApiErrorBanner("⚠ Turn stopped: no API key configured for provider anthropic")).toBe("auth");
    expect(classifyApiErrorBanner("⚠ Turn stopped: the model returned an empty response")).toBe("error");
  });
});

function parkFixture() {
  const now = Date.now();
  const tables: Record<string, any[]> = { conversations: [], messages: [] };
  const db = makeFakeDb(tables);
  let seq = 0;
  const park = (id: string, extra: Record<string, unknown> = {}, banner = STRANDED_CODEX_LIMIT_BANNER) => {
    tables.conversations.push({
      _id: id, user_id: "users_owner", agent_type: "codex", status: "active",
      pending_api_error: true, pending_api_error_kind: "error", pending_api_error_at: now - 60_000,
      updated_at: now - 60_000, title: id, ...extra,
    });
    tables.messages.push({
      _id: `messages_${++seq}`, conversation_id: id, role: "assistant", content: banner, timestamp: now - 60_000,
    });
    return id;
  };
  const run = (args: Record<string, unknown> = {}) =>
    (reclassifyParkedApiErrorFlags as any)._handler({ db }, args);
  return { now, tables, db, park, run };
}

describe("reclassifyParkedApiErrorFlags", () => {
  test("a dry run names the rows and writes nothing", async () => {
    const f = parkFixture();
    f.park("conversations_a");
    f.park("conversations_b");
    const res = await f.run();
    expect(res).toMatchObject({ dry_run: true, scanned: 2, changed: 2, is_done: true });
    expect(res.changes.map((c: any) => c.id).sort()).toEqual(["conversations_a", "conversations_b"]);
    expect(res.changes[0]).toMatchObject({ from: "error", to: "limit", agent_type: "codex" });
    // The point of a dry run: the rows still say what they said.
    expect(f.tables.conversations.every((c) => c.pending_api_error_kind === "error")).toBe(true);
  });

  test("dry run is what you get unless you ask for a write", async () => {
    const f = parkFixture();
    f.park("conversations_a");
    expect((await f.run({})).dry_run).toBe(true);
    expect((await f.run({ dry_run: true })).dry_run).toBe(true);
    expect(f.tables.conversations[0].pending_api_error_kind).toBe("error");
  });

  test("a real run re-stamps the park, and running it again changes nothing", async () => {
    const f = parkFixture();
    f.park("conversations_a");
    const first = await f.run({ dry_run: false });
    expect(first).toMatchObject({ dry_run: false, changed: 1 });
    expect(f.tables.conversations[0]).toMatchObject({
      pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: f.now - 60_000,
    });
    // Idempotent: the second pass finds nothing left to do.
    const second = await f.run({ dry_run: false });
    expect(second.changed).toBe(0);
    expect(second.changes).toEqual([]);
  });

  test("the pass is bounded and resumes from its cursor", async () => {
    const f = parkFixture();
    for (let i = 0; i < 5; i++) f.park(`conversations_${i}`);
    const first = await f.run({ batch: 2 });
    expect(first).toMatchObject({ scanned: 2, changed: 2, is_done: false });
    const second = await f.run({ batch: 2, cursor: first.cursor });
    expect(second).toMatchObject({ scanned: 2, is_done: false });
    // The second page reaches rows the first did not.
    const seen = [...first.changes, ...second.changes].map((c: any) => c.id);
    expect(new Set(seen).size).toBe(4);
    const third = await f.run({ batch: 2, cursor: second.cursor });
    expect(third.is_done).toBe(true);
  });

  test("an operator cannot ask for an unbounded pass", async () => {
    // The hard cap is the whole reason this exists: the sibling backfill reads
    // 1000 rows in one transaction and dies on prod with "too many system
    // operations". A caller asking for more must still get a bounded page.
    const f = parkFixture();
    for (let i = 0; i < 520; i++) f.park(`conversations_${i}`);
    const huge = await f.run({ batch: 10_000 });
    expect(huge.scanned).toBe(500);
    expect(huge.is_done).toBe(false);
    // And the default is smaller still.
    expect((await f.run({})).scanned).toBe(100);
  });

  test("a nonsense batch size is coerced, never trusted", async () => {
    const f = parkFixture();
    for (let i = 0; i < 12; i++) f.park(`conversations_${i}`);
    expect((await f.run({ batch: 0 })).scanned).toBe(1);
    expect((await f.run({ batch: -5 })).scanned).toBe(1);
    expect((await f.run({ batch: 3.7 })).scanned).toBe(3);
  });

  test("a session the human already continued is left alone", async () => {
    const f = parkFixture();
    f.park("conversations_continued");
    // A real turn after the banner: the session moved on under its own power.
    f.tables.messages.push({
      _id: "messages_later", conversation_id: "conversations_continued", role: "assistant",
      content: "Picking the migration back up.", timestamp: f.now - 10_000,
    });
    const res = await f.run({ dry_run: false });
    expect(res.changed).toBe(0);
    expect(f.tables.conversations[0].pending_api_error_kind).toBe("error");
  });

  test("a killed or completed session is left alone", async () => {
    const f = parkFixture();
    f.park("conversations_killed", { inbox_killed_at: f.now - 5_000 });
    f.park("conversations_done", { status: "completed" });
    const res = await f.run({ dry_run: false });
    expect(res).toMatchObject({ changed: 0, skipped_settled: 2 });
    expect(f.tables.conversations.every((c) => c.pending_api_error_kind === "error")).toBe(true);
  });

  test("a park of another kind keeps its own stamp", async () => {
    const f = parkFixture();
    f.park("conversations_auth", { pending_api_error_kind: "auth" }, "Login expired · Please run /login");
    f.park("conversations_throttle", { pending_api_error_kind: "throttle" },
      "Rate limited · the request burst exceeded the account's per-minute rate limit · retried automatically");
    const res = await f.run({ dry_run: false });
    expect(res.changed).toBe(0);
    expect(f.tables.conversations.map((c) => c.pending_api_error_kind)).toEqual(["auth", "throttle"]);
  });

  test("a re-stamped codex park is admitted by the recovery loop", async () => {
    // The whole point: kind "error" is outside the blocked set for every agent,
    // and "limit" is inside codex's. Re-stamping is what puts the row in front
    // of autoSwitchCheck.
    expect(blockedKindsForAgent("codex").has("error")).toBe(false);
    expect(blockedKindsForAgent("codex").has("limit")).toBe(true);
  });
});

// A session's own card acts on itself: the revive is scoped to the named
// conversation, and the rest of the blocked fleet — including workers the
// fleet banner would dismiss on the same click — is left exactly as it was.
describe("requestAccountSwitch scoped to conversation ids", () => {
  const auth = { async getUserIdentity() { return { subject: "users_owner|session" }; } };
  test("continues only the named session and dismisses nothing else", async () => {
    const f = fixture();
    const target = f.conversation("conversations_target", "limit");
    const other = f.conversation("conversations_other", "limit");
    const worker = f.conversation("conversations_worker", "limit", { is_subagent: true, runs_in_parent: true });
    f.tables.conversations.push(target, other, worker);
    const res = await (requestAccountSwitch as any)._handler({ db: f.db, auth }, {
      conversation_ids: [target._id],
      continue_client_ids: { [target._id]: "acct-revive-x-conversations_target" },
    });
    expect(res.conversations).toBe(1);
    expect(res.dismissed_subagents).toBe(0);
    expect(f.tables.daemon_commands).toHaveLength(1);
    expect(JSON.parse(f.tables.daemon_commands[0].args)).toMatchObject({
      conversation_ids: [target._id], client_ids: { [target._id]: "acct-revive-x-conversations_target" },
    });
    // Untouched: the other park keeps its flag, the worker was not dismissed.
    expect(other.pending_api_error).toBe(true);
    expect(worker.pending_api_error).toBe(true);
  });
  test("a store request id binds the swapping machine's command, and a replay queues nothing", async () => {
    const f = fixture();
    const target = f.conversation("conversations_target", "limit");
    f.tables.conversations.push(target);
    const args = { conversation_ids: [target._id], request_id: "switch-1" };
    const first = await (requestAccountSwitch as any)._handler({ db: f.db, auth }, args);
    const again = await (requestAccountSwitch as any)._handler({ db: f.db, auth }, args);
    expect(f.tables.daemon_commands).toHaveLength(1);
    expect(f.tables.daemon_commands[0]).toMatchObject({ command: "switch_account", request_id: "switch-1", target_device_id: "mac" });
    expect(again.command_ids).toEqual(first.command_ids);
  });
  test("continuing selected sessions leaves other fleet hosts on their own accounts", async () => {
    const f = fixture();
    f.device.cc_accounts.profiles.push({ name: "ashley", email: "ashley@example.com" } as any);
    f.tables.devices.push({
      ...f.device, _id: "devices_host", device_id: "host", is_remote: true,
      cc_accounts: { ...f.device.cc_accounts, fleet_store: true, launch_profile: "current" },
    });
    const target = f.conversation("conversations_target", "limit");
    f.tables.conversations.push(target, f.conversation("conversations_other", "limit", { owner_device_id: "host" }));
    await (requestAccountSwitch as any)._handler({ db: f.db, auth }, {
      email: "ashley@example.com", conversation_ids: [target._id],
    });
    expect(f.tables.daemon_commands.map(c => c.target_device_id)).toEqual(["mac"]);
  });
  test("records what the person did, so the park card can follow it", async () => {
    const f = fixture();
    f.device.cc_accounts.profiles.push({ name: "spare", email: "spare@example.com", token: { expires_at: f.now + 86_400_000 } } as any);
    const target = f.conversation("conversations_target", "limit");
    f.tables.conversations.push(target);
    await (requestAccountSwitch as any)._handler({ db: f.db, auth }, { email: "spare@example.com", conversation_ids: [target._id] });
    expect(f.device.cc_auto_switch_state).toMatchObject({
      last_action: "manual",
      last_decision: { kind: "switch", target_name: "spare", target_email: "spare@example.com", parked_count: 1 },
    });
    expect(f.device.cc_auto_switch_state.last_decision.at).toBe(f.device.cc_auto_switch_state.last_action_at);
  });
  test("a continue of the whole fleet is not cut off at 30", async () => {
    const f = fixture();
    const rows = Array.from({ length: 31 }, (_, i) => f.conversation(`conversations_b${i}`, "limit"));
    f.tables.conversations.push(...rows);
    const res = await (requestAccountSwitch as any)._handler({ db: f.db, auth }, {});
    expect(res.conversations).toBe(31);
    const args = JSON.parse(f.tables.daemon_commands[0].args);
    expect(args.conversation_ids).toHaveLength(31);
  });
  test("a banner press whose sessions already recovered still dismisses the workers it said it would", async () => {
    const f = fixture();
    f.device.cc_accounts.profiles.push({ name: "spare", email: "spare@example.com", token: { expires_at: f.now + 86_400_000 } } as any);
    const recovered = f.conversation("conversations_recovered", "limit", { pending_api_error: false });
    const worker = f.conversation("conversations_worker", "limit", { is_subagent: true, runs_in_parent: true });
    const parkedLater = f.conversation("conversations_later", "limit");
    f.tables.conversations.push(recovered, worker, parkedLater);
    const res = await (requestAccountSwitch as any)._handler({ db: f.db, auth }, {
      email: "spare@example.com", continue_client_ids: { [recovered._id]: "acct-revive-x-conversations_recovered" },
    });
    expect(res).toMatchObject({ conversations: 0, command_ids: [], dismissed_subagents: 1 });
    expect(worker.pending_api_error).toBeFalsy();
    // No account moved, and a session the press never named stays parked.
    expect(f.tables.daemon_commands).toHaveLength(0);
    expect(parkedLater.pending_api_error).toBe(true);
  });
  test("a named worker is acted on, an unblocked id is ignored", async () => {
    const f = fixture();
    const worker = f.conversation("conversations_worker", "limit", { is_subagent: true, runs_in_parent: true });
    const healthy = f.conversation("conversations_healthy", "limit", { pending_api_error: false });
    f.tables.conversations.push(worker, healthy);
    const res = await (requestAccountSwitch as any)._handler({ db: f.db, auth }, { conversation_ids: [worker._id, healthy._id] });
    expect(res.conversations).toBe(1);
    expect(JSON.parse(f.tables.daemon_commands[0].args).conversation_ids).toEqual([worker._id]);
  });
});

describe("token switches through the backend handler", () => {
  // The machine's keychain login is "current" (pegged). "tok" is a saved
  // account whose login is dead but whose minted setup-token is live.
  const withToken = (f: ReturnType<typeof fixture>, usage: any) => {
    f.device.cc_accounts.profiles.push({
      name: "tok", email: "tok@example.com", login_expired_at: f.now - 86_400_000,
      setup_token: { stored_at: f.now - 1000, expires_at: f.now + 300 * 86_400_000 }, usage,
    } as any);
  };

  test("auto-switch picks the token-backed dead login and pins the restarted sessions to it", async () => {
    const f = fixture();
    f.device.cc_auto_switch = true;
    withToken(f, { fetched_at: f.now - 1_000, session: { percent: 10, resets_at: f.now + 3_600_000 } });
    const parked = f.conversation("conversations_limit", "limit", { cc_account: undefined });
    f.tables.conversations.push(parked);
    expect(await f.run()).toMatchObject({ acted: "switch", profile: "tok", conversations: 1 });
    const command = f.tables.daemon_commands[0];
    expect(command.command).toBe("switch_account");
    expect(JSON.parse(command.args)).toMatchObject({ profile: "tok", conversation_ids: [parked._id] });
    // The row is corrected before the daemon kills the process, so the resume sources the token.
    expect(parked.cc_account).toBe("tok");
    expect(f.device.cc_auto_switch_state.last_decision).toMatchObject({ kind: "switch", target_name: "tok", from_email: "current@example.com" });
  });

  test("with the fleet on the token, a park of a token session is judged by the token account's meters", async () => {
    const f = fixture();
    f.device.cc_accounts.launch_profile = "tok";
    f.device.cc_accounts.active_since = f.now - 3_600_000;
    // The token account has room and its reading is fresher than the park settled.
    withToken(f, { fetched_at: f.now - 1_000, session: { percent: 10, resets_at: f.now + 3_600_000 } });
    const onToken = f.conversation("conversations_tok", "limit", { cc_account: "tok", pending_api_error_at: f.now - 600_000, updated_at: f.now - 600_000 });
    const unpinned = f.conversation("conversations_old", "limit", { cc_account: undefined, pending_api_error_at: f.now - 600_000, updated_at: f.now - 600_000 });
    f.tables.conversations.push(onToken, unpinned);
    // The keychain login is pegged, but the fleet is not on it: a free
    // continue, staged behind a probe because two rows are parked.
    expect(await f.run()).toMatchObject({ acted: "continue", conversations: 1, staged: 1, restarted: 1 });
    // The unpinned one (the probe) ran on the keychain and is restarted with
    // its pin corrected to the token account; the token session gets a plain
    // continue once the probe has cleared.
    expect(f.db._inserted.filter((i: any) => i.table === "pending_messages")).toHaveLength(0);
    unpinned.pending_api_error = false;
    const tick = await (throttleContinueCheck as any)._handler({ db: f.db, scheduler: f.scheduler }, { user_id: "users_owner" });
    expect(tick).toMatchObject({ acted: "released", remaining: 0 });
    const sent = f.db._inserted.filter((i: any) => i.table === "pending_messages");
    expect(sent.map((i: any) => i.doc.conversation_id)).toEqual([onToken._id]);
    expect(unpinned.cc_account).toBe("tok");
    expect(JSON.parse(f.tables.daemon_commands[0].args)).toMatchObject({ conversation_ids: [unpinned._id], continue_blocked: true });
    expect(JSON.parse(f.tables.daemon_commands[0].args).profile).toBeUndefined();
  });

  test("with the fleet on the token, a pegged token account is not rescued by the keychain login's meters", async () => {
    const f = fixture();
    f.device.cc_accounts.launch_profile = "tok";
    f.device.cc_accounts.active_since = f.now - 3_600_000;
    // The keychain login has room now; the token account is pegged.
    f.device.cc_accounts.profiles[0].usage = { fetched_at: f.now - 1_000, session: { percent: 5, resets_at: f.now + 3_600_000 } } as any;
    withToken(f, { fetched_at: f.now - 1_000, session: { percent: 100, resets_at: f.now + 3_600_000 } });
    f.tables.conversations.push(f.conversation("conversations_tok", "limit", { cc_account: "tok", pending_api_error_at: f.now - 600_000, updated_at: f.now - 600_000 }));
    const res = await f.run();
    expect(res.acted).not.toBe("continue");
    expect(f.tables.daemon_commands).toHaveLength(0);
  });
});

describe("staged continue behind a probe after a limit reset", () => {
  // Five sessions parked on the active account's window; the window rolled.
  const staged = () => {
    const f = fixture();
    f.device.cc_accounts.profiles[0].usage = { fetched_at: f.now, session: { percent: 100, resets_at: f.now - 5_000 } } as any;
    const rows = [1, 2, 3, 4, 5].map((n) =>
      f.conversation(`conversations_l${n}`, "limit", {
        cc_account: undefined,
        pending_api_error_at: f.now - (6 - n) * 60_000,
        updated_at: f.now - (6 - n) * 60_000,
      }),
    );
    f.tables.conversations.push(...rows);
    const sentIds = () => f.db._inserted.filter((i: any) => i.table === "pending_messages").map((i: any) => i.doc.conversation_id);
    const tick = (slot?: boolean) => (throttleContinueCheck as any)._handler({ db: f.db, scheduler: f.scheduler }, { user_id: "users_owner", ...(slot ? { slot } : {}) });
    return { ...f, rows, sentIds, tick };
  };

  test("the loop continues only the most recently parked session and books the paced tick", async () => {
    const f = staged();
    expect(await f.run()).toMatchObject({ acted: "continue", conversations: 1, staged: 4 });
    expect(f.sentIds()).toEqual(["conversations_l5"]);
    const state = f.device.cc_auto_switch_state;
    expect(state.limit_probe).toMatchObject({ conversation_id: "conversations_l5", kind: "limit" });
    expect(state.throttle_check_at).toBe(state.limit_probe.at + 20_000);
    expect(f.scheduled.some((s) => s.at === state.throttle_check_at)).toBe(true);
    // The continue attempt is recorded once for the whole release.
    expect(state.attempts.filter((a: any) => a.profile === AUTO_SWITCH_CONTINUE_KEY)).toHaveLength(1);
  });

  test("a probe still parked on its old stamp is left to settle; once clear, the rest go out in batches", async () => {
    const f = staged();
    await f.run();
    expect(await f.tick()).toMatchObject({ acted: "probe_settling" });
    expect(f.sentIds()).toEqual(["conversations_l5"]);
    // The probe's continue was delivered and the session is working again.
    f.rows[4].pending_api_error = false;
    expect(await f.tick()).toMatchObject({ acted: "released", continued: 3, remaining: 1 });
    expect(f.sentIds()).toEqual(["conversations_l5", "conversations_l1", "conversations_l2", "conversations_l3"]);
    expect(f.device.cc_auto_switch_state.limit_probe).toBeDefined();
    for (const id of ["conversations_l1", "conversations_l2", "conversations_l3"]) {
      f.rows.find((r) => r._id === id)!.pending_api_error = false;
    }
    // A tick outside the line's times sends nothing; the one it booked does.
    expect(await f.tick()).toMatchObject({ acted: "in_line", remaining: 1 });
    expect(f.sentIds()).toHaveLength(4);
    expect(await f.tick(true)).toMatchObject({ acted: "released", continued: 1, remaining: 0 });
    expect(f.sentIds()).toContain("conversations_l4");
    expect(f.device.cc_auto_switch_state.limit_probe).toBeUndefined();
    expect(f.device.cc_auto_switch_state.throttle_check_at).toBeUndefined();
  });

  test("a probe that parks again on the same limit releases nothing and hands back to the account loop", async () => {
    const f = staged();
    await f.run();
    const probeAt = f.device.cc_auto_switch_state.limit_probe.at;
    f.rows[4].pending_api_error_at = probeAt + 5_000;
    f.rows[4].updated_at = probeAt + 5_000;
    expect(await f.tick()).toMatchObject({ acted: "probe_reparked", probe: "conversations_l5" });
    expect(f.sentIds()).toEqual(["conversations_l5"]);
    expect(f.device.cc_auto_switch_state.limit_probe).toBeUndefined();
    expect(f.scheduled.some((s) => s.delay === 0)).toBe(true);
    // The account loop reads the fresh park against the continue it already
    // spent: no second continue, exhausted until the next known reset. The
    // immediate pass lands in the probe's own cooldown and books the look
    // right after it; that look is what decides.
    f.device.cc_accounts.profiles[0].usage = { fetched_at: f.now, session: { percent: 100, resets_at: f.now + 3_600_000 } } as any;
    expect(await f.run()).toMatchObject({ acted: "cooldown" });
    expect(f.device.cc_auto_switch_state.next_check_at).toBe(f.device.cc_auto_switch_state.last_action_at + 3 * 60_000 + 5_000);
    f.device.cc_auto_switch_state.last_action_at = f.now - 4 * 60_000;
    f.device.cc_auto_switch_state.next_check_at = undefined;
    const res = await f.run();
    expect(res).toMatchObject({ acted: "exhausted" });
    expect((res as any).next_check_at).toBe(f.now + 3_600_000 + 2 * 60_000);
    expect(f.sentIds()).toEqual(["conversations_l5"]);
  });

  test("ask mode still proposes a switch instead of probing when the account is pegged", async () => {
    const f = staged();
    f.device.cc_recovery_ask = true;
    f.device.cc_accounts.profiles[0].usage = { fetched_at: f.now, session: { percent: 100, resets_at: f.now + 3_600_000 } } as any;
    f.device.cc_accounts.profiles.push({
      name: "roomier", email: "roomier@example.com", token: { expires_at: f.now + 86_400_000 },
      usage: { fetched_at: f.now - 1_000, session: { percent: 2, resets_at: f.now + 3_600_000 } },
    } as any);
    expect(await f.run()).toMatchObject({ acted: "proposed", profile: "roomier" });
    expect(f.sentIds()).toEqual([]);
    expect(f.device.cc_auto_switch_state.limit_probe).toBeUndefined();
    expect(f.device.cc_auto_switch_state.last_decision).toMatchObject({ kind: "propose", target_email: "roomier@example.com" });
  });
});

import { describe, expect, test } from "bun:test";
import { autoSwitchCheck, requestAccountSwitch } from "./accountSwitch";
import { AUTO_SWITCH_CODEX_CONTINUE_KEY, AUTO_SWITCH_CONTINUE_KEY, resetCreditAttemptKey } from "./ccAccountsShared";
import { fixture } from "./accountSwitch.recovery.testkit";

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

  for (const kind of ["limit", "auth"]) for (const records of [true, false]) test("an unmetered host probes once per " + kind + " incident unless reserved for records, records=" + records, async () => {
    const f = codexFixture();
    f.tables.devices.push({ _id: "devices_host", device_id: "host", is_remote: true, user_id: "users_owner",
      last_seen: f.now, reserved_for: records ? "records, until further notice" : undefined });
    const park = { ...f.park(), pending_api_error_kind: kind, owner_device_id: "host", pending_api_error_at: f.now - 1800000 };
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
    expect(f.scheduled.filter((s) => s.at)).toHaveLength(1);
    park.pending_api_error_at = f.now - 1200000;
    expect(await f.run()).toMatchObject({ acted: "codex_continue" });
  });

  for (const [remote, one_brief] of [[false], [true], [false, true]]) test("a manual switch with recovery off waits for the selected " + (remote ? "host" : "laptop") + " login" + (one_brief ? ", for a session held to its brief too" : ""), async () => {
    const f = codexFixture();
    Object.assign(f.device, { cc_auto_switch: false, cc_auto_continue: false, cc_recovery_ask: false });
    const accounts = (f.device as any).codex_accounts;
    accounts.can_switch = true;
    accounts.profiles.push({ name: "next", email: "next@example.org", usage: { fetched_at: f.now, weekly: { percent: 5 } } });
    const host = { _id: "devices_host", device_id: "host", is_remote: true, user_id: "users_owner",
      last_seen: f.now, codex_accounts: { active_email: accounts.active_email, profiles: [] } };
    if (remote) f.tables.devices.push(host);
    const park = { ...f.park(), owner_device_id: remote ? "host" : "mac", one_brief };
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

  // The booked checks run as the scheduler would run them: their own arguments, at their own time.
  const booked = (f: any) => {
    const jobs: { at: number; args: any }[] = [];
    // The checks alone: a changed session row also books its sync delivery.
    const book = (at: number, args: any) => { if (args?.user_id) jobs.push({ at, args }); };
    let clock = f.now;
    const scheduler = {
      runAt: async (at: number, _fn: unknown, args: any) => book(at, args),
      runAfter: async (ms: number, _fn: unknown, args: any) => book(clock + ms, args),
    };
    const auth = { async getUserIdentity() { return { subject: "users_owner|session" }; } };
    const at = async <T>(time: number, fn: () => Promise<T>): Promise<T> => {
      const original = Date.now;
      clock = time;
      for (const device of f.tables.devices) device.last_seen = time - (device.behind ?? 0);
      Date.now = () => clock;
      try { return await fn(); } finally { Date.now = original; }
    };
    const check = (args: any) => (autoSwitchCheck as any)._handler({ db: f.db, scheduler }, args);
    return {
      jobs,
      checkAt: (time: number, args: any = { user_id: "users_owner" }) => at(time, () => check(args)),
      next: () => { const job = jobs.sort((a, b) => a.at - b.at).shift()!; return at(job.at, () => check(job.args)); },
      switchAt: (time: number, profile: string, from: string, to: string) => at(time, () => (requestAccountSwitch as any)._handler(
        { db: f.db, scheduler, auth }, { device_id: "mac", continue_blocked: false, codex_switch: { profile, from, to } })),
    };
  };
  const withNext = (f: any) => {
    const accounts = f.device.codex_accounts;
    accounts.can_switch = true;
    accounts.profiles.push({ name: "next", email: "next@example.org", usage: { fetched_at: f.now, weekly: { percent: 5, resets_at: f.now + 86_400_000 } } });
    return accounts;
  };

  for (const otherLaptop of [false, true]) test("a check during the cooldown leaves the booked one to bring the host back" + (otherLaptop ? ", on the laptop that switched" : ""), async () => {
    const f = codexFixture();
    Object.assign(f.device, { cc_auto_switch: true, cc_recovery_ask: false });
    const accounts = withNext(f);
    const host: any = { _id: "devices_host", device_id: "host", is_remote: true, user_id: "users_owner", last_seen: f.now,
      codex_accounts: { active_email: accounts.active_email, profiles: [] } };
    f.tables.devices.push(host);
    f.tables.conversations.push({ ...f.park(), owner_device_id: "host" });
    const b = booked(f);
    expect(await b.checkAt(f.now)).toMatchObject({ acted: "codex_switch" });
    f.tables.daemon_commands[0].executed_at = f.now + 9_000;
    accounts.active_email = host.codex_accounts.active_email = "next@example.org";
    accounts.active_since = f.now + 9_000;
    expect(await b.checkAt(f.now + 10_000)).toMatchObject({ acted: "cooldown" });
    expect(f.device.cc_auto_switch_state.codex_pending).toBeUndefined();
    expect(f.tables.pending_messages).toHaveLength(0);
    if (otherLaptop) {
      (f.device as any).behind = 1;
      f.tables.devices.push({ ...f.device, behind: 0, device_id: "other", _id: "devices_other", cc_auto_switch_state: {}, codex_accounts: undefined });
    }
    for (const profile of accounts.profiles) profile.usage.fetched_at = f.now + 170_000; // the daemon reads the meters every few minutes
    expect(b.jobs).toHaveLength(1);
    expect(await b.next()).toMatchObject({ acted: "codex_continue", conversations: 1 });
    expect(f.tables.pending_messages).toHaveLength(1);
    expect(f.tables.daemon_commands).toHaveLength(1);
  });

  for (const outcome of ["confirmed", "refused"] as const) for (const checked of [true, false])
    test("with recovery off, a " + outcome + " switch frees the menu " + (checked ? "at its check" : "at once"), async () => {
      const f = codexFixture();
      Object.assign(f.device, { cc_auto_switch: false, cc_auto_continue: false, cc_recovery_ask: false });
      const accounts = withNext(f);
      const from = accounts.active_email;
      const b = booked(f);
      await b.switchAt(f.now, "next", from, "next@example.org");
      await expect(b.switchAt(f.now + 1_000, "next", from, "next@example.org")).rejects.toThrow("already in progress");
      f.tables.daemon_commands[0].executed_at = f.now + 2_000;
      if (outcome === "refused") f.tables.daemon_commands[0].error = "busy";
      else accounts.active_email = "next@example.org";
      if (checked) {
        expect(await b.next()).toMatchObject({ acted: "off" });
        expect(f.device.cc_auto_switch_state.codex_pending).toBeUndefined();
      }
      const again = outcome === "refused" ? ["next", from, "next@example.org"] : ["codex-a", "next@example.org", from];
      await b.switchAt(f.now + (checked ? 200_000 : 3_000), again[0], again[1], again[2]);
      expect(f.tables.daemon_commands).toHaveLength(2);
      expect(f.device.cc_auto_switch_state.codex_pending.to).toBe(again[2]);
      expect(f.tables.pending_messages).toHaveLength(0);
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
    expect(commandArgs(f)).toEqual([{ codex_switch: { profile: "next", from: "codex@example.com", to: "next@example.org" }, continue_blocked: false, cause: "app" }]);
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
      continue_blocked: false, cause: "automatic: limit check",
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

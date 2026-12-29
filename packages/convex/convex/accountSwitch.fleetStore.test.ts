import { describe, expect, test } from "bun:test";
import { insertSwitchCommands } from "./accountSwitch";
import { makeFakeDb } from "./testDb";
import { accountOfSession } from "./lib/sessionAccount";
import { fleetModels } from "@codecast/shared/contracts";
import {
  activeTokenProfile,
  continueNeedsRestart,
  fleetAccount,
  parkedOnActiveAccount,
  resumePinFor,
  AUTO_SWITCH_ATTEMPT_EVIDENCE_MS,
} from "./ccAccountsShared";
import { withLineHostRefused } from "./lineHostAccounts.testkit";
import { awaitsManualTarget, decideSwitchAhead, dropLineHostRefused, fleetHostFollowsSwitch, holdsManualTarget, MANUAL_SWITCH_FLIGHT_MS, MANUAL_TARGET_HOLD_MS, SWITCH_AHEAD_COOLDOWN_MS } from "./ccSwitchAhead";

withLineHostRefused("refused@example.com");

// A machine whose sessions run on the fleet store (cli/ccAccounts.ts): the
// store carries launch_profile and every session launched on it reads it. A
// running session keeps the credential it started with.
const now = 10_000_000;
const usage = (session: number, weekly = 10, fetched_at = now - 1000) => ({
  fetched_at,
  session: { percent: session, resets_at: now + 3_600_000 },
  weekly: { percent: weekly, resets_at: now + 86_400_000 },
});
const accounts = {
  active_email: "keychain@x.com",
  launch_profile: "fleet",
  fleet_store: true,
  active_since: now - 3_600_000,
  profiles: [
    { name: "keychain", email: "keychain@x.com", usage: usage(5) },
    { name: "fleet", email: "fleet@x.com", usage: usage(96) },
    { name: "roomy", email: "roomy@x.com", usage: usage(20), setup_token: { stored_at: 1, expires_at: now + 1e10 } },
    { name: "tight", email: "tight@x.com", usage: usage(94) },
  ],
};
const device = { device_id: "mac", cc_accounts: accounts } as any;

describe("fleet store: the store is the account, nothing is pinned", () => {
  test("the fleet account is the store's profile and needs no restart", () => {
    expect(fleetAccount(accounts, now)).toEqual({ email: "fleet@x.com", profile: "fleet", viaToken: false });
    expect(activeTokenProfile(accounts, now)).toBeUndefined();
  });

  test("a limit park restarts onto the store, since its process may hold an account the store left", () => {
    // 2026-11-14: switch ahead moved the store off claude2 with nothing parked;
    // sessions parked on claude2 hours later and a plain continue retried it.
    expect(continueNeedsRestart({ pending_api_error_kind: "limit" }, device, now)).toBe(true);
    expect(continueNeedsRestart({ pending_api_error_kind: "connection" }, device, now)).toBe(false);
    expect(parkedOnActiveAccount({}, device, now)).toBe(true);
    expect(continueNeedsRestart({ pending_api_error_kind: "limit", cc_account: "roomy" }, device, now)).toBe(true);
    // An automatic pin is dropped at resume, so the session lands on the store.
    expect(resumePinFor({ cc_account: "roomy", cc_account_auto: true }, device, now)).toBeUndefined();
    // A person's --account pin stays.
    expect(resumePinFor({ cc_account: "roomy" }, device, now)).toBe("roomy");
  });

  test("a pin to a pooled copy holds only while the store carries that copy, since the copy runs nowhere else", () => {
    const pooled = { ...device, cc_accounts: { ...accounts, launch_profile: "pool-a", profiles: [
      ...accounts.profiles,
      { name: "pool-a", email: "a@x.com", pool_share_id: "s-a", usage: usage(10), setup_token: { stored_at: 1, expires_at: now + 1e10 } },
      { name: "pool-b", email: "b@x.com", pool_share_id: "s-b", usage: usage(10), setup_token: { stored_at: 1, expires_at: now + 1e10 } },
    ] } };
    expect(resumePinFor({ cc_account: "pool-a" }, pooled, now)).toBe("pool-a");
    // The resume runs on the store, so the row stops naming an account the session is not on.
    expect(resumePinFor({ cc_account: "pool-b" }, pooled, now)).toBeUndefined();
    const held = { family: "opus", profile: "pool-b", at: now, tried: [] };
    expect(resumePinFor({ cc_account: "pool-b", cc_account_auto: true, cc_account_model_pin: held }, pooled, now)).toBeUndefined();
    expect(resumePinFor({ cc_account: "roomy" }, pooled, now)).toBe("roomy");
  });

  // What the machine reports while its store cannot launch: no fleet_store. A lapsed store leaves the launch record
  // behind, and the copy's token still reads live; an emptied one may leave neither. Both launch on the machine's login.
  const copy = { name: "pool-a", email: "a@x.com", pool_share_id: "s-a", usage: usage(10), setup_token: { stored_at: 1, expires_at: now + 1e10 } };
  const offStore = (launch_profile?: string) => ({ active_email: "laptop@x.com", launch_profile, profiles: [copy, accounts.profiles[2]] });
  for (const [state, reported] of [["lapsed", offStore("pool-a")], ["empty", offStore()]] as const) {
    for (const is_remote of [true, false]) {
      test(`with the store ${state}, a restart on a ${is_remote ? "cloud host" : "laptop"} drops the pooled pin and shows the machine's login`, async () => {
        const host = { _id: "d1", user_id: "user_1", device_id: "mac", last_seen: now, is_remote, cc_accounts: reported } as any;
        expect(resumePinFor({ cc_account: "pool-a" }, host, now)).toBeUndefined();
        expect(resumePinFor({ cc_account: "pool-a", cc_account_auto: true }, host, now)).toBeUndefined();
        expect(fleetAccount(reported, now)).toEqual({ email: "laptop@x.com", viaToken: false });
        expect(activeTokenProfile(reported, now)).toBeUndefined();
        const db = makeFakeDb({ devices: [host] });
        const restarted = { user_id: "user_1", owner_device_id: "mac", agent_type: "claude_code" } as any;
        expect(await accountOfSession({ db }, restarted, now)).toBe("laptop@x.com");
        // An account of the person's own still runs on its own token.
        expect(resumePinFor({ cc_account: "roomy" }, host, now)).toBe("roomy");
      });
    }
  }

  test("a pin to a copy that was taken back is dropped at the restart, which shows the account the store carries", async () => {
    const left = { ...accounts, launch_profile: "pool-b", profiles: [...accounts.profiles, { ...copy, name: "pool-b", email: "b@x.com", pool_share_id: "s-b" }] };
    const host = { _id: "d1", user_id: "user_1", device_id: "mac", last_seen: now, is_remote: true, cc_accounts: left } as any;
    expect(resumePinFor({ cc_account: "pool-a" }, host, now)).toBeUndefined();
    expect(resumePinFor({ cc_account: "pool-a", cc_account_auto: true }, host, now)).toBeUndefined();
    const restarted = { user_id: "user_1", owner_device_id: "mac", agent_type: "claude_code" } as any;
    expect(await accountOfSession({ db: makeFakeDb({ devices: [host] }) }, restarted, now)).toBe("b@x.com");
    // With the last copy gone the session is on the machine's own login.
    const bare = { ...host, cc_accounts: { active_email: "laptop@x.com", profiles: [] } };
    expect(resumePinFor({ cc_account: "pool-a" }, bare, now)).toBeUndefined();
    expect(await accountOfSession({ db: makeFakeDb({ devices: [bare] }) }, restarted, now)).toBe("laptop@x.com");
    // The person's own saved login stays, and a machine that reports no accounts settles nothing.
    expect(resumePinFor({ cc_account: "roomy" }, host, now)).toBe("roomy");
    expect(resumePinFor({ cc_account: "pool-a" }, { ...host, cc_accounts: undefined }, now)).toBe("pool-a");
  });

  test("a person's own account keeps its token launch when no store is in use", () => {
    expect(fleetAccount({ ...offStore("roomy") }, now)).toEqual({ email: "roomy@x.com", profile: "roomy", viaToken: true });
  });
});

describe("decideSwitchAhead", () => {
  const base = { now, fleetEmail: "fleet@x.com", fleetSince: accounts.active_since, profiles: accounts.profiles, attempts: [] };

  test("leaves a near-limit account for the one with the most room", () => {
    expect(decideSwitchAhead(base)).toEqual({ profile: "keychain" });
  });

  test("stays while the fleet account has room", () => {
    const profiles = accounts.profiles.map((p) => (p.name === "fleet" ? { ...p, usage: usage(80) } : p));
    expect(decideSwitchAhead({ ...base, profiles })).toBeNull();
  });

  test("a weekly window near its limit counts too", () => {
    const profiles = accounts.profiles.map((p) => (p.name === "fleet" ? { ...p, usage: usage(10, 98) } : p));
    expect(decideSwitchAhead({ ...base, profiles })?.profile).toBe("keychain");
  });

  test("ignores a reading taken before the fleet last moved", () => {
    const profiles = accounts.profiles.map((p) => (p.name === "fleet" ? { ...p, usage: usage(99, 10, now - 10_000) } : p));
    expect(decideSwitchAhead({ ...base, profiles, fleetSince: now - 5_000 })).toBeNull();
  });

  test("never moves onto another near-limit account or one barely better", () => {
    const profiles = accounts.profiles.filter((p) => p.name === "fleet" || p.name === "tight");
    expect(decideSwitchAhead({ ...base, profiles })).toBeNull();
  });

  test("a model-scoped week counts only for the models the fleet runs", () => {
    // 2026-10-04: an Opus fleet was moved onto an account at 85% because every
    // account at 5-65% of its week had a pegged Fable week.
    const fable = (u: ReturnType<typeof usage>) => ({ ...u, weekly_scoped: { percent: 100, resets_at: now + 86_400_000, label: "Fable" } });
    const profiles = [
      { name: "fleet", email: "fleet@x.com", usage: usage(10, 98) },
      { name: "fableSpent", email: "fable@x.com", usage: fable(usage(5, 5)) },
      { name: "busy", email: "busy@x.com", usage: usage(5, 60) },
    ];
    expect(decideSwitchAhead({ ...base, profiles, models: ["claude-opus-5-5"] })).toEqual({ profile: "fableSpent" });
    expect(decideSwitchAhead({ ...base, profiles, models: ["claude-fable-5-1"] })).toEqual({ profile: "busy" });
    // A pegged Fable week on the fleet account does not drive an Opus fleet away.
    const onFable = [{ name: "fleet", email: "fleet@x.com", usage: fable(usage(10, 50)) }, profiles[2]];
    expect(decideSwitchAhead({ ...base, profiles: onFable, models: ["claude-opus-5-5"] })).toBeNull();
    expect(decideSwitchAhead({ ...base, profiles: onFable, models: ["claude-fable-5-1"] })).toEqual({ profile: "busy" });
  });

  test("two Fable sessions do not move a mostly Opus fleet off an account with room", () => {
    // 2026-11-14: mike at 9% of its session and 34% of its week, Fable week
    // full on every account; switch ahead moved the fleet onto peter at 75%.
    const fable = (u: ReturnType<typeof usage>) => ({ ...u, weekly_scoped: { percent: 100, resets_at: now + 86_400_000, label: "Fable" } });
    const profiles = [
      { name: "fleet", email: "fleet@x.com", usage: fable(usage(9, 34)) },
      { name: "peter", email: "peter@x.com", usage: usage(16, 75) },
    ];
    const running = [...Array.from({ length: 29 }, () => "claude-opus-5-5"), "claude-fable-5-2", "claude-fable-5-2"];
    expect(decideSwitchAhead({ ...base, profiles, models: fleetModels(running) })).toBeNull();
  });

  test("on its last call the fleet takes any account below the thresholds", () => {
    const profiles = [{ name: "fleet", email: "fleet@x.com", usage: usage(10, 99) }, { name: "close", email: "close@x.com", usage: usage(10, 92) }];
    expect(decideSwitchAhead({ ...base, profiles })).toEqual({ profile: "close" });
    const notYet = [{ ...profiles[0], usage: usage(10, 97) }, profiles[1]];
    expect(decideSwitchAhead({ ...base, profiles: notYet })).toBeNull();
  });

  test("waits out the cooldown and skips an account tried this window without fresh evidence", () => {
    expect(decideSwitchAhead({ ...base, lastActionAt: now - SWITCH_AHEAD_COOLDOWN_MS + 1000 })).toBeNull();
    const attempts = [{ profile: "keychain", at: now - AUTO_SWITCH_ATTEMPT_EVIDENCE_MS / 2 }];
    expect(decideSwitchAhead({ ...base, attempts })).toEqual({ profile: "roomy" });
  });
});

describe("a manual switch holds the fleet on the account the person picked", () => {
  const decision = { kind: "switch" as const, target_email: "fleet@x.com" };
  const held = (over: Record<string, unknown> = {}) => holdsManualTarget({
    now,
    fleetEmail: "fleet@x.com",
    usage: usage(21),
    lastAction: "manual",
    lastActionAt: now - 60_000,
    decision,
    ...over,
  });

  test("stays while that account has room, including when its meter has not been read", () => {
    expect(held()).toBe(true);
    expect(held({ usage: null })).toBe(true);
  });

  test("leaves once the account is near a limit, the hold expires, or this was not a switch onto it", () => {
    expect(held({ usage: usage(96) })).toBe(false);
    expect(held({ lastActionAt: now - MANUAL_TARGET_HOLD_MS - 1 })).toBe(false);
    expect(held({ fleetEmail: "other@x.com" })).toBe(false);
    expect(held({ decision: { kind: "continue", target_email: "fleet@x.com" } })).toBe(false);
    expect(held({ lastAction: "switch:other" })).toBe(false);
  });

  test("a switch that has not reached the fleet email yet stays in flight", () => {
    const flight = {
      now,
      fleetEmail: "other@x.com",
      lastAction: "manual",
      lastActionAt: now - 60_000,
      decision,
    };
    expect(awaitsManualTarget(flight)).toBe(true);
    expect(holdsManualTarget({ ...flight, usage: usage(99) })).toBe(false);
    expect(awaitsManualTarget({ ...flight, fleetEmail: "fleet@x.com" })).toBe(false);
    // Past the time its command lives, the machine was moved again or never moved.
    expect(awaitsManualTarget({ ...flight, lastActionAt: now - MANUAL_SWITCH_FLIGHT_MS })).toBe(true);
    expect(awaitsManualTarget({ ...flight, lastActionAt: now - MANUAL_SWITCH_FLIGHT_MS - 1 })).toBe(false);
    expect(awaitsManualTarget({ ...flight, lastAction: "ahead:other" })).toBe(false);
  });
});

describe("a switch on the fleet store restarts every blocked session onto the store", () => {
  test("unpinned and pinned parks both restart, and neither keeps a pin", async () => {
    const userId = "user_1" as any;
    const dev = { _id: "device_1", user_id: userId, device_id: "mac", label: "Mac", last_seen: now, cc_accounts: accounts } as any;
    const follower = { _id: "c_follow", session_id: "s1", owner_device_id: "mac", pending_api_error_kind: "limit" } as any;
    const pinned = { _id: "c_pinned", session_id: "s2", owner_device_id: "mac", pending_api_error_kind: "limit", cc_account: "tight", cc_account_auto: true } as any;
    const db = makeFakeDb({ conversations: [follower, pinned], devices: [dev], daemon_commands: [] });
    const result = await insertSwitchCommands({ db }, userId, {
      profile: "roomy",
      blocked: [follower, pinned],
      online: [dev],
      primary: dev,
      continueBlocked: true,
      now,
    });
    expect(result.restarted).toBe(2);
    const args = JSON.parse(db._tables.daemon_commands[0].args);
    expect(args.profile).toBe("roomy");
    expect(args.conversation_ids).toEqual(["c_follow", "c_pinned"]);
    expect(args.follow_ids).toBeUndefined();
    expect(db._tables.conversations.find((c: any) => c._id === "c_pinned").cc_account).toBeUndefined();
    expect(db._tables.conversations.find((c: any) => c._id === "c_follow").cc_account).toBeUndefined();
  });

  test("the server paces the same continues the daemon reports before it enqueues them", async () => {
    const userId = "user_1" as any;
    const dev = { _id: "device_1", user_id: userId, device_id: "mac", label: "Mac", last_seen: now, cc_accounts: accounts } as any;
    const follower = { _id: "c_follow", session_id: "s1", owner_device_id: "mac", pending_api_error_kind: "limit" } as any;
    const pinned = { _id: "c_pinned", session_id: "s2", owner_device_id: "mac", pending_api_error_kind: "limit", cc_account: "tight", cc_account_auto: true } as any;
    const db = makeFakeDb({ conversations: [follower, pinned], devices: [dev], daemon_commands: [] });
    const scheduled: Array<{ delay: number; args: any }> = [];
    await insertSwitchCommands({
      db,
      scheduler: { runAfter: async (delay, _fn, args) => { scheduled.push({ delay, args }); } },
    }, userId, {
      profile: "roomy",
      blocked: [follower, pinned],
      online: [dev],
      primary: dev,
      continueBlocked: true,
      now,
      continueClientIds: { c_follow: "painted-follow" },
    });
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0].delay).toBe(0);
    expect(scheduled[0].args.conversation_ids).toEqual(["c_follow", "c_pinned"]);
    expect(scheduled[0].args.index).toBe(0);
    expect(scheduled[0].args.client_ids.c_follow).toBe("painted-follow");
  });

  test("a person's switch also moves the other cloud hosts that keep their own fleet", async () => {
    const userId = "user_1" as any;
    const laptop = { _id: "d1", user_id: userId, device_id: "mac", label: "Mac", last_seen: now, cc_accounts: accounts } as any;
    const host = { _id: "d2", user_id: userId, device_id: "host", label: "host", last_seen: now, is_remote: true, cc_accounts: accounts } as any;
    const pushed = { _id: "d3", user_id: userId, device_id: "mini", label: "mini", last_seen: now, is_remote: true, cc_accounts: { ...accounts, fleet_store: false } } as any;
    const db = makeFakeDb({ conversations: [], devices: [laptop, host, pushed], daemon_commands: [] });
    const result = await insertSwitchCommands({ db }, userId, {
      profile: "roomy",
      blocked: [],
      online: [laptop, host, pushed],
      primary: laptop,
      continueBlocked: true,
      now,
      switchFleetHosts: true,
    });
    const targets = db._tables.daemon_commands.map((c: any) => c.target_device_id).sort();
    expect(targets).toEqual(["host", "mac"]);
    expect(result.devices).toBe(2);
    expect(result.restarted).toBe(0);
  });

  test("a switch onto an account the line hosts cannot use leaves those hosts where they are", async () => {
    const userId = "user_1" as any;
    const refused = "refused@example.com";
    const saved = {
      fleet_store: true,
      profiles: [
        { name: "extra", email: refused, setup_token: { stored_at: 1, expires_at: now + 1e10 } },
        { name: "other", email: "other@x.com", setup_token: { stored_at: 1, expires_at: now + 1e10 } },
      ],
    };
    const laptop = { _id: "d1", user_id: userId, device_id: "mac", label: "Mac", last_seen: now, cc_accounts: saved } as any;
    const line = { _id: "d2", user_id: userId, device_id: "line", label: "line", last_seen: now, is_remote: true, line_slots: [{ origin: "git@github.com:acme/app.git" }], cc_accounts: saved } as any;
    const box = { _id: "d3", user_id: userId, device_id: "box", label: "box", last_seen: now, is_remote: true, cc_accounts: saved } as any;
    const db = makeFakeDb({ conversations: [], devices: [laptop, line, box], daemon_commands: [] });
    const result = await insertSwitchCommands({ db }, userId, {
      profile: "extra",
      blocked: [],
      online: [laptop, line, box],
      primary: laptop,
      continueBlocked: false,
      now,
      switchFleetHosts: true,
    });
    expect(db._tables.daemon_commands.map((c: any) => c.target_device_id).sort()).toEqual(["box", "mac"]);
    expect(result.devices).toBe(2);
  });
});

describe("line hosts stay off the account Cloudflare refuses there", () => {
  const refused = "refused@example.com";
  const line = { is_remote: true as const, line_slots: [{ origin: "o" }] };
  const profiles = [
    { name: "fleet", email: "fleet@x.com", usage: usage(96) },
    { name: "extra", email: refused, usage: usage(5) },
    { name: "roomy", email: "roomy@x.com", usage: usage(20), setup_token: { stored_at: 1, expires_at: now + 1e10 } },
  ];

  test("a line host ranks the next account, and a laptop still ranks this one", () => {
    const ranked = dropLineHostRefused(profiles, line, "fleet@x.com");
    expect(ranked.map((p) => p.name)).toEqual(["fleet", "roomy"]);
    expect(decideSwitchAhead({ now, fleetEmail: "fleet@x.com", fleetSince: now - 3_600_000, profiles: ranked, attempts: [] })).toEqual({ profile: "roomy" });
    expect(dropLineHostRefused(profiles, { is_remote: false }, "fleet@x.com")).toBe(profiles);
    expect(decideSwitchAhead({ now, fleetEmail: "fleet@x.com", fleetSince: now - 3_600_000, profiles, attempts: [] })).toEqual({ profile: "extra" });
  });

  test("a line host already on it can leave, and does not follow another machine's switch onto it", () => {
    const onIt = dropLineHostRefused(profiles, line, refused).map((p) => (p.email === refused ? { ...p, usage: usage(96) } : p));
    expect(onIt.map((p) => p.name)).toEqual(["fleet", "extra", "roomy"]);
    expect(decideSwitchAhead({ now, fleetEmail: refused, fleetSince: now - 3_600_000, profiles: onIt, attempts: [] })?.profile).toBe("roomy");
    const saved = { profiles: [{ name: "extra", email: refused }, { name: "roomy", email: "roomy@x.com" }] };
    expect(fleetHostFollowsSwitch({ ...line, cc_accounts: saved }, { profile: "extra" })).toBe(false);
    expect(fleetHostFollowsSwitch({ is_remote: true, cc_accounts: saved }, { profile: "extra" })).toBe(true);
    expect(fleetHostFollowsSwitch({ ...line, cc_accounts: saved }, { profile: "roomy" })).toBe(true);
  });
});

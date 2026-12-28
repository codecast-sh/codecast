import { describe, expect, test } from "bun:test";
import { insertSwitchCommands, codexResetCreditOffer, autoSwitchCheck, throttleContinueCheck } from "./accountSwitch";
import { makeFakeDb } from "./testDb";
import {
  isBlockedConversation,
  isRemoteAuthBlocked,
  actedBlockedConversations,
  skippedBlockedWorkers,
  isDeviceOnline,
  isValidProfileName,
  shouldSweepStaleFlag,
  isCurrentBlock,
  BLOCKED_WINDOW_MS,
  decideAutoSwitch,
  resetCreditAttemptKey,
  splitAuthParks,
  AUTO_SWITCH_AUTH_RESTART_KEY,
  resolveDeviceProfile,
  targetAccountEmail,
  continueTargetPin,
  continueNeedsRestart,
  parkedOnActiveAccount,
  resumePinFor,
  isExhaustionCurrent,
  isUsageExhausted,
  fallbackProfiles,
  isWindowRolled,
  worstUsagePercent,
  AUTO_SWITCH_ATTEMPT_EVIDENCE_MS,
  AUTO_SWITCH_CONTINUE_KEY,
  AUTO_SWITCH_PROBE_GRACE_MS,
  AUTO_SWITCH_PROBE_RETRY_MS,
  AUTO_SWITCH_SESSION_WINDOW_MS,
  DEVICE_ONLINE_MS,
  type CcUsage,
  pickThrottleContinueBatch,
  throttleContinueAttemptKey,
  THROTTLE_CONTINUE_DELAY_MS,
  THROTTLE_CONTINUE_BATCH,
  wakePace,
  wakeRank,
  THROTTLE_CONTINUE_BACKOFF_CAP_MS,
} from "./ccAccountsShared";
import { codexErrorKind } from "@codecast/shared/contracts";

describe("isBlockedConversation", () => {
  const base = { pending_api_error: true, pending_api_error_kind: "limit", agent_type: "claude_code" };

  test("selects claude conversations parked on a limit, auth, or connection banner", () => {
    expect(isBlockedConversation(base)).toBe(true);
    expect(isBlockedConversation({ ...base, pending_api_error_kind: "auth" })).toBe(true);
    // A dropped connection ("Connection closed mid-response") parks the turn
    // at the prompt — a plain continue resumes it, same as limit.
    expect(isBlockedConversation({ ...base, pending_api_error_kind: "connection" })).toBe(true);
  });

  test("never revives what the user dismissed", () => {
    expect(isBlockedConversation({ ...base, inbox_dismissed_at: 123 })).toBe(false);
  });

  test("transient provider errors are not blocked sessions", () => {
    // A statusful 529/500 banner (kind "error") self-retries — counting it
    // threw a mid-conversation 500 into the "blocked on usage limits" banner.
    expect(isBlockedConversation({ ...base, pending_api_error_kind: "error" })).toBe(false);
    // Pre-kind rows (flag without a kind) are also out: unknown ≠ revivable.
    expect(isBlockedConversation({ ...base, pending_api_error_kind: undefined })).toBe(false);
  });

  test("ignores healthy conversations and agents with no recovery chain", () => {
    expect(isBlockedConversation({ ...base, pending_api_error: false })).toBe(false);
    expect(isBlockedConversation({ agent_type: "claude_code" })).toBe(false);
    // Cursor and friends have no account machinery at all: their banners are
    // someone else's login problem.
    expect(isBlockedConversation({ ...base, agent_type: "cursor" })).toBe(false);
    expect(isBlockedConversation({ ...base, agent_type: undefined })).toBe(false);
  });

  // ct-49676. A codex row is admitted for the kinds codex can actually recover
  // from, which is what lets a parked Codex session reach autoSwitchCheck.
  test("codex is blocked on the kinds its own recovery chain can act on", () => {
    const codex = { ...base, agent_type: "codex" };
    expect(isBlockedConversation(codex)).toBe(true); // limit: continue, or a reset credit
    expect(isBlockedConversation({ ...codex, pending_api_error_kind: "throttle" })).toBe(true); // paced continue
    expect(isBlockedConversation({ ...codex, pending_api_error_kind: "safety" })).toBe(true); // badge + hint only
  });

  test("codex is NOT blocked on kinds only a Claude credential could fix", () => {
    const codex = { ...base, agent_type: "codex" };
    // The auth branch swaps a CLAUDE credential; routing a codex login failure
    // into it would spend a Claude account on a session it cannot reach.
    expect(isBlockedConversation({ ...codex, pending_api_error_kind: "auth" })).toBe(false);
    expect(isBlockedConversation({ ...codex, pending_api_error_kind: "connection" })).toBe(false);
    expect(isBlockedConversation({ ...codex, pending_api_error_kind: "fatal" })).toBe(false);
  });
});

describe("isRemoteAuthBlocked", () => {
  const remotes = new Set(["mac-1"]);

  test("selects auth-parked conversations owned by a remote device", () => {
    expect(isRemoteAuthBlocked({ pending_api_error_kind: "auth", owner_device_id: "mac-1" }, remotes)).toBe(true);
  });

  test("limit-kind, local owners, and unowned conversations are out of scope", () => {
    // Limit banners aren't fixed by a credential push — the account is fine.
    expect(isRemoteAuthBlocked({ pending_api_error_kind: "limit", owner_device_id: "mac-1" }, remotes)).toBe(false);
    // A local owner can /login itself; the push changes nothing for it.
    expect(isRemoteAuthBlocked({ pending_api_error_kind: "auth", owner_device_id: "laptop-1" }, remotes)).toBe(false);
    expect(isRemoteAuthBlocked({ pending_api_error_kind: "auth" }, remotes)).toBe(false);
    expect(isRemoteAuthBlocked({ pending_api_error_kind: "auth", owner_device_id: "mac-1" }, new Set())).toBe(false);
  });
});

describe("isDeviceOnline", () => {
  test("live within the heartbeat window, dead past it", () => {
    const now = 1_000_000_000;
    expect(isDeviceOnline({ last_seen: now - 30_000 }, now)).toBe(true);
    expect(isDeviceOnline({ last_seen: now - DEVICE_ONLINE_MS - 1 }, now)).toBe(false);
  });
});

describe("isValidProfileName", () => {
  test("mirrors the CLI rules", () => {
    expect(isValidProfileName("footage")).toBe(true);
    expect(isValidProfileName("work-2.bak_1")).toBe(true);
    for (const bad of ["", "-lead", "has space", "a/b", "a;b", "x".repeat(50)]) {
      expect(isValidProfileName(bad)).toBe(false);
    }
  });
});

describe("shouldSweepStaleFlag", () => {
  const now = 1_000_000_000_000;

  test("sweeps flagged conversations whose block landed before the revive window", () => {
    expect(
      shouldSweepStaleFlag({ pending_api_error: true, pending_api_error_at: now - BLOCKED_WINDOW_MS - 1, updated_at: now }, now),
    ).toBe(true);
  });

  test("leaves fresh incidents and unflagged conversations alone", () => {
    // Inside the window = still the current incident; the banner should act on it.
    expect(
      shouldSweepStaleFlag({ pending_api_error: true, pending_api_error_at: now - BLOCKED_WINDOW_MS + 60_000 }, now),
    ).toBe(false);
    expect(shouldSweepStaleFlag({ pending_api_error: false, updated_at: 0 }, now)).toBe(false);
  });

  test("a weekly-limit park waiting out its reset is still current", () => {
    expect(
      shouldSweepStaleFlag({ pending_api_error: true, pending_api_error_at: now - 7 * 24 * 60 * 60 * 1000 }, now),
    ).toBe(false);
  });
});

describe("usage predicates", () => {
  const now = 1_000_000;
  const usage = (session: number, weekly: number, scoped?: number): CcUsage => ({
    fetched_at: now - 60_000,
    session: { percent: session, resets_at: now + 3600_000 },
    weekly: { percent: weekly, resets_at: now + 86_400_000 },
    ...(scoped != null ? { weekly_scoped: { percent: scoped, resets_at: now + 86_400_000, label: "Fable" } } : {}),
  });

  test("worstUsagePercent takes the max across windows, null without data", () => {
    expect(worstUsagePercent(usage(28, 27, 42), now)).toBe(28); // a model-scoped week is not the account's
    expect(worstUsagePercent(usage(28, 47, 42), now)).toBe(47);
    expect(worstUsagePercent(usage(90, 10), now)).toBe(90);
    expect(worstUsagePercent(undefined, now)).toBeNull();
    expect(worstUsagePercent({ fetched_at: 1 }, now)).toBeNull();
  });

  test("worstUsagePercent reads a rolled window as 0, not as its old percent", () => {
    // A 17h-old snapshot of a 5h session window: the window it measured ended
    // long ago, so the meter must clear instead of staying pegged.
    const stale: CcUsage = {
      fetched_at: now - 17 * 3600_000,
      session: { percent: 100, resets_at: now - 12 * 3600_000 },
      weekly: { percent: 21, resets_at: now + 86_400_000 },
    };
    expect(worstUsagePercent(stale, now)).toBe(21);
    // Every window rolled — the account reads empty, not "no data".
    expect(worstUsagePercent({ fetched_at: 1, session: { percent: 100, resets_at: now - 1 } }, now)).toBe(0);
    // A window with no known reset time can't be proven rolled.
    expect(worstUsagePercent({ fetched_at: 1, session: { percent: 100 } }, now)).toBe(100);
  });

  test("isExhaustionCurrent expires a stamp the windows have outlived", () => {
    const pegged = [{ usage: usage(100, 30) }];
    const rolled = [{ usage: { fetched_at: 1, session: { percent: 100, resets_at: now - 1 } } }];
    // Fresh stamp stands alone — a single-account machine can be spent with no
    // snapshot to prove it.
    expect(isExhaustionCurrent(now - 60_000, [{}], now)).toBe(true);
    // Old stamp, some account still pegged with a reset ahead — still true.
    expect(isExhaustionCurrent(now - 20 * 3600_000, pegged, now)).toBe(true);
    // Old stamp, every pegged window has rolled — the claim expired.
    expect(isExhaustionCurrent(now - 20 * 3600_000, rolled, now)).toBe(false);
    expect(isExhaustionCurrent(undefined, pegged, now)).toBe(false);
  });

  test("isWindowRolled needs a reset time that has actually passed", () => {
    expect(isWindowRolled({ resets_at: now - 1 }, now)).toBe(true);
    expect(isWindowRolled({ resets_at: now + 1 }, now)).toBe(false);
    expect(isWindowRolled({}, now)).toBe(false);
    expect(isWindowRolled(undefined, now)).toBe(false);
  });

  test("isUsageExhausted requires a pegged window whose reset is still ahead", () => {
    expect(isUsageExhausted(usage(100, 20), now)).toBe(true);
    expect(isUsageExhausted(usage(99, 20), now)).toBe(false);
    expect(isUsageExhausted(undefined, now)).toBe(false);
    // Pegged but the reset already passed — the snapshot is stale, the window rolled.
    const rolled: CcUsage = { fetched_at: 1, session: { percent: 100, resets_at: now - 1 } };
    expect(isUsageExhausted(rolled, now)).toBe(false);
    // Pegged with no reset time known — treat as exhausted (can't prove it rolled).
    const noReset: CcUsage = { fetched_at: 1, weekly: { percent: 100 } };
    expect(isUsageExhausted(noReset, now)).toBe(true);
  });

  // 2026-09-03: ashot@union sat at session 100% with usage credits on — Claude
  // Code kept working on credits ("Now using usage credits") while the loop
  // counted the account as spent.
  test("isUsageExhausted: usage credits cover a pegged window until the credit budget is spent", () => {
    const onCredits: CcUsage = { ...usage(100, 20), extra: { percent: 81, enabled: true } };
    expect(isUsageExhausted(onCredits, now)).toBe(false);
    const creditsSpent: CcUsage = { ...usage(100, 20), extra: { percent: 100, enabled: true } };
    expect(isUsageExhausted(creditsSpent, now)).toBe(true);
    const creditsOff: CcUsage = { ...usage(100, 20), extra: { percent: 0, enabled: false } };
    expect(isUsageExhausted(creditsOff, now)).toBe(true);
  });

  test("fallbackProfiles: credits rank after plan headroom; a dead login is never a target", () => {
    const ranked = fallbackProfiles(
      [
        { name: "active", email: "a@x.com", usage: usage(10, 20) },
        { name: "credits", email: "c@x.com", usage: { ...usage(100, 20), extra: { percent: 50, enabled: true } } },
        { name: "room", email: "r@x.com", usage: usage(40, 20) },
        { name: "dead", email: "d@x.com", usage: usage(0, 20), login_expired_at: now - 3600_000 },
        { name: "unknown", email: "u@x.com" },
      ],
      "a@x.com",
      now,
    );
    expect(ranked.map((p) => p.name)).toEqual(["room", "credits", "unknown"]);
  });
});

describe("splitAuthParks", () => {
  const now = 10_000_000_000;
  const activeSince = now - 10 * 60_000; // the machine switched logins 10 minutes ago
  const device = (opts: { expiredAt?: number } = {}): {
    cc_accounts: {
      active_email: string;
      active_since: number;
      profiles: Array<{
        name: string;
        email: string;
        usage: { fetched_at: number };
        login_expired_at?: number;
      }>;
    };
  } => ({
    cc_accounts: {
      active_email: "b@x.com",
      active_since: activeSince,
      profiles: [
        { name: "a", email: "a@x.com", usage: { fetched_at: now } },
        { name: "b", email: "b@x.com", usage: { fetched_at: now }, ...(opts.expiredAt ? { login_expired_at: opts.expiredAt } : {}) },
      ],
    },
  });
  const park = (id: string, at: number) => ({ _id: id, updated_at: at, pending_api_error_at: at });

  // 2026-09-03: five manual switches in ten minutes; a session launched under
  // the login before last parked on "Not logged in" AFTER the latest switch.
  // The park is about the credential that process was bound to, not about the
  // login the machine holds now — a restart on the current login cures it.
  test("a park with no restart attempted on this login restarts on it", () => {
    const parks = [park("c1", activeSince + 60_000), park("c2", activeSince - 60_000)];
    expect(splitAuthParks(parks, device(), [], now)).toEqual({ restart: parks, dead: [] });
  });

  test("the daemon reporting the active login expired makes every park a switch", () => {
    const parks = [park("c1", now - 60_000)];
    expect(splitAuthParks(parks, device({ expiredAt: now - 30_000 }), [], now)).toEqual({ restart: [], dead: parks });
  });

  test("an expiry stamped before the login was activated is stale evidence", () => {
    const parks = [park("c1", now - 60_000)];
    expect(splitAuthParks(parks, device({ expiredAt: activeSince - 60_000 }), [], now)).toEqual({
      restart: parks,
      dead: [],
    });
  });

  test("a park that recurs after a restart on this login proves it dead, for the whole set", () => {
    const restartAt = now - 3 * 60_000;
    const attempts = [{ profile: `${AUTO_SWITCH_AUTH_RESTART_KEY}:c1`, at: restartAt }];
    const parks = [park("c1", restartAt + 90_000), park("c2", restartAt - 60_000)];
    expect(splitAuthParks(parks, device(), attempts, now)).toEqual({ restart: [], dead: parks });
  });

  test("a park older than the last restart is in flight: neither restarted again nor proof", () => {
    const restartAt = now - 60_000;
    const attempts = [{ profile: `${AUTO_SWITCH_AUTH_RESTART_KEY}:c1`, at: restartAt }];
    const parks = [park("c1", restartAt - 30_000)];
    expect(splitAuthParks(parks, device(), attempts, now)).toEqual({ restart: [], dead: [] });
  });

  test("a restart attempted under the previous login says nothing about this one", () => {
    const attempts = [{ profile: `${AUTO_SWITCH_AUTH_RESTART_KEY}:c1`, at: activeSince - 60_000 }];
    const parks = [park("c1", activeSince - 30_000)];
    expect(splitAuthParks(parks, device(), attempts, now)).toEqual({ restart: parks, dead: [] });
  });

  test("only auth-restart attempts count; continues and switches are other keys", () => {
    const attempts = [
      { profile: "__continue__", at: now - 60_000 },
      { profile: "a", at: now - 60_000 },
    ];
    const parks = [park("c1", now - 2 * 60_000)];
    expect(splitAuthParks(parks, device(), attempts, now)).toEqual({ restart: parks, dead: [] });
  });

  test("no inventory cannot prove a usable login for a restart", () => {
    const parks = [park("c1", now - 60_000)];
    expect(splitAuthParks(parks, undefined, [], now)).toEqual({ restart: [], dead: [] });
  });

  test("a later park in another conversation is not a failed restart", () => {
    const attempts = [{ profile: `${AUTO_SWITCH_AUTH_RESTART_KEY}:c1`, at: now - 60_000 }];
    const parks = [park("c2", now - 30_000)];
    expect(splitAuthParks(parks, device(), attempts, now)).toEqual({ restart: parks, dead: [] });
  });

  test("updating an old row without a banner timestamp cannot prove a new auth failure", () => {
    const attempts = [{ profile: `${AUTO_SWITCH_AUTH_RESTART_KEY}:c1`, at: now - 60_000 }];
    const parks = [{ _id: "c1", updated_at: now }];
    expect(splitAuthParks(parks, device(), attempts, now)).toEqual({ restart: [], dead: [] });
  });

  test("a login whose only usage proof predates its activation is not ready", () => {
    const d = device();
    d.cc_accounts.profiles[1].usage = { fetched_at: activeSince - 1 };
    expect(splitAuthParks([park("c1", now - 60_000)], d, [], now)).toEqual({ restart: [], dead: [] });
  });

});

describe("decideAutoSwitch", () => {
  const now = 10_000_000_000;
  const parkedAt = now - 5 * 60_000; // sessions parked 5 minutes ago
  const mkUsage = (worst: number, opts: { sessionResetAt?: number } = {}): CcUsage => ({
    fetched_at: now - 60_000,
    session: { percent: worst, resets_at: opts.sessionResetAt ?? now + 3600_000 },
    weekly: { percent: Math.min(worst, 60), resets_at: now + 86_400_000 },
  });

  test("switches to the profile with the most headroom", () => {
    const d = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      profiles: [
        { name: "a", email: "a@x.com", usage: mkUsage(100) },
        { name: "b", email: "b@x.com", usage: mkUsage(70) },
        { name: "c", email: "c@x.com", usage: mkUsage(20) },
      ],
      attempts: [],
    });
    expect(d).toEqual({ action: "switch", profile: "c" });
  });

  test("never switches onto a saved login the daemon could not refresh", () => {
    const d = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      profiles: [
        { name: "a", email: "a@x.com", usage: mkUsage(100) },
        { name: "b", email: "b@x.com", usage: mkUsage(70) },
        { name: "c", email: "c@x.com", usage: mkUsage(20), login_expired_at: now - 60_000 },
      ],
      attempts: [],
    });
    expect(d).toEqual({ action: "switch", profile: "b" });
  });

  // 2026-09-02: the user switched to a 2%-used account; the loop held only a
  // 2-day-old snapshot of it (pegged) and moved the machine to a 96% account.
  test("a snapshot older than the activation is not evidence — wait for the post-switch probe", () => {
    const activeSince = now - 30_000; // account changed 30s ago
    const d = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      activeSince,
      profiles: [
        { name: "a", email: "a@x.com", usage: { ...mkUsage(100), fetched_at: now - 2 * 86_400_000 } },
        { name: "b", email: "b@x.com", usage: mkUsage(96) },
      ],
      attempts: [],
    });
    expect(d).toEqual({ action: "wait", retry_at: now + AUTO_SWITCH_PROBE_RETRY_MS });
    // No snapshot at all is the same case.
    const blank = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      activeSince,
      profiles: [
        { name: "a", email: "a@x.com" },
        { name: "b", email: "b@x.com", usage: mkUsage(96) },
      ],
      attempts: [],
    });
    expect(blank.action).toBe("wait");
  });

  test("past the probe grace a stale snapshot is used as it stands", () => {
    const d = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      activeSince: now - AUTO_SWITCH_PROBE_GRACE_MS - 1,
      profiles: [
        { name: "a", email: "a@x.com", usage: { ...mkUsage(100), fetched_at: now - 2 * 86_400_000 } },
        { name: "b", email: "b@x.com", usage: mkUsage(96) },
      ],
      attempts: [],
    });
    expect(d).toEqual({ action: "switch", profile: "b" });
  });

  // Second failure the same night: the fresh probe (2%) landed, but the newest
  // parks were re-parks on the account just switched AWAY from, so the
  // "5 minutes after the park" bar discarded it and the loop switched again.
  test("parks older than the activation belong to the previous account: a probe since activation continues", () => {
    const activeSince = parkedAt + 60_000; // account changed after the newest park
    const fetchedAt = activeSince + 10_000; // well inside the old 5-minute bar
    const d = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      activeSince,
      profiles: [
        { name: "a", email: "a@x.com", usage: { ...mkUsage(2), fetched_at: fetchedAt } },
        { name: "b", email: "b@x.com", usage: mkUsage(96) },
      ],
      attempts: [],
    });
    expect(d).toEqual({ action: "continue" });
    // Same probe age, but the parks came AFTER the activation (this account's
    // own parks): the settled bar still applies, and a 96% sibling is the pick.
    const ownParks = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      activeSince: parkedAt - 60_000,
      profiles: [
        { name: "a", email: "a@x.com", usage: { ...mkUsage(2), fetched_at: parkedAt + 70_000 } },
        { name: "b", email: "b@x.com", usage: mkUsage(96) },
      ],
      attempts: [],
    });
    expect(ownParks).toEqual({ action: "switch", profile: "b" });
  });

  test("a dead login never waits — a switch is the only cure", () => {
    const d = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      activeSince: now - 30_000,
      activeDead: true,
      profiles: [
        { name: "a", email: "a@x.com" },
        { name: "b", email: "b@x.com", usage: mkUsage(20) },
      ],
      attempts: [],
    });
    expect(d).toEqual({ action: "switch", profile: "b" });
  });

  test("known headroom beats unknown usage; unknown still beats nothing", () => {
    const known = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      profiles: [
        { name: "a", email: "a@x.com" },
        { name: "mystery", email: "b@x.com" },
        { name: "fresh", email: "c@x.com", usage: mkUsage(30) },
      ],
      attempts: [],
    });
    expect(known).toEqual({ action: "switch", profile: "fresh" });

    const unknownOnly = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      profiles: [
        { name: "a", email: "a@x.com" },
        { name: "mystery", email: "b@x.com" },
      ],
      attempts: [],
    });
    expect(unknownOnly).toEqual({ action: "switch", profile: "mystery" });
  });

  test("a stale rolled snapshot that displays as 2% is unknown, not the hop", () => {
    const d = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      profiles: [
        { name: "a", email: "a@x.com", usage: mkUsage(100) },
        {
          name: "stale",
          email: "stale@x.com",
          usage: {
            fetched_at: now - 6 * 3600_000,
            session: { percent: 2, resets_at: now + 3600_000 },
            weekly: { percent: 54, resets_at: now - 3 * 3600_000 },
            weekly_scoped: { percent: 100, resets_at: now - 3 * 3600_000, label: "Fable" },
          },
        },
        { name: "known", email: "known@x.com", usage: mkUsage(69) },
      ],
      attempts: [],
    });
    expect(d).toEqual({ action: "switch", profile: "known" });
  });

  test("never picks the active account or an exhausted one", () => {
    const d = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      profiles: [
        { name: "a", email: "a@x.com", usage: mkUsage(10) }, // active — excluded despite headroom
        { name: "b", email: "b@x.com", usage: mkUsage(100) }, // pegged
      ],
      attempts: [],
    });
    expect(d.action).toBe("exhausted");
  });

  test("skips a profile already tried this window, retries it after the window rolls", () => {
    const profiles = [
      { name: "a", email: "a@x.com", usage: mkUsage(100) },
      { name: "b", email: "b@x.com" }, // no usage data — eligibility rides on attempts
    ];
    // Tried b 30 minutes before the newest park → sessions parked again on it → spent.
    const spent = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      profiles,
      attempts: [{ profile: "b", at: parkedAt - 30 * 60_000 }],
    });
    expect(spent.action).toBe("exhausted");

    // Same attempt, but its 5h window has rolled — b is a candidate again.
    const rolled = decideAutoSwitch({
      now: now + AUTO_SWITCH_SESSION_WINDOW_MS,
      parkedAt: now + AUTO_SWITCH_SESSION_WINDOW_MS - 60_000,
      activeEmail: "a@x.com",
      profiles,
      attempts: [{ profile: "b", at: parkedAt - 30 * 60_000 }],
    });
    expect(rolled).toEqual({ action: "switch", profile: "b" });
  });

  test("a usage snapshot fetched after the attempt settled overrules the blackout", () => {
    // 2026-07-17 incident, exact production state. Auto-switch tried union at
    // 01:50Z; sessions still recovering from the switch stamped fresh park
    // banners within minutes, which burned union's attempt even though union
    // was never spent (its own 5h window ended at 11%). Hours later, with
    // personal genuinely pegged and fresh's scoped window at 100%, the
    // attempt blackout hid union's headroom and the verdict came back
    // "every account is spent".
    const d = decideAutoSwitch({
      now: Date.parse("2026-07-17T06:35:00Z"),
      parkedAt: Date.parse("2026-07-17T06:20:00Z"),
      activeEmail: "fresh@x.com",
      profiles: [
        {
          name: "fresh",
          email: "fresh@x.com",
          usage: {
            fetched_at: 1784269994894, // 06:33Z
            session: { percent: 19, resets_at: 1784278799916 },
            weekly: { percent: 55, resets_at: 1784703599916 },
            weekly_scoped: { percent: 100, resets_at: 1784703599917, label: "Fable" },
          },
        },
        {
          name: "personal",
          email: "personal@x.com",
          usage: {
            fetched_at: 1784269994894,
            session: { percent: 100, resets_at: 1784271000112 },
            weekly: { percent: 46, resets_at: 1784671200113 },
            weekly_scoped: { percent: 81, resets_at: 1784671200113, label: "Fable" },
            extra: { percent: 100, enabled: false },
          },
        },
        {
          name: "union",
          email: "union@x.com",
          usage: {
            fetched_at: 1784269994894,
            session: { percent: 11, resets_at: 1784270999787 },
            weekly: { percent: 4, resets_at: 1784782799787 },
            weekly_scoped: { percent: 8, resets_at: 1784782799787, label: "Fable" },
            extra: { percent: 100, enabled: false },
          },
        },
      ],
      attempts: [
        { profile: "union", at: 1784253048509 }, // 01:50:48Z
        { profile: "personal", at: 1784253233513 }, // 01:53:53Z
        { profile: "fresh", at: 1784260922168 }, // 04:02:02Z
      ],
      // The parked sessions ran Fable, so fresh's pegged Fable week spent them.
      models: ["claude-fable-5-1"],
    });
    expect(d).toEqual({ action: "switch", profile: "union" });
  });

  test("a pegged model week benches an account only for sessions on that model", () => {
    // 2026-10-04: an Opus fleet hopped pool-extra (97% of its week) ->
    // apetrosian (99%) -> ..., each spent within minutes, while claude2 sat at
    // 1% of its week with only its Fable week pegged.
    const day = 86_400_000;
    const at = Date.parse("2026-10-04T14:28:00Z");
    const profiles = [
      {
        name: "examplelogin",
        email: "login@x.com",
        usage: { fetched_at: at - 60_000, session: { percent: 100, resets_at: at + 3600_000 }, weekly: { percent: 37, resets_at: at + 6 * day } },
      },
      {
        name: "pool-extra",
        email: "extra@x.com",
        usage: {
          fetched_at: at - 60_000,
          session: { percent: 0 },
          weekly: { percent: 97, resets_at: at + 2 * day },
          weekly_scoped: { percent: 29, resets_at: at + 2 * day, label: "Fable" },
        },
      },
      {
        name: "claude2",
        email: "claude2@x.com",
        usage: {
          fetched_at: at - 60_000,
          session: { percent: 0, resets_at: at + 3600_000 },
          weekly: { percent: 1, resets_at: at + 6 * day },
          weekly_scoped: { percent: 100, label: "Fable" },
        },
      },
    ];
    const decide = (models: string[]) =>
      decideAutoSwitch({ now: at, parkedAt: at - 120_000, activeEmail: "login@x.com", profiles, attempts: [], models });
    expect(decide(["claude-opus-5-5"])).toEqual({ action: "switch", profile: "claude2" });
    expect(decide(["claude-fable-5-1"])).toEqual({ action: "switch", profile: "pool-extra" });
  });

  test("only a snapshot newer than the attempt plus the settle margin counts as evidence", () => {
    const att = parkedAt - 30 * 60_000;
    const attempts = [{ profile: "b", at: att }];
    const withSnapshotAt = (fetchedAt: number) =>
      decideAutoSwitch({
        now,
        parkedAt,
        activeEmail: "a@x.com",
        profiles: [
          { name: "a", email: "a@x.com", usage: mkUsage(100) },
          { name: "b", email: "b@x.com", usage: { ...mkUsage(10), fetched_at: fetchedAt } },
        ],
        attempts,
      });
    // Fetched before the attempt — says nothing about what the attempt hit.
    expect(withSnapshotAt(att - 60_000).action).toBe("exhausted");
    // Fetched inside the settle margin — could have been probed mid-burn.
    expect(withSnapshotAt(att + AUTO_SWITCH_ATTEMPT_EVIDENCE_MS - 1_000).action).toBe("exhausted");
    // Fetched after the attempt settled, showing headroom — eligible again.
    expect(withSnapshotAt(att + AUTO_SWITCH_ATTEMPT_EVIDENCE_MS + 1_000)).toEqual({
      action: "switch",
      profile: "b",
    });
  });

  test("waits on a switch that is still in flight (attempt newer than the park)", () => {
    const d = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      profiles: [
        { name: "a", email: "a@x.com", usage: mkUsage(100) },
        { name: "b", email: "b@x.com", usage: mkUsage(10) },
      ],
      attempts: [{ profile: "b", at: parkedAt + 60_000 }],
    });
    expect(d.action).toBe("exhausted");
  });

  test("prefers a free same-account continue when the session window rolled after the park", () => {
    const d = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      profiles: [
        // Session window reset between the park and now; weekly has headroom.
        { name: "a", email: "a@x.com", usage: mkUsage(100, { sessionResetAt: parkedAt + 60_000 }) },
        { name: "b", email: "b@x.com", usage: mkUsage(10) },
      ],
      attempts: [],
    });
    expect(d).toEqual({ action: "continue" });
  });

  test("activeDead (auth park) suppresses continue and forces a switch", () => {
    const d = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      profiles: [
        // Would qualify for a free continue — but the login is dead, so a
        // continue would just re-park on the auth banner.
        { name: "a", email: "a@x.com", usage: mkUsage(100, { sessionResetAt: parkedAt + 60_000 }) },
        { name: "b", email: "b@x.com", usage: mkUsage(10) },
      ],
      attempts: [],
      activeDead: true,
    });
    expect(d).toEqual({ action: "switch", profile: "b" });
  });

  test("activeDead with no other account is exhausted, not continue", () => {
    const d = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      profiles: [{ name: "a", email: "a@x.com", usage: mkUsage(10) }],
      attempts: [],
      activeDead: true,
    });
    expect(d.action).toBe("exhausted");
  });

  test("waits for fresh limit evidence after a continue was queued", () => {
    const d = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      profiles: [
        { name: "a", email: "a@x.com", usage: mkUsage(100, { sessionResetAt: parkedAt + 60_000 }) },
        { name: "b", email: "b@x.com", usage: mkUsage(10) },
      ],
      attempts: [{ profile: AUTO_SWITCH_CONTINUE_KEY, at: parkedAt + 120_000 }],
    });
    expect(d.action).toBe("wait");
  });

  test("a park on another account does not repeat a continue or displace the healthy active account", () => {
    const continuedAt = parkedAt + 1_000;
    const d = decideAutoSwitch({
      now,
      parkedAt: continuedAt + 30_000,
      activeParkedAt: null,
      activeEmail: "a@x.com",
      profiles: [
        {
          name: "a",
          email: "a@x.com",
          usage: {
            fetched_at: parkedAt + 30_000,
            session: { percent: 63, resets_at: now + 3 * 3600_000 },
            weekly: { percent: 33, resets_at: now + 6 * 86_400_000 },
          },
        },
        { name: "b", email: "b@x.com", usage: mkUsage(10) },
      ],
      attempts: [{ profile: AUTO_SWITCH_CONTINUE_KEY, at: continuedAt }],
      allowSwitch: false,
    });
    expect(d.action).toBe("wait");
  });

  test("a session window that rolls after the last continue is worth another continue", () => {
    const continuedAt = parkedAt - 60_000;
    const d = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      profiles: [{ name: "a", email: "a@x.com", usage: mkUsage(100, { sessionResetAt: parkedAt + 60_000 }) }],
      attempts: [{ profile: AUTO_SWITCH_CONTINUE_KEY, at: continuedAt }],
      allowSwitch: false,
    });
    expect(d).toEqual({ action: "continue" });
  });

  test("a settled probe showing headroom proves the window rolled even after the snapshot re-probed to 0%", () => {
    // After a reset the usage endpoint reports the session window as
    // {percent: 0} with NO resets_at, so the rolled-since-park proof is gone
    // the moment the daemon's 5-minute probe refreshes the snapshot. The
    // probe itself is then the evidence — but only once it post-dates the
    // park by the settle margin (a probe seconds after the park can still be
    // mid-burn and read 97%).
    const rolledSnapshot = (fetchedAt: number): CcUsage => ({
      fetched_at: fetchedAt,
      session: { percent: 0 },
      weekly: { percent: 40, resets_at: now + 86_400_000 },
    });
    const at = (fetchedAt: number) =>
      decideAutoSwitch({
        now,
        parkedAt,
        activeEmail: "a@x.com",
        profiles: [{ name: "a", email: "a@x.com", usage: rolledSnapshot(fetchedAt) }],
        attempts: [],
        allowSwitch: false,
      });
    expect(at(parkedAt - 60_000).action).toBe("exhausted");
    expect(at(parkedAt + AUTO_SWITCH_ATTEMPT_EVIDENCE_MS - 1_000).action).toBe("exhausted");
    expect(at(parkedAt + AUTO_SWITCH_ATTEMPT_EVIDENCE_MS + 1_000)).toEqual({ action: "continue" });
    // A settled probe that still shows a pegged window is not headroom.
    const stillPegged = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      profiles: [
        {
          name: "a",
          email: "a@x.com",
          usage: { ...mkUsage(100), fetched_at: parkedAt + AUTO_SWITCH_ATTEMPT_EVIDENCE_MS + 1_000 },
        },
      ],
      attempts: [],
      allowSwitch: false,
    });
    expect(stillPegged.action).toBe("exhausted");
  });

  test("allowSwitch:false never switches — it waits on the active account's own resets", () => {
    const resetSoon = now + 30 * 60_000;
    const input = {
      now,
      parkedAt,
      activeEmail: "a@x.com",
      profiles: [
        { name: "a", email: "a@x.com", usage: mkUsage(100, { sessionResetAt: resetSoon }) },
        { name: "b", email: "b@x.com", usage: mkUsage(10, { sessionResetAt: now + 10 * 60_000 }) },
      ],
      attempts: [],
    };
    // Same fleet, switching allowed: b is the obvious pick.
    expect(decideAutoSwitch(input)).toEqual({ action: "switch", profile: "b" });
    // Switching off: exhausted, and the wake-up tracks the ACTIVE account's
    // reset (b's earlier reset can't help a session that will never move).
    const d = decideAutoSwitch({ ...input, allowSwitch: false });
    expect(d.action).toBe("exhausted");
    if (d.action === "exhausted") expect(d.retry_at).toBe(resetSoon + 2 * 60_000);
    // Once the active window rolls, the free continue still wins.
    expect(
      decideAutoSwitch({
        ...input,
        allowSwitch: false,
        now: resetSoon + 60_000,
        parkedAt: resetSoon - 60_000,
      }),
    ).toEqual({ action: "continue" });
  });

  // A Codex reset credit clears the active account's windows in place, so it
  // beats moving the machine to another account. It is only ever on the table
  // when the human opted in — the caller passes `resetCredit` or it doesn't.
  describe("Codex reset credits", () => {
    const spent = {
      now,
      parkedAt,
      activeEmail: "a@x.com",
      profiles: [
        { name: "a", email: "a@x.com", usage: mkUsage(100) },
        { name: "b", email: "b@x.com", usage: mkUsage(10) },
      ],
      attempts: [],
    };

    test("redeems instead of switching when a credit is on the table", () => {
      expect(decideAutoSwitch(spent)).toEqual({ action: "switch", profile: "b" });
      expect(
        decideAutoSwitch({ ...spent, resetCredit: { profile: "a", available: 1 } }),
      ).toEqual({ action: "redeem_reset_credit", profile: "a" });
    });

    test("no opt-in, no offer: absent or empty is a plain switch", () => {
      expect(decideAutoSwitch({ ...spent, resetCredit: null }).action).toBe("switch");
      expect(
        decideAutoSwitch({ ...spent, resetCredit: { profile: "a", available: 0 } }).action,
      ).toBe("switch");
    });

    test("a free continue still wins — a credit is only spent when it has to be", () => {
      expect(
        decideAutoSwitch({
          ...spent,
          activeParkedAt: null, // no park implicates the active account
          profiles: [{ name: "a", email: "a@x.com", usage: mkUsage(20) }],
          resetCredit: { profile: "a", available: 1 },
        }),
      ).toEqual({ action: "continue" });
    });

    test("one redeem per park, then the switch takes over", () => {
      const attempts = [{ profile: resetCreditAttemptKey("a"), at: parkedAt + 1000 }];
      expect(
        decideAutoSwitch({ ...spent, attempts, resetCredit: { profile: "a", available: 1 } }),
      ).toEqual({ action: "switch", profile: "b" });
      // A park NEWER than the redeem is a fresh incident: offer it again.
      expect(
        decideAutoSwitch({
          ...spent,
          attempts,
          parkedAt: parkedAt + 60_000,
          resetCredit: { profile: "a", available: 1 },
        }),
      ).toEqual({ action: "redeem_reset_credit", profile: "a" });
    });

    test("redeems even with switching turned off — it keeps the machine where it is", () => {
      expect(
        decideAutoSwitch({
          ...spent,
          allowSwitch: false,
          resetCredit: { profile: "a", available: 1 },
        }),
      ).toEqual({ action: "redeem_reset_credit", profile: "a" });
    });

    // What the loop is allowed to put on the table in the first place.
    describe("codexResetCreditOffer", () => {
      const device: any = {
        settings: { codex_reset_credit_auto: true },
        codex_accounts: {
          active_email: "a@x.com",
          profiles: [
            { name: "codex-a", email: "a@x.com", usage: { fetched_at: now, reset_credits: { available: 2 } } },
            { name: "codex-b", email: "b@x.com", usage: { fetched_at: now, reset_credits: { available: 5 } } },
          ],
        },
      };
      const codexPark = [{ agent_type: "codex" }];

      test("offers the ACTIVE Codex account's credit", () => {
        expect(codexResetCreditOffer(device, codexPark)).toEqual({ profile: "codex-a", available: 2 });
      });

      test("never on a Claude park — a Codex credit cannot un-park a Claude session", () => {
        expect(codexResetCreditOffer(device, [{ agent_type: "claude_code" }])).toBeNull();
        expect(codexResetCreditOffer(device, [])).toBeNull();
      });

      test("nothing without the opt-in", () => {
        expect(codexResetCreditOffer({ ...device, settings: {} }, codexPark)).toBeNull();
        expect(codexResetCreditOffer({ ...device, settings: undefined }, codexPark)).toBeNull();
      });

      test("a dormant account's credit is not an offer — reaching it needs the switch this avoids", () => {
        const dormantOnly = {
          ...device,
          codex_accounts: {
            ...device.codex_accounts,
            profiles: [
              { name: "codex-a", email: "a@x.com", usage: { fetched_at: now } },
              device.codex_accounts.profiles[1],
            ],
          },
        };
        expect(codexResetCreditOffer(dormantOnly, codexPark)).toBeNull();
      });

      test("nothing when the machine reports no Codex inventory", () => {
        expect(codexResetCreditOffer({ ...device, codex_accounts: undefined }, codexPark)).toBeNull();
      });
    });

    test("a dead login gets a switch — a credit cannot revive a revoked grant", () => {
      expect(
        decideAutoSwitch({
          ...spent,
          activeDead: true,
          resetCredit: { profile: "a", available: 1 },
        }),
      ).toEqual({ action: "switch", profile: "b" });
    });
  });

  test("exhausted carries the earliest future reset (plus settle margin)", () => {
    const resetSoon = now + 30 * 60_000;
    const d = decideAutoSwitch({
      now,
      parkedAt,
      activeEmail: "a@x.com",
      profiles: [
        {
          name: "a",
          email: "a@x.com",
          usage: {
            fetched_at: now,
            session: { percent: 100, resets_at: resetSoon },
            weekly: { percent: 100, resets_at: now + 86_400_000 },
          },
        },
      ],
      attempts: [],
    });
    expect(d.action).toBe("exhausted");
    if (d.action === "exhausted") expect(d.retry_at).toBe(resetSoon + 2 * 60_000);
  });

  test("exhausted with no usage data falls back to an hourly retry", () => {
    const d = decideAutoSwitch({ now, parkedAt, activeEmail: undefined, profiles: [], attempts: [] });
    expect(d.action).toBe("exhausted");
    if (d.action === "exhausted") expect(d.retry_at).toBe(now + 60 * 60_000 + 2 * 60_000);
  });
});

describe("pickThrottleContinueBatch", () => {
  const row = (id: string, kind: string, parkedAgoMs: number, now: number) => ({
    _id: id,
    pending_api_error_kind: kind,
    pending_api_error_at: now - parkedAgoMs,
  });

  test("continues only throttle parks past the delay, oldest first, capped at the batch", () => {
    const now = 1_000_000_000;
    const rows = [
      row("fresh", "throttle", 10_000, now),
      row("limit", "limit", 10 * 60_000, now),
      row("a", "throttle", 90_000, now),
      row("b", "throttle", 5 * 60_000, now),
      row("c", "throttle", 3 * 60_000, now),
      row("d", "throttle", 2 * 60_000, now),
    ];
    const pick = pickThrottleContinueBatch(rows, now);
    expect(pick.batch.map((r) => r._id)).toEqual(["b", "c", "d"]);
    expect(pick.remaining).toBe(1);
    expect(pick.waiting).toBe(1);
    expect(pick.nextDueAt).toBe(now - 10_000 + THROTTLE_CONTINUE_DELAY_MS);
    expect(THROTTLE_CONTINUE_BATCH).toBe(3);
  });

  test("nothing due yet books the moment the oldest waiting park becomes due", () => {
    const now = 5_000_000;
    const pick = pickThrottleContinueBatch([row("x", "throttle", 20_000, now), row("y", "throttle", 40_000, now)], now);
    expect(pick.batch).toEqual([]);
    expect(pick.waiting).toBe(2);
    expect(pick.nextDueAt).toBe(now - 40_000 + THROTTLE_CONTINUE_DELAY_MS);
  });

  test("no throttle parks at all is a no-op", () => {
    const pick = pickThrottleContinueBatch([row("l", "limit", 10 * 60_000, 1)], 1);
    expect(pick.batch).toEqual([]);
    expect(pick.nextDueAt).toBeNull();
  });

  test("a dropped connection rides the same paced continue as a throttle park", () => {
    // 2026-09-13: a "Connection closed mid-response" park sat in the fleet
    // banner for hours — the switch loop reads limit/auth only, and nothing
    // else sent the plain continue the banner promised. Limit and fatal
    // parks stay out: one is the switch loop's, the other has no safe retry.
    const now = 9_000_000;
    const rows = [
      row("conn", "connection", 5 * 60_000, now),
      row("thr", "throttle", 3 * 60_000, now),
      row("limit", "limit", 10 * 60_000, now),
      row("fatal", "fatal", 10 * 60_000, now),
      row("connFresh", "connection", 10_000, now),
    ];
    const pick = pickThrottleContinueBatch(rows, now);
    expect(pick.batch.map((r) => r._id)).toEqual(["conn", "thr"]);
    expect(pick.waiting).toBe(1);
    expect(pick.nextDueAt).toBe(now - 10_000 + THROTTLE_CONTINUE_DELAY_MS);
  });

  test("a session we already continued waits longer the next time, first try stays at 60s", () => {
    const now = 8_000_000;
    const parked = row("s", "throttle", 5 * 60_000, now);
    expect(pickThrottleContinueBatch([parked], now).batch.map((r) => r._id)).toEqual(["s"]);
    const afterOne = pickThrottleContinueBatch(
      [parked],
      now,
      [{ profile: throttleContinueAttemptKey("s"), at: now - 30_000 }],
    );
    expect(afterOne.batch).toEqual([]);
    expect(afterOne.waiting).toBe(1);
    expect(afterOne.nextDueAt).toBe(now - 30_000 + 2 * THROTTLE_CONTINUE_DELAY_MS);
    const afterFour = pickThrottleContinueBatch(
      [parked],
      now,
      [1, 2, 3, 4].map((n) => ({ profile: throttleContinueAttemptKey("s"), at: now - n * 60_000 })),
    );
    expect(afterFour.nextDueAt).toBe(now - 60_000 + THROTTLE_CONTINUE_BACKOFF_CAP_MS);
  });
});

describe("the pace of waking stopped sessions (ct-120879)", () => {
  test("follows how late scheduled jobs start, and never stops altogether", () => {
    for (const lag of [null, 0, 20_000]) expect(wakePace(lag)).toEqual({ batch: 3, spacing: 20_000 });
    expect(wakePace(20_001)).toEqual({ batch: 1, spacing: 20_001 });
    expect(wakePace(60_000)).toEqual({ batch: 1, spacing: 60_000 });
    expect(wakePace(26 * 60_000)).toEqual({ batch: 1, spacing: 120_000 });
  });

  test("a session a person waits for goes before the rest, one nobody watches after them", () => {
    expect(wakeRank({ last_turn_origin: "person" })).toBe(0);
    expect(wakeRank({ last_turn_origin: "machine" })).toBe(1);
    expect(wakeRank({})).toBe(1);
    // Sent off to work by itself: its person asked not to follow it.
    expect(wakeRank({ last_turn_origin: "person", fire_and_forget: true })).toBe(1);
    expect(wakeRank({ last_turn_origin: "person", is_subagent: true })).toBe(2);
    expect(wakeRank({ unattended: true })).toBe(2);
  });
});

describe("automatic passes dismiss the workers they skip (ct-51132)", () => {
  // The 2026-09-13 banner: "25 sessions blocked on usage limits — 2 dropped
  // mid-response · 23 subagent workers skipped". The switch loop had revived
  // the top-level sessions and returned "nothing_blocked" on every later tick
  // while the workers stayed flagged, so the banner never cleared without a
  // click. An automatic pass now makes the button's decision for the rows it
  // leaves out.
  const userId = "users_1" as any;
  const now = Date.now();
  const device = (recovery: { cc_auto_switch?: boolean; cc_auto_continue?: boolean }) => ({
    _id: "devices_1",
    user_id: userId,
    device_id: "dev-1",
    last_seen: now,
    is_remote: false,
    cc_auto_switch_state: {},
    ...recovery,
  });
  const worker = (id: string, kind: string) => ({
    _id: id,
    user_id: userId,
    agent_type: "claude_code",
    owner_device_id: "dev-1",
    parent_conversation_id: "parent",
    runs_in_parent: true,
    updated_at: now - 10 * 60_000,
    pending_api_error: true,
    pending_api_error_kind: kind,
    pending_api_error_at: now - 10 * 60_000,
  });
  const ctx = (db: any) => ({ db, scheduler: { runAt: async () => {}, runAfter: async () => {} } });
  const stillBlocked = (db: any) => db._tables.conversations.filter((c: any) => c.pending_api_error === true).map((c: any) => c._id);

  test("the switch loop dismisses limit-parked workers it will not revive", async () => {
    const db = makeFakeDb({
      devices: [device({ cc_auto_switch: false, cc_auto_continue: true })],
      conversations: [worker("w1", "limit"), worker("w2", "limit")],
      daemon_commands: [],
    });
    const result = await (autoSwitchCheck as any)._handler(ctx(db), { user_id: userId });
    expect(result).toEqual({ acted: "nothing_blocked", dismissed: 2 });
    expect(stillBlocked(db)).toEqual([]);
  });

  test("the paced continue dismisses the workers it skips", async () => {
    const db = makeFakeDb({
      devices: [device({ cc_auto_switch: true })],
      conversations: [worker("w1", "connection"), worker("w2", "throttle")],
      daemon_commands: [],
    });
    const result = await (throttleContinueCheck as any)._handler(ctx(db), { user_id: userId });
    expect(result).toEqual({ acted: "nothing_throttled", dismissed: 2 });
    expect(stillBlocked(db)).toEqual([]);
  });

  test("a machine that never chose a recovery mode gets no error retry", async () => {
    const db = makeFakeDb({
      devices: [device({})],
      conversations: [{ ...worker("c1", "connection"), parent_conversation_id: undefined }],
      daemon_commands: [],
      pending_messages: [],
    });
    const result = await (throttleContinueCheck as any)._handler(ctx(db), { user_id: userId });
    expect(result).toEqual({ acted: "off" });
    expect(db._tables.pending_messages).toEqual([]);
  });

  test("with every automatic recovery off the workers stay for the human's opt-in", async () => {
    const db = makeFakeDb({
      devices: [device({ cc_auto_switch: false, cc_auto_continue: false })],
      conversations: [worker("w1", "connection")],
      daemon_commands: [],
    });
    const result = await (throttleContinueCheck as any)._handler(ctx(db), { user_id: userId });
    expect(result).toEqual({ acted: "off" });
    expect(stillBlocked(db)).toEqual(["w1"]);
  });
});

describe("an old park synced again is history, not an incident (2026-10-07)", () => {
  // 27 union-mobile workflow agents parked on a limit on Aug 20 had their
  // transcripts uploaded again 48 days later. The insert set updated_at to
  // now and the flag to the Aug 20 banner, and every window read updated_at:
  // the fleet banner showed "27 sessions blocked, latest 47d ago" and the
  // auto-switch pass sent "continue" to dead workflow agents.
  const userId = "users_1" as any;
  const now = Date.now();
  const resynced = {
    _id: "old",
    user_id: userId,
    agent_type: "claude_code",
    owner_device_id: "dev-1",
    updated_at: now - 60_000,
    pending_api_error: true,
    pending_api_error_kind: "limit",
    pending_api_error_at: now - 47 * 24 * 60 * 60 * 1000,
  };

  test("the window is judged on when the block landed", () => {
    expect(isCurrentBlock(resynced, now)).toBe(false);
    expect(isCurrentBlock({ ...resynced, pending_api_error_at: now - BLOCKED_WINDOW_MS + 60_000 }, now)).toBe(true);
    // Rows flagged before the stamp existed fall back to updated_at.
    expect(isCurrentBlock({ updated_at: now - 60_000 }, now)).toBe(true);
  });

  test("the auto-switch pass does not revive it", async () => {
    const db = makeFakeDb({
      devices: [{ _id: "devices_1", user_id: userId, device_id: "dev-1", last_seen: now, is_remote: false, cc_auto_switch: true, cc_auto_switch_state: {} }],
      conversations: [resynced],
      daemon_commands: [],
      pending_messages: [],
    });
    const ctx = { db, scheduler: { runAt: async () => {}, runAfter: async () => {} } };
    const result = await (autoSwitchCheck as any)._handler(ctx, { user_id: userId });
    expect(result.acted).toBe("nothing_blocked");
    expect(db._tables.pending_messages).toEqual([]);
  });
});

describe("actedBlockedConversations", () => {
  const top = { _id: "top", is_subagent: false, runs_in_parent: false };
  const worker = { _id: "worker", parent_conversation_id: "top", runs_in_parent: true };
  const flagged = { _id: "flagged", is_subagent: true, runs_in_parent: true };

  test("skips in-process workers by default, top-level rows first on opt-in", () => {
    expect(actedBlockedConversations([worker, top, flagged], false)).toEqual([top]);
    // `worker` runs inside `top`, which this revive continues: the parent's
    // continue resumes it, so it gets none of its own.
    expect(actedBlockedConversations([worker, top, flagged], true)).toEqual([top, flagged]);
  });

  test("a blocked set made only of workers yields nothing without the opt-in", () => {
    // The 2026-08-20 incident: after one revive round the only blocked rows
    // were in-process workflow agents; auto-including them resumed 53 copies.
    expect(actedBlockedConversations([worker, flagged], false)).toEqual([]);
    expect(actedBlockedConversations([], true)).toEqual([]);
  });

  test("the workers a revive leaves out are exactly the ones it dismisses", () => {
    // Opting out is a decision: every recoverable worker not acted on is
    // dismissed in the same gesture, and the two sets partition the
    // recoverable rows. A safety stop belongs to neither — it waits for review.
    const safety = { _id: "safety", is_subagent: true, runs_in_parent: true, pending_api_error_kind: "safety" };
    const all = [worker, top, flagged, safety];
    expect(skippedBlockedWorkers(all, false)).toEqual([worker, flagged]);
    expect(skippedBlockedWorkers(all, true)).toEqual([worker]);
    for (const optIn of [false, true]) {
      const acted = actedBlockedConversations(all, optIn);
      const skipped = skippedBlockedWorkers(all, optIn);
      expect([...acted, ...skipped].map((c) => c._id).sort()).toEqual(["flagged", "top", "worker"]);
    }
  });
  // A `cast spawn --subagent` worker, a ship session or a plan worker carries
  // is_subagent and a parent link but runs its own process: a revive restarts
  // it as itself, by default.
  test("a worker with its own process is in the default revive", () => {
    const spawned = { _id: "spawned", is_subagent: true, parent_conversation_id: "top", session_id: "0b6e2c1a-uuid", runs_in_parent: false };
    expect(actedBlockedConversations([spawned, worker], false)).toEqual([spawned]);
    expect(skippedBlockedWorkers([spawned, worker], false)).toEqual([worker]);
  });

  test("a legacy row answers by its session id", () => {
    const inProcess = { _id: "legacy-agent", is_subagent: true, parent_conversation_id: "top", session_id: "agent-a1b2c3d4e5" };
    const ownProcess = { _id: "legacy-spawned", is_subagent: true, parent_conversation_id: "top", session_id: "0b6e2c1a-uuid" };
    expect(actedBlockedConversations([inProcess, ownProcess], false)).toEqual([ownProcess]);
    expect(skippedBlockedWorkers([inProcess, ownProcess], false)).toEqual([inProcess]);
  });
});

describe("per-device account resolution", () => {
  const macA = {
    profiles: [
      { name: "personal", email: "a@x.com" },
      { name: "work", email: "w@x.com" },
    ],
  };
  const macB = { profiles: [{ name: "main", email: "w@x.com" }] };
  const oldDaemon = { profiles: [{ name: "work" }] };

  test("resolves by email to the device's own name, never the caller's alias", () => {
    expect(resolveDeviceProfile(macA, { email: "w@x.com" })).toBe("work");
    expect(resolveDeviceProfile(macB, { email: "w@x.com" })).toBe("main");
    expect(resolveDeviceProfile(macB, { profile: "work", email: "w@x.com" })).toBe("main");
  });

  test("a device without the account is unresolvable, not a foreign name", () => {
    expect(resolveDeviceProfile(macB, { email: "a@x.com" })).toBeUndefined();
    expect(resolveDeviceProfile(macB, { profile: "personal" })).toBeUndefined();
    expect(resolveDeviceProfile(undefined, { email: "a@x.com" })).toBeUndefined();
  });

  test("falls back to exact name for inventories with no emails", () => {
    expect(resolveDeviceProfile(oldDaemon, { profile: "work", email: "w@x.com" })).toBe("work");
    expect(resolveDeviceProfile(oldDaemon, { profile: "personal" })).toBeUndefined();
  });

  test("targetAccountEmail lifts a pinned-device name to an identity", () => {
    expect(targetAccountEmail(macA, { profile: "work" })).toBe("w@x.com");
    expect(targetAccountEmail(macA, { email: "z@x.com", profile: "work" })).toBe("z@x.com");
    expect(targetAccountEmail(oldDaemon, { profile: "work" })).toBeUndefined();
    expect(targetAccountEmail(macA, {})).toBeUndefined();
  });
});

// "Continue on this account" must reach a session bound to another account by
// restarting it, never by a message: the setup-token in its env was read at
// process start (2026-09-02: 36 sessions pinned to a capped account answered
// every plain continue with the same limit banner while the machine's login
// had 85% headroom).
describe("continueNeedsRestart", () => {
  const now = 1_000_000;
  const live = { expires_at: now + 1 };
  const pinned = {
    is_remote: false,
    cc_accounts: {
      active_email: "a@x.com",
      profiles: [
        { name: "ashot", email: "a@x.com", token: live },
        { name: "other", email: "o@x.com", token: live },
      ],
    },
  };
  const keychainOnly = {
    ...pinned,
    cc_accounts: { active_email: "a@x.com", profiles: [{ name: "ashot", email: "a@x.com" }, { name: "other", email: "o@x.com", token: live }] },
  };

  test("the target pin is the active login's token, none without one, never on a remote", () => {
    const retiredFlagDevice = { ...pinned, cc_session_tokens: false };
    expect(continueTargetPin(pinned, now)).toBe("ashot");
    expect(continueTargetPin(keychainOnly, now)).toBeUndefined();
    expect(continueTargetPin(retiredFlagDevice, now)).toBe("ashot");
    expect(continueTargetPin({ ...pinned, is_remote: true }, now)).toBeUndefined();
    expect(continueTargetPin(undefined, now)).toBeUndefined();
  });

  test("a session pinned to another account's token restarts", () => {
    const retiredFlagDevice = { ...pinned, cc_session_tokens: false };
    expect(continueNeedsRestart({ pending_api_error_kind: "limit", cc_account: "other" }, pinned, now)).toBe(true);
    expect(continueNeedsRestart({ pending_api_error_kind: "limit", cc_account: "other" }, keychainOnly, now)).toBe(true);
    // The retired flag cannot disable token routing.
    expect(continueNeedsRestart({ pending_api_error_kind: "limit", cc_account: "other" }, retiredFlagDevice, now)).toBe(true);
  });

  test("a session already on this account gets a plain message", () => {
    expect(continueNeedsRestart({ pending_api_error_kind: "limit", cc_account: "ashot" }, pinned, now)).toBe(false);
    expect(continueNeedsRestart({ pending_api_error_kind: "limit" }, pinned, now)).toBe(false);
    expect(continueNeedsRestart({ pending_api_error_kind: "limit", cc_account: null }, keychainOnly, now)).toBe(false);
    expect(continueNeedsRestart({ pending_api_error_kind: "connection", cc_account: "ashot" }, pinned, now)).toBe(false);
  });

  test("signed-out sessions always restart; remote pins are ignored", () => {
    expect(continueNeedsRestart({ pending_api_error_kind: "auth" }, pinned, now)).toBe(true);
    expect(continueNeedsRestart({ pending_api_error_kind: "auth" }, undefined, now)).toBe(true);
    expect(continueNeedsRestart({ pending_api_error_kind: "limit", cc_account: "other" }, { ...pinned, is_remote: true }, now)).toBe(false);
  });
});

describe("parks on another account's pin", () => {
  const now = 10_000_000_000;
  const parkedAt = now - 60_000; // parked a minute ago — no settled probe yet
  const live = { expires_at: now + 1 };
  const device = {
    is_remote: false,
    cc_accounts: {
      active_email: "a@x.com",
      profiles: [
        { name: "ashot", email: "a@x.com" },
        { name: "spent", email: "s@x.com", token: live },
      ],
    },
  };
  const headroom: CcUsage = {
    fetched_at: parkedAt + 30_000, // seconds after the park: fails the settled-probe bar
    session: { percent: 63, resets_at: now + 3 * 3600_000 },
    weekly: { percent: 33, resets_at: now + 6 * 86_400_000 },
  };
  const base = {
    now,
    parkedAt,
    activeEmail: "a@x.com",
    activeSince: now - 86_400_000,
    profiles: [{ name: "ashot", email: "a@x.com", usage: headroom }, { name: "spent", email: "s@x.com" }],
    attempts: [],
    allowSwitch: false,
  };

  test("parkedOnActiveAccount: unpinned and own-identity pins ran on the active login; other, unknown and identity-less pins did not", () => {
    expect(parkedOnActiveAccount({}, device, now)).toBe(true);
    expect(parkedOnActiveAccount({ cc_account: null }, device, now)).toBe(true);
    expect(parkedOnActiveAccount({ cc_account: "ashot" }, device, now)).toBe(true);
    expect(parkedOnActiveAccount({ cc_account: "spent" }, device, now)).toBe(false);
    expect(parkedOnActiveAccount({ cc_account: "gone" }, device, now)).toBe(false);
    expect(parkedOnActiveAccount({ cc_account: "ashot" }, { ...device, cc_accounts: { profiles: [{ name: "ashot" }] } }, now)).toBe(false);
    // Remotes run the pushed credential; a stale pin there is inert.
    expect(parkedOnActiveAccount({ cc_account: "spent" }, { ...device, is_remote: true }, now)).toBe(true);
    expect(parkedOnActiveAccount({ cc_account: "spent" }, undefined, now)).toBe(false);
  });

  test("a park that only implicates another account's pin continues at once — no wait on the active windows", () => {
    // Read as the active account's own park nothing proves headroom yet, so
    // the loop books the active session reset hours away (the 2026-09-03 wait).
    expect(decideAutoSwitch(base).action).toBe("exhausted");
    expect(decideAutoSwitch({ ...base, activeParkedAt: parkedAt }).action).toBe("exhausted");
    // Read as the pinned account's park: the restart that corrects the pin
    // un-parks it, and the active meters show headroom.
    expect(decideAutoSwitch({ ...base, activeParkedAt: null })).toEqual({ action: "continue" });
  });

  test("a spent active account still gates: foreign parks wait on its reset like every other", () => {
    const pegged: CcUsage = {
      fetched_at: now - 60_000,
      session: { percent: 100, resets_at: now + 3600_000 },
      weekly: { percent: 40, resets_at: now + 86_400_000 },
    };
    const d = decideAutoSwitch({
      ...base,
      activeParkedAt: null,
      profiles: [{ name: "ashot", email: "a@x.com", usage: pegged }],
    });
    expect(d).toEqual({ action: "exhausted", retry_at: now + 3600_000 + 2 * 60_000 });
  });

  test("mixed parks: the active account's own park still needs its evidence, then one continue covers both", () => {
    const mixed = { ...base, activeParkedAt: parkedAt - 10_000 };
    expect(decideAutoSwitch(mixed).action).toBe("exhausted");
    const settled = { ...headroom, fetched_at: parkedAt + AUTO_SWITCH_ATTEMPT_EVIDENCE_MS };
    expect(
      decideAutoSwitch({ ...mixed, profiles: [{ name: "ashot", email: "a@x.com", usage: settled }] }),
    ).toEqual({ action: "continue" });
  });

  test("a continue already tried for this park is not repeated", () => {
    const d = decideAutoSwitch({
      ...base,
      activeParkedAt: null,
      attempts: [{ profile: AUTO_SWITCH_CONTINUE_KEY, at: parkedAt + 1000 }],
    });
    expect(d.action).toBe("wait");
  });

  test("a snapshot older than the activation still waits for the post-switch probe", () => {
    const d = decideAutoSwitch({
      ...base,
      activeParkedAt: null,
      activeSince: now - 60_000,
      profiles: [{ name: "ashot", email: "a@x.com", usage: { ...headroom, fetched_at: now - 10 * 60_000 } }],
    });
    expect(d.action).toBe("wait");
  });
});

describe("resumePinFor", () => {
  const now = 1_000_000;
  const live = { expires_at: now + 1 };
  const keychainOnly = {
    is_remote: false,
    cc_accounts: {
      active_email: "a@x.com",
      profiles: [
        { name: "ashot", email: "a@x.com" },
        { name: "spent", email: "s@x.com", token: live },
      ],
    },
  };
  const tokened = {
    ...keychainOnly,
    cc_accounts: {
      active_email: "a@x.com",
      profiles: [
        { name: "ashot", email: "a@x.com", token: live },
        { name: "spent", email: "s@x.com", token: live },
      ],
    },
  };
  const limitParked = { pending_api_error: true, pending_api_error_kind: "limit", cc_account: "spent" };

  test("a limit- or auth-parked session pinned to another account resumes under this device's continue pin", () => {
    expect(resumePinFor(limitParked, keychainOnly, now)).toBeUndefined();
    expect(resumePinFor(limitParked, tokened, now)).toBe("ashot");
    expect(resumePinFor({ ...limitParked, pending_api_error_kind: "auth" }, tokened, now)).toBe("ashot");
    expect(resumePinFor({ ...limitParked, cc_account: "gone" }, keychainOnly, now)).toBeUndefined();
  });

  test("a pin to an account whose meter shows it spent moves to the fleet pin, parked or not", () => {
    // jx744vh (2026-09-23): no park stamp, pinned to apetrosian's full 5 hour
    // window; a restart resumed it there while the fleet account had room.
    const pegged = { fetched_at: now, session: { percent: 100, resets_at: now + 3600_000 } };
    const withSpent = {
      ...tokened,
      cc_accounts: {
        ...tokened.cc_accounts,
        profiles: tokened.cc_accounts.profiles.map((p) => (p.name === "spent" ? { ...p, usage: pegged } : p)),
      },
    };
    expect(resumePinFor({ cc_account: "spent" }, withSpent, now)).toBe("ashot");
    expect(resumePinFor({ cc_account: "spent", pending_api_error: true, pending_api_error_kind: "throttle" }, withSpent, now)).toBe("ashot");
    // Rolled window: the account has room again and the pin stands.
    expect(resumePinFor({ cc_account: "spent" }, withSpent, now + 2 * 3600_000)).toBe("spent");
  });

  test("existing pins survive while legacy unpinned sessions adopt the current token", () => {
    expect(resumePinFor({ cc_account: "spent" }, keychainOnly, now)).toBe("spent");
    expect(resumePinFor({ ...limitParked, pending_api_error: false }, keychainOnly, now)).toBe("spent");
    expect(resumePinFor({ ...limitParked, pending_api_error_kind: "connection" }, keychainOnly, now)).toBe("spent");
    expect(resumePinFor({ ...limitParked, cc_account: "ashot" }, tokened, now)).toBe("ashot");
    expect(resumePinFor({ ...limitParked, cc_account: undefined }, tokened, now)).toBe("ashot");
    expect(resumePinFor({}, tokened, now)).toBe("ashot");
    expect(resumePinFor({}, keychainOnly, now)).toBeUndefined();
    expect(resumePinFor(limitParked, { ...keychainOnly, is_remote: true }, now)).toBe("spent");
  });

  // 2026-09-24: a token switch moved the fleet to "tok"; the switch back to the
  // keychain left 18 sessions pinned to "tok", and every resume put them back.
  test("a pin the machine chose follows the machine's account; a chosen one stays", () => {
    const tokFleet = {
      is_remote: false,
      cc_accounts: {
        active_email: "a@x.com",
        launch_profile: "tok",
        profiles: [
          { name: "ashot", email: "a@x.com", token: live },
          { name: "tok", email: "t@x.com", login_expired_at: 1, setup_token: live },
        ],
      },
    };
    // Back on the keychain: an automatic "tok" pin returns to the login's profile.
    expect(resumePinFor({ cc_account: "tok", cc_account_auto: true }, tokened, now)).toBe("ashot");
    expect(resumePinFor({ cc_account: "tok", cc_account_auto: true }, keychainOnly, now)).toBeUndefined();
    // On the token fleet: an automatic keychain pin moves onto the token.
    expect(resumePinFor({ cc_account: "ashot", cc_account_auto: true }, tokFleet, now)).toBe("tok");
    // A person's --account pin never moves, and remotes never pin.
    expect(resumePinFor({ cc_account: "tok" }, tokened, now)).toBe("tok");
    expect(resumePinFor({ cc_account: "tok", cc_account_auto: true }, { ...tokened, is_remote: true }, now)).toBe("tok");
  });
});

describe("account switch restart command", () => {
  const now = 1_000_000;
  const userId = "user_1" as any;
  const conversationId = "conversation_1" as any;
  const device = {
    _id: "device_1",
    user_id: userId,
    device_id: "local-1",
    label: "Mac",
    last_seen: now,
    cc_session_tokens: false,
    cc_accounts: {
      active_email: "old@x.com",
      profiles: [
        { name: "old", email: "old@x.com", token: { stored_at: 1, expires_at: now + 1 } },
        { name: "next", email: "next@x.com", token: { stored_at: 1, expires_at: now + 1 } },
      ],
    },
  } as any;

  test("re-pins and restarts the blocked Claude process under the selected token", async () => {
    const conversation = {
      _id: conversationId,
      session_id: "session-1",
      owner_device_id: device.device_id,
      cc_account: "old",
    } as any;
    const db = makeFakeDb({
      conversations: [conversation],
      devices: [device],
      daemon_commands: [],
    });

    const result = await insertSwitchCommands({ db }, userId, {
      profile: "next",
      blocked: [conversation],
      online: [device],
      primary: device,
      continueBlocked: true,
      now,
    });

    expect(result.restarted).toBe(1);
    expect(db._tables.conversations[0].cc_account).toBe("next");
    const command = db._tables.daemon_commands[0];
    const args = JSON.parse(command.args);
    expect(args.profile).toBe("next");
    expect(args.conversation_ids).toEqual([conversationId]);
    expect(args.session_ids).toEqual({ [conversationId]: "session-1" });
    expect(args.continue_blocked).toBe(true);
  });

  test("a machine holding the account twice switches onto the copy that can still run", async () => {
    // A cloud host's own login of the account, past its lifetime, and the
    // pool's live copy of the same account: the dead one sorts first by name.
    const host = {
      ...device,
      cc_accounts: {
        active_email: "old@x.com",
        profiles: [
          device.cc_accounts.profiles[0],
          { name: "jordan", email: "j@x.com", token: { stored_at: 1, expires_at: now - 1 } },
          { name: "pool-jordan", email: "j@x.com", pool_share_id: "s1", token: { stored_at: 1, expires_at: now + 1 } },
        ],
      },
    } as any;
    const conversation = { _id: conversationId, session_id: "session-1", owner_device_id: host.device_id, cc_account: "old" } as any;
    const db = makeFakeDb({ conversations: [conversation], devices: [host], daemon_commands: [] });

    await insertSwitchCommands({ db }, userId, { email: "j@x.com", blocked: [conversation], online: [host], primary: host, continueBlocked: true, now });

    expect(JSON.parse(db._tables.daemon_commands[0].args).profile).toBe("pool-jordan");
    expect(db._tables.conversations[0].cc_account).toBe("pool-jordan");
    // With only the dead copy, the lookup still names it (the daemon reports why it cannot run).
    expect(resolveDeviceProfile({ profiles: [host.cc_accounts.profiles[1]] }, { email: "j@x.com" }, now)).toBe("jordan");
  });
});

describe("Codex cyber policy parks (ct-49794)", () => {
  // Start from the wire code and let the classifier say what kind it is, so
  // this covers the mapping rather than a kind typed in by hand.
  const kind = codexErrorKind({ codex_error_info: "cyber_policy" });
  const conv = { pending_api_error: true, pending_api_error_kind: kind ?? undefined, agent_type: "codex" };

  test("parks the row so it earns the badge and the hint", () => {
    expect(kind).toBe("safety");
    expect(isBlockedConversation(conv)).toBe(true);
  });

  test("no revive and no account switch ever acts on it", () => {
    // A policy stop has no cure, so a fleet revive leaves it alone...
    expect(actedBlockedConversations([conv], true)).toEqual([]);
    // ...and the auto switch only ever reads kind "limit" (limitBlocked in
    // accountSwitch.ts), so rotating accounts on this is impossible.
    expect(kind).not.toBe("limit");
    expect(resumePinFor({ ...conv, cc_account: "work@example.com" }, undefined, Date.now())).toBe("work@example.com");
  });
});

import { describe, expect, test } from "bun:test";
import {
  fallbackProfiles,
  fleetModels,
  fleetRunsFamily,
  modelLimitFamily,
  isUsageExhausted,
  isWindowUnmeasured,
  rankByHeadroom,
  switchUsagePercent,
  worstUsagePercent,
  usageStanding,
  standingLabel,
  describeDecision,
  recoveryModeOf,
  RESUME_BURST_SPACING_MS,
  peggedWindow,
  peggedWindowLabel,
  planTypeLabel,
  exhaustedLabel,
  type CcUsage,
} from "./usageLimits";
import { pendingProposal } from "./recoveryProposal";

const now = 1_000_000_000_000;

function usage(partial: Partial<CcUsage> & { session?: CcUsage["session"]; weekly?: CcUsage["weekly"] }): CcUsage {
  return { fetched_at: now - 60_000, ...partial };
}

describe("peggedWindow — the used-up window that keeps an account shut longest", () => {
  test("names the latest reset among the pegged windows, scoped ones too, by the meters' label", () => {
    const u = usage({ session: { percent: 100, resets_at: now + 3_600_000 }, weekly: { percent: 40, resets_at: now + 86_400_000 }, scoped: [{ label: "Fable", percent: 100, resets_at: now + 2 * 86_400_000 }] });
    expect(peggedWindow(u, now)).toEqual({ label: "Fable", resets_at: now + 2 * 86_400_000 });
    expect(peggedWindowLabel(u, now)).toBe("Fable");
  });
  test("a window whose reset has passed has rolled, and none pegged is undefined", () => {
    expect(peggedWindow(usage({ weekly: { percent: 100, resets_at: now - 1 } }), now)).toBeUndefined();
    expect(peggedWindow(usage({ weekly: { percent: 100 } }), now)).toEqual({ label: "Week (7d)" });
  });
});

describe("isWindowUnmeasured", () => {
  test("a window that rolled after the reading is unmeasured, one read after its reset or not yet rolled is not", () => {
    expect(isWindowUnmeasured({ resets_at: now - 1000 }, now - 5000, now)).toBe(true);
    expect(isWindowUnmeasured({ resets_at: now - 1000 }, now - 500, now)).toBe(false);
    expect(isWindowUnmeasured({ resets_at: now + 1000 }, now - 5000, now)).toBe(false);
    expect(isWindowUnmeasured({}, now - 5000, now)).toBe(false);
  });
});

describe("switchUsagePercent", () => {
  test("matches worstUsagePercent on a fresh snapshot with future resets", () => {
    const snap = usage({
      session: { percent: 16, resets_at: now + 3600_000 },
      weekly: { percent: 77, resets_at: now + 86_400_000 },
    });
    expect(switchUsagePercent(snap, now)).toBe(77);
    expect(worstUsagePercent(snap, now)).toBe(77);
  });

  test("a rolled window measured AFTER the reset is empty, not unknown", () => {
    const snap = usage({
      fetched_at: now - 10_000,
      session: { percent: 0, resets_at: now - 60_000 },
      weekly: { percent: 19, resets_at: now + 86_400_000 },
    });
    expect(switchUsagePercent(snap, now)).toBe(19);
  });

  test("a rolled window whose snapshot predates the reset is unknown", () => {
    // 6h-old probe, Fable reset 3h ago, leftover session 2% — display reads 2,
    // switch must not treat that as "most headroom".
    const snap: CcUsage = {
      fetched_at: now - 6 * 3600_000,
      session: { percent: 2, resets_at: now + 3600_000 },
      weekly: { percent: 54, resets_at: now - 3 * 3600_000 },
      weekly_scoped: { percent: 100, resets_at: now - 3 * 3600_000, label: "Fable" },
    };
    expect(worstUsagePercent(snap, now)).toBe(2);
    expect(switchUsagePercent(snap, now)).toBeNull();
    expect(isUsageExhausted(snap, now)).toBe(false);
  });
});

describe("rankByHeadroom", () => {
  test("known remaining Fable beats a stale rolled snapshot that displays as 2%", () => {
    const staleRolled = {
      name: "stale",
      email: "stale@x.com",
      usage: {
        fetched_at: now - 6 * 3600_000,
        session: { percent: 2, resets_at: now + 3600_000 },
        weekly: { percent: 54, resets_at: now - 3 * 3600_000 },
        weekly_scoped: { percent: 100, resets_at: now - 3 * 3600_000, label: "Fable" },
      } satisfies CcUsage,
    };
    const known = {
      name: "known",
      email: "known@x.com",
      usage: {
        fetched_at: now - 60_000,
        session: { percent: 0, resets_at: now + 3600_000 },
        weekly: { percent: 37, resets_at: now + 86_400_000 },
        weekly_scoped: { percent: 69, resets_at: now + 86_400_000, label: "Fable" },
      } satisfies CcUsage,
    };
    const ranked = rankByHeadroom([staleRolled, known], now);
    expect(ranked.map((p) => p.name)).toEqual(["known", "stale"]);
    const fallbacks = fallbackProfiles([staleRolled, known, { name: "active", email: "a@x.com" }], "a@x.com", now);
    expect(fallbacks.map((p) => p.name)).toEqual(["known", "stale"]);
  });
});

describe("model-scoped windows cap their model, not the account", () => {
  // 2026-10-04: claude2/claude3/jamesapeterson955 sat at 1-4% of their week
  // with a pegged Fable week, and were skipped as spent while auto-switch moved
  // an Opus fleet through accounts at 99% of their week, one every few minutes.
  const fablePegged = {
    name: "claude2",
    email: "claude2@x.com",
    usage: usage({
      session: { percent: 0, resets_at: now + 3600_000 },
      weekly: { percent: 1, resets_at: now + 6 * 86_400_000 },
      weekly_scoped: { percent: 100, label: "Fable" },
    }),
  };
  const nearlySpent = {
    name: "pool-extra",
    email: "extra@x.com",
    usage: usage({
      session: { percent: 0 },
      weekly: { percent: 97, resets_at: now + 2 * 86_400_000 },
      weekly_scoped: { percent: 29, resets_at: now + 2 * 86_400_000, label: "Fable" },
    }),
  };

  test("a pegged Fable week does not make the account exhausted", () => {
    expect(isUsageExhausted(fablePegged.usage, now)).toBe(false);
    expect(isUsageExhausted(fablePegged.usage, now, ["claude-opus-5-5"])).toBe(false);
    expect(isUsageExhausted(fablePegged.usage, now, ["claude-fable-5-1"])).toBe(true);
    expect(usageStanding(fablePegged.usage, now)).toEqual({ percent: 1, pegged: false, stale: false });
  });

  test("the switch picks the account with the most room in its own week", () => {
    const picks = fallbackProfiles([nearlySpent, fablePegged, { name: "active", email: "a@x.com" }], "a@x.com", now);
    expect(picks.map((p) => p.name)).toEqual(["claude2", "pool-extra"]);
  });

  test("the meters still show the Fable window, and name it when it is the one pegged", () => {
    expect(peggedWindowLabel(fablePegged.usage, now)).toBe("Fable (7d)");
  });
});

describe("fleetModels — the models a whole-fleet decision weighs", () => {
  const opus = (n: number) => Array.from({ length: n }, () => "claude-opus-5-5");
  test("a few sessions on another model do not count", () => {
    expect(fleetModels([...opus(29), "claude-fable-5-2", "claude-fable-5-2"])).toEqual(["claude-opus-5-5"]);
  });
  test("versions of one model count together, and a model needs a strict majority", () => {
    expect(fleetModels(["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-5"])).toEqual(["claude-fable-5-2", "claude-fable-5-1"]);
    expect(fleetModels(["claude-opus-5-5[1m]", "claude-opus-5-5"])).toEqual(["claude-opus-5-5[1m]", "claude-opus-5-5"]);
    expect(fleetModels(["claude-fable-5-2", "claude-opus-5-5"])).toEqual([]);
    expect(fleetModels([])).toEqual([]);
  });
});

describe("usageStanding — the one standing the bars and the switcher share", () => {
  test("a fresh account reads its worst live window, not pegged, not stale", () => {
    const snap = usage({
      session: { percent: 16, resets_at: now + 3600_000 },
      weekly: { percent: 77, resets_at: now + 86_400_000 },
    });
    expect(usageStanding(snap, now)).toEqual({ percent: 77, pegged: false, stale: false });
    expect(standingLabel(snap, now)).toBe("77% used");
  });

  test("a spent account is pegged, and labels as 'at limit'", () => {
    const snap = usage({
      session: { percent: 12, resets_at: now + 3600_000 },
      weekly: { percent: 100, resets_at: now + 86_400_000 },
    });
    expect(usageStanding(snap, now).pegged).toBe(true);
    expect(standingLabel(snap, now)).toBe("at limit");
  });

  test("a rolled window whose snapshot predates the reset reads STALE, not a confident percent — the same fact the switcher ranks last", () => {
    const snap: CcUsage = {
      fetched_at: now - 6 * 3600_000,
      session: { percent: 2, resets_at: now + 3600_000 },
      weekly: { percent: 100, resets_at: now - 3 * 3600_000 },
    };
    // The bar's raw per-window number still displays 2, but the STANDING both
    // sides read is "unknown/stale" — so no green summary beside a skip.
    expect(worstUsagePercent(snap, now)).toBe(2);
    const s = usageStanding(snap, now);
    expect(s.percent).toBeNull();
    expect(s.stale).toBe(true);
    expect(standingLabel(snap, now)).toBe("stale");
  });

  test("no usage data at all is 'no data', distinct from stale", () => {
    expect(usageStanding(undefined, now)).toEqual({ percent: null, pegged: false, stale: false });
    expect(standingLabel(undefined, now)).toBe("no data");
  });
})

describe("describeDecision — why the account changed", () => {
  test("a switch names the pegged window, the session count and where it moved", () => {
    expect(
      describeDecision({
        kind: "switch",
        at: now,
        from_email: "claude6@x.com",
        pegged_window: "Fable (7d)",
        parked_count: 3,
        target_name: "fresh",
        target_percent: 47,
      }),
    ).toBe("Fable (7d) hit its limit on claude6@x.com, parking 3 sessions — switched to fresh (47% used) and continued them.");
  });

  test("a proposal says it is waiting, not that it acted", () => {
    const s = describeDecision({
      kind: "propose",
      at: now,
      from_email: "claude6@x.com",
      pegged_window: "Session (5h)",
      parked_count: 1,
      target_name: "fresh",
      target_percent: 12,
    })!;
    expect(s).toContain("Recommended: fresh (12% used)");
    expect(s).toContain("waiting for you to approve");
    expect(s).toContain("parking 1 session."); // singular, no trailing "s"
  });

  test("with no pegged window it never invents a cause", () => {
    const s = describeDecision({ kind: "switch", at: now, from_email: "a@x.com", parked_count: 2, target_name: "b" })!;
    expect(s).toContain("a@x.com could not continue");
    expect(s).not.toContain("undefined");
  });

  test("a stale target percent is simply omitted, never shown as a number", () => {
    const s = describeDecision({ kind: "switch", at: now, parked_count: 1, target_name: "b" })!;
    expect(s).not.toContain("%");
  });

  test("no decision recorded yet explains nothing", () => {
    expect(describeDecision(undefined)).toBeNull();
  });

  test("a text for anyone but the machine's owner names no account and says the owner decides", () => {
    for (const kind of ["switch", "propose", "continue", "exhausted"] as const) {
      const s = describeDecision({ kind, at: now, from_email: "claude6@x.com", target_email: "fresh@x.com", target_name: "fresh@x.com", pegged_window: "Session (5h)", parked_count: 2 }, { owner: false })!;
      expect(s).not.toMatch(/@x\.com|fresh/);
      expect(s).toContain("the active account");
    }
    const ask = describeDecision({ kind: "propose", at: now, from_email: "claude6@x.com", target_email: "fresh@x.com", parked_count: 1 }, { owner: false })!;
    expect(ask).toContain("waiting for the machine's owner to approve the switch");
  });
})

describe("recoveryModeOf — off is the default", () => {
  test("a machine that never chose recovers nothing", () => {
    expect(recoveryModeOf({})).toBe("off");
    expect(recoveryModeOf({ cc_recovery_ask: false })).toBe("off");
  });

  test("an explicit auto-switch opt-in is kept", () => {
    expect(recoveryModeOf({ cc_auto_switch: true })).toBe("auto");
  });

  test("an explicit resume opt-in is kept", () => {
    expect(recoveryModeOf({ cc_auto_continue: true })).toBe("resume");
    expect(recoveryModeOf({ cc_recovery_ask: false, cc_auto_continue: true })).toBe("resume");
  });

  test("an explicit ask opt-in is kept", () => {
    expect(recoveryModeOf({ cc_recovery_ask: true, cc_auto_continue: true })).toBe("ask");
  });

  test("opting out of resume entirely is off, whatever the ask flag says", () => {
    expect(recoveryModeOf({ cc_auto_continue: false })).toBe("off");
    expect(recoveryModeOf({ cc_auto_continue: false, cc_recovery_ask: false })).toBe("off");
  });

  test("ask-first wins over a legacy row carrying both flags", () => {
    expect(recoveryModeOf({ cc_recovery_ask: true, cc_auto_switch: true })).toBe("ask");
  });
})

describe("resume pacing — one rate for every revive path", () => {
  test("the burst spacing keeps a mass revive under a few full-context requests a minute", () => {
    // The failure it prevents: 8 sessions resumed 6s apart is 10 large
    // requests inside a minute, which tripped the provider's per-minute cap
    // and re-parked the fleet a switch had just revived.
    const perMinute = 60_000 / RESUME_BURST_SPACING_MS;
    expect(perMinute).toBeLessThanOrEqual(3);
    // Eight sessions must now take over two minutes, not 48 seconds.
    expect(7 * RESUME_BURST_SPACING_MS).toBeGreaterThan(120_000);
  });
})

describe("pendingProposal — the ask the banner and the card surface", () => {
  const propose = (at: number) => ({ kind: "propose" as const, at, target_name: `t${at}` });
  test("finds the newest proposal on an online primary machine", () => {
    expect(
      pendingProposal([
        { online: true, auto_switch_state: { last_decision: propose(1) } },
        { online: true, auto_switch_state: { last_decision: propose(5) } },
      ])?.at,
    ).toBe(5);
  });
  test("ignores offline and remote machines, and decisions that are not asks", () => {
    expect(
      pendingProposal([
        { online: false, auto_switch_state: { last_decision: propose(9) } },
        { online: true, is_remote: true, auto_switch_state: { last_decision: propose(8) } },
        { online: true, auto_switch_state: { last_decision: { kind: "continue", at: 7 } } },
      ]),
    ).toBeNull();
  });
  test("an auto-mode machine does not keep showing an ask", () => {
    expect(
      pendingProposal([
        {
          online: true,
          auto_switch: true,
          ask_first: false,
          auto_switch_state: { last_decision: propose(5) },
        },
      ]),
    ).toBeNull();
  });
  test("ask mode names the account a fresh ranking would pick, at its live percent", () => {
    const decision = pendingProposal(
      [
        {
          online: true,
          ask_first: true,
          active_email: "spent@x.com",
          profiles: [
            { name: "spent", email: "spent@x.com", usage: usage({ session: { percent: 100, resets_at: now + 1000 } }) },
            { name: "dead", email: "dead@x.com", login_expired_at: now - 1, usage: usage({ weekly: { percent: 5, resets_at: now + 1000 } }) },
            { name: "old", email: "old@x.com", usage: usage({ weekly: { percent: 56, resets_at: now + 1000 } }) },
            { name: "room", email: "room@x.com", usage: usage({ weekly: { percent: 20, resets_at: now + 1000 } }) },
          ],
          auto_switch_state: {
            last_decision: { kind: "propose", at: 5, target_name: "old", target_email: "old@x.com", target_percent: 56 },
          },
        },
      ],
      now,
    );
    expect(decision?.target_email).toBe("room@x.com");
    expect(decision?.target_name).toBe("room");
    expect(decision?.target_percent).toBe(20);
    // The timestamp stays, so a snooze of the original ask is not reset.
    expect(decision?.at).toBe(5);
  });
  test("the server's count of machines on each account orders the card too", () => {
    const profile = (name: string, percent: number, extra = {}) => ({ name, email: `${name}@x.com`, usage: usage({ weekly: { percent, resets_at: now + 1000 } }), ...extra });
    const target = (profiles: any[]) => pendingProposal([{
      online: true, ask_first: true, active_email: "spent@x.com", profiles,
      auto_switch_state: { last_decision: { kind: "propose", at: 5, target_email: "idle@x.com" } },
    }], now)?.target_email;
    expect(target([profile("busy", 10, { on_machines: 6 }), profile("idle", 20, { on_machines: 0 })])).toBe("idle@x.com");
    // The recommended account filled up since: the next one, not the stored one.
    expect(target([profile("busy", 10, { on_machines: 6 }), profile("idle", 100, { on_machines: 0 })])).toBe("busy@x.com");
    expect(target([profile("open", 10, { on_machines: 0 }), profile("mine", 60, { on_machines: 3, kept: true })])).toBe("mine@x.com");
  });
  test("a stored ask is dropped when every other account is spent", () => {
    expect(
      pendingProposal(
        [
          {
            online: true,
            ask_first: true,
            active_email: "spent@x.com",
            profiles: [
              { name: "spent", email: "spent@x.com", usage: usage({ session: { percent: 100, resets_at: now + 1000 } }) },
              { name: "old", email: "old@x.com", usage: usage({ weekly: { percent: 100, resets_at: now + 1000 } }) },
            ],
            auto_switch_state: {
              last_decision: { kind: "propose", at: 5, target_email: "old@x.com", target_percent: 56 },
            },
          },
        ],
        now,
      ),
    ).toBeNull();
  });
})

describe("fallbackProfiles with minted tokens", () => {
  const now = 1_000_000;
  const room = { fetched_at: now, session: { percent: 10 }, weekly: { percent: 20 } };
  test("a dead saved login is a target again while its setup-token is live", () => {
    const profiles = [
      { name: "active", email: "a@x.com", usage: room },
      { name: "dead", email: "d@x.com", usage: room, login_expired_at: 5 },
      { name: "minted", email: "m@x.com", usage: room, login_expired_at: 5, setup_token: { expires_at: now + 1 } },
      { name: "lapsed", email: "l@x.com", usage: room, login_expired_at: 5, setup_token: { expires_at: now } },
    ];
    expect(fallbackProfiles(profiles, "a@x.com", now).map((p) => p.name)).toEqual(["minted"]);
  });
});

describe("planTypeLabel", () => {
  test("ChatGPT's plan types by their own names, any other capitalized", () => {
    expect(planTypeLabel("prolite")).toBe("Pro Lite");
    expect(planTypeLabel("pro")).toBe("Pro");
    expect(planTypeLabel("max")).toBe("Max");
  });
});

describe("fallbackProfiles and reserved accounts", () => {
  test("an account kept for a job is never a fallback, however fresh", () => {
    const now = Date.now();
    const fresh = (percent: number): CcUsage => ({ fetched_at: now - 60_000, session: { percent, resets_at: now + 3600_000 }, weekly: { percent, resets_at: now + 86_400_000 } });
    const review = { name: "review", email: "r@x.com", usage: fresh(5), reserved_for: "reviews" };
    const spare = { name: "spare", email: "s@x.com", usage: fresh(60) };
    const picks = fallbackProfiles([review, spare, { name: "active", email: "a@x.com" }], "a@x.com", now);
    expect(picks.map((p) => p.name)).toEqual(["spare"]);
    expect(fallbackProfiles([{ ...review, reserved_for: null }, spare], "a@x.com", now).map((p) => p.name)).toEqual(["review", "spare"]);
  });
});

describe("a spend-limit block", () => {
  test("a blocked account is exhausted whatever its meters say, until the block lifts", () => {
    const u = usage({ weekly: { percent: 29, resets_at: now + 86_400_000 }, blocked_until: now + 86_400_000 });
    expect(isUsageExhausted(u, now)).toBe(true);
    expect(standingLabel(u, now)).toBe("spend limit reached");
    expect(exhaustedLabel(u, now)).toBe("spend limit reached");
    expect(isUsageExhausted(u, now + 2 * 86_400_000)).toBe(false);
  });
});

describe("modelLimitFamily", () => {
  test("names the model whose week alone is spent", () => {
    expect(modelLimitFamily("You've hit your Fable limit · resets Nov 24 at 2am (America/Los_Angeles). /model to switch models.")).toBe("fable");
    expect(modelLimitFamily("You've reached your Fable limit. Run /usage-credits to continue or switch models with /model.")).toBe("fable");
  });
  test("an account-wide limit names no model", () => {
    expect(modelLimitFamily("You've hit your weekly limit · resets Nov 19, 7pm (UTC)")).toBeUndefined();
    expect(modelLimitFamily("You've hit your session limit · resets 7am (UTC)")).toBeUndefined();
    expect(modelLimitFamily("You've hit your org's monthly spend limit")).toBeUndefined();
    expect(modelLimitFamily(undefined)).toBeUndefined();
  });
  test("fleetRunsFamily matches versions of the family", () => {
    expect(fleetRunsFamily(["claude-opus-5-5"], "fable")).toBe(false);
    expect(fleetRunsFamily(["claude-fable-5-2"], "fable")).toBe(true);
  });
});

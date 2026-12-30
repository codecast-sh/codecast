import { describe, expect, test } from "bun:test";
import { isSupersededBanner, limitRecoveryAction, limitRecoveryPhase, RECOVERING_MAX_MS, RESUMED_MATCH_MS } from "../limitRecovery";

const PARK = 1_790_671_650_000;

describe("limitRecoveryAction", () => {
  test("an auto-switch continue after the park names the account it continued on", () => {
    const at = PARK + 44_000;
    expect(limitRecoveryAction({
      parkedAt: PARK,
      lastAction: "continue",
      lastActionAt: at,
      decision: { kind: "continue", at, target_name: "claude8", from_email: "claude8@x.com" },
    })).toEqual({ kind: "continue", target: "claude8", by: "auto", at });
  });

  test("a switch without a matching decision falls back to the profile in the action", () => {
    const at = PARK + 30_000;
    expect(limitRecoveryAction({ parkedAt: PARK, lastAction: "switch:laurence", lastActionAt: at }))
      .toEqual({ kind: "switch", target: "laurence", by: "auto", at });
  });

  test("a manual recovery reads as the person's", () => {
    const at = PARK + 10_000;
    expect(limitRecoveryAction({
      parkedAt: PARK,
      lastAction: "manual",
      lastActionAt: at,
      decision: { kind: "switch", at, target_name: "laurence" },
    })).toEqual({ kind: "switch", target: "laurence", by: "you", at });
  });

  test("a Codex switch is the recovery of a Codex park alone, and names the account", () => {
    const at = PARK + 30_000;
    const moved = { parkedAt: PARK, lastAction: "codex_switch:next", lastActionAt: at };
    const decision = { kind: "switch" as const, at, target_email: "next@x.com" };
    expect(limitRecoveryAction({ ...moved, codex: true, codexDecision: decision })).toEqual({ kind: "switch", target: "next@x.com", by: "auto", at });
    expect(limitRecoveryAction({ ...moved, codex: true })).toEqual({ kind: "switch", target: "next", by: "auto", at });
    expect(limitRecoveryAction(moved)).toBeNull();
    expect(limitRecoveryAction({ parkedAt: PARK, lastAction: "switch:laurence", lastActionAt: at, codex: true })).toBeNull();
    expect(limitRecoveryAction({ parkedAt: PARK, lastAction: "manual", lastActionAt: at, codex: true })).toMatchObject({ by: "you" });
  });

  test("an action from before this park is not its recovery", () => {
    expect(limitRecoveryAction({ parkedAt: PARK, lastAction: "continue", lastActionAt: PARK - 60_000 })).toBeNull();
  });

  test("a click in this browser counts before the server records it", () => {
    expect(limitRecoveryAction({ parkedAt: PARK, localRequestAt: PARK + 5_000, localTarget: "laurence" }))
      .toEqual({ kind: "switch", target: "laurence", by: "you", at: PARK + 5_000 });
  });
});

describe("limitRecoveryPhase", () => {
  const action = { kind: "continue" as const, target: "claude8", by: "auto" as const, at: PARK + 44_000 };

  test("parked until something acts", () => {
    expect(limitRecoveryPhase({ now: PARK + 60_000, live: true, parkedAt: PARK, action: null })).toEqual({ phase: "parked" });
  });

  test("recovering while the session restarts, resuming once the continue lands", () => {
    expect(limitRecoveryPhase({ now: PARK + 60_000, live: true, parkedAt: PARK, action })).toEqual({ phase: "recovering", action, step: "moving" });
    expect(limitRecoveryPhase({ now: PARK + 60_000, live: true, parkedAt: PARK, action, continueDelivered: true }))
      .toEqual({ phase: "recovering", action, step: "resuming" });
  });

  test("an action too old to be under way leaves a live park parked, and a click since then counts", () => {
    expect(limitRecoveryPhase({ now: action.at + RECOVERING_MAX_MS, live: true, parkedAt: PARK, action }).phase).toBe("recovering");
    expect(limitRecoveryPhase({ now: action.at + RECOVERING_MAX_MS + 1, live: true, parkedAt: PARK, action, continueDelivered: true })).toEqual({ phase: "parked" });
    const click = action.at + RECOVERING_MAX_MS + 60_000;
    expect(limitRecoveryAction({ parkedAt: PARK, lastAction: "continue", lastActionAt: action.at, localRequestAt: click })).toMatchObject({ by: "you", at: click });
    expect(limitRecoveryAction({ parkedAt: PARK, lastAction: "continue", lastActionAt: action.at, localRequestAt: action.at - 1_000 })).toMatchObject({ by: "auto", at: action.at });
  });

  test("resumed once the session moved past the park", () => {
    expect(limitRecoveryPhase({ now: PARK + 60_000, live: false, parkedAt: PARK, action })).toEqual({ phase: "resumed", action });
  });

  test("an old card does not claim a recovery long after it", () => {
    const late = { ...action, at: PARK + RESUMED_MATCH_MS + 1 };
    expect(limitRecoveryPhase({ now: PARK + 60_000, live: false, parkedAt: PARK, action: late })).toEqual({ phase: "moved_on" });
  });
});

describe("isSupersededBanner", () => {
  test("only the banner the block is stamped with stays in force", () => {
    const newest = PARK + 7 * 60_000;
    expect(isSupersededBanner(PARK, newest)).toBe(true);
    expect(isSupersededBanner(newest, newest)).toBe(false);
  });

  test("a missing stamp or timestamp never retires a card", () => {
    expect(isSupersededBanner(PARK, undefined)).toBe(false);
    expect(isSupersededBanner(PARK, null)).toBe(false);
    expect(isSupersededBanner(undefined, PARK)).toBe(false);
  });
});

describe("one machine record, two providers", () => {
  test("a Claude switch never reads as a Codex session's recovery, nor the reverse", () => {
    const at = PARK + 5_000;
    expect(limitRecoveryAction({ parkedAt: PARK, lastAction: "switch:laurence", lastActionAt: at, codex: true })).toBeNull();
    expect(limitRecoveryAction({ parkedAt: PARK, lastAction: "codex_continue", lastActionAt: at })).toBeNull();
    expect(limitRecoveryAction({ parkedAt: PARK, lastAction: "codex_continue", lastActionAt: at, codex: true })).toMatchObject({ kind: "continue", by: "auto" });
  });

  test("a person's own continue covers Codex too, without the Claude account it recorded; their Claude switch does not", () => {
    const at = PARK + 5_000;
    const decision = (kind: "switch" | "continue") => ({ at, kind, target_email: "one@claude.test" }) as any;
    expect(limitRecoveryAction({ parkedAt: PARK, lastAction: "manual", lastActionAt: at, decision: decision("continue"), codex: true }))
      .toEqual({ kind: "continue", target: undefined, by: "you", at });
    expect(limitRecoveryAction({ parkedAt: PARK, lastAction: "manual", lastActionAt: at, decision: decision("switch"), codex: true })).toBeNull();
  });
});

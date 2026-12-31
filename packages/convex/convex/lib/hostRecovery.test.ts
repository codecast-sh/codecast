// A machine that gains an account books a recovery pass, so sessions parked
// on its spent accounts move onto the new one instead of sleeping until reset.
import { expect, test } from "bun:test";
import { SWITCH_AHEAD_BOOK_MS, resumeRecovery, scheduleRecoveryOnNewAccount, scheduleSwitchAhead } from "./hostRecovery";

function recorder() {
  const calls: unknown[] = [];
  const delays: number[] = [];
  return { calls, delays, ctx: { scheduler: { runAfter: async (ms: number, _fn: unknown, args: unknown) => void (delays.push(ms), calls.push(args)) } } };
}
const user = "u1" as any;
const before = { profiles: [{ email: "claude3@x.com" }, { email: "claude6@x.com" }] };

test("a new account on a machine books a pass", async () => {
  const r = recorder();
  await scheduleRecoveryOnNewAccount(r.ctx, user, { previous: before, ccAccounts: { profiles: [...before.profiles, { email: "Claude@x.com" }] } });
  expect(r.calls).toEqual([{ user_id: user, due_at: expect.any(Number) }]);
});

test("the same accounts, a lost one, a first beat or an unchanged beat book nothing", async () => {
  const r = recorder();
  await scheduleRecoveryOnNewAccount(r.ctx, user, { previous: before, ccAccounts: before });
  await scheduleRecoveryOnNewAccount(r.ctx, user, { previous: before, ccAccounts: { profiles: [before.profiles[0]] } });
  await scheduleRecoveryOnNewAccount(r.ctx, user, { previous: undefined, ccAccounts: before });
  await scheduleRecoveryOnNewAccount(r.ctx, user, { previous: before, ccAccounts: undefined });
  expect(r.calls).toEqual([]);
});

// A laptop's meters restamp fetched_at on nearly every beat. Booking a check
// per beat across the fleet held the prod scheduler 45 minutes behind
// (2026-12-10), which delayed every trigger, call_ended included.
test("a laptop's changing meters book one switch-ahead check per window, and a change inside it is checked at the window's end", async () => {
  const r = recorder();
  const meters = (fetched: number) => ({ fleet_store: true, profiles: [{ email: "a@x.com", usage: { fetched_at: fetched } }] });
  const beat = (now: number, bookedAt: number | undefined) =>
    scheduleSwitchAhead(r.ctx, user, { deviceId: "d1", local: true, ccAccounts: meters(now), previous: meters(now - 30_000), seenStale: false, bookedAt, now });
  const t = 1_000_000;
  expect(await beat(t, undefined)).toBe(t);
  // 30s later: the change is booked for the end of the window, not now.
  expect(await beat(t + 30_000, t)).toBe(t + SWITCH_AHEAD_BOOK_MS);
  // A booking still ahead covers every later change in the window.
  expect(await beat(t + 60_000, t + SWITCH_AHEAD_BOOK_MS)).toBeUndefined();
  expect(await beat(t + 90_000, t + SWITCH_AHEAD_BOOK_MS)).toBeUndefined();
  // A window after the last booking, a change books at once again.
  expect(await beat(t + 2 * SWITCH_AHEAD_BOOK_MS, t + SWITCH_AHEAD_BOOK_MS)).toBe(t + 2 * SWITCH_AHEAD_BOOK_MS);
  expect(r.delays).toEqual([0, SWITCH_AHEAD_BOOK_MS - 30_000, 0]);
});

test("unchanged meters book no switch-ahead check", async () => {
  const r = recorder();
  const meters = { fleet_store: true, profiles: [{ email: "a@x.com" }] };
  expect(await scheduleSwitchAhead(r.ctx, user, { deviceId: "d1", local: true, ccAccounts: meters, previous: meters, seenStale: true, now: 1 })).toBeUndefined();
  expect(r.calls).toEqual([]);
});

test("a machine that is back books the check that came due while it was away, and no other", async () => {
  const beat = async (next_check_at: number | undefined, last_seen: number, extra = {}) => {
    const r = recorder();
    await resumeRecovery({ ...r.ctx, db: {} }, user, { device_id: "d1", last_seen, cc_auto_switch_state: { next_check_at }, ...extra } as any, 1_000_000);
    return r.calls;
  };
  expect(await beat(700_000, 500_000)).toEqual([{ user_id: user, due_at: 1_000_000 }]);
  expect(await beat(700_000, 500_000, { is_remote: true, cc_accounts: { fleet_store: true } })).toEqual([{ user_id: user, device_id: "d1", due_at: 1_000_000 }]);
  // It ran before the machine left, is still ahead, was never booked, or the machine never left.
  for (const [due, seen] of [[400_000, 500_000], [1_100_000, 500_000], [undefined, 500_000], [980_000, 970_000]] as const) expect(await beat(due, seen)).toEqual([]);
  // A host without a fleet store of its own is the laptop's to recover.
  expect(await beat(700_000, 500_000, { is_remote: true })).toEqual([]);
});

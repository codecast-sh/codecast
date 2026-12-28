import { describe, expect, test } from "bun:test";
import { poolUsageOverlay } from "../accountPool";
import { makeFakeDb } from "../testDb";
import { accountAtLimit, markLimits, sessionLimitUntil, withLimitMark } from "./limitMarks";

const HOUR = 3600_000;
const at = Date.UTC(2026, 11, 28, 15, 47);
const until = Date.UTC(2026, 11, 28, 18, 10);

describe("sessionLimitUntil", () => {
  test("reads the next such time after the banner, in the zone it names", () => {
    expect(sessionLimitUntil("You've hit your 5-hour limit · resets 6:10pm (UTC)", at)).toBe(until);
    expect(sessionLimitUntil("You've hit your session limit · resets 1:10pm (America/New_York)", at)).toBe(until);
    expect(sessionLimitUntil("You've hit your 5-hour limit · resets 1am (UTC)", Date.UTC(2026, 11, 28, 22))).toBe(Date.UTC(2026, 11, 29, 1));
    // 02:00 UTC on the 29th is still the 28th in Los Angeles.
    expect(sessionLimitUntil("You've hit your session limit · resets 9pm (America/Los_Angeles)", Date.UTC(2026, 11, 29, 2))).toBe(Date.UTC(2026, 11, 29, 5));
  });
  test("ignores other banners and a reset no 5 hour window has", () => {
    expect(sessionLimitUntil("You've hit your weekly limit · resets Dec 31, 5am (UTC)", at)).toBeUndefined();
    expect(sessionLimitUntil("You've hit your 5-hour limit · resets 11:30pm (UTC)", at)).toBeUndefined();
  });
});

describe("accountAtLimit", () => {
  const p = (name: string, resets_at?: number) => ({ email: `${name}@x.com`, usage: resets_at ? { fetched_at: at, session: { percent: 100, resets_at } } : undefined });
  test("the account whose window resets then, even when the machine has moved on", () => {
    expect(accountAtLimit({ until, at, profiles: [p("old", until), p("fleet")], fleetEmail: "fleet@x.com", fleetSince: at - 1 })).toBe("old@x.com");
  });
  test("the machine's account when its window is unmeasured and it was already there", () => {
    const profiles = [p("fleet", at - HOUR), p("other", at + HOUR)];
    expect(accountAtLimit({ until, at, profiles, fleetEmail: "fleet@x.com", fleetSince: at - 1 })).toBe("fleet@x.com");
    expect(accountAtLimit({ until, at, profiles, fleetEmail: "fleet@x.com", fleetSince: at + 1 })).toBeUndefined();
  });
  test("nobody when the machine's account has a live window that resets at another time", () => {
    expect(accountAtLimit({ until, at, profiles: [p("fleet", at + HOUR)], fleetEmail: "fleet@x.com" })).toBeUndefined();
  });
});

test("a meter read after the banner outranks the mark, and the mark ends at the reset", () => {
  const mark = { limit_until: until, limit_seen_at: at };
  expect(withLimitMark({ fetched_at: at - 1 }, mark, at)?.session).toEqual({ percent: 100, resets_at: until });
  expect(withLimitMark({ fetched_at: at + 1 }, mark, at)?.session).toBeUndefined();
  expect(withLimitMark({ fetched_at: at - 1 }, mark, until)?.session).toBeUndefined();
});

// 2026-12-28: jennifer's meter was 11 hours old, so each machine in turn moved
// onto it although sessions elsewhere had already been refused.
test("one machine's banner takes the account out for the owner's other machines", async () => {
  const now = Date.now();
  const reset = new Date(Math.ceil((now + 2 * HOUR) / 60_000) * 60_000);
  const h = reset.getUTCHours();
  const banner = `You've hit your 5-hour limit · resets ${h % 12 || 12}:${String(reset.getUTCMinutes()).padStart(2, "0")}${h < 12 ? "am" : "pm"} (UTC)`;
  const copy = { name: "pool-j", email: "j@x.com", pool_share_id: "account_shares_j" };
  const device = { _id: "devices_1", user_id: "users_1", device_id: "one", is_remote: true, cc_accounts: { fleet_store: true, launch_profile: "pool-j", active_since: now - HOUR, profiles: [copy] } } as any;
  const db = makeFakeDb({
    devices: [device, { _id: "devices_mac", user_id: "users_1", device_id: "mac", last_seen: now, cc_accounts: { profiles: [{ name: "j", email: "j@x.com", usage: { fetched_at: now - 11 * HOUR, session: { percent: 100, resets_at: now - 10 * HOUR } } }] } }],
    account_shares: [{ _id: "account_shares_j", user_id: "users_1", email: "j@x.com", holder_device_id: "mac" }],
    messages: [{ _id: "messages_1", conversation_id: "conversations_1", role: "assistant", content: banner, timestamp: now - 1000 }],
    conversations: [], team_memberships: [], users: [{ _id: "users_1" }],
  });
  const read = async () => (await poolUsageOverlay({ db } as any, "users_1" as any, [copy as any]))[0].usage;
  expect((await read()).session.resets_at).toBeLessThan(now);
  const park = { _id: "conversations_1", owner_device_id: "one", pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: now - 1000 } as any;
  const seen = await markLimits({ db }, device, [park], [copy as any], now);
  expect((seen[0] as any).usage.session).toEqual({ percent: 100, resets_at: reset.getTime() });
  expect((await read()).session).toEqual({ percent: 100, resets_at: reset.getTime() });
});

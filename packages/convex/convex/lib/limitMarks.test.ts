import { describe, expect, test } from "bun:test";
import { isUsageExhausted } from "@codecast/shared/contracts";
import { poolUsageOverlay } from "../accountPool";
import { autoSwitchCheck } from "../accountSwitch";
import { makeFakeDb } from "../testDb";
import { accountAtLimit, applyLimitMarks, markLimits, withLimitMark } from "./limitMarks";
import { limitResetsPatch, sessionLimitUntil } from "./spendCaps";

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

describe("a mark holds the 5 hour window only, and never outlives it", () => {
  test("no other kind of limit marks an account", () => {
    for (const banner of [
      "You've hit your weekly limit · resets 6:10pm (UTC)",
      "You've hit your Fable limit · resets 6:10pm (UTC)",
      "You've hit your Fable limit · resets Dec 30 at 2am (America/Los_Angeles). /model to switch",
      "You've hit your monthly spend limit. Run /usage-credits to manage your limit",
      "You've hit your usage limit · Resets 6:10pm (UTC)",
    ]) expect(sessionLimitUntil(banner, at)).toBeUndefined();
  });
  test("a missing or unreadable reset leaves no mark", () => {
    for (const tail of ["", " · resets soon", " · resets 6:10pm", " · resets 6:10pm (Nowhere/Land)", " · resets 18:10pm (UTC)", " · resets 5:75pm (UTC)"]) {
      expect(sessionLimitUntil(`You've hit your 5-hour limit${tail}`, at)).toBeUndefined();
    }
  });
  test("a mark leaves the spent week and the one model's week as the meter has them", () => {
    const mark = { limit_until: until, limit_seen_at: at };
    const week = until + 90 * HOUR;
    const spentWeek = { fetched_at: at - 1, weekly: { percent: 100, resets_at: week } };
    expect(isUsageExhausted(withLimitMark(spentWeek, mark, until), until)).toBe(true);
    const spentModel = { fetched_at: at - 1, weekly: { percent: 5, resets_at: week }, weekly_scoped: { label: "Fable", percent: 100, resets_at: week } };
    expect(isUsageExhausted(withLimitMark(spentModel, mark, at), at)).toBe(true);
    expect(isUsageExhausted(withLimitMark(spentModel, mark, until), until)).toBe(false);
    expect(isUsageExhausted(withLimitMark(spentModel, mark, until), until, ["claude-fable-5-2"])).toBe(true);
  });
  test("credits that read as available do not keep a refused account open", () => {
    const usage = { fetched_at: at - 1, extra: { enabled: true, percent: 10 } } as any;
    expect(isUsageExhausted(withLimitMark(usage, { limit_until: until, limit_seen_at: at }, at), at)).toBe(true);
  });
  test("half a mark is no mark", () => {
    expect(withLimitMark(undefined, { limit_seen_at: at }, at)).toBeUndefined();
    expect(withLimitMark(undefined, { limit_until: until }, at)).toBeUndefined();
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
describe("one machine's banner takes the account out everywhere", () => {
  const spent = (r: Date) => ({ percent: 100, resets_at: r.getTime() });
  /** A Mac signed in to the account, and a cloud host that draws it from the pool and was refused. */
  function world() {
    const now = Date.now();
    const resetIn = (hours: number) => new Date(Math.ceil((now + hours * HOUR) / 60_000) * 60_000);
    const banner = (r: Date) => `You've hit your 5-hour limit · resets ${r.getUTCHours() % 12 || 12}:${String(r.getUTCMinutes()).padStart(2, "0")}${r.getUTCHours() < 12 ? "am" : "pm"} (UTC)`;
    const own = { name: "j", email: "J@x.com", usage: { fetched_at: now - 11 * HOUR, session: { percent: 100, resets_at: now - 10 * HOUR } } as any };
    const copy = { name: "pool-j", email: "j@x.com", pool_share_id: "account_shares_j" };
    const host = { _id: "devices_1", user_id: "users_1", device_id: "one", is_remote: true, last_seen: now, cc_accounts: { fleet_store: true, launch_profile: "pool-j", active_since: now - HOUR, profiles: [copy] } } as any;
    const mac = { _id: "devices_mac", user_id: "users_1", device_id: "mac", last_seen: now, cc_auto_switch: false, cc_auto_continue: false, cc_recovery_ask: false, cc_accounts: { profiles: [own] } } as any;
    const share = { _id: "account_shares_j", user_id: "users_1", email: "j@x.com", holder_device_id: "mac" } as any;
    const tables: Record<string, any[]> = {
      devices: [host, mac], account_shares: [share], messages: [], conversations: [], team_memberships: [], users: [{ _id: "users_1" }],
      daemon_commands: [], pending_messages: [], recovery_passes: [],
    };
    const db = makeFakeDb(tables);
    /** A session on `device` refused at `ts`, with the reset its banner prints. */
    const refuse = (device: string, ts: number, reset: Date, content = banner(reset)) => {
      const n = tables.conversations.length + 1;
      const park = { _id: `conversations_${n}`, user_id: "users_1", session_id: `s${n}`, agent_type: "claude_code", owner_device_id: device, pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: ts, updated_at: ts } as any;
      Object.assign(park, limitResetsPatch({}, [{ role: "assistant", content, timestamp: ts }], { pending: true, liftedAt: 0, now }));
      tables.conversations.push(park);
      return park;
    };
    const mark = (machine: any, park: any) => markLimits({ db }, machine, [park], () => poolUsageOverlay({ db } as any, "users_1" as any, machine.cc_accounts.profiles), now);
    const meters = (profiles: any[]) => poolUsageOverlay({ db } as any, "users_1" as any, profiles);
    const meter = async (profile: any) => (await meters([profile]))[0].usage?.session;
    const pass = (device_id?: string) => (autoSwitchCheck as any)._handler(
      { db, scheduler: { async runAt() {}, async runAfter() {} } }, { user_id: "users_1", ...(device_id ? { device_id } : {}) });
    return { now, resetIn, own, copy, host, mac, share, tables, refuse, mark, meter, meters, pass };
  }

  test("for other machines that draw it, and for the machine that signed in to it", async () => {
    const w = world();
    const reset = w.resetIn(2);
    expect((await w.meter(w.copy)).resets_at).toBeLessThan(w.now);
    const marks = await w.mark(w.host, w.refuse("one", w.now - 1000, reset));
    expect(applyLimitMarks([{ email: "j@x.com" }] as any[], marks, w.now)).toEqual([{ email: "j@x.com", usage: { fetched_at: w.now - 1000, session: spent(reset), extra: undefined } }]);
    expect(await w.meter(w.copy)).toEqual(spent(reset));
    // The owner's own profile, alone and beside a pool copy.
    expect(await w.meter(w.own)).toEqual(spent(reset));
    // An unmeasured own login that borrows the pooled meter reads it as spent too.
    expect(await w.meter({ name: "pool-j-local", email: "j@x.com" })).toEqual(spent(reset));
  });

  test("a second refusal of the same reset outranks a meter read between the two", async () => {
    const w = world();
    const reset = w.resetIn(2);
    await w.mark(w.host, w.refuse("one", w.now - 60_000, reset));
    w.own.usage = { fetched_at: w.now - 30_000, session: { percent: 40, resets_at: reset.getTime() } };
    expect((await w.meter(w.copy)).percent).toBe(40);
    await w.mark(w.host, w.refuse("one", w.now - 1000, reset));
    expect(await w.meter(w.copy)).toEqual(spent(reset));
  });

  test("a machine that reports an older banner late changes nothing", async () => {
    const w = world();
    const reset = w.resetIn(4);
    await w.mark(w.host, w.refuse("one", w.now - 1000, reset));
    const newest = { limit_until: w.share.limit_until, limit_seen_at: w.share.limit_seen_at };
    expect(newest).toEqual({ limit_until: reset.getTime(), limit_seen_at: w.now - 1000 });
    await w.mark(w.host, w.refuse("one", w.now - 60_000, reset));
    expect(w.share).toMatchObject(newest);
  });

  test("with recovery off, the pass acts on nothing and still marks the account", async () => {
    const w = world();
    const reset = w.resetIn(2);
    w.refuse("one", w.now - 1000, reset);
    expect(await w.pass()).toEqual({ acted: "off" });
    expect(w.share).toMatchObject({ limit_until: reset.getTime(), limit_seen_at: w.now - 1000 });
    expect(w.tables.daemon_commands).toEqual([]);
  });

  test("a machine kept for its records tells the others and starts nothing", async () => {
    const w = world();
    const reset = w.resetIn(2);
    w.host.reserved_for = "records, until the lead lifts it";
    w.refuse("one", w.now - 1000, reset);
    await w.pass();
    expect(w.share.limit_until).toBe(reset.getTime());
    expect(w.tables.daemon_commands).toEqual([]);
    expect(w.tables.pending_messages).toEqual([]);
  });

  test("a burst of weekly stops does not hide the one 5 hour refusal behind them", async () => {
    const w = world();
    const reset = w.resetIn(2);
    w.refuse("one", w.now - 60_000, reset);
    for (let i = 1; i <= 8; i++) w.refuse("one", w.now - 1000 * i, reset, "You've hit your weekly limit · resets Dec 31, 5am (UTC)");
    await w.pass();
    expect(w.share).toMatchObject({ limit_until: reset.getTime(), limit_seen_at: w.now - 60_000 });
  });

  test("a machine that holds the login twice reads both copies as spent, unless one was read later", async () => {
    const w = world();
    const reset = w.resetIn(2);
    // The share is a teammate's, so this person's own copy has no row of its own.
    w.share.user_id = "users_2";
    w.share.team_id = "teams_1";
    w.tables.users.push({ _id: "users_2" });
    w.mac.user_id = "users_2";
    w.tables.team_memberships.push(...["users_1", "users_2"].map((user_id) => ({ _id: `team_memberships_${user_id}`, team_id: "teams_1", user_id })));
    const local = (fetched_at: number) => ({ name: "j", email: "j@x.com", usage: { fetched_at, session: { percent: 10, resets_at: reset.getTime() } } });
    // Its own copy comes first: the mark still lands on the teammate's row.
    w.host.cc_accounts.profiles = [local(w.now - 60_000), w.copy];
    await w.mark(w.host, w.refuse("one", w.now - 1000, reset));
    expect(w.share.limit_until).toBe(reset.getTime());
    const read = async (own: any) => (await w.meters([own, w.copy])).map((p: any) => p.usage?.session?.percent);
    expect(await read(local(w.now - 60_000))).toEqual([100, 100]);
    expect(await read(local(w.now))).toEqual([10, 100]);
    // A share this person may not draw says nothing to them.
    w.tables.team_memberships.length = 0;
    expect(await read(local(w.now - 60_000))).toEqual([10]);
  });
});

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { poolRunway } from "@codecast/shared/contracts/accountRunway";
import { convexTest } from "convex-test";
import { api, internal } from "./_generated/api";
import { dayStartUtc } from "./lib/userSend";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { METER_KEEP_DAYS } from "./usageHistory";

setDefaultTimeout(60_000);
const HOUR = 3600_000, DAY = 24 * HOUR;

async function world() {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const insert = (table: string, row: Record<string, unknown>) => t.run(async (ctx) => ctx.db.insert(table as any, row as any)) as Promise<any>;
  const usage = (week: number, fetched_at = now - 60_000, session = 0) => ({
    fetched_at, weekly: { percent: week, resets_at: now + 5 * DAY }, session: { percent: session, resets_at: now + 3 * HOUR },
  });
  const device = (user_id: any, device_id: string, profiles: any[], extra = {}) =>
    insert("devices", { user_id, device_id, last_seen: now, cc_accounts: { profiles }, ...extra });
  const ada = await insert("users", { name: "ada", email: "ada@example.com" });
  const bob = await insert("users", { name: "bob", email: "bob@example.com" });
  const rows = () => t.run(async (ctx) => ctx.db.query("account_meter_days").collect());
  const sample = () => t.action(internal.usageHistory.sample, {});
  const pool = async (user = ada) => (await t.withIdentity({ subject: `${user}|session` }).query(api.usageHistory.pool, {}))!;
  /** Readings of one account, hours ago and percent of its week. */
  const history = async (user_id: any, email: string, points: [number, number][], provider = "claude") => {
    const days = new Map<number, any[]>();
    for (const [ago, week] of points) {
      const at = now - ago * HOUR;
      days.set(dayStartUtc(at), [...(days.get(dayStartUtc(at)) ?? []), { at, week, week_reset: now + 5 * DAY }]);
    }
    for (const [day_start, list] of days) await insert("account_meter_days", { user_id, provider, email, day_start, points: list });
  };
  return { t, now, insert, usage, device, ada, bob, rows, sample, pool, history };
}

describe("sampling", () => {
  test("stores the newest reading of each account once, and again only when it moves", async () => {
    const w = await world();
    const mac = await w.device(w.ada, "mac", [{ name: "one", email: "One@x.com", usage: w.usage(40, w.now - 3000) }]);
    await w.device(w.ada, "mini", [{ name: "one", email: "one@x.com", usage: w.usage(30, w.now - 2 * HOUR) }]);
    await w.sample();
    await w.sample();
    const points = async () => (await w.rows()).flatMap((r) => r.points.map((p) => p.week));
    expect(await points()).toEqual([40]);
    await w.t.run(async (ctx) => ctx.db.patch(mac, { cc_accounts: { profiles: [{ name: "one", email: "one@x.com", usage: w.usage(40, w.now - 2000) }] } }));
    await w.sample();
    expect(await points()).toEqual([40]);
    await w.t.run(async (ctx) => ctx.db.patch(mac, { cc_accounts: { profiles: [{ name: "one", email: "one@x.com", usage: w.usage(43, w.now - 1000) }] } }));
    await w.sample();
    expect(await points()).toEqual([40, 43]);
    expect(await w.rows()).toMatchObject([{ user_id: w.ada, provider: "claude", email: "one@x.com" }]);
  });

  test("a pool copy's reading belongs to the person who shared it, and Codex is kept apart", async () => {
    const w = await world();
    const team = await w.insert("teams", { name: "t", created_at: 1, invite_code: "x" });
    for (const user_id of [w.ada, w.bob]) await w.insert("team_memberships", { user_id, team_id: team, role: "member", joined_at: 1 });
    const share = await w.insert("account_shares", { user_id: w.ada, provider: "claude", email: "one@x.com", holder_device_id: "mac", shared_at: 1, team_id: team });
    await w.device(w.bob, "bobs", [{ name: "pool-one", email: "one@x.com", pool_share_id: share, usage: w.usage(61) }], {
      codex_accounts: { profiles: [{ name: "gpt", email: "gpt@x.com", usage: w.usage(9) }] },
    });
    await w.sample();
    expect((await w.rows()).map((r) => [r.user_id, r.provider, r.email]).sort()).toEqual([[w.ada, "claude", "one@x.com"], [w.bob, "codex", "gpt@x.com"]].sort());
  });

  test("days past the keep are pruned", async () => {
    const w = await world();
    await w.history(w.ada, "one@x.com", [[(METER_KEEP_DAYS + 2) * 24, 10], [1, 20]]);
    await w.t.mutation(internal.usageHistory.prune, {});
    expect(await w.rows()).toHaveLength(1);
  });
});

describe("the pool", () => {
  test("gives the runway from what may carry sessions, at the pace of the last day", async () => {
    const w = await world();
    // A copy whose sharer's login is dead: nothing can run on it.
    const dead = await w.insert("account_shares", { user_id: w.ada, provider: "claude", email: "no@x.com", holder_device_id: "old", shared_at: 1 });
    await w.device(w.ada, "old", [{ name: "no", email: "no@x.com", usage: w.usage(0), login_expired_at: w.now - DAY }], { last_seen: w.now - 5 * DAY });
    await w.device(w.ada, "mac", [
      { name: "one", email: "one@x.com", usage: w.usage(80) },
      { name: "kept", email: "kept@x.com", usage: w.usage(0), reserved_for: "reviews" },
      { name: "out", email: "out@x.com", usage: w.usage(0), login_expired_at: w.now - DAY },
      { name: "pool-no", email: "no@x.com", pool_share_id: dead },
    ]);
    await w.history(w.ada, "one@x.com", [[24, 32], [1, 80]]);
    await w.history(w.ada, "kept@x.com", [[24, 0], [1, 90]]);
    const [claude, ...rest] = await w.pool();
    expect(rest).toEqual([]);
    expect(claude!.accounts.map((a) => [a.label, a.state])).toEqual([["one@x.com", "usable"], ["kept@x.com", "reserved"], ["out@x.com", "signed_out"], ["no@x.com", "refused"]]);
    expect(claude!.pace!.week).toBeCloseTo(2, 1);
    expect(claude!.line.at(-1)!.used).toBe(80);
    const runway = poolRunway(claude!, w.now);
    expect(runway).toMatchObject({ state: "short", accounts: 1, with_room: 1 });
    expect((runway.dry_at! - w.now) / HOUR).toBeCloseTo(10, 0);
  });

  test("a latest reading with the week alone keeps the five hour limit its history shows", async () => {
    const w = await world();
    const { session: _session, ...weekOnly } = w.usage(5);
    await w.device(w.ada, "mac", [{ name: "one", email: "one@x.com", usage: weekOnly }, { name: "new", email: "new@x.com" }]);
    const at = w.now - 2 * HOUR, session_reset = w.now + HOUR;
    await w.insert("account_meter_days", { user_id: w.ada, provider: "claude", email: "one@x.com", day_start: dayStartUtc(at), points: [{ at, week: 5, week_reset: w.now + 5 * DAY, session: 100, session_reset }] });
    const [claude] = await w.pool();
    expect(claude!.accounts.map((a) => a.usage?.session?.percent)).toEqual([100, undefined]);
    expect(poolRunway(claude!, w.now)).toMatchObject({ state: "unknown", with_room: 0, unread: 1, room_at: session_reset });
  });

  test("one account on two machines is one account, and a reservation on either holds", async () => {
    const w = await world();
    await w.device(w.ada, "mac", [{ name: "one", email: "one@x.com", usage: w.usage(80), login_expired_at: 5 }, { name: "two", email: "two@x.com", usage: w.usage(5) }]);
    await w.device(w.ada, "mini", [{ name: "one", email: "one@x.com", usage: w.usage(20, w.now - HOUR) }, { name: "two", email: "two@x.com", reserved_for: "reviews" }]);
    const [claude] = await w.pool();
    expect(claude!.accounts.map((a) => [a.label, a.state, a.usage?.weekly?.percent])).toEqual([["one@x.com", "usable", 80], ["two@x.com", "reserved", 5]]);
    expect(claude!.pace).toBeNull();
    expect(poolRunway(claude!, w.now).state).toBe("measuring");
  });

  test("nobody else's accounts are in it, and no sign-in reads nothing", async () => {
    const w = await world();
    await w.device(w.ada, "mac", [{ name: "one", email: "one@x.com", usage: w.usage(80) }]);
    expect(await w.pool(w.bob)).toEqual([]);
    expect(await w.t.query(api.usageHistory.pool, {})).toBeNull();
  });
});

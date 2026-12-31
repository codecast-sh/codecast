// One limit message counts for everyone. On 2026-12-28 jennifer's meter was 11
// hours old, so each machine in turn moved onto the account although sessions
// elsewhere had already been refused.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { pendingProposal } from "@codecast/shared/contracts";
import { convexTest } from "convex-test";
import { api, internal } from "./_generated/api";
import { repin } from "./lib/modelRoom";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);
const HOUR = 3600_000;
const backends: any[] = [];
afterEach(async () => {
  for (const t of backends.splice(0)) await t.finishInProgressScheduledFunctions();
});

async function world() {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const resetIn = (hours: number) => Math.ceil((now + hours * HOUR) / 60_000) * 60_000;
  const banner = (reset: number) => {
    const d = new Date(reset);
    return `You've hit your 5-hour limit · resets ${d.getUTCHours() % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, "0")}${d.getUTCHours() < 12 ? "am" : "pm"} (UTC)`;
  };
  const insert = (table: string, row: Record<string, unknown>) => t.run(async (ctx) => ctx.db.insert(table as any, row as any)) as Promise<any>;
  const person = (name: string) => insert("users", { name, email: `${name}@example.com` });
  const ada = await person("ada");
  const usage = (percent: number, fetched_at = now - 60_000) => ({ fetched_at, session: { percent, resets_at: resetIn(3) } });
  const old = { fetched_at: now - 11 * HOUR, session: { percent: 100, resets_at: now - 10 * HOUR } };
  const profile = (name: string, email: string, u: unknown = old, extra = {}) => ({ name, email, usage: u, ...extra });
  const device = (user_id: any, device_id: string, profiles: any[], accounts = {}, extra = {}) =>
    insert("devices", { user_id, device_id, last_seen: now, cc_accounts: { profiles, active_since: now - HOUR, ...accounts }, ...extra });
  const share = (user_id: any, email: string, holder_device_id: string, extra = {}) =>
    insert("account_shares", { user_id, provider: "claude", email, holder_device_id, shared_at: 1, ...extra });
  const as = (user: any) => t.withIdentity({ subject: `${user}|session` });
  /** A session on a machine whose transcript syncs a limit banner. */
  const refuse = async (device_id: string, at: number, content: string, user = ada, extra = {}) => {
    const id = await insert("conversations", {
      user_id: user, agent_type: "claude_code", session_id: crypto.randomUUID(), owner_device_id: device_id,
      started_at: 1, updated_at: 1, message_count: 0, status: "active", skip_title_generation: true, ...extra,
    });
    await as(user).mutation(api.messages.addMessages, { conversation_id: id, messages: [{ role: "assistant", content, timestamp: at }] } as any);
    return id;
  };
  const pass = (user = ada) => t.mutation(internal.accountSwitch.autoSwitchCheck, { user_id: user });
  const roster = async (user = ada) => (await as(user).query(api.accountSwitch.listAccountProfiles, {}))!.devices as any[];
  /** How full an account reads on a machine, as its owner's screens and the next pass see it. */
  const percent = async (device_id: string, name: string, user = ada) =>
    (await roster(user)).find((d) => d.device_id === device_id)?.profiles.find((p: any) => p.name === name)?.usage?.session?.percent;
  const rows = (table: string) => t.run(async (ctx) => ctx.db.query(table as any).collect()) as Promise<any[]>;
  const patch = (id: any, fields: any) => t.run(async (ctx) => ctx.db.patch(id, fields));
  return { t, as, now, ada, resetIn, banner, person, insert, usage, profile, device, share, refuse, pass, roster, percent, rows, patch };
}

/** The account signed in on a Mac, and a cloud host that draws it from the pool. */
async function pooled(host = {}) {
  const w = await world();
  const shareId = await w.share(w.ada, "j@x.com", "mac");
  const mac = await w.device(w.ada, "mac", [w.profile("j", "J@x.com")]);
  await w.device(w.ada, "host", [{ name: "pool-j", email: "j@x.com", pool_share_id: shareId }], { fleet_store: true, launch_profile: "pool-j" }, { is_remote: true, ...host });
  return { ...w, mac };
}

describe("a 5 hour refusal takes the account out everywhere", () => {
  test("with recovery off: on the machine that signed in to it and on those that draw it", async () => {
    const w = await pooled();
    const reset = w.resetIn(2);
    await w.refuse("host", w.now - 1000, w.banner(reset));
    expect(await w.pass()).toEqual({ acted: "off" });
    expect(await w.rows("account_limits")).toMatchObject([{ user_id: w.ada, email: "j@x.com", limit_until: reset, limit_seen_at: w.now - 1000 }]);
    const seen = (await w.roster()).map((d) => d.profiles[0].usage.session);
    expect(seen).toEqual([{ percent: 100, resets_at: reset }, { percent: 100, resets_at: reset }]);
    expect(await w.rows("daemon_commands")).toEqual([]);
  });

  test("a machine kept for its records tells the others and starts nothing", async () => {
    const w = await pooled({ reserved_for: "records, until the lead lifts it" });
    await w.refuse("host", w.now - 1000, w.banner(w.resetIn(2)));
    await w.pass();
    expect((await w.rows("account_limits")).map((r) => r.limit_until)).toEqual([w.resetIn(2)]);
    expect(await w.rows("daemon_commands")).toEqual([]);
    expect(await w.rows("pending_messages")).toEqual([]);
  });

  test("a login saved on two machines and shared with nobody is spent on both, and on nobody else's", async () => {
    const w = await world();
    await w.device(w.ada, "one", [w.profile("j", "j@x.com", w.usage(12, w.now - HOUR))], { active_email: "j@x.com" });
    await w.device(w.ada, "two", [w.profile("mine", "j@x.com", w.usage(12, w.now - HOUR))]);
    const bob = await w.person("bob");
    await w.device(bob, "bobs", [w.profile("j", "j@x.com", w.usage(12, w.now - HOUR))]);
    await w.refuse("one", w.now - 1000, w.banner(w.resetIn(3)));
    expect(await w.percent("two", "mine")).toBe(12);
    await w.pass();
    expect(await w.rows("account_shares")).toEqual([]);
    expect(await w.percent("one", "j")).toBe(100);
    expect(await w.percent("two", "mine")).toBe(100);
    expect(await w.percent("bobs", "j", bob)).toBe(12);
  });

  test("a pinned session names its own account, a pin the machine cannot place names nobody", async () => {
    const w = await world();
    const old = w.usage(15, w.now - HOUR);
    const accounts = () => [w.profile("a", "a@x.com", { ...old, session: { percent: 15, resets_at: w.now - 1000 } }), w.profile("j", "j@x.com", { ...old, session: { percent: 15, resets_at: w.now - 1000 } })];
    await w.device(w.ada, "one", accounts(), { active_email: "a@x.com" });
    await w.device(w.ada, "two", accounts());
    await w.refuse("one", w.now - 2000, w.banner(w.resetIn(2)), w.ada, { cc_account: "gone" });
    await w.pass();
    expect(await w.rows("account_limits")).toEqual([]);
    await w.refuse("one", w.now - 1000, w.banner(w.resetIn(3)), w.ada, { cc_account: "j" });
    await w.pass();
    expect((await w.rows("account_limits")).map((r) => r.email)).toEqual(["j@x.com"]);
    expect([await w.percent("two", "a"), await w.percent("two", "j")]).toEqual([15, 100]);
  });

  test("a session on the pool copy its machine runs marks the account; one pinned elsewhere since the refusal marks no wrong one", async () => {
    const w = await pooled();
    const moved = await w.refuse("host", w.now - 2000, w.banner(w.resetIn(3)));
    await w.patch(moved, repin((await w.t.run(async (ctx) => ctx.db.get(moved))) as any, "pool-j"));
    await w.pass();
    expect(await w.rows("account_limits")).toEqual([]);
    await w.refuse("host", w.now - 1000, w.banner(w.resetIn(2)), w.ada, { cc_account: "pool-j" });
    await w.pass();
    expect((await w.rows("account_limits")).map((r) => r.limit_until)).toEqual([w.resetIn(2)]);
    expect(await w.percent("mac", "j")).toBe(100);
  });

  test("the pool list and cast usage read it too, until a newer reading", async () => {
    const w = await pooled();
    await w.device(w.ada, "two", [w.profile("mine", "j@x.com")]);
    await w.device(w.ada, "three", [], { active_email: "j@x.com" });
    await w.refuse("host", w.now - 1000, w.banner(w.resetIn(2)));
    await w.pass();
    const usage = async (device_id: string) => (await w.as(w.ada).query(api.accountPool.poolMetersForDevice, { device_id }))!.map((r: any) => [r.name, r.usage?.session?.percent]);
    const listed = async () => (await w.as(w.ada).query(api.accountPool.listPool, {})).map((r: any) => r.usage?.session?.percent);
    expect([await usage("two"), await usage("three"), await usage("host")]).toEqual([[["mine", 100]], [["(active login)", 100]], [["pool-j", 100]]]);
    expect(await listed()).toEqual([100]);
    await w.patch(w.mac, { cc_accounts: { profiles: [w.profile("j", "j@x.com", w.usage(5, w.now))] } });
    expect(await listed()).toEqual([5]);
  });

  test("cast usage gets each account's machines, and an address only for a login saved there", async () => {
    const w = await pooled();
    await w.device(w.ada, "two", [w.profile("mine", "j@x.com"), w.profile("b", "b@x.com")], { active_email: "b@x.com" });
    const rows = async (device_id: string) => (await w.as(w.ada).query(api.accountPool.poolMetersForDevice, { device_id }))!.map((r: any) => [r.name, r.email, r.on_machines]);
    expect(await rows("two")).toEqual([["mine", "j@x.com", 1], ["b", "b@x.com", 0]]);
    expect(await rows("host")).toEqual([["pool-j", undefined, 0]]);
  });

  for (const order of [["one", "two"], ["two", "one"]]) {
    test(`two accounts refused until the same time are both marked, machine ${order[0]} read first`, async () => {
      const w = await world();
      const on: Record<string, string> = { one: "a@x.com", two: "b@x.com" };
      for (const id of order) await w.device(w.ada, id, [w.profile("a", "a@x.com"), w.profile("b", "b@x.com")], { active_email: on[id] });
      const marked = async () => (await w.rows("account_limits")).map((r) => [r.email, r.limit_seen_at]).sort();
      for (const id of order) await w.refuse(id, w.now - 5000, w.banner(w.resetIn(2)));
      await w.pass();
      expect(await marked()).toEqual([["a@x.com", w.now - 5000], ["b@x.com", w.now - 5000]]);
    });

    test(`the mark kept for machine ${order[0]}'s account does not take the next machine's refusal in a later pass`, async () => {
      const w = await world();
      const on: Record<string, string> = { one: "a@x.com", two: "b@x.com" };
      for (const id of order) await w.device(w.ada, id, [w.profile("a", "a@x.com"), w.profile("b", "b@x.com")], { active_email: on[id] });
      for (const [i, id] of order.entries()) {
        await w.refuse(id, w.now - 5000 + i, w.banner(w.resetIn(2)));
        await w.pass();
      }
      expect((await w.rows("account_limits")).map((r) => [r.email, r.limit_seen_at])).toEqual(order.map((id, i) => [on[id], w.now - 5000 + i]));
    });
  }

  test("a newer reading of the week alone does not reopen a refused account", async () => {
    const w = await pooled();
    await w.refuse("host", w.now - 5000, w.banner(w.resetIn(2)));
    await w.pass();
    await w.patch(w.mac, { cc_accounts: { profiles: [w.profile("j", "j@x.com", { fetched_at: w.now, weekly: { percent: 10, resets_at: w.now + 90 * HOUR } })] } });
    expect([await w.percent("mac", "j"), await w.percent("host", "pool-j")]).toEqual([100, 100]);
  });

  test("a machine that went offline before the pass still takes the account out for the others", async () => {
    const w = await world();
    const one = await w.device(w.ada, "one", [w.profile("j", "j@x.com", w.usage(10, w.now - HOUR))], { active_email: "j@x.com" });
    await w.device(w.ada, "two", [w.profile("j", "j@x.com", w.usage(10, w.now - HOUR))]);
    await w.refuse("one", w.now - 1000, w.banner(w.resetIn(3)));
    await w.patch(one, { last_seen: w.now - HOUR });
    await w.pass();
    expect(await w.percent("two", "j")).toBe(100);
  });

  test("a team share made during the limit reads it at once", async () => {
    const w = await world();
    const team = await w.insert("teams", { name: "Team", created_at: 1 });
    const bob = await w.person("bob");
    for (const user_id of [w.ada, bob]) await w.insert("team_memberships", { team_id: team, user_id, role: "member", joined_at: 1 });
    await w.device(w.ada, "adas", [w.profile("j", "j@x.com", w.usage(10, w.now - HOUR))], { active_email: "j@x.com" });
    await w.refuse("adas", w.now - 1000, w.banner(w.resetIn(3)));
    await w.pass();
    const shareId = await w.share(w.ada, "j@x.com", "adas", { team_id: team });
    await w.device(bob, "bobs", [{ name: "pool-j", email: "j@x.com", pool_share_id: shareId }]);
    expect(await w.percent("bobs", "pool-j", bob)).toBe(100);
  });

  test("a second refusal of the same reset outranks a meter read between the two, and a late older one changes nothing", async () => {
    const w = await pooled();
    const reset = w.resetIn(2);
    await w.refuse("host", w.now - 60_000, w.banner(reset));
    await w.pass();
    await w.patch(w.mac, { cc_accounts: { profiles: [w.profile("j", "J@x.com", { fetched_at: w.now - 30_000, session: { percent: 40, resets_at: reset } })] } });
    expect(await w.percent("host", "pool-j")).toBe(40);
    await w.refuse("host", w.now - 1000, w.banner(reset));
    await w.pass();
    expect(await w.percent("host", "pool-j")).toBe(100);
    await w.refuse("host", w.now - 90_000, w.banner(reset));
    await w.pass();
    expect((await w.rows("account_limits")).map((r) => r.limit_seen_at)).toEqual([w.now - 1000]);
  });

  test("a burst of weekly stops does not hide the one 5 hour refusal behind them", async () => {
    const w = await pooled();
    await w.refuse("host", w.now - 60_000, w.banner(w.resetIn(2)));
    for (let i = 1; i <= 6; i++) await w.refuse("host", w.now - 1000 * i, "You've hit your weekly limit · resets Dec 31, 5am (UTC)");
    await w.pass();
    expect(await w.rows("account_limits")).toMatchObject([{ limit_until: w.resetIn(2), limit_seen_at: w.now - 60_000 }]);
  });

  test("a machine that holds a teammate's login twice reads both copies as spent, and so does the teammate", async () => {
    const w = await world();
    const team = await w.insert("teams", { name: "Team", created_at: 1 });
    const bob = await w.person("bob");
    const members = [];
    for (const user_id of [w.ada, bob]) members.push(await w.insert("team_memberships", { team_id: team, user_id, role: "member", joined_at: 1 }));
    const shareId = await w.share(bob, "j@x.com", "bobs", { team_id: team });
    await w.device(bob, "bobs", [w.profile("j", "j@x.com")]);
    // Ada's own copy comes first and was read before the banner.
    await w.device(w.ada, "adas", [w.profile("j", "j@x.com", w.usage(10)), { name: "pool-j", email: "j@x.com", pool_share_id: shareId }], { active_email: "j@x.com" });
    await w.refuse("adas", w.now - 1000, w.banner(w.resetIn(3)));
    await w.pass();
    expect([await w.percent("adas", "j"), await w.percent("bobs", "j", bob)]).toEqual([100, 100]);
    expect((await w.roster())[0].profiles.map((p: any) => p.usage.session.percent)).toEqual([100, 100]);
  });
});

test("the card recommends the account the server did, when the keychain login is not the one in use", async () => {
  const w = await world();
  await w.device(w.ada, "mac", [
    w.profile("a", "a@x.com", w.usage(12)), w.profile("b", "b@x.com", w.usage(100)), w.profile("c", "c@x.com", w.usage(30)),
  ], { active_email: "a@x.com", fleet_store: true, launch_profile: "b" }, { cc_recovery_ask: true });
  await w.refuse("mac", w.now - 60_000, w.banner(w.resetIn(3)));
  await w.pass();
  const devices = await w.roster();
  expect(devices[0].auto_switch_state.last_decision).toMatchObject({ kind: "propose", target_email: "a@x.com" });
  expect(pendingProposal(devices, Date.now())?.target_email).toBe("a@x.com");
});

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { DAEMON_COMMAND_TTL_MS } from "@codecast/shared/contracts";
import { getFunctionName } from "convex/server";
import { convexTest } from "convex-test";
import { hashToken } from "./apiTokens";
import { api, internal } from "./_generated/api";
import { autoSwitchCheck, throttleContinueCheck } from "./accountSwitch";
import { makeFakeDb } from "./testDb";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { resumeRecovery } from "./lib/hostRecovery";
import { PASS_COVER_MARGIN_MS } from "./lib/recoveryPass";

// 2026-12-21: 29 sessions parked in a minute, each check fanned out to 15
// hosts, and the pile held every scheduled job 11 minutes behind.
const HOUR = 3_600_000;

async function world(hosts: number, parkedHosts: number[], hostState: Record<number, any> = {}) {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const user = await t.run(async (ctx) => {
    const user_id = await ctx.db.insert("users", { name: "Owner", email: "own@x.com" } as any);
    const device = (device_id: string, extra: any) => ctx.db.insert("devices", {
      user_id, device_id, label: device_id, platform: "linux", last_seen: now, created_at: now,
      cc_accounts: { fleet_store: true, active_email: "own@x.com", profiles: [{ name: "own", email: "own@x.com" }], reported_at: now }, ...extra,
    } as any);
    await device("mac", { cc_auto_switch: true });
    for (let i = 0; i < hosts; i++) await device(`host-${i}`, { is_remote: true, cc_auto_switch_state: hostState[i] });
    for (const i of parkedHosts) await ctx.db.insert("conversations", {
      user_id, agent_type: "claude_code", session_id: `s-${i}`, started_at: now, updated_at: now, message_count: 1, status: "active",
      owner_device_id: `host-${i}`, pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: now - 1_000,
    } as any);
    return user_id;
  });
  const check = (args: any = {}) => t.mutation(internal.accountSwitch.autoSwitchCheck, { user_id: user, ...args }) as Promise<any>;
  const hostChecks = () => t.run(async (ctx) =>
    (await ctx.db.system.query("_scheduled_functions").collect())
      .filter((j) => j.name.includes("autoSwitchCheck") && (j.args[0] as any).device_id)
      .map((j) => (j.args[0] as any).device_id as string).sort());
  return { t, now, user, check, hostChecks };
}

describe("a burst of parks", () => {
  test("checks only the hosts that hold a park or an incident to clear", async () => {
    const w = await world(6, [2], { 4: { exhausted_at: Date.now() - HOUR } });
    await w.check();
    expect(await w.hostChecks()).toEqual(["host-2", "host-4"]);
  });

  test("late checks that came due before a pass are covered by it", async () => {
    const w = await world(6, [2]);
    const due_at = w.now - HOUR;
    expect((await w.check({ due_at })).acted).not.toBe("covered");
    for (let i = 0; i < 28; i++) expect(await w.check({ due_at: due_at + i })).toEqual({ acted: "covered" });
    expect(await w.hostChecks()).toEqual(["host-2"]);
  });

  test("a check due after the pass, or booked for a set moment, still runs", async () => {
    const w = await world(1, []);
    await w.check({ due_at: w.now - HOUR });
    // Within the margin the booking write may not have been visible to the pass.
    expect((await w.check({ due_at: Date.now() - PASS_COVER_MARGIN_MS + 2_000 })).acted).not.toBe("covered");
    expect((await w.check()).acted).not.toBe("covered");
  });

  test("the person's pass does not cover a host's", async () => {
    const w = await world(1, [0]);
    const due_at = w.now - HOUR;
    await w.check({ due_at });
    expect((await w.check({ device_id: "host-0", due_at })).acted).not.toBe("covered");
    expect(await w.check({ device_id: "host-0", due_at })).toEqual({ acted: "covered" });
  });
});

// An automatic pass acts on at most 30 stopped sessions per machine. The late
// checks that used to find the rest are covered now, so the pass books the
// next one itself. This runs the loop to its end on a simulated clock: every
// booked job runs at its time, and what a pass sends lands before the next.
const START = Date.UTC(2026, 11, 21, 23, 39);
const MAC = "mac";

afterEach(() => setSystemTime());

function fleet(o: { parks: Record<string, number>; spent?: string[]; codexParks?: number; stuck?: number; healthy?: boolean; loseFirstCommand?: boolean; loseAll?: boolean; checks?: number; late?: (at: number) => number; laptops?: string[]; away?: Record<string, [number, number]> }) {
  let now = START;
  const usage = (percent: number) => ({
    fetched_at: now, session: { percent, resets_at: START + 3 * HOUR }, weekly: { percent, resets_at: START + 48 * HOUR },
  });
  const profile = (name: string, percent: number) => ({
    name, email: `${name}@x.com`, usage: usage(percent), setup_token: { stored_at: START, expires_at: START + 300 * 24 * HOUR },
  });
  const isLaptop = (id: string) => id === MAC || !!o.laptops?.includes(id);
  const devices = [...new Set([MAC, ...(o.laptops ?? []), ...Object.keys(o.parks)])].map((device_id) => ({
    _id: `devices_${device_id}`, user_id: "users_owner", device_id, last_seen: now, is_remote: !isLaptop(device_id),
    cc_auto_switch: isLaptop(device_id) ? true : undefined, cc_auto_switch_state: {} as any,
    cc_accounts: { fleet_store: true, active_email: "spent@x.com", launch_profile: "spent", profiles: [profile("spent", o.healthy ? 5 : 100), profile("open", o.spent?.includes(device_id) ? 100 : 5)] } as any,
    codex_accounts: { active_email: "cx@x.com", profiles: [{ name: "cx", email: "cx@x.com", usage: usage(1) }] } as any,
  }));
  // Machines listed first hold the newest parks, so the later ones fall past the cap.
  const conversations: any[] = [];
  const park = (device_id: string, agent_type: string) => {
    const at = START - 11 * 60_000 - conversations.length * 100;
    conversations.push({
      _id: `conversations_${conversations.length}`, user_id: "users_owner", session_id: `s-${conversations.length}`, agent_type, status: "active",
      owner_device_id: device_id, pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: at, updated_at: at,
    });
  };
  for (let i = 0; i < (o.codexParks ?? 0); i++) park(MAC, "codex");
  for (const [device_id, n] of Object.entries(o.parks)) for (let i = 0; i < n; i++) park(device_id, "claude_code");
  const tables: Record<string, any[]> = {
    users: [{ _id: "users_owner", name: "Owner" }], team_memberships: [], account_shares: [], notifications: [], messages: [],
    devices, conversations, daemon_commands: [], pending_messages: [], recovery_passes: [], job_probes: [],
  };
  const db = makeFakeDb(tables);
  const queue: Array<{ at: number; name: string; args: any }> = [];
  const booked: Array<{ at: number; args: any }> = [];
  const book = async (at: number, fn: any, args: any) => {
    const name = getFunctionName(fn);
    queue.push({ at, name, args });
    if (name === "accountSwitch:autoSwitchCheck") booked.push({ at, args });
  };
  const scheduler = { runAt: book, runAfter: (ms: number, fn: any, args: any) => book(now + ms, fn, args) };
  const ran: string[] = [];
  /** When each session was woken, in order. */
  const woken: Array<{ at: number; id: string }> = [];
  /** How often each session was sent a restart or a continue. */
  const sent: Record<string, number> = {};
  let commands = 0;
  const land = () => {
    const resumed: string[] = tables.pending_messages.filter((m) => !m.lost).map((m) => m.conversation_id);
    for (const cmd of tables.daemon_commands) {
      if (cmd.executed_at || cmd.lost) continue;
      const args = JSON.parse(cmd.args);
      if (args.conversation_ids?.length) commands++;
      if (o.loseAll || (o.loseFirstCommand && commands === 1)) {
        cmd.lost = true;
        continue;
      }
      cmd.executed_at = now;
      for (const id of args.conversation_ids ?? []) resumed.push(id);
      const accounts = devices.find((d) => d.device_id === cmd.target_device_id)!.cc_accounts;
      if (args.profile) Object.assign(accounts, { active_email: `${args.profile}@x.com`, launch_profile: args.profile, active_since: now });
    }
    tables.pending_messages.length = 0;
    for (const id of resumed) { sent[id] = (sent[id] ?? 0) + 1; woken.push({ at: now, id }); }
    // The newest sessions keep their original stop flag after delivery.
    for (const c of conversations.slice(o.stuck ?? 0)) if (resumed.includes(c._id)) Object.assign(c, { pending_api_error: false, pending_api_error_kind: undefined });
  };
  // Four checks that came due ten minutes ago and start together.
  for (let i = 0; i < (o.checks ?? 4); i++) queue.push({ at: START, name: "accountSwitch:autoSwitchCheck", args: { user_id: "users_owner", due_at: START - 10 * 60_000 + i } });
  // `away`: a machine's last beat and its next one, counted from the start. The next one is a job of its own.
  for (const [, until] of Object.values(o.away ?? {})) queue.push({ at: START + until, name: "beat", args: {} });
  const gone = new Set<string>();
  const run = async (hours = 2) => {
    while (queue.length) {
      queue.sort((a, b) => a.at - b.at);
      if (queue[0].at > START + hours * HOUR) break;
      const job = queue.shift()!;
      // `late`: every job starts that much after its time, and the probe says so (lib/optionalWork.jobLagMs).
      const lag = o.late?.(Math.max(now, job.at)) ?? 0;
      now = Math.max(now, job.at + lag);
      setSystemTime(new Date(now));
      if (o.late) tables.job_probes = [{ _id: "job_probes_1", job_id: "job", asked_at: now - lag, started_at: now }];
      // Heartbeats close missed commands once the daemon can no longer take them.
      for (const cmd of tables.daemon_commands) {
        if (cmd.lost && now - cmd.created_at >= DAEMON_COMMAND_TTL_MS) Object.assign(cmd, { executed_at: now, error: "expired_ttl" });
      }
      for (const d of devices) {
        const [from, until] = o.away?.[d.device_id] ?? [0, 0];
        if (now >= START + from && now < START + until) {
          d.last_seen = START + from;
          gone.add(d.device_id);
          continue;
        }
        // Between two jobs a machine beats every 30 s, so only one that was away has an older beat on its row.
        if (!gone.delete(d.device_id)) d.last_seen = Math.max(d.last_seen, now - 30_000);
        await resumeRecovery({ db, scheduler }, "users_owner" as any, d as any, now);
        d.last_seen = now;
        for (const p of [...d.cc_accounts.profiles, ...d.codex_accounts.profiles]) p.usage.fetched_at = now;
      }
      const fn: any = { "accountSwitch:autoSwitchCheck": autoSwitchCheck, "accountSwitch:throttleContinueCheck": throttleContinueCheck }[job.name];
      if (!fn) continue;
      const res = await fn._handler({ db, scheduler }, job.args);
      if (job.name === "accountSwitch:autoSwitchCheck") ran.push(`${job.args.device_id ?? "person"}:${res.acted}`);
      land();
    }
  };
  const stopped = (device_id?: string) => conversations.filter((c) => c.pending_api_error && (!device_id || c.owner_device_id === device_id)).length;
  /** Re-checks booked for a set moment, by machine ("person" is the laptop's own pass). */
  const followUps = () => booked.filter((b) => b.args.due_at === undefined).map((b) => b.args.device_id ?? "person").sort();
  const hostChecks = () => booked.filter((b) => b.args.due_at !== undefined).map((b) => b.args.device_id).sort();
  const wake = (hours: number) => queue.push({ at: START + hours * HOUR, name: "accountSwitch:autoSwitchCheck", args: { user_id: "users_owner" } });
  return { run, stopped, followUps, hostChecks, ran, booked, sent, queue, wake, conversations, devices, tables, commands: () => commands, woken };
}

describe("a burst past the cap of one pass", () => {
  test("60 sessions on one cloud host are all acted on, with one follow-up", async () => {
    const f = fleet({ parks: { host: 60 } });
    await f.run();
    expect(f.stopped()).toBe(0);
    expect(f.hostChecks()).toEqual(["host"]);
    expect(f.followUps()).toEqual(["host"]);
    // Just after the cooldown of the pass that left them.
    expect(f.booked.at(-1)!.at).toBe(START + 185_000);
  });

  test("60 sessions on the person's own machine are all acted on, with one follow-up", async () => {
    const f = fleet({ parks: { [MAC]: 60 } });
    await f.run();
    expect(f.stopped()).toBe(0);
    expect(f.hostChecks()).toEqual([]);
    expect(f.followUps()).toEqual(["person"]);
  });

  test("the loop goes on past the second pass until nobody is left", async () => {
    const f = fleet({ parks: { host: 100 } });
    await f.run();
    expect(f.stopped()).toBe(0);
    expect(f.ran.filter((r) => r === "host:switch" || r === "host:continue")).toHaveLength(4);
    // At most one booking per pass that ran.
    expect(f.followUps().length).toBeLessThan(f.ran.filter((r) => r.startsWith("host:")).length);
    expect(f.followUps().length).toBeLessThanOrEqual(15);
  });

  for (const machine of ["host", MAC]) for (const stuck of [29, 30]) {
    test(`${stuck} sessions that never clear on ${machine} hold up nobody and are not restarted in a loop`, async () => {
      const f = fleet({ parks: { [machine]: 60 }, stuck });
      await f.run(1);
      const before = { ...f.sent };
      f.wake(2); // A refreshed meter before the first reset.
      await f.run(24);
      expect(f.followUps()).toHaveLength(1);
      // The switch sends 30, then a probe and ten paced batches go to the other 29.
      expect(f.commands()).toBe(12);
      expect(Object.keys(f.sent)).toHaveLength(60);
      expect(f.stopped()).toBe(stuck);
      expect(Math.max(...Object.values(f.sent))).toBeLessThanOrEqual(2);
      expect(f.sent).toEqual(before);
      expect(f.queue).toHaveLength(0);
    });
  }

  test("a staged continue advances past stuck sessions even when the probe never clears", async () => {
    const f = fleet({ parks: { [MAC]: 60 }, stuck: 30, healthy: true });
    await f.run(2);
    expect(f.stopped()).toBe(30);
    expect(Object.keys(f.sent)).toHaveLength(60);
    expect(Math.max(...Object.values(f.sent))).toBeLessThanOrEqual(2);
    expect(f.queue).toHaveLength(0);
  });

  test("stuck Codex sessions leave room for both providers on the same machine", async () => {
    const f = fleet({ parks: { [MAC]: 35 }, codexParks: 60, stuck: 30 });
    await f.run();
    expect(f.stopped()).toBe(30);
    expect(Object.keys(f.sent)).toHaveLength(95);
    expect(Math.max(...Object.values(f.sent))).toBe(1);
    expect(f.queue).toHaveLength(0);
  });

  test("a fresh park on a recovered session gets another turn", async () => {
    const f = fleet({ parks: { host: 1 } });
    await f.run();
    expect(f.stopped()).toBe(0);
    Object.assign(f.conversations[0], { pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: START + HOUR });
    f.wake(2);
    await f.run(3);
    expect(f.sent.conversations_0).toBe(2);
    expect(f.stopped()).toBe(0);
  });

  test("parks spread over hosts past the cap all get their host's pass", async () => {
    const f = fleet({ parks: { h1: 40, h2: 12, h3: 12, h4: 12, [MAC]: 12 } });
    await f.run();
    expect(f.stopped()).toBe(0);
    expect(f.hostChecks()).toEqual(["h1", "h2", "h3", "h4"]);
    // Only the machine with more than one pass can hold books another.
    expect(f.followUps()).toEqual(["h1"]);
  });

  test("a host with no room neither holds up the person's machine nor is continued by it", async () => {
    const f = fleet({ parks: { host: 40, [MAC]: 40 }, spent: ["host"] });
    await f.run();
    expect(f.stopped(MAC)).toBe(0);
    expect(f.stopped("host")).toBe(40);
  });

  test("Claude sessions left waiting behind a Codex continue get a follow-up", async () => {
    const f = fleet({ parks: { [MAC]: 5 }, codexParks: 1 });
    await f.run();
    expect(f.stopped()).toBe(0);
    expect(f.followUps()).toEqual(["person"]);
  });

  test("with no account with room it books the reset and nothing sooner", async () => {
    const f = fleet({ parks: { host: 60 }, spent: ["host"] });
    await f.run();
    expect(f.stopped()).toBe(60);
    expect(f.followUps()).toEqual(["host"]);
    expect(f.booked.at(-1)!.at).toBeGreaterThan(START + 2 * HOUR);
  });
});

// ct-120879: every woken session books jobs of its own, so a reset that wakes a fleet at once makes everybody wait.
describe("100 sessions free at the same moment", () => {
  const MINUTE = 60_000;
  const spread = { [MAC]: 20, h1: 20, h2: 20, h3: 20, h4: 20 };
  /** The most sessions woken within any `ms`. */
  const peak = (woken: Array<{ at: number }>, ms: number) => Math.max(...woken.map((w) => woken.filter((o) => o.at >= w.at && o.at < w.at + ms).length));
  const minutes = (woken: Array<{ at: number }>) => (woken.at(-1)!.at - woken[0].at) / MINUTE;

  // Jobs a minute late hold up nobody much, and waking one by one would keep the last session waiting for hours.
  for (const lag of [0, 70_000]) test(`they wake three at a time, 20 s apart, across all machines, with jobs ${lag / 1000} s late`, async () => {
    const f = fleet({ parks: spread, healthy: true, late: () => lag });
    await f.run();
    expect(f.stopped()).toBe(0);
    expect(Object.values(f.sent)).toEqual(Array(100).fill(1));
    // One session goes first on each of the five machines, then three every 20 s.
    expect(peak(f.woken, 20_000)).toBeLessThanOrEqual(5 + 3);
    expect(peak(f.woken.slice(5), 20_000)).toBeLessThanOrEqual(3);
    expect(minutes(f.woken)).toBeGreaterThan(10);
    expect(minutes(f.woken)).toBeLessThan(20);
    expect(f.queue).toHaveLength(0);
  });

  test("while jobs start more than two minutes late, one wakes at a time, two minutes apart", async () => {
    const f = fleet({ parks: spread, healthy: true, late: () => 150_000 });
    await f.run(12);
    expect(f.stopped()).toBe(0);
    expect(peak(f.woken.slice(5), 119_000)).toBe(1);
  });

  test("the pace picks up again once jobs start in time", async () => {
    const f = fleet({ parks: spread, healthy: true, late: (at) => (at < START + 20 * MINUTE ? 150_000 : 0) });
    await f.run(12);
    expect(f.stopped()).toBe(0);
    const early = f.woken.slice(5).filter((w) => w.at < START + 20 * MINUTE);
    expect(early.length).toBeLessThanOrEqual(10);
    // At the slow pace the 80 left would take two hours.
    expect(f.woken.at(-1)!.at).toBeLessThan(START + 45 * MINUTE);
  });

  test("those a person waits for wake first, on every machine, and workers last", async () => {
    const f = fleet({ parks: spread, healthy: true, late: () => 150_000 });
    const waited = new Set<string>(), workers = new Set<string>();
    // The last two parks of each machine are the oldest, the ones a pass would otherwise reach last.
    for (const device of Object.keys(spread)) {
      const rows = f.conversations.filter((c) => c.owner_device_id === device);
      for (const c of rows.slice(-2)) { c.last_turn_origin = "person"; waited.add(c._id); }
      for (const c of rows.slice(2, 7)) { c.unattended = true; workers.add(c._id); }
    }
    await f.run(12);
    expect(f.stopped()).toBe(0);
    const order = f.woken.slice(5).map((w) => w.id);
    expect(new Set(order.slice(0, waited.size))).toEqual(waited);
    for (const device of Object.keys(spread)) {
      const mine = order.filter((id) => f.conversations.find((c) => c._id === id)!.owner_device_id === device);
      expect(mine.slice(-5).every((id) => workers.has(id))).toBe(true);
    }
  });

  // The line leaves these out on purpose (reserveWake): this is what that costs with a fleet of them.
  for (const [lag, most] of [[0, 60], [150_000, 20]]) test(`sessions people wait for go out one group per machine at a time, with jobs ${lag / 1000} s late`, async () => {
    const hosts = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`h${i}`, 5]));
    const f = fleet({ parks: hosts, healthy: true, late: () => lag });
    for (const c of f.conversations) c.last_turn_origin = "person";
    await f.run(12);
    expect(f.stopped()).toBe(0);
    expect(peak(f.woken.slice(20), 20_000)).toBe(most);
  });

  test("a host that is refused again stops its own release and nobody else's", async () => {
    const f = fleet({ parks: { [MAC]: 10, h1: 10 }, healthy: true });
    await f.run(0.001);
    const host = f.devices.find((d) => d.device_id === "h1")!;
    const probe = host.cc_auto_switch_state.limit_probe;
    expect(probe).toBeDefined();
    Object.assign(f.conversations.find((c) => c._id === probe.conversation_id), {
      pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: probe.at + 1_000, updated_at: probe.at + 1_000,
    });
    for (const p of host.cc_accounts.profiles) p.usage.session = { percent: 100, resets_at: START + 3 * HOUR };
    await f.run(1);
    expect(f.stopped("h1")).toBe(10);
    expect(f.stopped(MAC)).toBe(0);
  });
});

describe("a machine that goes offline during its release", () => {
  const MINUTE = 60_000;
  // It counts as offline two minutes after its last beat: from the first minute of the release to the fourth.
  const away: [number, number] = [-MINUTE, 4 * MINUTE];

  // 40 is more than one pass takes, so the check for the last ten also comes due while the machine is away.
  for (const machine of ["h1", MAC]) for (const sessions of [20, 40]) test(`${machine} with ${sessions} sessions goes on when it is back`, async () => {
    const f = fleet({ parks: { [machine]: sessions }, healthy: true, away: { [machine]: away } });
    await f.run(0.06);
    expect(f.stopped()).toBeGreaterThan(0);
    await f.run(24);
    expect(f.stopped()).toBe(0);
    expect(Object.values(f.sent)).toEqual(Array(sessions).fill(1));
    expect(f.queue).toHaveLength(0);
  });

  test("the other machines go on without it", async () => {
    const f = fleet({ parks: { h1: 20, h2: 20 }, healthy: true, away: { h1: [-MINUTE, 60 * MINUTE] } });
    await f.run(0.9);
    expect(f.stopped("h2")).toBe(0);
    expect(f.stopped("h1")).toBeGreaterThan(0);
    await f.run(24);
    expect(f.stopped()).toBe(0);
  });

  test("while jobs start late too", async () => {
    const f = fleet({ parks: { h1: 20 }, healthy: true, late: () => 150_000, away: { h1: [10 * MINUTE, 30 * MINUTE] } });
    await f.run(24);
    expect(f.stopped()).toBe(0);
    expect(Object.values(f.sent)).toEqual(Array(20).fill(1));
  });

  test("a second laptop that stays online does not lose the first one's release", async () => {
    // It starts the release, then the other one is the fresher of the two at every tick.
    const f = fleet({ parks: { [MAC]: 30 }, laptops: ["mac-2"], healthy: true, away: { [MAC]: [1_000, 5 * MINUTE] } });
    await f.run(0.08);
    expect(f.devices[0].cc_auto_switch_state.limit_probe).toBeDefined();
    expect(f.stopped()).toBeGreaterThan(0);
    await f.run(24);
    expect(f.stopped()).toBe(0);
    expect(Object.values(f.sent)).toEqual(Array(30).fill(1));
  });

  test("its first beat books the tick, and the next beat books none", async () => {
    const now = Date.now();
    const w = await world(1, [0], { 0: { limit_probe: { conversation_id: "gone", at: now - HOUR, kind: "limit", bucket: 1 } } });
    const token = "resume-test-token";
    await w.t.run(async (ctx) => {
      await ctx.db.insert("api_tokens", { user_id: w.user, token_hash: await hashToken(token), name: "cli", created_at: now, last_used_at: now });
      for (const d of await ctx.db.query("devices").collect()) if (d.is_remote) await ctx.db.patch(d._id, { last_seen: now - HOUR });
    });
    const ticks = () => w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect())
      .filter((j) => j.name.includes("throttleContinueCheck")).map((j) => j.args[0]));
    for (let i = 0; i < 2; i++) {
      await w.t.mutation(api.users.daemonHeartbeat, { api_token: token, version: "1.1.376", platform: "linux", pid: 1, device_id: "host-0", is_remote_device: true });
      expect(await ticks()).toEqual([{ user_id: w.user, device_id: "host-0" }]);
    }
  });
});

describe("later recovery evidence", () => {
  test("a heartbeat closes a missed restart and the next check replaces it once", async () => {
    setSystemTime(new Date(START));
    const w = await world(1, [0]);
    const token = "recovery-test-token";
    const check = () => w.check({ device_id: "host-0" });
    const commands = () => w.t.run((ctx) => ctx.db.query("daemon_commands").collect());
    const refresh = () => w.t.run(async (ctx) => {
      for (const d of await ctx.db.query("devices").collect()) {
        const usage = { fetched_at: Date.now(), session: { percent: 5, resets_at: START + 3 * HOUR } };
        await ctx.db.patch(d._id, { last_seen: Date.now(), cc_accounts: {
          ...d.cc_accounts!, profiles: [{ ...d.cc_accounts!.profiles[0], usage }],
        } });
      }
    });
    await w.t.run(async (ctx) => {
      await ctx.db.insert("api_tokens", { user_id: w.user, token_hash: await hashToken(token), name: "cli", created_at: START, last_used_at: START });
      const c = (await ctx.db.query("conversations").first())!;
      await ctx.db.patch(c._id, { pending_api_error_at: START - HOUR });
    });
    await refresh();
    await check();
    expect(await commands()).toHaveLength(1);
    for (const minutes of [30, 60]) {
      setSystemTime(new Date(START + minutes * 60_000));
      await refresh();
      await w.t.mutation(api.users.daemonHeartbeat, { api_token: token, version: "1.1.376", platform: "linux", pid: 1, device_id: MAC });
      expect((await commands()).at(-1)?.error).toBe("expired_ttl");
      await check();
      expect(await commands()).toHaveLength(2);
    }
  });

  for (const account of ["active", "alternate"]) test(`a model week resets on the ${account} account after a pass sent nothing`, async () => {
    const f = fleet({ parks: { host: 40 }, healthy: true, checks: 1 });
    for (const c of f.conversations.slice(0, 30)) {
      f.tables.messages.push({ conversation_id: c._id, role: "assistant", content: "You've hit your Fable limit · resets Nov 24 at 2am (America/Los_Angeles). /model to switch models.", timestamp: c.updated_at });
    }
    const profiles = f.devices[1].cc_accounts.profiles;
    for (const p of profiles) p.usage.weekly_scoped = { label: "Fable", percent: 100, resets_at: START + 8 * HOUR };
    const window = profiles[account === "active" ? 0 : 1].usage.weekly_scoped;
    window.resets_at = START + HOUR;
    await f.run(0.5);
    expect(f.sent.conversations_0).toBeUndefined();
    window.percent = 1;
    window.resets_at = START + 7 * 24 * HOUR;
    f.wake(2);
    await f.run(2.5);
    expect(f.conversations.slice(0, 30).filter((c) => f.sent[c._id])).toHaveLength(30);
  });

  test("a pending continue that disappears before delivery leaves its park eligible", async () => {
    const f = fleet({ parks: { [MAC]: 40 }, healthy: true, checks: 1 });
    f.devices[0].cc_accounts.fleet_store = false;
    f.devices[0].cc_accounts.launch_profile = undefined;
    f.tables.pending_messages.push({ conversation_id: "conversations_0", content: "continue", status: "pending", lost: true });
    await f.run(0.5);
    expect(f.sent.conversations_0).toBeUndefined();
    f.wake(1);
    await f.run(2);
    expect(f.sent.conversations_0).toBe(1);
  });

  test("a switch skips an offline owner on a reserved laptop and retries when the owner returns", async () => {
    const f = fleet({ parks: { [MAC]: 40 }, checks: 1 });
    Object.assign(f.devices[0], { reserved_for: "personal" });
    f.conversations[0].owner_device_id = "offline";
    await f.run(0.5);
    expect(f.sent.conversations_0).toBeUndefined();
    f.devices.push({ ...f.devices[0], _id: "devices_offline", device_id: "offline", is_remote: true, cc_accounts: { fleet_store: false, profiles: [] } });
    f.wake(1);
    await f.run(2);
    expect(f.sent.conversations_0).toBe(1);
    expect(f.queue).toHaveLength(0);
  });

  test("a different active account can resume a park after an earlier continue", async () => {
    const f = fleet({ parks: { host: 1 }, healthy: true, stuck: 1, checks: 1 });
    await f.run(0.5);
    Object.assign(f.devices[1].cc_accounts, { launch_profile: "open", active_email: "open@x.com", active_since: START + HOUR });
    f.wake(1.5);
    await f.run(2);
    expect(f.commands()).toBe(2);
  });

  for (const machine of [MAC, "host"]) {
    test(`an expired restart on ${machine} retries at the next check before reset`, async () => {
      const f = fleet({ parks: { [machine]: 1 }, healthy: true, loseFirstCommand: true, checks: 1 });
      await f.run(0.25);
      expect(f.stopped()).toBe(1);
      f.wake(0.5);
      await f.run(0.5);
      expect(f.commands()).toBe(2);
      expect(f.stopped()).toBe(0);
      expect(f.queue).toHaveLength(0);
    });

    test(`repeated expiry on ${machine} gets just one retry before reset`, async () => {
      const f = fleet({ parks: { [machine]: 1 }, healthy: true, loseAll: true, checks: 1 });
      for (const hour of [0.5, 1, 2]) f.wake(hour);
      await f.run(2);
      expect(f.commands()).toBe(2);
      expect(f.queue).toHaveLength(0);
    });
  }

  for (const ask of [true, false]) test(`expired logins in ${ask ? "ask" : "resume"} mode leave no follow-ups`, async () => {
    const f = fleet({ parks: { [MAC]: 40 }, healthy: true });
    Object.assign(f.devices[0], { cc_auto_switch: false, cc_recovery_ask: ask, cc_auto_continue: true });
    f.devices[0].cc_accounts.profiles[0].login_expired_at = START - HOUR;
    for (const c of f.conversations) c.pending_api_error_kind = "auth";
    await f.run(24);
    expect(f.commands()).toBe(0);
    expect(f.ran).toHaveLength(4);
    expect(f.followUps()).toHaveLength(0);
  });

  // A continue cannot run on a dead login, so the limit parks beside it wait for a switch too.
  for (const ask of [true, false]) test(`limit parks beside expired logins get no continue in ${ask ? "ask" : "resume"} mode`, async () => {
    const f = fleet({ parks: { [MAC]: 40 }, healthy: true });
    Object.assign(f.devices[0], { cc_auto_switch: false, cc_recovery_ask: ask, cc_auto_continue: true });
    f.devices[0].cc_accounts.profiles[0].login_expired_at = START - HOUR;
    for (const c of f.conversations.slice(0, 30)) c.pending_api_error_kind = "auth";
    await f.run(2);
    expect(f.commands()).toBe(0);
    expect(f.stopped()).toBe(40);
    expect(f.devices[0].cc_auto_switch_state?.last_decision?.kind === "propose").toBe(ask);
  });

  test("a lost restart can retry after the recorded reset even with a fresh window on the meter", async () => {
    const f = fleet({ parks: { host: 1 }, healthy: true, loseFirstCommand: true, checks: 1 });
    await f.run();
    expect(f.stopped()).toBe(1);
    expect(f.commands()).toBe(1);
    f.devices[1].cc_accounts.profiles[0].usage.session.resets_at = START + 8 * HOUR;
    f.wake(4);
    await f.run(5);
    expect(f.commands()).toBe(2);
    expect(f.stopped()).toBe(0);
  });

  test("a continue on a login that later runs out can switch to another login", async () => {
    const f = fleet({ parks: { host: 1 }, healthy: true, stuck: 1, checks: 1 });
    await f.run(0.5);
    expect(f.commands()).toBe(1);
    const accounts = f.devices[1].cc_accounts;
    accounts.profiles[0].usage.session.percent = 100;
    f.wake(1);
    await f.run(2);
    expect(accounts.active_email).toBe("open@x.com");
    expect(f.commands()).toBe(2);
  });
});

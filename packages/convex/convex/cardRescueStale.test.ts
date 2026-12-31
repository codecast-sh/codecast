// Two rules of the stuck card sweep (cardRescue.ts): a card nobody touched for days is checked by its asker first, and a
// reader the server starts goes to a machine whose Claude account has room (lib/readerMachine.ts).
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { NO_ROOM_MS, STALE_ASKER_MS, STALE_LAST_MS, STALE_MS } from "./cardRescue";
import { api, claude, DEAD, endWorlds, HOUR, type Opts, TOKEN, world } from "./cardRescue.testkit";
import { PRIVATE_LOCK } from "./privacy";

setDefaultTimeout(60_000);
afterEach(endWorlds);

const OLD = () => Date.now() - STALE_MS - 7 * 24 * HOUR;
const old = (opts: Opts = {}) => world({ reader: DEAD, ...opts, card: { created_at: OLD(), updated_at: OLD(), ...opts.card } });
/** Dates the question back, as if it had been asked `ms` earlier. */
const askedEarlier = async (w: any, ms: number) => {
  const r = (await w.get(w.card)).read_rescue;
  await w.patch(w.card, { read_rescue: { ...r, stale: { ...r.stale, at: r.stale.at - ms } } });
};
/** Its person has it now, marked as not passed, and no reader was started for it. */
const shownUnread = async (w: any, before: unknown, why: string) => {
  const card = await w.get(w.card);
  expect([card.status, card.unpassed?.why]).toEqual(["pending", why]);
  expect(card.readers).toEqual(before);
};
const seats = async (w: any) => (await w.get(w.card)).readers;
const revised: Array<[string, string]> = [["cold", "revise"], ["record", "revise"]];

test("an old card asks its asker whether it is still needed: once, with no reader started and no holder told", async () => {
  for (const checks of [undefined, revised]) {
    const w = await old({ role: true, checks });
    const holder = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.ana, team_id: w.team, agent_type: "claude_code", session_id: "s-hold", short_id: "jx7hold", started_at: 1, updated_at: Date.now(), message_count: 1, status: "active", active_task_id: w.task } as any));
    const before = await seats(w);
    expect(await w.step()).toBe("stale");
    for (let n = 0; n < 3; n++) expect(await w.step()).toBe("wait");
    const lines = await w.sentTo(w.asker);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("has not moved for 10 days");
    expect(lines[0]).toContain("cast decide cancel sd-1");
    expect(lines[0]).toContain("cast decide check sd-1");
    expect(await w.sentTo(holder)).toHaveLength(0);
    expect(await seats(w)).toEqual(before);
    expect((await w.get(w.card)).status).toBe("checking");
  }
});

test("a card three days old or younger goes on as before", async () => {
  const at = Date.now() - STALE_MS + HOUR;
  const w = await world({ reader: DEAD, card: { created_at: at, updated_at: at } });
  expect(await w.step()).toBe("start");
});

test("an old card its asker edited is a new one", async () => {
  const w = await old();
  await w.step();
  expect((await w.t.mutation(api.sessionDecisions.edit, { api_token: TOKEN, decision_id: "sd-1", session_id: "s-ask0", question: "Ship it now?" })).error).toBeUndefined();
  expect((await w.get(w.card)).read_rescue).toBeUndefined();
  expect(await w.step()).not.toBe("stale");
});

test("an old card whose asker is gone asks the role, as a task; closed with the card unchanged, its readers start", async () => {
  const w = await old({ role: true, asker: DEAD });
  expect(await w.step()).toBe("stale");
  const task = (await w.all("tasks")).find((t) => t.labels?.includes("stuck-card"));
  expect(task.title).toContain("still needed");
  expect(task.description).toContain("--session jx7ask0");
  expect(await w.step()).toBe("wait");
  await w.patch(task._id, { status: "done" });
  expect(await w.step()).toBe("start");
});

test("an asker still there that does nothing for a day hands the question to the role", async () => {
  const w = await old({ role: true });
  await w.step();
  await askedEarlier(w, STALE_ASKER_MS);
  expect(await w.step()).toBe("stale");
  expect((await w.get(w.card)).read_rescue.stale.to).toBe("role");
});

test("with neither asker nor role an old card is listed once on its task, quoted only where all may read it", async () => {
  for (const [lock, quoted] of [[{}, true], [PRIVATE_LOCK, false]] as const) {
    const w = await old({ asker: { ...DEAD, team_visibility: "full", ...lock } });
    await w.t.run(async (ctx: any) => { for (const m of await ctx.db.query("team_memberships").collect()) await ctx.db.patch(m._id, { visibility: "full" }); });
    expect(await w.step()).toBe("stale");
    expect(await w.step()).toBe("wait");
    const said = (await w.all("task_comments")).map((c) => String(c.text));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("sd-1");
    expect(said[0].includes("Ship change 1?")).toBe(quoted);
  }
});

test("a listed card nobody answers for goes to its person after a day, with no new readers", async () => {
  for (const [checks, why] of [[undefined, "unread"], [revised, "refused"]] as const) {
    const w = await old({ asker: DEAD, checks: checks as any });
    const before = await seats(w);
    expect(await w.step()).toBe("stale");
    await askedEarlier(w, STALE_LAST_MS - HOUR);
    expect(await w.step()).toBe("wait");
    await askedEarlier(w, HOUR);
    expect(await w.step()).toBe("show");
    await shownUnread(w, before, why);
  }
});

test("with no asker, role or task an old card goes to its person at once", async () => {
  for (const [checks, why] of [[undefined, "unread"], [revised, "refused"]] as const) {
    const w = await old({ asker: DEAD, checks: checks as any, card: { task_id: undefined } });
    const before = await seats(w);
    expect(await w.step()).toBe("show");
    await shownUnread(w, before, why);
  }
});

test("a role that drops its task keeps the card from its person, for good, with nothing withdrawn", async () => {
  // Asked whether an old card is still needed, and asked to fix a newer one its readers refused.
  for (const stale of [true, false]) {
    const w = stale ? await old({ role: true, asker: DEAD, paused: true }) : await world({ role: true, asker: DEAD, reader: DEAD, checks: revised, paused: true });
    expect(await w.step()).toBe(stale ? "stale" : "tell");
    // The run wakes a stopped asker, so it is asked first.
    await (stale ? askedEarlier(w, STALE_ASKER_MS) : w.later(3 * HOUR));
    expect(await w.step()).toBe(stale ? "stale" : "tell");
    const task = (await w.all("tasks")).find((t) => t.labels?.includes("stuck-card"));
    expect(task.description).toContain("set this task to dropped");
    expect(task.description).toContain("withdrawing the card can end that run");
    const before = await w.get(w.card);
    await w.patch(task._id, { status: "dropped" });
    const past = (r: any) => r && { ...r, at: r.at - 30 * 24 * HOUR };
    await w.patch(w.card, { read_rescue: { ...before.read_rescue, stale: past(before.read_rescue.stale), told: past(before.read_rescue.told) } });
    expect((await w.sweep(true))[0].step).toBe("wait: its role says it is no longer needed");
    expect(await w.step()).toBe("wait");
    const after = await w.get(w.card);
    expect([after.status, after.unpassed, after.readers]).toEqual(["checking", undefined, before.readers]);
    expect((await w.get(after.workflow_run_id)).status).toBe("paused");
    // Taken back, the card goes on.
    await w.patch(task._id, { status: "open" });
    expect(await w.step()).toBe("show");
  }
});

test("only a card a run waits on carries the warning", async () => {
  for (const paused of [true, false]) {
    const w = await old({ paused });
    await w.step();
    expect((await w.sentTo(w.asker))[0].includes("can end that run")).toBe(paused);
  }
});

test("a role that leaves its task open for a day does not hold the card", async () => {
  const w = await old({ role: true, asker: DEAD });
  const before = await seats(w);
  expect(await w.step()).toBe("stale");
  await askedEarlier(w, STALE_LAST_MS);
  expect(await w.step()).toBe("show");
  await shownUnread(w, before, "unread");
});

test("a question that could not be filed holds nothing: the next pass shows the card", async () => {
  const w = await old({ role: true, asker: DEAD });
  const before = await seats(w);
  // A team its account has left takes no task from it.
  await w.t.run(async (ctx: any) => { for (const m of await ctx.db.query("team_memberships").collect()) await ctx.db.delete(m._id); });
  expect(await w.step()).toBe("stale");
  expect((await w.all("tasks")).some((t) => t.labels?.includes("stuck-card"))).toBe(false);
  expect((await w.get(w.card)).read_rescue.stale.at).toBe(0);
  expect(await w.step()).toBe("show");
  await shownUnread(w, before, "unread");
});

test("a reader still at work on an old card is left alone", async () => {
  const w = await old({ reader: {} });
  expect(await w.step()).toBe("wait");
  expect(await w.sentTo(w.asker)).toHaveLength(0);
});

// ── A machine with room ──────────────────────────────────────────────────────

const ROOT = "/repo";
/** Machines beside the test kit's laptop, which `laptop` changes. */
async function fleet(laptop: Record<string, unknown>, others: Array<Record<string, unknown>> = [], asker: Record<string, unknown> = {}, checks?: Array<[string, string]>) {
  const w = await world({ reader: DEAD, checks, asker: { project_path: ROOT, owner_device_id: "laptop", ...asker } });
  await w.t.run(async (ctx: any) => {
    const own = await ctx.db.query("devices").first();
    await ctx.db.patch(own._id, laptop);
    for (const d of others) await ctx.db.insert("devices", { user_id: w.ana, last_seen: own.last_seen, local_project_roots: [ROOT], ...d } as any);
  });
  const machines = async () => [...new Set((await Promise.all((await seats(w)).map((r: any) => w.get(r.conversation_id)))).map((c: any) => c.owner_device_id))];
  return { ...w, machines };
}

test("readers start on the asker's machine while its account has room, however much another has", async () => {
  const w = await fleet({ cc_accounts: claude(80) }, [{ device_id: "b", cc_accounts: claude(0) }]);
  expect(await w.step()).toBe("start");
  expect(await w.machines()).toEqual(["laptop"]);
});

test("with its account spent they start where the most room is, never on a reserved, signed out, offline or foreign machine", async () => {
  const w = await fleet({ cc_accounts: claude(100) }, [
    { device_id: "b", cc_accounts: claude(60) },
    { device_id: "c", cc_accounts: claude(20) },
    { device_id: "held", cc_accounts: claude(0), reserved_for: "records" },
    { device_id: "out", cc_accounts: { profiles: [] } },
    { device_id: "off", cc_accounts: claude(0), last_seen: 1 },
    { device_id: "elsewhere", cc_accounts: claude(0), local_project_roots: ["/other"] },
    { device_id: "silent" },
  ]);
  expect(await w.step()).toBe("start");
  expect(await w.machines()).toEqual(["c"]);
});

test("a refused login has no room; one that reports no reading is the last choice", async () => {
  const refused = claude(5);
  const w = await fleet({ cc_accounts: { ...refused, profiles: [{ ...refused.profiles[0], login_expired_at: 1 }] } }, [{ device_id: "silent" }]);
  expect(await w.step()).toBe("start");
  expect(await w.machines()).toEqual(["silent"]);
});

test("with no room anywhere the card waits, uses no try, and starts once an account has room", async () => {
  const w = await fleet({ cc_accounts: claude(99) });
  const before = await w.get(w.card);
  expect(await w.step()).toBe("wait");
  expect((await w.sweep(true))[0].step).toContain("has room");
  expect(await w.get(w.card)).toEqual(before);
  await w.t.run(async (ctx: any) => ctx.db.patch((await ctx.db.query("devices").first())._id, { cc_accounts: claude(3) }));
  expect(await w.step()).toBe("start");
});

test("a machine with the same repository under another home takes them, after one with the folder itself", async () => {
  const [mac, host] = ["/Users/ana/src/app", "/home/ana/src/app"];
  const asker = { project_path: `${mac}/.codecast/worktrees/x`, git_remote_url: "git@example.test:acme/app.git" };
  const off = { last_seen: 1 };
  const other = { device_id: "other", cc_accounts: claude(0), local_project_roots: ["/home/ana/src/apple", "/home/ana"] };
  const moved = { device_id: "host", cc_accounts: claude(5), local_project_roots: [host] };
  const w = await fleet(off, [other, moved], asker);
  expect(await w.step()).toBe("start");
  expect(await w.machines()).toEqual(["host"]);
  const same = await fleet(off, [moved, { device_id: "mac2", cc_accounts: claude(70), local_project_roots: [mac] }], asker);
  expect(await same.step()).toBe("start");
  expect(await same.machines()).toEqual(["mac2"]);
  // With no repository recorded its daemon could not find the checkout.
  const unnamed = await fleet(off, [moved], { ...asker, git_remote_url: undefined });
  expect(await unnamed.step()).toBe("wait");
});

test("on a managed cloud host they start with its own path, though no laptop is there to prepare it", async () => {
  const [mac, host] = ["/Users/ana/src/app", "/home/ana/src/app"];
  const cloud = { device_id: "host", platform: "linux", is_remote: true, cloud_host: { provider: "aws", state: "running", updated_at: Date.now() }, cc_accounts: claude(5), local_project_roots: [host] };
  // The laptop is away, or there with its account spent.
  for (const laptop of [{ last_seen: 1 }, { cc_accounts: claude(100) }]) {
    for (const rest of ["", "/.codecast/worktrees/x"]) {
      const w = await fleet({ ...laptop, platform: "darwin", local_project_roots: [mac] }, [cloud], { project_path: mac + rest, git_root: mac + rest, git_remote_url: "git@example.test:acme/app.git" });
      expect(await w.step()).toBe("start");
      expect(await w.machines()).toEqual(["host"]);
      for (const r of await seats(w)) {
        const c = await w.get(r.conversation_id);
        expect([c.project_path, c.git_root, c.cloud_placement]).toEqual([host + rest, host + rest, undefined]);
      }
      const sent = (await w.all("daemon_commands")).map((c) => [c.command, c.target_device_id]);
      expect(sent.filter(([c]) => c === "start_session")).toEqual([["start_session", "host"], ["start_session", "host"]]);
      expect(sent.some(([c]) => c === "cloud_spawn")).toBe(false);
    }
  }
});

test("a card that finds no room for a day goes on without new readers", async () => {
  for (const [checks, next] of [[undefined, "show"], [[["cold", "revise"]], "tell"]] as const) {
    const w = await fleet({ cc_accounts: claude(99) }, [], {}, checks as any);
    const before = await seats(w);
    await w.sweep();
    const since = (await w.get(w.card)).read_rescue.no_room_since;
    expect(since).toBeGreaterThan(0);
    await w.sweep();
    expect((await w.get(w.card)).read_rescue.no_room_since).toBe(since);
    expect(await w.step()).toBe("wait");
    await w.patch(w.card, { read_rescue: { starts: 0, no_room_since: since - NO_ROOM_MS } });
    expect(await w.step()).toBe(next);
    expect(await seats(w)).toEqual(before);
    if (next === "show") expect((await w.get(w.card)).unpassed.why).toBe("unread");
  }
});

test("room that comes back within the day starts them and ends the wait", async () => {
  const w = await fleet({ cc_accounts: claude(99) });
  await w.sweep();
  expect((await w.get(w.card)).read_rescue.no_room_since).toBeGreaterThan(0);
  await w.t.run(async (ctx: any) => ctx.db.patch((await ctx.db.query("devices").first())._id, { cc_accounts: claude(3) }));
  expect(await w.step()).toBe("start");
  expect((await w.get(w.card)).read_rescue.no_room_since).toBeUndefined();
});

// A target whose live commit codecast has no record of on main (2026-12-31): main is read back from GitHub, each commit
// goes where git has it, and the automatic deploys go on. GitHub is a stub that lists a made-up main.
import { afterEach, beforeEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { gitOrder, placeBetween, slicesOf } from "./lib/mainHistory";
import { CANNOT_MS, PAST_MS, PUSH_GRACE_MS, READ_EVERY_MS } from "./mainReadback";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);
const REPO = "acme/app";
const sha = (n: number) => n.toString(16).padStart(40, "0");
const at = (time: string) => Date.parse(`2026-12-31T${time}Z`);
const MIN = 60_000;

type Main = Array<{ n: number; time: string; parents?: number[] }>;
let worlds: Array<ReturnType<typeof convexTest>> = [];
const realFetch = globalThis.fetch;
let calls: string[] = [];
beforeEach(() => { calls = []; setSystemTime(at("08:00:00")); });
afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const t of worlds.splice(0)) await t.run(async (ctx) => {
    for (const job of await ctx.db.system.query("_scheduled_functions").collect()) if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
  });
  setSystemTime();
});

/** GitHub with this main, oldest first; `down` answers nothing. */
function github(main: Main, o: { down?: boolean; extra?: number } = {}) {
  const commit = (c: Main[number], i: number) => ({ sha: sha(c.n), parents: (c.parents ?? (i ? [main[i - 1]!.n] : [])).map((p) => ({ sha: sha(p) })), author: { login: "ana" }, commit: { message: `change ${c.n}`, author: { name: "Ana", email: "ana@example.com" }, committer: { date: `2026-12-31T${c.time}Z` } } });
  const newestFirst = main.map(commit).reverse();
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input));
    calls.push(`${url.pathname}${url.search}`);
    if (o.down) return new Response("{}", { status: 502 });
    if (url.pathname === `/repos/${REPO}`) return Response.json({ default_branch: "trunk" });
    if (url.pathname === `/repos/${REPO}/commits`) {
      const page = Number(url.searchParams.get("page"));
      const from = newestFirst.findIndex((c) => c.sha === url.searchParams.get("sha"));
      return Response.json(newestFirst.slice(Math.max(0, from)).slice((page - 1) * 100, page * 100));
    }
    return Response.json({ files: [{ filename: "src/a.ts" }] });
  }) as any;
}

async function world() {
  const t = convexTest(schema, allModules);
  worlds.push(t);
  const { team, user } = await t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "acme" });
    const user = await ctx.db.insert("users", { name: "Ana", email: "ana@example.com" });
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1, visibility: "full" });
    await ctx.db.insert("devices", { user_id: user, device_id: "ana-mac", label: "Ana's Mac", platform: "darwin", last_seen: Date.now() });
    await ctx.db.insert("github_app_installations", { team_id: team, installation_id: 7, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all", installed_by_user_id: user });
    await ctx.db.insert("github_installation_tokens", { installation_id: 7, token: "t", expires_at: Date.now() + 86_400_000, created_at: 1 });
    await ctx.db.insert("deploy_targets", { workspace: `team:${team}`, team_id: team, repository: REPO, name: "production", command: "./deploy.sh $sha", runs: "here", live: { kind: "marker" }, policy: "auto", paths: ["src/**"], device_id: "ana-mac", root: "/repo", publisher_user_id: user, published_at: 1, updated_at: 1 });
    return { team: team as Id<"teams">, user: user as Id<"users"> };
  });
  const record = (n: number, main_at: number, more: Record<string, unknown> = {}) => t.run((ctx: any) => ctx.db.insert("commits", { sha: sha(n), message: `change ${n}`, author_name: "Ana", author_email: "", timestamp: 1, files_changed: 1, insertions: 1, deletions: 0, repository: REPO, team_id: team, branch: "trunk", files: [{ filename: "src/a.ts", status: "modified", additions: 0, deletions: 0, changes: 0 }], main_at, ...more }));
  const live = (n: number | string, time: string, more: Record<string, unknown> = {}) => t.run((ctx: any) => ctx.db.insert("deploys", { short_id: `dp-${n}`, workspace: `team:${team}`, team_id: team, target: "production", status: "live", trigger: "outside", started_by: { kind: "source", name: "x" }, source: "x", event_ids: [], repository: REPO, sha: typeof n === "string" ? n : sha(n), carries: [], live_at: at(time), created_at: at(time), updated_at: at(time), ...more }));
  const green = (n: number) => t.run((ctx: any) => ctx.db.insert("commit_ci", { workspace: `team:${team}`, team_id: team, repository: REPO, sha: sha(n), name: "CI", kind: "workflow", path: ".github/workflows/ci.yml", status: "completed", conclusion: "success", started_at: Date.now(), updated_at: Date.now() }));
  const all = (table: any) => t.run((ctx) => ctx.db.query(table).collect()) as Promise<any[]>;
  return {
    t, team, record, live, green, all,
    check: () => t.mutation(internal.deployTargets.autoDeployTargets, { repository: REPO }),
    read: (n: number) => t.action(internal.mainReadback.read, { repository: REPO, sha: sha(n) }),
    /** Reads of main asked for and not begun. */
    asked: async () => (await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter((j) => j.state.kind === "pending" && /mainReadback(\.\w+)?:read$/.test(j.name)).length,
    order: async () => (await all("commits")).filter((c) => c.main_at != null).sort((a, b) => a.main_at - b.main_at).map((c) => parseInt(c.sha, 16)),
    held: async () => (await all("deploy_targets"))[0].auto_held?.why as string | undefined,
  };
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const clock = (minutes: number) => new Date(at("00:00:00") + minutes * MIN).toISOString().slice(11, 19);

// Main before the lost push was stamped at 04:45, when it was pushed. The 88 lost commits were committed from 04:32 on.
const lost88: Main = [...range(1, 5).map((n) => ({ n, time: clock(4 * 60 + 10 + n) })), ...range(6, 93).map((n) => ({ n, time: clock(4 * 60 + 32 + (n - 6) * 0.97) }))];
async function lostPush() {
  const w = await world();
  for (const n of range(1, 5)) await w.record(n, at("04:45:00") + n);
  await w.live(93, "07:28:00");
  return w;
}

test("88 lost commits dated before the main they were pushed onto go after it, and the deploys go on by themselves", async () => {
  const w = await lostPush();
  github(lost88);
  expect(await w.check()).toEqual([{ target: "production", why: expect.stringContaining("is not on main as codecast knows it") }]);
  expect(await w.held()).toContain("main is being read back from GitHub");
  expect(await w.read(93)).toEqual({ filled: 88 });
  expect(await w.order()).toEqual(range(1, 93));
  expect((await w.all("commits")).every((c) => c.main_at < Date.now())).toBe(true);
  // Nothing waits, and the note is gone.
  expect(await w.held()).toBeUndefined();
  // The next push goes out.
  await w.record(94, at("08:05:00"));
  await w.green(94);
  setSystemTime(at("08:06:00"));
  await w.check();
  const sent = (await w.all("deploys")).find((d) => d.status !== "live");
  expect(sent).toMatchObject({ sha: sha(94), previous_sha: sha(93) });
  expect(sent.commits.map((c: any) => c.sha)).toEqual([sha(94)]);
});

test("a hole under a later deploy is filled too, and holds nothing back", async () => {
  const w = await lostPush();
  // A later push was recorded and went live, so the queue is known; the 88 are still on no deploy.
  for (const n of [94, 95]) { await w.record(n, at("07:50:00") + n); await w.green(n); }
  await w.live(94, "07:55:00", { previous_sha: sha(93) });
  github([...lost88, { n: 94, time: "07:49:00" }, { n: 95, time: "07:49:30" }]);
  expect(await w.check()).toEqual([{ target: "production", deploy: expect.any(String) }]);
  expect(await w.asked()).toBe(1);
  expect(await w.read(93)).toEqual({ filled: 88 });
  expect(await w.order()).toEqual(range(1, 95));
  // Filled: nothing more is asked.
  setSystemTime(at("08:00:00") + READ_EVERY_MS + 1);
  const before = await w.asked();
  await w.check();
  expect(await w.asked()).toBe(before);
});

test("a past deploy GitHub does not list is passed over for the next one, and one of last week is left alone", async () => {
  const w = await lostPush();
  await w.record(94, at("07:50:00"));
  await w.live("feedface0", "07:40:00");
  await w.live(94, "07:55:00");
  github([...lost88, { n: 94, time: "07:49:00" }]);
  await w.check();
  expect((await w.all("main_readbacks")).map((r) => r.sha)).toEqual(["feedface0"]);
  expect((await w.t.action(internal.mainReadback.read, { repository: REPO, sha: "feedface0" })).cannot).toContain("does not list it");
  setSystemTime(at("08:00:00") + READ_EVERY_MS + 1);
  await w.check();
  expect((await w.all("main_readbacks")).map((r) => r.sha)).toEqual(["feedface0", sha(93)]);
  const before = await w.asked();
  setSystemTime(at("08:00:00") + PAST_MS);
  await w.check();
  expect(await w.asked()).toBe(before);
});

test("a push recorded after the lost one stays after it", async () => {
  for (const next of [at("07:50:00"), at("04:45:00") + 50, at("04:45:00") + 6]) {
    const w = await lostPush();
    await w.record(94, next);
    github([...lost88, { n: 94, time: "07:49:00" }]);
    expect(await w.read(93)).toEqual({ filled: 88 });
    expect(await w.order()).toEqual(range(1, 94));
    expect(new Set((await w.all("commits")).map((c) => c.main_at)).size).toBe(94);
  }
});

test("reading twice moves nothing", async () => {
  const w = await lostPush();
  github(lost88);
  await w.read(93);
  const before = (await w.all("commits")).map((c) => [c.sha, c.main_at]);
  expect(await w.read(93)).toEqual({ filled: 0 });
  expect((await w.all("commits")).map((c) => [c.sha, c.main_at])).toEqual(before);
});

test("two holes are both filled; what is older than the first commit on record is left out", async () => {
  const w = await world();
  const main: Main = range(1, 150).map((n) => ({ n, time: clock(n) }));
  await w.record(60, at("03:00:00"));
  await w.record(90, at("05:00:00"));
  await w.live(120, "07:00:00");
  github(main);
  expect(await w.read(120)).toEqual({ filled: 29 + 60 });
  expect(await w.order()).toEqual(range(60, 150));
});

test("one read a repository every ten minutes, and one that found nothing on main stands for hours", async () => {
  const w = await lostPush();
  github(lost88.slice(0, 40));
  await w.check(); await w.check();
  expect(await w.asked()).toBe(1);
  expect(await w.read(93)).toMatchObject({ filled: 0, cannot: expect.stringContaining("GitHub does not list it among main's last 40 commits") });
  expect(await w.order()).toEqual(range(1, 5));
  expect(await w.held()).toContain("GitHub does not list it");
  setSystemTime(Date.now() + READ_EVERY_MS + MIN);
  await w.check();
  expect(await w.asked()).toBe(1);
  setSystemTime(Date.now() + CANNOT_MS);
  await w.check();
  expect(await w.asked()).toBe(2);
});

test("GitHub away: the note says so, nothing is stamped, and it is tried again", async () => {
  const w = await lostPush();
  github(lost88, { down: true });
  await w.check();
  expect(await w.read(93)).toMatchObject({ filled: 0, error: "GitHub did not answer" });
  expect(await w.held()).toContain("failed (GitHub did not answer), it is tried again");
  expect(await w.order()).toEqual(range(1, 5));
  setSystemTime(Date.now() + READ_EVERY_MS + MIN);
  await w.check();
  expect(await w.asked()).toBe(2);
});

test("a repository no installation of the team reads is asked about once", async () => {
  const w = await lostPush();
  await w.t.run(async (ctx) => { for (const i of await ctx.db.query("github_app_installations").collect()) await ctx.db.delete(i._id); });
  github(lost88);
  await w.check();
  expect(await w.read(93)).toMatchObject({ cannot: "no GitHub installation of the team reads this repository" });
  expect(calls).toEqual([]);
});

test("a target of a workspace GitHub does not route the repository to reads nothing back, and says so", async () => {
  const w = await lostPush();
  await w.t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "Other", created_at: 1, invite_code: "other" });
    const [target] = await ctx.db.query("deploy_targets").collect();
    await ctx.db.patch(target._id, { workspace: `team:${team}`, team_id: team });
    for (const d of await ctx.db.query("deploys").collect()) await ctx.db.patch(d._id, { workspace: `team:${team}`, team_id: team });
  });
  github(lost88);
  await w.check();
  expect(await w.held()).toContain("no GitHub installation of the team reads this repository");
  expect([await w.asked(), await w.all("main_readbacks"), calls]).toEqual([0, [], []]);
});

test("a commit already on record keeps its files when main is read back around it", async () => {
  const w = await lostPush();
  await w.record(50, 0, { main_at: undefined, message: "as pushed", from_github: true, files: [{ filename: "src/kept.ts", status: "modified", additions: 3, deletions: 1, changes: 4, patch: "+kept" }] });
  github(lost88);
  await w.check();
  await w.read(93);
  const row = (await w.all("commits")).find((c) => c.sha === sha(50));
  expect(row.files[0]).toMatchObject({ filename: "src/kept.ts", patch: "+kept" });
  expect(await w.order()).toEqual(range(1, 93));
});

test("only the default branch GitHub names is read", async () => {
  const w = await lostPush();
  github(lost88);
  await w.read(93);
  const lists = calls.filter((c) => c.includes("/commits?"));
  expect(lists.length).toBe(1);
  expect(lists[0]).toContain("sha=trunk");
});

test("a push recorded in part sends nothing while it comes in, is read back when it does not, and holds nothing when it cannot be", async () => {
  const w = await world();
  await w.record(1, at("07:00:00"));
  await w.live(1, "07:01:00");
  for (const n of [2, 3]) await w.record(n, at("07:59:00") + n, { main_push: sha(5) });
  await w.green(5);
  expect((await w.check())[0]!.why).toContain("its commits are still coming in");
  setSystemTime(at("08:00:00") + PUSH_GRACE_MS);
  github([{ n: 1, time: "06:59:00" }, { n: 2, time: "07:10:00" }, { n: 3, time: "07:11:00" }, { n: 4, time: "07:12:00" }, { n: 5, time: "07:13:00" }]);
  expect((await w.check())[0]!.why).toContain("main is being read back");
  await w.read(5);
  expect(await w.order()).toEqual([1, 2, 3, 4, 5]);
  expect((await w.all("deploys")).find((d) => d.status !== "live")).toMatchObject({ sha: sha(5) });

  const gone = await world();
  await gone.record(1, at("07:00:00"));
  await gone.live(1, "07:01:00");
  await gone.record(2, at("07:30:00"), { main_push: sha(5) });
  await gone.green(2);
  github([{ n: 1, time: "06:59:00" }, { n: 2, time: "07:10:00" }]);
  await gone.check();
  await gone.read(5);
  expect((await gone.all("deploys")).find((d) => d.status !== "live")).toMatchObject({ sha: sha(2) });
});

test("git's order: a commit after its parents whatever its date, and what a merge brought before the merge", () => {
  const c = (id: string, ...parents: string[]) => ({ sha: id, parents: parents.map((sha) => ({ sha })) });
  // As GitHub lists them by date: the merge m brought x and y, and y is dated before main's own b.
  expect(gitOrder([c("d", "m"), c("m", "b", "y"), c("x", "a"), c("b", "a"), c("y", "x"), c("a", "0")]).map((r) => r.sha)).toEqual(["a", "b", "x", "y", "m", "d"]);
  // Cut between a commit and its parent: the older part goes first.
  expect(gitOrder([c("d", "c"), c("b", "a"), c("a")]).map((r) => r.sha)).toEqual(["a", "b", "d"]);
});

test("a commit read back always lands between its neighbours, however little room there is", () => {
  for (const [last, next, n] of [[100, 200, 5], [100, 103, 88], [100, 101, 300], [0, undefined, 4], [100, 90, 3]] as const) for (const time of [1, 150, 10_000]) {
    let at: number = last;
    const out = Array.from({ length: n }, (_, i) => (at = placeBetween(at, next, n - 1 - i, time)));
    expect(out.every((v, i) => v > (i ? out[i - 1]! : last) && (next === undefined || next <= last || v < next))).toBe(true);
  }
  expect(slicesOf([..."abcdefg"].map((sha) => ({ sha })), new Set(["f"]), 3).map((s) => [s.commits.map((c) => c.sha).join(""), s.prev, s.next, s.left])).toEqual([["abc", undefined, "f", 2], ["def", "c", undefined, 1], ["g", "f", undefined, 0]]);
});

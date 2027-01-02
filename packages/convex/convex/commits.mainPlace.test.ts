// What waits on a target when the commit it runs is filed under another team, or none: a place in main's order may be
// borrowed, the commits never, and a queue nobody can tell says so. Synthetic data only.

import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import { autoDeployTargetsCore } from "./deployTargets";
import { QUEUE_UNKNOWN, mainCommitsAfter } from "./deployTargetsState";
import { SHA_ROWS } from "./lib/commitRows";

const REPO = "acme/app";
const MIN = 60_000;
const NOW = Date.now();
const sha = (n: number) => String(n).padStart(2, "0").repeat(20);
const LIVE = sha(1);
/** A place GitHub's push gave: the two marks stampMainOrder writes together. */
const pushed = (at: number, s = LIVE) => ({ main_at: at, main_push: s });
const PLACE = NOW - 100 * MIN;

async function world(routed: "mine" | "theirs" | null) {
  const t = convexTest(schema, allModules);
  const insert = (table: string, row: Record<string, any>) => t.run((ctx) => (ctx.db as any).insert(table, row)) as Promise<any>;
  const person = async (name: string) => {
    const user = await insert("users", { name, email: `${name}@home.test` });
    const team = await insert("teams", { name: `${name} team`, created_at: 1, invite_code: name });
    await insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 1 });
    return { user, team, ws: `team:${team}` };
  };
  const mine = await person("mine");
  await insert("devices", { user_id: mine.user, device_id: "d1", label: "mac", platform: "darwin", last_seen: NOW });
  const theirs = await person("theirs");
  const route = routed && { mine, theirs }[routed];
  if (route) await insert("github_app_installations", { team_id: route.team, installation_id: 1, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all", installed_by_user_id: route.user, created_at: 1, updated_at: 1 });
  const commit = (n: number, team: any, over: Record<string, any> = {}) => insert("commits", {
    sha: sha(n), message: `secret ${team === theirs.team ? "theirs" : "ours"} ${n}`, author_name: "Ana", author_email: "a@x", timestamp: NOW - 90 * MIN, files_changed: 1, insertions: 1, deletions: 0,
    files: [{ filename: "api/a.ts", status: "modified", additions: 1, deletions: 0, changes: 1 }], repository: REPO, branch: "main", ...(team ? { team_id: team } : {}), ...over,
  });
  /** A target of my team, live at commit 1 since 95 minutes ago. */
  const target = async (over: Record<string, any> = {}, who = mine) => {
    const id = await insert("deploy_targets", { workspace: who.ws, team_id: who.team, repository: REPO, name: "production", runs: "here", command: "./deploy.sh --sha $sha", device_id: "d1", root: "/repo", live: { kind: "marker" }, policy: "auto", paths: ["api/**"], publisher_user_id: who.user, published_at: 1, updated_at: 1, ...over });
    await insert("deploys", { short_id: `dp-${who === mine ? 1 : 2}`, workspace: who.ws, team_id: who.team, target: "production", status: "live", trigger: "outside", source: "m", event_ids: [], carries: [], repository: REPO, sha: LIVE, created_at: NOW - 96 * MIN, live_at: NOW - 95 * MIN, updated_at: NOW - 95 * MIN });
    return id;
  };
  const passed = (n: number, who = mine) => insert("commit_ci", { workspace: who.ws, team_id: who.team, repository: REPO, sha: sha(n), name: "CI", kind: "workflow", path: ".github/workflows/ci.yml", status: "completed", conclusion: "success", started_at: NOW - 80 * MIN, updated_at: NOW - 80 * MIN });
  const pass = () => t.run((ctx) => autoDeployTargetsCore(ctx));
  const view = async (who = mine): Promise<any> => (await t.withIdentity({ subject: `${who.user}|session` } as any).query(api.deployTargets.view, { team_id: who.team })).targets[0];
  const queue = async (who = mine) => { const q = (await view(who)).queue; return [q.known, q.groups.flatMap((g: any) => g.commits.map((c: any) => c.sha))]; };
  const all = (table: string) => t.run((ctx) => (ctx.db as any).query(table).collect()) as Promise<any[]>;
  const judge = () => t.action(internal.deployBehind.check, {});
  return { t, mine, theirs, insert, commit, target, passed, pass, view, queue, all, judge };
}
const held = (why: string) => `the live commit ${LIVE.slice(0, 7)} is not on main as codecast knows it: ${why}`;
const READ_BACK = held("main is being read back from GitHub");
const NOT_OURS = held("no GitHub installation of the team reads this repository");

/** The unknown queue, from every side it is read. */
async function saysUnknown(w: Awaited<ReturnType<typeof world>>, why = READ_BACK, who = w.mine) {
  expect(await w.queue(who)).toEqual([false, []]);
  expect(await w.pass()).toEqual([{ target: "production", why }]);
  expect((await w.view(who)).auto_held.why).toBe(why);
  // Main is read back for the team GitHub routes the repository to, and for nobody else.
  expect(await w.all("main_readbacks")).toHaveLength(why === READ_BACK ? 1 : 0);
  await w.t.run(async (ctx) => { for (const job of await ctx.db.system.query("_scheduled_functions").collect()) if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id); });
}

describe("the live commit is another team's row", () => {
  test("same team: the queue counts from its own row, whatever other rows say", async () => {
    const w = await world("mine");
    await w.commit(1, w.mine.team, pushed(PLACE));
    await w.commit(1, w.theirs.team, pushed(PLACE + 50 * MIN));
    await w.commit(2, w.mine.team, pushed(PLACE + 10 * MIN, sha(2)));
    await w.target();
    expect(await w.queue()).toEqual([true, [sha(2)]]);
  });

  test("routing moved to my team: my own commits after the live one wait and go out, and none of theirs", async () => {
    const w = await world("mine");
    await w.commit(1, w.theirs.team, pushed(PLACE));
    await w.commit(2, w.theirs.team, pushed(PLACE + 10 * MIN, sha(2)));
    await w.commit(3, w.mine.team, pushed(PLACE + 15 * MIN, sha(3)));
    await w.passed(3);
    await w.target();
    expect(await w.queue()).toEqual([true, [sha(3)]]);
    expect(await w.pass()).toEqual([{ target: "production", deploy: expect.any(String) }]);
    const [sent] = (await w.all("deploys")).filter((d) => d.status === "requested");
    expect([sent.sha, sent.commits.map((c: any) => c.sha)]).toEqual([sha(3), [sha(3)]]);
    expect(JSON.stringify([await w.all("deploys"), await w.all("deploy_targets"), await w.view()])).not.toContain("theirs");
  });

  test("routing moved, and my team has no commit after the live one: unknown, never nothing waiting", async () => {
    const w = await world("mine");
    await w.commit(1, w.theirs.team, pushed(PLACE));
    await w.commit(2, w.theirs.team, pushed(PLACE + 10 * MIN, sha(2)));
    await w.target();
    await saysUnknown(w);
    expect((await w.t.run((ctx) => mainCommitsAfter(ctx, w.mine.ws, REPO, LIVE, null, NOW))).known).toBe(false);
  });

  test("routing moved, and none of my team's own commits waits: unknown while theirs may, for the queue, the pass and a standing alert", async () => {
    const behind = { sha: sha(2), passed_at: 1, running: LIVE, told_at: 1 };
    const docs = { files: [{ filename: "docs/a.md", status: "modified", additions: 1, deletions: 0, changes: 1 }] };
    const bump = { message: "chore(api): bump version to 1.2.3", files: [{ filename: "api/package.json", status: "modified", additions: 1, deletions: 1, changes: 2 }] };
    for (const [own, alone] of [[docs, true], [bump, true], [{}, false]] as const) {
      const w = await world("mine");
      await w.commit(1, w.theirs.team, pushed(PLACE));
      await w.commit(2, w.theirs.team, pushed(PLACE + 10 * MIN, sha(2)));
      await w.commit(3, w.mine.team, { ...pushed(PLACE + 15 * MIN, sha(3)), ...own });
      const id = await w.target({ paths: ["api/**"], behind });
      if (own === bump) await w.t.run(async (ctx) => { for (const d of await (ctx.db as any).query("deploys").collect()) await ctx.db.patch(d._id, { version: "1.2.3" } as any); });
      const row = () => w.t.run((ctx) => (ctx.db as any).get(id)) as Promise<any>;
      if (alone) await saysUnknown(w);
      else expect(await w.queue()).toEqual([true, [sha(3)]]);
      await w.judge();
      expect((await row()).behind).toEqual(behind);
      expect(await w.all("external_events")).toEqual([]);
    }
  });

  test("the repository is routed to another team: the same words as when nobody has it", async () => {
    for (const known of [true, false]) {
      const w = await world(known ? "theirs" : null);
      if (known) await w.commit(1, w.theirs.team, pushed(PLACE));
      await w.commit(2, w.mine.team, pushed(PLACE + 10 * MIN, sha(2)));
      await w.target();
      await saysUnknown(w, NOT_OURS);
    }
  });

  test("an old row of no team: placed when a push placed it, unknown without that mark", async () => {
    for (const marked of [true, false]) {
      const w = await world("mine");
      await w.commit(1, null, marked ? pushed(PLACE) : { main_at: PLACE });
      await w.commit(2, w.mine.team, pushed(PLACE + 10 * MIN, sha(2)));
      await w.target();
      if (marked) expect(await w.queue()).toEqual([true, [sha(2)]]);
      else await saysUnknown(w);
    }
  });

  test("a stranger who publishes a target on the name learns nothing", async () => {
    const w = await world("mine");
    await w.commit(1, w.mine.team, pushed(PLACE));
    await w.commit(2, w.mine.team, pushed(PLACE + 10 * MIN, sha(2)));
    await w.target({}, w.theirs);
    await saysUnknown(w, NOT_OURS, w.theirs);
    expect(JSON.stringify(await w.view(w.theirs))).not.toContain("secret");
  });

  test("a personal workspace borrows no place", async () => {
    const w = await world("mine");
    await w.commit(1, null, pushed(PLACE));
    await w.commit(2, w.mine.team, pushed(PLACE + 10 * MIN, sha(2)));
    await w.target({ team_id: undefined }, { ...w.mine, ws: `user:${w.mine.user}` });
    const v: any = await w.t.withIdentity({ subject: `${w.mine.user}|session` } as any).query(api.deployTargets.view, { workspace: `user:${w.mine.user}` });
    expect(v.targets[0].queue.known).toBe(false);
  });
});

describe("a place that is not to be believed", () => {
  test("one a checkout reported stays out, even once GitHub's word is on the row's content and pusher", async () => {
    const w = await world("mine");
    await w.commit(1, w.theirs.team, { main_at: PLACE, from_github: true, pushed_by: "ana" });
    await w.commit(2, w.mine.team, pushed(PLACE + 10 * MIN, sha(2)));
    await w.target();
    await saysUnknown(w);
  });

  test("one later than the deploy went live, a minute allowed", async () => {
    for (const [late, known] of [[MIN, true], [2 * MIN, false]] as const) {
      const w = await world("mine");
      await w.commit(1, w.theirs.team, pushed(NOW - 95 * MIN + late));
      await w.commit(2, w.mine.team, pushed(NOW - 90 * MIN, sha(2)));
      await w.target();
      if (known) expect(await w.queue()).toEqual([true, [sha(2)]]);
      else await saysUnknown(w);
    }
  });

  test("two that disagree, in either order", async () => {
    for (const places of [[PLACE, PLACE + MIN], [PLACE + MIN, PLACE]]) {
      const w = await world("mine");
      await w.commit(1, w.theirs.team, pushed(places[0]));
      await w.commit(1, null, pushed(places[1]));
      await w.commit(2, w.mine.team, pushed(PLACE + 10 * MIN, sha(2)));
      await w.target();
      await saysUnknown(w);
    }
  });

  test("one of another repository that holds the same commit, such as a fork", async () => {
    const w = await world("mine");
    await w.commit(1, w.theirs.team, { ...pushed(PLACE), repository: "acme/fork" });
    await w.commit(2, w.mine.team, pushed(PLACE + 10 * MIN, sha(2)));
    await w.target();
    await saysUnknown(w);
  });

  test("one among more rows than are read, though those read agree", async () => {
    const w = await world("mine");
    for (let i = 0; i <= SHA_ROWS; i++) await w.commit(1, w.theirs.team, pushed(PLACE));
    await w.commit(2, w.mine.team, pushed(PLACE + 10 * MIN, sha(2)));
    await w.target();
    await saysUnknown(w);
  });

  test("a stranger's ordered row under the routed repository never waits, and is never main's head", async () => {
    const w = await world("mine");
    await w.commit(1, w.mine.team, pushed(PLACE));
    await w.commit(2, w.mine.team, pushed(PLACE + 10 * MIN, sha(2)));
    await w.commit(9, w.theirs.team, { main_at: NOW - MIN });
    await w.target();
    expect(await w.queue()).toEqual([true, [sha(2)]]);
    expect((await w.view()).queue.head_sha).toBe(sha(2));
  });
});

describe("a target the automatic pass does not send", () => {
  const PUSH = { runs: "push", policy: "press", command: undefined, device_id: undefined, root: undefined };
  test("keeps the reason from the check for targets behind main, and drops it once its queue is known", async () => {
    const w = await world("theirs");
    await w.commit(2, w.mine.team, pushed(PLACE + 10 * MIN, sha(2)));
    const id = await w.target(PUSH);
    const row = () => w.t.run((ctx) => (ctx.db as any).get(id)) as Promise<any>;
    await w.judge();
    expect((await row()).auto_held.why).toBe(QUEUE_UNKNOWN);
    await w.commit(1, w.mine.team, pushed(PLACE));
    await w.judge();
    expect((await row()).auto_held).toBeUndefined();
  });

  test("says it is late without quoting the reason that just ended", async () => {
    const w = await world("mine");
    await w.commit(1, w.mine.team, pushed(PLACE));
    await w.commit(2, w.mine.team, pushed(PLACE + 10 * MIN, sha(2)));
    await w.passed(2);
    await w.target({ ...PUSH, deadline: 60 * MIN, auto_held: { why: QUEUE_UNKNOWN, at: 1 } });
    await w.judge();
    const told = (await w.all("notifications")).filter((n) => n.type === "deploy_behind");
    expect(told).toHaveLength(1);
    expect(told[0].message).toContain("is behind main");
    expect(told[0].message).not.toContain(QUEUE_UNKNOWN);
  });

  test("keeps an alert it had: not knowing is not catching up", async () => {
    const w = await world("theirs");
    const behind = { sha: sha(2), passed_at: 1, running: LIVE, told_at: 1 };
    const id = await w.target({ ...PUSH, behind });
    await w.judge();
    expect(((await w.t.run((ctx) => (ctx.db as any).get(id))) as any).behind).toEqual(behind);
    expect(await w.all("external_events")).toEqual([]);
  });
});

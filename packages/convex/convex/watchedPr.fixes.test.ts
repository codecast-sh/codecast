// The second round on watched pull requests: what a machine's gh comes to after looks that prove it signed in, a problem
// that is said again or goes stale, a check that fails again on a new commit, a cancelled trigger, and the takeover's gap.
import { afterEach, describe, expect, test, setSystemTime } from "bun:test";
import { api, internal } from "./_generated/api";
import { LIMITS } from "./lib/watchedPrReport";
import { patchTask } from "./lib/agentTaskRows";
import { LOOK_REFRESH_MS, LOOK_STALE_MS } from "@codecast/shared/contracts/watchedPr";
import { REPO, note, read, world } from "./watchedPr.testkit";

afterEach(() => setSystemTime());

type W = Awaited<ReturnType<typeof world>>;
const gh = async (w: W, name: "laptop" | "desktop" = "laptop") => (await w.device("ada", name)).gh_watch;
const rowOf = async (w: W, n: number) => (await w.rows()).find((r: any) => r.number === n);
const say = (w: W, n: number, what: Record<string, unknown>, device = w.machine("ada")) => rowOf(w, n).then((r) => w.looks("ada", [{ id: r._id, read_at: 6_000, ...what }], device));
const card = async (w: W) => (await w.t.run((ctx: any) => ctx.db.get(w.ids.ada.conversation))).pr_status;
const settled = async (w: W) => { await w.t.finishInProgressScheduledFunctions(); for (let i = 0; i < 10; i++) { await new Promise((r) => setTimeout(r, 5)); await w.t.finishInProgressScheduledFunctions(); } };

describe("what a machine's gh comes to", () => {
  test("a look that got an answer from GitHub proves gh is signed in: a pull request gone or a repository it cannot open lifts signed out", async () => {
    for (const problem of ["not_found", "no_access"]) {
      const w = await world();
      await w.on("ada");
      await say(w, 7, { read: undefined, problem: "signed_out" });
      expect(await gh(w)).toMatchObject({ problem: "signed_out" });
      await say(w, 7, { read: undefined, problem });
      expect((await gh(w))?.problem).not.toBe("signed_out");
    }
  });

  test("a rate limit proves nothing, so it lifts nothing and rewrites nothing", async () => {
    const w = await world();
    await w.on("ada");
    await say(w, 7, { read: undefined, problem: "signed_out" });
    const id = (await w.device("ada"))._id;
    const old = Date.now() - LOOK_REFRESH_MS - 1_000;
    await w.t.run((ctx: any) => ctx.db.patch(id, { gh_watch: { problem: "signed_out", at: old } }));
    await say(w, 7, { read: undefined, problem: "rate_limited" });
    expect(await gh(w)).toEqual({ problem: "signed_out", at: old });
  });

  test("a state is written again only when a look of this call supports it: a pull request that is gone does not renew signed out", async () => {
    const w = await world();
    await w.on("ada");
    await w.on("ada", { number: 8 });
    await say(w, 7, { read: undefined, problem: "signed_out" });
    const id = (await w.device("ada"))._id;
    const old = Date.now() - LOOK_REFRESH_MS - 1_000;
    await w.t.run((ctx: any) => ctx.db.patch(id, { gh_watch: { problem: "no_access", repos: [REPO], at: old } }));
    // A clean look of another pull request of the same repository lifts it; nothing is left to renew.
    await say(w, 8, { read: read(), notes: [] });
    expect(await gh(w)).toBeUndefined();
  });

  test("a repository no longer watched leaves the list, even when nothing else looked", async () => {
    const w = await world();
    await w.on("ada");
    await w.on("ada", { number: 8, repository: "acme/private" });
    await say(w, 7, { read: undefined, problem: "no_access" });
    await say(w, 8, { read: undefined, problem: "no_access" });
    expect((await gh(w)).repos).toEqual([REPO, "acme/private"].sort());
    await w.t.mutation(api.prShepherd.watch, { ...w.who("ada"), action: "off", repository: REPO, number: 7 } as any);
    // B is still refused; A is off and is not on the devices page any more.
    await say(w, 8, { read: undefined, problem: "no_access" });
    expect((await gh(w)).repos).toEqual(["acme/private"]);
    // The next poll with nothing to report prunes too.
    const id = (await w.device("ada"))._id;
    await w.t.run((ctx: any) => ctx.db.patch(id, { gh_watch: { problem: "no_access", repos: [REPO, "acme/private"].sort(), at: Date.now() } }));
    await w.looks("ada", [], w.machine("ada"));
    expect((await gh(w)).repos).toEqual(["acme/private"]);
  });
});

describe("a problem that is said again, and one that is not", () => {
  test("it is written once in a while while it lasts, and the card carries the time it was said", async () => {
    const w = await world();
    await w.on("ada");
    const t0 = Date.now();
    setSystemTime(t0);
    await say(w, 7, { read: undefined, problem: "signed_out" });
    expect((await card(w)).watch).toMatchObject({ problem: "signed_out", problem_at: t0 });
    setSystemTime(t0 + 5 * 60_000);
    expect((await say(w, 7, { read: undefined, problem: "signed_out" })).results[0].result).toBe("unchanged");
    expect((await card(w)).watch.problem_at).toBe(t0);
    setSystemTime(t0 + LOOK_REFRESH_MS + 1_000);
    expect((await say(w, 7, { read: undefined, problem: "signed_out" })).results[0].result).toBe("applied");
    expect((await card(w)).watch.problem_at).toBe(t0 + LOOK_REFRESH_MS + 1_000);
    expect((await rowOf(w, 7)).problem_at).toBe(t0 + LOOK_REFRESH_MS + 1_000);
  });

  test("a problem nobody repeated for half an hour no longer ranks the pull request first on the card", async () => {
    const w = await world();
    await w.on("ada");
    await w.on("ada", { number: 8, read: read({ checks: [{ name: "build", status: "completed", conclusion: "failure", updated_at: 2_000 }] }) });
    const t0 = Date.now();
    setSystemTime(t0);
    await say(w, 7, { read: undefined, problem: "signed_out" });
    expect((await card(w)).number).toBe(7);
    // The machine goes off: a later refresh of the card (any write) at a time past the stale limit ranks by the pull request alone.
    setSystemTime(t0 + LOOK_STALE_MS + 60_000);
    await say(w, 8, { read: read({ title: "Touched", checks: [{ name: "build", status: "completed", conclusion: "failure", updated_at: 2_000 }] }), notes: [] });
    expect((await card(w)).number).toBe(8);
  });
});

describe("the mark and the fix it leads to", () => {
  test("grow old together: a card that says the problem again renews the fix on the devices page, whenever that was last written", async () => {
    const w = await world();
    await w.on("ada");
    await w.on("ada", { number: 8 });
    const t0 = Date.now();
    setSystemTime(t0);
    await say(w, 7, { read: undefined, problem: "signed_out" });
    setSystemTime(t0 + LOOK_REFRESH_MS / 2);
    await say(w, 8, { read: undefined, problem: "signed_out" });
    // Number 7 is due again and says so; the last thing the machine says before it goes off is number 8.
    setSystemTime(t0 + LOOK_REFRESH_MS);
    await say(w, 7, { read: undefined, problem: "signed_out" });
    setSystemTime(t0 + LOOK_REFRESH_MS * 1.5);
    await say(w, 8, { read: undefined, problem: "signed_out" });
    expect((await rowOf(w, 8)).problem_at).toBe(t0 + LOOK_REFRESH_MS * 1.5);
    expect((await gh(w)).at).toBe((await rowOf(w, 8)).problem_at);
  });
});

describe("a check that fails again", () => {
  const failing = (over: Record<string, unknown> = {}) => read({ checks: [{ name: "build", status: "completed", conclusion: "failure", updated_at: 3_000 }], ...over });
  test("the same check failing on a new commit is news, and on the same commit it is not", async () => {
    const w = await world();
    await w.on("ada");
    await w.look("ada", { read: failing(), notes: [] });
    const clear = async () => { const id = (await w.row("ada"))._id; await w.t.run((ctx: any) => ctx.db.patch(id, { shepherd_pending_reasons: [], shepherd_wake_chain_until: undefined })); };
    expect((await w.row("ada")).shepherd_pending_reasons).toContain("check_failed");
    await clear();
    await w.look("ada", { read: failing({ title: "Same commit, another word" }), notes: [] });
    expect((await w.row("ada")).shepherd_pending_reasons ?? []).not.toContain("check_failed");
    await w.look("ada", { read: failing({ head_sha: "b".repeat(40) }), notes: [] });
    expect((await w.row("ada")).shepherd_pending_reasons).toContain("check_failed");
  });
});

describe("a trigger that ends", () => {
  const end = async (w: W, patch: Record<string, unknown>) => {
    await w.t.run(async (ctx: any) => {
      const task = await ctx.db.get((await ctx.db.query("watched_pull_requests").first()).shepherd_task_id);
      await patchTask(ctx, task, patch as any);
    });
    await settled(w);
  };

  test("cancelled through patchTask, as a person does, it takes the row and the card's line away", async () => {
    const w = await world();
    await w.on("ada");
    await end(w, { status: "cancelled" });
    expect(await w.rows()).toHaveLength(0);
    expect(await card(w)).toBeFalsy();
    // Nothing is left to delete twice: turning it off afterwards is quiet.
    const out = await w.t.mutation(api.prShepherd.watch, { ...w.who("ada"), action: "off", repository: REPO, number: 7 } as any);
    expect(out.pull_request).toBeNull();
  });

  test("a kill keeps the row, disabled, for the undo, and it counts for nothing toward the limit or the poll", async () => {
    const w = await world();
    await w.on("ada");
    await end(w, { status: "cancelled", canceled_on_kill_at: Date.now() });
    const kept = await w.rows();
    expect(kept).toHaveLength(1);
    expect(kept[0].shepherd_enabled).toBe(false);
    for (let n = 101; n < 101 + LIMITS.perUser; n++) await w.on("ada", { number: n });
    await expect(w.on("ada", { number: 99 })).rejects.toThrow(/At most/);
    const out = await w.t.mutation(api.prShepherd.watchLooks, { ...w.who("ada"), reports: [] } as any);
    expect(out.watch).toHaveLength(LIMITS.perUser);
    // The undo brings the killed one back past the limit: the machine still hears of every one.
    await w.t.run((ctx: any) => ctx.db.patch(kept[0]._id, { shepherd_enabled: true }));
    expect((await w.t.mutation(api.prShepherd.watchLooks, { ...w.who("ada"), reports: [] } as any)).watch).toHaveLength(LIMITS.perUser + 1);
    expect(out.watch.some((r: any) => r.number === 7)).toBe(false);
  });

  test("a merge, and turning it off, each delete the row once", async () => {
    const w = await world();
    await w.on("ada");
    await w.look("ada", { read: read({ state: "merged" }) });
    await settled(w);
    expect(await w.rows()).toHaveLength(0);
    await w.on("ada");
    await w.t.mutation(api.prShepherd.watch, { ...w.who("ada"), action: "off", repository: REPO, number: 7 } as any);
    await settled(w);
    expect(await w.rows()).toHaveLength(0);
  });

  test("cancelled and turned on again before the give-back ran, the row stays with its new trigger", async () => {
    const w = await world();
    await w.on("ada");
    await w.t.run(async (ctx: any) => {
      const task = await ctx.db.get((await ctx.db.query("watched_pull_requests").first()).shepherd_task_id);
      await patchTask(ctx, task, { status: "cancelled" });
    });
    await w.on("ada");
    await settled(w);
    expect(await w.rows()).toHaveLength(1);
    const taskId = (await w.row("ada")).shepherd_task_id;
    expect((await w.t.run((ctx: any) => ctx.db.get(taskId))).status).toBe("scheduled");
  });
});

describe("the takeover's gap", () => {
  // The row as the App makes it and a comment as its webhook stores it, in one step, so the scheduled takeover has not run.
  const stored = (w: W, comments: Array<{ id: number; at: number; by?: string }>) => w.t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 });
    await ctx.db.insert("team_memberships", { user_id: w.ids.ada.user_id, team_id: team, role: "member", joined_at: 1 });
    const pr = await ctx.db.insert("pull_requests", { team_id: team, github_pr_id: 700, repository: REPO, number: 7, title: "Fix the retry path", body: "", state: "open", author_github_username: "carol", linked_session_ids: [], created_at: 1_000, updated_at: 1_000 });
    for (const c of comments) {
      await ctx.db.insert("review_comments", { pull_request_id: pr, repository: REPO, content: `please look at ${c.id}`, resolved: false, created_at: c.at, updated_at: c.at, github_comment_id: c.id, html_url: `https://github.com/${REPO}/pull/7#issuecomment-${c.id}`, author_github_username: c.by ?? "dave", author_association: "MEMBER", codecast_origin: false });
    }
    return pr;
  });
  const pending = async (w: W, pr: any) => (await w.t.run((ctx: any) => ctx.db.get(pr))).shepherd_pending_reasons ?? [];

  test("a comment a webhook stored before the takeover, that the machine had not seen, gives one wake", async () => {
    const w = await world();
    await w.on("ada", { notes: [note(1)] });
    const pr = await stored(w, [{ id: 5, at: 10_005 }, { id: 6, at: 10_006 }]);
    expect(await pending(w, pr)).toEqual([]);
    await w.t.mutation(internal.prShepherd.takeOverWatchedRows, { pr_id: pr });
    expect(await pending(w, pr)).toEqual(["issue_comment_created"]);
    expect((await w.t.run((ctx: any) => ctx.db.get(pr))).shepherd_last_wake_reason ?? "issue_comment_created").toBe("issue_comment_created");
  });

  test("one the machine had seen, an older one, and a bot's wake nothing", async () => {
    const w = await world();
    await w.on("ada", { notes: [note(1), note(5)] });
    const pr = await stored(w, [{ id: 5, at: 10_005 }, { id: 2, at: 10_000 }, { id: 9, at: 10_009, by: "ci[bot]" }]);
    await w.t.mutation(internal.prShepherd.takeOverWatchedRows, { pr_id: pr });
    expect(await pending(w, pr)).toEqual([]);
  });
});

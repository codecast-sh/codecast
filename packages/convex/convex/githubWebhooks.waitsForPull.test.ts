// A review, a comment or a thread's resolution worked off before what it belongs to is stored is not lost: it waits for
// its pull request, and a comment finds how its thread stands (ct-120903). Scheduled jobs stand still here, so what
// happens later is the sweeps' work. Synthetic data only.
import { afterEach, beforeEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { githubProcessorOf } from "./lib/githubProcessors";

setDefaultTimeout(120_000);

const REPO = "acme/app";
const T0 = Date.parse("2026-12-29T10:00:00Z");
const at = (minutes: number) => { setSystemTime(new Date(T0 + minutes * 60_000)); };
const time = (second: number) => new Date(T0 + second * 1000).toISOString();
const sha = (n: number) => n.toString(16).padStart(40, "0");
const realTimeout = globalThis.setTimeout;

beforeEach(() => { at(0); globalThis.setTimeout = (() => 0) as any; });
afterEach(() => { globalThis.setTimeout = realTimeout; setSystemTime(); });

async function world() {
  const t = convexTest(schema, allModules);
  const team = await t.run((ctx: any) => ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "acme" }));
  let n = 0;
  const deliver = async (event_type: string, action: string, body: Record<string, unknown>) => {
    const delivery_id = `d-${++n}`;
    await t.mutation(internal.githubWebhooks.storeWebhookEvent, {
      delivery_id, event_type, action, payload: JSON.stringify({ repository: { full_name: REPO, default_branch: "main" }, sender: { login: "zed", id: 5 }, ...body }),
    });
    return delivery_id;
  };
  const all = (table: string) => t.run(async (ctx: any) => await ctx.db.query(table).collect()) as Promise<any[]>;
  const person = { login: "zed", id: 5 };
  const pull_request = { id: 1012, number: 12, user: { login: "ana", id: 6 }, head: { ref: "ana/pr-12", sha: sha(1) }, base: { ref: "main", sha: sha(9) } };
  return {
    t, deliver, all,
    job: async (delivery: string) => {
      const e = (await all("github_webhook_events")).find((e) => e.delivery_id === delivery);
      return await t.mutation(githubProcessorOf(e.event_type, e.action)!.fn, { event_id: e._id });
    },
    late: () => t.action(internal.lateWebhooks.sweep, {}),
    comments: () => t.action(internal.lateWebhooks.comments, {}),
    review: (id: number, state = "changes_requested") => deliver("pull_request_review", "submitted", {
      review: { id, state, body: "Please fix", user: person, submitted_at: time(1), updated_at: time(1), commit_id: sha(1), html_url: `https://r/${id}` }, pull_request,
    }),
    lineComment: (id: number, action = "created", body = "Why?") => deliver("pull_request_review_comment", action, {
      comment: { id, body, path: "a.ts", line: 3, side: "RIGHT", commit_id: sha(1), user: person, created_at: time(1), updated_at: time(action === "created" ? 1 : 5) }, pull_request,
    }),
    pageComment: (id: number) => deliver("issue_comment", "created", {
      issue: { number: 12, pull_request: {} }, comment: { id, body: "Hello", user: person, created_at: time(1), updated_at: time(1) },
    }),
    thread: (action: string, second: number, ids: number[]) => deliver("pull_request_review_thread", action, {
      thread: { node_id: "T_1", comments: ids.map((id) => ({ id })) }, pull_request, updated_at: time(second),
    }),
    /** The pull request, listed from GitHub. */
    sync: () => t.mutation(internal.pull_requests.syncPRFromGitHub, {
      team_id: team, github_pr_id: 1012, repository: REPO, number: 12, title: "First", body: "", state: "open", author_github_username: "ana",
      head_ref: "ana/pr-12", base_ref: "main", head_sha: sha(1), created_at: 0, updated_at: T0,
    }),
    pending: async () => (await all("github_webhook_events")).filter((e) => !e.processed).length,
    stored: async () => (await all("review_comments")).sort((a, b) => a.github_comment_id - b.github_comment_id),
  };
}

test("a review and comments worked off before their pull request is stored are there once it is", async () => {
  const w = await world();
  await w.review(1);
  await w.lineComment(2);
  await w.lineComment(2, "edited", "Why this?");
  await w.pageComment(3);
  at(3);
  await w.late();
  await w.comments();
  expect([await w.pending(), await w.all("reviews"), await w.stored()]).toEqual([0, [], []]);
  await w.sync();
  expect(await w.pending()).toBe(4);
  await w.late();
  await w.comments();
  expect((await w.all("reviews")).map((r) => [r.github_review_id, r.state, r.body])).toEqual([[1, "changes_requested", "Please fix"]]);
  expect((await w.all("pull_requests"))[0].review_decision).toBe("changes_requested");
  expect((await w.stored()).map((c) => [c.github_comment_id, c.content])).toEqual([[2, "Why this?"], [3, "Hello"]]);
  expect(await w.pending()).toBe(0);
  // Nothing waits any more, and listing the pull request again brings nothing twice.
  expect((await w.all("github_news")).filter((r) => r.event_id)).toEqual([]);
  await w.sync();
  expect(await w.pending()).toBe(0);
});

test("a comment deleted while it waited stays gone", async () => {
  const w = await world();
  await w.lineComment(2);
  await w.comments();
  await w.lineComment(2, "deleted");
  await w.comments();
  await w.sync();
  await w.comments();
  expect([await w.pending(), await w.stored()]).toEqual([0, []]);
});

test("more than one page of waiting reviews are all let go", async () => {
  const w = await world();
  for (let i = 1; i <= 60; i++) await w.job(await w.review(i, "commented"));
  await w.sync();
  expect(await w.pending()).toBe(50);
  await w.t.mutation(internal.lateWebhooks.release, { repository: REPO, number: 12 });
  expect(await w.pending()).toBe(60);
});

test("a comment stored after its thread was resolved is resolved, whichever of the thread's comments were there", async () => {
  const w = await world();
  await w.sync();
  await w.job(await w.lineComment(1));
  await w.lineComment(2);
  at(3);
  await w.thread("resolved", 10, [1, 2]);
  at(6);
  await w.late();
  expect((await w.stored()).map((c) => [c.github_comment_id, c.resolved])).toEqual([[1, true]]);
  await w.comments();
  const how = async () => (await w.stored()).map((c) => [c.github_comment_id, c.resolved, c.resolved_at !== undefined, c.github_thread_id]);
  expect(await how()).toEqual([[1, true, true, "T_1"], [2, true, true, "T_1"]]);
});

test("a comment stored late takes the newest word on its thread", async () => {
  const w = await world();
  await w.sync();
  await w.lineComment(1);
  const resolved = await w.thread("resolved", 10, [1]);
  await w.job(await w.thread("unresolved", 20, [1]));
  await w.job(resolved);
  await w.comments();
  expect((await w.stored()).map((c) => [c.resolved, c.resolved_at])).toEqual([[false, undefined]]);
});

test("deliveries that are not the comment sweep's do not hold a comment back, however many", async () => {
  const w = await world();
  await w.sync();
  // Statuses from before the order was kept, more of them than one look reads.
  await w.t.run(async (ctx: any) => {
    for (let i = 0; i < 520; i++) await ctx.db.insert("github_webhook_events", { delivery_id: `old-${i}`, event_type: "status", processed: false, created_at: T0, payload: "{}" });
  });
  await w.pageComment(3);
  expect(await w.comments()).toEqual({ handled: 1 });
  expect((await w.stored()).map((c) => c.github_comment_id)).toEqual([3]);
  expect(await w.pending()).toBe(520);
});

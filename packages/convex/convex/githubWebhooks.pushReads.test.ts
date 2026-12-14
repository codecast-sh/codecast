// A push reads what it touches, never every open pull request of its
// repository (ct-109614). union-mobile holds 133 open PRs aimed at main, each
// row carrying its files with their patches, its commits and its checks; a
// push that listed them read 50-57 MB and passed the 64 MB function limit
// about 9 times an hour, so those pushes failed. The world below is that
// repository's shape, run under Convex's real per-function read limit.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { BASE_SWEEP_WINDOW_MS } from "./lib/baseSweep";

setDefaultTimeout(120_000);

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
  "./githubWebhooks.ts": () => import("./githubWebhooks"),
  "./githubApp.ts": () => import("./githubApp"),
  "./prShepherd.ts": () => import("./prShepherd"),
  "./prBaseSweep.ts": () => import("./prBaseSweep"),
  "./changes.ts": () => import("./changes"),
  "./changesSchedule.ts": () => import("./changesSchedule"),
  "./teamFeatures.ts": () => import("./teamFeatures"),
};

const REPO = "acme/app";
const OPEN_ON_MAIN = 133;
// About 400 KB a row: twenty files with 20 KB patches.
const FILES = Array.from({ length: 20 }, (_, i) => ({ filename: `src/f${i}.ts`, status: "modified", additions: 1, deletions: 1, changes: 2, patch: "x".repeat(20_000) }));

// The sweep's refresh batches are left scheduled on convex-test's real timers;
// cancel them so they never fire inside a later file.
const worlds: Array<ReturnType<typeof convexTest>> = [];
afterEach(async () => {
  for (const t of worlds.splice(0)) {
    await t.run(async (ctx) => {
      for (const job of await ctx.db.system.query("_scheduled_functions").collect()) {
        if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
      }
    });
  }
});

async function world() {
  // transactionLimits: Convex's own caps, 16 MiB read per function among them.
  const t = convexTest({ schema, modules, transactionLimits: true });
  worlds.push(t);
  const team = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 0, invite_code: "acme" } as any);
    await ctx.db.insert("github_app_installations", {
      team_id: team, installation_id: 7, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all",
    } as any);
    return team;
  });
  const onMain: Id<"pull_requests">[] = [];
  // One row per transaction: the fixture itself is past the write limit.
  const pr = (number: number, base_ref: string) => t.run(async (ctx) => ctx.db.insert("pull_requests", {
    team_id: team, github_pr_id: 1000 + number, repository: REPO, number, title: `PR ${number}`, body: "", state: "open",
    author_github_username: "ana", linked_session_ids: [], created_at: 0, updated_at: 0, head_ref: `ana/pr-${number}`, base_ref,
    files: FILES, commits: [{ sha: `c${number}`, message: "work", author: "ana" }], checks: [{ name: "ci", status: "completed", conclusion: "success", updated_at: 0 }],
  } as any));
  for (let n = 1; n <= OPEN_ON_MAIN; n++) onMain.push(await pr(n, "main"));
  const onRelease = await pr(9999, "release");

  let delivery = 0;
  const push = async (branch: string, sha: string) => {
    const event_id = await t.run(async (ctx) => ctx.db.insert("github_webhook_events", {
      delivery_id: `d-${delivery++}`, event_type: "push", processed: false, created_at: 0,
      payload: JSON.stringify({
        ref: `refs/heads/${branch}`, after: sha, repository: { full_name: REPO, default_branch: "main" }, pusher: { name: "ana" },
        commits: [{ id: sha, message: "fix: x", timestamp: new Date(0).toISOString(), author: { name: "Ana", email: "a@x", username: "ana" }, modified: ["src/f0.ts"], distinct: true }],
      }),
    } as any));
    return await t.mutation(internal.githubWebhooks.processPushEvent, { event_id });
  };
  const pending = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect())
    .filter((j) => j.state.kind === "pending"));
  return { t, push, pending, onMain, onRelease };
}

describe("a push to a repository with 133 open PRs of 400 KB each", () => {
  test("to main: stays under the read limit and schedules one sweep at the window's end", async () => {
    const w = await world();
    expect((await w.push("main", "abc")).success).toBe(true);
    const jobs = await w.pending();
    const sweeps = jobs.filter((j) => j.name.endsWith(":sweepBase"));
    expect(sweeps.map((j) => j.args[0])).toEqual([{ repository: REPO, base: { branch: "main", sha: "abc" } }]);
    expect(sweeps[0].scheduledTime % BASE_SWEEP_WINDOW_MS).toBe(0);
    // The push itself names no PR: the sweep lists them when it runs.
    expect(jobs.filter((j) => j.name.endsWith(":refreshMergeStates"))).toHaveLength(0);
  });

  test("to a branch no PR targets: stays under the read limit and schedules no sweep", async () => {
    const w = await world();
    expect((await w.push("ana/feature", "def")).success).toBe(true);
    expect((await w.pending()).filter((j) => j.name.endsWith(":sweepBase"))).toHaveLength(0);
  });

  test("the sweep pages through every PR aimed at the branch and refreshes them in batches", async () => {
    const w = await world();
    const count = await w.t.action(internal.prBaseSweep.sweepBase, { repository: REPO, base: { branch: "main", sha: "abc" } });
    expect(count).toBe(OPEN_ON_MAIN);
    const batches = (await w.pending()).filter((j) => j.name.endsWith(":refreshMergeStates")).map((j) => j.args[0] as any);
    expect(batches.map((b) => b.pr_ids.length)).toEqual([100, 33]);
    const swept = batches.flatMap((b) => b.pr_ids as string[]);
    expect(new Set(swept)).toEqual(new Set(w.onMain as string[]));
    expect(swept).not.toContain(w.onRelease);
    expect(batches.every((b) => b.attempt === 0)).toBe(true);
  });

  test("the repository's whole open list, as the approval sweep reads it, comes a page at a time under the limit", async () => {
    const w = await world();
    const numbers: number[] = [];
    let cursor: string | null = null;
    do {
      const page: { prs: Array<{ number: number }>; cursor: string | null } = await w.t.query(internal.prBaseSweep.openPRsPage, { repository: REPO, cursor });
      numbers.push(...page.prs.map((pr) => pr.number));
      cursor = page.cursor;
    } while (cursor);
    expect(numbers.length).toBe(OPEN_ON_MAIN + 1);
    expect(numbers).toContain(9999);
  });
});

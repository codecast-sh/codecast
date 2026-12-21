// A push to a base branch refreshes the merge state of every open PR aimed at
// it. A repo with hundreds of open PRs used to schedule one job per PR (plus a
// retry each), which held the scheduler's slots for minutes after every merge
// to main and delayed every other scheduled write in prod. The fan-out now
// goes out as batches, and a batch re-asks only the PRs GitHub had no answer for.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { getPullRequest } from "./lib/prParts";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { BASE_SWEEP_WINDOW_MS, baseSweepAt } from "./lib/baseSweep";

setDefaultTimeout(60_000);

const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./syncOutbox.ts": () => import("./syncOutbox"),
  "./githubWebhooks.ts": () => import("./githubWebhooks"),
  "./githubApp.ts": () => import("./githubApp"),
  "./prShepherd.ts": () => import("./prShepherd"),
  "./prBaseSweep.ts": () => import("./prBaseSweep"),
  "./pull_requests.ts": () => import("./pull_requests"),
  "./changes.ts": () => import("./changes"),
  "./changesSchedule.ts": () => import("./changesSchedule"),
  "./teamFeatures.ts": () => import("./teamFeatures"),
};

const REPO = "acme/app";
const INSTALL_TOKEN = "install-" + "token";
const realFetch = globalThis.fetch;
// Every test leaves refresh jobs scheduled (the push sweep's run 45s out, a
// batch's retry 15s out) on convex-test's real timers. Left pending, they fire
// minutes later inside whatever file runs then and call its fetch mock (84
// GitHub reads landed in replayPlayer.test.ts's storeReplayDom).
const worlds: Array<ReturnType<typeof convexTest>> = [];
afterEach(async () => {
  for (const t of worlds.splice(0)) {
    await t.run(async (ctx) => {
      for (const job of await ctx.db.system.query("_scheduled_functions").collect()) {
        if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
      }
    });
  }
  globalThis.fetch = realFetch;
});

async function setup(openOnMain: number) {
  const t = convexTest(schema, modules);
  worlds.push(t);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 0, invite_code: "acme" } as any);
    const ana = await ctx.db.insert("users", { name: "Ana", team_id: team, github_username: "ana", github_access_token: "tok" } as any);
    await ctx.db.insert("team_memberships", { user_id: ana, team_id: team, role: "member", joined_at: 0 } as any);
    // The push handler routes by the App install; the refresh reads with the
    // author's own token, as their linked session's owner (no install token is minted under test).
    await ctx.db.insert("github_app_installations", {
      team_id: team, installation_id: 7, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all",
    } as any);
    const session = await ctx.db.insert("conversations", {
      user_id: ana, team_id: team, agent_type: "claude_code", session_id: "s1", started_at: 0, updated_at: 0, message_count: 0, status: "active",
    } as any);
    const pr = (number: number, base_ref: string) => ctx.db.insert("pull_requests", {
      team_id: team, github_pr_id: 1000 + number, repository: REPO, number, title: `PR ${number}`, body: "", state: "open",
      author_github_username: "ana", linked_session_ids: [session], created_at: 0, updated_at: 0, head_ref: `ana/pr-${number}`, base_ref,
    } as any);
    const onMain: Id<"pull_requests">[] = [];
    for (let n = 1; n <= openOnMain; n++) onMain.push(await pr(n, "main"));
    const elsewhere = await pr(9999, "release");
    return { team, onMain, elsewhere };
  });
  const pending = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect())
    .filter((j) => j.state.kind === "pending"));
  return { t, ids, pending };
}

describe("merge state refresh after a push to a base branch", () => {
  test("goes out in batches of 100, never one job per PR", async () => {
    const { t, ids, pending } = await setup(250);
    const event_id = await t.run(async (ctx) => ctx.db.insert("github_webhook_events", {
      delivery_id: "d-1", event_type: "push", processed: false, created_at: 0,
      payload: JSON.stringify({
        ref: "refs/heads/main", after: "abc", repository: { full_name: REPO }, pusher: { name: "ana" },
        commits: [{ id: "abc", message: "fix: x", timestamp: new Date(0).toISOString(), author: { name: "Ana", email: "a@x", username: "ana" }, distinct: true }],
      }),
    } as any));
    await t.mutation(internal.githubWebhooks.processPushEvent, { event_id });
    // The push schedules one sweep; the sweep lists the PRs when it runs.
    const sweeps = (await pending()).filter((j) => j.name.endsWith(":sweepBase"));
    expect(sweeps).toHaveLength(1);
    stubGitHub("abc");
    await t.action(internal.prBaseSweep.sweepBase, sweeps[0].args[0] as any);

    const jobs = await pending();
    expect(jobs.filter((j) => j.name.endsWith(":refreshMergeState"))).toHaveLength(0);
    const batches = jobs.filter((j) => j.name.endsWith(":refreshMergeStates"));
    expect(batches.map((j) => (j.args[0] as any).pr_ids.length)).toEqual([100, 100, 50]);
    const scheduled = batches.flatMap((j) => (j.args[0] as any).pr_ids as string[]);
    expect(new Set(scheduled)).toEqual(new Set(ids.onMain as string[]));
    expect(scheduled).not.toContain(ids.elsewhere);
    // The sweep checked the branch head before listing, so its batches do not ask again.
    expect(batches.every((j) => (j.args[0] as any).base === undefined)).toBe(true);
  });

  // The installation's token, already minted: a cached one answers without the App's key.
  const cacheInstallToken = (t: ReturnType<typeof convexTest>) => t.run(async (ctx) => {
    await ctx.db.insert("github_installation_tokens", { installation_id: 7, token: INSTALL_TOKEN, expires_at: Date.now() + 3_600_000 });
  });

  // Every push in a window schedules a sweep for its end: only the branch head's lists the PRs.
  test("a sweep whose push is no longer the branch head lists nothing and schedules nothing", async () => {
    const { t, pending } = await setup(25);
    await cacheInstallToken(t);
    const calls = stubGitHub("newer");
    const count = await t.action(internal.prBaseSweep.sweepBase, { repository: REPO, base: { branch: "main", sha: "older" } });
    expect(count).toBe(0);
    expect(calls.filter((u) => !u.endsWith("/branches/main"))).toHaveLength(0);
    expect(auths).toEqual([`Bearer ${INSTALL_TOKEN}`]);
    expect((await pending()).filter((j) => j.name.endsWith(":refreshMergeStates"))).toHaveLength(0);
  });

  // The first PR's author owns a linked session and holds a token, and the sweep still never reads with it: the read
  // is for the whole repository, so with no installation it skips the check and goes straight to the sweep.
  test("a sweep with no installation token never reads the branch head with an author's token and goes straight to the sweep", async () => {
    const { t, pending } = await setup(25);
    const calls = stubGitHub("newer");
    const count = await t.action(internal.prBaseSweep.sweepBase, { repository: REPO, base: { branch: "main", sha: "older" } });
    expect(count).toBe(25);
    expect(calls).toEqual([]);
    expect(auths).toEqual([]);
    const batches = (await pending()).filter((j) => j.name.endsWith(":refreshMergeStates"));
    expect(batches.flatMap((j) => (j.args[0] as any).pr_ids)).toHaveLength(25);
  });

  test("pushes inside one window schedule their sweeps for the same instant, the window's end", async () => {
    const { t, pending } = await setup(3);
    const push = async (n: number, after: string) => {
      const event_id = await t.run(async (ctx) => ctx.db.insert("github_webhook_events", {
        delivery_id: `d-${n}`, event_type: "push", processed: false, created_at: 0,
        payload: JSON.stringify({
          ref: "refs/heads/main", after, repository: { full_name: REPO }, pusher: { name: "ana" },
          commits: [{ id: after, message: `fix: ${n}`, timestamp: new Date(0).toISOString(), author: { name: "Ana", email: "a@x", username: "ana" }, distinct: true }],
        }),
      } as any));
      await t.mutation(internal.githubWebhooks.processPushEvent, { event_id });
    };
    await push(1, "first");
    await push(2, "second");
    const sweeps = (await pending()).filter((j) => j.name.endsWith(":sweepBase"));
    expect(sweeps.map((j) => (j.args[0] as any).base.sha).sort()).toEqual(["first", "second"]);
    const at = new Set(sweeps.map((j) => j.scheduledTime));
    expect(at.size).toBe(1);
    expect([...at][0] % BASE_SWEEP_WINDOW_MS).toBe(0);
  });

  test("a sweep runs at the next window end at least the minimum away", () => {
    const w = BASE_SWEEP_WINDOW_MS;
    expect(baseSweepAt(5 * w, 45_000)).toBe(6 * w);
    expect(baseSweepAt(5 * w + 1_000, 45_000)).toBe(6 * w);
    expect(baseSweepAt(6 * w - 10_000, 45_000)).toBe(7 * w);
  });

  // GitHub's branch head for main is `head`; every PR answers mergeable, 2 behind.
  let auths: string[] = [];
  function stubGitHub(head: string) {
    const calls: string[] = [];
    auths = [];
    globalThis.fetch = (async (input: any, init: any) => {
      const url = String(input);
      calls.push(url);
      auths.push(init?.headers?.Authorization);
      if (url.endsWith("/branches/main")) return new Response(JSON.stringify({ commit: { sha: head } }));
      const pull = url.match(/\/pulls\/(\d+)$/);
      if (pull) return new Response(JSON.stringify({
        mergeable: true, mergeable_state: "clean", base: { ref: "main", sha: head }, head: { ref: `ana/pr-${pull[1]}`, sha: "h" }, draft: false, requested_reviewers: [],
      }));
      if (url.includes("/compare/")) return new Response(JSON.stringify({ behind_by: 2 }));
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    return calls;
  }

  test("a sweep whose push is no longer the branch head stands down", async () => {
    const { t, ids } = await setup(5);
    const calls = stubGitHub("newer");
    await t.action(internal.prShepherd.refreshMergeStates, { pr_ids: ids.onMain, attempt: 0, base: { branch: "main", sha: "older" } });
    expect(calls.filter((u) => !u.endsWith("/branches/main"))).toHaveLength(0);
    const rows = await t.run(async (ctx) => Promise.all(ids.onMain.map((id) => getPullRequest(ctx, id))));
    expect(rows.every((pr) => pr!.behind_by === undefined && pr!.updated_at === 0)).toBe(true);
  });

  test("a sweep for the current branch head refreshes every PR", async () => {
    const { t, ids } = await setup(5);
    const calls = stubGitHub("abc");
    await t.action(internal.prShepherd.refreshMergeStates, { pr_ids: ids.onMain, attempt: 0, base: { branch: "main", sha: "abc" } });
    expect(calls.filter((u) => u.endsWith("/branches/main"))).toHaveLength(1);
    const rows = await t.run(async (ctx) => Promise.all(ids.onMain.map((id) => getPullRequest(ctx, id))));
    expect(rows.every((pr) => pr!.behind_by === 2)).toBe(true);
  });

  test("a batch writes the answers and re-asks only the PRs GitHub had not computed", async () => {
    const { t, ids, pending } = await setup(6);
    // GitHub answers mergeable for even PR numbers and null (still computing) for odd ones.
    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      const pull = url.match(/\/pulls\/(\d+)$/);
      if (pull) {
        const n = Number(pull[1]);
        return new Response(JSON.stringify({
          mergeable: n % 2 === 0 ? true : null, mergeable_state: n % 2 === 0 ? "clean" : "unknown",
          base: { ref: "main", sha: "b" }, head: { ref: `ana/pr-${n}`, sha: `h${n}` }, draft: false, requested_reviewers: [],
        }));
      }
      if (url.includes("/compare/")) return new Response(JSON.stringify({ behind_by: 2 }));
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    await t.action(internal.prShepherd.refreshMergeStates, { pr_ids: ids.onMain, attempt: 0 });

    const rows = await t.run(async (ctx) => Promise.all(ids.onMain.map((id) => getPullRequest(ctx, id))));
    for (const pr of rows) {
      expect(pr!.behind_by).toBe(2);
      expect(pr!.mergeable).toBe(pr!.number % 2 === 0 ? true : undefined);
    }
    const retries = (await pending()).filter((j) => j.name.endsWith(":refreshMergeStates"));
    expect(retries).toHaveLength(1);
    expect((retries[0].args[0] as any).attempt).toBe(1);
    expect(new Set((retries[0].args[0] as any).pr_ids)).toEqual(new Set(rows.filter((p) => p!.number % 2 === 1).map((p) => p!._id)));
  });
});

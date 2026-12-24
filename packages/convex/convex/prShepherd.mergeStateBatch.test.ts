// A push to a base branch refreshes the merge state of every open PR aimed at
// it. A repo with hundreds of open PRs used to schedule one job per PR (plus a
// retry each), which held the scheduler's slots for minutes after every merge
// to main and delayed every other scheduled write in prod. The fan-out now
// goes out as batches, and a batch re-asks only the PRs GitHub had no answer for.
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { getPullRequest } from "./lib/prParts";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { BASE_SWEEP_WINDOW_MS, baseSweepAt } from "./lib/baseSweep";
import { refreshMergeState, refreshMergeStates } from "./prShepherd";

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

// On 2026-12-24 GitHub refused the App's key. Every pull request in every batch asked for a token twice, each ask
// three actions deep, and the batches filled the backend's 160 action slots: sign-in refreshes got 429 (ct-118182).
describe("App token requests of a merge state batch", () => {
  const env = { GITHUB_APP_ID: process.env.GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY: process.env.GITHUB_APP_PRIVATE_KEY };
  beforeAll(() => {
    process.env.GITHUB_APP_ID = "1";
    process.env.GITHUB_APP_PRIVATE_KEY = btoa(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string);
  });
  afterAll(() => {
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  /** GitHub refuses a token (401) to every installation not in `served`, and answers every pull request read. */
  function stubApp(served: number[]) {
    const mints: number[] = [];
    const reads = new Map<string, string>();
    globalThis.fetch = (async (input: any, init: any) => {
      const url = String(input);
      const mint = url.match(/\/app\/installations\/(\d+)\/access_tokens$/);
      if (mint) {
        const id = Number(mint[1]);
        mints.push(id);
        return served.includes(id)
          ? new Response(JSON.stringify({ token: `install-${id}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() }), { status: 201 })
          : new Response(JSON.stringify({ message: "A JSON web token could not be decoded" }), { status: 401 });
      }
      const pull = url.match(/\/repos\/(.+)\/pulls\/(\d+)$/);
      if (pull) {
        reads.set(`${pull[1]}#${pull[2]}`, init?.headers?.Authorization);
        return new Response(JSON.stringify({
          mergeable: true, mergeable_state: "clean", base: { ref: "main", sha: "b" }, head: { ref: `ana/pr-${pull[2]}`, sha: "h" }, draft: false, requested_reviewers: [],
        }));
      }
      if (url.includes("/compare/")) return new Response(JSON.stringify({ behind_by: 2 }));
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    return { mints, reads };
  }
  const rowsOf = (t: ReturnType<typeof convexTest>, ids: Id<"pull_requests">[]) =>
    t.run(async (ctx) => Promise.all(ids.map(async (id) => (await getPullRequest(ctx, id))!)));
  /** An action's context in which starting another action is an error: a nested one holds a second slot. */
  const withoutNestedActions = (t: ReturnType<typeof convexTest>) => ({
    runQuery: (ref: any, args: any) => t.query(ref, args),
    runMutation: (ref: any, args: any) => t.mutation(ref, args),
    runAction: async () => { throw new Error("started a nested action"); },
    scheduler: { runAfter: async () => {} },
  });

  test("a refused key costs one token request for the whole batch, and each author's own token still reads their pull requests", async () => {
    const { t, ids } = await setup(25);
    // Ben wrote the first five; Cy, who has no GitHub token, the next five; Ana the rest.
    await t.run(async (ctx) => {
      for (const [login, token, from] of [["ben", "tok-ben", 0], ["cy", undefined, 5]] as const) {
        const user = await ctx.db.insert("users", { name: login, team_id: ids.team, github_username: login, github_access_token: token } as any);
        await ctx.db.insert("team_memberships", { user_id: user, team_id: ids.team, role: "member", joined_at: 0 } as any);
        const session = await ctx.db.insert("conversations", {
          user_id: user, team_id: ids.team, agent_type: "claude_code", session_id: login, started_at: 0, updated_at: 0, message_count: 0, status: "active",
        } as any);
        for (const id of ids.onMain.slice(from, from + 5)) await ctx.db.patch(id, { author_github_username: login, linked_session_ids: [session] });
      }
    });
    const { mints, reads } = stubApp([]);
    await t.action(internal.prShepherd.refreshMergeStates, { pr_ids: ids.onMain, attempt: 0 });

    const rows = await rowsOf(t, ids.onMain);
    expect(rows.map((pr) => pr.github_app_access)).toEqual(rows.map(() => "failing" as const));
    expect(rows.map((pr) => reads.get(`${REPO}#${pr.number}`))).toEqual([
      ...Array(5).fill("Bearer tok-ben"), ...Array(5).fill(undefined), ...Array(15).fill("Bearer tok"),
    ]);
    expect(rows.map((pr) => pr.behind_by)).toEqual([...Array(5).fill(2), ...Array(5).fill(undefined), ...Array(15).fill(2)]);
    expect(mints).toHaveLength(1);
  });

  test("a batch over two repositories asks once for each and reads neither with the other's token", async () => {
    const { t, ids } = await setup(10);
    const other = "globex/web";
    await t.run(async (ctx) => {
      await ctx.db.insert("github_app_installations", {
        team_id: ids.team, installation_id: 8, account_login: "globex", account_type: "Organization", account_id: 2, repository_selection: "all",
      } as any);
      for (const id of ids.onMain.slice(5)) await ctx.db.patch(id, { repository: other });
    });
    const { mints, reads } = stubApp([8]);
    await t.action(internal.prShepherd.refreshMergeStates, { pr_ids: ids.onMain, attempt: 0 });

    const rows = await rowsOf(t, ids.onMain);
    expect(rows.map((pr) => reads.get(`${pr.repository}#${pr.number}`))).toEqual([...Array(5).fill("Bearer tok"), ...Array(5).fill("Bearer install-8")]);
    expect(rows.map((pr) => pr.github_app_access)).toEqual([...Array(5).fill("failing"), ...Array(5).fill(undefined)]);
    expect(mints.sort()).toEqual([7, 8]);
  });

  // A base sweep lists a repository's pull requests whichever team owns each row, so one batch can hold two teams.
  test("a batch over two teams on one repository asks once for each and reads neither team's pull requests with the other's token", async () => {
    const { t, ids } = await setup(10);
    await t.run(async (ctx) => {
      const other = await ctx.db.insert("teams", { name: "Globex", created_at: 0, invite_code: "globex" } as any);
      await ctx.db.insert("github_app_installations", {
        team_id: other, installation_id: 8, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all",
      } as any);
      for (const id of ids.onMain.slice(5)) await ctx.db.patch(id, { team_id: other });
    });
    const { mints, reads } = stubApp([8]);
    await t.action(internal.prShepherd.refreshMergeStates, { pr_ids: ids.onMain, attempt: 0 });

    const rows = await rowsOf(t, ids.onMain);
    expect(rows.map((pr) => reads.get(`${REPO}#${pr.number}`))).toEqual([...Array(5).fill("Bearer tok"), ...Array(5).fill("Bearer install-8")]);
    expect(rows.map((pr) => pr.github_app_access)).toEqual([...Array(5).fill("failing"), ...Array(5).fill(undefined)]);
    expect(mints.sort()).toEqual([7, 8]);
  });

  test("a batch mints its token without starting another action", async () => {
    const { t, ids } = await setup(5);
    const { mints, reads } = stubApp([7]);
    await (refreshMergeStates as any)._handler(withoutNestedActions(t), { pr_ids: ids.onMain, attempt: 0 });
    expect([...reads.values()]).toEqual(Array(5).fill("Bearer install-7"));
    expect(mints).toEqual([7]);
  });

  test("a single refresh mints its token without starting another action", async () => {
    const { t, ids } = await setup(1);
    const { mints, reads } = stubApp([7]);
    await (refreshMergeState as any)._handler(withoutNestedActions(t), { pr_id: ids.onMain[0] });
    expect([...reads.values()]).toEqual(["Bearer install-7"]);
    expect(mints).toEqual([7]);
  });

  test("the first batch after the key works again uses it at once and clears the notice from every pull request", async () => {
    const { t, ids } = await setup(25);
    stubApp([]);
    await t.action(internal.prShepherd.refreshMergeStates, { pr_ids: ids.onMain, attempt: 0 });
    expect((await rowsOf(t, ids.onMain)).map((pr) => pr.github_app_access)).toEqual(Array(25).fill("failing"));

    const { mints, reads } = stubApp([7]);
    await t.action(internal.prShepherd.refreshMergeStates, { pr_ids: ids.onMain, attempt: 0 });
    expect(mints).toEqual([7]);
    expect([...reads.values()]).toEqual(Array(25).fill("Bearer install-7"));
    expect((await rowsOf(t, ids.onMain)).map((pr) => pr.github_app_access)).toEqual(Array(25).fill(undefined));
  });
});

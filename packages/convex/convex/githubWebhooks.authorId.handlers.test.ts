// The closed, meta and push webhooks resolve a codecast user from a GitHub login. Each one must hand the resolver the
// numeric id its payload carries, because after a rename the old login can belong to someone else. Ana (id 100) renamed
// her account and a stranger (id 200) took "ana": what the stranger does must never read as Ana's. Every test here
// drives the real handler and reads what it wrote, so dropping the id at the handler's call site turns it red.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(120_000);

const REPO = "acme/app";
const TASK_SHORT_ID = "ct-57458";

const worlds: Array<ReturnType<typeof convexTest>> = [];
afterEach(async () => {
  // Scheduled side effects stay on convex-test's real timers: cancel them so they never fire inside a later test.
  for (const t of worlds.splice(0)) {
    await t.run(async (ctx) => {
      for (const job of await ctx.db.system.query("_scheduled_functions").collect()) {
        if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
      }
    });
  }
});

async function world() {
  const t = convexTest(schema, allModules);
  worlds.push(t);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "acme" } as any);
    // The row keeps the login Ana had before she renamed.
    const ana = await ctx.db.insert("users", { name: "Ana", email: "ana@example.com", github_username: "ana", github_id: "100" } as any);
    // The same person after the rename, who is also on the team.
    const renamed = await ctx.db.insert("users", { name: "Ana B", email: "anab@example.com", github_username: "ana-renamed", github_id: "300" } as any);
    for (const user of [ana, renamed]) await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
    await ctx.db.insert("github_app_installations", {
      team_id: team, installation_id: 7, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all",
    } as any);
    // A task only Ana may read.
    const task = await ctx.db.insert("tasks", {
      short_id: TASK_SHORT_ID, title: "Private", status: "open", team_id: team, user_id: ana, created_by: ana, workspace: `user:${ana}`, created_at: 1, updated_at: 1,
    } as any);
    const pr = await ctx.db.insert("pull_requests", {
      team_id: team, github_pr_id: 555, repository: REPO, number: 12, title: "t", body: "", state: "open", head_ref: "fix-thing", base_ref: "main",
      author_github_username: "ana", linked_session_ids: [], created_at: 1, updated_at: 1,
    } as any);
    return { team, ana, renamed, task, pr };
  });
  const event = (type: string, action: string, payload: any) =>
    t.run(async (ctx) => ctx.db.insert("github_webhook_events", {
      delivery_id: `d-${Math.random()}`, event_type: type, action, payload: JSON.stringify(payload), processed: false, created_at: 5,
    } as any));
  return { t, ...ids, event };
}

const prPayload = (user: { login: string; id: number }, extra: Record<string, any> = {}) => ({
  id: 555, number: 12, title: `A change (${TASK_SHORT_ID})`, body: "", draft: false, user,
  head: { sha: "abc", ref: "fix-thing" }, base: { sha: "def", ref: "main" },
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", ...extra,
});

describe("closed", () => {
  const merged = (user: { login: string; id: number }) => ({
    repository: { full_name: REPO }, sender: { login: "merger", id: 9 },
    pull_request: prPayload(user, { merged: true, merged_at: "2026-01-02T00:00:00Z", closed_at: "2026-01-02T00:00:00Z" }),
  });
  const actors = (w: Awaited<ReturnType<typeof world>>) => w.t.run(async (ctx) => {
    const jobs = await ctx.db.system.query("_scheduled_functions").collect();
    return jobs.filter((j) => j.name.includes("recordTeamActivity")).map((j) => String((j.args[0] as any).actor_user_id));
  });

  test("a merge by a stranger who holds the old login records no activity for the old owner", async () => {
    const w = await world();
    const event_id = await w.event("pull_request", "closed", merged({ login: "ana", id: 200 }));
    await w.t.mutation(internal.githubWebhooks.processPRClosedEvent, { event_id });
    expect(await actors(w)).toEqual([]);
  });

  test("a merge by the renamed author records the activity for the id's person", async () => {
    const w = await world();
    const event_id = await w.event("pull_request", "closed", merged({ login: "ana-now", id: 100 }));
    await w.t.mutation(internal.githubWebhooks.processPRClosedEvent, { event_id });
    expect(await actors(w)).toEqual([String(w.ana)]);
  });
});

describe("meta", () => {
  const edited = (user: { login: string; id: number }) => ({
    repository: { full_name: REPO }, sender: { login: user.login, id: user.id }, pull_request: prPayload(user),
  });
  const taskIds = (w: Awaited<ReturnType<typeof world>>) => w.t.run(async (ctx) => (await ctx.db.get(w.pr))?.task_ids ?? []);

  test("an edit by a stranger who holds the old login links none of the old owner's private tasks", async () => {
    const w = await world();
    const event_id = await w.event("pull_request", "edited", edited({ login: "ana", id: 200 }));
    await w.t.mutation(internal.githubWebhooks.processPRMetaEvent, { event_id });
    expect(await taskIds(w)).toEqual([]);
  });

  test("an edit by the renamed author links the task through the id", async () => {
    const w = await world();
    const event_id = await w.event("pull_request", "edited", edited({ login: "ana-now", id: 100 }));
    await w.t.mutation(internal.githubWebhooks.processPRMetaEvent, { event_id });
    expect(await taskIds(w)).toEqual([w.task]);
  });
});

describe("push", () => {
  const push = (pusher: string, sender: { login: string; id: number }) => ({
    ref: "refs/heads/fix-thing", after: "b1", pusher: { name: pusher }, sender,
    repository: { full_name: REPO, default_branch: "main" },
    commits: [{ id: "b1", message: `fix a thing (${TASK_SHORT_ID})`, timestamp: new Date(5).toISOString(), author: { name: "A", email: "a@example.com", username: pusher }, modified: ["x.ts"], distinct: true }],
  });
  const commitTasks = (w: Awaited<ReturnType<typeof world>>) => w.t.run(async (ctx) => {
    const commit = await ctx.db.query("commits").withIndex("by_sha", (q) => q.eq("sha", "b1")).first();
    return commit?.task_ids ?? [];
  });

  test("a push by a stranger who holds the old login links none of the old owner's private tasks", async () => {
    const w = await world();
    const event_id = await w.event("push", "", push("ana", { login: "ana", id: 200 }));
    await w.t.mutation(internal.githubWebhooks.processPushEvent, { event_id });
    expect(await commitTasks(w)).toEqual([]);
  });

  test("a push by the renamed author links the task through the sender id", async () => {
    const w = await world();
    const event_id = await w.event("push", "", push("ana-now", { login: "ana-now", id: 100 }));
    await w.t.mutation(internal.githubWebhooks.processPushEvent, { event_id });
    expect(await commitTasks(w)).toEqual([w.task]);
  });

  test("when the pusher and the sender differ the sender's id is not the pusher's", async () => {
    const w = await world();
    // A deploy key or a bot pushes in Ana's name: the sender is someone with an id of their own, the pusher is "ana".
    const event_id = await w.event("push", "", push("ana", { login: "release-bot", id: 777 }));
    await w.t.mutation(internal.githubWebhooks.processPushEvent, { event_id });
    expect(await commitTasks(w)).toEqual([w.task]);
  });

  test("the sender's id is used only when the sender's login is the pusher's", async () => {
    const w = await world();
    // The sender is Ana (id 100) but the pusher name is another login: her id must not speak for that name.
    const event_id = await w.event("push", "", push("someone-else", { login: "ana-now", id: 100 }));
    await w.t.mutation(internal.githubWebhooks.processPushEvent, { event_id });
    expect(await commitTasks(w)).toEqual([]);
  });
});

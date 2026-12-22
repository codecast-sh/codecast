// A check's earlier event stored after its result: it waited in the webhook intake while
// the result went by the backend's own route. The result must stand.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { getPullRequest } from "./lib/prParts";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);
const REPO = "acme/app";
const HEAD = "a".repeat(40);

let worlds: Array<ReturnType<typeof convexTest>> = [];
afterEach(async () => {
  for (const t of worlds.splice(0)) await t.run(async (ctx) => {
    for (const job of await ctx.db.system.query("_scheduled_functions").collect()) if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
  });
});

async function world() {
  const t = convexTest(schema, allModules);
  worlds.push(t);
  const pr = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 0, invite_code: "acme" } as any);
    return await ctx.db.insert("pull_requests", {
      team_id: team, github_pr_id: 1012, repository: REPO, number: 12, title: "PR 12", body: "", state: "open",
      author_github_username: "ana", linked_session_ids: [], created_at: 0, updated_at: 0, head_ref: "fix", base_ref: "main", head_sha: HEAD,
    } as any);
  });
  let n = 0;
  const event = (event_type: string, body: Record<string, unknown>) => t.run((ctx) => ctx.db.insert("github_webhook_events", {
    delivery_id: `d-${++n}`, event_type, payload: JSON.stringify({ repository: { full_name: REPO }, sender: { login: "ci" }, ...body }),
    processed: false, created_at: Date.now(), ...(event_type === "check_run" ? { ci_repository: REPO } : {}),
  } as any));
  /** One drain per call, holding these events in this order. */
  const run = async (...states: Array<{ id?: number; status: string; conclusion?: string; started_at?: string }>) => {
    for (const { id = 991, ...state } of states) await event("check_run", { check_run: { id, name: "test", head_sha: HEAD, pull_requests: [{ number: 12 }], check_suite: { id: 900 }, app: { slug: "github-actions" }, ...state } });
    expect(await t.mutation(internal.githubWebhooks.drainCiEvents, { repository: REPO })).toMatchObject({ events: states.length, failed: [] });
  };
  const status = async (state: string) => t.mutation(internal.githubWebhooks.processStatusEvent, { event_id: await event("status", { sha: HEAD, state, context: "build" }) });
  const checks = () => t.run(async (ctx) => (await getPullRequest(ctx, pr))!);
  return { run, status, checks };
}

const EARLIER = "2026-01-01T00:00:00Z";
const DONE = { status: "completed", conclusion: "success", started_at: EARLIER };
const RUNNING = { status: "in_progress", started_at: EARLIER };

test("in_progress stored after completed leaves the check green", async () => {
  const w = await world();
  await w.run(DONE);
  await w.run(RUNNING);
  await w.run({ status: "queued" });
  const pr = await w.checks();
  expect(pr.checks_state).toBe("success");
  expect(pr.checks).toHaveLength(1);
  expect(pr.checks![0]).toMatchObject({ status: "completed", conclusion: "success" });
});

test("the same within one batch", async () => {
  const w = await world();
  await w.run(DONE, RUNNING);
  expect((await w.checks()).checks_state).toBe("success");
});

test("in order it runs and then passes, and a new run of the check is running", async () => {
  const w = await world();
  await w.run(RUNNING);
  expect((await w.checks()).checks_state).toBe("pending");
  await w.run(DONE);
  expect((await w.checks()).checks_state).toBe("success");
  await w.run({ ...RUNNING, id: 992 });
  expect((await w.checks()).checks_state).toBe("pending");
});

test("the same run started again after its result is running", async () => {
  const w = await world();
  await w.run(DONE);
  await w.run({ status: "in_progress", started_at: new Date(Date.now() + 60_000).toISOString() });
  expect((await w.checks()).checks_state).toBe("pending");
});

test("a commit status that goes back to pending is a new round, though its id is the same", async () => {
  const w = await world();
  await w.status("success");
  await w.status("pending");
  expect((await w.checks()).checks_state).toBe("pending");
});

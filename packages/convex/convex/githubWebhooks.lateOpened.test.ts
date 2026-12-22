// A pull request's `opened` that arrives after what followed it: sent again by hand
// (githubMissedDeliveries), or held back while the backend was full. It must not bring a
// merged pull request back to open.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(120_000);

const REPO = "acme/app";
const OPENED_AT = "2026-12-22T16:00:00Z";
const MERGED_AT = "2026-12-22T17:00:00Z";
const realFetch = globalThis.fetch;
const env = { id: process.env.GITHUB_APP_ID, key: process.env.GITHUB_APP_PRIVATE_KEY };
const restore = (name: string, value: string | undefined) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
let worlds: Array<ReturnType<typeof convexTest>> = [];

beforeEach(() => {
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_APP_PRIVATE_KEY = btoa(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string);
});
afterEach(async () => {
  // Side effects are scheduled on real timers: cancel them so none fires inside a later test.
  for (const t of worlds.splice(0)) await t.run(async (ctx) => {
    for (const job of await ctx.db.system.query("_scheduled_functions").collect()) if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
  });
  globalThis.fetch = realFetch;
  restore("GITHUB_APP_ID", env.id);
  restore("GITHUB_APP_PRIVATE_KEY", env.key);
});

const pull = (extra: Record<string, unknown> = {}) => ({
  id: 555, number: 12, title: "A change", body: "", draft: false, state: "open", merged_at: null, closed_at: null,
  user: { login: "ana", id: 100 }, head: { sha: "old-head", ref: "fix-thing" }, base: { sha: "base", ref: "main" },
  additions: 1, deletions: 0, changed_files: 1, commits: 1, created_at: OPENED_AT, updated_at: OPENED_AT, ...extra,
});
const merged = pull({ state: "closed", merged: true, merged_at: MERGED_AT, closed_at: MERGED_AT, updated_at: MERGED_AT, head: { sha: "new-head", ref: "fix-thing" } });

/** `onGitHub` is the pull request as GitHub has it now; null is GitHub not answering. */
async function world(onGitHub: Record<string, unknown> | null) {
  const t = convexTest(schema, allModules);
  worlds.push(t);
  const team = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "acme" } as any);
    await ctx.db.insert("github_app_installations", {
      team_id: team, installation_id: 7, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all",
    } as any);
    // Someone waits for opened pull requests; without an armed trigger nothing is scheduled at all.
    const user = await ctx.db.insert("users", { name: "Ana", email: "ana@example.com" } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
    await ctx.db.insert("agent_tasks", {
      user_id: user, team_id: team, title: "Watch", prompt: "Watch", status: "scheduled", schedule_type: "event", event_filter: { event_type: "pr_opened", repository: REPO }, created_at: 1, updated_at: 1,
    } as any);
    return team;
  });
  globalThis.fetch = (async (input: any) => {
    const { pathname } = new URL(typeof input === "string" ? input : input.url);
    if (pathname.endsWith("/access_tokens")) return Response.json({ token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
    if (pathname === `/repos/${REPO}/pulls/12`) return onGitHub ? Response.json(onGitHub) : new Response("busy", { status: 503 });
    return Response.json([]);
  }) as any;
  const deliver = async (action: "opened" | "closed", pull_request: Record<string, unknown>) => {
    const event_id = await t.run((ctx) => ctx.db.insert("github_webhook_events", {
      delivery_id: `d-${Math.random()}`, event_type: "pull_request", action, processed: false, created_at: Date.now(),
      payload: JSON.stringify({ action, repository: { full_name: REPO }, sender: { login: "ana", id: 100 }, pull_request }),
    } as any));
    return action === "opened"
      ? t.action(internal.githubWebhooks.processPROpenedEvent, { event_id })
      : t.mutation(internal.githubWebhooks.processPRClosedEvent, { event_id });
  };
  const rows = () => t.run((ctx) => ctx.db.query("pull_requests").collect());
  const row = async () => { const [only, ...more] = await rows(); expect(more).toEqual([]); return only as any; };
  const scheduled = (name: string) => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((j) => j.name.includes(name)));
  const openedTriggers = async () => (await scheduled("matchTaskTriggers")).filter((j) => JSON.stringify(j.args).includes("pr_opened"));
  const seed = (fields: Record<string, unknown>) => t.run((ctx) => ctx.db.insert("pull_requests", {
    team_id: team, github_pr_id: 555, repository: REPO, number: 12, title: "A new title", body: "", state: "open", head_sha: "new-head", head_ref: "fix-thing", base_ref: "main",
    author_github_username: "ana", linked_session_ids: [], created_at: 1, updated_at: Date.parse(MERGED_AT), ...fields,
  } as any));
  return { deliver, rows, row, scheduled, openedTriggers, seed };
}

test("the merge came first and found no row: the late opened stores the pull request as merged", async () => {
  const w = await world(merged);
  expect(await w.deliver("closed", merged)).toMatchObject({ success: false });
  expect(await w.rows()).toEqual([]);
  expect(await w.deliver("opened", pull())).toMatchObject({ success: true });
  expect(await w.row()).toMatchObject({ state: "merged", merged_at: Date.parse(MERGED_AT), head_sha: "new-head" });
  expect(await w.openedTriggers()).toEqual([]);
});

test("a row that is merged stays merged, on its own head", async () => {
  const w = await world(merged);
  await w.seed({ state: "merged", merged_at: Date.parse(MERGED_AT) });
  await w.deliver("opened", pull());
  expect(await w.row()).toMatchObject({ state: "merged", head_sha: "new-head", title: "A new title", merged_at: Date.parse(MERGED_AT) });
  expect(await w.openedTriggers()).toEqual([]);
});

test("a row that is open and has moved on keeps its head and title", async () => {
  const w = await world(null);
  await w.seed({});
  await w.deliver("opened", pull());
  expect(await w.row()).toMatchObject({ state: "open", head_sha: "new-head", title: "A new title" });
});

test("late and still open on GitHub: stored open, once, and announced", async () => {
  const w = await world(pull({ title: "Renamed since", updated_at: MERGED_AT }));
  await w.deliver("opened", pull());
  expect(await w.row()).toMatchObject({ state: "open", title: "Renamed since" });
  expect(await w.openedTriggers()).toHaveLength(1);
});

test("GitHub does not answer: nothing is guessed, and it is asked again", async () => {
  const w = await world(null);
  expect(await w.deliver("opened", pull())).toMatchObject({ success: false });
  expect(await w.rows()).toEqual([]);
  expect(await w.scheduled("processPROpenedEvent")).toHaveLength(1);
});

test("an opened that arrives in time is stored from the delivery, even with GitHub not answering", async () => {
  const w = await world(null);
  const now = new Date().toISOString();
  await w.deliver("opened", pull({ created_at: now, updated_at: now }));
  expect(await w.row()).toMatchObject({ state: "open", head_sha: "old-head" });
  expect(await w.openedTriggers()).toHaveLength(1);
});

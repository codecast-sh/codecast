// Finding failed GitHub App deliveries in GitHub's record and sending again the ones that are still news.
import { afterEach, beforeEach, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);
const REPO = "acme/app";
const realFetch = globalThis.fetch;
const env = { id: process.env.GITHUB_APP_ID, key: process.env.GITHUB_APP_PRIVATE_KEY };
const restore = (name: string, value: string | undefined) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
let worlds: Array<ReturnType<typeof convexTest>> = [];
beforeEach(() => {
  setSystemTime(Date.parse("2026-12-25T12:00:00Z"));
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_APP_PRIVATE_KEY = btoa(generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string);
});
afterEach(async () => {
  for (const t of worlds.splice(0)) await t.run(async (ctx) => {
    for (const job of await ctx.db.system.query("_scheduled_functions").collect()) if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
  });
  setSystemTime();
  listed = undefined;
  onGitHub = undefined;
  globalThis.fetch = realFetch;
  restore("GITHUB_APP_ID", env.id);
  restore("GITHUB_APP_PRIVATE_KEY", env.key);
});

const at = (minute: number) => `2026-12-22T18:${String(minute).padStart(2, "0")}:00Z`;
const user = { login: "bob", id: 6, type: "User" };
const pull = (number: number, extra = {}) => ({ id: 1000 + number, number, title: `PR ${number}`, body: "", user: { login: "ana", id: 100 }, merged: false, merged_at: null, closed_at: at(30), created_at: at(30), updated_at: at(30), head: { ref: `f${number}`, sha: "h" }, base: { ref: "main" }, ...extra });
const merged = (number: number) => pull(number, { merged: true, merged_at: at(30), merge_commit_sha: "c".repeat(40) });
const comment = (id: number) => ({ id, body: "why?", path: "a.ts", line: 3, side: "RIGHT", user, created_at: at(30), updated_at: at(30) });

type Failed = { guid: string; minute: number; event: string; action: string | null; payload?: Record<string, unknown> };
/** GitHub's list for one test, instead of FAILED. */
let listed: Failed[] | undefined;
/** The pull request an `opened` is about, as GitHub has it now, when that is not as it was opened. */
let onGitHub: Record<string, unknown> | "busy" | undefined;
const closed = (guid: string, minute: number, pull_request: unknown): Failed => ({ guid, minute, event: "pull_request", action: "closed", payload: { pull_request } });
/** Newest first, as GitHub lists them. Pull requests 1 and 5 are open here, 2 is merged already, 3 is unknown. */
const FAILED: Failed[] = [
  { guid: "push", minute: 50, event: "push", action: null },
  { guid: "comment", minute: 48, event: "pull_request_review_comment", action: "created", payload: { pull_request: pull(1), comment: comment(71) } },
  { guid: "comment-known", minute: 47, event: "pull_request_review_comment", action: "created", payload: { pull_request: pull(1), comment: comment(70) } },
  closed("landed-again", 46, merged(5)),
  { guid: "arrived", minute: 45, event: "check_run", action: "created" },
  closed("unmerged", 44, pull(1)),
  closed("unknown", 43, merged(3)),
  closed("known", 42, merged(2)),
  { guid: "ignored", minute: 41, event: "workflow_job", action: "queued" },
  { guid: "uninstalled", minute: 41, event: "installation", action: "deleted" },
  closed("merge", 40, merged(1)),
  { guid: "opened", minute: 39, event: "pull_request", action: "opened", payload: { pull_request: pull(3) } },
  { guid: "opened-known", minute: 38, event: "pull_request", action: "opened", payload: { pull_request: pull(2) } },
  closed("too-old", 10, merged(1)),
];
// Past 2^53: the last digits are lost if one is read as a number.
const idOf = (d: Failed) => String(9007199254740993000n + BigInt((listed ?? FAILED).indexOf(d)));

/** GitHub's record, and its redelivery: the same id and payload to the function the webhook route calls. */
async function world({ answer = 202, arrives = true } = {}) {
  const t = convexTest(schema, allModules);
  worlds.push(t);
  await t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1, invite_code: "acme" });
    const ana = await ctx.db.insert("users", { name: "Ana", email: "ana@example.com" });
    await ctx.db.insert("team_memberships", { user_id: ana, team_id: team, role: "member", joined_at: 1, visibility: "full" });
    await ctx.db.insert("github_app_installations", { team_id: team, installation_id: 7, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all" });
    for (const event_type of ["pr_merged", "pull_request"]) await ctx.db.insert("agent_tasks", {
      user_id: ana, team_id: team, title: "Watch", prompt: "Watch", status: "scheduled", schedule_type: "event", event_filter: { event_type, repository: REPO }, created_at: 1, updated_at: 1,
    });
    await ctx.db.insert("agent_tasks", {
      user_id: ana, team_id: team, title: "Another repository", prompt: "Watch", status: "scheduled", schedule_type: "event", event_filter: { event_type: "pr_merged", repository: "acme/other" }, created_at: 1, updated_at: 1,
    });
    const task = await ctx.db.insert("tasks", {
      user_id: ana, team_id: team, workspace: `team:${team}`, short_id: "ct-5", title: "T", status: "open", priority: "medium", task_type: "task", source: "human", created_at: 1, updated_at: 1,
      landed: { sha: "d".repeat(40), at: Date.parse(at(35)), url: "u", repository: REPO, branch: "main" },
    });
    const row = (number: number, extra = {}) => ctx.db.insert("pull_requests", {
      team_id: team, github_pr_id: 1000 + number, repository: REPO, number, title: `PR ${number}`, body: "", state: "open", head_sha: "h", head_ref: `f${number}`, base_ref: "main",
      author_github_username: "ana", linked_session_ids: [], created_at: 1, updated_at: 1, ...extra,
    });
    const watching = await ctx.db.insert("conversations", { user_id: ana, team_id: team, agent_type: "claude_code", session_id: "s", status: "active", started_at: 1, updated_at: 1, message_count: 0, is_private: false });
    const one = await row(1, { shepherd_enabled: true, shepherd_conversation_id: watching, waiting_task_ids: [task] });
    await row(2, { state: "merged" });
    await row(5, { task_ids: [task] });
    await ctx.db.insert("review_comments", { pull_request_id: one, repository: REPO, github_comment_id: 70, content: "why?", resolved: false, created_at: 1, updated_at: 1 });
    await ctx.db.insert("github_webhook_events", { delivery_id: "arrived", event_type: "check_run", payload: "{}", processed: true, created_at: 1 });
  });
  const posts: string[] = [];
  const payloadOf = (d: Failed) => ({ action: d.action, repository: { full_name: REPO, default_branch: "main" }, sender: user, ...d.payload });
  const deliver = (d: Failed) => t.mutation(internal.githubWebhooks.storeWebhookEvent, { delivery_id: d.guid, event_type: d.event, action: d.action ?? undefined, payload: JSON.stringify(payloadOf(d)) });
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const { pathname } = new URL(url);
    const one = (listed ?? FAILED).find((d) => pathname.split("/")[4] === idOf(d));
    if (pathname.endsWith("/access_tokens")) return Response.json({ token: "t", expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
    const asked = pathname.match(/^\/repos\/acme\/app\/pulls\/(\d+)$/);
    if (asked && onGitHub !== "busy") return Response.json(onGitHub ?? pull(Number(asked[1])));
    if (!pathname.startsWith("/app/hook/")) return new Response("busy", { status: 503 });
    if (init?.method === "POST") {
      posts.push(one!.guid);
      if (arrives) await deliver(one!);
      return new Response("{}", { status: answer });
    }
    if (one) return Response.json({ id: 1, guid: one.guid, request: { headers: {}, payload: payloadOf(one) } });
    const second = new URL(url).searchParams.get("cursor") === "v1_2/=";
    const rows = (second ? (listed ?? FAILED).slice(6) : (listed ?? FAILED).slice(0, 6)).map((d) =>
      `{"id":${idOf(d)},"guid":"${d.guid}","delivered_at":"${at(d.minute)}","redelivery":false,"status":"Service Unavailable","status_code":503,"event":"${d.event}","action":${JSON.stringify(d.action)}}`);
    return new Response(`[${rows.join(",")}]`, { headers: second ? {} : { link: `<https://api.github.com/app/hook/deliveries?per_page=100&status=failure&cursor=v1_2%2F%3D>; rel="next"` } });
  }) as any;
  const run = (args: Record<string, unknown> = {}) => t.action(internal.githubMissedDeliveries.run, { since: at(38), poll_ms: 1, ...args } as any) as Promise<any>;
  const jobs = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).map((j) => `${j.name.split(":")[1]} ${(j.args[0] as any).event_type ?? ""}`.trim()));
  const process = (d: Failed) => t.run((ctx) => ctx.db.query("github_webhook_events").withIndex("by_delivery_id", (q) => q.eq("delivery_id", d.guid)).first())
    .then((event) => t.mutation(d.event === "pull_request" ? internal.githubWebhooks.processPRClosedEvent : internal.githubWebhooks.processReviewCommentEvent, { event_id: event!._id }));
  const all = (table: any) => t.run((ctx) => ctx.db.query(table).collect()) as Promise<any[]>;
  return { t, run, posts, jobs, deliver, process, all };
}
const byGuid = (guid: string) => FAILED.find((d) => d.guid === guid)!;

test("by default it counts by kind, lists what could be sent and why the rest is not, and sends nothing", async () => {
  const w = await world();
  const report = await w.run();
  expect(report).toMatchObject({
    pages: 2, whole_window: true, missed: 10, candidates: 9, outcomes: { "503 Service Unavailable": 13 },
    by_kind: { "pull_request.opened": { "over 48h": 2 }, push: { "over 48h": 1 }, "pull_request_review_comment.created": { "over 48h": 2 }, "pull_request.closed": { "over 48h": 5 } },
    installation_not_checkable: { "installation.deleted": 1 }, not_judged: 0,
    verdicts: {
      "pull_request.opened: already recorded": 1,
      "pull_request.opened: send": 1,
      "pull_request.closed: send": 2,
      "pull_request.closed: already recorded": 1,
      "pull_request.closed: its pull request is not stored": 1,
      "pull_request.closed: closed without merging, and may be open again": 1,
      "pull_request_review_comment.created: already recorded": 1,
      "pull_request_review_comment.created: send": 1,
    },
  });
  expect(report.list[1]).toBe(`${at(39)} ${REPO}#3 pull_request.opened: send`);
  expect(w.posts).toEqual([]);
  expect(await w.jobs()).toEqual([]);
});

test("it sends the oldest first, as many as asked, and a second run goes on with the rest", async () => {
  const w = await world();
  expect(await w.run({ send: 2 })).toMatchObject({ sent: [`opened ${REPO}#3 pull_request.opened`, `merge ${REPO}#1 pull_request.closed`] });
  expect(w.posts).toEqual(["opened", "merge"]);
  expect((await w.run({ send: 25 })).sent).toEqual([`landed-again ${REPO}#5 pull_request.closed`, `comment ${REPO}#1 pull_request_review_comment.created`]);
  expect((await w.run({ send: 25 })).sent).toEqual([]);
  expect(w.posts).toEqual(["opened", "merge", "landed-again", "comment"]);
  await expect(w.run({ send: 26 })).rejects.toThrow("up to 25");
});

test("it stops at the first that GitHub refuses or that is not stored", async () => {
  const refused = await world({ answer: 422, arrives: false });
  expect(await refused.run({ send: 5 })).toMatchObject({ sent: [], stopped: `opened (${REPO}#3): GitHub answered 422` });
  expect(refused.posts).toEqual(["opened"]);
  const lost = await world({ arrives: false });
  expect((await lost.run({ send: 5 })).stopped).toContain("not stored");
  expect(lost.posts).toEqual(["opened"]);
});

test("a resent delivery tells everyone once: arriving twice, it schedules and records nothing more", async () => {
  const w = await world();
  for (const d of [byGuid("merge"), byGuid("comment")]) {
    await w.deliver(d);
    await w.process(d);
  }
  const once = { jobs: await w.jobs(), events: await w.all("external_events"), comments: await w.all("review_comments"), tasks: await w.all("agent_tasks"), notes: await w.all("notifications") };
  expect(once.jobs.filter((j) => j.startsWith("matchTaskTriggers"))).toEqual(["matchTaskTriggers pull_request", "matchTaskTriggers pr_merged"]);
  expect(once.events.map((e) => e.kind).sort()).toEqual(["pr_merged", "pr_review_comment"]);
  for (const guid of ["merge", "comment"]) expect(await w.deliver(byGuid(guid))).toMatchObject({ duplicate: true });
  expect({ jobs: await w.jobs(), events: await w.all("external_events"), comments: await w.all("review_comments"), tasks: await w.all("agent_tasks"), notes: await w.all("notifications") }).toEqual(once);
});

test("a run that stops at its page limit says where, and the next one reads on from there", async () => {
  const w = await world();
  const all = await w.run();
  const newer = await w.run({ pages: 1 });
  expect(newer).toMatchObject({ pages: 1, whole_window: false, older: "v1_2/=" });
  const older = await w.run({ from: newer.older });
  expect(older).toMatchObject({ pages: 1, whole_window: true });
  expect(older.older).toBeUndefined();
  expect(newer.missed + older.missed).toBe(all.missed);
  expect([...newer.list, ...older.list].sort()).toEqual([...all.list].sort());
});

test("skips use up nothing: a send goes on past them, and what there was no time to judge is counted", async () => {
  listed = [closed("merge", 50, merged(1)), ...Array.from({ length: 230 }, (_, i) => closed(`known-${i}`, 45, merged(2)))];
  const w = await world();
  expect(await w.run()).toMatchObject({ candidates: 231, not_judged: 0, verdicts: { "pull_request.closed: send": 1, "pull_request.closed: already recorded": 230 } });
  expect(await w.run({ judge_ms: 0 })).toMatchObject({ candidates: 231, not_judged: 231, list: [] });
  expect((await w.run({ send: 5 })).sent).toEqual([`merge ${REPO}#1 pull_request.closed`]);
});

test("the count says whom a merge reaches: triggers, sessions, cards, tasks and people", async () => {
  const w = await world();
  await w.t.run(async (ctx: any) => {
    const [ana] = await ctx.db.query("users").collect();
    const [task] = await ctx.db.query("tasks").collect();
    const [session] = await ctx.db.query("conversations").collect();
    const pr = (await ctx.db.query("pull_requests").collect()).find((p: any) => p.number === 1);
    await ctx.db.patch(ana._id, { clear_sessions_on_pr: "merged", clear_sessions_on_pr_at: 1 });
    await ctx.db.insert("pull_request_sessions", { pull_request_id: pr._id, conversation_id: session._id, tier: "committed", created_at: 1 });
    await ctx.db.patch(task._id, { status: "in_review", review_verdict: { verdict: "approve", at: 1, waits: true } });
    const card = await ctx.db.insert("session_decisions", { user_id: ana._id, conversation_id: session._id, session_id: "s", question: "Ship?", options: [], status: "pending", blocking: true, created_at: 1 });
    await ctx.db.insert("workflow_runs", { user_id: ana._id, status: "paused", gate_decision_id: card, node_statuses: [], pr: { repository: REPO, number: 1, first_head_sha: "h", head_sha: "h", at: 1 }, created_at: Date.now(), updated_at: Date.now() });
    await ctx.db.patch(pr._id, { task_ids: [task._id], approval: { captain_revert: true } });
  });
  // The other merge, #5, fires the same two triggers and closes the same task; the opened one fires one of them, and the other if it has merged by now; the comment wakes the session watching #1.
  expect((await w.run()).at_most).toEqual({
    trigger_firings: 6, triggers_fired: 2, waiting_tasks_settled: 1, sessions_closed: 1, sessions_told_a_run_ended: 1, cards_withdrawn: 1, tasks_closed: 1, engineers_notified: 1, sessions_woken: 1,
  });
  expect(w.posts).toEqual([]);
});

test("the count says whom an opened reaches: a public comment for a session on its branch, and all a merge reaches", async () => {
  listed = [{ guid: "opened", minute: 45, event: "pull_request", action: "opened", payload: { pull_request: pull(3, { title: "Fix (ct-5)" }) } }];
  onGitHub = pull(3, { title: "Fix (ct-5)" });
  const w = await world();
  expect((await w.run()).at_most).toEqual({ trigger_firings: 2, triggers_fired: 2 });
  await w.t.run(async (ctx: any) => {
    const [ana] = await ctx.db.query("users").collect();
    const [task] = await ctx.db.query("tasks").collect();
    const [session] = await ctx.db.query("conversations").collect();
    await ctx.db.patch(ana._id, { github_username: "ana", clear_sessions_on_pr: "merged", clear_sessions_on_pr_at: 1 });
    await ctx.db.patch(session._id, { git_branch: "f3" });
    await ctx.db.patch(task._id, { status: "in_review", review_verdict: { verdict: "approve", at: 1, waits: true } });
    await ctx.db.insert("workflow_runs", { user_id: ana._id, status: "failed", node_statuses: [], pr: { repository: REPO, number: 3, first_head_sha: "h", head_sha: "h", at: 1 }, created_at: Date.now(), updated_at: Date.now() });
  });
  expect((await w.run()).at_most).toMatchObject({ github_comments_posted: 1, sessions_closed: 1, tasks_closed: 1 });
  expect(w.posts).toEqual([]);
});

test("an opened is judged on the pull request as GitHub has it now, as the resend stores it", async () => {
  listed = [{ guid: "opened", minute: 45, event: "pull_request", action: "opened", payload: { pull_request: pull(3) } }];
  onGitHub = { ...merged(3), title: "Fix (ct-5)" };
  const w = await world();
  await w.t.run(async (ctx: any) => {
    const [ana] = await ctx.db.query("users").collect();
    await ctx.db.patch(ana._id, { github_username: "ana" });
    const [task] = await ctx.db.query("tasks").collect();
    await ctx.db.patch(task._id, { status: "in_review", review_verdict: { verdict: "approve", at: 1, waits: true } });
  });
  expect((await w.run()).at_most).toMatchObject({ tasks_closed: 1 });
  // GitHub not answering is said, and nothing is sent on a guess.
  onGitHub = "busy";
  expect(await w.run({ send: 1 })).toMatchObject({ sent: [], verdicts: { "pull_request.opened: could not be read": 1 }, stopped: expect.stringContaining("could not be read") });
  expect(w.posts).toEqual([]);
});

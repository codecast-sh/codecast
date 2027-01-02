// A shepherd trigger that moves to another session starts over there: its text is built again for the new session's owner, and
// what the last run reported stays with the session that ran it. Through the real functions, with a private home session.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { TOKEN, world } from "./workQueue.testkit";

const T = Date.UTC(2030, 0, 7, 12), MIN = 60_000;
afterEach(() => setSystemTime());

async function setup() {
  setSystemTime(new Date(T));
  const w = await world();
  const home = await w.conv("movea01", { message_count: 3, is_private: true, team_id: w.team });
  const ids = await w.t.run(async (ctx) => {
    await ctx.db.patch(w.user, { github_username: "ada-gh" } as any);
    const bob = await ctx.db.insert("users", { name: "Bob", github_username: "bob-gh" } as any);
    await ctx.db.insert("team_memberships", { user_id: bob, team_id: w.team, role: "member", joined_at: 1 } as any);
    await ctx.db.insert("api_tokens", { user_id: bob, token_hash: await hashToken("bob-token"), name: "b", created_at: T, last_used_at: T } as any);
    const next = await ctx.db.insert("conversations", { user_id: bob, agent_type: "claude_code", session_id: "s-bob", short_id: "bobses1", title: "Bob", project_path: "/repo", started_at: T, updated_at: T, message_count: 3, status: "active", is_private: false, team_id: w.team } as any);
    const own = await ctx.db.insert("tasks", { user_id: w.user, workspace: `user:${w.user}`, short_id: "ct-9001", title: "Plan the week", status: "open", priority: "medium", task_type: "task", source: "human", created_at: T, updated_at: T, attempt_count: 0, retry_count: 0, max_retries: 3 } as any);
    const pr = await ctx.db.insert("pull_requests", {
      team_id: w.team, github_pr_id: 1, repository: "open/repo", number: 1, title: "Change 1", body: "", state: "open", head_ref: "b1", base_ref: "main", head_sha: "abcdef1234567890",
      author_github_username: "zed", linked_session_ids: [], task_ids: [own], files: [], commits: [], created_at: 1, updated_at: 1, shepherd_conversation_id: home, shepherd_enabled: true,
    } as any);
    await ctx.db.insert("review_comments", { pull_request_id: pr, repository: "open/repo", content: "please rename this", resolved: false, created_at: T, author_github_username: "carl", author_association: "MEMBER", github_comment_id: 9 } as any);
    return { bob, next, pr };
  });
  const task = async () => { const p: any = await w.t.run((c) => c.db.get(ids.pr)); return (await w.t.run((c) => c.db.get(p.shepherd_task_id))) as any; };
  await w.t.mutation(internal.prShepherd.wake, { pr_id: ids.pr, reason: "issue_comment_created" });
  const asBob = w.t.withIdentity({ subject: `${ids.bob}|session` });
  // A session of the same owner that the whole team reads.
  const open = await w.conv("moveopen", { message_count: 3, is_private: false, team_id: w.team });
  const moveToOpen = () => w.t.withIdentity({ subject: `${w.user}|session` }).mutation(api.prShepherd.setShepherd, { pr_id: ids.pr, conversation_id: open, enabled: true });
  const move = () => asBob.mutation(api.prShepherd.setShepherd, { pr_id: ids.pr, conversation_id: ids.next, enabled: true });
  return { ...w, ...ids, home, task, asBob, move, moveToOpen };
}

/** The daemon claims the trigger, sends its message and reports the run. */
async function ranOnce(s: Awaited<ReturnType<typeof setup>>) {
  const t = await s.task();
  const claim: any = await s.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: t._id, daemon_id: "d1", delivery_protocol: "claim-v1" });
  setSystemTime(new Date(T + MIN));
  await s.t.mutation(api.pendingMessages.sendMessageToSession, { api_token: TOKEN, conversation_id: s.home, origin: "scheduler", content: `<scheduled-task title="x" task-id="${t._id}">Look</scheduled-task>`, trigger_claim: { task_id: t._id, generation: claim.firing_generation, daemon_id: "d1" } });
  expect(await s.t.mutation(api.agentTasks.completeTaskRun, { api_token: TOKEN, task_id: t._id, daemon_id: "d1", firing_generation: claim.firing_generation, summary: "Renamed it" })).toBe(true);
  return t;
}

test("moved with a wake still waiting: the new session gets that wake, built for its own owner", async () => {
  const s = await setup();
  const before = await s.task();
  expect(before.prompt).toContain("Plan the week");
  await s.move();
  const after = await s.task();
  expect([after.user_id, after.status, after.run_at]).toEqual([s.bob, "scheduled", before.run_at]);
  expect(after.prompt).toContain("please rename this");
  expect(after.prompt).not.toContain("Plan the week");
});

test("moved after a run: the text starts over and the run's report stays behind", async () => {
  const s = await setup();
  const t = await ranOnce(s);
  expect((await s.task()).last_run_summary).toBe("Renamed it");
  await s.move();
  const seen: any = await s.asBob.query(api.agentTasks.webGet, { id: t._id });
  expect(seen.prompt).toContain("open/repo PR #1");
  expect(seen.prompt).not.toContain("Plan the week");
  expect(seen.last_run_summary).toBeUndefined();
  expect(seen.run_at).toBeUndefined();
});

test("moved: the summary is the fixed one, and the history leaves out the prompts codecast wrote", async () => {
  const s = await setup();
  const t = await s.task();
  const summary = "Wakes this session when its pull request needs it.";
  expect(t.display_summary).toBe(summary);
  await s.t.run((ctx) => ctx.db.patch(t._id, { display_summary: "Watches Plan the week", display_title: "Plan the week" } as any));
  const asAda = s.t.withIdentity({ subject: `${s.user}|session` });
  await asAda.mutation(api.agentTasks.webPause, { task_id: t._id });
  await asAda.mutation(api.agentTasks.webResume, { task_id: t._id });
  await s.move();
  const seen: any = await s.asBob.query(api.agentTasks.webGet, { id: t._id });
  expect(JSON.stringify(seen)).not.toContain("Plan the week");
  expect((await s.task()).display_summary).toBe(summary);
  const history: any = await s.t.query(api.agentTasks.listRevisions, { api_token: "bob-token", task_id: t._id });
  expect(history.revisions.length).toBeGreaterThan(0);
  expect(JSON.stringify(history)).not.toContain("Plan the week");
});

for (const when of ["before", "after"] as const) {
  test(`rescheduled ${when} the move, so it no longer waits for its pull request: the history still leaves those prompts out`, async () => {
    const s = await setup();
    const t = await s.task();
    const asAda = s.t.withIdentity({ subject: `${s.user}|session` });
    const reschedule = (as: typeof asAda) => as.mutation(api.agentTasks.webUpdate, { task_id: t._id, schedule_type: "recurring", interval_ms: 60 * MIN });
    await asAda.mutation(api.agentTasks.webPause, { task_id: t._id });
    await asAda.mutation(api.agentTasks.webResume, { task_id: t._id });
    if (when === "before") {
      expect(await reschedule(asAda)).toBe(true);
      await asAda.mutation(api.agentTasks.webUpdate, { task_id: t._id, max_runtime_ms: 5 * MIN });
    }
    await s.move();
    if (when === "after") expect(await reschedule(s.asBob)).toBe(true);
    const history = async (before?: number): Promise<any> => await s.t.query(api.agentTasks.listRevisions, { api_token: "bob-token", task_id: t._id, before });
    const all = await history();
    expect(all.revisions.length).toBeGreaterThan(1);
    expect(JSON.stringify(all)).not.toContain("Plan the week");
    expect(JSON.stringify(await history(all.edit_count))).not.toContain("Plan the week");
  });
}

test("moved to a session of the same owner that the team reads: the text and the report start over", async () => {
  const s = await setup();
  const t = await ranOnce(s);
  expect(await s.asBob.query(api.agentTasks.webGet, { id: t._id })).toBeNull();
  await s.moveToOpen();
  const seen: any = await s.asBob.query(api.agentTasks.webGet, { id: t._id });
  expect(seen.prompt).toContain("please rename this");
  expect(seen.prompt).not.toContain("Plan the week");
  expect(seen.last_run_summary).toBeUndefined();
});

test("a session the team reads: every wake names the team's task and leaves out the new owner's personal one", async () => {
  const s = await setup();
  await s.t.run(async (ctx) => {
    const row = { status: "open", priority: "medium", task_type: "task", source: "human", created_at: T, updated_at: T, attempt_count: 0, retry_count: 0, max_retries: 3 };
    const own = await ctx.db.insert("tasks", { ...row, user_id: s.bob, workspace: `user:${s.bob}`, short_id: "ct-9002", title: "Book the dentist" } as any);
    const shared = await ctx.db.insert("tasks", { ...row, user_id: s.bob, team_id: s.team, workspace: `team:${s.team}`, short_id: "ct-9003", title: "Rename the helper" } as any);
    await ctx.db.patch(s.pr, { task_ids: [own, shared] } as any);
  });
  await s.move();
  const asAda = s.t.withIdentity({ subject: `${s.user}|session` });
  const read = async () => ((await asAda.query(api.agentTasks.webGet, { id: (await s.task())._id })) as any).prompt as string;
  expect(await read()).toContain("Rename the helper");
  expect(await read()).not.toContain("Book the dentist");
  await s.t.mutation(internal.prShepherd.wake, { pr_id: s.pr, reason: "issue_comment_created" });
  expect(await read()).toContain("Rename the helper");
  expect(await read()).not.toContain("Book the dentist");
});

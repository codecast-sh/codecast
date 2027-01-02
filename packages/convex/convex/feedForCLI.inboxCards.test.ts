// `cast sessions -g` / `--team` lists the inbox's own cards. On 2026-11-28, 18
// of the 23 sessions it filed under NEEDS YOU or DONE were a lead's workers
// (render graders, reviewers that had already reported) and workflow runs' own
// logs, which the web inbox never lists and `cast kill` cannot touch. The rows
// below copy the shape of those sessions (jx75xd0, jx75ghp, jx70b2c).
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { hashToken } from "@platform/auth/convex";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";

const token = "c".repeat(64);

async function seed() {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx) => {
    const now = Date.now();
    const me = await ctx.db.insert("users", { name: "Me", email: "me@x.com" } as any);
    await ctx.db.insert("api_tokens", { user_id: me, token_hash: await hashToken(token), name: "cli", created_at: now, last_used_at: now } as any);
    const team = await ctx.db.insert("teams", { name: "T", created_at: now, invite_code: "t" });
    await ctx.db.insert("team_memberships", { user_id: me, team_id: team, role: "member", joined_at: 0, visibility: "full" } as any);
    const conv = (title: string, extra: Record<string, unknown> = {}) => ctx.db.insert("conversations", {
      user_id: me, team_id: team, is_private: false, agent_type: "claude_code", session_id: title, title,
      started_at: now - 3_600_000, updated_at: now - 600_000, message_count: 30, status: "active",
      last_message_role: "assistant", ...extra,
    } as any);
    // A lead whose finished turn nobody classified: a real inbox card.
    const lead = await conv("lead", { status: "completed" });
    // A Task-tool grader: graded one image, printed JSON, ended without a pin.
    await conv("grader", { is_subagent: true, parent_conversation_id: lead, runs_in_parent: true, status: "completed", session_id: "agent-a9b311a6564e3e507" });
    // A `cast spawn --subagent` reviewer that reported to its lead and pinned done.
    await conv("reviewer", { is_subagent: true, parent_conversation_id: lead, spawned_by_conversation_id: lead, thread_state_status: "done", thread_state: "Reported to the lead", thread_state_at: now - 2000 });
    // A card the person stashed, still waiting on an answer.
    await conv("stashed", { inbox_stashed_at: now - 1000 });
    // A change run's own log: only `__wf` node events, finished at Live.
    const workflow_id = await ctx.db.insert("workflows", { user_id: me, name: "change", slug: "change", nodes: [], edges: [], created_at: now, updated_at: now } as any);
    const run = await ctx.db.insert("workflow_runs", { user_id: me, workflow_id, status: "completed", node_statuses: [], created_at: now, updated_at: now } as any);
    await conv("change", { is_workflow_primary: true, workflow_run_id: run, status: "completed", session_id: `wf-${run}` });
  });
  return t;
}

const titles = (feed: any) => (feed.conversations ?? []).map((c: any) => c.title).sort();

test("cast sessions -g lists a lead's workers and a run's log nowhere, NEEDS YOU and DONE included", async () => {
  const t = await seed();
  for (const state of [undefined, "needs_input", "done"]) {
    const feed: any = await t.query(api.conversations.feedForCLI, { api_token: token, all_teams: true, mine_only: true, limit: 200, state, inbox_cards: true });
    expect(feed.error).toBeUndefined();
    expect(titles(feed)).toEqual(state === "done" ? [] : ["lead"]);
  }
});

test("cast feed still shows workers and run logs, each with its own state: it is a record of activity, not the inbox", async () => {
  const t = await seed();
  const feed: any = await t.query(api.conversations.feedForCLI, { api_token: token, all_teams: true, mine_only: true, limit: 200 });
  const states = Object.fromEntries((feed.conversations ?? []).map((c: any) => [c.title, c.work_state]));
  expect(states).toEqual({ lead: "needs_input", grader: "needs_input", reviewer: "done", stashed: "needs_input", change: "needs_input" });
});

// Both were hardcoded false in the team listing, so a session with an open
// question or a machine that stopped answering read as healthy there.
test("a row says whether a question is open on it and whether its machine stopped answering", async () => {
  const t = await seed();
  await t.run(async (ctx) => {
    const now = Date.now();
    const lead = (await ctx.db.query("conversations").collect()).find((c) => c.title === "lead")!;
    await ctx.db.patch(lead._id, { status: "active", updated_at: now });
    await ctx.db.insert("managed_sessions", { session_id: "lead", user_id: lead.user_id, conversation_id: lead._id, pid: 1, started_at: now, last_heartbeat: now, agent_status: "permission_blocked", agent_status_updated_at: now } as any);
    await ctx.db.insert("messages", { conversation_id: lead._id, role: "assistant", content: "", timestamp: now, tool_calls: [{ id: "q", name: "AskUserQuestion", input: "{}" }] } as any);
    await ctx.db.insert("conversations", { ...Object.fromEntries(Object.entries(lead).filter(([k]) => !k.startsWith("_"))), title: "silent", session_id: "silent", status: "active", updated_at: now - 600_000, last_message_role: "user", has_pending_messages: true } as any);
  });
  const feed: any = await t.query(api.conversations.feedForCLI, { api_token: token, all_teams: true, mine_only: true, limit: 200, inbox_cards: true });
  const facts = Object.fromEntries(feed.conversations.map((c: any) => [c.title, [c.awaiting_input, c.is_unresponsive]]));
  expect(facts).toEqual({ lead: [true, false], silent: [false, true] });
});

test("on a team session the caller's own stash counts, not the row's", async () => {
  const t = await seed();
  await t.run(async (ctx) => {
    const now = Date.now();
    const rows = await ctx.db.query("conversations").collect();
    const [lead, stashed] = ["lead", "stashed"].map((title) => rows.find((c) => c.title === title)!);
    for (const c of [lead, stashed]) {
      await ctx.db.patch(c._id, { team_owner_team_id: c.team_id } as any);
      await ctx.db.insert("session_team_owners", { conversation_id: c._id, team_id: c.team_id, added_at: now, added_by: c.user_id } as any);
    }
    await ctx.db.insert("session_viewer_triage", { user_id: lead.user_id, conversation_id: lead._id, inbox_stashed_at: now, updated_at: now } as any);
  });
  const feed: any = await t.query(api.conversations.feedForCLI, { api_token: token, all_teams: true, mine_only: true, limit: 200, inbox_cards: true });
  expect(titles(feed)).toEqual(["stashed"]);
});

test("a teammate's session the caller stashed stays out, and -a lists every stashed row again", async () => {
  const t = await seed();
  await t.run(async (ctx) => {
    const lead: any = (await ctx.db.query("conversations").collect()).find((c) => c.title === "lead")!;
    const mate = await ctx.db.insert("users", { name: "Mate", email: "mate@x.com" } as any);
    await ctx.db.insert("team_memberships", { user_id: mate, team_id: lead.team_id, role: "member", joined_at: 0, visibility: "full" } as any);
    for (const title of ["theirs", "theirs stashed"]) {
      await ctx.db.insert("conversations", { ...Object.fromEntries(Object.entries(lead).filter(([k]) => !k.startsWith("_"))), user_id: mate, title, session_id: title, short_id: title.length > 6 ? "jx7hide" : "jx7show", team_visibility: "full" } as any);
    }
  });
  const list = async (extra: Record<string, unknown> = {}) => titles(await t.query(api.conversations.feedForCLI, { api_token: token, all_teams: true, limit: 200, inbox_cards: true, ...extra }));
  expect(await list()).toEqual(["lead", "theirs", "theirs stashed"]);
  const id = await t.run(async (ctx) => (await ctx.db.query("conversations").collect()).find((c) => c.title === "theirs stashed")!._id);
  await t.mutation(api.conversations.cliSetSessionVisibility, { api_token: token, session: id, action: "dismiss" });
  expect(await t.run(async (ctx) => (await ctx.db.query("inbox_hides").collect()).length)).toBe(1);
  expect(await list()).toEqual(["lead", "theirs"]);
  expect(await list({ show_all: true })).toEqual(["lead", "stashed", "theirs", "theirs stashed"]);
});

test("a worker its lead's stash rides along with stays out too", async () => {
  const t = await seed();
  await t.run(async (ctx) => {
    const lead: any = (await ctx.db.query("conversations").collect()).find((c) => c.title === "stashed")!;
    await ctx.db.insert("conversations", { ...Object.fromEntries(Object.entries(lead).filter(([k]) => !k.startsWith("_") && k !== "inbox_stashed_at")), title: "rider", session_id: "rider", spawned_by_conversation_id: lead._id, agent_team_name: "crew", agent_name: "rider", inbox_stash_ride: lead.inbox_stashed_at } as any);
  });
  const feed: any = await t.query(api.conversations.feedForCLI, { api_token: token, all_teams: true, mine_only: true, limit: 200, inbox_cards: true });
  expect(titles(feed)).toEqual(["lead"]);
});

test("the live and hibernated filters, and live_only, read each row's own live session", async () => {
  const t = await seed();
  await t.run(async (ctx) => {
    const now = Date.now();
    const rows = await ctx.db.query("conversations").collect();
    const beat = (title: string, agent_status: string) => {
      const c = rows.find((r) => r.title === title)!;
      return ctx.db.insert("managed_sessions", { session_id: title, user_id: c.user_id, conversation_id: c._id, pid: 1, started_at: now, last_heartbeat: now, agent_status, agent_status_updated_at: now } as any);
    };
    await beat("lead", "working");
    await beat("reviewer", "hibernated");
  });
  const feed = (args: Record<string, unknown>) => t.query(api.conversations.feedForCLI, { api_token: token, all_teams: true, mine_only: true, limit: 200, ...args });
  expect(titles(await feed({ state: "live" }))).toEqual(["lead"]);
  expect(titles(await feed({ live_only: true }))).toEqual(["lead"]);
  expect(titles(await feed({ state: "hibernated" }))).toEqual(["reviewer"]);
  const all: any = await feed({});
  expect(all.conversations.filter((c: any) => c.is_live).map((c: any) => c.title)).toEqual(["lead"]);
});

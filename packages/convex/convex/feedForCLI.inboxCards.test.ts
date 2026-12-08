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
  expect(states).toEqual({ lead: "needs_input", grader: "needs_input", reviewer: "done", change: "needs_input" });
});

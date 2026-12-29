// A card tied to a run speaks for that run: its Ship approves the run's change
// and its Revise takes the approvals back (changeApprovalRows.settleCardApproval).
// So only the account driving the run ties one to it.
// Run: bun test convex/sessionDecisions.runCard.test.ts
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { askCore } from "./sessionDecisions";
import { pauseAtGateCore } from "./workflow_runs";
import * as gateKit from "./workflow_runs.gate.testkit";

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx: any) => {
    const now = Date.now();
    const driver = await ctx.db.insert("users", { name: "Driver" });
    const mate = await ctx.db.insert("users", { name: "Mate" });
    for (const [u, tok] of [[driver, "driver-token"], [mate, "mate-token"]] as const) {
      await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(tok), name: "t", created_at: 1, last_used_at: 1 });
    }
    const team = await ctx.db.insert("teams", { name: "Team", invite_code: "run-card", created_at: now });
    for (const u of [driver, mate]) await ctx.db.insert("team_memberships", { team_id: team, user_id: u, role: "member", joined_at: now });
    const convOf = (user: any, sid: string) => ctx.db.insert("conversations", {
      user_id: user, team_id: team, agent_type: "claude_code", session_id: sid, started_at: now, updated_at: now, message_count: 1, is_private: false, status: "active",
    });
    await convOf(driver, "s-driver");
    await convOf(mate, "s-mate");
    const run = await ctx.db.insert("workflow_runs", { user_id: driver, status: "running", node_statuses: [], created_at: now, updated_at: now });
    return { driver, mate, run };
  });
  return { t, ...ids };
}

const ship = { question: "Ship it?", options: [{ label: "Ship" }, { label: "Revise" }], context_md: "x" };

test("a session cannot tie its card to a run another account drives", async () => {
  const w = await world();
  const theirs = await w.t.mutation(anyApi.sessionDecisions.ask, { api_token: "mate-token", session_id: "s-mate", ...ship, workflow_run_id: w.run });
  expect(theirs.error).toMatch(/not your run/i);
  expect(await w.t.run((ctx: any) => ctx.db.query("session_decisions").collect())).toEqual([]);
});

test("the account driving the run asks for it, and a card about no run is anyone's own", async () => {
  const w = await world();
  const own = await w.t.mutation(anyApi.sessionDecisions.ask, { api_token: "driver-token", session_id: "s-driver", ...ship, workflow_run_id: w.run });
  expect(own.error).toBeUndefined();
  expect((await w.t.run((ctx: any) => ctx.db.get(own.id))).workflow_run_id).toBe(w.run);
  const plain = await w.t.mutation(anyApi.sessionDecisions.ask, { api_token: "mate-token", session_id: "s-mate", ...ship });
  expect(plain.error).toBeUndefined();
});

test("a Ship from someone the card did not ask, given before the gate paused, is no answer: the station presents again", async () => {
  const { ctx, tables } = await gateKit.seed();
  const { HOST, RUN, TEAM } = gateKit;
  tables.conversations.push({ _id: "conversations_card", session_id: "sess-card", user_id: HOST, team_id: TEAM, message_count: 40 });
  await askCore(ctx, { userId: HOST }, { session_id: "sess-card", ...ship, blocking: true });
  tables.workflow_runs[0].node_statuses = [{ node_id: "card_write", status: "completed", session_id: "sess-card", started_at: 1 }];
  const choices = [{ key: "S", label: "[S] Ship", target: "ship" }, { key: "R", label: "[R] Revise", target: "revise" }];
  Object.assign(tables.session_decisions[0], { status: "answered", answer_index: 0, answered_by: { kind: "user", id: "users_out" }, asked_user_ids: [HOST], resolved_at: Date.now() + 1000 });
  expect(await pauseAtGateCore(ctx, { userId: HOST }, { run_id: RUN as any, node_id: "decide", prompt: "Ship this change?", choices, asker_session_id: "sess-card", asker: "card_write" })).toMatchObject({ present_again: true });
  expect(tables.workflow_runs[0].gate_response).toBeUndefined();
  expect(tables.session_decisions[0].gate_routed_at).toBeGreaterThan(0);
});

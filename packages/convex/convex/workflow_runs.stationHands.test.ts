// A station's hand ends with its station (workflow_runs.stopStationHands).
// AgentWatch trial, 2026-10-16: 39 hand processes were alive for 10 active
// runs, some for 12 hours, because a hand that settled was never stopped and
// the runner's own kill dismissed the card. The server stops a hand when the
// runner reports its node over and every hand the run still holds when the
// run ends; the stop keeps the card, and a running report stops nothing, so a
// resumed runner can wait on its hand again.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { cancelCore, updateProgress } from "./workflow_runs";
import { cliSetSessionVisibility, killConversation } from "./conversations";
import { hashToken } from "./apiTokens";

const T0 = 1_790_000_000_000;
const TOKEN = "station-hands-token";
const modules = {
  "./_generated/server.ts": () => import("./_generated/server"),
  "./workflow_runs.ts": () => import("./workflow_runs"),
};

async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Founder" } as any);
    await ctx.db.insert("api_tokens", { user_id: owner, token_hash: await hashToken(TOKEN), name: "cli", created_at: T0 } as any);
    const conv = (extra: Record<string, any>) => ctx.db.insert("conversations", { user_id: owner, agent_type: "claude_code", status: "active", started_at: T0, updated_at: T0, message_count: 4, ...extra } as any);
    const runLog = await conv({ session_id: "uuid-run", short_id: "jx7run0" });
    const propose = await conv({ session_id: "uuid-propose", short_id: "jx7prop", parent_conversation_id: runLog });
    const build = await conv({ session_id: "uuid-build", short_id: "jx7bild", parent_conversation_id: runLog });
    // A node session that is not one of this run's hands (a `claude -p` node's own session).
    const outside = await conv({ session_id: "uuid-outside", short_id: "jx7outs" });
    const run = await ctx.db.insert("workflow_runs", {
      user_id: owner, workflow_name: "agentwatch_trial", status: "running", primary_conversation_id: runLog,
      node_statuses: [
        { node_id: "propose", status: "running", session_id: "jx7prop", started_at: T0 },
        { node_id: "scan", status: "completed", session_id: "jx7outs", started_at: T0 },
      ],
      created_at: T0, updated_at: T0,
    } as any);
    return { owner, runLog, propose, build, outside, run };
  });
  return { t, ids };
}

// `cast kill` and, with the run named, the runner's own stop of its station's session.
const cliKill = (ctx: any, session: any, extra: Record<string, any> = {}) =>
  (cliSetSessionVisibility as any)._handler({ db: ctx.db, auth: { getUserIdentity: async () => null } }, { api_token: TOKEN, session: String(session), action: "kill", ...extra });

// A failed run schedules its follow-ups (flowStops followUpFailure), which are not this file's subject.
const scheduler = { runAfter: async () => {} };
const report = (t: any, run: any, extra: Record<string, any>) =>
  t.run((ctx: any) => (updateProgress as any)._handler({ db: ctx.db, scheduler }, { api_token: TOKEN, run_id: run, current_node_id: extra.node_id, ...extra }));

const state = (t: any, id: any) => t.run(async (ctx: any) => {
  const conv = await ctx.db.get(id);
  const kills = (await ctx.db.query("daemon_commands").collect()).filter((c: any) => c.command === "kill_session" && JSON.parse(c.args).conversation_id === String(id));
  return { killed: !!conv.inbox_killed_at, dismissed: !!conv.inbox_dismissed_at, status: conv.status, kills: kills.map((c: any) => JSON.parse(c.args)) };
});

describe("a station's hand ends with its station", () => {
  test("a running report stops nothing: a resumed runner waits on the hand again", async () => {
    const { t, ids } = await setup();
    await report(t, ids.run, { node_id: "propose", node_status: "running", session_id: "jx7prop" });
    expect((await state(t, ids.propose)).kills).toEqual([]);
  });

  test("the node's end stops its hand and keeps its card, the run's worktree left alone", async () => {
    const { t, ids } = await setup();
    await report(t, ids.run, { node_id: "propose", node_status: "completed", outcome: "success", session_id: "jx7prop" });
    const propose = await state(t, ids.propose);
    expect(propose).toMatchObject({ killed: true, dismissed: false, status: "completed" });
    expect(propose.kills).toEqual([expect.objectContaining({ session_id: "uuid-propose", cause: "station_ended", keep_workspace: true })]);
    // Only that station's hand: the other station is still running.
    expect((await state(t, ids.build)).kills).toEqual([]);
  });

  test("a timed-out station's failed report stops its hand the same way", async () => {
    const { t, ids } = await setup();
    await report(t, ids.run, { node_id: "propose", node_status: "failed", outcome: "failure", session_id: "jx7prop" });
    expect((await state(t, ids.propose)).killed).toBe(true);
  });

  test("the run's end stops every hand it still holds, once, and never a session outside the run", async () => {
    const { t, ids } = await setup();
    await report(t, ids.run, { node_id: "propose", node_status: "completed", outcome: "success", session_id: "jx7prop" });
    await report(t, ids.run, { node_id: "build", node_status: "running", session_id: "jx7bild" });
    await report(t, ids.run, { node_id: "build", node_status: "failed", run_status: "failed", fail_reason: "the runner was stopped (SIGINT) at build" });
    expect((await state(t, ids.build)).killed).toBe(true);
    expect((await state(t, ids.propose)).kills).toHaveLength(1);
    expect(await state(t, ids.outside)).toMatchObject({ killed: false, kills: [] });
  });

  test("a cancelled run stops the hand it was waiting on", async () => {
    const { t, ids } = await setup();
    await t.run(async (ctx: any) => cancelCore({ db: ctx.db }, await ctx.db.get(ids.run), T0 + 10));
    expect((await state(t, ids.propose)).killed).toBe(true);
    expect((await t.run((ctx: any) => ctx.db.get(ids.run))).status).toBe("failed");
  });
});

// What a driver starts with `cast spawn --subagent` has a process of its own. The station's end leaves it running, its
// triggers and queue kept; only what runs inside the driver, and the driver's team, ends with it.
describe("a station's end leaves the sessions its driver started running", () => {
  const TRIGGERS = [
    { status: "scheduled", schedule_type: "once" },
    { status: "scheduled", schedule_type: "recurring", interval_ms: 3_600_000 },
    { status: "paused", schedule_type: "event" },
  ];
  const KEPT = { killed: false, dismissed: false, status: "active", kills: 0, triggers: ["scheduled", "scheduled", "paused"], messages: ["pending"] };
  const TAKEN = { killed: true, dismissed: true, status: "completed", kills: 1, triggers: ["completed", "completed", "completed"], messages: ["cancelled"] };

  async function driven() {
    const { t, ids } = await setup();
    const nested = await t.run(async (ctx) => {
      const child = async (name: string, extra: Record<string, any>) => {
        const id = await ctx.db.insert("conversations", { user_id: ids.owner, agent_type: "claude_code", status: "active", started_at: T0, updated_at: T0, message_count: 4, session_id: `uuid-${name}`, short_id: `jx7${name}`, ...extra } as any);
        for (const trigger of TRIGGERS) await ctx.db.insert("agent_tasks", { user_id: ids.owner, originating_conversation_id: id, title: name, prompt: "Check the result", run_at: T0 + 60_000, created_at: T0, updated_at: T0, ...trigger } as any);
        await ctx.db.insert("pending_messages", { conversation_id: id, from_user_id: ids.owner, owner_user_id: ids.owner, content: "Go on", status: "pending", created_at: T0, retry_count: 0 } as any);
        return id;
      };
      const spawned = { parent_conversation_id: ids.propose, spawned_by_conversation_id: ids.propose, is_subagent: true, runs_in_parent: false };
      return {
        workers: [await child("wrk1", spawned), await child("wrk2", spawned), await child("wrk3", { parent_conversation_id: ids.propose, is_subagent: true })],
        inside: await child("insd", { parent_conversation_id: ids.propose, is_subagent: true, session_id: "agent-a1b2c3" }),
        teammate: await child("team", { spawned_by_conversation_id: ids.propose, agent_team_name: "crew", agent_name: "tester" }),
      };
    });
    const held = async (id: any) => {
      const { kills, ...row } = await state(t, id);
      return t.run(async (ctx) => ({
        ...row,
        kills: kills.length,
        triggers: (await ctx.db.query("agent_tasks").collect()).filter((a) => a.originating_conversation_id === id).map((a) => a.status as string),
        messages: (await ctx.db.query("pending_messages").collect()).filter((m) => m.conversation_id === id).map((m) => m.status as string),
      }));
    };
    const workers = () => Promise.all(nested.workers.map(held));
    return { t, ids, ...nested, held, workers };
  }

  const ENDS: Array<[string, (t: any, ids: any) => Promise<unknown>]> = [
    ["a station that times out", (t, ids) => report(t, ids.run, { node_id: "propose", node_status: "failed", outcome: "failure", session_id: "jx7prop" })],
    ["a station that completes", (t, ids) => report(t, ids.run, { node_id: "propose", node_status: "completed", outcome: "success", session_id: "jx7prop" })],
    ["a run that fails", (t, ids) => report(t, ids.run, { node_id: "propose", node_status: "failed", run_status: "failed", fail_reason: "the runner was stopped" })],
    ["a run that is cancelled", (t, ids) => t.run(async (ctx: any) => cancelCore({ db: ctx.db }, await ctx.db.get(ids.run), T0 + 10))],
    ["a station its runner stops before it reports it", async (t, ids) => {
      await t.run((ctx: any) => cliKill(ctx, ids.propose, { run_id: String(ids.run) }));
      await report(t, ids.run, { node_id: "propose", node_status: "failed", outcome: "failure", session_id: "jx7prop" });
    }],
  ];

  for (const [name, end] of ENDS) {
    test(`${name}: every spawned session keeps running with its triggers and its queue`, async () => {
      const w = await driven();
      await end(w.t, w.ids);
      expect((await state(w.t, w.ids.propose)).killed).toBe(true);
      expect(await w.workers()).toEqual([KEPT, KEPT, KEPT]);
    });

    test(`${name}: a subagent inside the driver's process and a teammate end with it`, async () => {
      const w = await driven();
      await end(w.t, w.ids);
      expect(await w.held(w.inside)).toEqual(TAKEN);
      expect(await w.held(w.teammate)).toEqual(TAKEN);
    });
  }

  test("a report that comes twice changes nothing for them", async () => {
    const w = await driven();
    for (let i = 0; i < 2; i++) await ENDS[0][1](w.t, w.ids);
    await ENDS[2][1](w.t, w.ids);
    expect(await w.workers()).toEqual([KEPT, KEPT, KEPT]);
  });

  const KILLS: Array<[string, (ctx: any, ids: any) => Promise<unknown>]> = [
    ["a kill of the driver", (ctx, ids) => killConversation({ db: ctx.db }, ids.owner, { conversation_id: ids.propose, mark_completed: true }, { by: { user_id: ids.owner } })],
    ["a kill of the driver from the command line", (ctx, ids) => cliKill(ctx, ids.propose)],
  ];
  for (const [name, kill] of KILLS) {
    test(`${name} takes every nested session and its triggers with it`, async () => {
      const w = await driven();
      await w.t.run((ctx: any) => kill(ctx, w.ids));
      expect([...await w.workers(), await w.held(w.inside), await w.held(w.teammate)]).toEqual([TAKEN, TAKEN, TAKEN, TAKEN, TAKEN]);
    });
  }
});

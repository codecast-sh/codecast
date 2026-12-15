// Parking a decision (decisionSnooze snoozeCore through the snoozeDecision side effect): a person sets an open
// decision aside with a note on what it waits for, until a time or until a task, plan or another decision finishes.
// It leaves their queue, keeps its note, and comes back when the thing finishes through whichever mutation closes it
// (lib/decisionParkWake in the db wrapper). Agents read the park on `cast decide ls`/`show`.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";

setDefaultTimeout(60_000);

const NOW = Date.now();
const TOKEN = "decision-park-token";
const BEA_TOKEN = "decision-park-bea-token";

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const ada = await ctx.db.insert("users", { name: "Ada" } as any);
    await ctx.db.insert("api_tokens", { user_id: ada, token_hash: await hashToken(TOKEN), name: "cli", created_at: NOW, last_used_at: NOW } as any);
    const acme = await ctx.db.insert("teams", { name: "Acme", created_at: NOW } as any);
    await ctx.db.insert("team_memberships", { user_id: ada, team_id: acme, role: "member", joined_at: 1 } as any);
    // A teammate also asked the decisions, who cannot read Ada's private task.
    const bea = await ctx.db.insert("users", { name: "Bea" } as any);
    await ctx.db.insert("api_tokens", { user_id: bea, token_hash: await hashToken(BEA_TOKEN), name: "cli", created_at: NOW, last_used_at: NOW } as any);
    await ctx.db.insert("team_memberships", { user_id: bea, team_id: acme, role: "member", joined_at: 1 } as any);
    const conv = await ctx.db.insert("conversations", {
      user_id: ada, team_id: acme, agent_type: "claude_code", session_id: "s1", short_id: "jx7park", title: "asking",
      started_at: NOW, updated_at: NOW, message_count: 1, is_private: false, team_visibility: "full", status: "active",
    } as any);
    const ask = async (short_id: string, question: string) => {
      const id = await ctx.db.insert("session_decisions", {
        conversation_id: conv, session_id: "s1", user_id: ada, asked_user_ids: [ada, bea], short_id, question,
        options: [{ label: "Yes" }, { label: "No" }], blocking: true, status: "pending", created_at: NOW,
      } as any);
      await ctx.db.insert("decision_inbox", { decision_id: id, user_id: ada, status: "pending", created_at: NOW } as any);
      return id;
    };
    const sd1 = await ask("sd-1", "Raise the price?");
    const sd2 = await ask("sd-2", "Run the pricing experiment?");
    const task = await ctx.db.insert("tasks", { short_id: "ct-1", title: "Pricing experiment", status: "open", task_type: "task", priority: "medium", source: "human", user_id: ada, team_id: acme, workspace: `team:${acme}`, created_at: NOW, updated_at: NOW } as any);
    const plan = await ctx.db.insert("plans", { short_id: "pl-1", title: "Pricing rollout", status: "active", source: "human", user_id: ada, team_id: acme, workspace: `team:${acme}`, created_at: NOW, updated_at: NOW } as any);
    await ctx.db.insert("tasks", { short_id: "ct-2", title: "Ada's private pricing memo", status: "open", task_type: "task", priority: "medium", source: "human", user_id: ada, workspace: `user:${ada}`, created_at: NOW, updated_at: NOW } as any);
    return { ada, bea, sd1, sd2, task, plan };
  });
  const as = t.withIdentity({ subject: `${ids.ada}|session` });
  const dispatch = (action: string, args: unknown[]) => as.mutation(api.dispatch.dispatch, { action, args });
  const inbox = (decision: any) => t.run(async (ctx: any) => (await ctx.db.query("decision_inbox").withIndex("by_decision", (q: any) => q.eq("decision_id", decision)).first()));
  const queue = async () => (await as.query(api.sessionDecisions.listForUser, {})).map((r: any) => [r.short_id, r.in_queue, r.parked_on?.ref ?? null, r.park_note]);
  return { t, as, dispatch, inbox, queue, ...ids };
}

describe("parking a decision", () => {
  test("with a note and a time: out of the queue, the note shown on its row, and kept once it comes back", async () => {
    const { dispatch, inbox, queue, sd1 } = await world();
    const until = NOW + 86_400_000;
    await dispatch("snoozeDecision", ["sd-1", until, { note: "  waiting for the   pricing experiment " }]);
    const row = await inbox(sd1);
    expect([row.snoozed_until, row.park_note, row.parked_on]).toEqual([until, "waiting for the pricing experiment", undefined]);
    expect((await queue()).find((r) => r[0] === "sd-1")).toEqual(["sd-1", false, null, "waiting for the pricing experiment"]);

    await dispatch("snoozeDecision", ["sd-1", null]);
    expect((await queue()).find((r) => r[0] === "sd-1")).toEqual(["sd-1", true, null, "waiting for the pricing experiment"]);
  });

  test("until a task is done: it waits however long, and comes back when the task closes", async () => {
    const { dispatch, inbox, queue, sd1, task } = await world();
    await dispatch("snoozeDecision", ["sd-1", null, { note: "after the experiment", on: "ct-1" }]);
    expect((await inbox(sd1)).parked_on).toEqual({ kind: "task", id: String(task), ref: "ct-1", title: "Pricing experiment" });
    expect((await queue()).find((r) => r[0] === "sd-1")).toEqual(["sd-1", false, "ct-1", "after the experiment"]);

    await dispatch("updateTaskStatus", ["ct-1", "in_progress"]);
    expect((await inbox(sd1)).parked_on?.ref).toBe("ct-1");

    await dispatch("updateTaskStatus", ["ct-1", "done"]);
    const back = await inbox(sd1);
    expect([back.parked_on, back.snoozed_until, back.park_note]).toEqual([undefined, undefined, "after the experiment"]);
    expect((await queue()).find((r) => r[0] === "sd-1")).toEqual(["sd-1", true, null, "after the experiment"]);
  });

  test("until a plan finishes, or another decision is answered", async () => {
    const { t, as, dispatch, inbox, sd1, sd2 } = await world();
    await dispatch("snoozeDecision", ["sd-1", null, { on: "pl-1" }]);
    await dispatch("updatePlan", ["pl-1", { status: "done" }]);
    expect((await inbox(sd1)).parked_on).toBeUndefined();

    await dispatch("snoozeDecision", ["sd-1", null, { on: "sd-2" }]);
    expect((await inbox(sd1)).parked_on?.ref).toBe("sd-2");
    await as.mutation(api.sessionDecisions.resolve, { decision_id: sd2, status: "answered", answer_index: 0 });
    expect((await inbox(sd1)).parked_on).toBeUndefined();
    void t;
  });

  test("refuses a thing that is unknown, already finished, or the decision itself", async () => {
    const { dispatch } = await world();
    await expect(dispatch("snoozeDecision", ["sd-1", null, { on: "ct-99" }])).rejects.toThrow(/ct-99 not found/);
    await expect(dispatch("snoozeDecision", ["sd-1", null, { on: "sd-1" }])).rejects.toThrow(/cannot wait on itself/);
    await expect(dispatch("snoozeDecision", ["sd-1", null, { on: "banana" }])).rejects.toThrow(/not a task/);
    await dispatch("updateTaskStatus", ["ct-1", "done"]);
    await expect(dispatch("snoozeDecision", ["sd-1", null, { on: "ct-1" }])).rejects.toThrow(/already done/);
  });

  test("an agent reading the card sees who parked it, on what, and why", async () => {
    const { t, dispatch } = await world();
    await dispatch("snoozeDecision", ["sd-1", null, { note: "after the experiment", on: "ct-1" }]);
    const shown: any = await t.query(api.sessionDecisions.showForCli, { api_token: TOKEN, decision_id: "sd-1" });
    expect(shown.decision.parks).toEqual([{ by: "Ada", on: expect.objectContaining({ kind: "task", ref: "ct-1" }), note: "after the experiment" }]);
    const listed: any = await t.mutation(api.sessionDecisions.listForSession, { api_token: TOKEN, mine: true });
    expect(listed.decisions.map((d: any) => [d.short_id, d.parks?.[0]?.note ?? null])).toEqual([["sd-1", "after the experiment"], ["sd-2", null]]);
  });

  test("a reader who cannot read the parked-on thing sees the park and its note, never the thing", async () => {
    const { t, dispatch } = await world();
    await dispatch("snoozeDecision", ["sd-1", null, { note: "after my memo", on: "ct-2" }]);
    const mine: any = await t.query(api.sessionDecisions.showForCli, { api_token: TOKEN, decision_id: "sd-1" });
    expect(mine.decision.parks[0].on).toEqual(expect.objectContaining({ ref: "ct-2", title: "Ada's private pricing memo" }));
    const theirs: any = await t.query(api.sessionDecisions.showForCli, { api_token: BEA_TOKEN, decision_id: "sd-1" });
    expect(theirs.decision.parks).toEqual([{ by: "Ada", note: "after my memo" }]);
    expect(JSON.stringify(theirs)).not.toContain("private pricing memo");
  });
});

// Whose stack may answer a card that can Ship, and what becomes of a card held by a role that may only recommend on it
// (lib/stackAuthority). The card is asked of BOSS and its run is paused on it. HOST asked it, runs the role's session and
// is no admin, so HOST's word is not the card's.
import { describe, expect, test } from "bun:test";
import { answerCore, askCore, handUpLapsedCore, recommendCore, refreshHolder } from "./sessionDecisions";
import { passCore } from "./decisionHandoff";
import { addToStackCore, applyAutoDefaultsCore, createStackCore, delegateStack } from "./decisionStacks";
import { HOST, BOSS, NOW, TEAM, seated, askApproach } from "./testDecisions";

const HEAD = "org_roles_head" as any;
const SHIP = [{ label: "Ship" }, { label: "Revise" }];

async function world() {
  const { ctx, tables } = await seated();
  await askApproach(ctx, "sess-plain");
  const row = () => tables.session_decisions[0];
  tables.workflow_runs = [{ _id: "workflow_runs_9", user_id: BOSS, status: "paused", gate_decision_id: row()._id, gate_node_id: "decide", gate_choices: [{ key: "S", label: "Ship" }, { key: "R", label: "Revise" }], node_statuses: [], created_at: NOW }];
  Object.assign(row(), { user_id: HOST, asked_user_ids: [BOSS], team_id: TEAM, category: "approach", holder: { kind: "user", id: BOSS }, holder_key: `user:${BOSS}`, hops: [], options: SHIP, workflow_run_id: "workflow_runs_9", gate_node_id: "decide" });
  for (const m of tables.team_memberships) if (m.user_id === HOST) m.role = "member";
  tables.org_roles.find((r: any) => r._id === HEAD).trust = "decide";
  tables.decision_inbox = [];
  const ship = () => answerCore(ctx, { userId: HOST }, { decision_id: "sd-1", session_id: "sess-head", answer_index: 0 });
  const stackOf = async (by: any) => {
    const made: any = await createStackCore(ctx, by, { title: "Mine", team_id: TEAM });
    const stack = () => tables.decision_stacks.find((s: any) => s._id === made.id);
    expect((await delegateStack(ctx, by, stack(), HEAD, Date.now()) as any).error).toBeUndefined();
    return stack;
  };
  const queued = () => tables.decision_inbox.filter((i: any) => i.status === "pending").map((i: any) => String(i.user_id));
  return { ctx, tables, row, ship, stackOf, queued, run: () => tables.workflow_runs[0] };
}

describe("a stack's delegate on a card that can Ship", () => {
  test("answers for the person the card was asked of, and gains nothing from a stack of the account that asked it", async () => {
    for (const [by, answers] of [[HOST, false], [BOSS, true]] as const) {
      const w = await world();
      const stack = await w.stackOf(by);
      expect((await addToStackCore(w.ctx, HOST, stack().short_id, "sd-1") as any).error).toBeUndefined();
      expect(w.row().holder).toEqual(answers ? { kind: "role", id: HEAD } : { kind: "user", id: BOSS });
      expect(!!(await w.ship()).error).toBe(!answers);
      expect(w.run().status).toBe(answers ? "running" : "paused");
    }
  });

  test("by whichever way the card joined, and also for a role its own ladder reaches", async () => {
    const w = await world();
    const stack = await w.stackOf(HOST);
    // joinStack is what an ask, an edit and a gate call: the card carries the stack and its scope. At a gate that is no
    // change card's, a role on the ladder answers by a grant alone.
    Object.assign(w.row(), { gate_node_id: "other", stack_id: stack()._id, scope_keys: [`stack:${stack()._id}`], hops: [{ role_id: HEAD, at: NOW }] });
    await refreshHolder(w.ctx, w.row(), Date.now());
    expect(w.row().holder).toEqual({ kind: "user", id: BOSS });
    w.row().holder = { kind: "role", id: HEAD };
    expect((await w.ship()).error).toContain("no longer holds a grant");
    // Asked straight into the stack.
    const asked: any = await askCore(w.ctx, { userId: HOST }, { session_id: "sess-ask2", question: "Ship this too?", options: SHIP, context_md: "x", category: "approach", stack: stack().short_id, to: ["Boss"] } as any);
    expect(asked.error).toBeUndefined();
    expect(asked.holder).toEqual({ kind: "user", id: BOSS });
  });

  test("a team admin's stack counts, and a card that ships nothing is any stack's as before", async () => {
    const admin = await world();
    const stack = await admin.stackOf(BOSS);
    Object.assign(admin.row(), { asked_user_ids: [HOST], holder: { kind: "user", id: HOST } });
    await addToStackCore(admin.ctx, HOST, stack().short_id, "sd-1");
    expect(admin.row().holder).toEqual({ kind: "role", id: HEAD });
    const plain = await world();
    Object.assign(plain.row(), { workflow_run_id: undefined, gate_node_id: undefined, options: [{ label: "Keep" }, { label: "Switch" }] });
    await addToStackCore(plain.ctx, HOST, (await plain.stackOf(HOST))().short_id, "sd-1");
    expect(plain.row().holder).toEqual({ kind: "role", id: HEAD });
  });

  test("its deadline answers with the default only in a stack whose owner the card takes a Ship from", async () => {
    for (const [by, answers] of [[HOST, false], [BOSS, true]] as const) {
      const w = await world();
      const stack = await w.stackOf(by);
      await addToStackCore(w.ctx, HOST, stack().short_id, "sd-1");
      Object.assign(w.row(), { blocking: false, default_option: 0 });
      stack().policy = { auto_default_after_ms: 1 };
      expect(await applyAutoDefaultsCore(w.ctx, Date.now() + 10_000_000_000_000)).toEqual({ answered: answers ? 1 : 0 });
      expect(w.row().status).toBe(answers ? "answered" : "pending");
    }
  });

  test("a holder's stack gives the card to a role a reader had passed it to", async () => {
    const w = await world();
    expect(await passCore(w.ctx, HOST, "sd-1", { kind: "role", id: HEAD })).toEqual({ passed: true });
    expect((await w.ship()).error).toContain("passed this by someone who does not hold it");
    const stack = await w.stackOf(BOSS);
    expect((await addToStackCore(w.ctx, BOSS, stack().short_id, "sd-1") as any).error).toBeUndefined();
    expect(w.row().holder).toEqual({ kind: "role", id: HEAD });
    expect((await w.ship()).error).toBeUndefined();
    expect(w.run().status).toBe("running");
  });

  test("and no more than its categories: a card only a person answers stays the person's", async () => {
    const w = await world();
    await passCore(w.ctx, HOST, "sd-1", { kind: "role", id: HEAD });
    await addToStackCore(w.ctx, BOSS, (await w.stackOf(BOSS))().short_id, "sd-1");
    Object.assign(w.row(), { category: "production", card: "ship" });
    expect((await w.ship()).error).toBeDefined();
    expect(w.row().status).toBe("pending");
  });
});

describe("a card held by a role that may only recommend on it", () => {
  test("reaches its people when the role stays silent, on the ladder before the pass or not", async () => {
    for (const hops of [[], [{ role_id: HEAD, at: NOW }]]) {
      const w = await world();
      w.row().hops = hops;
      await passCore(w.ctx, HOST, "sd-1", { kind: "role", id: HEAD });
      expect(w.queued()).toEqual([]);
      await handUpLapsedCore(w.ctx, w.row()._id, NOW);
      expect(w.queued()).toEqual([BOSS]);
    }
    // Passed by the person it was asked of, it is the role's and stays there.
    const held = await world();
    await passCore(held.ctx, BOSS, "sd-1", { kind: "role", id: HEAD });
    await handUpLapsedCore(held.ctx, held.row()._id, NOW);
    expect(held.queued()).toEqual([]);
  });

  test("goes up with only the role's note, which a role that can answer may not do", async () => {
    for (const [by, handsUp] of [[HOST, true], [BOSS, false]] as const) {
      const w = await world();
      await passCore(w.ctx, by, "sd-1", { kind: "role", id: HEAD });
      const said = await recommendCore(w.ctx, { userId: HOST }, { decision_id: "sd-1", session_id: "sess-head", note: "Not mine to say" });
      if (handsUp) expect(said).toMatchObject({ passed: true });
      else expect(said.error).toContain("answer it");
      expect(w.queued()).toEqual(handsUp ? [BOSS] : []);
    }
  });
});

import { describe, expect, test } from "bun:test";
import { answerCore, askCore, listForUserCore, personMayResolve, recommendCore, rehearSilentCore, reroutePendingDecisionsForConversation } from "./sessionDecisions";
import { answerOwners, passGivesAnswer } from "./lib/decisionAccess";
import { passCore, unassignCore } from "./decisionHandoff";
import { addToStackCore, createStackCore } from "./decisionStacks";
import { HOST, BOSS, OWNER2, NOW, TEAM, seed, askApproach, seated, linesIn } from "./testDecisions";

// A person hands an open question to someone else (passCore): a teammate takes
// it into their queue, a role is woken on it and may answer it without a grant,
// and neither ownership moves nor holder refreshes take it back.
describe("passing a decision", () => {
  test("to a teammate: it leaves the asked people's queues and enters theirs, and rerouting keeps it there", async () => {
    const { ctx, tables } = seed();
    await askApproach(ctx);
    const id = tables.session_decisions[0]._id;
    expect(await passCore(ctx, HOST, "sd-1", { kind: "user", id: BOSS })).toEqual({ passed: true });
    const row = tables.session_decisions[0];
    expect(row.asked_user_ids).toEqual([BOSS]);
    expect(row.holder).toEqual({ kind: "user", id: BOSS });
    expect(row.passed_to).toMatchObject({ kind: "user", id: BOSS, by: HOST });
    expect(tables.decision_inbox.map((i) => [i.user_id, i.status])).toEqual([[BOSS, "pending"]]);
    expect((await listForUserCore(ctx, HOST, NOW)).map((d) => d._id)).toEqual([]);
    expect((await listForUserCore(ctx, BOSS, NOW)).map((d) => d._id)).toEqual([id]);
    await reroutePendingDecisionsForConversation(ctx, "conversations_ask" as any, NOW);
    expect(tables.session_decisions[0].asked_user_ids).toEqual([BOSS]);
  });

  test("to someone off the session's team, a bot, or a stranger's decision is refused", async () => {
    const { ctx, tables } = seed({ users: [{ _id: HOST, name: "Host" }, { _id: BOSS, name: "Boss" }, { _id: OWNER2, name: "Owner Two" }, { _id: "users_bot", name: "Bot", is_bot: true }] });
    await askApproach(ctx);
    expect(await passCore(ctx, HOST, "sd-1", { kind: "user", id: OWNER2 })).toEqual({ error: "Owner Two is not on this decision's team" });
    expect(await passCore(ctx, HOST, "sd-1", { kind: "user", id: "users_bot" })).toEqual({ error: "Pass it to a person or a role" });
    expect(await passCore(ctx, "users_nobody" as any, "sd-1", { kind: "user", id: BOSS })).toEqual({ error: "Unauthorized: not your decision" });
    expect(tables.session_decisions[0].passed_to).toBeUndefined();
  });

  test("to a role: the role is woken, holds it, and its session answers without a grant", async () => {
    const { ctx, tables } = await seated();
    await askApproach(ctx, "sess-plain");
    expect(tables.session_decisions[0].holder).toEqual({ kind: "user", id: HOST });
    expect(await passCore(ctx, HOST, "sd-1", { kind: "role", id: "org_roles_head" })).toEqual({ passed: true });
    const row = tables.session_decisions[0];
    expect(row.holder).toEqual({ kind: "role", id: "org_roles_head" });
    expect(row.hops.map((h: any) => h.role_id)).toContain("org_roles_head");
    expect(linesIn(tables, "conversations_head").some((l) => l.includes("sd-1"))).toBe(true);
    // The people keep the card, held by the role, so any of them can still answer.
    expect(personMayResolve(row, HOST)).toBe(true);
    const r = await answerCore(ctx, { userId: HOST }, { decision_id: "sd-1", session_id: "sess-head", answer_index: 1 });
    expect(r.error).toBeUndefined();
    expect(r.answered_by).toEqual({ kind: "role", id: "org_roles_head" });
    expect(tables.session_decisions[0].status).toBe("answered");
  });

  test("to a role with no running session is refused and changes nothing", async () => {
    const { ctx, tables } = seed();
    await askApproach(ctx, "sess-plain");
    expect(await passCore(ctx, HOST, "sd-1", { kind: "role", id: "org_roles_head" })).toEqual({ error: "Head has no running session to hear it" });
    expect(tables.session_decisions[0].holder).toEqual({ kind: "user", id: HOST });
  });
});

// Who may read a card is wider than whose Ship it takes, so a reader passing a run's card to a role they run brings
// the role to it as a voice, not as an answer (lib/decisionAccess roleOnlyHears).
describe("passing a run's card to a role", () => {
  // The card is asked of BOSS and its run is paused on it; HOST reads it, runs the role's session and is no admin.
  const world = async () => {
    const { ctx, tables } = await seated();
    await askApproach(ctx, "sess-plain");
    const row = tables.session_decisions[0];
    tables.workflow_runs = [...(tables.workflow_runs ?? []), { _id: "workflow_runs_9", user_id: BOSS, status: "paused", gate_decision_id: row._id, gate_node_id: "decide", gate_choices: [{ key: "S", label: "Ship" }, { key: "R", label: "Revise" }], node_statuses: [], created_at: NOW }];
    Object.assign(row, { user_id: BOSS, asked_user_ids: [BOSS], holder: { kind: "user", id: BOSS }, holder_key: `user:${BOSS}`, hops: [], options: [{ label: "Ship" }, { label: "Revise" }], workflow_run_id: "workflow_runs_9", gate_node_id: "decide" });
    for (const m of tables.team_memberships) if (m.user_id === HOST) m.role = "member";
    const ship = () => answerCore(ctx, { userId: HOST }, { decision_id: "sd-1", session_id: "sess-head", answer_index: 0 });
    const toRole = (by: any) => passCore(ctx, by, "sd-1", { kind: "role", id: "org_roles_head" });
    const run = () => tables.workflow_runs.find((r: any) => r._id === "workflow_runs_9");
    return { ctx, tables, ship, toRole, run };
  };

  test("by someone who does not hold it: the role recommends and cannot answer, after the pass is taken back too", async () => {
    const { ctx, tables, ship, toRole, run } = await world();
    expect(await toRole(HOST)).toEqual({ passed: true });
    expect((await ship()).error).toContain("passed this by someone who does not hold it");
    expect(await unassignCore(ctx, HOST, "sd-1")).toEqual({ unassigned: true });
    expect(tables.session_decisions[0].asked_user_ids).toEqual([BOSS]);
    expect((await ship()).error).toContain("passed this by someone who does not hold it");
    expect(tables.session_decisions[0].status).toBe("pending");
    expect(run().status).toBe("paused");
  });

  test("by the person it was asked of: the role answers and the run goes on, also when a reader had passed it there before", async () => {
    for (const readerFirst of [false, true]) {
      const { ship, toRole, run, ctx } = await world();
      if (readerFirst) {
        await toRole(HOST);
        await unassignCore(ctx, HOST, "sd-1");
      }
      expect(await toRole(BOSS)).toEqual({ passed: true });
      expect((await ship()).error).toBeUndefined();
      expect(run()).toMatchObject({ status: "running", gate_response: "S" });
    }
  });

  test("recommending first does not make the hearing role an answering one", async () => {
    const { ctx, tables, ship, toRole, run } = await world();
    await toRole(HOST);
    expect((await recommendCore(ctx, { userId: HOST }, { decision_id: "sd-1", session_id: "sess-head", recommendation: 0, note: "Ship it" })).error).toBeUndefined();
    expect(tables.session_decisions[0].hops[0]).toMatchObject({ recommendation: 0, by_reader: true });
    expect((await ship()).error).toContain("passed this by someone who does not hold it");
    await unassignCore(ctx, HOST, "sd-1");
    expect((await ship()).error).toContain("passed this by someone who does not hold it");
    expect(run().status).toBe("paused");
  });

  test("a role its own ladder reaches gains nothing from a reader's pass: its switch still decides", async () => {
    for (const [by, answers] of [[HOST, false], [BOSS, true]] as const) {
      const { tables, ship, toRole, run } = await world();
      Object.assign(tables.session_decisions[0], { hops: [{ role_id: "org_roles_head", at: NOW }] });
      tables.org_roles.find((r: any) => r._id === "org_roles_head").trust = "understudy";
      await toRole(by);
      const out = await ship();
      if (answers) expect(out.error).toBeUndefined();
      else expect(out.error).toContain("does not start work on its own");
      expect(run().status).toBe(answers ? "running" : "paused");
    }
  });

  test("the role told next, when the one a reader passed it to stays silent, only hears too", async () => {
    for (const [by, answers] of [[HOST, false], [BOSS, true]] as const) {
      const { ctx, tables, ship, run } = await world();
      // The head of people leads the card's project, so it is told after the silent lead.
      tables.org_roles.find((r: any) => r._id === "org_roles_head").handle = "head-of-people";
      tables.projects = [{ _id: "projects_p1", team_id: TEAM, owner_role_id: "org_roles_head" }];
      Object.assign(tables.session_decisions[0], { task_id: "tasks_t1", team_id: TEAM });
      expect(await passCore(ctx, by, "sd-1", { kind: "role", id: "org_roles_lead" })).toEqual({ passed: true });
      expect(await rehearSilentCore(ctx, tables.session_decisions[0]._id, "org_roles_lead" as any, NOW)).toBe("org_roles_head" as any);
      expect(tables.session_decisions[0].hops.map((h: any) => [h.role_id, !!h.by_reader])).toEqual([["org_roles_lead", !answers], ["org_roles_head", !answers]]);
      if (!answers) {
        expect((await ship()).error).toContain("passed this by someone who does not hold it");
        expect(run().status).toBe("paused");
      }
    }
  });

  test("asked again while a role holds it, its Ship is the people's it asks now, and a reader's pass stays one", async () => {
    for (const by of [HOST, BOSS] as const) {
      const { ctx, tables } = await seated();
      const row = () => tables.session_decisions[0];
      const ask = () => askCore(ctx, { userId: HOST }, { session_id: "sess-ask", question: "Ship it?", options: [{ label: "Ship" }, { label: "Revise" }], context_md: "x", category: "approach" });
      await ask();
      const before = row().asked_user_ids;
      Object.assign(row(), { asked_user_ids: [BOSS] });
      for (const m of tables.team_memberships) if (m.user_id === HOST) m.role = "member";
      expect(await passCore(ctx, by, "sd-1", { kind: "role", id: "org_roles_head" })).toEqual({ passed: true });
      // A pass from before the mark says who made it only by the people it was asked of then.
      if (by === BOSS) delete row().passed_to.by_holder;
      tables.users.push({ _id: "users_new", name: "New" });
      tables.team_memberships.push({ _id: "m9", user_id: "users_new", team_id: TEAM, role: "member" });
      tables.session_owners = [{ _id: "so9", conversation_id: "conversations_ask", user_id: "users_new", added_by: HOST, added_at: NOW }];
      tables.conversations.find((c: any) => c._id === "conversations_ask").owner_user_id = "users_new";
      await ask();
      expect(before).not.toContain("users_new");
      expect(row().asked_user_ids).toContain("users_new");
      expect(answerOwners(row())).toEqual(row().asked_user_ids);
      expect(row().passed_to).toMatchObject({ kind: "role", id: "org_roles_head", by });
      expect(passGivesAnswer(row(), "org_roles_head" as any)).toBe(by === BOSS);
    }
  });

  test("a reader who takes the card over cannot put it in a stack, whose delegate could answer it", async () => {
    const { ctx, tables } = await world();
    const { short_id } = (await createStackCore(ctx, HOST, { title: "Mine", team_id: tables.session_decisions[0].team_id })) as any;
    expect(await passCore(ctx, HOST, "sd-1", { kind: "user", id: HOST })).toEqual({ passed: true });
    expect(await addToStackCore(ctx, HOST, short_id, "sd-1")).toEqual({ error: "Only a person the decision was asked of can add it to a stack" });
    expect(tables.session_decisions[0].stack_id).toBeUndefined();
    // Taking over a question that ships nothing still lets its new person group it.
    Object.assign(tables.session_decisions[0], { workflow_run_id: undefined, options: [{ label: "Keep" }, { label: "Switch" }] });
    expect((await addToStackCore(ctx, HOST, short_id, "sd-1") as any).error).toBeUndefined();
  });
});

// Whose stack may answer a card that can Ship, and what becomes of a card held by a role that may only recommend on it
// (lib/stackAuthority). The card is asked of BOSS and its run is paused on it. HOST asked it, runs the role's session and
// is no admin, so HOST's word is not the card's.
import { describe, expect, test } from "bun:test";
import { answerCore, askCore, GATE_PRESENT_AGAIN, handUpLapsedCore, handUpStrandedCore, HOP_DEADLINE_MS, recommendCore, refreshHolder } from "./sessionDecisions";
import { passCore, unassignCore } from "./decisionHandoff";
import { askedAgain } from "./lib/decisionAccess";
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
  // Its queue, whether it may hand the card up with a note alone, and its Ship say the same thing of a role, each in a
  // world of its own.
  const sameEverywhere = async (setUp: (w: any) => unknown, answers: boolean) => {
    const at = async () => { const w = await world(); await setUp(w); return w; };
    const lapsed = await at();
    await handUpLapsedCore(lapsed.ctx, lapsed.row()._id, NOW);
    expect(lapsed.queued()).toEqual(answers ? [] : [BOSS]);
    // The hourly repair reads the card as its own lapse does, and only past its window.
    const stranded = await at();
    if (stranded.row().passed_to) stranded.row().created_at = stranded.row().passed_to.at - 1;
    const { created_at, passed_to } = stranded.row();
    const late = Math.max(created_at, passed_to?.at ?? 0) + HOP_DEADLINE_MS;
    expect((await handUpStrandedCore(stranded.ctx, late)).stranded).toEqual([]);
    expect((await handUpStrandedCore(stranded.ctx, late + 1)).stranded).toEqual(answers ? [] : ["sd-1"]);
    expect(stranded.queued()).toEqual(answers ? [] : [BOSS]);
    expect((await handUpStrandedCore(stranded.ctx, late + 1)).stranded).toEqual([]);
    const noted = await at();
    const said = await recommendCore(noted.ctx, { userId: HOST }, { decision_id: "sd-1", session_id: "sess-head", note: "Not mine to say" });
    expect(!said.error).toBe(!answers);
    const shipped = await at();
    expect(!(await shipped.ship()).error).toBe(answers);
    expect(shipped.run().status).toBe(answers ? "running" : "paused");
  };
  const toHead = (w: any, by: any = HOST) => passCore(w.ctx, by, "sd-1", { kind: "role", id: HEAD });
  const onLadder = (w: any) => { w.row().hops = [{ role_id: HEAD, at: Date.now() - 60_000 }]; };
  // A pass as the version before the mark stored it.
  const unmarked = (w: any) => {
    delete w.row().passed_to.by_holder;
    w.row().hops = w.row().hops.map(({ by_reader: _mark, ...h }: any) => h);
  };

  test("reaches its people when the role stays silent and only a reader's pass brought it there", async () => {
    await sameEverywhere((w) => toHead(w), false);
    // On its own ladder it answers as it did before the pass, so the card stays with it.
    await sameEverywhere(async (w) => { onLadder(w); await toHead(w); }, true);
    // There by its ladder, and without what an answer takes: it may not, before the pass or after.
    await sameEverywhere(async (w) => { onLadder(w); w.tables.org_roles.find((r: any) => r._id === HEAD).trust = "understand"; await toHead(w); }, false);
    // Passed by the person it was asked of, it is the role's and stays there.
    const held = await world();
    await passCore(held.ctx, BOSS, "sd-1", { kind: "role", id: HEAD });
    await handUpLapsedCore(held.ctx, held.row()._id, NOW);
    expect(held.queued()).toEqual([]);
  });

  test("a pass from before the mark reads the same, whatever is written on the card after it", async () => {
    const recommend = (w: any) => recommendCore(w.ctx, { userId: HOST }, { decision_id: "sd-1", session_id: "sess-head", recommendation: 0, note: "Ship it" });
    await sameEverywhere(async (w) => { await toHead(w); unmarked(w); }, false);
    await sameEverywhere(async (w) => { onLadder(w); await toHead(w); unmarked(w); }, true);
    await sameEverywhere(async (w) => { await toHead(w, BOSS); unmarked(w); }, true);
    // What the role wrote on its line before the mark no longer shows which came first, so it only hears.
    await sameEverywhere(async (w) => { onLadder(w); await toHead(w); unmarked(w); w.row().hops[0].at = w.row().passed_to.at + 1; }, false);
    // What replaces or clears the pass keeps what it said of the role.
    for (const next of [
      recommend,
      (w: any) => unassignCore(w.ctx, HOST, "sd-1"),
      (w: any) => passCore(w.ctx, BOSS, "sd-1", { kind: "user", id: BOSS }),
      (w: any) => passCore(w.ctx, HOST, "sd-1", { kind: "role", id: "org_roles_lead" }),
      (w: any) => Object.assign(w.row(), askedAgain(w.row(), [BOSS])),
    ]) for (const ladder of [false, true]) {
      const w = await world();
      if (ladder) onLadder(w);
      await toHead(w);
      unmarked(w);
      expect((await next(w) as any).error).toBeUndefined();
      expect(!(await w.ship()).error).toBe(ladder);
    }
  });

  test("the repair reads every open card once, a page at a time, also when two at a page's edge were asked at the same moment", async () => {
    const w = await world();
    onLadder(w);
    w.tables.org_roles.find((r: any) => r._id === HEAD).trust = "understand";
    const first = w.row();
    first.created_at = 1000;
    for (let i = 1; i <= 120; i++) w.tables.session_decisions.push({ ...first, _id: `session_decisions_x${i}`, short_id: `sd-x${i}`, created_at: 1000 + (i === 100 ? 99 : i) });
    const one = await handUpStrandedCore(w.ctx, NOW);
    const two = await handUpStrandedCore(w.ctx, NOW, one.next);
    expect([one.stranded.length, two.stranded.length, two.next]).toEqual([100, 21, undefined]);
    expect(new Set([...one.stranded, ...two.stranded]).size).toBe(121);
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

  test("reaches its people when a holder's stack names a role that cannot use a grant for the card", async () => {
    // The holder's stack alone puts it there, or on top of a reader's pass: the role holds it the same way.
    for (const readerFirst of [true, false]) for (const [change, reaches] of [[() => {}, false], [(w: any) => { w.tables.org_roles.find((r: any) => r._id === HEAD).trust = "understand"; }, true], [(w: any) => Object.assign(w.row(), { category: "production" }), true], [(w: any) => w.tables.decision_grants.forEach((g: any) => { g.expires_at = 1; }), true]] as const) {
      const w = await world();
      if (readerFirst) await passCore(w.ctx, HOST, "sd-1", { kind: "role", id: HEAD });
      else Object.assign(w.row(), { gate_node_id: "other", hops: [{ role_id: HEAD, at: NOW }] });
      await addToStackCore(w.ctx, BOSS, (await w.stackOf(BOSS))().short_id, "sd-1");
      change(w);
      expect(!!(await w.ship()).error).toBe(reaches);
      if (!reaches) continue;
      await handUpLapsedCore(w.ctx, w.row()._id, NOW);
      expect(w.queued()).toEqual([BOSS]);
      expect(await recommendCore(w.ctx, { userId: HOST }, { decision_id: "sd-1", session_id: "sess-head", note: "Not mine to say" })).toMatchObject({ passed: true });
    }
  });

  test("a change card's lead keeps it with no grant, since it answers there without one", async () => {
    const w = await world();
    Object.assign(w.row(), { category: "production", holder: { kind: "role", id: HEAD }, holder_key: `role:${HEAD}`, hops: [{ role_id: HEAD, at: NOW }] });
    await handUpLapsedCore(w.ctx, w.row()._id, NOW);
    expect(w.queued()).toEqual([]);
    expect((await w.ship()).error).toBeUndefined();
  });

  test("a role that does not start on its own still answers what a holder passed it", async () => {
    const w = await world();
    w.tables.org_roles.find((r: any) => r._id === HEAD).trust = "understand";
    await passCore(w.ctx, BOSS, "sd-1", { kind: "role", id: HEAD });
    await handUpLapsedCore(w.ctx, w.row()._id, NOW);
    expect(w.queued()).toEqual([]);
    expect((await w.ship()).error).toBeUndefined();
    expect(w.run().status).toBe("running");
  });
});

describe("a holder's pass to whoever a reader already gave the card to", () => {
  const already = { error: "It is already theirs" };
  const same = (w: any, by: any, to: any) => passCore(w.ctx, by, "sd-1", to);

  test("makes it the role's to answer, once; a reader's second pass changes nothing", async () => {
    const w = await world();
    const to = { kind: "role", id: HEAD } as const;
    expect(await same(w, HOST, to)).toEqual({ passed: true });
    expect(await same(w, HOST, to)).toEqual(already);
    expect(await same(w, BOSS, to)).toEqual({ passed: true });
    expect(await same(w, BOSS, to)).toEqual(already);
    expect((await w.ship()).error).toBeUndefined();
    expect(w.run().status).toBe("running");
  });

  test("makes the person's Ship count, once; what ships nothing was theirs already", async () => {
    const to = { kind: "user", id: HOST } as const;
    const w = await world();
    Object.assign(w.tables.conversations.find((c: any) => c._id === "conversations_plain"), { team_id: TEAM, is_private: false, team_visibility: "full" });
    expect(await same(w, HOST, to)).toEqual({ passed: true });
    expect(await same(w, HOST, to)).toEqual(already);
    expect(await same(w, BOSS, to)).toEqual({ passed: true });
    expect(await same(w, BOSS, to)).toEqual(already);
    // Taken back, it is the person's it was asked of.
    expect(w.row().passed_to.from).toEqual([BOSS]);
    expect((await answerCore(w.ctx, { userId: HOST }, { decision_id: "sd-1", answer_index: 0 })).error).toBeUndefined();
    expect(w.run()).toMatchObject({ status: "running", gate_response: "S" });

    const plain = await world();
    Object.assign(plain.tables.conversations.find((c: any) => c._id === "conversations_plain"), { team_id: TEAM, is_private: false, team_visibility: "full" });
    Object.assign(plain.row(), { workflow_run_id: undefined, gate_node_id: undefined, options: [{ label: "Keep" }, { label: "Switch" }] });
    expect(await same(plain, HOST, to)).toEqual({ passed: true });
    expect(await same(plain, BOSS, to)).toEqual(already);
  });
});

describe("the account a role runs as, on a card the role holds", () => {
  const LEAD = "org_roles_lead" as any;
  const byPass = (w: any) => passCore(w.ctx, BOSS, "sd-1", { kind: "role", id: HEAD });
  const byStack = async (w: any) => addToStackCore(w.ctx, BOSS, (await w.stackOf(BOSS))().short_id, "sd-1");
  const shipAs = (w: any, userId: any) => answerCore(w.ctx, { userId }, { decision_id: "sd-1", answer_index: 0 });

  test("may take the card over, and gains no Ship by it; the person it was asked of keeps theirs", async () => {
    for (const held of [byPass, byStack]) for (const [by, counts] of [[HOST, false], [BOSS, true]] as const) {
      const w = await world();
      Object.assign(w.tables.conversations.find((c: any) => c._id === "conversations_plain"), { team_id: TEAM, is_private: false, team_visibility: "full" });
      await held(w);
      expect(w.row().holder).toEqual({ kind: "role", id: HEAD });
      expect(await passCore(w.ctx, HOST, "sd-1", { kind: "user", id: HOST })).toEqual({ passed: true });
      expect((await shipAs(w, by)).error).toBeUndefined();
      expect(w.run()).toMatchObject(counts ? { status: "running", gate_response: "S" } : { status: "failed", fail_reason: GATE_PRESENT_AGAIN });
    }
  });

  test("passes it to a second role they run, which only hears it", async () => {
    const w = await world();
    await byPass(w);
    expect(await passCore(w.ctx, HOST, "sd-1", { kind: "role", id: LEAD })).toEqual({ passed: true });
    const said = await answerCore(w.ctx, { userId: HOST }, { decision_id: "sd-1", session_id: "sess-lead", answer_index: 0 });
    expect(said.error).toContain("passed this by someone who does not hold it");
    expect(w.run().status).toBe("paused");
  });
});

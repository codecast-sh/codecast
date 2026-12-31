// A press on a plan's card, the whole way (fixtures/planWire): the real store action, the app's dispatch binding, the real
// convex/dispatch.ts and the plan functions. What the person sees (the card, the notes, the bar's notice) is read from the
// store after the server has answered, and what the agent gets from the server's rows. Each test names, after the press,
// the card, the round, the notes, the one message to the agent and what the bar says.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import { text } from "@codecast/convex/convex/planReview.testkit";
import { personMayResolve } from "@codecast/shared/contracts/decisionChecking";
import { PLAN_UNSENT_NOTES_MAX } from "@codecast/shared/contracts/planReview";
import { describeDispatchFailure } from "../../lib/dispatchFailureText";
import { useInboxStore } from "../inboxStore";
import { owner, planWire, restoreRetryWaits, settle, st } from "./fixtures/planWire";

type Wire = Awaited<ReturnType<typeof planWire>>;

setDefaultTimeout(60_000);
afterEach(() => { st()._clearDispatch(owner); restoreRetryWaits(); });

describe("Approve", () => {
  test("answers the card, once, and sends the agent one message", async () => {
    const p = await planWire();
    await p.open("ada");
    expect(p.card().status).toBe("pending");
    expect(await p.press("approve")).toBeNull();
    expect(p.refused()).toEqual([]);
    const s = await p.server();
    expect(s.card).toMatchObject({ status: "answered", answer_index: 0, plan_review: { round: 1 } });
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toContain("round 1");
    expect(p.card()).toMatchObject({ status: "answered", answer_index: 0 });
  });
});

describe("Request changes with notes", () => {
  test("sends the notes in the one message, marks them sent on the server and leaves the batch empty", async () => {
    const p = await planWire();
    await p.open("ada");
    await p.write("n1", "split this step");
    await p.write("n2", "name the owner", { blockIndex: 2, quote: "Check one." });
    expect((await p.server()).notes).toHaveLength(2);
    expect(await p.press("changes")).toBeNull();
    expect(p.refused()).toEqual([]);
    const s = await p.server();
    expect(s.card).toMatchObject({ status: "answered", answer_index: 1 });
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toContain("split this step");
    expect(s.sent[0]).toContain("name the owner");
    expect(s.notes.map((n) => [n.client_id, n.round, n.sent])).toEqual([["n1", 1, true], ["n2", 1, true]]);
    expect(p.card()).toMatchObject({ status: "answered", answer_index: 1 });
    await p.pull();
    expect(p.batch()).toEqual([]);
  });
});

describe("a press made offline", () => {
  test("waits in the outbox, paints the card and holds its notes, then lands once: one message and the notes sent", async () => {
    const p = await planWire();
    await p.open("ada");
    await p.write("n1", "split this step");
    p.offline();
    expect(await p.press("changes")).toBeNull();
    // The send was tried four times (the first, then the engine's three retries) before the press went to the outbox.
    expect(p.calls.filter((c) => c.action === "answerPlanReview").map((c) => c.outcome)).toEqual(["lost", "lost", "lost", "lost"]);
    // Nothing reached the server: the card still waits there, and the person's window shows the answer as made.
    expect((await p.server()).sent).toEqual([]);
    expect((await p.server()).card.status).toBe("pending");
    expect(p.card()).toMatchObject({ status: "answered", answer_index: 1 });
    await p.online();
    expect(p.refused()).toEqual([]);
    const s = await p.server();
    expect(s.card).toMatchObject({ status: "answered", answer_index: 1 });
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toContain("split this step");
    expect(s.notes.map((n) => [n.client_id, n.sent])).toEqual([["n1", true]]);
    await p.pull();
    expect(p.card()).toMatchObject({ status: "answered", answer_index: 1 });
    expect(p.batch()).toEqual([]);
  });
});

describe("a press after another device answered", () => {
  test("is not a second answer: one message, the first answer stands, and the note it carried is not sent again", async () => {
    const p = await planWire();
    await p.open("ada");
    await p.write("n1", "split this step");
    // Another device of hers answers on the server while this window still shows the card waiting.
    await p.w.answer(p.w.asAda, (await p.serverCard())._id, "approve");
    expect(p.card().status).toBe("pending");
    expect(await p.press("changes")).toBeNull();
    expect(p.refused()).toEqual([]);
    const s = await p.server();
    expect(s.card).toMatchObject({ status: "answered", answer_index: 0 });
    expect(s.sent).toHaveLength(1);
    // The first answer took the author's unsent notes along (the server holds them), so they were sent once, with it.
    expect(s.sent[0]).toContain("split this step");
    expect(s.notes.map((n) => [n.client_id, n.sent])).toEqual([["n1", true]]);
    await p.pull();
    expect(p.card()).toMatchObject({ status: "answered", answer_index: 0 });
    expect(p.batch()).toEqual([]);
  });
});

describe("a press on an old round", () => {
  test("is refused as superseded: no message, the new round waits, the notes stay in the batch and the card is not painted", async () => {
    const p = await planWire();
    await p.open("ada");
    await p.write("n1", "split this step");
    const old = p.card();
    // The agent asks again with a new text while the window still shows round 1.
    await p.w.ask(text("two"));
    expect(await p.press("changes", { card: old })).toEqual({ kind: "superseded", round: 2 });
    expect(p.refused()).toEqual([]);
    const s = await p.server();
    expect(s.sent).toEqual([]);
    expect(s.card).toMatchObject({ status: "pending", plan_review: { round: 2 } });
    expect(s.notes.map((n) => [n.client_id, n.sent])).toEqual([["n1", false]]);
    expect(p.card().status).not.toBe("answered");
    expect(p.batch().map((c) => c.id)).toEqual(["n1"]);
  });
});

describe("a note, written, edited and deleted", () => {
  test("each write lands on the server as written and travels with no painted row: the server takes the call as it is", async () => {
    const p = await planWire();
    await p.open("ada");
    await p.write("n1", "split this step");
    expect((await p.server()).notes).toEqual([{ client_id: "n1", body: "split this step", round: 1, sent: false }]);
    await p.write("n1", "split this step in two");
    expect((await p.server()).notes).toEqual([{ client_id: "n1", body: "split this step in two", round: 1, sent: false }]);
    st().removeReviewComment(p.key, "n1");
    await p.pull();
    expect((await p.server()).notes).toEqual([]);
    expect(p.batch()).toEqual([]);
    const writes = p.calls.filter((c) => c.action === "savePlanNotes" || c.action === "removePlanNotes");
    expect(writes.map((c) => c.action)).toEqual(["savePlanNotes", "savePlanNotes", "savePlanNotes", "savePlanNotes", "removePlanNotes"].slice(0, writes.length));
    expect(p.refused()).toEqual([]);
    // A note write paints nothing of the card: no patch of the answer rides with it.
    for (const c of writes) expect(c.patches?.session_decisions ?? {}).toEqual({});
  });
});

describe("the generic answer of a decision (every screen but the plan's page)", () => {
  test("a pick changes nothing on a plan's card: no paint, no dispatch, no message to the agent", async () => {
    const p = await planWire();
    await p.open("ada");
    const before = p.calls.length;
    const result = st().answerDecision(p.card()._id, { index: 0 });
    await result;
    await settle();
    expect(p.card().status).toBe("pending");
    // Not even the dispatch of a message: the pick is dropped where it is made.
    expect(p.calls.slice(before).filter((c) => c.action === "sendMessage")).toEqual([]);
    const s = await p.server();
    expect(s.card.status).toBe("pending");
    expect(s.sent).toEqual([]);
  });

  test("a dismissal is still the card's own: it leaves the queue and tells the agent nothing", async () => {
    const p = await planWire();
    await p.open("ada");
    await st().answerDecision(p.card()._id, { dismiss: true });
    await settle();
    const s = await p.server();
    expect(s.card.status).toBe("dismissed");
    expect(s.sent).toEqual([]);
    expect(p.card().status).toBe("dismissed");
    expect(p.refused()).toEqual([]);
  });
});

describe("a teammate the card does not ask", () => {
  test("the buttons are not hers by the server's own rule, and a press she makes anyway is turned away: no paint, no message, her note kept", async () => {
    const p = await planWire();
    await p.open("bea");
    const bea = String(st().currentUser._id);
    expect(personMayResolve(p.card(), bea)).toBe(false);
    expect(personMayResolve(p.card(), p.ada)).toBe(true);
    await p.write("n1", "split this step");
    expect(await p.press("changes")).toEqual({ kind: "failed" });
    // The server answered { error }, which is no kind of refusal and no other device's win: nothing was answered.
    expect(p.refused()).toEqual([]);
    expect(p.card().status).toBe("pending");
    const s = await p.server();
    expect(s.card.status).toBe("pending");
    expect(s.sent).toEqual([]);
    expect(p.batch().map((c) => c.id)).toEqual(["n1"]);
  });
});

// A press made offline is sent when nobody waits for it: the server's refusal comes back as a result to no one, unless the
// send itself settles it (lib/planReviewPress settlePlanPress, from the dispatch binding).
for (const verdict of ["approve", "changes"] as const) describe(`${verdict}, made offline and refused when it is sent`, () => {
  /** Press offline, let the server change, let the window see that first, then send what the outbox holds. */
  const late = async (person: "ada" | "bea", before: (p: Wire) => Promise<void>, meanwhile: (p: Wire) => Promise<unknown>) => {
    const p = await planWire();
    await before(p);
    await p.open(person);
    useInboxStore.setState({ lastDispatchFailure: null });
    p.offline();
    await p.write("n1", "split this step");
    expect(await p.press(verdict)).toBeNull();
    expect(p.batch()).toEqual([]);
    await meanwhile(p);
    await p.pull();
    await p.online();
    return p;
  };
  const said = () => (st().lastDispatchFailure ? describeDispatchFailure(st().lastDispatchFailure) : null);

  test("by a teammate the card no longer asks: her note is back, the card waits, and she is told", async () => {
    const ask = async (p: Wire, people: string[]) => { const id = (await p.serverCard())._id; await p.w.t.run(async (ctx: any) => { await ctx.db.patch(id, { asked_user_ids: people }); }); };
    const p = await late("bea", (p) => ask(p, [p.w.ids.ada, p.w.ids.bea] as any), (p) => ask(p, [p.w.ids.ada] as any));
    expect(p.card().status).toBe("pending");
    expect(p.batch()).toEqual([{ id: "n1", body: "split this step", round: 1 }]);
    expect(said()).toContain("not your decision. Your notes are back on the plan");
    const s = await p.server();
    expect(s.card.status).toBe("pending");
    expect(s.sent).toEqual([]);
  });

  test("by a person whose plan is full: the note is back, the card waits, and the person is told", async () => {
    const p = await planWire();
    const card = await p.serverCard();
    await p.w.t.run(async (ctx: any) => {
      for (let i = 0; i < PLAN_UNSENT_NOTES_MAX; i++) await ctx.db.insert("plan_notes", { plan_id: card.plan_review.plan_id, conversation_id: card.conversation_id, round: 1, author_id: p.w.ids.ada, client_id: `old${i}`, quote: "Do one.", body: `old ${i}`, block_index: 1, created_at: 1, updated_at: 1, rev: 1 });
    });
    await p.open("ada");
    useInboxStore.setState({ lastDispatchFailure: null });
    p.offline();
    await p.write("n1", "split this step");
    expect(await p.press(verdict)).toBeNull();
    await p.online();
    expect(p.card().status).toBe("pending");
    expect(p.batch()).toHaveLength(PLAN_UNSENT_NOTES_MAX + 1);
    expect(p.batch().find((c) => c.id === "n1")).toEqual({ id: "n1", body: "split this step", round: 1 });
    expect(said()).toContain("Your notes are back on the plan");
    expect((await p.server()).sent).toEqual([]);
    // The bar's own press says the way on: delete a note, not reload the page.
    expect(await p.press(verdict)).toEqual({ kind: "full", count: 1 });
  });

  test("on a round the agent has replaced: the note is back, no round reads as answered, and the person is told", async () => {
    const p = await late("ada", async () => {}, (p) => p.w.ask(text("two")));
    expect(p.card()).toMatchObject({ status: "pending", plan_review: { round: 2 } });
    expect((Object.values(st().sessionDecisions) as any[]).filter((d) => d.status === "answered")).toEqual([]);
    expect(p.batch().map((c) => c.id)).toEqual(["n1"]);
    expect(said()).toContain("Round 2 replaced this one. Your notes are back on the plan");
    expect((await p.server()).sent).toEqual([]);
  });

  test("after another device answered the other way: the card shows that answer, the note is back, and the person is told", async () => {
    const other = verdict === "approve" ? "changes" : "approve";
    const p = await late("ada", async () => {}, async (p) => p.w.answer(p.w.asAda, (await p.serverCard())._id, other, undefined, other === "changes" ? [{ client_id: "m1", round: 1, quote: "Do one.", body: "from the phone", block_index: 1 }] : undefined));
    expect(p.card()).toMatchObject({ status: "answered", answer_index: other === "approve" ? 0 : 1 });
    expect(p.batch().map((c) => c.id)).toEqual(["n1"]);
    expect(said()).toContain("answered on another device first. Your notes are back on the plan");
    const s = await p.server();
    expect(s.card).toMatchObject({ status: "answered", answer_index: other === "approve" ? 0 : 1 });
    expect(s.sent).toHaveLength(1);
  });

  test("after another device answered and sent the same note: it is not given back as unsent", async () => {
    const p = await planWire();
    await p.open("ada");
    await p.write("n1", "split this step");
    await p.write("n2", "name the owner");
    p.offline();
    await p.write("n2", "name the owner of each step");
    expect(await p.press(verdict)).toBeNull();
    await p.w.answer(p.w.asAda, (await p.serverCard())._id, "changes");
    await p.pull();
    await p.online();
    expect(p.batch().map((c) => c.body)).toEqual(["name the owner of each step"]);
    expect(p.card()).toMatchObject({ status: "answered", answer_index: 1 });
    expect((await p.server()).sent).toHaveLength(1);
  });

  test("by a server that turns the call itself away: the note is back, the card waits, and the person is told once", async () => {
    const p = await late("ada", async () => {}, async (p) => { p.turnAway("Too many requests for this account"); });
    expect(p.refused().map((c) => c.action)).toContain("answerPlanReview");
    expect(p.card().status).toBe("pending");
    expect(p.batch().map((c) => c.id)).toEqual(["n1"]);
    expect(said()).toContain("Too many requests for this account. Your notes are back on the plan");
    expect((await p.server()).sent).toEqual([]);
  });

  test("and one that lands says nothing", async () => {
    const p = await late("ada", async () => {}, async () => {});
    expect(p.card().status).toBe("answered");
    expect(p.batch()).toEqual([]);
    expect(said()).toBeNull();
    expect((await p.server()).sent).toHaveLength(1);
  });
});

// A plan review, second half: whose notes a press sends, two windows of one person told apart without their clocks, a save
// that reaches a note already sent, and the one rule for what a plan's page draws. The world is in planReview.testkit.ts.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { NOW, text, world } from "./planReview.testkit";

setDefaultTimeout(60_000);

describe("one person's press sends that person's notes", () => {
  test("another person's unsent notes are not sent under the presser's name, and stay theirs to send", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    // Bea is asked too: she may write notes on the plan and answer its card.
    await w.t.run(async (ctx) => ctx.db.patch(one.id, { asked_user_ids: [w.ids.ada, w.ids.bea] } as any));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "a1", "ada's note")]);
    await w.writeNotes(w.asBea, one.plan_id, [w.note(one.plan_id, 1, "b1", "bea's draft", "Check one.")]);
    expect((await w.rows("plan_notes")).map((n) => n.client_id).sort()).toEqual(["a1", "b1"]);
    expect(await w.answer(w.asAda, one.id, "changes")).toMatchObject({ ok: true, notes: 1 });
    const [message] = await w.sent();
    expect(message).toContain("ada's note");
    expect(message).not.toContain("bea's draft");
    const after = await w.rows("plan_notes");
    expect(after.find((n) => n.client_id === "b1")?.sent_at).toBeUndefined();
    expect(typeof after.find((n) => n.client_id === "a1")?.sent_at).toBe("number");
  });

  test("Request changes counts only the presser's own notes", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.t.run(async (ctx) => ctx.db.patch(one.id, { asked_user_ids: [w.ids.ada, w.ids.bea] } as any));
    await w.writeNotes(w.asBea, one.plan_id, [w.note(one.plan_id, 1, "b1", "bea's draft")]);
    expect(await w.answer(w.asAda, one.id, "changes")).toMatchObject({ refused: "no_notes" });
    expect((await w.rows("session_decisions"))[0].status).toBe("pending");
  });

  test("the state a person reads holds their own notes and the sent ones, never another person's draft", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.t.run(async (ctx) => ctx.db.patch(one.id, { asked_user_ids: [w.ids.ada, w.ids.bea] } as any));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "a1", "ada's note")]);
    await w.writeNotes(w.asBea, one.plan_id, [w.note(one.plan_id, 1, "b1", "bea's draft")]);
    const ids = async (as: typeof w.asAda) => (await as.query(api.reviewNotes.planReviewState, { plan_id: one.plan_id })).notes.map((n: any) => n.client_id).sort();
    expect(await ids(w.asAda)).toEqual(["a1"]);
    expect(await ids(w.asBea)).toEqual(["b1"]);
    await w.answer(w.asAda, one.id, "changes");
    expect(await ids(w.asBea)).toEqual(["a1", "b1"]);
  });
});

describe("two windows of one person, told apart without their clocks", () => {
  const save = (w: Awaited<ReturnType<typeof world>>, planId: any, d: Record<string, unknown>) => w.writeNotes(w.asAda, planId, [{ client_id: "n1", round: 1, quote: "Do one.", block_index: 1, created_at: NOW, body: "", ...d }]);
  const notes = async (w: Awaited<ReturnType<typeof world>>) => (await w.rows("plan_notes")).sort((a, b) => a.client_id.localeCompare(b.client_id));

  test("the same window's newer text wins by its own clock, an older one changes nothing", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await save(w, one.plan_id, { body: "second", updated_at: NOW - 10, writer: "A", rev: 0 });
    await save(w, one.plan_id, { body: "older", updated_at: NOW - 20, writer: "A", rev: 1 });
    await save(w, one.plan_id, { body: "newer", updated_at: NOW - 5, writer: "A", rev: 1 });
    expect(await notes(w)).toMatchObject([{ body: "newer", rev: 2, writer: "A" }]);
  });

  test("another window is accepted when it built on the revision held, whatever its clock says", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await save(w, one.plan_id, { body: "from A", updated_at: NOW - 5, writer: "A", rev: 0 });
    // B's clock is far behind A's, and B read revision 1.
    await save(w, one.plan_id, { body: "from B", updated_at: NOW - 900_000, writer: "B", rev: 1 });
    expect(await notes(w)).toMatchObject([{ client_id: "n1", body: "from B", rev: 2, writer: "B" }]);
  });

  test("a window that built on an older revision keeps both texts: its own as a note beside the first, once however often it arrives", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await save(w, one.plan_id, { body: "from A", updated_at: NOW - 5, writer: "A", rev: 0 });
    await save(w, one.plan_id, { body: "from B", updated_at: NOW - 1, writer: "B", rev: 0 });
    await save(w, one.plan_id, { body: "from B", updated_at: NOW - 1, writer: "B", rev: 0 });
    const held = await notes(w);
    expect(held.map((n) => [n.client_id, n.body])).toEqual([["n1", "from A"], ["n1~B", "from B"]]);
    expect(held[1]).toMatchObject({ quote: "Do one.", block_index: 1 });
    // B goes on editing: its own note follows, the first stays.
    await save(w, one.plan_id, { body: "B again", updated_at: NOW, writer: "B", rev: 0 });
    expect((await notes(w)).map((n) => [n.client_id, n.body])).toEqual([["n1", "from A"], ["n1~B", "B again"]]);
  });

  test("the same words are never copied, and a window that sends none of this behaves as before", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await save(w, one.plan_id, { body: "same", updated_at: NOW - 5, writer: "A", rev: 0 });
    await save(w, one.plan_id, { body: "same", updated_at: NOW - 1, writer: "B", rev: 0 });
    expect(await notes(w)).toHaveLength(1);
    await save(w, one.plan_id, { body: "old client", updated_at: NOW - 1 });
    expect(await notes(w)).toMatchObject([{ body: "old client" }]);
    await save(w, one.plan_id, { body: "too old", updated_at: NOW - 100 });
    expect(await notes(w)).toMatchObject([{ body: "old client" }]);
  });
});

describe("a save that reaches a note already sent", () => {
  const draft = (planId: any, body: string, over: Record<string, unknown> = {}) => ({ client_id: "n1", round: 1, quote: "Do one.", block_index: 1, created_at: NOW, updated_at: NOW, body, writer: "A", rev: 1, ...over });

  test("other words become a new unsent note that goes with the next press, the same words change nothing", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [draft(one.plan_id, "split this", { rev: 0 })]);
    await w.answer(w.asAda, one.id, "changes");
    await w.writeNotes(w.asAda, one.plan_id, [draft(one.plan_id, "split this")]);
    expect(await w.rows("plan_notes")).toHaveLength(1);
    await w.writeNotes(w.asAda, one.plan_id, [draft(one.plan_id, "typed during the press")]);
    const held = (await w.rows("plan_notes")).sort((a, b) => a.client_id.localeCompare(b.client_id));
    expect(held.map((n) => [n.client_id, n.body, n.sent_at === undefined])).toEqual([["n1", "split this", false], ["n1~A", "typed during the press", true]]);
    const two = await w.ask(text("two"));
    await w.answer(w.asAda, two.id, "changes");
    expect((await w.sent())[1]).toContain("typed during the press");
  });

  test("a repeated delivery of a text already sent, on a note of its own, makes no second copy", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [draft(one.plan_id, "from A", { rev: 0 })]);
    await w.writeNotes(w.asAda, one.plan_id, [draft(one.plan_id, "from B", { writer: "B", rev: 0 })]);
    await w.answer(w.asAda, one.id, "changes");
    expect(await w.rows("plan_notes")).toHaveLength(2);
    await w.writeNotes(w.asAda, one.plan_id, [draft(one.plan_id, "from B", { writer: "B", rev: 0 })]);
    expect(await w.rows("plan_notes")).toHaveLength(2);
  });

  test("a delete of a sent note does nothing", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [draft(one.plan_id, "split this", { rev: 0 })]);
    await w.answer(w.asAda, one.id, "changes");
    await w.asAda.mutation(api.dispatch.dispatch, { action: "removePlanNotes", args: [["n1"]] });
    expect(await w.rows("plan_notes")).toHaveLength(1);
  });
});

describe("one rule for what a plan's page draws", () => {
  const edit = (w: Awaited<ReturnType<typeof world>>) => w.t.run(async (ctx) => {
    const doc = (await ctx.db.query("docs").collect())[0];
    await ctx.db.patch(doc._id, { content: "# Rollout\n\nEdited by hand." });
    return doc._id;
  });
  const seen = async (w: Awaited<ReturnType<typeof world>>, planId: any) => (await w.asAda.query(api.plans.webGet, { id: planId }));

  test("while the agent waits, was sent changes or was dismissed, the page and the document draw the round", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    const docId = await edit(w);
    expect((await seen(w, one.plan_id)).doc_content).toBe(text("one"));
    expect((await w.asAda.query(api.docs.webGet, { id: String(docId) })).content).toBe(text("one"));
    // The docs page reads its detail through taskMining.webGetDocDetail: the same document, the same rule.
    expect((await w.asAda.query(api.taskMining.webGetDocDetail, { id: String(docId) }))?.content).toBe(text("one"));
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "n1", "split this")]);
    await w.answer(w.asAda, one.id, "changes");
    expect((await seen(w, one.plan_id)).doc_content).toBe(text("one"));
    const two = await w.ask(text("two"));
    await w.t.run(async (ctx) => ctx.db.patch(two.id, { status: "dismissed" } as any));
    expect((await seen(w, one.plan_id)).doc_content).toBe(text("two"));
  });

  test("once nobody revises it (approved, taken back, session ended) it is an ordinary plan: the document is drawn and an edit shows", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await edit(w);
    await w.answer(w.asAda, one.id, "approve");
    const approved = await seen(w, one.plan_id);
    expect(approved.doc_content).toBe("# Rollout\n\nEdited by hand.");
    expect(approved.doc_round_hash).toBeUndefined();
    const docRow = (await w.t.run(async (ctx) => ctx.db.query("docs").collect()))[0];
    expect((await w.asAda.query(api.taskMining.webGetDocDetail, { id: String(docRow._id) }))?.content).toBe("# Rollout\n\nEdited by hand.");
    const two = await w.ask(text("two"));
    await w.t.run(async (ctx) => ctx.db.patch(two.id, { status: "withdrawn" } as any));
    expect((await seen(w, one.plan_id)).doc_round_hash).toBeUndefined();
    const three = await w.ask(text("three"));
    expect((await seen(w, one.plan_id)).doc_round_hash).toBeDefined();
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.conv, { ended_at: NOW } as any));
    expect((await seen(w, one.plan_id)).doc_round_hash).toBeUndefined();
    expect(three.round).toBe(3);
  });

  test("a new round replaces the document's text with the file's: an edit made after approval is gone from the document, the earlier text stays in its round", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.answer(w.asAda, one.id, "approve");
    const docId = await edit(w);
    await w.ask(text("two"));
    expect((await w.t.run(async (ctx) => ctx.db.get(docId)))?.content).toContain("Do two.");
    expect((await w.rows("plan_rounds")).map((r) => r.text)).toEqual([text("one"), text("two")]);
  });

  test("a person who reads the session but not the document still reads the round and its hash", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.t.run(async (ctx) => {
      const doc = (await ctx.db.query("docs").collect())[0];
      await ctx.db.patch(doc._id, { workspace: "user:someone-else" } as any);
    });
    const bea = await w.asBea.query(api.plans.webGet, { id: one.plan_id });
    expect(bea?.doc_content).toBe(text("one"));
    expect(bea?.doc_round_hash).toBe((await w.rows("plan_rounds"))[0].hash);
  });
});

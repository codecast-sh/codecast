import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { NOW, text, world } from "./planReview.testkit";
import { PLAN_SENT_NOTES_READ, PLAN_UNSENT_NOTES_MAX } from "@codecast/shared/contracts/planReview";

// The room for notes is one person's: their unsent notes on the plan. Other people's notes and notes already sent use none
// of it, a save or a press that finds no room says so in words and writes nothing it was not asked to, and what one call
// reads is the person's own notes by index, never the plan's whole history of notes.

type W = Awaited<ReturnType<typeof world>>;

async function fill(w: W, planId: any, author: any, n: number, over: { sent?: boolean; prefix?: string } = {}) {
  await w.t.run(async (ctx) => {
    for (let i = 0; i < n; i++) {
      await ctx.db.insert("plan_notes", {
        plan_id: planId, conversation_id: w.ids.conv, round: 1, author_id: author, client_id: `${over.prefix ?? "f"}${i}`, quote: "Do one.", body: `note ${i}`, block_index: 1,
        created_at: NOW + i, updated_at: NOW + i, rev: 1, ...(over.sent ? { sent_at: NOW + i + 1 } : {}),
      } as any);
    }
  });
}
const both = async (w: W) => {
  const one = await w.ask(text("one"));
  await w.t.run(async (ctx) => ctx.db.patch(one.id, { asked_user_ids: [w.ids.ada, w.ids.bea] } as any));
  return one;
};

describe("the room for a person's notes", () => {
  test("other people's notes and notes already sent use none of it", async () => {
    const w = await world();
    const one = await both(w);
    await fill(w, one.plan_id, w.ids.bea, PLAN_UNSENT_NOTES_MAX, { prefix: "b" });
    await fill(w, one.plan_id, w.ids.ada, PLAN_UNSENT_NOTES_MAX, { sent: true, prefix: "s" });
    const saved = await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "mine", "still fits")]);
    expect(saved).toMatchObject({ saved: 1, over: 0 });
    expect((await w.rows("plan_notes")).filter((n) => n.client_id === "mine")).toHaveLength(1);
  });

  test("a save past the room says so in words and writes nothing more, an edit of a held note still lands", async () => {
    const w = await world();
    const one = await both(w);
    await fill(w, one.plan_id, w.ids.ada, PLAN_UNSENT_NOTES_MAX);
    const saved = await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "extra", "one too many"), { ...w.note(one.plan_id, 1, "f3", "edited"), updated_at: NOW + 50 }]);
    expect(saved).toMatchObject({ saved: 1, over: 1, error: expect.stringMatching(/1 note was not saved.*at most 500.*Delete a note/) });
    const rows = await w.rows("plan_notes");
    expect(rows.some((n) => n.client_id === "extra")).toBe(false);
    expect(rows.find((n) => n.client_id === "f3")).toMatchObject({ body: "edited" });
  });

  test("a press that carries a note the plan has no room for goes nowhere, and says what to do", async () => {
    const w = await world();
    const one = await both(w);
    await fill(w, one.plan_id, w.ids.ada, PLAN_UNSENT_NOTES_MAX);
    const refused = await w.answer(w.asAda, one.id, "changes", undefined, [w.note(one.plan_id, 1, "extra", "one too many")]);
    expect(refused).toMatchObject({ refused: "too_many", over: 1, error: expect.stringContaining("Delete a note") });
    expect((await w.rows("session_decisions"))[0].status).toBe("pending");
    expect(await w.sent()).toEqual([]);
    expect((await w.rows("plan_notes")).filter((n) => n.sent_at !== undefined)).toHaveLength(0);
  });

  test("a press with nothing new sends every unsent note and gives the room back", async () => {
    const w = await world();
    const one = await both(w);
    await fill(w, one.plan_id, w.ids.ada, PLAN_UNSENT_NOTES_MAX);
    expect(await w.answer(w.asAda, one.id, "changes")).toMatchObject({ ok: true, notes: PLAN_UNSENT_NOTES_MAX });
    expect((await w.rows("plan_notes")).filter((n) => n.sent_at === undefined)).toHaveLength(0);
    expect(await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "after", "room again")])).toMatchObject({ saved: 1, over: 0 });
  });
});

describe("a note the plan cannot hold is said, not skipped", () => {
  test("a press that carries a note of a round that is not open, or one that is not valid, goes nowhere", async () => {
    const w = await world();
    const one = await both(w);
    const future = await w.answer(w.asAda, one.id, "changes", undefined, [w.note(one.plan_id, 1, "ok", "fine"), w.note(one.plan_id, 5, "far", "from a round that is not open")]);
    expect(future).toMatchObject({ refused: "not_taken", count: 1 });
    const broken = await w.answer(w.asAda, one.id, "changes", undefined, [w.note(one.plan_id, 1, "ok", "fine"), { client_id: "" }]);
    expect(broken).toMatchObject({ refused: "not_taken", count: 1 });
    expect((await w.rows("session_decisions"))[0].status).toBe("pending");
    expect(await w.sent()).toEqual([]);
  });

  test("a save says what it did not hold", async () => {
    const w = await world();
    const one = await both(w);
    const saved = await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "ok", "fine"), w.note(one.plan_id, 5, "far", "later round")]);
    expect(saved).toMatchObject({ saved: 1, refused: ["far"] });
  });
});

describe("what the page reads of a plan with a long history of notes", () => {
  test("the person's own unsent notes, and the newest sent ones only", async () => {
    const w = await world();
    const one = await both(w);
    await fill(w, one.plan_id, w.ids.bea, PLAN_SENT_NOTES_READ + 100, { sent: true, prefix: "old" });
    await fill(w, one.plan_id, w.ids.ada, 3, { prefix: "mine" });
    await fill(w, one.plan_id, w.ids.bea, 5, { prefix: "draft" });
    const state = await w.asAda.query(api.reviewNotes.planReviewState, { plan_id: one.plan_id });
    const ids: string[] = state.notes.map((n: any) => n.client_id);
    expect(ids.filter((i) => i.startsWith("mine"))).toHaveLength(3);
    expect(ids.filter((i) => i.startsWith("draft"))).toHaveLength(0);
    expect(ids.filter((i) => i.startsWith("old"))).toHaveLength(PLAN_SENT_NOTES_READ);
    // The newest sent ones, not the first ones.
    expect(ids).toContain(`old${PLAN_SENT_NOTES_READ + 99}`);
    expect(ids).not.toContain("old0");
  });
});

describe("a comment on the whole plan keeps the round it was written on", () => {
  test("one of round 1 never sent goes with the press of round 2, named with its round, and the server skips nothing", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.answer(w.asAda, one.id, "changes", undefined, [w.note(one.plan_id, 1, "n1", "split it")]);
    const two = await w.ask(text("two"));
    const overview = { client_id: `overview:${two.plan_id}:1`, round: 1, quote: "", body: "smaller steps overall", block_index: -1, created_at: NOW };
    const answered = await w.answer(w.asAda, two.id, "changes", undefined, [overview]);
    expect(answered).toMatchObject({ ok: true, notes: 1 });
    expect((await w.sent()).at(-1)).toContain("Comment on the whole plan (round 1):\nsmaller steps overall");
    // Handed over as round 2's, it names round 1's id: the server says it did not take it, and the press goes nowhere.
    const three = await w.ask(text("three"));
    const wrong = await w.answer(w.asAda, three.id, "changes", undefined, [{ ...overview, client_id: `overview:${three.plan_id}:1`, round: 3 }]);
    expect(wrong).toMatchObject({ refused: "not_taken", count: 1 });
  });
});

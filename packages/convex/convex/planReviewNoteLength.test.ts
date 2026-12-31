import { describe, expect, test } from "bun:test";
import { PLAN_NOTE_ID_MAX_CHARS, PLAN_NOTE_MAX_CHARS, PLAN_NOTE_QUOTE_MAX_CHARS } from "@codecast/shared/contracts/planReview";
import { text, world } from "./planReview.testkit";

// A note past its limits is refused with the reason and never cut: a cut note would reach the agent short, with nobody told.

async function setup() {
  const w = await world();
  const one = await w.ask(text("one"));
  return { w, one };
}

describe("a note that is too long", () => {
  test("is not saved, not cut, and the save says why", async () => {
    const { w, one } = await setup();
    const saved = await w.writeNotes(w.asAda, one.plan_id, [
      w.note(one.plan_id, 1, "fits", "x".repeat(PLAN_NOTE_MAX_CHARS)),
      w.note(one.plan_id, 1, "long-body", "x".repeat(PLAN_NOTE_MAX_CHARS + 1)),
      w.note(one.plan_id, 1, "long-quote", "short", "q".repeat(PLAN_NOTE_QUOTE_MAX_CHARS + 1)),
      w.note(one.plan_id, 1, "i".repeat(PLAN_NOTE_ID_MAX_CHARS + 1), "long id"),
    ]);
    expect(saved).toMatchObject({ saved: 1, skipped: 3, tooLong: 3, error: expect.stringMatching(/3 notes are too long.*20,000 characters each/) });
    const rows = await w.rows("plan_notes");
    expect(rows.map((n) => n.client_id)).toEqual(["fits"]);
    expect(rows[0].body).toHaveLength(PLAN_NOTE_MAX_CHARS);
  });

  test("on a press goes nowhere: not_taken with the reason, no answer, no message, and the notes written before stay unsent", async () => {
    const { w, one } = await setup();
    await w.writeNotes(w.asAda, one.plan_id, [w.note(one.plan_id, 1, "ok", "fine")]);
    const refused = await w.answer(w.asAda, one.id, "changes", undefined, [w.note(one.plan_id, 1, "long", "x".repeat(PLAN_NOTE_MAX_CHARS + 1))]);
    expect(refused).toMatchObject({ refused: "not_taken", count: 1, reason: "too_long", error: expect.stringMatching(/1 note is too long.*20,000 characters/) });
    expect((await w.rows("session_decisions"))[0].status).toBe("pending");
    expect(await w.sent()).toEqual([]);
    expect((await w.rows("plan_notes")).map((n) => [n.client_id, n.sent_at !== undefined])).toEqual([["ok", false]]);
  });

  test("a quoted passage past its limit is refused on a press the same way", async () => {
    const { w, one } = await setup();
    const refused = await w.answer(w.asAda, one.id, "changes", undefined, [w.note(one.plan_id, 1, "q", "words", "q".repeat(PLAN_NOTE_QUOTE_MAX_CHARS + 1))]);
    expect(refused).toMatchObject({ refused: "not_taken", reason: "too_long" });
    expect(await w.sent()).toEqual([]);
  });
});

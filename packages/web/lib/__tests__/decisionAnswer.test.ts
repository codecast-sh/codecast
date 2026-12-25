import { describe, expect, test } from "bun:test";
import { answerView, buildDecisionAnswer, leadingBox, moveInOrder, reviseAnswer, takesReviseNote, togglePicked } from "../decisionAnswer";

const opts = [{ label: "A" }, { label: "B" }, { label: "C" }] as any;

describe("decisionAnswer", () => {
  test("view drops picks past an edited option list and defaults the order", () => {
    const v = answerView({ options: opts.slice(0, 2), kind: "multi" }, { picked: [0, 2], order: [2, 1, 0] });
    expect(v.picked).toEqual([0]);
    expect(v.order).toEqual([0, 1]);
  });

  test("multi needs a pick and sends sorted indexes", () => {
    const d = { options: opts, kind: "multi" as const };
    expect(buildDecisionAnswer(d, answerView(d, {}))).toEqual({ error: "Pick at least one option.", missing: [] });
    const draft = togglePicked(togglePicked({}, 2), 0);
    expect(buildDecisionAnswer(d, answerView(d, draft))).toEqual({ input: { json: [0, 2] } });
    expect(togglePicked(draft, 2)).toEqual({ picked: [0] });
  });

  test("rank sends the reader's order; moves stop at the edges", () => {
    const d = { options: opts, kind: "rank" as const };
    const order = moveInOrder([0, 1, 2], 2, -1)!;
    expect(order).toEqual([0, 2, 1]);
    expect(moveInOrder(order, 0, -1)).toBeNull();
    expect(buildDecisionAnswer(d, answerView(d, { order }))).toEqual({ input: { json: [0, 2, 1] } });
  });

  test("form validates required and numeric fields", () => {
    const d = {
      options: [],
      kind: "form" as const,
      form: { fields: [{ key: "n", label: "Count", type: "number" as const }, { key: "ok", label: "OK", type: "bool" as const }] },
    };
    expect(buildDecisionAnswer(d, answerView(d, {}))).toMatchObject({ missing: ["n", "ok"] });
    expect(buildDecisionAnswer(d, answerView(d, { values: { n: "x", ok: true } }))).toMatchObject({ error: "Count must be a number.", missing: [] });
    expect(buildDecisionAnswer(d, answerView(d, { values: { n: "3", ok: false } }))).toEqual({ input: { json: { n: 3, ok: false }, chosen: true } });
  });

  const menus = {
    options: [],
    kind: "form" as const,
    form: { fields: [
      { key: "region", label: "Region", type: "select" as const, options: ["North", "South"] },
      { key: "size", label: "Size", type: "select" as const, options: ["Small", "Large"] },
      { key: "tell", label: "Send a notice", type: "bool" as const },
    ] },
  };
  test("a menu or a yes/no nobody touched is not sent as its first choice or No", () => {
    expect(answerView(menus, {}).values).toEqual({ region: "", size: "", tell: undefined });
    expect(buildDecisionAnswer(menus, answerView(menus, { values: { region: "South" } }))).toMatchObject({ missing: ["size", "tell"] });
    expect(buildDecisionAnswer(menus, answerView(menus, { values: { region: "South", size: "Small", tell: false } })))
      .toEqual({ input: { json: { region: "South", size: "Small", tell: false }, chosen: true } });
  });
  test("a draft from before keeps what was picked, and drops a choice an edit took off the menu", () => {
    expect(answerView(menus, { values: { region: "North", size: "Medium" } }).values).toEqual({ region: "North", size: "", tell: undefined });
  });
  test("changing an answer starts from it, except the fields nobody confirmed", () => {
    const answered = { ...menus, status: "answered" as const, answer_json: { region: "North", size: "Large", tell: false }, answer_unconfirmed: ["region", "tell"] };
    expect(answerView(answered, {}).values).toEqual({ region: "", size: "Large", tell: undefined });
  });

  test("single has no submit", () => {
    expect(buildDecisionAnswer({ options: opts }, answerView({ options: opts }, {}))).toBeNull();
  });
  test("a Revise option takes a note, and answers that option with the note once one is typed", () => {
    expect(takesReviseNote({ label: "Revise: tell the builder what to change" })).toBe(true);
    expect(takesReviseNote({ label: "[R] Revise" })).toBe(true);
    expect(takesReviseNote({ label: "Ship: retries go live" })).toBe(false);
    expect(takesReviseNote({ label: "No: keep one try" })).toBe(false);
    // A routed option takes the note its route names, whatever its words.
    expect(takesReviseNote({ label: "Cap retries first", route: "revise" })).toBe(true);
    expect(takesReviseNote({ label: "Revise nothing, ship it", route: "ship" })).toBe(false);
    expect(reviseAnswer(2, "   ")).toBeNull();
    expect(reviseAnswer(2, " Cap retries at three. ")).toEqual({ index: 2, text: "Revise: Cap retries at three." });
  });
  test("a single leads with own words; a run's gate only with its Revise note, or nothing", () => {
    expect(leadingBox({ options: opts })).toEqual({ field: "otherText", revise: -1 });
    expect(leadingBox({ options: opts, kind: "multi" })).toEqual({ field: null, revise: -1 });
    const gate = [{ label: "Approve" }, { label: "Revise" }];
    expect(leadingBox({ options: gate, workflow_run_id: "r1" })).toEqual({ field: "reviseNote", revise: 1 });
    expect(leadingBox({ options: opts, workflow_run_id: "r1" })).toEqual({ field: null, revise: -1 });
    // A change card answers only Ship, Revise or Drop: its box is its Revise note, in the card's own draft.
    expect(leadingBox({ options: [{ label: "Ship" }, { label: "Revise" }, { label: "Drop" }], card: {} })).toEqual({ field: "note", revise: 1 });
  });
});

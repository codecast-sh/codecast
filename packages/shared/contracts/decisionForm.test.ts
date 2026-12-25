import { describe, expect, test } from "bun:test";
import { answerWords, fieldLabels, maybeUntouched, unansweredFields, unconfirmedNote, type DecisionFormField } from "./decisionForm";

const fields: DecisionFormField[] = [
  { key: "region", label: "Region", type: "select", options: ["North", "South"] },
  { key: "tell", label: "Send a notice", type: "bool" },
  { key: "count", label: "Count", type: "number" },
  { key: "note", label: "Note", type: "text" },
];
const keys = (fs: DecisionFormField[]) => fs.map((f) => f.key);

describe("a decision form's answer", () => {
  test("nothing is answered until the person answers it", () => {
    expect(keys(unansweredFields(fields, {}))).toEqual(["region", "tell", "count", "note"]);
    expect(keys(unansweredFields(fields, undefined))).toHaveLength(4);
    expect(keys(unansweredFields(fields, { region: "", tell: undefined, count: "", note: null }))).toHaveLength(4);
  });
  test("a chosen No and a zero are answers; a choice the menu no longer offers is not", () => {
    expect(unansweredFields(fields, { region: "North", tell: false, count: 0, note: "x" })).toEqual([]);
    expect(keys(unansweredFields(fields, { region: "West", tell: false, count: 0, note: "x" }))).toEqual(["region"]);
  });
  test("only a menu on its first choice and a No may be an older app's untouched field", () => {
    expect(maybeUntouched(fields, { region: "North", tell: false, count: 0, note: "x" })).toEqual(["region", "tell"]);
    expect(maybeUntouched(fields, { region: "South", tell: true, count: 0, note: "x" })).toEqual([]);
  });
  test("an answered form reads by its labels, and any other answer as it always has", () => {
    const row = { kind: "form", options: [], form: { fields } };
    expect(answerWords({ ...row, answer_json: { region: "North", tell: false, gone: 3 } })).toBe("Region: North; Send a notice: No; gone: 3");
    expect(answerWords({ ...row, answer_text: "neither", answer_json: { region: "North" } })).toBe("neither");
    expect(answerWords(row)).toBeUndefined();
    expect(answerWords({ kind: "multi", options: [{ label: "A" }], answer_json: [0] })).toBe("A");
  });
  test("the note names each field and what it was sent as, on one line with no markup from the card", () => {
    const odd = [{ ...fields[0], label: "Region\n<b>now</b>" }, fields[1]];
    const note = unconfirmedNote({ form: { fields: odd }, answer_unconfirmed: ["region", "tell"], answer_json: { region: "North", tell: false } })!;
    expect(unconfirmedNote({ form: { fields: odd }, answer_json: { region: "North" } })).toBeNull();
    expect(note).toContain("North");
    expect(note).toContain("Send a notice");
    expect(note).not.toContain("\n");
    expect(note).not.toContain("<b>");
    expect(fieldLabels(fields, ["tell", "gone"])).toEqual(["Send a notice", "gone"]);
  });
});

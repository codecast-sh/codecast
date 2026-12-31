import { describe, expect, test } from "bun:test";
import {
  GITHUB_FIELDS, KANEO_FIELDS, LINEAR_FIELDS, TRACKER_FIELD_LIMITS, safeTrackerUrl, shownTrackerFields, trackerFieldSpecs, trackerFieldValue,
} from "./trackerFields";

describe("the description", () => {
  test("is per tracker, in display order, and read-only", () => {
    expect(trackerFieldSpecs("github").map((s) => s.key)).toEqual(["milestone", "issue_type"]);
    expect(trackerFieldSpecs("linear").map((s) => s.key)).toEqual(["cycle", "estimate", "project", "project_milestone", "due_date"]);
    expect(trackerFieldSpecs("kaneo").map((s) => s.key)).toEqual(["start_date", "due_date"]);
    for (const s of [...GITHUB_FIELDS, ...LINEAR_FIELDS, ...KANEO_FIELDS]) expect(s.editable).toBe(false);
  });
  test("a tracker this build does not know has none, and so does codecast's own", () => {
    expect(trackerFieldSpecs("jira")).toEqual([]);
    expect(trackerFieldSpecs("constructor")).toEqual([]);
    expect(trackerFieldSpecs(undefined)).toEqual([]);
  });
  test("keys are unique within a tracker", () => {
    for (const list of [GITHUB_FIELDS, LINEAR_FIELDS, KANEO_FIELDS]) expect(new Set(list.map((s) => s.key)).size).toBe(list.length);
  });
});

describe("a value", () => {
  const link = GITHUB_FIELDS[0]!;
  test("a link keeps a web address and drops any other", () => {
    expect(trackerFieldValue(link, { text: "v1", url: "https://github.com/o/r/milestone/1" })).toEqual({ key: "milestone", type: "link", text: "v1", url: "https://github.com/o/r/milestone/1" });
    expect(trackerFieldValue(link, { text: "v1", url: "javascript:alert(1)" })).toEqual({ key: "milestone", type: "link", text: "v1" });
    expect(safeTrackerUrl("data:text/html,x")).toBeUndefined();
    expect(safeTrackerUrl("https://x.test/" + "a".repeat(TRACKER_FIELD_LIMITS.url))).toBeUndefined();
  });
  test("text is collapsed and cut, and empty is none", () => {
    expect(trackerFieldValue(link, { text: "  a\n\nb  " })?.text).toBe("a b");
    expect(trackerFieldValue(link, { text: "x".repeat(5000) })?.text?.length).toBe(TRACKER_FIELD_LIMITS.text);
    expect(trackerFieldValue(link, { text: "   " })).toBeNull();
    expect(trackerFieldValue(link, { text: 7 as any })).toBeNull();
  });
  test("a cut never leaves half an emoji", () => {
    const text = trackerFieldValue(link, { text: `${"a".repeat(TRACKER_FIELD_LIMITS.text - 1)}\u{1f680} and more` })?.text;
    expect(text).toBe("a".repeat(TRACKER_FIELD_LIMITS.text - 1));
    expect(trackerFieldValue(link, { text: `${"a".repeat(TRACKER_FIELD_LIMITS.text - 2)}\u{1f680} and more` })?.text?.endsWith("\u{1f680}")).toBe(true);
  });
  test("a number must be finite and a date must be one", () => {
    const [, estimate, , , due] = LINEAR_FIELDS as any;
    expect(trackerFieldValue(estimate, { number: 3 })?.number).toBe(3);
    expect(trackerFieldValue(estimate, { number: NaN })).toBeNull();
    expect(trackerFieldValue(estimate, { number: "3" as any })).toBeNull();
    expect(trackerFieldValue(due, { date: "2026-12-31" })?.date).toBe("2026-12-31");
    expect(trackerFieldValue(due, { date: "2026-12-31T10:00:00.000Z" })?.date).toBe("2026-12-31T10:00:00.000Z");
    expect(trackerFieldValue(due, { date: "tomorrow" })).toBeNull();
    expect(trackerFieldValue(due, { date: "2026-13-45" })).toBeNull();
  });
});

describe("what a screen draws", () => {
  test("the description's order, only what the row holds", () => {
    const shown = shownTrackerFields("linear", [
      { key: "estimate", type: "number", number: 5 },
      { key: "cycle", type: "choice", text: "#12" },
    ]);
    expect(shown.map((s) => s.spec.key)).toEqual(["cycle", "estimate"]);
  });
  test("a task with no row, or an empty one, shows nothing", () => {
    expect(shownTrackerFields("github", undefined)).toEqual([]);
    expect(shownTrackerFields("github", [])).toEqual([]);
  });
  test("a key or a type from a newer server is skipped, not drawn wrong", () => {
    const shown = shownTrackerFields("github", [
      { key: "issue_type", type: "choice", text: "Bug" },
      { key: "sprint_goal", type: "choice", text: "new key" },
      { key: "milestone", type: "rating", text: "new type" },
      { key: "milestone", type: "rating", number: 4 },
    ]);
    expect(shown.map((s) => s.spec.key)).toEqual(["issue_type"]);
  });
  test("a value that disagrees with the description's type is skipped", () => {
    expect(shownTrackerFields("github", [{ key: "milestone", type: "choice", text: "v1" }])).toEqual([]);
  });
});

test("a value keeps no control character and no mark that turns text around", () => {
  const value = trackerFieldValue({ key: "project", label: "Project", type: "link", editable: false }, { text: "\u001b]0;owned\u0007Mobile \u202Eapp\u2066", url: "https://linear.app/x" });
  expect(value?.text).toBe("]0;ownedMobile app");
});

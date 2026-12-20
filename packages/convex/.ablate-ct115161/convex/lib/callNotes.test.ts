import { describe, expect, test } from "bun:test";
import { CALL_NOTES_SCHEMA, NOTES_MAX_CHARS, callNotesRequest, callNotesSource, formatCallNotes, parseCallNotesReply } from "./callNotes";

const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");

describe("callNotesSource", () => {
  test("folds one speaker's lines into a turn led by its line numbers", () => {
    const src = callNotesSource(
      [
        { seq: 1, speaker: "Ana", text: words(100) },
        { seq: 2, speaker: "Ana", text: "and more" },
        { seq: 3, speaker: "Ben", text: words(200) },
      ],
      "huddle",
    )!;
    const lines = src.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0].startsWith("[1-2] Ana: w0")).toBe(true);
    expect(lines[0].endsWith("and more")).toBe(true);
    expect(lines[1].startsWith("[3] Ben: ")).toBe(true);
  });

  test("an undiarized recording keeps every line and names nobody", () => {
    const src = callNotesSource(
      [
        { seq: 1, speaker: "Speaker", text: words(150) },
        { seq: 2, speaker: "Speaker", text: words(150) },
      ],
      "recording",
    )!;
    expect(src.split("\n").map((l) => l.slice(0, 6))).toEqual(["[1] w0", "[2] w0"]);
  });

  test("a short call gets no notes", () => {
    expect(callNotesSource([{ seq: 1, speaker: "Ana", text: words(40) }], "huddle")).toBeNull();
  });

  test("a call over the cap keeps whole turns from its tail", () => {
    const lines = Array.from({ length: 4000 }, (_, i) => ({ seq: i + 1, speaker: i % 2 ? "Ana" : "Ben", text: words(30) }));
    const src = callNotesSource(lines, "huddle")!;
    expect(src.length).toBeLessThanOrEqual(NOTES_MAX_CHARS);
    expect(src.startsWith("[")).toBe(true);
    expect(src.endsWith(words(30))).toBe(true);
  });
});

test("the request asks the strong model for the schema's shape", () => {
  const req = callNotesRequest("[1] Ana: hi", { kind: "huddle", started_at: 0, ended_at: 30 * 60_000 });
  expect(req.output_schema).toBe(CALL_NOTES_SCHEMA);
  expect(req.prompt).toContain("about 30 min");
  expect(req.prompt.endsWith("[1] Ana: hi")).toBe(true);
});

test("the request names the call's line span and a topic count from its length", () => {
  const req = callNotesRequest("[4-6] Ana: hi\n[7] Ben: ok\n[8-12] Ana: done", { kind: "huddle", started_at: 0, ended_at: 42 * 60_000 });
  expect(req.prompt).toContain("from line 4 to line 12");
  expect(req.prompt).toContain("usually holds about 4 of them");
  expect(req.prompt).not.toContain("identified by voice");
  const rec = callNotesRequest("[1] hi\n[2] ok", { kind: "recording", started_at: 0, ended_at: 60_000 });
  expect(rec.prompt).toContain("Nobody in this transcript is identified by voice");
});

describe("parseCallNotesReply", () => {
  const reply = {
    brief: "Ship Thursday behind a flag",
    overview: "They decided to ship.",
    topics: [
      { title: "Release", gist: "When to ship.", points: ["Staging is done", 7], from: 9, to: 3 },
      { title: "Bad", gist: "Cites a line the call never had.", points: [], from: 500, to: 501 },
    ],
    decisions: [{ text: "Ship Thursday", by: "Ana", at: 4 }, { text: "Cites nowhere", at: 999 }, { by: "nobody" }],
    open_questions: [{ text: "Who watches errors?", raised_by: "" }],
    disagreements: [
      { topic: "Flag", positions: [{ who: "Ana", view: "Yes" }, { who: "Ben", view: "No" }], at: 5 },
      { topic: "One side", positions: [{ who: "Ana", view: "Yes" }] },
    ],
    facts: [{ label: "Error budget", value: "0.1%", at: 2 }],
  };

  test("keeps what cites this call's lines and drops what cannot stand", () => {
    const n = parseCallNotesReply(`here: ${JSON.stringify(reply)}`, 10);
    expect(n.topics).toEqual([{ title: "Release", gist: "When to ship.", points: ["Staging is done"], from: 3, to: 9 }]);
    expect(n.decisions).toEqual([{ text: "Ship Thursday", by: "Ana", at: 4 }, { text: "Cites nowhere" }]);
    expect(n.open_questions).toEqual([{ text: "Who watches errors?" }]);
    expect(n.disagreements).toHaveLength(1);
    expect(n.facts).toEqual([{ label: "Error budget", value: "0.1%", at: 2 }]);
  });

  test("a reply with no overview fails the run", () => {
    expect(() => parseCallNotesReply(JSON.stringify({ brief: "x" }), 10)).toThrow();
    expect(() => parseCallNotesReply("no json", 10)).toThrow();
  });

  test("formats as text with line refs", () => {
    const text = formatCallNotes(parseCallNotesReply(JSON.stringify(reply), 10), "cl-7");
    expect(text).toContain("Release (cl-7:3-9)");
    expect(text).toContain("- Ship Thursday (Ana) (cl-7:4)");
    expect(text).toContain("    Ben: No");
  });
});

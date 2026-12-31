import { describe, expect, test } from "bun:test";
import { InvalidArgumentError } from "commander";
import { countOption, countOrDateOption, idKindOf, nonNegativeCountOption, searchWindow, stateOption, unknownActionError, withSessionIdHint, wrongKindIdError, SESSION_ID_HINT } from "./argChecks";

describe("countOption", () => {
  test("takes a whole number of 1 or more", () => {
    expect(countOption("5")).toBe(5);
    expect(countOption("200")).toBe(200);
  });
  test("refuses what the server would reject with a validator dump", () => {
    for (const bad of ["abc", "0", "-3", "2.5", "", "5x"]) {
      expect(() => countOption(bad)).toThrow(InvalidArgumentError);
    }
  });
});

describe("nonNegativeCountOption", () => {
  test("allows 0 for context windows", () => {
    expect(nonNegativeCountOption("0")).toBe(0);
    expect(() => nonNegativeCountOption("x")).toThrow(InvalidArgumentError);
  });
});

describe("search --after and --before", () => {
  test("a number is a message count, a date passes through, anything else names both forms", () => {
    expect(countOrDateOption("3")).toBe(3);
    for (const date of ["7d", "2w", "24h", "yesterday", "2026-09-01"]) expect(countOrDateOption(date)).toBe(date);
    for (const bad of ["x", "-1", ""]) expect(() => countOrDateOption(bad)).toThrow("Pass a number of messages, or a date.");
  });
  test("a date sets the search's window and shows no context; a count leaves the window alone", () => {
    expect(searchWindow({ after: "7d", before: 0 })).toEqual({ after: 0, before: 0, start: "7d", end: undefined });
    expect(searchWindow({ after: 2, before: "yesterday", start: "2w" })).toEqual({ after: 2, before: 0, start: "2w", end: "yesterday" });
    expect(() => searchWindow({ after: "7d", before: 0, start: "2w" })).toThrow("pass one");
  });
});

describe("stateOption", () => {
  test("passes every value the server's filter knows, aliases included", () => {
    for (const ok of ["needs-input", "needs_input", "done", "working", "dormant", "hibernated", "idle", "pinned", "live", "blocked", "parked"]) {
      expect(stateOption(ok)).toBe(ok);
    }
  });
  test("all clears the filter", () => {
    expect(stateOption("all")).toBeUndefined();
    expect(stateOption("ALL")).toBeUndefined();
  });
  test("refuses a value the server would read as no filter, naming the valid ones", () => {
    expect(() => stateOption("bogus")).toThrow(/needs-input, done, working, dormant/);
  });
});

describe("unknownActionError", () => {
  test("is null for a known or absent action", () => {
    expect(unknownActionError("decisions", undefined, ["add", "delete"])).toBeNull();
    expect(unknownActionError("decisions", "add", ["add", "delete"])).toBeNull();
  });
  test("names the actions and suggests the near one", () => {
    const msg = unknownActionError("decisions", "ad", ["add", "delete"])!;
    expect(msg.split("\n")).toEqual([
      "error: unknown command 'ad'",
      "Next step: did you mean 'cast decisions add'?",
      "Commands: add, delete (omit it to list). Run 'cast decisions --help' for each.",
    ]);
  });
  test("offers no suggestion for a word near nothing", () => {
    expect(unknownActionError("learn", "zzzzzzzz", ["add", "show"])).not.toContain("did you mean");
  });
});

describe("withSessionIdHint", () => {
  test("adds where to find ids to a not-found error only", () => {
    expect(withSessionIdHint("Conversation not found")).toBe(`Conversation not found. ${SESSION_ID_HINT}`);
    expect(withSessionIdHint("Unauthorized")).toBe("Unauthorized");
  });

  // `cast read jx77txf 1:2` printed a bare "Error: Access denied".
  test("says why access is denied and what to do", () => {
    expect(withSessionIdHint("Access denied")).toContain("private to its owner, or in a team you are not a member of");
  });
});

describe("the kind a short id names", () => {
  test("a change is told apart from a task and from prose", () => {
    expect(idKindOf("CHG-7")).toBe("change");
    expect(idKindOf("chg-over")).toBeNull();
    expect(wrongKindIdError("chg-7", { kind: "task", example: "ct-12", find: "cast task ls lists them" })).toBe("chg-7 is a change, not a task. Task ids look like ct-12; cast task ls lists them.");
  });
});

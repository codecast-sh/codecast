import { describe, expect, test } from "bun:test";
import { projectsWithLines, parseStandingSection, standingLineAgeDays, standingLineFor, standingLineStale, standingDropRefusal } from "./briefStanding";

// Where it stands (scopes-and-feed.md F5.2): one section in the brief, one
// line per project, the date the role wrote it at the end of the line.

const DAY = 86_400_000;

describe("parseStandingSection", () => {
  test("reads the lines under the heading, the project before the colon, the date at the end", () => {
    const brief = [
      "Calling: two markets filled",
      "Status: working",
      "",
      "## Where it stands",
      "- Union goals: two markets filled this week; the third waits on a lawyer. (2026-09-23)",
      "- **Growth** — not a line, no colon",
      "1. pj-abc Growth: no pages shipped since the redesign started; the copy is with Ada (2026-09-16)",
      "- Billing (2026-09-20): invoices ship again since Tuesday",
      "- Empty:",
      "",
      "## Goals: Ashot",
      "- Not standing: a goal",
    ].join("\n");
    const lines = parseStandingSection(brief);
    expect(lines.map((l) => l.project)).toEqual(["Union goals", "pj-abc Growth", "Billing"]);
    expect(lines[2]).toMatchObject({ text: "invoices ship again since Tuesday", written_on: "2026-09-20" });
    expect(lines[0]).toMatchObject({ text: "two markets filled this week; the third waits on a lawyer.", written_on: "2026-09-23", written_at: Date.parse("2026-09-23T00:00:00Z") });
    expect(lines[1]).toMatchObject({ text: "no pages shipped since the redesign started; the copy is with Ada", written_on: "2026-09-16" });
  });

  test("a line with no date has no age; a bad date is kept as words", () => {
    const [a, b] = parseStandingSection("## Where it stands\n- Growth: waiting on the lawyer\n- Union: shipped (2026-13-45)");
    expect(a.written_at).toBeNull();
    expect(standingLineAgeDays(a, Date.now())).toBeNull();
    expect(b.text).toBe("shipped (2026-13-45)");
  });

  test("no section, no lines", () => {
    expect(parseStandingSection("Growth is steady\n## Goals: Ashot\n- Growth: not this")).toEqual([]);
    expect(parseStandingSection(null)).toEqual([]);
  });
});

describe("standingLineFor", () => {
  const lines = parseStandingSection("## Where it stands\n- Growth: fine (2026-09-01)\n- pj-xyz: stuck (2026-09-20)\n- Growth review: also a project");
  test("matches a project by title, whole and case blind", () => {
    expect(standingLineFor(lines, { title: "growth" })?.text).toBe("fine");
    expect(standingLineFor(lines, { title: "Growth review" })?.text).toBe("also a project");
    expect(standingLineFor(lines, { title: "Growth pages" })).toBeNull();
  });
  test("matches a project by short id", () => {
    expect(standingLineFor(lines, { title: "Something else", short_id: "pj-xyz" })?.text).toBe("stuck");
  });
  test("only projects with a line are listed, in scope order", () => {
    const listed = projectsWithLines(lines, [{ title: "Nothing here" }, { title: "Something else", short_id: "pj-xyz" }]);
    expect(listed.map((x) => x.line.text)).toEqual(["stuck"]);
  });
});

describe("age", () => {
  test("a line older than a week is stale; a fresh one is not", () => {
    const [line] = parseStandingSection("## Where it stands\n- Growth: fine (2026-09-01)");
    const at = Date.parse("2026-09-01T00:00:00Z");
    expect(standingLineStale(line, at + 6 * DAY)).toBe(false);
    expect(standingLineStale(line, at + 8 * DAY)).toBe(true);
    expect(standingLineAgeDays(line, at + 8 * DAY + 3600_000)).toBe(8);
  });
});

describe("standingDropRefusal", () => {
  const had = "State\n\n## Where it stands\n- Growth: two pages shipped. (2026-11-10)\n- Ops: quiet. (2026-11-11)";
  test("refuses only when the heading goes", () => {
    expect(standingDropRefusal(had, "State\n\nno section")).toContain("these 2 lines");
    expect(standingDropRefusal(had, "State\n\nno section")).toContain("- Ops: quiet.");
    expect(standingDropRefusal(had, "State\n\n## Where it stands\n")).toBeNull();
    expect(standingDropRefusal(had, "State\n\n## Where it stands\n- Ops: quiet. (2026-11-11)")).toBeNull();
    expect(standingDropRefusal("State only", "State again")).toBeNull();
    expect(standingDropRefusal(null, "State")).toBeNull();
  });
  test("clips long lines and caps the list", () => {
    const many = `## Where it stands\n${Array.from({ length: 7 }, (_, i) => `- P${i}: ${"x".repeat(120)} (2026-11-10)`).join("\n")}`;
    const msg = standingDropRefusal(many, "gone")!;
    expect(msg).toContain("these 7 lines");
    expect(msg).toContain("(and 2 more)");
    expect(msg).not.toContain("- P5:");
    expect(msg.split("\n").find((l) => l.includes("- P0:"))!.length).toBeLessThanOrEqual(84);
  });
});

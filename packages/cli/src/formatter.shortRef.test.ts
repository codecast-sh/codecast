import { describe, expect, test } from "bun:test";
import { formatContextResults, formatFeedResults, formatListResults, formatSearchResults, formatSessionChangeLine } from "./formatter";

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

// A row whose 7-char short id another session shares must print the longer
// prefix the server sends, or an agent copying it from the feed or the watch
// stream reaches the other session (jx74a65 → jx74a653, Dec 14).
describe("feed, list and watch lines with a shared short id", () => {
  test("a feed card prints the prefix that reaches it", () => {
    const out = strip(formatFeedResults({
      conversations: [{
        id: "jx74a65", short_id: "jx74a65t", title: "Desk lead", project_path: null,
        updated_at: new Date().toISOString(), message_count: 4, work_state: "working", preview: [],
      }],
      scope: "g",
    } as any));
    expect(out).toContain("   jx74a65t | ");
    expect(out).toContain("cast read jx74a65t <range>");
    expect(out).not.toMatch(/cast (read|diff) jx74a65 /);
  });

  test("a search hit's read hint prints the prefix that reaches it", () => {
    const out = strip(formatSearchResults({
      total_matches: 1,
      conversations: [{
        id: "jx74a65", short_id: "jx74a65t", title: "Desk lead", project_path: null, updated_at: new Date().toISOString(),
        message_count: 40, work_state: "working", matches: [{ message_id: "m1", line: 3, role: "user", content: "hello" }], context: [],
      }],
    } as any));
    expect(out).toContain("cast read jx74a65t#m1");
  });

  test("a context row and its footer print the prefix that reaches it", () => {
    const out = strip(formatContextResults({
      query: "desk",
      sessions: [{ id: "jx74a65", short_id: "jx74a65t", title: "Desk lead", project_path: null, updated_at: new Date().toISOString(), message_count: 4, match_type: "text", work_state: "idle" } as any],
      related_files: [],
    }));
    expect(out).toContain("[jx74a65t]");
    expect(out).toContain("cast read jx74a65t <range>");
  });

  test("a list row prints the prefix that reaches it", () => {
    const out = strip(formatListResults({
      conversations: [{ id: "jx74a65", short_id: "jx74a65t", title: "Desk lead", subtitle: "sub", project_path: null, updated_at: new Date().toISOString(), message_count: 4 }],
      scope: "global",
    }));
    expect(out).toContain("jx74a65t ");
  });

  test("a watch change line prints the prefix, on a transition and when the row leaves", () => {
    expect(strip(formatSessionChangeLine({ id: "jx74a65", short_id: "jx74a65t", title: "Desk lead", from: "working", to: "idle" }))).toContain(" jx74a65t ");
    expect(strip(formatSessionChangeLine({ id: "jx74a65", short_id: "jx74a65t", title: "Desk lead", from: "working", to: null }))).toContain(" jx74a65t ");
  });
});

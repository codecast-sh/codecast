import { describe, expect, test } from "bun:test";
import { formatFocus, formatFocusWhy, formatNotifyList, parseNotifyLevel } from "./notifyCommand";

describe("cast notify", () => {
  test("each level has a word, and a stray word names none", () => {
    expect(parseNotifyLevel("all")).toBe("all");
    expect(parseNotifyLevel("needs-input")).toBe("needs_input");
    expect(parseNotifyLevel("Mute")).toBe("muted");
    expect(parseNotifyLevel("default")).toBe("default");
    expect(parseNotifyLevel("unmute")).toBe("default");
    expect(parseNotifyLevel("loud")).toBeNull();
  });

  test("the list is newest first, one line per session", () => {
    const lines = formatNotifyList(
      [
        { conversation_id: "jx7aaaa0000", level: "muted", updated_at: 1 },
        { conversation_id: "jx7bbbb0000", level: "all", updated_at: 2 },
      ],
      (id) => (id.startsWith("jx7b") ? "Fix billing" : "Old run"),
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toStartWith("jx7bbbb  every message");
    expect(lines[0]).toEndWith("Fix billing");
    expect(lines[1]).toStartWith("jx7aaaa  muted");
    expect(formatNotifyList([{ conversation_id: "jx7cccc0000", level: "all", updated_at: 3 }], () => "")[0]).toBe("jx7cccc  every message");
    expect(formatNotifyList([], () => "")).toHaveLength(1);
  });
});

describe("cast notify focus", () => {
  test("one line per workspace, All or Top N", () => {
    expect(formatFocus([
      { workspace: "team:x", name: "Codecast", top: 10 },
      { workspace: "user:me", name: "Personal", top: null },
    ])).toEqual(["Codecast  Top 10", "Personal  All"]);
  });

  test("why names the verdict, the line and the priority", () => {
    expect(formatFocusWhy({ reason: "out_of_top", title: "Fix billing", top: 2, priority: { short_id: "pri-3", rank: 3, title: "Cleanup" } }))
      .toBe("Fix billing: held: it serves a priority outside your top 2 (pri-3, #3: Cleanup)");
    expect(formatFocusWhy({ reason: "all", title: "Fix billing", top: null, priority: null })).toBe("Fix billing: rings: its workspace is set to All");
  });
});

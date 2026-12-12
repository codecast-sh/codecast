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
  test("off says how to turn it on; on lists each workspace's priorities, ringing or held, with the overrides", () => {
    expect(formatFocus({ focus: { on: false, top: 3 }, priorities: [] })[0]).toContain("off");
    const lines = formatFocus({
      focus: { on: true, top: 1, unfiled: false },
      priorities: [
        { _id: "a", short_id: "pri-1", title: "Launch", workspace: "team:x", workspace_name: "Codecast", rank: 1, rings: true, override: null },
        { _id: "b", short_id: "pri-2", title: "Release", workspace: "team:x", workspace_name: "Codecast", rank: 2, rings: true, override: "always" },
        { _id: "c", short_id: "pri-3", title: "Cleanup", workspace: "team:x", workspace_name: "Codecast", rank: 3, rings: false, override: null },
      ],
    });
    expect(lines).toEqual([
      "Only my top priorities: on, top 1 of each list. Sessions with no priority of yours: held.",
      "",
      "Codecast",
      "  ●  1  pri-1    Launch",
      "  ●  2  pri-2    Release  (pinned: always rings)",
      "  ○  3  pri-3    Cleanup",
    ]);
  });

  test("why names the verdict and the priority", () => {
    expect(formatFocusWhy({ reason: "out_of_set", title: "Fix billing", priority: { short_id: "pri-3", rank: 3, title: "Cleanup" } }))
      .toBe("Fix billing: held: it serves a priority outside your focus (pri-3, #3: Cleanup)");
  });
});

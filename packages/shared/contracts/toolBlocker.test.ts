import { describe, expect, test } from "bun:test";
import { agentSetupLines, groupSharedBlockers, nextToolBlocker, openToolBlocker } from "./agentToolSetup";

const failed = (tool: "browser" | "computer") => ["error: the cast bridge extension is not connected", ...agentSetupLines(tool)].join("\n");

describe("nextToolBlocker", () => {
  test("a tool result carrying the setup marker stamps its tool and time", () => {
    expect(nextToolBlocker([{ timestamp: 100, tool_results: [{ content: failed("browser") }] }], undefined)).toEqual({ tool: "browser", at: 100 });
  });

  test("rows without the marker stamp nothing", () => {
    expect(nextToolBlocker([{ timestamp: 100, tool_results: [{ content: "ok connected" }] }, { timestamp: 120 }], undefined)).toBeNull();
  });

  test("the newest marker in a batch wins", () => {
    const rows = [
      { timestamp: 100, tool_results: [{ content: failed("browser") }] },
      { timestamp: 130, tool_results: [{ content: failed("computer") }] },
    ];
    expect(nextToolBlocker(rows, undefined)).toEqual({ tool: "computer", at: 130 });
  });

  test("a re-sync of an older row leaves the newer stamp alone", () => {
    expect(nextToolBlocker([{ timestamp: 100, tool_results: [{ content: failed("browser") }] }], { tool: "browser", at: 100 })).toBeNull();
    expect(nextToolBlocker([{ timestamp: 90, tool_results: [{ content: failed("computer") }] }], { tool: "browser", at: 100 })).toBeNull();
  });
});

describe("openToolBlocker", () => {
  test("open until a person next sends the session something", () => {
    expect(openToolBlocker({ tool_blocker: { tool: "browser", at: 100 }, last_person_turn_at: 50 })).toBe("browser");
    expect(openToolBlocker({ tool_blocker: { tool: "browser", at: 100 } })).toBe("browser");
    expect(openToolBlocker({ tool_blocker: { tool: "browser", at: 100 }, last_person_turn_at: 150 })).toBeNull();
  });

  test("no blocker, or a tool this build does not know, is not open", () => {
    expect(openToolBlocker({})).toBeNull();
    expect(openToolBlocker({ tool_blocker: { tool: "printer", at: 100 } })).toBeNull();
  });
});

describe("groupSharedBlockers", () => {
  const row = (id: string, tool?: string, device = "mac", at = 100) => ({ _id: id, owner_device_id: device, tool_blocker: tool ? { tool, at } : null });

  test("two or more sessions on the same machine's setup become one group; the rest keep their order", () => {
    const rows = [row("a"), row("b", "browser", "mac", 120), row("c"), row("d", "browser", "mac", 90)];
    const { groups, rest } = groupSharedBlockers(rows);
    expect(groups.map((g) => [g.key, g.since, g.sessions.map((s) => s._id)])).toEqual([["browser:mac", 90, ["b", "d"]]]);
    expect(rest.map((r) => r._id)).toEqual(["a", "c"]);
  });

  test("a lone blocked session keeps its own card", () => {
    const { groups, rest } = groupSharedBlockers([row("a", "browser"), row("b")]);
    expect(groups).toEqual([]);
    expect(rest.map((r) => r._id)).toEqual(["a", "b"]);
  });

  test("different machines or different tools are different blockers", () => {
    const rows = [row("a", "browser", "mac"), row("b", "browser", "mini"), row("c", "computer", "mac"), row("d", "browser", "mac")];
    const { groups, rest } = groupSharedBlockers(rows);
    expect(groups.map((g) => g.sessions.map((s) => s._id))).toEqual([["a", "d"]]);
    expect(rest.map((r) => r._id)).toEqual(["b", "c"]);
  });
});

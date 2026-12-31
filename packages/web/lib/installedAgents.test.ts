import { describe, expect, test } from "bun:test";
import { agentToSwitchTo, lacksAgent, missingAgentReason } from "./installedAgents";
import { newSessionAgentHold } from "./newSessionAgentHold";
import { moveAgentOptions } from "./sessionControl";

const mac = { agent_clis: ["claude", "codex"] };

describe("agents a machine lacks", () => {
  test("only a machine that reported its agents rules one out, and never the hosted assistant", () => {
    expect(lacksAgent(mac, "antigravity")).toBe(true);
    expect(lacksAgent(mac, "claude_code")).toBe(false);
    expect(lacksAgent(mac, "codecast")).toBe(false);
    expect(lacksAgent({}, "antigravity")).toBe(false);
    expect(lacksAgent(undefined, "antigravity")).toBe(false);
  });

  test("a session carries on with Claude, else with an agent the machine has", () => {
    expect(agentToSwitchTo(undefined, "antigravity")?.type).toBe("claude_code");
    expect(agentToSwitchTo({ agent_clis: ["codex"] }, "antigravity")?.type).toBe("codex");
    expect(agentToSwitchTo({ agent_clis: [] }, "antigravity")).toBeNull();
    expect(agentToSwitchTo(undefined, "claude_code")).toBeNull();
  });

  test("switch, fork and hand off say an agent is not installed there", () => {
    const pins = ["claude", "codex", "antigravity"];
    const on = (device: any) => Object.values(moveAgentOptions("claude_code", 4, pins, device)).map((list) => list.find((o) => o.type === "antigravity")?.disabledReason);
    expect(on(mac)).toEqual(["not installed", "not installed", "not installed"]);
    expect(on(undefined)).not.toContain("not installed");
  });

  test("a new session waits while its machine lacks its agent, and goes once either changes", () => {
    const machines = [{ device_id: "a", label: "Mac Mini", platform: "darwin", ...mac }, { device_id: "b", label: "Studio", platform: "darwin", agent_clis: ["antigravity"] }, { device_id: "c", label: "Old", platform: "darwin" }];
    const hold = (row: any) => newSessionAgentHold({ sessions: { s: row }, conversations: {}, machineRoster: machines }, "s");
    expect(hold({ agent_type: "antigravity", target_device_id: "a" })).toBe("Antigravity isn't installed on Mac Mini. Pick another agent or machine");
    expect(hold({ agent_type: "antigravity", target_device_id: "b" })).toBeNull();
    expect(hold({ agent_type: "claude_code", target_device_id: "a" })).toBeNull();
    expect(hold({ agent_type: "antigravity", target_device_id: "c" })).toBeNull();
    expect(hold({ agent_type: "antigravity" })).toBeNull();
    // It already runs somewhere: what a message waits on there is the held message's to say.
    expect(hold({ agent_type: "antigravity", owner_device_id: "a", message_count: 4 })).toBeNull();
    expect(missingAgentReason(undefined, "antigravity")).toBeNull();
  });
});

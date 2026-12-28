import { describe, expect, test } from "bun:test";
import { agentToSwitchTo, lacksAgent } from "./installedAgents";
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
});

import { describe, expect, test } from "bun:test";
import { agentVoiced, liveAgentRoutes } from "../useRoomAgents";

const conv = "k".repeat(32);

describe("the room's agent chips", () => {
  test("Scribe and routes that are not live sessions get no chip", () => {
    const routes = [
      { kind: "session", target: conv, mode: "live" },
      { kind: "session", target: "s".repeat(32), mode: "live", role: "scribe" },
      { kind: "session", target: "d".repeat(32), mode: "digest" },
      { kind: "channel", target: "c1", mode: "live" },
    ];
    expect(liveAgentRoutes(routes).map((r) => r.target)).toEqual([conv]);
  });

  test("Mute is offered only for an agent with a voice the mute list can name", () => {
    expect(agentVoiced({ kind: "session", target: conv }, conv)).toBe(true);
    expect(agentVoiced({ kind: "session", target: conv, face: false }, conv)).toBe(false);
    expect(agentVoiced({ kind: "session", target: "jx7armt" }, "jx7armt")).toBe(false);
  });
});

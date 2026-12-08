import { describe, expect, test } from "bun:test";
import { sessionCardLine } from "../sessionCardLine";

// ct-107059: a message sent to an agent that is mid-turn waits until the turn
// ends (or until the agent reads its type-ahead box). The row said only
// "Sending" / "waiting for the agent to confirm delivery" for minutes, so the
// person could not tell why nothing was happening.
const NOW = 1_800_000_000_000;
const busy = {
  _id: "s1",
  is_connected: true,
  agent_status: "working",
  agent_status_updated_at: NOW - 30_000,
  message_count: 40,
  started_at: NOW - 3_600_000,
  updated_at: NOW - 5_000,
} as const;

describe("a send waiting on a busy agent's turn", () => {
  test("the row names the turn it waits on, not a bare Sending", () => {
    const line = sessionCardLine({ row: busy as any, status: "working", now: NOW, live: { pendingSend: true } });
    expect(line.reason).not.toBe("Sending");
    expect(`${line.reason ?? ""} ${line.reasonTitle ?? ""}`).toMatch(/turn/i);
  });

  test("guard: a send to an idle agent still says Sending", () => {
    const idle = { ...busy, agent_status: "idle" };
    expect(sessionCardLine({ row: idle as any, status: "working", now: NOW, live: { pendingSend: true } }).reason).toBe("Sending");
  });
});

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

describe("what a waiting send says, and whether the row offers Send now", () => {
  const line = (row: object, live: object, hosted = false) => sessionCardLine({ row: row as any, status: "working", now: NOW, live, hosted });

  test("held for the end of the turn: Up next, delivered by releasing the line", () => {
    const l = line(busy, { heldForTurn: true });
    expect(l.reason).toBe("Up next");
    expect(l.reasonTitle).toMatch(/turn ends/);
    expect(l.deliverNow).toBe("held");
  });

  test("sent to an agent mid-turn: waits on its turn, delivered by stopping it", () => {
    const l = line(busy, { pendingSend: true });
    expect(l.reason).toBe("Waiting on its turn");
    expect(l.reasonTitle).toMatch(/after its current step, or when the turn ends/);
    expect(l.deliverNow).toBe("in_input");
  });

  test("on its way to an agent with no turn running: Sending, nothing to stop", () => {
    const l = line({ ...busy, agent_status: "idle" }, { pendingSend: true });
    expect(l.reason).toBe("Sending");
    expect(l.deliverNow).toBeNull();
  });

  test("a hosted session says none of it", () => {
    for (const live of [{ heldForTurn: true }, { pendingSend: true }]) {
      expect(line(busy, live, true).deliverNow).toBeNull();
      expect(line(busy, live, true).reason).toBeNull();
    }
  });

  test("a settled send shows no reason and no control", () => {
    const l = line(busy, {});
    expect(l.reason).toBeNull();
    expect(l.deliverNow).toBeNull();
  });
});

describe("sendWaitOf reads both homes of a waiting send", () => {
  test("an unconfirmed send and a held line, each on its own", async () => {
    const { sendWaitOf, sendWaitWakeSig } = await import("../sendWait");
    const st = {
      pendingMessages: { a: [{ _id: "optimistic_1", content: "hi", timestamp: Date.now() }], b: [{ _id: "x", content: "done", _isSettled: true }] },
      pendingMessageStatus: { c: { inflight: [{ message_id: "m", created_at: 1, status: "held", queued: true, content: "later" }] }, d: { inflight: [{ message_id: "n", created_at: 1, status: "pending", content: "now" }] } },
    };
    expect(sendWaitOf(st, "a")).toEqual({ pendingSend: true, heldForTurn: false });
    expect(sendWaitOf(st, "b")).toEqual({ pendingSend: false, heldForTurn: false });
    expect(sendWaitOf(st, "c")).toEqual({ pendingSend: false, heldForTurn: true });
    expect(sendWaitOf(st, "d")).toEqual({ pendingSend: false, heldForTurn: false });
    expect(sendWaitWakeSig(st)).toBe("a:10,c:01");
  });
});

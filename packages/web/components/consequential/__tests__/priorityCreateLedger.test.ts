import { describe, expect, test } from "bun:test";
import { priorityCreateLedger } from "../priorityCreateLedger";
import { assertGlance } from "./glance";

describe("priorityCreateLedger", () => {
  test("for an owner whose priorities run sessions: names the agent it starts and how to stop it", () => {
    const l = priorityCreateLedger("Ship the board", { task: "ct-12" }, true);
    expect(l.subject).toBe("Ship the board");
    expect(l.rows.find((r) => r.k === "Holds")?.v).toBe("ct-12, off your other priorities");
    expect(l.rows.find((r) => r.k === "Its agent")).toEqual({ k: "Its agent", v: "Starts now", tone: "warn" });
    expect(l.stop).toBe("Set aside, then kill its session");
    expect(l.confirm).toBe("Make priority");
    assertGlance(l);
  });

  test("from a call's ask, with no sessions: no agent and nothing to stop", () => {
    const l = priorityCreateLedger("Hire a designer", { ask: true }, false);
    expect(l.rows.find((r) => r.k === "Takes up")?.v).toBe("This call's ask");
    expect(l.rows.find((r) => r.k === "Its agent")?.v).toBe("None");
    expect(l.stop).toBeUndefined();
    assertGlance(l);
  });
});

import { describe, expect, test } from "bun:test";
import { priorityCreateLedger } from "../priorityCreateLedger";
import { assertGlance } from "./glance";

describe("priorityCreateLedger", () => {
  test("from a task: what it holds, and no agent to start or stop", () => {
    const l = priorityCreateLedger("Ship the board", { task: "ct-12" });
    expect(l.subject).toBe("Ship the board");
    expect(l.rows).toEqual([{ k: "Holds", v: "ct-12, off your other priorities" }, { k: "Placed", v: "Last on your list" }]);
    expect(l.stop).toBeUndefined();
    expect(l.confirm).toBe("Make priority");
    assertGlance(l);
  });

  test("from a call's ask", () => {
    const l = priorityCreateLedger("Hire a designer", { ask: true });
    expect(l.rows.find((r) => r.k === "Takes up")?.v).toBe("This call's ask");
    assertGlance(l);
  });
});

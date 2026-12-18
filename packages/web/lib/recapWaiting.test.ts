// What the "Since you looked" tile calls waiting on the person: the session's
// open decisions and questions, taken from its real pending rows.
// Run: bun test lib/recapWaiting.test.ts
import { describe, expect, test } from "bun:test";
import { decisionQueueItems } from "./decisionQueue";
import { waitingOnYou } from "./recapWaiting";

const row = (id: string, status: string, over: Record<string, unknown> = {}) =>
  ({ _id: id, conversation_id: "c1", question: `Question ${id}`, options: [{ label: "Yes" }, { label: "No" }], status, blocking: false, created_at: 1, ...over }) as any;

describe("waiting on you", () => {
  test("is the pending rows and only them", () => {
    const rows = {
      a: row("a", "pending"),
      b: row("b", "answered"),
      c: row("c", "dismissed"),
      d: row("d", "withdrawn"),
      e: row("e", "pending", { blocking: true }),
    };
    const items = waitingOnYou(decisionQueueItems(rows, {}));
    expect(items.map((i) => i.question).sort()).toEqual(["Question a", "Question e"]);
  });

  test("leaves out a question a role holds, which is the lead's to clear", () => {
    const rows = { a: row("a", "pending"), b: row("b", "pending", { holder: { kind: "role", id: "r1" } }) };
    expect(waitingOnYou(decisionQueueItems(rows, {})).map((i) => i.question)).toEqual(["Question a"]);
  });

  test("is empty when nothing is open", () => {
    expect(waitingOnYou([])).toEqual([]);
    expect(waitingOnYou(decisionQueueItems({ b: row("b", "answered") }, {}))).toEqual([]);
  });
});

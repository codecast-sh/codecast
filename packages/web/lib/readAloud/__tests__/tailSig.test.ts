import { expect, test } from "bun:test";
import { tailSig, type Row } from "../tailSig";

const row = (n: number, content = "x"): Row => ({ _id: `m${n}`, role: "assistant", timestamp: n, content });

test("the same tail is the same number", () => {
  expect(tailSig([row(1), row(2)])).toBe(tailSig([row(1), row(2)]));
  expect(tailSig(undefined)).toBe(tailSig([]));
});

test("a new row, a longer reply, a replaced row or a tool call changes it", () => {
  const base = tailSig([row(1), row(2)]);
  expect(tailSig([row(1), row(2), row(3)])).not.toBe(base);
  expect(tailSig([row(1), row(2, "xx")])).not.toBe(base);
  expect(tailSig([row(1), row(9)])).not.toBe(base);
  // A tool call that joins a row already here says its text was not the answer.
  expect(tailSig([row(1), { ...row(2), tool_calls: [{}] }])).not.toBe(base);
});

test("only the last few rows count", () => {
  const rows = Array.from({ length: 20 }, (_, i) => row(i));
  const older = rows.map((r, i) => (i === 0 ? { ...r, content: "changed" } : r));
  expect(tailSig(older)).toBe(tailSig(rows));
});

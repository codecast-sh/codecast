import { expect, test } from "bun:test";
import { afterLayout } from "../afterLayout";

// A write ahead of a read in the same pass lays the page out again inside
// script (ct-112330): every job reads before any of them writes.
test("a pass runs every job's reads before any job's write", async () => {
  const order: string[] = [];
  afterLayout(() => { order.push("read hold"); return () => order.push("write hold"); });
  afterLayout(() => { order.push("read sticky"); });
  afterLayout(() => { order.push("read clamp"); return () => order.push("write clamp"); });
  await new Promise((r) => setTimeout(r, 0));
  expect(order).toEqual(["read hold", "read sticky", "read clamp", "write hold", "write clamp"]);
});

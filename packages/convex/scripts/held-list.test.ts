import { expect, test } from "bun:test";
import { pushRefusal, treeHasHeldList } from "./held-list";

test("only the table's own drop refuses, and the tree is asked only when prod was not read", () => {
  const unasked = () => { throw new Error("asked the tree"); };
  expect(pushRefusal({ drops: ["fn:dataSync:heldChanges", "index:data_sync_held.by_user_at", "table:data_sync_held_old"] }, unasked)).toBeNull();
  expect(pushRefusal({ drops: ["fn:x:y", "table:data_sync_held"] }, unasked)).toContain("ask the session with the infra lead role");
  expect(pushRefusal(null, () => true)).toBeNull();
  expect(pushRefusal(null, () => false)).toContain("Try again when prod can be read");
});

test("this tree's own schema can be asked", async () => {
  const schema = (await import("../convex/schema")).default as { tables: Record<string, unknown> };
  expect(treeHasHeldList()).toBe("data_sync_held" in schema.tables);
});

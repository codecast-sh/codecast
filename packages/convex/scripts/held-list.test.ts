import { expect, setDefaultTimeout, test } from "bun:test";
import { pushRefusal, treeHasHeldList } from "./held-list";

// Loading the whole schema takes a busy machine more than bun's five seconds.
setDefaultTimeout(30_000);

const never = () => { throw new Error("asked"); };

test("a diff decides by itself: only the table's own drop refuses", async () => {
  expect(await pushRefusal({ drops: ["fn:dataSync:heldChanges", "index:data_sync_held.by_user_at", "table:data_sync_held_old"] }, never, never)).toBeNull();
  const refused = await pushRefusal({ drops: ["fn:x:y", "table:data_sync_held"] }, never, never);
  expect(refused).toMatchObject({ prodUnread: false });
  expect(refused!.reason).toContain("ask the session with the infra lead role");
});

test("without a diff a tree with the table goes out, and one without it is judged by prod", async () => {
  expect(await pushRefusal(null, () => true, never)).toBeNull();
  expect(await pushRefusal(null, () => false, async () => ({ drops: [] }))).toBeNull();
  expect(await pushRefusal(null, () => false, async () => ({ drops: ["table:data_sync_held"] }))).toMatchObject({ prodUnread: false });
  const unread = await pushRefusal(null, () => false, async () => null);
  expect(unread).toMatchObject({ prodUnread: true });
  expect(unread!.reason).toContain("Try again when prod can be read");
});

test("this tree's own schema can be asked", async () => {
  const schema = (await import("../convex/schema")).default as { tables: Record<string, unknown> };
  expect(treeHasHeldList()).toBe("data_sync_held" in schema.tables);
});

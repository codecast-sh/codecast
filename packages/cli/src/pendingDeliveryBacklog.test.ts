import { expect, test } from "bun:test";
import { createPendingDeliveryBatches } from "./pendingDeliveryBatches";

test("an alert reached on a later page gets a slot before busy sessions repeat", async () => {
  // The first device page can be filled by fewer than ten conversations.
  // Every poll repeats those heads alongside a rotating slice of other sessions.
  const busy = Array.from({ length: 8 }, (_, i) => ({ conversation_id: String(i) }));
  const started: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const dispatch = createPendingDeliveryBatches(async ([row]) => {
    started.push(row.conversation_id);
    await gate;
  });
  const first = dispatch(busy);
  await Bun.sleep(0);
  const later = dispatch([...busy, { conversation_id: "alert" }]);
  release();
  await Promise.all([first, later]);
  expect(started.indexOf("alert")).toBe(8);
  expect(started).toHaveLength(17);
});

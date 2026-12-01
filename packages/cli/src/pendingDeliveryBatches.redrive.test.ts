import { expect, test } from "bun:test";
import { createPendingDeliveryBatches } from "./pendingDeliveryBatches";
import { pollUntil } from "./test-helpers/pollUntil";

// ct-104077. The daemon writes "injected" for the message it is delivering
// before its paste, so the pending-messages subscription pushes again while
// that delivery is still running. A message the person sent meanwhile rides
// that push, the batcher drops it because its conversation is active, and when
// the delivery ends nothing changes in the query result, so no push follows:
// the message waits for the 60s fallback poll, past the web's 45s grace, and
// the person sees "No confirmation from the agent yet" and presses Resend.
test("a message pushed while its conversation is mid-delivery is delivered once that delivery ends, without another push", async () => {
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const delivered: string[] = [];
  const dispatch = createPendingDeliveryBatches<{ conversation_id: string; content: string; _id: string }>(async rows => {
    for (const row of rows) {
      if (row._id === "m1") await firstGate;
      delivered.push(row._id);
    }
  }, () => true);

  // First push: m1 pending, delivery starts and is still running (paste, echo wait).
  const first = dispatch([{ _id: "m1", conversation_id: "live", content: "first" }]);
  await Bun.sleep(0);
  // Second push, caused by m1 going "injected": only m2 is pending now.
  const second = dispatch([{ _id: "m2", conversation_id: "live", content: "second" }]);
  await Bun.sleep(0);
  releaseFirst();
  await Promise.all([first, second]);

  // No further push arrives (the query result is unchanged: m2 is still pending).
  await pollUntil(() => delivered.includes("m2"), "m2 delivered after m1's delivery ended", { ms: 2000 }).catch(() => {});
  expect(delivered).toEqual(["m1", "m2"]);
});

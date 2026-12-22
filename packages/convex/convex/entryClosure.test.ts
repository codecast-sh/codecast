import { expect, test } from "bun:test";
import { join } from "node:path";
import { staticClosure } from "./staticClosure.testkit";

// Every call into a module instantiates the files it loads statically, each one
// a lookup behind the backend's single module-cache lock, so the closure of the
// modules prod calls most is what caps the whole backend's throughput
// (ct-112010). On 2026-12-16 one import cycle put 614 to 631 convex files
// behind each of these entries; ct-113167 cut it.
//
// Counted: convex files only, type-only imports and import() excluded. A budget
// fails when an import pulls an entry back into a heavy graph. Break such an
// edge by moving the shared pure helper into a lib/ leaf, importing types with
// `import type`, or calling the other module's function through
// `ctx.runMutation(internal.x.y)` (never import(): queries and mutations refuse
// it). Raise a budget only for growth the entry itself needs.
// 2026-12-22: users, conversations, messages, cloud and devices sat at their
// budgets, and lib/queueWait is the one more in each: every mutation that sends
// a message or moves a session keeps the queue's clock through functions.ts.
const BUDGETS: Record<string, number> = {
  "users.ts": 161,
  "conversations.ts": 202, // 2026-12-20: main sat at 200, and placing a new session by its owner's repo link (lib/repoLinkPlacement, a leaf over lib/access) is the one more
  "agentTasks.ts": 180,
  "messages.ts": 151,
  "idleSummary.ts": 150,
  "notifications.ts": 160,
  "teams.ts": 150,
  "cloud.ts": 126,
  "capabilities.ts": 60,
  "harnessChanges.ts": 110,
  "devices.ts": 146,
  "machineResources.ts": 80,
  "pendingMessages.ts": 110,
};

for (const [entry, budget] of Object.entries(BUDGETS)) {
  test(`${entry} loads at most ${budget} convex files statically`, () => {
    const files = [...staticClosure(join(import.meta.dir, entry))].filter((f) => f.startsWith(`${import.meta.dir}/`));
    expect(files.length).toBeLessThanOrEqual(budget);
  });
}

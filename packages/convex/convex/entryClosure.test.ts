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
const BUDGETS: Record<string, number> = {
  "users.ts": 160,
  "conversations.ts": 203, // 2026-12-27: main sat at 202, and the write layer that keeps answered decisions searchable (lib/decisionSearch, a leaf over lib/wellFormed, wrapped into every mutation's db by functions.ts) is the one more
  "agentTasks.ts": 180,
  "messages.ts": 150,
  "idleSummary.ts": 150,
  "notifications.ts": 160,
  "teams.ts": 150,
  "cloud.ts": 126, // 2026-12-24: main sat at 125, and peer-browser handlers (lib/peerBrowser, a leaf over apiTokens + deviceRouting) are the one more
  "capabilities.ts": 60,
  "harnessChanges.ts": 110,
  "devices.ts": 146, // 2026-12-27: main sat at 145; the one more is lib/decisionSearch, as for conversations.ts
  "machineResources.ts": 80,
  "pendingMessages.ts": 110,
};

for (const [entry, budget] of Object.entries(BUDGETS)) {
  test(`${entry} loads at most ${budget} convex files statically`, () => {
    const files = [...staticClosure(join(import.meta.dir, entry))].filter((f) => f.startsWith(`${import.meta.dir}/`));
    expect(files.length).toBeLessThanOrEqual(budget);
  });
}

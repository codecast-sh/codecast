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
// 2026-12-27: users, conversations, messages and devices each sat at their budget, and the one more is
// lib/sessionNarrativeTrigger, a leaf over the generated api: removing or rewriting a session's words, or handing it to
// a new owner, drops the overview made from them in the same mutation, and a turn's end asks for a new one.
const BUDGETS: Record<string, number> = {
  "users.ts": 163, // 2026-12-29: main sat at 161. The two more are who may read a profile's activity (lib/activityAccess) and the list of rows that act as an account (lib/accountAccess, a leaf that imports nothing), shared by sign-in and account deletion
  "conversations.ts": 205, // 2026-12-26: main sat at 201, and the one helper that turns a storage id into an address (lib/storageUrl, a leaf that imports nothing) is the one more. 2026-12-30: blame reads the rows of a sha within limits (lib/commitRows), and whether a repository is the person's own (lib/ownRemote) is asked before a moved session clones it
  "agentTasks.ts": 180,
  "messages.ts": 151,
  "idleSummary.ts": 150,
  "notifications.ts": 160,
  "teams.ts": 152, // 2026-12-30: main sat at 150. The two more are what removing a member ends: the seat in a running call (lib/callSeatEnd) and the rows that act as an account (lib/accountAccess), leaves that load no other convex file
  "cloud.ts": 126, // 2026-12-24: main sat at 125, and peer-browser handlers (lib/peerBrowser, a leaf over apiTokens + deviceRouting) are the one more
  "capabilities.ts": 60,
  "harnessChanges.ts": 110,
  "devices.ts": 148, // 2026-12-29: main sat at 147, and whether a repository is the person's own (lib/ownRemote), asked before a moved session clones it, is the one more. 2026-12-29: main sat at 146, and removing a machine kept for its records releases its stopped sessions (lib/recordsHold, which loads nothing devices.ts did not load already) is the one more
  "machineResources.ts": 80,
  "pendingMessages.ts": 110,
};

for (const [entry, budget] of Object.entries(BUDGETS)) {
  test(`${entry} loads at most ${budget} convex files statically`, () => {
    const files = [...staticClosure(join(import.meta.dir, entry))].filter((f) => f.startsWith(`${import.meta.dir}/`));
    expect(files.length).toBeLessThanOrEqual(budget);
  });
}

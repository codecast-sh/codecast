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
// 2026-12-29: users, conversations, cloud and devices each allow one more for lib/machineChange, the leaf every writer of a session's machine asks whether that machine is held.
// 2026-12-27: users and conversations sat at their budget again, and the one more is lib/answerRoute, a leaf over the
// shared contracts: the rule for priority cards (lib/priorityCardAccess) reads an answer's route.
// users and teams now load sealedPlaces to carry the account selected for a
// GitHub or Slack token through to the action that sends it.
// 2027-01-02: users, conversations, agentTasks, messages, teams, cloud and devices sat at the end of their room, and the one more is
// lib/lineMarks, a leaf that imports nothing: every wrapped mutation drops a saved line number its write makes wrong.
const BUDGETS: Record<string, number> = {
  "users.ts": 169, // 2027-01-02: main sat at the end of its room, and a person's message settling what a blocked session told them (lib/blockedTold and lib/blockedAsk, with lib/decisionRing, which load nothing else new) is the two more, the third in its room. 2027-01-02: main sat at the end of its room, and whether the person has a phone that may be texted (lib/textRail, a leaf over the generated api), which the heartbeat tells each machine, is the one more. 2026-12-30: lib/sealedPlaces (above) is the one more. 2026-12-29: main sat at 161. The two more are who may read a profile's activity (lib/activityAccess) and the list of rows that act as an account (lib/accountAccess, a leaf over the generated api), shared by sign-in and account deletion
  "conversations.ts": 213, // 2027-01-02: main sat 6 into its room, and a session that pins itself blocked pushes to its person's phone (lib/blockedTold, lib/blockedAsk, lib/blockedPush, and the push outbox: pushRouter with three leaves) is the seven more. 2026-12-26: main sat at 201, and the one helper that turns a storage id into an address (lib/storageUrl, a leaf that imports nothing) is the one more. 2026-12-30: blame reads the rows of a sha within limits (lib/commitRows), and whether a repository is the person's own (lib/ownRemote) is asked before a moved session clones it. 2026-12-31: main sat at the end of its room, and the order of a move between machines (lib/moveOrder), which says whether an end or a new id comes from an older copy, is the one more
  "agentTasks.ts": 186, // 2027-01-02: main sat 6 or 7 into its room, and what a blocked session told its person (lib/blockedTold, a leaf that loads nothing), with lib/blockedAsk over it, takes the last of it. 2026-12-30: main sat 8 into its room, and what a trigger may pin and who may read it (lib/agentTaskPins, which loads nothing else new) is the one more. 2026-12-30: main sat 7 into its room, and a doc limited to its owner is told in three small files (lib/docLimit, a leaf every access check reads; lib/limitedDoc; lib/roleDocs), which load nothing else new
  "messages.ts": 153, // 2027-01-02: main sat 6 or 7 into its room, and what a blocked session told its person (lib/blockedTold, a leaf that loads nothing), with lib/blockedAsk over it, takes the last of it.
  "idleSummary.ts": 150,
  "notifications.ts": 160,
  "teams.ts": 157, // 2027-01-02: main sat 6 or 7 into its room, and what a blocked session told its person (lib/blockedTold, a leaf that loads nothing), with lib/blockedAsk over it, takes the last of it. 2026-12-30: opening a stored GitHub token where it is sent (lib/sealedPlaces above, with lib/sealed and lib/keyService, leaves that reach no app module) is the three more. 2026-12-30: main sat at 150. The two more are what removing a member ends: the seat in a running call (lib/callSeatEnd) and the rows that act as an account (lib/accountAccess), leaves that load no other convex file
  "cloud.ts": 132, // 2027-01-02: main sat 7 into its room, and lib/blockedTold, lib/blockedAsk and lib/decisionRing (as in users.ts) are the three more. 2026-12-29: main sat at 126, and opening a stored GitHub token where it is sent (lib/sealed, lib/sealedPlaces, lib/keyService, leaves that reach no app module) are the three more. 2026-12-24: main sat at 125, and peer-browser handlers (lib/peerBrowser, a leaf over apiTokens + deviceRouting) are the one more
  "capabilities.ts": 60,
  "harnessChanges.ts": 110,
  "devices.ts": 154, // 2027-01-02: main sat at the end of its room, and lib/blockedTold with lib/blockedAsk (as in users.ts) are the two more. 2027-01-01: which session speaks for a role now (lib/roleSeats, which loads nothing devices.ts did not load already), asked before a send reaches an earlier seat, is one more. 2027-01-01: main sat at the end of its room, and the request to read a session (lib/readAccess, which loads nothing devices.ts did not load already) is the one more. 2026-12-29: main sat at 147, and whether a repository is the person's own (lib/ownRemote), asked before a moved session clones it, is the one more. 2026-12-29: main sat at 146, and removing a machine kept for its records releases its stopped sessions (lib/recordsHold, which loads nothing devices.ts did not load already) is the one more
  "machineResources.ts": 80,
  "pendingMessages.ts": 110,
};

// Room above each budget. Most budgets are main's own count, so without it any change that adds one small shared
// file fails here, and two that each pass alone fail together. What this test guards against is a heavy graph
// coming back, which adds files by the hundred. Growth inside the room needs no edit above.
const ROOM = 8;

for (const [entry, budget] of Object.entries(BUDGETS)) {
  test(`${entry} loads at most ${budget} convex files statically (and ${ROOM} of room)`, () => {
    const files = [...staticClosure(join(import.meta.dir, entry))].filter((f) => f.startsWith(`${import.meta.dir}/`));
    expect(files.length).toBeLessThanOrEqual(budget + ROOM);
  });
}

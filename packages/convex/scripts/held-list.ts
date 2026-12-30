// THE HELD LIST STAYS IN THE TREE. While a machine is kept for its records, the
// backend holds deletions and changes of the shared data folders back and
// keeps them in this table. A push of a tree without it passes them all on to
// every machine, and nothing brings the files back. So such a push is refused
// for what the tree holds, whatever prod has: a prod that lost the table to an
// older watcher is repaired from a tree that has it, never kept without it.
//
// Both push paths ask here before their typecheck and again right before the
// push: deploy.sh runs this file, the dev watcher (gated-push.ts) calls
// pushRefusal. There is no switch.
//
// Usage: exit 0 when the push may go on, else 1 with the reason on stderr.
//   bun scripts/held-list.ts
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { namesFromSchema, type SchemaJson } from "./prod-diff";

export const HELD_TABLE = "data_sync_held";

/** Whether this tree's schema has the table. "unread" when it did not load, so nobody can say. */
export type TreeHold = "has" | "lacks" | "unread";
const LACKS = 3;

/** Read in a child process, so a long-lived caller sees the files as they are now. */
export function treeHold(): TreeHold {
  const { status } = spawnSync(process.execPath, [import.meta.path, "--tree"], { stdio: "ignore", timeout: 60_000 });
  return status === 0 ? "has" : status === LACKS ? "lacks" : "unread";
}

/** Why a push must not go out. `retry`: the tree could not be read, so asking again later can end differently. */
export type Refusal = { reason: string; retry: boolean };

/** The refusal of a push, or null when it may go out. */
export function pushRefusal(hold: TreeHold = treeHold()): Refusal | null {
  if (hold === "has") return null;
  if (hold === "unread") {
    return { retry: true, reason: `REFUSING to push: this tree's schema could not be loaded, so nobody can say whether it has the table ${HELD_TABLE}, which holds deletions and changes of shared folders back. `
      + "Try again once convex/schema.ts loads." };
  }
  return { retry: false, reason: `REFUSING to push: this tree has no table ${HELD_TABLE}. It holds deletions and changes of shared folders back, and a backend without it would pass them on to every machine. `
    + "Deploy from a tree that contains the table. If a change that carries it failed to land, land that one again; if one took it out, bring it back. "
    + "There is no switch to get past this: ask the session with the infra lead role." };
}

if (import.meta.main) {
  if (process.argv[2] === "--tree") {
    const schema = (await import(join(import.meta.dir, "..", "convex", "schema.ts"))).default as { export: () => string };
    process.exit(namesFromSchema(JSON.parse(schema.export()) as SchemaJson).includes(`table:${HELD_TABLE}`) ? 0 : LACKS);
  }
  const refusal = pushRefusal();
  if (refusal) console.error(refusal.reason);
  process.exit(refusal ? 1 : 0);
}

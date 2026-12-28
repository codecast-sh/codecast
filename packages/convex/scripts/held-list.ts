// THE HELD LIST STAYS ON PROD. While a machine is kept for its records, the
// backend holds deletions and changes of the shared data folders back and
// keeps them in this table. A push of a tree without it would pass them all on
// to every machine, and nothing brings the files back. So such a push is
// refused when prod has the table, and also when prod cannot be read to tell. A
// diff that failed says nothing of the kind (one module that does not load is
// enough), so then prod itself is asked.
//
// Both push paths ask here, right after prod-diff.ts: deploy.sh runs this file,
// the dev watcher (gated-push.ts) calls pushRefusal. There is no switch.
//
// Usage: exit 0 when the push may go on, else 1 with the reason on stderr.
//   bun scripts/held-list.ts --changes <file>   what `prod-diff.ts --out` wrote
//   bun scripts/held-list.ts --now              reads prod itself, when the diff failed or the push waited since; needs the admin key
//   bun scripts/held-list.ts --tree             exit 0 when this tree's schema has the table
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { namesFromSchema, prodNames, readCredentials, type SchemaJson } from "./prod-diff";

export const HELD_TABLE = "data_sync_held";
const HELD_NAME = `table:${HELD_TABLE}`;

type Drops = { drops: string[] };

/** Whether this tree's schema has the table, read in a child process so a long-lived caller sees the files as they are
 *  now. A schema that cannot be loaded counts as one without it. */
export function treeHasHeldList(): boolean {
  return spawnSync(process.execPath, [import.meta.path, "--tree"], { stdio: "ignore", timeout: 60_000 }).status === 0;
}

/** Why a push must not go out. `prodUnread`: prod did not answer, so asking again later can end differently. */
export type Refusal = { reason: string; prodUnread: boolean };

/** The refusal of a push, or null when it may go out. `changes` is what prod-diff.ts said, null when it could not tell:
 *  then a tree without the table is judged by prod as it is now. */
export async function pushRefusal(changes: Drops | null, treeHasIt: () => boolean = treeHasHeldList, readProd: () => Promise<Drops | null> = readNow): Promise<Refusal | null> {
  if (!changes && treeHasIt()) return null;
  const known = changes ?? await readProd();
  if (known && !known.drops.includes(HELD_NAME)) return null;
  return { reason: refusalText(!known), prodUnread: !known };
}

function refusalText(prodUnread: boolean): string {
  if (prodUnread) {
    return `REFUSING to push: prod could not be read, and this tree has no table ${HELD_TABLE}. If prod has it, prod holds deletions and changes of shared folders back, `
      + "and this push would pass them on to every machine. Try again when prod can be read.";
  }
  return `REFUSING to push: prod holds deletions and changes of shared folders back (table ${HELD_TABLE}), and this tree would pass them on to every machine. `
    + "Deploy from a tree that contains the table. If a change that carries it failed to land, land that one again. "
    + "There is no switch to get past this: ask the session with the infra lead role.";
}

function readChanges(file: string | undefined): Drops | null {
  try {
    const drops = JSON.parse(readFileSync(file!, "utf8")).drops;
    return Array.isArray(drops) ? { drops } : null;
  } catch {
    return null;
  }
}

/** The one drop this file asks about, from prod as it is now, for a tree known to lack the table. */
async function readNow(): Promise<Drops | null> {
  try {
    const { url, key } = readCredentials();
    return key ? { drops: (await prodNames(url, key)).filter((n) => n === HELD_NAME) } : null;
  } catch {
    return null;
  }
}

async function main(argv: string[]): Promise<number> {
  if (argv[0] === "--tree") {
    const schema = (await import(join(import.meta.dir, "..", "convex", "schema.ts"))).default as { export: () => string };
    return namesFromSchema(JSON.parse(schema.export()) as SchemaJson).includes(HELD_NAME) ? 0 : 1;
  }
  if (argv[0] !== "--now" && argv[0] !== "--changes") {
    console.error("usage: held-list.ts --changes <file> | --now | --tree");
    return 2;
  }
  const refusal = await pushRefusal(argv[0] === "--now" ? null : readChanges(argv[1]));
  if (refusal) console.error(refusal.reason);
  return refusal ? 1 : 0;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}

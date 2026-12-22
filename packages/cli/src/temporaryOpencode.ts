// OpenCode sessions of a temporary session the server has hard-deleted.
//
// OpenCode keeps every session of a store in one SQLite database, so the session is
// never removed by touching a file. This module reads the stores read-only to decide,
// and OpenCode's own `opencode session delete` does the removal, only when:
//   - the session sits in the machine store alone (a profile store, #496, belongs to
//     its profile: left, and the log says so),
//   - it has no child session (the command also deletes children, which nobody asked for),
//   - no OpenCode process runs (its args never carry the id, so any one counts), and
//     nothing in it moved lately (a write in the store is the other sign that a TUI holds
//     the session).
// The deletion counts as done only once the row is gone from the store when read back.

import * as fs from "node:fs";
import { openOpencodeDb } from "./opencodeStorageQuery.js";
import type { FileDeps, Outcome } from "./temporaryLocalFiles.js";

export interface OpencodeStore {
  path: string;
  /** The profile the store belongs to; null for the machine's own. */
  profile: string | null;
}

interface Holding {
  store: OpencodeStore;
  /** Newest time_updated of the session, its messages and its parts. */
  updated: number;
  children: boolean;
}

/** The stores that hold the session. A store that is there and cannot be opened throws: nothing is decided on a guess. A store file that does not exist holds nothing. */
function holdersOf(id: string, stores: OpencodeStore[]): Holding[] {
  const out: Holding[] = [];
  for (const store of stores) {
    if (!fs.existsSync(store.path)) continue;
    const db = openOpencodeDb(store.path);
    if (!db) throw new Error(`${store.path} could not be opened`);
    try {
      const row = db.query<{ time_updated: number | null }, [string]>("SELECT time_updated FROM session WHERE id = ?").get(id);
      if (!row) continue;
      const newest = (table: string) => db.query<{ t: number | null }, [string]>(`SELECT MAX(time_updated) AS t FROM ${table} WHERE session_id = ?`).get(id)?.t ?? 0;
      out.push({
        store,
        updated: Math.max(row.time_updated ?? 0, newest("message"), newest("part")),
        children: db.query("SELECT 1 FROM session WHERE parent_id = ? LIMIT 1").get(id) != null,
      });
    } finally {
      db.close();
    }
  }
  return out;
}

const storeName = (store: OpencodeStore) => (store.profile === null ? "opencode machine store" : `opencode profile store ${store.profile}`);

/** Deal with one OpenCode session id. Null: no store holds it, so there is nothing to do. */
export async function deleteOpencodeSession(id: string, deps: Pick<FileDeps, "opencodeStores" | "runAgent" | "opencodeRunning">, now: number, recentMs: number): Promise<Outcome | null> {
  const agent = "opencode" as const;
  if (!deps.opencodeStores) return { agent, action: "left", target: "opencode session store", reason: "the stores are not known here, so the session is left in its database" };
  let holding: Holding[];
  try { holding = holdersOf(id, deps.opencodeStores()); } catch {
    return { agent, action: "left", target: "opencode session store", reason: "the store could not be read" };
  }
  if (!holding.length) return null;
  const profile = holding.find((h) => h.store.profile !== null);
  if (profile) return { agent, action: "left", target: storeName(profile.store), reason: "a profile store belongs to its profile and is not touched" };
  const machine = holding[0];
  if (machine.children) return { agent, action: "left", target: storeName(machine.store), reason: "the session has child sessions and the delete command would remove them too" };
  if (await deps.opencodeRunning()) return { agent, action: "busy", target: storeName(machine.store), reason: "an opencode process runs, or that could not be checked" };
  if (now - machine.updated < recentMs) return { agent, action: "busy", target: storeName(machine.store), reason: "the session was written a moment ago" };
  if (!deps.runAgent) return { agent, action: "left", target: storeName(machine.store), reason: "holds many sessions in one database and the delete command is not available" };
  try {
    const result = await deps.runAgent("opencode", ["session", "delete", id]);
    if (result.code !== 0) return { agent, action: "left", target: storeName(machine.store), reason: `opencode session delete exited ${result.code ?? "without a code"}` };
  } catch (err) {
    return { agent, action: "left", target: storeName(machine.store), reason: `opencode session delete failed (${(err as NodeJS.ErrnoException)?.code ?? "error"})` };
  }
  let after: Holding[];
  try { after = holdersOf(id, [machine.store]); } catch {
    return { agent, action: "left", target: storeName(machine.store), reason: "opencode session delete exited 0 but the store could not be read back" };
  }
  if (after.length) return { agent, action: "left", target: storeName(machine.store), reason: "opencode session delete exited 0 but the session is still in the store" };
  return { agent, action: "deleted", target: storeName(machine.store), reason: "through opencode session delete" };
}

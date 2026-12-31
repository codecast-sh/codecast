// OpenCode sessions of a temporary session the server has hard-deleted.
//
// OpenCode keeps every session of a store in one SQLite database, so the session is
// never removed by touching a file. This module reads the stores read-only to decide,
// and OpenCode's own `opencode session delete` does the removal, only when:
//   - the session sits in the machine store alone (a profile store, #496, belongs to
//     its profile: left, and the log says so),
//   - it has no child session (the command also deletes children, which nobody asked for),
//   - nothing in it (the session row, a message, a part) was written after the session expired:
//     the server revives an expired session on a write newer than its expiry, so such a write is
//     work it never took. The bound is the same one the files use (`Cutoff`), and with no bound
//     known the session is left. Its newest message must also be the last one the server held, with nothing written after that message's own
//     time: OpenCode goes on writing into a message under the same id, so a later write may be part of an answer the server never took. An
//     answer that took any time to write therefore stays in the store,
//   - no OpenCode process runs (its args never carry the id, so any one counts), and
//     nothing in it moved lately (a write in the store is the other sign that a TUI holds
//     the session),
//   - this machine's never-touch list does not cover the store's database (workspace/recordHold.ts). A
//     held store is "busy", since the hold can end,
//   - deleting is switched on for this machine. Off, the checks above still run and the outcome is "would delete".
// The stores are read again right before the delete command, after the process check, and a
// change (a write, a child, a copy in another store, a row gone) stops it. The window left is the
// command itself: the store is read, then `opencode session delete` opens it.
// The deletion counts as done only once the row is gone from the store when read back.
// A store that cannot be read, and a delete command that fails, times out or is not found, are "busy": tried again later (with the slower
// retry of temporaryTombstones.ts), never final. What is final is a decision about the session: a profile store, children, a write after the bound.

import * as fs from "node:fs";
import { openOpencodeDb } from "./opencodeStorageQuery.js";
import { HELD_REASON, NOT_THE_LAST_REASON, SWITCHED_OFF_REASON, deletingOn, writtenAfterReason, type Cutoff, type FileDeps, type Outcome } from "./temporaryLocalFiles.js";
import { mayDelete } from "./workspace/recordHold.js";

export interface OpencodeStore {
  path: string;
  /** The profile the store belongs to; null for the machine's own. */
  profile: string | null;
}

interface Holding {
  store: OpencodeStore;
  /** Newest time_updated of the session, its messages and its parts. */
  updated: number;
  /** The id of its newest message, null when it has none or two share the time, so neither can be called the last. */
  last: string | null;
  children: boolean;
}

const newestMessage = ([first, second]: { id: string; at: number | null }[]) => (first && first.at !== null && first.at !== second?.at ? first.id : null);

/** The stores that hold the session. A store that is there and cannot be opened throws: nothing is decided on a guess. A store file that does not exist (ENOENT) holds nothing, and one that cannot be inspected is unknown. */
function holdersOf(id: string, stores: OpencodeStore[]): Holding[] {
  const out: Holding[] = [];
  for (const store of stores) {
    // Only "not found" says the store is not there. A folder that cannot be read (EACCES) or any other error is a store that may hold the
    // session, so the answer is "unknown" (the throw below) and not "no store".
    try { fs.lstatSync(store.path); } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      throw new Error(`${store.path} could not be inspected`);
    }
    const db = openOpencodeDb(store.path);
    if (!db) throw new Error(`${store.path} could not be opened`);
    try {
      const row = db.query<{ time_updated: number | null }, [string]>("SELECT time_updated FROM session WHERE id = ?").get(id);
      if (!row) continue;
      const newest = (table: string) => db.query<{ t: number | null }, [string]>(`SELECT MAX(time_updated) AS t FROM ${table} WHERE session_id = ?`).get(id)?.t ?? 0;
      out.push({
        store,
        updated: Math.max(row.time_updated ?? 0, newest("message"), newest("part")),
        last: newestMessage(db.query<{ id: string; at: number | null }, [string]>("SELECT id, time_created AS at FROM message WHERE session_id = ? ORDER BY time_created DESC LIMIT 2").all(id)),
        children: db.query("SELECT 1 FROM session WHERE parent_id = ? LIMIT 1").get(id) != null,
      });
    } finally {
      db.close();
    }
  }
  return out;
}

const storeName = (store: OpencodeStore) => (store.profile === null ? "opencode machine store" : `opencode profile store ${store.profile}`);

/** What a read of the stores says now, to compare with the one the decision was made on. */
const signature = (holding: Holding[]) => JSON.stringify(holding.map((h) => [h.store.path, h.store.profile, h.updated, h.last, h.children]));

/** Deal with one OpenCode session id. Null: no store holds it, so there is nothing to do. `cutoff` is the bound after which a
 *  write holds work the server never took (null: none can be named, so the session is left). */
export async function deleteOpencodeSession(id: string, deps: Pick<FileDeps, "opencodeStores" | "runAgent" | "opencodeRunning" | "deletes">, now: number, recentMs: number, cutoff: Cutoff | null, unproven?: () => { action: "left" | "busy"; reason: string } | null): Promise<Outcome | null> {
  const agent = "opencode" as const;
  if (!deps.opencodeStores) return { agent, action: "left", target: "opencode session store", reason: "the stores are not known here, so the session is left in its database" };
  let holding: Holding[];
  try { holding = holdersOf(id, deps.opencodeStores()); } catch {
    // A store that is locked or cannot be opened now may open later: tried again, never final.
    return { agent, action: "busy", target: "opencode session store", reason: "the store could not be read, so it is tried again" };
  }
  if (!holding.length) return null;
  const notProven = unproven?.();
  if (notProven) return { agent, target: storeName(holding[0].store), ...notProven };
  const profile = holding.find((h) => h.store.profile !== null);
  if (profile) return { agent, action: "left", target: storeName(profile.store), reason: "a profile store belongs to its profile and is not touched" };
  const machine = holding[0];
  const held: Outcome = { agent, action: "busy", target: storeName(machine.store), reason: HELD_REASON };
  if (!mayDelete(machine.store.path)) return held; // asked here so the slow checks are skipped, and again right before the command
  if (machine.children) return { agent, action: "left", target: storeName(machine.store), reason: "the session has child sessions and the delete command would remove them too" };
  if (!cutoff) return { agent, action: "left", target: storeName(machine.store), reason: "the server names no last message (or no expiry), so it may hold work the server never took" };
  if (machine.updated > cutoff.after) return { agent, action: "left", target: storeName(machine.store), reason: writtenAfterReason(cutoff) };
  if (machine.last !== cutoff.message.uuid || machine.updated > cutoff.message.at) return { agent, action: "left", target: storeName(machine.store), reason: NOT_THE_LAST_REASON };
  if (await deps.opencodeRunning()) return { agent, action: "busy", target: storeName(machine.store), reason: "an opencode process runs, or that could not be checked" };
  if (now - machine.updated < recentMs) return { agent, action: "busy", target: storeName(machine.store), reason: "the session was written a moment ago" };
  if (!deps.runAgent) return { agent, action: "left", target: storeName(machine.store), reason: "holds many sessions in one database and the delete command is not available" };
  // The process check above can take a while: read the stores again, and stop when anything moved since the decision.
  try {
    if (signature(holdersOf(id, deps.opencodeStores())) !== signature(holding)) return { agent, action: "busy", target: storeName(machine.store), reason: "the session changed while it was checked" };
  } catch {
    return { agent, action: "busy", target: storeName(machine.store), reason: "the store could not be read again before the delete, so it is tried again" };
  }
  // The proof once more, right before the command: the record can change while the process check and the read-back ran.
  const lost = unproven?.();
  if (lost) return { agent, target: storeName(machine.store), ...lost };
  if (!mayDelete(machine.store.path)) return held;
  if (!deletingOn(deps)) return { agent, action: "would delete", target: storeName(machine.store), reason: SWITCHED_OFF_REASON };
  try {
    const result = await deps.runAgent("opencode", ["session", "delete", id]);
    // A delete that timed out, exited non-zero or could not start (the binary not found, a locked store) may work next time.
    if (result.code !== 0) return { agent, action: "busy", target: storeName(machine.store), reason: `opencode session delete exited ${result.code ?? "without a code"}, so it is tried again` };
  } catch (err) {
    return { agent, action: "busy", target: storeName(machine.store), reason: `opencode session delete failed (${(err as NodeJS.ErrnoException)?.code ?? "error"}), so it is tried again` };
  }
  let after: Holding[];
  try { after = holdersOf(id, [machine.store]); } catch {
    return { agent, action: "busy", target: storeName(machine.store), reason: "opencode session delete exited 0 but the store could not be read back, so it is tried again" };
  }
  if (after.length) return { agent, action: "left", target: storeName(machine.store), reason: "opencode session delete exited 0 but the session is still in the store" };
  return { agent, action: "deleted", target: storeName(machine.store), reason: "through opencode session delete" };
}

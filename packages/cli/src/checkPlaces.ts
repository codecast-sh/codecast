/**
 * The place in line of a check that asks again and again until it has an answer: scripts/flow-check.sh, which waits up
 * to three hours in asks of a few minutes each and names its own process in CAST_QUEUE_HOLDER. Each ask's ticket
 * (checkCapacity.ts) then belongs to that process as well, so it stands between two asks and after a killed one, and
 * goes with the process. Without it, whoever joined in the seconds between saw an empty queue and took the slot the
 * longest waiter had been first for (ct-119430).
 *
 * A place is left when its project has its answer, and is no place while a host checks it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { queueDir, type QueueTicket } from "./checkCapacity.js";
import { isPidAlive } from "./pidAlive.js";

export const QUEUE_HOLDER_ENV = "CAST_QUEUE_HOLDER";

/** The process that waits for this ask's answer across asks, while it lives. */
export function queueHolder(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const pid = parseInt(env[QUEUE_HOLDER_ENV] ?? "", 10);
  return pid > 1 && isPidAlive(pid) ? pid : undefined;
}

/** Whether a ticket still stands for somebody who waits. */
export const ticketLives = (t: Pick<QueueTicket, "pid" | "holder">): boolean => isPidAlive(t.pid) || (!!t.holder && isPidAlive(t.holder));

function placesOf(holder: number): QueueTicket[] {
  let names: string[];
  try { names = fs.readdirSync(queueDir()); } catch { return []; }
  return names.flatMap((name) => {
    const file = path.join(queueDir(), name);
    try {
      const t = JSON.parse(fs.readFileSync(file, "utf-8")) as Omit<QueueTicket, "file">;
      return t.holder === holder ? [{ ...t, file }] : [];
    } catch {
      return [];
    }
  });
}

/** Renamed into place, so nobody reads half a ticket. A full disk leaves the ticket as it is: no reason to lose an answer. */
function rewrite(file: string, change: Partial<QueueTicket>): void {
  try {
    const t = JSON.parse(fs.readFileSync(file, "utf-8")) as QueueTicket;
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ ...t, ...change }));
    fs.renameSync(`${file}.tmp`, file);
  } catch {}
}

/** The ask gave up and its waiter will ask again: the ticket is the waiter's from here. */
export const keepPlace = (file: string, holder: number): void => rewrite(file, { pid: holder, retained: true });

/** Leaves the places this waiter holds, but for the ones `keep` names. */
export function leavePlaces(keep: (t: QueueTicket) => boolean = () => false, holder = queueHolder()): void {
  if (holder) for (const t of placesOf(holder)) if (!keep(t)) fs.rmSync(t.file, { force: true });
}

/** A host checks these now, or no longer does: meanwhile nobody stands behind them here. */
export function setPlacesAway(projects: readonly string[], away: boolean, holder = queueHolder()): void {
  if (holder) for (const t of placesOf(holder)) if (projects.includes(t.project)) rewrite(t.file, { away });
}

/** Everyone sees the same order: an active ask occupies its holder's oldest place.
 * Kept tickets remain on disk so completing another project does not discard them. */
export function activePlaces(tickets: QueueTicket[]): QueueTicket[] {
  // Older asks handed the pid to the holder without writing the retained flag.
  const kept = (t: QueueTicket) => t.retained ?? (t.pid === t.holder);
  const oldest = new Map<number, QueueTicket>();
  const active = new Set<number>();
  for (const t of tickets) if (t.holder) {
    const old = oldest.get(t.holder);
    if (!old || t.at < old.at) oldest.set(t.holder, t);
    if (!kept(t)) active.add(t.holder);
  }
  return tickets.flatMap((t) => {
    if (!t.holder || !active.has(t.holder)) return [t];
    if (kept(t)) return [];
    const first = oldest.get(t.holder)!;
    return [{ ...t, at: first.at, conversation: first.conversation }];
  });
}

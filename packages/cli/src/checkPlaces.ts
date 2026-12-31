/**
 * The place in line of a check that asks again and again until it has an answer: scripts/flow-check.sh, which waits up
 * to three hours in asks of a few minutes each and names its own process in CAST_QUEUE_HOLDER. Each ask's ticket
 * (checkCapacity.ts) then belongs to that process as well, so it stands between two asks and after a killed one, and
 * goes with the process. Without it, whoever joined in the seconds between saw an empty queue and took the slot the
 * longest waiter had been first for (ct-119430).
 *
 * A place is left when its project has its answer, and is no place while a host checks it.
 *
 * The daemon reports the queue and writes its ranks (systemResources.ts), so the queue's files are read and written
 * here, apart from the rest of the typecheck, which the daemon does not run (bench/bootGraph.guard.test.ts).
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { WAITING_JOBS_LIMIT } from "@codecast/shared/contracts";
import { codecastPath } from "./codecastDir.js";
import { isPidAlive } from "./pidAlive.js";

export const QUEUE_HOLDER_ENV = "CAST_QUEUE_HOLDER";

export function checkHome(): string {
  return codecastPath("typecheck");
}

/** The name of a checkout's folder in the cache: twelve hex digits of its path's hash, a dash, its basename. */
export const treeFolderName = (root: string): string => `${createHash("sha256").update(root).digest("hex").slice(0, 12)}-${path.basename(root)}`;

export const queueDir = (): string => path.join(checkHome(), "queue");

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

export interface QueueTicket {
  pid: number;
  root: string;
  project: string;
  at: number;
  /** The session that asked (CODECAST_CONVERSATION_ID), whose rank orders the ticket. */
  conversation?: string;
  /** A bun check run, by its threads. */
  bunRun?: number;
  /** The process that asks again until it has an answer, and keeps the place meanwhile (checkPlaces.ts). */
  holder?: number;
  /** A host checks it now, so it is not in line. */
  away?: boolean;
  /** The ask ended and its holder keeps the place between attempts. */
  retained?: boolean;
  file: string;
}

/**
 * Where the daemon keeps the work-queue rank of each session on this machine
 * (convex machineResources.report's `ranks`, by conversation id).
 */
export const ranksPath = (): string => path.join(checkHome(), "ranks.json");
/** Ranks older than this come from a daemon that stopped reporting: the queue goes back to oldest first. */
export const RANKS_STALE_MS = 10 * 60_000;

/** The ranks the daemon last wrote, or null when there are none, they are stale, or the file cannot be read. */
export function readRanks(now = Date.now()): Map<string, number> | null {
  try {
    const f = JSON.parse(fs.readFileSync(ranksPath(), "utf-8")) as { at?: unknown; ranks?: unknown };
    if (typeof f.at !== "number" || now - f.at > RANKS_STALE_MS || !f.ranks || typeof f.ranks !== "object") return null;
    return new Map(Object.entries(f.ranks as Record<string, unknown>).filter((e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1])));
  } catch {
    return null;
  }
}

/**
 * The daemon's write after an accepted resource report: the ranks the server
 * handed back, or none (the work_queue feature off, or a server that sends
 * none), which puts the queue back to oldest first. Written whole and
 * renamed into place, so an asker never reads half a file.
 */
export function writeRanks(ranks: Record<string, number> | undefined, now = Date.now()): void {
  const file = ranksPath();
  if (!ranks) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ at: now, ranks }));
  fs.renameSync(tmp, file);
}

/**
 * Live tickets in the order they are served: an asking session with a rank
 * first, lower rank first, then by when each joined. With no ranks (none
 * written, stale or unreadable) that is oldest first. A ticket whose asker
 * died, and whoever it asked for, is cleared. A holder’s active ask uses its
 * oldest place for every contender, not only for that holder.
 */
export function listQueue(ranks: Map<string, number> | null = readRanks()): QueueTicket[] {
  const dir = queueDir();
  if (!fs.existsSync(dir)) return [];
  const out: QueueTicket[] = [];
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    try {
      const t = JSON.parse(fs.readFileSync(file, "utf-8")) as Omit<QueueTicket, "file">;
      if (ticketLives(t)) { if (!t.away) out.push({ ...t, file }); }
      else fs.rmSync(file, { force: true });
    } catch {}
  }
  const rankOf = (t: QueueTicket) => (t.conversation ? ranks?.get(t.conversation) : undefined) ?? Infinity;
  // Two unranked tickets give Infinity - Infinity, NaN, which falls through to arrival.
  return activePlaces(out).sort((a, b) => rankOf(a) - rankOf(b) || a.at - b.at || a.file.localeCompare(b.file));
}

/** The asks waiting here, in served order, as the machine's resource report carries them. */
export function waitingJobs(): Array<{ kind: "typecheck"; project: string; conversationId?: string; at: number }> {
  return listQueue().slice(0, WAITING_JOBS_LIMIT).map((t) => ({ kind: "typecheck", project: t.project.slice(0, 120), ...(t.conversation && t.conversation.length <= 64 ? { conversationId: t.conversation } : {}), at: t.at }));
}

// What a list answer (convex codeChanges.list) and the pages behind it (codeChanges.finished) say of the changes a window
// already holds: each has ended, or left the reader's sight, when an answer that would carry it does not. The list joins
// two reads, the newest open changes and the ones that moved last, and each is judged by its own window. Pure, with
// relative imports only: the phone reads it too.
import type { CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import { isConvexId } from "@codecast/shared/entities";
import { isDetailPinned } from "../detailRows";
import { codeChangeEndedAt, codeChangeOpen, codeChangeReserved } from "./record";

/** How many open changes one answer carries (convex codeChanges OPEN_READ), the newest first. */
export const OPEN_CHANGES_READ = 300;

/** The rows that moved last one answer carries (convex codeChanges RECENT_READ): an answer of fewer is the whole workspace. */
export const RECENT_CHANGES_READ = 100;

type Held = Record<string, CodeChangeRow> | undefined;

/** The changes of a workspace the store holds and an answer for it left out. One a page or a pill has open is answered for by its own read. */
const leftOut = (held: Held, answer: ReadonlyArray<CodeChangeRow>, workspace: string): CodeChangeRow[] => {
  const sent = new Set(answer.map((c) => c._id));
  return Object.values(held ?? {}).filter((c) => c.workspace === workspace && !sent.has(c._id) && !codeChangeReserved(c) && isConvexId(c._id) && !isDetailPinned("codeChangeDetails", c._id));
};

/** Whether the answer would carry this change if it were still the reader's. */
function windowOf(answer: ReadonlyArray<CodeChangeRow>): (c: CodeChangeRow) => boolean {
  // A full read of the open ones stops at the last of them. An older open one beside them moved lately, and says nothing of those between.
  const open = answer.filter(codeChangeOpen).map((c) => c.created_at).sort((a, b) => b - a);
  const openSince = open.length >= OPEN_CHANGES_READ ? open[OPEN_CHANGES_READ - 1]! : -Infinity;
  // Only the read of what moved last carries an ended one, so it reaches at least as far as the oldest sent. An answer
  // shorter than that read is everything the reader has here.
  const ended = answer.filter((c) => !codeChangeOpen(c)).map((c) => c.updated_at);
  const movedSince = answer.length < RECENT_CHANGES_READ ? -Infinity : ended.length ? Math.min(...ended) : Infinity;
  return (c) => (codeChangeOpen(c) ? c.created_at >= openSince : c.updated_at > movedSince);
}

/** The held changes an answer for their workspace takes away. */
export function changesGone(held: Held, answer: ReadonlyArray<CodeChangeRow>, workspace: string): string[] {
  const within = windowOf(answer);
  return leftOut(held, answer, workspace).filter(within).map((c) => c._id);
}

/** The held ended changes an answer says nothing of: they moved too long ago for it to carry. */
export function changesUnjudged(held: Held, answer: ReadonlyArray<CodeChangeRow>, workspace: string): CodeChangeRow[] {
  const within = windowOf(answer);
  return leftOut(held, answer, workspace).filter((c) => !codeChangeOpen(c) && !within(c));
}

export type FinishedPage = { page: CodeChangeRow[]; isDone: boolean; continueCursor: string };
export type ReadFinished = (how: "shipped" | "closed", cursor: string | null) => Promise<FinishedPage>;

/** A re-check gives up past this many pages of one kind; what lies further back goes with the cache's own month. */
const RECHECK_PAGES = 10;

/**
 * The ended changes, of those named, that the workspace's finished pages no longer hold, read back as far as the oldest of
 * them. Shipped pages run by landing and closed ones by end, so a page answers for everything newer than its last row.
 */
export async function finishedGone(rows: ReadonlyArray<CodeChangeRow>, read: ReadFinished): Promise<string[]> {
  const gone: string[] = [];
  for (const how of ["shipped", "closed"] as const) {
    let ask = rows.filter((c) => (c.landed_at ? "shipped" : "closed") === how);
    let cursor: string | null = null;
    for (let n = 0; ask.length && n < RECHECK_PAGES; n++) {
      const got: FinishedPage = await read(how, cursor);
      const there = new Set(got.page.map((c) => c._id));
      const last = got.page[got.page.length - 1];
      const since = got.isDone ? -Infinity : last ? codeChangeEndedAt(last)! : Infinity;
      ask = ask.filter((c) => !there.has(c._id));
      const absent = ask.filter((c) => got.isDone || codeChangeEndedAt(c)! > since);
      gone.push(...absent.map((c) => c._id));
      ask = ask.filter((c) => !absent.includes(c));
      if (got.isDone) break;
      cursor = got.continueCursor;
    }
  }
  return gone;
}

// The press of a temporary session's button, sent with Make temporary, Keep and Delete now. No clock is involved anywhere: the row has
// one revision number, a press names the revision its window held, and the server ignores a press that did not see the row as it is.
//
//  - `rev` is raised by one by every applied press and every revival, and carried on when a Make temporary replaces the row. Every row
//    the feed sends has it. A row from before the field reads as 1, and a window that holds no row sends null, which matches no row.
//  - A press names `window` (random, one per page load) and `seq` (1, 2, 3 per window and session). The row remembers the highest seq
//    it applied per window, the newest PRESS_WINDOWS windows. The same seq again is a replay and a lower one is overtaken by a newer
//    press of the same person, and both answer in silence. That orders two presses of one window whatever order they arrive in: a Keep
//    that arrives after the Make temporary the person pressed next is no longer a Keep.
//  - Make temporary and Delete now apply when the press names the row's current `rev`, or came right after the window's own press: the
//    row's last change was an applied press of the same window with a lower seq (`last_press`, with the revision it left). Anything
//    else changed the row since the person looked, so the press is ignored and told. Keep always applies, and becomes `last_press`
//    only when it saw the row: a Keep that did not (the laptop's, sent after the phone's) leaves no press to follow, so the same
//    window's Make temporary after it is ignored as a mark over a kept session.
//  - An ignored press is not remembered. Its resend meets the same row and gets the same answer, so a lost answer is told at the
//    resend. Revisions only go up, so a press ignored once cannot apply later by its own revision.
//  - Delete now also names the end of the session the server showed the window (messagesSame below), since a message does not touch the row.
//
// A press with no window (a build older than this field) names nothing: a Make temporary on a session that has a row is ignored, and
// so is a Delete now. Nothing is lost that a client of this change has, since the controls and their witnesses ship together.
import type { Doc } from "../_generated/dataModel";

export type Press = { window: string; seq: number; rev?: number | null; messages?: number | null; transcript?: number | null; tail?: string | null; at?: number };

/** How old a Delete now may be when it arrives. The press names when it was made in the SERVER's time (the clock reading its dialog's read
 *  gave it, plus what passed in the window since), so a send the connection held back (the Convex client sends a write again when it
 *  reconnects, hours later) is refused by the server's own clock, and a wrong clock on the machine changes nothing. */
export const PRESS_MAX_AGE_MS = 30_000;

/** How far ahead of this clock a press may say it was made: the machines behind the deployment differ by a little. The window's own
 *  arithmetic only ever falls behind the truth, so a press further ahead comes from a machine whose clock jumped between the dialog and
 *  the press, and it would look young for as long as the jump was. */
export const PRESS_MAX_AHEAD_MS = 10_000;

/** Whether a Delete now's press is too old to act on, or its age cannot be told (a build that never named it, a clock that jumped). */
export const pressTooOld = (press: Press | undefined, now: number): boolean => !!press && !(typeof press.at === "number" && now - press.at <= PRESS_MAX_AGE_MS && press.at - now <= PRESS_MAX_AHEAD_MS);

/** How many windows a row remembers a seq for. */
export const PRESS_WINDOWS = 16;

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const stamp = (n: unknown): number | null | undefined => (n === null ? null : finite(n) ? n : undefined);

export function parsePress(raw: unknown): Press | undefined {
  const p = raw as Record<string, unknown> | null | undefined;
  if (!p || typeof p.window !== "string" || p.window.length === 0 || p.window.length > 64 || !finite(p.seq) || p.seq < 1) return undefined;
  const [rev, messages, transcript] = [stamp(p.rev), stamp(p.messages), stamp(p.transcript)];
  const at = finite(p.at) ? p.at : undefined;
  const tail = p.tail === null ? null : typeof p.tail === "string" && p.tail.length <= 64 ? p.tail : undefined;
  return { window: p.window, seq: p.seq, ...(rev !== undefined ? { rev } : {}), ...(messages !== undefined ? { messages } : {}), ...(transcript !== undefined ? { transcript } : {}), ...(tail !== undefined ? { tail } : {}), ...(at !== undefined ? { at } : {}) };
}

type Pressed = Pick<Doc<"temporary_sessions">, "rev" | "seqs" | "last_press">;

/** The row's revision: a row from before the field reads as 1. */
export const revOf = (row: Pick<Doc<"temporary_sessions">, "rev"> | null | undefined): number => row?.rev ?? 1;

/** Whether the press is this window's replay of a press the row applied (the same seq), or was overtaken by a newer one of its window. */
export function pressOrder(row: Pressed | null | undefined, press: Press | undefined): "new" | "replay" | "overtaken" {
  const applied = press ? row?.seqs?.find((e) => e.w === press.window)?.s : undefined;
  if (applied === undefined || !press) return "new";
  return press.seq === applied ? "replay" : press.seq < applied ? "overtaken" : "new";
}

/** Whether the press saw the row as it is: it names the current revision, or came right after its own window's last change. The seq is
 *  compared here too: an older press of a window whose entry left the row's memory (sixteen other windows pressed since) is not "new"
 *  to pressOrder, and must not follow that window's newer press. */
export function pressSaw(row: Pressed, press: Press | undefined): boolean {
  if (!press) return false;
  const rev = revOf(row);
  if (press.rev === rev) return true;
  const last = row.last_press;
  return !!last && last.w === press.window && last.s < press.seq && last.rev === rev;
}

/** The seqs a row remembers after applying (or passing over as a no-op) this press. */
export function withSeq(row: Pressed | null | undefined, press: Press | undefined): Doc<"temporary_sessions">["seqs"] {
  if (!press) return row?.seqs;
  return [...(row?.seqs ?? []).filter((e) => e.w !== press.window), { w: press.window, s: press.seq }].slice(-PRESS_WINDOWS);
}

/** What an applied press writes: the next revision, the press as the row's last change, and its seq. A press that did not see the row
 *  (a Keep always applies, seen or not) is no one's last change: the row's next press from its window names what that window saw,
 *  and what it saw is not this row. `last_press: undefined` removes the field on a patch. */
export function applied(row: Pressed | null | undefined, press: Press | undefined, saw = true): { rev: number; last_press?: { w: string; s: number; rev: number }; seqs?: Doc<"temporary_sessions">["seqs"] } {
  const rev = (row ? revOf(row) : 0) + 1;
  if (!press) return { rev };
  return { rev, last_press: saw ? { w: press.window, s: press.seq, rev } : undefined, seqs: withSeq(row, press) };
}

/** Whether the messages are as the press saw them: the count, the transcript revision (a delete or an edit far behind the head bumps it)
 *  and the signature of the rows near the head (lib/temporaryTail). All three were given to the window by the server's own read of the
 *  end of the session (sessionDelete.readForPress), and the signature is recomputed here by the same function, so the window computes
 *  nothing: it only names what it was told. The count alone can stay level or fall (a banner superseded by the answer, a branch switch, a
 *  message deleted beside one added), and a message can grow under one id or get its thinking or tool result, so the rows near the head
 *  are what moves with every turn. A value the press lacks cannot match, so a window that never read the end is ignored. */
export function messagesSame(conv: { message_count?: number; transcript_revision?: number } | null, tail: string, press: Press | undefined): boolean {
  if ((conv?.message_count ?? 0) !== (press?.messages ?? -1)) return false;
  if ((conv?.transcript_revision ?? 0) !== (press?.transcript ?? -1)) return false;
  return press?.tail === tail;
}

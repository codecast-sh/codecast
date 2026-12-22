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
//    else changed the row since the person looked, so the press is ignored and told. Keep always applies.
//  - An ignored press is not remembered. Its resend meets the same row and gets the same answer, so a lost answer is told at the
//    resend. Revisions only go up, so a press ignored once cannot apply later by its own revision.
//  - Delete now also names what the window held of the messages (messageWitness below), since a message does not touch the row.
//
// A press with no window (a build older than this field) names nothing: a Make temporary on a session that has a row is ignored, and
// so is a Delete now. Nothing is lost that a client of this change has, since the controls and their witnesses ship together.
import type { Doc } from "../_generated/dataModel";

export type Newest = { id: string; sig: string };
export type Press = { window: string; seq: number; rev?: number | null; messages?: number | null; transcript?: number | null; newest?: Newest | null };

/** How many windows a row remembers a seq for. */
export const PRESS_WINDOWS = 16;

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const stamp = (n: unknown): number | null | undefined => (n === null ? null : finite(n) ? n : undefined);

export function parsePress(raw: unknown): Press | undefined {
  const p = raw as Record<string, unknown> | null | undefined;
  if (!p || typeof p.window !== "string" || p.window.length === 0 || p.window.length > 64 || !finite(p.seq) || p.seq < 1) return undefined;
  const [rev, messages, transcript] = [stamp(p.rev), stamp(p.messages), stamp(p.transcript)];
  const n = p.newest as Record<string, unknown> | null | undefined;
  const newest = n === null ? null : n && typeof n.id === "string" && typeof n.sig === "string" ? { id: n.id, sig: n.sig } : undefined;
  return { window: p.window, seq: p.seq, ...(rev !== undefined ? { rev } : {}), ...(messages !== undefined ? { messages } : {}), ...(transcript !== undefined ? { transcript } : {}), ...(newest !== undefined ? { newest } : {}) };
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

/** Whether the press saw the row as it is: it names the current revision, or came right after its own window's last change. */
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

/** What an applied press writes: the next revision, the press as the row's last change, and its seq. */
export function applied(row: Pressed | null | undefined, press: Press | undefined): { rev: number; last_press?: { w: string; s: number; rev: number }; seqs?: Doc<"temporary_sessions">["seqs"] } {
  const rev = (row ? revOf(row) : 0) + 1;
  return { rev, ...(press ? { last_press: { w: press.window, s: press.seq, rev }, seqs: withSeq(row, press) } : {}) };
}

type Message = { _id: unknown; content?: string | null; tool_calls?: unknown[] | null; tool_results?: unknown[] | null };

/** Whether the messages are as the press saw them: the count, the transcript revision (a delete or an edit far behind the head bumps it)
 *  and the newest message by id and signature. The count alone can stay level or fall (a banner superseded by the answer, a branch
 *  switch, a message deleted beside one added), and a message can grow under one id, so the newest message is what moves with every
 *  turn. A value the press lacks cannot match, so a window with no list row is ignored. A window that holds the list row but none of
 *  the messages names no newest, and is ignored when the session has one: it cannot say what it saw. */
export function messagesSame(conv: { message_count?: number; transcript_revision?: number } | null, newest: Message | null, press: Press | undefined, sig: (m: Message) => string): boolean {
  if ((conv?.message_count ?? 0) !== (press?.messages ?? -1)) return false;
  if ((conv?.transcript_revision ?? 0) !== (press?.transcript ?? -1)) return false;
  if (!press?.newest) return !newest;
  return !!newest && String(newest._id) === press.newest.id && sig(newest) === press.newest.sig;
}

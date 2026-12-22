// The press of a temporary session's button, sent with Make temporary, Keep and Delete now. No clock is involved anywhere: a press
// names what the person was looking at, values the server wrote, and the server ignores the press when that has changed.
//
//  - Make temporary names `kept`, the stamp of the Keep it saw (null: it saw none). Every Keep writes a new stamp, on an already kept
//    row too, strictly greater than the one before (keptStampAfter). A mark on a kept row that names an older stamp, or none, is
//    ignored: the session was kept again since the person looked, and "kept" is the side the doubt resolves to.
//  - Delete now names `messages`, the message count of the session it saw, and `revived`, the stamp of the last revival it saw
//    (null: none). It is ignored when the server has more messages, or a newer revival. The message count is on the conversation row
//    that the list row, the open conversation, the phone and a follower window all hold (a session whose messages are not loaded has
//    its count too), and a new message is exactly what Delete now must not hide unseen. A press that has no count (null) cannot show
//    what it saw, so it is ignored whenever the session has a message.
//  - `after` names the last press this window sent for the session. Mark, Keep, mark again all offline: the last mark still names the
//    stamp from before the Keep, since no answer came back. It applies when the row's newest applied press is the one it names and no
//    Keep has moved the stamp since (lastPress below), so it came after it by construction. An old press can only get through this
//    way if its window's previous press is the newest the row applied and nothing has changed since that press. A Keep from a build
//    that sends no press moves the stamp without a press id, so the rule fails and the mark is ignored.
//  - The id. The row remembers the last PRESS_MEMORY ids it applied, so a write sent again after the server applied it is recognized
//    exactly and answered silently (the person already read its answer, or the state it left). A press ignored for a changed witness
//    is remembered too, so its replay is silent, and the person's second press names what the answer told them.
//
// A press with no witness at all (a build older than this field) is treated as one that saw nothing: a Make temporary on a session
// that was kept is ignored, and a Delete now on a session with any message is ignored. Nothing is lost that a client of this change
// has: the controls and their witnesses ship together, so no older build has a button to press.
import type { Doc } from "../_generated/dataModel";

export type Press = { id: string; after?: string; kept?: number | null; messages?: number | null; revived?: number | null };

export const PRESS_MEMORY = 16;

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const stamp = (n: unknown): number | null | undefined => (n === null ? null : finite(n) ? n : undefined);

export function parsePress(raw: unknown): Press | undefined {
  const p = raw as Record<string, unknown> | null | undefined;
  if (!p || typeof p.id !== "string" || p.id.length === 0 || p.id.length > 64) return undefined;
  const after = typeof p.after === "string" && p.after.length > 0 && p.after.length <= 64 ? p.after : undefined;
  const [kept, messages, revived] = [stamp(p.kept), stamp(p.messages), stamp(p.revived)];
  return { id: p.id, ...(after ? { after } : {}), ...(kept !== undefined ? { kept } : {}), ...(messages !== undefined ? { messages } : {}), ...(revived !== undefined ? { revived } : {}) };
}

type Pressed = Pick<Doc<"temporary_sessions">, "presses">;

/** Whether the row already applied this press (or ignored it for a changed witness). */
export function pressApplied(row: Pressed | null | undefined, press: Press | undefined): boolean {
  return !!press && !!row?.presses?.includes(press.id);
}

/** The ids a row remembers after it takes one more. */
export function withPress(row: Pressed | null | undefined, press: Press | undefined): string[] | undefined {
  if (!press) return row?.presses;
  return [...(row?.presses ?? []).filter((id) => id !== press.id), press.id].slice(-PRESS_MEMORY);
}

/** The stamp of a row's last Keep (a row kept before the stamp existed has its permanent_at). */
export function keptStampOf(row: Pick<Doc<"temporary_sessions">, "kept_at" | "permanent_at" | "permanent_reason"> | null | undefined): number | undefined {
  return row?.kept_at ?? (row?.permanent_reason === "kept" ? row.permanent_at : undefined);
}

/** The stamp of the next Keep: the server's own time, and strictly greater than the stamp before (two Keeps in one millisecond). */
export function keptStampAfter(previous: number | undefined, now: number): number {
  return previous === undefined ? now : Math.max(now, previous + 1);
}

/** Whether a Make temporary saw the row's Keep: it names that stamp, or a newer one. */
export function pressSawKeep(row: Parameters<typeof keptStampOf>[0], press: Press | undefined): boolean {
  const stampNow = keptStampOf(row);
  return stampNow === undefined || (typeof press?.kept === "number" && press.kept >= stampNow);
}

/** Whether the press came after the row's newest applied press, by the window's own account: it names that press, and no Keep has
 *  moved the stamp since that press was applied. */
export function pressFollows(row: (Parameters<typeof keptStampOf>[0] & Pick<Doc<"temporary_sessions">, "last_press">) | null | undefined, press: Press | undefined): boolean {
  return !!press?.after && !!row?.last_press && row.last_press.id === press.after && row.last_press.kept_at === keptStampOf(row);
}

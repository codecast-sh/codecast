// The press of a temporary session's button, sent with Make temporary, Keep and Delete now so a write the outbox sends again, in this
// window, after a reload or from another device, is not taken for a new press. Two witnesses, in this order:
//
//  1. The id. It is made when the button is pressed and travels unchanged through the outbox. The row remembers the last PRESS_MEMORY
//     ids it applied, so a replay of a press the server already applied is recognized exactly, with no clock involved (the case of
//     a response that was lost: applied once, then the person pressed something else, then the same write arrives again).
//  2. The time. For a press the server has not seen, so not a replay, only possibly an old one (a window that was offline when it was
//     pressed): it is ignored when it reads as older than the change that came after it (the Keep for a mark, the revival for a Delete
//     now). A device clock can be wrong, so the doubt always resolves to leaving the session as it is: a press within PRESS_SKEW_MS of
//     that change, or one that claims to come from the future, is ignored. A clock that runs behind makes a fresh press just after such
//     a change be ignored (the person presses again). A clock that runs ahead, by more than the skew and less than the age of an offline
//     press, still lets that one old press through: it needs a window offline across another device's Keep. A Keep is never ignored for
//     its time, only for its id, since ignoring a Keep deletes a session the person chose to keep.
//
// A third, for a press that comes after a change of the person's own, from the same window: the press names `after`, the id of the
// last press that window sent for the session. When that is the newest press the row applied, nothing else has happened since, so
// the new press came after it by construction and applies whatever the clocks say (Keep, then Make temporary a second later, or
// both pressed offline and drained together). It is checked after the id, so a replay stays ignored, and before the time. A window
// that was reloaded has no memory of its last press, so the time decides. It is used for Make temporary after a Keep only: a Delete
// now would need to come after the revival, which carries no press id, so `after` would prove nothing there.
//
// A press ignored for its time is recorded like an applied one: its replay is then ignored by id, silently, and the person's second
// try names it in `after` and applies. The answer says which witness decided (`reason`), so only a press ignored for its time is told.
//
// A client that sends no press (a build older than this field) is applied as before, with neither witness.
import type { Doc } from "../_generated/dataModel";

export type Press = { id: string; at: number; after?: string };

export const PRESS_MEMORY = 16;
export const PRESS_SKEW_MS = 5_000;

export function parsePress(raw: unknown): Press | undefined {
  const p = raw as Partial<Press> | null | undefined;
  if (!p || typeof p.id !== "string" || p.id.length === 0 || p.id.length > 64 || typeof p.at !== "number" || !Number.isFinite(p.at)) return undefined;
  return typeof p.after === "string" && p.after.length > 0 && p.after.length <= 64 ? { id: p.id, at: p.at, after: p.after } : { id: p.id, at: p.at };
}

/** Whether the row already applied this press. */
export function pressApplied(row: Pick<Doc<"temporary_sessions">, "presses"> | null | undefined, press: Press | undefined): boolean {
  return !!press && !!row?.presses?.includes(press.id);
}

/** Whether the press names, as the last one its window sent, the newest press this row applied: it came after it, whatever the clocks say. */
export function pressFollows(row: Pick<Doc<"temporary_sessions">, "presses"> | null | undefined, press: Press | undefined): boolean {
  const last = row?.presses?.[row.presses.length - 1];
  return !!press?.after && last === press.after;
}

/** The ids a row remembers after it applies one more. */
export function withPress(row: Pick<Doc<"temporary_sessions">, "presses"> | null | undefined, press: Press | undefined): string[] | undefined {
  if (!press) return row?.presses;
  return [...(row?.presses ?? []).filter((id) => id !== press.id), press.id].slice(-PRESS_MEMORY);
}

/** A press the server has not seen that reads as older than `changedAt`, the server's time of the change it must not undo, or as
 *  coming from the future (a clock ahead). Either way the doubt keeps the session as it is. */
export function pressIsStale(press: Press | undefined, changedAt: number | undefined, now: number): boolean {
  if (!press || changedAt === undefined) return false;
  return press.at <= changedAt + PRESS_SKEW_MS || press.at > now + PRESS_SKEW_MS;
}

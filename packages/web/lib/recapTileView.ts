// What the "Since you looked" tile draws, as one pure decision both apps read
// (components/conversation/RecapTile on the web, the phone's session/RecapTile).
// A note being written again, or one whose rewrite failed, still holds its old
// bullets: those are drawn, never a skeleton. A note the model could not write
// leaves only what is waiting on the person, and nothing at all when nothing is.

import type { RecapView } from "../hooks/useRecap";

type Bullets = Pick<RecapView, "status" | "bullets">;

export type RecapTileView = {
  /** False: draw nothing (the tile is gone, not folded). */
  visible: boolean;
  did: RecapView["bullets"];
  changed: RecapView["bullets"];
  /** The unfolded body has something to show. */
  body: boolean;
  /** A first note still being written, with no bullets to show yet. */
  skeleton: boolean;
};

/** `recap`: null (not asked yet) and undefined (loading) both read as no note.
 *  `pressed`: the person pressed the header, which keeps an empty note's tile
 *  from going away under their finger. */
export function recapTileView(recap: Bullets | null | undefined, waiting: number, open: boolean, pressed: boolean): RecapTileView {
  const did = recap?.bullets.filter((b) => b.group === "did") ?? [];
  const changed = recap?.bullets.filter((b) => b.group === "changed") ?? [];
  const hasBullets = did.length > 0 || changed.length > 0;
  const failed = recap?.status === "failed" && !hasBullets;
  const ready = recap?.status === "ready";
  const visible = !(failed && !waiting) && !(open && ready && !pressed && !waiting && !hasBullets);
  return { visible, did, changed, body: open && (waiting > 0 || !ready || hasBullets), skeleton: !ready && !failed && !hasBullets };
}

/** The time a message was written: the clock for today, the day and the clock before that.
 *  `locale` undefined is the device's own. `now` comes from a hook, never read here. */
export function messageTime(at: number, locale: string | undefined, now: number): string {
  const today = new Date(now).toDateString() === new Date(at).toDateString();
  return new Intl.DateTimeFormat(locale, today ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(at);
}

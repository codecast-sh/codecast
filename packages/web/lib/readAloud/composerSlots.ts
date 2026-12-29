// Where the Reading aloud pill is drawn. A message box carries a slot for it
// above itself, in its own flow, so the pill can never cover Send whatever the
// box holds (a tall draft, attachments, the queue row) or the soft keyboard
// does. One slot at most draws it: a box of the conversation being read that is
// on screen, first of all the one in the transcript the read was pressed in
// (two panes can show one conversation). With none (a shared page, a peek, a
// folded pane) the window draws the pill itself.
import { placeShown } from "./place";
import { readAloudPlace, readAloudState, subscribeReadAloud } from "./player";

type Slot = { conversationId: string; el: Element };
const mounted = new Set<Slot>();
const listeners = new Set<() => void>();
let picked: Element | null = null;

function pick(): Element | null {
  const place = readAloudState().phase === "idle" ? null : readAloudPlace();
  if (!place) return null;
  // The slot itself draws nothing until it is picked, so what holds it is what must be on screen.
  const here = [...mounted].filter((s) => s.conversationId === place.conversationId && s.el.parentElement && placeShown(s.el.parentElement));
  return (here.find((s) => place.owner?.contains(s.el)) ?? here[0])?.el ?? null;
}

/** Looks again at which slot draws the pill: a box was hidden or shown, which tells nobody. */
export function recheckPillSlot(): void {
  const next = pick();
  if (next === picked) return;
  picked = next;
  for (const fn of [...listeners]) fn();
}

/** A message box for this conversation is drawn, with its slot at `el`. Returns what takes it back. */
export function mountComposerSlot(conversationId: string, el: Element): () => void {
  const slot = { conversationId, el };
  mounted.add(slot);
  recheckPillSlot();
  return () => {
    mounted.delete(slot);
    recheckPillSlot();
  };
}

/** The slot that draws the pill now, or null. */
export function pillSlot(): Element | null {
  return picked;
}

export function subscribePillSlot(fn: () => void): () => void {
  listeners.add(fn);
  const off = subscribeReadAloud(recheckPillSlot);
  return () => {
    listeners.delete(fn);
    off();
  };
}

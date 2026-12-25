// Room for the Stop pill. While a voice is reading, the pill stands in the
// screen's flow right above the composer. A box that grows with its text up to
// a third of the screen can, on a small phone with the keyboard up, push the
// whole bottom block past the header, and the pill with it, where Stop cannot
// be pressed. So while the pill shows, the box is capped by what is left between
// the header and the keyboard. Without a voice the box is as it always was.
//
// No React Native in here: bun tests it directly (composerRoom.test.ts).

/** The pill's measures (components/session/ReadAloudRuntime draws from these). */
export const PILL_BUTTON = 32;
export const PILL_PADDING = 4;
export const PILL_MARGIN = 6;
/** What the pill row takes of the screen's height. */
export const PILL_HEIGHT = 2 * PILL_MARGIN + 2 * PILL_PADDING + PILL_BUTTON;

/** The box never gets shorter than about two lines, whatever the room. */
export const INPUT_MIN_HEIGHT = 44;

export type InputRoom = {
  /** The box's own cap without a voice: a third of the window. */
  base: number;
  windowHeight: number;
  /** Where the header ends, from the top of the window: the title bar and the rows floating under it (the chips, the pinned prompt, a handoff). */
  headerBottom: number;
  /** The keyboard's height, 0 when it is down. */
  keyboardHeight: number;
  /** What sits under the composer in the flow (the safe-area padding). */
  reserve: number;
  /** What the composer takes besides the box itself (its card, attachments, queue row), as measured. */
  chrome: number;
  /** Whether the pill is showing. */
  voice: boolean;
};

/** How tall the box may be: its own cap, or while the pill shows, what the header and the keyboard leave for it. */
export function composerInputMax(r: InputRoom): number {
  if (!r.voice) return r.base;
  const room = r.windowHeight - r.headerBottom - r.keyboardHeight - r.reserve - PILL_HEIGHT;
  return Math.min(r.base, Math.max(INPUT_MIN_HEIGHT, Math.floor(room - Math.max(0, r.chrome))));
}

let showing = false;
const listeners = new Set<() => void>();

/** The conversation screen's runtime says whether its pill is drawn. */
export function setPillShowing(next: boolean): void {
  if (showing === next) return;
  showing = next;
  for (const fn of [...listeners]) fn();
}
export const pillShowing = () => showing;
export function subscribePillShowing(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

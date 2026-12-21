// When the person last touched the app: the phone's input clock for the
// session view log, which closes a view as idle after 20 minutes without
// input (convex lib/sessionViews.ts). The root view notes every touch start
// in its capture phase (app/_layout.tsx), so a touch anywhere counts and none
// is claimed. One assignment per touch keeps it free.
let lastTouchAt = Date.now();

export function noteTouch(): void {
  lastTouchAt = Date.now();
}

/** Milliseconds since the last touch (or since the app started). */
export function msSinceTouch(now = Date.now()): number {
  return Math.max(0, now - lastTouchAt);
}

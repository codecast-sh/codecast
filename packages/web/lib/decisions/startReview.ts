import { cssZoomOf } from "../cssZoom";
import { scrollParentOf } from "../scrollWithin";

/** The transcript measures a changed row, and shows or hides its pinned prompt, in the frames after a scroll. */
const SETTLE_MS = 500;

/** Scrolls the transcript so a review starts at its top, under the pinned prompt, and holds it there until the
 *  transcript has settled. `onlyUp` leaves one that already shows its top. Returns what stops it. */
export function startReview(review: HTMLElement, onlyUp = false): (() => void) | undefined {
  const pane = scrollParentOf(review);
  if (!pane) return;
  let frame = 0;
  const until = performance.now() + SETTLE_MS;
  const stop = () => { cancelAnimationFrame(frame); pane.removeEventListener("wheel", stop); pane.removeEventListener("touchstart", stop); };
  const step = () => {
    const inset = parseFloat(pane.style.getPropertyValue("--conv-sticky-h")) || 0;
    const by = (review.getBoundingClientRect().top - pane.getBoundingClientRect().top) / cssZoomOf(review) - inset - 4;
    if (Math.abs(by) >= 1 && !(onlyUp && by > 0)) pane.scrollTop += by;
    if (performance.now() < until) frame = requestAnimationFrame(step); else stop();
  };
  // A person who scrolls meanwhile has the transcript.
  pane.addEventListener("wheel", stop, { passive: true });
  pane.addEventListener("touchstart", stop, { passive: true });
  step();
  return stop;
}

// When a card collapses out of a list, the cards below it slide up under a
// pointer that never moved, and the next quick click lands on one of them: a
// person clearing Needs You with Close, Close, Close opened cards they never
// aimed at (ct-106297).
//
// So from the moment a card starts leaving until the pointer really moves (or
// a short while after the row is gone), a click on a card that sat below the
// leaving one is swallowed. Cards above it never moved and stay clickable, and
// the card's own Close (data-mc-close) goes through, so rapid clearing still
// clears one card per press. Nothing listens while no card is leaving, and a
// move costs two subtractions: no store write, no layout read.

/** How far the pointer must travel for its next click to count as aimed. */
const MOVE_PX = 4;
/** How long after the leaving row is dropped a still pointer stays guarded. */
const HOLD_MS = 800;
// Node.DOCUMENT_POSITION_*, spelled out so a DOM without a Node global works.
const PRECEDING = 2;
const FOLLOWING = 4;

type Guard = { above: Set<Element>; x: number | null; y: number | null; timer: ReturnType<typeof setTimeout> | null };
let guard: Guard | null = null;

function disarm() {
  if (!guard) return;
  if (guard.timer) clearTimeout(guard.timer);
  guard = null;
  document.removeEventListener("pointermove", onMove, true);
  document.removeEventListener("mousemove", onMove, true);
  document.removeEventListener("pointerdown", onMove, true);
  document.removeEventListener("click", onClick, true);
}

// The first pointer event after arming fixes where the pointer is (a browser
// fires a still mousemove when content shifts under it); travel from there ends
// the guard.
function onMove(e: Event) {
  if (!guard) return;
  const { clientX, clientY } = e as MouseEvent;
  if (guard.x === null || guard.y === null) { guard.x = clientX; guard.y = clientY; return; }
  if (Math.abs(clientX - guard.x) > MOVE_PX || Math.abs(clientY - guard.y) > MOVE_PX) disarm();
}

function onClick(e: MouseEvent) {
  if (!guard) return;
  const target = e.target as Element | null;
  const card = target?.closest?.("[data-session-id]");
  if (!card || guard.above.has(card) || target!.closest("[data-mc-close]")) return;
  e.preventDefault();
  e.stopPropagation();
}

/**
 * Guard the cards below `leaving` from a still pointer's next click. Call when
 * the collapse starts; call the returned function once the leaving rows are
 * gone, which starts the short hold before the guard ends on its own.
 */
export function guardSlidUnderPointer(leaving: Element[]): () => void {
  if (typeof document === "undefined" || leaving.length === 0) return () => {};
  disarm();
  const first = leaving.find((el) => leaving.every((other) => other === el || !(other.compareDocumentPosition(el) & FOLLOWING)))!;
  const above = new Set<Element>();
  for (const card of Array.from(document.querySelectorAll("[data-session-id]"))) {
    if (first.compareDocumentPosition(card) & PRECEDING) above.add(card);
  }
  const mine: Guard = { above, x: null, y: null, timer: null };
  guard = mine;
  document.addEventListener("pointermove", onMove, true);
  document.addEventListener("mousemove", onMove, true);
  document.addEventListener("pointerdown", onMove, true);
  document.addEventListener("click", onClick, true);
  return () => {
    if (guard !== mine) return;
    if (mine.timer) clearTimeout(mine.timer);
    mine.timer = setTimeout(() => { if (guard === mine) disarm(); }, HOLD_MS);
  };
}

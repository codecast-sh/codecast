// Which conversation each transcript draws now. The inbox keeps one transcript
// element and swaps the conversation inside it, so "the same element" does not
// say whether a read pressed there is still being shown: the transcript
// registers what it draws here (from a layout effect that follows its id), and
// the runtime hears about a change instead of watching the page for it. Nothing
// is written to the DOM, so a switch costs the page no extra change.
const draws = new WeakMap<Element, string>();
const listeners = new Set<() => void>();

const tell = () => {
  for (const fn of [...listeners]) fn();
};

/** The transcript `el` draws `conversationId` now. */
export function showTranscript(el: Element, conversationId: string): void {
  if (draws.get(el) === conversationId) return;
  draws.set(el, conversationId);
  tell();
}

/** The transcript `el` is gone, or draws nothing. */
export function forgetTranscript(el: Element): void {
  if (draws.delete(el)) tell();
}

/** The conversation a transcript draws now, or undefined when it has not said. */
export function transcriptShows(el: Element): string | undefined {
  return draws.get(el);
}

/** Called when any transcript starts drawing another conversation or goes. */
export function subscribeTranscripts(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

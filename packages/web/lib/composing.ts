// Is the person in the middle of writing something, and when do they stop?
//
// Composing means the focused element in a focused window is a text box (a
// textarea, a text input or a contenteditable) holding unsent text. It ends
// when that stops being true (the draft was sent or emptied, focus left the
// box or the window) or when no key has been pressed for COMPOSE_IDLE_MS, the
// person having stepped away from a half-written line.
//
// Nothing listens while nobody waits: the listeners exist only between a
// whenDoneComposing call and its release, and each event costs a timestamp
// and, a turn later, one read of the focused box.

const COMPOSE_IDLE_MS = 30_000;
const TEXT_INPUT_TYPES = new Set(["text", "search", "email", "url", "tel", "password"]);
const EVENTS = ["keydown", "keyup", "input", "focusout", "click"] as const;

export function isComposing(): boolean {
  if (typeof document === "undefined" || !document.hasFocus()) return false;
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  if (el.tagName === "TEXTAREA") return (el as HTMLTextAreaElement).value.trim() !== "";
  if (el.tagName === "INPUT") {
    const input = el as HTMLInputElement;
    return TEXT_INPUT_TYPES.has(input.type) && input.value.trim() !== "";
  }
  return el.isContentEditable && (el.textContent ?? "").trim() !== "";
}

/** Run `fn` once the person is no longer composing: at once when they are not.
 *  Returns a cancel that drops `fn` without running it. */
export function whenDoneComposing(fn: () => void): () => void {
  if (!isComposing()) {
    fn();
    return () => {};
  }
  let idle: ReturnType<typeof setTimeout> | null = null;
  let check: ReturnType<typeof setTimeout> | null = null;
  const stop = () => {
    for (const type of EVENTS) document.removeEventListener(type, onEvent, true);
    if (idle !== null) clearTimeout(idle);
    if (check !== null) clearTimeout(check);
    idle = check = null;
  };
  const done = () => { stop(); fn(); };
  const armIdle = () => {
    if (idle !== null) clearTimeout(idle);
    idle = setTimeout(done, COMPOSE_IDLE_MS);
  };
  // A turn later, so a send has emptied the box and a blur has moved focus.
  function onEvent(e: Event) {
    if (e.type === "keydown") armIdle();
    if (check !== null) return;
    check = setTimeout(() => {
      check = null;
      if (!isComposing()) done();
    }, 0);
  }
  for (const type of EVENTS) document.addEventListener(type, onEvent, true);
  armIdle();
  return stop;
}

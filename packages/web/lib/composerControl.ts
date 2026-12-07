// Reaching the message composer from outside it. The composer lives deep inside
// MessageInput; anything that wants to hand the user back to it (the compose.focus
// shortcut, the quote rail's "Write reply" / "Send" actions) goes through here so
// there is ONE way to find it and ONE way to submit it.
//
// The textarea carries `data-chat-input`; submitting goes through its own <form>,
// so the send path is exactly the one Enter takes — including the review batch
// that handleSubmit auto-attaches.

function composerInput(): HTMLTextAreaElement | null {
  if (typeof document === "undefined") return null;
  return document.querySelector<HTMLTextAreaElement>("[data-chat-input]");
}

export function focusComposer(): boolean {
  const el = composerInput();
  if (!el) return false;
  el.focus();
  el.scrollIntoView({ block: "nearest" });
  return true;
}

// Put text into the reply being typed, at the caret the person left there, as a
// paste would: the words land in the draft itself, beside what is already typed,
// with a space against a neighbouring word. execCommand keeps the box's own undo
// and fires the input event the composer's onChange reads; where it is missing,
// the native value setter plus an input event reaches React the same way.
export function insertIntoComposer(text: string): boolean {
  const el = composerInput();
  const words = text.trim();
  if (!el || !words) return false;
  const start = el.selectionStart ?? el.value.length;
  const end = el.selectionEnd ?? start;
  const before = el.value.slice(0, start);
  const after = el.value.slice(end);
  const insert = (before && !/\s$/.test(before) ? " " : "") + words + (after && !/^\s/.test(after) ? " " : "");
  el.focus();
  el.setSelectionRange(start, end);
  const expected = before + insert + after;
  try {
    if (typeof document.execCommand === "function") document.execCommand("insertText", false, insert);
  } catch {}
  if (el.value !== expected) {
    const setValue = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
    if (setValue) setValue.call(el, expected);
    else el.value = expected;
    const InputEvent = el.ownerDocument.defaultView?.Event ?? Event;
    el.dispatchEvent(new InputEvent("input", { bubbles: true }));
  }
  const caret = before.length + insert.length;
  el.setSelectionRange(caret, caret);
  el.scrollIntoView({ block: "nearest" });
  return true;
}

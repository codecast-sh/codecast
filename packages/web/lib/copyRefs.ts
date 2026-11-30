/**
 * A chip (an object pill, a message pill or card) shows a title, but the
 * object it stands for is its reference: `ct-4102`, a session's short id, a
 * message's link. A copy takes the reference, so pasting into a composer or
 * another session names the same object again instead of pasting its title.
 *
 * Each chip carries its reference in `data-copy-ref`; one page-wide copy
 * handler rewrites the selection with every chip swapped for its reference.
 */

export const COPY_REF_ATTR = "data-copy-ref";
const CHIP = `[${COPY_REF_ATTR}]`;

/** What an object pill copies as. The reference as written when it names a
 *  part of the object (`rp-3@1:23`, `cl-4:10-20`, `op-9#2` all start with the
 *  short id); otherwise the object's short id, which also turns a GitHub run
 *  number into its deploy. A doc has no short id and keeps its `doc:`. */
export function pillCopyRef(rawRef: string, type: string | null | undefined, shortId?: string): string {
  if (type === "doc") return /^doc:/i.test(rawRef) ? rawRef : `doc:${rawRef}`;
  return shortId && !rawRef.toLowerCase().startsWith(shortId.toLowerCase()) ? shortId : rawRef;
}

/** The selection's contents with each chip replaced by its reference, or null
 *  when no chip is in it (the browser's own copy is right then). */
export function cloneWithRefs(range: Range): DocumentFragment | null {
  const start = range.commonAncestorContainer;
  const inside = (start.nodeType === 1 ? (start as Element) : start.parentElement)?.closest(CHIP);
  const frag = document.createDocumentFragment();
  // Inside one chip: the whole chip is copied as its reference; a passage of a
  // card's body stays the words picked, with the pills in it swapped below.
  if (inside && range.toString().trim() === (inside.textContent ?? "").trim()) {
    frag.append(inside.getAttribute(COPY_REF_ATTR) ?? "");
    return frag;
  }
  frag.append(range.cloneContents());
  const chips = Array.from(frag.querySelectorAll(CHIP));
  if (!chips.length) return null;
  for (const chip of chips) {
    // A chip inside a chip (a pill in a message card) goes with its outer one.
    if (chip.parentElement?.closest(CHIP)) continue;
    chip.replaceWith(chip.getAttribute(COPY_REF_ATTR) ?? "");
  }
  return frag;
}

/** Rendered text of a fragment, with its paragraph breaks. innerText needs
 *  layout, so the fragment is measured off screen for a moment. */
export function renderedText(frag: DocumentFragment): { text: string; html: string } {
  const holder = document.createElement("div");
  holder.style.cssText = "position:fixed;left:-99999px;top:0;white-space:pre-wrap";
  holder.appendChild(frag);
  document.body.appendChild(holder);
  const out = { text: holder.innerText, html: holder.innerHTML };
  holder.remove();
  return out;
}

function onCopy(e: ClipboardEvent) {
  // A surface with its own copy (an editor, chat rows) already wrote the clipboard.
  if (e.defaultPrevented || !e.clipboardData) return;
  const active = document.activeElement;
  // A focused box copies its own selection; one merely holding focus (the
  // composer, while the transcript is selected) does not.
  if ((active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) && active.selectionStart !== active.selectionEnd) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
  const frag = cloneWithRefs(sel.getRangeAt(0));
  if (!frag) return;
  const { text, html } = renderedText(frag);
  e.preventDefault();
  e.clipboardData.setData("text/plain", text);
  e.clipboardData.setData("text/html", html);
}

let installed = false;

/** Once per page, before anything renders. */
export function copyChipsAsRefs() {
  if (installed || typeof document === "undefined") return;
  installed = true;
  document.addEventListener("copy", onCopy);
}

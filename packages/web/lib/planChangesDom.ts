// The Changes view of a plan drawn onto the page's own rendering (docs/architecture/plan-review.md P9).
//
// The plan is rendered exactly as in the normal view, so the quote units, and with them every note's block index and quote,
// are the ones the normal view has. This module then marks that DOM, never React's tree: a unit that is new or changed gets
// `data-diff`, changed words are wrapped in <mark> (the words they replaced ride in `data-was`, drawn by CSS, so they are
// no text of the page and a selection never quotes them), and slots are put where a removed block sat, under a block that
// carries an earlier note, and where a quiet stretch folds. A slot is an empty element with `data-reveal-slot`, which
// lib/quoteUnits does not count as a line; the React layer fills it through a portal. Everything added is taken away again
// by the returned cleanup. Pure DOM: no React, no store.
import { getQuoteUnits } from "./quoteUnits";
import type { PlanDiff, PlanUnit, WordMark } from "./planRoundDiff";

/** What a slot holds, for the layer that fills it. */
export type SlotWhat =
  | { kind: "gone"; old: number }
  | { kind: "notes"; unit: number }
  | { kind: "lost" }
  | { kind: "title" }
  | { kind: "fold"; id: string; units: number };

export type Slot = { key: string; /** Where the layer draws into. */ target: HTMLElement; what: SlotWhat };

export type DecorateInput = {
  was: readonly PlanUnit[];
  now: readonly PlanUnit[];
  diff: PlanDiff;
  /** Units of the newer round that carry an earlier note, and units a note of the person's is written on: neither folds. */
  noted: ReadonlySet<number>;
  /** Units of the earlier round whose earlier notes are drawn at the removed block. */
  notedGone: ReadonlySet<number>;
  /** Earlier notes with no block of their own (an overview comment, a block that cannot be found) go first. */
  hasLost: boolean;
  /** The title changed, and the page draws it apart from the blocks: the view puts it first. */
  title: boolean;
  /** The folds the person opened. */
  opened: ReadonlySet<string>;
};

/** Stretches of unchanged blocks fold only past this many, and keep one block each side as context. */
const FOLD_FROM = 4;

const BLOCK = new Set(["P", "LI", "UL", "OL", "DIV", "BLOCKQUOTE", "PRE", "BR", "H1", "H2", "H3", "H4", "H5", "H6", "TR", "TABLE", "HR"]);

/** An element's words the way lib/planRoundDiff reads a unit: whitespace squashed, a table row's cells joined by " | ". `at[i]` is where character i sits (null for one that is only a separator). */
export function collapsedText(root: HTMLElement): { text: string; at: Array<[Text, number] | null> } {
  let text = "";
  const at: Array<[Text, number] | null> = [];
  const push = (ch: string, where: [Text, number] | null) => { text += ch; at.push(where); };
  const gap = () => { if (text && !text.endsWith(" ")) push(" ", null); };
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const t = node as Text;
      const v = t.data;
      for (let i = 0; i < v.length; i++) {
        if (/\s/.test(v[i])) { gap(); continue; }
        push(v[i], [t, i]);
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as HTMLElement;
    if (el.hasAttribute("data-reveal-slot")) return;
    const cell = el.tagName === "TD" || el.tagName === "TH";
    if (cell && el.previousElementSibling) { gap(); push("|", null); push(" ", null); }
    else if (BLOCK.has(el.tagName)) gap();
    for (const child of Array.from(el.childNodes)) walk(child);
    if (BLOCK.has(el.tagName)) gap();
  };
  walk(root);
  while (text.endsWith(" ")) { text = text.slice(0, -1); at.pop(); }
  return { text, at };
}

/** A code block's text as written: every character, whitespace included, and where it sits (the page draws it in a <pre>, one trailing newline after the code). */
export function rawText(root: HTMLElement): { text: string; at: Array<[Text, number]> } {
  let text = "";
  const at: Array<[Text, number]> = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const t = node as Text;
      for (let i = 0; i < t.data.length; i++) { text += t.data[i]; at.push([t, i]); }
      return;
    }
    if (node.nodeType !== 1 || (node as HTMLElement).hasAttribute("data-reveal-slot")) return;
    for (const child of Array.from(node.childNodes)) walk(child);
  };
  walk(root);
  if (text.endsWith("\n")) { text = text.slice(0, -1); at.pop(); }
  return { text, at };
}

type Piece = { from: number; to: number; was: string; gone: boolean };

/**
 * Draw a unit's changed words. React owns the text nodes, so none is moved or removed: a node keeps its place and the text before
 * its first mark, and the marks and the rest of the text go in after it. A late redraw of React's (an id that turns into a pill
 * once it loads) then finds its node where it left it. Returns what takes the marks away.
 */
/** `code` is a code block's text as written, for marks that are offsets into it. */
function drawWords(at: Array<[Text, number] | null>, words: readonly WordMark[], code: string | null): () => void {
  // In code a replaced newline is drawn as a symbol, so the old text does not break the line it is shown on.
  const shownWas = (was: string) => (code !== null ? was.replace(/\n/g, "\u21b5") : was);
  // An indent that changed is drawn as it is now: the old one before it would push the line further in than it is. Its label says it.
  const oldIndent = (w: WordMark) => code !== null && /^[ \t]+$/.test(w.was) && (w.start === 0 || code[w.start - 1] === "\n");
  const byNode = new Map<Text, Piece[]>();
  const put = (node: Text, piece: Piece) => { const held = byNode.get(node); if (held) held.push(piece); else byNode.set(node, [piece]); };
  for (const w of words) {
    const old = oldIndent(w) ? "" : w.was;
    if (w.start === w.end) {
      if (!old) continue;
      // Words that are gone: an empty marker before the next character, or after the last one.
      let next = w.start;
      while (next < at.length && !at[next]) next++;
      let prev = w.start - 1;
      while (prev >= 0 && !at[prev]) prev--;
      const spot = at[next] ?? (at[prev] ? ([at[prev]![0], at[prev]![1] + 1] as [Text, number]) : null);
      if (spot) put(spot[0], { from: spot[1], to: spot[1], was: old, gone: true });
      continue;
    }
    let was = old;
    let open: { node: Text; piece: Piece } | null = null;
    for (let i = w.start; i < w.end; i++) {
      const c = at[i];
      if (!c) continue;
      if (open && open.node === c[0]) { open.piece.to = c[1] + 1; continue; }
      open = { node: c[0], piece: { from: c[1], to: c[1] + 1, was, gone: false } };
      put(open.node, open.piece);
      was = "";
    }
  }
  const undo: Array<() => void> = [];
  for (const [node, pieces] of byNode) {
    const whole = node.data;
    const head = whole.slice(0, pieces[0].from);
    const added: Node[] = [];
    pieces.forEach((p, i) => {
      const mark = document.createElement("mark");
      mark.setAttribute("data-diff-word", "");
      if (p.was) mark.setAttribute("data-was", shownWas(p.was));
      if (p.gone) mark.setAttribute("data-gone", "");
      else mark.textContent = whole.slice(p.from, p.to);
      added.push(mark);
      const rest = whole.slice(p.to, pieces[i + 1]?.from ?? whole.length);
      if (rest) added.push(document.createTextNode(rest));
    });
    node.after(...added);
    node.data = head;
    undo.push(() => {
      for (const n of added) n.parentNode?.removeChild(n);
      // React may have written the node since: its words stand.
      if (node.data === head) node.data = whole;
    });
  }
  return () => undo.forEach((f) => f());
}

const slotEl = (tag: string): HTMLElement => {
  const el = document.createElement(tag);
  el.setAttribute("data-reveal-slot", "");
  return el;
};

/** A slot of the shape its neighbours have: a list item between items, a row between rows, a block elsewhere. Returns the element that goes in, and the one to draw into. */
function makeSlot(shape: "item" | "row" | "block", cols: number): { el: HTMLElement; target: HTMLElement } {
  if (shape === "item") { const li = slotEl("li"); li.style.listStyle = "none"; return { el: li, target: li }; }
  if (shape === "row") {
    const tr = slotEl("tr");
    const td = document.createElement("td");
    td.colSpan = Math.max(1, cols);
    tr.appendChild(td);
    return { el: tr, target: td };
  }
  const div = slotEl("div");
  return { el: div, target: div };
}

const rowCells = (row: HTMLElement | undefined) => row?.children.length ?? 1;

/**
 * Mark the page's DOM for a pair of rounds. `container` is the column the plan's blocks are drawn in. Returns the slots to fill
 * and a cleanup, or `mismatch` when the page does not hold the units the text says (the marks are then not drawn, never drawn wrong).
 */
export function decorateChanges(container: HTMLElement, o: DecorateInput): { slots: Slot[]; cleanup: () => void; mismatch: boolean } {
  const units = getQuoteUnits(container);
  const none = { slots: [] as Slot[], cleanup: () => {}, mismatch: units.length !== o.now.length };
  if (none.mismatch) return none;
  const undo: Array<() => void> = [];
  const slots: Slot[] = [];
  const add = (el: HTMLElement, place: () => void) => { place(); undo.push(() => el.remove()); };
  const attr = (el: HTMLElement, name: string, value = "") => { el.setAttribute(name, value); undo.push(() => el.removeAttribute(name)); };
  attr(container, "data-plan-changes");
  const topOf = (el: HTMLElement): HTMLElement => { let t = el; while (t.parentElement && t.parentElement !== container) t = t.parentElement; return t; };

  // The marks on the units, and the changed words inside the ones that changed.
  o.diff.units.forEach((u, i) => {
    if (u.mark === "same") return;
    const el = units[i];
    attr(el, "data-diff", u.mark);
    if (!u.words?.length) return;
    const { text, at } = u.onRaw ? rawText(el) : collapsedText(el);
    if (text !== (u.onRaw ? o.now[i].raw : o.now[i].text)) return;
    undo.push(drawWords(at, u.words, u.onRaw ? text : null));
  });

  // Where a block that is gone sat: between its neighbours, in the list or table they are in.
  const goneSlots = new Map<number, HTMLElement>();
  const placed = new Map<number, HTMLElement>();
  for (const r of o.diff.removed) {
    const kind = o.was[r.old].kind;
    const shape = kind === "item" ? kind : "block";
    const prev = units[r.before - 1] as HTMLElement | undefined;
    const next = units[r.before] as HTMLElement | undefined;
    const same = (u: PlanUnit | undefined) => !!u && u.kind === kind;
    const { el, target } = makeSlot(shape, rowCells(prev ?? next));
    attr(el, "data-diff", "removed");
    const after = placed.get(r.before);
    if (after) add(el, () => after.after(el));
    else if (shape !== "block" && same(o.now[r.before - 1]) && prev) add(el, () => prev.after(el));
    else if (shape !== "block" && same(o.now[r.before]) && next) add(el, () => next.before(el));
    else if (next) add(el, () => topOf(next).before(el));
    else add(el, () => container.appendChild(el));
    placed.set(r.before, el);
    goneSlots.set(r.old, el);
    slots.push({ key: `gone:${r.old}`, target, what: { kind: "gone", old: r.old } });
  }

  // Earlier notes of the person's: under the block they were written on, or at the top when it has none.
  if (o.hasLost) {
    const { el, target } = makeSlot("block", 1);
    add(el, () => container.insertBefore(el, container.firstChild));
    slots.push({ key: "lost", target, what: { kind: "lost" } });
  }
  if (o.title) {
    const { el, target } = makeSlot("block", 1);
    add(el, () => container.insertBefore(el, container.firstChild));
    slots.push({ key: "title", target, what: { kind: "title" } });
  }
  // A block that carries an earlier note, or says what kind of change it has, gets a slot under it.
  const withSlot = new Set(o.noted);
  o.diff.units.forEach((u, i) => { if (u.labels?.length) withSlot.add(i); });
  for (const unit of withSlot) {
    const el = units[unit];
    if (!el) continue;
    const kind = o.now[unit].kind;
    const shape = kind === "item" ? kind : "block";
    const made = makeSlot(shape, rowCells(el));
    add(made.el, () => (shape === "block" ? topOf(el).after(made.el) : el.after(made.el)));
    slots.push({ key: `notes:${unit}`, target: made.target, what: { kind: "notes", unit } });
  }

  // Quiet stretches fold: blocks all of whose units are unchanged and carry no note. A removed block or a note slot ends a stretch.
  if (units.length && (!o.diff.same || o.title)) {
    const owner = new Map<HTMLElement, number[]>();
    units.forEach((el, i) => { const t = topOf(el); owner.set(t, [...(owner.get(t) ?? []), i]); });
    const quiet = (el: HTMLElement) => { const us = owner.get(el); return !!us && us.every((i) => o.diff.units[i].mark === "same" && !o.noted.has(i)) && !el.querySelector("[data-reveal-slot]"); };
    let run: HTMLElement[] = [];
    const close = () => {
      if (run.length >= FOLD_FROM) {
        const hide = run.slice(1, -1);
        const first = (owner.get(hide[0]) ?? [])[0];
        const id = `fold:${first}`;
        if (!o.opened.has(id)) {
          const count = hide.reduce((n, el) => n + (owner.get(el)?.length ?? 0), 0);
          const { el, target } = makeSlot("block", 1);
          add(el, () => hide[0].before(el));
          for (const h of hide) { h.style.display = "none"; attr(h, "data-diff-fold"); undo.push(() => { h.style.display = ""; }); }
          slots.push({ key: id, target, what: { kind: "fold", id, units: count } });
        }
      }
      run = [];
    };
    for (const child of Array.from(container.children) as HTMLElement[]) {
      if (child.hasAttribute("data-reveal-slot")) { close(); continue; }
      if (quiet(child)) run.push(child); else close();
    }
    close();
  }

  return { slots, mismatch: false, cleanup: () => { for (let i = undo.length - 1; i >= 0; i--) undo[i](); } };
}

/** Calls back once when the plan's own rendering changes under the marks (a pill that loaded, a highlight that came late). What the view draws itself sits in slots and does not count. */
export function watchRedraw(container: HTMLElement, changed: () => void): () => void {
  const inSlot = (n: Node) => !!((n.nodeType === 1 ? (n as Element) : n.parentElement)?.closest("[data-reveal-slot]"));
  const seen = new MutationObserver((records) => {
    if (records.every((r) => inSlot(r.target))) return;
    seen.disconnect();
    changed();
  });
  seen.observe(container, { childList: true, characterData: true, subtree: true });
  return () => seen.disconnect();
}

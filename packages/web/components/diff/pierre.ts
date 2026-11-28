// How DiffView reaches @pierre/diffs without putting it in the app's first
// load, and how a page finds a line inside a drawn diff.
import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { DiffLineAnchor } from "../../lib/patchParser";
import type { PierreDiff as PierreDiffComponent } from "./PierreDiff";

type PierreModule = typeof import("./PierreDiff");

// The renderer for a file, once Pierre and the file's language are loaded.
//
// A diff mounts Pierre only after both. Mounted earlier, Pierre's first render
// comes back empty and waits on the highlighter; if React detaches and
// reattaches the element meanwhile (a Suspense boundary above it hiding and
// showing again), the next instance finds that empty <pre>, takes it for
// server-rendered content and never draws. Mounted after, the first render is
// complete, synchronous and already highlighted. Until then DiffView shows its
// rows as plain text. A language Shiki cannot load counts once the attempt
// settles: Pierre draws it plain.
let pierre: PierreModule | null = null;
const settled = new Set<string>();
const started = new Set<string>();
const keyFor = (name: string, language?: string) => language ?? name;

// Each mounted diff holds a ticket. A diff whose language was already loaded
// when it first rendered draws Pierre from the start; the rest wait in
// `waiting` and are admitted a few per task once their language settles.
// Admitting them all at once re-rendered every diff on the page with Pierre in
// one synchronous commit, a 649 ms frame just after a conversation opened
// (ct-102926). Between tasks the browser handles input and paints.
type Ticket = { key: string; ready: boolean; notify: (() => void) | null };
const waiting: Ticket[] = [];
const ADMIT_PER_TASK = 3;
let pumpScheduled = false;

const admissible = (t: Ticket) => t.notify !== null && settled.has(t.key);

function pump() {
  if (pumpScheduled || !waiting.some(admissible)) return;
  pumpScheduled = true;
  setTimeout(() => {
    pumpScheduled = false;
    let admitted = 0;
    for (let i = 0; i < waiting.length && admitted < ADMIT_PER_TASK; ) {
      const t = waiting[i];
      if (!admissible(t)) { i++; continue; }
      waiting.splice(i, 1);
      t.ready = true;
      t.notify!();
      admitted++;
    }
    pump();
  }, 0);
}

function load(name: string, language?: string) {
  const key = keyFor(name, language);
  if (started.has(key)) return;
  started.add(key);
  import("./PierreDiff")
    .then((m) => {
      pierre = m;
      return m.preloadDiffLanguage(m.diffLanguage(name, language)).catch(() => {});
    })
    .catch(() => {})
    .then(() => {
      settled.add(key);
      pump();
    });
}

export type DiffRenderer = { PierreDiff: typeof PierreDiffComponent; lang: string };

export function useDiffRenderer(name: string, language?: string): DiffRenderer | null {
  const key = keyFor(name, language);
  const ticket = useMemo<Ticket>(() => ({ key, ready: settled.has(key), notify: null }), [key]);
  const subscribe = useCallback((onChange: () => void) => {
    ticket.notify = onChange;
    if (!ticket.ready) waiting.push(ticket);
    load(name, language);
    pump();
    return () => {
      ticket.notify = null;
      const i = waiting.indexOf(ticket);
      if (i >= 0) waiting.splice(i, 1);
    };
    // name and language only matter through `key`, which `ticket` carries.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticket]);
  const ready = useSyncExternalStore(subscribe, () => ticket.ready, () => false);
  return ready && pierre ? { PierreDiff: pierre.PierreDiff, lang: pierre.diffLanguage(name, language) } : null;
}

// Pierre draws each diff inside a shadow root of a `diffs-container`, which a
// document query cannot see into. These walk the diffs under `scope` so a page
// can still find a line to scroll to, or read which line sits at the top of a
// pane.

/** Every rendered line under `scope`, in document order, with its side and number. */
export function diffLineElements(scope: ParentNode): Array<{ el: HTMLElement; anchor: DiffLineAnchor }> {
  const out: Array<{ el: HTMLElement; anchor: DiffLineAnchor }> = [];
  for (const host of scope.querySelectorAll<HTMLElement>("diffs-container")) {
    for (const el of host.shadowRoot?.querySelectorAll<HTMLElement>("[data-code] [data-line]") ?? []) {
      const lineNumber = Number(el.dataset.line);
      if (!Number.isFinite(lineNumber)) continue;
      const side = el.dataset.lineType === "change-deletion" ? "LEFT" : "RIGHT";
      out.push({ el, anchor: { side, lineNumber } });
    }
  }
  return out;
}

/** The rendered line an anchor names, if the diff under `scope` shows it. */
export function findDiffLine(scope: ParentNode, anchor: DiffLineAnchor): HTMLElement | null {
  return diffLineElements(scope).find(({ anchor: a }) => a.side === anchor.side && a.lineNumber === anchor.lineNumber)?.el ?? null;
}

/** A long diff draws only the rows near the viewport (components/diff/virtualizer.ts).
 *  When a diff under `scope` shows the line `anchor` names but has not drawn it,
 *  scroll it into the drawn window and return true: the line is there on the
 *  next look. False when no diff under `scope` will draw it. `orEarlier`
 *  takes the nearest drawable line before one inside a collapsed stretch. */
export function revealDiffLine(scope: ParentNode, anchor: DiffLineAnchor, opts: { orEarlier?: boolean } = {}): boolean {
  if (!pierre) return false;
  for (const host of scope.querySelectorAll<HTMLElement>("diffs-container")) {
    if (pierre.revealVirtualLine(host, anchor, opts)) return true;
  }
  return false;
}

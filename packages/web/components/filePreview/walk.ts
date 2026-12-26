// Stepping through the children of an XML element with a Scanner: shared by every reader of an Office file.
import type { Scanner } from "./xml";

/** What `eachChild`'s callback says about the child it was shown. */
export const Walk = { Skip: 0, Into: 1, Done: 2 } as const;
type WalkResult = (typeof Walk)[keyof typeof Walk] | void;

/**
 * Calls `fn` with the name of each child of the element the scanner has just opened. `fn` answers `Walk.Into`
 * to read through a child as though its children were the parent's (a container with no meaning of its own),
 * `Walk.Done` when it read the child itself, and anything else to have the child stepped over, whatever it holds.
 */
export function eachChild(sc: Scanner, fn: (name: string) => WalkResult): void {
  if (sc.empty) return;
  const target = sc.depth - 1;
  while (sc.depth > target) {
    if (!sc.next()) return;
    if (sc.type !== 1) continue;
    const walk = fn(sc.name);
    if (walk !== Walk.Into && walk !== Walk.Done) sc.skip();
  }
}

/** Whether an on/off attribute says on: absent is on, as in the files that write a bare element. */
export const isOn = (v: string | undefined) => !(v === "0" || v === "false" || v === "off" || v === "none");

/** An integer attribute, clamped; `fallback` when it is not a number. */
export function intAttr(v: string | undefined, min: number, max: number, fallback?: number): number | undefined {
  if (v === undefined || v === "" || v.length > 12) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
}

/** Steps to the root element of a part, named as the reader spells it; false when the part has none of that name. */
export function openRoot(sc: Scanner, name: string): boolean {
  while (sc.next()) if (sc.type === 1 && sc.name === name) return true;
  return false;
}

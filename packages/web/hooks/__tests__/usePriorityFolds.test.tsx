// usePriorityFolds over a stored collapsed list: one heading folds and
// unfolds, every section folded by hand reads as all folded, Collapse all
// folds every heading drawn and Expand all clears, and every output keeps its identity while its
// inputs do. Run: cd packages/web && bun test hooks/__tests__/usePriorityFolds.test.tsx
import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { SectionItem } from "../../lib/prioritySections";
import { usePriorityFolds, type PriorityFolds } from "../usePriorityFolds";

const dom = new JSDOM("<!doctype html><div id='root'></div>");
const globals = Object.fromEntries(["window", "document", "IS_REACT_ACT_ENVIRONMENT"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => {
  closeDomWindow(dom);
  for (const [key, descriptor] of Object.entries(globals)) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const heading = (key: string): SectionItem => ({ kind: "heading", key, level: key.includes("/") ? "group" : "section", mark: null, name: key });
const ITEMS: SectionItem[] = [heading("ws:a"), heading("ws:a/person:me"), heading("ws:b")];

test("folds one heading, collapses and expands all, and keeps its outputs' identity", async () => {
  const seen: PriorityFolds[] = [];
  let stored: string[] = ["person:u1"];
  let bump!: () => void;
  const setCollapsed = (next: string[]) => { stored = next; bump(); };
  function Probe() {
    const [, setTick] = React.useState(0);
    bump = () => setTick((t) => t + 1);
    seen.push(usePriorityFolds(stored, setCollapsed, ITEMS));
    return null;
  }
  const root = createRoot(document.getElementById("root")!);
  await act(async () => { root.render(<Probe />); });
  const first = seen.at(-1)!;
  expect([...first.folded]).toEqual(["person:u1"]);
  expect(first.allFolded).toBe(false);

  // A re-render with the same inputs hands back the same object.
  await act(async () => { bump(); });
  expect(seen.at(-1)).toBe(first);

  await act(async () => { first.toggle("ws:b"); });
  expect(stored).toEqual(["person:u1", "ws:b"]);
  expect(seen.at(-1)!.folded.has("ws:b")).toBe(true);

  // Every section folded by hand is all folded: the group under ws:a is off the page.
  await act(async () => { seen.at(-1)!.toggle("ws:a"); });
  expect(stored).toEqual(["person:u1", "ws:b", "ws:a"]);
  expect(seen.at(-1)!.allFolded).toBe(true);

  // Expand all clears; Collapse all then folds every heading drawn.
  await act(async () => { seen.at(-1)!.toggleAll(); });
  expect(stored).toEqual([]);
  expect(seen.at(-1)!.allFolded).toBe(false);

  await act(async () => { seen.at(-1)!.toggleAll(); });
  expect(stored).toEqual(["ws:a", "ws:a/person:me", "ws:b"]);
  expect(seen.at(-1)!.allFolded).toBe(true);
  await act(async () => { root.unmount(); });
});

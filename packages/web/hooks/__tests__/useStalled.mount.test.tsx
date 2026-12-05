import type { Root } from "react-dom/client";
import { afterAll, afterEach, expect, jest, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { FILE_STALL_MS, useStalled } from "../useStalled";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

let stalled = false;
function Probe({ waiting }: { waiting: boolean }) {
  [stalled] = useStalled(waiting, "src/a.ts");
  return null;
}

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  jest.useRealTimers();
});

test("a wait that ends forgets it stalled: the next wait on the same file gets the full grace", () => {
  jest.useFakeTimers();
  root = createRoot(document.createElement("div"));
  act(() => root!.render(<Probe waiting />));
  act(() => jest.advanceTimersByTime(FILE_STALL_MS));
  expect(stalled).toBe(true);

  act(() => root!.render(<Probe waiting={false} />));
  expect(stalled).toBe(false);

  act(() => root!.render(<Probe waiting />));
  expect(stalled).toBe(false);
  act(() => jest.advanceTimersByTime(FILE_STALL_MS - 1));
  expect(stalled).toBe(false);
  act(() => jest.advanceTimersByTime(1));
  expect(stalled).toBe(true);
});

import type { Root } from "react-dom/client";
import { afterAll, afterEach, expect, jest, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { SCRIBE_LEASE_MS } from "@codecast/shared/contracts";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { useScribeLeaseLapsed } from "../scribeLease";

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

let lapsed = false;
function Probe({ beatKey, watching }: { beatKey: string | null; watching: boolean }) {
  lapsed = useScribeLeaseLapsed(beatKey, watching);
  return null;
}

let root: Root | null = null;
const render = (beatKey: string | null, watching = true) => act(() => root!.render(<Probe beatKey={beatKey} watching={watching} />));
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  jest.useRealTimers();
});

// Aged on this client's clock from the moment the beat arrived, so the
// server's stamp can be any value: a skewed clock changes nothing.
test("a beat that stops arriving lapses after the lease; a new beat clears it", () => {
  jest.useFakeTimers();
  root = createRoot(document.createElement("div"));
  render(`them|${Date.now() - 10 * 60_000}`);
  expect(lapsed).toBe(false);
  act(() => jest.advanceTimersByTime(SCRIBE_LEASE_MS - 5_000));
  expect(lapsed).toBe(false);
  act(() => jest.advanceTimersByTime(10_000));
  expect(lapsed).toBe(true);
  render("them|2");
  expect(lapsed).toBe(false);
  act(() => jest.advanceTimersByTime(SCRIBE_LEASE_MS - 5_000));
  expect(lapsed).toBe(false);
});

test("nothing to watch never lapses: no scribe, a pre-lease record, or this window scribing", () => {
  jest.useFakeTimers();
  root = createRoot(document.createElement("div"));
  render(null);
  act(() => jest.advanceTimersByTime(SCRIBE_LEASE_MS * 3));
  expect(lapsed).toBe(false);
  render("me|1", false);
  act(() => jest.advanceTimersByTime(SCRIBE_LEASE_MS * 3));
  expect(lapsed).toBe(false);
});

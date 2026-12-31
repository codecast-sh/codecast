// A reading that answers after the page stopped waiting for it is still kept. A busy account's first answers take over
// 30 s; dropped, every running change on the Deploys page read "Can't tell" for as long as the page was slow.
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const realTimeout = globalThis.setTimeout;
const restore = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  // The page gives up on the answer at once.
  setTimeout: ((fn: () => void, ms?: number) => realTimeout(fn, ms && ms >= 20_000 ? 0 : ms)) as any,
});

let answer: (v: unknown) => void = () => {};
const convexReact = await import("convex/react");
const client = { query: () => new Promise((yes) => { answer = yes; }) };
mock.module("convex/react", () => ({ ...convexReact, useConvex: () => client }));
const settled = { ...(await import("../useServerAuthSettled")) };
mock.module("../useServerAuthSettled", () => ({ ...settled, useServerAuthSettled: () => true }));

const { createRoot } = await import("react-dom/client");
const { useShipPulse } = await import("../useShipPulse");
const { pulseId, readingOf } = await import("../../lib/deploys/readings");

afterAll(() => { closeDomWindow(dom); restore(); });

test("a late reading of the runs' signs of life is kept", async () => {
  const seen: { pulse: unknown; failed: boolean }[] = [];
  function Probe() { const { pulse, failed } = useShipPulse("team:late" as any); seen.push({ pulse, failed }); return null; }
  const root = createRoot(document.createElement("div"));
  await act(async () => { root.render(<Probe />); }); // the ask goes out as this act ends
  await act(async () => { await new Promise((r) => realTimeout(r, 30)); });
  expect(seen.at(-1)).toEqual({ pulse: null, failed: true });
  await act(async () => { answer({ at: Date.now(), runs: [{ run_id: "r" }] }); });
  expect(readingOf(pulseId("team:late"))?.pulse).toMatchObject({ runs: [{ run_id: "r" }] });
  act(() => root.unmount());
});

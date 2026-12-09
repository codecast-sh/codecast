// Mounts the Flows stage's list of live flows (FlowList) in jsdom on a map like
// the one in replay rp-37939: the drawn flow holds runs that are running, on a
// person and stalled, beside a second flow. Every count on a flow's figure line
// opens what it counts, a press on a count goes only there, and a press on the
// drawn flow's line does not silently redraw the flow already shown (ct-108042).
import { afterAll, beforeEach, expect, test } from "bun:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import type { FlowMap } from "@codecast/shared/contracts/flowMap";
import type { LineSelectionPatch } from "../../../../../../lib/line/lineWorkspaceUrl";
import { processKeyOf } from "../../../../../../lib/line/lineGraphs";
import { replaceGlobals } from "../../../../../../test-helpers/globals";
import { closeDomWindow } from "../../../../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.codecast.sh/line?view=flows", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  MouseEvent: dom.window.MouseEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { FlowList } = await import("../FlowList");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const DRAWN = "codecast-fix";
const OTHER = "codecast-judges";
const step = (id: string, running: number, waiting: number, stalled: number) => ({ id, label: id, running, waiting, stalled });
const map = {
  lanes: [
    { key: DRAWN, label: "Fix", workflowId: "w1", kind: "spine", sources: ["judge:replay-review"], steps: [step("prove", 30, 0, 3), step("build", 15, 0, 20), step("card", 0, 35, 0)] },
    { key: OTHER, label: "Judges", workflowId: "w2", kind: "judge", sources: [], steps: [step("judge", 4, 0, 0)] },
  ],
  off: { running: 0, stalled: 0, steps: [] },
  sources: [],
} as unknown as FlowMap;
const drawnKey = processKeyOf(DRAWN);
const otherKey = processKeyOf(OTHER);

let calls: LineSelectionPatch[] = [];
const select = (p: LineSelectionPatch) => { calls.push(p); };
const href = (p: LineSelectionPatch) => `/line?${new URLSearchParams(Object.entries(p).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])).toString()}`;

let host: HTMLDivElement;
beforeEach(async () => {
  calls = [];
  document.body.innerHTML = "";
  host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => { createRoot(host).render(<FlowList map={map} drawn={drawnKey} select={select as never} href={href as never} />); });
});

const row = (key: string) => host.querySelector(`[data-flow-lane="${key}"]`)!;
const figs = (key: string) => row(key).querySelector(".fs-row-figs")!;
/** The figure on a row's figure line whose text ends with this word ("running", "on a person", "stalled"). */
const fig = (key: string, word: string) => [...figs(key).children].find((el) => el.textContent!.trim().endsWith(word))!;
const press = async (el: Element) => { await act(async () => { el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); }); };

test("the drawn flow's figure line reads 45 running · 35 on a person · 23 stalled", () => {
  expect(figs(DRAWN).textContent).toBe("45 running35 on a person23 stalled");
});

test("the running count is a link like the counts beside it", () => {
  const running = fig(DRAWN, "running");
  expect(running.tagName).toBe("A");
  expect(running.getAttribute("href")).toBe(href({ graph: drawnKey, step: "prove" }));
  expect(fig(DRAWN, "on a person").tagName).toBe("A");
  expect(fig(DRAWN, "stalled").tagName).toBe("A");
});

test("pressing the running count opens what it counts, once, and does not redraw the flow", async () => {
  await press(fig(DRAWN, "running"));
  // It opens the station holding most of the running runs, as stalled opens the most-stalled one.
  expect(calls).toEqual([{ graph: drawnKey, step: "prove" }]);
});

test("pressing on a person or stalled goes only to that count's destination", async () => {
  await press(fig(DRAWN, "on a person"));
  expect(calls).toEqual([{ view: "foryou", process: drawnKey, step: null, show: null }]);
  calls = [];
  await press(fig(DRAWN, "stalled"));
  expect(calls).toEqual([{ graph: drawnKey, step: "build" }]);
});

test("pressing the drawn flow's figure line or its empty space does not redraw the flow already shown", async () => {
  await press(figs(DRAWN));
  await press(row(DRAWN).querySelector(".fs-row")!);
  expect(calls).toEqual([]);
});

test("pressing another flow's line still draws that flow", async () => {
  await press(figs(OTHER));
  expect(calls).toEqual([{ graph: otherKey, step: null }]);
});

import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { priorityCardFixture as card } from "../__fixtures__/priorityCard.fixture";

// ct-103562: a merge row names the priority it would absorb. That priority
// already exists, so the person must be able to open it from the card, in one
// step, without leaving the decision to look it up on Priorities.
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/questions" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  KeyboardEvent: dom.window.KeyboardEvent,
  Event: dom.window.Event,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { PriorityChangeCard } = await import("../PriorityChangeCard");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

test("a merge row's chip for the absorbed priority opens that priority's page", async () => {
  const merge = card.changes.find((c) => c.kind === "merge" && c.target)!;
  expect(merge).toBeDefined();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<PriorityChangeCard card={card} ticked={card.suggested} onToggle={() => {}} onAnswer={() => {}} />));
  const row = container.querySelector(`[data-pcc-row="${merge.id}"]`)!;
  const chip = row.querySelector("[data-pcc-chip]")!;
  expect(chip.textContent).toBe(String(merge.from));
  // The chip is (or holds) a link to the absorbed priority's own page.
  const link = (chip.closest("a[href]") ?? chip.querySelector("a[href]")) as HTMLAnchorElement | null;
  expect(link?.getAttribute("href") ?? null).toBe(`/priorities/${merge.target}`);
  await act(() => root.unmount());
}, 30_000);

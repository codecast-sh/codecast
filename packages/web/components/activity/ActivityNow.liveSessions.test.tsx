// ct-108152: a person running more live sessions than the Now strip's card
// shows must be able to see every one of them right there, on the Activity
// page. Clicking a "more" control in place (a button, not a link to the
// filtered feed) may reveal them; a link off to the 200-row list may not.
import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/team/activity", pretendToBeVisual: true });
const restore = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator, location: dom.window.location, history: dom.window.history,
  HTMLElement: dom.window.HTMLElement, HTMLButtonElement: dom.window.HTMLButtonElement, HTMLAnchorElement: dom.window.HTMLAnchorElement,
  SVGElement: dom.window.SVGElement, Element: dom.window.Element, Node: dom.window.Node, Event: dom.window.Event, MouseEvent: dom.window.MouseEvent,
  PointerEvent: dom.window.MouseEvent, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true,
  localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage, indexedDB: new IDBFactory(), IDBKeyRange,
});
afterAll(() => { closeDomWindow(dom); restore(); });

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { ActivityNowStrip } = await import("./ActivityNow");
const { nowStrip } = await import("./activityModel");
type Item = import("./activityModel").ActivityItem;

const actor = { id: "kd75bs3q5x39xnc7bsjv6wz8wd7zsam1", name: "Sam", image: null };
const LIVE = 7;
const items = Array.from({ length: LIVE }, (_, n) => ({
  id: `jx7live${n}`.padEnd(32, "0"), title: `Live session ${n}`, line: `doing thing ${n}`, reason: null, status: "working",
  actor, project: "web", at: Date.now() - n * 60_000, isOwn: false, hiddenFromTeam: false, needs: false,
  outcomes: { prs: [], tasks: [], decisions: [] }, conv: {}, sig: String(n),
})) as unknown as Item[];

test("every live session of a person is reachable from their Now card without leaving the strip", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <MemoryRouter><ActivityNowStrip people={nowStrip(items)} personHref={(id) => `/team/activity?people=${id}`} /></MemoryRouter>,
  ));
  const card = host.querySelector(`[data-now-person='${actor.id}']`)!;
  expect(card).not.toBeNull();
  const shown = () => card.querySelectorAll("[data-now-session]").length;
  if (shown() < LIVE) {
    const expand = [...card.querySelectorAll("button")].find((b) => /more|all|show/i.test(b.textContent ?? ""));
    expect(expand, `the card shows ${shown()} of ${LIVE} live sessions and offers no in-place control to show the rest`).toBeDefined();
    await act(async () => { expand!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  }
  expect(shown()).toBe(LIVE);
  await act(async () => root.unmount());
});

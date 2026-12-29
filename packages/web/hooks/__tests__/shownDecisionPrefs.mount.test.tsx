// What the sidebar lights a saved Decisions view by, on the real router and
// tab hooks: a move inside a tab changes the tab and the browser's address but
// never React Router's params, so the sidebar, drawn outside every pane, reads
// the active tab.
import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { BrowserRouter } from "react-router";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { useInboxStore } from "../../store/inboxStore";
import { tabNavigate } from "../../src/compat/tabRouting";
import { decisionsHref } from "../../lib/decisions/decisionRows";
import { useShownDecisionPrefs } from "../useDecisionView";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions?tab=answered" });
const restoreGlobals = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
afterAll(() => {
  useInboxStore.setState({ tabs: [], activeTabId: null } as any);
  closeDomWindow(dom);
  restoreGlobals();
});

test("outside a pane, the shown view follows moves inside the tab, not the address the app loaded at", async () => {
  useInboxStore.setState({ tabs: [{ id: "t1", title: "", path: "/decisions?tab=answered", createdAt: 0 }], activeTabId: "t1", clientState: { ui: {} } } as any);
  let shown: Record<string, string> = {};
  const Rail = () => { shown = useShownDecisionPrefs(); return null; };
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root.render(<BrowserRouter><Rail /></BrowserRouter>); });
  expect(shown).toEqual({ tab: "answered" });

  // A saved Team view opened from the sidebar: its prefs stamped, its address pushed.
  const view = { tab: "team", owner: "user:u2" };
  await act(async () => {
    useInboxStore.getState().updateClientUI({ decision_view: { ...view, view_id: "v1" } });
    tabNavigate(decisionsHref(view));
  });
  expect(dom.window.location.search).toBe("?tab=team&owner=user:u2");
  expect(shown).toEqual({ ...view, view_id: "v1" });

  // Back to the bare page: Mine, so that view is lit no more.
  await act(async () => { tabNavigate("/decisions"); });
  expect(shown).toEqual({});
  await act(async () => root.unmount());
});

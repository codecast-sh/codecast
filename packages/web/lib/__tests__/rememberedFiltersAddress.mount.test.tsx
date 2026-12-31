// When a page's address is rewritten to name its remembered filters: once, as it opens, never over a pick made later.
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.codecast.sh/deploys" });
const w = dom.window;
const restore = replaceGlobals({ window: w, document: w.document, navigator: w.navigator, HTMLElement: w.HTMLElement, Element: w.Element, Node: w.Node, Event: w.Event, IS_REACT_ACT_ENVIRONMENT: true });
const replaced: string[] = [];
const router = { replace: (to: string) => { replaced.push(to); } };
mock.module("next/navigation", () => ({ useRouter: () => router, usePathname: () => "/deploys", useSearchParams: () => new URLSearchParams() }));
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { useRememberedFilters } = await import("../rememberedFilters");
afterAll(() => { closeDomWindow(dom); restore(); });

const KEYS = ["show", "view"] as const;
function Page({ address }: { address: string }) { useRememberedFilters("deploys", KEYS, new URLSearchParams(address)); return null; }
const remember = (known: boolean, value?: string) => act(() => useInboxStore.setState({ clientStateInitialized: known, clientState: { ui: value === undefined ? {} : { page_filters: { deploys: value } } } } as any));

test("a bare address is named once the filters are known; a pick made after it opened leaves the address to the page", () => {
  const root = createRoot(document.createElement("div"));
  remember(false);
  act(() => root.render(<Page address="" />));
  expect(replaced).toEqual([]);
  remember(true, "view=track");
  expect(replaced).toEqual(["/deploys?view=track"]);

  // Opened on a target with nothing remembered, then switched to Track: the router still holds the target's address.
  replaced.length = 0;
  remember(true);
  act(() => root.render(<Page address="target=web" />));
  remember(true, "view=track");
  expect(replaced).toEqual([]);
  // A new address is named again.
  act(() => root.render(<Page address="target=cli" />));
  expect(replaced).toEqual(["/deploys?target=cli&view=track"]);
  act(() => root.unmount());
});

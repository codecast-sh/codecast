// ct-103515: a watch pane whose stream finds no tab, with no page address
// known, used to offer only "Try again", which redials the same empty stream.
// Its card's first fix is now an address field that opens the page as the
// session, and the pane redials onto the new tab once the open succeeds.
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../../test-helpers/globals";
import { closeDomWindow } from "../../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const reopenCalls: unknown[] = [];
const focusCalls: unknown[] = [];
const realFocus = { ...(await import("../../../../lib/browserFocus")) };
mock.module("../../../../lib/browserFocus", () => ({
  ...realFocus,
  focusBrowserTab: async (_c: unknown, t: unknown) => {
    focusCalls.push(t);
    return { ok: false, reason: "tab-gone" };
  },
  probeBrowserTab: async () => ({ ok: false, reason: "tab-gone" }),
  reopenBrowserTab: async (_c: unknown, page: unknown) => {
    reopenCalls.push(page);
    return { ok: true, tabId: "AB12CD34" };
  },
}));
const realConvex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...realConvex, useConvex: () => ({}) }));
const realNoThrow = { ...(await import("../../../../hooks/useQueryNoThrow")) };
mock.module("../../../../hooks/useQueryNoThrow", () => ({ ...realNoThrow, useQueryNoThrow: () => ({ data: null, error: null }) }));

// The stream: report "no tab" on every dial, and count the dials.
const dials: number[] = [];
const realStream = { ...(await import("../../BrowserStream")) };
mock.module("../../BrowserStream", () => ({
  ...realStream,
  BrowserStream: ({ reloadToken, onState }: { reloadToken: number; onState: (r: unknown) => void }) => {
    const { useEffect } = require("react");
    useEffect(() => {
      void dials.push(reloadToken);
      onState({
        status: { kind: "failed", message: "no tab", canRetry: true, tabGone: true, capped: false },
        tab: null,
        controlAvailable: false,
        hasFrame: false,
        nav: null,
      });
      return undefined;
    }, [reloadToken]);
    return null;
  },
}));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { StreamBackend } = await import("../StreamBackend");
import type { BrowserPaneState, PaneStripAction } from "../types";

const roots: ReturnType<typeof createRoot>[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await act(() => r.unmount());
  reopenCalls.length = 0;
  focusCalls.length = 0;
  dials.length = 0;
});
afterAll(() => {
  restoreGlobals();
  closeDomWindow(dom);
});

test("no tab and no known page: the card's fix opens a typed address as the session, then redials", async () => {
  let actions: PaneStripAction[] = [];
  let state: BrowserPaneState | null = null;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () =>
    root.render(
      <StreamBackend
        source={{ kind: "watch", sessionUuid: "sess-uuid-1" } as any}
        focused
        reloadToken={0}
        onTitle={() => {}}
        onUrl={() => {}}
        onState={(s) => { state = s; }}
        onActions={(a) => { actions = a; }}
      />,
    ),
  );
  expect(state!.kind).toBe("error");
  const fixes = actions.filter((a) => a.card);
  expect(fixes).toHaveLength(1);
  expect(fixes[0].card).toBe("Open a page");
  expect(fixes[0].openAddress).toBeDefined();

  const dialsBefore = dials.length;
  await act(async () => {
    fixes[0].openAddress!.onOpen("https://squarespace.com/login");
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(reopenCalls).toEqual([{ url: "https://squarespace.com/login", sessionUuid: "sess-uuid-1", tmuxSession: null }]);
  expect(focusCalls).toHaveLength(0);
  // The open succeeded, so the stream dials again, onto the new tab.
  expect(dials.length).toBe(dialsBefore + 1);
});

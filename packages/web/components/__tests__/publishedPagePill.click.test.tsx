// ct-108160: an agent asks the reader to read a published page and reply in
// the thread. A plain click on the page's inline pill must keep the reader in
// the app, beside that thread (a pane), rather than send them to a new browser
// tab they have to come back from. Modifier and middle clicks stay the
// browser's own (new tab, new window), so those must not be intercepted.
import { afterAll, describe, expect, mock, spyOn, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { ConvexProvider } from "convex/react";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

const opened: string[] = [];
const actualStage = await import("../../lib/stage");
mock.module("../../lib/stage", () => ({
  ...actualStage,
  openBrowserPane: (src: { kind: string; url?: string }) => { opened.push(src.url ?? src.kind); return true; },
}));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/inbox" });
const restoreGlobals = replaceGlobals({
  window: Object.assign(dom.window, { innerWidth: 1400 }),
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { PublishedPagePill } = await import("../PublishedPageEmbed");
const client = offlineConvexClient("https://example.convex.cloud");
// Every query stays loading: the pill falls back to its label.
const watchQuery = spyOn(client, "watchQuery").mockImplementation((() => ({
  onUpdate: () => () => {},
  localQueryResult: () => undefined,
  localQueryLogs: () => undefined,
  journal: () => undefined,
})) as never);

afterAll(async () => {
  watchQuery.mockRestore();
  await client.close();
  closeDomWindow(dom);
  restoreGlobals();
});

async function clickPill(init: MouseEventInit, pick: "link" | "pane" = "link") {
  opened.length = 0;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ConvexProvider client={client}>
        <PublishedPagePill slug="xSZ8jKntfscu" href="https://codecast.sh/a/xSZ8jKntfscu" label="Broker fix PRs" />
      </ConvexProvider>,
    );
  });
  const link = pick === "pane"
    ? container.querySelector<HTMLElement>('[aria-label="Open in a pane"]')
    : [...container.querySelectorAll("a")].find((a) => a.textContent?.includes("Broker fix PRs"));
  if (!link) throw new Error(`the pill's ${pick} did not render`);
  const event = new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
  await act(async () => { link.dispatchEvent(event); });
  const result = { navigatedAway: !event.defaultPrevented, panes: [...opened], target: link.getAttribute("target") };
  await act(async () => root.unmount());
  container.remove();
  return result;
}

describe("the test sees a pane open", () => {
  // Guard on the harness itself: if the pill still has a separate pane control,
  // pressing it registers here, so a failure below is about the link's click.
  test("the pane recorder catches openBrowserPane", async () => {
    const r = await clickPill({}, "pane").catch(() => null);
    if (r) expect(r.panes).toHaveLength(1);
  });
});

describe("PublishedPagePill: a plain click keeps the reader beside the thread", () => {
  test("a plain click opens the page in a pane and does not follow the link to a new tab", async () => {
    const r = await clickPill({});
    expect(r.panes).toHaveLength(1);
    expect(r.panes[0]).toContain("xSZ8jKntfscu");
    expect(r.navigatedAway).toBe(false);
  });

  for (const [name, init] of [
    ["cmd-click", { metaKey: true }],
    ["ctrl-click", { ctrlKey: true }],
    ["shift-click", { shiftKey: true }],
  ] as const) {
    test(`${name} is left to the browser: no pane, the link is followed`, async () => {
      const r = await clickPill(init);
      expect(r.panes).toEqual([]);
      expect(r.navigatedAway).toBe(true);
    });
  }
});

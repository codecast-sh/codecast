// ct-108544. Inside the rail's Chat level, the inbox's waiting count rode on
// the "Chat" back button, so the button read "Chat 1". A person with one
// session waiting on them read that as a chat mention, clicked it (which only
// goes back to the menu), opened three rooms one by one looking for it, and
// found the waiting item only through the bell (replay rp-38089, 47:27.7).
// The count must not be part of the Chat button; it stays visible on the
// level as its own control that names the inbox and opens it.
// Run: cd packages/web && bun test --isolate components/sidebar/chatLevelBack.mount.test.tsx
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/chat/c1", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  MouseEvent: dom.window.MouseEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  MutationObserver: dom.window.MutationObserver,
  localStorage: dom.window.localStorage,
  sessionStorage: dom.window.sessionStorage,
  indexedDB,
  IDBKeyRange,
  IS_REACT_ACT_ENVIRONMENT: true,
});

// One session waiting on the person, no chat mentions anywhere.
const realCount = { ...(await import("../../hooks/useNeedsInputCount")) };
mock.module("../../hooks/useNeedsInputCount", () => ({ ...realCount, useNeedsInputCount: () => 1 }));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { TeamFeatureOverride } = await import("../../lib/teamFeatures");
const { ModernSidebar } = await import("./ModernSidebar");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

/** What a screen reader or a replay names an element: aria-label, else its text. */
const nameOf = (el: Element) => (el.getAttribute("aria-label") ?? el.textContent ?? "").replace(/\s+/g, " ").trim();

test("in the Chat level, the Chat back button carries no number and the waiting count is its own inbox control", async () => {
  const host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  const root = createRoot(host);
  const noop = () => {};
  await act(async () => root.render(
    <ConvexProvider client={offlineConvexClient()}>
      <TeamFeatureOverride.Provider value={{ chat: true }}>
        <MemoryRouter initialEntries={["/chat/c1"]}>
          <ModernSidebar
            isMobileOpen
            isNarrow={false}
            peek={false}
            pathname="/chat/c1"
            titlebarStripRef={noop}
            pinnedRail={null}
            taskViewItems={[]}
            docViewItems={[]}
            decisionViewItems={[]}
            viewSectionOverride={{}}
            setViewSectionOverride={noop}
            bookmarkRows={null}
            folderRows={null}
            appFooter={null}
            openCompose={noop}
            counts={{ bookmarks: 0, folders: 0 }}
            hasTeam
            hasTeams={false}
            focus={{ offered: false, focused: false }}
          />
        </MemoryRouter>
      </TeamFeatureOverride.Provider>
    </ConvexProvider>,
  ));

  const level = host.querySelector('[data-sidebar-drill="chat"]');
  expect(level).not.toBeNull();
  expect(level!.hasAttribute("inert")).toBe(false);

  // The Chat level's back button: the control whose name starts with "Chat".
  const controls = [...level!.querySelectorAll("a, button")];
  const back = controls.find((el) => /^Chat(?![a-z])/.test(nameOf(el)));
  expect(back).toBeDefined();
  // Criterion 1: with one session waiting and no mentions, "Chat" shows no number.
  expect(nameOf(back!)).not.toMatch(/\d/);

  // Criterion 2: the waiting count is still on screen, as a separate control
  // that says it is the inbox and leads there.
  const inbox = controls.find((el) => el !== back && !back!.contains(el) && /\b1\b/.test(el.textContent ?? "") && /inbox/i.test(`${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""} ${el.textContent ?? ""}`));
  expect(inbox).toBeDefined();
  expect(inbox!.getAttribute("href")).toBe("/inbox");

  await act(async () => root.unmount());
});

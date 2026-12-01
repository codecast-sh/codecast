// From a conversation, opening a team chat channel slides the rail to the
// Chat level, which replaced the session list with nothing leading back to
// the conversation the person left (ct-104050). The Chat level must offer a
// one-click way back to that conversation, a link to its own address, and
// offer nothing when the tab showed no conversation before.
// Run: cd packages/web && bun test --isolate components/sidebar/chatReturn.mount.test.tsx
import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/conversation/sess123", pretendToBeVisual: true });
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

async function mountRail() {
  const host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  const root = createRoot(host);
  const noop = () => {};
  const rail = (pathname: string) => (
    <ConvexProvider client={offlineConvexClient()}>
      <TeamFeatureOverride.Provider value={{ chat: true }}>
        <MemoryRouter>
          <ModernSidebar
            isMobileOpen
            isNarrow={false}
            peek={false}
            pathname={pathname}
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
    </ConvexProvider>
  );
  const show = (pathname: string) => act(async () => root.render(rail(pathname)));
  const drill = () => host.querySelector("[data-sidebar-drill]")!;
  const levelOpen = () => !drill().hasAttribute("inert");
  /** A link inside the Chat level back to the given session, in either spelling. */
  const returnTo = (id: string) =>
    drill().querySelector(`a[href="/conversation/${id}"], a[href^="/conversation/${id}?"], a[href="/inbox?s=${id}"]`);
  const drillLinksToSession = () => !!drill().querySelector('a[href^="/conversation/"], a[href^="/inbox?s="]');
  return { show, levelOpen, returnTo, drillLinksToSession, done: () => act(async () => root.unmount()) };
}

test("conversation -> channel: the Chat level links back to the conversation left", async () => {
  const r = await mountRail();
  await r.show("/conversation/sess123");
  await r.show("/chat/c1");
  expect(r.levelOpen()).toBe(true);
  expect(r.returnTo("sess123")).not.toBeNull();
  // Another channel still offers the conversation, not the last chat page.
  await r.show("/chat/c2");
  expect(r.returnTo("sess123")).not.toBeNull();
  // Opening another conversation moves the offer to it.
  await r.show("/conversation/sess456");
  await r.show("/chat/c1");
  expect(r.returnTo("sess456")).not.toBeNull();
  expect(r.returnTo("sess123")).toBeNull();
  await r.done();
});

test("no earlier conversation in the tab: the Chat level offers no return", async () => {
  const r = await mountRail();
  await r.show("/chat/c1");
  expect(r.levelOpen()).toBe(true);
  expect(r.drillLinksToSession()).toBe(false);
  await r.done();
});

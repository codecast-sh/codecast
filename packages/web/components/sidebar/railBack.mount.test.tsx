// Leaving the More level slides the rail back; it must not draw the rail
// again (ct-104782). Back changes which level is open and nothing any row
// shows, yet it re-rendered every row of the root rail and of the More pane
// sliding out, about two hundred components on an empty account and far more
// on a real one, and a freeze of over a second followed the press in a replay.
// So pressing Back renders no rail row, root or More, at all.
// Run: cd packages/web && bun test --isolate components/sidebar/railBack.mount.test.tsx
import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/prompts", pretendToBeVisual: true });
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

// Which components each commit rendered, the way perf/harness.tsx counts
// them: a fiber that performed work in this commit, skipping subtrees the
// commit never visited (they keep the last commit's flags).
const rendered = new Map<string, number>();
let counting = false;
let lastCurrent = new WeakSet<object>();
const typeName = (t: any): string | null => (!t || typeof t === "string" ? null : t.displayName || t.name || typeName(t.type) || typeName(t.render));
(globalThis as any).__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
  supportsFiber: true, renderers: new Map(), inject: () => 1, checkDCE() {}, onScheduleFiberRoot() {}, onCommitFiberUnmount() {}, onPostCommitFiberRoot() {},
  onCommitFiberRoot(_id: number, fiberRoot: any) {
    const seen = new WeakSet<object>();
    const stack = [fiberRoot.current];
    while (stack.length) {
      const f = stack.pop();
      seen.add(f);
      if (counting && f.alternate && f.flags & 1 && !lastCurrent.has(f)) {
        const name = typeName(f.elementType) ?? typeName(f.type);
        if (name) rendered.set(name, (rendered.get(name) ?? 0) + 1);
      }
      if (f.child) stack.push(f.child);
      if (f.sibling) stack.push(f.sibling);
    }
    lastCurrent = seen;
  },
};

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

test("Back from the More level renders no row of the rail", async () => {
  const host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  const root = createRoot(host);
  const noop = () => {};
  await act(async () => root.render(
    <ConvexProvider client={offlineConvexClient()}>
      <TeamFeatureOverride.Provider value={{ chat: true }}>
        <MemoryRouter>
          <ModernSidebar
            isMobileOpen
            isNarrow={false}
            peek={false}
            pathname="/prompts"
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
  ));
  const levelOpen = () => !host.querySelector("[data-sidebar-drill]")!.hasAttribute("inert");

  await act(async () => (host.querySelector("[data-rail-more] button") as HTMLElement).click());
  expect(levelOpen()).toBe(true);

  counting = true;
  await act(async () => (host.querySelector('[data-sidebar-drill] button[title="Back to the menu"]') as HTMLElement).click());
  // Anything the press scheduled for later lands inside this wait too.
  await act(async () => { await new Promise((r) => setTimeout(r, 1000)); });
  counting = false;
  expect(levelOpen()).toBe(false);

  // The root rail and the More pane, drawn again: each row is a NavSection
  // (Chat's own row a ChatNavRow), under ModernNavView and MoreDrillList.
  const rails = ["ModernNavView", "MoreDrillList", "NavSection", "ChatNavRow"];
  expect(Object.fromEntries(rails.map((n) => [n, rendered.get(n) ?? 0]))).toEqual({ ModernNavView: 0, MoreDrillList: 0, NavSection: 0, ChatNavRow: 0 });
  await act(async () => root.unmount());
});

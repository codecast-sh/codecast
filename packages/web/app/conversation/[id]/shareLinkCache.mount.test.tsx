// ct-112274: a session link carrying a share token (`?share=`) must still open
// from the local cache for a signed-in viewer who already holds the session,
// instead of waiting on resolveConversation. Here the server never answers,
// so only the cached path can reach the inbox.
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event", "sessionStorage", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// The report: from SOURCE ("Day balancer popover changes"), a link to LINKED
// ("Sidebar classification audit") carrying ?share=.
const SOURCE = "jx75tq0d94y98e14gmdekf100d8m46kr";
const LINKED = "jx79znxgm0wvftsd7aesad1njn8kvavg";
let SESSION = SOURCE;
const ME = "user_me";
let search = "";
let replaced: string[] = [];
const router = { replace: (url: string) => { replaced.push(url); }, push: (url: string) => { replaced.push(url); } };

const nav = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...nav,
  useParams: () => ({ id: SESSION }),
  useSearchParams: () => new URLSearchParams(search),
  useRouter: () => router,
  usePathname: () => `/conversation/${SESSION}`,
}));
const platform = await import("@platform/auth/web");
mock.module("@platform/auth/web", () => ({ ...platform, useAuthGate: () => "children" }));
const nothrow = await import("../../../hooks/useQueryNoThrow");
// The server never answers resolveConversation.
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...nothrow, useQueryNoThrow: () => ({ data: undefined, error: undefined, retry: () => {} }) }));
const layout = await import("../../../components/DashboardLayout");
mock.module("../../../components/DashboardLayout", () => ({ ...layout, DashboardLayout: ({ children }: any) => <div>{children}</div> }));
const placeholder = await import("../../../components/ConversationPlaceholder");
mock.module("../../../components/ConversationPlaceholder", () => ({ ...placeholder, ConversationPlaceholder: () => <div data-testid="skeleton" /> }));

const { default: ConversationPage } = await import("./ConversationPageClient");
const { useInboxStore } = await import("../../../store/inboxStore");
const { getShareTokenScope } = await import("../../../lib/shareTokenScope");
const { messageLink } = await import("../../../lib/conversationFormat");

let root: Root;
const render = () => act(async () => { root.render(<ConversationPage />); });

beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  replaced = [];
  SESSION = SOURCE;
  useInboxStore.setState({
    currentUser: { _id: ME } as any,
    sessions: {
      ...useInboxStore.getState().sessions,
      [SOURCE]: { _id: SOURCE, user_id: ME, title: "Day balancer popover changes" } as any,
      [LINKED]: { _id: LINKED, user_id: ME, title: "Sidebar classification audit" } as any,
    },
  } as any);
});
afterEach(async () => { await act(async () => root.unmount()); });
afterAll(() => closeDomWindow(dom));

describe("a cached session opened from a link", () => {
  test("without a share token it goes straight to the inbox from the cache", async () => {
    search = "";
    await render();
    expect(replaced).toEqual([`/inbox?s=${SESSION}`]);
  });

  test("with a share token it still goes straight to the inbox from the cache (ct-112274)", async () => {
    search = "?share=tok_abc";
    await render();
    // On the base this holds the skeleton until the server answers, which here is never.
    expect(replaced).toEqual([`/inbox?s=${SESSION}`]);
  });

  test("the presented token stays with the session, so its copied links still carry it", async () => {
    SESSION = LINKED;
    search = "?share=tok_linked";
    await render();
    expect(getShareTokenScope(LINKED)).toBe("tok_linked");
    // Copy link (ConversationView.copyConversationLink) builds /share/<token> from this scope.
    expect(messageLink(LINKED, "msg1")).toContain(`/conversation/${LINKED}?share=tok_linked`);
  });

  test("following the link from SOURCE to LINKED twice in a row lands on LINKED both times", async () => {
    useInboxStore.getState().navigateToSession(SOURCE);
    expect(useInboxStore.getState().currentSessionId).toBe(SOURCE);
    for (const visit of [1, 2]) {
      SESSION = LINKED;
      search = "?share=tok_linked";
      replaced = [];
      await render();
      expect({ visit, replaced, current: useInboxStore.getState().currentSessionId }).toEqual({ visit, replaced: [`/inbox?s=${LINKED}`], current: LINKED });
      // Back on SOURCE before the second click, the way the person was.
      await act(async () => root.unmount());
      root = createRoot(document.getElementById("root")!);
      useInboxStore.getState().navigateToSession(SOURCE);
      expect(useInboxStore.getState().currentSessionId).toBe(SOURCE);
    }
  });
});

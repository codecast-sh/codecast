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

const SESSION = "jx75tq0d94y98e14gmdekf100d8m46kr";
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

let root: Root;
const render = () => act(async () => { root.render(<ConversationPage />); });

beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  replaced = [];
  useInboxStore.setState({
    currentUser: { _id: ME } as any,
    sessions: { ...useInboxStore.getState().sessions, [SESSION]: { _id: SESSION, user_id: ME, title: "Day balancer popover changes" } as any },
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
});

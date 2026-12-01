import { afterAll, describe, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { closeDomWindow } from "../../test-helpers/domGlobals";

/**
 * ct-104445: a signed-out visitor who opens an app address (/inbox) must land
 * on the sign-in form with a way back to the page they asked for, not on the
 * marketing home page. Replay rp-33952: nav /inbox, then nav / after the
 * settle, and the visitor never found Sign in.
 */

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
  url: "https://codecast.test/inbox?tab=all",
  pretendToBeVisual: true,
});
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event", "sessionStorage", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const navigations: string[] = [];
const router = { push: (u: string) => navigations.push(u), replace: (u: string) => navigations.push(u) };

const convex = await import("convex/react");
mock.module("convex/react", () => ({ ...convex, useConvexAuth: () => ({ isAuthenticated: false, isLoading: false }) }));
const nav = await import("next/navigation");
mock.module("next/navigation", () => ({ ...nav, useRouter: () => router }));
const localAuth = await import("../../lib/localAuth");
mock.module("../../lib/localAuth", () => ({ ...localAuth, useLocalAuth: () => false }));

const { AuthGuard } = await import("../AuthGuard");

afterAll(() => closeDomWindow(dom));

describe("AuthGuard — signed-out visitor on an app address", () => {
  test("is sent to the sign-in form with a return to the page they asked for", async () => {
    window.localStorage.clear();
    const root = createRoot(document.getElementById("root")!);
    await act(async () => root.render(<AuthGuard><h1>Inbox</h1></AuthGuard>));
    await act(async () => { await new Promise((r) => setTimeout(r, 1700)); });
    await act(async () => root.unmount());

    expect(navigations.length).toBeGreaterThan(0);
    const dest = new URL(navigations[navigations.length - 1], "https://codecast.test");
    expect(dest.pathname).toBe("/login");
    expect(dest.searchParams.get("return_to")).toBe("/inbox?tab=all");
  });
});

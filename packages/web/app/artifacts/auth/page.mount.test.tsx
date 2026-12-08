// /pages/auth, the published-page sign-in relay. Two callers: a page's own
// "Sign in" (sign in, then back with the page's unsent drafts) and the app's
// "open this page" links (go=1), which a signed-out reader of a copied link must
// get through to the page. Every path ends on the page or on a way to it.
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const ORIGIN = "https://codecast.test";
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: `${ORIGIN}/pages/auth`, pretendToBeVisual: true });
// jsdom cannot navigate, and its location cannot be stubbed: the relay reads
// the global `window`, so it gets one whose location records where it went.
let hash = "";
let wentTo: string | null = null;
const location = {
  origin: ORIGIN,
  get hash() { return hash; },
  replace: (url: string) => { wentTo = url; },
};
const win = new Proxy(dom.window as any, {
  get(t, k) {
    if (k === "location") return location;
    const v = Reflect.get(t, k);
    return typeof v === "function" && !/^[A-Z]/.test(String(k)) ? v.bind(t) : v;
  },
});
for (const key of ["document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let auth = { isAuthenticated: false, isLoading: false };
let search = "";
let mintAnswer: () => Promise<any> = async () => ({ token: "tok" });
let unlock: { m?: string } | null = null;
const pushed: string[] = [];
const convex = await import("convex/react");
mock.module("convex/react", () => ({
  ...convex,
  useConvexAuth: () => auth,
  useMutation: () => () => mintAnswer(),
  useConvex: () => ({ query: async () => unlock }),
}));
mock.module("next/navigation", () => ({
  useRouter: () => ({ push: (url: string) => pushed.push(url), replace: (url: string) => pushed.push(url) }),
  useSearchParams: () => new URLSearchParams(search),
}));
const { default: Relay } = await import("./page");

const back = "https://a.codecast.test/abc123?v=3";
async function arrive(query: string, fragment = "") {
  search = query;
  hash = fragment;
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<Relay />));
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const text = document.body.textContent ?? "";
  const link = document.querySelector("a")?.getAttribute("href") ?? null;
  await act(async () => root.unmount());
  return { text, link };
}
const q = (extra = "") => `slug=abc123&back=${encodeURIComponent(back)}${extra}`;
const drafts = `dr=${encodeURIComponent(JSON.stringify([{ text: "Keep this note", anchor: null }]))}`;

beforeEach(() => {
  auth = { isAuthenticated: false, isLoading: false };
  mintAnswer = async () => ({ token: "tok" });
  unlock = null;
  wentTo = null;
  pushed.length = 0;
});
afterAll(() => closeDomWindow(dom));

describe("published page sign-in relay", () => {
  test("an app link opened signed out goes straight to the page", async () => {
    await arrive(q("&go=1"));
    expect(wentTo).toBe(`${ORIGIN}/a/abc123?v=3`);
    expect(pushed).toEqual([]);
  });

  test("a page's Sign in, signed out, goes to login and keeps the drafts for the way back", async () => {
    await arrive(q(), `#${drafts}`);
    expect(wentTo).toBeNull();
    const login = new URL(pushed[0], ORIGIN);
    expect(login.pathname).toBe("/login");
    expect(login.searchParams.get("return_to")).toBe(`/pages/auth?${q()}#${drafts}`);
  });

  test("signed in, it lands on the page with the identity, the team key, the drafts and the link's keys", async () => {
    auth = { isAuthenticated: true, isLoading: false };
    unlock = { m: "member-key" };
    // A planted identity in the relay's fragment never wins over the one it mints.
    await arrive(q(), `#o=owner-key&i=planted&${drafts}`);
    const page = new URL(wentTo!);
    expect(page.origin + page.pathname).toBe(`${ORIGIN}/a/abc123`);
    expect(page.searchParams.get("v")).toBe("3");
    expect(page.searchParams.get("m")).toBe("member-key");
    const frag = new URLSearchParams(page.hash.slice(1));
    expect(frag.get("i")).toBe("tok");
    expect(frag.get("o")).toBe("owner-key");
    expect(JSON.parse(frag.get("dr")!)).toEqual([{ text: "Keep this note", anchor: null }]);
  });

  test("an app link opened signed out keeps the link's fragment", async () => {
    await arrive(q("&go=1"), "#o=owner-key");
    expect(wentTo).toBe(`${ORIGIN}/a/abc123?v=3#o=owner-key`);
  });

  test("an app link whose sign-in fails opens the page anyway", async () => {
    auth = { isAuthenticated: true, isLoading: false };
    mintAnswer = async () => ({ error: "Your account is not in Clinic." });
    await arrive(q("&go=1"));
    expect(wentTo).toBe(`${ORIGIN}/a/abc123?v=3`);
  });

  test("a failed Sign in says why and links to the page", async () => {
    auth = { isAuthenticated: true, isLoading: false };
    mintAnswer = async () => { throw new Error("offline"); };
    const { text, link } = await arrive(q());
    expect(wentTo).toBeNull();
    expect(text).toContain("Could not sign you in to this page.");
    expect(link).toBe(`${ORIGIN}/a/abc123?v=3`);
  });
});

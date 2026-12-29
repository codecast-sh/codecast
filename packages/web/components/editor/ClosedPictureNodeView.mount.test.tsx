import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { ConvexProvider } from "convex/react";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { replaceGlobals } from "../../test-helpers/globals";

// A closed picture in the real doc editor. Sign-ins are renewed every hour, so
// a doc left open asks with the one that holds when the picture is reached.

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://codecast.sh/docs/abc", pretendToBeVisual: true });
let near: Array<() => void> = [];
class Observer {
  constructor(cb: (hits: Array<{ isIntersecting: boolean }>) => void) { near.push(() => cb([{ isIntersecting: true }])); }
  observe() {}
  disconnect() {}
}
let status = 200;
let asked: Array<string | null> = [];
const w = dom.window as any;
const restoreGlobals = replaceGlobals({
  window: w, document: w.document, navigator: w.navigator, HTMLElement: w.HTMLElement, Element: w.Element, Node: w.Node,
  MutationObserver: w.MutationObserver, getComputedStyle: w.getComputedStyle, DOMParser: w.DOMParser, innerHeight: 800,
  requestAnimationFrame: w.requestAnimationFrame, cancelAnimationFrame: w.cancelAnimationFrame,
  IntersectionObserver: Observer, IS_REACT_ACT_ENVIRONMENT: true,
  fetch: async (url: string, init: RequestInit) => {
    if (url.endsWith("/api/query")) return Response.json({ status: "success", value: "unset" }); // no picture worker here
    asked.push(new Headers(init.headers).get("authorization"));
    return new Response("png", { status });
  },
});
const { createObjectURL, revokeObjectURL } = URL;
URL.createObjectURL = () => "blob:made";
URL.revokeObjectURL = () => {};

let jwt: string | null = null;
const signIn = (n: number) => { jwt = `h.${btoa(JSON.stringify({ sub: "ada|s", n }))}.s`; return `Bearer ${jwt}`; };
const realAuth = await import("@convex-dev/auth/react");
mock.module("@convex-dev/auth/react", () => ({ ...realAuth, useAuthToken: () => jwt }));

const { createRoot } = await import("react-dom/client");
const { Editor, EditorContent } = await import("@tiptap/react");
const { createBaseExtensions } = await import("./editorExtensions");

afterAll(() => {
  Object.assign(URL, { createObjectURL, revokeObjectURL });
  closeDomWindow(dom);
  restoreGlobals();
});

const settle = () => new Promise((r) => setTimeout(r, 20));
const scrollTo = () => act(async () => { for (const tell of near.splice(0)) tell(); await settle(); });

async function open(content: string) {
  near = []; asked = [];
  const host = document.body.appendChild(document.createElement("div"));
  const editor = new Editor({ extensions: createBaseExtensions({} as any), content });
  const root = createRoot(host);
  await act(async () => { root.render(<ConvexProvider client={{ url: "https://server.test" } as any}><EditorContent editor={editor} /></ConvexProvider>); await settle(); });
  return { host, editor, close: () => act(async () => { root.unmount(); editor.destroy(); host.remove(); }) };
}
const address = (n: string) => `https://codecast.sh/i/${n.repeat(32)}`;

test("a picture reached after the sign-in was renewed is asked for with the new one", async () => {
  signIn(1);
  const doc = await open(`<p>Words</p><img src="${address("a")}" alt="A chart"><img src="https://x.test/open.png">`);
  expect(asked).toEqual([]);
  const renewed = signIn(2);
  await scrollTo();
  expect(asked).toEqual([renewed]);
  expect([...doc.host.querySelectorAll("img")].map((i) => i.getAttribute("src")).filter(Boolean)).toEqual(["blob:made", "https://x.test/open.png"]);
  for (const img of ["blob:made", "https://x.test/open.png"]) expect(doc.host.querySelector(`img[src='${img}']`)!.className).toBe("editor-image");
  // The doc keeps the address, never the copy.
  expect(doc.editor.getHTML()).toContain(address("a"));
  expect(doc.editor.getHTML()).not.toContain("blob:");
  await doc.close();
}, 60_000);

test("its box can try again after a failure, and sign in when signed out", async () => {
  signIn(1);
  status = 502;
  const doc = await open(`<img src="${address("b")}">`);
  await scrollTo();
  expect(doc.host.textContent).toContain("could not be loaded");
  status = 200;
  await act(async () => { doc.host.querySelector<HTMLButtonElement>("[data-closed-picture] button")!.click(); await settle(); });
  expect(doc.host.querySelector("img[src='blob:made']")).not.toBeNull();
  await doc.close();

  jwt = null;
  const out = await open(`<img src="${address("c")}">`);
  expect(out.host.querySelector("[data-closed-picture] a")!.getAttribute("href")).toBe("/login?return_to=" + encodeURIComponent("/docs/abc"));
  await out.close();
}, 60_000);

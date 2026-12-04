import type { Root } from "react-dom/client";
import { afterAll, afterEach, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// ct-105679: a screenshot in a conversation opens only in a full-screen
// lightbox that covers the composer, so a person writing feedback on it has
// to close it to type and reopen it to check the next point. A published page
// opened the same way offers "Keep beside the conversation"; an image must
// offer a way to stay open beside the conversation too.

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  localStorage: dom.window.localStorage,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { ImageGalleryProvider, GalleryMessageScope } = await import("../ImageGallery");
const { CollapsibleImage } = await import("../tools/MarkdownImages");
const { AUTH_JWT_STORAGE_KEY } = await import("../../lib/localAuth");

(dom.window.HTMLElement.prototype as any).scrollIntoView = () => {};
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

let root: Root | null = null;
let container: HTMLElement | null = null;
afterEach(async () => {
  if (root) await act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
});

test("a screenshot opened from a conversation can be kept open beside the conversation", async () => {
  // Signed in, on a window wide enough to open things beside the conversation:
  // everything a published page needs to offer the same control.
  dom.window.localStorage.setItem(AUTH_JWT_STORAGE_KEY, "header.payload.sig");
  Object.defineProperty(dom.window, "innerWidth", { value: 1600, configurable: true });

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const src = "data:image/png;base64,iVBORw0KGgo=";
  await act(() => root!.render(
    <ImageGalleryProvider conversationId="conv1" onJumpToMessage={() => {}}>
      <GalleryMessageScope messageId="msg1">
        <CollapsibleImage src={src} alt="First pass of the calls page" trusted />
      </GalleryMessageScope>
    </ImageGalleryProvider>,
  ));

  const frame = container.querySelector("img")!.parentElement!.parentElement as HTMLElement;
  await act(() => { frame.click(); });

  const viewer = document.body.querySelector('[role="dialog"]');
  expect(viewer).not.toBeNull();
  const controls = Array.from(viewer!.querySelectorAll("button, a, [role=button]"));
  const beside = controls.find((el) => /beside/i.test(`${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""}`));
  expect(beside, "the open image offers no way to keep it beside the conversation, so it covers the composer").toBeDefined();
});

test("on a window too narrow for a second pane, the open image offers no beside control", async () => {
  Object.defineProperty(dom.window, "innerWidth", { value: 600, configurable: true });

  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const src = "data:image/png;base64,iVBORw0KGgo=";
  await act(() => root!.render(
    <ImageGalleryProvider conversationId="conv2" onJumpToMessage={() => {}}>
      <GalleryMessageScope messageId="msg1">
        <CollapsibleImage src={src} alt="First pass of the calls page" trusted />
      </GalleryMessageScope>
    </ImageGalleryProvider>,
  ));

  const frame = container.querySelector("img")!.parentElement!.parentElement as HTMLElement;
  await act(() => { frame.click(); });

  const viewer = document.body.querySelector('[role="dialog"]');
  expect(viewer).not.toBeNull();
  const controls = Array.from(viewer!.querySelectorAll("button, a, [role=button]"));
  expect(controls.some((el) => /beside/i.test(`${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""}`))).toBe(false);
});

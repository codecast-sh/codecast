import type { Root } from "react-dom/client";
import { afterAll, afterEach, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// ct-102197: comparing screenshots against the message text that describes
// each one meant opening and closing the gallery over and over, because the
// "Keep beside the conversation" action was offered only for published pages,
// never for a picture, and the gallery never showed the picture's message.
// With every other gate open (a conversation, a stored auth token, room beside
// it), a picture from a known message must offer the dock action and show the
// text of the message it came from.

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://codecast.test/inbox" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  localStorage: dom.window.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { ImageGalleryProvider, GalleryMessageScope, useImageGallery, useGalleryMessageId } = await import("../ImageGallery");
const { useWatchEffect } = await import("../../hooks/useWatchEffect");
const { useInboxStore } = await import("../../store/inboxStore");
const { AUTH_JWT_STORAGE_KEY, hasStoredAuthToken } = await import("../../lib/localAuth");
const { canOpenBeside } = await import("../../lib/stage");

(dom.window.HTMLElement.prototype as any).scrollIntoView = () => {};
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

function Registered({ src }: { src: string }) {
  const gallery = useImageGallery();
  const messageId = useGalleryMessageId();
  useWatchEffect(() => { gallery?.register({ src, href: `https://files.example/${src}.png`, messageId }); }, [gallery, src, messageId]);
  return <button data-src={src} onClick={() => gallery?.open(src)} />;
}

let root: Root | null = null;
let container: HTMLElement | null = null;
afterEach(async () => {
  if (root) await act(() => root!.unmount());
  container?.remove();
  root = null; container = null;
});

const lightbox = () => document.body.querySelector('[role="dialog"][aria-label="Gallery"]') as HTMLElement | null;
const dockButton = () => lightbox()?.querySelector('button[aria-label="Keep beside the conversation"]') ?? null;

const OPTION_A = "Option A keeps the sidebar and moves filters into a popover.";
const OPTION_B = "Option B drops the sidebar for a top bar of filter chips.";

async function mountPrototypes() {
  dom.window.localStorage.setItem(AUTH_JWT_STORAGE_KEY, "jwt");
  useInboxStore.setState({
    messages: {
      conv1: [
        { _id: "msgA", role: "assistant", content: OPTION_A, timestamp: 1 },
        { _id: "msgB", role: "assistant", content: OPTION_B, timestamp: 2 },
      ],
    },
  } as any);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(() => root!.render(
    <ImageGalleryProvider conversationId="conv1" quotable>
      <GalleryMessageScope messageId="msgA"><Registered src="proto-a" /></GalleryMessageScope>
      <GalleryMessageScope messageId="msgB"><Registered src="proto-b" /></GalleryMessageScope>
    </ImageGalleryProvider>,
  ));
  await act(() => { (container!.querySelector('[data-src="proto-a"]') as HTMLElement).click(); });
  // The other gates are open, so only the item kind can hide the action.
  expect(hasStoredAuthToken()).toBe(true);
  expect(canOpenBeside()).toBe(true);
  expect(lightbox()).not.toBeNull();
}

test("an open picture offers to stay open beside the conversation", async () => {
  await mountPrototypes();
  expect(dockButton()).not.toBeNull();
});

test("an open picture shows the text of the message it came from, and follows paging", async () => {
  await mountPrototypes();
  expect(lightbox()!.textContent).toContain(OPTION_A);
  await act(() => { document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
  expect(lightbox()!.textContent).toContain(OPTION_B);
  expect(lightbox()!.textContent).not.toContain(OPTION_A);
});

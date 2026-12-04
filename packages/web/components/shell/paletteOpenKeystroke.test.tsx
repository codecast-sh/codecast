// ct-105490: a key typed right after ⌘K must not land in the composer.
//
// The palette's code is lazy (PaletteHost in ShellHosts.tsx) and only warms
// 4s after boot, so a ⌘K at page load sets `palette.open` while the chunk is
// still downloading. Until it mounts and its input autofocuses, the composer
// keeps focus, and the next character the person types (the start of their
// palette query) goes into the message draft. Replay rp-35136: at 0:04.3 one
// char into "Send a message...", at 0:04.4 one into "Action or jump to...".
//
// The test holds the palette chunk pending, focuses a composer textarea, opens
// the palette, and types one key the way a browser does: keydown on the focused
// element, then (unless a handler prevented it) the character goes into that
// element. The composer's draft must stay empty.
// Run: bun test components/shell/paletteOpenKeystroke.test.tsx
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><textarea placeholder='Send a message...'></textarea><div id='root'></div></body></html>", {
  url: "https://local.codecast.sh/inbox",
  pretendToBeVisual: true,
});
const DOM_GLOBAL = /^(window|document|navigator|getComputedStyle|requestAnimationFrame|cancelAnimationFrame|localStorage|Node|NodeFilter|Element|Text|Range|Selection|Document\w*|MutationObserver|DOMRect\w*|HTML\w*Element|SVG\w*Element|\w*Event)$/;
for (const key of Object.getOwnPropertyNames(dom.window)) {
  if (DOM_GLOBAL.test(key)) Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

afterAll(() => closeDomWindow(dom));

const React = await import("react");

// The palette chunk, held pending until the test releases it: the download a
// first ⌘K at page load waits on.
let releasePalette!: () => void;
const paletteLoaded = new Promise<void>((resolve) => { releasePalette = resolve; });
function StubPalette() {
  return React.createElement("input", { placeholder: "Action or jump to...", autoFocus: true });
}

const realLazy = { ...(await import("../../lib/lazyNamed")) };
mock.module("../../lib/lazyNamed", () => ({
  ...realLazy,
  lazyNamed: (load: any, name: string) =>
    name === "CommandPalette"
      ? React.lazy(() => paletteLoaded.then(() => ({ default: StubPalette })))
      : realLazy.lazyNamed(load, name as any),
}));

// One key the way a browser delivers it: keydown to the focused element, and
// the character inserted there unless something prevented the default.
function typeKey(ch: string) {
  const target = (document.activeElement ?? document.body) as HTMLElement;
  const down = new dom.window.KeyboardEvent("keydown", { key: ch, bubbles: true, cancelable: true });
  const allowed = target.dispatchEvent(down);
  if (allowed && (target instanceof dom.window.HTMLTextAreaElement || target instanceof dom.window.HTMLInputElement)) {
    // The prototype's setter, as a browser's own insertion does, so React's
    // value tracker sees a change and fires onChange.
    const proto = Object.getPrototypeOf(target);
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(target, (target as HTMLInputElement).value + ch);
    target.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  }
}

test("a key typed while the palette's code is still loading stays out of the composer", async () => {
  const { createRoot } = await import("react-dom/client");
  const { act } = React;
  const { PaletteHost } = await import("./ShellHosts");
  const { useInboxStore } = await import("../../store/inboxStore");

  const composer = document.querySelector("textarea") as HTMLTextAreaElement;
  const root = createRoot(document.getElementById("root")!);
  await act(async () => { root.render(React.createElement(PaletteHost)); });

  composer.focus();
  expect(document.activeElement).toBe(composer);

  // ⌘K at page load: the palette is open, its chunk has not arrived.
  await act(async () => { useInboxStore.getState().openPalette(); });
  expect(useInboxStore.getState().palette.open).toBe(true);

  // The person starts their palette query.
  await act(async () => { typeKey("s"); });
  expect(composer.value).toBe("");
  // ...and is kept for the palette, which opens with it as its query.
  expect(useInboxStore.getState().palette.initialQuery).toBe("s");

  await act(async () => { releasePalette(); await paletteLoaded; });
  await act(async () => { root.unmount(); });
});

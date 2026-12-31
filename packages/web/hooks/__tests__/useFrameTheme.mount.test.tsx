import { afterAll, expect, test } from "bun:test";
import { act, useRef } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
let reads = 0;
const frames = new Map<number, () => void>();
let nextFrame = 0;
const restore = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  getComputedStyle: () => { reads++; return { getPropertyValue: (name: string) => document.documentElement.style.getPropertyValue(name) || "#ffffff" }; },
  requestAnimationFrame: (cb: () => void) => { const id = ++nextFrame; frames.set(id, cb); return id; },
  cancelAnimationFrame: (id: number) => frames.delete(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { useFrameTheme } = await import("../useFrameTheme");
function Frame({ mounted }: { mounted: boolean }) {
  const ref = useRef<HTMLIFrameElement | null>(null);
  const { onLoad } = useFrameTheme(ref);
  return mounted ? <iframe ref={ref} onLoad={onLoad} /> : null;
}
const flush = () => act(async () => {
  const pending = [...frames.values()]; frames.clear();
  pending.forEach(cb => cb());
});
afterAll(() => { closeDomWindow(dom); restore(); });

test("absent frames do not read layout, and mounting still sends theme tokens", async () => {
  const host = document.createElement("div"); document.body.appendChild(host);
  const root = createRoot(host);
  try {
    reads = 0;
    await act(async () => root.render(<Frame mounted={false} />));
    await flush();
    expect(reads).toBe(0);
    await act(async () => root.render(<Frame mounted />));
    const frame = host.querySelector("iframe")!;
    const messages: any[] = [];
    frame.contentWindow!.postMessage = (message: any) => { messages.push(message); };
    await act(async () => frame.dispatchEvent(new dom.window.Event("load")));
    expect(reads).toBeGreaterThan(0);
    expect(messages.at(-1)?.tokens["sol-bg"]).toBe("#ffffff");
    const before = messages.length;
    await act(async () => document.documentElement.classList.add("dark"));
    await flush();
    expect(messages.length).toBeGreaterThan(before);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

test("frames share palette reads and invalidate when root classes or variables change", async () => {
  const host = document.createElement("div"); document.body.appendChild(host);
  const root = createRoot(host);
  try {
    document.documentElement.className = "light";
    await act(async () => root.render(<><Frame mounted /><Frame mounted /></>));
    await flush();
    reads = 0;
    const [first, second] = [...host.querySelectorAll("iframe")];
    const messages: any[] = [];
    for (const frame of [first, second]) frame.contentWindow!.postMessage = (message: any) => { messages.push(message); };
    await act(async () => {
      first.dispatchEvent(new dom.window.Event("load"));
      second.dispatchEvent(new dom.window.Event("load"));
    });
    expect(reads).toBe(0);
    await act(async () => document.documentElement.classList.add("modern-style"));
    await flush();
    expect(reads).toBe(1);
    await act(async () => document.documentElement.style.setProperty("--sol-bg", "#000000"));
    await flush();
    expect(reads).toBe(2);
    expect(messages.at(-1)?.tokens["sol-bg"]).toBe("#000000");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

// ct-106483: a message the daemon stopped delivering. The row must say why it
// failed in plain view, let the person edit the message before it goes again
// (into the composer draft, nothing sent), and never resend a message that may
// already have run in one bare press. A message that never reached the agent
// still goes again in one press, and a trigger keeps its one-press Run again.
// Run: bun test components/conversation/__tests__/deliveryFailedBlock.mount.test.tsx
import { replaceGlobals } from "../../../test-helpers/globals";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/inbox", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  // The confirm is a Radix dialog: its focus and dismiss events must be jsdom's own.
  DocumentFragment: dom.window.DocumentFragment,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  NodeFilter: dom.window.NodeFilter,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const act: <T>(cb: () => T) => T = (React as any).act;
const { ThemeContext } = await import("../../ThemeProvider");
const { offlineConvexClient } = await import("../../../test-helpers/offlineConvex");
const { useInboxStore } = await import("../../../store/inboxStore");
const { SystemBlock } = await import("../blocks/systemBlocks");
const { DELIVERY_FAILED_SUBTYPE, formatDeliveryFailedNotice, parseDeliveryFailedNotice } = await import("@codecast/shared/contracts/deliveryFailed");

const client = offlineConvexClient();
const CONV = "deliveryfailconv".padEnd(32, "0");
const MESSAGE = "! curl -fsSL https://get.docker.com | sudo sh\nthen tell me the version";
type Style = "classic" | "modern";

let sends: string[] = [];
let mounted: Array<() => void> = [];

function mount(submitted: boolean, style: Style) {
  sends = [];
  const real = useInboxStore.getState();
  useInboxStore.setState({
    drafts: {},
    addOptimisticMessage: (_c: string, content: string) => { sends.push(content); return "client-1"; },
    sendMessage: (_c: string, content: string) => { sends.push(content); },
    setDraft: real.setDraft,
  } as any);
  const content = formatDeliveryFailedNotice({ writes: 3, submitted, message: MESSAGE });
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(
    <ConvexProvider client={client}>
      <MemoryRouter>
        <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: style, setVisualStyle: () => {} }}>
          <SystemBlock subtype={DELIVERY_FAILED_SUBTYPE} content={content} conversationId={CONV as any} timestamp={Date.now()} />
        </ThemeContext.Provider>
      </MemoryRouter>
    </ConvexProvider>,
  ));
  mounted.push(() => { act(() => root.unmount()); host.remove(); });
  return host;
}

afterEach(() => { mounted.forEach((u) => u()); mounted = []; });

const buttons = (host: Element) => Array.from(host.querySelectorAll("button")) as HTMLButtonElement[];
const button = (host: Element, label: RegExp) => buttons(host).find((b) => label.test(b.textContent?.trim() ?? ""));
const click = (el: Element) => act(() => { (el as HTMLElement).dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
/** Visible text only: a `title` tooltip is not something the person sees on the row. */
const visible = (host: Element) => host.textContent ?? "";

for (const style of ["modern", "classic"] as Style[]) {
  describe(`a failed delivery row (${style})`, () => {
    test("says in visible text whether the message may have run", () => {
      expect(visible(mount(true, style))).toMatch(/may have run/i);
      expect(visible(mount(false, style))).toMatch(/never reached the agent/i);
    });

    test("offers Edit, which puts the whole message into the composer draft and sends nothing", () => {
      const host = mount(true, style);
      const edit = button(host, /^edit/i);
      expect(edit, `no Edit action on the row; buttons: ${buttons(host).map((b) => b.textContent).join(", ")}`).toBeDefined();
      click(edit!);
      expect(useInboxStore.getState().drafts[CONV]?.draft_message).toBe(MESSAGE);
      expect(sends).toEqual([]);
    });

    test("a message that may have run is not resent by one press of Send again", () => {
      const host = mount(true, style);
      const send = button(host, /send again/i);
      expect(send).toBeDefined();
      click(send!);
      expect(sends, "Send again resent a may-have-run message with no confirm step").toEqual([]);
      // The review names the risk; its own confirm sends the message once.
      const review = document.querySelector("[role=dialog]")!;
      expect(review?.textContent).toMatch(/runs a second time/i);
      click(button(review, /^send again/i)!);
      expect(sends).toEqual([MESSAGE, MESSAGE]);
    });

    test("a message that never reached the agent still goes again in one press", () => {
      const host = mount(false, style);
      click(button(host, /send again/i)!);
      expect(sends).toContain(MESSAGE);
    });
  });
}

describe("the delivery_failed contract", () => {
  test("carries the terminal screen captured when delivery stopped, beside the whole message", () => {
    const screen = "$ curl -fsSL https://get.docker.com | sudo sh\n[sudo] password for jason: ";
    const content = (formatDeliveryFailedNotice as (n: Record<string, unknown>) => string)({ writes: 3, submitted: true, message: MESSAGE, screen });
    const parsed = parseDeliveryFailedNotice(content)!;
    expect(parsed.message).toBe(MESSAGE);
    expect(Object.values(parsed)).toContain(screen);
  });
});

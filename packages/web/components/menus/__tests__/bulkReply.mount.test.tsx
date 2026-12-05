// ct-106112: a sidebar multi-selection can send one message to every selected
// session. Without it, approving several waiting agents means opening each one
// and pasting the same reply by hand.
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "https://app.test/inbox", pretendToBeVisual: true });
const w = dom.window as any;
const restoreGlobals = replaceGlobals({
  window: w, document: w.document, navigator: w.navigator, localStorage: w.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
  HTMLElement: w.HTMLElement, HTMLButtonElement: w.HTMLButtonElement, Element: w.Element, Node: w.Node, MutationObserver: w.MutationObserver,
  getComputedStyle: w.getComputedStyle.bind(w), DocumentFragment: w.DocumentFragment, KeyboardEvent: w.KeyboardEvent, Event: w.Event,
  CustomEvent: w.CustomEvent, MouseEvent: w.MouseEvent, PointerEvent: w.MouseEvent, FocusEvent: w.FocusEvent, NodeFilter: w.NodeFilter,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: (f: any) => setTimeout(f, 0), cancelAnimationFrame: clearTimeout,
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
  useAction: () => async () => undefined,
  useConvex: () => ({ query: async () => null, mutation: async () => null }),
}));

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../../store/inboxStore");
const { BulkSessionMenuItems } = await import("../../BulkMoveSessions");
const { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } = await import("../../ui/dropdown-menu");
type InboxSession = import("../../../store/inboxStore").InboxSession;

const NOW = Date.now();
const row = (id: string) =>
  ({ _id: id, session_id: `s-${id}`, title: `Row ${id}`, user_id: "me", owned_by_me: true, message_count: 4, agent_status: "idle", is_idle: true, updated_at: NOW - 60_000 }) as unknown as InboxSession;

let root: any;
const tick = () => React.act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const menuItems = () => [...w.document.querySelectorAll('[role="menuitem"]')].map((el: any) => (el.textContent ?? "").trim());

beforeEach(() => {
  useInboxStore.setState({ sessions: {}, conversations: {}, agentTasks: {}, buckets: {}, bucketAssignments: {}, currentUser: { _id: "me" } } as any);
  root = createRoot(w.document.getElementById("root"));
});
afterEach(async () => { await React.act(async () => root.unmount()); await tick(); w.document.body.innerHTML = '<div id="root"></div>'; });

describe("the selection menu (BulkSessionMenuItems)", () => {
  test("offers one reply to every selected session", async () => {
    await React.act(async () => root.render(
      <DropdownMenu open>
        <DropdownMenuTrigger asChild><button type="button">open</button></DropdownMenuTrigger>
        <DropdownMenuContent>
          <BulkSessionMenuItems sessions={[row("a"), row("b"), row("c")]} onKill={() => {}} onClear={() => {}} />
        </DropdownMenuContent>
      </DropdownMenu>,
    ));
    const items = menuItems();
    // Sanity: the menu mounted with its existing verbs.
    expect(items.some((t) => t.startsWith("Mark 3 done"))).toBe(true);
    // The miss: nothing sends a message to the selection.
    const reply = items.find((t) => /\b(reply|send|message)\b/i.test(t));
    expect(reply, `no reply/send item among: ${JSON.stringify(items)}`).toBeDefined();
  });
});

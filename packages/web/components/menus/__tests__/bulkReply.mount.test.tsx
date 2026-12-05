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
  HTMLElement: w.HTMLElement, HTMLButtonElement: w.HTMLButtonElement, HTMLInputElement: w.HTMLInputElement, HTMLTextAreaElement: w.HTMLTextAreaElement, Element: w.Element, Node: w.Node, MutationObserver: w.MutationObserver,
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

  test("sends the typed reply into every selected session, once each", async () => {
    const ids = ["mh73xedd7ep2nmr082mqnxts2x86kzfy", "jx75sqw53801qvexsvem39mbhh88c8wt"];
    const sent: [string, string, string | undefined][] = [];
    useInboxStore.setState({
      addOptimisticMessage: (convId: string) => `client-${convId}`,
      sendMessage: (convId: string, content: string, _img?: string[], clientId?: string) => { sent.push([convId, content, clientId]); },
    } as any);
    let cleared = 0;
    await React.act(async () => root.render(
      <DropdownMenu open>
        <DropdownMenuTrigger asChild><button type="button">open</button></DropdownMenuTrigger>
        <DropdownMenuContent>
          <BulkSessionMenuItems sessions={ids.map(row)} onClear={() => { cleared++; }} />
        </DropdownMenuContent>
      </DropdownMenu>,
    ));
    const item = w.document.querySelector("[data-bulk-reply]") as HTMLElement;
    expect(item.textContent).toContain("Reply to 2 sessions");
    await React.act(async () => { item.click(); });
    await tick();
    const box = w.document.querySelector("[data-bulk-reply-text]") as HTMLTextAreaElement;
    expect(box).not.toBeNull();
    const send = w.document.querySelector("[data-bulk-reply-send]") as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    const setValue = Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value")!.set!;
    await React.act(async () => { setValue.call(box, "merge when complete, GO"); box.dispatchEvent(new w.Event("input", { bubbles: true })); });
    await React.act(async () => { send.click(); });
    expect(sent).toEqual(ids.map((id) => [id, "merge when complete, GO", `client-${id}`]));
    expect(cleared).toBe(1);
    expect(w.document.querySelector("[data-bulk-reply-text]")).toBeNull();
  });
});

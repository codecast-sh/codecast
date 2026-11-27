// The session menu's Defer shows the defer-and-advance key (session.deferAdvance,
// ⇧⌫), so pressing the item must do what the key does: defer the row AND move
// the selection to the next row (ct-102773). Today it only stamps the row and
// leaves the person on the conversation they just deferred.
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "https://app.test/conversation/a", pretendToBeVisual: true });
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
const { SessionMenuItems } = await import("../ObjectContextMenus");
const { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } = await import("../../ui/dropdown-menu");
type InboxSession = import("../../../store/inboxStore").InboxSession;

const NOW = Date.now();
const row = (id: string) =>
  ({ _id: id, session_id: `s-${id}`, title: `Row ${id}`, user_id: "me", owned_by_me: true, message_count: 4, agent_status: "idle", is_idle: true, updated_at: NOW - 60_000 }) as unknown as InboxSession;

let root: any;
let calls: string[];
const press = (el: Element) => React.act(async () => { (el as HTMLElement).click(); });
const tick = () => React.act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const itemNamed = (text: string) => [...w.document.querySelectorAll('[role="menuitem"]')].find((el: any) => el.textContent?.trim().startsWith(text)) as HTMLElement | undefined;

beforeEach(() => {
  calls = [];
  const a = row("a"), b = row("b");
  useInboxStore.setState({
    sessions: { a, b }, conversations: {}, agentTasks: {}, buckets: {}, bucketAssignments: {}, currentUser: { _id: "me" },
    // Needs you, in on-screen order: the person is on "a", "b" is next.
    sidePanelSessionId: "a",
    visualOrder: () => [a, b],
    deferSession: (id: string) => { calls.push(`defer ${id}`); },
    setCurrentSession: (id: string) => { calls.push(`select ${id}`); },
    selectPanelSession: (id: string) => { calls.push(`select ${id}`); },
  } as any);
  root = createRoot(w.document.getElementById("root"));
});
afterEach(async () => { await React.act(async () => root.unmount()); await tick(); w.document.body.innerHTML = '<div id="root"></div>'; });

describe("the session menu's Defer", () => {
  test("defers the row and advances to the next one, as its ⇧⌫ shortcut does", async () => {
    await React.act(async () => root.render(
      <DropdownMenu open>
        <DropdownMenuTrigger asChild><button type="button">open</button></DropdownMenuTrigger>
        <DropdownMenuContent>
          <SessionMenuItems session={useInboxStore.getState().sessions.a!} />
        </DropdownMenuContent>
      </DropdownMenu>,
    ));
    const item = itemNamed("Defer");
    expect(item).toBeDefined();
    await press(item!);
    expect(calls).toContain("defer a");
    expect(calls).toContain("select b");
  });

  test("on a row other than the one being viewed, defers it and leaves the view alone, as the chord does", async () => {
    await React.act(async () => root.render(
      <DropdownMenu open>
        <DropdownMenuTrigger asChild><button type="button">open</button></DropdownMenuTrigger>
        <DropdownMenuContent>
          <SessionMenuItems session={useInboxStore.getState().sessions.b!} />
        </DropdownMenuContent>
      </DropdownMenu>,
    ));
    await press(itemNamed("Defer")!);
    expect(calls).toEqual(["defer b"]);
  });

  test("the sidebar does not hand the menu the bare, non-advancing deferSession", () => {
    const src = readFileSync(join(import.meta.dir, "../../GlobalSessionPanel.tsx"), "utf8");
    const bareDefer = (src.match(/onDefer=\{s\.deferSession\}/g) ?? []).length;
    expect(bareDefer).toBe(0);
  });
});

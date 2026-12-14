// ct-110975: starting the same request over in a fresh session took six manual
// steps (copy the prompt, Kill session, confirm, new session, paste, send).
// The session menu offers one action for it, which asks before it kills
// anything.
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
const { SessionMenuItems } = await import("../ObjectContextMenus");
const { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } = await import("../../ui/dropdown-menu");
type InboxSession = import("../../../store/inboxStore").InboxSession;

const NOW = Date.now();
const PROMPT = "i need to see high fidelity designs of what it will look like on real feed items in prod";
const row = (id: string, extra: Record<string, unknown> = {}) =>
  ({ _id: id, session_id: `s-${id}`, title: PROMPT, first_message: PROMPT, user_id: "me", owned_by_me: true, message_count: 4, agent_status: "idle", is_idle: true, updated_at: NOW - 60_000, project_path: "/repo", agent_type: "claude_code", ...extra }) as unknown as InboxSession;

let root: any;
let calls: string[];
const press = (el: Element) => React.act(async () => { (el as HTMLElement).click(); });
const tick = () => React.act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const items = () => [...w.document.querySelectorAll('[role="menuitem"]')] as HTMLElement[];
const startOverItem = () => items().find((el) => /start (it )?over|restart|re-?run|run again/i.test(el.textContent ?? ""));

beforeEach(() => {
  calls = [];
  useInboxStore.setState({ sessions: {}, conversations: {}, agentTasks: {}, buckets: {}, bucketAssignments: {}, currentUser: { _id: "me" } } as any);
  root = createRoot(w.document.getElementById("root"));
});
afterEach(async () => { await React.act(async () => root.unmount()); await tick(); w.document.body.innerHTML = '<div id="root"></div>'; });

describe("starting a request over in a fresh session", () => {
  test("the session menu offers one action for it, and it kills nothing without a confirm", async () => {
    const session = row("a");
    useInboxStore.setState({ sessions: { a: session } } as any);
    await React.act(async () => root.render(
      <DropdownMenu open>
        <DropdownMenuTrigger asChild><button type="button">open</button></DropdownMenuTrigger>
        <DropdownMenuContent>
          <SessionMenuItems session={session} onClose={() => calls.push("close")} onKill={() => calls.push("kill")} />
        </DropdownMenuContent>
      </DropdownMenu>,
    ));
    const item = startOverItem();
    expect(item, `no start-over action among: ${items().map((el) => el.textContent?.trim()).join(" | ")}`).toBeDefined();
    await press(item!);
    expect(calls).not.toContain("kill");
  });
});

// ct-112381: a sidebar row the person thinks sits in the wrong section can be
// reported from its own menu. Today the session menu offers only Copy ID, so a
// report means copying the id, opening the sorting rule's conversation and
// retyping the id, the section and the reason, facts the app already holds.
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
const { buildWrongSectionReport, placedBucketOf, sectionName } = await import("../../../lib/wrongSectionReport");
type InboxSession = import("../../../store/inboxStore").InboxSession;
const { addOptimisticMessage, sendMessage, openPalette } = useInboxStore.getState();

const NOW = Date.now();
const row = (id: string, extra: Record<string, unknown> = {}) =>
  ({ _id: id, session_id: `s-${id}`, title: `Row ${id}`, user_id: "me", owned_by_me: true, message_count: 4, agent_status: "idle", is_idle: true, updated_at: NOW - 60_000, ...extra }) as unknown as InboxSession;

let root: any;
let calls: string[];
const q = (sel: string) => w.document.querySelector(sel) as HTMLElement | null;
const press = (el: Element) => React.act(async () => { (el as HTMLElement).click(); });
const tick = () => React.act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const itemNamed = (text: string) => [...w.document.querySelectorAll('[role="menuitem"]')].find((el: any) => el.textContent?.trim().startsWith(text)) as HTMLElement | undefined;

beforeEach(() => {
  calls = [];
  useInboxStore.setState({ sessions: {}, conversations: {}, agentTasks: {}, buckets: {}, bucketAssignments: {}, currentUser: { _id: "me" } } as any);
  root = createRoot(w.document.getElementById("root"));
});
afterEach(async () => { await React.act(async () => root.unmount()); await tick(); useInboxStore.setState({ addOptimisticMessage, sendMessage, openPalette, clientState: {} } as any); w.document.body.innerHTML = '<div id="root"></div>'; });

async function openMenu(session: InboxSession, isForeign = false) {
  await React.act(async () => root.render(
    <DropdownMenu open>
      <DropdownMenuTrigger asChild><button type="button">open</button></DropdownMenuTrigger>
      <DropdownMenuContent>
        <SessionMenuItems session={session} isForeign={isForeign} onClose={() => calls.push("close")} onKill={() => calls.push("kill")} />
      </DropdownMenuContent>
    </DropdownMenu>,
  ));
}

describe("reporting a row in the wrong section", () => {
  test("your own session's menu offers Wrong section…", async () => {
    await openMenu(row("a"));
    expect(itemNamed("Copy session ID")).toBeDefined();
    expect(itemNamed("Wrong section")).toBeDefined();
  });

  test("a teammate's session offers no Wrong section…", async () => {
    await openMenu(row("a", { owned_by_me: false, user_id: "teammate" }), true);
    expect(itemNamed("Wrong section")).toBeUndefined();
  });
});

describe("the report the app writes", () => {
  const misfiled = () => row("m", {
    title: "Flows page shows a change",
    thread_state: "Shipped: the flows page\nDone: tests green",
    thread_state_status: "done",
    thread_state_at: NOW - 3 * 3_600_000,
    settle_verdict: "needs_input",
    settle_verdict_at: NOW - 60_000,
    agent_status: "idle",
  });

  test("names the row, where the sidebar placed it, the pick, and the facts that placed it", () => {
    const s = misfiled();
    const placed = placedBucketOf(s, NOW);
    expect(placed).toBe("needs_input");
    const report = buildWrongSectionReport(s, "done", "pin says done", NOW);
    expect(report).toContain(`${"m".slice(0, 7)} "Flows page shows a change"`);
    expect(report).toContain(`Sits in: ${sectionName(placed)} (bucket ${placed})`);
    expect(report).toContain("Belongs in: Done");
    expect(report).toContain(`pinned status: done, 3h old: "Shipped: the flows page"`);
    expect(report).toContain("agent status: idle");
    expect(report).toMatch(/work state: \w+/);
    expect(report).toContain("settle verdict: needs_input");
    expect(report).toContain("Note: pin says done");
  });
});

describe("sending a report", () => {
  test("a second report goes to the remembered session at once, and the page stays put", async () => {
    const sent: Array<{ to: string; content: string }> = [];
    useInboxStore.setState({
      clientState: { ui: { wrong_section_destination: "dest" } },
      addOptimisticMessage: () => "client-1",
      sendMessage: (to: string, content: string) => { sent.push({ to, content }); },
      openPalette: () => { calls.push("palette"); },
    } as any);
    const before = w.location.href;
    await openMenu(row("a"));
    await press(itemNamed("Wrong section")!);
    await tick();
    await press(itemNamed("Done")!);
    await tick();
    expect(calls).not.toContain("palette");
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("dest");
    expect(sent[0].content).toContain("Belongs in: Done");
    expect(w.location.href).toBe(before);
  });

  test("the first report asks where reports go", async () => {
    useInboxStore.setState({ clientState: { ui: {} }, openPalette: () => { calls.push("palette"); } } as any);
    await openMenu(row("a"));
    await press(itemNamed("Wrong section")!);
    await tick();
    await press(itemNamed("Working")!);
    await tick();
    expect(calls).toContain("palette");
  });
});

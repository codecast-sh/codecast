// The session menu's Close and Kill, and the selection's Kill, mounted: Close
// is one press; Kill ends at once when nothing is lost and asks first
// (killReviewOf) when it would cancel a trigger, drop queued messages or cut a
// turn off. Move to workspace asks before it shares.
// Also the menu a search result opens before its session was ever opened
// (lib/searchSessionMenu).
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

const { getFunctionName } = await import("convex/server");
const NO_CHANGES: unknown[] = [];
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  // The changes a session made with its team: none, so a move to Personal has nothing to ask about.
  useQueries: (asked: Record<string, { query: any }>) => Object.fromEntries(Object.entries(asked).map(([k, q]) => [k, getFunctionName(q.query) === "codeChanges:forConversation" ? NO_CHANGES : undefined])),
  useMutation: () => async () => undefined,
  useAction: () => async () => undefined,
  useConvex: () => ({ query: async () => null, mutation: async () => null }),
}));

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../../store/inboxStore");
const { SessionMenuItems } = await import("../ObjectContextMenus");
const { searchSessionMenu } = await import("../../../lib/searchSessionMenu");
const { KillSelection } = await import("../../BulkMoveSessions");
const { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } = await import("../../ui/dropdown-menu");
type InboxSession = import("../../../store/inboxStore").InboxSession;

const NOW = Date.now();
const row = (id: string, extra: Record<string, unknown> = {}) =>
  ({ _id: id, session_id: `s-${id}`, title: `Row ${id}`, user_id: "me", owned_by_me: true, message_count: 4, agent_status: "idle", is_idle: true, updated_at: NOW - 60_000, ...extra }) as unknown as InboxSession;
const armed = (id: string, conv: string) => ({ _id: id, title: `Check ${id}`, prompt: "p", status: "scheduled", schedule_type: "once", originating_conversation_id: conv });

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
afterEach(async () => { await React.act(async () => root.unmount()); await tick(); w.document.body.innerHTML = '<div id="root"></div>'; });

async function openMenu(session: InboxSession, isForeign = false) {
  await React.act(async () => root.render(
    <DropdownMenu open>
      <DropdownMenuTrigger asChild><button type="button">open</button></DropdownMenuTrigger>
      <DropdownMenuContent>
        <SessionMenuItems session={session} isForeign={isForeign} onStash={() => calls.push("hide")} onKill={() => calls.push("kill")} />
      </DropdownMenuContent>
    </DropdownMenu>,
  ));
}

describe("the session menu", () => {
  test("a live session offers Hide and Done and hides in one press", async () => {
    await openMenu(row("a"));
    expect(itemNamed("Close")).toBeUndefined();
    expect(itemNamed("Hide")).toBeDefined();
    expect(itemNamed("Done")).toBeDefined();
    await press(itemNamed("Hide")!);
    expect(calls).toEqual(["hide"]);
  });

  test("Kill on a session with nothing armed or queued ends at once", async () => {
    await openMenu(row("a"));
    await press(itemNamed("Done")!);
    expect(calls).toEqual(["kill"]);
    expect(q("[data-switch-review]")).toBeNull();
  });

  test("Kill on a session with an armed trigger asks first, and kills only on the review's confirm", async () => {
    useInboxStore.setState({ agentTasks: { t1: armed("t1", "a") } } as any);
    await openMenu(row("a"));
    await press(itemNamed("Done")!);
    expect(calls).toEqual([]);
    const review = q("[data-switch-review]")!;
    expect(review).not.toBeNull();
    expect(review.textContent).toContain("Check t1");
    await press(q("[data-switch-confirm]")!);
    expect(calls).toEqual(["kill"]);
  });

  test("a closed session offers no Close, and keeps its Kill", async () => {
    await openMenu(row("a", { inbox_dismissed_at: NOW - 1000 }));
    expect(itemNamed("Close")).toBeUndefined();
    expect(itemNamed("Done")).toBeDefined();
  });
});

describe("Move to workspace", () => {
  const TEAM = "kn700000000000000000000000000001";
  const ID = "jx700000000000000000000000000008";
  const realMove = useInboxStore.getState().moveSessionToWorkspace;
  const openWorkspaces = async (extra: Record<string, unknown>) => {
    useInboxStore.setState({ teams: [{ _id: TEAM, name: "Acme" }], moveSessionToWorkspace: (id: string, team: string | null) => calls.push(`move ${id} ${team}`) } as any);
    await openMenu(row(ID, extra));
    await press(itemNamed("Move to workspace")!);
    await tick();
  };
  afterEach(() => { useInboxStore.setState({ teams: [], moveSessionToWorkspace: realMove } as any); });

  test("a team asks first: cancel moves nothing, confirm moves it once", async () => {
    await openWorkspaces({ is_private: true });
    await press(itemNamed("Acme")!);
    await tick();
    expect(calls).toEqual([]);
    expect(q("[data-switch-review]")!.textContent).toContain("Everyone in Acme");
    await press(q("[data-switch-cancel]")!);
    await tick();
    expect(q("[data-switch-review]")).toBeNull();
    expect(calls).toEqual([]);

    if (!itemNamed("Acme")) { await press(itemNamed("Move to workspace")!); await tick(); }
    await press(itemNamed("Acme")!);
    await tick();
    await press(q("[data-switch-confirm]")!);
    expect(calls).toEqual([`move ${ID} ${TEAM}`]);
  });

  test("Personal is one press", async () => {
    await openWorkspaces({ is_private: false, team_id: TEAM });
    await press(itemNamed("Personal")!);
    for (let i = 0; i < 100 && !calls.length; i++) await tick();
    expect(q("[data-switch-review]")).toBeNull();
    expect(calls).toEqual([`move ${ID} null`]);
  });
});

// The first right-click on a search result, with nothing about the session cached.
describe("a search result nobody opened yet", () => {
  // An id per test that writes: a name written to one stays held for it.
  const ID = "jx700000000000000000000000000001";
  const hit = (isOwn: boolean, id: string) => searchSessionMenu({ conversationId: id, title: "Found", isOwn });
  const store = () => useInboxStore.getState() as any;
  const openHit = async (isOwn: boolean, id = ID) => { const { session, isForeign } = hit(isOwn, id); await openMenu(session, isForeign); };

  test("a teammate's offers Rename, Pin, Label and Mark unread, and none that move the owner's card", async () => {
    await openHit(false);
    for (const name of ["Mark unread", "Pin session", "Label", "Rename"]) expect(itemNamed(name)).toBeDefined();
    for (const name of ["Hide", "Done"]) expect(itemNamed(name)).toBeUndefined();
    // Nothing joins the inbox for having been searched.
    expect(store().sessions[ID]).toBeUndefined();
  });

  test("Pin puts a teammate's in my sidebar", async () => {
    const ui = store().clientState.ui;
    useInboxStore.setState({ clientState: { ...store().clientState, ui: { ...ui, sidebar_pins: [] } } } as any);
    await openHit(false);
    await press(itemNamed("Pin session")!);
    expect(store().clientState.ui.sidebar_pins).toEqual([{ kind: "session", id: ID, label: "Found" }]);
  });

  test("Pin on my own pins it, and the next menu unpins it", async () => {
    const mine = "jx700000000000000000000000000002";
    await openHit(true, mine);
    await press(itemNamed("Pin session")!);
    expect(store().conversations[mine].inbox_pinned_at).toBeGreaterThan(0);
    await React.act(async () => root.render(null));
    await openHit(true, mine);
    expect(itemNamed("Pin session")).toBeUndefined();
    await press(itemNamed("Unpin session")!);
    expect(store().conversations[mine].inbox_pinned_at).toBeNull();
    expect(store().sessions[mine]).toBeUndefined();
  });

  for (const [whose, isOwn, id] of [["a teammate's", false, "jx700000000000000000000000000003"], ["my own", true, "jx700000000000000000000000000004"]] as const) {
    test(`Rename opens on ${whose} and the new name is written, marked as a person's`, async () => {
      await openHit(isOwn, id);
      await press(itemNamed("Rename")!);
      expect(store().palette).toMatchObject({ open: true, initialMode: "rename", targetType: "session" });
      expect(store().palette.targets[0]).toMatchObject({ _id: id, title: "Found" });
      store().renameSession(id, "Named");
      expect(store().conversations[id]).toMatchObject({ title: "Named", title_is_custom: true });
      store().closePalette();
    });
  }
});

describe("KillSelection", () => {
  const mountKill = (sessions: InboxSession[]) => React.act(async () => root.render(
    <KillSelection sessions={sessions} onKill={(ids) => calls.push(`kill ${ids.join(",")}`)} onClear={() => calls.push("clear")} />,
  ));

  test("a selection with a session mid-turn or holding queued messages asks first; cancel kills nothing", async () => {
    await mountKill([row("a", { is_idle: false }), row("b", { has_pending: true })]);
    await press(q("[data-bulk-kill]")!);
    expect(calls).toEqual([]);
    expect(q("[data-switch-review]")!.textContent).toContain("Finish 2 sessions?");
    await press(q("[data-switch-cancel]")!);
    expect(calls).toEqual([]);
    await press(q("[data-bulk-kill]")!);
    await press(q("[data-switch-confirm]")!);
    expect(calls).toEqual(["kill a,b", "clear"]);
  });

  test("an idle selection with nothing to lose ends at once", async () => {
    await mountKill([row("a"), row("b")]);
    await press(q("[data-bulk-kill]")!);
    expect(calls).toEqual(["kill a,b", "clear"]);
  });

  test("a role's own session goes straight to its kill, which asks to retire the role instead of this review", async () => {
    useInboxStore.setState({ agentTasks: { t1: armed("t1", "seat") } } as any);
    await mountKill([row("seat", { standing_role_id: "r1", has_pending: true })]);
    await press(q("[data-bulk-kill]")!);
    expect(q("[data-switch-review]")).toBeNull();
    expect(calls).toEqual(["kill seat", "clear"]);
  });
});

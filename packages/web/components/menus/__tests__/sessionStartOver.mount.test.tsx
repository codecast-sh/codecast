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
  useConvex: () => ({ query: async () => ({ messages: firstPage }), mutation: async () => null }),
}));

// The start of the conversation the server returns, and the spawns the action makes.
let firstPage: any[] = [];
let spawns: any[] = [];
const realSpawn = { ...(await import("../../../lib/spawnSession")) };
mock.module("../../../lib/spawnSession", () => ({
  ...realSpawn,
  spawnSessionWithPrompt: (input: any) => { spawns.push(input); return { stubId: "stub-1" }; },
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
  spawns = [];
  firstPage = [];
  useInboxStore.setState({ sessions: {}, conversations: {}, agentTasks: {}, buckets: {}, bucketAssignments: {}, currentUser: { _id: "me" }, navigateToSession: (id: string) => calls.push(`open ${id}`) } as any);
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

  const CONV = "jd7a2b3c4d5e6f7g8h9j0k1m2n3p4q5r"; // a server session: the prompt is read from the server
  const LONG = `${PROMPT}\n\n${"and keep every detail of this long prompt exactly as typed. ".repeat(20).trimEnd()}`;
  const mount = async (session: InboxSession) => {
    useInboxStore.setState({ sessions: { [session._id]: session } } as any);
    await React.act(async () => root.render(
      <DropdownMenu open>
        <DropdownMenuTrigger asChild><button type="button">open</button></DropdownMenuTrigger>
        <DropdownMenuContent>
          <SessionMenuItems session={session} onClose={() => calls.push("close")} onKill={() => calls.push("kill")} />
        </DropdownMenuContent>
      </DropdownMenu>,
    ));
    await press(startOverItem()!);
    await tick();
  };
  const q = (sel: string) => w.document.querySelector(sel) as HTMLElement | null;

  test("confirming starts the same folder, agent and model with the first prompt word for word, then kills the old one", async () => {
    firstPage = [
      { _id: "m0", role: "user", content: "<system-reminder>context</system-reminder>", timestamp: 1 },
      { _id: "m1", role: "user", content: LONG, timestamp: 2 },
      { _id: "m2", role: "assistant", content: "ok", timestamp: 3 },
    ];
    await mount(row(CONV, { model: "claude-opus-5-5" }));
    expect(q('[data-switch-row="This session"]')?.textContent).toMatch(/Killed · its conversation stays/);
    await press(q("[data-switch-confirm]")!);
    expect(spawns).toEqual([{ prompt: LONG, agentType: "claude_code", projectPath: "/repo", model: "claude-opus-5-5", failureLabel: "Failed to start the session over" }]);
    expect(calls).toEqual(["open stub-1", "kill"]);
  });

  test("cancelling starts nothing and kills nothing", async () => {
    firstPage = [{ _id: "m1", role: "user", content: PROMPT, timestamp: 2 }];
    await mount(row(CONV));
    await press(q("[data-switch-cancel]")!);
    expect(spawns).toEqual([]);
    expect(calls).not.toContain("kill");
  });

  test("an already-killed session only starts the new one", async () => {
    firstPage = [{ _id: "m1", role: "user", content: PROMPT, timestamp: 2 }];
    await mount(row(CONV, { inbox_killed_at: NOW - 1000, inbox_dismissed_at: NOW - 1000 }));
    expect(q('[data-switch-row="This session"]')?.textContent).toMatch(/Already killed/);
    await press(q("[data-switch-confirm]")!);
    expect(spawns.map((s) => s.prompt)).toEqual([PROMPT]);
    expect(calls).not.toContain("kill");
  });
});

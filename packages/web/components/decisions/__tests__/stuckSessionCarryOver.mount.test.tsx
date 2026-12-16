import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// ct-112153. Claude Code's own "This session belongs to another account"
// prompt reached the card as Continue / Cancel. Continue brought the prompt
// back each time, so the session could not go on, and the card offered no way
// to carry its work into a new session: the person cancelled, opened a new
// session, picked the folder and typed "continue the work from that session"
// by hand, while Fork and Hand off sat unseen in the session control menu.
// A card that answering alone cannot get past offers both, in the classic
// sheet and in the modern dock; an ordinary question from a working agent
// does not.
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
mock.module("../../../lib/convexUrl", () => ({ CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
mock.module("../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined, error: null }) }));
// The permissions table, for the one test that mounts a tool-permission card.
let pendingPermissions: unknown[] | undefined;
mock.module("../../../hooks/useSyncPendingPermissions", () => ({ usePendingPermissions: (id: string | null) => (id ? pendingPermissions : undefined) }));
mock.module("../../../hooks/useJumpToDecisionAsk", () => ({ useJumpToDecisionAsk: () => async () => true, locateDecisionAsk: async () => null }));
mock.module("../../PublishedPageEmbed", () => ({ PublishedPageEmbed: () => null }));
// The hand-off step's action, recorded: what handoff.start was asked to start.
const handoffCalls: Record<string, unknown>[] = [];
const realConvexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...realConvexReact,
  useConvex: () => ({ action: (_ref: unknown, args: Record<string, unknown>) => { handoffCalls.push(args); return Promise.resolve({ session: { conversation_id: "h".repeat(32), short_id: "jx7new1", agent_type: args.agent_type } }); } }),
}));

import { SessionDecisionCard } from "../../SessionDecisionCard";
import { ThemeContext } from "../../ThemeProvider";
import { useInboxStore } from "../../../store/inboxStore";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/inbox" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
  MutationObserver: dom.window.MutationObserver,
  Element: dom.window.Element, Node: dom.window.Node, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, KeyboardEvent: dom.window.KeyboardEvent, DocumentFragment: dom.window.DocumentFragment, NodeFilter: dom.window.NodeFilter,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

// The prompt as the daemon turns a terminal dialog into a poll.
function askMessages(question: string, options: { label: string; description?: string }[]) {
  return [{
    _id: "m1",
    role: "assistant",
    content: "",
    timestamp: Date.now() - 60_000,
    tool_calls: [{ id: "tu1", name: "AskUserQuestion", input: JSON.stringify({ questions: [{ header: "Session", question, options, multiSelect: false }] }) }],
  }];
}

const item: any = { key: "ask:c1", source: "ask", conversationId: "c1", question: "", options: [], blocking: true, createdAt: Date.now() - 60_000 };

async function mount(style: "classic" | "modern", messages: any[], opts: { at?: any; startSize?: "full" | "line" } = {}) {
  const at = opts.at ?? item;
  useInboxStore.setState((s: any) => ({ messages: { ...s.messages, [at.conversationId]: messages } }));
  const pane = document.createElement("div");
  document.body.appendChild(pane);
  const root = createRoot(pane);
  await act(() => root.render(
    <MemoryRouter>
      <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: style, setVisualStyle: () => {} } as any}>
        <SessionDecisionCard item={at} stepper={null} startSize={opts.startSize} />
      </ThemeContext.Provider>
    </MemoryRouter>,
  ));
  return { pane, unmount: () => act(() => root.unmount()) };
}

const named = (pane: HTMLElement, re: RegExp) =>
  Array.from(pane.querySelectorAll<HTMLElement>("button, [role=button], a")).filter((b) =>
    re.test([b.textContent, b.getAttribute("aria-label"), b.getAttribute("title")].join(" ")));

const stuck = askMessages("This session belongs to another account", [
  { label: "Continue", description: "confirm" },
  { label: "Cancel", description: "exit" },
]);

for (const style of ["classic", "modern"] as const) {
  test(`${style}: the stuck "belongs to another account" card offers Fork and Hand off beside Continue and Cancel`, async () => {
    const { pane, unmount } = await mount(style, stuck);
    expect(pane.textContent).toContain("belongs to another account");
    expect(pane.textContent).toContain("Continue");
    expect(pane.textContent).toContain("Cancel");
    expect(named(pane, /\bfork\b/i).length).toBeGreaterThan(0);
    expect(named(pane, /hand\s*off/i).length).toBeGreaterThan(0);
    unmount();
  });
}

test("an ordinary question from a working agent offers no Fork or Hand off", async () => {
  const { pane, unmount } = await mount("classic", askMessages("Ship the renderer behind a flag?", [
    { label: "Ship now" },
    { label: "Flag it" },
  ]));
  expect(pane.textContent).toContain("Ship the renderer");
  expect(named(pane, /\bfork\b/i)).toHaveLength(0);
  expect(named(pane, /hand\s*off/i)).toHaveLength(0);
  unmount();
});

test("modern, folded to its dock: the stuck card still offers Fork and Hand off", async () => {
  const { pane, unmount } = await mount("modern", stuck, { startSize: "line" });
  expect(pane.querySelector("[data-decision-dock]")).not.toBeNull();
  expect(named(pane, /\bfork\b/i).length).toBeGreaterThan(0);
  expect(named(pane, /hand\s*off/i).length).toBeGreaterThan(0);
  unmount();
});

test("Fork goes through its review, then runs the menu's fork: a new session linked to the stuck one, opened", async () => {
  const parent = "p".repeat(32);
  const calls: any[] = [];
  const navigated: string[] = [];
  const saved = useInboxStore.getState();
  useInboxStore.setState((s: any) => ({
    sessions: { ...s.sessions, [parent]: { _id: parent, title: "Convertibles pipeline", agent_type: "claude_code", project_path: "/work/conv" } },
    convCommand: async (id: string, command: string, args: any) => { calls.push({ id, command, args }); return { conversation_id: "f".repeat(32) }; },
    requestNavigate: (id: string) => { navigated.push(id); },
  }) as any);
  const { pane, unmount } = await mount("classic", stuck, { at: { ...item, key: `ask:${parent}`, conversationId: parent } });
  const fork = pane.querySelector<HTMLElement>("[data-decision-fork]")!;
  await act(async () => { fork.click(); });
  expect(calls).toHaveLength(0);
  const confirm = document.querySelector<HTMLElement>("[data-switch-confirm]")!;
  expect(confirm.textContent).toContain("Fork and open");
  await act(async () => { confirm.click(); });
  expect(calls).toEqual([{ id: parent, command: "forkFromMessage", args: { target_agent_type: "claude_code", session_id: navigated[0] } }]);
  const st: any = useInboxStore.getState();
  const forkId = "f".repeat(32);
  // The opened stub resolves to the server's row, which keeps the link to the stuck session.
  expect(st.sessions[forkId]).toMatchObject({ forked_from: parent, title: "Convertibles pipeline", project_path: "/work/conv" });
  unmount();
  useInboxStore.setState({ convCommand: saved.convCommand, requestNavigate: saved.requestNavigate } as any);
});

test("Claude Code's usage-limit prompt offers Fork and Hand off: none of its options is offered as an answer", async () => {
  const { pane, unmount } = await mount("classic", askMessages("What do you want to do?", [
    { label: "Stop and wait for limit to reset" },
    { label: "Switch to a different model" },
    { label: "Upgrade to Max" },
  ]));
  // Its options commit money, so the card shows none of them; the way on is a new session.
  expect(pane.textContent).toContain("usage prompt");
  expect(named(pane, /\bfork\b/i).length).toBeGreaterThan(0);
  expect(named(pane, /hand\s*off/i).length).toBeGreaterThan(0);
  unmount();
});

test("a tool-permission card on a live session offers no Fork or Hand off: allowing it moves the session on", async () => {
  pendingPermissions = [{ _id: "perm1", tool_name: "Bash", arguments_preview: "rm -rf build", status: "pending", created_at: Date.now() - 30_000 }];
  const now = Date.now();
  const { pane, unmount } = await mount("classic", [], {
    at: { ...item, key: "permission:c1", source: "permission", question: "Allow Bash?", session: { _id: "c1", agent_status: "permission_blocked", updated_at: now, last_heartbeat: now } },
  });
  expect(pane.textContent).toContain("rm -rf build");
  expect(named(pane, /\bfork\b/i)).toHaveLength(0);
  expect(named(pane, /hand\s*off/i)).toHaveLength(0);
  unmount();
  pendingPermissions = undefined;
});

test("an ordinary blocking question on a session that stopped responding offers Fork and Hand off", async () => {
  const { pane, unmount } = await mount("classic", askMessages("Ship the renderer behind a flag?", [
    { label: "Ship now" },
    { label: "Flag it" },
  ]), { at: { ...item, session: { _id: "c1", is_unresponsive: true } } });
  expect(named(pane, /\bfork\b/i).length).toBeGreaterThan(0);
  expect(named(pane, /hand\s*off/i).length).toBeGreaterThan(0);
  unmount();
});

test("Hand off opens the session control menu's own hand-off step, and its submit starts the brief on the stuck session", async () => {
  const parent = "q".repeat(32);
  const navigated: string[] = [];
  const saved = useInboxStore.getState();
  useInboxStore.setState((s: any) => ({
    sessions: { ...s.sessions, [parent]: { _id: parent, title: "Convertibles pipeline", agent_type: "claude_code", project_path: "/work/conv" } },
    requestNavigate: (id: string) => { navigated.push(id); },
  }) as any);
  const { pane, unmount } = await mount("classic", stuck, { at: { ...item, key: `ask:${parent}`, conversationId: parent } });
  const trigger = pane.querySelector<HTMLElement>("[data-decision-handoff]")!;
  await act(async () => { trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  // The menu's step, whole: the session's own agent, its models, a direction box and the brief's explainer.
  const step = document.querySelector<HTMLElement>("[data-handoff-step]")!;
  expect(step.getAttribute("data-handoff-step")).toBe("claude_code");
  expect(step.textContent).toContain("Haiku brief");
  expect(handoffCalls).toHaveLength(0);
  const ta = step.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(ta, "Finish the convertibles run");
    ta.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await act(async () => { document.querySelector<HTMLElement>("[data-handoff-submit]")!.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  expect(handoffCalls).toEqual([{ conversation_id: parent, agent_type: "claude_code", model: undefined, effort: undefined, direction: "Finish the convertibles run" }]);
  expect(navigated).toEqual(["h".repeat(32)]);
  // Submitting closes the step.
  expect(document.querySelector("[data-handoff-step]")).toBeNull();
  unmount();
  useInboxStore.setState({ requestNavigate: saved.requestNavigate } as any);
});

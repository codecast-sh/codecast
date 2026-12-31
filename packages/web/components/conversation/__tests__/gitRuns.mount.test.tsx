// A session's commits and pushes draw as one row in its transcript, whatever
// machine rows that draw nothing sit between them, and open into their members.
// Run: bun test components/conversation/__tests__/gitRuns.mount.test.tsx
import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
const win = dom.window as any;
// The transcript is virtualized: without a box, no row is drawn.
class BoxObserver {
  constructor(private callback: ResizeObserverCallback) {}
  observe(el: Element) { queueMicrotask(() => { if (el.isConnected) this.callback([{ target: el, contentRect: { width: 700, height: 900 }, borderBoxSize: [{ blockSize: (el as HTMLElement).offsetHeight, inlineSize: 700 }] }] as any, this as any); }); }
  unobserve() {}
  disconnect() {}
}
const boxHeight = (el: HTMLElement) => (el.hasAttribute("data-sv-feed") ? 900 : 100);
Object.defineProperties(win.HTMLElement.prototype, {
  offsetHeight: { get() { return boxHeight(this); } },
  offsetWidth: { get() { return 700; } },
  clientHeight: { get() { return boxHeight(this); } },
  clientWidth: { get() { return 700; } },
  offsetParent: { get() { return win.document.body; } },
});
win.HTMLElement.prototype.getBoundingClientRect = function () { const height = boxHeight(this); return { x: 0, y: 0, top: 0, left: 0, right: 700, bottom: height, width: 700, height, toJSON() {} }; };
win.HTMLElement.prototype.scrollTo = () => {};
const broughtIntoView: string[] = [];
win.HTMLElement.prototype.scrollIntoView = function () { broughtIntoView.push(this.id); };
win.HTMLCanvasElement.prototype.getContext = () => null;
win.ResizeObserver = BoxObserver;
win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
const restoreGlobals = replaceGlobals({
  window: win, document: win.document, navigator: win.navigator, history: win.history, CSS: { escape: (s: string) => s }, Event: win.Event, CustomEvent: win.CustomEvent,
  HTMLElement: win.HTMLElement, Element: win.Element, Node: win.Node, KeyboardEvent: win.KeyboardEvent, DOMRect: win.DOMRect, MutationObserver: win.MutationObserver,
  ResizeObserver: BoxObserver, getComputedStyle: win.getComputedStyle.bind(win), localStorage: win.localStorage,
  requestAnimationFrame: win.requestAnimationFrame.bind(win), cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  IS_REACT_ACT_ENVIRONMENT: true,
});

const CONV = "k57abcdefghijklmnopqrstuvwxyz044";
const ME = "k57abcdefghijklmnopqrstuvwxyz045";
const RUN = "k57abcdefghijklmnopqrstuvwxyz046";
const TITLE = "fix(web): a retry never hides a hold";
const event = (id: string, kind: string, created_at: number, over = {}) => ({ _id: id, kind, source: "git", conversation_id: CONV, repository: "o/r", actor_login: "ashot", title: TITLE, branch: "ct-1-land", sha: `${id}aaaaaaa`, created_at, ...over });
const events = [
  event("e1", "commit", 200),
  event("e2", "push", 210, { title: "Pushed 1 commit to ct-1-land", meta: { commits_count: 1 } }),
  event("e3", "commit", 230),
  event("e4", "commit", 240, { branch: "land/th7" }),
];
const said = (id: string, timestamp: number, over = {}) => ({ _id: id, message_uuid: id, role: "assistant", timestamp, content: `words of ${id}`, ...over });

const { MemoryRouter } = await import("react-router");
const { ConvexProviderWithAuth } = await import("convex/react");
const { useInboxStore } = await import("../../../store/inboxStore");
const { ShortcutProvider } = await import("../../../shortcuts");
const { ConversationView } = await import("../../ConversationView");
const client = {
  clearAuth() {}, setAuth() {},
  watchQuery: () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, journal: () => undefined }),
  connectionState: () => ({ isWebSocketConnected: true }), subscribeToConnectionState: () => () => {},
  mutation: async () => undefined, action: async () => undefined, query: async () => undefined,
} as any;
const useAuth = () => ({ isLoading: false, isAuthenticated: false, fetchAccessToken: async () => null });

const host = win.document.createElement("div");
win.document.body.appendChild(host);
const root = createRoot(host);
afterAll(async () => {
  act(() => root.unmount());
  // The transcript sends itself a scroll event a second after it opens, unmounted or not.
  await new Promise((r) => setTimeout(r, 1100));
  closeDomWindow(dom);
  restoreGlobals();
});
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 200)); });
const show = async (messages: unknown[], density = "full", commits: any[] = [], over: Record<string, unknown> = {}, prs: any[] = [], git: any[] = events) => {
  await act(async () => { root.render(null); });
  useInboxStore.setState((s: any) => ({
    currentUser: { _id: ME },
    pullRequests: Object.fromEntries(prs.map((p) => [p._id, p])),
    commits: Object.fromEntries(commits.map((c) => [c._id, c])),
    externalEvents: Object.fromEntries(git.map((e) => [e._id, e])),
    sessions: { ...s.sessions, [CONV]: { _id: CONV, user_id: ME, is_own: true, status: "active", message_count: messages.length, agent_type: "claude" } },
    messages: { ...s.messages, [CONV]: messages },
  }) as any);
  const conversation = { _id: CONV, user_id: ME, status: "active", agent_type: "claude", message_count: messages.length, messages, ...over } as any;
  await act(async () => { root.render(<ConvexProviderWithAuth client={client} useAuth={useAuth}><MemoryRouter><ShortcutProvider><ConversationView conversation={conversation} backHref="/" hideHeader showMessageInput={false} initialDensity={density as any} liveTail hasMoreBelow={false} /></ShortcutProvider></MemoryRouter></ConvexProviderWithAuth>); });
  await settle();
};
const groups = () => [...host.querySelectorAll("[data-event-group]")] as any[];
const rows = () => [...host.querySelectorAll("[data-event-kind]")] as any[];

test("commits and pushes with nothing between them draw as one row that names the change", async () => {
  await show([said("m1", 100), said("m-empty", 220, { content: "" }), said("m2", 300)]);
  expect(groups()).toHaveLength(1);
  expect(rows()).toHaveLength(0);
  const text = groups()[0].textContent;
  expect(text).toContain(TITLE);
  expect(text).toContain("×3");
  expect(text).toContain("pushed 1 commit");
  expect(text).toContain("2 branches");
});

test("the row opens into its events, oldest first, and closes again", async () => {
  await show([said("m1", 100), said("m2", 300)]);
  const press = async () => { await act(async () => { groups()[0].querySelector("[aria-expanded]").dispatchEvent(new win.MouseEvent("click", { bubbles: true })); }); await settle(); };
  await press();
  expect(rows().map((r) => r.dataset.eventKind)).toEqual(["commit", "push", "commit", "commit"]);
  expect(rows()[3].textContent).toContain("land/th7");
  await press();
  expect(rows()).toHaveLength(0);
});

test("a second copy of a workflow run's card draws nothing, so it does not split the row", async () => {
  const run = JSON.stringify({ __wf: "workflow_run", run_id: "run1" });
  await show([said("wf1", 100, { content: run, subtype: "workflow_event" }), said("wf2", 220, { content: run, subtype: "workflow_event" }), said("m2", 300)]);
  expect(groups()).toHaveLength(1);
});

test("a message the reader sees keeps the events on either side of it apart", async () => {
  await show([said("m1", 100), said("m-mid", 220), said("m2", 300)]);
  expect(groups()).toHaveLength(2);
});

test("a thinking-only message splits the row only while Show thinking draws it", async () => {
  await show([said("m1", 100), said("thought", 220, { content: "", thinking: "thinking alone" }), said("m2", 300)]);
  expect(groups()).toHaveLength(1);
  await act(async () => { win.document.body.dispatchEvent(new win.KeyboardEvent("keydown", { key: "h", code: "KeyH", bubbles: true, cancelable: true })); });
  await settle();
  expect(groups()).toHaveLength(2);
});

// A commit GitHub linked to the session, whose sha no git event carries.
const linked = { _id: "k1", conversation_id: CONV, sha: "f00dfacef00dface", repository: "o/r", message: `${TITLE}\n\nThe hold stays until the server lets go.`, timestamp: 215, author_name: "Ashot Petrosian", author_login: "ashot", author_email: "", files_changed: 2, insertions: 7, deletions: 3, files: [] };

test("a linked commit joins the row and keeps its own card inside it", async () => {
  await show([said("m1", 100), said("m2", 300)], "full", [linked]);
  expect(groups()).toHaveLength(1);
  expect(host.textContent).not.toContain("f00dfac");
  expect(groups()[0].textContent).toContain("×4");
  await act(async () => { groups()[0].querySelector("[aria-expanded]").dispatchEvent(new win.MouseEvent("click", { bubbles: true })); });
  await settle();
  expect(rows()).toHaveLength(4);
  const text = groups()[0].textContent;
  expect(text).toContain("f00dfac");
  expect(text).toContain("2 files");
  expect(text).toContain("+7");
});

test("a linked commit leads the row when it came first, and alone it stays a card", async () => {
  await show([said("m1", 100), said("m2", 300)], "full", [{ ...linked, timestamp: 150 }]);
  expect(groups()).toHaveLength(1);
  expect(groups()[0].textContent).toContain("×4");
  await show([said("m1", 100), said("m-mid", 170), said("m2", 300)], "full", [{ ...linked, timestamp: 150 }]);
  expect(groups()).toHaveLength(1);
  expect(groups()[0].textContent).toContain("×3");
  expect(host.textContent).toContain("f00dfac");
});

test("a workflow step splits the row until the run that shows it is at hand", async () => {
  const step = said("step", 220, { subtype: "workflow_event", content: JSON.stringify({ __wf: "node_done", node_id: "build", node_label: "Build step" }) });
  useInboxStore.setState({ workflowRuns: {} } as any);
  await show([said("m1", 100), step, said("m2", 300)], "full", [], { workflow_run_id: RUN });
  expect(host.textContent).toContain("Build step");
  expect(groups()).toHaveLength(2);
  await act(async () => { useInboxStore.setState({ workflowRuns: { [RUN]: { _id: RUN, status: "completed", node_statuses: [] } } } as any); });
  await settle();
  expect(host.textContent).not.toContain("Build step");
  expect(groups()).toHaveLength(1);
});

test("a system line with no words draws nothing, and a compaction still splits the row", async () => {
  const line = (over: object) => said("sys", 220, { role: "system", subtype: "informational", content: "", ...over });
  for (const content of ["", "<status></status>"]) {
    await show([said("m1", 100), line({ content }), said("m2", 300)]);
    expect(groups()).toHaveLength(1);
  }
  await show([said("m1", 100), line({ content: "Status changed" }), said("m2", 300)]);
  expect(groups()).toHaveLength(2);
  await show([said("m1", 100), line({ subtype: "compact_boundary" }), said("m2", 300)]);
  expect(groups()).toHaveLength(2);
});

for (const [place, timestamp] of [["first", 150], ["later", 215]] as const) {
  test(`a link to a commit opens the row it is folded in and shows its card, ${place} in the row`, async () => {
    broughtIntoView.length = 0;
    win.location.hash = `#commit-${linked.sha}`;
    await show([said("m1", 100), said("m2", 300)], "full", [{ ...linked, timestamp }]);
    await settle();
    expect(groups()).toHaveLength(1);
    expect(groups()[0].querySelector("[aria-expanded]").getAttribute("aria-expanded")).toBe("true");
    expect(groups()[0].querySelector(`#commit-${linked.sha}`)).not.toBeNull();
    expect(broughtIntoView).toContain(`commit-${linked.sha}`);
    expect(win.location.hash).toBe("");
  });
}

test("every kind of git row one after another draws as one line, its pull request's card inside", async () => {
  const pr = { _id: "pr1", number: 47, title: "Hold the retry", body: "", state: "open", repository: "o/r", author_github_username: "ashot", head_ref: "ct-1-land", created_at: 250, updated_at: 250, linked_session_ids: [CONV] };
  const more = [
    event("e5", "pr_check", 260, { title: "CI failed: verify", pr_number: 47, meta: { conclusion: "failure" } }),
    event("e6", "pr_review", 270, { title: "Approved", pr_number: 47 }),
    event("e7", "pr_merged", 280, { title: "PR #47 merged", pr_number: 47 }),
  ];
  await show([said("m1", 100), said("m2", 300)], "full", [], {}, [pr], [...events, ...more]);
  expect(groups()).toHaveLength(1);
  expect(rows()).toHaveLength(0);
  expect(host.textContent).not.toContain("Hold the retry");
  const text = groups()[0].textContent;
  for (const said of ["1 check failed", TITLE, "merged", "#47"]) expect(text).toContain(said);
  await act(async () => { groups()[0].querySelector("[aria-expanded]").dispatchEvent(new win.MouseEvent("click", { bubbles: true })); });
  await settle();
  expect(rows()).toHaveLength(7);
  expect(groups()[0].textContent).toContain("Hold the retry");
});

// The owners button in the conversation header says in words what it is: a
// face alone left people clicking it over and over to learn what it does
// (ct-106894). Its visible text names the owners ("You", a name) or "Owners",
// and its accessible name still starts "Owners:".
import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "http://localhost/", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLButtonElement", "Element", "Node", "NodeFilter", "MutationObserver", "CustomEvent", "KeyboardEvent", "MouseEvent", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "DocumentFragment"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as any)[key] });
}
Object.defineProperty(globalThis, "PointerEvent", { configurable: true, value: dom.window.MouseEvent });
(dom.window as any).matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
(dom.window as any).HTMLElement.prototype.scrollIntoView ??= () => {};
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { getFunctionName } = await import("convex/server");
const convex = await import("convex/react");
const replies = new Map<string, any>();
mock.module("convex/react", () => ({
  ...convex,
  useQueries: (queries: Record<string, any>) => Object.fromEntries(Object.entries(queries).map(([key, request]) => [key, replies.get(getFunctionName(request.query))])),
  useMutation: () => async () => null,
}));
const { MemoryRouter } = await import("react-router");
const { closeDomWindow } = await import("../../test-helpers/domGlobals");
const { withTeamRoster } = await import("../../test-helpers/teamRoster");
const { useInboxStore } = await import("../../store/inboxStore");
const { OwnersSegment } = await import("../OwnersMenu");
const { applySessionOwnersRead } = await import("../../hooks/useSyncSessionOwners");
const { coOwnersOf } = await import("../../lib/coOwners");

const S = "s".repeat(32);
const LEAD = "l".repeat(32);
const ROLE = "r_evals";
const me = { _id: "me", name: "Jason Benn" };
const ashot = { _id: "ashot", name: "Ashot Petrosian" };
const roleRow = { _id: ROLE, short_id: "or-1", name: "Eval Suite lead", handle: "evals", status: "active", scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "user", user_id: "me" }, scope_type: "team", host_user_id: "me" };
const role = { role_id: ROLE, short_id: "or-1", handle: "evals", name: "Eval Suite lead" };
const myRow = { user_id: "me", name: me.name, email: null, added_by: "me", added_at: 1 };

const sent: Array<{ action: string; args: any[] }> = [];
const owner = {};
const container = document.getElementById("root")!;
const root = createRoot(container);
afterAll(async () => {
  await act(async () => root.unmount());
  useInboxStore.getState()._clearDispatch(owner);
  closeDomWindow(dom);
});

function seed(people: unknown[]) {
  useInboxStore.setState({
    currentUser: me as any,
    ...withTeamRoster([me, ashot], { clientState: useInboxStore.getState().clientState }),
    pending: {},
    sessionOwners: {},
    orgTree: { roles: [], anchors: [], people: [], workspace: { kind: "team", id: "fixture-team" } } as any,
    sessions: { [S]: { _id: S, session_id: S, title: "Polish the owners menu", user_id: "me", updated_at: 1, owners_model: true, owned_by_me: true } as any },
    conversations: { [S]: { _id: S, title: "Polish the owners menu", user_id: "me" } as any },
  } as any);
  useInboxStore.getState()._setDispatch(async () => null, { owner });
  replies.set("sessionOwnership:listOwnerCandidates", { team_members: [me, ashot] });
  applySessionOwnersRead(S, {
    session_owners: true, conversation_id: S, people, role: null, parent_session: null,
    implicit_starter: null, starter_id: "me", role_started: false, can_edit: true, owners_changed_at: 1,
  });
}

const render = async (node: React.ReactNode) => { await act(async () => root.render(<MemoryRouter>{node}</MemoryRouter>)); };
/** The words a sighted person reads on the button, faces' initials aside. */
const visibleWords = (el: HTMLElement) => {
  const copy = el.cloneNode(true) as HTMLElement;
  copy.querySelectorAll(".own-stack").forEach((n) => n.remove());
  return copy.textContent!.replace(/\s+/g, " ").trim();
};
beforeEach(async () => { await act(async () => root.render(null)); });

const ashotRow = { user_id: "ashot", name: ashot.name, email: null, added_by: "me", added_at: 2 };

test("one owner, the viewer: the button reads You, not only a face", async () => {
  seed([myRow]);
  await render(<OwnersSegment conversationId={S} />);
  const seg = document.querySelector("[data-owners-seg]") as HTMLElement;
  expect(seg).not.toBeNull();
  expect(seg.title.startsWith("Owners:")).toBe(true);
  expect(visibleWords(seg)).toMatch(/\bYou\b|\bOwners\b/);
});

test("two owners: the button names them or says Owners", async () => {
  seed([myRow, ashotRow]);
  await render(<OwnersSegment conversationId={S} />);
  const seg = document.querySelector("[data-owners-seg]") as HTMLElement;
  expect(seg.title.startsWith("Owners:")).toBe(true);
  expect(visibleWords(seg)).toMatch(/\bYou\b|Ashot|\bOwners\b/);
});
